import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  ArrowDown,
  ArrowUp,
  Check,
  GitBranch,
  GitCommitHorizontal,
  Loader2,
  Plus,
  RefreshCw,
  Search,
} from "lucide-react";
import { api } from "../api";
import { useI18n } from "../i18n";
import { isImeComposingKeyEvent } from "../utils/ime";
import type { GitStatusReport } from "../types";

interface SummaryCardProps {
  workspacePath: string | null;
  gitInfo: GitStatusReport | null;
  loadingGit: boolean;
  mode: "panel" | "popover";
  onRefreshGit: () => void;
  onOpenChangesTab: () => void;
  onNotify: (msg: string) => void;
  onOverlayInteractEnter?: () => void;
  onOverlayInteractLeave?: () => void;
  onSubViewActiveChange?: (active: boolean) => void;
}

type SubView = "menu" | "branches" | "commit";

function shortRepoName(path: string | null | undefined): string {
  if (!path) return "";
  const parts = path.split("/").filter(Boolean);
  return parts.length > 0 ? parts[parts.length - 1] : path;
}

export function SummaryCard({
  workspacePath,
  gitInfo,
  loadingGit,
  mode,
  onRefreshGit,
  onOpenChangesTab,
  onNotify,
  onOverlayInteractEnter,
  onOverlayInteractLeave,
  onSubViewActiveChange,
}: SummaryCardProps) {
  const { t } = useI18n();
  const [hovered, setHovered] = useState(false);
  const [subView, setSubView] = useState<SubView>("menu");
  const [branchQuery, setBranchQuery] = useState("");
  const [creatingBranch, setCreatingBranch] = useState(false);
  const [newBranchName, setNewBranchName] = useState("");
  const [commitMsg, setCommitMsg] = useState("");
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [menuPos, setMenuPos] = useState<{ left: number; top: number } | null>(
    null
  );

  const leaveTimerRef = useRef<number | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const cardButtonRef = useRef<HTMLButtonElement>(null);
  const menuPortalRef = useRef<HTMLDivElement>(null);

  const clearLeaveTimer = () => {
    if (leaveTimerRef.current !== null) {
      window.clearTimeout(leaveTimerRef.current);
      leaveTimerRef.current = null;
    }
  };

  const handleEnter = () => {
    clearLeaveTimer();
    setHovered(true);
    onOverlayInteractEnter?.();
  };

  const handleLeave = () => {
    if (subView !== "menu") return;
    clearLeaveTimer();
    leaveTimerRef.current = window.setTimeout(() => {
      setHovered(false);
    }, 150);
    onOverlayInteractLeave?.();
  };

  useEffect(() => () => clearLeaveTimer(), []);

  useEffect(() => {
    onSubViewActiveChange?.(subView !== "menu");
  }, [subView, onSubViewActiveChange]);

  useEffect(() => {
    if (subView === "menu") return;
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (
        !rootRef.current?.contains(target) &&
        !menuPortalRef.current?.contains(target)
      ) {
        setSubView("menu");
        setHovered(false);
        setCreatingBranch(false);
        setBranchQuery("");
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        setSubView("menu");
        setCreatingBranch(false);
        setBranchQuery("");
      }
    };
    document.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [subView]);

  const repoRoot = gitInfo?.repoRoot ?? workspacePath;
  const repoName = shortRepoName(repoRoot);
  const filteredBranches = useMemo(() => {
    const all = gitInfo?.branches ?? [];
    const q = branchQuery.trim().toLowerCase();
    if (!q) return all;
    return all.filter((b) => b.toLowerCase().includes(q));
  }, [gitInfo?.branches, branchQuery]);

  const hasChanges =
    Boolean(gitInfo?.isRepo) &&
    ((gitInfo?.files.length ?? 0) > 0 ||
      (gitInfo?.totalAdditions ?? 0) > 0 ||
      (gitInfo?.totalDeletions ?? 0) > 0);

  const handlePull = async () => {
    if (!gitInfo?.repoRoot) return;
    setBusyAction("pull");
    try {
      const out = await api.gitPull(gitInfo.repoRoot);
      onNotify(t("drawer.gitNotifyPull", { msg: out ? out.slice(0, 60) : "OK" }));
      onRefreshGit();
    } catch (err) {
      onNotify(t("drawer.gitNotifyFail", { err: String(err) }));
    } finally {
      setBusyAction(null);
    }
  };

  const handlePush = async () => {
    if (!gitInfo?.repoRoot) return;
    setBusyAction("push");
    try {
      await api.gitPush(gitInfo.repoRoot);
      onNotify(t("drawer.gitNotifyPush", { msg: "OK" }));
      onRefreshGit();
    } catch (err) {
      onNotify(t("drawer.gitNotifyFail", { err: String(err) }));
    } finally {
      setBusyAction(null);
    }
  };

  const handleSwitchBranch = async (branch: string, createNew: boolean) => {
    if (!gitInfo?.repoRoot) return;
    const target = branch.trim();
    if (!target) return;
    if (!createNew && target === gitInfo.branch) {
      setSubView("menu");
      setHovered(false);
      return;
    }
    setBusyAction("branch");
    try {
      await api.gitCheckoutBranch(gitInfo.repoRoot, target, createNew);
      setNewBranchName("");
      setCreatingBranch(false);
      setBranchQuery("");
      setSubView("menu");
      setHovered(false);
      onNotify(
        t(createNew ? "drawer.gitBranchCreated" : "drawer.gitBranchSwitched", {
          branch: target,
        })
      );
      onRefreshGit();
    } catch (err) {
      onNotify(t("drawer.gitNotifyFail", { err: String(err) }));
    } finally {
      setBusyAction(null);
    }
  };

  const handleCommit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!gitInfo?.repoRoot || !commitMsg.trim()) return;
    setBusyAction("commit");
    try {
      const msg = commitMsg.trim();
      await api.gitCommit(gitInfo.repoRoot, msg, true);
      setCommitMsg("");
      setSubView("menu");
      setHovered(false);
      onNotify(t("drawer.gitNotifyCommit", { msg: msg.slice(0, 48) }));
      onRefreshGit();
    } catch (err) {
      onNotify(t("drawer.gitNotifyFail", { err: String(err) }));
    } finally {
      setBusyAction(null);
    }
  };

  const showFloatingMenu = Boolean(gitInfo?.isRepo) && (hovered || subView !== "menu");

  useLayoutEffect(() => {
    if (!showFloatingMenu || !cardButtonRef.current) {
      setMenuPos(null);
      return;
    }
    const updatePos = () => {
      if (!cardButtonRef.current) return;
      const rect = cardButtonRef.current.getBoundingClientRect();
      const menuWidth = subView === "menu" ? 176 : 256;
      const menuHeight =
        menuPortalRef.current?.offsetHeight || (subView === "menu" ? 168 : 290);
      const pad = 8;
      if (rect.left - menuWidth - pad >= pad) {
        setMenuPos({
          left: rect.left - menuWidth - pad,
          top: Math.max(
            pad,
            Math.min(window.innerHeight - menuHeight - pad, rect.top)
          ),
        });
      } else {
        setMenuPos({
          left: Math.max(
            pad,
            Math.min(window.innerWidth - menuWidth - pad, rect.right - menuWidth)
          ),
          top: Math.max(
            pad,
            Math.min(window.innerHeight - menuHeight - pad, rect.bottom + 6)
          ),
        });
      }
    };
    updatePos();
    window.addEventListener("resize", updatePos);
    return () => window.removeEventListener("resize", updatePos);
  }, [showFloatingMenu, subView, filteredBranches.length, creatingBranch]);

  return (
    <div ref={rootRef} className={mode === "panel" ? "p-3" : "w-[300px] p-3"}>
      <div className="mb-2 flex items-center justify-between px-1">
        <span className="text-caption font-medium text-zinc-400">
          {t("summary.changesSection")}
        </span>
        {gitInfo?.isRepo && (
          <button
            type="button"
            onClick={onRefreshGit}
            disabled={loadingGit}
            title={t("drawer.gitRefreshTooltip")}
            className="rounded p-0.5 text-zinc-500 transition hover:bg-zinc-800 hover:text-zinc-200 disabled:opacity-50"
          >
            <RefreshCw
              className={`h-3 w-3 ${loadingGit ? "animate-spin" : ""}`}
            />
          </button>
        )}
      </div>

      {!workspacePath || !gitInfo?.isRepo ? (
        <div className="rounded-xl border border-zinc-800/80 bg-zinc-900/50 px-3 py-2.5 text-xs text-zinc-500">
          {loadingGit ? t("drawer.gitLoading") : t("summary.noRepo")}
        </div>
      ) : (
        <div
          className="relative"
          onMouseEnter={handleEnter}
          onMouseLeave={handleLeave}
        >
          {/* Main clickable summary row -> opens Changes tab */}
          <button
            ref={cardButtonRef}
            type="button"
            onClick={onOpenChangesTab}
            className="flex w-full items-center justify-between gap-2 rounded-xl border border-zinc-800/80 bg-zinc-900/70 px-3 py-2.5 text-left text-xs transition hover:border-zinc-700 hover:bg-zinc-800/70"
          >
            <span className="flex min-w-0 items-center gap-2 text-zinc-200">
              <GitBranch className="h-3.5 w-3.5 shrink-0 text-zinc-400" />
              <span className="truncate font-medium">
                {repoName ? `${repoName} · ` : ""}
                {gitInfo.branch}
              </span>
            </span>
            {hasChanges ? (
              <span className="flex shrink-0 items-center gap-1.5 font-mono text-micro font-semibold">
                <span className="text-emerald-400">
                  +{gitInfo.totalAdditions.toLocaleString()}
                </span>
                <span className="text-rose-400">
                  -{gitInfo.totalDeletions.toLocaleString()}
                </span>
              </span>
            ) : (
              <span className="shrink-0 text-micro text-zinc-500">
                {t("summary.clean")}
              </span>
            )}
          </button>

          {/* Portaled hover Git menu & interactive sub-menus (never clipped by panel overflow) */}
          {showFloatingMenu &&
            createPortal(
              <div
                ref={menuPortalRef}
                data-summary-portal="true"
                onMouseEnter={handleEnter}
                onMouseLeave={handleLeave}
                style={{
                  left: menuPos ? `${menuPos.left}px` : "-9999px",
                  top: menuPos ? `${menuPos.top}px` : "-9999px",
                  opacity: menuPos ? 1 : 0,
                }}
                className={`fixed z-[9999] rounded-xl border border-zinc-700/80 bg-zinc-900/95 shadow-2xl backdrop-blur-md transition-opacity duration-75 ${
                  subView === "menu" ? "w-[176px] p-1.5" : "w-[256px] p-2"
                }`}
              >
              {subView === "menu" ? (
                <div className="space-y-0.5 text-xs">
                  <button
                    type="button"
                    disabled={busyAction !== null || !hasChanges}
                    onClick={() => setSubView("commit")}
                    className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-zinc-200 transition hover:bg-zinc-800 disabled:cursor-not-allowed disabled:opacity-45"
                  >
                    <GitCommitHorizontal className="h-3.5 w-3.5 shrink-0 text-zinc-400" />
                    <span>{t("summary.actionCommit")}</span>
                  </button>
                  <button
                    type="button"
                    disabled={busyAction !== null}
                    onClick={() => void handlePush()}
                    className="flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-zinc-200 transition hover:bg-zinc-800 disabled:opacity-50"
                  >
                    <span className="flex items-center gap-2">
                      {busyAction === "push" ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin text-zinc-400" />
                      ) : (
                        <ArrowUp className="h-3.5 w-3.5 shrink-0 text-zinc-400" />
                      )}
                      <span>{t("summary.actionPush")}</span>
                    </span>
                    {gitInfo.ahead > 0 && (
                      <span className="font-mono text-micro text-zinc-400">
                        {gitInfo.ahead}
                      </span>
                    )}
                  </button>
                  <button
                    type="button"
                    disabled={busyAction !== null}
                    onClick={() => void handlePull()}
                    className="flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-zinc-200 transition hover:bg-zinc-800 disabled:opacity-50"
                  >
                    <span className="flex items-center gap-2">
                      {busyAction === "pull" ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin text-zinc-400" />
                      ) : (
                        <ArrowDown className="h-3.5 w-3.5 shrink-0 text-zinc-400" />
                      )}
                      <span>{t("summary.actionPull")}</span>
                    </span>
                    {gitInfo.behind > 0 && (
                      <span className="font-mono text-micro text-zinc-400">
                        {gitInfo.behind}
                      </span>
                    )}
                  </button>
                  <div className="my-1 border-t border-zinc-800/80" />
                  <button
                    type="button"
                    disabled={busyAction !== null}
                    onClick={() => setSubView("branches")}
                    className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-zinc-200 transition hover:bg-zinc-800 disabled:opacity-50"
                  >
                    <GitBranch className="h-3.5 w-3.5 shrink-0 text-zinc-400" />
                    <span>{t("summary.actionSwitchBranch")}</span>
                  </button>
                </div>
              ) : subView === "branches" ? (
                <div className="space-y-2">
                  <div className="relative flex items-center">
                    <Search className="pointer-events-none absolute left-2 h-3 w-3 text-zinc-500" />
                    <input
                      type="text"
                      autoFocus
                      value={branchQuery}
                      onChange={(e) => setBranchQuery(e.target.value)}
                      placeholder={t("summary.searchBranchPlaceholder", {
                        repo: repoName || "repo",
                      })}
                      className="h-7 w-full rounded-lg border border-zinc-800 bg-zinc-950/90 pl-7 pr-2 text-caption text-zinc-100 placeholder-zinc-500 outline-none focus:border-indigo-500/60"
                    />
                  </div>
                  <div className="px-1 text-micro font-medium text-zinc-500">
                    {t("summary.branchesSection")}
                  </div>
                  <div className="max-h-48 space-y-0.5 overflow-y-auto">
                    {filteredBranches.map((br) => {
                      const isCurrent = br === gitInfo.branch;
                      return (
                        <button
                          key={br}
                          type="button"
                          disabled={busyAction !== null}
                          onClick={() => void handleSwitchBranch(br, false)}
                          className={`flex w-full items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-left text-caption transition ${
                            isCurrent
                              ? "bg-zinc-800 text-zinc-100"
                              : "text-zinc-300 hover:bg-zinc-800/70 hover:text-zinc-100"
                          }`}
                        >
                          <span className="flex min-w-0 items-center gap-1.5">
                            <GitBranch className="h-3 w-3 shrink-0 text-zinc-400" />
                            <span className="truncate font-mono">{br}</span>
                          </span>
                          {isCurrent && (
                            <Check className="h-3.5 w-3.5 shrink-0 text-emerald-400" />
                          )}
                        </button>
                      );
                    })}
                  </div>
                  <div className="border-t border-zinc-800/80 pt-2">
                    {creatingBranch ? (
                      <div className="flex items-center gap-1.5">
                        <input
                          type="text"
                          autoFocus
                          value={newBranchName}
                          onChange={(e) => setNewBranchName(e.target.value)}
                          onKeyDown={(e) => {
                            if (isImeComposingKeyEvent(e, false, 0)) return;
                            if (e.key === "Enter" && newBranchName.trim()) {
                              e.preventDefault();
                              void handleSwitchBranch(newBranchName, true);
                            }
                          }}
                          placeholder={t("drawer.gitNewBranchPlaceholder")}
                          className="h-7 min-w-0 flex-1 rounded-md border border-zinc-800 bg-zinc-950 px-2 font-mono text-caption text-zinc-100 placeholder-zinc-600 outline-none focus:border-emerald-500/60"
                        />
                        <button
                          type="button"
                          disabled={!newBranchName.trim() || busyAction !== null}
                          onClick={() =>
                            void handleSwitchBranch(newBranchName, true)
                          }
                          className="inline-flex h-7 shrink-0 items-center rounded-md bg-emerald-500/20 px-2 text-caption font-medium text-emerald-300 hover:bg-emerald-500/30 disabled:opacity-40"
                        >
                          <Check className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    ) : (
                      <button
                        type="button"
                        onClick={() => setCreatingBranch(true)}
                        className="flex w-full items-center gap-1.5 rounded-lg px-2 py-1.5 text-left text-caption text-zinc-300 transition hover:bg-zinc-800 hover:text-zinc-100"
                      >
                        <Plus className="h-3.5 w-3.5 shrink-0 text-zinc-400" />
                        <span>{t("summary.createBranchAction")}</span>
                      </button>
                    )}
                  </div>
                </div>
              ) : (
                <form onSubmit={handleCommit} className="space-y-2">
                  <div className="px-0.5 text-caption font-medium text-zinc-300">
                    {t("summary.actionCommit")} · {gitInfo.files.length}
                  </div>
                  <textarea
                    autoFocus
                    rows={3}
                    value={commitMsg}
                    onChange={(e) => setCommitMsg(e.target.value)}
                    onKeyDown={(e) => {
                      if (
                        (e.metaKey || e.ctrlKey) &&
                        e.key === "Enter" &&
                        commitMsg.trim()
                      ) {
                        e.preventDefault();
                        void handleCommit(e);
                      }
                    }}
                    placeholder={t("summary.commitPlaceholder")}
                    className="w-full resize-none rounded-lg border border-zinc-800 bg-zinc-950 p-2 text-xs text-zinc-100 placeholder-zinc-500 outline-none focus:border-indigo-500/60"
                  />
                  <div className="flex items-center justify-end gap-1.5">
                    <button
                      type="button"
                      onClick={() => setSubView("menu")}
                      className="rounded-md px-2 py-1 text-caption text-zinc-400 hover:bg-zinc-800 hover:text-zinc-200"
                    >
                      {t("common.cancel")}
                    </button>
                    <button
                      type="submit"
                      disabled={!commitMsg.trim() || busyAction !== null}
                      className="inline-flex items-center gap-1 rounded-md bg-indigo-500 px-2.5 py-1 text-caption font-medium text-white transition hover:bg-indigo-400 disabled:opacity-40"
                    >
                      {busyAction === "commit" ? (
                        <Loader2 className="h-3 w-3 animate-spin" />
                      ) : (
                        <Check className="h-3 w-3" />
                      )}
                      {t("summary.actionCommit")}
                    </button>
                  </div>
                </form>
              )}
              </div>,
              document.body
            )}
        </div>
      )}
    </div>
  );
}
