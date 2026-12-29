import { memo, useCallback, useEffect, useMemo, useState } from "react";
import {
  ChevronDown,
  ChevronRight,
  FileCode2,
  Folder,
  FolderOpen,
  RefreshCw,
  Search,
  X,
} from "lucide-react";
import { useI18n } from "../i18n";
import { fileIconColor, HighlightMatchText, WorkspaceDirTree } from "./FileTree";
import type { FilePreviewTarget } from "./MarkdownRenderer";
import type { GitChangedFile } from "../types";

interface ChangedTreeDirNode {
  kind: "dir";
  key: string;
  name: string;
  children: ChangedTreeNode[];
  fileCount: number;
}

interface ChangedTreeFileNode {
  kind: "file";
  key: string;
  name: string;
  file: GitChangedFile;
}

type ChangedTreeNode = ChangedTreeDirNode | ChangedTreeFileNode;

function buildChangedFileTree(files: GitChangedFile[]): ChangedTreeNode[] {
  interface MutableDir {
    name: string;
    key: string;
    dirs: Map<string, MutableDir>;
    files: ChangedTreeFileNode[];
  }

  const root: MutableDir = {
    name: "",
    key: "",
    dirs: new Map(),
    files: [],
  };

  for (const file of files) {
    const rel = file.path.replace(/\\/g, "/").replace(/^\/+/, "");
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
      key: file.path,
      name: leafName,
      file,
    });
  }

  function finalize(dir: MutableDir): ChangedTreeNode[] {
    const dirNodes: ChangedTreeDirNode[] = [];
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

function ChangedTreeRow({
  node,
  depth,
  collapsed,
  selectedPath,
  expandedDiffPaths,
  filterQuery,
  onToggleDir,
  onSelectChangedFile,
}: {
  node: ChangedTreeNode;
  depth: number;
  collapsed: Set<string>;
  selectedPath: string | null;
  expandedDiffPaths?: Record<string, string>;
  filterQuery: string;
  onToggleDir: (key: string) => void;
  onSelectChangedFile: (file: GitChangedFile) => void;
}) {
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
            <HighlightMatchText text={node.name} query={filterQuery} />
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
              <ChangedTreeRow
                key={child.key}
                node={child}
                depth={depth + 1}
                collapsed={collapsed}
                selectedPath={selectedPath}
                expandedDiffPaths={expandedDiffPaths}
                filterQuery={filterQuery}
                onToggleDir={onToggleDir}
                onSelectChangedFile={onSelectChangedFile}
              />
            ))}
          </div>
        )}
      </div>
    );
  }

  const f = node.file;
  const normFilePath = f.path.replace(/\\/g, "/");
  const normSelected = selectedPath?.replace(/\\/g, "/") ?? null;
  const isExpandedDiff =
    expandedDiffPaths !== undefined && f.path in expandedDiffPaths;
  const isSelectedFile =
    expandedDiffPaths === undefined &&
    normSelected !== null &&
    (normSelected === normFilePath || normSelected.endsWith(`/${normFilePath}`));

  return (
    <button
      type="button"
      onClick={() => onSelectChangedFile(f)}
      title={f.path}
      style={{
        paddingLeft: 20 + depth * 12,
        fontSize: "var(--hub-tree-font-size)",
      }}
      className={`flex w-full items-center gap-1.5 pr-2 py-1 text-left transition ${
        isExpandedDiff
          ? "bg-zinc-800/80 text-zinc-100"
          : isSelectedFile
          ? "bg-indigo-500/25 text-indigo-100"
          : "text-zinc-200 hover:bg-zinc-900"
      }`}
    >
      <FileCode2
        className={`h-3.5 w-3.5 shrink-0 ${fileIconColor(node.name)}`}
      />
      <span className="min-w-0 flex-1 truncate font-mono">
        <HighlightMatchText text={node.name} query={filterQuery} />
      </span>
      <span
        className={`shrink-0 font-mono text-micro ${
          f.status === "??" || f.status === "A"
            ? "text-emerald-400"
            : f.status === "D"
            ? "text-rose-400"
            : "text-amber-400"
        }`}
      >
        {f.status}
      </span>
    </button>
  );
}

interface ChangesFileSidebarProps {
  rootPath: string | null;
  gitFiles: GitChangedFile[];
  selectedPath: string | null;
  expandedDiffPaths?: Record<string, string>;
  defaultChangedOpen?: boolean;
  defaultAllFilesOpen?: boolean;
  onChangeRoot: (dir: string) => void;
  onSelectChangedFile: (file: GitChangedFile) => void;
  onSelectWorkspaceFile: (target: FilePreviewTarget) => void;
  onRefreshGit?: () => void;
}

export const ChangesFileSidebar = memo(function ChangesFileSidebar({
  rootPath,
  gitFiles,
  selectedPath,
  expandedDiffPaths,
  defaultChangedOpen = true,
  defaultAllFilesOpen = true,
  onChangeRoot,
  onSelectChangedFile,
  onSelectWorkspaceFile,
  onRefreshGit,
}: ChangesFileSidebarProps) {
  const { t } = useI18n();
  const [filterQuery, setFilterQuery] = useState("");
  const [changedOpen, setChangedOpen] = useState(defaultChangedOpen);
  const [allFilesOpen, setAllFilesOpen] = useState(defaultAllFilesOpen);
  const [collapsedDirs, setCollapsedDirs] = useState<Set<string>>(
    () => new Set()
  );
  const [treeRefreshTick, setTreeRefreshTick] = useState(0);

  const filteredGitFiles = useMemo(() => {
    const q = filterQuery.trim().toLowerCase();
    if (!q) return gitFiles;
    return gitFiles.filter((f) => f.path.toLowerCase().includes(q));
  }, [gitFiles, filterQuery]);

  const changedTree = useMemo(
    () => buildChangedFileTree(filteredGitFiles),
    [filteredGitFiles]
  );

  useEffect(() => {
    if (filterQuery.trim()) {
      setCollapsedDirs(new Set());
    }
  }, [filterQuery]);

  const handleToggleDir = useCallback((key: string) => {
    setCollapsedDirs((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }, []);

  const handleRefresh = () => {
    onRefreshGit?.();
    setTreeRefreshTick((n) => n + 1);
  };

  return (
    <div className="flex h-full w-56 shrink-0 flex-col border-l border-zinc-800/70 bg-zinc-950/35">
      {/* Unified filter bar */}
      <div className="flex shrink-0 items-center gap-1 border-b border-zinc-800/60 px-2 py-1.5">
        <div className="relative flex min-w-0 flex-1 items-center">
          <Search className="pointer-events-none absolute left-2 h-3 w-3 text-zinc-500" />
          <input
            type="text"
            value={filterQuery}
            onChange={(e) => setFilterQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape" && filterQuery) {
                e.stopPropagation();
                setFilterQuery("");
              }
            }}
            placeholder={t("changes.filterPlaceholder")}
            style={{ fontSize: "var(--hub-tree-font-size)" }}
            className="h-7 w-full rounded-md border border-zinc-800/90 bg-zinc-900/80 pr-6 pl-7 text-zinc-200 placeholder-zinc-500 outline-none transition focus:border-indigo-500/60"
          />
          {filterQuery && (
            <button
              type="button"
              onClick={() => setFilterQuery("")}
              title={t("common.clear")}
              className="absolute right-1.5 rounded p-0.5 text-zinc-500 hover:bg-zinc-800 hover:text-zinc-200"
            >
              <X className="h-3 w-3" />
            </button>
          )}
        </div>
        <button
          type="button"
          onClick={handleRefresh}
          title={t("drawer.refreshTreeTooltip")}
          className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-zinc-400 transition hover:bg-zinc-800 hover:text-zinc-100"
        >
          <RefreshCw className="h-3 w-3" />
        </button>
      </div>

      {/* Collapsible Changed Files section */}
      {gitFiles.length > 0 && (
        <div
          className={`flex flex-col overflow-hidden border-b border-zinc-800/70 ${
            changedOpen
              ? allFilesOpen
                ? "max-h-[42%] shrink-0"
                : "min-h-0 shrink"
              : "shrink-0"
          }`}
        >
          <button
            type="button"
            onClick={() => setChangedOpen((v) => !v)}
            style={{ fontSize: "var(--hub-tree-font-size)" }}
            className="flex w-full shrink-0 items-center justify-between gap-1.5 px-2.5 py-1.5 text-left font-medium text-zinc-400 transition hover:bg-zinc-800/40 hover:text-zinc-200"
          >
            <span className="flex min-w-0 items-center gap-1">
              {changedOpen ? (
                <ChevronDown className="h-3 w-3 shrink-0" />
              ) : (
                <ChevronRight className="h-3 w-3 shrink-0" />
              )}
              <span className="truncate">{t("changes.changedFilesGroup")}</span>
            </span>
            <span className="shrink-0 font-mono text-micro text-zinc-500">
              {filteredGitFiles.length}
            </span>
          </button>

          {changedOpen && (
            <div className="min-h-0 overflow-y-auto py-1">
              {changedTree.length === 0 ? (
                <div
                  style={{ fontSize: "var(--hub-tree-font-size)" }}
                  className="px-2.5 py-1 text-zinc-600"
                >
                  —
                </div>
              ) : (
                changedTree.map((node) => (
                  <ChangedTreeRow
                    key={node.key}
                    node={node}
                    depth={0}
                    collapsed={collapsedDirs}
                    selectedPath={selectedPath}
                    expandedDiffPaths={expandedDiffPaths}
                    filterQuery={filterQuery}
                    onToggleDir={handleToggleDir}
                    onSelectChangedFile={onSelectChangedFile}
                  />
                ))
              )}
            </div>
          )}
        </div>
      )}

      {/* Collapsible All Files section */}
      <div
        className={`flex flex-col overflow-hidden ${
          allFilesOpen ? "min-h-0 flex-1" : "shrink-0"
        }`}
      >
        <button
          type="button"
          onClick={() => setAllFilesOpen((v) => !v)}
          style={{ fontSize: "var(--hub-tree-font-size)" }}
          className="flex w-full shrink-0 items-center gap-1 px-2.5 py-1.5 text-left font-medium text-zinc-400 transition hover:bg-zinc-800/40 hover:text-zinc-200"
        >
          {allFilesOpen ? (
            <ChevronDown className="h-3 w-3 shrink-0" />
          ) : (
            <ChevronRight className="h-3 w-3 shrink-0" />
          )}
          <span className="truncate">{t("changes.allFilesGroup")}</span>
        </button>

        {allFilesOpen && rootPath && (
          <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
            <WorkspaceDirTree
              externalSearchQuery={filterQuery}
              refreshTick={treeRefreshTick}
              rootPath={rootPath}
              selectedPath={selectedPath}
              onChangeRoot={onChangeRoot}
              onSelectFile={onSelectWorkspaceFile}
            />
          </div>
        )}
      </div>
    </div>
  );
});
