<div align="center">

# OrbitTerm

**基于 JupyterLab 深度改写的 Rust 驱动多 Agent 终端工作台。**

[English](README.md) | [简体中文](README.zh-CN.md)

[![Release](https://img.shields.io/badge/release-v4.7.0rc0--agentic.5-6366f1?style=flat-square)](https://github.com/dongZheX/jupyterlab/releases/tag/v4.7.0rc0-agentic.5)
[![PTY 引擎](https://img.shields.io/badge/PTY-Rust%20二进制直通-f97316?style=flat-square)](#-rust-pty-引擎实测对比)
[![支持平台](https://img.shields.io/badge/平台-macOS%20ARM64%20%7C%20Linux%20x86__64-10b981?style=flat-square)](#-一键安装与升级)
[![开源协议](https://img.shields.io/badge/license-BSD--3--Clause-blue?style=flat-square)](LICENSE)

<br />

<img src="docs/showcase/01-hero-workspace.png" alt="OrbitTerm 多 Agent 分屏工作台" width="100%" />

</div>

---

## 为什么要做 OrbitTerm？

> **来自一位资深 JupyterLab 信徒的自救之路。**
>
> 我一直是 **JupyterLab** 的忠实用户——连远程开发机、浏览目录、看 Notebook / Markdown / 图表、单端口转发，我只习惯用 JupyterLab。
>
> 但当日常工作全面转向同时并行跑多个 AI 编程 Agent（`Claude Code`、`agy`、`Codex`、`Gemini CLI`）后，原生 JupyterLab 的诸多体验痛点被无限放大：
>
> - **终端卡顿、全屏 TUI 狂闪**：原生 `terminado` 走 Python 文本 JSON WebSocket，跑 `agy` / `Claude Code` 刷屏时掉帧闪烁，切屏/收起侧栏还会白闪。
> - **重启 Jupyter 全军覆没**：只要重启一次 `jupyter lab`，后台跑着的 Agent 和终端全被杀掉，侧栏分组也跟着丢。
> - **多 Agent 缺乏状态感知**：开 6 个终端全是同样的绿点，根本看不出谁在干活、谁卡在权限确认等你敲 `y`、谁已经做完。
> - **远程贴图极其痛苦**：在无 `ssh -X` / `xclip` 的远程服务器上，想给 Agent 贴一张报错截图寸步难行。
> - **界面噪声太多**：默认 Launcher 塞满用不到的卡片，侧栏残留目录/扩展管理，右下角还弹官方新闻通知。
>
> 与其放弃我最顺手的 JupyterLab，不如**直接在 JupyterLab 之上重造它的终端引擎与多 Agent 工作台**——保留 JupyterLab 最强大的文件与富媒体渲染能力，同时把终端性能、持久化、分组编排和交互细节做到原生桌面级水准。

---

## 核心特性

### 1. L2 Rust 原生 PTY 引擎（`jupyterlab-pty-rs`）
- **零拷贝二进制 WebSocket 快路径（`/lab/api/pty-ws/<name>`）**：跳过 `JSON.parse` 与 UTF-16 字符串分配，直接将二进制 `Uint8Array` 切片喂给 `xterm.write(Uint8Array)`。
- **DEC Mode 2026 同步帧合并**：自动将全屏 TUI（`agy`、`Claude Code`、`Codex`）的 `\x1b[?2026h`…`\x1b[?2026l` 刷新合并为原子帧，彻底消除半帧撕裂与闪烁；空闲打字保持 **0 ms** 直发延迟，大流量刷屏自动 8 ms 批处理。
- **1 MiB UTF-8 边界安全环形缓冲**：刷新浏览器、断网重连或换设备登录，完整保留终端历史且不出现多字节中文截断乱码。
- **双平台开箱即用 + 优雅降级**：wheel 包内直接内置 **macOS ARM64**（1.5 MB）与**零依赖静态链接 Linux x86_64**（1.8 MB musl ELF）二进制；其他平台自动平滑回退到增强版 `terminado`。

### 2. 重启 JupyterLab 不丢终端、不杀 Agent、不丢分组
- **独立持久化 Rust PTY 守护进程**：`jupyterlab-pty-rs` 以独立后台会话运行（状态保存在 `~/.jupyter/jupyterlab-pty-rs.json`，权限 `0600`）。`Ctrl+C` / 重启 / 升级 `jupyter lab` 时只分离（detach）不杀进程，后台的 `claude-code`、`agy`、`codex` 与开发服务全程无中断继续运行。
- **服务端全局分组（Spaces）持久化**：通过 `/lab/api/terminal-workspace` 持久化所有分组、配色、置顶与自定义名称，跨重启、跨多标签页（`/lab/workspaces/auto-*`）、跨端口与浏览器都不会再变回 `ungrouped`。
- **抗抖动重连与 25s 服务端保活**：重连横幅增加 1.5s 防抖避免瞬闪；服务端每 25s 发送原生 WebSocket `Ping` 保活非聚焦窗格（不触发 `SIGWINCH`）；检测到 404 死会话时立刻停止无限重试并提供一键 **Restart Shell** 原地恢复。

### 3. 多 Agent 语义状态机与注意力路由
- **4 态语义指示灯**：结合进程树识别与视口内容分析，原生兼容 **`agy`**、**`Claude Code`**、**`Codex`**、**`Gemini CLI`**，区分 **运行中（呼吸灯）** / **等待人工审批（橙色高亮 + 侧栏角标 + 提醒弹窗）** / **已完成（绿点）** / **报错（红点）**。
- **一键跳转待处理窗格（`⌥⌘A`）**：瞬间跳到下一个卡在权限确认或报错的 Agent 窗格。
- **主画布 `×` 最小化 / 左侧栏 `×` 真关闭**：在主界面点 `×` 仅隐藏窗格不杀后台 Agent，随时从侧栏点回；只有在左侧栏点 `×` 才会真正终止后端进程。

### 4. 原生 Git Worktree、可视化 Diff 与富媒体联动
- **一键创建 Git Worktree**：并行多 Agent 自动隔离分支与工作目录，互不覆盖文件。
- **窗格顶栏实时分支/Diff 胶囊 + 可视化 Diff 面板**：直接展示当前分支与 `+行 -行`，点击即在旁边分屏拉起彩色可视化 Diff 审阅代码。
- **内置 `jlab` 命令行工具**：让终端里的 Agent 主动把产物弹到右侧分屏给你验收（`jlab open report.html`、`jlab diff`、`jlab status`、`jlab notify`）。

<div align="center">
<img src="docs/showcase/03-visual-git-diff.png" alt="OrbitTerm 终端与可视化 Git Diff 分屏" width="100%" />
<em>左右分屏：左侧 Claude Code 等待权限确认，右侧实时渲染彩色可视化 Git Diff。</em>
</div>

### 5. 极简无干扰界面、免 SSH 贴图与移动端适配
- **极简纯 Terminal Launcher**：去除冗余的 Notebook/Console/帮助卡片、隐藏用不到的目录（TOC）与扩展管理侧栏、默认屏蔽 Jupyter 新闻弹窗，只保留 4 个核心终端入口（**New Terminal**、**Git Worktree**、**Workspace Recipe**、**Terminal Spaces**）。
- **免 `ssh -X` / `xclip` 直接传图**：支持 Mac `Cmd+V` / `Ctrl+V` 拦截剪贴板图片、拖拽图片、以及窗格顶栏按钮直接通过 HTTP 上传截图并将路径注入终端。
- **完整移动端体验**：抽屉式侧栏、软键盘视口自适应、底部 15 键终端快捷条（`Esc`、`Tab`、`Ctrl`、`^C`、方向键、`/`、`-`、`|`、`Img`、`A-`、`A+`、`Fit/Lock`）。
- **底部硬件与 Agent 状态条**：实时展示 CPU、RAM、GPU VRAM 及当前活跃/待审批 Agent 数量。

<div align="center">
<table>
  <tr>
    <td width="68%" align="center">
      <img src="docs/showcase/02-minimal-launcher.png" alt="极简纯 Terminal Launcher" width="100%" />
      <br /><em>极简纯 Terminal 启动页</em>
    </td>
    <td width="32%" align="center">
      <img src="docs/showcase/04-mobile-workspace.png" alt="移动端终端工作台" width="100%" />
      <br /><em>移动端自适应 + 15 键快捷栏</em>
    </td>
  </tr>
</table>
</div>

---

## Rust PTY 引擎实测对比

在真实 Chromium（Playwright）下与同一套前端进行的端到端 A/B 压测数据：

| 测试指标 | 原生 `terminado` (JSON 文本) | **OrbitTerm Rust PTY (二进制)** | 提升幅度 |
| --- | --- | --- | --- |
| 打开新终端耗时 | `311 ms` | **`150 ms`** | **2.07× 更快** |
| 4.5 MB ANSI 洪峰耗时 / 吞吐 | `313 ms` (`16.05 MB/s`) | **`216 ms` (`20.85 MB/s`)** | **1.45× 更快** |
| 4.5 MB 传输 WebSocket 帧数 | `4,787` 帧 | **`82` 帧** | **58× 更少帧（零 JSON 解析）** |
| 4.5 MB 网络传输流量 | `5.02 MB` | **`4.50 MB`** | **-10.4% 流量开销** |
| 120 帧 DEC Mode 2026 全屏刷屏 | `262` 碎片帧 | **`12` 原子帧** (`121 ms`) | **21.8× 帧合并，零撕裂** |
| 主线程最大帧间隔 (`maxRafMs`) | `9 ms` | **`9 ms`** | **稳跑 60 FPS** |
| 服务端历史环形缓冲 | `512 KB` | **`1 MiB` (UTF-8 安全)** | **容量翻倍** |

---

## 一键安装与升级

预编译 `.whl` 已同时内置 **macOS Apple Silicon (`darwin-arm64`)** 与 **Linux (`x86_64`)** 原生 Rust PTY 二进制，无需本地装 Rust 环境。

### 全新机器安装（推荐 `uv`）
```bash
uv venv ~/orbitterm-env --python 3.12 && source ~/orbitterm-env/bin/activate
uv pip install https://github.com/dongZheX/jupyterlab/releases/download/v4.7.0rc0-agentic.5/jupyterlab-4.7.0rc0-py3-none-any.whl
jupyter lab --ip=0.0.0.0 --port=8888 --no-browser
```

### 已有环境一键升级
```bash
uv pip install --force-reinstall --no-deps https://github.com/dongZheX/jupyterlab/releases/download/v4.7.0rc0-agentic.5/jupyterlab-4.7.0rc0-py3-none-any.whl
```
*（如果没有 `uv`，将上述命令中的 `uv pip` 替换为 `pip` 即可。）*

启动日志出现以下任一行，即表示持久化 Rust PTY 引擎已生效：
```text
Persistent Rust PTY daemon started (jupyterlab-pty-rs pid=... port=...)
Reattached to persistent Rust PTY daemon (pid=... port=..., N session(s))
```

---

## 常用快捷键与 `jlab` 命令

| 快捷键 | 功能 |
| --- | --- |
| `⌥⌘A` | 一键跳转到下一个等待人工审批/报错的 Agent 窗格 |
| `⌘K` | 全局命令面板（搜文件、终端、Space 分组、命令） |
| `⌘D` / `⌘⇧D` | 向右 / 向下分屏新建终端 |
| `⌘⇧↵` | 最大化 / 还原当前终端窗格 |
| `⌥⌘N` | 闪现窗格编号（按 `1–9` 瞬间跳转） |

```bash
# 在任意 OrbitTerm 终端内直接调用：
jlab open report.html                         # 在右侧分屏直接渲染预览产物
jlab diff                                     # 在右侧分屏打开可视化 Git Diff
jlab status waiting "等待确认合并 PR"          # 主动回写任务状态与摘要到侧栏
jlab notify "训练任务已完成"                   # 推送浏览器通知提醒
```

---

## 开源协议、来源致谢与商标声明

- **OrbitTerm** 基于 [**JupyterLab**](https://github.com/jupyterlab/jupyterlab) 二次开发与改写，遵循 **BSD 3-Clause** 开源协议（详见 [LICENSE](LICENSE)）。
- 原项目版权声明：`Copyright (c) 2015-2026 Project Jupyter Contributors`。
- **商标声明**：`Jupyter` 与 `JupyterLab` 为 Project Jupyter / NumFOCUS 的注册商标。OrbitTerm 出于作者对 JupyterLab 的热爱而独立维护，**与 Project Jupyter 官方无隶属、赞助或背书关系**。
