"""Lightweight `jlab` CLI for Agent terminals running inside OrbitTerm / JupyterLab.

Enables CLI agents (`agy`, Claude Code, Codex, Gemini CLI) and users to:
- `jlab nodes` — list, add, remove, or Ray-discover remote OrbitTerm machines
- `jlab agent --hub <url> --token <tok> --id <id>` — reverse outbound WS tunnel for NAT/firewall machines
- `jlab run --node <id> "<cmd>"` — stream commands live over WebSocket (HTTP fallback, no SSH)
- `jlab terms` / `jlab new --node <id>` — list or spawn local & remote terminals
- `jlab send --term <name> [--node <id>] "<cmd>"` — inject commands into a live terminal pane
- `jlab read --term <name> [--node <id>]` — read recent plain-text output from any terminal
- `jlab open <file>` — pop open Markdown, HTML, images, PDFs, or notebooks in a side split pane
- `jlab diff [dir]` — open the interactive Visual Git Diff panel right beside the terminal
- `jlab status <running|waiting|done|error|idle> [summary...]` — push semantic Agent state
- `jlab notify <message...>` — flag this terminal as waiting for human attention
- `jlab kernels` / `jlab exec --kernel <id> "<code>"` — inspect & run in persistent kernels
"""

from __future__ import annotations

import argparse
import asyncio
import datetime
import json
import os
import socket
import sys
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any


def _discover_server() -> tuple[str, str]:
    env_url = os.environ.get("JLAB_SERVER_URL", "").strip().rstrip("/")
    env_token = os.environ.get("JLAB_TOKEN", "").strip()
    if env_url:
        return env_url, env_token

    try:
        from jupyter_server.serverapp import list_running_servers

        servers = list(list_running_servers())
        if servers:
            srv = servers[-1]
            url = str(srv.get("url", "")).rstrip("/")
            token = str(srv.get("token", ""))
            if url:
                return url, token
    except Exception:
        pass

    raise RuntimeError(
        "Could not locate a running JupyterLab server. "
        "Run inside a JupyterLab terminal or set JLAB_SERVER_URL and JLAB_TOKEN."
    )


def _api_request(
    method: str,
    api_path: str,
    payload: dict[str, Any] | None = None,
    timeout: float = 15.0,
) -> Any:
    base_url, token = _discover_server()
    url = f"{base_url}{api_path}"
    headers = {"Accept": "application/json"}
    if token:
        headers["Authorization"] = f"token {token}"
    data: bytes | None = None
    if payload is not None:
        headers["Content-Type"] = "application/json"
        data = json.dumps(payload).encode("utf-8")

    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw = resp.read().decode("utf-8")
            return json.loads(raw) if raw else {}
    except urllib.error.HTTPError as err:
        detail = err.read().decode("utf-8", errors="replace")
        raise RuntimeError(f"HTTP {err.code}: {detail}") from err


def _cmd_open(args: argparse.Namespace) -> int:
    target = str(Path(args.path).expanduser().resolve())
    res = _api_request(
        "POST",
        "/lab/api/ui-action",
        {
            "type": "open",
            "path": target,
            "mode": args.mode,
            "terminal": os.environ.get("JLAB_TERMINAL_NAME"),
        },
    )
    print(f"Opened in JupyterLab ({args.mode}): {res.get('path', target)}")
    return 0


def _cmd_diff(args: argparse.Namespace) -> int:
    cwd = str(Path(args.dir or os.getcwd()).expanduser().resolve())
    _api_request(
        "POST",
        "/lab/api/ui-action",
        {
            "type": "diff",
            "cwd": cwd,
            "mode": args.mode,
            "terminal": os.environ.get("JLAB_TERMINAL_NAME"),
        },
    )
    print(f"Opened Visual Git Diff for {cwd}")
    return 0


def _cmd_status(args: argparse.Namespace) -> int:
    term = args.terminal or os.environ.get("JLAB_TERMINAL_NAME")
    if not term:
        print("Error: --terminal is required outside a JupyterLab terminal.", file=sys.stderr)
        return 1
    summary = " ".join(args.summary).strip() if args.summary else ""
    res = _api_request(
        "POST",
        "/lab/api/terminal-status",
        {"terminal": term, "state": args.state, "summary": summary, "source": "hook"},
    )
    print(f"Terminal #{term}: {res.get('state')} {res.get('summary', '')}".strip())
    return 0


def _cmd_notify(args: argparse.Namespace) -> int:
    term = args.terminal or os.environ.get("JLAB_TERMINAL_NAME")
    message = " ".join(args.message).strip() or "Needs attention"
    if term:
        _api_request(
            "POST",
            "/lab/api/terminal-status",
            {"terminal": term, "state": "needs_attention", "summary": message, "source": "hook"},
        )
    _api_request(
        "POST",
        "/lab/api/ui-action",
        {"type": "notify", "terminal": term, "message": message},
    )
    print(f"Notification sent: {message}")
    return 0


def _cmd_kernels(_args: argparse.Namespace) -> int:
    from jupyter_core.paths import jupyter_runtime_dir

    runtime = Path(jupyter_runtime_dir())
    kernels: list[dict[str, Any]] = []
    try:
        res = _api_request("GET", "/api/kernels")
        if isinstance(res, list):
            kernels = res
    except Exception:
        pass

    if not kernels:
        for cf in sorted(runtime.glob("kernel-*.json")):
            kid = cf.stem.removeprefix("kernel-")
            kernels.append({"id": kid, "name": "unknown", "execution_state": "unknown"})

    if not kernels:
        print("No active Jupyter kernels found.")
        return 0

    for k in kernels:
        kid = k.get("id", "")
        cf = runtime / f"kernel-{kid}.json"
        print(
            f"{kid[:12]}  name={k.get('name', '?')}  state={k.get('execution_state', '?')}  "
            f"connection={cf}"
        )
    return 0


def _cmd_exec(args: argparse.Namespace) -> int:
    from jupyter_client import BlockingKernelClient
    from jupyter_core.paths import jupyter_runtime_dir

    runtime = Path(jupyter_runtime_dir())
    matches = sorted(runtime.glob(f"kernel-{args.kernel}*.json"))
    if not matches:
        print(f"No kernel connection file matching '{args.kernel}' in {runtime}", file=sys.stderr)
        return 1
    conn_file = matches[0]
    code = args.code
    if args.file:
        code = Path(args.file).read_text(encoding="utf-8")

    kc = BlockingKernelClient()
    kc.load_connection_file(str(conn_file))
    kc.start_channels()
    try:
        kc.wait_for_ready(timeout=10)
        msg_id = kc.execute(code)
        exit_code = 0
        while True:
            msg = kc.get_iopub_msg(timeout=args.timeout)
            if msg.get("parent_header", {}).get("msg_id") != msg_id:
                continue
            mtype = msg.get("msg_type")
            content = msg.get("content", {})
            if mtype == "stream":
                stream = sys.stderr if content.get("name") == "stderr" else sys.stdout
                stream.write(content.get("text", ""))
                stream.flush()
            elif mtype in {"execute_result", "display_data"}:
                text = content.get("data", {}).get("text/plain")
                if text:
                    print(text)
            elif mtype == "error":
                exit_code = 1
                tb = "\n".join(content.get("traceback", []))
                print(tb or f"{content.get('ename')}: {content.get('evalue')}", file=sys.stderr)
            elif mtype == "status" and content.get("execution_state") == "idle":
                break
        return exit_code
    finally:
        kc.stop_channels()


def _resolve_target_term_name(term: str, node: str | None) -> str:
    if node and node != "local" and not term.startswith("n__"):
        return f"n__{node}__{term}"
    return term


def _cmd_nodes(args: argparse.Namespace) -> int:
    if args.discover_ray:
        res = _api_request(
            "POST",
            "/lab/api/nodes/discover-ray",
            {"dashboardUrl": args.discover_ray, "defaultPort": args.ray_port},
        )
        if not res.get("ok"):
            print(f"Ray discovery failed: {res.get('error')}", file=sys.stderr)
            return 1
        found = res.get("nodes") or []
        if not found:
            print("No alive Ray nodes found.")
            return 0
        for item in found:
            head = " [HEAD]" if item.get("isHead") else ""
            gpus = f" · {item['gpuCount']} GPU(s)" if item.get("gpuCount") else ""
            print(f"{item['id']:<16} {item['suggestedUrl']:<28} {item['name']}{head}{gpus}")
        return 0

    if args.add:
        node_id, url = args.add
        res = _api_request(
            "POST",
            "/lab/api/nodes",
            {
                "id": node_id,
                "name": args.name or node_id,
                "url": url,
                "token": args.token or "",
                "enabled": True,
            },
        )
        node = res.get("node") or {}
        st = f"online ({node.get('latencyMs', 0)}ms)" if node.get("online") else f"offline ({node.get('error')})"
        print(f"Saved node '{node.get('id', node_id)}' -> {node.get('url', url)} [{st}]")
        return 0

    if args.remove:
        _api_request("DELETE", f"/lab/api/nodes/{urllib.parse.quote(args.remove, safe='')}")
        print(f"Removed node '{args.remove}'")
        return 0

    res = _api_request("GET", "/lab/api/nodes")
    nodes = res.get("nodes") or []
    if not nodes:
        print("No remote machines configured. Use `jlab nodes --add <id> <http://host:port> --token <tok>`.")
        return 0
    for n in nodes:
        transport = str(n.get("transport") or ("http" if n.get("online") else "offline")).upper()
        state = (
            f"{transport} {n.get('latencyMs', 0)}ms"
            if n.get("online")
            else f"OFFLINE ({n.get('error') or 'unreachable'})"
        )
        stats = n.get("stats") or {}
        hw_parts: list[str] = []
        if stats.get("cpuPercent") is not None:
            hw_parts.append(f"CPU {round(stats['cpuPercent'])}%")
        if stats.get("memUsedGb") is not None and stats.get("memTotalGb") is not None:
            hw_parts.append(f"RAM {stats['memUsedGb']:.1f}/{stats['memTotalGb']:.0f}G")
        gpu = stats.get("gpu")
        if isinstance(gpu, dict):
            hw_parts.append(f"GPU {gpu.get('vramUsedGb', 0):.1f}/{gpu.get('vramTotalGb', 0):.0f}G")
        hw = f" | {' · '.join(hw_parts)}" if hw_parts else ""
        print(
            f"{n['id']:<14} {n['name']:<18} {n['url']:<28} {state:<22} terms={n.get('terminalCount', 0)}{hw}"
        )
    return 0


def _to_ws_url(base_url: str, path: str) -> str:
    clean = base_url.rstrip("/")
    if clean.startswith("https://"):
        ws_base = "wss://" + clean[len("https://") :]
    elif clean.startswith("http://"):
        ws_base = "ws://" + clean[len("http://") :]
    elif clean.startswith(("ws://", "wss://")):
        ws_base = clean
    else:
        ws_base = f"ws://{clean}"
    return f"{ws_base}{path}"


class _WsConnectFailed(Exception):
    """Raised only when WebSocket handshake fails BEFORE the command is sent."""


async def _run_via_ws(
    base_url: str,
    token: str,
    node: str,
    command: str,
    cwd: str | None,
    timeout: float,
) -> int:
    from tornado import httpclient
    from tornado.websocket import websocket_connect

    headers: dict[str, str] = {}
    if token:
        headers["Authorization"] = f"token {token}"
    req = httpclient.HTTPRequest(
        _to_ws_url(base_url, "/lab/api/exec-ws"),
        headers=headers,
        connect_timeout=5.0,
    )
    try:
        ws = await websocket_connect(req, max_message_size=16 * 1024 * 1024)
    except Exception as err:
        raise _WsConnectFailed(str(err)) from err
    try:
        stream = getattr(ws, "stream", None)
        if stream is not None and hasattr(stream, "set_nodelay"):
            stream.set_nodelay(True)
    except Exception:
        pass
    streamed_any_out = False
    streamed_any_err = False
    last_out_nl = True
    last_err_nl = True
    try:
        ws.write_message(
            json.dumps(
                {
                    "node": node,
                    "command": command,
                    "cwd": cwd,
                    "timeout": timeout,
                }
            ),
            binary=False,
        )
        while True:
            raw = await ws.read_message()
            if raw is None:
                print("Error: WebSocket closed before command completed.", file=sys.stderr)
                return 1
            msg = json.loads(raw.decode("utf-8") if isinstance(raw, bytes) else raw)
            mtype = msg.get("type")
            if mtype == "chunk":
                data = str(msg.get("data") or "")
                if not data:
                    continue
                if msg.get("stream") == "stderr":
                    sys.stderr.write(data)
                    sys.stderr.flush()
                    streamed_any_err = True
                    last_err_nl = data.endswith("\n")
                else:
                    sys.stdout.write(data)
                    sys.stdout.flush()
                    streamed_any_out = True
                    last_out_nl = data.endswith("\n")
            elif mtype == "done":
                res = msg.get("result") or {}
                if not streamed_any_out and res.get("stdout"):
                    out_s = str(res["stdout"])
                    sys.stdout.write(out_s)
                    last_out_nl = out_s.endswith("\n")
                    streamed_any_out = True
                if not streamed_any_err and res.get("stderr"):
                    err_s = str(res["stderr"])
                    sys.stderr.write(err_s)
                    last_err_nl = err_s.endswith("\n")
                    streamed_any_err = True
                if streamed_any_out and not last_out_nl:
                    sys.stdout.write("\n")
                    sys.stdout.flush()
                if streamed_any_err and not last_err_nl:
                    sys.stderr.write("\n")
                    sys.stderr.flush()
                if res.get("timedOut"):
                    print(f"[Timed out after {timeout}s]", file=sys.stderr)
                    return 124
                return int(res.get("returncode", 0 if res.get("ok") else 1))
            elif mtype == "error":
                print(f"Error: {msg.get('error', 'Remote execution failed')}", file=sys.stderr)
                return 1
    finally:
        ws.close()


def _cmd_run(args: argparse.Namespace) -> int:
    command = " ".join(args.cmd).strip()
    if not command:
        print("Error: command is required.", file=sys.stderr)
        return 1
    node = args.node or "local"

    if not getattr(args, "http", False):
        try:
            base_url, token = _discover_server()
            return asyncio.run(
                _run_via_ws(base_url, token, node, command, args.cwd, float(args.timeout))
            )
        except _WsConnectFailed:
            # Only fall back to HTTP if WS handshake failed before the command was dispatched.
            pass
        except KeyboardInterrupt:
            return 130

    res = _api_request(
        "POST",
        "/lab/api/exec",
        {
            "node": node,
            "command": command,
            "cwd": args.cwd,
            "timeout": args.timeout,
        },
        timeout=args.timeout + 10.0,
    )
    stdout = res.get("stdout") or ""
    stderr = res.get("stderr") or ""
    if stdout:
        sys.stdout.write(stdout)
        if not stdout.endswith("\n"):
            sys.stdout.write("\n")
    if stderr:
        sys.stderr.write(stderr)
        if not stderr.endswith("\n"):
            sys.stderr.write("\n")
    if res.get("error") and not stderr:
        print(f"Error: {res['error']}", file=sys.stderr)
    if res.get("timedOut"):
        print(f"[Timed out after {args.timeout}s]", file=sys.stderr)
        return 124
    return int(res.get("returncode", 0 if res.get("ok") else 1))


async def _run_reverse_agent(
    hub_url: str,
    token: str,
    node_id: str,
    display_name: str,
    ephemeral: bool,
) -> int:
    """Connect outbound WebSocket tunnel to Hub and serve local Rust PTY + streaming exec."""
    from tornado import httpclient
    from tornado.websocket import (
        WebSocketClientConnection,
        WebSocketClosedError,
        websocket_connect,
    )

    from .handlers.agent_workspace_handler import (
        AgentWorkspaceStore,
        _collect_terminals_snapshot,
    )
    from .handlers.node_ws_tunnel import (
        WS_CLOSE_DISCONNECTED_BY_HUB,
        WS_CLOSE_NODE_ID_CONFLICT,
        _set_ws_nodelay,
        decode_mux_frame,
        encode_mux_frame,
        stream_local_command,
    )
    from .handlers.rust_pty_bridge import RustPtyDaemon, RustPtyHandle, _find_rust_pty_binary

    binary = _find_rust_pty_binary()
    daemon: RustPtyDaemon | None = None
    if binary is not None:
        state_file = (
            Path.home() / ".jupyter" / f"orbitterm-agent-{node_id}.json"
            if not ephemeral
            else None
        )
        daemon = RustPtyDaemon(binary, persistent=not ephemeral, state_file=state_file)
        if daemon.start():
            print(
                f"[jlab agent] Rust PTY daemon active (pid={daemon.pid}, port={daemon.port})",
                flush=True,
            )
        else:
            daemon = None
            print("[jlab agent] Warning: Rust PTY failed to start; exec-only mode", flush=True)
    else:
        print("[jlab agent] Warning: jupyterlab-pty-rs not found; exec-only mode", flush=True)

    store = AgentWorkspaceStore()
    shell = os.environ.get("SHELL") or ("/bin/zsh" if os.path.exists("/bin/zsh") else "/bin/bash")
    query = urllib.parse.urlencode({"id": node_id, "name": display_name})
    ws_url = _to_ws_url(hub_url, f"/lab/api/node-tunnel?{query}")
    headers: dict[str, str] = {}
    if token:
        headers["Authorization"] = f"token {token}"

    def _iso_now() -> str:
        return datetime.datetime.now(datetime.timezone.utc).isoformat()

    def _next_term_id() -> str:
        if daemon is None or not daemon.is_running:
            return "1"
        existing = {str(s.get("id") or "") for s in daemon.list_sessions()}
        idx = 1
        while str(idx) in existing:
            idx += 1
        return str(idx)

    create_lock = asyncio.Lock()

    async def _handle_agent_rpc(
        ws: WebSocketClientConnection,
        msg: dict[str, Any],
        push_hb: Any,
        rpc_tasks: dict[str, asyncio.Task[None]],
    ) -> None:
        req_id = str(msg.get("reqId") or "")
        method = str(msg.get("method") or "")
        params = msg.get("params") if isinstance(msg.get("params"), dict) else {}

        def _send_chunk(stream: str, data: str) -> None:
            ws.write_message(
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
            result: dict[str, Any]
            if method == "exec":
                cmd = str(params.get("command") or "").strip()
                if not cmd:
                    raise ValueError("command is required")
                cwd = str(params.get("cwd") or "").strip() or None
                timeout = max(1.0, min(300.0, float(params.get("timeout", 60.0))))
                result = await stream_local_command(cmd, cwd, timeout, _send_chunk)
            elif method == "list_terminals":
                if daemon is None or not daemon.is_running:
                    result = {"terminals": []}
                else:
                    sessions = await asyncio.to_thread(daemon.list_sessions)
                    result = {
                        "terminals": [
                            {"name": str(s.get("id")), "last_activity": _iso_now()}
                            for s in sessions
                            if s.get("id") and s.get("alive", True)
                        ]
                    }
            elif method == "create_terminal":
                async with create_lock:
                    if daemon is None:
                        raise RuntimeError("Rust PTY daemon unavailable on agent")
                    if not daemon.is_running:
                        started = await asyncio.to_thread(daemon.start)
                        if not started:
                            raise RuntimeError("Rust PTY daemon unavailable on agent")
                    sid = str(params.get("name") or "").strip() or await asyncio.to_thread(
                        _next_term_id
                    )
                    cwd = str(params.get("cwd") or "").strip() or os.getcwd()
                    env = {
                        "PROMPT_EOL_MARK": "",
                        "JLAB_TERMINAL_NAME": sid,
                    }
                    await asyncio.to_thread(
                        daemon.create_session,
                        sid,
                        cwd,
                        shell,
                        env,
                        24,
                        80,
                    )
                    result = {"terminal": {"name": sid, "last_activity": _iso_now()}}
            elif method == "delete_terminal":
                name = str(params.get("name") or "")
                if daemon is not None and daemon.is_running and name:
                    await asyncio.to_thread(daemon.delete_session, name)
                result = {"ok": True}
            elif method == "terminal_send":
                name = str(params.get("name") or "")
                text = str(params.get("text") or "")
                enter = bool(params.get("enter", True))
                payload = f"{text}\r" if (enter and not text.endswith(("\r", "\n"))) else text
                if daemon is None or not daemon.is_running:
                    raise RuntimeError("Rust PTY daemon unavailable on agent")
                pty_ws = await websocket_connect(daemon.ws_request(name))
                try:
                    _set_ws_nodelay(pty_ws)
                    await pty_ws.write_message(b"\x00" + payload.encode("utf-8"), binary=True)
                finally:
                    pty_ws.close()
                result = {"ok": True, "terminal": name}
            elif method == "terminal_history":
                name = str(params.get("name") or "")
                plain = bool(params.get("plain", True))
                max_chars = min(int(params.get("maxChars", 65536)), 1024 * 1024)
                if daemon is None or not daemon.is_running:
                    raise RuntimeError("Rust PTY daemon unavailable on agent")
                raw = await asyncio.to_thread(
                    daemon.get_history, name, max_chars, plain
                )
                result = {"name": name, "content": raw, "plain": plain}
            elif method == "terminal_status":
                name = str(params.get("name") or "").strip()
                state = str(params.get("state") or "").strip()
                if not name or not state:
                    raise ValueError("name and state are required")
                summary = params.get("summary")
                source = str(params.get("source") or "hub")
                entry = store.set_status(
                    name,
                    state,
                    summary=str(summary) if summary is not None else None,
                    source=source,
                )
                result = {"ok": True, "entry": entry}
            else:
                raise ValueError(f"Unknown RPC method: {method}")

            succeeded = True
            ws.write_message(
                json.dumps({"type": "rpc_res", "reqId": req_id, "ok": True, "result": result}),
                binary=False,
            )
        except asyncio.CancelledError:
            raise
        except WebSocketClosedError:
            pass
        except Exception as err:
            try:
                ws.write_message(
                    json.dumps(
                        {"type": "rpc_res", "reqId": req_id, "ok": False, "error": str(err)}
                    ),
                    binary=False,
                )
            except Exception:
                pass
        finally:
            rpc_tasks.pop(req_id, None)

        if succeeded and method in ("create_terminal", "delete_terminal", "terminal_status"):
            try:
                await push_hb(force=True)
            except Exception:
                pass

    backoff = 1.0
    try:
        while True:
            pty_upstreams: dict[str, tuple[WebSocketClientConnection, asyncio.Task[None]]] = {}
            pty_pending: dict[str, list[bytes]] = {}
            pty_open_tasks: dict[str, asyncio.Task[None]] = {}
            rpc_tasks: dict[str, asyncio.Task[None]] = {}
            ws: WebSocketClientConnection | None = None
            hb_task: asyncio.Task[None] | None = None
            last_hb_payload = ""
            last_hb_sent_at = 0.0
            stop_code: int | None = None
            stop_reason = ""
            try:
                req = httpclient.HTTPRequest(ws_url, headers=headers, connect_timeout=8.0)
                ws = await websocket_connect(
                    req,
                    max_message_size=16 * 1024 * 1024,
                    ping_interval=30,
                    ping_timeout=25,
                )
                _set_ws_nodelay(ws)
                backoff = 1.0
                print(
                    f"[jlab agent] Connected outbound WS tunnel '{node_id}' ({display_name}) -> {hub_url}",
                    flush=True,
                )
                active_ws = ws

                async def _push_heartbeat(force: bool = False) -> None:
                    nonlocal last_hb_payload, last_hb_sent_at
                    stats = await asyncio.to_thread(store.get_system_stats)
                    terms: list[dict[str, Any]] = []
                    telemetry: dict[str, dict[str, Any]] = {}
                    if daemon is not None and daemon.is_running:
                        sessions = await asyncio.to_thread(daemon.list_sessions)
                        now_iso = _iso_now()
                        snapshot: list[tuple[str, Any]] = []
                        dead_sids: list[str] = []
                        for s in sessions:
                            sid = str(s.get("id") or "")
                            if not sid:
                                continue
                            if not s.get("alive", True):
                                dead_sids.append(sid)
                                continue
                            terms.append({"name": sid, "last_activity": now_iso})
                            pid = s.get("pid")
                            snapshot.append(
                                (sid, RustPtyHandle(sid, pid if isinstance(pid, int) else None))
                            )
                        for dead_sid in dead_sids:
                            try:
                                await asyncio.to_thread(daemon.delete_session, dead_sid)
                            except Exception:
                                pass
                        if snapshot:
                            telemetry = await asyncio.to_thread(
                                _collect_terminals_snapshot, store, snapshot, True
                            )
                    payload = json.dumps(
                        {
                            "type": "heartbeat",
                            "terminals": terms,
                            "stats": stats,
                            "telemetry": telemetry,
                        }
                    )
                    now_mono = asyncio.get_running_loop().time()
                    if (
                        not force
                        and payload == last_hb_payload
                        and (now_mono - last_hb_sent_at) < 12.0
                    ):
                        return
                    active_ws.write_message(payload, binary=False)
                    last_hb_payload = payload
                    last_hb_sent_at = now_mono

                async def _hb_loop() -> None:
                    try:
                        while True:
                            try:
                                await _push_heartbeat()
                            except WebSocketClosedError:
                                break
                            except Exception:
                                pass
                            await asyncio.sleep(4.0)
                    except asyncio.CancelledError:
                        pass

                def _notify_closed(sid: str) -> None:
                    try:
                        active_ws.write_message(
                            json.dumps({"type": "pty_closed", "streamId": sid}),
                            binary=False,
                        )
                    except Exception:
                        pass

                async def _open_pty(sid: str, term_name: str) -> None:
                    if daemon is None or not daemon.is_running:
                        pty_pending.pop(sid, None)
                        pty_open_tasks.pop(sid, None)
                        _notify_closed(sid)
                        return
                    try:
                        pws = await websocket_connect(
                            daemon.ws_request(term_name),
                            max_message_size=16 * 1024 * 1024,
                            ping_interval=30,
                            ping_timeout=25,
                        )
                        _set_ws_nodelay(pws)
                    except asyncio.CancelledError:
                        pty_pending.pop(sid, None)
                        pty_open_tasks.pop(sid, None)
                        raise
                    except Exception:
                        pty_pending.pop(sid, None)
                        pty_open_tasks.pop(sid, None)
                        _notify_closed(sid)
                        return

                    pty_open_tasks.pop(sid, None)
                    if sid not in pty_pending:
                        try:
                            pws.close()
                        except Exception:
                            pass
                        return

                    for queued in pty_pending.pop(sid, []):
                        try:
                            pws.write_message(queued, binary=True)
                        except Exception:
                            break

                    async def _pump() -> None:
                        try:
                            while True:
                                pkt = await pws.read_message()
                                if pkt is None:
                                    break
                                data = pkt if isinstance(pkt, bytes) else pkt.encode("utf-8")
                                await active_ws.write_message(
                                    encode_mux_frame(sid, data), binary=True
                                )
                        except Exception:
                            pass
                        finally:
                            pty_upstreams.pop(sid, None)
                            try:
                                pws.close()
                            except Exception:
                                pass
                            _notify_closed(sid)

                    pty_upstreams[sid] = (pws, asyncio.create_task(_pump()))

                hb_task = asyncio.create_task(_hb_loop())

                while True:
                    raw = await active_ws.read_message()
                    if raw is None:
                        stop_code = getattr(active_ws, "close_code", None)
                        stop_reason = str(getattr(active_ws, "close_reason", "") or "")
                        break
                    if isinstance(raw, bytes):
                        decoded = decode_mux_frame(raw)
                        if decoded is not None:
                            sid, payload = decoded
                            entry = pty_upstreams.get(sid)
                            if entry is not None:
                                try:
                                    entry[0].write_message(payload, binary=True)
                                except Exception:
                                    pass
                            elif sid in pty_pending and len(pty_pending[sid]) < 128:
                                pty_pending[sid].append(payload)
                        continue
                    try:
                        msg = json.loads(raw)
                    except Exception:
                        continue
                    if not isinstance(msg, dict):
                        continue
                    mtype = msg.get("type")
                    if mtype == "rpc_req":
                        req_id = str(msg.get("reqId") or "")
                        rtask = asyncio.create_task(
                            _handle_agent_rpc(active_ws, msg, _push_heartbeat, rpc_tasks)
                        )
                        if req_id:
                            rpc_tasks[req_id] = rtask
                    elif mtype == "rpc_cancel":
                        req_id = str(msg.get("reqId") or "")
                        rtask = rpc_tasks.pop(req_id, None)
                        if rtask is not None and not rtask.done():
                            rtask.cancel()
                    elif mtype == "pty_open":
                        sid = str(msg.get("streamId") or "")
                        tname = str(msg.get("terminal") or "")
                        if sid and tname:
                            pty_pending[sid] = []
                            pty_open_tasks[sid] = asyncio.create_task(_open_pty(sid, tname))
                    elif mtype == "pty_close":
                        sid = str(msg.get("streamId") or "")
                        pty_pending.pop(sid, None)
                        otask = pty_open_tasks.pop(sid, None)
                        if otask is not None and not otask.done():
                            otask.cancel()
                        entry = pty_upstreams.pop(sid, None)
                        if entry is not None:
                            if not entry[1].done():
                                entry[1].cancel()
                            try:
                                entry[0].close()
                            except Exception:
                                pass
            except asyncio.CancelledError:
                raise
            except Exception as err:
                print(
                    f"[jlab agent] Tunnel disconnected ({err}); reconnecting in {backoff:.0f}s...",
                    file=sys.stderr,
                    flush=True,
                )
            finally:
                if hb_task is not None and not hb_task.done():
                    hb_task.cancel()
                for rtask in list(rpc_tasks.values()):
                    if not rtask.done():
                        rtask.cancel()
                rpc_tasks.clear()
                for otask in list(pty_open_tasks.values()):
                    if not otask.done():
                        otask.cancel()
                pty_open_tasks.clear()
                for sid, (pws, ptask) in list(pty_upstreams.items()):
                    if not ptask.done():
                        ptask.cancel()
                    try:
                        pws.close()
                    except Exception:
                        pass
                pty_upstreams.clear()
                pty_pending.clear()
                if ws is not None:
                    try:
                        ws.close()
                    except Exception:
                        pass

            if stop_code == WS_CLOSE_NODE_ID_CONFLICT:
                print(
                    f"[jlab agent] Rejected by Hub (4009): {stop_reason or 'node ID already in use'}. "
                    "Pass a unique --id to connect.",
                    file=sys.stderr,
                    flush=True,
                )
                return 2
            if stop_code == WS_CLOSE_DISCONNECTED_BY_HUB:
                print(
                    f"[jlab agent] Disconnected by Hub (4008): {stop_reason or 'disconnected'}.",
                    flush=True,
                )
                return 0
            await asyncio.sleep(backoff)
            backoff = min(backoff * 2.0, 20.0)
    finally:
        if daemon is not None and ephemeral:
            daemon.stop()


def _cmd_agent(args: argparse.Namespace) -> int:
    node_id = (args.id or socket.gethostname().split(".")[0] or "node").strip()
    display_name = (args.name or node_id).strip()
    try:
        return asyncio.run(
            _run_reverse_agent(
                hub_url=args.hub,
                token=args.token or "",
                node_id=node_id,
                display_name=display_name,
                ephemeral=bool(args.ephemeral),
            )
        )
    except KeyboardInterrupt:
        print("\n[jlab agent] Stopped.", flush=True)
        return 0


def _cmd_terms(args: argparse.Namespace) -> int:
    models = _api_request("GET", "/api/terminals")
    if not isinstance(models, list) or not models:
        print("No running terminals.")
        return 0
    for m in models:
        name = str(m.get("name") or "")
        if args.node:
            if args.node == "local" and name.startswith("n__"):
                continue
            if args.node != "local" and not name.startswith(f"n__{args.node}__"):
                continue
        print(f"{name:<26} last_activity={m.get('last_activity', '')}")
    return 0


def _cmd_new_term(args: argparse.Namespace) -> int:
    if args.node and args.node != "local":
        payload: dict[str, Any] = {}
        if args.cwd:
            payload["cwd"] = args.cwd
        res = _api_request(
            "POST",
            f"/lab/api/nodes/{urllib.parse.quote(args.node, safe='')}/terminals",
            payload,
        )
        print(res.get("name", ""))
        return 0
    payload = {"cwd": args.cwd} if args.cwd else {}
    res = _api_request("POST", "/api/terminals", payload)
    print(res.get("name", ""))
    return 0


def _cmd_send(args: argparse.Namespace) -> int:
    term = _resolve_target_term_name(args.term, args.node)
    text = " ".join(args.text)
    _api_request(
        "POST",
        f"/lab/api/terminal-send/{urllib.parse.quote(term, safe='')}",
        {"text": text, "enter": not args.no_enter},
    )
    print(f"Sent to {term}")
    return 0


def _cmd_read(args: argparse.Namespace) -> int:
    term = _resolve_target_term_name(args.term, args.node)
    res = _api_request(
        "GET",
        f"/lab/api/terminal-history/{urllib.parse.quote(term, safe='')}?plain=1&maxChars={args.max_chars}",
    )
    content = str(res.get("content") or "")
    lines = [ln.rstrip() for ln in content.splitlines()]
    while lines and not lines[-1].strip():
        lines.pop()
    tail = lines[-args.lines :] if args.lines > 0 else lines
    print("\n".join(tail))
    return 0


def _cmd_share(args: argparse.Namespace) -> int:
    base_url, _token = _discover_server()
    if args.revoke:
        _api_request(
            "DELETE",
            f"/lab/api/terminal-shares/{urllib.parse.quote(args.revoke, safe='')}",
        )
        print(f"Revoked share '{args.revoke}'")
        return 0

    if args.list:
        q = ""
        if args.term:
            target = _resolve_target_term_name(args.term, args.node)
            q = f"?terminal={urllib.parse.quote(target, safe='')}"
        res = _api_request("GET", f"/lab/api/terminal-shares{q}")
        shares = res.get("shares") or []
        if not shares:
            print("No active terminal share links.")
            return 0
        for s in shares:
            url = f"{base_url.rstrip('/')}/{str(s.get('path') or '').lstrip('/')}"
            mode = str(s.get("mode") or "rw").upper()
            viewers = int(s.get("activeViewers") or 0)
            print(f"{s['id']:<12} {s['terminal']:<20} {mode:<4} viewers={viewers:<3} {url}")
        return 0

    raw_term = args.term or os.environ.get("JLAB_TERMINAL_NAME")
    if not raw_term:
        print("Error: --term is required outside a JupyterLab terminal.", file=sys.stderr)
        return 1
    target = _resolve_target_term_name(raw_term, args.node)
    res = _api_request(
        "POST",
        "/lab/api/terminal-shares",
        {
            "terminal": target,
            "mode": "ro" if args.ro else "rw",
            "ttlSeconds": int(args.ttl),
            "label": args.label or target,
        },
    )
    share = res.get("share") or {}
    url = f"{base_url.rstrip('/')}/{str(share.get('path') or '').lstrip('/')}"
    mode = "VIEW-ONLY" if share.get("mode") == "ro" else "INTERACTIVE"
    print(f"[{share.get('id')}] {mode} share link for '{target}':\n{url}")
    return 0


def _parse_share_url(share_url: str) -> tuple[str, str]:
    """Parse `<origin>[/<prefix>]/lab/share/t/<token>` -> `(api_base_url, token)`."""
    clean = share_url.strip().rstrip("/")
    parsed = urllib.parse.urlparse(clean)
    if parsed.scheme not in ("http", "https") or not parsed.netloc:
        raise ValueError("Share URL must start with http:// or https://")
    marker = "/lab/share/t/"
    idx = parsed.path.find(marker)
    if idx < 0:
        raise ValueError("Invalid OrbitTerm share URL (expected /lab/share/t/<token>)")
    prefix = parsed.path[:idx].rstrip("/")
    token = parsed.path[idx + len(marker) :].split("/", 1)[0].strip()
    if not token:
        raise ValueError("Missing share token in URL")
    api_base = f"{parsed.scheme}://{parsed.netloc}{prefix}/lab/share/api/{urllib.parse.quote(token, safe='')}"
    return api_base, token


def _share_api_request(
    share_url: str,
    action: str,
    method: str = "GET",
    payload: dict[str, Any] | None = None,
    query: str = "",
    timeout: float = 15.0,
) -> dict[str, Any]:
    api_base, _token = _parse_share_url(share_url)
    url = f"{api_base}/{action}{query}"
    headers = {"Accept": "application/json"}
    data: bytes | None = None
    if payload is not None:
        headers["Content-Type"] = "application/json"
        data = json.dumps(payload).encode("utf-8")
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw = resp.read().decode("utf-8", errors="replace")
            return json.loads(raw) if raw else {}
    except urllib.error.HTTPError as err:
        detail = err.read().decode("utf-8", errors="replace")
        raise RuntimeError(f"HTTP {err.code}: {detail}") from err


def _cmd_guest(args: argparse.Namespace) -> int:
    sub_cmd = args.guest_action
    share_url = args.url

    if sub_cmd == "schema":
        data = _share_api_request(share_url, "schema", "GET")
        print(json.dumps(data, ensure_ascii=False, indent=2))
        return 0

    if sub_cmd == "status":
        data = _share_api_request(
            share_url, "status", "GET", query=f"?lines={int(args.lines)}"
        )
        if args.json:
            print(json.dumps(data, ensure_ascii=False, indent=2))
            return 0
        git = data.get("git") or {}
        branch = f"  git={git.get('branch')} (+{git.get('added', 0)}/-{git.get('deleted', 0)})" if git.get("isRepo") else ""
        print(
            f"label={data.get('label')}  mode={data.get('mode')}  state={data.get('state')}  "
            f"agent={data.get('agentKind') or '-'}  fg={data.get('foregroundProcess') or '-'}"
        )
        print(f"cwd={data.get('cwd') or '-'}{branch}  digest={data.get('digest')}")
        out = str(data.get("recentOutput") or "").strip()
        if out:
            print("--- recent output ---")
            print(out)
        return 0

    if sub_cmd == "read":
        data = _share_api_request(
            share_url,
            "read",
            "GET",
            query=f"?lines={int(args.lines)}&maxChars={int(args.max_chars)}",
        )
        if args.json:
            print(json.dumps(data, ensure_ascii=False, indent=2))
            return 0
        print(str(data.get("content") or ""))
        return 0

    if sub_cmd == "send":
        text = " ".join(args.text)
        data = _share_api_request(
            share_url,
            "input",
            "POST",
            {
                "text": text,
                "enter": not args.no_enter,
                "delayMs": int(args.delay_ms),
            },
        )
        if args.wait_idle is not None:
            wait_res = _share_api_request(
                share_url,
                "wait",
                "POST",
                {
                    "until": "idle",
                    "idleSeconds": float(args.wait_idle),
                    "timeout": float(args.timeout),
                    "requireChange": True,
                },
                timeout=float(args.timeout) + 10.0,
            )
            if args.json:
                print(json.dumps(wait_res, ensure_ascii=False, indent=2))
            else:
                print(str(wait_res.get("recentOutput") or ""))
            return 0
        print(json.dumps(data) if args.json else "Sent.")
        return 0

    if sub_cmd == "key":
        data = _share_api_request(
            share_url,
            "input",
            "POST",
            {"keys": list(args.keys), "delayMs": int(args.delay_ms)},
        )
        print(json.dumps(data) if args.json else f"Sent keys: {', '.join(args.keys)}")
        return 0

    if sub_cmd == "wait":
        until = "pattern" if args.pattern else ("change" if args.change else "idle")
        body: dict[str, Any] = {
            "until": until,
            "idleSeconds": float(args.idle),
            "timeout": float(args.timeout),
            "lines": int(args.lines),
            "requireChange": bool(args.require_change),
        }
        if args.pattern:
            body["pattern"] = args.pattern
        data = _share_api_request(
            share_url,
            "wait",
            "POST",
            body,
            timeout=float(args.timeout) + 10.0,
        )
        if args.json:
            print(json.dumps(data, ensure_ascii=False, indent=2))
            return 0 if data.get("matched") else 124
        print(
            f"[wait:{data.get('reason')} {data.get('elapsedMs', 0)}ms state={data.get('state')}]"
        )
        print(str(data.get("recentOutput") or ""))
        return 0 if data.get("matched") else 124

    print(f"Unknown guest action: {sub_cmd}", file=sys.stderr)
    return 1


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        prog="jlab",
        description="Bridge terminal agents with the active JupyterLab workspace.",
    )
    sub = parser.add_subparsers(dest="command", required=True)

    p_open = sub.add_parser("open", help="Open a file or artifact inside JupyterLab")
    p_open.add_argument("path", help="Path to Markdown, HTML, PNG, PDF, notebook, or code file")
    p_open.add_argument(
        "--mode",
        default="split-right",
        choices=["split-right", "split-bottom", "tab-after"],
        help="Dock layout placement (default: split-right)",
    )
    p_open.set_defaults(func=_cmd_open)

    p_diff = sub.add_parser("diff", help="Open the interactive Visual Git Diff panel")
    p_diff.add_argument("dir", nargs="?", default=None, help="Git repository directory")
    p_diff.add_argument(
        "--mode",
        default="split-right",
        choices=["split-right", "split-bottom", "tab-after"],
    )
    p_diff.set_defaults(func=_cmd_diff)

    p_status = sub.add_parser("status", help="Update this terminal's semantic Agent status")
    p_status.add_argument(
        "state",
        choices=["idle", "running", "waiting", "needs_attention", "done", "error"],
    )
    p_status.add_argument("summary", nargs="*", help="Short one-line task summary")
    p_status.add_argument("--terminal", "-t", default=None, help="Terminal session name")
    p_status.set_defaults(func=_cmd_status)

    p_notify = sub.add_parser("notify", help="Send a needs-attention alert to JupyterLab")
    p_notify.add_argument("message", nargs="*", help="Notification message")
    p_notify.add_argument("--terminal", "-t", default=None, help="Terminal session name")
    p_notify.set_defaults(func=_cmd_notify)

    p_kernels = sub.add_parser("kernels", help="List live Jupyter kernels")
    p_kernels.set_defaults(func=_cmd_kernels)

    p_exec = sub.add_parser("exec", help="Execute Python code inside a live persistent kernel")
    p_exec.add_argument("--kernel", "-k", required=True, help="Kernel ID or unique prefix")
    p_exec.add_argument("--file", "-f", default=None, help="Read code from a file")
    p_exec.add_argument("--timeout", type=float, default=60.0, help="Execution timeout seconds")
    p_exec.add_argument("code", nargs="?", default="", help="Python code to execute")
    p_exec.set_defaults(func=_cmd_exec)

    p_nodes = sub.add_parser("nodes", help="List, add, remove, or Ray-discover remote OrbitTerm machines")
    p_nodes.add_argument("--add", nargs=2, metavar=("NODE_ID", "HTTP_URL"), help="Register a remote machine")
    p_nodes.add_argument("--name", default=None, help="Display name for --add")
    p_nodes.add_argument("--token", default="", help="Server token for --add")
    p_nodes.add_argument("--remove", metavar="NODE_ID", help="Remove a registered remote machine")
    p_nodes.add_argument("--discover-ray", metavar="DASHBOARD_URL", nargs="?", const="http://127.0.0.1:8265", help="Discover alive Ray nodes from Ray Dashboard")
    p_nodes.add_argument("--ray-port", type=int, default=8888, help="Suggested OrbitTerm port for Ray nodes")
    p_nodes.set_defaults(func=_cmd_nodes)

    p_run = sub.add_parser(
        "run", help="Stream a shell command on a local or remote machine over WebSocket (HTTP fallback)"
    )
    p_run.add_argument("--node", "-n", default="local", help="Target node ID (default: local)")
    p_run.add_argument("--cwd", default=None, help="Working directory on target machine")
    p_run.add_argument("--timeout", type=float, default=60.0, help="Command timeout in seconds")
    p_run.add_argument("--http", action="store_true", help="Force HTTP instead of WebSocket streaming")
    p_run.add_argument("cmd", nargs=argparse.REMAINDER, help="Shell command to run")
    p_run.set_defaults(func=_cmd_run)

    p_agent = sub.add_parser(
        "agent",
        help="Connect this NAT/firewalled machine outbound via Reverse WebSocket Tunnel to an OrbitTerm Hub",
    )
    p_agent.add_argument("--hub", required=True, help="OrbitTerm Hub URL (e.g. http://hub:8888)")
    p_agent.add_argument("--token", default="", help="Hub auth token")
    p_agent.add_argument("--id", default=None, help="Node ID to register on Hub (default: hostname)")
    p_agent.add_argument("--name", default=None, help="Display name for this node")
    p_agent.add_argument(
        "--ephemeral",
        action="store_true",
        help="Stop local Rust PTY daemon when agent exits instead of keeping sessions alive",
    )
    p_agent.set_defaults(func=_cmd_agent)

    p_terms = sub.add_parser("terms", help="List running local and remote terminals")
    p_terms.add_argument("--node", "-n", default=None, help="Filter by node ID ('local' or remote node ID)")
    p_terms.set_defaults(func=_cmd_terms)

    p_new = sub.add_parser("new", help="Create a new terminal on local or a remote machine")
    p_new.add_argument("--node", "-n", default="local", help="Target node ID (default: local)")
    p_new.add_argument("--cwd", default=None, help="Initial working directory")
    p_new.set_defaults(func=_cmd_new_term)

    p_send = sub.add_parser("send", help="Send a command/text into a live local or remote terminal pane")
    p_send.add_argument("--term", "-t", required=True, help="Terminal name (e.g. '1' or 'n__gpu01__1')")
    p_send.add_argument("--node", "-n", default=None, help="Optional remote node ID if --term is the short remote name")
    p_send.add_argument("--no-enter", action="store_true", help="Do not append Enter (\\r)")
    p_send.add_argument("text", nargs=argparse.REMAINDER, help="Text/command to send")
    p_send.set_defaults(func=_cmd_send)

    p_read = sub.add_parser("read", help="Read recent plain-text output from a local or remote terminal")
    p_read.add_argument("--term", "-t", required=True, help="Terminal name (e.g. '1' or 'n__gpu01__1')")
    p_read.add_argument("--node", "-n", default=None, help="Optional remote node ID if --term is the short remote name")
    p_read.add_argument("--lines", "-l", type=int, default=40, help="Number of tail lines to print (default: 40)")
    p_read.add_argument("--max-chars", type=int, default=32768, help="Max history bytes to fetch")
    p_read.set_defaults(func=_cmd_read)

    p_share = sub.add_parser(
        "share",
        help="Create, list, or revoke a scoped single-terminal share link (guests can only use that terminal)",
    )
    p_share.add_argument("--term", "-t", default=None, help="Terminal name (defaults to current terminal)")
    p_share.add_argument("--node", "-n", default=None, help="Optional remote node ID")
    p_share.add_argument("--ro", action="store_true", help="Create a view-only (read-only) spectator link")
    p_share.add_argument("--ttl", type=int, default=86400, help="Expiration in seconds (0 = never, default: 86400)")
    p_share.add_argument("--label", default=None, help="Optional display label on guest page")
    p_share.add_argument("--list", action="store_true", help="List active share links")
    p_share.add_argument("--revoke", metavar="SHARE_ID", default=None, help="Revoke a share link immediately")
    p_share.set_defaults(func=_cmd_share)

    p_guest = sub.add_parser(
        "guest",
        help="Operate or inspect a shared OrbitTerm terminal via STAP v1 using ONLY its share URL (zero server token)",
    )
    guest_sub = p_guest.add_subparsers(dest="guest_action", required=True)

    p_g_schema = guest_sub.add_parser("schema", help="Fetch the STAP v1 capability manifest for a share URL")
    p_g_schema.add_argument("url", help="Shared terminal URL (http(s)://.../lab/share/t/<token>)")
    p_g_schema.set_defaults(func=_cmd_guest)

    p_g_status = guest_sub.add_parser("status", help="Inspect inner Agent state, process, CWD, Git, and recent output")
    p_g_status.add_argument("url", help="Shared terminal URL")
    p_g_status.add_argument("--lines", "-l", type=int, default=40)
    p_g_status.add_argument("--json", action="store_true", help="Print raw structured JSON")
    p_g_status.set_defaults(func=_cmd_guest)

    p_g_read = guest_sub.add_parser("read", help="Read clean plain-text output from a shared terminal")
    p_g_read.add_argument("url", help="Shared terminal URL")
    p_g_read.add_argument("--lines", "-l", type=int, default=60)
    p_g_read.add_argument("--max-chars", type=int, default=65536)
    p_g_read.add_argument("--json", action="store_true")
    p_g_read.set_defaults(func=_cmd_guest)

    p_g_send = guest_sub.add_parser("send", help="Send a prompt/command to the shared terminal or inner Agent")
    p_g_send.add_argument("url", help="Shared terminal URL")
    p_g_send.add_argument("--no-enter", action="store_true", help="Do not press Enter after text")
    p_g_send.add_argument("--delay-ms", type=int, default=40, help="Delay between text and Enter (ms, TUI-safe)")
    p_g_send.add_argument("--wait-idle", type=float, default=None, help="Optionally wait N idle seconds and print reply")
    p_g_send.add_argument("--timeout", type=float, default=60.0)
    p_g_send.add_argument("--json", action="store_true")
    p_g_send.add_argument("text", nargs="+", help="Prompt or shell command")
    p_g_send.set_defaults(func=_cmd_guest)

    p_g_key = guest_sub.add_parser("key", help="Send named control keys (ctrl+c, esc, tab, shift+tab, up, down, enter)")
    p_g_key.add_argument("url", help="Shared terminal URL")
    p_g_key.add_argument("--delay-ms", type=int, default=40)
    p_g_key.add_argument("--json", action="store_true")
    p_g_key.add_argument("keys", nargs="+", help="One or more named keys")
    p_g_key.set_defaults(func=_cmd_guest)

    p_g_wait = guest_sub.add_parser("wait", help="Wait until the inner Agent goes idle, changes output, or matches regex")
    p_g_wait.add_argument("url", help="Shared terminal URL")
    p_g_wait.add_argument("--idle", type=float, default=2.5, help="Idle seconds threshold (default: 2.5)")
    p_g_wait.add_argument("--pattern", default=None, help="Wait until regex pattern matches output")
    p_g_wait.add_argument("--change", action="store_true", help="Wait until output changes")
    p_g_wait.add_argument("--require-change", action="store_true", help="For --idle, wait for at least one change first")
    p_g_wait.add_argument("--timeout", type=float, default=30.0)
    p_g_wait.add_argument("--lines", "-l", type=int, default=60)
    p_g_wait.add_argument("--json", action="store_true")
    p_g_wait.set_defaults(func=_cmd_guest)

    args = parser.parse_args(argv)
    try:
        return int(args.func(args))
    except KeyboardInterrupt:
        return 130
    except Exception as err:
        print(f"jlab error: {err}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
