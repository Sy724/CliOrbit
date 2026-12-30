import { useEffect, useState } from "react";
import {
  ArrowDown,
  ArrowUp,
  Bot,
  Copy,
  CornerUpLeft,
  Cpu,
  PauseCircle,
  Plus,
  Shield,
  Sparkles,
  Terminal,
  Trash2,
  X,
} from "lucide-react";
import { api, getExecutionModeOptions, SOURCE_META } from "../../api";
import { useI18n } from "../../i18n";
import { ModelEffortPicker } from "../ModelEffortPicker";
import { SelectField } from "../SelectField";
import { Tooltip } from "../Tooltip";
import type {
  CliModelOption,
  CliSource,
  DetectedCli,
  ExecutionMode,
  ReasoningEffort,
  StageKind,
  StageRole,
  WorkflowStage,
  WorkflowTemplate,
} from "../../types";

interface WorkflowEditorModalProps {
  template: WorkflowTemplate | null;
  clis: DetectedCli[];
  onSave: (tpl: WorkflowTemplate) => void;
  onClose: () => void;
  onNotify: (msg: string) => void;
}

const CLI_SOURCES: CliSource[] = ["codex", "claude", "agy"];

function createDefaultAgentStage(idx: number): WorkflowStage {
  return {
    id: `stage-${Date.now()}-${idx}`,
    name: `阶段 ${idx + 1}`,
    kind: "agent",
    role: "worker",
    source: "codex",
    model: null,
    reasoningEffort: "default",
    executionMode: "plan",
    promptTemplate:
      "请结合项目环境、需求与上下文完成任务：\n\n### 项目环境\n{{project_profile}}\n\n### 需求\n{{goal}}\n\n{{prev_output}}",
    reuseSessionOnRetry: true,
    command: null,
    timeoutSeconds: 1800,
    idleTimeoutSeconds: 300,
    context: {
      includeGoal: true,
      includePreviousOutput: true,
      includeGitDiff: false,
      includeCommandOutput: false,
    },
    pauseAfter: false,
    rejectTargetStageId: null,
    maxRejectLoops: 2,
  };
}

function createDefaultCommandStage(idx: number): WorkflowStage {
  return {
    id: `cmd-${Date.now()}-${idx}`,
    name: `验证门禁 ${idx + 1}`,
    kind: "command",
    role: "reviewer",
    source: "agy",
    model: null,
    reasoningEffort: "default",
    executionMode: "default",
    promptTemplate: "",
    reuseSessionOnRetry: true,
    command: "cargo test --workspace",
    timeoutSeconds: 300,
    context: {
      includeGoal: false,
      includePreviousOutput: false,
      includeGitDiff: false,
      includeCommandOutput: false,
    },
    pauseAfter: false,
    rejectTargetStageId: null,
    maxRejectLoops: 2,
  };
}

export function WorkflowEditorModal({
  template,
  clis,
  onSave,
  onClose,
  onNotify,
}: WorkflowEditorModalProps) {
  const { locale, t } = useI18n();
  const isNew = template === null;
  const isBuiltin = Boolean(template?.builtin);

  const [name, setName] = useState(
    template?.name ?? (locale === "en" ? "Custom Workflow" : "自定义工作流")
  );
  const [description, setDescription] = useState(template?.description ?? "");
  const [allowInteractive, setAllowInteractive] = useState<boolean>(
    template?.allowInteractiveControl ?? true
  );
  const [stages, setStages] = useState<WorkflowStage[]>(() =>
    template?.stages?.length
      ? template.stages.map((s) => ({ ...s, context: { ...s.context } }))
      : [createDefaultAgentStage(0)]
  );
  const [selectedIdx, setSelectedIdx] = useState(0);
  const [modelsBySource, setModelsBySource] = useState<
    Partial<Record<CliSource, CliModelOption[]>>
  >({});

  const selectedStage = stages[selectedIdx] ?? stages[0];
  const modeOptions = getExecutionModeOptions(locale);

  useEffect(() => {
    if (!selectedStage || selectedStage.kind !== "agent") return;
    const src = selectedStage.source;
    if (modelsBySource[src]) return;
    let cancelled = false;
    api
      .listCliModels(src)
      .then((list) => {
        if (!cancelled) {
          setModelsBySource((prev) => ({ ...prev, [src]: list }));
        }
      })
      .catch(() => {
        if (!cancelled) {
          setModelsBySource((prev) => ({ ...prev, [src]: [] }));
        }
      });
    return () => {
      cancelled = true;
    };
  }, [selectedStage?.kind, selectedStage?.source, modelsBySource]);

  const updateStage = (idx: number, patch: Partial<WorkflowStage>) => {
    setStages((prev) =>
      prev.map((s, i) => (i === idx ? { ...s, ...patch } : s))
    );
  };

  const updateStageContext = (
    idx: number,
    patch: Partial<WorkflowStage["context"]>
  ) => {
    setStages((prev) =>
      prev.map((s, i) =>
        i === idx ? { ...s, context: { ...s.context, ...patch } } : s
      )
    );
  };

  const moveStage = (idx: number, delta: -1 | 1) => {
    const nextIdx = idx + delta;
    if (nextIdx < 0 || nextIdx >= stages.length) return;
    setStages((prev) => {
      const copy = [...prev];
      const [item] = copy.splice(idx, 1);
      copy.splice(nextIdx, 0, item);
      const indexById = new Map(copy.map((s, i) => [s.id, i]));
      return copy.map((s, i) => {
        if (!s.rejectTargetStageId) return s;
        const targetPos = indexById.get(s.rejectTargetStageId);
        if (targetPos === undefined || targetPos > i) {
          return { ...s, rejectTargetStageId: null };
        }
        return s;
      });
    });
    setSelectedIdx(nextIdx);
  };

  const removeStage = (idx: number) => {
    if (stages.length <= 1) {
      onNotify(t("wf.stageDeletedWarning"));
      return;
    }
    const removedId = stages[idx].id;
    setStages((prev) =>
      prev
        .filter((_, i) => i !== idx)
        .map((s) =>
          s.rejectTargetStageId === removedId
            ? { ...s, rejectTargetStageId: null }
            : s
        )
    );
    setSelectedIdx((prev) => Math.max(0, Math.min(prev, stages.length - 2)));
  };

  const handleSave = (asCustomCopy: boolean) => {
    const now = Date.now();
    const cleanedName = name.trim() || "Untitled Workflow";
    const id =
      isNew || asCustomCopy
        ? `custom-${now}`
        : template?.id ?? `custom-${now}`;
    onSave({
      id,
      name: asCustomCopy ? `${cleanedName} (Copy)` : cleanedName,
      description: description.trim(),
      builtin: isNew || asCustomCopy ? false : Boolean(template?.builtin),
      allowInteractiveControl: allowInteractive,
      stages,
      createdAt: isNew || asCustomCopy ? now : template?.createdAt ?? now,
      updatedAt: now,
    });
  };

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [onClose]);

  const handleExport = async () => {
    const payload = JSON.stringify(
      {
        name: name.trim(),
        description: description.trim(),
        allowInteractiveControl: allowInteractive,
        stages,
      },
      null,
      2
    );
    try {
      await navigator.clipboard.writeText(payload);
      onNotify(t("wf.toastExported"));
    } catch {
      onNotify(t("wf.toastImportError"));
    }
  };

  const insertVariable = (token: string) => {
    if (!selectedStage) return;
    const current = selectedStage.promptTemplate;
    updateStage(selectedIdx, {
      promptTemplate: current ? `${current}\n${token}` : token,
    });
  };

  const availableRejectTargets = stages
    .slice(0, selectedIdx + 1)
    .filter((s) => s.id !== selectedStage?.id || selectedIdx === 0);

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4"
      onClick={onClose}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="flex h-[84vh] w-full max-w-5xl flex-col overflow-hidden rounded-2xl border border-zinc-800 bg-zinc-900 shadow-2xl"
      >
        {/* Header */}
        <div className="flex shrink-0 items-center justify-between border-b border-zinc-800 px-5 py-3.5">
          <div className="flex items-center gap-2">
            <Sparkles className="h-4 w-4 text-indigo-400" />
            <div>
              <h2 className="text-sm font-semibold text-zinc-100">
                {isNew ? t("wf.editorTitleNew") : t("wf.editorTitleEdit")}
              </h2>
              {isBuiltin && (
                <p className="mt-0.5 text-micro text-indigo-300">
                  {t("wf.builtinEditableHint")}
                </p>
              )}
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="btn-icon-ghost p-1.5"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Meta row */}
        <div className="grid shrink-0 grid-cols-1 gap-3 border-b border-zinc-800/80 px-5 py-3 sm:grid-cols-2">
          <div>
            <label className="mb-1.5 block text-caption font-medium text-zinc-400">
              {t("wf.editorName")}
            </label>
            <input
              type="text"
              value={name}
              onChange={(e) => setName(e.target.value)}
              className="h-9 w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 text-xs text-zinc-100 outline-none focus:border-indigo-500/60"
            />
          </div>
          <div>
            <label className="mb-1.5 block text-caption font-medium text-zinc-400">
              {t("wf.editorDesc")}
            </label>
            <input
              type="text"
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              className="h-9 w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 text-xs text-zinc-100 outline-none focus:border-indigo-500/60"
            />
          </div>
          <label
            title={t("wf.allowInteractiveHint")}
            className="flex cursor-pointer items-center gap-2 text-xs text-zinc-300 sm:col-span-2"
          >
            <input
              type="checkbox"
              className="accent-indigo-500"
              checked={allowInteractive}
              onChange={(e) => setAllowInteractive(e.target.checked)}
            />
            <span className="font-medium">{t("wf.allowInteractive")}</span>
            <span className="text-micro text-zinc-500">
              {t("wf.allowInteractiveHint")}
            </span>
          </label>
        </div>

        {/* Two-column body */}
        <div className="flex min-h-0 flex-1 overflow-hidden">
          {/* Left stage pipeline list */}
          <div className="flex w-72 shrink-0 flex-col border-r border-zinc-800 p-3">
            <div className="mb-2 px-1">
              <span className="text-caption font-medium text-zinc-400">
                {t("wf.editorStages")} ({stages.length})
              </span>
            </div>

            <div className="flex-1 space-y-1.5 overflow-y-auto pr-0.5">
              {stages.map((st, idx) => {
                const active = idx === selectedIdx;
                const rejectTargetName = st.rejectTargetStageId
                  ? stages.find((x) => x.id === st.rejectTargetStageId)?.name
                  : null;
                return (
                  <div
                    key={st.id}
                    onClick={() => setSelectedIdx(idx)}
                    className={`session-card cursor-pointer rounded-xl p-2.5 ${
                      active
                        ? "session-card-active"
                        : "hover:bg-zinc-800/50"
                    }`}
                  >
                    <div className="flex items-start justify-between gap-1.5">
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1.5">
                          <span className="flex h-4 w-4 shrink-0 items-center justify-center rounded bg-zinc-800 text-micro font-semibold text-zinc-300">
                            {idx + 1}
                          </span>
                          <span className="truncate text-xs font-medium text-zinc-100">
                            {st.name}
                          </span>
                        </div>
                        <div className="mt-1.5 flex flex-wrap items-center gap-1 text-micro">
                          {st.kind === "agent" ? (
                            <span
                              className={`inline-flex items-center gap-1 rounded border px-1.5 py-0.5 font-medium ${SOURCE_META[st.source].badgeClass}`}
                            >
                              <Bot className="h-2.5 w-2.5" />
                              {SOURCE_META[st.source].label}
                            </span>
                          ) : (
                            <span className="inline-flex items-center gap-1 rounded border border-cyan-500/30 bg-cyan-500/15 px-1.5 py-0.5 font-medium text-cyan-300">
                              <Terminal className="h-2.5 w-2.5" />
                              {t("wf.kindCommand")}
                            </span>
                          )}
                          <span className="rounded bg-zinc-800/70 px-1.5 py-0.5 text-zinc-400">
                            {st.role === "reviewer"
                              ? t("wf.roleReviewer")
                              : t("wf.roleWorker")}
                          </span>
                          {st.pauseAfter && (
                            <span className="inline-flex items-center rounded bg-amber-500/15 px-1 py-0.5 text-amber-300">
                              <PauseCircle className="h-2.5 w-2.5" />
                            </span>
                          )}
                        </div>
                        {rejectTargetName && (
                          <div className="mt-1 inline-flex items-center gap-1 text-micro text-rose-300">
                            <CornerUpLeft className="h-2.5 w-2.5" />
                            {t("wf.rejectLoopHint", { target: rejectTargetName })}
                          </div>
                        )}
                      </div>

                      <div className="flex shrink-0 flex-col gap-0.5">
                        <Tooltip content="↑">
                          <button
                            type="button"
                            disabled={idx === 0}
                            onClick={(e) => {
                              e.stopPropagation();
                              moveStage(idx, -1);
                            }}
                            className="btn-icon-ghost p-0.5 disabled:opacity-25"
                          >
                            <ArrowUp className="h-3 w-3" />
                          </button>
                        </Tooltip>
                        <Tooltip content="↓">
                          <button
                            type="button"
                            disabled={idx === stages.length - 1}
                            onClick={(e) => {
                              e.stopPropagation();
                              moveStage(idx, 1);
                            }}
                            className="btn-icon-ghost p-0.5 disabled:opacity-25"
                          >
                            <ArrowDown className="h-3 w-3" />
                          </button>
                        </Tooltip>
                        <Tooltip content={t("wf.deleteBtn")}>
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              removeStage(idx);
                            }}
                            className="rounded p-0.5 text-zinc-500 hover:bg-rose-500/15 hover:text-rose-300"
                          >
                            <Trash2 className="h-3 w-3" />
                          </button>
                        </Tooltip>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>

            <div className="mt-3 grid grid-cols-1 gap-1.5 border-t border-zinc-800 pt-3">
              <button
                type="button"
                onClick={() => {
                  const next = [...stages, createDefaultAgentStage(stages.length)];
                  setStages(next);
                  setSelectedIdx(next.length - 1);
                }}
                className="inline-flex h-8 items-center justify-center gap-1.5 rounded-lg border border-zinc-700 bg-zinc-800/80 text-xs font-medium text-zinc-200 transition hover:bg-zinc-800"
              >
                <Plus className="h-3.5 w-3.5" />
                {t("wf.editorAddAgent")}
              </button>
              <button
                type="button"
                onClick={() => {
                  const next = [
                    ...stages,
                    createDefaultCommandStage(stages.length),
                  ];
                  setStages(next);
                  setSelectedIdx(next.length - 1);
                }}
                className="inline-flex h-8 items-center justify-center gap-1.5 rounded-lg border border-cyan-500/30 bg-cyan-500/10 text-xs font-medium text-cyan-300 transition hover:bg-cyan-500/20"
              >
                <Terminal className="h-3.5 w-3.5" />
                {t("wf.editorAddCommand")}
              </button>
            </div>
          </div>

          {/* Right stage editor */}
          {selectedStage && (
            <div className="flex-1 space-y-4 overflow-y-auto p-5">
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                <div>
                  <label className="mb-1.5 block text-caption font-medium text-zinc-400">
                    {t("wf.editorStageName")}
                  </label>
                  <input
                    type="text"
                    value={selectedStage.name}
                    onChange={(e) =>
                      updateStage(selectedIdx, { name: e.target.value })
                    }
                    className="h-9 w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 text-xs text-zinc-100 outline-none focus:border-indigo-500/60"
                  />
                </div>
                <div>
                  <label className="mb-1.5 block text-caption font-medium text-zinc-400">
                    {t("wf.editorKind")}
                  </label>
                  <SelectField
                    value={selectedStage.kind}
                    onChange={(e) => {
                      const nextKind = e.target.value as StageKind;
                      updateStage(selectedIdx, {
                        kind: nextKind,
                        role:
                          nextKind === "command"
                            ? "reviewer"
                            : selectedStage.role,
                      });
                    }}
                  >
                    <option value="agent">{t("wf.kindAgent")}</option>
                    <option value="command">{t("wf.kindCommand")}</option>
                  </SelectField>
                </div>
                <div>
                  <label className="mb-1.5 block text-caption font-medium text-zinc-400">
                    {t("wf.editorRole")}
                  </label>
                  <SelectField
                    value={selectedStage.role}
                    disabled={selectedStage.kind === "command"}
                    onChange={(e) =>
                      updateStage(selectedIdx, {
                        role: e.target.value as StageRole,
                      })
                    }
                  >
                    <option value="worker">{t("wf.roleWorker")}</option>
                    <option value="reviewer">{t("wf.roleReviewer")}</option>
                  </SelectField>
                </div>
              </div>

              {selectedStage.kind === "agent" ? (
                <>
                  {/* NewChatModal-style 3-column CLI picker */}
                  <div>
                    <label className="mb-1.5 block text-caption font-medium text-zinc-400">
                      {t("wf.editorCli")}
                    </label>
                    <div className="grid grid-cols-3 gap-2">
                      {CLI_SOURCES.map((src) => {
                        const meta = SOURCE_META[src];
                        const cliInfo = clis.find((c) => c.source === src);
                        const installed = Boolean(cliInfo?.installed);
                        const active = selectedStage.source === src;
                        return (
                          <button
                            type="button"
                            key={src}
                            onClick={() =>
                              updateStage(selectedIdx, {
                                source: src,
                                model: null,
                                reasoningEffort: "default",
                              })
                            }
                            className={`flex flex-col items-start rounded-xl border p-2.5 text-left transition ${
                              active
                                ? "border-indigo-500/70 bg-indigo-500/15 text-zinc-100"
                                : "border-zinc-800 bg-zinc-950/60 text-zinc-400 hover:border-zinc-700 hover:text-zinc-200"
                            }`}
                          >
                            <div className="flex w-full items-center justify-between">
                              <span className="text-xs font-semibold">
                                {meta.label}
                              </span>
                              <span
                                className={`h-2 w-2 rounded-full ${
                                  installed ? meta.dotClass : "bg-zinc-600"
                                }`}
                              />
                            </div>
                            <span className="mt-1 max-w-full truncate font-mono text-micro text-zinc-500">
                              {installed
                                ? cliInfo?.version || t("cliModal.installed")
                                : t("newChat.notInstalled")}
                            </span>
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    <div>
                      <label className="mb-1.5 flex items-center gap-1.5 text-caption font-medium text-zinc-400">
                        <Cpu className="h-3.5 w-3.5" />
                        {t("wf.editorModel")}
                      </label>
                      <ModelEffortPicker
                        variant="modal"
                        placement="bottom"
                        models={modelsBySource[selectedStage.source] ?? []}
                        model={selectedStage.model ?? ""}
                        reasoningEffort={selectedStage.reasoningEffort}
                        onChangeModel={(m) =>
                          updateStage(selectedIdx, { model: m || null })
                        }
                        onChangeEffort={(eff: ReasoningEffort) =>
                          updateStage(selectedIdx, { reasoningEffort: eff })
                        }
                      />
                    </div>

                    <div>
                      <label className="mb-1.5 flex items-center gap-1.5 text-caption font-medium text-zinc-400">
                        <Shield className="h-3.5 w-3.5" />
                        {t("wf.editorMode")}
                      </label>
                      <SelectField
                        value={selectedStage.executionMode}
                        onChange={(e) =>
                          updateStage(selectedIdx, {
                            executionMode: e.target.value as ExecutionMode,
                          })
                        }
                      >
                        {modeOptions.map((opt) => (
                          <option key={opt.value} value={opt.value}>
                            {opt.label}
                          </option>
                        ))}
                      </SelectField>
                    </div>
                  </div>

                  <div>
                    <div className="mb-1.5 flex flex-wrap items-center justify-between gap-2">
                      <label className="text-caption font-medium text-zinc-400">
                        {t("wf.editorPrompt")}
                      </label>
                      <div className="flex flex-wrap items-center gap-1 text-micro">
                        <span className="text-zinc-500">
                          {t("wf.editorInsertVar")}
                        </span>
                        {[
                          "{{goal}}",
                          "{{project_profile}}",
                          "{{prev_output}}",
                          "{{git_diff}}",
                          "{{command_output}}",
                          "{{reject_feedback}}",
                          ...stages
                            .slice(0, selectedIdx)
                            .map((s) => `{{stage.${s.id}.output}}`),
                        ].map((tok) => (
                          <button
                            key={tok}
                            type="button"
                            onClick={() => insertVariable(tok)}
                            className="rounded-md border border-zinc-800 bg-zinc-950/70 px-1.5 py-0.5 font-mono text-zinc-400 transition hover:border-indigo-500/50 hover:text-indigo-300"
                          >
                            {tok}
                          </button>
                        ))}
                      </div>
                    </div>
                    <textarea
                      rows={8}
                      value={selectedStage.promptTemplate}
                      onChange={(e) =>
                        updateStage(selectedIdx, {
                          promptTemplate: e.target.value,
                        })
                      }
                      className="w-full resize-y rounded-xl border border-zinc-800 bg-zinc-950 px-3 py-2.5 font-mono text-xs leading-relaxed text-zinc-100 outline-none focus:border-indigo-500/60"
                    />
                  </div>

                  <label className="flex cursor-pointer items-center gap-2 text-xs text-zinc-300">
                    <input
                      type="checkbox"
                      checked={selectedStage.reuseSessionOnRetry}
                      onChange={(e) =>
                        updateStage(selectedIdx, {
                          reuseSessionOnRetry: e.target.checked,
                        })
                      }
                      className="accent-indigo-500"
                    />
                    {t("wf.editorReuseSession")}
                  </label>

                  <div className="msg-card rounded-xl border p-3.5">
                    <div className="mb-2 text-caption font-medium text-zinc-400">
                      {t("wf.editorContext")}
                    </div>
                    <div className="grid grid-cols-2 gap-2 text-xs text-zinc-300">
                      <label className="flex cursor-pointer items-center gap-2">
                        <input
                          type="checkbox"
                          className="accent-indigo-500"
                          checked={selectedStage.context.includeGoal}
                          onChange={(e) =>
                            updateStageContext(selectedIdx, {
                              includeGoal: e.target.checked,
                            })
                          }
                        />
                        {t("wf.ctxGoal")}
                      </label>
                      <label className="flex cursor-pointer items-center gap-2">
                        <input
                          type="checkbox"
                          className="accent-indigo-500"
                          checked={selectedStage.context.includePreviousOutput}
                          onChange={(e) =>
                            updateStageContext(selectedIdx, {
                              includePreviousOutput: e.target.checked,
                            })
                          }
                        />
                        {t("wf.ctxPrev")}
                      </label>
                      <label className="flex cursor-pointer items-center gap-2">
                        <input
                          type="checkbox"
                          className="accent-indigo-500"
                          checked={selectedStage.context.includeGitDiff}
                          onChange={(e) =>
                            updateStageContext(selectedIdx, {
                              includeGitDiff: e.target.checked,
                            })
                          }
                        />
                        {t("wf.ctxDiff")}
                      </label>
                      <label className="flex cursor-pointer items-center gap-2">
                        <input
                          type="checkbox"
                          className="accent-indigo-500"
                          checked={selectedStage.context.includeCommandOutput}
                          onChange={(e) =>
                            updateStageContext(selectedIdx, {
                              includeCommandOutput: e.target.checked,
                            })
                          }
                        />
                        {t("wf.ctxCmd")}
                      </label>
                    </div>
                  </div>
                </>
              ) : (
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-4">
                  <div className="sm:col-span-3">
                    <label className="mb-1.5 block text-caption font-medium text-zinc-400">
                      {t("wf.editorCommand")}
                    </label>
                    <input
                      type="text"
                      value={selectedStage.command ?? ""}
                      placeholder={t("wf.editorCommandPlaceholder")}
                      onChange={(e) =>
                        updateStage(selectedIdx, { command: e.target.value })
                      }
                      className="h-9 w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 font-mono text-xs text-zinc-100 outline-none focus:border-indigo-500/60"
                    />
                  </div>
                  <div>
                    <label className="mb-1.5 block text-caption font-medium text-zinc-400">
                      {t("wf.editorTimeout")}
                    </label>
                    <input
                      type="number"
                      min={5}
                      max={3600}
                      value={selectedStage.timeoutSeconds}
                      onChange={(e) =>
                        updateStage(selectedIdx, {
                          timeoutSeconds: Math.max(
                            5,
                            Number(e.target.value) || 300
                          ),
                        })
                      }
                      className="h-9 w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 text-xs text-zinc-100 outline-none focus:border-indigo-500/60"
                    />
                  </div>
                </div>
              )}

              {/* Flow & approval controls */}
              <div className="msg-card space-y-3 rounded-xl border p-3.5">
                <div className="text-caption font-medium text-zinc-400">
                  {t("wf.editorFlow")}
                </div>

                <label className="flex cursor-pointer items-center gap-2 text-xs text-zinc-200">
                  <input
                    type="checkbox"
                    className="accent-indigo-500"
                    checked={selectedStage.pauseAfter}
                    onChange={(e) =>
                      updateStage(selectedIdx, { pauseAfter: e.target.checked })
                    }
                  />
                  {t("wf.editorPauseAfter")}
                </label>

                {selectedStage.kind === "agent" && (
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    <div>
                      <label className="mb-1.5 block text-micro text-zinc-400">
                        {t("wf.editorIdleTimeout")}
                      </label>
                      <input
                        type="number"
                        min={30}
                        max={3600}
                        value={selectedStage.idleTimeoutSeconds ?? 300}
                        onChange={(e) =>
                          updateStage(selectedIdx, {
                            idleTimeoutSeconds: Math.max(
                              30,
                              Number(e.target.value) || 300
                            ),
                          })
                        }
                        className="h-9 w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 text-xs text-zinc-100 outline-none focus:border-indigo-500/60"
                      />
                    </div>
                    <div>
                      <label className="mb-1.5 block text-micro text-zinc-400">
                        {t("wf.editorHardTimeout")}
                      </label>
                      <input
                        type="number"
                        min={0}
                        max={14400}
                        value={selectedStage.timeoutSeconds}
                        onChange={(e) => {
                          const raw = Number(e.target.value);
                          updateStage(selectedIdx, {
                            timeoutSeconds: Number.isFinite(raw)
                              ? Math.max(0, raw)
                              : 1800,
                          });
                        }}
                        className="h-9 w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 text-xs text-zinc-100 outline-none focus:border-indigo-500/60"
                      />
                    </div>
                  </div>
                )}

                {(selectedStage.role === "reviewer" ||
                  selectedStage.kind === "command") && (
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    <div>
                      <label className="mb-1.5 block text-micro text-zinc-400">
                        {t("wf.editorRejectTarget")}
                      </label>
                      <SelectField
                        value={selectedStage.rejectTargetStageId ?? ""}
                        onChange={(e) =>
                          updateStage(selectedIdx, {
                            rejectTargetStageId: e.target.value || null,
                          })
                        }
                      >
                        <option value="">{t("wf.editorNoTarget")}</option>
                        {availableRejectTargets.map((tStage) => (
                          <option key={tStage.id} value={tStage.id}>
                            {stages.indexOf(tStage) + 1}. {tStage.name}
                          </option>
                        ))}
                      </SelectField>
                    </div>
                    <div>
                      <label className="mb-1.5 block text-micro text-zinc-400">
                        {t("wf.editorMaxLoops")}
                      </label>
                      <input
                        type="number"
                        min={0}
                        max={10}
                        value={selectedStage.maxRejectLoops}
                        onChange={(e) =>
                          updateStage(selectedIdx, {
                            maxRejectLoops: Math.max(
                              0,
                              Math.min(10, Number(e.target.value) || 0)
                            ),
                          })
                        }
                        className="h-9 w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 text-xs text-zinc-100 outline-none focus:border-indigo-500/60"
                      />
                    </div>
                  </div>
                )}
              </div>
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="flex shrink-0 items-center justify-between border-t border-zinc-800 px-5 py-3">
          <button
            type="button"
            onClick={() => void handleExport()}
            className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-zinc-700 bg-zinc-800/80 px-3 text-xs font-medium text-zinc-300 transition hover:bg-zinc-800 hover:text-zinc-100"
          >
            <Copy className="h-3.5 w-3.5" />
            {t("wf.exportJson")}
          </button>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={onClose}
              className="h-8 rounded-lg border border-zinc-700 bg-zinc-800/80 px-3 text-xs font-medium text-zinc-300 transition hover:bg-zinc-800 hover:text-zinc-100"
            >
              {t("common.cancel")}
            </button>
            {!isNew && (
              <button
                type="button"
                onClick={() => handleSave(true)}
                className="h-8 rounded-lg border border-zinc-700 bg-zinc-800/80 px-3 text-xs font-medium text-zinc-200 transition hover:bg-zinc-800 hover:text-zinc-100"
              >
                {t("wf.editorSaveAsCopy")}
              </button>
            )}
            <button
              type="button"
              onClick={() => handleSave(false)}
              className="h-8 rounded-lg bg-indigo-500 px-4 text-xs font-medium text-white transition hover:bg-indigo-400"
            >
              {t("wf.editorSave")}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
