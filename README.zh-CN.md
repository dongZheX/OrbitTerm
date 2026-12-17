<div align="center">

# OrbitTerm

### 给 JupyterLab 换上 Rust 心脏、Rex Studio 双主题与跨机器 Agent 路由器。

**还是你熟悉的 `jupyter lab` 命令 · 帧数砍掉 98% · 一行命令配齐 6 大 Agent Harness · 内置 OrbitSwitch 交换机一键发现并操控全网 Ready Agent。**

[English](README.md) · [简体中文](README.zh-CN.md) · [**交互式展示网站 & 一键安装生成器 →**](https://dongzhex.github.io/OrbitTerm/)

[![Showcase](https://img.shields.io/badge/展示网站-交互式一键安装向导-10b981?style=for-the-badge)](https://dongzhex.github.io/OrbitTerm/)
[![Release](https://img.shields.io/badge/release-v0.7.0--orbitterm-6366f1?style=for-the-badge)](https://github.com/dongZheX/OrbitTerm/releases/tag/v0.7.0-orbitterm)
[![Rust PTY](https://img.shields.io/badge/PTY_引擎-Rust_二进制直通-f97316?style=for-the-badge)](#-硬核实测rust-pty-vs-原生-terminado)
[![OrbitSwitch](https://img.shields.io/badge/Agent_路由器-orbitterm--router%2F1.0-38bdf8?style=for-the-badge)](#-orbitswitch-统一-agent-交换机与路由器)
[![License](https://img.shields.io/badge/BSD--3--Clause-基于_JupyterLab_改写-3b82f6?style=for-the-badge)](LICENSE)

<br />

<img src="docs/showcase/01-hero-workspace.png" alt="OrbitTerm 多 Agent 分屏驾驶舱" width="100%" />

<sub><em>左窗格：<code>claude-code</code> 等待审批（橙色高亮 + <code>⌥⌘A</code> 一键直达）；右窗格：<code>agy</code> 通过二进制 Rust PTY 丝滑刷屏；底部：实时 CPU/RAM/GPU 与 Agent 计数。</em></sub>

</div>

---

## 30 秒一键安装（命令行还是 `jupyter lab`！）

单个 `.whl` 已内置 **macOS Apple Silicon (`darwin-arm64`)** 与 **零依赖静态链接 Linux (`x86_64`)** 的 Rust PTY 二进制，**无需安装 Rust 工具链**。

### 1. 主控机一键安装 + 自动配齐 6 大 Agent Harness（MCP + Skill）
```bash
curl -fsSL https://raw.githubusercontent.com/dongZheX/OrbitTerm/main/install.sh | bash
```
这条命令会自动用 `uv`（或 `venv`）创建隔离环境 `~/.orbitterm/venv`，在 `~/.local/bin` 安装 `orbitterm` 与 `jlab`，并自动执行 `jlab setup`，把 **13 个原生 MCP 工具** 和 **内置 `orbitterm` Skill** 原子写入本机已安装的所有 AI 编程工具（自动生成 `.orbitterm.bak` 备份，随时可 `jlab setup --uninstall` 干净卸载）：

| Agent Harness | 自动写入的配置文件 | 内置 Skill |
| --- | --- | --- |
| **Claude Code** | `~/.claude.json` (`mcpServers.orbitterm`) | `~/.claude/skills/orbitterm/SKILL.md` |
| **OpenAI Codex** | `~/.codex/config.toml` (`[mcp_servers.orbitterm]`) | `~/.codex/skills/orbitterm/SKILL.md` |
| **Antigravity (`agy`)** | `~/.gemini/config/mcp_config.json` | `~/.agents/skills/orbitterm/SKILL.md` |
| **Cursor** | `~/.cursor/mcp.json` | `~/.agents/skills/orbitterm/SKILL.md` |
| **Gemini CLI** | `~/.gemini/settings.json` | `~/.agents/skills/orbitterm/SKILL.md` |
| **OpenCode** | `~/.config/opencode/opencode.json` | `~/.config/opencode/skills/orbitterm/SKILL.md` |

启动 OrbitTerm Hub（也可以直接跑熟悉的 `jupyter lab`）：
```bash
orbitterm --port 8888
```

### 2. 远端 GPU / 内网服务器零安装入群（免 SSH · 免装 Jupyter · 免启 Agent）
> **新机器上需要安装 JupyterLab 或单独启动 AI Agent 吗？**
> **完全不需要！** 只要目标机器有 Python 3，执行下面一条命令即后台常驻（`--daemon`）反向连接你的 Hub，穿透 NAT/防火墙，**不需要 SSH 也不需要开放入站端口**。

在 OrbitTerm 界面点击侧栏 **`Cluster`** 按钮可直接一键复制带真实 Token 的命令，或直接运行：
```bash
curl -fsSL -H 'Authorization: token <HUB_TOKEN>' \
  'http://<HUB_IP>:8888/lab/api/nodes/join-script' \
  | bash -s -- --daemon --hub 'http://<HUB_IP>:8888' --token '<HUB_TOKEN>' --id "$(hostname -s)"
```

### 3. 如果机器能 SSH：主控机一键推送部署（连粘贴都省了）
```bash
jlab deploy user@gpu-server --id gpu01                 # 3 秒静默推送轻量 Worker 守护进程
jlab deploy user@gpu-server --id gpu01 --install-full  # 可选：在远端完整安装 OrbitTerm + Harness
```

### 手动安装 `.whl`（备选）
```bash
uv pip install https://github.com/dongZheX/OrbitTerm/releases/download/v0.7.0-orbitterm/jupyterlab-4.7.0rc0-py3-none-any.whl
jupyter lab --ip=0.0.0.0 --port=8888 --no-browser
```

---

## OrbitSwitch：统一 Agent 交换机与路由器

当你在多台机器上跑了一堆终端与 Agent，主控 Agent 不应该自己记每台机器的地址、谁在忙、谁空闲。OrbitTerm Hub 内置了 **OrbitSwitch（`orbitterm-router/1.0`）** 交换路由层，统一通过 HTTP `/lab/api/router/*`、原生 MCP 工具和 `jlab router` CLI 暴露：

- **一键发现全网所有 `ready` Agent**：自动聚合本机终端（`agent://local/1`）、反向 WS / HTTP 集群算力节点（`agent://gpu01/1`）、联邦 **Peer OrbitTerm Hub**（`agent://peer:us/2`）以及单终端 **STAP 分享链接**（`agent://stap/partner`），实时标注 `readiness`（`ready` / `busy` / `waiting` / `leased` / `readonly` / `error`）、`agentKind`、能力标签 `tags`、GPU 显存与工作目录。
- **支持显式地址或动态能力路由**：按 `selector: { ready: true, kind: "codex", tags: ["gpu", "pytorch"] }` 自动挑选空闲节点执行，无需硬编码终端编号。
- **只读上下文 + 兄弟 Shell 防打扰铁律**：`inspect` 零 PTY 写入读取远端 Agent 的 CWD、Git Diff 与对话记录；`exec_sibling` 在目标 Agent 的同机同目录拉起干净兄弟 Shell 跑训练/测试，绝不干扰对方 TUI；Foreground Guard 自动拦截误写入。
- **多编排器 TTL 租约锁**：`claim` / `release`（支持 `autoClaim: true`）避免多个主控 Agent 撞车抢占同一个 Ready Agent（冲突自动返回 `409 Conflict`）。

```bash
jlab router ls --ready --tag gpu                                    # 发现所有空闲 GPU Agent
jlab router inspect @gpu/trainer --json                             # 只读查看远端 Agent 上下文（零写入）
jlab router sibling @gpu/trainer "torchrun --nproc_per_node=8 train.py"  # 同机同目录开干净兄弟 Shell
jlab router ask auto --select-tag gpu,pytorch --wait-idle 2.5 "跑一遍评测"  # 动态路由 + 等回复
jlab router claim agent://gpu01/1 --owner orch-main --ttl 180       # 申请独占租约防冲突
jlab router peer add partner https://hub/lab/share/t/<token> --tags review  # 接入外部 STAP 分享链接
```

<img src="docs/showcase/09-agent-router.png" alt="OrbitSwitch Agent 路由器总控台" width="100%" />

---

## 一眼看懂：原生 JupyterLab vs OrbitTerm

| 日常痛点 | 原生 JupyterLab | **OrbitTerm v0.7.0** |
| --- | --- | --- |
| **启动命令** | `jupyter lab` | **还是 `jupyter lab`** — 零成本无缝覆盖替换 |
| **底层 PTY 引擎** | Python `terminado` + JSON 文本 WS | **独立 Rust PTY 守护进程** + 零拷贝二进制 `Uint8Array` WS |
| **全屏 TUI (`agy` / Claude)** | 掉帧、半帧撕裂、切屏白闪 | **DEC Mode 2026 原子合并** · 稳跑 **60 FPS** · 空闲按键 **0 ms** |
| **重启 `jupyter lab`** | 终端和 `claude-code` 全部被杀 | **零丢失持久化** + **Session Restore** 一键恢复目录与 Agent 续跑 |
| **整页界面风格** | 单一陈旧主题 | 顶栏一键切换 **Orbit Classic** / **Rex Studio** 双主题（深浅色全联动） |
| **6 个 Agent 并行** | 6 个一模一样的绿点 | **OSC 7501 活动流**（Waiting / Working / Done / Idle）+ **`⌥⌘A` 一键直达** |
| **跨机器多 Agent 协作** | 仅限单机 | **免 SSH 反向 WS 集群** + **OrbitSwitch 路由器** + **13 个原生 MCP 工具** |
| **远端 Web 服务与传文件** | `ssh -L` / `scp` / 贴图报错 `xclip` | **远端端口右分屏直接预览** + **`Cmd+V` / 拖拽跨机上传文件** |
| **多 Agent 审阅代码** | 终端里硬啃 `git diff` | **一键 Git Worktree 隔离** + **左右分屏彩色可视化 Diff** |
| **手机 / iPad 应急审批** | 几乎没法点 | **抽屉侧栏 + 底部 15 键快捷栏**，掏出手机就能敲 `y` |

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

### Rex Studio 整页双主题（深色 / 白天）+ OSC 7501 Activity Mode
顶栏一键在 **Orbit Classic** 与高克制 **Rex Studio** 整页皮肤间切换，深色 / 白天模式全页面实时联动，Activity Mode 自动按 **Waiting on you / Working / Done / Idle** 归类并显示进度条与程序图标胶囊。

<div align="center">
<table>
  <tr>
    <td width="50%" align="center">
      <img src="docs/showcase/05-rex-activity-dark.png" alt="Rex Studio 深色活动流" width="100%" />
      <br /><sub><em>Rex Studio 深色模式 · OSC 7501 活动流</em></sub>
    </td>
    <td width="50%" align="center">
      <img src="docs/showcase/06-rex-activity-light.png" alt="Rex Studio 白天模式" width="100%" />
      <br /><sub><em>Rex Studio 白天模式 · 高对比宝石色调胶囊</em></sub>
    </td>
  </tr>
</table>
</div>

### ⌘K 跨机器会话快切 & 免 SSH 远端端口内嵌预览
按下 `⌘K` 模糊搜索并 `⌘1–9` 瞬切多机终端；远端 GPU 机器上的 TensorBoard / Vite / FastAPI 经反向 WS 隧道直接在右侧分屏预览，彻底告别 `ssh -L`。

<div align="center">
<table>
  <tr>
    <td width="46%" align="center">
      <img src="docs/showcase/07-session-picker.png" alt="⌘K 跨机切换器" width="100%" />
      <br /><sub><em>⌘K 跨机器 Session Picker</em></sub>
    </td>
    <td width="54%" align="center">
      <img src="docs/showcase/08-port-preview.png" alt="远端端口内嵌预览" width="100%" />
      <br /><sub><em>反向 WS 隧道 · 远端 Web 服务分屏实时预览</em></sub>
    </td>
  </tr>
</table>
</div>

### 终端 + 实时可视化 Git Diff 混合分屏 & 移动端救火模式
<div align="center">
<table>
  <tr>
    <td width="68%" align="center">
      <img src="docs/showcase/03-visual-git-diff.png" alt="可视化 Git Diff 分屏" width="100%" />
      <br /><sub><em>Git Worktree 隔离 + 左右分屏彩色 Git Diff</em></sub>
    </td>
    <td width="32%" align="center">
      <img src="docs/showcase/04-mobile-workspace.png" alt="移动端终端工作台" width="100%" />
      <br /><sub><em>手机端自适应 + 15 键快捷栏</em></sub>
    </td>
  </tr>
</table>
</div>

---

## 高手快捷键 & `jlab` 联动命令

| 快捷键 | 动作 |
| --- | --- |
| **`⌥⌘A`** | 一键跳到下一个等审批 / 报错的 Agent 窗格 |
| **`⌘K`** | 跨机器 Session Picker（`⌘1–9` 瞬切） / 全局命令面板 |
| **`⌘D` / `⌘⇧D`** | 向右 / 向下分屏新建终端 |
| **`⌘⇧↵`** | 最大化 / 还原当前窗格 |
| **`⌥⌘N`** | 闪现窗格编号（按 `1–9` 瞬间切换） |

**内置 `jlab` 命令行工具：**
```bash
jlab setup                                     # 一键为 6 大 Agent Harness 配置 MCP + Skill
jlab deploy user@gpu01 --id gpu01              # 免手工 SSH 推送轻量 Worker 守护进程
jlab router ls --ready                         # 通过 OrbitSwitch 发现全网所有 Ready Agent
jlab router ask auto --select-tag gpu "跑评测"  # 按标签动态路由给空闲 GPU Agent
jlab router sibling @gpu/agent "pytest"        # 同机同目录拉起干净兄弟 Shell 跑命令
jlab run --node gpu01 --label train --split below -- "python train.py"
jlab wait train                                # 阻塞等待带标签分屏任务结束并返回真实退出码
jlab upload --term n__gpu01__1 ./data.csv --paste  # 上传本地文件到远端终端机器
jlab restore --run-resume                      # 重启后一键恢复工作目录与受信任 Agent 续跑
jlab open report.html / jlab diff              # 在旁边分屏预览报告或可视化 Git Diff
jlab share --term 1                            # 生成单终端隔离 STAP 分享链接（RW 或 --ro）
```

---

## 基于 JupyterLab 改写 · 协议与商标声明

- **OrbitTerm** 基于 [**JupyterLab**](https://github.com/jupyterlab/jupyterlab) 深度二次开发，遵循 **BSD 3-Clause** 开源协议（详见 [LICENSE](LICENSE)）。
- 原项目版权声明：`Copyright (c) 2015-2026 Project Jupyter Contributors`。
- **商标声明**：`Jupyter` 与 `JupyterLab` 为 Project Jupyter / NumFOCUS 的注册商标。OrbitTerm 保留 `jupyter lab` 命令以贴合老用户习惯，但属于社区独立衍生版本，**与 Project Jupyter 官方无隶属、赞助或背书关系**。
