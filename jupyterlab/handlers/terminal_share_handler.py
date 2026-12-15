"""Scoped Single-Terminal Share Links for OrbitTerm.

Allows an authenticated OrbitTerm owner to generate a cryptographically scoped
share URL (`/lab/share/t/<share_token>`) bound to ONE specific terminal session
(local, forward-WS remote, or reverse-WS-tunnel remote) in either:
- `rw` (interactive read & write)
- `ro` (view-only live spectator; server drops all guest stdin/resize frames)

Guests opening the link NEVER receive the JupyterLab server token and CANNOT
access `/lab`, `/api/contents`, `/api/kernels`, `/api/terminals`, other panes,
or any other Hub API. Revoking a share immediately kicks all live guest sockets.
"""

from __future__ import annotations

import asyncio
import codecs
import hashlib
import hmac
import html
import json
import logging
import os
import re
import secrets
import threading
import time
import urllib.parse
from pathlib import Path
from typing import Any

from jupyter_server.auth.decorator import authorized
from jupyter_server.base.handlers import APIHandler
from tornado import web
from tornado.websocket import WebSocketClientConnection, WebSocketHandler, websocket_connect

from .agent_workspace_handler import (
    _ANSI_ESCAPE_RE,
    _collect_terminals_snapshot,
    _get_store,
)
from .node_ws_tunnel import _set_ws_nodelay, get_node_ws_manager
from .remote_nodes_handler import (
    _send_input_to_local_terminal,
    get_remote_node_registry,
    parse_remote_terminal_name,
)

terminal_shares_path = r"/lab/api/terminal-shares"
terminal_share_item_path = r"/lab/api/terminal-shares/(?P<share_id>[A-Za-z0-9_-]+)"
shared_terminal_page_path = r"/lab/share/t/(?P<token>[A-Za-z0-9_-]+)"
shared_terminal_ws_path = r"/lab/share/ws/(?P<token>[A-Za-z0-9_-]+)"
shared_terminal_agent_api_path = r"/lab/share/api/(?P<token>[A-Za-z0-9_-]+)/(?P<action>status|read|input|wait|schema|context)"
shared_terminal_agent_ws_path = r"/lab/share/agent-ws/(?P<token>[A-Za-z0-9_-]+)"
shared_terminal_asset_path = r"/lab/share/assets/(?P<filename>xterm\.js|xterm\.css|addon-fit\.js)"

WS_CLOSE_SHARE_REVOKED = 4010
_WS_MAX_MESSAGE_BYTES = 16 * 1024 * 1024
_MAX_ACTIVE_SHARES = 200
_MAX_SOCKETS_PER_SHARE = 16
_MAX_WAITERS_PER_SHARE = 8
_MAX_INPUT_TEXT_CHARS = 65536
_MAX_KEYS_PER_REQUEST = 64
_PONG_TIMEOUT_SECONDS = 60.0
_SHARES_LOCK = threading.RLock()
_SHARE_ASSETS_DIR = Path(__file__).resolve().parent.parent / "share_assets"
_ALLOWED_ASSETS: dict[str, str] = {
    "xterm.js": "application/javascript; charset=utf-8",
    "addon-fit.js": "application/javascript; charset=utf-8",
    "xterm.css": "text/css; charset=utf-8",
}
_SHARE_LOG_TOKEN_RE = re.compile(
    r"(/lab/share/(?:t|ws|api|agent-ws)/)[A-Za-z0-9_-]+"
)


class ShareTokenLogFilter(logging.Filter):
    """Scrub share capability tokens from Tornado / Jupyter Server access logs."""

    def filter(self, record: logging.LogRecord) -> bool:
        try:
            if isinstance(record.msg, str) and "/lab/share/" in record.msg:
                record.msg = _SHARE_LOG_TOKEN_RE.sub(r"\1[REDACTED]", record.msg)
            if record.args:
                if isinstance(record.args, tuple):
                    record.args = tuple(
                        _SHARE_LOG_TOKEN_RE.sub(r"\1[REDACTED]", a)
                        if isinstance(a, str) and "/lab/share/" in a
                        else a
                        for a in record.args
                    )
                elif isinstance(record.args, dict):
                    record.args = {
                        k: (
                            _SHARE_LOG_TOKEN_RE.sub(r"\1[REDACTED]", v)
                            if isinstance(v, str) and "/lab/share/" in v
                            else v
                        )
                        for k, v in record.args.items()
                    }
        except Exception:
            pass
        return True


def install_share_log_scrubber() -> None:
    """Attach `ShareTokenLogFilter` to Tornado and Jupyter Server loggers."""
    flt = ShareTokenLogFilter()
    for name in ("tornado.access", "tornado.application", "tornado.general", "ServerApp"):
        logger = logging.getLogger(name)
        if not any(isinstance(f, ShareTokenLogFilter) for f in logger.filters):
            logger.addFilter(flt)

_NAMED_KEYS: dict[str, str] = {
    "enter": "\r",
    "return": "\r",
    "tab": "\t",
    "shift+tab": "\x1b[Z",
    "btab": "\x1b[Z",
    "esc": "\x1b",
    "escape": "\x1b",
    "space": " ",
    "backspace": "\x7f",
    "bs": "\x7f",
    "delete": "\x1b[3~",
    "up": "\x1b[A",
    "down": "\x1b[B",
    "right": "\x1b[C",
    "left": "\x1b[D",
    "home": "\x1b[H",
    "end": "\x1b[F",
    "pageup": "\x1b[5~",
    "pagedown": "\x1b[6~",
    "ctrl+c": "\x03",
    "ctrl+d": "\x04",
    "ctrl+z": "\x1a",
    "ctrl+l": "\x0c",
    "ctrl+u": "\x15",
    "ctrl+k": "\x0b",
    "ctrl+a": "\x01",
    "ctrl+e": "\x05",
    "ctrl+w": "\x17",
    "ctrl+r": "\x12",
    "ctrl+y": "\x19",
    "ctrl+n": "\x0e",
    "ctrl+p": "\x10",
}

_WAITING_HINT_RE = re.compile(
    r"(do you want to|allow\b|approve\b|confirm\b|press enter|\[y/n\]|\(y/n\)|"
    r"continue\?|proceed\?|waiting for|enter to confirm|yes,\s*allow)",
    re.IGNORECASE,
)
_ERROR_HINT_RE = re.compile(
    r"(traceback \(most recent call last\)|fatal:|segmentation fault|panic:|unhandled rejection)",
    re.IGNORECASE,
)


def _shares_file_path() -> Path:
    override = os.environ.get("ORBITTERM_SHARES_FILE")
    if override:
        return Path(override).expanduser()
    cfg_dir = os.environ.get("JUPYTER_CONFIG_DIR")
    if cfg_dir:
        return Path(cfg_dir).expanduser() / "orbitterm_shares.json"
    return Path.home() / ".jupyter" / "orbitterm_shares.json"


def _is_share_active(record: dict[str, Any], now: float | None = None) -> bool:
    if record.get("revoked"):
        return False
    exp = record.get("expiresAt")
    if isinstance(exp, (int, float)) and exp > 0:
        cur = time.time() if now is None else now
        if cur >= exp:
            return False
    return True


class TerminalShareRegistry:
    """Thread-safe persisted registry & live-viewer tracker for scoped terminal shares."""

    def __init__(self, logger: logging.Logger | None = None) -> None:
        self.log = logger or logging.getLogger(__name__)
        self._cache_path: Path | None = None
        self._cache_mtime_ns: int = -1
        self._records: list[dict[str, Any]] = []
        self._active_sockets: dict[str, set[Any]] = {}
        self._active_waiters: dict[str, int] = {}

    def _load_records(self, *, strict: bool = False) -> list[dict[str, Any]]:
        path = _shares_file_path()
        with _SHARES_LOCK:
            try:
                if not path.is_file():
                    self._cache_path = path
                    self._cache_mtime_ns = -1
                    self._records = []
                    return []
                mtime_ns = path.stat().st_mtime_ns
                if self._cache_path == path and self._cache_mtime_ns == mtime_ns:
                    return [dict(r) for r in self._records]
                data = json.loads(path.read_text(encoding="utf-8"))
                raw = data.get("shares") if isinstance(data, dict) else []
                clean: list[dict[str, Any]] = []
                for item in raw or []:
                    if (
                        isinstance(item, dict)
                        and isinstance(item.get("id"), str)
                        and isinstance(item.get("token"), str)
                        and isinstance(item.get("terminal"), str)
                    ):
                        clean.append(dict(item))
                self._cache_path = path
                self._cache_mtime_ns = mtime_ns
                self._records = clean
                return [dict(r) for r in clean]
            except Exception:
                if strict:
                    raise
                return [dict(r) for r in self._records]

    def _save_records(self, records: list[dict[str, Any]]) -> None:
        path = _shares_file_path()
        with _SHARES_LOCK:
            path.parent.mkdir(parents=True, exist_ok=True)
            tmp = path.with_suffix(".tmp")
            payload = json.dumps({"shares": records}, indent=2)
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
            try:
                self._cache_path = path
                self._cache_mtime_ns = path.stat().st_mtime_ns
                self._records = [dict(r) for r in records]
            except OSError:
                self._cache_mtime_ns = -1

    def create_share(
        self,
        terminal: str,
        mode: str = "rw",
        ttl_seconds: int = 86400,
        label: str = "",
        session_key: str = "",
    ) -> dict[str, Any]:
        clean_mode = "rw" if str(mode).lower() == "rw" else "ro"
        ttl_int = int(ttl_seconds)
        if ttl_int < 0:
            raise ValueError("ttlSeconds must be >= 0")
        ttl = min(ttl_int, 365 * 86400)
        now = time.time()
        rec: dict[str, Any] = {
            "id": secrets.token_hex(5),
            "token": secrets.token_urlsafe(32),
            "terminal": terminal.strip(),
            "sessionKey": session_key,
            "mode": clean_mode,
            "label": (label.strip() or terminal.strip())[:80],
            "createdAt": now,
            "expiresAt": (now + ttl) if ttl > 0 else 0,
            "revoked": False,
        }
        with _SHARES_LOCK:
            records = [r for r in self._load_records(strict=True) if _is_share_active(r, now)]
            if len(records) >= _MAX_ACTIVE_SHARES:
                raise ValueError(f"Maximum active share links ({_MAX_ACTIVE_SHARES}) reached")
            records.append(rec)
            self._save_records(records)
        return self._format_for_owner(rec)

    def list_shares(self, terminal: str | None = None) -> list[dict[str, Any]]:
        now = time.time()
        records = self._load_records()
        out: list[dict[str, Any]] = []
        for rec in records:
            if not _is_share_active(rec, now):
                continue
            if terminal and rec["terminal"] != terminal:
                continue
            out.append(self._format_for_owner(rec))
        return out

    def find_by_token(self, token: str) -> dict[str, Any] | None:
        if not token or len(token) < 16:
            return None
        now = time.time()
        matched: dict[str, Any] | None = None
        for rec in self._load_records():
            if hmac.compare_digest(str(rec.get("token") or ""), token):
                matched = rec
        if matched is None or not _is_share_active(matched, now):
            return None
        return matched

    def revoke_share(self, share_id: str) -> bool:
        removed_ids: list[str] = []
        with _SHARES_LOCK:
            records = self._load_records()
            next_records: list[dict[str, Any]] = []
            for rec in records:
                if rec["id"] == share_id:
                    removed_ids.append(rec["id"])
                else:
                    next_records.append(rec)
            if not removed_ids:
                return False
            self._save_records(next_records)
            sockets = list(self._active_sockets.pop(share_id, set()))

        for ws in sockets:
            ws.kick_revoked("Share link revoked by host")
        return True

    def revoke_for_terminal(self, terminal: str, reason: str = "Shared terminal closed") -> int:
        """Automatically revoke all shares bound to a shut-down terminal (prevents name-reuse hijack)."""
        revoked_ids: list[str] = []
        sockets_to_kick: list[Any] = []
        with _SHARES_LOCK:
            records = self._load_records()
            next_records: list[dict[str, Any]] = []
            for rec in records:
                if rec.get("terminal") == terminal:
                    revoked_ids.append(rec["id"])
                else:
                    next_records.append(rec)
            if not revoked_ids:
                return 0
            self._save_records(next_records)
            for sid in revoked_ids:
                sockets_to_kick.extend(self._active_sockets.pop(sid, set()))

        for ws in sockets_to_kick:
            ws.kick_revoked(reason)
        return len(revoked_ids)

    def register_socket_if_active(
        self, share_id: str, token: str, ws: Any
    ) -> tuple[bool, str]:
        """Atomically verify share is still active & under viewer cap, then register socket."""
        with _SHARES_LOCK:
            rec = self.find_by_token(token)
            if rec is None or rec.get("id") != share_id:
                return False, "Share link expired or revoked"
            group = self._active_sockets.setdefault(share_id, set())
            if len(group) >= _MAX_SOCKETS_PER_SHARE:
                return False, "Too many concurrent viewers on this share link"
            group.add(ws)
            return True, ""

    def unregister_socket(self, share_id: str, ws: Any) -> None:
        with _SHARES_LOCK:
            s = self._active_sockets.get(share_id)
            if s is not None:
                s.discard(ws)
                if not s:
                    self._active_sockets.pop(share_id, None)

    def acquire_waiter(self, share_id: str) -> bool:
        with _SHARES_LOCK:
            cur = self._active_waiters.get(share_id, 0)
            if cur >= _MAX_WAITERS_PER_SHARE:
                return False
            self._active_waiters[share_id] = cur + 1
            return True

    def release_waiter(self, share_id: str) -> None:
        with _SHARES_LOCK:
            cur = self._active_waiters.get(share_id, 0)
            if cur <= 1:
                self._active_waiters.pop(share_id, None)
            else:
                self._active_waiters[share_id] = cur - 1

    def viewer_count(self, share_id: str) -> int:
        with _SHARES_LOCK:
            return len(self._active_sockets.get(share_id, ()))

    def close_all_sockets(self) -> None:
        with _SHARES_LOCK:
            all_ws = [ws for group in self._active_sockets.values() for ws in group]
            self._active_sockets.clear()
        for ws in all_ws:
            ws.kick_revoked("Server shutting down")

    def _format_for_owner(self, rec: dict[str, Any]) -> dict[str, Any]:
        return {
            "id": rec["id"],
            "token": rec["token"],
            "path": f"lab/share/t/{rec['token']}",
            "terminal": rec["terminal"],
            "mode": rec["mode"],
            "label": rec.get("label") or rec["terminal"],
            "createdAt": rec["createdAt"],
            "expiresAt": rec["expiresAt"],
            "activeViewers": self.viewer_count(rec["id"]),
        }


def get_terminal_share_registry(settings: dict[str, Any]) -> TerminalShareRegistry:
    reg = settings.get("terminal_share_registry")
    if isinstance(reg, TerminalShareRegistry):
        return reg
    reg = TerminalShareRegistry()
    settings["terminal_share_registry"] = reg
    return reg


def _get_terminal_session_key(settings: dict[str, Any], name: str) -> str:
    """Return an immutable per-session key (PID for local terminals) to prevent recycled-name hijacks."""
    if parse_remote_terminal_name(name) is not None:
        return ""
    term_manager = settings.get("terminal_manager")
    term = (getattr(term_manager, "terminals", {}) or {}).get(name) if term_manager else None
    if term is None:
        return ""
    pid = getattr(getattr(term, "ptyproc", None), "pid", None)
    return f"pid:{pid}" if isinstance(pid, int) and pid > 0 else ""


def _terminal_exists(settings: dict[str, Any], name: str) -> bool:
    parsed = parse_remote_terminal_name(name)
    if parsed is not None:
        node_id, remote_name = parsed
        ws_ch = get_node_ws_manager(settings).get_channel(node_id)
        if ws_ch is not None:
            if not ws_ch.terminals:
                return False
            return any(str(t.get("name") or "") == remote_name for t in ws_ch.terminals)
        reg = get_remote_node_registry(settings)
        if reg.get_node(node_id) is None:
            return False
        cached = reg.list_cached_remote_terminals()
        return any(str(t.get("name") or "") == name for t in cached)
    term_manager = settings.get("terminal_manager")
    if term_manager is None:
        return False
    return name in (getattr(term_manager, "terminals", {}) or {})


def _validate_share_terminal(settings: dict[str, Any], share: dict[str, Any]) -> bool:
    """Check that the bound terminal exists AND has not been recycled into a different session."""
    term_name = str(share.get("terminal") or "")
    if not _terminal_exists(settings, term_name):
        return False
    expected_key = str(share.get("sessionKey") or "")
    if expected_key:
        current_key = _get_terminal_session_key(settings, term_name)
        if current_key and current_key != expected_key:
            get_terminal_share_registry(settings).revoke_share(str(share["id"]))
            return False
    return True


def attach_terminal_share_cleanup(term_manager: Any, serverapp: Any) -> None:
    """Wrap `term_manager.terminate` so closing a terminal auto-revokes all its share links."""
    if term_manager is None or getattr(term_manager, "_share_cleanup_attached", False):
        return
    orig_terminate = term_manager.terminate

    async def share_aware_terminate(name: str, force: bool = False) -> None:
        try:
            get_terminal_share_registry(serverapp.web_app.settings).revoke_for_terminal(
                name, reason="Shared terminal was closed by host"
            )
        except Exception:
            pass
        await orig_terminate(name, force=force)

    term_manager.terminate = share_aware_terminate
    term_manager._share_cleanup_attached = True


class TerminalSharesHandler(APIHandler):
    """Owner API to list or create scoped single-terminal share links."""

    auth_resource = "terminals"

    @web.authenticated
    @authorized
    async def get(self) -> None:
        terminal = self.get_query_argument("terminal", "").strip() or None
        reg = get_terminal_share_registry(self.settings)
        self.finish(json.dumps({"shares": reg.list_shares(terminal=terminal)}))

    @web.authenticated
    @authorized
    async def post(self) -> None:
        body = self.get_json_body()
        if not isinstance(body, dict):
            self.set_status(400)
            self.finish(json.dumps({"ok": False, "error": "Expected JSON object body"}))
            return
        terminal = str(body.get("terminal") or "").strip()
        if not terminal:
            self.set_status(400)
            self.finish(json.dumps({"ok": False, "error": "terminal is required"}))
            return
        if not _terminal_exists(self.settings, terminal):
            self.set_status(404)
            self.finish(json.dumps({"ok": False, "error": f"Terminal not found: {terminal}"}))
            return
        mode = str(body.get("mode") or "rw").strip().lower()
        if mode not in ("rw", "ro"):
            self.set_status(400)
            self.finish(json.dumps({"ok": False, "error": "mode must be 'rw' or 'ro'"}))
            return
        try:
            ttl = int(body.get("ttlSeconds", 86400))
        except (TypeError, ValueError):
            self.set_status(400)
            self.finish(json.dumps({"ok": False, "error": "ttlSeconds must be an integer >= 0"}))
            return
        if ttl < 0:
            self.set_status(400)
            self.finish(json.dumps({"ok": False, "error": "ttlSeconds must be >= 0"}))
            return
        label = str(body.get("label") or "").strip()
        session_key = _get_terminal_session_key(self.settings, terminal)
        reg = get_terminal_share_registry(self.settings)
        try:
            share = reg.create_share(
                terminal=terminal,
                mode=mode,
                ttl_seconds=ttl,
                label=label,
                session_key=session_key,
            )
        except ValueError as err:
            self.set_status(400)
            self.finish(json.dumps({"ok": False, "error": str(err)}))
            return
        self.finish(json.dumps({"ok": True, "share": share}))


class TerminalShareItemHandler(APIHandler):
    """Owner API to immediately revoke a share link and disconnect active guests."""

    auth_resource = "terminals"

    @web.authenticated
    @authorized
    async def delete(self, share_id: str) -> None:
        reg = get_terminal_share_registry(self.settings)
        ok = reg.revoke_share(share_id)
        if not ok:
            self.set_status(404)
            self.finish(json.dumps({"ok": False, "error": f"Share not found: {share_id}"}))
            return
        self.finish(json.dumps({"ok": True, "id": share_id}))


class SharedTerminalAssetHandler(web.RequestHandler):
    """Serve whitelisted xterm.js static assets for the isolated shared terminal page."""

    def get(self, filename: str) -> None:
        ctype = _ALLOWED_ASSETS.get(filename)
        if not ctype:
            raise web.HTTPError(404)
        target = _SHARE_ASSETS_DIR / filename
        if not target.is_file():
            raise web.HTTPError(404)
        self.set_header("Content-Type", ctype)
        self.set_header("Cache-Control", "public, max-age=86400")
        self.set_header("X-Content-Type-Options", "nosniff")
        self.finish(target.read_bytes())


def _render_error_page(title: str, detail: str) -> str:
    t = html.escape(title)
    d = html.escape(detail)
    return f"""<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <meta name="referrer" content="no-referrer" />
  <title>{t} — OrbitTerm</title>
  <style>
    html, body {{
      margin: 0; height: 100%; background: #0d1117; color: #e6edf3;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      display: flex; align-items: center; justify-content: center;
    }}
    .card {{
      max-width: 440px; padding: 28px 32px; border-radius: 12px;
      background: #161b22; border: 1px solid #30363d; text-align: center;
    }}
    h1 {{ margin: 0 0 10px; font-size: 18px; color: #f85149; }}
    p {{ margin: 0; font-size: 14px; color: #8b949e; line-height: 1.5; }}
  </style>
</head>
<body>
  <div class="card">
    <h1>{t}</h1>
    <p>{d}</p>
  </div>
</body>
</html>"""


def _render_shared_terminal_page(
    *,
    base_url: str,
    token: str,
    label: str,
    mode: str,
) -> str:
    prefix = "/" + base_url.strip("/") if base_url.strip("/") else ""
    safe_label = html.escape(label)
    is_ro = mode == "ro"
    mode_badge = "VIEW-ONLY" if is_ro else "INTERACTIVE"
    mode_cls = "ro" if is_ro else "rw"
    config_json = json.dumps(
        {
            "wsPath": f"{prefix}/lab/share/ws/{urllib.parse.quote(token, safe='')}",
            "readOnly": is_ro,
            "label": label,
        }
    ).replace("<", "\\u003c")

    return f"""<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <meta name="referrer" content="no-referrer" />
  <title>{safe_label} — OrbitTerm Shared Terminal</title>
  <link rel="stylesheet" href="{prefix}/lab/share/assets/xterm.css" />
  <style>
    * {{ box-sizing: border-box; }}
    html, body {{
      margin: 0; padding: 0; width: 100%; height: 100%;
      background: #0d1117; color: #e6edf3; overflow: hidden;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    }}
    .shell {{
      display: flex; flex-direction: column; width: 100%; height: 100%;
    }}
    .topbar {{
      height: 38px; flex-shrink: 0;
      display: flex; align-items: center; justify-content: space-between;
      padding: 0 12px; gap: 10px;
      background: #161b22; border-bottom: 1px solid #30363d;
      font-size: 12px;
    }}
    .left {{
      display: flex; align-items: center; gap: 8px; min-width: 0;
    }}
    .brand {{
      font-weight: 700; color: #58a6ff; letter-spacing: 0.02em; white-space: nowrap;
    }}
    .label {{
      font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
      color: #e6edf3; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
    }}
    .pill {{
      padding: 2px 7px; border-radius: 9999px; font-size: 10px; font-weight: 700;
      letter-spacing: 0.04em; white-space: nowrap; border: 1px solid transparent;
    }}
    .pill.rw {{
      background: rgba(16, 185, 129, 0.16); border-color: rgba(16, 185, 129, 0.45); color: #34d399;
    }}
    .pill.ro {{
      background: rgba(245, 158, 11, 0.16); border-color: rgba(245, 158, 11, 0.45); color: #fbbf24;
    }}
    .right {{
      display: flex; align-items: center; gap: 8px; flex-shrink: 0;
    }}
    .status {{
      display: inline-flex; align-items: center; gap: 6px; color: #8b949e;
    }}
    .dot {{
      width: 8px; height: 8px; border-radius: 50%; background: #d29922;
    }}
    .dot.ok {{ background: #3fb950; }}
    .dot.err {{ background: #f85149; }}
    .btn {{
      border: 1px solid #30363d; background: #21262d; color: #c9d1d9;
      border-radius: 6px; padding: 2px 8px; font-size: 12px; cursor: pointer;
    }}
    .btn:hover {{ background: #30363d; }}
    .stage {{
      position: relative; flex: 1 1 auto; min-height: 0; padding: 6px 8px; background: #0d1117;
    }}
    #terminal {{
      width: 100%; height: 100%;
    }}
    .banner {{
      display: none; position: absolute; inset: 0; z-index: 20;
      background: rgba(13, 17, 23, 0.86);
      align-items: center; justify-content: center;
    }}
    .banner.show {{ display: flex; }}
    .banner-card {{
      padding: 20px 26px; border-radius: 10px; background: #161b22;
      border: 1px solid #30363d; text-align: center; max-width: 380px;
    }}
    .banner-card h2 {{ margin: 0 0 8px; font-size: 16px; color: #f85149; }}
    .banner-card p {{ margin: 0; font-size: 13px; color: #8b949e; }}
  </style>
</head>
<body>
  <div class="shell">
    <div class="topbar">
      <div class="left">
        <span class="brand">OrbitTerm</span>
        <span class="label" title="{safe_label}">{safe_label}</span>
        <span class="pill {mode_cls}">{mode_badge}</span>
      </div>
      <div class="right">
        <span class="status"><span id="dot" class="dot"></span><span id="statusText">Connecting…</span></span>
        <button id="fontMinus" class="btn" type="button" title="Decrease font size">A-</button>
        <button id="fontPlus" class="btn" type="button" title="Increase font size">A+</button>
      </div>
    </div>
    <div class="stage">
      <div id="terminal"></div>
      <div id="banner" class="banner">
        <div class="banner-card">
          <h2 id="bannerTitle">Disconnected</h2>
          <p id="bannerDetail"></p>
        </div>
      </div>
    </div>
  </div>
  <script src="{prefix}/lab/share/assets/xterm.js"></script>
  <script src="{prefix}/lab/share/assets/addon-fit.js"></script>
  <script>
    (function () {{
      const cfg = {config_json};
      const dot = document.getElementById('dot');
      const statusText = document.getElementById('statusText');
      const banner = document.getElementById('banner');
      const bannerTitle = document.getElementById('bannerTitle');
      const bannerDetail = document.getElementById('bannerDetail');

      const term = new window.Terminal({{
        cursorBlink: !cfg.readOnly,
        disableStdin: Boolean(cfg.readOnly),
        fontSize: 13,
        fontFamily: 'Menlo, Monaco, Consolas, "Courier New", monospace',
        scrollback: 5000,
        theme: {{
          background: '#0d1117',
          foreground: '#e6edf3',
          cursor: '#58a6ff',
          selectionBackground: 'rgba(88, 166, 255, 0.3)'
        }}
      }});
      const fitAddon = new window.FitAddon.FitAddon();
      term.loadAddon(fitAddon);
      term.open(document.getElementById('terminal'));
      fitAddon.fit();
      if (!cfg.readOnly) {{
        term.focus();
      }}

      let ws = null;
      let stopped = false;
      let retryMs = 1000;
      const encoder = new TextEncoder();

      function setStatus(cls, text) {{
        dot.className = 'dot' + (cls ? ' ' + cls : '');
        statusText.textContent = text;
      }}

      function showBanner(title, detail) {{
        bannerTitle.textContent = title;
        bannerDetail.textContent = detail;
        banner.classList.add('show');
      }}

      function sendResize() {{
        if (cfg.readOnly || !ws || ws.readyState !== WebSocket.OPEN) return;
        const rows = Math.max(2, term.rows || 24);
        const cols = Math.max(10, term.cols || 80);
        const frame = new Uint8Array(5);
        frame[0] = 1;
        frame[1] = (rows >> 8) & 0xff;
        frame[2] = rows & 0xff;
        frame[3] = (cols >> 8) & 0xff;
        frame[4] = cols & 0xff;
        ws.send(frame);
      }}

      term.onData(function (data) {{
        if (cfg.readOnly || !ws || ws.readyState !== WebSocket.OPEN) return;
        const body = encoder.encode(data);
        const frame = new Uint8Array(1 + body.length);
        frame[0] = 0;
        frame.set(body, 1);
        ws.send(frame);
      }});

      let resizeTimer = null;
      function scheduleFit() {{
        if (resizeTimer) clearTimeout(resizeTimer);
        resizeTimer = setTimeout(function () {{
          fitAddon.fit();
          sendResize();
        }}, 50);
      }}
      window.addEventListener('resize', scheduleFit);

      document.getElementById('fontMinus').addEventListener('click', function () {{
        term.options.fontSize = Math.max(10, (term.options.fontSize || 13) - 1);
        scheduleFit();
      }});
      document.getElementById('fontPlus').addEventListener('click', function () {{
        term.options.fontSize = Math.min(24, (term.options.fontSize || 13) + 1);
        scheduleFit();
      }});

      function connect() {{
        if (stopped) return;
        setStatus('', 'Connecting…');
        const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
        const url = proto + '//' + window.location.host + cfg.wsPath;
        ws = new WebSocket(url);
        ws.binaryType = 'arraybuffer';

        ws.onopen = function () {{
          retryMs = 1000;
          banner.classList.remove('show');
          setStatus('ok', cfg.readOnly ? 'Live (View-Only)' : 'Connected');
          fitAddon.fit();
          sendResize();
        }};

        ws.onmessage = function (ev) {{
          if (!(ev.data instanceof ArrayBuffer)) return;
          const bytes = new Uint8Array(ev.data);
          if (bytes.length === 0) return;
          const op = bytes[0];
          if (op === 2) {{
            term.reset();
            if (bytes.length > 1) {{
              term.write(bytes.subarray(1));
            }}
          }} else if (op === 0) {{
            if (bytes.length > 1) {{
              term.write(bytes.subarray(1));
            }}
          }} else if (op === 3) {{
            stopped = true;
            setStatus('err', 'Exited');
            showBanner('Terminal Session Ended', 'The shared terminal process has exited.');
          }}
        }};

        ws.onclose = function (ev) {{
          ws = null;
          if (stopped) return;
          if (ev.code === {WS_CLOSE_SHARE_REVOKED}) {{
            stopped = true;
            setStatus('err', 'Revoked');
            showBanner('Share Link Revoked', ev.reason || 'The host revoked or expired this share link.');
            return;
          }}
          if (ev.code === 1000) {{
            stopped = true;
            setStatus('err', 'Closed');
            showBanner('Session Closed', 'This shared terminal session is no longer active.');
            return;
          }}
          setStatus('err', 'Reconnecting…');
          const wait = retryMs;
          retryMs = Math.min(retryMs * 2, 10000);
          // Probe share status on 1006 so revoked/stopped shares stop reconnecting cleanly.
          fetch(window.location.pathname + '?format=json', {{ cache: 'no-store' }})
            .then(function (r) {{
              if (r.status === 410) {{
                stopped = true;
                setStatus('err', 'Revoked');
                showBanner('Share Link Revoked', 'The host revoked or expired this share link.');
                return;
              }}
              if (r.status === 404) {{
                stopped = true;
                setStatus('err', 'Closed');
                showBanner('Terminal Not Running', 'The shared terminal session is no longer active.');
                return;
              }}
              setTimeout(connect, wait);
            }})
            .catch(function () {{
              setTimeout(connect, wait);
            }});
        }};
      }}

      connect();
    }})();
  </script>
</body>
</html>"""


class SharedTerminalPageHandler(web.RequestHandler):
    """Unauthenticated guest HTML entry point scoped strictly to a single share token."""

    def get(self, token: str) -> None:
        self.set_header("Cache-Control", "no-store")
        self.set_header("Referrer-Policy", "no-referrer")
        self.set_header("X-Frame-Options", "SAMEORIGIN")
        self.set_header("X-Content-Type-Options", "nosniff")
        self.set_header(
            "Content-Security-Policy",
            "default-src 'none'; script-src 'self' 'unsafe-inline'; "
            "style-src 'self' 'unsafe-inline'; connect-src 'self' ws: wss:; "
            "font-src 'self' data:; img-src 'self' data:;",
        )

        reg = get_terminal_share_registry(self.settings)
        share = reg.find_by_token(token)
        if share is None:
            if self._wants_json():
                self.set_status(410)
                self.set_header("Content-Type", "application/json; charset=utf-8")
                self.finish(json.dumps({"ok": False, "error": "Share link expired or revoked"}))
                return
            self.set_status(410)
            self.finish(
                _render_error_page(
                    "Share Link Expired or Revoked",
                    "This single-terminal share link is invalid, expired, or has been revoked by the host.",
                )
            )
            return

        if not _validate_share_terminal(self.settings, share):
            if self._wants_json():
                self.set_status(404)
                self.set_header("Content-Type", "application/json; charset=utf-8")
                self.finish(json.dumps({"ok": False, "error": "Shared terminal is not running"}))
                return
            self.set_status(404)
            self.finish(
                _render_error_page(
                    "Terminal Not Running",
                    "The shared terminal session is no longer active on the host.",
                )
            )
            return

        if self._wants_json():
            self.set_header("Content-Type", "application/json; charset=utf-8")
            self.finish(json.dumps(_build_stap_schema(self, share, token)))
            return

        base_url = str(self.settings.get("base_url") or "/")
        self.finish(
            _render_shared_terminal_page(
                base_url=base_url,
                token=token,
                label=str(share.get("label") or share["terminal"]),
                mode=str(share.get("mode") or "rw"),
            )
        )

    def _wants_json(self) -> bool:
        if self.get_query_argument("format", "").strip().lower() == "json":
            return True
        accept = (self.request.headers.get("Accept") or "").lower()
        return "application/json" in accept and "text/html" not in accept


class SharedTerminalWebSocketHandler(WebSocketHandler):
    """Scoped binary WebSocket proxy granting a guest access to ONLY ONE shared terminal."""

    def initialize(self) -> None:
        self._share_id: str = ""
        self._share_token: str = ""
        self._term_name: str = ""
        self._read_only: bool = True
        self._expires_at: float = 0.0
        self._closed: bool = False
        self._upstream: WebSocketClientConnection | None = None
        self._remote_json_mode: bool = False
        self._upstream_clean_exit: bool = False
        self._pump_task: asyncio.Task[None] | None = None
        self._ping_task: asyncio.Task[None] | None = None
        self._tunnel_channel: Any = None
        self._tunnel_sid: str | None = None
        self._tunnel_out_queue: asyncio.Queue[bytes | None] | None = None
        self._tunnel_writer_task: asyncio.Task[None] | None = None
        self._pending_in: list[bytes] = []
        self._last_pong: float = time.monotonic()

    def on_pong(self, data: bytes) -> None:
        self._last_pong = time.monotonic()

    def get_compression_options(self) -> dict[str, Any] | None:
        return None

    def check_origin(self, origin: str) -> bool:
        """Enforce strict same-origin WebSocket handshakes to prevent CSWSH."""
        parsed_origin = urllib.parse.urlparse(origin)
        origin_host = (parsed_origin.netloc or "").lower()
        req_host = (self.request.headers.get("Host") or "").lower()
        return bool(origin_host) and origin_host == req_host

    async def get(self, token: str, *args: Any, **kwargs: Any) -> None:
        reg = get_terminal_share_registry(self.settings)
        share = reg.find_by_token(token)
        if share is None:
            raise web.HTTPError(403, "Invalid or revoked share link")
        term_name = str(share["terminal"])
        if not _validate_share_terminal(self.settings, share):
            raise web.HTTPError(404, "Shared terminal is not running")

        self._share_id = str(share["id"])
        self._share_token = token
        self._term_name = term_name
        # Fail closed: anything other than explicit "rw" is treated as view-only.
        self._read_only = str(share.get("mode") or "").lower() != "rw"
        self._expires_at = float(share.get("expiresAt") or 0)
        resp = super().get(token, *args, **kwargs)
        if resp is not None:
            await resp

    async def open(self, token: str, *args: Any, **kwargs: Any) -> None:  # type: ignore[override]
        _set_ws_nodelay(self)
        self._last_pong = time.monotonic()
        reg = get_terminal_share_registry(self.settings)
        ok, err_reason = reg.register_socket_if_active(self._share_id, self._share_token, self)
        if not ok:
            self._closed = True
            self.close(code=WS_CLOSE_SHARE_REVOKED, reason=err_reason[:120])
            return

        term_name = self._term_name
        remote_parsed = parse_remote_terminal_name(term_name)
        if remote_parsed is not None:
            node_id, remote_name = remote_parsed
            ws_ch = get_node_ws_manager(self.settings).get_channel(node_id)
            if ws_ch is not None and ws_ch.transport == "ws-tunnel":
                self._tunnel_channel = ws_ch
                out_q: asyncio.Queue[bytes | None] = asyncio.Queue(maxsize=256)
                self._tunnel_out_queue = out_q

                def _on_tunnel_frame(pkt: bytes | None) -> None:
                    if self._closed or self.ws_connection is None:
                        return
                    try:
                        out_q.put_nowait(pkt)
                    except asyncio.QueueFull:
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
                if not self._read_only:
                    for frame in self._pending_in:
                        ws_ch.send_pty_frame(self._tunnel_sid, frame)
                self._pending_in.clear()
                self._ping_task = asyncio.create_task(self._keepalive_and_expiry())
                return

            node_reg = get_remote_node_registry(self.settings)
            node = node_reg.get_node(node_id)
            if node is None:
                self.close(code=1011, reason="Remote node unavailable")
                return
            try:
                self._upstream = await websocket_connect(
                    node_reg.build_ws_request(node, remote_name, use_rust_pty=True),
                    max_message_size=_WS_MAX_MESSAGE_BYTES,
                    ping_interval=30,
                    ping_timeout=25,
                )
                self._remote_json_mode = False
            except Exception:
                try:
                    self._upstream = await websocket_connect(
                        node_reg.build_ws_request(node, remote_name, use_rust_pty=False),
                        max_message_size=_WS_MAX_MESSAGE_BYTES,
                        ping_interval=30,
                        ping_timeout=25,
                    )
                    self._remote_json_mode = True
                except Exception:
                    self.close(code=1011, reason="Remote terminal connect failed")
                    return
        else:
            daemon = self.settings.get("rust_pty_daemon")
            if daemon is None or not daemon.is_running:
                self.close(code=1011, reason="Rust PTY daemon unavailable")
                return
            try:
                self._upstream = await websocket_connect(
                    daemon.ws_request(term_name),
                    max_message_size=_WS_MAX_MESSAGE_BYTES,
                    ping_interval=30,
                    ping_timeout=25,
                )
                self._remote_json_mode = False
            except Exception:
                self.close(code=1011, reason="Upstream PTY connect failed")
                return

        if self._closed:
            self._upstream.close()
            self._upstream = None
            return

        _set_ws_nodelay(self._upstream)
        if not self._read_only:
            for frame in self._pending_in:
                try:
                    self._forward_to_upstream(frame)
                except Exception:
                    break
        self._pending_in.clear()

        self._pump_task = asyncio.create_task(self._pump_upstream())
        self._ping_task = asyncio.create_task(self._keepalive_and_expiry())

    def kick_revoked(self, reason: str = "Share link revoked") -> None:
        if self._closed:
            return
        self._cleanup()
        try:
            self.close(code=WS_CLOSE_SHARE_REVOKED, reason=reason[:120])
        except Exception:
            pass

    def _is_expired(self) -> bool:
        return self._expires_at > 0 and time.time() >= self._expires_at

    def _forward_to_upstream(self, payload: bytes) -> None:
        if self._read_only or self._upstream is None or not payload:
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

    async def _keepalive_and_expiry(self) -> None:
        try:
            while not self._closed:
                sleep_s = 15.0
                if self._expires_at > 0:
                    rem = self._expires_at - time.time()
                    if rem <= 0:
                        self.kick_revoked("Share link expired")
                        break
                    sleep_s = max(0.2, min(15.0, rem))
                await asyncio.sleep(sleep_s)
                if self._closed or self.ws_connection is None:
                    break
                if self._is_expired():
                    self.kick_revoked("Share link expired")
                    break
                if (time.monotonic() - self._last_pong) > _PONG_TIMEOUT_SECONDS:
                    self._cleanup()
                    try:
                        self.close(code=1001, reason="Ping timeout")
                    except Exception:
                        pass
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
        if self._is_expired():
            self.kick_revoked("Share link expired")
            return
        if self._read_only:
            # Server-side enforcement: view-only guests can NEVER send stdin or resize.
            return
        payload = message if isinstance(message, bytes) else message.encode("utf-8")
        if not payload or payload[0] not in (0, 1) or len(payload) > _MAX_INPUT_TEXT_CHARS + 1:
            return
        if self._tunnel_channel is not None and self._tunnel_sid is not None:
            try:
                self._tunnel_channel.send_pty_frame(self._tunnel_sid, payload)
            except Exception:
                pass
            return
        if self._upstream is None:
            if len(self._pending_in) < 128:
                self._pending_in.append(payload)
            return
        try:
            self._forward_to_upstream(payload)
        except Exception:
            pass

    def _cleanup(self) -> None:
        self._closed = True
        self._pending_in.clear()
        if self._share_id:
            get_terminal_share_registry(self.settings).unregister_socket(self._share_id, self)
        if self._tunnel_channel is not None and self._tunnel_sid is not None:
            try:
                self._tunnel_channel.close_pty_stream(self._tunnel_sid)
            except Exception:
                pass
            self._tunnel_channel = None
            self._tunnel_sid = None
        if self._tunnel_writer_task is not None and not self._tunnel_writer_task.done():
            self._tunnel_writer_task.cancel()
            self._tunnel_writer_task = None
        self._tunnel_out_queue = None
        if self._upstream is not None:
            try:
                self._upstream.close()
            except Exception:
                pass
            self._upstream = None
        if self._pump_task is not None and not self._pump_task.done():
            self._pump_task.cancel()
            self._pump_task = None
        if self._ping_task is not None and not self._ping_task.done():
            self._ping_task.cancel()
            self._ping_task = None

    def on_close(self) -> None:
        self._cleanup()


# =============================================================================
# STAP v1 — Shared-Terminal Agent-to-Agent Protocol (HTTP JSON + Full-Duplex WS)
# =============================================================================


def _clean_plain_lines(raw: str, max_lines: int = 60) -> tuple[list[str], str, int]:
    cleaned = _ANSI_ESCAPE_RE.sub("", raw or "").replace("\r\n", "\n").replace("\r", "\n")
    cleaned = re.sub(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]", "", cleaned)
    all_lines = [ln.rstrip() for ln in cleaned.splitlines()]
    while all_lines and not all_lines[-1].strip():
        all_lines.pop()
    total = len(all_lines)
    tail = all_lines[-max_lines:] if max_lines > 0 else all_lines
    return tail, "\n".join(tail), total


def _text_digest(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8", errors="replace")).hexdigest()[:16]


async def _read_shared_terminal_plain(
    settings: dict[str, Any], term_name: str, max_chars: int = 65536
) -> str:
    remote_parsed = parse_remote_terminal_name(term_name)
    if remote_parsed is not None:
        node_id, remote_name = remote_parsed
        ws_ch = get_node_ws_manager(settings).get_channel(node_id)
        if ws_ch is not None:
            data = await ws_ch.rpc(
                "terminal_history",
                {"name": remote_name, "plain": True, "maxChars": max_chars},
                timeout=6.0,
            )
            return str(data.get("content") or "") if isinstance(data, dict) else ""
        node_reg = get_remote_node_registry(settings)
        node = node_reg.get_node(node_id)
        if node is None:
            raise FileNotFoundError(f"Remote node not found: {node_id}")
        q = f"plain=1&maxChars={max_chars}"
        data = await asyncio.to_thread(
            node_reg.request_json,
            node,
            "GET",
            f"/lab/api/terminal-history/{urllib.parse.quote(remote_name, safe='')}?{q}",
            None,
            5.0,
        )
        return str(data.get("content") or "") if isinstance(data, dict) else ""

    term_manager = settings.get("terminal_manager")
    terminals: dict[str, Any] = getattr(term_manager, "terminals", {}) or {}
    term = terminals.get(term_name)
    if term is None:
        raise FileNotFoundError(f"Terminal not found: {term_name}")
    if getattr(term, "is_rust_pty", False):
        daemon = settings.get("rust_pty_daemon")
        if daemon is not None and daemon.is_running:
            return await asyncio.to_thread(
                daemon.get_history, term_name, max_bytes=max_chars, plain=True
            )
    buf = getattr(term, "read_buffer", None)
    raw = "".join(buf) if buf else ""
    if len(raw) > max_chars:
        raw = raw[-max_chars:]
    return raw


async def _send_shared_terminal_raw(
    settings: dict[str, Any], term_name: str, payload: str
) -> None:
    if not payload:
        return
    remote_parsed = parse_remote_terminal_name(term_name)
    if remote_parsed is not None:
        node_id, remote_name = remote_parsed
        ws_ch = get_node_ws_manager(settings).get_channel(node_id)
        if ws_ch is not None:
            await ws_ch.rpc(
                "terminal_send",
                {"name": remote_name, "text": payload, "enter": False},
                timeout=6.0,
            )
            return
        node_reg = get_remote_node_registry(settings)
        node = node_reg.get_node(node_id)
        if node is None:
            raise FileNotFoundError(f"Remote node not found: {node_id}")
        await asyncio.to_thread(
            node_reg.request_json,
            node,
            "POST",
            f"/lab/api/terminal-send/{urllib.parse.quote(remote_name, safe='')}",
            {"text": payload, "enter": False},
            6.0,
        )
        return

    ok = await _send_input_to_local_terminal(settings, term_name, payload)
    if not ok:
        raise FileNotFoundError(f"Terminal not found: {term_name}")


async def _dispatch_agent_input(
    settings: dict[str, Any],
    term_name: str,
    *,
    text: str = "",
    enter: bool = False,
    keys: list[str] | None = None,
    delay_ms: int = 40,
) -> dict[str, Any]:
    if len(text) > _MAX_INPUT_TEXT_CHARS:
        raise ValueError(f"text exceeds maximum length ({_MAX_INPUT_TEXT_CHARS} chars)")
    key_list = keys or []
    if len(key_list) > _MAX_KEYS_PER_REQUEST:
        raise ValueError(f"keys array exceeds maximum length ({_MAX_KEYS_PER_REQUEST})")
    delay_s = max(0.0, min(float(delay_ms), 500.0)) / 1000.0
    sent_steps = 0
    if text:
        await _send_shared_terminal_raw(settings, term_name, text)
        sent_steps += 1
        if enter:
            if delay_s > 0:
                await asyncio.sleep(delay_s)
            await _send_shared_terminal_raw(settings, term_name, "\r")
            sent_steps += 1
    elif enter:
        await _send_shared_terminal_raw(settings, term_name, "\r")
        sent_steps += 1

    resolved_keys: list[str] = []
    for raw_key in key_list:
        k = str(raw_key).strip().lower()
        if not k:
            continue
        seq = _NAMED_KEYS.get(k)
        if seq is None:
            raise ValueError(
                f"Unknown key '{raw_key}'. Supported: {', '.join(sorted(_NAMED_KEYS))}"
            )
        if sent_steps > 0 and delay_s > 0:
            await asyncio.sleep(delay_s)
        await _send_shared_terminal_raw(settings, term_name, seq)
        resolved_keys.append(k)
        sent_steps += 1

    return {"ok": True, "sentSteps": sent_steps, "keys": resolved_keys}


_NESTED_QUANTIFIER_RE = re.compile(
    r"(\([^)]*[+*?][^)]*\)[+*?{])|(\(\?)|(\\[1-9])"
)


def _compile_safe_wait_pattern(pattern_str: str) -> re.Pattern[str]:
    """Reject ReDoS-prone regex constructs (nested quantifiers, lookarounds, backrefs)."""
    if not pattern_str or len(pattern_str) > 128:
        raise ValueError("Valid 'pattern' (1..128 chars) is required")
    if _NESTED_QUANTIFIER_RE.search(pattern_str):
        raise ValueError(
            "Unsafe regex construct rejected (nested quantifiers, lookarounds, or backreferences). "
            "Use simple regex or until='contains' for literal substring matching."
        )
    return re.compile(pattern_str)


async def _collect_single_terminal_telemetry(
    settings: dict[str, Any], term_name: str
) -> dict[str, Any]:
    remote_parsed = parse_remote_terminal_name(term_name)
    if remote_parsed is not None:
        ws_telem = get_node_ws_manager(settings).collect_ws_telemetry()
        if term_name in ws_telem:
            return dict(ws_telem[term_name])
        node_reg = get_remote_node_registry(settings)
        rem_telem = await asyncio.to_thread(node_reg.collect_remote_telemetry_sync)
        if term_name in rem_telem:
            return dict(rem_telem[term_name])
        return {"name": term_name}

    store = _get_store(settings)
    term_manager = settings.get("terminal_manager")
    terminals: dict[str, Any] = getattr(term_manager, "terminals", {}) or {}
    term = terminals.get(term_name)
    if term is None:
        return {"name": term_name}
    snap = await asyncio.to_thread(_collect_terminals_snapshot, store, [(term_name, term)], True)
    return dict(snap.get(term_name) or {"name": term_name})


def _infer_semantic_state(telem: dict[str, Any], tail_lines: list[str]) -> str:
    hook = telem.get("hook")
    if isinstance(hook, dict) and isinstance(hook.get("state"), str) and hook["state"] != "idle":
        return "waiting" if hook["state"] == "needs_attention" else hook["state"]
    tail_sample = "\n".join(tail_lines[-8:])
    if _WAITING_HINT_RE.search(tail_sample):
        return "waiting"
    if _ERROR_HINT_RE.search(tail_sample):
        return "error"
    if telem.get("hasActiveChild") or telem.get("foregroundProcess"):
        return "running"
    return "idle"


def _build_stap_endpoints(handler: web.RequestHandler, token: str) -> dict[str, str]:
    base_url = str(handler.settings.get("base_url") or "/")
    prefix = "/" + base_url.strip("/") if base_url.strip("/") else ""
    proto = handler.request.protocol or "http"
    ws_proto = "wss" if proto == "https" else "ws"
    host = handler.request.host or "127.0.0.1:8888"
    tok = urllib.parse.quote(token, safe="")
    http_root = f"{proto}://{host}{prefix}"
    ws_root = f"{ws_proto}://{host}{prefix}"
    return {
        "page": f"{http_root}/lab/share/t/{tok}",
        "status": f"{http_root}/lab/share/api/{tok}/status",
        "context": f"{http_root}/lab/share/api/{tok}/context",
        "read": f"{http_root}/lab/share/api/{tok}/read",
        "input": f"{http_root}/lab/share/api/{tok}/input",
        "wait": f"{http_root}/lab/share/api/{tok}/wait",
        "schema": f"{http_root}/lab/share/api/{tok}/schema",
        "agentWs": f"{ws_root}/lab/share/agent-ws/{tok}",
    }


def _build_stap_schema(
    handler: web.RequestHandler, share: dict[str, Any], token: str
) -> dict[str, Any]:
    mode = str(share.get("mode") or "rw")
    endpoints = _build_stap_endpoints(handler, token)
    caps = ["status", "context", "read", "wait", "agentWs"]
    if mode == "rw":
        caps.extend(["input", "keys"])
    return {
        "protocol": "orbitterm-stap/1.0",
        "description": (
            "OrbitTerm Scoped Single-Terminal Agent Protocol. Grants access ONLY to "
            "this single terminal session (no access to host files, other terminals, or Jupyter APIs)."
        ),
        "label": str(share.get("label") or share["terminal"]),
        "mode": mode,
        "capabilities": caps,
        "supportedKeys": sorted(_NAMED_KEYS.keys()),
        "endpoints": endpoints,
        "examples": {
            "inspect": f"curl -s '{endpoints['status']}'",
            "read": f"curl -s '{endpoints['read']}?lines=60'",
            "sendPrompt": (
                f"curl -s -X POST '{endpoints['input']}' "
                "-H 'Content-Type: application/json' "
                '-d \'{"text":"status please","enter":true}\''
                if mode == "rw"
                else None
            ),
            "sendControlKey": (
                f"curl -s -X POST '{endpoints['input']}' "
                "-H 'Content-Type: application/json' "
                '-d \'{"keys":["ctrl+c"]}\''
                if mode == "rw"
                else None
            ),
            "waitForIdle": (
                f"curl -s -X POST '{endpoints['wait']}' "
                "-H 'Content-Type: application/json' "
                '-d \'{"until":"idle","idleSeconds":2.5,"timeout":30}\''
            ),
        },
    }


async def _build_stap_status_payload(
    handler: web.RequestHandler,
    share: dict[str, Any],
    token: str,
    lines: int = 40,
) -> dict[str, Any]:
    term_name = str(share["terminal"])
    mode = str(share.get("mode") or "rw")
    telem, raw_hist = await asyncio.gather(
        _collect_single_terminal_telemetry(handler.settings, term_name),
        _read_shared_terminal_plain(handler.settings, term_name, max_chars=65536),
    )
    tail_lines, recent_output, total_lines = _clean_plain_lines(raw_hist, max_lines=lines)
    state = _infer_semantic_state(telem, tail_lines)
    caps = ["status", "context", "read", "wait", "agentWs"] + (["input", "keys"] if mode == "rw" else [])
    return {
        "protocol": "orbitterm-stap/1.0",
        "label": str(share.get("label") or term_name),
        "mode": mode,
        "capabilities": caps,
        "state": state,
        "agentKind": telem.get("agentKind"),
        "foregroundProcess": telem.get("foregroundProcess"),
        "hasActiveChild": bool(telem.get("hasActiveChild")),
        "cwd": telem.get("cwd"),
        "git": telem.get("git"),
        "hook": telem.get("hook"),
        "totalLines": total_lines,
        "tailLines": tail_lines,
        "recentOutput": recent_output,
        "digest": _text_digest(recent_output),
        "endpoints": _build_stap_endpoints(handler, token),
    }


class SharedTerminalAgentApiHandler(web.RequestHandler):
    """Scoped Agent-to-Agent HTTP JSON API (`/lab/share/api/<token>/<action>`)."""

    def initialize(self) -> None:
        self._client_closed: bool = False

    def on_connection_close(self) -> None:
        self._client_closed = True

    def check_xsrf_cookie(self) -> None:
        # Authenticated solely by the 256-bit capability token in the path (no cookies used).
        return None

    def _set_json_headers(self) -> None:
        self.set_header("Content-Type", "application/json; charset=utf-8")
        self.set_header("Cache-Control", "no-store")
        self.set_header("Referrer-Policy", "no-referrer")
        self.set_header("X-Content-Type-Options", "nosniff")

    def _resolve_share(self, token: str) -> dict[str, Any] | None:
        reg = get_terminal_share_registry(self.settings)
        share = reg.find_by_token(token)
        if share is None:
            self.set_status(410)
            self.finish(json.dumps({"ok": False, "error": "Share link expired or revoked"}))
            return None
        if not _validate_share_terminal(self.settings, share):
            self.set_status(404)
            self.finish(json.dumps({"ok": False, "error": "Shared terminal is not running"}))
            return None
        return share

    async def get(self, token: str, action: str) -> None:
        self._set_json_headers()
        share = self._resolve_share(token)
        if share is None:
            return
        if action == "schema":
            self.finish(json.dumps(_build_stap_schema(self, share, token)))
            return
        if action == "status":
            try:
                lines = max(1, min(int(self.get_query_argument("lines", "40")), 500))
            except ValueError:
                lines = 40
            try:
                payload = await _build_stap_status_payload(self, share, token, lines=lines)
                self.finish(json.dumps(payload))
            except Exception as err:
                self.set_status(502)
                self.finish(json.dumps({"ok": False, "error": str(err)}))
            return
        if action == "context":
            try:
                max_turns = max(1, min(int(self.get_query_argument("turns", "8")), 30))
            except ValueError:
                max_turns = 8
            try:
                max_lines = max(10, min(int(self.get_query_argument("lines", "50")), 300))
            except ValueError:
                max_lines = 50
            try:
                term_name = str(share["terminal"])
                parsed = parse_remote_terminal_name(term_name)
                if parsed is not None:
                    node_id, remote_name = parsed
                    ch = get_node_ws_manager(self.settings).get_channel(node_id)
                    if ch is not None:
                        ctx = await ch.rpc(
                            "terminal_context",
                            {"name": remote_name, "turns": max_turns, "lines": max_lines},
                            timeout=10.0,
                        )
                    else:
                        node_reg = get_remote_node_registry(self.settings)
                        node = node_reg.get_node(node_id)
                        if node is None:
                            raise FileNotFoundError(f"Remote node not found: {node_id}")
                        ctx = await asyncio.to_thread(
                            node_reg.request_json,
                            node,
                            "GET",
                            f"/lab/api/terminal-context/{urllib.parse.quote(remote_name, safe='')}?turns={max_turns}&lines={max_lines}",
                            None,
                            10.0,
                        )
                else:
                    from .terminal_mesh_handler import collect_local_terminal_context

                    ctx = await asyncio.to_thread(
                        collect_local_terminal_context,
                        self.settings,
                        term_name,
                        max_turns=max_turns,
                        max_lines=max_lines,
                    )
                if isinstance(ctx, dict):
                    ctx["label"] = str(share.get("label") or term_name)
                    ctx["mode"] = str(share.get("mode") or "rw")
                    ctx["readOnly"] = True
                self.finish(json.dumps(ctx))
            except Exception as err:
                self.set_status(502)
                self.finish(json.dumps({"ok": False, "error": str(err)}))
            return
        if action == "read":
            try:
                lines = max(1, min(int(self.get_query_argument("lines", "60")), 2000))
            except ValueError:
                lines = 60
            try:
                max_chars = max(1024, min(int(self.get_query_argument("maxChars", "65536")), 524288))
            except ValueError:
                max_chars = 65536
            try:
                raw = await _read_shared_terminal_plain(
                    self.settings, str(share["terminal"]), max_chars=max_chars
                )
                tail, content, total = _clean_plain_lines(raw, max_lines=lines)
                self.finish(
                    json.dumps(
                        {
                            "ok": True,
                            "lines": tail,
                            "content": content,
                            "totalLines": total,
                            "digest": _text_digest(content),
                        }
                    )
                )
            except Exception as err:
                self.set_status(502)
                self.finish(json.dumps({"ok": False, "error": str(err)}))
            return

        self.set_status(405)
        self.finish(json.dumps({"ok": False, "error": f"Use POST for '{action}'"}))

    async def post(self, token: str, action: str) -> None:
        self._set_json_headers()
        share = self._resolve_share(token)
        if share is None:
            return
        try:
            body = json.loads(self.request.body.decode("utf-8")) if self.request.body else {}
            if not isinstance(body, dict):
                body = {}
        except Exception:
            self.set_status(400)
            self.finish(json.dumps({"ok": False, "error": "Invalid JSON body"}))
            return

        if action == "input":
            if str(share.get("mode") or "").lower() != "rw":
                self.set_status(403)
                self.finish(
                    json.dumps({"ok": False, "error": "Share link is view-only (ro); input denied"})
                )
                return
            text = str(body.get("text") or "")
            enter = bool(body.get("enter", False))
            raw_keys = body.get("keys")
            keys = [str(k) for k in raw_keys] if isinstance(raw_keys, list) else []
            if not text and not enter and not keys:
                self.set_status(400)
                self.finish(json.dumps({"ok": False, "error": "Provide 'text', 'enter', or 'keys'"}))
                return
            try:
                delay_ms = int(body.get("delayMs", 40))
            except (TypeError, ValueError):
                delay_ms = 40
            target_mode = str(body.get("targetMode") or "auto").strip().lower()
            if target_mode not in ("auto", "shell", "agent"):
                self.set_status(400)
                self.finish(
                    json.dumps(
                        {"ok": False, "error": "targetMode must be 'auto', 'shell', or 'agent'"}
                    )
                )
                return
            if target_mode != "auto":
                telem = await _collect_single_terminal_telemetry(
                    self.settings, str(share["terminal"])
                )
                ak = telem.get("agentKind")
                if target_mode == "shell" and ak:
                    self.set_status(409)
                    self.finish(
                        json.dumps(
                            {
                                "ok": False,
                                "guardBlocked": True,
                                "detectedAgentKind": ak,
                                "error": (
                                    f"Foreground Guard blocked shell write: shared terminal is running "
                                    f"interactive agent '{ak}'. Pass targetMode='agent' to message the agent."
                                ),
                            }
                        )
                    )
                    return
                if target_mode == "agent" and not ak:
                    self.set_status(409)
                    self.finish(
                        json.dumps(
                            {
                                "ok": False,
                                "guardBlocked": True,
                                "error": "Foreground Guard blocked agent write: no interactive agent detected.",
                            }
                        )
                    )
                    return
            try:
                res = await _dispatch_agent_input(
                    self.settings,
                    str(share["terminal"]),
                    text=text,
                    enter=enter,
                    keys=keys,
                    delay_ms=delay_ms,
                )
                self.finish(json.dumps(res))
            except ValueError as err:
                self.set_status(400)
                self.finish(json.dumps({"ok": False, "error": str(err)}))
            except FileNotFoundError as err:
                self.set_status(404)
                self.finish(json.dumps({"ok": False, "error": str(err)}))
            except Exception as err:
                self.set_status(502)
                self.finish(json.dumps({"ok": False, "error": str(err)}))
            return

        if action == "wait":
            until = str(body.get("until") or "idle").strip().lower()
            if until not in ("idle", "pattern", "contains", "change"):
                self.set_status(400)
                self.finish(
                    json.dumps(
                        {
                            "ok": False,
                            "error": "'until' must be 'idle', 'pattern', 'contains', or 'change'",
                        }
                    )
                )
                return
            pattern_str = str(body.get("pattern") or "")
            pattern_re: re.Pattern[str] | None = None
            if until == "pattern":
                try:
                    pattern_re = _compile_safe_wait_pattern(pattern_str)
                except (ValueError, re.error) as err:
                    self.set_status(400)
                    self.finish(json.dumps({"ok": False, "error": str(err)}))
                    return
            elif until == "contains":
                if not pattern_str or len(pattern_str) > 256:
                    self.set_status(400)
                    self.finish(
                        json.dumps({"ok": False, "error": "Valid 'pattern' (1..256 chars) is required"})
                    )
                    return
            try:
                idle_sec = max(0.3, min(float(body.get("idleSeconds", 2.0)), 60.0))
                timeout_sec = max(0.5, min(float(body.get("timeout", 30.0)), 180.0))
                lines = max(1, min(int(body.get("lines", 60)), 500))
            except (TypeError, ValueError):
                idle_sec, timeout_sec, lines = 2.0, 30.0, 60
            since_digest = str(body.get("sinceDigest") or "").strip()
            require_change = bool(body.get("requireChange", False))

            reg = get_terminal_share_registry(self.settings)
            share_id = str(share["id"])
            if not reg.acquire_waiter(share_id):
                self.set_status(429)
                self.finish(
                    json.dumps({"ok": False, "error": "Too many concurrent wait requests on this share"})
                )
                return

            term_name = str(share["terminal"])
            started = time.monotonic()
            deadline = started + timeout_sec
            last_change_at = started
            saw_change = False
            try:
                initial_raw = await _read_shared_terminal_plain(self.settings, term_name)
                _, initial_content, _ = _clean_plain_lines(initial_raw, max_lines=lines)
                baseline_digest = since_digest or _text_digest(initial_content)
                last_digest = _text_digest(initial_content)
                if since_digest and last_digest != since_digest:
                    saw_change = True

                matched = False
                reason = "timeout"
                while time.monotonic() < deadline and not self._client_closed:
                    if reg.find_by_token(token) is None:
                        self.set_status(410)
                        self.finish(
                            json.dumps({"ok": False, "error": "Share link revoked while waiting"})
                        )
                        return
                    if not _validate_share_terminal(self.settings, share):
                        self.set_status(404)
                        self.finish(
                            json.dumps({"ok": False, "error": "Shared terminal closed while waiting"})
                        )
                        return
                    raw = await _read_shared_terminal_plain(self.settings, term_name)
                    tail, content, _ = _clean_plain_lines(raw, max_lines=lines)
                    cur_digest = _text_digest(content)
                    now = time.monotonic()
                    if cur_digest != last_digest:
                        last_digest = cur_digest
                        last_change_at = now
                        saw_change = True
                    if cur_digest != baseline_digest:
                        saw_change = True

                    if until == "change" and saw_change:
                        matched, reason = True, "change"
                        break
                    if until == "contains" and pattern_str in content:
                        matched, reason = True, "contains"
                        break
                    if until == "pattern" and pattern_re is not None:
                        if any(pattern_re.search(ln[:2048]) for ln in tail):
                            matched, reason = True, "pattern"
                            break
                    if until == "idle":
                        if (not require_change or saw_change) and (now - last_change_at) >= idle_sec:
                            matched, reason = True, "idle"
                            break
                    await asyncio.sleep(0.25)

                if self._client_closed:
                    return
                payload = await _build_stap_status_payload(self, share, token, lines=lines)
                payload.update(
                    {
                        "ok": True,
                        "matched": matched,
                        "reason": reason,
                        "elapsedMs": int((time.monotonic() - started) * 1000),
                    }
                )
                self.finish(json.dumps(payload))
            except FileNotFoundError as err:
                if not self._client_closed:
                    self.set_status(404)
                    self.finish(json.dumps({"ok": False, "error": str(err)}))
            except Exception as err:
                if not self._client_closed:
                    self.set_status(502)
                    self.finish(json.dumps({"ok": False, "error": str(err)}))
            finally:
                reg.release_waiter(share_id)
            return

        self.set_status(405)
        self.finish(json.dumps({"ok": False, "error": f"Use GET for '{action}'"}))


class SharedTerminalAgentWebSocketHandler(WebSocketHandler):
    """Full-duplex JSON Agent-to-Agent WebSocket (`/lab/share/agent-ws/<token>`)."""

    def initialize(self) -> None:
        self._share_id: str = ""
        self._share_token: str = ""
        self._share: dict[str, Any] = {}
        self._term_name: str = ""
        self._read_only: bool = True
        self._expires_at: float = 0.0
        self._closed: bool = False
        self._upstream: WebSocketClientConnection | None = None
        self._remote_json_mode: bool = False
        self._pump_task: asyncio.Task[None] | None = None
        self._ping_task: asyncio.Task[None] | None = None
        self._tunnel_channel: Any = None
        self._tunnel_sid: str | None = None
        self._tunnel_out_queue: asyncio.Queue[bytes | None] | None = None
        self._tunnel_writer_task: asyncio.Task[None] | None = None
        self._cmd_tasks: set[asyncio.Task[None]] = set()
        self._cmd_sem: asyncio.Semaphore = asyncio.Semaphore(4)
        self._input_lock: asyncio.Lock = asyncio.Lock()
        self._utf8_decoder = codecs.getincrementaldecoder("utf-8")(errors="replace")
        self._last_pong: float = time.monotonic()

    def on_pong(self, data: bytes) -> None:
        self._last_pong = time.monotonic()

    def get_compression_options(self) -> dict[str, Any] | None:
        return None

    def check_origin(self, origin: str) -> bool:
        # Allow non-browser CLI/Agent clients (no Origin header); enforce same-origin for browsers.
        if not origin:
            return True
        parsed_origin = urllib.parse.urlparse(origin)
        origin_host = (parsed_origin.netloc or "").lower()
        req_host = (self.request.headers.get("Host") or "").lower()
        return bool(origin_host) and origin_host == req_host

    async def get(self, token: str, *args: Any, **kwargs: Any) -> None:
        reg = get_terminal_share_registry(self.settings)
        share = reg.find_by_token(token)
        if share is None:
            raise web.HTTPError(403, "Invalid or revoked share link")
        term_name = str(share["terminal"])
        if not _validate_share_terminal(self.settings, share):
            raise web.HTTPError(404, "Shared terminal is not running")
        self._share = share
        self._share_id = str(share["id"])
        self._share_token = token
        self._term_name = term_name
        # Fail closed: anything other than explicit "rw" is view-only.
        self._read_only = str(share.get("mode") or "").lower() != "rw"
        self._expires_at = float(share.get("expiresAt") or 0)
        resp = super().get(token, *args, **kwargs)
        if resp is not None:
            await resp

    async def open(self, token: str, *args: Any, **kwargs: Any) -> None:  # type: ignore[override]
        _set_ws_nodelay(self)
        self._last_pong = time.monotonic()
        reg = get_terminal_share_registry(self.settings)
        ok, err_reason = reg.register_socket_if_active(self._share_id, self._share_token, self)
        if not ok:
            self._closed = True
            self.close(code=WS_CLOSE_SHARE_REVOKED, reason=err_reason[:120])
            return

        try:
            snap = await _build_stap_status_payload(self, self._share, token, lines=60)
            if self._closed:
                return
            snap["type"] = "snapshot"
            await self.write_message(json.dumps(snap), binary=False)
        except Exception:
            if self._closed:
                return

        if self._closed:
            return

        # Attach live PTY stream and forward clean ANSI-stripped text chunks as JSON events.
        term_name = self._term_name
        remote_parsed = parse_remote_terminal_name(term_name)
        if remote_parsed is not None:
            node_id, remote_name = remote_parsed
            ws_ch = get_node_ws_manager(self.settings).get_channel(node_id)
            if ws_ch is not None and ws_ch.transport == "ws-tunnel":
                self._tunnel_channel = ws_ch
                out_q: asyncio.Queue[bytes | None] = asyncio.Queue(maxsize=256)
                self._tunnel_out_queue = out_q

                def _on_tunnel_frame(pkt: bytes | None) -> None:
                    if self._closed or self.ws_connection is None:
                        return
                    try:
                        out_q.put_nowait(pkt)
                    except asyncio.QueueFull:
                        self._cleanup()
                        try:
                            self.close(code=1011, reason="Slow consumer")
                        except Exception:
                            pass

                async def _writer() -> None:
                    clean_exit = False
                    try:
                        while not self._closed:
                            pkt = await out_q.get()
                            if pkt is None or self._closed or self.ws_connection is None:
                                break
                            if pkt and pkt[0] == 3:
                                clean_exit = True
                            await self._emit_pty_packet(pkt)
                            if clean_exit:
                                break
                    except Exception:
                        pass
                    finally:
                        if not self._closed:
                            self._cleanup()
                            try:
                                self.close(code=1000 if clean_exit else 1011)
                            except Exception:
                                pass

                try:
                    self._tunnel_sid = ws_ch.open_pty_stream(remote_name, _on_tunnel_frame)
                except Exception:
                    self._cleanup()
                    self.close(code=1011, reason="Reverse tunnel closed")
                    return
                self._tunnel_writer_task = asyncio.create_task(_writer())
                self._ping_task = asyncio.create_task(self._keepalive_and_expiry())
                return

            node_reg = get_remote_node_registry(self.settings)
            node = node_reg.get_node(node_id)
            if node is not None:
                try:
                    self._upstream = await websocket_connect(
                        node_reg.build_ws_request(node, remote_name, use_rust_pty=True),
                        max_message_size=_WS_MAX_MESSAGE_BYTES,
                        ping_interval=30,
                        ping_timeout=25,
                    )
                    self._remote_json_mode = False
                except Exception:
                    try:
                        self._upstream = await websocket_connect(
                            node_reg.build_ws_request(node, remote_name, use_rust_pty=False),
                            max_message_size=_WS_MAX_MESSAGE_BYTES,
                            ping_interval=30,
                            ping_timeout=25,
                        )
                        self._remote_json_mode = True
                    except Exception:
                        self._upstream = None
        else:
            daemon = self.settings.get("rust_pty_daemon")
            if daemon is not None and daemon.is_running:
                try:
                    self._upstream = await websocket_connect(
                        daemon.ws_request(term_name),
                        max_message_size=_WS_MAX_MESSAGE_BYTES,
                        ping_interval=30,
                        ping_timeout=25,
                    )
                except Exception:
                    self._upstream = None

        if self._closed:
            if self._upstream is not None:
                try:
                    self._upstream.close()
                except Exception:
                    pass
                self._upstream = None
            return

        if self._upstream is not None:
            _set_ws_nodelay(self._upstream)
            self._pump_task = asyncio.create_task(self._pump_upstream())
        self._ping_task = asyncio.create_task(self._keepalive_and_expiry())

    async def _emit_pty_packet(self, pkt: bytes) -> None:
        if not pkt or self._closed or self.ws_connection is None:
            return
        op = pkt[0]
        if op == 0 and len(pkt) > 1:
            raw = self._utf8_decoder.decode(pkt[1:], final=False)
            plain = _ANSI_ESCAPE_RE.sub("", raw).replace("\r\n", "\n")
            plain = re.sub(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]", "", plain)
            if plain:
                await self.write_message(
                    json.dumps({"type": "output", "text": plain}), binary=False
                )
        elif op == 3:
            tail = self._utf8_decoder.decode(b"", final=True)
            if tail:
                await self.write_message(
                    json.dumps({"type": "output", "text": tail}), binary=False
                )
            await self.write_message(json.dumps({"type": "exit"}), binary=False)
            self._cleanup()
            self.close(code=1000, reason="Terminal exited")

    async def _pump_upstream(self) -> None:
        upstream = self._upstream
        if upstream is None:
            return
        clean_exit = False
        try:
            while not self._closed:
                msg = await upstream.read_message()
                if msg is None or self._closed or self.ws_connection is None:
                    break
                if self._remote_json_mode and isinstance(msg, str):
                    try:
                        parsed = json.loads(msg)
                        if isinstance(parsed, list) and len(parsed) >= 2 and parsed[0] == "stdout":
                            plain = _ANSI_ESCAPE_RE.sub("", str(parsed[1])).replace("\r\n", "\n")
                            plain = re.sub(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]", "", plain)
                            if plain:
                                await self.write_message(
                                    json.dumps({"type": "output", "text": plain}), binary=False
                                )
                        elif isinstance(parsed, list) and parsed and parsed[0] == "disconnect":
                            clean_exit = True
                            await self.write_message(json.dumps({"type": "exit"}), binary=False)
                            break
                    except Exception:
                        pass
                elif isinstance(msg, bytes):
                    if msg and msg[0] == 3:
                        clean_exit = True
                    await self._emit_pty_packet(msg)
                    if clean_exit:
                        break
        except Exception:
            pass
        finally:
            if not self._closed:
                self._cleanup()
                try:
                    self.close(code=1000 if clean_exit else 1011)
                except Exception:
                    pass

    def _is_expired(self) -> bool:
        return self._expires_at > 0 and time.time() >= self._expires_at

    async def _keepalive_and_expiry(self) -> None:
        try:
            while not self._closed:
                sleep_s = 15.0
                if self._expires_at > 0:
                    rem = self._expires_at - time.time()
                    if rem <= 0:
                        self.kick_revoked("Share link expired")
                        break
                    sleep_s = max(0.2, min(15.0, rem))
                await asyncio.sleep(sleep_s)
                if self._closed or self.ws_connection is None:
                    break
                if self._is_expired():
                    self.kick_revoked("Share link expired")
                    break
                if (time.monotonic() - self._last_pong) > _PONG_TIMEOUT_SECONDS:
                    self._cleanup()
                    try:
                        self.close(code=1001, reason="Ping timeout")
                    except Exception:
                        pass
                    break
                try:
                    self.ping(b"")
                except Exception:
                    break
        except asyncio.CancelledError:
            pass

    def kick_revoked(self, reason: str = "Share link revoked") -> None:
        if self._closed:
            return
        self._cleanup()
        try:
            self.close(code=WS_CLOSE_SHARE_REVOKED, reason=reason[:120])
        except Exception:
            pass

    def on_message(self, message: str | bytes) -> None:  # type: ignore[override]
        if self._closed:
            return
        if self._is_expired():
            self.kick_revoked("Share link expired")
            return
        if len(self._cmd_tasks) >= 16:
            return
        try:
            raw = message.decode("utf-8") if isinstance(message, bytes) else message
            msg = json.loads(raw)
        except Exception:
            return
        if isinstance(msg, dict):
            task = asyncio.create_task(self._handle_command(msg))
            self._cmd_tasks.add(task)
            task.add_done_callback(self._cmd_tasks.discard)

    async def _handle_command(self, msg: dict[str, Any]) -> None:
        async with self._cmd_sem:
            if self._closed or self.ws_connection is None:
                return
            if self._is_expired():
                self.kick_revoked("Share link expired")
                return
            mtype = str(msg.get("type") or "").strip().lower()
            req_id = msg.get("reqId")
            try:
                if mtype == "ping":
                    await self.write_message(
                        json.dumps({"type": "pong", "reqId": req_id}), binary=False
                    )
                    return
                if mtype == "status":
                    lines = max(1, min(int(msg.get("lines", 40)), 500))
                    payload = await _build_stap_status_payload(
                        self, self._share, self._share_token, lines=lines
                    )
                    if self._closed or self.ws_connection is None:
                        return
                    payload["type"] = "status"
                    if req_id is not None:
                        payload["reqId"] = req_id
                    await self.write_message(json.dumps(payload), binary=False)
                    return
                if mtype == "input":
                    if self._read_only:
                        await self.write_message(
                            json.dumps(
                                {
                                    "type": "error",
                                    "reqId": req_id,
                                    "error": "Share link is view-only (ro); input denied",
                                }
                            ),
                            binary=False,
                        )
                        return
                    raw_keys = msg.get("keys")
                    keys = [str(k) for k in raw_keys] if isinstance(raw_keys, list) else []
                    async with self._input_lock:
                        if self._closed:
                            return
                        res = await _dispatch_agent_input(
                            self.settings,
                            self._term_name,
                            text=str(msg.get("text") or ""),
                            enter=bool(msg.get("enter", False)),
                            keys=keys,
                            delay_ms=int(msg.get("delayMs", 40)),
                        )
                    if self._closed or self.ws_connection is None:
                        return
                    res["type"] = "ack"
                    if req_id is not None:
                        res["reqId"] = req_id
                    await self.write_message(json.dumps(res), binary=False)
                    return
                await self.write_message(
                    json.dumps(
                        {"type": "error", "reqId": req_id, "error": f"Unknown message type: {mtype}"}
                    ),
                    binary=False,
                )
            except asyncio.CancelledError:
                raise
            except Exception as err:
                if not self._closed and self.ws_connection is not None:
                    try:
                        await self.write_message(
                            json.dumps({"type": "error", "reqId": req_id, "error": str(err)}),
                            binary=False,
                        )
                    except Exception:
                        pass

    def _cleanup(self) -> None:
        self._closed = True
        if self._share_id:
            get_terminal_share_registry(self.settings).unregister_socket(self._share_id, self)
        for task in list(self._cmd_tasks):
            if not task.done():
                task.cancel()
        self._cmd_tasks.clear()
        if self._tunnel_channel is not None and self._tunnel_sid is not None:
            try:
                self._tunnel_channel.close_pty_stream(self._tunnel_sid)
            except Exception:
                pass
            self._tunnel_channel = None
            self._tunnel_sid = None
        if self._tunnel_writer_task is not None and not self._tunnel_writer_task.done():
            self._tunnel_writer_task.cancel()
            self._tunnel_writer_task = None
        self._tunnel_out_queue = None
        if self._upstream is not None:
            try:
                self._upstream.close()
            except Exception:
                pass
            self._upstream = None
        if self._pump_task is not None and not self._pump_task.done():
            self._pump_task.cancel()
            self._pump_task = None
        if self._ping_task is not None and not self._ping_task.done():
            self._ping_task.cancel()
            self._ping_task = None

    def on_close(self) -> None:
        self._cleanup()
