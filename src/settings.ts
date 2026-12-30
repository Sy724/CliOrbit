import type { Locale } from "./i18n";
import { api } from "./api";
import { coerceTerminalApp, getDefaultTerminalApp } from "./utils/platform";
import type {
  CliSource,
  ExecutionMode,
  PromptTemplate,
  ReasoningEffort,
  TerminalApp,
} from "./types";

export interface SourceComposerPref {
  model: string;
  reasoningEffort: ReasoningEffort;
}

export interface SessionComposerPref {
  model: string;
  reasoningEffort: ReasoningEffort;
  executionMode: ExecutionMode;
  updatedAt: number;
}

export interface CustomProject {
  path: string;
  /** Empty means visible under all CLIs; non-empty restricts to listed CLIs (+ All Sessions view). */
  sources: CliSource[];
}

export type ThemeMode = "dark" | "light" | "system";
export type FontSizeOption = "sm" | "md" | "lg" | "xl";
export type UiFontOption = "system" | "pingfang" | "rounded";
export type MonoFontOption = "sf-mono" | "jetbrains" | "menlo";

export interface AppSettings {
  locale: Locale;
  theme: ThemeMode;
  fontSize: FontSizeOption;
  previewFontSize: number;
  treeFontSize: number;
  uiFont: UiFontOption;
  monoFont: MonoFontOption;
  terminalApp: TerminalApp;
  defaultExecutionMode: ExecutionMode;
  defaultReasoningEffort: ReasoningEffort;
  composerPrefsBySource: Partial<Record<CliSource, SourceComposerPref>>;
  notifyOnComplete: boolean;
  closeToTray: boolean;
  promptTemplates: PromptTemplate[];
  seededBuiltinTemplateIds: string[];
  customProjects: CustomProject[];
  sidebarCollapsed: boolean;
  sessionListCollapsed: boolean;
  sessionListWidth: number;
  drawerWidth: number;
  drawerPreviewWidth: number;
  terminalHeight: number;
}

const VALID_EFFORTS = new Set<ReasoningEffort>([
  "default",
  "low",
  "medium",
  "high",
  "xhigh",
]);

const VALID_EXECUTION_MODES = new Set<ExecutionMode>([
  "default",
  "plan",
  "acceptEdits",
  "auto",
]);

const VALID_SOURCES = new Set<CliSource>(["agy", "claude", "codex"]);

function isValidEffort(val: unknown): val is ReasoningEffort {
  return typeof val === "string" && VALID_EFFORTS.has(val as ReasoningEffort);
}

function isValidExecutionMode(val: unknown): val is ExecutionMode {
  return (
    typeof val === "string" && VALID_EXECUTION_MODES.has(val as ExecutionMode)
  );
}

function sanitizeComposerPrefsBySource(
  raw: unknown
): Partial<Record<CliSource, SourceComposerPref>> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const result: Partial<Record<CliSource, SourceComposerPref>> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!VALID_SOURCES.has(k as CliSource)) continue;
    if (!v || typeof v !== "object" || Array.isArray(v)) continue;
    const obj = v as Record<string, unknown>;
    const model = typeof obj.model === "string" ? obj.model.trim() : "";
    const reasoningEffort = isValidEffort(obj.reasoningEffort)
      ? obj.reasoningEffort
      : "medium";
    result[k as CliSource] = { model, reasoningEffort };
  }
  return result;
}

export function getSavedSourceComposerPref(
  settings: AppSettings,
  source: CliSource | null | undefined
): SourceComposerPref {
  const saved = source ? settings.composerPrefsBySource[source] : undefined;
  return {
    model: saved?.model ?? "",
    reasoningEffort: saved?.reasoningEffort ?? settings.defaultReasoningEffort,
  };
}

const STORAGE_KEY = "cli-orbit-settings-v1";
const LEGACY_STORAGE_KEY = "cli-hub-settings-v1";
const SESSION_COMPOSER_PREFS_KEY = "cli-orbit-session-composer-prefs-v1";
const MAX_SESSION_COMPOSER_PREFS = 500;

export function loadSessionComposerPrefs(): Record<string, SessionComposerPref> {
  try {
    const raw = localStorage.getItem(SESSION_COMPOSER_PREFS_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {};
    }
    const result: Record<string, SessionComposerPref> = {};
    for (const [key, value] of Object.entries(
      parsed as Record<string, unknown>
    )) {
      if (!key || key.startsWith("draft:")) continue;
      if (!value || typeof value !== "object" || Array.isArray(value)) continue;
      const obj = value as Record<string, unknown>;
      const model = typeof obj.model === "string" ? obj.model.trim() : "";
      const reasoningEffort = isValidEffort(obj.reasoningEffort)
        ? obj.reasoningEffort
        : "medium";
      const executionMode = isValidExecutionMode(obj.executionMode)
        ? obj.executionMode
        : "default";
      const updatedAt =
        typeof obj.updatedAt === "number" && Number.isFinite(obj.updatedAt)
          ? obj.updatedAt
          : 0;
      result[key] = { model, reasoningEffort, executionMode, updatedAt };
    }
    return result;
  } catch {
    return {};
  }
}

export function saveSessionComposerPrefs(
  prefs: Record<string, SessionComposerPref>
): void {
  try {
    const entries = Object.entries(prefs).filter(
      ([key]) => key.length > 0 && !key.startsWith("draft:")
    );
    entries.sort((a, b) => (b[1].updatedAt ?? 0) - (a[1].updatedAt ?? 0));
    const trimmed =
      entries.length > MAX_SESSION_COMPOSER_PREFS
        ? entries.slice(0, MAX_SESSION_COMPOSER_PREFS)
        : entries;
    localStorage.setItem(
      SESSION_COMPOSER_PREFS_KEY,
      JSON.stringify(Object.fromEntries(trimmed))
    );
  } catch {
    // ignore storage quota errors
  }
}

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
  {
    id: "tpl-explore",
    trigger: "explore",
    title: "第一性原理极限探索",
    content:
      "我希望在不增加资源、不牺牲任何功能、正确性、稳定性和可维护性的前提下，把这个系统的 {{--}} 能力提升100倍。\n\n请从第一性原理出发，重新审视整个系统。允许质疑所有现有的架构、技术选型和实现方式，甚至可以思考某些工作本身是否还有存在的必要。\n\n基于真实的代码和运行数据，寻找这个系统真正的性能极限。\n\n先充分探索，给我一份有证据、有收益评估、有验证方法的方案，暂时不要修改代码。",
  },
];

const LEGACY_EXPLORE_CONTENT =
  "我希望在不增加资源、不牺牲任何功能、正确性、稳定性和可维护性的前提下，把这个系统的 {{--}} 能力提升100倍。请从第一性原理出发，重新审视整个系统。允许质疑所有现有的架构、技术选型和实现方式，甚至可以思考某些工作本身是否还有存在的必要。基于真实的代码和运行数据，寻找这个系统真正的性能极限。先充分探索，给我一份有证据、有收益评估、有验证方法的方案，暂时不要修改代码。";

const LEGACY_SEEDED_TEMPLATE_IDS = [
  "tpl-review",
  "tpl-commit",
  "tpl-explain",
  "tpl-bugfix",
  "tpl-refactor",
];

export const DEFAULT_SETTINGS: AppSettings = {
  locale: "zh",
  theme: "dark",
  fontSize: "md",
  previewFontSize: 13,
  treeFontSize: 12.5,
  uiFont: "system",
  monoFont: "sf-mono",
  terminalApp: getDefaultTerminalApp(),
  defaultExecutionMode: "default",
  defaultReasoningEffort: "medium",
  composerPrefsBySource: {},
  notifyOnComplete: true,
  closeToTray: true,
  promptTemplates: DEFAULT_PROMPT_TEMPLATES,
  seededBuiltinTemplateIds: DEFAULT_PROMPT_TEMPLATES.map((t) => t.id),
  customProjects: [],
  sidebarCollapsed: false,
  sessionListCollapsed: false,
  sessionListWidth: 300,
  drawerWidth: 320,
  drawerPreviewWidth: 680,
  terminalHeight: 240,
};

export function loadSettings(): AppSettings {
  try {
    const raw =
      localStorage.getItem(STORAGE_KEY) ??
      localStorage.getItem(LEGACY_STORAGE_KEY);
    if (!raw) return DEFAULT_SETTINGS;
    const parsed = JSON.parse(raw);
    const validFontSize: FontSizeOption =
      parsed.fontSize === "sm" ||
      parsed.fontSize === "md" ||
      parsed.fontSize === "lg" ||
      parsed.fontSize === "xl"
        ? parsed.fontSize
        : DEFAULT_SETTINGS.fontSize;
    const hasSavedTemplates = Array.isArray(parsed.promptTemplates);
    const seededSet = new Set<string>(
      Array.isArray(parsed.seededBuiltinTemplateIds)
        ? parsed.seededBuiltinTemplateIds.filter(
            (x: unknown): x is string => typeof x === "string"
          )
        : hasSavedTemplates
        ? LEGACY_SEEDED_TEMPLATE_IDS
        : []
    );
    const mergedTemplates: PromptTemplate[] = hasSavedTemplates
      ? [...parsed.promptTemplates]
      : [...DEFAULT_PROMPT_TEMPLATES];
    if (hasSavedTemplates) {
      const exploreTpl = DEFAULT_PROMPT_TEMPLATES.find(
        (t) => t.id === "tpl-explore"
      );
      if (exploreTpl) {
        const idx = mergedTemplates.findIndex(
          (t) => t.id === "tpl-explore" && t.content === LEGACY_EXPLORE_CONTENT
        );
        if (idx !== -1) {
          mergedTemplates[idx] = {
            ...mergedTemplates[idx],
            content: exploreTpl.content,
          };
        }
      }
      for (const tpl of DEFAULT_PROMPT_TEMPLATES) {
        if (!seededSet.has(tpl.id)) {
          seededSet.add(tpl.id);
          const exists = mergedTemplates.some(
            (t) =>
              t.id === tpl.id ||
              t.trigger.toLowerCase() === tpl.trigger.toLowerCase()
          );
          if (!exists) {
            mergedTemplates.push(tpl);
          }
        }
      }
    } else {
      for (const tpl of DEFAULT_PROMPT_TEMPLATES) {
        seededSet.add(tpl.id);
      }
    }

    return {
      ...DEFAULT_SETTINGS,
      ...parsed,
      locale: parsed.locale === "en" ? "en" : "zh",
      terminalApp: coerceTerminalApp(parsed.terminalApp),
      defaultReasoningEffort: isValidEffort(parsed.defaultReasoningEffort)
        ? parsed.defaultReasoningEffort
        : DEFAULT_SETTINGS.defaultReasoningEffort,
      composerPrefsBySource: sanitizeComposerPrefsBySource(
        parsed.composerPrefsBySource
      ),
      fontSize: validFontSize,
      previewFontSize:
        typeof parsed.previewFontSize === "number" &&
        parsed.previewFontSize >= 10 &&
        parsed.previewFontSize <= 20
          ? parsed.previewFontSize
          : DEFAULT_SETTINGS.previewFontSize,
      treeFontSize:
        typeof parsed.treeFontSize === "number" &&
        parsed.treeFontSize >= 10 &&
        parsed.treeFontSize <= 18
          ? parsed.treeFontSize
          : DEFAULT_SETTINGS.treeFontSize,
      promptTemplates: mergedTemplates,
      seededBuiltinTemplateIds: Array.from(seededSet),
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
        parsed.drawerPreviewWidth <= 1400
          ? parsed.drawerPreviewWidth
          : DEFAULT_SETTINGS.drawerPreviewWidth,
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

let lastAppliedNativeTheme: "dark" | "light" | null = null;

export function applyAppearance(settings: AppSettings) {
  const root = document.documentElement;
  const effective = resolveEffectiveTheme(settings.theme);
  root.setAttribute("data-theme", effective);

  // Keep native window appearance (e.g. macOS Liquid Glass / vibrancy) in sync
  // with the in-app theme, but only mutate AppKit when the effective theme
  // actually changes so resize drags and other saves don't thrash NSAppearance.
  if (
    typeof window !== "undefined" &&
    "__TAURI_INTERNALS__" in window &&
    effective !== lastAppliedNativeTheme
  ) {
    const isSwitch = lastAppliedNativeTheme !== null;
    lastAppliedNativeTheme = effective;
    const isMac = /Mac/i.test(navigator.platform || navigator.userAgent);
    void import("@tauri-apps/api/window")
      .then(async ({ getCurrentWindow }) => {
        await getCurrentWindow().setTheme(effective);
        if (isSwitch && isMac) {
          await api.reapplyWindowEffects();
        }
      })
      .catch(() => {});
  }

  const fontScaleMap: Record<
    FontSizeOption,
    { body: string; xs: string; sm: string; base: string; lg: string }
  > = {
    sm: {
      body: "12.5px",
      xs: "11.5px",
      sm: "13px",
      base: "14.5px",
      lg: "16.5px",
    },
    md: {
      body: "14px",
      xs: "12.5px",
      sm: "14px",
      base: "16px",
      lg: "18px",
    },
    lg: {
      body: "15.5px",
      xs: "13.5px",
      sm: "15.5px",
      base: "17.5px",
      lg: "19.5px",
    },
    xl: {
      body: "17px",
      xs: "14.5px",
      sm: "16.5px",
      base: "19px",
      lg: "21px",
    },
  };
  const scale = fontScaleMap[settings.fontSize] ?? fontScaleMap.md;
  root.style.setProperty("--hub-font-size", scale.body);
  root.style.setProperty("--text-xs", scale.xs);
  root.style.setProperty("--text-sm", scale.sm);
  root.style.setProperty("--text-base", scale.base);
  root.style.setProperty("--text-lg", scale.lg);

  // Independent font sizes for code preview pane and file tree explorer
  root.style.setProperty(
    "--hub-preview-font-size",
    `${settings.previewFontSize}px`
  );
  root.style.setProperty("--hub-tree-font-size", `${settings.treeFontSize}px`);

  const uiFontMap: Record<UiFontOption, string> = {
    system:
      '-apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI Variable", "Segoe UI", "Inter", system-ui, sans-serif',
    pingfang:
      '"PingFang SC", "Hiragino Sans GB", "Microsoft YaHei UI", "Microsoft YaHei", -apple-system, sans-serif',
    rounded:
      '"SF Pro Rounded", "Segoe UI Variable", "PingFang SC", "Microsoft YaHei UI", -apple-system, BlinkMacSystemFont, sans-serif',
  };
  root.style.setProperty("--hub-font-sans", uiFontMap[settings.uiFont]);

  const monoFontMap: Record<MonoFontOption, string> = {
    "sf-mono":
      '"SF Mono", "Cascadia Code", "Cascadia Mono", Consolas, ui-monospace, Menlo, Monaco, monospace',
    jetbrains:
      '"JetBrains Mono", "Fira Code", "Cascadia Code", "SF Mono", Menlo, Consolas, monospace',
    menlo: 'Menlo, Consolas, Monaco, "Courier New", monospace',
  };
  root.style.setProperty("--hub-font-mono", monoFontMap[settings.monoFont]);
}
