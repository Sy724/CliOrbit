import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import hljs from "highlight.js/lib/common";
import {
  Check,
  ChevronDown,
  ChevronRight,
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
import { isAbsolutePath, joinPath } from "../utils/path";
import {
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
  onOpenChangesTab: () => void;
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
  onOpenChangesTab,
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
  const [foldedLines, setFoldedLines] = useState<Set<number>>(() => new Set());
  const [findOpen, setFindOpen] = useState(false);
  const [findQuery, setFindQuery] = useState("");
  const [activeMatchIdx, setActiveMatchIdx] = useState(0);
  const [breadcrumbRefreshTick, setBreadcrumbRefreshTick] = useState(0);

  const findInputRef = useRef<HTMLInputElement>(null);
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const pendingScrollLineRef = useRef<number | null>(null);
  const activeFilePathRef = useRef<string | undefined>(filePath);
  activeFilePathRef.current = filePath;

  useEffect(() => {
    setActiveRoot(gitInfo?.repoRoot ?? workspacePath);
  }, [gitInfo?.repoRoot, workspacePath]);

  useEffect(() => {
    let cancelled = false;
    let rafId: number | null = null;

    setError(null);
    setFoldedLines(new Set());
    setActiveMatchIdx(0);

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
          res.isBinary === cached.preview.isBinary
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

  useEffect(() => {
    if (!filePath) {
      setFindOpen(false);
      return;
    }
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
  }, [filePath]);

  const hiddenLines = useMemo(
    () => computeHiddenLineSet(foldedLines, foldRanges),
    [foldedLines, foldRanges]
  );

  const visibleLineIndices = useMemo(() => {
    if (hiddenLines.size === 0) {
      return sourceLines.map((_, i) => i);
    }
    const out: number[] = [];
    for (let i = 0; i < sourceLines.length; i++) {
      if (!hiddenLines.has(i)) out.push(i);
    }
    return out;
  }, [sourceLines, hiddenLines]);

  const rowHeight = Math.max(18, Math.round(previewFontSize * 1.6));

  const rowVirtualizer = useVirtualizer({
    count: visibleLineIndices.length,
    getScrollElement: () => scrollContainerRef.current,
    estimateSize: () => rowHeight,
    overscan: 25,
  });

  useEffect(() => {
    rowVirtualizer.measure();
  }, [rowHeight, rowVirtualizer]);

  const scrollToSourceLine = useCallback(
    (lineIndex0: number) => {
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
    [foldedLines, foldRanges, visibleLineIndices, rowVirtualizer]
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
    if (!lineStart || !preview || preview.isBinary) return;
    if (preview.path !== filePath) return;
    const targetIdx = Math.max(0, lineStart - 1);
    const raf = requestAnimationFrame(() => {
      scrollToSourceLine(targetIdx);
    });
    return () => cancelAnimationFrame(raf);
  }, [lineStart, preview, filePath, scrollToSourceLine]);

  const { matches, matchesByLine } = useMemo(() => {
    if (!findOpen || !findQuery.trim()) {
      return {
        matches: [],
        matchesByLine: new Map(),
      };
    }
    return findMatchesInLines(sourceLines, findQuery, {
      caseSensitive: false,
      useRegex: false,
    });
  }, [findOpen, findQuery, sourceLines]);

  const toggleFoldLine = useCallback((idx: number) => {
    setFoldedLines((prev) => {
      const next = new Set(prev);
      if (next.has(idx)) next.delete(idx);
      else next.add(idx);
      return next;
    });
  }, []);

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
    onRefreshGit();
  }, [onRefreshGit]);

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
          <button
            type="button"
            onClick={onOpenChangesTab}
            className="inline-flex h-7 items-center gap-1 rounded-md border border-zinc-800/90 bg-zinc-900/80 px-2 text-caption text-zinc-200 transition hover:bg-zinc-800"
          >
            <FileDiff className="h-3.5 w-3.5 text-zinc-400" />
            <span>{t("filePreview.showChanges")}</span>
          </button>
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
          {findOpen && filePath && (
            <div className="flex shrink-0 items-center gap-2 border-b border-zinc-800/70 bg-zinc-900/60 px-3 py-1.5">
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
                    const nextIdx =
                      (activeMatchIdx + (e.shiftKey ? -1 : 1) + matches.length) %
                      matches.length;
                    setActiveMatchIdx(nextIdx);
                    scrollToSourceLine(matches[nextIdx].lineIndex);
                  }
                }}
                placeholder={t("conv.findPlaceholder")}
                className="h-6 min-w-0 flex-1 rounded border border-zinc-800 bg-zinc-950 px-2 text-caption text-zinc-100 outline-none focus:border-indigo-500/60"
              />
              {findQuery && (
                <span className="font-mono text-micro text-zinc-500">
                  {matches.length > 0
                    ? `${activeMatchIdx + 1}/${matches.length}`
                    : "0"}
                </span>
              )}
              <button
                type="button"
                onClick={() => setFindOpen(false)}
                className="rounded p-0.5 text-zinc-500 hover:bg-zinc-800 hover:text-zinc-200"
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
            ) : preview?.isBinary ? (
              <div className="p-4 text-xs text-zinc-500">
                {locale === "en"
                  ? "Binary file preview is not supported."
                  : "暂不支持预览二进制文件。"}
              </div>
            ) : preview ? (
              <div
                className="min-w-max py-2"
                style={{ paddingTop, paddingBottom }}
              >
                {virtualItems.map((vItem) => {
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
                                      ? "bg-amber-400/50 text-zinc-950"
                                      : "bg-amber-400/25 text-inherit"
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
