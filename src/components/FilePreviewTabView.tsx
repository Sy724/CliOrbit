import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import hljs from "highlight.js/lib/common";
import {
  Check,
  ChevronDown,
  ChevronRight,
  ChevronsDownUp,
  ChevronsUpDown,
  ChevronUp,
  Code2,
  Copy,
  FileDiff,
  FolderOpen,
  Loader2,
  PanelRight,
  Search,
  X,
} from "lucide-react";
import { api } from "../api";
import { useI18n } from "../i18n";
import { isAbsolutePath, joinPath, pathsEqual } from "../utils/path";
import { formatFileSize } from "../utils/attachments";
import {
  buildInlineDiffRows,
  computeFoldRanges,
  computeHiddenLineSet,
  findAncestorFoldStarts,
  findMatchesInLines,
  highlightHtmlWithMatches,
  splitHighlightedHtmlByLine,
  splitPlainLineWithMatches,
  type FoldRange,
} from "../utils/codePreview";
import { ChangesFileSidebar } from "./ChangesFileSidebar";
import { FileBreadcrumbNav } from "./FileBreadcrumbNav";
import { Tooltip } from "./Tooltip";
import type { FilePreviewTarget } from "./MarkdownRenderer";
import type { FilePreview, GitChangedFile, GitStatusReport } from "../types";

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

interface CachedFilePreviewEntry {
  preview: FilePreview;
  sourceLines: string[];
  foldRanges: Map<number, FoldRange>;
  highlightedLines: string[] | null;
}

const MAX_PREVIEW_CACHE = 24;
const SMALL_FILE_MAX_LINES = 400;
const SMALL_FILE_MAX_BYTES = 16_384;
const filePreviewCache = new Map<string, CachedFilePreviewEntry>();

function getCachedPreview(path: string): CachedFilePreviewEntry | undefined {
  const hit = filePreviewCache.get(path);
  if (!hit) return undefined;
  filePreviewCache.delete(path);
  filePreviewCache.set(path, hit);
  return hit;
}

function setCachedPreview(path: string, entry: CachedFilePreviewEntry): void {
  if (filePreviewCache.has(path)) {
    filePreviewCache.delete(path);
  }
  filePreviewCache.set(path, entry);
  while (filePreviewCache.size > MAX_PREVIEW_CACHE) {
    const oldest = filePreviewCache.keys().next().value;
    if (oldest === undefined) break;
    filePreviewCache.delete(oldest);
  }
}

function computeHighlightLines(
  content: string,
  extension: string
): string[] | null {
  const lang = EXT_LANG_MAP[extension];
  if (!lang || !hljs.getLanguage(lang)) return null;
  try {
    const html = hljs.highlight(content, { language: lang }).value;
    return splitHighlightedHtmlByLine(html);
  } catch {
    return null;
  }
}

interface FilePreviewTabViewProps {
  filePath?: string;
  lineStart?: number;
  lineEnd?: number;
  workspacePath: string | null;
  gitInfo: GitStatusReport | null;
  previewFontSize?: number;
  onSelectFileInTab: (target: FilePreviewTarget) => void;
  onRefreshGit: () => void;
  onNotify: (msg: string) => void;
}

export function FilePreviewTabView({
  filePath,
  lineStart,
  lineEnd,
  workspacePath,
  gitInfo,
  previewFontSize = 13,
  onSelectFileInTab,
  onRefreshGit,
  onNotify,
}: FilePreviewTabViewProps) {
  const { locale, t } = useI18n();
  const [activeRoot, setActiveRoot] = useState<string | null>(
    gitInfo?.repoRoot ?? workspacePath
  );
  const [preview, setPreview] = useState<FilePreview | null>(null);
  const [sourceLines, setSourceLines] = useState<string[]>([]);
  const [foldRanges, setFoldRanges] = useState<Map<number, FoldRange>>(
    () => new Map()
  );
  const [highlightedLines, setHighlightedLines] = useState<string[] | null>(
    null
  );
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [showTree, setShowTree] = useState(true);
  const [imageZoomActual, setImageZoomActual] = useState(false);
  const [foldedLines, setFoldedLines] = useState<Set<number>>(() => new Set());
  const [findOpen, setFindOpen] = useState(false);
  const [findQuery, setFindQuery] = useState("");
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [useRegex, setUseRegex] = useState(false);
  const [activeMatchIdx, setActiveMatchIdx] = useState(0);
  const [breadcrumbRefreshTick, setBreadcrumbRefreshTick] = useState(0);
  const [showDiff, setShowDiff] = useState(false);
  const [diffText, setDiffText] = useState<string | null>(null);
  const [loadingDiff, setLoadingDiff] = useState(false);
  const [activeHunkIdx, setActiveHunkIdx] = useState(0);

  const findInputRef = useRef<HTMLInputElement>(null);
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const pendingScrollLineRef = useRef<number | null>(null);
  const pendingScrollFirstHunkRef = useRef(false);
  const activeFilePathRef = useRef<string | undefined>(filePath);
  activeFilePathRef.current = filePath;

  const prevFilePathRef = useRef<string | undefined>(filePath);
  const [diffRefreshTick, setDiffRefreshTick] = useState(0);

  useEffect(() => {
    setActiveRoot(gitInfo?.repoRoot ?? workspacePath);
  }, [gitInfo?.repoRoot, workspacePath]);

  useEffect(() => {
    let cancelled = false;
    let rafId: number | null = null;
    const isFileChange = prevFilePathRef.current !== filePath;
    prevFilePathRef.current = filePath;

    setError(null);
    setFoldedLines(new Set());
    setActiveMatchIdx(0);
    setImageZoomActual(false);

    if (isFileChange) {
      setShowDiff(false);
      setDiffText(null);
      setLoadingDiff(false);
      setActiveHunkIdx(0);
      pendingScrollFirstHunkRef.current = false;
    }

    if (!filePath) {
      setPreview(null);
      setSourceLines([]);
      setFoldRanges(new Map());
      setHighlightedLines(null);
      setLoading(false);
      return;
    }

    if (!lineStart && scrollContainerRef.current) {
      scrollContainerRef.current.scrollTop = 0;
      scrollContainerRef.current.scrollLeft = 0;
    }

    const cached = getCachedPreview(filePath);
    if (cached) {
      setPreview(cached.preview);
      setSourceLines(cached.sourceLines);
      setFoldRanges(cached.foldRanges);
      setHighlightedLines(cached.highlightedLines);
      setLoading(false);
    } else {
      setLoading(true);
    }

    api
      .readFilePreview(filePath)
      .then((res) => {
        if (cancelled) return;

        if (
          cached &&
          res.content === cached.preview.content &&
          res.totalBytes === cached.preview.totalBytes &&
          res.isBinary === cached.preview.isBinary &&
          res.imageDataUrl === cached.preview.imageDataUrl
        ) {
          return;
        }

        const lines = res.isBinary ? [] : res.content.split("\n");
        const isSmall =
          !res.isBinary &&
          lines.length <= SMALL_FILE_MAX_LINES &&
          res.content.length <= SMALL_FILE_MAX_BYTES;

        if (res.isBinary) {
          const entry: CachedFilePreviewEntry = {
            preview: res,
            sourceLines: [],
            foldRanges: new Map(),
            highlightedLines: null,
          };
          setCachedPreview(filePath, entry);
          setPreview(res);
          setSourceLines([]);
          setFoldRanges(entry.foldRanges);
          setHighlightedLines(null);
          setLoading(false);
          return;
        }

        if (isSmall) {
          const folds = computeFoldRanges(lines, res.extension);
          const hl = computeHighlightLines(res.content, res.extension);
          const entry: CachedFilePreviewEntry = {
            preview: res,
            sourceLines: lines,
            foldRanges: folds,
            highlightedLines: hl,
          };
          setCachedPreview(filePath, entry);
          setPreview(res);
          setSourceLines(lines);
          setFoldRanges(folds);
          setHighlightedLines(hl);
          setLoading(false);
          return;
        }

        // Large file: render plain text immediately, then highlight/fold on next animation frame
        setPreview(res);
        setSourceLines(lines);
        setFoldRanges(new Map());
        setHighlightedLines(null);
        setLoading(false);

        rafId = window.requestAnimationFrame(() => {
          if (cancelled) return;
          const folds = computeFoldRanges(lines, res.extension);
          const hl = computeHighlightLines(res.content, res.extension);
          setCachedPreview(filePath, {
            preview: res,
            sourceLines: lines,
            foldRanges: folds,
            highlightedLines: hl,
          });
          if (!cancelled) {
            setFoldRanges(folds);
            setHighlightedLines(hl);
          }
        });
      })
      .catch((err) => {
        if (!cancelled) {
          if (!cached) {
            setPreview(null);
            setSourceLines([]);
            setFoldRanges(new Map());
            setHighlightedLines(null);
          }
          setError(String(err));
          setLoading(false);
        }
      });

    return () => {
      cancelled = true;
      if (rafId !== null) window.cancelAnimationFrame(rafId);
    };
  }, [filePath, breadcrumbRefreshTick]);

  const isTextPreview = Boolean(filePath && preview && !preview.isBinary);

  const matchedGitFile = useMemo<GitChangedFile | null>(() => {
    if (!filePath || !gitInfo?.isRepo || !gitInfo.repoRoot) return null;
    const repoRoot = gitInfo.repoRoot;
    return (
      gitInfo.files.find((f) => {
        const abs = isAbsolutePath(f.path) ? f.path : joinPath(repoRoot, f.path);
        return pathsEqual(abs, filePath);
      }) ?? null
    );
  }, [filePath, gitInfo]);

  const hasFileChanges = Boolean(isTextPreview && matchedGitFile);

  // Auto-exit inline diff if the file no longer has uncommitted changes (e.g. after refresh/commit)
  useEffect(() => {
    if (showDiff && !hasFileChanges) {
      setShowDiff(false);
      setDiffText(null);
      setActiveHunkIdx(0);
    }
  }, [showDiff, hasFileChanges]);

  // Refresh inline diff content when user clicks refresh while diff mode is active
  useEffect(() => {
    if (diffRefreshTick === 0 || !showDiff || !matchedGitFile || !gitInfo?.repoRoot) {
      return;
    }
    if (matchedGitFile.status === "??") {
      setDiffText("");
      return;
    }
    let cancelled = false;
    setLoadingDiff(true);
    api
      .gitDiffFile(gitInfo.repoRoot, matchedGitFile.path, false)
      .then((diff) => {
        if (cancelled) return;
        if (!diff.trim()) {
          setShowDiff(false);
          setDiffText(null);
          setActiveHunkIdx(0);
        } else {
          setDiffText(diff);
        }
      })
      .catch((e) => {
        if (!cancelled) onNotify(String(e));
      })
      .finally(() => {
        if (!cancelled) setLoadingDiff(false);
      });
    return () => {
      cancelled = true;
    };
  }, [diffRefreshTick, showDiff, matchedGitFile, gitInfo?.repoRoot, onNotify]);

  const inlineDiff = useMemo(() => {
    if (!showDiff || !isTextPreview || !matchedGitFile) {
      return {
        rows: [],
        hunkStartIndices: [] as number[],
        additions: 0,
        deletions: 0,
      };
    }
    if (matchedGitFile.status === "??") {
      return buildInlineDiffRows(sourceLines, highlightedLines, "", true);
    }
    if (!diffText) {
      return {
        rows: [],
        hunkStartIndices: [] as number[],
        additions: 0,
        deletions: 0,
      };
    }
    return buildInlineDiffRows(sourceLines, highlightedLines, diffText, false);
  }, [showDiff, isTextPreview, matchedGitFile, sourceLines, highlightedLines, diffText]);

  const isDiffActive = showDiff && inlineDiff.rows.length > 0;

  const openFind = useCallback(() => {
    setFindOpen(true);
    requestAnimationFrame(() => {
      findInputRef.current?.focus();
      findInputRef.current?.select();
    });
  }, []);

  useEffect(() => {
    if (!isTextPreview) {
      setFindOpen(false);
      return;
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "f") {
        e.preventDefault();
        openFind();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [isTextPreview, openFind]);

  const hiddenLines = useMemo(
    () => (isDiffActive ? new Set<number>() : computeHiddenLineSet(foldedLines, foldRanges)),
    [isDiffActive, foldedLines, foldRanges]
  );

  const visibleLineIndices = useMemo(() => {
    if (isDiffActive) return [];
    if (hiddenLines.size === 0) {
      return sourceLines.map((_, i) => i);
    }
    const out: number[] = [];
    for (let i = 0; i < sourceLines.length; i++) {
      if (!hiddenLines.has(i)) out.push(i);
    }
    return out;
  }, [isDiffActive, sourceLines, hiddenLines]);

  const rowHeight = Math.max(18, Math.round(previewFontSize * 1.6));
  const virtualCount = isDiffActive
    ? inlineDiff.rows.length
    : visibleLineIndices.length;

  const rowVirtualizer = useVirtualizer({
    count: virtualCount,
    getScrollElement: () => scrollContainerRef.current,
    estimateSize: () => rowHeight,
    overscan: 25,
  });

  useEffect(() => {
    rowVirtualizer.measure();
  }, [rowHeight, rowVirtualizer]);

  const scrollToSourceLine = useCallback(
    (lineIndex0: number) => {
      if (isDiffActive) {
        if (lineIndex0 >= 0 && lineIndex0 < inlineDiff.rows.length) {
          rowVirtualizer.scrollToIndex(lineIndex0, { align: "center" });
        }
        return;
      }
      const toUnfold = findAncestorFoldStarts(
        lineIndex0,
        foldedLines,
        foldRanges
      );
      if (toUnfold.length > 0) {
        pendingScrollLineRef.current = lineIndex0;
        setFoldedLines((prev) => {
          const next = new Set(prev);
          for (const start of toUnfold) next.delete(start);
          return next;
        });
        return;
      }
      const pos = visibleLineIndices.indexOf(lineIndex0);
      if (pos >= 0) {
        rowVirtualizer.scrollToIndex(pos, { align: "center" });
      }
    },
    [isDiffActive, inlineDiff.rows.length, foldedLines, foldRanges, visibleLineIndices, rowVirtualizer]
  );

  // Scroll to first changed hunk after entering inline diff mode
  useEffect(() => {
    if (!pendingScrollFirstHunkRef.current || !isDiffActive) return;
    if (inlineDiff.hunkStartIndices.length === 0) return;
    pendingScrollFirstHunkRef.current = false;
    const firstRow = inlineDiff.hunkStartIndices[0];
    setActiveHunkIdx(0);
    requestAnimationFrame(() => {
      rowVirtualizer.scrollToIndex(firstRow, { align: "center" });
    });
  }, [isDiffActive, inlineDiff.hunkStartIndices, rowVirtualizer]);

  const jumpToHunk = useCallback(
    (nextIdx: number) => {
      const hunks = inlineDiff.hunkStartIndices;
      if (hunks.length === 0) return;
      const wrapped = ((nextIdx % hunks.length) + hunks.length) % hunks.length;
      setActiveHunkIdx(wrapped);
      rowVirtualizer.scrollToIndex(hunks[wrapped], { align: "center" });
    },
    [inlineDiff.hunkStartIndices, rowVirtualizer]
  );

  // Finish deferred scroll after unfolding ancestors
  useEffect(() => {
    const target = pendingScrollLineRef.current;
    if (target === null) return;
    const pos = visibleLineIndices.indexOf(target);
    if (pos >= 0) {
      pendingScrollLineRef.current = null;
      requestAnimationFrame(() => {
        rowVirtualizer.scrollToIndex(pos, { align: "center" });
      });
    }
  }, [visibleLineIndices, rowVirtualizer]);

  useEffect(() => {
    if (!lineStart || !preview || preview.isBinary || isDiffActive) return;
    if (preview.path !== filePath) return;
    const targetIdx = Math.max(0, lineStart - 1);
    const raf = requestAnimationFrame(() => {
      scrollToSourceLine(targetIdx);
    });
    return () => cancelAnimationFrame(raf);
  }, [lineStart, preview, filePath, isDiffActive, scrollToSourceLine]);

  const searchableLines = useMemo(
    () => (isDiffActive ? inlineDiff.rows.map((r) => r.text) : sourceLines),
    [isDiffActive, inlineDiff.rows, sourceLines]
  );

  const { matches, matchesByLine, regexError } = useMemo(() => {
    if (!findOpen || !findQuery.trim()) {
      return {
        matches: [],
        matchesByLine: new Map(),
        regexError: false,
      };
    }
    return findMatchesInLines(searchableLines, findQuery, {
      caseSensitive,
      useRegex,
    });
  }, [findOpen, findQuery, caseSensitive, useRegex, searchableLines]);

  const handleFoldAll = useCallback(() => {
    if (foldRanges.size === 0) return;
    setFoldedLines(new Set(foldRanges.keys()));
  }, [foldRanges]);

  const handleUnfoldAll = useCallback(() => {
    setFoldedLines(new Set());
  }, []);

  const jumpToMatch = useCallback(
    (nextIdx: number) => {
      if (matches.length === 0) return;
      const wrapped = ((nextIdx % matches.length) + matches.length) % matches.length;
      setActiveMatchIdx(wrapped);
      scrollToSourceLine(matches[wrapped].lineIndex);
    },
    [matches, scrollToSourceLine]
  );

  // Auto-jump to the first match whenever query/options/file changes while find bar is open
  const matchesRef = useRef(matches);
  matchesRef.current = matches;
  useEffect(() => {
    if (!findOpen || !findQuery.trim()) return;
    setActiveMatchIdx(0);
    if (matchesRef.current.length > 0) {
      scrollToSourceLine(matchesRef.current[0].lineIndex);
    }
    // Intentionally omit scrollToSourceLine/matches so folding toggles don't jump cursor
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [findOpen, findQuery, caseSensitive, useRegex, filePath]);

  const toggleFoldLine = useCallback((idx: number) => {
    setFoldedLines((prev) => {
      const next = new Set(prev);
      if (next.has(idx)) next.delete(idx);
      else next.add(idx);
      return next;
    });
  }, []);

  const handleToggleDiff = useCallback(async () => {
    if (!hasFileChanges || !matchedGitFile || !gitInfo?.repoRoot) return;
    if (showDiff) {
      setShowDiff(false);
      return;
    }
    if (matchedGitFile.status === "??") {
      pendingScrollFirstHunkRef.current = true;
      setDiffText("");
      setActiveHunkIdx(0);
      setShowDiff(true);
      return;
    }
    setLoadingDiff(true);
    try {
      const diff = await api.gitDiffFile(
        gitInfo.repoRoot,
        matchedGitFile.path,
        false
      );
      if (!diff.trim()) {
        // No actual diff to display — stay in preview mode without jumping
        setShowDiff(false);
        setDiffText(null);
        return;
      }
      pendingScrollFirstHunkRef.current = true;
      setDiffText(diff);
      setActiveHunkIdx(0);
      setShowDiff(true);
    } catch (e) {
      onNotify(String(e));
    } finally {
      setLoadingDiff(false);
    }
  }, [hasFileChanges, matchedGitFile, gitInfo?.repoRoot, showDiff, onNotify]);

  const handleCopyPath = async () => {
    if (!filePath) return;
    try {
      await navigator.clipboard.writeText(filePath);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch (e) {
      onNotify(String(e));
    }
  };

  const handleSelectChangedFile = useCallback(
    (f: GitChangedFile) => {
      const base = gitInfo?.repoRoot ?? activeRoot;
      const abs =
        base && !isAbsolutePath(f.path) ? joinPath(base, f.path) : f.path;
      onSelectFileInTab({ path: abs });
    },
    [gitInfo?.repoRoot, activeRoot, onSelectFileInTab]
  );

  const handleRefresh = useCallback(() => {
    if (activeFilePathRef.current) {
      filePreviewCache.delete(activeFilePathRef.current);
    }
    setBreadcrumbRefreshTick((n) => n + 1);
    if (showDiff) {
      setDiffRefreshTick((n) => n + 1);
    }
    onRefreshGit();
  }, [onRefreshGit, showDiff]);

  const virtualItems = rowVirtualizer.getVirtualItems();
  const totalSize = rowVirtualizer.getTotalSize();
  const paddingTop = virtualItems.length > 0 ? virtualItems[0].start : 0;
  const paddingBottom =
    virtualItems.length > 0
      ? totalSize - virtualItems[virtualItems.length - 1].end
      : 0;

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      {/* File preview toolbar */}
      <div className="flex h-10 shrink-0 items-center justify-between gap-2 border-b border-zinc-800/70 px-3">
        <FileBreadcrumbNav
          filePath={filePath}
          workspaceRoot={activeRoot}
          refreshTick={breadcrumbRefreshTick}
          onSelectFile={onSelectFileInTab}
        />

        <div className="flex shrink-0 items-center gap-1.5">
          {loading && preview && (
            <Loader2 className="h-3.5 w-3.5 animate-spin text-zinc-500" />
          )}
          {isTextPreview && (
            <>
              <Tooltip content={t("filePreview.findTooltip")} shortcut="⌘F">
                <button
                  type="button"
                  onClick={() => (findOpen ? setFindOpen(false) : openFind())}
                  className={`inline-flex h-7 w-7 items-center justify-center rounded-md transition ${
                    findOpen
                      ? "bg-zinc-800 text-zinc-100"
                      : "text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100"
                  }`}
                >
                  <Search className="h-3.5 w-3.5" />
                </button>
              </Tooltip>
              {!isDiffActive && foldRanges.size > 0 && (
                <>
                  <Tooltip content={t("filePreview.foldAll")}>
                    <button
                      type="button"
                      disabled={foldedLines.size >= foldRanges.size}
                      onClick={handleFoldAll}
                      className="inline-flex h-7 w-7 items-center justify-center rounded-md text-zinc-400 transition hover:bg-zinc-800 hover:text-zinc-100 disabled:opacity-40"
                    >
                      <ChevronsDownUp className="h-3.5 w-3.5" />
                    </button>
                  </Tooltip>
                  <Tooltip content={t("filePreview.unfoldAll")}>
                    <button
                      type="button"
                      disabled={foldedLines.size === 0}
                      onClick={handleUnfoldAll}
                      className="inline-flex h-7 w-7 items-center justify-center rounded-md text-zinc-400 transition hover:bg-zinc-800 hover:text-zinc-100 disabled:opacity-40"
                    >
                      <ChevronsUpDown className="h-3.5 w-3.5" />
                    </button>
                  </Tooltip>
                </>
              )}
            </>
          )}
          {isDiffActive && inlineDiff.hunkStartIndices.length > 1 && (
            <div className="flex shrink-0 items-center gap-0.5 rounded-md border border-zinc-800/90 bg-zinc-900/70 px-1 py-0.5">
              <Tooltip content={t("filePreview.prevChange")}>
                <button
                  type="button"
                  onClick={() => jumpToHunk(activeHunkIdx - 1)}
                  className="inline-flex h-5 w-5 items-center justify-center rounded text-zinc-400 transition hover:bg-zinc-800 hover:text-zinc-100"
                >
                  <ChevronUp className="h-3 w-3" />
                </button>
              </Tooltip>
              <span className="px-0.5 font-mono text-micro tabular-nums text-zinc-400">
                {activeHunkIdx + 1}/{inlineDiff.hunkStartIndices.length}
              </span>
              <Tooltip content={t("filePreview.nextChange")}>
                <button
                  type="button"
                  onClick={() => jumpToHunk(activeHunkIdx + 1)}
                  className="inline-flex h-5 w-5 items-center justify-center rounded text-zinc-400 transition hover:bg-zinc-800 hover:text-zinc-100"
                >
                  <ChevronDown className="h-3 w-3" />
                </button>
              </Tooltip>
            </div>
          )}
          <Tooltip
            content={
              !hasFileChanges
                ? t("filePreview.noChangesTooltip")
                : showDiff
                ? t("filePreview.hideChanges")
                : t("filePreview.showChanges")
            }
          >
            <button
              type="button"
              disabled={!hasFileChanges || loadingDiff}
              onClick={() => void handleToggleDiff()}
              className={`inline-flex h-7 items-center gap-1 rounded-md border px-2 text-caption transition disabled:cursor-not-allowed disabled:opacity-45 ${
                showDiff
                  ? "border-indigo-500/50 bg-indigo-500/15 text-indigo-200 hover:bg-indigo-500/25"
                  : "border-zinc-800/90 bg-zinc-900/80 text-zinc-200 hover:bg-zinc-800"
              }`}
            >
              {loadingDiff ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin text-zinc-400" />
              ) : (
                <FileDiff
                  className={`h-3.5 w-3.5 ${
                    showDiff ? "text-indigo-300" : "text-zinc-400"
                  }`}
                />
              )}
              <span>
                {showDiff
                  ? t("filePreview.hideChanges")
                  : t("filePreview.showChanges")}
              </span>
              {hasFileChanges &&
                matchedGitFile &&
                (matchedGitFile.additions > 0 || matchedGitFile.deletions > 0) && (
                  <span className="ml-0.5 flex items-center gap-1 font-mono text-micro tabular-nums">
                    {matchedGitFile.additions > 0 && (
                      <span className="text-emerald-400">
                        +{matchedGitFile.additions}
                      </span>
                    )}
                    {matchedGitFile.deletions > 0 && (
                      <span className="text-rose-400">
                        -{matchedGitFile.deletions}
                      </span>
                    )}
                  </span>
                )}
            </button>
          </Tooltip>
          {filePath && (
            <>
              <Tooltip content={t("conv.copyBlock")}>
                <button
                  type="button"
                  onClick={() => void handleCopyPath()}
                  className="inline-flex h-7 w-7 items-center justify-center rounded-md text-zinc-400 transition hover:bg-zinc-800 hover:text-zinc-100"
                >
                  {copied ? (
                    <Check className="h-3.5 w-3.5 text-emerald-400" />
                  ) : (
                    <Copy className="h-3.5 w-3.5" />
                  )}
                </button>
              </Tooltip>
              <Tooltip content={t("filePreview.openInEditor")}>
                <button
                  type="button"
                  onClick={() => void api.openInEditor(filePath, "vscode")}
                  className="inline-flex h-7 w-7 items-center justify-center rounded-md text-zinc-400 transition hover:bg-zinc-800 hover:text-indigo-300"
                >
                  <Code2 className="h-3.5 w-3.5" />
                </button>
              </Tooltip>
            </>
          )}
          <Tooltip content={t("changes.toggleTree")}>
            <button
              type="button"
              onClick={() => setShowTree((v) => !v)}
              className={`inline-flex h-7 w-7 items-center justify-center rounded-md transition ${
                showTree
                  ? "bg-zinc-800 text-zinc-100"
                  : "text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100"
              }`}
            >
              <PanelRight className="h-3.5 w-3.5" />
            </button>
          </Tooltip>
        </div>
      </div>

      {/* Main code body + optional right collapsible file sidebar */}
      <div className="flex min-h-0 flex-1 overflow-hidden">
        <div className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
          {findOpen && isTextPreview && (
            <div className="flex shrink-0 items-center gap-1.5 border-b border-zinc-800/70 bg-zinc-900/60 px-3 py-1.5">
              <Search className="h-3.5 w-3.5 shrink-0 text-zinc-500" />
              <input
                ref={findInputRef}
                type="text"
                value={findQuery}
                onChange={(e) => {
                  setFindQuery(e.target.value);
                  setActiveMatchIdx(0);
                }}
                onKeyDown={(e) => {
                  if (e.key === "Escape") {
                    setFindOpen(false);
                  } else if (e.key === "Enter" && matches.length > 0) {
                    e.preventDefault();
                    jumpToMatch(activeMatchIdx + (e.shiftKey ? -1 : 1));
                  }
                }}
                placeholder={t("filePreview.findPlaceholder")}
                className={`h-6 min-w-0 flex-1 rounded border bg-zinc-950 px-2 text-caption text-zinc-100 outline-none ${
                  regexError
                    ? "border-rose-500/70 focus:border-rose-500"
                    : "border-zinc-800 focus:border-indigo-500/60"
                }`}
              />
              <Tooltip content={t("filePreview.caseSensitive")}>
                <button
                  type="button"
                  onClick={() => setCaseSensitive((v) => !v)}
                  className={`inline-flex h-6 w-6 shrink-0 items-center justify-center rounded font-mono text-micro font-semibold transition ${
                    caseSensitive
                      ? "bg-indigo-500/25 text-indigo-300 ring-1 ring-indigo-500/40"
                      : "text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100"
                  }`}
                >
                  Aa
                </button>
              </Tooltip>
              <Tooltip content={t("filePreview.useRegex")}>
                <button
                  type="button"
                  onClick={() => setUseRegex((v) => !v)}
                  className={`inline-flex h-6 w-6 shrink-0 items-center justify-center rounded font-mono text-micro font-semibold transition ${
                    useRegex
                      ? "bg-indigo-500/25 text-indigo-300 ring-1 ring-indigo-500/40"
                      : "text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100"
                  }`}
                >
                  .*
                </button>
              </Tooltip>
              {findQuery && (
                <span
                  className={`shrink-0 font-mono text-micro ${
                    regexError ? "text-rose-400" : "text-zinc-500"
                  }`}
                >
                  {regexError
                    ? t("filePreview.regexInvalid")
                    : matches.length > 0
                    ? `${activeMatchIdx + 1}/${matches.length}`
                    : t("conv.findNoMatch")}
                </span>
              )}
              <Tooltip content={t("conv.findPrev")}>
                <button
                  type="button"
                  disabled={matches.length === 0}
                  onClick={() => jumpToMatch(activeMatchIdx - 1)}
                  className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded text-zinc-400 transition hover:bg-zinc-800 hover:text-zinc-100 disabled:opacity-35"
                >
                  <ChevronUp className="h-3.5 w-3.5" />
                </button>
              </Tooltip>
              <Tooltip content={t("conv.findNext")}>
                <button
                  type="button"
                  disabled={matches.length === 0}
                  onClick={() => jumpToMatch(activeMatchIdx + 1)}
                  className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded text-zinc-400 transition hover:bg-zinc-800 hover:text-zinc-100 disabled:opacity-35"
                >
                  <ChevronDown className="h-3.5 w-3.5" />
                </button>
              </Tooltip>
              <button
                type="button"
                onClick={() => setFindOpen(false)}
                className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded text-zinc-500 hover:bg-zinc-800 hover:text-zinc-200"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          )}

          <div
            ref={scrollContainerRef}
            style={{ fontSize: "var(--hub-preview-font-size)" }}
            className="preview-pane flex-1 overflow-auto font-mono"
          >
            {!filePath ? (
              <div className="flex h-full flex-col items-center justify-center gap-2 px-6 text-center">
                <FolderOpen className="h-8 w-8 text-zinc-700" />
                <p className="text-xs font-medium text-zinc-300">
                  {t("filePreview.emptyTitle")}
                </p>
                <p className="max-w-xs text-caption text-zinc-500">
                  {t("filePreview.emptyHint")}
                </p>
              </div>
            ) : !preview && loading ? (
              <div className="flex h-36 items-center justify-center gap-2 text-xs text-zinc-500">
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                <span>
                  {locale === "en" ? "Loading file…" : "正在加载文件…"}
                </span>
              </div>
            ) : error && !preview ? (
              <div className="p-4 text-xs text-rose-400">{error}</div>
            ) : preview?.imageDataUrl ? (
              <div className="flex h-full flex-col overflow-hidden">
                <div className="flex shrink-0 items-center justify-between border-b border-zinc-800/70 bg-zinc-900/40 px-3 py-1.5 font-sans text-caption text-zinc-400">
                  <span className="truncate font-mono">
                    {preview.fileName}
                    {preview.totalBytes > 0
                      ? ` · ${formatFileSize(preview.totalBytes)}`
                      : ""}
                  </span>
                  <button
                    type="button"
                    onClick={() => setImageZoomActual((v) => !v)}
                    className="rounded-md border border-zinc-700/80 bg-zinc-800/70 px-2 py-0.5 text-micro font-medium text-zinc-200 transition hover:bg-zinc-700"
                  >
                    {imageZoomActual
                      ? t("filePreview.imageFit")
                      : t("filePreview.imageActual")}
                  </button>
                </div>
                <div
                  className={`flex flex-1 overflow-auto p-4 ${
                    imageZoomActual
                      ? "items-start justify-start"
                      : "items-center justify-center"
                  }`}
                >
                  <img
                    src={preview.imageDataUrl}
                    alt={preview.fileName}
                    className={
                      imageZoomActual
                        ? "max-w-none rounded-lg border border-zinc-800/80 shadow-lg"
                        : "max-h-full max-w-full rounded-lg border border-zinc-800/80 object-contain shadow-lg"
                    }
                  />
                </div>
              </div>
            ) : preview?.isBinary ? (
              <div className="p-4 text-xs text-zinc-500">
                {preview.truncated
                  ? t("filePreview.imageTooLarge")
                  : locale === "en"
                  ? "Binary file preview is not supported."
                  : "暂不支持预览二进制文件。"}
              </div>
            ) : preview ? (
              <div
                className="min-w-max py-2"
                style={{ paddingTop, paddingBottom }}
              >
                {isDiffActive
                  ? virtualItems.map((vItem) => {
                      const rowIdx = vItem.index;
                      const row = inlineDiff.rows[rowIdx];
                      if (!row) return null;
                      const lineMatches = matchesByLine.get(rowIdx);
                      const html = row.highlightedHtml;
                      const rowBg =
                        row.kind === "added"
                          ? "preview-diff-added"
                          : row.kind === "removed"
                          ? "preview-diff-removed"
                          : "hover:bg-zinc-800/30";
                      const sign =
                        row.kind === "added"
                          ? "+"
                          : row.kind === "removed"
                          ? "-"
                          : " ";
                      const signClass =
                        row.kind === "added"
                          ? "preview-diff-sign-add"
                          : row.kind === "removed"
                          ? "preview-diff-sign-del"
                          : "text-zinc-600";

                      return (
                        <div
                          key={`diff-${rowIdx}`}
                          style={{ height: rowHeight, lineHeight: `${rowHeight}px` }}
                          className={`flex items-center pr-4 ${rowBg}`}
                        >
                          <div className="flex w-20 shrink-0 select-none items-center justify-end gap-1.5 pr-1.5 text-micro tabular-nums text-zinc-500">
                            <span className="w-8 text-right opacity-75">
                              {row.oldLineNumber ?? ""}
                            </span>
                            <span className="w-8 text-right opacity-75">
                              {row.newLineNumber ?? ""}
                            </span>
                          </div>
                          <span
                            className={`w-4 shrink-0 select-none text-center font-semibold ${signClass}`}
                          >
                            {sign}
                          </span>
                          <div className="min-w-0 flex-1 whitespace-pre">
                            {lineMatches && lineMatches.length > 0 ? (
                              html ? (
                                <span
                                  dangerouslySetInnerHTML={{
                                    __html: highlightHtmlWithMatches(
                                      html,
                                      lineMatches,
                                      activeMatchIdx
                                    ),
                                  }}
                                />
                              ) : (
                                splitPlainLineWithMatches(
                                  row.text,
                                  lineMatches,
                                  activeMatchIdx
                                ).map((seg, si) =>
                                  seg.isMatch ? (
                                    <mark
                                      key={si}
                                      className={
                                        seg.isActive
                                          ? "preview-find-match-active"
                                          : "preview-find-match"
                                      }
                                    >
                                      {seg.text}
                                    </mark>
                                  ) : (
                                    <span key={si}>{seg.text}</span>
                                  )
                                )
                              )
                            ) : html ? (
                              <span dangerouslySetInnerHTML={{ __html: html }} />
                            ) : (
                              row.text || " "
                            )}
                          </div>
                        </div>
                      );
                    })
                  : virtualItems.map((vItem) => {
                      const idx = visibleLineIndices[vItem.index];
                      const rawLine = sourceLines[idx] ?? "";
                      const lineNum = idx + 1;
                      const range = foldRanges.get(idx);
                      const isFolded = foldedLines.has(idx);
                      const isTargeted =
                        preview.path === filePath &&
                        lineStart !== undefined &&
                        lineNum >= lineStart &&
                        lineNum <= (lineEnd ?? lineStart);
                      const lineMatches = matchesByLine.get(idx);
                      const html = highlightedLines ? highlightedLines[idx] : null;

                      return (
                        <div
                          key={idx}
                          style={{ height: rowHeight, lineHeight: `${rowHeight}px` }}
                          className={`flex items-center pr-4 hover:bg-zinc-800/30 ${
                            isTargeted ? "bg-indigo-500/15" : ""
                          }`}
                        >
                          <div
                            className={`flex shrink-0 select-none items-center justify-end gap-1 pr-2.5 text-micro tabular-nums text-zinc-500 ${
                              sourceLines.length >= 10000 ? "w-16" : "w-14"
                            }`}
                          >
                            <span className="w-3 text-center">
                              {range ? (
                                <button
                                  type="button"
                                  onClick={() => toggleFoldLine(idx)}
                                  className="text-zinc-500 hover:text-zinc-200"
                                >
                                  {isFolded ? (
                                    <ChevronRight className="h-3 w-3" />
                                  ) : (
                                    <ChevronDown className="h-3 w-3" />
                                  )}
                                </button>
                              ) : null}
                            </span>
                            <span>{lineNum}</span>
                          </div>

                          <div className="min-w-0 flex-1 whitespace-pre">
                            {lineMatches && lineMatches.length > 0 ? (
                              html ? (
                                <span
                                  dangerouslySetInnerHTML={{
                                    __html: highlightHtmlWithMatches(
                                      html,
                                      lineMatches,
                                      activeMatchIdx
                                    ),
                                  }}
                                />
                              ) : (
                                splitPlainLineWithMatches(
                                  rawLine,
                                  lineMatches,
                                  activeMatchIdx
                                ).map((seg, si) =>
                                  seg.isMatch ? (
                                    <mark
                                      key={si}
                                      className={
                                        seg.isActive
                                          ? "preview-find-match-active"
                                          : "preview-find-match"
                                      }
                                    >
                                      {seg.text}
                                    </mark>
                                  ) : (
                                    <span key={si}>{seg.text}</span>
                                  )
                                )
                              )
                            ) : html ? (
                              <span dangerouslySetInnerHTML={{ __html: html }} />
                            ) : (
                              rawLine || " "
                            )}
                            {isFolded && range && (
                              <button
                                type="button"
                                onClick={() => toggleFoldLine(idx)}
                                className="ml-2 rounded border border-zinc-700/80 bg-zinc-800/80 px-1.5 text-micro text-zinc-300"
                              >
                                ⋯ {range.endLine - range.startLine}
                              </button>
                            )}
                          </div>
                        </div>
                      );
                    })}
              </div>
            ) : null}

            {preview?.truncated && !preview.isBinary && (
              <div className="border-t border-zinc-800 px-4 py-2 text-caption text-zinc-500">
                {locale === "en"
                  ? `Large file (${(preview.totalBytes / 1024).toFixed(1)} KB) — showing first 200 KB.`
                  : `文件较大（${(preview.totalBytes / 1024).toFixed(1)} KB），仅预览前 200 KB。`}
              </div>
            )}
          </div>
        </div>

        {showTree && (
          <div className="hidden sm:flex">
            <ChangesFileSidebar
              rootPath={activeRoot}
              gitFiles={gitInfo?.files ?? []}
              selectedPath={filePath ?? null}
              defaultChangedOpen={false}
              defaultAllFilesOpen={true}
              onChangeRoot={setActiveRoot}
              onSelectChangedFile={handleSelectChangedFile}
              onSelectWorkspaceFile={onSelectFileInTab}
              onRefreshGit={handleRefresh}
            />
          </div>
        )}
      </div>
    </div>
  );
}
