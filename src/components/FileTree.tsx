import { useCallback, useEffect, useMemo, useState } from "react";
import {
  ChevronDown,
  ChevronRight,
  ChevronsDownUp,
  ChevronsUpDown,
  Code2,
  FileCode2,
  Folder,
  FolderOpen,
  FolderSearch,
  Loader2,
  RefreshCw,
} from "lucide-react";
import { api } from "../api";
import { useI18n, type Locale } from "../i18n";
import type { DirEntryItem, TouchedFile } from "../types";
import type { FileChangeAction, TurnFileChange } from "../turnChanges";
import type { FilePreviewTarget } from "./MarkdownRenderer";

export interface TreeFileEntry {
  path: string;
  displayName: string;
  exists: boolean;
  action?: FileChangeAction;
  hunkCount?: number;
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

export function actionBadge(
  action?: FileChangeAction,
  locale: Locale = "zh"
): {
  letter: string;
  label: string;
  cls: string;
} | null {
  switch (action) {
    case "create":
      return {
        letter: "A",
        label: locale === "en" ? "Added" : "新建",
        cls: "text-emerald-400 bg-emerald-500/15",
      };
    case "edit":
      return {
        letter: "M",
        label: locale === "en" ? "Modified" : "修改",
        cls: "text-amber-400 bg-amber-500/15",
      };
    case "delete":
      return {
        letter: "D",
        label: locale === "en" ? "Deleted" : "删除",
        cls: "text-rose-400 bg-rose-500/15",
      };
    case "read":
      return {
        letter: "R",
        label: locale === "en" ? "Read" : "读取",
        cls: "text-zinc-400 bg-zinc-800",
      };
    default:
      return null;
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

export function touchedFilesToEntries(
  files: TouchedFile[],
  projectRoot: string | null
): TreeFileEntry[] {
  const prefix = projectRoot
    ? projectRoot.endsWith("/")
      ? projectRoot
      : `${projectRoot}/`
    : null;
  return files.map((f) => ({
    path: f.path,
    displayName:
      prefix && f.path.startsWith(prefix)
        ? f.path.slice(prefix.length)
        : f.displayName,
    exists: f.exists,
  }));
}

export function turnChangesToEntries(
  changes: TurnFileChange[]
): TreeFileEntry[] {
  return changes.map((c) => ({
    path: c.path,
    displayName: c.displayName,
    exists: true,
    action: c.action,
    hunkCount: c.hunks.length,
  }));
}

interface CompactFileTreeProps {
  entries: TreeFileEntry[];
  selectedPath: string | null;
  emptyText: string;
  emptyHint?: string;
  onSelectFile: (target: FilePreviewTarget) => void;
}

export function CompactFileTree({
  entries,
  selectedPath,
  emptyText,
  emptyHint,
  onSelectFile,
}: CompactFileTreeProps) {
  const { locale } = useI18n();
  const tree = useMemo(() => buildCompactTree(entries), [entries]);
  const allDirKeys = useMemo(() => collectAllDirKeys(tree), [tree]);
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set());

  const toggleDir = (key: string) => {
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const allCollapsed =
    allDirKeys.length > 0 && allDirKeys.every((k) => collapsed.has(k));

  if (entries.length === 0) {
    return (
      <div className="flex h-36 flex-col items-center justify-center gap-1.5 px-4 text-center text-xs text-zinc-500">
        <FileCode2 className="h-5 w-5 text-zinc-700" />
        <p>{emptyText}</p>
        {emptyHint && <p className="text-[11px] text-zinc-600">{emptyHint}</p>}
      </div>
    );
  }

  return (
    <div className="flex flex-1 flex-col overflow-hidden">
      {allDirKeys.length > 0 && (
        <div className="flex shrink-0 items-center justify-between border-b border-zinc-800/50 px-2.5 py-1 text-[10.5px] text-zinc-500">
          <span>
            {locale === "en"
              ? `${entries.length} files`
              : `${entries.length} 个文件`}
          </span>
          <button
            onClick={() =>
              setCollapsed(allCollapsed ? new Set() : new Set(allDirKeys))
            }
            className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-200"
          >
            {allCollapsed ? (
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
        </div>
      )}

      <div className="flex-1 overflow-y-auto py-1">
        {tree.map((node) => (
          <CompactTreeRow
            key={node.key}
            node={node}
            depth={0}
            collapsed={collapsed}
            selectedPath={selectedPath}
            onToggleDir={toggleDir}
            onSelectFile={onSelectFile}
          />
        ))}
      </div>
    </div>
  );
}

function CompactTreeRow({
  node,
  depth,
  collapsed,
  selectedPath,
  onToggleDir,
  onSelectFile,
}: {
  node: TreeNode;
  depth: number;
  collapsed: Set<string>;
  selectedPath: string | null;
  onToggleDir: (key: string) => void;
  onSelectFile: (target: FilePreviewTarget) => void;
}) {
  const { locale, t } = useI18n();
  if (node.kind === "dir") {
    const isOpen = !collapsed.has(node.key);
    return (
      <div>
        <button
          type="button"
          onClick={() => onToggleDir(node.key)}
          style={{ paddingLeft: 8 + depth * 12 }}
          className="flex w-full items-center gap-1.5 pr-2 py-1 text-left text-xs text-zinc-300 transition hover:bg-zinc-900"
        >
          {isOpen ? (
            <ChevronDown className="h-3 w-3 shrink-0 text-zinc-500" />
          ) : (
            <ChevronRight className="h-3 w-3 shrink-0 text-zinc-500" />
          )}
          {isOpen ? (
            <FolderOpen className="h-3.5 w-3.5 shrink-0 text-amber-400/80" />
          ) : (
            <Folder className="h-3.5 w-3.5 shrink-0 text-amber-400/70" />
          )}
          <span className="truncate font-mono text-[11.5px] font-medium">
            {node.name}
          </span>
          <span className="ml-auto shrink-0 text-[10px] text-zinc-600">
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
  const badge = actionBadge(f.action, locale);

  return (
    <div
      style={{ paddingLeft: 20 + depth * 12 }}
      onClick={() => f.exists && onSelectFile({ path: f.path })}
      title={f.path}
      className={`group flex items-center gap-1.5 pr-2 py-1 text-xs transition ${
        !f.exists
          ? "opacity-50"
          : active
          ? "cursor-pointer bg-indigo-500/20 text-indigo-200"
          : "cursor-pointer text-zinc-300 hover:bg-zinc-900"
      }`}
    >
      <FileCode2
        className={`h-3.5 w-3.5 shrink-0 ${fileIconColor(node.name)}`}
      />
      <span
        className={`min-w-0 flex-1 truncate font-mono text-[11.5px] ${
          !f.exists ? "line-through text-zinc-500" : ""
        }`}
      >
        {node.name}
      </span>

      {badge && (
        <span
          title={badge.label}
          className={`shrink-0 rounded px-1 font-mono text-[9.5px] font-semibold ${badge.cls}`}
        >
          {badge.letter}
        </span>
      )}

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
  alternateRoot: string | null;
  selectedPath: string | null;
  onChangeRoot: (dir: string) => void;
  onSelectFile: (target: FilePreviewTarget) => void;
}

export function WorkspaceDirTree({
  rootPath,
  alternateRoot,
  selectedPath,
  onChangeRoot,
  onSelectFile,
}: WorkspaceDirTreeProps) {
  const { locale, t } = useI18n();
  const [childrenMap, setChildrenMap] = useState<Record<string, DirEntryItem[]>>(
    {}
  );
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const [loadingDirs, setLoadingDirs] = useState<Set<string>>(() => new Set());
  const [error, setError] = useState<string | null>(null);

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
    void loadDir(rootPath);
  }, [rootPath, loadDir]);

  const toggleDir = (dirPath: string) => {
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
  };

  const handlePickFolder = async () => {
    const picked = await api.pickDirectory();
    if (picked) onChangeRoot(picked);
  };

  const rootName = rootPath.split("/").filter(Boolean).pop() ?? rootPath;
  const rootItems = childrenMap[rootPath];

  return (
    <div className="flex flex-1 flex-col overflow-hidden">
      {/* VS Code Explorer Root Header */}
      <div className="flex shrink-0 items-center justify-between gap-1 border-b border-zinc-800/60 bg-zinc-900/40 px-2.5 py-1.5">
        <div
          title={rootPath}
          className="flex min-w-0 items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wide text-zinc-300"
        >
          <ChevronDown className="h-3 w-3 shrink-0 text-zinc-500" />
          <span className="truncate">{rootName}</span>
        </div>
        <div className="flex shrink-0 items-center gap-0.5">
          <button
            onClick={() => void loadDir(rootPath)}
            title={t("drawer.refreshTreeTooltip")}
            className="rounded p-1 text-zinc-500 hover:bg-zinc-800 hover:text-zinc-200"
          >
            <RefreshCw
              className={`h-3 w-3 ${loadingDirs.has(rootPath) ? "animate-spin" : ""}`}
            />
          </button>
          <button
            onClick={() => void handlePickFolder()}
            title={t("drawer.switchFolderTooltip")}
            className="rounded p-1 text-zinc-500 hover:bg-zinc-800 hover:text-zinc-200"
          >
            <FolderSearch className="h-3 w-3" />
          </button>
        </div>
      </div>

      {error ? (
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
          <span className="max-w-full truncate font-mono text-[10px] text-zinc-600">
            {rootPath}
          </span>
          {alternateRoot && alternateRoot !== rootPath && (
            <button
              onClick={() => onChangeRoot(alternateRoot)}
              className="rounded-lg border border-indigo-500/40 bg-indigo-500/15 px-3 py-1.5 text-[11px] font-medium text-indigo-300 hover:bg-indigo-500/25"
            >
              {locale === "en"
                ? `Switch to ${alternateRoot.split("/").pop()}`
                : `切换到 ${alternateRoot.split("/").pop()}`}
            </button>
          )}
          <button
            onClick={() => void handlePickFolder()}
            className="rounded-lg border border-zinc-800 bg-zinc-900 px-3 py-1 text-[11px] text-zinc-300 hover:bg-zinc-800"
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

function LazyDirRow({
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
          style={{ paddingLeft: 8 + depth * 12 }}
          className="flex w-full items-center gap-1.5 pr-2 py-1 text-left text-xs text-zinc-300 transition hover:bg-zinc-900"
        >
          {isLoading ? (
            <Loader2 className="h-3 w-3 shrink-0 animate-spin text-zinc-500" />
          ) : isOpen ? (
            <ChevronDown className="h-3 w-3 shrink-0 text-zinc-500" />
          ) : (
            <ChevronRight className="h-3 w-3 shrink-0 text-zinc-500" />
          )}
          {isOpen ? (
            <FolderOpen className="h-3.5 w-3.5 shrink-0 text-amber-400/80" />
          ) : (
            <Folder className="h-3.5 w-3.5 shrink-0 text-amber-400/70" />
          )}
          <span className="truncate font-mono text-[11.5px]">{item.name}</span>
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
                className="py-1 text-[10.5px] text-zinc-600"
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
      style={{ paddingLeft: 20 + depth * 12 }}
      onClick={() => onSelectFile({ path: item.path })}
      title={item.path}
      className={`group flex cursor-pointer items-center gap-1.5 pr-2 py-1 text-xs transition ${
        active
          ? "bg-indigo-500/20 text-indigo-200"
          : "text-zinc-300 hover:bg-zinc-900"
      }`}
    >
      <FileCode2
        className={`h-3.5 w-3.5 shrink-0 ${fileIconColor(item.name)}`}
      />
      <span className="min-w-0 flex-1 truncate font-mono text-[11.5px]">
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
}
