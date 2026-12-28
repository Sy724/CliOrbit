import { lazy, Suspense, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  FileCode2,
  FileDiff,
  FolderOpen,
  ListFilter,
  Maximize2,
  Minimize2,
  PanelRight,
  Plus,
  Search,
  Terminal as TerminalIcon,
  X,
} from "lucide-react";
import { useI18n } from "../i18n";
import { titlebarDragProps } from "../windowDrag";
import { ResizeHandle } from "./ResizeHandle";
import { SummaryCard } from "./SummaryCard";
import { Tooltip } from "./Tooltip";
import type { FilePreviewTarget } from "./MarkdownRenderer";

const ChangesTabView = lazy(() =>
  import("./ChangesTabView").then((m) => ({ default: m.ChangesTabView }))
);
const FilePreviewTabView = lazy(() =>
  import("./FilePreviewTabView").then((m) => ({ default: m.FilePreviewTabView }))
);
import type { SessionTerminalStats } from "./TerminalPanel";
import type { ConversationTurn } from "../turnChanges";
import type {
  GitStatusReport,
  RightPanelMode,
  TouchedFile,
  WorkspaceTabItem,
  WorkspaceTabKind,
} from "../types";

interface WorkspaceTabDrawerProps {
  mode: RightPanelMode;
  maximized: boolean;
  tabs: WorkspaceTabItem[];
  activeTabId: string | null;
  workspacePath: string | null;
  inferredProjectRoot: string | null;
  gitInfo: GitStatusReport | null;
  loadingGit: boolean;
  touchedFiles: TouchedFile[];
  turns: ConversationTurn[];
  terminalStats: SessionTerminalStats;
  maxWidth: number;
  drawerWidth: number;
  drawerPreviewWidth: number;
  previewFontSize?: number;
  terminalHost: ReactNode;
  onToggleSummary: () => void;
  onToggleTabs: () => void;
  onToggleMaximize: () => void;
  onSelectTab: (tabId: string) => void;
  onCloseTab: (tabId: string) => void;
  onCreateTab: (kind: WorkspaceTabKind) => void;
  onSwitchTabKind: (tabId: string, kind: WorkspaceTabKind) => void;
  onOpenChangesTab: () => void;
  onOpenNewFileTab: (target: FilePreviewTarget) => void;
  onUpdateFileTab: (tabId: string, target: FilePreviewTarget) => void;
  onRenameTerminalTab: (terminalId: string, title: string) => void;
  onRefreshGit: () => void;
  onChangeDrawerWidth: (width: number) => void;
  onChangeDrawerPreviewWidth: (width: number) => void;
  onNotify: (msg: string) => void;
}

export function WorkspaceTabDrawer({
  mode,
  maximized,
  tabs,
  activeTabId,
  workspacePath,
  inferredProjectRoot,
  gitInfo,
  loadingGit,
  touchedFiles,
  turns,
  terminalStats,
  maxWidth,
  drawerWidth,
  drawerPreviewWidth,
  previewFontSize = 13,
  terminalHost,
  onToggleSummary,
  onToggleTabs,
  onToggleMaximize,
  onSelectTab,
  onCloseTab,
  onCreateTab,
  onSwitchTabKind,
  onOpenChangesTab,
  onOpenNewFileTab,
  onUpdateFileTab,
  onRenameTerminalTab,
  onRefreshGit,
  onChangeDrawerWidth,
  onChangeDrawerPreviewWidth,
  onNotify,
}: WorkspaceTabDrawerProps) {
  const { t } = useI18n();
  const [launcherQuery, setLauncherQuery] = useState("");
  const [editingTabId, setEditingTabId] = useState<string | null>(null);
  const [editingTitle, setEditingTitle] = useState("");
  const dragStartWidthRef = useRef(0);

  const activeTab = useMemo(() => {
    if (!activeTabId) return tabs[0] ?? null;
    return tabs.find((item) => item.id === activeTabId) ?? tabs[0] ?? null;
  }, [tabs, activeTabId]);

  useEffect(() => {
    setLauncherQuery("");
  }, [activeTab?.id]);

  const effectiveRoot = gitInfo?.repoRoot ?? inferredProjectRoot ?? workspacePath;

  const launcherFiles = useMemo(() => {
    const q = launcherQuery.trim().toLowerCase();
    const seen = new Set<string>();
    const results: { label: string; fullPath: string; badge?: string }[] = [];

    const push = (fullPath: string, badge?: string) => {
      if (!fullPath || seen.has(fullPath)) return;
      const parts = fullPath.split("/").filter(Boolean);
      const label =
        effectiveRoot && fullPath.startsWith(effectiveRoot)
          ? fullPath.slice(effectiveRoot.length).replace(/^\/+/, "") ||
            parts[parts.length - 1] ||
            fullPath
          : parts.slice(-2).join("/") || fullPath;
      if (q && !label.toLowerCase().includes(q) && !fullPath.toLowerCase().includes(q)) {
        return;
      }
      seen.add(fullPath);
      results.push({ label, fullPath, badge });
    };

    if (gitInfo?.isRepo && gitInfo.repoRoot) {
      for (const f of gitInfo.files) {
        const abs = f.path.startsWith("/")
          ? f.path
          : `${gitInfo.repoRoot.replace(/\/+$/, "")}/${f.path}`;
        push(abs, f.status);
      }
    }
    for (const tf of touchedFiles) {
      push(tf.path);
    }
    return results.slice(0, 12);
  }, [launcherQuery, gitInfo, touchedFiles, effectiveRoot]);

  const tabDisplayTitle = (item: WorkspaceTabItem): string => {
    if (item.kind === "file") {
      if (item.filePath) {
        return item.filePath.split("/").filter(Boolean).pop() ?? item.title;
      }
      return t("panel.tabFiles");
    }
    if (item.kind === "terminal" && item.terminalId) {
      const found = terminalStats.tabs.find((st) => st.id === item.terminalId);
      if (found?.label) return found.label;
    }
    if (item.kind === "changes") return t("panel.tabChanges");
    if (item.kind === "terminal") return t("panel.tabTerminal");
    return t("panel.newTab");
  };

  const tabIcon = (item: WorkspaceTabItem) => {
    if (item.kind === "file") {
      return item.filePath ? (
        <FileCode2 className="h-3.5 w-3.5 shrink-0 text-zinc-400" />
      ) : (
        <FolderOpen className="h-3.5 w-3.5 shrink-0 text-zinc-400" />
      );
    }
    if (item.kind === "changes") {
      return <FileDiff className="h-3.5 w-3.5 shrink-0 text-zinc-400" />;
    }
    if (item.kind === "terminal") {
      const found = item.terminalId
        ? terminalStats.tabs.find((st) => st.id === item.terminalId)
        : undefined;
      const running =
        found?.status === "running" || found?.status === "starting";
      return (
        <span className="inline-flex shrink-0 items-center gap-1">
          <TerminalIcon className="h-3.5 w-3.5 text-zinc-400" />
          {found && (
            <span
              className={`h-1.5 w-1.5 rounded-full ${
                running ? "bg-emerald-400" : "bg-zinc-500"
              }`}
            />
          )}
        </span>
      );
    }
    return <Plus className="h-3.5 w-3.5 shrink-0 text-zinc-400" />;
  };

  // Always keep terminalHost at a single stable React tree position so PTYs stay alive
  // across closed / summary / tabs transitions (and maximized toggles).
  const isClosed = mode === "closed";
  const isSummary = mode === "summary";
  const isTabs = mode === "tabs";
  const showTerminal = isTabs && activeTab?.kind === "terminal";

  const summaryWidth = Math.max(
    260,
    Math.min(460, Math.min(maxWidth, drawerWidth))
  );
  const safeMax = Math.max(360, Math.floor(maxWidth));
  const tabsWidth = Math.min(safeMax, Math.max(420, drawerPreviewWidth));
  const hasGitChanges =
    Boolean(gitInfo?.isRepo) &&
    ((gitInfo?.files.length ?? 0) > 0 ||
      (gitInfo?.totalAdditions ?? 0) > 0 ||
      (gitInfo?.totalDeletions ?? 0) > 0);

  return (
    <div
      className={
        isClosed
          ? "hidden"
          : isTabs && maximized
            ? "flex h-full min-w-0 flex-1"
            : "flex h-full shrink-0"
      }
    >
      {isSummary && (
        <ResizeHandle
          title={t("layout.resizeTooltip")}
          onDragStart={() => {
            dragStartWidthRef.current = summaryWidth;
          }}
          onDragMove={(dx) => {
            const next = Math.round(
              Math.max(260, Math.min(460, dragStartWidthRef.current - dx))
            );
            onChangeDrawerWidth(next);
          }}
          onReset={() => onChangeDrawerWidth(320)}
        />
      )}
      {isTabs && !maximized && (
        <ResizeHandle
          title={t("layout.resizeTooltip")}
          onDragStart={() => {
            dragStartWidthRef.current = tabsWidth;
          }}
          onDragMove={(dx) => {
            const next = Math.round(
              Math.max(420, Math.min(safeMax, dragStartWidthRef.current - dx))
            );
            onChangeDrawerPreviewWidth(next);
          }}
          onReset={() => onChangeDrawerPreviewWidth(Math.min(safeMax, 680))}
        />
      )}
      <aside
        style={
          isClosed
            ? undefined
            : isSummary
              ? { width: summaryWidth }
              : maximized
                ? undefined
                : { width: tabsWidth }
        }
        className={`drawer-pane flex h-full min-w-0 flex-col border-l border-zinc-800/80 ${
          isTabs && maximized ? "flex-1" : "shrink-0"
        }`}
      >
        {/* Summary header */}
        {isSummary && (
          <div
            {...titlebarDragProps}
            className="flex h-12 shrink-0 items-center justify-between border-b border-zinc-800/70 px-3.5"
          >
            <span className="text-xs font-semibold text-zinc-200">
              {t("panel.summary")}
            </span>
            <div className="flex shrink-0 items-center gap-1">
              <Tooltip content={t("panel.summaryTooltip")}>
                <button
                  type="button"
                  onClick={onToggleSummary}
                  className="inline-flex h-7 w-7 items-center justify-center rounded-md border border-zinc-700/80 bg-zinc-800/90 text-zinc-100 transition hover:bg-zinc-700"
                >
                  <ListFilter className="h-3.5 w-3.5" />
                </button>
              </Tooltip>
              <Tooltip content={t("panel.tabsTooltip")}>
                <button
                  type="button"
                  onClick={onToggleTabs}
                  className="inline-flex h-7 w-7 items-center justify-center rounded-md text-zinc-400 transition hover:bg-zinc-800/70 hover:text-zinc-100"
                >
                  <PanelRight className="h-3.5 w-3.5" />
                </button>
              </Tooltip>
            </div>
          </div>
        )}

        {/* Browser-style tab bar */}
        {isTabs && (
          <div
            {...titlebarDragProps}
            className="flex h-12 shrink-0 items-center justify-between gap-2 border-b border-zinc-800/70 px-2.5 select-none"
          >
          <div className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
            {tabs.map((item) => {
              const isActive = activeTab?.id === item.id;
              const isEditing =
                item.kind === "terminal" &&
                item.terminalId &&
                editingTabId === item.id;
              const label = tabDisplayTitle(item);
              return (
                <div
                  key={item.id}
                  onClick={() => onSelectTab(item.id)}
                  title={
                    item.kind === "terminal"
                      ? `${label} (${t("terminal.renameHint")})`
                      : label
                  }
                  className={`group flex h-7 max-w-[180px] shrink-0 cursor-pointer items-center gap-1.5 rounded-lg border px-2 text-xs transition ${
                    isActive
                      ? "border-zinc-700/90 bg-zinc-800/90 text-zinc-100"
                      : "border-transparent text-zinc-400 hover:bg-zinc-800/50 hover:text-zinc-200"
                  }`}
                >
                  {tabIcon(item)}
                  {isEditing ? (
                    <input
                      type="text"
                      value={editingTitle}
                      autoFocus
                      onFocus={(e) => e.currentTarget.select()}
                      onChange={(e) => setEditingTitle(e.target.value)}
                      onBlur={() => {
                        if (item.terminalId) {
                          onRenameTerminalTab(item.terminalId, editingTitle);
                        }
                        setEditingTabId(null);
                      }}
                      onClick={(e) => e.stopPropagation()}
                      onDoubleClick={(e) => e.stopPropagation()}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") {
                          e.preventDefault();
                          if (item.terminalId) {
                            onRenameTerminalTab(item.terminalId, editingTitle);
                          }
                          setEditingTabId(null);
                        } else if (e.key === "Escape") {
                          e.preventDefault();
                          setEditingTabId(null);
                        }
                      }}
                      className="w-24 rounded bg-zinc-900 px-1 py-0 text-caption text-zinc-100 outline-none ring-1 ring-indigo-500/70"
                    />
                  ) : (
                    <span
                      onDoubleClick={(e) => {
                        if (item.kind === "terminal" && item.terminalId) {
                          e.stopPropagation();
                          setEditingTabId(item.id);
                          setEditingTitle(label);
                        }
                      }}
                      className="truncate font-medium"
                    >
                      {label}
                    </span>
                  )}
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      onCloseTab(item.id);
                    }}
                    className="rounded p-0.5 text-zinc-500 opacity-60 transition hover:bg-zinc-700 hover:text-zinc-100 hover:opacity-100"
                  >
                    <X className="h-3 w-3" />
                  </button>
                </div>
              );
            })}

            <Tooltip content={t("panel.newTab")}>
              <button
                type="button"
                onClick={() => onCreateTab("new")}
                className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-zinc-400 transition hover:bg-zinc-800/70 hover:text-zinc-100"
              >
                <Plus className="h-3.5 w-3.5" />
              </button>
            </Tooltip>
          </div>

          <div className="flex shrink-0 items-center gap-1">
            <Tooltip
              content={maximized ? t("panel.restore") : t("panel.maximize")}
            >
              <button
                type="button"
                onClick={onToggleMaximize}
                className="inline-flex h-7 w-7 items-center justify-center rounded-md text-zinc-400 transition hover:bg-zinc-800/70 hover:text-zinc-100"
              >
                {maximized ? (
                  <Minimize2 className="h-3.5 w-3.5" />
                ) : (
                  <Maximize2 className="h-3.5 w-3.5" />
                )}
              </button>
            </Tooltip>
            <Tooltip content={t("panel.tabsTooltip")}>
              <button
                type="button"
                onClick={onToggleTabs}
                className="inline-flex h-7 w-7 items-center justify-center rounded-md border border-zinc-700/80 bg-zinc-800/90 text-zinc-100 transition hover:bg-zinc-700"
              >
                <PanelRight className="h-3.5 w-3.5" />
              </button>
            </Tooltip>
          </div>
          </div>
        )}

        {/* Active Drawer / Tab Content */}
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
          {isSummary && (
            <div className="flex-1 overflow-y-auto">
              <SummaryCard
                workspacePath={inferredProjectRoot ?? workspacePath}
                gitInfo={gitInfo}
                loadingGit={loadingGit}
                mode="panel"
                onRefreshGit={onRefreshGit}
                onOpenChangesTab={onOpenChangesTab}
                onNotify={onNotify}
              />
            </div>
          )}

          {isTabs && activeTab?.kind === "new" && (
            <div className="flex flex-1 flex-col items-center justify-center overflow-y-auto px-8 py-10">
              <div className="w-full max-w-md space-y-7">
                <div className="relative">
                  <Search className="pointer-events-none absolute top-1/2 left-3.5 h-4 w-4 -translate-y-1/2 text-zinc-500" />
                  <input
                    type="text"
                    value={launcherQuery}
                    onChange={(e) => setLauncherQuery(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.preventDefault();
                        if (launcherFiles[0]) {
                          onOpenNewFileTab({
                            path: launcherFiles[0].fullPath,
                          });
                        } else {
                          onSwitchTabKind(activeTab.id, "file");
                        }
                      }
                    }}
                    placeholder={t("panel.launcherSearchPlaceholder")}
                    className="h-10 w-full rounded-full border border-zinc-700/70 bg-zinc-900/75 pl-10 pr-4 text-xs text-zinc-100 placeholder-zinc-500 outline-none transition focus:border-indigo-500/60 focus:ring-1 focus:ring-indigo-500/30"
                  />
                  {launcherQuery.trim().length > 0 && launcherFiles.length > 0 && (
                    <div className="popover-surface absolute right-0 left-0 top-full z-20 mt-2 max-h-60 space-y-0.5 overflow-y-auto rounded-xl border border-zinc-700/80 bg-zinc-900/95 p-1.5 shadow-2xl">
                      {launcherFiles.map((item) => (
                        <button
                          key={item.fullPath}
                          type="button"
                          onClick={() =>
                            onOpenNewFileTab({ path: item.fullPath })
                          }
                          className="flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-caption text-zinc-200 transition hover:bg-zinc-800"
                        >
                          <span className="truncate font-mono">{item.label}</span>
                          {item.badge && (
                            <span className="shrink-0 rounded bg-zinc-800 px-1.5 py-0.5 font-mono text-micro text-zinc-400">
                              {item.badge}
                            </span>
                          )}
                        </button>
                      ))}
                    </div>
                  )}
                </div>

                <div className="space-y-3">
                  <div className="px-0.5 text-caption font-medium text-zinc-400">
                    {t("panel.launcherOpenSection")}
                  </div>
                  <div className="grid grid-cols-3 gap-2.5">
                    <button
                      type="button"
                      onClick={() => onSwitchTabKind(activeTab.id, "file")}
                      className="flex flex-col items-start gap-3 rounded-xl border border-zinc-800/90 bg-zinc-900/65 p-3.5 text-left transition hover:border-zinc-700 hover:bg-zinc-800/75"
                    >
                      <FolderOpen className="h-4 w-4 text-zinc-300" />
                      <span className="text-xs font-medium text-zinc-100">
                        {t("panel.tabFiles")}
                      </span>
                    </button>

                    <button
                      type="button"
                      onClick={() => onSwitchTabKind(activeTab.id, "changes")}
                      className="flex flex-col items-start gap-3 rounded-xl border border-zinc-800/90 bg-zinc-900/65 p-3.5 text-left transition hover:border-zinc-700 hover:bg-zinc-800/75"
                    >
                      <div className="flex w-full items-center justify-between gap-1">
                        <FileDiff className="h-4 w-4 text-zinc-300" />
                        {hasGitChanges && (
                          <span className="rounded bg-amber-500/15 px-1.5 py-0.5 font-mono text-micro text-amber-300">
                            {gitInfo?.files.length}
                          </span>
                        )}
                      </div>
                      <span className="text-xs font-medium text-zinc-100">
                        {t("panel.tabChanges")}
                      </span>
                    </button>

                    <button
                      type="button"
                      onClick={() => onSwitchTabKind(activeTab.id, "terminal")}
                      className="flex flex-col items-start gap-3 rounded-xl border border-zinc-800/90 bg-zinc-900/65 p-3.5 text-left transition hover:border-zinc-700 hover:bg-zinc-800/75"
                    >
                      <div className="flex w-full items-center justify-between gap-1">
                        <TerminalIcon className="h-4 w-4 text-zinc-300" />
                        {terminalStats.running > 0 && (
                          <span className="h-2 w-2 rounded-full bg-emerald-400" />
                        )}
                      </div>
                      <span className="text-xs font-medium text-zinc-100">
                        {t("panel.tabTerminal")}
                      </span>
                    </button>
                  </div>
                </div>
              </div>
            </div>
          )}

          {isTabs && activeTab?.kind === "changes" && (
            <Suspense
              fallback={
                <div className="flex flex-1 items-center justify-center text-xs text-zinc-500">
                  {t("common.loading")}
                </div>
              }
            >
              <ChangesTabView
                workspacePath={workspacePath}
                inferredProjectRoot={inferredProjectRoot}
                gitInfo={gitInfo}
                loadingGit={loadingGit}
                turns={turns}
                onRefreshGit={onRefreshGit}
                onOpenFile={onOpenNewFileTab}
                onNotify={onNotify}
              />
            </Suspense>
          )}

          {isTabs && activeTab?.kind === "file" && (
            <Suspense
              fallback={
                <div className="flex flex-1 items-center justify-center text-xs text-zinc-500">
                  {t("common.loading")}
                </div>
              }
            >
              <FilePreviewTabView
                key={`file-tab-${activeTab.id}`}
                filePath={activeTab.filePath}
                lineStart={activeTab.lineStart}
                lineEnd={activeTab.lineEnd}
                workspacePath={effectiveRoot}
                gitInfo={gitInfo}
                previewFontSize={previewFontSize}
                onSelectFileInTab={(target) => onUpdateFileTab(activeTab.id, target)}
                onOpenChangesTab={onOpenChangesTab}
                onRefreshGit={onRefreshGit}
                onNotify={onNotify}
              />
            </Suspense>
          )}

          {/* Persistently mounted terminal PTY host (hidden when closed, on summary, or on another tab kind) */}
          <div
            key="persistent-terminal-host"
            className={
              showTerminal
                ? "flex min-h-0 flex-1 flex-col overflow-hidden"
                : "hidden"
            }
          >
            {terminalHost}
          </div>
        </div>
      </aside>
    </div>
  );
}
