#!/usr/bin/env bash
# OrbitTerm One-Line Installer & Multi-Harness Auto-Configurator
#
# Full Hub install + auto-configure all installed AI Agent harnesses (Claude/Codex/agy/Cursor/Gemini/OpenCode):
#   curl -fsSL https://raw.githubusercontent.com/dongZheX/OrbitTerm/main/install.sh | bash
#
# Install + start immediately in background (auto --allow-root for root, prints real reachable IP URL):
#   curl -fsSL https://raw.githubusercontent.com/dongZheX/OrbitTerm/main/install.sh | bash -s -- --start --daemon --port 8888 --token orbit-srv-token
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
DO_DAEMON=0
PORT=8888
HUB_TOKEN=""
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
    --daemon|-d) DO_DAEMON=1; shift ;;
    --port) PORT="${2:-8888}"; shift 2 ;;
    --remote) REMOTE_HUB="${2:-}"; shift 2 ;;
    --token) REMOTE_TOKEN="${2:-}"; HUB_TOKEN="${2:-}"; shift 2 ;;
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
  --daemon, -d        With --start, run OrbitTerm in background and print reachable URL
  --port <port>       Port when using --start (default: 8888)
  --token <token>     Auth token (used for --start server token or --remote Hub token)
  --remote <hub-url>  Worker-only mode: skip JupyterLab and join Hub via zero-install Python 3 connector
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
  local local_whl
  local_whl="$(ls -t ./dist/jupyterlab-*.whl 2>/dev/null | head -n 1 || true)"
  if [[ -n "$local_whl" && -f "$local_whl" ]]; then
    printf '%s\n' "$local_whl"
    return
  fi
  if command -v curl >/dev/null 2>&1 && command -v python3 >/dev/null 2>&1; then
    local latest_url
    latest_url="$(curl -fsSL "https://api.github.com/repos/${REPO}/releases/latest" 2>/dev/null | python3 -c '
import json, sys
try:
    data = json.load(sys.stdin)
    for a in data.get("assets") or []:
        u = str(a.get("browser_download_url") or "")
        if u.endswith(".whl"):
            print(u); break
except Exception:
    pass
' || true)"
    if [[ -n "$latest_url" ]]; then
      printf '%s\n' "$latest_url"
      return
    fi
  fi
  printf 'https://github.com/%s/releases/download/v0.10.0-orbitterm/jupyterlab-4.7.0rc0-py3-none-any.whl\n' "$REPO"
}

TARGET_WHEEL="$(resolve_wheel)"
log "Installing OrbitTerm from: $TARGET_WHEEL"

mkdir -p "$(dirname "$VENV_DIR")" "$BIN_DIR"

if command -v uv >/dev/null 2>&1; then
  if [[ ! -x "$VENV_DIR/bin/python" ]]; then
    log "Creating virtualenv with uv at $VENV_DIR..."
    uv venv "$VENV_DIR" --python 3.12 2>/dev/null || uv venv "$VENV_DIR"
  fi
  uv pip install --python "$VENV_DIR/bin/python" --upgrade --reinstall-package jupyterlab "$TARGET_WHEEL"
else
  PY_BIN="$(command -v python3 || true)"
  [[ -n "$PY_BIN" ]] || die "python3 or uv is required to install OrbitTerm."
  if [[ ! -x "$VENV_DIR/bin/python" ]]; then
    log "Creating virtualenv with python3 at $VENV_DIR..."
    "$PY_BIN" -m venv "$VENV_DIR"
  fi
  "$VENV_DIR/bin/pip" install --upgrade pip >/dev/null 2>&1 || true
  "$VENV_DIR/bin/pip" install --upgrade "$TARGET_WHEEL"
  "$VENV_DIR/bin/pip" install --force-reinstall --no-deps --no-cache-dir "$TARGET_WHEEL"
fi

# Install convenient ~/.local/bin/jlab and ~/.local/bin/orbitterm shims (auto --allow-root for uid 0)
cat > "$BIN_DIR/jlab" <<EOF
#!/usr/bin/env bash
exec "$VENV_DIR/bin/jlab" "\$@"
EOF
chmod 755 "$BIN_DIR/jlab"

cat > "$BIN_DIR/orbitterm" <<EOF
#!/usr/bin/env bash
EXTRA_ARGS=()
if [[ "\$(id -u)" -eq 0 ]]; then
  EXTRA_ARGS+=(--allow-root)
fi
exec "$VENV_DIR/bin/jupyter" lab --ip=0.0.0.0 --no-browser "\${EXTRA_ARGS[@]}" "\$@"
EOF
chmod 755 "$BIN_DIR/orbitterm"

# Symlink into /usr/local/bin when writable (root on K8S/Linux or Homebrew macOS) so bare `orbitterm` works immediately
LINKED_GLOBAL=0
if [[ -d "/usr/local/bin" && -w "/usr/local/bin" && "$BIN_DIR" != "/usr/local/bin" ]]; then
  ln -sf "$BIN_DIR/orbitterm" /usr/local/bin/orbitterm 2>/dev/null || true
  ln -sf "$BIN_DIR/jlab" /usr/local/bin/jlab 2>/dev/null || true
  if [[ -x "/usr/local/bin/orbitterm" ]]; then
    LINKED_GLOBAL=1
  fi
fi

# Ensure ~/.local/bin is persisted in shell rc files for non-root users
ensure_path_in_rc() {
  local rc="$1"
  local line='export PATH="$HOME/.local/bin:$PATH"'
  [[ -f "$rc" ]] || return 0
  if ! grep -Fq '.local/bin' "$rc" 2>/dev/null; then
    printf '\n# Added by OrbitTerm installer\n%s\n' "$line" >> "$rc"
  fi
}

if [[ "$LINKED_GLOBAL" -eq 1 ]]; then
  log "Installed global commands: orbitterm, jlab (linked into /usr/local/bin)"
else
  log "Installed CLI shims: $BIN_DIR/jlab and $BIN_DIR/orbitterm"
  if [[ ":$PATH:" != *":$BIN_DIR:"* ]]; then
    ensure_path_in_rc "$HOME/.bashrc"
    ensure_path_in_rc "$HOME/.zshrc"
    ensure_path_in_rc "$HOME/.profile"
    warn "Added $BIN_DIR to your shell profile. Run 'export PATH=\"$BIN_DIR:\$PATH\"' in this shell to use 'orbitterm' directly."
  fi
fi

if [[ "$DO_SETUP" -eq 1 ]]; then
  log "Auto-configuring detected AI Agent harnesses (MCP + orbitterm Skill)..."
  "$VENV_DIR/bin/jlab" setup || warn "Harness setup skipped or had partial warnings; re-run 'jlab setup' anytime."
fi

if [[ "$DO_START" -eq 1 ]]; then
  START_ARGS=(--port="$PORT")
  if [[ -n "$HUB_TOKEN" ]]; then
    START_ARGS+=(--IdentityProvider.token="$HUB_TOKEN")
  fi
  if [[ "$DO_DAEMON" -eq 1 ]]; then
    STATE_DIR="${HOME}/.orbitterm"
    mkdir -p "$STATE_DIR"
    LOG_FILE="${STATE_DIR}/hub_${PORT}.log"
    PID_FILE="${STATE_DIR}/hub_${PORT}.pid"
    if [[ -f "$PID_FILE" ]]; then
      OLD_PID="$(cat "$PID_FILE" 2>/dev/null || true)"
      if [[ -n "$OLD_PID" ]] && kill -0 "$OLD_PID" 2>/dev/null; then
        kill "$OLD_PID" 2>/dev/null || true
        sleep 0.5
      fi
    fi
    nohup "$BIN_DIR/orbitterm" "${START_ARGS[@]}" >"$LOG_FILE" 2>&1 </dev/null &
    NEW_PID=$!
    echo "$NEW_PID" > "$PID_FILE"
    log "OrbitTerm started in background (pid=$NEW_PID, log=$LOG_FILE)"
    for _ in $(seq 1 40); do
      if grep -q '\[OrbitTerm\] Network URL' "$LOG_FILE" 2>/dev/null; then
        grep '\[OrbitTerm\]' "$LOG_FILE" | tail -n 4
        exit 0
      fi
      if ! kill -0 "$NEW_PID" 2>/dev/null; then
        tail -n 20 "$LOG_FILE" >&2 || true
        die "OrbitTerm exited early (check $LOG_FILE)"
      fi
      sleep 0.25
    done
    grep -E '(http://|\[OrbitTerm\])' "$LOG_FILE" | tail -n 6 || true
    exit 0
  fi
  log "Starting OrbitTerm on 0.0.0.0:${PORT}..."
  exec "$BIN_DIR/orbitterm" "${START_ARGS[@]}"
fi

log "Done! Start OrbitTerm anytime with:"
printf '  orbitterm --port %s\n' "$PORT"
log "Or connect another remote GPU machine to your Hub (zero install on worker):"
printf '  jlab join-cmd\n'
