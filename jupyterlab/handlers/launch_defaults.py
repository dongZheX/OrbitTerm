# Copyright (c) Jupyter Development Team.
# Distributed under the terms of the Modified BSD License.
"""Global per-harness default launch commands with Router/Hub-only authority.

Stored in ~/.orbitterm/harness-defaults.json (mode 0600), with local Router/Hub
identity and sync secret kept in ~/.orbitterm/router-authority.json (mode 0600).

Authority model:
- Unbound nodes default to role="hub" (can edit and broadcast to all nodes).
- Once a Router/Hub pushes policy to a child node, that node binds
  role="managed", records `managedBy = hubId`, and stores only
  `sha256(syncToken)` (never plaintext).
- Managed nodes reject direct edits (`save` / `reset`) and network broadcasts
  (`sync`) with HTTP 403 unless the Hub explicitly enabled `allowChildEdit` or
  `allowChildSync` (both false by default), or the caller presents the bound
  Hub's matching `syncToken`.
"""

from __future__ import annotations

import asyncio
import hashlib
import hmac
import json
import re
import secrets
import socket
import time
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any

from jupyter_server.auth.decorator import authorized
from jupyter_server.base.handlers import APIHandler
from tornado import web

from .agent_config import _atomic_write_text, _run_secure_remote_payload

launch_defaults_path = r"/lab/api/launch-defaults"

_NO_REDIRECT_OPENER = urllib.request.build_opener(urllib.request.ProxyHandler({}))

HARNESS_SPECS: list[dict[str, str]] = [
    {"id": "claude", "name": "Claude Code", "cli": "claude"},
    {"id": "codex", "name": "OpenAI Codex", "cli": "codex"},
    {"id": "agy", "name": "Antigravity (agy)", "cli": "agy"},
    {"id": "gemini", "name": "Gemini CLI", "cli": "gemini"},
    {"id": "cursor", "name": "Cursor", "cli": "cursor-agent"},
    {"id": "opencode", "name": "OpenCode", "cli": "opencode"},
    {"id": "aider", "name": "Aider", "cli": "aider"},
    {"id": "copilot", "name": "GitHub Copilot CLI", "cli": "copilot"},
]

_HARNESS_MAP: dict[str, dict[str, str]] = {s["id"]: s for s in HARNESS_SPECS}
_VALID_PROXY_MODES = ("inherit", "direct")
_UNSET_PROXY_PREFIX = "unset HTTP_PROXY HTTPS_PROXY ALL_PROXY http_proxy https_proxy all_proxy"

# Remote fallback script executed via Jupyter Contents API (payload in temp JSON, never argv).
_REMOTE_APPLY_DEFAULTS_SCRIPT = r"""
import hashlib, hmac, json, os, sys, time
from pathlib import Path

payload_path = Path(sys.argv[1])
payload = json.loads(payload_path.read_text(encoding="utf-8"))
h = Path.home()
p = h / ".orbitterm" / "harness-defaults.json"

def awrite(path, text):
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(path.suffix + ".tmp")
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as fh:
        fh.write(text)
    os.replace(tmp, path)

def sha256_hex(s):
    return hashlib.sha256(s.encode("utf-8")).hexdigest()

cur = {}
if p.is_file():
    try:
        cur = json.loads(p.read_text(encoding="utf-8"))
        if not isinstance(cur, dict):
            cur = {}
    except Exception:
        cur = {}

auth = cur.get("authority") if isinstance(cur.get("authority"), dict) else {}
mode = payload.get("mode")
hub_id = str(payload.get("hubId") or "").strip()
sync_tok = str(payload.get("syncToken") or "").strip()
tok_hash = sha256_hex(sync_tok) if sync_tok else ""
bound_hub = str(auth.get("managedBy") or "").strip() or None
bound_hash = str(auth.get("managedBySecretHash") or "").strip() or None

def out(obj):
    print("__OT_CFG_START__" + json.dumps(obj, ensure_ascii=False) + "__OT_CFG_END__")

if not hub_id or not sync_tok:
    out({"ok": False, "status": 403, "error": "Missing hubId or syncToken"})
    sys.exit(0)

if bound_hub and (bound_hub != hub_id or not bound_hash or not hmac.compare_digest(bound_hash, tok_hash)):
    out({"ok": False, "status": 403, "error": f"Node is managed by Hub {bound_hub}. Unauthorized update from {hub_id}."})
    sys.exit(0)

if mode == "release":
    if not bound_hub:
        out({"ok": True, "released": False, "version": int(cur.get("version") or 0)})
        sys.exit(0)
    cur["authority"] = {
        "role": "hub",
        "managedBy": None,
        "managedBySecretHash": None,
        "allowChildEdit": False,
        "allowChildSync": False,
        "sourceHubId": hub_id,
        "syncedAt": time.time(),
    }
    awrite(p, json.dumps(cur, indent=2, ensure_ascii=False) + "\n")
    out({"ok": True, "released": True, "version": int(cur.get("version") or 0)})
    sys.exit(0)

cur_ver = int(cur.get("version") or 0)
in_ver = int(payload.get("version") or 1)
force = bool(payload.get("force", False))
if bound_hub == hub_id and in_ver < cur_ver and not force:
    out({"ok": False, "status": 409, "stale": True, "error": f"Stale policy v{in_ver} < current v{cur_ver}"})
    sys.exit(0)

in_defs = payload.get("defaults") if isinstance(payload.get("defaults"), dict) else {}
new_doc = {
    "version": in_ver,
    "updatedAt": float(payload.get("updatedAt") or time.time()),
    "authority": {
        "role": "managed",
        "managedBy": hub_id,
        "managedBySecretHash": tok_hash,
        "allowChildEdit": bool(payload.get("allowChildEdit", False)),
        "allowChildSync": bool(payload.get("allowChildSync", False)),
        "sourceHubId": hub_id,
        "syncedAt": time.time(),
    },
    "defaults": in_defs,
}
awrite(p, json.dumps(new_doc, indent=2, ensure_ascii=False) + "\n")
out({"ok": True, "version": in_ver, "role": "managed", "managedBy": hub_id})
""".strip()


class LaunchDefaultsError(Exception):
    """Domain error with explicit HTTP status code."""

    def __init__(self, status_code: int, message: str) -> None:
        super().__init__(message)
        self.status_code = status_code
        self.message = message


def _defaults_file(home: Path | None = None) -> Path:
    return (home or Path.home()) / ".orbitterm" / "harness-defaults.json"


def _authority_file(home: Path | None = None) -> Path:
    return (home or Path.home()) / ".orbitterm" / "router-authority.json"


def _sha256_hex(secret: str) -> str:
    return hashlib.sha256(secret.encode("utf-8")).hexdigest()


def _load_or_create_authority(home: Path | None = None) -> dict[str, Any]:
    path = _authority_file(home)
    if path.is_file():
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
            if (
                isinstance(data, dict)
                and isinstance(data.get("hubId"), str)
                and data["hubId"].strip()
                and isinstance(data.get("syncSecret"), str)
                and len(data["syncSecret"]) >= 32
            ):
                return data
        except Exception:
            pass
    host = re.sub(r"[^a-zA-Z0-9._-]+", "-", socket.gethostname().split(".")[0]).strip("-") or "hub"
    data = {
        "hubId": f"{host[:24]}-{secrets.token_hex(4)}",
        "syncSecret": secrets.token_hex(32),
        "createdAt": time.time(),
        "lastSync": [],
    }
    _atomic_write_text(path, json.dumps(data, indent=2, ensure_ascii=False) + "\n", mode=0o600)
    return data


def _save_last_sync(results: list[dict[str, Any]], home: Path | None = None) -> None:
    auth = _load_or_create_authority(home)
    auth["lastSync"] = results[:100]
    auth["lastSyncAt"] = time.time()
    _atomic_write_text(
        _authority_file(home),
        json.dumps(auth, indent=2, ensure_ascii=False) + "\n",
        mode=0o600,
    )


def _base_defaults() -> dict[str, dict[str, str]]:
    return {
        spec["id"]: {"command": spec["cli"], "proxyMode": "inherit"}
        for spec in HARNESS_SPECS
    }


def _sanitize_command(raw: Any, fallback: str) -> str:
    s = str(raw if raw is not None else "").replace("\r", " ").replace("\n", " ").replace("\x00", "").strip()
    if not s:
        return fallback
    return s[:400]


def _sanitize_defaults(raw: Any) -> dict[str, dict[str, str]]:
    out = _base_defaults()
    if not isinstance(raw, dict):
        return out
    for hid, spec in _HARNESS_MAP.items():
        val = raw.get(hid)
        if isinstance(val, str):
            out[hid] = {
                "command": _sanitize_command(val, spec["cli"]),
                "proxyMode": "inherit",
            }
        elif isinstance(val, dict):
            pm = str(val.get("proxyMode") or "inherit").strip().lower()
            if pm not in _VALID_PROXY_MODES:
                pm = "inherit"
            out[hid] = {
                "command": _sanitize_command(val.get("command"), spec["cli"]),
                "proxyMode": pm,
            }
    return out


def _read_raw_policy(home: Path | None = None) -> dict[str, Any]:
    path = _defaults_file(home)
    if path.is_file():
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
            if isinstance(data, dict):
                return data
        except Exception:
            pass
    return {}


def _normalize_policy(raw: dict[str, Any], local_hub_id: str) -> dict[str, Any]:
    raw_auth = raw.get("authority") if isinstance(raw.get("authority"), dict) else {}
    managed_by = str(raw_auth.get("managedBy") or "").strip() or None
    secret_hash = str(raw_auth.get("managedBySecretHash") or "").strip() or None
    role = "managed" if (managed_by and str(raw_auth.get("role") or "") == "managed") else "hub"
    allow_child_sync = bool(raw_auth.get("allowChildSync", False))
    allow_child_edit = bool(raw_auth.get("allowChildEdit", False)) or allow_child_sync
    return {
        "version": max(0, int(raw.get("version") or 0)),
        "updatedAt": raw.get("updatedAt"),
        "authority": {
            "role": role,
            "managedBy": managed_by if role == "managed" else None,
            "managedBySecretHash": secret_hash if role == "managed" else None,
            "allowChildEdit": allow_child_edit,
            "allowChildSync": allow_child_sync,
            "sourceHubId": str(raw_auth.get("sourceHubId") or local_hub_id),
            "syncedAt": raw_auth.get("syncedAt"),
        },
        "defaults": _sanitize_defaults(raw.get("defaults")),
    }


def _write_policy(policy: dict[str, Any], home: Path | None = None) -> None:
    _atomic_write_text(
        _defaults_file(home),
        json.dumps(policy, indent=2, ensure_ascii=False) + "\n",
        mode=0o600,
    )


def _public_view(policy: dict[str, Any], local_auth: dict[str, Any]) -> dict[str, Any]:
    auth = policy["authority"]
    is_hub = auth["role"] == "hub"
    can_edit = is_hub or bool(auth["allowChildEdit"]) or bool(auth["allowChildSync"])
    can_sync = is_hub or bool(auth["allowChildSync"])
    items = []
    for spec in HARNESS_SPECS:
        hid = spec["id"]
        entry = policy["defaults"].get(hid, {"command": spec["cli"], "proxyMode": "inherit"})
        items.append(
            {
                "id": hid,
                "name": spec["name"],
                "defaultCli": spec["cli"],
                "command": entry["command"],
                "proxyMode": entry["proxyMode"],
                "customized": (
                    entry["command"] != spec["cli"] or entry["proxyMode"] != "inherit"
                ),
            }
        )
    # Never expose syncSecret or managedBySecretHash in public API output.
    return {
        "ok": True,
        "hubId": local_auth["hubId"],
        "version": policy["version"],
        "updatedAt": policy["updatedAt"],
        "authority": {
            "role": auth["role"],
            "managedBy": auth["managedBy"],
            "allowChildEdit": bool(auth["allowChildEdit"]),
            "allowChildSync": bool(auth["allowChildSync"]),
            "sourceHubId": auth["sourceHubId"],
            "syncedAt": auth["syncedAt"],
            "canEdit": can_edit,
            "canSync": can_sync,
        },
        "defaults": policy["defaults"],
        "items": items,
        "lastSync": list(local_auth.get("lastSync") or []),
        "lastSyncAt": local_auth.get("lastSyncAt"),
    }


def get_launch_defaults(home: Path | None = None) -> dict[str, Any]:
    """Return redacted global harness launch defaults and effective node authority."""
    local_auth = _load_or_create_authority(home)
    policy = _normalize_policy(_read_raw_policy(home), local_auth["hubId"])
    return _public_view(policy, local_auth)


def compile_harness_command(
    harness_id: str,
    fallback_cli: str | None = None,
    home: Path | None = None,
) -> str:
    """Resolve the compiled launch command for a harness (with proxyMode prefix if direct)."""
    hid = (harness_id or "").strip().lower()
    spec = _HARNESS_MAP.get(hid)
    fallback = (fallback_cli or (spec["cli"] if spec else hid)).strip()
    local_auth = _load_or_create_authority(home)
    policy = _normalize_policy(_read_raw_policy(home), local_auth["hubId"])
    entry = policy["defaults"].get(hid)
    if not entry:
        return fallback
    cmd = _sanitize_command(entry.get("command"), fallback)
    if entry.get("proxyMode") == "direct":
        return f"{_UNSET_PROXY_PREFIX} && {cmd}"
    return cmd


def save_launch_defaults(
    *,
    defaults: dict[str, Any] | None = None,
    allow_child_edit: bool | None = None,
    allow_child_sync: bool | None = None,
    home: Path | None = None,
) -> dict[str, Any]:
    """Update global harness defaults (Hub only, unless Hub explicitly delegated edit/sync)."""
    local_auth = _load_or_create_authority(home)
    policy = _normalize_policy(_read_raw_policy(home), local_auth["hubId"])
    auth = policy["authority"]

    can_edit = (
        auth["role"] == "hub"
        or bool(auth["allowChildEdit"])
        or bool(auth["allowChildSync"])
    )
    if not can_edit:
        raise LaunchDefaultsError(
            403,
            f"Global harness defaults are managed by Hub {auth['managedBy']}. "
            "Edit them on the Router/Hub unless the Hub permits child edits.",
        )

    if defaults is not None:
        merged = dict(policy["defaults"])
        if isinstance(defaults, dict):
            for hid, val in defaults.items():
                if hid in _HARNESS_MAP:
                    merged[hid] = val
        policy["defaults"] = _sanitize_defaults(merged)

    # Only the root Hub can toggle delegation flags.
    if allow_child_edit is not None or allow_child_sync is not None:
        if auth["role"] != "hub":
            raise LaunchDefaultsError(
                403,
                f"Only the Router/Hub ({auth['managedBy']}) can change node delegation permissions.",
            )
        next_sync = bool(allow_child_sync) if allow_child_sync is not None else bool(auth["allowChildSync"])
        next_edit = bool(allow_child_edit) if allow_child_edit is not None else bool(auth["allowChildEdit"])
        auth["allowChildSync"] = next_sync
        auth["allowChildEdit"] = next_edit or next_sync

    policy["version"] = int(policy["version"]) + 1
    policy["updatedAt"] = time.time()
    auth["sourceHubId"] = local_auth["hubId"]
    _write_policy(policy, home)
    return _public_view(policy, local_auth)


def reset_launch_defaults(home: Path | None = None) -> dict[str, Any]:
    """Reset all harness commands back to bare CLIs (Hub only unless delegated)."""
    return save_launch_defaults(defaults=_base_defaults(), home=home)


def apply_policy_from_hub(
    *,
    hub_id: str,
    sync_token: str,
    version: int,
    defaults: dict[str, Any],
    allow_child_edit: bool = False,
    allow_child_sync: bool = False,
    updated_at: float | None = None,
    force: bool = False,
    home: Path | None = None,
) -> dict[str, Any]:
    """Accept and persist a global defaults snapshot pushed by an authorized Hub/Router."""
    clean_hub = str(hub_id or "").strip()
    clean_tok = str(sync_token or "").strip()
    if not clean_hub or not clean_tok:
        raise LaunchDefaultsError(403, "Missing hubId or syncToken")

    local_auth = _load_or_create_authority(home)
    policy = _normalize_policy(_read_raw_policy(home), local_auth["hubId"])
    auth = policy["authority"]
    tok_hash = _sha256_hex(clean_tok)

    bound_hub = auth["managedBy"]
    bound_hash = auth["managedBySecretHash"]
    if bound_hub:
        if (
            bound_hub != clean_hub
            or not bound_hash
            or not hmac.compare_digest(bound_hash, tok_hash)
        ):
            raise LaunchDefaultsError(
                403,
                f"Node is managed by Hub {bound_hub}. Rejecting unauthorized update from {clean_hub}.",
            )

    in_ver = max(1, int(version or 1))
    if bound_hub == clean_hub and in_ver < int(policy["version"]) and not force:
        raise LaunchDefaultsError(
            409,
            f"Stale policy version v{in_ver} < current v{policy['version']}",
        )

    eff_sync = bool(allow_child_sync)
    eff_edit = bool(allow_child_edit) or eff_sync
    policy = {
        "version": in_ver,
        "updatedAt": float(updated_at or time.time()),
        "authority": {
            "role": "managed",
            "managedBy": clean_hub,
            "managedBySecretHash": tok_hash,
            "allowChildEdit": eff_edit,
            "allowChildSync": eff_sync,
            "sourceHubId": clean_hub,
            "syncedAt": time.time(),
        },
        "defaults": _sanitize_defaults(defaults),
    }
    _write_policy(policy, home)
    return _public_view(policy, local_auth)


def release_authority_from_hub(
    *,
    hub_id: str,
    sync_token: str,
    home: Path | None = None,
) -> dict[str, Any]:
    """Release a managed node back to standalone hub role (matching Hub secret required)."""
    clean_hub = str(hub_id or "").strip()
    clean_tok = str(sync_token or "").strip()
    if not clean_hub or not clean_tok:
        raise LaunchDefaultsError(403, "Missing hubId or syncToken")

    local_auth = _load_or_create_authority(home)
    policy = _normalize_policy(_read_raw_policy(home), local_auth["hubId"])
    auth = policy["authority"]
    bound_hub = auth["managedBy"]
    bound_hash = auth["managedBySecretHash"]

    if bound_hub:
        tok_hash = _sha256_hex(clean_tok)
        if (
            bound_hub != clean_hub
            or not bound_hash
            or not hmac.compare_digest(bound_hash, tok_hash)
        ):
            raise LaunchDefaultsError(
                403,
                f"Node is managed by Hub {bound_hub}. Rejecting release from {clean_hub}.",
            )
        policy["authority"] = {
            "role": "hub",
            "managedBy": None,
            "managedBySecretHash": None,
            "allowChildEdit": False,
            "allowChildSync": False,
            "sourceHubId": clean_hub,
            "syncedAt": time.time(),
        }
        _write_policy(policy, home)
    return _public_view(policy, local_auth)


def _post_peer_hub_json(
    url: str,
    token: str,
    api_path: str,
    payload: dict[str, Any],
    timeout: float = 6.0,
) -> dict[str, Any]:
    base = url.rstrip("/")
    headers = {
        "Accept": "application/json",
        "Content-Type": "application/json",
    }
    if token:
        headers["Authorization"] = f"token {token}"
    req = urllib.request.Request(
        f"{base}{api_path}",
        data=json.dumps(payload).encode("utf-8"),
        headers=headers,
        method="POST",
    )
    with _NO_REDIRECT_OPENER.open(req, timeout=timeout) as resp:
        raw = resp.read().decode("utf-8", errors="replace")
        return json.loads(raw) if raw else {}


def _is_http_404_or_405(err: Exception) -> bool:
    return isinstance(err, urllib.error.HTTPError) and err.code in (404, 405)


def _is_http_403_or_409(err: Exception) -> tuple[bool, int, str]:
    if isinstance(err, urllib.error.HTTPError) and err.code in (403, 409):
        detail = ""
        try:
            raw = err.read().decode("utf-8", errors="replace")
            data = json.loads(raw)
            detail = str(data.get("error") or "")
        except Exception:
            detail = str(err.reason or err)
        return True, err.code, detail
    return False, 0, ""


async def sync_defaults_to_network(
    settings: dict[str, Any],
    *,
    node_ids: list[str] | None = None,
    force: bool = False,
    home: Path | None = None,
) -> dict[str, Any]:
    """Broadcast global harness launch defaults from Hub/Router to all connected nodes & peers."""
    local_auth = _load_or_create_authority(home)
    policy = _normalize_policy(_read_raw_policy(home), local_auth["hubId"])
    auth = policy["authority"]

    can_sync = auth["role"] == "hub" or bool(auth["allowChildSync"])
    if not can_sync:
        raise LaunchDefaultsError(
            403,
            f"Only the Router/Hub ({auth['managedBy']}) can sync global defaults across the network "
            "unless the Hub enables child sync permission.",
        )

    # Ensure version is >= 1 before broadcasting.
    if policy["version"] < 1:
        policy["version"] = 1
        policy["updatedAt"] = time.time()
        _write_policy(policy, home)

    push_payload = {
        "action": "apply_from_hub",
        "hubId": local_auth["hubId"],
        "syncToken": local_auth["syncSecret"],
        "version": policy["version"],
        "updatedAt": policy["updatedAt"],
        "defaults": policy["defaults"],
        "allowChildEdit": bool(auth["allowChildEdit"]),
        "allowChildSync": bool(auth["allowChildSync"]),
        "force": bool(force),
    }

    from .agent_router_handler import get_agent_router
    from .node_ws_tunnel import get_node_ws_manager
    from .remote_nodes_handler import get_remote_node_registry

    registry = get_remote_node_registry(settings)
    ws_mgr = get_node_ws_manager(settings)
    router = get_agent_router(settings)

    target_filter = {s.strip() for s in (node_ids or []) if str(s).strip()}
    results: list[dict[str, Any]] = []

    remote_nodes = registry.list_nodes()
    for node in remote_nodes:
        nid = str(node.get("id") or "").strip()
        if not nid or (target_filter and nid not in target_filter):
            continue
        name = str(node.get("name") or nid)
        ch = ws_mgr.get_channel(nid)
        transport = str(getattr(ch, "transport", "") or node.get("transport") or "http")
        result = await _sync_single_remote_node(
            settings,
            registry,
            node,
            nid,
            name,
            transport,
            ch,
            push_payload,
        )
        results.append(result)

    # Also push to federated peer Hubs (kind == "hub").
    for peer in router.list_peers():
        if peer.get("kind") != "hub":
            continue
        pid = f"peer:{peer.get('id')}"
        if target_filter and pid not in target_filter and str(peer.get("id")) not in target_filter:
            continue
        pname = str(peer.get("name") or peer.get("id") or pid)
        try:
            res = await asyncio.to_thread(
                _post_peer_hub_json,
                str(peer.get("url") or ""),
                str(peer.get("token") or ""),
                launch_defaults_path,
                push_payload,
                6.0,
            )
            if isinstance(res, dict) and res.get("ok"):
                results.append(
                    {
                        "nodeId": pid,
                        "name": pname,
                        "kind": "peer",
                        "status": "synced",
                        "method": "peer-http",
                        "version": policy["version"],
                        "message": f"Synced v{policy['version']}",
                    }
                )
            else:
                results.append(
                    {
                        "nodeId": pid,
                        "name": pname,
                        "kind": "peer",
                        "status": "error",
                        "method": "peer-http",
                        "message": str((res or {}).get("error") or "Peer rejected update"),
                    }
                )
        except Exception as err:
            is_deny, code, detail = _is_http_403_or_409(err)
            if is_deny:
                results.append(
                    {
                        "nodeId": pid,
                        "name": pname,
                        "kind": "peer",
                        "status": "denied" if code == 403 else "stale",
                        "method": "peer-http",
                        "message": detail or f"HTTP {code}",
                    }
                )
            else:
                results.append(
                    {
                        "nodeId": pid,
                        "name": pname,
                        "kind": "peer",
                        "status": "offline",
                        "method": "peer-http",
                        "message": str(err)[:160],
                    }
                )

    _save_last_sync(results, home)
    view = _public_view(policy, _load_or_create_authority(home))
    synced_count = sum(1 for r in results if r.get("status") == "synced")
    return {
        **view,
        "syncResults": results,
        "syncedCount": synced_count,
        "totalTargets": len(results),
    }


async def _sync_single_remote_node(
    settings: dict[str, Any],
    registry: Any,
    node: dict[str, Any],
    nid: str,
    name: str,
    transport: str,
    ch: Any,
    push_payload: dict[str, Any],
) -> dict[str, Any]:
    ver = push_payload["version"]
    is_vanilla = registry.get_node_flavor(nid) == "vanilla"

    # 1. Direct HTTP API path (works for OrbitTerm >= v0.10 over http or ws-forward).
    if transport != "ws-tunnel" and not is_vanilla:
        try:
            res = await asyncio.to_thread(
                registry.request_json,
                node,
                "POST",
                launch_defaults_path,
                push_payload,
                6.0,
            )
            if isinstance(res, dict) and res.get("ok"):
                return {
                    "nodeId": nid,
                    "name": name,
                    "kind": "node",
                    "status": "synced",
                    "method": "http-api",
                    "version": ver,
                    "message": f"Synced v{ver}",
                }
            return {
                "nodeId": nid,
                "name": name,
                "kind": "node",
                "status": "error",
                "method": "http-api",
                "message": str((res or {}).get("error") or "Rejected"),
            }
        except Exception as err:
            is_deny, code, detail = _is_http_403_or_409(err)
            if is_deny:
                return {
                    "nodeId": nid,
                    "name": name,
                    "kind": "node",
                    "status": "denied" if code == 403 else "stale",
                    "method": "http-api",
                    "message": detail or f"HTTP {code}",
                }
            if not _is_http_404_or_405(err) and ch is None:
                return {
                    "nodeId": nid,
                    "name": name,
                    "kind": "node",
                    "status": "offline",
                    "method": "http-api",
                    "message": str(err)[:160],
                }

    # 2. Fallback: secure temp-file payload via Contents API + ws-tunnel / exec
    #    (supports reverse WS tunnels, OrbitTerm v0.9.0 nodes, and stock Jupyter).
    try:
        script_payload = {"mode": "apply", **{k: v for k, v in push_payload.items() if k != "action"}}
        res = await _run_secure_remote_payload(
            settings,
            nid,
            script_payload,
            script=_REMOTE_APPLY_DEFAULTS_SCRIPT,
            timeout=12.0,
        )
        if isinstance(res, dict) and res.get("ok"):
            return {
                "nodeId": nid,
                "name": name,
                "kind": "node",
                "status": "synced",
                "method": "file-sync",
                "version": ver,
                "message": f"Synced v{ver} (file)",
            }
        code = int((res or {}).get("status") or 0)
        return {
            "nodeId": nid,
            "name": name,
            "kind": "node",
            "status": "denied" if code == 403 else ("stale" if code == 409 else "error"),
            "method": "file-sync",
            "message": str((res or {}).get("error") or "Remote apply failed")[:160],
        }
    except Exception as err:
        return {
            "nodeId": nid,
            "name": name,
            "kind": "node",
            "status": "offline",
            "method": "file-sync",
            "message": str(err)[:160],
        }


async def release_remote_node_authority(
    settings: dict[str, Any],
    node_id: str,
    home: Path | None = None,
) -> dict[str, Any]:
    """Release a child node back to standalone hub role (only callable by its controlling Hub)."""
    local_auth = _load_or_create_authority(home)
    policy = _normalize_policy(_read_raw_policy(home), local_auth["hubId"])
    if policy["authority"]["role"] != "hub":
        raise LaunchDefaultsError(
            403,
            f"Only the Router/Hub ({policy['authority']['managedBy']}) can release child nodes.",
        )

    nid = (node_id or "").strip()
    if not nid:
        raise LaunchDefaultsError(400, "nodeId is required")

    payload = {
        "action": "release_from_hub",
        "hubId": local_auth["hubId"],
        "syncToken": local_auth["syncSecret"],
    }

    if nid.startswith("peer:"):
        from .agent_router_handler import get_agent_router

        raw_pid = nid[len("peer:") :]
        peer = next(
            (p for p in get_agent_router(settings).list_peers() if str(p.get("id")) == raw_pid),
            None,
        )
        if not peer or peer.get("kind") != "hub":
            raise LaunchDefaultsError(404, f"Peer hub not found: {nid}")
        res = await asyncio.to_thread(
            _post_peer_hub_json,
            str(peer.get("url") or ""),
            str(peer.get("token") or ""),
            launch_defaults_path,
            payload,
            6.0,
        )
        return {"ok": bool(res.get("ok")), "nodeId": nid, "released": True}

    from .node_ws_tunnel import get_node_ws_manager
    from .remote_nodes_handler import get_remote_node_registry

    registry = get_remote_node_registry(settings)
    ws_mgr = get_node_ws_manager(settings)
    node = registry.get_node(nid)
    ch = ws_mgr.get_channel(nid)
    if node is None and ch is None:
        raise LaunchDefaultsError(404, f"Remote node not found: {nid}")

    if node is not None and (ch is None or getattr(ch, "transport", "") != "ws-tunnel") and registry.get_node_flavor(nid) != "vanilla":
        try:
            res = await asyncio.to_thread(
                registry.request_json,
                node,
                "POST",
                launch_defaults_path,
                payload,
                6.0,
            )
            if isinstance(res, dict) and res.get("ok"):
                return {"ok": True, "nodeId": nid, "released": True, "method": "http-api"}
        except Exception as err:
            if not _is_http_404_or_405(err):
                is_deny, code, detail = _is_http_403_or_409(err)
                if is_deny:
                    raise LaunchDefaultsError(code, detail or f"HTTP {code}") from err

    res = await _run_secure_remote_payload(
        settings,
        nid,
        {"mode": "release", "hubId": local_auth["hubId"], "syncToken": local_auth["syncSecret"]},
        script=_REMOTE_APPLY_DEFAULTS_SCRIPT,
        timeout=12.0,
    )
    if not (isinstance(res, dict) and res.get("ok")):
        code = int((res or {}).get("status") or 502)
        raise LaunchDefaultsError(code, str((res or {}).get("error") or "Failed to release node"))
    return {"ok": True, "nodeId": nid, "released": bool(res.get("released", True)), "method": "file-sync"}


class LaunchDefaultsHandler(APIHandler):
    """GET/POST global per-harness launch defaults and Router/Hub network sync."""

    auth_resource = "terminals"

    @web.authenticated
    @authorized
    async def get(self) -> None:
        data = await asyncio.to_thread(get_launch_defaults)
        self.finish(json.dumps(data, ensure_ascii=False))

    @web.authenticated
    @authorized
    async def post(self) -> None:
        body = self.get_json_body() or {}
        action = str(body.get("action") or "save").strip().lower()
        try:
            if action == "save":
                res = await asyncio.to_thread(
                    save_launch_defaults,
                    defaults=body.get("defaults") if isinstance(body.get("defaults"), dict) else None,
                    allow_child_edit=body.get("allowChildEdit")
                    if "allowChildEdit" in body
                    else None,
                    allow_child_sync=body.get("allowChildSync")
                    if "allowChildSync" in body
                    else None,
                )
                self.finish(json.dumps(res, ensure_ascii=False))
                return
            if action == "reset":
                res = await asyncio.to_thread(reset_launch_defaults)
                self.finish(json.dumps(res, ensure_ascii=False))
                return
            if action == "sync":
                raw_ids = body.get("nodeIds")
                node_ids = [str(x) for x in raw_ids] if isinstance(raw_ids, list) else None
                res = await sync_defaults_to_network(
                    self.settings,
                    node_ids=node_ids,
                    force=bool(body.get("force", False)),
                )
                self.finish(json.dumps(res, ensure_ascii=False))
                return
            if action == "apply_from_hub":
                res = await asyncio.to_thread(
                    apply_policy_from_hub,
                    hub_id=str(body.get("hubId") or ""),
                    sync_token=str(body.get("syncToken") or ""),
                    version=int(body.get("version") or 1),
                    defaults=body.get("defaults") if isinstance(body.get("defaults"), dict) else {},
                    allow_child_edit=bool(body.get("allowChildEdit", False)),
                    allow_child_sync=bool(body.get("allowChildSync", False)),
                    updated_at=float(body["updatedAt"]) if body.get("updatedAt") is not None else None,
                    force=bool(body.get("force", False)),
                )
                self.finish(json.dumps(res, ensure_ascii=False))
                return
            if action == "release_from_hub":
                res = await asyncio.to_thread(
                    release_authority_from_hub,
                    hub_id=str(body.get("hubId") or ""),
                    sync_token=str(body.get("syncToken") or ""),
                )
                self.finish(json.dumps(res, ensure_ascii=False))
                return
            if action == "release_node":
                res = await release_remote_node_authority(
                    self.settings,
                    str(body.get("nodeId") or ""),
                )
                self.finish(json.dumps(res, ensure_ascii=False))
                return
            self.set_status(400)
            self.finish(json.dumps({"ok": False, "error": f"Unknown action: {action}"}))
        except LaunchDefaultsError as err:
            self.set_status(err.status_code)
            self.finish(json.dumps({"ok": False, "error": err.message}))
        except ValueError as err:
            self.set_status(400)
            self.finish(json.dumps({"ok": False, "error": str(err)}))
        except Exception as err:
            self.set_status(502)
            self.finish(json.dumps({"ok": False, "error": str(err)}))
