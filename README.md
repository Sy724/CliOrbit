<div align="center">

<img src="src-tauri/icons/128x128@2x.png" alt="CliOrbit Logo" width="88" height="88" />

# CliOrbit

**面向 macOS 与 Windows（64 位）的轻量级多 Agent 协同工作台**  
*A native desktop hub (macOS Liquid Glass & Windows 10/11 x64) featuring deterministic Multi-Agent Workflows, Git Worktree isolation, unified AI CLI sessions, Token & API cost analytics, and an integrated Workspace Drawer (Files · Git · PTY Terminal).*

[![Version](https://img.shields.io/badge/version-0.2.1-6366f1?style=flat-square)](https://github.com/Sy724/CliOrbit)
[![macOS](https://img.shields.io/badge/macOS-Apple%20Silicon%20%2F%20Intel-000000?style=flat-square&logo=apple&logoColor=white)](https://github.com/Sy724/CliOrbit)
[![Windows](https://img.shields.io/badge/Windows-x64%20(Win10%2F11)-0078D6?style=flat-square&logo=windows&logoColor=white)](https://github.com/Sy724/CliOrbit)
[![Tauri](https://img.shields.io/badge/Tauri-v2-24C8D8?style=flat-square&logo=tauri&logoColor=white)](https://tauri.app/)
[![Rust](https://img.shields.io/badge/Rust-2021-DEA584?style=flat-square&logo=rust&logoColor=black)](https://www.rust-lang.org/)
[![React](https://img.shields.io/badge/React-19-61DAFB?style=flat-square&logo=react&logoColor=black)](https://react.dev/)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.8-3178C6?style=flat-square&logo=typescript&logoColor=white)](https://www.typescriptlang.org/)

[多 Agent 工作流](#-多-agent-协同工作流) · [界面预览](#-界面预览) · [核心特性](#-核心特性) · [支持工具](#-支持的-ai-cli) · [安装构建](#-本地构建与安装) · [使用教程](#-使用教程) · [架构设计](#-架构设计) · [隐私说明](#-本地优先与隐私)

<br />

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/workflow-pipeline.png" />
  <source media="(prefers-color-scheme: light)" srcset="docs/screenshots/overview-light.png" />
  <img src="docs/screenshots/workflow-pipeline.png" alt="CliOrbit 多 Agent 协同工作流主界面" width="100%" />
</picture>

</div>

---

## 为什么做 CliOrbit？

当你日常同时使用 **Claude Code**、**Codex CLI**、**Antigravity (`agy`)** 等多个终端 AI 编程工具时，很快会遇到这些痛点：

- **多模型协同靠人工搬运**：想让 Codex 出方案、Claude 审查、Agy 实现、再跑测试与最终验收，传统方式只能在不同终端窗口之间反复复制粘贴上下文和 Diff，缺少客观门禁与自动打回机制。
- **重型编排成本高、不可控**：养一个常驻 LLM 当协调者（Coordinator）既烧上下文又容易偏航，一旦误放行或卡住很难精准中断与回退。
- **会话分散与黑盒等待**：不同 CLI 的历史对话各自存放在 `~/.claude`、`~/.codex`、`~/.gemini/antigravity` 等目录里，难以统一检索、跨端续聊或按轮次追踪改动。
- **Token 与成本不透明**：缺少跨工具、按小时/按天/模型/项目维度的统一 Token、缓存命中率与等效 API 费用统计。

**CliOrbit** 用 **Rust + Tauri v2** 原生构建，100% 本地运行。它以**轻量级确定性状态机**为核心打造了多 Agent 协同工作流引擎，同时将历史会话管理、实时对话流、统一代码/Git/PTY 终端抽屉与 Token 账单整合在一个流畅的 macOS / Windows 桌面工作台中。

---

## 🔄 多 Agent 协同工作流

CliOrbit 的工作流模式采用 **Hub-and-Spoke 中心化确定性编排**——**不额外养一个昂贵的 Coordinator 大模型**，所有跨阶段交接、真实 Diff 校验、结构化结论解析、自动打回与预算熔断都由 Rust 状态机精准控制：

```mermaid
flowchart LR
    P["1. 方案设计<br/>(Codex · Plan)"]
    R["2. 方案审查<br/>(Claude · Reviewer)"]
    I["3. 代码实现<br/>(Agy · Auto)"]
    T["4. 测试门禁<br/>(Shell Command)"]
    V["5. 最终验收<br/>(Codex · Git Diff)"]
    D["交付与合并<br/>(Worktree / AI Commit)"]

    P --> R
    R -- "PASS (暂停人工确认)" --> I
    R -- "REJECT (带问题自动打回)" --> P
    I --> T
    T -- "exit ≠ 0 (附尾部报错)" --> I
    T -- "exit 0" --> V
    V -- "PASS" --> D
    V -- "REJECT (上限内自动返工)" --> I
```

### 工作流界面预览

#### 流水线执行、软中断暂停与可选阶段回退

阶段状态条实时呈现各 CLI 角色、轮次耗时与累计 Token/缓存/预算；**误点放行后可随时点击「中断」**进入 `待人工确认` 状态，安全选择**重试当前阶段**、**回退至任意前置阶段**（可选留空全新重跑或填意见续聊原会话）、**跳过**或**彻底终止**，同时对脏工作区改动给出醒目提醒：

![CliOrbit 多 Agent 工作流流水线与软中断回退](docs/screenshots/workflow-pipeline.png)

#### 智能编排快速发起（技术栈探测 + 规则/AI 匹配）

选择项目目录并输入一句话目标，自动探测语言、框架与验证命令，实时匹配最优多 CLI 流水线（也支持一键调用「AI 深度编排」），并在启动前统一配置**成本档位**、**预算熔断上限**与 **Git Worktree 隔离**：

![CliOrbit 智能工作流快速发起](docs/screenshots/workflow-quickstart.png)

#### Git Worktree 隔离交付与 AI Commit 生成

工作流完成后弹出统一交付弹窗，支持在 **Squash（推荐）/ Merge Commit / Rebase + FF / 仅提交到隔离分支 / 应用到主工作区（不提交）/ 放弃清理** 之间自由选择，合并冲突自动回滚主工作区；**严格基于真实 Git Diff** 一键生成中/英 Conventional Commit Message：

![CliOrbit Worktree 交付合并与 AI Commit 弹窗](docs/screenshots/workflow-delivery.png)

### 工作流核心能力

#### 1. 灵活编排与智能启动
- **3 套内置模板 + 可视化编辑器**：内置 **`四段协同交付`**、**`编码 + 测试门禁 + 互审`**、**`双模型只读架构评审`**；可视化编辑阶段顺序、CLI 工具、模型与思考深度、权限模式、上下文注入开关、暂停门禁与打回目标（重排阶段时自动清理失效打回目标）。
- **模板导入 / 导出 & 智能推荐**：支持 JSON 导入导出、一键恢复预设；自动探测 Rust / Tauri / Node / Python / Go 项目技术栈与测试命令，同时支持即时启发式匹配与 **AI 深度编排**。

#### 2. 客观上下文交接与质量门禁
- **基准 Commit 真实 Diff**：启动时记录 `base_commit_sha`（Worktree 模式下结合 `merge-base`），即使 Agent 在阶段内自行执行了 `git commit` 或新建了**未跟踪子目录文本文件**，下游验收阶段也能拿到完整客观的变更内容（自动排除 lockfile、构建产物与二进制文件）。
- **结构化 Verdict 协议（UI 隐形）**：Reviewer 阶段自动注入 `PASS / REJECT` 哨兵协议并在 UI 展示与下游注入时自动剥离；采用三级解析（严格哨兵块 → JSON 代码块 → 保守语义推断，低置信度**强制暂停交由人工确认**）。
- **Shell 自动门禁与打回闭环**：可插入 `cargo test`、`pnpm build` 等命令节点；非零退出或 Reviewer 严格判定 `REJECT` 时，在 `max_reject_loops` 上限内自动带着问题清单/报错尾部日志打回目标阶段返工。

#### 3. 容错与安全机制（v0.2.1 强化）
- **软中断 + 任意前置阶段回退**：运行中点击「中断」会立即终止子进程（不污染 `stage_sessions`）并安全进入 `WaitingHuman`，**未完成阶段自动隐藏「通过并继续」防止二次误操作**；已完成、已取消或失败的运行同样支持回退至任意阶段重跑。
- **回退波次上下文净化 & 会话可控**：回退到上游阶段后，自动清除下游 `reject_loops` 计数以及旧波次的下游产出/过期测试结果，杜绝旧内容倒灌；提供「**保留目标阶段原会话（续聊）**」勾选框（默认：有修改意见勾选续聊，无意见重置冷启动）。
- **脏工作区提醒 & 超时保护 & 并发同步**：被中断阶段具备写权限（`auto` / `acceptEdits`）且工作区存在未提交变更时自动警示并直达 Diff；Agent 阶段强制受 `timeout_seconds` 超时保护（自动中止并置为 `stage_timeout`）；取消/删除/清理 Worktree 前等待后台循环退出，消除竞态与孤儿写入。

#### 4. 极致的 Token 成本治理
- **三级成本档位（Eco / Standard / Strict）**：按需控制 Diff 紧凑度、验收轮数上限与审查强度。
- **跨阶段热会话复用 + 增量 Prompt**：开启「同 CLI 跨阶段复用」时，同一 CLI 后续阶段仅发送新增 Delta 产出，最大化命中 Prompt Cache。
- **0-Token 空 Diff 预检短路**：写代码阶段结束后若工作区无任何真实改动，直接本地拦截并打回实现阶段，避免白白唤醒昂贵验收模型。
- **SHA-256 Diff 去重与预算熔断**：同一会话连续收到相同 Diff 时自动省略；支持设置美元预算上限（`max_budget_usd`），触达后自动暂停熔断（继续、重试、跳过或回退时明确解除本次上限）。
- **单源定向索引同步**：每个 Agent 阶段结束后仅增量同步对应 CLI 源，毫秒级刷新费用与预算统计。

#### 5. Git Worktree 物理隔离
- 开启隔离后，每条工作流在独立分支（`cliorbit/wf-*`）与独立目录中执行，完全不污染主工作区；
- **规范化工作区归并**：已清理的隔离 Worktree 会话自动归并回原项目目录分组下显示，历史可追溯；
- 若 Worktree 已清理，系统会安全拦截原位重试/回退并引导「再次运行」。

---

## 🖼 界面预览

### 统一右侧工作区抽屉（文件预览 · Git 变更 · 持久 PTY 终端）

会话模式与工作流模式复用同一套右侧多标签抽屉（`WorkspaceTabDrawer`），支持一键折叠会话列表释放空间，同步浏览文件树与逐行 Diff，并在原生 PTY 终端（`xterm.js` + `portable-pty`）中持续保活执行命令：

![CliOrbit 统一右侧工作区抽屉与 PTY 终端](docs/screenshots/workbench-terminal.png)

### Token 消耗与 API 成本分析看板（含今日按小时趋势）

跨 Claude Code、Codex CLI、Antigravity 自动汇总**今日按小时** / 近 7 天 / 30 天 / 90 天 / 全部 Token 趋势、Prompt 缓存命中率、按 CLI 来源分布，以及模型与项目目录维度的等效 API 费用明细：

![CliOrbit Token 消耗与成本分析看板](docs/screenshots/analytics.png)

### 深色 / 浅色双主题与可折叠三栏布局

完整适配深色、浅色与跟随系统主题；支持左侧导航（`⌘B` / `Ctrl+B`）、会话列表（`⌘⇧B` / `Ctrl+Shift+B`）独立折叠，以及多栏宽高拖拽调整与双击重置：

| 深色模式（Dark Mode） | 浅色模式（Light Mode） |
| :---: | :---: |
| ![CliOrbit 深色模式](docs/screenshots/overview-dark.png) | ![CliOrbit 浅色模式](docs/screenshots/overview-light.png) |

---

## ✨ 核心特性

### 1. 多 Agent 协同工作流（核心亮点）
- 确定性 Rust 状态机编排 Claude Code / Codex CLI / Antigravity 与 Shell 验证门禁；
- 支持软中断暂停、任意前置阶段回退、会话复用/重置开关、脏工作区提醒、回退波次上下文净化与 Agent 阶段超时保护；
- 支持 Git Worktree 物理隔离、统一交付合并弹窗（Squash / Merge Commit / Rebase FF / 仅提交 / 应用未提交）与基于真实 Diff 的 AI Commit Message 生成；
- 内置 Eco/Standard/Strict 成本档位、0-Token 空 Diff 预检、Diff SHA-256 去重与预算熔断保护。

### 2. 跨 CLI 统一会话索引与全局检索
- **实时增量同步**：基于 `SQLite + FTS5` 与跨平台原生文件监听（macOS `FSEvents` / Windows `ReadDirectoryChangesW`），自动增量解析本地会话日志，支持按单 CLI 源定向同步（`sync_source`）。
- **全生命周期管理**：支持按 CLI 来源 / 项目目录筛选、隐藏工作流派生会话、**置顶**、**归档**，以及对**已归档会话的本地文件安全永久删除**（含二次确认与路径边界校验）。
- **高效导航**：支持 `⌘K` / `Ctrl+K` 全局中英文全文检索；对话区左侧内置精准**对话轮次导航条（Turn Minimap）**，全面兼容 Claude Code / Codex CLI / Antigravity。

### 3. 多会话并行对话与实时运行时观测
- **并行执行**：支持同时在多个项目/多个 CLI 中并发发起或续聊对话，互不阻塞，支持随时中止与失败重试。
- **实时运行时状态面板**：流式生成期间实时显示当前阶段（启动 / 思考 / 调用工具 / 输出回复）、动态耗时计时器、工具执行状态与「运行详情」时间线；已完成对话支持按单轮就地展开「运行过程」，自动过滤 MCP OAuth stderr 噪音。
- **无缝跨端续聊与转交**：
  - **Codex 写锁冲突自动处理**：当目标会话正被 VS Code Codex 插件占锁时，自动执行 `codex exec fork` 无缝续聊并归并显示，完成后提升为交互式来源。
  - **Antigravity Desktop ↔ CLI 续聊**：自动关联 Desktop 会话与 `agy` CLI 续聊轨迹，保持单一会话视图。
  - **跨 CLI 转交 / 升级为工作流**：一键提炼当前会话摘要与改动文件，转交给另一个 CLI 继续工作或**直接升级为多 Agent 协同工作流**。

### 4. 统一右侧工作区抽屉（文件 · Git · 持久 PTY 终端）
- **原生 PTY 内核**：基于 `portable-pty` 在 macOS 上拉起登录 Shell（`$SHELL -l`），在 Windows 上通过 ConPTY 自动探测 `pwsh` / PowerShell / `cmd`，自动进入当前项目/Worktree 目录。
- **多标签保活与跨模式复用**：会话与工作流共享同一套右侧抽屉（文件预览、Git 变更、多标签终端），切换视图或收起抽屉时后台进程持续保活运行。
- **本轮改动追踪 & Git 操作**：点击回复徽章聚焦该轮读写文件与 Diff，支持切换/新建分支、Stage & Commit、Pull 与 Push。

### 5. 精准 Token 与费用统计看板 + 原生桌面体验
- **按小时/按天精准记账**：「今日」视图自动展示按小时 Token 堆叠趋势图，实时计算缓存命中率与 API 等价成本。
- **系统托盘常驻 & 懒加载优化**：托盘实时展示并行任务数、今日 Token 与估算费用，支持关闭最小化到托盘与开机自启；前端已对托盘弹窗、抽屉、终端、统计图表与各弹窗做懒加载与代码分包。
- **双主题与中英双语**：macOS 原生 Liquid Glass 液态玻璃 / Windows 11 Mica 质感（Win10 实色回退），内置中文 / English 一键切换。

---

## 🤖 支持的 AI CLI

### 深度集成（完整会话索引 + 实时续聊 + 多 Agent 工作流 + Token 统计）

| 工具 | 厂商 | 命令 | 本地数据目录 |
| :--- | :--- | :--- | :--- |
| **Claude Code** | Anthropic | `claude` | `~/.claude/projects` |
| **Codex CLI** | OpenAI | `codex` | `~/.codex/sessions` & `state_5.sqlite` |
| **Antigravity** | Google | `agy` | `~/.gemini/antigravity` & `~/.gemini/antigravity-cli` |

> Windows 下 `~` 对应 `%USERPROFILE%`（如 `C:\Users\<你>\.claude`、`.codex`、`.gemini\antigravity`）。

### 自动环境探测（实时监控安装状态与版本）

内置自动发现并监控 16+ 主流本地 AI CLI（含 **Gemini CLI**、**OpenCode**、**Aider**、**Goose**、**Qwen Code**、**Kimi CLI**、**DeepSeek CLI**、**Ollama**、**Amp CLI**、**Cursor CLI** 等），自动扫描常见 PATH、Homebrew / nvm / pipx（macOS）与注册表 `PATH` / `%APPDATA%\npm` / pnpm / Scoop / WinGet / nvm-windows / fnm（Windows）路径，并在 Windows 上自动按 `.exe > .cmd > .bat` 解析与解包 npm `.cmd` shim 绕开 `cmd.exe` 转义限制。

---

## ⌨️ 快捷键

| 快捷键（macOS / Windows） | 功能 |
| :--- | :--- |
| `⌘K` / `Ctrl+K` | 全局全文检索会话（若会话列表已折叠会自动展开） |
| `⌘B` / `Ctrl+B` | 折叠 / 展开左侧导航面板 |
| `⌘⇧B` / `Ctrl+Shift+B` | 折叠 / 展开会话列表 |
| `⌃\`` / `⌘J` / `Ctrl+J` | 展开 / 收起当前工作区的终端标签页 |
| `⌘K` / `Ctrl+K`（终端聚焦时） | 清空当前终端屏幕缓冲 |
| `/`（输入框首字符） | 呼出快捷 Prompt 模板菜单 |
| `Enter` / `Shift+Enter` | 发送消息 / 换行 |

---

## 🏗 架构设计

```mermaid
flowchart LR
    UI["React 19 + TS + Tailwind v4<br/>(Sessions · Workflows · WorkspaceDrawer · Recharts)"]
    Tauri["Tauri v2 Host (src-tauri)<br/>workflow_runner · git · terminal · watcher · tray"]
    Core["crates/core<br/>Models · CLI Discovery · Pricing"]
    Workflow["crates/workflow<br/>State Machine · Prompt · Verdict · Planner"]
    Adapters["crates/adapters<br/>Claude · Codex · Antigravity"]
    Indexer["crates/indexer<br/>SQLite + FTS5 · workflow_store · sync_source"]
    Runner["crates/runner<br/>Streaming Subprocess · Handoff"]
    Disk[("Local CLI Stores<br/>~/.claude · ~/.codex · ~/.gemini")]

    UI <-->|"IPC / Events"| Tauri
    Tauri --> Workflow
    Tauri --> Indexer
    Tauri --> Runner
    Indexer --> Workflow
    Indexer --> Adapters
    Workflow --> Core
    Adapters --> Core
    Runner --> Core
    Adapters <--> Disk
    Runner <-->|"CLI Process"| Disk
```

### 目录结构

```text
CliOrbit/
├── crates/
│   ├── core/            # 统一数据模型、16+ CLI 自动探测与 API 等价定价表
│   ├── workflow/        # 确定性状态机、Prompt 渲染/压缩、Verdict 三级解析、智能规划与模板
│   ├── adapters/        # 本地会话适配器（Claude / Codex / Antigravity Desktop+CLI）
│   ├── indexer/         # SQLite + FTS5 增量/单源同步、工作流持久化、别名归并、按轮次统计
│   └── runner/          # 流式子进程执行器、结构化事件解析、模型探测与跨 CLI 转交
├── src-tauri/           # Tauri v2 宿主：workflow_runner 编排器、Worktree/Diff、PTY、托盘与更新
└── src/                 # React 19 + TypeScript + Tailwind CSS v4 前端（懒加载分包 + 双语双主题）
```

### 技术栈

- **桌面宿主与后端**：Rust 2021、Tauri v2、`rusqlite` (SQLite + FTS5)、`portable-pty`、`tokio`、`notify`、`sha2`
- **前端界面**：React 19、TypeScript 5.8、Tailwind CSS v4、Vite 6、`@tanstack/react-virtual`、`@xterm/xterm`、`recharts`、`react-markdown`、`highlight.js`、`lucide-react`

---

## 🚀 本地构建与安装

> **说明**：本项目为纯开源本地工具，未采购 Apple Developer / Windows Authenticode 商业代码签名证书。推荐直接使用一键脚本从 GitHub Releases 下载预编译应用（无需本地安装 Rust / Node），也支持手动从源码构建。
>
> 请确保本机至少安装并登录了一个支持的原生 AI CLI（如 `claude`、`codex` 或 `agy`），CliOrbit 会直接复用你本机的 CLI 与登录态。

### macOS 安装与升级

#### 一行命令一键安装 / 升级（推荐）

打开 macOS 终端直接运行（托管于 [scripts/install.sh](scripts/install.sh)）：

```bash
curl -fsSL https://raw.githubusercontent.com/Sy724/CliOrbit/main/scripts/install.sh | sh
```

脚本会自动检测芯片架构（Apple Silicon / Intel），从 GitHub Releases 拉取预编译 `CliOrbit.app`，解除隔离属性并完成本地 ad-hoc 签名安装到 `/Applications/CliOrbit.app`（无写权限时自动安装到 `~/Applications`）。也可直接在应用内「设置 → 关于与更新」升级。

常用可选参数：

```bash
# 仅安装不自动启动应用
curl -fsSL https://raw.githubusercontent.com/Sy724/CliOrbit/main/scripts/install.sh | sh -s -- --no-open

# 指定版本标签安装
curl -fsSL https://raw.githubusercontent.com/Sy724/CliOrbit/main/scripts/install.sh | sh -s -- --version v0.2.1

# 一键卸载（保留本地索引数据库；追加 --purge 可彻底清理索引）
curl -fsSL https://raw.githubusercontent.com/Sy724/CliOrbit/main/scripts/install.sh | sh -s -- --uninstall
```

### Windows（64 位）安装与升级

> **系统要求**：Windows 10 1903+ / Windows 11（64 位 x64）。一期面向原生 Windows 安装的 AI CLI（WSL2 支持计划在后续版本单独提供）。NSIS 安装包会自动检测并静默补装 Microsoft Edge WebView2 Runtime。

#### PowerShell 一行命令一键安装 / 升级（推荐）

打开 PowerShell 直接运行（托管于 [scripts/install.ps1](scripts/install.ps1)）：

```powershell
irm https://raw.githubusercontent.com/Sy724/CliOrbit/main/scripts/install.ps1 | iex
```

常用可选参数：

```powershell
# 仅检查当前安装版本与是否有更新
& ([scriptblock]::Create((irm https://raw.githubusercontent.com/Sy724/CliOrbit/main/scripts/install.ps1))) -Check

# 安装免安装便携版到指定目录
& ([scriptblock]::Create((irm https://raw.githubusercontent.com/Sy724/CliOrbit/main/scripts/install.ps1))) -Portable -InstallDir "$env:LOCALAPPDATA\CliOrbit"

# 仅安装不自动启动
& ([scriptblock]::Create((irm https://raw.githubusercontent.com/Sy724/CliOrbit/main/scripts/install.ps1))) -NoLaunch

# 一键卸载并移除开机自启项
& ([scriptblock]::Create((irm https://raw.githubusercontent.com/Sy724/CliOrbit/main/scripts/install.ps1))) -Uninstall
```

> **手动下载 & SmartScreen 提示**：也可前往 [GitHub Releases](https://github.com/Sy724/CliOrbit/releases/latest) 下载 `CliOrbit-windows-x64-setup.exe` 或 `CliOrbit-windows-x64-portable.zip`。首次运行若出现 SmartScreen 提示，点击 **「更多信息 → 仍要运行」** 即可。

### 手动从源码构建

#### macOS 源码构建

```bash
xcode-select --install
curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh
source "$HOME/.cargo/env"
brew install node pnpm

git clone https://github.com/Sy724/CliOrbit.git
cd CliOrbit
pnpm install
pnpm tauri build
```

产物位于 `target/release/bundle/dmg/CliOrbit_*.dmg` 与 `target/release/bundle/macos/CliOrbit.app`。拷贝到其他 Mac 若遇到“无法验证开发者”，执行 `xattr -cr /Applications/CliOrbit.app` 即可。

#### Windows x64 源码构建

安装 Visual Studio Build Tools（MSVC v143 + Windows SDK）、Rust（`x86_64-pc-windows-msvc`）、Node.js 22+ 与 pnpm 后执行：

```powershell
git clone https://github.com/Sy724/CliOrbit.git
cd CliOrbit
pnpm install
pnpm tauri build --bundles nsis --config src-tauri/tauri.windows.conf.json
```

---

## 📖 使用教程

### 1. 快速上手多 Agent 工作流
1. 切换到左侧 **`工作流`** 标签，默认进入 **智能编排快速发起** 界面（也可从左侧列表直接点击任意模板右上角「运行」）。
2. 选择目标项目目录并输入任务目标，CliOrbit 会自动探测技术栈、验证命令并推荐多 CLI 流水线；也可点击 **`AI 深度编排`** 动态生成定制阶段。
3. 按需选择成本档位（Eco / Standard / Strict）、设置预算熔断上限（可选）并勾选 **`Git Worktree 隔离`**，点击 **`启动协同流水线`**。
4. **运行与干预**：
   - 阶段状态条可随时点击查看任意阶段的输出、结构化 `PASS / REJECT` 结论卡片、人工批注及原始会话链接；
   - 若误点放行或需要纠偏，随时点击顶部 **`中断`** 按钮暂停，在干预栏中按需选择 **重试当前阶段**、**回退至指定前置阶段**（可选勾选「保留目标阶段原会话（续聊）」）、**跳过** 或 **彻底终止**；
   - 运行完成后（或中途）可点击 **`交付与合并…`**，选择合并策略并由 AI 基于真实 Git Diff 生成提交信息完成一键交付与清理。

### 2. 浏览、检索与管理历史会话
- 打开 CliOrbit 自动扫描本机已安装的 AI CLI 与历史对话，点击 **`环境 (N)`** 查看详情；
- 通过 **`全部会话 / 已置顶 / 已归档 / 终端会话 / CLI 来源 / 项目目录`** 多维过滤，按 `⌘K` / `Ctrl+K` 全文搜索，长对话左侧自带轮次导航条；
- 支持对已归档会话安全永久删除本地原始文件（含二次确认弹窗）。

### 3. 单会话并行对话与跨 CLI 转交
- 点击 **`新建对话`** 或直接在任意历史会话底部续聊；输入 `/` 呼出快捷 Prompt 模板，支持多会话并发运行与实时观测；
- 点击会话顶部 **`转交`** 可将上下文交给另一个 CLI，或直接升级为多 Agent 协同工作流。

### 4. 使用统一右侧工作区抽屉（文件 · Git · 终端）
- 点击顶部右侧抽屉图标（或工作流顶部的 **`Git 变更`** / **`终端`** 按钮），在同一套多标签抽屉中切换浏览文件树、逐行 Diff、Git 分支/提交/推送与持久 PTY 终端（收起或切换会话时后台终端进程持续运行）。

### 5. Token 统计与个性化设置
- 切换到左侧 **`统计`** 标签，查看 **今日按小时趋势**、近 7/30/90 天/全部用量、缓存命中率与按 CLI / 模型 / 项目成本排行；
- 在 **`设置`** 中自定义主题、字号、字体、默认权限模式、关闭最小化到托盘、开机自启与快捷 Prompt 模板。

---

## 🛠 本地开发与测试

```bash
# 启动开发模式（前后端热重载）
pnpm tauri dev

# 运行全部 Rust Workspace 单元测试
cargo test --workspace

# 运行 Rust Clippy 静态检查
cargo clippy --workspace --all-targets -- -D warnings

# 运行前端 TypeScript 类型检查与生产构建
pnpm build
```

---

## 🔒 本地优先与隐私

- **100% 本地运行**：CliOrbit 不连接任何第三方中转服务器，不收集任何遥测数据。
- **直接复用本机鉴权**：对话与工作流直接调用你本机已安装、已登录的官方 CLI 可执行文件，不会读取或上传你的 API Key 或登录凭据。
- **独立索引存储**：检索索引、工作流记录与置顶/归档元数据均保存在本地，随时可重建或清理：
  - macOS：`~/Library/Application Support/com.local.cli-orbit/index.sqlite`
  - Windows：`%LOCALAPPDATA%\com.local.cli-orbit\index.sqlite`

---

## 🗺 路线图

- [ ] 支持更多 CLI 适配器（Gemini CLI、OpenCode、Aider 等完整会话读写）
- [ ] 工作流阶段级并行扇出（Fan-out / Fan-in）
- [ ] 无头工作流会话一键拉入交互式终端接管排障
- [ ] 支持对话标签分类与自定义分组
- [ ] Windows WSL2 会话索引与执行支持
- [x] **多 Agent 协同工作流**（确定性状态机、Verdict 三级解析、Shell 门禁、0-Token 预检、预算熔断）
- [x] **工作流容错与交付**（软中断暂停、任意前置阶段回退、基准 Commit Diff、Worktree 隔离与 AI Commit 交付弹窗）
- [x] **统一右侧工作区抽屉**（文件预览 · Git 变更 · 持久 PTY 终端跨模式复用）
- [x] **今日按小时 Token 趋势图**与前端懒加载分包优化
- [x] 64 位 Windows（Win10/Win11 x64）原生支持、NSIS 安装包与 `scripts/install.ps1`
- [x] 原生 macOS Liquid Glass 液态玻璃双主题与一键安装/应用内更新

---

## 🤝 参与贡献

欢迎提交 Issue 或 Pull Request！无论是新增 CLI 适配器、完善工作流编排、改进 UI/UX 还是修复 Bug，都非常欢迎参与共建：

1. Fork 本仓库并创建特性分支（`git checkout -b feat/your-feature`）
2. 确保 `cargo test --workspace` 与 `pnpm build` 均通过
3. 提交清晰的 Commit 信息并发起 Pull Request
