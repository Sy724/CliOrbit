import type { Locale } from "./i18n";
import type {
  CliSource,
  ExecutionMode,
  PromptTemplate,
  TerminalApp,
} from "./types";

export interface CustomProject {
  path: string;
  /** Empty means visible under all CLIs; non-empty restricts to listed CLIs (+ All Sessions view). */
  sources: CliSource[];
}

export type ThemeMode = "dark" | "light" | "system";
export type FontSizeOption = "sm" | "md" | "lg";
export type UiFontOption = "system" | "pingfang" | "rounded";
export type MonoFontOption = "sf-mono" | "jetbrains" | "menlo";

export interface AppSettings {
  locale: Locale;
  theme: ThemeMode;
  fontSize: FontSizeOption;
  uiFont: UiFontOption;
  monoFont: MonoFontOption;
  terminalApp: TerminalApp;
  defaultExecutionMode: ExecutionMode;
  notifyOnComplete: boolean;
  closeToTray: boolean;
  promptTemplates: PromptTemplate[];
  customProjects: CustomProject[];
  sidebarCollapsed: boolean;
  sessionListCollapsed: boolean;
  sessionListWidth: number;
  drawerWidth: number;
  drawerPreviewWidth: number;
  drawerTreeWidth: number;
  terminalHeight: number;
}

const STORAGE_KEY = "cli-orbit-settings-v1";
const LEGACY_STORAGE_KEY = "cli-hub-settings-v1";

export const DEFAULT_PROMPT_TEMPLATES: PromptTemplate[] = [
  {
    id: "tpl-review",
    trigger: "review",
    title: "代码审查",
    content:
      "请审查当前工作区最近的改动（可通过 git diff 查看），重点检查潜在 Bug、边界条件、性能与安全隐患，按优先级列出可执行修改建议。",
  },
  {
    id: "tpl-commit",
    trigger: "commit",
    title: "生成提交信息",
    content:
      "请查看当前 git diff，按照 Conventional Commits 规范总结改动并生成一条简洁清晰的中文提交信息（包含标题与要点列表）。",
  },
  {
    id: "tpl-explain",
    trigger: "explain",
    title: "架构与实现解读",
    content:
      "请梳理并讲解当前模块的核心架构、关键数据流与主要文件职责，用简洁的要点说明。",
  },
  {
    id: "tpl-bugfix",
    trigger: "bugfix",
    title: "排查与定位问题",
    content:
      "请帮我定位以下问题的根因，先给出排查思路与涉及文件，确认根因后再提供最小化修复方案：\n",
  },
  {
    id: "tpl-refactor",
    trigger: "refactor",
    title: "重构优化建议",
    content:
      "请评估当前实现的可维护性与性能，提出低风险的渐进式重构方案，保持现有对外行为不变。",
  },
];

export const DEFAULT_SETTINGS: AppSettings = {
  locale: "zh",
  theme: "dark",
  fontSize: "md",
  uiFont: "system",
  monoFont: "sf-mono",
  terminalApp: "Terminal",
  defaultExecutionMode: "default",
  notifyOnComplete: true,
  closeToTray: true,
  promptTemplates: DEFAULT_PROMPT_TEMPLATES,
  customProjects: [],
  sidebarCollapsed: false,
  sessionListCollapsed: false,
  sessionListWidth: 300,
  drawerWidth: 320,
  drawerPreviewWidth: 680,
  drawerTreeWidth: 230,
  terminalHeight: 240,
};

export function loadSettings(): AppSettings {
  try {
    const raw =
      localStorage.getItem(STORAGE_KEY) ??
      localStorage.getItem(LEGACY_STORAGE_KEY);
    if (!raw) return DEFAULT_SETTINGS;
    const parsed = JSON.parse(raw);
    return {
      ...DEFAULT_SETTINGS,
      ...parsed,
      locale: parsed.locale === "en" ? "en" : "zh",
      promptTemplates: Array.isArray(parsed.promptTemplates)
        ? parsed.promptTemplates
        : DEFAULT_PROMPT_TEMPLATES,
      customProjects: Array.isArray(parsed.customProjects)
        ? parsed.customProjects
        : [],
      sidebarCollapsed: parsed.sidebarCollapsed === true,
      sessionListCollapsed: parsed.sessionListCollapsed === true,
      sessionListWidth:
        typeof parsed.sessionListWidth === "number" &&
        parsed.sessionListWidth >= 200 &&
        parsed.sessionListWidth <= 560
          ? parsed.sessionListWidth
          : DEFAULT_SETTINGS.sessionListWidth,
      drawerWidth:
        typeof parsed.drawerWidth === "number" &&
        parsed.drawerWidth >= 240 &&
        parsed.drawerWidth <= 720
          ? parsed.drawerWidth
          : DEFAULT_SETTINGS.drawerWidth,
      drawerPreviewWidth:
        typeof parsed.drawerPreviewWidth === "number" &&
        parsed.drawerPreviewWidth >= 420 &&
        parsed.drawerPreviewWidth <= 1200
          ? parsed.drawerPreviewWidth
          : DEFAULT_SETTINGS.drawerPreviewWidth,
      drawerTreeWidth:
        typeof parsed.drawerTreeWidth === "number" &&
        parsed.drawerTreeWidth >= 150 &&
        parsed.drawerTreeWidth <= 420
          ? parsed.drawerTreeWidth
          : DEFAULT_SETTINGS.drawerTreeWidth,
      terminalHeight:
        typeof parsed.terminalHeight === "number" &&
        parsed.terminalHeight >= 140 &&
        parsed.terminalHeight <= 600
          ? parsed.terminalHeight
          : DEFAULT_SETTINGS.terminalHeight,
    };
  } catch {
    return DEFAULT_SETTINGS;
  }
}

export function saveSettings(settings: AppSettings) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(settings));
  } catch {
    // ignore storage quota errors
  }
}

export function resolveEffectiveTheme(mode: ThemeMode): "dark" | "light" {
  if (mode === "system") {
    return window.matchMedia("(prefers-color-scheme: light)").matches
      ? "light"
      : "dark";
  }
  return mode;
}

export function applyAppearance(settings: AppSettings) {
  const root = document.documentElement;
  const effective = resolveEffectiveTheme(settings.theme);
  root.setAttribute("data-theme", effective);

  const fontSizeMap: Record<FontSizeOption, string> = {
    sm: "12.5px",
    md: "13.5px",
    lg: "15px",
  };
  root.style.setProperty("--hub-font-size", fontSizeMap[settings.fontSize]);

  const uiFontMap: Record<UiFontOption, string> = {
    system:
      '-apple-system, BlinkMacSystemFont, "SF Pro Text", "Inter", system-ui, sans-serif',
    pingfang:
      '"PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", -apple-system, sans-serif',
    rounded:
      '"SF Pro Rounded", "PingFang SC", -apple-system, BlinkMacSystemFont, sans-serif',
  };
  root.style.setProperty("--hub-font-sans", uiFontMap[settings.uiFont]);

  const monoFontMap: Record<MonoFontOption, string> = {
    "sf-mono": '"SF Mono", ui-monospace, Menlo, Monaco, Consolas, monospace',
    jetbrains: '"JetBrains Mono", "Fira Code", "SF Mono", Menlo, monospace',
    menlo: 'Menlo, Monaco, "Courier New", monospace',
  };
  root.style.setProperty("--hub-font-mono", monoFontMap[settings.monoFont]);
}
