"""Lightweight `jlab` CLI for Agent terminals running inside OrbitTerm / JupyterLab.

Enables CLI agents (`agy`, Claude Code, Codex, Gemini CLI) and users to:
- `jlab nodes` — list, add, remove, or Ray-discover remote HTTP OrbitTerm machines
- `jlab run --node <id> "<cmd>"` — execute commands on remote machines over HTTP (no SSH)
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
import json
import os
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
        state = f"ONLINE {n.get('latencyMs', 0)}ms" if n.get("online") else f"OFFLINE ({n.get('error') or 'unreachable'})"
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
            f"{n['id']:<14} {n['name']:<18} {n['url']:<28} {state:<18} terms={n.get('terminalCount', 0)}{hw}"
        )
    return 0


def _cmd_run(args: argparse.Namespace) -> int:
    command = " ".join(args.cmd).strip()
    if not command:
        print("Error: command is required.", file=sys.stderr)
        return 1
    res = _api_request(
        "POST",
        "/lab/api/exec",
        {
            "node": args.node or "local",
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

    p_run = sub.add_parser("run", help="Run a shell command on a local or remote machine over HTTP (no SSH)")
    p_run.add_argument("--node", "-n", default="local", help="Target node ID (default: local)")
    p_run.add_argument("--cwd", default=None, help="Working directory on target machine")
    p_run.add_argument("--timeout", type=float, default=60.0, help="Command timeout in seconds")
    p_run.add_argument("cmd", nargs=argparse.REMAINDER, help="Shell command to run")
    p_run.set_defaults(func=_cmd_run)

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

    args = parser.parse_args(argv)
    try:
        return int(args.func(args))
    except Exception as err:
        print(f"jlab error: {err}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
