import { useEffect, useRef } from "react";
import {
  Archive,
  ArchiveRestore,
  Loader2,
  MessageSquare,
  PanelLeftClose,
  PanelLeftOpen,
  Pin,
  Plus,
  Search,
  Sparkles,
  SquarePen,
  Trash2,
  X,
} from "lucide-react";
import {
  formatRelativeTime,
  formatTokens,
  SOURCE_META,
  totalTokens,
} from "../api";
import { useI18n } from "../i18n";
import { Tooltip } from "./Tooltip";
import { handleTitlebarMouseDown } from "../windowDrag";
import type { ActiveChatTurn, CliSource, SessionSummary } from "../types";

interface SessionListProps {
  width: number;
  sidebarCollapsed: boolean;
  sessions: SessionSummary[];
  draftTurns: ActiveChatTurn[];
  runningSessionIds: Set<string>;
  selectedKey: string | null;
  selectedSource: CliSource | null;
  selectedWorkspace: string | null;
  archivedOnly: boolean;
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
  selectedSource,
  selectedWorkspace,
  archivedOnly,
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
  onDismissTurn,
  onExpandSidebar,
  onCollapse,
}: SessionListProps) {
  const { locale, t } = useI18n();
  const inputRef = useRef<HTMLInputElement>(null);
  const visibleDrafts = archivedOnly ? [] : draftTurns;
  const selectedWsName = selectedWorkspace
    ? selectedWorkspace.split("/").filter(Boolean).pop() ?? selectedWorkspace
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
      className="flex h-full shrink-0 flex-col border-r border-zinc-800/80 bg-zinc-950/40"
    >
      {/* Search header + quick new chat + collapse controls */}
      <div
        data-tauri-drag-region
        onMouseDown={handleTitlebarMouseDown}
        className={`flex h-12 shrink-0 items-center gap-1.5 border-b border-zinc-800/60 pr-2.5 ${
          sidebarCollapsed ? "pl-[84px]" : "pl-3"
        }`}
      >
        {sidebarCollapsed && (
          <Tooltip content={t("layout.expandSidebar")} shortcut="⌘B">
            <button
              type="button"
              onClick={onExpandSidebar}
              className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-zinc-800 bg-zinc-900/90 text-zinc-400 transition hover:border-zinc-700 hover:bg-zinc-800 hover:text-zinc-100"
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
            className="w-full rounded-lg border border-transparent bg-zinc-800/60 py-1.5 pl-8 pr-7 text-xs text-zinc-100 placeholder-zinc-500 outline-none transition focus:border-indigo-500/60 focus:ring-1 focus:ring-indigo-500/40"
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
        <Tooltip content={t("layout.collapseSessionList")} shortcut="⌘⇧B">
          <button
            type="button"
            onClick={onCollapse}
            className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-zinc-800 bg-zinc-900/90 text-zinc-400 transition hover:border-zinc-700 hover:bg-zinc-800 hover:text-zinc-100"
          >
            <PanelLeftClose className="h-3.5 w-3.5" />
          </button>
        </Tooltip>
      </div>

      {/* Archived view indicator banner */}
      {archivedOnly && (
        <div className="flex shrink-0 items-center justify-between border-b border-zinc-800/60 bg-zinc-900/65 px-3.5 py-1.5 text-[11px]">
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

      {/* List */}
      <div className="flex-1 space-y-0.5 overflow-y-auto p-2">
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
                    className={`inline-flex items-center rounded-md border px-1.5 py-0.5 text-[10px] font-semibold ${meta.badgeClass}`}
                  >
                    {meta.short}
                  </span>
                  {turn.status === "running" ? (
                    <span className="inline-flex items-center gap-1 rounded bg-emerald-500/15 px-1.5 py-0.5 text-[10px] font-medium text-emerald-400">
                      <Loader2 className="h-2.5 w-2.5 animate-spin" />
                      {t("sessionList.statusCreating")}
                    </span>
                  ) : turn.status === "error" ? (
                    <span className="rounded bg-rose-500/15 px-1.5 py-0.5 text-[10px] text-rose-400">
                      {t("sessionList.statusError")}
                    </span>
                  ) : (
                    <span className="rounded bg-zinc-800 px-1.5 py-0.5 text-[10px] text-zinc-400">
                      {t("sessionList.statusNew")}
                    </span>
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
                  <span className="text-[11px] text-zinc-500">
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
            {archivedOnly ? (
              <Archive className="h-6 w-6 text-zinc-700" />
            ) : (
              <MessageSquare className="h-6 w-6 text-zinc-700" />
            )}
            <p>
              {archivedOnly
                ? search
                  ? t("sessionList.emptyArchivedSearch")
                  : t("sessionList.emptyArchived")
                : search
                ? t("sessionList.emptySearch")
                : selectedWsName
                ? t("sessionList.emptyWorkspace", { workspace: selectedWsName })
                : t("sessionList.emptyDefault")}
            </p>
            {!archivedOnly && !search && selectedWorkspace && (
              <button
                type="button"
                onClick={onQuickNewChat}
                className="inline-flex items-center gap-1 rounded-lg bg-indigo-500/90 px-3 py-1.5 text-[11.5px] font-medium text-white transition hover:bg-indigo-400"
              >
                <Plus className="h-3.5 w-3.5" />
                {t("sessionList.newInProject")}
              </button>
            )}
          </div>
        ) : (
          sessions.map((session) => {
            const meta = SOURCE_META[session.source];
            const active = session.id === selectedKey;
            const isRunning = runningSessionIds.has(session.id);
            const tok = totalTokens(session.usage);
            const wsName = session.workspacePath
              ? session.workspacePath.split("/").filter(Boolean).pop()
              : null;

            return (
              <div
                key={session.id}
                onClick={() => onSelect(session.id)}
                className={`group cursor-pointer rounded-xl px-3 py-2.5 text-left transition ${
                  active ? "bg-indigo-500/20 shadow-xs" : "hover:bg-zinc-800/50"
                }`}
              >
                <div className="mb-1 flex items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5">
                    <span
                      className={`inline-flex items-center rounded-md border px-1.5 py-0.5 text-[10px] font-semibold tracking-wide ${meta.badgeClass}`}
                    >
                      {meta.short}
                    </span>
                    {isRunning && (
                      <span className="inline-flex items-center gap-1 rounded bg-emerald-500/15 px-1.5 py-0.5 text-[10px] font-medium text-emerald-400">
                        <Loader2 className="h-2.5 w-2.5 animate-spin" />
                        {t("sessionList.statusRunning")}
                      </span>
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
                    <span className="text-[11px] text-zinc-500">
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

                <div className="mt-2 flex flex-wrap items-center gap-1.5 text-[10.5px] text-zinc-500">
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
