"""Rex-inspired advanced backend handlers for OrbitTerm.

1. Cross-machine arbitrary file upload (`/lab/api/terminal-upload/<name>`):
   Uploads any file (images, CSV, Python, YAML, logs, etc.) to a local or remote
   terminal's host (over HTTP or Reverse WS Tunnel) and returns its absolute path.
2. Authenticated localhost port proxy (`/lab/api/port-proxy/<node_id>/<port>/...`):
   Proxies HTTP requests to `127.0.0.1:<port>` on local or remote WS-tunnel nodes
   so dev servers (Vite, TensorBoard, FastAPI) can be previewed inline with zero SSH.
3. Session & Agent Resume snapshots (`/lab/api/session-restore`):
   Captures local terminal CWDs & trusted agent resume commands (`claude --resume`,
   `agy -r`, `codex resume`) and restores them cleanly after restarts/reboots.
4. Labeled split-pane task runner & exit-code waiter (`/lab/api/terminal-run`,
   `/lab/api/terminal-wait/<label_or_term>`).
"""

from __future__ import annotations

import asyncio
import base64
import json
import os
import re
import shlex
import tempfile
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

from .agent_workspace_handler import _collect_terminals_snapshot, _get_store
from .node_ws_tunnel import get_node_ws_manager
from .remote_nodes_handler import (
    _send_input_to_local_terminal,
    get_remote_node_registry,
    make_remote_terminal_name,
    parse_remote_terminal_name,
)
from .terminal_mesh_handler import (
    _read_local_terminal_plain,
    collect_local_terminal_context,
    get_orbit_bus,
)

terminal_upload_path = r"/lab/api/terminal-upload/(?P<name>[^/]+)"
port_proxy_path = r"/lab/api/port-proxy/(?P<node_id>[a-z0-9_]+)/(?P<port>[0-9]+)(?P<subpath>/.*)?"
session_restore_path = r"/lab/api/session-restore"
terminal_wait_path = r"/lab/api/terminal-wait/(?P<target>[^/]+)"

_MAX_UPLOAD_BYTES = 25 * 1024 * 1024
_MAX_PROXY_BODY_BYTES = 16 * 1024 * 1024
_SAFE_FILENAME_RE = re.compile(r"[^A-Za-z0-9._-]+")
_SNAPSHOT_LOCK = threading.RLock()
_HOP_BY_HOP_HEADERS = frozenset(
    {
        "connection",
        "keep-alive",
        "proxy-authenticate",
        "proxy-authorization",
        "te",
        "trailers",
        "transfer-encoding",
        "upgrade",
        "content-encoding",
        "content-length",
        "x-frame-options",
        "content-security-policy",
    }
)
_DEFAULT_TRUSTED_RESUME_PREFIXES = (
    "claude ",
    "agy ",
    "codex ",
    "gemini ",
    "nvim ",
)


def sanitize_upload_filename(raw_name: str) -> str:
    base = Path(raw_name or "upload.bin").name
    cleaned = _SAFE_FILENAME_RE.sub("_", base).strip("._")
    if not cleaned:
        cleaned = "upload.bin"
    return cleaned[:120]


def save_local_upload(
    filename: str,
    content: bytes,
    preferred_dir: str | None = None,
) -> dict[str, Any]:
    """Save uploaded bytes into `<cwd>/.orbitterm_uploads` or a secure temp dir."""
    if len(content) > _MAX_UPLOAD_BYTES:
        raise ValueError(f"File exceeds maximum size ({_MAX_UPLOAD_BYTES // (1024 * 1024)} MB)")
    safe_name = sanitize_upload_filename(filename)
    stamp = int(time.time() * 1000)
    final_name = f"{stamp}-{safe_name}"

    target_dirs: list[Path] = []
    if preferred_dir and os.path.isdir(preferred_dir):
        target_dirs.append(Path(preferred_dir) / ".orbitterm_uploads")
    target_dirs.append(Path(tempfile.gettempdir()) / "orbitterm_uploads")

    last_err: Exception | None = None
    for d in target_dirs:
        try:
            d.mkdir(parents=True, exist_ok=True)
            dest = d / final_name
            fd = os.open(dest, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
            try:
                with os.fdopen(fd, "wb") as fh:
                    fh.write(content)
            except BaseException:
                try:
                    os.unlink(dest)
                except OSError:
                    pass
                raise
            return {
                "ok": True,
                "path": str(dest.resolve()),
                "filename": safe_name,
                "size": len(content),
            }
        except Exception as err:
            last_err = err
            continue
    raise OSError(f"Could not write uploaded file: {last_err}")


class _NoRedirectProxyHandler(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req: Any, fp: Any, code: int, msg: str, headers: Any, newurl: str) -> Any:
        return None


# Bypass system HTTP_PROXY for local 127.0.0.1 port forwarding.
_PROXY_OPENER = urllib.request.build_opener(
    urllib.request.ProxyHandler({}), _NoRedirectProxyHandler()
)


def proxy_local_http_sync(
    port: int,
    method: str,
    path_and_query: str,
    req_headers: dict[str, str],
    body: bytes | None = None,
    timeout: float = 15.0,
) -> dict[str, Any]:
    """Forward an HTTP request strictly to `http://127.0.0.1:<port>` (never external IPs)."""
    if not (1 <= int(port) <= 65535):
        raise ValueError("Port must be between 1 and 65535")
    clean_path = path_and_query if path_and_query.startswith("/") else f"/{path_and_query}"
    url = f"http://127.0.0.1:{int(port)}{clean_path}"
    fwd_headers: dict[str, str] = {}
    for k, v in req_headers.items():
        lk = k.lower()
        if lk in _HOP_BY_HOP_HEADERS or lk in ("host", "authorization", "cookie", "accept-encoding"):
            continue
        fwd_headers[k] = v
    fwd_headers["Accept-Encoding"] = "identity"
    fwd_headers["Host"] = f"127.0.0.1:{int(port)}"

    req = urllib.request.Request(
        url,
        data=body if method.upper() in ("POST", "PUT", "PATCH", "DELETE") and body else None,
        headers=fwd_headers,
        method=method.upper(),
    )
    status = 200
    resp_headers: list[tuple[str, str]] = []
    raw_body = b""
    try:
        with _PROXY_OPENER.open(req, timeout=timeout) as resp:
            status = int(getattr(resp, "status", 200))
            resp_headers = list(resp.headers.items())
            raw_body = resp.read(_MAX_PROXY_BODY_BYTES + 1)
    except urllib.error.HTTPError as err:
        status = int(err.code)
        resp_headers = list(err.headers.items()) if err.headers else []
        try:
            raw_body = err.read(_MAX_PROXY_BODY_BYTES + 1)
        except Exception:
            raw_body = b""
    if len(raw_body) > _MAX_PROXY_BODY_BYTES:
        raw_body = raw_body[:_MAX_PROXY_BODY_BYTES]
    return {
        "ok": True,
        "status": status,
        "headers": resp_headers,
        "bodyB64": base64.b64encode(raw_body).decode("ascii"),
    }


def _snapshot_file_path() -> Path:
    override = os.environ.get("ORBITTERM_SESSION_SNAPSHOT_FILE")
    if override:
        return Path(override).expanduser()
    cfg_dir = os.environ.get("JUPYTER_CONFIG_DIR")
    if cfg_dir:
        return Path(cfg_dir).expanduser() / "orbitterm_session_snapshot.json"
    return Path.home() / ".jupyter" / "orbitterm_session_snapshot.json"


def _detect_resume_command(agent_kind: str | None, cwd: str | None) -> str | None:
    """Infer a safe, non-destructive resume command for known interactive agents."""
    if not agent_kind or not cwd:
        return None
    home = Path.home()
    try:
        if agent_kind == "claude":
            encoded = re.sub(r"[^A-Za-z0-9]", "-", cwd)
            proj_dir = home / ".claude" / "projects" / encoded
            if proj_dir.is_dir():
                files = sorted(proj_dir.glob("*.jsonl"), key=lambda p: p.stat().st_mtime, reverse=True)
                if files:
                    sid = files[0].stem
                    if re.match(r"^[A-Za-z0-9_-]{8,80}$", sid):
                        return f"claude --resume {sid}"
            return "claude --continue"
        if agent_kind == "agy":
            brain_root = home / ".gemini" / "antigravity-cli" / "brain"
            if brain_root.is_dir():
                cands = sorted(
                    brain_root.glob("*/.system_generated/logs/transcript.jsonl"),
                    key=lambda p: p.stat().st_mtime,
                    reverse=True,
                )
                for tf in cands[:12]:
                    try:
                        with tf.open("rb") as fh:
                            sample = fh.read(16384).decode("utf-8", errors="replace")
                        if cwd in sample:
                            cid = tf.parents[2].name
                            if re.match(r"^[A-Za-z0-9_-]{8,80}$", cid):
                                return f"agy -r {cid}"
                    except OSError:
                        continue
            return "agy -c"
        if agent_kind == "codex":
            return "codex resume --last"
    except Exception:
        return None
    return None


def _is_trusted_resume_cmd(cmd: str, extra_prefixes: list[str] | None = None) -> bool:
    clean = (cmd or "").strip()
    if not clean or any(bad in clean for bad in (";", "&&", "||", "|", "`", "$(", "\n", "\r")):
        return False
    allowed = list(_DEFAULT_TRUSTED_RESUME_PREFIXES) + [
        p for p in (extra_prefixes or []) if isinstance(p, str) and p.strip()
    ]
    return any(clean.startswith(prefix) for prefix in allowed)


def load_session_snapshot() -> dict[str, Any]:
    path = _snapshot_file_path()
    with _SNAPSHOT_LOCK:
        if not path.is_file():
            return {"sessions": [], "trustedPrefixes": list(_DEFAULT_TRUSTED_RESUME_PREFIXES), "savedAt": 0}
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
            if isinstance(data, dict):
                return data
        except Exception:
            pass
        return {"sessions": [], "trustedPrefixes": list(_DEFAULT_TRUSTED_RESUME_PREFIXES), "savedAt": 0}


def save_session_snapshot(data: dict[str, Any]) -> None:
    path = _snapshot_file_path()
    with _SNAPSHOT_LOCK:
        path.parent.mkdir(parents=True, exist_ok=True)
        tmp = path.with_suffix(".tmp")
        payload = json.dumps(data, indent=2)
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


def capture_live_sessions_snapshot(settings: dict[str, Any]) -> dict[str, Any]:
    """Capture all running local terminals' CWD and inferred resume commands."""
    store = _get_store(settings)
    term_manager = settings.get("terminal_manager")
    terminals: dict[str, Any] = getattr(term_manager, "terminals", {}) or {}
    pairs = [(n, t) for n, t in list(terminals.items()) if not parse_remote_terminal_name(n)]
    snap = _collect_terminals_snapshot(store, pairs, False) if pairs else {}
    existing = load_session_snapshot()
    trusted_prefixes = existing.get("trustedPrefixes") or list(_DEFAULT_TRUSTED_RESUME_PREFIXES)
    records: list[dict[str, Any]] = []
    now = time.time()
    for name, telem in sorted(snap.items()):
        cwd = telem.get("cwd") if isinstance(telem.get("cwd"), str) else None
        agent_kind = telem.get("agentKind") if isinstance(telem.get("agentKind"), str) else None
        resume_cmd = _detect_resume_command(agent_kind, cwd)
        records.append(
            {
                "name": name,
                "cwd": cwd,
                "agentKind": agent_kind,
                "foregroundProcess": telem.get("foregroundProcess"),
                "resumeCmd": resume_cmd,
                "trusted": bool(resume_cmd and _is_trusted_resume_cmd(resume_cmd, trusted_prefixes)),
                "savedAt": now,
            }
        )
    out = {
        "sessions": records,
        "trustedPrefixes": trusted_prefixes,
        "savedAt": now,
    }
    save_session_snapshot(out)
    return out


class TerminalFileUploadHandler(APIHandler):
    """Upload any dropped/pasted file to a local or remote terminal host and return its path."""

    auth_resource = "terminals"

    @web.authenticated
    @authorized
    async def post(self, name: str) -> None:
        raw_body = self.request.body or b""
        if not raw_body:
            self.set_status(400)
            self.finish(json.dumps({"ok": False, "error": "Empty upload body"}))
            return
        if len(raw_body) > _MAX_UPLOAD_BYTES:
            self.set_status(413)
            self.finish(
                json.dumps(
                    {
                        "ok": False,
                        "error": f"File exceeds max size ({_MAX_UPLOAD_BYTES // (1024 * 1024)} MB)",
                    }
                )
            )
            return

        raw_filename = self.get_query_argument("filename", "upload.bin")
        safe_name = sanitize_upload_filename(raw_filename)
        bus = get_orbit_bus(self.settings)
        resolved = bus.resolve_target(name)
        parsed = parse_remote_terminal_name(resolved)

        if parsed is not None:
            node_id, remote_name = parsed
            ch = get_node_ws_manager(self.settings).get_channel(node_id)
            if ch is not None:
                try:
                    res = await ch.rpc(
                        "upload_file",
                        {
                            "terminal": remote_name,
                            "filename": safe_name,
                            "contentB64": base64.b64encode(raw_body).decode("ascii"),
                        },
                        timeout=30.0,
                    )
                    if isinstance(res, dict):
                        res["nodeId"] = node_id
                    self.finish(json.dumps(res))
                    return
                except Exception as err:
                    self.set_status(502)
                    self.finish(json.dumps({"ok": False, "error": str(err)}))
                    return

            registry = get_remote_node_registry(self.settings)
            node = registry.get_node(node_id)
            if node is None:
                self.set_status(404)
                self.finish(json.dumps({"ok": False, "error": f"Remote node not found: {node_id}"}))
                return
            try:
                url = (
                    f"{node['url'].rstrip('/')}/lab/api/terminal-upload/"
                    f"{urllib.parse.quote(remote_name, safe='')}?filename={urllib.parse.quote(safe_name, safe='')}"
                )
                headers = {"Content-Type": "application/octet-stream"}
                if node.get("token"):
                    headers["Authorization"] = f"token {node['token']}"

                def _forward_upload() -> dict[str, Any]:
                    req = urllib.request.Request(url, data=raw_body, headers=headers, method="POST")
                    with _PROXY_OPENER.open(req, timeout=30.0) as resp:
                        return json.loads(resp.read().decode("utf-8", errors="replace"))

                res = await asyncio.to_thread(_forward_upload)
                if isinstance(res, dict):
                    res["nodeId"] = node_id
                self.finish(json.dumps(res))
            except Exception as err:
                self.set_status(502)
                self.finish(json.dumps({"ok": False, "error": str(err)}))
            return

        preferred_dir: str | None = None
        try:
            ctx = await asyncio.to_thread(
                collect_local_terminal_context, self.settings, resolved, max_turns=1, max_lines=5
            )
            if isinstance(ctx.get("cwd"), str):
                preferred_dir = ctx["cwd"]
        except Exception:
            preferred_dir = None

        try:
            res = await asyncio.to_thread(save_local_upload, safe_name, raw_body, preferred_dir)
            res["nodeId"] = "local"
            self.finish(json.dumps(res))
        except ValueError as err:
            self.set_status(413)
            self.finish(json.dumps({"ok": False, "error": str(err)}))
        except Exception as err:
            self.set_status(500)
            self.finish(json.dumps({"ok": False, "error": str(err)}))


class PortProxyHandler(APIHandler):
    """Reverse-proxy `127.0.0.1:<port>` on local or remote WS-tunnel nodes into OrbitTerm UI."""

    auth_resource = "terminals"

    def check_xsrf_cookie(self) -> None:
        # Proxied iframe apps submit standard form/fetch POSTs without Jupyter XSRF tokens;
        # handler remains strictly @web.authenticated & @authorized and targets localhost only.
        return None

    @property
    def content_security_policy(self) -> str:
        # Allow proxied localhost dev apps (Vite, TensorBoard, FastAPI) to load their own
        # scripts/styles/assets inside the preview iframe while preventing external framing.
        return "frame-ancestors 'self'"

    async def _proxy(self, node_id: str, port: str, subpath: str | None) -> None:
        try:
            port_num = int(port)
            if not (1 <= port_num <= 65535):
                raise ValueError("Invalid port")
        except ValueError:
            self.set_status(400)
            self.finish(json.dumps({"ok": False, "error": "Port must be 1..65535"}))
            return

        clean_sub = subpath or "/"
        if self.request.query:
            clean_sub = f"{clean_sub}?{self.request.query}"
        req_headers = dict(self.request.headers.items())
        body = self.request.body or b""
        method = self.request.method or "GET"

        try:
            if node_id == "local":
                res = await asyncio.to_thread(
                    proxy_local_http_sync, port_num, method, clean_sub, req_headers, body
                )
            else:
                ch = get_node_ws_manager(self.settings).get_channel(node_id)
                if ch is not None:
                    res = await ch.rpc(
                        "http_proxy",
                        {
                            "port": port_num,
                            "method": method,
                            "path": clean_sub,
                            "headers": req_headers,
                            "bodyB64": base64.b64encode(body).decode("ascii") if body else "",
                        },
                        timeout=20.0,
                    )
                else:
                    registry = get_remote_node_registry(self.settings)
                    node = registry.get_node(node_id)
                    if node is None:
                        self.set_status(404)
                        self.finish(json.dumps({"ok": False, "error": f"Remote node not found: {node_id}"}))
                        return
                    target_url = f"{node['url'].rstrip('/')}/lab/api/port-proxy/local/{port_num}{clean_sub}"
                    hdrs = {"Accept-Encoding": "identity"}
                    if node.get("token"):
                        hdrs["Authorization"] = f"token {node['token']}"

                    def _fwd_http() -> dict[str, Any]:
                        req = urllib.request.Request(
                            target_url,
                            data=body if method.upper() in ("POST", "PUT", "PATCH", "DELETE") and body else None,
                            headers=hdrs,
                            method=method.upper(),
                        )
                        try:
                            with _PROXY_OPENER.open(req, timeout=20.0) as r:
                                return {
                                    "ok": True,
                                    "status": int(getattr(r, "status", 200)),
                                    "headers": list(r.headers.items()),
                                    "bodyB64": base64.b64encode(r.read(_MAX_PROXY_BODY_BYTES)).decode("ascii"),
                                }
                        except urllib.error.HTTPError as e:
                            return {
                                "ok": True,
                                "status": int(e.code),
                                "headers": list(e.headers.items()) if e.headers else [],
                                "bodyB64": base64.b64encode(e.read(_MAX_PROXY_BODY_BYTES)).decode("ascii"),
                            }

                    res = await asyncio.to_thread(_fwd_http)
        except Exception as err:
            self.set_status(502)
            self.finish(json.dumps({"ok": False, "error": f"Port proxy failed ({node_id}:{port_num}): {err}"}))
            return

        status = int(res.get("status", 200))
        self.set_status(status)
        proxy_prefix = f"/lab/api/port-proxy/{node_id}/{port_num}"
        content_type = ""
        raw_content_type = ""
        for k, v in res.get("headers") or []:
            lk = str(k).lower()
            if lk in _HOP_BY_HOP_HEADERS:
                continue
            val = str(v)
            if lk == "location":
                if val.startswith("/"):
                    val = f"{proxy_prefix}{val}"
                else:
                    val = re.sub(
                        rf"^https?://(?:localhost|127\.0\.0\.1):{port_num}",
                        proxy_prefix,
                        val,
                        flags=re.IGNORECASE,
                    )
            if lk == "content-type":
                raw_content_type = val
                content_type = val.lower()
                continue
            try:
                self.set_header(str(k), val)
            except Exception:
                continue

        raw_out = base64.b64decode(res.get("bodyB64") or "")
        # Inject <base> into HTML pages so relative assets resolve through the proxy prefix
        if "text/html" in content_type and raw_out:
            try:
                html_str = raw_out.decode("utf-8", errors="replace")
                if "<base " not in html_str.lower():
                    base_tag = f'<base href="{proxy_prefix}/">'
                    if "<head>" in html_str.lower():
                        html_str = re.sub(r"(?i)<head([^>]*)>", rf"<head\1>{base_tag}", html_str, count=1)
                    else:
                        html_str = base_tag + html_str
                    raw_out = html_str.encode("utf-8")
            except Exception:
                pass
        self.finish(raw_out, set_content_type=raw_content_type or "application/octet-stream")

    @web.authenticated
    @authorized
    async def get(self, node_id: str, port: str, subpath: str | None = None) -> None:
        await self._proxy(node_id, port, subpath)

    @web.authenticated
    @authorized
    async def post(self, node_id: str, port: str, subpath: str | None = None) -> None:
        await self._proxy(node_id, port, subpath)

    @web.authenticated
    @authorized
    async def put(self, node_id: str, port: str, subpath: str | None = None) -> None:
        await self._proxy(node_id, port, subpath)

    @web.authenticated
    @authorized
    async def delete(self, node_id: str, port: str, subpath: str | None = None) -> None:
        await self._proxy(node_id, port, subpath)

    @web.authenticated
    @authorized
    async def patch(self, node_id: str, port: str, subpath: str | None = None) -> None:
        await self._proxy(node_id, port, subpath)

    @web.authenticated
    @authorized
    async def head(self, node_id: str, port: str, subpath: str | None = None) -> None:
        await self._proxy(node_id, port, subpath)


class SessionRestoreHandler(APIHandler):
    """Snapshot and restore terminal sessions & trusted Agent resume commands after reboot."""

    auth_resource = "terminals"

    @web.authenticated
    @authorized
    async def get(self) -> None:
        if self.get_query_argument("capture", "0") == "1":
            snap = await asyncio.to_thread(capture_live_sessions_snapshot, self.settings)
        else:
            snap = await asyncio.to_thread(load_session_snapshot)
        term_manager = self.settings.get("terminal_manager")
        live_names = set((getattr(term_manager, "terminals", {}) or {}).keys())
        restorable = [s for s in snap.get("sessions", []) if s.get("name") not in live_names]
        self.finish(
            json.dumps(
                {
                    "ok": True,
                    "savedAt": snap.get("savedAt", 0),
                    "trustedPrefixes": snap.get("trustedPrefixes", list(_DEFAULT_TRUSTED_RESUME_PREFIXES)),
                    "sessions": snap.get("sessions", []),
                    "restorable": restorable,
                }
            )
        )

    @web.authenticated
    @authorized
    async def put(self) -> None:
        """Capture current snapshot OR update trusted resume command prefixes."""
        body = self.get_json_body() or {}
        action = str(body.get("action") or "capture").strip().lower()
        if action == "rules":
            prefixes = body.get("trustedPrefixes")
            if not isinstance(prefixes, list):
                self.set_status(400)
                self.finish(json.dumps({"ok": False, "error": "trustedPrefixes must be a list"}))
                return
            snap = await asyncio.to_thread(load_session_snapshot)
            snap["trustedPrefixes"] = [str(p) for p in prefixes if isinstance(p, str) and p.strip()]
            await asyncio.to_thread(save_session_snapshot, snap)
            self.finish(json.dumps({"ok": True, "trustedPrefixes": snap["trustedPrefixes"]}))
            return
        snap = await asyncio.to_thread(capture_live_sessions_snapshot, self.settings)
        self.finish(json.dumps({"ok": True, **snap}))

    @web.authenticated
    @authorized
    async def post(self) -> None:
        """Restore dead sessions from snapshot in original CWD (with optional trusted resumeCmd)."""
        body = self.get_json_body() or {}
        run_resume = bool(body.get("runResume", False))
        only_names = body.get("names")
        snap = await asyncio.to_thread(load_session_snapshot)
        trusted_prefixes = snap.get("trustedPrefixes") or list(_DEFAULT_TRUSTED_RESUME_PREFIXES)
        term_manager = self.settings.get("terminal_manager")
        if term_manager is None:
            self.set_status(500)
            self.finish(json.dumps({"ok": False, "error": "terminal_manager unavailable"}))
            return
        live_names = set((getattr(term_manager, "terminals", {}) or {}).keys())
        restored: list[dict[str, Any]] = []
        for rec in snap.get("sessions", []):
            orig_name = str(rec.get("name") or "")
            if orig_name in live_names:
                continue
            if isinstance(only_names, list) and only_names and orig_name not in only_names:
                continue
            cwd = rec.get("cwd") if isinstance(rec.get("cwd"), str) and os.path.isdir(rec["cwd"]) else None
            kwargs: dict[str, Any] = {}
            if cwd:
                kwargs["cwd"] = cwd
            created = term_manager.create(**kwargs)
            if asyncio.iscoroutine(created):
                created = await created
            new_name = str(created.get("name") or "")
            resumed_cmd: str | None = None
            resume_cmd = rec.get("resumeCmd")
            if (
                run_resume
                and new_name
                and isinstance(resume_cmd, str)
                and _is_trusted_resume_cmd(resume_cmd, trusted_prefixes)
            ):
                await asyncio.sleep(0.25)
                await _send_input_to_local_terminal(self.settings, new_name, f"{resume_cmd}\r")
                resumed_cmd = resume_cmd
            restored.append(
                {
                    "previousName": orig_name,
                    "terminal": new_name,
                    "cwd": cwd,
                    "resumedCmd": resumed_cmd,
                }
            )
        self.finish(json.dumps({"ok": True, "restored": restored}))


class TerminalWaitHandler(APIHandler):
    """Wait until a labeled `jlab run` task or terminal foreground process finishes, returning exitCode."""

    auth_resource = "terminals"

    def initialize(self) -> None:
        self._client_closed = False

    def on_connection_close(self) -> None:
        self._client_closed = True

    @web.authenticated
    @authorized
    async def post(self, target: str) -> None:
        body = self.get_json_body() or {}
        try:
            timeout_s = max(1.0, min(600.0, float(body.get("timeout", 120.0))))
        except (TypeError, ValueError):
            timeout_s = 120.0
        bus = get_orbit_bus(self.settings)
        clean_target = target.strip()
        resolved = bus.resolve_target(clean_target)

        # Fast path 1: labeled `jlab run --label <name>` exit record already in OrbitBus KV
        kv_key = f"_run_exit:{clean_target}"
        existing = bus.get_kv(kv_key)
        if existing is not None and isinstance(existing.get("value"), dict):
            val = existing["value"]
            self.finish(
                json.dumps(
                    {
                        "ok": True,
                        "target": clean_target,
                        "terminal": val.get("terminal") or resolved,
                        "exitCode": int(val.get("exitCode", 0)),
                        "source": "labeled-run",
                    }
                )
            )
            return

        # Fast path 2: wait for `run.done.<label>` event OR foreground child exit on terminal
        role_meta = bus.get_role(resolved)
        is_labeled_run = (
            bool(body.get("labeledOnly"))
            or bus.get_kv(f"_run_active:{clean_target}") is not None
            or (
                role_meta is not None
                and role_meta.get("role") == "exec"
                and role_meta.get("alias") == clean_target
            )
        )
        deadline = time.monotonic() + timeout_s
        while not self._client_closed and time.monotonic() < deadline:
            # Check labeled run KV
            rec = bus.get_kv(kv_key)
            if rec is not None and isinstance(rec.get("value"), dict):
                val = rec["value"]
                self.finish(
                    json.dumps(
                        {
                            "ok": True,
                            "target": clean_target,
                            "terminal": val.get("terminal") or resolved,
                            "exitCode": int(val.get("exitCode", 0)),
                            "source": "labeled-run",
                        }
                    )
                )
                return

            # Also check event wait briefly (0.5s chunk) so labeled runs wake immediately
            _, events = await bus.wait_events(
                pattern=f"run.done.{clean_target}",
                since=0,
                wait_seconds=min(0.5, max(0.1, deadline - time.monotonic())),
                is_closed=lambda: self._client_closed,
            )
            if events:
                ev_data = events[-1].get("data") or {}
                self.finish(
                    json.dumps(
                        {
                            "ok": True,
                            "target": clean_target,
                            "terminal": ev_data.get("terminal") or resolved,
                            "exitCode": int(ev_data.get("exitCode", 0)),
                            "source": "event",
                        }
                    )
                )
                return

            # If caller passed a plain terminal name (not a labeled run), check if foreground finished
            if not is_labeled_run:
                try:
                    parsed = parse_remote_terminal_name(resolved)
                    if parsed is None:
                        term_manager = self.settings.get("terminal_manager")
                        term = (getattr(term_manager, "terminals", {}) or {}).get(resolved)
                        if term is not None:
                            store = _get_store(self.settings)
                            snap = await asyncio.to_thread(
                                _collect_terminals_snapshot, store, [(resolved, term)], False
                            )
                            tinfo = snap.get(resolved) or {}
                            hook = tinfo.get("hook") or {}
                            if hook.get("state") in ("done", "error") or not tinfo.get("hasActiveChild"):
                                self.finish(
                                    json.dumps(
                                        {
                                            "ok": True,
                                            "target": clean_target,
                                            "terminal": resolved,
                                            "exitCode": 1 if hook.get("state") == "error" else 0,
                                            "source": "terminal-idle",
                                        }
                                    )
                                )
                                return
                except Exception:
                    pass

        if not self._client_closed:
            self.set_status(408)
            self.finish(
                json.dumps(
                    {
                        "ok": False,
                        "timedOut": True,
                        "target": clean_target,
                        "error": f"Timed out waiting for '{clean_target}' after {timeout_s:.1f}s",
                    }
                )
            )
