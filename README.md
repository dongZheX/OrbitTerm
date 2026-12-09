<div align="center">

# OrbitTerm

### I refused to quit JupyterLab. So I gave it a Rust heart and turned it into a Multi-Agent Cockpit.

**Same `jupyter lab` command. Zero muscle-memory tax. 58× fewer WebSocket frames. Sessions survive restarts.**

[English](README.md) · [简体中文](README.zh-CN.md)

[![Release](https://img.shields.io/badge/release-v0.6.1--orbitterm-6366f1?style=for-the-badge)](https://github.com/dongZheX/OrbitTerm/releases/tag/v0.6.1-orbitterm)
[![Rust PTY](https://img.shields.io/badge/PTY_Engine-Rust_Binary_WS-f97316?style=for-the-badge)](#-the-numbers-rust-pty-vs-stock-terminado)
[![Platforms](https://img.shields.io/badge/macOS_ARM64_%7C_Linux_x86__64-Pre--bundled-10b981?style=for-the-badge)](#-30-second-install-still-just-jupyter-lab)
[![License](https://img.shields.io/badge/BSD--3--Clause-Built_on_JupyterLab-3b82f6?style=for-the-badge)](LICENSE)

<br />

<img src="docs/showcase/01-hero-workspace.png" alt="OrbitTerm Multi-Agent Split Workspace" width="100%" />

<sub><em>Left: <code>claude-code</code> waiting for approval (amber highlight + <code>⌥⌘A</code> jump). Right: <code>agy</code> streaming over binary Rust PTY. Bottom: live CPU/RAM/GPU & agent counters.</em></sub>

</div>

---

## The Confession

> **I am a stubborn JupyterLab devotee.**
>
> Remote GPU boxes, single-port forwarding, instant file browsing, Markdown/HTML/Notebook previews — **JupyterLab is the only workspace I actually feel at home in.**
>
> Then AI coding agents (`Claude Code`, `agy`, `Codex`, `Gemini CLI`) took over my terminal, and stock JupyterLab started hurting everywhere:
> - Running `agy` or `Claude Code` in `terminado` felt like watching a strobe light through molasses.
> - One `Ctrl+C` restart of `jupyter lab` nuked all 6 running agents and wiped my terminal groups.
> - Six terminals all showed the exact same green dot — good luck guessing which agent was blocked waiting for you to press `y`.
> - Trying to paste a bug screenshot into a remote server terminal greeted me with `Can't read your clipboard over SSH: install xclip`.
>
> So instead of abandoning JupyterLab, **I kept the exact `jupyter lab` workflow I love and rebuilt the engine underneath it in Rust.**

---

## Stock JupyterLab vs. OrbitTerm

| Everyday Pain Point | Stock JupyterLab | **OrbitTerm** |
| --- | --- | --- |
| **CLI habit** | `jupyter lab` | **Still `jupyter lab`** — 100% drop-in replacement |
| **PTY backend** | Python `terminado` + JSON text WS | **Native Rust PTY daemon** (`jupyterlab-pty-rs`) + raw binary `Uint8Array` WS |
| **Full-screen TUI (`agy` / Claude)** | Flickering, tearing, Mac Space-switch flash | **DEC Mode 2026 atomic coalescing** · locked **60 FPS** · 0 ms idle keystroke |
| **Restarting `jupyter lab`** | Kills every shell & agent 💀 | **Zero-loss survival** — detached Rust daemon keeps `claude-code` / `agy` alive |
| **Sidebar groups & spaces** | Flat ungrouped tabs | **Arc-style Spaces** persisted server-side across tabs, ports & restarts |
| **6 parallel AI agents** | 6 identical green dots | **4-state semantic radar** (`Running` / `Waiting Approval` / `Done` / `Error`) + **`⌥⌘A`** jump |
| **Closing a pane (`×`)** | Kills the backend process | **Canvas `×` minimizes** (agent keeps running); **Sidebar `×` kills** |
| **Pasting screenshots remotely** | `ssh -X` / `xclip` error | **`Cmd+V` / `Ctrl+V` / drag & drop / button** direct HTTP upload |
| **Code review across agents** | `git diff` wall of text | **One-click Git Worktrees** + **Side-by-side Visual Git Diff** |
| **Phone / iPad rescue** | Unusable | **Mobile drawer** + **15-key terminal accessory bar** |

---

## Architecture: How It Stays Stupidly Fast

```text
Browser (xterm.js)                           JupyterLab Server (Single Port :8888)              Detached Rust Daemon (Survives Restarts!)
┌───────────────────────────┐               ┌────────────────────────────────────┐             ┌────────────────────────────────────────────┐
│ Uint8Array fast-path      │ ◀── Binary ──▶│ Tornado Zero-Copy Binary WS Proxy  │ ◀── Local ─▶│ jupyterlab-pty-rs (macOS ARM64 / Linux x64)│
│ Zero JSON.parse           │   /lab/api/   │ 25s Native WS Ping Keepalive       │  Loopback   │ • DEC Mode 2026 Atomic Frame Coalescer     │
│ Zero UTF-16 string alloc  │   pty-ws/<id> │ Detach-on-Ctrl+C (never kills PTY) │  X-PTY-Tok  │ • 0 ms idle echo / 8 ms burst batcher      │
│ 256 KiB/frame UI guard    │               │ /lab/api/terminal-workspace (JSON) │             │ • 1 MiB UTF-8-safe Ring Buffer             │
└───────────────────────────┘               └────────────────────────────────────┘             └────────────────────┬───────────────────────┘
                                                                                                                    ▼
                                                                                                claude-code · agy · codex · zsh (always alive)
```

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

### Split Terminal + Live Visual Git Diff
Work in isolated **Git Worktrees**, inspect live `+added -deleted` counts in every pane header, and click once to review agent changes side by side — without ever leaving your browser tab.

<img src="docs/showcase/03-visual-git-diff.png" alt="OrbitTerm Split Terminal and Visual Git Diff" width="100%" />

### Minimal Terminal Launcher & Mobile Cockpit
Stripped away legacy notebooks/consoles/TOC/Extension Manager/news popups so you land straight in a clean 4-card terminal launcher — and can approve a stuck agent from your phone with a 15-key touch bar.

<div align="center">
<table>
  <tr>
    <td width="68%" align="center">
      <img src="docs/showcase/02-minimal-launcher.png" alt="Minimal Terminal Launcher" width="100%" />
      <br /><sub><em>Minimal Terminal-Only Launcher</em></sub>
    </td>
    <td width="32%" align="center">
      <img src="docs/showcase/04-mobile-workspace.png" alt="Mobile Terminal Cockpit" width="100%" />
      <br /><sub><em>Mobile Cockpit + 15-Key Accessory Bar</em></sub>
    </td>
  </tr>
</table>
</div>

---

## 30-Second Install (Still Just `jupyter lab`!)

The single `.whl` ships pre-compiled **macOS Apple Silicon (`darwin-arm64`)** and **zero-dependency static Linux (`x86_64`)** Rust PTY binaries — no Rust toolchain required.

### Fresh Install (Recommended: `uv`)
```bash
uv venv ~/orbitterm-env --python 3.12 && source ~/orbitterm-env/bin/activate
uv pip install https://github.com/dongZheX/OrbitTerm/releases/download/v0.6.1-orbitterm/jupyterlab-4.7.0rc0-py3-none-any.whl
jupyter lab --ip=0.0.0.0 --port=8888 --no-browser
```

### Drop-in Upgrade on an Existing JupyterLab Setup
```bash
uv pip install --force-reinstall --no-deps https://github.com/dongZheX/OrbitTerm/releases/download/v0.6.1-orbitterm/jupyterlab-4.7.0rc0-py3-none-any.whl
jupyter lab
```
*(No `uv`? Just swap `uv pip` for `pip`.)*

You know the persistent Rust PTY engine is live when startup prints:
```text
Persistent Rust PTY daemon started (jupyterlab-pty-rs pid=... port=...)
Reattached to persistent Rust PTY daemon (pid=... port=..., N session(s))
```

---

## Power-User Cheat Sheet

| Shortcut | Action |
| --- | --- |
| **`⌥⌘A`** | Jump straight to the next Agent waiting for approval / errored |
| **`⌘K`** | Global Command Palette (files, terminals, spaces, actions) |
| **`⌘D` / `⌘⇧D`** | Split active terminal right / down |
| **`⌘⇧↵`** | Zoom / unzoom active pane |
| **`⌥⌘N`** | Flash pane numbers (`1–9`) to jump instantly |

**Agent-to-UI CLI (`jlab`)** — call from inside any OrbitTerm shell:
```bash
jlab open report.html                         # Pop an HTML/Markdown/Notebook/Plot into an adjacent pane
jlab diff                                     # Pop the Visual Git Diff panel right beside your agent
jlab status waiting "Approve prod migration"  # Push explicit status + summary to sidebar & badge
jlab notify "Benchmark complete"              # Fire a browser toast/notification
jlab agent --hub http://<hub>:8888 --token <tok> --id gpu02  # Reverse WS tunnel from NAT/GPU box
jlab nodes                                    # List connected machines (WS / WS-TUNNEL / HTTP)
jlab run --node gpu02 "nvidia-smi"            # Stream command output live over WebSocket (no SSH)
jlab send --node gpu02 --term 1 "ls -la"      # Inject command into a live remote terminal pane
jlab read --node gpu02 --term 1 --lines 40    # Read recent output from a remote terminal pane
jlab share --term 1                           # Create a scoped single-terminal share link (RW or --ro)
jlab guest status <SHARE_URL>                 # Inspect a shared terminal's inner Agent (zero server token)
jlab guest send <SHARE_URL> --wait-idle 2.5 "fix tests"  # Drive the inner Agent via STAP v1
```

---

## Built on JupyterLab · License & Trademark Notice

- **OrbitTerm** is proudly built on and forked from [**JupyterLab**](https://github.com/jupyterlab/jupyterlab) under the **BSD 3-Clause License** (see [LICENSE](LICENSE)).
- Original copyright: `Copyright (c) 2015-2026 Project Jupyter Contributors`.
- **Trademark Notice**: `Jupyter` and `JupyterLab` are registered trademarks of LF Charities / NumFOCUS (Project Jupyter). OrbitTerm preserves the `jupyter lab` CLI habit for drop-in ergonomics, but is an independent community fork **not affiliated with, sponsored by, or endorsed by Project Jupyter**.
