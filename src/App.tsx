import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  CollapsiblePanel,
  SIDEBAR_WIDTH,
} from "./components/CollapsiblePanel";
import { listen } from "@tauri-apps/api/event";
import { AlertCircle, AlertTriangle, CheckCircle2, Loader2, Trash2, X } from "lucide-react";
import { api, SOURCE_META } from "./api";
import { I18nProvider, translate, type Locale } from "./i18n";
import { ConversationView } from "./components/ConversationView";
import { ResizeHandle } from "./components/ResizeHandle";
import { SessionList } from "./components/SessionList";
import { Sidebar, type ActiveTab } from "./components/Sidebar";
import type { SessionTerminalStats } from "./components/TerminalPanel";
import type { FilePreviewTarget } from "./components/MarkdownRenderer";
import { analyzeConversationTurns, inferProjectRoot } from "./turnChanges";
import {
  normalizeWorkspacePath as normalizeWorkspacePathUtil,
  pathBasename,
  pathsEqual,
} from "./utils/path";
import type { UpdaterUiState } from "./components/UpdateModal";
import { applyWorkflowStreamEvent } from "./components/workflow/workflowStream";
import {
  applyAppearance,
  getSavedSourceComposerPref,
  loadSessionComposerPrefs,
  loadSettings,
  resolveEffectiveTheme,
  saveSessionComposerPrefs,
  saveSettings,
  type AppSettings,
  type SessionComposerPref,
  type SourceComposerPref,
} from "./settings";
import { clearInteractionDraft } from "./components/ChatInteractionPopover";
import type {
  ActiveChatTurn,
  ChatInteractionResponse,
  ChatStreamEvent,
  CliScanResult,
  CliSource,
  CompletedSessionNotice,
  DetectedCli,
  ExecutionMode,
  GitStatusReport,
  HandoffDraft,
  HumanAction,
  ReasoningEffort,
  RightPanelMode,
  SessionDetail,
  SessionSummary,
  SyncReport,
  TokenStatsReport,
  UpdateProgressEvent,
  WorkflowCostTier,
  WorkflowRecommendation,
  WorkflowRunDetail,
  WorkflowRunSummary,
  WorkflowStage,
  WorkflowStepStreamEvent,
  WorkflowTemplate,
  WorkspaceActivity,
  WorkspaceStat,
  WorkspaceTabItem,
  WorkspaceTabKind,
  WorkspaceTrustStatus,
} from "./types";

const StatsDashboard = lazy(() => import("./components/StatsDashboard"));
const CliStatusModal = lazy(() =>
  import("./components/CliStatusModal").then((m) => ({
    default: m.CliStatusModal,
  }))
);
const HandoffModal = lazy(() =>
  import("./components/HandoffModal").then((m) => ({
    default: m.HandoffModal,
  }))
);
const NewChatModal = lazy(() =>
  import("./components/NewChatModal").then((m) => ({
    default: m.NewChatModal,
  }))
);
const SettingsModal = lazy(() =>
  import("./components/SettingsModal").then((m) => ({
    default: m.SettingsModal,
  }))
);
const UpdateModal = lazy(() =>
  import("./components/UpdateModal").then((m) => ({
    default: m.UpdateModal,
  }))
);
const WorkspaceTrustModal = lazy(() =>
  import("./components/WorkspaceTrustModal").then((m) => ({
    default: m.WorkspaceTrustModal,
  }))
);
const TerminalPanel = lazy(() =>
  import("./components/TerminalPanel").then((m) => ({
    default: m.TerminalPanel,
  }))
);
const WorkspaceTabDrawer = lazy(() =>
  import("./components/WorkspaceTabDrawer").then((m) => ({
    default: m.WorkspaceTabDrawer,
  }))
);
const WorkflowEditorModal = lazy(() =>
  import("./components/workflow/WorkflowEditorModal").then((m) => ({
    default: m.WorkflowEditorModal,
  }))
);
const WorkflowLaunchModal = lazy(() =>
  import("./components/workflow/WorkflowLaunchModal").then((m) => ({
    default: m.WorkflowLaunchModal,
  }))
);
const WorkflowListPanel = lazy(() =>
  import("./components/workflow/WorkflowListPanel").then((m) => ({
    default: m.WorkflowListPanel,
  }))
);
const WorkflowRunView = lazy(() =>
  import("./components/workflow/WorkflowRunView").then((m) => ({
    default: m.WorkflowRunView,
  }))
);

function normalizeWorkspacePath(p: string | null | undefined): string {
  return normalizeWorkspacePathUtil(p);
}

function sourceFromSessionKey(
  key: string | null | undefined
): CliSource | null {
  if (!key) return null;
  const prefix = key.split(":", 1)[0];
  return prefix === "agy" || prefix === "claude" || prefix === "codex"
    ? prefix
    : null;
}

export default function App() {
  const [settings, setSettings] = useState<AppSettings>(() => loadSettings());
  // Enable width transitions only briefly around collapse toggles so that
  // drag-resizing the session list stays instant.
  const [layoutAnimating, setLayoutAnimating] = useState(false);
  const layoutFirstRunRef = useRef(true);
  useEffect(() => {
    if (layoutFirstRunRef.current) {
      layoutFirstRunRef.current = false;
      return;
    }
    setLayoutAnimating(true);
    const timer = window.setTimeout(() => setLayoutAnimating(false), 320);
    return () => window.clearTimeout(timer);
  }, [settings.sidebarCollapsed, settings.sessionListCollapsed]);
  useEffect(() => {
    const isMac = /Mac/i.test(navigator.platform || navigator.userAgent);
    const on = () => document.body.classList.remove("window-blurred");
    const off = () => document.body.classList.add("window-blurred");
    const onVisibility = () => {
      if (document.visibilityState === "visible") {
        if (document.hasFocus()) {
          document.body.classList.remove("window-blurred");
        }
        if (isMac) {
          void api.reapplyWindowEffects().catch(() => {});
        }
      }
    };
    const onPointerDown = () => {
      document.body.classList.remove("window-blurred");
    };
    window.addEventListener("focus", on);
    window.addEventListener("blur", off);
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("pointerdown", onPointerDown, true);
    return () => {
      window.removeEventListener("focus", on);
      window.removeEventListener("blur", off);
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("pointerdown", onPointerDown, true);
    };
  }, []);
  const [effectiveTheme, setEffectiveTheme] = useState<"dark" | "light">(() =>
    resolveEffectiveTheme(loadSettings().theme)
  );
  const [executionMode, setExecutionMode] = useState<ExecutionMode>(
    () => loadSettings().defaultExecutionMode
  );
  const [selectedModel, setSelectedModel] = useState<string>("");
  const [reasoningEffort, setReasoningEffort] = useState<ReasoningEffort>(
    () => loadSettings().defaultReasoningEffort
  );
  const composerPrefsRef = useRef<Record<string, SessionComposerPref> | null>(
    null
  );
  if (composerPrefsRef.current === null) {
    composerPrefsRef.current = loadSessionComposerPrefs();
  }

  const getSessionComposerPref = useCallback(
    (key: string | null | undefined): SessionComposerPref | undefined => {
      if (!key) return undefined;
      return composerPrefsRef.current?.[key];
    },
    []
  );

  const setSessionComposerPref = useCallback(
    (
      key: string,
      pref: {
        model: string;
        reasoningEffort: ReasoningEffort;
        executionMode: ExecutionMode;
      }
    ) => {
      if (!key) return;
      const store = composerPrefsRef.current ?? (composerPrefsRef.current = {});
      store[key] = {
        model: pref.model.trim(),
        reasoningEffort: pref.reasoningEffort,
        executionMode: pref.executionMode,
        updatedAt: Date.now(),
      };
      if (!key.startsWith("draft:")) {
        saveSessionComposerPrefs(store);
      }
    },
    []
  );

  const migrateSessionComposerPref = useCallback(
    (fromKey: string, toSessionId: string, deleteFrom = false) => {
      if (!fromKey || !toSessionId || fromKey === toSessionId) return;
      const store = composerPrefsRef.current ?? (composerPrefsRef.current = {});
      const draftPref = store[fromKey];
      if (!draftPref) return;
      store[toSessionId] = {
        ...draftPref,
        updatedAt: Date.now(),
      };
      if (deleteFrom) {
        delete store[fromKey];
      }
      if (!toSessionId.startsWith("draft:")) {
        saveSessionComposerPrefs(store);
      }
    },
    []
  );

  const removeSessionComposerPref = useCallback((sessionId: string) => {
    const store = composerPrefsRef.current;
    if (!store || !(sessionId in store)) return;
    delete store[sessionId];
    saveSessionComposerPrefs(store);
  }, []);

  const persistSourceComposerPref = useCallback(
    (source: CliSource | null | undefined, patch: Partial<SourceComposerPref>) => {
      if (!source) return;
      setSettings((prev) => {
        const cur = getSavedSourceComposerPref(prev, source);
        const next: SourceComposerPref = {
          model: patch.model !== undefined ? patch.model.trim() : cur.model,
          reasoningEffort: patch.reasoningEffort ?? cur.reasoningEffort,
        };
        const existing = prev.composerPrefsBySource[source];
        if (
          existing &&
          existing.model === next.model &&
          existing.reasoningEffort === next.reasoningEffort
        ) {
          return prev;
        }
        return {
          ...prev,
          composerPrefsBySource: {
            ...prev.composerPrefsBySource,
            [source]: next,
          },
        };
      });
    },
    []
  );

  const [activeTab, setActiveTab] = useState<ActiveTab>("sessions");
  const [viewportWidth, setViewportWidth] = useState(() => window.innerWidth);
  useEffect(() => {
    const onResize = () => setViewportWidth(window.innerWidth);
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);
  // Leave at least MIN_CHAT_WIDTH for the conversation next to the drawer.
  const MIN_CHAT_WIDTH = 380;
  const drawerMaxWidth =
    viewportWidth -
    (settings.sidebarCollapsed ? 0 : SIDEBAR_WIDTH) -
    (settings.sessionListCollapsed || activeTab !== "sessions"
      ? 0
      : settings.sessionListWidth + 4) -
    MIN_CHAT_WIDTH;
  const [clis, setClis] = useState<DetectedCli[]>([]);
  const [lastCliScan, setLastCliScan] = useState<number | null>(null);
  const [scanningClis, setScanningClis] = useState(false);

  const [workspaces, setWorkspaces] = useState<WorkspaceStat[]>([]);
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [selectedSource, setSelectedSource] = useState<CliSource | null>(null);
  const [selectedWorkspace, setSelectedWorkspace] = useState<string | null>(null);
  const [pinnedOnly, setPinnedOnly] = useState(false);
  const [archivedOnly, setArchivedOnly] = useState(false);
  const [archivedCount, setArchivedCount] = useState(0);
  const [terminalsOnly, setTerminalsOnly] = useState(false);
  const [hideWorkflowSessions, setHideWorkflowSessions] = useState(() => {
    try {
      return localStorage.getItem("cliorbit.hideWorkflowSessions") === "1";
    } catch {
      return false;
    }
  });
  const [search, setSearch] = useState("");
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [detail, setDetail] = useState<SessionDetail | null>(null);
  const [composeTarget, setComposeTarget] = useState<{
    source: CliSource;
    workspacePath: string;
  } | null>(null);

  const [turnsByKey, setTurnsByKeyRaw] = useState<Record<string, ActiveChatTurn>>(
    {}
  );
  const turnsByKeyRef = useRef<Record<string, ActiveChatTurn>>({});
  const setTurnsByKey = useCallback(
    (
      updater:
        | Record<string, ActiveChatTurn>
        | ((prev: Record<string, ActiveChatTurn>) => Record<string, ActiveChatTurn>)
    ) => {
      const next =
        typeof updater === "function"
          ? updater(turnsByKeyRef.current)
          : updater;
      turnsByKeyRef.current = next;
      if (stateRef.current) {
        stateRef.current.turnsByKey = next;
      }
      setTurnsByKeyRaw(next);
    },
    []
  );

  const [showNewChatModal, setShowNewChatModal] = useState(false);
  const [showCliModal, setShowCliModal] = useState(false);
  const [showSettingsModal, setShowSettingsModal] = useState(false);
  const [showUpdateModal, setShowUpdateModal] = useState(false);
  const [updaterState, setUpdaterState] = useState<UpdaterUiState>({
    versionInfo: null,
    checkResult: null,
    checking: false,
    checkError: null,
    stage: "idle",
    statusMessage: "",
    logs: [],
    buildError: null,
    builtVersion: null,
    builtShortCommit: null,
  });
  const [handoffDraft, setHandoffDraft] = useState<HandoffDraft | null>(null);
  const [workflowTemplates, setWorkflowTemplates] = useState<WorkflowTemplate[]>([]);
  const [workflowRuns, setWorkflowRuns] = useState<WorkflowRunSummary[]>([]);
  const [selectedWorkflowRunId, setSelectedWorkflowRunId] = useState<string | null>(null);
  const [selectedWorkflowDetail, setSelectedWorkflowDetail] = useState<WorkflowRunDetail | null>(null);
  const [workflowsEverMounted, setWorkflowsEverMounted] = useState(false);
  const [deletedWorkflowRunId, setDeletedWorkflowRunId] = useState<string | null>(null);
  useEffect(() => {
    if (activeTab === "workflows" && !workflowsEverMounted) {
      setWorkflowsEverMounted(true);
    }
  }, [activeTab, workflowsEverMounted]);
  const [workflowStreamByStageRunId, setWorkflowStreamByStageRunId] = useState<Record<string, ActiveChatTurn>>({});
  const [editingWorkflowTemplate, setEditingWorkflowTemplate] = useState<WorkflowTemplate | null | undefined>(undefined);
  const [launchingWorkflowTemplate, setLaunchingWorkflowTemplate] = useState<WorkflowTemplate | null>(null);
  const [launchWorkflowInitialGoal, setLaunchWorkflowInitialGoal] = useState<string>("");
  const [launchWorkflowDefaultWs, setLaunchWorkflowDefaultWs] = useState<string | null>(null);
  const selectedWorkflowRunIdRef = useRef<string | null>(null);
  selectedWorkflowRunIdRef.current = selectedWorkflowRunId;
  const selectedWorkflowDetailRef = useRef<WorkflowRunDetail | null>(null);
  selectedWorkflowDetailRef.current = selectedWorkflowDetail;
  const [deleteTarget, setDeleteTarget] = useState<SessionSummary | null>(null);
  const [deletingSession, setDeletingSession] = useState(false);
  const [pendingTrustPrompt, setPendingTrustPrompt] = useState<{
    mode: "chat" | "workflow";
    workspacePath: string;
    items: WorkspaceTrustStatus[];
    useWorktree?: boolean;
    onProceed: () => void;
  } | null>(null);
  const [trustingWorkspace, setTrustingWorkspace] = useState(false);
  const [submittingInteractionIds, setSubmittingInteractionIds] = useState<
    Record<string, boolean>
  >({});
  const [interactionErrorsById, setInteractionErrorsById] = useState<
    Record<string, string>
  >({});
  const [collapsedInteractionIds, setCollapsedInteractionIds] = useState<
    Record<string, boolean>
  >({});
  const [waitingWfRunByStageRunId, setWaitingWfRunByStageRunId] = useState<
    Record<string, string>
  >({});
  const waitingWfReqIdByStageRef = useRef<Map<string, string>>(new Map());
  const dismissedTrustKeysRef = useRef<Set<string>>(new Set());

  const cleanupInteractionUiState = useCallback((requestId?: string | null) => {
    if (!requestId) return;
    clearInteractionDraft(requestId);
    setSubmittingInteractionIds((prev) => {
      if (!(requestId in prev)) return prev;
      const next = { ...prev };
      delete next[requestId];
      return next;
    });
    setInteractionErrorsById((prev) => {
      if (!(requestId in prev)) return prev;
      const next = { ...prev };
      delete next[requestId];
      return next;
    });
    setCollapsedInteractionIds((prev) => {
      if (!(requestId in prev)) return prev;
      const next = { ...prev };
      delete next[requestId];
      return next;
    });
  }, []);

  const handleToggleInteractionCollapsed = useCallback((requestId: string) => {
    setCollapsedInteractionIds((prev) => ({
      ...prev,
      [requestId]: !prev[requestId],
    }));
  }, []);

  const handleSubmitInteraction = useCallback(
    (resp: ChatInteractionResponse) => {
      const reqId = resp.requestId;
      setSubmittingInteractionIds((prev) => ({ ...prev, [reqId]: true }));
      setInteractionErrorsById((prev) => {
        if (!(reqId in prev)) return prev;
        const next = { ...prev };
        delete next[reqId];
        return next;
      });
      void (async () => {
        try {
          await api.respondChatInteraction(resp);
          cleanupInteractionUiState(reqId);
        } catch (err) {
          setInteractionErrorsById((prev) => ({
            ...prev,
            [reqId]: String(err),
          }));
          setSubmittingInteractionIds((prev) => {
            if (!(reqId in prev)) return prev;
            const next = { ...prev };
            delete next[reqId];
            return next;
          });
        }
      })();
    },
    [cleanupInteractionUiState]
  );
  const [terminalStatsBySession, setTerminalStatsBySession] = useState<
    Record<string, SessionTerminalStats>
  >({});
  const [deletedTerminalSessionId, setDeletedTerminalSessionId] = useState<
    string | null
  >(null);
  const [migratedTerminalSession, setMigratedTerminalSession] = useState<{
    from: string;
    to: string;
  } | null>(null);
  const [rightPanelMode, setRightPanelMode] = useState<RightPanelMode>("closed");
  const [rightPanelMaximized, setRightPanelMaximized] = useState(false);
  const [summaryPopoverOpen, setSummaryPopoverOpen] = useState(false);
  const [drawerStateBySession, setDrawerStateBySession] = useState<
    Record<string, { tabs: WorkspaceTabItem[]; activeTabId: string | null }>
  >({});
  const [terminalEverMounted, setTerminalEverMounted] = useState(false);
  const drawerStateBySessionRef = useRef(drawerStateBySession);
  drawerStateBySessionRef.current = drawerStateBySession;
  useEffect(() => {
    if (terminalEverMounted) return;
    const hasTerminalTab = Object.values(drawerStateBySession).some((st) =>
      st.tabs.some((tab) => tab.kind === "terminal")
    );
    if (hasTerminalTab) {
      setTerminalEverMounted(true);
    }
  }, [drawerStateBySession, terminalEverMounted]);
  const [selectedTurnNumber, setSelectedTurnNumber] = useState<number | null>(
    null
  );
  const [closeTerminalRequest, setCloseTerminalRequest] = useState<{
    id: string;
    seq: number;
  } | null>(null);
  const [renameTerminalRequest, setRenameTerminalRequest] = useState<{
    id: string;
    title: string;
    seq: number;
  } | null>(null);
  const [gitInfo, setGitInfo] = useState<GitStatusReport | null>(null);
  const [loadingGit, setLoadingGit] = useState(false);

  const [statsDays, setStatsDays] = useState<number | null>(1);
  const [stats, setStats] = useState<TokenStatsReport | null>(null);
  const [loadingStats, setLoadingStats] = useState(false);

  const [syncing, setSyncing] = useState(false);
  const [loadingList, setLoadingList] = useState(true);
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [statusBanner, setStatusBanner] = useState<string | null>(null);
  const [completedNoticesById, setCompletedNoticesById] = useState<
    Record<string, CompletedSessionNotice>
  >({});
  const [completionToast, setCompletionToast] =
    useState<CompletedSessionNotice | null>(null);
  const completionToastTimerRef = useRef<number | null>(null);
  const sessionListDragStartRef = useRef(300);

  useEffect(() => {
    return () => {
      if (completionToastTimerRef.current !== null) {
        window.clearTimeout(completionToastTimerRef.current);
      }
    };
  }, []);

  const clearCompletedNotice = useCallback((sessionKey: string) => {
    setCompletedNoticesById((prev) => {
      if (!(sessionKey in prev)) return prev;
      const next = { ...prev };
      delete next[sessionKey];
      return next;
    });
    setCompletionToast((prev) =>
      prev?.sessionId === sessionKey ? null : prev
    );
  }, []);

  const showCompletionToast = useCallback((notice: CompletedSessionNotice) => {
    setCompletionToast(notice);
    if (completionToastTimerRef.current !== null) {
      window.clearTimeout(completionToastTimerRef.current);
    }
    completionToastTimerRef.current = window.setTimeout(() => {
      setCompletionToast((prev) =>
        prev?.completedAt === notice.completedAt ? null : prev
      );
      completionToastTimerRef.current = null;
    }, 6000);
  }, []);

  const handleOpenCompletedNotice = useCallback(
    (notice: CompletedSessionNotice) => {
      setActiveTab("sessions");
      setComposeTarget(null);
      setArchivedOnly(false);
      setPinnedOnly(false);
      setTerminalsOnly(false);
      if (
        stateRef.current.selectedSource !== null &&
        stateRef.current.selectedSource !== notice.source
      ) {
        setSelectedSource(null);
      }
      setSelectedWorkspace(
        notice.workspacePath
          ? normalizeWorkspacePath(notice.workspacePath)
          : null
      );
      setSelectedKey(notice.sessionId);
      clearCompletedNotice(notice.sessionId);
    },
    [clearCompletedNotice]
  );

  const allTurns = useMemo(() => Object.values(turnsByKey), [turnsByKey]);
  const runningTurns = useMemo(
    () => allTurns.filter((t) => t.status === "running"),
    [allTurns]
  );
  const sessionIdSet = useMemo(
    () => new Set(sessions.map((s) => s.id)),
    [sessions]
  );
  const draftTurns = useMemo(
    () =>
      allTurns
        .filter(
          (t) =>
            t.key.startsWith("draft:") &&
            (!t.resolvedSessionId ||
              (!sessionIdSet.has(t.resolvedSessionId) &&
                !turnsByKey[t.resolvedSessionId]))
        )
        .sort((a, b) => b.startedAt - a.startedAt),
    [allTurns, sessionIdSet, turnsByKey]
  );
  const runningSessionIds = useMemo(() => {
    const s = new Set<string>();
    for (const t of runningTurns) {
      if (t.targetSessionId) s.add(t.targetSessionId);
      if (t.resolvedSessionId) s.add(t.resolvedSessionId);
    }
    return s;
  }, [runningTurns]);
  const waitingInteractionSessionIds = useMemo(() => {
    const s = new Set<string>();
    for (const t of runningTurns) {
      if (!t.pendingInteraction) continue;
      s.add(t.key);
      if (t.targetSessionId) s.add(t.targetSessionId);
      if (t.resolvedSessionId) s.add(t.resolvedSessionId);
    }
    return s;
  }, [runningTurns]);
  const waitingInteractionRunIds = useMemo(
    () => new Set(Object.values(waitingWfRunByStageRunId)),
    [waitingWfRunByStageRunId]
  );

  const currentTurn = useMemo(() => {
    if (!selectedKey) return null;
    if (turnsByKey[selectedKey]) return turnsByKey[selectedKey];
    return allTurns.find((t) => t.resolvedSessionId === selectedKey) ?? null;
  }, [selectedKey, turnsByKey, allTurns]);

  const { mergedWorkspaces, customOnlyWorkspaces } = useMemo(() => {
    const byPath = new Map<string, WorkspaceStat>();
    for (const ws of workspaces) {
      byPath.set(ws.workspacePath, ws);
    }
    const customOnly = new Set<string>();
    if (!archivedOnly) {
      for (const cp of settings.customProjects) {
        const visible =
          selectedSource === null ||
          cp.sources.length === 0 ||
          cp.sources.includes(selectedSource);
        if (!visible) continue;
        if (!byPath.has(cp.path)) {
          const displayName = pathBasename(cp.path);
          byPath.set(cp.path, {
            workspacePath: cp.path,
            displayName,
            sessionCount: 0,
          });
          customOnly.add(cp.path);
        }
      }
    }
    return {
      mergedWorkspaces: Array.from(byPath.values()),
      customOnlyWorkspaces: customOnly,
    };
  }, [workspaces, settings.customProjects, selectedSource, archivedOnly]);

  const stateRef = useRef({
    selectedSource,
    selectedWorkspace,
    pinnedOnly,
    archivedOnly,
    search,
    selectedKey,
    statsDays,
    activeTab,
    turnsByKey,
    settings,
  });
  stateRef.current = {
    selectedSource,
    selectedWorkspace,
    pinnedOnly,
    archivedOnly,
    search,
    selectedKey,
    statsDays,
    activeTab,
    turnsByKey,
    settings,
  };

  useEffect(() => {
    applyAppearance(settings);
    setEffectiveTheme(resolveEffectiveTheme(settings.theme));
    saveSettings(settings);
    void api.setCloseToTray(settings.closeToTray).catch(() => {});

    if (settings.theme === "system") {
      const mq = window.matchMedia("(prefers-color-scheme: light)");
      const handler = () => {
        applyAppearance(settings);
        setEffectiveTheme(resolveEffectiveTheme(settings.theme));
      };
      mq.addEventListener("change", handler);
      return () => mq.removeEventListener("change", handler);
    }
  }, [settings]);

  const refreshTraySummary = useCallback(
    async (runningCount: number, localeOverride?: Locale) => {
      try {
        const todayStats = await api.getTokenStats(1);
        await api.updateTrayStatus(
          runningCount,
          todayStats.totalTokens,
          todayStats.estimatedCostUsd,
          localeOverride ?? stateRef.current.settings.locale
        );
      } catch {
        // ignore if tray unavailable
      }
    },
    []
  );

  const activeWorkflowCount = useMemo(
    () => workflowRuns.filter((r) => r.status === "running").length,
    [workflowRuns]
  );
  const waitingWorkflowCount = useMemo(
    () => workflowRuns.filter((r) => r.status === "waiting_human").length,
    [workflowRuns]
  );

  useEffect(() => {
    const timer = window.setTimeout(() => {
      void refreshTraySummary(
        runningTurns.length + activeWorkflowCount,
        settings.locale
      );
    }, 350);
    return () => window.clearTimeout(timer);
  }, [
    runningTurns.length,
    activeWorkflowCount,
    sessions.length,
    settings.locale,
    refreshTraySummary,
  ]);

  const notify = useCallback((msg: string) => {
    setStatusBanner(msg);
    setTimeout(() => {
      setStatusBanner((cur) => (cur === msg ? null : cur));
    }, 3500);
  }, []);

  const runUpdateCheck = useCallback(
    async (silent = false) => {
      setUpdaterState((prev) => ({
        ...prev,
        checking: true,
        checkError: silent ? prev.checkError : null,
      }));
      try {
        const res = await api.checkForUpdates();
        try {
          localStorage.setItem(
            "cli-orbit-last-update-check",
            String(Date.now())
          );
        } catch {
          // ignore
        }
        setUpdaterState((prev) => ({
          ...prev,
          versionInfo: res.current,
          checkResult: res,
          checking: false,
          checkError: null,
        }));
        if (!silent) {
          if (res.hasUpdate) {
            setShowUpdateModal(true);
          } else {
            notify(
              translate(stateRef.current.settings.locale, "update.upToDate")
            );
          }
        }
      } catch (e) {
        const msg = String(e);
        setUpdaterState((prev) => ({
          ...prev,
          checking: false,
          checkError: silent ? prev.checkError : msg,
        }));
        if (!silent) {
          notify(
            translate(stateRef.current.settings.locale, "update.checkFail", {
              err: msg,
            })
          );
        }
      }
    },
    [notify]
  );

  const handleStartUpdateBuild = useCallback(async () => {
    setUpdaterState((prev) => ({
      ...prev,
      stage: "syncing",
      statusMessage: "",
      logs: [],
      buildError: null,
      builtVersion: null,
      builtShortCommit: null,
    }));
    try {
      await api.startBackgroundUpdate();
    } catch (e) {
      const msg = String(e);
      setUpdaterState((prev) => ({
        ...prev,
        stage: "error",
        buildError: msg,
      }));
      notify(msg);
    }
  }, [notify]);

  const handleCancelUpdateBuild = useCallback(async () => {
    try {
      await api.cancelBackgroundUpdate();
    } catch {
      // ignore
    }
  }, []);

  const handleApplyUpdateAndRestart = useCallback(async () => {
    setUpdaterState((prev) => ({ ...prev, stage: "applying" }));
    try {
      await api.applyUpdateAndRestart();
    } catch (e) {
      const msg = String(e);
      setUpdaterState((prev) => ({
        ...prev,
        stage: "ready",
        buildError: msg,
      }));
      notify(msg);
    }
  }, [notify]);

  // Load local version info on mount, listen to background update progress, and run throttled silent check
  useEffect(() => {
    void api
      .getAppVersionInfo()
      .then((info) => {
        setUpdaterState((prev) => ({ ...prev, versionInfo: info }));
      })
      .catch(() => {});

    let unlisten: (() => void) | null = null;
    void listen<UpdateProgressEvent>("app-update-progress", (ev) => {
      const p = ev.payload;
      setUpdaterState((prev) => {
        const nextLogs =
          p.logLine !== null && p.logLine !== undefined
            ? [...prev.logs.slice(-299), p.logLine]
            : prev.logs;
        return {
          ...prev,
          stage: p.stage,
          statusMessage: p.message || prev.statusMessage,
          logs: nextLogs,
          buildError: p.error ?? (p.stage === "error" ? prev.buildError : null),
          builtVersion: p.builtVersion ?? prev.builtVersion,
          builtShortCommit: p.builtShortCommit ?? prev.builtShortCommit,
        };
      });
    }).then((fn) => {
      unlisten = fn;
    });

    const SIX_HOURS_MS = 6 * 60 * 60 * 1000;
    let shouldCheck = true;
    try {
      const last = Number(
        localStorage.getItem("cli-orbit-last-update-check") ?? "0"
      );
      if (last > 0 && Date.now() - last < SIX_HOURS_MS) {
        shouldCheck = false;
      }
    } catch {
      // ignore
    }

    const timer = shouldCheck
      ? window.setTimeout(() => {
          void runUpdateCheck(true);
        }, 4000)
      : null;

    return () => {
      if (timer !== null) window.clearTimeout(timer);
      if (unlisten) unlisten();
    };
  }, [runUpdateCheck]);

  const loadMetadata = useCallback(
    async (
      sourceFilter: CliSource | null,
      onlyArchived = false,
      forceRefresh = false
    ) => {
      setScanningClis(true);
      try {
        const [scanRes, wsRes, archRes] = await Promise.allSettled([
          api.detectClis(forceRefresh),
          api.listWorkspaces(sourceFilter, onlyArchived),
          api.getArchivedCount(),
        ]);
        if (scanRes.status === "fulfilled") {
          setClis(scanRes.value.clis);
          setLastCliScan(scanRes.value.scannedAt);
        } else {
          console.error("Failed to detect CLIs:", scanRes.reason);
        }
        if (wsRes.status === "fulfilled") {
          setWorkspaces(wsRes.value);
        } else {
          console.error("Failed to list workspaces:", wsRes.reason);
        }
        if (archRes.status === "fulfilled") {
          setArchivedCount(archRes.value);
        } else {
          console.error("Failed to get archived count:", archRes.reason);
        }
      } finally {
        setScanningClis(false);
      }
    },
    []
  );

  const loadSessions = useCallback(
    async (
      source: CliSource | null,
      workspacePath: string | null,
      searchText: string,
      onlyPinned: boolean,
      onlyArchived: boolean
    ) => {
      setLoadingList(true);
      try {
        const list = await api.listSessions({
          source,
          workspacePath,
          search: searchText || null,
          pinnedOnly: onlyPinned ? true : null,
          archivedOnly: onlyArchived ? true : null,
          limit: 300,
        });
        setSessions(list);
      } finally {
        setLoadingList(false);
      }
    },
    []
  );

  const loadStats = useCallback(async (days: number | null) => {
    setLoadingStats(true);
    try {
      const report = await api.getTokenStats(days);
      setStats(report);
    } finally {
      setLoadingStats(false);
    }
  }, []);

  const runSync = useCallback(async () => {
    setSyncing(true);
    try {
      const report = await api.syncSessions();
      await Promise.all([
        loadMetadata(selectedSource, archivedOnly, true),
        loadSessions(
          selectedSource,
          selectedWorkspace,
          search,
          pinnedOnly,
          archivedOnly
        ),
        activeTab === "analytics" ? loadStats(statsDays) : Promise.resolve(),
        refreshTraySummary(runningTurns.length),
      ]);
      notify(
        translate(stateRef.current.settings.locale, "app.syncDone", {
          files: report.scannedFiles,
          sessions: report.indexedSessions,
        })
      );
    } catch (e) {
      notify(
        translate(stateRef.current.settings.locale, "app.syncFail", {
          err: String(e),
        })
      );
    } finally {
      setSyncing(false);
    }
  }, [
    loadMetadata,
    loadSessions,
    loadStats,
    refreshTraySummary,
    runningTurns.length,
    selectedSource,
    selectedWorkspace,
    search,
    pinnedOnly,
    archivedOnly,
    activeTab,
    statsDays,
    notify,
  ]);

  const finalizeDraftToSession = useCallback(
    (oldKey: string, sessionId: string) => {
      if (!oldKey || !sessionId || oldKey === sessionId) return;
      migrateSessionComposerPref(oldKey, sessionId, true);
      setMigratedTerminalSession({ from: oldKey, to: sessionId });
      setDrawerStateBySession((prev) => {
        if (!(oldKey in prev)) return prev;
        const target = prev[sessionId];
        const source = prev[oldKey];
        const next = {
          ...prev,
          [sessionId]:
            target && target.tabs.length > 0 ? target : source,
        };
        delete next[oldKey];
        return next;
      });
      setSelectedKey((cur) => (cur === oldKey ? sessionId : cur));
      setCompletedNoticesById((prev) => {
        if (!(oldKey in prev)) return prev;
        const existing = prev[oldKey];
        const next = { ...prev };
        delete next[oldKey];
        next[sessionId] = { ...existing, sessionId };
        return next;
      });
      setCompletionToast((prev) =>
        prev?.sessionId === oldKey ? { ...prev, sessionId } : prev
      );
    },
    [migrateSessionComposerPref]
  );

  const startChatTurn = useCallback(
    async (params: {
      source: CliSource;
      nativeSessionId: string | null;
      targetSessionId: string | null;
      workspacePath: string | null;
      model: string | null;
      executionMode: ExecutionMode;
      reasoningEffort: ReasoningEffort;
      attachments?: import("./types").FileAttachment[];
      prompt: string;
      migrateFromTerminalKey?: string;
      baseMessageCount?: number | null;
      rewriteFromMessageIndex?: number | null;
      skipTrustCheck?: boolean;
    }) => {
      if (
        !params.skipTrustCheck &&
        params.workspacePath &&
        (params.source === "claude" || params.source === "codex")
      ) {
        const trustKey = `${params.source}:${normalizeWorkspacePath(params.workspacePath)}`;
        if (!dismissedTrustKeysRef.current.has(trustKey)) {
          try {
            const status = await api.checkWorkspaceTrust(
              params.source,
              params.workspacePath
            );
            if (!status.trusted) {
              setPendingTrustPrompt({
                mode: "chat",
                workspacePath: params.workspacePath,
                items: [status],
                onProceed: () => {
                  void startChatTurn({ ...params, skipTrustCheck: true });
                },
              });
              return;
            }
          } catch {
            // Non-fatal: proceed normally if trust check fails
          }
        }
      }

      const runId = `run-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const turnKey = params.targetSessionId ?? `draft:${runId}`;
      const normalizedModel = params.model?.trim() ?? "";

      // If starting from compose or continuing a draft session that just resolved,
      // migrate terminal tabs/open-state & clean up any orphaned draft entry right away.
      if (
        params.migrateFromTerminalKey &&
        params.migrateFromTerminalKey !== turnKey
      ) {
        finalizeDraftToSession(params.migrateFromTerminalKey, turnKey);
      }
      if (params.targetSessionId) {
        const curSelected = stateRef.current.selectedKey;
        const draftKeysToClean = Object.entries(turnsByKeyRef.current)
          .filter(
            ([k, t]) =>
              k.startsWith("draft:") &&
              (t.resolvedSessionId === params.targetSessionId ||
                k === curSelected)
          )
          .map(([k]) => k);
        if (draftKeysToClean.length > 0) {
          for (const dk of draftKeysToClean) {
            finalizeDraftToSession(dk, params.targetSessionId);
          }
          setTurnsByKey((prev) => {
            const next = { ...prev };
            for (const dk of draftKeysToClean) {
              delete next[dk];
            }
            return next;
          });
        }
      }

      // Persist chosen model/effort/mode immediately so the conversation composer inherits them
      setSessionComposerPref(turnKey, {
        model: normalizedModel,
        reasoningEffort: params.reasoningEffort,
        executionMode: params.executionMode,
      });
      persistSourceComposerPref(params.source, {
        model: normalizedModel,
        reasoningEffort: params.reasoningEffort,
      });
      setSelectedModel(normalizedModel);
      setReasoningEffort(params.reasoningEffort);
      setExecutionMode(params.executionMode);

      setActiveTab("sessions");
      setComposeTarget(null);
      if (!params.targetSessionId) {
        setArchivedOnly(false);
      }
      setSelectedKey(turnKey);
      clearCompletedNotice(turnKey);
      if (!params.targetSessionId) {
        setDetail(null);
      }

      const baseMessageCount =
        params.baseMessageCount !== undefined
          ? params.baseMessageCount
          : params.targetSessionId === null
          ? 0
          : null;

      const newTurn: ActiveChatTurn = {
        key: turnKey,
        runId,
        source: params.source,
        targetSessionId: params.targetSessionId,
        workspacePath: params.workspacePath,
        model: params.model,
        executionMode: params.executionMode,
        reasoningEffort: params.reasoningEffort,
        prompt: params.prompt,
        startedAt: Date.now(),
        lastActivityAt: Date.now(),
        finishedAt: null,
        commandPreview: "",
        phase: "starting",
        statusMessage: null,
        text: "",
        thinking: "",
        tools: [],
        runtimeLogs: [],
        stderr: [],
        status: "running",
        error: null,
        resolvedSessionId: params.targetSessionId,
        baseMessageCount,
        rewriteFromMessageIndex: params.rewriteFromMessageIndex ?? null,
      };

      setTurnsByKey((prev) => ({ ...prev, [turnKey]: newTurn }));

      try {
        await api.sendChatMessage({
          runId,
          source: params.source,
          nativeSessionId: params.nativeSessionId,
          workspacePath: params.workspacePath,
          model: params.model,
          executionMode: params.executionMode,
          reasoningEffort: params.reasoningEffort,
          rewriteFromMessageIndex: params.rewriteFromMessageIndex ?? null,
          attachments: params.attachments,
          prompt: params.prompt,
        });
      } catch (e) {
        setTurnsByKey((prev) => {
          const cur = prev[turnKey];
          if (!cur || cur.runId !== runId) return prev;
          const now = Date.now();
          return {
            ...prev,
            [turnKey]: {
              ...cur,
              status: "error",
              phase: "error",
              finishedAt: now,
              lastActivityAt: now,
              error: String(e),
            },
          };
        });
      }
    },
    [
      finalizeDraftToSession,
      setTurnsByKey,
      clearCompletedNotice,
      persistSourceComposerPref,
      setSessionComposerPref,
    ]
  );

  const handleSendFollowUp = useCallback(
    (prompt: string, attachments?: import("./types").FileAttachment[]) => {
      if (detail) {
        void startChatTurn({
          source: detail.summary.source,
          nativeSessionId: detail.summary.nativeId,
          targetSessionId: detail.summary.id,
          workspacePath: detail.summary.workspacePath,
          model: selectedModel.trim() || null,
          executionMode,
          reasoningEffort,
          attachments,
          prompt,
          baseMessageCount: detail.messages.length,
        });
        return;
      }
      if (currentTurn?.resolvedSessionId) {
        const nativeId = currentTurn.resolvedSessionId
          .split(":")
          .slice(1)
          .join(":");
        void startChatTurn({
          source: currentTurn.source,
          nativeSessionId: nativeId || null,
          targetSessionId: currentTurn.resolvedSessionId,
          workspacePath: currentTurn.workspacePath,
          model: selectedModel.trim() || null,
          executionMode,
          reasoningEffort,
          attachments,
          prompt,
        });
      }
    },
    [detail, currentTurn, selectedModel, executionMode, reasoningEffort, startChatTurn]
  );

  const handleRewriteMessage = useCallback(
    (
      rawMessageIndex: number,
      prompt: string,
      attachments?: import("./types").FileAttachment[]
    ) => {
      if (!detail) return;
      void startChatTurn({
        source: detail.summary.source,
        nativeSessionId: detail.summary.nativeId,
        targetSessionId: detail.summary.id,
        workspacePath: detail.summary.workspacePath,
        model: selectedModel.trim() || null,
        executionMode,
        reasoningEffort,
        attachments,
        prompt,
        baseMessageCount: rawMessageIndex,
        rewriteFromMessageIndex: rawMessageIndex,
      });
    },
    [detail, selectedModel, executionMode, reasoningEffort, startChatTurn]
  );

  const handleStartComposedChat = useCallback(
    (prompt: string, attachments?: import("./types").FileAttachment[]) => {
      if (!composeTarget) return;
      const target = composeTarget;
      const composeKey = `compose:${target.source}:${target.workspacePath}`;
      setComposeTarget(null);
      void startChatTurn({
        source: target.source,
        nativeSessionId: null,
        targetSessionId: null,
        workspacePath: target.workspacePath,
        model: selectedModel.trim() || null,
        executionMode,
        reasoningEffort,
        attachments,
        prompt,
        migrateFromTerminalKey: composeKey,
      });
    },
    [composeTarget, selectedModel, executionMode, reasoningEffort, startChatTurn]
  );

  const handleAddWorkspace = useCallback(async () => {
    try {
      const picked = await api.pickDirectory();
      if (!picked) return;
      const normalized = normalizeWorkspacePath(picked);
      const displayName = pathBasename(normalized);

      setSettings((prev) => {
        const existingIdx = prev.customProjects.findIndex((p) =>
          pathsEqual(p.path, normalized)
        );
        const nextList = [...prev.customProjects];
        if (existingIdx >= 0) {
          const cur = nextList[existingIdx];
          if (selectedSource === null) {
            nextList[existingIdx] = { ...cur, sources: [] };
          } else if (
            cur.sources.length > 0 &&
            !cur.sources.includes(selectedSource)
          ) {
            nextList[existingIdx] = {
              ...cur,
              sources: [...cur.sources, selectedSource],
            };
          }
        } else {
          nextList.push({
            path: normalized,
            sources: selectedSource ? [selectedSource] : [],
          });
        }
        return { ...prev, customProjects: nextList };
      });

      setActiveTab("sessions");
      setSelectedWorkspace(normalized);
      setComposeTarget(null);
      notify(
        translate(stateRef.current.settings.locale, "app.projectAdded", {
          name: displayName,
        })
      );
    } catch (e) {
      notify(
        translate(stateRef.current.settings.locale, "app.projectAddFail", {
          err: String(e),
        })
      );
    }
  }, [selectedSource, notify]);

  const handleRemoveWorkspace = useCallback(
    (workspacePath: string) => {
      setSettings((prev) => {
        const nextList = prev.customProjects
          .map((cp) => {
            if (cp.path !== workspacePath) return cp;
            if (selectedSource && cp.sources.length > 1) {
              return {
                ...cp,
                sources: cp.sources.filter((s) => s !== selectedSource),
              };
            }
            return null;
          })
          .filter((x): x is NonNullable<typeof x> => x !== null);
        return { ...prev, customProjects: nextList };
      });
      setSelectedWorkspace((cur) => (cur === workspacePath ? null : cur));
      setComposeTarget((cur) =>
        cur?.workspacePath === workspacePath ? null : cur
      );
      notify(
        translate(stateRef.current.settings.locale, "app.projectRemoved")
      );
    },
    [selectedSource, notify]
  );

  const handleQuickNewChat = useCallback(() => {
    if (selectedSource && selectedWorkspace) {
      const cliEntry = clis.find((c) => c.source === selectedSource);
      if (cliEntry && !cliEntry.installed) {
        notify(
          translate(stateRef.current.settings.locale, "app.cliNotInstalled", {
            cli: cliEntry.displayName,
          })
        );
        setShowNewChatModal(true);
        return;
      }
      const saved = getSavedSourceComposerPref(
        stateRef.current.settings,
        selectedSource
      );
      setActiveTab("sessions");
      setSelectedKey(null);
      setDetail(null);
      setSelectedModel(saved.model);
      setReasoningEffort(saved.reasoningEffort);
      setExecutionMode(stateRef.current.settings.defaultExecutionMode);
      setComposeTarget({
        source: selectedSource,
        workspacePath: selectedWorkspace,
      });
      return;
    }
    setShowNewChatModal(true);
  }, [selectedSource, selectedWorkspace, clis, notify]);

  const handleCancelTurn = useCallback(
    async (runId: string) => {
      try {
        await api.cancelChat(runId);
        notify(translate(stateRef.current.settings.locale, "app.stopping"));
      } catch (e) {
        notify(
          translate(stateRef.current.settings.locale, "app.stopFail", {
            err: String(e),
          })
        );
      }
    },
    [notify]
  );

  const handleDismissTurn = useCallback((turnKey: string) => {
    setTurnsByKey((prev) => {
      const next = { ...prev };
      delete next[turnKey];
      return next;
    });
    setSelectedKey((cur) => (cur === turnKey ? null : cur));
  }, []);

  const handleRetryTurn = useCallback(
    (
      turn: ActiveChatTurn,
      options?: { executionModeOverride?: ExecutionMode; skipTrustCheck?: boolean }
    ) => {
      // Remove old errored turn first if it was a draft
      if (turn.key.startsWith("draft:")) {
        setTurnsByKey((prev) => {
          const next = { ...prev };
          delete next[turn.key];
          return next;
        });
      }
      const nativeId =
        turn.targetSessionId && detail?.summary.id === turn.targetSessionId
          ? detail.summary.nativeId
          : turn.targetSessionId
          ? turn.targetSessionId.split(":").slice(1).join(":")
          : null;

      void startChatTurn({
        source: turn.source,
        nativeSessionId: nativeId,
        targetSessionId: turn.targetSessionId,
        workspacePath: turn.workspacePath,
        model: turn.model,
        executionMode: options?.executionModeOverride ?? turn.executionMode,
        reasoningEffort: turn.reasoningEffort,
        prompt: turn.prompt,
        baseMessageCount:
          turn.baseMessageCount ??
          (turn.targetSessionId && detail?.summary.id === turn.targetSessionId
            ? detail.messages.length
            : turn.targetSessionId === null
            ? 0
            : null),
        rewriteFromMessageIndex: turn.rewriteFromMessageIndex ?? null,
        skipTrustCheck: options?.skipTrustCheck,
      });
    },
    [detail, startChatTurn]
  );

  const handleTrustAndRetryTurn = useCallback(
    (turn: ActiveChatTurn) => {
      if (!turn.workspacePath) return;
      void (async () => {
        try {
          await api.trustWorkspace(turn.source, turn.workspacePath!);
          notify(
            translate(stateRef.current.settings.locale, "trust.trustedToast", {
              cli: SOURCE_META[turn.source].label,
            })
          );
          handleRetryTurn(turn, { skipTrustCheck: true });
        } catch (err) {
          notify(
            translate(stateRef.current.settings.locale, "trust.trustFailToast", {
              err: String(err),
            })
          );
        }
      })();
    },
    [handleRetryTurn, notify]
  );

  const handleRetryTurnWithMode = useCallback(
    (turn: ActiveChatTurn, mode: ExecutionMode) => {
      setExecutionMode(mode);
      const key = turn.targetSessionId ?? selectedKey;
      if (key) {
        const prev = getSessionComposerPref(key);
        setSessionComposerPref(key, {
          model: prev?.model ?? turn.model ?? selectedModel,
          reasoningEffort: prev?.reasoningEffort ?? turn.reasoningEffort,
          executionMode: mode,
        });
      }
      handleRetryTurn(turn, { executionModeOverride: mode, skipTrustCheck: true });
    },
    [handleRetryTurn, selectedKey, selectedModel, getSessionComposerPref, setSessionComposerPref]
  );

  const handleTogglePin = useCallback(
    async (sessionId: string) => {
      try {
        const pinned = await api.togglePinSession(sessionId);
        const cur = stateRef.current;
        void loadSessions(
          cur.selectedSource,
          cur.selectedWorkspace,
          cur.search,
          cur.pinnedOnly,
          cur.archivedOnly
        );
        setDetail((prev) =>
          prev && prev.summary.id === sessionId
            ? { ...prev, summary: { ...prev.summary, pinned } }
            : prev
        );
        notify(
          translate(
            stateRef.current.settings.locale,
            pinned ? "app.pinned" : "app.unpinned"
          )
        );
      } catch (e) {
        notify(
          translate(stateRef.current.settings.locale, "app.pinFail", {
            err: String(e),
          })
        );
      }
    },
    [loadSessions, notify]
  );

  const handleToggleArchive = useCallback(
    async (sessionId: string) => {
      try {
        const archived = await api.toggleArchiveSession(sessionId);
        const cur = stateRef.current;
        await Promise.all([
          loadSessions(
            cur.selectedSource,
            cur.selectedWorkspace,
            cur.search,
            cur.pinnedOnly,
            cur.archivedOnly
          ),
          api
            .listWorkspaces(cur.selectedSource, cur.archivedOnly)
            .then(setWorkspaces),
          api.detectClis(false).then((scan) => {
            setClis(scan.clis);
            setLastCliScan(scan.scannedAt);
          }),
          api.getArchivedCount().then(setArchivedCount),
        ]);
        setDetail((prev) =>
          prev && prev.summary.id === sessionId
            ? { ...prev, summary: { ...prev.summary, archived } }
            : prev
        );
        notify(
          translate(
            stateRef.current.settings.locale,
            archived ? "app.archived" : "app.unarchived"
          )
        );
      } catch (e) {
        notify(
          translate(stateRef.current.settings.locale, "app.archiveFail", {
            err: String(e),
          })
        );
      }
    },
    [loadSessions, notify]
  );

  const handleConfirmDelete = useCallback(async () => {
    if (!deleteTarget || deletingSession) return;
    const target = deleteTarget;
    setDeletingSession(true);
    try {
      await api.deleteArchivedSession(target.id);
      removeSessionComposerPref(target.id);
      setDeleteTarget(null);
      setDeletedTerminalSessionId(target.id);
      setDrawerStateBySession((prev) => {
        if (!(target.id in prev)) return prev;
        const next = { ...prev };
        delete next[target.id];
        return next;
      });
      const cur = stateRef.current;
      if (cur.selectedKey === target.id) {
        setSelectedKey(null);
        setDetail(null);
      }
      await Promise.all([
        loadSessions(
          cur.selectedSource,
          cur.selectedWorkspace,
          cur.search,
          cur.pinnedOnly,
          cur.archivedOnly
        ),
        api
          .listWorkspaces(cur.selectedSource, cur.archivedOnly)
          .then(setWorkspaces),
        api.detectClis(false).then((scan) => {
          setClis(scan.clis);
          setLastCliScan(scan.scannedAt);
        }),
        api.getArchivedCount().then(setArchivedCount),
        refreshTraySummary(
          Object.values(cur.turnsByKey).filter((t) => t.status === "running")
            .length
        ),
      ]);
      notify(translate(stateRef.current.settings.locale, "app.deleted"));
    } catch (e) {
      notify(
        translate(stateRef.current.settings.locale, "app.deleteFail", {
          err: String(e),
        })
      );
    } finally {
      setDeletingSession(false);
    }
  }, [
    deleteTarget,
    deletingSession,
    loadSessions,
    notify,
    refreshTraySummary,
    removeSessionComposerPref,
  ]);

  useEffect(() => {
    if (!deleteTarget) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !deletingSession) {
        setDeleteTarget(null);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [deleteTarget, deletingSession]);

  const handleOpenHandoff = useCallback(
    async (sessionId: string) => {
      try {
        const draft = await api.buildHandoffPrompt(sessionId);
        setHandoffDraft(draft);
      } catch (e) {
        notify(
          translate(stateRef.current.settings.locale, "app.handoffFail", {
            err: String(e),
          })
        );
      }
    },
    [notify]
  );

  // Cache-first (SWR) startup: render SQLite + cached CLI snapshot immediately,
  // then sync session transcripts in the background without blocking first paint.
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      await Promise.allSettled([
        loadSessions(null, null, "", false, false),
        loadMetadata(null, false, false),
      ]);
      if (cancelled) return;
      setSyncing(true);
      try {
        const report = await api.syncSessions();
        if (
          !cancelled &&
          (report.indexedSessions > 0 || report.removedSessions > 0)
        ) {
          const cur = stateRef.current;
          await Promise.allSettled([
            loadMetadata(cur.selectedSource, cur.archivedOnly, false),
            loadSessions(
              cur.selectedSource,
              cur.selectedWorkspace,
              cur.search,
              cur.pinnedOnly,
              cur.archivedOnly
            ),
            refreshTraySummary(
              Object.values(cur.turnsByKey).filter(
                (t) => t.status === "running"
              ).length
            ),
          ]);
        }
      } catch (err) {
        console.error("Initial background session sync failed:", err);
      } finally {
        if (!cancelled) setSyncing(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [loadMetadata, loadSessions, refreshTraySummary]);

  // Subscribe to real-time FSEvents, auto CLI updates, streaming chat, and Tray actions
  useEffect(() => {
    const unlistenSessions = listen<SyncReport>("sessions-updated", (event) => {
      const report = event.payload;
      const cur = stateRef.current;

      void loadSessions(
        cur.selectedSource,
        cur.selectedWorkspace,
        cur.search,
        cur.pinnedOnly,
        cur.archivedOnly
      );
      void api
        .listWorkspaces(cur.selectedSource, cur.archivedOnly)
        .then(setWorkspaces);
      void api.getArchivedCount().then(setArchivedCount);
      void api.detectClis(false).then((scan) => {
        setClis(scan.clis);
        setLastCliScan(scan.scannedAt);
      });
      void refreshTraySummary(
        Object.values(cur.turnsByKey).filter((t) => t.status === "running").length
      );

      if (cur.activeTab === "analytics") {
        void loadStats(cur.statsDays);
      }

      const completedToClean: { oldKey: string; sessionId: string }[] = [];
      for (const t of Object.values(turnsByKeyRef.current)) {
        if (
          t.status === "done" &&
          t.resolvedSessionId &&
          report.updatedSessionIds.includes(t.resolvedSessionId)
        ) {
          completedToClean.push({
            oldKey: t.key,
            sessionId: t.resolvedSessionId,
          });
        }
      }

      if (completedToClean.length > 0) {
        const selectedCompleted = completedToClean.filter(
          (item) =>
            cur.selectedKey === item.oldKey ||
            cur.selectedKey === item.sessionId
        );
        const backgroundCompleted = completedToClean.filter(
          (item) =>
            cur.selectedKey !== item.oldKey &&
            cur.selectedKey !== item.sessionId
        );

        if (backgroundCompleted.length > 0) {
          setTurnsByKey((prev) => {
            const next = { ...prev };
            for (const item of backgroundCompleted) {
              delete next[item.oldKey];
            }
            return next;
          });
          for (const item of backgroundCompleted) {
            if (item.oldKey !== item.sessionId) {
              finalizeDraftToSession(item.oldKey, item.sessionId);
            }
          }
        }

        for (const item of selectedCompleted) {
          void api
            .getSessionDetail(item.sessionId)
            .then((d) => {
              const curTurn = turnsByKeyRef.current[item.oldKey];
              if (
                curTurn &&
                curTurn.status === "done" &&
                curTurn.baseMessageCount !== null &&
                d.messages.length <= curTurn.baseMessageCount
              ) {
                // Keep the completed turn visible until the new turn is indexed on disk
                return;
              }
              setTurnsByKey((prev) => {
                if (!(item.oldKey in prev)) return prev;
                const next = { ...prev };
                delete next[item.oldKey];
                return next;
              });
              if (item.oldKey !== item.sessionId) {
                finalizeDraftToSession(item.oldKey, item.sessionId);
              }
              const latest = stateRef.current;
              if (
                latest.selectedKey === item.oldKey ||
                latest.selectedKey === item.sessionId
              ) {
                setSelectedKey(item.sessionId);
                setDetail(d);
              }
            })
            .catch(() => {
              // Leave the completed turn for trySyncCompleted retries
            });
        }
        return;
      }

      const hasActiveTurnOnSelected = Object.values(turnsByKeyRef.current).some(
        (t) =>
          (t.status === "running" || t.status === "done") &&
          (t.key === cur.selectedKey || t.resolvedSessionId === cur.selectedKey)
      );
      if (
        cur.selectedKey &&
        !cur.selectedKey.startsWith("draft:") &&
        !hasActiveTurnOnSelected &&
        report.updatedSessionIds.includes(cur.selectedKey)
      ) {
        void api.getSessionDetail(cur.selectedKey).then(setDetail);
      }
    });

    const unlistenClis = listen<CliScanResult>("clis-updated", (event) => {
      const scan = event.payload;
      setClis(scan.clis);
      setLastCliScan(scan.scannedAt);
      const installed = scan.clis.filter((c) => c.installed).length;
      notify(
        translate(stateRef.current.settings.locale, "app.cliUpdated", {
          count: installed,
        })
      );
    });

    const unlistenTray = listen<string>("tray-action", (event) => {
      if (event.payload === "new-chat") {
        setShowNewChatModal(true);
      } else if (
        event.payload === "analytics" ||
        event.payload === "analytics-today"
      ) {
        if (event.payload === "analytics-today") {
          setStatsDays(1);
        }
        setActiveTab("analytics");
      }
    });

    const unlistenNotification = listen<string>(
      "notification-clicked",
      (event) => {
        const sid = event.payload;
        if (!sid) return;
        setActiveTab("sessions");
        setComposeTarget(null);
        setArchivedOnly(false);
        setSelectedKey(sid);
      }
    );

    const unlistenChat = listen<ChatStreamEvent>("chat-stream", (event) => {
      const ev = event.payload;
      const curSnapshot = stateRef.current;
      const matchedEntry = Object.entries(curSnapshot.turnsByKey).find(
        ([, t]) => t.runId === ev.runId
      );
      const origTurnKey = matchedEntry ? matchedEntry[0] : null;
      const origTurn = matchedEntry ? matchedEntry[1] : null;

      setTurnsByKey((prev) => {
        const entry = Object.entries(prev).find(
          ([, t]) => t.runId === ev.runId
        );
        if (!entry) return prev;
        const [k, t] = entry;
        const now = Date.now();
        let updated: ActiveChatTurn = t;
        const appendLog = (
          logs: ActiveChatTurn["runtimeLogs"],
          item: Omit<ActiveChatTurn["runtimeLogs"][number], "id" | "ts"> & {
            id?: string;
          }
        ) => {
          const id = item.id ?? `log-${now}-${logs.length}`;
          const existingIdx = item.id
            ? logs.findIndex((l) => l.id === item.id)
            : -1;
          if (existingIdx >= 0) {
            const copy = [...logs];
            copy[existingIdx] = {
              ...copy[existingIdx],
              label: item.label || copy[existingIdx].label,
              detail: item.detail || copy[existingIdx].detail,
              status: item.status ?? copy[existingIdx].status,
            };
            return copy;
          }
          return [...logs.slice(-79), { ...item, id, ts: now }];
        };

        switch (ev.type) {
          case "started":
            updated = {
              ...t,
              commandPreview: ev.commandPreview,
              lastActivityAt: now,
              runtimeLogs: appendLog(t.runtimeLogs, {
                id: "started",
                kind: "status",
                label: "CLI process started",
                detail: ev.commandPreview,
                status: "done",
              }),
            };
            break;
          case "session_resolved": {
            migrateSessionComposerPref(k, ev.sessionId, false);
            updated = {
              ...t,
              resolvedSessionId: ev.sessionId,
              phase: t.phase === "starting" ? "connected" : t.phase,
              lastActivityAt: now,
              runtimeLogs: appendLog(t.runtimeLogs, {
                id: `session-${ev.sessionId}`,
                kind: "status",
                label: "Session connected",
                detail: ev.nativeSessionId,
                status: "done",
              }),
            };
            break;
          }
          case "status": {
            const stage =
              ev.stage === "connected" ||
              ev.stage === "thinking" ||
              ev.stage === "tool" ||
              ev.stage === "responding" ||
              ev.stage === "waiting_input"
                ? ev.stage
                : t.phase;
            updated = {
              ...t,
              phase: stage,
              statusMessage: ev.message,
              lastActivityAt: now,
              runtimeLogs: appendLog(t.runtimeLogs, {
                kind: "status",
                label: ev.message,
              }),
            };
            break;
          }
          case "interaction_required": {
            const label =
              ev.interaction.kind === "ask_user_question"
                ? `AskUserQuestion`
                : ev.interaction.toolName;
            const detailMsg =
              ev.interaction.kind === "ask_user_question"
                ? ev.interaction.questions[0]?.question || ""
                : ev.interaction.decisionReason || "";
            updated = {
              ...t,
              phase: "waiting_input",
              pendingInteraction: ev.interaction,
              statusMessage: detailMsg || label,
              lastActivityAt: now,
              runtimeLogs: appendLog(t.runtimeLogs, {
                id: `interaction-${ev.interaction.requestId}`,
                kind: "status",
                label,
                detail: detailMsg,
              }),
            };
            break;
          }
          case "interaction_resolved":
            updated = {
              ...t,
              phase: t.phase === "waiting_input" ? "thinking" : t.phase,
              pendingInteraction:
                t.pendingInteraction?.requestId === ev.requestId
                  ? null
                  : t.pendingInteraction,
              lastActivityAt: now,
            };
            break;
          case "text_delta":
            updated = {
              ...t,
              text: t.text + ev.text,
              phase: "responding",
              statusMessage: null,
              lastActivityAt: now,
            };
            break;
          case "text_replace":
            updated = {
              ...t,
              text: ev.text,
              phase: "responding",
              statusMessage: null,
              lastActivityAt: now,
            };
            break;
          case "thinking_delta": {
            const hadThinking = t.thinking.length > 0;
            updated = {
              ...t,
              thinking: t.thinking + ev.text,
              phase: t.text ? t.phase : "thinking",
              lastActivityAt: now,
              runtimeLogs: hadThinking
                ? t.runtimeLogs
                : appendLog(t.runtimeLogs, {
                    id: "thinking-start",
                    kind: "thinking",
                    label: "Thinking…",
                  }),
            };
            break;
          }
          case "thinking_replace": {
            const hadThinking = t.thinking.length > 0;
            updated = {
              ...t,
              thinking: ev.text,
              phase: t.text ? t.phase : "thinking",
              lastActivityAt: now,
              runtimeLogs: hadThinking
                ? t.runtimeLogs
                : appendLog(t.runtimeLogs, {
                    id: "thinking-start",
                    kind: "thinking",
                    label: "Thinking…",
                  }),
            };
            break;
          }
          case "tool_activity": {
            const toolStatus = ev.status ?? "running";
            const callId =
              ev.callId?.trim() || `tool-${t.tools.length}-${ev.name}`;
            const existingIdx = ev.callId
              ? t.tools.findIndex((item) => item.id === callId)
              : -1;
            const nextTools = [...t.tools];
            let effectiveName = ev.name;
            let effectiveDetail = ev.detail;
            if (existingIdx >= 0) {
              const prevTool = nextTools[existingIdx];
              effectiveName = prevTool.name || ev.name;
              effectiveDetail = ev.detail || prevTool.detail;
              nextTools[existingIdx] = {
                ...prevTool,
                name: effectiveName,
                detail: effectiveDetail,
                status: toolStatus,
                finishedAt:
                  toolStatus === "done" || toolStatus === "error"
                    ? now
                    : prevTool.finishedAt,
              };
            } else {
              nextTools.push({
                id: callId,
                name: ev.name,
                detail: ev.detail,
                status: toolStatus,
                startedAt: now,
                finishedAt:
                  toolStatus === "done" || toolStatus === "error" ? now : null,
              });
            }
            const anyRunning = nextTools.some((item) => item.status === "running");
            updated = {
              ...t,
              tools: nextTools,
              phase: anyRunning ? "tool" : t.text ? "responding" : "thinking",
              statusMessage: anyRunning
                ? `${effectiveName}${effectiveDetail ? `: ${effectiveDetail}` : ""}`
                : t.statusMessage,
              lastActivityAt: now,
              runtimeLogs: appendLog(t.runtimeLogs, {
                id: `tool:${callId}`,
                kind: "tool",
                label: effectiveName,
                detail: effectiveDetail,
                status: toolStatus,
              }),
            };
            break;
          }
          case "stderr_line":
            updated = {
              ...t,
              stderr: [...t.stderr, ev.line],
              lastActivityAt: now,
              runtimeLogs: appendLog(t.runtimeLogs, {
                kind: "stderr",
                label: "stderr",
                detail: ev.line,
              }),
            };
            break;
          case "completed": {
            const resolvedSid = ev.sessionId ?? t.resolvedSessionId;
            const finalizedTools = t.tools.map((item) =>
              item.status === "running"
                ? {
                    ...item,
                    status: (ev.error ? "error" : "done") as "done" | "error",
                    finishedAt: now,
                  }
                : item
            );
            updated = {
              ...t,
              tools: finalizedTools,
              resolvedSessionId: resolvedSid,
              status: ev.error ? "error" : "done",
              phase: ev.error ? "error" : "done",
              finishedAt: now,
              lastActivityAt: now,
              error: ev.error,
              pendingInteraction: null,
              runtimeLogs: appendLog(t.runtimeLogs, {
                id: "completed",
                kind: ev.error ? "error" : "status",
                label: ev.error ? "Failed" : "Completed",
                detail: ev.error ?? `exit ${ev.exitCode}`,
                status: ev.error ? "error" : "done",
              }),
            };
            break;
          }
        }
        return { ...prev, [k]: updated };
      });

      if (ev.type === "interaction_required") {
        cleanupInteractionUiState(ev.interaction.requestId);
      } else if (ev.type === "interaction_resolved") {
        cleanupInteractionUiState(ev.requestId);
      } else if (ev.type === "completed") {
        if (origTurn?.pendingInteraction?.requestId) {
          cleanupInteractionUiState(origTurn.pendingInteraction.requestId);
        }
        const resolvedSid = ev.sessionId ?? origTurn?.resolvedSessionId ?? null;
        if (origTurnKey && resolvedSid && origTurnKey !== resolvedSid) {
          migrateSessionComposerPref(origTurnKey, resolvedSid, false);
        }
        const targetNoticeId =
          resolvedSid ?? origTurn?.targetSessionId ?? origTurnKey;
        if (targetNoticeId && origTurn) {
          const isViewingNow =
            curSnapshot.activeTab === "sessions" &&
            (curSnapshot.selectedKey === targetNoticeId ||
              (origTurnKey !== null &&
                curSnapshot.selectedKey === origTurnKey));
          const notice: CompletedSessionNotice = {
            sessionId: targetNoticeId,
            source: origTurn.source,
            workspacePath: origTurn.workspacePath,
            status: ev.error ? "error" : "done",
            prompt: origTurn.prompt,
            error: ev.error,
            completedAt: Date.now(),
            unread: !isViewingNow,
          };
          setCompletedNoticesById((prev) => {
            const next = { ...prev };
            if (origTurnKey && origTurnKey !== targetNoticeId) {
              delete next[origTurnKey];
            }
            next[targetNoticeId] = notice;
            return next;
          });
          if (isViewingNow && !ev.error) {
            window.setTimeout(() => {
              setCompletedNoticesById((prev) => {
                if (prev[targetNoticeId]?.completedAt !== notice.completedAt) {
                  return prev;
                }
                const next = { ...prev };
                delete next[targetNoticeId];
                return next;
              });
            }, 5500);
          }
          showCompletionToast(notice);
        }
        if (curSnapshot.settings.notifyOnComplete && origTurn) {
          const cliLabel = SOURCE_META[origTurn.source].label;
          const body = ev.error
            ? translate(curSnapshot.settings.locale, "app.notifyError", {
                cli: cliLabel,
                err: ev.error.slice(0, 80),
              })
            : translate(curSnapshot.settings.locale, "app.notifyDone", {
                cli: cliLabel,
                prompt: origTurn.prompt.slice(0, 48),
              });
          const targetSessionId =
            resolvedSid ?? origTurn.targetSessionId ?? origTurnKey;
          void api
            .sendNotification("CliOrbit", body, targetSessionId)
            .catch(() => {});
        }

        if (!ev.error && resolvedSid) {
          const sid = resolvedSid;
          const baseCount = origTurn?.baseMessageCount ?? null;
          const retryDelays = [250, 700, 1600, 3000];
          const trySyncCompleted = (attempt: number) => {
            setTimeout(() => {
              // If already cleaned up by sessions-updated watcher, skip
              const stillExists = Object.values(turnsByKeyRef.current).some(
                (t) => t.runId === ev.runId
              );
              if (!stillExists && attempt > 0) return;
              void api
                .getSessionDetail(sid)
                .then((d) => {
                  const activeStillExists = Object.values(
                    turnsByKeyRef.current
                  ).some((t) => t.runId === ev.runId);
                  if (!activeStillExists) return;
                  if (
                    attempt + 1 < retryDelays.length &&
                    ((baseCount !== null && d.messages.length <= baseCount) ||
                      d.messages.length === 0)
                  ) {
                    trySyncCompleted(attempt + 1);
                    return;
                  }
                  setTurnsByKey((prev) => {
                    const next = { ...prev };
                    for (const [k, t] of Object.entries(prev)) {
                      if (t.runId === ev.runId && t.status === "done") {
                        delete next[k];
                      }
                    }
                    return next;
                  });
                  if (origTurnKey && origTurnKey !== sid) {
                    finalizeDraftToSession(origTurnKey, sid);
                  }
                  const latest = stateRef.current;
                  if (
                    latest.selectedKey === sid ||
                    (origTurnKey && latest.selectedKey === origTurnKey) ||
                    latest.selectedKey === `draft:${ev.runId}`
                  ) {
                    setSelectedKey(sid);
                    setDetail(d);
                  }
                  void loadSessions(
                    latest.selectedSource,
                    latest.selectedWorkspace,
                    latest.search,
                    latest.pinnedOnly,
                    latest.archivedOnly
                  );
                })
                .catch(() => {
                  if (attempt + 1 < retryDelays.length) {
                    trySyncCompleted(attempt + 1);
                  }
                });
            }, retryDelays[attempt]);
          };
          trySyncCompleted(0);
        }
      }
    });

    const unlistenWfUpdated = listen<WorkflowRunDetail>(
      "workflow-run-updated",
      (event) => {
        const detail = event.payload;
        if (!detail?.run) return;
        const r = detail.run;
        const curStage =
          r.stages[r.currentStageIndex] ?? r.stages[r.stages.length - 1];
        const summary: WorkflowRunSummary = {
          id: r.id,
          templateName: r.templateName,
          workspacePath: r.workspacePath,
          goal: r.goal,
          status: r.status,
          currentStageIndex: r.currentStageIndex,
          totalStages: r.stages.length,
          currentStageName: curStage?.name ?? "",
          pauseReason: r.pauseReason,
          worktreeBranch: r.worktreeBranch ?? null,
          worktreeCleaned: Boolean(r.worktreeCleaned),
          createdAt: r.createdAt,
          updatedAt: r.updatedAt,
          finishedAt: r.finishedAt,
        };
        setWorkflowRuns((prev) => {
          const filtered = prev.filter((item) => item.id !== summary.id);
          return [summary, ...filtered].sort(
            (a, b) => b.updatedAt - a.updatedAt
          );
        });
        if (selectedWorkflowRunIdRef.current === r.id) {
          setSelectedWorkflowDetail(detail);
        }
        if (
          r.status === "completed" ||
          r.status === "cancelled" ||
          r.status === "failed"
        ) {
          const prefix = `wf-${r.id}-`;
          setWorkflowStreamByStageRunId((prev) => {
            let changed = false;
            const next: Record<string, ActiveChatTurn> = {};
            for (const [k, v] of Object.entries(prev)) {
              if (v.runId.startsWith(prefix)) {
                changed = true;
              } else {
                next[k] = v;
              }
            }
            return changed ? next : prev;
          });
        }
        if (r.status === "waiting_human") {
          const key =
            r.pauseReason === "interrupted_by_user"
              ? "wf.toastInterrupted"
              : "wf.toastWaiting";
          notify(
            translate(stateRef.current.settings.locale, key, {
              name: r.templateName,
            })
          );
        } else if (r.status === "completed") {
          notify(
            translate(stateRef.current.settings.locale, "wf.toastCompleted", {
              name: r.templateName,
            })
          );
        }
      }
    );

    const unlistenWfStream = listen<WorkflowStepStreamEvent>(
      "workflow-step-stream",
      (event) => {
        const payload = event.payload;
        const wfDetail = selectedWorkflowDetailRef.current;
        setWorkflowStreamByStageRunId((prev) =>
          applyWorkflowStreamEvent(prev, payload, wfDetail)
        );
        const ev = payload.event;
        if (ev.type === "interaction_required") {
          waitingWfReqIdByStageRef.current.set(
            payload.stageRunId,
            ev.interaction.requestId
          );
          cleanupInteractionUiState(ev.interaction.requestId);
          setWaitingWfRunByStageRunId((prev) => ({
            ...prev,
            [payload.stageRunId]: payload.workflowRunId,
          }));
        } else if (ev.type === "interaction_resolved") {
          waitingWfReqIdByStageRef.current.delete(payload.stageRunId);
          cleanupInteractionUiState(ev.requestId);
          setWaitingWfRunByStageRunId((prev) => {
            if (!(payload.stageRunId in prev)) return prev;
            const next = { ...prev };
            delete next[payload.stageRunId];
            return next;
          });
        } else if (ev.type === "completed") {
          const reqId = waitingWfReqIdByStageRef.current.get(payload.stageRunId);
          waitingWfReqIdByStageRef.current.delete(payload.stageRunId);
          if (reqId) cleanupInteractionUiState(reqId);
          setWaitingWfRunByStageRunId((prev) => {
            if (!(payload.stageRunId in prev)) return prev;
            const next = { ...prev };
            delete next[payload.stageRunId];
            return next;
          });
        }
      }
    );

    return () => {
      void unlistenSessions.then((fn) => fn());
      void unlistenClis.then((fn) => fn());
      void unlistenTray.then((fn) => fn());
      void unlistenNotification.then((fn) => fn());
      void unlistenChat.then((fn) => fn());
      void unlistenWfUpdated.then((fn) => fn());
      void unlistenWfStream.then((fn) => fn());
    };
  }, [
    loadSessions,
    loadStats,
    notify,
    refreshTraySummary,
    finalizeDraftToSession,
    migrateSessionComposerPref,
    cleanupInteractionUiState,
    setTurnsByKey,
    showCompletionToast,
  ]);

  const didInitWorkspacesRef = useRef(false);
  useEffect(() => {
    if (!didInitWorkspacesRef.current) {
      didInitWorkspacesRef.current = true;
      return;
    }
    void api
      .listWorkspaces(selectedSource, archivedOnly)
      .then(setWorkspaces);
  }, [selectedSource, archivedOnly]);

  const didInitSessionsRef = useRef(false);
  useEffect(() => {
    if (!didInitSessionsRef.current) {
      didInitSessionsRef.current = true;
      return;
    }
    const timer = setTimeout(() => {
      void loadSessions(
        selectedSource,
        selectedWorkspace,
        search,
        pinnedOnly,
        archivedOnly
      );
    }, 140);
    return () => clearTimeout(timer);
  }, [
    selectedSource,
    selectedWorkspace,
    search,
    pinnedOnly,
    archivedOnly,
    loadSessions,
  ]);

  useEffect(() => {
    if (activeTab === "analytics") {
      void loadStats(statsDays);
    }
  }, [activeTab, statsDays, loadStats]);

  useEffect(() => {
    if (!selectedKey) {
      setDetail(null);
      return;
    }

    const savedPref = getSessionComposerPref(selectedKey);
    if (savedPref) {
      setSelectedModel(savedPref.model);
      setReasoningEffort(savedPref.reasoningEffort);
      setExecutionMode(savedPref.executionMode);
    } else {
      const turnForKey =
        stateRef.current.turnsByKey[selectedKey] ??
        Object.values(stateRef.current.turnsByKey).find(
          (t) => t.resolvedSessionId === selectedKey
        );
      if (turnForKey) {
        const model = turnForKey.model ?? "";
        setSessionComposerPref(selectedKey, {
          model,
          reasoningEffort: turnForKey.reasoningEffort,
          executionMode: turnForKey.executionMode,
        });
        setSelectedModel(model);
        setReasoningEffort(turnForKey.reasoningEffort);
        setExecutionMode(turnForKey.executionMode);
      } else {
        const saved = getSavedSourceComposerPref(
          stateRef.current.settings,
          sourceFromSessionKey(selectedKey)
        );
        setSelectedModel(saved.model);
        setReasoningEffort(saved.reasoningEffort);
        setExecutionMode(stateRef.current.settings.defaultExecutionMode);
      }
    }

    if (selectedKey.startsWith("draft:")) {
      setDetail(null);
      return;
    }
    let cancelled = false;
    setLoadingDetail(true);
    api
      .getSessionDetail(selectedKey)
      .then((res) => {
        if (!cancelled) setDetail(res);
      })
      .catch((err) => {
        console.error("Failed to load session detail:", err);
      })
      .finally(() => {
        if (!cancelled) setLoadingDetail(false);
      });
    return () => {
      cancelled = true;
    };
  }, [selectedKey, getSessionComposerPref, setSessionComposerPref]);

  const activeTerminalSessionKey =
    detail?.summary.id ??
    (selectedKey && !selectedKey.startsWith("draft:") ? selectedKey : null) ??
    currentTurn?.resolvedSessionId ??
    currentTurn?.key ??
    selectedKey ??
    (composeTarget
      ? `compose:${composeTarget.source}:${composeTarget.workspacePath}`
      : "workspace:default");

  const activeTerminalSessionKeyRef = useRef(activeTerminalSessionKey);
  activeTerminalSessionKeyRef.current = activeTerminalSessionKey;

  const activeTerminalStats =
    terminalStatsBySession[activeTerminalSessionKey] ?? {
      total: 0,
      running: 0,
      tabs: [],
    };

  const inferredProjectRoot = useMemo(() => {
    if (!detail) return null;
    return inferProjectRoot(detail.touchedFiles, detail.summary.workspacePath);
  }, [detail]);

  const conversationTurns = useMemo(() => {
    if (!detail) return [];
    return analyzeConversationTurns(detail.messages, inferredProjectRoot);
  }, [detail, inferredProjectRoot]);

  // Reset per-session selected turn & summary popover when switching sessions
  useEffect(() => {
    setSelectedTurnNumber(null);
    setSummaryPopoverOpen(false);
  }, [detail?.summary.id]);

  const activeGitRoot =
    inferredProjectRoot ??
    detail?.summary.workspacePath ??
    composeTarget?.workspacePath ??
    currentTurn?.workspacePath ??
    selectedWorkspace ??
    null;

  const refreshGitInfo = useCallback(async () => {
    if (!activeGitRoot) {
      setGitInfo(null);
      return;
    }
    setLoadingGit(true);
    try {
      const report = await api.gitStatus(activeGitRoot);
      setGitInfo(report);
    } catch {
      setGitInfo(null);
    } finally {
      setLoadingGit(false);
    }
  }, [activeGitRoot]);

  useEffect(() => {
    void refreshGitInfo();
  }, [refreshGitInfo]);

  const currentDrawerState = drawerStateBySession[activeTerminalSessionKey];
  const currentDrawerTabs = currentDrawerState?.tabs ?? [];

  const currentActiveDrawerTabId = useMemo(() => {
    const preferred = currentDrawerState?.activeTabId ?? null;
    if (preferred && currentDrawerTabs.some((t) => t.id === preferred)) {
      return preferred;
    }
    return currentDrawerTabs[0]?.id ?? null;
  }, [currentDrawerState?.activeTabId, currentDrawerTabs]);

  const currentActiveDrawerTab = useMemo(
    () =>
      currentDrawerTabs.find((t) => t.id === currentActiveDrawerTabId) ?? null,
    [currentDrawerTabs, currentActiveDrawerTabId]
  );

  const makeTabItem = useCallback((kind: WorkspaceTabKind, forcedTerminalId?: string): WorkspaceTabItem => {
    const id = `wtab-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    if (kind === "terminal") {
      return {
        id,
        kind,
        title: "Terminal",
        terminalId:
          forcedTerminalId ??
          `term-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      };
    }
    return {
      id,
      kind,
      title: kind,
    };
  }, []);

  const handleToggleSummary = useCallback(() => {
    setRightPanelMode((mode) => {
      if (mode === "tabs") {
        setSummaryPopoverOpen((open) => !open);
        return mode;
      }
      if (mode === "summary") {
        return "closed";
      }
      return "summary";
    });
  }, []);

  const handleToggleTabs = useCallback(() => {
    if (rightPanelMode === "tabs") {
      setRightPanelMode("closed");
      setSummaryPopoverOpen(false);
      setRightPanelMaximized(false);
      return;
    }
    const key = activeTerminalSessionKeyRef.current;
    const existing = drawerStateBySessionRef.current[key];
    if (!existing || existing.tabs.length === 0) {
      const fresh = makeTabItem("new");
      setDrawerStateBySession((prev) => {
        const cur = prev[key];
        if (cur && cur.tabs.length > 0) return prev;
        return { ...prev, [key]: { tabs: [fresh], activeTabId: fresh.id } };
      });
    }
    setSummaryPopoverOpen(false);
    setRightPanelMode("tabs");
  }, [rightPanelMode, makeTabItem]);

  const handleCreateDrawerTab = useCallback(
    (kind: WorkspaceTabKind) => {
      const key = activeTerminalSessionKeyRef.current;
      const item = makeTabItem(kind);
      setDrawerStateBySession((prev) => {
        const cur = prev[key] ?? { tabs: [], activeTabId: null };
        return {
          ...prev,
          [key]: { tabs: [...cur.tabs, item], activeTabId: item.id },
        };
      });
      setRightPanelMode("tabs");
      setSummaryPopoverOpen(false);
    },
    [makeTabItem]
  );

  const handleSwitchDrawerTabKind = useCallback(
    (tabId: string, kind: WorkspaceTabKind) => {
      const key = activeTerminalSessionKeyRef.current;
      const freshTermId = `term-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
      setDrawerStateBySession((prev) => {
        const cur = prev[key];
        if (!cur) return prev;
        return {
          ...prev,
          [key]: {
            tabs: cur.tabs.map((item) => {
              if (item.id !== tabId) return item;
              if (kind === "terminal") {
                return {
                  ...item,
                  kind,
                  terminalId: item.terminalId ?? freshTermId,
                };
              }
              if (kind === "file") {
                return {
                  ...item,
                  kind,
                  terminalId: undefined,
                  filePath: undefined,
                  lineStart: undefined,
                  lineEnd: undefined,
                };
              }
              return { ...item, kind, terminalId: undefined };
            }),
            activeTabId: tabId,
          },
        };
      });
    },
    []
  );

  const handleOpenOrFocusKindTab = useCallback(
    (kind: WorkspaceTabKind, targetSessionKey?: string) => {
      const key = targetSessionKey ?? activeTerminalSessionKeyRef.current;
      const created = makeTabItem(
        kind,
        kind === "terminal"
          ? terminalStatsBySession[key]?.tabs[0]?.id
          : undefined
      );
      const fallbackTermId =
        terminalStatsBySession[key]?.tabs[0]?.id ??
        `term-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
      setRightPanelMode("tabs");
      setSummaryPopoverOpen(false);
      setDrawerStateBySession((prev) => {
        const cur = prev[key] ?? { tabs: [], activeTabId: null };
        const existing = cur.tabs.find((item) => item.kind === kind);
        if (existing) {
          return {
            ...prev,
            [key]: { tabs: cur.tabs, activeTabId: existing.id },
          };
        }
        const newTab = cur.tabs.find(
          (item) => item.id === cur.activeTabId && item.kind === "new"
        );
        if (newTab) {
          const replacement =
            kind === "terminal"
              ? { ...newTab, kind, terminalId: fallbackTermId }
              : { ...newTab, kind };
          return {
            ...prev,
            [key]: {
              tabs: cur.tabs.map((item) =>
                item.id === newTab.id ? replacement : item
              ),
              activeTabId: replacement.id,
            },
          };
        }
        return {
          ...prev,
          [key]: { tabs: [...cur.tabs, created], activeTabId: created.id },
        };
      });
    },
    [makeTabItem, terminalStatsBySession]
  );

  const handleOpenChangesTab = useCallback(() => {
    void refreshGitInfo();
    handleOpenOrFocusKindTab("changes");
  }, [refreshGitInfo, handleOpenOrFocusKindTab]);

  const handleOpenNewFileTab = useCallback((target: FilePreviewTarget) => {
    const key = activeTerminalSessionKeyRef.current;
    const baseName = pathBasename(target.path);
    const newTab: WorkspaceTabItem = {
      id: `wtab-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      kind: "file",
      title: baseName,
      filePath: target.path,
      lineStart: target.lineStart,
      lineEnd: target.lineEnd,
    };
    setRightPanelMode("tabs");
    setSummaryPopoverOpen(false);
    setDrawerStateBySession((prev) => {
      const cur = prev[key] ?? { tabs: [], activeTabId: null };
      const existing = cur.tabs.find(
        (item) => item.kind === "file" && item.filePath === target.path
      );
      if (existing) {
        return {
          ...prev,
          [key]: {
            tabs: cur.tabs.map((item) =>
              item.id === existing.id
                ? {
                    ...item,
                    lineStart: target.lineStart,
                    lineEnd: target.lineEnd,
                  }
                : item
            ),
            activeTabId: existing.id,
          },
        };
      }
      return {
        ...prev,
        [key]: { tabs: [...cur.tabs, newTab], activeTabId: newTab.id },
      };
    });
  }, []);

  const handleUpdateFileTab = useCallback(
    (tabId: string, target: FilePreviewTarget) => {
      const key = activeTerminalSessionKeyRef.current;
      const baseName = pathBasename(target.path);
      setDrawerStateBySession((prev) => {
        const cur = prev[key];
        if (!cur) return prev;
        return {
          ...prev,
          [key]: {
            tabs: cur.tabs.map((item) =>
              item.id === tabId
                ? {
                    ...item,
                    title: baseName,
                    filePath: target.path,
                    lineStart: target.lineStart,
                    lineEnd: target.lineEnd,
                  }
                : item
            ),
            activeTabId: tabId,
          },
        };
      });
    },
    []
  );

  const handleOpenFileInDrawer = useCallback(
    (target: FilePreviewTarget) => {
      if (
        rightPanelMode === "tabs" &&
        currentActiveDrawerTab?.kind === "file"
      ) {
        handleUpdateFileTab(currentActiveDrawerTab.id, target);
      } else {
        handleOpenNewFileTab(target);
      }
    },
    [
      rightPanelMode,
      currentActiveDrawerTab,
      handleUpdateFileTab,
      handleOpenNewFileTab,
    ]
  );

  const handleOpenTurnChanges = useCallback(
    (turnNumber: number) => {
      setSelectedTurnNumber(turnNumber);
      const turn = conversationTurns.find(
        (item) => item.turnNumber === turnNumber
      );
      const firstPath = turn?.changes[0]?.path;
      if (firstPath) {
        handleOpenNewFileTab({ path: firstPath });
      } else if (gitInfo?.isRepo) {
        handleOpenChangesTab();
      }
    },
    [
      conversationTurns,
      gitInfo?.isRepo,
      handleOpenNewFileTab,
      handleOpenChangesTab,
    ]
  );

  const handleCloseDrawerTab = useCallback((tabId: string) => {
    const key = activeTerminalSessionKeyRef.current;
    const cur = drawerStateBySessionRef.current[key];
    if (!cur) return;
    const idx = cur.tabs.findIndex((item) => item.id === tabId);
    if (idx < 0) return;
    const removed = cur.tabs[idx];
    const nextTabs = cur.tabs.filter((item) => item.id !== tabId);
    const nextActiveId =
      cur.activeTabId !== tabId
        ? cur.activeTabId
        : nextTabs[Math.max(0, idx - 1)]?.id ?? nextTabs[0]?.id ?? null;

    if (removed.kind === "terminal" && removed.terminalId) {
      setCloseTerminalRequest({ id: removed.terminalId, seq: Date.now() });
    }
    if (nextTabs.length === 0) {
      setRightPanelMode("closed");
      setRightPanelMaximized(false);
      setSummaryPopoverOpen(false);
    }
    setDrawerStateBySession((prev) => ({
      ...prev,
      [key]: { tabs: nextTabs, activeTabId: nextActiveId },
    }));
  }, []);

  const { totalTerminalSessions, totalRunningTerminals } = useMemo(() => {
    let sessionCount = 0;
    let runningCount = 0;
    for (const [key, stat] of Object.entries(terminalStatsBySession)) {
      if (key.startsWith("compose:") || stat.total <= 0) continue;
      sessionCount += 1;
      runningCount += stat.running;
    }
    return {
      totalTerminalSessions: sessionCount,
      totalRunningTerminals: runningCount,
    };
  }, [terminalStatsBySession]);

  const handleToggleTerminalsOnly = useCallback((val: boolean) => {
    setTerminalsOnly(val);
    if (val) {
      setPinnedOnly(false);
      setArchivedOnly(false);
      setSelectedSource(null);
      setSelectedWorkspace(null);
      setComposeTarget(null);
    }
  }, []);

  const handleOpenSessionTerminal = useCallback(
    (sessionKey: string) => {
      setActiveTab("sessions");
      setComposeTarget(null);
      setSelectedKey(sessionKey);
      clearCompletedNotice(sessionKey);
      handleOpenOrFocusKindTab("terminal", sessionKey);
    },
    [clearCompletedNotice, handleOpenOrFocusKindTab]
  );

  const workspaceActivityByPath = useMemo(() => {
    const map: Record<string, WorkspaceActivity> = {};
    const ensure = (ws: string) => {
      if (!map[ws]) {
        map[ws] = { running: 0, unreadDone: 0, unreadError: 0 };
      }
      return map[ws];
    };
    for (const t of runningTurns) {
      if (!t.workspacePath) continue;
      ensure(normalizeWorkspacePath(t.workspacePath)).running += 1;
    }
    for (const t of allTurns) {
      if (t.status === "error" && t.key.startsWith("draft:") && t.workspacePath) {
        if (!completedNoticesById[t.key]) {
          ensure(normalizeWorkspacePath(t.workspacePath)).unreadError += 1;
        }
      }
    }
    for (const notice of Object.values(completedNoticesById)) {
      if (!notice.unread || !notice.workspacePath) continue;
      const entry = ensure(normalizeWorkspacePath(notice.workspacePath));
      if (notice.status === "error") {
        entry.unreadError += 1;
      } else {
        entry.unreadDone += 1;
      }
    }
    return map;
  }, [runningTurns, allTurns, completedNoticesById]);

  const displayedSessions = useMemo(
    () =>
      sessions.filter((s) => {
        if (terminalsOnly && (terminalStatsBySession[s.id]?.total ?? 0) <= 0) {
          return false;
        }
        if (hideWorkflowSessions && s.workflowRunId) {
          return false;
        }
        return true;
      }),
    [terminalsOnly, hideWorkflowSessions, sessions, terminalStatsBySession]
  );

  const displayedDraftTurns = useMemo(() => {
    if (archivedOnly || pinnedOnly) return [];
    const normWs = selectedWorkspace
      ? normalizeWorkspacePath(selectedWorkspace)
      : null;
    const q = search.trim().toLowerCase();
    return draftTurns.filter((t) => {
      if (selectedSource !== null && t.source !== selectedSource) return false;
      if (normWs !== null && normalizeWorkspacePath(t.workspacePath) !== normWs) {
        return false;
      }
      if (q.length > 0) {
        const hay = `${t.prompt}\n${t.workspacePath ?? ""}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      if (terminalsOnly) {
        const hasTerm =
          (terminalStatsBySession[t.key]?.total ?? 0) > 0 ||
          (t.resolvedSessionId
            ? (terminalStatsBySession[t.resolvedSessionId]?.total ?? 0) > 0
            : false);
        if (!hasTerm) return false;
      }
      return true;
    });
  }, [
    archivedOnly,
    pinnedOnly,
    selectedSource,
    selectedWorkspace,
    search,
    terminalsOnly,
    draftTurns,
    terminalStatsBySession,
  ]);

  const setActiveTerminalOpen = useCallback(
    (open: boolean) => {
      if (open) {
        handleOpenOrFocusKindTab("terminal");
      } else {
        setRightPanelMode("closed");
        setRightPanelMaximized(false);
        setSummaryPopoverOpen(false);
      }
    },
    [handleOpenOrFocusKindTab]
  );

  const toggleActiveTerminal = useCallback(() => {
    if (
      rightPanelMode === "tabs" &&
      currentActiveDrawerTab?.kind === "terminal"
    ) {
      setRightPanelMode("closed");
      setRightPanelMaximized(false);
      setSummaryPopoverOpen(false);
    } else {
      handleOpenOrFocusKindTab("terminal");
    }
  }, [rightPanelMode, currentActiveDrawerTab, handleOpenOrFocusKindTab]);

  useEffect(() => {
    const isMac = /Mac/i.test(navigator.platform || navigator.userAgent);
    const onKeyDown = (e: KeyboardEvent) => {
      if (
        e.ctrlKey &&
        !e.metaKey &&
        !e.altKey &&
        (e.code === "Backquote" || e.key === "`")
      ) {
        e.preventDefault();
        if (stateRef.current.activeTab !== "sessions") {
          setActiveTab("sessions");
          setActiveTerminalOpen(true);
        } else {
          toggleActiveTerminal();
        }
        return;
      }
      const mod = isMac
        ? e.metaKey && !e.ctrlKey && !e.altKey
        : e.ctrlKey && !e.metaKey && !e.altKey;
      if (!mod) return;
      const code = e.code;
      const key = e.key.toLowerCase();
      if ((code === "KeyJ" || key === "j") && !e.shiftKey) {
        e.preventDefault();
        if (stateRef.current.activeTab !== "sessions") {
          setActiveTab("sessions");
          setActiveTerminalOpen(true);
        } else {
          toggleActiveTerminal();
        }
      } else if ((code === "KeyB" || key === "b") && e.shiftKey) {
        e.preventDefault();
        setSettings((prev) => ({
          ...prev,
          sessionListCollapsed: !prev.sessionListCollapsed,
        }));
      } else if ((code === "KeyB" || key === "b") && !e.shiftKey) {
        e.preventDefault();
        setSettings((prev) => ({
          ...prev,
          sidebarCollapsed: !prev.sidebarCollapsed,
        }));
      } else if (code === "KeyK" || key === "k") {
        setSettings((prev) =>
          prev.sessionListCollapsed
            ? { ...prev, sessionListCollapsed: false }
            : prev
        );
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [toggleActiveTerminal, setActiveTerminalOpen]);

  const activeTerminalWorkspace =
    detail?.summary.workspacePath ??
    composeTarget?.workspacePath ??
    currentTurn?.workspacePath ??
    selectedWorkspace ??
    null;

  const loadWorkflows = useCallback(async () => {
    try {
      const [tpls, runs] = await Promise.all([
        api.listWorkflowTemplates(),
        api.listWorkflowRuns(100),
      ]);
      setWorkflowTemplates(tpls);
      setWorkflowRuns(runs);
    } catch {
      // ignore initial load errors
    }
  }, []);

  useEffect(() => {
    void loadWorkflows();
  }, [loadWorkflows]);

  useEffect(() => {
    if (!selectedWorkflowRunId) {
      setSelectedWorkflowDetail(null);
      return;
    }
    let cancelled = false;
    api
      .getWorkflowRunDetail(selectedWorkflowRunId)
      .then((res) => {
        if (!cancelled) setSelectedWorkflowDetail(res);
      })
      .catch(() => {
        if (!cancelled) setSelectedWorkflowDetail(null);
      });
    return () => {
      cancelled = true;
    };
  }, [selectedWorkflowRunId]);

  const handleSaveWorkflowTemplate = useCallback(
    async (tpl: WorkflowTemplate) => {
      try {
        await api.saveWorkflowTemplate(tpl);
        setEditingWorkflowTemplate(undefined);
        await loadWorkflows();
        notify(translate(stateRef.current.settings.locale, "wf.toastSaved"));
      } catch (err) {
        notify(String(err));
      }
    },
    [loadWorkflows, notify]
  );

  const handleDeleteWorkflowTemplate = useCallback(
    async (tpl: WorkflowTemplate) => {
      try {
        await api.deleteWorkflowTemplate(tpl.id);
        await loadWorkflows();
        notify(translate(stateRef.current.settings.locale, "wf.toastDeleted"));
      } catch (err) {
        notify(String(err));
      }
    },
    [loadWorkflows, notify]
  );

  const handleResetBuiltinWorkflowTemplates = useCallback(async () => {
    try {
      const list = await api.resetBuiltinWorkflowTemplates();
      setWorkflowTemplates(list);
      notify(translate(stateRef.current.settings.locale, "wf.toastSaved"));
    } catch (err) {
      notify(String(err));
    }
  }, [notify]);

  const handleLaunchWorkflow = useCallback(
    async (params: {
      templateId: string;
      workspacePath: string;
      goal: string;
      stagesOverride: WorkflowStage[] | null;
      reuseSameCliSession?: boolean;
      allowInteractiveControl?: boolean;
      costTier?: WorkflowCostTier;
      maxBudgetUsd?: number | null;
      useWorktree?: boolean;
      skipTrustCheck?: boolean;
    }) => {
      if (!params.skipTrustCheck && params.workspacePath) {
        const stages =
          params.stagesOverride ??
          workflowTemplates.find((tpl) => tpl.id === params.templateId)
            ?.stages ??
          [];
        const sourcesToCheck = Array.from(
          new Set(
            stages
              .filter(
                (st) =>
                  st.kind === "agent" &&
                  (st.source === "claude" || st.source === "codex")
              )
              .map((st) => st.source)
          )
        );
        const untrusted: WorkspaceTrustStatus[] = [];
        const wsNorm = normalizeWorkspacePath(params.workspacePath);
        for (const src of sourcesToCheck) {
          const trustKey = `${src}:${wsNorm}`;
          if (dismissedTrustKeysRef.current.has(trustKey)) continue;
          try {
            const status = await api.checkWorkspaceTrust(
              src,
              params.workspacePath
            );
            if (!status.trusted) {
              untrusted.push(status);
            }
          } catch {
            // Non-fatal: continue if check fails
          }
        }
        if (untrusted.length > 0) {
          setPendingTrustPrompt({
            mode: "workflow",
            workspacePath: params.workspacePath,
            items: untrusted,
            useWorktree: params.useWorktree,
            onProceed: () => {
              void handleLaunchWorkflow({ ...params, skipTrustCheck: true });
            },
          });
          return;
        }
      }

      try {
        const run = await api.startWorkflowRun(params);
        setLaunchingWorkflowTemplate(null);
        setActiveTab("workflows");
        setSelectedWorkflowRunId(run.id);
        await loadWorkflows();
        notify(
          translate(stateRef.current.settings.locale, "wf.toastStarted", {
            name: run.templateName,
          })
        );
      } catch (err) {
        notify(String(err));
      }
    },
    [loadWorkflows, notify, workflowTemplates]
  );

  const handleWorkflowHumanAction = useCallback(
    async (runId: string, action: HumanAction) => {
      try {
        await api.workflowHumanAction(runId, action);
      } catch (err) {
        notify(String(err));
      }
    },
    [notify]
  );

  const handleCancelWorkflowRun = useCallback(
    async (runId: string) => {
      try {
        await api.cancelWorkflowRun(runId);
      } catch (err) {
        notify(String(err));
      }
    },
    [notify]
  );

  const handleDeleteWorkflowRun = useCallback(
    async (runId: string) => {
      try {
        await api.deleteWorkflowRun(runId);
        setDeletedWorkflowRunId(runId);
        const prefix = `wf-${runId}-`;
        setWorkflowStreamByStageRunId((prev) => {
          let changed = false;
          const next: Record<string, ActiveChatTurn> = {};
          for (const [k, v] of Object.entries(prev)) {
            if (v.runId.startsWith(prefix)) {
              changed = true;
            } else {
              next[k] = v;
            }
          }
          return changed ? next : prev;
        });
        if (selectedWorkflowRunId === runId) {
          setSelectedWorkflowRunId(null);
          setSelectedWorkflowDetail(null);
        }
        await loadWorkflows();
        notify(translate(stateRef.current.settings.locale, "wf.toastDeleted"));
      } catch (err) {
        notify(String(err));
      }
    },
    [loadWorkflows, notify, selectedWorkflowRunId]
  );

  const handleEscalateSessionToWorkflow = useCallback(
    async (sessionId: string) => {
      try {
        const draft = await api.buildHandoffPrompt(sessionId);
        let availableTemplates = workflowTemplates;
        if (availableTemplates.length === 0) {
          availableTemplates = await api.listWorkflowTemplates();
          setWorkflowTemplates(availableTemplates);
        }
        const tpl = availableTemplates[0];
        if (!tpl) {
          notify("未找到可用工作流模板");
          return;
        }
        setLaunchWorkflowInitialGoal(draft.prompt);
        setLaunchWorkflowDefaultWs(draft.workspacePath);
        setLaunchingWorkflowTemplate(tpl);
      } catch (err) {
        notify(String(err));
      }
    },
    [workflowTemplates, notify]
  );

  const handleSaveRecommendationAsTemplate = useCallback(
    (rec: WorkflowRecommendation) => {
      const now = Date.now();
      setEditingWorkflowTemplate({
        id: `custom-${now}`,
        name: rec.name,
        description: rec.description,
        builtin: false,
        stages: rec.stages,
        createdAt: now,
        updatedAt: now,
      });
    },
    []
  );

  const totalSessions = clis.reduce((acc, c) => acc + c.sessionCount, 0);

  const sharedSessionListProps = {
    width: settings.sessionListWidth,
    sidebarCollapsed: settings.sidebarCollapsed,
    sessions: displayedSessions,
    draftTurns: displayedDraftTurns,
    runningSessionIds,
    waitingInteractionSessionIds,
    selectedKey,
    activeTurnResolvedId: currentTurn?.resolvedSessionId ?? null,
    selectedSource,
    selectedWorkspace,
    archivedOnly,
    terminalsOnly,
    hideWorkflowSessions,
    terminalStatsBySession,
    completedNoticesById,
    totalTerminalSessions,
    totalRunningTerminals,
    isComposingNew: composeTarget !== null,
    search,
    loading: loadingList,
    onSearchChange: setSearch,
    onTogglePin: (id: string) => void handleTogglePin(id),
    onToggleArchive: (id: string) => void handleToggleArchive(id),
    onExitArchived: () => setArchivedOnly(false),
    onToggleTerminalsOnly: handleToggleTerminalsOnly,
    onToggleHideWorkflowSessions: (val: boolean) => {
      setHideWorkflowSessions(val);
      try {
        localStorage.setItem(
          "cliorbit.hideWorkflowSessions",
          val ? "1" : "0"
        );
      } catch {
        // ignore
      }
    },
    onDismissTurn: handleDismissTurn,
    onExpandSidebar: () =>
      setSettings((prev) => ({ ...prev, sidebarCollapsed: false })),
    onCollapse: () =>
      setSettings((prev) => ({
        ...prev,
        sessionListCollapsed: true,
      })),
  };

  return (
    <I18nProvider
      locale={settings.locale}
      onChangeLocale={(loc) =>
        setSettings((prev) => ({ ...prev, locale: loc }))
      }
    >
      <div className="app-shell relative flex h-screen w-screen overflow-hidden bg-zinc-950 text-zinc-100">
      <CollapsiblePanel
        collapsed={settings.sidebarCollapsed}
        width={SIDEBAR_WIDTH}
        animating={layoutAnimating}
      >
        <Sidebar
          activeTab={activeTab}
          clis={clis}
          workspaces={mergedWorkspaces}
          customOnlyWorkspaces={customOnlyWorkspaces}
          selectedSource={selectedSource}
          selectedWorkspace={selectedWorkspace}
          pinnedOnly={pinnedOnly}
          archivedOnly={archivedOnly}
          archivedCount={archivedCount}
          terminalsOnly={terminalsOnly}
          terminalSessionCount={totalTerminalSessions}
          runningTerminalCount={totalRunningTerminals}
          workspaceActivityByPath={workspaceActivityByPath}
          syncing={syncing}
          runningCount={runningTurns.length}
          activeWorkflowCount={activeWorkflowCount}
          waitingWorkflowCount={waitingWorkflowCount}
          totalSessions={totalSessions}
          updateAvailableCount={
            updaterState.checkResult?.hasUpdate
              ? Math.max(1, updaterState.checkResult.aheadBy)
              : 0
          }
          updateStage={updaterState.stage}
          onChangeTab={setActiveTab}
          onSelectSource={(src) => {
            setSelectedSource(src);
            setComposeTarget(null);
            if (src !== null) setTerminalsOnly(false);
          }}
          onSelectWorkspace={(ws) => {
            setSelectedWorkspace(ws);
            setComposeTarget(null);
            if (ws !== null) setTerminalsOnly(false);
          }}
          onAddWorkspace={() => void handleAddWorkspace()}
          onRemoveWorkspace={handleRemoveWorkspace}
          onTogglePinnedOnly={(val) => {
            setPinnedOnly(val);
            if (val) {
              setArchivedOnly(false);
              setTerminalsOnly(false);
            }
          }}
          onToggleArchivedOnly={(val) => {
            setArchivedOnly(val);
            if (val) {
              setPinnedOnly(false);
              setTerminalsOnly(false);
              setComposeTarget(null);
            }
          }}
          onToggleTerminalsOnly={handleToggleTerminalsOnly}
          onSync={runSync}
          onOpenCliModal={() => setShowCliModal(true)}
          onOpenNewChat={() => setShowNewChatModal(true)}
          onOpenSettings={() => setShowSettingsModal(true)}
          onOpenUpdateModal={() => setShowUpdateModal(true)}
          onCollapse={() =>
            setSettings((prev) => ({ ...prev, sidebarCollapsed: true }))
          }
        />
      </CollapsiblePanel>

      {/* Keep sessions pane (and TerminalPanel PTYs) persistently mounted across tab switches */}
      <div
        className={
          activeTab === "sessions"
            ? "flex h-full min-w-0 flex-1 overflow-hidden"
            : "hidden"
        }
      >
        <CollapsiblePanel
          collapsed={settings.sessionListCollapsed}
          width={settings.sessionListWidth}
          animating={layoutAnimating}
        >
          <SessionList
            {...sharedSessionListProps}
            onSelect={(key) => {
              setComposeTarget(null);
              setSelectedKey(key);
              clearCompletedNotice(key);
            }}
            onQuickNewChat={handleQuickNewChat}
            onRequestDelete={(session) => setDeleteTarget(session)}
            onOpenSessionTerminal={handleOpenSessionTerminal}
          />
        </CollapsiblePanel>
        {!settings.sessionListCollapsed && (
          <ResizeHandle
            title={translate(settings.locale, "layout.resizeTooltip")}
            onDragStart={() => {
              sessionListDragStartRef.current = settings.sessionListWidth;
            }}
            onDragMove={(dx) => {
              const next = Math.round(
                Math.max(
                  200,
                  Math.min(540, sessionListDragStartRef.current + dx)
                )
              );
              setSettings((prev) =>
                prev.sessionListWidth === next
                  ? prev
                  : { ...prev, sessionListWidth: next }
              );
            }}
            onReset={() =>
              setSettings((prev) => ({ ...prev, sessionListWidth: 300 }))
            }
          />
        )}

        <div className="flex h-full min-w-0 flex-1 overflow-hidden">
          {!(rightPanelMode === "tabs" && rightPanelMaximized) && (
            <ConversationView
              detail={detail}
              activeTurn={currentTurn}
              composeTarget={composeTarget}
              loading={loadingDetail}
              sidebarCollapsed={settings.sidebarCollapsed}
              sessionListCollapsed={settings.sessionListCollapsed}
              onExpandSidebar={() =>
                setSettings((prev) => ({ ...prev, sidebarCollapsed: false }))
              }
              onExpandSessionList={() =>
                setSettings((prev) => ({
                  ...prev,
                  sessionListCollapsed: false,
                }))
              }
              renderSessionListPopover={(closePopover) => (
                <SessionList
                  mode="popover"
                  {...sharedSessionListProps}
                  onSelect={(key) => {
                    setComposeTarget(null);
                    setSelectedKey(key);
                    clearCompletedNotice(key);
                    closePopover();
                  }}
                  onQuickNewChat={() => {
                    closePopover();
                    handleQuickNewChat();
                  }}
                  onRequestDelete={(session) => {
                    closePopover();
                    setDeleteTarget(session);
                  }}
                  onOpenSessionTerminal={(key) => {
                    closePopover();
                    handleOpenSessionTerminal(key);
                  }}
                  onExpandPanel={() => {
                    closePopover();
                    setSettings((prev) => ({
                      ...prev,
                      sessionListCollapsed: false,
                    }));
                  }}
                />
              )}
              selectedModel={selectedModel}
              executionMode={executionMode}
              reasoningEffort={reasoningEffort}
              promptTemplates={settings.promptTemplates}
              rightPanelMode={rightPanelMode}
              summaryPopoverOpen={summaryPopoverOpen}
              gitInfo={gitInfo}
              loadingGit={loadingGit}
              inferredProjectRoot={inferredProjectRoot}
              conversationTurns={conversationTurns}
              selectedTurnNumber={selectedTurnNumber}
              onSelectTurnNumber={setSelectedTurnNumber}
              onToggleSummary={handleToggleSummary}
              onOpenSummaryPopover={() => setSummaryPopoverOpen(true)}
              onCloseSummaryPopover={() => setSummaryPopoverOpen(false)}
              onToggleTabs={handleToggleTabs}
              onOpenChangesTab={handleOpenChangesTab}
              onOpenFileInDrawer={handleOpenFileInDrawer}
              onOpenTurnChanges={handleOpenTurnChanges}
              onRefreshGit={() => void refreshGitInfo()}
              onChangeModel={(model) => {
                setSelectedModel(model);
                const activeSource =
                  (detail && detail.summary.id === selectedKey
                    ? detail.summary.source
                    : null) ??
                  currentTurn?.source ??
                  composeTarget?.source ??
                  sourceFromSessionKey(selectedKey);
                persistSourceComposerPref(activeSource, { model });
                if (selectedKey) {
                  const prev = getSessionComposerPref(selectedKey);
                  setSessionComposerPref(selectedKey, {
                    model,
                    reasoningEffort: prev?.reasoningEffort ?? reasoningEffort,
                    executionMode: prev?.executionMode ?? executionMode,
                  });
                }
              }}
              onChangeMode={(mode) => {
                setExecutionMode(mode);
                if (selectedKey) {
                  const prev = getSessionComposerPref(selectedKey);
                  setSessionComposerPref(selectedKey, {
                    model: prev?.model ?? selectedModel,
                    reasoningEffort: prev?.reasoningEffort ?? reasoningEffort,
                    executionMode: mode,
                  });
                }
              }}
              onChangeEffort={(effort) => {
                setReasoningEffort(effort);
                const activeSource =
                  (detail && detail.summary.id === selectedKey
                    ? detail.summary.source
                    : null) ??
                  currentTurn?.source ??
                  composeTarget?.source ??
                  sourceFromSessionKey(selectedKey);
                persistSourceComposerPref(activeSource, {
                  reasoningEffort: effort,
                });
                if (selectedKey) {
                  const prev = getSessionComposerPref(selectedKey);
                  setSessionComposerPref(selectedKey, {
                    model: prev?.model ?? selectedModel,
                    reasoningEffort: effort,
                    executionMode: prev?.executionMode ?? executionMode,
                  });
                }
              }}
              onSendFollowUp={handleSendFollowUp}
              onRewriteMessage={handleRewriteMessage}
              onStartComposedChat={handleStartComposedChat}
              onCancelTurn={(id) => void handleCancelTurn(id)}
              onRetryTurn={handleRetryTurn}
              onTrustAndRetryTurn={handleTrustAndRetryTurn}
              onRetryTurnWithMode={handleRetryTurnWithMode}
              submittingInteractionIds={submittingInteractionIds}
              interactionErrorsById={interactionErrorsById}
              collapsedInteractionIds={collapsedInteractionIds}
              onToggleInteractionCollapsed={handleToggleInteractionCollapsed}
              onSubmitInteraction={handleSubmitInteraction}
              onDismissTurn={handleDismissTurn}
              onTogglePin={(id) => void handleTogglePin(id)}
              onToggleArchive={(id) => void handleToggleArchive(id)}
              onRequestDelete={(session) => setDeleteTarget(session)}
              onOpenNewChat={() => setShowNewChatModal(true)}
              onOpenHandoff={(sid) => void handleOpenHandoff(sid)}
              onEscalateToWorkflow={(sid) => void handleEscalateSessionToWorkflow(sid)}
              onNotify={notify}
            />
          )}

          {(rightPanelMode !== "closed" || terminalEverMounted) && (
            <Suspense fallback={null}>
              <WorkspaceTabDrawer
                mode={rightPanelMode}
                maximized={rightPanelMaximized}
                tabs={currentDrawerTabs}
                activeTabId={currentActiveDrawerTabId}
                workspacePath={detail?.summary.workspacePath ?? activeTerminalWorkspace}
                inferredProjectRoot={inferredProjectRoot}
                gitInfo={gitInfo}
                loadingGit={loadingGit}
                touchedFiles={detail?.touchedFiles ?? []}
                turns={conversationTurns}
                terminalStats={activeTerminalStats}
                maxWidth={drawerMaxWidth}
                drawerWidth={settings.drawerWidth}
                drawerPreviewWidth={settings.drawerPreviewWidth}
                previewFontSize={settings.previewFontSize}
                terminalHost={
                  terminalEverMounted ? (
                    <Suspense fallback={null}>
                      <TerminalPanel
                        embedded
                        sessionKey={activeTerminalSessionKey}
                        open={
                          rightPanelMode === "tabs" &&
                          currentActiveDrawerTab?.kind === "terminal"
                        }
                        activeTerminalId={currentActiveDrawerTab?.terminalId ?? null}
                        workspacePath={activeTerminalWorkspace}
                        effectiveTheme={effectiveTheme}
                        deletedSessionId={deletedTerminalSessionId}
                        migratedSession={migratedTerminalSession}
                        closeTerminalRequest={closeTerminalRequest}
                        renameTerminalRequest={renameTerminalRequest}
                        onStatsChange={setTerminalStatsBySession}
                        onNotify={notify}
                      />
                    </Suspense>
                  ) : null
                }
                onToggleSummary={handleToggleSummary}
                onToggleTabs={handleToggleTabs}
                onToggleMaximize={() => setRightPanelMaximized((v) => !v)}
                onSelectTab={(tabId) => {
                  const key = activeTerminalSessionKeyRef.current;
                  setDrawerStateBySession((prev) => {
                    const cur = prev[key];
                    if (!cur) return prev;
                    return { ...prev, [key]: { tabs: cur.tabs, activeTabId: tabId } };
                  });
                }}
                onCloseTab={handleCloseDrawerTab}
                onCreateTab={handleCreateDrawerTab}
                onSwitchTabKind={handleSwitchDrawerTabKind}
                onOpenChangesTab={handleOpenChangesTab}
                onOpenNewFileTab={handleOpenNewFileTab}
                onUpdateFileTab={handleUpdateFileTab}
                onRenameTerminalTab={(terminalId, title) =>
                  setRenameTerminalRequest({
                    id: terminalId,
                    title,
                    seq: Date.now(),
                  })
                }
                onRefreshGit={() => void refreshGitInfo()}
                onChangeDrawerWidth={(w) =>
                  setSettings((prev) =>
                    prev.drawerWidth === w ? prev : { ...prev, drawerWidth: w }
                  )
                }
                onChangeDrawerPreviewWidth={(w) =>
                  setSettings((prev) =>
                    prev.drawerPreviewWidth === w
                      ? prev
                      : { ...prev, drawerPreviewWidth: w }
                  )
                }
                onNotify={notify}
              />
            </Suspense>
          )}
        </div>
      </div>

      {/* Keep workflows pane (and its embedded TerminalPanel PTYs) persistently mounted across tab switches */}
      {workflowsEverMounted && (
        <div
          className={
            activeTab === "workflows"
              ? "flex h-full min-w-0 flex-1 overflow-hidden"
              : "hidden"
          }
        >
          <Suspense
            fallback={
              <main className="flex flex-1 items-center justify-center bg-zinc-950 text-xs text-zinc-500">
                {translate(settings.locale, "common.loading")}
              </main>
            }
          >
            <div className="flex h-full min-w-0 flex-1 overflow-hidden">
            <CollapsiblePanel
              collapsed={settings.sessionListCollapsed}
              width={settings.sessionListWidth}
              animating={layoutAnimating}
            >
              <WorkflowListPanel
                width={settings.sessionListWidth}
                sidebarCollapsed={settings.sidebarCollapsed}
                templates={workflowTemplates}
                runs={workflowRuns}
                selectedRunId={selectedWorkflowRunId}
                waitingInteractionRunIds={waitingInteractionRunIds}
                onSelectRun={(id) => setSelectedWorkflowRunId(id)}
                onLaunchTemplate={(tpl) => {
                  setLaunchWorkflowInitialGoal("");
                  setLaunchWorkflowDefaultWs(selectedWorkspace);
                  setLaunchingWorkflowTemplate(tpl);
                }}
                onNewTemplate={() => setEditingWorkflowTemplate(null)}
                onEditTemplate={(tpl) => setEditingWorkflowTemplate(tpl)}
                onDuplicateTemplate={(tpl) => {
                  const now = Date.now();
                  void handleSaveWorkflowTemplate({
                    ...tpl,
                    id: `custom-${now}`,
                    name: `${tpl.name} (Copy)`,
                    builtin: false,
                    createdAt: now,
                    updatedAt: now,
                  });
                }}
                onDeleteTemplate={(tpl) => void handleDeleteWorkflowTemplate(tpl)}
                onImportTemplate={(tpl) => {
                  void handleSaveWorkflowTemplate(tpl);
                  notify(
                    translate(settings.locale, "wf.toastImported", {
                      name: tpl.name,
                    })
                  );
                }}
                onResetBuiltins={() => void handleResetBuiltinWorkflowTemplates()}
                onDeleteRun={(id) => void handleDeleteWorkflowRun(id)}
                onQuickStart={() => setSelectedWorkflowRunId(null)}
                onExpandSidebar={() =>
                  setSettings((prev) => ({ ...prev, sidebarCollapsed: false }))
                }
                onCollapse={() =>
                  setSettings((prev) => ({ ...prev, sessionListCollapsed: true }))
                }
                onNotify={notify}
              />
            </CollapsiblePanel>
            {!settings.sessionListCollapsed && (
              <ResizeHandle
                title={translate(settings.locale, "layout.resizeTooltip")}
                onDragStart={() => {
                  sessionListDragStartRef.current = settings.sessionListWidth;
                }}
                onDragMove={(dx) => {
                  const next = Math.round(
                    Math.max(
                      200,
                      Math.min(540, sessionListDragStartRef.current + dx)
                    )
                  );
                  setSettings((prev) =>
                    prev.sessionListWidth === next
                      ? prev
                      : { ...prev, sessionListWidth: next }
                  );
                }}
                onReset={() =>
                  setSettings((prev) => ({ ...prev, sessionListWidth: 300 }))
                }
              />
            )}
            <WorkflowRunView
              detail={selectedWorkflowDetail}
              streamByStageRunId={workflowStreamByStageRunId}
              workspaces={mergedWorkspaces}
              defaultWorkspace={selectedWorkspace}
              defaultTemplateId={workflowTemplates[0]?.id ?? null}
              sidebarCollapsed={settings.sidebarCollapsed}
              sessionListCollapsed={settings.sessionListCollapsed}
              effectiveTheme={effectiveTheme}
              drawerMaxWidth={drawerMaxWidth}
              drawerWidth={settings.drawerWidth}
              drawerPreviewWidth={settings.drawerPreviewWidth}
              previewFontSize={settings.previewFontSize}
              deletedRunId={deletedWorkflowRunId}
              onChangeDrawerWidth={(w) =>
                setSettings((prev) =>
                  prev.drawerWidth === w ? prev : { ...prev, drawerWidth: w }
                )
              }
              onChangeDrawerPreviewWidth={(w) =>
                setSettings((prev) =>
                  prev.drawerPreviewWidth === w
                    ? prev
                    : { ...prev, drawerPreviewWidth: w }
                )
              }
              onExpandSidebar={() =>
                setSettings((prev) => ({ ...prev, sidebarCollapsed: false }))
              }
              onExpandSessionList={() =>
                setSettings((prev) => ({ ...prev, sessionListCollapsed: false }))
              }
              onHumanAction={(runId, action) =>
                void handleWorkflowHumanAction(runId, action)
              }
              onCancelRun={(runId) => void handleCancelWorkflowRun(runId)}
              onRerun={(run) => {
                const matched =
                  workflowTemplates.find((tpl) => tpl.id === run.templateId) ?? {
                    id: run.templateId,
                    name: run.templateName,
                    description: "",
                    builtin: false,
                    allowInteractiveControl: run.allowInteractiveControl ?? true,
                    stages: run.stages,
                    createdAt: run.createdAt,
                    updatedAt: run.updatedAt,
                  };
                setLaunchWorkflowInitialGoal(run.goal);
                setLaunchWorkflowDefaultWs(
                  run.originWorkspacePath ?? run.workspacePath
                );
                setLaunchingWorkflowTemplate(matched);
              }}
              submittingInteractionIds={submittingInteractionIds}
              interactionErrorsById={interactionErrorsById}
              collapsedInteractionIds={collapsedInteractionIds}
              onToggleInteractionCollapsed={handleToggleInteractionCollapsed}
              onSubmitInteraction={handleSubmitInteraction}
              onOpenSession={(sid) => {
                setActiveTab("sessions");
                setComposeTarget(null);
                setArchivedOnly(false);
                setPinnedOnly(false);
                setTerminalsOnly(false);
                setSelectedKey(sid);
              }}
              onOpenFile={handleOpenFileInDrawer}
              onLaunchSmartRun={(params) => void handleLaunchWorkflow(params)}
              onSaveRecommendationAsTemplate={handleSaveRecommendationAsTemplate}
              onWorkspacesChanged={() => {
                void loadMetadata(selectedSource, archivedOnly, false);
                void loadSessions(
                  selectedSource,
                  selectedWorkspace,
                  search,
                  pinnedOnly,
                  archivedOnly
                );
              }}
              onNotify={notify}
            />
          </div>
          </Suspense>
        </div>
      )}

      {activeTab === "analytics" && (
        <Suspense
          fallback={
            <main className="flex flex-1 items-center justify-center bg-zinc-950 text-xs text-zinc-500">
              {translate(settings.locale, "app.loadingStats")}
            </main>
          }
        >
          <StatsDashboard
            stats={stats}
            days={statsDays}
            loading={loadingStats}
            effectiveTheme={effectiveTheme}
            sidebarCollapsed={settings.sidebarCollapsed}
            onExpandSidebar={() =>
              setSettings((prev) => ({ ...prev, sidebarCollapsed: false }))
            }
            onChangeDays={setStatsDays}
          />
        </Suspense>
      )}

      <Suspense fallback={null}>
        {editingWorkflowTemplate !== undefined && (
          <WorkflowEditorModal
            template={editingWorkflowTemplate}
            clis={clis}
            onSave={(tpl) => void handleSaveWorkflowTemplate(tpl)}
            onClose={() => setEditingWorkflowTemplate(undefined)}
            onNotify={notify}
          />
        )}

        {launchingWorkflowTemplate && (
          <WorkflowLaunchModal
            template={launchingWorkflowTemplate}
            templates={workflowTemplates}
            clis={clis}
            workspaces={mergedWorkspaces}
            defaultWorkspace={launchWorkflowDefaultWs ?? selectedWorkspace}
            initialGoal={launchWorkflowInitialGoal}
            onLaunch={(params) => {
              setLaunchWorkflowInitialGoal("");
              setLaunchWorkflowDefaultWs(null);
              void handleLaunchWorkflow(params);
            }}
            onClose={() => {
              setLaunchWorkflowInitialGoal("");
              setLaunchWorkflowDefaultWs(null);
              setLaunchingWorkflowTemplate(null);
            }}
          />
        )}

        {showCliModal && (
          <CliStatusModal
            clis={clis}
            scannedAt={lastCliScan}
            scanning={scanningClis}
            onRescan={() => void loadMetadata(selectedSource, archivedOnly, true)}
            onClose={() => setShowCliModal(false)}
          />
        )}

        {showNewChatModal && (
          <NewChatModal
            clis={clis}
            workspaces={mergedWorkspaces}
            defaultSource={selectedSource}
            defaultWorkspace={selectedWorkspace}
            defaultExecutionMode={settings.defaultExecutionMode}
            defaultReasoningEffort={settings.defaultReasoningEffort}
            composerPrefsBySource={settings.composerPrefsBySource}
            onStart={({
              source,
              workspacePath,
              model,
              executionMode: mode,
              reasoningEffort: effort,
              prompt,
            }) => {
              setShowNewChatModal(false);
              void startChatTurn({
                source,
                nativeSessionId: null,
                targetSessionId: null,
                workspacePath: workspacePath || null,
                model,
                executionMode: mode,
                reasoningEffort: effort,
                prompt,
              });
            }}
            onClose={() => setShowNewChatModal(false)}
          />
        )}

        {handoffDraft && (
          <HandoffModal
            draft={handoffDraft}
            clis={clis}
            defaultExecutionMode={settings.defaultExecutionMode}
            defaultReasoningEffort={settings.defaultReasoningEffort}
            composerPrefsBySource={settings.composerPrefsBySource}
            onConfirm={({
              targetSource,
              workspacePath,
              model,
              executionMode: mode,
              reasoningEffort: effort,
              attachments,
              prompt,
            }) => {
              setHandoffDraft(null);
              void startChatTurn({
                source: targetSource,
                nativeSessionId: null,
                targetSessionId: null,
                workspacePath,
                model,
                executionMode: mode,
                reasoningEffort: effort,
                attachments,
                prompt,
              });
              notify(
                translate(stateRef.current.settings.locale, "app.handoffSent", {
                  cli: SOURCE_META[targetSource].label,
                })
              );
            }}
            onClose={() => setHandoffDraft(null)}
          />
        )}

        {showSettingsModal && (
          <SettingsModal
            settings={settings}
            updaterState={updaterState}
            onChange={(next) => {
              const defaultEffortChanged =
                next.defaultReasoningEffort !== settings.defaultReasoningEffort;
              const defaultModeChanged =
                next.defaultExecutionMode !== settings.defaultExecutionMode;
              const hasSessionPref = Boolean(
                selectedKey && getSessionComposerPref(selectedKey)
              );
              setSettings(next);
              if (defaultModeChanged && !hasSessionPref) {
                setExecutionMode(next.defaultExecutionMode);
              }
              if (defaultEffortChanged && !hasSessionPref) {
                const activeSource =
                  (detail && detail.summary.id === selectedKey
                    ? detail.summary.source
                    : null) ??
                  currentTurn?.source ??
                  composeTarget?.source ??
                  sourceFromSessionKey(selectedKey);
                const hasSourceOverride =
                  activeSource &&
                  Boolean(next.composerPrefsBySource[activeSource]);
                if (!hasSourceOverride) {
                  setReasoningEffort(next.defaultReasoningEffort);
                }
              }
            }}
            onCheckUpdates={() => void runUpdateCheck(false)}
            onOpenUpdater={() => setShowUpdateModal(true)}
            onClose={() => setShowSettingsModal(false)}
            onNotify={notify}
          />
        )}

        {showUpdateModal && (
          <UpdateModal
            state={updaterState}
            activeWorkCount={
              runningTurns.length +
              Object.values(terminalStatsBySession).reduce(
                (acc, s) => acc + s.running,
                0
              )
            }
            terminalApp={settings.terminalApp}
            onCheckNow={() => void runUpdateCheck(false)}
            onStartBuild={() => void handleStartUpdateBuild()}
            onCancelBuild={() => void handleCancelUpdateBuild()}
            onApplyRestart={() => void handleApplyUpdateAndRestart()}
            onClose={() => setShowUpdateModal(false)}
            onNotify={notify}
          />
        )}
      </Suspense>

      {deleteTarget && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4"
          onClick={() => {
            if (!deletingSession) setDeleteTarget(null);
          }}
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-md space-y-4 rounded-2xl border border-zinc-800 bg-zinc-900 p-5 shadow-2xl"
          >
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <span className="flex h-7 w-7 items-center justify-center rounded-lg bg-rose-500/15 text-rose-400">
                  <AlertTriangle className="h-4 w-4" />
                </span>
                <h2 className="text-sm font-semibold text-zinc-100">
                  {translate(settings.locale, "deleteModal.title")}
                </h2>
              </div>
              <button
                type="button"
                disabled={deletingSession}
                onClick={() => setDeleteTarget(null)}
                className="rounded-lg p-1.5 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100 disabled:opacity-40"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <p className="text-xs leading-relaxed text-zinc-300">
              {translate(settings.locale, "deleteModal.description", {
                title: deleteTarget.title,
              })}
            </p>

            <div className="rounded-lg border border-zinc-800 bg-zinc-950/70 px-3 py-2 text-caption">
              <div className="mb-1 flex items-center gap-1.5">
                <span
                  className={`inline-flex items-center rounded border px-1.5 py-0.5 text-micro font-semibold ${SOURCE_META[deleteTarget.source].badgeClass}`}
                >
                  {SOURCE_META[deleteTarget.source].label}
                </span>
                <span className="text-zinc-500">
                  {translate(settings.locale, "deleteModal.fileLabel")}
                </span>
              </div>
              <p className="break-all font-mono text-micro text-zinc-400">
                {deleteTarget.filePath}
              </p>
            </div>

            <div className="flex items-center justify-end gap-2 pt-1">
              <button
                type="button"
                disabled={deletingSession}
                onClick={() => setDeleteTarget(null)}
                className="rounded-lg border border-zinc-700 bg-zinc-800/80 px-3 py-1.5 text-xs font-medium text-zinc-300 transition hover:bg-zinc-800 hover:text-zinc-100 disabled:opacity-40"
              >
                {translate(settings.locale, "common.cancel")}
              </button>
              <button
                type="button"
                disabled={deletingSession}
                onClick={() => void handleConfirmDelete()}
                className="inline-flex items-center gap-1.5 rounded-lg bg-rose-600 px-3.5 py-1.5 text-xs font-medium text-white transition hover:bg-rose-500 disabled:opacity-60"
              >
                {deletingSession ? (
                  <>
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    {translate(settings.locale, "deleteModal.deleting")}
                  </>
                ) : (
                  <>
                    <Trash2 className="h-3.5 w-3.5" />
                    {translate(settings.locale, "deleteModal.confirm")}
                  </>
                )}
              </button>
            </div>
          </div>
        </div>
      )}

      {pendingTrustPrompt && (
        <Suspense fallback={null}>
          <WorkspaceTrustModal
            items={pendingTrustPrompt.items}
            workspacePath={pendingTrustPrompt.workspacePath}
            mode={pendingTrustPrompt.mode}
            useWorktree={pendingTrustPrompt.useWorktree}
            busy={trustingWorkspace}
            onCancel={() => {
              if (!trustingWorkspace) setPendingTrustPrompt(null);
            }}
            onContinueWithoutTrust={() => {
              const prompt = pendingTrustPrompt;
              const wsNorm = normalizeWorkspacePath(prompt.workspacePath);
              for (const item of prompt.items) {
                dismissedTrustKeysRef.current.add(`${item.source}:${wsNorm}`);
              }
              setPendingTrustPrompt(null);
              prompt.onProceed();
            }}
            onTrustAndContinue={() => {
              const prompt = pendingTrustPrompt;
              setTrustingWorkspace(true);
              void (async () => {
                try {
                  for (const item of prompt.items) {
                    await api.trustWorkspace(item.source, item.workspacePath);
                  }
                  const cliNames = prompt.items
                    .map((i) => SOURCE_META[i.source].label)
                    .join(" / ");
                  notify(
                    translate(
                      stateRef.current.settings.locale,
                      "trust.trustedToast",
                      { cli: cliNames }
                    )
                  );
                  setPendingTrustPrompt(null);
                  prompt.onProceed();
                } catch (err) {
                  notify(
                    translate(
                      stateRef.current.settings.locale,
                      "trust.trustFailToast",
                      { err: String(err) }
                    )
                  );
                } finally {
                  setTrustingWorkspace(false);
                }
              })();
            }}
          />
        </Suspense>
      )}

      {(completionToast || statusBanner) && (
        <div className="fixed right-4 bottom-4 z-40 flex flex-col items-end gap-2">
          {completionToast && (
            <div
              className={`popover-surface flex max-w-sm items-start gap-2.5 rounded-xl border bg-zinc-900/95 px-3 py-2.5 text-xs shadow-2xl ${
                completionToast.status === "error"
                  ? "border-rose-500/40"
                  : "border-emerald-500/40"
              }`}
            >
              {completionToast.status === "error" ? (
                <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-rose-400" />
              ) : (
                <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-emerald-400" />
              )}
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-1.5">
                  <span className="font-medium text-zinc-100">
                    {translate(
                      settings.locale,
                      completionToast.status === "error"
                        ? "toast.failedTitle"
                        : "toast.completedTitle",
                      { cli: SOURCE_META[completionToast.source].label }
                    )}
                  </span>
                  {completionToast.workspacePath && (
                    <span className="max-w-[110px] truncate rounded bg-zinc-800/90 px-1.5 py-0.5 text-micro text-zinc-400">
                      {pathBasename(completionToast.workspacePath)}
                    </span>
                  )}
                </div>
                <p className="mt-0.5 line-clamp-1 text-caption text-zinc-400">
                  {completionToast.status === "error" && completionToast.error
                    ? completionToast.error
                    : completionToast.prompt}
                </p>
              </div>
              <div className="flex shrink-0 items-center gap-1">
                {(activeTab !== "sessions" ||
                  selectedKey !== completionToast.sessionId) && (
                  <button
                    type="button"
                    onClick={() => handleOpenCompletedNotice(completionToast)}
                    className={`rounded-md px-2 py-1 text-micro font-medium transition ${
                      completionToast.status === "error"
                        ? "bg-rose-500/20 text-rose-300 hover:bg-rose-500/30"
                        : "bg-emerald-500/20 text-emerald-300 hover:bg-emerald-500/30"
                    }`}
                  >
                    {translate(settings.locale, "toast.viewSession")}
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => setCompletionToast(null)}
                  className="rounded p-0.5 text-zinc-500 transition hover:bg-zinc-800 hover:text-zinc-200"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
            </div>
          )}
          {statusBanner && (
            <div className="popover-surface rounded-lg border border-zinc-700 bg-zinc-900/95 px-3.5 py-2 text-xs text-zinc-200 shadow-xl">
              {statusBanner}
            </div>
          )}
        </div>
      )}
      </div>
    </I18nProvider>
  );
}
