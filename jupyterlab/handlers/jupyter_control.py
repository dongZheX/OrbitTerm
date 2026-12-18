"""Universal Jupyter Full-Control Driver (OrbitTerm + Vanilla Stock Jupyter).

Enables AI Agents (via MCP, OrbitSwitch, REST API, and `jlab` CLI) to connect to
ANY Jupyter / JupyterLab server by URL + Token — whether it runs OrbitTerm or
unmodified stock Jupyter Server — and exert full control over:
  1. Terminals: create, list, send commands/keys, live ring-buffer screen read,
     one-shot shell exec (with sentinel exit-code capture on vanilla Jupyter),
     and terminate/close.
  2. Filesystem & Notebooks: list, read, write, mkdir, rename, delete, and
     high-level `.ipynb` cell editing via standard `/api/contents`.
  3. Kernels: list, kernelspecs, start, execute code (in-process ZMQ for local;
     standard Jupyter Wire Protocol v5.3 WebSocket `/api/kernels/<id>/channels`
     for any remote Jupyter), interrupt, restart, and shutdown.
"""

from __future__ import annotations

import asyncio
import datetime
import json
import logging
import os
import re
import secrets
import shlex
import time
import urllib.error
import urllib.parse
import uuid
from typing import Any

from jupyter_core.utils import ensure_async
from jupyter_server._tz import utcnow
from jupyter_server.auth.decorator import authorized
from jupyter_server.base.handlers import APIHandler
from tornado import httpclient, web
from tornado.websocket import WebSocketClientConnection, websocket_connect

from .agent_workspace_handler import _ANSI_ESCAPE_RE
from .node_ws_tunnel import get_node_ws_manager
from .remote_nodes_handler import (
    _send_input_to_local_terminal,
    _validate_http_url,
    get_remote_node_registry,
    make_remote_terminal_name,
    parse_remote_terminal_name,
    sanitize_node_id,
)
from .terminal_mesh_handler import _read_local_terminal_plain, get_orbit_bus
from .terminal_share_handler import _NAMED_KEYS

jupyter_connect_path = r"/lab/api/jupyter/connect"
jupyter_terminals_path = r"/lab/api/jupyter/terminals"
jupyter_contents_path = r"/lab/api/jupyter/contents"
jupyter_kernels_path = r"/lab/api/jupyter/kernels"

_MAX_VANILLA_BUFFER_CHARS = 256 * 1024
_MAX_VANILLA_WATCHERS = 64
_VANILLA_IDLE_TTL_SECONDS = 1800.0
_MAX_CONTENT_READ_CHARS = 120 * 1024
_MAX_EXEC_OUTPUT_CHARS = 256 * 1024
_WS_MAX_MESSAGE_BYTES = 16 * 1024 * 1024

_EXTRA_KEYS: dict[str, str] = {
    **_NAMED_KEYS,
    "ctrl+d": "\x04",
    "ctrl+z": "\x1a",
    "ctrl+l": "\x0c",
    "ctrl+a": "\x01",
    "ctrl+e": "\x05",
    "ctrl+u": "\x15",
    "ctrl+k": "\x0b",
    "ctrl+w": "\x17",
    "home": "\x1b[H",
    "end": "\x1b[F",
    "pgup": "\x1b[5~",
    "pgdn": "\x1b[6~",
    "pageup": "\x1b[5~",
    "pagedown": "\x1b[6~",
    "delete": "\x1b[3~",
}

_JUPYTER_UI_SUFFIX_RE = re.compile(
    r"/(?:lab(?:/.*)?|tree(?:/.*)?|notebooks(?:/.*)?|terminals(?:/.*)?|edit(?:/.*)?)$",
    re.IGNORECASE,
)


def strip_ansi_plain(raw: str) -> str:
    """Strip ANSI escape sequences and normalize carriage returns into clean lines."""
    if not raw:
        return ""
    cleaned = _ANSI_ESCAPE_RE.sub("", raw)
    # Remove stray OSC / bell / NUL control bytes while keeping \n, \r, \t.
    cleaned = re.sub(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]", "", cleaned)
    cleaned = cleaned.replace("\r\n", "\n")
    out_lines: list[str] = []
    for line in cleaned.split("\n"):
        if "\r" in line:
            parts = [p for p in line.split("\r") if p]
            line = parts[-1] if parts else ""
        out_lines.append(line.rstrip())
    return "\n".join(out_lines)


def parse_jupyter_connect_url(
    raw_url: str,
    *,
    explicit_token: str | None = None,
    explicit_id: str | None = None,
    explicit_name: str | None = None,
) -> dict[str, str]:
    """Normalize a pasted Jupyter URL (including `/lab?token=...`) into clean node config.

    Preserves JupyterHub / reverse-proxy path prefixes (e.g. `/user/alice`), extracts
    `?token=...` if no explicit token was supplied, and validates against SSRF rules.
    """
    text = (raw_url or "").strip()
    if not text:
        raise ValueError("Jupyter URL is required")
    parsed = urllib.parse.urlparse(text)
    if parsed.scheme not in ("http", "https") or not parsed.netloc:
        raise ValueError("Jupyter URL must start with http:// or https://")

    qs = urllib.parse.parse_qs(parsed.query, keep_blank_values=False)
    query_token = (qs.get("token") or [""])[0].strip()
    token = (explicit_token if explicit_token is not None and explicit_token.strip() else query_token).strip()

    clean_path = _JUPYTER_UI_SUFFIX_RE.sub("", parsed.path or "").rstrip("/")
    base_url = _validate_http_url(f"{parsed.scheme}://{parsed.netloc}{clean_path}")

    host = (parsed.hostname or "jupyter").strip().lower()
    port = parsed.port
    default_id_raw = f"{host}_{port}" if port and port not in (80, 443) else host
    node_id = sanitize_node_id(explicit_id or default_id_raw) or "jupyter"
    display_name = (explicit_name or explicit_id or parsed.netloc).strip()[:48] or node_id
    return {
        "id": node_id,
        "name": display_name,
        "url": base_url,
        "token": token,
    }


def _to_ws_url(http_base: str, path_and_query: str) -> str:
    base = http_base.rstrip("/")
    if base.startswith("https://"):
        ws_base = "wss://" + base[len("https://") :]
    else:
        ws_base = "ws://" + base[len("http://") :]
    return f"{ws_base}{path_and_query}"


def _build_ws_request(
    node: dict[str, Any], path_and_query: str, *, connect_timeout: float = 6.0
) -> httpclient.HTTPRequest:
    headers: dict[str, str] = {}
    token = str(node.get("token") or "").strip()
    if token:
        headers["Authorization"] = f"token {token}"
    return httpclient.HTTPRequest(
        _to_ws_url(str(node["url"]), path_and_query),
        headers=headers,
        connect_timeout=connect_timeout,
    )


def _encode_contents_path(path: str) -> str:
    clean = (path or "").strip().lstrip("/")
    if not clean:
        return "/api/contents"
    encoded = urllib.parse.quote(clean, safe="/")
    return f"/api/contents/{encoded}"


def _node_is_vanilla(settings: dict[str, Any], node_id: str) -> bool:
    registry = get_remote_node_registry(settings)
    flavor = registry.get_node_flavor(node_id)
    return flavor == "vanilla"


def _is_http_404_or_405(err: Exception) -> bool:
    if isinstance(err, urllib.error.HTTPError) and err.code in (404, 405, 501):
        return True
    msg = str(err)
    return "HTTP 404" in msg or "404:" in msg or "Not Found" in msg or "HTTP 405" in msg


class _VanillaTerminalWatcher:
    """Maintains a persistent `/terminals/websocket/<name>` connection & ring buffer."""

    def __init__(self, node_id: str, remote_name: str, node: dict[str, Any]) -> None:
        self.node_id = node_id
        self.remote_name = remote_name
        self.node = dict(node)
        self.ws: WebSocketClientConnection | None = None
        self.buffer: str = ""
        self.seq: int = 0
        self.last_rx_mono: float = 0.0
        self.last_touch_mono: float = time.monotonic()
        self.ready_event = asyncio.Event()
        self.closed = False
        self._reader_task: asyncio.Task[Any] | None = None
        self._connect_lock = asyncio.Lock()
        self._waiters: set[asyncio.Event] = set()

    def _notify_waiters(self) -> None:
        for ev in list(self._waiters):
            ev.set()

    def _append_output(self, chunk: str) -> None:
        if not chunk:
            return
        self.buffer += chunk
        if len(self.buffer) > _MAX_VANILLA_BUFFER_CHARS:
            self.buffer = self.buffer[-_MAX_VANILLA_BUFFER_CHARS:]
        self.seq += 1
        now = time.monotonic()
        self.last_rx_mono = now
        self.last_touch_mono = now
        self._notify_waiters()

    async def ensure_connected(self, node: dict[str, Any], initial_wait: float = 0.35) -> None:
        self.node = dict(node)
        self.last_touch_mono = time.monotonic()
        if self.ws is not None and not self.closed:
            return
        async with self._connect_lock:
            if self.ws is not None and not self.closed:
                return
            self.closed = False
            self.ready_event.clear()
            encoded = urllib.parse.quote(self.remote_name, safe="")
            req = _build_ws_request(self.node, f"/terminals/websocket/{encoded}")
            ws = await websocket_connect(
                req,
                max_message_size=_WS_MAX_MESSAGE_BYTES,
                ping_interval=30,
                ping_timeout=25,
            )
            self.ws = ws
            try:
                ws.write_message(json.dumps(["set_size", 40, 140]), binary=False)
            except Exception:
                pass
            self._reader_task = asyncio.create_task(self._read_loop(ws))
            if initial_wait > 0:
                try:
                    await asyncio.wait_for(self.ready_event.wait(), timeout=min(initial_wait, 1.0))
                except TimeoutError:
                    pass
                # Brief grace window for initial shell prompt / replay frame right after setup
                await asyncio.sleep(min(0.18, initial_wait))

    async def _read_loop(self, ws: WebSocketClientConnection) -> None:
        try:
            while not self.closed and self.ws is ws:
                msg = await ws.read_message()
                if msg is None:
                    break
                if isinstance(msg, bytes):
                    self._append_output(msg.decode("utf-8", errors="replace"))
                    continue
                try:
                    parsed = json.loads(msg)
                except Exception:
                    self._append_output(str(msg))
                    continue
                if isinstance(parsed, list) and parsed:
                    tag = parsed[0]
                    if tag == "stdout" and len(parsed) >= 2:
                        self._append_output(str(parsed[1]))
                    elif tag == "setup":
                        self.ready_event.set()
                    elif tag == "disconnect":
                        break
        except asyncio.CancelledError:
            pass
        except Exception:
            pass
        finally:
            if self.ws is ws:
                self.ws = None
                self.closed = True
            self.ready_event.set()
            self._notify_waiters()

    async def send_stdin(self, text: str) -> None:
        if self.ws is None or self.closed:
            await self.ensure_connected(self.node, initial_wait=0.25)
        if self.ws is None:
            raise RuntimeError(f"Could not attach WebSocket to vanilla terminal {self.remote_name}")
        self.last_touch_mono = time.monotonic()
        await ensure_async(self.ws.write_message(json.dumps(["stdin", text]), binary=False))

    async def wait_for_idle(
        self,
        *,
        since_seq: int,
        idle_seconds: float,
        timeout: float,
    ) -> None:
        deadline = time.monotonic() + max(0.5, min(120.0, timeout))
        idle_s = max(0.2, min(30.0, idle_seconds))
        ev = asyncio.Event()
        self._waiters.add(ev)
        try:
            # Wait briefly for first output change if none yet
            saw_change = self.seq > since_seq
            first_deadline = min(deadline, time.monotonic() + min(idle_s * 1.5, 4.0))
            while not saw_change and time.monotonic() < first_deadline and not self.closed:
                ev.clear()
                rem = first_deadline - time.monotonic()
                if rem <= 0:
                    break
                try:
                    await asyncio.wait_for(ev.wait(), timeout=rem)
                except TimeoutError:
                    break
                saw_change = self.seq > since_seq

            while time.monotonic() < deadline and not self.closed:
                last_rx = self.last_rx_mono or time.monotonic()
                elapsed_idle = time.monotonic() - last_rx
                if elapsed_idle >= idle_s:
                    break
                ev.clear()
                wait_for = min(idle_s - elapsed_idle, deadline - time.monotonic())
                if wait_for <= 0:
                    break
                try:
                    await asyncio.wait_for(ev.wait(), timeout=wait_for)
                except TimeoutError:
                    break
        finally:
            self._waiters.discard(ev)

    def close(self) -> None:
        self.closed = True
        ws = self.ws
        self.ws = None
        if ws is not None:
            try:
                ws.close()
            except Exception:
                pass
        task = self._reader_task
        self._reader_task = None
        if task is not None and not task.done():
            task.cancel()
        self._notify_waiters()


class VanillaTerminalPool:
    """Hub-wide pool of WebSocket watchers for vanilla Jupyter terminals."""

    def __init__(self, logger: logging.Logger | None = None) -> None:
        self.log = logger or logging.getLogger(__name__)
        self._watchers: dict[tuple[str, str], _VanillaTerminalWatcher] = {}

    def _prune(self) -> None:
        now = time.monotonic()
        stale = [
            k
            for k, w in self._watchers.items()
            if w.closed or (now - w.last_touch_mono) > _VANILLA_IDLE_TTL_SECONDS
        ]
        for k in stale:
            w = self._watchers.pop(k, None)
            if w is not None:
                w.close()
        while len(self._watchers) > _MAX_VANILLA_WATCHERS:
            oldest_key = min(self._watchers, key=lambda k: self._watchers[k].last_touch_mono)
            w = self._watchers.pop(oldest_key, None)
            if w is not None:
                w.close()

    def _get_or_create(self, node: dict[str, Any], remote_name: str) -> _VanillaTerminalWatcher:
        self._prune()
        key = (str(node["id"]), remote_name)
        w = self._watchers.get(key)
        if w is not None and (w.closed or w.node.get("url") != node.get("url") or w.node.get("token") != node.get("token")):
            w.close()
            self._watchers.pop(key, None)
            w = None
        if w is None:
            w = _VanillaTerminalWatcher(str(node["id"]), remote_name, node)
            self._watchers[key] = w
        return w

    async def attach(self, node: dict[str, Any], remote_name: str, *, initial_wait: float = 0.35) -> _VanillaTerminalWatcher:
        w = self._get_or_create(node, remote_name)
        await w.ensure_connected(node, initial_wait=initial_wait)
        return w

    async def send_input(
        self,
        node: dict[str, Any],
        remote_name: str,
        data: str,
        *,
        wait_seconds: float = 0.0,
        wait_idle: float | None = None,
        timeout: float = 30.0,
        lines: int = 60,
    ) -> dict[str, Any]:
        w = await self.attach(node, remote_name, initial_wait=0.25)
        before_seq = w.seq
        before_len = len(w.buffer)
        await w.send_stdin(data)
        if wait_idle is not None and wait_idle > 0:
            await w.wait_for_idle(since_seq=before_seq, idle_seconds=wait_idle, timeout=timeout)
        elif wait_seconds > 0:
            await asyncio.sleep(min(wait_seconds, 30.0))
        plain = strip_ansi_plain(w.buffer)
        tail = [ln for ln in plain.splitlines() if ln.strip()][-lines:]
        delta_raw = w.buffer[before_len:] if len(w.buffer) >= before_len else w.buffer
        delta_plain = strip_ansi_plain(delta_raw).strip()
        return {
            "ok": True,
            "transport": "vanilla-ws",
            "output": "\n".join(tail),
            "lines": tail,
            "delta": delta_plain,
        }

    async def read_plain(
        self,
        node: dict[str, Any],
        remote_name: str,
        *,
        lines: int = 60,
        max_chars: int = 65536,
    ) -> tuple[str, list[str]]:
        w = await self.attach(node, remote_name, initial_wait=0.35)
        raw_slice = w.buffer[-max_chars:] if len(w.buffer) > max_chars else w.buffer
        plain = strip_ansi_plain(raw_slice)
        tail = [ln for ln in plain.splitlines() if ln.strip()][-lines:]
        return plain, tail

    def close_terminal(self, node_id: str, remote_name: str) -> None:
        w = self._watchers.pop((node_id, remote_name), None)
        if w is not None:
            w.close()

    def close_node(self, node_id: str) -> None:
        keys = [k for k in self._watchers if k[0] == node_id]
        for k in keys:
            w = self._watchers.pop(k, None)
            if w is not None:
                w.close()


def get_vanilla_terminal_pool(settings: dict[str, Any]) -> VanillaTerminalPool:
    pool = settings.get("vanilla_terminal_pool")
    if isinstance(pool, VanillaTerminalPool):
        return pool
    pool = VanillaTerminalPool()
    settings["vanilla_terminal_pool"] = pool
    return pool


async def exec_on_vanilla_jupyter(
    settings: dict[str, Any],
    node: dict[str, Any],
    command: str,
    *,
    cwd: str | None = None,
    timeout: float = 60.0,
) -> dict[str, Any]:
    """Run a one-shot shell command on ANY stock Jupyter Server via an ephemeral terminal WS."""
    registry = get_remote_node_registry(settings)
    started = time.monotonic()
    payload: dict[str, Any] = {}
    if cwd:
        payload["cwd"] = cwd
    try:
        created = await asyncio.to_thread(
            registry.request_json, node, "POST", "/api/terminals", payload or None, 8.0
        )
    except Exception:
        # Older stock Jupyter servers may reject body params on POST /api/terminals.
        created = await asyncio.to_thread(
            registry.request_json, node, "POST", "/api/terminals", None, 8.0
        )
    rname = str((created or {}).get("name") or "").strip()
    if not rname:
        raise RuntimeError("Vanilla Jupyter returned empty terminal name for exec")

    ws: WebSocketClientConnection | None = None
    try:
        encoded = urllib.parse.quote(rname, safe="")
        req = _build_ws_request(node, f"/terminals/websocket/{encoded}")
        ws = await websocket_connect(req, max_message_size=_WS_MAX_MESSAGE_BYTES)
        try:
            ws.write_message(json.dumps(["set_size", 40, 200]), binary=False)
        except Exception:
            pass

        # Drain initial setup / prompt briefly so our sentinel output starts clean.
        init_deadline = time.monotonic() + 0.65
        while time.monotonic() < init_deadline:
            rem = init_deadline - time.monotonic()
            try:
                raw_msg = await asyncio.wait_for(ws.read_message(), timeout=min(0.2, rem))
            except TimeoutError:
                break
            if raw_msg is None:
                break

        tok = secrets.token_hex(8)
        start_marker = f"__OT_B_{tok}__"
        end_prefix = f"__OT_E_{tok}__:"
        # Split token across printf args so PTY echo never matches markers; wrap command
        # in `sh -c <quoted>` so trailing `# comments`, newlines, quotes, or syntax errors
        # can never break out of the wrapper or hang at a secondary prompt.
        cd_part = f"cd {shlex.quote(cwd)} && " if cwd else ""
        wrapped = (
            f"printf '__OT_B_%s__\\n' '{tok}'; "
            f"{cd_part}sh -c {shlex.quote(command)}; __ot_rc=$?; "
            f"printf '\\n__OT_E_%s__:%d\\n' '{tok}' \"$__ot_rc\"\r"
        )
        await ensure_async(ws.write_message(json.dumps(["stdin", wrapped]), binary=False))

        acc = ""
        timed_out = False
        returncode = -1
        deadline = time.monotonic() + max(1.0, min(300.0, timeout))
        end_re = re.compile(rf"{re.escape(end_prefix)}(\d+)")

        while True:
            rem = deadline - time.monotonic()
            if rem <= 0:
                timed_out = True
                break
            try:
                raw_msg = await asyncio.wait_for(ws.read_message(), timeout=min(rem, 1.0))
            except TimeoutError:
                continue
            if raw_msg is None:
                break
            chunk = ""
            if isinstance(raw_msg, bytes):
                chunk = raw_msg.decode("utf-8", errors="replace")
            else:
                try:
                    parsed = json.loads(raw_msg)
                    if isinstance(parsed, list) and len(parsed) >= 2 and parsed[0] == "stdout":
                        chunk = str(parsed[1])
                    elif isinstance(parsed, list) and parsed and parsed[0] == "disconnect":
                        break
                except Exception:
                    chunk = str(raw_msg)
            if not chunk:
                continue
            acc += chunk
            if len(acc) > _MAX_EXEC_OUTPUT_CHARS * 2:
                acc = acc[-_MAX_EXEC_OUTPUT_CHARS * 2 :]
            plain_now = strip_ansi_plain(acc)
            if start_marker in plain_now:
                after_start = plain_now.split(start_marker, 1)[1]
                m = end_re.search(after_start)
                if m:
                    returncode = int(m.group(1))
                    stdout_body = after_start[: m.start()].lstrip("\n")
                    if stdout_body.endswith("\n"):
                        stdout_body = stdout_body[:-1]
                    duration_ms = int((time.monotonic() - started) * 1000)
                    return {
                        "ok": returncode == 0,
                        "returncode": returncode,
                        "timedOut": False,
                        "stdout": stdout_body[:_MAX_EXEC_OUTPUT_CHARS],
                        "stderr": "",
                        "durationMs": duration_ms,
                        "node": str(node["id"]),
                        "transport": "vanilla-ws-exec",
                    }

        plain_final = strip_ansi_plain(acc)
        if start_marker in plain_final:
            plain_final = plain_final.split(start_marker, 1)[1].lstrip("\n")
        duration_ms = int((time.monotonic() - started) * 1000)
        return {
            "ok": False,
            "returncode": returncode,
            "timedOut": timed_out,
            "stdout": plain_final[:_MAX_EXEC_OUTPUT_CHARS],
            "stderr": "Command timed out on vanilla Jupyter terminal" if timed_out else "",
            "durationMs": duration_ms,
            "node": str(node["id"]),
            "transport": "vanilla-ws-exec",
        }
    finally:
        if ws is not None:
            try:
                ws.close()
            except Exception:
                pass
        try:
            await asyncio.to_thread(
                registry.request_json,
                node,
                "DELETE",
                f"/api/terminals/{urllib.parse.quote(rname, safe='')}",
                None,
                5.0,
            )
        except Exception:
            pass


# =============================================================================
# 1. CONNECT / DISCONNECT ANY JUPYTER SERVER (ORBITTERM OR VANILLA STOCK)
# =============================================================================


async def connect_jupyter_server(
    settings: dict[str, Any],
    *,
    url: str,
    token: str | None = None,
    node_id: str | None = None,
    name: str | None = None,
    color: str = "teal",
) -> dict[str, Any]:
    """Connect any Jupyter / JupyterLab URL+Token into OrbitTerm's cluster registry."""
    parsed = parse_jupyter_connect_url(
        url, explicit_token=token, explicit_id=node_id, explicit_name=name
    )
    registry = get_remote_node_registry(settings)
    saved = registry.upsert_node(
        {
            "id": parsed["id"],
            "name": parsed["name"],
            "url": parsed["url"],
            "token": parsed["token"],
            "enabled": True,
            "color": color,
        }
    )

    ws_mgr = get_node_ws_manager(settings)
    status = await asyncio.to_thread(registry.probe_node_sync, saved)
    flavor = str(status.get("flavor") or "vanilla")
    if flavor == "orbitterm":
        ws_mgr.ensure_forward_connections()

    # Probe active terminals, kernels, and kernelspecs so Agent has an instant map
    terminals: list[dict[str, Any]] = []
    kernels: list[dict[str, Any]] = []
    kernelspecs: list[str] = []
    if status.get("online"):
        try:
            raw_terms = await asyncio.to_thread(
                registry.request_json, saved, "GET", "/api/terminals", None, 4.0
            )
            if isinstance(raw_terms, list):
                for item in raw_terms:
                    rname = str((item or {}).get("name") or "").strip()
                    if rname:
                        terminals.append(
                            {
                                "name": make_remote_terminal_name(saved["id"], rname),
                                "remoteName": rname,
                                "last_activity": (item or {}).get("last_activity"),
                            }
                        )
        except Exception:
            pass
        try:
            raw_k = await asyncio.to_thread(
                registry.request_json, saved, "GET", "/api/kernels", None, 4.0
            )
            if isinstance(raw_k, list):
                kernels = [
                    {
                        "id": str(k.get("id") or ""),
                        "name": str(k.get("name") or ""),
                        "execution_state": str(k.get("execution_state") or ""),
                        "connections": int(k.get("connections") or 0),
                    }
                    for k in raw_k
                    if isinstance(k, dict)
                ]
        except Exception:
            pass
        try:
            raw_specs = await asyncio.to_thread(
                registry.request_json, saved, "GET", "/api/kernelspecs", None, 4.0
            )
            if isinstance(raw_specs, dict) and isinstance(raw_specs.get("kernelspecs"), dict):
                kernelspecs = sorted(str(k) for k in raw_specs["kernelspecs"].keys())
        except Exception:
            pass

    return {
        "ok": bool(status.get("online")),
        "nodeId": saved["id"],
        "name": saved["name"],
        "url": saved["url"],
        "flavor": flavor,
        "online": bool(status.get("online")),
        "latencyMs": int(status.get("latencyMs") or 0),
        "error": status.get("error"),
        "terminals": terminals,
        "kernels": kernels,
        "kernelspecs": kernelspecs,
        "capabilities": [
            "create_terminal",
            "close_terminal",
            "send_keys",
            "read_output",
            "exec",
            "files",
            "notebooks",
            "kernels",
        ],
    }


async def disconnect_jupyter_server(settings: dict[str, Any], node_id: str) -> dict[str, Any]:
    clean_id = sanitize_node_id(node_id)
    if not clean_id:
        raise ValueError("'node_id' is required")
    get_vanilla_terminal_pool(settings).close_node(clean_id)
    registry = get_remote_node_registry(settings)
    deleted = registry.delete_node(clean_id)
    get_node_ws_manager(settings).ensure_forward_connections()
    return {"ok": True, "nodeId": clean_id, "deleted": deleted}


# =============================================================================
# 2. UNIVERSAL TERMINAL LIFECYCLE: CREATE / CLOSE / KEYS / READ / SEND
# =============================================================================


async def create_terminal_any(
    settings: dict[str, Any],
    *,
    node: str = "local",
    cwd: str | None = None,
    name: str | None = None,
    alias: str | None = None,
    command: str | None = None,
    enter: bool = True,
    wait_seconds: float = 0.0,
    lines: int = 60,
) -> dict[str, Any]:
    """Create a brand-new live Terminal PTY on local Hub, WS worker, OrbitTerm, or Vanilla Jupyter."""
    node_id = (node or "local").strip() or "local"
    bus = get_orbit_bus(settings)
    flavor = "orbitterm"
    remote_name: str | None = None
    created_name: str

    if node_id == "local":
        term_manager = settings.get("terminal_manager")
        if term_manager is None:
            raise RuntimeError("Local terminal manager unavailable")
        kwargs: dict[str, Any] = {}
        if cwd:
            kwargs["cwd"] = cwd
        if name:
            kwargs["name"] = name
        created = term_manager.create(**kwargs)
        created_name = str(created.get("name") or "")
        if not created_name:
            raise RuntimeError("Local terminal manager returned empty terminal name")
        if alias:
            bus.set_role(created_name, role="shell", alias=alias)
        out_text = ""
        out_lines: list[str] = []
        if command:
            await asyncio.sleep(0.18)
            payload = f"{command}\r" if (enter and not command.endswith(("\r", "\n"))) else command
            await _send_input_to_local_terminal(settings, created_name, payload)
            if wait_seconds > 0:
                await asyncio.sleep(min(wait_seconds, 30.0))
                raw = await asyncio.to_thread(_read_local_terminal_plain, settings, created_name, 65536)
                out_lines = [ln.rstrip() for ln in raw.splitlines() if ln.strip()][-lines:]
                out_text = "\n".join(out_lines)
        return {
            "ok": True,
            "terminal": created_name,
            "address": f"agent://local/{created_name}",
            "nodeId": "local",
            "remoteName": None,
            "flavor": "local",
            "alias": alias,
            "commandSent": bool(command),
            "output": out_text,
            "lines": out_lines,
        }

    # Check active WS channel first (reverse WS tunnel or forward OrbitTerm WS)
    ws_mgr = get_node_ws_manager(settings)
    ch = ws_mgr.get_channel(node_id)
    if ch is not None:
        rpc_payload: dict[str, Any] = {}
        if cwd:
            rpc_payload["cwd"] = cwd
        if name:
            rpc_payload["name"] = name
        rpc_res = await ch.rpc("create_terminal", rpc_payload, timeout=8.0)
        created_obj = rpc_res.get("terminal") if isinstance(rpc_res, dict) else {}
        remote_name = str((created_obj or {}).get("name") or "").strip()
        if not remote_name:
            raise RuntimeError(f"WS node '{node_id}' returned empty terminal name")
        last_act = (created_obj or {}).get("last_activity") or utcnow().isoformat()
        if not any(str(t.get("name") or "") == remote_name for t in ch.terminals):
            ch.terminals.append({"name": remote_name, "last_activity": last_act})
        created_name = make_remote_terminal_name(node_id, remote_name)
        if alias:
            bus.set_role(created_name, role="shell", alias=alias)
        out_text = ""
        out_lines = []
        if command:
            await asyncio.sleep(0.22)
            await ch.rpc(
                "terminal_send",
                {"name": remote_name, "text": command, "enter": enter, "targetMode": "auto"},
                timeout=6.0,
            )
            if wait_seconds > 0:
                await asyncio.sleep(min(wait_seconds, 30.0))
                hres = await ch.rpc(
                    "terminal_history",
                    {"name": remote_name, "plain": True, "maxChars": 65536},
                    timeout=8.0,
                )
                raw = str((hres or {}).get("content") or "")
                out_lines = [ln.rstrip() for ln in raw.splitlines() if ln.strip()][-lines:]
                out_text = "\n".join(out_lines)
        return {
            "ok": True,
            "terminal": created_name,
            "address": f"agent://{node_id}/{remote_name}",
            "nodeId": node_id,
            "remoteName": remote_name,
            "flavor": "orbitterm-ws",
            "alias": alias,
            "commandSent": bool(command),
            "output": out_text,
            "lines": out_lines,
        }

    # HTTP remote node (OrbitTerm OR Vanilla Stock Jupyter!)
    registry = get_remote_node_registry(settings)
    remote_node = registry.get_node(node_id)
    if remote_node is None:
        raise FileNotFoundError(
            f"Jupyter node '{node_id}' not found. Call orbitterm_connect_jupyter first."
        )

    req_body: dict[str, Any] = {}
    if cwd:
        req_body["cwd"] = cwd
    if name:
        req_body["name"] = name

    needs_cd = False
    try:
        created_obj = await asyncio.to_thread(
            registry.request_json,
            remote_node,
            "POST",
            "/api/terminals",
            req_body or None,
            8.0,
        )
    except Exception:
        # Stock Jupyter servers prior to jupyter-server-terminals 0.5 reject JSON cwd/name bodies
        created_obj = await asyncio.to_thread(
            registry.request_json, remote_node, "POST", "/api/terminals", None, 8.0
        )
        needs_cd = bool(cwd)

    remote_name = str((created_obj or {}).get("name") or "").strip()
    if not remote_name:
        raise RuntimeError(f"Remote Jupyter '{node_id}' returned empty terminal name")
    last_act = (created_obj or {}).get("last_activity") or utcnow().isoformat()
    registry.add_cached_terminal(node_id, remote_name, last_act)
    created_name = make_remote_terminal_name(node_id, remote_name)
    if alias:
        bus.set_role(created_name, role="shell", alias=alias)

    # Probe flavor if not yet known
    flavor = registry.get_node_flavor(node_id)
    if flavor == "unknown":
        st = await asyncio.to_thread(registry.probe_node_sync, remote_node)
        flavor = str(st.get("flavor") or "vanilla")

    out_text = ""
    out_lines = []
    if flavor == "vanilla":
        pool = get_vanilla_terminal_pool(settings)
        await pool.attach(remote_node, remote_name, initial_wait=0.35)
        full_cmd = ""
        if needs_cd and cwd:
            full_cmd = f"cd {shlex.quote(cwd)}"
        if command:
            full_cmd = f"{full_cmd} && {command}" if full_cmd else command
        if full_cmd:
            payload = f"{full_cmd}\r" if (enter and not full_cmd.endswith(("\r", "\n"))) else full_cmd
            sres = await pool.send_input(
                remote_node,
                remote_name,
                payload,
                wait_seconds=max(0.0, wait_seconds),
                lines=lines,
            )
            out_text = str(sres.get("output") or "")
            out_lines = list(sres.get("lines") or [])
        elif wait_seconds > 0:
            await asyncio.sleep(min(wait_seconds, 10.0))
            _raw, out_lines = await pool.read_plain(remote_node, remote_name, lines=lines)
            out_text = "\n".join(out_lines)
    else:
        if command:
            await asyncio.sleep(0.22)
            try:
                await asyncio.to_thread(
                    registry.request_json,
                    remote_node,
                    "POST",
                    f"/lab/api/terminal-send/{urllib.parse.quote(remote_name, safe='')}",
                    {"text": command, "enter": enter, "targetMode": "auto"},
                    6.0,
                )
            except Exception as err:
                if _is_http_404_or_405(err):
                    flavor = "vanilla"
                    registry.set_node_flavor(node_id, "vanilla")
                    pool = get_vanilla_terminal_pool(settings)
                    payload = f"{command}\r" if (enter and not command.endswith(("\r", "\n"))) else command
                    sres = await pool.send_input(
                        remote_node, remote_name, payload, wait_seconds=max(0.0, wait_seconds), lines=lines
                    )
                    out_text = str(sres.get("output") or "")
                    out_lines = list(sres.get("lines") or [])
                else:
                    raise
            if flavor != "vanilla" and wait_seconds > 0:
                await asyncio.sleep(min(wait_seconds, 30.0))
                hres = await asyncio.to_thread(
                    registry.request_json,
                    remote_node,
                    "GET",
                    f"/lab/api/terminal-history/{urllib.parse.quote(remote_name, safe='')}?plain=1&maxChars=65536",
                    None,
                    8.0,
                )
                raw = str((hres or {}).get("content") or "")
                out_lines = [ln.rstrip() for ln in raw.splitlines() if ln.strip()][-lines:]
                out_text = "\n".join(out_lines)

    return {
        "ok": True,
        "terminal": created_name,
        "address": f"agent://{node_id}/{remote_name}",
        "nodeId": node_id,
        "remoteName": remote_name,
        "flavor": flavor,
        "alias": alias,
        "commandSent": bool(command),
        "output": out_text,
        "lines": out_lines,
    }


def _normalize_terminal_identifier(settings: dict[str, Any], raw_term: str, node: str | None = None) -> str:
    clean = (raw_term or "").strip()
    if clean.startswith("agent://"):
        tail = clean[len("agent://") :]
        if "/" in tail:
            n_part, t_part = tail.split("/", 1)
            if n_part == "local":
                clean = t_part
            elif not n_part.startswith("peer:") and n_part != "stap":
                clean = make_remote_terminal_name(n_part, t_part)
    if node and node != "local" and not clean.startswith("n__") and not clean.startswith("@"):
        clean = make_remote_terminal_name(node, clean)
    return get_orbit_bus(settings).resolve_target(clean)


async def close_terminal_any(
    settings: dict[str, Any],
    terminal: str,
    *,
    node: str | None = None,
) -> dict[str, Any]:
    """Terminate/close a live terminal on local Hub, WS worker, OrbitTerm, or Vanilla Jupyter."""
    resolved = _normalize_terminal_identifier(settings, terminal, node=node)
    if not resolved:
        raise ValueError("'terminal' is required")
    parsed = parse_remote_terminal_name(resolved)
    if parsed is not None:
        get_vanilla_terminal_pool(settings).close_terminal(parsed[0], parsed[1])
    term_manager = settings.get("terminal_manager")
    if term_manager is None:
        raise RuntimeError("Terminal manager unavailable")
    await ensure_async(term_manager.terminate(resolved, force=True))
    return {"ok": True, "terminal": resolved, "closed": True}


async def send_keys_any(
    settings: dict[str, Any],
    terminal: str,
    *,
    node: str | None = None,
    keys: list[str] | None = None,
    text: str | None = None,
    enter: bool = False,
    delay_ms: int = 40,
    wait_seconds: float = 0.0,
    lines: int = 60,
) -> dict[str, Any]:
    """Send raw text and/or named control keys to ANY local, WS, OrbitTerm, or Vanilla terminal."""
    resolved = _normalize_terminal_identifier(settings, terminal, node=node)
    if not resolved:
        raise ValueError("'terminal' is required")

    seq_parts: list[str] = []
    if text:
        seq_parts.append(text)
    if keys:
        for raw_k in keys:
            raw_s = str(raw_k or "")
            k = raw_s.strip().lower()
            if not k and raw_s != " ":
                continue
            mapped = _EXTRA_KEYS.get(k)
            if mapped is None:
                if len(raw_s) == 1:
                    mapped = raw_s
                else:
                    raise ValueError(
                        f"Unknown key '{raw_k}'. Supported keys: {', '.join(sorted(_EXTRA_KEYS))}"
                    )
            seq_parts.append(mapped)
    if enter:
        seq_parts.append("\r")
    if not seq_parts:
        raise ValueError("Provide at least one of 'keys', 'text', or 'enter=true'")

    delay_s = max(0.0, min(0.5, delay_ms / 1000.0))
    parsed = parse_remote_terminal_name(resolved)
    out_text = ""
    out_lines: list[str] = []

    if parsed is None:
        for idx, chunk in enumerate(seq_parts):
            ok = await _send_input_to_local_terminal(settings, resolved, chunk)
            if not ok:
                raise FileNotFoundError(f"Local terminal not found: {resolved}")
            if delay_s > 0 and idx < len(seq_parts) - 1:
                await asyncio.sleep(delay_s)
        if wait_seconds > 0:
            await asyncio.sleep(min(wait_seconds, 30.0))
            raw = await asyncio.to_thread(_read_local_terminal_plain, settings, resolved, 65536)
            out_lines = [ln.rstrip() for ln in raw.splitlines() if ln.strip()][-lines:]
            out_text = "\n".join(out_lines)
        return {
            "ok": True,
            "terminal": resolved,
            "sentCount": len(seq_parts),
            "output": out_text,
            "lines": out_lines,
        }

    node_id, remote_name = parsed
    ch = get_node_ws_manager(settings).get_channel(node_id)
    if ch is not None:
        for idx, chunk in enumerate(seq_parts):
            await ch.rpc(
                "terminal_send",
                {"name": remote_name, "text": chunk, "enter": False, "targetMode": "auto"},
                timeout=6.0,
            )
            if delay_s > 0 and idx < len(seq_parts) - 1:
                await asyncio.sleep(delay_s)
        if wait_seconds > 0:
            await asyncio.sleep(min(wait_seconds, 30.0))
            hres = await ch.rpc(
                "terminal_history",
                {"name": remote_name, "plain": True, "maxChars": 65536},
                timeout=8.0,
            )
            raw = str((hres or {}).get("content") or "")
            out_lines = [ln.rstrip() for ln in raw.splitlines() if ln.strip()][-lines:]
            out_text = "\n".join(out_lines)
        return {
            "ok": True,
            "terminal": resolved,
            "sentCount": len(seq_parts),
            "output": out_text,
            "lines": out_lines,
        }

    registry = get_remote_node_registry(settings)
    remote_node = registry.get_node(node_id)
    if remote_node is None:
        raise FileNotFoundError(f"Remote node not found: {node_id}")

    use_vanilla = _node_is_vanilla(settings, node_id)
    if not use_vanilla:
        try:
            for idx, chunk in enumerate(seq_parts):
                await asyncio.to_thread(
                    registry.request_json,
                    remote_node,
                    "POST",
                    f"/lab/api/terminal-send/{urllib.parse.quote(remote_name, safe='')}",
                    {"text": chunk, "enter": False, "targetMode": "auto"},
                    6.0,
                )
                if delay_s > 0 and idx < len(seq_parts) - 1:
                    await asyncio.sleep(delay_s)
            if wait_seconds > 0:
                await asyncio.sleep(min(wait_seconds, 30.0))
                hres = await asyncio.to_thread(
                    registry.request_json,
                    remote_node,
                    "GET",
                    f"/lab/api/terminal-history/{urllib.parse.quote(remote_name, safe='')}?plain=1&maxChars=65536",
                    None,
                    8.0,
                )
                raw = str((hres or {}).get("content") or "")
                out_lines = [ln.rstrip() for ln in raw.splitlines() if ln.strip()][-lines:]
                out_text = "\n".join(out_lines)
            return {
                "ok": True,
                "terminal": resolved,
                "sentCount": len(seq_parts),
                "output": out_text,
                "lines": out_lines,
            }
        except Exception as err:
            if not _is_http_404_or_405(err):
                raise
            registry.set_node_flavor(node_id, "vanilla")
            use_vanilla = True

    pool = get_vanilla_terminal_pool(settings)
    w = await pool.attach(remote_node, remote_name, initial_wait=0.25)
    for idx, chunk in enumerate(seq_parts):
        await w.send_stdin(chunk)
        if delay_s > 0 and idx < len(seq_parts) - 1:
            await asyncio.sleep(delay_s)
    if wait_seconds > 0:
        await asyncio.sleep(min(wait_seconds, 30.0))
        _raw, out_lines = await pool.read_plain(remote_node, remote_name, lines=lines)
        out_text = "\n".join(out_lines)
    return {
        "ok": True,
        "terminal": resolved,
        "transport": "vanilla-ws",
        "sentCount": len(seq_parts),
        "output": out_text,
        "lines": out_lines,
    }


# =============================================================================
# 3. UNIVERSAL JUPYTER FILESYSTEM & NOTEBOOK CONTROL (/api/contents)
# =============================================================================


def _summarize_notebook(nb: dict[str, Any]) -> list[dict[str, Any]]:
    cells = nb.get("cells") if isinstance(nb, dict) else []
    if not isinstance(cells, list):
        return []
    summary: list[dict[str, Any]] = []
    for idx, cell in enumerate(cells):
        if not isinstance(cell, dict):
            continue
        src = cell.get("source")
        if isinstance(src, list):
            src_text = "".join(str(x) for x in src)
        else:
            src_text = str(src or "")
        outputs = cell.get("outputs")
        summary.append(
            {
                "index": idx,
                "cell_type": str(cell.get("cell_type") or "code"),
                "execution_count": cell.get("execution_count"),
                "outputs_count": len(outputs) if isinstance(outputs, list) else 0,
                "source": src_text[:4000],
            }
        )
    return summary


def _make_nb_cell(cell_type: str, source: str) -> dict[str, Any]:
    ct = cell_type if cell_type in ("code", "markdown", "raw") else "code"
    cell: dict[str, Any] = {
        "cell_type": ct,
        "id": uuid.uuid4().hex[:12],
        "metadata": {},
        "source": source,
    }
    if ct == "code":
        cell["execution_count"] = None
        cell["outputs"] = []
    return cell


def _make_empty_notebook(cells: list[dict[str, Any]] | None = None) -> dict[str, Any]:
    return {
        "cells": cells if cells is not None else [],
        "metadata": {
            "kernelspec": {
                "display_name": "Python 3",
                "language": "python",
                "name": "python3",
            },
            "language_info": {"name": "python"},
        },
        "nbformat": 4,
        "nbformat_minor": 5,
    }


async def _contents_get(settings: dict[str, Any], node_id: str, path: str, *, content: bool = True) -> dict[str, Any]:
    clean = (path or "").strip().lstrip("/")
    if node_id == "local":
        cm = settings.get("contents_manager")
        if cm is None:
            raise RuntimeError("Local contents_manager unavailable")
        model = await ensure_async(cm.get(clean, content=content))
        return dict(model) if isinstance(model, dict) else {}
    registry = get_remote_node_registry(settings)
    remote_node = registry.get_node(node_id)
    if remote_node is None:
        raise FileNotFoundError(
            f"Remote Jupyter node '{node_id}' not found (note: file Contents API requires an HTTP/Jupyter node)."
        )
    q = "?content=1" if content else "?content=0"
    res = await asyncio.to_thread(
        registry.request_json, remote_node, "GET", f"{_encode_contents_path(clean)}{q}", None, 12.0
    )
    return res if isinstance(res, dict) else {}


async def _contents_save(settings: dict[str, Any], node_id: str, path: str, model: dict[str, Any]) -> dict[str, Any]:
    clean = (path or "").strip().lstrip("/")
    if node_id == "local":
        cm = settings.get("contents_manager")
        if cm is None:
            raise RuntimeError("Local contents_manager unavailable")
        saved = await ensure_async(cm.save(model, clean))
        return dict(saved) if isinstance(saved, dict) else {}
    registry = get_remote_node_registry(settings)
    remote_node = registry.get_node(node_id)
    if remote_node is None:
        raise FileNotFoundError(f"Remote Jupyter node '{node_id}' not found")
    res = await asyncio.to_thread(
        registry.request_json, remote_node, "PUT", _encode_contents_path(clean), model, 15.0
    )
    return res if isinstance(res, dict) else {}


async def _contents_ensure_parent_dirs(settings: dict[str, Any], node_id: str, path: str) -> None:
    clean = (path or "").strip().lstrip("/")
    if "/" not in clean:
        return
    parts = clean.split("/")[:-1]
    cur = ""
    for part in parts:
        cur = f"{cur}/{part}" if cur else part
        try:
            await _contents_get(settings, node_id, cur, content=False)
        except Exception:
            try:
                await _contents_save(settings, node_id, cur, {"type": "directory"})
            except Exception:
                pass


async def jupyter_contents_op(
    settings: dict[str, Any],
    *,
    action: str,
    node: str = "local",
    path: str = "",
    new_path: str | None = None,
    content: Any = None,
    file_type: str | None = None,
    content_format: str | None = None,
    create_dirs: bool = True,
    cells: list[dict[str, Any]] | None = None,
    edit_op: str | None = None,
    cell_index: int | None = None,
    cell_type: str = "code",
    source: str | None = None,
) -> dict[str, Any]:
    """Full filesystem & `.ipynb` Notebook CRUD via standard Jupyter Contents API."""
    node_id = (node or "local").strip() or "local"
    act = (action or "").strip().lower()
    clean_path = (path or "").strip().lstrip("/")

    if act == "list":
        model = await _contents_get(settings, node_id, clean_path, content=True)
        if model.get("type") != "directory":
            return {
                "ok": True,
                "nodeId": node_id,
                "path": clean_path,
                "type": model.get("type"),
                "entries": [
                    {
                        "name": model.get("name"),
                        "path": model.get("path"),
                        "type": model.get("type"),
                        "size": model.get("size"),
                    }
                ],
            }
        raw_items = model.get("content") if isinstance(model.get("content"), list) else []
        entries = []
        for item in raw_items[:500]:
            if not isinstance(item, dict):
                continue
            lm = item.get("last_modified")
            if isinstance(lm, datetime.datetime):
                lm = lm.isoformat()
            entries.append(
                {
                    "name": item.get("name"),
                    "path": item.get("path"),
                    "type": item.get("type"),
                    "size": item.get("size"),
                    "last_modified": lm,
                }
            )
        entries.sort(key=lambda e: (0 if e.get("type") == "directory" else 1, str(e.get("name") or "")))
        return {"ok": True, "nodeId": node_id, "path": clean_path, "count": len(entries), "entries": entries}

    if act == "read":
        if not clean_path:
            raise ValueError("'path' is required for read")
        model = await _contents_get(settings, node_id, clean_path, content=True)
        mtype = str(model.get("type") or "file")
        mfmt = str(model.get("format") or "text")
        raw_content = model.get("content")
        if mtype == "notebook" and isinstance(raw_content, dict):
            nb_str = json.dumps(raw_content, ensure_ascii=False, indent=2)
            truncated = len(nb_str) > _MAX_CONTENT_READ_CHARS
            return {
                "ok": True,
                "nodeId": node_id,
                "path": model.get("path") or clean_path,
                "type": "notebook",
                "format": "json",
                "cells": _summarize_notebook(raw_content),
                "content": raw_content if not truncated else None,
                "truncated": truncated,
            }
        if mtype == "directory":
            return await jupyter_contents_op(settings, action="list", node=node_id, path=clean_path)
        text_val = str(raw_content) if raw_content is not None else ""
        truncated = len(text_val) > _MAX_CONTENT_READ_CHARS
        return {
            "ok": True,
            "nodeId": node_id,
            "path": model.get("path") or clean_path,
            "type": mtype,
            "format": mfmt,
            "size": model.get("size") or len(text_val),
            "content": text_val[:_MAX_CONTENT_READ_CHARS],
            "truncated": truncated,
        }

    if act == "mkdir":
        if not clean_path:
            raise ValueError("'path' is required for mkdir")
        if create_dirs:
            await _contents_ensure_parent_dirs(settings, node_id, clean_path)
        saved = await _contents_save(settings, node_id, clean_path, {"type": "directory"})
        return {"ok": True, "nodeId": node_id, "path": saved.get("path") or clean_path, "type": "directory"}

    if act == "write":
        if not clean_path:
            raise ValueError("'path' is required for write")
        if create_dirs:
            await _contents_ensure_parent_dirs(settings, node_id, clean_path)
        is_nb = file_type == "notebook" or clean_path.lower().endswith(".ipynb")
        if is_nb:
            nb_obj: dict[str, Any]
            if isinstance(content, dict) and "cells" in content:
                nb_obj = content
            elif isinstance(cells, list):
                built_cells = [
                    _make_nb_cell(
                        str(c.get("cell_type") or "code"),
                        str(c.get("source") or ""),
                    )
                    for c in cells
                    if isinstance(c, dict)
                ]
                nb_obj = _make_empty_notebook(built_cells)
            elif isinstance(content, str) and content.strip().startswith("{"):
                nb_obj = json.loads(content)
            else:
                nb_obj = _make_empty_notebook(
                    [_make_nb_cell("code", str(content))] if content else []
                )
            model_in = {"type": "notebook", "format": "json", "content": nb_obj}
        else:
            fmt = content_format if content_format in ("text", "base64") else "text"
            model_in = {
                "type": "file",
                "format": fmt,
                "content": "" if content is None else str(content),
            }
        saved = await _contents_save(settings, node_id, clean_path, model_in)
        return {
            "ok": True,
            "nodeId": node_id,
            "path": saved.get("path") or clean_path,
            "type": saved.get("type") or model_in["type"],
            "size": saved.get("size"),
        }

    if act == "rename":
        if not clean_path or not (new_path or "").strip():
            raise ValueError("'path' and 'new_path' are required for rename")
        dest = new_path.strip().lstrip("/")
        if node_id == "local":
            cm = settings.get("contents_manager")
            if cm is None:
                raise RuntimeError("Local contents_manager unavailable")
            await ensure_async(cm.rename(clean_path, dest))
        else:
            registry = get_remote_node_registry(settings)
            remote_node = registry.get_node(node_id)
            if remote_node is None:
                raise FileNotFoundError(f"Remote Jupyter node '{node_id}' not found")
            await asyncio.to_thread(
                registry.request_json,
                remote_node,
                "PATCH",
                _encode_contents_path(clean_path),
                {"path": dest},
                10.0,
            )
        return {"ok": True, "nodeId": node_id, "oldPath": clean_path, "path": dest}

    if act == "delete":
        if not clean_path:
            raise ValueError("'path' is required for delete")
        if node_id == "local":
            cm = settings.get("contents_manager")
            if cm is None:
                raise RuntimeError("Local contents_manager unavailable")
            await ensure_async(cm.delete(clean_path))
        else:
            registry = get_remote_node_registry(settings)
            remote_node = registry.get_node(node_id)
            if remote_node is None:
                raise FileNotFoundError(f"Remote Jupyter node '{node_id}' not found")
            await asyncio.to_thread(
                registry.request_json,
                remote_node,
                "DELETE",
                _encode_contents_path(clean_path),
                None,
                10.0,
            )
        return {"ok": True, "nodeId": node_id, "path": clean_path, "deleted": True}

    if act == "notebook_edit":
        if not clean_path:
            raise ValueError("'path' is required for notebook_edit")
        op = (edit_op or "list_cells").strip().lower()
        model = await _contents_get(settings, node_id, clean_path, content=True)
        nb_obj = model.get("content")
        if not isinstance(nb_obj, dict) or not isinstance(nb_obj.get("cells"), list):
            raise ValueError(f"'{clean_path}' is not a valid Jupyter notebook")
        nb_cells: list[dict[str, Any]] = list(nb_obj["cells"])
        if op == "list_cells":
            return {
                "ok": True,
                "nodeId": node_id,
                "path": clean_path,
                "cellCount": len(nb_cells),
                "cells": _summarize_notebook(nb_obj),
            }
        if op == "append_cell":
            nb_cells.append(_make_nb_cell(cell_type, source or ""))
        elif op == "insert_cell":
            idx = max(0, min(len(nb_cells), int(cell_index or 0)))
            nb_cells.insert(idx, _make_nb_cell(cell_type, source or ""))
        elif op == "replace_cell":
            if cell_index is None or cell_index < 0 or cell_index >= len(nb_cells):
                raise ValueError(f"cell_index {cell_index} out of range (0..{len(nb_cells) - 1})")
            nb_cells[cell_index] = _make_nb_cell(
                cell_type or str(nb_cells[cell_index].get("cell_type") or "code"),
                source if source is not None else "",
            )
        elif op == "delete_cell":
            if cell_index is None or cell_index < 0 or cell_index >= len(nb_cells):
                raise ValueError(f"cell_index {cell_index} out of range (0..{len(nb_cells) - 1})")
            nb_cells.pop(cell_index)
        elif op == "clear_outputs":
            for c in nb_cells:
                if isinstance(c, dict) and c.get("cell_type") == "code":
                    c["outputs"] = []
                    c["execution_count"] = None
        else:
            raise ValueError(
                f"Unknown notebook edit_op '{op}'. Use: list_cells, append_cell, insert_cell, replace_cell, delete_cell, clear_outputs"
            )
        updated_nb = {**nb_obj, "cells": nb_cells}
        await _contents_save(
            settings, node_id, clean_path, {"type": "notebook", "format": "json", "content": updated_nb}
        )
        return {
            "ok": True,
            "nodeId": node_id,
            "path": clean_path,
            "editOp": op,
            "cellCount": len(nb_cells),
            "cells": _summarize_notebook(updated_nb),
        }

    raise ValueError(
        f"Unknown files action '{action}'. Use: list, read, write, mkdir, rename, delete, notebook_edit"
    )


# =============================================================================
# 4. UNIVERSAL JUPYTER KERNEL CONTROL (/api/kernels + Wire Protocol v5.3 WS)
# =============================================================================


def _summarize_mime_bundle(data: dict[str, Any]) -> dict[str, Any]:
    out: dict[str, Any] = {}
    if not isinstance(data, dict):
        return out
    for mime, val in data.items():
        if mime.startswith("image/"):
            out[mime] = f"<{mime} {len(str(val))} base64 chars>"
        else:
            s = "".join(str(x) for x in val) if isinstance(val, list) else str(val)
            out[mime] = s[:8000]
    return out


async def _exec_local_kernel_code(
    settings: dict[str, Any],
    kernel_id: str,
    code: str,
    *,
    timeout: float = 60.0,
) -> dict[str, Any]:
    km = settings.get("kernel_manager")
    if km is None:
        raise RuntimeError("Local kernel_manager unavailable")
    kernel = km.get_kernel(kernel_id)
    kc = kernel.client()
    started = time.monotonic()
    kc.start_channels()
    try:
        await ensure_async(kc.wait_for_ready(timeout=min(15.0, timeout)))
        msg_id = kc.execute(code, allow_stdin=False)
        stdout_parts: list[str] = []
        stderr_parts: list[str] = []
        results: list[dict[str, Any]] = []
        displays: list[dict[str, Any]] = []
        error_obj: dict[str, Any] | None = None
        execution_count: int | None = None
        deadline = time.monotonic() + max(1.0, min(300.0, timeout))
        timed_out = False

        while True:
            rem = deadline - time.monotonic()
            if rem <= 0:
                timed_out = True
                break
            try:
                msg = await ensure_async(kc.get_iopub_msg(timeout=min(rem, 1.0)))
            except Exception as exc:
                if "Empty" in type(exc).__name__ or isinstance(exc, TimeoutError):
                    continue
                raise
            if not isinstance(msg, dict):
                continue
            if msg.get("parent_header", {}).get("msg_id") != msg_id:
                continue
            mtype = msg.get("msg_type")
            content = msg.get("content") or {}
            if mtype == "stream":
                txt = str(content.get("text") or "")
                if content.get("name") == "stderr":
                    stderr_parts.append(txt)
                else:
                    stdout_parts.append(txt)
            elif mtype == "execute_result":
                execution_count = content.get("execution_count")
                results.append(_summarize_mime_bundle(content.get("data") or {}))
            elif mtype == "display_data":
                displays.append(_summarize_mime_bundle(content.get("data") or {}))
            elif mtype == "error":
                tb = [strip_ansi_plain(str(line)) for line in (content.get("traceback") or [])]
                error_obj = {
                    "ename": str(content.get("ename") or "Error"),
                    "evalue": str(content.get("evalue") or ""),
                    "traceback": tb,
                }
            elif mtype == "status" and content.get("execution_state") == "idle":
                break

        duration_ms = int((time.monotonic() - started) * 1000)
        return {
            "ok": (error_obj is None) and (not timed_out),
            "nodeId": "local",
            "kernelId": kernel_id,
            "timedOut": timed_out,
            "executionCount": execution_count,
            "stdout": "".join(stdout_parts)[:_MAX_EXEC_OUTPUT_CHARS],
            "stderr": "".join(stderr_parts)[:_MAX_EXEC_OUTPUT_CHARS],
            "results": results,
            "displays": displays,
            "error": error_obj,
            "durationMs": duration_ms,
        }
    finally:
        try:
            kc.stop_channels()
        except Exception:
            pass


async def _exec_remote_kernel_ws(
    node: dict[str, Any],
    kernel_id: str,
    code: str,
    *,
    timeout: float = 60.0,
) -> dict[str, Any]:
    """Execute code on ANY remote Jupyter kernel (OrbitTerm or Vanilla) via Wire Protocol v5.3 WS."""
    started = time.monotonic()
    session_id = uuid.uuid4().hex
    msg_id = uuid.uuid4().hex
    encoded_kid = urllib.parse.quote(kernel_id, safe="")
    req = _build_ws_request(
        node, f"/api/kernels/{encoded_kid}/channels?session_id={session_id}", connect_timeout=8.0
    )
    ws = await websocket_connect(req, max_message_size=_WS_MAX_MESSAGE_BYTES)
    try:
        exec_msg = {
            "header": {
                "msg_id": msg_id,
                "username": "orbitterm",
                "session": session_id,
                "date": datetime.datetime.now(datetime.timezone.utc).isoformat(),
                "msg_type": "execute_request",
                "version": "5.3",
            },
            "parent_header": {},
            "metadata": {},
            "content": {
                "code": code,
                "silent": False,
                "store_history": True,
                "user_expressions": {},
                "allow_stdin": False,
                "stop_on_error": True,
            },
            "channel": "shell",
        }
        await ensure_async(ws.write_message(json.dumps(exec_msg), binary=False))

        stdout_parts: list[str] = []
        stderr_parts: list[str] = []
        results: list[dict[str, Any]] = []
        displays: list[dict[str, Any]] = []
        error_obj: dict[str, Any] | None = None
        execution_count: int | None = None
        saw_idle = False
        saw_reply = False
        timed_out = False
        deadline = time.monotonic() + max(1.0, min(300.0, timeout))

        while True:
            if saw_idle and saw_reply:
                break
            rem = deadline - time.monotonic()
            if rem <= 0:
                timed_out = True
                break
            # After idle status arrives, wait at most 0.4s for execute_reply before finishing cleanly
            step_timeout = min(rem, 0.4 if saw_idle else 1.0)
            try:
                raw_msg = await asyncio.wait_for(ws.read_message(), timeout=step_timeout)
            except TimeoutError:
                if saw_idle:
                    break
                continue
            if raw_msg is None:
                break
            if isinstance(raw_msg, bytes):
                continue
            try:
                msg = json.loads(raw_msg)
            except Exception:
                continue
            if not isinstance(msg, dict):
                continue
            if (msg.get("parent_header") or {}).get("msg_id") != msg_id:
                continue
            mtype = str(msg.get("msg_type") or (msg.get("header") or {}).get("msg_type") or "")
            content = msg.get("content") or {}
            if mtype == "stream":
                txt = str(content.get("text") or "")
                if content.get("name") == "stderr":
                    stderr_parts.append(txt)
                else:
                    stdout_parts.append(txt)
            elif mtype == "execute_result":
                execution_count = content.get("execution_count")
                results.append(_summarize_mime_bundle(content.get("data") or {}))
            elif mtype == "display_data":
                displays.append(_summarize_mime_bundle(content.get("data") or {}))
            elif mtype == "error":
                tb = [strip_ansi_plain(str(line)) for line in (content.get("traceback") or [])]
                error_obj = {
                    "ename": str(content.get("ename") or "Error"),
                    "evalue": str(content.get("evalue") or ""),
                    "traceback": tb,
                }
            elif mtype == "execute_reply":
                saw_reply = True
                if execution_count is None:
                    execution_count = content.get("execution_count")
                if content.get("status") == "error" and error_obj is None:
                    tb = [strip_ansi_plain(str(line)) for line in (content.get("traceback") or [])]
                    error_obj = {
                        "ename": str(content.get("ename") or "Error"),
                        "evalue": str(content.get("evalue") or ""),
                        "traceback": tb,
                    }
            elif mtype == "status" and content.get("execution_state") == "idle":
                saw_idle = True

        duration_ms = int((time.monotonic() - started) * 1000)
        return {
            "ok": (error_obj is None) and (not timed_out),
            "nodeId": str(node["id"]),
            "kernelId": kernel_id,
            "timedOut": timed_out,
            "executionCount": execution_count,
            "stdout": "".join(stdout_parts)[:_MAX_EXEC_OUTPUT_CHARS],
            "stderr": "".join(stderr_parts)[:_MAX_EXEC_OUTPUT_CHARS],
            "results": results,
            "displays": displays,
            "error": error_obj,
            "durationMs": duration_ms,
        }
    finally:
        try:
            ws.close()
        except Exception:
            pass


async def jupyter_kernel_op(
    settings: dict[str, Any],
    *,
    action: str,
    node: str = "local",
    kernel_id: str | None = None,
    kernel_name: str | None = None,
    code: str | None = None,
    timeout: float = 60.0,
) -> dict[str, Any]:
    """Full Kernel lifecycle & code execution on local Hub OR any remote Jupyter."""
    node_id = (node or "local").strip() or "local"
    act = (action or "").strip().lower()

    if node_id == "local":
        km = settings.get("kernel_manager")
        if km is None:
            raise RuntimeError("Local kernel_manager unavailable")
        if act == "list":
            kernels = list(km.list_kernels())
            specs: list[str] = []
            ksm = settings.get("kernel_spec_manager")
            if ksm is not None:
                try:
                    specs = sorted(str(k) for k in ksm.find_kernel_specs().keys())
                except Exception:
                    pass
            return {
                "ok": True,
                "nodeId": "local",
                "kernels": [
                    {
                        "id": str(k.get("id") or ""),
                        "name": str(k.get("name") or ""),
                        "execution_state": str(k.get("execution_state") or ""),
                        "connections": int(k.get("connections") or 0),
                    }
                    for k in kernels
                ],
                "kernelspecs": specs,
            }
        if act == "start":
            kid = await ensure_async(km.start_kernel(kernel_name=kernel_name or None))
            model = km.kernel_model(kid)
            return {
                "ok": True,
                "nodeId": "local",
                "kernel": {
                    "id": str(model.get("id") or kid),
                    "name": str(model.get("name") or kernel_name or "python3"),
                    "execution_state": str(model.get("execution_state") or "starting"),
                },
            }
        if act == "exec":
            if not code:
                raise ValueError("'code' is required for kernel exec")
            kid = (kernel_id or "").strip()
            auto_started = False
            if not kid:
                existing = list(km.list_kernels())
                if existing and not kernel_name:
                    kid = str(existing[0].get("id") or "")
                else:
                    kid = await ensure_async(km.start_kernel(kernel_name=kernel_name or None))
                    auto_started = True
            res = await _exec_local_kernel_code(settings, kid, code, timeout=timeout)
            res["autoStarted"] = auto_started
            return res
        kid = (kernel_id or "").strip()
        if not kid:
            raise ValueError(f"'kernel_id' is required for kernel action '{act}'")
        if act == "interrupt":
            await ensure_async(km.interrupt_kernel(kid))
            return {"ok": True, "nodeId": "local", "kernelId": kid, "interrupted": True}
        if act == "restart":
            await ensure_async(km.restart_kernel(kid))
            return {"ok": True, "nodeId": "local", "kernelId": kid, "restarted": True}
        if act == "shutdown":
            await ensure_async(km.shutdown_kernel(kid))
            return {"ok": True, "nodeId": "local", "kernelId": kid, "shutdown": True}
        raise ValueError(f"Unknown kernel action '{action}'. Use: list, start, exec, interrupt, restart, shutdown")

    # Remote Jupyter (OrbitTerm OR Vanilla Stock Jupyter) via standard /api/kernels
    registry = get_remote_node_registry(settings)
    remote_node = registry.get_node(node_id)
    if remote_node is None:
        raise FileNotFoundError(
            f"Remote Jupyter node '{node_id}' not found. Call orbitterm_connect_jupyter first."
        )

    if act == "list":
        raw_k = await asyncio.to_thread(registry.request_json, remote_node, "GET", "/api/kernels", None, 6.0)
        specs: list[str] = []
        try:
            raw_specs = await asyncio.to_thread(
                registry.request_json, remote_node, "GET", "/api/kernelspecs", None, 4.0
            )
            if isinstance(raw_specs, dict) and isinstance(raw_specs.get("kernelspecs"), dict):
                specs = sorted(str(k) for k in raw_specs["kernelspecs"].keys())
        except Exception:
            pass
        return {
            "ok": True,
            "nodeId": node_id,
            "kernels": [
                {
                    "id": str(k.get("id") or ""),
                    "name": str(k.get("name") or ""),
                    "execution_state": str(k.get("execution_state") or ""),
                    "connections": int(k.get("connections") or 0),
                }
                for k in (raw_k if isinstance(raw_k, list) else [])
                if isinstance(k, dict)
            ],
            "kernelspecs": specs,
        }

    if act == "start":
        payload = {"name": kernel_name} if kernel_name else {}
        created = await asyncio.to_thread(
            registry.request_json, remote_node, "POST", "/api/kernels", payload, 15.0
        )
        return {
            "ok": True,
            "nodeId": node_id,
            "kernel": {
                "id": str((created or {}).get("id") or ""),
                "name": str((created or {}).get("name") or kernel_name or "python3"),
                "execution_state": str((created or {}).get("execution_state") or "starting"),
            },
        }

    if act == "exec":
        if not code:
            raise ValueError("'code' is required for kernel exec")
        kid = (kernel_id or "").strip()
        auto_started = False
        if not kid:
            raw_k = await asyncio.to_thread(registry.request_json, remote_node, "GET", "/api/kernels", None, 6.0)
            if isinstance(raw_k, list) and raw_k and not kernel_name:
                kid = str((raw_k[0] or {}).get("id") or "")
            else:
                payload = {"name": kernel_name} if kernel_name else {}
                created = await asyncio.to_thread(
                    registry.request_json, remote_node, "POST", "/api/kernels", payload, 15.0
                )
                kid = str((created or {}).get("id") or "")
                auto_started = True
        if not kid:
            raise RuntimeError("Could not obtain or start a remote kernel")
        res = await _exec_remote_kernel_ws(remote_node, kid, code, timeout=timeout)
        res["autoStarted"] = auto_started
        return res

    kid = (kernel_id or "").strip()
    if not kid:
        raise ValueError(f"'kernel_id' is required for kernel action '{act}'")
    encoded_kid = urllib.parse.quote(kid, safe="")
    if act == "interrupt":
        await asyncio.to_thread(
            registry.request_json, remote_node, "POST", f"/api/kernels/{encoded_kid}/interrupt", {}, 8.0
        )
        return {"ok": True, "nodeId": node_id, "kernelId": kid, "interrupted": True}
    if act == "restart":
        await asyncio.to_thread(
            registry.request_json, remote_node, "POST", f"/api/kernels/{encoded_kid}/restart", {}, 15.0
        )
        return {"ok": True, "nodeId": node_id, "kernelId": kid, "restarted": True}
    if act == "shutdown":
        await asyncio.to_thread(
            registry.request_json, remote_node, "DELETE", f"/api/kernels/{encoded_kid}", None, 8.0
        )
        return {"ok": True, "nodeId": node_id, "kernelId": kid, "shutdown": True}

    raise ValueError(f"Unknown kernel action '{action}'. Use: list, start, exec, interrupt, restart, shutdown")


# =============================================================================
# 5. HTTP API HANDLERS FOR UNIVERSAL JUPYTER CONTROL
# =============================================================================


class JupyterConnectHandler(APIHandler):
    """Connect or disconnect any Jupyter Server (OrbitTerm or Vanilla Stock Jupyter)."""

    auth_resource = "terminals"

    @web.authenticated
    @authorized
    async def post(self) -> None:
        body = self.get_json_body() or {}
        action = str(body.get("action") or "connect").strip().lower()
        try:
            if action == "disconnect":
                res = await disconnect_jupyter_server(
                    self.settings, str(body.get("nodeId") or body.get("id") or "")
                )
            else:
                res = await connect_jupyter_server(
                    self.settings,
                    url=str(body.get("url") or ""),
                    token=str(body["token"]) if body.get("token") is not None else None,
                    node_id=str(body.get("id") or body.get("nodeId") or "").strip() or None,
                    name=str(body.get("name") or "").strip() or None,
                    color=str(body.get("color") or "teal"),
                )
            self.finish(json.dumps(res, ensure_ascii=False))
        except ValueError as err:
            self.set_status(400)
            self.finish(json.dumps({"ok": False, "error": str(err)}))
        except Exception as err:
            self.set_status(502)
            self.finish(json.dumps({"ok": False, "error": str(err)}))


class JupyterTerminalsHandler(APIHandler):
    """Universal terminal create / close / send_keys across local, OrbitTerm, and Vanilla Jupyter."""

    auth_resource = "terminals"

    @web.authenticated
    @authorized
    async def post(self) -> None:
        body = self.get_json_body() or {}
        action = str(body.get("action") or "create").strip().lower()
        try:
            if action == "create":
                res = await create_terminal_any(
                    self.settings,
                    node=str(body.get("node") or "local"),
                    cwd=str(body.get("cwd") or "").strip() or None,
                    name=str(body.get("name") or "").strip() or None,
                    alias=str(body.get("alias") or "").strip() or None,
                    command=str(body.get("command") or "").strip() or None,
                    enter=bool(body.get("enter", True)),
                    wait_seconds=max(0.0, min(30.0, float(body.get("waitSeconds") or body.get("wait_seconds") or 0.0))),
                    lines=max(1, min(300, int(body.get("lines") or 60))),
                )
            elif action == "close":
                res = await close_terminal_any(
                    self.settings,
                    str(body.get("terminal") or ""),
                    node=str(body.get("node") or "").strip() or None,
                )
            elif action == "keys":
                res = await send_keys_any(
                    self.settings,
                    str(body.get("terminal") or ""),
                    node=str(body.get("node") or "").strip() or None,
                    keys=body.get("keys") if isinstance(body.get("keys"), list) else None,
                    text=str(body["text"]) if body.get("text") is not None else None,
                    enter=bool(body.get("enter", False)),
                    delay_ms=int(body.get("delayMs") or body.get("delay_ms") or 40),
                    wait_seconds=max(0.0, min(30.0, float(body.get("waitSeconds") or body.get("wait_seconds") or 0.0))),
                    lines=max(1, min(300, int(body.get("lines") or 60))),
                )
            else:
                raise ValueError(f"Unknown terminal action '{action}'. Use: create, close, keys")
            self.finish(json.dumps(res, ensure_ascii=False))
        except web.HTTPError as err:
            self.set_status(err.status_code)
            self.finish(json.dumps({"ok": False, "error": err.log_message or str(err)}))
        except urllib.error.HTTPError as err:
            self.set_status(err.code if 400 <= err.code < 600 else 502)
            self.finish(json.dumps({"ok": False, "error": f"HTTP {err.code}: {err.reason}"}))
        except ValueError as err:
            self.set_status(400)
            self.finish(json.dumps({"ok": False, "error": str(err)}))
        except FileNotFoundError as err:
            self.set_status(404)
            self.finish(json.dumps({"ok": False, "error": str(err)}))
        except Exception as err:
            self.set_status(502)
            self.finish(json.dumps({"ok": False, "error": str(err)}))


class JupyterContentsHandler(APIHandler):
    """Universal Jupyter Contents & Notebook CRUD endpoint for local and remote nodes."""

    auth_resource = "contents"

    @web.authenticated
    @authorized
    async def post(self) -> None:
        body = self.get_json_body() or {}
        try:
            res = await jupyter_contents_op(
                self.settings,
                action=str(body.get("action") or "list"),
                node=str(body.get("node") or "local"),
                path=str(body.get("path") or ""),
                new_path=str(body.get("newPath") or body.get("new_path") or "").strip() or None,
                content=body.get("content"),
                file_type=str(body.get("fileType") or body.get("file_type") or "").strip() or None,
                content_format=str(body.get("format") or "").strip() or None,
                create_dirs=bool(body.get("createDirs", body.get("create_dirs", True))),
                cells=body.get("cells") if isinstance(body.get("cells"), list) else None,
                edit_op=str(body.get("editOp") or body.get("edit_op") or "").strip() or None,
                cell_index=body.get("cellIndex") if body.get("cellIndex") is not None else body.get("cell_index"),
                cell_type=str(body.get("cellType") or body.get("cell_type") or "code"),
                source=str(body["source"]) if body.get("source") is not None else None,
            )
            self.finish(json.dumps(res, ensure_ascii=False))
        except web.HTTPError as err:
            self.set_status(err.status_code)
            self.finish(json.dumps({"ok": False, "error": err.log_message or str(err)}))
        except urllib.error.HTTPError as err:
            self.set_status(err.code if 400 <= err.code < 600 else 502)
            self.finish(json.dumps({"ok": False, "error": f"HTTP {err.code}: {err.reason}"}))
        except ValueError as err:
            self.set_status(400)
            self.finish(json.dumps({"ok": False, "error": str(err)}))
        except FileNotFoundError as err:
            self.set_status(404)
            self.finish(json.dumps({"ok": False, "error": str(err)}))
        except Exception as err:
            self.set_status(502)
            self.finish(json.dumps({"ok": False, "error": str(err)}))


class JupyterKernelsHandler(APIHandler):
    """Universal Jupyter Kernel lifecycle & execution endpoint for local and remote nodes."""

    auth_resource = "kernels"

    @web.authenticated
    @authorized
    async def post(self) -> None:
        body = self.get_json_body() or {}
        try:
            res = await jupyter_kernel_op(
                self.settings,
                action=str(body.get("action") or "list"),
                node=str(body.get("node") or "local"),
                kernel_id=str(body.get("kernelId") or body.get("kernel_id") or "").strip() or None,
                kernel_name=str(body.get("kernelName") or body.get("kernel_name") or "").strip() or None,
                code=str(body["code"]) if body.get("code") is not None else None,
                timeout=max(1.0, min(300.0, float(body.get("timeout") or 60.0))),
            )
            self.finish(json.dumps(res, ensure_ascii=False))
        except web.HTTPError as err:
            self.set_status(err.status_code)
            self.finish(json.dumps({"ok": False, "error": err.log_message or str(err)}))
        except urllib.error.HTTPError as err:
            self.set_status(err.code if 400 <= err.code < 600 else 502)
            self.finish(json.dumps({"ok": False, "error": f"HTTP {err.code}: {err.reason}"}))
        except ValueError as err:
            self.set_status(400)
            self.finish(json.dumps({"ok": False, "error": str(err)}))
        except FileNotFoundError as err:
            self.set_status(404)
            self.finish(json.dumps({"ok": False, "error": str(err)}))
        except Exception as err:
            self.set_status(502)
            self.finish(json.dumps({"ok": False, "error": str(err)}))
