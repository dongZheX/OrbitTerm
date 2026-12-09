<div align="center">

# OrbitTerm

### 作为死忠 JupyterLab 信徒，我懒得换工具——于是给它换了颗 Rust 心脏，把它改造成了多 Agent 驾驶舱。

**还是你熟悉的 `jupyter lab` 命令 · 零切换成本 · 帧数砍掉 98% · 重启 Jupyter 连 `claude-code` 都不掉。**

[English](README.md) · [简体中文](README.zh-CN.md)

[![Release](https://img.shields.io/badge/release-v0.6.0--orbitterm-6366f1?style=for-the-badge)](https://github.com/dongZheX/OrbitTerm/releases/tag/v0.6.0-orbitterm)
[![Rust PTY](https://img.shields.io/badge/PTY_引擎-Rust_二进制直通-f97316?style=for-the-badge)](#-硬核实测rust-pty-vs-原生-terminado)
[![Platforms](https://img.shields.io/badge/macOS_ARM64_%7C_Linux_x86__64-开箱内置-10b981?style=for-the-badge)](#-30-秒上手命令行还是-jupyter-lab)
[![License](https://img.shields.io/badge/BSD--3--Clause-基于_JupyterLab_改写-3b82f6?style=for-the-badge)](LICENSE)

<br />

<img src="docs/showcase/01-hero-workspace.png" alt="OrbitTerm 多 Agent 分屏驾驶舱" width="100%" />

<sub><em>左窗格：<code>claude-code</code> 等待审批（橙色高亮 + <code>⌥⌘A</code> 一键直达）；右窗格：<code>agy</code> 通过二进制 Rust PTY 丝滑刷屏；底部：实时 CPU/RAM/GPU 与 Agent 计数。</em></sub>

</div>

---

## 自白：为什么会有 OrbitTerm？

> **我是一个死忠 JupyterLab 信徒。**
>
> 连远程 GPU 服务器、单端口穿透、顺手的文件树、Markdown / HTML / Notebook 富媒体预览——试过一圈工具，**我只习惯待在 JupyterLab 里干活。**
>
> 直到我的日常彻底变成「同时开 6 个 AI 编程 Agent（`Claude Code`、`agy`、`Codex`、`Gemini CLI`）并行写代码」，原生 JupyterLab 的痛点瞬间让人崩溃：
> - **终端又卡又闪**：原生 `terminado` 走 Python + JSON 文本 WebSocket，跑 `agy` / `Claude Code` 刷屏像蹦迪，Mac 切个屏还会白闪一下。
> - **重启 Jupyter = 团灭**：按一次 `Ctrl+C` 重启 `jupyter lab`，后台干活的 Agent 全部阵亡，辛辛苦苦分好的组瞬间清零。
> - **满屏绿点分不清谁卡住了**：6 个终端全是同款小绿点，鬼知道谁在干活、谁卡在权限确认等你敲 `y`、谁已经做完。
> - **远程贴图折磨人**：服务器上没装 `xclip`、没开 `ssh -X`，想把一张报错截图贴给 Agent 直接报错。
> - **界面杂音太多**：启动页堆满用不到的卡片、侧栏挂着目录和插件商店、右下角还天天弹官方新闻。
>
> 既然离不开 JupyterLab，那就**保留 `jupyter lab` 的全部肌肉记忆，直接把它的终端引擎、持久化层和多 Agent 交互用 Rust 重造一遍！**

---

## 一眼看懂：原生 JupyterLab vs OrbitTerm

| 日常痛点 | 原生 JupyterLab | **OrbitTerm** |
| --- | --- | --- |
| **启动命令** | `jupyter lab` | **还是 `jupyter lab`** — 零成本无缝覆盖替换 |
| **底层 PTY 引擎** | Python `terminado` + JSON 文本 WS | **独立 Rust PTY 守护进程** + 零拷贝二进制 `Uint8Array` WS |
| **全屏 TUI (`agy` / Claude)** | 掉帧、半帧撕裂、切屏白闪 | **DEC Mode 2026 原子合并** · 稳跑 **60 FPS** · 空闲按键 **0 ms** |
| **重启 `jupyter lab`** | 终端和 `claude-code` 全部被杀 💀 | **零丢失持久化** — 重启/升级服务，后台 Agent 与 1 MiB 历史全程存活 |
| **多终端分组管理** | 一排平铺标签页 | **Arc 风格 Spaces 分组** — 服务端全局持久，跨标签/端口/重启不丢 |
| **6 个 Agent 并行** | 6 个一模一样的绿点 | **4 态语义雷达**（运行 / 等审批 / 已完成 / 报错）+ **`⌥⌘A` 一键跳转** |
| **点窗格右上角 `×`** | 直接杀掉后端进程 | **主画布 `×` 最小化**（Agent 继续跑）；**左侧栏 `×` 才真关闭** |
| **远程终端贴截图** | 报错 `ssh -X` / `xclip` | **`Cmd+V` / `Ctrl+V` / 拖拽 / 顶栏按钮** HTTP 直传服务器 |
| **多 Agent 审阅代码** | 终端里硬啃 `git diff` | **一键 Git Worktree 隔离** + **左右分屏彩色可视化 Diff** |
| **手机 / iPad 应急审批** | 几乎没法点 | **抽屉侧栏 + 底部 15 键快捷栏**，掏出手机就能敲 `y` |

---

## 架构一览：为什么快到离谱、重启还不掉？

```text
浏览器前端 (xterm.js)                         JupyterLab 服务端 (单端口 :8888)                  独立 Rust 守护进程 (重启不死!)
┌───────────────────────────┐               ┌────────────────────────────────────┐             ┌────────────────────────────────────────────┐
│ Uint8Array 零拷贝快路径    │ ◀── 二进制 ──▶│ Tornado 零拷贝二进制 WS 代理        │ ◀── 本地 ──▶│ jupyterlab-pty-rs (内置 macOS + Linux)     │
│ 零 JSON.parse             │  /lab/api/    │ 25s 原生 WS Ping 全局保活          │  Loopback   │ • DEC Mode 2026 全屏同步原子合并           │
│ 零 UTF-16 字符串分配       │  pty-ws/<id>  │ Ctrl+C 优雅退出只分离不杀会话       │  X-PTY-Tok  │ • 空闲按键 0 ms 直发 / 洪峰 8 ms 批处理    │
│ 256 KiB/帧主线程防卡死     │               │ /lab/api/terminal-workspace 全局组 │             │ • 1 MiB UTF-8 边界安全环形缓冲             │
└───────────────────────────┘               └────────────────────────────────────┘             └────────────────────┬───────────────────────┘
                                                                                                                    ▼
                                                                                                claude-code · agy · codex · zsh (持续存活)
```

---

## 硬核实测：Rust PTY vs 原生 `terminado`

同一套前端、真实 Chromium（Playwright）下的端到端 A/B 压测结果：

| 压测指标 | 原生 `terminado` (JSON) | **OrbitTerm Rust PTY (二进制)** | 提升 |
| --- | --- | --- | --- |
| **打开新终端耗时** | `311 ms` | **`150 ms`** | **2.07× 更快** |
| **4.5 MB ANSI 刷屏洪峰** | `313 ms` (`16.05 MB/s`) | **`216 ms` (`20.85 MB/s`)** | **1.45× 更快** |
| **4.5 MB 传输 WS 帧数** | `4,787` 帧 (文本) | **`82` 帧 (二进制)** | **58× 更少帧（砍掉 98%）** |
| **4.5 MB 传输流量** | `5.02 MB` | **`4.50 MB`** | **-10.4% 带宽开销** |
| **120 帧 DEC Mode 2026 TUI** | `262` 碎片帧 | **`12` 原子帧** (`121 ms`) | **21.8× 合并，零撕裂** |
| **主线程最大帧间隔** | `9 ms` | **`9 ms`** | **锁死 60 FPS** |
| **断线/刷新历史缓冲** | `512 KB` | **`1 MiB` (UTF-8 安全)** | **容量翻倍** |

---

## 界面实拍

### 终端 + 实时可视化 Git Diff 混合分屏
用 **Git Worktree** 让多个 Agent 各自隔离干活不互踩，窗格顶栏实时显示分支和 `+行 -行`，点一下直接在旁边拉起彩色 Diff 面板审阅代码。

<img src="docs/showcase/03-visual-git-diff.png" alt="OrbitTerm 终端与可视化 Git Diff 分屏" width="100%" />

### 极简纯 Terminal 启动页 & 移动端救火模式
清掉一切与终端无关的干扰项，只留 4 个高频终端入口；出门在外掏出手机也能用底部 15 键快捷栏审批 Agent、发 `^C`、传截图。

<div align="center">
<table>
  <tr>
    <td width="68%" align="center">
      <img src="docs/showcase/02-minimal-launcher.png" alt="极简纯 Terminal Launcher" width="100%" />
      <br /><sub><em>极简纯 Terminal 启动页</em></sub>
    </td>
    <td width="32%" align="center">
      <img src="docs/showcase/04-mobile-workspace.png" alt="移动端终端工作台" width="100%" />
      <br /><sub><em>手机端自适应 + 15 键快捷栏</em></sub>
    </td>
  </tr>
</table>
</div>

---

## 30 秒上手（命令行还是 `jupyter lab`！）

单个 `.whl` 已直接内置 **macOS Apple Silicon (`darwin-arm64`)** 与 **零依赖静态链接 Linux (`x86_64`)** 的 Rust PTY 二进制，**目标机器不需要安装 Rust**。

### 新机器一键安装（推荐 `uv`）
```bash
uv venv ~/orbitterm-env --python 3.12 && source ~/orbitterm-env/bin/activate
uv pip install https://github.com/dongZheX/OrbitTerm/releases/download/v0.6.0-orbitterm/jupyterlab-4.7.0rc0-py3-none-any.whl
jupyter lab --ip=0.0.0.0 --port=8888 --no-browser
```

### 已有 JupyterLab 环境无缝覆盖升级
```bash
uv pip install --force-reinstall --no-deps https://github.com/dongZheX/OrbitTerm/releases/download/v0.6.0-orbitterm/jupyterlab-4.7.0rc0-py3-none-any.whl
jupyter lab
```
*（如果没有 `uv`，把 `uv pip` 换成 `pip` 即可。）*

启动日志看到下面任一行，即代表持久化 Rust PTY 引擎已接管：
```text
Persistent Rust PTY daemon started (jupyterlab-pty-rs pid=... port=...)
Reattached to persistent Rust PTY daemon (pid=... port=..., N session(s))
```

---

## 高手快捷键 & `jlab` 联动命令

| 快捷键 | 动作 |
| --- | --- |
| **`⌥⌘A`** | 一键跳到下一个等审批 / 报错的 Agent 窗格 |
| **`⌘K`** | 全局命令面板（搜文件、终端、Space 分组、命令） |
| **`⌘D` / `⌘⇧D`** | 向右 / 向下分屏新建终端 |
| **`⌘⇧↵`** | 最大化 / 还原当前窗格 |
| **`⌥⌘N`** | 闪现窗格编号（按 `1–9` 瞬间切换） |

**内置 `jlab` 命令行工具**（在任意终端内直接调用，把产物弹到旁边分屏）：
```bash
jlab open report.html                         # 在旁边分屏渲染 HTML / Markdown / Notebook / 图表
jlab diff                                     # 在旁边分屏打开可视化 Git Diff
jlab status waiting "等待确认上线脚本"         # 主动回写任务状态与摘要到侧栏
jlab notify "训练任务已完成"                   # 发送浏览器弹窗提醒
jlab agent --hub http://<Hub>:8888 --token <tok> --id gpu02  # NAT/防火墙机器反向 WS 隧道接入
jlab nodes                                    # 查看所有已接入机器（WS / WS-TUNNEL / HTTP）及 GPU 状态
jlab run --node gpu02 "nvidia-smi"            # 经 WebSocket 实时流式在远端执行命令（免 SSH）
jlab send --node gpu02 --term 1 "ls -la"      # 向远端实时终端窗格发送指令（浏览器同步可见）
jlab read --node gpu02 --term 1 --lines 40    # 读取远端终端最新 40 行输出
jlab share --term 1                           # 生成单终端隔离分享链接（可交互或 --ro 只读）
jlab guest status <SHARE_URL>                 # 外部 Agent 仅凭分享链接读取里面 Agent 在干嘛
jlab guest send <SHARE_URL> --wait-idle 2.5 "跑测试"  # 外部 Agent 通过 STAP v1 协议操控里面的 Agent
```

---

## 基于 JupyterLab 改写 · 协议与商标声明

- **OrbitTerm** 基于 [**JupyterLab**](https://github.com/jupyterlab/jupyterlab) 深度二次开发，遵循 **BSD 3-Clause** 开源协议（详见 [LICENSE](LICENSE)）。
- 原项目版权声明：`Copyright (c) 2015-2026 Project Jupyter Contributors`。
- **商标声明**：`Jupyter` 与 `JupyterLab` 为 Project Jupyter / NumFOCUS 的注册商标。OrbitTerm 保留 `jupyter lab` 命令以贴合老用户习惯，但属于社区独立衍生版本，**与 Project Jupyter 官方无隶属、赞助或背书关系**。
