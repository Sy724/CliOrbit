import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ArrowUp, Loader2, Paperclip, Shield, Slash, Square } from "lucide-react";
import {
  api,
  clampEffortToModel,
  getExecutionModeOptions,
} from "../api";
import { useI18n } from "../i18n";
import { useAttachmentInput } from "../hooks/useAttachmentInput";
import { buildPromptWithAttachments } from "../utils/attachments";
import { isImeComposingKeyEvent } from "../utils/ime";
import { ComposerAttachmentList } from "./AttachmentStrip";
import type { FilePreviewTarget } from "./MarkdownRenderer";
import { ModelEffortPicker } from "./ModelEffortPicker";
import { SelectField } from "./SelectField";
import { Tooltip } from "./Tooltip";
import type {
  CliModelOption,
  CliSource,
  ExecutionMode,
  FileAttachment,
  PromptTemplate,
  ReasoningEffort,
} from "../types";

interface ChatComposerProps {
  source: CliSource;
  model: string;
  executionMode: ExecutionMode;
  reasoningEffort: ReasoningEffort;
  promptTemplates: PromptTemplate[];
  isRunning: boolean;
  disabled?: boolean;
  placeholder?: string;
  hasMinimap?: boolean;
  suppressAutoClamp?: boolean;
  /** Sheet docked to the top edge of the composer card (e.g. permission / question prompts). */
  topSlot?: ReactNode;
  onChangeModel: (model: string) => void;
  onChangeMode: (mode: ExecutionMode) => void;
  onChangeEffort: (effort: ReasoningEffort) => void;
  onSend: (prompt: string, attachments?: FileAttachment[]) => void;
  onCancel: () => void;
  onOpenFile?: (target: FilePreviewTarget) => void;
  onNotify?: (msg: string) => void;
}

export function ChatComposer({
  source,
  model,
  executionMode,
  reasoningEffort,
  promptTemplates,
  isRunning,
  disabled,
  placeholder,
  hasMinimap = false,
  suppressAutoClamp = false,
  topSlot,
  onChangeModel,
  onChangeMode,
  onChangeEffort,
  onSend,
  onCancel,
  onOpenFile,
  onNotify,
}: ChatComposerProps) {
  const { locale, t } = useI18n();
  const [text, setText] = useState("");
  const [slashIndex, setSlashIndex] = useState(0);
  const [modelsState, setModelsState] = useState<{
    source: CliSource | null;
    list: CliModelOption[];
  }>({ source: null, list: [] });
  const models = useMemo(
    () => (modelsState.source === source ? modelsState.list : []),
    [modelsState, source]
  );
  const composingRef = useRef(false);
  const lastCompositionEndRef = useRef(0);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const composerCardRef = useRef<HTMLDivElement>(null);
  const {
    attachments,
    isDraggingOver,
    uploading,
    pickFiles,
    handlePaste,
    removeAttachment,
    clearAttachments,
    dragHandlers,
  } = useAttachmentInput({
    containerRef: composerCardRef,
    enabled: !isRunning && !disabled,
    onNotify,
  });

  const DEFAULT_HEIGHT = 64;
  const MIN_HEIGHT = 48;
  const MAX_HEIGHT = 420;
  const [composerHeight, setComposerHeight] = useState<number>(() => {
    try {
      const saved = Number(localStorage.getItem("cliorbit.composerHeight"));
      if (Number.isFinite(saved) && saved >= MIN_HEIGHT && saved <= MAX_HEIGHT) {
        return saved;
      }
    } catch {
      // ignore storage errors
    }
    return DEFAULT_HEIGHT;
  });
  const [draggingHeight, setDraggingHeight] = useState(false);
  const dragStartRef = useRef({ y: 0, h: DEFAULT_HEIGHT });

  useEffect(() => {
    if (!draggingHeight) return;
    const onMove = (e: MouseEvent) => {
      const dy = dragStartRef.current.y - e.clientY;
      const next = Math.round(
        Math.max(MIN_HEIGHT, Math.min(MAX_HEIGHT, dragStartRef.current.h + dy))
      );
      setComposerHeight(next);
    };
    const onUp = () => {
      setDraggingHeight(false);
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
    };
    document.body.style.cursor = "row-resize";
    document.body.style.userSelect = "none";
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
    return () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
    };
  }, [draggingHeight]);

  useEffect(() => {
    if (draggingHeight) return;
    try {
      localStorage.setItem("cliorbit.composerHeight", String(composerHeight));
    } catch {
      // ignore storage errors
    }
  }, [composerHeight, draggingHeight]);

  useEffect(() => {
    let cancelled = false;
    api
      .listCliModels(source)
      .then((list) => {
        if (!cancelled) setModelsState({ source, list });
      })
      .catch(() => {
        if (!cancelled) setModelsState({ source, list: [] });
      });
    return () => {
      cancelled = true;
    };
  }, [source]);

  const modeOptions = useMemo(() => getExecutionModeOptions(locale), [locale]);

  // If switching to a model that doesn't support current effort, clamp to the nearest supported stop
  useEffect(() => {
    if (
      suppressAutoClamp ||
      modelsState.source !== source ||
      modelsState.list.length === 0
    ) {
      return;
    }
    const clamped = clampEffortToModel(
      modelsState.list,
      model,
      reasoningEffort,
      locale
    );
    if (clamped !== reasoningEffort) {
      onChangeEffort(clamped);
    }
  }, [suppressAutoClamp, modelsState, source, model, reasoningEffort, locale, onChangeEffort]);

  const slashQuery = useMemo(() => {
    if (!text.startsWith("/")) return null;
    const after = text.slice(1);
    if (after.includes(" ") || after.includes("\n")) return null;
    return after.toLowerCase();
  }, [text]);

  const matchedTemplates = useMemo(() => {
    if (slashQuery === null) return [];
    return promptTemplates.filter(
      (t) =>
        t.trigger.toLowerCase().includes(slashQuery) ||
        t.title.toLowerCase().includes(slashQuery)
    );
  }, [slashQuery, promptTemplates]);

  const showSlashMenu = slashQuery !== null && matchedTemplates.length > 0;
  const safeIndex = Math.min(slashIndex, Math.max(0, matchedTemplates.length - 1));

  const applyTemplate = (tpl: PromptTemplate) => {
    setText(tpl.content);
    setSlashIndex(0);
    setTimeout(() => {
      const el = textareaRef.current;
      if (!el) return;
      el.focus();
      const placeholder = "{{--}}";
      const idx = tpl.content.indexOf(placeholder);
      if (idx !== -1) {
        el.setSelectionRange(idx, idx + placeholder.length);
      }
    }, 0);
  };

  const submit = () => {
    const trimmed = text.trim();
    if (!trimmed || isRunning || disabled) return;
    const composed = buildPromptWithAttachments(trimmed, attachments);
    onSend(composed, attachments.length > 0 ? attachments : undefined);
    setText("");
    clearAttachments(false);
  };

  return (
    <div
      className={`composer-shell glass-chrome shrink-0 bg-zinc-950/95 pt-1 pb-3.5 ${
        hasMinimap ? "pl-3 pr-6" : "px-6"
      }`}
    >
      <div className="relative mx-auto max-w-4xl">
        {/* Docked interaction sheet: rises from behind the composer card */}
        {topSlot && (
          <div className="absolute inset-x-4 bottom-full z-30">{topSlot}</div>
        )}

        {/* Slash Prompt Palette */}
        {showSlashMenu && !topSlot && (
          <div className="popover-surface absolute right-0 bottom-full left-0 z-30 mb-2 max-h-60 overflow-y-auto rounded-xl border border-zinc-700 bg-zinc-900 p-1.5 shadow-2xl">
            <div className="px-2.5 py-1 text-micro font-medium uppercase tracking-wider text-zinc-500">
              {t("composer.templatesTitle")} ({t("composer.templatesHint")})
            </div>
            {matchedTemplates.map((tpl, idx) => (
              <button
                key={tpl.id}
                type="button"
                onMouseDown={(e) => {
                  e.preventDefault();
                  applyTemplate(tpl);
                }}
                className={`flex w-full items-start gap-2.5 rounded-lg px-2.5 py-2 text-left transition ${
                  idx === safeIndex
                    ? "bg-indigo-500/20 text-zinc-100"
                    : "text-zinc-300 hover:bg-zinc-800"
                }`}
              >
                <span className="shrink-0 rounded bg-zinc-800 px-1.5 py-0.5 font-mono text-caption font-semibold text-indigo-300">
                  /{tpl.trigger}
                </span>
                <div className="min-w-0 flex-1">
                  <div className="text-xs font-medium">{tpl.title}</div>
                  <div className="mt-0.5 truncate text-caption text-zinc-500">
                    {tpl.content}
                  </div>
                </div>
              </button>
            ))}
          </div>
        )}

        <div
          ref={composerCardRef}
          {...dragHandlers}
          className={`composer-card relative rounded-xl border bg-zinc-900/85 p-2.5 transition ${
            isDraggingOver
              ? "border-indigo-400 ring-2 ring-indigo-500/40"
              : "border-zinc-800 focus-within:border-zinc-700"
          }`}
        >
          {isDraggingOver && (
            <div className="pointer-events-none absolute inset-0 z-30 flex items-center justify-center rounded-xl bg-indigo-500/12 text-xs font-medium text-indigo-200 backdrop-blur-[1px]">
              {t("attachment.dropHint")}
            </div>
          )}

          {/* Top vertical resize handle (hidden while an interaction sheet is docked above) */}
          {!topSlot && (
            <div
              role="separator"
              aria-orientation="horizontal"
              title={
                locale === "en"
                  ? "Drag to resize input height (double-click to reset)"
                  : "拖拽调整输入框高度（双击恢复默认）"
              }
              onMouseDown={(e) => {
                e.preventDefault();
                dragStartRef.current = { y: e.clientY, h: composerHeight };
                setDraggingHeight(true);
              }}
              onDoubleClick={() => setComposerHeight(DEFAULT_HEIGHT)}
              className="group absolute -top-1.5 right-3 left-3 z-20 flex h-3 cursor-row-resize items-center justify-center"
            >
              <div
                className={`h-[3px] w-10 rounded-full transition-colors ${
                  draggingHeight
                    ? "bg-indigo-500"
                    : "bg-transparent group-hover:bg-indigo-500/60"
                }`}
              />
            </div>
          )}

          <ComposerAttachmentList
            attachments={attachments}
            onRemove={removeAttachment}
            onOpenFile={onOpenFile}
            disabled={isRunning || disabled}
          />

          <textarea
            ref={textareaRef}
            value={text}
            onPaste={handlePaste}
            onChange={(e) => {
              setText(e.target.value);
              setSlashIndex(0);
            }}
            onCompositionStart={() => {
              composingRef.current = true;
            }}
            onCompositionEnd={() => {
              composingRef.current = false;
              lastCompositionEndRef.current = performance.now();
            }}
            onKeyDown={(e) => {
              const imeActive = isImeComposingKeyEvent(
                e,
                composingRef.current,
                lastCompositionEndRef.current
              );
              if (showSlashMenu) {
                if (e.key === "ArrowDown" && !imeActive) {
                  e.preventDefault();
                  setSlashIndex((i) => (i + 1) % matchedTemplates.length);
                  return;
                }
                if (e.key === "ArrowUp" && !imeActive) {
                  e.preventDefault();
                  setSlashIndex(
                    (i) =>
                      (i - 1 + matchedTemplates.length) %
                      matchedTemplates.length
                  );
                  return;
                }
                if (
                  (e.key === "Enter" || e.key === "Tab") &&
                  !imeActive
                ) {
                  e.preventDefault();
                  applyTemplate(matchedTemplates[safeIndex]);
                  return;
                }
                if (e.key === "Escape" && !imeActive) {
                  e.preventDefault();
                  setText("");
                  return;
                }
              }

              if (e.key === "Enter" && !e.shiftKey && !imeActive) {
                e.preventDefault();
                submit();
              }
            }}
            disabled={isRunning || disabled}
            placeholder={
              placeholder ??
              (isRunning
                ? t("composer.placeholderRunning")
                : t("composer.placeholderReady"))
            }
            style={{ fontSize: "var(--hub-font-size)", height: composerHeight }}
            className="composer-textarea w-full resize-none border-none bg-transparent pr-4 leading-relaxed text-zinc-100 placeholder-zinc-500 outline-none disabled:opacity-60"
          />

          <div className="mt-2 flex flex-wrap items-center justify-between gap-2 text-caption text-zinc-500">
            <div className="flex flex-wrap items-center gap-1.5">
              {/* Execution / Permission Mode Selector */}
              <div className="flex h-7 items-center gap-1 rounded-lg border border-zinc-800 bg-zinc-950/70 px-2">
                <Shield
                  className={`h-3 w-3 shrink-0 ${
                    executionMode === "auto"
                      ? "text-rose-400"
                      : executionMode === "acceptEdits"
                      ? "text-amber-400"
                      : executionMode === "plan"
                      ? "text-sky-400"
                      : "text-zinc-500"
                  }`}
                />
                <SelectField
                  compact
                  value={executionMode}
                  disabled={isRunning}
                  onChange={(e) =>
                    onChangeMode(e.target.value as ExecutionMode)
                  }
                  title={t("composer.modeTooltip")}
                >
                  {modeOptions.map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </SelectField>
              </div>

              {/* Upload / attach files */}
              <Tooltip content={t("attachment.uploadTooltip")} side="top">
                <button
                  type="button"
                  disabled={isRunning || disabled || uploading}
                  onClick={() => void pickFiles()}
                  className="inline-flex h-7 items-center gap-1 rounded-lg border border-zinc-800 bg-zinc-950/70 px-2 text-caption text-zinc-400 transition hover:text-zinc-200 disabled:opacity-50"
                >
                  {uploading ? (
                    <Loader2 className="h-3 w-3 animate-spin" />
                  ) : (
                    <Paperclip className="h-3 w-3" />
                  )}
                  {t("attachment.uploadBtn")}
                </button>
              </Tooltip>

              {/* Slash Template quick trigger */}
              <Tooltip content={t("composer.templatesBtnTooltip")} side="top">
                <button
                  type="button"
                  disabled={isRunning || disabled}
                  onClick={() => {
                    setText("/");
                    setSlashIndex(0);
                    textareaRef.current?.focus();
                  }}
                  className="inline-flex h-7 items-center gap-1 rounded-lg border border-zinc-800 bg-zinc-950/70 px-2 text-caption text-zinc-400 transition hover:text-zinc-200 disabled:opacity-50"
                >
                  <Slash className="h-3 w-3" />
                  {t("composer.templatesBtn")}
                </button>
              </Tooltip>
            </div>

            <div className="ml-auto flex min-w-0 items-center gap-2">
              {/* Unified Model & Reasoning Effort Picker */}
              <ModelEffortPicker
                models={models}
                model={model}
                reasoningEffort={reasoningEffort}
                disabled={isRunning}
                placement="top"
                align="right"
                variant="compact"
                onChangeModel={onChangeModel}
                onChangeEffort={onChangeEffort}
              />

              {isRunning ? (
                <button
                  onClick={onCancel}
                  className="inline-flex h-7 shrink-0 items-center gap-1.5 rounded-full border border-rose-500/40 bg-rose-500/15 px-3 text-xs font-medium text-rose-200 transition hover:bg-rose-500/25"
                >
                  <Square className="h-3 w-3 fill-current" />
                  {t("composer.stop")}
                </button>
              ) : (
                <button
                  onClick={submit}
                  disabled={!text.trim() || disabled}
                  className="inline-flex h-7 shrink-0 items-center gap-1 rounded-full bg-indigo-500 px-3 text-xs font-medium text-white transition hover:bg-indigo-400 disabled:cursor-not-allowed disabled:opacity-40"
                >
                  {disabled ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <ArrowUp className="h-3.5 w-3.5" />
                  )}
                  {t("composer.send")}
                </button>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
