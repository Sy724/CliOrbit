import { useEffect, useRef, useState } from "react";
import {
  AlertCircle,
  CheckCircle2,
  FolderOpen,
  GitBranch,
  GitCommitHorizontal,
  GitFork,
  GitMerge,
  Loader2,
  Sparkles,
  Trash2,
  Wand2,
  X,
} from "lucide-react";
import { api } from "../../api";
import { useI18n } from "../../i18n";
import { stripAttachedFilesHeader } from "../../utils/attachments";
import type {
  GitStatusReport,
  WorkflowDeliveryAction,
  WorkflowRun,
  WorktreeMergeStrategy,
  WorktreeStatusReport,
} from "../../types";

type ModalAction = WorkflowDeliveryAction | "discard";

const STRATEGY_STORAGE_KEY = "cliorbit.wf.mergeStrategy";

function loadSavedStrategy(): WorktreeMergeStrategy {
  try {
    const raw = localStorage.getItem(STRATEGY_STORAGE_KEY);
    if (raw === "squash" || raw === "merge_commit" || raw === "rebase_ff") {
      return raw;
    }
  } catch {
    // ignore
  }
  return "squash";
}

function buildQuickFallbackMessage(goal: string, locale: "zh" | "en"): string {
  const firstLine = stripAttachedFilesHeader(goal)
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find(Boolean);
  if (!firstLine) {
    return locale === "en"
      ? "feat: apply workflow changes"
      : "feat: 应用工作流变更";
  }
  const lower = firstLine.toLowerCase();
  const type = ["fix", "bug", "error", "crash", "修复", "报错", "异常"].some((k) =>
    lower.includes(k)
  )
    ? "fix"
    : ["refactor", "optimize", "重构", "优化"].some((k) => lower.includes(k))
      ? "refactor"
      : "feat";
  const clipped =
    firstLine.length > 60 ? `${firstLine.slice(0, 60)}…` : firstLine;
  return `${type}: ${clipped}`;
}

interface WorkflowDeliveryModalProps {
  run: WorkflowRun;
  wtStatus: WorktreeStatusReport | null;
  gitInfo: GitStatusReport | null;
  onViewDiff: () => void;
  onDelivered: (message: string, cleanedUp: boolean) => void;
  onClose: () => void;
}

export function WorkflowDeliveryModal({
  run,
  wtStatus,
  gitInfo,
  onViewDiff,
  onDelivered,
  onClose,
}: WorkflowDeliveryModalProps) {
  const { locale, t } = useI18n();
  const isWorktree = Boolean(run.worktreePath && !run.worktreeCleaned && wtStatus);

  const [action, setAction] = useState<ModalAction>("merge");
  const [strategy, setStrategy] = useState<WorktreeMergeStrategy>(() =>
    loadSavedStrategy()
  );
  const [cleanupAfter, setCleanupAfter] = useState(true);
  const [commitOnlyCleanup, setCommitOnlyCleanup] = useState(false);
  const [branchName, setBranchName] = useState(
    wtStatus?.branch ?? run.worktreeBranch ?? ""
  );
  const [discardConfirmed, setDiscardConfirmed] = useState(false);

  const [commitLang, setCommitLang] = useState<"zh" | "en">(
    locale === "en" ? "en" : "zh"
  );
  const [commitMessage, setCommitMessage] = useState(() =>
    buildQuickFallbackMessage(run.goal, locale === "en" ? "en" : "zh")
  );
  const [msgSource, setMsgSource] = useState<"ai" | "heuristic">("heuristic");
  const [generatingMsg, setGeneratingMsg] = useState(false);
  const [pendingAiSuggestion, setPendingAiSuggestion] = useState<string | null>(
    null
  );
  const userEditedRef = useRef(false);
  const requestSeqRef = useRef(0);

  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const runGenerateCommit = (lang: "zh" | "en", forceOverwrite = false) => {
    const seq = ++requestSeqRef.current;
    setGeneratingMsg(true);
    setPendingAiSuggestion(null);
    api
      .workflowGenerateCommitMessage(run.id, lang)
      .then((res) => {
        if (seq !== requestSeqRef.current) return;
        const nextMsg = res.message.trim();
        if (!nextMsg) return;
        if (forceOverwrite || !userEditedRef.current) {
          setCommitMessage(nextMsg);
          setMsgSource(res.source);
          if (forceOverwrite) userEditedRef.current = false;
        } else if (res.source === "ai" && nextMsg !== commitMessage.trim()) {
          setPendingAiSuggestion(nextMsg);
        }
      })
      .catch(() => {
        // Keep current message silently on error
      })
      .finally(() => {
        if (seq === requestSeqRef.current) {
          setGeneratingMsg(false);
        }
      });
  };

  useEffect(() => {
    runGenerateCommit(commitLang, false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [run.id]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !submitting) {
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [onClose, submitting]);

  const handleSelectStrategy = (next: WorktreeMergeStrategy) => {
    setStrategy(next);
    try {
      localStorage.setItem(STRATEGY_STORAGE_KEY, next);
    } catch {
      // ignore
    }
  };

  const handleSubmit = async () => {
    if (submitting) return;
    setErrorMsg(null);
    setSubmitting(true);
    try {
      if (!isWorktree) {
        const msg =
          commitMessage.trim() || buildQuickFallbackMessage(run.goal, commitLang);
        await api.gitCommit(run.workspacePath, msg, true);
        onDelivered(t("wf.deliveryCommitted", { msg }), false);
        return;
      }

      if (action === "discard") {
        await api.workflowCleanupWorktree(run.id, true);
        onDelivered(t("wf.worktreeCleanedToast"), true);
        return;
      }

      const trimmedBranch = branchName.trim();
      const res = await api.workflowDeliverWorktree({
        runId: run.id,
        action,
        strategy: action === "merge" ? strategy : null,
        commitMessage:
          commitMessage.trim() || buildQuickFallbackMessage(run.goal, commitLang),
        newBranchName:
          action === "commit_only" &&
          trimmedBranch &&
          trimmedBranch !== wtStatus?.branch
            ? trimmedBranch
            : null,
        cleanupAfter: action === "commit_only" ? commitOnlyCleanup : cleanupAfter,
      });
      onDelivered(res.message, res.cleanedUp);
    } catch (err) {
      setErrorMsg(String(err));
    } finally {
      setSubmitting(false);
    }
  };

  const showCommitEditor =
    !isWorktree || action === "merge" || action === "commit_only";
  const fileCount = isWorktree
    ? wtStatus?.uncommittedFiles ?? 0
    : gitInfo?.files.length ?? 0;
  const additions = isWorktree
    ? wtStatus?.totalAdditions ?? 0
    : gitInfo?.totalAdditions ?? 0;
  const deletions = isWorktree
    ? wtStatus?.totalDeletions ?? 0
    : gitInfo?.totalDeletions ?? 0;
  const targetBranch = wtStatus?.mainCurrentBranch ?? "main";

  const canSubmit = (() => {
    if (submitting) return false;
    if (!isWorktree) return commitMessage.trim().length > 0;
    if (action === "merge") {
      return !wtStatus?.mainDirty && commitMessage.trim().length > 0;
    }
    if (action === "commit_only") {
      return commitMessage.trim().length > 0 && branchName.trim().length > 0;
    }
    if (action === "discard") {
      return discardConfirmed;
    }
    return true;
  })();

  const submitLabel = (() => {
    if (submitting) return t("wf.deliveryProcessing");
    if (!isWorktree) return t("wf.deliverySubmitDirect");
    switch (action) {
      case "merge":
        return t("wf.deliverySubmitMerge", { branch: targetBranch });
      case "commit_only":
        return t("wf.deliverySubmitCommitOnly");
      case "apply_uncommitted":
        return t("wf.deliverySubmitApply");
      case "discard":
        return t("wf.deliverySubmitDiscard");
    }
  })();

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4"
      onClick={() => {
        if (!submitting) onClose();
      }}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="flex max-h-[90vh] w-full max-w-2xl flex-col overflow-hidden rounded-2xl border border-zinc-800 bg-zinc-900 shadow-2xl"
      >
        {/* Header */}
        <div className="flex shrink-0 items-start justify-between gap-3 border-b border-zinc-800 px-5 py-3.5">
          <div className="space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              {isWorktree ? (
                <GitFork className="h-4 w-4 text-cyan-400" />
              ) : (
                <CheckCircle2 className="h-4 w-4 text-emerald-400" />
              )}
              <h2 className="text-sm font-semibold text-zinc-100">
                {isWorktree
                  ? t("wf.deliveryModalTitle")
                  : t("wf.deliveryModalTitleDirect")}
              </h2>
              {isWorktree && wtStatus && (
                <span className="rounded bg-cyan-500/15 px-1.5 py-0.5 font-mono text-micro text-cyan-300">
                  {wtStatus.branch} → {wtStatus.mainCurrentBranch}
                </span>
              )}
            </div>
            <div className="flex flex-wrap items-center gap-2 text-micro text-zinc-400">
              {fileCount > 0 && (
                <span className="rounded bg-amber-500/15 px-1.5 py-0.5 text-amber-300">
                  {t("wf.worktreeUncommitted", { count: fileCount })}
                </span>
              )}
              {isWorktree && wtStatus && wtStatus.aheadCommits > 0 && (
                <span className="rounded bg-emerald-500/15 px-1.5 py-0.5 text-emerald-300">
                  {t("wf.worktreeAhead", { count: wtStatus.aheadCommits })}
                </span>
              )}
              {(additions > 0 || deletions > 0) && (
                <span className="font-mono text-zinc-400">
                  +{additions} / -{deletions}
                </span>
              )}
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-1.5">
            <button
              type="button"
              onClick={() => {
                onClose();
                onViewDiff();
              }}
              className="inline-flex h-7 items-center gap-1 rounded-md border border-zinc-700 bg-zinc-800/80 px-2 text-micro text-zinc-300 transition hover:bg-zinc-800 hover:text-zinc-100"
            >
              <GitBranch className="h-3 w-3" />
              {t("wf.deliveryViewDiff")}
            </button>
            {isWorktree && run.worktreePath && (
              <button
                type="button"
                onClick={() =>
                  run.worktreePath && void api.revealInFinder(run.worktreePath)
                }
                className="inline-flex h-7 items-center gap-1 rounded-md border border-zinc-700 bg-zinc-800/80 px-2 text-micro text-zinc-300 transition hover:bg-zinc-800 hover:text-zinc-100"
              >
                <FolderOpen className="h-3 w-3" />
                {t("wf.worktreeOpenDir")}
              </button>
            )}
            <button
              type="button"
              disabled={submitting}
              onClick={onClose}
              className="btn-icon-ghost p-1.5 disabled:opacity-40"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>

        {/* Body */}
        <div className="flex-1 space-y-4 overflow-y-auto px-5 py-4">
          {isWorktree && (
            <div className="space-y-2">
              <div className="text-caption font-medium text-zinc-400">
                {t("wf.deliveryActionLabel")}
              </div>
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                {(
                  [
                    {
                      id: "merge" as const,
                      title: t("wf.deliveryActionMerge"),
                      desc: t("wf.deliveryActionMergeDesc"),
                      icon: <GitMerge className="h-4 w-4 text-cyan-400" />,
                    },
                    {
                      id: "commit_only" as const,
                      title: t("wf.deliveryActionCommitOnly"),
                      desc: t("wf.deliveryActionCommitOnlyDesc"),
                      icon: (
                        <GitCommitHorizontal className="h-4 w-4 text-emerald-400" />
                      ),
                    },
                    {
                      id: "apply_uncommitted" as const,
                      title: t("wf.deliveryActionApply"),
                      desc: t("wf.deliveryActionApplyDesc"),
                      icon: <GitBranch className="h-4 w-4 text-indigo-400" />,
                    },
                    {
                      id: "discard" as const,
                      title: t("wf.deliveryActionDiscard"),
                      desc: t("wf.deliveryActionDiscardDesc"),
                      icon: <Trash2 className="h-4 w-4 text-rose-400" />,
                    },
                  ] as const
                ).map((opt) => {
                  const selected = action === opt.id;
                  const danger = opt.id === "discard";
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      onClick={() => {
                        setAction(opt.id);
                        setErrorMsg(null);
                      }}
                      className={`flex items-start gap-2.5 rounded-xl border p-3 text-left transition ${
                        selected
                          ? danger
                            ? "border-rose-500/60 bg-rose-500/10"
                            : "border-cyan-500/60 bg-cyan-500/10"
                          : "border-zinc-800 bg-zinc-950/60 hover:border-zinc-700"
                      }`}
                    >
                      <span className="mt-0.5 shrink-0">{opt.icon}</span>
                      <div className="min-w-0">
                        <div className="text-xs font-semibold text-zinc-100">
                          {opt.title}
                        </div>
                        <p className="mt-0.5 text-micro leading-relaxed text-zinc-400">
                          {opt.desc}
                        </p>
                      </div>
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          {/* Action-specific options */}
          {isWorktree && action === "merge" && (
            <div className="space-y-2.5 rounded-xl border border-zinc-800 bg-zinc-950/60 p-3.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-caption font-medium text-zinc-300">
                  {t("wf.deliveryStrategyLabel")}
                </span>
                <div className="grid grid-cols-3 gap-0.5 rounded-lg bg-zinc-900 p-0.5">
                  {(
                    [
                      {
                        id: "squash" as const,
                        label: t("wf.deliveryStrategySquash"),
                      },
                      {
                        id: "merge_commit" as const,
                        label: t("wf.deliveryStrategyMerge"),
                      },
                      {
                        id: "rebase_ff" as const,
                        label: t("wf.deliveryStrategyRebase"),
                      },
                    ] as const
                  ).map((item) => (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => handleSelectStrategy(item.id)}
                      className={`rounded-md px-2.5 py-1 text-micro font-medium transition ${
                        strategy === item.id
                          ? "bg-zinc-800 text-zinc-100 shadow-xs"
                          : "text-zinc-500 hover:text-zinc-300"
                      }`}
                    >
                      {item.label}
                    </button>
                  ))}
                </div>
              </div>
              <p className="text-micro text-zinc-400">
                {strategy === "squash"
                  ? t("wf.deliveryStrategyHintSquash")
                  : strategy === "merge_commit"
                    ? t("wf.deliveryStrategyHintMerge")
                    : t("wf.deliveryStrategyHintRebase")}
              </p>
              <label className="flex cursor-pointer items-center gap-2 text-xs text-zinc-300">
                <input
                  type="checkbox"
                  className="accent-cyan-500"
                  checked={cleanupAfter}
                  onChange={(e) => setCleanupAfter(e.target.checked)}
                />
                <span>{t("wf.worktreeCleanupAfter")}</span>
              </label>
              {wtStatus?.mainDirty && (
                <div className="rounded-lg border border-amber-500/35 bg-amber-500/10 px-3 py-2 text-micro text-amber-200">
                  {t("wf.worktreeMainDirty")}
                </div>
              )}
            </div>
          )}

          {isWorktree && action === "commit_only" && (
            <div className="space-y-2.5 rounded-xl border border-zinc-800 bg-zinc-950/60 p-3.5">
              <div>
                <label className="mb-1.5 block text-caption font-medium text-zinc-300">
                  {t("wf.deliveryBranchRename")}
                </label>
                <input
                  type="text"
                  value={branchName}
                  onChange={(e) => setBranchName(e.target.value)}
                  className="h-8 w-full rounded-lg border border-zinc-800 bg-zinc-900 px-3 font-mono text-xs text-zinc-100 outline-none focus:border-emerald-500/60"
                />
              </div>
              <label className="flex cursor-pointer items-center gap-2 text-xs text-zinc-300">
                <input
                  type="checkbox"
                  className="accent-emerald-500"
                  checked={commitOnlyCleanup}
                  onChange={(e) => setCommitOnlyCleanup(e.target.checked)}
                />
                <span>{t("wf.deliveryCommitOnlyCleanup")}</span>
              </label>
            </div>
          )}

          {isWorktree && action === "apply_uncommitted" && (
            <div className="rounded-xl border border-zinc-800 bg-zinc-950/60 p-3.5">
              <label className="flex cursor-pointer items-center gap-2 text-xs text-zinc-300">
                <input
                  type="checkbox"
                  className="accent-indigo-500"
                  checked={cleanupAfter}
                  onChange={(e) => setCleanupAfter(e.target.checked)}
                />
                <span>{t("wf.worktreeCleanupAfter")}</span>
              </label>
            </div>
          )}

          {isWorktree && action === "discard" && (
            <div className="rounded-xl border border-rose-500/35 bg-rose-950/20 p-3.5">
              <label className="flex cursor-pointer items-center gap-2 text-xs text-rose-200">
                <input
                  type="checkbox"
                  className="accent-rose-500"
                  checked={discardConfirmed}
                  onChange={(e) => setDiscardConfirmed(e.target.checked)}
                />
                <span>{t("wf.deliveryDiscardConfirm")}</span>
              </label>
            </div>
          )}

          {/* Smart AI Diff-based Commit Message Editor */}
          {showCommitEditor && (
            <div className="space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <label className="text-caption font-medium text-zinc-300">
                    {t("wf.deliveryCommitMsgLabel")}
                  </label>
                  <span
                    className={`inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-micro font-medium ${
                      msgSource === "ai"
                        ? "bg-purple-500/15 text-purple-300"
                        : "bg-zinc-800 text-zinc-400"
                    }`}
                  >
                    <Sparkles className="h-2.5 w-2.5" />
                    {msgSource === "ai"
                      ? t("wf.deliveryAiBadge")
                      : t("wf.deliveryHeuristicBadge")}
                  </span>
                </div>
                <div className="flex items-center gap-1.5">
                  <div className="grid grid-cols-2 gap-0.5 rounded-md bg-zinc-950 p-0.5 text-micro">
                    {(["zh", "en"] as const).map((lang) => (
                      <button
                        key={lang}
                        type="button"
                        onClick={() => {
                          setCommitLang(lang);
                          runGenerateCommit(lang, !userEditedRef.current);
                        }}
                        className={`rounded px-2 py-0.5 font-medium transition ${
                          commitLang === lang
                            ? "bg-zinc-800 text-zinc-100"
                            : "text-zinc-500 hover:text-zinc-300"
                        }`}
                      >
                        {lang === "zh" ? "中文" : "EN"}
                      </button>
                    ))}
                  </div>
                  <button
                    type="button"
                    disabled={generatingMsg}
                    onClick={() => runGenerateCommit(commitLang, true)}
                    className="inline-flex h-6 items-center gap-1 rounded-md border border-purple-500/35 bg-purple-500/15 px-2 text-micro font-medium text-purple-300 transition hover:bg-purple-500/25 disabled:opacity-50"
                  >
                    {generatingMsg ? (
                      <Loader2 className="h-3 w-3 animate-spin" />
                    ) : (
                      <Wand2 className="h-3 w-3" />
                    )}
                    {generatingMsg
                      ? t("wf.deliveryAiGenerating")
                      : t("wf.deliveryAiRegenerate")}
                  </button>
                </div>
              </div>

              <textarea
                rows={4}
                value={commitMessage}
                onChange={(e) => {
                  userEditedRef.current = true;
                  setCommitMessage(e.target.value);
                  setPendingAiSuggestion(null);
                }}
                placeholder={t("wf.deliveryCommitPlaceholder")}
                className="w-full resize-y rounded-xl border border-zinc-800 bg-zinc-950 px-3 py-2.5 font-mono text-xs leading-relaxed text-zinc-100 outline-none focus:border-cyan-500/60"
              />

              {pendingAiSuggestion && (
                <div className="flex items-center justify-between gap-2 rounded-lg border border-purple-500/35 bg-purple-500/10 px-3 py-2 text-micro text-purple-200">
                  <span className="truncate">
                    {t("wf.deliveryAiSuggestionReady")}:{" "}
                    <code className="font-mono text-purple-100">
                      {pendingAiSuggestion.split("\n")[0]}
                    </code>
                  </span>
                  <button
                    type="button"
                    onClick={() => {
                      setCommitMessage(pendingAiSuggestion);
                      setMsgSource("ai");
                      setPendingAiSuggestion(null);
                      userEditedRef.current = false;
                    }}
                    className="shrink-0 rounded bg-purple-500/30 px-2 py-0.5 font-medium text-purple-100 transition hover:bg-purple-500/45"
                  >
                    {t("wf.deliveryApplyAiSuggestion")}
                  </button>
                </div>
              )}
            </div>
          )}

          {errorMsg && (
            <div className="flex items-start gap-2 rounded-xl border border-rose-500/40 bg-rose-950/30 px-3.5 py-2.5 text-xs text-rose-200">
              <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-rose-400" />
              <pre className="min-w-0 flex-1 whitespace-pre-wrap font-mono text-[11px] leading-relaxed">
                {errorMsg}
              </pre>
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="flex shrink-0 items-center justify-end gap-2 border-t border-zinc-800 px-5 py-3">
          <button
            type="button"
            disabled={submitting}
            onClick={onClose}
            className="h-8 rounded-lg border border-zinc-700 bg-zinc-800/80 px-3 text-xs font-medium text-zinc-300 transition hover:bg-zinc-800 hover:text-zinc-100 disabled:opacity-40"
          >
            {t("common.cancel")}
          </button>
          <button
            type="button"
            disabled={!canSubmit}
            onClick={() => void handleSubmit()}
            className={`inline-flex h-8 items-center gap-1.5 rounded-lg px-4 text-xs font-medium text-white transition disabled:opacity-40 ${
              isWorktree && action === "discard"
                ? "bg-rose-600 hover:bg-rose-500"
                : isWorktree && action === "merge"
                  ? "bg-cyan-600 hover:bg-cyan-500"
                  : "bg-emerald-600 hover:bg-emerald-500"
            }`}
          >
            {submitting && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
            {submitLabel}
          </button>
        </div>
      </div>
    </div>
  );
}
