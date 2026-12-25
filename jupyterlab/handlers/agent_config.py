"""Agent Base-URL configurator, endpoint tester, and Orca/Cockpit-Tools Profile Vault.

Provides:
1. Atomic `base_url` + `api_key` + `model` configuration for Claude Code,
   OpenAI Codex, OpenCode, Gemini CLI, and Aider on local or remote nodes.
2. Non-billing live endpoint verification (`GET /v1/models` or `/models`)
   with automatic loopback/RFC1918 proxy bypass.
3. Multi-Account Profile Vault (`~/.orbitterm/account-profiles`, mode 0700/0600)
   for Orca/Cockpit-Tools style 1-click account hot-swapping AND pushing saved
   profiles to remote GPU nodes while preserving OrbitTerm MCP registrations.
"""

from __future__ import annotations

import asyncio
import json
import os
import re
import secrets
import shutil
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any

from jupyter_server.auth.decorator import authorized
from jupyter_server.base.handlers import APIHandler
from tornado import web

from .agent_doctor import (
    _parse_toml_safe,
    _read_json_safe,
    _read_text_safe,
    _safe_url_label,
    inspect_agent_environment,
    mask_secret,
)
from .harness_setup import _atomic_write_text

agent_configure_path = r"/lab/api/agent-doctor/configure"
agent_test_endpoint_path = r"/lab/api/agent-doctor/test-endpoint"
agent_profiles_path = r"/lab/api/agent-doctor/profiles"

_TOML_SECTION_RE = re.compile(r"(?m)^\s*\[([^\[\]]+)\]\s*$")
_PRIVATE_NET_RE = re.compile(
    r"^(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|localhost$|::1$|\[::1\]$)",
    re.IGNORECASE,
)
_NO_PROXY_OPENER = urllib.request.build_opener(urllib.request.ProxyHandler({}))
_DEFAULT_OPENER = urllib.request.build_opener()

_PROFILE_NAME_RE = re.compile(r"^[a-zA-Z0-9][a-zA-Z0-9._-]{0,47}$")

# Native credential/config files snapshotted per agent for account hot-swapping.
# MCP sections in `.claude.json`, `.codex/config.toml`, `.gemini/settings.json`,
# and `opencode.json` are preserved across switches (Orca BYOS pattern).
_PROFILE_SPECS: dict[str, list[str]] = {
    "claude": [
        ".claude.json",
        ".claude/.credentials.json",
        ".claude/settings.json",
        ".claude/settings.local.json",
    ],
    "codex": [
        ".codex/auth.json",
        ".codex/config.toml",
    ],
    "gemini": [
        ".gemini/google_accounts.json",
        ".gemini/oauth_creds.json",
        ".gemini/settings.json",
    ],
    "opencode": [
        ".local/share/opencode/auth.json",
        ".config/opencode/opencode.json",
    ],
    "copilot": [
        ".config/gh/hosts.yml",
    ],
    "aider": [
        ".aider.conf.yml",
    ],
}


def _sanitize_provider_key(raw: str) -> str:
    cleaned = re.sub(r"[^a-zA-Z0-9_-]+", "_", (raw or "").strip().lower()).strip("_")
    return cleaned[:32] or "custom"


def _normalize_base_url(raw: str) -> str:
    url = (raw or "").strip().rstrip("/")
    if not url:
        return ""
    if not re.match(r"^https?://", url, re.IGNORECASE):
        raise ValueError("baseUrl must start with http:// or https://")
    return url


def _set_toml_top_key(text: str, key: str, value: str) -> str:
    """Set or replace a top-level string key before the first `[section]` in TOML."""
    first_sec = _TOML_SECTION_RE.search(text)
    head = text[: first_sec.start()] if first_sec else text
    tail = text[first_sec.start() :] if first_sec else ""
    line = f"{key} = {json.dumps(value)}"
    pat = re.compile(rf"(?m)^\s*{re.escape(key)}\s*=.*$")
    if pat.search(head):
        head = pat.sub(line, head, count=1)
    else:
        head = f"{head.rstrip()}\n{line}\n\n" if head.strip() else f"{line}\n\n"
    return head + tail


def _set_toml_section(text: str, section: str, entries: dict[str, str]) -> str:
    """Create or replace a `[section]` block in TOML cleanly."""
    lines = [f"[{section}]"]
    for k, v in entries.items():
        lines.append(f"{k} = {json.dumps(v)}")
    block = "\n".join(lines) + "\n"
    matches = list(_TOML_SECTION_RE.finditer(text))
    for idx, m in enumerate(matches):
        if m.group(1).strip() == section:
            start = m.start()
            end = matches[idx + 1].start() if idx + 1 < len(matches) else len(text)
            sep = "\n" if end < len(text) else ""
            return text[:start] + block + sep + text[end:]
    return f"{text.rstrip()}\n\n{block}" if text.strip() else block


def configure_agent_provider(
    agent_ids: list[str],
    *,
    base_url: str = "",
    api_key: str = "",
    model: str = "",
    provider_name: str = "",
    wire_api: str = "responses",
    clear_api_key_helper: bool = False,
    home: Path | None = None,
) -> dict[str, Any]:
    """Atomically write custom base_url / api_key / model config for selected agents."""
    h = (home or Path.home()).expanduser()
    clean_url = _normalize_base_url(base_url) if base_url.strip() else ""
    clean_key = api_key.strip()
    clean_model = model.strip()
    prov_id = _sanitize_provider_key(provider_name or ("custom" if clean_url else "openai"))
    clean_wire = wire_api.strip() if wire_api.strip() in ("responses", "chat") else "responses"

    if not clean_url and not clean_key and not clean_model:
        raise ValueError("Provide at least one of baseUrl, apiKey, or model")

    valid_ids = ["claude", "codex", "opencode", "gemini", "aider"]
    if not agent_ids or agent_ids == ["all"]:
        targets = ["claude", "codex", "opencode"]
    else:
        targets = [a.strip().lower() for a in agent_ids if a.strip().lower() in valid_ids]
    if not targets:
        raise ValueError(f"Unsupported agent target(s). Supported: {', '.join(valid_ids)}")

    results: list[dict[str, Any]] = []
    for aid in targets:
        try:
            if aid == "claude":
                cfg_path = h / ".claude" / "settings.json"
                data = _read_json_safe(cfg_path)
                env_dict = data.get("env")
                if not isinstance(env_dict, dict):
                    env_dict = {}
                    data["env"] = env_dict
                if clean_url:
                    env_dict["ANTHROPIC_BASE_URL"] = clean_url
                    env_dict.setdefault("CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC", "1")
                if clean_key:
                    env_dict["ANTHROPIC_AUTH_TOKEN"] = clean_key
                    env_dict["ANTHROPIC_API_KEY"] = clean_key
                    if clear_api_key_helper:
                        data.pop("apiKeyHelper", None)
                if clean_model:
                    data["model"] = clean_model
                    env_dict["ANTHROPIC_MODEL"] = clean_model
                _atomic_write_text(
                    cfg_path,
                    json.dumps(data, indent=2, ensure_ascii=False) + "\n",
                    mode=0o600,
                )
                results.append(
                    {
                        "id": "claude",
                        "ok": True,
                        "configPath": str(cfg_path),
                        "baseUrl": clean_url or None,
                        "model": clean_model or None,
                        "maskedKey": mask_secret(clean_key),
                    }
                )

            elif aid == "codex":
                toml_path = h / ".codex" / "config.toml"
                auth_path = h / ".codex" / "auth.json"
                text = _read_text_safe(toml_path)
                if clean_url:
                    text = _set_toml_top_key(text, "model_provider", prov_id)
                    if clean_model:
                        text = _set_toml_top_key(text, "model", clean_model)
                    sec_entries: dict[str, str] = {
                        "name": prov_id,
                        "base_url": clean_url,
                        "wire_api": clean_wire,
                    }
                    if clean_key:
                        sec_entries["experimental_bearer_token"] = clean_key
                    text = _set_toml_section(text, f"model_providers.{prov_id}", sec_entries)
                    _atomic_write_text(toml_path, text, mode=0o600)
                elif clean_model:
                    text = _set_toml_top_key(text, "model", clean_model)
                    _atomic_write_text(toml_path, text, mode=0o600)

                if clean_key:
                    auth_data = _read_json_safe(auth_path)
                    auth_data["OPENAI_API_KEY"] = clean_key
                    _atomic_write_text(
                        auth_path,
                        json.dumps(auth_data, indent=2, ensure_ascii=False) + "\n",
                        mode=0o600,
                    )
                results.append(
                    {
                        "id": "codex",
                        "ok": True,
                        "configPath": str(toml_path),
                        "provider": prov_id if clean_url else None,
                        "baseUrl": clean_url or None,
                        "model": clean_model or None,
                        "maskedKey": mask_secret(clean_key),
                    }
                )

            elif aid == "opencode":
                auth_path = h / ".local" / "share" / "opencode" / "auth.json"
                cfg_path = h / ".config" / "opencode" / "opencode.json"
                auth_data = _read_json_safe(auth_path)
                if clean_key or clean_url:
                    entry = auth_data.get(prov_id)
                    if not isinstance(entry, dict):
                        entry = {}
                    entry["type"] = "api"
                    if clean_key:
                        entry["key"] = clean_key
                    if clean_url:
                        entry["baseURL"] = clean_url
                    auth_data[prov_id] = entry
                    _atomic_write_text(
                        auth_path,
                        json.dumps(auth_data, indent=2, ensure_ascii=False) + "\n",
                        mode=0o600,
                    )
                if clean_model or clean_url:
                    cfg_data = _read_json_safe(cfg_path)
                    if clean_model:
                        cfg_data["model"] = (
                            clean_model
                            if "/" in clean_model
                            else f"{prov_id}/{clean_model}"
                        )
                    if clean_url:
                        provs = cfg_data.get("provider")
                        if not isinstance(provs, dict):
                            provs = {}
                            cfg_data["provider"] = provs
                        p_obj = provs.get(prov_id)
                        if not isinstance(p_obj, dict):
                            p_obj = {}
                            provs[prov_id] = p_obj
                        opts = p_obj.get("options")
                        if not isinstance(opts, dict):
                            opts = {}
                            p_obj["options"] = opts
                        opts["baseURL"] = clean_url
                    _atomic_write_text(
                        cfg_path,
                        json.dumps(cfg_data, indent=2, ensure_ascii=False) + "\n",
                        mode=0o600,
                    )
                results.append(
                    {
                        "id": "opencode",
                        "ok": True,
                        "configPath": str(auth_path),
                        "provider": prov_id,
                        "baseUrl": clean_url or None,
                        "model": clean_model or None,
                        "maskedKey": mask_secret(clean_key),
                    }
                )

            elif aid == "gemini":
                cfg_path = h / ".gemini" / "settings.json"
                env_path = h / ".orbitterm" / "agent-env.sh"
                cfg_data = _read_json_safe(cfg_path)
                if clean_model:
                    cfg_data["model"] = clean_model
                if clean_key:
                    sec = cfg_data.get("security")
                    if not isinstance(sec, dict):
                        sec = {}
                        cfg_data["security"] = sec
                    auth_s = sec.get("auth")
                    if not isinstance(auth_s, dict):
                        auth_s = {}
                        sec["auth"] = auth_s
                    auth_s["selectedType"] = "gemini-api-key"
                _atomic_write_text(
                    cfg_path,
                    json.dumps(cfg_data, indent=2, ensure_ascii=False) + "\n",
                    mode=0o600,
                )
                if clean_key or clean_url:
                    env_lines = _read_text_safe(env_path).splitlines()
                    filtered = [
                        ln
                        for ln in env_lines
                        if not ln.startswith("export GEMINI_API_KEY=")
                        and not ln.startswith("export GOOGLE_GEMINI_BASE_URL=")
                    ]
                    if clean_key:
                        filtered.append(f"export GEMINI_API_KEY={json.dumps(clean_key)}")
                    if clean_url:
                        filtered.append(
                            f"export GOOGLE_GEMINI_BASE_URL={json.dumps(clean_url)}"
                        )
                    _atomic_write_text(env_path, "\n".join(filtered).strip() + "\n", mode=0o600)
                results.append(
                    {
                        "id": "gemini",
                        "ok": True,
                        "configPath": str(cfg_path),
                        "baseUrl": clean_url or None,
                        "model": clean_model or None,
                        "maskedKey": mask_secret(clean_key),
                    }
                )

            elif aid == "aider":
                cfg_path = h / ".aider.conf.yml"
                lines = _read_text_safe(cfg_path).splitlines()
                drop_keys: set[str] = set()
                if clean_url:
                    drop_keys.add("openai-api-base")
                if clean_key:
                    drop_keys.add("openai-api-key")
                if clean_model:
                    drop_keys.add("model")
                kept = [
                    ln
                    for ln in lines
                    if not any(re.match(rf"^\s*{re.escape(k)}\s*:", ln) for k in drop_keys)
                ]
                if clean_url:
                    kept.append(f"openai-api-base: {clean_url}")
                if clean_key:
                    kept.append(f"openai-api-key: {clean_key}")
                if clean_model:
                    kept.append(f"model: {clean_model}")
                _atomic_write_text(cfg_path, "\n".join(kept).strip() + "\n", mode=0o600)
                results.append(
                    {
                        "id": "aider",
                        "ok": True,
                        "configPath": str(cfg_path),
                        "baseUrl": clean_url or None,
                        "model": clean_model or None,
                        "maskedKey": mask_secret(clean_key),
                    }
                )
        except Exception as err:
            results.append({"id": aid, "ok": False, "error": str(err)})

    return {
        "ok": all(r.get("ok") for r in results),
        "configured": results,
    }


def test_provider_endpoint(
    base_url: str,
    api_key: str = "",
    *,
    protocol: str = "auto",
    timeout: float = 8.0,
) -> dict[str, Any]:
    """Verify reachability of a custom LLM gateway base_url (non-billing /models probe)."""
    clean_url = _normalize_base_url(base_url)
    if not clean_url:
        raise ValueError("baseUrl is required")

    parsed = urllib.parse.urlparse(clean_url)
    host = parsed.hostname or ""
    opener = _NO_PROXY_OPENER if _PRIVATE_NET_RE.match(host) else _DEFAULT_OPENER

    if clean_url.endswith("/v1") or clean_url.endswith("/v1beta"):
        probe_urls = [f"{clean_url}/models", clean_url]
    else:
        probe_urls = [f"{clean_url}/v1/models", f"{clean_url}/models", clean_url]

    headers: dict[str, str] = {"Accept": "application/json", "User-Agent": "OrbitTerm-Doctor/1.0"}
    key = api_key.strip()
    if key:
        if protocol == "anthropic":
            headers["x-api-key"] = key
            headers["anthropic-version"] = "2023-06-01"
            headers["Authorization"] = f"Bearer {key}"
        else:
            headers["Authorization"] = f"Bearer {key}"
            headers["x-api-key"] = key
            headers["anthropic-version"] = "2023-06-01"

    started = time.monotonic()
    last_err = ""
    last_status = 0
    for url in probe_urls:
        req = urllib.request.Request(url, headers=headers, method="GET")
        try:
            with opener.open(req, timeout=timeout) as resp:
                status = int(getattr(resp, "status", 200))
                raw = resp.read(256_000).decode("utf-8", errors="replace")
                latency_ms = int((time.monotonic() - started) * 1000)
                models: list[str] = []
                try:
                    body = json.loads(raw)
                    items = (
                        body.get("data")
                        if isinstance(body, dict) and isinstance(body.get("data"), list)
                        else (body.get("models") if isinstance(body, dict) and isinstance(body.get("models"), list) else (body if isinstance(body, list) else []))
                    )
                    for item in items:
                        if isinstance(item, dict):
                            mid = item.get("id") or item.get("name")
                            if isinstance(mid, str) and mid:
                                models.append(mid)
                        elif isinstance(item, str):
                            models.append(item)
                except Exception:
                    pass
                return {
                    "ok": True,
                    "reachable": True,
                    "authenticated": True,
                    "status": status,
                    "latencyMs": latency_ms,
                    "probedUrl": _safe_url_label(url),
                    "modelCount": len(models),
                    "models": models[:40],
                }
        except urllib.error.HTTPError as err:
            last_status = int(err.code)
            last_err = f"HTTP {err.code}: {err.reason}"
            # 401/403 means endpoint IS reachable but auth key was rejected
            if err.code in (401, 403):
                return {
                    "ok": False,
                    "reachable": True,
                    "authenticated": False,
                    "status": last_status,
                    "latencyMs": int((time.monotonic() - started) * 1000),
                    "probedUrl": _safe_url_label(url),
                    "error": f"Reachable, but API key rejected ({last_err})",
                    "models": [],
                }
            # 404/405: try next candidate URL
            continue
        except Exception as err:
            last_err = str(err)
            break

    return {
        "ok": False,
        "reachable": last_status > 0,
        "authenticated": False,
        "status": last_status,
        "latencyMs": int((time.monotonic() - started) * 1000),
        "probedUrl": _safe_url_label(probe_urls[0]),
        "error": last_err or "Endpoint unreachable",
        "models": [],
    }


# ==============================================================================
# Orca & Cockpit-Tools Inspired Multi-Account Profile Vault
# ==============================================================================


def _vault_root(home: Path | None = None) -> Path:
    h = (home or Path.home()).expanduser()
    root = h / ".orbitterm" / "account-profiles"
    root.mkdir(parents=True, exist_ok=True)
    try:
        os.chmod(root, 0o700)
    except OSError:
        pass
    return root


def _validate_profile_name(name: str) -> str:
    clean = (name or "").strip()
    if not _PROFILE_NAME_RE.match(clean):
        raise ValueError(
            "Profile name must be 1-48 chars of letters, digits, '.', '-', '_'"
        )
    return clean


def _snapshot_local_agent_files(agent_id: str, home: Path) -> dict[str, Any]:
    rel_paths = _PROFILE_SPECS.get(agent_id)
    if not rel_paths:
        raise ValueError(f"Profile snapshots are not supported for agent '{agent_id}'")
    files: dict[str, str] = {}
    for rel in rel_paths:
        p = home / rel
        if p.is_file():
            if rel == ".claude.json":
                # Snapshot ONLY oauthAccount from .claude.json (preserve projects & mcpServers on swap!)
                d = _read_json_safe(p)
                oa = d.get("oauthAccount")
                if isinstance(oa, dict):
                    files[rel] = json.dumps({"oauthAccount": oa}, ensure_ascii=False)
            else:
                files[rel] = _read_text_safe(p, max_bytes=512_000)
    if not files:
        raise ValueError(f"No existing credentials or config files found for '{agent_id}'")

    # Extract redacted display metadata via inspect_agent_environment
    env_doc = inspect_agent_environment(home=home, include_versions=False, force_refresh=True)
    agent_doc = next((a for a in env_doc["agents"] if a["id"] == agent_id), None)
    auth = agent_doc["auth"] if agent_doc else {}
    return {
        "files": files,
        "meta": {
            "method": auth.get("method") or "none",
            "account": auth.get("account"),
            "plan": auth.get("plan"),
            "model": auth.get("model"),
            "baseUrl": auth.get("baseUrl"),
            "keyPreview": auth.get("keyPreview"),
        },
    }


def _apply_snapshot_to_local_home(
    agent_id: str, files: dict[str, str], home: Path
) -> list[str]:
    """Atomically swap snapshot files into `home` while preserving OrbitTerm MCP entries."""
    allowed = set(_PROFILE_SPECS.get(agent_id) or [])
    written: list[str] = []
    for rel, content in files.items():
        if rel not in allowed or not isinstance(content, str):
            continue
        target = home / rel
        if rel == ".claude.json":
            existing = _read_json_safe(target)
            snap = json.loads(content) if content.strip() else {}
            if isinstance(snap, dict) and "oauthAccount" in snap:
                existing["oauthAccount"] = snap["oauthAccount"]
                _atomic_write_text(
                    target,
                    json.dumps(existing, indent=2, ensure_ascii=False) + "\n",
                    mode=0o600,
                )
                written.append(rel)
            continue

        if rel == ".codex/config.toml":
            # Preserve existing [mcp_servers.orbitterm] section across account switches!
            cur_text = _read_text_safe(target)
            mcp_block = ""
            matches = list(_TOML_SECTION_RE.finditer(cur_text))
            for idx, m in enumerate(matches):
                if m.group(1).strip() == "mcp_servers.orbitterm":
                    end = matches[idx + 1].start() if idx + 1 < len(matches) else len(cur_text)
                    mcp_block = cur_text[m.start() : end].strip()
                    break
            final_toml = content
            if mcp_block and "[mcp_servers.orbitterm]" not in final_toml:
                final_toml = final_toml.rstrip() + "\n\n" + mcp_block + "\n"
            _atomic_write_text(target, final_toml, mode=0o600)
            written.append(rel)
            continue

        if rel in (".gemini/settings.json", ".config/opencode/opencode.json"):
            # Preserve existing orbitterm MCP registration
            existing = _read_json_safe(target)
            snap_obj = json.loads(content) if content.strip() else {}
            if isinstance(snap_obj, dict):
                container_key = "mcp" if rel.endswith("opencode.json") else "mcpServers"
                ex_mcp = existing.get(container_key)
                if isinstance(ex_mcp, dict) and "orbitterm" in ex_mcp:
                    cur_c = snap_obj.get(container_key)
                    if not isinstance(cur_c, dict):
                        cur_c = {}
                        snap_obj[container_key] = cur_c
                    cur_c.setdefault("orbitterm", ex_mcp["orbitterm"])
                _atomic_write_text(
                    target,
                    json.dumps(snap_obj, indent=2, ensure_ascii=False) + "\n",
                    mode=0o600,
                )
                written.append(rel)
            continue

        _atomic_write_text(target, content, mode=0o600)
        written.append(rel)
    return written


def sanitize_profile_files_for_remote(
    agent_id: str, files: dict[str, str]
) -> tuple[dict[str, str], list[str]]:
    """Strip personal OAuth credentials before pushing a profile to a remote node.

    API keys and custom gateway configs remain intact; personal OAuth sessions
    (Claude `.claude.json` / `.credentials.json`, Codex `tokens`, Gemini OAuth,
    GitHub Copilot `hosts.yml`, OpenCode `type=oauth`) are excluded by default
    to protect accounts against multi-host token-rotation and ban risks.
    """
    aid = agent_id.strip().lower()
    safe: dict[str, str] = {}
    stripped: list[str] = []

    for rel, content in files.items():
        if not isinstance(content, str):
            continue
        if aid == "claude" and rel in (".claude.json", ".claude/.credentials.json"):
            stripped.append(rel)
            continue
        if aid == "gemini" and rel in (
            ".gemini/google_accounts.json",
            ".gemini/oauth_creds.json",
        ):
            stripped.append(rel)
            continue
        if aid == "copilot" and rel == ".config/gh/hosts.yml":
            stripped.append(rel)
            continue
        if aid == "codex" and rel == ".codex/auth.json":
            try:
                parsed = json.loads(content) if content.strip() else {}
            except Exception:
                parsed = {}
            if isinstance(parsed, dict):
                had_oauth = any(k in parsed for k in ("tokens", "last_refresh"))
                if had_oauth:
                    stripped.append(".codex/auth.json (ChatGPT OAuth tokens)")
                filtered = {
                    k: v
                    for k, v in parsed.items()
                    if k not in ("tokens", "last_refresh") and v not in (None, "")
                }
                if filtered:
                    safe[rel] = json.dumps(filtered, indent=2, ensure_ascii=False) + "\n"
            continue
        if aid == "opencode" and rel == ".local/share/opencode/auth.json":
            try:
                parsed = json.loads(content) if content.strip() else {}
            except Exception:
                parsed = {}
            if isinstance(parsed, dict):
                filtered = {}
                for k, v in parsed.items():
                    if isinstance(v, dict) and str(v.get("type") or "").lower() == "oauth":
                        stripped.append(f".local/share/opencode/auth.json ({k} OAuth)")
                    else:
                        filtered[k] = v
                if filtered:
                    safe[rel] = json.dumps(filtered, indent=2, ensure_ascii=False) + "\n"
            continue
        safe[rel] = content

    return safe, stripped


def list_account_profiles(home: Path | None = None) -> list[dict[str, Any]]:
    """List saved multi-account profiles (strictly redacted metadata, zero raw secrets)."""
    root = _vault_root(home)
    out: list[dict[str, Any]] = []
    for agent_dir in sorted(root.iterdir()):
        if not agent_dir.is_dir():
            continue
        for fp in sorted(agent_dir.glob("*.json")):
            data = _read_json_safe(fp)
            if not data:
                continue
            meta = data.get("meta") if isinstance(data.get("meta"), dict) else {}
            files = data.get("files") if isinstance(data.get("files"), dict) else {}
            aid = str(data.get("agentId") or agent_dir.name)
            safe_remote, stripped_oauth = sanitize_profile_files_for_remote(aid, files)
            out.append(
                {
                    "id": f"{agent_dir.name}/{fp.stem}",
                    "agentId": aid,
                    "name": str(data.get("name") or fp.stem),
                    "method": meta.get("method"),
                    "account": meta.get("account"),
                    "plan": meta.get("plan"),
                    "model": meta.get("model"),
                    "baseUrl": meta.get("baseUrl"),
                    "keyPreview": meta.get("keyPreview"),
                    "fileCount": len(files),
                    "hasOAuth": bool(stripped_oauth),
                    "remoteSafe": bool(safe_remote),
                    "savedAt": data.get("savedAt"),
                }
            )
    return out


def save_account_profile(
    agent_id: str,
    profile_name: str,
    *,
    home: Path | None = None,
) -> dict[str, Any]:
    """Save the active local credentials/config for `agent_id` as a named profile."""
    h = (home or Path.home()).expanduser()
    aid = agent_id.strip().lower()
    pname = _validate_profile_name(profile_name)
    snap = _snapshot_local_agent_files(aid, h)
    record = {
        "agentId": aid,
        "name": pname,
        "savedAt": time.time(),
        "meta": snap["meta"],
        "files": snap["files"],
    }
    dest = _vault_root(h) / aid / f"{pname}.json"
    _atomic_write_text(dest, json.dumps(record, indent=2, ensure_ascii=False) + "\n", mode=0o600)
    safe_remote, stripped_oauth = sanitize_profile_files_for_remote(aid, snap["files"])
    return {
        "ok": True,
        "profile": {
            "id": f"{aid}/{pname}",
            "agentId": aid,
            "name": pname,
            **snap["meta"],
            "fileCount": len(snap["files"]),
            "hasOAuth": bool(stripped_oauth),
            "remoteSafe": bool(safe_remote),
            "savedAt": record["savedAt"],
        },
    }


def load_account_profile_record(
    agent_id: str, profile_name: str, *, home: Path | None = None
) -> dict[str, Any]:
    aid = agent_id.strip().lower()
    pname = _validate_profile_name(profile_name)
    fp = _vault_root(home) / aid / f"{pname}.json"
    if not fp.is_file():
        raise FileNotFoundError(f"Profile not found: {aid}/{pname}")
    data = _read_json_safe(fp)
    if not isinstance(data.get("files"), dict):
        raise ValueError(f"Corrupt profile: {aid}/{pname}")
    return data


def activate_account_profile_local(
    agent_id: str, profile_name: str, *, home: Path | None = None
) -> dict[str, Any]:
    h = (home or Path.home()).expanduser()
    rec = load_account_profile_record(agent_id, profile_name, home=h)
    written = _apply_snapshot_to_local_home(agent_id.strip().lower(), rec["files"], h)
    return {
        "ok": True,
        "nodeId": "local",
        "profileId": f"{agent_id.strip().lower()}/{profile_name.strip()}",
        "writtenFiles": written,
    }


def delete_account_profile(
    agent_id: str, profile_name: str, *, home: Path | None = None
) -> dict[str, Any]:
    aid = agent_id.strip().lower()
    pname = _validate_profile_name(profile_name)
    fp = _vault_root(home) / aid / f"{pname}.json"
    existed = fp.is_file()
    fp.unlink(missing_ok=True)
    return {"ok": True, "deleted": existed, "profileId": f"{aid}/{pname}"}


# ==============================================================================
# Secure Remote Dispatch (HTTP body on new OrbitTerm, or Contents temp file on
# older OrbitTerm / Vanilla Jupyter — NEVER puts API keys into argv / ps aux!)
# ==============================================================================

_REMOTE_APPLY_FILES_SCRIPT = r"""
import json, os, re, shutil, sys
from pathlib import Path

payload_path = Path(sys.argv[1])
try:
    raw = payload_path.read_text(encoding="utf-8")
finally:
    try:
        payload_path.unlink()
    except OSError:
        pass

data = json.loads(raw)
h = Path.home()
mode = data.get("mode")
TOML_SEC = re.compile(r"(?m)^\s*\[([^\[\]]+)\]\s*$")

def awrite(path, text):
    path.parent.mkdir(parents=True, exist_ok=True)
    if path.is_file():
        bak = path.with_name(path.name + ".orbitterm.bak")
        if not bak.exists():
            try:
                shutil.copy2(path, bak)
            except OSError:
                pass
    tmp = path.with_name(f".{path.name}.ot.{os.getpid()}")
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            fh.write(text)
        os.replace(tmp, path)
        try:
            os.chmod(path, 0o600)
        except OSError:
            pass
    except BaseException:
        try:
            tmp.unlink()
        except OSError:
            pass
        raise

def rjson(p):
    try:
        d = json.loads(p.read_text(encoding="utf-8")) if p.is_file() else {}
        return d if isinstance(d, dict) else {}
    except Exception:
        return {}

def rtxt(p):
    return p.read_text(encoding="utf-8", errors="replace") if p.is_file() else ""

def set_toml_top(txt, k, v):
    m = TOML_SEC.search(txt)
    head = txt[:m.start()] if m else txt
    tail = txt[m.start():] if m else ""
    line = f"{k} = {json.dumps(v)}"
    pat = re.compile(rf"(?m)^\s*{re.escape(k)}\s*=.*$")
    if pat.search(head):
        head = pat.sub(line, head, count=1)
    else:
        head = f"{head.rstrip()}\n{line}\n\n" if head.strip() else f"{line}\n\n"
    return head + tail

def set_toml_sec(txt, sec, entries):
    blk = "\n".join([f"[{sec}]"] + [f"{k} = {json.dumps(v)}" for k, v in entries.items()]) + "\n"
    ms = list(TOML_SEC.finditer(txt))
    for i, m in enumerate(ms):
        if m.group(1).strip() == sec:
            end = ms[i + 1].start() if i + 1 < len(ms) else len(txt)
            return txt[:m.start()] + blk + ("\n" if end < len(txt) else "") + txt[end:]
    return f"{txt.rstrip()}\n\n{blk}" if txt.strip() else blk

if mode == "configure":
    url = str(data.get("baseUrl") or "").strip().rstrip("/")
    key = str(data.get("apiKey") or "").strip()
    model = str(data.get("model") or "").strip()
    prov = re.sub(r"[^a-zA-Z0-9_-]+", "_", str(data.get("providerName") or "custom").strip().lower()).strip("_") or "custom"
    wire = str(data.get("wireApi") or "responses")
    clear_h = bool(data.get("clearApiKeyHelper", False))
    out = []
    for aid in data.get("agents") or []:
        if aid == "claude":
            p = h / ".claude/settings.json"
            d = rjson(p)
            ev = d.get("env") if isinstance(d.get("env"), dict) else {}
            d["env"] = ev
            if url:
                ev["ANTHROPIC_BASE_URL"] = url
                ev.setdefault("CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC", "1")
            if key:
                ev["ANTHROPIC_AUTH_TOKEN"] = key
                ev["ANTHROPIC_API_KEY"] = key
                if clear_h:
                    d.pop("apiKeyHelper", None)
            if model:
                d["model"] = model
                ev["ANTHROPIC_MODEL"] = model
            awrite(p, json.dumps(d, indent=2, ensure_ascii=False) + "\n")
            out.append({"id": "claude", "ok": True, "configPath": str(p)})
        elif aid == "codex":
            tp = h / ".codex/config.toml"
            ap = h / ".codex/auth.json"
            txt = rtxt(tp)
            if url:
                txt = set_toml_top(txt, "model_provider", prov)
                if model:
                    txt = set_toml_top(txt, "model", model)
                ents = {"name": prov, "base_url": url, "wire_api": wire}
                if key:
                    ents["experimental_bearer_token"] = key
                txt = set_toml_sec(txt, f"model_providers.{prov}", ents)
                awrite(tp, txt)
            elif model:
                awrite(tp, set_toml_top(txt, "model", model))
            if key:
                ad = rjson(ap)
                ad["OPENAI_API_KEY"] = key
                awrite(ap, json.dumps(ad, indent=2, ensure_ascii=False) + "\n")
            out.append({"id": "codex", "ok": True, "configPath": str(tp)})
        elif aid == "opencode":
            ap = h / ".local/share/opencode/auth.json"
            cp = h / ".config/opencode/opencode.json"
            ad = rjson(ap)
            if key or url:
                ent = ad.get(prov) if isinstance(ad.get(prov), dict) else {}
                ent["type"] = "api"
                if key:
                    ent["key"] = key
                if url:
                    ent["baseURL"] = url
                ad[prov] = ent
                awrite(ap, json.dumps(ad, indent=2, ensure_ascii=False) + "\n")
            if model or url:
                cd = rjson(cp)
                if model:
                    cd["model"] = model if "/" in model else f"{prov}/{model}"
                awrite(cp, json.dumps(cd, indent=2, ensure_ascii=False) + "\n")
            out.append({"id": "opencode", "ok": True, "configPath": str(ap)})
        elif aid == "gemini":
            cp = h / ".gemini/settings.json"
            cd = rjson(cp)
            if model:
                cd["model"] = model
            awrite(cp, json.dumps(cd, indent=2, ensure_ascii=False) + "\n")
            if key or url:
                ep = h / ".orbitterm/agent-env.sh"
                lines = [ln for ln in rtxt(ep).splitlines() if not ln.startswith("export GEMINI_API_KEY=") and not ln.startswith("export GOOGLE_GEMINI_BASE_URL=")]
                if key:
                    lines.append(f"export GEMINI_API_KEY={json.dumps(key)}")
                if url:
                    lines.append(f"export GOOGLE_GEMINI_BASE_URL={json.dumps(url)}")
                awrite(ep, "\n".join(lines).strip() + "\n")
            out.append({"id": "gemini", "ok": True, "configPath": str(cp)})
        elif aid == "aider":
            cp = h / ".aider.conf.yml"
            lines = [ln for ln in rtxt(cp).splitlines() if not re.match(r"^\s*(openai-api-base|openai-api-key|model)\s*:", ln)]
            if url:
                lines.append(f"openai-api-base: {url}")
            if key:
                lines.append(f"openai-api-key: {key}")
            if model:
                lines.append(f"model: {model}")
            awrite(cp, "\n".join(lines).strip() + "\n")
            out.append({"id": "aider", "ok": True, "configPath": str(cp)})
    print("__OT_CFG_START__" + json.dumps({"ok": True, "configured": out}) + "__OT_CFG_END__")

elif mode == "apply_profile":
    aid = str(data.get("agentId") or "")
    files = data.get("files") or {}
    written = []
    for rel, content in files.items():
        if not isinstance(content, str):
            continue
        target = h / rel
        if rel == ".claude.json":
            ex = rjson(target)
            sn = json.loads(content) if content.strip() else {}
            if isinstance(sn, dict) and "oauthAccount" in sn:
                ex["oauthAccount"] = sn["oauthAccount"]
                awrite(target, json.dumps(ex, indent=2, ensure_ascii=False) + "\n")
                written.append(rel)
            continue
        if rel == ".codex/config.toml":
            cur = rtxt(target)
            mcp = ""
            ms = list(TOML_SEC.finditer(cur))
            for i, m in enumerate(ms):
                if m.group(1).strip() == "mcp_servers.orbitterm":
                    end = ms[i + 1].start() if i + 1 < len(ms) else len(cur)
                    mcp = cur[m.start():end].strip()
                    break
            final = content
            if mcp and "[mcp_servers.orbitterm]" not in final:
                final = final.rstrip() + "\n\n" + mcp + "\n"
            awrite(target, final)
            written.append(rel)
            continue
        awrite(target, content)
        written.append(rel)
    print("__OT_CFG_START__" + json.dumps({"ok": True, "writtenFiles": written}) + "__OT_CFG_END__")
""".strip()


async def _run_secure_remote_payload(
    settings: dict[str, Any],
    node_id: str,
    payload: dict[str, Any],
    *,
    script: str = _REMOTE_APPLY_FILES_SCRIPT,
    timeout: float = 18.0,
) -> dict[str, Any]:
    """Deliver a secret-bearing config payload to a remote node via Contents API (never argv)."""
    from .jupyter_control import exec_on_vanilla_jupyter, jupyter_contents_op
    from .node_ws_tunnel import get_node_ws_manager
    from .remote_nodes_handler import get_remote_node_registry

    ws_mgr = get_node_ws_manager(settings)
    registry = get_remote_node_registry(settings)
    node = registry.get_node(node_id)
    ch = ws_mgr.get_channel(node_id)

    token_id = secrets.token_hex(8)
    # Avoid leading dot: Jupyter Server Contents API rejects dotfiles when allow_hidden=False.
    payload_rel = f"_orbitterm_cfg_{token_id}.json"
    script_rel = f"_orbitterm_apply_{token_id}.py"

    # Upload temporary JSON payload + runner via Jupyter Contents API (HTTP JSON body, never ps aux!)
    await jupyter_contents_op(
        settings,
        action="write",
        node=node_id,
        path=payload_rel,
        content=json.dumps(payload, ensure_ascii=False),
    )
    await jupyter_contents_op(
        settings,
        action="write",
        node=node_id,
        path=script_rel,
        content=script,
    )

    cmd = f"python3 {script_rel} {payload_rel}; rm -f {script_rel} {payload_rel}"
    rpc_timeout = max(timeout + 5.0, 20.0)
    try:
        if ch is not None:
            res = await ch.rpc("exec", {"command": cmd, "timeout": timeout}, timeout=rpc_timeout)
        elif node is not None and registry.get_node_flavor(node_id) == "vanilla":
            res = await exec_on_vanilla_jupyter(settings, node, cmd, timeout=timeout)
        elif node is not None:
            res = await asyncio.to_thread(
                registry.request_json,
                node,
                "POST",
                "/lab/api/exec",
                {"command": cmd, "timeout": timeout},
                rpc_timeout,
            )
        else:
            raise web.HTTPError(404, reason=f"Remote node not found: {node_id}")
    finally:
        # Best-effort cleanup in case exec failed before rm
        for rel in (payload_rel, script_rel):
            try:
                await jupyter_contents_op(settings, action="delete", node=node_id, path=rel)
            except Exception:
                pass

    stdout = str(res.get("stdout") or "") if isinstance(res, dict) else ""
    s_idx = stdout.find("__OT_CFG_START__")
    e_idx = stdout.find("__OT_CFG_END__")
    if s_idx == -1 or e_idx == -1 or e_idx <= s_idx:
        err = str(res.get("stderr") or res.get("error") or "Remote configuration failed") if isinstance(res, dict) else "Remote configuration failed"
        raise RuntimeError(err)
    return json.loads(stdout[s_idx + len("__OT_CFG_START__") : e_idx])


async def configure_agent_on_node(
    settings: dict[str, Any],
    *,
    node_id: str,
    agents: list[str],
    base_url: str = "",
    api_key: str = "",
    model: str = "",
    provider_name: str = "",
    wire_api: str = "responses",
    clear_api_key_helper: bool = False,
) -> dict[str, Any]:
    """Configure base_url / api_key / model on `local` or any connected remote node."""
    nid = (node_id or "local").strip() or "local"
    if nid == "local":
        res = await asyncio.to_thread(
            configure_agent_provider,
            agents,
            base_url=base_url,
            api_key=api_key,
            model=model,
            provider_name=provider_name,
            wire_api=wire_api,
            clear_api_key_helper=clear_api_key_helper,
        )
        res["nodeId"] = "local"
        return res

    from .jupyter_control import _is_http_404_or_405
    from .remote_nodes_handler import get_remote_node_registry

    registry = get_remote_node_registry(settings)
    node = registry.get_node(nid)
    body = {
        "node": "local",
        "agents": agents,
        "baseUrl": base_url,
        "apiKey": api_key,
        "model": model,
        "providerName": provider_name,
        "wireApi": wire_api,
        "clearApiKeyHelper": clear_api_key_helper,
    }
    if node is not None and registry.get_node_flavor(nid) != "vanilla":
        try:
            res = await asyncio.to_thread(
                registry.request_json,
                node,
                "POST",
                agent_configure_path,
                body,
                12.0,
            )
            if isinstance(res, dict) and res.get("ok"):
                res["nodeId"] = nid
                return res
        except Exception as err:
            if not _is_http_404_or_405(err):
                pass

    res = await _run_secure_remote_payload(
        settings,
        nid,
        {"mode": "configure", **body},
    )
    res["nodeId"] = nid
    return res


async def activate_profile_on_node(
    settings: dict[str, Any],
    *,
    agent_id: str,
    profile_name: str,
    node_id: str = "local",
    allow_oauth_remote: bool = False,
) -> dict[str, Any]:
    """Hot-swap a saved account profile onto `local` or push API config to a remote node."""
    nid = (node_id or "local").strip() or "local"
    if nid == "local":
        return await asyncio.to_thread(
            activate_account_profile_local, agent_id, profile_name
        )

    aid = agent_id.strip().lower()
    rec = await asyncio.to_thread(load_account_profile_record, aid, profile_name)
    files_to_push = rec["files"]
    stripped_oauth: list[str] = []
    if not allow_oauth_remote:
        files_to_push, stripped_oauth = sanitize_profile_files_for_remote(
            aid, rec["files"]
        )
        if not files_to_push:
            raise ValueError(
                "Blocked: this profile only contains personal OAuth credentials. "
                "To avoid account ban or token-rotation risks, personal OAuth tokens "
                "are never copied to remote hosts by default. Use an API Gateway instead, "
                "or sign in directly on the remote host."
            )

    res = await _run_secure_remote_payload(
        settings,
        nid,
        {
            "mode": "apply_profile",
            "agentId": aid,
            "files": files_to_push,
        },
    )
    res["nodeId"] = nid
    res["profileId"] = f"{aid}/{profile_name.strip()}"
    if stripped_oauth:
        res["strippedOAuth"] = stripped_oauth
    return res


class AgentConfigureHandler(APIHandler):
    """Apply custom base_url / api_key / model settings to agents on local or remote nodes."""

    auth_resource = "terminals"

    @web.authenticated
    @authorized
    async def post(self) -> None:
        body = self.get_json_body() or {}
        node_id = str(body.get("node") or "local").strip() or "local"
        raw_agents = body.get("agents")
        agents = (
            [str(a) for a in raw_agents if isinstance(a, str)]
            if isinstance(raw_agents, list)
            else ([str(body["agent"])] if body.get("agent") else ["claude"])
        )
        try:
            res = await configure_agent_on_node(
                self.settings,
                node_id=node_id,
                agents=agents,
                base_url=str(body.get("baseUrl") or ""),
                api_key=str(body.get("apiKey") or ""),
                model=str(body.get("model") or ""),
                provider_name=str(body.get("providerName") or ""),
                wire_api=str(body.get("wireApi") or "responses"),
                clear_api_key_helper=bool(body.get("clearApiKeyHelper", False)),
            )
            if node_id != "local":
                from .agent_doctor import invalidate_remote_doctor_cache

                invalidate_remote_doctor_cache(node_id)
            self.finish(json.dumps(res, ensure_ascii=False))
        except ValueError as err:
            self.set_status(400)
            self.finish(json.dumps({"ok": False, "error": str(err)}))
        except web.HTTPError as err:
            self.set_status(err.status_code)
            self.finish(json.dumps({"ok": False, "error": err.reason or str(err)}))
        except Exception as err:
            self.set_status(502)
            self.finish(json.dumps({"ok": False, "error": str(err)}))


class AgentTestEndpointHandler(APIHandler):
    """Non-billing reachability & /v1/models check for a custom LLM gateway base_url."""

    auth_resource = "terminals"

    @web.authenticated
    @authorized
    async def post(self) -> None:
        body = self.get_json_body() or {}
        base_url = str(body.get("baseUrl") or "").strip()
        api_key = str(body.get("apiKey") or "").strip()
        protocol = str(body.get("protocol") or "auto").strip().lower()
        try:
            res = await asyncio.to_thread(
                test_provider_endpoint,
                base_url,
                api_key,
                protocol=protocol,
            )
            self.finish(json.dumps(res, ensure_ascii=False))
        except ValueError as err:
            self.set_status(400)
            self.finish(json.dumps({"ok": False, "error": str(err)}))
        except Exception as err:
            self.set_status(502)
            self.finish(json.dumps({"ok": False, "error": str(err)}))


class AgentProfilesHandler(APIHandler):
    """Manage Orca/Cockpit-Tools style multi-account credential profiles."""

    auth_resource = "terminals"

    @web.authenticated
    @authorized
    async def get(self) -> None:
        profiles = await asyncio.to_thread(list_account_profiles)
        self.finish(json.dumps({"ok": True, "profiles": profiles}, ensure_ascii=False))

    @web.authenticated
    @authorized
    async def post(self) -> None:
        body = self.get_json_body() or {}
        action = str(body.get("action") or "save").strip().lower()
        agent_id = str(body.get("agentId") or body.get("agent") or "").strip().lower()
        profile_name = str(body.get("name") or "").strip()
        node_id = str(body.get("node") or "local").strip() or "local"

        try:
            if action == "save":
                res = await asyncio.to_thread(
                    save_account_profile, agent_id, profile_name
                )
            elif action in ("activate", "switch", "use", "push"):
                res = await activate_profile_on_node(
                    self.settings,
                    agent_id=agent_id,
                    profile_name=profile_name,
                    node_id=node_id,
                )
                if node_id != "local":
                    from .agent_doctor import invalidate_remote_doctor_cache

                    invalidate_remote_doctor_cache(node_id)
            elif action == "delete":
                res = await asyncio.to_thread(
                    delete_account_profile, agent_id, profile_name
                )
            else:
                self.set_status(400)
                self.finish(json.dumps({"ok": False, "error": f"Unknown action: {action}"}))
                return
            res["profiles"] = await asyncio.to_thread(list_account_profiles)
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
