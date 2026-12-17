#!/usr/bin/env bash
# OrbitTerm One-Line Installer & Multi-Harness Auto-Configurator
#
# Full Hub install + auto-configure all installed AI Agent harnesses (Claude/Codex/agy/Cursor/Gemini/OpenCode):
#   curl -fsSL https://raw.githubusercontent.com/dongZheX/OrbitTerm/main/install.sh | bash
#
# Zero-install Worker-only connect (no JupyterLab or AI Agent needed on remote GPU server):
#   curl -fsSL https://raw.githubusercontent.com/dongZheX/OrbitTerm/main/install.sh | bash -s -- --remote http://<hub>:8888 --token <tok>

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
    -h|--help)
      cat <<'EOF'
OrbitTerm One-Line Installer

Usage:
  install.sh [options]

Options:
  --venv <dir>        Virtualenv path (default: ~/.orbitterm/venv)
  --wheel <path|url>  Install a specific local .whl or URL
  --no-setup          Skip automatic MCP + Skill setup for local Agent harnesses
  --start             Start OrbitTerm immediately after installing
  --port <port>       Port when using --start (default: 8888)
  --remote <hub-url>  Worker-only mode: skip JupyterLab and join Hub via zero-install Python 3 connector
  --token <token>     Hub token for --remote worker mode
  --id <node_id>      Node ID for --remote worker mode (default: hostname)
EOF
      exit 0
      ;;
    *) shift ;;
  esac
done

log() { printf '\033[1;36m[orbitterm]\033[0m %s\n' "$*"; }
warn() { printf '\033[1;33m[orbitterm]\033[0m %s\n' "$*" >&2; }
die() { printf '\033[1;31m[orbitterm]\033[0m Error: %s\n' "$*" >&2; exit 1; }

# Worker-only mode: zero JupyterLab, zero AI Agent, pure Python 3 background connector
if [[ -n "$REMOTE_HUB" ]]; then
  JOIN_URL="${REMOTE_HUB%/}/lab/api/nodes/join-script"
  CURL_AUTH=()
  if [[ -n "$REMOTE_TOKEN" ]]; then
    CURL_AUTH=(-H "Authorization: token ${REMOTE_TOKEN}")
  fi
  ARGS=(--daemon --hub "$REMOTE_HUB")
  [[ -n "$REMOTE_TOKEN" ]] && ARGS+=(--token "$REMOTE_TOKEN")
  [[ -n "$REMOTE_ID" ]] && ARGS+=(--id "$REMOTE_ID")
  log "Connecting this machine as a zero-install OrbitTerm Worker -> $REMOTE_HUB"
  curl -fsSL "${CURL_AUTH[@]}" "$JOIN_URL" | bash -s -- "${ARGS[@]}"
  exit 0
fi

# Resolve wheel URL or local wheel path
resolve_wheel() {
  if [[ -n "$WHEEL_SRC" ]]; then
    printf '%s\n' "$WHEEL_SRC"
    return
  fi
  # Local dist/ wheel if invoked from a cloned OrbitTerm repo
  local local_whl
  local_whl="$(ls -t ./dist/jupyterlab-*.whl 2>/dev/null | head -n 1 || true)"
  if [[ -n "$local_whl" && -f "$local_whl" ]]; then
    printf '%s\n' "$local_whl"
    return
  fi
  # Query GitHub Releases latest wheel URL
  if command -v curl >/dev/null 2>&1 && command -v python3 >/dev/null 2>&1; then
    local latest_url
    latest_url="$(curl -fsSL "https://api.github.com/repos/${REPO}/releases/latest" 2>/dev/null | python3 -c '
import json, sys
try:
    data = json.load(sys.stdin)
    for a in data.get("assets") or []:
        u = str(a.get("browser_download_url") or "")
        if u.endswith(".whl"):
            print(u)
            break
except Exception:
    pass
' || true)"
    if [[ -n "$latest_url" ]]; then
      printf '%s\n' "$latest_url"
      return
    fi
  fi
  printf 'https://github.com/%s/releases/download/v0.7.0-orbitterm/jupyterlab-4.7.0rc0-py3-none-any.whl\n' "$REPO"
}

TARGET_WHEEL="$(resolve_wheel)"
log "Installing OrbitTerm from: $TARGET_WHEEL"

mkdir -p "$(dirname "$VENV_DIR")" "$BIN_DIR"

if command -v uv >/dev/null 2>&1; then
  if [[ ! -x "$VENV_DIR/bin/python" ]]; then
    log "Creating virtualenv with uv at $VENV_DIR..."
    uv venv "$VENV_DIR" --python 3.12 2>/dev/null || uv venv "$VENV_DIR"
  fi
  uv pip install --python "$VENV_DIR/bin/python" --upgrade "$TARGET_WHEEL"
else
  PY_BIN="$(command -v python3 || true)"
  [[ -n "$PY_BIN" ]] || die "python3 or uv is required to install OrbitTerm."
  if [[ ! -x "$VENV_DIR/bin/python" ]]; then
    log "Creating virtualenv with python3 at $VENV_DIR..."
    "$PY_BIN" -m venv "$VENV_DIR"
  fi
  "$VENV_DIR/bin/pip" install --upgrade pip >/dev/null 2>&1 || true
  "$VENV_DIR/bin/pip" install --upgrade "$TARGET_WHEEL"
fi

# Install convenient ~/.local/bin/jlab and ~/.local/bin/orbitterm shims
cat > "$BIN_DIR/jlab" <<EOF
#!/usr/bin/env bash
exec "$VENV_DIR/bin/jlab" "\$@"
EOF
chmod 755 "$BIN_DIR/jlab"

cat > "$BIN_DIR/orbitterm" <<EOF
#!/usr/bin/env bash
exec "$VENV_DIR/bin/jupyter" lab --ip=0.0.0.0 --no-browser "\$@"
EOF
chmod 755 "$BIN_DIR/orbitterm"

log "Installed CLI shims: $BIN_DIR/jlab and $BIN_DIR/orbitterm"

if [[ "$DO_SETUP" -eq 1 ]]; then
  log "Auto-configuring detected AI Agent harnesses (MCP + orbitterm Skill)..."
  "$VENV_DIR/bin/jlab" setup || warn "Harness setup skipped or had partial warnings; re-run 'jlab setup' anytime."
fi

if [[ ":$PATH:" != *":$BIN_DIR:"* ]]; then
  warn "Add $BIN_DIR to your PATH (e.g. export PATH=\"$BIN_DIR:\$PATH\") to use 'orbitterm' and 'jlab' globally."
fi

if [[ "$DO_START" -eq 1 ]]; then
  log "Starting OrbitTerm on 0.0.0.0:${PORT}..."
  exec "$VENV_DIR/bin/jupyter" lab --ip=0.0.0.0 --port="$PORT" --no-browser
fi

log "Done! Start OrbitTerm anytime with:"
printf '  %s --port %s\n' "$BIN_DIR/orbitterm" "$PORT"
log "To connect another GPU server without installing JupyterLab, click 'Cluster' in the UI or run:"
printf '  %s deploy user@your-gpu-server\n' "$BIN_DIR/jlab"
