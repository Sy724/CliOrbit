import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ChevronDown,
  ChevronRight,
  ChevronsDownUp,
  ChevronsUpDown,
  Code2,
  FileCode2,
  Folder,
  FolderOpen,
  Loader2,
  Search,
} from "lucide-react";
import { api } from "../api";
import { useI18n } from "../i18n";
import type { DirEntryItem, SearchFileItem } from "../types";
import type { FilePreviewTarget } from "./MarkdownRenderer";

export interface TreeFileEntry {
  path: string;
  displayName: string;
  exists: boolean;
}

interface TreeDirNode {
  kind: "dir";
  key: string;
  name: string;
  children: TreeNode[];
  fileCount: number;
}

interface TreeFileNode {
  kind: "file";
  key: string;
  name: string;
  entry: TreeFileEntry;
}

type TreeNode = TreeDirNode | TreeFileNode;

export function fileIconColor(name: string): string {
  const ext = name.split(".").pop()?.toLowerCase() ?? "";
  switch (ext) {
    case "rs":
      return "text-orange-400";
    case "ts":
    case "tsx":
      return "text-sky-400";
    case "js":
    case "jsx":
      return "text-yellow-400";
    case "json":
    case "toml":
    case "yaml":
    case "yml":
      return "text-amber-400";
    case "css":
    case "scss":
      return "text-pink-400";
    case "md":
      return "text-emerald-400";
    case "py":
      return "text-blue-400";
    default:
      return "text-zinc-400";
  }
}

function buildCompactTree(entries: TreeFileEntry[]): TreeNode[] {
  interface MutableDir {
    name: string;
    key: string;
    dirs: Map<string, MutableDir>;
    files: TreeFileNode[];
  }

  const root: MutableDir = {
    name: "",
    key: "",
    dirs: new Map(),
    files: [],
  };

  for (const entry of entries) {
    let rel = entry.displayName.replace(/\\/g, "/").replace(/^\/+/, "");
    if (!rel) rel = entry.path.replace(/^\/+/, "");
    const parts = rel.split("/").filter(Boolean);
    if (parts.length === 0) continue;

    let cur = root;
    for (let i = 0; i < parts.length - 1; i++) {
      const seg = parts[i];
      const nextKey = cur.key ? `${cur.key}/${seg}` : seg;
      let sub = cur.dirs.get(seg);
      if (!sub) {
        sub = { name: seg, key: nextKey, dirs: new Map(), files: [] };
        cur.dirs.set(seg, sub);
      }
      cur = sub;
    }

    const leafName = parts[parts.length - 1];
    cur.files.push({
      kind: "file",
      key: entry.path,
      name: leafName,
      entry,
    });
  }

  function finalize(dir: MutableDir): TreeNode[] {
    const dirNodes: TreeDirNode[] = [];
    for (const sub of dir.dirs.values()) {
      let chain = sub;
      let label = sub.name;
      while (chain.dirs.size === 1 && chain.files.length === 0) {
        const onlyChild = chain.dirs.values().next().value as MutableDir;
        label = `${label}/${onlyChild.name}`;
        chain = onlyChild;
      }
      const children = finalize(chain);
      const fileCount = children.reduce(
        (acc, c) => acc + (c.kind === "file" ? 1 : c.fileCount),
        0
      );
      dirNodes.push({
        kind: "dir",
        key: chain.key,
        name: label,
        children,
        fileCount,
      });
    }

    dirNodes.sort((a, b) => a.name.localeCompare(b.name));
    const fileNodes = [...dir.files].sort((a, b) =>
      a.name.localeCompare(b.name)
    );
    return [...dirNodes, ...fileNodes];
  }

  return finalize(root);
}

function collectAllDirKeys(nodes: TreeNode[]): string[] {
  const keys: string[] = [];
  for (const n of nodes) {
    if (n.kind === "dir") {
      keys.push(n.key);
      keys.push(...collectAllDirKeys(n.children));
    }
  }
  return keys;
}

export function HighlightMatchText({
  text,
  query,
}: {
  text: string;
  query?: string;
}) {
  const trimmed = query?.trim() ?? "";
  if (!trimmed) return <>{text}</>;
  const tokens = Array.from(
    new Set(
      trimmed
        .split(/\s+/)
        .filter(Boolean)
        .sort((a, b) => b.length - a.length)
    )
  );
  if (tokens.length === 0) return <>{text}</>;

  const escaped = tokens.map((tok) =>
    tok.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  );
  const regex = new RegExp(`(${escaped.join("|")})`, "gi");
  const parts = text.split(regex);
  if (parts.length === 1) return <>{text}</>;

  const lowerTokens = new Set(tokens.map((t) => t.toLowerCase()));
  return (
    <>
      {parts.map((part, idx) =>
        lowerTokens.has(part.toLowerCase()) ? (
          <mark key={idx} className="preview-find-match px-0.5">
            {part}
          </mark>
        ) : (
          <span key={idx}>{part}</span>
        )
      )}
    </>
  );
}

function CompactTreeRow({
  node,
  depth,
  collapsed,
  selectedPath,
  highlightQuery,
  onToggleDir,
  onSelectFile,
}: {
  node: TreeNode;
  depth: number;
  collapsed: Set<string>;
  selectedPath: string | null;
  highlightQuery?: string;
  onToggleDir: (key: string) => void;
  onSelectFile: (target: FilePreviewTarget) => void;
}) {
  const { t } = useI18n();
  if (node.kind === "dir") {
    const isOpen = !collapsed.has(node.key);
    return (
      <div>
        <button
          type="button"
          onClick={() => onToggleDir(node.key)}
          style={{
            paddingLeft: 8 + depth * 12,
            fontSize: "var(--hub-tree-font-size)",
          }}
          className="flex w-full items-center gap-1.5 pr-2 py-1 text-left text-zinc-200 transition hover:bg-zinc-900"
        >
          {isOpen ? (
            <ChevronDown className="h-3 w-3 shrink-0 text-zinc-500" />
          ) : (
            <ChevronRight className="h-3 w-3 shrink-0 text-zinc-500" />
          )}
          {isOpen ? (
            <FolderOpen className="h-3.5 w-3.5 shrink-0 text-amber-400/90" />
          ) : (
            <Folder className="h-3.5 w-3.5 shrink-0 text-amber-400/80" />
          )}
          <span className="truncate font-mono font-medium">
            <HighlightMatchText text={node.name} query={highlightQuery} />
          </span>
          <span className="ml-auto shrink-0 text-micro text-zinc-500">
            {node.fileCount}
          </span>
        </button>

        {isOpen && (
          <div className="relative">
            <span
              style={{ left: 13 + depth * 12 }}
              className="pointer-events-none absolute top-0 bottom-0 w-px bg-zinc-800/70"
            />
            {node.children.map((child) => (
              <CompactTreeRow
                key={child.key}
                node={child}
                depth={depth + 1}
                collapsed={collapsed}
                selectedPath={selectedPath}
                highlightQuery={highlightQuery}
                onToggleDir={onToggleDir}
                onSelectFile={onSelectFile}
              />
            ))}
          </div>
        )}
      </div>
    );
  }

  const f = node.entry;
  const active = selectedPath === f.path;

  return (
    <div
      style={{
        paddingLeft: 20 + depth * 12,
        fontSize: "var(--hub-tree-font-size)",
      }}
      onClick={() => f.exists && onSelectFile({ path: f.path })}
      title={f.path}
      className={`group flex items-center gap-1.5 pr-2 py-1 transition ${
        !f.exists
          ? "opacity-50"
          : active
          ? "cursor-pointer bg-indigo-500/25 text-indigo-100"
          : "cursor-pointer text-zinc-200 hover:bg-zinc-900"
      }`}
    >
      <FileCode2
        className={`h-3.5 w-3.5 shrink-0 ${fileIconColor(node.name)}`}
      />
      <span
        className={`min-w-0 flex-1 truncate font-mono ${
          !f.exists ? "line-through text-zinc-500" : ""
        }`}
      >
        <HighlightMatchText text={node.name} query={highlightQuery} />
      </span>

      {f.exists && (
        <div className="hidden shrink-0 items-center gap-0.5 group-hover:flex">
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              void api.openInEditor(f.path, "vscode");
            }}
            title={t("drawer.previewOpenEditor")}
            className="rounded p-0.5 text-zinc-400 hover:bg-zinc-800 hover:text-indigo-300"
          >
            <Code2 className="h-3 w-3" />
          </button>
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              void api.revealInFinder(f.path);
            }}
            title={t("drawer.previewReveal")}
            className="rounded p-0.5 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100"
          >
            <FolderOpen className="h-3 w-3" />
          </button>
        </div>
      )}
    </div>
  );
}

/* VS Code-style Lazy-loaded Workspace Explorer Tree */
interface WorkspaceDirTreeProps {
  rootPath: string;
  selectedPath: string | null;
  onChangeRoot: (dir: string) => void;
  onSelectFile: (target: FilePreviewTarget) => void;
  externalSearchQuery?: string;
  refreshTick?: number;
}

const WORKSPACE_SEARCH_LIMIT = 150;

export function WorkspaceDirTree({
  rootPath,
  selectedPath,
  onChangeRoot,
  onSelectFile,
  externalSearchQuery,
  refreshTick = 0,
}: WorkspaceDirTreeProps) {
  const { locale, t } = useI18n();
  const [childrenMap, setChildrenMap] = useState<Record<string, DirEntryItem[]>>(
    {}
  );
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const [loadingDirs, setLoadingDirs] = useState<Set<string>>(() => new Set());
  const [error, setError] = useState<string | null>(null);

  // Recursive workspace search state
  const [searchResults, setSearchResults] = useState<SearchFileItem[]>([]);
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [searchCollapsed, setSearchCollapsed] = useState<Set<string>>(
    () => new Set()
  );
  const searchSeqRef = useRef(0);

  const loadDir = useCallback(async (dirPath: string) => {
    setLoadingDirs((prev) => new Set(prev).add(dirPath));
    setError(null);
    try {
      const items = await api.listDirectory(dirPath);
      setChildrenMap((prev) => ({ ...prev, [dirPath]: items }));
    } catch (e) {
      setError(String(e));
    } finally {
      setLoadingDirs((prev) => {
        const next = new Set(prev);
        next.delete(dirPath);
        return next;
      });
    }
  }, []);

  useEffect(() => {
    setChildrenMap({});
    setExpanded(new Set());
    setSearchResults([]);
    setSearchError(null);
    setSearchCollapsed(new Set());
    void loadDir(rootPath);
  }, [rootPath, refreshTick, loadDir]);

  const trimmedSearch = (externalSearchQuery ?? "").trim();

  useEffect(() => {
    const seq = ++searchSeqRef.current;
    if (!trimmedSearch) {
      setSearchResults([]);
      setSearching(false);
      setSearchError(null);
      return;
    }

    setSearching(true);
    setSearchError(null);
    const timer = window.setTimeout(() => {
      api
        .searchWorkspaceFiles(rootPath, trimmedSearch, WORKSPACE_SEARCH_LIMIT)
        .then((items) => {
          if (searchSeqRef.current !== seq) return;
          setSearchResults(items);
          setSearchCollapsed(new Set());
        })
        .catch((err) => {
          if (searchSeqRef.current !== seq) return;
          setSearchResults([]);
          setSearchError(String(err));
        })
        .finally(() => {
          if (searchSeqRef.current === seq) {
            setSearching(false);
          }
        });
    }, 140);

    return () => {
      window.clearTimeout(timer);
    };
  }, [rootPath, trimmedSearch]);

  const searchTree = useMemo(() => {
    if (!trimmedSearch || searchResults.length === 0) return [];
    const entries: TreeFileEntry[] = searchResults.map((item) => ({
      path: item.path,
      displayName: item.relativePath,
      exists: true,
    }));
    return buildCompactTree(entries);
  }, [trimmedSearch, searchResults]);

  const searchDirKeys = useMemo(
    () => collectAllDirKeys(searchTree),
    [searchTree]
  );

  const toggleSearchDir = (key: string) => {
    setSearchCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const toggleDir = useCallback(
    (dirPath: string) => {
      setExpanded((prev) => {
        const next = new Set(prev);
        if (next.has(dirPath)) {
          next.delete(dirPath);
        } else {
          next.add(dirPath);
          if (!childrenMap[dirPath]) {
            void loadDir(dirPath);
          }
        }
        return next;
      });
    },
    [childrenMap, loadDir]
  );

  const handlePickFolder = async () => {
    const picked = await api.pickDirectory();
    if (picked) onChangeRoot(picked);
  };

  const rootItems = childrenMap[rootPath];
  const allSearchCollapsed =
    searchDirKeys.length > 0 &&
    searchDirKeys.every((k) => searchCollapsed.has(k));

  return (
    <div className="flex flex-1 flex-col overflow-hidden">
      {trimmedSearch ? (
        <div className="flex flex-1 flex-col overflow-hidden">
          {searchError ? (
            <div className="p-3 text-xs text-rose-400 whitespace-pre-wrap">
              {searchError}
            </div>
          ) : searching && searchResults.length === 0 ? (
            <div className="flex h-32 items-center justify-center gap-2 text-xs text-zinc-500">
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
              {t("fileTree.searching")}
            </div>
          ) : searchResults.length === 0 ? (
            <div className="flex flex-1 flex-col items-center justify-center gap-2 px-4 text-center text-xs text-zinc-500">
              <Search className="h-5 w-5 text-zinc-600" />
              <p>{t("fileTree.searchNoMatch")}</p>
            </div>
          ) : (
            <>
              <div className="flex shrink-0 items-center justify-between border-b border-zinc-800/50 px-2.5 py-1 text-micro text-zinc-500">
                <span>
                  {searchResults.length >= WORKSPACE_SEARCH_LIMIT
                    ? t("fileTree.searchCountCapped", {
                        count: searchResults.length,
                      })
                    : t("fileTree.searchCount", {
                        count: searchResults.length,
                      })}
                </span>
                {searchDirKeys.length > 0 && (
                  <button
                    type="button"
                    onClick={() =>
                      setSearchCollapsed(
                        allSearchCollapsed ? new Set() : new Set(searchDirKeys)
                      )
                    }
                    className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-200"
                  >
                    {allSearchCollapsed ? (
                      <>
                        <ChevronsUpDown className="h-3 w-3" />
                        {locale === "en" ? "Expand" : "展开"}
                      </>
                    ) : (
                      <>
                        <ChevronsDownUp className="h-3 w-3" />
                        {locale === "en" ? "Collapse" : "折叠"}
                      </>
                    )}
                  </button>
                )}
              </div>
              <div className="flex-1 overflow-y-auto py-1">
                {searchTree.map((node) => (
                  <CompactTreeRow
                    key={node.key}
                    node={node}
                    depth={0}
                    collapsed={searchCollapsed}
                    selectedPath={selectedPath}
                    highlightQuery={trimmedSearch}
                    onToggleDir={toggleSearchDir}
                    onSelectFile={onSelectFile}
                  />
                ))}
              </div>
            </>
          )}
        </div>
      ) : error ? (
        <div className="p-3 text-xs text-rose-400 whitespace-pre-wrap">
          {error}
        </div>
      ) : !rootItems ? (
        <div className="flex h-32 items-center justify-center gap-2 text-xs text-zinc-500">
          <Loader2 className="h-3.5 w-3.5 animate-spin" />
          {t("fileTree.loading")}
        </div>
      ) : rootItems.length === 0 ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-2.5 p-4 text-center text-xs text-zinc-500">
          <FolderOpen className="h-6 w-6 text-zinc-700" />
          <p>{t("fileTree.emptyDir")}</p>
          <span className="max-w-full truncate font-mono text-micro text-zinc-600">
            {rootPath}
          </span>
          <button
            onClick={() => void handlePickFolder()}
            className="rounded-lg border border-zinc-800 bg-zinc-900 px-3 py-1 text-caption text-zinc-300 hover:bg-zinc-800"
          >
            {t("drawer.pickWorkspaceBtn")}
          </button>
        </div>
      ) : (
        <div className="flex-1 overflow-y-auto py-1">
          {rootItems.map((item) => (
            <LazyDirRow
              key={item.path}
              item={item}
              depth={0}
              expanded={expanded}
              loadingDirs={loadingDirs}
              childrenMap={childrenMap}
              selectedPath={selectedPath}
              onToggleDir={toggleDir}
              onSelectFile={onSelectFile}
            />
          ))}
        </div>
      )}
    </div>
  );
}

const LazyDirRow = memo(function LazyDirRow({
  item,
  depth,
  expanded,
  loadingDirs,
  childrenMap,
  selectedPath,
  onToggleDir,
  onSelectFile,
}: {
  item: DirEntryItem;
  depth: number;
  expanded: Set<string>;
  loadingDirs: Set<string>;
  childrenMap: Record<string, DirEntryItem[]>;
  selectedPath: string | null;
  onToggleDir: (path: string) => void;
  onSelectFile: (target: FilePreviewTarget) => void;
}) {
  const { t } = useI18n();
  if (item.isDir) {
    const isOpen = expanded.has(item.path);
    const isLoading = loadingDirs.has(item.path);
    const children = childrenMap[item.path] ?? [];

    return (
      <div>
        <button
          type="button"
          onClick={() => onToggleDir(item.path)}
          style={{
            paddingLeft: 8 + depth * 12,
            fontSize: "var(--hub-tree-font-size)",
          }}
          className="flex w-full items-center gap-1.5 pr-2 py-1 text-left text-zinc-200 transition hover:bg-zinc-900"
        >
          {isLoading ? (
            <Loader2 className="h-3 w-3 shrink-0 animate-spin text-zinc-500" />
          ) : isOpen ? (
            <ChevronDown className="h-3 w-3 shrink-0 text-zinc-500" />
          ) : (
            <ChevronRight className="h-3 w-3 shrink-0 text-zinc-500" />
          )}
          {isOpen ? (
            <FolderOpen className="h-3.5 w-3.5 shrink-0 text-amber-400/90" />
          ) : (
            <Folder className="h-3.5 w-3.5 shrink-0 text-amber-400/80" />
          )}
          <span className="truncate font-mono">{item.name}</span>
        </button>

        {isOpen && (
          <div className="relative">
            <span
              style={{ left: 13 + depth * 12 }}
              className="pointer-events-none absolute top-0 bottom-0 w-px bg-zinc-800/70"
            />
            {children.length === 0 && !isLoading ? (
              <div
                style={{ paddingLeft: 26 + depth * 12 }}
                className="py-1 text-micro text-zinc-500"
              >
                ({t("fileTree.emptyDir")})
              </div>
            ) : (
              children.map((child) => (
                <LazyDirRow
                  key={child.path}
                  item={child}
                  depth={depth + 1}
                  expanded={expanded}
                  loadingDirs={loadingDirs}
                  childrenMap={childrenMap}
                  selectedPath={selectedPath}
                  onToggleDir={onToggleDir}
                  onSelectFile={onSelectFile}
                />
              ))
            )}
          </div>
        )}
      </div>
    );
  }

  const active = selectedPath === item.path;
  return (
    <div
      style={{
        paddingLeft: 20 + depth * 12,
        fontSize: "var(--hub-tree-font-size)",
      }}
      onClick={() => onSelectFile({ path: item.path })}
      title={item.path}
      className={`group flex cursor-pointer items-center gap-1.5 pr-2 py-1 transition ${
        active
          ? "bg-indigo-500/25 text-indigo-100"
          : "text-zinc-200 hover:bg-zinc-900"
      }`}
    >
      <FileCode2
        className={`h-3.5 w-3.5 shrink-0 ${fileIconColor(item.name)}`}
      />
      <span className="min-w-0 flex-1 truncate font-mono">
        {item.name}
      </span>
      <div className="hidden shrink-0 items-center gap-0.5 group-hover:flex">
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            void api.openInEditor(item.path, "vscode");
          }}
          title={t("drawer.previewOpenEditor")}
          className="rounded p-0.5 text-zinc-400 hover:bg-zinc-800 hover:text-indigo-300"
        >
          <Code2 className="h-3 w-3" />
        </button>
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            void api.revealInFinder(item.path);
          }}
          title={t("drawer.previewReveal")}
          className="rounded p-0.5 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100"
        >
          <FolderOpen className="h-3 w-3" />
        </button>
      </div>
    </div>
  );
});
