"""Bridge between JupyterLab's Tornado server and the `jupyterlab-pty-rs` sidecar.

When the native Rust PTY binary is available, this module spawns a single
per-server sidecar bound to `127.0.0.1:0` with a random `X-PTY-Token`,
routes `/api/terminals` lifecycle calls to it, and proxies raw binary
WebSocket frames on `/lab/api/pty-ws/<name>`.

If the binary is absent or fails to start, JupyterLab falls back cleanly
to the standard `terminado` backend without error.
"""

from __future__ import annotations

import asyncio
import atexit
import json
import logging
import os
import platform
import secrets
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from types import SimpleNamespace
from typing import Any

from jupyter_core.utils import ensure_async
from jupyter_server._tz import utcnow
from jupyter_server.auth.utils import warn_disabled_authorization
from jupyter_server.base.handlers import JupyterHandler
from jupyter_server.base.websocket import WebSocketMixin
from tornado import httpclient, web
from tornado.websocket import WebSocketClientConnection, WebSocketHandler, websocket_connect

rust_pty_ws_path = r"/lab/api/pty-ws/(?P<name>[^/]+)"
_WS_MAX_MESSAGE_BYTES = 16 * 1024 * 1024


def _find_rust_pty_binary() -> Path | None:
    """Locate the compiled `jupyterlab-pty-rs` executable if present."""
    override = os.environ.get("JLAB_PTY_BIN")
    if override:
        p = Path(override).expanduser()
        if p.is_file() and os.access(p, os.X_OK):
            return p

    here = Path(__file__).resolve()
    arch_bin = f"jupyterlab-pty-rs-{sys.platform}-{platform.machine().lower()}"
    candidates = [
        here.parent.parent / "bin" / arch_bin,
        here.parent.parent / "bin" / "jupyterlab-pty-rs",
        here.parent.parent.parent / "rust-pty" / "target" / "release" / "jupyterlab-pty-rs",
    ]
    for cand in candidates:
        if cand.is_file() and os.access(cand, os.X_OK):
            return cand

    which_bin = shutil.which("jupyterlab-pty-rs")
    if which_bin:
        return Path(which_bin)
    return None


class RustPtyHandle:
    """Lightweight handle stored in `terminal_manager.terminals` for Rust PTY sessions."""

    is_rust_pty = True

    def __init__(self, name: str, pid: int | None) -> None:
        self.name = name
        self.ptyproc = SimpleNamespace(pid=pid)
        self.last_activity = utcnow()
        self.clients: list[Any] = []


_LOOPBACK_OPENER = urllib.request.build_opener(urllib.request.ProxyHandler({}))


class RustPtyDaemon:
    """Manages the `jupyterlab-pty-rs` daemon and its loopback HTTP/WS API.

    In persistent mode (default for real JupyterLab runs), the daemon runs in
    its own process group and writes its loopback port/token to
    `~/.jupyter/jupyterlab-pty-rs.json` (mode `0600`). Restarting `jupyter lab`
    reattaches to the live daemon so running shells, coding agents, 1 MiB
    scrollback buffers, and sidebar groups survive server restarts intact.
    """

    def __init__(
        self,
        binary: Path,
        logger: logging.Logger | None = None,
        *,
        persistent: bool = True,
        state_file: Path | None = None,
    ) -> None:
        self.binary = binary
        self.log = logger or logging.getLogger(__name__)
        self.persistent = persistent
        self.state_file = state_file or (
            Path(os.environ["JLAB_PTY_STATE_FILE"]).expanduser()
            if os.environ.get("JLAB_PTY_STATE_FILE")
            else (
                Path(os.environ["JUPYTER_CONFIG_DIR"]).expanduser()
                / "jupyterlab-pty-rs.json"
                if os.environ.get("JUPYTER_CONFIG_DIR")
                else Path.home() / ".jupyter" / "jupyterlab-pty-rs.json"
            )
        )
        self.token = secrets.token_hex(24)
        self.port: int = 0
        self.pid: int = 0
        self._proc: subprocess.Popen[bytes] | None = None

    @staticmethod
    def _pid_alive(pid: int) -> bool:
        if pid <= 0:
            return False
        try:
            os.kill(pid, 0)
            return True
        except PermissionError:
            return True
        except OSError:
            return False

    @property
    def is_running(self) -> bool:
        if self.port <= 0:
            return False
        if self._proc is not None:
            return self._proc.poll() is None
        return self._pid_alive(self.pid)

    def _try_reattach(self) -> bool:
        if not self.persistent or not self.state_file.is_file():
            return False
        try:
            state = json.loads(self.state_file.read_text(encoding="utf-8"))
            port = int(state["port"])
            pid = int(state["pid"])
            token = str(state["token"])
        except Exception:
            return False
        if port <= 0 or not self._pid_alive(pid):
            return False

        old_port, old_pid, old_token = self.port, self.pid, self.token
        self.port, self.pid, self.token = port, pid, token
        try:
            sessions = self.list_sessions(timeout=1.0)
            if isinstance(sessions, list):
                self._proc = None
                self.log.info(
                    "Reattached to persistent Rust PTY daemon (pid=%s port=%s, %d session(s))",
                    self.pid,
                    self.port,
                    len(sessions),
                )
                return True
        except Exception:
            pass

        self.port, self.pid, self.token = old_port, old_pid, old_token
        return False

    def _save_state(self) -> None:
        if not self.persistent:
            return
        try:
            self.state_file.parent.mkdir(parents=True, exist_ok=True)
            tmp_path = self.state_file.with_suffix(".tmp")
            payload = {
                "port": self.port,
                "pid": self.pid,
                "token": self.token,
                "binary": str(self.binary),
            }
            fd = os.open(tmp_path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
            with os.fdopen(fd, "w", encoding="utf-8") as fh:
                json.dump(payload, fh)
            os.replace(tmp_path, self.state_file)
        except Exception as err:
            self.log.warning("Could not persist Rust PTY state file %s: %s", self.state_file, err)

    def start(self, timeout: float = 3.0) -> bool:
        if self.is_running:
            return True
        if self._try_reattach():
            return True

        self.token = secrets.token_hex(24)
        env = os.environ.copy()
        env["JLAB_PTY_PORT"] = "0"
        env["JLAB_PTY_TOKEN"] = self.token
        env["JLAB_PTY_WATCH_STDIN"] = "0" if self.persistent else "1"

        try:
            self._proc = subprocess.Popen(
                [str(self.binary)],
                stdin=subprocess.DEVNULL if self.persistent else subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=subprocess.DEVNULL,
                start_new_session=self.persistent,
                env=env,
            )
        except OSError as err:
            self.log.warning("Failed to launch jupyterlab-pty-rs (%s): %s", self.binary, err)
            self._proc = None
            return False

        # Read single-line JSON handshake: {"port": N, "pid": P}
        deadline = time.monotonic() + timeout
        line_bytes = b""
        assert self._proc.stdout is not None
        while time.monotonic() < deadline:
            if self._proc.poll() is not None:
                self.log.warning(
                    "jupyterlab-pty-rs exited early with code %s", self._proc.returncode
                )
                self.stop()
                return False
            line_bytes = self._proc.stdout.readline()
            if line_bytes:
                break
            time.sleep(0.02)

        try:
            handshake = json.loads(line_bytes.decode("utf-8", errors="replace").strip())
            self.port = int(handshake["port"])
            self.pid = int(handshake.get("pid", self._proc.pid))
        except Exception as err:
            self.log.warning("Invalid jupyterlab-pty-rs handshake %r: %s", line_bytes, err)
            self.stop()
            return False

        if self.persistent:
            try:
                self._proc.stdout.close()
            except Exception:
                pass
            # Detach Python Popen reference so GC / Jupyter exit leaves the daemon alive.
            self._proc = None
            self._save_state()
            self.log.info(
                "Persistent Rust PTY daemon started (jupyterlab-pty-rs pid=%s port=%s)",
                self.pid,
                self.port,
            )
        else:
            atexit.register(self.stop)
            self.log.info(
                "Rust PTY engine active (jupyterlab-pty-rs pid=%s port=%s)",
                self.pid,
                self.port,
            )
        return True

    def stop(self) -> None:
        proc = self._proc
        self._proc = None
        self.port = 0
        if proc is None:
            return
        try:
            if proc.stdin is not None:
                proc.stdin.close()
        except Exception:
            pass
        if proc.poll() is None:
            try:
                proc.terminate()
                proc.wait(timeout=1.5)
            except Exception:
                try:
                    proc.kill()
                except Exception:
                    pass

    def _http_json_with_status(
        self,
        method: str,
        path: str,
        payload: dict[str, Any] | None = None,
        timeout: float = 3.0,
    ) -> tuple[int, Any]:
        url = f"http://127.0.0.1:{self.port}{path}"
        data = json.dumps(payload).encode("utf-8") if payload is not None else None
        headers = {"X-PTY-Token": self.token}
        if data is not None:
            headers["Content-Type"] = "application/json"
        req = urllib.request.Request(url, data=data, headers=headers, method=method)
        # Always bypass system HTTP_PROXY for 127.0.0.1 daemon calls (prevents 503 on corporate K8S).
        with _LOOPBACK_OPENER.open(req, timeout=timeout) as resp:
            status = int(getattr(resp, "status", 200))
            raw = resp.read()
            if not raw:
                return status, None
            return status, json.loads(raw.decode("utf-8"))

    def _http_json(
        self,
        method: str,
        path: str,
        payload: dict[str, Any] | None = None,
        timeout: float = 3.0,
    ) -> Any:
        _, data = self._http_json_with_status(method, path, payload=payload, timeout=timeout)
        return data

    def list_sessions(self, timeout: float = 2.0) -> list[dict[str, Any]]:
        data = self._http_json("GET", "/sessions", timeout=timeout)
        return data if isinstance(data, list) else []

    def create_session_ex(
        self,
        session_id: str,
        cwd: str | None = None,
        shell: str | None = None,
        env: dict[str, str] | None = None,
        rows: int = 24,
        cols: int = 80,
    ) -> tuple[bool, dict[str, Any]]:
        """Create a PTY session; returns `(created_new, session_info)`.

        The Rust daemon returns HTTP 201 when it spawns a brand-new PTY and
        HTTP 200 when `session_id` already existed.
        """
        body: dict[str, Any] = {"id": session_id, "rows": rows, "cols": cols}
        if cwd:
            body["cwd"] = cwd
        if shell:
            body["shell"] = shell
        if env:
            body["env"] = env
        status, data = self._http_json_with_status("POST", "/sessions", body)
        return status == 201, data if isinstance(data, dict) else {}

    def create_session(
        self,
        session_id: str,
        cwd: str | None = None,
        shell: str | None = None,
        env: dict[str, str] | None = None,
        rows: int = 24,
        cols: int = 80,
    ) -> dict[str, Any]:
        _, data = self.create_session_ex(
            session_id=session_id,
            cwd=cwd,
            shell=shell,
            env=env,
            rows=rows,
            cols=cols,
        )
        return data

    def delete_session(self, session_id: str) -> None:
        encoded = urllib.parse.quote(session_id, safe="")
        try:
            self._http_json("DELETE", f"/sessions/{encoded}")
        except urllib.error.HTTPError as err:
            if err.code != 404:
                raise

    def get_history(self, session_id: str, max_bytes: int = 65536, plain: bool = False) -> str:
        encoded = urllib.parse.quote(session_id, safe="")
        query = f"max_bytes={int(max_bytes)}&plain={1 if plain else 0}"
        data = self._http_json("GET", f"/sessions/{encoded}/history?{query}")
        if isinstance(data, dict):
            return str(data.get("content") or "")
        return ""

    def ws_request(self, session_id: str) -> httpclient.HTTPRequest:
        encoded = urllib.parse.quote(session_id, safe="")
        return httpclient.HTTPRequest(
            url=f"ws://127.0.0.1:{self.port}/ws/{encoded}",
            headers={"X-PTY-Token": self.token},
        )


def _should_use_persistent_daemon(workspaces_dir: str | None) -> bool:
    """Use persistent detached mode for normal user sessions; ephemeral for temp tests."""
    if os.environ.get("JLAB_PTY_EPHEMERAL") == "1" or os.environ.get("JLAB_PTY_PERSISTENT") == "0":
        return False
    if os.environ.get("JLAB_PTY_PERSISTENT") == "1":
        return True
    if workspaces_dir:
        try:
            ws_real = os.path.realpath(workspaces_dir)
            tmp_roots = (os.path.realpath(tempfile.gettempdir()), os.path.realpath("/tmp"))
            if any(ws_real == root or ws_real.startswith(root + os.sep) for root in tmp_roots):
                return False
        except Exception:
            pass
    return True


def attach_rust_pty(
    term_manager: Any,
    serverapp: Any,
    logger: logging.Logger,
    workspaces_dir: str | None = None,
) -> bool:
    """Start or reattach `jupyterlab-pty-rs` and bind it to `term_manager`."""
    if os.environ.get("JLAB_DISABLE_RUST_PTY") == "1":
        return False
    if term_manager is None or getattr(term_manager, "_rust_pty_attached", False):
        return bool(getattr(term_manager, "_rust_pty_attached", False))

    binary = _find_rust_pty_binary()
    if binary is None:
        return False

    persistent = _should_use_persistent_daemon(workspaces_dir)
    daemon = RustPtyDaemon(binary, logger=logger, persistent=persistent)
    if not daemon.start():
        return False

    serverapp.web_app.settings["rust_pty_daemon"] = daemon

    # Hydrate any surviving sessions from a persistent daemon right into term_manager
    # so `/api/terminals`, sidebar Spaces/groups, and open tabs restore immediately.
    try:
        restored = 0
        for sess in daemon.list_sessions():
            sid = str(sess.get("id") or "").strip()
            if not sid:
                continue
            if sess.get("alive", True):
                pid = sess.get("pid")
                term_manager.terminals[sid] = RustPtyHandle(
                    sid, pid if isinstance(pid, int) else None
                )
                restored += 1
            else:
                try:
                    daemon.delete_session(sid)
                except Exception:
                    pass
        if restored > 0:
            logger.info("Restored %d persistent terminal session(s) from Rust PTY daemon", restored)
    except Exception as err:
        logger.warning("Failed to hydrate sessions from Rust PTY daemon: %s", err)

    original_new_named = term_manager.new_named_terminal
    original_terminate = term_manager.terminate
    original_terminate_all = term_manager.terminate_all
    default_shell: str | None = None
    shell_cmd = getattr(term_manager, "shell_command", None)
    if isinstance(shell_cmd, list) and shell_cmd and isinstance(shell_cmd[0], str):
        default_shell = shell_cmd[0]

    def rust_new_named_terminal(**kwargs: Any) -> tuple[str, Any]:
        if not daemon.is_running and not daemon.start():
            return original_new_named(**kwargs)

        extra_env = dict(kwargs.get("extra_env") or {})
        extra_env.setdefault("PROMPT_EOL_MARK", "")
        token = getattr(getattr(serverapp, "identity_provider", None), "token", "") or ""
        conn_url = getattr(serverapp, "connection_url", "") or ""
        if conn_url:
            extra_env.setdefault("JLAB_SERVER_URL", conn_url.split("?", 1)[0].rstrip("/"))
        if token:
            extra_env.setdefault("JLAB_TOKEN", token)

        explicit_name = kwargs.get("name")
        occupied: set[str] = {str(k) for k in term_manager.terminals.keys()}
        daemon_sessions: list[dict[str, Any]] = []
        try:
            daemon_sessions = daemon.list_sessions(timeout=1.5)
        except Exception:
            daemon_sessions = []

        for sess in daemon_sessions:
            sid = str(sess.get("id") or "").strip()
            if not sid:
                continue
            if sess.get("alive", True):
                occupied.add(sid)
            else:
                try:
                    daemon.delete_session(sid)
                except Exception:
                    pass

        cwd = (
            kwargs.get("cwd")
            or getattr(term_manager, "cwd", None)
            or getattr(serverapp, "root_dir", None)
            or serverapp.web_app.settings.get("server_root_dir")
            or os.getcwd()
        )

        if explicit_name:
            term_name = str(explicit_name)
            extra_env["JLAB_TERMINAL_NAME"] = term_name
            _, info = daemon.create_session_ex(
                session_id=term_name,
                cwd=str(cwd),
                shell=default_shell,
                env=extra_env,
            )
        else:
            # Never collide with or attach to an existing daemon session on New Terminal:
            # skip all IDs occupied in either term_manager or the live Rust PTY daemon,
            # and verify HTTP 201 Created (retrying if a concurrent caller claimed the ID).
            idx = 1
            info = {}
            term_name = "1"
            for _attempt in range(64):
                while str(idx) in occupied:
                    idx += 1
                term_name = str(idx)
                extra_env["JLAB_TERMINAL_NAME"] = term_name
                created_new, info = daemon.create_session_ex(
                    session_id=term_name,
                    cwd=str(cwd),
                    shell=default_shell,
                    env=extra_env,
                )
                if created_new:
                    break
                # Daemon returned HTTP 200 (session ID already existed): skip it and try next.
                occupied.add(term_name)
                idx += 1

        pid = info.get("pid") if isinstance(info, dict) else None
        handle = RustPtyHandle(term_name, pid if isinstance(pid, int) else None)
        term_manager.terminals[term_name] = handle
        return term_name, handle

    async def rust_terminate(name: str, force: bool = False) -> None:
        term = term_manager.terminals.get(name)
        if getattr(term, "is_rust_pty", False):
            term_manager.terminals.pop(name, None)
            try:
                await asyncio.to_thread(daemon.delete_session, name)
            except Exception as err:
                logger.warning("Failed to delete Rust PTY session %s: %s", name, err)
            try:
                from jupyter_server_terminals.terminalmanager import RUNNING_TOTAL

                RUNNING_TOTAL.dec()
            except Exception:
                pass
            return
        await original_terminate(name, force=force)

    async def rust_terminate_all() -> None:
        # On graceful JupyterLab shutdown (`Ctrl+C` / `SIGTERM`), keep persistent
        # Rust PTY sessions alive so running agents (`agy`, `claude`, `codex`)
        # and scrollback survive server restarts uninterrupted.
        if daemon.persistent:
            kept = [
                name
                for name, term in list(term_manager.terminals.items())
                if getattr(term, "is_rust_pty", False)
            ]
            other = [
                name
                for name, term in list(term_manager.terminals.items())
                if not getattr(term, "is_rust_pty", False)
            ]
            for name in other:
                await original_terminate(name, force=True)
            for name in kept:
                term_manager.terminals.pop(name, None)
            if kept:
                logger.info(
                    "Detaching %d persistent Rust PTY session(s) across JupyterLab restart",
                    len(kept),
                )
            return
        await original_terminate_all()

    term_manager.new_named_terminal = rust_new_named_terminal
    term_manager.terminate = rust_terminate
    term_manager.terminate_all = rust_terminate_all
    term_manager._rust_pty_attached = True
    _install_terminado_ws_compat()
    return True


def _install_terminado_ws_compat() -> None:
    """Allow legacy `/terminals/websocket/<name>` JSON clients to attach to Rust PTY sessions."""
    try:
        from jupyter_server_terminals.handlers import TermSocket
    except Exception:
        return
    if getattr(TermSocket, "_rust_pty_compat_installed", False):
        return

    orig_open = TermSocket.open
    orig_on_message = TermSocket.on_message
    orig_on_close = TermSocket.on_close

    async def compat_open(self: Any, url_component: str | None = None) -> Any:
        name = url_component or getattr(self, "term_name", "")
        term = getattr(self.term_manager, "terminals", {}).get(name)
        if not getattr(term, "is_rust_pty", False):
            return orig_open(self, url_component)

        daemon: RustPtyDaemon | None = self.settings.get("rust_pty_daemon")
        if daemon is None or not daemon.is_running:
            self.close(code=1011, reason="Rust PTY daemon unavailable")
            return None

        self._rust_compat_active = True
        self._rust_compat_closed = False
        self._rust_compat_name = name
        self._rust_compat_upstream = None
        self._rust_compat_task = None
        self._rust_compat_pending: list[bytes] = []
        self.term_name = name
        self.terminal = term

        try:
            upstream = await websocket_connect(
                daemon.ws_request(name),
                max_message_size=_WS_MAX_MESSAGE_BYTES,
            )
        except Exception:
            self.close(code=1011, reason="Upstream PTY connect failed")
            return None

        if self._rust_compat_closed:
            upstream.close()
            return None

        self._rust_compat_upstream = upstream
        self.write_message(json.dumps(["setup", {}]))
        for frame in self._rust_compat_pending:
            upstream.write_message(frame, binary=True)
        self._rust_compat_pending.clear()

        async def _pump() -> None:
            try:
                while not self._rust_compat_closed:
                    msg = await upstream.read_message()
                    if msg is None or self._rust_compat_closed or self.ws_connection is None:
                        break
                    if isinstance(msg, bytes) and len(msg) > 0:
                        op = msg[0]
                        if op in (0, 2) and len(msg) > 1:
                            text = msg[1:].decode("utf-8", errors="replace")
                            self.write_message(json.dumps(["stdout", text]))
                        elif op == 3:
                            self.write_message(json.dumps(["disconnect", 1]))
                            break
            except Exception:
                pass
            finally:
                if not self._rust_compat_closed:
                    try:
                        self.close(code=1000)
                    except Exception:
                        pass

        self._rust_compat_task = asyncio.create_task(_pump())
        return None

    async def compat_on_message(self: Any, message: Any) -> Any:
        if not getattr(self, "_rust_compat_active", False):
            return await orig_on_message(self, message)
        try:
            data = json.loads(message)
        except Exception:
            return None
        if not isinstance(data, list) or not data:
            return None
        msg_type = data[0]
        frame: bytes | None = None
        if msg_type == "stdin" and len(data) >= 2:
            frame = b"\x00" + str(data[1]).encode("utf-8")
        elif msg_type == "set_size" and len(data) >= 3:
            rows = max(1, min(65535, int(data[1])))
            cols = max(1, min(65535, int(data[2])))
            frame = bytes([1, (rows >> 8) & 0xFF, rows & 0xFF, (cols >> 8) & 0xFF, cols & 0xFF])
        if frame is not None:
            upstream = getattr(self, "_rust_compat_upstream", None)
            if upstream is None:
                self._rust_compat_pending.append(frame)
            else:
                upstream.write_message(frame, binary=True)
        return None

    def compat_on_close(self: Any) -> Any:
        if not getattr(self, "_rust_compat_active", False):
            return orig_on_close(self)
        self._rust_compat_closed = True
        upstream = getattr(self, "_rust_compat_upstream", None)
        if upstream is not None:
            try:
                upstream.close()
            except Exception:
                pass
            self._rust_compat_upstream = None
        task = getattr(self, "_rust_compat_task", None)
        if task is not None and not task.done():
            task.cancel()
            self._rust_compat_task = None
        return None

    TermSocket.open = compat_open  # type: ignore[method-assign]
    TermSocket.on_message = compat_on_message  # type: ignore[method-assign]
    TermSocket.on_close = compat_on_close  # type: ignore[method-assign]
    TermSocket._rust_pty_compat_installed = True


class RustPtyWebSocketHandler(WebSocketMixin, JupyterHandler, WebSocketHandler):
    """Zero-copy binary WebSocket proxy between the browser and `jupyterlab-pty-rs`."""

    auth_resource = "terminals"

    def initialize(self) -> None:
        self._upstream: WebSocketClientConnection | None = None
        self._pump_task: asyncio.Task[None] | None = None
        self._ping_task: asyncio.Task[None] | None = None
        self._pending_in: list[bytes] = []
        self._term_name: str = ""
        self._last_activity_mark: float = 0.0
        self._closed: bool = False
        self._remote_json_mode: bool = False
        self._tunnel_channel: Any = None
        self._tunnel_sid: str | None = None
        self._tunnel_out_queue: asyncio.Queue[bytes | None] | None = None
        self._tunnel_writer_task: asyncio.Task[None] | None = None
        self._upstream_clean_exit: bool = False

    def get_compression_options(self) -> dict[str, Any] | None:
        # Avoid permessage-deflate CPU overhead on local/LAN PTY bursts.
        return None

    async def get(self, name: str, *args: Any, **kwargs: Any) -> None:
        user = self.current_user
        if not user:
            raise web.HTTPError(403)
        if self.authorizer is None:
            warn_disabled_authorization()  # type: ignore[unreachable]
        elif not await ensure_async(
            self.authorizer.is_authorized(self, user, "execute", self.auth_resource)
        ):
            raise web.HTTPError(403)

        from .node_ws_tunnel import get_node_ws_manager
        from .remote_nodes_handler import (
            get_remote_node_registry,
            parse_remote_terminal_name,
        )

        remote_parsed = parse_remote_terminal_name(name)
        if remote_parsed is not None:
            node_id, _remote_name = remote_parsed
            ws_ch = get_node_ws_manager(self.settings).get_channel(node_id)
            registry = get_remote_node_registry(self.settings)
            if ws_ch is None and registry.get_node(node_id) is None:
                raise web.HTTPError(404, f"Remote node not found: {node_id}")
        else:
            daemon: RustPtyDaemon | None = self.settings.get("rust_pty_daemon")
            term_manager = self.settings.get("terminal_manager")
            if daemon is None or not daemon.is_running:
                raise web.HTTPError(503, "Rust PTY daemon is not running")
            if term_manager is None or name not in getattr(term_manager, "terminals", {}):
                raise web.HTTPError(404, f"Terminal not found: {name}")

        self._term_name = name
        resp = super().get(name, *args, **kwargs)
        if resp is not None:
            await ensure_async(resp)  # type: ignore[arg-type]

    async def open(self, name: str, *args: Any, **kwargs: Any) -> None:  # type: ignore[override]
        from .node_ws_tunnel import get_node_ws_manager
        from .remote_nodes_handler import (
            get_remote_node_registry,
            parse_remote_terminal_name,
        )

        super().open(name, *args, **kwargs)
        self._term_name = name
        try:
            self.set_nodelay(True)
        except Exception:
            pass
        remote_parsed = parse_remote_terminal_name(name)
        if remote_parsed is not None:
            node_id, remote_name = remote_parsed
            ws_ch = get_node_ws_manager(self.settings).get_channel(node_id)
            if ws_ch is not None and ws_ch.transport == "ws-tunnel":
                # Reverse Outbound WebSocket Tunnel: multiplex 60 FPS binary PTY frames with bounded backpressure!
                self._tunnel_channel = ws_ch
                out_q: asyncio.Queue[bytes | None] = asyncio.Queue(maxsize=256)
                self._tunnel_out_queue = out_q

                def _on_tunnel_frame(pkt: bytes | None) -> None:
                    if self._closed or self.ws_connection is None:
                        return
                    try:
                        out_q.put_nowait(pkt)
                    except asyncio.QueueFull:
                        # Slow browser client: close so it can reconnect cleanly without OOM.
                        self._closed = True
                        try:
                            self.close(code=1011, reason="Slow consumer")
                        except Exception:
                            pass

                async def _tunnel_writer() -> None:
                    clean_exit = False
                    try:
                        while not self._closed:
                            pkt = await out_q.get()
                            if pkt is None:
                                break
                            if self._closed or self.ws_connection is None:
                                break
                            if pkt and pkt[0] == 3:
                                clean_exit = True
                            await self.write_message(pkt, binary=True)
                            self._touch_activity()
                    except Exception:
                        pass
                    finally:
                        if not self._closed:
                            try:
                                self.close(code=1000 if clean_exit else 1011)
                            except Exception:
                                pass

                try:
                    self._tunnel_sid = ws_ch.open_pty_stream(remote_name, _on_tunnel_frame)
                except Exception:
                    self.close(code=1011, reason="Reverse tunnel closed")
                    return
                self._tunnel_writer_task = asyncio.create_task(_tunnel_writer())
                for frame in self._pending_in:
                    ws_ch.send_pty_frame(self._tunnel_sid, frame)
                self._pending_in.clear()
                self._ping_task = asyncio.create_task(self._keepalive_ping())
                return

            registry = get_remote_node_registry(self.settings)
            node = registry.get_node(node_id)
            if node is None:
                self.close(code=1008, reason=f"Remote node not found: {node_id}")
                return
            try:
                self._upstream = await websocket_connect(
                    registry.build_ws_request(node, remote_name, use_rust_pty=True),
                    max_message_size=_WS_MAX_MESSAGE_BYTES,
                    ping_interval=30,
                    ping_timeout=25,
                )
                self._remote_json_mode = False
            except Exception:
                # Fall back to standard Jupyter terminado WS on vanilla remote servers.
                try:
                    self._upstream = await websocket_connect(
                        registry.build_ws_request(node, remote_name, use_rust_pty=False),
                        max_message_size=_WS_MAX_MESSAGE_BYTES,
                        ping_interval=30,
                        ping_timeout=25,
                    )
                    self._remote_json_mode = True
                except Exception as err:
                    self.log.warning(
                        "Remote WS connect failed for %s (%s): %s", name, node["url"], err
                    )
                    self.close(code=1011, reason="Remote terminal connect failed")
                    return
        else:
            daemon: RustPtyDaemon | None = self.settings.get("rust_pty_daemon")
            if daemon is None or not daemon.is_running:
                self.close(code=1011, reason="Rust PTY daemon unavailable")
                return

            try:
                self._upstream = await websocket_connect(
                    daemon.ws_request(name),
                    max_message_size=_WS_MAX_MESSAGE_BYTES,
                    ping_interval=30,
                    ping_timeout=25,
                )
            except Exception as err:
                self.log.warning("Upstream Rust PTY WS connect failed for %s: %s", name, err)
                self.close(code=1011, reason="Upstream PTY connect failed")
                return

        if self._closed:
            self._upstream.close()
            self._upstream = None
            return

        try:
            stream = getattr(self._upstream, "stream", None)
            if stream is not None and hasattr(stream, "set_nodelay"):
                stream.set_nodelay(True)
        except Exception:
            pass

        for frame in self._pending_in:
            try:
                self._forward_to_upstream(frame)
            except Exception:
                break
        self._pending_in.clear()

        self._pump_task = asyncio.create_task(self._pump_upstream())
        self._ping_task = asyncio.create_task(self._keepalive_ping())

    def _forward_to_upstream(self, payload: bytes) -> None:
        if self._upstream is None or not payload:
            return
        if not self._remote_json_mode:
            self._upstream.write_message(payload, binary=True)
            return
        opcode = payload[0]
        if opcode == 0 and len(payload) > 1:
            text = payload[1:].decode("utf-8", errors="replace")
            self._upstream.write_message(json.dumps(["stdin", text]), binary=False)
        elif opcode == 1 and len(payload) >= 5:
            rows = (payload[1] << 8) | payload[2]
            cols = (payload[3] << 8) | payload[4]
            self._upstream.write_message(json.dumps(["set_size", rows, cols]), binary=False)

    async def _keepalive_ping(self) -> None:
        """Send periodic WebSocket Ping frames so proxies keep idle panes alive."""
        try:
            while not self._closed:
                await asyncio.sleep(25)
                if self._closed or self.ws_connection is None:
                    break
                try:
                    self.ping(b"")
                except Exception:
                    break
        except asyncio.CancelledError:
            pass

    async def _pump_upstream(self) -> None:
        upstream = self._upstream
        if upstream is None:
            return
        try:
            while not self._closed:
                msg = await upstream.read_message()
                if msg is None:
                    break
                if self._closed or self.ws_connection is None:
                    break
                if self._remote_json_mode and isinstance(msg, str):
                    try:
                        parsed = json.loads(msg)
                        if isinstance(parsed, list) and len(parsed) >= 2 and parsed[0] == "stdout":
                            await self.write_message(
                                b"\x00" + str(parsed[1]).encode("utf-8"), binary=True
                            )
                        elif isinstance(parsed, list) and parsed and parsed[0] == "disconnect":
                            self._upstream_clean_exit = True
                            await self.write_message(b"\x03\x00\x00\x00\x00", binary=True)
                            break
                    except Exception:
                        pass
                elif isinstance(msg, bytes):
                    if msg and msg[0] == 3:
                        self._upstream_clean_exit = True
                    await self.write_message(msg, binary=True)
                else:
                    await self.write_message(msg, binary=False)
                self._touch_activity()
        except Exception:
            pass
        finally:
            if not self._closed:
                try:
                    self.close(code=1000 if self._upstream_clean_exit else 1011)
                except Exception:
                    pass

    def on_message(self, message: str | bytes) -> None:  # type: ignore[override]
        if self._closed:
            return
        payload = message if isinstance(message, bytes) else message.encode("utf-8")
        if self._tunnel_channel is not None and self._tunnel_sid is not None:
            try:
                self._tunnel_channel.send_pty_frame(self._tunnel_sid, payload)
                self._touch_activity()
            except Exception:
                pass
            return
        if self._upstream is None:
            if len(self._pending_in) < 128:
                self._pending_in.append(payload)
            return
        try:
            self._forward_to_upstream(payload)
            self._touch_activity()
        except Exception:
            pass

    def on_close(self) -> None:
        self._closed = True
        self._pending_in.clear()
        if self._tunnel_channel is not None and self._tunnel_sid is not None:
            try:
                self._tunnel_channel.close_pty_stream(self._tunnel_sid)
            except Exception:
                pass
            self._tunnel_channel = None
            self._tunnel_sid = None
        if self._upstream is not None:
            try:
                self._upstream.close()
            except Exception:
                pass
            self._upstream = None
        if self._pump_task is not None and not self._pump_task.done():
            self._pump_task.cancel()
            self._pump_task = None
        if self._tunnel_writer_task is not None and not self._tunnel_writer_task.done():
            self._tunnel_writer_task.cancel()
            self._tunnel_writer_task = None
        self._tunnel_out_queue = None
        if self._ping_task is not None and not self._ping_task.done():
            self._ping_task.cancel()
            self._ping_task = None
        super().on_close()

    def _touch_activity(self) -> None:
        now = time.monotonic()
        if now - self._last_activity_mark < 1.0:
            return
        self._last_activity_mark = now
        ts = utcnow()
        self.application.settings["terminal_last_activity"] = ts
        term_manager = self.settings.get("terminal_manager")
        if term_manager is not None:
            term = getattr(term_manager, "terminals", {}).get(self._term_name)
            if term is not None:
                term.last_activity = ts
