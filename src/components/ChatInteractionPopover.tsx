import { useEffect, useMemo, useRef, useState } from "react";
import {
  Check,
  ChevronDown,
  ChevronUp,
  HelpCircle,
  Loader2,
  ShieldAlert,
  ShieldCheck,
  X,
} from "lucide-react";
import { SOURCE_META } from "../api";
import { useI18n } from "../i18n";
import { isImeComposingKeyEvent } from "../utils/ime";
import type {
  ChatInteractionRequest,
  ChatInteractionResponse,
  CliSource,
} from "../types";

interface InteractionDraft {
  selectedByIdx: Record<number, string[]>;
  otherCheckedByIdx: Record<number, boolean>;
  otherTextByIdx: Record<number, string>;
  fallbackText: string;
}

const EMPTY_DRAFT: InteractionDraft = {
  selectedByIdx: {},
  otherCheckedByIdx: {},
  otherTextByIdx: {},
  fallbackText: "",
};

const draftCache = new Map<string, InteractionDraft>();

export function clearInteractionDraft(requestId: string): void {
  if (!requestId) return;
  draftCache.delete(requestId);
}

function readDraft(requestId: string): InteractionDraft {
  return draftCache.get(requestId) ?? EMPTY_DRAFT;
}

interface ChatInteractionPopoverProps {
  interaction: ChatInteractionRequest;
  source: CliSource;
  contextLabel?: string | null;
  collapsed: boolean;
  submitting: boolean;
  error?: string | null;
  onToggleCollapsed: () => void;
  onSubmit: (response: ChatInteractionResponse) => void;
}

export function ChatInteractionPopover({
  interaction,
  source,
  contextLabel,
  collapsed,
  submitting,
  error,
  onToggleCollapsed,
  onSubmit,
}: ChatInteractionPopoverProps) {
  const { t } = useI18n();
  const isAsk = interaction.kind === "ask_user_question";
  const questions = interaction.questions ?? [];
  const sourceLabel = SOURCE_META[source]?.label ?? source;

  const [draft, setDraft] = useState<InteractionDraft>(() =>
    readDraft(interaction.requestId)
  );
  const [validationMsg, setValidationMsg] = useState<string | null>(null);
  const composingRef = useRef(false);
  const lastCompositionEndRef = useRef(0);

  useEffect(() => {
    setDraft(readDraft(interaction.requestId));
    setValidationMsg(null);
  }, [interaction.requestId]);

  const updateDraft = (updater: (prev: InteractionDraft) => InteractionDraft) => {
    setDraft((prev) => {
      const next = updater(prev);
      draftCache.set(interaction.requestId, next);
      return next;
    });
  };

  const hasPermissionSuggestions =
    Array.isArray(interaction.permissionSuggestions) &&
    interaction.permissionSuggestions.length > 0;

  const formattedToolInput = useMemo(() => {
    const input = interaction.input;
    if (!input || typeof input !== "object") return "";
    if (
      typeof input.command === "string" &&
      input.command.trim()
    ) {
      return input.command;
    }
    if (
      typeof input.CommandLine === "string" &&
      input.CommandLine.trim()
    ) {
      return input.CommandLine;
    }
    try {
      return JSON.stringify(input, null, 2);
    } catch {
      return String(input);
    }
  }, [interaction.input]);

  const handleToggleOption = (qIdx: number, label: string, multiSelect: boolean) => {
    setValidationMsg(null);
    updateDraft((prev) => {
      if (multiSelect) {
        const cur = prev.selectedByIdx[qIdx] ?? [];
        const exists = cur.includes(label);
        return {
          ...prev,
          selectedByIdx: {
            ...prev.selectedByIdx,
            [qIdx]: exists ? cur.filter((x) => x !== label) : [...cur, label],
          },
        };
      }
      return {
        ...prev,
        selectedByIdx: { ...prev.selectedByIdx, [qIdx]: [label] },
        otherCheckedByIdx: { ...prev.otherCheckedByIdx, [qIdx]: false },
      };
    });
  };

  const handleSelectOther = (qIdx: number, multiSelect: boolean) => {
    setValidationMsg(null);
    updateDraft((prev) => {
      if (multiSelect) {
        return {
          ...prev,
          otherCheckedByIdx: {
            ...prev.otherCheckedByIdx,
            [qIdx]: !prev.otherCheckedByIdx[qIdx],
          },
        };
      }
      return {
        ...prev,
        otherCheckedByIdx: { ...prev.otherCheckedByIdx, [qIdx]: true },
        selectedByIdx: { ...prev.selectedByIdx, [qIdx]: [] },
      };
    });
  };

  const handleConfirmAsk = () => {
    if (submitting) return;
    const claudeAnswers: Record<string, string> = {};
    const structuredAnswers: Record<string, string[]> = {};
    const otherAnswers: Record<string, string> = {};

    if (questions.length === 0) {
      const trimmed = draft.fallbackText.trim();
      if (!trimmed) {
        setValidationMsg(t("interaction.validationHint"));
        return;
      }
      claudeAnswers["answer"] = trimmed;
      structuredAnswers["answer"] = [trimmed];
    } else {
      for (let i = 0; i < questions.length; i++) {
        const q = questions[i];
        const qKey = q.id || q.question;
        const chosenLabels = [...(draft.selectedByIdx[i] ?? [])];
        const chosenValues = chosenLabels.map((lbl) => {
          const matched = q.options.find((o) => o.label === lbl);
          return matched?.value ?? lbl;
        });
        const custom = draft.otherCheckedByIdx[i]
          ? (draft.otherTextByIdx[i] ?? "").trim()
          : "";
        if (q.multiSelect) {
          if (chosenValues.length === 0 && !custom) {
            setValidationMsg(t("interaction.validationHint"));
            return;
          }
          const combinedLabels = custom
            ? [...chosenLabels, custom]
            : chosenLabels;
          claudeAnswers[q.question] = combinedLabels.join(", ");
          if (q.otherFieldId && custom) {
            otherAnswers[q.otherFieldId] = custom;
            if (chosenValues.length > 0) {
              structuredAnswers[qKey] = chosenValues;
            }
          } else {
            structuredAnswers[qKey] = custom
              ? [...chosenValues, custom]
              : chosenValues;
          }
        } else {
          const singleLabel = draft.otherCheckedByIdx[i]
            ? custom
            : chosenLabels[0] ?? "";
          if (!singleLabel) {
            setValidationMsg(t("interaction.validationHint"));
            return;
          }
          claudeAnswers[q.question] = singleLabel;
          if (draft.otherCheckedByIdx[i]) {
            if (q.otherFieldId) {
              otherAnswers[q.otherFieldId] = custom;
            } else {
              structuredAnswers[qKey] = [custom];
            }
          } else {
            const matched = q.options.find((o) => o.label === chosenLabels[0]);
            structuredAnswers[qKey] = [matched?.value ?? chosenLabels[0]];
          }
        }
      }
    }

    const baseInput =
      interaction.input && typeof interaction.input === "object"
        ? interaction.input
        : {};
    onSubmit({
      runId: interaction.runId,
      requestId: interaction.requestId,
      behavior: "allow",
      toolUseId: interaction.toolUseId ?? null,
      updatedInput: {
        ...baseInput,
        answers: claudeAnswers,
      },
      answers: structuredAnswers,
      otherAnswers:
        Object.keys(otherAnswers).length > 0 ? otherAnswers : null,
    });
  };

  const handleDeny = (reason: string) => {
    if (submitting) return;
    onSubmit({
      runId: interaction.runId,
      requestId: interaction.requestId,
      behavior: "deny",
      toolUseId: interaction.toolUseId ?? null,
      message: reason,
    });
  };

  const handleAllowTool = (alwaysForSession: boolean) => {
    if (submitting) return;
    onSubmit({
      runId: interaction.runId,
      requestId: interaction.requestId,
      behavior: "allow",
      toolUseId: interaction.toolUseId ?? null,
      updatedInput:
        interaction.input && typeof interaction.input === "object"
          ? interaction.input
          : {},
      updatedPermissions:
        alwaysForSession && hasPermissionSuggestions
          ? interaction.permissionSuggestions
          : null,
    });
  };

  const summaryPreview = isAsk
    ? questions[0]?.question || interaction.toolName
    : interaction.description ||
      interaction.decisionReason ||
      interaction.blockedPath ||
      interaction.toolName;

  if (collapsed) {
    return (
      <div
        className={`popover-surface flex items-center justify-between gap-3 rounded-2xl border px-3.5 py-2.5 shadow-2xl ring-1 ${
          isAsk
            ? "border-amber-500/45 ring-amber-500/20"
            : "border-indigo-500/45 ring-indigo-500/20"
        }`}
      >
        <div className="flex min-w-0 flex-1 items-center gap-2.5">
          <div
            className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-lg border ${
              isAsk
                ? "border-amber-500/35 bg-amber-500/15 text-amber-300"
                : "border-indigo-500/35 bg-indigo-500/15 text-indigo-300"
            }`}
          >
            {isAsk ? (
              <HelpCircle className="h-3.5 w-3.5" />
            ) : (
              <ShieldAlert className="h-3.5 w-3.5" />
            )}
          </div>
          <div className="flex min-w-0 flex-1 items-center gap-2">
            <span className="shrink-0 text-xs font-semibold text-zinc-100">
              {isAsk
                ? t("interaction.bannerAskTitle")
                : t("interaction.bannerPermTitle", {
                    tool: interaction.toolName,
                  })}
            </span>
            {contextLabel && (
              <span className="hidden shrink-0 rounded border border-zinc-700/80 bg-zinc-800/70 px-1.5 py-0.5 text-micro text-zinc-400 sm:inline">
                {contextLabel}
              </span>
            )}
            <span className="min-w-0 truncate text-caption text-zinc-400">
              {summaryPreview}
            </span>
          </div>
        </div>
        <button
          type="button"
          onClick={onToggleCollapsed}
          className={`inline-flex shrink-0 items-center gap-1 rounded-lg px-2.5 py-1 text-caption font-semibold transition ${
            isAsk
              ? "bg-amber-500 text-zinc-950 hover:bg-amber-400"
              : "bg-indigo-500 text-white hover:bg-indigo-400"
          }`}
        >
          <ChevronUp className="h-3.5 w-3.5" />
          <span>{t("interaction.expand")}</span>
        </button>
      </div>
    );
  }

  return (
    <div
      className={`popover-surface flex max-h-[55vh] flex-col overflow-hidden rounded-2xl border bg-zinc-900 shadow-2xl ring-1 ${
        isAsk
          ? "border-amber-500/40 ring-amber-500/20"
          : "border-indigo-500/40 ring-indigo-500/20"
      }`}
    >
      {/* Header */}
      <div className="flex shrink-0 items-center justify-between gap-3 border-b border-zinc-800/80 px-4 py-2.5">
        <div className="flex min-w-0 items-center gap-2.5">
          <div
            className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border ${
              isAsk
                ? "border-amber-500/35 bg-amber-500/15 text-amber-300"
                : "border-indigo-500/35 bg-indigo-500/15 text-indigo-300"
            }`}
          >
            {isAsk ? (
              <HelpCircle className="h-4 w-4" />
            ) : (
              <ShieldAlert className="h-4 w-4" />
            )}
          </div>
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="text-xs font-semibold text-zinc-100">
                {isAsk ? t("interaction.askTitle") : t("interaction.permTitle")}
              </h3>
              <span className="shrink-0 rounded border border-zinc-700/80 bg-zinc-800/70 px-1.5 py-0.5 text-micro text-zinc-400">
                {sourceLabel}
              </span>
              {contextLabel && (
                <span className="max-w-[200px] truncate rounded border border-zinc-700/80 bg-zinc-800/50 px-1.5 py-0.5 text-micro text-zinc-400">
                  {contextLabel}
                </span>
              )}
            </div>
          </div>
        </div>

        <button
          type="button"
          onClick={onToggleCollapsed}
          disabled={submitting}
          title={t("interaction.minimizeViewContext")}
          className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-zinc-700/80 bg-zinc-800/70 px-2 py-1 text-caption text-zinc-300 transition hover:bg-zinc-700 hover:text-zinc-100 disabled:opacity-50"
        >
          <ChevronDown className="h-3.5 w-3.5" />
          <span>{t("interaction.collapse")}</span>
        </button>
      </div>

      {/* Body */}
      <div className="min-h-0 flex-1 space-y-3 overflow-y-auto px-4 py-3">
        {isAsk ? (
          questions.length === 0 ? (
            <textarea
              rows={2}
              value={draft.fallbackText}
              onChange={(e) => {
                const val = e.target.value;
                updateDraft((prev) => ({ ...prev, fallbackText: val }));
                setValidationMsg(null);
              }}
              onCompositionStart={() => {
                composingRef.current = true;
              }}
              onCompositionEnd={() => {
                composingRef.current = false;
                lastCompositionEndRef.current = performance.now();
              }}
              onKeyDown={(e) => {
                if (
                  e.key === "Enter" &&
                  (e.metaKey || e.ctrlKey) &&
                  !isImeComposingKeyEvent(
                    e,
                    composingRef.current,
                    lastCompositionEndRef.current
                  )
                ) {
                  e.preventDefault();
                  handleConfirmAsk();
                }
              }}
              placeholder={t("interaction.freeTextPlaceholder")}
              className="w-full rounded-xl border border-zinc-700 bg-zinc-950/80 px-3 py-2 text-xs text-zinc-100 placeholder-zinc-500 outline-none transition focus:border-amber-500/60"
            />
          ) : (
            questions.map((q, qIdx) => {
              const selected = draft.selectedByIdx[qIdx] ?? [];
              const otherChecked = Boolean(draft.otherCheckedByIdx[qIdx]);
              return (
                <div
                  key={`${q.header}-${qIdx}`}
                  className="space-y-2 rounded-xl border border-zinc-800/90 bg-zinc-950/50 p-3"
                >
                  <div className="flex flex-wrap items-center gap-1.5">
                    {q.header && (
                      <span className="rounded border border-amber-500/30 bg-amber-500/10 px-1.5 py-0.5 text-micro font-medium text-amber-300">
                        {q.header}
                      </span>
                    )}
                    <span className="rounded border border-zinc-700/80 bg-zinc-800/80 px-1.5 py-0.5 text-micro text-zinc-400">
                      {q.multiSelect
                        ? t("interaction.multiSelect")
                        : t("interaction.singleSelect")}
                    </span>
                  </div>
                  <p className="text-xs font-medium leading-relaxed text-zinc-100">
                    {q.question}
                  </p>
                  <div className="space-y-1.5">
                    {q.options.map((opt) => {
                      const isSelected = selected.includes(opt.label);
                      return (
                        <button
                          key={opt.label}
                          type="button"
                          onClick={() =>
                            handleToggleOption(qIdx, opt.label, q.multiSelect)
                          }
                          className={`flex w-full items-start gap-2.5 rounded-lg border px-2.5 py-2 text-left transition ${
                            isSelected
                              ? "border-amber-500/60 bg-amber-500/10 text-zinc-100"
                              : "border-zinc-800 bg-zinc-900/70 text-zinc-300 hover:border-zinc-700 hover:bg-zinc-800/70"
                          }`}
                        >
                          <span
                            className={`mt-0.5 flex h-3.5 w-3.5 shrink-0 items-center justify-center border ${
                              q.multiSelect ? "rounded" : "rounded-full"
                            } ${
                              isSelected
                                ? "border-amber-400 bg-amber-500 text-zinc-950"
                                : "border-zinc-600 bg-zinc-950"
                            }`}
                          >
                            {isSelected && (
                              <Check className="h-2.5 w-2.5 stroke-[3]" />
                            )}
                          </span>
                          <div className="min-w-0 flex-1 space-y-0.5">
                            <div className="text-xs font-medium text-zinc-100">
                              {opt.label}
                            </div>
                            {opt.description && (
                              <div className="text-caption leading-relaxed text-zinc-400">
                                {opt.description}
                              </div>
                            )}
                            {opt.preview && (
                              <pre className="mt-1 max-h-24 overflow-auto rounded border border-zinc-800 bg-zinc-950/90 px-2 py-1 font-mono text-micro text-zinc-300">
                                {opt.preview}
                              </pre>
                            )}
                          </div>
                        </button>
                      );
                    })}

                    {/* Other custom input */}
                    <div
                      className={`rounded-lg border transition ${
                        otherChecked
                          ? "border-amber-500/60 bg-amber-500/10"
                          : "border-zinc-800 bg-zinc-900/70 hover:border-zinc-700"
                      }`}
                    >
                      <button
                        type="button"
                        onClick={() => handleSelectOther(qIdx, q.multiSelect)}
                        className="flex w-full items-center gap-2.5 px-2.5 py-1.5 text-left"
                      >
                        <span
                          className={`flex h-3.5 w-3.5 shrink-0 items-center justify-center border ${
                            q.multiSelect ? "rounded" : "rounded-full"
                          } ${
                            otherChecked
                              ? "border-amber-400 bg-amber-500 text-zinc-950"
                              : "border-zinc-600 bg-zinc-950"
                          }`}
                        >
                          {otherChecked && (
                            <Check className="h-2.5 w-2.5 stroke-[3]" />
                          )}
                        </span>
                        <span className="text-xs font-medium text-zinc-200">
                          {t("interaction.otherOption")}
                        </span>
                      </button>
                      {otherChecked && (
                        <div className="px-2.5 pb-2">
                          <input
                            type={q.isSecret ? "password" : "text"}
                            autoFocus
                            value={draft.otherTextByIdx[qIdx] ?? ""}
                            onChange={(e) => {
                              const val = e.target.value;
                              updateDraft((prev) => ({
                                ...prev,
                                otherTextByIdx: {
                                  ...prev.otherTextByIdx,
                                  [qIdx]: val,
                                },
                              }));
                              setValidationMsg(null);
                            }}
                            onCompositionStart={() => {
                              composingRef.current = true;
                            }}
                            onCompositionEnd={() => {
                              composingRef.current = false;
                              lastCompositionEndRef.current = performance.now();
                            }}
                            onKeyDown={(e) => {
                              if (
                                e.key === "Enter" &&
                                !isImeComposingKeyEvent(
                                  e,
                                  composingRef.current,
                                  lastCompositionEndRef.current
                                )
                              ) {
                                e.preventDefault();
                                handleConfirmAsk();
                              }
                            }}
                            placeholder={t("interaction.otherPlaceholder")}
                            className="w-full rounded-lg border border-zinc-700 bg-zinc-950 px-2.5 py-1.5 text-xs text-zinc-100 placeholder-zinc-500 outline-none focus:border-amber-500/60"
                          />
                        </div>
                      )}
                    </div>
                  </div>
                </div>
              );
            })
          )
        ) : (
          <div className="space-y-2.5">
            <div className="flex flex-wrap items-center gap-2 rounded-lg border border-zinc-800 bg-zinc-950/60 px-3 py-2">
              <span className="text-caption text-zinc-400">
                {t("interaction.toolLabel")}
              </span>
              <span className="rounded border border-indigo-500/35 bg-indigo-500/15 px-1.5 py-0.5 font-mono text-xs font-medium text-indigo-300">
                {interaction.toolName}
              </span>
            </div>

            {(interaction.description || interaction.decisionReason) && (
              <div className="rounded-lg border border-zinc-800 bg-zinc-950/50 px-3 py-2 text-xs">
                <div className="mb-0.5 text-caption text-zinc-400">
                  {t("interaction.reasonLabel")}
                </div>
                <div className="leading-relaxed text-zinc-200">
                  {interaction.description || interaction.decisionReason}
                </div>
              </div>
            )}

            {interaction.blockedPath && (
              <div className="rounded-lg border border-zinc-800 bg-zinc-950/50 px-3 py-2 text-xs">
                <div className="mb-0.5 text-caption text-zinc-400">
                  {t("interaction.blockedPathLabel")}
                </div>
                <code className="break-all font-mono text-caption text-amber-300">
                  {interaction.blockedPath}
                </code>
              </div>
            )}

            {formattedToolInput && (
              <div className="rounded-lg border border-zinc-800 bg-zinc-950/80">
                <div className="border-b border-zinc-800/80 px-3 py-1 text-caption text-zinc-400">
                  {t("interaction.inputLabel")}
                </div>
                <pre className="max-h-44 overflow-auto px-3 py-2 font-mono text-caption leading-relaxed text-zinc-200 whitespace-pre-wrap break-all">
                  {formattedToolInput}
                </pre>
              </div>
            )}
          </div>
        )}

        {(validationMsg || error) && (
          <div className="rounded-lg border border-rose-500/35 bg-rose-500/10 px-3 py-1.5 text-xs text-rose-300">
            {error || validationMsg}
          </div>
        )}
      </div>

      {/* Footer */}
      <div className="flex shrink-0 flex-wrap items-center justify-end gap-2 border-t border-zinc-800/80 bg-zinc-950/35 px-4 py-2.5">
        {isAsk ? (
          <>
            <button
              type="button"
              onClick={() => handleDeny("User declined to answer questions")}
              disabled={submitting}
              className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-700 bg-zinc-800 px-3 py-1.5 text-xs font-medium text-zinc-300 transition hover:bg-zinc-700 hover:text-zinc-100 disabled:opacity-50"
            >
              <X className="h-3.5 w-3.5" />
              {t("interaction.skipDecline")}
            </button>
            <button
              type="button"
              onClick={handleConfirmAsk}
              disabled={submitting}
              className="inline-flex items-center gap-1.5 rounded-lg bg-amber-500 px-3.5 py-1.5 text-xs font-semibold text-zinc-950 transition hover:bg-amber-400 disabled:opacity-60"
            >
              {submitting ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Check className="h-3.5 w-3.5" />
              )}
              {submitting
                ? t("interaction.submitting")
                : t("interaction.confirmContinue")}
            </button>
          </>
        ) : interaction.permissionOptions &&
          interaction.permissionOptions.length > 0 ? (
          <>
            {[...interaction.permissionOptions]
              .sort((a, b) => {
                const rank = (k: string) =>
                  k === "cancel"
                    ? 0
                    : k === "deny"
                    ? 1
                    : k === "allow_always"
                    ? 2
                    : 3;
                return rank(a.kind) - rank(b.kind);
              })
              .map((opt) => {
                const isDeny = opt.kind === "deny" || opt.kind === "cancel";
                const isAlways = opt.kind === "allow_always";
                return (
                  <button
                    key={opt.id}
                    type="button"
                    disabled={submitting}
                    onClick={() =>
                      onSubmit({
                        runId: interaction.runId,
                        requestId: interaction.requestId,
                        behavior: isDeny ? "deny" : "allow",
                        selectedOptionId: opt.id,
                        toolUseId: interaction.toolUseId ?? null,
                        updatedInput:
                          interaction.input &&
                          typeof interaction.input === "object"
                            ? interaction.input
                            : {},
                        message: isDeny ? opt.label : null,
                      })
                    }
                    className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium transition disabled:opacity-50 ${
                      isDeny
                        ? "border border-zinc-700 bg-zinc-800 text-zinc-300 hover:bg-zinc-700 hover:text-zinc-100"
                        : isAlways
                        ? "border border-emerald-500/40 bg-emerald-500/15 text-emerald-200 hover:bg-emerald-500/25"
                        : "bg-indigo-500 px-3.5 font-semibold text-white hover:bg-indigo-400"
                    }`}
                  >
                    {submitting && !isDeny && !isAlways ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : isDeny ? (
                      <X className="h-3.5 w-3.5" />
                    ) : isAlways ? (
                      <ShieldCheck className="h-3.5 w-3.5" />
                    ) : (
                      <Check className="h-3.5 w-3.5" />
                    )}
                    {opt.label}
                  </button>
                );
              })}
          </>
        ) : (
          <>
            <button
              type="button"
              onClick={() => handleDeny("User denied tool permission")}
              disabled={submitting}
              className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-700 bg-zinc-800 px-3 py-1.5 text-xs font-medium text-zinc-300 transition hover:bg-zinc-700 hover:text-zinc-100 disabled:opacity-50"
            >
              <X className="h-3.5 w-3.5" />
              {t("interaction.deny")}
            </button>
            {hasPermissionSuggestions && (
              <button
                type="button"
                onClick={() => handleAllowTool(true)}
                disabled={submitting}
                className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-500/40 bg-emerald-500/15 px-3 py-1.5 text-xs font-medium text-emerald-200 transition hover:bg-emerald-500/25 disabled:opacity-50"
              >
                <ShieldCheck className="h-3.5 w-3.5" />
                {t("interaction.alwaysAllowSession")}
              </button>
            )}
            <button
              type="button"
              onClick={() => handleAllowTool(false)}
              disabled={submitting}
              className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-500 px-3.5 py-1.5 text-xs font-semibold text-white transition hover:bg-indigo-400 disabled:opacity-60"
            >
              {submitting ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Check className="h-3.5 w-3.5" />
              )}
              {submitting
                ? t("interaction.submitting")
                : t("interaction.allowOnce")}
            </button>
          </>
        )}
      </div>
    </div>
  );
}
