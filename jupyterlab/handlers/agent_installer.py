# Copyright (c) Jupyter Development Team.
# Distributed under the terms of the Modified BSD License.
"""Silent background multi-node Coding-Agent installer for OrbitTerm Agent Studio.

Runs canonical harness installation commands across `local` and any connected
remote cluster / Jupyter node (over http, ws-forward, ws-tunnel, or Vanilla
Jupyter Contents API) WITHOUT spawning interactive terminal tabs.

Security guarantees:
- Only canonical harness IDs in `INSTALL_CATALOG` are accepted (never arbitrary shell).
- Proxy credentials are delivered via temp JSON over Contents API (never argv)
  and redacted before storing in job logs.
- Multi-node / remote broadcasts respect Router/Hub authority (`launch_defaults`).
"""

from __future__ import annotations

import asyncio
import json
import os
import re
import secrets
import shutil
import subprocess
import time
from pathlib import Path
from typing import Any

from jupyter_server.auth.decorator import authorized
from jupyter_server.base.handlers import APIHandler
from tornado import web

from .agent_config import _run_secure_remote_payload
from .agent_doctor import invalidate_remote_doctor_cache
from .agent_proxy import load_proxy_presets, mask_proxy_url
from .launch_defaults import get_launch_defaults

agent_install_path = r"/lab/api/agent-doctor/install"

INSTALL_CATALOG: list[dict[str, Any]] = [
    {
        "id": "claude",
        "name": "Claude Code",
        "clis": ["claude"],
        "extras": [".local/bin/claude", ".claude/local/claude"],
        "installCmd": "npm install -g @anthropic-ai/claude-code",
    },
    {
        "id": "codex",
        "name": "OpenAI Codex",
        "clis": ["codex"],
        "extras": [".local/bin/codex"],
        "installCmd": "npm install -g @openai/codex",
    },
    {
        "id": "agy",
        "name": "Antigravity (agy)",
        "clis": ["agy"],
        "extras": [".gemini/antigravity-cli/bin/agy", ".local/bin/agy"],
        "installCmd": "curl -fsSL https://antigravity.google/cli/install.sh | bash",
    },
    {
        "id": "gemini",
        "name": "Gemini CLI",
        "clis": ["gemini"],
        "extras": [".local/bin/gemini"],
        "installCmd": "npm install -g @google/gemini-cli",
    },
    {
        "id": "cursor",
        "name": "Cursor",
        "clis": ["cursor-agent", "cursor"],
        "extras": [".local/bin/cursor-agent"],
        "installCmd": "curl https://cursor.com/install -fsS | bash",
    },
    {
        "id": "opencode",
        "name": "OpenCode",
        "clis": ["opencode"],
        "extras": [".opencode/bin/opencode", ".local/bin/opencode"],
        "installCmd": "curl -fsSL https://opencode.ai/install | bash",
    },
    {
        "id": "aider",
        "name": "Aider",
        "clis": ["aider"],
        "extras": [".local/bin/aider"],
        "installCmd": "command -v uv >/dev/null 2>&1 && uv tool install aider-chat || pip install --user aider-chat",
    },
    {
        "id": "copilot",
        "name": "GitHub Copilot CLI",
        "clis": ["copilot"],
        "extras": [".local/bin/copilot"],
        "installCmd": "npm install -g @github/copilot",
    },
]

_CATALOG_MAP: dict[str, dict[str, Any]] = {x["id"]: x for x in INSTALL_CATALOG}
_MAX_JOBS = 20
_MAX_LOG_CHARS = 6000
_INSTALL_TIMEOUT_SEC = 180.0
_MAX_CONCURRENT_NODES = 4

_JOBS: dict[str, dict[str, Any]] = {}
_JOBS_ORDER: list[str] = []
_JOB_TASKS: set[asyncio.Task[Any]] = set()

# Remote silent non-interactive installer (payload via Contents JSON, never argv).
_REMOTE_INSTALL_SCRIPT = r"""
import json, os, re, shutil, subprocess, sys, time
from pathlib import Path

payload = json.loads(Path(sys.argv[1]).read_text(encoding="utf-8"))
h = Path.home()
env = os.environ.copy()
extra_bins = [
    str(h / ".local" / "bin"),
    str(h / ".gemini" / "antigravity-cli" / "bin"),
    str(h / ".opencode" / "bin"),
    str(h / ".claude" / "local"),
    str(h / ".cargo" / "bin"),
    "/opt/homebrew/bin",
    "/usr/local/bin",
]
cur_path = env.get("PATH") or ""
env["PATH"] = ":".join([p for p in extra_bins if p not in cur_path.split(":")] + [cur_path])
env["CI"] = "1"
env["NPM_CONFIG_YES"] = "true"
env["DEBIAN_FRONTEND"] = "noninteractive"

pm = str(payload.get("proxyMode") or "inherit")
purl = str(payload.get("proxyUrl") or "").strip()
no_proxy = str(payload.get("noProxy") or "").strip()
if pm == "direct":
    for k in ("HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"):
        env.pop(k, None)
elif pm == "proxy" and purl:
    for k in ("HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy"):
        env[k] = purl
    if no_proxy:
        env["NO_PROXY"] = no_proxy
        env["no_proxy"] = no_proxy

def find_cli(clis, extras):
    for n in clis:
        f = shutil.which(n, path=env.get("PATH"))
        if f:
            return f
    for rel in extras:
        p = h / rel
        if p.is_file() and os.access(p, os.X_OK):
            return str(p)
    return None

def get_ver(cp):
    if not cp:
        return None
    try:
        r = subprocess.run([cp, "--version"], env=env, stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=2.0)
        line = ((r.stdout or r.stderr) or "").strip().splitlines()[0].strip()
        m = re.search(r"(\d+\.\d+(?:\.\d+[^\s,]*)?)", line)
        return m.group(1) if m else line[:32]
    except Exception:
        return None

def redact(txt):
    if purl and "@" in purl:
        txt = txt.replace(purl, "[PROXY_REDACTED]")
    return re.sub(r"(https?|socks5h?)://[^/\s:@]+:[^/\s@]+@", r"\1://***:***@", txt)

def emit(obj):
    print("__OT_CFG_START__" + json.dumps(obj, ensure_ascii=False) + "__OT_CFG_END__")

clis = payload.get("clis") or []
extras = payload.get("extras") or []
skip_existing = bool(payload.get("skipExisting", True))
cmd = str(payload.get("installCmd") or "").strip()
timeout_sec = float(payload.get("timeout") or 170.0)
t0 = time.monotonic()

existing = find_cli(clis, extras)
if existing and skip_existing:
    emit({
        "ok": True,
        "status": "skipped",
        "exitCode": 0,
        "cliPath": existing,
        "version": get_ver(existing),
        "logTail": f"Already installed at {existing}",
        "durationMs": int((time.monotonic() - t0) * 1000),
    })
    sys.exit(0)

try:
    proc = subprocess.run(
        ["/bin/bash", "-lc", cmd],
        env=env,
        stdin=subprocess.DEVNULL,
        capture_output=True,
        text=True,
        timeout=timeout_sec,
    )
    out = redact(((proc.stdout or "") + ("\n" if proc.stdout and proc.stderr else "") + (proc.stderr or "")).strip())
    tail = out[-5000:]
    found = find_cli(clis, extras)
    ok = (proc.returncode == 0) and bool(found or existing)
    if proc.returncode == 0 and not found:
        ok = True
    emit({
        "ok": ok,
        "status": "installed" if ok else "failed",
        "exitCode": proc.returncode,
        "cliPath": found,
        "version": get_ver(found) if found else None,
        "logTail": tail or (f"Exited with code {proc.returncode}"),
        "durationMs": int((time.monotonic() - t0) * 1000),
    })
except subprocess.TimeoutExpired as err:
    emit({
        "ok": False,
        "status": "failed",
        "exitCode": -1,
        "cliPath": None,
        "version": None,
        "logTail": redact(f"Timed out after {int(timeout_sec)}s.\n{(err.stdout or '')[-2000:]}"),
        "durationMs": int((time.monotonic() - t0) * 1000),
    })
except Exception as err:
    emit({
        "ok": False,
        "status": "failed",
        "exitCode": -1,
        "cliPath": None,
        "version": None,
        "logTail": redact(str(err)),
        "durationMs": int((time.monotonic() - t0) * 1000),
    })
""".strip()


def _redact_proxy_creds(text: str, raw_proxy_url: str = "") -> str:
    out = text or ""
    if raw_proxy_url and "@" in raw_proxy_url:
        out = out.replace(raw_proxy_url, mask_proxy_url(raw_proxy_url))
    return re.sub(r"(https?|socks5h?)://[^/\s:@]+:[^/\s@]+@", r"\1://***:***@", out)


def _augmented_local_env(proxy_mode: str, proxy_url: str, no_proxy: str) -> dict[str, str]:
    h = Path.home()
    env = os.environ.copy()
    extra_bins = [
        str(h / ".local" / "bin"),
        str(h / ".gemini" / "antigravity-cli" / "bin"),
        str(h / ".opencode" / "bin"),
        str(h / ".claude" / "local"),
        str(h / ".cargo" / "bin"),
        "/opt/homebrew/bin",
        "/usr/local/bin",
    ]
    cur_parts = (env.get("PATH") or "").split(":")
    env["PATH"] = ":".join([p for p in extra_bins if p not in cur_parts] + cur_parts)
    env["CI"] = "1"
    env["NPM_CONFIG_YES"] = "true"
    env["DEBIAN_FRONTEND"] = "noninteractive"
    if proxy_mode == "direct":
        for k in ("HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"):
            env.pop(k, None)
    elif proxy_mode == "proxy" and proxy_url:
        for k in ("HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy"):
            env[k] = proxy_url
        if no_proxy:
            env["NO_PROXY"] = no_proxy
            env["no_proxy"] = no_proxy
    return env


def _find_local_cli(spec: dict[str, Any], path_env: str) -> str | None:
    h = Path.home()
    for cli in spec["clis"]:
        found = shutil.which(cli, path=path_env)
        if found:
            return found
    for rel in spec["extras"]:
        p = h / rel
        if p.is_file() and os.access(p, os.X_OK):
            return str(p)
    return None


def _get_local_version(cli_path: str | None, env: dict[str, str]) -> str | None:
    if not cli_path:
        return None
    try:
        r = subprocess.run(
            [cli_path, "--version"],
            env=env,
            stdin=subprocess.DEVNULL,
            capture_output=True,
            text=True,
            timeout=2.0,
        )
        lines = ((r.stdout or r.stderr) or "").strip().splitlines()
        if not lines:
            return None
        m = re.search(r"(\d+\.\d+(?:\.\d+[^\s,]*)?)", lines[0])
        return m.group(1) if m else lines[0][:32]
    except Exception:
        return None


def _store_job(job: dict[str, Any]) -> None:
    jid = job["id"]
    _JOBS[jid] = job
    if jid in _JOBS_ORDER:
        _JOBS_ORDER.remove(jid)
    _JOBS_ORDER.insert(0, jid)
    while len(_JOBS_ORDER) > _MAX_JOBS:
        old = _JOBS_ORDER.pop()
        _JOBS.pop(old, None)


def _refresh_job_summary(job: dict[str, Any]) -> None:
    tasks: list[dict[str, Any]] = job["tasks"]
    counts = {
        "total": len(tasks),
        "queued": 0,
        "running": 0,
        "installed": 0,
        "skipped": 0,
        "failed": 0,
    }
    for t in tasks:
        st = t["status"]
        if st in counts:
            counts[st] += 1
    job["summary"] = counts
    if counts["queued"] == 0 and counts["running"] == 0:
        job["status"] = "failed" if (counts["failed"] > 0 and counts["installed"] == 0 and counts["skipped"] == 0) else (
            "partial" if counts["failed"] > 0 else "done"
        )
        if not job.get("finishedAt"):
            job["finishedAt"] = time.time()
    else:
        job["status"] = "running"


def _public_job(job: dict[str, Any]) -> dict[str, Any]:
    _refresh_job_summary(job)
    return {
        "id": job["id"],
        "status": job["status"],
        "createdAt": job["createdAt"],
        "finishedAt": job.get("finishedAt"),
        "proxyMode": job["proxyMode"],
        "proxyLabel": job["proxyLabel"],
        "skipExisting": job["skipExisting"],
        "summary": dict(job["summary"]),
        "tasks": [dict(t) for t in job["tasks"]],
    }


def list_install_jobs() -> list[dict[str, Any]]:
    return [_public_job(_JOBS[jid]) for jid in _JOBS_ORDER if jid in _JOBS]


def get_install_job(job_id: str) -> dict[str, Any] | None:
    job = _JOBS.get((job_id or "").strip())
    return _public_job(job) if job else None


async def _run_local_install_task(
    task: dict[str, Any],
    spec: dict[str, Any],
    *,
    proxy_mode: str,
    proxy_url: str,
    no_proxy: str,
    skip_existing: bool,
) -> None:
    t0 = time.monotonic()
    task["status"] = "running"
    task["startedAt"] = time.time()
    env = _augmented_local_env(proxy_mode, proxy_url, no_proxy)
    existing = await asyncio.to_thread(_find_local_cli, spec, env.get("PATH") or "")
    if existing and skip_existing:
        ver = await asyncio.to_thread(_get_local_version, existing, env)
        task["status"] = "skipped"
        task["exitCode"] = 0
        task["cliPath"] = existing
        task["version"] = ver
        task["logTail"] = f"Already installed at {existing}"
        task["durationMs"] = int((time.monotonic() - t0) * 1000)
        task["finishedAt"] = time.time()
        return

    proc: asyncio.subprocess.Process | None = None
    chunks: list[str] = []
    try:
        shell_bin = "/bin/bash" if Path("/bin/bash").is_file() else "/bin/sh"
        proc = await asyncio.create_subprocess_exec(
            shell_bin,
            "-lc",
            spec["installCmd"],
            env=env,
            stdin=asyncio.subprocess.DEVNULL,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.STDOUT,
        )

        async def _drain() -> None:
            assert proc is not None and proc.stdout is not None
            while True:
                line = await proc.stdout.readline()
                if not line:
                    break
                decoded = _redact_proxy_creds(
                    line.decode("utf-8", errors="replace"), proxy_url
                )
                chunks.append(decoded)
                joined = "".join(chunks)
                if len(joined) > _MAX_LOG_CHARS:
                    chunks[:] = [joined[-_MAX_LOG_CHARS:]]
                task["logTail"] = "".join(chunks).strip()

        await asyncio.wait_for(_drain(), timeout=_INSTALL_TIMEOUT_SEC)
        code = await proc.wait()
        found = await asyncio.to_thread(_find_local_cli, spec, env.get("PATH") or "")
        ver = await asyncio.to_thread(_get_local_version, found, env)
        task["exitCode"] = code
        task["cliPath"] = found
        task["version"] = ver
        task["status"] = "installed" if code == 0 else "failed"
        if not task.get("logTail"):
            task["logTail"] = f"Exited with code {code}"
    except asyncio.TimeoutError:
        if proc is not None and proc.returncode is None:
            proc.kill()
        task["status"] = "failed"
        task["exitCode"] = -1
        task["logTail"] = ("".join(chunks)[-3000:] + f"\nTimed out after {int(_INSTALL_TIMEOUT_SEC)}s.").strip()
    except Exception as err:
        task["status"] = "failed"
        task["exitCode"] = -1
        task["logTail"] = _redact_proxy_creds(str(err), proxy_url)
    finally:
        task["durationMs"] = int((time.monotonic() - t0) * 1000)
        task["finishedAt"] = time.time()
        invalidate_remote_doctor_cache("local")


async def _run_remote_install_task(
    settings: dict[str, Any],
    task: dict[str, Any],
    spec: dict[str, Any],
    *,
    proxy_mode: str,
    proxy_url: str,
    no_proxy: str,
    skip_existing: bool,
) -> None:
    node_id = task["nodeId"]
    t0 = time.monotonic()
    task["status"] = "running"
    task["startedAt"] = time.time()
    payload = {
        "id": spec["id"],
        "clis": spec["clis"],
        "extras": spec["extras"],
        "installCmd": spec["installCmd"],
        "skipExisting": skip_existing,
        "proxyMode": proxy_mode,
        "proxyUrl": proxy_url if proxy_mode == "proxy" else "",
        "noProxy": no_proxy,
        "timeout": _INSTALL_TIMEOUT_SEC - 10.0,
    }
    try:
        res = await _run_secure_remote_payload(
            settings,
            node_id,
            payload,
            script=_REMOTE_INSTALL_SCRIPT,
            timeout=_INSTALL_TIMEOUT_SEC,
        )
        if isinstance(res, dict):
            st = str(res.get("status") or ("installed" if res.get("ok") else "failed"))
            task["status"] = st if st in ("installed", "skipped", "failed") else "failed"
            task["exitCode"] = res.get("exitCode")
            task["cliPath"] = res.get("cliPath")
            task["version"] = res.get("version")
            task["logTail"] = _redact_proxy_creds(str(res.get("logTail") or ""), proxy_url)
        else:
            task["status"] = "failed"
            task["logTail"] = "Invalid response from remote installer."
    except Exception as err:
        task["status"] = "failed"
        task["exitCode"] = -1
        task["logTail"] = _redact_proxy_creds(str(err), proxy_url)
    finally:
        task["durationMs"] = int((time.monotonic() - t0) * 1000)
        task["finishedAt"] = time.time()
        invalidate_remote_doctor_cache(node_id)


async def _execute_install_job(
    settings: dict[str, Any],
    job: dict[str, Any],
    *,
    proxy_url: str,
    no_proxy: str,
) -> None:
    sem = asyncio.Semaphore(_MAX_CONCURRENT_NODES)
    by_node: dict[str, list[dict[str, Any]]] = {}
    for task in job["tasks"]:
        by_node.setdefault(task["nodeId"], []).append(task)

    async def _run_node(node_id: str, node_tasks: list[dict[str, Any]]) -> None:
        async with sem:
            # Run agents sequentially per host to avoid npm/cargo lock contention.
            for task in node_tasks:
                spec = _CATALOG_MAP[task["agentId"]]
                if node_id == "local":
                    await _run_local_install_task(
                        task,
                        spec,
                        proxy_mode=job["proxyMode"],
                        proxy_url=proxy_url,
                        no_proxy=no_proxy,
                        skip_existing=job["skipExisting"],
                    )
                else:
                    await _run_remote_install_task(
                        settings,
                        task,
                        spec,
                        proxy_mode=job["proxyMode"],
                        proxy_url=proxy_url,
                        no_proxy=no_proxy,
                        skip_existing=job["skipExisting"],
                    )
                _refresh_job_summary(job)

    await asyncio.gather(*(_run_node(nid, ts) for nid, ts in by_node.items()))
    _refresh_job_summary(job)


def _resolve_proxy(proxy_mode: str, proxy_preset_id: str, raw_proxy_url: str) -> tuple[str, str, str, str]:
    pm = (proxy_mode or "inherit").strip().lower()
    if pm == "direct":
        return "direct", "", "", "Direct (no proxy)"
    if pm == "proxy" or proxy_preset_id or raw_proxy_url.strip():
        if proxy_preset_id:
            found = next((p for p in load_proxy_presets() if p.get("id") == proxy_preset_id), None)
            if not found:
                raise ValueError(f"Proxy preset not found: {proxy_preset_id}")
            url = str(found.get("httpsProxy") or found.get("httpProxy") or "").strip()
            return "proxy", url, str(found.get("noProxy") or ""), str(found.get("name") or mask_proxy_url(url))
        if raw_proxy_url.strip():
            url = raw_proxy_url.strip()
            if "://" not in url:
                url = f"http://{url}"
            return "proxy", url, "", mask_proxy_url(url)
    return "inherit", "", "", "Inherit node proxy"


def start_batch_install_job(
    settings: dict[str, Any],
    *,
    nodes: list[str],
    agents: list[str],
    proxy_mode: str = "inherit",
    proxy_preset_id: str = "",
    proxy_url: str = "",
    skip_existing: bool = True,
) -> dict[str, Any]:
    """Validate inputs, enforce Router/Hub authority for remote fanout, and launch background job."""
    clean_agents: list[str] = []
    for raw_a in agents:
        aid = str(raw_a or "").strip().lower()
        if aid in _CATALOG_MAP and aid not in clean_agents:
            clean_agents.append(aid)
    if not clean_agents:
        raise ValueError("Select at least one valid coding agent harness.")

    from .node_ws_tunnel import get_node_ws_manager
    from .remote_nodes_handler import get_remote_node_registry

    registry = get_remote_node_registry(settings)
    ws_mgr = get_node_ws_manager(settings)
    node_names: dict[str, str] = {"local": "Local Hub"}
    all_available: list[str] = ["local"]
    for rn in registry.list_nodes():
        nid = str(rn.get("id") or "").strip()
        if nid and nid not in node_names:
            node_names[nid] = str(rn.get("name") or nid)
            all_available.append(nid)
    for rv in ws_mgr.list_reverse_nodes():
        nid = str(rv.get("id") or "").strip()
        if nid and nid not in node_names:
            node_names[nid] = str(rv.get("name") or nid)
            all_available.append(nid)

    requested_all = any(str(n).strip() == "__all__" for n in nodes) or not nodes
    target_nodes: list[str] = []
    if requested_all:
        target_nodes = list(all_available)
    else:
        for raw_n in nodes:
            nid = str(raw_n or "").strip()
            if nid and nid in node_names and nid not in target_nodes:
                target_nodes.append(nid)
    if not target_nodes:
        raise ValueError("Select at least one valid target node.")

    # Enforce Router/Hub authority when fanning out to remote nodes.
    has_remote = any(nid != "local" for nid in target_nodes)
    if has_remote:
        defaults_state = get_launch_defaults()
        if not defaults_state["authority"]["canSync"]:
            raise PermissionError(
                f"Only the Router/Hub ({defaults_state['authority']['managedBy']}) "
                "can deploy agents across remote nodes unless delegation is enabled."
            )

    pm, resolved_url, no_proxy, proxy_label = _resolve_proxy(
        proxy_mode, proxy_preset_id, proxy_url
    )

    job_id = f"inst-{int(time.time())}-{secrets.token_hex(4)}"
    tasks: list[dict[str, Any]] = []
    for nid in target_nodes:
        for aid in clean_agents:
            spec = _CATALOG_MAP[aid]
            tasks.append(
                {
                    "key": f"{nid}:{aid}",
                    "nodeId": nid,
                    "nodeName": node_names.get(nid, nid),
                    "agentId": aid,
                    "agentName": spec["name"],
                    "installCmd": spec["installCmd"],
                    "status": "queued",
                    "exitCode": None,
                    "version": None,
                    "cliPath": None,
                    "logTail": "",
                    "durationMs": 0,
                    "startedAt": None,
                    "finishedAt": None,
                }
            )

    job: dict[str, Any] = {
        "id": job_id,
        "status": "running",
        "createdAt": time.time(),
        "finishedAt": None,
        "proxyMode": pm,
        "proxyLabel": proxy_label,
        "skipExisting": bool(skip_existing),
        "tasks": tasks,
        "summary": {},
    }
    _store_job(job)
    _refresh_job_summary(job)

    bg_task = asyncio.create_task(
        _execute_install_job(settings, job, proxy_url=resolved_url, no_proxy=no_proxy)
    )
    _JOB_TASKS.add(bg_task)
    bg_task.add_done_callback(_JOB_TASKS.discard)
    return _public_job(job)


class AgentBatchInstallHandler(APIHandler):
    """Silent background multi-node Coding-Agent installer (zero terminal pop-ups)."""

    auth_resource = "terminals"

    @web.authenticated
    @authorized
    async def get(self) -> None:
        job_id = self.get_argument("jobId", "").strip()
        if job_id:
            job = get_install_job(job_id)
            if not job:
                self.set_status(404)
                self.finish(json.dumps({"ok": False, "error": f"Job not found: {job_id}"}))
                return
            self.finish(json.dumps({"ok": True, "job": job}, ensure_ascii=False))
            return
        self.finish(
            json.dumps(
                {
                    "ok": True,
                    "jobs": list_install_jobs(),
                    "catalog": [
                        {"id": x["id"], "name": x["name"], "installCmd": x["installCmd"]}
                        for x in INSTALL_CATALOG
                    ],
                },
                ensure_ascii=False,
            )
        )

    @web.authenticated
    @authorized
    async def post(self) -> None:
        body = self.get_json_body() or {}
        try:
            nodes = body.get("nodes") if isinstance(body.get("nodes"), list) else []
            agents = body.get("agents") if isinstance(body.get("agents"), list) else []
            if not nodes and body.get("node"):
                nodes = [str(body.get("node"))]
            if not agents and body.get("agent"):
                agents = [str(body.get("agent"))]
            job = start_batch_install_job(
                self.settings,
                nodes=[str(x) for x in nodes],
                agents=[str(x) for x in agents],
                proxy_mode=str(body.get("proxyMode") or "inherit"),
                proxy_preset_id=str(body.get("proxyPresetId") or "").strip(),
                proxy_url=str(body.get("proxyUrl") or "").strip(),
                skip_existing=bool(body.get("skipExisting", True)),
            )
            self.set_status(202)
            self.finish(json.dumps({"ok": True, "job": job}, ensure_ascii=False))
        except PermissionError as err:
            self.set_status(403)
            self.finish(json.dumps({"ok": False, "error": str(err)}))
        except ValueError as err:
            self.set_status(400)
            self.finish(json.dumps({"ok": False, "error": str(err)}))
        except Exception as err:
            self.set_status(502)
            self.finish(json.dumps({"ok": False, "error": str(err)}))
