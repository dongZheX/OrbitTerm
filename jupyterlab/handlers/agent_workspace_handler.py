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
import collections
import json
import os
import re
import shutil
import subprocess
import time
from pathlib import Path
from typing import Any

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
        self.statuses: dict[str, dict[str, Any]] = {}
        self.ui_actions: collections.deque[dict[str, Any]] = collections.deque(maxlen=128)
        self._action_seq = 0
        self._stats_cache: tuple[float, dict[str, Any]] | None = None
        self._git_cache: dict[str, tuple[float, dict[str, Any]]] = {}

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
        self.statuses[terminal] = entry
        return entry

    def push_ui_action(self, action: dict[str, Any]) -> dict[str, Any]:
        self._action_seq += 1
        item = {
            **action,
            "id": self._action_seq,
            "timestamp": int(time.time() * 1000),
        }
        self.ui_actions.append(item)
        return item

    def get_ui_actions_since(self, since: int) -> tuple[int, list[dict[str, Any]]]:
        items = [a for a in self.ui_actions if a["id"] > since]
        return self._action_seq, items

    def get_cached_git_info(self, cwd: str) -> dict[str, Any]:
        now = time.monotonic()
        cached = self._git_cache.get(cwd)
        if cached and (now - cached[0]) < _GIT_INFO_CACHE_TTL:
            return cached[1]
        info = _probe_git_info(cwd)
        self._git_cache[cwd] = (now, info)
        if len(self._git_cache) > 64:
            oldest_key = min(self._git_cache, key=lambda k: self._git_cache[k][0])
            self._git_cache.pop(oldest_key, None)
        return info

    def invalidate_git_cache(self, cwd: str | None = None) -> None:
        if cwd is None:
            self._git_cache.clear()
        else:
            self._git_cache.pop(cwd, None)

    def get_system_stats(self) -> dict[str, Any]:
        now = time.monotonic()
        if self._stats_cache and (now - self._stats_cache[0]) < _SYSTEM_STATS_CACHE_TTL:
            return self._stats_cache[1]
        stats = _collect_system_stats()
        self._stats_cache = (now, stats)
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
        top = _run_git(cwd, ["rev-parse", "--show-toplevel"])
        if top.returncode != 0:
            return {"isRepo": False}
        repo_root = top.stdout.strip()
        branch_res = _run_git(cwd, ["rev-parse", "--abbrev-ref", "HEAD"])
        branch = branch_res.stdout.strip() or "HEAD"

        git_dir_res = _run_git(cwd, ["rev-parse", "--git-dir"])
        common_dir_res = _run_git(cwd, ["rev-parse", "--git-common-dir"])
        is_worktree = False
        if git_dir_res.returncode == 0 and common_dir_res.returncode == 0:
            gd = os.path.realpath(os.path.join(cwd, git_dir_res.stdout.strip()))
            cd = os.path.realpath(os.path.join(cwd, common_dir_res.stdout.strip()))
            is_worktree = gd != cd

        added = 0
        deleted = 0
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

        status_res = _run_git(cwd, ["status", "--porcelain"])
        changed_files = len([ln for ln in status_res.stdout.splitlines() if ln.strip()])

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
            next_name = getattr(term_manager, "next_available_name", None)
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

    @web.authenticated
    async def get(self) -> None:
        store = _get_store(self.settings)
        term_manager = self.settings.get("terminal_manager")
        terminals: dict[str, Any] = getattr(term_manager, "terminals", {}) or {}
        include_git = self.get_query_argument("git", "1") != "0"
        snapshot = list(terminals.items())

        def _collect() -> dict[str, Any]:
            out: dict[str, Any] = {}
            for name, term in snapshot:
                cwd, fg_proc, has_child, agent_kind = _inspect_terminal_process(term)
                hook = store.statuses.get(name)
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

        result = await asyncio.to_thread(_collect)

        # Prune stale hooks for shut-down terminals.
        for dead in [k for k in store.statuses if k not in terminals]:
            store.statuses.pop(dead, None)

        self.finish(json.dumps({"terminals": result}))

    @web.authenticated
    def post(self) -> None:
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
        self.finish(json.dumps(entry))


class SystemStatsHandler(APIHandler):
    """Return lightweight cached CPU / RAM / GPU telemetry."""

    @web.authenticated
    async def get(self) -> None:
        store = _get_store(self.settings)
        stats = await asyncio.to_thread(store.get_system_stats)
        self.finish(json.dumps(stats))


class GitWorktreeHandler(APIHandler):
    """List, create, or delete isolated git worktrees for parallel Agent execution."""

    @web.authenticated
    def get(self) -> None:
        cwd = self.get_query_argument("cwd", "") or _resolve_root_dir(self)
        top = _run_git(cwd, ["rev-parse", "--show-toplevel"])
        if top.returncode != 0:
            self.finish(json.dumps({"isRepo": False, "worktrees": []}))
            return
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
        self.finish(json.dumps({"isRepo": True, "repoRoot": repo_root, "worktrees": worktrees}))

    @web.authenticated
    def post(self) -> None:
        body = self.get_json_body() or {}
        cwd = str(body.get("cwd") or _resolve_root_dir(self))
        branch = str(body.get("branch") or "").strip()
        base_ref = str(body.get("baseRef") or "HEAD").strip() or "HEAD"

        if not branch or not _SAFE_BRANCH_RE.match(branch) or ".." in branch:
            raise web.HTTPError(400, "Invalid branch name.")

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

        _get_store(self.settings).invalidate_git_cache()
        self.finish(
            json.dumps(
                {
                    "path": str(target_dir),
                    "branch": branch,
                    "repoRoot": str(repo_root),
                }
            )
        )

    @web.authenticated
    def delete(self) -> None:
        body = self.get_json_body() or {}
        wt_path = str(body.get("path") or "").strip()
        delete_branch = bool(body.get("deleteBranch", False))
        force = bool(body.get("force", False))
        if not wt_path or not os.path.isdir(wt_path):
            raise web.HTTPError(400, "Worktree path does not exist.")

        info = _probe_git_info(wt_path)
        if not info.get("isRepo") or not info.get("isWorktree"):
            raise web.HTTPError(400, "Refusing to remove main repository or non-worktree path.")

        branch = info.get("branch")
        common = _run_git(wt_path, ["rev-parse", "--git-common-dir"])
        main_repo = str(Path(os.path.realpath(os.path.join(wt_path, common.stdout.strip()))).parent)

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

        _get_store(self.settings).invalidate_git_cache()
        self.finish(json.dumps({"removed": wt_path, "branchDeleted": branch_deleted}))


class GitDiffHandler(APIHandler):
    """Return structured per-file unified diff for the Visual Diff panel."""

    @web.authenticated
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

    @web.authenticated
    def get(self) -> None:
        try:
            since = int(self.get_query_argument("since", "0"))
        except ValueError:
            since = 0
        store = _get_store(self.settings)
        latest_id, actions = store.get_ui_actions_since(since)
        self.finish(json.dumps({"latestId": latest_id, "actions": actions}))

    @web.authenticated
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

    @web.authenticated
    async def get(self, name: str) -> None:
        term_manager = self.settings.get("terminal_manager")
        terminals: dict[str, Any] = getattr(term_manager, "terminals", {}) or {}
        term = terminals.get(name)
        if term is None:
            raise web.HTTPError(404, f"Terminal '{name}' not found.")

        plain = self.get_query_argument("plain", "0") == "1"
        try:
            max_chars = min(int(self.get_query_argument("maxChars", "65536")), 1024 * 1024)
        except ValueError:
            max_chars = 65536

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

    def _state_file(self) -> Path:
        ws_dir = self.settings.get("lab_workspaces_dir")
        if isinstance(ws_dir, str) and ws_dir.strip():
            base = Path(ws_dir).expanduser()
        else:
            base = Path.home() / ".jupyter" / "lab" / "workspaces"
        return base / "terminal-workspace.json"

    @web.authenticated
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
