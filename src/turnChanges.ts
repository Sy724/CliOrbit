import type { ContentBlock, SessionMessage, TouchedFile } from "./types";
import { stripAttachedFilesHeader } from "./utils/attachments";
import {
  isAbsolutePath,
  joinPath,
  normalizePathForCompare,
  relativePath,
  stripFileUriPrefix,
} from "./utils/path";

export type FileChangeAction = "create" | "edit" | "delete" | "read";

export interface DiffHunk {
  removed?: string;
  added?: string;
}

export interface TurnFileChange {
  path: string;
  displayName: string;
  action: FileChangeAction;
  hunks: DiffHunk[];
  touchCount: number;
}

export interface ConversationTurn {
  turnNumber: number;
  startIndex: number; // index in messages array
  endIndex: number; // inclusive index in messages array
  userPrompt: string;
  timestamp: number | null;
  changes: TurnFileChange[];
  editCount: number;
}

function normalizePath(raw: string, baseDir: string | null): string {
  const trimmed = raw.trim();
  if (isAbsolutePath(trimmed)) return trimmed;
  if (baseDir) {
    return joinPath(baseDir, trimmed);
  }
  return trimmed;
}

function relativeToRoot(fullPath: string, root: string | null): string {
  return relativePath(fullPath, root);
}

function classifyAction(toolName: string, argsObj: Record<string, unknown>): FileChangeAction {
  const n = toolName.toLowerCase();
  if (n.includes("delete") || n.includes("remove")) return "delete";
  if (n.includes("write") || n === "create_file") {
    return argsObj.Overwrite === true ? "edit" : "create";
  }
  if (
    n.includes("edit") ||
    n.includes("replace") ||
    n.includes("patch") ||
    n.includes("modify")
  ) {
    return "edit";
  }
  if (n.includes("read") || n.includes("view") || n.includes("cat")) {
    return "read";
  }
  return "edit";
}

function mergeAction(a: FileChangeAction, b: FileChangeAction): FileChangeAction {
  const rank: Record<FileChangeAction, number> = {
    read: 1,
    edit: 2,
    create: 3,
    delete: 4,
  };
  return rank[b] >= rank[a] ? b : a;
}

function parseCodexApplyPatch(
  patchText: string,
  baseDir: string | null
): Array<{ path: string; action: FileChangeAction; hunk: DiffHunk }> {
  const results: Array<{ path: string; action: FileChangeAction; hunk: DiffHunk }> = [];
  let curPath: string | null = null;
  let curAction: FileChangeAction = "edit";
  let removed: string[] = [];
  let added: string[] = [];

  const flush = () => {
    if (!curPath) return;
    results.push({
      path: normalizePath(curPath, baseDir),
      action: curAction,
      hunk: {
        removed: removed.length > 0 ? removed.join("\n") : undefined,
        added: added.length > 0 ? added.join("\n") : undefined,
      },
    });
    removed = [];
    added = [];
  };

  for (const line of patchText.split("\n")) {
    if (line.startsWith("*** Update File:")) {
      flush();
      curPath = line.slice("*** Update File:".length).trim();
      curAction = "edit";
    } else if (line.startsWith("*** Add File:")) {
      flush();
      curPath = line.slice("*** Add File:".length).trim();
      curAction = "create";
    } else if (line.startsWith("*** Delete File:")) {
      flush();
      curPath = line.slice("*** Delete File:".length).trim();
      curAction = "delete";
    } else if (line.startsWith("*** End Patch")) {
      flush();
      curPath = null;
    } else if (curPath) {
      if (line.startsWith("-") && !line.startsWith("---")) {
        removed.push(line.slice(1));
      } else if (line.startsWith("+") && !line.startsWith("+++")) {
        added.push(line.slice(1));
      }
    }
  }
  flush();
  return results;
}

function extractToolChanges(
  toolName: string,
  argumentsStr: string,
  baseDir: string | null
): Array<{ path: string; action: FileChangeAction; hunks: DiffHunk[] }> {
  const trimmed = argumentsStr.trim();
  if (!trimmed) return [];

  // Codex apply_patch raw patch string
  if (toolName.toLowerCase().includes("apply_patch") && trimmed.includes("*** ")) {
    return parseCodexApplyPatch(trimmed, baseDir).map((r) => ({
      path: r.path,
      action: r.action,
      hunks: r.hunk.removed || r.hunk.added ? [r.hunk] : [],
    }));
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return [];
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return [];
  }
  const obj = parsed as Record<string, unknown>;

  // Codex JSON-wrapped patch
  const maybePatch =
    typeof obj.patch === "string"
      ? obj.patch
      : typeof obj.input === "string"
      ? obj.input
      : null;
  if (maybePatch && maybePatch.includes("*** ")) {
    return parseCodexApplyPatch(maybePatch, baseDir).map((r) => ({
      path: r.path,
      action: r.action,
      hunks: r.hunk.removed || r.hunk.added ? [r.hunk] : [],
    }));
  }

  const rawPath =
    (typeof obj.Path === "string" && obj.Path) ||
    (typeof obj.path === "string" && obj.path) ||
    (typeof obj.file_path === "string" && obj.file_path) ||
    (typeof obj.filePath === "string" && obj.filePath) ||
    (typeof obj.TargetFile === "string" && obj.TargetFile) ||
    (typeof obj.target_file === "string" && obj.target_file) ||
    (typeof obj.AbsolutePath === "string" && obj.AbsolutePath) ||
    (typeof obj.absolute_path === "string" && obj.absolute_path) ||
    (typeof obj.filename === "string" && obj.filename) ||
    (typeof obj.file === "string" && obj.file) ||
    null;

  if (!rawPath || rawPath.includes("\n")) return [];

  const path = normalizePath(rawPath, baseDir);
  const action = classifyAction(toolName, obj);
  const hunks: DiffHunk[] = [];

  // Antigravity edit_file: Edits array or Target/Replacement
  if (Array.isArray(obj.Edits)) {
    for (const ed of obj.Edits) {
      if (ed && typeof ed === "object") {
        const e = ed as Record<string, unknown>;
        const t = typeof e.Target === "string" ? e.Target : undefined;
        const r = typeof e.Replacement === "string" ? e.Replacement : undefined;
        if (t || r) hunks.push({ removed: t, added: r });
      }
    }
  } else if (typeof obj.Target === "string" || typeof obj.Replacement === "string") {
    hunks.push({
      removed: typeof obj.Target === "string" ? obj.Target : undefined,
      added: typeof obj.Replacement === "string" ? obj.Replacement : undefined,
    });
  } else if (typeof obj.old_string === "string" || typeof obj.new_string === "string") {
    // Claude Code Edit tool
    hunks.push({
      removed: typeof obj.old_string === "string" ? obj.old_string : undefined,
      added: typeof obj.new_string === "string" ? obj.new_string : undefined,
    });
  } else if (Array.isArray(obj.edits)) {
    // Claude Code MultiEdit
    for (const ed of obj.edits) {
      if (ed && typeof ed === "object") {
        const e = ed as Record<string, unknown>;
        const o = typeof e.old_string === "string" ? e.old_string : undefined;
        const n = typeof e.new_string === "string" ? e.new_string : undefined;
        if (o || n) hunks.push({ removed: o, added: n });
      }
    }
  } else if (typeof obj.Content === "string" || typeof obj.content === "string") {
    // write_file / Write
    const content =
      typeof obj.Content === "string"
        ? obj.Content
        : (obj.content as string);
    if (content) {
      hunks.push({
        added: content.length > 4000 ? `${content.slice(0, 4000)}\n…(truncated)` : content,
      });
    }
  }

  return [{ path, action, hunks }];
}

/**
 * Infer the most likely actual project directory from touched files
 * (especially useful when a session started in an empty workspace like MiHome
 * but actually edited files in /Users/sy/Code/cli-session-hub).
 */
export function inferProjectRoot(
  touchedFiles: TouchedFile[],
  workspacePath: string | null
): string | null {
  const codePaths = touchedFiles
    .filter((f) => f.exists && isAbsolutePath(f.path))
    .map((f) => f.path)
    .filter((p) => !normalizePathForCompare(p).includes("/.gemini/antigravity/brain/"));

  if (codePaths.length === 0) return workspacePath;

  const isWin = codePaths.some((p) => /^[A-Za-z]:[\\/]/.test(p) || p.includes("\\"));
  const sep = isWin ? "\\" : "/";
  const split = codePaths.map((p) => p.replace(/\\/g, "/").split("/").slice(0, -1));
  let prefix = split[0];
  for (let i = 1; i < split.length; i++) {
    let j = 0;
    while (
      j < prefix.length &&
      j < split[i].length &&
      (isWin
        ? prefix[j].toLowerCase() === split[i][j].toLowerCase()
        : prefix[j] === split[i][j])
    ) {
      j++;
    }
    prefix = prefix.slice(0, j);
  }
  const candidate = prefix.join(sep);
  // Require enough segments so we don't collapse to `/` or `C:\` / `/Users`
  const minSegments = isWin ? 3 : 4;
  if (prefix.length >= minSegments && candidate) {
    return candidate;
  }
  return workspacePath;
}

/**
 * Group messages into user-initiated turns and extract each turn's file changes & diffs.
 */
export function analyzeConversationTurns(
  messages: SessionMessage[],
  projectRoot: string | null
): ConversationTurn[] {
  const turns: ConversationTurn[] = [];
  let current: {
    turnNumber: number;
    startIndex: number;
    endIndex: number;
    userPrompt: string;
    timestamp: number | null;
    changeMap: Map<string, TurnFileChange>;
  } | null = null;

  const flush = () => {
    if (!current) return;
    const changes = Array.from(current.changeMap.values()).sort((a, b) => {
      const order: Record<FileChangeAction, number> = {
        create: 0,
        edit: 1,
        delete: 2,
        read: 3,
      };
      return (
        order[a.action] - order[b.action] ||
        a.displayName.localeCompare(b.displayName)
      );
    });
    const editCount = changes.filter((c) => c.action !== "read").length;
    turns.push({
      turnNumber: current.turnNumber,
      startIndex: current.startIndex,
      endIndex: current.endIndex,
      userPrompt: current.userPrompt,
      timestamp: current.timestamp,
      changes,
      editCount,
    });
  };

  messages.forEach((msg, idx) => {
    if (msg.role === "user") {
      const rawPrompt = msg.blocks
        .filter((b): b is Extract<ContentBlock, { type: "text" }> => b.type === "text")
        .map((b) => b.text.trim())
        .filter(Boolean)
        .join("\n");
      const prompt = stripAttachedFilesHeader(rawPrompt);
      if (prompt) {
        flush();
        current = {
          turnNumber: turns.length + 1,
          startIndex: idx,
          endIndex: idx,
          userPrompt: prompt,
          timestamp: msg.timestamp,
          changeMap: new Map(),
        };
        return;
      }
    }

    if (!current) {
      const hasContent = msg.blocks.some(
        (b) =>
          b.type === "tool_call" ||
          (b.type === "text" && b.text.trim().length > 0)
      );
      if (!hasContent) return;
      const preview =
        msg.blocks
          .filter((b): b is Extract<ContentBlock, { type: "text" }> => b.type === "text")
          .map((b) => b.text.trim())
          .filter(Boolean)
          .join("\n") || "Session";
      current = {
        turnNumber: turns.length + 1,
        startIndex: idx,
        endIndex: idx,
        userPrompt: preview,
        timestamp: msg.timestamp,
        changeMap: new Map(),
      };
    }
    current.endIndex = idx;

    for (const block of msg.blocks) {
      if (block.type === "tool_call") {
        const items = extractToolChanges(block.name, block.arguments, projectRoot);
        for (const item of items) {
          const existing = current.changeMap.get(item.path);
          if (existing) {
            existing.action = mergeAction(existing.action, item.action);
            existing.touchCount += 1;
            existing.hunks.push(...item.hunks);
          } else {
            current.changeMap.set(item.path, {
              path: item.path,
              displayName: relativeToRoot(item.path, projectRoot),
              action: item.action,
              hunks: [...item.hunks],
              touchCount: 1,
            });
          }
        }
      } else if (block.type === "text" && msg.role === "assistant") {
        // Also pick up file:// links referenced in Assistant summary text if not already tracked
        const fileLinkRe = /file:\/\/(\/[^\s)"'<>#]+)/g;
        let m: RegExpExecArray | null;
        while ((m = fileLinkRe.exec(block.text)) !== null) {
          let raw = stripFileUriPrefix(`file://${m[1]}`);
          raw = raw.replace(/:(\d+)(?:-\d+)?$/, "");
          if (!raw || normalizePathForCompare(raw).includes("/.gemini/antigravity/brain/")) continue;
          if (!current.changeMap.has(raw)) {
            current.changeMap.set(raw, {
              path: raw,
              displayName: relativeToRoot(raw, projectRoot),
              action: "read",
              hunks: [],
              touchCount: 1,
            });
          }
        }
      }
    }
  });

  flush();
  return turns;
}
