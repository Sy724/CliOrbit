import { useEffect, useRef } from "react";
import {
  AlertCircle,
  Archive,
  ArchiveRestore,
  CheckCircle2,
  GitFork,
  Loader2,
  MessageSquare,
  PanelLeftClose,
  PanelLeftOpen,
  Pin,
  Plus,
  Search,
  Sparkles,
  SquarePen,
  Terminal,
  Trash2,
  Workflow,
  X,
} from "lucide-react";
import {
  formatRelativeTime,
  formatTokens,
  SOURCE_META,
  totalTokens,
} from "../api";
import { useI18n } from "../i18n";
import { pathBasename } from "../utils/path";
import { Tooltip } from "./Tooltip";
import { titlebarDragProps } from "../windowDrag";
import type { SessionTerminalStats } from "./TerminalPanel";
import type {
  ActiveChatTurn,
  CliSource,
  CompletedSessionNotice,
  SessionSummary,
} from "../types";

function shortDirName(path: string): string {
  return pathBasename(path);
}

interface SessionListProps {
  width: number;
  sidebarCollapsed: boolean;
  sessions: SessionSummary[];
  draftTurns: ActiveChatTurn[];
  runningSessionIds: Set<string>;
  selectedKey: string | null;
  activeTurnResolvedId?: string | null;
  selectedSource: CliSource | null;
  selectedWorkspace: string | null;
  archivedOnly: boolean;
  terminalsOnly: boolean;
  hideWorkflowSessions: boolean;
  terminalStatsBySession: Record<string, SessionTerminalStats>;
  completedNoticesById: Record<string, CompletedSessionNotice>;
  totalTerminalSessions: number;
  totalRunningTerminals: number;
  isComposingNew: boolean;
  search: string;
  loading: boolean;
  onSearchChange: (val: string) => void;
  onSelect: (key: string) => void;
  onQuickNewChat: () => void;
  onTogglePin: (sessionId: string) => void;
  onToggleArchive: (sessionId: string) => void;
  onRequestDelete: (session: SessionSummary) => void;
  onExitArchived: () => void;
  onToggleTerminalsOnly: (val: boolean) => void;
  onToggleHideWorkflowSessions: (val: boolean) => void;
  onOpenSessionTerminal: (sessionKey: string) => void;
  onDismissTurn: (turnKey: string) => void;
  onExpandSidebar: () => void;
  onCollapse: () => void;
}

export function SessionList({
  width,
  sidebarCollapsed,
  sessions,
  draftTurns,
  runningSessionIds,
  selectedKey,
  activeTurnResolvedId = null,
  selectedSource,
  selectedWorkspace,
  archivedOnly,
  terminalsOnly,
  hideWorkflowSessions,
  terminalStatsBySession,
  completedNoticesById,
  totalTerminalSessions,
  totalRunningTerminals,
  isComposingNew,
  search,
  loading,
  onSearchChange,
  onSelect,
  onQuickNewChat,
  onTogglePin,
  onToggleArchive,
  onRequestDelete,
  onExitArchived,
  onToggleTerminalsOnly,
  onToggleHideWorkflowSessions,
  onOpenSessionTerminal,
  onDismissTurn,
  onExpandSidebar,
  onCollapse,
}: SessionListProps) {
  const { locale, t } = useI18n();
  const inputRef = useRef<HTMLInputElement>(null);
  const visibleDrafts = archivedOnly ? [] : draftTurns;

  const renderTerminalBadge = (
    targetKey: string,
    stats: SessionTerminalStats | undefined
  ) => {
    if (!stats || stats.total === 0) return null;
    const hasRunning = stats.running > 0;
    const header = hasRunning
      ? t("sessionList.terminalTooltipHeader", {
          total: stats.total,
          running: stats.running,
        })
      : t("sessionList.terminalTooltipExited", { total: stats.total });
    const visibleTabs = stats.tabs.slice(0, 6);
    const extraCount = stats.tabs.length - visibleTabs.length;

    const tipContent = (
      <div className="min-w-[210px] max-w-[260px] space-y-1.5 py-0.5">
        <div className="flex items-center justify-between gap-2 text-caption font-medium text-zinc-100">
          <span>{header}</span>
        </div>
        {visibleTabs.length > 0 && (
          <div className="space-y-1 border-t border-zinc-800/90 pt-1.5">
            {visibleTabs.map((tab) => {
              const tabRunning =
                tab.status === "running" || tab.status === "starting";
              return (
                <div
                  key={tab.id}
                  className="flex items-center justify-between gap-2 text-micro"
                >
                  <span className="flex min-w-0 items-center gap-1.5 text-zinc-200">
                    <span
                      className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                        tabRunning ? "bg-emerald-400" : "bg-zinc-500"
                      }`}
                    />
                    <span className="truncate font-mono">{tab.label}</span>
                  </span>
                  <span className="shrink-0 text-zinc-500">
                    {tabRunning
                      ? shortDirName(tab.cwd)
                      : t("sessionList.terminalStatusExited")}
                  </span>
                </div>
              );
            })}
            {extraCount > 0 && (
              <div className="text-micro text-zinc-500">+{extraCount}</div>
            )}
          </div>
        )}
        <div className="border-t border-zinc-800/90 pt-1 text-micro text-zinc-500">
          {t("sessionList.terminalTooltipClickHint")}
        </div>
      </div>
    );

    return (
      <Tooltip content={tipContent} side="bottom">
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            onOpenSessionTerminal(targetKey);
          }}
          className={`inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 text-micro font-medium transition ${
            hasRunning
              ? "border-emerald-500/35 bg-emerald-500/15 text-emerald-300 hover:bg-emerald-500/25"
              : "border-zinc-700/70 bg-zinc-800/70 text-zinc-400 hover:bg-zinc-700/70 hover:text-zinc-200"
          }`}
        >
          <Terminal className="h-2.5 w-2.5 shrink-0" />
          <span>{stats.total}</span>
          {hasRunning && (
            <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-emerald-400" />
          )}
        </button>
      </Tooltip>
    );
  };
  const selectedWsName = selectedWorkspace
    ? pathBasename(selectedWorkspace)
    : null;
  const quickNewTitle =
    selectedSource && selectedWsName
      ? t("sessionList.quickNewBoth", {
          cli: SOURCE_META[selectedSource].label,
          workspace: selectedWsName,
        })
      : selectedWsName
      ? t("sessionList.quickNewWorkspace", { workspace: selectedWsName })
      : selectedSource
      ? t("sessionList.quickNewCli", {
          cli: SOURCE_META[selectedSource].label,
        })
      : t("sessionList.quickNewDefault");

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        inputRef.current?.focus();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  return (
    <section
      style={{ width }}
      className="session-list-pane flex h-full shrink-0 flex-col border-r border-zinc-800/80"
    >
      {/* Search header + quick new chat + collapse controls */}
      <div
        {...titlebarDragProps}
        className={`flex h-12 shrink-0 items-center gap-1.5 border-b border-zinc-800/60 pr-2.5 ${
          sidebarCollapsed ? "pl-[max(var(--inset-traffic),12px)]" : "pl-3"
        }`}
      >
        {sidebarCollapsed && (
          <Tooltip content={t("layout.expandSidebar")} shortcut="⌘B">
            <button
              type="button"
              onClick={onExpandSidebar}
              className="btn-icon shrink-0"
            >
              <PanelLeftOpen className="h-3.5 w-3.5" />
            </button>
          </Tooltip>
        )}
        <div className="relative flex min-w-0 flex-1 items-center">
          <Search className="pointer-events-none absolute left-2.5 h-3.5 w-3.5 text-zinc-500" />
          <input
            ref={inputRef}
            type="text"
            value={search}
            onChange={(e) => onSearchChange(e.target.value)}
            placeholder={t("sessionList.searchPlaceholder")}
            className="h-7 w-full rounded-lg border border-transparent bg-zinc-800/60 py-0 pl-8 pr-7 text-xs text-zinc-100 placeholder-zinc-500 outline-none transition focus:border-indigo-500/60 focus:ring-1 focus:ring-indigo-500/40"
          />
          {search && (
            <button
              onClick={() => onSearchChange("")}
              className="absolute right-2 rounded p-0.5 text-zinc-500 hover:text-zinc-200"
            >
              <X className="h-3 w-3" />
            </button>
          )}
        </div>
        {(totalTerminalSessions > 0 || terminalsOnly) && (
          <Tooltip content={t("sessionList.terminalsFilterTooltip")}>
            <button
              type="button"
              onClick={() => onToggleTerminalsOnly(!terminalsOnly)}
              className={`flex h-7 shrink-0 items-center gap-1 rounded-lg border px-1.5 transition ${
                terminalsOnly
                  ? "border-emerald-500/60 bg-emerald-500/20 text-emerald-300"
                  : "border-zinc-800 bg-zinc-900/90 text-zinc-300 hover:border-zinc-700 hover:bg-zinc-800 hover:text-zinc-100"
              }`}
            >
              <Terminal className="h-3 w-3 shrink-0" />
              <span className="text-micro font-semibold">
                {totalTerminalSessions}
              </span>
              {totalRunningTerminals > 0 && (
                <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-emerald-400" />
              )}
            </button>
          </Tooltip>
        )}
        <Tooltip content={t("sessionList.hideWorkflowTooltip")}>
          <button
            type="button"
            onClick={() => onToggleHideWorkflowSessions(!hideWorkflowSessions)}
            className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border transition ${
              hideWorkflowSessions
                ? "border-indigo-500/60 bg-indigo-500/20 text-indigo-300"
                : "border-zinc-800 bg-zinc-900/90 text-zinc-400 hover:border-zinc-700 hover:bg-zinc-800 hover:text-zinc-100"
            }`}
          >
            <Workflow className="h-3.5 w-3.5" />
          </button>
        </Tooltip>
        <Tooltip content={quickNewTitle}>
          <button
            type="button"
            onClick={onQuickNewChat}
            className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border transition ${
              isComposingNew
                ? "border-indigo-500/70 bg-indigo-500/25 text-indigo-200"
                : selectedWorkspace
                ? "border-indigo-500/40 bg-indigo-500/15 text-indigo-300 hover:border-indigo-400/60 hover:bg-indigo-500/25 hover:text-indigo-100"
                : "border-zinc-800 bg-zinc-900/90 text-zinc-400 hover:border-zinc-700 hover:bg-zinc-800 hover:text-zinc-100"
            }`}
          >
            <SquarePen className="h-3.5 w-3.5" />
          </button>
        </Tooltip>
        <span className="mx-0.5 h-4 w-px shrink-0 bg-zinc-800/80" />
        <Tooltip content={t("layout.collapseSessionList")} shortcut="⌘⇧B">
          <button
            type="button"
            onClick={onCollapse}
            className="btn-icon shrink-0"
          >
            <PanelLeftClose className="h-3.5 w-3.5" />
          </button>
        </Tooltip>
      </div>

      {/* Archived view indicator banner */}
      {archivedOnly && (
        <div className="flex shrink-0 items-center justify-between border-b border-zinc-800/60 bg-zinc-900/65 px-3.5 py-1.5 text-caption">
          <span className="inline-flex items-center gap-1.5 font-medium text-zinc-300">
            <Archive className="h-3 w-3 text-indigo-400" />
            {t("sessionList.archivedBanner")}
            <span className="text-zinc-500">({sessions.length})</span>
          </span>
          <button
            type="button"
            onClick={onExitArchived}
            className="text-indigo-400 transition hover:text-indigo-300 hover:underline"
          >
            {t("sessionList.exitArchived")}
          </button>
        </div>
      )}

      {/* Terminals-only view indicator banner */}
      {terminalsOnly && (
        <div className="flex shrink-0 items-center justify-between border-b border-zinc-800/60 bg-zinc-900/65 px-3.5 py-1.5 text-caption">
          <span className="inline-flex items-center gap-1.5 font-medium text-zinc-300">
            <Terminal className="h-3 w-3 text-emerald-400" />
            {t("sessionList.terminalsBanner")}
            <span className="text-zinc-500">
              ({sessions.length + visibleDrafts.length})
            </span>
          </span>
          <button
            type="button"
            onClick={() => onToggleTerminalsOnly(false)}
            className="text-emerald-400 transition hover:text-emerald-300 hover:underline"
          >
            {t("sessionList.exitTerminals")}
          </button>
        </div>
      )}

      {/* List */}
      <div className="flex-1 space-y-1.5 overflow-y-auto p-2.5">
        {/* In-flight brand-new conversations */}
        {visibleDrafts.map((turn) => {
          const meta = SOURCE_META[turn.source];
          const active = selectedKey === turn.key;
          return (
            <div
              key={turn.key}
              onClick={() => onSelect(turn.key)}
              className={`group cursor-pointer rounded-xl px-3 py-2.5 text-left transition ${
                active ? "bg-zinc-800/80" : "bg-indigo-950/15 hover:bg-zinc-900/70"
              }`}
            >
              <div className="mb-1 flex items-center justify-between gap-2">
                <div className="flex items-center gap-1.5">
                  <span
                    className={`inline-flex items-center rounded-md border px-1.5 py-0.5 text-micro font-semibold ${meta.badgeClass}`}
                  >
                    {meta.short}
                  </span>
                  {turn.status === "running" ? (
                    <span className="inline-flex items-center gap-1 rounded bg-emerald-500/15 px-1.5 py-0.5 text-micro font-medium text-emerald-400">
                      <Loader2 className="h-2.5 w-2.5 animate-spin" />
                      {t("sessionList.statusCreating")}
                    </span>
                  ) : turn.status === "error" ? (
                    <span className="rounded bg-rose-500/15 px-1.5 py-0.5 text-micro text-rose-400">
                      {t("sessionList.statusError")}
                    </span>
                  ) : (
                    <span className="rounded bg-zinc-800 px-1.5 py-0.5 text-micro text-zinc-400">
                      {t("sessionList.statusNew")}
                    </span>
                  )}
                  {renderTerminalBadge(
                    turn.key,
                    terminalStatsBySession[turn.key] ??
                      (turn.resolvedSessionId
                        ? terminalStatsBySession[turn.resolvedSessionId]
                        : undefined)
                  )}
                </div>
                {turn.status !== "running" ? (
                  <button
                    onClick={(e) => {
                      e.stopPropagation();
                      onDismissTurn(turn.key);
                    }}
                    title={t("sessionList.dismissDraft")}
                    className="rounded p-0.5 text-zinc-500 hover:bg-zinc-800 hover:text-zinc-100"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                ) : (
                  <span className="text-caption text-zinc-500">
                    {t("common.justNow")}
                  </span>
                )}
              </div>
              <h3
                style={{ fontSize: "calc(var(--hub-font-size) - 0.5px)" }}
                className="line-clamp-1 font-medium text-zinc-100"
              >
                {turn.prompt}
              </h3>
            </div>
          );
        })}

        {loading && sessions.length === 0 && visibleDrafts.length === 0 ? (
          <div className="flex h-40 items-center justify-center text-xs text-zinc-500">
            {t("sessionList.loading")}
          </div>
        ) : sessions.length === 0 && visibleDrafts.length === 0 ? (
          <div className="flex h-48 flex-col items-center justify-center gap-2.5 px-6 text-center text-xs text-zinc-500">
            {terminalsOnly ? (
              <Terminal className="h-6 w-6 text-zinc-700" />
            ) : archivedOnly ? (
              <Archive className="h-6 w-6 text-zinc-700" />
            ) : (
              <MessageSquare className="h-6 w-6 text-zinc-700" />
            )}
            <p>
              {terminalsOnly
                ? t("sessionList.emptyTerminals")
                : archivedOnly
                ? search
                  ? t("sessionList.emptyArchivedSearch")
                  : t("sessionList.emptyArchived")
                : search
                ? t("sessionList.emptySearch")
                : selectedWsName
                ? t("sessionList.emptyWorkspace", { workspace: selectedWsName })
                : t("sessionList.emptyDefault")}
            </p>
            {terminalsOnly && (
              <button
                type="button"
                onClick={() => onToggleTerminalsOnly(false)}
                className="inline-flex items-center gap-1 rounded-lg bg-zinc-800 px-3 py-1.5 text-caption font-medium text-zinc-200 transition hover:bg-zinc-700"
              >
                {t("sessionList.exitTerminals")}
              </button>
            )}
            {!terminalsOnly && !archivedOnly && !search && selectedWorkspace && (
              <button
                type="button"
                onClick={onQuickNewChat}
                className="inline-flex items-center gap-1 rounded-lg bg-indigo-500/90 px-3 py-1.5 text-caption font-medium text-white transition hover:bg-indigo-400"
              >
                <Plus className="h-3.5 w-3.5" />
                {t("sessionList.newInProject")}
              </button>
            )}
          </div>
        ) : (
          sessions.map((session) => {
            const meta = SOURCE_META[session.source];
            const active =
              session.id === selectedKey ||
              (activeTurnResolvedId !== null &&
                session.id === activeTurnResolvedId);
            const isRunning = runningSessionIds.has(session.id);
            const completedNotice = !isRunning
              ? completedNoticesById[session.id]
              : undefined;
            const tok = totalTokens(session.usage);
            const wsName = session.workspacePath
              ? pathBasename(session.workspacePath)
              : null;

            return (
              <div
                key={session.id}
                onClick={() => onSelect(session.id)}
                className={`session-card group cursor-pointer rounded-xl px-3 py-2.5 text-left transition ${
                  active
                    ? "session-card-active"
                    : completedNotice?.unread
                    ? completedNotice.status === "error"
                      ? "ring-1 ring-rose-500/30 hover:bg-zinc-800/50"
                      : "ring-1 ring-emerald-500/30 hover:bg-zinc-800/50"
                    : "hover:bg-zinc-800/50"
                }`}
              >
                <div className="mb-1 flex items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5">
                    <span
                      className={`inline-flex items-center rounded-md border px-1.5 py-0.5 text-micro font-semibold tracking-wide ${meta.badgeClass}`}
                    >
                      {meta.short}
                    </span>
                    {isRunning ? (
                      <span className="inline-flex items-center gap-1 rounded bg-emerald-500/15 px-1.5 py-0.5 text-micro font-medium text-emerald-400">
                        <Loader2 className="h-2.5 w-2.5 animate-spin" />
                        {t("sessionList.statusRunning")}
                      </span>
                    ) : completedNotice?.status === "done" ? (
                      <span className="inline-flex items-center gap-1 rounded bg-emerald-500/15 px-1.5 py-0.5 text-micro font-medium text-emerald-400">
                        <CheckCircle2 className="h-2.5 w-2.5" />
                        {t("sessionList.statusCompleted")}
                      </span>
                    ) : completedNotice?.status === "error" ? (
                      <span className="inline-flex items-center gap-1 rounded bg-rose-500/15 px-1.5 py-0.5 text-micro font-medium text-rose-400">
                        <AlertCircle className="h-2.5 w-2.5" />
                        {t("sessionList.statusError")}
                      </span>
                    ) : null}
                    {session.isWorktreeSession ? (
                      <span
                        title={session.gitBranch || t("sessionList.worktreeBadge")}
                        className="inline-flex items-center gap-0.5 rounded bg-cyan-500/15 px-1.5 py-0.5 text-micro font-medium text-cyan-300"
                      >
                        <GitFork className="h-2.5 w-2.5" />
                        {t("sessionList.worktreeBadge")}
                      </span>
                    ) : session.workflowRunId ? (
                      <span className="inline-flex items-center gap-0.5 rounded bg-indigo-500/15 px-1.5 py-0.5 text-micro font-medium text-indigo-300">
                        <Workflow className="h-2.5 w-2.5" />
                        {t("sessionList.workflowBadge")}
                      </span>
                    ) : null}
                    {renderTerminalBadge(
                      session.id,
                      terminalStatsBySession[session.id]
                    )}
                  </div>
                  <div className="flex items-center gap-1">
                    {!session.archived && (
                      <button
                        onClick={(e) => {
                          e.stopPropagation();
                          onTogglePin(session.id);
                        }}
                        title={
                          session.pinned
                            ? t("sessionList.unpin")
                            : t("sessionList.pin")
                        }
                        className={`rounded p-0.5 transition ${
                          session.pinned
                            ? "text-amber-400"
                            : "text-zinc-600 opacity-0 group-hover:opacity-100 hover:text-zinc-300"
                        }`}
                      >
                        <Pin
                          className={`h-3 w-3 ${session.pinned ? "fill-current" : ""}`}
                        />
                      </button>
                    )}
                    <button
                      onClick={(e) => {
                        e.stopPropagation();
                        onToggleArchive(session.id);
                      }}
                      title={
                        session.archived
                          ? t("sessionList.unarchive")
                          : t("sessionList.archive")
                      }
                      className={`rounded p-0.5 transition ${
                        session.archived
                          ? "text-indigo-400 opacity-80 hover:text-indigo-300 hover:opacity-100"
                          : "text-zinc-600 opacity-0 group-hover:opacity-100 hover:text-zinc-300"
                      }`}
                    >
                      {session.archived ? (
                        <ArchiveRestore className="h-3 w-3" />
                      ) : (
                        <Archive className="h-3 w-3" />
                      )}
                    </button>
                    {session.archived && (
                      <button
                        onClick={(e) => {
                          e.stopPropagation();
                          onRequestDelete(session);
                        }}
                        title={t("sessionList.delete")}
                        className="rounded p-0.5 text-zinc-500 opacity-75 transition hover:bg-rose-500/15 hover:text-rose-400 hover:opacity-100"
                      >
                        <Trash2 className="h-3 w-3" />
                      </button>
                    )}
                    <span className="text-caption text-zinc-500">
                      {formatRelativeTime(session.updatedAt, locale)}
                    </span>
                  </div>
                </div>

                <h3
                  style={{ fontSize: "calc(var(--hub-font-size) - 0.5px)" }}
                  className="line-clamp-1 font-medium text-zinc-100"
                >
                  {session.title}
                </h3>

                {session.preview && session.preview !== session.title && (
                  <p
                    style={{ fontSize: "calc(var(--hub-font-size) - 2px)" }}
                    className="mt-1 line-clamp-2 leading-relaxed text-zinc-400"
                  >
                    {session.preview}
                  </p>
                )}

                <div className="mt-1.5 flex flex-wrap items-center gap-1.5 text-micro text-zinc-500">
                  {wsName && (
                    <span className="max-w-[110px] truncate rounded bg-zinc-900 px-1.5 py-0.5 text-zinc-400">
                      {wsName}
                    </span>
                  )}
                  <span>
                    {t("sessionList.messageCount", {
                      count: session.messageCount,
                    })}
                  </span>
                  {tok > 0 && (
                    <span className="inline-flex items-center gap-0.5 text-zinc-400">
                      <Sparkles className="h-2.5 w-2.5 text-zinc-500" />
                      {formatTokens(tok)}
                    </span>
                  )}
                </div>
              </div>
            );
          })
        )}
      </div>
    </section>
  );
}
