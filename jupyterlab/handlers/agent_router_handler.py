"""OrbitSwitch — Unified Agent Switch & Router Protocol (`orbitterm-router/1.0`).

Provides a single discovery and protocol-execution switch built into OrbitTerm Hub
so any AI Agent (via MCP, HTTP API, or `jlab router`) can discover every `ready`
Agent across:
  1. Local Hub terminals (`agent://local/<term>`)
  2. Connected Reverse-WS-Tunnel and HTTP worker nodes (`agent://<node>/<term>`)
  3. Federated peer OrbitTerm Hubs (`agent://peer:<peer_id>/<remote_tail>`)
  4. Federated STAP shared-terminal links (`agent://stap/<peer_id>`)

and operate on any route through one uniform protocol (`inspect`, `read`,
`exec_sibling`, `exec`, `ask`, `send`, `keys`, `approve`, `interrupt`, `claim`,
`release`) by explicit address/alias OR dynamic capability selector.
"""

from __future__ import annotations

import asyncio
import hashlib
import ipaddress
import json
import logging
import os
import re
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
from tornado import web

from .agent_workspace_handler import _collect_terminals_snapshot, _get_store
from .node_ws_tunnel import get_node_ws_manager
from .remote_nodes_handler import (
    _NO_REDIRECT_OPENER,
    _exec_local_command,
    _send_input_to_local_terminal,
    _validate_http_url,
    get_remote_node_registry,
    make_remote_terminal_name,
    parse_remote_terminal_name,
    sanitize_node_id,
)
from .terminal_mesh_handler import (
    _read_local_terminal_plain,
    check_local_foreground_guard,
    collect_local_terminal_context,
    get_orbit_bus,
)
from .terminal_share_handler import _NAMED_KEYS

router_agents_path = r"/lab/api/router/agents"
router_operate_path = r"/lab/api/router/operate"
router_register_path = r"/lab/api/router/register"
router_peers_path = r"/lab/api/router/peers"
router_peer_item_path = r"/lab/api/router/peers/(?P<peer_id>[a-z0-9_-]+)"

ROUTER_PROTOCOL = "orbitterm-router/1.0"
_PEER_ID_RE = re.compile(r"^[a-z0-9_-]{1,32}$")
_SHARE_TOKEN_RE = re.compile(r"^[A-Za-z0-9_-]{8,128}$")
_VALID_READY_OVERRIDES = frozenset({"auto", "ready", "busy", "waiting", "error"})
_PEERS_LOCK = threading.RLock()


class RouterError(Exception):
    """Structured error carrying an HTTP status code and optional detail payload."""

    def __init__(self, status: int, message: str, detail: dict[str, Any] | None = None) -> None:
        super().__init__(message)
        self.status = status
        self.message = message
        self.detail = detail or {}


def _peers_file_path() -> Path:
    override = os.environ.get("ORBITTERM_ROUTER_PEERS_FILE")
    if override:
        return Path(override).expanduser()
    cfg_dir = os.environ.get("JUPYTER_CONFIG_DIR")
    if cfg_dir:
        return Path(cfg_dir).expanduser() / "orbitterm_router_peers.json"
    return Path.home() / ".jupyter" / "orbitterm_router_peers.json"


def _normalize_tags(raw: Any) -> list[str]:
    if raw is None:
        return []
    if isinstance(raw, str):
        items = [p.strip().lower() for p in raw.split(",")]
    elif isinstance(raw, (list, tuple, set)):
        items = [str(p).strip().lower() for p in raw]
    else:
        return []
    seen: set[str] = set()
    out: list[str] = []
    for item in items:
        clean = re.sub(r"[^a-z0-9_.:/-]+", "-", item).strip("-")[:32]
        if clean and clean not in seen:
            seen.add(clean)
            out.append(clean)
    return out[:24]


def _parse_stap_share_url(share_url: str) -> tuple[str, str, str]:
    """Validate a STAP share URL and return `(api_base, token, redacted_url)`."""
    raw = share_url.strip()
    parsed = urllib.parse.urlparse(raw)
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
        raise ValueError("Share URL must not contain '..' path segments")
    marker = "/lab/share/t/"
    idx = parsed.path.find(marker)
    if idx < 0:
        raise ValueError("Invalid OrbitTerm STAP share URL (expected /lab/share/t/<token>)")
    prefix = parsed.path[:idx].rstrip("/")
    token = parsed.path[idx + len(marker) :].split("/", 1)[0].strip()
    if not _SHARE_TOKEN_RE.match(token):
        raise ValueError("Invalid STAP share token format")
    api_base = f"{parsed.scheme}://{parsed.netloc}{prefix}/lab/share/api/{token}"
    redacted = f"{parsed.scheme}://{parsed.netloc}{prefix}/lab/share/t/[REDACTED]"
    return api_base, token, redacted


def _http_json_sync(
    url: str,
    method: str = "GET",
    *,
    token: str = "",
    payload: dict[str, Any] | None = None,
    timeout: float = 5.0,
) -> dict[str, Any]:
    headers = {"Accept": "application/json"}
    if token:
        headers["Authorization"] = f"token {token}"
    data: bytes | None = None
    if payload is not None:
        headers["Content-Type"] = "application/json"
        data = json.dumps(payload).encode("utf-8")
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    try:
        with _NO_REDIRECT_OPENER.open(req, timeout=timeout) as resp:
            raw = resp.read().decode("utf-8", errors="replace")
            if not raw:
                return {}
            parsed = json.loads(raw)
            return parsed if isinstance(parsed, dict) else {"result": parsed}
    except urllib.error.HTTPError as err:
        detail_raw = err.read().decode("utf-8", errors="replace")
        try:
            detail_obj = json.loads(detail_raw)
        except Exception:
            detail_obj = {"raw": detail_raw[:500]}
        msg = (
            str(detail_obj.get("error") or detail_obj.get("message") or f"HTTP {err.code}")
            if isinstance(detail_obj, dict)
            else f"HTTP {err.code}"
        )
        raise RouterError(
            err.code if 400 <= err.code < 600 else 502,
            msg,
            detail_obj if isinstance(detail_obj, dict) else {},
        ) from err


def _sanitize_peer_entry(raw: Any) -> dict[str, Any] | None:
    if not isinstance(raw, dict):
        return None
    kind = str(raw.get("kind") or "").strip().lower()
    if kind not in ("hub", "stap"):
        if raw.get("shareUrl"):
            kind = "stap"
        elif raw.get("url"):
            kind = "hub"
        else:
            return None
    raw_id = str(raw.get("id") or raw.get("name") or "").strip().lower()
    pid = re.sub(r"[^a-z0-9_-]+", "_", raw_id).strip("_-")[:32]
    if not pid or not _PEER_ID_RE.match(pid):
        return None
    name = str(raw.get("name") or pid).strip()[:48] or pid
    tags = _normalize_tags(raw.get("tags"))
    alias = str(raw.get("alias") or "").strip()[:64] or None
    if alias and not alias.startswith("@"):
        alias = "@" + alias
    description = str(raw.get("description") or "").strip()[:160]

    if kind == "hub":
        try:
            url = _validate_http_url(str(raw.get("url") or ""))
        except ValueError:
            return None
        token = str(raw.get("token") or "").strip()[:512]
        return {
            "id": pid,
            "kind": "hub",
            "name": name,
            "url": url,
            "token": token,
            "tags": tags,
            "alias": alias,
            "description": description,
        }

    try:
        api_base, _tok, redacted = _parse_stap_share_url(str(raw.get("shareUrl") or raw.get("url") or ""))
    except ValueError:
        return None
    return {
        "id": pid,
        "kind": "stap",
        "name": name,
        "shareUrl": str(raw.get("shareUrl") or raw.get("url") or "").strip(),
        "apiBase": api_base,
        "redactedUrl": redacted,
        "tags": tags,
        "alias": alias,
        "description": description,
    }


def _public_peer_view(peer: dict[str, Any]) -> dict[str, Any]:
    out = {
        "id": peer["id"],
        "kind": peer["kind"],
        "name": peer.get("name") or peer["id"],
        "tags": list(peer.get("tags") or []),
        "alias": peer.get("alias"),
        "description": peer.get("description") or "",
    }
    if peer["kind"] == "hub":
        out["url"] = peer["url"]
        out["hasToken"] = bool(peer.get("token"))
    else:
        out["shareUrl"] = peer.get("redactedUrl") or "[REDACTED]"
        out["hasToken"] = True
    return out


class AgentRouterStore:
    """In-memory switch state (registrations, leases, fairness) + persisted peer federation."""

    def __init__(self, logger: logging.Logger | None = None) -> None:
        self.log = logger or logging.getLogger(__name__)
        self._lock = threading.RLock()
        self._registrations: dict[str, dict[str, Any]] = {}
        self._leases: dict[str, dict[str, Any]] = {}
        self._last_dispatched: dict[str, float] = {}

    def register_metadata(
        self,
        address: str,
        *,
        alias: str | None = None,
        tags: list[str] | None = None,
        description: str | None = None,
        agent_kind: str | None = None,
        ready_state: str | None = None,
    ) -> dict[str, Any]:
        with self._lock:
            existing = dict(self._registrations.get(address) or {})
            existing["address"] = address
            if alias is not None:
                clean_alias = alias.strip()[:64]
                if clean_alias and not clean_alias.startswith("@"):
                    clean_alias = "@" + clean_alias
                existing["alias"] = clean_alias or None
            if tags is not None:
                existing["tags"] = _normalize_tags(tags)
            if description is not None:
                existing["description"] = description.strip()[:160]
            if agent_kind is not None:
                clean_kind = re.sub(r"[^a-z0-9_-]+", "", agent_kind.strip().lower())[:24]
                existing["agentKind"] = clean_kind or None
            if ready_state is not None:
                norm = ready_state.strip().lower()
                if norm not in _VALID_READY_OVERRIDES:
                    raise RouterError(
                        400,
                        f"Invalid readyState '{ready_state}'. Must be one of: {sorted(_VALID_READY_OVERRIDES)}",
                    )
                existing["readyState"] = norm
            existing["updatedAt"] = int(time.time() * 1000)
            self._registrations[address] = existing
            return dict(existing)

    def unregister_metadata(self, address: str) -> bool:
        with self._lock:
            return self._registrations.pop(address, None) is not None

    def get_metadata(self, address: str) -> dict[str, Any] | None:
        with self._lock:
            entry = self._registrations.get(address)
            return dict(entry) if entry is not None else None

    def list_registrations(self) -> list[dict[str, Any]]:
        with self._lock:
            return [dict(v) for v in self._registrations.values()]

    def _prune_expired_leases_locked(self, now: float) -> None:
        expired = [addr for addr, lease in self._leases.items() if lease["expiresMono"] <= now]
        for addr in expired:
            self._leases.pop(addr, None)

    def get_lease(self, address: str) -> dict[str, Any] | None:
        now = time.monotonic()
        with self._lock:
            self._prune_expired_leases_locked(now)
            lease = self._leases.get(address)
            if lease is None:
                return None
            return {
                "owner": lease["owner"],
                "acquiredAt": lease["acquiredAt"],
                "expiresAt": lease["expiresAt"],
                "remainingSeconds": max(0.0, round(lease["expiresMono"] - now, 1)),
            }

    def claim(self, address: str, owner: str, ttl_seconds: float = 120.0) -> dict[str, Any]:
        clean_owner = owner.strip()[:64]
        if not clean_owner:
            raise RouterError(400, "'owner' is required to claim an agent route")
        ttl = max(5.0, min(3600.0, float(ttl_seconds)))
        now_mono = time.monotonic()
        now_ms = int(time.time() * 1000)
        with self._lock:
            self._prune_expired_leases_locked(now_mono)
            existing = self._leases.get(address)
            if existing is not None and existing["owner"] != clean_owner:
                raise RouterError(
                    409,
                    f"Route '{address}' is currently leased by '{existing['owner']}'",
                    {
                        "lease": {
                            "owner": existing["owner"],
                            "acquiredAt": existing["acquiredAt"],
                            "expiresAt": existing["expiresAt"],
                            "remainingSeconds": max(0.0, round(existing["expiresMono"] - now_mono, 1)),
                        }
                    },
                )
            lease = {
                "owner": clean_owner,
                "acquiredAt": existing["acquiredAt"] if existing else now_ms,
                "expiresAt": now_ms + int(ttl * 1000),
                "expiresMono": now_mono + ttl,
            }
            self._leases[address] = lease
            return {
                "owner": lease["owner"],
                "acquiredAt": lease["acquiredAt"],
                "expiresAt": lease["expiresAt"],
                "remainingSeconds": round(ttl, 1),
            }

    def release(self, address: str, owner: str | None = None, *, force: bool = False) -> bool:
        now_mono = time.monotonic()
        with self._lock:
            self._prune_expired_leases_locked(now_mono)
            existing = self._leases.get(address)
            if existing is None:
                return False
            if not force and owner and existing["owner"] != owner.strip():
                raise RouterError(
                    409,
                    f"Route '{address}' is leased by '{existing['owner']}', not '{owner}'",
                    {"lease": {"owner": existing["owner"], "expiresAt": existing["expiresAt"]}},
                )
            self._leases.pop(address, None)
            return True

    def mark_dispatched(self, address: str) -> None:
        with self._lock:
            self._last_dispatched[address] = time.monotonic()

    def last_dispatched_at(self, address: str) -> float:
        with self._lock:
            return self._last_dispatched.get(address, 0.0)

    def list_peers(self) -> list[dict[str, Any]]:
        path = _peers_file_path()
        with _PEERS_LOCK:
            if not path.is_file():
                return []
            try:
                data = json.loads(path.read_text(encoding="utf-8"))
                raw_peers = data.get("peers") if isinstance(data, dict) else []
                out: list[dict[str, Any]] = []
                seen: set[str] = set()
                for item in raw_peers or []:
                    entry = _sanitize_peer_entry(item)
                    if entry and entry["id"] not in seen:
                        seen.add(entry["id"])
                        out.append(entry)
                return out
            except Exception:
                return []

    def _write_peers(self, peers: list[dict[str, Any]]) -> None:
        path = _peers_file_path()
        with _PEERS_LOCK:
            path.parent.mkdir(parents=True, exist_ok=True)
            tmp = path.with_suffix(".tmp")
            payload = json.dumps({"peers": peers}, indent=2)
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

    def upsert_peer(self, raw: dict[str, Any]) -> dict[str, Any]:
        entry = _sanitize_peer_entry(raw)
        if entry is None:
            raise RouterError(
                400,
                "Invalid peer entry: provide 'id' and either kind='hub' with 'url', or kind='stap' with 'shareUrl'",
            )
        with _PEERS_LOCK:
            peers = self.list_peers()
            replaced = False
            for idx, existing in enumerate(peers):
                if existing["id"] == entry["id"]:
                    peers[idx] = entry
                    replaced = True
                    break
            if not replaced:
                peers.append(entry)
            self._write_peers(peers)
        return entry

    def delete_peer(self, peer_id: str) -> bool:
        with _PEERS_LOCK:
            peers = self.list_peers()
            kept = [p for p in peers if p["id"] != peer_id]
            if len(kept) == len(peers):
                return False
            self._write_peers(kept)
            return True

    def get_peer(self, peer_id: str) -> dict[str, Any] | None:
        for peer in self.list_peers():
            if peer["id"] == peer_id:
                return peer
        return None


def get_agent_router(settings: dict[str, Any]) -> AgentRouterStore:
    store = settings.get("agent_router_store")
    if not isinstance(store, AgentRouterStore):
        store = AgentRouterStore()
        settings["agent_router_store"] = store
    return store


def _compute_local_or_node_readiness(
    *,
    is_agent: bool,
    has_active_child: bool,
    hook_state: str | None,
    ready_override: str | None,
    lease: dict[str, Any] | None,
    caller_owner: str | None,
) -> tuple[str, bool, bool]:
    """Return `(readiness, is_ready, leased_by_self)`."""
    leased_by_self = bool(lease and caller_owner and lease.get("owner") == caller_owner)
    if lease and not leased_by_self:
        return "leased", False, False

    if ready_override and ready_override != "auto":
        return ready_override, ready_override == "ready", leased_by_self

    if hook_state == "needs_attention":
        return "waiting", False, leased_by_self
    if hook_state == "error":
        return "error", False, leased_by_self
    if hook_state == "running":
        return "busy", False, leased_by_self

    if is_agent:
        # Interactive agents live as foreground processes; when hook is idle/done/unset they are ready.
        return "ready", True, leased_by_self

    if has_active_child:
        return "busy", False, leased_by_self
    return "ready", True, leased_by_self


def _build_local_or_node_operations(is_agent: bool) -> list[str]:
    ops = [
        "inspect",
        "read",
        "exec_sibling",
        "exec",
        "keys",
        "interrupt",
        "claim",
        "release",
    ]
    if is_agent:
        ops.extend(["ask", "approve"])
    else:
        ops.append("send")
    return ops


async def _probe_stap_peer_route(
    peer: dict[str, Any],
    router: AgentRouterStore,
    caller_owner: str | None,
) -> dict[str, Any]:
    address = f"agent://stap/{peer['id']}"
    reg = router.get_metadata(address) or {}
    lease = router.get_lease(address)
    tags = _normalize_tags(
        [*peer.get("tags", []), *reg.get("tags", []), "stap", "federated", peer["id"]]
    )
    alias = reg.get("alias") or peer.get("alias")
    description = reg.get("description") or peer.get("description") or ""
    try:
        st = await asyncio.to_thread(
            _http_json_sync,
            f"{peer['apiBase']}/status?lines=20",
            "GET",
            timeout=3.0,
        )
    except Exception as err:
        return {
            "address": address,
            "terminal": f"stap:{peer['id']}",
            "source": "stap",
            "peerId": peer["id"],
            "nodeId": f"stap:{peer['id']}",
            "nodeName": peer.get("name") or peer["id"],
            "alias": alias,
            "agentKind": reg.get("agentKind"),
            "isAgent": bool(reg.get("agentKind")),
            "readiness": "offline",
            "ready": False,
            "leasedBySelf": False,
            "cwd": None,
            "foregroundProcess": None,
            "git": {"isRepo": False},
            "gpu": None,
            "tags": tags,
            "description": description,
            "summary": f"Unreachable: {err}",
            "lease": lease,
            "operations": [],
        }

    mode = str(st.get("mode") or "ro")
    raw_state = str(st.get("state") or "idle")
    agent_kind = reg.get("agentKind") or st.get("agentKind")
    is_agent = bool(agent_kind)
    leased_by_self = bool(lease and caller_owner and lease.get("owner") == caller_owner)
    ready_override = reg.get("readyState")

    if mode != "rw":
        readiness, is_ready = "readonly", False
    elif lease and not leased_by_self:
        readiness, is_ready = "leased", False
    elif ready_override and ready_override != "auto":
        readiness, is_ready = ready_override, ready_override == "ready"
    elif raw_state == "waiting_input":
        readiness, is_ready = "waiting", False
    elif raw_state == "error":
        readiness, is_ready = "error", False
    elif raw_state == "running":
        readiness, is_ready = "busy", False
    else:
        readiness, is_ready = "ready", True

    if agent_kind and agent_kind not in tags:
        tags.append(str(agent_kind).lower())

    ops = ["inspect", "read", "claim", "release"]
    if mode == "rw":
        ops.extend(["ask", "send", "keys", "approve", "interrupt"])

    return {
        "address": address,
        "terminal": f"stap:{peer['id']}",
        "source": "stap",
        "peerId": peer["id"],
        "nodeId": f"stap:{peer['id']}",
        "nodeName": str(st.get("label") or peer.get("name") or peer["id"]),
        "alias": alias,
        "agentKind": agent_kind,
        "isAgent": is_agent,
        "mode": mode,
        "readiness": readiness,
        "ready": is_ready,
        "leasedBySelf": leased_by_self,
        "cwd": st.get("cwd"),
        "foregroundProcess": st.get("foregroundProcess"),
        "git": st.get("git") or {"isRepo": False},
        "gpu": None,
        "tags": tags,
        "description": description,
        "summary": str(st.get("label") or ""),
        "lease": lease,
        "operations": ops,
    }


async def _probe_hub_peer_routes(
    peer: dict[str, Any],
    router: AgentRouterStore,
    caller_owner: str | None,
) -> list[dict[str, Any]]:
    pid = peer["id"]
    base = peer["url"].rstrip("/")
    query = urllib.parse.urlencode(
        {"localOnly": "1", "includeShells": "1", **({"owner": caller_owner} if caller_owner else {})}
    )
    try:
        res = await asyncio.to_thread(
            _http_json_sync,
            f"{base}/lab/api/router/agents?{query}",
            "GET",
            token=str(peer.get("token") or ""),
            timeout=3.5,
        )
    except Exception:
        return []

    out: list[dict[str, Any]] = []
    for item in res.get("agents") or []:
        if not isinstance(item, dict):
            continue
        remote_addr = str(item.get("address") or "")
        tail = remote_addr[len("agent://") :] if remote_addr.startswith("agent://") else remote_addr
        address = f"agent://peer:{pid}/{tail}"
        reg = router.get_metadata(address) or {}
        lease = router.get_lease(address) or item.get("lease")
        leased_by_self = bool(lease and caller_owner and lease.get("owner") == caller_owner)
        readiness = str(item.get("readiness") or "ready")
        is_ready = bool(item.get("ready", False))
        if lease and not leased_by_self:
            readiness, is_ready = "leased", False
        tags = _normalize_tags(
            [*(item.get("tags") or []), *(peer.get("tags") or []), *(reg.get("tags") or []), "federated", f"peer:{pid}"]
        )
        out.append(
            {
                **item,
                "address": address,
                "remoteAddress": remote_addr,
                "source": "peer",
                "peerId": pid,
                "peerName": peer.get("name") or pid,
                "alias": reg.get("alias") or item.get("alias"),
                "description": reg.get("description") or item.get("description") or peer.get("description") or "",
                "tags": tags,
                "readiness": readiness,
                "ready": is_ready,
                "leasedBySelf": leased_by_self,
                "lease": lease,
            }
        )
    return out


async def discover_routes(
    settings: dict[str, Any],
    *,
    ready_only: bool = False,
    kind: str | None = None,
    tags: list[str] | None = None,
    node: str | None = None,
    is_agent: bool | None = None,
    include_shells: bool = True,
    local_only: bool = False,
    owner: str | None = None,
) -> list[dict[str, Any]]:
    """Collect the live unified Agent routing table across local, nodes, STAP, and peer Hubs."""
    router = get_agent_router(settings)
    bus = get_orbit_bus(settings)
    store = _get_store(settings)
    ws_mgr = get_node_ws_manager(settings)
    registry = get_remote_node_registry(settings)

    term_manager = settings.get("terminal_manager")
    terminals_dict: dict[str, Any] = getattr(term_manager, "terminals", {}) or {}
    local_pairs = [
        (n, t) for n, t in list(terminals_dict.items()) if not parse_remote_terminal_name(n)
    ]

    local_snap, rem_telem, local_stats = await asyncio.gather(
        asyncio.to_thread(_collect_terminals_snapshot, store, local_pairs, False),
        asyncio.to_thread(registry.collect_remote_telemetry_sync),
        asyncio.to_thread(store.get_system_stats),
    )
    ws_telem = ws_mgr.collect_ws_telemetry()

    node_stats_map: dict[str, dict[str, Any]] = {"local": local_stats if isinstance(local_stats, dict) else {}}
    node_name_map: dict[str, str] = {"local": "local"}
    for n in registry.list_nodes():
        nid = str(n["id"])
        node_name_map[nid] = str(n.get("name") or nid)
        ch = ws_mgr.get_channel(nid)
        if ch is not None and isinstance(ch.stats, dict):
            node_stats_map[nid] = ch.stats
    for rev in ws_mgr.list_reverse_nodes():
        nid = str(rev["id"])
        node_name_map[nid] = str(rev.get("name") or nid)
        if isinstance(rev.get("stats"), dict):
            node_stats_map[nid] = rev["stats"]

    merged: dict[str, dict[str, Any]] = {}
    for k, v in rem_telem.items():
        merged[k] = dict(v)
    for k, v in ws_telem.items():
        merged[k] = dict(v)
    for k, v in local_snap.items():
        merged[k] = dict(v)

    routes: list[dict[str, Any]] = []
    for tname, info in sorted(merged.items()):
        parsed = parse_remote_terminal_name(tname)
        if parsed is not None:
            nid, short_name = parsed
            source = "node"
            address = f"agent://{nid}/{short_name}"
        else:
            nid, short_name = "local", tname
            source = "local"
            address = f"agent://local/{tname}"

        role_meta = bus.get_role(tname) or {}
        reg = router.get_metadata(address) or router.get_metadata(tname) or {}
        lease = router.get_lease(address)
        hook = info.get("hook") if isinstance(info.get("hook"), dict) else {}
        hook_state = str(hook.get("state") or "").strip().lower() or None

        detected_kind = info.get("agentKind") if isinstance(info.get("agentKind"), str) else None
        agent_kind = reg.get("agentKind") or detected_kind
        is_agent_route = bool(agent_kind or role_meta.get("role") == "agent")
        has_active_child = bool(info.get("hasActiveChild", False))

        readiness, is_ready, leased_by_self = _compute_local_or_node_readiness(
            is_agent=is_agent_route,
            has_active_child=has_active_child,
            hook_state=hook_state,
            ready_override=reg.get("readyState"),
            lease=lease,
            caller_owner=owner,
        )

        host_stats = node_stats_map.get(nid) or {}
        gpu_info = host_stats.get("gpu") if isinstance(host_stats.get("gpu"), dict) else None

        inferred_tags: list[str] = [source, nid]
        if agent_kind:
            inferred_tags.append(str(agent_kind).lower())
        else:
            inferred_tags.append("shell")
        if gpu_info:
            inferred_tags.append("gpu")
            gpu_name = str(gpu_info.get("name") or "").lower()
            for token_tag in ("h100", "h200", "a100", "a800", "l40", "4090", "3090", "v100"):
                if token_tag in gpu_name:
                    inferred_tags.append(token_tag)
        if info.get("flavor") == "vanilla":
            inferred_tags.append("vanilla-jupyter")
        if role_meta.get("role"):
            inferred_tags.append(str(role_meta["role"]).lower())
        merged_tags = _normalize_tags([*inferred_tags, *(reg.get("tags") or [])])

        routes.append(
            {
                "address": address,
                "terminal": tname,
                "remoteName": short_name if parsed else None,
                "source": source,
                "nodeId": nid,
                "nodeName": str(info.get("nodeName") or node_name_map.get(nid) or nid),
                "alias": reg.get("alias") or role_meta.get("alias"),
                "role": role_meta.get("role") or ("agent" if is_agent_route else "shell"),
                "agentKind": agent_kind,
                "detectedAgentKind": detected_kind,
                "isAgent": is_agent_route,
                "readiness": readiness,
                "ready": is_ready,
                "leasedBySelf": leased_by_self,
                "cwd": info.get("cwd"),
                "foregroundProcess": info.get("foregroundProcess"),
                "hasActiveChild": has_active_child,
                "git": info.get("git") or {"isRepo": False},
                "gpu": gpu_info,
                "tags": merged_tags,
                "description": reg.get("description") or "",
                "summary": str(hook.get("summary") or ""),
                "parentTerminal": role_meta.get("parentTerminal"),
                "lease": lease,
                "operations": _build_local_or_node_operations(is_agent_route),
            }
        )

    if not local_only:
        peers = router.list_peers()
        if peers:
            stap_tasks = [
                _probe_stap_peer_route(p, router, owner) for p in peers if p["kind"] == "stap"
            ]
            hub_tasks = [
                _probe_hub_peer_routes(p, router, owner) for p in peers if p["kind"] == "hub"
            ]
            stap_results = await asyncio.gather(*stap_tasks) if stap_tasks else []
            hub_results = await asyncio.gather(*hub_tasks) if hub_tasks else []
            routes.extend(stap_results)
            for batch in hub_results:
                routes.extend(batch)

    required_tags = _normalize_tags(tags)
    kind_filter = (kind or "").strip().lower() or None
    node_filter = (node or "").strip().lower() or None

    filtered: list[dict[str, Any]] = []
    for route in routes:
        if ready_only and not route.get("ready"):
            continue
        if is_agent is True and not route.get("isAgent"):
            continue
        if is_agent is False and route.get("isAgent"):
            continue
        if not include_shells and is_agent is None and not route.get("isAgent"):
            continue
        if kind_filter:
            rk = str(route.get("agentKind") or "shell").lower()
            if rk != kind_filter:
                continue
        if node_filter:
            rn = str(route.get("nodeId") or "").lower()
            rsrc = str(route.get("source") or "").lower()
            if rn != node_filter and rsrc != node_filter:
                continue
        if required_tags:
            rtags = set(route.get("tags") or [])
            if not all(t in rtags for t in required_tags):
                continue
        filtered.append(route)

    source_rank = {"local": 0, "node": 1, "stap": 2, "peer": 3}
    readiness_rank = {"ready": 0, "waiting": 1, "busy": 2, "leased": 3, "readonly": 4, "error": 5, "offline": 6}
    filtered.sort(
        key=lambda r: (
            readiness_rank.get(str(r.get("readiness")), 9),
            0 if r.get("isAgent") else 1,
            source_rank.get(str(r.get("source")), 9),
            str(r.get("address") or ""),
        )
    )
    return filtered


def _match_route_by_target(routes: list[dict[str, Any]], target: str) -> dict[str, Any] | None:
    clean = target.strip()
    if not clean:
        return None
    alias_norm = clean if clean.startswith("@") else f"@{clean}"
    for r in routes:
        if r["address"] == clean or r.get("terminal") == clean:
            return r
    for r in routes:
        ra = r.get("alias")
        if ra and (ra == clean or ra == alias_norm):
            return r
    for r in routes:
        if r.get("source") == "stap" and clean in (r.get("peerId"), f"stap/{r.get('peerId')}", f"stap:{r.get('peerId')}"):
            return r
    return None


async def _read_output_local_or_node(
    settings: dict[str, Any],
    terminal: str,
    *,
    lines: int = 60,
    max_chars: int = 65536,
) -> tuple[str, list[str]]:
    parsed = parse_remote_terminal_name(terminal)
    if parsed is not None:
        node_id, remote_name = parsed
        ch = get_node_ws_manager(settings).get_channel(node_id)
        if ch is not None:
            res = await ch.rpc(
                "terminal_history",
                {"name": remote_name, "plain": True, "maxChars": max_chars},
                timeout=8.0,
            )
            raw = str((res or {}).get("content") or "")
        else:
            registry = get_remote_node_registry(settings)
            node = registry.get_node(node_id)
            if node is None:
                raise RouterError(404, f"Remote node not found: {node_id}")
            from .jupyter_control import _is_http_404_or_405, get_vanilla_terminal_pool

            if registry.get_node_flavor(node_id) == "vanilla":
                return await get_vanilla_terminal_pool(settings).read_plain(
                    node, remote_name, lines=lines, max_chars=max_chars
                )
            try:
                res = await asyncio.to_thread(
                    registry.request_json,
                    node,
                    "GET",
                    f"/lab/api/terminal-history/{urllib.parse.quote(remote_name, safe='')}?plain=1&maxChars={max_chars}",
                    None,
                    8.0,
                )
                raw = str((res or {}).get("content") or "")
            except Exception as err:
                if _is_http_404_or_405(err):
                    registry.set_node_flavor(node_id, "vanilla")
                    return await get_vanilla_terminal_pool(settings).read_plain(
                        node, remote_name, lines=lines, max_chars=max_chars
                    )
                raise
    else:
        raw = await asyncio.to_thread(_read_local_terminal_plain, settings, terminal, max_chars)
    tail = [ln.rstrip() for ln in raw.splitlines() if ln.strip()][-lines:]
    return raw, tail


async def _send_raw_local_or_node(
    settings: dict[str, Any],
    terminal: str,
    text: str,
    *,
    enter: bool,
    target_mode: str,
) -> dict[str, Any]:
    parsed = parse_remote_terminal_name(terminal)
    if parsed is not None:
        node_id, remote_name = parsed
        ch = get_node_ws_manager(settings).get_channel(node_id)
        if ch is not None:
            res = await ch.rpc(
                "terminal_send",
                {"name": remote_name, "text": text, "enter": enter, "targetMode": target_mode},
                timeout=6.0,
            )
            if isinstance(res, dict) and res.get("error"):
                raise RouterError(409, str(res["error"]), res)
            return res if isinstance(res, dict) else {"ok": True}
        registry = get_remote_node_registry(settings)
        node = registry.get_node(node_id)
        if node is None:
            raise RouterError(404, f"Remote node not found: {node_id}")
        from .jupyter_control import _is_http_404_or_405, get_vanilla_terminal_pool

        payload_str = f"{text}\r" if (enter and not text.endswith(("\r", "\n"))) else text
        if registry.get_node_flavor(node_id) == "vanilla":
            return await get_vanilla_terminal_pool(settings).send_input(node, remote_name, payload_str)
        try:
            res = await asyncio.to_thread(
                registry.request_json,
                node,
                "POST",
                f"/lab/api/terminal-send/{urllib.parse.quote(remote_name, safe='')}",
                {"text": text, "enter": enter, "targetMode": target_mode},
                6.0,
            )
            return res if isinstance(res, dict) else {"ok": True}
        except urllib.error.HTTPError as err:
            if _is_http_404_or_405(err):
                registry.set_node_flavor(node_id, "vanilla")
                return await get_vanilla_terminal_pool(settings).send_input(node, remote_name, payload_str)
            raw = err.read().decode("utf-8", errors="replace")
            raise RouterError(err.code, raw or f"HTTP {err.code}") from err

    allowed, guard_err, _ = await asyncio.to_thread(
        check_local_foreground_guard, settings, terminal, target_mode
    )
    if not allowed:
        raise RouterError(409, guard_err or "Foreground Guard rejected write")
    payload = f"{text}\r" if (enter and not text.endswith(("\r", "\n"))) else text
    ok = await _send_input_to_local_terminal(settings, terminal, payload)
    if not ok:
        raise RouterError(404, f"Terminal not found: {terminal}")
    return {"ok": True, "terminal": terminal, "targetMode": target_mode}


async def _send_keys_local_or_node(
    settings: dict[str, Any],
    terminal: str,
    keys: list[str],
    *,
    delay_ms: int = 40,
) -> dict[str, Any]:
    if not keys:
        raise RouterError(400, "'keys' must be a non-empty list of key names")
    seq: list[str] = []
    for k in keys[:32]:
        low = str(k).strip().lower()
        if low in _NAMED_KEYS:
            seq.append(_NAMED_KEYS[low])
        elif len(str(k)) == 1:
            seq.append(str(k))
        else:
            raise RouterError(400, f"Unknown key name: '{k}'")
    delay_s = max(0.0, min(1.0, delay_ms / 1000.0))
    for idx, ch_seq in enumerate(seq):
        await _send_raw_local_or_node(settings, terminal, ch_seq, enter=False, target_mode="auto")
        if idx + 1 < len(seq) and delay_s > 0:
            await asyncio.sleep(delay_s)
    return {"ok": True, "sentKeys": keys[:32]}


async def _wait_for_idle_local_or_node(
    settings: dict[str, Any],
    terminal: str,
    *,
    pre_digest: str,
    idle_seconds: float,
    timeout: float,
    lines: int = 60,
) -> dict[str, Any]:
    start = time.monotonic()
    deadline = start + max(1.0, min(120.0, timeout))
    idle_req = max(0.3, min(30.0, idle_seconds))
    last_digest = pre_digest
    changed = False
    last_change = start
    latest_tail: list[str] = []

    while time.monotonic() < deadline:
        await asyncio.sleep(0.25)
        raw, tail = await _read_output_local_or_node(settings, terminal, lines=lines, max_chars=32768)
        latest_tail = tail
        digest = hashlib.sha256(raw[-8192:].encode("utf-8", errors="replace")).hexdigest()[:16]
        now = time.monotonic()
        if digest != last_digest:
            last_digest = digest
            changed = True
            last_change = now
        elif changed and (now - last_change) >= idle_req:
            return {
                "settled": True,
                "changed": True,
                "waitedMs": int((now - start) * 1000),
                "lines": latest_tail,
                "reply": "\n".join(latest_tail),
            }
    return {
        "settled": False,
        "changed": changed,
        "waitedMs": int((time.monotonic() - start) * 1000),
        "lines": latest_tail,
        "reply": "\n".join(latest_tail),
    }


async def _inspect_local_or_node(
    settings: dict[str, Any],
    terminal: str,
    *,
    turns: int = 8,
    lines: int = 50,
) -> dict[str, Any]:
    bus = get_orbit_bus(settings)
    parsed = parse_remote_terminal_name(terminal)
    if parsed is not None:
        node_id, remote_name = parsed
        ch = get_node_ws_manager(settings).get_channel(node_id)
        if ch is not None:
            res = await ch.rpc(
                "terminal_context",
                {"name": remote_name, "turns": turns, "lines": lines},
                timeout=10.0,
            )
            if isinstance(res, dict):
                res["terminal"] = terminal
                res["remoteName"] = remote_name
                res["nodeId"] = node_id
                res["nodeName"] = ch.name
                role_meta = bus.get_role(terminal)
                if role_meta:
                    res["role"] = role_meta.get("role")
                    res["alias"] = role_meta.get("alias")
            return res if isinstance(res, dict) else {"ok": True, "result": res}
        registry = get_remote_node_registry(settings)
        node = registry.get_node(node_id)
        if node is None:
            raise RouterError(404, f"Remote node not found: {node_id}")
        from .jupyter_control import _is_http_404_or_405, get_vanilla_terminal_pool

        if registry.get_node_flavor(node_id) == "vanilla":
            _raw, tail = await get_vanilla_terminal_pool(settings).read_plain(
                node, remote_name, lines=lines
            )
            return {
                "ok": True,
                "readOnly": True,
                "flavor": "vanilla",
                "terminal": terminal,
                "remoteName": remote_name,
                "nodeId": node_id,
                "nodeName": node["name"],
                "screenTail": tail,
                "agentKind": None,
                "git": {"isRepo": False},
            }
        try:
            res = await asyncio.to_thread(
                registry.request_json,
                node,
                "GET",
                f"/lab/api/terminal-context/{urllib.parse.quote(remote_name, safe='')}?turns={turns}&lines={lines}",
                None,
                10.0,
            )
            return res if isinstance(res, dict) else {"ok": True, "result": res}
        except Exception as err:
            if _is_http_404_or_405(err):
                registry.set_node_flavor(node_id, "vanilla")
                _raw, tail = await get_vanilla_terminal_pool(settings).read_plain(
                    node, remote_name, lines=lines
                )
                return {
                    "ok": True,
                    "readOnly": True,
                    "flavor": "vanilla",
                    "terminal": terminal,
                    "remoteName": remote_name,
                    "nodeId": node_id,
                    "nodeName": node["name"],
                    "screenTail": tail,
                    "agentKind": None,
                    "git": {"isRepo": False},
                }
            raise
    return await asyncio.to_thread(
        collect_local_terminal_context, settings, terminal, max_turns=turns, max_lines=lines
    )


async def _spawn_sibling_for_route(
    settings: dict[str, Any],
    route: dict[str, Any],
    *,
    command: str = "",
    enter: bool = True,
    alias: str | None = None,
    wait_seconds: float = 0.0,
) -> dict[str, Any]:
    bus = get_orbit_bus(settings)
    source = str(route["terminal"])
    cwd = route.get("cwd") if isinstance(route.get("cwd"), str) else None
    parsed = parse_remote_terminal_name(source)
    node_id = parsed[0] if parsed else "local"

    if parsed is not None:
        ch = get_node_ws_manager(settings).get_channel(node_id)
        if ch is not None:
            created_res = await ch.rpc("create_terminal", {"cwd": cwd} if cwd else {}, timeout=10.0)
            term_info = created_res.get("terminal") if isinstance(created_res, dict) else None
            rname = str((term_info or {}).get("name") or "")
            if not rname:
                raise RouterError(502, "Remote node returned empty terminal name")
            new_term = make_remote_terminal_name(node_id, rname)
            if command:
                await asyncio.sleep(0.25)
                await ch.rpc(
                    "terminal_send",
                    {"name": rname, "text": command, "enter": enter, "targetMode": "shell"},
                    timeout=6.0,
                )
        else:
            registry = get_remote_node_registry(settings)
            node = registry.get_node(node_id)
            if node is None:
                raise RouterError(404, f"Remote node not found: {node_id}")
            from .jupyter_control import _is_http_404_or_405, get_vanilla_terminal_pool

            try:
                created = await asyncio.to_thread(
                    registry.request_json,
                    node,
                    "POST",
                    "/api/terminals",
                    {"cwd": cwd} if cwd else {},
                    10.0,
                )
            except Exception:
                created = await asyncio.to_thread(
                    registry.request_json, node, "POST", "/api/terminals", None, 10.0
                )
            rname = str(created.get("name") or "")
            if not rname:
                raise RouterError(502, "Remote node returned empty terminal name")
            registry.add_cached_terminal(node_id, rname, created.get("last_activity") or utcnow().isoformat())
            new_term = make_remote_terminal_name(node_id, rname)
            if registry.get_node_flavor(node_id) == "vanilla":
                pool = get_vanilla_terminal_pool(settings)
                await pool.attach(node, rname, initial_wait=0.35)
                if command:
                    payload_str = f"{command}\r" if (enter and not command.endswith(("\r", "\n"))) else command
                    await pool.send_input(node, rname, payload_str)
            elif command:
                await asyncio.sleep(0.25)
                try:
                    await asyncio.to_thread(
                        registry.request_json,
                        node,
                        "POST",
                        f"/lab/api/terminal-send/{urllib.parse.quote(rname, safe='')}",
                        {"text": command, "enter": enter, "targetMode": "shell"},
                        6.0,
                    )
                except Exception as err:
                    if _is_http_404_or_405(err):
                        registry.set_node_flavor(node_id, "vanilla")
                        payload_str = f"{command}\r" if (enter and not command.endswith(("\r", "\n"))) else command
                        await get_vanilla_terminal_pool(settings).send_input(node, rname, payload_str)
                    else:
                        raise
    else:
        term_manager = settings.get("terminal_manager")
        if term_manager is None:
            raise RouterError(500, "terminal_manager unavailable")
        create_kwargs: dict[str, Any] = {}
        if cwd and os.path.isdir(cwd):
            create_kwargs["cwd"] = cwd
        created_local = term_manager.create(**create_kwargs)
        if asyncio.iscoroutine(created_local):
            created_local = await created_local
        new_term = str(created_local.get("name") or "")
        if not new_term:
            raise RouterError(500, "Failed to create local sibling terminal")
        if command:
            await asyncio.sleep(0.25)
            payload = f"{command}\r" if (enter and not command.endswith(("\r", "\n"))) else command
            await _send_input_to_local_terminal(settings, new_term, payload)

    role_rec = bus.set_role(
        new_term,
        role="exec",
        alias=alias,
        parent_terminal=source,
        node_id=node_id,
        cwd=cwd,
    )
    sibling_address = f"agent://{node_id}/{parse_remote_terminal_name(new_term)[1]}" if parse_remote_terminal_name(new_term) else f"agent://local/{new_term}"
    result: dict[str, Any] = {
        "ok": True,
        "siblingAddress": sibling_address,
        "terminal": new_term,
        "source": source,
        "nodeId": node_id,
        "cwd": cwd,
        "role": role_rec,
        "commandDispatched": bool(command),
    }
    if command and wait_seconds > 0:
        await asyncio.sleep(min(30.0, float(wait_seconds)))
        _, tail = await _read_output_local_or_node(settings, new_term, lines=60)
        result["output"] = "\n".join(tail)
        result["lines"] = tail
    return result


async def _exec_on_route_host(
    settings: dict[str, Any],
    route: dict[str, Any],
    *,
    command: str,
    cwd: str | None,
    timeout: float,
) -> dict[str, Any]:
    if not command.strip():
        raise RouterError(400, "'command' is required for op='exec'")
    node_id = str(route.get("nodeId") or "local")
    eff_cwd = cwd or (route.get("cwd") if isinstance(route.get("cwd"), str) else None)
    timeout = max(1.0, min(300.0, float(timeout)))
    if node_id == "local":
        res = await _exec_local_command(command, cwd=eff_cwd, timeout=timeout)
        res["nodeId"] = "local"
        res["cwd"] = eff_cwd
        return res
    ch = get_node_ws_manager(settings).get_channel(node_id)
    if ch is not None:
        res = await ch.rpc(
            "exec", {"command": command, "cwd": eff_cwd, "timeout": timeout}, timeout=timeout + 5.0
        )
        if isinstance(res, dict):
            res["nodeId"] = node_id
            res["cwd"] = eff_cwd
        return res if isinstance(res, dict) else {"ok": True, "result": res}
    registry = get_remote_node_registry(settings)
    node = registry.get_node(node_id)
    if node is None:
        raise RouterError(404, f"Remote node not found: {node_id}")
    from .jupyter_control import _is_http_404_or_405, exec_on_vanilla_jupyter

    if registry.get_node_flavor(node_id) == "vanilla":
        res = await exec_on_vanilla_jupyter(settings, node, command, cwd=eff_cwd, timeout=timeout)
        res["nodeId"] = node_id
        res["cwd"] = eff_cwd
        return res
    try:
        res = await asyncio.to_thread(
            registry.request_json,
            node,
            "POST",
            "/lab/api/exec",
            {"command": command, "cwd": eff_cwd, "timeout": timeout},
            timeout + 5.0,
        )
    except Exception as err:
        if _is_http_404_or_405(err):
            registry.set_node_flavor(node_id, "vanilla")
            res = await exec_on_vanilla_jupyter(settings, node, command, cwd=eff_cwd, timeout=timeout)
            res["nodeId"] = node_id
            res["cwd"] = eff_cwd
            return res
        raise
    if isinstance(res, dict):
        res["nodeId"] = node_id
        res["cwd"] = eff_cwd
    return res if isinstance(res, dict) else {"ok": True, "result": res}


async def _operate_stap_route(
    peer: dict[str, Any],
    route: dict[str, Any],
    op: str,
    params: dict[str, Any],
) -> dict[str, Any]:
    api_base = peer["apiBase"]
    if op == "inspect":
        turns = max(1, min(30, int(params.get("turns", 8))))
        lines = max(10, min(300, int(params.get("lines", 50))))
        return await asyncio.to_thread(
            _http_json_sync, f"{api_base}/context?turns={turns}&lines={lines}", "GET", timeout=10.0
        )
    if op == "read":
        lines = max(1, min(500, int(params.get("lines", 60))))
        res = await asyncio.to_thread(
            _http_json_sync, f"{api_base}/read?lines={lines}&maxChars=65536", "GET", timeout=8.0
        )
        content = str(res.get("content") or "")
        tail = [ln.rstrip() for ln in content.splitlines() if ln.strip()][-lines:]
        return {"ok": True, "lines": tail, "output": "\n".join(tail)}
    if route.get("mode") != "rw":
        raise RouterError(403, f"STAP route '{route['address']}' is read-only ('ro')")
    if op in ("ask", "send"):
        text = str(params.get("prompt") if op == "ask" else params.get("command") or params.get("text") or "")
        if not text:
            raise RouterError(400, "'prompt' (or 'command'/'text') is required")
        enter = bool(params.get("enter", True))
        delay_ms = max(0, min(1000, int(params.get("delayMs", 40))))
        wait_idle = params.get("waitIdle")
        since_digest = ""
        if wait_idle is not None:
            try:
                pre = await asyncio.to_thread(_http_json_sync, f"{api_base}/status?lines=40", "GET", timeout=5.0)
                since_digest = str(pre.get("digest") or "")
            except Exception:
                since_digest = ""
        sent = await asyncio.to_thread(
            _http_json_sync,
            f"{api_base}/input",
            "POST",
            payload={"text": text, "enter": enter, "delayMs": delay_ms},
            timeout=10.0,
        )
        out: dict[str, Any] = {"ok": True, "dispatched": True, "stap": sent}
        if wait_idle is not None and float(wait_idle) > 0:
            w_timeout = max(2.0, min(120.0, float(params.get("timeout", 30.0))))
            w_res = await asyncio.to_thread(
                _http_json_sync,
                f"{api_base}/wait",
                "POST",
                payload={
                    "idleSeconds": float(wait_idle),
                    "timeout": w_timeout,
                    "lines": max(10, min(200, int(params.get("lines", 60)))),
                    "sinceDigest": since_digest,
                    "requireChange": True,
                },
                timeout=w_timeout + 5.0,
            )
            out["settled"] = bool(w_res.get("matched"))
            out["reply"] = str(w_res.get("recentOutput") or "")
            out["waitedMs"] = w_res.get("elapsedMs")
        return out
    if op in ("keys", "approve", "interrupt"):
        if op == "approve":
            choice = str(params.get("choice") or "").strip()
            keys = [choice, "enter"] if choice else ["enter"]
        elif op == "interrupt":
            keys = ["esc"] if params.get("useEsc") else ["ctrl+c"]
        else:
            raw_keys = params.get("keys")
            keys = [str(k) for k in raw_keys] if isinstance(raw_keys, list) else []
        if not keys:
            raise RouterError(400, "'keys' must be a non-empty list")
        return await asyncio.to_thread(
            _http_json_sync,
            f"{api_base}/input",
            "POST",
            payload={"keys": keys, "delayMs": max(0, min(1000, int(params.get("delayMs", 40))))},
            timeout=8.0,
        )
    raise RouterError(400, f"Operation '{op}' is not supported on STAP peer routes")


async def operate_route(
    settings: dict[str, Any],
    body: dict[str, Any],
) -> dict[str, Any]:
    """Execute a uniform OrbitSwitch protocol operation on an explicit target or dynamic selector."""
    router = get_agent_router(settings)
    op = str(body.get("op") or "").strip().lower()
    valid_ops = {
        "inspect",
        "read",
        "exec_sibling",
        "exec",
        "ask",
        "send",
        "keys",
        "approve",
        "interrupt",
        "claim",
        "release",
    }
    if op not in valid_ops:
        raise RouterError(400, f"Unsupported op '{op}'. Expected one of: {sorted(valid_ops)}")

    owner = str(body.get("owner") or "").strip() or None
    force = bool(body.get("force", False))
    target = str(body.get("target") or "").strip()
    selector = body.get("selector") if isinstance(body.get("selector"), dict) else None

    if not target and not selector:
        raise RouterError(400, "Provide either 'target' (address/terminal/@alias) or 'selector'")

    all_routes = await discover_routes(settings, include_shells=True, owner=owner)

    route: dict[str, Any] | None = None
    if target:
        route = _match_route_by_target(all_routes, target)
        if route is None:
            raise RouterError(404, f"Agent route not found: '{target}'")
    else:
        sel = selector or {}
        sel_ready = bool(sel.get("ready", True))
        sel_kind = str(sel.get("kind") or "").strip().lower() or None
        sel_node = str(sel.get("node") or "").strip().lower() or None
        sel_tags = _normalize_tags(sel.get("tags") or sel.get("tag"))
        sel_is_agent = sel.get("isAgent")
        if sel_is_agent is None and op == "ask":
            sel_is_agent = True
        candidates: list[dict[str, Any]] = []
        for r in all_routes:
            if sel_ready and not r.get("ready"):
                continue
            if sel_is_agent is True and not r.get("isAgent"):
                continue
            if sel_is_agent is False and r.get("isAgent"):
                continue
            if sel_kind and str(r.get("agentKind") or "shell").lower() != sel_kind:
                continue
            if sel_node and str(r.get("nodeId") or "").lower() != sel_node and str(r.get("source") or "").lower() != sel_node:
                continue
            if sel_tags and not all(t in set(r.get("tags") or []) for t in sel_tags):
                continue
            if op not in (r.get("operations") or []) and op not in ("claim", "release"):
                continue
            candidates.append(r)
        if not candidates:
            raise RouterError(
                404,
                "No matching route found for selector",
                {"selector": sel, "availableCount": len(all_routes)},
            )
        source_rank = {"local": 0, "node": 1, "stap": 2, "peer": 3}
        candidates.sort(
            key=lambda r: (
                0 if r.get("ready") else 1,
                source_rank.get(str(r.get("source")), 9),
                router.last_dispatched_at(str(r["address"])),
                str(r["address"]),
            )
        )
        route = candidates[0]

    address = str(route["address"])

    if op == "claim":
        if not owner:
            raise RouterError(400, "'owner' is required for op='claim'")
        lease = router.claim(address, owner, float(body.get("ttlSeconds", 120.0)))
        return {"ok": True, "protocol": ROUTER_PROTOCOL, "op": op, "routedTo": address, "route": route, "lease": lease}

    if op == "release":
        released = router.release(address, owner=owner, force=force)
        return {"ok": True, "protocol": ROUTER_PROTOCOL, "op": op, "routedTo": address, "released": released}

    # Mutating operations respect active leases held by other orchestrators.
    mutating_ops = {"ask", "send", "keys", "approve", "interrupt", "exec_sibling", "exec"}
    if op in mutating_ops:
        active_lease = router.get_lease(address)
        if active_lease and not force and active_lease["owner"] != owner:
            raise RouterError(
                409,
                f"Route '{address}' is leased by '{active_lease['owner']}'",
                {"lease": active_lease, "routedTo": address},
            )
        if body.get("autoClaim") and owner:
            router.claim(address, owner, float(body.get("ttlSeconds", 120.0)))

    router.mark_dispatched(address)

    # Federated Peer Hub forwarding
    if route["source"] == "peer":
        peer = router.get_peer(str(route.get("peerId") or ""))
        if peer is None:
            raise RouterError(404, f"Peer hub not found: {route.get('peerId')}")
        fwd = dict(body)
        fwd["target"] = str(route.get("remoteAddress") or "")
        fwd.pop("selector", None)
        res = await asyncio.to_thread(
            _http_json_sync,
            f"{peer['url'].rstrip('/')}/lab/api/router/operate",
            "POST",
            token=str(peer.get("token") or ""),
            payload=fwd,
            timeout=max(15.0, float(body.get("timeout", 30.0)) + 10.0),
        )
        res["routedTo"] = address
        res["peerId"] = peer["id"]
        return res

    # Federated STAP route execution
    if route["source"] == "stap":
        peer = router.get_peer(str(route.get("peerId") or ""))
        if peer is None:
            raise RouterError(404, f"STAP peer not found: {route.get('peerId')}")
        if op == "ask" and not force and not route.get("ready"):
            raise RouterError(
                409,
                f"Route '{address}' is not ready (readiness={route.get('readiness')}); pass force=true to override",
                {"readiness": route.get("readiness"), "routedTo": address},
            )
        res = await _operate_stap_route(peer, route, op, body)
        return {"ok": True, "protocol": ROUTER_PROTOCOL, "op": op, "routedTo": address, "route": route, "result": res}

    # Local or Connected Worker Node execution
    terminal = str(route["terminal"])

    if op == "inspect":
        turns = max(1, min(30, int(body.get("turns", 8))))
        lines = max(10, min(300, int(body.get("lines", 50))))
        res = await _inspect_local_or_node(settings, terminal, turns=turns, lines=lines)
        return {"ok": True, "protocol": ROUTER_PROTOCOL, "op": op, "routedTo": address, "route": route, "result": res}

    if op == "read":
        lines = max(1, min(500, int(body.get("lines", 60))))
        _, tail = await _read_output_local_or_node(settings, terminal, lines=lines)
        return {
            "ok": True,
            "protocol": ROUTER_PROTOCOL,
            "op": op,
            "routedTo": address,
            "route": route,
            "result": {"lines": tail, "output": "\n".join(tail)},
        }

    if op == "exec_sibling":
        res = await _spawn_sibling_for_route(
            settings,
            route,
            command=str(body.get("command") or "").strip(),
            enter=bool(body.get("enter", True)),
            alias=str(body.get("alias") or "").strip() or None,
            wait_seconds=max(0.0, float(body.get("waitSeconds") or 0.0)),
        )
        return {"ok": True, "protocol": ROUTER_PROTOCOL, "op": op, "routedTo": address, "route": route, "result": res}

    if op == "exec":
        res = await _exec_on_route_host(
            settings,
            route,
            command=str(body.get("command") or ""),
            cwd=str(body.get("cwd") or "").strip() or None,
            timeout=float(body.get("timeout", 60.0)),
        )
        return {"ok": True, "protocol": ROUTER_PROTOCOL, "op": op, "routedTo": address, "route": route, "result": res}

    if op == "ask":
        prompt = str(body.get("prompt") or body.get("text") or "")
        if not prompt:
            raise RouterError(400, "'prompt' is required for op='ask'")
        if not force and not route.get("ready"):
            raise RouterError(
                409,
                f"Route '{address}' is not ready (readiness={route.get('readiness')}); pass force=true to override",
                {"readiness": route.get("readiness"), "routedTo": address},
            )
        allow_shell = bool(body.get("allowShell", False))
        if not route.get("isAgent") and not allow_shell and not force:
            raise RouterError(
                409,
                f"Route '{address}' is a plain shell, not an interactive Agent; use op='send'/'exec_sibling' or pass allowShell=true",
                {"routedTo": address, "isAgent": False},
            )
        # Enforce OS-level Foreground Guard when process telemetry detected a built-in agent CLI;
        # registered custom agents (without built-in CLI process detection) route with 'auto'.
        guard_mode = "agent" if (route.get("detectedAgentKind") and not force) else "auto"
        wait_idle = body.get("waitIdle")
        pre_digest = ""
        if wait_idle is not None and float(wait_idle) > 0:
            pre_raw, _ = await _read_output_local_or_node(settings, terminal, lines=40, max_chars=32768)
            pre_digest = hashlib.sha256(pre_raw[-8192:].encode("utf-8", errors="replace")).hexdigest()[:16]
        send_res = await _send_raw_local_or_node(
            settings,
            terminal,
            prompt,
            enter=bool(body.get("enter", True)),
            target_mode=guard_mode,
        )
        result_payload: dict[str, Any] = {"dispatched": True, "send": send_res}
        if wait_idle is not None and float(wait_idle) > 0:
            wait_res = await _wait_for_idle_local_or_node(
                settings,
                terminal,
                pre_digest=pre_digest,
                idle_seconds=float(wait_idle),
                timeout=float(body.get("timeout", 30.0)),
                lines=max(10, min(200, int(body.get("lines", 60)))),
            )
            result_payload.update(wait_res)
        return {"ok": True, "protocol": ROUTER_PROTOCOL, "op": op, "routedTo": address, "route": route, "result": result_payload}

    if op == "send":
        cmd = str(body.get("command") or body.get("text") or "")
        if not cmd:
            raise RouterError(400, "'command' is required for op='send'")
        send_res = await _send_raw_local_or_node(
            settings,
            terminal,
            cmd,
            enter=bool(body.get("enter", True)),
            target_mode="auto" if force else "shell",
        )
        return {"ok": True, "protocol": ROUTER_PROTOCOL, "op": op, "routedTo": address, "route": route, "result": send_res}

    if op == "approve":
        choice = str(body.get("choice") or "").strip()
        keys = [choice, "enter"] if choice else ["enter"]
        res = await _send_keys_local_or_node(
            settings, terminal, keys, delay_ms=int(body.get("delayMs", 40))
        )
        return {"ok": True, "protocol": ROUTER_PROTOCOL, "op": op, "routedTo": address, "route": route, "result": res}

    if op == "interrupt":
        keys = ["esc"] if body.get("useEsc") else ["ctrl+c"]
        res = await _send_keys_local_or_node(
            settings, terminal, keys, delay_ms=int(body.get("delayMs", 40))
        )
        return {"ok": True, "protocol": ROUTER_PROTOCOL, "op": op, "routedTo": address, "route": route, "result": res}

    if op == "keys":
        raw_keys = body.get("keys")
        keys = [str(k) for k in raw_keys] if isinstance(raw_keys, list) else []
        res = await _send_keys_local_or_node(
            settings, terminal, keys, delay_ms=int(body.get("delayMs", 40))
        )
        return {"ok": True, "protocol": ROUTER_PROTOCOL, "op": op, "routedTo": address, "route": route, "result": res}

    raise RouterError(400, f"Unhandled operation: {op}")


def _parse_bool_arg(raw: str | None, default: bool | None = None) -> bool | None:
    if raw is None or raw == "":
        return default
    low = raw.strip().lower()
    if low in ("1", "true", "yes", "on"):
        return True
    if low in ("0", "false", "no", "off"):
        return False
    return default


class AgentRouterAgentsHandler(APIHandler):
    """GET `/lab/api/router/agents` — Discover ready/all Agents across the entire OrbitSwitch."""

    auth_resource = "terminals"

    @web.authenticated
    @authorized
    async def get(self) -> None:
        ready_only = bool(_parse_bool_arg(self.get_argument("ready", None), False))
        kind = self.get_argument("kind", None)
        node = self.get_argument("node", None)
        owner = self.get_argument("owner", None)
        local_only = bool(_parse_bool_arg(self.get_argument("localOnly", None), False))
        include_shells = bool(_parse_bool_arg(self.get_argument("includeShells", None), True))
        is_agent = _parse_bool_arg(self.get_argument("isAgent", None), None)
        tags_raw = self.get_arguments("tag")
        tags: list[str] = []
        for t in tags_raw:
            tags.extend(_normalize_tags(t))

        routes = await discover_routes(
            self.settings,
            ready_only=ready_only,
            kind=kind,
            tags=tags or None,
            node=node,
            is_agent=is_agent,
            include_shells=include_shells,
            local_only=local_only,
            owner=owner,
        )
        ready_agents = sum(1 for r in routes if r.get("ready") and r.get("isAgent"))
        ready_shells = sum(1 for r in routes if r.get("ready") and not r.get("isAgent"))
        self.finish(
            json.dumps(
                {
                    "ok": True,
                    "protocol": ROUTER_PROTOCOL,
                    "totalCount": len(routes),
                    "readyCount": ready_agents + ready_shells,
                    "readyAgentsCount": ready_agents,
                    "readyShellsCount": ready_shells,
                    "agents": routes,
                },
                ensure_ascii=False,
            )
        )


class AgentRouterOperateHandler(APIHandler):
    """POST `/lab/api/router/operate` — Uniform protocol dispatch onto any target or selector."""

    auth_resource = "terminals"

    @web.authenticated
    @authorized
    async def post(self) -> None:
        body = self.get_json_body()
        if not isinstance(body, dict):
            self.set_status(400)
            self.finish(json.dumps({"ok": False, "error": "Expected JSON object"}))
            return
        try:
            res = await operate_route(self.settings, body)
            self.finish(json.dumps(res, ensure_ascii=False))
        except RouterError as err:
            self.set_status(err.status)
            self.finish(
                json.dumps(
                    {"ok": False, "protocol": ROUTER_PROTOCOL, "error": err.message, **err.detail},
                    ensure_ascii=False,
                )
            )
        except Exception as err:
            self.set_status(500)
            self.finish(json.dumps({"ok": False, "protocol": ROUTER_PROTOCOL, "error": str(err)}))


class AgentRouterRegisterHandler(APIHandler):
    """GET|POST|DELETE `/lab/api/router/register` — Register tags, alias, role & readiness overrides."""

    auth_resource = "terminals"

    @web.authenticated
    @authorized
    def get(self) -> None:
        router = get_agent_router(self.settings)
        self.finish(
            json.dumps(
                {
                    "ok": True,
                    "protocol": ROUTER_PROTOCOL,
                    "registrations": router.list_registrations(),
                },
                ensure_ascii=False,
            )
        )

    @web.authenticated
    @authorized
    async def post(self) -> None:
        body = self.get_json_body()
        if not isinstance(body, dict):
            self.set_status(400)
            self.finish(json.dumps({"ok": False, "error": "Expected JSON object"}))
            return
        raw_target = str(body.get("target") or body.get("terminal") or body.get("address") or "").strip()
        if not raw_target:
            self.set_status(400)
            self.finish(json.dumps({"ok": False, "error": "'target' (or 'terminal'/'address') is required"}))
            return

        # Canonicalize local/node terminal names to agent://... address when possible
        address = raw_target
        if not raw_target.startswith("agent://"):
            routes = await discover_routes(self.settings, include_shells=True, local_only=False)
            matched = _match_route_by_target(routes, raw_target)
            if matched is not None:
                address = str(matched["address"])
            else:
                parsed = parse_remote_terminal_name(raw_target)
                address = f"agent://{parsed[0]}/{parsed[1]}" if parsed else f"agent://local/{raw_target}"

        router = get_agent_router(self.settings)
        try:
            rec = router.register_metadata(
                address,
                alias=body["alias"] if "alias" in body else None,
                tags=body["tags"] if "tags" in body else None,
                description=body["description"] if "description" in body else None,
                agent_kind=body["agentKind"] if "agentKind" in body else None,
                ready_state=body["readyState"] if "readyState" in body else None,
            )
            # Also sync alias into OrbitBus role table for seamless `jlab` CLI compatibility.
            if rec.get("alias") and address.startswith("agent://"):
                tail = address[len("agent://") :]
                if "/" in tail and not tail.startswith(("stap/", "peer:")):
                    nid, short = tail.split("/", 1)
                    tname = short if nid == "local" else make_remote_terminal_name(nid, short)
                    get_orbit_bus(self.settings).set_role(
                        tname,
                        alias=rec["alias"],
                        role="agent" if rec.get("agentKind") else None,
                        node_id=nid,
                    )
            self.finish(json.dumps({"ok": True, "protocol": ROUTER_PROTOCOL, "registration": rec}, ensure_ascii=False))
        except RouterError as err:
            self.set_status(err.status)
            self.finish(json.dumps({"ok": False, "error": err.message}))

    @web.authenticated
    @authorized
    def delete(self) -> None:
        target = self.get_argument("target", "").strip()
        if not target:
            body = self.get_json_body() or {}
            target = str(body.get("target") or body.get("address") or "").strip()
        if not target:
            self.set_status(400)
            self.finish(json.dumps({"ok": False, "error": "'target' is required"}))
            return
        router = get_agent_router(self.settings)
        removed = router.unregister_metadata(target)
        if not removed and not target.startswith("agent://"):
            parsed = parse_remote_terminal_name(target)
            canon = f"agent://{parsed[0]}/{parsed[1]}" if parsed else f"agent://local/{target}"
            removed = router.unregister_metadata(canon)
        self.finish(json.dumps({"ok": True, "removed": removed}))


class AgentRouterPeersHandler(APIHandler):
    """GET|POST `/lab/api/router/peers` — Manage federated peer OrbitTerm Hubs and STAP share links."""

    auth_resource = "terminals"

    @web.authenticated
    @authorized
    def get(self) -> None:
        peers = [_public_peer_view(p) for p in get_agent_router(self.settings).list_peers()]
        self.finish(json.dumps({"ok": True, "protocol": ROUTER_PROTOCOL, "peers": peers}, ensure_ascii=False))

    @web.authenticated
    @authorized
    def post(self) -> None:
        body = self.get_json_body()
        if not isinstance(body, dict):
            self.set_status(400)
            self.finish(json.dumps({"ok": False, "error": "Expected JSON object"}))
            return
        try:
            saved = get_agent_router(self.settings).upsert_peer(body)
            self.finish(
                json.dumps(
                    {"ok": True, "protocol": ROUTER_PROTOCOL, "peer": _public_peer_view(saved)},
                    ensure_ascii=False,
                )
            )
        except RouterError as err:
            self.set_status(err.status)
            self.finish(json.dumps({"ok": False, "error": err.message}))


class AgentRouterPeerItemHandler(APIHandler):
    """DELETE `/lab/api/router/peers/<peer_id>` — Remove a federated peer Hub or STAP link."""

    auth_resource = "terminals"

    @web.authenticated
    @authorized
    def delete(self, peer_id: str) -> None:
        deleted = get_agent_router(self.settings).delete_peer(peer_id)
        if not deleted:
            self.set_status(404)
            self.finish(json.dumps({"ok": False, "error": f"Peer not found: {peer_id}"}))
            return
        self.finish(json.dumps({"ok": True, "deleted": peer_id}))
