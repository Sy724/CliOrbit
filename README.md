# CliOrbit

**CliOrbit** is a native macOS desktop hub built with **Rust + Tauri v2 + React + TypeScript + Tailwind CSS** for discovering local AI CLIs, unifying their conversation history, tracking exact Token & API-equivalent costs, and running multi-session parallel chats in one place.

**CliOrbit** 是一款基于 **Rust + Tauri v2 + React + TypeScript + Tailwind CSS** 构建的 macOS 桌面端应用，用于自动探测本机 AI CLI、统一索引与检索跨工具会话历史、精算 Token 与费用，并支持在软件内直接多会话并行对话。

## Key Features / 核心功能

- **Auto CLI Discovery & Monitoring / 自动探测本机 AI CLI**：自动扫描本机 16+ 主流 AI CLI（含 Antigravity `agy`、Claude Code `claude`、Codex `codex` 等）并监听 PATH 变动。
- **Unified Session Sync & Full-Text Search / 跨 CLI 统一会话索引与检索**：SQLite + FTS5 实时增量同步（macOS FSEvents），支持 `⌘K` 全局中英文检索、`⌘F` 会话内查找、会话置顶与 Markdown 导出。
- **In-App Parallel Chat & Cross-CLI Handoff / 多会话并行对话与跨 CLI 接力**：支持模型选择、动态思考强度调节、执行权限模式切换、`/` 快捷 Prompt 模板、以及跨 CLI 结构化上下文接力。
- **Token & Cost Analytics / 精准 Token 与费用统计**：按单轮真实时间戳与模型精算今日 / 近 7 天 / 30 天 / 90 天 / 全部消耗与缓存命中率，并在 macOS 顶部菜单栏常驻展示今日消耗。
- **VS Code-Style Drawer & Git Integration / 右侧代码抽屉与 Git 面板**：点击 Assistant 回复总结即可定位当前轮次改动文件与 Diff、浏览完整项目树、预览源码并支持 Git 状态查看、Diff、分支切换/新建、Commit、Pull、Push。
- **Native macOS Experience & Bilingual UI / macOS 原生体验与中英双语**：支持自定义拖拽面板宽度、深色/浅色/跟随系统主题、字号字体切换、开机自启（LaunchAgent）、多终端恢复与一键中英双语切换。

## Architecture / 项目结构

```text
├── crates/
│   ├── core/        # Unified models, 16-CLI discovery, API-equivalent pricing
│   ├── adapters/    # Local transcript adapters (agy desktop+cli, claude, codex)
│   ├── indexer/     # SQLite + FTS5 incremental indexer & per-turn token analytics
│   └── runner/      # Streaming subprocess runner, model discovery, cross-CLI handoff
├── src-tauri/       # Tauri v2 host, FSEvents watcher, macOS tray, Git & LaunchAgent
└── src/             # React 19 + TypeScript + Tailwind CSS v4 frontend (zh/en i18n)
```

## Development / 本地开发

```bash
# Install frontend dependencies
pnpm install

# Run in development mode
pnpm tauri dev

# Build production macOS bundle (.app / .dmg)
pnpm tauri build

# Run Rust workspace tests & clippy
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace
```
