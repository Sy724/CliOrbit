import { useEffect, useMemo, useRef, useState } from "react";
import {
  Check,
  ChevronDown,
  ChevronUp,
  HelpCircle,
  Loader2,
  ShieldAlert,
  ShieldCheck,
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
  /** "attached": docked to the top edge of the composer; "floating": standalone card. */
  variant?: "attached" | "floating";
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
  variant = "floating",
}: ChatInteractionPopoverProps) {
  const { t } = useI18n();
  const isAsk = interaction.kind === "ask_user_question";
  const questions = interaction.questions ?? [];
  const sourceMeta = SOURCE_META[source];
  const sourceLabel = sourceMeta?.label ?? source;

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

  const isAttached = variant === "attached";
  const shellClass = isAttached
    ? "interaction-sheet interaction-sheet-attached rounded-t-xl border border-b-0"
    : "interaction-sheet rounded-xl border";

  const iconClass = isAsk ? "interaction-icon-ask" : "interaction-icon-perm";
  const headerIcon = isAsk ? (
    <HelpCircle className="h-3.5 w-3.5" />
  ) : (
    <ShieldAlert className="h-3.5 w-3.5" />
  );

  const btnBase =
    "inline-flex h-7 items-center gap-1.5 rounded-lg px-3 text-xs transition disabled:cursor-not-allowed disabled:opacity-50";
  const btnGhost = `${btnBase} interaction-btn-ghost font-medium`;
  const btnOutline = `${btnBase} interaction-btn-secondary font-medium`;
  const btnPrimary = `${btnBase} interaction-btn-primary font-semibold`;

  if (collapsed) {
    return (
      <button
        type="button"
        onClick={onToggleCollapsed}
        className={`${shellClass} interaction-collapsed flex w-full items-center gap-2 px-4 py-2.5 text-left transition`}
      >
        <span className={`flex h-5 shrink-0 items-center ${iconClass}`}>
          {headerIcon}
        </span>
        <span className="shrink-0 text-xs font-semibold text-zinc-100">
          {isAsk
            ? t("interaction.bannerAskTitle")
            : t("interaction.bannerPermTitle", { tool: interaction.toolName })}
        </span>
        {summaryPreview ? (
          <>
            <span className="shrink-0 text-zinc-500/50">·</span>
            <span className="min-w-0 flex-1 truncate text-caption text-zinc-500">
              {summaryPreview}
            </span>
          </>
        ) : (
          <span className="flex-1" />
        )}
        {error && (
          <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-rose-400" />
        )}
        <span className="interaction-icon-ask inline-flex shrink-0 items-center gap-0.5 text-caption font-medium">
          {t("interaction.expand")}
          <ChevronUp className="h-3.5 w-3.5" />
        </span>
      </button>
    );
  }

  const renderIndicator = (checked: boolean, multi: boolean) => (
    <span
      className={`interaction-indicator mt-[0.22em] flex h-3.5 w-3.5 shrink-0 items-center justify-center ${
        multi ? "rounded" : "rounded-full"
      } ${checked ? "interaction-indicator-checked" : ""}`}
    >
      {checked && <Check className="h-2.5 w-2.5 stroke-[3]" />}
    </span>
  );

  const optionRowClass = (checked: boolean) =>
    `interaction-option flex w-full items-start gap-2.5 rounded-lg px-2 py-1.5 text-left transition disabled:cursor-not-allowed disabled:opacity-50 ${
      checked ? "interaction-option-selected" : ""
    }`;

  return (
    <div
      className={`${shellClass} flex flex-col overflow-hidden ${
        isAttached ? "max-h-[min(55vh,520px)]" : "max-h-[55vh]"
      }`}
    >
      {/* Header */}
      <div className="interaction-divider flex shrink-0 items-center gap-2 border-b px-4 py-3">
        <span className={`flex h-5 shrink-0 items-center ${iconClass}`}>
          {headerIcon}
        </span>
        <div className="flex min-w-0 flex-1 items-baseline gap-1.5">
          <h3
            style={{ fontSize: "calc(var(--hub-font-size) - 1px)" }}
            className="shrink-0 font-semibold text-zinc-100"
          >
            {isAsk ? t("interaction.askTitle") : t("interaction.permTitle")}
          </h3>
          <span className="shrink-0 text-zinc-500/50">·</span>
          <span className="inline-flex min-w-0 items-center gap-1.5 text-caption text-zinc-500">
            {sourceMeta?.dotClass && (
              <span
                className={`h-1.5 w-1.5 shrink-0 rounded-full ${sourceMeta.dotClass}`}
              />
            )}
            <span className="shrink-0">{sourceLabel}</span>
            {contextLabel && (
              <>
                <span className="shrink-0 text-zinc-500/60">·</span>
                <span className="min-w-0 truncate">{contextLabel}</span>
              </>
            )}
          </span>
        </div>
        <button
          type="button"
          onClick={onToggleCollapsed}
          disabled={submitting}
          title={t("interaction.minimizeViewContext")}
          aria-label={t("interaction.collapse")}
          className="btn-icon-ghost -my-1 -mr-1.5 shrink-0 disabled:opacity-50"
        >
          <ChevronDown className="h-3.5 w-3.5" />
        </button>
      </div>

      {/* Body */}
      <div className="interaction-body min-h-0 flex-1 space-y-4 overflow-y-auto px-4 py-3.5">
        {isAsk ? (
          questions.length === 0 ? (
            <textarea
              rows={2}
              disabled={submitting}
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
              style={{ fontSize: "calc(var(--hub-font-size) - 1px)" }}
              className="interaction-input w-full resize-none rounded-lg px-3 py-2 leading-relaxed outline-none transition disabled:opacity-50"
            />
          ) : (
            questions.map((q, qIdx) => {
              const selected = draft.selectedByIdx[qIdx] ?? [];
              const otherChecked = Boolean(draft.otherCheckedByIdx[qIdx]);
              const tag = [
                q.header,
                q.multiSelect
                  ? t("interaction.multiSelect")
                  : t("interaction.singleSelect"),
              ]
                .filter(Boolean)
                .join(" · ");
              return (
                <div key={`${q.header}-${qIdx}`} className="space-y-1.5">
                  <div className="flex items-start justify-between gap-3">
                    <p
                      style={{ fontSize: "calc(var(--hub-font-size) - 1px)" }}
                      className="min-w-0 font-medium leading-snug text-zinc-100"
                    >
                      {questions.length > 1 && (
                        <span className="mr-1.5 tabular-nums text-zinc-500">
                          {qIdx + 1}.
                        </span>
                      )}
                      {q.question}
                    </p>
                    <span className="shrink-0 pt-0.5 text-micro text-zinc-500">
                      {tag}
                    </span>
                  </div>
                  <div className="-mx-2 space-y-0.5">
                    {q.options.map((opt) => {
                      const isSelected = selected.includes(opt.label);
                      return (
                        <button
                          key={opt.label}
                          type="button"
                          disabled={submitting}
                          onClick={() =>
                            handleToggleOption(qIdx, opt.label, q.multiSelect)
                          }
                          className={optionRowClass(isSelected)}
                        >
                          {renderIndicator(isSelected, q.multiSelect)}
                          <div className="min-w-0 flex-1">
                            <div
                              style={{
                                fontSize: "calc(var(--hub-font-size) - 1px)",
                              }}
                              className={`leading-snug ${
                                isSelected
                                  ? "font-medium text-zinc-100"
                                  : "text-zinc-200"
                              }`}
                            >
                              {opt.label}
                            </div>
                            {opt.description && (
                              <div
                                style={{
                                  fontSize: "calc(var(--hub-font-size) - 2px)",
                                }}
                                className="mt-0.5 leading-relaxed text-zinc-500"
                              >
                                {opt.description}
                              </div>
                            )}
                            {opt.preview && (
                              <pre
                                style={{
                                  fontSize:
                                    "calc(var(--hub-font-size) - 2.5px)",
                                }}
                                className="interaction-code mt-1.5 max-h-24 overflow-auto rounded-md px-2.5 py-1.5 font-mono leading-relaxed text-zinc-200"
                              >
                                {opt.preview}
                              </pre>
                            )}
                          </div>
                        </button>
                      );
                    })}

                    {/* Other custom input */}
                    <button
                      type="button"
                      disabled={submitting}
                      onClick={() => handleSelectOther(qIdx, q.multiSelect)}
                      className={optionRowClass(otherChecked)}
                    >
                      {renderIndicator(otherChecked, q.multiSelect)}
                      <span
                        style={{
                          fontSize: "calc(var(--hub-font-size) - 1px)",
                        }}
                        className="leading-snug text-zinc-300"
                      >
                        {t("interaction.otherOption")}
                      </span>
                    </button>
                    {otherChecked && (
                      <div className="pr-2 pt-1 pb-1 pl-8">
                        <input
                          type={q.isSecret ? "password" : "text"}
                          autoFocus
                          disabled={submitting}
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
                          style={{
                            fontSize: "calc(var(--hub-font-size) - 1px)",
                          }}
                          className="interaction-input w-full rounded-md px-2.5 py-1.5 outline-none transition disabled:opacity-50"
                        />
                      </div>
                    )}
                  </div>
                </div>
              );
            })
          )
        ) : (
          <div className="space-y-3">
            <div className="space-y-1.5">
              <div className="flex min-w-0 flex-wrap items-center gap-2">
                <span className="text-caption text-zinc-500">
                  {t("interaction.toolLabel")}
                </span>
                <code className="interaction-tool-badge rounded-md px-1.5 py-0.5 font-mono text-xs font-medium">
                  {interaction.toolName}
                </code>
              </div>

              {interaction.blockedPath && (
                <div className="flex min-w-0 items-baseline gap-2 text-caption">
                  <span className="shrink-0 text-zinc-500">
                    {t("interaction.blockedPathLabel")}
                  </span>
                  <code className="min-w-0 break-all font-mono text-zinc-300">
                    {interaction.blockedPath}
                  </code>
                </div>
              )}
            </div>

            {interaction.description && (
              <p
                style={{ fontSize: "calc(var(--hub-font-size) - 1px)" }}
                className="leading-relaxed text-zinc-200"
              >
                {interaction.description}
              </p>
            )}

            {interaction.decisionReason &&
              interaction.decisionReason !== interaction.description && (
                <p
                  style={
                    interaction.description
                      ? undefined
                      : { fontSize: "calc(var(--hub-font-size) - 1px)" }
                  }
                  className={
                    interaction.description
                      ? "text-caption leading-relaxed text-zinc-400"
                      : "leading-relaxed text-zinc-200"
                  }
                >
                  {interaction.decisionReason}
                </p>
              )}

            {formattedToolInput && (
              <pre
                style={{ fontSize: "var(--hub-preview-font-size)" }}
                className="interaction-code max-h-44 overflow-auto rounded-lg px-3 py-2.5 font-mono leading-relaxed whitespace-pre-wrap break-all text-zinc-200"
              >
                {formattedToolInput}
              </pre>
            )}
          </div>
        )}
      </div>

      {/* Footer */}
      <div className="interaction-divider flex shrink-0 flex-wrap items-center justify-end gap-2 border-t px-4 py-2.5">
        {(validationMsg || error) && (
          <span className="interaction-error mr-auto min-w-0 truncate text-caption">
            {error || validationMsg}
          </span>
        )}
        {isAsk ? (
          <>
            <button
              type="button"
              onClick={() => handleDeny("User declined to answer questions")}
              disabled={submitting}
              className={btnGhost}
            >
              {t("interaction.skipDecline")}
            </button>
            <button
              type="button"
              onClick={handleConfirmAsk}
              disabled={submitting}
              className={btnPrimary}
            >
              {submitting && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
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
                    className={isDeny ? btnGhost : isAlways ? btnOutline : btnPrimary}
                  >
                    {submitting && !isDeny && !isAlways && (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    )}
                    {isAlways && <ShieldCheck className="h-3.5 w-3.5" />}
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
              className={btnGhost}
            >
              {t("interaction.deny")}
            </button>
            {hasPermissionSuggestions && (
              <button
                type="button"
                onClick={() => handleAllowTool(true)}
                disabled={submitting}
                className={btnOutline}
              >
                <ShieldCheck className="h-3.5 w-3.5" />
                {t("interaction.alwaysAllowSession")}
              </button>
            )}
            <button
              type="button"
              onClick={() => handleAllowTool(false)}
              disabled={submitting}
              className={btnPrimary}
            >
              {submitting && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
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
