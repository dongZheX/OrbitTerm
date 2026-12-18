r"""Multi-Host HTTP/WebSocket Terminal Hub & Cross-Machine Execution for OrbitTerm.

Allows a single OrbitTerm workspace to aggregate terminals across multiple remote
machines reachable over HTTP/HTTPS/WebSocket (no SSH required) and lets local CLI
agents (`agy`, `claude`, `codex`) inspect and operate remote machines via `jlab`.

Remote terminals use `\w+`-compatible composite names `n__<node_id>__<remote_name>`
so they pass natively through `/api/terminals/(\w+)` and `/lab/api/pty-ws/<name>`.
"""

from __future__ import annotations

import asyncio
import ipaddress
import json
import logging
import os
import re
import signal
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any

from jupyter_server._tz import utcnow
from jupyter_server.auth.decorator import authorized
from jupyter_server.base.handlers import APIHandler
from tornado import httpclient, web
from tornado.websocket import websocket_connect

remote_nodes_path = r"/lab/api/nodes"
remote_node_item_path = r"/lab/api/nodes/(?P<node_id>[a-z0-9_]+)"
remote_node_test_path = r"/lab/api/nodes/test"
remote_node_discover_ray_path = r"/lab/api/nodes/discover-ray"
remote_node_terminals_path = r"/lab/api/nodes/(?P<node_id>[a-z0-9_]+)/terminals"
remote_exec_path = r"/lab/api/exec"
terminal_send_path = r"/lab/api/terminal-send/(?P<name>[^/]+)"

_NODE_ID_RE = re.compile(r"^[a-z0-9_]{1,24}$")
_NODES_LOCK = threading.RLock()
_MAX_EXEC_OUTPUT_BYTES = 512 * 1024
_REMOTE_CACHE_TTL = 4.0


def parse_remote_terminal_name(name: str) -> tuple[str, str] | None:
    """Split `n__<node_id>__<remote_name>` into `(node_id, remote_name)` or `None`."""
    if not name or not name.startswith("n__"):
        return None
    rest = name[3:]
    if "__" not in rest:
        return None
    node_id, remote_name = rest.split("__", 1)
    if not node_id or not remote_name or "__" in node_id or not _NODE_ID_RE.match(node_id):
        return None
    return node_id, remote_name


def make_remote_terminal_name(node_id: str, remote_name: str) -> str:
    r"""Build a `\w+`-safe composite terminal name for a remote node terminal."""
    return f"n__{node_id}__{remote_name}"


def sanitize_node_id(raw: str) -> str:
    cleaned = re.sub(r"[^a-z0-9_]+", "_", raw.strip().lower())
    # Collapse repeated underscores so `__` never collides with composite terminal delimiters.
    cleaned = re.sub(r"_+", "_", cleaned).strip("_")
    return cleaned[:24]


class _NoRedirectHandler(urllib.request.HTTPRedirectHandler):
    """Reject HTTP 3xx redirects so Authorization headers can never be exfiltrated."""

    def redirect_request(self, req: Any, fp: Any, code: int, msg: str, headers: Any, newurl: str) -> Any:
        raise urllib.error.HTTPError(
            req.full_url, code, f"Redirect blocked ({code} -> {newurl})", headers, fp
        )


def _is_direct_local_or_private(url: str) -> bool:
    """Bypass corporate HTTP_PROXY for loopback and RFC1918 private LAN targets."""
    host = (urllib.parse.urlparse(url).hostname or "").strip().lower()
    if not host or host in ("localhost", "ip6-localhost") or host.endswith(".local"):
        return True
    try:
        ip = ipaddress.ip_address(host)
        return ip.is_loopback or ip.is_private
    except ValueError:
        return False


class _SmartNoRedirectOpener:
    """No-redirect URL opener that automatically bypasses proxies for loopback/private IPs."""

    def __init__(self) -> None:
        self._direct = urllib.request.build_opener(
            urllib.request.ProxyHandler({}), _NoRedirectHandler()
        )
        self._proxied = urllib.request.build_opener(_NoRedirectHandler())

    def open(self, fullurl: Any, data: Any = None, timeout: float | None = None) -> Any:
        raw_url = fullurl.full_url if hasattr(fullurl, "full_url") else str(fullurl)
        opener = self._direct if _is_direct_local_or_private(raw_url) else self._proxied
        return opener.open(fullurl, data=data, timeout=timeout)


_NO_REDIRECT_OPENER = _SmartNoRedirectOpener()


def _nodes_file_path() -> Path:
    override = os.environ.get("ORBITTERM_NODES_FILE")
    if override:
        return Path(override).expanduser()
    cfg_dir = os.environ.get("JUPYTER_CONFIG_DIR")
    if cfg_dir:
        return Path(cfg_dir).expanduser() / "orbitterm_nodes.json"
    return Path.home() / ".jupyter" / "orbitterm_nodes.json"


def _validate_http_url(raw_url: str) -> str:
    url = raw_url.strip().rstrip("/")
    parsed = urllib.parse.urlparse(url)
    if parsed.scheme not in ("http", "https") or not parsed.netloc:
        raise ValueError("Node URL must start with http:// or https://")
    if parsed.username or parsed.password:
        raise ValueError("Node URL must not embed credentials")
    if parsed.query or parsed.fragment:
        raise ValueError("Node URL must not include query parameters or fragments")
    host = (parsed.hostname or "").strip().lower()
    if not host:
        raise ValueError("Node URL must include a valid hostname")
    try:
        ip = ipaddress.ip_address(host)
        if ip.is_link_local:
            raise ValueError("Link-local metadata addresses are not allowed")
    except ValueError as err:
        if "Link-local" in str(err):
            raise
    return url


def _sanitize_node_entry(raw: Any) -> dict[str, Any] | None:
    if not isinstance(raw, dict):
        return None
    nid = sanitize_node_id(str(raw.get("id") or raw.get("name") or ""))
    if not nid or "__" in nid or not _NODE_ID_RE.match(nid):
        return None
    try:
        url = _validate_http_url(str(raw.get("url") or ""))
    except ValueError:
        return None
    name = str(raw.get("name") or nid).strip()[:48] or nid
    token = str(raw.get("token") or "").strip()[:512]
    enabled = bool(raw.get("enabled", True))
    color = str(raw.get("color") or "blue").strip()[:24]
    return {
        "id": nid,
        "name": name,
        "url": url,
        "token": token,
        "enabled": enabled,
        "color": color,
    }


class RemoteNodeRegistry:
    """Thread-safe persisted registry & cached HTTP proxy for remote OrbitTerm nodes."""

    def __init__(self, logger: logging.Logger | None = None) -> None:
        self.log = logger or logging.getLogger(__name__)
        self._lock = threading.RLock()
        self._terminals_cache: dict[str, tuple[float, list[dict[str, Any]]]] = {}
        self._health_cache: dict[str, tuple[float, dict[str, Any]]] = {}
        self._flavor_cache: dict[str, str] = {}
        self._xsrf_cache: dict[str, str] = {}
        self._telemetry_cache: tuple[float, dict[str, dict[str, Any]]] = (0.0, {})
        self._nodes_cache_path: Path | None = None
        self._nodes_cache_mtime_ns: int = -1
        self._nodes_cache: list[dict[str, Any]] = []

    def list_nodes(self) -> list[dict[str, Any]]:
        path = _nodes_file_path()
        with _NODES_LOCK:
            try:
                if not path.is_file():
                    self._nodes_cache_path = path
                    self._nodes_cache_mtime_ns = -1
                    self._nodes_cache = []
                    return []
                mtime_ns = path.stat().st_mtime_ns
                if self._nodes_cache_path == path and self._nodes_cache_mtime_ns == mtime_ns:
                    return [dict(n) for n in self._nodes_cache]
                data = json.loads(path.read_text(encoding="utf-8"))
                raw_nodes = data.get("nodes") if isinstance(data, dict) else []
                out: list[dict[str, Any]] = []
                seen: set[str] = set()
                for item in raw_nodes or []:
                    entry = _sanitize_node_entry(item)
                    if entry and entry["id"] not in seen:
                        seen.add(entry["id"])
                        out.append(entry)
                self._nodes_cache_path = path
                self._nodes_cache_mtime_ns = mtime_ns
                self._nodes_cache = out
                return [dict(n) for n in out]
            except Exception:
                return []

    def _write_nodes(self, nodes: list[dict[str, Any]]) -> None:
        path = _nodes_file_path()
        with _NODES_LOCK:
            path.parent.mkdir(parents=True, exist_ok=True)
            tmp = path.with_suffix(".tmp")
            payload = json.dumps({"nodes": nodes}, indent=2)
            # Atomic 0o600 creation avoids any TOCTOU window exposing plaintext tokens.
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
                self._nodes_cache_path = path
                self._nodes_cache_mtime_ns = path.stat().st_mtime_ns
                self._nodes_cache = [dict(n) for n in nodes]
            except OSError:
                self._nodes_cache_mtime_ns = -1

    def add_cached_terminal(self, node_id: str, remote_name: str, last_activity: str) -> None:
        with self._lock:
            cached = self._terminals_cache.get(node_id)
            items = list(cached[1]) if cached else []
            if not any(str(t.get("name") or "") == remote_name for t in items):
                items.append({"name": remote_name, "last_activity": last_activity})
            self._terminals_cache[node_id] = (time.monotonic(), items)
            self._telemetry_cache = (0.0, {})

    def remove_cached_terminal(self, node_id: str, remote_name: str) -> None:
        with self._lock:
            cached = self._terminals_cache.get(node_id)
            if cached:
                items = [t for t in cached[1] if str(t.get("name") or "") != remote_name]
                self._terminals_cache[node_id] = (time.monotonic(), items)
            self._telemetry_cache = (0.0, {})

    def get_node_flavor(self, node_id: str) -> str:
        with self._lock:
            return self._flavor_cache.get(node_id, "unknown")

    def set_node_flavor(self, node_id: str, flavor: str) -> None:
        with self._lock:
            self._flavor_cache[node_id] = flavor

    def get_node(self, node_id: str) -> dict[str, Any] | None:
        for node in self.list_nodes():
            if node["id"] == node_id:
                return node
        return None

    def upsert_node(self, raw: dict[str, Any]) -> dict[str, Any]:
        entry = _sanitize_node_entry(raw)
        if entry is None:
            raise ValueError("Invalid node id or URL (must be http:// or https://)")
        with _NODES_LOCK:
            nodes = self.list_nodes()
            replaced = False
            for idx, existing in enumerate(nodes):
                if existing["id"] == entry["id"]:
                    nodes[idx] = entry
                    replaced = True
                    break
            if not replaced:
                nodes.append(entry)
            self._write_nodes(nodes)
        self.invalidate_cache(entry["id"])
        return entry

    def delete_node(self, node_id: str) -> bool:
        with _NODES_LOCK:
            nodes = self.list_nodes()
            next_nodes = [n for n in nodes if n["id"] != node_id]
            if len(next_nodes) == len(nodes):
                return False
            self._write_nodes(next_nodes)
        self.invalidate_cache(node_id)
        return True

    def invalidate_cache(self, node_id: str | None = None) -> None:
        with self._lock:
            self._telemetry_cache = (0.0, {})
            if node_id is None:
                self._terminals_cache.clear()
                self._health_cache.clear()
                self._flavor_cache.clear()
            else:
                self._terminals_cache.pop(node_id, None)
                self._health_cache.pop(node_id, None)
                self._flavor_cache.pop(node_id, None)

    def _extract_xsrf_from_headers(self, headers: Any) -> str:
        if headers is None:
            return ""
        cookies = headers.get_all("Set-Cookie") if hasattr(headers, "get_all") else []
        for raw_cookie in cookies or []:
            part = str(raw_cookie).split(";", 1)[0].strip()
            if part.startswith("_xsrf="):
                return part[len("_xsrf=") :].strip().strip('"')
        return ""

    def _get_xsrf_token(self, base: str, *, force_refresh: bool = False, timeout: float = 4.0) -> str:
        if not force_refresh:
            with self._lock:
                cached = self._xsrf_cache.get(base)
                if cached:
                    return cached
        for probe_path in ("/", "/login", "/tree"):
            req = urllib.request.Request(f"{base}{probe_path}", headers={"Accept": "text/html, */*"}, method="GET")
            xsrf = ""
            try:
                with _NO_REDIRECT_OPENER.open(req, timeout=timeout) as resp:
                    xsrf = self._extract_xsrf_from_headers(resp.headers)
            except urllib.error.HTTPError as err:
                xsrf = self._extract_xsrf_from_headers(err.headers)
            except Exception:
                continue
            if xsrf:
                with self._lock:
                    self._xsrf_cache[base] = xsrf
                return xsrf
        return ""

    def request_json(
        self,
        node: dict[str, Any],
        method: str,
        api_path: str,
        payload: dict[str, Any] | None = None,
        timeout: float = 5.0,
    ) -> Any:
        base = node["url"].rstrip("/")
        url = f"{base}{api_path}"
        token = str(node.get("token") or "").strip()
        is_mutating = method.upper() in ("POST", "PUT", "PATCH", "DELETE")
        body: bytes | None = None
        if payload is not None:
            body = json.dumps(payload).encode("utf-8")

        def _send(xsrf: str = "") -> Any:
            headers = {"Accept": "application/json"}
            if token:
                headers["Authorization"] = f"token {token}"
            elif xsrf:
                headers["Cookie"] = f"_xsrf={xsrf}"
                headers["X-XSRFToken"] = xsrf
            if body is not None:
                headers["Content-Type"] = "application/json"
            req = urllib.request.Request(url, data=body, headers=headers, method=method)
            with _NO_REDIRECT_OPENER.open(req, timeout=timeout) as resp:
                raw = resp.read().decode("utf-8", errors="replace")
                if not raw:
                    return {}
                return json.loads(raw)

        if not token and is_mutating:
            xsrf = self._get_xsrf_token(base, timeout=min(timeout, 4.0))
            try:
                return _send(xsrf)
            except urllib.error.HTTPError as err:
                if err.code == 403:
                    fresh = self._get_xsrf_token(base, force_refresh=True, timeout=min(timeout, 4.0))
                    if fresh and fresh != xsrf:
                        return _send(fresh)
                raise
        return _send()

    def build_ws_request(
        self, node: dict[str, Any], remote_name: str, use_rust_pty: bool = True
    ) -> httpclient.HTTPRequest:
        base = node["url"].rstrip("/")
        if base.startswith("https://"):
            ws_base = "wss://" + base[len("https://") :]
        else:
            ws_base = "ws://" + base[len("http://") :]
        encoded = urllib.parse.quote(remote_name, safe="")
        path = (
            f"/lab/api/pty-ws/{encoded}"
            if use_rust_pty
            else f"/terminals/websocket/{encoded}"
        )
        headers: dict[str, str] = {}
        token = node.get("token") or ""
        if token:
            headers["Authorization"] = f"token {token}"
        return httpclient.HTTPRequest(f"{ws_base}{path}", headers=headers, connect_timeout=5.0)

    def probe_node_sync(self, node: dict[str, Any]) -> dict[str, Any]:
        started = time.monotonic()
        try:
            terms = self.request_json(node, "GET", "/api/terminals", timeout=2.5)
            latency_ms = int((time.monotonic() - started) * 1000)
            term_list = terms if isinstance(terms, list) else []
            stats: dict[str, Any] | None = None
            flavor = "vanilla"
            try:
                st = self.request_json(node, "GET", "/lab/api/system-stats", timeout=2.0)
                if isinstance(st, dict) and (
                    "cpuPercent" in st or "memTotalGb" in st or "hostname" in st or "platform" in st
                ):
                    stats = st
                    flavor = "orbitterm"
            except Exception:
                stats = None
            result = {
                "online": True,
                "flavor": flavor,
                "latencyMs": latency_ms,
                "terminalCount": len(term_list),
                "stats": stats,
                "error": None,
            }
            with self._lock:
                self._terminals_cache[node["id"]] = (time.monotonic(), term_list)
                self._health_cache[node["id"]] = (time.monotonic(), result)
                self._flavor_cache[node["id"]] = flavor
            return result
        except urllib.error.HTTPError as err:
            result = {
                "online": False,
                "latencyMs": int((time.monotonic() - started) * 1000),
                "terminalCount": 0,
                "stats": None,
                "error": f"HTTP {err.code}: {err.reason}",
            }
            with self._lock:
                self._terminals_cache.pop(node["id"], None)
                self._health_cache[node["id"]] = (time.monotonic(), result)
            return result
        except Exception as exc:
            result = {
                "online": False,
                "latencyMs": int((time.monotonic() - started) * 1000),
                "terminalCount": 0,
                "stats": None,
                "error": str(exc),
            }
            with self._lock:
                self._terminals_cache.pop(node["id"], None)
                self._health_cache[node["id"]] = (time.monotonic(), result)
            return result

    def list_cached_remote_terminals(
        self, skip_node_ids: set[str] | None = None
    ) -> list[dict[str, Any]]:
        """Non-blocking snapshot of cached HTTP-only remote terminals (0 ms event-loop safe)."""
        skip = skip_node_ids or set()
        nodes = [n for n in self.list_nodes() if n.get("enabled", True) and n["id"] not in skip]
        if not nodes:
            return []
        models: list[dict[str, Any]] = []
        with self._lock:
            cache_copy = {nid: entry[1] for nid, entry in self._terminals_cache.items()}
        for node in nodes:
            nid = node["id"]
            for item in cache_copy.get(nid, []):
                rname = str(item.get("name") or "").strip()
                if not rname or parse_remote_terminal_name(rname) is not None:
                    continue
                models.append(
                    {
                        "name": make_remote_terminal_name(nid, rname),
                        "last_activity": item.get("last_activity") or utcnow().isoformat(),
                    }
                )
        return models

    def list_remote_terminals_sync(
        self, force: bool = False, skip_node_ids: set[str] | None = None
    ) -> list[dict[str, Any]]:
        """Return composite terminal models across enabled HTTP-only remote nodes."""
        skip = skip_node_ids or set()
        nodes = [n for n in self.list_nodes() if n.get("enabled", True) and n["id"] not in skip]
        if not nodes:
            return []
        now = time.monotonic()
        models: list[dict[str, Any]] = []
        for node in nodes:
            nid = node["id"]
            cached = self._terminals_cache.get(nid)
            term_list: list[dict[str, Any]]
            if not force and cached and (now - cached[0]) < _REMOTE_CACHE_TTL:
                term_list = cached[1]
            else:
                try:
                    raw = self.request_json(node, "GET", "/api/terminals", timeout=2.0)
                    term_list = raw if isinstance(raw, list) else []
                    with self._lock:
                        self._terminals_cache[nid] = (time.monotonic(), term_list)
                except Exception:
                    term_list = []
                    with self._lock:
                        self._terminals_cache.pop(nid, None)
            for item in term_list:
                rname = str(item.get("name") or "").strip()
                if not rname or parse_remote_terminal_name(rname) is not None:
                    # Never re-export another hub's composite remote terminals (prevents loops).
                    continue
                models.append(
                    {
                        "name": make_remote_terminal_name(nid, rname),
                        "last_activity": item.get("last_activity") or utcnow().isoformat(),
                    }
                )
        return models

    def collect_remote_telemetry_sync(
        self, skip_node_ids: set[str] | None = None
    ) -> dict[str, dict[str, Any]]:
        """Collect semantic Agent/Git/CWD telemetry from enabled HTTP-only remote nodes."""
        skip = skip_node_ids or set()
        nodes = [n for n in self.list_nodes() if n.get("enabled", True) and n["id"] not in skip]
        if not nodes:
            return {}
        now = time.monotonic()
        with self._lock:
            if (now - self._telemetry_cache[0]) < _REMOTE_CACHE_TTL:
                return {
                    k: v
                    for k, v in self._telemetry_cache[1].items()
                    if (v.get("nodeId") not in skip)
                }
        merged: dict[str, dict[str, Any]] = {}
        for node in nodes:
            nid = node["id"]
            if self.get_node_flavor(nid) != "vanilla":
                try:
                    data = self.request_json(
                        node, "GET", "/lab/api/terminal-status?includeRemote=0", timeout=2.5
                    )
                    terminals = data.get("terminals") if isinstance(data, dict) else None
                    if isinstance(terminals, dict):
                        self.set_node_flavor(nid, "orbitterm")
                        for rname, info in terminals.items():
                            if not isinstance(info, dict) or parse_remote_terminal_name(rname):
                                continue
                            cname = make_remote_terminal_name(nid, rname)
                            copied = dict(info)
                            copied["name"] = cname
                            copied["nodeId"] = nid
                            copied["nodeName"] = node["name"]
                            copied["remoteName"] = rname
                            copied["flavor"] = "orbitterm"
                            merged[cname] = copied
                        continue
                except urllib.error.HTTPError as err:
                    if err.code in (404, 405, 501):
                        self.set_node_flavor(nid, "vanilla")
                    else:
                        continue
                except Exception:
                    continue

            # Vanilla Jupyter fallback: synthesize clean telemetry from standard GET /api/terminals
            try:
                raw_terms = self.request_json(node, "GET", "/api/terminals", timeout=2.5)
                term_list = raw_terms if isinstance(raw_terms, list) else []
                with self._lock:
                    self._terminals_cache[nid] = (time.monotonic(), term_list)
                for item in term_list:
                    rname = str((item or {}).get("name") or "").strip()
                    if not rname or parse_remote_terminal_name(rname):
                        continue
                    cname = make_remote_terminal_name(nid, rname)
                    merged[cname] = {
                        "name": cname,
                        "nodeId": nid,
                        "nodeName": node["name"],
                        "remoteName": rname,
                        "flavor": "vanilla",
                        "lastActivity": (item or {}).get("last_activity") or utcnow().isoformat(),
                        "hasActiveChild": False,
                        "git": {"isRepo": False},
                    }
            except Exception:
                continue
        with self._lock:
            self._telemetry_cache = (time.monotonic(), merged)
        return merged


def get_remote_node_registry(settings: dict[str, Any]) -> RemoteNodeRegistry:
    reg = settings.get("remote_node_registry")
    if isinstance(reg, RemoteNodeRegistry):
        return reg
    reg = RemoteNodeRegistry()
    settings["remote_node_registry"] = reg
    return reg


def attach_remote_nodes(
    term_manager: Any,
    serverapp: Any,
    logger: logging.Logger,
) -> RemoteNodeRegistry:
    """Extend `term_manager` so remote node terminals behave like native terminals."""
    registry = RemoteNodeRegistry(logger=logger)
    serverapp.web_app.settings["remote_node_registry"] = registry
    if term_manager is None or getattr(term_manager, "_remote_nodes_attached", False):
        return registry

    orig_list = term_manager.list
    orig_get = term_manager.get
    orig_create = term_manager.create
    orig_terminate = term_manager.terminate

    def wrapped_list() -> list[dict[str, Any]]:
        from .node_ws_tunnel import get_node_ws_manager

        local_models = list(orig_list())
        seen_names = {str(m.get("name") or "") for m in local_models}
        combined = list(local_models)
        ws_mgr = get_node_ws_manager(serverapp.web_app.settings)
        ws_connected = ws_mgr.connected_node_ids()
        for m in ws_mgr.list_ws_terminals():
            nm = str(m.get("name") or "")
            if nm and nm not in seen_names:
                seen_names.add(nm)
                combined.append(m)
        # Strictly non-blocking in-memory cache so offline nodes NEVER stall the event loop.
        for m in registry.list_cached_remote_terminals(skip_node_ids=ws_connected):
            nm = str(m.get("name") or "")
            if nm and nm not in seen_names:
                seen_names.add(nm)
                combined.append(m)
        return combined

    def wrapped_get(name: str) -> dict[str, Any]:
        from .node_ws_tunnel import get_node_ws_manager

        parsed = parse_remote_terminal_name(name)
        if parsed is None:
            return orig_get(name)
        node_id, remote_name = parsed
        ws_mgr = get_node_ws_manager(serverapp.web_app.settings)
        ch = ws_mgr.get_channel(node_id)
        if ch is not None:
            for item in ch.terminals:
                if str(item.get("name") or "") == remote_name:
                    return {
                        "name": name,
                        "last_activity": item.get("last_activity") or utcnow().isoformat(),
                    }
            # Reverse-tunneled terminals may just have been created before next heartbeat.
            if ch.transport == "ws-tunnel":
                return {"name": name, "last_activity": utcnow().isoformat()}
        for item in registry.list_cached_remote_terminals():
            if str(item.get("name") or "") == name:
                return item
        node = registry.get_node(node_id)
        if node is None:
            raise web.HTTPError(404, f"Remote node not found: {node_id}")
        raise web.HTTPError(404, f"Remote terminal not found: {name}")

    def wrapped_create(**kwargs: Any) -> dict[str, Any]:
        target_node = kwargs.pop("node", None)
        req_name = kwargs.get("name")
        if not target_node and isinstance(req_name, str):
            parsed = parse_remote_terminal_name(req_name)
            if parsed is not None:
                target_node, kwargs["name"] = parsed
        if not target_node:
            return orig_create(**kwargs)
        node = registry.get_node(str(target_node))
        if node is None:
            raise web.HTTPError(404, f"Remote node not found: {target_node}")
        payload: dict[str, Any] = {}
        if kwargs.get("cwd"):
            payload["cwd"] = kwargs["cwd"]
        if kwargs.get("name"):
            payload["name"] = kwargs["name"]
        try:
            created = registry.request_json(
                node, "POST", "/api/terminals", payload=payload, timeout=5.0
            )
            rname = str(created.get("name") or "")
            if not rname:
                raise web.HTTPError(502, "Remote node returned empty terminal name")
            registry.invalidate_cache(node["id"])
            return {
                "name": make_remote_terminal_name(node["id"], rname),
                "last_activity": created.get("last_activity") or utcnow().isoformat(),
            }
        except web.HTTPError:
            raise
        except Exception as err:
            raise web.HTTPError(502, f"Failed to create remote terminal: {err}") from err

    async def wrapped_terminate(name: str, force: bool = False) -> None:
        from .node_ws_tunnel import get_node_ws_manager

        parsed = parse_remote_terminal_name(name)
        if parsed is None:
            await orig_terminate(name, force=force)
            return
        node_id, remote_name = parsed
        ws_mgr = get_node_ws_manager(serverapp.web_app.settings)
        ch = ws_mgr.get_channel(node_id)
        if ch is not None:
            try:
                await ch.rpc("delete_terminal", {"name": remote_name}, timeout=6.0)
            except Exception as err:
                logger.warning("WS remote terminate error for %s: %s", name, err)
            ch.terminals = [
                t for t in ch.terminals if str(t.get("name") or "") != remote_name
            ]
            registry.remove_cached_terminal(node_id, remote_name)
            return
        node = registry.get_node(node_id)
        if node is None:
            return
        try:
            await asyncio.to_thread(
                registry.request_json,
                node,
                "DELETE",
                f"/api/terminals/{urllib.parse.quote(remote_name, safe='')}",
                None,
                5.0,
            )
        except urllib.error.HTTPError as err:
            if err.code != 404:
                logger.warning("Remote terminate failed for %s: %s", name, err)
        except Exception as err:
            logger.warning("Remote terminate error for %s: %s", name, err)
        finally:
            registry.remove_cached_terminal(node_id, remote_name)

    term_manager.list = wrapped_list
    term_manager.get = wrapped_get
    term_manager.create = wrapped_create
    term_manager.terminate = wrapped_terminate
    term_manager._remote_nodes_attached = True
    return registry


async def _exec_local_command(
    command: str, cwd: str | None = None, timeout: float = 60.0
) -> dict[str, Any]:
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
    timed_out = False
    try:
        stdout_b, stderr_b = await asyncio.wait_for(proc.communicate(), timeout=timeout)
    except TimeoutError:
        timed_out = True
        try:
            os.killpg(proc.pid, signal.SIGKILL)
        except OSError:
            try:
                proc.kill()
            except OSError:
                pass
        stdout_b, stderr_b = await proc.communicate()

    duration_ms = int((time.monotonic() - started) * 1000)
    stdout = stdout_b[:_MAX_EXEC_OUTPUT_BYTES].decode("utf-8", errors="replace")
    stderr = stderr_b[:_MAX_EXEC_OUTPUT_BYTES].decode("utf-8", errors="replace")
    if len(stdout_b) > _MAX_EXEC_OUTPUT_BYTES:
        stdout += "\n...[truncated]..."
    if len(stderr_b) > _MAX_EXEC_OUTPUT_BYTES:
        stderr += "\n...[truncated]..."
    return {
        "ok": (not timed_out) and (proc.returncode == 0),
        "returncode": -1 if timed_out else int(proc.returncode or 0),
        "timedOut": timed_out,
        "stdout": stdout,
        "stderr": stderr,
        "durationMs": duration_ms,
    }


async def _send_input_to_local_terminal(
    settings: dict[str, Any], name: str, data: str
) -> bool:
    daemon = settings.get("rust_pty_daemon")
    term_manager = settings.get("terminal_manager")
    term = getattr(term_manager, "terminals", {}).get(name) if term_manager else None
    if term is None:
        return False

    if getattr(term, "is_rust_pty", False) and daemon is not None and daemon.is_running:
        ws = await websocket_connect(daemon.ws_request(name))
        try:
            stream = getattr(ws, "stream", None)
            if stream is not None and hasattr(stream, "set_nodelay"):
                stream.set_nodelay(True)
            frame = b"\x00" + data.encode("utf-8")
            await ws.write_message(frame, binary=True)
        finally:
            ws.close()
        return True

    ptyproc = getattr(term, "ptyproc", None)
    if ptyproc is not None and hasattr(ptyproc, "write"):
        ptyproc.write(data)
        return True
    return False


class RemoteNodesHandler(APIHandler):
    """List or register remote OrbitTerm HTTP/WS nodes."""

    auth_resource = "terminals"

    @web.authenticated
    @authorized
    async def get(self) -> None:
        from .node_ws_tunnel import get_node_ws_manager

        registry = get_remote_node_registry(self.settings)
        ws_mgr = get_node_ws_manager(self.settings)
        ws_mgr.ensure_forward_connections()
        nodes = registry.list_nodes()

        result: list[dict[str, Any]] = []
        seen_ids: set[str] = set()
        http_probe_nodes: list[dict[str, Any]] = []
        for node in nodes:
            seen_ids.add(node["id"])
            if not node.get("enabled", True):
                result.append(
                    {
                        "id": node["id"],
                        "name": node["name"],
                        "url": node["url"],
                        "enabled": False,
                        "color": node["color"],
                        "hasToken": bool(node.get("token")),
                        "online": False,
                        "transport": "offline",
                        "latencyMs": 0,
                        "terminalCount": 0,
                        "stats": None,
                        "error": "Disabled",
                    }
                )
                continue
            ch = ws_mgr.get_channel(node["id"])
            if ch is not None:
                result.append(
                    {
                        "id": node["id"],
                        "name": node["name"],
                        "url": node["url"],
                        "enabled": node["enabled"],
                        "color": node["color"],
                        "hasToken": bool(node.get("token")),
                        "online": True,
                        "transport": ch.transport,
                        "latencyMs": ch.latency_ms,
                        "terminalCount": len(ch.terminals),
                        "stats": ch.stats,
                        "error": None,
                    }
                )
            else:
                http_probe_nodes.append(node)

        if http_probe_nodes:
            sem = asyncio.Semaphore(8)

            async def _bounded_probe(n: dict[str, Any]) -> Any:
                async with sem:
                    return await asyncio.to_thread(registry.probe_node_sync, n)

            probed = await asyncio.gather(
                *(_bounded_probe(node) for node in http_probe_nodes),
                return_exceptions=True,
            )
            for node, status in zip(http_probe_nodes, probed):
                st = (
                    status
                    if isinstance(status, dict)
                    else {
                        "online": False,
                        "latencyMs": 0,
                        "terminalCount": 0,
                        "stats": None,
                        "error": str(status),
                    }
                )
                result.append(
                    {
                        "id": node["id"],
                        "name": node["name"],
                        "url": node["url"],
                        "enabled": node["enabled"],
                        "color": node["color"],
                        "hasToken": bool(node.get("token")),
                        "transport": "http" if st.get("online") else "offline",
                        **st,
                    }
                )

        # Include dynamically connected Reverse Outbound WebSocket Tunnel nodes
        for rev in ws_mgr.list_reverse_nodes():
            if rev["id"] not in seen_ids:
                result.append(rev)
        self.finish(json.dumps({"nodes": result}))

    @web.authenticated
    @authorized
    async def post(self) -> None:
        from .node_ws_tunnel import get_node_ws_manager

        registry = get_remote_node_registry(self.settings)
        body = self.get_json_body() or {}
        try:
            saved = registry.upsert_node(body)
        except ValueError as err:
            self.set_status(400)
            self.finish(json.dumps({"ok": False, "error": str(err)}))
            return
        ws_mgr = get_node_ws_manager(self.settings)
        ws_mgr.ensure_forward_connections()
        status = await asyncio.to_thread(registry.probe_node_sync, saved)
        ch = ws_mgr.get_channel(saved["id"])
        transport = (
            ch.transport
            if ch is not None
            else ("http" if status.get("online") else "offline")
        )
        self.finish(
            json.dumps(
                {
                    "ok": True,
                    "node": {
                        "id": saved["id"],
                        "name": saved["name"],
                        "url": saved["url"],
                        "enabled": saved["enabled"],
                        "color": saved["color"],
                        "hasToken": bool(saved.get("token")),
                        "transport": transport,
                        **status,
                    },
                }
            )
        )


class RemoteNodeItemHandler(APIHandler):
    """Delete a registered remote node or disconnect an active reverse WS tunnel."""

    auth_resource = "terminals"

    @web.authenticated
    @authorized
    async def delete(self, node_id: str) -> None:
        from .node_ws_tunnel import WS_CLOSE_DISCONNECTED_BY_HUB, get_node_ws_manager

        registry = get_remote_node_registry(self.settings)
        ws_mgr = get_node_ws_manager(self.settings)
        ch = ws_mgr.get_channel(node_id)
        if ch is not None and ch.transport == "ws-tunnel":
            ch.close(code=WS_CLOSE_DISCONNECTED_BY_HUB, reason="Disconnected by Hub")
            ws_mgr.unregister_channel(ch)
            self.finish(json.dumps({"ok": True, "id": node_id}))
            return
        removed = registry.delete_node(node_id)
        ws_mgr.ensure_forward_connections()
        if not removed:
            self.set_status(404)
            self.finish(json.dumps({"ok": False, "error": f"Node not found: {node_id}"}))
            return
        self.finish(json.dumps({"ok": True, "id": node_id}))


class RemoteNodeTestHandler(APIHandler):
    """Test connectivity and token auth for a candidate remote OrbitTerm URL."""

    auth_resource = "terminals"

    @web.authenticated
    @authorized
    async def post(self) -> None:
        registry = get_remote_node_registry(self.settings)
        body = self.get_json_body() or {}
        try:
            url = _validate_http_url(str(body.get("url") or ""))
        except ValueError as err:
            self.set_status(400)
            self.finish(json.dumps({"online": False, "error": str(err)}))
            return
        candidate = {
            "id": sanitize_node_id(str(body.get("id") or "probe")) or "probe",
            "name": str(body.get("name") or "probe"),
            "url": url,
            "token": str(body.get("token") or "").strip(),
            "enabled": True,
            "color": "blue",
        }
        status = await asyncio.to_thread(registry.probe_node_sync, candidate)
        self.finish(json.dumps(status))


class RemoteNodeTerminalsHandler(APIHandler):
    """Create a new terminal on a specific remote node."""

    auth_resource = "terminals"

    @web.authenticated
    @authorized
    async def post(self, node_id: str) -> None:
        from .node_ws_tunnel import get_node_ws_manager

        registry = get_remote_node_registry(self.settings)
        ws_mgr = get_node_ws_manager(self.settings)
        body = self.get_json_body() or {}
        payload: dict[str, Any] = {}
        if body.get("cwd"):
            payload["cwd"] = str(body["cwd"])
        if body.get("name"):
            payload["name"] = str(body["name"])

        ch = ws_mgr.get_channel(node_id)
        if ch is not None:
            try:
                rpc_res = await ch.rpc("create_terminal", payload, timeout=8.0)
                created = rpc_res.get("terminal") if isinstance(rpc_res, dict) else {}
                rname = str((created or {}).get("name") or "")
                if not rname:
                    raise RuntimeError("Remote WS node returned empty terminal name")
                last_act = (created or {}).get("last_activity") or utcnow().isoformat()
                if not any(str(t.get("name") or "") == rname for t in ch.terminals):
                    ch.terminals.append({"name": rname, "last_activity": last_act})
                composite = make_remote_terminal_name(node_id, rname)
                self.finish(
                    json.dumps(
                        {
                            "name": composite,
                            "nodeId": node_id,
                            "nodeName": ch.name,
                            "remoteName": rname,
                            "transport": ch.transport,
                            "last_activity": last_act,
                        }
                    )
                )
                return
            except Exception as err:
                # Never fall back to HTTP after dispatching create_terminal over an active WS channel.
                self.set_status(502)
                self.finish(json.dumps({"error": f"Remote WS error: {err}"}))
                return

        node = registry.get_node(node_id)
        if node is None:
            self.set_status(404)
            self.finish(json.dumps({"error": f"Node not found: {node_id}"}))
            return
        try:
            created = await asyncio.to_thread(
                registry.request_json,
                node,
                "POST",
                "/api/terminals",
                payload,
                6.0,
            )
        except Exception as err:
            self.set_status(502)
            self.finish(json.dumps({"error": f"Remote node error: {err}"}))
            return
        rname = str(created.get("name") or "")
        if not rname:
            self.set_status(502)
            self.finish(json.dumps({"error": "Remote node returned empty terminal name"}))
            return
        last_act = created.get("last_activity") or utcnow().isoformat()
        registry.add_cached_terminal(node_id, rname, last_act)
        composite = make_remote_terminal_name(node_id, rname)
        self.finish(
            json.dumps(
                {
                    "name": composite,
                    "nodeId": node_id,
                    "nodeName": node["name"],
                    "remoteName": rname,
                    "last_activity": last_act,
                }
            )
        )


class RemoteExecHandler(APIHandler):
    """Execute a shell command locally or on a registered remote OrbitTerm node over WS/HTTP."""

    auth_resource = "terminals"

    @web.authenticated
    @authorized
    async def post(self) -> None:
        body = self.get_json_body() or {}
        command = str(body.get("command") or "").strip()
        if not command:
            self.set_status(400)
            self.finish(json.dumps({"ok": False, "error": "command is required"}))
            return
        cwd = str(body.get("cwd") or "").strip() or None
        raw_timeout = body.get("timeout", 60.0)
        try:
            timeout = max(1.0, min(300.0, float(raw_timeout)))
        except (TypeError, ValueError):
            timeout = 60.0

        node_id = str(body.get("node") or "").strip()
        if not node_id or node_id == "local":
            res = await _exec_local_command(command, cwd=cwd, timeout=timeout)
            res["node"] = "local"
            self.finish(json.dumps(res))
            return

        from .node_ws_tunnel import get_node_ws_manager

        ws_mgr = get_node_ws_manager(self.settings)
        ch = ws_mgr.get_channel(node_id)
        if ch is not None:
            try:
                res = await ch.rpc(
                    "exec",
                    {"command": command, "cwd": cwd, "timeout": timeout},
                    timeout=timeout + 5.0,
                )
                if isinstance(res, dict):
                    res["node"] = node_id
                    res["nodeName"] = ch.name
                    res["transport"] = ch.transport
                self.finish(json.dumps(res))
                return
            except Exception as err:
                # Never re-run a non-idempotent command via HTTP after dispatching on an active WS.
                self.set_status(502)
                self.finish(json.dumps({"ok": False, "node": node_id, "error": str(err)}))
                return

        registry = get_remote_node_registry(self.settings)
        node = registry.get_node(node_id)
        if node is None:
            self.set_status(404)
            self.finish(json.dumps({"ok": False, "error": f"Remote node not found: {node_id}"}))
            return
        from .jupyter_control import _is_http_404_or_405, exec_on_vanilla_jupyter

        if registry.get_node_flavor(node_id) == "vanilla":
            try:
                res = await exec_on_vanilla_jupyter(
                    self.settings, node, command, cwd=cwd, timeout=timeout
                )
                res["nodeName"] = node["name"]
                self.finish(json.dumps(res))
            except Exception as err:
                self.set_status(502)
                self.finish(json.dumps({"ok": False, "node": node_id, "error": str(err)}))
            return
        try:
            res = await asyncio.to_thread(
                registry.request_json,
                node,
                "POST",
                "/lab/api/exec",
                {"command": command, "cwd": cwd, "timeout": timeout},
                timeout + 5.0,
            )
            if isinstance(res, dict):
                res["node"] = node_id
                res["nodeName"] = node["name"]
            self.finish(json.dumps(res))
        except Exception as err:
            if _is_http_404_or_405(err):
                registry.set_node_flavor(node_id, "vanilla")
                try:
                    res = await exec_on_vanilla_jupyter(
                        self.settings, node, command, cwd=cwd, timeout=timeout
                    )
                    res["nodeName"] = node["name"]
                    self.finish(json.dumps(res))
                    return
                except Exception as v_err:
                    self.set_status(502)
                    self.finish(json.dumps({"ok": False, "node": node_id, "error": str(v_err)}))
                    return
            self.set_status(502)
            self.finish(json.dumps({"ok": False, "node": node_id, "error": str(err)}))


class TerminalSendHandler(APIHandler):
    """Inject text/command directly into a live local or remote terminal session."""

    auth_resource = "terminals"

    @web.authenticated
    @authorized
    async def post(self, name: str) -> None:
        body = self.get_json_body() or {}
        text = str(body.get("text") or "")
        press_enter = bool(body.get("enter", True))
        target_mode = str(body.get("targetMode") or "auto").strip().lower()
        if target_mode not in ("auto", "shell", "agent"):
            self.set_status(400)
            self.finish(
                json.dumps(
                    {"ok": False, "error": "targetMode must be 'auto', 'shell', or 'agent'"}
                )
            )
            return
        if not text and not press_enter:
            self.set_status(400)
            self.finish(json.dumps({"ok": False, "error": "text is required"}))
            return

        from .terminal_mesh_handler import check_local_foreground_guard, get_orbit_bus

        resolved_name = get_orbit_bus(self.settings).resolve_target(name)
        parsed = parse_remote_terminal_name(resolved_name)
        if parsed is not None:
            from .node_ws_tunnel import get_node_ws_manager

            node_id, remote_name = parsed
            ch = get_node_ws_manager(self.settings).get_channel(node_id)
            if ch is not None:
                try:
                    res = await ch.rpc(
                        "terminal_send",
                        {
                            "name": remote_name,
                            "text": text,
                            "enter": press_enter,
                            "targetMode": target_mode,
                        },
                        timeout=6.0,
                    )
                    self.finish(json.dumps(res))
                    return
                except Exception as err:
                    msg = str(err)
                    if "Foreground Guard" in msg:
                        self.set_status(409)
                        self.finish(json.dumps({"ok": False, "guardBlocked": True, "error": msg}))
                    else:
                        self.set_status(502)
                        self.finish(json.dumps({"ok": False, "error": msg}))
                    return
            registry = get_remote_node_registry(self.settings)
            node = registry.get_node(node_id)
            if node is None:
                self.set_status(404)
                self.finish(json.dumps({"ok": False, "error": f"Remote node not found: {node_id}"}))
                return
            from .jupyter_control import _is_http_404_or_405, get_vanilla_terminal_pool

            payload_str = f"{text}\r" if (press_enter and not text.endswith(("\r", "\n"))) else text
            if registry.get_node_flavor(node_id) == "vanilla":
                try:
                    res = await get_vanilla_terminal_pool(self.settings).send_input(
                        node, remote_name, payload_str
                    )
                    res["terminal"] = resolved_name
                    self.finish(json.dumps(res))
                except Exception as err:
                    self.set_status(502)
                    self.finish(json.dumps({"ok": False, "error": str(err)}))
                return
            try:
                res = await asyncio.to_thread(
                    registry.request_json,
                    node,
                    "POST",
                    f"/lab/api/terminal-send/{urllib.parse.quote(remote_name, safe='')}",
                    {"text": text, "enter": press_enter, "targetMode": target_mode},
                    6.0,
                )
                self.finish(json.dumps(res))
            except Exception as err:
                if _is_http_404_or_405(err):
                    registry.set_node_flavor(node_id, "vanilla")
                    try:
                        res = await get_vanilla_terminal_pool(self.settings).send_input(
                            node, remote_name, payload_str
                        )
                        res["terminal"] = resolved_name
                        self.finish(json.dumps(res))
                        return
                    except Exception as v_err:
                        self.set_status(502)
                        self.finish(json.dumps({"ok": False, "error": str(v_err)}))
                        return
                msg = str(err)
                if "409" in msg or "Foreground Guard" in msg:
                    self.set_status(409)
                    self.finish(json.dumps({"ok": False, "guardBlocked": True, "error": msg}))
                else:
                    self.set_status(502)
                    self.finish(json.dumps({"ok": False, "error": msg}))
            return

        if target_mode != "auto":
            allowed, guard_err, detected_agent = await asyncio.to_thread(
                check_local_foreground_guard, self.settings, resolved_name, target_mode
            )
            if not allowed:
                self.set_status(409)
                self.finish(
                    json.dumps(
                        {
                            "ok": False,
                            "guardBlocked": True,
                            "detectedAgentKind": detected_agent,
                            "error": guard_err,
                        }
                    )
                )
                return

        payload = f"{text}\r" if (press_enter and not text.endswith(("\r", "\n"))) else text
        ok = await _send_input_to_local_terminal(self.settings, resolved_name, payload)
        if not ok:
            self.set_status(404)
            self.finish(json.dumps({"ok": False, "error": f"Terminal not found: {resolved_name}"}))
            return
        self.finish(json.dumps({"ok": True, "terminal": resolved_name}))


class DiscoverRayNodesHandler(APIHandler):
    """Discover alive worker/head node IPs from a Ray Dashboard HTTP API."""

    auth_resource = "terminals"

    @web.authenticated
    @authorized
    async def post(self) -> None:
        body = self.get_json_body() or {}
        dashboard_url = str(body.get("dashboardUrl") or "http://127.0.0.1:8265").strip().rstrip("/")
        default_port = int(body.get("defaultPort") or 8888)
        try:
            _validate_http_url(dashboard_url)
        except ValueError as err:
            self.set_status(400)
            self.finish(json.dumps({"ok": False, "error": str(err), "nodes": []}))
            return

        def _fetch_ray() -> dict[str, Any]:
            url = f"{dashboard_url}/nodes?view=summary"
            req = urllib.request.Request(url, headers={"Accept": "application/json"})
            with _NO_REDIRECT_OPENER.open(req, timeout=3.0) as resp:
                data = json.loads(resp.read().decode("utf-8", errors="replace"))
            summary = (data.get("data") or {}).get("summary") or []
            discovered: list[dict[str, Any]] = []
            seen_ips: set[str] = set()
            for item in summary:
                raylet = item.get("raylet") or {}
                if str(raylet.get("state") or "").upper() not in ("ALIVE", ""):
                    continue
                ip = str(item.get("ip") or raylet.get("nodeManagerAddress") or "").strip()
                if not ip or ip in seen_ips:
                    continue
                seen_ips.add(ip)
                hostname = str(item.get("hostname") or ip)
                nid = sanitize_node_id(hostname.split(".", 1)[0] or f"ray_{ip.replace('.', '_')}")
                gpus = item.get("gpus") or []
                discovered.append(
                    {
                        "id": nid or f"ray_{len(discovered) + 1}",
                        "name": hostname,
                        "ip": ip,
                        "suggestedUrl": f"http://{ip}:{default_port}",
                        "isHead": bool(raylet.get("isHeadNode")),
                        "gpuCount": len(gpus) if isinstance(gpus, list) else 0,
                    }
                )
            return {"ok": True, "nodes": discovered}

        try:
            res = await asyncio.to_thread(_fetch_ray)
            self.finish(json.dumps(res))
        except Exception as err:
            self.finish(json.dumps({"ok": False, "error": str(err), "nodes": []}))
