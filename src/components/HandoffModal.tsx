import { useEffect, useRef, useState } from "react";
import { ArrowRightLeft, Brain, Cpu, FileCode2, Send, Shield, X } from "lucide-react";
import {
  api,
  filterEffortOptions,
  getExecutionModeOptions,
  SOURCE_META,
} from "../api";
import { useI18n } from "../i18n";
import { isImeComposingKeyEvent } from "../utils/ime";
import { SelectField } from "./SelectField";
import type {
  CliModelOption,
  CliSource,
  DetectedCli,
  ExecutionMode,
  HandoffDraft,
  ReasoningEffort,
} from "../types";

interface HandoffModalProps {
  draft: HandoffDraft;
  clis: DetectedCli[];
  defaultExecutionMode: ExecutionMode;
  onConfirm: (params: {
    targetSource: CliSource;
    workspacePath: string | null;
    model: string | null;
    executionMode: ExecutionMode;
    reasoningEffort: ReasoningEffort;
    prompt: string;
  }) => void;
  onClose: () => void;
}

export function HandoffModal({
  draft,
  clis,
  defaultExecutionMode,
  onConfirm,
  onClose,
}: HandoffModalProps) {
  const { locale, t } = useI18n();
  const trackedClis = clis.filter((c) => c.sessionSupported && c.source);
  const preferredOther =
    trackedClis.find((c) => c.installed && c.source !== draft.source)?.source ??
    trackedClis.find((c) => c.installed)?.source ??
    "claude";

  const [targetSource, setTargetSource] = useState<CliSource>(preferredOther);
  const [executionMode, setExecutionMode] =
    useState<ExecutionMode>(defaultExecutionMode);
  const [reasoningEffort, setReasoningEffort] =
    useState<ReasoningEffort>("default");
  const [model, setModel] = useState("");
  const [models, setModels] = useState<CliModelOption[]>([]);
  const [prompt, setPrompt] = useState(draft.prompt);
  const composingRef = useRef(false);
  const lastCompositionEndRef = useRef(0);

  useEffect(() => {
    setModel("");
    let cancelled = false;
    api
      .listCliModels(targetSource)
      .then((list) => {
        if (!cancelled) setModels(list);
      })
      .catch(() => {
        if (!cancelled) setModels([]);
      });
    return () => {
      cancelled = true;
    };
  }, [targetSource]);

  useEffect(() => {
    const allowed = filterEffortOptions(models, model, locale);
    if (!allowed.some((o) => o.value === reasoningEffort)) {
      setReasoningEffort("default");
    }
  }, [models, model, locale, reasoningEffort]);

  const srcMeta = SOURCE_META[draft.source];

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!prompt.trim()) return;
    onConfirm({
      targetSource,
      workspacePath: draft.workspacePath,
      model: model.trim() || null,
      executionMode,
      reasoningEffort,
      prompt: prompt.trim(),
    });
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/65 backdrop-blur-xs"
      onClick={onClose}
    >
      <form
        onSubmit={handleSubmit}
        onClick={(e) => e.stopPropagation()}
        className="flex max-h-[86vh] w-full max-w-2xl flex-col rounded-2xl border border-zinc-800 bg-zinc-900 p-5 shadow-2xl space-y-4"
      >
        <div className="flex items-start justify-between gap-3">
          <div>
            <div className="flex items-center gap-2">
              <ArrowRightLeft className="h-4 w-4 text-indigo-400" />
              <h2 className="text-sm font-semibold text-zinc-100">
                {t("handoff.title")}
              </h2>
              <span
                className={`inline-flex rounded border px-1.5 py-0.5 text-micro font-semibold ${srcMeta.badgeClass}`}
              >
                {locale === "en" ? `From ${srcMeta.label}` : `来自 ${srcMeta.label}`}
              </span>
            </div>
            <p className="mt-1 text-xs text-zinc-400">
              {t("handoff.subtitle", { title: draft.title })}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-1.5 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Target CLI picker */}
        <div>
          <label className="mb-1.5 block text-caption font-medium text-zinc-400">
            {t("handoff.targetCli")}
          </label>
          <div className="grid grid-cols-3 gap-2">
            {trackedClis.map((cli) => {
              const src = cli.source!;
              const meta = SOURCE_META[src];
              const active = targetSource === src;
              return (
                <button
                  type="button"
                  key={cli.id}
                  disabled={!cli.installed}
                  onClick={() => setTargetSource(src)}
                  className={`flex items-center justify-between rounded-xl border px-3 py-2 text-left text-xs transition disabled:cursor-not-allowed disabled:opacity-40 ${
                    active
                      ? "border-indigo-500/70 bg-indigo-500/15 text-zinc-100"
                      : "border-zinc-800 bg-zinc-950/60 text-zinc-400 hover:border-zinc-700 hover:text-zinc-200"
                  }`}
                >
                  <span className="font-semibold">{cli.displayName}</span>
                  <span className={`h-2 w-2 rounded-full ${meta.dotClass}`} />
                </button>
              );
            })}
          </div>
        </div>

        {/* Model + Effort + Mode */}
        <div className="grid grid-cols-3 gap-2.5">
          <div>
            <label className="mb-1.5 flex items-center gap-1 text-caption font-medium text-zinc-400">
              <Cpu className="h-3 w-3" />
              {t("handoff.model")}
            </label>
            <SelectField
              value={model}
              onChange={(e) => setModel(e.target.value)}
            >
              <option value="">{t("common.defaultModel")}</option>
              {models.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.label}
                </option>
              ))}
            </SelectField>
          </div>
          <div>
            <label className="mb-1.5 flex items-center gap-1 text-caption font-medium text-zinc-400">
              <Brain className="h-3 w-3" />
              {t("handoff.effort")}
            </label>
            <SelectField
              value={reasoningEffort}
              onChange={(e) =>
                setReasoningEffort(e.target.value as ReasoningEffort)
              }
            >
              {filterEffortOptions(models, model, locale).map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.shortLabel}
                </option>
              ))}
            </SelectField>
          </div>
          <div>
            <label className="mb-1.5 flex items-center gap-1 text-caption font-medium text-zinc-400">
              <Shield className="h-3 w-3" />
              {t("handoff.mode")}
            </label>
            <SelectField
              value={executionMode}
              onChange={(e) =>
                setExecutionMode(e.target.value as ExecutionMode)
              }
            >
              {getExecutionModeOptions(locale).map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </SelectField>
          </div>
        </div>

        {draft.touchedFiles.length > 0 && (
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="inline-flex items-center gap-1 text-micro text-zinc-500">
              <FileCode2 className="h-3 w-3" />
              {locale === "en" ? "Touched files:" : "已识别涉及文件:"}
            </span>
            {draft.touchedFiles.slice(0, 6).map((f) => (
              <span
                key={f}
                className="max-w-[180px] truncate rounded bg-zinc-950 px-1.5 py-0.5 font-mono text-micro text-zinc-400 border border-zinc-800"
                title={f}
              >
                {f.split("/").pop()}
              </span>
            ))}
          </div>
        )}

        {/* Editable Handoff Prompt */}
        <div className="flex min-h-0 flex-1 flex-col">
          <label className="mb-1.5 block text-caption font-medium text-zinc-400">
            {t("handoff.promptLabel")}
          </label>
          <textarea
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
            onCompositionStart={() => {
              composingRef.current = true;
            }}
            onCompositionEnd={() => {
              composingRef.current = false;
              lastCompositionEndRef.current = performance.now();
            }}
            onKeyDown={(e) => {
              if (
                (e.metaKey || e.ctrlKey) &&
                e.key === "Enter" &&
                !isImeComposingKeyEvent(
                  e,
                  composingRef.current,
                  lastCompositionEndRef.current
                ) &&
                prompt.trim()
              ) {
                e.preventDefault();
                onConfirm({
                  targetSource,
                  workspacePath: draft.workspacePath,
                  model: model.trim() || null,
                  executionMode,
                  reasoningEffort,
                  prompt: prompt.trim(),
                });
              }
            }}
            rows={10}
            className="min-h-[180px] flex-1 resize-none rounded-xl border border-zinc-800 bg-zinc-950 p-3 font-mono text-xs leading-relaxed text-zinc-100 outline-none focus:border-indigo-500/60"
          />
        </div>

        <div className="flex items-center justify-between gap-2 pt-1">
          <span className="text-caption text-zinc-500">
            {t("handoff.footerHint")}
          </span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={onClose}
              className="rounded-lg border border-zinc-800 px-3 py-1.5 text-xs text-zinc-400 hover:bg-zinc-800 hover:text-zinc-200"
            >
              {t("common.cancel")}
            </button>
            <button
              type="submit"
              disabled={!prompt.trim()}
              className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-500 px-4 py-1.5 text-xs font-medium text-white transition hover:bg-indigo-400 disabled:opacity-40"
            >
              <Send className="h-3.5 w-3.5" />
              {t("handoff.submit", { cli: SOURCE_META[targetSource].label })}
            </button>
          </div>
        </div>
      </form>
    </div>
  );
}
