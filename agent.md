# CliOrbit 开发与设计准则（agent.md）

本文档汇总 CliOrbit 的前端设计哲学、跨平台工程规范与 Rust/Tauri 后端标准，作为后续迭代与 AI 协作开发的统一准则。

---

## 1. 项目概述与架构分层

CliOrbit 是面向 **macOS 与 Windows（x64）** 的轻量级多 Agent 协同工作台，100% 本地运行。

- **技术栈**
  - 后端 / 宿主：Rust 2021、Tauri v2、`rusqlite`（SQLite + FTS5）、`tokio`、`portable-pty`、`notify`、`sha2`
  - 前端：React 19、TypeScript 5.8、Tailwind CSS v4、Vite 6、`@tanstack/react-virtual`、`@xterm/xterm`、`recharts`、`react-markdown`、`highlight.js`、`lucide-react`
- **分层边界**
  - `crates/core`：统一数据模型、16+ CLI 自动探测与 API 等价定价表（**禁止引入 Tauri 依赖**）
  - `crates/adapters`：本地会话日志解析适配器（Claude Code / Codex CLI / Antigravity）
  - `crates/runner`：流式子进程执行器、结构化事件解析、模型探测与跨 CLI 转交
  - `crates/workflow`：确定性状态机、Prompt 渲染/压缩、Verdict 三级解析、智能规划与预设模板
  - `crates/indexer`：SQLite + FTS5 增量/单源同步（`sync_source`）、工作流持久化、别名归并
  - `src-tauri`：Tauri v2 宿主层，负责 IPC 命令、`workflow_runner` 编排、Git/Worktree、PTY、文件监听、托盘与更新
  - `src`：React 桌面界面层，通过 `src/api.ts` 与 `src/types.ts` 对接宿主

---

## 2. 前端核心设计哲学（三条基本准则）

### 准则 1：间距体系与层级（Spacing System & Hierarchy）

- **4px 基准韵律**（`4 / 8 / 12 / 16 / 20 / 24px`）：
  - 元素内部紧凑关系：`4–6px`（`gap-1` ~ `gap-1.5`）
  - 同级列表项间距：`2–6px`（导航行 `space-y-0.5`，会话卡片 `space-y-1.5`）
  - 卡片内部节奏：内边距 `px-3 py-2.5`，标题与摘要 `4px`（`mt-1`），内容与元信息 `8px`（`mt-2`）
  - 分区（Section）间隔：`16px`（`space-y-4`）
  - 栏位水平内边距：`8–12px`（`px-2` ~ `px-3`）
  - 顶部标题栏统一高度：三栏均保持 `h-12`（`48px`），确保跨栏视觉基线齐平
- **层级靠留白与排版，不靠框线堆砌**：
  - 优先使用 **留白、字号、字重与颜色对比** 建立视觉层级，而非给每个按钮、计数、标签加边框或背景胶囊。
  - 高饱和度强调色（主蓝、翠绿、琥珀、玫红）仅保留给 **主操作按钮（CTA）、激活/运行状态与异常警示**。

### 准则 2：亲密性原则（Law of Proximity）

- **视觉距离直接表达逻辑归属**：
  - 分组标题与组内首项的距离（`4px` / `mb-1`）必须明显小于分组与分组之间的距离（`16px` / `space-y-4`）。
  - 列表卡片内部：**标题 + 单行摘要**构成主内容单元（`mt-1`），**元信息行**弱化置于下方（`mt-2`）；卡片之间靠内边距与适中呼吸间隙（`px-3 py-2.5` + `space-y-1.5`）自然区隔，无需分割线。
- **按功能聚类，低频操作渐进显露**：
  - 顶部工具栏保留无边框 Ghost 图标按钮，移除多余竖线分割。
  - 行内低频操作（置顶、归档、删除、移除项目）在静止态隐藏或让位于时间戳/计数，悬停（`group-hover`）时原地切换显示，保持静息界面清爽。

### 准则 3：实际视觉间距（Optical / Perceived Visual Spacing）

以人眼感知的**光学间距**为准，而不是只看 CSS 像素数值：

- **行高补偿（Leading Compensation）**：字体 `line-height` 会在文字上下各附带约 `3–4px` 的光学留白；紧凑导航行使用微间距即可，而信息量更高的会话卡片（尤其在大字号 `lg`/`xl` 下）使用 `mt-1` / `mt-2` 搭配 `leading-relaxed` 维持舒适阅读节奏。
- **容器与边框负重**：每多一层边框、底色胶囊或嵌套卡片，都会压缩周围的感知留白并增加视觉噪声。静态计数优先使用无框 `tabular-nums` 纯数字，来源标识优先使用 `6–8px` 圆点 + 轻量文本，元信息之间使用 `·` 中点分隔。
- **光学对齐中轴（Optical Spine）**：
  - 列表卡片的标题、摘要与元信息保持同一左对齐基准线。
  - 右侧数字、计数与相对时间统一使用 `tabular-nums` 防止抖动与参差。
  - 行内悬停切换（时间 ↔ 操作按钮）包裹在固定高度容器（如 `h-5`）内，避免悬停时卡片高度跳变。
  - 跨平台标题栏 inset 严格遵守 macOS `--inset-traffic`（`84px`）与 Windows（`0px`）变量，避免红绿灯遮挡。

---

## 3. 前端工程开发规范

### 3.1 主题与材质四态兼容
所有样式修改必须同时兼容以下四种显示状态：
1. Dark Solid（深色实色 / Windows & 非原生玻璃）
2. Light Solid（浅色实色）
3. macOS Dark Liquid Glass（`data-native-glass="true"` 深色液态玻璃）
4. macOS Light Liquid Glass（`data-native-glass="true"` + `data-theme="light"` 浅色液态玻璃）

- 注意 `src/index.css` 中对 `bg-zinc-*` / `border-zinc-*` 存在浅色与原生玻璃 `!important` 覆盖规则；为避免优先级冲突，轨道、选中态等语义表面优先使用专用样式类：
  - `.sidebar-item-active`：左侧栏统一选中行
  - `.segmented-track` / `.segmented-pill-active`：分段切换轨道与激活项
  - `.search-field`：跨四态材质一致的顶部搜索框
  - `.session-card` / `.session-card-active`：会话/工作流列表卡片
  - `.btn-icon-ghost`：无边框轻交互图标按钮
  - `.popover-surface` / `.msg-card` / `.composer-card`：浮层与对话卡片
- **弹窗覆盖优先级**：原生液态玻璃兼容层选择器优先级为 `(0,6,0)`，因此弹窗高对比底板及内部覆盖规则必须使用 `html:root[data-native-glass="true"][data-theme="light"] .fixed.inset-0 ...`（优先级 `>= (0,6,1)`），避免浅色弹窗在深色遮罩上变成半透明灰底。

### 3.2 字体与缩放变量
- 尊重用户全局缩放变量：`--hub-font-size`、`--hub-preview-font-size`、`--hub-tree-font-size`、`--text-caption`、`--text-micro`。
- 禁止在主体文案或列表卡片中硬编码脱离缩放体系的大段固定字号。

### 3.3 双语国际化（i18n）
- 所有用户可见文案、Tooltip、Placeholder 必须在 `src/i18n.tsx` 中同步提供 `zh` 与 `en` 两个版本。
- 快捷键文案使用平台感知常量（`⌘` vs `Ctrl+`）或 `formatShortcut` 工具函数。

### 3.4 跨平台与输入法防呆
- **路径处理**：一律使用 `src/utils/path.ts`（兼容 POSIX、Windows 盘符与 UNC 路径），禁止手写 `/` 或 `\` 拆分。
- **IME 保护**：所有 `Enter` 发送/确认事件必须经过 `isImeComposingKeyEvent`（`src/utils/ime.ts`）判断，规避 macOS WKWebView 中 `compositionend` 紧跟确认键的误触发。
- **窗口拖拽**：标题栏拖拽区域一律使用 `titlebarDragProps` 或 `dragRegionAttr`（`src/windowDrag.ts`）。

### 3.5 性能与类型规范
- **懒加载与分包**：重型视图、弹窗、图表与终端保持 `React.lazy` + `Suspense` 懒加载，保留 `vite.config.ts` 中的 `manualChunks`（`charts`、`highlight`、`markdown`、`terminal`）。
- **布局常量同步**：`src/components/CollapsiblePanel.tsx` 的 `SIDEBAR_WIDTH`（`240`）必须与 `<Sidebar>` 的 `w-60` 保持一致（确保 macOS 红绿灯与标题/图标不拥挤）。
- **TypeScript 严格检查**：`tsconfig.json` 开启 `strict`、`noUnusedLocals`、`noUnusedParameters`，提交前不得存在未使用导入或变量。

### 3.6 Windows 样式与功能兼容标准（Windows 10/11 x64）
- **实色三层表面与专属覆盖**：Windows 不启用 `data-native-glass="true"`，而是通过 `data-platform="windows"` 走实色三层表面（深色 `#18181b / #1c1c20 / #141416`，浅色 `#ededf0 / #f5f5f7 / #ffffff`）。任何新增语义样式（如 `.search-field`、`.segmented-pill-active`、`.sidebar-item-active`、浮层与弹窗）必须同时兼容非玻璃实色与 Windows 专属覆盖。
- **禁止依赖 `0.5px` 边框或阴影**：非 Retina（100% / 125% DPI）屏幕下 `0.5px` 容易发虚或丢失，Windows 下须覆写为 `1px` 边框/描边。
- **WebView2 性能与文字清晰度**：避免在 Windows 实色窗口主区域叠加不必要的 `backdrop-filter`；弹窗与浮层在 Windows 下使用近不透明底色（`0.98–0.99`）保证 DirectWrite 文字清晰度；所有 Windows 专属样式必须严格限定在 `[data-platform="windows"]` 下，不得误伤 macOS Liquid Glass。
- **经典 7px 滚动条占位**：Windows 滚动条会占据实际布局宽度（非 macOS 悬浮覆盖），所有列表项与容器必须具备 `min-w-0`、`truncate` 或 `scrollbar-gutter: stable` 防止内容裁切。
- **原生标题栏避让**：Windows 使用原生窗口装饰（`decorations: true`），`--inset-traffic` 为 `0px`，所有左侧避让必须使用 `max(var(--inset-traffic), 12px)`，禁止写死 macOS 红绿灯边距。
- **原生 `<select>` 下拉对比度**：确保 WebView2 中 `<select option/optgroup>` 在深浅主题下均具备显式前背景色。
- **快捷键与平台文案**：通过 `formatShortcut` 与 `src/utils/platform.ts` / `src/i18n.tsx` 平台常量自动映射（`Ctrl+` / `Shift+` / `文件资源管理器` / `系统托盘`）。
- **路径与剪贴板兼容**：路径处理一律使用 `src/utils/path.ts`（兼容 `C:\...`、混用斜杠、盘符大小写与 UNC 路径）。

---

## 4. Rust / Tauri 后端开发规范

- **IPC 契约同步**：新增或修改命令时，同步更新 `src-tauri/src/lib.rs`、`src/api.ts` 与 `src/types.ts`。
- **非阻塞与增量优先**：优先使用冷启动缓存路径与单源定向同步（`sync_source`），重 IO/子进程操作不得阻塞 UI 线程。
- **确定性工作流保障**：
  - 基于 `base_commit_sha`（及 Worktree `merge-base`）计算真实 Diff（包含未跟踪子目录文本文件，自动排除 lockfile/构建产物/二进制文件）。
  - Reviewer 的结构化 Verdict 协议对 UI 展示与下游注入自动剥离；低置信度解析结果强制暂停人工确认。
  - 阶段回退时自动净化下游过期产出与 `reject_loops`，并尊重「保留目标阶段原会话（续聊）」开关。
  - Agent 阶段强制受超时与预算上限保护；取消、删除或清理 Worktree 前等待后台循环安全退出，消除并发竞态。
- **跨平台 CLI/PTY 与安全边界**：
  - macOS 使用登录 Shell 与常见 PATH（Homebrew/nvm/pipx）；Windows 使用 ConPTY 适配 `pwsh` / PowerShell / `cmd`，在 `#[cfg(windows)]` 下使用 `CREATE_NO_WINDOW`（`CommandExt::creation_flags`）避免闪现控制台黑框，CLI 解析遵循 `.exe > .cmd > .bat` 并解包 npm `.cmd` shim。
  - 删除本地会话文件前必须经过二次确认与严格路径边界校验。

---

## 5. 验证与交付标准（Definition of Done）

1. **前端构建**：运行 `pnpm build`（`tsc && vite build`），必须 `0` 错误退出。
2. **Rust 后端**（涉及 Rust 改动时）：运行 `cargo test --workspace` 全部通过，且 `cargo clippy --workspace --all-targets` 无新增警告。
3. **视觉与交互核查**：检查深色/浅色主题、macOS Liquid Glass 与实色材质、**Windows 深/浅色实色模式（1x DPI `1px` 边框、7px 滚动条不裁切、原生标题栏避让与 `<select>` 下拉对比度）**、侧栏/列表折叠与拖拽动画、以及 `zh`/`en` 双语是否存在文字截断或拥挤。
