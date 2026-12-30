import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { useVirtualizer } from "@tanstack/react-virtual";
import {
  Archive,
  ArchiveRestore,
  ArrowDown,
  ArrowRightLeft,
  ArrowUp,
  Bot,
  Brain,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  FileDiff,
  GitBranch,
  List,
  ListFilter,
  PanelLeftOpen,
  PanelRight,
  Pencil,
  Pin,
  Plus,
  Terminal,
  Trash2,
  Workflow,
  Wrench,
} from "lucide-react";
import {
  formatTimestamp,
  formatTokens,
  SOURCE_META,
  totalTokens,
} from "../api";
import { useI18n } from "../i18n";
import { pathBasename } from "../utils/path";
import { isImeComposingKeyEvent } from "../utils/ime";
import { Tooltip } from "./Tooltip";
import type {
  ActiveChatTurn,
  ChatInteractionResponse,
  CliSource,
  ContentBlock,
  ExecutionMode,
  FileAttachment,
  GitStatusReport,
  PromptTemplate,
  ReasoningEffort,
  RightPanelMode,
  SessionDetail,
  SessionMessage,
  SessionSummary,
} from "../types";
import {
  buildPromptWithAttachments,
  parsePromptAttachments,
} from "../utils/attachments";
import { MessageAttachmentList } from "./AttachmentStrip";
import { ChatComposer } from "./ChatComposer";
import { ChatInteractionPopover } from "./ChatInteractionPopover";
import {
  MarkdownRenderer,
  type FilePreviewTarget,
} from "./MarkdownRenderer";
import { StreamingTurnCard } from "./StreamingTurnCard";
import { SummaryCard } from "./SummaryCard";
import {
  TokenUsagePopover,
  type TokenUsageSummaryData,
} from "./TokenUsagePopover";
import { TurnMinimap, type TurnNode } from "./TurnMinimap";
import type { ConversationTurn } from "../turnChanges";
import { dragRegionAttr, titlebarDragProps } from "../windowDrag";

type TurnProcessItem =
  | { kind: "thinking"; text: string }
  | { kind: "commentary"; text: string }
  | { kind: "tool_call"; block: Extract<ContentBlock, { type: "tool_call" }> }
  | { kind: "tool_result"; block: Extract<ContentBlock, { type: "tool_result" }> };

interface ConversationViewProps {
  detail: SessionDetail | null;
  activeTurn: ActiveChatTurn | null;
  composeTarget: { source: CliSource; workspacePath: string } | null;
  loading: boolean;
  sidebarCollapsed: boolean;
  sessionListCollapsed: boolean;
  onExpandSidebar: () => void;
  onExpandSessionList: () => void;
  renderSessionListPopover?: (closePopover: () => void) => ReactNode;
  selectedModel: string;
  executionMode: ExecutionMode;
  reasoningEffort: ReasoningEffort;
  promptTemplates: PromptTemplate[];
  rightPanelMode: RightPanelMode;
  summaryPopoverOpen: boolean;
  gitInfo: GitStatusReport | null;
  loadingGit: boolean;
  inferredProjectRoot: string | null;
  conversationTurns: ConversationTurn[];
  selectedTurnNumber: number | null;
  onSelectTurnNumber: (turnNumber: number | null) => void;
  onToggleSummary: () => void;
  onOpenSummaryPopover: () => void;
  onCloseSummaryPopover: () => void;
  onToggleTabs: () => void;
  onOpenChangesTab: () => void;
  onOpenFileInDrawer: (target: FilePreviewTarget) => void;
  onOpenTurnChanges: (turnNumber: number) => void;
  onRefreshGit: () => void;
  onChangeModel: (model: string) => void;
  onChangeMode: (mode: ExecutionMode) => void;
  onChangeEffort: (effort: ReasoningEffort) => void;
  onSendFollowUp: (prompt: string, attachments?: FileAttachment[]) => void;
  onRewriteMessage?: (
    rawMessageIndex: number,
    prompt: string,
    attachments?: FileAttachment[]
  ) => void;
  onStartComposedChat: (prompt: string, attachments?: FileAttachment[]) => void;
  onCancelTurn: (runId: string) => void;
  onRetryTurn: (turn: ActiveChatTurn) => void;
  onTrustAndRetryTurn?: (turn: ActiveChatTurn) => void;
  onRetryTurnWithMode?: (turn: ActiveChatTurn, mode: ExecutionMode) => void;
  submittingInteractionIds?: Record<string, boolean>;
  interactionErrorsById?: Record<string, string>;
  collapsedInteractionIds?: Record<string, boolean>;
  onToggleInteractionCollapsed?: (requestId: string) => void;
  onSubmitInteraction?: (response: ChatInteractionResponse) => void;
  onDismissTurn: (turnKey: string) => void;
  onTogglePin: (sessionId: string) => void;
  onToggleArchive: (sessionId: string) => void;
  onRequestDelete: (session: SessionSummary) => void;
  onOpenNewChat: () => void;
  onOpenHandoff: (sessionId: string) => void;
  onEscalateToWorkflow?: (sessionId: string) => void;
  onNotify: (msg: string) => void;
}

export function ConversationView({
  detail,
  activeTurn,
  composeTarget,
  loading,
  sidebarCollapsed,
  sessionListCollapsed,
  onExpandSidebar,
  onExpandSessionList,
  renderSessionListPopover,
  selectedModel,
  executionMode,
  reasoningEffort,
  promptTemplates,
  rightPanelMode,
  summaryPopoverOpen,
  gitInfo,
  loadingGit,
  inferredProjectRoot,
  conversationTurns,
  selectedTurnNumber,
  onSelectTurnNumber,
  onToggleSummary,
  onOpenSummaryPopover,
  onCloseSummaryPopover,
  onToggleTabs,
  onOpenChangesTab,
  onOpenFileInDrawer,
  onOpenTurnChanges,
  onRefreshGit,
  onChangeModel,
  onChangeMode,
  onChangeEffort,
  onSendFollowUp,
  onRewriteMessage,
  onStartComposedChat,
  onCancelTurn,
  onRetryTurn,
  onTrustAndRetryTurn,
  onRetryTurnWithMode,
  submittingInteractionIds,
  interactionErrorsById,
  collapsedInteractionIds,
  onToggleInteractionCollapsed,
  onSubmitInteraction,
  onDismissTurn,
  onTogglePin,
  onToggleArchive,
  onRequestDelete,
  onOpenNewChat,
  onOpenHandoff,
  onEscalateToWorkflow,
  onNotify,
}: ConversationViewProps) {
  const { t } = useI18n();
  const [showTools, setShowTools] = useState(false);
  const [editingMessageId, setEditingMessageId] = useState<string | null>(null);
  const [titleMenuOpen, setTitleMenuOpen] = useState(false);
  const titleMenuRef = useRef<HTMLDivElement>(null);
  const summaryBtnRef = useRef<HTMLButtonElement>(null);
  const summaryPortalRef = useRef<HTMLDivElement>(null);
  const summaryLeaveTimerRef = useRef<number | null>(null);
  const summarySubViewActiveRef = useRef(false);
  const [summaryPopoverPos, setSummaryPopoverPos] = useState<{
    left: number;
    top: number;
  } | null>(null);
  const sessionListBtnRef = useRef<HTMLButtonElement>(null);
  const sessionListPortalRef = useRef<HTMLDivElement>(null);
  const sessionListEnterTimerRef = useRef<number | null>(null);
  const sessionListLeaveTimerRef = useRef<number | null>(null);
  const [sessionListPopoverOpen, setSessionListPopoverOpen] = useState(false);
  const [sessionListPopoverPos, setSessionListPopoverPos] = useState<{
    left: number;
    top: number;
    width: number;
    maxHeight: number;
  } | null>(null);

  // Temporarily highlighted message
  const [jumpedIndex, setJumpedIndex] = useState<number | null>(null);
  const [activeMessageIndex, setActiveMessageIndex] = useState<number>(0);
  const jumpTimerRef = useRef<number | null>(null);
  const jumpLockUntilRef = useRef<number>(0);

  const scrollParentRef = useRef<HTMLDivElement>(null);
  const autoScrolledSessionRef = useRef<string | null>(null);

  // Reset local UI state when switching sessions
  useEffect(() => {
    setJumpedIndex(null);
    setTitleMenuOpen(false);
    setActiveMessageIndex(0);
    setEditingMessageId(null);
    jumpLockUntilRef.current = 0;
  }, [detail?.summary.id]);

  // Exit inline rewrite editing when a new turn starts
  useEffect(() => {
    if (activeTurn) {
      setEditingMessageId(null);
    }
  }, [activeTurn?.runId]);

  // Close title action menu on outside click / Escape
  useEffect(() => {
    if (!titleMenuOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      if (titleMenuRef.current && !titleMenuRef.current.contains(e.target as Node)) {
        setTitleMenuOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setTitleMenuOpen(false);
      }
    };
    document.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [titleMenuOpen]);

  const clearSummaryLeaveTimer = useCallback(() => {
    if (summaryLeaveTimerRef.current !== null) {
      window.clearTimeout(summaryLeaveTimerRef.current);
      summaryLeaveTimerRef.current = null;
    }
  }, []);

  const clearSessionListTimers = useCallback(() => {
    if (sessionListEnterTimerRef.current !== null) {
      window.clearTimeout(sessionListEnterTimerRef.current);
      sessionListEnterTimerRef.current = null;
    }
    if (sessionListLeaveTimerRef.current !== null) {
      window.clearTimeout(sessionListLeaveTimerRef.current);
      sessionListLeaveTimerRef.current = null;
    }
  }, []);

  const closeSessionListPopover = useCallback(() => {
    clearSessionListTimers();
    setSessionListPopoverOpen(false);
  }, [clearSessionListTimers]);

  const handleSessionListTriggerEnter = useCallback(() => {
    if (!sessionListCollapsed || !renderSessionListPopover) return;
    if (sessionListLeaveTimerRef.current !== null) {
      window.clearTimeout(sessionListLeaveTimerRef.current);
      sessionListLeaveTimerRef.current = null;
    }
    if (sessionListPopoverOpen) return;
    if (sessionListEnterTimerRef.current !== null) {
      window.clearTimeout(sessionListEnterTimerRef.current);
    }
    sessionListEnterTimerRef.current = window.setTimeout(() => {
      sessionListEnterTimerRef.current = null;
      onCloseSummaryPopover();
      setSessionListPopoverOpen(true);
    }, 80);
  }, [
    sessionListCollapsed,
    renderSessionListPopover,
    sessionListPopoverOpen,
    onCloseSummaryPopover,
  ]);

  const handleSessionListPortalEnter = useCallback(() => {
    clearSessionListTimers();
  }, [clearSessionListTimers]);

  const handleSessionListLeave = useCallback(() => {
    if (sessionListEnterTimerRef.current !== null) {
      window.clearTimeout(sessionListEnterTimerRef.current);
      sessionListEnterTimerRef.current = null;
    }
    if (sessionListLeaveTimerRef.current !== null) {
      window.clearTimeout(sessionListLeaveTimerRef.current);
    }
    sessionListLeaveTimerRef.current = window.setTimeout(() => {
      sessionListLeaveTimerRef.current = null;
      const active = document.activeElement;
      if (
        active &&
        sessionListPortalRef.current?.contains(active) &&
        active.tagName === "INPUT"
      ) {
        return;
      }
      setSessionListPopoverOpen(false);
    }, 180);
  }, []);

  const handleSummaryEnter = useCallback(() => {
    if (rightPanelMode !== "tabs") return;
    clearSummaryLeaveTimer();
    closeSessionListPopover();
    onOpenSummaryPopover();
  }, [
    rightPanelMode,
    clearSummaryLeaveTimer,
    closeSessionListPopover,
    onOpenSummaryPopover,
  ]);

  const handleSummaryLeave = useCallback(() => {
    if (rightPanelMode !== "tabs" || summarySubViewActiveRef.current) return;
    clearSummaryLeaveTimer();
    summaryLeaveTimerRef.current = window.setTimeout(() => {
      if (!summarySubViewActiveRef.current) {
        onCloseSummaryPopover();
      }
    }, 160);
  }, [rightPanelMode, clearSummaryLeaveTimer, onCloseSummaryPopover]);

  const handleSummarySubViewChange = useCallback((active: boolean) => {
    summarySubViewActiveRef.current = active;
  }, []);

  useEffect(() => () => clearSummaryLeaveTimer(), [clearSummaryLeaveTimer]);
  useEffect(() => () => clearSessionListTimers(), [clearSessionListTimers]);

  useEffect(() => {
    if (!sessionListCollapsed) {
      closeSessionListPopover();
    }
  }, [sessionListCollapsed, closeSessionListPopover]);

  // Position portaled session list popover right below the expand button
  useLayoutEffect(() => {
    if (
      !sessionListCollapsed ||
      !sessionListPopoverOpen ||
      !sessionListBtnRef.current
    ) {
      setSessionListPopoverPos(null);
      return;
    }
    const updatePos = () => {
      if (!sessionListBtnRef.current) return;
      const rect = sessionListBtnRef.current.getBoundingClientRect();
      const width = Math.min(312, Math.max(240, window.innerWidth - 16));
      const left = Math.max(8, Math.min(window.innerWidth - width - 8, rect.left));
      const top = rect.bottom + 8;
      const maxHeight = Math.max(220, Math.min(580, window.innerHeight - top - 12));
      setSessionListPopoverPos({ left, top, width, maxHeight });
    };
    updatePos();
    window.addEventListener("resize", updatePos);
    return () => window.removeEventListener("resize", updatePos);
  }, [sessionListCollapsed, sidebarCollapsed, sessionListPopoverOpen]);

  // Close floating session list popover on outside click / Escape
  useEffect(() => {
    if (!sessionListPopoverOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as Element | null;
      if (!target) return;
      if (
        sessionListBtnRef.current?.contains(target) ||
        sessionListPortalRef.current?.contains(target)
      ) {
        return;
      }
      closeSessionListPopover();
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.isComposing) {
        closeSessionListPopover();
      }
    };
    document.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [sessionListPopoverOpen, closeSessionListPopover]);

  // Position portaled Summary popover right below the 摘要 button when tabs drawer is open
  useLayoutEffect(() => {
    if (rightPanelMode !== "tabs" || !summaryPopoverOpen || !summaryBtnRef.current) {
      setSummaryPopoverPos(null);
      return;
    }
    const updatePos = () => {
      if (!summaryBtnRef.current) return;
      const rect = summaryBtnRef.current.getBoundingClientRect();
      const width = 300;
      setSummaryPopoverPos({
        left: Math.max(8, Math.min(window.innerWidth - width - 8, rect.right - width)),
        top: rect.bottom + 8,
      });
    };
    updatePos();
    window.addEventListener("resize", updatePos);
    return () => window.removeEventListener("resize", updatePos);
  }, [rightPanelMode, summaryPopoverOpen]);

  // Close floating summary popover on outside click / Escape
  useEffect(() => {
    if (!summaryPopoverOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as Element | null;
      if (!target) return;
      if (
        summaryBtnRef.current?.contains(target) ||
        summaryPortalRef.current?.contains(target) ||
        target.closest("[data-summary-portal='true']")
      ) {
        return;
      }
      onCloseSummaryPopover();
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        onCloseSummaryPopover();
      }
    };
    document.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [summaryPopoverOpen, onCloseSummaryPopover]);

  const handleOpenFileInDrawer = onOpenFileInDrawer;

  // Hide persisted tail messages that are already represented by the active streaming turn card
  // so FSEvents refreshes or switching back mid-turn never render duplicates.
  const effectiveMessages = useMemo(() => {
    if (!detail) return [];
    if (!activeTurn) return detail.messages;
    const applies =
      activeTurn.key === detail.summary.id ||
      activeTurn.resolvedSessionId === detail.summary.id ||
      activeTurn.targetSessionId === detail.summary.id ||
      activeTurn.key.startsWith("draft:");
    if (!applies) return detail.messages;
    if (
      activeTurn.baseMessageCount !== null &&
      activeTurn.baseMessageCount >= 0 &&
      detail.messages.length > activeTurn.baseMessageCount
    ) {
      return detail.messages.slice(0, activeTurn.baseMessageCount);
    }
    if (activeTurn.baseMessageCount === null) {
      const targetPrompt = activeTurn.prompt.trim();
      if (targetPrompt.length > 0) {
        for (let i = detail.messages.length - 1; i >= 0; i--) {
          const m = detail.messages[i];
          if (m.role !== "user") continue;
          const timeOk =
            m.timestamp == null || m.timestamp >= activeTurn.startedAt - 5000;
          if (!timeOk) break;
          const msgText = m.blocks
            .filter((b) => b.type === "text")
            .map((b) => b.text)
            .join("")
            .trim();
          if (msgText === targetPrompt) {
            return detail.messages.slice(0, i);
          }
        }
      }
    }
    return detail.messages;
  }, [detail, activeTurn]);

  // conversationTurns and inferredProjectRoot are computed in App.tsx and shared with WorkspaceTabDrawer

  // Collect chronological intermediate process items (thinking / commentary / tool_call / tool_result)
  // per turn so clean mode folds everything before the final answer into one collapsible drawer.
  const turnProcessByTurn = useMemo(() => {
    const map = new Map<
      number,
      {
        items: TurnProcessItem[];
        thinkingChars: number;
        toolCallCount: number;
        stepCount: number;
        finalAssistantMsgId: string | null;
        hasAssistantText: boolean;
      }
    >();
    if (!detail) return map;
    for (const turn of conversationTurns) {
      let lastAssistantWithText: string | null = null;
      let lastAssistantAny: string | null = null;
      for (let i = turn.startIndex; i <= turn.endIndex; i++) {
        const m = effectiveMessages[i];
        if (!m || m.role !== "assistant") continue;
        lastAssistantAny = m.id;
        if (m.blocks.some((b) => b.type === "text" && b.text.trim().length > 0)) {
          lastAssistantWithText = m.id;
        }
      }
      const finalAssistantMsgId = lastAssistantWithText ?? lastAssistantAny;
      const hasAssistantText = lastAssistantWithText !== null;

      const items: TurnProcessItem[] = [];
      let thinkingCount = 0;
      let thinkingChars = 0;
      let commentaryCount = 0;
      let toolCallCount = 0;

      for (let i = turn.startIndex; i <= turn.endIndex; i++) {
        const m = effectiveMessages[i];
        if (!m || m.role === "user") continue;
        const isFinal = m.id === finalAssistantMsgId;
        for (const b of m.blocks) {
          if (b.type === "thinking" && b.text.trim().length > 0) {
            thinkingCount += 1;
            thinkingChars += b.text.length;
            items.push({ kind: "thinking", text: b.text });
          } else if (!isFinal && b.type === "text" && b.text.trim().length > 0) {
            commentaryCount += 1;
            items.push({ kind: "commentary", text: b.text });
          } else if (b.type === "tool_call") {
            toolCallCount += 1;
            items.push({ kind: "tool_call", block: b });
          } else if (b.type === "tool_result") {
            items.push({ kind: "tool_result", block: b });
          }
        }
      }

      const rawStepCount = thinkingCount + commentaryCount + toolCallCount;
      map.set(turn.turnNumber, {
        items,
        thinkingChars,
        toolCallCount,
        stepCount: rawStepCount > 0 ? rawStepCount : items.length,
        finalAssistantMsgId,
        hasAssistantText,
      });
    }
    return map;
  }, [detail, effectiveMessages, conversationTurns]);

  const visibleMessages = useMemo(() => {
    if (!detail) return [];
    if (showTools) return effectiveMessages;
    const turnFinalAssistantIds = new Set<string>();
    for (const info of turnProcessByTurn.values()) {
      if (info.finalAssistantMsgId) {
        turnFinalAssistantIds.add(info.finalAssistantMsgId);
      }
    }
    const turnRawIds = new Set<string>();
    for (const turn of conversationTurns) {
      for (let i = turn.startIndex; i <= turn.endIndex; i++) {
        const rawMsg = effectiveMessages[i];
        if (rawMsg) turnRawIds.add(rawMsg.id);
      }
    }
    return effectiveMessages.filter((m) => {
      if (m.role === "user") {
        return m.blocks.some((b) => b.type === "text" && b.text.trim().length > 0);
      }
      if (turnFinalAssistantIds.has(m.id)) {
        return true;
      }
      if (
        !turnRawIds.has(m.id) &&
        m.role !== "tool" &&
        m.blocks.some((b) => b.type === "text" && b.text.trim().length > 0)
      ) {
        return true;
      }
      return false;
    });
  }, [detail, effectiveMessages, showTools, turnProcessByTurn, conversationTurns]);

  // Map message ID -> raw 0-based index in effectiveMessages (detail.messages) for rewrite cutoff
  const rawIndexByMsgId = useMemo(() => {
    const map = new Map<string, number>();
    effectiveMessages.forEach((m, idx) => {
      map.set(m.id, idx);
    });
    return map;
  }, [effectiveMessages]);

  // Map visible message index -> ConversationTurn for instant click linkage
  const turnByMsgIndex = useMemo(() => {
    const map = new Map<number, (typeof conversationTurns)[number]>();
    if (!detail) return map;
    const turnByRawId = new Map<string, (typeof conversationTurns)[number]>();
    for (const t of conversationTurns) {
      for (let i = t.startIndex; i <= t.endIndex; i++) {
        const rawMsg = effectiveMessages[i];
        if (rawMsg) turnByRawId.set(rawMsg.id, t);
      }
    }
    visibleMessages.forEach((msg, visIdx) => {
      const turn = turnByRawId.get(msg.id);
      if (turn) map.set(visIdx, turn);
    });
    return map;
  }, [detail, effectiveMessages, conversationTurns, visibleMessages]);

  // Identify the final visible Assistant summary message index for each turn
  const summaryMsgIndices = useMemo(() => {
    const lastByTurn = new Map<number, number>();
    visibleMessages.forEach((m, visIdx) => {
      if (m.role === "assistant") {
        const turn = turnByMsgIndex.get(visIdx);
        if (turn) {
          lastByTurn.set(turn.turnNumber, visIdx);
        }
      }
    });
    return new Set<number>(lastByTurn.values());
  }, [visibleMessages, turnByMsgIndex]);

  // Extract user prompt turn nodes mapped to visibleMessage indices for the left minimap rail
  const turnNodes = useMemo<TurnNode[]>(() => {
    const firstVisIdxByTurn = new Map<number, number>();
    visibleMessages.forEach((_m, visIdx) => {
      const turn = turnByMsgIndex.get(visIdx);
      if (turn && !firstVisIdxByTurn.has(turn.turnNumber)) {
        firstVisIdxByTurn.set(turn.turnNumber, visIdx);
      }
    });
    return conversationTurns
      .map((t) => {
        const visIdx = firstVisIdxByTurn.get(t.turnNumber);
        if (visIdx === undefined) return null;
        return {
          turnNumber: t.turnNumber,
          messageIndex: visIdx,
          messageId: visibleMessages[visIdx]?.id ?? `turn-${t.turnNumber}`,
          preview:
            t.userPrompt.length > 200
              ? `${t.userPrompt.slice(0, 200)}…`
              : t.userPrompt,
          timestamp: t.timestamp,
        };
      })
      .filter((n): n is TurnNode => n !== null);
  }, [conversationTurns, visibleMessages, turnByMsgIndex]);

  const sessionTokenUsage = useMemo<TokenUsageSummaryData | null>(() => {
    if (!detail) return null;
    const sUsage = detail.summary.usage;
    let inputTokens = sUsage.inputTokens;
    let outputTokens = sUsage.outputTokens;
    let cacheReadTokens = sUsage.cacheReadTokens;
    let cacheWriteTokens = sUsage.cacheWriteTokens;
    let reasoningTokens = sUsage.reasoningTokens;
    if (totalTokens(sUsage) === 0) {
      for (const m of detail.messages) {
        if (!m.usage) continue;
        inputTokens += m.usage.inputTokens;
        outputTokens += m.usage.outputTokens;
        cacheReadTokens += m.usage.cacheReadTokens;
        cacheWriteTokens += m.usage.cacheWriteTokens;
        reasoningTokens += m.usage.reasoningTokens;
      }
    }
    const total =
      inputTokens +
      outputTokens +
      cacheReadTokens +
      cacheWriteTokens +
      reasoningTokens;
    const estimatedCostUsd =
      detail.estimatedCostUsd !== undefined ? detail.estimatedCostUsd : null;
    if (total <= 0 && !(estimatedCostUsd !== null && estimatedCostUsd > 0)) {
      return null;
    }
    return {
      totalTokens: total,
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheWriteTokens,
      reasoningTokens,
      estimatedCostUsd,
    };
  }, [detail]);

  const totalCount = visibleMessages.length + (activeTurn ? 1 : 0);

  const virtualizer = useVirtualizer({
    count: totalCount,
    getScrollElement: () => scrollParentRef.current,
    estimateSize: () => 180,
    overscan: 6,
  });

  // Compute the actually visible top message index from scrollTop & item geometry
  // (ignoring off-screen overscan items above the viewport, and handling bottom-of-scroll).
  const computeActiveMessageIndex = useCallback(() => {
    const el = scrollParentRef.current;
    const maxMsgIdx = Math.max(0, visibleMessages.length - 1);
    if (!el || visibleMessages.length === 0) return 0;

    // If scrolled to the very bottom, highlight the last turn even if it's short
    if (
      el.scrollHeight > el.clientHeight + 8 &&
      el.scrollTop + el.clientHeight >= el.scrollHeight - 24
    ) {
      return maxMsgIdx;
    }

    const items = virtualizer.getVirtualItems();
    if (items.length === 0) return 0;

    // Account for scroll container top padding (py-5 = 20px) + small reading anchor
    const anchorY = el.scrollTop + 44;
    const firstVisible = items.find((item) => item.end > anchorY);
    const idx = firstVisible
      ? firstVisible.index
      : items[items.length - 1].index;
    return Math.min(idx, maxMsgIdx);
  }, [virtualizer, visibleMessages.length]);

  const syncActiveMessageIndex = useCallback(
    (force = false) => {
      if (!force && Date.now() < jumpLockUntilRef.current) return;
      const next = computeActiveMessageIndex();
      setActiveMessageIndex((cur) => (cur === next ? cur : next));
    },
    [computeActiveMessageIndex]
  );

  // Track real scroll position for TurnMinimap highlight (independent of overscan range)
  useEffect(() => {
    const el = scrollParentRef.current;
    if (!el) return;
    let rafId = 0;

    const onScroll = () => {
      if (rafId) return;
      rafId = requestAnimationFrame(() => {
        rafId = 0;
        syncActiveMessageIndex(false);
      });
    };

    const releaseJumpLock = () => {
      jumpLockUntilRef.current = 0;
    };

    el.addEventListener("scroll", onScroll, { passive: true });
    el.addEventListener("wheel", releaseJumpLock, { passive: true });
    el.addEventListener("pointerdown", releaseJumpLock, { passive: true });
    // Initial sync after mount/layout
    rafId = requestAnimationFrame(() => {
      rafId = 0;
      syncActiveMessageIndex(false);
    });

    return () => {
      if (rafId) cancelAnimationFrame(rafId);
      el.removeEventListener("scroll", onScroll);
      el.removeEventListener("wheel", releaseJumpLock);
      el.removeEventListener("pointerdown", releaseJumpLock);
    };
  }, [detail?.summary.id, loading, showTools, totalCount, syncActiveMessageIndex]);

  // Auto-scroll to the latest conversation at the bottom whenever opening a session
  useEffect(() => {
    const sid = detail?.summary.id ?? null;
    if (!sid || totalCount === 0) return;
    if (autoScrolledSessionRef.current === sid) return;
    autoScrolledSessionRef.current = sid;

    let cancelled = false;
    const snapBottom = () => {
      if (cancelled) return;
      virtualizer.scrollToIndex(totalCount - 1, { align: "end" });
      const el = scrollParentRef.current;
      if (el) el.scrollTop = el.scrollHeight;
      syncActiveMessageIndex(true);
    };

    snapBottom();
    const raf = requestAnimationFrame(snapBottom);
    const t1 = window.setTimeout(snapBottom, 60);
    const t2 = window.setTimeout(snapBottom, 160);

    return () => {
      cancelled = true;
      cancelAnimationFrame(raf);
      window.clearTimeout(t1);
      window.clearTimeout(t2);
    };
  }, [detail?.summary.id, totalCount, virtualizer, syncActiveMessageIndex]);

  // Scroll to bottom when starting a follow-up turn or while streaming
  useEffect(() => {
    if (activeTurn && totalCount > 0) {
      virtualizer.scrollToIndex(totalCount - 1, { align: "end" });
      const raf = requestAnimationFrame(() => {
        const el = scrollParentRef.current;
        if (el) {
          el.scrollTop = el.scrollHeight;
        }
        syncActiveMessageIndex(true);
      });
      return () => cancelAnimationFrame(raf);
    }
  }, [
    activeTurn?.runId,
    activeTurn?.text,
    activeTurn?.thinking,
    activeTurn?.tools.length,
    activeTurn?.runtimeLogs.length,
    activeTurn?.phase,
    activeTurn?.status,
    totalCount,
    virtualizer,
    syncActiveMessageIndex,
  ]);

  const handleJumpToTurn = useCallback(
    (node: TurnNode) => {
      setSelectedTurnNumberAndScroll(node.turnNumber, node.messageIndex);
    },
    [virtualizer, onSelectTurnNumber]
  );

  function setSelectedTurnNumberAndScroll(turnNumber: number, messageIndex: number) {
    jumpLockUntilRef.current = Date.now() + 450;
    setActiveMessageIndex(messageIndex);
    virtualizer.scrollToIndex(messageIndex, { align: "start" });
    requestAnimationFrame(() => {
      virtualizer.scrollToIndex(messageIndex, { align: "start" });
    });
    onSelectTurnNumber(turnNumber);
    setJumpedIndex(messageIndex);
    if (jumpTimerRef.current) window.clearTimeout(jumpTimerRef.current);
    jumpTimerRef.current = window.setTimeout(() => {
      setJumpedIndex((cur) => (cur === messageIndex ? null : cur));
    }, 1500);
  }

  const openTurnChangesInDrawer = onOpenTurnChanges;

  const handleMessageClick = useCallback(
    (msgIndex: number, role: SessionMessage["role"]) => {
      const turn = turnByMsgIndex.get(msgIndex);
      if (!turn) return;
      if (role === "assistant" && turn.changes.length > 0) {
        openTurnChangesInDrawer(turn.turnNumber);
      } else {
        onSelectTurnNumber(turn.turnNumber);
      }
    },
    [turnByMsgIndex, onSelectTurnNumber, openTurnChangesInDrawer]
  );

  const virtualItems = virtualizer.getVirtualItems();

  const scrollToTop = () => {
    if (totalCount > 0) {
      jumpLockUntilRef.current = 0;
      virtualizer.scrollToIndex(0, { align: "start" });
      setActiveMessageIndex(0);
    }
  };

  const scrollToBottom = () => {
    if (totalCount > 0) {
      jumpLockUntilRef.current = 0;
      virtualizer.scrollToIndex(totalCount - 1, { align: "end" });
      setTimeout(() => {
        const el = scrollParentRef.current;
        if (el) el.scrollTop = el.scrollHeight;
        syncActiveMessageIndex(true);
      }, 60);
    }
  };

  const needsTrafficLightInset = sidebarCollapsed && sessionListCollapsed;
  const paneExpandButtons =
    (sidebarCollapsed && sessionListCollapsed) || sessionListCollapsed ? (
      <div className="flex shrink-0 items-center gap-1">
        {sidebarCollapsed && sessionListCollapsed && (
          <Tooltip content={t("layout.expandSidebar")} shortcut="⌘B">
            <button
              type="button"
              onClick={onExpandSidebar}
              className="btn-icon"
            >
              <PanelLeftOpen className="h-3.5 w-3.5" />
            </button>
          </Tooltip>
        )}
        {sessionListCollapsed &&
          (renderSessionListPopover ? (
            <button
              ref={sessionListBtnRef}
              type="button"
              aria-label={t("layout.expandSessionList")}
              aria-haspopup="dialog"
              aria-expanded={sessionListPopoverOpen}
              onMouseEnter={handleSessionListTriggerEnter}
              onMouseLeave={handleSessionListLeave}
              onClick={() => {
                closeSessionListPopover();
                onExpandSessionList();
              }}
              className="btn-icon"
            >
              <List className="h-3.5 w-3.5" />
            </button>
          ) : (
            <Tooltip content={t("layout.expandSessionList")} shortcut="⌘⇧B">
              <button
                type="button"
                onClick={onExpandSessionList}
                className="btn-icon"
              >
                <List className="h-3.5 w-3.5" />
              </button>
            </Tooltip>
          ))}
        {sessionListCollapsed &&
          sessionListPopoverOpen &&
          renderSessionListPopover &&
          createPortal(
            <div
              ref={sessionListPortalRef}
              role="dialog"
              aria-label={t("layout.expandSessionList")}
              onMouseEnter={handleSessionListPortalEnter}
              onMouseLeave={handleSessionListLeave}
              style={{
                left: sessionListPopoverPos
                  ? `${sessionListPopoverPos.left}px`
                  : "-9999px",
                top: sessionListPopoverPos
                  ? `${sessionListPopoverPos.top}px`
                  : "-9999px",
                width: sessionListPopoverPos
                  ? `${sessionListPopoverPos.width}px`
                  : "312px",
                maxHeight: sessionListPopoverPos
                  ? `${sessionListPopoverPos.maxHeight}px`
                  : "520px",
                opacity: sessionListPopoverPos ? 1 : 0,
              }}
              className="popover-surface fixed z-[9990] flex flex-col overflow-hidden rounded-2xl border border-zinc-700/80 bg-zinc-900/95 shadow-2xl transition-opacity duration-75"
            >
              {renderSessionListPopover(closeSessionListPopover)}
            </div>,
            document.body
          )}
      </div>
    ) : null;

  const renderInteractionSlot = (contextLabel: string | null) => {
    const pending = activeTurn?.pendingInteraction;
    if (activeTurn?.status !== "running" || !pending || !onSubmitInteraction) {
      return null;
    }
    return (
      <ChatInteractionPopover
        variant="attached"
        interaction={pending}
        source={activeTurn.source}
        contextLabel={contextLabel}
        collapsed={Boolean(collapsedInteractionIds?.[pending.requestId])}
        submitting={Boolean(submittingInteractionIds?.[pending.requestId])}
        error={interactionErrorsById?.[pending.requestId] ?? null}
        onToggleCollapsed={() => onToggleInteractionCollapsed?.(pending.requestId)}
        onSubmit={onSubmitInteraction}
      />
    );
  };

  const renderRightPanelButtons = (wsPath: string | null) => {
    if (rightPanelMode === "summary") {
      return null;
    }
    const summaryButton = (
      <button
        ref={summaryBtnRef}
        type="button"
        onMouseEnter={rightPanelMode === "tabs" ? handleSummaryEnter : undefined}
        onMouseLeave={rightPanelMode === "tabs" ? handleSummaryLeave : undefined}
        onClick={onToggleSummary}
        className={`inline-flex h-7 w-7 items-center justify-center rounded-md transition ${
          rightPanelMode === "tabs" && summaryPopoverOpen
            ? "border border-zinc-700/80 bg-zinc-800/90 text-zinc-100"
            : "text-zinc-400 hover:bg-zinc-800/70 hover:text-zinc-100"
        }`}
      >
        <ListFilter className="h-3.5 w-3.5" />
      </button>
    );

    return (
      <div className="relative flex shrink-0 items-center gap-1">
        {rightPanelMode === "tabs" ? (
          summaryButton
        ) : (
          <Tooltip content={t("panel.summaryTooltip")}>{summaryButton}</Tooltip>
        )}
        {rightPanelMode === "closed" && (
          <Tooltip content={t("panel.tabsTooltip")}>
            <button
              type="button"
              onClick={onToggleTabs}
              className="inline-flex h-7 w-7 items-center justify-center rounded-md text-zinc-400 transition hover:bg-zinc-800/70 hover:text-zinc-100"
            >
              <PanelRight className="h-3.5 w-3.5" />
            </button>
          </Tooltip>
        )}
        {rightPanelMode === "tabs" &&
          summaryPopoverOpen &&
          createPortal(
            <div
              ref={summaryPortalRef}
              onMouseEnter={handleSummaryEnter}
              onMouseLeave={handleSummaryLeave}
              style={{
                left: summaryPopoverPos ? `${summaryPopoverPos.left}px` : "-9999px",
                top: summaryPopoverPos ? `${summaryPopoverPos.top}px` : "-9999px",
                opacity: summaryPopoverPos ? 1 : 0,
              }}
              className="popover-surface fixed z-[9990] rounded-2xl border border-zinc-700/80 bg-zinc-900/95 shadow-2xl transition-opacity duration-75"
            >
              <SummaryCard
                workspacePath={wsPath}
                gitInfo={gitInfo}
                loadingGit={loadingGit}
                mode="popover"
                onRefreshGit={onRefreshGit}
                onOpenChangesTab={onOpenChangesTab}
                onNotify={onNotify}
                onOverlayInteractEnter={handleSummaryEnter}
                onOverlayInteractLeave={handleSummaryLeave}
                onSubViewActiveChange={handleSummarySubViewChange}
              />
            </div>,
            document.body
          )}
      </div>
    );
  };

  if (loading && !activeTurn) {
    return (
      <main className="flex min-h-0 flex-1 flex-col bg-zinc-950">
        <div
          {...titlebarDragProps}
          className={`flex h-12 shrink-0 items-center justify-between pr-3 ${
            needsTrafficLightInset ? "pl-[max(var(--inset-traffic),16px)]" : "pl-4"
          }`}
        >
          <div>{paneExpandButtons}</div>
          {renderRightPanelButtons(null)}
        </div>
        <div className="flex flex-1 items-center justify-center text-xs text-zinc-500">
          {t("conv.loadingDetail")}
        </div>
      </main>
    );
  }

  // Brand-new draft chat still streaming or errored before first DB sync
  if (!detail && activeTurn) {
    const meta = SOURCE_META[activeTurn.source];
    return (
      <div className="flex min-h-0 min-w-0 flex-1 overflow-hidden">
        <main className="flex h-full min-w-0 flex-1 flex-col bg-zinc-950">
          <header
            {...titlebarDragProps}
            className={`flex h-12 shrink-0 items-center justify-between border-b border-zinc-800/80 pr-3 ${
              needsTrafficLightInset ? "pl-[max(var(--inset-traffic),16px)]" : "pl-4"
            }`}
          >
            <div {...dragRegionAttr} className="flex min-w-0 items-center gap-2">
              {paneExpandButtons}
              <span
                className={`inline-flex shrink-0 items-center rounded border px-1.5 py-0.5 text-micro font-semibold ${meta.badgeClass}`}
              >
                {meta.label}
              </span>
              <h1 className="truncate text-sm font-semibold text-zinc-100">
                {t("conv.newChat")}
              </h1>
            </div>
            {renderRightPanelButtons(activeTurn.workspacePath)}
          </header>

          <div ref={scrollParentRef} className="flex-1 overflow-y-auto px-6 py-5">
            <div className="mx-auto max-w-4xl">
              <StreamingTurnCard
                turn={activeTurn}
                onRetry={onRetryTurn}
                onTrustAndRetry={onTrustAndRetryTurn}
                onRetryWithMode={onRetryTurnWithMode}
                onDismiss={onDismissTurn}
                onOpenFile={handleOpenFileInDrawer}
              />
            </div>
          </div>

          <div className="relative shrink-0">
            <ChatComposer
              topSlot={renderInteractionSlot(
                activeTurn.workspacePath ? pathBasename(activeTurn.workspacePath) : null
              )}
              source={activeTurn.source}
              model={selectedModel}
              executionMode={executionMode}
              reasoningEffort={reasoningEffort}
              promptTemplates={promptTemplates}
              isRunning={activeTurn.status === "running"}
              disabled={
                activeTurn.status === "running" || !activeTurn.resolvedSessionId
              }
              onChangeModel={onChangeModel}
              onChangeMode={onChangeMode}
              onChangeEffort={onChangeEffort}
              onSend={onSendFollowUp}
              onCancel={() => onCancelTurn(activeTurn.runId)}
              onOpenFile={handleOpenFileInDrawer}
              onNotify={onNotify}
            />
          </div>
        </main>
      </div>
    );
  }

  if (!detail && composeTarget) {
    const meta = SOURCE_META[composeTarget.source];
    const wsName = pathBasename(composeTarget.workspacePath);

    return (
      <div className="flex min-h-0 min-w-0 flex-1 overflow-hidden">
        <main className="flex h-full min-w-0 flex-1 flex-col bg-zinc-950">
          <header
            {...titlebarDragProps}
            className={`flex h-12 shrink-0 items-center justify-between border-b border-zinc-800/80 pr-3 ${
              needsTrafficLightInset ? "pl-[max(var(--inset-traffic),16px)]" : "pl-4"
            }`}
          >
            <div {...dragRegionAttr} className="flex min-w-0 items-center gap-2">
              {paneExpandButtons}
              <span
                className={`inline-flex shrink-0 items-center rounded border px-1.5 py-0.5 text-micro font-semibold ${meta.badgeClass}`}
              >
                {meta.label}
              </span>
              <h1 className="truncate text-sm font-semibold text-zinc-100">
                {t("conv.composeTitle", { workspace: wsName })}
              </h1>
            </div>
            {renderRightPanelButtons(composeTarget.workspacePath)}
          </header>

          <div className="flex flex-1 flex-col items-center justify-center gap-3 px-6 text-center">
            <span
              className={`inline-flex items-center rounded-md border px-2.5 py-1 text-xs font-semibold ${meta.badgeClass}`}
            >
              {meta.label}
            </span>
            <h2 className="text-base font-semibold text-zinc-100">
              {t("conv.composeHeroTitle", { workspace: wsName })}
            </h2>
            <p className="max-w-md truncate font-mono text-caption text-zinc-500">
              {composeTarget.workspacePath}
            </p>
            <p className="max-w-md text-xs text-zinc-400">
              {t("conv.composeHeroHint")}
            </p>
          </div>

          <ChatComposer
            source={composeTarget.source}
            model={selectedModel}
            executionMode={executionMode}
            reasoningEffort={reasoningEffort}
            promptTemplates={promptTemplates}
            isRunning={false}
            disabled={false}
            onChangeModel={onChangeModel}
            onChangeMode={onChangeMode}
            onChangeEffort={onChangeEffort}
            onSend={onStartComposedChat}
            onCancel={() => {}}
            onOpenFile={handleOpenFileInDrawer}
            onNotify={onNotify}
          />
        </main>
      </div>
    );
  }

  if (!detail) {
    return (
      <main className="flex min-h-0 flex-1 flex-col bg-zinc-950 text-zinc-500">
        <div
          {...titlebarDragProps}
          className={`flex h-12 shrink-0 items-center justify-between pr-3 ${
            needsTrafficLightInset ? "pl-[max(var(--inset-traffic),16px)]" : "pl-4"
          }`}
        >
          <div>{paneExpandButtons}</div>
          {renderRightPanelButtons(null)}
        </div>
        <div className="flex flex-1 flex-col items-center justify-center gap-3.5 px-6 text-center">
          <Terminal className="h-9 w-9 text-zinc-700" />
          <p className="text-sm text-zinc-400">{t("conv.emptyTitle")}</p>
          <p className="text-xs text-zinc-500">{t("conv.emptyHint")}</p>
          <button
            onClick={onOpenNewChat}
            className="mt-1 inline-flex items-center gap-1.5 rounded-lg bg-indigo-500 px-3.5 py-2 text-xs font-medium text-white transition hover:bg-indigo-400"
          >
            <Plus className="h-3.5 w-3.5" />
            {t("conv.emptyNewChat")}
          </button>
        </div>
      </main>
    );
  }

  const { summary, messages } = detail;
  const meta = SOURCE_META[summary.source];
  const tokTotal = totalTokens(summary.usage);

  return (
    <div className="flex min-h-0 min-w-0 flex-1 overflow-hidden">
      <main className="relative flex h-full min-w-0 flex-1 flex-col bg-zinc-950">
        {/* Minimal Codex-style h-12 Header: Title v on left, Summary & Tabs on right */}
        <header
          {...titlebarDragProps}
          className={`glass-chrome relative z-20 flex h-12 shrink-0 items-center justify-between gap-3 border-b border-zinc-800/80 bg-zinc-950/95 pr-3 ${
            needsTrafficLightInset ? "pl-[max(var(--inset-traffic),16px)]" : "pl-4"
          }`}
        >
          <div {...dragRegionAttr} className="flex min-w-0 flex-1 items-center gap-2">
            {paneExpandButtons}
            <div ref={titleMenuRef} className="relative min-w-0">
              <button
                type="button"
                onClick={() => setTitleMenuOpen((o) => !o)}
                title={t("conv.menuActions")}
                className="-ml-1.5 flex max-w-full min-w-0 items-center gap-1.5 rounded-lg px-1.5 py-1 text-left transition hover:bg-zinc-800/70"
              >
                <span
                  className={`inline-flex shrink-0 items-center rounded border px-1.5 py-0.5 text-micro font-semibold ${meta.badgeClass}`}
                >
                  {meta.short}
                </span>
                {summary.archived && (
                  <span className="inline-flex shrink-0 items-center gap-1 rounded border border-indigo-500/30 bg-indigo-500/15 px-1.5 py-0.5 text-micro font-medium text-indigo-300">
                    <Archive className="h-2.5 w-2.5" />
                  </span>
                )}
                <span className="truncate text-sm font-semibold text-zinc-100">
                  {summary.title}
                </span>
                <ChevronDown
                  className={`h-3.5 w-3.5 shrink-0 text-zinc-400 transition-transform ${
                    titleMenuOpen ? "rotate-180" : ""
                  }`}
                />
              </button>

              {titleMenuOpen && (
                <div className="popover-surface absolute top-full left-0 z-40 mt-1.5 w-72 rounded-xl border border-zinc-700/80 bg-zinc-900/95 p-1.5 shadow-2xl">
                  <div className="space-y-1 border-b border-zinc-800/80 px-2.5 py-2 text-micro text-zinc-400">
                    {summary.workspacePath && (
                      <div className="truncate font-mono text-zinc-300" title={summary.workspacePath}>
                        {summary.workspacePath}
                      </div>
                    )}
                    <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5">
                      <span>{t("conv.recordCount", { count: messages.length })}</span>
                      {summary.gitBranch && (
                        <span className="inline-flex items-center gap-1">
                          <GitBranch className="h-2.5 w-2.5" />
                          {summary.gitBranch}
                        </span>
                      )}
                      {tokTotal > 0 && (
                        <span className="font-mono text-zinc-300">
                          {formatTokens(tokTotal)} tok
                        </span>
                      )}
                    </div>
                  </div>
                  <div className="mt-1 space-y-0.5 text-xs">
                    <button
                      type="button"
                      onClick={() => {
                        setTitleMenuOpen(false);
                        onTogglePin(summary.id);
                      }}
                      className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-zinc-200 transition hover:bg-zinc-800"
                    >
                      <Pin
                        className={`h-3.5 w-3.5 ${
                          summary.pinned ? "fill-current text-amber-400" : "text-zinc-400"
                        }`}
                      />
                      <span>{summary.pinned ? t("conv.btnUnpin") : t("conv.btnPin")}</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setTitleMenuOpen(false);
                        onToggleArchive(summary.id);
                      }}
                      className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-zinc-200 transition hover:bg-zinc-800"
                    >
                      {summary.archived ? (
                        <ArchiveRestore className="h-3.5 w-3.5 text-indigo-400" />
                      ) : (
                        <Archive className="h-3.5 w-3.5 text-zinc-400" />
                      )}
                      <span>
                        {summary.archived ? t("conv.btnUnarchive") : t("conv.btnArchive")}
                      </span>
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setTitleMenuOpen(false);
                        onOpenHandoff(summary.id);
                      }}
                      className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-violet-300 transition hover:bg-zinc-800"
                    >
                      <ArrowRightLeft className="h-3.5 w-3.5 shrink-0" />
                      <span>{t("conv.btnHandoff")}</span>
                    </button>
                    {onEscalateToWorkflow && (
                      <button
                        type="button"
                        onClick={() => {
                          setTitleMenuOpen(false);
                          onEscalateToWorkflow(summary.id);
                        }}
                        className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-indigo-300 transition hover:bg-zinc-800"
                      >
                        <Workflow className="h-3.5 w-3.5 shrink-0" />
                        <span>{t("wf.escalateTooltip")}</span>
                      </button>
                    )}
                    <label className="flex w-full cursor-pointer items-center justify-between rounded-lg px-2.5 py-1.5 text-zinc-300 transition hover:bg-zinc-800">
                      <span>{t("conv.showToolResults")}</span>
                      <input
                        type="checkbox"
                        checked={showTools}
                        onChange={(e) => setShowTools(e.target.checked)}
                        className="rounded border-zinc-700 bg-zinc-900 accent-indigo-500"
                      />
                    </label>
                    {summary.archived && (
                      <button
                        type="button"
                        onClick={() => {
                          setTitleMenuOpen(false);
                          onRequestDelete(summary);
                        }}
                        className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-rose-400 transition hover:bg-rose-500/15"
                      >
                        <Trash2 className="h-3.5 w-3.5 shrink-0" />
                        <span>{t("conv.btnDelete")}</span>
                      </button>
                    )}
                  </div>
                </div>
              )}
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-1">
            {sessionTokenUsage && (
              <TokenUsagePopover
                usage={sessionTokenUsage}
                models={summary.models}
                metaLabel={
                  conversationTurns.length > 0
                    ? t("tokenCard.turnsCount", {
                        count: conversationTurns.length,
                      })
                    : undefined
                }
              />
            )}
            {renderRightPanelButtons(inferredProjectRoot ?? summary.workspacePath)}
          </div>
        </header>

        {/* Body: Left Turn Node Rail + Virtualized Messages */}
        <div className="relative flex min-h-0 flex-1 overflow-hidden">
          <TurnMinimap
            nodes={turnNodes}
            activeMessageIndex={activeMessageIndex}
            onJump={handleJumpToTurn}
          />

          <div
            ref={scrollParentRef}
            className={`chat-scroll-pane relative flex-1 overflow-y-auto py-5 ${
              turnNodes.length > 0 ? "pl-3 pr-6" : "px-6"
            }`}
          >
            <div
              className="relative mx-auto max-w-4xl"
              style={{ height: `${virtualizer.getTotalSize()}px` }}
            >
              {virtualItems.map((vRow) => {
                const isStreamRow =
                  activeTurn !== null && vRow.index === visibleMessages.length;
                const msg = isStreamRow ? null : visibleMessages[vRow.index];
                const isHighlighted = !isStreamRow && jumpedIndex === vRow.index;
                const isLastRow = vRow.index === totalCount - 1;
                const turnForRow = isStreamRow
                  ? undefined
                  : turnByMsgIndex.get(vRow.index);
                const nextIsStream =
                  !isStreamRow &&
                  activeTurn !== null &&
                  vRow.index + 1 === visibleMessages.length;
                const nextTurnForRow =
                  !isStreamRow && !nextIsStream && vRow.index + 1 < visibleMessages.length
                    ? turnByMsgIndex.get(vRow.index + 1)
                    : undefined;
                const rowGapClass = isLastRow
                  ? "pb-10"
                  : nextIsStream ||
                    (turnForRow &&
                      nextTurnForRow &&
                      turnForRow.turnNumber !== nextTurnForRow.turnNumber)
                  ? "pb-10"
                  : "pb-9";
                return (
                  <div
                    key={isStreamRow ? activeTurn!.runId : msg!.id}
                    data-index={vRow.index}
                    ref={virtualizer.measureElement}
                    className={`${rowGapClass} hover:z-20 focus-within:z-20`}
                    style={{
                      position: "absolute",
                      top: 0,
                      left: 0,
                      width: "100%",
                      transform: `translateY(${vRow.start}px)`,
                    }}
                  >
                    {isStreamRow ? (
                      <StreamingTurnCard
                        turn={activeTurn!}
                        onRetry={onRetryTurn}
                        onTrustAndRetry={onTrustAndRetryTurn}
                        onRetryWithMode={onRetryTurnWithMode}
                        onDismiss={onDismissTurn}
                        onOpenFile={handleOpenFileInDrawer}
                      />
                    ) : (
                      (() => {
                        const turnForMsg = turnForRow;
                        const isSummary = summaryMsgIndices.has(vRow.index);
                        const turnProcess = turnForMsg
                          ? turnProcessByTurn.get(turnForMsg.turnNumber)
                          : undefined;
                        const isTurnActive =
                          selectedTurnNumber !== null &&
                          turnForMsg?.turnNumber === selectedTurnNumber &&
                          (msg!.role === "user" || isSummary);
                        const rawIdx = rawIndexByMsgId.get(msg!.id) ?? null;
                        return (
                          <MessageCard
                            message={msg!}
                            msgIndex={vRow.index}
                            rawMessageIndex={rawIdx}
                            highlighted={isHighlighted}
                            turnSelected={isTurnActive}
                            isTurnSummary={isSummary}
                            turnChangeCount={turnForMsg?.changes.length ?? 0}
                            turnNumber={turnForMsg?.turnNumber ?? null}
                            turnProcessItems={
                              !showTools && isSummary
                                ? turnProcess?.items ?? []
                                : []
                            }
                            turnThinkingChars={
                              !showTools && isSummary
                                ? turnProcess?.thinkingChars ?? 0
                                : 0
                            }
                            turnToolCount={
                              !showTools && isSummary
                                ? turnProcess?.toolCallCount ?? 0
                                : 0
                            }
                            turnStepCount={
                              !showTools && isSummary
                                ? turnProcess?.stepCount ?? 0
                                : 0
                            }
                            showTools={showTools}
                            workspacePath={
                              inferredProjectRoot ?? summary.workspacePath
                            }
                            isEditing={editingMessageId === msg!.id}
                            isTurnRunning={activeTurn?.status === "running"}
                            canRewrite={Boolean(onRewriteMessage && rawIdx !== null)}
                            onOpenFile={handleOpenFileInDrawer}
                            onSelectMessage={handleMessageClick}
                            onOpenTurnChanges={openTurnChangesInDrawer}
                            onStartEdit={() => setEditingMessageId(msg!.id)}
                            onCancelEdit={() => setEditingMessageId(null)}
                            onSubmitRewrite={(idx, prompt, attachments) => {
                              setEditingMessageId(null);
                              onRewriteMessage?.(idx, prompt, attachments);
                            }}
                            onNotify={onNotify}
                          />
                        );
                      })()
                    )}
                  </div>
                );
              })}
            </div>
          </div>

          {/* Floating Jump Top / Bottom controls anchored to message viewport (safe when resizing composer) */}
          {visibleMessages.length > 4 && (
            <div className="pointer-events-none absolute right-5 bottom-4 z-20 flex flex-col gap-1.5">
              <Tooltip content={t("conv.scrollTopTooltip")} side="top">
                <button
                  onClick={scrollToTop}
                  className="pointer-events-auto rounded-full border border-zinc-700 bg-zinc-900/90 p-2 text-zinc-400 shadow-lg transition hover:bg-zinc-800 hover:text-zinc-100"
                >
                  <ArrowUp className="h-3.5 w-3.5" />
                </button>
              </Tooltip>
              <Tooltip content={t("conv.scrollBottomTooltip")} side="top">
                <button
                  onClick={scrollToBottom}
                  className="pointer-events-auto rounded-full border border-zinc-700 bg-zinc-900/90 p-2 text-zinc-400 shadow-lg transition hover:bg-zinc-800 hover:text-zinc-100"
                >
                  <ArrowDown className="h-3.5 w-3.5" />
                </button>
              </Tooltip>
            </div>
          )}
        </div>

        {/* Direct In-App Reply Composer (aligned with message area when TurnMinimap rail is visible) */}
        <div className="glass-chrome flex shrink-0 bg-zinc-950/95">
          {turnNodes.length > 0 && (
            <div className="w-6 shrink-0" aria-hidden="true" />
          )}
          <div className="relative min-w-0 flex-1">
            <ChatComposer
              topSlot={renderInteractionSlot(summary.title)}
              source={summary.source}
              model={selectedModel}
              executionMode={executionMode}
              reasoningEffort={reasoningEffort}
              promptTemplates={promptTemplates}
              hasMinimap={turnNodes.length > 0}
              suppressAutoClamp={loading}
              isRunning={activeTurn?.status === "running"}
              onChangeModel={onChangeModel}
              onChangeMode={onChangeMode}
              onChangeEffort={onChangeEffort}
              onSend={onSendFollowUp}
              onCancel={() => activeTurn && onCancelTurn(activeTurn.runId)}
              onOpenFile={handleOpenFileInDrawer}
              onNotify={onNotify}
            />
          </div>
        </div>
      </main>
    </div>
  );
}

const MessageCard = memo(function MessageCard({
  message,
  msgIndex,
  rawMessageIndex,
  highlighted,
  turnSelected,
  isTurnSummary,
  turnChangeCount,
  turnNumber,
  turnProcessItems,
  turnThinkingChars,
  turnToolCount,
  turnStepCount,
  showTools,
  workspacePath,
  isEditing,
  isTurnRunning,
  canRewrite,
  onOpenFile,
  onSelectMessage,
  onOpenTurnChanges,
  onStartEdit,
  onCancelEdit,
  onSubmitRewrite,
  onNotify,
}: {
  message: SessionMessage;
  msgIndex: number;
  rawMessageIndex: number | null;
  highlighted?: boolean;
  turnSelected?: boolean;
  isTurnSummary?: boolean;
  turnChangeCount: number;
  turnNumber: number | null;
  turnProcessItems: TurnProcessItem[];
  turnThinkingChars: number;
  turnToolCount: number;
  turnStepCount: number;
  showTools: boolean;
  workspacePath: string | null;
  isEditing: boolean;
  isTurnRunning: boolean;
  canRewrite: boolean;
  onOpenFile: (target: FilePreviewTarget) => void;
  onSelectMessage: (idx: number, role: SessionMessage["role"]) => void;
  onOpenTurnChanges: (turnNumber: number) => void;
  onStartEdit: () => void;
  onCancelEdit: () => void;
  onSubmitRewrite: (
    rawMessageIndex: number,
    prompt: string,
    attachments?: FileAttachment[]
  ) => void;
  onNotify: (msg: string) => void;
}) {
  const { locale, t } = useI18n();
  const [showTurnProcess, setShowTurnProcess] = useState(false);
  const [copied, setCopied] = useState(false);
  const [draftText, setDraftText] = useState("");
  const editTextareaRef = useRef<HTMLTextAreaElement>(null);
  const composingRef = useRef(false);
  const lastCompositionEndRef = useRef(0);

  const isUser = message.role === "user";
  const isTool = message.role === "tool";
  const isAssistant = !isUser && !isTool;

  const userRawText = useMemo(() => {
    if (!isUser) return "";
    return message.blocks
      .filter((b): b is Extract<ContentBlock, { type: "text" }> => b.type === "text")
      .map((b) => b.text)
      .join("\n\n");
  }, [isUser, message.blocks]);

  const parsedUser = useMemo(
    () => (isUser ? parsePromptAttachments(userRawText) : { paths: [], text: "" }),
    [isUser, userRawText]
  );

  useEffect(() => {
    if (isEditing) {
      setDraftText(parsedUser.text || userRawText);
      requestAnimationFrame(() => {
        const el = editTextareaRef.current;
        if (el) {
          el.focus();
          el.setSelectionRange(el.value.length, el.value.length);
        }
      });
    }
  }, [isEditing, parsedUser.text, userRawText]);

  const hasProcessDrawer =
    !showTools && Boolean(isTurnSummary) && turnProcessItems.length > 0;

  const visibleBlocks = message.blocks.filter(
    (block) =>
      showTools ||
      (block.type !== "tool_call" &&
        block.type !== "tool_result" &&
        !(hasProcessDrawer && block.type === "thinking"))
  );
  const hasVisibleText = visibleBlocks.some(
    (block) => block.type === "text" && block.text.trim().length > 0
  );

  const copyText = useMemo(() => {
    if (isUser) {
      return (parsedUser.text || userRawText).trim();
    }
    return visibleBlocks
      .filter((b): b is Extract<ContentBlock, { type: "text" }> => b.type === "text")
      .map((b) => b.text)
      .join("\n\n")
      .trim();
  }, [isUser, parsedUser.text, userRawText, visibleBlocks]);

  const handleCopy = async (e: React.MouseEvent) => {
    e.stopPropagation();
    if (!copyText) return;
    try {
      await navigator.clipboard.writeText(copyText);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch (err) {
      onNotify(String(err));
    }
  };

  const handleConfirmRewrite = () => {
    if (rawMessageIndex === null) return;
    const trimmed = draftText.trim();
    if (!trimmed) return;
    const attachmentStubs: FileAttachment[] = parsedUser.paths.map((p) => ({
      path: p,
      name: pathBasename(p),
      size: 0,
      isImage: false,
    }));
    const composed = buildPromptWithAttachments(trimmed, attachmentStubs);
    onSubmitRewrite(
      rawMessageIndex,
      composed,
      attachmentStubs.length > 0 ? attachmentStubs : undefined
    );
  };

  const processMetaParts = useMemo(() => {
    const parts: string[] = [];
    if (turnToolCount > 0) {
      parts.push(t("conv.thinkingProcessTools", { count: turnToolCount }));
    } else if (turnStepCount > 0) {
      parts.push(t("conv.thinkingProcessSteps", { count: turnStepCount }));
    }
    if (turnThinkingChars > 0) {
      parts.push(t("conv.thinkingChars", { count: turnThinkingChars }));
    }
    return parts.join(" · ");
  }, [turnToolCount, turnStepCount, turnThinkingChars, t]);

  const timestampStr = message.timestamp
    ? formatTimestamp(message.timestamp, locale)
    : "";

  return (
    <div className={`flex w-full ${isUser ? "justify-end" : "justify-start"}`}>
      <div
        className={`group/msg relative min-w-0 ${
          isEditing
            ? "w-full max-w-2xl"
            : isUser
            ? "w-fit max-w-full"
            : "w-full"
        }`}
      >
        <div
          onClick={(e) => {
            if (isEditing) return;
            const sel = window.getSelection();
            if (sel && sel.toString().length > 0) return;
            const targetEl = e.target as HTMLElement | null;
            if (targetEl?.closest("a, button, input, textarea, select")) return;
            onSelectMessage(msgIndex, message.role);
          }}
          className={`rounded-2xl border px-4 py-3 transition ${
            isUser ? "rounded-tr-sm" : "rounded-tl-sm"
          } ${isAssistant ? "cursor-pointer" : ""} ${
            isEditing
              ? "msg-user-card border-indigo-400/70 ring-1 ring-indigo-500/30"
              : highlighted
              ? "border-amber-400 ring-2 ring-amber-400/35 bg-amber-950/15"
              : turnSelected
              ? "msg-card-selected border-indigo-400/70 ring-1 ring-indigo-500/30"
              : isUser
              ? "msg-user-card border-indigo-500/25"
              : isTool
              ? "msg-tool-card border-zinc-800/60"
              : "msg-card border-zinc-800/80 hover:border-zinc-700"
          }`}
        >
          {!isUser && (
            <div className="mb-2 flex items-center justify-between gap-3 text-caption text-zinc-400">
              <div className="flex min-w-0 items-center gap-2">
                {isTool ? (
                  <Wrench className="h-3.5 w-3.5 shrink-0 text-zinc-400" />
                ) : (
                  <Bot className="h-3.5 w-3.5 shrink-0 text-emerald-400" />
                )}
                <span className="font-semibold text-zinc-200">
                  {isTool ? t("conv.roleTool") : "Assistant"}
                </span>
                {message.model && (
                  <span
                    title={message.model}
                    className="max-w-[180px] truncate rounded bg-zinc-800/80 px-1.5 py-0.5 font-mono text-micro text-zinc-400"
                  >
                    {message.model}
                  </span>
                )}
              </div>
              <div className="flex shrink-0 items-center gap-2 text-zinc-500">
                {isTurnSummary && turnNumber !== null && turnChangeCount > 0 && (
                  <Tooltip content={t("conv.turnChangesTooltip")} side="top">
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        onOpenTurnChanges(turnNumber);
                      }}
                      className={`inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 text-micro font-medium transition ${
                        turnSelected
                          ? "border-indigo-500/50 bg-indigo-500/20 text-indigo-200"
                          : "border-zinc-700/80 bg-zinc-800/70 text-zinc-300 hover:border-indigo-500/40 hover:bg-indigo-500/15 hover:text-indigo-200"
                      }`}
                    >
                      <FileDiff className="h-3 w-3" />
                      <span>
                        {t("conv.turnChangesBadge", { count: turnChangeCount })}
                      </span>
                    </button>
                  </Tooltip>
                )}
                {message.usage && totalTokens(message.usage) > 0 && (
                  <span className="font-mono text-micro">
                    {formatTokens(totalTokens(message.usage))} tok
                  </span>
                )}
              </div>
            </div>
          )}

          {isUser && isEditing ? (
            <div className="space-y-2.5">
              {parsedUser.paths.length > 0 && (
                <MessageAttachmentList
                  paths={parsedUser.paths}
                  onOpenFile={onOpenFile}
                />
              )}
              <textarea
                ref={editTextareaRef}
                value={draftText}
                onChange={(e) => setDraftText(e.target.value)}
                onCompositionStart={() => {
                  composingRef.current = true;
                }}
                onCompositionEnd={() => {
                  composingRef.current = false;
                  lastCompositionEndRef.current = performance.now();
                }}
                onKeyDown={(e) => {
                  const imeActive = isImeComposingKeyEvent(
                    e,
                    composingRef.current,
                    lastCompositionEndRef.current
                  );
                  if (e.key === "Escape" && !imeActive) {
                    e.preventDefault();
                    onCancelEdit();
                    return;
                  }
                  if (
                    (e.metaKey || e.ctrlKey) &&
                    e.key === "Enter" &&
                    !imeActive
                  ) {
                    e.preventDefault();
                    handleConfirmRewrite();
                  }
                }}
                rows={Math.min(10, Math.max(3, draftText.split("\n").length + 1))}
                placeholder={t("conv.rewritePlaceholder")}
                style={{ fontSize: "var(--hub-font-size)" }}
                className="w-full resize-y rounded-lg border border-zinc-700/80 bg-zinc-950/80 px-3 py-2 leading-relaxed text-zinc-100 placeholder-zinc-500 outline-none focus:border-indigo-500/70"
              />
              <div className="flex flex-wrap items-center justify-between gap-2 text-micro text-zinc-400">
                <span>{t("conv.rewriteHint")}</span>
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={onCancelEdit}
                    className="rounded-lg border border-zinc-700/80 bg-zinc-800/70 px-2.5 py-1 text-xs font-medium text-zinc-300 transition hover:bg-zinc-700 hover:text-zinc-100"
                  >
                    {t("common.cancel")}
                  </button>
                  <button
                    type="button"
                    disabled={!draftText.trim() || isTurnRunning}
                    onClick={handleConfirmRewrite}
                    className="rounded-lg bg-indigo-500 px-3 py-1 text-xs font-medium text-white transition hover:bg-indigo-400 disabled:cursor-not-allowed disabled:opacity-45"
                  >
                    {t("conv.rewriteSubmit")}
                  </button>
                </div>
              </div>
            </div>
          ) : (
            <div className="min-w-0 space-y-2.5">
              {/* Single collapsed-by-default disclosure bar for intermediate thinking, commentary, and tool steps */}
              {hasProcessDrawer && (
                <div className="rounded-lg border border-zinc-800/80 bg-zinc-950/60">
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      setShowTurnProcess((v) => !v);
                    }}
                    className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-caption text-zinc-400 transition hover:text-zinc-200"
                  >
                    {showTurnProcess ? (
                      <ChevronDown className="h-3.5 w-3.5 shrink-0" />
                    ) : (
                      <ChevronRight className="h-3.5 w-3.5 shrink-0" />
                    )}
                    <Brain className="h-3.5 w-3.5 shrink-0 text-purple-400" />
                    <span>{t("conv.thinkingProcessLabel")}</span>
                    {processMetaParts && (
                      <span className="ml-auto shrink-0 font-mono text-micro text-zinc-500">
                        {processMetaParts}
                      </span>
                    )}
                  </button>
                  {showTurnProcess && (
                    <div className="space-y-2 border-t border-zinc-800/70 px-3 py-2.5">
                      {turnProcessItems.map((item, idx) => {
                        if (item.kind === "thinking") {
                          return (
                            <pre
                              key={`proc-${idx}`}
                              className="max-h-80 overflow-auto rounded-md border border-purple-500/20 bg-purple-950/10 px-2.5 py-2 font-mono text-caption leading-relaxed whitespace-pre-wrap text-zinc-400"
                            >
                              {item.text}
                            </pre>
                          );
                        }
                        if (item.kind === "commentary") {
                          return (
                            <div
                              key={`proc-${idx}`}
                              className="rounded-md border border-zinc-800/70 bg-zinc-900/50 px-2.5 py-1.5 text-caption text-zinc-400"
                            >
                              <MarkdownRenderer
                                content={item.text}
                                workspacePath={workspacePath}
                                onOpenFile={onOpenFile}
                              />
                            </div>
                          );
                        }
                        return (
                          <BlockView
                            key={`proc-${idx}`}
                            block={item.block}
                            workspacePath={workspacePath}
                            onOpenFile={onOpenFile}
                          />
                        );
                      })}
                    </div>
                  )}
                </div>
              )}
              {!hasVisibleText && hasProcessDrawer && !showTurnProcess && (
                <div className="text-caption text-zinc-500">
                  {t("conv.turnRuntimeOnly", { count: turnStepCount })}
                </div>
              )}
              {visibleBlocks.map((block, idx) => {
                if (isUser && block.type === "text") {
                  const parsed = parsePromptAttachments(block.text);
                  if (parsed.paths.length > 0) {
                    return (
                      <div key={idx}>
                        <MessageAttachmentList
                          paths={parsed.paths}
                          onOpenFile={onOpenFile}
                        />
                        {parsed.text && (
                          <MarkdownRenderer
                            content={parsed.text}
                            workspacePath={workspacePath}
                            onOpenFile={onOpenFile}
                          />
                        )}
                      </div>
                    );
                  }
                }
                return (
                  <BlockView
                    key={idx}
                    block={block}
                    workspacePath={workspacePath}
                    onOpenFile={onOpenFile}
                  />
                );
              })}
            </div>
          )}
        </div>

        {/* Hover action bar: timestamp ALWAYS on inner side, action buttons ALWAYS on outer side */}
        {!isEditing && (copyText || timestampStr || (isUser && canRewrite)) && (
          <div
            className={`pointer-events-none absolute top-full z-10 flex items-center gap-1.5 pt-1.5 whitespace-nowrap select-none opacity-0 transition-opacity duration-150 group-hover/msg:pointer-events-auto group-hover/msg:opacity-100 focus-within:pointer-events-auto focus-within:opacity-100 ${
              isUser ? "right-0.5" : "left-0.5"
            }`}
          >
            {isUser ? (
              <>
                {timestampStr && (
                  <span className="px-1 text-micro tabular-nums text-zinc-500">
                    {timestampStr}
                  </span>
                )}
                {copyText && (
                  <Tooltip content={copied ? t("conv.copiedBlock") : t("conv.copyMessage")} side="bottom">
                    <button
                      type="button"
                      onClick={(e) => void handleCopy(e)}
                      aria-label={t("conv.copyMessage")}
                      className="inline-flex h-5 w-5 items-center justify-center rounded-md text-zinc-500 transition hover:bg-zinc-800/80 hover:text-zinc-200"
                    >
                      {copied ? (
                        <Check className="h-3 w-3 text-emerald-400" />
                      ) : (
                        <Copy className="h-3 w-3" />
                      )}
                    </button>
                  </Tooltip>
                )}
                {canRewrite && (
                  <Tooltip content={t("conv.editMessage")} side="bottom">
                    <button
                      type="button"
                      disabled={isTurnRunning}
                      onClick={(e) => {
                        e.stopPropagation();
                        onStartEdit();
                      }}
                      aria-label={t("conv.editMessage")}
                      className="inline-flex h-5 w-5 items-center justify-center rounded-md text-zinc-500 transition hover:bg-zinc-800/80 hover:text-zinc-200 disabled:cursor-not-allowed disabled:opacity-40"
                    >
                      <Pencil className="h-3 w-3" />
                    </button>
                  </Tooltip>
                )}
              </>
            ) : (
              <>
                {copyText && (
                  <Tooltip content={copied ? t("conv.copiedBlock") : t("conv.copyMessage")} side="bottom">
                    <button
                      type="button"
                      onClick={(e) => void handleCopy(e)}
                      aria-label={t("conv.copyMessage")}
                      className="inline-flex h-5 w-5 items-center justify-center rounded-md text-zinc-500 transition hover:bg-zinc-800/80 hover:text-zinc-200"
                    >
                      {copied ? (
                        <Check className="h-3 w-3 text-emerald-400" />
                      ) : (
                        <Copy className="h-3 w-3" />
                      )}
                    </button>
                  </Tooltip>
                )}
                {timestampStr && (
                  <span className="px-1 text-micro tabular-nums text-zinc-500">
                    {timestampStr}
                  </span>
                )}
              </>
            )}
          </div>
        )}
      </div>
    </div>
  );
});

function BlockView({
  block,
  workspacePath,
  onOpenFile,
}: {
  block: ContentBlock;
  workspacePath: string | null;
  onOpenFile: (target: FilePreviewTarget) => void;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);

  if (block.type === "text") {
    return (
      <MarkdownRenderer
        content={block.text}
        workspacePath={workspacePath}
        onOpenFile={onOpenFile}
      />
    );
  }

  if (block.type === "thinking") {
    return (
      <div className="rounded-lg border border-zinc-800/80 bg-zinc-950/70">
        <button
          onClick={() => setOpen(!open)}
          className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-caption text-zinc-400 hover:text-zinc-200"
        >
          {open ? (
            <ChevronDown className="h-3.5 w-3.5" />
          ) : (
            <ChevronRight className="h-3.5 w-3.5" />
          )}
          <Brain className="h-3.5 w-3.5 text-purple-400" />
          <span>{t("conv.thinkingLabel")}</span>
          <span className="ml-auto text-micro text-zinc-600">
            {t("conv.thinkingChars", { count: block.text.length })}
          </span>
        </button>
        {open && (
          <pre className="max-h-96 overflow-auto border-t border-zinc-800/70 px-3 py-2.5 font-mono text-caption leading-relaxed whitespace-pre-wrap text-zinc-400">
            {block.text}
          </pre>
        )}
      </div>
    );
  }

  if (block.type === "tool_call") {
    return (
      <div className="rounded-lg border border-zinc-800/80 bg-zinc-950/70">
        <button
          onClick={() => setOpen(!open)}
          className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-caption text-zinc-300 hover:text-zinc-100"
        >
          {open ? (
            <ChevronDown className="h-3.5 w-3.5 text-zinc-500" />
          ) : (
            <ChevronRight className="h-3.5 w-3.5 text-zinc-500" />
          )}
          <Wrench className="h-3.5 w-3.5 text-amber-400" />
          <span className="font-mono font-medium">{block.name}</span>
          <span className="ml-auto text-micro text-zinc-500">
            {t("conv.toolCallLabel")}
          </span>
        </button>
        {open && (
          <pre className="max-h-80 overflow-auto border-t border-zinc-800/70 px-3 py-2.5 font-mono text-caption leading-relaxed whitespace-pre-wrap text-zinc-300">
            {block.arguments || "{}"}
          </pre>
        )}
      </div>
    );
  }

  const preview = block.output.slice(0, 120).replace(/\s+/g, " ");
  return (
    <div
      className={`rounded-lg border ${
        block.is_error
          ? "border-rose-500/30 bg-rose-950/20"
          : "border-zinc-800/70 bg-zinc-950/60"
      }`}
    >
      <button
        onClick={() => setOpen(!open)}
        className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-caption text-zinc-400 hover:text-zinc-200"
      >
        {open ? (
          <ChevronDown className="h-3.5 w-3.5 shrink-0" />
        ) : (
          <ChevronRight className="h-3.5 w-3.5 shrink-0" />
        )}
        <span className={block.is_error ? "text-rose-400" : "text-zinc-300"}>
          {block.is_error
            ? t("conv.toolResultError")
            : t("conv.toolResultSuccess")}
        </span>
        {!open && (
          <span className="truncate font-mono text-micro text-zinc-500">
            {preview}
          </span>
        )}
      </button>
      {open && (
        <pre className="max-h-96 overflow-auto border-t border-zinc-800/70 px-3 py-2.5 font-mono text-caption leading-relaxed whitespace-pre-wrap text-zinc-300">
          {block.output}
        </pre>
      )}
    </div>
  );
}
