import {
  Archive,
  BarChart3,
  Cpu,
  FolderGit2,
  FolderPlus,
  Languages,
  Layers,
  Loader2,
  MessageSquareText,
  Orbit,
  PanelLeftClose,
  Pin,
  Plus,
  Radio,
  RefreshCw,
  RotateCw,
  Settings,
  Sparkles,
  X,
} from "lucide-react";
import { SOURCE_META } from "../api";
import { useI18n } from "../i18n";
import { Tooltip } from "./Tooltip";
import { handleTitlebarMouseDown } from "../windowDrag";
import type {
  CliSource,
  DetectedCli,
  UpdateStage,
  WorkspaceStat,
} from "../types";

export type ActiveTab = "sessions" | "analytics";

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
  syncing: boolean;
  runningCount: number;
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
  syncing,
  runningCount,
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
  onSync,
  onOpenCliModal,
  onOpenNewChat,
  onOpenSettings,
  onOpenUpdateModal,
  onCollapse,
}: SidebarProps) {
  const { locale, setLocale, t } = useI18n();
  const trackedClis = clis.filter((c) => c.sessionSupported && c.source !== null);
  const extraInstalledClis = clis.filter((c) => !c.sessionSupported && c.installed);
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
        data-tauri-drag-region
        onMouseDown={handleTitlebarMouseDown}
        className="flex h-12 shrink-0 items-center justify-end pl-[84px] pr-2.5"
      >
        <div className="flex items-center gap-0.5">
          <Tooltip content={t("layout.collapseSidebar")} shortcut="⌘B">
            <button
              type="button"
              onClick={onCollapse}
              className="rounded-md p-1.5 text-zinc-400 transition hover:bg-zinc-800 hover:text-zinc-100"
            >
              <PanelLeftClose className="h-3.5 w-3.5" />
            </button>
          </Tooltip>
        </div>
      </div>

      {/* Brand Header, Primary Action & View Switcher */}
      <div className="space-y-3 border-b border-zinc-800/60 px-3 pb-3 pt-1">
        <div className="flex items-center gap-2 px-0.5">
          <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-[9px] bg-gradient-to-b from-indigo-400 to-indigo-500 text-white shadow-sm">
            <Orbit className="h-4 w-4" />
          </div>
          <span className="flex-1 truncate text-[15px] font-semibold tracking-tight text-zinc-100">
            CliOrbit
          </span>
          <div className="flex items-center gap-0.5">
            <Tooltip content={t("sidebar.languageTooltip")}>
              <button
                onClick={() => setLocale(locale === "zh" ? "en" : "zh")}
                className="flex items-center gap-0.5 rounded-md px-1.5 py-1 text-[10.5px] font-medium text-zinc-400 transition hover:bg-zinc-800 hover:text-zinc-100"
              >
                <Languages className="h-3 w-3" />
                <span>{locale === "zh" ? "中" : "EN"}</span>
              </button>
            </Tooltip>
            <Tooltip content={t("sidebar.rescanTooltip")}>
              <button
                onClick={onSync}
                disabled={syncing}
                className="rounded-md p-1.5 text-zinc-400 transition hover:bg-zinc-800 hover:text-zinc-100 disabled:opacity-50"
              >
                <RefreshCw className={`h-3.5 w-3.5 ${syncing ? "animate-spin" : ""}`} />
              </button>
            </Tooltip>
            <Tooltip content={t("sidebar.settingsTooltip")}>
              <button
                onClick={onOpenSettings}
                className="rounded-md p-1.5 text-zinc-400 transition hover:bg-zinc-800 hover:text-zinc-100"
              >
                <Settings className="h-3.5 w-3.5" />
              </button>
            </Tooltip>
          </div>
        </div>

        <button
          onClick={onOpenNewChat}
          className="flex w-full items-center justify-center gap-1.5 rounded-lg bg-indigo-500 py-1.5 text-xs font-medium text-white shadow-xs transition hover:bg-indigo-400"
        >
          <Plus className="h-3.5 w-3.5" />
          {t("sidebar.newChat")}
        </button>

        <div className="grid grid-cols-2 gap-1 rounded-lg bg-zinc-900/90 p-1">
          <button
            onClick={() => onChangeTab("sessions")}
            className={`flex items-center justify-center gap-1.5 rounded-md py-1.5 text-xs font-medium transition ${
              activeTab === "sessions"
                ? "bg-zinc-800 text-zinc-100 shadow-xs"
                : "text-zinc-400 hover:text-zinc-200"
            }`}
          >
            <MessageSquareText className="h-3.5 w-3.5" />
            {t("sidebar.tabSessions")}
          </button>
          <button
            onClick={() => onChangeTab("analytics")}
            className={`flex items-center justify-center gap-1.5 rounded-md py-1.5 text-xs font-medium transition ${
              activeTab === "analytics"
                ? "bg-zinc-800 text-zinc-100 shadow-xs"
                : "text-zinc-400 hover:text-zinc-200"
            }`}
          >
            <BarChart3 className="h-3.5 w-3.5" />
            {t("sidebar.tabAnalytics")}
          </button>
        </div>
      </div>

      <div className="flex-1 overflow-y-auto px-2.5 py-3 space-y-5">
        {/* Tracked CLI Sources */}
        <div>
          <div className="mb-1.5 flex items-center justify-between px-2">
            <span className="text-[11px] font-medium uppercase tracking-wider text-zinc-500">
              {t("sidebar.cliSources")}
            </span>
            <Tooltip content={t("sidebar.envTooltip")}>
              <button
                onClick={onOpenCliModal}
                className="flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] text-zinc-400 hover:bg-zinc-800 hover:text-zinc-200"
              >
                <Cpu className="h-3 w-3" />
                {t("sidebar.envCount", { count: installedCount })}
              </button>
            </Tooltip>
          </div>

          <button
            onClick={() => {
              onChangeTab("sessions");
              onSelectSource(null);
              onSelectWorkspace(null);
              onTogglePinnedOnly(false);
              onToggleArchivedOnly(false);
            }}
            className={`flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left text-xs font-medium transition ${
              activeTab === "sessions" &&
              !pinnedOnly &&
              !archivedOnly &&
              selectedSource === null &&
              selectedWorkspace === null
                ? "bg-zinc-800 text-zinc-50"
                : "text-zinc-400 hover:bg-zinc-900 hover:text-zinc-200"
            }`}
          >
            <span className="flex items-center gap-2">
              <Layers className="h-3.5 w-3.5 text-zinc-400" />
              {t("sidebar.allSessions")}
            </span>
            <span className="rounded bg-zinc-800/80 px-1.5 py-0.5 text-[10px] text-zinc-400">
              {totalSessions}
            </span>
          </button>

          <button
            onClick={() => {
              onChangeTab("sessions");
              onTogglePinnedOnly(!pinnedOnly);
            }}
            className={`mt-0.5 flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left text-xs font-medium transition ${
              activeTab === "sessions" && pinnedOnly
                ? "bg-amber-500/15 text-amber-300"
                : "text-zinc-400 hover:bg-zinc-900 hover:text-zinc-200"
            }`}
          >
            <span className="flex items-center gap-2">
              <Pin className="h-3.5 w-3.5 text-amber-400" />
              {t("sidebar.pinnedSessions")}
            </span>
          </button>

          <button
            onClick={() => {
              onChangeTab("sessions");
              onToggleArchivedOnly(!archivedOnly);
            }}
            className={`mt-0.5 flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left text-xs font-medium transition ${
              activeTab === "sessions" && archivedOnly
                ? "bg-indigo-500/15 text-indigo-300"
                : "text-zinc-400 hover:bg-zinc-900 hover:text-zinc-200"
            }`}
          >
            <span className="flex items-center gap-2">
              <Archive
                className={`h-3.5 w-3.5 ${
                  activeTab === "sessions" && archivedOnly
                    ? "text-indigo-400"
                    : "text-zinc-400"
                }`}
              />
              {t("sidebar.archivedSessions")}
            </span>
            {archivedCount > 0 && (
              <span className="rounded bg-zinc-800/80 px-1.5 py-0.5 text-[10px] text-zinc-400">
                {archivedCount}
              </span>
            )}
          </button>

          <div className="mt-1 space-y-0.5">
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
                  className={`flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left text-xs transition ${
                    active
                      ? "bg-zinc-800 text-zinc-50"
                      : "text-zinc-400 hover:bg-zinc-900 hover:text-zinc-200"
                  }`}
                >
                  <span className="flex min-w-0 items-center gap-2">
                    <span
                      className={`h-2 w-2 shrink-0 rounded-full ${
                        cli.installed ? meta.dotClass : "bg-zinc-700"
                      }`}
                    />
                    <span className="truncate font-medium">{cli.displayName}</span>
                  </span>
                  <span className="ml-2 shrink-0 text-[10px] text-zinc-500">
                    {cli.sessionCount}
                  </span>
                </button>
              );
            })}
          </div>

          {extraInstalledClis.length > 0 && (
            <div className="mt-3">
              <div className="mb-1 px-2 text-[10px] font-medium uppercase tracking-wider text-zinc-600">
                {t("sidebar.otherDetectedClis")}
              </div>
              <div className="space-y-0.5">
                {extraInstalledClis.map((cli) => (
                  <button
                    key={cli.id}
                    onClick={onOpenCliModal}
                    className="flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left text-xs text-zinc-400 transition hover:bg-zinc-900 hover:text-zinc-200"
                  >
                    <span className="flex min-w-0 items-center gap-2">
                      <span className="h-2 w-2 shrink-0 rounded-full bg-violet-400" />
                      <span className="truncate">{cli.displayName}</span>
                    </span>
                    <span className="ml-2 shrink-0 rounded bg-zinc-900 px-1.5 py-0.5 text-[9.5px] text-zinc-500">
                      {t("sidebar.installedTag")}
                    </span>
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>

        {/* Workspaces */}
        <div>
          <div className="mb-1.5 flex items-center justify-between px-2">
            <span className="text-[11px] font-medium uppercase tracking-wider text-zinc-500">
              {t("sidebar.projects")}
            </span>
            <div className="flex items-center gap-1.5">
              {selectedWorkspace && (
                <button
                  onClick={() => onSelectWorkspace(null)}
                  className="text-[10px] text-indigo-400 hover:underline"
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
                  className="flex items-center gap-0.5 rounded px-1.5 py-0.5 text-[11px] text-zinc-400 transition hover:bg-zinc-800 hover:text-zinc-100"
                >
                  <FolderPlus className="h-3 w-3" />
                  {t("sidebar.addProject")}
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
                return (
                  <div
                    key={ws.workspacePath}
                    onClick={() => {
                      onChangeTab("sessions");
                      onSelectWorkspace(active ? null : ws.workspacePath);
                    }}
                    title={ws.workspacePath}
                    className={`group flex w-full cursor-pointer items-center justify-between rounded-lg px-2.5 py-1.5 text-left text-xs transition ${
                      active
                        ? "bg-indigo-500/20 text-indigo-200"
                        : "text-zinc-400 hover:bg-zinc-900 hover:text-zinc-200"
                    }`}
                  >
                    <span className="flex min-w-0 items-center gap-2">
                      <FolderGit2 className="h-3.5 w-3.5 shrink-0 text-zinc-500" />
                      <span className="truncate">{ws.displayName}</span>
                    </span>
                    <span className="ml-2 flex shrink-0 items-center gap-1 text-[10px] text-zinc-500">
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
            className={`flex w-full items-center justify-between gap-2 rounded-lg border px-2.5 py-1.5 text-[11px] font-medium transition ${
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

      {/* Live monitor footer */}
      <button
        onClick={onOpenCliModal}
        className="flex items-center justify-between border-t border-zinc-800/70 px-3 py-2 text-[11px] text-zinc-400 transition hover:bg-zinc-900/80 hover:text-zinc-200"
      >
        <span className="flex items-center gap-1.5">
          {runningCount > 0 ? (
            <>
              <Loader2 className="h-3 w-3 animate-spin text-emerald-400" />
              <span className="text-emerald-400">
                {t("sidebar.runningTasks", { count: runningCount })}
              </span>
            </>
          ) : (
            <>
              <Radio className="h-3 w-3 animate-pulse text-emerald-400" />
              <span>
                {t("sidebar.liveWatching")} · {installedCount} CLI
              </span>
            </>
          )}
        </span>
      </button>
    </aside>
  );
}
