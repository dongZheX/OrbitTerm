"""Lightweight `jlab` CLI for Agent terminals running inside JupyterLab.

Enables CLI agents (Claude Code, Codex, Gemini CLI) and users to:
- `jlab open <file>` — pop open Markdown, HTML, images, PDFs, or notebooks in a side split pane
- `jlab diff [dir]` — open the interactive Visual Git Diff panel right beside the terminal
- `jlab status <running|waiting|done|error|idle> [summary...]` — push semantic Agent state
- `jlab notify <message...>` — flag this terminal as waiting for human attention
- `jlab kernels` — list active Jupyter kernels with connection files
- `jlab exec --kernel <id-prefix> "<code>"` — run Python directly inside a live persistent kernel
"""

from __future__ import annotations

import argparse
import json
import os
import sys
import urllib.error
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
) -> dict[str, Any]:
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
        with urllib.request.urlopen(req, timeout=10) as resp:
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

    args = parser.parse_args(argv)
    try:
        return int(args.func(args))
    except Exception as err:
        print(f"jlab error: {err}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
