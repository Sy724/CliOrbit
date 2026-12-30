import { useEffect, useRef, useState } from "react";
import {
  ArrowRight,
  Cpu,
  FolderGit2,
  FolderSearch,
  GitFork,
  Loader2,
  Paperclip,
  PauseCircle,
  Play,
  Sparkles,
  Terminal,
  Wand2,
  Workflow,
  X,
  Zap,
} from "lucide-react";
import { api, SOURCE_META } from "../../api";
import { useI18n } from "../../i18n";
import { useAttachmentInput } from "../../hooks/useAttachmentInput";
import { buildPromptWithAttachments } from "../../utils/attachments";
import { ComposerAttachmentList } from "../AttachmentStrip";
import { SelectField } from "../SelectField";
import { Tooltip } from "../Tooltip";
import type {
  CliSource,
  DetectedCli,
  WorkflowCostTier,
  WorkflowStage,
  WorkflowTemplate,
  WorkspaceProfile,
  WorkspaceStat,
} from "../../types";

interface WorkflowLaunchModalProps {
  template: WorkflowTemplate;
  templates?: WorkflowTemplate[];
  clis: DetectedCli[];
  workspaces: WorkspaceStat[];
  defaultWorkspace: string | null;
  initialGoal?: string;
  onLaunch: (params: {
    templateId: string;
    workspacePath: string;
    goal: string;
    stagesOverride: WorkflowStage[] | null;
    reuseSameCliSession: boolean;
    allowInteractiveControl: boolean;
    costTier: WorkflowCostTier;
    maxBudgetUsd: number | null;
    useWorktree: boolean;
  }) => void;
  onClose: () => void;
}

const CLI_SOURCES: CliSource[] = ["codex", "claude", "agy"];

function adaptStagesForProfile(
  rawStages: WorkflowStage[],
  workspaceProfile: WorkspaceProfile | null,
  installedSources: CliSource[]
): { stages: WorkflowStage[]; notes: string[]; changed: boolean } {
  const notes: string[] = [];
  let changed = false;
  const stages = rawStages.map((st) => {
    if (
      st.kind === "agent" &&
      installedSources.length > 0 &&
      !installedSources.includes(st.source)
    ) {
      const fallback = installedSources[0];
      notes.push(
        `${st.name}: ${SOURCE_META[st.source].label} → ${SOURCE_META[fallback].label}`
      );
      changed = true;
      return { ...st, source: fallback, model: null };
    }
    if (
      workspaceProfile &&
      st.kind === "command" &&
      workspaceProfile.recommendedVerifyCommand &&
      (!st.command ||
        ((st.command === "pnpm test" || st.command === "npm test") &&
          !workspaceProfile.verifyCommands.some((c) => c.command === st.command)))
    ) {
      notes.push(`${st.name}: ${workspaceProfile.recommendedVerifyCommand}`);
      changed = true;
      return { ...st, command: workspaceProfile.recommendedVerifyCommand };
    }
    return st;
  });
  return { stages, notes, changed };
}

export function WorkflowLaunchModal({
  template,
  templates,
  clis,
  workspaces,
  defaultWorkspace,
  initialGoal = "",
  onLaunch,
  onClose,
}: WorkflowLaunchModalProps) {
  const { t } = useI18n();
  const availableTemplates =
    templates && templates.length > 0 ? templates : [template];
  const [selectedTemplateId, setSelectedTemplateId] = useState(template.id);
  const activeTemplate =
    availableTemplates.find((tpl) => tpl.id === selectedTemplateId) ?? template;
  const [workspacePath, setWorkspacePath] = useState(
    defaultWorkspace || workspaces[0]?.workspacePath || ""
  );
  const [goal, setGoal] = useState(initialGoal);
  const [stages, setStages] = useState<WorkflowStage[]>(() =>
    template.stages.map((s) => ({ ...s, context: { ...s.context } }))
  );
  const [overridden, setOverridden] = useState(false);
  const [costTier, setCostTier] = useState<WorkflowCostTier>("standard");
  const [reuseSameCli, setReuseSameCli] = useState(true);
  const [allowInteractive, setAllowInteractive] = useState<boolean>(
    activeTemplate.allowInteractiveControl ?? true
  );
  const [useWorktree, setUseWorktree] = useState(() => {
    try {
      return localStorage.getItem("cliorbit.wf.useWorktree") === "1";
    } catch {
      return false;
    }
  });
  const [budgetInput, setBudgetInput] = useState("");
  const [profile, setProfile] = useState<WorkspaceProfile | null>(null);
  const [adaptNotes, setAdaptNotes] = useState<string[]>([]);
  const [rationale, setRationale] = useState<string | null>(null);
  const [designingAi, setDesigningAi] = useState(false);
  const goalCardRef = useRef<HTMLDivElement>(null);
  const {
    attachments,
    isDraggingOver,
    uploading,
    pickFiles,
    handlePaste,
    removeAttachment,
    clearAttachments,
    dragHandlers,
  } = useAttachmentInput({ containerRef: goalCardRef });

  const installedSources = CLI_SOURCES.filter((src) =>
    clis.some((c) => c.source === src && c.installed)
  );

  const handleSelectTemplate = (nextId: string) => {
    const nextTpl = availableTemplates.find((tpl) => tpl.id === nextId);
    if (!nextTpl) return;
    setSelectedTemplateId(nextTpl.id);
    setAllowInteractive(nextTpl.allowInteractiveControl ?? true);
    const cloned = nextTpl.stages.map((s) => ({
      ...s,
      context: { ...s.context },
    }));
    const adapted = adaptStagesForProfile(cloned, profile, installedSources);
    setStages(adapted.stages);
    setAdaptNotes(adapted.notes);
    setOverridden(adapted.changed);
    setRationale(null);
  };

  // Auto-profile workspace & intelligently adapt unavailable CLIs or generic test commands
  useEffect(() => {
    const ws = workspacePath.trim();
    if (!ws) {
      setProfile(null);
      return;
    }
    let cancelled = false;
    api
      .inspectWorkspaceProfile(ws)
      .then((p) => {
        if (cancelled) return;
        setProfile(p);
        let adaptedResult: { notes: string[]; changed: boolean } | null = null;
        setStages((prev) => {
          const adapted = adaptStagesForProfile(prev, p, installedSources);
          adaptedResult = { notes: adapted.notes, changed: adapted.changed };
          return adapted.stages;
        });
        if (adaptedResult && (adaptedResult as { changed: boolean }).changed) {
          setOverridden(true);
          setAdaptNotes((adaptedResult as { notes: string[] }).notes);
        }
      })
      .catch(() => {
        if (!cancelled) setProfile(null);
      });
    return () => {
      cancelled = true;
    };
  }, [workspacePath]);

  const handleBrowse = async () => {
    try {
      const picked = await api.pickDirectory();
      if (picked) setWorkspacePath(picked);
    } catch {
      // cancelled
    }
  };

  const handleSmartMatch = async (tierOverride?: WorkflowCostTier) => {
    if (!goal.trim() || !workspacePath.trim()) return;
    const tier = tierOverride ?? costTier;
    try {
      const rec = await api.recommendWorkflowPlan(
        goal.trim(),
        workspacePath.trim(),
        tier
      );
      setStages(rec.stages);
      setProfile(rec.profile);
      setRationale(rec.rationale);
      setAdaptNotes([]);
      setOverridden(true);
    } catch {
      // ignore
    }
  };

  const handleAiDesign = async () => {
    if (!goal.trim() || !workspacePath.trim() || designingAi) return;
    setDesigningAi(true);
    try {
      const rec = await api.aiGenerateWorkflowPlan(
        goal.trim(),
        workspacePath.trim(),
        null
      );
      setStages(rec.stages);
      setProfile(rec.profile);
      setRationale(rec.rationale);
      setAdaptNotes([]);
      setOverridden(true);
    } finally {
      setDesigningAi(false);
    }
  };

  const handleApplyCommandChip = (cmd: string) => {
    setStages((prev) => {
      const hasCmd = prev.some((s) => s.kind === "command");
      if (hasCmd) {
        return prev.map((s) =>
          s.kind === "command" ? { ...s, command: cmd } : s
        );
      }
      const insertAt = Math.max(0, prev.length - 1);
      const targetId = prev[Math.max(0, insertAt - 1)]?.id ?? prev[0]?.id ?? null;
      const gate: WorkflowStage = {
        id: `cmd-${Date.now()}`,
        name: "自动验证门禁",
        kind: "command",
        role: "reviewer",
        source: installedSources[0] ?? "agy",
        model: null,
        reasoningEffort: "default",
        executionMode: "default",
        promptTemplate: "",
        reuseSessionOnRetry: true,
        command: cmd,
        timeoutSeconds: 300,
        context: {
          includeGoal: false,
          includePreviousOutput: false,
          includeGitDiff: false,
          includeCommandOutput: false,
        },
        pauseAfter: false,
        rejectTargetStageId: targetId,
        maxRejectLoops: 2,
      };
      return [...prev.slice(0, insertAt), gate, ...prev.slice(insertAt)];
    });
    setOverridden(true);
  };

  const handleOverrideSource = (idx: number, nextSource: CliSource) => {
    setStages((prev) =>
      prev.map((s, i) =>
        i === idx ? { ...s, source: nextSource, model: null } : s
      )
    );
    setOverridden(true);
  };

  const canSubmit = workspacePath.trim().length > 0 && goal.trim().length > 0;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4"
      onClick={onClose}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="flex max-h-[88vh] w-full max-w-2xl flex-col overflow-hidden rounded-2xl border border-zinc-800 bg-zinc-900 p-5 shadow-2xl space-y-4"
      >
        <div className="flex items-start justify-between gap-3">
          <div className="flex items-center gap-2">
            <Sparkles className="h-4 w-4 shrink-0 text-indigo-400" />
            <div>
              <h2 className="text-sm font-semibold text-zinc-100">
                {t("wf.launchTitle")} · {activeTemplate.name}
              </h2>
              {activeTemplate.description && (
                <p className="mt-0.5 text-micro text-zinc-400">
                  {activeTemplate.description}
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

        <div className="flex-1 space-y-4 overflow-y-auto pr-0.5">
          {/* Workflow Template Picker */}
          {availableTemplates.length > 1 && (
            <div>
              <label className="mb-1.5 flex items-center gap-1.5 text-caption font-medium text-zinc-400">
                <Workflow className="h-3.5 w-3.5" />
                {t("wf.launchTemplate")}
              </label>
              <SelectField
                value={activeTemplate.id}
                onChange={(e) => handleSelectTemplate(e.target.value)}
              >
                {availableTemplates.map((tpl) => (
                  <option key={tpl.id} value={tpl.id}>
                    {tpl.name} ·{" "}
                    {t("wf.launchTemplateStageCount", {
                      count: tpl.stages.length,
                    })}
                  </option>
                ))}
              </SelectField>
              {activeTemplate.description && (
                <p className="mt-1 text-micro text-zinc-500">
                  {activeTemplate.description}
                </p>
              )}
            </div>
          )}

          {/* Workspace */}
          <div>
            <label className="mb-1.5 flex items-center gap-1.5 text-caption font-medium text-zinc-400">
              <FolderGit2 className="h-3.5 w-3.5" />
              {t("wf.launchWorkspace")}
            </label>
            <div className="flex items-center gap-2">
              <SelectField
                value={
                  workspaces.some((w) => w.workspacePath === workspacePath)
                    ? workspacePath
                    : "__custom__"
                }
                onChange={(e) => {
                  if (e.target.value !== "__custom__") {
                    setWorkspacePath(e.target.value);
                  }
                }}
              >
                {workspaces.map((w) => (
                  <option key={w.workspacePath} value={w.workspacePath}>
                    {w.displayName} — {w.workspacePath}
                  </option>
                ))}
                {workspacePath &&
                  !workspaces.some((w) => w.workspacePath === workspacePath) && (
                    <option value="__custom__">{workspacePath}</option>
                  )}
              </SelectField>
              <button
                type="button"
                onClick={() => void handleBrowse()}
                className="inline-flex h-9 shrink-0 items-center gap-1.5 rounded-lg border border-zinc-700 bg-zinc-800/80 px-3 text-xs font-medium text-zinc-200 transition hover:bg-zinc-800"
              >
                <FolderSearch className="h-3.5 w-3.5" />
                {t("common.browse")}
              </button>
            </div>

            {/* Auto-detected project stack & quick verify command chips */}
            {profile &&
              (profile.languages.length > 0 ||
                profile.frameworks.length > 0 ||
                profile.verifyCommands.length > 0) && (
                <div className="mt-2 flex flex-wrap items-center gap-1.5 text-micro">
                  <span className="inline-flex items-center gap-1 text-zinc-500">
                    <Cpu className="h-3 w-3" />
                    {t("wf.detectedStack")}:
                  </span>
                  {[...profile.languages, ...profile.frameworks].map((tag) => (
                    <span
                      key={tag}
                      className="rounded-md border border-zinc-700/70 bg-zinc-800/70 px-1.5 py-0.5 text-micro font-medium text-zinc-300"
                    >
                      {tag}
                    </span>
                  ))}
                  {profile.packageManager && (
                    <span className="rounded-md bg-indigo-500/15 px-1.5 py-0.5 font-mono text-micro text-indigo-300">
                      {profile.packageManager}
                    </span>
                  )}
                  {profile.verifyCommands.length > 0 && (
                    <>
                      <span className="ml-1 text-zinc-500">
                        {t("wf.detectedCommands")}:
                      </span>
                      {profile.verifyCommands.slice(0, 3).map((cmd) => (
                        <button
                          key={cmd.command}
                          type="button"
                          onClick={() => handleApplyCommandChip(cmd.command)}
                          className="inline-flex items-center gap-1 rounded-md border border-cyan-500/30 bg-cyan-500/10 px-1.5 py-0.5 font-mono text-micro text-cyan-300 transition hover:bg-cyan-500/20"
                        >
                          <Terminal className="h-2.5 w-2.5" />
                          {cmd.command}
                        </button>
                      ))}
                    </>
                  )}
                </div>
              )}
          </div>

          {/* Goal */}
          <div>
            <div className="mb-1.5 flex items-center justify-between gap-2">
              <label className="text-caption font-medium text-zinc-400">
                {t("wf.launchGoal")}
              </label>
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  disabled={!canSubmit}
                  onClick={() => void handleSmartMatch()}
                  className="inline-flex items-center gap-1 rounded-md border border-indigo-500/35 bg-indigo-500/15 px-2 py-0.5 text-micro font-medium text-indigo-300 transition hover:bg-indigo-500/25 disabled:opacity-40"
                >
                  <Zap className="h-3 w-3" />
                  {t("wf.smartRecommendBtn")}
                </button>
                <button
                  type="button"
                  disabled={!canSubmit || designingAi}
                  onClick={() => void handleAiDesign()}
                  className="inline-flex items-center gap-1 rounded-md border border-purple-500/35 bg-purple-500/15 px-2 py-0.5 text-micro font-medium text-purple-300 transition hover:bg-purple-500/25 disabled:opacity-40"
                >
                  {designingAi ? (
                    <Loader2 className="h-3 w-3 animate-spin" />
                  ) : (
                    <Wand2 className="h-3 w-3" />
                  )}
                  {designingAi
                    ? t("wf.smartAiGenerating")
                    : t("wf.smartAiGenerateBtn")}
                </button>
              </div>
            </div>
            <div
              ref={goalCardRef}
              {...dragHandlers}
              className={`relative rounded-xl border bg-zinc-950 p-2.5 transition ${
                isDraggingOver
                  ? "border-indigo-400 ring-2 ring-indigo-500/40"
                  : "border-zinc-800 focus-within:border-indigo-500/60"
              }`}
            >
              {isDraggingOver && (
                <div className="pointer-events-none absolute inset-0 z-20 flex items-center justify-center rounded-xl bg-indigo-500/12 text-xs font-medium text-indigo-200 backdrop-blur-[1px]">
                  {t("attachment.dropHint")}
                </div>
              )}
              <ComposerAttachmentList
                attachments={attachments}
                onRemove={removeAttachment}
              />
              <textarea
                rows={4}
                autoFocus
                value={goal}
                onPaste={handlePaste}
                onChange={(e) => setGoal(e.target.value)}
                placeholder={t("wf.smartPlaceholder")}
                className="composer-textarea w-full resize-y border-none bg-transparent text-xs leading-relaxed text-zinc-100 outline-none placeholder:text-zinc-500"
              />
              <div className="mt-1.5 flex items-center justify-start">
                <Tooltip content={t("attachment.uploadTooltip")} side="top">
                  <button
                    type="button"
                    disabled={uploading}
                    onClick={() => void pickFiles()}
                    className="inline-flex h-7 items-center gap-1 rounded-lg border border-zinc-800 bg-zinc-900/80 px-2 text-caption text-zinc-400 transition hover:text-zinc-200 disabled:opacity-50"
                  >
                    {uploading ? (
                      <Loader2 className="h-3 w-3 animate-spin" />
                    ) : (
                      <Paperclip className="h-3 w-3" />
                    )}
                    {t("attachment.uploadBtn")}
                  </button>
                </Tooltip>
              </div>
            </div>
          </div>

          {/* Smart rationale / adaptation note */}
          {(rationale || adaptNotes.length > 0) && (
            <div className="msg-card rounded-xl border border-indigo-500/30 bg-indigo-500/10 px-3 py-2 text-micro leading-relaxed text-zinc-200">
              {rationale && (
                <p>
                  <span className="font-semibold text-indigo-300">
                    {t("wf.smartRationale")}：
                  </span>
                  {rationale}
                </p>
              )}
              {adaptNotes.length > 0 && (
                <p className={rationale ? "mt-1 text-zinc-400" : "text-zinc-300"}>
                  <span className="font-medium text-amber-300">
                    {t("wf.smartAdaptedHint")}：
                  </span>
                  {adaptNotes.join(" · ")}
                </p>
              )}
            </div>
          )}

          {/* Token strategy controls */}
          <div className="msg-card flex flex-wrap items-center justify-between gap-3 rounded-xl border px-3 py-2.5">
            <div className="grid grid-cols-3 gap-1 rounded-lg bg-zinc-900/90 p-0.5">
              {(["eco", "standard", "strict"] as const).map((tier) => (
                <button
                  key={tier}
                  type="button"
                  onClick={() => {
                    setCostTier(tier);
                    if (goal.trim() && workspacePath.trim()) {
                      void handleSmartMatch(tier);
                    }
                  }}
                  className={`rounded-md px-2.5 py-1 text-micro font-medium transition ${
                    costTier === tier
                      ? "bg-zinc-800 text-zinc-100 shadow-xs"
                      : "text-zinc-500 hover:text-zinc-300"
                  }`}
                >
                  {t(`wf.tier.${tier}`)}
                </button>
              ))}
            </div>

            <div className="flex flex-wrap items-center gap-3 text-micro text-zinc-300">
              <label
                className="flex cursor-pointer items-center gap-1.5"
                title={t("wf.useWorktreeHint")}
              >
                <input
                  type="checkbox"
                  className="accent-cyan-500"
                  checked={useWorktree}
                  onChange={(e) => {
                    const checked = e.target.checked;
                    setUseWorktree(checked);
                    try {
                      localStorage.setItem(
                        "cliorbit.wf.useWorktree",
                        checked ? "1" : "0"
                      );
                    } catch {
                      // ignore
                    }
                  }}
                />
                <GitFork className="h-3 w-3 text-cyan-400" />
                <span>{t("wf.useWorktree")}</span>
              </label>
              <label className="flex cursor-pointer items-center gap-1.5">
                <input
                  type="checkbox"
                  className="accent-indigo-500"
                  checked={reuseSameCli}
                  onChange={(e) => setReuseSameCli(e.target.checked)}
                />
                <span>{t("wf.reuseSameCli")}</span>
              </label>
              <label
                title={t("wf.allowInteractiveHint")}
                className="flex cursor-pointer items-center gap-1.5"
              >
                <input
                  type="checkbox"
                  className="accent-indigo-500"
                  checked={allowInteractive}
                  onChange={(e) => setAllowInteractive(e.target.checked)}
                />
                <span>{t("wf.allowInteractive")}</span>
              </label>
              <div className="flex items-center gap-1.5">
                <span className="text-zinc-500">{t("wf.budgetLabel")}</span>
                <input
                  type="number"
                  min={0.01}
                  step={0.1}
                  value={budgetInput}
                  onChange={(e) => setBudgetInput(e.target.value)}
                  placeholder={t("wf.budgetPlaceholder")}
                  className="h-7 w-24 rounded-md border border-zinc-800 bg-zinc-950/70 px-2 font-mono text-micro text-zinc-100 outline-none focus:border-indigo-500/60"
                />
              </div>
            </div>
          </div>

          {/* Stage preview & CLI selector */}
          <div className="msg-card space-y-2 rounded-xl border p-3">
            <div className="text-caption font-medium text-zinc-400">
              {t("wf.launchStagesPreview")}
            </div>
            <div className="space-y-1.5">
              {stages.map((st, idx) => (
                <div
                  key={st.id}
                  className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-zinc-800/70 bg-zinc-900/50 px-2.5 py-2 text-xs"
                >
                  <div className="flex min-w-0 items-center gap-2">
                    <span className="flex h-4 w-4 shrink-0 items-center justify-center rounded bg-zinc-800 text-micro font-semibold text-zinc-300">
                      {idx + 1}
                    </span>
                    <span className="truncate font-medium text-zinc-100">
                      {st.name}
                    </span>
                    {st.kind === "command" ? (
                      <div className="inline-flex items-center gap-1 rounded border border-cyan-500/30 bg-cyan-500/10 px-1.5 py-0.5 text-micro text-cyan-300">
                        <Terminal className="h-2.5 w-2.5 shrink-0" />
                        <input
                          type="text"
                          value={st.command ?? ""}
                          onChange={(e) => {
                            const val = e.target.value;
                            setStages((prev) =>
                              prev.map((s, i) =>
                                i === idx ? { ...s, command: val } : s
                              )
                            );
                            setOverridden(true);
                          }}
                          className="w-40 bg-transparent font-mono text-micro text-cyan-200 outline-none"
                        />
                      </div>
                    ) : (
                      <span
                        className={`rounded border px-1.5 py-0.5 text-micro font-medium ${SOURCE_META[st.source].badgeClass}`}
                      >
                        {SOURCE_META[st.source].label}
                      </span>
                    )}
                    <button
                      type="button"
                      onClick={() => {
                        setStages((prev) =>
                          prev.map((s, i) =>
                            i === idx ? { ...s, pauseAfter: !s.pauseAfter } : s
                          )
                        );
                        setOverridden(true);
                      }}
                      title={t("wf.editorPauseAfter")}
                      className={`inline-flex items-center gap-0.5 rounded px-1.5 py-0.5 text-micro transition ${
                        st.pauseAfter
                          ? "bg-amber-500/20 text-amber-300 hover:bg-amber-500/30"
                          : "bg-zinc-800/50 text-zinc-500 hover:bg-zinc-800 hover:text-zinc-300"
                      }`}
                    >
                      <PauseCircle className="h-2.5 w-2.5" />
                      {t("wf.pauseBadge")}
                    </button>
                  </div>

                  {st.kind === "agent" ? (
                    <SelectField
                      compact
                      value={st.source}
                      onChange={(e) =>
                        handleOverrideSource(idx, e.target.value as CliSource)
                      }
                    >
                      {CLI_SOURCES.map((src) => (
                        <option key={src} value={src}>
                          {SOURCE_META[src].label}
                          {!installedSources.includes(src) ? " ⚠" : ""}
                        </option>
                      ))}
                    </SelectField>
                  ) : idx < stages.length - 1 ? (
                    <ArrowRight className="h-3 w-3 text-zinc-500" />
                  ) : null}
                </div>
              ))}
            </div>
          </div>
        </div>

        <div className="flex shrink-0 items-center justify-end gap-2 border-t border-zinc-800/80 pt-3">
          <button
            type="button"
            onClick={onClose}
            className="h-8 rounded-lg border border-zinc-700 bg-zinc-800/80 px-3 text-xs font-medium text-zinc-300 transition hover:bg-zinc-800 hover:text-zinc-100"
          >
            {t("common.cancel")}
          </button>
          <button
            type="button"
            disabled={!canSubmit}
            onClick={() => {
              const parsedBudget = Number(budgetInput);
              onLaunch({
                templateId: activeTemplate.id,
                workspacePath: workspacePath.trim(),
                goal: buildPromptWithAttachments(goal.trim(), attachments),
                stagesOverride: overridden ? stages : null,
                reuseSameCliSession: reuseSameCli,
                allowInteractiveControl: allowInteractive,
                costTier,
                maxBudgetUsd:
                  budgetInput.trim() && Number.isFinite(parsedBudget) && parsedBudget > 0
                    ? parsedBudget
                    : null,
                useWorktree,
              });
              clearAttachments(false);
            }}
            className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-indigo-500 px-4 text-xs font-medium text-white transition hover:bg-indigo-400 disabled:opacity-40"
          >
            <Play className="h-3.5 w-3.5 fill-current" />
            {t("wf.launchSubmit")}
          </button>
        </div>
      </div>
    </div>
  );
}
