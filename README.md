<div align="center">

<img src="src-tauri/icons/128x128@2x.png" alt="CliOrbit Logo" width="88" height="88" />

# CliOrbit

**面向 macOS 的一站式本地 AI CLI 统一工作台**  
*A native macOS desktop hub to unify AI CLI sessions, track Token & API costs, run parallel chats, and work with an integrated PTY terminal & Git drawer.*

[![Version](https://img.shields.io/badge/version-0.1.1-6366f1?style=flat-square)](https://github.com/Sy724/CliOrbit)
[![Platform](https://img.shields.io/badge/macOS-Apple%20Silicon%20%2F%20Intel-000000?style=flat-square&logo=apple&logoColor=white)](https://github.com/Sy724/CliOrbit)
[![Tauri](https://img.shields.io/badge/Tauri-v2-24C8D8?style=flat-square&logo=tauri&logoColor=white)](https://tauri.app/)
[![Rust](https://img.shields.io/badge/Rust-2021-DEA584?style=flat-square&logo=rust&logoColor=black)](https://www.rust-lang.org/)
[![React](https://img.shields.io/badge/React-19-61DAFB?style=flat-square&logo=react&logoColor=black)](https://react.dev/)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.8-3178C6?style=flat-square&logo=typescript&logoColor=white)](https://www.typescriptlang.org/)

[核心特性](#-核心特性) · [支持工具](#-支持的-ai-cli) · [快捷键](#-快捷键) · [架构设计](#-架构设计) · [快速开始](#-快速开始) · [隐私说明](#-本地优先与隐私)

</div>

---

## 为什么做 CliOrbit？

当你日常同时使用 **Claude Code**、**Codex CLI**、**Antigravity (`agy`)** 等多个终端 AI 编程工具时，很快会遇到这些痛点：

- **会话分散**：不同 CLI 的历史对话各自存放在 `~/.claude`、`~/.codex`、`~/.gemini/antigravity` 等不同目录与格式里，跨工具找一次历史问答极其困难。
- **黑盒等待与多任务割裂**：开多个终端窗口并行跑任务难以管理，命令行输出杂乱或无法按轮次定位文件改动。
- **Token 与成本不透明**：缺少跨工具、按时间/模型/项目维度的统一 Token 与缓存命中率统计。
- **缺少轻量协同工作台**：在查看对话时经常需要随手看文件树、Diff、提交 Git 或在项目目录里执行终端命令。

**CliOrbit** 用 **Rust + Tauri v2** 原生构建，100% 本地运行、极低内存占用，将你本机的所有 AI CLI 会话、实时对话流、内置终端、文件改动与 Token 账单统一在一个流畅的 macOS 桌面应用里。

---

## ✨ 核心特性

### 1. 跨 CLI 统一会话索引与全局检索
- **实时增量同步**：基于 `SQLite + FTS5` 与 macOS 原生 `FSEvents` 文件监听，自动增量解析本地会话日志，无需手动刷新。
- **全生命周期管理**：支持按 CLI 来源 / 项目目录筛选、**置顶**、**归档**，以及对**已归档会话的本地文件安全永久删除**（含二次确认与路径边界校验）。
- **高效导航**：支持 `⌘K` 全局中英文全文检索，对话区左侧内置精准**对话轮次导航条（Turn Minimap）**，快速定位长会话任意轮次。

### 2. 多会话并行对话与实时运行时观测
- **并行执行**：支持同时在多个项目/多个 CLI 中并发发起或续聊对话，互不阻塞，支持随时中止与失败重试。
- **实时运行时状态面板**：在保持默认对话简洁阅读体验的同时，流式生成期间实时显示**当前阶段**（启动 / 思考 / 调用工具 / 输出回复）、**动态耗时计时器**、思考尾部预览、工具执行状态与可一键展开的「运行详情」时间线；已完成对话支持按单轮就地展开「运行过程」。
- **无缝跨端续聊与容错**：
  - **Codex 写锁冲突自动处理**：当目标会话正被 VS Code Codex 插件占锁时，自动继承完整上下文执行 `codex exec fork` 无缝续聊并统一归并显示，同时将新建/分叉会话提升为交互式来源，使其在 VS Code 插件侧边栏可见。
  - **Antigravity Desktop ↔ CLI 续聊**：自动将 Desktop 会话 1:1 关联至 `agy` CLI 续聊轨迹，保持单一会话视图不产生重复条目。
  - **跨 CLI 上下文转交（Handoff）**：一键提炼当前会话摘要、改动文件与上下文，无缝转交给另一个 CLI 继续工作。
- **精细控制**：支持按 CLI 动态拉取模型列表、按模型动态适配思考深度（Reasoning Effort）、切换执行权限模式（Default / Plan / Accept Edits / Auto）以及 `/` 快捷 Prompt 模板。

### 3. 会话级内置真终端（PTY + xterm.js）
- **原生 PTY 内核**：基于 Rust `portable-pty` 拉起系统登录 Shell（`$SHELL -l`），自动进入当前会话对应项目目录，完整支持 ANSI 256 色 / Truecolor、中文多字节流与交互式 CLI。
- **与会话 1:1 绑定**：每个会话独立维护自己的多标签终端与展开/收起状态；切换会话或收起终端时，后台进程持续运行不中断。
- **灵活收起与展开**：支持顶部拖拽调整高度、顶部按钮实时绿点角标提示、底部紧凑折叠展开条一键恢复，以及 `⌃\`` / `⌘J` 全局快捷键随时呼出。

### 4. 精准 Token 与费用统计看板
- **按轮次精准记账**：解析每轮真实时间戳与模型，自动换算 API 等价成本与 Prompt 缓存命中率。
- **多维可视化**：支持今日 / 近 7 天 / 30 天 / 90 天 / 全部时间范围，按日期趋势、CLI 来源、模型分布、项目排行立体展示。
- **macOS 菜单栏常驻**：系统托盘实时展示并行任务数、今日 Token 消耗与估算费用，支持关闭窗口最小化到托盘与开机自启（LaunchAgent）。

### 5. 右侧代码抽屉与 Git 工作台
- **本轮改动追踪**：点击任意 Assistant 回复或「本轮改动」徽章，右侧抽屉自动聚焦该轮次读写/修改的文件列表与改动 Diff。
- **完整项目浏览**：内置 VS Code 风格目录树与代码高亮预览，支持一键在 VS Code / Cursor / Finder 中打开。
- **内建 Git 面板**：查看变更文件与单文件 Diff、切换或新建分支、一键 Stage & Commit、Pull 与 Push。

### 6. 原生 macOS 体验与中英双语
- 原生 macOS Overlay 标题栏与交通灯安全避让设计；
- 左侧面板（`⌘B`）与会话列表（`⌘⇧B`）均可独立折叠，会话列表与右侧抽屉宽度支持拖拽调节与双击重置；
- 完整适配 **深色 / 浅色 / 跟随系统** 三种主题，支持字号、UI 字体与等宽字体自定义，内置 **中文 / English** 一键切换。

---

## 🤖 支持的 AI CLI

### 深度集成（完整会话索引 + 实时续聊 + Token 统计 + 运行时观测）

| 工具 | 厂商 | 命令 | 本地数据目录 |
| :--- | :--- | :--- | :--- |
| **Claude Code** | Anthropic | `claude` | `~/.claude/projects` |
| **Codex CLI** | OpenAI | `codex` | `~/.codex/sessions` & `state_5.sqlite` |
| **Antigravity** | Google | `agy` | `~/.gemini/antigravity` & `~/.gemini/antigravity-cli` |

### 自动环境探测（实时监控安装状态与版本）

内置自动发现并监控 16+ 主流本地 AI CLI（含 **Gemini CLI**、**OpenCode**、**Aider**、**Goose**、**Qwen Code**、**Kimi CLI**、**DeepSeek CLI**、**Ollama**、**Amp CLI**、**Cursor CLI** 等），自动扫描常见 PATH、Homebrew、nvm、pipx 等路径并在环境变更时自动更新。

---

## ⌨️ 快捷键

| 快捷键 | 功能 |
| :--- | :--- |
| `⌘K` | 全局全文检索会话（若会话列表已折叠会自动展开） |
| `⌘B` | 折叠 / 展开左侧导航面板 |
| `⌘⇧B` | 折叠 / 展开会话列表 |
| `⌃\`` 或 `⌘J` | 展开 / 收起当前会话的内置终端 |
| `⌘K`（终端聚焦时） | 清空当前终端屏幕缓冲 |
| `/`（输入框首字符） | 呼出快捷 Prompt 模板菜单 |
| `Enter` / `Shift+Enter` | 发送消息 / 换行 |

---

## 🏗 架构设计

```mermaid
flowchart LR
    UI["React 19 + TS + Tailwind v4<br/>(SessionList / Conversation / xterm.js / Recharts)"]
    Tauri["Tauri v2 Host (src-tauri)<br/>Commands · FSEvents Watcher · PTY · Git · macOS Tray"]
    Core["crates/core<br/>Models · CLI Discovery · Pricing"]
    Adapters["crates/adapters<br/>Claude · Codex · Antigravity"]
    Indexer["crates/indexer<br/>SQLite + FTS5 · Archives · Stats"]
    Runner["crates/runner<br/>Streaming Subprocess · Handoff"]
    Disk[("Local CLI Stores<br/>~/.claude · ~/.codex · ~/.gemini")]

    UI <-->|"IPC / Events"| Tauri
    Tauri --> Indexer
    Tauri --> Runner
    Indexer --> Adapters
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
│   ├── adapters/        # 本地会话适配器（Claude / Codex / Antigravity Desktop+CLI）
│   ├── indexer/         # SQLite + FTS5 增量索引、置顶/归档/删除、按轮次 Token 统计
│   └── runner/          # 流式子进程执行器、结构化事件解析、模型探测与跨 CLI 转交
├── src-tauri/           # Tauri v2 宿主：命令路由、FSEvents 监听、PTY 终端、Git、托盘与自启
└── src/                 # React 19 + TypeScript + Tailwind CSS v4 前端（中英双语 + 深浅主题）
```

### 技术栈

- **桌面宿主与后端**：Rust 2021、Tauri v2、`rusqlite` (SQLite + FTS5)、`portable-pty`、`tokio`、`notify`
- **前端界面**：React 19、TypeScript 5.8、Tailwind CSS v4、Vite 6、`@tanstack/react-virtual`、`@xterm/xterm`、`recharts`、`react-markdown`、`highlight.js`、`lucide-react`

---

## 🚀 快速开始

### 环境要求

- **操作系统**：macOS 12+（Apple Silicon / Intel）
- **工具链**：
  - [Rust](https://www.rust-lang.org/tools/install)（建议最新 stable）
  - [Node.js](https://nodejs.org/) 20+ 与 [pnpm](https://pnpm.io/) 9+
  - Xcode Command Line Tools（`xcode-select --install`）
- 至少安装一个本机 AI CLI（如 `claude`、`codex` 或 `agy`）即可体验完整会话同步与对话功能。

### 本地开发与打包

```bash
# 1. 克隆仓库
git clone https://github.com/Sy724/CliOrbit.git
cd CliOrbit

# 2. 安装前端依赖
pnpm install

# 3. 启动本地开发模式（热重载）
pnpm tauri dev

# 4. 构建 macOS 生产安装包（.app / .dmg）
pnpm tauri build
```

### 运行测试与质量检查

```bash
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
- **直接复用本机鉴权**：对话时直接调用你本机已安装、已登录的官方 CLI 可执行文件，不会读取或上传你的 API Key 或登录凭据。
- **独立索引存储**：检索索引与置顶/归档元数据保存在本地 `~/Library/Application Support/com.local.cli-orbit/index.sqlite`，随时可重建或清理。

---

## 🗺 路线图

- [ ] 支持更多 CLI 适配器（Gemini CLI、OpenCode、Aider 等完整会话读写）
- [ ] 支持对话标签分类与自定义分组
- [ ] 内置终端支持快捷粘贴/发送选中代码块与恢复命令
- [ ] GitHub Actions 自动构建与 macOS Release 分发

---

## 🤝 参与贡献

欢迎提交 Issue 或 Pull Request！无论是新增 CLI 适配器、改进 UI/UX 体验还是修复 Bug，都非常欢迎参与共建：

1. Fork 本仓库并创建特性分支（`git checkout -b feat/your-feature`）
2. 确保 `cargo test --workspace` 与 `pnpm build` 均通过
3. 提交清晰的 Commit 信息并发起 Pull Request
