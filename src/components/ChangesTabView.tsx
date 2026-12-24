import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  Check,
  ChevronDown,
  ChevronRight,
  ChevronsDownUp,
  ChevronsUpDown,
  FileCode2,
  GitBranch,
  Loader2,
  PanelRight,
  RefreshCw,
  Search,
  X,
} from "lucide-react";
import { api } from "../api";
import { useI18n } from "../i18n";
import { isAbsolutePath, isSubPath, joinPath, relativePath } from "../utils/path";
import { ChangesFileSidebar } from "./ChangesFileSidebar";
import { Tooltip } from "./Tooltip";
import type { FilePreviewTarget } from "./MarkdownRenderer";
import type { ConversationTurn, DiffHunk } from "../turnChanges";
import type {
  GitChangedFile,
  GitScopeFilesReport,
  GitStatusReport,
} from "../types";

type ChangesScope =
  | { kind: "uncommitted" }
  | { kind: "lastTurn" }
  | { kind: "staged" }
  | { kind: "commit"; hash: string; subject: string };

interface DisplayChangedFile extends GitChangedFile {
  fullPath: string;
  hunks?: DiffHunk[];
}

interface ChangesTabViewProps {
  workspacePath: string | null;
  inferredProjectRoot: string | null;
  gitInfo: GitStatusReport | null;
  loadingGit: boolean;
  turns: ConversationTurn[];
  onRefreshGit: () => void;
  onOpenFile: (target: FilePreviewTarget) => void;
  onNotify: (msg: string) => void;
}

function countNonEmptyLines(text: string | undefined): number {
  if (!text) return 0;
  return text.split("\n").filter((l) => l.length > 0).length;
}

function formatHunksAsDiff(hunks: DiffHunk[]): string {
  const lines: string[] = [];
  hunks.forEach((h, idx) => {
    lines.push(`@@ Hunk #${idx + 1} @@`);
    if (h.removed) {
      for (const l of h.removed.split("\n")) lines.push(`-${l}`);
    }
    if (h.added) {
      for (const l of h.added.split("\n")) lines.push(`+${l}`);
    }
  });
  return lines.join("\n");
}

function normalizeDisplayPath(
  rawPath: string,
  baseRoot: string | null
): { relPath: string; fullPath: string } {
  if (isAbsolutePath(rawPath)) {
    if (baseRoot && isSubPath(rawPath, baseRoot)) {
      return {
        relPath: relativePath(rawPath, baseRoot),
        fullPath: rawPath,
      };
    }
    return { relPath: rawPath, fullPath: rawPath };
  }
  const fullPath = baseRoot ? joinPath(baseRoot, rawPath) : rawPath;
  return { relPath: rawPath, fullPath };
}

export function ChangesTabView({
  workspacePath,
  inferredProjectRoot,
  gitInfo,
  loadingGit,
  turns,
  onRefreshGit,
  onOpenFile,
  onNotify,
}: ChangesTabViewProps) {
  const { t } = useI18n();
  const [activeRoot, setActiveRoot] = useState<string | null>(
    inferredProjectRoot ?? workspacePath
  );
  const [scope, setScope] = useState<ChangesScope>({ kind: "uncommitted" });
  const [scopeRefreshTick, setScopeRefreshTick] = useState(0);
  const [scopedReport, setScopedReport] = useState<GitScopeFilesReport | null>(
    null
  );
  const [loadingScope, setLoadingScope] = useState(false);

  const [expandedDiffs, setExpandedDiffs] = useState<Record<string, string>>(
    {}
  );
  const [loadingDiffPaths, setLoadingDiffPaths] = useState<Set<string>>(
    () => new Set()
  );
  const [showChangesTree, setShowChangesTree] = useState(true);

  // Scope menu + secondary commits flyout state
  const [menuOpen, setMenuOpen] = useState(false);
  const [menuPos, setMenuPos] = useState<{ top: number; left: number } | null>(
    null
  );
  const [commitsOpen, setCommitsOpen] = useState(false);
  const [commitsPos, setCommitsPos] = useState<{
    top: number;
    left: number;
  } | null>(null);
  const [commitQuery, setCommitQuery] = useState("");

  const scopeBtnRef = useRef<HTMLButtonElement>(null);
  const committedRowRef = useRef<HTMLButtonElement>(null);
  const menuPortalRef = useRef<HTMLDivElement>(null);
  const commitsPortalRef = useRef<HTMLDivElement>(null);
  const commitsLeaveTimerRef = useRef<number | null>(null);
  const gitFileRefs = useRef<Map<string, HTMLDivElement>>(new Map());

  const clearCommitsLeaveTimer = () => {
    if (commitsLeaveTimerRef.current !== null) {
      window.clearTimeout(commitsLeaveTimerRef.current);
      commitsLeaveTimerRef.current = null;
    }
  };

  useEffect(() => () => clearCommitsLeaveTimer(), []);

  useEffect(() => {
    setActiveRoot(inferredProjectRoot ?? workspacePath);
    setScope({ kind: "uncommitted" });
    setScopedReport(null);
    setMenuOpen(false);
    setCommitsOpen(false);
    setCommitQuery("");
  }, [inferredProjectRoot, workspacePath]);

  useEffect(() => {
    setExpandedDiffs({});
    setLoadingDiffPaths(new Set());
  }, [activeRoot, scope]);

  // Close menus on outside click or Escape
  useEffect(() => {
    if (!menuOpen) return;
    const onMouseDown = (e: MouseEvent) => {
      const target = e.target as HTMLElement | null;
      if (target?.closest('[data-changes-scope-portal="true"]')) return;
      if (scopeBtnRef.current?.contains(target)) return;
      setMenuOpen(false);
      setCommitsOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setMenuOpen(false);
        setCommitsOpen(false);
      }
    };
    document.addEventListener("mousedown", onMouseDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onMouseDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [menuOpen]);

  // Fetch staged or commit scoped file list
  useEffect(() => {
    if (scope.kind !== "staged" && scope.kind !== "commit") {
      setScopedReport(null);
      setLoadingScope(false);
      return;
    }
    const repoRoot = gitInfo?.repoRoot;
    if (!gitInfo?.isRepo || !repoRoot) {
      setScopedReport(null);
      setLoadingScope(false);
      return;
    }

    let cancelled = false;
    setLoadingScope(true);
    const req =
      scope.kind === "staged"
        ? api.gitStagedFiles(repoRoot)
        : api.gitCommitFiles(repoRoot, scope.hash);

    req
      .then((res) => {
        if (!cancelled) setScopedReport(res);
      })
      .catch((err) => {
        if (!cancelled) {
          setScopedReport(null);
          onNotify(t("drawer.gitNotifyFail", { err: String(err) }));
        }
      })
      .finally(() => {
        if (!cancelled) setLoadingScope(false);
      });

    return () => {
      cancelled = true;
    };
  }, [scope, gitInfo?.isRepo, gitInfo?.repoRoot, gitInfo?.files, scopeRefreshTick, onNotify, t]);

  // Build last-turn edited files from conversationTurns
  const lastTurnData = useMemo(() => {
    if (turns.length === 0) {
      return { files: [] as DisplayChangedFile[], totalAdditions: 0, totalDeletions: 0 };
    }
    let targetTurn: ConversationTurn | undefined;
    for (let i = turns.length - 1; i >= 0; i--) {
      if (turns[i].editCount > 0) {
        targetTurn = turns[i];
        break;
      }
    }
    if (!targetTurn) targetTurn = turns[turns.length - 1];

    const baseRoot = gitInfo?.repoRoot ?? activeRoot;
    const gitByRel = new Map<string, GitChangedFile>();
    if (gitInfo?.files) {
      for (const gf of gitInfo.files) {
        gitByRel.set(gf.path, gf);
      }
    }

    let totalAdditions = 0;
    let totalDeletions = 0;
    const files: DisplayChangedFile[] = [];

    for (const ch of targetTurn.changes) {
      if (ch.action === "read") continue;
      const { relPath, fullPath } = normalizeDisplayPath(ch.path, baseRoot);
      const status =
        ch.action === "create" ? "A" : ch.action === "delete" ? "D" : "M";
      let additions = 0;
      let deletions = 0;
      if (ch.hunks.length > 0) {
        for (const h of ch.hunks) {
          additions += countNonEmptyLines(h.added);
          deletions += countNonEmptyLines(h.removed);
        }
      } else {
        const gf = gitByRel.get(relPath);
        if (gf) {
          additions = gf.additions;
          deletions = gf.deletions;
        }
      }
      totalAdditions += additions;
      totalDeletions += deletions;
      files.push({
        path: relPath,
        fullPath,
        status,
        staged: false,
        additions,
        deletions,
        hunks: ch.hunks,
      });
    }

    return { files, totalAdditions, totalDeletions };
  }, [turns, gitInfo?.repoRoot, gitInfo?.files, activeRoot]);

  // Unified active scope view data
  const activeData = useMemo(() => {
    const baseRoot = gitInfo?.repoRoot ?? activeRoot;
    if (scope.kind === "lastTurn") {
      return lastTurnData;
    }
    if (scope.kind === "uncommitted") {
      const files: DisplayChangedFile[] = (gitInfo?.files ?? []).map((f) => ({
        ...f,
        fullPath: normalizeDisplayPath(f.path, baseRoot).fullPath,
      }));
      return {
        files,
        totalAdditions: gitInfo?.totalAdditions ?? 0,
        totalDeletions: gitInfo?.totalDeletions ?? 0,
      };
    }
    const files: DisplayChangedFile[] = (scopedReport?.files ?? []).map((f) => ({
      ...f,
      fullPath: normalizeDisplayPath(f.path, baseRoot).fullPath,
    }));
    return {
      files,
      totalAdditions: scopedReport?.totalAdditions ?? 0,
      totalDeletions: scopedReport?.totalDeletions ?? 0,
    };
  }, [scope, lastTurnData, gitInfo, scopedReport, activeRoot]);

  const sidebarGitFiles = useMemo<GitChangedFile[]>(
    () =>
      activeData.files.map((f) => ({
        path: f.path,
        status: f.status,
        staged: f.staged,
        additions: f.additions,
        deletions: f.deletions,
      })),
    [activeData.files]
  );

  const fetchFileDiff = useCallback(
    async (file: DisplayChangedFile) => {
      if (scope.kind === "lastTurn" && file.hunks && file.hunks.length > 0) {
        const text = formatHunksAsDiff(file.hunks);
        setExpandedDiffs((prev) => ({
          ...prev,
          [file.path]: text || t("drawer.gitDiffEmpty"),
        }));
        return;
      }

      if (!gitInfo?.repoRoot) {
        setExpandedDiffs((prev) => ({
          ...prev,
          [file.path]: t("drawer.gitDiffEmpty"),
        }));
        return;
      }

      setLoadingDiffPaths((prev) => {
        const next = new Set(prev);
        next.add(file.path);
        return next;
      });
      try {
        const diffScope: "uncommitted" | "staged" | "commit" =
          scope.kind === "staged"
            ? "staged"
            : scope.kind === "commit"
            ? "commit"
            : "uncommitted";
        const diff = await api.gitDiffFileScoped(
          gitInfo.repoRoot,
          file.path,
          diffScope,
          scope.kind === "commit" ? scope.hash : null,
          file.status === "??"
        );
        setExpandedDiffs((prev) => ({
          ...prev,
          [file.path]: diff || t("drawer.gitDiffEmpty"),
        }));
      } catch (e) {
        setExpandedDiffs((prev) => ({
          ...prev,
          [file.path]: t("drawer.gitNotifyFail", { err: String(e) }),
        }));
      } finally {
        setLoadingDiffPaths((prev) => {
          const next = new Set(prev);
          next.delete(file.path);
          return next;
        });
      }
    },
    [scope, gitInfo?.repoRoot, t]
  );

  const handleToggleFileDiff = async (file: DisplayChangedFile) => {
    if (file.path in expandedDiffs) {
      setExpandedDiffs((prev) => {
        const next = { ...prev };
        delete next[file.path];
        return next;
      });
      return;
    }
    await fetchFileDiff(file);
  };

  const allDiffsExpanded =
    activeData.files.length > 0 &&
    activeData.files.every((f) => f.path in expandedDiffs);

  const handleToggleAllDiffs = () => {
    if (activeData.files.length === 0) return;
    if (allDiffsExpanded) {
      setExpandedDiffs({});
      return;
    }
    for (const f of activeData.files) {
      if (!(f.path in expandedDiffs) && !loadingDiffPaths.has(f.path)) {
        void fetchFileDiff(f);
      }
    }
  };

  const handleSelectChangedFile = useCallback(
    (f: GitChangedFile) => {
      const target =
        activeData.files.find((item) => item.path === f.path) ??
        ({
          ...f,
          fullPath: normalizeDisplayPath(
            f.path,
            gitInfo?.repoRoot ?? activeRoot
          ).fullPath,
        } satisfies DisplayChangedFile);
      if (!(target.path in expandedDiffs)) {
        void fetchFileDiff(target);
      }
      gitFileRefs.current.get(target.path)?.scrollIntoView({
        behavior: "smooth",
        block: "nearest",
      });
    },
    [activeData.files, gitInfo?.repoRoot, activeRoot, expandedDiffs, fetchFileDiff]
  );

  const openScopeMenu = () => {
    if (menuOpen) {
      setMenuOpen(false);
      setCommitsOpen(false);
      return;
    }
    const rect = scopeBtnRef.current?.getBoundingClientRect();
    if (!rect) return;
    const width = 204;
    const left = Math.max(8, Math.min(rect.left, window.innerWidth - width - 8));
    const top = Math.max(8, Math.min(rect.bottom + 6, window.innerHeight - 240));
    setMenuPos({ top, left });
    setMenuOpen(true);
    setCommitsOpen(false);
    setCommitQuery("");
  };

  const openCommitsFlyout = () => {
    clearCommitsLeaveTimer();
    const rowRect = committedRowRef.current?.getBoundingClientRect();
    if (!rowRect) return;
    const flyoutW = 300;
    const flyoutH = 340;
    const spaceRight = window.innerWidth - rowRect.right - 12;
    const left =
      spaceRight >= flyoutW
        ? rowRect.right + 6
        : Math.max(8, rowRect.left - flyoutW - 6);
    const top = Math.max(
      8,
      Math.min(rowRect.top - 6, window.innerHeight - flyoutH - 8)
    );
    setCommitsPos({ top, left });
    setCommitsOpen(true);
  };

  const scheduleCloseCommitsFlyout = () => {
    clearCommitsLeaveTimer();
    commitsLeaveTimerRef.current = window.setTimeout(() => {
      setCommitsOpen(false);
    }, 160);
  };

  const filteredCommits = useMemo(() => {
    const list = gitInfo?.recentCommits ?? [];
    const q = commitQuery.trim().toLowerCase();
    if (!q) return list;
    return list.filter(
      (c) =>
        c.subject.toLowerCase().includes(q) ||
        c.hash.toLowerCase().includes(q) ||
        c.author.toLowerCase().includes(q)
    );
  }, [gitInfo?.recentCommits, commitQuery]);

  const scopeLabel = useMemo(() => {
    if (scope.kind === "lastTurn") return t("changes.scopeLastTurn");
    if (scope.kind === "staged") return t("changes.scopeStaged");
    if (scope.kind === "commit") return `${t("changes.scopeCommitted")} · ${scope.hash}`;
    return t("changes.scopeUncommitted");
  }, [scope, t]);

  const requiresGit = scope.kind !== "lastTurn";
  const isNotRepoForScope = requiresGit && !gitInfo?.isRepo;
  const isBusyLoading =
    requiresGit && ((loadingGit && !gitInfo) || loadingScope);

  const emptyMessage = useMemo(() => {
    if (scope.kind === "lastTurn") return t("changes.lastTurnEmpty");
    if (scope.kind === "staged") return t("changes.stagedEmpty");
    if (scope.kind === "commit") return t("changes.commitEmpty");
    return t("drawer.gitClean");
  }, [scope.kind, t]);

  const handleRefresh = () => {
    onRefreshGit();
    setScopeRefreshTick((n) => n + 1);
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      {/* Top Changes Scope Toolbar (view-only, no Git write/branch actions) */}
      <div className="flex h-10 shrink-0 items-center justify-between gap-2 border-b border-zinc-800/70 px-3">
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <button
            ref={scopeBtnRef}
            type="button"
            onClick={openScopeMenu}
            className={`inline-flex shrink-0 items-center gap-1.5 rounded-lg border px-2 py-1 text-caption font-medium transition ${
              menuOpen
                ? "border-zinc-700 bg-zinc-800 text-zinc-100"
                : "border-zinc-800/90 bg-zinc-900/80 text-zinc-100 hover:border-zinc-700 hover:bg-zinc-800"
            }`}
          >
            <span className="truncate">{scopeLabel}</span>
            <ChevronDown
              className={`h-3 w-3 shrink-0 text-zinc-400 transition-transform ${
                menuOpen ? "rotate-180" : ""
              }`}
            />
          </button>

          {(activeData.files.length > 0 ||
            activeData.totalAdditions > 0 ||
            activeData.totalDeletions > 0) && (
            <span className="flex shrink-0 items-center gap-1.5 font-mono text-caption font-semibold">
              <span className="text-emerald-400">
                +{activeData.totalAdditions.toLocaleString()}
              </span>
              <span className="text-rose-400">
                -{activeData.totalDeletions.toLocaleString()}
              </span>
            </span>
          )}

          {scope.kind === "commit" && (
            <span
              title={scope.subject}
              className="min-w-0 truncate text-caption text-zinc-500"
            >
              {scope.subject}
            </span>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1">
          <Tooltip content={t("drawer.gitRefreshTooltip")}>
            <button
              type="button"
              onClick={handleRefresh}
              disabled={loadingGit || loadingScope}
              className="rounded-md p-1 text-zinc-400 transition hover:bg-zinc-800 hover:text-zinc-100 disabled:opacity-50"
            >
              <RefreshCw
                className={`h-3.5 w-3.5 ${
                  loadingGit || loadingScope ? "animate-spin" : ""
                }`}
              />
            </button>
          </Tooltip>
          {activeData.files.length > 0 && (
            <Tooltip
              content={
                allDiffsExpanded
                  ? t("changes.collapseAll")
                  : t("changes.expandAll")
              }
            >
              <button
                type="button"
                onClick={handleToggleAllDiffs}
                className="rounded-md p-1 text-zinc-400 transition hover:bg-zinc-800 hover:text-zinc-100"
              >
                {allDiffsExpanded ? (
                  <ChevronsDownUp className="h-3.5 w-3.5" />
                ) : (
                  <ChevronsUpDown className="h-3.5 w-3.5" />
                )}
              </button>
            </Tooltip>
          )}
          <Tooltip content={t("changes.toggleTree")}>
            <button
              type="button"
              onClick={() => setShowChangesTree((v) => !v)}
              className={`rounded-md p-1 transition ${
                showChangesTree
                  ? "bg-zinc-800 text-zinc-100"
                  : "text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100"
              }`}
            >
              <PanelRight className="h-3.5 w-3.5" />
            </button>
          </Tooltip>
        </div>
      </div>

      {/* Main Split Body */}
      <div className="flex min-h-0 flex-1 overflow-hidden">
        <div className="flex-1 space-y-1.5 overflow-y-auto px-3 py-2">
          {!activeRoot && scope.kind !== "lastTurn" ? (
            <div className="flex h-full items-center justify-center p-4 text-center text-xs text-zinc-500">
              {t("drawer.noWorkspace")}
            </div>
          ) : isBusyLoading ? (
            <div className="flex h-36 items-center justify-center gap-2 text-xs text-zinc-500">
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
              <span>{t("changes.loadingScope")}</span>
            </div>
          ) : isNotRepoForScope ? (
            <div className="flex h-full flex-col items-center justify-center gap-2 p-4 text-center text-xs text-zinc-500">
              <GitBranch className="h-6 w-6 text-zinc-700" />
              <p>{t("drawer.gitNotRepo")}</p>
              {activeRoot && (
                <span className="max-w-full truncate font-mono text-micro text-zinc-600">
                  {activeRoot}
                </span>
              )}
            </div>
          ) : activeData.files.length === 0 ? (
            <div className="rounded-xl border border-zinc-800/60 bg-zinc-900/40 px-3 py-6 text-center text-xs text-zinc-500">
              {emptyMessage}
            </div>
          ) : (
            activeData.files.map((f) => {
              const isExpanded = f.path in expandedDiffs;
              const isLoadingThis = loadingDiffPaths.has(f.path);
              const badgeColor =
                f.status === "??" || f.status === "A"
                  ? "text-emerald-400 bg-emerald-500/15"
                  : f.status === "D"
                  ? "text-rose-400 bg-rose-500/15"
                  : "text-amber-400 bg-amber-500/15";
              return (
                <div
                  key={`${scope.kind}-${f.path}`}
                  ref={(el) => {
                    if (el) gitFileRefs.current.set(f.path, el);
                    else gitFileRefs.current.delete(f.path);
                  }}
                  className="overflow-hidden rounded-xl border border-zinc-800/75 bg-zinc-900/45"
                >
                  <div
                    onClick={() => void handleToggleFileDiff(f)}
                    className="group flex cursor-pointer items-center justify-between gap-2 px-2.5 py-2 transition hover:bg-zinc-800/55"
                  >
                    <div className="flex min-w-0 items-center gap-2">
                      <span
                        className={`w-5 shrink-0 rounded text-center font-mono text-micro font-semibold ${badgeColor}`}
                      >
                        {f.status}
                      </span>
                      <span
                        style={{ fontSize: "var(--hub-tree-font-size)" }}
                        className="truncate font-mono text-zinc-200"
                      >
                        {f.path}
                      </span>
                    </div>
                    <div className="flex shrink-0 items-center gap-2">
                      <span className="flex items-center gap-1.5 font-mono text-caption font-semibold">
                        {f.additions > 0 && (
                          <span className="text-emerald-400">
                            +{f.additions}
                          </span>
                        )}
                        {f.deletions > 0 && (
                          <span className="text-rose-400">
                            -{f.deletions}
                          </span>
                        )}
                      </span>
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          onOpenFile({ path: f.fullPath });
                        }}
                        title={t("panel.tabFiles")}
                        className="rounded p-0.5 text-zinc-500 opacity-0 transition hover:bg-zinc-700 hover:text-zinc-100 group-hover:opacity-100"
                      >
                        <FileCode2 className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  </div>

                  {isExpanded && (
                    <div className="max-h-72 overflow-auto border-t border-zinc-800/70 bg-zinc-950/90 p-2 font-mono text-micro leading-relaxed">
                      {isLoadingThis ? (
                        <span className="text-zinc-500">
                          {t("drawer.gitDiffLoading")}
                        </span>
                      ) : (
                        (expandedDiffs[f.path] ?? "")
                          .split("\n")
                          .map((line, i) => (
                            <div
                              key={i}
                              className={
                                line.startsWith("+") && !line.startsWith("+++")
                                  ? "whitespace-pre bg-emerald-500/10 text-emerald-400"
                                  : line.startsWith("-") &&
                                    !line.startsWith("---")
                                  ? "whitespace-pre bg-rose-500/10 text-rose-400"
                                  : line.startsWith("@@")
                                  ? "whitespace-pre text-sky-400"
                                  : "whitespace-pre text-zinc-400"
                              }
                            >
                              {line || " "}
                            </div>
                          ))
                      )}
                    </div>
                  )}
                </div>
              );
            })
          )}
        </div>

        {showChangesTree && (
          <div className="hidden sm:flex">
            <ChangesFileSidebar
              rootPath={activeRoot}
              gitFiles={sidebarGitFiles}
              selectedPath={null}
              expandedDiffPaths={expandedDiffs}
              defaultChangedOpen={true}
              defaultAllFilesOpen={true}
              onChangeRoot={setActiveRoot}
              onSelectChangedFile={handleSelectChangedFile}
              onSelectWorkspaceFile={onOpenFile}
              onRefreshGit={handleRefresh}
            />
          </div>
        )}
      </div>

      {/* Portaled Scope Dropdown Menu */}
      {menuOpen &&
        menuPos &&
        createPortal(
          <div
            ref={menuPortalRef}
            data-changes-scope-portal="true"
            style={{ top: menuPos.top, left: menuPos.left }}
            className="fixed z-[9995] w-[204px] rounded-xl border border-zinc-700/80 bg-zinc-900/95 p-1.5 shadow-2xl backdrop-blur-md"
          >
            <button
              type="button"
              onMouseEnter={() => scheduleCloseCommitsFlyout()}
              onClick={() => {
                setScope({ kind: "lastTurn" });
                setMenuOpen(false);
                setCommitsOpen(false);
              }}
              className={`flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-caption transition ${
                scope.kind === "lastTurn"
                  ? "bg-zinc-800 text-zinc-100"
                  : "text-zinc-300 hover:bg-zinc-800/70 hover:text-zinc-100"
              }`}
            >
              <span className="truncate">{t("changes.scopeLastTurn")}</span>
              <span className="flex shrink-0 items-center gap-1.5">
                {lastTurnData.files.length > 0 && (
                  <span className="font-mono text-micro text-zinc-500">
                    {lastTurnData.files.length}
                  </span>
                )}
                {scope.kind === "lastTurn" && (
                  <Check className="h-3.5 w-3.5 text-zinc-200" />
                )}
              </span>
            </button>

            <div className="my-1 border-t border-zinc-800/80" />

            <button
              type="button"
              onMouseEnter={() => scheduleCloseCommitsFlyout()}
              onClick={() => {
                setScope({ kind: "uncommitted" });
                setMenuOpen(false);
                setCommitsOpen(false);
              }}
              className={`flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-caption transition ${
                scope.kind === "uncommitted"
                  ? "bg-zinc-800 text-zinc-100"
                  : "text-zinc-300 hover:bg-zinc-800/70 hover:text-zinc-100"
              }`}
            >
              <span className="truncate">{t("changes.scopeUncommitted")}</span>
              {scope.kind === "uncommitted" && (
                <Check className="h-3.5 w-3.5 shrink-0 text-zinc-200" />
              )}
            </button>

            <button
              type="button"
              onMouseEnter={() => scheduleCloseCommitsFlyout()}
              onClick={() => {
                setScope({ kind: "staged" });
                setMenuOpen(false);
                setCommitsOpen(false);
              }}
              className={`flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-caption transition ${
                scope.kind === "staged"
                  ? "bg-zinc-800 text-zinc-100"
                  : "text-zinc-300 hover:bg-zinc-800/70 hover:text-zinc-100"
              }`}
            >
              <span className="truncate">{t("changes.scopeStaged")}</span>
              {scope.kind === "staged" && (
                <Check className="h-3.5 w-3.5 shrink-0 text-zinc-200" />
              )}
            </button>

            <div className="my-1 border-t border-zinc-800/80" />

            <button
              ref={committedRowRef}
              type="button"
              onMouseEnter={openCommitsFlyout}
              onMouseLeave={scheduleCloseCommitsFlyout}
              onClick={openCommitsFlyout}
              className={`flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-caption transition ${
                scope.kind === "commit" || commitsOpen
                  ? "bg-zinc-800 text-zinc-100"
                  : "text-zinc-300 hover:bg-zinc-800/70 hover:text-zinc-100"
              }`}
            >
              <span className="truncate">{t("changes.scopeCommitted")}</span>
              <ChevronRight className="h-3.5 w-3.5 shrink-0 text-zinc-400" />
            </button>
          </div>,
          document.body
        )}

      {/* Portaled Secondary Commit History Flyout */}
      {menuOpen &&
        commitsOpen &&
        commitsPos &&
        createPortal(
          <div
            ref={commitsPortalRef}
            data-changes-scope-portal="true"
            onMouseEnter={clearCommitsLeaveTimer}
            onMouseLeave={scheduleCloseCommitsFlyout}
            style={{ top: commitsPos.top, left: commitsPos.left }}
            className="fixed z-[9996] flex w-[300px] flex-col overflow-hidden rounded-xl border border-zinc-700/80 bg-zinc-900/95 shadow-2xl backdrop-blur-md"
          >
            <div className="relative shrink-0 border-b border-zinc-800/70 p-1.5">
              <Search className="pointer-events-none absolute top-1/2 left-3.5 h-3 w-3 -translate-y-1/2 text-zinc-500" />
              <input
                type="text"
                autoFocus
                value={commitQuery}
                onChange={(e) => setCommitQuery(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Escape") {
                    e.stopPropagation();
                    setCommitsOpen(false);
                  }
                }}
                placeholder={t("changes.searchCommits")}
                className="h-7 w-full rounded-md border border-zinc-800 bg-zinc-950/90 pr-6 pl-7 text-caption text-zinc-100 placeholder-zinc-500 outline-none focus:border-indigo-500/60"
              />
              {commitQuery && (
                <button
                  type="button"
                  onClick={() => setCommitQuery("")}
                  className="absolute top-1/2 right-3 -translate-y-1/2 rounded p-0.5 text-zinc-500 hover:bg-zinc-800 hover:text-zinc-200"
                >
                  <X className="h-3 w-3" />
                </button>
              )}
            </div>

            <div className="max-h-72 space-y-0.5 overflow-y-auto p-1.5">
              {!gitInfo?.isRepo || filteredCommits.length === 0 ? (
                <div className="py-5 text-center text-caption text-zinc-500">
                  {t("changes.noCommits")}
                </div>
              ) : (
                filteredCommits.map((c) => {
                  const selected =
                    scope.kind === "commit" && scope.hash === c.hash;
                  return (
                    <button
                      key={c.hash}
                      type="button"
                      onClick={() => {
                        setScope({
                          kind: "commit",
                          hash: c.hash,
                          subject: c.subject,
                        });
                        setMenuOpen(false);
                        setCommitsOpen(false);
                      }}
                      className={`flex w-full items-start justify-between gap-2 rounded-lg px-2 py-1.5 text-left transition ${
                        selected
                          ? "bg-indigo-500/15 text-indigo-100"
                          : "text-zinc-200 hover:bg-zinc-800/80"
                      }`}
                    >
                      <div className="min-w-0 flex-1 space-y-0.5">
                        <div className="truncate text-caption font-medium">
                          {c.subject}
                        </div>
                        <div className="flex items-center gap-1.5 text-micro text-zinc-500">
                          <span className="font-mono text-zinc-400">
                            {c.hash}
                          </span>
                          <span>·</span>
                          <span className="truncate">{c.relativeTime}</span>
                          <span>·</span>
                          <span className="truncate">{c.author}</span>
                        </div>
                      </div>
                      {selected && (
                        <Check className="mt-0.5 h-3.5 w-3.5 shrink-0 text-indigo-300" />
                      )}
                    </button>
                  );
                })
              )}
            </div>
          </div>,
          document.body
        )}
    </div>
  );
}
