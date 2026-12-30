export interface FoldRange {
  startLine: number; // 0-based inclusive
  endLine: number; // 0-based inclusive (> startLine)
  kind: "brace" | "indent" | "markdown" | "comment" | "tag";
}

export interface PreviewMatch {
  lineIndex: number; // 0-based
  start: number; // 0-based char offset in raw line
  end: number; // exclusive char offset in raw line
  globalIndex: number;
}

export interface PlainTextSegment {
  text: string;
  isMatch: boolean;
  isActive: boolean;
}

const BRACE_EXTS = new Set([
  "ts",
  "tsx",
  "js",
  "jsx",
  "mjs",
  "cjs",
  "rs",
  "go",
  "java",
  "kt",
  "kts",
  "c",
  "cc",
  "cpp",
  "cxx",
  "h",
  "hpp",
  "cs",
  "swift",
  "css",
  "scss",
  "less",
  "json",
  "jsonc",
  "php",
  "dart",
  "zig",
  "scala",
  "groovy",
  "gradle",
  "proto",
]);

const JSX_EXTS = new Set(["tsx", "jsx"]);

const TAG_EXTS = new Set(["html", "htm", "xml", "svg", "vue", "svelte"]);

const MARKDOWN_EXTS = new Set(["md", "mdx", "markdown"]);

const SECTION_EXTS = new Set(["toml", "ini", "cfg", "conf"]);

const VOID_HTML_TAGS = new Set([
  "area",
  "base",
  "br",
  "col",
  "embed",
  "hr",
  "img",
  "input",
  "link",
  "meta",
  "param",
  "source",
  "track",
  "wbr",
]);

function addRange(
  map: Map<number, FoldRange>,
  startLine: number,
  endLine: number,
  kind: FoldRange["kind"]
) {
  if (endLine <= startLine) return;
  const existing = map.get(startLine);
  if (!existing || endLine > existing.endLine) {
    map.set(startLine, { startLine, endLine, kind });
  }
}

function getIndent(line: string): number {
  let width = 0;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === " ") width += 1;
    else if (ch === "\t") width += 4;
    else break;
  }
  return width;
}

function computeMarkdownFolds(lines: string[]): Map<number, FoldRange> {
  const ranges = new Map<number, FoldRange>();
  const headings: { line: number; level: number }[] = [];
  let fenceStart: number | null = null;
  let fenceMarker = "";

  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trimStart();
    const fenceMatch = trimmed.match(/^(`{3,}|~{3,})/);
    if (fenceMatch) {
      const marker = fenceMatch[1][0];
      if (fenceStart === null) {
        fenceStart = i;
        fenceMarker = marker;
      } else if (marker === fenceMarker) {
        addRange(ranges, fenceStart, i, "markdown");
        fenceStart = null;
        fenceMarker = "";
      }
      continue;
    }

    if (fenceStart !== null) continue;

    const hMatch = trimmed.match(/^(#{1,6})\s+/);
    if (hMatch) {
      headings.push({ line: i, level: hMatch[1].length });
    }
  }

  for (let idx = 0; idx < headings.length; idx++) {
    const cur = headings[idx];
    let endLine = lines.length - 1;
    for (let nextIdx = idx + 1; nextIdx < headings.length; nextIdx++) {
      if (headings[nextIdx].level <= cur.level) {
        endLine = headings[nextIdx].line - 1;
        break;
      }
    }
    while (endLine > cur.line && lines[endLine].trim() === "") {
      endLine--;
    }
    if (endLine > cur.line) {
      addRange(ranges, cur.line, endLine, "markdown");
    }
  }

  return ranges;
}

function computeSectionFolds(lines: string[]): Map<number, FoldRange> {
  const ranges = new Map<number, FoldRange>();
  const sections: number[] = [];

  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (/^\[[^\]]+\]\s*(#.*)?$/.test(trimmed)) {
      sections.push(i);
    }
  }

  for (let idx = 0; idx < sections.length; idx++) {
    const start = sections[idx];
    let end =
      idx + 1 < sections.length ? sections[idx + 1] - 1 : lines.length - 1;
    while (end > start && lines[end].trim() === "") {
      end--;
    }
    if (end > start) {
      addRange(ranges, start, end, "indent");
    }
  }

  return ranges;
}

function computeBraceAndCommentFolds(
  lines: string[],
  ranges: Map<number, FoldRange>
) {
  const stack: { ch: string; line: number }[] = [];
  let inBlockComment = false;
  let blockCommentStart = -1;
  let inTemplateString = false;

  const matchingOpen: Record<string, string> = {
    "}": "{",
    "]": "[",
    ")": "(",
  };

  for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
    const line = lines[lineIdx];
    let inSingle = false;
    let inDouble = false;

    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      const next = i + 1 < line.length ? line[i + 1] : "";

      if (inBlockComment) {
        if (ch === "*" && next === "/") {
          inBlockComment = false;
          if (blockCommentStart >= 0 && lineIdx > blockCommentStart) {
            addRange(ranges, blockCommentStart, lineIdx, "comment");
          }
          blockCommentStart = -1;
          i++;
        }
        continue;
      }

      if (inSingle) {
        if (ch === "\\") {
          i++;
        } else if (ch === "'") {
          inSingle = false;
        }
        continue;
      }

      if (inDouble) {
        if (ch === "\\") {
          i++;
        } else if (ch === '"') {
          inDouble = false;
        }
        continue;
      }

      if (inTemplateString) {
        if (ch === "\\") {
          i++;
        } else if (ch === "`") {
          inTemplateString = false;
        }
        continue;
      }

      if (ch === "/" && next === "/") {
        break;
      }
      if (ch === "/" && next === "*") {
        inBlockComment = true;
        blockCommentStart = lineIdx;
        i++;
        continue;
      }
      if (ch === "'") {
        inSingle = true;
        continue;
      }
      if (ch === '"') {
        inDouble = true;
        continue;
      }
      if (ch === "`") {
        inTemplateString = true;
        continue;
      }

      if (ch === "{" || ch === "[" || ch === "(") {
        stack.push({ ch, line: lineIdx });
      } else if (ch === "}" || ch === "]" || ch === ")") {
        const expected = matchingOpen[ch];
        for (let s = stack.length - 1; s >= 0; s--) {
          if (stack[s].ch === expected) {
            const open = stack[s];
            stack.splice(s);
            if (lineIdx > open.line) {
              addRange(ranges, open.line, lineIdx, "brace");
            }
            break;
          }
        }
      }
    }
  }
}

function computeTagFolds(
  lines: string[],
  ranges: Map<number, FoldRange>,
  onlyWhenUnoccupied: boolean
) {
  const stack: { tag: string; line: number }[] = [];
  let inHtmlComment = false;
  let commentStart = -1;

  for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
    const line = lines[lineIdx];

    if (inHtmlComment) {
      const endPos = line.indexOf("-->");
      if (endPos !== -1) {
        inHtmlComment = false;
        if (commentStart >= 0 && lineIdx > commentStart) {
          addRange(ranges, commentStart, lineIdx, "comment");
        }
        commentStart = -1;
      }
      continue;
    }

    const commentOpen = line.indexOf("<!--");
    if (commentOpen !== -1 && line.indexOf("-->", commentOpen + 4) === -1) {
      inHtmlComment = true;
      commentStart = lineIdx;
      continue;
    }

    const tagRegex = /<\/?([A-Za-z][A-Za-z0-9_.:-]*)(?:\s[^<>]*)?(\/?)>/g;
    let m: RegExpExecArray | null;
    while ((m = tagRegex.exec(line)) !== null) {
      const full = m[0];
      const tagName = m[1];
      const selfClose = m[2] === "/";
      const isClose = full.startsWith("</");

      if (selfClose) continue;
      if (VOID_HTML_TAGS.has(tagName.toLowerCase())) continue;

      if (!isClose) {
        stack.push({ tag: tagName, line: lineIdx });
      } else {
        for (let s = stack.length - 1; s >= 0; s--) {
          if (stack[s].tag === tagName) {
            const open = stack[s];
            stack.splice(s);
            if (lineIdx > open.line) {
              if (!onlyWhenUnoccupied || !ranges.has(open.line)) {
                addRange(ranges, open.line, lineIdx, "tag");
              }
            }
            break;
          }
        }
      }
    }
  }
}

function computeIndentFolds(lines: string[]): Map<number, FoldRange> {
  const ranges = new Map<number, FoldRange>();
  const nonEmpty: { line: number; indent: number }[] = [];

  for (let i = 0; i < lines.length; i++) {
    if (lines[i].trim().length > 0) {
      nonEmpty.push({ line: i, indent: getIndent(lines[i]) });
    }
  }

  for (let idx = 0; idx < nonEmpty.length - 1; idx++) {
    const cur = nonEmpty[idx];
    const next = nonEmpty[idx + 1];
    if (next.indent <= cur.indent) continue;

    let endLine = next.line;
    for (let j = idx + 2; j < nonEmpty.length; j++) {
      if (nonEmpty[j].indent <= cur.indent) {
        break;
      }
      endLine = nonEmpty[j].line;
    }

    if (endLine > cur.line) {
      addRange(ranges, cur.line, endLine, "indent");
    }
  }

  return ranges;
}

/**
 * Compute foldable regions for a source file based on language extension,
 * with automatic indentation fallback for scripts/configs/unknown file types.
 */
export function computeFoldRanges(
  lines: string[],
  extension: string
): Map<number, FoldRange> {
  const ext = extension.toLowerCase();
  if (lines.length < 2) return new Map();

  if (MARKDOWN_EXTS.has(ext)) {
    return computeMarkdownFolds(lines);
  }

  if (SECTION_EXTS.has(ext)) {
    const sectionRanges = computeSectionFolds(lines);
    const braceRanges = new Map<number, FoldRange>();
    computeBraceAndCommentFolds(lines, braceRanges);
    for (const [k, v] of braceRanges) {
      if (!sectionRanges.has(k)) sectionRanges.set(k, v);
    }
    return sectionRanges;
  }

  if (TAG_EXTS.has(ext)) {
    const ranges = new Map<number, FoldRange>();
    computeTagFolds(lines, ranges, false);
    computeBraceAndCommentFolds(lines, ranges);
    return ranges;
  }

  if (BRACE_EXTS.has(ext)) {
    const ranges = new Map<number, FoldRange>();
    computeBraceAndCommentFolds(lines, ranges);
    if (JSX_EXTS.has(ext)) {
      computeTagFolds(lines, ranges, true);
    }
    return ranges;
  }

  // Indentation-based languages (Python, YAML, Shell, Ruby, Makefile, etc.) and fallback
  return computeIndentFolds(lines);
}

/**
 * Compute the set of 0-based line indices currently hidden by active folds.
 */
export function computeHiddenLineSet(
  foldedStarts: Set<number>,
  foldRanges: Map<number, FoldRange>
): Set<number> {
  const hidden = new Set<number>();
  for (const start of foldedStarts) {
    const range = foldRanges.get(start);
    if (!range) continue;
    for (let l = range.startLine + 1; l <= range.endLine; l++) {
      hidden.add(l);
    }
  }
  return hidden;
}

/**
 * Find any folded range startLines that currently hide `targetLineIndex`.
 */
export function findAncestorFoldStarts(
  targetLineIndex: number,
  foldedStarts: Set<number>,
  foldRanges: Map<number, FoldRange>
): number[] {
  const toUnfold: number[] = [];
  for (const start of foldedStarts) {
    const range = foldRanges.get(start);
    if (range && targetLineIndex > range.startLine && targetLineIndex <= range.endLine) {
      toUnfold.push(start);
    }
  }
  return toUnfold;
}

const MAX_PREVIEW_MATCHES = 5000;

export function findMatchesInLines(
  lines: string[],
  query: string,
  options: { caseSensitive: boolean; useRegex: boolean }
): {
  matches: PreviewMatch[];
  matchesByLine: Map<number, PreviewMatch[]>;
  regexError: boolean;
} {
  const matches: PreviewMatch[] = [];
  const matchesByLine = new Map<number, PreviewMatch[]>();

  if (!query) {
    return { matches, matchesByLine, regexError: false };
  }

  let regex: RegExp;
  try {
    const pattern = options.useRegex
      ? query
      : query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    regex = new RegExp(pattern, options.caseSensitive ? "g" : "gi");
  } catch {
    return { matches, matchesByLine, regexError: true };
  }

  let globalIndex = 0;
  for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
    const line = lines[lineIdx];
    if (!line) continue;
    regex.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = regex.exec(line)) !== null) {
      const matchedText = m[0];
      if (matchedText.length === 0) {
        regex.lastIndex += 1;
        if (regex.lastIndex > line.length) break;
        continue;
      }
      const item: PreviewMatch = {
        lineIndex: lineIdx,
        start: m.index,
        end: m.index + matchedText.length,
        globalIndex: globalIndex++,
      };
      matches.push(item);
      const list = matchesByLine.get(lineIdx);
      if (list) list.push(item);
      else matchesByLine.set(lineIdx, [item]);

      if (matches.length >= MAX_PREVIEW_MATCHES) {
        return { matches, matchesByLine, regexError: false };
      }
    }
  }

  return { matches, matchesByLine, regexError: false };
}

/**
 * Safely wraps plain-text match intervals `[start, end)` inside highlight.js HTML
 * without corrupting HTML tags or HTML entities, closing/reopening `<mark>` across tag boundaries.
 */
export function highlightHtmlWithMatches(
  html: string,
  lineMatches: PreviewMatch[] | undefined,
  activeGlobalIndex: number
): string {
  if (!lineMatches || lineMatches.length === 0 || !html) return html;

  let out = "";
  let i = 0;
  let textPos = 0;
  let matchIdx = 0;
  let activeMarkClass: string | null = null;

  const openMark = (cls: string) => {
    out += `<mark class="${cls}">`;
    activeMarkClass = cls;
  };
  const closeMark = () => {
    out += "</mark>";
    activeMarkClass = null;
  };

  while (i < html.length) {
    // Advance match pointer past any completed matches
    while (matchIdx < lineMatches.length && lineMatches[matchIdx].end <= textPos) {
      if (activeMarkClass !== null) closeMark();
      matchIdx++;
    }

    const ch = html[i];

    // HTML tag: close active mark before tag and reopen after so nesting stays valid
    if (ch === "<") {
      const closeBracket = html.indexOf(">", i);
      if (closeBracket !== -1) {
        const savedCls = activeMarkClass;
        if (savedCls !== null) closeMark();
        out += html.slice(i, closeBracket + 1);
        if (savedCls !== null) openMark(savedCls);
        i = closeBracket + 1;
        continue;
      }
    }

    // Check whether current textPos starts a match
    const curMatch = matchIdx < lineMatches.length ? lineMatches[matchIdx] : null;
    if (curMatch && textPos === curMatch.start && activeMarkClass === null) {
      const cls =
        curMatch.globalIndex === activeGlobalIndex
          ? "preview-find-match-active"
          : "preview-find-match";
      openMark(cls);
    }

    // HTML entity counts as 1 plain-text character
    if (ch === "&") {
      const semi = html.indexOf(";", i + 1);
      if (semi !== -1 && semi - i <= 10 && /^&[#a-zA-Z0-9]+;$/.test(html.slice(i, semi + 1))) {
        out += html.slice(i, semi + 1);
        i = semi + 1;
        textPos += 1;
        if (curMatch && textPos >= curMatch.end && activeMarkClass !== null) {
          closeMark();
          matchIdx++;
        }
        continue;
      }
    }

    out += ch;
    i += 1;
    textPos += 1;

    if (curMatch && textPos >= curMatch.end && activeMarkClass !== null) {
      closeMark();
      matchIdx++;
    }
  }

  if (activeMarkClass !== null) {
    closeMark();
  }

  return out;
}

export function splitPlainLineWithMatches(
  rawLine: string,
  lineMatches: PreviewMatch[] | undefined,
  activeGlobalIndex: number
): PlainTextSegment[] {
  if (!lineMatches || lineMatches.length === 0) {
    return [{ text: rawLine, isMatch: false, isActive: false }];
  }
  const segments: PlainTextSegment[] = [];
  let cursor = 0;
  for (const m of lineMatches) {
    if (m.start > cursor) {
      segments.push({
        text: rawLine.slice(cursor, m.start),
        isMatch: false,
        isActive: false,
      });
    }
    segments.push({
      text: rawLine.slice(m.start, m.end),
      isMatch: true,
      isActive: m.globalIndex === activeGlobalIndex,
    });
    cursor = m.end;
  }
  if (cursor < rawLine.length) {
    segments.push({
      text: rawLine.slice(cursor),
      isMatch: false,
      isActive: false,
    });
  }
  return segments;
}

export interface InlineDiffRow {
  kind: "context" | "added" | "removed";
  oldLineNumber: number | null;
  newLineNumber: number | null;
  text: string;
  highlightedHtml: string | null;
}

export interface InlineDiffResult {
  rows: InlineDiffRow[];
  hunkStartIndices: number[];
  additions: number;
  deletions: number;
}

const HUNK_HEADER_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

/**
 * Merge a unified git diff (from `git diff HEAD -- <file>`) with the current file's
 * lines & syntax-highlighted HTML into a flat virtualizable row list.
 */
export function buildInlineDiffRows(
  sourceLines: string[],
  highlightedLines: string[] | null,
  unifiedDiff: string,
  isUntracked: boolean
): InlineDiffResult {
  if (isUntracked) {
    const rows: InlineDiffRow[] = sourceLines.map((text, idx) => ({
      kind: "added",
      oldLineNumber: null,
      newLineNumber: idx + 1,
      text,
      highlightedHtml: highlightedLines ? highlightedLines[idx] ?? null : null,
    }));
    return {
      rows,
      hunkStartIndices: rows.length > 0 ? [0] : [],
      additions: rows.length,
      deletions: 0,
    };
  }

  const diffLines = unifiedDiff.replace(/\r\n/g, "\n").split("\n");
  const hunks: Array<{
    oldStart: number;
    oldCount: number;
    newStart: number;
    newCount: number;
    body: string[];
  }> = [];

  let currentHunk: (typeof hunks)[number] | null = null;
  for (const line of diffLines) {
    const m = HUNK_HEADER_RE.exec(line);
    if (m) {
      currentHunk = {
        oldStart: Number(m[1]),
        oldCount: m[2] !== undefined ? Number(m[2]) : 1,
        newStart: Number(m[3]),
        newCount: m[4] !== undefined ? Number(m[4]) : 1,
        body: [],
      };
      hunks.push(currentHunk);
      continue;
    }
    if (!currentHunk) continue;
    if (line.startsWith("\\")) {
      // "\ No newline at end of file"
      continue;
    }
    if (line.startsWith(" ") || line.startsWith("+") || line.startsWith("-")) {
      currentHunk.body.push(line);
    }
  }

  if (hunks.length === 0) {
    return { rows: [], hunkStartIndices: [], additions: 0, deletions: 0 };
  }

  const rows: InlineDiffRow[] = [];
  let curOld = 1;
  let curNew = 1;
  let additions = 0;
  let deletions = 0;

  for (const hunk of hunks) {
    const emitUntilNew =
      hunk.newCount === 0 ? hunk.newStart : Math.max(0, hunk.newStart - 1);
    while (curNew <= emitUntilNew && curNew <= sourceLines.length) {
      const idx0 = curNew - 1;
      rows.push({
        kind: "context",
        oldLineNumber: curOld,
        newLineNumber: curNew,
        text: sourceLines[idx0] ?? "",
        highlightedHtml: highlightedLines ? highlightedLines[idx0] ?? null : null,
      });
      curOld += 1;
      curNew += 1;
    }

    if (hunk.oldStart > 0 && curOld < hunk.oldStart) {
      curOld = hunk.oldStart;
    }

    for (const line of hunk.body) {
      const prefix = line[0];
      const payload = line.slice(1);
      if (prefix === " ") {
        const idx0 = curNew - 1;
        const hasSource = idx0 >= 0 && idx0 < sourceLines.length;
        rows.push({
          kind: "context",
          oldLineNumber: curOld,
          newLineNumber: curNew,
          text: hasSource ? sourceLines[idx0] : payload,
          highlightedHtml:
            hasSource && highlightedLines ? highlightedLines[idx0] ?? null : null,
        });
        curOld += 1;
        curNew += 1;
      } else if (prefix === "-") {
        rows.push({
          kind: "removed",
          oldLineNumber: curOld,
          newLineNumber: null,
          text: payload,
          highlightedHtml: null,
        });
        curOld += 1;
        deletions += 1;
      } else if (prefix === "+") {
        const idx0 = curNew - 1;
        const hasSource = idx0 >= 0 && idx0 < sourceLines.length;
        rows.push({
          kind: "added",
          oldLineNumber: null,
          newLineNumber: curNew,
          text: hasSource ? sourceLines[idx0] : payload,
          highlightedHtml:
            hasSource && highlightedLines ? highlightedLines[idx0] ?? null : null,
        });
        curNew += 1;
        additions += 1;
      }
    }
  }

  while (curNew <= sourceLines.length) {
    const idx0 = curNew - 1;
    rows.push({
      kind: "context",
      oldLineNumber: curOld,
      newLineNumber: curNew,
      text: sourceLines[idx0] ?? "",
      highlightedHtml: highlightedLines ? highlightedLines[idx0] ?? null : null,
    });
    curOld += 1;
    curNew += 1;
  }

  const hunkStartIndices: number[] = [];
  for (let i = 0; i < rows.length; i++) {
    if (rows[i].kind !== "context" && (i === 0 || rows[i - 1].kind === "context")) {
      hunkStartIndices.push(i);
    }
  }

  return { rows, hunkStartIndices, additions, deletions };
}

/**
 * Split single-pass highlight.js HTML into per-line balanced HTML strings,
 * closing open <span> tags at line end and reopening them on the next line.
 */
export function splitHighlightedHtmlByLine(html: string): string[] {
  const rawLines = html.split("\n");
  const result: string[] = new Array(rawLines.length);
  const openTags: string[] = [];
  const tagRegex = /<\/?span\b[^>]*>/g;

  for (let i = 0; i < rawLines.length; i++) {
    const line = rawLines[i];
    const prefix = openTags.join("");
    tagRegex.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = tagRegex.exec(line)) !== null) {
      if (m[0].startsWith("</")) {
        openTags.pop();
      } else {
        openTags.push(m[0]);
      }
    }
    const suffix = openTags.length > 0 ? "</span>".repeat(openTags.length) : "";
    result[i] = prefix + line + suffix;
  }

  return result;
}
