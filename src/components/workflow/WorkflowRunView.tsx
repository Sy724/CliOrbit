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
  AlertCircle,
  BookmarkPlus,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  CornerUpLeft,
  ExternalLink,
  FolderGit2,
  FolderOpen,
  GitBranch,
  GitCommitHorizontal,
  GitFork,
  Loader2,
  PanelLeftOpen,
  Shield,
  ShieldCheck,
  PanelRight,
  Paperclip,
  PauseCircle,
  Play,
  RotateCcw,
  SkipForward,
  SlidersHorizontal,
  Sparkles,
  Square,
  Terminal,
  Trash2,
  Wand2,
  XCircle,
} from "lucide-react";
import {
  api,
  formatTimestamp,
  SOURCE_META,
} from "../../api";
import { useI18n } from "../../i18n";
import { pathBasename } from "../../utils/path";
import {
  buildPromptWithAttachments,
  parsePromptAttachments,
} from "../../utils/attachments";
import { detectPermissionIssueText } from "../../utils/permissions";
import { useAttachmentInput } from "../../hooks/useAttachmentInput";
import { analyzeConversationTurns } from "../../turnChanges";
import { titlebarDragProps } from "../../windowDrag";
import {
  ComposerAttachmentList,
  MessageAttachmentList,
} from "../AttachmentStrip";
import {
  MarkdownRenderer,
  type FilePreviewTarget,
} from "../MarkdownRenderer";
import { SelectField } from "../SelectField";
import { StreamingTurnCard } from "../StreamingTurnCard";
import type { SessionTerminalStats } from "../TerminalPanel";
import { TokenUsagePopover } from "../TokenUsagePopover";
import { WorkflowDeliveryModal } from "./WorkflowDeliveryModal";
import {
  stripVerdictBlock,
  stripVerdictProtocolInstruction,
} from "./workflowStream";
import { ChatInteractionPopover } from "../ChatInteractionPopover";
import { Tooltip } from "../Tooltip";
import type {
  ActiveChatTurn,
  ChatInteractionResponse,
  GitStatusReport,
  HumanAction,
  RightPanelMode,
  SessionDetail,
  TouchedFile,
  WorkflowCostTier,
  WorkflowRecommendation,
  WorkflowRun,
  WorkflowRunDetail,
  WorkflowStage,
  WorkflowStageRun,
  WorkspaceStat,
  WorkspaceTabItem,
  WorkspaceTabKind,
  WorktreeStatusReport,
} from "../../types";

const TerminalPanel = lazy(() =>
  import("../TerminalPanel").then((m) => ({ default: m.TerminalPanel }))
);
const WorkspaceTabDrawer = lazy(() =>
  import("../WorkspaceTabDrawer").then((m) => ({
    default: m.WorkspaceTabDrawer,
  }))
);

function makeWorkflowTabItem(
  kind: WorkspaceTabKind,
  fileTarget?: FilePreviewTarget
): WorkspaceTabItem {
  const id = `wf-tab-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  if (kind === "file") {
    return {
      id,
      kind: "file",
      title: fileTarget?.path ? pathBasename(fileTarget.path) : "Files",
      filePath: fileTarget?.path,
      lineStart: fileTarget?.lineStart,
      lineEnd: fileTarget?.lineEnd,
    };
  }
  if (kind === "terminal") {
    return {
      id,
      kind: "terminal",
      title: "Terminal",
      terminalId: `wf-term-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    };
  }
  return {
    id,
    kind,
    title: kind === "changes" ? "Changes" : "New Tab",
  };
}

interface WorkflowRunViewProps {
  detail: WorkflowRunDetail | null;
  streamByStageRunId: Record<string, ActiveChatTurn>;
  workspaces: WorkspaceStat[];
  defaultWorkspace: string | null;
  defaultTemplateId: string | null;
  sidebarCollapsed: boolean;
  sessionListCollapsed: boolean;
  effectiveTheme: "dark" | "light";
  drawerMaxWidth: number;
  drawerWidth: number;
  drawerPreviewWidth: number;
  previewFontSize: number;
  deletedRunId?: string | null;
  onChangeDrawerWidth: (width: number) => void;
  onChangeDrawerPreviewWidth: (width: number) => void;
  onExpandSidebar: () => void;
  onExpandSessionList: () => void;
  onHumanAction: (runId: string, action: HumanAction) => void;
  onCancelRun: (runId: string) => void;
  onRerun?: (run: WorkflowRun) => void;
  onOpenSession: (sessionId: string) => void;
  onOpenFile?: (target: FilePreviewTarget) => void;
  submittingInteractionIds?: Record<string, boolean>;
  interactionErrorsById?: Record<string, string>;
  collapsedInteractionIds?: Record<string, boolean>;
  onToggleInteractionCollapsed?: (requestId: string) => void;
  onSubmitInteraction?: (response: ChatInteractionResponse) => void;
  onLaunchSmartRun: (params: {
    templateId: string;
    workspacePath: string;
    goal: string;
    stagesOverride: WorkflowStage[];
    reuseSameCliSession: boolean;
    allowInteractiveControl: boolean;
    costTier: WorkflowCostTier;
    maxBudgetUsd: number | null;
    useWorktree: boolean;
  }) => void;
  onSaveRecommendationAsTemplate: (rec: WorkflowRecommendation) => void;
  onWorkspacesChanged?: () => void;
  onNotify: (msg: string) => void;
}

const COMPACT_SOURCE_LABEL: Record<"claude" | "codex" | "agy", string> = {
  claude: "Claude",
  codex: "Codex",
  agy: "Agy",
};

function formatDuration(startMs: number, endMs: number): string {
  const sec = Math.max(0, Math.floor((endMs - startMs) / 1000));
  if (sec < 60) return `${sec}s`;
  const mins = Math.floor(sec / 60);
  const rem = sec % 60;
  return `${mins}m ${rem}s`;
}

function pauseReasonText(
  t: ReturnType<typeof useI18n>["t"],
  reason: string | null
): string {
  switch (reason) {
    case "stage_pause_after":
      return t("wf.pause.stage_pause_after");
    case "verdict_unparsed":
      return t("wf.pause.verdict_unparsed");
    case "verdict_inferred_pass":
      return t("wf.pause.verdict_inferred_pass");
    case "verdict_inferred_reject":
      return t("wf.pause.verdict_inferred_reject");
    case "max_reject_loops_reached":
      return t("wf.pause.max_reject_loops_reached");
    case "review_rejected_no_target":
      return t("wf.pause.review_rejected_no_target");
    case "command_failed":
      return t("wf.pause.command_failed");
    case "stage_execution_error":
      return t("wf.pause.stage_execution_error");
    case "stage_timeout":
      return t("wf.pause.stage_timeout");
    case "workspace_trust_required":
      return t("wf.pause.workspace_trust_required");
    case "permission_required":
      return t("wf.pause.permission_required");
    case "interrupted_by_restart":
      return t("wf.pause.interrupted_by_restart");
    case "interrupted_by_user":
      return t("wf.pause.interrupted_by_user");
    case "budget_limit_reached":
      return t("wf.pause.budget_limit_reached");
    default:
      return t("wf.pause.default");
  }
}

export function WorkflowRunView({
  detail,
  streamByStageRunId,
  workspaces,
  defaultWorkspace,
  defaultTemplateId,
  sidebarCollapsed,
  sessionListCollapsed,
  effectiveTheme,
  drawerMaxWidth,
  drawerWidth,
  drawerPreviewWidth,
  previewFontSize,
  deletedRunId = null,
  onChangeDrawerWidth,
  onChangeDrawerPreviewWidth,
  onExpandSidebar,
  onExpandSessionList,
  onHumanAction,
  onCancelRun,
  onRerun,
  onOpenSession,
  submittingInteractionIds,
  interactionErrorsById,
  collapsedInteractionIds,
  onToggleInteractionCollapsed,
  onSubmitInteraction,
  onLaunchSmartRun,
  onSaveRecommendationAsTemplate,
  onWorkspacesChanged,
  onNotify,
}: WorkflowRunViewProps) {
  const { locale, t } = useI18n();
  const [selectedStageId, setSelectedStageId] = useState<string | null>(null);
  const [selectedAttemptId, setSelectedAttemptId] = useState<string | null>(
    null
  );
  const [showPrompt, setShowPrompt] = useState(false);
  const [showQuickOptions, setShowQuickOptions] = useState(false);
  const [goalExpanded, setGoalExpanded] = useState(false);
  const [humanNote, setHumanNote] = useState("");
  const [rejectTargetId, setRejectTargetId] = useState<string>("");
  const [showCompletedRollback, setShowCompletedRollback] = useState(false);
  const [completedRollbackTargetId, setCompletedRollbackTargetId] =
    useState<string>("");
  const [keepRollbackSession, setKeepRollbackSession] = useState(false);
  const [trustingStage, setTrustingStage] = useState(false);
  const rollbackSessionManualRef = useRef(false);

  // In-place unified WorkspaceTabDrawer (Files, Changes, Persistent Terminal)
  const [drawerMode, setDrawerMode] = useState<RightPanelMode>("closed");
  const [drawerMaximized, setDrawerMaximized] = useState(false);
  const [drawerStateByRunId, setDrawerStateByRunId] = useState<
    Record<string, { tabs: WorkspaceTabItem[]; activeTabId: string | null }>
  >({});
  const drawerStateByRunIdRef = useRef(drawerStateByRunId);
  drawerStateByRunIdRef.current = drawerStateByRunId;
  const [wfTerminalEverMounted, setWfTerminalEverMounted] = useState(false);
  const [terminalStatsByRun, setTerminalStatsByRun] = useState<
    Record<string, SessionTerminalStats>
  >({});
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
  const [drawerSessionDetail, setDrawerSessionDetail] =
    useState<SessionDetail | null>(null);
  const [deliveryModalOpen, setDeliveryModalOpen] = useState(false);
  const [wtStatus, setWtStatus] = useState<WorktreeStatusReport | null>(null);
  const [wtCleaning, setWtCleaning] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const prevStatusByRunRef = useRef<Record<string, string>>({});
  const promptedRunIdsRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    if (wfTerminalEverMounted) return;
    const hasTerminalTab = Object.values(drawerStateByRunId).some((st) =>
      st.tabs.some((tab) => tab.kind === "terminal")
    );
    if (hasTerminalTab) {
      setWfTerminalEverMounted(true);
    }
  }, [drawerStateByRunId, wfTerminalEverMounted]);

  useEffect(() => {
    if (!deletedRunId) return;
    const key = `wf:${deletedRunId}`;
    setDrawerStateByRunId((prev) => {
      if (!(key in prev)) return prev;
      const next = { ...prev };
      delete next[key];
      return next;
    });
  }, [deletedRunId]);

  // Quick-Start Smart empty state
  const [quickWs, setQuickWs] = useState(
    defaultWorkspace || workspaces[0]?.workspacePath || ""
  );
  const [quickGoal, setQuickGoal] = useState("");
  const [quickTier, setQuickTier] = useState<WorkflowCostTier>("standard");
  const [quickAllowInteractive, setQuickAllowInteractive] = useState(true);
  const [quickBudget, setQuickBudget] = useState("");
  const [quickUseWorktree, setQuickUseWorktree] = useState(() => {
    try {
      return localStorage.getItem("cliorbit.wf.useWorktree") === "1";
    } catch {
      return false;
    }
  });
  const [quickRec, setQuickRec] = useState<WorkflowRecommendation | null>(null);
  const [quickAiLoading, setQuickAiLoading] = useState(false);
  const quickCardRef = useRef<HTMLDivElement>(null);
  const humanCardRef = useRef<HTMLDivElement>(null);
  const quickAttach = useAttachmentInput({
    containerRef: quickCardRef,
    enabled: !detail,
    onNotify,
  });
  const humanAttach = useAttachmentInput({
    containerRef: humanCardRef,
    enabled: detail?.run.status === "waiting_human",
    onNotify,
  });

  useEffect(() => {
    if (!quickWs && (defaultWorkspace || workspaces[0]?.workspacePath)) {
      setQuickWs(defaultWorkspace || workspaces[0].workspacePath);
    }
  }, [defaultWorkspace, workspaces, quickWs]);

  // Live instant recommendation preview as user types or changes cost tier in Quick Start
  useEffect(() => {
    if (detail) return;
    if (!quickWs.trim()) return;
    const goalText = quickGoal.trim() || "实现新功能";
    const timer = window.setTimeout(() => {
      api
        .recommendWorkflowPlan(goalText, quickWs.trim(), quickTier)
        .then((rec) => setQuickRec(rec))
        .catch(() => {});
    }, 160);
    return () => window.clearTimeout(timer);
  }, [detail, quickWs, quickGoal, quickTier]);

  const run = detail?.run ?? null;
  const stageRuns = detail?.stageRuns ?? [];
  const effectiveWorkspace = run
    ? run.worktreeCleaned
      ? (run.originWorkspacePath ?? run.workspacePath)
      : run.workspacePath
    : null;
  const wfTerminalSessionKey = run ? `wf:${run.id}` : "wf:none";
  const wfTerminalSessionKeyRef = useRef(wfTerminalSessionKey);
  wfTerminalSessionKeyRef.current = wfTerminalSessionKey;

  const currentDrawerState = drawerStateByRunId[wfTerminalSessionKey];
  const currentDrawerTabs = currentDrawerState?.tabs ?? [];
  const currentActiveDrawerTabId = currentDrawerState?.activeTabId ?? null;
  const currentActiveDrawerTab = useMemo(() => {
    if (currentDrawerTabs.length === 0) return null;
    if (!currentActiveDrawerTabId) return currentDrawerTabs[0];
    return (
      currentDrawerTabs.find((item) => item.id === currentActiveDrawerTabId) ??
      currentDrawerTabs[0]
    );
  }, [currentDrawerTabs, currentActiveDrawerTabId]);

  const activeTerminalStats: SessionTerminalStats = useMemo(
    () =>
      terminalStatsByRun[wfTerminalSessionKey] ?? {
        total: 0,
        running: 0,
        tabs: [],
      },
    [terminalStatsByRun, wfTerminalSessionKey]
  );

  const effectiveDrawerMode: RightPanelMode = run ? drawerMode : "closed";

  const handleToggleSummary = useCallback(() => {
    setDrawerMode((mode) => (mode === "summary" ? "closed" : "summary"));
  }, []);

  const handleToggleTabs = useCallback(() => {
    setDrawerMode((mode) => {
      if (mode === "tabs") {
        setDrawerMaximized(false);
        return "closed";
      }
      const key = wfTerminalSessionKeyRef.current;
      const existing = drawerStateByRunIdRef.current[key];
      if (!existing || existing.tabs.length === 0) {
        const fresh = makeWorkflowTabItem("new");
        setDrawerStateByRunId((prev) => {
          const cur = prev[key];
          if (cur && cur.tabs.length > 0) return prev;
          return { ...prev, [key]: { tabs: [fresh], activeTabId: fresh.id } };
        });
      }
      return "tabs";
    });
  }, []);

  const openOrFocusKindTab = useCallback((kind: WorkspaceTabKind) => {
    const key = wfTerminalSessionKeyRef.current;
    const existing = drawerStateByRunIdRef.current[key];
    const hit = existing?.tabs.find((item) => item.kind === kind);
    if (hit) {
      setDrawerStateByRunId((prev) => {
        const cur = prev[key];
        if (!cur) return prev;
        return { ...prev, [key]: { tabs: cur.tabs, activeTabId: hit.id } };
      });
    } else {
      const fresh = makeWorkflowTabItem(kind);
      setDrawerStateByRunId((prev) => {
        const cur = prev[key] ?? { tabs: [], activeTabId: null };
        const activeTab = cur.tabs.find((item) => item.id === cur.activeTabId);
        if (activeTab?.kind === "new") {
          return {
            ...prev,
            [key]: {
              tabs: cur.tabs.map((item) =>
                item.id === activeTab.id ? fresh : item
              ),
              activeTabId: fresh.id,
            },
          };
        }
        return {
          ...prev,
          [key]: { tabs: [...cur.tabs, fresh], activeTabId: fresh.id },
        };
      });
    }
    setDrawerMode("tabs");
  }, []);

  const handleOpenFileInWorkflowDrawer = useCallback(
    (target: FilePreviewTarget) => {
      const key = wfTerminalSessionKeyRef.current;
      setDrawerStateByRunId((prev) => {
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
        const fresh = makeWorkflowTabItem("file", target);
        const activeTab = cur.tabs.find((item) => item.id === cur.activeTabId);
        if (activeTab?.kind === "new") {
          return {
            ...prev,
            [key]: {
              tabs: cur.tabs.map((item) =>
                item.id === activeTab.id ? fresh : item
              ),
              activeTabId: fresh.id,
            },
          };
        }
        return {
          ...prev,
          [key]: { tabs: [...cur.tabs, fresh], activeTabId: fresh.id },
        };
      });
      setDrawerMode("tabs");
    },
    []
  );

  const handleCreateDrawerTab = useCallback((kind: WorkspaceTabKind) => {
    const key = wfTerminalSessionKeyRef.current;
    const item = makeWorkflowTabItem(kind);
    setDrawerStateByRunId((prev) => {
      const cur = prev[key] ?? { tabs: [], activeTabId: null };
      return {
        ...prev,
        [key]: { tabs: [...cur.tabs, item], activeTabId: item.id },
      };
    });
    setDrawerMode("tabs");
  }, []);

  const handleSwitchDrawerTabKind = useCallback(
    (tabId: string, kind: WorkspaceTabKind) => {
      const key = wfTerminalSessionKeyRef.current;
      const replacement = makeWorkflowTabItem(kind);
      setDrawerStateByRunId((prev) => {
        const cur = prev[key];
        if (!cur) return prev;
        return {
          ...prev,
          [key]: {
            tabs: cur.tabs.map((item) => (item.id === tabId ? replacement : item)),
            activeTabId: replacement.id,
          },
        };
      });
      setDrawerMode("tabs");
    },
    []
  );

  const handleCloseDrawerTab = useCallback((tabId: string) => {
    const key = wfTerminalSessionKeyRef.current;
    const cur = drawerStateByRunIdRef.current[key];
    if (!cur) return;
    const idx = cur.tabs.findIndex((item) => item.id === tabId);
    if (idx < 0) return;
    const removed = cur.tabs[idx];
    const nextTabs = cur.tabs.filter((item) => item.id !== tabId);
    const nextActiveId =
      cur.activeTabId !== tabId
        ? cur.activeTabId
        : (nextTabs[Math.max(0, idx - 1)]?.id ?? nextTabs[0]?.id ?? null);

    if (removed.kind === "terminal" && removed.terminalId) {
      setCloseTerminalRequest({ id: removed.terminalId, seq: Date.now() });
    }
    if (nextTabs.length === 0) {
      setDrawerMode("closed");
      setDrawerMaximized(false);
    }
    setDrawerStateByRunId((prev) => ({
      ...prev,
      [key]: { tabs: nextTabs, activeTabId: nextActiveId },
    }));
  }, []);

  const handleUpdateFileTab = useCallback(
    (tabId: string, target: FilePreviewTarget) => {
      const key = wfTerminalSessionKeyRef.current;
      setDrawerStateByRunId((prev) => {
        const cur = prev[key];
        if (!cur) return prev;
        return {
          ...prev,
          [key]: {
            tabs: cur.tabs.map((item) =>
              item.id === tabId
                ? {
                    ...item,
                    title: pathBasename(target.path),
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

  const refreshGit = useCallback(async (ws: string | null) => {
    if (!ws) {
      setGitInfo(null);
      return;
    }
    setLoadingGit(true);
    try {
      const report = await api.gitStatus(ws);
      setGitInfo(report);
    } catch {
      setGitInfo(null);
    } finally {
      setLoadingGit(false);
    }
  }, []);

  useEffect(() => {
    if (run?.status !== "running") return;
    setNowMs(Date.now());
    const timer = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [run?.status, run?.id]);

  useEffect(() => {
    if (
      run &&
      effectiveWorkspace &&
      (effectiveDrawerMode !== "closed" ||
        run.status === "completed" ||
        run.status === "waiting_human")
    ) {
      void refreshGit(effectiveWorkspace);
    }
  }, [run?.id, run?.status, effectiveWorkspace, effectiveDrawerMode, refreshGit]);

  const refreshWorktreeStatus = useCallback(async (runId: string | null) => {
    if (!runId) {
      setWtStatus(null);
      return;
    }
    try {
      const report = await api.workflowWorktreeStatus(runId);
      setWtStatus(report);
    } catch {
      setWtStatus(null);
    }
  }, []);

  useEffect(() => {
    if (run && run.worktreePath && !run.worktreeCleaned && run.status !== "running") {
      void refreshWorktreeStatus(run.id);
    } else {
      setWtStatus(null);
    }
  }, [run?.id, run?.status, run?.worktreePath, run?.worktreeCleaned, refreshWorktreeStatus]);

  useEffect(() => {
    if (!run) {
      setSelectedStageId(null);
      setSelectedAttemptId(null);
      setDrawerMaximized(false);
      setDeliveryModalOpen(false);
      return;
    }
    const prevStatus = prevStatusByRunRef.current[run.id];
    prevStatusByRunRef.current[run.id] = run.status;

    const hasWtChanges =
      Boolean(run.worktreePath && !run.worktreeCleaned && wtStatus) &&
      ((wtStatus?.uncommittedFiles ?? 0) > 0 || (wtStatus?.aheadCommits ?? 0) > 0);
    const hasDirectChanges =
      !run.worktreePath &&
      Boolean(gitInfo?.isRepo) &&
      (gitInfo?.files.length ?? 0) > 0;

    if (
      prevStatus === "running" &&
      run.status === "completed" &&
      (hasWtChanges || hasDirectChanges) &&
      !promptedRunIdsRef.current.has(run.id)
    ) {
      promptedRunIdsRef.current.add(run.id);
      setDeliveryModalOpen(true);
    }
  }, [run?.id, run?.status, run?.worktreePath, run?.worktreeCleaned, wtStatus, gitInfo]);

  useEffect(() => {
    if (!run) {
      setSelectedStageId(null);
      setSelectedAttemptId(null);
      setShowCompletedRollback(false);
      setCompletedRollbackTargetId("");
      return;
    }
    const cur =
      run.stages[run.currentStageIndex] ?? run.stages[run.stages.length - 1];
    setSelectedStageId(cur?.id ?? null);
    setSelectedAttemptId(null);
    setHumanNote("");
    setShowCompletedRollback(false);
    setKeepRollbackSession(false);
    rollbackSessionManualRef.current = false;
    const earlierStages = run.stages.slice(
      0,
      Math.min(run.stages.length, run.currentStageIndex)
    );
    const configuredTarget = cur?.rejectTargetStageId;
    const waitingDefault =
      configuredTarget &&
      earlierStages.some((st) => st.id === configuredTarget)
        ? configuredTarget
        : (earlierStages[earlierStages.length - 1]?.id ?? "");
    setRejectTargetId(waitingDefault);
    const completedDefault =
      run.stages[
        Math.max(
          0,
          Math.min(run.currentStageIndex, run.stages.length - 1) - 1
        )
      ]?.id ??
      run.stages[0]?.id ??
      "";
    setCompletedRollbackTargetId(completedDefault);
  }, [run?.id, run?.currentStageIndex, run?.status]);

  useEffect(() => {
    setGoalExpanded(false);
  }, [run?.id]);

  const stageRunsForSelected = useMemo(() => {
    if (!selectedStageId) return [];
    return stageRuns.filter((sr) => sr.stageId === selectedStageId);
  }, [stageRuns, selectedStageId]);

  const activeStageRun: WorkflowStageRun | null = useMemo(() => {
    if (stageRunsForSelected.length === 0) return null;
    if (selectedAttemptId) {
      const hit = stageRunsForSelected.find((s) => s.id === selectedAttemptId);
      if (hit) return hit;
    }
    return stageRunsForSelected[stageRunsForSelected.length - 1];
  }, [stageRunsForSelected, selectedAttemptId]);

  const drawerSessionId = useMemo(() => {
    if (activeStageRun?.sessionId) return activeStageRun.sessionId;
    for (let i = stageRuns.length - 1; i >= 0; i--) {
      if (stageRuns[i].sessionId) return stageRuns[i].sessionId;
    }
    return null;
  }, [activeStageRun?.sessionId, stageRuns]);

  useEffect(() => {
    if (!run || !drawerSessionId || effectiveDrawerMode === "closed") {
      if (!run || !drawerSessionId) setDrawerSessionDetail(null);
      return;
    }
    let cancelled = false;
    api
      .getSessionDetail(drawerSessionId)
      .then((res) => {
        if (!cancelled) setDrawerSessionDetail(res);
      })
      .catch(() => {
        if (!cancelled) setDrawerSessionDetail(null);
      });
    return () => {
      cancelled = true;
    };
  }, [
    run?.id,
    run?.updatedAt,
    drawerSessionId,
    effectiveDrawerMode,
    activeStageRun?.status,
  ]);

  const drawerTurns = useMemo(
    () =>
      drawerSessionDetail
        ? analyzeConversationTurns(
            drawerSessionDetail.messages,
            effectiveWorkspace
          )
        : [],
    [drawerSessionDetail, effectiveWorkspace]
  );

  const drawerTouchedFiles: TouchedFile[] = useMemo(
    () => drawerSessionDetail?.touchedFiles ?? [],
    [drawerSessionDetail]
  );

  const needsTrafficLightInset = sidebarCollapsed && sessionListCollapsed;
  const expandButtons = (
    <div className="flex items-center gap-1">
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
      {!sidebarCollapsed && sessionListCollapsed && (
        <Tooltip content={t("layout.expandSessionList")} shortcut="⌘⇧B">
          <button
            type="button"
            onClick={onExpandSessionList}
            className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-zinc-400 transition hover:bg-zinc-800/60 hover:text-zinc-100"
          >
            <PanelLeftOpen className="h-3.5 w-3.5" />
          </button>
        </Tooltip>
      )}
    </div>
  );

  const handleQuickAiDesign = async () => {
    if (!quickGoal.trim() || !quickWs.trim() || quickAiLoading) return;
    setQuickAiLoading(true);
    try {
      const rec = await api.aiGenerateWorkflowPlan(
        quickGoal.trim(),
        quickWs.trim(),
        null
      );
      setQuickRec(rec);
    } finally {
      setQuickAiLoading(false);
    }
  };

  const handleCleanupWorktree = async () => {
    if (!run || wtCleaning) return;
    setWtCleaning(true);
    try {
      await api.workflowCleanupWorktree(run.id, true);
      onNotify(t("wf.worktreeCleanedToast"));
      setWtStatus(null);
      onWorkspacesChanged?.();
    } catch (err) {
      onNotify(String(err));
    } finally {
      setWtCleaning(false);
    }
  };

  const liveStreamTurn = activeStageRun
    ? streamByStageRunId[activeStageRun.id]
    : undefined;
  const displayStreamTurn = liveStreamTurn
    ? {
        ...liveStreamTurn,
        prompt: stripVerdictProtocolInstruction(
          liveStreamTurn.prompt || activeStageRun?.renderedPrompt || ""
        ),
        text:
          activeStageRun?.kind === "agent"
            ? stripVerdictBlock(
                liveStreamTurn.text,
                liveStreamTurn.status === "running"
              )
            : liveStreamTurn.text,
      }
    : undefined;
  const cleanedOutput = activeStageRun
    ? activeStageRun.kind === "agent"
      ? stripVerdictBlock(activeStageRun.outputText)
      : activeStageRun.outputText
    : "";
  const cleanedRenderedPrompt = activeStageRun
    ? activeStageRun.kind === "agent"
      ? stripVerdictProtocolInstruction(activeStageRun.renderedPrompt)
      : activeStageRun.renderedPrompt
    : "";

  const latestByStageId = new Map<string, WorkflowStageRun>();
  const countByStageId = new Map<string, number>();
  for (const sr of stageRuns) {
    latestByStageId.set(sr.stageId, sr);
    countByStageId.set(sr.stageId, (countByStageId.get(sr.stageId) ?? 0) + 1);
  }

  const waitingRollbackTargets = run
    ? run.stages.slice(0, Math.min(run.stages.length, run.currentStageIndex))
    : [];
  const allRollbackTargets = run ? run.stages : [];
  const isStageIncompletePause =
    run?.pauseReason === "interrupted_by_user" ||
    run?.pauseReason === "interrupted_by_restart" ||
    run?.pauseReason === "stage_execution_error" ||
    run?.pauseReason === "stage_timeout" ||
    run?.pauseReason === "workspace_trust_required" ||
    run?.pauseReason === "permission_required";
  const isWorktreeCleaned = Boolean(run?.worktreeCleaned);
  const currentStage = run
    ? (run.stages[run.currentStageIndex] ?? run.stages[run.stages.length - 1])
    : null;
  const detectedPausePermIssue =
    run?.status === "waiting_human"
      ? detectPermissionIssueText(run.error)
      : null;
  const isTrustPause = Boolean(
    run?.status === "waiting_human" &&
      currentStage?.kind === "agent" &&
      (currentStage.source === "claude" || currentStage.source === "codex") &&
      (run.pauseReason === "workspace_trust_required" ||
        detectedPausePermIssue === "workspace_trust")
  );
  const isApprovalPause = Boolean(
    run?.status === "waiting_human" &&
      currentStage?.kind === "agent" &&
      !isTrustPause &&
      (run.pauseReason === "permission_required" ||
        detectedPausePermIssue === "approval")
  );
  const interruptedStageMayHaveEdits = Boolean(
    isStageIncompletePause &&
      currentStage?.kind === "agent" &&
      (currentStage.executionMode === "auto" ||
        currentStage.executionMode === "acceptEdits")
  );

  const recommendApprove = run?.pauseReason === "verdict_inferred_pass";
  const recommendReject = run?.pauseReason === "verdict_inferred_reject";
  const recommendRetry =
    run?.pauseReason === "stage_execution_error" ||
    run?.pauseReason === "stage_timeout" ||
    run?.pauseReason === "workspace_trust_required" ||
    run?.pauseReason === "permission_required" ||
    run?.pauseReason === "command_failed" ||
    run?.pauseReason === "interrupted_by_user" ||
    run?.pauseReason === "interrupted_by_restart";
  const uncommittedCount = gitInfo?.files.length ?? 0;

  return (
    <div className="flex min-w-0 flex-1 overflow-hidden">
      {!run ? (
        <main className="flex min-h-0 flex-1 flex-col bg-zinc-950">
          <header
            {...titlebarDragProps}
            className={`glass-chrome flex h-12 shrink-0 items-center justify-between pr-3 ${
              needsTrafficLightInset ? "pl-[max(var(--inset-traffic),16px)]" : "pl-4"
            }`}
          >
            {expandButtons}
          </header>

          <div className="flex flex-1 flex-col items-center justify-center overflow-y-auto px-6 py-8">
            <div className="w-full max-w-2xl space-y-5">
              <div className="text-center space-y-1.5">
                <div className="mx-auto flex h-11 w-11 items-center justify-center rounded-2xl bg-indigo-500/15 text-indigo-400">
                  <Sparkles className="h-5 w-5" />
                </div>
                <h1 className="text-base font-semibold tracking-tight text-zinc-100">
                  {t("wf.quickStartTitle")}
                </h1>
                <p className="mx-auto max-w-md text-xs leading-relaxed text-zinc-400">
                  {t("wf.quickStartSubtitle")}
                </p>
              </div>

              <div
                ref={quickCardRef}
                {...quickAttach.dragHandlers}
                className={`composer-card relative space-y-3.5 rounded-2xl border p-4 transition ${
                  quickAttach.isDraggingOver
                    ? "border-indigo-400 ring-2 ring-indigo-500/40"
                    : ""
                }`}
              >
                {quickAttach.isDraggingOver && (
                  <div className="pointer-events-none absolute inset-0 z-20 flex items-center justify-center rounded-2xl bg-indigo-500/12 text-xs font-medium text-indigo-200 backdrop-blur-[1px]">
                    {t("attachment.dropHint")}
                  </div>
                )}
                <div className="flex items-center gap-2">
                  <FolderGit2 className="h-3.5 w-3.5 shrink-0 text-zinc-500" />
                  <SelectField
                    value={quickWs}
                    onChange={(e) => setQuickWs(e.target.value)}
                  >
                    {workspaces.map((w) => (
                      <option key={w.workspacePath} value={w.workspacePath}>
                        {w.displayName} — {w.workspacePath}
                      </option>
                    ))}
                  </SelectField>
                </div>

                <ComposerAttachmentList
                  attachments={quickAttach.attachments}
                  onRemove={quickAttach.removeAttachment}
                />

                <textarea
                  rows={3}
                  value={quickGoal}
                  onPaste={quickAttach.handlePaste}
                  onChange={(e) => setQuickGoal(e.target.value)}
                  placeholder={t("wf.smartPlaceholder")}
                  className="composer-textarea w-full resize-none bg-transparent text-xs leading-relaxed text-zinc-100 placeholder:text-zinc-500"
                />

                {quickRec && (
                  <div className="space-y-2 border-t border-zinc-800/60 pt-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-1.5 text-caption">
                        {quickRec.stages.map((st, idx) => (
                          <div key={st.id} className="flex items-center gap-1.5">
                            <span className="inline-flex items-center gap-1.5 rounded-lg bg-zinc-800/50 px-2 py-1 text-zinc-200">
                              {st.kind === "command" ? (
                                <Terminal className="h-3 w-3 text-cyan-400" />
                              ) : (
                                <span
                                  className={`h-1.5 w-1.5 rounded-full ${SOURCE_META[st.source].dotClass}`}
                                />
                              )}
                              <span className="font-medium">{st.name}</span>
                              {st.pauseAfter && (
                                <PauseCircle className="h-3 w-3 text-amber-400" />
                              )}
                            </span>
                            {idx < quickRec.stages.length - 1 && (
                              <ChevronRight className="h-3 w-3 text-zinc-600" />
                            )}
                          </div>
                        ))}
                      </div>

                      <button
                        type="button"
                        disabled={!quickGoal.trim() || quickAiLoading}
                        onClick={() => void handleQuickAiDesign()}
                        className="inline-flex shrink-0 items-center gap-1 rounded-lg bg-purple-500/15 px-2.5 py-1 text-micro font-medium text-purple-300 transition hover:bg-purple-500/25 disabled:opacity-40"
                      >
                        {quickAiLoading ? (
                          <Loader2 className="h-3 w-3 animate-spin" />
                        ) : (
                          <Wand2 className="h-3 w-3" />
                        )}
                        {quickAiLoading
                          ? t("wf.smartAiGenerating")
                          : t("wf.smartAiGenerateBtn")}
                      </button>
                    </div>

                    <p className="text-micro leading-relaxed text-zinc-500">
                      {(() => {
                        const stack = quickRec.profile.languages
                          .concat(quickRec.profile.frameworks)
                          .slice(0, 3);
                        return stack.length > 0
                          ? `${stack.join(" · ")} · ${quickRec.rationale}`
                          : quickRec.rationale;
                      })()}
                    </p>
                  </div>
                )}

                {showQuickOptions && (
                  <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl bg-zinc-800/40 px-3 py-2.5">
                    <div className="flex flex-wrap items-center gap-3">
                      <div className="segmented-track grid grid-cols-3 gap-0.5 rounded-lg p-0.5">
                        {(["eco", "standard", "strict"] as const).map((tier) => (
                          <button
                            key={tier}
                            type="button"
                            onClick={() => setQuickTier(tier)}
                            className={`rounded-md px-2 py-1 text-micro font-medium transition ${
                              quickTier === tier
                                ? "segmented-pill-active"
                                : "text-zinc-500 hover:text-zinc-300"
                            }`}
                          >
                            {t(`wf.tier.${tier}`)}
                          </button>
                        ))}
                      </div>
                      <div className="flex items-center gap-1.5 text-micro text-zinc-500">
                        <span>{t("wf.budgetLabel")}</span>
                        <input
                          type="number"
                          min={0.01}
                          step={0.1}
                          value={quickBudget}
                          onChange={(e) => setQuickBudget(e.target.value)}
                          placeholder={t("wf.budgetPlaceholder")}
                          className="search-field h-7 w-24 rounded-md px-2 font-mono text-micro outline-none focus:border-indigo-500/60"
                        />
                      </div>
                      <label
                        title={t("wf.allowInteractiveHint")}
                        className="flex cursor-pointer items-center gap-1.5 text-micro text-zinc-300"
                      >
                        <input
                          type="checkbox"
                          className="accent-indigo-500"
                          checked={quickAllowInteractive}
                          onChange={(e) =>
                            setQuickAllowInteractive(e.target.checked)
                          }
                        />
                        <span>{t("wf.allowInteractive")}</span>
                      </label>
                    </div>
                    <button
                      type="button"
                      disabled={!quickRec}
                      onClick={() =>
                        quickRec && onSaveRecommendationAsTemplate(quickRec)
                      }
                      className="inline-flex h-7 items-center gap-1.5 rounded-lg px-2.5 text-micro font-medium text-zinc-400 transition hover:bg-zinc-800/60 hover:text-zinc-100 disabled:opacity-40"
                    >
                      <BookmarkPlus className="h-3.5 w-3.5" />
                      {t("wf.quickStartCustom")}
                    </button>
                  </div>
                )}

                <div className="flex items-center justify-between gap-2 border-t border-zinc-800/60 pt-3">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <Tooltip content={t("attachment.uploadTooltip")} side="top">
                      <button
                        type="button"
                        disabled={quickAttach.uploading}
                        onClick={() => void quickAttach.pickFiles()}
                        className="flex h-8 w-8 items-center justify-center rounded-lg text-zinc-400 transition hover:bg-zinc-800/60 hover:text-zinc-100 disabled:opacity-40"
                      >
                        {quickAttach.uploading ? (
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        ) : (
                          <Paperclip className="h-3.5 w-3.5" />
                        )}
                      </button>
                    </Tooltip>
                    <button
                      type="button"
                      title={t("wf.useWorktreeHint")}
                      onClick={() => {
                        const checked = !quickUseWorktree;
                        setQuickUseWorktree(checked);
                        try {
                          localStorage.setItem(
                            "cliorbit.wf.useWorktree",
                            checked ? "1" : "0"
                          );
                        } catch {
                          // ignore
                        }
                      }}
                      className={`inline-flex h-8 items-center gap-1.5 rounded-lg px-2.5 text-caption font-medium transition ${
                        quickUseWorktree
                          ? "bg-cyan-500/15 text-cyan-300"
                          : "text-zinc-400 hover:bg-zinc-800/60 hover:text-zinc-100"
                      }`}
                    >
                      <GitFork className="h-3.5 w-3.5" />
                      <span>Worktree</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => setShowQuickOptions((v) => !v)}
                      className={`inline-flex h-8 items-center gap-1.5 rounded-lg px-2.5 text-caption font-medium transition ${
                        showQuickOptions ||
                        quickTier !== "standard" ||
                        quickBudget.trim()
                          ? "bg-zinc-800/60 text-zinc-100"
                          : "text-zinc-400 hover:bg-zinc-800/60 hover:text-zinc-100"
                      }`}
                    >
                      <SlidersHorizontal className="h-3.5 w-3.5" />
                      <span>{t("wf.optionsBtn")}</span>
                      {(quickTier !== "standard" || quickBudget.trim()) && (
                        <span className="font-mono text-micro text-zinc-500">
                          {[
                            quickTier !== "standard"
                              ? quickTier === "eco"
                                ? "Eco"
                                : "Strict"
                              : null,
                            quickBudget.trim() ? `$${quickBudget.trim()}` : null,
                          ]
                            .filter(Boolean)
                            .join(" · ")}
                        </span>
                      )}
                    </button>
                  </div>
                  <button
                    type="button"
                    disabled={
                      !quickGoal.trim() ||
                      !quickWs.trim() ||
                      !quickRec ||
                      !defaultTemplateId
                    }
                    onClick={() => {
                      if (!quickRec || !defaultTemplateId) return;
                      const parsed = Number(quickBudget);
                      onLaunchSmartRun({
                        templateId: defaultTemplateId,
                        workspacePath: quickWs.trim(),
                        goal: buildPromptWithAttachments(
                          quickGoal.trim(),
                          quickAttach.attachments
                        ),
                        stagesOverride: quickRec.stages,
                        reuseSameCliSession: true,
                        allowInteractiveControl: quickAllowInteractive,
                        costTier: quickTier,
                        maxBudgetUsd:
                          quickBudget.trim() && Number.isFinite(parsed) && parsed > 0
                            ? parsed
                            : null,
                        useWorktree: quickUseWorktree,
                      });
                      setQuickGoal("");
                      quickAttach.clearAttachments(false);
                    }}
                    className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-lg bg-indigo-500 px-4 text-xs font-medium text-white shadow-xs transition hover:bg-indigo-400 disabled:opacity-40"
                  >
                    <Play className="h-3.5 w-3.5 fill-current" />
                    {t("wf.quickStartLaunch")}
                  </button>
                </div>
              </div>
            </div>
          </div>
      </main>
      ) : !(effectiveDrawerMode === "tabs" && drawerMaximized) ? (
      <main className="relative flex min-w-0 flex-1 flex-col overflow-hidden bg-zinc-950">
        {/* Top Liquid Glass header matching ConversationView */}
        <header
          {...titlebarDragProps}
          className={`glass-chrome flex h-12 shrink-0 items-center justify-between gap-3 border-b border-zinc-800/60 pr-3 ${
            needsTrafficLightInset ? "pl-[max(var(--inset-traffic),16px)]" : "pl-4"
          }`}
        >
          <div className="flex min-w-0 items-center gap-2">
            {expandButtons}
            <span className="truncate text-xs font-semibold text-zinc-100">
              {run.templateName}
            </span>
            <span className="text-zinc-500/60">·</span>
            <span className="shrink-0 text-caption text-zinc-400">
              {pathBasename(run.originWorkspacePath ?? run.workspacePath)}
            </span>
            {run.worktreeBranch && (
              <Tooltip
                content={
                  run.worktreeCleaned
                    ? `${run.worktreeBranch} (${t("wf.worktreeCleaned")})`
                    : run.worktreePath || run.worktreeBranch
                }
              >
                <button
                  type="button"
                  disabled={Boolean(run.worktreeCleaned) || !run.worktreePath}
                  onClick={() => {
                    if (run.worktreePath && !run.worktreeCleaned) {
                      void api.revealInFinder(run.worktreePath);
                    }
                  }}
                  className={`inline-flex shrink-0 items-center gap-1 rounded-md px-1.5 py-0.5 font-mono text-micro transition ${
                    run.worktreeCleaned
                      ? "text-zinc-500"
                      : "bg-cyan-500/15 text-cyan-300 hover:bg-cyan-500/25"
                  }`}
                >
                  <GitFork className="h-3 w-3" />
                  <span className="max-w-[140px] truncate">
                    {run.worktreeBranch}
                  </span>
                </button>
              </Tooltip>
            )}
          </div>

          <div className="flex shrink-0 items-center gap-1">
            {detail?.costSummary && (
              <TokenUsagePopover
                usage={detail.costSummary}
                maxBudgetUsd={run.maxBudgetUsd}
                models={Array.from(
                  new Set(
                    detail.stageRuns
                      .map((sr) => sr.model?.trim() ?? "")
                      .filter(Boolean)
                  )
                )}
                metaLabel={
                  detail.stageRuns.length > 0
                    ? t("tokenCard.stagesCount", {
                        count: detail.stageRuns.length,
                      })
                    : undefined
                }
              />
            )}
            {run.status === "running" && (
              <Tooltip content={t("wf.interruptTooltip")}>
                <button
                  type="button"
                  onClick={() => onCancelRun(run.id)}
                  className="inline-flex h-7 items-center gap-1.5 rounded-lg bg-rose-500/15 px-2.5 text-xs font-medium text-rose-300 transition hover:bg-rose-500/25"
                >
                  <Square className="h-3 w-3 fill-current" />
                  {t("wf.cancelRun")}
                </button>
              </Tooltip>
            )}
            {run.status === "completed" &&
              !isWorktreeCleaned &&
              run.stages.length > 0 && (
              <button
                type="button"
                onClick={() => setShowCompletedRollback((v) => !v)}
                className={`inline-flex h-7 items-center gap-1.5 rounded-lg px-2.5 text-xs transition ${
                  showCompletedRollback
                    ? "bg-amber-500/15 text-amber-200"
                    : "text-zinc-400 hover:bg-zinc-800/60 hover:text-zinc-100"
                }`}
              >
                <CornerUpLeft className="h-3 w-3" />
                {t("wf.rollbackStageBtn")}
              </button>
            )}
            {run.status !== "running" && onRerun && (
              <button
                type="button"
                onClick={() => onRerun(run)}
                className="inline-flex h-7 items-center gap-1.5 rounded-lg px-2.5 text-xs text-zinc-400 transition hover:bg-zinc-800/60 hover:text-zinc-100"
              >
                <RotateCcw className="h-3 w-3" />
                {t("wf.rerunBtn")}
              </button>
            )}
            {effectiveDrawerMode === "closed" && (
              <Tooltip content={t("panel.tabsTooltip")}>
                <button
                  type="button"
                  onClick={handleToggleTabs}
                  className="inline-flex h-7 w-7 items-center justify-center rounded-lg text-zinc-400 transition hover:bg-zinc-800/60 hover:text-zinc-100"
                >
                  <PanelRight className="h-3.5 w-3.5" />
                </button>
              </Tooltip>
            )}
          </div>
        </header>

        {/* Sleek compact pipeline stepper */}
        <div className="glass-chrome shrink-0 overflow-x-auto border-b border-zinc-800/60 px-4 py-2.5">
          <div className="flex min-w-max items-center gap-1.5">
            {run.stages.map((st, idx) => {
              const latest = latestByStageId.get(st.id);
              const attempts = countByStageId.get(st.id) ?? 0;
              const isSelected = st.id === selectedStageId;
              const isCurrent =
                idx === run.currentStageIndex &&
                (run.status === "running" || run.status === "waiting_human");

              const icon = (() => {
                if (latest?.status === "running") {
                  return (
                    <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-indigo-400" />
                  );
                }
                if (latest?.status === "failed") {
                  return (
                    <AlertCircle className="h-3.5 w-3.5 shrink-0 text-rose-400" />
                  );
                }
                if (latest?.status === "cancelled") {
                  return (
                    <XCircle className="h-3.5 w-3.5 shrink-0 text-zinc-500" />
                  );
                }
                if (latest?.status === "skipped") {
                  return (
                    <SkipForward className="h-3.5 w-3.5 shrink-0 text-zinc-400" />
                  );
                }
                if (latest?.status === "completed") {
                  if (latest.verdict?.decision === "REJECT") {
                    return (
                      <CornerUpLeft className="h-3.5 w-3.5 shrink-0 text-rose-400" />
                    );
                  }
                  return (
                    <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-emerald-400" />
                  );
                }
                if (isCurrent && run.status === "waiting_human") {
                  return (
                    <PauseCircle className="h-3.5 w-3.5 shrink-0 text-amber-400" />
                  );
                }
                return (
                  <Clock className="h-3.5 w-3.5 shrink-0 text-zinc-600" />
                );
              })();

              return (
                <div key={st.id} className="flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => {
                      setSelectedStageId(st.id);
                      setSelectedAttemptId(null);
                    }}
                    className={`flex min-w-[138px] flex-col rounded-lg border px-2.5 py-1.5 text-left transition ${
                      isSelected
                        ? "msg-card-selected"
                        : isCurrent
                          ? "msg-card border-amber-500/40"
                          : "msg-card hover:border-zinc-700"
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex min-w-0 items-center gap-1.5">
                        {icon}
                        <span className="truncate text-xs font-medium text-zinc-100">
                          {idx + 1}. {st.name}
                        </span>
                      </div>
                      {attempts > 1 && (
                        <span className="shrink-0 font-mono text-micro tabular-nums text-amber-400">
                          ×{attempts}
                        </span>
                      )}
                    </div>
                    <div className="mt-1 flex items-center justify-between gap-2 text-micro text-zinc-500">
                      <div className="flex items-center gap-1.5">
                        {st.kind === "agent" ? (
                          <span className="inline-flex items-center gap-1">
                            <span
                              className={`h-1.5 w-1.5 rounded-full ${SOURCE_META[st.source].dotClass}`}
                            />
                            <span>{COMPACT_SOURCE_LABEL[st.source]}</span>
                          </span>
                        ) : (
                          <span className="inline-flex items-center gap-1 text-cyan-400">
                            <Terminal className="h-2.5 w-2.5" />
                            <span>{t("wf.kindCommand")}</span>
                          </span>
                        )}
                        {st.pauseAfter && (
                          <PauseCircle className="h-3 w-3 text-amber-400" />
                        )}
                      </div>
                      {latest && (
                        <span className="font-mono text-micro tabular-nums text-zinc-500">
                          {formatDuration(
                            latest.startedAt,
                            latest.finishedAt ??
                              (latest.status === "running" ? nowMs : latest.startedAt)
                          )}
                        </span>
                      )}
                    </div>
                  </button>
                  {idx < run.stages.length - 1 && (
                    <ChevronRight className="h-3 w-3 shrink-0 text-zinc-600" />
                  )}
                </div>
              );
            })}
          </div>
        </div>

        {/* Scrollable main content */}
        <div className="flex-1 overflow-y-auto px-6 py-4">
          <div className="mx-auto max-w-4xl space-y-3.5">
          {/* Collapsible compact Goal bar */}
          {(() => {
            const parsedGoal = parsePromptAttachments(run.goal);
            return (
              <div className="msg-user-card rounded-xl border px-3.5 py-2">
                <button
                  type="button"
                  onClick={() => setGoalExpanded((v) => !v)}
                  className="flex w-full items-center justify-between gap-2 text-left"
                >
                  <div className="flex min-w-0 flex-1 items-center gap-2">
                    <span className="shrink-0 text-micro font-medium text-indigo-400">
                      {t("wf.goalLabel")}
                    </span>
                    {!goalExpanded && (
                      <span className="truncate text-xs text-zinc-100">
                        {parsedGoal.text}
                      </span>
                    )}
                    {parsedGoal.paths.length > 0 && !goalExpanded && (
                      <span className="inline-flex shrink-0 items-center gap-0.5 text-micro tabular-nums text-zinc-400">
                        <Paperclip className="h-3 w-3" />
                        {parsedGoal.paths.length}
                      </span>
                    )}
                  </div>
                  {goalExpanded ? (
                    <ChevronDown className="h-3.5 w-3.5 shrink-0 text-zinc-400" />
                  ) : (
                    <ChevronRight className="h-3.5 w-3.5 shrink-0 text-zinc-400" />
                  )}
                </button>
                {goalExpanded && (
                  <div className="mt-2 space-y-2">
                    {parsedGoal.paths.length > 0 && (
                      <MessageAttachmentList
                        paths={parsedGoal.paths}
                        onOpenFile={handleOpenFileInWorkflowDrawer}
                      />
                    )}
                    <p className="whitespace-pre-wrap text-xs leading-relaxed text-zinc-100">
                      {parsedGoal.text}
                    </p>
                  </div>
                )}
              </div>
            );
          })()}

          {/* Worktree Isolation Delivery & Merge Bar */}
          {run.worktreePath &&
            !run.worktreeCleaned &&
            run.status !== "running" &&
            wtStatus && (
              <div className="msg-card space-y-2 rounded-xl border border-cyan-500/30 px-3.5 py-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex min-w-0 flex-wrap items-center gap-1.5 text-micro">
                    <GitFork className="h-3.5 w-3.5 shrink-0 text-cyan-400" />
                    <span className="font-mono text-caption text-cyan-300">
                      {wtStatus.branch} → {wtStatus.mainCurrentBranch}
                    </span>
                    {wtStatus.uncommittedFiles > 0 && (
                      <>
                        <span className="text-zinc-500/60">·</span>
                        <span className="text-amber-300">
                          {t("wf.worktreeUncommitted", {
                            count: wtStatus.uncommittedFiles,
                          })}
                        </span>
                      </>
                    )}
                    {wtStatus.aheadCommits > 0 && (
                      <>
                        <span className="text-zinc-500/60">·</span>
                        <span className="text-emerald-300">
                          {t("wf.worktreeAhead", {
                            count: wtStatus.aheadCommits,
                          })}
                        </span>
                      </>
                    )}
                    {(wtStatus.totalAdditions > 0 ||
                      wtStatus.totalDeletions > 0) && (
                      <>
                        <span className="text-zinc-500/60">·</span>
                        <span className="font-mono tabular-nums text-zinc-400">
                          +{wtStatus.totalAdditions} / -{wtStatus.totalDeletions}
                        </span>
                      </>
                    )}
                  </div>
                  <div className="flex shrink-0 items-center gap-1">
                    <button
                      type="button"
                      onClick={() => openOrFocusKindTab("changes")}
                      className="inline-flex h-7 items-center gap-1 rounded-md px-2 text-micro text-zinc-400 transition hover:bg-zinc-800/60 hover:text-zinc-100"
                    >
                      <GitBranch className="h-3 w-3" />
                      {t("wf.deliveryViewDiff")}
                    </button>
                    <Tooltip content={t("wf.worktreeOpenDir")}>
                      <button
                        type="button"
                        onClick={() =>
                          run.worktreePath && void api.revealInFinder(run.worktreePath)
                        }
                        className="flex h-7 w-7 items-center justify-center rounded-md text-zinc-400 transition hover:bg-zinc-800/60 hover:text-zinc-100"
                      >
                        <FolderOpen className="h-3.5 w-3.5" />
                      </button>
                    </Tooltip>
                    <Tooltip content={t("wf.worktreeCleanupBtn")}>
                      <button
                        type="button"
                        disabled={wtCleaning}
                        onClick={() => void handleCleanupWorktree()}
                        className="flex h-7 w-7 items-center justify-center rounded-md text-zinc-400 transition hover:bg-rose-500/15 hover:text-rose-300 disabled:opacity-40"
                      >
                        {wtCleaning ? (
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        ) : (
                          <Trash2 className="h-3.5 w-3.5" />
                        )}
                      </button>
                    </Tooltip>
                    {(wtStatus.uncommittedFiles > 0 || wtStatus.aheadCommits > 0) && (
                      <button
                        type="button"
                        onClick={() => setDeliveryModalOpen(true)}
                        className="ml-1 inline-flex h-7 shrink-0 items-center gap-1.5 rounded-lg bg-cyan-600 px-3 text-xs font-medium text-white transition hover:bg-cyan-500"
                      >
                        <GitFork className="h-3 w-3" />
                        {t("wf.deliveryOpenBtn")}
                      </button>
                    )}
                  </div>
                </div>

                {wtStatus.mainDirty && (
                  <div className="rounded-lg bg-amber-500/10 px-2.5 py-1.5 text-micro text-amber-200">
                    {t("wf.worktreeMainDirty")}
                  </div>
                )}

                {wtStatus.uncommittedFiles === 0 && wtStatus.aheadCommits === 0 && (
                  <p className="text-micro text-zinc-400">
                    {t("wf.worktreeNoChanges")}
                  </p>
                )}
              </div>
            )}

          {/* Post-completion smart delivery & commit bar (non-worktree runs) */}
          {!run.worktreePath &&
            run.status === "completed" &&
            gitInfo?.isRepo &&
            gitInfo.files.length > 0 && (
              <div className="msg-card flex flex-wrap items-center justify-between gap-2 rounded-xl border border-emerald-500/30 px-3.5 py-2.5">
                <div className="flex flex-wrap items-center gap-1.5 text-micro">
                  <CheckCircle2 className="h-3.5 w-3.5 text-emerald-400" />
                  <span className="text-xs font-semibold text-zinc-100">
                    {t("wf.deliveryTitle")}
                  </span>
                  <span className="text-zinc-500/60">·</span>
                  <span className="text-emerald-300">
                    {t("wf.deliveryFilesChanged", {
                      count: gitInfo.files.length,
                    })}
                  </span>
                  <span className="text-zinc-500/60">·</span>
                  <span className="font-mono tabular-nums text-zinc-400">
                    +{gitInfo.totalAdditions} / -{gitInfo.totalDeletions}
                  </span>
                </div>
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => openOrFocusKindTab("changes")}
                    className="inline-flex h-7 items-center gap-1 rounded-md px-2 text-xs text-zinc-400 transition hover:bg-zinc-800/60 hover:text-zinc-100"
                  >
                    <GitBranch className="h-3.5 w-3.5" />
                    {t("wf.deliveryViewDiff")}
                  </button>
                  <button
                    type="button"
                    onClick={() => setDeliveryModalOpen(true)}
                    className="inline-flex h-7 shrink-0 items-center gap-1.5 rounded-lg bg-emerald-600 px-3 text-xs font-medium text-white transition hover:bg-emerald-500"
                  >
                    <GitCommitHorizontal className="h-3.5 w-3.5" />
                    {t("wf.deliveryOpenBtn")}
                  </button>
                </div>
              </div>
            )}

          {/* Inline rollback card for completed runs */}
          {run.status === "completed" &&
            !isWorktreeCleaned &&
            showCompletedRollback &&
            allRollbackTargets.length > 0 && (
              <div className="composer-card space-y-3 rounded-xl border border-amber-500/35 p-4">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2 text-xs font-semibold text-amber-200">
                    <CornerUpLeft className="h-3.5 w-3.5 text-amber-400" />
                    <span>{t("wf.rollbackPanelTitle")}</span>
                  </div>
                  <button
                    type="button"
                    onClick={() => setShowCompletedRollback(false)}
                    className="rounded-md p-1 text-zinc-400 transition hover:bg-zinc-800 hover:text-zinc-100"
                    aria-label="Close"
                  >
                    <XCircle className="h-3.5 w-3.5" />
                  </button>
                </div>
                <textarea
                  rows={2}
                  value={humanNote}
                  onChange={(e) => {
                    const nextVal = e.target.value;
                    setHumanNote(nextVal);
                    if (!rollbackSessionManualRef.current) {
                      setKeepRollbackSession(nextVal.trim().length > 0);
                    }
                  }}
                  placeholder={t("wf.humanNotePlaceholderInterrupt")}
                  className="search-field w-full resize-none rounded-lg px-3 py-2 text-xs outline-none focus:border-amber-400/70"
                />
                <div className="flex flex-wrap items-center gap-3">
                  <SelectField
                    compact
                    value={completedRollbackTargetId}
                    onChange={(e) =>
                      setCompletedRollbackTargetId(e.target.value)
                    }
                  >
                    {allRollbackTargets.map((st, idx) => (
                      <option key={st.id} value={st.id}>
                        {idx + 1}. {st.name}
                      </option>
                    ))}
                  </SelectField>
                  <button
                    type="button"
                    disabled={!completedRollbackTargetId}
                    onClick={() => {
                      onHumanAction(run.id, {
                        action: "reject",
                        targetStageId: completedRollbackTargetId,
                        note: humanNote.trim(),
                        resetSession: !keepRollbackSession,
                      });
                      setHumanNote("");
                      setKeepRollbackSession(false);
                      rollbackSessionManualRef.current = false;
                      setShowCompletedRollback(false);
                    }}
                    className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-amber-600 px-3 text-xs font-medium text-white transition hover:bg-amber-500 disabled:opacity-40"
                  >
                    <CornerUpLeft className="h-3.5 w-3.5" />
                    {t("wf.rollbackConfirmBtn")}
                  </button>
                  <label className="inline-flex cursor-pointer select-none items-center gap-1.5 text-micro text-zinc-400 hover:text-zinc-200">
                    <input
                      type="checkbox"
                      checked={keepRollbackSession}
                      onChange={(e) => {
                        rollbackSessionManualRef.current = true;
                        setKeepRollbackSession(e.target.checked);
                      }}
                      className="h-3.5 w-3.5 rounded border-zinc-700 bg-zinc-900 accent-amber-500"
                    />
                    {t("wf.keepTargetSession")}
                  </label>
                </div>
              </div>
            )}

          {/* Cancelled / Failed recovery banner */}
          {(run.status === "cancelled" || run.status === "failed") && (
            <div className="msg-card flex flex-wrap items-center justify-between gap-3 rounded-xl border border-zinc-700/80 px-4 py-3">
              <div className="flex min-w-0 items-center gap-2 text-xs text-zinc-300">
                {run.status === "failed" ? (
                  <AlertCircle className="h-4 w-4 shrink-0 text-rose-400" />
                ) : (
                  <XCircle className="h-4 w-4 shrink-0 text-zinc-400" />
                )}
                <span>
                  {isWorktreeCleaned
                    ? t("wf.worktreeCleanedResumeHint")
                    : run.status === "failed"
                      ? t("wf.failedBanner")
                      : t("wf.cancelledBanner")}
                </span>
              </div>
              <div className="flex shrink-0 flex-wrap items-center gap-2">
                {!isWorktreeCleaned && (
                  <button
                    type="button"
                    onClick={() => onHumanAction(run.id, { action: "retry", note: null })}
                    className="inline-flex h-7 items-center gap-1 rounded-lg bg-indigo-500 px-3 text-xs font-medium text-white transition hover:bg-indigo-400"
                  >
                    <Play className="h-3 w-3 fill-current" />
                    {t("wf.resumeRunBtn")}
                  </button>
                )}
                {!isWorktreeCleaned && allRollbackTargets.length > 0 && (
                  <div className="flex h-7 items-center gap-1 rounded-lg border border-rose-500/35 bg-zinc-950/40 p-0.5">
                    <button
                      type="button"
                      disabled={!completedRollbackTargetId}
                      onClick={() =>
                        onHumanAction(run.id, {
                          action: "reject",
                          targetStageId: completedRollbackTargetId,
                          note: "",
                        })
                      }
                      className="inline-flex h-full items-center gap-1 rounded-md bg-rose-600/90 px-2 text-xs font-medium text-white transition hover:bg-rose-500 disabled:opacity-40"
                    >
                      <CornerUpLeft className="h-3 w-3" />
                      {t("wf.actionRollbackTo")}
                    </button>
                    <SelectField
                      compact
                      value={completedRollbackTargetId}
                      onChange={(e) =>
                        setCompletedRollbackTargetId(e.target.value)
                      }
                    >
                      {allRollbackTargets.map((st, idx) => (
                        <option key={st.id} value={st.id}>
                          {idx + 1}. {st.name}
                        </option>
                      ))}
                    </SelectField>
                  </div>
                )}
                {onRerun && (
                  <button
                    type="button"
                    onClick={() => onRerun(run)}
                    className="inline-flex h-7 items-center gap-1 rounded-lg border border-zinc-700 bg-zinc-800/80 px-2.5 text-xs text-zinc-200 transition hover:bg-zinc-800"
                  >
                    <RotateCcw className="h-3 w-3" />
                    {t("wf.rerunBtn")}
                  </button>
                )}
              </div>
            </div>
          )}

          {/* Human intervention bar */}
          {run.status === "waiting_human" && (
            <div
              ref={humanCardRef}
              {...humanAttach.dragHandlers}
              className={`composer-card relative space-y-2.5 rounded-xl border p-3.5 transition ${
                humanAttach.isDraggingOver
                  ? "border-indigo-400 ring-2 ring-indigo-500/40"
                  : "border-amber-500/40"
              }`}
            >
              {humanAttach.isDraggingOver && (
                <div className="pointer-events-none absolute inset-0 z-20 flex items-center justify-center rounded-xl bg-indigo-500/12 text-xs font-medium text-indigo-200 backdrop-blur-[1px]">
                  {t("attachment.dropHint")}
                </div>
              )}
              <div className="flex items-start gap-2">
                <PauseCircle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-400" />
                <div className="min-w-0 flex-1">
                  <p className="text-xs leading-relaxed text-zinc-300">
                    <span className="font-semibold text-amber-300">
                      {t("wf.status.waiting_human")}
                    </span>
                    <span className="mx-1.5 text-zinc-500/60">·</span>
                    <span>{pauseReasonText(t, run.pauseReason)}</span>
                  </p>
                  {run.error && (
                    <pre className="md-code-block mt-2 max-h-28 overflow-auto rounded-lg border px-2.5 py-2 font-mono text-[11px] text-rose-300">
                      {run.error}
                    </pre>
                  )}
                </div>
              </div>

              {isWorktreeCleaned && (
                <div className="flex items-center gap-2 rounded-lg bg-rose-500/10 px-3 py-2 text-xs text-rose-200">
                  <AlertCircle className="h-3.5 w-3.5 shrink-0 text-rose-400" />
                  <span>{t("wf.worktreeCleanedResumeHint")}</span>
                </div>
              )}

              {!isWorktreeCleaned &&
                interruptedStageMayHaveEdits &&
                uncommittedCount > 0 && (
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-amber-500/10 px-3 py-2 text-xs text-amber-200">
                  <div className="flex min-w-0 items-center gap-2">
                    <AlertCircle className="h-3.5 w-3.5 shrink-0 text-amber-400" />
                    <span>
                      {t("wf.dirtyWorkspaceWarn", { count: uncommittedCount })}
                    </span>
                  </div>
                  <button
                    type="button"
                    onClick={() => openOrFocusKindTab("changes")}
                    className="inline-flex h-6 shrink-0 items-center gap-1 rounded-md bg-amber-500/15 px-2 text-micro font-medium text-amber-100 transition hover:bg-amber-500/25"
                  >
                    <GitBranch className="h-3 w-3" />
                    {t("wf.openGitDrawer")}
                  </button>
                </div>
              )}

              {isTrustPause && currentStage && currentStage.kind === "agent" && (
                <div className="space-y-2 rounded-lg border border-amber-500/35 bg-amber-950/20 px-3 py-2.5 text-xs">
                  <div className="flex items-start gap-2">
                    <Shield className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-400" />
                    <div className="min-w-0 flex-1 space-y-0.5">
                      <div className="font-semibold text-amber-200">
                        {t("perm.trustBannerTitle")}
                      </div>
                      <p className="text-caption leading-relaxed text-amber-200/80">
                        {t("perm.trustBannerDesc", {
                          cli: COMPACT_SOURCE_LABEL[currentStage.source],
                          path: run.originWorkspacePath || run.workspacePath,
                        })}
                      </p>
                    </div>
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5 pl-5">
                    <button
                      type="button"
                      disabled={isWorktreeCleaned || trustingStage}
                      onClick={() => {
                        const src = currentStage.source;
                        setTrustingStage(true);
                        void (async () => {
                          try {
                            await api.trustWorkspace(src, run.workspacePath);
                            if (
                              run.originWorkspacePath &&
                              run.originWorkspacePath !== run.workspacePath
                            ) {
                              await api.trustWorkspace(
                                src,
                                run.originWorkspacePath
                              );
                            }
                            onNotify(
                              t("trust.trustedToast", {
                                cli: COMPACT_SOURCE_LABEL[src],
                              })
                            );
                            const composed = humanNote.trim()
                              ? buildPromptWithAttachments(
                                  humanNote.trim(),
                                  humanAttach.attachments
                                )
                              : null;
                            onHumanAction(run.id, {
                              action: "retry",
                              note: composed,
                            });
                            setHumanNote("");
                            humanAttach.clearAttachments(false);
                            setKeepRollbackSession(false);
                            rollbackSessionManualRef.current = false;
                          } catch (err) {
                            onNotify(
                              t("trust.trustFailToast", { err: String(err) })
                            );
                          } finally {
                            setTrustingStage(false);
                          }
                        })();
                      }}
                      className="inline-flex h-7 items-center gap-1.5 rounded-md bg-indigo-500 px-2.5 text-caption font-medium text-white transition hover:bg-indigo-400 disabled:opacity-50"
                    >
                      {trustingStage ? (
                        <Loader2 className="h-3 w-3 animate-spin" />
                      ) : (
                        <ShieldCheck className="h-3 w-3" />
                      )}
                      {t("perm.trustAndRetry")}
                    </button>
                    {currentStage.executionMode !== "auto" && (
                      <button
                        type="button"
                        disabled={isWorktreeCleaned || trustingStage}
                        onClick={() => {
                          const composed = humanNote.trim()
                            ? buildPromptWithAttachments(
                                humanNote.trim(),
                                humanAttach.attachments
                              )
                            : null;
                          onHumanAction(run.id, {
                            action: "retry",
                            note: composed,
                            executionModeOverride: "auto",
                          });
                          setHumanNote("");
                          humanAttach.clearAttachments(false);
                          setKeepRollbackSession(false);
                          rollbackSessionManualRef.current = false;
                        }}
                        className="inline-flex h-7 items-center gap-1 rounded-md border border-zinc-700 bg-zinc-800/80 px-2.5 text-caption font-medium text-zinc-200 transition hover:bg-zinc-700 disabled:opacity-50"
                      >
                        {t("perm.retryAuto")}
                      </button>
                    )}
                  </div>
                </div>
              )}

              {isApprovalPause && currentStage && currentStage.kind === "agent" && (
                <div className="space-y-2 rounded-lg border border-amber-500/35 bg-amber-950/20 px-3 py-2.5 text-xs">
                  <div className="flex items-start gap-2">
                    <Shield className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-400" />
                    <div className="min-w-0 flex-1 space-y-0.5">
                      <div className="font-semibold text-amber-200">
                        {t("perm.approvalBannerTitle")}
                      </div>
                      <p className="text-caption leading-relaxed text-amber-200/80">
                        {t("perm.approvalBannerDesc")}
                      </p>
                    </div>
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5 pl-5">
                    {(currentStage.executionMode === "default" ||
                      currentStage.executionMode === "plan") && (
                      <button
                        type="button"
                        disabled={isWorktreeCleaned}
                        onClick={() => {
                          const composed = humanNote.trim()
                            ? buildPromptWithAttachments(
                                humanNote.trim(),
                                humanAttach.attachments
                              )
                            : null;
                          onHumanAction(run.id, {
                            action: "retry",
                            note: composed,
                            executionModeOverride: "acceptEdits",
                          });
                          setHumanNote("");
                          humanAttach.clearAttachments(false);
                          setKeepRollbackSession(false);
                          rollbackSessionManualRef.current = false;
                        }}
                        className="inline-flex h-7 items-center gap-1.5 rounded-md bg-amber-600 px-2.5 text-caption font-medium text-white transition hover:bg-amber-500 disabled:opacity-50"
                      >
                        <ShieldCheck className="h-3 w-3" />
                        {t("perm.retryAcceptEdits")}
                      </button>
                    )}
                    {currentStage.executionMode !== "auto" && (
                      <button
                        type="button"
                        disabled={isWorktreeCleaned}
                        onClick={() => {
                          const composed = humanNote.trim()
                            ? buildPromptWithAttachments(
                                humanNote.trim(),
                                humanAttach.attachments
                              )
                            : null;
                          onHumanAction(run.id, {
                            action: "retry",
                            note: composed,
                            executionModeOverride: "auto",
                          });
                          setHumanNote("");
                          humanAttach.clearAttachments(false);
                          setKeepRollbackSession(false);
                          rollbackSessionManualRef.current = false;
                        }}
                        className="inline-flex h-7 items-center gap-1.5 rounded-md bg-indigo-500 px-2.5 text-caption font-medium text-white transition hover:bg-indigo-400 disabled:opacity-50"
                      >
                        <ShieldCheck className="h-3 w-3" />
                        {t("perm.retryAuto")}
                      </button>
                    )}
                  </div>
                </div>
              )}

              <ComposerAttachmentList
                attachments={humanAttach.attachments}
                onRemove={humanAttach.removeAttachment}
                onOpenFile={handleOpenFileInWorkflowDrawer}
              />

              <textarea
                rows={2}
                value={humanNote}
                onPaste={humanAttach.handlePaste}
                onChange={(e) => {
                  const nextVal = e.target.value;
                  setHumanNote(nextVal);
                  if (!rollbackSessionManualRef.current) {
                    setKeepRollbackSession(nextVal.trim().length > 0);
                  }
                }}
                placeholder={
                  isStageIncompletePause
                    ? t("wf.humanNotePlaceholderInterrupt")
                    : t("wf.humanNotePlaceholder")
                }
                className="search-field w-full resize-none rounded-lg px-3 py-2 text-xs outline-none focus:border-amber-400/70"
              />

              <div className="flex flex-wrap items-center gap-1.5">
                {!isStageIncompletePause ? (
                  <button
                    type="button"
                    disabled={isWorktreeCleaned}
                    onClick={() => {
                      const composed = humanNote.trim()
                        ? buildPromptWithAttachments(
                            humanNote.trim(),
                            humanAttach.attachments
                          )
                        : null;
                      onHumanAction(run.id, {
                        action: "approve",
                        note: composed,
                      });
                      setHumanNote("");
                      humanAttach.clearAttachments(false);
                      setKeepRollbackSession(false);
                      rollbackSessionManualRef.current = false;
                    }}
                    className={`inline-flex h-8 items-center gap-1.5 rounded-lg bg-emerald-600 px-3 text-xs font-medium text-white transition hover:bg-emerald-500 disabled:opacity-40 ${
                      recommendApprove ? "ring-2 ring-emerald-400/60" : ""
                    }`}
                  >
                    <CheckCircle2 className="h-3.5 w-3.5" />
                    {t("wf.actionApprove")}
                    {recommendApprove && (
                      <span className="rounded bg-white/20 px-1 text-micro">
                        {t("wf.recommendedBadge")}
                      </span>
                    )}
                  </button>
                ) : (
                  <button
                    type="button"
                    disabled={isWorktreeCleaned}
                    onClick={() => {
                      const composed = humanNote.trim()
                        ? buildPromptWithAttachments(
                            humanNote.trim(),
                            humanAttach.attachments
                          )
                        : null;
                      onHumanAction(run.id, {
                        action: "retry",
                        note: composed,
                      });
                      setHumanNote("");
                      humanAttach.clearAttachments(false);
                      setKeepRollbackSession(false);
                      rollbackSessionManualRef.current = false;
                    }}
                    className={`inline-flex h-8 items-center gap-1.5 rounded-lg bg-indigo-500 px-3 text-xs font-medium text-white transition hover:bg-indigo-400 disabled:opacity-40 ${
                      recommendRetry ? "ring-2 ring-indigo-400/60" : ""
                    }`}
                  >
                    <RotateCcw className="h-3.5 w-3.5" />
                    {t("wf.actionRetry")}
                    {recommendRetry && (
                      <span className="rounded bg-white/20 px-1 text-micro">
                        {t("wf.recommendedBadge")}
                      </span>
                    )}
                  </button>
                )}

                {waitingRollbackTargets.length > 0 && (
                  <div
                    className={`flex h-8 items-center gap-1 rounded-lg bg-rose-500/10 p-0.5 ${
                      recommendReject ? "ring-2 ring-rose-400/60" : ""
                    }`}
                  >
                    <button
                      type="button"
                      disabled={isWorktreeCleaned || !rejectTargetId}
                      onClick={() => {
                        const composed = humanNote.trim()
                          ? buildPromptWithAttachments(
                              humanNote.trim(),
                              humanAttach.attachments
                            )
                          : "";
                        onHumanAction(run.id, {
                          action: "reject",
                          targetStageId: rejectTargetId,
                          note: composed,
                          resetSession: !keepRollbackSession,
                        });
                        setHumanNote("");
                        humanAttach.clearAttachments(false);
                        setKeepRollbackSession(false);
                        rollbackSessionManualRef.current = false;
                      }}
                      className="inline-flex h-full items-center gap-1 rounded-md bg-rose-600 px-2.5 text-xs font-medium text-white transition hover:bg-rose-500 disabled:opacity-40"
                    >
                      <CornerUpLeft className="h-3.5 w-3.5" />
                      {isStageIncompletePause
                        ? t("wf.actionRollbackTo")
                        : t("wf.actionReject")}
                      {recommendReject && (
                        <span className="rounded bg-white/20 px-1 text-micro">
                          {t("wf.recommendedBadge")}
                        </span>
                      )}
                    </button>
                    <SelectField
                      compact
                      disabled={isWorktreeCleaned}
                      value={rejectTargetId}
                      onChange={(e) => setRejectTargetId(e.target.value)}
                    >
                      {waitingRollbackTargets.map((st) => (
                        <option key={st.id} value={st.id}>
                          {run.stages.indexOf(st) + 1}. {st.name}
                        </option>
                      ))}
                    </SelectField>
                  </div>
                )}

                <Tooltip content={t("attachment.uploadTooltip")} side="top">
                  <button
                    type="button"
                    disabled={isWorktreeCleaned || humanAttach.uploading}
                    onClick={() => void humanAttach.pickFiles()}
                    className="flex h-8 w-8 items-center justify-center rounded-lg text-zinc-400 transition hover:bg-zinc-800/60 hover:text-zinc-100 disabled:opacity-40"
                  >
                    {humanAttach.uploading ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <Paperclip className="h-3.5 w-3.5" />
                    )}
                  </button>
                </Tooltip>

                {!isStageIncompletePause && (
                  <button
                    type="button"
                    disabled={isWorktreeCleaned}
                    onClick={() => {
                      const composed = humanNote.trim()
                        ? buildPromptWithAttachments(
                            humanNote.trim(),
                            humanAttach.attachments
                          )
                        : null;
                      onHumanAction(run.id, {
                        action: "retry",
                        note: composed,
                      });
                      setHumanNote("");
                      humanAttach.clearAttachments(false);
                      setKeepRollbackSession(false);
                      rollbackSessionManualRef.current = false;
                    }}
                    className={`inline-flex h-8 items-center gap-1 rounded-lg px-2.5 text-xs text-zinc-300 transition hover:bg-zinc-800/60 hover:text-zinc-100 disabled:opacity-40 ${
                      recommendRetry ? "ring-2 ring-indigo-400/60" : ""
                    }`}
                  >
                    <RotateCcw className="h-3.5 w-3.5" />
                    {t("wf.actionRetry")}
                    {recommendRetry && (
                      <span className="rounded bg-indigo-500/30 px-1 text-micro text-indigo-200">
                        {t("wf.recommendedBadge")}
                      </span>
                    )}
                  </button>
                )}

                <button
                  type="button"
                  disabled={isWorktreeCleaned}
                  onClick={() => {
                    onHumanAction(run.id, {
                      action: "skip",
                      note: humanNote.trim() || null,
                    });
                    setHumanNote("");
                    setKeepRollbackSession(false);
                    rollbackSessionManualRef.current = false;
                  }}
                  className="inline-flex h-8 items-center gap-1 rounded-lg px-2.5 text-xs text-zinc-400 transition hover:bg-zinc-800/60 hover:text-zinc-100 disabled:opacity-40"
                >
                  <SkipForward className="h-3.5 w-3.5" />
                  {t("wf.actionSkip")}
                </button>

                <button
                  type="button"
                  onClick={() => {
                    onHumanAction(run.id, {
                      action: "abort",
                      note: humanNote.trim() || null,
                    });
                    setHumanNote("");
                    setKeepRollbackSession(false);
                    rollbackSessionManualRef.current = false;
                  }}
                  className="ml-auto inline-flex h-8 items-center gap-1 rounded-lg px-2.5 text-xs font-medium text-rose-400 transition hover:bg-rose-500/15"
                >
                  <XCircle className="h-3.5 w-3.5" />
                  {t("wf.actionAbortRun")}
                </button>
              </div>

              {!isWorktreeCleaned && waitingRollbackTargets.length > 0 && (
                <label className="inline-flex cursor-pointer select-none items-center gap-1.5 text-micro text-zinc-500 hover:text-zinc-300">
                  <input
                    type="checkbox"
                    checked={keepRollbackSession}
                    onChange={(e) => {
                      rollbackSessionManualRef.current = true;
                      setKeepRollbackSession(e.target.checked);
                    }}
                    className="h-3.5 w-3.5 rounded border-zinc-700 bg-zinc-900 accent-amber-500"
                  />
                  {t("wf.keepTargetSession")}
                </label>
              )}
            </div>
          )}

          {/* Stage output (unified single card) */}
          {!activeStageRun ? (
            <div className="rounded-xl border border-dashed border-zinc-800 px-4 py-10 text-center text-xs text-zinc-500">
              {t("wf.noStageOutput")}
            </div>
          ) : activeStageRun.status === "running" && displayStreamTurn ? (
            <div className="space-y-2.5">
              {stageRunsForSelected.length > 1 && (
                <div className="segmented-track inline-flex items-center gap-0.5 rounded-lg p-0.5">
                  {stageRunsForSelected.map((sr) => (
                    <button
                      key={sr.id}
                      type="button"
                      onClick={() => setSelectedAttemptId(sr.id)}
                      className={`rounded-md px-2 py-0.5 text-micro font-medium transition ${
                        activeStageRun?.id === sr.id
                          ? "segmented-pill-active"
                          : "text-zinc-500 hover:text-zinc-300"
                      }`}
                    >
                      {t("wf.attempt", { n: sr.attempt })}
                      {sr.verdict ? ` · ${sr.verdict.decision}` : ""}
                    </button>
                  ))}
                </div>
              )}
              <StreamingTurnCard
                turn={displayStreamTurn}
                layout="panel"
                onOpenFile={handleOpenFileInWorkflowDrawer}
              />
            </div>
          ) : (
            <div className="msg-card overflow-hidden rounded-xl border">
              {/* Integrated header: title, attempt switcher, timestamp, prompt & session actions */}
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-zinc-800/60 px-4 py-2 text-xs">
                <div className="flex min-w-0 flex-wrap items-center gap-2">
                  <span className="truncate font-medium text-zinc-100">
                    {activeStageRun.stageName}
                  </span>
                  {stageRunsForSelected.length > 1 ? (
                    <div className="segmented-track inline-flex items-center gap-0.5 rounded-lg p-0.5">
                      {stageRunsForSelected.map((sr) => (
                        <button
                          key={sr.id}
                          type="button"
                          onClick={() => setSelectedAttemptId(sr.id)}
                          className={`rounded-md px-2 py-0.5 text-micro font-medium transition ${
                            activeStageRun.id === sr.id
                              ? "segmented-pill-active"
                              : "text-zinc-500 hover:text-zinc-300"
                          }`}
                        >
                          {t("wf.attempt", { n: sr.attempt })}
                          {sr.verdict ? ` · ${sr.verdict.decision}` : ""}
                        </button>
                      ))}
                    </div>
                  ) : (
                    <span className="text-micro text-zinc-500">
                      {t("wf.attempt", { n: activeStageRun.attempt })}
                    </span>
                  )}
                  <span className="text-micro tabular-nums text-zinc-500">
                    {formatTimestamp(activeStageRun.startedAt, locale)}
                  </span>
                  {activeStageRun.commandExitCode !== null && (
                    <span
                      className={`rounded px-1.5 py-0.5 font-mono text-micro tabular-nums ${
                        activeStageRun.commandExitCode === 0
                          ? "bg-emerald-500/15 text-emerald-300"
                          : "bg-rose-500/15 text-rose-300"
                      }`}
                    >
                      {t("wf.commandExit", {
                        code: activeStageRun.commandExitCode,
                      })}
                    </span>
                  )}
                </div>

                <div className="flex shrink-0 items-center gap-1">
                  {cleanedRenderedPrompt && (
                    <Tooltip
                      content={
                        activeStageRun.kind === "command"
                          ? t("wf.commandLabel")
                          : t("wf.viewPrompt")
                      }
                    >
                      <button
                        type="button"
                        onClick={() => setShowPrompt((v) => !v)}
                        className={`inline-flex h-6 items-center gap-1 rounded-md px-2 text-micro transition ${
                          showPrompt
                            ? "bg-zinc-800/60 text-zinc-100"
                            : "text-zinc-400 hover:bg-zinc-800/60 hover:text-zinc-100"
                        }`}
                      >
                        {showPrompt ? (
                          <ChevronDown className="h-3 w-3" />
                        ) : (
                          <ChevronRight className="h-3 w-3" />
                        )}
                        {activeStageRun.kind === "command"
                          ? t("wf.commandLabel")
                          : t("wf.promptShort")}
                      </button>
                    </Tooltip>
                  )}
                  {activeStageRun.sessionId && (
                    <button
                      type="button"
                      onClick={() => onOpenSession(activeStageRun.sessionId!)}
                      className="inline-flex h-6 items-center gap-1 rounded-md px-2 text-micro text-zinc-400 transition hover:bg-zinc-800/60 hover:text-zinc-100"
                    >
                      <ExternalLink className="h-3 w-3" />
                      {t("wf.openSession")}
                    </button>
                  )}
                </div>
              </div>

              {/* Optional expanded prompt strip */}
              {showPrompt && cleanedRenderedPrompt && (
                <pre className="max-h-72 overflow-auto border-b border-zinc-800/60 px-4 py-3 font-mono text-[11px] leading-relaxed whitespace-pre-wrap text-zinc-400">
                  {cleanedRenderedPrompt}
                </pre>
              )}

              {/* Integrated verdict strip */}
              {activeStageRun.verdict && (
                <div
                  className={`border-b border-zinc-800/60 px-4 py-2.5 ${
                    activeStageRun.verdict.decision === "PASS"
                      ? "bg-emerald-500/10"
                      : "bg-rose-500/10"
                  }`}
                >
                  <div className="flex flex-wrap items-center gap-2 text-xs font-semibold">
                    {activeStageRun.verdict.decision === "PASS" ? (
                      <>
                        <CheckCircle2 className="h-3.5 w-3.5 text-emerald-400" />
                        <span className="text-emerald-300">
                          {t("wf.verdictPass")}
                        </span>
                      </>
                    ) : (
                      <>
                        <AlertCircle className="h-3.5 w-3.5 text-rose-400" />
                        <span className="text-rose-300">
                          {t("wf.verdictReject")}
                        </span>
                      </>
                    )}
                    {activeStageRun.verdict.confidence === "inferred" && (
                      <span className="rounded bg-amber-500/15 px-1.5 py-0.5 text-micro font-medium text-amber-300">
                        {t("wf.verdictInferredBadge")}
                      </span>
                    )}
                  </div>
                  {activeStageRun.verdict.summary && (
                    <p className="mt-1 text-xs text-zinc-200">
                      {activeStageRun.verdict.summary}
                    </p>
                  )}
                  {activeStageRun.verdict.issues.length > 0 && (
                    <div className="mt-1.5 space-y-1">
                      <div className="text-micro font-medium text-rose-300">
                        {t("wf.verdictIssues")}
                      </div>
                      <ul className="list-disc space-y-0.5 pl-4 text-xs text-zinc-200">
                        {activeStageRun.verdict.issues.map((issue, idx) => (
                          <li key={idx}>{issue}</li>
                        ))}
                      </ul>
                    </div>
                  )}
                </div>
              )}

              {/* Human note strip */}
              {activeStageRun.humanNote && (
                <div className="border-b border-zinc-800/60 bg-amber-500/10 px-4 py-2 text-xs">
                  <span className="font-medium text-amber-300">
                    {t("wf.humanNote")}：
                  </span>
                  <span className="text-zinc-200">
                    {activeStageRun.humanNote}
                  </span>
                </div>
              )}

              {/* Error strip */}
              {activeStageRun.error && (
                <pre className="overflow-auto border-b border-zinc-800/60 bg-rose-500/10 px-4 py-2.5 font-mono text-xs text-rose-300">
                  {activeStageRun.error}
                </pre>
              )}

              {/* Output body */}
              {cleanedOutput ? (
                activeStageRun.kind === "command" ? (
                  <pre className="md-code-block max-h-[480px] overflow-auto px-4 py-3 font-mono text-xs leading-relaxed text-zinc-200">
                    {cleanedOutput}
                  </pre>
                ) : (
                  <div className="px-5 py-4">
                    <MarkdownRenderer
                      content={cleanedOutput}
                      workspacePath={effectiveWorkspace ?? run.workspacePath}
                      onOpenFile={handleOpenFileInWorkflowDrawer}
                    />
                  </div>
                )
              ) : (
                <div className="px-4 py-8 text-center text-xs text-zinc-500">
                  {t("wf.noStageOutput")}
                </div>
              )}
            </div>
          )}
          </div>
        </div>
        {(() => {
          if (!onSubmitInteraction || !detail) return null;
          let targetTurn: ActiveChatTurn | null = null;
          let targetStageName: string | null = null;
          if (
            displayStreamTurn &&
            displayStreamTurn.status === "running" &&
            displayStreamTurn.pendingInteraction
          ) {
            targetTurn = displayStreamTurn;
            targetStageName = activeStageRun?.stageName ?? null;
          } else {
            for (const sr of detail.stageRuns) {
              if (sr.status !== "running") continue;
              const st = streamByStageRunId[sr.id];
              if (st && st.status === "running" && st.pendingInteraction) {
                targetTurn = st;
                targetStageName = sr.stageName;
                break;
              }
            }
          }
          if (!targetTurn || !targetTurn.pendingInteraction) return null;
          const pending = targetTurn.pendingInteraction;
          return (
            <div className="pointer-events-none absolute inset-x-0 bottom-3 z-30 px-6">
              <div className="pointer-events-auto mx-auto max-w-5xl">
                <ChatInteractionPopover
                  interaction={pending}
                  source={targetTurn.source}
                  contextLabel={targetStageName}
                  collapsed={Boolean(collapsedInteractionIds?.[pending.requestId])}
                  submitting={Boolean(submittingInteractionIds?.[pending.requestId])}
                  error={interactionErrorsById?.[pending.requestId] ?? null}
                  onToggleCollapsed={() =>
                    onToggleInteractionCollapsed?.(pending.requestId)
                  }
                  onSubmit={onSubmitInteraction}
                />
              </div>
            </div>
          );
        })()}
      </main>
      ) : null}

      {/* Unified WorkspaceTabDrawer (Files, Changes, Persistent Terminal) matching Session Mode */}
      {(effectiveDrawerMode !== "closed" || wfTerminalEverMounted) && (
        <Suspense fallback={null}>
          <WorkspaceTabDrawer
            mode={effectiveDrawerMode}
            maximized={drawerMaximized}
            tabs={currentDrawerTabs}
            activeTabId={currentActiveDrawerTabId}
            workspacePath={effectiveWorkspace}
            inferredProjectRoot={effectiveWorkspace}
            gitInfo={gitInfo}
            loadingGit={loadingGit}
            touchedFiles={drawerTouchedFiles}
            turns={drawerTurns}
            terminalStats={activeTerminalStats}
            maxWidth={drawerMaxWidth}
            drawerWidth={drawerWidth}
            drawerPreviewWidth={drawerPreviewWidth}
            previewFontSize={previewFontSize}
            terminalHost={
              wfTerminalEverMounted ? (
                <Suspense fallback={null}>
                  <TerminalPanel
                    embedded
                    sessionKey={wfTerminalSessionKey}
                    open={
                      effectiveDrawerMode === "tabs" &&
                      currentActiveDrawerTab?.kind === "terminal"
                    }
                    activeTerminalId={
                      currentActiveDrawerTab?.terminalId ?? null
                    }
                    workspacePath={effectiveWorkspace}
                    effectiveTheme={effectiveTheme}
                    deletedSessionId={deletedRunId ? `wf:${deletedRunId}` : null}
                    migratedSession={null}
                    closeTerminalRequest={closeTerminalRequest}
                    renameTerminalRequest={renameTerminalRequest}
                    onStatsChange={setTerminalStatsByRun}
                    onNotify={onNotify}
                  />
                </Suspense>
              ) : null
            }
            onToggleSummary={handleToggleSummary}
            onToggleTabs={handleToggleTabs}
            onToggleMaximize={() => setDrawerMaximized((v) => !v)}
            onSelectTab={(tabId) => {
              const key = wfTerminalSessionKeyRef.current;
              setDrawerStateByRunId((prev) => {
                const cur = prev[key];
                if (!cur) return prev;
                return {
                  ...prev,
                  [key]: { tabs: cur.tabs, activeTabId: tabId },
                };
              });
            }}
            onCloseTab={handleCloseDrawerTab}
            onCreateTab={handleCreateDrawerTab}
            onSwitchTabKind={handleSwitchDrawerTabKind}
            onOpenChangesTab={() => openOrFocusKindTab("changes")}
            onOpenNewFileTab={handleOpenFileInWorkflowDrawer}
            onUpdateFileTab={handleUpdateFileTab}
            onRenameTerminalTab={(terminalId, title) =>
              setRenameTerminalRequest({
                id: terminalId,
                title,
                seq: Date.now(),
              })
            }
            onRefreshGit={() =>
              effectiveWorkspace && void refreshGit(effectiveWorkspace)
            }
            onChangeDrawerWidth={onChangeDrawerWidth}
            onChangeDrawerPreviewWidth={onChangeDrawerPreviewWidth}
            onNotify={onNotify}
          />
        </Suspense>
      )}
      {run && deliveryModalOpen && (
        <WorkflowDeliveryModal
          run={run}
          wtStatus={wtStatus}
          gitInfo={gitInfo}
          onViewDiff={() => openOrFocusKindTab("changes")}
          onDelivered={(msg, cleanedUp) => {
            setDeliveryModalOpen(false);
            onNotify(msg);
            if (cleanedUp) {
              setWtStatus(null);
            } else if (run.worktreePath && !run.worktreeCleaned) {
              void refreshWorktreeStatus(run.id);
            }
            if (effectiveWorkspace) {
              void refreshGit(effectiveWorkspace);
            }
            onWorkspacesChanged?.();
          }}
          onClose={() => setDeliveryModalOpen(false)}
        />
      )}
    </div>
  );
}
