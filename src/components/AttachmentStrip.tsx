import { memo, useEffect, useState } from "react";
import { FileCode2, Image as ImageIcon, X } from "lucide-react";
import { api } from "../api";
import { useI18n } from "../i18n";
import { pathBasename } from "../utils/path";
import { formatFileSize, isImageFileName } from "../utils/attachments";
import { fileIconColor } from "./FileTree";
import type { FilePreviewTarget } from "./MarkdownRenderer";
import type { FileAttachment } from "../types";

// Module-level cache so virtualized scroll never re-queries IPC for the same history paths
const metaCache = new Map<string, FileAttachment | null>();

interface ComposerAttachmentListProps {
  attachments: FileAttachment[];
  onRemove: (path: string) => void;
  onOpenFile?: (target: FilePreviewTarget) => void;
  disabled?: boolean;
}

export const ComposerAttachmentList = memo(function ComposerAttachmentList({
  attachments,
  onRemove,
  onOpenFile,
  disabled = false,
}: ComposerAttachmentListProps) {
  const { t } = useI18n();
  if (attachments.length === 0) return null;

  return (
    <div className="mb-2 flex max-h-28 flex-wrap items-center gap-1.5 overflow-y-auto pb-1">
      {attachments.map((att) => {
        const sizeLabel = formatFileSize(att.size);
        const canPreview = Boolean(onOpenFile);
        return (
          <div
            key={att.path}
            title={att.path}
            className="group/att flex max-w-[220px] items-center gap-2 rounded-lg border border-zinc-700/75 bg-zinc-950/75 py-1 pl-1.5 pr-1 text-caption transition hover:border-zinc-600"
          >
            <button
              type="button"
              disabled={!canPreview}
              onClick={() => onOpenFile?.({ path: att.path })}
              className={`flex min-w-0 flex-1 items-center gap-2 text-left ${
                canPreview ? "cursor-pointer" : "cursor-default"
              }`}
            >
              {att.isImage && att.previewDataUrl ? (
                <img
                  src={att.previewDataUrl}
                  alt={att.name}
                  className="h-7 w-7 shrink-0 rounded object-cover ring-1 ring-white/10"
                />
              ) : att.isImage ? (
                <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded bg-zinc-800/90 text-sky-400">
                  <ImageIcon className="h-3.5 w-3.5" />
                </span>
              ) : (
                <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded bg-zinc-800/90">
                  <FileCode2 className={`h-3.5 w-3.5 ${fileIconColor(att.name)}`} />
                </span>
              )}
              <div className="min-w-0 flex-1 leading-tight">
                <div className="truncate font-mono text-caption text-zinc-200">
                  {att.name}
                </div>
                {sizeLabel && (
                  <div className="text-micro text-zinc-500">{sizeLabel}</div>
                )}
              </div>
            </button>
            <button
              type="button"
              disabled={disabled}
              onClick={() => onRemove(att.path)}
              title={t("attachment.removeTooltip")}
              className="flex h-5 w-5 shrink-0 items-center justify-center rounded text-zinc-500 transition hover:bg-zinc-800 hover:text-zinc-100 disabled:opacity-40"
            >
              <X className="h-3 w-3" />
            </button>
          </div>
        );
      })}
    </div>
  );
});

interface MessageAttachmentListProps {
  paths: string[];
  onOpenFile?: (target: FilePreviewTarget) => void;
}

export const MessageAttachmentList = memo(function MessageAttachmentList({
  paths,
  onOpenFile,
}: MessageAttachmentListProps) {
  const { t } = useI18n();
  const [metaMap, setMetaMap] = useState<Record<string, FileAttachment | null>>(
    () => {
      const initial: Record<string, FileAttachment | null> = {};
      for (const p of paths) {
        if (metaCache.has(p)) {
          initial[p] = metaCache.get(p) ?? null;
        }
      }
      return initial;
    }
  );

  const key = paths.join("\n");

  useEffect(() => {
    const missing = paths.filter((p) => !metaCache.has(p));
    if (missing.length === 0) {
      setMetaMap((prev) => {
        let changed = false;
        const next = { ...prev };
        for (const p of paths) {
          const cached = metaCache.get(p) ?? null;
          if (next[p] !== cached) {
            next[p] = cached;
            changed = true;
          }
        }
        return changed ? next : prev;
      });
      return;
    }

    let cancelled = false;
    api
      .inspectAttachmentPaths(missing)
      .then((found) => {
        const foundByPath = new Map(found.map((item) => [item.path, item]));
        for (const p of missing) {
          metaCache.set(p, foundByPath.get(p) ?? null);
        }
        if (cancelled) return;
        const next: Record<string, FileAttachment | null> = {};
        for (const p of paths) {
          next[p] = metaCache.get(p) ?? null;
        }
        setMetaMap(next);
      })
      .catch(() => {
        // leave uncached so retry is possible later
      });

    return () => {
      cancelled = true;
    };
  }, [key]);

  if (paths.length === 0) return null;

  return (
    <div className="mb-2 flex flex-wrap items-center gap-1.5">
      {paths.map((p) => {
        const resolved = metaMap[p];
        const isChecked = p in metaMap;
        const missing = isChecked && resolved === null;
        const name = resolved?.name ?? pathBasename(p);
        const isImage = resolved?.isImage ?? isImageFileName(name);
        const sizeLabel = resolved ? formatFileSize(resolved.size) : "";
        const clickable = Boolean(onOpenFile) && !missing;

        return (
          <button
            key={p}
            type="button"
            disabled={!clickable}
            onClick={(e) => {
              e.stopPropagation();
              if (clickable) onOpenFile?.({ path: p });
            }}
            title={missing ? `${p} (${t("attachment.missing")})` : p}
            className={`flex max-w-[240px] items-center gap-2 rounded-lg border px-2 py-1 text-left text-caption transition ${
              missing
                ? "cursor-not-allowed border-zinc-800/70 bg-zinc-950/35 opacity-55"
                : clickable
                ? "cursor-pointer border-zinc-700/70 bg-zinc-950/55 hover:border-indigo-500/50 hover:bg-zinc-900/80"
                : "cursor-default border-zinc-700/70 bg-zinc-950/55"
            }`}
          >
            {isImage && resolved?.previewDataUrl ? (
              <img
                src={resolved.previewDataUrl}
                alt={name}
                className="h-6 w-6 shrink-0 rounded object-cover ring-1 ring-white/10"
              />
            ) : isImage ? (
              <ImageIcon className="h-3.5 w-3.5 shrink-0 text-sky-400" />
            ) : (
              <FileCode2
                className={`h-3.5 w-3.5 shrink-0 ${fileIconColor(name)}`}
              />
            )}
            <span
              className={`min-w-0 truncate font-mono ${
                missing ? "line-through text-zinc-500" : "text-zinc-200"
              }`}
            >
              {name}
            </span>
            {sizeLabel && !missing && (
              <span className="shrink-0 text-micro text-zinc-500">
                {sizeLabel}
              </span>
            )}
            {missing && (
              <span className="shrink-0 text-micro text-rose-400/90">
                {t("attachment.missingShort")}
              </span>
            )}
          </button>
        );
      })}
    </div>
  );
});
