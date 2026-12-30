import { useEffect, useRef, useState } from "react";
import {
  Activity,
  AlertCircle,
  Bot,
  Brain,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  Copy,
  Loader2,
  RotateCcw,
  Shield,
  ShieldCheck,
  Terminal,
  User,
  Wrench,
  X,
  XCircle,
} from "lucide-react";
import { SOURCE_META } from "../api";
import { useI18n } from "../i18n";
import { parsePromptAttachments } from "../utils/attachments";
import { detectPermissionIssueText } from "../utils/permissions";
import type { ActiveChatTurn, ExecutionMode, RuntimeToolEntry } from "../types";
import { MessageAttachmentList } from "./AttachmentStrip";
import {
  MarkdownRenderer,
  type FilePreviewTarget,
} from "./MarkdownRenderer";
import { Tooltip } from "./Tooltip";

interface StreamingTurnCardProps {
  turn: ActiveChatTurn;
  layout?: "chat" | "panel";
  onRetry?: (turn: ActiveChatTurn) => void;
  onTrustAndRetry?: (turn: ActiveChatTurn) => void;
  onRetryWithMode?: (turn: ActiveChatTurn, mode: ExecutionMode) => void;
  onDismiss?: (turnKey: string) => void;
  onOpenFile?: (target: FilePreviewTarget) => void;
}

function formatElapsed(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  if (mins === 0) return `${secs}s`;
  return `${mins}:${secs.toString().padStart(2, "0")}`;
}

function formatOffset(offsetMs: number): string {
  const sec = Math.max(0, offsetMs) / 1000;
  if (sec < 10) return `+${sec.toFixed(1)}s`;
  return `+${Math.floor(sec)}s`;
}

function formatToolDuration(tool: RuntimeToolEntry, now: number): string {
  const end = tool.finishedAt ?? now;
  const ms = Math.max(0, end - tool.startedAt);
  if (ms < 1000) return `${ms}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

export function StreamingTurnCard({
  turn,
  layout = "chat",
  onRetry,
  onTrustAndRetry,
  onRetryWithMode,
  onDismiss,
  onOpenFile,
}: StreamingTurnCardProps) {
  const { t } = useI18n();
  const [showThinking, setShowThinking] = useState(false);
  const [showRuntime, setShowRuntime] = useState(false);
  const [showStderr, setShowStderr] = useState(false);
  const [promptCopied, setPromptCopied] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const runtimeScrollRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (turn.status !== "running") return;
    setNow(Date.now());
    const timer = window.setInterval(() => {
      setNow(Date.now());
    }, 1000);
    return () => window.clearInterval(timer);
  }, [turn.status, turn.runId]);

  useEffect(() => {
    setShowThinking(false);
    setShowRuntime(false);
    setShowStderr(false);
  }, [turn.runId]);

  useEffect(() => {
    if (turn.status === "done") {
      setShowThinking(false);
      setShowRuntime(false);
    }
  }, [turn.status]);

  useEffect(() => {
    if (showRuntime && turn.status === "running" && runtimeScrollRef.current) {
      runtimeScrollRef.current.scrollTop =
        runtimeScrollRef.current.scrollHeight;
    }
  }, [showRuntime, turn.runtimeLogs.length, turn.tools.length, turn.status]);

  const elapsedMs = (turn.finishedAt ?? now) - turn.startedAt;
  const activeTool = [...turn.tools]
    .reverse()
    .find((item) => item.status === "running");
  const recentTools = turn.tools.slice(-3);
  const hiddenToolCount = Math.max(0, turn.tools.length - recentTools.length);

  const phaseLabel = (() => {
    if (turn.status === "done") return t("stream.doneSyncing");
    if (turn.status === "error") return t("stream.error");
    switch (turn.phase) {
      case "starting":
        return t("stream.phaseStarting");
      case "connected":
        return t("stream.phaseConnected");
      case "thinking":
        return t("stream.phaseThinking");
      case "tool":
        return activeTool
          ? t("stream.waitingTool", { name: activeTool.name })
          : t("stream.phaseTool");
      case "responding":
        return t("stream.phaseResponding");
      case "waiting_input":
        return t("stream.phaseWaitingInput");
      default:
        return t("stream.running");
    }
  })();

  const liveWaitingMessage = (() => {
    if (activeTool) {
      return activeTool.detail
        ? `${activeTool.name}: ${activeTool.detail}`
        : t("stream.waitingTool", { name: activeTool.name });
    }
    if (turn.statusMessage) return turn.statusMessage;
    if (turn.phase === "thinking" || turn.thinking.length > 0) {
      return t("stream.waitingThinking");
    }
    if (turn.phase === "connected") {
      return t("stream.waitingConnected");
    }
    return t("stream.waiting");
  })();

  const thinkingTailPreview = turn.thinking
    ? turn.thinking
        .trim()
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean)
        .slice(-2)
        .join(" · ")
    : "";

  const hasRuntimeDetails =
    turn.runtimeLogs.length > 0 ||
    turn.tools.length > 0 ||
    Boolean(turn.commandPreview);

  const permissionIssue =
    turn.status !== "running"
      ? detectPermissionIssueText(turn.error, turn.stderr)
      : null;

  const isChat = layout === "chat";

  const assistantCard = (
    <div
      className={`${
        isChat
          ? "msg-card w-fit max-w-full min-w-0 rounded-2xl rounded-tl-sm border px-4 py-3"
          : "rounded-xl border bg-zinc-900/80 px-4 py-3.5"
      } ${
        turn.status === "error"
          ? "border-rose-500/35"
          : "border-emerald-500/30"
      }`}
    >
        <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2 text-caption text-zinc-400">
          <div className="flex min-w-0 items-center gap-2">
            {turn.status === "running" ? (
              <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-emerald-400" />
            ) : turn.status === "error" ? (
              <AlertCircle className="h-3.5 w-3.5 shrink-0 text-rose-400" />
            ) : (
              <Bot className="h-3.5 w-3.5 shrink-0 text-emerald-400" />
            )}
            <span className="font-semibold text-zinc-200">Assistant</span>

            <span
              className={`inline-flex max-w-[260px] items-center gap-1 truncate rounded px-1.5 py-0.5 text-micro font-medium ${
                turn.status === "error"
                  ? "bg-rose-500/15 text-rose-400"
                  : turn.status === "done"
                  ? "bg-indigo-500/15 text-indigo-300"
                  : turn.phase === "tool" || turn.phase === "waiting_input"
                  ? "bg-amber-500/15 text-amber-300"
                  : turn.phase === "thinking"
                  ? "bg-purple-500/15 text-purple-300"
                  : "bg-emerald-500/15 text-emerald-400"
              }`}
            >
              {phaseLabel}
            </span>

            <span className="inline-flex shrink-0 items-center gap-1 rounded bg-zinc-800/80 px-1.5 py-0.5 font-mono text-micro text-zinc-400">
              <Clock className="h-2.5 w-2.5 text-zinc-500" />
              {formatElapsed(elapsedMs)}
            </span>
          </div>

          <div className="flex items-center gap-1.5">
            {hasRuntimeDetails && (
              <button
                type="button"
                onClick={() => setShowRuntime((v) => !v)}
                className={`inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-caption transition ${
                  showRuntime
                    ? "border-indigo-500/50 bg-indigo-500/15 text-indigo-200"
                    : "border-zinc-700/80 bg-zinc-800/70 text-zinc-300 hover:border-zinc-600 hover:text-zinc-100"
                }`}
              >
                <Activity className="h-3 w-3" />
                <span>
                  {showRuntime
                    ? t("stream.runtimeHide")
                    : t("stream.runtimeBtn")}
                </span>
                {turn.tools.length > 0 && (
                  <span className="rounded bg-zinc-950/60 px-1 font-mono text-micro text-zinc-400">
                    {turn.tools.length}
                  </span>
                )}
              </button>
            )}
            {turn.status !== "running" && onRetry && (
              <button
                onClick={() => onRetry(turn)}
                className="inline-flex items-center gap-1 rounded-md border border-zinc-700 bg-zinc-800 px-2 py-0.5 text-caption text-zinc-200 transition hover:bg-zinc-700"
              >
                <RotateCcw className="h-3 w-3" />
                {t("common.retry")}
              </button>
            )}
            {turn.status !== "running" && onDismiss && (
              <button
                onClick={() => onDismiss(turn.key)}
                title={t("common.dismiss")}
                className="inline-flex items-center gap-1 rounded-md border border-zinc-800 bg-zinc-950 px-2 py-0.5 text-caption text-zinc-400 transition hover:text-zinc-100"
              >
                <X className="h-3 w-3" />
                {t("common.close")}
              </button>
            )}
          </div>
        </div>

        <div className="space-y-2.5">
          {/* Expandable Full Runtime Inspector */}
          {showRuntime && (
            <div className="overflow-hidden rounded-lg border border-zinc-800 bg-zinc-950/85 text-caption">
              {turn.commandPreview && (
                <div className="flex items-center gap-2 border-b border-zinc-800/80 bg-zinc-900/60 px-3 py-1.5 text-zinc-400">
                  <Terminal className="h-3 w-3 shrink-0 text-indigo-400" />
                  <span className="shrink-0 text-micro text-zinc-500">
                    {t("stream.runtimeCommand")}
                  </span>
                  <code
                    title={turn.commandPreview}
                    className="min-w-0 flex-1 truncate font-mono text-micro text-zinc-300"
                  >
                    {turn.commandPreview}
                  </code>
                </div>
              )}

              <div
                ref={runtimeScrollRef}
                className="max-h-56 space-y-1 overflow-y-auto px-3 py-2 font-mono"
              >
                {turn.runtimeLogs.length === 0 ? (
                  <div className="text-zinc-500">{t("stream.runtimeEmpty")}</div>
                ) : (
                  turn.runtimeLogs.map((entry) => {
                    const matchedTool = entry.id.startsWith("tool:")
                      ? turn.tools.find(
                          (item) => `tool:${item.id}` === entry.id
                        )
                      : undefined;
                    return (
                      <div
                        key={entry.id}
                        className="flex items-start gap-2 leading-relaxed"
                      >
                        <span className="w-11 shrink-0 text-right text-micro text-zinc-600">
                          {formatOffset(entry.ts - turn.startedAt)}
                        </span>
                        <span className="mt-0.5 shrink-0">
                          {entry.kind === "tool" ? (
                            entry.status === "error" ? (
                              <XCircle className="h-3 w-3 text-rose-400" />
                            ) : entry.status === "done" ? (
                              <CheckCircle2 className="h-3 w-3 text-emerald-400" />
                            ) : (
                              <Loader2 className="h-3 w-3 animate-spin text-amber-400" />
                            )
                          ) : entry.kind === "thinking" ? (
                            <Brain className="h-3 w-3 text-purple-400" />
                          ) : entry.kind === "stderr" ? (
                            <AlertCircle className="h-3 w-3 text-amber-400" />
                          ) : entry.kind === "error" ? (
                            <XCircle className="h-3 w-3 text-rose-400" />
                          ) : (
                            <Activity className="h-3 w-3 text-sky-400" />
                          )}
                        </span>
                        <div className="min-w-0 flex-1 break-all">
                          <span
                            className={
                              entry.kind === "stderr"
                                ? "text-amber-300"
                                : entry.kind === "error"
                                ? "text-rose-300"
                                : entry.kind === "tool"
                                ? "font-medium text-zinc-200"
                                : "text-zinc-300"
                            }
                          >
                            {entry.label}
                          </span>
                          {entry.detail && (
                            <span className="ml-1.5 text-zinc-500">
                              {entry.detail}
                            </span>
                          )}
                        </div>
                        {matchedTool && (
                          <span className="shrink-0 text-micro text-zinc-600">
                            {formatToolDuration(matchedTool, now)}
                          </span>
                        )}
                      </div>
                    );
                  })
                )}
              </div>
            </div>
          )}

          {/* Compact live activity card while waiting for assistant text */}
          {!turn.text && turn.status === "running" && !showRuntime && (
            <div className="space-y-2 rounded-lg border border-zinc-800/80 bg-zinc-950/65 px-3 py-2.5">
              <div className="flex items-center gap-2 text-xs text-zinc-300">
                <span className="relative flex h-2 w-2 shrink-0">
                  <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-emerald-400 opacity-75" />
                  <span className="relative inline-flex h-2 w-2 rounded-full bg-emerald-400" />
                </span>
                <span className="min-w-0 flex-1 truncate">
                  {liveWaitingMessage}
                </span>
                {turn.runtimeLogs.length > 0 && (
                  <button
                    type="button"
                    onClick={() => setShowRuntime(true)}
                    className="shrink-0 text-micro text-indigo-400 hover:text-indigo-300 hover:underline"
                  >
                    {t("stream.runtimeBtn")}
                  </button>
                )}
              </div>

              {/* Live 2-line thinking tail snippet while waiting */}
              {thinkingTailPreview && !showThinking && (
                <button
                  type="button"
                  onClick={() => setShowThinking(true)}
                  className="flex w-full items-start gap-2 rounded-md border border-purple-500/20 bg-purple-950/15 px-2.5 py-1.5 text-left text-caption text-zinc-400 transition hover:border-purple-500/35 hover:text-zinc-300"
                >
                  <Brain className="mt-0.5 h-3 w-3 shrink-0 text-purple-400" />
                  <span className="line-clamp-2 min-w-0 flex-1 font-mono text-micro leading-relaxed">
                    {thinkingTailPreview}
                  </span>
                </button>
              )}

              {/* Compact recent tool steps (last 3) */}
              {recentTools.length > 0 && (
                <div className="space-y-1 border-t border-zinc-800/70 pt-2">
                  {hiddenToolCount > 0 && (
                    <button
                      type="button"
                      onClick={() => setShowRuntime(true)}
                      className="text-micro text-zinc-500 hover:text-zinc-300"
                    >
                      {t("stream.moreTools", { count: hiddenToolCount })}
                    </button>
                  )}
                  {recentTools.map((item) => (
                    <div
                      key={item.id}
                      className="flex items-center gap-2 text-caption"
                    >
                      {item.status === "error" ? (
                        <XCircle className="h-3 w-3 shrink-0 text-rose-400" />
                      ) : item.status === "done" ? (
                        <CheckCircle2 className="h-3 w-3 shrink-0 text-emerald-400" />
                      ) : (
                        <Loader2 className="h-3 w-3 shrink-0 animate-spin text-amber-400" />
                      )}
                      <span className="shrink-0 font-mono font-medium text-zinc-300">
                        {item.name}
                      </span>
                      {item.detail && (
                        <span className="min-w-0 flex-1 truncate font-mono text-zinc-500">
                          {item.detail}
                        </span>
                      )}
                      <span className="ml-auto shrink-0 font-mono text-micro text-zinc-600">
                        {formatToolDuration(item, now)}
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {/* Collapsible full thinking block */}
          {turn.thinking && (
            <div className="rounded-lg border border-zinc-800/80 bg-zinc-950/70">
              <button
                type="button"
                onClick={() => setShowThinking(!showThinking)}
                className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-caption text-zinc-400 hover:text-zinc-200"
              >
                {showThinking ? (
                  <ChevronDown className="h-3.5 w-3.5" />
                ) : (
                  <ChevronRight className="h-3.5 w-3.5" />
                )}
                <Brain className="h-3.5 w-3.5 text-purple-400" />
                <span>{t("conv.thinkingLabel")}</span>
                <span className="ml-auto text-micro text-zinc-600">
                  {t("conv.thinkingChars", { count: turn.thinking.length })}
                </span>
              </button>
              {showThinking && (
                <pre className="max-h-72 overflow-auto border-t border-zinc-800/70 px-3 py-2 font-mono text-caption whitespace-pre-wrap text-zinc-400">
                  {turn.thinking}
                </pre>
              )}
            </div>
          )}

          {/* Compact tool summary bar once text has started streaming (or after completion) */}
          {(turn.text || turn.status !== "running") &&
            turn.tools.length > 0 &&
            !showRuntime && (
              <button
                type="button"
                onClick={() => setShowRuntime(true)}
                className="flex w-full items-center gap-2 rounded-lg border border-zinc-800/70 bg-zinc-950/60 px-2.5 py-1.5 text-left text-caption text-zinc-400 transition hover:border-zinc-700 hover:text-zinc-200"
              >
                <ChevronRight className="h-3.5 w-3.5 shrink-0 text-zinc-500" />
                <Wrench className="h-3 w-3 shrink-0 text-amber-400" />
                <span className="shrink-0 font-mono font-medium text-zinc-300">
                  {turn.tools[turn.tools.length - 1].name}
                </span>
                {turn.tools[turn.tools.length - 1].detail && (
                  <span className="min-w-0 flex-1 truncate font-mono text-zinc-500">
                    {turn.tools[turn.tools.length - 1].detail}
                  </span>
                )}
                <span className="ml-auto shrink-0 text-micro text-zinc-500">
                  {t("stream.toolsCalled", { count: turn.tools.length })}
                </span>
              </button>
            )}

          {turn.text && (
            <div>
              <MarkdownRenderer
                content={turn.text}
                workspacePath={turn.workspacePath}
                onOpenFile={onOpenFile}
              />
              {turn.status === "running" && (
                <span className="mt-1 inline-block h-3.5 w-1.5 animate-pulse bg-emerald-400 align-middle" />
              )}
            </div>
          )}

          {turn.stderr.length > 0 && !showRuntime && (
            <div className="rounded-lg border border-amber-500/25 bg-amber-950/15">
              <button
                type="button"
                onClick={() => setShowStderr((v) => !v)}
                className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-caption text-amber-300/90 hover:text-amber-200"
              >
                {showStderr ? (
                  <ChevronDown className="h-3.5 w-3.5" />
                ) : (
                  <ChevronRight className="h-3.5 w-3.5" />
                )}
                <span>{t("stream.stderr", { count: turn.stderr.length })}</span>
              </button>
              {showStderr && (
                <pre className="max-h-48 overflow-auto border-t border-amber-500/20 px-3 py-2 font-mono text-caption whitespace-pre-wrap text-amber-200/90">
                  {turn.stderr.join("\n")}
                </pre>
              )}
            </div>
          )}

          {turn.error && (
            <div className="rounded-lg border border-rose-500/30 bg-rose-950/30 px-3 py-2 text-xs text-rose-300 whitespace-pre-wrap">
              {turn.error}
            </div>
          )}

          {permissionIssue === "workspace_trust" &&
            turn.workspacePath &&
            (turn.source === "claude" || turn.source === "codex") &&
            onTrustAndRetry && (
              <div className="space-y-2 rounded-lg border border-amber-500/35 bg-amber-950/20 px-3 py-2.5 text-xs">
                <div className="flex items-start gap-2">
                  <Shield className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-400" />
                  <div className="min-w-0 flex-1 space-y-0.5">
                    <div className="font-semibold text-amber-200">
                      {t("perm.trustBannerTitle")}
                    </div>
                    <p className="text-caption leading-relaxed text-amber-200/80">
                      {t("perm.trustBannerDesc", {
                        cli: SOURCE_META[turn.source].label,
                        path: turn.workspacePath,
                      })}
                    </p>
                  </div>
                </div>
                <div className="flex flex-wrap items-center gap-1.5 pl-5">
                  <button
                    type="button"
                    onClick={() => onTrustAndRetry(turn)}
                    className="inline-flex h-7 items-center gap-1.5 rounded-md bg-indigo-500 px-2.5 text-caption font-medium text-white transition hover:bg-indigo-400"
                  >
                    <ShieldCheck className="h-3 w-3" />
                    {t("perm.trustAndRetry")}
                  </button>
                  {onRetryWithMode && turn.executionMode !== "auto" && (
                    <button
                      type="button"
                      onClick={() => onRetryWithMode(turn, "auto")}
                      className="inline-flex h-7 items-center gap-1 rounded-md border border-zinc-700 bg-zinc-800/80 px-2.5 text-caption font-medium text-zinc-200 transition hover:bg-zinc-700"
                    >
                      {t("perm.retryAuto")}
                    </button>
                  )}
                </div>
              </div>
            )}

          {permissionIssue === "approval" && onRetryWithMode && (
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
                {(turn.executionMode === "default" ||
                  turn.executionMode === "plan") && (
                  <button
                    type="button"
                    onClick={() => onRetryWithMode(turn, "acceptEdits")}
                    className="inline-flex h-7 items-center gap-1.5 rounded-md bg-amber-600 px-2.5 text-caption font-medium text-white transition hover:bg-amber-500"
                  >
                    <ShieldCheck className="h-3 w-3" />
                    {t("perm.retryAcceptEdits")}
                  </button>
                )}
                {turn.executionMode !== "auto" && (
                  <button
                    type="button"
                    onClick={() => onRetryWithMode(turn, "auto")}
                    className="inline-flex h-7 items-center gap-1.5 rounded-md bg-indigo-500 px-2.5 text-caption font-medium text-white transition hover:bg-indigo-400"
                  >
                    <ShieldCheck className="h-3 w-3" />
                    {t("perm.retryAuto")}
                  </button>
                )}
              </div>
            </div>
          )}
        </div>
      </div>
  );

  return (
    <div className={isChat ? "space-y-9" : "space-y-2.5"}>
      {/* User's just-sent prompt */}
      {turn.prompt.trim() && (() => {
        const parsedPrompt = parsePromptAttachments(turn.prompt);
        return isChat ? (
          <div className="flex w-full justify-end">
            <div className="group/msg relative w-fit max-w-full min-w-0">
              <div className="msg-user-card rounded-2xl rounded-tr-sm border border-indigo-500/30 px-4 py-3">
                {parsedPrompt.paths.length > 0 && (
                  <MessageAttachmentList
                    paths={parsedPrompt.paths}
                    onOpenFile={onOpenFile}
                  />
                )}
                {parsedPrompt.text && (
                  <MarkdownRenderer
                    content={parsedPrompt.text}
                    workspacePath={turn.workspacePath}
                    onOpenFile={onOpenFile}
                  />
                )}
              </div>
              <div className="pointer-events-none absolute top-full right-0.5 z-10 flex items-center gap-1.5 pt-1.5 whitespace-nowrap select-none opacity-0 transition-opacity duration-150 group-hover/msg:pointer-events-auto group-hover/msg:opacity-100 focus-within:pointer-events-auto focus-within:opacity-100">
                <span className="px-1 text-micro tabular-nums text-zinc-500">
                  {t("common.justNow")}
                </span>
                <Tooltip
                  content={
                    promptCopied ? t("conv.copiedBlock") : t("conv.copyMessage")
                  }
                  side="bottom"
                >
                  <button
                    type="button"
                    aria-label={t("conv.copyMessage")}
                    onClick={(e) => {
                      e.stopPropagation();
                      const textToCopy = (
                        parsedPrompt.text || turn.prompt
                      ).trim();
                      if (!textToCopy) return;
                      void navigator.clipboard
                        .writeText(textToCopy)
                        .then(() => {
                          setPromptCopied(true);
                          setTimeout(() => setPromptCopied(false), 1500);
                        })
                        .catch(() => {});
                    }}
                    className="inline-flex h-5 w-5 items-center justify-center rounded-md text-zinc-500 transition hover:bg-zinc-800/80 hover:text-zinc-200"
                  >
                    {promptCopied ? (
                      <Check className="h-3 w-3 text-emerald-400" />
                    ) : (
                      <Copy className="h-3 w-3" />
                    )}
                  </button>
                </Tooltip>
              </div>
            </div>
          </div>
        ) : (
          <div className="rounded-xl border border-indigo-500/30 bg-indigo-950/25 px-4 py-3.5">
            <div className="mb-2 flex items-center gap-2 text-caption text-zinc-400">
              <User className="h-3.5 w-3.5 text-indigo-400" />
              <span className="font-semibold text-zinc-200">
                {t("conv.roleUser")}
              </span>
              <span className="text-indigo-400">{t("common.justNow")}</span>
            </div>
            {parsedPrompt.paths.length > 0 && (
              <MessageAttachmentList
                paths={parsedPrompt.paths}
                onOpenFile={onOpenFile}
              />
            )}
            {parsedPrompt.text && (
              <MarkdownRenderer
                content={parsedPrompt.text}
                workspacePath={turn.workspacePath}
                onOpenFile={onOpenFile}
              />
            )}
          </div>
        );
      })()}

      {/* Live assistant stream */}
      {isChat ? (
        <div className="flex w-full justify-start">{assistantCard}</div>
      ) : (
        assistantCard
      )}
    </div>
  );
}
