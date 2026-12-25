# Copyright (c) Jupyter Development Team.
# Distributed under the terms of the Modified BSD License.
"""Host-independent Shared Resource Library for OrbitTerm Agent Studio.

Stores reusable LLM Gateways (~/.orbitterm/gateway-presets.json, mode 0600)
and exposes a unified API for managing & applying global Proxies, Gateways,
Accounts, and Launch Profiles to any machine (local Hub or any remote node).
"""

from __future__ import annotations

import asyncio
import json
import re
import time
from pathlib import Path
from typing import Any

from jupyter_server.auth.decorator import authorized
from jupyter_server.base.handlers import APIHandler
from tornado import web

from .agent_config import (
    _atomic_write_text,
    activate_profile_on_node,
    configure_agent_on_node,
    list_account_profiles,
)
from .agent_doctor import invalidate_remote_doctor_cache, mask_secret
from .agent_proxy import (
    apply_proxy_on_node,
    discover_local_proxy_ports,
    load_proxy_presets,
)
from .launch_profiles import list_launch_profiles

agent_resources_path = r"/lab/api/agent-resources"
agent_gateways_path = r"/lab/api/agent-resources/gateways"

_CONFIGURABLE_AGENTS = ("claude", "codex", "opencode", "gemini", "aider")


def _gateways_file(home: Path | None = None) -> Path:
    return (home or Path.home()) / ".orbitterm" / "gateway-presets.json"


def _load_raw_gateways(home: Path | None = None) -> list[dict[str, Any]]:
    p = _gateways_file(home)
    if not p.is_file():
        return []
    try:
        data = json.loads(p.read_text(encoding="utf-8"))
        if isinstance(data, list):
            return [x for x in data if isinstance(x, dict) and x.get("id") and x.get("name")]
    except Exception:
        pass
    return []


def _redact_gateway(raw: dict[str, Any]) -> dict[str, Any]:
    key = str(raw.get("apiKey") or "")
    return {
        "id": str(raw.get("id") or ""),
        "name": str(raw.get("name") or ""),
        "baseUrl": str(raw.get("baseUrl") or ""),
        "maskedKey": mask_secret(key) if key else "",
        "hasKey": bool(key),
        "model": str(raw.get("model") or ""),
        "providerName": str(raw.get("providerName") or "oneapi"),
        "agents": [
            str(a)
            for a in (raw.get("agents") or ["claude", "codex"])
            if str(a) in _CONFIGURABLE_AGENTS
        ]
        or ["claude", "codex"],
        "clearApiKeyHelper": bool(raw.get("clearApiKeyHelper", False)),
        "updatedAt": raw.get("updatedAt"),
    }


def list_gateway_presets(home: Path | None = None) -> list[dict[str, Any]]:
    """Return strictly redacted reusable gateway presets (never raw API keys)."""
    return [_redact_gateway(g) for g in _load_raw_gateways(home)]


def get_raw_gateway_preset(
    gateway_id: str, home: Path | None = None
) -> dict[str, Any] | None:
    gid = gateway_id.strip()
    for g in _load_raw_gateways(home):
        if str(g.get("id") or "") == gid:
            return g
    return None


def save_gateway_preset(
    payload: dict[str, Any], home: Path | None = None
) -> tuple[dict[str, Any], list[dict[str, Any]]]:
    name = str(payload.get("name") or "").strip()
    base_url = str(payload.get("baseUrl") or "").strip().rstrip("/")
    if not name:
        name = re.sub(r"^https?://", "", base_url).split("/")[0] or "Gateway"
    if not base_url:
        raise ValueError("Gateway Base URL is required")

    raw_id = str(payload.get("id") or "").strip()
    gid = re.sub(r"[^a-zA-Z0-9._-]+", "-", raw_id or name.lower()).strip("-")[:64]
    if not gid:
        gid = f"gw-{int(time.time())}"

    existing_list = _load_raw_gateways(home)
    existing = next((g for g in existing_list if g.get("id") == gid), None)
    new_key = str(payload.get("apiKey") or "").strip()
    # Preserve stored key if user edits metadata without re-entering the secret
    effective_key = new_key if new_key else str((existing or {}).get("apiKey") or "")

    raw_agents = payload.get("agents")
    agents = (
        [str(a).strip().lower() for a in raw_agents if str(a).strip().lower() in _CONFIGURABLE_AGENTS]
        if isinstance(raw_agents, list)
        else ["claude", "codex"]
    )
    if not agents:
        agents = ["claude", "codex"]

    entry = {
        "id": gid,
        "name": name[:80],
        "baseUrl": base_url,
        "apiKey": effective_key,
        "model": str(payload.get("model") or "").strip(),
        "providerName": str(payload.get("providerName") or "oneapi").strip() or "oneapi",
        "agents": agents,
        "clearApiKeyHelper": bool(payload.get("clearApiKeyHelper", False)),
        "updatedAt": time.time(),
    }
    updated = [g for g in existing_list if g.get("id") != gid]
    updated.insert(0, entry)
    updated = updated[:30]
    _atomic_write_text(
        _gateways_file(home),
        json.dumps(updated, indent=2, ensure_ascii=False) + "\n",
        mode=0o600,
    )
    return _redact_gateway(entry), list_gateway_presets(home)


def delete_gateway_preset(
    gateway_id: str, home: Path | None = None
) -> list[dict[str, Any]]:
    gid = gateway_id.strip()
    updated = [g for g in _load_raw_gateways(home) if g.get("id") != gid]
    _atomic_write_text(
        _gateways_file(home),
        json.dumps(updated, indent=2, ensure_ascii=False) + "\n",
        mode=0o600,
    )
    return list_gateway_presets(home)


def _redact_proxy_preset(p: dict[str, Any]) -> dict[str, Any]:
    """Return UI-safe proxy preset without exposing raw basic-auth password."""
    return {
        "id": str(p.get("id") or ""),
        "name": str(p.get("name") or ""),
        "displayUrl": str(p.get("displayUrl") or p.get("httpsProxy") or ""),
        "noProxy": str(p.get("noProxy") or ""),
        "savedAt": p.get("savedAt"),
    }


def get_shared_resources_snapshot(home: Path | None = None) -> dict[str, Any]:
    """Unified snapshot of all host-independent shared resources."""
    return {
        "ok": True,
        "proxies": [_redact_proxy_preset(p) for p in load_proxy_presets(home)],
        "discoveredLocalPorts": discover_local_proxy_ports(),
        "gateways": list_gateway_presets(home),
        "accounts": list_account_profiles(home),
        "launchProfiles": list_launch_profiles(home),
    }


async def apply_gateway_to_nodes(
    settings: dict[str, Any],
    *,
    gateway_id: str,
    nodes: list[str],
    agents_override: list[str] | None = None,
) -> dict[str, Any]:
    """Apply a stored global Gateway preset to one or more hosts without exposing raw secrets."""
    raw = await asyncio.to_thread(get_raw_gateway_preset, gateway_id)
    if not raw:
        raise ValueError(f"Gateway preset not found: {gateway_id}")
    targets = [n.strip() for n in nodes if isinstance(n, str) and n.strip()] or ["local"]
    agents = agents_override or raw.get("agents") or ["claude", "codex"]

    results: list[dict[str, Any]] = []
    for nid in targets:
        try:
            r = await configure_agent_on_node(
                settings,
                node_id=nid,
                agents=agents,
                base_url=str(raw.get("baseUrl") or ""),
                api_key=str(raw.get("apiKey") or ""),
                model=str(raw.get("model") or ""),
                provider_name=str(raw.get("providerName") or "oneapi"),
                clear_api_key_helper=bool(raw.get("clearApiKeyHelper", False)),
            )
            if nid != "local":
                invalidate_remote_doctor_cache(nid)
            results.append({"node": nid, "ok": bool(r.get("ok", True)), "configured": r.get("configured", [])})
        except Exception as err:
            results.append({"node": nid, "ok": False, "error": str(err)})
    return {
        "ok": all(r["ok"] for r in results),
        "gatewayId": gateway_id,
        "results": results,
    }


async def apply_proxy_preset_to_nodes(
    settings: dict[str, Any],
    *,
    nodes: list[str],
    mode: str = "proxy",
    preset_id: str = "",
    http_proxy: str = "",
    https_proxy: str = "",
    all_proxy: str = "",
    no_proxy: str = "",
    apply_to_shell: bool = True,
    apply_to_claude: bool = True,
) -> dict[str, Any]:
    """Apply a global Proxy preset (resolved server-side) or direct bypass to one or more hosts."""
    hp, hsp, ap, np = http_proxy, https_proxy, all_proxy, no_proxy
    if mode == "proxy" and preset_id:
        presets = await asyncio.to_thread(load_proxy_presets)
        found = next((p for p in presets if p.get("id") == preset_id), None)
        if not found:
            raise ValueError(f"Proxy preset not found: {preset_id}")
        hp = str(found.get("httpProxy") or found.get("httpsProxy") or "")
        hsp = str(found.get("httpsProxy") or hp)
        ap = str(found.get("allProxy") or "")
        np = np or str(found.get("noProxy") or "")

    targets = [n.strip() for n in nodes if isinstance(n, str) and n.strip()] or ["local"]
    results: list[dict[str, Any]] = []
    for nid in targets:
        try:
            r = await apply_proxy_on_node(
                settings,
                node_id=nid,
                mode=mode,
                http_proxy=hp,
                https_proxy=hsp,
                all_proxy=ap,
                no_proxy=np,
                apply_to_shell=apply_to_shell,
                apply_to_claude=apply_to_claude,
            )
            results.append({"node": nid, "ok": bool(r.get("ok", True)), "mode": r.get("mode")})
        except Exception as err:
            results.append({"node": nid, "ok": False, "error": str(err)})
    return {"ok": all(r["ok"] for r in results), "mode": mode, "results": results}


async def apply_account_to_nodes(
    settings: dict[str, Any],
    *,
    agent_id: str,
    profile_name: str,
    nodes: list[str],
) -> dict[str, Any]:
    """Push a saved global Account profile to one or more hosts (preserving OrbitTerm MCP)."""
    targets = [n.strip() for n in nodes if isinstance(n, str) and n.strip()] or ["local"]
    results: list[dict[str, Any]] = []
    for nid in targets:
        try:
            r = await activate_profile_on_node(
                settings,
                agent_id=agent_id,
                profile_name=profile_name,
                node_id=nid,
            )
            if nid != "local":
                invalidate_remote_doctor_cache(nid)
            entry_res: dict[str, Any] = {
                "node": nid,
                "ok": bool(r.get("ok", True)),
                "writtenFiles": r.get("writtenFiles", []),
            }
            if r.get("strippedOAuth"):
                entry_res["strippedOAuth"] = r["strippedOAuth"]
            results.append(entry_res)
        except Exception as err:
            results.append({"node": nid, "ok": False, "error": str(err)})
    return {
        "ok": all(r["ok"] for r in results),
        "profileId": f"{agent_id}/{profile_name}",
        "results": results,
    }


class AgentResourcesHandler(APIHandler):
    """Unified host-independent Shared Resource Library (Proxies, Gateways, Accounts, Launch Profiles)."""

    auth_resource = "terminals"

    @web.authenticated
    @authorized
    async def get(self) -> None:
        snap = await asyncio.to_thread(get_shared_resources_snapshot)
        self.finish(json.dumps(snap, ensure_ascii=False))

    @web.authenticated
    @authorized
    async def post(self) -> None:
        body = self.get_json_body() or {}
        action = str(body.get("action") or "").strip().lower()
        raw_nodes = body.get("nodes")
        nodes = (
            [str(n) for n in raw_nodes if isinstance(n, str)]
            if isinstance(raw_nodes, list) and raw_nodes
            else [str(body.get("node") or "local")]
        )
        try:
            if action == "apply_proxy":
                res = await apply_proxy_preset_to_nodes(
                    self.settings,
                    nodes=nodes,
                    mode=str(body.get("mode") or "proxy"),
                    preset_id=str(body.get("presetId") or ""),
                    http_proxy=str(body.get("httpProxy") or ""),
                    https_proxy=str(body.get("httpsProxy") or ""),
                    all_proxy=str(body.get("allProxy") or ""),
                    no_proxy=str(body.get("noProxy") or ""),
                    apply_to_shell=bool(body.get("applyToShell", True)),
                    apply_to_claude=bool(body.get("applyToClaude", True)),
                )
            elif action == "apply_gateway":
                raw_agents = body.get("agents")
                agents_ov = (
                    [str(a) for a in raw_agents if isinstance(a, str)]
                    if isinstance(raw_agents, list) and raw_agents
                    else None
                )
                res = await apply_gateway_to_nodes(
                    self.settings,
                    gateway_id=str(body.get("gatewayId") or ""),
                    nodes=nodes,
                    agents_override=agents_ov,
                )
            elif action == "apply_account":
                res = await apply_account_to_nodes(
                    self.settings,
                    agent_id=str(body.get("agentId") or ""),
                    profile_name=str(body.get("name") or ""),
                    nodes=nodes,
                )
            else:
                self.set_status(400)
                self.finish(json.dumps({"ok": False, "error": f"Unknown action: {action}"}))
                return
            self.finish(json.dumps(res, ensure_ascii=False))
        except (ValueError, FileNotFoundError) as err:
            self.set_status(400)
            self.finish(json.dumps({"ok": False, "error": str(err)}))
        except web.HTTPError as err:
            self.set_status(err.status_code)
            self.finish(json.dumps({"ok": False, "error": err.reason or str(err)}))
        except Exception as err:
            self.set_status(502)
            self.finish(json.dumps({"ok": False, "error": str(err)}))


class AgentGatewaysHandler(APIHandler):
    """CRUD for host-independent saved LLM Gateway / Base URL presets."""

    auth_resource = "terminals"

    @web.authenticated
    @authorized
    async def get(self) -> None:
        gateways = await asyncio.to_thread(list_gateway_presets)
        self.finish(json.dumps({"ok": True, "gateways": gateways}, ensure_ascii=False))

    @web.authenticated
    @authorized
    async def post(self) -> None:
        body = self.get_json_body() or {}
        action = str(body.get("action") or "save").strip().lower()
        try:
            if action == "save":
                gw_in = body.get("gateway") if isinstance(body.get("gateway"), dict) else body
                entry, gateways = await asyncio.to_thread(save_gateway_preset, gw_in)
                self.finish(
                    json.dumps({"ok": True, "gateway": entry, "gateways": gateways}, ensure_ascii=False)
                )
                return
            if action == "delete":
                gid = str(body.get("id") or body.get("gatewayId") or "").strip()
                gateways = await asyncio.to_thread(delete_gateway_preset, gid)
                self.finish(json.dumps({"ok": True, "gateways": gateways}, ensure_ascii=False))
                return
            self.set_status(400)
            self.finish(json.dumps({"ok": False, "error": f"Unknown action: {action}"}))
        except ValueError as err:
            self.set_status(400)
            self.finish(json.dumps({"ok": False, "error": str(err)}))
        except Exception as err:
            self.set_status(502)
            self.finish(json.dumps({"ok": False, "error": str(err)}))
