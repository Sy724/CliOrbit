import { useEffect, useRef, useState } from "react";
import {
  Cpu,
  FolderGit2,
  FolderSearch,
  Send,
  Shield,
  Sparkles,
  X,
} from "lucide-react";
import {
  api,
  clampEffortToModel,
  getExecutionModeOptions,
  SOURCE_META,
} from "../api";
import { useI18n } from "../i18n";
import type { SourceComposerPref } from "../settings";
import { isImeComposingKeyEvent } from "../utils/ime";
import { isWindows } from "../utils/platform";
import { ModelEffortPicker } from "./ModelEffortPicker";
import { SelectField } from "./SelectField";
import type {
  CliModelOption,
  CliSource,
  DetectedCli,
  ExecutionMode,
  ReasoningEffort,
  WorkspaceStat,
} from "../types";

interface NewChatModalProps {
  clis: DetectedCli[];
  workspaces: WorkspaceStat[];
  defaultSource?: CliSource | null;
  defaultWorkspace: string | null;
  defaultExecutionMode: ExecutionMode;
  defaultReasoningEffort: ReasoningEffort;
  composerPrefsBySource: Partial<Record<CliSource, SourceComposerPref>>;
  onStart: (params: {
    source: CliSource;
    workspacePath: string;
    model: string | null;
    executionMode: ExecutionMode;
    reasoningEffort: ReasoningEffort;
    prompt: string;
  }) => void;
  onClose: () => void;
}

export function NewChatModal({
  clis,
  workspaces,
  defaultSource,
  defaultWorkspace,
  defaultExecutionMode,
  defaultReasoningEffort,
  composerPrefsBySource,
  onStart,
  onClose,
}: NewChatModalProps) {
  const { locale, t } = useI18n();
  const trackedClis = clis.filter((c) => c.sessionSupported && c.source);
  const preferredDefault =
    defaultSource &&
    trackedClis.some((c) => c.source === defaultSource && c.installed)
      ? defaultSource
      : trackedClis.find((c) => c.installed)?.source ?? "claude";

  const initialPref = composerPrefsBySource[preferredDefault];
  const [source, setSource] = useState<CliSource>(preferredDefault);
  const [workspacePath, setWorkspacePath] = useState(
    defaultWorkspace ?? workspaces[0]?.workspacePath ?? ""
  );
  const [executionMode, setExecutionMode] =
    useState<ExecutionMode>(defaultExecutionMode);
  const [reasoningEffort, setReasoningEffort] = useState<ReasoningEffort>(
    initialPref?.reasoningEffort ?? defaultReasoningEffort
  );
  const [model, setModel] = useState(initialPref?.model ?? "");
  const [models, setModels] = useState<CliModelOption[]>([]);
  const [prompt, setPrompt] = useState("");
  const [pickingDir, setPickingDir] = useState(false);
  const composingRef = useRef(false);
  const lastCompositionEndRef = useRef(0);
  const didMountSourceRef = useRef(false);

  const selectedCliInstalled =
    trackedClis.length === 0 ||
    trackedClis.some((c) => c.source === source && c.installed);

  useEffect(() => {
    if (
      trackedClis.some((c) => c.installed) &&
      !trackedClis.some((c) => c.source === source && c.installed)
    ) {
      setSource(preferredDefault);
    }
  }, [trackedClis, source, preferredDefault]);

  useEffect(() => {
    if (didMountSourceRef.current) {
      const saved = composerPrefsBySource[source];
      setModel(saved?.model ?? "");
      setReasoningEffort(saved?.reasoningEffort ?? defaultReasoningEffort);
    } else {
      didMountSourceRef.current = true;
    }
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
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [source]);

  useEffect(() => {
    if (models.length === 0) return;
    const clamped = clampEffortToModel(models, model, reasoningEffort, locale);
    if (clamped !== reasoningEffort) {
      setReasoningEffort(clamped);
    }
  }, [models, model, locale, reasoningEffort]);

  useEffect(() => {
    if (!workspacePath) {
      void api.getHomeDir().then((home) => setWorkspacePath(home));
    }
  }, [workspacePath]);

  const handlePickDir = async () => {
    setPickingDir(true);
    try {
      const picked = await api.pickDirectory();
      if (picked) setWorkspacePath(picked);
    } finally {
      setPickingDir(false);
    }
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!prompt.trim() || !selectedCliInstalled) return;
    onStart({
      source,
      workspacePath: workspacePath.trim(),
      model: model.trim() || null,
      executionMode,
      reasoningEffort,
      prompt: prompt.trim(),
    });
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4"
      onClick={onClose}
    >
      <form
        onSubmit={handleSubmit}
        onClick={(e) => e.stopPropagation()}
        className="flex max-h-[88vh] w-full max-w-xl flex-col overflow-hidden rounded-2xl border border-zinc-800 bg-zinc-900 p-5 shadow-2xl"
      >
        <div className="mb-4 flex shrink-0 items-center justify-between">
          <div className="flex items-center gap-2">
            <Sparkles className="h-4 w-4 text-indigo-400" />
            <h2 className="text-sm font-semibold text-zinc-100">
              {t("newChat.title")}
            </h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="btn-icon-ghost"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="flex-1 space-y-4 overflow-y-auto pr-0.5">

        {/* CLI Picker */}
        <div>
          <label className="mb-1.5 block text-caption font-medium text-zinc-400">
            {t("newChat.selectCli")}
          </label>
          <div className="grid grid-cols-3 gap-2">
            {trackedClis.map((cli) => {
              const src = cli.source!;
              const meta = SOURCE_META[src];
              const active = source === src;
              return (
                <button
                  type="button"
                  key={cli.id}
                  disabled={!cli.installed}
                  onClick={() => setSource(src)}
                  className={`flex flex-col items-start rounded-xl border p-2.5 text-left transition disabled:cursor-not-allowed disabled:opacity-40 ${
                    active
                      ? "border-indigo-500/70 bg-indigo-500/15 text-zinc-100"
                      : "border-zinc-800 bg-zinc-950/60 text-zinc-400 hover:border-zinc-700 hover:text-zinc-200"
                  }`}
                >
                  <div className="flex w-full items-center justify-between">
                    <span className="text-xs font-semibold">
                      {cli.displayName}
                    </span>
                    <span
                      className={`h-2 w-2 rounded-full ${
                        cli.installed ? meta.dotClass : "bg-zinc-700"
                      }`}
                    />
                  </div>
                  <span className="mt-1 max-w-full truncate font-mono text-micro text-zinc-500">
                    {cli.installed
                      ? cli.version || t("cliModal.installed")
                      : t("newChat.notInstalled")}
                  </span>
                </button>
              );
            })}
          </div>
        </div>

        {/* Workspace path + Native Finder picker */}
        <div>
          <label className="mb-1.5 flex items-center gap-1.5 text-caption font-medium text-zinc-400">
            <FolderGit2 className="h-3.5 w-3.5" />
            {t("newChat.workspace")}
          </label>
          <div className="flex items-center gap-2">
            <input
              type="text"
              value={workspacePath}
              onChange={(e) => setWorkspacePath(e.target.value)}
              placeholder={isWindows ? "C:\\Users\\you\\Code\\..." : "/Users/you/Code/..."}
              className="h-9 flex-1 rounded-lg border border-zinc-800 bg-zinc-950 px-3 font-mono text-xs text-zinc-100 placeholder-zinc-600 outline-none focus:border-indigo-500/60"
            />
            <button
              type="button"
              onClick={() => void handlePickDir()}
              disabled={pickingDir}
              className="inline-flex h-9 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg border border-zinc-700 bg-zinc-800 px-3 text-xs text-zinc-200 transition hover:bg-zinc-700 disabled:opacity-50"
            >
              <FolderSearch className="h-3.5 w-3.5 shrink-0" />
              {t("common.browse")}
            </button>
          </div>
          {workspaces.length > 0 && (
            <div className="mt-1.5 flex flex-wrap gap-1.5">
              {workspaces.slice(0, 5).map((ws) => (
                <button
                  type="button"
                  key={ws.workspacePath}
                  onClick={() => setWorkspacePath(ws.workspacePath)}
                  className={`rounded-md border px-2 py-0.5 text-micro transition ${
                    workspacePath === ws.workspacePath
                      ? "border-indigo-500/50 bg-indigo-500/20 text-indigo-200"
                      : "border-zinc-800 bg-zinc-950 text-zinc-400 hover:text-zinc-200"
                  }`}
                >
                  {ws.displayName}
                </button>
              ))}
            </div>
          )}
        </div>

        {/* Model & Reasoning Effort + Execution Mode */}
        <div className="grid grid-cols-[minmax(0,1.65fr)_minmax(0,1fr)] gap-2.5">
          <div className="min-w-0">
            <label className="mb-1.5 flex items-center gap-1 text-caption font-medium text-zinc-400">
              <Cpu className="h-3 w-3" />
              {t("newChat.model")} / {t("newChat.effort")}
            </label>
            <ModelEffortPicker
              models={models}
              model={model}
              reasoningEffort={reasoningEffort}
              placement="bottom"
              align="left"
              variant="modal"
              onChangeModel={setModel}
              onChangeEffort={setReasoningEffort}
            />
          </div>
          <div className="min-w-0">
            <label className="mb-1.5 flex items-center gap-1 text-caption font-medium text-zinc-400">
              <Shield className="h-3 w-3" />
              {t("newChat.mode")}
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

        {/* Prompt */}
        <div>
          <label className="mb-1.5 block text-caption font-medium text-zinc-400">
            {t("newChat.promptLabel")}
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
                prompt.trim() &&
                selectedCliInstalled
              ) {
                e.preventDefault();
                onStart({
                  source,
                  workspacePath: workspacePath.trim(),
                  model: model.trim() || null,
                  executionMode,
                  reasoningEffort,
                  prompt: prompt.trim(),
                });
              }
            }}
            rows={4}
            autoFocus
            placeholder={t("newChat.promptPlaceholder", {
              cli: SOURCE_META[source].label,
            })}
            className="w-full resize-none rounded-xl border border-zinc-800 bg-zinc-950 p-3 text-xs leading-relaxed text-zinc-100 placeholder-zinc-600 outline-none focus:border-indigo-500/60"
          />
        </div>
        </div>

        <div className="mt-4 flex shrink-0 items-center justify-end gap-2 border-t border-zinc-800/70 pt-3">
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg border border-zinc-800 px-3 py-1.5 text-xs text-zinc-400 hover:bg-zinc-800 hover:text-zinc-200"
          >
            {t("common.cancel")}
          </button>
          <button
            type="submit"
            disabled={!prompt.trim() || !selectedCliInstalled}
            className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-500 px-4 py-1.5 text-xs font-medium text-white transition hover:bg-indigo-400 disabled:opacity-40"
          >
            <Send className="h-3.5 w-3.5" />
            {t("newChat.submit")}
          </button>
        </div>
      </form>
    </div>
  );
}
