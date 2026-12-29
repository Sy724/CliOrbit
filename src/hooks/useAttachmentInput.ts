import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ClipboardEvent as ReactClipboardEvent,
  type DragEvent as ReactDragEvent,
  type RefObject,
} from "react";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { api } from "../api";
import { useI18n } from "../i18n";
import type { FileAttachment } from "../types";

export const MAX_ATTACHMENTS = 10;
export const MAX_PASTED_FILE_BYTES = 20 * 1024 * 1024;

function extFromMime(mime: string): string {
  const lower = mime.toLowerCase();
  if (lower.includes("png")) return "png";
  if (lower.includes("jpeg") || lower.includes("jpg")) return "jpg";
  if (lower.includes("webp")) return "webp";
  if (lower.includes("gif")) return "gif";
  if (lower.includes("bmp")) return "bmp";
  if (lower.includes("svg")) return "svg";
  if (lower.includes("pdf")) return "pdf";
  if (lower.includes("json")) return "json";
  if (lower.includes("plain")) return "txt";
  return "bin";
}

function isPointInsideElement(
  el: HTMLElement | null,
  physX: number,
  physY: number
): boolean {
  if (!el) return false;
  const dpr = window.devicePixelRatio || 1;
  const lx = physX / dpr;
  const ly = physY / dpr;
  const rect = el.getBoundingClientRect();
  if (lx < rect.left || lx > rect.right || ly < rect.top || ly > rect.bottom) {
    return false;
  }
  const hitEls = document.elementsFromPoint(lx, ly);
  return hitEls.includes(el);
}

interface UseAttachmentInputOptions {
  containerRef: RefObject<HTMLElement | null>;
  enabled?: boolean;
  onNotify?: (msg: string) => void;
}

export function useAttachmentInput({
  containerRef,
  enabled = true,
  onNotify,
}: UseAttachmentInputOptions) {
  const { t } = useI18n();
  const [attachments, setAttachments] = useState<FileAttachment[]>([]);
  const [isDraggingOver, setIsDraggingOver] = useState(false);
  const [uploading, setUploading] = useState(false);
  const attachmentsRef = useRef<FileAttachment[]>(attachments);
  attachmentsRef.current = attachments;
  const enabledRef = useRef(enabled);
  enabledRef.current = enabled;
  const onNotifyRef = useRef(onNotify);
  onNotifyRef.current = onNotify;
  const tRef = useRef(t);
  tRef.current = t;

  const mergeItems = useCallback((incoming: FileAttachment[]) => {
    if (incoming.length === 0) return;
    const prev = attachmentsRef.current;
    const seen = new Set(prev.map((a) => a.path));
    const added: FileAttachment[] = [];
    let skippedLimit = false;
    for (const item of incoming) {
      if (seen.has(item.path)) continue;
      if (prev.length + added.length >= MAX_ATTACHMENTS) {
        skippedLimit = true;
        break;
      }
      seen.add(item.path);
      added.push(item);
    }
    if (added.length > 0) {
      setAttachments((cur) => {
        const curSeen = new Set(cur.map((a) => a.path));
        const next = [...cur];
        for (const item of added) {
          if (next.length >= MAX_ATTACHMENTS) break;
          if (!curSeen.has(item.path)) {
            curSeen.add(item.path);
            next.push(item);
          }
        }
        return next;
      });
    }
    if (skippedLimit) {
      onNotifyRef.current?.(
        tRef.current("attachment.maxCount", { max: MAX_ATTACHMENTS })
      );
    }
  }, []);

  const addPaths = useCallback(
    async (paths: string[]) => {
      if (!enabledRef.current || paths.length === 0) return;
      setUploading(true);
      try {
        const items = await api.inspectAttachmentPaths(paths);
        if (items.length === 0) {
          onNotifyRef.current?.(tRef.current("attachment.skipInvalid"));
          return;
        }
        mergeItems(items);
      } catch (err) {
        onNotifyRef.current?.(String(err));
      } finally {
        setUploading(false);
      }
    },
    [mergeItems]
  );

  const pickFiles = useCallback(async () => {
    if (!enabledRef.current) return;
    try {
      const items = await api.pickFiles();
      if (items.length > 0) {
        mergeItems(items);
      }
    } catch (err) {
      onNotifyRef.current?.(String(err));
    }
  }, [mergeItems]);

  const saveBrowserFiles = useCallback(
    async (files: File[]) => {
      if (!enabledRef.current || files.length === 0) return;
      setUploading(true);
      try {
        const saved: FileAttachment[] = [];
        for (const file of files) {
          if (file.size > MAX_PASTED_FILE_BYTES) {
            onNotifyRef.current?.(
              tRef.current("attachment.maxSize", { max: "20MB" })
            );
            continue;
          }
          const rawName = file.name?.trim();
          const hasUsefulName =
            rawName && rawName.toLowerCase() !== "image.png" && rawName.includes(".");
          const fileName = hasUsefulName
            ? rawName
            : `pasted-${Date.now()}-${Math.random().toString(36).slice(2, 6)}.${extFromMime(
                file.type || ""
              )}`;
          const buf = await file.arrayBuffer();
          const item = await api.savePastedAttachment(
            fileName,
            Array.from(new Uint8Array(buf))
          );
          saved.push(item);
        }
        mergeItems(saved);
      } catch (err) {
        onNotifyRef.current?.(String(err));
      } finally {
        setUploading(false);
      }
    },
    [mergeItems]
  );

  const handlePaste = useCallback(
    (e: ReactClipboardEvent<HTMLElement>) => {
      if (!enabledRef.current) return;
      const dt = e.clipboardData;
      if (!dt) return;
      const files: File[] = [];
      if (dt.items && dt.items.length > 0) {
        for (const item of Array.from(dt.items)) {
          if (item.kind === "file") {
            const f = item.getAsFile();
            if (f) files.push(f);
          }
        }
      } else if (dt.files && dt.files.length > 0) {
        files.push(...Array.from(dt.files));
      }
      if (files.length === 0) return;
      e.preventDefault();
      void saveBrowserFiles(files);
    },
    [saveBrowserFiles]
  );

  const removeAttachment = useCallback((path: string) => {
    const hit = attachmentsRef.current.find((a) => a.path === path);
    setAttachments((cur) => cur.filter((a) => a.path !== path));
    if (hit?.isTemp) {
      void api.deleteTempAttachment(path).catch(() => {});
    }
  }, []);

  const clearAttachments = useCallback((deleteTemps = false) => {
    if (deleteTemps) {
      for (const att of attachmentsRef.current) {
        if (att.isTemp) {
          void api.deleteTempAttachment(att.path).catch(() => {});
        }
      }
    }
    setAttachments([]);
  }, []);

  // Tauri v2 native drag-and-drop listener (provides real local file paths)
  useEffect(() => {
    let unlisten: (() => void) | null = null;
    let disposed = false;

    const attach = async () => {
      try {
        const un = await getCurrentWebview().onDragDropEvent((event) => {
          if (disposed) return;
          if (!enabledRef.current) {
            setIsDraggingOver(false);
            return;
          }
          const payload = event.payload;
          if (payload.type === "enter" || payload.type === "over") {
            const over = isPointInsideElement(
              containerRef.current,
              payload.position.x,
              payload.position.y
            );
            setIsDraggingOver(over);
          } else if (payload.type === "drop") {
            const over = isPointInsideElement(
              containerRef.current,
              payload.position.x,
              payload.position.y
            );
            setIsDraggingOver(false);
            if (over && payload.paths.length > 0) {
              void addPaths(payload.paths);
            }
          } else {
            setIsDraggingOver(false);
          }
        });
        if (disposed) {
          un();
        } else {
          unlisten = un;
        }
      } catch {
        // Non-Tauri browser dev fallback uses HTML5 dragHandlers below
      }
    };
    void attach();

    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [containerRef, addPaths]);

  // HTML5 drag-and-drop fallback (for browser dev preview)
  const dragHandlers = {
    onDragOver: (e: ReactDragEvent<HTMLElement>) => {
      if (!enabledRef.current) return;
      if (e.dataTransfer?.types.includes("Files")) {
        e.preventDefault();
        setIsDraggingOver(true);
      }
    },
    onDragLeave: (e: ReactDragEvent<HTMLElement>) => {
      if (
        !e.currentTarget.contains(e.relatedTarget as Node | null)
      ) {
        setIsDraggingOver(false);
      }
    },
    onDrop: (e: ReactDragEvent<HTMLElement>) => {
      if (!enabledRef.current) return;
      setIsDraggingOver(false);
      const files = Array.from(e.dataTransfer?.files ?? []);
      if (files.length === 0) return;
      e.preventDefault();
      // In Tauri, onDragDropEvent handles real paths; only fall back if File objects carry bytes
      const isTauri = "__TAURI_INTERNALS__" in window;
      if (!isTauri) {
        void saveBrowserFiles(files);
      }
    },
  };

  return {
    attachments,
    isDraggingOver,
    uploading,
    pickFiles,
    addPaths,
    handlePaste,
    removeAttachment,
    clearAttachments,
    dragHandlers,
  };
}
