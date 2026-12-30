import { useMemo, useRef, useState } from "react";
import {
  AlertCircle,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Copy,
  Edit3,
  GitFork,
  Loader2,
  PanelLeftClose,
  PanelLeftOpen,
  PauseCircle,
  Play,
  Plus,
  RotateCcw,
  Search,
  Sparkles,
  Trash2,
  Upload,
  X,
  XCircle,
} from "lucide-react";
import { formatRelativeTime, SOURCE_META } from "../../api";
import { useI18n } from "../../i18n";
import { pathBasename } from "../../utils/path";
import { stripAttachedFilesHeader } from "../../utils/attachments";
import { titlebarDragProps } from "../../windowDrag";
import { Tooltip } from "../Tooltip";
import type {
  WorkflowRunStatus,
  WorkflowRunSummary,
  WorkflowTemplate,
} from "../../types";

interface WorkflowListPanelProps {
  width: number;
  sidebarCollapsed: boolean;
  templates: WorkflowTemplate[];
  runs: WorkflowRunSummary[];
  selectedRunId: string | null;
  waitingInteractionRunIds?: Set<string>;
  onSelectRun: (runId: string) => void;
  onLaunchTemplate: (tpl: WorkflowTemplate) => void;
  onNewTemplate: () => void;
  onEditTemplate: (tpl: WorkflowTemplate) => void;
  onDuplicateTemplate: (tpl: WorkflowTemplate) => void;
  onDeleteTemplate: (tpl: WorkflowTemplate) => void;
  onImportTemplate: (tpl: WorkflowTemplate) => void;
  onResetBuiltins: () => void;
  onDeleteRun: (runId: string) => void;
  onQuickStart?: () => void;
  onExpandSidebar: () => void;
  onCollapse: () => void;
  onNotify: (msg: string) => void;
}

type RunFilter = "all" | "active" | "waiting" | "done";

function statusIcon(status: WorkflowRunStatus) {
  switch (status) {
    case "running":
      return <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-indigo-400" />;
    case "waiting_human":
      return <PauseCircle className="h-3.5 w-3.5 shrink-0 text-amber-400" />;
    case "completed":
      return <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-emerald-400" />;
    case "failed":
      return <AlertCircle className="h-3.5 w-3.5 shrink-0 text-rose-400" />;
    case "cancelled":
      return <XCircle className="h-3.5 w-3.5 shrink-0 text-zinc-500" />;
  }
}

function statusTextClass(status: WorkflowRunStatus): string {
  switch (status) {
    case "running":
      return "text-indigo-400";
    case "waiting_human":
      return "text-amber-400";
    case "completed":
      return "text-zinc-500";
    case "failed":
      return "text-rose-400";
    case "cancelled":
      return "text-zinc-500";
  }
}

export function WorkflowListPanel({
  width,
  sidebarCollapsed,
  templates,
  runs,
  selectedRunId,
  waitingInteractionRunIds,
  onSelectRun,
  onLaunchTemplate,
  onNewTemplate,
  onEditTemplate,
  onDuplicateTemplate,
  onDeleteTemplate,
  onImportTemplate,
  onResetBuiltins,
  onDeleteRun,
  onQuickStart,
  onExpandSidebar,
  onCollapse,
  onNotify,
}: WorkflowListPanelProps) {
  const { locale, t } = useI18n();
  const [filter, setFilter] = useState<RunFilter>("all");
  const [search, setSearch] = useState("");
  const [templatesCollapsed, setTemplatesCollapsed] = useState(() => {
    try {
      return localStorage.getItem("cliorbit.wf.templatesCollapsed") === "1";
    } catch {
      return false;
    }
  });
  const fileInputRef = useRef<HTMLInputElement>(null);

  const toggleTemplatesCollapsed = () => {
    setTemplatesCollapsed((prev) => {
      const next = !prev;
      try {
        localStorage.setItem("cliorbit.wf.templatesCollapsed", next ? "1" : "0");
      } catch {
        // ignore storage errors
      }
      return next;
    });
  };

  const normalizedQuery = search.trim().toLowerCase();

  const filteredTemplates = useMemo(() => {
    if (!normalizedQuery) return templates;
    return templates.filter(
      (tpl) =>
        tpl.name.toLowerCase().includes(normalizedQuery) ||
        tpl.description.toLowerCase().includes(normalizedQuery)
    );
  }, [templates, normalizedQuery]);

  const filteredRuns = useMemo(() => {
    let base = runs;
    switch (filter) {
      case "active":
        base = runs.filter((r) => r.status === "running");
        break;
      case "waiting":
        base = runs.filter((r) => r.status === "waiting_human");
        break;
      case "done":
        base = runs.filter(
          (r) =>
            r.status === "completed" ||
            r.status === "failed" ||
            r.status === "cancelled"
        );
        break;
    }
    if (!normalizedQuery) return base;
    return base.filter(
      (r) =>
        r.templateName.toLowerCase().includes(normalizedQuery) ||
        r.goal.toLowerCase().includes(normalizedQuery) ||
        r.workspacePath.toLowerCase().includes(normalizedQuery)
    );
  }, [runs, filter, normalizedQuery]);

  const handleImportFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    try {
      const text = await file.text();
      const parsed = JSON.parse(text) as Partial<WorkflowTemplate>;
      if (!parsed || !Array.isArray(parsed.stages) || parsed.stages.length === 0) {
        throw new Error("invalid");
      }
      const now = Date.now();
      const imported: WorkflowTemplate = {
        id: `custom-${now}`,
        name: (parsed.name || file.name.replace(/\.json$/i, "")).trim(),
        description: (parsed.description || "").trim(),
        builtin: false,
        stages: parsed.stages,
        createdAt: now,
        updatedAt: now,
      };
      onImportTemplate(imported);
    } catch {
      onNotify(t("wf.toastImportError"));
    }
  };

  return (
    <section
      style={{ width }}
      className="session-list-pane flex h-full shrink-0 flex-col border-r border-zinc-800/80"
    >
      {/* Unified h-12 Liquid Glass titlebar header matching SessionList */}
      <div
        {...titlebarDragProps}
        className={`flex h-12 shrink-0 items-center gap-1 border-b border-zinc-800/60 pr-2 ${
          sidebarCollapsed ? "pl-[max(var(--inset-traffic),12px)]" : "pl-2.5"
        }`}
      >
        {sidebarCollapsed && (
          <Tooltip content={t("layout.expandSidebar")} shortcut="⌘B">
            <button
              type="button"
              onClick={onExpandSidebar}
              className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-zinc-400 transition hover:bg-zinc-800/60 hover:text-zinc-100"
            >
              <PanelLeftOpen className="h-3.5 w-3.5" />
            </button>
          </Tooltip>
        )}
        <div className="relative flex min-w-0 flex-1 items-center">
          <Search className="pointer-events-none absolute left-2 h-3.5 w-3.5 text-zinc-500" />
          <input
            type="text"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder={t("wf.searchPlaceholder")}
            className="search-field h-7 w-full rounded-lg py-0 pl-7 pr-6 text-xs outline-none transition focus:border-indigo-500/60"
          />
          {search && (
            <button
              type="button"
              onClick={() => setSearch("")}
              className="absolute right-1.5 rounded p-0.5 text-zinc-500 hover:text-zinc-200"
            >
              <X className="h-3 w-3" />
            </button>
          )}
        </div>
        <input
          ref={fileInputRef}
          type="file"
          accept="application/json,.json"
          className="hidden"
          onChange={(e) => void handleImportFile(e)}
        />
        {onQuickStart && (
          <Tooltip content={t("wf.quickStartBtn")}>
            <button
              type="button"
              onClick={onQuickStart}
              className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-lg transition ${
                selectedRunId === null
                  ? "bg-indigo-500/20 text-indigo-200"
                  : "text-zinc-400 hover:bg-zinc-800/60 hover:text-zinc-100"
              }`}
            >
              <Sparkles className="h-3.5 w-3.5" />
            </button>
          </Tooltip>
        )}
        <Tooltip content={t("wf.importJson")}>
          <button
            type="button"
            onClick={() => fileInputRef.current?.click()}
            className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-zinc-400 transition hover:bg-zinc-800/60 hover:text-zinc-100"
          >
            <Upload className="h-3.5 w-3.5" />
          </button>
        </Tooltip>
        <Tooltip content={t("wf.newTemplate")}>
          <button
            type="button"
            onClick={onNewTemplate}
            className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-indigo-400 transition hover:bg-indigo-500/15 hover:text-indigo-300"
          >
            <Plus className="h-3.5 w-3.5" />
          </button>
        </Tooltip>
        <Tooltip content={t("layout.collapseSessionList")} shortcut="⌘⇧B">
          <button
            type="button"
            onClick={onCollapse}
            className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-zinc-400 transition hover:bg-zinc-800/60 hover:text-zinc-100"
          >
            <PanelLeftClose className="h-3.5 w-3.5" />
          </button>
        </Tooltip>
      </div>

      {/* Scrollable body */}
      <div className="flex-1 overflow-y-auto px-2 py-2.5 space-y-4">
        {/* Collapsible Templates section */}
        <section className="space-y-1.5">
          <div className="flex items-center justify-between px-1">
            <button
              type="button"
              onClick={toggleTemplatesCollapsed}
              title={
                templatesCollapsed
                  ? t("wf.expandTemplates")
                  : t("wf.collapseTemplates")
              }
              className="flex min-w-0 flex-1 items-center gap-1 rounded-md px-1 py-0.5 text-left text-[11px] font-medium text-zinc-500 transition hover:bg-zinc-800/40 hover:text-zinc-300"
            >
              {!templatesCollapsed || (normalizedQuery && filteredTemplates.length > 0) ? (
                <ChevronDown className="h-3.5 w-3.5 shrink-0" />
              ) : (
                <ChevronRight className="h-3.5 w-3.5 shrink-0" />
              )}
              <span className="truncate">
                {t("wf.templates")} ({filteredTemplates.length})
              </span>
            </button>
            <Tooltip content={t("wf.resetBuiltins")}>
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  onResetBuiltins();
                }}
                className="btn-icon-ghost shrink-0 p-1"
              >
                <RotateCcw className="h-3 w-3" />
              </button>
            </Tooltip>
          </div>

          {(!templatesCollapsed || Boolean(normalizedQuery && filteredTemplates.length > 0)) && (
          <div className="space-y-1">
            {filteredTemplates.map((tpl) => {
              const cliSources = Array.from(
                new Set(
                  tpl.stages
                    .filter((s) => s.kind === "agent")
                    .map((s) => s.source)
                )
              );
              return (
                <div
                  key={tpl.id}
                  onClick={() => onEditTemplate(tpl)}
                  title={t("wf.clickToEditHint")}
                  className="session-card group cursor-pointer rounded-xl px-3 py-2 hover:bg-zinc-800/50"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="min-w-0 flex-1 truncate text-xs font-medium text-zinc-100">
                      {tpl.name}
                    </span>

                    <div className="ml-1 flex h-6 shrink-0 items-center gap-0.5">
                      <div className="flex items-center gap-0.5 opacity-0 transition group-hover:opacity-100">
                        <Tooltip content={t("wf.editBtn")}>
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              onEditTemplate(tpl);
                            }}
                            className="btn-icon-ghost p-1"
                          >
                            <Edit3 className="h-3 w-3" />
                          </button>
                        </Tooltip>
                        <Tooltip content={t("wf.duplicateBtn")}>
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              onDuplicateTemplate(tpl);
                            }}
                            className="btn-icon-ghost p-1"
                          >
                            <Copy className="h-3 w-3" />
                          </button>
                        </Tooltip>
                        {!tpl.builtin && (
                          <Tooltip content={t("wf.deleteBtn")}>
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                onDeleteTemplate(tpl);
                              }}
                              className="rounded-md p-1 text-zinc-500 transition hover:bg-rose-500/15 hover:text-rose-300"
                            >
                              <Trash2 className="h-3 w-3" />
                            </button>
                          </Tooltip>
                        )}
                      </div>
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          onLaunchTemplate(tpl);
                        }}
                        className="ml-0.5 inline-flex h-6 shrink-0 items-center gap-1 rounded-md bg-indigo-500/15 px-2 text-micro font-medium text-indigo-300 transition hover:bg-indigo-500 hover:text-white"
                      >
                        <Play className="h-2.5 w-2.5 fill-current" />
                        {t("wf.runBtn")}
                      </button>
                    </div>
                  </div>

                  <div className="mt-1 flex min-w-0 items-center gap-1.5 text-micro text-zinc-500">
                    <div className="flex shrink-0 items-center -space-x-0.5">
                      {cliSources.map((src) => (
                        <span
                          key={src}
                          className={`h-1.5 w-1.5 rounded-full ${SOURCE_META[src].dotClass}`}
                        />
                      ))}
                    </div>
                    <span className="shrink-0 tabular-nums">
                      {t("wf.stageCount", { count: tpl.stages.length })}
                    </span>
                    {tpl.description && (
                      <>
                        <span className="text-zinc-500/60">·</span>
                        <span className="truncate" title={tpl.description}>
                          {tpl.description}
                        </span>
                      </>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
          )}
        </section>

        {/* Runs section */}
        <section className="space-y-2">
          <div className="flex items-center justify-between px-1.5">
            <span className="text-[11px] font-medium text-zinc-500">
              {t("wf.runs")} ({filteredRuns.length})
            </span>
          </div>

          <div className="segmented-track grid grid-cols-4 gap-0.5 rounded-lg p-0.5">
            {(
              [
                ["all", "wf.filterAll"],
                ["active", "wf.filterActive"],
                ["waiting", "wf.filterWaiting"],
                ["done", "wf.filterDone"],
              ] as const
            ).map(([key, labelKey]) => (
              <button
                key={key}
                type="button"
                onClick={() => setFilter(key)}
                className={`rounded-md py-1 text-micro font-medium transition ${
                  filter === key
                    ? "segmented-pill-active"
                    : "text-zinc-500 hover:text-zinc-300"
                }`}
              >
                {t(labelKey)}
              </button>
            ))}
          </div>

          {filteredRuns.length === 0 ? (
            <div className="rounded-xl border border-dashed border-zinc-800/80 px-3 py-6 text-center">
              <p className="text-xs font-medium text-zinc-400">
                {t("wf.noRuns")}
              </p>
              <p className="mt-1 text-micro text-zinc-500">
                {t("wf.noRunsHint")}
              </p>
            </div>
          ) : (
            <div className="space-y-1.5">
              {filteredRuns.map((run) => {
                const selected = run.id === selectedRunId;
                const stepNum = Math.min(
                  run.totalStages,
                  run.currentStageIndex + 1
                );
                const displayGoal =
                  stripAttachedFilesHeader(run.goal).trim() || run.templateName;
                const isWaitingInput = Boolean(
                  waitingInteractionRunIds?.has(run.id)
                );
                return (
                  <div
                    key={run.id}
                    onClick={() => onSelectRun(run.id)}
                    className={`session-card group cursor-pointer rounded-xl px-3 py-2.5 ${
                      selected
                        ? "session-card-active"
                        : isWaitingInput
                        ? "ring-1 ring-amber-500/40 hover:bg-zinc-800/50"
                        : "hover:bg-zinc-800/50"
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex min-w-0 flex-1 items-center gap-1.5">
                        {isWaitingInput ? (
                          <span className="h-2 w-2 shrink-0 animate-pulse rounded-full bg-amber-400" />
                        ) : (
                          statusIcon(run.status)
                        )}
                        <span className="truncate text-xs font-medium text-zinc-100">
                          {displayGoal}
                        </span>
                      </div>
                      <div className="ml-2 flex h-5 shrink-0 items-center">
                        <span className="text-micro tabular-nums text-zinc-500 group-hover:hidden">
                          {formatRelativeTime(run.updatedAt, locale)}
                        </span>
                        <div className="hidden items-center group-hover:flex">
                          <Tooltip content={t("wf.deleteRun")}>
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                onDeleteRun(run.id);
                              }}
                              className="rounded-md p-1 text-zinc-400 transition hover:bg-rose-500/15 hover:text-rose-300"
                            >
                              <Trash2 className="h-3 w-3" />
                            </button>
                          </Tooltip>
                        </div>
                      </div>
                    </div>

                    <div className="mt-1.5 flex items-center justify-between gap-2 text-micro text-zinc-500">
                      <div className="flex min-w-0 items-center gap-1.5 truncate">
                        {isWaitingInput ? (
                          <span className="shrink-0 font-medium text-amber-400">
                            {t("sessionList.statusWaitingInput")}
                          </span>
                        ) : (
                          <span className={`shrink-0 ${statusTextClass(run.status)}`}>
                            {t(`wf.status.${run.status}`)}
                          </span>
                        )}
                        <span className="text-zinc-500/60">·</span>
                        <span className="truncate text-zinc-400">
                          {run.templateName}
                        </span>
                        <span className="text-zinc-500/60">·</span>
                        <span className="truncate">
                          {pathBasename(run.workspacePath)}
                        </span>
                      </div>
                      <div className="flex shrink-0 items-center gap-1.5 tabular-nums">
                        {run.worktreeBranch && (
                          <span
                            title={run.worktreeBranch}
                            className={`inline-flex items-center ${
                              run.worktreeCleaned
                                ? "text-zinc-500"
                                : "text-cyan-400"
                            }`}
                          >
                            <GitFork className="h-3 w-3" />
                          </span>
                        )}
                        <span>
                          {stepNum}/{run.totalStages}
                        </span>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </section>
      </div>
    </section>
  );
}
