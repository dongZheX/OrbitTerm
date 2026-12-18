<div align="center">

# OrbitTerm

### I refused to quit JupyterLab. So I gave it a Rust heart, Rex Studio UI, and an Agent Switch.

**Same `jupyter lab` command · 58× fewer WebSocket frames · Full-Screen Interactive Topology Canvas (Mesh / Clusters / Fleet) · 19 native MCP tools to control ANY stock Jupyter Server & every `ready` Agent across machines.**

[English](README.md) · [简体中文](README.zh-CN.md) · [**Interactive Showcase & 1-Click Installer Site →**](https://dongzhex.github.io/OrbitTerm/)

[![Showcase](https://img.shields.io/badge/Showcase_Site-Interactive_Installer-10b981?style=for-the-badge)](https://dongzhex.github.io/OrbitTerm/)
[![Release](https://img.shields.io/badge/release-v0.9.0--orbitterm-6366f1?style=for-the-badge)](https://github.com/dongZheX/OrbitTerm/releases/tag/v0.9.0-orbitterm)
[![Rust PTY](https://img.shields.io/badge/PTY_Engine-Rust_Binary_WS-f97316?style=for-the-badge)](#-the-numbers-rust-pty-vs-stock-terminado)
[![OrbitSwitch](https://img.shields.io/badge/Agent_Router-orbitterm--router%2F1.0-38bdf8?style=for-the-badge)](#-orbitswitch-unified-agent-switch--router)
[![License](https://img.shields.io/badge/BSD--3--Clause-Built_on_JupyterLab-3b82f6?style=for-the-badge)](LICENSE)

<br />

<img src="docs/showcase/01-hero-workspace.png" alt="OrbitTerm Multi-Agent Split Workspace" width="100%" />

<sub><em>Left: <code>claude-code</code> waiting for approval (amber highlight + <code>⌥⌘A</code> jump). Right: <code>agy</code> streaming over binary Rust PTY. Bottom: live CPU/RAM/GPU & agent counters.</em></sub>

</div>

---

## 30-Second One-Line Install (Still Just `jupyter lab`!)

The single `.whl` ships pre-compiled **macOS Apple Silicon (`darwin-arm64`)** and **zero-dependency static Linux (`x86_64`)** Rust PTY binaries — no Rust toolchain required.

### 1. Main Hub Machine (Install + Auto-Configure All 6 Agent Harnesses)
```bash
curl -fsSL https://raw.githubusercontent.com/dongZheX/OrbitTerm/main/install.sh | bash
```
This single command creates an isolated `~/.orbitterm/venv` (`uv` preferred), installs global `orbitterm` & `jlab` shims (linked into `/usr/local/bin` / `~/.local/bin` with shell `PATH` wired automatically), and runs `jlab setup` to install **19 native MCP tools** + the **`orbitterm` Skill** into every detected local Agent harness:

| Harness | Config File Updated (atomic + `.orbitterm.bak` backup) | Built-in Skill |
| --- | --- | --- |
| **Claude Code** | `~/.claude.json` (`mcpServers.orbitterm`) | `~/.claude/skills/orbitterm/SKILL.md` |
| **OpenAI Codex** | `~/.codex/config.toml` (`[mcp_servers.orbitterm]`) | `~/.codex/skills/orbitterm/SKILL.md` |
| **Antigravity (`agy`)** | `~/.gemini/config/mcp_config.json` | `~/.agents/skills/orbitterm/SKILL.md` |
| **Cursor** | `~/.cursor/mcp.json` | `~/.agents/skills/orbitterm/SKILL.md` |
| **Gemini CLI** | `~/.gemini/settings.json` | `~/.agents/skills/orbitterm/SKILL.md` |
| **OpenCode** | `~/.config/opencode/opencode.json` | `~/.config/opencode/skills/orbitterm/SKILL.md` |

Start OrbitTerm Hub (prints a concrete LAN IP URL and ready-to-paste `jlab jupyter connect` banner on startup; supports `--start --daemon --port --token` directly from `install.sh` too):
```bash
orbitterm --port 8888
```

### 2. Full Control Over ANY Stock Jupyter Server (Zero Server Modification · One-Way Networks)
Have an existing vanilla Jupyter Server (or remote OrbitTerm server) behind a corporate K8S network that cannot connect back to your laptop? Just pass its URL + Token (tokenless XSRF negotiation & `/user/<name>` subpaths handled automatically; loopback/RFC1918 traffic bypasses corporate `http_proxy`):
```bash
jlab jupyter connect "http://10.24.1.11:8888/lab?token=..." --id gpu01
jlab jupyter new-term --node gpu01 --cmd "nvidia-smi"        # Spawn & run remote terminal
jlab jupyter ls gpu01 /workspace                              # List / read / write / edit notebooks
jlab jupyter exec-code gpu01 "import torch; print(torch.cuda.device_count())"  # Execute remote Python kernel
```

### 3. Join Any Remote GPU / NAT Server (Zero JupyterLab · Zero SSH · Zero Remote Agent)
> **Do I need to install JupyterLab or launch an AI Agent on the remote GPU machine?**
> **No.** Only Python 3 is needed. The worker opens a persistent outbound Reverse WebSocket Tunnel (`--daemon`) to your Hub — bypassing NAT/firewalls with zero inbound ports or SSH.

Copy directly from OrbitTerm's **Cluster** modal (pre-filled with your Hub URL & token), or run:
```bash
curl -fsSL -H 'Authorization: token <HUB_TOKEN>' \
  'http://<HUB_HOST>:8888/lab/api/nodes/join-script' \
  | bash -s -- --daemon --hub 'http://<HUB_HOST>:8888' --token '<HUB_TOKEN>' --id "$(hostname -s)"
```

### 4. Or Push-Deploy Directly via SSH (Zero Manual Paste)
If passwordless SSH works from your Hub, push & connect any remote box in ~3 seconds:
```bash
jlab deploy user@gpu-server --id gpu01                 # Zero-install worker daemon
jlab deploy user@gpu-server --id gpu01 --install-full  # Or install full OrbitTerm + Harnesses
```

### Manual `.whl` Install (Alternative)
```bash
uv pip install https://github.com/dongZheX/OrbitTerm/releases/download/v0.9.0-orbitterm/jupyterlab-4.7.0rc0-py3-none-any.whl
jupyter lab --ip=0.0.0.0 --port=8888 --no-browser
```

---

## Live Topology Sidebar & Full-Screen Interactive Topology Canvas (v0.9.0)

Observe and operate your entire multi-machine fleet directly inside JupyterLab — whether you have 2 GPUs or 200+ hosts across multiple clusters:

- **Dedicated Topology Sidebar**: Compact live mini-radar (automatically switches to a color-coded **Fleet Health Strip** above 6 hosts so large clusters never bloat the sidebar), live `CPU / RAM / GPU` bars, child-node drill-down (`Enter →`), inline `+ Connect` for any OrbitTerm or stock Jupyter URL, and 1-click `+ Term` / `+ claude` / `+ agy` / `+ codex`.
- **Full-Screen Interactive Topology Canvas (`⤢ Full Map`)**: Opens as a full main-area tab with **3 adaptive views**:
  1. **Mesh**: Infinite dot-grid pan/zoom/node-drag graph with animated WS latency edges, zero-overlap concentric rings, and clickable **Minimap**.
  2. **Clusters (Semantic Zoom)**: Auto-groups 25–150+ hosts into cluster super-node cards with live host matrices and 1-click **`Zoom into Mesh →`** drill-down.
  3. **Fleet Matrix**: High-density Datadog-style host grid sortable live by **GPU VRAM, CPU, Latency, or Health Priority**.
- **Slide-Over Node Inspector Drawer**: Click any node in any view to inspect GPU model/telemetry, run zero-write read-only `Inspect`, approve waiting agents, or spawn & open a new remote terminal directly on that machine.

<div align="center">
<table>
  <tr>
    <td width="50%" align="center">
      <img src="docs/showcase/11-topology-canvas-clusters.png" alt="OrbitTerm Topology Clusters & Inspector Drawer" width="100%" />
      <br /><sub><em>Clusters Super-Nodes + Sidebar Fleet Strip + Slide-Over Inspector Drawer</em></sub>
    </td>
    <td width="50%" align="center">
      <img src="docs/showcase/12-topology-canvas-mesh.png" alt="OrbitTerm Semantic-Zoom Interactive Mesh Canvas" width="100%" />
      <br /><sub><em>Semantic-Zoom Mesh Canvas (Pan / Zoom / Drag / Minimap)</em></sub>
    </td>
  </tr>
</table>
</div>

---

## OrbitSwitch: Unified Agent Switch & Router

Instead of juggling SSH hosts, terminal IDs, and ad-hoc polling, any AI Agent talks to **one Switch (`orbitterm-router/1.0`)** built directly into OrbitTerm Hub (exposed over HTTP `/lab/api/router/*`, 3 native MCP tools, and `jlab router`):

- **Discover all `ready` Agents everywhere**: aggregates local terminals (`agent://local/1`), Reverse-WS & HTTP worker nodes (`agent://gpu01/1`), federated **peer OrbitTerm Hubs** (`agent://peer:us/2`), and federated **STAP share links** (`agent://stap/partner`) with live `readiness` (`ready` / `busy` / `waiting` / `leased` / `readonly` / `error`), `agentKind`, capability `tags`, GPU info, and CWD.
- **Operate by explicit address OR dynamic capability selector**: pick any `ready` `codex` agent tagged `gpu,pytorch` in one call.
- **Read-Only + Sibling Shell Golden Rule**: `inspect` reads CWD, Git diff & inner Agent transcript with **zero PTY writes**; `exec_sibling` spawns a clean shell on the target Agent's host & CWD without touching its TUI; Foreground Guard protects `ask` vs `send`.
- **Multi-Orchestrator TTL Lease Locks**: `claim` / `release` (and `autoClaim: true`) return `409 Conflict` if another orchestrator already holds the Agent.

```bash
jlab router ls --ready --tag gpu                                    # Discover ready GPU agents
jlab router inspect @gpu/trainer --json                             # Read-only context (0 PTY writes)
jlab router sibling @gpu/trainer "torchrun --nproc_per_node=8 train.py"  # Run in clean sibling shell
jlab router ask auto --select-tag gpu,pytorch --wait-idle 2.5 "Eval ckpt-500"  # Dynamic route + reply
jlab router claim agent://gpu01/1 --owner orch-main --ttl 180       # Exclusive lease lock
jlab router peer add partner https://hub/lab/share/t/<token> --tags review     # Federate STAP link
```

<img src="docs/showcase/09-agent-router.png" alt="OrbitSwitch Agent Router Console" width="100%" />

---

## Stock JupyterLab vs. OrbitTerm

| Everyday Pain Point | Stock JupyterLab | **OrbitTerm v0.9.0** |
| --- | --- | --- |
| **CLI habit** | `jupyter lab` | **Still `jupyter lab`** — 100% drop-in replacement |
| **PTY backend** | Python `terminado` + JSON text WS | **Native Rust PTY daemon** (`jupyterlab-pty-rs`) + raw binary `Uint8Array` WS |
| **Full-screen TUI (`agy` / Claude)** | Flickering, tearing, Mac Space-switch flash | **DEC Mode 2026 atomic coalescing** · locked **60 FPS** · 0 ms idle keystroke |
| **Restarting `jupyter lab`** | Kills every shell & agent | **Zero-loss survival** + **Session Restore** for CWDs & trusted Agent resume cmds |
| **UI theme & clarity** | Single dated layout | Whole-page **Orbit Classic** & **Rex Studio** themes (both **Dark & Light**) |
| **6 parallel AI agents** | 6 identical green dots | **OSC 7501 Activity Mode** (`Waiting` / `Working` / `Done` / `Idle`) + **`⌥⌘A`** jump |
| **Fleet observability & control** | Local host only | **Topology Sidebar + Full-Screen Canvas** (`Mesh` / `Clusters` / `Fleet`) |
| **Multi-machine & Stock Jupyter** | No remote control plane | **Zero-SSH Reverse WS** + **Universal Stock Jupyter Control** + **19 MCP tools** |
| **Remote web apps & files** | `ssh -L` & `scp` / `xclip` error | **In-pane Remote Port Preview** + **`Cmd+V` / drag-drop cross-machine upload** |
| **Code review across agents** | `git diff` wall of text | **One-click Git Worktrees** + **Side-by-side Visual Git Diff** |
| **Phone / iPad rescue** | Unusable | **Mobile drawer** + **15-key terminal accessory bar** |

---

## The Numbers: Rust PTY vs. Stock `terminado`

Apples-to-apples A/B benchmark in real headless Chromium (Playwright) on the exact same frontend:

| Benchmark | Stock `terminado` (JSON) | **OrbitTerm Rust PTY (Binary)** | Speedup |
| --- | --- | --- | --- |
| **Open new terminal** | `311 ms` | **`150 ms`** | **2.07× faster** |
| **4.5 MB ANSI flood** | `313 ms` (`16.05 MB/s`) | **`216 ms` (`20.85 MB/s`)** | **1.45× faster** |
| **WebSocket frames (4.5 MB)** | `4,787` text frames | **`82` binary frames** | **58× fewer frames** |
| **Wire traffic (4.5 MB)** | `5.02 MB` | **`4.50 MB`** | **-10.4% bandwidth** |
| **120× DEC Mode 2026 TUI redraws** | `262` torn fragments | **`12` atomic frames** (`121 ms`) | **21.8× coalesced** |
| **Main-thread max frame delta** | `9 ms` | **`9 ms`** | **Locked 60 FPS** |
| **Reload scrollback buffer** | `512 KB` | **`1 MiB` (UTF-8 safe)** | **2× capacity** |

---

## Visual Tour

### Whole-Page Rex Studio Theme (Dark & Light) + OSC 7501 Activity Mode
Toggle between **Orbit Classic** and **Rex Studio** right from the top bar — complete with live **Waiting on you / Working / Done / Idle** activity grouping, progress bars, and program icon capsules.

<div align="center">
<table>
  <tr>
    <td width="50%" align="center">
      <img src="docs/showcase/05-rex-activity-dark.png" alt="Rex Studio Dark Activity Mode" width="100%" />
      <br /><sub><em>Rex Studio Dark · OSC 7501 Activity Mode</em></sub>
    </td>
    <td width="50%" align="center">
      <img src="docs/showcase/06-rex-activity-light.png" alt="Rex Studio Light Activity Mode" width="100%" />
      <br /><sub><em>Rex Studio Light · Crisp Daylight Contrast</em></sub>
    </td>
  </tr>
</table>
</div>

### ⌘K Cross-Machine Session Picker & Zero-SSH Remote Port Preview
Jump across local and remote GPU sessions with `⌘K` / `⌘1–9`, and preview remote TensorBoard / Vite / FastAPI ports directly in a split pane over Reverse WS Tunnel — zero `ssh -L`.

<div align="center">
<table>
  <tr>
    <td width="46%" align="center">
      <img src="docs/showcase/07-session-picker.png" alt="Cross-Machine Session Picker" width="100%" />
      <br /><sub><em>⌘K Cross-Machine Session Picker</em></sub>
    </td>
    <td width="54%" align="center">
      <img src="docs/showcase/08-port-preview.png" alt="Remote Port Preview" width="100%" />
      <br /><sub><em>In-Pane Remote Port Preview over Reverse WS Tunnel</em></sub>
    </td>
  </tr>
</table>
</div>

### Split Terminal + Live Visual Git Diff & Mobile Cockpit
<div align="center">
<table>
  <tr>
    <td width="68%" align="center">
      <img src="docs/showcase/03-visual-git-diff.png" alt="Visual Git Diff" width="100%" />
      <br /><sub><em>Git Worktree + Side-by-Side Visual Git Diff</em></sub>
    </td>
    <td width="32%" align="center">
      <img src="docs/showcase/04-mobile-workspace.png" alt="Mobile Terminal Cockpit" width="100%" />
      <br /><sub><em>Mobile Cockpit + 15-Key Accessory Bar</em></sub>
    </td>
  </tr>
</table>
</div>

---

## Power-User Cheat Sheet

| Shortcut | Action |
| --- | --- |
| **`⌥⌘A`** | Jump straight to the next Agent waiting for approval / errored |
| **`⌘K`** | Cross-Machine Session Picker (`⌘1–9` instant jump) / Global Command Palette |
| **`⌘D` / `⌘⇧D`** | Split active terminal right / down |
| **`⌘⇧↵`** | Zoom / unzoom active pane |
| **`⌥⌘N`** | Flash pane numbers (`1–9`) to jump instantly |

**Built-in `jlab` CLI:**
```bash
jlab setup                                     # One-click 19-tool MCP + Skill setup for 6 Harnesses
jlab jupyter connect "http://host:8888/lab?token=..." --id gpu01  # Control ANY OrbitTerm or stock Jupyter
jlab jupyter new-term --node gpu01 --cmd "nvidia-smi"             # Spawn remote terminal + run cmd
jlab jupyter exec-code gpu01 "print(1 + 1)"    # Run Python on remote Jupyter kernel
jlab deploy user@gpu01 --id gpu01              # Push zero-install worker via SSH
jlab router ls --ready                         # Discover all ready Agents via OrbitSwitch
jlab router ask auto --select-tag gpu "eval"   # Dynamic capability route + prompt
jlab router sibling @gpu/agent "pytest"        # Clean sibling shell on same host & CWD
jlab run --node gpu01 --label train --split below -- "python train.py"
jlab wait train                                # Block until labeled job finishes (exact exit code)
jlab upload --term n__gpu01__1 ./data.csv --paste  # Upload file to remote host
jlab restore --run-resume                      # Restore saved CWDs & trusted Agent resume cmds
jlab open report.html / jlab diff              # Open preview / Visual Git Diff beside terminal
jlab share --term 1                            # Scoped single-terminal STAP share link (RW / --ro)
```

---

## Built on JupyterLab · License & Trademark Notice

- **OrbitTerm** is proudly built on and forked from [**JupyterLab**](https://github.com/jupyterlab/jupyterlab) under the **BSD 3-Clause License** (see [LICENSE](LICENSE)).
- Original copyright: `Copyright (c) 2015-2026 Project Jupyter Contributors`.
- **Trademark Notice**: `Jupyter` and `JupyterLab` are registered trademarks of LF Charities / NumFOCUS (Project Jupyter). OrbitTerm preserves the `jupyter lab` CLI habit for drop-in ergonomics, but is an independent community fork **not affiliated with, sponsored by, or endorsed by Project Jupyter**.
