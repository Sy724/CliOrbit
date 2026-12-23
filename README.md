<div align="center">

<img src="src-tauri/icons/128x128@2x.png" alt="CliOrbit Logo" width="88" height="88" />

# CliOrbit

**面向 macOS 的一站式本地 AI CLI 统一工作台**  
*A native macOS Liquid Glass desktop hub to unify AI CLI sessions, track Token & API costs, run parallel chats, and work with an integrated PTY terminal & Git drawer.*

[![Version](https://img.shields.io/badge/version-0.1.5-6366f1?style=flat-square)](https://github.com/Sy724/CliOrbit)
[![Platform](https://img.shields.io/badge/macOS-Apple%20Silicon%20%2F%20Intel-000000?style=flat-square&logo=apple&logoColor=white)](https://github.com/Sy724/CliOrbit)
[![Tauri](https://img.shields.io/badge/Tauri-v2-24C8D8?style=flat-square&logo=tauri&logoColor=white)](https://tauri.app/)
[![Rust](https://img.shields.io/badge/Rust-2021-DEA584?style=flat-square&logo=rust&logoColor=black)](https://www.rust-lang.org/)
[![React](https://img.shields.io/badge/React-19-61DAFB?style=flat-square&logo=react&logoColor=black)](https://react.dev/)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.8-3178C6?style=flat-square&logo=typescript&logoColor=white)](https://www.typescriptlang.org/)

[界面预览](#-界面预览) · [核心特性](#-核心特性) · [支持工具](#-支持的-ai-cli) · [本地安装](#-本地构建与安装) · [使用教程](#-使用教程) · [快捷键](#-快捷键) · [架构设计](#-架构设计) · [隐私说明](#-本地优先与隐私)

<br />

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/overview-dark.png" />
  <source media="(prefers-color-scheme: light)" srcset="docs/screenshots/overview-light.png" />
  <img src="docs/screenshots/overview-dark.png" alt="CliOrbit 主界面预览" width="100%" />
</picture>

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

## 🖼 界面预览

### 会话内置 PTY 终端与 Git 变更工作台

会话列表一键折叠释放空间，底部直接打开与当前会话 1:1 绑定的原生 PTY 终端（`xterm.js` + `portable-pty`），右侧同步预览 Git 变更文件、逐行 Diff 与一键提交推送：

![CliOrbit 内置 PTY 终端与 Git 变更工作台](docs/screenshots/workbench-terminal.png)

### Token 消耗与 API 成本分析看板

跨 Claude Code、Codex CLI、Antigravity 自动汇总每日 Token 趋势、Prompt 缓存命中率、按 CLI 来源分布，以及模型与项目目录维度的等效 API 费用明细：

![CliOrbit Token 消耗与成本分析看板](docs/screenshots/analytics.png)

### 深色 / 浅色双主题与可折叠三栏布局

完整适配深色、浅色与跟随系统主题；支持左侧导航（`⌘B`）、会话列表（`⌘⇧B`）独立折叠，以及终端收起后的底部紧凑运行状态条：

| 深色模式（Dark Mode） | 浅色模式（Light Mode · 终端收起状态条） |
| :---: | :---: |
| ![CliOrbit 深色模式](docs/screenshots/overview-dark.png) | ![CliOrbit 浅色模式](docs/screenshots/overview-light.png) |

---

## ✨ 核心特性

### 1. 跨 CLI 统一会话索引与全局检索
- **实时增量同步**：基于 `SQLite + FTS5` 与 macOS 原生 `FSEvents` 文件监听，自动增量解析本地会话日志，无需手动刷新。
- **全生命周期管理**：支持按 CLI 来源 / 项目目录筛选、**置顶**、**归档**，以及对**已归档会话的本地文件安全永久删除**（含二次确认与路径边界校验）。
- **高效导航**：支持 `⌘K` 全局中英文全文检索；对话区左侧内置精准**对话轮次导航条（Turn Minimap）**，全面兼容 **Claude Code / Codex CLI / Antigravity**，悬停实时预览提问摘要并点击直达。

### 2. 多会话并行对话与实时运行时观测
- **并行执行**：支持同时在多个项目/多个 CLI 中并发发起或续聊对话，互不阻塞，支持随时中止与失败重试。
- **实时运行时状态面板**：在保持默认对话简洁阅读体验的同时，流式生成期间实时显示**当前阶段**（启动 / 思考 / 调用工具 / 输出回复）、**动态耗时计时器**、思考尾部预览、工具执行状态与可一键展开的「运行详情」时间线；已完成对话支持按单轮就地展开「运行过程」。
- **无缝跨端续聊与容错**：
  - **Codex 写锁冲突自动处理**：当目标会话正被 VS Code Codex 插件占锁时，自动继承完整上下文执行 `codex exec fork` 无缝续聊并统一归并显示，同时将新建/分叉会话提升为交互式来源，使其在 VS Code 插件侧边栏可见。
  - **Antigravity Desktop ↔ CLI 续聊**：自动将 Desktop 会话 1:1 关联至 `agy` CLI 续聊轨迹，保持单一会话视图不产生重复条目。
  - **跨 CLI 上下文转交（Handoff）**：一键提炼当前会话摘要、改动文件与上下文，无缝转交给另一个 CLI 继续工作。
- **精细控制与舒适输入**：支持按 CLI 动态拉取模型列表、按模型动态适配思考深度（Reasoning Effort）、切换执行权限模式（Default / Plan / Accept Edits / Auto）、`/` 快捷 Prompt 模板，以及**输入框顶部拖拽调整高度**（双击重置、自动记忆）。

### 3. 会话级内置真终端（PTY + xterm.js）
- **原生 PTY 内核**：基于 Rust `portable-pty` 拉起系统登录 Shell（`$SHELL -l`），自动进入当前会话对应项目目录，完整支持 ANSI 256 色 / Truecolor、中文多字节流与交互式 CLI。
- **与会话 1:1 绑定**：每个会话独立维护自己的多标签终端与展开/收起状态；切换会话或收起终端时，后台进程持续运行不中断。
- **融合玻璃与灵活收起**：终端画布透明融合窗口液态玻璃背景，支持顶部拖拽调整高度（无残留黑边）、顶部按钮实时绿点角标提示、底部紧凑折叠展开条一键恢复，以及 `⌃\`` / `⌘J` 全局快捷键随时呼出。

### 4. 精准 Token 与费用统计看板
- **按轮次精准记账**：解析每轮真实时间戳与模型，自动换算 API 等价成本与 Prompt 缓存命中率。
- **多维可视化**：支持今日 / 近 7 天 / 30 天 / 90 天 / 全部时间范围，按日期趋势、CLI 来源、模型分布、项目排行立体展示。
- **macOS 菜单栏常驻**：系统托盘实时展示并行任务数、今日 Token 消耗与估算费用，支持关闭窗口最小化到托盘与开机自启（LaunchAgent）。

### 5. 右侧代码抽屉与 Git 工作台
- **跨 CLI 本轮改动追踪**：点击任意 Assistant 回复或「本轮改动」徽章，右侧抽屉自动聚焦该轮次读写/修改的文件列表与改动 Diff（支持 Claude Code、Codex `apply_patch` 与 Antigravity 文件工具）。
- **完整项目浏览与代码检索**：内置 VS Code 风格目录树（支持文件名快速搜索）与代码高亮预览（支持代码块折叠与页内查找），一键在 VS Code / Cursor / Finder 中打开。
- **内建 Git 面板**：查看变更文件与单文件 Diff、切换或新建分支、一键 Stage & Commit、Pull 与 Push。

### 6. 原生 macOS 液态玻璃体验与中英双语
- 原生 macOS Overlay 标题栏、交通灯安全避让与 **Liquid Glass 液态玻璃**多栏界面，窗口材质自动随应用主题同步；
- 左侧面板（`⌘B`）与会话列表（`⌘⇧B`）均可独立折叠，会话列表、右侧抽屉、终端与输入框高度/宽度均支持拖拽调节与双击重置；
- 完整适配 **深色 / 浅色 / 跟随系统** 三种主题，支持正文/预览/文件树字号与字体自定义，内置 **中文 / English** 一键切换。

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

## 🚀 本地构建与安装

> **说明**：本项目为纯开源本地工具，未采购 Apple Developer 商业签名与公证证书。推荐直接使用一键脚本从 GitHub Releases 下载预编译应用（无需本地安装 Rust），也支持本地源码构建安装；脚本会自动解除隔离属性并完成本地 ad-hoc 签名。

### 方式一：一行命令一键安装 / 升级（推荐）

打开 macOS 终端直接运行（直接托管于本仓库 [scripts/install.sh](scripts/install.sh)）：

```bash
curl -fsSL https://raw.githubusercontent.com/Sy724/CliOrbit/main/scripts/install.sh | sh
```

脚本会自动完成以下全部流程：
- 检查 macOS 环境与芯片架构（Apple Silicon / Intel）；
- 优先从 GitHub Releases 拉取对应架构的预编译 `CliOrbit.app` 并自动安装到 `/Applications/CliOrbit.app`（无写权限时自动安装到 `~/Applications`）；
- 如无可用预编译包或指定源码构建，自动回退到源码构建流程并支持通过再次执行命令**一键升级**（也可直接在应用内「设置 → 检查更新」升级）。

常用可选参数：

```bash
# 仅安装不自动启动应用
curl -fsSL https://raw.githubusercontent.com/Sy724/CliOrbit/main/scripts/install.sh | sh -s -- --no-open

# 指定分支或镜像源构建
CLIORBIT_REPO="https://github.com/Sy724/CliOrbit.git" \
  curl -fsSL https://raw.githubusercontent.com/Sy724/CliOrbit/main/scripts/install.sh | sh -s -- --branch main

# 一键卸载（保留本地索引数据库；追加 --purge 可彻底清理索引）
curl -fsSL https://raw.githubusercontent.com/Sy724/CliOrbit/main/scripts/install.sh | sh -s -- --uninstall
```

> 请确保本机至少安装并登录了一个支持的 AI CLI（如 `claude`、`codex` 或 `agy`），CliOrbit 会直接复用你本机的 CLI 与登录态。

### 方式二：手动克隆与构建

如果你希望自己管理源码目录或自行打出 `.dmg` 安装镜像，也可手动执行：

#### 1. 准备基础环境

仅需一次性安装以下工具（macOS 12+，支持 Apple Silicon 与 Intel）：

```bash
# 1) Xcode 命令行工具（如已安装可跳过）
xcode-select --install

# 2) Rust 工具链（如未安装）
curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh
source "$HOME/.cargo/env"

# 3) Node.js 20+ 与 pnpm（推荐使用 Homebrew）
brew install node pnpm
```

#### 2. 克隆源码并构建安装包

```bash
# 克隆仓库
git clone https://github.com/Sy724/CliOrbit.git
cd CliOrbit

# 安装前端依赖
pnpm install

# 构建 macOS 正式版应用（首次编译 Rust 依赖约需 1~3 分钟）
pnpm tauri build
```

构建完成后，会在以下目录生成安装包：

- **DMG 安装镜像**：`target/release/bundle/dmg/CliOrbit_*.dmg`
- **应用本体**：`target/release/bundle/macos/CliOrbit.app`

#### 3. 安装到「应用程序」

任选其一即可：

- **方式一（推荐）**：双击生成的 `CliOrbit_*.dmg`，将 `CliOrbit` 图标拖入 `Applications` 文件夹；
- **方式二（命令行一键拷贝）**：
  ```bash
  rm -rf /Applications/CliOrbit.app
  cp -R target/release/bundle/macos/CliOrbit.app /Applications/CliOrbit.app
  open /Applications/CliOrbit.app
  ```

> 若将构建好的 `.app` 拷贝到另一台 Mac 上运行时遇到 macOS 提示“无法验证开发者”或“应用已损坏”，执行一次解除隔离属性即可：
> ```bash
> xattr -cr /Applications/CliOrbit.app
> ```

#### 4. 日常更新版本

拉取最新代码并重新构建覆盖 `/Applications/CliOrbit.app` 即可，**本地索引、置顶/归档记录与偏好设置不会丢失**：

```bash
cd CliOrbit
git pull
pnpm install
pnpm tauri build
rm -rf /Applications/CliOrbit.app
cp -R target/release/bundle/macos/CliOrbit.app /Applications/CliOrbit.app
```

---

## 📖 使用教程

### 1. 首次启动与环境探测
- 打开 **CliOrbit** 后，应用会自动扫描本机已安装的 AI CLI 与历史对话记录（首次同步仅需数秒，之后由 macOS `FSEvents` 后台实时增量更新）。
- 点击左侧「CLI 来源」旁的 **`环境 (N)`** 按钮，可查看所有探测到的 CLI 路径、版本与状态；顶部工具栏支持一键切换中英文、手动重新扫描与打开设置。

### 2. 浏览、检索与管理会话
- **多维筛选**：通过左侧栏按 **全部会话 / 已置顶 / 已归档 / CLI 来源 / 项目目录** 快速过滤；也可点击「项目目录 → 添加」手动收藏常用本地项目。
- **全文检索**：按 `⌘K` 聚焦搜索框，支持跨全部 CLI 的中英文全文搜索。
- **轮次导航**：长对话左侧自带**对话轮次导航条**，悬停预览每轮提问摘要，点击直达对应轮次。
- **置顶 / 归档 / 清理**：悬停会话条目或使用对话顶部按钮可置顶、归档；进入「已归档会话」后支持还原或**永久删除**本地原始会话文件（带二次确认弹窗）。

### 3. 发起对话与多会话并行
- 点击左侧 **`新建对话`** 或会话列表顶部的快捷新建按钮，选择 CLI、项目目录、模型、思考深度与执行权限模式即可开始。
- 在任意已有会话底部输入框直接发消息即可续聊；输入 `/` 可呼出快捷 Prompt 模板（可在「设置」中自定义增删）。
- **多任务并行**：发送后无需原地等待，可直接切换到其他会话继续发起新任务；运行中的会话会在列表显示「生成中」状态。
- **实时观测运行状态**：等待模型输出期间，流式卡片会实时显示当前阶段（思考中 / 执行工具 / 输出中）、耗时计时器与最近工具步骤，点击右上角 **`运行详情`** 可展开完整时间线日志；历史回复也可通过 **`运行过程 · N 步`** 按单轮展开查看。
- **跨 CLI 接力（转交）**：点击会话顶部 **`转交`** 按钮，自动提炼当前对话上下文与改动文件，一键交给另一个 CLI 继续处理。

### 4. 使用会话内置终端与代码/Git 抽屉
- **内置真终端**：点击对话顶部 **`终端`** 按钮（或按 `⌃\`` / `⌘J`），底部弹出与**当前会话绑定**的多标签交互式终端（自动位于当前项目目录）。点击面板右上角向下箭头可**收起终端并保持后台进程运行**（底部会显示紧凑展开条，顶部按钮带绿色运行角标），点标签上的 `×` 才会关闭进程。
- **查看改动与代码预览**：点击任意 Assistant 回复或顶部的 **`文件`** 按钮，右侧抽屉自动展示本轮文件改动 Diff 与完整项目文件树，支持源码高亮预览和一键在 VS Code / Cursor / Finder 中打开。
- **Git 操作**：点击顶部 **`Git`** 按钮可查看工作区变更、逐文件 Diff、切换/新建分支，并直接完成 Commit、Pull 与 Push。

### 5. Token 统计与个性化设置
- 切换到左侧 **`Token 统计`** 标签，可按今日 / 7 天 / 30 天 / 90 天 / 全部查看总消耗、估算 API 费用、缓存命中率以及按 CLI / 模型 / 项目的分布图表；macOS 顶部菜单栏托盘同步实时展示今日消耗。
- 点击左侧顶部齿轮打开 **`设置`**，可配置主题（深色 / 浅色 / 跟随系统）、字号与字体、默认权限模式、关闭窗口最小化到托盘、开机自启以及自定义 Prompt 模板。
- 左侧面板与会话列表支持随时折叠（`⌘B` / `⌘⇧B`）与拖拽调宽，小屏笔记本也能获得宽敞的对话与终端空间。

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
- **直接复用本机鉴权**：对话时直接调用你本机已安装、已登录的官方 CLI 可执行文件，不会读取或上传你的 API Key 或登录凭据。
- **独立索引存储**：检索索引与置顶/归档元数据保存在本地 `~/Library/Application Support/com.local.cli-orbit/index.sqlite`，随时可重建或清理。

---

## 🗺 路线图

- [ ] 支持更多 CLI 适配器（Gemini CLI、OpenCode、Aider 等完整会话读写）
- [ ] 支持对话标签分类与自定义分组
- [ ] 内置终端支持快捷粘贴/发送选中代码块与恢复命令
- [x] 原生 macOS Liquid Glass 液态玻璃双主题与透明 PTY 终端
- [x] 跨 Claude Code / Codex CLI / Antigravity 的轮次导航与本轮改动追踪
- [x] 一键安装脚本（`scripts/install.sh`）与预编译发布 / 应用内检查更新

---

## 🤝 参与贡献

欢迎提交 Issue 或 Pull Request！无论是新增 CLI 适配器、改进 UI/UX 体验还是修复 Bug，都非常欢迎参与共建：

1. Fork 本仓库并创建特性分支（`git checkout -b feat/your-feature`）
2. 确保 `cargo test --workspace` 与 `pnpm build` 均通过
3. 提交清晰的 Commit 信息并发起 Pull Request
