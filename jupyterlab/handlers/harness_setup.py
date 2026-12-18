"""One-click multi-harness MCP + Skill auto-configurator for OrbitTerm.

Detects and configures installed AI coding harnesses so agents automatically gain
OrbitTerm's 19 native MCP tools (`orbitterm_*`, including the Universal Jupyter
Full-Control Driver and OrbitSwitch Agent Router) and the built-in `orbitterm`
Skill with zero manual JSON/TOML editing:

  - Claude Code (`claude`): ~/.claude.json + ~/.claude/skills/orbitterm/SKILL.md
  - OpenAI Codex (`codex`): ~/.codex/config.toml + ~/.codex/skills/orbitterm/SKILL.md
  - Antigravity (`agy`): ~/.gemini/config/mcp_config.json + ~/.agents/skills/orbitterm/SKILL.md
  - Cursor (`cursor`): ~/.cursor/mcp.json
  - Gemini CLI (`gemini`): ~/.gemini/settings.json
  - OpenCode (`opencode`): ~/.config/opencode/opencode.json + ~/.config/opencode/skills/orbitterm/SKILL.md
"""

from __future__ import annotations

import asyncio
import json
import os
import re
import shutil
import sys
from pathlib import Path
from typing import Any

from jupyter_server.auth.decorator import authorized
from jupyter_server.base.handlers import APIHandler
from tornado import web

harness_setup_path = r"/lab/api/harness-setup"

ORBITTERM_SKILL_MD = """---
name: orbitterm
description: >-
  Orchestrate local and remote Linux/macOS/GPU terminals, run cross-machine training or shell
  commands, inspect remote coding Agents read-only, spawn sibling shells in their environment,
  transfer files across machines, and coordinate multi-agent tasks via OrbitTerm MCP tools or
  the `jlab` CLI. Trigger whenever the user asks to operate another machine, check/steer
  another terminal or Agent, run remote GPU jobs, upload files to a remote host, or share
  context across terminals.
---

# OrbitTerm Multi-Machine & Multi-Agent Skill

You have native access to OrbitTerm's terminal mesh (prefer `orbitterm_*` MCP tools when
mounted; otherwise run the equivalent `jlab` CLI commands — `JLAB_SERVER_URL` and
`JLAB_TOKEN` are auto-injected inside OrbitTerm terminals, and `jlab` auto-discovers the
active Hub outside terminals).

## Core Operating Rules

0. **Take Full Control of ANY Jupyter Server (OrbitTerm OR Stock Vanilla Jupyter)**:
   - Have a URL + Token for any Jupyter / JupyterLab instance (even plain stock Jupyter without OrbitTerm)?
     Call `orbitterm_connect_jupyter(url="http://host:8888/lab?token=...")` (CLI: `jlab jupyter connect <url>`).
   - **Full Terminal Control** on `local` or any connected Jupyter:
     - Spawn a brand-new terminal (and optionally run a command right away): `orbitterm_create_terminal(node="<id>", command="...", wait_seconds=2)` (`jlab new -n <id> --cmd "..." --wait 2`).
     - Send shell commands / control keys (`ctrl+c`, `tab`, `up`, `enter`, etc.): `orbitterm_send_shell`, `orbitterm_terminal_keys`.
     - Read screen output / one-shot shell exec / close terminal: `orbitterm_read_output`, `orbitterm_exec`, `orbitterm_close_terminal` (`jlab close <term>`).
   - **Full Filesystem, `.ipynb` Notebook & Kernel Control** on `local` or any connected Jupyter:
     - `orbitterm_jupyter_files` (`list`, `read`, `write`, `mkdir`, `rename`, `delete`, `notebook_edit`) / `jlab jupyter ls|read|write|mkdir|mv|rm`.
     - `orbitterm_jupyter_kernel` (`list`, `start`, `exec`, `interrupt`, `restart`, `shutdown`) / `jlab jupyter kernel ...`.

1. **Use the OrbitSwitch Agent Router FIRST (Single Unified Protocol)**:
   - Call `orbitterm_router_discover(ready=true)` (CLI: `jlab router ls --ready`) to discover
     every `ready` Agent and terminal across local Hub, connected worker nodes, federated peer
     Hubs, and STAP share links — complete with `readiness`, `agentKind`, capability `tags`,
     GPU info, CWD, and allowed `operations`.
   - Call `orbitterm_router_operate` (CLI: `jlab router <op> ...`) to operate ANY discovered
     Agent by explicit address (`agent://gpu01/1`, `@alias`) OR dynamic capability selector
     (`selector={"ready": true, "kind": "claude", "tags": ["gpu"]}`):
     - `op="inspect"` — read-only CWD, Git diff, screen tail, and inner Agent transcript (**zero PTY writes**).
     - `op="exec_sibling"` — spawn a clean Shell on the SAME host & CWD as the Agent without touching its PTY.
     - `op="ask"` — message a `ready` interactive Agent (supports `wait_idle` to wait for reply).
     - `op="send"` / `op="exec"` — run shell commands with Foreground Guard protection.
     - `op="approve"` / `op="interrupt"` / `op="keys"` — control prompts or unblock `waiting` Agents.
     - `op="claim"` / `op="release"` — acquire exclusive TTL leases when multiple orchestrators run in parallel.
   - Use `orbitterm_router_register` (`jlab router tag` / `jlab router peer add`) to tag capabilities
     or federate external peer Hubs and STAP share links into the same routing table.

2. **Read another Agent WITHOUT disturbing it (Golden Rule)**:
   - Prefer `orbitterm_router_operate(op="inspect")` or `orbitterm_read_context`
     (CLI: `jlab router inspect <target>` / `jlab context <term> --json`) — **zero PTY writes**.
   - To run commands in that same machine and directory WITHOUT interrupting the remote Agent's
     interactive TUI, call `orbitterm_router_operate(op="exec_sibling")` or `orbitterm_run_in_sibling`
     (CLI: `jlab router sibling <target> "<cmd>"`).

3. **Intentionally steer an interactive Agent**:
   - Only when the user explicitly wants to message/instruct a remote interactive Agent
     (`claude`, `codex`, `agy`), use `orbitterm_ask_agent`
     (CLI: `jlab send -t <term> --to-agent "<prompt>"`).
   - For plain shell panes, use `orbitterm_send_shell` (CLI: `jlab send -t <term> --guard shell "<cmd>"`);
     Foreground Guard blocks accidental shell writes into interactive Agents with `409 Conflict`.

4. **Direct remote execution & exact exit codes**:
   - Quick non-interactive command on any machine: `orbitterm_exec`
     (CLI: `jlab run --node <node_id> -- <cmd>`).
   - Visible split-pane job with exact exit code tracking:
     `jlab run --node <node_id> --label <job> --split below -- "<cmd>"` followed by `jlab wait <job>`.

5. **Out-of-band multi-agent coordination (no PTY pollution)**:
   - Shared state/metrics blackboard: `orbitterm_bus_kv` (`jlab ctx set/get/list`).
   - Direct agent mailbox & lifecycle events: `orbitterm_bus_message` (`jlab msg send/recv`, `jlab emit`, `jlab wait-event`).

6. **Files & remote web previews**:
   - Copy local files onto any remote terminal host: `jlab upload --term <term> <file> [--paste]`.
   - Remote localhost services (TensorBoard, Vite, FastAPI) are directly accessible through
     the Hub at `/lab/api/port-proxy/<node_id>/<port>/` (no SSH tunneling needed).
"""

_TOML_SECTION_RE = re.compile(r"(?m)^\s*\[([^\[\]]+)\]\s*$")

_EMBEDDED_INSTALL_SH = r"""#!/usr/bin/env bash
# OrbitTerm One-Line Installer & Multi-Harness Auto-Configurator
set -euo pipefail

REPO="${ORBITTERM_REPO:-dongZheX/OrbitTerm}"
VENV_DIR="${ORBITTERM_VENV:-$HOME/.orbitterm/venv}"
BIN_DIR="${ORBITTERM_BIN_DIR:-$HOME/.local/bin}"
WHEEL_SRC="${ORBITTERM_WHEEL:-}"
DO_SETUP=1
DO_START=0
PORT=8888
REMOTE_HUB=""
REMOTE_TOKEN=""
REMOTE_ID=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --venv) VENV_DIR="${2:-}"; shift 2 ;;
    --wheel) WHEEL_SRC="${2:-}"; shift 2 ;;
    --no-setup) DO_SETUP=0; shift ;;
    --no-start) DO_START=0; shift ;;
    --start) DO_START=1; shift ;;
    --port) PORT="${2:-8888}"; shift 2 ;;
    --remote) REMOTE_HUB="${2:-}"; shift 2 ;;
    --token) REMOTE_TOKEN="${2:-}"; shift 2 ;;
    --id) REMOTE_ID="${2:-}"; shift 2 ;;
    *) shift ;;
  esac
done

if [[ -n "$REMOTE_HUB" ]]; then
  JOIN_URL="${REMOTE_HUB%/}/lab/api/nodes/join-script"
  CURL_AUTH=()
  [[ -n "$REMOTE_TOKEN" ]] && CURL_AUTH=(-H "Authorization: token ${REMOTE_TOKEN}")
  ARGS=(--daemon --hub "$REMOTE_HUB")
  [[ -n "$REMOTE_TOKEN" ]] && ARGS+=(--token "$REMOTE_TOKEN")
  [[ -n "$REMOTE_ID" ]] && ARGS+=(--id "$REMOTE_ID")
  curl -fsSL "${CURL_AUTH[@]}" "$JOIN_URL" | bash -s -- "${ARGS[@]}"
  exit 0
fi

TARGET_WHEEL="$WHEEL_SRC"
if [[ -z "$TARGET_WHEEL" ]]; then
  TARGET_WHEEL="$(ls -t ./dist/jupyterlab-*.whl 2>/dev/null | head -n 1 || true)"
fi
if [[ -z "$TARGET_WHEEL" ]] && command -v curl >/dev/null 2>&1 && command -v python3 >/dev/null 2>&1; then
  TARGET_WHEEL="$(curl -fsSL "https://api.github.com/repos/${REPO}/releases/latest" 2>/dev/null | python3 -c '
import json, sys
try:
    for a in (json.load(sys.stdin).get("assets") or []):
        u = str(a.get("browser_download_url") or "")
        if u.endswith(".whl"):
            print(u); break
except Exception:
    pass
' || true)"
fi
if [[ -z "$TARGET_WHEEL" ]]; then
  TARGET_WHEEL="https://github.com/${REPO}/releases/download/v0.8.0-orbitterm/jupyterlab-4.7.0rc0-py3-none-any.whl"
fi

mkdir -p "$(dirname "$VENV_DIR")" "$BIN_DIR"
if command -v uv >/dev/null 2>&1; then
  [[ -x "$VENV_DIR/bin/python" ]] || uv venv "$VENV_DIR" --python 3.12 2>/dev/null || uv venv "$VENV_DIR"
  uv pip install --python "$VENV_DIR/bin/python" --upgrade --reinstall-package jupyterlab "$TARGET_WHEEL"
else
  [[ -x "$VENV_DIR/bin/python" ]] || python3 -m venv "$VENV_DIR"
  "$VENV_DIR/bin/pip" install --upgrade "$TARGET_WHEEL"
  "$VENV_DIR/bin/pip" install --force-reinstall --no-deps --no-cache-dir "$TARGET_WHEEL"
fi

printf '#!/usr/bin/env bash\nexec "%s/bin/jlab" "$@"\n' "$VENV_DIR" > "$BIN_DIR/jlab"
cat > "$BIN_DIR/orbitterm" <<EOF
#!/usr/bin/env bash
EXTRA_ARGS=()
if [[ "\$(id -u)" -eq 0 ]]; then
  EXTRA_ARGS+=(--allow-root)
fi
exec "$VENV_DIR/bin/jupyter" lab --ip=0.0.0.0 --no-browser "\${EXTRA_ARGS[@]}" "\$@"
EOF
chmod 755 "$BIN_DIR/jlab" "$BIN_DIR/orbitterm"
if [[ -d "/usr/local/bin" && -w "/usr/local/bin" && "$BIN_DIR" != "/usr/local/bin" ]]; then
  ln -sf "$BIN_DIR/orbitterm" /usr/local/bin/orbitterm 2>/dev/null || true
  ln -sf "$BIN_DIR/jlab" /usr/local/bin/jlab 2>/dev/null || true
fi

if [[ "$DO_SETUP" -eq 1 ]]; then
  "$VENV_DIR/bin/jlab" setup || true
fi
if [[ "$DO_START" -eq 1 ]]; then
  exec "$BIN_DIR/orbitterm" --port="$PORT"
fi
echo "[orbitterm] Installed! Run 'orbitterm --port $PORT' to start."
"""


def get_install_script_text() -> str:
    """Return `install.sh` from repo root when present, else the wheel-bundled installer."""
    repo_install = Path(__file__).resolve().parent.parent.parent / "install.sh"
    if repo_install.is_file():
        return repo_install.read_text(encoding="utf-8")
    return _EMBEDDED_INSTALL_SH


def resolve_jlab_mcp_invocation(
    *,
    hub_url: str | None = None,
    token: str | None = None,
) -> tuple[str, list[str]]:
    """Return `(command, args)` using an absolute path so external harnesses always find `jlab`."""
    py_dir = Path(sys.executable).resolve().parent
    candidates = [
        py_dir / "jlab",
        Path.home() / ".local" / "bin" / "jlab",
        Path.home() / ".orbitterm" / "venv" / "bin" / "jlab",
    ]
    which_jlab = shutil.which("jlab")
    if which_jlab:
        candidates.insert(0, Path(which_jlab))

    cmd = ""
    args = ["mcp"]
    for cand in candidates:
        if cand.is_file() and os.access(cand, os.X_OK):
            cmd = str(cand.resolve())
            break
    if not cmd:
        cmd = str(Path(sys.executable).resolve())
        args = ["-m", "jupyterlab.jlab_cli", "mcp"]

    if hub_url:
        args.extend(["--url", hub_url.strip().rstrip("/")])
        if token:
            args.extend(["--token", token.strip()])
    return cmd, args


def _atomic_write_text(path: Path, text: str, mode: int = 0o600) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    if path.is_file():
        bak = path.with_name(path.name + ".orbitterm.bak")
        if not bak.exists():
            try:
                shutil.copy2(path, bak)
            except OSError:
                pass
    tmp = path.with_name(f".{path.name}.orbitterm.tmp.{os.getpid()}")
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, mode)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            fh.write(text)
        os.replace(tmp, path)
        try:
            os.chmod(path, mode)
        except OSError:
            pass
    except BaseException:
        try:
            tmp.unlink(missing_ok=True)
        except OSError:
            pass
        raise


def _read_json_dict(path: Path) -> dict[str, Any]:
    if not path.is_file():
        return {}
    raw = path.read_text(encoding="utf-8").strip()
    if not raw:
        return {}
    data = json.loads(raw)
    if not isinstance(data, dict):
        raise ValueError(f"{path} does not contain a JSON object")
    return data


def _toml_has_orbitterm_mcp(path: Path) -> bool:
    if not path.is_file():
        return False
    text = path.read_text(encoding="utf-8", errors="replace")
    return bool(re.search(r"(?m)^\s*\[mcp_servers\.orbitterm\]\s*$", text))


def _toml_set_orbitterm_mcp(path: Path, command: str, args: list[str]) -> None:
    text = path.read_text(encoding="utf-8", errors="replace") if path.is_file() else ""
    args_literal = ", ".join(json.dumps(a) for a in args)
    block = (
        "[mcp_servers.orbitterm]\n"
        f"command = {json.dumps(command)}\n"
        f"args = [{args_literal}]\n"
    )
    matches = list(_TOML_SECTION_RE.finditer(text))
    start_idx: int | None = None
    end_idx: int | None = None
    for idx, m in enumerate(matches):
        if m.group(1).strip() == "mcp_servers.orbitterm":
            start_idx = m.start()
            end_idx = matches[idx + 1].start() if idx + 1 < len(matches) else len(text)
            break

    if start_idx is not None and end_idx is not None:
        new_text = text[:start_idx] + block + ("\n" if end_idx < len(text) else "") + text[end_idx:]
    else:
        sep = "\n\n" if text and not text.endswith("\n\n") else ("\n" if text and not text.endswith("\n") else "")
        new_text = f"{text.rstrip()}{sep}{block}" if text.strip() else block
    _atomic_write_text(path, new_text, mode=0o600)


def _toml_remove_orbitterm_mcp(path: Path) -> bool:
    if not path.is_file():
        return False
    text = path.read_text(encoding="utf-8", errors="replace")
    matches = list(_TOML_SECTION_RE.finditer(text))
    for idx, m in enumerate(matches):
        if m.group(1).strip() == "mcp_servers.orbitterm":
            start_idx = m.start()
            end_idx = matches[idx + 1].start() if idx + 1 < len(matches) else len(text)
            new_text = (text[:start_idx].rstrip() + "\n\n" + text[end_idx:].lstrip()).strip() + "\n"
            _atomic_write_text(path, new_text if new_text.strip() else "", mode=0o600)
            return True
    return False


def _harness_specs(home: Path | None = None) -> list[dict[str, Any]]:
    h = (home or Path.home()).expanduser()
    return [
        {
            "id": "claude",
            "name": "Claude Code",
            "cli": "claude",
            "kind": "json_mcp_servers",
            "configPath": h / ".claude.json",
            "detectDirs": [h / ".claude", h / ".claude.json"],
            "skillPath": h / ".claude" / "skills" / "orbitterm" / "SKILL.md",
            "description": "Anthropic Claude Code CLI (~/.claude.json + Skill)",
        },
        {
            "id": "codex",
            "name": "OpenAI Codex",
            "cli": "codex",
            "kind": "codex_toml",
            "configPath": h / ".codex" / "config.toml",
            "detectDirs": [h / ".codex"],
            "skillPath": h / ".codex" / "skills" / "orbitterm" / "SKILL.md",
            "description": "OpenAI Codex CLI (~/.codex/config.toml + Skill)",
        },
        {
            "id": "agy",
            "name": "Antigravity (agy)",
            "cli": "agy",
            "kind": "json_agy_mcp",
            "configPath": h / ".gemini" / "config" / "mcp_config.json",
            "detectDirs": [h / ".gemini" / "antigravity-cli", h / ".gemini" / "antigravity", h / ".gemini" / "config"],
            "skillPath": h / ".agents" / "skills" / "orbitterm" / "SKILL.md",
            "description": "Google Antigravity CLI & App (~/.gemini/config/mcp_config.json + Skill)",
        },
        {
            "id": "cursor",
            "name": "Cursor",
            "cli": "cursor",
            "kind": "json_mcp_servers",
            "configPath": h / ".cursor" / "mcp.json",
            "detectDirs": [h / ".cursor"],
            "skillPath": h / ".agents" / "skills" / "orbitterm" / "SKILL.md",
            "description": "Cursor IDE & Agent (~/.cursor/mcp.json)",
        },
        {
            "id": "gemini",
            "name": "Gemini CLI",
            "cli": "gemini",
            "kind": "json_mcp_servers",
            "configPath": h / ".gemini" / "settings.json",
            "detectDirs": [h / ".gemini" / "settings.json"],
            "skillPath": h / ".agents" / "skills" / "orbitterm" / "SKILL.md",
            "description": "Google Gemini CLI (~/.gemini/settings.json)",
        },
        {
            "id": "opencode",
            "name": "OpenCode",
            "cli": "opencode",
            "kind": "json_opencode",
            "configPath": h / ".config" / "opencode" / "opencode.json",
            "detectDirs": [h / ".config" / "opencode"],
            "skillPath": h / ".config" / "opencode" / "skills" / "orbitterm" / "SKILL.md",
            "description": "OpenCode CLI (~/.config/opencode/opencode.json + Skill)",
        },
    ]


def _is_mcp_configured(spec: dict[str, Any]) -> bool:
    cfg_path: Path = spec["configPath"]
    kind = spec["kind"]
    try:
        if kind == "codex_toml":
            return _toml_has_orbitterm_mcp(cfg_path)
        data = _read_json_dict(cfg_path)
        if kind == "json_opencode":
            mcp = data.get("mcp")
            return isinstance(mcp, dict) and "orbitterm" in mcp
        servers = data.get("mcpServers")
        return isinstance(servers, dict) and "orbitterm" in servers
    except Exception:
        return False


def detect_harnesses(home: Path | None = None) -> list[dict[str, Any]]:
    """Return detection and configuration status for all supported Agent harnesses."""
    out: list[dict[str, Any]] = []
    for spec in _harness_specs(home):
        cli_found = shutil.which(spec["cli"]) is not None
        dir_found = any(p.exists() for p in spec["detectDirs"])
        skill_path: Path = spec["skillPath"]
        out.append(
            {
                "id": spec["id"],
                "name": spec["name"],
                "description": spec["description"],
                "detected": cli_found or dir_found,
                "cliFound": cli_found,
                "configPath": str(spec["configPath"]),
                "skillPath": str(skill_path),
                "mcpConfigured": _is_mcp_configured(spec),
                "skillInstalled": skill_path.is_file(),
            }
        )
    return out


def configure_harnesses(
    targets: list[str] | None = None,
    *,
    home: Path | None = None,
    install_skill: bool = True,
    hub_url: str | None = None,
    token: str | None = None,
    dry_run: bool = False,
) -> dict[str, Any]:
    """Configure OrbitTerm MCP + Skill for selected (or all detected) harnesses."""
    h = (home or Path.home()).expanduser()
    specs = _harness_specs(h)
    spec_map = {s["id"]: s for s in specs}
    cmd, args = resolve_jlab_mcp_invocation(hub_url=hub_url, token=token)

    if targets is None or targets == ["auto"]:
        selected_ids = [
            s["id"]
            for s in specs
            if (shutil.which(s["cli"]) is not None or any(p.exists() for p in s["detectDirs"]))
        ]
    elif targets == ["all"]:
        selected_ids = [s["id"] for s in specs]
    else:
        selected_ids = [t.strip().lower() for t in targets if t.strip().lower() in spec_map]

    results: list[dict[str, Any]] = []
    shared_skill_path = h / ".agents" / "skills" / "orbitterm" / "SKILL.md"
    if install_skill and not dry_run and selected_ids:
        _atomic_write_text(shared_skill_path, ORBITTERM_SKILL_MD, mode=0o644)

    for hid in selected_ids:
        spec = spec_map[hid]
        cfg_path: Path = spec["configPath"]
        skill_path: Path = spec["skillPath"]
        kind = spec["kind"]
        try:
            if not dry_run:
                if kind == "codex_toml":
                    _toml_set_orbitterm_mcp(cfg_path, cmd, args)
                elif kind == "json_opencode":
                    data = _read_json_dict(cfg_path)
                    mcp = data.get("mcp")
                    if not isinstance(mcp, dict):
                        mcp = {}
                        data["mcp"] = mcp
                    mcp["orbitterm"] = {
                        "type": "local",
                        "command": [cmd, *args],
                        "enabled": True,
                    }
                    _atomic_write_text(cfg_path, json.dumps(data, indent=2, ensure_ascii=False) + "\n", mode=0o600)
                else:
                    data = _read_json_dict(cfg_path)
                    servers = data.get("mcpServers")
                    if not isinstance(servers, dict):
                        servers = {}
                        data["mcpServers"] = servers
                    entry: dict[str, Any] = {"command": cmd, "args": args}
                    if kind == "json_agy_mcp":
                        entry["disabled"] = False
                    servers["orbitterm"] = entry
                    _atomic_write_text(cfg_path, json.dumps(data, indent=2, ensure_ascii=False) + "\n", mode=0o600)

                if install_skill and skill_path != shared_skill_path:
                    _atomic_write_text(skill_path, ORBITTERM_SKILL_MD, mode=0o644)

            results.append(
                {
                    "id": hid,
                    "name": spec["name"],
                    "ok": True,
                    "dryRun": dry_run,
                    "configPath": str(cfg_path),
                    "skillPath": str(skill_path) if install_skill else None,
                }
            )
        except Exception as err:
            results.append(
                {
                    "id": hid,
                    "name": spec["name"],
                    "ok": False,
                    "error": str(err),
                    "configPath": str(cfg_path),
                }
            )

    return {
        "ok": all(r.get("ok") for r in results),
        "jlabCommand": [cmd, *args],
        "configured": results,
        "harnesses": detect_harnesses(h),
    }


def uninstall_harnesses(
    targets: list[str] | None = None,
    *,
    home: Path | None = None,
    remove_skill: bool = True,
) -> dict[str, Any]:
    """Cleanly remove OrbitTerm MCP entries (and optional Skill files) from harnesses."""
    h = (home or Path.home()).expanduser()
    specs = _harness_specs(h)
    spec_map = {s["id"]: s for s in specs}
    selected_ids = (
        [s["id"] for s in specs]
        if (not targets or targets in (["all"], ["auto"]))
        else [t.strip().lower() for t in targets if t.strip().lower() in spec_map]
    )

    removed: list[dict[str, Any]] = []
    for hid in selected_ids:
        spec = spec_map[hid]
        cfg_path: Path = spec["configPath"]
        skill_path: Path = spec["skillPath"]
        kind = spec["kind"]
        changed = False
        try:
            if kind == "codex_toml":
                changed = _toml_remove_orbitterm_mcp(cfg_path)
            elif cfg_path.is_file():
                data = _read_json_dict(cfg_path)
                container_key = "mcp" if kind == "json_opencode" else "mcpServers"
                container = data.get(container_key)
                if isinstance(container, dict) and "orbitterm" in container:
                    container.pop("orbitterm", None)
                    _atomic_write_text(cfg_path, json.dumps(data, indent=2, ensure_ascii=False) + "\n", mode=0o600)
                    changed = True
            if remove_skill and skill_path.is_file():
                skill_path.unlink(missing_ok=True)
                changed = True
            removed.append({"id": hid, "ok": True, "changed": changed})
        except Exception as err:
            removed.append({"id": hid, "ok": False, "error": str(err)})

    if remove_skill:
        shared_skill = h / ".agents" / "skills" / "orbitterm" / "SKILL.md"
        if shared_skill.is_file():
            try:
                shared_skill.unlink(missing_ok=True)
            except OSError:
                pass

    return {"ok": all(r.get("ok") for r in removed), "removed": removed, "harnesses": detect_harnesses(h)}


class HarnessSetupHandler(APIHandler):
    """Inspect and one-click configure installed AI Agent harnesses (MCP + Skill)."""

    auth_resource = "terminals"

    @web.authenticated
    @authorized
    async def get(self) -> None:
        cmd, args = resolve_jlab_mcp_invocation()
        harnesses = await asyncio.to_thread(detect_harnesses)
        self.finish(
            json.dumps(
                {
                    "ok": True,
                    "jlabCommand": [cmd, *args],
                    "harnesses": harnesses,
                }
            )
        )

    @web.authenticated
    @authorized
    async def post(self) -> None:
        body = self.get_json_body() or {}
        action = str(body.get("action") or "configure").strip().lower()
        raw_targets = body.get("harnesses")
        targets = (
            [str(t) for t in raw_targets if isinstance(t, str)]
            if isinstance(raw_targets, list)
            else ["auto"]
        )
        install_skill = bool(body.get("installSkill", True))
        if action == "uninstall":
            res = await asyncio.to_thread(
                uninstall_harnesses,
                targets,
                remove_skill=bool(body.get("removeSkill", True)),
            )
        else:
            res = await asyncio.to_thread(
                configure_harnesses,
                targets,
                install_skill=install_skill,
                dry_run=bool(body.get("dryRun", False)),
            )
        self.finish(json.dumps(res))
