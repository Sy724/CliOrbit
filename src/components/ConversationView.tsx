import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import {
  ArrowDown,
  ArrowRightLeft,
  ArrowUp,
  Bot,
  Brain,
  Check,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Copy,
  Download,
  FileCode2,
  FileDiff,
  FolderOpen,
  GitBranch,
  Pin,
  Plus,
  Search,
  Terminal,
  User,
  Wrench,
  X,
} from "lucide-react";
import {
  api,
  formatTimestamp,
  formatTokens,
  SOURCE_META,
  totalTokens,
} from "../api";
import { useI18n } from "../i18n";
import { Tooltip } from "./Tooltip";
import type {
  ActiveChatTurn,
  CliSource,
  ContentBlock,
  ExecutionMode,
  PromptTemplate,
  ReasoningEffort,
  SessionDetail,
  SessionMessage,
  TerminalApp,
} from "../types";
import { ChatComposer } from "./ChatComposer";
import {
  MarkdownRenderer,
  type FilePreviewTarget,
} from "./MarkdownRenderer";
import { StreamingTurnCard } from "./StreamingTurnCard";
import { TurnMinimap, type TurnNode } from "./TurnMinimap";
import { WorkspaceDrawer, type DrawerTab } from "./WorkspaceDrawer";
import {
  analyzeConversationTurns,
  inferProjectRoot,
} from "../turnChanges";
import { handleTitlebarMouseDown } from "../windowDrag";

interface ConversationViewProps {
  detail: SessionDetail | null;
  activeTurn: ActiveChatTurn | null;
  composeTarget: { source: CliSource; workspacePath: string } | null;
  loading: boolean;
  selectedModel: string;
  executionMode: ExecutionMode;
  reasoningEffort: ReasoningEffort;
  terminalApp: TerminalApp;
  promptTemplates: PromptTemplate[];
  drawerWidth: number;
  drawerPreviewWidth: number;
  drawerTreeWidth: number;
  onChangeDrawerWidth: (width: number) => void;
  onChangeDrawerPreviewWidth: (width: number) => void;
  onChangeDrawerTreeWidth: (width: number) => void;
  onChangeModel: (model: string) => void;
  onChangeMode: (mode: ExecutionMode) => void;
  onChangeEffort: (effort: ReasoningEffort) => void;
  onSendFollowUp: (prompt: string) => void;
  onStartComposedChat: (prompt: string) => void;
  onCancelTurn: (runId: string) => void;
  onRetryTurn: (turn: ActiveChatTurn) => void;
  onDismissTurn: (turnKey: string) => void;
  onTogglePin: (sessionId: string) => void;
  onOpenNewChat: () => void;
  onOpenHandoff: (sessionId: string) => void;
  onNotify: (msg: string) => void;
}

export function ConversationView({
  detail,
  activeTurn,
  composeTarget,
  loading,
  selectedModel,
  executionMode,
  reasoningEffort,
  terminalApp,
  promptTemplates,
  drawerWidth,
  drawerPreviewWidth,
  drawerTreeWidth,
  onChangeDrawerWidth,
  onChangeDrawerPreviewWidth,
  onChangeDrawerTreeWidth,
  onChangeModel,
  onChangeMode,
  onChangeEffort,
  onSendFollowUp,
  onStartComposedChat,
  onCancelTurn,
  onRetryTurn,
  onDismissTurn,
  onTogglePin,
  onOpenNewChat,
  onOpenHandoff,
  onNotify,
}: ConversationViewProps) {
  const { t } = useI18n();
  const [showTools, setShowTools] = useState(true);
  const [copiedCmd, setCopiedCmd] = useState(false);
  const [exporting, setExporting] = useState(false);

  // Right utility drawer (Files / Git) & inline file preview target
  const [drawerTab, setDrawerTab] = useState<DrawerTab | null>(null);
  const [focusTurnChangesTick, setFocusTurnChangesTick] = useState(0);
  const [previewTarget, setPreviewTarget] = useState<FilePreviewTarget | null>(
    null
  );

  // In-session Cmd+F search
  const [showFind, setShowFind] = useState(false);
  const [findQuery, setFindQuery] = useState("");
  const [findCursor, setFindCursor] = useState(0);
  const findInputRef = useRef<HTMLInputElement>(null);

  // Temporarily highlighted message & selected turn for right drawer "本会话改动"
  const [jumpedIndex, setJumpedIndex] = useState<number | null>(null);
  const [selectedTurnNumber, setSelectedTurnNumber] = useState<number | null>(
    null
  );
  const jumpTimerRef = useRef<number | null>(null);

  const scrollParentRef = useRef<HTMLDivElement>(null);
  const autoScrolledSessionRef = useRef<string | null>(null);

  // Reset find query & file preview when switching sessions
  useEffect(() => {
    setFindQuery("");
    setFindCursor(0);
    setPreviewTarget(null);
    setJumpedIndex(null);
    setSelectedTurnNumber(null);
  }, [detail?.summary.id]);

  const handleOpenFileInDrawer = useCallback((target: FilePreviewTarget) => {
    setDrawerTab("files");
    setPreviewTarget(target);
  }, []);

  // Cmd+F shortcut for in-session search
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "f" && detail) {
        e.preventDefault();
        setShowFind(true);
        setTimeout(() => findInputRef.current?.focus(), 0);
      } else if (e.key === "Escape" && showFind) {
        setShowFind(false);
        setFindQuery("");
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [detail, showFind]);

  const visibleMessages = useMemo(() => {
    if (!detail) return [];
    return showTools
      ? detail.messages
      : detail.messages.filter((m) => m.role !== "tool");
  }, [detail, showTools]);

  // Infer actual project root when workspacePath is empty (e.g. MiHome -> cli-session-hub)
  const inferredProjectRoot = useMemo(() => {
    if (!detail) return null;
    return inferProjectRoot(detail.touchedFiles, detail.summary.workspacePath);
  }, [detail]);

  // Analyze per-turn file changes & diffs across the conversation
  const conversationTurns = useMemo(() => {
    if (!detail) return [];
    return analyzeConversationTurns(visibleMessages, inferredProjectRoot);
  }, [detail, visibleMessages, inferredProjectRoot]);

  // Map message index -> ConversationTurn for instant click linkage
  const turnByMsgIndex = useMemo(() => {
    const map = new Map<number, (typeof conversationTurns)[number]>();
    for (const t of conversationTurns) {
      for (let i = t.startIndex; i <= t.endIndex; i++) {
        map.set(i, t);
      }
    }
    return map;
  }, [conversationTurns]);

  // Identify the final Assistant text-bearing summary message index for each turn
  const summaryMsgIndices = useMemo(() => {
    const set = new Set<number>();
    for (const t of conversationTurns) {
      let lastAssistantTextIdx: number | null = null;
      for (let i = t.startIndex; i <= t.endIndex; i++) {
        const m = visibleMessages[i];
        if (
          m &&
          m.role === "assistant" &&
          m.blocks.some((b) => b.type === "text" && b.text.trim().length > 0)
        ) {
          lastAssistantTextIdx = i;
        }
      }
      if (lastAssistantTextIdx !== null) {
        set.add(lastAssistantTextIdx);
      }
    }
    return set;
  }, [conversationTurns, visibleMessages]);

  // Extract user prompt turn nodes for the left minimap rail
  const turnNodes = useMemo<TurnNode[]>(() => {
    return conversationTurns.map((t) => ({
      turnNumber: t.turnNumber,
      messageIndex: t.startIndex,
      messageId: visibleMessages[t.startIndex]?.id ?? `turn-${t.turnNumber}`,
      preview:
        t.userPrompt.length > 200
          ? `${t.userPrompt.slice(0, 200)}…`
          : t.userPrompt,
      timestamp: t.timestamp,
    }));
  }, [conversationTurns, visibleMessages]);

  // Compute message indices matching Cmd+F query
  const matchedIndices = useMemo(() => {
    const q = findQuery.trim().toLowerCase();
    if (!q) return [];
    const hits: number[] = [];
    visibleMessages.forEach((msg, idx) => {
      const hit = msg.blocks.some((b) => {
        if (b.type === "text" || b.type === "thinking") {
          return b.text.toLowerCase().includes(q);
        }
        if (b.type === "tool_call") {
          return (
            b.name.toLowerCase().includes(q) ||
            b.arguments.toLowerCase().includes(q)
          );
        }
        return b.output.toLowerCase().includes(q);
      });
      if (hit) hits.push(idx);
    });
    return hits;
  }, [visibleMessages, findQuery]);

  const activeMatchIndex =
    matchedIndices.length > 0
      ? matchedIndices[findCursor % matchedIndices.length]
      : null;

  const totalCount = visibleMessages.length + (activeTurn ? 1 : 0);

  const virtualizer = useVirtualizer({
    count: totalCount,
    getScrollElement: () => scrollParentRef.current,
    estimateSize: () => 180,
    overscan: 6,
  });

  // Jump virtualizer to matched message when Cmd+F cursor changes
  useEffect(() => {
    if (activeMatchIndex !== null) {
      virtualizer.scrollToIndex(activeMatchIndex, { align: "center" });
    }
  }, [activeMatchIndex, findCursor, virtualizer]);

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
  }, [detail?.summary.id, totalCount, virtualizer]);

  // Scroll to bottom while streaming
  useEffect(() => {
    if (activeTurn && totalCount > 0) {
      const el = scrollParentRef.current;
      if (el) {
        el.scrollTop = el.scrollHeight;
      }
    }
  }, [activeTurn?.text, activeTurn?.tools.length, activeTurn?.status, totalCount]);

  const handleJumpToTurn = useCallback(
    (node: TurnNode) => {
      virtualizer.scrollToIndex(node.messageIndex, { align: "start" });
      setSelectedTurnNumber(node.turnNumber);
      setJumpedIndex(node.messageIndex);
      if (jumpTimerRef.current) window.clearTimeout(jumpTimerRef.current);
      jumpTimerRef.current = window.setTimeout(() => {
        setJumpedIndex((cur) => (cur === node.messageIndex ? null : cur));
      }, 1500);
    },
    [virtualizer]
  );

  const handleSelectTurnFromDrawer = useCallback(
    (turnNumber: number) => {
      setSelectedTurnNumber(turnNumber);
      const t = conversationTurns.find((x) => x.turnNumber === turnNumber);
      if (t) {
        virtualizer.scrollToIndex(t.startIndex, { align: "start" });
      }
    },
    [conversationTurns, virtualizer]
  );

  const openTurnChangesInDrawer = useCallback((turnNumber: number) => {
    setSelectedTurnNumber(turnNumber);
    setDrawerTab("files");
    setFocusTurnChangesTick((n) => n + 1);
  }, []);

  const handleMessageClick = useCallback(
    (msgIndex: number, role: SessionMessage["role"]) => {
      const turn = turnByMsgIndex.get(msgIndex);
      if (!turn) return;
      if (role === "assistant") {
        // Clicking an Assistant reply / summary directly opens "文件 -> 本会话改动 -> 当前轮次"
        openTurnChangesInDrawer(turn.turnNumber);
      } else {
        setSelectedTurnNumber(turn.turnNumber);
        if (drawerTab === "files") {
          setFocusTurnChangesTick((n) => n + 1);
        }
      }
    },
    [turnByMsgIndex, drawerTab, openTurnChangesInDrawer]
  );

  const virtualItems = virtualizer.getVirtualItems();
  const currentTopIndex = virtualItems[0]?.index ?? 0;

  const scrollToTop = () => {
    if (totalCount > 0) {
      virtualizer.scrollToIndex(0, { align: "start" });
    }
  };

  const scrollToBottom = () => {
    if (totalCount > 0) {
      virtualizer.scrollToIndex(totalCount - 1, { align: "end" });
      setTimeout(() => {
        const el = scrollParentRef.current;
        if (el) el.scrollTop = el.scrollHeight;
      }, 60);
    }
  };

  if (loading && !activeTurn) {
    return (
      <main className="flex flex-1 flex-col bg-zinc-950">
        <div
          data-tauri-drag-region
          onMouseDown={handleTitlebarMouseDown}
          className="h-12 shrink-0"
        />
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
      <div className="flex h-full min-w-0 flex-1 overflow-hidden">
        <main className="flex h-full min-w-0 flex-1 flex-col bg-zinc-950">
          <header
            data-tauri-drag-region
            onMouseDown={handleTitlebarMouseDown}
            className="flex h-12 shrink-0 items-center justify-between border-b border-zinc-800/80 px-5"
          >
            <div data-tauri-drag-region className="flex min-w-0 items-center gap-2">
              <span
                className={`inline-flex shrink-0 items-center rounded border px-1.5 py-0.5 text-[10px] font-semibold ${meta.badgeClass}`}
              >
                {meta.label}
              </span>
              <h1 className="truncate text-sm font-semibold text-zinc-100">
                {t("conv.newChat")}
              </h1>
              {activeTurn.workspacePath && (
                <span className="truncate font-mono text-[11px] text-zinc-500">
                  {activeTurn.workspacePath}
                </span>
              )}
            </div>
          </header>

          <div ref={scrollParentRef} className="flex-1 overflow-y-auto px-6 py-5">
            <div className="mx-auto max-w-4xl">
              <StreamingTurnCard
                turn={activeTurn}
                onRetry={onRetryTurn}
                onDismiss={onDismissTurn}
                onOpenFile={handleOpenFileInDrawer}
              />
            </div>
          </div>

          <ChatComposer
            source={activeTurn.source}
            model={selectedModel}
            executionMode={executionMode}
            reasoningEffort={reasoningEffort}
            promptTemplates={promptTemplates}
            isRunning={activeTurn.status === "running"}
            disabled={activeTurn.status === "running"}
            onChangeModel={onChangeModel}
            onChangeMode={onChangeMode}
            onChangeEffort={onChangeEffort}
            onSend={onSendFollowUp}
            onCancel={() => onCancelTurn(activeTurn.runId)}
          />
        </main>

        {drawerTab && (
          <WorkspaceDrawer
            tab={drawerTab}
            workspacePath={activeTurn.workspacePath}
            inferredProjectRoot={activeTurn.workspacePath}
            touchedFiles={[]}
            turns={[]}
            selectedTurnNumber={null}
            previewTarget={previewTarget}
            drawerWidth={drawerWidth}
            drawerPreviewWidth={drawerPreviewWidth}
            drawerTreeWidth={drawerTreeWidth}
            onChangeDrawerWidth={onChangeDrawerWidth}
            onChangeDrawerPreviewWidth={onChangeDrawerPreviewWidth}
            onChangeDrawerTreeWidth={onChangeDrawerTreeWidth}
            onSelectTurn={() => {}}
            onChangeTab={setDrawerTab}
            onSelectPreview={setPreviewTarget}
            onClose={() => {
              setDrawerTab(null);
              setPreviewTarget(null);
            }}
            onNotify={onNotify}
          />
        )}
      </div>
    );
  }

  if (!detail && composeTarget) {
    const meta = SOURCE_META[composeTarget.source];
    const wsName =
      composeTarget.workspacePath.split("/").filter(Boolean).pop() ??
      composeTarget.workspacePath;
    const toggleComposeDrawer = (tab: DrawerTab) => {
      setDrawerTab((cur) => (cur === tab ? null : tab));
    };

    return (
      <div className="flex h-full min-w-0 flex-1 overflow-hidden">
        <main className="flex h-full min-w-0 flex-1 flex-col bg-zinc-950">
          <header
            data-tauri-drag-region
            onMouseDown={handleTitlebarMouseDown}
            className="flex h-12 shrink-0 items-center justify-between border-b border-zinc-800/80 px-5"
          >
            <div data-tauri-drag-region className="flex min-w-0 items-center gap-2">
              <span
                className={`inline-flex shrink-0 items-center rounded border px-1.5 py-0.5 text-[10px] font-semibold ${meta.badgeClass}`}
              >
                {meta.label}
              </span>
              <h1 className="truncate text-sm font-semibold text-zinc-100">
                {t("conv.composeTitle", { workspace: wsName })}
              </h1>
              <span
                title={composeTarget.workspacePath}
                className="hidden truncate font-mono text-[11px] text-zinc-500 xl:inline"
              >
                {composeTarget.workspacePath}
              </span>
            </div>

            <div className="flex shrink-0 items-center gap-1.5">
              <Tooltip content={t("conv.btnFilesComposeTooltip")}>
                <button
                  onClick={() => toggleComposeDrawer("files")}
                  className={`inline-flex items-center gap-1 rounded-md border px-2 py-1 text-[11px] transition ${
                    drawerTab === "files"
                      ? "border-indigo-500/50 bg-indigo-500/20 text-indigo-200"
                      : "border-zinc-800 bg-zinc-900 text-zinc-300 hover:bg-zinc-800"
                  }`}
                >
                  <FileCode2 className="h-3 w-3" />
                  {t("conv.btnFiles")}
                </button>
              </Tooltip>
              <Tooltip content={t("conv.btnGitTooltip")}>
                <button
                  onClick={() => toggleComposeDrawer("git")}
                  className={`inline-flex items-center gap-1 rounded-md border px-2 py-1 text-[11px] transition ${
                    drawerTab === "git"
                      ? "border-indigo-500/50 bg-indigo-500/20 text-indigo-200"
                      : "border-zinc-800 bg-zinc-900 text-zinc-300 hover:bg-zinc-800"
                  }`}
                >
                  <GitBranch className="h-3 w-3" />
                  {t("conv.btnGit")}
                </button>
              </Tooltip>
            </div>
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
            <p className="max-w-md truncate font-mono text-[11.5px] text-zinc-500">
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
          />
        </main>

        {drawerTab && (
          <WorkspaceDrawer
            tab={drawerTab}
            workspacePath={composeTarget.workspacePath}
            inferredProjectRoot={composeTarget.workspacePath}
            touchedFiles={[]}
            turns={[]}
            selectedTurnNumber={null}
            previewTarget={previewTarget}
            drawerWidth={drawerWidth}
            drawerPreviewWidth={drawerPreviewWidth}
            drawerTreeWidth={drawerTreeWidth}
            onChangeDrawerWidth={onChangeDrawerWidth}
            onChangeDrawerPreviewWidth={onChangeDrawerPreviewWidth}
            onChangeDrawerTreeWidth={onChangeDrawerTreeWidth}
            onSelectTurn={() => {}}
            onChangeTab={setDrawerTab}
            onSelectPreview={setPreviewTarget}
            onClose={() => {
              setDrawerTab(null);
              setPreviewTarget(null);
            }}
            onNotify={onNotify}
          />
        )}
      </div>
    );
  }

  if (!detail) {
    return (
      <main className="flex flex-1 flex-col bg-zinc-950 text-zinc-500">
        <div
          data-tauri-drag-region
          onMouseDown={handleTitlebarMouseDown}
          className="h-12 shrink-0"
        />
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

  const { summary, messages, resumeCommand, touchedFiles } = detail;
  const meta = SOURCE_META[summary.source];
  const tokTotal = totalTokens(summary.usage);

  const toggleDrawer = (tab: DrawerTab) => {
    setDrawerTab((cur) => (cur === tab ? null : tab));
  };

  const handleCopyResume = async () => {
    if (!resumeCommand) return;
    await navigator.clipboard.writeText(resumeCommand);
    setCopiedCmd(true);
    setTimeout(() => setCopiedCmd(false), 1800);
  };

  const handleOpenTerminal = async () => {
    if (!resumeCommand) return;
    try {
      await api.openInTerminal(resumeCommand, terminalApp);
    } catch (e) {
      onNotify(t("conv.notifyTerminalFail", { err: String(e) }));
    }
  };

  const handleRevealFile = async () => {
    try {
      await api.revealInFinder(summary.filePath);
    } catch (e) {
      onNotify(t("conv.notifyRevealFail", { err: String(e) }));
    }
  };

  const handleExportMarkdown = async () => {
    setExporting(true);
    try {
      const savedPath = await api.exportSessionMarkdown(
        summary.id,
        true,
        showTools
      );
      onNotify(t("conv.notifyExportSuccess", { path: savedPath }));
      await api.revealInFinder(savedPath);
    } catch (e) {
      onNotify(t("conv.notifyExportFail", { err: String(e) }));
    } finally {
      setExporting(false);
    }
  };

  return (
    <div className="flex h-full min-w-0 flex-1 overflow-hidden">
      <main className="relative flex h-full min-w-0 flex-1 flex-col bg-zinc-950">
        {/* Header with draggable top strip */}
        <header
          data-tauri-drag-region
          onMouseDown={handleTitlebarMouseDown}
          className="flex shrink-0 flex-col gap-2 border-b border-zinc-800/80 bg-zinc-950/95 px-5 pt-3.5 pb-3"
        >
          <div
            data-tauri-drag-region
            className="flex items-start justify-between gap-3"
          >
            <div data-tauri-drag-region className="min-w-0 flex-1">
              <div data-tauri-drag-region className="flex items-center gap-2">
                <span
                  className={`inline-flex shrink-0 items-center rounded border px-1.5 py-0.5 text-[10px] font-semibold ${meta.badgeClass}`}
                >
                  {meta.label}
                </span>
                <h1
                  data-tauri-drag-region
                  className="truncate text-sm font-semibold text-zinc-100"
                >
                  {summary.title}
                </h1>
              </div>

              <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-zinc-400">
                {summary.workspacePath && (
                  <span className="max-w-md truncate font-mono text-zinc-400">
                    {summary.workspacePath}
                  </span>
                )}
                {summary.gitBranch && (
                  <span className="inline-flex items-center gap-1 text-zinc-500">
                    <GitBranch className="h-3 w-3" />
                    {summary.gitBranch}
                  </span>
                )}
                {summary.models.length > 0 && (
                  <span className="rounded bg-zinc-900 px-1.5 py-0.5 font-mono text-[10.5px] text-zinc-300">
                    {summary.models.join(", ")}
                  </span>
                )}
              </div>
            </div>

            <div className="flex shrink-0 items-center gap-1.5">
              <Tooltip
                content={summary.pinned ? t("conv.btnUnpin") : t("conv.btnPin")}
              >
                <button
                  onClick={() => onTogglePin(summary.id)}
                  className={`rounded-lg border p-1.5 transition ${
                    summary.pinned
                      ? "border-amber-500/40 bg-amber-500/15 text-amber-400"
                      : "border-zinc-800 bg-zinc-900 text-zinc-400 hover:text-zinc-100"
                  }`}
                >
                  <Pin
                    className={`h-3.5 w-3.5 ${summary.pinned ? "fill-current" : ""}`}
                  />
                </button>
              </Tooltip>

              <Tooltip content={t("conv.btnFilesTooltip")}>
                <button
                  onClick={() => toggleDrawer("files")}
                  className={`inline-flex items-center gap-1 rounded-lg border px-2 py-1.5 text-xs transition ${
                    drawerTab === "files"
                      ? "border-indigo-500/50 bg-indigo-500/20 text-indigo-200"
                      : "border-zinc-800 bg-zinc-900 text-zinc-300 hover:text-zinc-100"
                  }`}
                >
                  <FileCode2 className="h-3.5 w-3.5" />
                  <span className="text-[11px]">{touchedFiles.length}</span>
                </button>
              </Tooltip>

              {summary.workspacePath && (
                <Tooltip content={t("conv.btnGitTooltip")}>
                  <button
                    onClick={() => toggleDrawer("git")}
                    className={`inline-flex items-center gap-1 rounded-lg border px-2 py-1.5 text-xs transition ${
                      drawerTab === "git"
                        ? "border-emerald-500/50 bg-emerald-500/20 text-emerald-300"
                        : "border-zinc-800 bg-zinc-900 text-zinc-300 hover:text-zinc-100"
                    }`}
                  >
                    <GitBranch className="h-3.5 w-3.5" />
                    <span className="text-[11px]">{t("conv.btnGit")}</span>
                  </button>
                </Tooltip>
              )}

              <Tooltip content={t("conv.btnHandoffTooltip")}>
                <button
                  onClick={() => onOpenHandoff(summary.id)}
                  className="inline-flex items-center gap-1 rounded-lg border border-violet-500/40 bg-violet-500/15 px-2 py-1.5 text-xs font-medium text-violet-300 transition hover:bg-violet-500/25"
                >
                  <ArrowRightLeft className="h-3.5 w-3.5" />
                  <span className="hidden xl:inline">
                    {t("conv.btnHandoff")}
                  </span>
                </button>
              </Tooltip>

              {resumeCommand && (
                <>
                  <Tooltip
                    content={t("conv.btnTerminalTooltip", {
                      terminal: terminalApp,
                    })}
                  >
                    <button
                      onClick={handleOpenTerminal}
                      className="inline-flex items-center gap-1 rounded-lg border border-indigo-500/40 bg-indigo-500/15 px-2 py-1.5 text-xs font-medium text-indigo-200 transition hover:bg-indigo-500/25"
                    >
                      <Terminal className="h-3.5 w-3.5" />
                      <span className="hidden xl:inline">
                        {t("conv.btnTerminal")}
                      </span>
                    </button>
                  </Tooltip>
                  <Tooltip
                    content={
                      copiedCmd
                        ? t("conv.btnCopiedResumeTooltip")
                        : t("conv.btnCopyResumeTooltip")
                    }
                  >
                    <button
                      onClick={handleCopyResume}
                      className="rounded-lg border border-zinc-800 bg-zinc-900 p-1.5 text-zinc-400 transition hover:text-zinc-100"
                    >
                      {copiedCmd ? (
                        <Check className="h-3.5 w-3.5 text-emerald-400" />
                      ) : (
                        <Copy className="h-3.5 w-3.5" />
                      )}
                    </button>
                  </Tooltip>
                </>
              )}

              <Tooltip content={t("conv.btnFindTooltip")} shortcut="⌘F">
                <button
                  onClick={() => {
                    setShowFind((v) => !v);
                    setTimeout(() => findInputRef.current?.focus(), 0);
                  }}
                  className={`rounded-lg border p-1.5 transition ${
                    showFind
                      ? "border-indigo-500/50 bg-indigo-500/20 text-indigo-200"
                      : "border-zinc-800 bg-zinc-900 text-zinc-400 hover:text-zinc-100"
                  }`}
                >
                  <Search className="h-3.5 w-3.5" />
                </button>
              </Tooltip>

              <Tooltip content={t("conv.btnExportTooltip")}>
                <button
                  onClick={handleExportMarkdown}
                  disabled={exporting}
                  className="rounded-lg border border-zinc-800 bg-zinc-900 p-1.5 text-zinc-400 transition hover:text-zinc-100 disabled:opacity-50"
                >
                  <Download className="h-3.5 w-3.5" />
                </button>
              </Tooltip>

              <Tooltip content={t("conv.btnRevealTooltip")}>
                <button
                  onClick={handleRevealFile}
                  className="rounded-lg border border-zinc-800 bg-zinc-900 p-1.5 text-zinc-400 transition hover:text-zinc-100"
                >
                  <FolderOpen className="h-3.5 w-3.5" />
                </button>
              </Tooltip>
            </div>
          </div>

          {/* Sub-bar */}
          <div className="flex items-center justify-between text-[11px] text-zinc-500">
            <div className="flex flex-wrap items-center gap-3">
              <span>{t("conv.recordCount", { count: messages.length })}</span>
              {tokTotal > 0 && (
                <span className="font-mono text-zinc-400">
                  Tokens: {formatTokens(tokTotal)} (in{" "}
                  {formatTokens(summary.usage.inputTokens)} / cache{" "}
                  {formatTokens(summary.usage.cacheReadTokens)} / out{" "}
                  {formatTokens(summary.usage.outputTokens)})
                </span>
              )}
            </div>
            <label className="inline-flex cursor-pointer items-center gap-1.5 text-zinc-400 hover:text-zinc-200">
              <input
                type="checkbox"
                checked={showTools}
                onChange={(e) => setShowTools(e.target.checked)}
                className="rounded border-zinc-700 bg-zinc-900 accent-indigo-500"
              />
              {t("conv.showToolResults")}
            </label>
          </div>
        </header>

        {/* Cmd+F In-Session Find Bar */}
        {showFind && (
          <div className="flex shrink-0 items-center gap-2 border-b border-zinc-800/80 bg-zinc-900/90 px-5 py-2 text-xs">
            <Search className="h-3.5 w-3.5 text-zinc-500" />
            <input
              ref={findInputRef}
              type="text"
              value={findQuery}
              onChange={(e) => {
                setFindQuery(e.target.value);
                setFindCursor(0);
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter" && matchedIndices.length > 0) {
                  e.preventDefault();
                  setFindCursor((c) =>
                    e.shiftKey
                      ? (c - 1 + matchedIndices.length) % matchedIndices.length
                      : (c + 1) % matchedIndices.length
                  );
                }
              }}
              placeholder={t("conv.findPlaceholder")}
              className="flex-1 bg-transparent text-xs text-zinc-100 placeholder-zinc-500 outline-none"
            />
            <span className="font-mono text-[11px] text-zinc-400">
              {matchedIndices.length > 0
                ? `${(findCursor % matchedIndices.length) + 1} / ${matchedIndices.length}`
                : findQuery.trim()
                ? t("conv.findNoMatch")
                : ""}
            </span>
            <Tooltip content={t("conv.findPrev")}>
              <button
                onClick={() =>
                  matchedIndices.length > 0 &&
                  setFindCursor(
                    (c) => (c - 1 + matchedIndices.length) % matchedIndices.length
                  )
                }
                disabled={matchedIndices.length === 0}
                className="rounded p-1 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100 disabled:opacity-30"
              >
                <ChevronUp className="h-3.5 w-3.5" />
              </button>
            </Tooltip>
            <Tooltip content={t("conv.findNext")}>
              <button
                onClick={() =>
                  matchedIndices.length > 0 &&
                  setFindCursor((c) => (c + 1) % matchedIndices.length)
                }
                disabled={matchedIndices.length === 0}
                className="rounded p-1 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100 disabled:opacity-30"
              >
                <ChevronDown className="h-3.5 w-3.5" />
              </button>
            </Tooltip>
            <Tooltip content={t("common.close")} shortcut="Esc">
              <button
                onClick={() => {
                  setShowFind(false);
                  setFindQuery("");
                }}
                className="rounded p-1 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </Tooltip>
          </div>
        )}

        {/* Body: Left Turn Node Rail + Virtualized Messages */}
        <div className="relative flex min-h-0 flex-1 overflow-hidden">
          <TurnMinimap
            nodes={turnNodes}
            activeMessageIndex={currentTopIndex}
            onJump={handleJumpToTurn}
          />

          <div
            ref={scrollParentRef}
            className="relative flex-1 overflow-y-auto px-6 py-5"
          >
            <div
              className="relative mx-auto max-w-4xl"
              style={{ height: `${virtualizer.getTotalSize()}px` }}
            >
              {virtualItems.map((vRow) => {
                const isStreamRow =
                  activeTurn !== null && vRow.index === visibleMessages.length;
                const msg = isStreamRow ? null : visibleMessages[vRow.index];
                const isHighlighted =
                  !isStreamRow &&
                  (activeMatchIndex === vRow.index || jumpedIndex === vRow.index);
                return (
                  <div
                    key={isStreamRow ? activeTurn!.runId : msg!.id}
                    data-index={vRow.index}
                    ref={virtualizer.measureElement}
                    className="pb-4"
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
                        onDismiss={onDismissTurn}
                        onOpenFile={handleOpenFileInDrawer}
                      />
                    ) : (
                      (() => {
                        const turnForMsg = turnByMsgIndex.get(vRow.index);
                        const isSummary = summaryMsgIndices.has(vRow.index);
                        const isTurnActive =
                          selectedTurnNumber !== null &&
                          turnForMsg?.turnNumber === selectedTurnNumber &&
                          (msg!.role === "user" || isSummary);
                        return (
                          <MessageCard
                            message={msg!}
                            msgIndex={vRow.index}
                            highlighted={isHighlighted}
                            turnSelected={isTurnActive}
                            isTurnSummary={isSummary}
                            turnChangeCount={turnForMsg?.changes.length ?? 0}
                            turnNumber={turnForMsg?.turnNumber ?? null}
                            workspacePath={
                              inferredProjectRoot ?? summary.workspacePath
                            }
                            onOpenFile={handleOpenFileInDrawer}
                            onSelectMessage={handleMessageClick}
                            onOpenTurnChanges={openTurnChangesInDrawer}
                          />
                        );
                      })()
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        </div>

        {/* Floating Jump Top / Bottom controls */}
        {visibleMessages.length > 4 && (
          <div className="pointer-events-none absolute right-5 bottom-28 z-20 flex flex-col gap-1.5">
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

        {/* Direct In-App Reply Composer */}
        <ChatComposer
          source={summary.source}
          model={selectedModel}
          executionMode={executionMode}
          reasoningEffort={reasoningEffort}
          promptTemplates={promptTemplates}
          isRunning={activeTurn?.status === "running"}
          onChangeModel={onChangeModel}
          onChangeMode={onChangeMode}
          onChangeEffort={onChangeEffort}
          onSend={onSendFollowUp}
          onCancel={() => activeTurn && onCancelTurn(activeTurn.runId)}
        />
      </main>

      {/* Right Utility Drawer (Session Turn Changes + VS Code Tree + Preview + Git) */}
      {drawerTab && (
        <WorkspaceDrawer
          tab={drawerTab}
          workspacePath={summary.workspacePath}
          inferredProjectRoot={inferredProjectRoot}
          touchedFiles={touchedFiles}
          turns={conversationTurns}
          selectedTurnNumber={selectedTurnNumber}
          focusTurnChangesTick={focusTurnChangesTick}
          previewTarget={previewTarget}
          drawerWidth={drawerWidth}
          drawerPreviewWidth={drawerPreviewWidth}
          drawerTreeWidth={drawerTreeWidth}
          onChangeDrawerWidth={onChangeDrawerWidth}
          onChangeDrawerPreviewWidth={onChangeDrawerPreviewWidth}
          onChangeDrawerTreeWidth={onChangeDrawerTreeWidth}
          onSelectTurn={handleSelectTurnFromDrawer}
          onChangeTab={setDrawerTab}
          onSelectPreview={setPreviewTarget}
          onClose={() => {
            setDrawerTab(null);
            setPreviewTarget(null);
          }}
          onNotify={onNotify}
        />
      )}
    </div>
  );
}

const MessageCard = memo(function MessageCard({
  message,
  msgIndex,
  highlighted,
  turnSelected,
  isTurnSummary,
  turnChangeCount,
  turnNumber,
  workspacePath,
  onOpenFile,
  onSelectMessage,
  onOpenTurnChanges,
}: {
  message: SessionMessage;
  msgIndex: number;
  highlighted?: boolean;
  turnSelected?: boolean;
  isTurnSummary?: boolean;
  turnChangeCount: number;
  turnNumber: number | null;
  workspacePath: string | null;
  onOpenFile: (target: FilePreviewTarget) => void;
  onSelectMessage: (idx: number, role: SessionMessage["role"]) => void;
  onOpenTurnChanges: (turnNumber: number) => void;
}) {
  const { locale, t } = useI18n();
  const isUser = message.role === "user";
  const isTool = message.role === "tool";
  const isAssistant = !isUser && !isTool;

  return (
    <div
      onClick={(e) => {
        const sel = window.getSelection();
        if (sel && sel.toString().length > 0) return;
        const targetEl = e.target as HTMLElement | null;
        if (targetEl?.closest("a, button, input, textarea, select")) return;
        onSelectMessage(msgIndex, message.role);
      }}
      className={`rounded-xl border px-4 py-3.5 transition ${
        isAssistant ? "cursor-pointer" : ""
      } ${
        highlighted
          ? "border-amber-400 ring-2 ring-amber-400/35 bg-amber-950/15"
          : turnSelected
          ? "border-indigo-400/70 bg-indigo-950/30 ring-1 ring-indigo-500/30"
          : isUser
          ? "border-indigo-500/25 bg-indigo-950/20"
          : isTool
          ? "border-zinc-800/60 bg-zinc-900/35"
          : "border-zinc-800/80 bg-zinc-900/65 hover:border-zinc-700"
      }`}
    >
      <div className="mb-2 flex items-center justify-between text-[11px] text-zinc-400">
        <div className="flex items-center gap-2">
          {isUser ? (
            <User className="h-3.5 w-3.5 text-indigo-400" />
          ) : isTool ? (
            <Wrench className="h-3.5 w-3.5 text-zinc-400" />
          ) : (
            <Bot className="h-3.5 w-3.5 text-emerald-400" />
          )}
          <span className="font-semibold text-zinc-200">
            {isUser ? t("conv.roleUser") : isTool ? t("conv.roleTool") : "Assistant"}
          </span>
          {message.model && (
            <span className="rounded bg-zinc-800/80 px-1.5 py-0.5 font-mono text-[10px] text-zinc-400">
              {message.model}
            </span>
          )}
        </div>
        <div className="flex items-center gap-2 text-zinc-500">
          {isTurnSummary && turnNumber !== null && turnChangeCount > 0 && (
            <Tooltip content={t("conv.turnChangesTooltip")} side="top">
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  onOpenTurnChanges(turnNumber);
                }}
                className={`inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 text-[10.5px] font-medium transition ${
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
            <span className="font-mono text-[10px]">
              {formatTokens(totalTokens(message.usage))} tok
            </span>
          )}
          {message.timestamp && (
            <span>{formatTimestamp(message.timestamp, locale)}</span>
          )}
        </div>
      </div>

      <div className="space-y-2.5">
        {message.blocks.map((block, idx) => (
          <BlockView
            key={idx}
            block={block}
            workspacePath={workspacePath}
            onOpenFile={onOpenFile}
          />
        ))}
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
          className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-[11.5px] text-zinc-400 hover:text-zinc-200"
        >
          {open ? (
            <ChevronDown className="h-3.5 w-3.5" />
          ) : (
            <ChevronRight className="h-3.5 w-3.5" />
          )}
          <Brain className="h-3.5 w-3.5 text-purple-400" />
          <span>{t("conv.thinkingLabel")}</span>
          <span className="ml-auto text-[10px] text-zinc-600">
            {t("conv.thinkingChars", { count: block.text.length })}
          </span>
        </button>
        {open && (
          <pre className="max-h-96 overflow-auto border-t border-zinc-800/70 px-3 py-2.5 font-mono text-[11.5px] leading-relaxed whitespace-pre-wrap text-zinc-400">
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
          className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-[11.5px] text-zinc-300 hover:text-zinc-100"
        >
          {open ? (
            <ChevronDown className="h-3.5 w-3.5 text-zinc-500" />
          ) : (
            <ChevronRight className="h-3.5 w-3.5 text-zinc-500" />
          )}
          <Wrench className="h-3.5 w-3.5 text-amber-400" />
          <span className="font-mono font-medium">{block.name}</span>
          <span className="ml-auto text-[10px] text-zinc-500">
            {t("conv.toolCallLabel")}
          </span>
        </button>
        {open && (
          <pre className="max-h-80 overflow-auto border-t border-zinc-800/70 px-3 py-2.5 font-mono text-[11.5px] leading-relaxed whitespace-pre-wrap text-zinc-300">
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
        className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-[11.5px] text-zinc-400 hover:text-zinc-200"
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
          <span className="truncate font-mono text-[10.5px] text-zinc-500">
            {preview}
          </span>
        )}
      </button>
      {open && (
        <pre className="max-h-96 overflow-auto border-t border-zinc-800/70 px-3 py-2.5 font-mono text-[11.5px] leading-relaxed whitespace-pre-wrap text-zinc-300">
          {block.output}
        </pre>
      )}
    </div>
  );
}
