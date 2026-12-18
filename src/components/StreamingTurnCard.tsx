import { useState } from "react";
import {
  AlertCircle,
  Bot,
  Brain,
  ChevronDown,
  ChevronRight,
  Loader2,
  RotateCcw,
  User,
  Wrench,
  X,
} from "lucide-react";
import { useI18n } from "../i18n";
import type { ActiveChatTurn } from "../types";
import {
  MarkdownRenderer,
  type FilePreviewTarget,
} from "./MarkdownRenderer";

interface StreamingTurnCardProps {
  turn: ActiveChatTurn;
  onRetry?: (turn: ActiveChatTurn) => void;
  onDismiss?: (turnKey: string) => void;
  onOpenFile?: (target: FilePreviewTarget) => void;
}

export function StreamingTurnCard({
  turn,
  onRetry,
  onDismiss,
  onOpenFile,
}: StreamingTurnCardProps) {
  const { t } = useI18n();
  const [showThinking, setShowThinking] = useState(false);

  return (
    <div className="space-y-4">
      {/* User's just-sent prompt */}
      <div className="rounded-xl border border-indigo-500/30 bg-indigo-950/25 px-4 py-3.5">
        <div className="mb-2 flex items-center gap-2 text-[11px] text-zinc-400">
          <User className="h-3.5 w-3.5 text-indigo-400" />
          <span className="font-semibold text-zinc-200">{t("conv.roleUser")}</span>
          <span className="text-indigo-400">{t("common.justNow")}</span>
        </div>
        <MarkdownRenderer
          content={turn.prompt}
          workspacePath={turn.workspacePath}
          onOpenFile={onOpenFile}
        />
      </div>

      {/* Live assistant stream */}
      <div
        className={`rounded-xl border px-4 py-3.5 ${
          turn.status === "error"
            ? "border-rose-500/35 bg-zinc-900/80"
            : "border-emerald-500/30 bg-zinc-900/80"
        }`}
      >
        <div className="mb-2.5 flex items-center justify-between gap-2 text-[11px] text-zinc-400">
          <div className="flex items-center gap-2">
            {turn.status === "running" ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin text-emerald-400" />
            ) : turn.status === "error" ? (
              <AlertCircle className="h-3.5 w-3.5 text-rose-400" />
            ) : (
              <Bot className="h-3.5 w-3.5 text-emerald-400" />
            )}
            <span className="font-semibold text-zinc-200">Assistant</span>
            {turn.status === "running" && (
              <span className="rounded bg-emerald-500/15 px-1.5 py-0.5 text-[10px] text-emerald-400">
                {t("stream.running")}
              </span>
            )}
            {turn.status === "done" && (
              <span className="rounded bg-indigo-500/15 px-1.5 py-0.5 text-[10px] text-indigo-300">
                {t("stream.doneSyncing")}
              </span>
            )}
            {turn.status === "error" && (
              <span className="rounded bg-rose-500/15 px-1.5 py-0.5 text-[10px] text-rose-400">
                {t("stream.error")}
              </span>
            )}
          </div>

          <div className="flex items-center gap-1.5">
            {turn.commandPreview && (
              <span
                title={turn.commandPreview}
                className="max-w-xs truncate font-mono text-[10px] text-zinc-500"
              >
                {turn.commandPreview}
              </span>
            )}
            {turn.status !== "running" && onRetry && (
              <button
                onClick={() => onRetry(turn)}
                className="inline-flex items-center gap-1 rounded-md border border-zinc-700 bg-zinc-800 px-2 py-0.5 text-[11px] text-zinc-200 transition hover:bg-zinc-700"
              >
                <RotateCcw className="h-3 w-3" />
                {t("common.retry")}
              </button>
            )}
            {turn.status !== "running" && onDismiss && (
              <button
                onClick={() => onDismiss(turn.key)}
                title={t("common.dismiss")}
                className="inline-flex items-center gap-1 rounded-md border border-zinc-800 bg-zinc-950 px-2 py-0.5 text-[11px] text-zinc-400 transition hover:text-zinc-100"
              >
                <X className="h-3 w-3" />
                {t("common.close")}
              </button>
            )}
          </div>
        </div>

        <div className="space-y-2.5">
          {turn.thinking && (
            <div className="rounded-lg border border-zinc-800/80 bg-zinc-950/70">
              <button
                onClick={() => setShowThinking(!showThinking)}
                className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-[11.5px] text-zinc-400 hover:text-zinc-200"
              >
                {showThinking ? (
                  <ChevronDown className="h-3.5 w-3.5" />
                ) : (
                  <ChevronRight className="h-3.5 w-3.5" />
                )}
                <Brain className="h-3.5 w-3.5 text-purple-400" />
                <span>{t("conv.thinkingLabel")}</span>
                <span className="ml-auto text-[10px] text-zinc-600">
                  {t("conv.thinkingChars", { count: turn.thinking.length })}
                </span>
              </button>
              {showThinking && (
                <pre className="max-h-72 overflow-auto border-t border-zinc-800/70 px-3 py-2 font-mono text-[11.5px] whitespace-pre-wrap text-zinc-400">
                  {turn.thinking}
                </pre>
              )}
            </div>
          )}

          {turn.tools.length > 0 && (
            <div className="space-y-1">
              {turn.tools.slice(-6).map((t, idx) => (
                <div
                  key={idx}
                  className="flex items-center gap-2 rounded-lg border border-zinc-800/70 bg-zinc-950/60 px-2.5 py-1.5 text-[11px] text-zinc-400"
                >
                  <Wrench className="h-3 w-3 shrink-0 text-amber-400" />
                  <span className="font-mono font-medium text-zinc-300">
                    {t.name}
                  </span>
                  {t.detail && (
                    <span className="truncate font-mono text-zinc-500">
                      {t.detail}
                    </span>
                  )}
                </div>
              ))}
            </div>
          )}

          {turn.text ? (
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
          ) : turn.status === "running" ? (
            <p className="text-xs text-zinc-500">{t("stream.waiting")}</p>
          ) : null}

          {turn.error && (
            <div className="rounded-lg border border-rose-500/30 bg-rose-950/30 px-3 py-2 text-xs text-rose-300 whitespace-pre-wrap">
              {turn.error}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
