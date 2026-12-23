import { memo, useMemo, useState } from "react";
import { ChevronDown, ChevronRight, RefreshCw, Search, X } from "lucide-react";
import { useI18n } from "../i18n";
import { WorkspaceDirTree } from "./FileTree";
import type { FilePreviewTarget } from "./MarkdownRenderer";
import type { GitChangedFile } from "../types";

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
  const [treeRefreshTick, setTreeRefreshTick] = useState(0);

  const filteredGitFiles = useMemo(() => {
    const q = filterQuery.trim().toLowerCase();
    if (!q) return gitFiles;
    return gitFiles.filter((f) => f.path.toLowerCase().includes(q));
  }, [gitFiles, filterQuery]);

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
            className="h-7 w-full rounded-md border border-zinc-800/90 bg-zinc-900/80 pr-6 pl-6.5 text-zinc-200 placeholder-zinc-500 outline-none transition focus:border-indigo-500/60"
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
            <span className="shrink-0 font-mono text-[10px] text-zinc-500">
              {filteredGitFiles.length}
            </span>
          </button>

          {changedOpen && (
            <div className="min-h-0 space-y-0.5 overflow-y-auto px-2 pb-2">
              {filteredGitFiles.length === 0 ? (
                <div
                  style={{ fontSize: "var(--hub-tree-font-size)" }}
                  className="px-2 py-1 text-zinc-600"
                >
                  —
                </div>
              ) : (
                filteredGitFiles.map((f) => {
                  const name = f.path.split("/").pop() ?? f.path;
                  const isExp =
                    expandedDiffPaths !== undefined
                      ? f.path in expandedDiffPaths
                      : selectedPath !== null && selectedPath.endsWith(`/${f.path}`);
                  return (
                    <button
                      key={f.path}
                      type="button"
                      onClick={() => onSelectChangedFile(f)}
                      title={f.path}
                      style={{ fontSize: "var(--hub-tree-font-size)" }}
                      className={`flex w-full items-center justify-between gap-1.5 rounded-md px-1.5 py-1 text-left transition ${
                        isExp
                          ? "bg-zinc-800/80 text-zinc-100"
                          : "text-zinc-400 hover:bg-zinc-800/50 hover:text-zinc-200"
                      }`}
                    >
                      <span className="truncate font-mono">{name}</span>
                      <span
                        className={`shrink-0 font-mono text-[10px] ${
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
                })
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
