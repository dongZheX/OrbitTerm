"""OrbitTerm Cross-Machine Terminal Mesh, Read-Only Context Bridge, Sibling Exec & One-Click Join.

Provides four cleanly separated capabilities for multi-machine & multi-agent workflows:
1. One-Click Cluster Join (`/lab/api/nodes/join-info`, `join-script`, `join-agent.py`):
   Auto-detects the Hub's reachable LAN URL & active token and serves a zero-install
   bootstrap command that connects any remote Linux/macOS machine via Reverse WS Tunnel.
2. Read-Only Agent Context Bridge (`/lab/api/terminal-context/<name>`):
   Extracts a terminal's CWD, Git status/diff stat, foreground process, cleaned screen tail,
   and (when running agy/claude/codex) recent structured conversation turns from local
   transcript logs — WITHOUT ever writing to the target terminal's PTY stdin.
3. Same-Environment Sibling Execution Terminal (`/lab/api/terminals/sibling`):
   Spawns a clean Shell PTY on the same host and CWD as an interactive Agent terminal so
   an orchestrator Agent can execute training/shell commands directly without disturbing
   the remote Agent.
4. Out-of-Band Terminal Bus (`/lab/api/bus/{messages,events,kv,roles}`):
   Structured cross-machine mailbox, pub/sub event notifications with blocking wait,
   shared KV context blackboard, and semantic terminal aliases/roles.
"""

from __future__ import annotations

import asyncio
import base64
import collections
import fnmatch
import json
import logging
import os
import re
import shlex
import socket
import threading
import time
import urllib.parse
from pathlib import Path
from typing import Any

from jupyter_core.utils import ensure_async
from jupyter_server._tz import utcnow
from jupyter_server.auth.decorator import authorized
from jupyter_server.base.handlers import APIHandler
from tornado import web

from .agent_workspace_handler import (
    _ANSI_ESCAPE_RE,
    _collect_terminals_snapshot,
    _get_store,
)
from .node_ws_tunnel import get_node_ws_manager
from .remote_nodes_handler import (
    _send_input_to_local_terminal,
    get_remote_node_registry,
    make_remote_terminal_name,
    parse_remote_terminal_name,
)
from .standalone_agent import (
    _collect_git_summary,
    _extract_agent_transcript_turns,
)
from .harness_setup import get_install_script_text

node_join_info_path = r"/lab/api/nodes/join-info"
node_join_script_path = r"/lab/api/nodes/join-script"
node_join_agent_py_path = r"/lab/api/nodes/join-agent\.py"
node_install_script_path = r"/lab/api/nodes/install-script"
node_ssh_deploy_path = r"/lab/api/nodes/ssh-deploy"
terminal_context_path = r"/lab/api/terminal-context/(?P<name>[^/]+)"
sibling_terminal_path = r"/lab/api/terminals/sibling"
bus_messages_path = r"/lab/api/bus/messages"
bus_events_path = r"/lab/api/bus/events"
bus_kv_path = r"/lab/api/bus/kv"
bus_kv_item_path = r"/lab/api/bus/kv/(?P<key>.+)"
bus_roles_path = r"/lab/api/bus/roles"

_STANDALONE_AGENT_FILE = Path(__file__).resolve().parent / "standalone_agent.py"
_INSTALL_SH_FILE = Path(__file__).resolve().parent.parent.parent / "install.sh"
_SAFE_SSH_TARGET_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._@:-]{0,160}$")
_SAFE_NODE_ID_RE = re.compile(r"^[A-Za-z0-9_.-]{1,64}$")
_MAX_BUS_MESSAGES = 500
_MAX_BUS_EVENTS = 500
_MAX_BUS_KV = 200
_MAX_BUS_VALUE_CHARS = 65536
_MAX_BUS_WAITERS = 64

_JOIN_BOOTSTRAP_SCRIPT = r"""#!/usr/bin/env bash
set -euo pipefail

HUB=""
TOKEN=""
NODE_ID=""
NODE_NAME=""
DAEMON=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --hub) HUB="${2:-}"; shift 2 ;;
    --token) TOKEN="${2:-}"; shift 2 ;;
    --id) NODE_ID="${2:-}"; shift 2 ;;
    --name) NODE_NAME="${2:-}"; shift 2 ;;
    --daemon|-d) DAEMON=1; shift ;;
    --foreground|-f) DAEMON=0; shift ;;
    *) shift ;;
  esac
done

if [[ -z "$HUB" ]]; then
  echo "[orbitterm-join] Error: --hub <url> is required" >&2
  exit 2
fi

if [[ -z "$NODE_ID" ]]; then
  NODE_ID="$(hostname -s 2>/dev/null || hostname || echo node)"
fi
if [[ -z "$NODE_NAME" ]]; then
  NODE_NAME="$NODE_ID"
fi

SAFE_ID="$(printf '%s' "$NODE_ID" | tr -c 'A-Za-z0-9_-' '_')"
ARGS=(--hub "$HUB" --id "$NODE_ID" --name "$NODE_NAME")
export ORBITTERM_HUB_TOKEN="$TOKEN"

start_agent() {
  local runner=("$@")
  if [[ "$DAEMON" -eq 1 ]]; then
    local state_dir="${HOME}/.orbitterm"
    mkdir -p "$state_dir"
    chmod 700 "$state_dir" 2>/dev/null || true
    local pid_file="${state_dir}/node_${SAFE_ID}.pid"
    local log_file="${state_dir}/node_${SAFE_ID}.log"
    if [[ -f "$pid_file" ]]; then
      local old_pid
      old_pid="$(cat "$pid_file" 2>/dev/null || true)"
      if [[ -n "$old_pid" ]] && kill -0 "$old_pid" 2>/dev/null; then
        kill "$old_pid" 2>/dev/null || true
        sleep 0.3
      fi
    fi
    nohup "${runner[@]}" >>"$log_file" 2>&1 </dev/null &
    local new_pid=$!
    echo "$new_pid" >"$pid_file"
    sleep 0.6
    if kill -0 "$new_pid" 2>/dev/null; then
      echo "[orbitterm-join] Connected in background (pid=${new_pid}, id=${NODE_ID}, hub=${HUB})"
      echo "[orbitterm-join] Log: ${log_file} | Stop: kill ${new_pid}"
      exit 0
    else
      echo "[orbitterm-join] Agent exited early. Recent log:" >&2
      tail -n 20 "$log_file" >&2 || true
      exit 1
    fi
  fi
  exec "${runner[@]}"
}

if command -v jlab >/dev/null 2>&1; then
  echo "[orbitterm-join] Using installed 'jlab agent' -> $HUB (id=$NODE_ID)"
  start_agent jlab agent "${ARGS[@]}"
fi

if command -v python3 >/dev/null 2>&1 && python3 -c "import jupyterlab.jlab_cli" >/dev/null 2>&1; then
  echo "[orbitterm-join] Using 'python3 -m jupyterlab.jlab_cli agent' -> $HUB (id=$NODE_ID)"
  start_agent python3 -m jupyterlab.jlab_cli agent "${ARGS[@]}"
fi

if ! command -v python3 >/dev/null 2>&1; then
  echo "[orbitterm-join] Error: python3 is required on the remote machine." >&2
  exit 1
fi

STATE_DIR="${HOME}/.orbitterm"
mkdir -p "$STATE_DIR"
chmod 700 "$STATE_DIR" 2>/dev/null || true
AGENT_FILE="${STATE_DIR}/standalone_agent.py"

AGENT_URL="${HUB%/}/lab/api/nodes/join-agent.py"
CURL_AUTH=()
if [[ -n "$TOKEN" ]]; then
  CURL_AUTH=(-H "Authorization: token ${TOKEN}")
fi

echo "[orbitterm-join] Bootstrapping zero-install Python 3 connector from $HUB (id=$NODE_ID)..."
curl -fsSL "${CURL_AUTH[@]}" "$AGENT_URL" -o "$AGENT_FILE"
chmod 700 "$AGENT_FILE"
start_agent python3 "$AGENT_FILE" "${ARGS[@]}"
"""


def _detect_lan_ip() -> str | None:
    """Return this host's preferred outbound LAN/K8S IPv4 address without sending packets."""
    for env_key in ("POD_IP", "MY_POD_IP", "HOST_IP"):
        cand = os.environ.get(env_key, "").strip()
        if cand and not cand.startswith("127.") and ":" not in cand:
            return cand
    for target in (("10.255.255.255", 1), ("8.8.8.8", 80), ("1.1.1.1", 80)):
        sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        try:
            sock.connect(target)
            ip = sock.getsockname()[0]
            if ip and not ip.startswith("127."):
                return ip
        except OSError:
            continue
        finally:
            sock.close()
    try:
        ip = socket.gethostbyname(socket.gethostname())
        if ip and not ip.startswith("127."):
            return ip
    except OSError:
        pass
    return None


def _get_server_token(settings: dict[str, Any]) -> str:
    """Extract the active Jupyter Server authentication token if configured."""
    token = settings.get("token")
    if isinstance(token, str) and token:
        return token
    idp = settings.get("identity_provider")
    if idp is not None:
        tok = getattr(idp, "token", "")
        if isinstance(tok, str) and tok:
            return tok
    page_cfg = settings.get("page_config_data")
    if isinstance(page_cfg, dict):
        tok = page_cfg.get("token")
        if isinstance(tok, str) and tok:
            return tok
    return ""


def _build_join_commands(hub_url: str, token: str, node_id: str = '$(hostname -s)') -> dict[str, str]:
    clean_hub = hub_url.strip().rstrip("/")
    hub_q = shlex.quote(clean_hub)
    id_part = '"$(hostname -s)"' if node_id == "$(hostname -s)" else shlex.quote(node_id)
    if token:
        tok_q = shlex.quote(token)
        auth_q = shlex.quote(f"Authorization: token {token}")
        jlab_cmd = f"jlab agent --hub {hub_q} --token {tok_q} --id {id_part}"
        bootstrap_cmd = (
            f"curl -fsSL -H {auth_q} {shlex.quote(clean_hub + '/lab/api/nodes/join-script')} "
            f"| bash -s -- --daemon --hub {hub_q} --token {tok_q} --id {id_part}"
        )
    else:
        jlab_cmd = f"jlab agent --hub {hub_q} --id {id_part}"
        bootstrap_cmd = (
            f"curl -fsSL {shlex.quote(clean_hub + '/lab/api/nodes/join-script')} "
            f"| bash -s -- --daemon --hub {hub_q} --id {id_part}"
        )
    return {
        "jlabCmd": jlab_cmd,
        "bootstrapCmd": bootstrap_cmd,
    }


def _read_local_terminal_plain(settings: dict[str, Any], term_name: str, max_chars: int = 65536) -> str:
    """Read recent plain-text output from a local Rust PTY or terminado session."""
    daemon = settings.get("rust_pty_daemon")
    if daemon is not None and getattr(daemon, "is_running", False):
        try:
            raw = daemon.get_history(term_name, max_bytes=max_chars, plain=True)
            if isinstance(raw, str):
                return raw
        except Exception:
            pass
    term_manager = settings.get("terminal_manager")
    terminals: dict[str, Any] = getattr(term_manager, "terminals", {}) or {}
    term = terminals.get(term_name)
    if term is None:
        return ""
    buf = getattr(term, "read_buffer", None)
    if buf is None:
        return ""
    try:
        joined = "".join(list(buf))
    except Exception:
        return ""
    cleaned = _ANSI_ESCAPE_RE.sub("", joined).replace("\r\n", "\n").replace("\r", "\n")
    return cleaned[-max_chars:]


def collect_local_terminal_context(
    settings: dict[str, Any],
    term_name: str,
    *,
    max_turns: int = 8,
    max_lines: int = 50,
) -> dict[str, Any]:
    """Build a read-only context snapshot for one local terminal (zero PTY writes)."""
    store = _get_store(settings)
    term_manager = settings.get("terminal_manager")
    terminals: dict[str, Any] = getattr(term_manager, "terminals", {}) or {}
    term = terminals.get(term_name)
    if term is None:
        raise FileNotFoundError(f"Terminal not found: {term_name}")

    snap = _collect_terminals_snapshot(store, [(term_name, term)], True)
    telem = dict(snap.get(term_name) or {"name": term_name})
    cwd = telem.get("cwd") if isinstance(telem.get("cwd"), str) else None
    agent_kind = telem.get("agentKind") if isinstance(telem.get("agentKind"), str) else None
    git_summary = _collect_git_summary(cwd) if cwd else telem.get("git")
    transcript = _extract_agent_transcript_turns(agent_kind, cwd, max_turns=max_turns)
    plain_text = _read_local_terminal_plain(settings, term_name, max_chars=65536)
    tail_lines = [ln for ln in plain_text.splitlines() if ln.strip()][-max_lines:]
    bus = get_orbit_bus(settings)
    role_meta = bus.get_role(term_name)

    return {
        "ok": True,
        "terminal": term_name,
        "nodeId": "local",
        "readOnly": True,
        "cwd": cwd,
        "foregroundProcess": telem.get("foregroundProcess"),
        "hasActiveChild": bool(telem.get("hasActiveChild")),
        "agentKind": agent_kind,
        "isInteractiveAgent": bool(agent_kind),
        "hook": telem.get("hook"),
        "role": role_meta.get("role") if role_meta else ("agent" if agent_kind else "shell"),
        "alias": role_meta.get("alias") if role_meta else None,
        "parentTerminal": role_meta.get("parentTerminal") if role_meta else None,
        "git": git_summary,
        "agentContext": transcript,
        "tailLines": tail_lines,
        "recentOutput": "\n".join(tail_lines),
    }


def check_local_foreground_guard(
    settings: dict[str, Any],
    term_name: str,
    target_mode: str,
) -> tuple[bool, str | None, str | None]:
    """Verify whether writing to `term_name` is allowed under `target_mode` (`auto|shell|agent`).

    Returns `(allowed, error_message, detected_agent_kind)`.
    """
    mode = (target_mode or "auto").strip().lower()
    if mode not in ("auto", "shell", "agent"):
        return False, f"Invalid targetMode '{target_mode}' (expected auto|shell|agent)", None
    if mode == "auto":
        return True, None, None

    store = _get_store(settings)
    term_manager = settings.get("terminal_manager")
    terminals: dict[str, Any] = getattr(term_manager, "terminals", {}) or {}
    term = terminals.get(term_name)
    if term is None:
        return True, None, None
    snap = _collect_terminals_snapshot(store, [(term_name, term)], False)
    telem = snap.get(term_name) or {}
    agent_kind = telem.get("agentKind")
    fg = telem.get("foregroundProcess")
    if mode == "shell" and agent_kind:
        return (
            False,
            f"Foreground Guard blocked shell write: terminal '{term_name}' is running interactive "
            f"agent '{agent_kind}' ({fg or agent_kind}). Use --to-agent (targetMode='agent') to message "
            "the agent explicitly, or spawn a clean sibling shell via `jlab new --sibling-of` / "
            "`jlab exec --from-context`.",
            str(agent_kind),
        )
    if mode == "agent" and not agent_kind:
        return (
            False,
            f"Foreground Guard blocked agent write: terminal '{term_name}' is not running a detected "
            f"interactive agent (foreground: {fg or 'shell'}).",
            None,
        )
    return True, None, str(agent_kind) if agent_kind else None


class OrbitBusStore:
    """Thread-safe in-memory out-of-band bus for cross-machine terminals & agents."""

    def __init__(self) -> None:
        self._lock = threading.RLock()
        self._msg_seq = 0
        self._event_seq = 0
        self._messages: collections.deque[dict[str, Any]] = collections.deque(maxlen=_MAX_BUS_MESSAGES)
        self._events: collections.deque[dict[str, Any]] = collections.deque(maxlen=_MAX_BUS_EVENTS)
        self._kv: dict[str, dict[str, Any]] = {}
        self._roles: dict[str, dict[str, Any]] = {}
        self._aliases: dict[str, str] = {}
        self._msg_waiters: set[tuple[asyncio.AbstractEventLoop, asyncio.Event]] = set()
        self._event_waiters: set[tuple[asyncio.AbstractEventLoop, asyncio.Event]] = set()

    @staticmethod
    def _wake_waiters(waiters: list[tuple[asyncio.AbstractEventLoop, asyncio.Event]]) -> None:
        for loop, ev in waiters:
            try:
                if not loop.is_closed():
                    loop.call_soon_threadsafe(ev.set)
            except Exception:
                pass

    def resolve_target(self, target: str) -> str:
        clean = target.strip()
        with self._lock:
            return self._aliases.get(clean, clean)

    def set_role(
        self,
        terminal: str,
        *,
        role: str | None = None,
        alias: str | None = None,
        parent_terminal: str | None = None,
        node_id: str | None = None,
        cwd: str | None = None,
    ) -> dict[str, Any]:
        with self._lock:
            cur = dict(self._roles.get(terminal) or {"terminal": terminal})
            old_alias = cur.get("alias")
            if alias is not None:
                new_alias = alias.strip()
                if old_alias and self._aliases.get(old_alias) == terminal:
                    self._aliases.pop(old_alias, None)
                if new_alias:
                    self._aliases[new_alias] = terminal
                    cur["alias"] = new_alias
                else:
                    cur.pop("alias", None)
            if role is not None:
                cur["role"] = role.strip().lower() or "shell"
            if parent_terminal is not None:
                cur["parentTerminal"] = parent_terminal
            if node_id is not None:
                cur["nodeId"] = node_id
            if cwd is not None:
                cur["cwd"] = cwd
            cur["updatedAt"] = time.time()
            self._roles[terminal] = cur
            return dict(cur)

    def get_role(self, terminal: str) -> dict[str, Any] | None:
        with self._lock:
            rec = self._roles.get(terminal)
            return dict(rec) if rec else None

    def list_roles(self) -> list[dict[str, Any]]:
        with self._lock:
            return [dict(v) for v in self._roles.values()]

    def post_message(
        self,
        to: str,
        *,
        sender: str = "",
        topic: str = "default",
        text: str = "",
        data: Any = None,
    ) -> dict[str, Any]:
        serialized = json.dumps(data, ensure_ascii=False) if data is not None else ""
        if len(text) + len(serialized) > _MAX_BUS_VALUE_CHARS:
            raise ValueError(f"Message payload exceeds {_MAX_BUS_VALUE_CHARS} chars")
        with self._lock:
            self._msg_seq += 1
            resolved_to = self._aliases.get(to.strip(), to.strip())
            entry = {
                "id": self._msg_seq,
                "to": resolved_to,
                "rawTo": to.strip(),
                "from": sender.strip() or "anonymous",
                "topic": topic.strip() or "default",
                "text": text,
                "data": data,
                "timestamp": time.time(),
            }
            self._messages.append(entry)
            waiters = list(self._msg_waiters)
        self._wake_waiters(waiters)
        return dict(entry)

    def query_messages(
        self,
        *,
        to: str | None = None,
        topic: str | None = None,
        since: int = 0,
        limit: int = 50,
    ) -> tuple[int, list[dict[str, Any]]]:
        with self._lock:
            resolved_to = self._aliases.get(to.strip(), to.strip()) if to else None
            matched: list[dict[str, Any]] = []
            for m in self._messages:
                if m["id"] <= since:
                    continue
                if resolved_to and m["to"] not in (resolved_to, "*") and m.get("rawTo") != to:
                    continue
                if topic and not fnmatch.fnmatch(m["topic"], topic):
                    continue
                matched.append(dict(m))
            latest = self._msg_seq
        return latest, matched[-limit:]

    async def wait_messages(
        self,
        *,
        to: str | None = None,
        topic: str | None = None,
        since: int = 0,
        limit: int = 50,
        wait_seconds: float = 0.0,
        is_closed: Any = None,
    ) -> tuple[int, list[dict[str, Any]]]:
        latest, items = self.query_messages(to=to, topic=topic, since=since, limit=limit)
        if items or wait_seconds <= 0:
            return latest, items
        deadline = time.monotonic() + min(wait_seconds, 120.0)
        loop = asyncio.get_running_loop()
        ev = asyncio.Event()
        waiter = (loop, ev)
        with self._lock:
            if len(self._msg_waiters) >= _MAX_BUS_WAITERS:
                return latest, items
            self._msg_waiters.add(waiter)
        try:
            while True:
                if callable(is_closed) and is_closed():
                    return latest, []
                latest, items = self.query_messages(to=to, topic=topic, since=since, limit=limit)
                if items:
                    return latest, items
                rem = deadline - time.monotonic()
                if rem <= 0:
                    return latest, []
                ev.clear()
                try:
                    await asyncio.wait_for(ev.wait(), timeout=min(rem, 1.0))
                except asyncio.TimeoutError:
                    continue
        finally:
            with self._lock:
                self._msg_waiters.discard(waiter)

    def emit_event(
        self,
        event_type: str,
        *,
        source: str = "",
        data: Any = None,
    ) -> dict[str, Any]:
        serialized = json.dumps(data, ensure_ascii=False) if data is not None else ""
        if len(serialized) > _MAX_BUS_VALUE_CHARS:
            raise ValueError(f"Event payload exceeds {_MAX_BUS_VALUE_CHARS} chars")
        with self._lock:
            self._event_seq += 1
            entry = {
                "id": self._event_seq,
                "type": event_type.strip(),
                "source": source.strip() or "anonymous",
                "data": data,
                "timestamp": time.time(),
            }
            self._events.append(entry)
            waiters = list(self._event_waiters)
        self._wake_waiters(waiters)
        return dict(entry)

    def query_events(
        self,
        *,
        pattern: str | None = None,
        since: int = 0,
        limit: int = 50,
    ) -> tuple[int, list[dict[str, Any]]]:
        with self._lock:
            matched: list[dict[str, Any]] = []
            for e in self._events:
                if e["id"] <= since:
                    continue
                if pattern and not fnmatch.fnmatch(e["type"], pattern):
                    continue
                matched.append(dict(e))
            latest = self._event_seq
        return latest, matched[-limit:]

    async def wait_events(
        self,
        *,
        pattern: str | None = None,
        since: int = 0,
        limit: int = 50,
        wait_seconds: float = 0.0,
        is_closed: Any = None,
    ) -> tuple[int, list[dict[str, Any]]]:
        latest, items = self.query_events(pattern=pattern, since=since, limit=limit)
        if items or wait_seconds <= 0:
            return latest, items
        deadline = time.monotonic() + min(wait_seconds, 120.0)
        loop = asyncio.get_running_loop()
        ev = asyncio.Event()
        waiter = (loop, ev)
        with self._lock:
            if len(self._event_waiters) >= _MAX_BUS_WAITERS:
                return latest, items
            self._event_waiters.add(waiter)
        try:
            while True:
                if callable(is_closed) and is_closed():
                    return latest, []
                latest, items = self.query_events(pattern=pattern, since=since, limit=limit)
                if items:
                    return latest, items
                rem = deadline - time.monotonic()
                if rem <= 0:
                    return latest, []
                ev.clear()
                try:
                    await asyncio.wait_for(ev.wait(), timeout=min(rem, 1.0))
                except asyncio.TimeoutError:
                    continue
        finally:
            with self._lock:
                self._event_waiters.discard(waiter)

    def _prune_expired_kv_locked(self, now: float) -> None:
        expired = [
            k
            for k, v in self._kv.items()
            if isinstance(v.get("expiresAt"), (int, float)) and v["expiresAt"] > 0 and now >= v["expiresAt"]
        ]
        for k in expired:
            self._kv.pop(k, None)

    def set_kv(
        self,
        key: str,
        value: Any,
        *,
        updated_by: str = "",
        ttl_seconds: float = 0.0,
    ) -> dict[str, Any]:
        clean_key = key.strip()
        if not clean_key or len(clean_key) > 200:
            raise ValueError("Invalid key (1..200 chars)")
        serialized = json.dumps(value, ensure_ascii=False)
        if len(serialized) > _MAX_BUS_VALUE_CHARS:
            raise ValueError(f"Value exceeds {_MAX_BUS_VALUE_CHARS} chars")
        now = time.time()
        with self._lock:
            self._prune_expired_kv_locked(now)
            if clean_key not in self._kv and len(self._kv) >= _MAX_BUS_KV:
                raise ValueError(f"Maximum KV keys ({_MAX_BUS_KV}) reached")
            entry = {
                "key": clean_key,
                "value": value,
                "updatedBy": updated_by.strip() or "anonymous",
                "updatedAt": now,
                "expiresAt": (now + ttl_seconds) if ttl_seconds > 0 else 0,
            }
            self._kv[clean_key] = entry
            return dict(entry)

    def get_kv(self, key: str) -> dict[str, Any] | None:
        now = time.time()
        with self._lock:
            self._prune_expired_kv_locked(now)
            rec = self._kv.get(key.strip())
            return dict(rec) if rec else None

    def list_kv(self, prefix: str = "") -> list[dict[str, Any]]:
        now = time.time()
        with self._lock:
            self._prune_expired_kv_locked(now)
            out = [
                dict(v)
                for k, v in sorted(self._kv.items())
                if not prefix or k.startswith(prefix)
            ]
            return out

    def delete_kv(self, key: str) -> bool:
        with self._lock:
            return self._kv.pop(key.strip(), None) is not None


def get_orbit_bus(settings: dict[str, Any]) -> OrbitBusStore:
    bus = settings.get("orbitterm_bus")
    if isinstance(bus, OrbitBusStore):
        return bus
    bus = OrbitBusStore()
    settings["orbitterm_bus"] = bus
    return bus


class NodeJoinInfoHandler(APIHandler):
    """Return ready-to-paste one-click cluster join commands with auto-detected LAN IP & token."""

    auth_resource = "terminals"

    @web.authenticated
    @authorized
    async def get(self) -> None:
        base_url = str(self.settings.get("base_url") or "/")
        prefix = "/" + base_url.strip("/") if base_url.strip("/") else ""
        proto = self.request.protocol or "http"
        req_host = self.request.host or "127.0.0.1:8888"
        request_origin = f"{proto}://{req_host}{prefix}"

        # Extract port from request host if present
        parsed_host = urllib.parse.urlparse(f"{proto}://{req_host}")
        hostname_only = (parsed_host.hostname or "").lower()
        port_part = f":{parsed_host.port}" if parsed_host.port else ""
        lan_ip = await asyncio.to_thread(_detect_lan_ip)
        lan_origin = f"{proto}://{lan_ip}{port_part}{prefix}" if lan_ip else request_origin

        is_loopback = hostname_only in ("localhost", "127.0.0.1", "::1", "0.0.0.0")
        recommended_hub = lan_origin if (is_loopback and lan_ip) else request_origin
        serverapp = self.settings.get("serverapp")
        bind_ip = str(getattr(serverapp, "ip", "") or "").strip().lower()
        loopback_only = bind_ip in ("localhost", "127.0.0.1", "::1")
        token = _get_server_token(self.settings)
        cmds = _build_join_commands(recommended_hub, token)
        self.finish(
            json.dumps(
                {
                    "ok": True,
                    "hostname": socket.gethostname(),
                    "requestOrigin": request_origin,
                    "lanOrigin": lan_origin,
                    "lanIp": lan_ip,
                    "bindIp": bind_ip,
                    "loopbackOnly": loopback_only,
                    "isLoopback": is_loopback,
                    "recommendedHub": recommended_hub,
                    "token": token,
                    "hasToken": bool(token),
                    "jlabCmd": cmds["jlabCmd"],
                    "bootstrapCmd": cmds["bootstrapCmd"],
                }
            )
        )


class NodeJoinScriptHandler(APIHandler):
    """Serve the one-liner bash bootstrap script that prefers `jlab agent` or falls back to stdlib."""

    auth_resource = "terminals"

    @web.authenticated
    @authorized
    def get(self) -> None:
        self.set_header("Content-Type", "text/x-shellscript; charset=utf-8")
        self.set_header("Cache-Control", "no-store")
        self.finish(_JOIN_BOOTSTRAP_SCRIPT)


class NodeJoinAgentScriptHandler(APIHandler):
    """Serve the zero-dependency standalone Python 3 Reverse WS Tunnel Agent."""

    auth_resource = "terminals"

    @web.authenticated
    @authorized
    def get(self) -> None:
        if not _STANDALONE_AGENT_FILE.is_file():
            self.set_status(404)
            self.finish("Standalone agent script not found")
            return
        self.set_header("Content-Type", "text/x-python; charset=utf-8")
        self.set_header("Cache-Control", "no-store")
        self.finish(_STANDALONE_AGENT_FILE.read_text(encoding="utf-8"))


class NodeInstallScriptHandler(APIHandler):
    """Serve the one-line OrbitTerm + multi-harness installer script (`install.sh`)."""

    auth_resource = "terminals"

    @web.authenticated
    @authorized
    def get(self) -> None:
        self.set_header("Content-Type", "text/x-shellscript; charset=utf-8")
        self.set_header("Cache-Control", "no-store")
        self.finish(get_install_script_text())


class SshDeployNodeHandler(APIHandler):
    """One-click push deploy a zero-install worker connector (or full OrbitTerm) to a remote host over SSH."""

    auth_resource = "terminals"

    @web.authenticated
    @authorized
    async def post(self) -> None:
        body = self.get_json_body() or {}
        target = str(body.get("target") or "").strip()
        if not target or not _SAFE_SSH_TARGET_RE.match(target):
            self.set_status(400)
            self.finish(
                json.dumps(
                    {
                        "ok": False,
                        "error": "Invalid SSH target (expected e.g. 'user@10.0.0.5' or an SSH config host alias).",
                    }
                )
            )
            return

        try:
            ssh_port = int(body.get("port") or 22)
            if not (1 <= ssh_port <= 65535):
                raise ValueError("port out of range")
        except (TypeError, ValueError):
            self.set_status(400)
            self.finish(json.dumps({"ok": False, "error": "SSH port must be between 1 and 65535."}))
            return

        raw_node_id = str(body.get("nodeId") or "").strip()
        if raw_node_id and not _SAFE_NODE_ID_RE.match(raw_node_id):
            self.set_status(400)
            self.finish(json.dumps({"ok": False, "error": "Invalid nodeId (use a-z, 0-9, _, -, .)."}))
            return

        display_name = str(body.get("name") or "").strip()[:80]
        install_full = bool(body.get("installFull", False))

        # Resolve reachable Hub URL for the remote machine to dial back into.
        hub_url = str(body.get("hubUrl") or "").strip().rstrip("/")
        if not hub_url:
            base_url = str(self.settings.get("base_url") or "/")
            prefix = "/" + base_url.strip("/") if base_url.strip("/") else ""
            proto = self.request.protocol or "http"
            req_host = self.request.host or "127.0.0.1:8888"
            parsed_host = urllib.parse.urlparse(f"{proto}://{req_host}")
            port_part = f":{parsed_host.port}" if parsed_host.port else ""
            lan_ip = await asyncio.to_thread(_detect_lan_ip)
            if (parsed_host.hostname or "").lower() in ("localhost", "127.0.0.1", "::1", "0.0.0.0") and lan_ip:
                hub_url = f"{proto}://{lan_ip}{port_part}{prefix}"
            else:
                hub_url = f"{proto}://{req_host}{prefix}"
        token = _get_server_token(self.settings)

        ssh_bin = os.environ.get("ORBITTERM_SSH_BIN") or "ssh"
        ssh_cmd = [
            ssh_bin,
            "-o",
            "BatchMode=yes",
            "-o",
            "ConnectTimeout=10",
            "-o",
            "StrictHostKeyChecking=accept-new",
            "-p",
            str(ssh_port),
            "--",
            target,
            "bash -s",
        ]

        if install_full:
            install_b64 = base64.b64encode(get_install_script_text().encode("utf-8")).decode("ascii")
            remote_script = (
                "set -euo pipefail\n"
                "mkdir -p \"$HOME/.orbitterm\"\n"
                "python3 -c \"import base64,sys; open(sys.argv[1],'wb').write(base64.b64decode(sys.stdin.read()))\" \"$HOME/.orbitterm/install.sh\" <<'__ORBITTERM_INST_B64__'\n"
                f"{install_b64}\n"
                "__ORBITTERM_INST_B64__\n"
                "chmod 700 \"$HOME/.orbitterm/install.sh\"\n"
                "bash \"$HOME/.orbitterm/install.sh\" --no-start\n"
            )
            timeout_s = 180.0
        else:
            if not _STANDALONE_AGENT_FILE.is_file():
                self.set_status(500)
                self.finish(json.dumps({"ok": False, "error": "standalone_agent.py not found on Hub host"}))
                return
            agent_b64 = base64.b64encode(_STANDALONE_AGENT_FILE.read_bytes()).decode("ascii")
            # Push standalone_agent.py directly over SSH stdin and start background daemon
            # (token is written to a 0600 env file so it never appears in ps aux).
            remote_script = (
                "set -euo pipefail\n"
                "if ! command -v python3 >/dev/null 2>&1; then\n"
                "  echo 'Error: python3 is required on the remote host' >&2\n"
                "  exit 12\n"
                "fi\n"
                "STATE_DIR=\"$HOME/.orbitterm\"\n"
                "mkdir -p \"$STATE_DIR\"\n"
                "chmod 700 \"$STATE_DIR\"\n"
                f"NODE_ID={shlex.quote(raw_node_id)}\n"
                "if [ -z \"$NODE_ID\" ]; then\n"
                "  NODE_ID=\"$(hostname -s 2>/dev/null || hostname || echo node)\"\n"
                "fi\n"
                f"NODE_NAME={shlex.quote(display_name)}\n"
                "if [ -z \"$NODE_NAME\" ]; then\n"
                "  NODE_NAME=\"$NODE_ID\"\n"
                "fi\n"
                "SAFE_ID=\"$(printf '%s' \"$NODE_ID\" | tr -c 'A-Za-z0-9_' '_' | tr '[:upper:]' '[:lower:]')\"\n"
                "AGENT_PY=\"$STATE_DIR/standalone_agent.py\"\n"
                "ENV_FILE=\"$STATE_DIR/node_${SAFE_ID}.env\"\n"
                "PID_FILE=\"$STATE_DIR/node_${SAFE_ID}.pid\"\n"
                "LOG_FILE=\"$STATE_DIR/node_${SAFE_ID}.log\"\n"
                "python3 -c \"import base64,sys; open(sys.argv[1],'wb').write(base64.b64decode(sys.stdin.read()))\" \"$AGENT_PY\" <<'__ORBITTERM_AGENT_B64__'\n"
                f"{agent_b64}\n"
                "__ORBITTERM_AGENT_B64__\n"
                "chmod 700 \"$AGENT_PY\"\n"
                "umask 077\n"
                f"printf 'export ORBITTERM_HUB_TOKEN=%s\\n' {shlex.quote(shlex.quote(token))} > \"$ENV_FILE\"\n"
                "if [ -f \"$PID_FILE\" ]; then\n"
                "  OLD_PID=\"$(cat \"$PID_FILE\" 2>/dev/null || true)\"\n"
                "  if [ -n \"$OLD_PID\" ] && kill -0 \"$OLD_PID\" 2>/dev/null; then\n"
                "    kill \"$OLD_PID\" 2>/dev/null || true\n"
                "    sleep 0.3\n"
                "  fi\n"
                "fi\n"
                "set -a; . \"$ENV_FILE\"; set +a\n"
                f"nohup python3 \"$AGENT_PY\" --hub {shlex.quote(hub_url)} --id \"$NODE_ID\" --name \"$NODE_NAME\" >>\"$LOG_FILE\" 2>&1 </dev/null &\n"
                "NEW_PID=$!\n"
                "echo \"$NEW_PID\" > \"$PID_FILE\"\n"
                "sleep 0.6\n"
                "if ! kill -0 \"$NEW_PID\" 2>/dev/null; then\n"
                "  tail -n 20 \"$LOG_FILE\" >&2 || true\n"
                "  exit 13\n"
                "fi\n"
                "echo \"ORBITTERM_DEPLOYED_NODE_ID=$SAFE_ID\"\n"
                "echo \"ORBITTERM_DEPLOYED_PID=$NEW_PID\"\n"
                "echo \"ORBITTERM_DEPLOYED_LOG=$LOG_FILE\"\n"
            )
            timeout_s = 30.0

        try:
            proc = await asyncio.create_subprocess_exec(
                *ssh_cmd,
                stdin=asyncio.subprocess.PIPE,
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.PIPE,
            )
            stdout_b, stderr_b = await asyncio.wait_for(
                proc.communicate(remote_script.encode("utf-8")),
                timeout=timeout_s,
            )
        except asyncio.TimeoutError:
            self.set_status(504)
            self.finish(json.dumps({"ok": False, "error": f"SSH deploy timed out connecting to {target}"}))
            return
        except FileNotFoundError:
            self.set_status(500)
            self.finish(json.dumps({"ok": False, "error": f"SSH client '{ssh_bin}' not found on Hub host"}))
            return
        except Exception as err:
            self.set_status(500)
            self.finish(json.dumps({"ok": False, "error": str(err)}))
            return

        stdout_text = stdout_b.decode("utf-8", errors="replace").strip()
        stderr_text = stderr_b.decode("utf-8", errors="replace").strip()
        if proc.returncode != 0:
            self.set_status(502)
            self.finish(
                json.dumps(
                    {
                        "ok": False,
                        "returncode": proc.returncode,
                        "error": stderr_text or stdout_text or f"SSH exited with code {proc.returncode}",
                        "hint": "Ensure passwordless SSH works (`ssh " + target + " true`) or use the Zero-Install curl|bash command.",
                    }
                )
            )
            return

        deployed_id = raw_node_id
        deployed_pid = ""
        deployed_log = ""
        for line in stdout_text.splitlines():
            if line.startswith("ORBITTERM_DEPLOYED_NODE_ID="):
                deployed_id = line.split("=", 1)[1].strip()
            elif line.startswith("ORBITTERM_DEPLOYED_PID="):
                deployed_pid = line.split("=", 1)[1].strip()
            elif line.startswith("ORBITTERM_DEPLOYED_LOG="):
                deployed_log = line.split("=", 1)[1].strip()

        online = False
        if not install_full and deployed_id:
            ws_mgr = get_node_ws_manager(self.settings)
            clean_id = re.sub(r"[^a-z0-9_]", "_", deployed_id.lower()).strip("_")
            clean_id = re.sub(r"_{2,}", "_", clean_id)
            for _ in range(25):
                if ws_mgr.get_channel(clean_id) is not None or ws_mgr.get_channel(deployed_id) is not None:
                    online = True
                    break
                await asyncio.sleep(0.3)

        self.finish(
            json.dumps(
                {
                    "ok": True,
                    "target": target,
                    "nodeId": deployed_id,
                    "hubUrl": hub_url,
                    "installFull": install_full,
                    "pid": deployed_pid,
                    "logPath": deployed_log,
                    "online": online,
                    "stdout": stdout_text[-2000:],
                }
            )
        )


class TerminalContextHandler(APIHandler):
    """Read-only Context Bridge (`/lab/api/terminal-context/<name>`) for local & remote terminals."""

    auth_resource = "terminals"

    @web.authenticated
    @authorized
    async def get(self, name: str) -> None:
        bus = get_orbit_bus(self.settings)
        resolved_name = bus.resolve_target(name)
        try:
            max_turns = max(1, min(30, int(self.get_argument("turns", "8"))))
        except ValueError:
            max_turns = 8
        try:
            max_lines = max(10, min(300, int(self.get_argument("lines", "50"))))
        except ValueError:
            max_lines = 50

        parsed = parse_remote_terminal_name(resolved_name)
        if parsed is not None:
            node_id, remote_name = parsed
            ch = get_node_ws_manager(self.settings).get_channel(node_id)
            if ch is not None:
                try:
                    res = await ch.rpc(
                        "terminal_context",
                        {"name": remote_name, "turns": max_turns, "lines": max_lines},
                        timeout=10.0,
                    )
                    if isinstance(res, dict):
                        res["terminal"] = resolved_name
                        res["remoteName"] = remote_name
                        res["nodeId"] = node_id
                        res["nodeName"] = ch.name
                        role_meta = bus.get_role(resolved_name)
                        if role_meta:
                            res["role"] = role_meta.get("role")
                            res["alias"] = role_meta.get("alias")
                            res["parentTerminal"] = role_meta.get("parentTerminal")
                    self.finish(json.dumps(res))
                    return
                except Exception as err:
                    self.set_status(502)
                    self.finish(json.dumps({"ok": False, "error": str(err)}))
                    return

            registry = get_remote_node_registry(self.settings)
            node = registry.get_node(node_id)
            if node is None:
                self.set_status(404)
                self.finish(json.dumps({"ok": False, "error": f"Remote node not found: {node_id}"}))
                return
            from .jupyter_control import _is_http_404_or_405, get_vanilla_terminal_pool

            if registry.get_node_flavor(node_id) == "vanilla":
                try:
                    _raw, tail = await get_vanilla_terminal_pool(self.settings).read_plain(
                        node, remote_name, lines=max_lines
                    )
                    self.finish(
                        json.dumps(
                            {
                                "ok": True,
                                "readOnly": True,
                                "flavor": "vanilla",
                                "terminal": resolved_name,
                                "remoteName": remote_name,
                                "nodeId": node_id,
                                "nodeName": node["name"],
                                "screenTail": tail,
                                "agentKind": None,
                                "git": {"isRepo": False},
                            }
                        )
                    )
                except Exception as err:
                    self.set_status(502)
                    self.finish(json.dumps({"ok": False, "error": str(err)}))
                return
            try:
                res = await asyncio.to_thread(
                    registry.request_json,
                    node,
                    "GET",
                    f"/lab/api/terminal-context/{urllib.parse.quote(remote_name, safe='')}?turns={max_turns}&lines={max_lines}",
                    None,
                    10.0,
                )
                if isinstance(res, dict):
                    res["terminal"] = resolved_name
                    res["remoteName"] = remote_name
                    res["nodeId"] = node_id
                    res["nodeName"] = node["name"]
                self.finish(json.dumps(res))
            except Exception as err:
                if _is_http_404_or_405(err):
                    registry.set_node_flavor(node_id, "vanilla")
                    try:
                        _raw, tail = await get_vanilla_terminal_pool(self.settings).read_plain(
                            node, remote_name, lines=max_lines
                        )
                        self.finish(
                            json.dumps(
                                {
                                    "ok": True,
                                    "readOnly": True,
                                    "flavor": "vanilla",
                                    "terminal": resolved_name,
                                    "remoteName": remote_name,
                                    "nodeId": node_id,
                                    "nodeName": node["name"],
                                    "screenTail": tail,
                                    "agentKind": None,
                                    "git": {"isRepo": False},
                                }
                            )
                        )
                        return
                    except Exception as v_err:
                        self.set_status(502)
                        self.finish(json.dumps({"ok": False, "error": str(v_err)}))
                        return
                self.set_status(502)
                self.finish(json.dumps({"ok": False, "error": str(err)}))
            return

        try:
            ctx = await asyncio.to_thread(
                collect_local_terminal_context,
                self.settings,
                resolved_name,
                max_turns=max_turns,
                max_lines=max_lines,
            )
            self.finish(json.dumps(ctx))
        except FileNotFoundError as err:
            self.set_status(404)
            self.finish(json.dumps({"ok": False, "error": str(err)}))
        except Exception as err:
            self.set_status(500)
            self.finish(json.dumps({"ok": False, "error": str(err)}))


class SiblingTerminalHandler(APIHandler):
    """Spawn a clean same-host, same-CWD sibling Shell PTY linked to a source Agent terminal."""

    auth_resource = "terminals"

    @web.authenticated
    @authorized
    async def post(self) -> None:
        body = self.get_json_body() or {}
        bus = get_orbit_bus(self.settings)
        source_raw = str(body.get("source") or "").strip()
        if not source_raw:
            self.set_status(400)
            self.finish(json.dumps({"ok": False, "error": "'source' terminal is required"}))
            return
        source = bus.resolve_target(source_raw)
        command = str(body.get("command") or "").strip()
        press_enter = bool(body.get("enter", True))
        alias = str(body.get("alias") or "").strip() or None
        role = str(body.get("role") or "exec").strip().lower() or "exec"

        # 1. Read-only inspect source terminal to resolve host & CWD without touching its PTY
        parsed = parse_remote_terminal_name(source)
        cwd: str | None = None
        source_agent_kind: str | None = None
        node_id = "local"

        if parsed is not None:
            node_id, remote_name = parsed
            ch = get_node_ws_manager(self.settings).get_channel(node_id)
            if ch is not None:
                try:
                    ctx = await ch.rpc("terminal_context", {"name": remote_name, "turns": 1, "lines": 10}, timeout=8.0)
                    if isinstance(ctx, dict):
                        cwd = ctx.get("cwd") if isinstance(ctx.get("cwd"), str) else None
                        source_agent_kind = ctx.get("agentKind")
                except Exception:
                    telem = get_node_ws_manager(self.settings).collect_ws_telemetry().get(source) or {}
                    cwd = telem.get("cwd") if isinstance(telem.get("cwd"), str) else None
                    source_agent_kind = telem.get("agentKind")
                created_res = await ch.rpc("create_terminal", {"cwd": cwd} if cwd else {}, timeout=10.0)
                term_info = created_res.get("terminal") if isinstance(created_res, dict) else None
                rname = str((term_info or {}).get("name") or "")
                if not rname:
                    self.set_status(502)
                    self.finish(json.dumps({"ok": False, "error": "Remote node returned empty terminal name"}))
                    return
                new_term = make_remote_terminal_name(node_id, rname)
                if command:
                    await asyncio.sleep(0.25)
                    await ch.rpc(
                        "terminal_send",
                        {"name": rname, "text": command, "enter": press_enter, "targetMode": "shell"},
                        timeout=6.0,
                    )
            else:
                registry = get_remote_node_registry(self.settings)
                node = registry.get_node(node_id)
                if node is None:
                    self.set_status(404)
                    self.finish(json.dumps({"ok": False, "error": f"Remote node not found: {node_id}"}))
                    return
                try:
                    ctx = await asyncio.to_thread(
                        registry.request_json,
                        node,
                        "GET",
                        f"/lab/api/terminal-context/{urllib.parse.quote(remote_name, safe='')}?turns=1&lines=10",
                        None,
                        6.0,
                    )
                    if isinstance(ctx, dict):
                        cwd = ctx.get("cwd") if isinstance(ctx.get("cwd"), str) else None
                        source_agent_kind = ctx.get("agentKind")
                except Exception:
                    pass
                from .jupyter_control import _is_http_404_or_405, get_vanilla_terminal_pool

                try:
                    created = await asyncio.to_thread(
                        registry.request_json,
                        node,
                        "POST",
                        "/api/terminals",
                        {"cwd": cwd} if cwd else {},
                        10.0,
                    )
                except Exception:
                    created = await asyncio.to_thread(
                        registry.request_json, node, "POST", "/api/terminals", None, 10.0
                    )
                rname = str(created.get("name") or "")
                if not rname:
                    self.set_status(502)
                    self.finish(json.dumps({"ok": False, "error": "Remote node returned empty terminal name"}))
                    return
                registry.add_cached_terminal(node_id, rname, created.get("last_activity") or utcnow().isoformat())
                new_term = make_remote_terminal_name(node_id, rname)
                if registry.get_node_flavor(node_id) == "vanilla":
                    pool = get_vanilla_terminal_pool(self.settings)
                    await pool.attach(node, rname, initial_wait=0.35)
                    if command:
                        payload_str = f"{command}\r" if (press_enter and not command.endswith(("\r", "\n"))) else command
                        await pool.send_input(node, rname, payload_str)
                elif command:
                    await asyncio.sleep(0.25)
                    try:
                        await asyncio.to_thread(
                            registry.request_json,
                            node,
                            "POST",
                            f"/lab/api/terminal-send/{urllib.parse.quote(rname, safe='')}",
                            {"text": command, "enter": press_enter, "targetMode": "shell"},
                            6.0,
                        )
                    except Exception as err:
                        if _is_http_404_or_405(err):
                            registry.set_node_flavor(node_id, "vanilla")
                            payload_str = f"{command}\r" if (press_enter and not command.endswith(("\r", "\n"))) else command
                            await get_vanilla_terminal_pool(self.settings).send_input(node, rname, payload_str)
                        else:
                            raise
        else:
            try:
                ctx = await asyncio.to_thread(
                    collect_local_terminal_context, self.settings, source, max_turns=1, max_lines=10
                )
                cwd = ctx.get("cwd") if isinstance(ctx.get("cwd"), str) else None
                source_agent_kind = ctx.get("agentKind")
            except FileNotFoundError as err:
                self.set_status(404)
                self.finish(json.dumps({"ok": False, "error": str(err)}))
                return

            term_manager = self.settings.get("terminal_manager")
            if term_manager is None:
                self.set_status(500)
                self.finish(json.dumps({"ok": False, "error": "terminal_manager unavailable"}))
                return
            create_kwargs: dict[str, Any] = {}
            if cwd and os.path.isdir(cwd):
                create_kwargs["cwd"] = cwd
            created_local = term_manager.create(**create_kwargs)
            if asyncio.iscoroutine(created_local):
                created_local = await created_local
            new_term = str(created_local.get("name") or "")
            if not new_term:
                self.set_status(500)
                self.finish(json.dumps({"ok": False, "error": "Failed to create local sibling terminal"}))
                return
            if command:
                await asyncio.sleep(0.25)
                payload = f"{command}\r" if (press_enter and not command.endswith(("\r", "\n"))) else command
                await _send_input_to_local_terminal(self.settings, new_term, payload)

        role_record = bus.set_role(
            new_term,
            role=role,
            alias=alias,
            parent_terminal=source,
            node_id=node_id,
            cwd=cwd,
        )
        self.finish(
            json.dumps(
                {
                    "ok": True,
                    "terminal": new_term,
                    "source": source,
                    "sourceAgentKind": source_agent_kind,
                    "nodeId": node_id,
                    "cwd": cwd,
                    "role": role_record,
                    "commandDispatched": bool(command),
                }
            )
        )


class BusMessagesHandler(APIHandler):
    """Out-of-band terminal mailbox (`GET` poll/wait, `POST` send)."""

    auth_resource = "terminals"

    def initialize(self) -> None:
        self._client_closed = False

    def on_connection_close(self) -> None:
        self._client_closed = True

    @web.authenticated
    @authorized
    async def get(self) -> None:
        bus = get_orbit_bus(self.settings)
        to = self.get_argument("to", "").strip() or None
        topic = self.get_argument("topic", "").strip() or None
        try:
            since = max(0, int(self.get_argument("since", "0")))
        except ValueError:
            since = 0
        try:
            limit = max(1, min(200, int(self.get_argument("limit", "50"))))
        except ValueError:
            limit = 50
        try:
            wait_s = max(0.0, min(120.0, float(self.get_argument("wait", "0"))))
        except ValueError:
            wait_s = 0.0
        latest, items = await bus.wait_messages(
            to=to,
            topic=topic,
            since=since,
            limit=limit,
            wait_seconds=wait_s,
            is_closed=lambda: self._client_closed,
        )
        if not self._client_closed:
            self.finish(json.dumps({"ok": True, "latestId": latest, "messages": items}))

    @web.authenticated
    @authorized
    async def post(self) -> None:
        body = self.get_json_body() or {}
        to = str(body.get("to") or "").strip()
        if not to:
            self.set_status(400)
            self.finish(json.dumps({"ok": False, "error": "'to' target is required"}))
            return
        bus = get_orbit_bus(self.settings)
        try:
            entry = bus.post_message(
                to,
                sender=str(body.get("from") or ""),
                topic=str(body.get("topic") or "default"),
                text=str(body.get("text") or ""),
                data=body.get("data"),
            )
        except ValueError as err:
            self.set_status(400)
            self.finish(json.dumps({"ok": False, "error": str(err)}))
            return
        self.finish(json.dumps({"ok": True, "message": entry}))


class BusEventsHandler(APIHandler):
    """Out-of-band cross-machine event pub/sub (`POST` emit, `GET` query/wait)."""

    auth_resource = "terminals"

    def initialize(self) -> None:
        self._client_closed = False

    def on_connection_close(self) -> None:
        self._client_closed = True

    @web.authenticated
    @authorized
    async def get(self) -> None:
        bus = get_orbit_bus(self.settings)
        pattern = self.get_argument("pattern", "").strip() or None
        try:
            since = max(0, int(self.get_argument("since", "0")))
        except ValueError:
            since = 0
        try:
            limit = max(1, min(200, int(self.get_argument("limit", "50"))))
        except ValueError:
            limit = 50
        try:
            wait_s = max(0.0, min(120.0, float(self.get_argument("wait", "0"))))
        except ValueError:
            wait_s = 0.0
        latest, items = await bus.wait_events(
            pattern=pattern,
            since=since,
            limit=limit,
            wait_seconds=wait_s,
            is_closed=lambda: self._client_closed,
        )
        if not self._client_closed:
            self.finish(json.dumps({"ok": True, "latestId": latest, "events": items}))

    @web.authenticated
    @authorized
    async def post(self) -> None:
        body = self.get_json_body() or {}
        ev_type = str(body.get("type") or "").strip()
        if not ev_type:
            self.set_status(400)
            self.finish(json.dumps({"ok": False, "error": "'type' is required"}))
            return
        bus = get_orbit_bus(self.settings)
        try:
            entry = bus.emit_event(
                ev_type,
                source=str(body.get("source") or ""),
                data=body.get("data"),
            )
        except ValueError as err:
            self.set_status(400)
            self.finish(json.dumps({"ok": False, "error": str(err)}))
            return
        self.finish(json.dumps({"ok": True, "event": entry}))


class BusKvHandler(APIHandler):
    """Shared context blackboard KV collection (`GET` list, `PUT`/`POST` set)."""

    auth_resource = "terminals"

    @web.authenticated
    @authorized
    async def get(self) -> None:
        prefix = self.get_argument("prefix", "").strip()
        bus = get_orbit_bus(self.settings)
        self.finish(json.dumps({"ok": True, "items": bus.list_kv(prefix=prefix)}))

    @web.authenticated
    @authorized
    async def post(self) -> None:
        await self.put()

    @web.authenticated
    @authorized
    async def put(self) -> None:
        body = self.get_json_body() or {}
        key = str(body.get("key") or "").strip()
        if not key:
            self.set_status(400)
            self.finish(json.dumps({"ok": False, "error": "'key' is required"}))
            return
        try:
            ttl = max(0.0, float(body.get("ttl") or 0.0))
        except (TypeError, ValueError):
            ttl = 0.0
        bus = get_orbit_bus(self.settings)
        try:
            entry = bus.set_kv(
                key,
                body.get("value"),
                updated_by=str(body.get("updatedBy") or ""),
                ttl_seconds=ttl,
            )
        except ValueError as err:
            self.set_status(400)
            self.finish(json.dumps({"ok": False, "error": str(err)}))
            return
        self.finish(json.dumps({"ok": True, "item": entry}))


class BusKvItemHandler(APIHandler):
    """Single key access on the shared context blackboard (`GET`, `PUT`, `DELETE`)."""

    auth_resource = "terminals"

    @web.authenticated
    @authorized
    async def get(self, key: str) -> None:
        bus = get_orbit_bus(self.settings)
        item = bus.get_kv(urllib.parse.unquote(key))
        if item is None:
            self.set_status(404)
            self.finish(json.dumps({"ok": False, "error": f"Key not found: {key}"}))
            return
        self.finish(json.dumps({"ok": True, "item": item}))

    @web.authenticated
    @authorized
    async def put(self, key: str) -> None:
        body = self.get_json_body() or {}
        try:
            ttl = max(0.0, float(body.get("ttl") or 0.0))
        except (TypeError, ValueError):
            ttl = 0.0
        bus = get_orbit_bus(self.settings)
        try:
            entry = bus.set_kv(
                urllib.parse.unquote(key),
                body.get("value"),
                updated_by=str(body.get("updatedBy") or ""),
                ttl_seconds=ttl,
            )
        except ValueError as err:
            self.set_status(400)
            self.finish(json.dumps({"ok": False, "error": str(err)}))
            return
        self.finish(json.dumps({"ok": True, "item": entry}))

    @web.authenticated
    @authorized
    async def delete(self, key: str) -> None:
        bus = get_orbit_bus(self.settings)
        deleted = bus.delete_kv(urllib.parse.unquote(key))
        if not deleted:
            self.set_status(404)
            self.finish(json.dumps({"ok": False, "error": f"Key not found: {key}"}))
            return
        self.finish(json.dumps({"ok": True, "deleted": True}))


class BusRolesHandler(APIHandler):
    """Register and list semantic aliases, roles (`shell|agent|exec|observer`), and sibling links."""

    auth_resource = "terminals"

    @web.authenticated
    @authorized
    async def get(self) -> None:
        bus = get_orbit_bus(self.settings)
        self.finish(json.dumps({"ok": True, "roles": bus.list_roles()}))

    @web.authenticated
    @authorized
    async def put(self) -> None:
        body = self.get_json_body() or {}
        terminal = str(body.get("terminal") or "").strip()
        if not terminal:
            self.set_status(400)
            self.finish(json.dumps({"ok": False, "error": "'terminal' is required"}))
            return
        bus = get_orbit_bus(self.settings)
        rec = bus.set_role(
            terminal,
            role=body.get("role") if "role" in body else None,
            alias=body.get("alias") if "alias" in body else None,
            parent_terminal=body.get("parentTerminal") if "parentTerminal" in body else None,
            node_id=body.get("nodeId") if "nodeId" in body else None,
            cwd=body.get("cwd") if "cwd" in body else None,
        )
        self.finish(json.dumps({"ok": True, "role": rec}))
