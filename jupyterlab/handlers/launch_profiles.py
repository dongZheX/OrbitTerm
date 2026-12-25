# Copyright (c) Jupyter Development Team.
# Distributed under the terms of the Modified BSD License.
"""Reusable Custom Launch Profiles for OrbitTerm terminals & AI coding agents.

Stored in ~/.orbitterm/launch-profiles.json (mode 0600) and runnable on either
the local Hub or any connected remote cluster / Jupyter node in 1 click.
"""

from __future__ import annotations

import asyncio
import json
import re
import shlex
import time
from pathlib import Path
from typing import Any

from jupyter_server.auth.decorator import authorized
from jupyter_server.base.handlers import APIHandler
from tornado import web

from .agent_config import _atomic_write_text

launch_profiles_path = r"/lab/api/launch-profiles"

_BUILTIN_PROFILES: list[dict[str, Any]] = [
    {
        "id": "builtin-claude-direct",
        "name": "Claude Code (Bypass Proxy)",
        "harness": "claude",
        "command": "claude",
        "cwd": "",
        "alias": "",
        "proxyMode": "direct",
        "proxyUrl": "",
        "env": {},
        "builtin": True,
        "description": "Unsets inherited http_proxy/https_proxy before launching Claude Code",
    },
    {
        "id": "builtin-claude-yolo",
        "name": "Claude Code (Auto-Approve)",
        "harness": "claude",
        "command": "claude --dangerously-skip-permissions",
        "cwd": "",
        "alias": "",
        "proxyMode": "inherit",
        "proxyUrl": "",
        "env": {},
        "builtin": True,
        "description": "Launch Claude Code in autonomous mode",
    },
    {
        "id": "builtin-codex-auto",
        "name": "Codex (Full Auto)",
        "harness": "codex",
        "command": "codex --full-auto",
        "cwd": "",
        "alias": "",
        "proxyMode": "inherit",
        "proxyUrl": "",
        "env": {},
        "builtin": True,
        "description": "Launch OpenAI Codex CLI in full-auto workspace mode",
    },
    {
        "id": "builtin-agy",
        "name": "Antigravity (agy)",
        "harness": "agy",
        "command": "agy",
        "cwd": "",
        "alias": "",
        "proxyMode": "inherit",
        "proxyUrl": "",
        "env": {},
        "builtin": True,
        "description": "Launch Antigravity CLI agent",
    },
    {
        "id": "builtin-gpu-watch",
        "name": "GPU Monitor",
        "harness": "shell",
        "command": "nvidia-smi -l 2",
        "cwd": "",
        "alias": "@gpu/watch",
        "proxyMode": "inherit",
        "proxyUrl": "",
        "env": {},
        "builtin": True,
        "description": "Live 2-second GPU telemetry monitor",
    },
]


def _profiles_file(home: Path | None = None) -> Path:
    return (home or Path.home()) / ".orbitterm" / "launch-profiles.json"


def _sanitize_profile(raw: dict[str, Any]) -> dict[str, Any]:
    name = str(raw.get("name") or "").strip()
    if not name:
        raise ValueError("Launch profile name is required")
    raw_id = str(raw.get("id") or "").strip()
    pid = re.sub(r"[^a-zA-Z0-9._-]+", "-", raw_id or name.lower()).strip("-")[:64]
    if not pid:
        pid = f"prof-{int(time.time())}"
    harness = re.sub(r"[^a-z0-9_-]+", "", str(raw.get("harness") or "shell").strip().lower()) or "shell"
    proxy_mode = str(raw.get("proxyMode") or "inherit").strip().lower()
    if proxy_mode not in ("inherit", "direct", "custom"):
        proxy_mode = "inherit"
    raw_env = raw.get("env")
    env_clean: dict[str, str] = {}
    if isinstance(raw_env, dict):
        for k, v in raw_env.items():
            ks = str(k).strip()
            if re.match(r"^[A-Za-z_][A-Za-z0-9_]*$", ks):
                env_clean[ks] = str(v)
    return {
        "id": pid,
        "name": name[:80],
        "harness": harness,
        "command": str(raw.get("command") or "").strip(),
        "cwd": str(raw.get("cwd") or "").strip(),
        "alias": str(raw.get("alias") or "").strip(),
        "proxyMode": proxy_mode,
        "proxyPresetId": str(raw.get("proxyPresetId") or "").strip(),
        "proxyUrl": str(raw.get("proxyUrl") or "").strip(),
        "env": env_clean,
        "nodeScope": str(raw.get("nodeScope") or "any").strip() or "any",
        "description": str(raw.get("description") or "").strip()[:160],
        "builtin": False,
        "updatedAt": time.time(),
    }


def _load_custom_profiles(home: Path | None = None) -> list[dict[str, Any]]:
    p = _profiles_file(home)
    if not p.is_file():
        return []
    try:
        data = json.loads(p.read_text(encoding="utf-8"))
        if isinstance(data, list):
            return [x for x in data if isinstance(x, dict) and x.get("id") and x.get("name")]
    except Exception:
        pass
    return []


def list_launch_profiles(home: Path | None = None) -> list[dict[str, Any]]:
    """Return user's saved launch profiles first, followed by built-in starter presets."""
    custom = _load_custom_profiles(home)
    custom_ids = {c["id"] for c in custom}
    builtins = [b for b in _BUILTIN_PROFILES if b["id"] not in custom_ids]
    return custom + builtins


def save_launch_profile(
    profile_data: dict[str, Any],
    home: Path | None = None,
) -> tuple[dict[str, Any], list[dict[str, Any]]]:
    entry = _sanitize_profile(profile_data)
    custom = _load_custom_profiles(home)
    custom = [c for c in custom if c.get("id") != entry["id"]]
    custom.insert(0, entry)
    custom = custom[:50]
    _atomic_write_text(
        _profiles_file(home),
        json.dumps(custom, indent=2, ensure_ascii=False) + "\n",
        mode=0o600,
    )
    return entry, list_launch_profiles(home)


def delete_launch_profile(
    profile_id: str,
    home: Path | None = None,
) -> list[dict[str, Any]]:
    pid = profile_id.strip()
    custom = [c for c in _load_custom_profiles(home) if c.get("id") != pid]
    _atomic_write_text(
        _profiles_file(home),
        json.dumps(custom, indent=2, ensure_ascii=False) + "\n",
        mode=0o600,
    )
    return list_launch_profiles(home)


def build_launch_command(profile: dict[str, Any]) -> str:
    """Compile proxyMode, custom env vars, and command into a single shell launch line."""
    parts: list[str] = []
    proxy_mode = str(profile.get("proxyMode") or "inherit").strip().lower()
    proxy_url = str(profile.get("proxyUrl") or "").strip()
    proxy_preset_id = str(profile.get("proxyPresetId") or "").strip()

    if proxy_mode == "custom" and proxy_preset_id and not proxy_url:
        from .agent_proxy import load_proxy_presets

        found = next((p for p in load_proxy_presets() if p.get("id") == proxy_preset_id), None)
        if found:
            proxy_url = str(found.get("httpsProxy") or found.get("httpProxy") or "").strip()

    if proxy_mode == "direct":
        parts.append("unset HTTP_PROXY HTTPS_PROXY ALL_PROXY http_proxy https_proxy all_proxy")
    elif proxy_mode == "custom" and proxy_url:
        norm = proxy_url if "://" in proxy_url else f"http://{proxy_url}"
        q = shlex.quote(norm)
        parts.append(f"export HTTP_PROXY={q} HTTPS_PROXY={q} http_proxy={q} https_proxy={q}")

    env_map = profile.get("env")
    if isinstance(env_map, dict) and env_map:
        exports: list[str] = []
        for k, v in env_map.items():
            ks = str(k).strip()
            if re.match(r"^[A-Za-z_][A-Za-z0-9_]*$", ks):
                exports.append(f"{ks}={shlex.quote(str(v))}")
        if exports:
            parts.append("export " + " ".join(exports))

    cmd = str(profile.get("command") or "").strip()
    if cmd:
        parts.append(cmd)

    return " && ".join(parts)


class LaunchProfilesHandler(APIHandler):
    """CRUD & 1-click launch for reusable custom terminal/agent launch profiles."""

    auth_resource = "terminals"

    @web.authenticated
    @authorized
    async def get(self) -> None:
        profiles = await asyncio.to_thread(list_launch_profiles)
        self.finish(json.dumps({"ok": True, "profiles": profiles}, ensure_ascii=False))

    @web.authenticated
    @authorized
    async def post(self) -> None:
        body = self.get_json_body() or {}
        action = str(body.get("action") or "save").strip().lower()
        try:
            if action == "save":
                prof_in = body.get("profile") if isinstance(body.get("profile"), dict) else body
                entry, profiles = await asyncio.to_thread(save_launch_profile, prof_in)
                self.finish(
                    json.dumps(
                        {"ok": True, "profile": entry, "profiles": profiles},
                        ensure_ascii=False,
                    )
                )
                return
            if action == "delete":
                pid = str(body.get("id") or body.get("profileId") or "").strip()
                profiles = await asyncio.to_thread(delete_launch_profile, pid)
                self.finish(json.dumps({"ok": True, "profiles": profiles}, ensure_ascii=False))
                return
            if action == "launch":
                from .jupyter_control import create_terminal_any

                node_id = str(body.get("node") or "local").strip() or "local"
                pid = str(body.get("id") or body.get("profileId") or "").strip()
                profile = body.get("profile") if isinstance(body.get("profile"), dict) else None
                if profile is None:
                    all_p = await asyncio.to_thread(list_launch_profiles)
                    profile = next((p for p in all_p if p.get("id") == pid), None)
                if not isinstance(profile, dict):
                    raise ValueError(f"Launch profile not found: {pid}")
                compiled_cmd = build_launch_command(profile)
                cwd = str(body.get("cwd") or profile.get("cwd") or "").strip() or None
                alias = str(body.get("alias") or profile.get("alias") or "").strip() or None
                created = await create_terminal_any(
                    self.settings,
                    node=node_id,
                    cwd=cwd,
                    command=compiled_cmd or None,
                    alias=alias,
                )
                created["compiledCommand"] = compiled_cmd
                created["profileId"] = profile.get("id")
                self.finish(json.dumps(created, ensure_ascii=False))
                return
            self.set_status(400)
            self.finish(json.dumps({"ok": False, "error": f"Unknown action: {action}"}))
        except ValueError as err:
            self.set_status(400)
            self.finish(json.dumps({"ok": False, "error": str(err)}))
        except web.HTTPError as err:
            self.set_status(err.status_code)
            self.finish(json.dumps({"ok": False, "error": err.reason or str(err)}))
        except Exception as err:
            self.set_status(502)
            self.finish(json.dumps({"ok": False, "error": str(err)}))
