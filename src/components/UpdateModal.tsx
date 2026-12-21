import { useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  ArrowRight,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Copy,
  Download,
  ExternalLink,
  GitCommitHorizontal,
  Loader2,
  RefreshCw,
  RotateCw,
  Sparkles,
  Terminal,
  X,
} from "lucide-react";
import { api } from "../api";
import { useI18n } from "../i18n";
import type {
  AppVersionInfo,
  TerminalApp,
  UpdateCheckResult,
  UpdateStage,
} from "../types";

export interface UpdaterUiState {
  versionInfo: AppVersionInfo | null;
  checkResult: UpdateCheckResult | null;
  checking: boolean;
  checkError: string | null;
  stage: UpdateStage;
  statusMessage: string;
  logs: string[];
  buildError: string | null;
  builtVersion: string | null;
  builtShortCommit: string | null;
}

interface UpdateModalProps {
  state: UpdaterUiState;
  activeWorkCount: number;
  terminalApp: TerminalApp;
  onCheckNow: () => void;
  onStartBuild: () => void;
  onCancelBuild: () => void;
  onApplyRestart: () => void;
  onClose: () => void;
  onNotify: (msg: string) => void;
}

const SCRIPT_UPDATE_CMD =
  "curl -fsSL https://raw.githubusercontent.com/Sy724/CliOrbit/main/scripts/install.sh | sh";

const STAGE_ORDER: UpdateStage[] = ["syncing", "deps", "building", "ready"];

function formatShortDate(iso: string): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso.slice(0, 10);
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  return `${m}-${day} ${hh}:${mm}`;
}

export function UpdateModal({
  state,
  activeWorkCount,
  terminalApp,
  onCheckNow,
  onStartBuild,
  onCancelBuild,
  onApplyRestart,
  onClose,
  onNotify,
}: UpdateModalProps) {
  const { t } = useI18n();
  const [showLogs, setShowLogs] = useState(false);
  const [copiedCmd, setCopiedCmd] = useState(false);
  const logEndRef = useRef<HTMLDivElement>(null);

  const isBuilding =
    state.stage === "syncing" ||
    state.stage === "deps" ||
    state.stage === "building";
  const isReady = state.stage === "ready";
  const isApplying = state.stage === "applying";
  const isError = state.stage === "error";

  useEffect(() => {
    if (isError && state.logs.length > 0) {
      setShowLogs(true);
    }
  }, [isError, state.logs.length]);

  useEffect(() => {
    if (showLogs) {
      logEndRef.current?.scrollIntoView({ behavior: "smooth" });
    }
  }, [showLogs, state.logs.length]);

  const current = state.checkResult?.current ?? state.versionInfo;
  const hasUpdate = state.checkResult?.hasUpdate ?? false;
  const aheadBy = state.checkResult?.aheadBy ?? 0;

  const currentStageIdx = STAGE_ORDER.indexOf(
    isApplying ? "ready" : state.stage
  );

  const handleCopyCmd = async () => {
    await navigator.clipboard.writeText(SCRIPT_UPDATE_CMD);
    setCopiedCmd(true);
    onNotify(t("update.copiedScriptCmd"));
    setTimeout(() => setCopiedCmd(false), 1800);
  };

  const handleRunInTerminal = async () => {
    try {
      await api.openInTerminal(SCRIPT_UPDATE_CMD, terminalApp);
    } catch (e) {
      onNotify(t("conv.notifyTerminalFail", { err: String(e) }));
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/65 backdrop-blur-xs"
      onClick={() => !isApplying && onClose()}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="flex max-h-[84vh] w-full max-w-xl flex-col rounded-2xl border border-zinc-800 bg-zinc-900 p-5 shadow-2xl"
      >
        {/* Header */}
        <div className="mb-4 flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Sparkles className="h-4 w-4 text-indigo-400" />
            <h2 className="text-sm font-semibold text-zinc-100">
              CliOrbit · {t("update.title")}
            </h2>
          </div>
          <div className="flex items-center gap-1.5">
            {!isBuilding && !isApplying && (
              <button
                type="button"
                disabled={state.checking}
                onClick={onCheckNow}
                className="inline-flex items-center gap-1 rounded-lg border border-zinc-800 bg-zinc-950/70 px-2.5 py-1 text-[11px] text-zinc-300 transition hover:bg-zinc-800 hover:text-zinc-100 disabled:opacity-50"
              >
                <RefreshCw
                  className={`h-3 w-3 ${state.checking ? "animate-spin" : ""}`}
                />
                {state.checking ? t("update.checking") : t("update.checkNow")}
              </button>
            )}
            <button
              type="button"
              disabled={isApplying}
              onClick={onClose}
              className="rounded-lg p-1.5 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100 disabled:opacity-40"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>

        <div className="flex-1 space-y-4 overflow-y-auto pr-1 text-xs">
          {/* Version Summary Card */}
          <div className="rounded-xl border border-zinc-800 bg-zinc-950/70 p-3.5">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-center gap-2.5">
                <div>
                  <div className="text-[10.5px] text-zinc-500">
                    {t("update.currentVersion")}
                  </div>
                  <div className="mt-0.5 font-mono text-xs font-semibold text-zinc-100">
                    v{current?.version ?? "0.1.1"}
                    <span className="ml-1.5 rounded bg-zinc-800 px-1.5 py-0.5 text-[10px] font-normal text-zinc-400">
                      {current?.gitShortSha ?? "unknown"}
                    </span>
                  </div>
                </div>

                {state.checkResult && hasUpdate && (
                  <>
                    <ArrowRight className="h-3.5 w-3.5 text-zinc-500" />
                    <div>
                      <div className="text-[10.5px] text-indigo-400">
                        {t("update.latestVersion")}
                      </div>
                      <div className="mt-0.5 font-mono text-xs font-semibold text-indigo-300">
                        v
                        {state.builtVersion ??
                          state.checkResult.latestVersion ??
                          current?.version ??
                          "0.1.1"}
                        <span className="ml-1.5 rounded bg-indigo-500/20 px-1.5 py-0.5 text-[10px] font-normal text-indigo-300">
                          {state.builtShortCommit ??
                            state.checkResult.latestShortSha}
                        </span>
                      </div>
                    </div>
                  </>
                )}
              </div>

              <div className="flex items-center gap-1.5">
                {current?.branch && (
                  <span className="rounded-md border border-zinc-800 bg-zinc-900 px-2 py-0.5 font-mono text-[10.5px] text-zinc-400">
                    {t("update.branchLabel")}: {current.branch}
                  </span>
                )}
              </div>
            </div>

            {/* Status banner line */}
            <div className="mt-3 flex items-center justify-between border-t border-zinc-800/70 pt-2.5">
              {state.checking ? (
                <span className="flex items-center gap-1.5 text-zinc-400">
                  <Loader2 className="h-3.5 w-3.5 animate-spin text-indigo-400" />
                  {t("update.checking")}
                </span>
              ) : state.checkError ? (
                <span className="text-rose-400">
                  {t("update.checkFail", { err: state.checkError })}
                </span>
              ) : isReady ? (
                <span className="flex items-center gap-1.5 font-medium text-emerald-400">
                  <CheckCircle2 className="h-3.5 w-3.5" />
                  {state.statusMessage}
                </span>
              ) : hasUpdate ? (
                <span className="font-medium text-indigo-300">
                  {aheadBy > 0
                    ? t("update.availableSummary", { count: aheadBy })
                    : t("update.availableSimple")}
                </span>
              ) : state.checkResult ? (
                <span className="flex items-center gap-1.5 text-emerald-400">
                  <CheckCircle2 className="h-3.5 w-3.5" />
                  {t("update.upToDate")}
                </span>
              ) : (
                <span className="text-zinc-400">{t("update.checkNow")}</span>
              )}

              {state.checkResult?.compareUrl && hasUpdate && (
                <button
                  type="button"
                  onClick={() =>
                    void api.openExternalUrl(state.checkResult!.compareUrl!)
                  }
                  className="inline-flex items-center gap-1 text-[11px] text-indigo-400 hover:text-indigo-300 hover:underline"
                >
                  {t("update.viewOnGithub")}
                  <ExternalLink className="h-3 w-3" />
                </button>
              )}
            </div>
          </div>

          {/* 4-Step Progress Tracker while building / ready / applying */}
          {(isBuilding || isReady || isApplying || isError) && (
            <div className="space-y-2.5 rounded-xl border border-zinc-800 bg-zinc-950/70 p-3.5">
              <div className="grid grid-cols-4 gap-1.5">
                {STAGE_ORDER.map((step, idx) => {
                  const done =
                    currentStageIdx > idx || (isReady && step === "ready") || isApplying;
                  const active =
                    !done && currentStageIdx === idx && isBuilding;
                  const labelKey =
                    step === "syncing"
                      ? "update.stageSyncing"
                      : step === "deps"
                      ? "update.stageDeps"
                      : step === "building"
                      ? "update.stageBuilding"
                      : "update.stageReady";
                  return (
                    <div
                      key={step}
                      className={`flex items-center justify-center gap-1 rounded-lg border px-2 py-1.5 text-[10.5px] font-medium transition ${
                        done
                          ? "border-emerald-500/40 bg-emerald-500/15 text-emerald-300"
                          : active
                          ? "border-indigo-500/50 bg-indigo-500/20 text-indigo-200"
                          : "border-zinc-800 bg-zinc-900/60 text-zinc-500"
                      }`}
                    >
                      {done ? (
                        <Check className="h-3 w-3 shrink-0" />
                      ) : active ? (
                        <Loader2 className="h-3 w-3 shrink-0 animate-spin" />
                      ) : null}
                      <span className="truncate">{t(labelKey)}</span>
                    </div>
                  );
                })}
              </div>

              {isBuilding && (
                <p className="text-[11px] text-zinc-400">
                  {t("update.backgroundHint")}
                </p>
              )}

              {isReady && (
                <p className="text-[11px] text-emerald-300/90">
                  {t("update.readyBanner")}
                </p>
              )}

              {isError && state.buildError && (
                <div className="rounded-lg border border-rose-500/35 bg-rose-950/25 p-2.5 font-mono text-[11px] text-rose-300 whitespace-pre-wrap">
                  {state.buildError}
                </div>
              )}

              {/* Collapsible live logs */}
              {state.logs.length > 0 && (
                <div>
                  <button
                    type="button"
                    onClick={() => setShowLogs((v) => !v)}
                    className="inline-flex items-center gap-1 text-[11px] text-zinc-400 hover:text-zinc-200"
                  >
                    {showLogs ? (
                      <ChevronDown className="h-3.5 w-3.5" />
                    ) : (
                      <ChevronRight className="h-3.5 w-3.5" />
                    )}
                    {showLogs
                      ? t("update.hideLogs")
                      : t("update.showLogs", { count: state.logs.length })}
                  </button>
                  {showLogs && (
                    <div className="mt-2 max-h-44 overflow-auto rounded-lg border border-zinc-800 bg-zinc-950 p-2.5 font-mono text-[10.5px] leading-relaxed text-zinc-300">
                      {state.logs.map((line, i) => (
                        <div key={i} className="whitespace-pre-wrap break-all">
                          {line}
                        </div>
                      ))}
                      <div ref={logEndRef} />
                    </div>
                  )}
                </div>
              )}
            </div>
          )}

          {/* Active task warning when ready to restart */}
          {isReady && activeWorkCount > 0 && (
            <div className="flex items-start gap-2 rounded-xl border border-amber-500/35 bg-amber-950/15 px-3 py-2.5 text-[11.5px] text-amber-200/90">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-400" />
              <span>
                {t("update.activeTasksWarn", { count: activeWorkCount })}
              </span>
            </div>
          )}

          {/* Changelog commits */}
          {state.checkResult && state.checkResult.commits.length > 0 && (
            <div className="space-y-1.5">
              <div className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-zinc-500">
                <GitCommitHorizontal className="h-3.5 w-3.5" />
                {t("update.changelogTitle")}
              </div>
              <div className="max-h-48 space-y-1 overflow-y-auto rounded-xl border border-zinc-800 bg-zinc-950/60 p-2">
                {state.checkResult.commits.map((c) => (
                  <div
                    key={c.sha}
                    className="flex items-start justify-between gap-2 rounded-lg px-2 py-1.5 hover:bg-zinc-900/70"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-[11.5px] text-zinc-200">
                        {c.message}
                      </div>
                      <div className="mt-0.5 flex items-center gap-2 font-mono text-[10px] text-zinc-500">
                        <span className="text-indigo-400/90">{c.sha}</span>
                        {c.author && <span>{c.author}</span>}
                      </div>
                    </div>
                    {c.date && (
                      <span className="shrink-0 font-mono text-[10px] text-zinc-500">
                        {formatShortDate(c.date)}
                      </span>
                    )}
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* Fallback note when auto-update cannot swap in-place (dev mode or non-writable dir) */}
          {current && !current.canAutoUpdate && (
            <div className="space-y-2 rounded-xl border border-zinc-800 bg-zinc-950/60 p-3 text-[11px] text-zinc-400">
              {current.cannotUpdateReason && <p>{current.cannotUpdateReason}</p>}
              <div className="flex flex-wrap items-center gap-2 pt-0.5">
                <button
                  type="button"
                  onClick={() => void handleRunInTerminal()}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-indigo-500/40 bg-indigo-500/15 px-2.5 py-1.5 text-[11px] font-medium text-indigo-300 transition hover:bg-indigo-500/25"
                >
                  <Terminal className="h-3.5 w-3.5" />
                  {t("update.openTerminalUpdate")}
                </button>
                <button
                  type="button"
                  onClick={() => void handleCopyCmd()}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-800 bg-zinc-900 px-2.5 py-1.5 text-[11px] text-zinc-300 transition hover:bg-zinc-800"
                >
                  {copiedCmd ? (
                    <Check className="h-3.5 w-3.5 text-emerald-400" />
                  ) : (
                    <Copy className="h-3.5 w-3.5" />
                  )}
                  {copiedCmd
                    ? t("update.copiedScriptCmd")
                    : t("update.copyScriptCmd")}
                </button>
              </div>
            </div>
          )}
        </div>

        {/* Footer Actions */}
        <div className="mt-4 flex items-center justify-end gap-2 border-t border-zinc-800/80 pt-3">
          {isApplying ? (
            <button
              type="button"
              disabled
              className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-500/80 px-4 py-1.5 text-xs font-medium text-white"
            >
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
              {t("update.applying")}
            </button>
          ) : isReady ? (
            <>
              <button
                type="button"
                onClick={onClose}
                className="rounded-lg border border-zinc-700 bg-zinc-800/80 px-3 py-1.5 text-xs text-zinc-300 transition hover:bg-zinc-800 hover:text-zinc-100"
              >
                {t("update.restartLater")}
              </button>
              <button
                type="button"
                onClick={onApplyRestart}
                className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-500 px-4 py-1.5 text-xs font-medium text-white transition hover:bg-emerald-400"
              >
                <RotateCw className="h-3.5 w-3.5" />
                {t("update.restartAndApply")}
              </button>
            </>
          ) : isBuilding ? (
            <>
              <button
                type="button"
                onClick={onCancelBuild}
                className="rounded-lg border border-rose-500/40 bg-rose-500/15 px-3 py-1.5 text-xs font-medium text-rose-300 transition hover:bg-rose-500/25"
              >
                {t("update.cancelBuild")}
              </button>
              <button
                type="button"
                onClick={onClose}
                className="rounded-lg border border-zinc-700 bg-zinc-800/80 px-3 py-1.5 text-xs text-zinc-200 transition hover:bg-zinc-800"
              >
                {t("common.close")}
              </button>
            </>
          ) : (
            <>
              <button
                type="button"
                onClick={onClose}
                className="rounded-lg border border-zinc-700 bg-zinc-800/80 px-3 py-1.5 text-xs text-zinc-300 transition hover:bg-zinc-800 hover:text-zinc-100"
              >
                {t("common.close")}
              </button>
              {current?.canAutoUpdate && (hasUpdate || isError) && (
                <button
                  type="button"
                  onClick={onStartBuild}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-500 px-4 py-1.5 text-xs font-medium text-white transition hover:bg-indigo-400"
                >
                  <Download className="h-3.5 w-3.5" />
                  {isError ? t("update.retryBuild") : t("update.startBuild")}
                </button>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}
