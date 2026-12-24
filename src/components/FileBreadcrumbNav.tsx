import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  ArrowLeft,
  ChevronRight,
  FileCode2,
  Folder,
  Loader2,
  Search,
  X,
} from "lucide-react";
import { api } from "../api";
import { useI18n } from "../i18n";
import {
  isAbsolutePath,
  isSubPath,
  isWindowsStylePath,
  joinPath,
  normalizeWorkspacePath,
  pathBasename,
  pathDirname,
  pathsEqual,
  relativePath,
} from "../utils/path";
import { fileIconColor } from "./FileTree";
import type { FilePreviewTarget } from "./MarkdownRenderer";
import type { DirEntryItem } from "../types";

interface BreadcrumbSegment {
  label: string;
  path: string;
  targetDir: string;
  isFile: boolean;
  highlightPath?: string;
}

interface FileBreadcrumbNavProps {
  filePath?: string;
  workspaceRoot: string | null;
  refreshTick?: number;
  onSelectFile: (target: FilePreviewTarget) => void;
}

const dirCache = new Map<string, DirEntryItem[]>();

function basename(p: string): string {
  return pathBasename(p);
}

function parentDir(p: string): string {
  return pathDirname(p);
}

export function FileBreadcrumbNav({
  filePath,
  workspaceRoot,
  refreshTick = 0,
  onSelectFile,
}: FileBreadcrumbNavProps) {
  const { t } = useI18n();
  const containerRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const lastRefreshTickRef = useRef(refreshTick);

  const [openIndex, setOpenIndex] = useState<number | null>(null);
  const [openedInitialDir, setOpenedInitialDir] = useState<string>("");
  const [browseDir, setBrowseDir] = useState<string>("");
  const [anchorRect, setAnchorRect] = useState<{
    top: number;
    left: number;
  } | null>(null);
  const [entries, setEntries] = useState<DirEntryItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState("");
  const [activeIdx, setActiveIdx] = useState(0);

  useEffect(() => {
    if (refreshTick !== lastRefreshTickRef.current) {
      lastRefreshTickRef.current = refreshTick;
      dirCache.clear();
    }
  }, [refreshTick]);

  const { segments, truncated } = useMemo(() => {
    const segs: BreadcrumbSegment[] = [];
    const cleanRoot = workspaceRoot ? normalizeWorkspacePath(workspaceRoot) : null;

    if (!filePath) {
      if (cleanRoot) {
        segs.push({
          label: basename(cleanRoot),
          path: cleanRoot,
          targetDir: cleanRoot,
          isFile: false,
        });
      }
      return { segments: segs, truncated: false };
    }

    if (cleanRoot && isSubPath(filePath, cleanRoot)) {
      const rel = relativePath(filePath, cleanRoot);
      const relParts = rel.split(/[\\/]+/).filter(Boolean);
      segs.push({
        label: basename(cleanRoot),
        path: cleanRoot,
        targetDir: cleanRoot,
        isFile: false,
        highlightPath: relParts.length > 0 ? joinPath(cleanRoot, relParts[0]) : undefined,
      });

      let cur = cleanRoot;
      for (let i = 0; i < relParts.length; i++) {
        const part = relParts[i];
        const nextPath = joinPath(cur, part);
        const isLast = i === relParts.length - 1;
        segs.push({
          label: part,
          path: nextPath,
          targetDir: isLast ? cur : nextPath,
          isFile: isLast,
          highlightPath: isLast ? filePath : joinPath(nextPath, relParts[i + 1]),
        });
        cur = nextPath;
      }
      return { segments: segs, truncated: false };
    }

    // Outside workspaceRoot or no workspaceRoot: show last 4 segments
    const isWin = isWindowsStylePath(filePath);
    const sep = isWin ? "\\" : "/";
    const allParts = filePath.split(/[\\/]+/).filter(Boolean);
    const maxSegs = 4;
    const isTruncated = allParts.length > maxSegs;
    const startIdx = isTruncated ? allParts.length - maxSegs : 0;
    const prefix = isAbsolutePath(filePath) && !isWin ? "/" : "";

    for (let i = startIdx; i < allParts.length; i++) {
      const segPath = prefix + allParts.slice(0, i + 1).join(sep);
      const isLast = i === allParts.length - 1;
      const nextChild = !isLast
        ? prefix + allParts.slice(0, i + 2).join(sep)
        : filePath;
      segs.push({
        label: allParts[i],
        path: segPath,
        targetDir: isLast ? parentDir(segPath) : segPath,
        isFile: isLast,
        highlightPath: nextChild,
      });
    }
    return { segments: segs, truncated: isTruncated };
  }, [filePath, workspaceRoot]);

  // Close dropdown when filePath changes
  useEffect(() => {
    setOpenIndex(null);
    setFilter("");
  }, [filePath]);

  // Fetch directory entries when dropdown is open or browseDir changes
  useEffect(() => {
    if (openIndex === null || !browseDir) return;
    let cancelled = false;
    setError(null);

    const cached = dirCache.get(browseDir);
    if (cached) {
      setEntries(cached);
      setLoading(false);
    } else {
      setLoading(true);
    }

    api
      .listDirectory(browseDir)
      .then((res) => {
        dirCache.set(browseDir, res);
        if (!cancelled) {
          setEntries(res);
          setLoading(false);
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setError(String(err));
          setLoading(false);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [openIndex, browseDir]);

  // Close on outside click or Escape
  useEffect(() => {
    if (openIndex === null) return;
    const onMouseDown = (e: MouseEvent) => {
      const target = e.target as HTMLElement | null;
      if (target?.closest('[data-breadcrumb-portal="true"]')) return;
      if (containerRef.current?.contains(target)) return;
      setOpenIndex(null);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setOpenIndex(null);
      }
    };
    document.addEventListener("mousedown", onMouseDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onMouseDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [openIndex]);

  const filteredEntries = useMemo(() => {
    const q = filter.trim().toLowerCase();
    if (!q) return entries;
    return entries.filter((item) => item.name.toLowerCase().includes(q));
  }, [entries, filter]);

  const activeSegment = openIndex !== null ? segments[openIndex] : null;
  const highlightTarget =
    browseDir === openedInitialDir ? activeSegment?.highlightPath : filePath;

  useEffect(() => {
    if (openIndex === null) return;
    const idx = filteredEntries.findIndex(
      (item) => item.path === highlightTarget || item.path === filePath
    );
    setActiveIdx(idx >= 0 ? idx : 0);
  }, [openIndex, browseDir, filter, filteredEntries, highlightTarget, filePath]);

  const handleToggleSegment = (
    idx: number,
    seg: BreadcrumbSegment,
    btn: HTMLButtonElement
  ) => {
    if (openIndex === idx) {
      setOpenIndex(null);
      return;
    }
    const rect = btn.getBoundingClientRect();
    const menuWidth = 272;
    const menuMaxHeight = 336;
    const left = Math.max(
      8,
      Math.min(rect.left, window.innerWidth - menuWidth - 8)
    );
    const top = Math.max(
      8,
      Math.min(rect.bottom + 4, window.innerHeight - menuMaxHeight - 8)
    );
    setAnchorRect({ top, left });
    setOpenedInitialDir(seg.targetDir);
    setBrowseDir(seg.targetDir);
    setFilter("");
    setOpenIndex(idx);
    requestAnimationFrame(() => inputRef.current?.focus());
  };

  const handleSelectEntry = (item: DirEntryItem) => {
    if (item.isDir) {
      setBrowseDir(item.path);
      setFilter("");
      setActiveIdx(0);
      requestAnimationFrame(() => inputRef.current?.focus());
      return;
    }
    setOpenIndex(null);
    onSelectFile({ path: item.path });
  };

  const isDrilledDown =
    openIndex !== null &&
    openedInitialDir !== "" &&
    !pathsEqual(browseDir, openedInitialDir) &&
    isSubPath(browseDir, openedInitialDir);

  const drilledLabel = isDrilledDown
    ? relativePath(browseDir, openedInitialDir)
    : "";

  const handleGoUp = () => {
    if (!isDrilledDown) return;
    const up = parentDir(browseDir);
    setBrowseDir(
      pathsEqual(up, openedInitialDir) || isSubPath(up, openedInitialDir)
        ? up
        : openedInitialDir
    );
    setFilter("");
    requestAnimationFrame(() => inputRef.current?.focus());
  };

  return (
    <div
      ref={containerRef}
      title={filePath ?? workspaceRoot ?? undefined}
      className="flex min-w-0 flex-1 items-center gap-0.5 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
    >
      {truncated && (
        <>
          <span className="shrink-0 px-1 font-mono text-caption text-zinc-500">
            …
          </span>
          <ChevronRight className="h-3 w-3 shrink-0 text-zinc-600" />
        </>
      )}

      {segments.map((seg, idx) => {
        const isOpen = openIndex === idx;
        return (
          <div key={`${seg.path}-${idx}`} className="flex shrink-0 items-center gap-0.5">
            {idx > 0 && (
              <ChevronRight className="h-3 w-3 shrink-0 text-zinc-600" />
            )}
            <button
              type="button"
              onClick={(e) => handleToggleSegment(idx, seg, e.currentTarget)}
              className={`inline-flex max-w-[200px] items-center gap-1 rounded-md px-1.5 py-0.5 font-mono text-caption transition ${
                isOpen
                  ? "bg-zinc-800 text-zinc-100"
                  : seg.isFile
                  ? "font-medium text-zinc-100 hover:bg-zinc-800/80"
                  : "text-zinc-400 hover:bg-zinc-800/70 hover:text-zinc-100"
              }`}
            >
              {seg.isFile && (
                <FileCode2
                  className={`h-3.5 w-3.5 shrink-0 ${fileIconColor(seg.label)}`}
                />
              )}
              <span className="truncate">{seg.label}</span>
            </button>
          </div>
        );
      })}

      {openIndex !== null &&
        anchorRect &&
        createPortal(
          <div
            data-breadcrumb-portal="true"
            style={{ top: anchorRect.top, left: anchorRect.left }}
            className="fixed z-[9995] flex w-[272px] flex-col overflow-hidden rounded-xl border border-zinc-700/80 bg-zinc-900/95 shadow-2xl backdrop-blur-md"
          >
            {isDrilledDown && (
              <button
                type="button"
                onClick={handleGoUp}
                className="flex shrink-0 items-center gap-1.5 border-b border-zinc-800/80 bg-zinc-950/60 px-2.5 py-1.5 text-left text-micro text-zinc-300 transition hover:bg-zinc-800/60 hover:text-zinc-100"
              >
                <ArrowLeft className="h-3 w-3 shrink-0 text-zinc-400" />
                <span className="truncate font-mono">{drilledLabel}</span>
              </button>
            )}

            <div className="relative shrink-0 border-b border-zinc-800/70 p-1.5">
              <Search className="pointer-events-none absolute top-1/2 left-3.5 h-3 w-3 -translate-y-1/2 text-zinc-500" />
              <input
                ref={inputRef}
                type="text"
                autoFocus
                value={filter}
                onChange={(e) => {
                  setFilter(e.target.value);
                  setActiveIdx(0);
                }}
                onKeyDown={(e) => {
                  if (e.key === "ArrowDown") {
                    e.preventDefault();
                    setActiveIdx((i) =>
                      filteredEntries.length === 0
                        ? 0
                        : (i + 1) % filteredEntries.length
                    );
                  } else if (e.key === "ArrowUp") {
                    e.preventDefault();
                    setActiveIdx((i) =>
                      filteredEntries.length === 0
                        ? 0
                        : (i - 1 + filteredEntries.length) %
                          filteredEntries.length
                    );
                  } else if (e.key === "Enter") {
                    e.preventDefault();
                    const picked = filteredEntries[activeIdx];
                    if (picked) handleSelectEntry(picked);
                  } else if (
                    e.key === "Backspace" &&
                    !filter &&
                    isDrilledDown
                  ) {
                    e.preventDefault();
                    handleGoUp();
                  } else if (e.key === "Escape") {
                    e.preventDefault();
                    setOpenIndex(null);
                  }
                }}
                placeholder={t("filePreview.breadcrumbFilter")}
                className="h-7 w-full rounded-md border border-zinc-800 bg-zinc-950/90 pr-6 pl-7 text-caption text-zinc-100 placeholder-zinc-500 outline-none focus:border-indigo-500/60"
              />
              {filter && (
                <button
                  type="button"
                  onClick={() => {
                    setFilter("");
                    inputRef.current?.focus();
                  }}
                  className="absolute top-1/2 right-3 -translate-y-1/2 rounded p-0.5 text-zinc-500 hover:bg-zinc-800 hover:text-zinc-200"
                >
                  <X className="h-3 w-3" />
                </button>
              )}
            </div>

            <div className="max-h-72 overflow-y-auto p-1">
              {loading && entries.length === 0 ? (
                <div className="flex items-center justify-center gap-1.5 py-6 text-caption text-zinc-500">
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  <span>{t("fileTree.loading")}</span>
                </div>
              ) : error ? (
                <div className="px-2.5 py-3 text-caption text-rose-400">
                  {error}
                </div>
              ) : filteredEntries.length === 0 ? (
                <div className="py-5 text-center text-caption text-zinc-500">
                  {t("filePreview.breadcrumbEmpty")}
                </div>
              ) : (
                filteredEntries.map((item, idx) => {
                  const isCurrent =
                    item.path === filePath || item.path === highlightTarget;
                  const isFocused = idx === activeIdx;
                  return (
                    <button
                      key={item.path}
                      type="button"
                      onMouseEnter={() => setActiveIdx(idx)}
                      onClick={() => handleSelectEntry(item)}
                      className={`flex w-full items-center justify-between gap-2 rounded-md px-2 py-1 text-left font-mono text-caption transition ${
                        isCurrent
                          ? "bg-indigo-500/20 text-indigo-200"
                          : isFocused
                          ? "bg-zinc-800 text-zinc-100"
                          : "text-zinc-300 hover:bg-zinc-800/80 hover:text-zinc-100"
                      }`}
                    >
                      <span className="flex min-w-0 items-center gap-1.5">
                        {item.isDir ? (
                          <Folder className="h-3.5 w-3.5 shrink-0 text-amber-400/80" />
                        ) : (
                          <FileCode2
                            className={`h-3.5 w-3.5 shrink-0 ${fileIconColor(item.name)}`}
                          />
                        )}
                        <span className="truncate">{item.name}</span>
                      </span>
                      {item.isDir && (
                        <ChevronRight className="h-3 w-3 shrink-0 text-zinc-500" />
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
