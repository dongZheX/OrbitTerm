<div align="center">

# OrbitTerm

**A high-speed, Rust-powered multi-agent terminal workspace — built on top of JupyterLab.**

[English](README.md) | [简体中文](README.zh-CN.md)

[![Release](https://img.shields.io/badge/release-v4.7.0rc0--agentic.5-6366f1?style=flat-square)](https://github.com/dongZheX/jupyterlab/releases/tag/v4.7.0rc0-agentic.5)
[![PTY Engine](https://img.shields.io/badge/PTY-Rust%20Binary%20WS-f97316?style=flat-square)](#-rust-pty-engine-benchmark)
[![Platforms](https://img.shields.io/badge/platforms-macOS%20ARM64%20%7C%20Linux%20x86__64-10b981?style=flat-square)](#-quick-install)
[![License](https://img.shields.io/badge/license-BSD--3--Clause-blue?style=flat-square)](LICENSE)

<br />

<img src="docs/showcase/01-hero-workspace.png" alt="OrbitTerm Multi-Agent Split Workspace" width="100%" />

</div>

---

## Why OrbitTerm?

> **Built by a longtime JupyterLab devotee.**
>
> I have used JupyterLab for years — it is the only web IDE I truly feel at home in for remote servers, file browsing, notebooks, and rich previews. Yet once my daily workflow shifted to running **multiple AI coding agents** (`Claude Code`, `agy`, `Codex`, `Gemini CLI`) in parallel, stock JupyterLab had too many painful rough edges:
>
> - Web terminals lagged and flickered violently under fast full-screen TUIs (`terminado` + JSON WebSockets).
> - Restarting `jupyter lab` killed every running shell/agent and wiped your session layout.
> - Six open terminals all showed the exact same green dot — you couldn't tell which agent was working, which was stuck waiting for `y` approval, or which had finished.
> - Pasting screenshots into a remote server terminal failed with `ssh -X` / `xclip` errors.
> - Flat terminal tabs, Jupyter news popups, and unused sidebars got in the way.
>
> Instead of abandoning JupyterLab, **OrbitTerm** re-engineers the terminal engine, persistence layer, and multi-agent UX directly on top of **JupyterLab** — keeping everything JupyterLab users love while making it feel like a native desktop cockpit.

---

## Key Features

### 1. Native Rust PTY Engine (`jupyterlab-pty-rs`)
- **Zero-copy binary WebSockets (`/lab/api/pty-ws/<name>`)**: Streams raw UTF-8 `Uint8Array` frames directly into `xterm.write(Uint8Array)` with zero `JSON.parse` and zero UTF-16 string allocation on the hot path.
- **DEC Mode 2026 Synchronized Output Coalescer**: Batches `\x1b[?2026h`…`\x1b[?2026l` full-screen TUI redraws into atomic frames so `agy`, `Claude Code`, and `Codex` never tear or flash, while keeping idle keystroke latency at **0 ms**.
- **1 MiB UTF-8-safe Ring Buffer**: Reloading your browser or switching devices restores terminal scrollback cleanly without garbled multibyte characters.
- **Pre-bundled & Graceful Fallback**: Ships pre-compiled `darwin-arm64` and zero-dependency static-PIE `linux-x86_64` binaries inside the wheel, with automatic fallback to enhanced `terminado` on other architectures.

### 2. Zero-Loss Persistence Across JupyterLab Restarts
- **Detached Rust PTY Daemon**: `jupyterlab-pty-rs` runs independently of the Python server (`~/.jupyter/jupyterlab-pty-rs.json`, mode `0600`). Stopping or upgrading `jupyter lab` detaches cleanly instead of killing sessions — running `claude-code`, `agy`, `codex`, and dev servers stay alive uninterrupted.
- **Global Server-Side Spaces & Groups**: Terminal groups, colors, pinned favorites, and custom titles persist server-side (`/lab/api/terminal-workspace`) across restarts, multiple tabs (`/lab/workspaces/auto-*`), browsers, and ports.
- **Smart Reconnect & 25s WS Keepalive**: 1.5s debounce prevents transient `"Reconnecting…"` banner flashes; 25s native WebSocket `Ping` keeps idle panes alive behind reverse proxies; 404 detection replaces infinite retry loops with a one-click **Restart Shell** button.

### 3. Multi-Agent Semantic State Machine & Attention Routing
- **4-State Indicators**: Automatic process + viewport classification for **`agy`**, **`Claude Code`**, **`Codex`**, and **`Gemini CLI`** — **Running** (pulse), **Waiting for Approval** (amber highlight + sidebar badge + toast), **Done** (green), and **Error** (red).
- **One-Key Attention Jump (`⌥⌘A`)**: Jump straight to the next agent pane waiting for your input.
- **Minimize vs. True Shutdown**: Clicking `×` on a pane header hides/minimizes it while keeping the agent running in the background; clicking `×` in the left sidebar terminates the backend process.

### 4. Native Git Worktrees, Visual Diff & Rich Artifacts
- **One-Click Git Worktrees**: Spin up parallel agents in isolated branches and directories without stomping on each other's files.
- **Live Branch & Diff Pill + Visual Diff Panel**: Every pane header shows its live Git branch and diff stats; click it to open an interactive side-by-side **Visual Git Diff** right next to your terminal.
- **Built-in `jlab` CLI**: Let agents push outputs straight into adjacent split panes (`jlab open report.html`, `jlab diff`, `jlab status waiting "Need review"`, `jlab notify`).

<div align="center">
<img src="docs/showcase/03-visual-git-diff.png" alt="OrbitTerm Split Terminal and Visual Git Diff" width="100%" />
<em>Split view: Claude Code waiting for permission on the left, live Visual Git Diff on the right.</em>
</div>

### 5. Distraction-Free UI, HTTP Image Paste & Mobile Cockpit
- **Minimal Terminal Launcher**: Strips away legacy notebook/console/contextual-help clutter in favor of 4 crisp terminal actions (**New Terminal**, **Git Worktree**, **Workspace Recipe**, **Terminal Spaces**), hides unused Table of Contents & Extension Manager sidebars, and disables Jupyter news popups.
- **SSH-Free Image Paste**: Press `Cmd+V` / `Ctrl+V` (macOS), drag & drop, or click the pane-bar image button to upload screenshots directly over HTTP — no `ssh -X` or `xclip` required.
- **Full Mobile Support**: Slide-over drawer sidebar, `visualViewport` soft-keyboard handling, and a 15-key bottom accessory bar (`Esc`, `Tab`, `Ctrl`, `^C`, arrows, `/`, `-`, `|`, `Img`, `A-`, `A+`, `Fit/Lock`).
- **Hardware Status Strip**: Live CPU, RAM, GPU VRAM, and active/waiting agent counts in the bottom status bar.

<div align="center">
<table>
  <tr>
    <td width="68%" align="center">
      <img src="docs/showcase/02-minimal-launcher.png" alt="Minimal Terminal Launcher" width="100%" />
      <br /><em>Minimal Terminal-Only Launcher</em>
    </td>
    <td width="32%" align="center">
      <img src="docs/showcase/04-mobile-workspace.png" alt="Mobile Terminal Cockpit" width="100%" />
      <br /><em>Mobile Viewport + 15-Key Accessory Bar</em>
    </td>
  </tr>
</table>
</div>

---

## Rust PTY Engine Benchmark

Measured end-to-end in headless Chromium (Playwright) against the same JupyterLab frontend:

| Metric | Stock `terminado` (JSON) | **OrbitTerm Rust PTY (Binary)** | Improvement |
| --- | --- | --- | --- |
| New terminal open latency | `311 ms` | **`150 ms`** | **2.07× faster** |
| 4.5 MB ANSI burst throughput | `313 ms` (`16.05 MB/s`) | **`216 ms` (`20.85 MB/s`)** | **1.45× faster** |
| WebSocket frames (4.5 MB burst) | `4,787` text frames | **`82` binary frames** | **58× fewer frames** |
| Wire bandwidth (4.5 MB burst) | `5.02 MB` | **`4.50 MB`** | **-10.4% overhead** |
| 120× DEC Mode 2026 TUI redraws | `262` fragmented frames | **`12` atomic frames** (`121 ms`) | **21.8× coalesced, zero tearing** |
| Max main-thread rAF delta | `9 ms` | **`9 ms`** | **Locked 60 FPS** |
| Scrollback ring buffer | `512 KB` | **`1 MiB` (UTF-8 safe)** | **2× capacity** |

---

## Quick Install

Pre-built wheel includes **macOS Apple Silicon (`darwin-arm64`)** and **Linux (`x86_64`)** native Rust PTY binaries out of the box.

### Fresh Installation (Recommended: `uv`)
```bash
uv venv ~/orbitterm-env --python 3.12 && source ~/orbitterm-env/bin/activate
uv pip install https://github.com/dongZheX/jupyterlab/releases/download/v4.7.0rc0-agentic.5/jupyterlab-4.7.0rc0-py3-none-any.whl
jupyter lab --ip=0.0.0.0 --port=8888 --no-browser
```

### Upgrade an Existing Environment
```bash
uv pip install --force-reinstall --no-deps https://github.com/dongZheX/jupyterlab/releases/download/v4.7.0rc0-agentic.5/jupyterlab-4.7.0rc0-py3-none-any.whl
```
*(Or replace `uv pip` with standard `pip`.)*

When starting `jupyter lab`, look for either log line confirming the persistent Rust PTY engine is active:
```text
Persistent Rust PTY daemon started (jupyterlab-pty-rs pid=... port=...)
Reattached to persistent Rust PTY daemon (pid=... port=..., N session(s))
```

---

## Essential Shortcuts & `jlab` CLI

| Shortcut | Action |
| --- | --- |
| `⌥⌘A` | Jump to next Agent waiting for attention |
| `⌘K` | Global Command Palette (files, terminals, spaces, actions) |
| `⌘D` / `⌘⇧D` | Split terminal pane right / down |
| `⌘⇧↵` | Zoom / unzoom active terminal pane |
| `⌥⌘N` | Flash pane numbers (`1–9`) to jump instantly |

```bash
# Run from inside any OrbitTerm pane:
jlab open report.html                         # Open artifact in an adjacent split pane
jlab diff                                     # Open interactive Visual Git Diff
jlab status waiting "Need approval on PR"     # Push explicit status to sidebar & badge
jlab notify "Training run finished"           # Trigger browser notification
```

---

## License, Attribution & Trademark Notice

- **OrbitTerm** is built on and forked from [**JupyterLab**](https://github.com/jupyterlab/jupyterlab) under the **BSD 3-Clause License** (see [LICENSE](LICENSE)).
- Original copyright: `Copyright (c) 2015-2026 Project Jupyter Contributors`.
- **Trademark Notice**: `Jupyter` and `JupyterLab` are registered trademarks of LF Charities / NumFOCUS (Project Jupyter). OrbitTerm is an independent community-maintained derivative created out of admiration for JupyterLab and is **not affiliated with, sponsored by, or endorsed by Project Jupyter**.
