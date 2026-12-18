"""WebSocket-First Control Plane & Reverse Outbound Tunnel for OrbitTerm Multi-Host Hub.

Supports TWO zero-SSH WebSocket transports over one unified multiplexed protocol:
1. Forward Control WS (`/lab/api/node-ws`): Hub dials a persistent WS to a remote
   OrbitTerm server for real-time telemetry, live terminal lists, and streaming RPCs.
2. Reverse Outbound WS Tunnel (`/lab/api/node-tunnel`): A remote machine behind NAT
   with NO inbound ports dials outbound (`jlab agent --hub ...`) to Hub; Hub routes
   RPCs AND 60 FPS multiplexed binary PTY frames straight back through that tunnel.
3. Streaming Exec WS (`/lab/api/exec-ws`): Streams real-time stdout/stderr chunks
   for `jlab run` over WebSocket (local, forward-WS node, or reverse-tunnel node).
"""

from __future__ import annotations

import asyncio
import codecs
import json
import logging
import os
import secrets
import signal
import time
import urllib.parse
from collections.abc import Callable
from typing import Any

from jupyter_core.utils import ensure_async
from jupyter_server._tz import utcnow
from jupyter_server.auth.utils import warn_disabled_authorization
from jupyter_server.base.handlers import JupyterHandler
from jupyter_server.base.websocket import WebSocketMixin
from tornado import httpclient, web
from tornado.websocket import (
    WebSocketClientConnection,
    WebSocketClosedError,
    WebSocketHandler,
    websocket_connect,
)

from .agent_workspace_handler import _collect_terminals_snapshot, _get_store
from .remote_nodes_handler import (
    _MAX_EXEC_OUTPUT_BYTES,
    _exec_local_command,
    _send_input_to_local_terminal,
    get_remote_node_registry,
    make_remote_terminal_name,
    parse_remote_terminal_name,
    sanitize_node_id,
)

node_control_ws_path = r"/lab/api/node-ws"
node_reverse_tunnel_path = r"/lab/api/node-tunnel"
exec_stream_ws_path = r"/lab/api/exec-ws"

_WS_MAX_MESSAGE_BYTES = 16 * 1024 * 1024
WS_CLOSE_DISCONNECTED_BY_HUB = 4008
WS_CLOSE_NODE_ID_CONFLICT = 4009
_TUNNEL_STALE_SECONDS = 25.0


def encode_mux_frame(stream_id: str, payload: bytes) -> bytes:
    """Prefix a raw binary PTY frame with `[1-byte id len][id utf-8]`."""
    sid = stream_id.encode("utf-8")
    if len(sid) > 255:
        raise ValueError("stream_id too long")
    return bytes([len(sid)]) + sid + payload


def decode_mux_frame(frame: bytes) -> tuple[str, bytes] | None:
    """Decode `[1-byte id len][id utf-8][payload]` back into `(stream_id, payload)`."""
    if not frame or len(frame) < 2:
        return None
    slen = frame[0]
    if len(frame) < 1 + slen:
        return None
    try:
        sid = frame[1 : 1 + slen].decode("utf-8")
    except UnicodeDecodeError:
        return None
    return sid, frame[1 + slen :]


def _set_ws_nodelay(ws: Any) -> None:
    """Disable Nagle's algorithm on Tornado WS clients/handlers for 0 ms keystroke echo."""
    try:
        if hasattr(ws, "set_nodelay"):
            ws.set_nodelay(True)
            return
        stream = getattr(ws, "stream", None)
        if stream is not None and hasattr(stream, "set_nodelay"):
            stream.set_nodelay(True)
    except Exception:
        pass


async def stream_local_command(
    command: str,
    cwd: str | None,
    timeout: float,
    on_chunk: Callable[[str, str], None],
) -> dict[str, Any]:
    """Execute a local shell command and stream stdout/stderr chunks live."""
    shell = os.environ.get("SHELL") or ("/bin/zsh" if os.path.exists("/bin/zsh") else "/bin/bash")
    run_cwd = cwd if (cwd and os.path.isdir(cwd)) else None
    started = time.monotonic()
    proc = await asyncio.create_subprocess_exec(
        shell,
        "-c",
        command,
        cwd=run_cwd,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
        start_new_session=True,
    )

    out_parts: list[str] = []
    err_parts: list[str] = []
    out_bytes = 0
    err_bytes = 0

    async def _drain(stream: asyncio.StreamReader | None, kind: str) -> None:
        nonlocal out_bytes, err_bytes
        if stream is None:
            return
        decoder = codecs.getincrementaldecoder("utf-8")(errors="replace")
        while True:
            chunk = await stream.read(4096)
            if not chunk:
                tail = decoder.decode(b"", final=True)
                if tail:
                    if kind == "stdout" and out_bytes < _MAX_EXEC_OUTPUT_BYTES:
                        out_parts.append(tail)
                    elif kind != "stdout" and err_bytes < _MAX_EXEC_OUTPUT_BYTES:
                        err_parts.append(tail)
                    on_chunk(kind, tail)
                break
            text = decoder.decode(chunk, final=False)
            if not text:
                continue
            if kind == "stdout":
                if out_bytes < _MAX_EXEC_OUTPUT_BYTES:
                    out_parts.append(text)
                    out_bytes += len(chunk)
            else:
                if err_bytes < _MAX_EXEC_OUTPUT_BYTES:
                    err_parts.append(text)
                    err_bytes += len(chunk)
            on_chunk(kind, text)

    def _kill_proc_group() -> None:
        if proc.returncode is not None:
            return
        try:
            os.killpg(proc.pid, signal.SIGKILL)
        except OSError:
            try:
                proc.kill()
            except OSError:
                pass

    timed_out = False
    drain_tasks = [
        asyncio.create_task(_drain(proc.stdout, "stdout")),
        asyncio.create_task(_drain(proc.stderr, "stderr")),
    ]
    try:
        await asyncio.wait_for(asyncio.gather(*drain_tasks, proc.wait()), timeout=timeout)
    except TimeoutError:
        timed_out = True
        _kill_proc_group()
        for t in drain_tasks:
            t.cancel()
        await asyncio.gather(*drain_tasks, return_exceptions=True)
        await proc.wait()
    except BaseException:
        _kill_proc_group()
        for t in drain_tasks:
            if not t.done():
                t.cancel()
        await asyncio.gather(*drain_tasks, return_exceptions=True)
        if proc.returncode is None:
            try:
                await proc.wait()
            except Exception:
                pass
        raise

    duration_ms = int((time.monotonic() - started) * 1000)
    return {
        "ok": (not timed_out) and (proc.returncode == 0),
        "returncode": -1 if timed_out else int(proc.returncode or 0),
        "timedOut": timed_out,
        "stdout": "".join(out_parts),
        "stderr": "".join(err_parts),
        "durationMs": duration_ms,
    }


async def _handle_local_rpc(
    settings: dict[str, Any],
    method: str,
    params: dict[str, Any],
    on_chunk: Callable[[str, str], None],
) -> dict[str, Any]:
    """Execute a Hub->Node RPC locally on this OrbitTerm server."""
    term_manager = settings.get("terminal_manager")

    if method == "exec":
        cmd = str(params.get("command") or "").strip()
        if not cmd:
            raise ValueError("command is required")
        cwd = str(params.get("cwd") or "").strip() or None
        timeout = max(1.0, min(300.0, float(params.get("timeout", 60.0))))
        return await stream_local_command(cmd, cwd, timeout, on_chunk)

    if method == "list_terminals":
        if term_manager is None:
            return {"terminals": []}
        raw = term_manager.list()
        local_only = [
            m for m in raw if not parse_remote_terminal_name(str(m.get("name") or ""))
        ]
        return {"terminals": local_only}

    if method == "create_terminal":
        if term_manager is None:
            raise RuntimeError("terminal_manager unavailable")
        kwargs: dict[str, Any] = {}
        if params.get("cwd"):
            kwargs["cwd"] = str(params["cwd"])
        if params.get("name"):
            kwargs["name"] = str(params["name"])
        model = term_manager.create(**kwargs)
        return {"terminal": model}

    if method == "delete_terminal":
        if term_manager is None:
            return {"ok": True}
        name = str(params.get("name") or "")
        if name:
            await term_manager.terminate(name, force=True)
        return {"ok": True}

    if method == "terminal_send":
        name = str(params.get("name") or "")
        text = str(params.get("text") or "")
        enter = bool(params.get("enter", True))
        target_mode = str(params.get("targetMode") or "auto").strip().lower()
        if target_mode != "auto":
            from .terminal_mesh_handler import check_local_foreground_guard

            allowed, guard_err, _ = await asyncio.to_thread(
                check_local_foreground_guard, settings, name, target_mode
            )
            if not allowed:
                raise PermissionError(guard_err or "Foreground Guard rejected input")
        payload = f"{text}\r" if (enter and not text.endswith(("\r", "\n"))) else text
        ok = await _send_input_to_local_terminal(settings, name, payload)
        if not ok:
            raise FileNotFoundError(f"Terminal not found: {name}")
        return {"ok": True, "terminal": name}

    if method == "terminal_context":
        from .terminal_mesh_handler import collect_local_terminal_context

        name = str(params.get("name") or "")
        max_turns = max(1, min(30, int(params.get("turns", 8))))
        max_lines = max(10, min(300, int(params.get("lines", 50))))
        return await asyncio.to_thread(
            collect_local_terminal_context,
            settings,
            name,
            max_turns=max_turns,
            max_lines=max_lines,
        )

    if method == "upload_file":
        import base64
        from .rex_features_handler import save_local_upload
        from .terminal_mesh_handler import collect_local_terminal_context

        term_name = str(params.get("terminal") or "")
        fname = str(params.get("filename") or "upload.bin")
        raw_bytes = base64.b64decode(str(params.get("contentB64") or ""))
        pref_dir = None
        if term_name:
            try:
                ctx = await asyncio.to_thread(
                    collect_local_terminal_context, settings, term_name, max_turns=1, max_lines=5
                )
                if isinstance(ctx.get("cwd"), str):
                    pref_dir = ctx["cwd"]
            except Exception:
                pass
        return await asyncio.to_thread(save_local_upload, fname, raw_bytes, pref_dir)

    if method == "http_proxy":
        import base64
        from .rex_features_handler import proxy_local_http_sync

        port_i = int(params.get("port") or 0)
        m_http = str(params.get("method") or "GET")
        p_http = str(params.get("path") or "/")
        hdrs_in = params.get("headers") if isinstance(params.get("headers"), dict) else {}
        body_b = base64.b64decode(str(params.get("bodyB64") or "")) if params.get("bodyB64") else None
        return await asyncio.to_thread(proxy_local_http_sync, port_i, m_http, p_http, hdrs_in, body_b)

    if method == "terminal_history":
        name = str(params.get("name") or "")
        plain = bool(params.get("plain", True))
        max_chars = min(int(params.get("maxChars", 65536)), 1024 * 1024)
        terminals: dict[str, Any] = getattr(term_manager, "terminals", {}) or {}
        term = terminals.get(name)
        if term is None:
            raise FileNotFoundError(f"Terminal not found: {name}")
        if getattr(term, "is_rust_pty", False):
            daemon = settings.get("rust_pty_daemon")
            if daemon is not None and daemon.is_running:
                raw = await asyncio.to_thread(
                    daemon.get_history, name, max_bytes=max_chars, plain=plain
                )
                return {"name": name, "content": raw, "plain": plain}
        buf = getattr(term, "read_buffer", None)
        raw = "".join(buf) if buf else ""
        if len(raw) > max_chars:
            raw = raw[-max_chars:]
        return {"name": name, "content": raw, "plain": plain}

    if method == "terminal_status":
        name = str(params.get("name") or "").strip()
        state = str(params.get("state") or "").strip()
        if not name or not state:
            raise ValueError("name and state are required")
        summary = params.get("summary")
        source = str(params.get("source") or "hub")
        store = _get_store(settings)
        entry = store.set_status(
            name,
            state,
            summary=str(summary) if summary is not None else None,
            source=source,
        )
        return {"ok": True, "entry": entry}

    raise ValueError(f"Unknown RPC method: {method}")


class HubNodeChannel:
    """Represents a live persistent WebSocket channel to a remote node (forward or reverse)."""

    def __init__(
        self,
        node_id: str,
        name: str,
        transport: str,  # "ws-forward" | "ws-tunnel"
        url: str,
        send_text: Callable[[str], None],
        send_binary: Callable[[bytes], None],
        close_fn: Callable[[int, str], None],
    ) -> None:
        self.node_id = node_id
        self.name = name
        self.transport = transport
        self.url = url
        self._send_text = send_text
        self._send_binary = send_binary
        self._close_fn = close_fn
        self.connected_at = time.monotonic()
        self.last_seen = time.monotonic()
        self.latency_ms = 0
        self.terminals: list[dict[str, Any]] = []
        self.stats: dict[str, Any] | None = None
        self.telemetry: dict[str, dict[str, Any]] = {}
        self.closed = False
        self._pending_rpc: dict[
            str,
            tuple[asyncio.Future[dict[str, Any]], Callable[[str, str], None] | None],
        ] = {}
        self._pty_streams: dict[str, Callable[[bytes | None], None]] = {}

    def on_text_message(self, raw: str) -> None:
        self.last_seen = time.monotonic()
        try:
            msg = json.loads(raw)
        except Exception:
            return
        if not isinstance(msg, dict):
            return
        mtype = msg.get("type")
        if mtype == "heartbeat":
            terms = msg.get("terminals")
            if isinstance(terms, list):
                self.terminals = terms
            st = msg.get("stats")
            if isinstance(st, dict):
                self.stats = st
            telem = msg.get("telemetry")
            if isinstance(telem, dict):
                self.telemetry = telem
        elif mtype == "rpc_chunk":
            req_id = str(msg.get("reqId") or "")
            pending = self._pending_rpc.get(req_id)
            if pending and pending[1] is not None:
                stream = str(msg.get("stream") or "stdout")
                data = str(msg.get("data") or "")
                try:
                    pending[1](stream, data)
                except Exception:
                    pass
        elif mtype == "rpc_res":
            req_id = str(msg.get("reqId") or "")
            pending = self._pending_rpc.pop(req_id, None)
            if pending and not pending[0].done():
                if msg.get("ok"):
                    pending[0].set_result(msg.get("result") or {})
                else:
                    pending[0].set_exception(
                        RuntimeError(str(msg.get("error") or "Remote RPC error"))
                    )
        elif mtype == "pty_closed":
            sid = str(msg.get("streamId") or "")
            cb = self._pty_streams.pop(sid, None)
            if cb is not None:
                cb(None)

    def on_binary_message(self, frame: bytes) -> None:
        self.last_seen = time.monotonic()
        decoded = decode_mux_frame(frame)
        if decoded is None:
            return
        sid, payload = decoded
        cb = self._pty_streams.get(sid)
        if cb is not None:
            cb(payload)

    def mark_closed(self) -> None:
        if self.closed:
            return
        self.closed = True
        for req_id, (fut, _) in list(self._pending_rpc.items()):
            self._pending_rpc.pop(req_id, None)
            if not fut.done():
                fut.set_exception(ConnectionError(f"WebSocket channel to {self.node_id} closed"))
        for sid, cb in list(self._pty_streams.items()):
            self._pty_streams.pop(sid, None)
            try:
                cb(None)
            except Exception:
                pass

    async def rpc(
        self,
        method: str,
        params: dict[str, Any] | None = None,
        timeout: float = 30.0,
        on_chunk: Callable[[str, str], None] | None = None,
    ) -> dict[str, Any]:
        if self.closed:
            raise ConnectionError(f"Node '{self.node_id}' WS channel is closed")
        req_id = secrets.token_hex(8)
        loop = asyncio.get_running_loop()
        fut: asyncio.Future[dict[str, Any]] = loop.create_future()
        self._pending_rpc[req_id] = (fut, on_chunk)
        started = time.monotonic()
        try:
            self._send_text(
                json.dumps(
                    {
                        "type": "rpc_req",
                        "reqId": req_id,
                        "method": method,
                        "params": params or {},
                    }
                )
            )
            res = await asyncio.wait_for(fut, timeout=timeout)
            self.latency_ms = int((time.monotonic() - started) * 1000)
            return res
        except (asyncio.CancelledError, TimeoutError):
            if not self.closed:
                try:
                    self._send_text(json.dumps({"type": "rpc_cancel", "reqId": req_id}))
                except Exception:
                    pass
            raise
        finally:
            self._pending_rpc.pop(req_id, None)

    def open_pty_stream(
        self, remote_terminal: str, on_frame: Callable[[bytes | None], None]
    ) -> str:
        if self.closed:
            raise ConnectionError(f"Node '{self.node_id}' WS channel is closed")
        sid = secrets.token_hex(6)
        self._pty_streams[sid] = on_frame
        try:
            self._send_text(
                json.dumps({"type": "pty_open", "streamId": sid, "terminal": remote_terminal})
            )
        except Exception:
            self._pty_streams.pop(sid, None)
            raise
        return sid

    def send_pty_frame(self, stream_id: str, payload: bytes) -> None:
        if not self.closed and stream_id in self._pty_streams:
            self._send_binary(encode_mux_frame(stream_id, payload))

    def close_pty_stream(self, stream_id: str) -> None:
        self._pty_streams.pop(stream_id, None)
        if not self.closed:
            try:
                self._send_text(json.dumps({"type": "pty_close", "streamId": stream_id}))
            except Exception:
                pass

    def close(self, code: int = 1000, reason: str = "") -> None:
        self.mark_closed()
        try:
            self._close_fn(code, reason)
        except Exception:
            pass


class NodeWsManager:
    """Manages persistent Forward Control WS clients AND Reverse Outbound WS Tunnels."""

    def __init__(self, settings: dict[str, Any], logger: logging.Logger | None = None) -> None:
        self.settings = settings
        self.log = logger or logging.getLogger(__name__)
        self._channels: dict[str, HubNodeChannel] = {}
        self._forward_tasks: dict[str, asyncio.Task[None]] = {}
        self._sync_task: asyncio.Task[None] | None = None
        self._stopped = False

    def start(self) -> None:
        if self._sync_task is None or self._sync_task.done():
            self._stopped = False
            self._sync_task = asyncio.create_task(self._reconcile_loop())

    def stop(self) -> None:
        self._stopped = True
        if self._sync_task and not self._sync_task.done():
            self._sync_task.cancel()
        for task in list(self._forward_tasks.values()):
            if not task.done():
                task.cancel()
        self._forward_tasks.clear()
        for ch in list(self._channels.values()):
            ch.close()
        self._channels.clear()

    def get_channel(self, node_id: str) -> HubNodeChannel | None:
        ch = self._channels.get(node_id)
        if ch is not None and not ch.closed:
            return ch
        return None

    def connected_node_ids(self) -> set[str]:
        return {nid for nid, ch in self._channels.items() if not ch.closed}

    def list_reverse_nodes(self) -> list[dict[str, Any]]:
        out: list[dict[str, Any]] = []
        for ch in self._channels.values():
            if not ch.closed and ch.transport == "ws-tunnel":
                out.append(
                    {
                        "id": ch.node_id,
                        "name": ch.name,
                        "url": ch.url,
                        "enabled": True,
                        "color": "sky",
                        "hasToken": True,
                        "online": True,
                        "transport": "ws-tunnel",
                        "latencyMs": ch.latency_ms,
                        "terminalCount": len(ch.terminals),
                        "stats": ch.stats,
                        "error": None,
                    }
                )
        return out

    def list_ws_terminals(self) -> list[dict[str, Any]]:
        models: list[dict[str, Any]] = []
        for ch in list(self._channels.values()):
            if ch.closed:
                continue
            for item in ch.terminals:
                rname = str(item.get("name") or "").strip()
                if not rname or parse_remote_terminal_name(rname):
                    continue
                models.append(
                    {
                        "name": make_remote_terminal_name(ch.node_id, rname),
                        "last_activity": item.get("last_activity") or utcnow().isoformat(),
                    }
                )
        return models

    def collect_ws_telemetry(self) -> dict[str, dict[str, Any]]:
        merged: dict[str, dict[str, Any]] = {}
        for ch in list(self._channels.values()):
            if ch.closed:
                continue
            for rname, info in ch.telemetry.items():
                if not isinstance(info, dict) or parse_remote_terminal_name(rname):
                    continue
                cname = make_remote_terminal_name(ch.node_id, rname)
                copied = dict(info)
                copied["name"] = cname
                copied["nodeId"] = ch.node_id
                copied["nodeName"] = ch.name
                copied["remoteName"] = rname
                merged[cname] = copied
            # Include newly spawned terminals before the next telemetry heartbeat arrives.
            for item in list(ch.terminals):
                rname = str(item.get("name") or "").strip()
                if not rname or parse_remote_terminal_name(rname):
                    continue
                cname = make_remote_terminal_name(ch.node_id, rname)
                if cname not in merged:
                    merged[cname] = {
                        "name": cname,
                        "nodeId": ch.node_id,
                        "nodeName": ch.name,
                        "remoteName": rname,
                        "cwd": None,
                        "foregroundProcess": None,
                        "hasActiveChild": False,
                        "agentKind": None,
                        "hook": None,
                        "git": {"isRepo": False},
                    }
        return merged

    def register_reverse_channel(self, channel: HubNodeChannel) -> str | None:
        """Register a reverse tunnel channel; returns an error reason if node_id collides."""
        registry = get_remote_node_registry(self.settings)
        configured = registry.get_node(channel.node_id)
        if configured is not None and configured.get("enabled", True):
            return f"Node ID '{channel.node_id}' is already configured as a forward node"
        existing = self._channels.get(channel.node_id)
        if existing is not None and existing is not channel and not existing.closed:
            if (time.monotonic() - existing.last_seen) <= _TUNNEL_STALE_SECONDS:
                return f"Node ID '{channel.node_id}' is already connected"
            existing.close(code=1001, reason="Replaced by new connection")
        self._channels[channel.node_id] = channel
        self.log.info(
            "Remote node '%s' (%s) connected via Reverse WebSocket Tunnel",
            channel.node_id,
            channel.name,
        )
        return None

    def unregister_channel(self, channel: HubNodeChannel) -> None:
        channel.mark_closed()
        if self._channels.get(channel.node_id) is channel:
            self._channels.pop(channel.node_id, None)

    def ensure_forward_connections(self) -> None:
        registry = get_remote_node_registry(self.settings)
        desired = {
            n["id"]: n
            for n in registry.list_nodes()
            if n.get("enabled", True) and registry.get_node_flavor(n["id"]) != "vanilla"
        }
        # Stop removed/disabled forward connectors
        for nid in list(self._forward_tasks.keys()):
            if nid not in desired:
                task = self._forward_tasks.pop(nid)
                if not task.done():
                    task.cancel()
                ch = self._channels.get(nid)
                if ch and ch.transport == "ws-forward":
                    ch.close()
                    self._channels.pop(nid, None)
        # Start missing forward connectors
        for nid, node in desired.items():
            existing_ch = self._channels.get(nid)
            if existing_ch and existing_ch.transport == "ws-tunnel" and not existing_ch.closed:
                continue
            task = self._forward_tasks.get(nid)
            if task is None or task.done():
                self._forward_tasks[nid] = asyncio.create_task(
                    self._run_forward_ws(node)
                )

    async def _reconcile_loop(self) -> None:
        try:
            while not self._stopped:
                # Sweep dead/zombie reverse tunnels whose NAT dropped silently without FIN/RST.
                now = time.monotonic()
                for nid, ch in list(self._channels.items()):
                    if (
                        ch.transport == "ws-tunnel"
                        and not ch.closed
                        and (now - ch.last_seen) > _TUNNEL_STALE_SECONDS
                    ):
                        self.log.warning(
                            "Closing stale Reverse WS Tunnel '%s' (idle %.1fs)",
                            nid,
                            now - ch.last_seen,
                        )
                        ch.close(code=1001, reason="Heartbeat timeout")
                        self.unregister_channel(ch)

                self.ensure_forward_connections()
                # Refresh HTTP-only fallback nodes off the event loop so wrapped_list() stays 0 ms.
                registry = get_remote_node_registry(self.settings)
                skip_ids = self.connected_node_ids()
                has_http_only = any(
                    n.get("enabled", True) and n["id"] not in skip_ids
                    for n in registry.list_nodes()
                )
                if has_http_only:
                    try:
                        await asyncio.to_thread(
                            registry.list_remote_terminals_sync, False, skip_ids
                        )
                    except Exception:
                        pass
                await asyncio.sleep(5.0)
        except asyncio.CancelledError:
            pass

    async def _run_forward_ws(self, node: dict[str, Any]) -> None:
        nid = node["id"]
        backoff = 1.0
        while not self._stopped:
            registry = get_remote_node_registry(self.settings)
            latest = registry.get_node(nid)
            if latest is None or not latest.get("enabled", True):
                return
            existing = self._channels.get(nid)
            if existing is not None and existing.transport == "ws-tunnel" and not existing.closed:
                await asyncio.sleep(5.0)
                continue
            base = latest["url"].rstrip("/")
            ws_base = (
                "wss://" + base[len("https://") :]
                if base.startswith("https://")
                else "ws://" + base[len("http://") :]
            )
            headers: dict[str, str] = {}
            if latest.get("token"):
                headers["Authorization"] = f"token {latest['token']}"
            req = httpclient.HTTPRequest(
                f"{ws_base}{node_control_ws_path}",
                headers=headers,
                connect_timeout=4.0,
            )
            ws: WebSocketClientConnection | None = None
            channel: HubNodeChannel | None = None
            try:
                started = time.monotonic()
                ws = await websocket_connect(
                    req,
                    max_message_size=_WS_MAX_MESSAGE_BYTES,
                    ping_interval=30,
                    ping_timeout=25,
                )
                _set_ws_nodelay(ws)
                connect_ms = int((time.monotonic() - started) * 1000)
                backoff = 1.0
                active_ws = ws
                channel = HubNodeChannel(
                    node_id=nid,
                    name=latest["name"],
                    transport="ws-forward",
                    url=latest["url"],
                    send_text=lambda s, w=active_ws: w.write_message(s, binary=False),
                    send_binary=lambda b, w=active_ws: w.write_message(b, binary=True),
                    close_fn=lambda code, reason, w=active_ws: w.close(code=code, reason=reason),
                )
                channel.latency_ms = connect_ms
                cur = self._channels.get(nid)
                if cur is not None and cur.transport == "ws-tunnel" and not cur.closed:
                    active_ws.close(code=1000)
                    await asyncio.sleep(5.0)
                    continue
                if cur is not None and cur is not channel:
                    cur.close(code=1001, reason="Replaced")
                self._channels[nid] = channel
                while not self._stopped:
                    msg = await active_ws.read_message()
                    if msg is None:
                        break
                    if isinstance(msg, bytes):
                        channel.on_binary_message(msg)
                    else:
                        channel.on_text_message(msg)
            except asyncio.CancelledError:
                raise
            except Exception:
                pass
            finally:
                if channel is not None:
                    self.unregister_channel(channel)
                if ws is not None:
                    try:
                        ws.close()
                    except Exception:
                        pass
            if self._stopped:
                break
            await asyncio.sleep(backoff)
            backoff = min(backoff * 2.0, 20.0)


def get_node_ws_manager(settings: dict[str, Any]) -> NodeWsManager:
    mgr = settings.get("node_ws_manager")
    if isinstance(mgr, NodeWsManager):
        return mgr
    mgr = NodeWsManager(settings)
    settings["node_ws_manager"] = mgr
    return mgr


class NodeControlWebSocketHandler(WebSocketMixin, JupyterHandler, WebSocketHandler):
    """Node-side persistent Control WebSocket (`/lab/api/node-ws`) accepted from a Hub."""

    auth_resource = "terminals"

    def initialize(self) -> None:
        self._closed = False
        self._hb_task: asyncio.Task[None] | None = None
        self._pty_upstreams: dict[str, tuple[WebSocketClientConnection, asyncio.Task[None]]] = {}
        self._pty_pending: dict[str, list[bytes]] = {}
        self._pty_open_tasks: dict[str, asyncio.Task[None]] = {}
        self._rpc_tasks: dict[str, asyncio.Task[None]] = {}
        self._last_hb_payload: str = ""
        self._last_hb_sent_at: float = 0.0

    def get_compression_options(self) -> dict[str, Any] | None:
        return None

    async def get(self, *args: Any, **kwargs: Any) -> None:
        user = self.current_user
        if not user:
            raise web.HTTPError(403)
        if self.authorizer is None:
            warn_disabled_authorization()  # type: ignore[unreachable]
        elif not await ensure_async(
            self.authorizer.is_authorized(self, user, "execute", self.auth_resource)
        ):
            raise web.HTTPError(403)
        resp = super().get(*args, **kwargs)
        if resp is not None:
            await ensure_async(resp)  # type: ignore[arg-type]

    def open(self, *args: Any, **kwargs: Any) -> None:  # type: ignore[override]
        super().open(*args, **kwargs)
        _set_ws_nodelay(self)
        self._hb_task = asyncio.create_task(self._heartbeat_loop())

    async def _push_heartbeat(self, force: bool = False) -> None:
        if self._closed or self.ws_connection is None:
            return
        store = _get_store(self.settings)
        term_manager = self.settings.get("terminal_manager")
        terminals_dict: dict[str, Any] = getattr(term_manager, "terminals", {}) or {}
        snapshot = [
            (n, t)
            for n, t in list(terminals_dict.items())
            if not parse_remote_terminal_name(n)
        ]
        stats = await asyncio.to_thread(store.get_system_stats)
        telemetry = await asyncio.to_thread(
            _collect_terminals_snapshot, store, snapshot, True
        )
        term_models = [
            {
                "name": n,
                "last_activity": getattr(t, "last_activity", utcnow()).isoformat()
                if hasattr(getattr(t, "last_activity", None), "isoformat")
                else utcnow().isoformat(),
            }
            for n, t in snapshot
        ]
        if self._closed or self.ws_connection is None:
            return
        payload = json.dumps(
            {
                "type": "heartbeat",
                "terminals": term_models,
                "stats": stats,
                "telemetry": telemetry,
            }
        )
        now = time.monotonic()
        if not force and payload == self._last_hb_payload and (now - self._last_hb_sent_at) < 12.0:
            return
        try:
            self.write_message(payload, binary=False)
            self._last_hb_payload = payload
            self._last_hb_sent_at = now
        except WebSocketClosedError:
            self._closed = True

    async def _heartbeat_loop(self) -> None:
        try:
            while not self._closed:
                try:
                    await self._push_heartbeat()
                except WebSocketClosedError:
                    break
                except Exception:
                    pass
                await asyncio.sleep(4.0)
        except asyncio.CancelledError:
            pass

    def on_message(self, message: str | bytes) -> None:  # type: ignore[override]
        if self._closed:
            return
        if isinstance(message, bytes):
            decoded = decode_mux_frame(message)
            if decoded is not None:
                sid, payload = decoded
                entry = self._pty_upstreams.get(sid)
                if entry is not None:
                    try:
                        entry[0].write_message(payload, binary=True)
                    except Exception:
                        pass
                elif sid in self._pty_pending and len(self._pty_pending[sid]) < 128:
                    self._pty_pending[sid].append(payload)
            return
        try:
            msg = json.loads(message)
        except Exception:
            return
        if not isinstance(msg, dict):
            return
        mtype = msg.get("type")
        if mtype == "rpc_req":
            req_id = str(msg.get("reqId") or "")
            task = asyncio.create_task(self._dispatch_rpc(msg))
            if req_id:
                self._rpc_tasks[req_id] = task
        elif mtype == "rpc_cancel":
            req_id = str(msg.get("reqId") or "")
            rtask = self._rpc_tasks.pop(req_id, None)
            if rtask is not None and not rtask.done():
                rtask.cancel()
        elif mtype == "pty_open":
            sid = str(msg.get("streamId") or "")
            term_name = str(msg.get("terminal") or "")
            if sid and term_name:
                self._pty_pending[sid] = []
                self._pty_open_tasks[sid] = asyncio.create_task(
                    self._open_local_pty(sid, term_name)
                )
        elif mtype == "pty_close":
            sid = str(msg.get("streamId") or "")
            self._close_local_pty(sid)

    async def _dispatch_rpc(self, msg: dict[str, Any]) -> None:
        req_id = str(msg.get("reqId") or "")
        method = str(msg.get("method") or "")
        params = msg.get("params") if isinstance(msg.get("params"), dict) else {}

        def _send_chunk(stream: str, data: str) -> None:
            if self._closed or self.ws_connection is None:
                raise WebSocketClosedError()
            self.write_message(
                json.dumps(
                    {
                        "type": "rpc_chunk",
                        "reqId": req_id,
                        "stream": stream,
                        "data": data,
                    }
                ),
                binary=False,
            )

        succeeded = False
        try:
            result = await _handle_local_rpc(self.settings, method, params, _send_chunk)
            succeeded = True
            if not self._closed and self.ws_connection is not None:
                self.write_message(
                    json.dumps({"type": "rpc_res", "reqId": req_id, "ok": True, "result": result}),
                    binary=False,
                )
        except asyncio.CancelledError:
            raise
        except WebSocketClosedError:
            self._closed = True
        except Exception as err:
            if not self._closed and self.ws_connection is not None:
                try:
                    self.write_message(
                        json.dumps({"type": "rpc_res", "reqId": req_id, "ok": False, "error": str(err)}),
                        binary=False,
                    )
                except WebSocketClosedError:
                    self._closed = True
        finally:
            self._rpc_tasks.pop(req_id, None)

        if succeeded and method in ("create_terminal", "delete_terminal", "terminal_status"):
            try:
                await self._push_heartbeat(force=True)
            except Exception:
                pass

    async def _open_local_pty(self, sid: str, term_name: str) -> None:
        daemon = self.settings.get("rust_pty_daemon")
        if daemon is None or not daemon.is_running:
            self._pty_pending.pop(sid, None)
            self._pty_open_tasks.pop(sid, None)
            self._notify_pty_closed(sid)
            return
        try:
            ws = await websocket_connect(
                daemon.ws_request(term_name),
                max_message_size=_WS_MAX_MESSAGE_BYTES,
                ping_interval=30,
                ping_timeout=25,
            )
            _set_ws_nodelay(ws)
        except asyncio.CancelledError:
            self._pty_pending.pop(sid, None)
            self._pty_open_tasks.pop(sid, None)
            raise
        except Exception:
            self._pty_pending.pop(sid, None)
            self._pty_open_tasks.pop(sid, None)
            self._notify_pty_closed(sid)
            return

        self._pty_open_tasks.pop(sid, None)
        if self._closed or sid not in self._pty_pending:
            try:
                ws.close()
            except Exception:
                pass
            return

        for queued in self._pty_pending.pop(sid, []):
            try:
                ws.write_message(queued, binary=True)
            except Exception:
                break

        async def _pump() -> None:
            try:
                while not self._closed:
                    pkt = await ws.read_message()
                    if pkt is None:
                        break
                    if self._closed or self.ws_connection is None:
                        break
                    data = pkt if isinstance(pkt, bytes) else pkt.encode("utf-8")
                    await self.write_message(encode_mux_frame(sid, data), binary=True)
            except Exception:
                pass
            finally:
                self._pty_upstreams.pop(sid, None)
                try:
                    ws.close()
                except Exception:
                    pass
                self._notify_pty_closed(sid)

        task = asyncio.create_task(_pump())
        self._pty_upstreams[sid] = (ws, task)

    def _close_local_pty(self, sid: str) -> None:
        self._pty_pending.pop(sid, None)
        open_task = self._pty_open_tasks.pop(sid, None)
        if open_task is not None and not open_task.done():
            open_task.cancel()
        entry = self._pty_upstreams.pop(sid, None)
        if entry is not None:
            ws, task = entry
            if not task.done():
                task.cancel()
            try:
                ws.close()
            except Exception:
                pass

    def _notify_pty_closed(self, sid: str) -> None:
        if not self._closed and self.ws_connection is not None:
            try:
                self.write_message(json.dumps({"type": "pty_closed", "streamId": sid}), binary=False)
            except Exception:
                pass

    def on_close(self) -> None:
        self._closed = True
        if self._hb_task and not self._hb_task.done():
            self._hb_task.cancel()
        for task in list(self._rpc_tasks.values()):
            if not task.done():
                task.cancel()
        self._rpc_tasks.clear()
        for sid in list(self._pty_open_tasks.keys()) + list(self._pty_upstreams.keys()):
            self._close_local_pty(sid)
        self._pty_pending.clear()
        super().on_close()


class ReverseNodeTunnelHandler(WebSocketMixin, JupyterHandler, WebSocketHandler):
    """Hub-side Reverse Outbound WebSocket Tunnel (`/lab/api/node-tunnel`) for NAT nodes."""

    auth_resource = "terminals"

    def initialize(self) -> None:
        self._channel: HubNodeChannel | None = None
        self._closed = False

    def get_compression_options(self) -> dict[str, Any] | None:
        return None

    async def get(self, *args: Any, **kwargs: Any) -> None:
        user = self.current_user
        if not user:
            raise web.HTTPError(403)
        if self.authorizer is None:
            warn_disabled_authorization()  # type: ignore[unreachable]
        elif not await ensure_async(
            self.authorizer.is_authorized(self, user, "execute", self.auth_resource)
        ):
            raise web.HTTPError(403)
        resp = super().get(*args, **kwargs)
        if resp is not None:
            await ensure_async(resp)  # type: ignore[arg-type]

    def open(self, *args: Any, **kwargs: Any) -> None:  # type: ignore[override]
        super().open(*args, **kwargs)
        _set_ws_nodelay(self)
        raw_id = self.get_query_argument("id", "")
        nid = sanitize_node_id(raw_id) or f"node_{secrets.token_hex(3)}"
        name = (self.get_query_argument("name", "") or nid).strip()[:48]
        remote_ip = self.request.remote_ip or "tunnel"
        channel = HubNodeChannel(
            node_id=nid,
            name=name,
            transport="ws-tunnel",
            url=f"ws-tunnel://{remote_ip}",
            send_text=lambda s: self.write_message(s, binary=False),
            send_binary=lambda b: self.write_message(b, binary=True),
            close_fn=lambda code, reason: self.close(code=code, reason=reason),
        )
        conflict = get_node_ws_manager(self.settings).register_reverse_channel(channel)
        if conflict is not None:
            self.log.warning("Rejected Reverse WS Tunnel '%s': %s", nid, conflict)
            self.close(code=WS_CLOSE_NODE_ID_CONFLICT, reason=conflict[:120])
            return
        self._channel = channel

    def on_message(self, message: str | bytes) -> None:  # type: ignore[override]
        if self._closed or self._channel is None:
            return
        if isinstance(message, bytes):
            self._channel.on_binary_message(message)
        else:
            self._channel.on_text_message(message)

    def on_close(self) -> None:
        self._closed = True
        if self._channel is not None:
            get_node_ws_manager(self.settings).unregister_channel(self._channel)
            self._channel = None
        super().on_close()


class ExecStreamWebSocketHandler(WebSocketMixin, JupyterHandler, WebSocketHandler):
    """WebSocket streaming command execution (`/lab/api/exec-ws`) for `jlab run`."""

    auth_resource = "terminals"

    def initialize(self) -> None:
        self._closed = False
        self._exec_task: asyncio.Task[None] | None = None

    async def get(self, *args: Any, **kwargs: Any) -> None:
        user = self.current_user
        if not user:
            raise web.HTTPError(403)
        if self.authorizer is None:
            warn_disabled_authorization()  # type: ignore[unreachable]
        elif not await ensure_async(
            self.authorizer.is_authorized(self, user, "execute", self.auth_resource)
        ):
            raise web.HTTPError(403)
        resp = super().get(*args, **kwargs)
        if resp is not None:
            await ensure_async(resp)  # type: ignore[arg-type]

    def open(self, *args: Any, **kwargs: Any) -> None:  # type: ignore[override]
        super().open(*args, **kwargs)
        _set_ws_nodelay(self)

    def on_message(self, message: str | bytes) -> None:  # type: ignore[override]
        if self._closed or self._exec_task is not None:
            return
        try:
            raw = message.decode("utf-8") if isinstance(message, bytes) else message
            req = json.loads(raw)
        except Exception:
            return
        if isinstance(req, dict):
            self._exec_task = asyncio.create_task(self._run_exec(req))

    async def _run_exec(self, req: dict[str, Any]) -> None:
        def _send_chunk(stream: str, data: str) -> None:
            if self._closed or self.ws_connection is None:
                raise WebSocketClosedError()
            self.write_message(
                json.dumps({"type": "chunk", "stream": stream, "data": data}),
                binary=False,
            )

        try:
            command = str(req.get("command") or "").strip()
            node_id = str(req.get("node") or "local").strip() or "local"
            cwd = str(req.get("cwd") or "").strip() or None
            timeout = max(1.0, min(300.0, float(req.get("timeout", 60.0))))
            if not command:
                raise ValueError("command is required")

            if node_id == "local":
                res = await stream_local_command(command, cwd, timeout, _send_chunk)
                res["node"] = "local"
                res["transport"] = "ws-local"
            else:
                ws_mgr = get_node_ws_manager(self.settings)
                channel = ws_mgr.get_channel(node_id)
                if channel is not None:
                    res = await channel.rpc(
                        "exec",
                        {"command": command, "cwd": cwd, "timeout": timeout},
                        timeout=timeout + 5.0,
                        on_chunk=_send_chunk,
                    )
                    res["node"] = node_id
                    res["transport"] = channel.transport
                else:
                    # Fallback to HTTP POST /lab/api/exec if Control WS is not active
                    registry = get_remote_node_registry(self.settings)
                    node = registry.get_node(node_id)
                    if node is None:
                        raise FileNotFoundError(f"Remote node not found: {node_id}")
                    res = await asyncio.to_thread(
                        registry.request_json,
                        node,
                        "POST",
                        "/lab/api/exec",
                        {"command": command, "cwd": cwd, "timeout": timeout},
                        timeout + 5.0,
                    )
                    if isinstance(res, dict):
                        if res.get("stdout"):
                            _send_chunk("stdout", str(res["stdout"]))
                        if res.get("stderr"):
                            _send_chunk("stderr", str(res["stderr"]))
                        res["node"] = node_id
                        res["transport"] = "http-fallback"

            if not self._closed and self.ws_connection is not None:
                self.write_message(json.dumps({"type": "done", "result": res}), binary=False)
                self.close(code=1000)
        except asyncio.CancelledError:
            raise
        except WebSocketClosedError:
            self._closed = True
        except Exception as err:
            if not self._closed and self.ws_connection is not None:
                try:
                    self.write_message(
                        json.dumps({"type": "error", "error": str(err)}), binary=False
                    )
                    self.close(code=1011)
                except WebSocketClosedError:
                    self._closed = True

    def on_close(self) -> None:
        self._closed = True
        if self._exec_task is not None and not self._exec_task.done():
            self._exec_task.cancel()
        super().on_close()
