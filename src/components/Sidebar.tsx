import {
  Archive,
  Cpu,
  FolderGit2,
  FolderPlus,
  Layers,
  Loader2,
  Orbit,
  PanelLeftClose,
  Pin,
  Plus,
  RotateCw,
  Settings,
  Sparkles,
  Terminal,
  X,
} from "lucide-react";
import { SOURCE_META } from "../api";
import { useI18n } from "../i18n";
import { normalizeWorkspacePath } from "../utils/path";
import { Tooltip } from "./Tooltip";
import { titlebarDragProps } from "../windowDrag";
import type {
  CliSource,
  DetectedCli,
  UpdateStage,
  WorkspaceActivity,
  WorkspaceStat,
} from "../types";

export type ActiveTab = "sessions" | "workflows" | "analytics";

interface SidebarProps {
  activeTab: ActiveTab;
  clis: DetectedCli[];
  workspaces: WorkspaceStat[];
  customOnlyWorkspaces: Set<string>;
  selectedSource: CliSource | null;
  selectedWorkspace: string | null;
  pinnedOnly: boolean;
  archivedOnly: boolean;
  archivedCount: number;
  terminalsOnly: boolean;
  terminalSessionCount: number;
  runningTerminalCount: number;
  workspaceActivityByPath: Record<string, WorkspaceActivity>;
  syncing: boolean;
  runningCount: number;
  activeWorkflowCount?: number;
  waitingWorkflowCount?: number;
  totalSessions: number;
  updateAvailableCount: number;
  updateStage: UpdateStage;
  onChangeTab: (tab: ActiveTab) => void;
  onSelectSource: (source: CliSource | null) => void;
  onSelectWorkspace: (workspace: string | null) => void;
  onAddWorkspace: () => void;
  onRemoveWorkspace: (workspacePath: string) => void;
  onTogglePinnedOnly: (val: boolean) => void;
  onToggleArchivedOnly: (val: boolean) => void;
  onToggleTerminalsOnly: (val: boolean) => void;
  onSync: () => void;
  onOpenCliModal: () => void;
  onOpenNewChat: () => void;
  onOpenSettings: () => void;
  onOpenUpdateModal: () => void;
  onCollapse: () => void;
}

export function Sidebar({
  activeTab,
  clis,
  workspaces,
  customOnlyWorkspaces,
  selectedSource,
  selectedWorkspace,
  pinnedOnly,
  archivedOnly,
  archivedCount,
  terminalsOnly,
  terminalSessionCount,
  runningTerminalCount,
  workspaceActivityByPath,
  runningCount,
  activeWorkflowCount = 0,
  waitingWorkflowCount = 0,
  totalSessions,
  updateAvailableCount,
  updateStage,
  onChangeTab,
  onSelectSource,
  onSelectWorkspace,
  onAddWorkspace,
  onRemoveWorkspace,
  onTogglePinnedOnly,
  onToggleArchivedOnly,
  onToggleTerminalsOnly,
  onOpenCliModal,
  onOpenNewChat,
  onOpenSettings,
  onOpenUpdateModal,
  onCollapse,
}: SidebarProps) {
  const { t } = useI18n();
  const trackedClis = clis.filter((c) => c.sessionSupported && c.source !== null);
  const installedCount = clis.filter((c) => c.installed).length;
  const isUpdateBuilding =
    updateStage === "syncing" ||
    updateStage === "deps" ||
    updateStage === "building";
  const isUpdateReady = updateStage === "ready";
  const showUpdateBanner =
    isUpdateReady || isUpdateBuilding || updateAvailableCount > 0;

  return (
    <aside className="flex h-full w-60 shrink-0 flex-col border-r border-zinc-800/80 bg-zinc-950/90 select-none">
      {/* macOS titlebar drag region: keep left area completely clear for traffic lights */}
      <div
        {...titlebarDragProps}
        className="flex h-12 shrink-0 items-center gap-2 pl-[max(var(--inset-traffic),12px)] pr-3"
      >
        <div className="flex h-6 w-6 shrink-0 items-center justify-center rounded-[8px] bg-gradient-to-b from-indigo-400 to-indigo-500 text-white shadow-sm">
          <Orbit className="h-3.5 w-3.5" />
        </div>
        <span className="flex-1 truncate text-[14px] font-semibold tracking-tight text-zinc-100">
          CliOrbit
        </span>
        <div className="flex items-center gap-0.5">
          <Tooltip content={t("layout.collapseSidebar")} shortcut="⌘B">
            <button
              type="button"
              onClick={onCollapse}
              className="btn-icon-ghost"
            >
              <PanelLeftClose className="h-3.5 w-3.5" />
            </button>
          </Tooltip>
        </div>
      </div>

      {/* Primary Action & View Switcher */}
      <div className="space-y-2 px-3 pt-1 pb-2">
        <button
          onClick={onOpenNewChat}
          className="flex h-8 w-full items-center justify-center gap-1.5 rounded-lg bg-indigo-500 text-xs font-medium text-white shadow-xs transition hover:bg-indigo-400"
        >
          <Plus className="h-3.5 w-3.5" />
          {t("sidebar.newChat")}
        </button>

        <div className="segmented-track grid grid-cols-3 gap-0.5 rounded-lg p-0.5">
          <button
            onClick={() => onChangeTab("sessions")}
            className={`flex items-center justify-center rounded-md py-1 text-caption font-medium transition ${
              activeTab === "sessions"
                ? "segmented-pill-active"
                : "text-zinc-400 hover:text-zinc-200"
            }`}
          >
            <span className="truncate">{t("sidebar.tabSessions")}</span>
          </button>
          <button
            onClick={() => onChangeTab("workflows")}
            className={`relative flex items-center justify-center rounded-md py-1 text-caption font-medium transition ${
              activeTab === "workflows"
                ? "segmented-pill-active"
                : "text-zinc-400 hover:text-zinc-200"
            }`}
          >
            <span className="truncate">{t("sidebar.tabWorkflows")}</span>
            {(activeWorkflowCount > 0 || waitingWorkflowCount > 0) && (
              <span
                className={`absolute top-1 right-1 h-1.5 w-1.5 rounded-full ${
                  waitingWorkflowCount > 0
                    ? "bg-amber-400"
                    : "animate-pulse bg-indigo-400"
                }`}
              />
            )}
          </button>
          <button
            onClick={() => onChangeTab("analytics")}
            className={`flex items-center justify-center rounded-md py-1 text-caption font-medium transition ${
              activeTab === "analytics"
                ? "segmented-pill-active"
                : "text-zinc-400 hover:text-zinc-200"
            }`}
          >
            <span className="truncate">{t("sidebar.tabAnalytics")}</span>
          </button>
        </div>
      </div>

      <div className="flex-1 overflow-y-auto px-2.5 pt-2 pb-3 space-y-4">
        {/* Global Session Views */}
        <div className="space-y-0.5">
          <button
            onClick={() => {
              onChangeTab("sessions");
              onSelectSource(null);
              onSelectWorkspace(null);
              onTogglePinnedOnly(false);
              onToggleArchivedOnly(false);
              onToggleTerminalsOnly(false);
            }}
            className={`flex w-full items-center justify-between rounded-lg px-2 py-1.5 text-left text-xs transition ${
              activeTab === "sessions" &&
              !pinnedOnly &&
              !archivedOnly &&
              !terminalsOnly &&
              selectedSource === null &&
              selectedWorkspace === null
                ? "sidebar-item-active font-medium"
                : "text-zinc-400 hover:bg-zinc-900 hover:text-zinc-200"
            }`}
          >
            <span className="flex items-center gap-2">
              <Layers
                className={`h-3.5 w-3.5 ${
                  activeTab === "sessions" &&
                  !pinnedOnly &&
                  !archivedOnly &&
                  !terminalsOnly &&
                  selectedSource === null &&
                  selectedWorkspace === null
                    ? "text-zinc-200"
                    : "text-zinc-500"
                }`}
              />
              {t("sidebar.allSessions")}
            </span>
            <span className="text-micro tabular-nums text-zinc-500">
              {totalSessions}
            </span>
          </button>

          <button
            onClick={() => {
              onChangeTab("sessions");
              onTogglePinnedOnly(!pinnedOnly);
            }}
            className={`flex w-full items-center justify-between rounded-lg px-2 py-1.5 text-left text-xs transition ${
              activeTab === "sessions" && pinnedOnly
                ? "sidebar-item-active font-medium"
                : "text-zinc-400 hover:bg-zinc-900 hover:text-zinc-200"
            }`}
          >
            <span className="flex items-center gap-2">
              <Pin
                className={`h-3.5 w-3.5 ${
                  activeTab === "sessions" && pinnedOnly
                    ? "text-amber-400"
                    : "text-zinc-500"
                }`}
              />
              {t("sidebar.pinnedSessions")}
            </span>
          </button>

          <button
            onClick={() => {
              onChangeTab("sessions");
              onToggleArchivedOnly(!archivedOnly);
            }}
            className={`flex w-full items-center justify-between rounded-lg px-2 py-1.5 text-left text-xs transition ${
              activeTab === "sessions" && archivedOnly
                ? "sidebar-item-active font-medium"
                : "text-zinc-400 hover:bg-zinc-900 hover:text-zinc-200"
            }`}
          >
            <span className="flex items-center gap-2">
              <Archive
                className={`h-3.5 w-3.5 ${
                  activeTab === "sessions" && archivedOnly
                    ? "text-indigo-400"
                    : "text-zinc-500"
                }`}
              />
              {t("sidebar.archivedSessions")}
            </span>
            {archivedCount > 0 && (
              <span className="text-micro tabular-nums text-zinc-500">
                {archivedCount}
              </span>
            )}
          </button>

          {(terminalSessionCount > 0 || terminalsOnly) && (
            <button
              onClick={() => {
                onChangeTab("sessions");
                onToggleTerminalsOnly(!terminalsOnly);
              }}
              className={`flex w-full items-center justify-between rounded-lg px-2 py-1.5 text-left text-xs transition ${
                activeTab === "sessions" && terminalsOnly
                  ? "sidebar-item-active font-medium"
                  : "text-zinc-400 hover:bg-zinc-900 hover:text-zinc-200"
              }`}
            >
              <span className="flex items-center gap-2">
                <Terminal
                  className={`h-3.5 w-3.5 ${
                    (activeTab === "sessions" && terminalsOnly) ||
                    runningTerminalCount > 0
                      ? "text-emerald-400"
                      : "text-zinc-500"
                  }`}
                />
                {t("sidebar.terminalSessions")}
              </span>
              {terminalSessionCount > 0 && (
                <span
                  className={`text-micro tabular-nums ${
                    runningTerminalCount > 0
                      ? "text-emerald-400"
                      : "text-zinc-500"
                  }`}
                >
                  {terminalSessionCount}
                </span>
              )}
            </button>
          )}
        </div>

        {/* Tracked CLI Sources */}
        <div>
          <div className="mb-1 flex items-center justify-between px-2">
            <span className="text-[11px] font-medium text-zinc-500">
              {t("sidebar.cliSources")}
            </span>
            <Tooltip content={t("sidebar.envTooltip")}>
              <button
                onClick={onOpenCliModal}
                className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-micro tabular-nums text-zinc-500 transition hover:bg-zinc-800/60 hover:text-zinc-200"
              >
                <Cpu className="h-3 w-3" />
                <span>{installedCount}</span>
              </button>
            </Tooltip>
          </div>

          <div className="space-y-0.5">
            {trackedClis.map((cli) => {
              const source = cli.source!;
              const meta = SOURCE_META[source];
              const active = activeTab === "sessions" && selectedSource === source;
              return (
                <button
                  key={cli.id}
                  onClick={() => {
                    onChangeTab("sessions");
                    onSelectSource(active ? null : source);
                    onSelectWorkspace(null);
                  }}
                  className={`flex w-full items-center justify-between rounded-lg px-2 py-1.5 text-left text-xs transition ${
                    active
                      ? "sidebar-item-active font-medium"
                      : "text-zinc-400 hover:bg-zinc-900 hover:text-zinc-200"
                  }`}
                >
                  <span className="flex min-w-0 items-center gap-2">
                    <span
                      className={`h-2 w-2 shrink-0 rounded-full ${
                        cli.installed ? meta.dotClass : "bg-zinc-500/60"
                      }`}
                    />
                    <span className="truncate font-medium">{cli.displayName}</span>
                  </span>
                  <span className="ml-2 shrink-0 text-micro tabular-nums text-zinc-500">
                    {cli.sessionCount}
                  </span>
                </button>
              );
            })}
          </div>
        </div>

        {/* Workspaces */}
        <div>
          <div className="mb-1 flex items-center justify-between px-2">
            <span className="text-[11px] font-medium text-zinc-500">
              {t("sidebar.projects")}
            </span>
            <div className="flex items-center gap-1">
              {selectedWorkspace && (
                <button
                  onClick={() => onSelectWorkspace(null)}
                  className="text-micro text-indigo-400 hover:underline"
                >
                  {t("common.clear")}
                </button>
              )}
              <Tooltip
                content={
                  selectedSource
                    ? t("sidebar.addProjectForCliTooltip", {
                        cli: SOURCE_META[selectedSource].label,
                      })
                    : t("sidebar.addProjectTooltip")
                }
              >
                <button
                  onClick={onAddWorkspace}
                  className="rounded-md p-1 text-zinc-500 transition hover:bg-zinc-800/60 hover:text-zinc-200"
                >
                  <FolderPlus className="h-3 w-3" />
                </button>
              </Tooltip>
            </div>
          </div>

          {workspaces.length === 0 ? (
            <button
              onClick={onAddWorkspace}
              className="flex w-full items-center justify-center gap-1.5 rounded-lg border border-dashed border-zinc-800 px-2.5 py-2 text-xs text-zinc-500 transition hover:border-zinc-700 hover:bg-zinc-900/60 hover:text-zinc-300"
            >
              <FolderPlus className="h-3.5 w-3.5" />
              {t("sidebar.addProjectEmpty")}
            </button>
          ) : (
            <div className="space-y-0.5">
              {workspaces.map((ws) => {
                const active =
                  activeTab === "sessions" &&
                  selectedWorkspace === ws.workspacePath;
                const isRemovable =
                  ws.sessionCount === 0 &&
                  customOnlyWorkspaces.has(ws.workspacePath);
                const normPath = normalizeWorkspacePath(ws.workspacePath);
                const activity = workspaceActivityByPath[normPath];
                return (
                  <div
                    key={ws.workspacePath}
                    onClick={() => {
                      onChangeTab("sessions");
                      onSelectWorkspace(active ? null : ws.workspacePath);
                    }}
                    title={ws.workspacePath}
                    className={`group flex w-full cursor-pointer items-center justify-between rounded-lg px-2 py-1.5 text-left text-xs transition ${
                      active
                        ? "sidebar-item-active font-medium"
                        : "text-zinc-400 hover:bg-zinc-900 hover:text-zinc-200"
                    }`}
                  >
                    <span className="flex min-w-0 items-center gap-2">
                      <FolderGit2
                        className={`h-3.5 w-3.5 shrink-0 ${
                          active ? "text-indigo-400" : "text-zinc-500"
                        }`}
                      />
                      <span className="truncate">{ws.displayName}</span>
                    </span>
                    <span className="ml-2 flex shrink-0 items-center gap-1.5 text-micro tabular-nums text-zinc-500">
                      {activity && activity.running > 0 ? (
                        <Tooltip
                          content={t("sidebar.projectRunningTooltip", {
                            count: activity.running,
                          })}
                        >
                          <Loader2 className="h-3 w-3 animate-spin text-emerald-400" />
                        </Tooltip>
                      ) : activity && activity.unreadError > 0 ? (
                        <Tooltip
                          content={t("sidebar.projectErrorTooltip", {
                            count: activity.unreadError,
                          })}
                        >
                          <span className="h-2 w-2 rounded-full bg-rose-400 ring-2 ring-rose-400/25" />
                        </Tooltip>
                      ) : activity && activity.unreadDone > 0 ? (
                        <Tooltip
                          content={t("sidebar.projectDoneTooltip", {
                            count: activity.unreadDone,
                          })}
                        >
                          <span className="h-2 w-2 rounded-full bg-emerald-400 ring-2 ring-emerald-400/25" />
                        </Tooltip>
                      ) : null}
                      {isRemovable && (
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            onRemoveWorkspace(ws.workspacePath);
                          }}
                          title={t("sidebar.removeProjectTooltip")}
                          className="rounded p-0.5 text-zinc-500 opacity-0 transition hover:bg-zinc-800 hover:text-zinc-200 group-hover:opacity-100"
                        >
                          <X className="h-3 w-3" />
                        </button>
                      )}
                      <span>{ws.sessionCount}</span>
                    </span>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>

      {/* Non-intrusive update indicator */}
      {showUpdateBanner && (
        <div className="border-t border-zinc-800/70 px-2.5 py-2">
          <button
            type="button"
            onClick={onOpenUpdateModal}
            className={`flex w-full items-center justify-between gap-2 rounded-lg border px-2.5 py-1.5 text-caption font-medium transition ${
              isUpdateReady
                ? "border-emerald-500/45 bg-emerald-500/15 text-emerald-300 hover:bg-emerald-500/25"
                : isUpdateBuilding
                ? "border-indigo-500/40 bg-indigo-500/15 text-indigo-200 hover:bg-indigo-500/25"
                : "border-indigo-500/35 bg-indigo-500/12 text-indigo-300 hover:bg-indigo-500/20"
            }`}
          >
            <span className="flex min-w-0 items-center gap-1.5 truncate">
              {isUpdateReady ? (
                <RotateCw className="h-3 w-3 shrink-0" />
              ) : isUpdateBuilding ? (
                <Loader2 className="h-3 w-3 shrink-0 animate-spin" />
              ) : (
                <Sparkles className="h-3 w-3 shrink-0" />
              )}
              <span className="truncate">
                {isUpdateReady
                  ? t("update.sidebarReady")
                  : isUpdateBuilding
                  ? t("update.sidebarBuilding")
                  : t("update.sidebarAvailable", {
                      count: updateAvailableCount,
                    })}
              </span>
            </span>
          </button>
        </div>
      )}

      {/* Live monitor & settings footer */}
      <div className="flex items-center justify-between gap-1 border-t border-zinc-800/50 px-2.5 py-1.5">
        <button
          type="button"
          onClick={onOpenCliModal}
          className="flex min-w-0 flex-1 items-center gap-1.5 rounded-md px-1.5 py-1 text-left text-micro text-zinc-500 transition hover:bg-zinc-800/60 hover:text-zinc-200"
        >
          {runningCount > 0 ? (
            <>
              <Loader2 className="h-3 w-3 shrink-0 animate-spin text-emerald-400" />
              <span className="truncate text-emerald-400">
                {t("sidebar.runningTasks", { count: runningCount })}
              </span>
            </>
          ) : (
            <>
              <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-emerald-400/80" />
              <span className="truncate">
                {t("sidebar.liveWatching")} · {installedCount} CLI
              </span>
            </>
          )}
        </button>
        <Tooltip content={t("sidebar.settingsTooltip")} side="top">
          <button
            type="button"
            onClick={onOpenSettings}
            className="btn-icon-ghost shrink-0"
          >
            <Settings className="h-3.5 w-3.5" />
          </button>
        </Tooltip>
      </div>
    </aside>
  );
}
