export type CliSource = "agy" | "claude" | "codex";

export type ExecutionMode = "default" | "plan" | "acceptEdits" | "auto";

export type ReasoningEffort =
  | "default"
  | "low"
  | "medium"
  | "high"
  | "xhigh";

export interface CliModelOption {
  id: string;
  label: string;
  supportedEfforts?: string[];
  isDefault?: boolean;
}

export type TerminalApp =
  | "Terminal"
  | "iTerm"
  | "Ghostty"
  | "Warp"
  | "WezTerm"
  | "WindowsTerminal"
  | "PowerShell7"
  | "PowerShell"
  | "Cmd"
  | "GitBash";

export interface TerminalInfo {
  id: string;
  shell: string;
  cwd: string;
}

export interface TerminalOutputEvent {
  id: string;
  data: string;
}

export interface TerminalExitEvent {
  id: string;
  exitCode: number;
}

export interface PromptTemplate {
  id: string;
  trigger: string; // without leading slash, e.g. "review"
  title: string;
  content: string;
}

export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
}

export interface DetectedCli {
  id: string;
  source: CliSource | null;
  displayName: string;
  vendor: string;
  binaryName: string;
  binaryPath: string | null;
  version: string | null;
  installed: boolean;
  sessionSupported: boolean;
  dataDir: string;
  dataDirExists: boolean;
  sessionCount: number;
}

export interface CliScanResult {
  clis: DetectedCli[];
  scannedAt: number;
}

export interface SessionSummary {
  id: string;
  source: CliSource;
  nativeId: string;
  title: string;
  preview: string;
  workspacePath: string | null;
  gitBranch: string | null;
  models: string[];
  createdAt: number;
  updatedAt: number;
  messageCount: number;
  usage: TokenUsage;
  filePath: string;
  fileMtime: number;
  fileSize: number;
  pinned: boolean;
  archived: boolean;
  workflowRunId?: string | null;
  isWorktreeSession?: boolean;
}

export type MessageRole = "user" | "assistant" | "system" | "tool";

export type ContentBlock =
  | { type: "text"; text: string }
  | { type: "thinking"; text: string }
  | { type: "tool_call"; name: string; call_id: string | null; arguments: string }
  | { type: "tool_result"; call_id: string | null; output: string; is_error: boolean };

export interface SessionMessage {
  id: string;
  role: MessageRole;
  timestamp: number | null;
  model: string | null;
  usage: TokenUsage | null;
  blocks: ContentBlock[];
}

export interface TouchedFile {
  path: string;
  displayName: string;
  exists: boolean;
}

export interface FileAttachment {
  path: string;
  name: string;
  size: number;
  isImage: boolean;
  isTemp?: boolean;
  previewDataUrl?: string | null;
}

export interface FilePreview {
  path: string;
  fileName: string;
  extension: string;
  content: string;
  truncated: boolean;
  totalBytes: number;
  isBinary: boolean;
  imageDataUrl?: string | null;
}

export interface DirEntryItem {
  name: string;
  path: string;
  isDir: boolean;
}

export interface SearchFileItem {
  name: string;
  path: string;
  relativePath: string;
  isDir: boolean;
}

export interface SessionDetail {
  summary: SessionSummary;
  messages: SessionMessage[];
  resumeCommand: string | null;
  touchedFiles: TouchedFile[];
  estimatedCostUsd?: number;
}

export interface HandoffDraft {
  sessionId: string;
  source: CliSource;
  title: string;
  workspacePath: string | null;
  touchedFiles: string[];
  transcriptPath?: string | null;
  messageCount?: number;
  prompt: string;
}

export interface WorkspaceStat {
  workspacePath: string;
  displayName: string;
  sessionCount: number;
}

export interface SyncReport {
  scannedFiles: number;
  indexedSessions: number;
  skippedUnchanged: number;
  removedSessions: number;
  updatedSessionIds: string[];
  errors: string[];
}

export interface SessionQuery {
  source?: CliSource | null;
  workspacePath?: string | null;
  search?: string | null;
  pinnedOnly?: boolean | null;
  archivedOnly?: boolean | null;
  hideWorkflowSessions?: boolean | null;
  limit?: number;
  offset?: number;
}

export interface DailyTokenStat {
  date: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
  totalTokens: number;
  sessionCount: number;
  estimatedCostUsd: number;
}

export interface HourlyTokenStat {
  hour: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
  totalTokens: number;
  sessionCount: number;
  estimatedCostUsd: number;
}

export interface SourceTokenStat {
  source: CliSource;
  displayName: string;
  sessionCount: number;
  usage: TokenUsage;
  totalTokens: number;
  estimatedCostUsd: number;
}

export interface ModelTokenStat {
  model: string;
  sessionCount: number;
  usage: TokenUsage;
  totalTokens: number;
  estimatedCostUsd: number;
}

export interface WorkspaceTokenStat {
  workspacePath: string;
  displayName: string;
  sessionCount: number;
  usage: TokenUsage;
  totalTokens: number;
  estimatedCostUsd: number;
}

export interface TokenStatsReport {
  days: number | null;
  totalSessions: number;
  totalMessages: number;
  totalUsage: TokenUsage;
  totalTokens: number;
  cacheHitRate: number;
  estimatedCostUsd: number;
  daily: DailyTokenStat[];
  hourly?: HourlyTokenStat[];
  bySource: SourceTokenStat[];
  byModel: ModelTokenStat[];
  byWorkspace: WorkspaceTokenStat[];
}

export interface ChatRequest {
  runId: string;
  source: CliSource;
  nativeSessionId: string | null;
  workspacePath: string | null;
  model: string | null;
  executionMode: ExecutionMode;
  reasoningEffort: ReasoningEffort;
  rewriteFromMessageIndex?: number | null;
  attachments?: FileAttachment[];
  interactiveControl?: boolean;
  prompt: string;
}

export interface InteractionOption {
  label: string;
  description: string;
  preview?: string | null;
  value?: string | null;
}

export interface InteractionQuestion {
  id?: string | null;
  question: string;
  header: string;
  multiSelect: boolean;
  isSecret?: boolean;
  otherFieldId?: string | null;
  options: InteractionOption[];
}

export interface PermissionOption {
  id: string;
  label: string;
  kind: "allow_once" | "allow_always" | "deny" | "cancel" | string;
}

export interface ChatInteractionRequest {
  runId: string;
  requestId: string;
  kind: "ask_user_question" | "tool_permission" | string;
  toolName: string;
  toolUseId?: string | null;
  input: Record<string, unknown>;
  questions: InteractionQuestion[];
  description?: string | null;
  decisionReason?: string | null;
  blockedPath?: string | null;
  permissionSuggestions?: unknown[] | null;
  permissionOptions?: PermissionOption[];
}

export interface ChatInteractionResponse {
  runId: string;
  requestId: string;
  behavior: "allow" | "deny";
  toolUseId?: string | null;
  updatedInput?: Record<string, unknown> | null;
  updatedPermissions?: unknown[] | null;
  message?: string | null;
  selectedOptionId?: string | null;
  answers?: Record<string, string[]> | null;
  otherAnswers?: Record<string, string> | null;
}

export type ChatStreamEvent =
  | {
      type: "started";
      runId: string;
      source: CliSource;
      nativeSessionId: string | null;
      commandPreview: string;
    }
  | {
      type: "session_resolved";
      runId: string;
      source: CliSource;
      nativeSessionId: string;
      sessionId: string;
    }
  | { type: "text_delta"; runId: string; text: string }
  | { type: "text_replace"; runId: string; text: string }
  | { type: "thinking_delta"; runId: string; text: string }
  | { type: "thinking_replace"; runId: string; text: string }
  | {
      type: "tool_activity";
      runId: string;
      callId?: string | null;
      name: string;
      detail: string;
      status?: "running" | "done" | "error" | null;
    }
  | { type: "status"; runId: string; stage: string; message: string }
  | { type: "stderr_line"; runId: string; line: string }
  | {
      type: "interaction_required";
      runId: string;
      interaction: ChatInteractionRequest;
    }
  | { type: "interaction_resolved"; runId: string; requestId: string }
  | {
      type: "completed";
      runId: string;
      exitCode: number;
      nativeSessionId: string | null;
      sessionId: string | null;
      error: string | null;
    };

export type RuntimePhase =
  | "starting"
  | "connected"
  | "thinking"
  | "tool"
  | "responding"
  | "waiting_input"
  | "done"
  | "error";

export interface RuntimeToolEntry {
  id: string;
  name: string;
  detail: string;
  status: "running" | "done" | "error";
  startedAt: number;
  finishedAt: number | null;
}

export interface RuntimeLogEntry {
  id: string;
  ts: number;
  kind: "status" | "tool" | "thinking" | "stderr" | "error";
  label: string;
  detail?: string;
  status?: "running" | "done" | "error";
}

export interface ActiveChatTurn {
  key: string;
  runId: string;
  source: CliSource;
  targetSessionId: string | null;
  workspacePath: string | null;
  model: string | null;
  executionMode: ExecutionMode;
  reasoningEffort: ReasoningEffort;
  prompt: string;
  startedAt: number;
  lastActivityAt: number;
  finishedAt: number | null;
  commandPreview: string;
  phase: RuntimePhase;
  statusMessage: string | null;
  text: string;
  thinking: string;
  tools: RuntimeToolEntry[];
  runtimeLogs: RuntimeLogEntry[];
  stderr: string[];
  status: "running" | "done" | "error";
  error: string | null;
  resolvedSessionId: string | null;
  baseMessageCount: number | null;
  rewriteFromMessageIndex?: number | null;
  pendingInteraction?: ChatInteractionRequest | null;
}

export interface GitChangedFile {
  path: string;
  status: string;
  staged: boolean;
  additions: number;
  deletions: number;
}

export interface GitCommitEntry {
  hash: string;
  subject: string;
  relativeTime: string;
  author: string;
}

export interface GitStatusReport {
  isRepo: boolean;
  repoRoot: string | null;
  branch: string;
  branches: string[];
  ahead: number;
  behind: number;
  files: GitChangedFile[];
  recentCommits: GitCommitEntry[];
  totalAdditions: number;
  totalDeletions: number;
}

export interface GitScopeFilesReport {
  files: GitChangedFile[];
  totalAdditions: number;
  totalDeletions: number;
}

export type RightPanelMode = "closed" | "summary" | "tabs";
export type WorkspaceTabKind =
  | "new"
  | "changes"
  | "terminal"
  | "file";

export interface WorkspaceTabItem {
  id: string;
  kind: WorkspaceTabKind;
  title: string;
  terminalId?: string;
  filePath?: string;
  lineStart?: number;
  lineEnd?: number;
}

export interface AppVersionInfo {
  version: string;
  gitSha: string;
  gitShortSha: string;
  branch: string;
  buildTs: string;
  repoUrl: string;
  installMode: string;
  appBundlePath: string | null;
  srcDir: string;
  canAutoUpdate: boolean;
  cannotUpdateReason: string | null;
}

export interface UpdateCommitItem {
  sha: string;
  message: string;
  date: string;
  author: string;
}

export interface UpdateCheckResult {
  current: AppVersionInfo;
  hasUpdate: boolean;
  latestVersion: string | null;
  latestSha: string;
  latestShortSha: string;
  aheadBy: number;
  commits: UpdateCommitItem[];
  compareUrl: string | null;
  checkedAt: number;
}

export type UpdateStage =
  | "idle"
  | "checking"
  | "syncing"
  | "deps"
  | "building"
  | "ready"
  | "applying"
  | "error"
  | "cancelled";

export interface UpdateProgressEvent {
  stage: UpdateStage;
  message: string;
  logLine: string | null;
  builtAppPath: string | null;
  builtCommit: string | null;
  builtShortCommit: string | null;
  builtVersion: string | null;
  error: string | null;
}

export interface CompletedSessionNotice {
  sessionId: string;
  source: CliSource;
  workspacePath: string | null;
  status: "done" | "error";
  prompt: string;
  error: string | null;
  completedAt: number;
  unread: boolean;
}

export interface WorkspaceActivity {
  running: number;
  unreadDone: number;
  unreadError: number;
}

// ---------- Multi-Agent Workflow Types ----------

export type StageKind = "agent" | "command";

export type StageRole = "worker" | "reviewer";

export interface ContextInjection {
  includeGoal: boolean;
  includePreviousOutput: boolean;
  includeGitDiff: boolean;
  includeCommandOutput: boolean;
}

export interface WorkflowStage {
  id: string;
  name: string;
  kind: StageKind;
  role: StageRole;
  source: CliSource;
  model: string | null;
  reasoningEffort: ReasoningEffort;
  executionMode: ExecutionMode;
  promptTemplate: string;
  reuseSessionOnRetry: boolean;
  command: string | null;
  timeoutSeconds: number;
  idleTimeoutSeconds?: number | null;
  context: ContextInjection;
  pauseAfter: boolean;
  rejectTargetStageId: string | null;
  maxRejectLoops: number;
}

export interface WorkflowTemplate {
  id: string;
  name: string;
  description: string;
  builtin: boolean;
  allowInteractiveControl?: boolean;
  stages: WorkflowStage[];
  createdAt: number;
  updatedAt: number;
}

export type WorkflowRunStatus =
  | "running"
  | "waiting_human"
  | "completed"
  | "failed"
  | "cancelled";

export type StageRunStatus =
  | "running"
  | "completed"
  | "failed"
  | "cancelled"
  | "skipped";

export type VerdictDecision = "PASS" | "REJECT";

export type VerdictConfidence = "strict" | "inferred";

export interface StageVerdict {
  decision: VerdictDecision;
  confidence?: VerdictConfidence;
  summary: string;
  issues: string[];
  rawJson: string | null;
}

export interface DetectedCommand {
  label: string;
  command: string;
  kind: string;
}

export interface WorkspaceProfile {
  workspacePath: string;
  projectName: string;
  languages: string[];
  frameworks: string[];
  packageManager: string | null;
  verifyCommands: DetectedCommand[];
  recommendedVerifyCommand: string | null;
  summary: string;
}

export interface WorkflowRecommendation {
  name: string;
  description: string;
  intent: string;
  rationale: string;
  stages: WorkflowStage[];
  profile: WorkspaceProfile;
}

export interface WorkflowStageRun {
  id: string;
  runId: string;
  stageId: string;
  stageName: string;
  stageIndex: number;
  attempt: number;
  kind: StageKind;
  source: CliSource | null;
  model: string | null;
  nativeSessionId: string | null;
  sessionId: string | null;
  renderedPrompt: string;
  outputText: string;
  commandExitCode: number | null;
  status: StageRunStatus;
  verdict: StageVerdict | null;
  humanNote: string | null;
  error: string | null;
  startedAt: number;
  finishedAt: number | null;
}

export type WorkflowCostTier = "eco" | "standard" | "strict";

export interface WorkflowCostSummary {
  totalTokens: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reasoningTokens?: number;
  cacheHitRate: number;
  estimatedCostUsd: number;
}

export interface WorkflowRun {
  id: string;
  templateId: string;
  templateName: string;
  workspacePath: string;
  goal: string;
  stages: WorkflowStage[];
  status: WorkflowRunStatus;
  currentStageIndex: number;
  pauseReason: string | null;
  pendingFeedback: string | null;
  stageSessions: Record<string, string>;
  rejectLoops: Record<string, number>;
  reuseSameCliSession?: boolean;
  allowInteractiveControl?: boolean;
  costTier?: WorkflowCostTier;
  maxBudgetUsd?: number | null;
  originWorkspacePath?: string | null;
  worktreePath?: string | null;
  worktreeBranch?: string | null;
  worktreeBaseBranch?: string | null;
  worktreeCleaned?: boolean;
  baseCommitSha?: string | null;
  error: string | null;
  createdAt: number;
  updatedAt: number;
  finishedAt: number | null;
}

export interface WorkflowRunSummary {
  id: string;
  templateName: string;
  workspacePath: string;
  goal: string;
  status: WorkflowRunStatus;
  currentStageIndex: number;
  totalStages: number;
  currentStageName: string;
  pauseReason: string | null;
  worktreeBranch?: string | null;
  worktreeCleaned?: boolean;
  createdAt: number;
  updatedAt: number;
  finishedAt: number | null;
}

export interface WorkflowRunDetail {
  run: WorkflowRun;
  stageRuns: WorkflowStageRun[];
  costSummary?: WorkflowCostSummary | null;
}

export interface WorkspaceTrustStatus {
  source: CliSource;
  workspacePath: string;
  trusted: boolean;
  configPath: string | null;
  hasLocalSettings: boolean;
  reason: string | null;
}

export type HumanAction =
  | { action: "approve"; note?: string | null }
  | {
      action: "reject";
      targetStageId: string;
      note?: string;
      resetSession?: boolean;
    }
  | { action: "skip"; note?: string | null }
  | {
      action: "retry";
      note?: string | null;
      executionModeOverride?: ExecutionMode | null;
    }
  | { action: "abort"; note?: string | null };

export interface WorkflowStepStreamEvent {
  workflowRunId: string;
  stageRunId: string;
  stageId: string;
  event: ChatStreamEvent;
}

export interface WorktreeStatusReport {
  exists: boolean;
  branch: string;
  baseBranch: string;
  mainCurrentBranch: string;
  mainDirty: boolean;
  uncommittedFiles: number;
  aheadCommits: number;
  totalAdditions: number;
  totalDeletions: number;
}

export type WorktreeMergeStrategy = "squash" | "merge_commit" | "rebase_ff";

export type WorkflowDeliveryAction =
  | "merge"
  | "commit_only"
  | "apply_uncommitted";

export interface WorktreeMergeResult {
  mergedIntoBranch: string;
  worktreeBranch: string;
  committedChanges: boolean;
  cleanedUp: boolean;
  message: string;
}

export interface WorktreeDeliveryResult {
  action: WorkflowDeliveryAction;
  strategy: WorktreeMergeStrategy | null;
  mergedIntoBranch: string | null;
  worktreeBranch: string;
  committedChanges: boolean;
  cleanedUp: boolean;
  message: string;
}

export interface GeneratedCommitMessage {
  message: string;
  source: "ai" | "heuristic";
}
