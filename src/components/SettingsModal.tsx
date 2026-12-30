import { useEffect, useState } from "react";
import {
  Bell,
  Brain,
  Check,
  Languages,
  Monitor,
  Moon,
  Pencil,
  Plus,
  RefreshCw,
  Settings2,
  Shield,
  Slash,
  Sparkles,
  Sun,
  Terminal,
  Palette,
  Info,
  Trash2,
  Type,
  X,
} from "lucide-react";
import { api, getExecutionModeOptions, getReasoningEffortOptions } from "../api";
import { useI18n, type Locale } from "../i18n";
import { SelectField } from "./SelectField";
import type { UpdaterUiState } from "./UpdateModal";
import type {
  AppSettings,
  FontSizeOption,
  MonoFontOption,
  ThemeMode,
  UiFontOption,
} from "../settings";
import type {
  ExecutionMode,
  PromptTemplate,
  ReasoningEffort,
  TerminalApp,
} from "../types";
import { getTerminalAppOptions, isWindows } from "../utils/platform";

interface SettingsModalProps {
  settings: AppSettings;
  updaterState: UpdaterUiState;
  onChange: (next: AppSettings) => void;
  onCheckUpdates: () => void;
  onOpenUpdater: () => void;
  onClose: () => void;
  onNotify: (msg: string) => void;
}

const TERMINALS = getTerminalAppOptions();

type SettingsTab = "general" | "appearance" | "terminal" | "templates" | "about";
const TABS: {
  id: SettingsTab;
  icon: typeof Settings2;
  zh: string;
  en: string;
}[] = [
  { id: "general", icon: Settings2, zh: "通用", en: "General" },
  { id: "appearance", icon: Palette, zh: "外观", en: "Appearance" },
  { id: "terminal", icon: Terminal, zh: "终端与执行", en: "Terminal" },
  { id: "templates", icon: Slash, zh: "Prompt 模板", en: "Templates" },
  { id: "about", icon: Info, zh: "关于与更新", en: "About" },
];

export function SettingsModal({
  settings,
  updaterState,
  onChange,
  onCheckUpdates,
  onOpenUpdater,
  onClose,
  onNotify,
}: SettingsModalProps) {
  const { locale, t } = useI18n();
  const [tab, setTab] = useState<SettingsTab>("general");
  const [autostart, setAutostart] = useState(false);
  const [loadingAuto, setLoadingAuto] = useState(true);

  const [newTrigger, setNewTrigger] = useState("");
  const [newTitle, setNewTitle] = useState("");
  const [newContent, setNewContent] = useState("");
  const [editingTemplateId, setEditingTemplateId] = useState<string | null>(null);
  const [editTrigger, setEditTrigger] = useState("");
  const [editTitle, setEditTitle] = useState("");
  const [editContent, setEditContent] = useState("");

  useEffect(() => {
    void api
      .getAutostart()
      .then(setAutostart)
      .finally(() => setLoadingAuto(false));
  }, []);

  const patch = <K extends keyof AppSettings>(key: K, val: AppSettings[K]) => {
    onChange({ ...settings, [key]: val });
  };

  const handleToggleAutostart = async (enabled: boolean) => {
    try {
      const state = await api.setAutostart(enabled);
      setAutostart(state);
      onNotify(
        state
          ? t("settings.notifyAutostartOn")
          : t("settings.notifyAutostartOff")
      );
    } catch (e) {
      onNotify(t("settings.notifyAutostartFail", { err: String(e) }));
    }
  };

  const handleAddTemplate = () => {
    const trigger = newTrigger.trim().replace(/^\/+/, "").replace(/\s+/g, "-");
    const title = newTitle.trim() || trigger;
    const content = newContent.replace(/\r\n/g, "\n");
    if (!trigger || !content.trim()) return;

    const tpl: PromptTemplate = {
      id: `tpl-${Date.now()}`,
      trigger,
      title,
      content,
    };
    patch("promptTemplates", [...settings.promptTemplates, tpl]);
    setNewTrigger("");
    setNewTitle("");
    setNewContent("");
  };

  const handleStartEditTemplate = (tpl: PromptTemplate) => {
    setEditingTemplateId(tpl.id);
    setEditTrigger(tpl.trigger);
    setEditTitle(tpl.title);
    setEditContent(tpl.content);
  };

  const handleCancelEditTemplate = () => {
    setEditingTemplateId(null);
  };

  const handleSaveEditTemplate = () => {
    if (!editingTemplateId) return;
    const trigger = editTrigger.trim().replace(/^\/+/, "").replace(/\s+/g, "-");
    const title = editTitle.trim() || trigger;
    const content = editContent.replace(/\r\n/g, "\n");
    if (!trigger || !content.trim()) return;

    patch(
      "promptTemplates",
      settings.promptTemplates.map((t) =>
        t.id === editingTemplateId ? { ...t, trigger, title, content } : t
      )
    );
    setEditingTemplateId(null);
  };

  const handleDeleteTemplate = (id: string) => {
    if (editingTemplateId === id) {
      setEditingTemplateId(null);
    }
    patch(
      "promptTemplates",
      settings.promptTemplates.filter((t) => t.id !== id)
    );
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4"
      onClick={onClose}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="flex h-[min(620px,86vh)] w-full max-w-3xl overflow-hidden rounded-2xl border border-zinc-800 bg-zinc-900 shadow-2xl"
      >
        <nav className="flex w-48 shrink-0 flex-col gap-0.5 border-r border-zinc-800/70 bg-zinc-950/50 p-3">
          <div className="mb-3 flex items-center gap-2 px-2 pt-1">
            <Settings2 className="h-4 w-4 text-indigo-400" />
            <h2 className="text-[13px] font-semibold text-zinc-100">
              {t("settings.title")}
            </h2>
          </div>
          {TABS.map(({ id, icon: Icon, zh, en }) => (
            <button
              key={id}
              type="button"
              onClick={() => setTab(id)}
              className={`flex items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs font-medium transition ${
                tab === id
                  ? "bg-indigo-500 text-white shadow-xs"
                  : "text-zinc-300 hover:bg-zinc-800/70"
              }`}
            >
              <Icon className="h-3.5 w-3.5" />
              {locale === "en" ? en : zh}
            </button>
          ))}
        </nav>

        <div className="relative flex min-w-0 flex-1 flex-col">
          <button
            onClick={onClose}
            className="btn-icon-ghost absolute right-3 top-3 z-10"
          >
            <X className="h-4 w-4" />
          </button>
          <div className="flex-1 overflow-y-auto p-6 pt-5 text-xs">
            <h3 className="mb-4 text-lg font-semibold tracking-tight text-zinc-100">
              {(() => {
                const cur = TABS.find((x) => x.id === tab)!;
                return locale === "en" ? cur.en : cur.zh;
              })()}
            </h3>
            <div className="space-y-5">
          {/* Language */}
          {tab === "general" && (

          <section className="space-y-2">
            <h3 className="flex items-center gap-1.5 text-caption font-semibold uppercase tracking-wider text-zinc-500">
              <Languages className="h-3.5 w-3.5" />
              {t("settings.language")}
            </h3>
            <div className="grid grid-cols-2 gap-2">
              {(
                [
                  { id: "zh", label: t("settings.langZh") },
                  { id: "en", label: t("settings.langEn") },
                ] as { id: Locale; label: string }[]
              ).map(({ id, label }) => (
                <button
                  key={id}
                  onClick={() => patch("locale", id)}
                  className={`flex items-center justify-center gap-2 rounded-xl border py-2.5 font-medium transition ${
                    settings.locale === id
                      ? "border-indigo-500/70 bg-indigo-500/15 text-zinc-100"
                      : "border-zinc-800 bg-zinc-950/60 text-zinc-400 hover:text-zinc-200"
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>
            <p className="text-caption text-zinc-500">
              {t("settings.languageHint")}
            </p>
          </section>
          )}

          {/* Theme */}
          {tab === "appearance" && (

          <section className="space-y-2">
            <h3 className="text-caption font-semibold uppercase tracking-wider text-zinc-500">
              {t("settings.theme")}
            </h3>
            <div className="grid grid-cols-3 gap-2">
              {(
                [
                  { id: "dark", label: t("settings.themeDark"), icon: Moon },
                  { id: "light", label: t("settings.themeLight"), icon: Sun },
                  {
                    id: "system",
                    label: t("settings.themeSystem"),
                    icon: Monitor,
                  },
                ] as { id: ThemeMode; label: string; icon: typeof Moon }[]
              ).map(({ id, label, icon: Icon }) => (
                <button
                  key={id}
                  onClick={() => patch("theme", id)}
                  className={`flex items-center justify-center gap-2 rounded-xl border py-2.5 font-medium transition ${
                    settings.theme === id
                      ? "border-indigo-500/70 bg-indigo-500/15 text-zinc-100"
                      : "border-zinc-800 bg-zinc-950/60 text-zinc-400 hover:text-zinc-200"
                  }`}
                >
                  <Icon className="h-3.5 w-3.5" />
                  {label}
                </button>
              ))}
            </div>
          </section>
          )}

          {/* Typography */}
          {tab === "appearance" && (

          <section className="space-y-3">
            <h3 className="flex items-center gap-1.5 text-caption font-semibold uppercase tracking-wider text-zinc-500">
              <Type className="h-3.5 w-3.5" />
              {locale === "en" ? "Typography" : "字体与排版"}
            </h3>
            <div className="grid grid-cols-3 gap-3">
              <div>
                <label className="mb-1.5 block text-caption text-zinc-400">
                  {t("settings.fontSize")}
                </label>
                <SelectField
                  value={settings.fontSize}
                  onChange={(e) =>
                    patch("fontSize", e.target.value as FontSizeOption)
                  }
                >
                  <option value="sm">{t("settings.fontSmall")} (12.5px)</option>
                  <option value="md">{t("settings.fontMedium")} (14px)</option>
                  <option value="lg">{t("settings.fontLarge")} (15.5px)</option>
                  <option value="xl">
                    {t("settings.fontExtraLarge")} (17px)
                  </option>
                </SelectField>
              </div>
              <div>
                <label className="mb-1.5 block text-caption text-zinc-400">
                  {t("settings.previewFontSize")}
                </label>
                <SelectField
                  value={String(settings.previewFontSize)}
                  onChange={(e) =>
                    patch("previewFontSize", Number(e.target.value))
                  }
                >
                  {[11, 12, 12.5, 13, 14, 15, 16, 18].map((px) => (
                    <option key={px} value={String(px)}>
                      {px}px
                    </option>
                  ))}
                </SelectField>
              </div>
              <div>
                <label className="mb-1.5 block text-caption text-zinc-400">
                  {t("settings.treeFontSize")}
                </label>
                <SelectField
                  value={String(settings.treeFontSize)}
                  onChange={(e) =>
                    patch("treeFontSize", Number(e.target.value))
                  }
                >
                  {[11, 11.5, 12, 12.5, 13, 14, 15, 16].map((px) => (
                    <option key={px} value={String(px)}>
                      {px}px
                    </option>
                  ))}
                </SelectField>
              </div>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="mb-1.5 block text-caption text-zinc-400">
                  {t("settings.uiFont")}
                </label>
                <SelectField
                  value={settings.uiFont}
                  onChange={(e) =>
                    patch("uiFont", e.target.value as UiFontOption)
                  }
                >
                  <option value="system">{t("settings.uiFontSystem")}</option>
                  <option value="pingfang">
                    {t("settings.uiFontPingfang")}
                  </option>
                  <option value="rounded">{t("settings.uiFontRounded")}</option>
                </SelectField>
              </div>
              <div>
                <label className="mb-1.5 block text-caption text-zinc-400">
                  {t("settings.monoFont")}
                </label>
                <SelectField
                  value={settings.monoFont}
                  onChange={(e) =>
                    patch("monoFont", e.target.value as MonoFontOption)
                  }
                >
                  <option value="sf-mono">
                    {isWindows ? "Cascadia Code / Consolas" : "SF Mono"}
                  </option>
                  <option value="jetbrains">JetBrains Mono</option>
                  <option value="menlo">
                    {isWindows ? "Consolas / Courier New" : "Menlo"}
                  </option>
                </SelectField>
              </div>
            </div>
          </section>
          )}

          {/* Terminal & Default Execution Mode */}
          {tab === "terminal" && (

          <section className="space-y-3">
            <h3 className="flex items-center gap-1.5 text-caption font-semibold uppercase tracking-wider text-zinc-500">
              <Terminal className="h-3.5 w-3.5" />
              {locale === "en" ? "Terminal & Permissions" : "终端与执行权限"}
            </h3>
            <div className="grid grid-cols-3 gap-3">
              <div>
                <label className="mb-1.5 block text-caption text-zinc-400">
                  {t("settings.terminal")}
                </label>
                <SelectField
                  value={settings.terminalApp}
                  onChange={(e) =>
                    patch("terminalApp", e.target.value as TerminalApp)
                  }
                >
                  {TERMINALS.map((term) => (
                    <option key={term.value} value={term.value}>
                      {term.label}
                    </option>
                  ))}
                </SelectField>
              </div>
              <div>
                <label className="mb-1.5 flex items-center gap-1 text-caption text-zinc-400">
                  <Shield className="h-3 w-3" />
                  {t("settings.defaultMode")}
                </label>
                <SelectField
                  value={settings.defaultExecutionMode}
                  onChange={(e) =>
                    patch(
                      "defaultExecutionMode",
                      e.target.value as ExecutionMode
                    )
                  }
                >
                  {getExecutionModeOptions(locale).map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </SelectField>
              </div>
              <div>
                <label className="mb-1.5 flex items-center gap-1 text-caption text-zinc-400">
                  <Brain className="h-3 w-3" />
                  {t("settings.defaultEffort")}
                </label>
                <SelectField
                  value={settings.defaultReasoningEffort}
                  onChange={(e) =>
                    patch(
                      "defaultReasoningEffort",
                      e.target.value as ReasoningEffort
                    )
                  }
                >
                  {getReasoningEffortOptions(locale).map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {opt.shortLabel}
                    </option>
                  ))}
                </SelectField>
              </div>
            </div>
            <p className="text-caption text-zinc-500">
              {t("settings.defaultEffortHint")}
            </p>
          </section>
          )}

          {/* macOS Integration */}
          {tab === "general" && (

          <section className="space-y-2.5">
            <h3 className="flex items-center gap-1.5 text-caption font-semibold uppercase tracking-wider text-zinc-500">
              <Bell className="h-3.5 w-3.5" />
              {locale === "en"
                ? isWindows
                  ? "Windows Integration"
                  : "macOS Integration"
                : isWindows
                ? "Windows 桌面集成"
                : "macOS 桌面集成"}
            </h3>
            <label className="flex cursor-pointer items-center justify-between rounded-xl border border-zinc-800 bg-zinc-950/60 px-3.5 py-2.5">
              <div>
                <div className="font-medium text-zinc-200">
                  {t("settings.autostartTitle")}
                </div>
                <div className="mt-0.5 text-caption text-zinc-500">
                  {t("settings.autostartDesc")}
                </div>
              </div>
              <input
                type="checkbox"
                disabled={loadingAuto}
                checked={autostart}
                onChange={(e) => void handleToggleAutostart(e.target.checked)}
                className="h-4 w-4 accent-indigo-500"
              />
            </label>

            <label className="flex cursor-pointer items-center justify-between rounded-xl border border-zinc-800 bg-zinc-950/60 px-3.5 py-2.5">
              <div>
                <div className="font-medium text-zinc-200">
                  {t("settings.notifyTitle")}
                </div>
                <div className="mt-0.5 text-caption text-zinc-500">
                  {t("settings.notifyDesc")}
                </div>
              </div>
              <input
                type="checkbox"
                checked={settings.notifyOnComplete}
                onChange={(e) => patch("notifyOnComplete", e.target.checked)}
                className="h-4 w-4 accent-indigo-500"
              />
            </label>

            <label className="flex cursor-pointer items-center justify-between rounded-xl border border-zinc-800 bg-zinc-950/60 px-3.5 py-2.5">
              <div>
                <div className="font-medium text-zinc-200">
                  {t("settings.trayTitle")}
                </div>
                <div className="mt-0.5 text-caption text-zinc-500">
                  {t("settings.trayDesc")}
                </div>
              </div>
              <input
                type="checkbox"
                checked={settings.closeToTray}
                onChange={(e) => patch("closeToTray", e.target.checked)}
                className="h-4 w-4 accent-indigo-500"
              />
            </label>
          </section>
          )}

          {/* Slash Prompt Templates */}
          {tab === "templates" && (

          <section className="space-y-2.5">
            <h3 className="flex items-center gap-1.5 text-caption font-semibold uppercase tracking-wider text-zinc-500">
              <Slash className="h-3.5 w-3.5" />
              {t("settings.templatesTitle")}
            </h3>

            <div className="space-y-1.5">
              {settings.promptTemplates.map((tpl) =>
                editingTemplateId === tpl.id ? (
                  <div
                    key={tpl.id}
                    className="space-y-2 rounded-xl border border-indigo-500/40 bg-zinc-950/60 p-3"
                  >
                    <div className="grid grid-cols-2 gap-2">
                      <input
                        type="text"
                        value={editTrigger}
                        onChange={(e) => setEditTrigger(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === "Escape") handleCancelEditTemplate();
                        }}
                        placeholder={t("settings.templatesTriggerPlaceholder")}
                        className="h-8 rounded-lg border border-zinc-800 bg-zinc-900 px-2.5 font-mono text-xs text-zinc-100 placeholder-zinc-600 outline-none focus:border-indigo-500/60"
                      />
                      <input
                        type="text"
                        value={editTitle}
                        onChange={(e) => setEditTitle(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === "Escape") handleCancelEditTemplate();
                        }}
                        placeholder={t("settings.templatesTitlePlaceholder")}
                        className="h-8 rounded-lg border border-zinc-800 bg-zinc-900 px-2.5 text-xs text-zinc-100 placeholder-zinc-600 outline-none focus:border-indigo-500/60"
                      />
                    </div>
                    <textarea
                      value={editContent}
                      onChange={(e) => setEditContent(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Escape") {
                          handleCancelEditTemplate();
                        } else if (
                          e.key === "Enter" &&
                          (e.metaKey || e.ctrlKey)
                        ) {
                          e.preventDefault();
                          handleSaveEditTemplate();
                        }
                      }}
                      rows={4}
                      placeholder={t("settings.templatesContentPlaceholder")}
                      className="w-full resize-y rounded-lg border border-zinc-800 bg-zinc-900 p-2 text-xs leading-relaxed text-zinc-100 placeholder-zinc-600 outline-none focus:border-indigo-500/60"
                    />
                    <div className="flex items-center justify-end gap-1.5">
                      <button
                        type="button"
                        onClick={handleCancelEditTemplate}
                        className="rounded-lg px-2.5 py-1.5 text-xs text-zinc-400 transition hover:bg-zinc-800 hover:text-zinc-200"
                      >
                        {t("common.cancel")}
                      </button>
                      <button
                        type="button"
                        onClick={handleSaveEditTemplate}
                        disabled={!editTrigger.trim() || !editContent.trim()}
                        className="inline-flex items-center gap-1 rounded-lg bg-indigo-500 px-3 py-1.5 text-xs font-medium text-white transition hover:bg-indigo-400 disabled:opacity-40"
                      >
                        <Check className="h-3.5 w-3.5" />
                        {t("settings.templatesSave")}
                      </button>
                    </div>
                  </div>
                ) : (
                  <div
                    key={tpl.id}
                    className="flex items-start justify-between gap-2 rounded-xl border border-zinc-800 bg-zinc-950/60 px-3 py-2"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2">
                        <span className="rounded bg-zinc-800 px-1.5 py-0.5 font-mono text-micro font-semibold text-indigo-300">
                          /{tpl.trigger}
                        </span>
                        <span className="font-medium text-zinc-200">
                          {tpl.title}
                        </span>
                      </div>
                      <p className="mt-1 line-clamp-3 whitespace-pre-wrap text-caption text-zinc-500">
                        {tpl.content}
                      </p>
                    </div>
                    <div className="flex shrink-0 items-center gap-0.5">
                      <button
                        type="button"
                        onClick={() => handleStartEditTemplate(tpl)}
                        title={t("settings.templatesEdit")}
                        className="shrink-0 rounded p-1 text-zinc-500 hover:bg-zinc-800 hover:text-zinc-200"
                      >
                        <Pencil className="h-3.5 w-3.5" />
                      </button>
                      <button
                        type="button"
                        onClick={() => handleDeleteTemplate(tpl.id)}
                        title={t("common.remove")}
                        className="shrink-0 rounded p-1 text-zinc-500 hover:bg-zinc-800 hover:text-rose-400"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  </div>
                )
              )}
            </div>

            <div className="rounded-xl border border-zinc-800 bg-zinc-950/60 p-3 space-y-2">
              <div className="grid grid-cols-2 gap-2">
                <input
                  type="text"
                  value={newTrigger}
                  onChange={(e) => setNewTrigger(e.target.value)}
                  placeholder={t("settings.templatesTriggerPlaceholder")}
                  className="h-8 rounded-lg border border-zinc-800 bg-zinc-900 px-2.5 font-mono text-xs text-zinc-100 placeholder-zinc-600 outline-none focus:border-indigo-500/60"
                />
                <input
                  type="text"
                  value={newTitle}
                  onChange={(e) => setNewTitle(e.target.value)}
                  placeholder={t("settings.templatesTitlePlaceholder")}
                  className="h-8 rounded-lg border border-zinc-800 bg-zinc-900 px-2.5 text-xs text-zinc-100 placeholder-zinc-600 outline-none focus:border-indigo-500/60"
                />
              </div>
              <textarea
                value={newContent}
                onChange={(e) => setNewContent(e.target.value)}
                rows={4}
                placeholder={t("settings.templatesContentPlaceholder")}
                className="w-full resize-y rounded-lg border border-zinc-800 bg-zinc-900 p-2 text-xs leading-relaxed text-zinc-100 placeholder-zinc-600 outline-none focus:border-indigo-500/60"
              />
              <button
                type="button"
                onClick={handleAddTemplate}
                disabled={!newTrigger.trim() || !newContent.trim()}
                className="inline-flex items-center gap-1 rounded-lg bg-indigo-500 px-3 py-1.5 text-xs font-medium text-white transition hover:bg-indigo-400 disabled:opacity-40"
              >
                <Plus className="h-3.5 w-3.5" />
                {t("settings.templatesAdd")}
              </button>
            </div>
          </section>
          )}

          {/* Version & Updates */}
          {tab === "about" && (

          <section className="space-y-2">
            <h3 className="flex items-center gap-1.5 text-caption font-semibold uppercase tracking-wider text-zinc-500">
              <Sparkles className="h-3.5 w-3.5" />
              {t("settings.versionSection")}
            </h3>
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-zinc-800 bg-zinc-950/60 px-3.5 py-2.5">
              <div className="space-y-0.5">
                <div className="flex items-center gap-2 font-mono text-xs font-semibold text-zinc-100">
                  <span>
                    CliOrbit v{updaterState.versionInfo?.version ?? "0.2.2"}
                  </span>
                  {updaterState.versionInfo?.gitShortSha && (
                    <span className="rounded bg-zinc-800 px-1.5 py-0.5 text-micro font-normal text-zinc-400">
                      {updaterState.versionInfo.gitShortSha}
                    </span>
                  )}
                  {updaterState.stage === "ready" ? (
                    <span className="rounded bg-emerald-500/20 px-1.5 py-0.5 font-sans text-micro font-medium text-emerald-300">
                      {t("settings.versionReady")}
                    </span>
                  ) : updaterState.checkResult?.hasUpdate ? (
                    <span className="rounded bg-indigo-500/20 px-1.5 py-0.5 font-sans text-micro font-medium text-indigo-300">
                      {t("settings.versionHasUpdate", {
                        count: Math.max(1, updaterState.checkResult.aheadBy),
                      })}
                    </span>
                  ) : updaterState.checkResult ? (
                    <span className="rounded bg-emerald-500/15 px-1.5 py-0.5 font-sans text-micro font-medium text-emerald-400">
                      {t("settings.versionUpToDate")}
                    </span>
                  ) : null}
                </div>
                <div className="text-caption text-zinc-500">
                  {t("update.branchLabel")}:{" "}
                  <span className="font-mono">
                    {updaterState.versionInfo?.branch ?? "main"}
                  </span>
                  {updaterState.versionInfo?.installMode && (
                    <span className="ml-2">
                      · {updaterState.versionInfo.installMode}
                    </span>
                  )}
                </div>
              </div>

              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  disabled={updaterState.checking}
                  onClick={onCheckUpdates}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-800 bg-zinc-900 px-2.5 py-1.5 text-caption font-medium text-zinc-200 transition hover:bg-zinc-800 disabled:opacity-50"
                >
                  <RefreshCw
                    className={`h-3 w-3 ${updaterState.checking ? "animate-spin" : ""}`}
                  />
                  {updaterState.checking
                    ? t("update.checking")
                    : t("update.checkNow")}
                </button>
                {(updaterState.checkResult?.hasUpdate ||
                  updaterState.stage === "ready" ||
                  updaterState.stage === "syncing" ||
                  updaterState.stage === "deps" ||
                  updaterState.stage === "building") && (
                  <button
                    type="button"
                    onClick={() => {
                      onClose();
                      onOpenUpdater();
                    }}
                    className="inline-flex items-center gap-1 rounded-lg bg-indigo-500 px-2.5 py-1.5 text-caption font-medium text-white transition hover:bg-indigo-400"
                  >
                    {t("settings.versionOpenUpdater")}
                  </button>
                )}
              </div>
            </div>
          </section>
          )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
