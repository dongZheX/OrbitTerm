# Copyright (c) Jupyter Development Team.
# Distributed under the terms of the Modified BSD License.
"""Proxy management, auto-discovery, live connectivity checks, and 1-click
local-to-remote account sync for OrbitTerm Agent Studio.

Supports both the local Hub host and any connected remote OrbitTerm or stock
Jupyter node (over WS-FWD, WS-TUN, HTTP, or Vanilla Jupyter Contents API).
"""

from __future__ import annotations

import asyncio
import json
import os
import re
import socket
import ssl
import time
import urllib.error
import urllib.parse
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Any

from jupyter_server.auth.decorator import authorized
from jupyter_server.base.handlers import APIHandler
from tornado import web

from .agent_config import (
    _PROFILE_SPECS,
    _atomic_write_text,
    _run_secure_remote_payload,
    activate_profile_on_node,
    save_account_profile,
)
from .agent_doctor import (
    _read_json_safe,
    _read_text_safe,
    invalidate_remote_doctor_cache,
)

agent_proxy_path = r"/lab/api/agent-doctor/proxy"
agent_proxy_test_path = r"/lab/api/agent-doctor/proxy/test"
agent_sync_local_path = r"/lab/api/agent-doctor/sync-local"

_COMMON_PROXY_PORTS: list[tuple[int, str, str]] = [
    (7890, "Clash / Mihomo (HTTP)", "http"),
    (7897, "Clash Verge / Mihomo (Mixed)", "http"),
    (7891, "Clash (SOCKS5)", "socks5"),
    (10809, "V2Ray / Xray (HTTP)", "http"),
    (10808, "V2Ray / Xray (SOCKS5)", "socks5"),
    (1080, "Local SOCKS5", "socks5"),
    (8118, "Privoxy (HTTP)", "http"),
    (8080, "Local HTTP Proxy", "http"),
    (3128, "Squid / Corp Proxy", "http"),
    (20171, "v2rayA (HTTP)", "http"),
    (6152, "Surge (HTTP)", "http"),
]

_DEFAULT_NO_PROXY = "localhost,127.0.0.1,::1,10.0.0.0/8,172.16.0.0/12,192.168.0.0/16"

_PROXY_ENV_KEYS = (
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "ALL_PROXY",
    "NO_PROXY",
    "http_proxy",
    "https_proxy",
    "all_proxy",
    "no_proxy",
)

_PROXY_BEGIN_MARK = "# >>> orbitterm-proxy >>>"
_PROXY_END_MARK = "# <<< orbitterm-proxy <<<"
_SHELL_HOOK_LINE = '[ -f "$HOME/.orbitterm/agent-env.sh" ] && source "$HOME/.orbitterm/agent-env.sh"'


def _presets_path(home: Path | None = None) -> Path:
    return (home or Path.home()) / ".orbitterm" / "proxy-presets.json"


def mask_proxy_url(url: str | None) -> str:
    """Mask any embedded basic-auth password inside a proxy URL for safe display."""
    if not url:
        return ""
    s = str(url).strip()
    if "@" not in s or "://" not in s:
        return s
    try:
        parsed = urllib.parse.urlsplit(s)
        if parsed.password:
            user = parsed.username or ""
            host = parsed.hostname or ""
            port = f":{parsed.port}" if parsed.port else ""
            netloc = f"{user}:****@{host}{port}"
            return urllib.parse.urlunsplit(
                (parsed.scheme, netloc, parsed.path, parsed.query, parsed.fragment)
            )
    except Exception:
        pass
    return s


def _normalize_proxy_url(url: str) -> str:
    s = url.strip()
    if not s:
        return ""
    if "://" not in s:
        s = "http://" + s
    return s


def load_proxy_presets(home: Path | None = None) -> list[dict[str, Any]]:
    """Load user's saved reusable proxy presets from ~/.orbitterm/proxy-presets.json."""
    p = _presets_path(home)
    if not p.is_file():
        return []
    try:
        data = json.loads(p.read_text(encoding="utf-8"))
        if isinstance(data, list):
            out: list[dict[str, Any]] = []
            for item in data:
                if isinstance(item, dict) and isinstance(item.get("httpsProxy") or item.get("httpProxy") or item.get("url"), str):
                    url = str(item.get("httpsProxy") or item.get("httpProxy") or item.get("url") or "").strip()
                    if not url:
                        continue
                    out.append(
                        {
                            "id": str(item.get("id") or url),
                            "name": str(item.get("name") or mask_proxy_url(url)),
                            "httpProxy": str(item.get("httpProxy") or url),
                            "httpsProxy": str(item.get("httpsProxy") or url),
                            "allProxy": str(item.get("allProxy") or ""),
                            "noProxy": str(item.get("noProxy") or _DEFAULT_NO_PROXY),
                            "displayUrl": mask_proxy_url(url),
                            "savedAt": item.get("savedAt"),
                        }
                    )
            return out
    except Exception:
        pass
    return []


def save_proxy_preset(
    *,
    name: str,
    http_proxy: str,
    https_proxy: str,
    all_proxy: str = "",
    no_proxy: str = "",
    home: Path | None = None,
) -> list[dict[str, Any]]:
    url = _normalize_proxy_url(https_proxy or http_proxy)
    if not url:
        return load_proxy_presets(home)
    presets = load_proxy_presets(home)
    slug = re.sub(r"[^a-zA-Z0-9._:-]+", "-", (name or mask_proxy_url(url)).strip())[:48] or "proxy"
    entry = {
        "id": slug,
        "name": name.strip() or mask_proxy_url(url),
        "httpProxy": _normalize_proxy_url(http_proxy) or url,
        "httpsProxy": _normalize_proxy_url(https_proxy) or url,
        "allProxy": _normalize_proxy_url(all_proxy) if all_proxy.strip() else "",
        "noProxy": no_proxy.strip() or _DEFAULT_NO_PROXY,
        "savedAt": time.time(),
    }
    presets = [p for p in presets if p.get("httpsProxy") != entry["httpsProxy"] and p.get("id") != slug]
    presets.insert(0, entry)
    presets = presets[:12]
    _atomic_write_text(
        _presets_path(home),
        json.dumps(presets, indent=2, ensure_ascii=False) + "\n",
        mode=0o600,
    )
    return load_proxy_presets(home)


def delete_proxy_preset(preset_id: str, home: Path | None = None) -> list[dict[str, Any]]:
    presets = [p for p in load_proxy_presets(home) if p.get("id") != preset_id]
    _atomic_write_text(
        _presets_path(home),
        json.dumps(presets, indent=2, ensure_ascii=False) + "\n",
        mode=0o600,
    )
    return load_proxy_presets(home)


def _probe_port(port: int, label: str, scheme: str) -> dict[str, Any] | None:
    try:
        with socket.create_connection(("127.0.0.1", port), timeout=0.12):
            return {
                "port": port,
                "label": label,
                "scheme": scheme,
                "url": f"{scheme}://127.0.0.1:{port}",
            }
    except OSError:
        return None


def discover_local_proxy_ports() -> list[dict[str, Any]]:
    """Fast parallel TCP probe of common local proxy ports on 127.0.0.1."""
    found: list[dict[str, Any]] = []
    with ThreadPoolExecutor(max_workers=len(_COMMON_PROXY_PORTS)) as pool:
        futs = [
            pool.submit(_probe_port, port, label, scheme)
            for port, label, scheme in _COMMON_PROXY_PORTS
        ]
        for f in futs:
            item = f.result()
            if item:
                found.append(item)
    return found


def _parse_agent_env_proxy(env_sh_path: Path) -> dict[str, Any]:
    """Read OrbitTerm's managed proxy block in ~/.orbitterm/agent-env.sh."""
    txt = _read_text_safe(env_sh_path)
    mode = "system"
    values: dict[str, str] = {}
    if _PROXY_BEGIN_MARK in txt and _PROXY_END_MARK in txt:
        block = txt.split(_PROXY_BEGIN_MARK, 1)[1].split(_PROXY_END_MARK, 1)[0]
        if "unset HTTP_PROXY" in block:
            mode = "direct"
        else:
            for m in re.finditer(r'(?m)^export\s+([A-Z_]+)=(.+)$', block):
                k = m.group(1)
                raw = m.group(2).strip().strip('"').strip("'")
                values[k] = raw
            if values.get("HTTPS_PROXY") or values.get("HTTP_PROXY"):
                mode = "proxy"
    return {"mode": mode, "values": values}


def inspect_local_proxy(
    home: Path | None = None,
    env: dict[str, str] | None = None,
) -> dict[str, Any]:
    """Inspect effective proxy env, Claude proxy overrides, and local proxy ports."""
    h = home or Path.home()
    ev = env if env is not None else dict(os.environ)

    env_proxy = {
        "httpProxy": ev.get("HTTP_PROXY") or ev.get("http_proxy") or "",
        "httpsProxy": ev.get("HTTPS_PROXY") or ev.get("https_proxy") or "",
        "allProxy": ev.get("ALL_PROXY") or ev.get("all_proxy") or "",
        "noProxy": ev.get("NO_PROXY") or ev.get("no_proxy") or "",
    }
    claude_cfg = _read_json_safe(h / ".claude" / "settings.json")
    claude_env = claude_cfg.get("env") if isinstance(claude_cfg.get("env"), dict) else {}
    claude_proxy = {
        "httpProxy": str(claude_env.get("HTTP_PROXY") or claude_env.get("http_proxy") or ""),
        "httpsProxy": str(claude_env.get("HTTPS_PROXY") or claude_env.get("https_proxy") or ""),
        "noProxy": str(claude_env.get("NO_PROXY") or claude_env.get("no_proxy") or ""),
        "explicitBypass": (
            "HTTPS_PROXY" in claude_env and str(claude_env.get("HTTPS_PROXY")) == ""
        ),
    }

    managed = _parse_agent_env_proxy(h / ".orbitterm" / "agent-env.sh")
    discovered = discover_local_proxy_ports()

    effective_https = (
        ""
        if claude_proxy["explicitBypass"] or managed["mode"] == "direct"
        else (
            managed["values"].get("HTTPS_PROXY")
            or claude_proxy["httpsProxy"]
            or env_proxy["httpsProxy"]
            or env_proxy["httpProxy"]
        )
    )
    effective_mode = (
        "direct"
        if managed["mode"] == "direct" or claude_proxy["explicitBypass"]
        else ("proxy" if effective_https else "system")
    )

    return {
        "ok": True,
        "nodeId": "local",
        "mode": effective_mode,
        "env": {k: mask_proxy_url(v) if k != "noProxy" else v for k, v in env_proxy.items()},
        "envRaw": env_proxy,
        "claude": {
            "httpProxy": mask_proxy_url(claude_proxy["httpProxy"]),
            "httpsProxy": mask_proxy_url(claude_proxy["httpsProxy"]),
            "noProxy": claude_proxy["noProxy"],
            "explicitBypass": claude_proxy["explicitBypass"],
        },
        "managed": {
            "mode": managed["mode"],
            "httpProxy": mask_proxy_url(managed["values"].get("HTTP_PROXY", "")),
            "httpsProxy": mask_proxy_url(managed["values"].get("HTTPS_PROXY", "")),
            "allProxy": mask_proxy_url(managed["values"].get("ALL_PROXY", "")),
            "noProxy": managed["values"].get("NO_PROXY", ""),
        },
        "discoveredPorts": discovered,
        "presets": load_proxy_presets(h),
        "defaultNoProxy": _DEFAULT_NO_PROXY,
    }


def _update_agent_env_sh(
    env_sh_path: Path,
    *,
    mode: str,
    http_proxy: str,
    https_proxy: str,
    all_proxy: str,
    no_proxy: str,
) -> str:
    txt = _read_text_safe(env_sh_path)
    # Remove any previous managed proxy block
    txt = re.sub(
        rf"(?s)\n?{re.escape(_PROXY_BEGIN_MARK)}.*?{re.escape(_PROXY_END_MARK)}\n?",
        "\n",
        txt,
    ).strip()

    lines: list[str] = []
    if mode == "proxy":
        lines.append(_PROXY_BEGIN_MARK)
        if http_proxy:
            lines.append(f"export HTTP_PROXY={json.dumps(http_proxy)}")
            lines.append(f"export http_proxy={json.dumps(http_proxy)}")
        if https_proxy:
            lines.append(f"export HTTPS_PROXY={json.dumps(https_proxy)}")
            lines.append(f"export https_proxy={json.dumps(https_proxy)}")
        if all_proxy:
            lines.append(f"export ALL_PROXY={json.dumps(all_proxy)}")
            lines.append(f"export all_proxy={json.dumps(all_proxy)}")
        if no_proxy:
            lines.append(f"export NO_PROXY={json.dumps(no_proxy)}")
            lines.append(f"export no_proxy={json.dumps(no_proxy)}")
        lines.append(_PROXY_END_MARK)
    elif mode == "direct":
        lines.append(_PROXY_BEGIN_MARK)
        lines.append("unset HTTP_PROXY HTTPS_PROXY ALL_PROXY http_proxy https_proxy all_proxy")
        if no_proxy:
            lines.append(f"export NO_PROXY={json.dumps(no_proxy)}")
            lines.append(f"export no_proxy={json.dumps(no_proxy)}")
        lines.append(_PROXY_END_MARK)

    if lines:
        new_txt = (txt + "\n\n" + "\n".join(lines) + "\n") if txt else ("\n".join(lines) + "\n")
    else:
        new_txt = (txt + "\n") if txt else ""
    _atomic_write_text(env_sh_path, new_txt, mode=0o600)
    return str(env_sh_path)


def _ensure_shell_rc_hook(home: Path) -> list[str]:
    """Idempotently source ~/.orbitterm/agent-env.sh in ~/.bashrc and ~/.zshrc."""
    updated: list[str] = []
    for rc_name in (".bashrc", ".zshrc"):
        rc = home / rc_name
        if not rc.exists():
            continue
        try:
            txt = rc.read_text(encoding="utf-8", errors="replace")
            if "agent-env.sh" not in txt:
                addition = f"\n# OrbitTerm Agent Environment & Proxy\n{_SHELL_HOOK_LINE}\n"
                _atomic_write_text(rc, txt.rstrip() + "\n" + addition, mode=0o644)
                updated.append(str(rc))
        except OSError:
            pass
    return updated


def apply_local_proxy(
    *,
    mode: str,
    http_proxy: str = "",
    https_proxy: str = "",
    all_proxy: str = "",
    no_proxy: str = "",
    apply_to_shell: bool = True,
    apply_to_claude: bool = True,
    save_preset_name: str = "",
    home: Path | None = None,
) -> dict[str, Any]:
    """Apply proxy / direct-bypass / clear configuration locally."""
    h = home or Path.home()
    m = mode.strip().lower()
    if m not in ("proxy", "direct", "clear"):
        raise ValueError(f"Unsupported proxy mode: {mode}")

    hp = _normalize_proxy_url(http_proxy)
    hsp = _normalize_proxy_url(https_proxy or http_proxy)
    ap = _normalize_proxy_url(all_proxy) if all_proxy.strip() else ""
    np = no_proxy.strip() or _DEFAULT_NO_PROXY
    if m == "proxy" and not (hp or hsp or ap):
        raise ValueError("Provide a proxy URL (e.g. http://127.0.0.1:7890)")

    written: list[str] = []
    if apply_to_shell:
        written.append(
            _update_agent_env_sh(
                h / ".orbitterm" / "agent-env.sh",
                mode=m,
                http_proxy=hp or hsp,
                https_proxy=hsp or hp,
                all_proxy=ap,
                no_proxy=np,
            )
        )
        written.extend(_ensure_shell_rc_hook(h))

    if apply_to_claude:
        cp = h / ".claude" / "settings.json"
        cd = _read_json_safe(cp)
        cev = cd.get("env") if isinstance(cd.get("env"), dict) else {}
        cd["env"] = cev
        if m == "proxy":
            cev["HTTP_PROXY"] = hp or hsp
            cev["HTTPS_PROXY"] = hsp or hp
            cev["http_proxy"] = hp or hsp
            cev["https_proxy"] = hsp or hp
            if ap:
                cev["ALL_PROXY"] = ap
                cev["all_proxy"] = ap
            else:
                cev.pop("ALL_PROXY", None)
                cev.pop("all_proxy", None)
            cev["NO_PROXY"] = np
            cev["no_proxy"] = np
        elif m == "direct":
            # Explicit empty strings override inherited corporate shell https_proxy!
            cev["HTTP_PROXY"] = ""
            cev["HTTPS_PROXY"] = ""
            cev["http_proxy"] = ""
            cev["https_proxy"] = ""
            cev["ALL_PROXY"] = ""
            cev["all_proxy"] = ""
            cev["NO_PROXY"] = np
            cev["no_proxy"] = np
        else:
            for k in _PROXY_ENV_KEYS:
                cev.pop(k, None)
        _atomic_write_text(cp, json.dumps(cd, indent=2, ensure_ascii=False) + "\n", mode=0o600)
        written.append(str(cp))

    if m == "proxy":
        save_proxy_preset(
            name=save_preset_name,
            http_proxy=hp or hsp,
            https_proxy=hsp or hp,
            all_proxy=ap,
            no_proxy=np,
            home=h,
        )

    return {
        "ok": True,
        "nodeId": "local",
        "mode": m,
        "writtenFiles": written,
        "proxy": inspect_local_proxy(h),
    }


def _probe_single_url(
    name: str,
    url: str,
    *,
    mode: str,
    proxy_url: str,
    timeout: float = 7.0,
) -> dict[str, Any]:
    """Check whether an AI API endpoint is reachable via direct or proxy connection."""
    t0 = time.monotonic()
    ctx = ssl.create_default_context()
    handlers: list[Any] = [urllib.request.HTTPSHandler(context=ctx)]
    if mode == "direct":
        handlers.insert(0, urllib.request.ProxyHandler({}))
    elif mode == "proxy" and proxy_url:
        norm = _normalize_proxy_url(proxy_url)
        handlers.insert(0, urllib.request.ProxyHandler({"http": norm, "https": norm}))
    opener = urllib.request.build_opener(*handlers)
    req = urllib.request.Request(
        url,
        headers={"User-Agent": "OrbitTerm-ProxyCheck/1.0", "Accept": "application/json"},
        method="GET",
    )
    status = 0
    err_text = ""
    try:
        with opener.open(req, timeout=timeout) as resp:
            status = getattr(resp, "status", 200)
    except urllib.error.HTTPError as e:
        status = e.code
        err_text = str(e.reason or "")
    except Exception as e:
        err_text = str(e)

    latency_ms = int((time.monotonic() - t0) * 1000)
    # 200/400/401/404/405 from AI APIs means TLS+HTTP reached the provider!
    # 403/407/502/503 typically means corporate proxy blocked or region-blocked.
    reachable = status in (200, 400, 401, 404, 405, 422, 429)
    blocked_by_proxy = status in (403, 407)
    if reachable:
        verdict = "reachable"
        detail = f"HTTP {status} · Reachable"
    elif status == 403:
        verdict = "blocked"
        detail = "HTTP 403 · Blocked by proxy or region"
    elif status == 407:
        verdict = "blocked"
        detail = "HTTP 407 · Proxy authentication required"
    elif status:
        verdict = "error"
        detail = f"HTTP {status} · {err_text or 'Error'}"
    else:
        verdict = "error"
        detail = err_text[:120] or "Connection failed"

    return {
        "name": name,
        "url": url,
        "status": status,
        "latencyMs": latency_ms,
        "reachable": reachable,
        "blockedByProxy": blocked_by_proxy,
        "verdict": verdict,
        "detail": detail,
    }


def test_local_proxy_connectivity(
    *,
    mode: str = "current",
    proxy_url: str = "",
    custom_base_url: str = "",
    timeout: float = 4.0,
) -> dict[str, Any]:
    targets: list[tuple[str, str]] = [
        ("Anthropic (Claude)", "https://api.anthropic.com/v1/models"),
        ("OpenAI (Codex)", "https://api.openai.com/v1/models"),
        ("Google Gemini", "https://generativelanguage.googleapis.com/v1beta/models"),
    ]
    if custom_base_url.strip():
        u = custom_base_url.strip().rstrip("/")
        if not u.endswith("/models"):
            u = u + ("/models" if u.endswith("/v1") else "/v1/models")
        targets.insert(0, ("Custom Base URL", u))

    results: list[dict[str, Any]] = []
    pool = ThreadPoolExecutor(max_workers=len(targets))
    deadline = time.monotonic() + max(timeout + 2.5, 6.5)
    futs = [
        (
            name,
            url,
            pool.submit(
                _probe_single_url,
                name,
                url,
                mode=mode,
                proxy_url=proxy_url,
                timeout=timeout,
            ),
        )
        for name, url in targets
    ]
    try:
        for name, url, f in futs:
            rem = max(0.05, deadline - time.monotonic())
            try:
                results.append(f.result(timeout=rem))
            except Exception:
                results.append(
                    {
                        "name": name,
                        "url": url,
                        "status": 0,
                        "latencyMs": int(max(timeout, 4.0) * 1000),
                        "reachable": False,
                        "blockedByProxy": False,
                        "verdict": "error",
                        "detail": "Timed out · Endpoint unreachable",
                    }
                )
    finally:
        pool.shutdown(wait=False, cancel_futures=True)

    any_ok = any(r["reachable"] for r in results)
    any_403 = any(r["blockedByProxy"] for r in results)
    return {
        "ok": any_ok,
        "mode": mode,
        "proxyUrl": mask_proxy_url(proxy_url) if mode == "proxy" else "",
        "anyBlockedByProxy": any_403,
        "results": results,
    }


# ---------------------------------------------------------------------------
# Remote Node Proxy Inspect / Test / Apply Script (Zero argv Secret Exposure)
# ---------------------------------------------------------------------------

_REMOTE_PROXY_SCRIPT = r"""
import json, os, re, socket, ssl, sys, time, urllib.error, urllib.parse, urllib.request
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

payload_path = Path(sys.argv[1])
data = json.loads(payload_path.read_text(encoding="utf-8"))
action = data.get("action")
h = Path.home()

PORTS = [
    (7890, "Clash / Mihomo (HTTP)", "http"),
    (7897, "Clash Verge / Mihomo (Mixed)", "http"),
    (7891, "Clash (SOCKS5)", "socks5"),
    (10809, "V2Ray / Xray (HTTP)", "http"),
    (10808, "V2Ray / Xray (SOCKS5)", "socks5"),
    (1080, "Local SOCKS5", "socks5"),
    (8118, "Privoxy (HTTP)", "http"),
    (8080, "Local HTTP Proxy", "http"),
    (3128, "Squid / Corp Proxy", "http"),
    (20171, "v2rayA (HTTP)", "http"),
    (6152, "Surge (HTTP)", "http"),
]
DEFAULT_NP = "localhost,127.0.0.1,::1,10.0.0.0/8,172.16.0.0/12,192.168.0.0/16"
BMARK = "# >>> orbitterm-proxy >>>"
EMARK = "# <<< orbitterm-proxy <<<"
HOOK = '[ -f "$HOME/.orbitterm/agent-env.sh" ] && source "$HOME/.orbitterm/agent-env.sh"'
PKEYS = ("HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "all_proxy", "no_proxy")

def mask_u(u):
    if not u:
        return ""
    s = str(u).strip()
    if "@" not in s or "://" not in s:
        return s
    try:
        p = urllib.parse.urlsplit(s)
        if p.password:
            netloc = f"{p.username or ''}:****@{p.hostname or ''}{(':' + str(p.port)) if p.port else ''}"
            return urllib.parse.urlunsplit((p.scheme, netloc, p.path, p.query, p.fragment))
    except Exception:
        pass
    return s

def norm_u(u):
    s = str(u or "").strip()
    if not s:
        return ""
    return s if "://" in s else "http://" + s

def rjson(p):
    try:
        d = json.loads(p.read_text(encoding="utf-8")) if p.is_file() else {}
        return d if isinstance(d, dict) else {}
    except Exception:
        return {}

def rtxt(p):
    return p.read_text(encoding="utf-8", errors="replace") if p.is_file() else ""

def awrite(p, content, mode=0o600):
    p.parent.mkdir(parents=True, exist_ok=True)
    tmp = p.with_name(p.name + ".ot.tmp")
    tmp.write_text(content, encoding="utf-8")
    try:
        os.chmod(tmp, mode)
    except OSError:
        pass
    os.replace(tmp, p)

def scan_ports():
    out = []
    def chk(item):
        port, label, scheme = item
        try:
            with socket.create_connection(("127.0.0.1", port), timeout=0.12):
                return {"port": port, "label": label, "scheme": scheme, "url": f"{scheme}://127.0.0.1:{port}"}
        except OSError:
            return None
    with ThreadPoolExecutor(max_workers=len(PORTS)) as pool:
        for r in pool.map(chk, PORTS):
            if r:
                out.append(r)
    return out

def inspect_self():
    ev = os.environ
    env_p = {
        "httpProxy": ev.get("HTTP_PROXY") or ev.get("http_proxy") or "",
        "httpsProxy": ev.get("HTTPS_PROXY") or ev.get("https_proxy") or "",
        "allProxy": ev.get("ALL_PROXY") or ev.get("all_proxy") or "",
        "noProxy": ev.get("NO_PROXY") or ev.get("no_proxy") or "",
    }
    cc = rjson(h / ".claude/settings.json")
    cev = cc.get("env") if isinstance(cc.get("env"), dict) else {}
    c_bypass = "HTTPS_PROXY" in cev and str(cev.get("HTTPS_PROXY")) == ""
    c_p = {
        "httpProxy": mask_u(str(cev.get("HTTP_PROXY") or cev.get("http_proxy") or "")),
        "httpsProxy": mask_u(str(cev.get("HTTPS_PROXY") or cev.get("https_proxy") or "")),
        "noProxy": str(cev.get("NO_PROXY") or cev.get("no_proxy") or ""),
        "explicitBypass": c_bypass,
    }
    etxt = rtxt(h / ".orbitterm/agent-env.sh")
    mmode, mvals = "system", {}
    if BMARK in etxt and EMARK in etxt:
        blk = etxt.split(BMARK, 1)[1].split(EMARK, 1)[0]
        if "unset HTTP_PROXY" in blk:
            mmode = "direct"
        else:
            for m in re.finditer(r'(?m)^export\s+([A-Z_]+)=(.+)$', blk):
                mvals[m.group(1)] = m.group(2).strip().strip('"').strip("'")
            if mvals.get("HTTPS_PROXY") or mvals.get("HTTP_PROXY"):
                mmode = "proxy"
    eff_https = "" if (c_bypass or mmode == "direct") else (mvals.get("HTTPS_PROXY") or str(cev.get("HTTPS_PROXY") or "") or env_p["httpsProxy"] or env_p["httpProxy"])
    eff_mode = "direct" if (mmode == "direct" or c_bypass) else ("proxy" if eff_https else "system")
    return {
        "ok": True,
        "mode": eff_mode,
        "env": {k: (mask_u(v) if k != "noProxy" else v) for k, v in env_p.items()},
        "claude": c_p,
        "managed": {
            "mode": mmode,
            "httpProxy": mask_u(mvals.get("HTTP_PROXY", "")),
            "httpsProxy": mask_u(mvals.get("HTTPS_PROXY", "")),
            "allProxy": mask_u(mvals.get("ALL_PROXY", "")),
            "noProxy": mvals.get("NO_PROXY", ""),
        },
        "discoveredPorts": scan_ports(),
        "defaultNoProxy": DEFAULT_NP,
    }

if action == "inspect":
    print("__OT_CFG_START__" + json.dumps(inspect_self()) + "__OT_CFG_END__")

elif action == "apply":
    m = str(data.get("mode") or "proxy").strip().lower()
    hp = norm_u(data.get("httpProxy") or "")
    hsp = norm_u(data.get("httpsProxy") or hp)
    ap = norm_u(data.get("allProxy") or "")
    np = str(data.get("noProxy") or "").strip() or DEFAULT_NP
    written = []
    if data.get("applyToShell", True):
        ep = h / ".orbitterm/agent-env.sh"
        txt = re.sub(rf"(?s)\n?{re.escape(BMARK)}.*?{re.escape(EMARK)}\n?", "\n", rtxt(ep)).strip()
        lines = []
        if m == "proxy":
            lines.append(BMARK)
            for k, v in (("HTTP_PROXY", hp or hsp), ("http_proxy", hp or hsp), ("HTTPS_PROXY", hsp or hp), ("https_proxy", hsp or hp), ("ALL_PROXY", ap), ("all_proxy", ap), ("NO_PROXY", np), ("no_proxy", np)):
                if v:
                    lines.append(f"export {k}={json.dumps(v)}")
            lines.append(EMARK)
        elif m == "direct":
            lines.append(BMARK)
            lines.append("unset HTTP_PROXY HTTPS_PROXY ALL_PROXY http_proxy https_proxy all_proxy")
            lines.append(f"export NO_PROXY={json.dumps(np)}")
            lines.append(f"export no_proxy={json.dumps(np)}")
            lines.append(EMARK)
        ntxt = ((txt + "\n\n" + "\n".join(lines) + "\n") if txt else ("\n".join(lines) + "\n")) if lines else ((txt + "\n") if txt else "")
        awrite(ep, ntxt, 0o600)
        written.append(str(ep))
        for rcn in (".bashrc", ".zshrc"):
            rc = h / rcn
            if rc.exists():
                rt = rtxt(rc)
                if "agent-env.sh" not in rt:
                    awrite(rc, rt.rstrip() + f"\n\n# OrbitTerm Agent Environment & Proxy\n{HOOK}\n", 0o644)
                    written.append(str(rc))
    if data.get("applyToClaude", True):
        cp = h / ".claude/settings.json"
        cd = rjson(cp)
        cev = cd.get("env") if isinstance(cd.get("env"), dict) else {}
        cd["env"] = cev
        if m == "proxy":
            cev["HTTP_PROXY"] = hp or hsp
            cev["HTTPS_PROXY"] = hsp or hp
            cev["http_proxy"] = hp or hsp
            cev["https_proxy"] = hsp or hp
            if ap:
                cev["ALL_PROXY"] = ap
                cev["all_proxy"] = ap
            else:
                cev.pop("ALL_PROXY", None)
                cev.pop("all_proxy", None)
            cev["NO_PROXY"] = np
            cev["no_proxy"] = np
        elif m == "direct":
            for k in ("HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy", "ALL_PROXY", "all_proxy"):
                cev[k] = ""
            cev["NO_PROXY"] = np
            cev["no_proxy"] = np
        else:
            for k in PKEYS:
                cev.pop(k, None)
        awrite(cp, json.dumps(cd, indent=2, ensure_ascii=False) + "\n", 0o600)
        written.append(str(cp))
    print("__OT_CFG_START__" + json.dumps({"ok": True, "mode": m, "writtenFiles": written, "proxy": inspect_self()}) + "__OT_CFG_END__")

elif action == "test":
    tmode = str(data.get("mode") or "current").strip().lower()
    purl = norm_u(data.get("proxyUrl") or "")
    cbase = str(data.get("customBaseUrl") or "").strip().rstrip("/")
    targets = [
        ("Anthropic (Claude)", "https://api.anthropic.com/v1/models"),
        ("OpenAI (Codex)", "https://api.openai.com/v1/models"),
        ("Google Gemini", "https://generativelanguage.googleapis.com/v1beta/models"),
    ]
    if cbase:
        u = cbase if cbase.endswith("/models") else cbase + ("/models" if cbase.endswith("/v1") else "/v1/models")
        targets.insert(0, ("Custom Base URL", u))
    def probe(item):
        name, url = item
        t0 = time.monotonic()
        ctx = ssl.create_default_context()
        hs = [urllib.request.HTTPSHandler(context=ctx)]
        if tmode == "direct":
            hs.insert(0, urllib.request.ProxyHandler({}))
        elif tmode == "proxy" and purl:
            hs.insert(0, urllib.request.ProxyHandler({"http": purl, "https": purl}))
        op = urllib.request.build_opener(*hs)
        req = urllib.request.Request(url, headers={"User-Agent": "OrbitTerm-ProxyCheck/1.0"}, method="GET")
        st, et = 0, ""
        try:
            with op.open(req, timeout=4.0) as r:
                st = getattr(r, "status", 200)
        except urllib.error.HTTPError as e:
            st, et = e.code, str(e.reason or "")
        except Exception as e:
            et = str(e)
        ms = int((time.monotonic() - t0) * 1000)
        ok = st in (200, 400, 401, 404, 405, 422, 429)
        blk = st in (403, 407)
        vd = "reachable" if ok else ("blocked" if blk else "error")
        det = f"HTTP {st} · Reachable" if ok else ("HTTP 403 · Blocked by proxy or region" if st == 403 else ("HTTP 407 · Proxy auth required" if st == 407 else (f"HTTP {st} · {et}" if st else (et[:120] or "Connection failed"))))
        return {"name": name, "url": url, "status": st, "latencyMs": ms, "reachable": ok, "blockedByProxy": blk, "verdict": vd, "detail": det}
    pool = ThreadPoolExecutor(max_workers=len(targets))
    deadline = time.monotonic() + 6.5
    futs = [(nm, uu, pool.submit(probe, (nm, uu))) for nm, uu in targets]
    res = []
    for nm, uu, f in futs:
        rem = max(0.05, deadline - time.monotonic())
        try:
            res.append(f.result(timeout=rem))
        except Exception:
            res.append({"name": nm, "url": uu, "status": 0, "latencyMs": 6500, "reachable": False, "blockedByProxy": False, "verdict": "error", "detail": "Timed out · Endpoint unreachable"})
    print("__OT_CFG_START__" + json.dumps({"ok": any(r["reachable"] for r in res), "mode": tmode, "proxyUrl": mask_u(purl) if tmode == "proxy" else "", "anyBlockedByProxy": any(r["blockedByProxy"] for r in res), "results": res}) + "__OT_CFG_END__")
    sys.stdout.flush()
    os._exit(0)
""".strip()


async def inspect_proxy_on_node(settings: dict[str, Any], node_id: str) -> dict[str, Any]:
    if not node_id or node_id == "local":
        res = await asyncio.to_thread(inspect_local_proxy)
        return res

    res = await _run_secure_remote_payload(
        settings,
        node_id,
        {"action": "inspect"},
        script=_REMOTE_PROXY_SCRIPT,
    )
    res["nodeId"] = node_id
    # Attach local Hub's saved presets & Hub proxy so user can reuse with 1 click!
    local_info = await asyncio.to_thread(inspect_local_proxy)
    res["presets"] = local_info.get("presets", [])
    hub_proxy = (
        local_info.get("managed", {}).get("httpsProxy")
        or local_info.get("env", {}).get("httpsProxy")
        or local_info.get("env", {}).get("httpProxy")
        or ""
    )
    res["hubProxy"] = hub_proxy
    return res


async def apply_proxy_on_node(
    settings: dict[str, Any],
    *,
    node_id: str,
    mode: str,
    http_proxy: str = "",
    https_proxy: str = "",
    all_proxy: str = "",
    no_proxy: str = "",
    apply_to_shell: bool = True,
    apply_to_claude: bool = True,
    save_preset_name: str = "",
) -> dict[str, Any]:
    if not node_id or node_id == "local":
        return await asyncio.to_thread(
            apply_local_proxy,
            mode=mode,
            http_proxy=http_proxy,
            https_proxy=https_proxy,
            all_proxy=all_proxy,
            no_proxy=no_proxy,
            apply_to_shell=apply_to_shell,
            apply_to_claude=apply_to_claude,
            save_preset_name=save_preset_name,
        )

    res = await _run_secure_remote_payload(
        settings,
        node_id,
        {
            "action": "apply",
            "mode": mode,
            "httpProxy": http_proxy,
            "httpsProxy": https_proxy or http_proxy,
            "allProxy": all_proxy,
            "noProxy": no_proxy,
            "applyToShell": apply_to_shell,
            "applyToClaude": apply_to_claude,
        },
        script=_REMOTE_PROXY_SCRIPT,
    )
    if mode.strip().lower() == "proxy" and (https_proxy.strip() or http_proxy.strip()):
        await asyncio.to_thread(
            save_proxy_preset,
            name=save_preset_name,
            http_proxy=http_proxy or https_proxy,
            https_proxy=https_proxy or http_proxy,
            all_proxy=all_proxy,
            no_proxy=no_proxy,
        )
    invalidate_remote_doctor_cache(node_id)
    res["nodeId"] = node_id
    if isinstance(res.get("proxy"), dict):
        res["proxy"]["nodeId"] = node_id
        res["proxy"]["presets"] = await asyncio.to_thread(load_proxy_presets)
    return res


async def test_proxy_on_node(
    settings: dict[str, Any],
    *,
    node_id: str,
    mode: str = "current",
    proxy_url: str = "",
    custom_base_url: str = "",
) -> dict[str, Any]:
    if not node_id or node_id == "local":
        res = await asyncio.to_thread(
            test_local_proxy_connectivity,
            mode=mode,
            proxy_url=proxy_url,
            custom_base_url=custom_base_url,
        )
        res["nodeId"] = "local"
        return res

    res = await _run_secure_remote_payload(
        settings,
        node_id,
        {
            "action": "test",
            "mode": mode,
            "proxyUrl": proxy_url,
            "customBaseUrl": custom_base_url,
        },
        script=_REMOTE_PROXY_SCRIPT,
        timeout=24.0,
    )
    res["nodeId"] = node_id
    return res


async def sync_local_agent_to_node(
    settings: dict[str, Any],
    *,
    agent_id: str,
    target_node: str,
) -> dict[str, Any]:
    """Zero-typing 1-click sync: snapshot working local auth and push to remote node."""
    aid = agent_id.strip().lower()
    if aid not in _PROFILE_SPECS:
        raise ValueError(f"Sync not supported for agent: {aid}")
    if not target_node or target_node == "local":
        raise ValueError("Target node must be a remote node ID")

    # Save/refresh an automatic local snapshot and push directly while preserving MCP!
    auto_name = "local-hub-sync"
    await asyncio.to_thread(save_account_profile, aid, auto_name)
    res = await activate_profile_on_node(
        settings,
        agent_id=aid,
        profile_name=auto_name,
        node_id=target_node,
    )
    invalidate_remote_doctor_cache(target_node)
    res["syncedProfile"] = f"{aid}/{auto_name}"
    return res


# ---------------------------------------------------------------------------
# Tornado HTTP Handlers
# ---------------------------------------------------------------------------


class AgentProxyHandler(APIHandler):
    """Inspect, apply, or manage reusable proxy presets on local or remote nodes."""

    auth_resource = "terminals"

    @web.authenticated
    @authorized
    async def get(self) -> None:
        node_id = self.get_query_argument("node", default="local").strip() or "local"
        try:
            res = await inspect_proxy_on_node(self.settings, node_id)
            self.finish(json.dumps(res, ensure_ascii=False))
        except web.HTTPError as err:
            self.set_status(err.status_code)
            self.finish(json.dumps({"ok": False, "error": err.reason or str(err)}))
        except Exception as err:
            self.set_status(502)
            self.finish(json.dumps({"ok": False, "error": str(err)}))

    @web.authenticated
    @authorized
    async def post(self) -> None:
        body = self.get_json_body() or {}
        action = str(body.get("action") or "apply").strip().lower()
        node_id = str(body.get("node") or "local").strip() or "local"
        try:
            if action == "save_preset":
                url = str(body.get("httpsProxy") or body.get("httpProxy") or body.get("url") or "").strip()
                if not url:
                    raise ValueError("Proxy URL is required")
                presets = await asyncio.to_thread(
                    save_proxy_preset,
                    name=str(body.get("name") or body.get("savePresetName") or ""),
                    http_proxy=str(body.get("httpProxy") or url),
                    https_proxy=url,
                    all_proxy=str(body.get("allProxy") or ""),
                    no_proxy=str(body.get("noProxy") or ""),
                )
                self.finish(json.dumps({"ok": True, "presets": presets}, ensure_ascii=False))
                return
            if action == "delete_preset":
                preset_id = str(body.get("presetId") or "").strip()
                presets = await asyncio.to_thread(delete_proxy_preset, preset_id)
                self.finish(json.dumps({"ok": True, "presets": presets}, ensure_ascii=False))
                return
            res = await apply_proxy_on_node(
                self.settings,
                node_id=node_id,
                mode=str(body.get("mode") or "proxy"),
                http_proxy=str(body.get("httpProxy") or ""),
                https_proxy=str(body.get("httpsProxy") or ""),
                all_proxy=str(body.get("allProxy") or ""),
                no_proxy=str(body.get("noProxy") or ""),
                apply_to_shell=bool(body.get("applyToShell", True)),
                apply_to_claude=bool(body.get("applyToClaude", True)),
                save_preset_name=str(body.get("savePresetName") or ""),
            )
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


class AgentProxyTestHandler(APIHandler):
    """Test real AI API connectivity (Anthropic/OpenAI/Gemini) from local or remote node."""

    auth_resource = "terminals"

    @web.authenticated
    @authorized
    async def post(self) -> None:
        body = self.get_json_body() or {}
        node_id = str(body.get("node") or "local").strip() or "local"
        mode = str(body.get("mode") or "current").strip().lower()
        proxy_url = str(body.get("proxyUrl") or "").strip()
        preset_id = str(body.get("presetId") or "").strip()
        custom_base_url = str(body.get("customBaseUrl") or "").strip()
        if mode == "proxy" and preset_id and not proxy_url:
            presets = await asyncio.to_thread(load_proxy_presets)
            found = next((p for p in presets if p.get("id") == preset_id), None)
            if found:
                proxy_url = str(found.get("httpsProxy") or found.get("httpProxy") or "")
        try:
            res = await test_proxy_on_node(
                self.settings,
                node_id=node_id,
                mode=mode,
                proxy_url=proxy_url,
                custom_base_url=custom_base_url,
            )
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


class AgentSyncLocalHandler(APIHandler):
    """Zero-typing 1-click sync of a working Local Hub agent account to a remote node."""

    auth_resource = "terminals"

    @web.authenticated
    @authorized
    async def post(self) -> None:
        body = self.get_json_body() or {}
        agent_id = str(body.get("agentId") or body.get("agent") or "").strip().lower()
        target_node = str(body.get("node") or body.get("targetNode") or "").strip()
        try:
            res = await sync_local_agent_to_node(
                self.settings,
                agent_id=agent_id,
                target_node=target_node,
            )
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
