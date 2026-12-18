"""Tornado handlers and PTY enhancements for the Agentic JupyterLab workspace.

Provides:
- Server-side 512 KB PTY ring buffer + environment injection (`JLAB_TERMINAL_NAME`,
  `JLAB_SERVER_URL`, `JLAB_TOKEN`, `PROMPT_EOL_MARK=""`)
- Terminal semantic status store + live process/cwd/git inspection (`/lab/api/terminal-status`)
- Hardware telemetry (`/lab/api/system-stats`)
- Git worktree lifecycle & visual diff API (`/lab/api/git-worktree`, `/lab/api/git-diff`)
- CLI-to-UI action bridge (`/lab/api/ui-action`) for `jlab open` / `jlab diff`
- Terminal scrollback history API (`/lab/api/terminal-history/<name>`)
"""

from __future__ import annotations

import asyncio
import base64
import collections
import hashlib
import hmac
import ipaddress
import json
import os
import re
import secrets
import shutil
import subprocess
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any

from jupyter_server.auth.decorator import authorized
from jupyter_server.base.handlers import APIHandler
from tornado import web

try:
    import psutil
except ImportError:  # pragma: no cover - psutil is an ipykernel dependency
    psutil = None  # type: ignore[assignment]

terminal_status_path = r"/lab/api/terminal-status"
system_stats_path = r"/lab/api/system-stats"
git_worktree_path = r"/lab/api/git-worktree"
git_diff_path = r"/lab/api/git-diff"
ui_action_path = r"/lab/api/ui-action"
terminal_history_path = r"/lab/api/terminal-history/(?P<name>[^/]+)"
terminal_workspace_path = r"/lab/api/terminal-workspace"
agent_events_path = r"/lab/api/agent-events"
alert_config_path = r"/lab/api/alert-config"
alert_webhook_path = r"/lab/api/alert-webhook"

_VALID_AGENT_STATES = frozenset({"idle", "running", "needs_attention", "done", "error"})
_SHELL_NAMES = frozenset({"zsh", "bash", "sh", "fish", "dash", "ksh", "tcsh", "csh", "login"})
_AGENT_CLI_PATTERNS: tuple[tuple[str, re.Pattern[str]], ...] = (
    ("agy", re.compile(r"(?:^|/)(?:agy|antigravity-cli)(?:\b|$)", re.IGNORECASE)),
    ("claude", re.compile(r"(?:^|/)claude(?:-code)?(?:\b|$)", re.IGNORECASE)),
    ("codex", re.compile(r"(?:^|/)codex(?:\b|$)", re.IGNORECASE)),
    ("gemini", re.compile(r"(?:^|/)gemini(?:-cli)?(?:\b|$)", re.IGNORECASE)),
)
_ANSI_ESCAPE_RE = re.compile(r"\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)")
_SAFE_BRANCH_RE = re.compile(r"^[A-Za-z0-9._/-]+$")

_RING_BUFFER_MAX_CHARS = 512 * 1024
_SYSTEM_STATS_CACHE_TTL = 5.0
_GIT_INFO_CACHE_TTL = 8.0


class ByteCappedRingBuffer(collections.deque):
    """A `deque[str]` compatible with terminado's `read_buffer` capped by total chars."""

    def __init__(self, max_chars: int = _RING_BUFFER_MAX_CHARS) -> None:
        super().__init__(maxlen=8000)
        self._max_chars = max_chars
        self._total_chars = 0

    def append(self, chunk: str) -> None:  # type: ignore[override]
        if not chunk:
            return
        if len(self) == self.maxlen and len(self) > 0:
            self._total_chars -= len(self[0])
        super().append(chunk)
        self._total_chars += len(chunk)
        while self._total_chars > self._max_chars and len(self) > 1:
            removed = self.popleft()
            self._total_chars -= len(removed)

    def copy(self) -> collections.deque[str]:  # type: ignore[override]
        return collections.deque(self)


class AgentWorkspaceStore:
    """In-memory per-server state for Agent hooks, UI actions, and cached probes."""

    def __init__(self) -> None:
        self.store_id = secrets.token_hex(8)
        self._lock = threading.RLock()
        self._stats_refresh_lock = threading.Lock()
        self.statuses: dict[str, dict[str, Any]] = {}
        self.ui_actions: collections.deque[dict[str, Any]] = collections.deque(maxlen=128)
        self._action_seq = 0
        self._stats_cache: tuple[float, dict[str, Any]] | None = None
        self._git_cache: dict[str, tuple[float, dict[str, Any]]] = {}
        self._webhook_last_sent: dict[tuple[str, str], float] = {}
        self._sse_subscribers: set[asyncio.Queue[tuple[str, dict[str, Any]] | None]] = set()

    def allow_webhook_dispatch(self, terminal: str, event: str, cooldown: float = 8.0) -> bool:
        now = time.monotonic()
        key = (terminal, event)
        with self._lock:
            prev = self._webhook_last_sent.get(key, 0.0)
            if now - prev < cooldown:
                return False
            self._webhook_last_sent[key] = now
            if len(self._webhook_last_sent) > 128:
                cutoff = now - 60.0
                for old_key in [k for k, ts in self._webhook_last_sent.items() if ts < cutoff]:
                    self._webhook_last_sent.pop(old_key, None)
            return True

    def subscribe(self) -> asyncio.Queue[tuple[str, dict[str, Any]] | None]:
        q: asyncio.Queue[tuple[str, dict[str, Any]] | None] = asyncio.Queue(maxsize=64)
        self._sse_subscribers.add(q)
        return q

    def unsubscribe(self, q: asyncio.Queue[tuple[str, dict[str, Any]] | None]) -> None:
        self._sse_subscribers.discard(q)

    def _enqueue_nowait(
        self,
        q: asyncio.Queue[tuple[str, dict[str, Any]] | None],
        item: tuple[str, dict[str, Any]] | None,
    ) -> None:
        if q.full():
            try:
                q.get_nowait()
            except asyncio.QueueEmpty:
                pass
        try:
            q.put_nowait(item)
        except asyncio.QueueFull:
            pass

    def publish(self, event_name: str, payload: dict[str, Any]) -> None:
        if not self._sse_subscribers:
            return
        for q in list(self._sse_subscribers):
            self._enqueue_nowait(q, (event_name, payload))

    def close_all_sse(self) -> None:
        for q in list(self._sse_subscribers):
            self._enqueue_nowait(q, None)

    def get_status(self, terminal: str) -> dict[str, Any] | None:
        with self._lock:
            entry = self.statuses.get(terminal)
            return dict(entry) if entry is not None else None

    def prune_statuses(self, live_names: set[str]) -> None:
        with self._lock:
            for dead in [k for k in self.statuses if k not in live_names]:
                self.statuses.pop(dead, None)
            for key in [k for k in self._webhook_last_sent if k[0] not in live_names]:
                self._webhook_last_sent.pop(key, None)

    def set_status(
        self,
        terminal: str,
        state: str,
        summary: str | None = None,
        source: str = "hook",
    ) -> dict[str, Any]:
        normalized = "needs_attention" if state == "waiting" else state
        if normalized not in _VALID_AGENT_STATES:
            raise ValueError(f"Unsupported state: {state}")
        entry = {
            "terminal": terminal,
            "state": normalized,
            "summary": (summary or "").strip()[:160],
            "source": source,
            "updatedAt": int(time.time() * 1000),
        }
        with self._lock:
            self.statuses[terminal] = entry
        self.publish("status_change", entry)
        return entry

    def push_ui_action(self, action: dict[str, Any]) -> dict[str, Any]:
        with self._lock:
            self._action_seq += 1
            item = {
                **action,
                "id": self._action_seq,
                "timestamp": int(time.time() * 1000),
            }
            self.ui_actions.append(item)
        self.publish("ui_action", item)
        return item

    def get_ui_actions_since(self, since: int) -> tuple[int, list[dict[str, Any]]]:
        with self._lock:
            items = [a for a in self.ui_actions if a["id"] > since]
            return self._action_seq, items

    def get_cached_git_info(self, cwd: str) -> dict[str, Any]:
        now = time.monotonic()
        with self._lock:
            cached = self._git_cache.get(cwd)
            if cached and (now - cached[0]) < _GIT_INFO_CACHE_TTL:
                return cached[1]
        info = _probe_git_info(cwd)
        with self._lock:
            self._git_cache[cwd] = (time.monotonic(), info)
            if len(self._git_cache) > 64:
                oldest_key = min(self._git_cache, key=lambda k: self._git_cache[k][0])
                self._git_cache.pop(oldest_key, None)
        return info

    def invalidate_git_cache(self, cwd: str | None = None) -> None:
        with self._lock:
            if cwd is None:
                self._git_cache.clear()
            else:
                self._git_cache.pop(cwd, None)

    def get_system_stats(self) -> dict[str, Any]:
        now = time.monotonic()
        with self._lock:
            if self._stats_cache and (now - self._stats_cache[0]) < _SYSTEM_STATS_CACHE_TTL:
                return self._stats_cache[1]
        with self._stats_refresh_lock:
            now = time.monotonic()
            with self._lock:
                if self._stats_cache and (now - self._stats_cache[0]) < _SYSTEM_STATS_CACHE_TTL:
                    return self._stats_cache[1]
            stats = _collect_system_stats()
            with self._lock:
                self._stats_cache = (time.monotonic(), stats)
            return stats


def _get_store(settings: dict[str, Any]) -> AgentWorkspaceStore:
    store = settings.get("agent_workspace_store")
    if not isinstance(store, AgentWorkspaceStore):
        store = AgentWorkspaceStore()
        settings["agent_workspace_store"] = store
    return store


def _run_git(cwd: str, args: list[str], timeout: float = 4.0) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        ["git", *args],
        cwd=cwd,
        capture_output=True,
        text=True,
        timeout=timeout,
        check=False,
    )


def _probe_git_info(cwd: str) -> dict[str, Any]:
    if not cwd or not os.path.isdir(cwd):
        return {"isRepo": False}
    try:
        # Combine toplevel, git-dir, and git-common-dir into a single subprocess.
        meta = _run_git(
            cwd,
            ["rev-parse", "--show-toplevel", "--git-dir", "--git-common-dir"],
        )
        if meta.returncode != 0:
            return {"isRepo": False}
        meta_lines = [ln.rstrip("\r\n") for ln in meta.stdout.splitlines() if ln.rstrip("\r\n")]
        if len(meta_lines) < 3:
            return {"isRepo": False}
        repo_root, git_dir_raw, common_dir_raw = meta_lines[0], meta_lines[1], meta_lines[2]
        gd = os.path.realpath(os.path.join(cwd, git_dir_raw))
        cd = os.path.realpath(os.path.join(cwd, common_dir_raw))
        is_worktree = gd != cd

        # Single porcelain-v2 status call provides both current branch and dirty file count.
        status_res = _run_git(cwd, ["status", "--porcelain=v2", "--branch"])
        branch = "HEAD"
        changed_files = 0
        has_tracked_changes = False
        if status_res.returncode == 0:
            for line in status_res.stdout.splitlines():
                if line.startswith("# branch.head "):
                    raw_branch = line[len("# branch.head ") :].strip()
                    if raw_branch and raw_branch != "(detached)":
                        branch = raw_branch
                elif line and not line.startswith("#"):
                    changed_files += 1
                    if not line.startswith("?"):
                        has_tracked_changes = True
        else:
            # Fallback for older git (< 2.11) lacking --porcelain=v2.
            branch_res = _run_git(cwd, ["rev-parse", "--abbrev-ref", "HEAD"])
            if branch_res.returncode == 0 and branch_res.stdout.strip():
                branch = branch_res.stdout.strip()
            legacy_status = _run_git(cwd, ["status", "--porcelain"])
            for line in legacy_status.stdout.splitlines():
                if line.strip():
                    changed_files += 1
                    if not line.startswith("??"):
                        has_tracked_changes = True

        # Skip `git diff --numstat` altogether when there are no tracked changes.
        added = 0
        deleted = 0
        if has_tracked_changes:
            diff_res = _run_git(cwd, ["diff", "--numstat", "HEAD"])
            if diff_res.returncode != 0:
                diff_res = _run_git(cwd, ["diff", "--numstat"])
            for line in diff_res.stdout.splitlines():
                parts = line.split("\t")
                if len(parts) >= 2:
                    if parts[0].isdigit():
                        added += int(parts[0])
                    if parts[1].isdigit():
                        deleted += int(parts[1])

        return {
            "isRepo": True,
            "repoRoot": repo_root,
            "branch": branch,
            "added": added,
            "deleted": deleted,
            "changedFiles": changed_files,
            "isWorktree": is_worktree,
        }
    except Exception:
        return {"isRepo": False}


def _collect_system_stats() -> dict[str, Any]:
    cpu_percent: float | None = None
    mem_used_gb: float | None = None
    mem_total_gb: float | None = None
    mem_percent: float | None = None

    if psutil is not None:
        try:
            cpu_percent = round(float(psutil.cpu_percent(interval=None)), 1)
            vm = psutil.virtual_memory()
            mem_used_gb = round(vm.used / (1024**3), 1)
            mem_total_gb = round(vm.total / (1024**3), 1)
            mem_percent = round(float(vm.percent), 1)
        except Exception:
            pass

    gpu: dict[str, Any] | None = None
    nvidia_smi = shutil.which("nvidia-smi")
    if nvidia_smi:
        try:
            res = subprocess.run(
                [
                    nvidia_smi,
                    "--query-gpu=name,utilization.gpu,memory.used,memory.total",
                    "--format=csv,noheader,nounits",
                ],
                capture_output=True,
                text=True,
                timeout=1.5,
                check=False,
            )
            if res.returncode == 0 and res.stdout.strip():
                first = res.stdout.strip().splitlines()[0]
                parts = [p.strip() for p in first.split(",")]
                if len(parts) >= 4:
                    gpu = {
                        "name": parts[0],
                        "utilPercent": round(float(parts[1]), 1),
                        "vramUsedGb": round(float(parts[2]) / 1024.0, 1),
                        "vramTotalGb": round(float(parts[3]) / 1024.0, 1),
                    }
        except Exception:
            gpu = None

    return {
        "cpuPercent": cpu_percent,
        "memUsedGb": mem_used_gb,
        "memTotalGb": mem_total_gb,
        "memPercent": mem_percent,
        "gpu": gpu,
    }


def _detect_agent_kind(name: str, cmdline: list[str]) -> str | None:
    haystack = " ".join([name, *cmdline[:4]])
    for kind, pattern in _AGENT_CLI_PATTERNS:
        if pattern.search(haystack):
            return kind
    return None


def _inspect_terminal_process(term: Any) -> tuple[str | None, str | None, bool, str | None]:
    """Return `(cwd, foreground_process_name, has_active_child, agent_kind)`."""
    if psutil is None:
        return None, None, False, None
    ptyproc = getattr(term, "ptyproc", None)
    pid = getattr(ptyproc, "pid", None)
    if not isinstance(pid, int):
        return None, None, False, None
    try:
        proc = psutil.Process(pid)
        cwd = proc.cwd()
        children = proc.children(recursive=True)
        active_name: str | None = None
        agent_kind: str | None = None
        for child in children:
            try:
                cname = child.name() or ""
                cmdline = child.cmdline() or []
                detected = _detect_agent_kind(cname, cmdline)
                if detected:
                    agent_kind = detected
                    active_name = detected
                    try:
                        child_cwd = child.cwd()
                        if child_cwd:
                            cwd = child_cwd
                    except Exception:
                        pass
                    break
            except Exception:
                continue

        if active_name is None:
            for child in reversed(children):
                try:
                    cname = child.name()
                    if cname and cname.lower() not in _SHELL_NAMES:
                        active_name = cname
                        try:
                            child_cwd = child.cwd()
                            if child_cwd:
                                cwd = child_cwd
                        except Exception:
                            pass
                        break
                except Exception:
                    continue
        return cwd, active_name, active_name is not None, agent_kind
    except Exception:
        return None, None, False, None


def enhance_terminal_manager(term_manager: Any, serverapp: Any) -> None:
    """Upgrade terminado terminals with a 512 KB ring buffer and `jlab` env vars."""
    if term_manager is None or getattr(term_manager, "_agentic_enhanced", False):
        return
    original_new_named = getattr(term_manager, "new_named_terminal", None)
    if not callable(original_new_named):
        return

    def wrapped_new_named_terminal(**kwargs: Any) -> tuple[str, Any]:
        # Build connection metadata so `jlab` CLI inside any terminal knows its own pane.
        extra_env = dict(kwargs.get("extra_env") or {})
        extra_env.setdefault("PROMPT_EOL_MARK", "")
        token = getattr(getattr(serverapp, "identity_provider", None), "token", "") or ""
        conn_url = getattr(serverapp, "connection_url", "") or ""
        if conn_url:
            extra_env.setdefault("JLAB_SERVER_URL", conn_url.split("?", 1)[0].rstrip("/"))
        if token:
            extra_env.setdefault("JLAB_TOKEN", token)

        # Peek at the name terminado will assign when not explicitly supplied.
        term_name = kwargs.get("name")
        if term_name is None:
            next_name = getattr(term_manager, "_next_available_name", None) or getattr(
                term_manager, "next_available_name", None
            )
            if callable(next_name):
                term_name = next_name()
                kwargs["name"] = term_name
        if term_name:
            extra_env["JLAB_TERMINAL_NAME"] = str(term_name)

        kwargs["extra_env"] = extra_env
        name, term = original_new_named(**kwargs)
        # Upgrade read_buffer to a 512 KB byte-capped ring buffer for lossless reload.
        ring = ByteCappedRingBuffer(_RING_BUFFER_MAX_CHARS)
        existing = getattr(term, "read_buffer", None)
        if existing:
            for item in existing:
                ring.append(item)
        term.read_buffer = ring
        return name, term

    term_manager.new_named_terminal = wrapped_new_named_terminal
    term_manager._agentic_enhanced = True


def _resolve_root_dir(handler: APIHandler) -> str:
    root = handler.settings.get("server_root_dir")
    if isinstance(root, str) and os.path.isdir(root):
        return root
    return os.getcwd()


class TerminalStatusHandler(APIHandler):
    """Get or update semantic Agent status, live cwd, foreground process, and git stats."""

    auth_resource = "terminals"

    @web.authenticated
    @authorized
    async def get(self) -> None:
        store = _get_store(self.settings)
        term_manager = self.settings.get("terminal_manager")
        terminals: dict[str, Any] = getattr(term_manager, "terminals", {}) or {}
        include_git = self.get_query_argument("git", "1") != "0"
        snapshot = list(terminals.items())
        live_names = {name for name, _ in snapshot}

        result = await asyncio.to_thread(
            _collect_terminals_snapshot, store, snapshot, include_git
        )
        if self.get_query_argument("includeRemote", "1") != "0":
            from .node_ws_tunnel import get_node_ws_manager

            ws_mgr = get_node_ws_manager(self.settings)
            ws_telem = ws_mgr.collect_ws_telemetry()
            if ws_telem:
                result.update(ws_telem)
                live_names.update(ws_telem.keys())
            remote_registry = self.settings.get("remote_node_registry")
            if remote_registry is not None:
                try:
                    remote_telem = await asyncio.to_thread(
                        remote_registry.collect_remote_telemetry_sync,
                        ws_mgr.connected_node_ids(),
                    )
                    if remote_telem:
                        for k, v in remote_telem.items():
                            result.setdefault(k, v)
                            live_names.add(k)
                except Exception:
                    pass
        store.prune_statuses(live_names)

        self.finish(json.dumps({"terminals": result}))

    @web.authenticated
    @authorized
    async def post(self) -> None:
        from .remote_nodes_handler import (
            get_remote_node_registry,
            parse_remote_terminal_name,
        )

        body = self.get_json_body() or {}
        terminal = str(body.get("terminal") or "").strip()
        state = str(body.get("state") or "").strip()
        summary = body.get("summary")
        source = str(body.get("source") or "hook")
        if not terminal or not state:
            raise web.HTTPError(400, "Both 'terminal' and 'state' are required.")
        store = _get_store(self.settings)
        try:
            entry = store.set_status(
                terminal,
                state,
                summary=str(summary) if summary is not None else None,
                source=source,
            )
        except ValueError as err:
            raise web.HTTPError(400, str(err)) from err

        parsed = parse_remote_terminal_name(terminal)
        if parsed is not None:
            from .node_ws_tunnel import get_node_ws_manager

            node_id, remote_name = parsed
            ch = get_node_ws_manager(self.settings).get_channel(node_id)
            if ch is not None:
                try:
                    await ch.rpc(
                        "terminal_status",
                        {
                            "name": remote_name,
                            "state": state,
                            "summary": str(summary) if summary is not None else None,
                            "source": source,
                        },
                        timeout=4.0,
                    )
                except Exception:
                    pass
            else:
                node = get_remote_node_registry(self.settings).get_node(node_id)
                if node is not None:
                    try:
                        await asyncio.to_thread(
                            get_remote_node_registry(self.settings).request_json,
                            node,
                            "POST",
                            "/lab/api/terminal-status",
                            {
                                "terminal": remote_name,
                                "state": state,
                                "summary": str(summary) if summary is not None else None,
                                "source": source,
                            },
                            4.0,
                        )
                    except Exception:
                        pass
        self.finish(json.dumps(entry))


class SystemStatsHandler(APIHandler):
    """Return lightweight cached CPU / RAM / GPU telemetry."""

    auth_resource = "terminals"

    @web.authenticated
    @authorized
    async def get(self) -> None:
        store = _get_store(self.settings)
        stats = await asyncio.to_thread(store.get_system_stats)
        self.finish(json.dumps(stats))


class GitWorktreeHandler(APIHandler):
    """List, create, or delete isolated git worktrees for parallel Agent execution."""

    auth_resource = "terminals"

    @web.authenticated
    @authorized
    async def get(self) -> None:
        cwd = self.get_query_argument("cwd", "") or _resolve_root_dir(self)

        def _list_wt() -> dict[str, Any]:
            top = _run_git(cwd, ["rev-parse", "--show-toplevel"])
            if top.returncode != 0:
                return {"isRepo": False, "worktrees": []}
            repo_root = top.stdout.strip()
            res = _run_git(repo_root, ["worktree", "list", "--porcelain"])
            worktrees: list[dict[str, Any]] = []
            current: dict[str, Any] = {}
            for line in res.stdout.splitlines():
                if not line.strip():
                    if current:
                        worktrees.append(current)
                        current = {}
                    continue
                if line.startswith("worktree "):
                    current["path"] = line[len("worktree ") :].strip()
                elif line.startswith("HEAD "):
                    current["head"] = line[len("HEAD ") :].strip()
                elif line.startswith("branch "):
                    ref = line[len("branch ") :].strip()
                    current["branch"] = ref.removeprefix("refs/heads/")
                elif line == "detached":
                    current["branch"] = "HEAD (detached)"
            if current:
                worktrees.append(current)
            return {"isRepo": True, "repoRoot": repo_root, "worktrees": worktrees}

        self.finish(json.dumps(await asyncio.to_thread(_list_wt)))

    @web.authenticated
    @authorized
    async def post(self) -> None:
        body = self.get_json_body() or {}
        cwd = str(body.get("cwd") or _resolve_root_dir(self))
        branch = str(body.get("branch") or "").strip()
        base_ref = str(body.get("baseRef") or "HEAD").strip() or "HEAD"

        if not branch or not _SAFE_BRANCH_RE.match(branch) or ".." in branch:
            raise web.HTTPError(400, "Invalid branch name.")

        def _create_wt() -> dict[str, Any]:
            top = _run_git(cwd, ["rev-parse", "--show-toplevel"])
            if top.returncode != 0:
                raise web.HTTPError(400, "Current directory is not inside a git repository.")
            repo_root = Path(top.stdout.strip()).resolve()

            # Place worktrees inside `<repoRoot>/.worktrees/<slug>` and exclude it locally.
            worktrees_parent = repo_root / ".worktrees"
            worktrees_parent.mkdir(parents=True, exist_ok=True)
            exclude_file = repo_root / ".git" / "info" / "exclude"
            if exclude_file.is_file():
                try:
                    content = exclude_file.read_text(encoding="utf-8")
                    if ".worktrees/" not in content:
                        with exclude_file.open("a", encoding="utf-8") as fh:
                            if content and not content.endswith("\n"):
                                fh.write("\n")
                            fh.write(".worktrees/\n")
                except OSError:
                    pass

            slug = re.sub(r"[^A-Za-z0-9._-]+", "-", branch).strip("-") or "agent"
            target_dir = worktrees_parent / slug
            suffix = 2
            while target_dir.exists():
                target_dir = worktrees_parent / f"{slug}-{suffix}"
                suffix += 1

            # Reuse existing branch if it already exists, otherwise create a new branch.
            branch_exists = (
                _run_git(str(repo_root), ["show-ref", "--verify", f"refs/heads/{branch}"]).returncode
                == 0
            )
            cmd = (
                ["worktree", "add", str(target_dir), branch]
                if branch_exists
                else ["worktree", "add", "-b", branch, str(target_dir), base_ref]
            )
            res = _run_git(str(repo_root), cmd, timeout=15.0)
            if res.returncode != 0:
                raise web.HTTPError(400, res.stderr.strip() or "Failed to create git worktree.")
            return {
                "path": str(target_dir),
                "branch": branch,
                "repoRoot": str(repo_root),
            }

        payload = await asyncio.to_thread(_create_wt)
        _get_store(self.settings).invalidate_git_cache()
        self.finish(json.dumps(payload))

    @web.authenticated
    @authorized
    async def delete(self) -> None:
        body = self.get_json_body() or {}
        wt_path = str(body.get("path") or "").strip()
        delete_branch = bool(body.get("deleteBranch", False))
        force = bool(body.get("force", False))
        if not wt_path or not os.path.isdir(wt_path):
            raise web.HTTPError(400, "Worktree path does not exist.")

        def _delete_wt() -> dict[str, Any]:
            info = _probe_git_info(wt_path)
            if not info.get("isRepo") or not info.get("isWorktree"):
                raise web.HTTPError(
                    400, "Refusing to remove main repository or non-worktree path."
                )

            branch = info.get("branch")
            common = _run_git(wt_path, ["rev-parse", "--git-common-dir"])
            main_repo = str(
                Path(os.path.realpath(os.path.join(wt_path, common.stdout.strip()))).parent
            )

            cmd = ["worktree", "remove"]
            if force:
                cmd.append("--force")
            cmd.append(wt_path)
            res = _run_git(main_repo, cmd, timeout=15.0)
            if res.returncode != 0:
                raise web.HTTPError(400, res.stderr.strip() or "Failed to remove worktree.")

            branch_deleted = False
            if delete_branch and isinstance(branch, str) and branch and branch != "HEAD":
                flag = "-D" if force else "-d"
                b_res = _run_git(main_repo, ["branch", flag, branch])
                branch_deleted = b_res.returncode == 0
            return {"removed": wt_path, "branchDeleted": branch_deleted}

        payload = await asyncio.to_thread(_delete_wt)
        _get_store(self.settings).invalidate_git_cache()
        self.finish(json.dumps(payload))


class GitDiffHandler(APIHandler):
    """Return structured per-file unified diff for the Visual Diff panel."""

    auth_resource = "terminals"

    @web.authenticated
    @authorized
    async def get(self) -> None:
        cwd = self.get_query_argument("cwd", "") or _resolve_root_dir(self)
        payload = await asyncio.to_thread(_collect_git_diff, cwd)
        self.finish(json.dumps(payload))


def _collect_git_diff(cwd: str) -> dict[str, Any]:
    info = _probe_git_info(cwd)
    if not info.get("isRepo"):
        return {"isRepo": False, "files": []}

    repo_root = info["repoRoot"]
    status_res = _run_git(repo_root, ["status", "--porcelain"])
    numstat_res = _run_git(repo_root, ["diff", "--numstat", "HEAD"])
    if numstat_res.returncode != 0:
        numstat_res = _run_git(repo_root, ["diff", "--numstat"])

    counts: dict[str, tuple[int, int]] = {}
    for line in numstat_res.stdout.splitlines():
        parts = line.split("\t")
        if len(parts) >= 3:
            a = int(parts[0]) if parts[0].isdigit() else 0
            d = int(parts[1]) if parts[1].isdigit() else 0
            counts[parts[2]] = (a, d)

    files: list[dict[str, Any]] = []
    max_files = 60
    for raw_line in status_res.stdout.splitlines()[:max_files]:
        if len(raw_line) < 4:
            continue
        code = raw_line[:2].strip() or "M"
        rel_path = raw_line[3:].strip()
        if " -> " in rel_path:
            rel_path = rel_path.split(" -> ", 1)[1].strip()
        added, deleted = counts.get(rel_path, (0, 0))

        if code == "??":
            full = Path(repo_root) / rel_path
            diff_text = ""
            if full.is_file():
                try:
                    text = full.read_text(encoding="utf-8", errors="replace")
                    lines = text.splitlines()[:400]
                    added = len(lines)
                    diff_text = "\n".join(f"+{ln}" for ln in lines)
                except OSError:
                    diff_text = "(unreadable file)"
            files.append(
                {
                    "path": rel_path,
                    "status": "untracked",
                    "added": added,
                    "deleted": 0,
                    "diff": diff_text[:32000],
                }
            )
        else:
            d_res = _run_git(repo_root, ["diff", "HEAD", "--", rel_path], timeout=5.0)
            if d_res.returncode != 0:
                d_res = _run_git(repo_root, ["diff", "--", rel_path], timeout=5.0)
            files.append(
                {
                    "path": rel_path,
                    "status": code,
                    "added": added,
                    "deleted": deleted,
                    "diff": d_res.stdout[:48000],
                }
            )

    return {
        "isRepo": True,
        "repoRoot": repo_root,
        "branch": info.get("branch", "HEAD"),
        "isWorktree": info.get("isWorktree", False),
        "totalAdded": sum(f["added"] for f in files),
        "totalDeleted": sum(f["deleted"] for f in files),
        "files": files,
    }


class UiActionHandler(APIHandler):
    """Bridge `jlab open` / `jlab diff` CLI commands directly to the active browser UI."""

    auth_resource = "terminals"

    @web.authenticated
    @authorized
    def get(self) -> None:
        try:
            since = int(self.get_query_argument("since", "0"))
        except ValueError:
            since = 0
        store = _get_store(self.settings)
        latest_id, actions = store.get_ui_actions_since(since)
        self.finish(
            json.dumps(
                {
                    "storeId": store.store_id,
                    "latestId": latest_id,
                    "actions": actions,
                }
            )
        )

    @web.authenticated
    @authorized
    def post(self) -> None:
        body = self.get_json_body() or {}
        action_type = str(body.get("type") or "").strip()
        if action_type not in {"open", "diff", "focus", "notify"}:
            raise web.HTTPError(400, f"Unsupported UI action type: {action_type}")

        payload: dict[str, Any] = {
            "type": action_type,
            "mode": str(body.get("mode") or "split-right"),
            "terminal": body.get("terminal"),
            "message": body.get("message"),
        }

        if action_type == "open":
            raw_path = str(body.get("path") or "").strip()
            if not raw_path:
                raise web.HTTPError(400, "'path' is required for open action.")
            root_dir = Path(_resolve_root_dir(self)).resolve()
            candidate = Path(raw_path).expanduser()
            if not candidate.is_absolute():
                candidate = (root_dir / candidate).resolve()
            else:
                candidate = candidate.resolve()
            try:
                rel = candidate.relative_to(root_dir).as_posix()
            except ValueError as err:
                raise web.HTTPError(
                    400,
                    f"Path {candidate} is outside Jupyter server root {root_dir}.",
                ) from err
            payload["path"] = rel
        elif action_type == "diff":
            cwd = str(body.get("cwd") or _resolve_root_dir(self))
            payload["cwd"] = str(Path(cwd).expanduser().resolve())

        store = _get_store(self.settings)
        item = store.push_ui_action(payload)
        self.finish(json.dumps(item))


class TerminalHistoryHandler(APIHandler):
    """Return buffered scrollback for a running terminal session."""

    auth_resource = "terminals"

    @web.authenticated
    @authorized
    async def get(self, name: str) -> None:
        from .remote_nodes_handler import (
            get_remote_node_registry,
            parse_remote_terminal_name,
        )

        plain = self.get_query_argument("plain", "0") == "1"
        try:
            max_chars = min(int(self.get_query_argument("maxChars", "65536")), 1024 * 1024)
        except ValueError:
            max_chars = 65536

        remote_parsed = parse_remote_terminal_name(name)
        if remote_parsed is not None:
            from .node_ws_tunnel import get_node_ws_manager

            node_id, remote_name = remote_parsed
            ws_ch = get_node_ws_manager(self.settings).get_channel(node_id)
            if ws_ch is not None:
                try:
                    data = await ws_ch.rpc(
                        "terminal_history",
                        {"name": remote_name, "plain": plain, "maxChars": max_chars},
                        timeout=6.0,
                    )
                    content = str(data.get("content") or "") if isinstance(data, dict) else ""
                    self.finish(json.dumps({"name": name, "content": content, "plain": plain}))
                    return
                except Exception as err:
                    if ws_ch.transport == "ws-tunnel":
                        raise web.HTTPError(502, f"WS tunnel history error: {err}") from err
            registry = get_remote_node_registry(self.settings)
            node = registry.get_node(node_id)
            if node is None:
                raise web.HTTPError(404, f"Remote node '{node_id}' not found.")
            from .jupyter_control import _is_http_404_or_405, get_vanilla_terminal_pool

            if registry.get_node_flavor(node_id) == "vanilla":
                try:
                    content, _ = await get_vanilla_terminal_pool(self.settings).read_plain(
                        node, remote_name, lines=500, max_chars=max_chars
                    )
                    self.finish(json.dumps({"name": name, "content": content, "plain": plain}))
                    return
                except Exception as err:
                    raise web.HTTPError(502, f"Vanilla terminal history error: {err}") from err
            try:
                q = f"plain={'1' if plain else '0'}&maxChars={max_chars}"
                data = await asyncio.to_thread(
                    registry.request_json,
                    node,
                    "GET",
                    f"/lab/api/terminal-history/{urllib.parse.quote(remote_name, safe='')}?{q}",
                    None,
                    5.0,
                )
                content = str(data.get("content") or "") if isinstance(data, dict) else ""
                self.finish(json.dumps({"name": name, "content": content, "plain": plain}))
                return
            except urllib.error.HTTPError as err:
                if _is_http_404_or_405(err):
                    registry.set_node_flavor(node_id, "vanilla")
                    try:
                        content, _ = await get_vanilla_terminal_pool(self.settings).read_plain(
                            node, remote_name, lines=500, max_chars=max_chars
                        )
                        self.finish(json.dumps({"name": name, "content": content, "plain": plain}))
                        return
                    except Exception as v_err:
                        raise web.HTTPError(502, f"Vanilla terminal history error: {v_err}") from v_err
                raise web.HTTPError(err.code, f"Remote history error: {err.reason}") from err
            except Exception as err:
                raise web.HTTPError(502, f"Remote node unreachable: {err}") from err

        term_manager = self.settings.get("terminal_manager")
        terminals: dict[str, Any] = getattr(term_manager, "terminals", {}) or {}
        term = terminals.get(name)
        if term is None:
            raise web.HTTPError(404, f"Terminal '{name}' not found.")

        if getattr(term, "is_rust_pty", False):
            daemon = self.settings.get("rust_pty_daemon")
            if daemon is not None and daemon.is_running:
                raw = await asyncio.to_thread(
                    daemon.get_history, name, max_bytes=max_chars, plain=plain
                )
                self.finish(json.dumps({"name": name, "content": raw, "plain": plain}))
                return

        buf = getattr(term, "read_buffer", None)
        raw = "".join(buf) if buf else ""
        if len(raw) > max_chars:
            raw = raw[-max_chars:]
        if plain:
            raw = _ANSI_ESCAPE_RE.sub("", raw)
            raw = raw.replace("\r\n", "\n").replace("\r", "\n")

        self.finish(json.dumps({"name": name, "content": raw, "plain": plain}))


class TerminalWorkspaceStateHandler(APIHandler):
    """Persist terminal Spaces/groups globally across browser tabs, ports, and restarts."""

    auth_resource = "terminals"

    def _state_file(self) -> Path:
        ws_dir = self.settings.get("lab_workspaces_dir")
        if isinstance(ws_dir, str) and ws_dir.strip():
            base = Path(ws_dir).expanduser()
        else:
            base = Path.home() / ".jupyter" / "lab" / "workspaces"
        return base / "terminal-workspace.json"

    @web.authenticated
    @authorized
    def get(self) -> None:
        path = self._state_file()
        if not path.is_file():
            self.finish(json.dumps({"state": None}))
            return
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
        except Exception:
            data = None
        self.finish(json.dumps({"state": data}))

    @web.authenticated
    @authorized
    def put(self) -> None:
        body = self.get_json_body()
        if not isinstance(body, dict):
            raise web.HTTPError(400, "Expected JSON object body.")
        state = body.get("state", body)
        if not isinstance(state, dict):
            raise web.HTTPError(400, "'state' must be a JSON object.")
        path = self._state_file()
        try:
            path.parent.mkdir(parents=True, exist_ok=True)
            tmp_path = path.with_suffix(".tmp")
            tmp_path.write_text(json.dumps(state, ensure_ascii=False, indent=2), encoding="utf-8")
            os.replace(tmp_path, path)
        except OSError as err:
            raise web.HTTPError(500, f"Failed to persist terminal workspace state: {err}") from err
        self.finish(json.dumps({"ok": True}))


def close_agent_sse_streams(settings: dict[str, Any]) -> None:
    """Close all active SSE subscribers immediately during server shutdown."""
    store = settings.get("agent_workspace_store")
    if isinstance(store, AgentWorkspaceStore):
        store.close_all_sse()


def _collect_terminals_snapshot(
    store: AgentWorkspaceStore,
    snapshot: list[tuple[str, Any]],
    include_git: bool = True,
) -> dict[str, Any]:
    out: dict[str, Any] = {}
    for name, term in snapshot:
        cwd, fg_proc, has_child, agent_kind = _inspect_terminal_process(term)
        hook = store.get_status(name)
        git_info = (
            store.get_cached_git_info(cwd)
            if (include_git and cwd)
            else {"isRepo": False}
        )
        out[name] = {
            "name": name,
            "cwd": cwd,
            "foregroundProcess": fg_proc,
            "hasActiveChild": has_child,
            "agentKind": agent_kind,
            "hook": hook,
            "git": git_info,
        }
    return out


class AgentEventsSSEHandler(APIHandler):
    """Unified Server-Sent Events stream for instant UI actions, telemetry, and hardware stats."""

    auth_resource = "terminals"

    def initialize(self) -> None:
        self._closed = False
        self._queue: asyncio.Queue[tuple[str, dict[str, Any]] | None] | None = None

    def on_connection_close(self) -> None:
        self._closed = True
        if self._queue is not None:
            try:
                self._queue.put_nowait(None)
            except asyncio.QueueFull:
                pass

    async def _send_sse(
        self,
        event_name: str,
        payload: dict[str, Any],
        event_id: int | None = None,
    ) -> bool:
        if self._closed:
            return False
        try:
            prefix = f"id: {event_id}\n" if event_id is not None else ""
            self.write(f"{prefix}event: {event_name}\ndata: {json.dumps(payload)}\n\n")
            await self.flush()
            return True
        except Exception:
            self._closed = True
            return False

    async def _push_telemetry(
        self,
        store: AgentWorkspaceStore,
        term_manager: Any,
        last_telemetry_json: str,
        force: bool = False,
    ) -> tuple[bool, str]:
        terminals: dict[str, Any] = getattr(term_manager, "terminals", {}) or {}
        snapshot = list(terminals.items())
        live_names = {name for name, _ in snapshot}
        telemetry = await asyncio.to_thread(
            _collect_terminals_snapshot, store, snapshot, True
        )
        from .node_ws_tunnel import get_node_ws_manager

        ws_mgr = get_node_ws_manager(self.settings)
        ws_telem = ws_mgr.collect_ws_telemetry()
        if ws_telem:
            telemetry.update(ws_telem)
            live_names.update(ws_telem.keys())
        remote_registry = self.settings.get("remote_node_registry")
        if remote_registry is not None:
            try:
                remote_telem = await asyncio.to_thread(
                    remote_registry.collect_remote_telemetry_sync,
                    ws_mgr.connected_node_ids(),
                )
                if remote_telem:
                    for k, v in remote_telem.items():
                        telemetry.setdefault(k, v)
                        live_names.add(k)
            except Exception:
                pass
        store.prune_statuses(live_names)
        telemetry_json = json.dumps(telemetry, sort_keys=True)
        if not force and telemetry_json == last_telemetry_json:
            return True, last_telemetry_json
        ok = await self._send_sse("telemetry", {"terminals": telemetry})
        return ok, telemetry_json

    @web.authenticated
    @authorized
    async def get(self) -> None:
        # Disable response compression transforms so SSE chunks flush immediately.
        self._transforms = []
        self.set_header("Content-Type", "text/event-stream; charset=utf-8")
        self.set_header("Cache-Control", "no-cache, no-transform")
        self.set_header("X-Accel-Buffering", "no")

        store = _get_store(self.settings)
        term_manager = self.settings.get("terminal_manager")
        queue = store.subscribe()
        self._queue = queue

        last_stats_json = ""
        last_telemetry_json = ""
        last_periodic_at = float("-inf")
        last_keepalive_at = time.monotonic()

        try:
            latest_id, _ = store.get_ui_actions_since(0)
            if not await self._send_sse(
                "ui_action_init", {"storeId": store.store_id, "latestId": latest_id}
            ):
                return

            while not self._closed:
                now = time.monotonic()
                if now - last_periodic_at >= 5.0:
                    last_periodic_at = now
                    stats = await asyncio.to_thread(store.get_system_stats)
                    stats_json = json.dumps(stats, sort_keys=True)
                    if stats_json != last_stats_json:
                        last_stats_json = stats_json
                        last_keepalive_at = now
                        if not await self._send_sse("stats", stats):
                            return

                    ok, next_t_json = await self._push_telemetry(
                        store, term_manager, last_telemetry_json
                    )
                    if not ok:
                        return
                    if next_t_json != last_telemetry_json:
                        last_telemetry_json = next_t_json
                        last_keepalive_at = now

                if now - last_keepalive_at >= 15.0:
                    last_keepalive_at = now
                    try:
                        self.write(": keepalive\n\n")
                        await self.flush()
                    except Exception:
                        return

                wait_sec = max(0.2, min(1.0, 5.0 - (time.monotonic() - last_periodic_at)))
                try:
                    item = await asyncio.wait_for(queue.get(), timeout=wait_sec)
                except TimeoutError:
                    continue

                if item is None or self._closed:
                    break

                # Drain any queued items so bursts of status updates coalesce cleanly.
                batch = [item]
                while True:
                    try:
                        extra = queue.get_nowait()
                    except asyncio.QueueEmpty:
                        break
                    if extra is None:
                        self._closed = True
                        break
                    batch.append(extra)

                needs_telemetry_push = False
                for event_name, payload in batch:
                    if event_name == "ui_action":
                        last_keepalive_at = time.monotonic()
                        action_id = payload.get("id")
                        if not await self._send_sse(
                            "ui_action",
                            payload,
                            event_id=action_id if isinstance(action_id, int) else None,
                        ):
                            return
                    elif event_name == "status_change":
                        needs_telemetry_push = True

                if needs_telemetry_push and not self._closed:
                    last_keepalive_at = time.monotonic()
                    ok, next_t_json = await self._push_telemetry(
                        store, term_manager, last_telemetry_json, force=True
                    )
                    if not ok:
                        return
                    last_telemetry_json = next_t_json
        except asyncio.CancelledError:
            self._closed = True
        finally:
            self._queue = None
            store.unsubscribe(queue)
            if not self._finished:
                try:
                    self.finish()
                except Exception:
                    pass


_ALERT_CONFIG_LOCK = threading.RLock()
_VALID_WEBHOOK_TYPES = frozenset({"auto", "feishu", "wecom", "slack", "generic"})
_DEFAULT_ALERT_CONFIG: dict[str, Any] = {
    "soundEnabled": True,
    "tabFlashEnabled": True,
    "notifyOnDone": True,
    "browserNotifyEnabled": True,
    "webhookEnabled": False,
    "webhookUrl": "",
    "webhookType": "auto",
    "webhookSecret": "",
}


def _alert_config_file_path() -> Path:
    override = os.environ.get("ORBITTERM_ALERTS_FILE")
    if override:
        return Path(override).expanduser()
    return Path.home() / ".jupyter" / "orbitterm_alerts.json"


def _sanitize_alert_config(raw: Any) -> dict[str, Any]:
    cfg = dict(_DEFAULT_ALERT_CONFIG)
    if not isinstance(raw, dict):
        return cfg
    for bool_key in (
        "soundEnabled",
        "tabFlashEnabled",
        "notifyOnDone",
        "browserNotifyEnabled",
        "webhookEnabled",
    ):
        if isinstance(raw.get(bool_key), bool):
            cfg[bool_key] = raw[bool_key]
    url = raw.get("webhookUrl")
    if isinstance(url, str):
        cfg["webhookUrl"] = url.strip()[:1024]
    wtype = raw.get("webhookType")
    if isinstance(wtype, str) and wtype in _VALID_WEBHOOK_TYPES:
        cfg["webhookType"] = wtype
    secret = raw.get("webhookSecret")
    if isinstance(secret, str):
        cfg["webhookSecret"] = secret.strip()[:512]
    return cfg


def _load_alert_config() -> dict[str, Any]:
    path = _alert_config_file_path()
    with _ALERT_CONFIG_LOCK:
        try:
            if path.is_file():
                data = json.loads(path.read_text(encoding="utf-8"))
                return _sanitize_alert_config(data)
        except Exception:
            pass
    return dict(_DEFAULT_ALERT_CONFIG)


def _save_alert_config(raw: Any) -> dict[str, Any]:
    cfg = _sanitize_alert_config(raw)
    path = _alert_config_file_path()
    with _ALERT_CONFIG_LOCK:
        path.parent.mkdir(parents=True, exist_ok=True)
        tmp = path.with_suffix(".tmp")
        payload = json.dumps(cfg, indent=2)
        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as fh:
                fh.write(payload)
        except BaseException:
            try:
                os.unlink(tmp)
            except OSError:
                pass
            raise
        os.replace(tmp, path)
    return cfg


def _detect_webhook_provider(url: str, configured_type: str) -> str:
    if configured_type != "auto" and configured_type in _VALID_WEBHOOK_TYPES:
        return configured_type
    host = (urllib.parse.urlparse(url).hostname or "").lower()
    if "feishu.cn" in host or "larksuite.com" in host:
        return "feishu"
    if "qyapi.weixin.qq.com" in host:
        return "wecom"
    if "hooks.slack.com" in host or "discord.com" in host or "discordapp.com" in host:
        return "slack"
    return "generic"


def _clean_snippet(snippet: str) -> str:
    if not snippet:
        return ""
    cleaned = _ANSI_ESCAPE_RE.sub("", snippet).replace("\r", "")
    cleaned = re.sub(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]", "", cleaned)
    lines = [line.rstrip() for line in cleaned.split("\n") if line.strip()]
    tail = "\n".join(lines[-10:])
    if len(tail) > 1400:
        tail = tail[-1400:]
    return tail


def _build_webhook_payload(
    provider: str,
    url: str,
    secret: str,
    event: str,
    terminal: str,
    title: str,
    summary: str,
    snippet: str,
) -> dict[str, Any]:
    event_labels = {
        "needs_attention": ("Needs Attention", "orange"),
        "error": ("Terminal Error", "red"),
        "done": ("Task Finished", "green"),
        "watch": ("Watch Triggered", "blue"),
        "notify": ("Window Alert", "blue"),
        "test": ("Test Alert", "turquoise"),
    }
    label, color = event_labels.get(event, ("Window Alert", "blue"))
    heading = f"[OrbitTerm] {label}: {title}"
    clean_body = summary or label
    clean_snip = _clean_snippet(snippet)

    if provider == "feishu":
        elements: list[dict[str, Any]] = [
            {
                "tag": "div",
                "text": {"tag": "lark_md", "content": f"**{clean_body}**"},
            }
        ]
        if clean_snip:
            elements.append(
                {
                    "tag": "div",
                    "text": {
                        "tag": "lark_md",
                        "content": f"```text\n{clean_snip}\n```",
                    },
                }
            )
        payload: dict[str, Any] = {
            "msg_type": "interactive",
            "card": {
                "header": {
                    "template": color,
                    "title": {"tag": "plain_text", "content": heading},
                },
                "elements": elements,
            },
        }
        if secret:
            ts = str(int(time.time()))
            string_to_sign = f"{ts}\n{secret}".encode("utf-8")
            hmac_code = hmac.new(string_to_sign, digestmod=hashlib.sha256).digest()
            payload["timestamp"] = ts
            payload["sign"] = base64.b64encode(hmac_code).decode("utf-8")
        return payload

    if provider == "wecom":
        md_lines = [f"### {heading}", f"> {clean_body}"]
        if clean_snip:
            md_lines.append(f"\n```\n{clean_snip}\n```")
        return {"msgtype": "markdown", "markdown": {"content": "\n".join(md_lines)}}

    if provider == "slack":
        text = f"*{heading}*\n{clean_body}"
        if clean_snip:
            text += f"\n```\n{clean_snip}\n```"
        host = (urllib.parse.urlparse(url).hostname or "").lower()
        if "discord.com" in host or "discordapp.com" in host:
            return {"content": text[:1950]}
        return {"text": text}

    return {
        "source": "OrbitTerm",
        "event": event,
        "terminal": terminal,
        "title": title,
        "summary": clean_body,
        "snippet": clean_snip,
        "timestamp": int(time.time()),
    }


def _dispatch_webhook_sync(
    url: str,
    provider: str,
    secret: str,
    event: str,
    terminal: str,
    title: str,
    summary: str,
    snippet: str,
) -> dict[str, Any]:
    parsed = urllib.parse.urlparse(url)
    if parsed.scheme not in ("http", "https") or not parsed.netloc:
        return {"ok": False, "provider": provider, "error": "Webhook URL must start with http:// or https://"}
    host = (parsed.hostname or "").strip().lower()
    try:
        if host and ipaddress.ip_address(host).is_link_local:
            return {"ok": False, "provider": provider, "error": "Link-local metadata addresses are not allowed"}
    except ValueError:
        pass
    payload = _build_webhook_payload(
        provider=provider,
        url=url,
        secret=secret,
        event=event,
        terminal=terminal,
        title=title,
        summary=summary,
        snippet=snippet,
    )
    body_bytes = json.dumps(payload).encode("utf-8")
    req = urllib.request.Request(
        url,
        data=body_bytes,
        headers={
            "Content-Type": "application/json; charset=utf-8",
            "User-Agent": "OrbitTerm-AlertWebhook/1.0",
        },
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=5.0) as resp:
            status = getattr(resp, "status", 200)
            resp_text = resp.read(512).decode("utf-8", errors="replace")
            # Feishu returns HTTP 200 with non-zero JSON `code` on signature/payload errors.
            if provider == "feishu" and resp_text:
                try:
                    parsed_resp = json.loads(resp_text)
                    code = parsed_resp.get("code", parsed_resp.get("StatusCode", 0))
                    if isinstance(code, int) and code != 0:
                        msg = parsed_resp.get("msg") or parsed_resp.get("StatusMessage") or f"Feishu error {code}"
                        return {"ok": False, "status": status, "provider": provider, "error": str(msg)}
                except Exception:
                    pass
            return {"ok": 200 <= status < 300, "status": status, "provider": provider}
    except urllib.error.HTTPError as err:
        return {"ok": False, "status": err.code, "provider": provider, "error": f"HTTP {err.code}: {err.reason}"}
    except Exception as exc:
        return {"ok": False, "provider": provider, "error": str(exc)}


class AlertConfigHandler(APIHandler):
    """Read or update OrbitTerm window alert & webhook preferences."""

    auth_resource = "terminals"

    @web.authenticated
    @authorized
    async def get(self) -> None:
        cfg = await asyncio.to_thread(_load_alert_config)
        self.finish(json.dumps(cfg))

    @web.authenticated
    @authorized
    async def put(self) -> None:
        body = self.get_json_body() or {}
        cfg = await asyncio.to_thread(_save_alert_config, body)
        self.finish(json.dumps(cfg))


class AlertWebhookHandler(APIHandler):
    """Forward a terminal window alert to Feishu / WeCom / Slack / custom Webhook."""

    auth_resource = "terminals"

    @web.authenticated
    @authorized
    async def post(self) -> None:
        body = self.get_json_body() or {}
        event = str(body.get("event") or "notify")
        terminal = str(body.get("terminal") or "")
        title = str(body.get("title") or terminal or "Terminal")
        summary = str(body.get("summary") or "")
        snippet = str(body.get("snippet") or "")

        cfg = await asyncio.to_thread(_load_alert_config)
        override_url = str(body.get("overrideUrl") or "").strip()
        override_type = str(body.get("overrideType") or "").strip()
        override_secret = body.get("overrideSecret")

        url = override_url or str(cfg.get("webhookUrl") or "").strip()
        wtype = override_type or str(cfg.get("webhookType") or "auto")
        secret = (
            str(override_secret).strip()
            if isinstance(override_secret, str)
            else str(cfg.get("webhookSecret") or "")
        )

        if event != "test" and not cfg.get("webhookEnabled", False):
            self.finish(json.dumps({"ok": False, "skipped": True, "reason": "disabled"}))
            return
        if not url:
            self.set_status(400)
            self.finish(json.dumps({"ok": False, "error": "Webhook URL is empty"}))
            return

        store = _get_store(self.settings)
        cooldown = 2.0 if event in ("watch", "notify") else 8.0
        if event != "test" and not store.allow_webhook_dispatch(
            terminal, event, cooldown=cooldown
        ):
            self.finish(json.dumps({"ok": False, "skipped": True, "reason": "rate_limited"}))
            return

        provider = _detect_webhook_provider(url, wtype)
        result = await asyncio.to_thread(
            _dispatch_webhook_sync,
            url,
            provider,
            secret,
            event,
            terminal,
            title,
            summary,
            snippet,
        )
        self.finish(json.dumps(result))
