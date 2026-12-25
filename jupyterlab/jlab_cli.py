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
import base64
import datetime
import ipaddress
import json
import os
import re
import shlex
import socket
import sys
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any

_SHARE_TOKEN_RE = re.compile(r"^[A-Za-z0-9_-]{16,128}$")


_DIRECT_OPENER = urllib.request.build_opener(urllib.request.ProxyHandler({}))


def _open_url(req: Any, timeout: float | None = None) -> Any:
    """Open URL bypassing system HTTP_PROXY for loopback/private LAN hosts."""
    raw_url = req.full_url if hasattr(req, "full_url") else str(req)
    host = (urllib.parse.urlparse(raw_url).hostname or "").strip().lower()
    bypass = not host or host in ("localhost", "ip6-localhost") or host.endswith(".local")
    if not bypass:
        try:
            ip = ipaddress.ip_address(host)
            bypass = ip.is_loopback or ip.is_private
        except ValueError:
            bypass = False
    if bypass:
        return _DIRECT_OPENER.open(req, timeout=timeout)
    return urllib.request.urlopen(req, timeout=timeout)


class _GuestNoRedirectHandler(urllib.request.HTTPRedirectHandler):
    """Block HTTP 3xx redirects in `jlab guest` to prevent SSRF to internal metadata services."""

    def redirect_request(self, req: Any, fp: Any, code: int, msg: str, headers: Any, newurl: str) -> Any:
        raise urllib.error.HTTPError(
            req.full_url, code, f"Redirect blocked ({code} -> {newurl})", headers, fp
        )


_GUEST_OPENER = urllib.request.build_opener(_GuestNoRedirectHandler())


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

    # Fallback: OrbitTerm's last active Hub pointer (helps external desktop agents
    # like agy/Claude/Cursor when `jlab mcp` runs outside a JupyterLab terminal).
    try:
        cfg_dir = os.environ.get("JUPYTER_CONFIG_DIR")
        hub_file = (
            Path(cfg_dir).expanduser() / "orbitterm_last_hub.json"
            if cfg_dir
            else Path.home() / ".jupyter" / "orbitterm_last_hub.json"
        )
        if hub_file.is_file():
            info = json.loads(hub_file.read_text(encoding="utf-8"))
            url = str(info.get("url") or "").strip().rstrip("/")
            token = str(info.get("token") or "").strip()
            pid = info.get("pid")
            alive = True
            if isinstance(pid, int) and pid > 0:
                try:
                    os.kill(pid, 0)
                except ProcessLookupError:
                    alive = False
                except PermissionError:
                    alive = True
            if url and alive:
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
        with _open_url(req, timeout=timeout) as resp:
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
    raw_cmd = list(args.cmd)
    if raw_cmd and raw_cmd[0] == "--":
        raw_cmd = raw_cmd[1:]
    if not raw_cmd:
        print("Error: command is required.", file=sys.stderr)
        return 1
    command = raw_cmd[0].strip() if len(raw_cmd) == 1 else shlex.join(raw_cmd)
    if not command:
        print("Error: command is required.", file=sys.stderr)
        return 1
    node = args.node or "local"

    # Rex-style labeled/split live pane execution: spawns a visible terminal pane,
    # emits OSC 7501 status + OrbitBus exit code so `jlab wait <label>` returns exact $?
    label = (getattr(args, "label", None) or "").strip()
    split = (getattr(args, "split", None) or "").strip().lower()
    if label or split:
        if node and node != "local":
            payload: dict[str, Any] = {"cwd": args.cwd} if args.cwd else {}
            created = _api_request(
                "POST",
                f"/lab/api/nodes/{urllib.parse.quote(node, safe='')}/terminals",
                payload,
            )
            term_name = str(created.get("name") or "")
        else:
            payload = {"cwd": args.cwd} if args.cwd else {}
            created = _api_request("POST", "/api/terminals", payload)
            term_name = str(created.get("name") or "")
        if not term_name:
            print("Error: failed to create terminal pane.", file=sys.stderr)
            return 1
        effective_label = re.sub(r"[^A-Za-z0-9_.:@-]+", "_", label or term_name).strip("_") or term_name
        _api_request(
            "PUT",
            "/lab/api/bus/roles",
            {"terminal": term_name, "role": "exec", "alias": effective_label},
        )
        # Clear any previous exit record and mark this label as an active labeled run
        try:
            _api_request("DELETE", f"/lab/api/bus/kv/{urllib.parse.quote(f'_run_exit:{effective_label}', safe='')}")
        except Exception:
            pass
        try:
            _api_request(
                "PUT",
                "/lab/api/bus/kv",
                {
                    "key": f"_run_active:{effective_label}",
                    "value": {"terminal": term_name, "startedAt": time.time()},
                },
            )
        except Exception:
            pass
        if split in ("below", "right", "tab"):
            split_mode = "split-bottom" if split == "below" else ("split-right" if split == "right" else "tab")
            try:
                _api_request(
                    "POST",
                    "/lab/api/ui-action",
                    {
                        "type": "open_terminal",
                        "terminal": term_name,
                        "splitMode": split_mode,
                        "title": effective_label,
                    },
                )
            except Exception:
                pass
        base_url, token = _discover_server()
        lbl_b64 = base64.b64encode(effective_label.encode("utf-8")).decode("ascii")
        # Wrap command to emit OSC 7501 working -> done/error and push exit code back to Hub
        auth_part = f"-H {shlex.quote('Authorization: token ' + token)} " if token else ""
        kv_url = shlex.quote(f"{base_url}/lab/api/bus/kv")
        ev_url = shlex.quote(f"{base_url}/lab/api/bus/events")
        kv_key = f"_run_exit:{effective_label}"
        ev_type = f"run.done.{effective_label}"
        wrapped = (
            f"printf '\\033]7501;state=working:title={lbl_b64}\\033\\\\'; "
            f"( {command} ); __jlab_ec=$?; "
            f"if [ $__jlab_ec -eq 0 ]; then "
            f"printf '\\033]7501;state=done:title={lbl_b64}\\033\\\\'; "
            f"else printf '\\033]7501;state=error:title={lbl_b64}\\033\\\\'; fi; "
            f"curl -fsS -X PUT {auth_part}-H 'Content-Type: application/json' "
            f"-d \"{{\\\"key\\\":\\\"{kv_key}\\\",\\\"value\\\":{{\\\"terminal\\\":\\\"{term_name}\\\",\\\"exitCode\\\":$__jlab_ec}}}}\" {kv_url} >/dev/null 2>&1 || true; "
            f"curl -fsS -X POST {auth_part}-H 'Content-Type: application/json' "
            f"-d \"{{\\\"type\\\":\\\"{ev_type}\\\",\\\"source\\\":\\\"{term_name}\\\",\\\"data\\\":{{\\\"terminal\\\":\\\"{term_name}\\\",\\\"exitCode\\\":$__jlab_ec}}}}\" {ev_url} >/dev/null 2>&1 || true"
        )
        _api_request(
            "POST",
            f"/lab/api/terminal-send/{urllib.parse.quote(term_name, safe='')}",
            {"text": wrapped, "enter": True},
        )
        print(f"{term_name} (label={effective_label})")
        return 0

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
                        "JLAB_SERVER_URL": hub_url.strip().rstrip("/"),
                        "JLAB_NODE_ID": node_id,
                        "JLAB_TERMINAL_NAME": f"n__{node_id}__{sid}",
                    }
                    if token:
                        env["JLAB_TOKEN"] = token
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
                target_mode = str(params.get("targetMode") or "auto").strip().lower()
                if daemon is None or not daemon.is_running:
                    raise RuntimeError("Rust PTY daemon unavailable on agent")
                if target_mode != "auto":
                    sessions = await asyncio.to_thread(daemon.list_sessions)
                    sess_match = next((s for s in sessions if str(s.get("id") or "") == name), None)
                    pid = sess_match.get("pid") if isinstance(sess_match, dict) else None
                    snap = await asyncio.to_thread(
                        _collect_terminals_snapshot,
                        store,
                        [(name, RustPtyHandle(name, pid if isinstance(pid, int) else None))],
                        False,
                    )
                    telem = snap.get(name) or {}
                    ak = telem.get("agentKind")
                    if target_mode == "shell" and ak:
                        raise PermissionError(
                            f"Foreground Guard blocked shell write: terminal '{name}' is running "
                            f"interactive agent '{ak}'. Use --to-agent or spawn a sibling shell."
                        )
                    if target_mode == "agent" and not ak:
                        raise PermissionError(
                            f"Foreground Guard blocked agent write: terminal '{name}' is not running an agent."
                        )
                payload = f"{text}\r" if (enter and not text.endswith(("\r", "\n"))) else text
                pty_ws = await websocket_connect(daemon.ws_request(name))
                try:
                    _set_ws_nodelay(pty_ws)
                    await pty_ws.write_message(b"\x00" + payload.encode("utf-8"), binary=True)
                finally:
                    pty_ws.close()
                result = {"ok": True, "terminal": name}
            elif method == "terminal_context":
                from jupyterlab.handlers.standalone_agent import (
                    _collect_git_summary,
                    _extract_agent_transcript_turns,
                )

                name = str(params.get("name") or "")
                max_turns = max(1, min(30, int(params.get("turns", 8))))
                max_lines = max(10, min(300, int(params.get("lines", 50))))
                if daemon is None or not daemon.is_running:
                    raise RuntimeError("Rust PTY daemon unavailable on agent")
                sessions = await asyncio.to_thread(daemon.list_sessions)
                sess_match = next((s for s in sessions if str(s.get("id") or "") == name), None)
                if sess_match is None:
                    raise FileNotFoundError(f"Terminal not found: {name}")
                pid = sess_match.get("pid")
                snap = await asyncio.to_thread(
                    _collect_terminals_snapshot,
                    store,
                    [(name, RustPtyHandle(name, pid if isinstance(pid, int) else None))],
                    True,
                )
                telem = snap.get(name) or {}
                cwd = telem.get("cwd") if isinstance(telem.get("cwd"), str) else None
                ak = telem.get("agentKind") if isinstance(telem.get("agentKind"), str) else None
                git = await asyncio.to_thread(_collect_git_summary, cwd) if cwd else telem.get("git")
                transcript = await asyncio.to_thread(
                    _extract_agent_transcript_turns, ak, cwd, max_turns
                )
                raw = await asyncio.to_thread(daemon.get_history, name, 65536, True)
                tail_lines = [ln for ln in str(raw or "").splitlines() if ln.strip()][-max_lines:]
                result = {
                    "ok": True,
                    "terminal": name,
                    "readOnly": True,
                    "cwd": cwd,
                    "foregroundProcess": telem.get("foregroundProcess"),
                    "hasActiveChild": bool(telem.get("hasActiveChild")),
                    "agentKind": ak,
                    "isInteractiveAgent": bool(ak),
                    "git": git,
                    "agentContext": transcript,
                    "tailLines": tail_lines,
                    "recentOutput": "\n".join(tail_lines),
                }
            elif method == "upload_file":
                from jupyterlab.handlers.rex_features_handler import save_local_upload

                term_name = str(params.get("terminal") or "")
                fname = str(params.get("filename") or "upload.bin")
                raw_bytes = base64.b64decode(str(params.get("contentB64") or ""))
                pref_dir = None
                if daemon is not None and daemon.is_running and term_name:
                    sessions = await asyncio.to_thread(daemon.list_sessions)
                    sm = next((s for s in sessions if str(s.get("id") or "") == term_name), None)
                    pid = sm.get("pid") if isinstance(sm, dict) else None
                    if isinstance(pid, int):
                        snap = await asyncio.to_thread(
                            _collect_terminals_snapshot, store, [(term_name, RustPtyHandle(term_name, pid))], False
                        )
                        c = (snap.get(term_name) or {}).get("cwd")
                        if isinstance(c, str):
                            pref_dir = c
                result = await asyncio.to_thread(save_local_upload, fname, raw_bytes, pref_dir)
            elif method == "http_proxy":
                from jupyterlab.handlers.rex_features_handler import proxy_local_http_sync

                port_i = int(params.get("port") or 0)
                m_http = str(params.get("method") or "GET")
                p_http = str(params.get("path") or "/")
                hdrs_in = params.get("headers") if isinstance(params.get("headers"), dict) else {}
                body_b = base64.b64decode(str(params.get("bodyB64") or "")) if params.get("bodyB64") else None
                result = await asyncio.to_thread(
                    proxy_local_http_sync, port_i, m_http, p_http, hdrs_in, body_b
                )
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
    if getattr(args, "sibling_of", None):
        source = _resolve_target_term_name(args.sibling_of, args.node if args.node != "local" else None)
        payload: dict[str, Any] = {"source": source, "role": "exec"}
        if getattr(args, "alias", None):
            payload["alias"] = args.alias
        if getattr(args, "cmd", None):
            payload["command"] = args.cmd
        res = _api_request("POST", "/lab/api/terminals/sibling", payload)
        print(res.get("terminal", ""))
        return 0
    payload = {
        "action": "create",
        "node": args.node or "local",
    }
    if args.cwd:
        payload["cwd"] = args.cwd
    if getattr(args, "alias", None):
        payload["alias"] = args.alias
    if getattr(args, "cmd", None):
        payload["command"] = args.cmd
    if getattr(args, "wait", 0):
        payload["waitSeconds"] = float(args.wait)
    try:
        res = _api_request(
            "POST",
            "/lab/api/jupyter/terminals",
            payload,
            timeout=max(15.0, float(getattr(args, "wait", 0) or 0) + 15.0),
        )
    except RuntimeError as err:
        if "HTTP 404" not in str(err) and "HTTP 405" not in str(err):
            raise
        if args.node and args.node != "local":
            fb_payload = {"cwd": args.cwd} if args.cwd else {}
            fb_res = _api_request(
                "POST",
                f"/lab/api/nodes/{urllib.parse.quote(args.node, safe='')}/terminals",
                fb_payload,
            )
            print(fb_res.get("name", ""))
            return 0
        fb_res = _api_request("POST", "/api/terminals", {"cwd": args.cwd} if args.cwd else {})
        print(fb_res.get("name", ""))
        return 0
    if getattr(args, "json", False):
        print(json.dumps(res, ensure_ascii=False, indent=2))
        return 0
    print(res.get("terminal", ""))
    if res.get("output"):
        print(res["output"])
    return 0


def _cmd_close_term(args: argparse.Namespace) -> int:
    res = _api_request(
        "POST",
        "/lab/api/jupyter/terminals",
        {
            "action": "close",
            "terminal": args.term,
            "node": args.node,
        },
    )
    if getattr(args, "json", False):
        print(json.dumps(res, ensure_ascii=False, indent=2))
    else:
        print(f"Closed terminal: {res.get('terminal', args.term)}")
    return 0


def _cmd_jupyter(args: argparse.Namespace) -> int:
    sub = args.jupyter_action
    as_json = bool(getattr(args, "json", False))

    if sub == "connect":
        payload: dict[str, Any] = {"action": "connect", "url": args.url}
        if args.token is not None:
            payload["token"] = args.token
        if args.node_id:
            payload["id"] = args.node_id
        if args.name:
            payload["name"] = args.name
        res = _api_request("POST", "/lab/api/jupyter/connect", payload, timeout=20.0)
        if as_json:
            print(json.dumps(res, ensure_ascii=False, indent=2))
        else:
            st = "ONLINE" if res.get("online") else f"OFFLINE ({res.get('error')})"
            print(
                f"Connected '{res.get('nodeId')}' ({res.get('flavor')}) -> {res.get('url')} [{st}, {res.get('latencyMs', 0)}ms]"
            )
            print(
                f"  terminals={len(res.get('terminals') or [])}  kernels={len(res.get('kernels') or [])}  "
                f"kernelspecs={','.join(res.get('kernelspecs') or []) or '-'}"
            )
        return 0 if res.get("ok") else 1

    if sub == "disconnect":
        res = _api_request(
            "POST",
            "/lab/api/jupyter/connect",
            {"action": "disconnect", "nodeId": args.node_id},
        )
        if as_json:
            print(json.dumps(res, ensure_ascii=False, indent=2))
        else:
            print(f"Disconnected Jupyter node '{args.node_id}' (deleted={res.get('deleted')})")
        return 0

    if sub == "ls":
        res = _api_request(
            "POST",
            "/lab/api/jupyter/contents",
            {"action": "list", "node": args.node, "path": args.path or ""},
        )
        if as_json:
            print(json.dumps(res, ensure_ascii=False, indent=2))
        else:
            for e in res.get("entries") or []:
                tag = "DIR " if e.get("type") == "directory" else ("NB  " if e.get("type") == "notebook" else "FILE")
                print(f"{tag}  {e.get('path') or e.get('name')}")
        return 0

    if sub == "read":
        res = _api_request(
            "POST",
            "/lab/api/jupyter/contents",
            {"action": "read", "node": args.node, "path": args.path},
        )
        if as_json:
            print(json.dumps(res, ensure_ascii=False, indent=2))
        elif res.get("type") == "notebook":
            for c in res.get("cells") or []:
                print(f"--- [{c['index']}] {c['cell_type']} ---")
                print(c.get("source") or "")
        else:
            print(res.get("content") or "")
        return 0

    if sub == "write":
        text = Path(args.from_file).read_text(encoding="utf-8") if args.from_file else (args.content or "")
        res = _api_request(
            "POST",
            "/lab/api/jupyter/contents",
            {"action": "write", "node": args.node, "path": args.path, "content": text},
        )
        if as_json:
            print(json.dumps(res, ensure_ascii=False, indent=2))
        else:
            print(f"Wrote {res.get('path')} ({res.get('type')}) on {args.node}")
        return 0

    if sub == "mkdir":
        res = _api_request(
            "POST",
            "/lab/api/jupyter/contents",
            {"action": "mkdir", "node": args.node, "path": args.path},
        )
        print(json.dumps(res, ensure_ascii=False, indent=2) if as_json else f"Created dir {res.get('path')} on {args.node}")
        return 0

    if sub == "mv":
        res = _api_request(
            "POST",
            "/lab/api/jupyter/contents",
            {"action": "rename", "node": args.node, "path": args.path, "newPath": args.new_path},
        )
        print(json.dumps(res, ensure_ascii=False, indent=2) if as_json else f"Renamed {args.path} -> {args.new_path}")
        return 0

    if sub == "rm":
        res = _api_request(
            "POST",
            "/lab/api/jupyter/contents",
            {"action": "delete", "node": args.node, "path": args.path},
        )
        print(json.dumps(res, ensure_ascii=False, indent=2) if as_json else f"Deleted {args.path} on {args.node}")
        return 0

    if sub == "kernel":
        k_act = args.kernel_action
        payload = {"action": k_act, "node": args.node}
        if getattr(args, "kernel_id", None):
            payload["kernelId"] = args.kernel_id
        if getattr(args, "kernel_name", None):
            payload["kernelName"] = args.kernel_name
        if k_act == "exec":
            code = Path(args.file).read_text(encoding="utf-8") if getattr(args, "file", None) else (args.code or "")
            payload["code"] = code
            payload["timeout"] = float(args.timeout)
        timeout = max(20.0, float(getattr(args, "timeout", 60.0) or 60.0) + 10.0)
        res = _api_request("POST", "/lab/api/jupyter/kernels", payload, timeout=timeout)
        if as_json:
            print(json.dumps(res, ensure_ascii=False, indent=2))
            return 0 if res.get("ok") else 1
        if k_act == "list":
            for k in res.get("kernels") or []:
                print(f"{k['id']}  name={k['name']}  state={k['execution_state']}  conns={k['connections']}")
            if not (res.get("kernels") or []):
                print(f"No running kernels on {args.node}. specs={','.join(res.get('kernelspecs') or []) or '-'}")
            return 0
        if k_act == "start":
            k = res.get("kernel") or {}
            print(f"Started kernel {k.get('id')} ({k.get('name')}) on {args.node}")
            return 0
        if k_act == "exec":
            if res.get("stdout"):
                sys.stdout.write(res["stdout"])
                if not str(res["stdout"]).endswith("\n"):
                    sys.stdout.write("\n")
            if res.get("stderr"):
                sys.stderr.write(res["stderr"])
                if not str(res["stderr"]).endswith("\n"):
                    sys.stderr.write("\n")
            for r in res.get("results") or []:
                if isinstance(r, dict) and r.get("text/plain"):
                    print(r["text/plain"])
            if res.get("error"):
                err = res["error"]
                tb = "\n".join(err.get("traceback") or [])
                print(tb or f"{err.get('ename')}: {err.get('evalue')}", file=sys.stderr)
                return 1
            return 0 if res.get("ok") else 1
        print(f"Kernel {args.kernel_id} {k_act}: ok={res.get('ok')}")
        return 0

    raise RuntimeError(f"Unknown jupyter action: {sub}")


def _cmd_send(args: argparse.Namespace) -> int:
    term = _resolve_target_term_name(args.term, args.node)
    text = " ".join(args.text)
    target_mode = "agent" if getattr(args, "to_agent", False) else str(getattr(args, "guard", "auto") or "auto")
    _api_request(
        "POST",
        f"/lab/api/terminal-send/{urllib.parse.quote(term, safe='')}",
        {"text": text, "enter": not args.no_enter, "targetMode": target_mode},
    )
    print(f"Sent to {term} (targetMode={target_mode})")
    return 0


def _print_context_human(ctx: dict[str, Any]) -> None:
    print(
        f"terminal={ctx.get('terminal')}  node={ctx.get('nodeId', 'local')}  "
        f"role={ctx.get('role', 'shell')}  agent={ctx.get('agentKind') or '-'}  "
        f"fg={ctx.get('foregroundProcess') or '-'}  readOnly={ctx.get('readOnly', True)}"
    )
    if ctx.get("cwd"):
        print(f"cwd={ctx['cwd']}")
    git = ctx.get("git")
    if isinstance(git, dict) and git.get("branch"):
        dirty_tag = "dirty" if git.get("dirty") else "clean"
        print(f"git={git['branch']} ({dirty_tag})")
        if git.get("diffStat"):
            print(f"--- git diff --stat ---\n{git['diffStat']}")
    ac = ctx.get("agentContext")
    if isinstance(ac, dict) and ac.get("turns"):
        print(f"--- agent context ({ac.get('agentKind')}, {len(ac['turns'])} recent turns) ---")
        for t in ac["turns"]:
            role = str(t.get("role") or "?").upper()
            txt = str(t.get("text") or "").replace("\n", "\n  ")
            print(f"[{role}] {txt}")
    recent = str(ctx.get("recentOutput") or "").strip()
    if recent:
        print(f"--- recent screen output ---\n{recent}")


def _cmd_context(args: argparse.Namespace) -> int:
    term = _resolve_target_term_name(args.term, args.node)
    res = _api_request(
        "GET",
        f"/lab/api/terminal-context/{urllib.parse.quote(term, safe='')}?turns={args.turns}&lines={args.lines}",
    )
    if args.json:
        print(json.dumps(res, ensure_ascii=False, indent=2))
        return 0
    _print_context_human(res)
    return 0


def _cmd_sibling(args: argparse.Namespace) -> int:
    source = _resolve_target_term_name(args.source, args.node)
    cmd = " ".join(args.command).strip()
    payload: dict[str, Any] = {
        "source": source,
        "command": cmd,
        "enter": not args.no_enter,
        "role": "exec",
    }
    if args.alias:
        payload["alias"] = args.alias
    res = _api_request("POST", "/lab/api/terminals/sibling", payload)
    if args.json:
        print(json.dumps(res, ensure_ascii=False, indent=2))
        return 0
    print(
        f"Created clean sibling shell '{res.get('terminal')}' on {res.get('nodeId')} "
        f"(cwd={res.get('cwd') or '-'}, linked to {source})"
    )
    if res.get("commandDispatched"):
        print(f"Dispatched command: {cmd}")
    return 0


def _cmd_msg(args: argparse.Namespace) -> int:
    action = args.msg_action
    if action == "send":
        data = json.loads(args.json_data) if args.json_data else None
        sender = args.sender or os.environ.get("JLAB_TERMINAL_NAME") or socket.gethostname()
        res = _api_request(
            "POST",
            "/lab/api/bus/messages",
            {
                "to": args.to,
                "from": sender,
                "topic": args.topic,
                "text": " ".join(args.text),
                "data": data,
            },
        )
        if args.json:
            print(json.dumps(res, ensure_ascii=False, indent=2))
        else:
            msg = res.get("message") or {}
            print(f"Sent message #{msg.get('id')} -> {msg.get('to')} (topic={msg.get('topic')})")
        return 0

    params = {"since": str(args.since), "limit": str(args.limit), "wait": str(args.wait)}
    to = args.to or os.environ.get("JLAB_TERMINAL_NAME")
    if to and to != "*":
        params["to"] = to
    if args.topic:
        params["topic"] = args.topic
    q = urllib.parse.urlencode(params)
    res = _api_request("GET", f"/lab/api/bus/messages?{q}", timeout=max(15.0, float(args.wait) + 10.0))
    if args.json:
        print(json.dumps(res, ensure_ascii=False, indent=2))
        return 0
    msgs = res.get("messages") or []
    if not msgs:
        print(f"No messages (latestId={res.get('latestId', 0)}).")
        return 0
    for m in msgs:
        extra = f" data={json.dumps(m['data'], ensure_ascii=False)}" if m.get("data") is not None else ""
        print(f"#{m['id']} [{m['topic']}] {m['from']} -> {m['to']}: {m.get('text', '')}{extra}")
    return 0


def _cmd_emit(args: argparse.Namespace) -> int:
    data = json.loads(args.data) if args.data else None
    source = args.source or os.environ.get("JLAB_TERMINAL_NAME") or socket.gethostname()
    res = _api_request(
        "POST",
        "/lab/api/bus/events",
        {"type": args.event_type, "source": source, "data": data},
    )
    if args.json:
        print(json.dumps(res, ensure_ascii=False, indent=2))
    else:
        ev = res.get("event") or {}
        print(f"Emitted event #{ev.get('id')} '{ev.get('type')}' from {ev.get('source')}")
    return 0


def _cmd_wait_event(args: argparse.Namespace) -> int:
    params = {"since": str(args.since), "wait": str(args.wait), "limit": str(args.limit)}
    if args.pattern:
        params["pattern"] = args.pattern
    q = urllib.parse.urlencode(params)
    res = _api_request("GET", f"/lab/api/bus/events?{q}", timeout=max(15.0, float(args.wait) + 10.0))
    if args.json:
        print(json.dumps(res, ensure_ascii=False, indent=2))
        return 0
    events = res.get("events") or []
    if not events:
        print(f"Timed out waiting for event (latestId={res.get('latestId', 0)}).")
        return 1
    for ev in events:
        extra = f" {json.dumps(ev['data'], ensure_ascii=False)}" if ev.get("data") is not None else ""
        print(f"#{ev['id']} {ev['type']} (from {ev['source']}){extra}")
    return 0


def _cmd_ctx(args: argparse.Namespace) -> int:
    action = args.ctx_action
    if action == "set":
        val: Any = json.loads(args.value) if args.as_json else args.value
        by = args.by or os.environ.get("JLAB_TERMINAL_NAME") or socket.gethostname()
        res = _api_request(
            "PUT",
            "/lab/api/bus/kv",
            {"key": args.key, "value": val, "updatedBy": by, "ttl": args.ttl},
        )
        print(json.dumps(res, ensure_ascii=False, indent=2) if args.json else f"Set {args.key}")
        return 0
    if action == "get":
        res = _api_request("GET", f"/lab/api/bus/kv/{urllib.parse.quote(args.key, safe='')}")
        if args.json:
            print(json.dumps(res, ensure_ascii=False, indent=2))
        else:
            val = (res.get("item") or {}).get("value")
            print(val if isinstance(val, str) else json.dumps(val, ensure_ascii=False))
        return 0
    if action == "del":
        _api_request("DELETE", f"/lab/api/bus/kv/{urllib.parse.quote(args.key, safe='')}")
        print(f"Deleted {args.key}")
        return 0
    q = f"?prefix={urllib.parse.quote(args.prefix, safe='')}" if args.prefix else ""
    res = _api_request("GET", f"/lab/api/bus/kv{q}")
    if args.json:
        print(json.dumps(res, ensure_ascii=False, indent=2))
        return 0
    items = res.get("items") or []
    if not items:
        print("Blackboard is empty.")
        return 0
    for it in items:
        val = it.get("value")
        val_s = val if isinstance(val, str) else json.dumps(val, ensure_ascii=False)
        print(f"{it['key']:<28} = {val_s[:100]}  (by {it.get('updatedBy', '-')})")
    return 0


def _cmd_role(args: argparse.Namespace) -> int:
    if not args.term:
        res = _api_request("GET", "/lab/api/bus/roles")
        if args.json:
            print(json.dumps(res, ensure_ascii=False, indent=2))
            return 0
        for r in res.get("roles") or []:
            print(
                f"{r.get('terminal', ''):<24} role={r.get('role', '-'):<10} "
                f"alias={r.get('alias') or '-':<20} parent={r.get('parentTerminal') or '-'}"
            )
        return 0
    term = _resolve_target_term_name(args.term, args.node)
    payload: dict[str, Any] = {"terminal": term}
    if args.role is not None:
        payload["role"] = args.role
    if args.alias is not None:
        payload["alias"] = args.alias
    res = _api_request("PUT", "/lab/api/bus/roles", payload)
    print(json.dumps(res, ensure_ascii=False, indent=2) if args.json else f"Updated role for {term}")
    return 0


def _cmd_join_cmd(args: argparse.Namespace) -> int:
    res = _api_request("GET", "/lab/api/nodes/join-info")
    if args.json:
        print(json.dumps(res, ensure_ascii=False, indent=2))
        return 0
    print(res.get("jlabCmd") if args.jlab else res.get("bootstrapCmd"))
    return 0


def _cmd_wait(args: argparse.Namespace) -> int:
    target = args.target.strip()
    res = _api_request(
        "POST",
        f"/lab/api/terminal-wait/{urllib.parse.quote(target, safe='')}",
        {"timeout": float(args.timeout), "labeledOnly": bool(args.labeled_only)},
        timeout=float(args.timeout) + 15.0,
    )
    if args.json:
        print(json.dumps(res, ensure_ascii=False, indent=2))
    return int(res.get("exitCode", 0 if res.get("ok") else 1))


def _cmd_events(args: argparse.Namespace) -> int:
    """Stream real-time terminal status, process, and UI events over `/lab/api/agent-events`."""
    base_url, token = _discover_server()
    url = f"{base_url}/lab/api/agent-events"
    headers = {"Accept": "text/event-stream"}
    if token:
        headers["Authorization"] = f"token {token}"
    req = urllib.request.Request(url, headers=headers, method="GET")
    prev_state: dict[str, dict[str, Any]] = {}
    emitted = 0
    limit = int(args.limit or 0)

    def _emit_line(kind: str, term: str, payload: dict[str, Any]) -> bool:
        nonlocal emitted
        now_s = datetime.datetime.now().strftime("%H:%M:%S")
        if args.json:
            print(json.dumps({"time": now_s, "event": kind, "terminal": term, "data": payload}, ensure_ascii=False), flush=True)
        else:
            print(f"{now_s}  {term:<16} {kind:<32} {json.dumps(payload, ensure_ascii=False)}", flush=True)
        emitted += 1
        return limit > 0 and emitted >= limit

    with _open_url(req, timeout=None) as resp:
        cur_event = "message"
        data_lines: list[str] = []
        for raw_b in resp:
            line = raw_b.decode("utf-8", errors="replace").rstrip("\r\n")
            if line == "":
                if data_lines:
                    raw_data = "\n".join(data_lines)
                    try:
                        parsed = json.loads(raw_data)
                    except Exception:
                        parsed = {}
                    if cur_event == "telemetry" and isinstance(parsed, dict):
                        terms = parsed.get("terminals") or {}
                        for tname, info in sorted(terms.items()):
                            if not isinstance(info, dict):
                                continue
                            prev = prev_state.get(tname)
                            hook = info.get("hook") or {}
                            sig = {
                                "state": hook.get("state") or ("running" if info.get("hasActiveChild") else "idle"),
                                "summary": hook.get("summary"),
                                "fg": info.get("foregroundProcess"),
                                "cwd": info.get("cwd"),
                            }
                            if prev is None:
                                prev_state[tname] = sig
                                if args.initial and _emit_line("terminal.snapshot", tname, sig):
                                    return 0
                                continue
                            if sig["state"] != prev.get("state") or sig["summary"] != prev.get("summary"):
                                if _emit_line("terminal.program_status_changed", tname, {"state": sig["state"], "summary": sig["summary"]}):
                                    return 0
                            if sig["fg"] != prev.get("fg"):
                                if _emit_line("terminal.process_changed", tname, {"foregroundProcess": sig["fg"]}):
                                    return 0
                            if sig["cwd"] != prev.get("cwd"):
                                if _emit_line("terminal.cwd_changed", tname, {"cwd": sig["cwd"]}):
                                    return 0
                            prev_state[tname] = sig
                    elif cur_event == "ui_action" and isinstance(parsed, dict):
                        if _emit_line("ui.action", str(parsed.get("terminal") or "-"), parsed):
                            return 0
                cur_event = "message"
                data_lines = []
            elif line.startswith("event:"):
                cur_event = line[6:].strip()
            elif line.startswith("data:"):
                data_lines.append(line[5:].lstrip())
    return 0


def _cmd_restore(args: argparse.Namespace) -> int:
    if args.capture:
        res = _api_request("PUT", "/lab/api/session-restore", {"action": "capture"})
        if args.json:
            print(json.dumps(res, ensure_ascii=False, indent=2))
        else:
            print(f"Captured {len(res.get('sessions') or [])} live session(s) to snapshot.")
        return 0
    if args.list:
        res = _api_request("GET", "/lab/api/session-restore")
        if args.json:
            print(json.dumps(res, ensure_ascii=False, indent=2))
            return 0
        sessions = res.get("sessions") or []
        if not sessions:
            print("No saved sessions in snapshot.")
            return 0
        for s in sessions:
            print(
                f"{str(s.get('name') or ''):<10} cwd={str(s.get('cwd') or '-'):<36} "
                f"agent={str(s.get('agentKind') or '-'):<8} resume={s.get('resumeCmd') or '-'}"
            )
        return 0
    res = _api_request(
        "POST",
        "/lab/api/session-restore",
        {"runResume": bool(args.run_resume)},
    )
    if args.json:
        print(json.dumps(res, ensure_ascii=False, indent=2))
    else:
        items = res.get("restored") or []
        print(f"Restored {len(items)} session(s).")
        for it in items:
            print(f"  {it.get('previousName')} -> {it.get('terminal')} (cwd={it.get('cwd') or '-'}, resumed={it.get('resumedCmd') or '-'})")
    return 0


def _cmd_upload(args: argparse.Namespace) -> int:
    fpath = Path(args.file).expanduser()
    if not fpath.is_file():
        print(f"Error: file not found: {fpath}", file=sys.stderr)
        return 1
    term = _resolve_target_term_name(args.term, args.node)
    base_url, token = _discover_server()
    url = (
        f"{base_url}/lab/api/terminal-upload/{urllib.parse.quote(term, safe='')}?"
        f"filename={urllib.parse.quote(fpath.name, safe='')}"
    )
    headers = {"Content-Type": "application/octet-stream"}
    if token:
        headers["Authorization"] = f"token {token}"
    req = urllib.request.Request(url, data=fpath.read_bytes(), headers=headers, method="POST")
    with _open_url(req, timeout=30.0) as resp:
        res = json.loads(resp.read().decode("utf-8", errors="replace"))
    remote_path = str(res.get("path") or "")
    if args.paste and remote_path:
        _api_request(
            "POST",
            f"/lab/api/terminal-send/{urllib.parse.quote(term, safe='')}",
            {"text": shlex.quote(remote_path) + " ", "enter": False},
        )
    print(json.dumps(res, ensure_ascii=False, indent=2) if args.json else remote_path)
    return 0


def _cmd_agent_config(args: argparse.Namespace) -> int:
    """Configure custom base_url / api_key / model for agents on local or remote nodes."""
    node = (args.node or "local").strip() or "local"
    agents = [a.strip() for part in (args.agents or ["claude"]) for a in part.split(",") if a.strip()]
    if node == "local" and not args.via_hub:
        from jupyterlab.handlers.agent_config import configure_agent_provider

        res = configure_agent_provider(
            agents,
            base_url=args.base_url or "",
            api_key=args.api_key or "",
            model=args.model or "",
            provider_name=args.provider or "",
            wire_api=args.wire_api or "responses",
            clear_api_key_helper=bool(args.clear_helper),
        )
    else:
        res = _api_request(
            "POST",
            "/lab/api/agent-doctor/configure",
            {
                "node": node,
                "agents": agents,
                "baseUrl": args.base_url or "",
                "apiKey": args.api_key or "",
                "model": args.model or "",
                "providerName": args.provider or "",
                "wireApi": args.wire_api or "responses",
                "clearApiKeyHelper": bool(args.clear_helper),
            },
            timeout=25.0,
        )
    if args.json:
        print(json.dumps(res, ensure_ascii=False, indent=2))
        return 0 if res.get("ok") else 1
    for item in res.get("configured") or []:
        if item.get("ok"):
            print(f"  ✓ {item.get('id'):<10} -> {item.get('configPath')} (node={node})")
        else:
            print(f"  ✗ {item.get('id'):<10} -> {item.get('error')}", file=sys.stderr)
    return 0 if res.get("ok") else 1


def _cmd_agent_test(args: argparse.Namespace) -> int:
    """Test custom LLM gateway base_url reachability & /v1/models."""
    from jupyterlab.handlers.agent_config import test_provider_endpoint

    res = test_provider_endpoint(args.base_url, args.api_key or "", protocol=args.protocol or "auto")
    if args.json:
        print(json.dumps(res, ensure_ascii=False, indent=2))
        return 0 if res.get("ok") else 1
    if res.get("ok"):
        print(f"✓ Reachable ({res.get('status')}) in {res.get('latencyMs')}ms — {res.get('modelCount', 0)} model(s) at {res.get('probedUrl')}")
        models = res.get("models") or []
        if models:
            print("  Sample models:", ", ".join(models[:10]))
        return 0
    print(f"✗ Failed ({res.get('status')}) — {res.get('error')}", file=sys.stderr)
    return 1


def _cmd_agent_profile(args: argparse.Namespace) -> int:
    """Manage Orca/Cockpit-Tools multi-account profiles (ls/save/use/push/rm)."""
    from jupyterlab.handlers.agent_config import (
        activate_account_profile_local,
        delete_account_profile,
        list_account_profiles,
        save_account_profile,
    )

    sub = args.profile_action
    if sub == "ls":
        items = list_account_profiles()
        if args.json:
            print(json.dumps({"ok": True, "profiles": items}, ensure_ascii=False, indent=2))
            return 0
        if not items:
            print("No saved account profiles yet. Save one with: jlab agent-cfg profile save claude work")
            return 0
        for p in items:
            meta = " · ".join(
                x
                for x in [p.get("method"), p.get("account"), p.get("model"), p.get("keyPreview"), p.get("baseUrl")]
                if x
            )
            print(f"  {p['id']:<24} {meta}")
        return 0
    if sub == "save":
        res = save_account_profile(args.agent_id, args.name)
    elif sub in ("use", "push"):
        node = (args.node or "local").strip() or "local"
        if node == "local" and sub == "use":
            res = activate_account_profile_local(args.agent_id, args.name)
        else:
            res = _api_request(
                "POST",
                "/lab/api/agent-doctor/profiles",
                {"action": "activate", "agentId": args.agent_id, "name": args.name, "node": node},
                timeout=25.0,
            )
    elif sub == "rm":
        res = delete_account_profile(args.agent_id, args.name)
    else:
        print(f"Unknown profile action: {sub}", file=sys.stderr)
        return 2
    if args.json:
        print(json.dumps(res, ensure_ascii=False, indent=2))
    else:
        print(f"✓ profile {sub}: {args.agent_id}/{args.name}" + (f" -> {args.node}" if getattr(args, 'node', None) else ""))
    return 0 if res.get("ok") else 1


def _cmd_agent_proxy(args: argparse.Namespace) -> int:
    """Inspect, test, or apply proxy / direct-bypass settings on local or remote node."""
    act = args.proxy_action
    node = (args.node or "local").strip() or "local"
    if act == "show":
        if node == "local":
            from jupyterlab.handlers.agent_proxy import inspect_local_proxy

            res = inspect_local_proxy()
        else:
            qs = f"?node={urllib.parse.quote(node, safe='')}"
            res = _api_request("GET", f"/lab/api/agent-doctor/proxy{qs}", timeout=22.0)
    elif act == "test":
        mode = "proxy" if args.url else ("direct" if args.direct else "current")
        if node == "local":
            from jupyterlab.handlers.agent_proxy import test_local_proxy_connectivity

            res = test_local_proxy_connectivity(mode=mode, proxy_url=args.url or "")
        else:
            res = _api_request(
                "POST",
                "/lab/api/agent-doctor/proxy/test",
                {"node": node, "mode": mode, "proxyUrl": args.url or ""},
                timeout=30.0,
            )
    elif act in ("set", "direct", "clear"):
        mode = "proxy" if act == "set" else act
        if node == "local":
            from jupyterlab.handlers.agent_proxy import apply_local_proxy

            res = apply_local_proxy(
                mode=mode,
                http_proxy=args.url or "",
                https_proxy=args.url or "",
                no_proxy=args.no_proxy or "",
            )
        else:
            res = _api_request(
                "POST",
                "/lab/api/agent-doctor/proxy",
                {
                    "node": node,
                    "mode": mode,
                    "httpProxy": args.url or "",
                    "httpsProxy": args.url or "",
                    "noProxy": args.no_proxy or "",
                },
                timeout=25.0,
            )
    else:
        print(f"Unknown proxy action: {act}", file=sys.stderr)
        return 2
    if args.json:
        print(json.dumps(res, ensure_ascii=False, indent=2))
    elif act == "test":
        for item in res.get("results") or []:
            mark = "✓" if item.get("reachable") else "✗"
            print(f"  {mark} {item.get('name')}: {item.get('detail')} ({item.get('latencyMs')}ms)")
    elif act == "show":
        print(f"Host: {node} | mode: {res.get('mode')}")
        env = res.get("env") or {}
        print(f"  env HTTPS_PROXY : {env.get('httpsProxy') or '(unset)'}")
        print(f"  env HTTP_PROXY  : {env.get('httpProxy') or '(unset)'}")
        ports = res.get("discoveredPorts") or []
        if ports:
            print("  discovered ports: " + ", ".join(f"{p['label']} ({p['url']})" for p in ports))
    else:
        print(f"✓ proxy {act} applied on {node}")
    return 0 if res.get("ok") else 1


def _cmd_doctor(args: argparse.Namespace) -> int:
    """Inspect installed AI coding agents, accounts, and masked API keys (local or remote node)."""
    node = (args.node or "local").strip() or "local"
    if node == "local" and not args.via_hub:
        from jupyterlab.handlers.agent_doctor import inspect_agent_environment

        data = inspect_agent_environment(
            include_versions=not args.no_versions,
            node_id="local",
            force_refresh=True,
        )
    else:
        qs = f"?node={urllib.parse.quote(node, safe='')}&refresh={'1' if args.refresh else '0'}&versions={'0' if args.no_versions else '1'}"
        data = _api_request("GET", f"/lab/api/agent-doctor{qs}", timeout=28.0)

    if args.json:
        print(json.dumps(data, ensure_ascii=False, indent=2))
        return 0 if data.get("ok", True) else 1

    host = data.get("host") or {}
    summary = data.get("summary") or {}
    print(
        f"Account : {host.get('user', '?')}@{host.get('hostname', '?')} "
        f"({host.get('os', '?')}/{host.get('arch', '?')})  node={data.get('nodeId', node)}"
    )
    print(
        f"Summary : {summary.get('installed', 0)}/{summary.get('total', 0)} installed · "
        f"{summary.get('ready', 0)} ready · {summary.get('needsAuth', 0)} needs auth · "
        f"{summary.get('mcpConfigured', 0)} MCP wired · "
        f"{summary.get('providersConfigured', 0)} API providers configured"
    )
    print("\nAgents:")
    for a in data.get("agents") or []:
        st = str(a.get("status") or "unknown").upper()
        ver = f"v{a['version']}" if a.get("version") else "-"
        auth = a.get("auth") or {}
        bits: list[str] = []
        if auth.get("method") and auth["method"] != "none":
            bits.append(str(auth["method"]))
        if auth.get("account"):
            bits.append(str(auth["account"]))
        if auth.get("model"):
            bits.append(f"model={auth['model']}")
        if auth.get("keyPreview"):
            bits.append(f"key={auth['keyPreview']}")
        if auth.get("baseUrl"):
            bits.append(f"url={auth['baseUrl']}")
        mcp_tag = " [MCP]" if a.get("mcpConfigured") else ""
        detail = " · ".join(bits) if bits else (a.get("installCmd") if not a.get("installed") else "run login or set API key")
        print(f"  {a.get('id', ''):<10} [{st:<13}] {ver:<10} {detail}{mcp_tag}")

    configured_providers = [p for p in (data.get("providers") or []) if p.get("configured") or p.get("baseUrl")]
    print("\nConfigured API Keys & Providers (masked):")
    if not configured_providers:
        print("  (none detected in environment or agent config files)")
    else:
        for p in configured_providers:
            key_s = p.get("maskedKey") or "(url only)"
            url_s = f"  url={p['baseUrl']}" if p.get("baseUrl") else ""
            src_s = f"  src={p['source']}" if p.get("source") else ""
            print(f"  {p.get('name', p.get('id', '')):<26} {key_s:<18}{url_s}{src_s}")
    return 0


def _cmd_setup(args: argparse.Namespace) -> int:
    """One-click configure OrbitTerm MCP + Skill for installed AI Agent harnesses."""
    from jupyterlab.handlers.harness_setup import (
        configure_harnesses,
        detect_harnesses,
        resolve_jlab_mcp_invocation,
        uninstall_harnesses,
    )

    if args.list:
        cmd, cmd_args = resolve_jlab_mcp_invocation()
        items = detect_harnesses()
        if args.json:
            print(json.dumps({"ok": True, "jlabCommand": [cmd, *cmd_args], "harnesses": items}, ensure_ascii=False, indent=2))
            return 0
        print(f"MCP command: {' '.join([cmd, *cmd_args])}")
        for it in items:
            det = "detected" if it["detected"] else "not-found"
            mcp_s = "MCP:ON " if it["mcpConfigured"] else "MCP:off"
            sk_s = "Skill:ON " if it["skillInstalled"] else "Skill:off"
            print(f"  {it['id']:<10} {it['name']:<20} [{det:<9}] {mcp_s} {sk_s}  ({it['configPath']})")
        return 0

    targets: list[str] | None
    if args.all:
        targets = ["all"]
    elif args.harnesses:
        targets = [t.strip() for part in args.harnesses for t in part.split(",") if t.strip()]
    else:
        targets = ["auto"]

    if args.uninstall:
        res = uninstall_harnesses(targets, remove_skill=not args.keep_skill)
        if args.json:
            print(json.dumps(res, ensure_ascii=False, indent=2))
            return 0 if res.get("ok") else 1
        for r in res.get("removed") or []:
            if r.get("changed"):
                print(f"  removed orbitterm from {r.get('id')}")
        print("Uninstall complete.")
        return 0 if res.get("ok") else 1

    hub_url = None
    token = None
    if args.pin_hub:
        try:
            hub_url, token = _discover_server()
        except Exception as err:
            print(f"Warning: --pin-hub could not discover running Hub ({err}); using auto-discovery.", file=sys.stderr)

    res = configure_harnesses(
        targets,
        install_skill=not args.no_skill,
        hub_url=hub_url,
        token=token,
        dry_run=bool(args.dry_run),
    )
    if args.json:
        print(json.dumps(res, ensure_ascii=False, indent=2))
        return 0 if res.get("ok") else 1

    configured = res.get("configured") or []
    if not configured:
        print("No installed AI Agent harnesses detected automatically. Pass --all or --harnesses claude,agy,codex to configure explicitly.")
        return 0
    prefix = "[dry-run] " if args.dry_run else ""
    for r in configured:
        if r.get("ok"):
            print(f"  {prefix}✓ {r['name']:<20} -> {r['configPath']}")
        else:
            print(f"  {prefix}✗ {r['name']:<20} -> {r.get('error')}", file=sys.stderr)
    if not args.dry_run and not args.no_skill:
        print("  ✓ Installed shared Agent Skill (~/.agents/skills/orbitterm/SKILL.md)")
    print("Restart your Agent CLI/app once to load the 10 `orbitterm_*` MCP tools.")
    return 0 if res.get("ok") else 1


def _cmd_deploy(args: argparse.Namespace) -> int:
    """One-click push deploy a zero-install OrbitTerm Worker (or full OrbitTerm) over SSH."""
    payload: dict[str, Any] = {
        "target": args.target,
        "port": int(args.port),
        "installFull": bool(args.install_full),
    }
    if args.node_id:
        payload["nodeId"] = args.node_id
    if args.name:
        payload["name"] = args.name
    if args.hub:
        payload["hubUrl"] = args.hub
    res = _api_request("POST", "/lab/api/nodes/ssh-deploy", payload, timeout=200.0 if args.install_full else 45.0)
    if args.json:
        print(json.dumps(res, ensure_ascii=False, indent=2))
        return 0 if res.get("ok") else 1
    if not res.get("ok"):
        print(f"Deploy failed: {res.get('error')}", file=sys.stderr)
        if res.get("hint"):
            print(f"Hint: {res['hint']}", file=sys.stderr)
        return 1
    if args.install_full:
        print(f"Installed full OrbitTerm on {args.target}.")
    else:
        status = "ONLINE" if res.get("online") else "started (connecting…)"
        print(f"Deployed zero-install worker '{res.get('nodeId')}' on {args.target} [{status}]")
        if res.get("logPath"):
            print(f"  Remote PID: {res.get('pid')} | Log: {res.get('logPath')}")
    return 0


def _cmd_router(args: argparse.Namespace) -> int:
    """Interact with OrbitSwitch Agent Router (`orbitterm-router/1.0`)."""
    sub = args.router_action

    if sub == "ls":
        params: list[tuple[str, str]] = []
        if args.ready:
            params.append(("ready", "1"))
        if args.agents:
            params.append(("isAgent", "1"))
        if args.kind:
            params.append(("kind", args.kind))
        if args.node:
            params.append(("node", args.node))
        if args.owner:
            params.append(("owner", args.owner))
        for t in args.tag or []:
            params.append(("tag", t))
        q = ("?" + urllib.parse.urlencode(params)) if params else ""
        res = _api_request("GET", f"/lab/api/router/agents{q}")
        if args.json:
            print(json.dumps(res, ensure_ascii=False, indent=2))
            return 0
        agents = res.get("agents") or []
        print(
            f"OrbitSwitch ({res.get('protocol', 'orbitterm-router/1.0')}): "
            f"{res.get('readyAgentsCount', 0)} ready agent(s), "
            f"{res.get('readyShellsCount', 0)} ready shell(s), "
            f"{res.get('totalCount', len(agents))} total"
        )
        for a in agents:
            status = str(a.get("readiness") or "?").upper()
            kind = str(a.get("agentKind") or "shell")
            alias = f" ({a['alias']})" if a.get("alias") else ""
            tags = ",".join(a.get("tags") or [])
            cwd = str(a.get("cwd") or "-")
            lease = f" [leased:{a['lease']['owner']}]" if a.get("lease") else ""
            print(
                f"  [{status:<8}] {a['address']:<24}{alias:<18} kind={kind:<8} tags={tags:<24} cwd={cwd}{lease}"
            )
        return 0

    if sub == "tag":
        payload: dict[str, Any] = {"target": args.target}
        if args.alias is not None:
            payload["alias"] = args.alias
        if args.tags is not None:
            payload["tags"] = [t.strip() for t in args.tags.split(",") if t.strip()]
        if args.kind is not None:
            payload["agentKind"] = args.kind
        if args.ready is not None:
            payload["readyState"] = args.ready
        if args.desc is not None:
            payload["description"] = args.desc
        res = _api_request("POST", "/lab/api/router/register", payload)
        if args.json:
            print(json.dumps(res, ensure_ascii=False, indent=2))
        else:
            reg = res.get("registration") or {}
            print(
                f"Registered {reg.get('address')} alias={reg.get('alias') or '-'} "
                f"kind={reg.get('agentKind') or '-'} tags={','.join(reg.get('tags') or [])}"
            )
        return 0

    if sub == "peer":
        p_act = args.peer_action
        if p_act == "ls":
            res = _api_request("GET", "/lab/api/router/peers")
            if args.json:
                print(json.dumps(res, ensure_ascii=False, indent=2))
                return 0
            peers = res.get("peers") or []
            if not peers:
                print("No federated peers configured.")
                return 0
            for p in peers:
                u = p.get("url") or p.get("shareUrl") or "-"
                print(f"  {p['id']:<16} kind={p['kind']:<5} tags={','.join(p.get('tags') or []):<20} {u}")
            return 0
        if p_act == "add":
            url_str = args.url.strip()
            p_kind = args.kind or ("stap" if "/lab/share/t/" in url_str else "hub")
            payload = {
                "id": args.peer_id,
                "kind": p_kind,
                "url": url_str if p_kind == "hub" else None,
                "shareUrl": url_str if p_kind == "stap" else None,
                "token": args.token or "",
                "alias": args.alias,
                "tags": [t.strip() for t in (args.tags or "").split(",") if t.strip()],
                "description": args.desc or "",
            }
            res = _api_request("POST", "/lab/api/router/peers", payload)
            if args.json:
                print(json.dumps(res, ensure_ascii=False, indent=2))
            else:
                p = res.get("peer") or {}
                print(f"Added federated {p.get('kind')} peer '{p.get('id')}'")
            return 0
        if p_act == "rm":
            res = _api_request("DELETE", f"/lab/api/router/peers/{urllib.parse.quote(args.peer_id, safe='')}")
            print(json.dumps(res, ensure_ascii=False, indent=2) if args.json else f"Removed peer '{args.peer_id}'")
            return 0

    # All remaining subcommands dispatch through `/lab/api/router/operate`.
    op_map = {
        "inspect": "inspect",
        "read": "read",
        "ask": "ask",
        "sibling": "exec_sibling",
        "exec": "exec",
        "send": "send",
        "keys": "keys",
        "approve": "approve",
        "interrupt": "interrupt",
        "claim": "claim",
        "release": "release",
    }
    op = op_map[sub]
    body: dict[str, Any] = {"op": op}
    target = getattr(args, "target", None)
    if target and target != "auto":
        body["target"] = target
    else:
        sel: dict[str, Any] = {"ready": True}
        if getattr(args, "select_kind", None):
            sel["kind"] = args.select_kind
        if getattr(args, "select_node", None):
            sel["node"] = args.select_node
        if getattr(args, "select_tag", None):
            sel["tags"] = [t.strip() for t in args.select_tag.split(",") if t.strip()]
        body["selector"] = sel

    if getattr(args, "owner", None):
        body["owner"] = args.owner
    if getattr(args, "force", False):
        body["force"] = True

    req_timeout = 35.0
    if op == "inspect":
        body["turns"] = int(args.turns)
        body["lines"] = int(args.lines)
    elif op == "read":
        body["lines"] = int(args.lines)
    elif op == "ask":
        body["prompt"] = " ".join(args.prompt)
        body["allowShell"] = bool(args.allow_shell)
        body["autoClaim"] = bool(args.auto_claim)
        if args.wait_idle is not None:
            body["waitIdle"] = float(args.wait_idle)
            body["timeout"] = float(args.timeout)
            req_timeout = float(args.timeout) + 15.0
    elif op == "exec_sibling":
        body["command"] = " ".join(args.cmd).strip()
        if args.alias:
            body["alias"] = args.alias
        if args.wait:
            body["waitSeconds"] = float(args.wait)
            req_timeout = float(args.wait) + 15.0
    elif op == "exec":
        body["command"] = " ".join(args.cmd).strip()
        if args.cwd:
            body["cwd"] = args.cwd
        body["timeout"] = float(args.timeout)
        req_timeout = float(args.timeout) + 15.0
    elif op == "send":
        body["command"] = " ".join(args.cmd)
        body["enter"] = not args.no_enter
    elif op == "keys":
        body["keys"] = list(args.keys)
    elif op == "approve":
        if args.choice:
            body["choice"] = args.choice
    elif op == "interrupt":
        body["useEsc"] = bool(args.esc)
    elif op == "claim":
        body["ttlSeconds"] = float(args.ttl)

    res = _api_request("POST", "/lab/api/router/operate", body, timeout=req_timeout)
    if args.json:
        print(json.dumps(res, ensure_ascii=False, indent=2))
        return 0
    routed = res.get("routedTo") or "-"
    result = res.get("result") if isinstance(res.get("result"), dict) else res
    if op == "inspect":
        print(f"routedTo={routed}")
        _print_context_human(result)
    elif op == "read":
        print(str(result.get("output") or ""))
    elif op == "exec":
        if result.get("stdout"):
            sys.stdout.write(str(result["stdout"]))
        if result.get("stderr"):
            sys.stderr.write(str(result["stderr"]))
        return int(result.get("returncode") or 0)
    elif op == "ask":
        print(f"Asked {routed}")
        if result.get("reply"):
            print(str(result["reply"]))
    elif op == "exec_sibling":
        print(f"Spawned sibling {result.get('siblingAddress')} (cwd={result.get('cwd') or '-'})")
        if result.get("output"):
            print(str(result["output"]))
    elif op == "claim":
        lease = res.get("lease") or {}
        print(f"Claimed {routed} for owner={lease.get('owner')} ({lease.get('remainingSeconds')}s)")
    elif op == "release":
        print(f"Released {routed} (released={res.get('released')})")
    else:
        print(f"OK {op} -> {routed}")
    return 0


def _cmd_mcp(args: argparse.Namespace) -> int:
    """Stdio JSON-RPC 2.0 bridge forwarding MCP requests to OrbitTerm Hub `/lab/api/mcp`."""
    override_url = (args.url or "").strip().rstrip("/")
    override_token = (args.token or "").strip()

    def _resolve_hub() -> tuple[str, str]:
        if override_url:
            return override_url, override_token or os.environ.get("JLAB_TOKEN", "").strip()
        return _discover_server()

    for raw_line in sys.stdin:
        line = raw_line.strip()
        if not line:
            continue
        try:
            msg = json.loads(line)
        except Exception as err:
            err_resp = {
                "jsonrpc": "2.0",
                "id": None,
                "error": {"code": -32700, "message": f"Parse error: {err}"},
            }
            sys.stdout.write(json.dumps(err_resp, ensure_ascii=False) + "\n")
            sys.stdout.flush()
            continue

        req_id = msg.get("id") if isinstance(msg, dict) else None
        is_notification = isinstance(msg, dict) and (
            "id" not in msg or (req_id is None and str(msg.get("method") or "").startswith("notifications/"))
        )
        try:
            base_url, token = _resolve_hub()
            url = f"{base_url}/lab/api/mcp"
            headers = {
                "Content-Type": "application/json",
                "Accept": "application/json",
            }
            if token:
                headers["Authorization"] = f"token {token}"
            req = urllib.request.Request(
                url,
                data=json.dumps(msg, ensure_ascii=False).encode("utf-8"),
                headers=headers,
                method="POST",
            )
            with _open_url(req, timeout=130.0) as resp:
                status = getattr(resp, "status", 200)
                body = resp.read().decode("utf-8", errors="replace").strip()
                if status == 202 or is_notification or not body:
                    continue
                # Ensure compact single-line NDJSON output for stdio MCP transport
                parsed_resp = json.loads(body)
                sys.stdout.write(json.dumps(parsed_resp, ensure_ascii=False) + "\n")
                sys.stdout.flush()
        except Exception as err:
            if is_notification:
                continue
            err_resp = {
                "jsonrpc": "2.0",
                "id": req_id,
                "error": {"code": -32000, "message": f"OrbitTerm Hub MCP error: {err}"},
            }
            sys.stdout.write(json.dumps(err_resp, ensure_ascii=False) + "\n")
            sys.stdout.flush()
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
    if parsed.username or parsed.password:
        raise ValueError("Share URL must not embed credentials")
    if parsed.query or parsed.fragment:
        raise ValueError("Share URL must not include query parameters or fragments")
    host = (parsed.hostname or "").strip().lower()
    if not host:
        raise ValueError("Share URL must include a valid hostname")
    try:
        if ipaddress.ip_address(host).is_link_local:
            raise ValueError("Link-local metadata addresses are not allowed")
    except ValueError as err:
        if "Link-local" in str(err):
            raise
    if ".." in parsed.path.split("/"):
        raise ValueError("Share URL must not contain '..' path traversal segments")
    marker = "/lab/share/t/"
    idx = parsed.path.find(marker)
    if idx < 0:
        raise ValueError("Invalid OrbitTerm share URL (expected /lab/share/t/<token>)")
    prefix = parsed.path[:idx].rstrip("/")
    token = parsed.path[idx + len(marker) :].split("/", 1)[0].strip()
    if not _SHARE_TOKEN_RE.match(token):
        raise ValueError("Invalid share token format in URL")
    api_base = f"{parsed.scheme}://{parsed.netloc}{prefix}/lab/share/api/{token}"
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
        with _GUEST_OPENER.open(req, timeout=timeout) as resp:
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

    if sub_cmd == "context":
        data = _share_api_request(
            share_url,
            "context",
            "GET",
            query=f"?turns={args.turns}&lines={args.lines}",
        )
        if args.json:
            print(json.dumps(data, ensure_ascii=False, indent=2))
            return 0
        _print_context_human(data)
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
        since_digest = ""
        if args.wait_idle is not None:
            try:
                pre = _share_api_request(share_url, "status", "GET", query="?lines=60")
                since_digest = str(pre.get("digest") or "")
            except Exception:
                since_digest = ""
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
            wait_body: dict[str, Any] = {
                "until": "idle",
                "idleSeconds": float(args.wait_idle),
                "timeout": float(args.timeout),
                "requireChange": True,
            }
            if since_digest:
                wait_body["sinceDigest"] = since_digest
            wait_res = _share_api_request(
                share_url,
                "wait",
                "POST",
                wait_body,
                timeout=float(args.timeout) + 10.0,
            )
            if args.json:
                print(json.dumps(wait_res, ensure_ascii=False, indent=2))
            else:
                print(str(wait_res.get("recentOutput") or ""))
            return 0 if wait_res.get("matched") else 124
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
        "run", help="Stream a shell command on a local or remote machine (or spawn a labeled split pane with --label/--split)"
    )
    p_run.add_argument("--node", "-n", default="local", help="Target node ID (default: local)")
    p_run.add_argument("--cwd", default=None, help="Working directory on target machine")
    p_run.add_argument("--label", default=None, help="Spawn a live labeled terminal pane (waitable via `jlab wait <label>`)")
    p_run.add_argument("--split", choices=("below", "right", "tab"), default=None, help="Open the live pane split below/right/tab in OrbitTerm UI")
    p_run.add_argument("--timeout", type=float, default=60.0, help="Command timeout in seconds")
    p_run.add_argument("--http", action="store_true", help="Force HTTP instead of WebSocket streaming")
    p_run.add_argument("cmd", nargs=argparse.REMAINDER, help="Shell command to run")
    p_run.set_defaults(func=_cmd_run)

    p_wait = sub.add_parser(
        "wait", help="Block until a labeled `jlab run` task or terminal finishes and exit with its exit code"
    )
    p_wait.add_argument("target", help="Label or terminal name")
    p_wait.add_argument("--timeout", type=float, default=120.0)
    p_wait.add_argument("--labeled-only", action="store_true", help="Only wait for labeled `jlab run` exit records")
    p_wait.add_argument("--json", action="store_true")
    p_wait.set_defaults(func=_cmd_wait)

    p_events = sub.add_parser(
        "events", help="Stream real-time terminal status, process, and OSC 7501 events"
    )
    p_events.add_argument("--limit", type=int, default=0, help="Stop after N events (0 = stream forever)")
    p_events.add_argument("--initial", action="store_true", help="Emit initial snapshot of all terminals")
    p_events.add_argument("--json", action="store_true")
    p_events.set_defaults(func=_cmd_events)

    p_restore = sub.add_parser(
        "restore", help="Capture or restore saved terminal sessions & trusted Agent resume commands"
    )
    p_restore.add_argument("--capture", action="store_true", help="Capture snapshot of currently running local terminals")
    p_restore.add_argument("--list", action="store_true", help="List saved sessions in the latest snapshot")
    p_restore.add_argument("--run-resume", action="store_true", help="Also execute trusted Agent resume commands (claude/agy/codex)")
    p_restore.add_argument("--json", action="store_true")
    p_restore.set_defaults(func=_cmd_restore)

    p_upload = sub.add_parser(
        "upload", help="Upload any local file to a local or remote terminal host and print its remote path"
    )
    p_upload.add_argument("--term", "-t", required=True, help="Target terminal name or alias")
    p_upload.add_argument("--node", "-n", default=None)
    p_upload.add_argument("--paste", action="store_true", help="Also paste the quoted remote path into the terminal")
    p_upload.add_argument("--json", action="store_true")
    p_upload.add_argument("file", help="Local file path to upload")
    p_upload.set_defaults(func=_cmd_upload)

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

    p_new = sub.add_parser("new", help="Create a new terminal on local or ANY connected Jupyter machine (OrbitTerm or Vanilla)")
    p_new.add_argument("--node", "-n", default="local", help="Target node ID (default: local)")
    p_new.add_argument("--cwd", default=None, help="Initial working directory")
    p_new.add_argument(
        "--sibling-of",
        default=None,
        help="Spawn a clean same-host, same-CWD sibling shell linked to an interactive Agent terminal",
    )
    p_new.add_argument("--alias", default=None, help="Optional semantic alias (e.g. @gpu01/trainer)")
    p_new.add_argument("--cmd", default=None, help="Optional initial command to run in the newly created terminal")
    p_new.add_argument("--wait", type=float, default=0.0, help="Wait N seconds after initial --cmd and print output")
    p_new.add_argument("--json", action="store_true")
    p_new.set_defaults(func=_cmd_new_term)

    p_close = sub.add_parser("close", help="Terminate/close a live terminal on local or any connected Jupyter node")
    p_close.add_argument("term", help="Terminal name, agent://node/term, or @alias")
    p_close.add_argument("--node", "-n", default=None, help="Optional node ID if term is short remote name")
    p_close.add_argument("--json", action="store_true")
    p_close.set_defaults(func=_cmd_close_term)

    p_jup = sub.add_parser(
        "jupyter",
        help="Connect and fully control ANY Jupyter server (OrbitTerm or vanilla stock Jupyter): connect, files, notebooks, kernels",
    )
    j_sub = p_jup.add_subparsers(dest="jupyter_action", required=True)

    p_jc = j_sub.add_parser("connect", help="Connect any Jupyter URL+Token (pasted /lab?token=... URLs supported)")
    p_jc.add_argument("url", help="Jupyter server URL (e.g. http://10.0.0.5:8888/lab?token=...)")
    p_jc.add_argument("--token", default=None, help="Optional token (auto-extracted from URL query if omitted)")
    p_jc.add_argument("--id", dest="node_id", default=None, help="Short node ID")
    p_jc.add_argument("--name", default=None, help="Display label")
    p_jc.add_argument("--json", action="store_true")
    p_jc.set_defaults(func=_cmd_jupyter)

    p_jd = j_sub.add_parser("disconnect", help="Disconnect a registered Jupyter node")
    p_jd.add_argument("node_id")
    p_jd.add_argument("--json", action="store_true")
    p_jd.set_defaults(func=_cmd_jupyter)

    p_jls = j_sub.add_parser("ls", help="List files/directories on local or any connected Jupyter node")
    p_jls.add_argument("path", nargs="?", default="")
    p_jls.add_argument("--node", "-n", default="local")
    p_jls.add_argument("--json", action="store_true")
    p_jls.set_defaults(func=_cmd_jupyter)

    p_jrd = j_sub.add_parser("read", help="Read a file or .ipynb notebook on local or any connected Jupyter node")
    p_jrd.add_argument("path")
    p_jrd.add_argument("--node", "-n", default="local")
    p_jrd.add_argument("--json", action="store_true")
    p_jrd.set_defaults(func=_cmd_jupyter)

    p_jwr = j_sub.add_parser("write", help="Write a file or .ipynb notebook on local or any connected Jupyter node")
    p_jwr.add_argument("path")
    p_jwr.add_argument("content", nargs="?", default=None)
    p_jwr.add_argument("--from-file", default=None, help="Read content from a local file")
    p_jwr.add_argument("--node", "-n", default="local")
    p_jwr.add_argument("--json", action="store_true")
    p_jwr.set_defaults(func=_cmd_jupyter)

    p_jmd = j_sub.add_parser("mkdir", help="Create a directory on local or any connected Jupyter node")
    p_jmd.add_argument("path")
    p_jmd.add_argument("--node", "-n", default="local")
    p_jmd.add_argument("--json", action="store_true")
    p_jmd.set_defaults(func=_cmd_jupyter)

    p_jmv = j_sub.add_parser("mv", help="Rename/move a file or folder on local or any connected Jupyter node")
    p_jmv.add_argument("path")
    p_jmv.add_argument("new_path")
    p_jmv.add_argument("--node", "-n", default="local")
    p_jmv.add_argument("--json", action="store_true")
    p_jmv.set_defaults(func=_cmd_jupyter)

    p_jrm = j_sub.add_parser("rm", help="Delete a file or folder on local or any connected Jupyter node")
    p_jrm.add_argument("path")
    p_jrm.add_argument("--node", "-n", default="local")
    p_jrm.add_argument("--json", action="store_true")
    p_jrm.set_defaults(func=_cmd_jupyter)

    p_jk = j_sub.add_parser("kernel", help="Control Jupyter kernels on local or any connected Jupyter node")
    jk_sub = p_jk.add_subparsers(dest="kernel_action", required=True)
    for k_act, k_help in (
        ("list", "List running kernels & kernelspecs"),
        ("start", "Start a new kernel"),
        ("exec", "Execute code in a kernel"),
        ("interrupt", "Interrupt a kernel"),
        ("restart", "Restart a kernel"),
        ("shutdown", "Shutdown a kernel"),
    ):
        pk = jk_sub.add_parser(k_act, help=k_help)
        pk.add_argument("--node", "-n", default="local")
        pk.add_argument("--kernel", "-k", dest="kernel_id", default=None)
        if k_act in ("start", "exec"):
            pk.add_argument("--name", dest="kernel_name", default=None)
        if k_act == "exec":
            pk.add_argument("code", nargs="?", default=None)
            pk.add_argument("--file", "-f", default=None)
            pk.add_argument("--timeout", type=float, default=60.0)
        pk.add_argument("--json", action="store_true")
        pk.set_defaults(func=_cmd_jupyter)

    p_send = sub.add_parser("send", help="Send a command/text into a live local or remote terminal pane")
    p_send.add_argument("--term", "-t", required=True, help="Terminal name or alias (e.g. '1', 'n__gpu01__1', '@gpu01/trainer')")
    p_send.add_argument("--node", "-n", default=None, help="Optional remote node ID if --term is the short remote name")
    p_send.add_argument("--no-enter", action="store_true", help="Do not append Enter (\\r)")
    p_send.add_argument(
        "--guard",
        choices=("auto", "shell", "agent"),
        default="auto",
        help="Foreground Guard: 'shell' blocks writes if an interactive Agent is running; 'agent' requires an Agent",
    )
    p_send.add_argument(
        "--to-agent",
        action="store_true",
        help="Shortcut for --guard agent (explicitly message an interactive Agent)",
    )
    p_send.add_argument("text", nargs=argparse.REMAINDER, help="Text/command to send")
    p_send.set_defaults(func=_cmd_send)

    p_context = sub.add_parser(
        "context",
        help="Read-only extract a local or remote terminal's CWD, Git diff, screen tail & inner Agent transcript",
    )
    p_context.add_argument("term", help="Terminal name or alias (e.g. '1' or 'n__gpu01__1')")
    p_context.add_argument("--node", "-n", default=None, help="Optional remote node ID")
    p_context.add_argument("--turns", type=int, default=8, help="Recent Agent transcript turns (default: 8)")
    p_context.add_argument("--lines", "-l", type=int, default=50, help="Recent screen tail lines (default: 50)")
    p_context.add_argument("--json", action="store_true", help="Print structured JSON")
    p_context.set_defaults(func=_cmd_context)

    p_sibling = sub.add_parser(
        "sibling",
        help="Spawn a clean Shell PTY on the same host & CWD as an Agent terminal (never touches the Agent's PTY)",
    )
    p_sibling.add_argument("source", help="Source terminal name or alias (e.g. 'n__gpu01__1')")
    p_sibling.add_argument("--node", "-n", default=None, help="Optional remote node ID")
    p_sibling.add_argument("--alias", default=None, help="Semantic alias for the new sibling shell (e.g. @gpu01/train)")
    p_sibling.add_argument("--no-enter", action="store_true", help="Do not press Enter after command")
    p_sibling.add_argument("--json", action="store_true")
    p_sibling.add_argument("command", nargs="*", help="Optional shell command to run in the sibling shell")
    p_sibling.set_defaults(func=_cmd_sibling)

    p_msg = sub.add_parser("msg", help="Out-of-band cross-machine terminal mailbox (never pollutes PTY screens)")
    msg_sub = p_msg.add_subparsers(dest="msg_action", required=True)
    p_msg_send = msg_sub.add_parser("send", help="Send a structured message to a terminal/alias or '*'")
    p_msg_send.add_argument("to", help="Target terminal, alias, or '*'")
    p_msg_send.add_argument("--topic", default="default", help="Message topic")
    p_msg_send.add_argument("--from", dest="sender", default=None, help="Sender identifier")
    p_msg_send.add_argument("--json-data", default=None, help="Optional structured JSON payload")
    p_msg_send.add_argument("--json", action="store_true")
    p_msg_send.add_argument("text", nargs="*", help="Message text")
    p_msg_send.set_defaults(func=_cmd_msg)

    p_msg_recv = msg_sub.add_parser("recv", help="Read or long-poll wait for out-of-band messages")
    p_msg_recv.add_argument("--to", default=None, help="Inbox target (defaults to current terminal or '*' for all)")
    p_msg_recv.add_argument("--topic", default=None, help="Optional glob topic filter (e.g. 'train.*')")
    p_msg_recv.add_argument("--since", type=int, default=0, help="Only return messages with id > since")
    p_msg_recv.add_argument("--limit", type=int, default=50)
    p_msg_recv.add_argument("--wait", type=float, default=0.0, help="Long-poll wait seconds (0..120)")
    p_msg_recv.add_argument("--json", action="store_true")
    p_msg_recv.set_defaults(func=_cmd_msg)

    p_emit = sub.add_parser("emit", help="Emit a cross-machine lifecycle/training event (e.g. train.done, train.oom)")
    p_emit.add_argument("event_type", help="Event name (e.g. train.done)")
    p_emit.add_argument("--data", default=None, help="Optional JSON data payload")
    p_emit.add_argument("--source", default=None, help="Optional source identifier")
    p_emit.add_argument("--json", action="store_true")
    p_emit.set_defaults(func=_cmd_emit)

    p_wait_ev = sub.add_parser("wait-event", help="Wait for a matching cross-machine event (glob pattern)")
    p_wait_ev.add_argument("pattern", nargs="?", default="*", help="Glob event pattern (e.g. 'train.*')")
    p_wait_ev.add_argument("--since", type=int, default=0)
    p_wait_ev.add_argument("--wait", type=float, default=30.0, help="Wait timeout seconds (default: 30)")
    p_wait_ev.add_argument("--limit", type=int, default=20)
    p_wait_ev.add_argument("--json", action="store_true")
    p_wait_ev.set_defaults(func=_cmd_wait_event)

    p_ctx = sub.add_parser("ctx", help="Cross-machine shared context KV blackboard")
    ctx_sub = p_ctx.add_subparsers(dest="ctx_action", required=True)
    p_ctx_set = ctx_sub.add_parser("set", help="Set a blackboard key")
    p_ctx_set.add_argument("key")
    p_ctx_set.add_argument("value")
    p_ctx_set.add_argument("--as-json", action="store_true", help="Parse value as JSON")
    p_ctx_set.add_argument("--ttl", type=float, default=0.0, help="Optional TTL in seconds")
    p_ctx_set.add_argument("--by", default=None)
    p_ctx_set.add_argument("--json", action="store_true")
    p_ctx_set.set_defaults(func=_cmd_ctx)

    p_ctx_get = ctx_sub.add_parser("get", help="Get a blackboard key")
    p_ctx_get.add_argument("key")
    p_ctx_get.add_argument("--json", action="store_true")
    p_ctx_get.set_defaults(func=_cmd_ctx)

    p_ctx_list = ctx_sub.add_parser("list", help="List blackboard keys")
    p_ctx_list.add_argument("--prefix", default="")
    p_ctx_list.add_argument("--json", action="store_true")
    p_ctx_list.set_defaults(func=_cmd_ctx)

    p_ctx_del = ctx_sub.add_parser("del", help="Delete a blackboard key")
    p_ctx_del.add_argument("key")
    p_ctx_del.set_defaults(func=_cmd_ctx)

    p_role = sub.add_parser("role", help="Bind or list semantic terminal roles & aliases")
    p_role.add_argument("term", nargs="?", default=None, help="Terminal name (omit to list all)")
    p_role.add_argument("--node", "-n", default=None)
    p_role.add_argument("--role", choices=("shell", "agent", "exec", "observer"), default=None)
    p_role.add_argument("--alias", default=None, help="Semantic alias (e.g. @gpu01/trainer)")
    p_role.add_argument("--json", action="store_true")
    p_role.set_defaults(func=_cmd_role)

    p_join = sub.add_parser("join-cmd", help="Print a ready-to-paste command to join another machine to this Hub")
    p_join.add_argument("--jlab", action="store_true", help="Print short `jlab agent` command instead of zero-install curl|bash")
    p_join.add_argument("--json", action="store_true")
    p_join.set_defaults(func=_cmd_join_cmd)

    p_doctor = sub.add_parser(
        "doctor",
        help="Detect installed AI agents, active accounts/subscriptions, and masked API keys on local or remote nodes",
    )
    p_doctor.add_argument("--node", "-n", default="local", help="Target nodeId or 'local' (default: local)")
    p_doctor.add_argument("--via-hub", action="store_true", help="Query Hub API even for local node")
    p_doctor.add_argument("--refresh", action="store_true", help="Force fresh scan bypassing cache")
    p_doctor.add_argument("--no-versions", action="store_true", help="Skip CLI --version probes for faster scan")
    p_doctor.add_argument("--json", action="store_true")
    p_doctor.set_defaults(func=_cmd_doctor)

    p_acfg = sub.add_parser(
        "agent-cfg",
        help="Configure custom base_url / api_key / model, test endpoints, or switch multi-account profiles",
    )
    acfg_sub = p_acfg.add_subparsers(dest="acfg_cmd", required=True)

    p_ac_set = acfg_sub.add_parser("set", help="Set base_url / api_key / model for one or more agents")
    p_ac_set.add_argument("agents", nargs="+", help="Agent IDs: claude, codex, opencode, gemini, aider, or all")
    p_ac_set.add_argument("--base-url", default="", help="Custom OpenAI/Anthropic/OneAPI gateway base URL")
    p_ac_set.add_argument("--api-key", default="", help="API key or bearer token")
    p_ac_set.add_argument("--model", default="", help="Default model name")
    p_ac_set.add_argument("--provider", default="", help="Provider slug for Codex/OpenCode (e.g. oneapi)")
    p_ac_set.add_argument("--wire-api", default="responses", choices=["responses", "chat"])
    p_ac_set.add_argument("--clear-helper", action="store_true", help="Remove apiKeyHelper in Claude settings")
    p_ac_set.add_argument("--node", "-n", default="local", help="Target nodeId or 'local'")
    p_ac_set.add_argument("--via-hub", action="store_true")
    p_ac_set.add_argument("--json", action="store_true")
    p_ac_set.set_defaults(func=_cmd_agent_config)

    p_ac_test = acfg_sub.add_parser("test", help="Test a custom base_url endpoint (/v1/models)")
    p_ac_test.add_argument("--base-url", required=True)
    p_ac_test.add_argument("--api-key", default="")
    p_ac_test.add_argument("--protocol", default="auto", choices=["auto", "openai", "anthropic"])
    p_ac_test.add_argument("--json", action="store_true")
    p_ac_test.set_defaults(func=_cmd_agent_test)

    p_ac_prof = acfg_sub.add_parser("profile", help="Save, hot-swap, or push multi-account profiles")
    p_ac_prof.add_argument("profile_action", choices=["ls", "save", "use", "push", "rm"])
    p_ac_prof.add_argument("agent_id", nargs="?", default="")
    p_ac_prof.add_argument("name", nargs="?", default="")
    p_ac_prof.add_argument("--node", "-n", default="local")
    p_ac_prof.add_argument("--json", action="store_true")
    p_ac_prof.set_defaults(func=_cmd_agent_profile)

    p_ac_proxy = acfg_sub.add_parser("proxy", help="Inspect, test, or apply HTTP/HTTPS/SOCKS proxy or direct bypass")
    p_ac_proxy.add_argument("proxy_action", choices=["show", "set", "direct", "clear", "test"])
    p_ac_proxy.add_argument("--url", default="", help="Proxy URL (e.g. http://127.0.0.1:7890)")
    p_ac_proxy.add_argument("--no-proxy", default="", help="Comma-separated NO_PROXY list")
    p_ac_proxy.add_argument("--direct", action="store_true", help="For test: bypass current env proxy")
    p_ac_proxy.add_argument("--node", "-n", default="local")
    p_ac_proxy.add_argument("--json", action="store_true")
    p_ac_proxy.set_defaults(func=_cmd_agent_proxy)

    p_setup = sub.add_parser(
        "setup",
        help="One-click configure OrbitTerm MCP + Skill for Claude Code, Codex, Antigravity (agy), Cursor, Gemini CLI, OpenCode",
    )
    p_setup.add_argument("--harnesses", "-H", action="append", default=None, help="Comma-separated harness IDs (claude,codex,agy,cursor,gemini,opencode)")
    p_setup.add_argument("--all", action="store_true", help="Configure all supported harnesses even if not yet detected")
    p_setup.add_argument("--list", action="store_true", help="Show detection and MCP/Skill configuration status")
    p_setup.add_argument("--uninstall", action="store_true", help="Remove OrbitTerm MCP entries and Skill files")
    p_setup.add_argument("--no-skill", action="store_true", help="Configure MCP only without writing SKILL.md")
    p_setup.add_argument("--keep-skill", action="store_true", help="Keep SKILL.md when using --uninstall")
    p_setup.add_argument("--pin-hub", action="store_true", help="Pin current Hub URL/token in MCP args (default: auto-discover)")
    p_setup.add_argument("--dry-run", action="store_true", help="Preview targets without writing files")
    p_setup.add_argument("--json", action="store_true")
    p_setup.set_defaults(func=_cmd_setup)

    p_deploy = sub.add_parser(
        "deploy",
        help="One-click SSH push deploy a zero-install worker connector (or full OrbitTerm) to another machine",
    )
    p_deploy.add_argument("target", help="SSH target (e.g. user@10.0.0.5 or an ~/.ssh/config alias)")
    p_deploy.add_argument("--port", "-p", type=int, default=22, help="SSH port (default: 22)")
    p_deploy.add_argument("--id", dest="node_id", default=None, help="Custom node ID (default: remote hostname)")
    p_deploy.add_argument("--name", default=None, help="Display name in OrbitTerm sidebar")
    p_deploy.add_argument("--hub", default=None, help="Override Hub URL reachable from the remote machine")
    p_deploy.add_argument("--install-full", action="store_true", help="Install full OrbitTerm + auto-configure remote harnesses instead of worker-only")
    p_deploy.add_argument("--json", action="store_true")
    p_deploy.set_defaults(func=_cmd_deploy)

    p_router = sub.add_parser(
        "router",
        help="OrbitSwitch Agent Router (`orbitterm-router/1.0`): discover all ready Agents & operate via unified protocol",
    )
    r_sub = p_router.add_subparsers(dest="router_action", required=True)

    p_r_ls = r_sub.add_parser("ls", help="Discover all reachable Agents & terminals across local, cluster nodes, peer Hubs & STAP links")
    p_r_ls.add_argument("--ready", action="store_true", help="Only show ready routes")
    p_r_ls.add_argument("--agents", action="store_true", help="Only show interactive/registered Agents (exclude plain shells)")
    p_r_ls.add_argument("--kind", default=None, help="Filter by agentKind (claude, codex, agy, gemini, shell)")
    p_r_ls.add_argument("--tag", action="append", default=None, help="Filter by capability tag (repeatable)")
    p_r_ls.add_argument("--node", default=None, help="Filter by nodeId or source (local, gpu01, stap, peer)")
    p_r_ls.add_argument("--owner", default=None, help="Orchestrator ID for lease awareness")
    p_r_ls.add_argument("--json", action="store_true")
    p_r_ls.set_defaults(func=_cmd_router)

    p_r_ins = r_sub.add_parser("inspect", help="Read-only context inspection via router (zero PTY writes)")
    p_r_ins.add_argument("target", help="Route address (`agent://...`), terminal, `@alias`, or `auto`")
    p_r_ins.add_argument("--turns", type=int, default=8)
    p_r_ins.add_argument("--lines", type=int, default=50)
    p_r_ins.add_argument("--select-kind", default=None)
    p_r_ins.add_argument("--select-tag", default=None)
    p_r_ins.add_argument("--select-node", default=None)
    p_r_ins.add_argument("--json", action="store_true")
    p_r_ins.set_defaults(func=_cmd_router)

    p_r_rd = r_sub.add_parser("read", help="Read clean output tail via router")
    p_r_rd.add_argument("target")
    p_r_rd.add_argument("--lines", "-l", type=int, default=60)
    p_r_rd.add_argument("--json", action="store_true")
    p_r_rd.set_defaults(func=_cmd_router)

    p_r_ask = r_sub.add_parser("ask", help="Send prompt to a ready Agent (use target `auto` with --select-* for dynamic routing)")
    p_r_ask.add_argument("target", help="Route address, `@alias`, terminal, or `auto`")
    p_r_ask.add_argument("--select-kind", default=None)
    p_r_ask.add_argument("--select-tag", default=None)
    p_r_ask.add_argument("--select-node", default=None)
    p_r_ask.add_argument("--wait-idle", type=float, default=None, help="Wait N idle seconds and capture reply")
    p_r_ask.add_argument("--timeout", type=float, default=30.0)
    p_r_ask.add_argument("--owner", default=None)
    p_r_ask.add_argument("--auto-claim", action="store_true")
    p_r_ask.add_argument("--allow-shell", action="store_true")
    p_r_ask.add_argument("--force", action="store_true")
    p_r_ask.add_argument("--json", action="store_true")
    p_r_ask.add_argument("prompt", nargs="+")
    p_r_ask.set_defaults(func=_cmd_router)

    p_r_sib = r_sub.add_parser("sibling", help="Spawn a clean sibling shell in target Agent's host & CWD without touching its PTY")
    p_r_sib.add_argument("target")
    p_r_sib.add_argument("--alias", default=None)
    p_r_sib.add_argument("--wait", type=float, default=0.0)
    p_r_sib.add_argument("--owner", default=None)
    p_r_sib.add_argument("--force", action="store_true")
    p_r_sib.add_argument("--json", action="store_true")
    p_r_sib.add_argument("cmd", nargs="*")
    p_r_sib.set_defaults(func=_cmd_router)

    p_r_ex = r_sub.add_parser("exec", help="Run a one-shot command on the routed Agent's host & CWD")
    p_r_ex.add_argument("target")
    p_r_ex.add_argument("--cwd", default=None)
    p_r_ex.add_argument("--timeout", type=float, default=60.0)
    p_r_ex.add_argument("--owner", default=None)
    p_r_ex.add_argument("--force", action="store_true")
    p_r_ex.add_argument("--json", action="store_true")
    p_r_ex.add_argument("cmd", nargs="+")
    p_r_ex.set_defaults(func=_cmd_router)

    p_r_send = r_sub.add_parser("send", help="Send a shell command to a shell route (Foreground Guard protected)")
    p_r_send.add_argument("target")
    p_r_send.add_argument("--no-enter", action="store_true")
    p_r_send.add_argument("--owner", default=None)
    p_r_send.add_argument("--force", action="store_true")
    p_r_send.add_argument("--json", action="store_true")
    p_r_send.add_argument("cmd", nargs="+")
    p_r_send.set_defaults(func=_cmd_router)

    p_r_keys = r_sub.add_parser("keys", help="Send named control keys (ctrl+c, esc, up, down, enter)")
    p_r_keys.add_argument("target")
    p_r_keys.add_argument("--owner", default=None)
    p_r_keys.add_argument("--force", action="store_true")
    p_r_keys.add_argument("--json", action="store_true")
    p_r_keys.add_argument("keys", nargs="+")
    p_r_keys.set_defaults(func=_cmd_router)

    p_r_app = r_sub.add_parser("approve", help="Approve a waiting Agent prompt")
    p_r_app.add_argument("target")
    p_r_app.add_argument("--choice", default=None, help="Optional choice key before Enter (e.g. y)")
    p_r_app.add_argument("--owner", default=None)
    p_r_app.add_argument("--force", action="store_true")
    p_r_app.add_argument("--json", action="store_true")
    p_r_app.set_defaults(func=_cmd_router)

    p_r_int = r_sub.add_parser("interrupt", help="Interrupt a busy Agent (Ctrl+C or Esc)")
    p_r_int.add_argument("target")
    p_r_int.add_argument("--esc", action="store_true")
    p_r_int.add_argument("--owner", default=None)
    p_r_int.add_argument("--force", action="store_true")
    p_r_int.add_argument("--json", action="store_true")
    p_r_int.set_defaults(func=_cmd_router)

    p_r_cl = r_sub.add_parser("claim", help="Acquire an exclusive TTL lease lock on a route")
    p_r_cl.add_argument("target")
    p_r_cl.add_argument("--owner", required=True)
    p_r_cl.add_argument("--ttl", type=float, default=120.0)
    p_r_cl.add_argument("--json", action="store_true")
    p_r_cl.set_defaults(func=_cmd_router)

    p_r_rel = r_sub.add_parser("release", help="Release a lease lock on a route")
    p_r_rel.add_argument("target")
    p_r_rel.add_argument("--owner", default=None)
    p_r_rel.add_argument("--force", action="store_true")
    p_r_rel.add_argument("--json", action="store_true")
    p_r_rel.set_defaults(func=_cmd_router)

    p_r_tag = r_sub.add_parser("tag", help="Register capability tags, alias, kind, or readiness override for a route")
    p_r_tag.add_argument("target")
    p_r_tag.add_argument("--alias", default=None)
    p_r_tag.add_argument("--tags", default=None, help="Comma-separated capability tags (e.g. gpu,pytorch)")
    p_r_tag.add_argument("--kind", default=None, help="Agent kind override")
    p_r_tag.add_argument("--ready", choices=("auto", "ready", "busy", "waiting", "error"), default=None)
    p_r_tag.add_argument("--desc", default=None)
    p_r_tag.add_argument("--json", action="store_true")
    p_r_tag.set_defaults(func=_cmd_router)

    p_r_peer = r_sub.add_parser("peer", help="Manage federated peer OrbitTerm Hubs and STAP share URLs")
    rp_sub = p_r_peer.add_subparsers(dest="peer_action", required=True)
    p_rp_ls = rp_sub.add_parser("ls", help="List federated peers")
    p_rp_ls.add_argument("--json", action="store_true")
    p_rp_ls.set_defaults(func=_cmd_router)
    p_rp_add = rp_sub.add_parser("add", help="Add a peer Hub or STAP share link")
    p_rp_add.add_argument("peer_id")
    p_rp_add.add_argument("url", help="Peer Hub URL or STAP share URL (/lab/share/t/<token>)")
    p_rp_add.add_argument("--kind", choices=("hub", "stap"), default=None)
    p_rp_add.add_argument("--token", default="")
    p_rp_add.add_argument("--tags", default="")
    p_rp_add.add_argument("--alias", default=None)
    p_rp_add.add_argument("--desc", default="")
    p_rp_add.add_argument("--json", action="store_true")
    p_rp_add.set_defaults(func=_cmd_router)
    p_rp_rm = rp_sub.add_parser("rm", help="Remove a federated peer")
    p_rp_rm.add_argument("peer_id")
    p_rp_rm.add_argument("--json", action="store_true")
    p_rp_rm.set_defaults(func=_cmd_router)

    p_mcp = sub.add_parser(
        "mcp",
        help="Run the OrbitTerm MCP server over stdio (bridges to Hub /lab/api/mcp for agy/claude/codex)",
    )
    p_mcp.add_argument("--url", default=None, help="Optional OrbitTerm Hub URL (auto-discovered if omitted)")
    p_mcp.add_argument("--token", default=None, help="Optional Hub token (auto-discovered if omitted)")
    p_mcp.set_defaults(func=_cmd_mcp)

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

    p_g_ctx = guest_sub.add_parser("context", help="Read-only extract Agent context (CWD, Git diff, transcript turns) without touching PTY")
    p_g_ctx.add_argument("url", help="Shared terminal URL")
    p_g_ctx.add_argument("--turns", type=int, default=8)
    p_g_ctx.add_argument("--lines", "-l", type=int, default=50)
    p_g_ctx.add_argument("--json", action="store_true")
    p_g_ctx.set_defaults(func=_cmd_guest)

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
