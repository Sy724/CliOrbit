import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import hljs from "highlight.js/lib/common";
import {
  ArrowDownToLine,
  ArrowUpFromLine,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  ChevronsDownUp,
  ChevronsUpDown,
  Copy,
  FileCode2,
  FileDiff,
  FolderOpen,
  FolderTree,
  GitBranch,
  GitCommitHorizontal,
  Plus,
  RefreshCw,
  Search,
  X,
} from "lucide-react";
import { api } from "../api";
import { useI18n } from "../i18n";
import { isImeComposingKeyEvent } from "../utils/ime";
import { ResizeHandle } from "./ResizeHandle";
import { Tooltip } from "./Tooltip";
import type {
  FilePreview,
  GitChangedFile,
  GitStatusReport,
  TouchedFile,
} from "../types";
import type { ConversationTurn, TurnFileChange } from "../turnChanges";
import {
  actionBadge,
  CompactFileTree,
  touchedFilesToEntries,
  turnChangesToEntries,
  WorkspaceDirTree,
} from "./FileTree";
import type { FilePreviewTarget } from "./MarkdownRenderer";
import {
  computeFoldRanges,
  computeHiddenLineSet,
  findAncestorFoldStarts,
  findMatchesInLines,
  highlightHtmlWithMatches,
  splitPlainLineWithMatches,
} from "../utils/codePreview";

export type DrawerTab = "files" | "git";

interface WorkspaceDrawerProps {
  tab: DrawerTab;
  workspacePath: string | null;
  inferredProjectRoot: string | null;
  touchedFiles: TouchedFile[];
  turns: ConversationTurn[];
  selectedTurnNumber: number | null;
  focusTurnChangesTick?: number;
  previewTarget: FilePreviewTarget | null;
  /** Max drawer width that still leaves room for the chat area. */
  maxWidth: number;
  drawerWidth: number;
  drawerPreviewWidth: number;
  drawerTreeWidth: number;
  onChangeDrawerWidth: (width: number) => void;
  onChangeDrawerPreviewWidth: (width: number) => void;
  onChangeDrawerTreeWidth: (width: number) => void;
  onSelectTurn: (turnNumber: number) => void;
  onChangeTab: (tab: DrawerTab) => void;
  onSelectPreview: (target: FilePreviewTarget | null) => void;
  onClose: () => void;
  onNotify: (msg: string) => void;
}

const EXT_LANG_MAP: Record<string, string> = {
  rs: "rust",
  ts: "typescript",
  tsx: "typescript",
  js: "javascript",
  jsx: "javascript",
  py: "python",
  go: "go",
  json: "json",
  toml: "ini",
  yaml: "yaml",
  yml: "yaml",
  md: "markdown",
  css: "css",
  scss: "scss",
  html: "xml",
  xml: "xml",
  sh: "bash",
  zsh: "bash",
  sql: "sql",
  swift: "swift",
  java: "java",
  kt: "kotlin",
  c: "c",
  cpp: "cpp",
  h: "c",
};

export function WorkspaceDrawer({
  tab,
  workspacePath,
  inferredProjectRoot,
  touchedFiles,
  turns,
  selectedTurnNumber,
  focusTurnChangesTick,
  previewTarget,
  maxWidth,
  drawerWidth,
  drawerPreviewWidth,
  drawerTreeWidth,
  onChangeDrawerWidth,
  onChangeDrawerPreviewWidth,
  onChangeDrawerTreeWidth,
  onSelectTurn,
  onChangeTab,
  onSelectPreview,
  onClose,
  onNotify,
}: WorkspaceDrawerProps) {
  const { locale, t } = useI18n();
  // File explorer sub-mode: "session" (this turn / full session) vs "workspace" (VS Code dir tree)
  const [treeMode, setTreeMode] = useState<"session" | "workspace">("session");
  const [sessionScope, setSessionScope] = useState<"turn" | "all">("turn");

  // When a user clicks an Assistant summary / turn changes badge in the conversation,
  // focus directly on "文件 -> 本会话改动 -> 当前轮次".
  useEffect(() => {
    if (focusTurnChangesTick && focusTurnChangesTick > 0) {
      setTreeMode("session");
      setSessionScope("turn");
    }
  }, [focusTurnChangesTick]);

  // Active workspace root for Explorer & Git (prefers inferred real code root over empty workspace)
  const defaultRoot = inferredProjectRoot ?? workspacePath;
  const [activeRoot, setActiveRoot] = useState<string | null>(defaultRoot);
  useEffect(() => {
    setActiveRoot(inferredProjectRoot ?? workspacePath);
    setBranchMenuOpen(false);
    setNewBranchName("");
  }, [inferredProjectRoot, workspacePath]);

  // Preview pane mode: "diff" (this turn's hunks) vs "source" (full file)
  const [previewView, setPreviewView] = useState<"diff" | "source">("source");
  const [preview, setPreview] = useState<FilePreview | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [copiedPath, setCopiedPath] = useState(false);

  // Preview code folding & in-file search state
  const [foldedLines, setFoldedLines] = useState<Set<number>>(() => new Set());
  const [collapsedHunks, setCollapsedHunks] = useState<Set<number>>(
    () => new Set()
  );
  const [findOpen, setFindOpen] = useState(false);
  const [findQuery, setFindQuery] = useState("");
  const [findCaseSensitive, setFindCaseSensitive] = useState(false);
  const [findRegex, setFindRegex] = useState(false);
  const [activeMatchIdx, setActiveMatchIdx] = useState(0);
  const findInputRef = useRef<HTMLInputElement>(null);
  const sourceLineRefs = useRef<Map<number, HTMLDivElement>>(new Map());
  const diffLineRefs = useRef<Map<number, HTMLDivElement>>(new Map());

  // Git state
  const [gitInfo, setGitInfo] = useState<GitStatusReport | null>(null);
  const [loadingGit, setLoadingGit] = useState(false);
  const [selectedDiffFile, setSelectedDiffFile] = useState<GitChangedFile | null>(
    null
  );
  const [diffText, setDiffText] = useState("");
  const [loadingDiff, setLoadingDiff] = useState(false);
  const [commitMsg, setCommitMsg] = useState("");
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [branchMenuOpen, setBranchMenuOpen] = useState(false);
  const [newBranchName, setNewBranchName] = useState("");
  const dragStartWidthRef = useRef(0);
  const dragStartTreeWidthRef = useRef(0);

  const activeTurnObj = useMemo(() => {
    if (turns.length === 0) return null;
    if (selectedTurnNumber !== null) {
      const found = turns.find((t) => t.turnNumber === selectedTurnNumber);
      if (found) return found;
    }
    return turns[turns.length - 1];
  }, [turns, selectedTurnNumber]);

  const selectedTurnChange: TurnFileChange | null = useMemo(() => {
    if (!previewTarget || !activeTurnObj) return null;
    return activeTurnObj.changes.find((c) => c.path === previewTarget.path) ?? null;
  }, [previewTarget, activeTurnObj]);

  // When selecting a file in "turn" scope that has recorded edit hunks, default to Diff view; otherwise Source view
  const handleSelectFileFromTree = useCallback(
    (target: FilePreviewTarget) => {
      onSelectPreview(target);
      if (
        treeMode === "session" &&
        sessionScope === "turn" &&
        activeTurnObj &&
        !target.lineStart
      ) {
        const ch = activeTurnObj.changes.find((c) => c.path === target.path);
        setPreviewView(ch && ch.hunks.length > 0 ? "diff" : "source");
      } else {
        setPreviewView("source");
      }
    },
    [onSelectPreview, treeMode, sessionScope, activeTurnObj]
  );

  // If lineStart is provided (e.g. clicking #L10 link in chat), switch to source view
  useEffect(() => {
    if (previewTarget?.lineStart) {
      setPreviewView("source");
    } else if (previewTarget && (!selectedTurnChange || selectedTurnChange.hunks.length === 0)) {
      setPreviewView("source");
    }
  }, [previewTarget, selectedTurnChange]);

  // Reset folding & match index when switching previewed files
  useEffect(() => {
    setFoldedLines(new Set());
    setCollapsedHunks(new Set());
    setActiveMatchIdx(0);
    sourceLineRefs.current.clear();
    diffLineRefs.current.clear();
  }, [previewTarget?.path]);

  // Cmd+F / Ctrl+F opens in-file search when preview pane is visible
  useEffect(() => {
    if (tab !== "files" || !previewTarget) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "f") {
        e.preventDefault();
        setFindOpen(true);
        requestAnimationFrame(() => {
          findInputRef.current?.focus();
          findInputRef.current?.select();
        });
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [tab, previewTarget]);

  // Load full file source when previewTarget changes
  useEffect(() => {
    if (!previewTarget) {
      setPreview(null);
      setPreviewError(null);
      return;
    }
    let cancelled = false;
    setPreviewLoading(true);
    setPreviewError(null);
    api
      .readFilePreview(previewTarget.path)
      .then((res) => {
        if (!cancelled) setPreview(res);
      })
      .catch((err) => {
        if (!cancelled) {
          setPreview(null);
          const msg = String(err);
          setPreviewError(msg);
          onNotify(
            locale === "en"
              ? `File preview failed: ${msg}`
              : `文件预览失败: ${msg}`
          );
        }
      })
      .finally(() => {
        if (!cancelled) setPreviewLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [previewTarget?.path, onNotify]);

  const sourceLines = useMemo(() => {
    if (!preview || preview.isBinary) return [];
    return preview.content.split("\n");
  }, [preview]);

  const foldRanges = useMemo(() => {
    if (!preview || preview.isBinary) return new Map();
    return computeFoldRanges(sourceLines, preview.extension);
  }, [preview, sourceLines]);

  const hiddenLines = useMemo(
    () => computeHiddenLineSet(foldedLines, foldRanges),
    [foldedLines, foldRanges]
  );

  const highlightedLines = useMemo(() => {
    if (!preview || preview.isBinary) return [];
    const lang = EXT_LANG_MAP[preview.extension];
    return sourceLines.map((line) => {
      if (!line) return "";
      try {
        if (lang && hljs.getLanguage(lang)) {
          return hljs.highlight(line, { language: lang }).value;
        }
      } catch {
        // fallback to plain text
      }
      return null;
    });
  }, [preview, sourceLines]);

  // Flatten diff hunks for in-diff search & navigation
  const diffFlat = useMemo(() => {
    const lines: string[] = [];
    const hunkOfLine: number[] = [];
    const offsets: { removedStart: number; addedStart: number }[] = [];
    if (!selectedTurnChange) {
      return { lines, hunkOfLine, offsets };
    }
    selectedTurnChange.hunks.forEach((hunk, hIdx) => {
      const removedStart = lines.length;
      if (hunk.removed) {
        for (const l of hunk.removed.split("\n")) {
          lines.push(l);
          hunkOfLine.push(hIdx);
        }
      }
      const addedStart = lines.length;
      if (hunk.added) {
        for (const l of hunk.added.split("\n")) {
          lines.push(l);
          hunkOfLine.push(hIdx);
        }
      }
      offsets.push({ removedStart, addedStart });
    });
    return { lines, hunkOfLine, offsets };
  }, [selectedTurnChange]);

  const isDiffViewActive =
    previewView === "diff" &&
    selectedTurnChange !== null &&
    selectedTurnChange.hunks.length > 0;

  const previewSearch = useMemo(() => {
    if (!findOpen || !findQuery) {
      return {
        matches: [],
        matchesByLine: new Map(),
        regexError: false,
      };
    }
    const targetLines = isDiffViewActive ? diffFlat.lines : sourceLines;
    return findMatchesInLines(targetLines, findQuery, {
      caseSensitive: findCaseSensitive,
      useRegex: findRegex,
    });
  }, [
    findOpen,
    findQuery,
    findCaseSensitive,
    findRegex,
    isDiffViewActive,
    diffFlat.lines,
    sourceLines,
  ]);

  const totalMatches = previewSearch.matches.length;
  const clampedActiveMatchIdx =
    totalMatches > 0 ? activeMatchIdx % totalMatches : 0;
  const activeMatch =
    totalMatches > 0 ? previewSearch.matches[clampedActiveMatchIdx] : null;

  useEffect(() => {
    setActiveMatchIdx(0);
  }, [findQuery, findCaseSensitive, findRegex, isDiffViewActive]);

  const navigateMatch = useCallback(
    (delta: number) => {
      if (totalMatches === 0) return;
      setActiveMatchIdx(
        (prev) => (((prev + delta) % totalMatches) + totalMatches) % totalMatches
      );
    },
    [totalMatches]
  );

  // Auto-unfold ancestor blocks & scroll when jumping to previewTarget.lineStart
  useEffect(() => {
    if (preview && previewView === "source" && previewTarget?.lineStart) {
      const lineIdx = previewTarget.lineStart - 1;
      const toUnfold = findAncestorFoldStarts(lineIdx, foldedLines, foldRanges);
      if (toUnfold.length > 0) {
        setFoldedLines((prev) => {
          const next = new Set(prev);
          for (const k of toUnfold) next.delete(k);
          return next;
        });
      }
      setTimeout(() => {
        sourceLineRefs.current.get(lineIdx)?.scrollIntoView({
          behavior: "smooth",
          block: "center",
        });
      }, 40);
    }
  }, [preview, previewView, previewTarget?.lineStart, foldRanges]);

  // Auto-unfold and scroll to the active in-file search match
  useEffect(() => {
    if (!findOpen || !activeMatch) return;
    if (isDiffViewActive) {
      const hIdx = diffFlat.hunkOfLine[activeMatch.lineIndex];
      if (hIdx !== undefined && collapsedHunks.has(hIdx)) {
        setCollapsedHunks((prev) => {
          const next = new Set(prev);
          next.delete(hIdx);
          return next;
        });
      }
      const timer = window.setTimeout(() => {
        diffLineRefs.current.get(activeMatch.lineIndex)?.scrollIntoView({
          behavior: "smooth",
          block: "center",
        });
      }, 20);
      return () => window.clearTimeout(timer);
    } else {
      const toUnfold = findAncestorFoldStarts(
        activeMatch.lineIndex,
        foldedLines,
        foldRanges
      );
      if (toUnfold.length > 0) {
        setFoldedLines((prev) => {
          const next = new Set(prev);
          for (const k of toUnfold) next.delete(k);
          return next;
        });
      }
      const timer = window.setTimeout(() => {
        sourceLineRefs.current.get(activeMatch.lineIndex)?.scrollIntoView({
          behavior: "smooth",
          block: "center",
        });
      }, 20);
      return () => window.clearTimeout(timer);
    }
  }, [findOpen, activeMatch, isDiffViewActive, foldRanges, diffFlat.hunkOfLine]);

  const toggleFoldLine = useCallback((startLine: number) => {
    setFoldedLines((prev) => {
      const next = new Set(prev);
      if (next.has(startLine)) next.delete(startLine);
      else next.add(startLine);
      return next;
    });
  }, []);

  const toggleCollapseHunk = useCallback((hIdx: number) => {
    setCollapsedHunks((prev) => {
      const next = new Set(prev);
      if (next.has(hIdx)) next.delete(hIdx);
      else next.add(hIdx);
      return next;
    });
  }, []);

  const allSourceFolded =
    foldRanges.size > 0 && foldedLines.size >= foldRanges.size;
  const anySourceFolded = foldedLines.size > 0;
  const allHunksCollapsed =
    isDiffViewActive &&
    selectedTurnChange !== null &&
    selectedTurnChange.hunks.length > 0 &&
    collapsedHunks.size >= selectedTurnChange.hunks.length;
  const anyHunksCollapsed = isDiffViewActive && collapsedHunks.size > 0;

  const sessionTreeEntries = useMemo(() => {
    if (sessionScope === "turn" && activeTurnObj) {
      return turnChangesToEntries(activeTurnObj.changes);
    }
    return touchedFilesToEntries(touchedFiles, activeRoot);
  }, [sessionScope, activeTurnObj, touchedFiles, activeRoot]);

  const loadGit = useCallback(async () => {
    if (!activeRoot) {
      setGitInfo(null);
      return;
    }
    setLoadingGit(true);
    try {
      const report = await api.gitStatus(activeRoot);
      setGitInfo(report);
    } catch (e) {
      onNotify(t("drawer.gitNotifyFail", { err: String(e) }));
    } finally {
      setLoadingGit(false);
    }
  }, [activeRoot, onNotify]);

  useEffect(() => {
    if (tab === "git") {
      setSelectedDiffFile(null);
      setDiffText("");
      void loadGit();
    }
  }, [tab, activeRoot, loadGit]);

  const handleSelectFileDiff = async (file: GitChangedFile) => {
    if (!gitInfo?.repoRoot) return;
    if (selectedDiffFile?.path === file.path) {
      setSelectedDiffFile(null);
      setDiffText("");
      return;
    }
    setSelectedDiffFile(file);
    setLoadingDiff(true);
    try {
      const diff = await api.gitDiffFile(
        gitInfo.repoRoot,
        file.path,
        file.status === "??"
      );
      setDiffText(diff || t("drawer.gitDiffEmpty"));
    } catch (e) {
      setDiffText(t("drawer.gitNotifyFail", { err: String(e) }));
    } finally {
      setLoadingDiff(false);
    }
  };

  const handleCommit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!gitInfo?.repoRoot || !commitMsg.trim()) return;
    setBusyAction("commit");
    try {
      await api.gitCommit(gitInfo.repoRoot, commitMsg.trim(), true);
      setCommitMsg("");
      setSelectedDiffFile(null);
      setDiffText("");
      onNotify(
        t("drawer.gitNotifyCommit", {
          msg: commitMsg.trim().slice(0, 48),
        })
      );
      await loadGit();
    } catch (err) {
      onNotify(t("drawer.gitNotifyFail", { err: String(err) }));
    } finally {
      setBusyAction(null);
    }
  };

  const handlePull = async () => {
    if (!gitInfo?.repoRoot) return;
    setBusyAction("pull");
    try {
      const out = await api.gitPull(gitInfo.repoRoot);
      onNotify(
        t("drawer.gitNotifyPull", {
          msg: out ? out.slice(0, 60) : "OK",
        })
      );
      await loadGit();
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
      await loadGit();
    } catch (err) {
      onNotify(t("drawer.gitNotifyFail", { err: String(err) }));
    } finally {
      setBusyAction(null);
    }
  };

  const handleSwitchBranch = async (branchName: string, createNew = false) => {
    if (!gitInfo?.repoRoot) return;
    const target = branchName.trim();
    if (!target) return;
    if (!createNew && target === gitInfo.branch) {
      setBranchMenuOpen(false);
      return;
    }
    setBusyAction("branch");
    try {
      await api.gitCheckoutBranch(gitInfo.repoRoot, target, createNew);
      setBranchMenuOpen(false);
      setNewBranchName("");
      setSelectedDiffFile(null);
      setDiffText("");
      onNotify(
        t(createNew ? "drawer.gitBranchCreated" : "drawer.gitBranchSwitched", {
          branch: target,
        })
      );
      await loadGit();
    } catch (err) {
      onNotify(t("drawer.gitNotifyFail", { err: String(err) }));
    } finally {
      setBusyAction(null);
    }
  };

  const maxDrawer = Math.max(320, Math.floor(maxWidth));
  const isSplitPreview = tab === "files" && previewTarget !== null;
  const prevSplitPreviewRef = useRef(isSplitPreview);
  const MIN_PREVIEW_PANE_WIDTH = 220;
  const IDEAL_PREVIEW_PANE_WIDTH = 360;

  // When entering split preview from single-column Files view, preserve the exact
  // manually dragged file bar width instead of shrinking back to an old tree width.
  useEffect(() => {
    const wasSplit = prevSplitPreviewRef.current;
    prevSplitPreviewRef.current = isSplitPreview;
    if (!wasSplit && isSplitPreview) {
      const targetTreeWidth = Math.max(150, Math.min(720, drawerWidth));
      if (drawerTreeWidth !== targetTreeWidth) {
        onChangeDrawerTreeWidth(targetTreeWidth);
      }
      const maxViewportDrawer = Math.min(
        1400,
        maxDrawer
      );
      const minNeededTotal = Math.min(
        maxViewportDrawer,
        targetTreeWidth + IDEAL_PREVIEW_PANE_WIDTH
      );
      if (drawerPreviewWidth < minNeededTotal) {
        onChangeDrawerPreviewWidth(Math.round(minNeededTotal));
      }
    }
  }, [
    isSplitPreview,
    drawerWidth,
    drawerTreeWidth,
    drawerPreviewWidth,
    onChangeDrawerTreeWidth,
    onChangeDrawerPreviewWidth,
  ]);

  // On the exact render where split preview first opens, use drawerWidth synchronously
  // so there is zero one-frame shrink flicker before the effect syncs state.
  const effectiveTreeWidth =
    !prevSplitPreviewRef.current && isSplitPreview
      ? drawerWidth
      : drawerTreeWidth;
  const minTotalForTree = Math.min(
    maxDrawer,
    effectiveTreeWidth + IDEAL_PREVIEW_PANE_WIDTH
  );
  const activeDrawerWidth = Math.min(
    maxDrawer,
    isSplitPreview
      ? !prevSplitPreviewRef.current
        ? Math.max(drawerPreviewWidth, minTotalForTree)
        : drawerPreviewWidth
      : drawerWidth
  );
  const clampedTreeWidth = Math.min(
    effectiveTreeWidth,
    Math.max(160, activeDrawerWidth - MIN_PREVIEW_PANE_WIDTH)
  );

  return (
    <div className="flex h-full shrink-0">
      <ResizeHandle
        title={t("layout.resizeTooltip")}
        onDragStart={() => {
          dragStartWidthRef.current = activeDrawerWidth;
        }}
        onDragMove={(dx) => {
          const maxAllowed = maxDrawer;
          const minAllowed = Math.min(maxDrawer, isSplitPreview ? 420 : 240);
          const next = Math.round(
            Math.max(
              minAllowed,
              Math.min(maxAllowed, dragStartWidthRef.current - dx)
            )
          );
          if (isSplitPreview) {
            onChangeDrawerPreviewWidth(next);
          } else {
            onChangeDrawerWidth(next);
            if (tab === "files") {
              onChangeDrawerTreeWidth(Math.min(720, next));
            }
          }
        }}
        onReset={() => {
          if (isSplitPreview) {
            onChangeDrawerPreviewWidth(
              Math.max(680, effectiveTreeWidth + IDEAL_PREVIEW_PANE_WIDTH)
            );
          } else {
            onChangeDrawerWidth(320);
            if (tab === "files") {
              onChangeDrawerTreeWidth(320);
            }
          }
        }}
      />
      <aside
        style={{ width: activeDrawerWidth }}
        className="flex h-full min-w-0 shrink-0 flex-col border-l border-zinc-800/80 bg-zinc-950/90"
      >
      {/* Top Drawer Header */}
      <div className="flex h-12 shrink-0 items-center justify-between border-b border-zinc-800/70 px-3">
        <div className="grid grid-cols-2 gap-1 rounded-lg bg-zinc-900 p-0.5 text-xs">
          <button
            onClick={() => onChangeTab("files")}
            className={`inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 font-medium transition ${
              tab === "files"
                ? "bg-zinc-800 text-zinc-100"
                : "text-zinc-400 hover:text-zinc-200"
            }`}
          >
            <FileCode2 className="h-3.5 w-3.5" />
            {t("drawer.tabFiles")} ({touchedFiles.length})
          </button>
          <button
            onClick={() => onChangeTab("git")}
            className={`inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 font-medium transition ${
              tab === "git"
                ? "bg-zinc-800 text-zinc-100"
                : "text-zinc-400 hover:text-zinc-200"
            }`}
          >
            <GitBranch className="h-3.5 w-3.5" />
            {t("drawer.tabGit")}
            {gitInfo?.isRepo && gitInfo.files.length > 0 && (
              <span className="rounded bg-amber-500/20 px-1 text-micro text-amber-400">
                {gitInfo.files.length}
              </span>
            )}
          </button>
        </div>

        <Tooltip content={t("drawer.closeTooltip")}>
          <button
            onClick={onClose}
            className="rounded-lg p-1.5 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100"
          >
            <X className="h-4 w-4" />
          </button>
        </Tooltip>
      </div>

      {/* Main Drawer Body */}
      {tab === "files" ? (
        <div className="flex min-h-0 flex-1 overflow-hidden">
          {/* Left Column: Persistent VS Code-style Tree Explorer */}
          <div
            style={isSplitPreview ? { width: clampedTreeWidth } : undefined}
            className={`flex h-full flex-col overflow-hidden ${
              isSplitPreview
                ? "shrink-0 border-r border-zinc-800/70"
                : "flex-1"
            }`}
          >
            {/* Mode Switcher: 项目目录 vs 本会话改动 */}
            <div className="flex shrink-0 items-center gap-1 border-b border-zinc-800/70 px-2.5 py-1.5 text-caption">
              <button
                onClick={() => setTreeMode("workspace")}
                className={`inline-flex flex-1 items-center justify-center gap-1 rounded-md py-1 font-medium transition ${
                  treeMode === "workspace"
                    ? "bg-zinc-800 text-zinc-100"
                    : "text-zinc-400 hover:text-zinc-200"
                }`}
              >
                <FolderTree className="h-3 w-3" />
                {t("drawer.sectionExplorer")}
              </button>
              <button
                onClick={() => setTreeMode("session")}
                className={`inline-flex flex-1 items-center justify-center gap-1 rounded-md py-1 font-medium transition ${
                  treeMode === "session"
                    ? "bg-zinc-800 text-zinc-100"
                    : "text-zinc-400 hover:text-zinc-200"
                }`}
              >
                <FileDiff className="h-3 w-3" />
                {t("drawer.sectionSessionChanges")}
              </button>
            </div>

            {treeMode === "workspace" ? (
              activeRoot ? (
                <WorkspaceDirTree
                  rootPath={activeRoot}
                  alternateRoot={
                    inferredProjectRoot && inferredProjectRoot !== activeRoot
                      ? inferredProjectRoot
                      : workspacePath && workspacePath !== activeRoot
                      ? workspacePath
                      : null
                  }
                  selectedPath={previewTarget?.path ?? null}
                  onChangeRoot={setActiveRoot}
                  onSelectFile={handleSelectFileFromTree}
                />
              ) : (
                <div className="flex flex-1 flex-col items-center justify-center gap-2 p-4 text-center text-xs text-zinc-500">
                  <FolderTree className="h-6 w-6 text-zinc-700" />
                  <p>{t("drawer.noWorkspace")}</p>
                  <button
                    onClick={async () => {
                      const picked = await api.pickDirectory();
                      if (picked) setActiveRoot(picked);
                    }}
                    className="rounded-lg border border-zinc-800 bg-zinc-900 px-3 py-1 text-caption text-zinc-300 hover:bg-zinc-800"
                  >
                    {t("drawer.pickWorkspaceBtn")}
                  </button>
                </div>
              )
            ) : (
              /* Session Changes Tree (Current Turn vs All Session) */
              <div className="flex flex-1 flex-col overflow-hidden">
                {turns.length > 0 && (
                  <div className="shrink-0 space-y-1.5 border-b border-zinc-800/60 bg-zinc-900/35 px-2.5 py-2">
                    <div className="flex items-center justify-between gap-1 text-micro">
                      <div className="flex items-center gap-1">
                        <button
                          onClick={() => setSessionScope("turn")}
                          className={`rounded px-1.5 py-0.5 font-medium transition ${
                            sessionScope === "turn"
                              ? "bg-indigo-500/20 text-indigo-300"
                              : "text-zinc-400 hover:text-zinc-200"
                          }`}
                        >
                          {locale === "en" ? "This Turn" : "当前轮次"}
                        </button>
                        <button
                          onClick={() => setSessionScope("all")}
                          className={`rounded px-1.5 py-0.5 font-medium transition ${
                            sessionScope === "all"
                              ? "bg-indigo-500/20 text-indigo-300"
                              : "text-zinc-400 hover:text-zinc-200"
                          }`}
                        >
                          {t("drawer.allTurns")} ({touchedFiles.length})
                        </button>
                      </div>

                      {sessionScope === "turn" && activeTurnObj && (
                        <div className="flex items-center gap-0.5 text-zinc-400">
                          <button
                            disabled={activeTurnObj.turnNumber <= 1}
                            onClick={() =>
                              onSelectTurn(activeTurnObj.turnNumber - 1)
                            }
                            title={locale === "en" ? "Previous turn" : "上一轮对话"}
                            className="rounded p-0.5 hover:bg-zinc-800 hover:text-zinc-100 disabled:opacity-30"
                          >
                            <ChevronLeft className="h-3 w-3" />
                          </button>
                          <span className="font-mono text-micro text-zinc-300">
                            #{activeTurnObj.turnNumber}/{turns.length}
                          </span>
                          <button
                            disabled={activeTurnObj.turnNumber >= turns.length}
                            onClick={() =>
                              onSelectTurn(activeTurnObj.turnNumber + 1)
                            }
                            title={locale === "en" ? "Next turn" : "下一轮对话"}
                            className="rounded p-0.5 hover:bg-zinc-800 hover:text-zinc-100 disabled:opacity-30"
                          >
                            <ChevronRight className="h-3 w-3" />
                          </button>
                        </div>
                      )}
                    </div>

                    {sessionScope === "turn" && activeTurnObj && (
                      <p
                        title={activeTurnObj.userPrompt}
                        className="line-clamp-2 text-caption leading-snug text-zinc-400"
                      >
                        {activeTurnObj.userPrompt}
                      </p>
                    )}
                  </div>
                )}

                <CompactFileTree
                  entries={sessionTreeEntries}
                  selectedPath={previewTarget?.path ?? null}
                  emptyText={
                    sessionScope === "turn"
                      ? t("drawer.noChangesInTurn")
                      : t("drawer.noChanges")
                  }
                  emptyHint={
                    locale === "en"
                      ? sessionScope === "turn"
                        ? "Click another turn on the left, or switch to All turns / Explorer"
                        : "Switch to Explorer to browse the full workspace tree"
                      : sessionScope === "turn"
                      ? "点击左侧其他轮次对话，或切换查看「全部」/「项目目录」"
                      : "可切换到「项目目录」浏览完整目录树"
                  }
                  onSelectFile={handleSelectFileFromTree}
                />
              </div>
            )}
          </div>

          {/* Inner Resize Handle between File Tree and Code Preview */}
          {isSplitPreview && previewTarget && (
            <ResizeHandle
              title={t("layout.resizeTooltip")}
              onDragStart={() => {
                dragStartTreeWidthRef.current = clampedTreeWidth;
              }}
              onDragMove={(dx) => {
                const maxTree = Math.min(
                  720,
                  Math.max(180, activeDrawerWidth - MIN_PREVIEW_PANE_WIDTH)
                );
                const next = Math.round(
                  Math.max(150, Math.min(maxTree, dragStartTreeWidthRef.current + dx))
                );
                onChangeDrawerTreeWidth(next);
                onChangeDrawerWidth(Math.max(240, next));
              }}
              onReset={() => {
                onChangeDrawerTreeWidth(320);
                onChangeDrawerWidth(320);
              }}
            />
          )}

          {/* Right Column: Split Preview Pane (VS Code Editor Style) */}
          {isSplitPreview && previewTarget && (
            <div className="flex min-w-0 flex-1 flex-col overflow-hidden bg-zinc-950">
              {/* Preview Header */}
              <div className="flex shrink-0 items-center justify-between gap-2 border-b border-zinc-800/70 bg-zinc-900/50 px-3 py-2">
                <div className="flex min-w-0 items-center gap-1.5">
                  {selectedTurnChange && actionBadge(selectedTurnChange.action) && (
                    <span
                      className={`shrink-0 rounded px-1 font-mono text-micro font-semibold ${
                        actionBadge(selectedTurnChange.action)!.cls
                      }`}
                    >
                      {actionBadge(selectedTurnChange.action)!.letter}
                    </span>
                  )}
                  <span
                    title={previewTarget.path}
                    className="truncate font-mono text-xs font-medium text-zinc-100"
                  >
                    {preview?.fileName ??
                      previewTarget.path.split("/").pop() ??
                      previewTarget.path}
                    {previewTarget.lineStart
                      ? `:${previewTarget.lineStart}`
                      : ""}
                  </span>
                </div>

                <div className="flex shrink-0 items-center gap-1">
                  {selectedTurnChange && selectedTurnChange.hunks.length > 0 && (
                    <div className="mr-1 flex rounded-md border border-zinc-800 bg-zinc-950 p-0.5 text-micro">
                      <button
                        onClick={() => setPreviewView("diff")}
                        className={`rounded px-1.5 py-0.5 transition ${
                          previewView === "diff"
                            ? "bg-indigo-500/25 text-indigo-200"
                            : "text-zinc-400 hover:text-zinc-200"
                        }`}
                      >
                        {t("drawer.previewTabDiff")}
                      </button>
                      <button
                        onClick={() => setPreviewView("source")}
                        className={`rounded px-1.5 py-0.5 transition ${
                          previewView === "source"
                            ? "bg-indigo-500/25 text-indigo-200"
                            : "text-zinc-400 hover:text-zinc-200"
                        }`}
                      >
                        {t("drawer.previewTabSource")}
                      </button>
                    </div>
                  )}

                  {/* In-file search toggle */}
                  <button
                    type="button"
                    onClick={() => {
                      setFindOpen((prev) => {
                        const next = !prev;
                        if (next) {
                          requestAnimationFrame(() => {
                            findInputRef.current?.focus();
                            findInputRef.current?.select();
                          });
                        }
                        return next;
                      });
                    }}
                    title={t("drawer.previewFindTooltip")}
                    className={`rounded border p-1 transition ${
                      findOpen
                        ? "border-indigo-500/60 bg-indigo-500/20 text-indigo-200"
                        : "border-zinc-800 bg-zinc-900 text-zinc-400 hover:text-zinc-100"
                    }`}
                  >
                    <Search className="h-3 w-3" />
                  </button>

                  {/* Fold all / Unfold all controls */}
                  {isDiffViewActive && selectedTurnChange && selectedTurnChange.hunks.length > 0 ? (
                    <>
                      <button
                        type="button"
                        disabled={allHunksCollapsed}
                        onClick={() =>
                          setCollapsedHunks(
                            new Set(selectedTurnChange.hunks.map((_, i) => i))
                          )
                        }
                        title={t("drawer.previewFoldAllTooltip")}
                        className="rounded border border-zinc-800 bg-zinc-900 p-1 text-zinc-400 transition hover:text-zinc-100 disabled:opacity-35"
                      >
                        <ChevronsDownUp className="h-3 w-3" />
                      </button>
                      <button
                        type="button"
                        disabled={!anyHunksCollapsed}
                        onClick={() => setCollapsedHunks(new Set())}
                        title={t("drawer.previewUnfoldAllTooltip")}
                        className="rounded border border-zinc-800 bg-zinc-900 p-1 text-zinc-400 transition hover:text-zinc-100 disabled:opacity-35"
                      >
                        <ChevronsUpDown className="h-3 w-3" />
                      </button>
                    </>
                  ) : !isDiffViewActive && foldRanges.size > 0 ? (
                    <>
                      <button
                        type="button"
                        disabled={allSourceFolded}
                        onClick={() =>
                          setFoldedLines(new Set(foldRanges.keys()))
                        }
                        title={t("drawer.previewFoldAllTooltip")}
                        className="rounded border border-zinc-800 bg-zinc-900 p-1 text-zinc-400 transition hover:text-zinc-100 disabled:opacity-35"
                      >
                        <ChevronsDownUp className="h-3 w-3" />
                      </button>
                      <button
                        type="button"
                        disabled={!anySourceFolded}
                        onClick={() => setFoldedLines(new Set())}
                        title={t("drawer.previewUnfoldAllTooltip")}
                        className="rounded border border-zinc-800 bg-zinc-900 p-1 text-zinc-400 transition hover:text-zinc-100 disabled:opacity-35"
                      >
                        <ChevronsUpDown className="h-3 w-3" />
                      </button>
                    </>
                  ) : null}

                  <button
                    onClick={async () => {
                      await navigator.clipboard.writeText(previewTarget.path);
                      setCopiedPath(true);
                      setTimeout(() => setCopiedPath(false), 1500);
                    }}
                    title={locale === "en" ? "Copy path" : "复制路径"}
                    className="rounded border border-zinc-800 bg-zinc-900 p-1 text-zinc-400 hover:text-zinc-100"
                  >
                    {copiedPath ? (
                      <Check className="h-3 w-3 text-emerald-400" />
                    ) : (
                      <Copy className="h-3 w-3" />
                    )}
                  </button>
                  <button
                    onClick={() =>
                      void api.openInEditor(previewTarget.path, "vscode")
                    }
                    className="rounded border border-zinc-800 bg-zinc-900 px-1.5 py-0.5 text-micro text-zinc-300 hover:border-indigo-500/50 hover:text-indigo-300"
                  >
                    VS Code
                  </button>
                  <button
                    onClick={() => void api.revealInFinder(previewTarget.path)}
                    title={t("drawer.previewReveal")}
                    className="rounded border border-zinc-800 bg-zinc-900 p-1 text-zinc-400 hover:text-zinc-100"
                  >
                    <FolderOpen className="h-3 w-3" />
                  </button>
                  <button
                    onClick={() => onSelectPreview(null)}
                    title={t("common.close")}
                    className="rounded p-1 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                </div>
              </div>

              {/* In-File Search Bar */}
              {findOpen && (
                <div className="flex shrink-0 flex-wrap items-center gap-1.5 border-b border-zinc-800/70 bg-zinc-900/70 px-2.5 py-1.5 text-caption">
                  <div className="relative flex min-w-[140px] flex-1 items-center">
                    <Search className="pointer-events-none absolute left-2 h-3 w-3 text-zinc-500" />
                    <input
                      ref={findInputRef}
                      type="text"
                      value={findQuery}
                      onChange={(e) => setFindQuery(e.target.value)}
                      onKeyDown={(e) => {
                        if (isImeComposingKeyEvent(e, false, 0)) return;
                        if (e.key === "Enter") {
                          e.preventDefault();
                          navigateMatch(e.shiftKey ? -1 : 1);
                        } else if (e.key === "Escape") {
                          e.preventDefault();
                          e.stopPropagation();
                          setFindOpen(false);
                        }
                      }}
                      placeholder={t("drawer.previewFindPlaceholder")}
                      className={`h-7 w-full rounded-md border bg-zinc-950/90 pr-6 pl-6.5 font-mono text-caption text-zinc-100 placeholder-zinc-500 outline-none transition ${
                        previewSearch.regexError
                          ? "border-rose-500/70 focus:border-rose-500"
                          : "border-zinc-800 focus:border-indigo-500/60"
                      }`}
                    />
                    {findQuery && (
                      <button
                        type="button"
                        onClick={() => {
                          setFindQuery("");
                          findInputRef.current?.focus();
                        }}
                        title={t("common.clear")}
                        className="absolute right-1.5 rounded p-0.5 text-zinc-500 hover:bg-zinc-800 hover:text-zinc-200"
                      >
                        <X className="h-3 w-3" />
                      </button>
                    )}
                  </div>

                  <button
                    type="button"
                    onClick={() => setFindCaseSensitive((v) => !v)}
                    title={t("drawer.previewFindCaseTooltip")}
                    className={`h-7 rounded-md border px-1.5 font-mono text-micro font-semibold transition ${
                      findCaseSensitive
                        ? "border-indigo-500/60 bg-indigo-500/20 text-indigo-200"
                        : "border-zinc-800 bg-zinc-950/60 text-zinc-400 hover:text-zinc-200"
                    }`}
                  >
                    Aa
                  </button>
                  <button
                    type="button"
                    onClick={() => setFindRegex((v) => !v)}
                    title={t("drawer.previewFindRegexTooltip")}
                    className={`h-7 rounded-md border px-1.5 font-mono text-micro font-semibold transition ${
                      findRegex
                        ? "border-indigo-500/60 bg-indigo-500/20 text-indigo-200"
                        : "border-zinc-800 bg-zinc-950/60 text-zinc-400 hover:text-zinc-200"
                    }`}
                  >
                    .*
                  </button>

                  <span
                    className={`min-w-[56px] text-center font-mono text-micro ${
                      previewSearch.regexError || (findQuery && totalMatches === 0)
                        ? "text-rose-400"
                        : "text-zinc-400"
                    }`}
                  >
                    {previewSearch.regexError
                      ? t("drawer.previewFindInvalidRegex")
                      : !findQuery
                      ? ""
                      : totalMatches === 0
                      ? t("drawer.previewFindNoMatch")
                      : `${clampedActiveMatchIdx + 1} / ${totalMatches}`}
                  </span>

                  <div className="flex items-center gap-0.5">
                    <button
                      type="button"
                      disabled={totalMatches === 0}
                      onClick={() => navigateMatch(-1)}
                      title={t("conv.findPrev")}
                      className="rounded p-1 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100 disabled:opacity-35"
                    >
                      <ChevronUp className="h-3.5 w-3.5" />
                    </button>
                    <button
                      type="button"
                      disabled={totalMatches === 0}
                      onClick={() => navigateMatch(1)}
                      title={t("conv.findNext")}
                      className="rounded p-1 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100 disabled:opacity-35"
                    >
                      <ChevronDown className="h-3.5 w-3.5" />
                    </button>
                    <button
                      type="button"
                      onClick={() => setFindOpen(false)}
                      title={t("common.close")}
                      className="rounded p-1 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100"
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </div>
              )}

              {/* Preview Body: Turn Diff Hunks OR Full Syntax-Highlighted Source */}
              {isDiffViewActive && selectedTurnChange ? (
                <div
                  style={{ fontSize: "var(--hub-preview-font-size)" }}
                  className="flex-1 overflow-auto p-3 space-y-3 font-mono leading-relaxed"
                >
                  {selectedTurnChange.hunks.map((hunk, hIdx) => {
                    const isHunkCollapsed = collapsedHunks.has(hIdx);
                    const removedLines = hunk.removed
                      ? hunk.removed.split("\n")
                      : [];
                    const addedLines = hunk.added ? hunk.added.split("\n") : [];
                    const hunkOffsets = diffFlat.offsets[hIdx] ?? {
                      removedStart: 0,
                      addedStart: 0,
                    };
                    const activeGlobal = activeMatch?.globalIndex ?? -1;

                    return (
                      <div
                        key={hIdx}
                        className="overflow-hidden rounded-lg border border-zinc-800 bg-zinc-950"
                      >
                        <button
                          type="button"
                          onClick={() => toggleCollapseHunk(hIdx)}
                          className="flex w-full items-center justify-between border-b border-zinc-800/70 bg-zinc-900/60 px-2.5 py-1 text-left text-micro text-zinc-400 transition hover:bg-zinc-800/60 hover:text-zinc-200"
                        >
                          <span className="flex items-center gap-1.5">
                            {isHunkCollapsed ? (
                              <ChevronRight className="h-3 w-3 text-zinc-500" />
                            ) : (
                              <ChevronDown className="h-3 w-3 text-zinc-500" />
                            )}
                            {locale === "en"
                              ? `Hunk #${hIdx + 1}`
                              : `改动块 #${hIdx + 1}`}
                          </span>
                          <span className="flex items-center gap-1.5 font-mono text-micro">
                            {removedLines.length > 0 && (
                              <span className="text-rose-400">
                                -{removedLines.length}
                              </span>
                            )}
                            {addedLines.length > 0 && (
                              <span className="text-emerald-400">
                                +{addedLines.length}
                              </span>
                            )}
                          </span>
                        </button>
                        {!isHunkCollapsed && (
                          <div className="overflow-x-auto py-1.5">
                            {removedLines.map((line, i) => {
                              const flatIdx = hunkOffsets.removedStart + i;
                              const lineMatches =
                                previewSearch.matchesByLine.get(flatIdx);
                              const segments = splitPlainLineWithMatches(
                                line,
                                lineMatches,
                                activeGlobal
                              );
                              return (
                                <div
                                  key={`r-${i}`}
                                  ref={(el) => {
                                    if (el) diffLineRefs.current.set(flatIdx, el);
                                    else diffLineRefs.current.delete(flatIdx);
                                  }}
                                  className="bg-rose-500/12 px-2.5 text-rose-300 whitespace-pre"
                                >
                                  -{" "}
                                  {segments.map((seg, sIdx) =>
                                    seg.isMatch ? (
                                      <mark
                                        key={sIdx}
                                        className={
                                          seg.isActive
                                            ? "preview-find-match-active"
                                            : "preview-find-match"
                                        }
                                      >
                                        {seg.text}
                                      </mark>
                                    ) : (
                                      <span key={sIdx}>{seg.text}</span>
                                    )
                                  )}
                                </div>
                              );
                            })}
                            {addedLines.map((line, i) => {
                              const flatIdx = hunkOffsets.addedStart + i;
                              const lineMatches =
                                previewSearch.matchesByLine.get(flatIdx);
                              const segments = splitPlainLineWithMatches(
                                line,
                                lineMatches,
                                activeGlobal
                              );
                              return (
                                <div
                                  key={`a-${i}`}
                                  ref={(el) => {
                                    if (el) diffLineRefs.current.set(flatIdx, el);
                                    else diffLineRefs.current.delete(flatIdx);
                                  }}
                                  className="bg-emerald-500/12 px-2.5 text-emerald-300 whitespace-pre"
                                >
                                  +{" "}
                                  {segments.map((seg, sIdx) =>
                                    seg.isMatch ? (
                                      <mark
                                        key={sIdx}
                                        className={
                                          seg.isActive
                                            ? "preview-find-match-active"
                                            : "preview-find-match"
                                        }
                                      >
                                        {seg.text}
                                      </mark>
                                    ) : (
                                      <span key={sIdx}>{seg.text}</span>
                                    )
                                  )}
                                </div>
                              );
                            })}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              ) : (
                <div
                  style={{ fontSize: "var(--hub-preview-font-size)" }}
                  className="flex-1 overflow-auto bg-zinc-950 font-mono leading-relaxed"
                >
                  {previewLoading ? (
                    <div className="flex h-40 items-center justify-center text-xs text-zinc-500">
                      {t("drawer.previewLoading")}
                    </div>
                  ) : previewError ? (
                    <div className="p-4 text-xs text-rose-400 whitespace-pre-wrap">
                      {previewError}
                    </div>
                  ) : preview?.isBinary ? (
                    <div className="flex h-40 flex-col items-center justify-center gap-2 p-4 text-xs text-zinc-500">
                      <p>{t("drawer.previewBinary")}</p>
                      <button
                        onClick={() =>
                          void api.revealInFinder(previewTarget.path)
                        }
                        className="rounded-lg border border-zinc-700 bg-zinc-800 px-3 py-1 text-zinc-200 hover:bg-zinc-700"
                      >
                        {t("drawer.previewReveal")}
                      </button>
                    </div>
                  ) : preview ? (
                    <div className="py-2">
                      {sourceLines.map((rawLine, idx) => {
                        if (hiddenLines.has(idx)) return null;

                        const lineNo = idx + 1;
                        const inRange =
                          previewTarget.lineStart !== undefined &&
                          lineNo >= previewTarget.lineStart &&
                          lineNo <=
                            (previewTarget.lineEnd ?? previewTarget.lineStart);
                        const foldRange = foldRanges.get(idx);
                        const isFolded =
                          foldRange !== undefined && foldedLines.has(idx);
                        const foldedCount = foldRange
                          ? foldRange.endLine - foldRange.startLine
                          : 0;

                        const lineMatches =
                          findOpen && findQuery
                            ? previewSearch.matchesByLine.get(idx)
                            : undefined;
                        const hasActiveMatchOnLine =
                          activeMatch?.lineIndex === idx;
                        const activeGlobal = activeMatch?.globalIndex ?? -1;

                        const baseHtml = highlightedLines[idx];
                        const finalHtml =
                          baseHtml !== null && baseHtml !== undefined
                            ? highlightHtmlWithMatches(
                                baseHtml,
                                lineMatches,
                                activeGlobal
                              )
                            : null;

                        return (
                          <div
                            key={lineNo}
                            ref={(el) => {
                              if (el) sourceLineRefs.current.set(idx, el);
                              else sourceLineRefs.current.delete(idx);
                            }}
                            className={`group flex items-start px-2 ${
                              inRange
                                ? "bg-indigo-500/20"
                                : hasActiveMatchOnLine
                                ? "bg-amber-500/10"
                                : "hover:bg-zinc-900/60"
                            }`}
                          >
                            <span
                              style={{
                                fontSize:
                                  "calc(var(--hub-preview-font-size) - 1.5px)",
                              }}
                              className="mr-1 w-10 shrink-0 select-none text-right text-zinc-500"
                            >
                              {lineNo}
                            </span>

                            {/* Code folding gutter */}
                            <span className="mr-1.5 flex h-[1.6em] w-4 shrink-0 items-center justify-center select-none">
                              {foldRange ? (
                                <button
                                  type="button"
                                  onClick={() => toggleFoldLine(idx)}
                                  title={
                                    isFolded
                                      ? t("drawer.previewUnfoldLineTooltip")
                                      : t("drawer.previewFoldLineTooltip")
                                  }
                                  className={`flex h-4 w-4 items-center justify-center rounded transition ${
                                    isFolded
                                      ? "bg-indigo-500/20 text-indigo-300 hover:bg-indigo-500/35"
                                      : "text-zinc-600 opacity-50 group-hover:opacity-100 hover:bg-zinc-800 hover:text-zinc-200"
                                  }`}
                                >
                                  {isFolded ? (
                                    <ChevronRight className="h-3 w-3" />
                                  ) : (
                                    <ChevronDown className="h-3 w-3" />
                                  )}
                                </button>
                              ) : null}
                            </span>

                            {finalHtml !== null ? (
                              <span
                                className="hljs whitespace-pre"
                                dangerouslySetInnerHTML={{
                                  __html: finalHtml || " ",
                                }}
                              />
                            ) : lineMatches && lineMatches.length > 0 ? (
                              <span className="hljs whitespace-pre">
                                {splitPlainLineWithMatches(
                                  rawLine,
                                  lineMatches,
                                  activeGlobal
                                ).map((seg, sIdx) =>
                                  seg.isMatch ? (
                                    <mark
                                      key={sIdx}
                                      className={
                                        seg.isActive
                                          ? "preview-find-match-active"
                                          : "preview-find-match"
                                      }
                                    >
                                      {seg.text}
                                    </mark>
                                  ) : (
                                    <span key={sIdx}>{seg.text}</span>
                                  )
                                )}
                              </span>
                            ) : (
                              <span className="hljs whitespace-pre">
                                {rawLine || " "}
                              </span>
                            )}

                            {isFolded && (
                              <button
                                type="button"
                                onClick={() => toggleFoldLine(idx)}
                                title={t("drawer.previewUnfoldLineTooltip")}
                                className="ml-2 shrink-0 rounded border border-zinc-700/80 bg-zinc-800/80 px-1.5 py-0 text-micro leading-4 text-zinc-300 transition hover:border-indigo-500/60 hover:bg-indigo-500/20 hover:text-indigo-200"
                              >
                                ⋯{" "}
                                {t("drawer.previewFoldedLines", {
                                  count: foldedCount,
                                })}
                              </button>
                            )}
                          </div>
                        );
                      })}
                      {preview.truncated && (
                        <div className="mt-2 border-t border-zinc-800 px-4 py-2 text-caption text-zinc-500">
                          {locale === "en"
                            ? `Large file (${(preview.totalBytes / 1024).toFixed(1)} KB) — showing first 200 KB.`
                            : `文件较大（${(preview.totalBytes / 1024).toFixed(1)} KB），仅预览前 200 KB。`}
                        </div>
                      )}
                    </div>
                  ) : null}
                </div>
              )}
            </div>
          )}
        </div>
      ) : (
        /* Git Panel */
        <div className="flex flex-1 flex-col overflow-hidden">
          {!activeRoot ? (
            <div className="flex flex-1 items-center justify-center p-4 text-center text-xs text-zinc-500">
              {t("drawer.noWorkspace")}
            </div>
          ) : loadingGit && !gitInfo ? (
            <div className="flex flex-1 items-center justify-center text-xs text-zinc-500">
              {t("drawer.gitLoading")}
            </div>
          ) : !gitInfo?.isRepo ? (
            <div className="flex flex-1 flex-col items-center justify-center gap-2 p-4 text-center text-xs text-zinc-500">
              <GitBranch className="h-6 w-6 text-zinc-700" />
              <p>{t("drawer.gitNotRepo")}</p>
              <span className="max-w-full truncate font-mono text-micro text-zinc-600">
                {activeRoot}
              </span>
            </div>
          ) : (
            <div className="flex flex-1 flex-col overflow-y-auto p-3 space-y-4">
              <div className="rounded-xl border border-zinc-800 bg-zinc-900/60 p-3">
                <div className="flex items-center justify-between gap-2">
                  <Tooltip content={t("drawer.gitSwitchBranchTooltip")}>
                    <button
                      type="button"
                      disabled={busyAction !== null}
                      onClick={() => setBranchMenuOpen((o) => !o)}
                      className="flex min-w-0 max-w-full items-center gap-1.5 rounded-lg border border-zinc-800/90 bg-zinc-950/80 px-2 py-1 text-xs font-semibold text-zinc-100 transition hover:border-emerald-500/40 hover:bg-zinc-800/80 disabled:opacity-50"
                    >
                      <GitBranch className="h-3.5 w-3.5 shrink-0 text-emerald-400" />
                      <span className="truncate font-mono">{gitInfo.branch}</span>
                      <ChevronDown
                        className={`h-3 w-3 shrink-0 text-zinc-400 transition-transform ${
                          branchMenuOpen ? "rotate-180" : ""
                        }`}
                      />
                    </button>
                  </Tooltip>
                  <Tooltip content={t("drawer.gitRefreshTooltip")}>
                    <button
                      onClick={() => void loadGit()}
                      disabled={loadingGit}
                      className="rounded p-1 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100"
                    >
                      <RefreshCw
                        className={`h-3.5 w-3.5 ${loadingGit ? "animate-spin" : ""}`}
                      />
                    </button>
                  </Tooltip>
                </div>

                {branchMenuOpen && (
                  <div className="mt-2.5 space-y-2 rounded-lg border border-zinc-800 bg-zinc-950/90 p-2">
                    <div className="px-1 text-micro font-medium uppercase tracking-wider text-zinc-500">
                      {t("drawer.gitBranchesTitle", {
                        count: gitInfo.branches.length,
                      })}
                    </div>
                    <div className="max-h-40 space-y-0.5 overflow-y-auto">
                      {gitInfo.branches.map((br) => {
                        const isCurrent = br === gitInfo.branch;
                        return (
                          <button
                            key={br}
                            type="button"
                            disabled={busyAction !== null}
                            onClick={() => void handleSwitchBranch(br, false)}
                            className={`flex w-full items-center justify-between gap-2 rounded-md px-2 py-1 text-left font-mono text-caption transition ${
                              isCurrent
                                ? "bg-emerald-500/15 text-emerald-300"
                                : "text-zinc-300 hover:bg-zinc-800/80 hover:text-zinc-100"
                            }`}
                          >
                            <span className="truncate">{br}</span>
                            {isCurrent && (
                              <Check className="h-3 w-3 shrink-0 text-emerald-400" />
                            )}
                          </button>
                        );
                      })}
                    </div>
                    <div className="flex items-center gap-1.5 border-t border-zinc-800/80 pt-2">
                      <input
                        type="text"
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
                        className="h-7 min-w-0 flex-1 rounded-md border border-zinc-800 bg-zinc-900 px-2 font-mono text-caption text-zinc-100 placeholder-zinc-600 outline-none focus:border-emerald-500/60"
                      />
                      <button
                        type="button"
                        disabled={!newBranchName.trim() || busyAction !== null}
                        onClick={() =>
                          void handleSwitchBranch(newBranchName, true)
                        }
                        title={t("drawer.gitCreateBranchBtn")}
                        className="inline-flex h-7 shrink-0 items-center gap-1 rounded-md bg-emerald-500/20 px-2 text-caption font-medium text-emerald-300 transition hover:bg-emerald-500/30 disabled:opacity-40"
                      >
                        <Plus className="h-3 w-3" />
                      </button>
                    </div>
                  </div>
                )}

                <div className="mt-2 flex items-center gap-2">
                  <button
                    onClick={() => void handlePull()}
                    disabled={busyAction !== null}
                    className="inline-flex flex-1 items-center justify-center gap-1 rounded-lg border border-zinc-800 bg-zinc-950 py-1.5 text-caption text-zinc-300 transition hover:bg-zinc-800 disabled:opacity-50"
                  >
                    <ArrowDownToLine className="h-3 w-3" />
                    {t("drawer.gitPull")}
                    {gitInfo.behind > 0 ? ` (${gitInfo.behind})` : ""}
                  </button>
                  <button
                    onClick={() => void handlePush()}
                    disabled={busyAction !== null}
                    className="inline-flex flex-1 items-center justify-center gap-1 rounded-lg border border-zinc-800 bg-zinc-950 py-1.5 text-caption text-zinc-300 transition hover:bg-zinc-800 disabled:opacity-50"
                  >
                    <ArrowUpFromLine className="h-3 w-3" />
                    {t("drawer.gitPush")}
                    {gitInfo.ahead > 0 ? ` (${gitInfo.ahead})` : ""}
                  </button>
                </div>
              </div>

              <div>
                <div className="mb-1.5 flex items-center justify-between text-caption font-medium text-zinc-400">
                  <span>
                    {t("drawer.gitChangedFiles", {
                      count: gitInfo.files.length,
                    })}
                  </span>
                  {gitInfo.files.length > 0 && (
                    <span className="text-micro text-zinc-500">
                      {locale === "en" ? "Click to diff" : "点击查看 Diff"}
                    </span>
                  )}
                </div>

                {gitInfo.files.length === 0 ? (
                  <p className="rounded-lg border border-zinc-800/60 bg-zinc-900/40 px-3 py-2 text-xs text-zinc-500">
                    {t("drawer.gitClean")}
                  </p>
                ) : (
                  <div className="space-y-1">
                    {gitInfo.files.map((f) => {
                      const active = selectedDiffFile?.path === f.path;
                      const badgeColor =
                        f.status === "??" || f.status === "A"
                          ? "text-emerald-400 bg-emerald-500/15"
                          : f.status === "D"
                          ? "text-rose-400 bg-rose-500/15"
                          : "text-amber-400 bg-amber-500/15";
                      return (
                        <div key={f.path}>
                          <button
                            onClick={() => void handleSelectFileDiff(f)}
                            className={`flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-caption transition ${
                              active
                                ? "bg-zinc-800 text-zinc-100"
                                : "text-zinc-300 hover:bg-zinc-900"
                            }`}
                          >
                            <span
                              className={`w-5 shrink-0 rounded text-center font-mono text-micro font-semibold ${badgeColor}`}
                            >
                              {f.status}
                            </span>
                            <span className="truncate font-mono">{f.path}</span>
                          </button>

                          {active && (
                            <div className="mt-1 max-h-60 overflow-auto rounded-lg border border-zinc-800 bg-zinc-950 p-2 font-mono text-micro leading-relaxed">
                              {loadingDiff ? (
                                <span className="text-zinc-500">
                                  {t("drawer.gitDiffLoading")}
                                </span>
                              ) : (
                                diffText.split("\n").map((line, i) => (
                                  <div
                                    key={i}
                                    className={
                                      line.startsWith("+") && !line.startsWith("+++")
                                        ? "bg-emerald-500/10 text-emerald-400 whitespace-pre"
                                        : line.startsWith("-") && !line.startsWith("---")
                                        ? "bg-rose-500/10 text-rose-400 whitespace-pre"
                                        : line.startsWith("@@")
                                        ? "text-sky-400 whitespace-pre"
                                        : "text-zinc-400 whitespace-pre"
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
                    })}
                  </div>
                )}
              </div>

              {gitInfo.files.length > 0 && (
                <form onSubmit={handleCommit} className="space-y-2">
                  <textarea
                    value={commitMsg}
                    onChange={(e) => setCommitMsg(e.target.value)}
                    rows={2}
                    placeholder={t("drawer.gitCommitPlaceholder")}
                    className="w-full resize-none rounded-lg border border-zinc-800 bg-zinc-900 p-2 text-xs text-zinc-100 placeholder-zinc-500 outline-none focus:border-indigo-500/60"
                  />
                  <button
                    type="submit"
                    disabled={!commitMsg.trim() || busyAction !== null}
                    className="flex w-full items-center justify-center gap-1.5 rounded-lg bg-indigo-500 py-1.5 text-xs font-medium text-white transition hover:bg-indigo-400 disabled:opacity-40"
                  >
                    <Check className="h-3.5 w-3.5" />
                    {busyAction === "commit"
                      ? t("drawer.gitCommitting")
                      : t("drawer.gitCommitBtn")}
                  </button>
                </form>
              )}

              {gitInfo.recentCommits.length > 0 && (
                <div>
                  <div className="mb-1.5 flex items-center gap-1.5 text-caption font-medium text-zinc-400">
                    <GitCommitHorizontal className="h-3.5 w-3.5" />
                    {locale === "en" ? "Recent Commits" : "最近提交"}
                  </div>
                  <div className="space-y-1.5">
                    {gitInfo.recentCommits.map((c) => (
                      <div
                        key={c.hash}
                        className="rounded-lg border border-zinc-800/60 bg-zinc-900/40 px-2.5 py-1.5"
                      >
                        <div className="line-clamp-1 text-caption text-zinc-200">
                          {c.subject}
                        </div>
                        <div className="mt-0.5 flex items-center justify-between font-mono text-micro text-zinc-500">
                          <span>{c.hash}</span>
                          <span>{c.relativeTime}</span>
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      )}
      </aside>
    </div>
  );
}
