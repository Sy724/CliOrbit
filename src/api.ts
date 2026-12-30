import { invoke } from "@tauri-apps/api/core";
import type { Locale } from "./i18n";
import type {
  AppVersionInfo,
  ChatInteractionResponse,
  ChatRequest,
  CliModelOption,
  CliScanResult,
  CliSource,
  DirEntryItem,
  ExecutionMode,
  FileAttachment,
  FilePreview,
  GeneratedCommitMessage,
  GitScopeFilesReport,
  GitStatusReport,
  HandoffDraft,
  HumanAction,
  ReasoningEffort,
  SearchFileItem,
  SessionDetail,
  SessionQuery,
  SessionSummary,
  SyncReport,
  TerminalApp,
  TerminalInfo,
  TokenStatsReport,
  UpdateCheckResult,
  WorkflowCostTier,
  WorkflowDeliveryAction,
  WorkflowRecommendation,
  WorkflowRun,
  WorkflowRunDetail,
  WorkflowRunSummary,
  WorkflowStage,
  WorkflowTemplate,
  WorkspaceProfile,
  WorkspaceStat,
  WorktreeDeliveryResult,
  WorktreeMergeResult,
  WorktreeMergeStrategy,
  WorktreeStatusReport,
} from "./types";

export const api = {
  detectClis: (forceRefresh = false) =>
    invoke<CliScanResult>("detect_clis", { forceRefresh }),
  syncSessions: () => invoke<SyncReport>("sync_sessions"),
  listSessions: (query: SessionQuery) =>
    invoke<SessionSummary[]>("list_sessions", { query }),
  togglePinSession: (id: string) =>
    invoke<boolean>("toggle_pin_session", { id }),
  toggleArchiveSession: (id: string) =>
    invoke<boolean>("toggle_archive_session", { id }),
  deleteArchivedSession: (id: string) =>
    invoke<void>("delete_archived_session", { id }),
  getArchivedCount: () => invoke<number>("get_archived_count"),
  listWorkspaces: (source?: CliSource | null, archivedOnly = false) =>
    invoke<WorkspaceStat[]>("list_workspaces", {
      source: source ?? null,
      archivedOnly,
    }),
  getSessionDetail: (id: string) =>
    invoke<SessionDetail>("get_session_detail", { id }),
  buildHandoffPrompt: (id: string) =>
    invoke<HandoffDraft>("build_handoff_prompt", { id }),
  aiSummarizeHandoff: (
    id: string,
    preferredSource?: CliSource | null,
    locale: "zh" | "en" = "zh"
  ) =>
    invoke<HandoffDraft>("ai_summarize_handoff", {
      id,
      preferredSource: preferredSource ?? null,
      locale,
    }),
  getTokenStats: (days: number | null) =>
    invoke<TokenStatsReport>("get_token_stats", { days }),
  exportSessionMarkdown: (
    id: string,
    includeThinking: boolean,
    includeTools: boolean
  ) =>
    invoke<string>("export_session_markdown", {
      id,
      includeThinking,
      includeTools,
    }),
  listCliModels: (source: CliSource) =>
    invoke<CliModelOption[]>("list_cli_models", { source }),
  sendChatMessage: (request: ChatRequest) =>
    invoke<void>("send_chat_message", { request }),
  respondChatInteraction: (response: ChatInteractionResponse) =>
    invoke<void>("respond_chat_interaction", { response }),
  cancelChat: (runId: string) => invoke<boolean>("cancel_chat", { runId }),
  checkWorkspaceTrust: (source: CliSource, workspacePath: string) =>
    invoke<import("./types").WorkspaceTrustStatus>("check_workspace_trust", {
      source,
      workspacePath,
    }),
  trustWorkspace: (source: CliSource, workspacePath: string) =>
    invoke<import("./types").WorkspaceTrustStatus>("trust_workspace", {
      source,
      workspacePath,
    }),
  getHomeDir: () => invoke<string>("get_home_dir"),
  pickDirectory: () => invoke<string | null>("pick_directory"),
  pickFiles: () => invoke<FileAttachment[]>("pick_files"),
  inspectAttachmentPaths: (paths: string[]) =>
    invoke<FileAttachment[]>("inspect_attachment_paths", { paths }),
  savePastedAttachment: (fileName: string, bytes: number[]) =>
    invoke<FileAttachment>("save_pasted_attachment", { fileName, bytes }),
  deleteTempAttachment: (path: string) =>
    invoke<boolean>("delete_temp_attachment", { path }),
  sendNotification: (title: string, body: string, sessionId?: string | null) =>
    invoke<void>("send_notification", {
      title,
      body,
      sessionId: sessionId ?? null,
    }),
  openInTerminal: (command: string, terminalApp?: TerminalApp) =>
    invoke<void>("open_in_terminal", {
      command,
      terminalApp: terminalApp ?? "Terminal",
    }),
  revealInFinder: (path: string) =>
    invoke<void>("reveal_in_finder", { path }),
  openInEditor: (path: string, editor: "default" | "vscode" | "cursor") =>
    invoke<void>("open_in_editor", { path, editor }),
  readFilePreview: (path: string) =>
    invoke<FilePreview>("read_file_preview", { path }),
  listDirectory: (path: string) =>
    invoke<DirEntryItem[]>("list_directory", { path }),
  searchWorkspaceFiles: (rootPath: string, query: string, limit?: number) =>
    invoke<SearchFileItem[]>("search_workspace_files", {
      rootPath,
      query,
      limit,
    }),
  openExternalUrl: (url: string) =>
    invoke<void>("open_external_url", { url }),
  getAutostart: () => invoke<boolean>("get_autostart"),
  setAutostart: (enabled: boolean) =>
    invoke<boolean>("set_autostart", { enabled }),
  gitStatus: (workspacePath: string) =>
    invoke<GitStatusReport>("git_status", { workspacePath }),
  gitDiffFile: (workspacePath: string, filePath: string, isUntracked: boolean) =>
    invoke<string>("git_diff_file", { workspacePath, filePath, isUntracked }),
  gitStagedFiles: (workspacePath: string) =>
    invoke<GitScopeFilesReport>("git_staged_files", { workspacePath }),
  gitCommitFiles: (workspacePath: string, commitHash: string) =>
    invoke<GitScopeFilesReport>("git_commit_files", {
      workspacePath,
      commitHash,
    }),
  gitDiffFileScoped: (
    workspacePath: string,
    filePath: string,
    scope: "uncommitted" | "staged" | "commit",
    commitHash: string | null,
    isUntracked: boolean
  ) =>
    invoke<string>("git_diff_file_scoped", {
      workspacePath,
      filePath,
      scope,
      commitHash,
      isUntracked,
    }),
  gitCommit: (workspacePath: string, message: string, stageAll: boolean) =>
    invoke<string>("git_commit", { workspacePath, message, stageAll }),
  gitPull: (workspacePath: string) =>
    invoke<string>("git_pull", { workspacePath }),
  gitPush: (workspacePath: string) =>
    invoke<string>("git_push", { workspacePath }),
  gitCheckoutBranch: (
    workspacePath: string,
    branch: string,
    createNew = false
  ) =>
    invoke<string>("git_checkout_branch", {
      workspacePath,
      branch,
      createNew,
    }),
  updateTrayStatus: (
    runningCount: number,
    todayTokens: number,
    todayCostUsd: number,
    locale: Locale = "zh"
  ) =>
    invoke<void>("update_tray_status", {
      runningCount,
      todayTokens,
      todayCostUsd,
      locale,
    }),
  setCloseToTray: (enabled: boolean) =>
    invoke<void>("set_close_to_tray", { enabled }),
  trayGetRunningCount: () => invoke<number>("tray_get_running_count"),
  trayAction: (action: "show" | "new-chat" | "analytics-today" | "quit") =>
    invoke<void>("tray_action", { action }),
  trayHidePopover: () => invoke<void>("tray_hide_popover"),
  trayResizePopover: (height: number) =>
    invoke<void>("tray_resize_popover", { height }),
  terminalCreate: (id: string, cwd: string | null, cols: number, rows: number) =>
    invoke<TerminalInfo>("terminal_create", { id, cwd, cols, rows }),
  terminalWrite: (id: string, data: string) =>
    invoke<void>("terminal_write", { id, data }),
  terminalResize: (id: string, cols: number, rows: number) =>
    invoke<void>("terminal_resize", { id, cols, rows }),
  terminalClose: (id: string) => invoke<void>("terminal_close", { id }),
  reapplyWindowEffects: () => invoke<void>("reapply_window_effects"),
  getAppVersionInfo: () => invoke<AppVersionInfo>("get_app_version_info"),
  checkForUpdates: () => invoke<UpdateCheckResult>("check_for_updates"),
  startBackgroundUpdate: () => invoke<void>("start_background_update"),
  cancelBackgroundUpdate: () => invoke<boolean>("cancel_background_update"),
  applyUpdateAndRestart: () => invoke<void>("apply_update_and_restart"),
  listWorkflowTemplates: () =>
    invoke<WorkflowTemplate[]>("list_workflow_templates"),
  saveWorkflowTemplate: (template: WorkflowTemplate) =>
    invoke<WorkflowTemplate>("save_workflow_template", { template }),
  deleteWorkflowTemplate: (id: string) =>
    invoke<boolean>("delete_workflow_template", { id }),
  resetBuiltinWorkflowTemplates: () =>
    invoke<WorkflowTemplate[]>("reset_builtin_workflow_templates"),
  listWorkflowRuns: (limit = 100) =>
    invoke<WorkflowRunSummary[]>("list_workflow_runs", { limit }),
  getWorkflowRunDetail: (runId: string) =>
    invoke<WorkflowRunDetail | null>("get_workflow_run_detail", { runId }),
  startWorkflowRun: (params: {
    templateId: string;
    workspacePath: string;
    goal: string;
    stagesOverride?: WorkflowStage[] | null;
    reuseSameCliSession?: boolean;
    allowInteractiveControl?: boolean;
    costTier?: WorkflowCostTier;
    maxBudgetUsd?: number | null;
    useWorktree?: boolean;
  }) =>
    invoke<WorkflowRun>("start_workflow_run", {
      templateId: params.templateId,
      workspacePath: params.workspacePath,
      goal: params.goal,
      stagesOverride: params.stagesOverride ?? null,
      reuseSameCliSession: params.reuseSameCliSession ?? true,
      allowInteractiveControl: params.allowInteractiveControl ?? null,
      costTier: params.costTier ?? "standard",
      maxBudgetUsd: params.maxBudgetUsd ?? null,
      useWorktree: params.useWorktree ?? false,
    }),
  workflowHumanAction: (runId: string, action: HumanAction) =>
    invoke<WorkflowRun>("workflow_human_action", { runId, action }),
  cancelWorkflowRun: (runId: string) =>
    invoke<boolean>("cancel_workflow_run", { runId }),
  deleteWorkflowRun: (runId: string) =>
    invoke<boolean>("delete_workflow_run", { runId }),
  workflowWorktreeStatus: (runId: string) =>
    invoke<WorktreeStatusReport | null>("workflow_worktree_status", { runId }),
  workflowMergeWorktree: (
    runId: string,
    commitMessage: string,
    cleanupAfter = true
  ) =>
    invoke<WorktreeMergeResult>("workflow_merge_worktree", {
      runId,
      commitMessage,
      cleanupAfter,
    }),
  workflowDeliverWorktree: (params: {
    runId: string;
    action: WorkflowDeliveryAction;
    strategy?: WorktreeMergeStrategy | null;
    commitMessage: string;
    newBranchName?: string | null;
    cleanupAfter: boolean;
  }) =>
    invoke<WorktreeDeliveryResult>("workflow_deliver_worktree", {
      runId: params.runId,
      action: params.action,
      strategy: params.strategy ?? null,
      commitMessage: params.commitMessage,
      newBranchName: params.newBranchName ?? null,
      cleanupAfter: params.cleanupAfter,
    }),
  workflowGenerateCommitMessage: (runId: string, locale: "zh" | "en" = "zh") =>
    invoke<GeneratedCommitMessage>("workflow_generate_commit_message", {
      runId,
      locale,
    }),
  workflowCleanupWorktree: (runId: string, deleteBranch = true) =>
    invoke<boolean>("workflow_cleanup_worktree", { runId, deleteBranch }),
  inspectWorkspaceProfile: (workspacePath: string) =>
    invoke<WorkspaceProfile>("inspect_workspace_profile", { workspacePath }),
  recommendWorkflowPlan: (
    goal: string,
    workspacePath: string,
    costTier: WorkflowCostTier = "standard"
  ) =>
    invoke<WorkflowRecommendation>("recommend_workflow_plan", {
      goal,
      workspacePath,
      costTier,
    }),
  aiGenerateWorkflowPlan: (
    goal: string,
    workspacePath: string,
    source?: CliSource | null
  ) =>
    invoke<WorkflowRecommendation>("ai_generate_workflow_plan", {
      goal,
      workspacePath,
      source: source ?? null,
    }),
};

export function formatTokens(n: number): string {
  if (n >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(2)}B`;
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(n);
}

export function formatUsd(v: number): string {
  if (v === 0) return "$0.00";
  if (v < 0.01) return `$${v.toFixed(4)}`;
  return `$${v.toFixed(2)}`;
}

export function totalTokens(usage: {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}): number {
  return (
    usage.inputTokens +
    usage.outputTokens +
    usage.cacheReadTokens +
    usage.cacheWriteTokens
  );
}

export function formatRelativeTime(ms: number, locale: Locale = "zh"): string {
  if (!ms) return "";
  const diffSec = Math.floor((Date.now() - ms) / 1000);
  if (locale === "en") {
    if (diffSec < 60) return "Just now";
    if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m ago`;
    if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}h ago`;
    if (diffSec < 86400 * 7) return `${Math.floor(diffSec / 86400)}d ago`;
    const d = new Date(ms);
    return `${d.getMonth() + 1}/${d.getDate()}`;
  }
  if (diffSec < 60) return "刚刚";
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)} 分钟前`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)} 小时前`;
  if (diffSec < 86400 * 7) return `${Math.floor(diffSec / 86400)} 天前`;
  const d = new Date(ms);
  return `${d.getMonth() + 1}/${d.getDate()}`;
}

export function formatTimestamp(
  ms: number | null,
  locale: Locale = "zh"
): string {
  if (!ms) return "";
  const d = new Date(ms);
  return d.toLocaleString(locale === "en" ? "en-US" : "zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

export function getExecutionModeOptions(locale: Locale = "zh"): {
  value: ExecutionMode;
  label: string;
  desc: string;
}[] {
  if (locale === "en") {
    return [
      { value: "default", label: "Default", desc: "Use the CLI's default safety policy" },
      { value: "plan", label: "Plan (Read-only)", desc: "Analyze & plan without editing files" },
      { value: "acceptEdits", label: "Accept Edits", desc: "Allow automatic edits to workspace files" },
      { value: "auto", label: "Auto (Full)", desc: "Skip confirmations and run automatically" },
    ];
  }
  return [
    { value: "default", label: "默认", desc: "沿用 CLI 默认安全策略" },
    { value: "plan", label: "Plan 只读", desc: "仅分析与规划，不修改文件" },
    { value: "acceptEdits", label: "允许编辑", desc: "允许自动修改工作区文件" },
    { value: "auto", label: "Auto 全自动", desc: "跳过权限确认自动执行（慎用）" },
  ];
}

export function getReasoningEffortOptions(locale: Locale = "zh"): {
  value: ReasoningEffort;
  label: string;
  shortLabel: string;
}[] {
  if (locale === "en") {
    return [
      { value: "default", label: "Effort: Default", shortLabel: "Default" },
      { value: "low", label: "Effort: Low", shortLabel: "Low" },
      { value: "medium", label: "Effort: Medium", shortLabel: "Medium" },
      { value: "high", label: "Effort: High", shortLabel: "High" },
      { value: "xhigh", label: "Effort: XHigh", shortLabel: "XHigh" },
    ];
  }
  return [
    { value: "default", label: "思考: 默认", shortLabel: "默认" },
    { value: "low", label: "思考: 低", shortLabel: "低" },
    { value: "medium", label: "思考: 中", shortLabel: "中" },
    { value: "high", label: "思考: 高", shortLabel: "高" },
    { value: "xhigh", label: "思考: 极高", shortLabel: "极高" },
  ];
}

export const EXECUTION_MODE_OPTIONS = getExecutionModeOptions("zh");
export const REASONING_EFFORT_OPTIONS = getReasoningEffortOptions("zh");

export function resolveEffectiveModelId(
  models: CliModelOption[],
  selectedModelId: string
): string {
  const trimmed = selectedModelId.trim();
  if (trimmed) return trimmed;
  return models.find((m) => m.isDefault)?.id ?? models[0]?.id ?? "";
}

export function filterEffortOptions(
  models: CliModelOption[],
  selectedModelId: string,
  locale: Locale = "zh"
): { value: ReasoningEffort; label: string; shortLabel: string }[] {
  const all = getReasoningEffortOptions(locale);
  const effectiveId = resolveEffectiveModelId(models, selectedModelId);
  const found = models.find((m) => m.id === effectiveId);
  const supported = found?.supportedEfforts;
  if (!supported || supported.length === 0) {
    return all;
  }
  return all.filter(
    (opt) => opt.value === "default" || supported.includes(opt.value)
  );
}

const EFFORT_RANK: Record<Exclude<ReasoningEffort, "default">, number> = {
  low: 0,
  medium: 1,
  high: 2,
  xhigh: 3,
};

export function clampEffortToModel(
  models: CliModelOption[],
  selectedModelId: string,
  effort: ReasoningEffort,
  locale: Locale = "zh"
): ReasoningEffort {
  if (models.length === 0) return effort;
  const allowed = filterEffortOptions(models, selectedModelId, locale);
  if (allowed.some((o) => o.value === effort)) {
    return effort;
  }
  if (effort === "default") {
    return "default";
  }
  const nonDefault = allowed.filter(
    (o): o is { value: Exclude<ReasoningEffort, "default">; label: string; shortLabel: string } =>
      o.value !== "default"
  );
  if (nonDefault.length === 0) {
    return "default";
  }
  const targetRank = EFFORT_RANK[effort];
  let best = nonDefault[0];
  let bestDist = Math.abs(EFFORT_RANK[best.value] - targetRank);
  for (let i = 1; i < nonDefault.length; i++) {
    const candidate = nonDefault[i];
    const dist = Math.abs(EFFORT_RANK[candidate.value] - targetRank);
    if (
      dist < bestDist ||
      (dist === bestDist && EFFORT_RANK[candidate.value] > EFFORT_RANK[best.value])
    ) {
      best = candidate;
      bestDist = dist;
    }
  }
  return best.value;
}

export const SOURCE_META: Record<
  CliSource,
  { label: string; short: string; badgeClass: string; dotClass: string; color: string }
> = {
  agy: {
    label: "Antigravity",
    short: "AGY",
    badgeClass: "bg-sky-500/15 text-sky-400 border-sky-500/30",
    dotClass: "bg-sky-500",
    color: "#38bdf8",
  },
  claude: {
    label: "Claude Code",
    short: "CLAUDE",
    badgeClass: "bg-amber-500/15 text-amber-400 border-amber-500/30",
    dotClass: "bg-orange-500",
    color: "#fbbf24",
  },
  codex: {
    label: "Codex CLI",
    short: "CODEX",
    badgeClass: "bg-emerald-500/15 text-emerald-400 border-emerald-500/30",
    dotClass: "bg-emerald-500",
    color: "#34d399",
  },
};
