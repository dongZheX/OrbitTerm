"""Orca-inspired Agent, Account & API-Key Doctor for OrbitTerm.

Inspects installed AI coding agents, active OAuth accounts / subscriptions,
API-key / custom provider configurations, and OrbitTerm MCP/Skill wiring for
both the local OS account and any connected remote cluster / Jupyter node.

Security guarantee: raw API keys, bearer tokens, and OAuth secrets are NEVER
returned or logged — only masked fingerprints (e.g. `sk-a…9f2c`) and source paths.
"""

from __future__ import annotations

import asyncio
import base64
from concurrent.futures import ThreadPoolExecutor
import getpass
import json
import os
import platform
import re
import shlex
import shutil
import socket
import subprocess
import time
from pathlib import Path
from typing import Any

from jupyter_server.auth.decorator import authorized
from jupyter_server.base.handlers import APIHandler
from tornado import web

from .harness_setup import detect_harnesses

agent_doctor_path = r"/lab/api/agent-doctor"

_DOCTOR_CACHE_TTL = 12.0
_VERSION_CACHE_TTL = 120.0
_DOCTOR_CACHE: dict[str, tuple[float, dict[str, Any]]] = {}
_VERSION_CACHE: dict[str, tuple[float, str | None]] = {}

_START_MARKER = "__ORBIT_DOCTOR_JSON_START__"
_END_MARKER = "__ORBIT_DOCTOR_JSON_END__"


def mask_secret(raw: Any) -> str | None:
    """Return a strictly redacted fingerprint of a secret value."""
    if not isinstance(raw, str):
        return None
    s = raw.strip()
    if not s:
        return None
    # Ignore obvious placeholders
    lowered = s.lower()
    if lowered in ("null", "none", "your-api-key", "changeme", "<api-key>"):
        return None
    if len(s) <= 8:
        return "••••"
    return f"{s[:4]}…{s[-4:]}"


def _read_json_safe(path: Path) -> dict[str, Any]:
    try:
        if not path.is_file():
            return {}
        raw = path.read_text(encoding="utf-8", errors="replace").strip()
        if not raw:
            return {}
        data = json.loads(raw)
        return data if isinstance(data, dict) else {}
    except Exception:
        return {}


def _read_text_safe(path: Path, max_bytes: int = 256_000) -> str:
    try:
        if not path.is_file():
            return ""
        with path.open("rb") as fh:
            return fh.read(max_bytes).decode("utf-8", errors="replace")
    except Exception:
        return ""


def _decode_jwt_payload(token: str) -> dict[str, Any]:
    """Decode non-secret claims (email/plan) from a local JWT without verification."""
    try:
        parts = token.split(".")
        if len(parts) < 2:
            return {}
        payload_b64 = parts[1]
        pad = "=" * ((4 - len(payload_b64) % 4) % 4)
        decoded = base64.urlsafe_b64decode(payload_b64 + pad)
        data = json.loads(decoded.decode("utf-8", errors="replace"))
        return data if isinstance(data, dict) else {}
    except Exception:
        return {}


def _parse_toml_safe(path: Path) -> dict[str, Any]:
    if not path.is_file():
        return {}
    try:
        import tomllib

        return tomllib.loads(path.read_text(encoding="utf-8", errors="replace"))
    except Exception:
        pass
    # Minimal fallback parser for top-level and [section] string key/values
    out: dict[str, Any] = {}
    cur: dict[str, Any] = out
    for line in _read_text_safe(path).splitlines():
        s = line.strip()
        if not s or s.startswith("#"):
            continue
        sec = re.match(r"^\[([^\[\]]+)\]$", s)
        if sec:
            parts = [p.strip().strip('"').strip("'") for p in sec.group(1).split(".")]
            node = out
            for p in parts:
                nxt = node.get(p)
                if not isinstance(nxt, dict):
                    nxt = {}
                    node[p] = nxt
                node = nxt
            cur = node
            continue
        kv = re.match(r'^([A-Za-z0-9_-]+)\s*=\s*"([^"]*)"', s)
        if kv:
            cur[kv.group(1)] = kv.group(2)
    return out


def _find_cli(candidates: list[str], extra_paths: list[Path] | None = None) -> str | None:
    for name in candidates:
        found = shutil.which(name)
        if found:
            return found
    for p in extra_paths or []:
        if p.is_file() and os.access(p, os.X_OK):
            return str(p)
    return None


def _probe_version(cli_path: str | None) -> str | None:
    if not cli_path:
        return None
    now = time.monotonic()
    cached = _VERSION_CACHE.get(cli_path)
    if cached and (now - cached[0]) < _VERSION_CACHE_TTL:
        return cached[1]
    version: str | None = None
    try:
        proc = subprocess.run(
            [cli_path, "--version"],
            stdin=subprocess.DEVNULL,
            capture_output=True,
            text=True,
            timeout=2.5,
            check=False,
        )
        out = (proc.stdout or proc.stderr or "").strip()
        if out:
            first_line = out.splitlines()[0].strip()
            m = re.search(r"(\d+\.\d+(?:\.\d+[^\s,]*)?)", first_line)
            version = m.group(1) if m else first_line[:32]
    except Exception:
        version = None
    _VERSION_CACHE[cli_path] = (now, version)
    return version


def _safe_url_label(url: Any) -> str | None:
    if not isinstance(url, str):
        return None
    s = url.strip()
    if not s:
        return None
    # Strip any embedded credentials or query tokens
    s = re.sub(r"://[^/@]+@", "://", s)
    s = s.split("?", 1)[0]
    return s[:96]


def _extract_email_from_text(text: str) -> str | None:
    m = re.search(r"([A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})", text)
    return m.group(1) if m else None


def inspect_agent_environment(
    *,
    home: Path | None = None,
    env: dict[str, str] | None = None,
    include_versions: bool = True,
    node_id: str = "local",
    force_refresh: bool = False,
) -> dict[str, Any]:
    """Inspect OS account, installed agents, accounts, API keys, and MCP setup."""
    h = (home or Path.home()).expanduser()
    ev = env if env is not None else dict(os.environ)
    cache_key = f"{node_id}:{h}:{include_versions}"
    now = time.monotonic()
    if not force_refresh and env is None and home is None:
        cached = _DOCTOR_CACHE.get(cache_key)
        if cached and (now - cached[0]) < _DOCTOR_CACHE_TTL:
            return cached[1]

    harness_map = {item["id"]: item for item in detect_harnesses(h)}
    custom_providers: list[dict[str, Any]] = []

    def _mk_agent(
        *,
        aid: str,
        name: str,
        cli_names: list[str],
        extra_bins: list[Path] | None,
        config_path: Path,
        detect_paths: list[Path],
        auth: dict[str, Any],
        install_cmd: str,
        login_cmd: str,
        login_cmd_remote: str | None = None,
        supports_mcp: bool,
    ) -> dict[str, Any]:
        cli_path = _find_cli(cli_names, extra_bins)
        config_found = any(p.exists() for p in detect_paths)
        installed = bool(cli_path) or config_found
        is_authed = bool(auth.get("authenticated"))
        if not installed:
            status = "not_installed"
        elif is_authed:
            status = "ready"
        else:
            status = "needs_auth"
        h_info = harness_map.get(aid)
        return {
            "id": aid,
            "name": name,
            "cli": cli_names[0],
            "installed": installed,
            "cliFound": bool(cli_path),
            "cliPath": cli_path,
            "version": None,
            "configFound": config_found,
            "configPath": str(config_path),
            "status": status,
            "auth": auth,
            "supportsMcp": supports_mcp,
            "mcpConfigured": bool(h_info.get("mcpConfigured")) if h_info else False,
            "skillInstalled": bool(h_info.get("skillInstalled")) if h_info else False,
            "installCmd": install_cmd,
            "loginCmd": login_cmd,
            "loginCmdRemote": login_cmd_remote or login_cmd,
        }

    # ------------------------------------------------------------------
    # 1. Claude Code
    # ------------------------------------------------------------------
    claude_json = _read_json_safe(h / ".claude.json")
    claude_settings = _read_json_safe(h / ".claude" / "settings.json")
    claude_local_settings = _read_json_safe(h / ".claude" / "settings.local.json")
    claude_creds = _read_json_safe(h / ".claude" / ".credentials.json")
    claude_env: dict[str, Any] = {}
    for src in (claude_settings.get("env"), claude_local_settings.get("env")):
        if isinstance(src, dict):
            claude_env.update(src)

    claude_oauth = claude_json.get("oauthAccount")
    claude_oauth_dict = claude_oauth if isinstance(claude_oauth, dict) else {}
    claude_email = claude_oauth_dict.get("emailAddress") or claude_oauth_dict.get("displayName")
    claude_org = claude_oauth_dict.get("organizationName")
    claude_plan = claude_oauth_dict.get("seatTier") or claude_oauth_dict.get("billingType")
    claude_helper = claude_settings.get("apiKeyHelper") or claude_local_settings.get("apiKeyHelper")
    claude_base_url = _safe_url_label(
        claude_env.get("ANTHROPIC_BASE_URL") or ev.get("ANTHROPIC_BASE_URL")
    )
    claude_model = (
        claude_settings.get("model")
        or claude_local_settings.get("model")
        or claude_env.get("ANTHROPIC_MODEL")
        or ev.get("ANTHROPIC_MODEL")
    )
    claude_key_raw = (
        claude_env.get("ANTHROPIC_API_KEY")
        or claude_env.get("ANTHROPIC_AUTH_TOKEN")
        or ev.get("ANTHROPIC_API_KEY")
        or ev.get("ANTHROPIC_AUTH_TOKEN")
    )
    claude_key_mask = mask_secret(claude_key_raw)
    claude_key_src = (
        "~/.claude/settings.json"
        if (claude_env.get("ANTHROPIC_API_KEY") or claude_env.get("ANTHROPIC_AUTH_TOKEN"))
        else ("env:ANTHROPIC_API_KEY" if ev.get("ANTHROPIC_API_KEY") else ("env:ANTHROPIC_AUTH_TOKEN" if ev.get("ANTHROPIC_AUTH_TOKEN") else None))
    )
    claude_details: list[str] = []
    if claude_org:
        claude_details.append(f"Org: {claude_org}")
    if claude_helper:
        claude_details.append("apiKeyHelper active")
    if ev.get("CLAUDE_CODE_USE_BEDROCK") == "1":
        claude_details.append("AWS Bedrock")
    if ev.get("CLAUDE_CODE_USE_VERTEX") == "1":
        claude_details.append("Google Vertex")

    if claude_helper:
        claude_method = "api_key_helper"
        claude_authed = True
    elif claude_key_mask:
        claude_method = "api_key"
        claude_authed = True
    elif claude_email or isinstance(claude_creds.get("claudeAiOauth"), dict):
        claude_method = "oauth"
        claude_authed = True
    elif ev.get("CLAUDE_CODE_USE_BEDROCK") == "1" or ev.get("CLAUDE_CODE_USE_VERTEX") == "1":
        claude_method = "custom_provider"
        claude_authed = True
    else:
        claude_method = "none"
        claude_authed = False

    claude_agent = _mk_agent(
        aid="claude",
        name="Claude Code",
        cli_names=["claude"],
        extra_bins=[
            h / ".local" / "bin" / "claude",
            h / ".claude" / "local" / "claude",
            Path("/opt/homebrew/bin/claude"),
            Path("/usr/local/bin/claude"),
        ],
        config_path=h / ".claude.json",
        detect_paths=[h / ".claude", h / ".claude.json"],
        auth={
            "authenticated": claude_authed,
            "method": claude_method,
            "account": str(claude_email) if claude_email else None,
            "organization": str(claude_org) if claude_org else None,
            "plan": str(claude_plan) if claude_plan else None,
            "model": str(claude_model) if claude_model else None,
            "baseUrl": claude_base_url,
            "keyPreview": claude_key_mask or ("helper script" if claude_helper else None),
            "keySource": claude_key_src or ("~/.claude/settings.json (apiKeyHelper)" if claude_helper else ("~/.claude.json (OAuth)" if claude_email else None)),
            "details": claude_details,
        },
        install_cmd="npm install -g @anthropic-ai/claude-code",
        login_cmd="claude",
        login_cmd_remote="claude auth login",
        supports_mcp=True,
    )

    # ------------------------------------------------------------------
    # 2. OpenAI Codex
    # ------------------------------------------------------------------
    codex_auth = _read_json_safe(h / ".codex" / "auth.json")
    codex_toml = _parse_toml_safe(h / ".codex" / "config.toml")
    codex_provider_name = codex_toml.get("model_provider")
    codex_model = codex_toml.get("model")
    codex_providers_tbl = codex_toml.get("model_providers")
    active_codex_prov: dict[str, Any] = {}
    if isinstance(codex_providers_tbl, dict):
        if isinstance(codex_provider_name, str) and isinstance(
            codex_providers_tbl.get(codex_provider_name), dict
        ):
            active_codex_prov = codex_providers_tbl[codex_provider_name]
        for pname, pcfg in codex_providers_tbl.items():
            if isinstance(pcfg, dict):
                pkey_mask = mask_secret(
                    pcfg.get("experimental_bearer_token")
                    or (ev.get(str(pcfg.get("env_key"))) if pcfg.get("env_key") else None)
                )
                custom_providers.append(
                    {
                        "id": f"codex:{pname}",
                        "name": f"Codex · {pcfg.get('name') or pname}",
                        "configured": bool(pkey_mask or pcfg.get("base_url")),
                        "envVar": str(pcfg.get("env_key") or "config.toml"),
                        "maskedKey": pkey_mask,
                        "baseUrl": _safe_url_label(pcfg.get("base_url")),
                        "source": "~/.codex/config.toml",
                    }
                )

    codex_tokens = codex_auth.get("tokens")
    codex_email: str | None = None
    codex_plan: str | None = None
    if isinstance(codex_tokens, dict) and isinstance(codex_tokens.get("id_token"), str):
        claims = _decode_jwt_payload(codex_tokens["id_token"])
        raw_em = claims.get("email")
        if isinstance(raw_em, str) and raw_em:
            codex_email = raw_em
        oai_auth = claims.get("https://api.openai.com/auth")
        if isinstance(oai_auth, dict) and isinstance(oai_auth.get("chatgpt_plan_type"), str):
            codex_plan = oai_auth["chatgpt_plan_type"]

    codex_bearer_mask = mask_secret(active_codex_prov.get("experimental_bearer_token"))
    codex_env_key_name = active_codex_prov.get("env_key")
    codex_custom_env_mask = (
        mask_secret(ev.get(str(codex_env_key_name)))
        if isinstance(codex_env_key_name, str) and codex_env_key_name
        else None
    )
    codex_auth_key_mask = mask_secret(codex_auth.get("OPENAI_API_KEY"))
    codex_env_key_mask = mask_secret(ev.get("OPENAI_API_KEY"))
    codex_base_url = _safe_url_label(
        active_codex_prov.get("base_url") or ev.get("OPENAI_BASE_URL")
    )
    codex_key_mask = (
        codex_bearer_mask
        or codex_custom_env_mask
        or codex_auth_key_mask
        or codex_env_key_mask
    )
    codex_key_src = (
        f"~/.codex/config.toml ({codex_provider_name})"
        if codex_bearer_mask
        else (
            f"env:{codex_env_key_name}"
            if codex_custom_env_mask
            else (
                "~/.codex/auth.json"
                if codex_auth_key_mask
                else ("env:OPENAI_API_KEY" if codex_env_key_mask else None)
            )
        )
    )
    codex_details: list[str] = []
    if codex_provider_name:
        codex_details.append(f"Provider: {codex_provider_name}")
    if codex_toml.get("model_reasoning_effort"):
        codex_details.append(f"Effort: {codex_toml['model_reasoning_effort']}")

    if codex_email:
        codex_method = "oauth"
        codex_authed = True
    elif codex_bearer_mask or codex_custom_env_mask:
        codex_method = "custom_provider"
        codex_authed = True
    elif codex_auth_key_mask or codex_env_key_mask:
        codex_method = "api_key"
        codex_authed = True
    else:
        codex_method = "none"
        codex_authed = False

    codex_agent = _mk_agent(
        aid="codex",
        name="OpenAI Codex",
        cli_names=["codex"],
        extra_bins=[
            h / ".local" / "bin" / "codex",
            Path("/opt/homebrew/bin/codex"),
            Path("/usr/local/bin/codex"),
        ],
        config_path=h / ".codex" / "config.toml",
        detect_paths=[h / ".codex"],
        auth={
            "authenticated": codex_authed,
            "method": codex_method,
            "account": codex_email,
            "organization": None,
            "plan": codex_plan or (str(codex_provider_name) if codex_provider_name else None),
            "model": str(codex_model) if codex_model else None,
            "baseUrl": codex_base_url,
            "keyPreview": codex_key_mask,
            "keySource": codex_key_src or ("~/.codex/auth.json (ChatGPT OAuth)" if codex_email else None),
            "details": codex_details,
        },
        install_cmd="npm install -g @openai/codex",
        login_cmd="codex login",
        login_cmd_remote="codex login --device-auth",
        supports_mcp=True,
    )

    # ------------------------------------------------------------------
    # 3. Antigravity (agy)
    # ------------------------------------------------------------------
    google_accounts = _read_json_safe(h / ".gemini" / "google_accounts.json")
    google_active_email = (
        google_accounts.get("active")
        if isinstance(google_accounts.get("active"), str) and google_accounts.get("active")
        else None
    )
    agy_cli_dir = h / ".gemini" / "antigravity-cli"
    agy_app_dir = h / ".gemini" / "antigravity"
    agy_settings = _read_json_safe(agy_cli_dir / "settings.json")
    agy_state_email: str | None = None
    for state_file in (
        agy_cli_dir / "jetski_state.pbtxt",
        agy_app_dir / "antigravity_state.pbtxt",
    ):
        if state_file.is_file():
            em = _extract_email_from_text(_read_text_safe(state_file, max_bytes=32_768))
            if em:
                agy_state_email = em
                break
    agy_has_session = (
        (agy_cli_dir / "jetski_state.pbtxt").is_file()
        or (agy_app_dir / "antigravity_state.pbtxt").is_file()
        or (agy_cli_dir / "installation_id").is_file()
    )
    agy_key_mask = mask_secret(
        ev.get("ANTIGRAVITY_API_KEY") or ev.get("GEMINI_API_KEY") or ev.get("GOOGLE_API_KEY")
    )
    agy_email = agy_state_email or google_active_email
    if agy_email:
        agy_method = "oauth"
        agy_authed = True
    elif agy_has_session:
        agy_method = "local_session"
        agy_authed = True
    elif agy_key_mask:
        agy_method = "api_key"
        agy_authed = True
    else:
        agy_method = "none"
        agy_authed = False

    agy_agent = _mk_agent(
        aid="agy",
        name="Antigravity (agy)",
        cli_names=["agy"],
        extra_bins=[
            agy_cli_dir / "bin" / "agy",
            h / ".local" / "bin" / "agy",
            Path("/opt/homebrew/bin/agy"),
            Path("/usr/local/bin/agy"),
        ],
        config_path=h / ".gemini" / "config" / "mcp_config.json",
        detect_paths=[agy_cli_dir, agy_app_dir, h / ".gemini" / "config"],
        auth={
            "authenticated": agy_authed,
            "method": agy_method,
            "account": agy_email or ("Signed-in local session" if agy_has_session else None),
            "organization": None,
            "plan": None,
            "model": str(agy_settings.get("model")) if agy_settings.get("model") else None,
            "baseUrl": None,
            "keyPreview": agy_key_mask,
            "keySource": "~/.gemini/antigravity-cli" if agy_has_session else ("env:GEMINI_API_KEY" if agy_key_mask else None),
            "details": [],
        },
        install_cmd="curl -fsSL https://antigravity.google/cli/install.sh | bash",
        login_cmd="agy",
        supports_mcp=True,
    )

    # ------------------------------------------------------------------
    # 4. Gemini CLI
    # ------------------------------------------------------------------
    gemini_settings = _read_json_safe(h / ".gemini" / "settings.json")
    gemini_oauth_creds = _read_json_safe(h / ".gemini" / "oauth_creds.json")
    gemini_key_mask = mask_secret(ev.get("GEMINI_API_KEY") or ev.get("GOOGLE_API_KEY"))
    gemini_vertex = bool(ev.get("GOOGLE_GENAI_USE_VERTEXAI") or ev.get("GOOGLE_CLOUD_PROJECT"))
    gemini_oauth_ok = bool(google_active_email or gemini_oauth_creds.get("access_token") or gemini_oauth_creds.get("refresh_token"))
    gemini_details: list[str] = []
    if ev.get("GOOGLE_CLOUD_PROJECT"):
        gemini_details.append(f"Project: {ev['GOOGLE_CLOUD_PROJECT']}")
    if isinstance(gemini_settings.get("selectedAuthType"), str):
        gemini_details.append(f"Auth: {gemini_settings['selectedAuthType']}")

    if gemini_oauth_ok:
        gemini_method = "oauth"
        gemini_authed = True
    elif gemini_key_mask:
        gemini_method = "api_key"
        gemini_authed = True
    elif gemini_vertex:
        gemini_method = "custom_provider"
        gemini_authed = True
    else:
        gemini_method = "none"
        gemini_authed = False

    gemini_agent = _mk_agent(
        aid="gemini",
        name="Gemini CLI",
        cli_names=["gemini"],
        extra_bins=[
            h / ".local" / "bin" / "gemini",
            Path("/opt/homebrew/bin/gemini"),
            Path("/usr/local/bin/gemini"),
        ],
        config_path=h / ".gemini" / "settings.json",
        detect_paths=[h / ".gemini" / "settings.json", h / ".gemini" / "oauth_creds.json"],
        auth={
            "authenticated": gemini_authed,
            "method": gemini_method,
            "account": google_active_email,
            "organization": None,
            "plan": "Vertex AI" if gemini_vertex else None,
            "model": str(gemini_settings.get("model")) if isinstance(gemini_settings.get("model"), str) else None,
            "baseUrl": None,
            "keyPreview": gemini_key_mask,
            "keySource": "~/.gemini/oauth_creds.json" if gemini_oauth_ok else ("env:GEMINI_API_KEY" if ev.get("GEMINI_API_KEY") else ("env:GOOGLE_API_KEY" if ev.get("GOOGLE_API_KEY") else None)),
            "details": gemini_details,
        },
        install_cmd="npm install -g @google/gemini-cli",
        login_cmd="gemini",
        login_cmd_remote="NO_BROWSER=true gemini",
        supports_mcp=True,
    )

    # ------------------------------------------------------------------
    # 5. Cursor / Cursor Agent
    # ------------------------------------------------------------------
    cursor_cli_cfg = _read_json_safe(h / ".cursor" / "cli-config.json")
    cursor_storage_paths = [
        h / "Library" / "Application Support" / "Cursor" / "User" / "globalStorage" / "storage.json",
        h / ".config" / "Cursor" / "User" / "globalStorage" / "storage.json",
    ]
    cursor_email: str | None = None
    cursor_plan: str | None = None
    for sp in cursor_storage_paths:
        st = _read_json_safe(sp)
        if st:
            em = st.get("cursorAuth/cachedEmail") or st.get("email")
            if isinstance(em, str) and em:
                cursor_email = em
            pl = st.get("cursorAuth/stripeMembershipType")
            if isinstance(pl, str) and pl:
                cursor_plan = pl
            break
    if not cursor_email and isinstance(cursor_cli_cfg.get("email"), str):
        cursor_email = cursor_cli_cfg["email"]
    cursor_key_mask = mask_secret(ev.get("CURSOR_API_KEY"))
    cursor_app_exists = Path("/Applications/Cursor.app").exists()

    if cursor_key_mask:
        cursor_method = "api_key"
        cursor_authed = True
    elif cursor_email:
        cursor_method = "oauth"
        cursor_authed = True
    else:
        cursor_method = "none"
        cursor_authed = False

    cursor_agent = _mk_agent(
        aid="cursor",
        name="Cursor",
        cli_names=["cursor-agent", "cursor"],
        extra_bins=[
            h / ".local" / "bin" / "cursor-agent",
            Path("/Applications/Cursor.app/Contents/Resources/app/bin/cursor"),
        ],
        config_path=h / ".cursor" / "mcp.json",
        detect_paths=[
            h / ".cursor",
            *( [Path("/Applications/Cursor.app")] if cursor_app_exists else [] ),
        ],
        auth={
            "authenticated": cursor_authed,
            "method": cursor_method,
            "account": cursor_email,
            "organization": None,
            "plan": cursor_plan,
            "model": str(cursor_cli_cfg.get("model")) if isinstance(cursor_cli_cfg.get("model"), str) else None,
            "baseUrl": None,
            "keyPreview": cursor_key_mask,
            "keySource": "env:CURSOR_API_KEY" if cursor_key_mask else ("Cursor local auth" if cursor_email else None),
            "details": [],
        },
        install_cmd="curl https://cursor.com/install -fsS | bash",
        login_cmd="cursor-agent login",
        supports_mcp=True,
    )

    # ------------------------------------------------------------------
    # 6. OpenCode
    # ------------------------------------------------------------------
    opencode_cfg = _read_json_safe(h / ".config" / "opencode" / "opencode.json")
    opencode_auth = _read_json_safe(h / ".local" / "share" / "opencode" / "auth.json")
    oc_providers: list[str] = []
    oc_first_mask: str | None = None
    for pname, pval in opencode_auth.items():
        if isinstance(pval, dict):
            oc_providers.append(str(pname))
            pmask = mask_secret(pval.get("key") or pval.get("apiKey") or pval.get("access"))
            if pmask and not oc_first_mask:
                oc_first_mask = pmask
            custom_providers.append(
                {
                    "id": f"opencode:{pname}",
                    "name": f"OpenCode · {pname}",
                    "configured": bool(pmask or pval.get("type")),
                    "envVar": str(pval.get("type") or "auth.json"),
                    "maskedKey": pmask,
                    "baseUrl": _safe_url_label(pval.get("baseURL") or pval.get("baseUrl")),
                    "source": "~/.local/share/opencode/auth.json",
                }
            )
    oc_authed = len(oc_providers) > 0 or bool(ev.get("ANTHROPIC_API_KEY") or ev.get("OPENAI_API_KEY"))
    oc_method = "api_key" if len(oc_providers) > 0 else ("api_key" if oc_authed else "none")
    opencode_agent = _mk_agent(
        aid="opencode",
        name="OpenCode",
        cli_names=["opencode"],
        extra_bins=[
            h / ".opencode" / "bin" / "opencode",
            h / ".local" / "bin" / "opencode",
            Path("/opt/homebrew/bin/opencode"),
        ],
        config_path=h / ".config" / "opencode" / "opencode.json",
        detect_paths=[h / ".config" / "opencode", h / ".local" / "share" / "opencode"],
        auth={
            "authenticated": oc_authed,
            "method": oc_method,
            "account": f"{len(oc_providers)} provider(s): {', '.join(oc_providers[:4])}" if oc_providers else None,
            "organization": None,
            "plan": None,
            "model": str(opencode_cfg.get("model")) if isinstance(opencode_cfg.get("model"), str) else None,
            "baseUrl": None,
            "keyPreview": oc_first_mask,
            "keySource": "~/.local/share/opencode/auth.json" if oc_providers else None,
            "details": [f"Providers: {', '.join(oc_providers)}"] if oc_providers else [],
        },
        install_cmd="curl -fsSL https://opencode.ai/install | bash",
        login_cmd="opencode auth login",
        supports_mcp=True,
    )

    # ------------------------------------------------------------------
    # 7. Aider
    # ------------------------------------------------------------------
    aider_conf = h / ".aider.conf.yml"
    aider_txt = _read_text_safe(aider_conf)
    aider_model_m = re.search(r"(?m)^\s*model\s*:\s*([^\s#]+)", aider_txt)
    aider_base_m = re.search(r"(?m)^\s*openai-api-base\s*:\s*([^\s#]+)", aider_txt)
    aider_key_mask = mask_secret(
        ev.get("ANTHROPIC_API_KEY")
        or ev.get("OPENAI_API_KEY")
        or ev.get("DEEPSEEK_API_KEY")
        or ev.get("OPENROUTER_API_KEY")
        or ev.get("GEMINI_API_KEY")
    )
    aider_authed = bool(aider_key_mask) or bool(re.search(r"(?m)^\s*api-key\s*:", aider_txt))
    aider_agent = _mk_agent(
        aid="aider",
        name="Aider",
        cli_names=["aider"],
        extra_bins=[h / ".local" / "bin" / "aider"],
        config_path=aider_conf,
        detect_paths=[aider_conf],
        auth={
            "authenticated": aider_authed,
            "method": "api_key" if aider_authed else "none",
            "account": None,
            "organization": None,
            "plan": None,
            "model": aider_model_m.group(1).strip("'\"") if aider_model_m else None,
            "baseUrl": _safe_url_label(aider_base_m.group(1).strip("'\"")) if aider_base_m else None,
            "keyPreview": aider_key_mask,
            "keySource": "~/.aider.conf.yml" if re.search(r"(?m)^\s*api-key\s*:", aider_txt) else ("env" if aider_key_mask else None),
            "details": [],
        },
        install_cmd="command -v uv >/dev/null 2>&1 && uv tool install aider-chat || pip install --user aider-chat",
        login_cmd="aider",
        supports_mcp=False,
    )

    # ------------------------------------------------------------------
    # 8. GitHub Copilot CLI
    # ------------------------------------------------------------------
    gh_hosts_path = h / ".config" / "gh" / "hosts.yml"
    gh_hosts_txt = _read_text_safe(gh_hosts_path)
    gh_user_m = re.search(r"(?m)^\s*user\s*:\s*([^\s#]+)", gh_hosts_txt)
    gh_user = gh_user_m.group(1).strip("'\"") if gh_user_m else None
    gh_token_mask = mask_secret(ev.get("GITHUB_TOKEN") or ev.get("GH_TOKEN"))
    gh_copilot_ext = h / ".local" / "share" / "gh" / "extensions" / "gh-copilot"
    copilot_authed = bool(gh_user or gh_token_mask)
    copilot_agent = _mk_agent(
        aid="copilot",
        name="GitHub Copilot CLI",
        cli_names=["copilot"],
        extra_bins=[h / ".local" / "bin" / "copilot"],
        config_path=gh_hosts_path,
        detect_paths=[gh_copilot_ext, h / ".copilot"],
        auth={
            "authenticated": copilot_authed,
            "method": "oauth" if gh_user else ("api_key" if gh_token_mask else "none"),
            "account": f"@{gh_user}" if gh_user else None,
            "organization": None,
            "plan": None,
            "model": None,
            "baseUrl": None,
            "keyPreview": gh_token_mask,
            "keySource": "~/.config/gh/hosts.yml" if gh_user else ("env:GITHUB_TOKEN" if gh_token_mask else None),
            "details": [],
        },
        install_cmd="npm install -g @github/copilot",
        login_cmd="gh auth login --web",
        login_cmd_remote="gh auth login --web",
        supports_mcp=False,
    )

    agents = [
        claude_agent,
        codex_agent,
        agy_agent,
        gemini_agent,
        cursor_agent,
        opencode_agent,
        aider_agent,
        copilot_agent,
    ]

    if include_versions:
        cli_paths = [str(a["cliPath"]) for a in agents if a.get("cliPath")]
        if cli_paths:
            with ThreadPoolExecutor(max_workers=min(6, len(cli_paths))) as pool:
                vers = list(pool.map(_probe_version, cli_paths))
            ver_by_path = dict(zip(cli_paths, vers))
            for a in agents:
                cp = a.get("cliPath")
                if cp:
                    a["version"] = ver_by_path.get(str(cp))

    # ------------------------------------------------------------------
    # Global Provider API-Key Matrix (strictly redacted)
    # ------------------------------------------------------------------
    provider_specs: list[tuple[str, str, list[str], str | None]] = [
        ("anthropic", "Anthropic", ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"], "ANTHROPIC_BASE_URL"),
        ("openai", "OpenAI", ["OPENAI_API_KEY"], "OPENAI_BASE_URL"),
        ("gemini", "Google Gemini", ["GEMINI_API_KEY", "GOOGLE_API_KEY"], None),
        ("deepseek", "DeepSeek", ["DEEPSEEK_API_KEY"], "DEEPSEEK_BASE_URL"),
        ("openrouter", "OpenRouter", ["OPENROUTER_API_KEY"], None),
        ("cursor", "Cursor", ["CURSOR_API_KEY"], None),
        ("dashscope", "Alibaba DashScope / Qwen", ["DASHSCOPE_API_KEY"], None),
        ("moonshot", "Moonshot / Kimi", ["MOONSHOT_API_KEY"], None),
        ("zhipu", "Zhipu / GLM", ["ZHIPU_API_KEY", "ZHIPUAI_API_KEY"], None),
        ("bedrock", "AWS Bedrock", ["AWS_BEARER_TOKEN_BEDROCK", "AWS_ACCESS_KEY_ID"], None),
        ("github", "GitHub / Copilot", ["GITHUB_TOKEN", "GH_TOKEN"], None),
    ]
    providers: list[dict[str, Any]] = []
    for pid, pname, env_keys, base_var in provider_specs:
        found_var: str | None = None
        found_mask: str | None = None
        source: str | None = None
        base_url = _safe_url_label(ev.get(base_var)) if base_var else None

        for ek in env_keys:
            m = mask_secret(ev.get(ek))
            if m:
                found_var = ek
                found_mask = m
                source = f"env:{ek}"
                break

        # Merge config-file keys for Anthropic / OpenAI / GitHub when not in process env
        if pid == "anthropic":
            if not base_url and claude_base_url:
                base_url = claude_base_url
            if not found_mask and claude_key_mask:
                found_mask = claude_key_mask
                found_var = "ANTHROPIC_API_KEY"
                source = claude_key_src
            elif not found_mask and claude_helper:
                found_mask = "helper script"
                found_var = "apiKeyHelper"
                source = "~/.claude/settings.json"
        elif pid == "openai":
            if not base_url and codex_base_url:
                base_url = codex_base_url
            if not found_mask and codex_auth_key_mask:
                found_mask = codex_auth_key_mask
                found_var = "OPENAI_API_KEY"
                source = "~/.codex/auth.json"
        elif pid == "github" and not found_mask and gh_user:
            found_mask = f"oauth (@{gh_user})"
            found_var = "gh auth"
            source = "~/.config/gh/hosts.yml"

        providers.append(
            {
                "id": pid,
                "name": pname,
                "configured": bool(found_mask),
                "envVar": found_var or env_keys[0],
                "maskedKey": found_mask,
                "baseUrl": base_url,
                "source": source,
            }
        )

    # Append discovered custom providers (OneAPI, Codex custom providers, OpenCode auth providers)
    seen_custom: set[str] = set()
    for cp in custom_providers:
        cid = str(cp.get("id") or "")
        if cid and cid not in seen_custom:
            seen_custom.add(cid)
            providers.append(cp)

    installed_count = sum(1 for a in agents if a["installed"])
    ready_count = sum(1 for a in agents if a["status"] == "ready")
    needs_auth_count = sum(1 for a in agents if a["status"] == "needs_auth")
    mcp_count = sum(1 for a in agents if a["mcpConfigured"])
    providers_configured = sum(1 for p in providers if p["configured"])

    result: dict[str, Any] = {
        "ok": True,
        "nodeId": node_id,
        "host": {
            "user": getpass.getuser(),
            "home": str(h),
            "hostname": socket.gethostname(),
            "os": platform.system(),
            "arch": platform.machine(),
        },
        "summary": {
            "total": len(agents),
            "installed": installed_count,
            "ready": ready_count,
            "needsAuth": needs_auth_count,
            "missing": len(agents) - installed_count,
            "mcpConfigured": mcp_count,
            "providersConfigured": providers_configured,
        },
        "agents": agents,
        "providers": providers,
        "checkedAt": time.time(),
    }

    if env is None and home is None:
        _DOCTOR_CACHE[cache_key] = (now, result)
    return result


# Compact, zero-dependency, Python 3.8+ remote probe script used ONLY when a
# remote node is a stock Vanilla Jupyter Server or an older OrbitTerm version
# that doesn't yet expose `/lab/api/agent-doctor`. All secrets are masked on
# the remote machine before anything is printed.
_REMOTE_PROBE_PY = r"""
import base64, getpass, json, os, platform, re, shutil, socket, subprocess, time
from pathlib import Path

h = Path.home()
ev = dict(os.environ)

def mask(raw):
    if not isinstance(raw, str):
        return None
    s = raw.strip()
    if not s or s.lower() in ("null", "none", "your-api-key", "changeme"):
        return None
    return "••••" if len(s) <= 8 else f"{s[:4]}…{s[-4:]}"

def rjson(p):
    try:
        if not p.is_file():
            return {}
        d = json.loads(p.read_text(encoding="utf-8", errors="replace"))
        return d if isinstance(d, dict) else {}
    except Exception:
        return {}

def rtxt(p, lim=131072):
    try:
        if not p.is_file():
            return ""
        return p.read_bytes()[:lim].decode("utf-8", errors="replace")
    except Exception:
        return ""

def clean_url(u):
    if not isinstance(u, str) or not u.strip():
        return None
    return re.sub(r"://[^/@]+@", "://", u.strip()).split("?", 1)[0][:96]

def find_cli(names, extras=()):
    for n in names:
        f = shutil.which(n)
        if f:
            return f
    for p in extras:
        if p.is_file() and os.access(p, os.X_OK):
            return str(p)
    return None

def ver(p):
    if not p:
        return None
    try:
        r = subprocess.run([p, "--version"], stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=1.5)
        line = ((r.stdout or r.stderr) or "").strip().splitlines()[0].strip()
        m = re.search(r"(\d+\.\d+(?:\.\d+[^\s,]*)?)", line)
        return m.group(1) if m else line[:32]
    except Exception:
        return None

def jwt_payload(tok):
    try:
        p = tok.split(".")[1]
        p += "=" * ((4 - len(p) % 4) % 4)
        d = json.loads(base64.urlsafe_b64decode(p).decode("utf-8", errors="replace"))
        return d if isinstance(d, dict) else {}
    except Exception:
        return {}

def mk(aid, name, clis, extras, cfg, dpaths, auth, icmd, lcmd, mcp_ok, sk_ok, smcp, lcmd_r=None):
    cp = find_cli(clis, extras)
    cf = any(x.exists() for x in dpaths)
    inst = bool(cp) or cf
    st = "not_installed" if not inst else ("ready" if auth.get("authenticated") else "needs_auth")
    return {
        "id": aid, "name": name, "cli": clis[0], "installed": inst,
        "cliFound": bool(cp), "cliPath": cp, "version": ver(cp) if cp else None,
        "configFound": cf, "configPath": str(cfg), "status": st, "auth": auth,
        "supportsMcp": smcp, "mcpConfigured": bool(mcp_ok), "skillInstalled": bool(sk_ok),
        "installCmd": icmd, "loginCmd": lcmd, "loginCmdRemote": lcmd_r or lcmd,
    }

cj = rjson(h / ".claude.json")
cs = rjson(h / ".claude" / "settings.json")
csl = rjson(h / ".claude" / "settings.local.json")
cenv = {}
for src in (cs.get("env"), csl.get("env")):
    if isinstance(src, dict):
        cenv.update(src)
coa = cj.get("oauthAccount") if isinstance(cj.get("oauthAccount"), dict) else {}
cem = coa.get("emailAddress") or coa.get("displayName")
chelper = cs.get("apiKeyHelper") or csl.get("apiKeyHelper")
cmodel = cs.get("model") or csl.get("model") or cenv.get("ANTHROPIC_MODEL")
ckey = mask(cenv.get("ANTHROPIC_API_KEY") or cenv.get("ANTHROPIC_AUTH_TOKEN") or ev.get("ANTHROPIC_API_KEY") or ev.get("ANTHROPIC_AUTH_TOKEN"))
cburl = clean_url(cenv.get("ANTHROPIC_BASE_URL") or ev.get("ANTHROPIC_BASE_URL"))
cauthed = bool(chelper or ckey or cem or isinstance(rjson(h / ".claude" / ".credentials.json").get("claudeAiOauth"), dict))
cmethod = "api_key_helper" if chelper else ("api_key" if ckey else ("oauth" if cem else "none"))

xa = rjson(h / ".codex" / "auth.json")
xt = rtxt(h / ".codex" / "config.toml")
xem = None
xplan = None
if isinstance(xa.get("tokens"), dict) and isinstance(xa["tokens"].get("id_token"), str):
    cl = jwt_payload(xa["tokens"]["id_token"])
    xem = cl.get("email") if isinstance(cl.get("email"), str) else None
    oa = cl.get("https://api.openai.com/auth")
    if isinstance(oa, dict):
        xplan = oa.get("chatgpt_plan_type")
xm_prov = re.search(r'(?m)^\s*model_provider\s*=\s*"([^"]+)"', xt)
xm_mod = re.search(r'(?m)^\s*model\s*=\s*"([^"]+)"', xt)
xm_url = re.search(r'(?m)^\s*base_url\s*=\s*"([^"]+)"', xt)
xm_btok = re.search(r'(?m)^\s*experimental_bearer_token\s*=\s*"([^"]+)"', xt)
xkey = mask((xm_btok.group(1) if xm_btok else None) or xa.get("OPENAI_API_KEY") or ev.get("OPENAI_API_KEY"))
xauthed = bool(xem or xkey)

ga = rjson(h / ".gemini" / "google_accounts.json")
gem = ga.get("active") if isinstance(ga.get("active"), str) and ga.get("active") else None
gkey = mask(ev.get("GEMINI_API_KEY") or ev.get("GOOGLE_API_KEY"))
gs = rjson(h / ".gemini" / "settings.json")
goc = rjson(h / ".gemini" / "oauth_creds.json")
agy_sess = (h / ".gemini" / "antigravity-cli" / "jetski_state.pbtxt").is_file() or (h / ".gemini" / "antigravity" / "antigravity_state.pbtxt").is_file()

oca = rjson(h / ".local" / "share" / "opencode" / "auth.json")
ocp = [k for k, v in oca.items() if isinstance(v, dict)]
ocm = next((mask(v.get("key") or v.get("apiKey") or v.get("access")) for v in oca.values() if isinstance(v, dict) and mask(v.get("key") or v.get("apiKey") or v.get("access"))), None)

ght = rtxt(h / ".config" / "gh" / "hosts.yml")
ghu = re.search(r"(?m)^\s*user\s*:\s*([^\s#]+)", ght)
gh_user = ghu.group(1).strip("'\"") if ghu else None
gh_tok = mask(ev.get("GITHUB_TOKEN") or ev.get("GH_TOKEN"))

agents = [
    mk("claude", "Claude Code", ["claude"], [h / ".local/bin/claude", h / ".claude/local/claude"], h / ".claude.json", [h / ".claude", h / ".claude.json"],
       {"authenticated": cauthed, "method": cmethod, "account": cem, "organization": coa.get("organizationName"), "plan": coa.get("seatTier") or coa.get("billingType"), "model": cmodel, "baseUrl": cburl, "keyPreview": ckey or ("helper script" if chelper else None), "keySource": "~/.claude/settings.json" if (chelper or cenv.get("ANTHROPIC_API_KEY")) else ("env:ANTHROPIC_API_KEY" if ev.get("ANTHROPIC_API_KEY") else None), "details": ["apiKeyHelper active"] if chelper else []},
       "npm install -g @anthropic-ai/claude-code", "claude", isinstance(cj.get("mcpServers"), dict) and "orbitterm" in cj["mcpServers"], (h / ".claude/skills/orbitterm/SKILL.md").is_file(), True, "claude auth login"),
    mk("codex", "OpenAI Codex", ["codex"], [h / ".local/bin/codex"], h / ".codex/config.toml", [h / ".codex"],
       {"authenticated": xauthed, "method": "oauth" if xem else ("custom_provider" if xm_btok else ("api_key" if xkey else "none")), "account": xem, "organization": None, "plan": xplan or (xm_prov.group(1) if xm_prov else None), "model": xm_mod.group(1) if xm_mod else None, "baseUrl": clean_url(xm_url.group(1) if xm_url else ev.get("OPENAI_BASE_URL")), "keyPreview": xkey, "keySource": "~/.codex/config.toml" if xm_btok else ("~/.codex/auth.json" if xa.get("OPENAI_API_KEY") else ("env:OPENAI_API_KEY" if ev.get("OPENAI_API_KEY") else None)), "details": [f"Provider: {xm_prov.group(1)}"] if xm_prov else []},
       "npm install -g @openai/codex", "codex login", bool(re.search(r"(?m)^\s*\[mcp_servers\.orbitterm\]", xt)), (h / ".codex/skills/orbitterm/SKILL.md").is_file(), True, "codex login --device-auth"),
    mk("agy", "Antigravity (agy)", ["agy"], [h / ".gemini/antigravity-cli/bin/agy", h / ".local/bin/agy"], h / ".gemini/config/mcp_config.json", [h / ".gemini/antigravity-cli", h / ".gemini/antigravity"],
       {"authenticated": bool(gem or agy_sess or gkey), "method": "oauth" if gem else ("local_session" if agy_sess else ("api_key" if gkey else "none")), "account": gem or ("Signed-in local session" if agy_sess else None), "organization": None, "plan": None, "model": None, "baseUrl": None, "keyPreview": gkey, "keySource": "~/.gemini/antigravity-cli" if agy_sess else None, "details": []},
       "curl -fsSL https://antigravity.google/cli/install.sh | bash", "agy", isinstance(rjson(h / ".gemini/config/mcp_config.json").get("mcpServers"), dict) and "orbitterm" in rjson(h / ".gemini/config/mcp_config.json")["mcpServers"], (h / ".agents/skills/orbitterm/SKILL.md").is_file(), True),
    mk("gemini", "Gemini CLI", ["gemini"], [h / ".local/bin/gemini"], h / ".gemini/settings.json", [h / ".gemini/settings.json", h / ".gemini/oauth_creds.json"],
       {"authenticated": bool(gem or goc or gkey), "method": "oauth" if (gem or goc) else ("api_key" if gkey else "none"), "account": gem, "organization": None, "plan": None, "model": gs.get("model") if isinstance(gs.get("model"), str) else None, "baseUrl": None, "keyPreview": gkey, "keySource": "~/.gemini/oauth_creds.json" if goc else ("env:GEMINI_API_KEY" if gkey else None), "details": []},
       "npm install -g @google/gemini-cli", "gemini", isinstance(gs.get("mcpServers"), dict) and "orbitterm" in gs["mcpServers"], (h / ".agents/skills/orbitterm/SKILL.md").is_file(), True, "NO_BROWSER=true gemini"),
    mk("cursor", "Cursor", ["cursor-agent", "cursor"], [h / ".local/bin/cursor-agent"], h / ".cursor/mcp.json", [h / ".cursor"],
       {"authenticated": bool(mask(ev.get("CURSOR_API_KEY"))), "method": "api_key" if mask(ev.get("CURSOR_API_KEY")) else "none", "account": None, "organization": None, "plan": None, "model": None, "baseUrl": None, "keyPreview": mask(ev.get("CURSOR_API_KEY")), "keySource": "env:CURSOR_API_KEY" if mask(ev.get("CURSOR_API_KEY")) else None, "details": []},
       "curl https://cursor.com/install -fsS | bash", "cursor-agent login", isinstance(rjson(h / ".cursor/mcp.json").get("mcpServers"), dict) and "orbitterm" in rjson(h / ".cursor/mcp.json")["mcpServers"], (h / ".agents/skills/orbitterm/SKILL.md").is_file(), True),
    mk("opencode", "OpenCode", ["opencode"], [h / ".opencode/bin/opencode", h / ".local/bin/opencode"], h / ".config/opencode/opencode.json", [h / ".config/opencode", h / ".local/share/opencode"],
       {"authenticated": bool(ocp), "method": "api_key" if ocp else "none", "account": f"{len(ocp)} provider(s): {', '.join(ocp[:4])}" if ocp else None, "organization": None, "plan": None, "model": None, "baseUrl": None, "keyPreview": ocm, "keySource": "~/.local/share/opencode/auth.json" if ocp else None, "details": []},
       "curl -fsSL https://opencode.ai/install | bash", "opencode auth login", isinstance(rjson(h / ".config/opencode/opencode.json").get("mcp"), dict) and "orbitterm" in rjson(h / ".config/opencode/opencode.json")["mcp"], (h / ".config/opencode/skills/orbitterm/SKILL.md").is_file(), True),
    mk("aider", "Aider", ["aider"], [h / ".local/bin/aider"], h / ".aider.conf.yml", [h / ".aider.conf.yml"],
       {"authenticated": bool(ckey or xkey or mask(ev.get("DEEPSEEK_API_KEY")) or mask(ev.get("OPENROUTER_API_KEY"))), "method": "api_key" if (ckey or xkey) else "none", "account": None, "organization": None, "plan": None, "model": None, "baseUrl": None, "keyPreview": ckey or xkey, "keySource": "env" if (ckey or xkey) else None, "details": []},
       "command -v uv >/dev/null 2>&1 && uv tool install aider-chat || pip install --user aider-chat", "aider", False, False, False),
    mk("copilot", "GitHub Copilot CLI", ["copilot"], [h / ".local/bin/copilot"], h / ".config/gh/hosts.yml", [h / ".local/share/gh/extensions/gh-copilot", h / ".copilot"],
       {"authenticated": bool(gh_user or gh_tok), "method": "oauth" if gh_user else ("api_key" if gh_tok else "none"), "account": f"@{gh_user}" if gh_user else None, "organization": None, "plan": None, "model": None, "baseUrl": None, "keyPreview": gh_tok, "keySource": "~/.config/gh/hosts.yml" if gh_user else None, "details": []},
       "npm install -g @github/copilot", "gh auth login", False, False, False),
]

pspecs = [
    ("anthropic", "Anthropic", ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"], "ANTHROPIC_BASE_URL"),
    ("openai", "OpenAI", ["OPENAI_API_KEY"], "OPENAI_BASE_URL"),
    ("gemini", "Google Gemini", ["GEMINI_API_KEY", "GOOGLE_API_KEY"], None),
    ("deepseek", "DeepSeek", ["DEEPSEEK_API_KEY"], "DEEPSEEK_BASE_URL"),
    ("openrouter", "OpenRouter", ["OPENROUTER_API_KEY"], None),
    ("cursor", "Cursor", ["CURSOR_API_KEY"], None),
    ("dashscope", "Alibaba DashScope / Qwen", ["DASHSCOPE_API_KEY"], None),
    ("moonshot", "Moonshot / Kimi", ["MOONSHOT_API_KEY"], None),
    ("zhipu", "Zhipu / GLM", ["ZHIPU_API_KEY", "ZHIPUAI_API_KEY"], None),
    ("bedrock", "AWS Bedrock", ["AWS_BEARER_TOKEN_BEDROCK", "AWS_ACCESS_KEY_ID"], None),
    ("github", "GitHub / Copilot", ["GITHUB_TOKEN", "GH_TOKEN"], None),
]
providers = []
for pid, pname, eks, bvar in pspecs:
    fv = None; fm = None; src = None
    bu = clean_url(ev.get(bvar)) if bvar else None
    for ek in eks:
        m = mask(ev.get(ek))
        if m:
            fv = ek; fm = m; src = f"env:{ek}"; break
    if pid == "anthropic":
        bu = bu or cburl
        if not fm and ckey: fm = ckey; fv = "ANTHROPIC_API_KEY"; src = "~/.claude/settings.json"
        elif not fm and chelper: fm = "helper script"; fv = "apiKeyHelper"; src = "~/.claude/settings.json"
    elif pid == "openai":
        if not fm and mask(xa.get("OPENAI_API_KEY")): fm = mask(xa.get("OPENAI_API_KEY")); fv = "OPENAI_API_KEY"; src = "~/.codex/auth.json"
    elif pid == "github" and not fm and gh_user:
        fm = f"oauth (@{gh_user})"; fv = "gh auth"; src = "~/.config/gh/hosts.yml"
    providers.append({"id": pid, "name": pname, "configured": bool(fm), "envVar": fv or eks[0], "maskedKey": fm, "baseUrl": bu, "source": src})

res = {
    "ok": True,
    "host": {"user": getpass.getuser(), "home": str(h), "hostname": socket.gethostname(), "os": platform.system(), "arch": platform.machine()},
    "summary": {
        "total": len(agents),
        "installed": sum(1 for a in agents if a["installed"]),
        "ready": sum(1 for a in agents if a["status"] == "ready"),
        "needsAuth": sum(1 for a in agents if a["status"] == "needs_auth"),
        "missing": sum(1 for a in agents if not a["installed"]),
        "mcpConfigured": sum(1 for a in agents if a["mcpConfigured"]),
        "providersConfigured": sum(1 for p in providers if p["configured"]),
    },
    "agents": agents,
    "providers": providers,
    "checkedAt": time.time(),
}
print("__ORBIT_DOCTOR_JSON_START__" + json.dumps(res, ensure_ascii=False) + "__ORBIT_DOCTOR_JSON_END__")
""".strip()


def _build_remote_probe_command() -> str:
    b64 = base64.b64encode(_REMOTE_PROBE_PY.encode("utf-8")).decode("ascii")
    return f"python3 -c {shlex.quote(f'import base64; exec(base64.b64decode({b64!r}))')}"


def _parse_probe_stdout(stdout: str, node_id: str) -> dict[str, Any]:
    start = stdout.find(_START_MARKER)
    end = stdout.find(_END_MARKER)
    if start == -1 or end == -1 or end <= start:
        raise ValueError("Remote probe did not return structured Agent Doctor JSON")
    payload = stdout[start + len(_START_MARKER) : end]
    data = json.loads(payload)
    if not isinstance(data, dict):
        raise ValueError("Invalid Agent Doctor payload")
    data["nodeId"] = node_id
    return data


_REMOTE_DOCTOR_CACHE: dict[str, tuple[float, dict[str, Any]]] = {}
_REMOTE_DOCTOR_TTL_SECONDS = 45.0


def invalidate_remote_doctor_cache(node_id: str | None = None) -> None:
    """Clear cached remote Agent Doctor results after config or profile changes."""
    if node_id is None:
        _REMOTE_DOCTOR_CACHE.clear()
    else:
        _REMOTE_DOCTOR_CACHE.pop(node_id, None)


async def inspect_remote_node_agents(
    settings: dict[str, Any],
    node_id: str,
    *,
    force_refresh: bool = False,
) -> dict[str, Any]:
    """Inspect agents, accounts, and masked API keys on any remote OrbitTerm or stock Jupyter node."""
    now = time.time()
    if not force_refresh:
        cached = _REMOTE_DOCTOR_CACHE.get(node_id)
        if cached and (now - cached[0]) < _REMOTE_DOCTOR_TTL_SECONDS:
            return cached[1]

    from .jupyter_control import _is_http_404_or_405, exec_on_vanilla_jupyter
    from .node_ws_tunnel import get_node_ws_manager
    from .remote_nodes_handler import get_remote_node_registry

    ws_mgr = get_node_ws_manager(settings)
    registry = get_remote_node_registry(settings)
    node = registry.get_node(node_id)
    ch = ws_mgr.get_channel(node_id)

    # 1. Prefer native `/lab/api/agent-doctor` on remote OrbitTerm nodes when reachable via HTTP
    if node is not None and registry.get_node_flavor(node_id) != "vanilla":
        try:
            q = "?refresh=1" if force_refresh else ""
            res = await asyncio.to_thread(
                registry.request_json,
                node,
                "GET",
                f"/lab/api/agent-doctor{q}",
                None,
                10.0,
            )
            if isinstance(res, dict) and res.get("ok") and isinstance(res.get("agents"), list):
                res["nodeId"] = node_id
                res["nodeName"] = node.get("name") or node_id
                res["source"] = "native"
                _REMOTE_DOCTOR_CACHE[node_id] = (time.time(), res)
                return res
        except Exception as err:
            if _is_http_404_or_405(err):
                pass
            elif ch is None:
                # Fall through to remote exec probe if HTTP failed on an older node
                pass

    # 2. Fallback: run the self-contained read-only secret-masking probe over WS / HTTP / Vanilla exec
    probe_cmd = _build_remote_probe_command()
    if ch is not None:
        exec_res = await ch.rpc("exec", {"command": probe_cmd, "timeout": 18.0}, timeout=22.0)
        stdout = str(exec_res.get("stdout") or "") if isinstance(exec_res, dict) else ""
        if not stdout or _START_MARKER not in stdout:
            err_msg = str(exec_res.get("stderr") or exec_res.get("error") or "Remote probe failed") if isinstance(exec_res, dict) else "Remote probe failed"
            raise RuntimeError(err_msg)
        parsed = _parse_probe_stdout(stdout, node_id)
        parsed["nodeName"] = ch.name
        parsed["source"] = f"probe:{ch.transport}"
        _REMOTE_DOCTOR_CACHE[node_id] = (time.time(), parsed)
        return parsed

    if node is None:
        raise web.HTTPError(404, reason=f"Remote node not found: {node_id}")

    if registry.get_node_flavor(node_id) == "vanilla":
        exec_res = await exec_on_vanilla_jupyter(settings, node, probe_cmd, timeout=20.0)
        parsed = _parse_probe_stdout(str(exec_res.get("stdout") or ""), node_id)
        parsed["nodeName"] = node.get("name") or node_id
        parsed["source"] = "probe:vanilla"
        _REMOTE_DOCTOR_CACHE[node_id] = (time.time(), parsed)
        return parsed

    try:
        exec_res = await asyncio.to_thread(
            registry.request_json,
            node,
            "POST",
            "/lab/api/exec",
            {"command": probe_cmd, "timeout": 18.0},
            22.0,
        )
        parsed = _parse_probe_stdout(str(exec_res.get("stdout") or ""), node_id)
        parsed["nodeName"] = node.get("name") or node_id
        parsed["source"] = "probe:http"
        _REMOTE_DOCTOR_CACHE[node_id] = (time.time(), parsed)
        return parsed
    except Exception as err:
        if _is_http_404_or_405(err):
            registry.set_node_flavor(node_id, "vanilla")
            exec_res = await exec_on_vanilla_jupyter(settings, node, probe_cmd, timeout=20.0)
            parsed = _parse_probe_stdout(str(exec_res.get("stdout") or ""), node_id)
            parsed["nodeName"] = node.get("name") or node_id
            parsed["source"] = "probe:vanilla"
            _REMOTE_DOCTOR_CACHE[node_id] = (time.time(), parsed)
            return parsed
        raise


class AgentDoctorHandler(APIHandler):
    """Inspect installed AI coding agents, accounts, and masked API keys on local or remote nodes."""

    auth_resource = "terminals"

    @web.authenticated
    @authorized
    async def get(self) -> None:
        node_id = self.get_query_argument("node", default="local").strip() or "local"
        force_refresh = self.get_query_argument("refresh", default="0").strip() in (
            "1",
            "true",
            "yes",
        )
        include_versions = self.get_query_argument("versions", default="1").strip() not in (
            "0",
            "false",
            "no",
        )
        try:
            if node_id == "local":
                res = await asyncio.to_thread(
                    inspect_agent_environment,
                    include_versions=include_versions,
                    node_id="local",
                    force_refresh=force_refresh,
                )
            else:
                res = await inspect_remote_node_agents(
                    self.settings, node_id, force_refresh=force_refresh
                )
            self.finish(json.dumps(res, ensure_ascii=False))
        except web.HTTPError as err:
            self.set_status(err.status_code)
            self.finish(json.dumps({"ok": False, "nodeId": node_id, "error": err.reason or str(err)}))
        except Exception as err:
            self.set_status(502)
            self.finish(json.dumps({"ok": False, "nodeId": node_id, "error": str(err)}))
