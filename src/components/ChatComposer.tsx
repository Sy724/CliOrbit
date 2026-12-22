import { useEffect, useMemo, useRef, useState } from "react";
import { ArrowUp, Brain, Cpu, Loader2, Shield, Slash, Square } from "lucide-react";
import {
  api,
  filterEffortOptions,
  getExecutionModeOptions,
} from "../api";
import { useI18n } from "../i18n";
import { isImeComposingKeyEvent } from "../utils/ime";
import { SelectField } from "./SelectField";
import { Tooltip } from "./Tooltip";
import type {
  CliModelOption,
  CliSource,
  ExecutionMode,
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
  onChangeModel: (model: string) => void;
  onChangeMode: (mode: ExecutionMode) => void;
  onChangeEffort: (effort: ReasoningEffort) => void;
  onSend: (prompt: string) => void;
  onCancel: () => void;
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
  onChangeModel,
  onChangeMode,
  onChangeEffort,
  onSend,
  onCancel,
}: ChatComposerProps) {
  const { locale, t } = useI18n();
  const [text, setText] = useState("");
  const [slashIndex, setSlashIndex] = useState(0);
  const [models, setModels] = useState<CliModelOption[]>([]);
  const composingRef = useRef(false);
  const lastCompositionEndRef = useRef(0);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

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
        if (!cancelled) setModels(list);
      })
      .catch(() => {
        if (!cancelled) setModels([]);
      });
    return () => {
      cancelled = true;
    };
  }, [source]);

  const availableEfforts = useMemo(
    () => filterEffortOptions(models, model, locale),
    [models, model, locale]
  );
  const modeOptions = useMemo(() => getExecutionModeOptions(locale), [locale]);

  // If switching to a model that doesn't support current effort (e.g. xhigh on Claude), reset to default
  useEffect(() => {
    if (!availableEfforts.some((o) => o.value === reasoningEffort)) {
      onChangeEffort("default");
    }
  }, [availableEfforts, reasoningEffort, onChangeEffort]);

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
    setTimeout(() => textareaRef.current?.focus(), 0);
  };

  const submit = () => {
    const trimmed = text.trim();
    if (!trimmed || isRunning || disabled) return;
    onSend(trimmed);
    setText("");
  };

  return (
    <div className="glass-chrome shrink-0 bg-zinc-950/95 px-6 pt-1 pb-3.5">
      <div className="relative mx-auto max-w-4xl">
        {/* Slash Prompt Palette */}
        {showSlashMenu && (
          <div className="absolute right-0 bottom-full left-0 z-30 mb-2 max-h-60 overflow-y-auto rounded-xl border border-zinc-700 bg-zinc-900 p-1.5 shadow-2xl">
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

        <div className="composer-card relative rounded-xl border border-zinc-800 bg-zinc-900/85 p-2.5 transition focus-within:border-zinc-700">
          {/* Top vertical resize handle */}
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

          <textarea
            ref={textareaRef}
            value={text}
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
              {/* Model Selector */}
              <div className="flex h-7 max-w-[200px] items-center gap-1 rounded-lg border border-zinc-800 bg-zinc-950/70 px-2">
                <Cpu className="h-3 w-3 shrink-0 text-indigo-400" />
                <SelectField
                  compact
                  value={model}
                  disabled={isRunning}
                  onChange={(e) => onChangeModel(e.target.value)}
                  title={t("composer.modelTooltip")}
                  className="max-w-[165px]"
                >
                  <option value="">{t("common.defaultModel")}</option>
                  {model && !models.some((m) => m.id === model) && (
                    <option value={model}>{model}</option>
                  )}
                  {models.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.label}
                    </option>
                  ))}
                </SelectField>
              </div>

              {/* Reasoning Effort Selector */}
              <div className="flex h-7 items-center gap-1 rounded-lg border border-zinc-800 bg-zinc-950/70 px-2">
                <Brain
                  className={`h-3 w-3 shrink-0 ${
                    reasoningEffort === "xhigh"
                      ? "text-purple-400"
                      : reasoningEffort === "high"
                      ? "text-violet-400"
                      : "text-zinc-400"
                  }`}
                />
                <SelectField
                  compact
                  value={reasoningEffort}
                  disabled={isRunning}
                  onChange={(e) =>
                    onChangeEffort(e.target.value as ReasoningEffort)
                  }
                  title={t("composer.effortTooltip")}
                >
                  {availableEfforts.map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </SelectField>
              </div>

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

            {isRunning ? (
              <button
                onClick={onCancel}
                className="inline-flex items-center gap-1.5 rounded-lg border border-rose-500/40 bg-rose-500/15 px-3 py-1 text-xs font-medium text-rose-200 transition hover:bg-rose-500/25"
              >
                <Square className="h-3 w-3 fill-current" />
                {t("composer.stop")}
              </button>
            ) : (
              <button
                onClick={submit}
                disabled={!text.trim() || disabled}
                className="inline-flex items-center gap-1 rounded-lg bg-indigo-500 px-3 py-1 text-xs font-medium text-white transition hover:bg-indigo-400 disabled:cursor-not-allowed disabled:opacity-40"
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
  );
}
