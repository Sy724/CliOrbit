import type { FileAttachment } from "../types";

const ATTACHED_OPEN = "<attached_files>";
const ATTACHED_CLOSE = "</attached_files>";
const ATTACHED_BLOCK_RE = /<attached_files>([\s\S]*?)<\/attached_files>/g;

const IMAGE_EXTS = new Set([
  "png",
  "jpg",
  "jpeg",
  "webp",
  "gif",
  "bmp",
  "ico",
  "svg",
  "avif",
]);

export function isImageFileName(nameOrPath: string): boolean {
  const clean = nameOrPath.split(/[?#]/)[0] ?? nameOrPath;
  const dot = clean.lastIndexOf(".");
  if (dot < 0) return false;
  return IMAGE_EXTS.has(clean.slice(dot + 1).toLowerCase());
}

export function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function buildPromptWithAttachments(
  text: string,
  attachments: FileAttachment[]
): string {
  const trimmed = text.trim();
  if (!attachments || attachments.length === 0) return trimmed;
  const seen = new Set<string>();
  const lines: string[] = [];
  for (const att of attachments) {
    const p = att.path.trim();
    if (!p || seen.has(p)) continue;
    seen.add(p);
    lines.push(`- ${p}`);
  }
  if (lines.length === 0) return trimmed;
  const header = `${ATTACHED_OPEN}\n${lines.join("\n")}\n${ATTACHED_CLOSE}`;
  return trimmed ? `${header}\n\n${trimmed}` : header;
}

export function parsePromptAttachments(raw: string): {
  paths: string[];
  text: string;
} {
  if (!raw || !raw.includes(ATTACHED_OPEN)) {
    return { paths: [], text: raw };
  }
  const seen = new Set<string>();
  const paths: string[] = [];

  const text = raw
    .replace(ATTACHED_BLOCK_RE, (_full, inner: string) => {
      for (const rawLine of inner.split(/\r?\n/)) {
        const trimmed = rawLine.trim();
        if (!trimmed) continue;
        const p = trimmed.replace(/^[-*]\s+/, "").trim();
        if (p && !seen.has(p)) {
          seen.add(p);
          paths.push(p);
        }
      }
      return "";
    })
    .replace(/^\s*\n+/, "")
    .trim();

  return { paths, text };
}

export function stripAttachedFilesHeader(raw: string): string {
  const parsed = parsePromptAttachments(raw);
  return parsed.text || raw;
}
