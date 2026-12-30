use serde::{Deserialize, Serialize};
use session_hub_core::{CliSource, ExecutionMode, ReasoningEffort};
use std::collections::HashMap;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum StageKind {
    Agent,
    Command,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum StageRole {
    Worker,
    Reviewer,
}

fn default_true() -> bool {
    true
}

fn default_timeout_seconds() -> u64 {
    300
}

fn default_max_reject_loops() -> u32 {
    2
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ContextInjection {
    #[serde(default = "default_true")]
    pub include_goal: bool,
    #[serde(default = "default_true")]
    pub include_previous_output: bool,
    #[serde(default)]
    pub include_git_diff: bool,
    #[serde(default)]
    pub include_command_output: bool,
}

impl Default for ContextInjection {
    fn default() -> Self {
        Self {
            include_goal: true,
            include_previous_output: true,
            include_git_diff: false,
            include_command_output: false,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowStage {
    pub id: String,
    pub name: String,
    pub kind: StageKind,
    pub role: StageRole,
    pub source: CliSource,
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub reasoning_effort: ReasoningEffort,
    #[serde(default)]
    pub execution_mode: ExecutionMode,
    #[serde(default)]
    pub prompt_template: String,
    #[serde(default = "default_true")]
    pub reuse_session_on_retry: bool,
    #[serde(default)]
    pub command: Option<String>,
    #[serde(default = "default_timeout_seconds")]
    pub timeout_seconds: u64,
    #[serde(default)]
    pub idle_timeout_seconds: Option<u64>,
    #[serde(default)]
    pub context: ContextInjection,
    #[serde(default)]
    pub pause_after: bool,
    #[serde(default)]
    pub reject_target_stage_id: Option<String>,
    #[serde(default = "default_max_reject_loops")]
    pub max_reject_loops: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowTemplate {
    pub id: String,
    pub name: String,
    pub description: String,
    #[serde(default)]
    pub builtin: bool,
    #[serde(default = "default_true")]
    pub allow_interactive_control: bool,
    pub stages: Vec<WorkflowStage>,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WorkflowRunStatus {
    Running,
    WaitingHuman,
    Completed,
    Failed,
    Cancelled,
}

impl WorkflowRunStatus {
    pub fn as_str(&self) -> &'static str {
        match self {
            WorkflowRunStatus::Running => "running",
            WorkflowRunStatus::WaitingHuman => "waiting_human",
            WorkflowRunStatus::Completed => "completed",
            WorkflowRunStatus::Failed => "failed",
            WorkflowRunStatus::Cancelled => "cancelled",
        }
    }

    pub fn from_db(s: &str) -> Self {
        match s {
            "running" => WorkflowRunStatus::Running,
            "waiting_human" => WorkflowRunStatus::WaitingHuman,
            "completed" => WorkflowRunStatus::Completed,
            "failed" => WorkflowRunStatus::Failed,
            "cancelled" => WorkflowRunStatus::Cancelled,
            _ => WorkflowRunStatus::WaitingHuman,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum StageRunStatus {
    Running,
    Completed,
    Failed,
    Cancelled,
    Skipped,
}

impl StageRunStatus {
    pub fn as_str(&self) -> &'static str {
        match self {
            StageRunStatus::Running => "running",
            StageRunStatus::Completed => "completed",
            StageRunStatus::Failed => "failed",
            StageRunStatus::Cancelled => "cancelled",
            StageRunStatus::Skipped => "skipped",
        }
    }

    pub fn from_db(s: &str) -> Self {
        match s {
            "running" => StageRunStatus::Running,
            "completed" => StageRunStatus::Completed,
            "failed" => StageRunStatus::Failed,
            "cancelled" => StageRunStatus::Cancelled,
            "skipped" => StageRunStatus::Skipped,
            _ => StageRunStatus::Failed,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "UPPERCASE")]
pub enum VerdictDecision {
    Pass,
    Reject,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum VerdictConfidence {
    #[default]
    Strict,
    Inferred,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StageVerdict {
    pub decision: VerdictDecision,
    #[serde(default)]
    pub confidence: VerdictConfidence,
    #[serde(default)]
    pub summary: String,
    #[serde(default)]
    pub issues: Vec<String>,
    #[serde(default)]
    pub raw_json: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowStageRun {
    pub id: String,
    pub run_id: String,
    pub stage_id: String,
    pub stage_name: String,
    pub stage_index: usize,
    pub attempt: u32,
    pub kind: StageKind,
    #[serde(default)]
    pub source: Option<CliSource>,
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub native_session_id: Option<String>,
    #[serde(default)]
    pub session_id: Option<String>,
    pub rendered_prompt: String,
    #[serde(default)]
    pub output_text: String,
    #[serde(default)]
    pub command_exit_code: Option<i32>,
    pub status: StageRunStatus,
    #[serde(default)]
    pub verdict: Option<StageVerdict>,
    #[serde(default)]
    pub human_note: Option<String>,
    #[serde(default)]
    pub error: Option<String>,
    pub started_at: i64,
    #[serde(default)]
    pub finished_at: Option<i64>,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum WorkflowCostTier {
    Eco,
    #[default]
    Standard,
    Strict,
}

impl WorkflowCostTier {
    pub fn as_str(&self) -> &'static str {
        match self {
            WorkflowCostTier::Eco => "eco",
            WorkflowCostTier::Standard => "standard",
            WorkflowCostTier::Strict => "strict",
        }
    }

    pub fn from_db(s: &str) -> Self {
        match s {
            "eco" => WorkflowCostTier::Eco,
            "strict" => WorkflowCostTier::Strict,
            _ => WorkflowCostTier::Standard,
        }
    }
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowCostSummary {
    pub total_tokens: u64,
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub cache_read_tokens: u64,
    pub cache_write_tokens: u64,
    #[serde(default)]
    pub reasoning_tokens: u64,
    pub cache_hit_rate: f64,
    pub estimated_cost_usd: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowRun {
    pub id: String,
    pub template_id: String,
    pub template_name: String,
    pub workspace_path: String,
    pub goal: String,
    pub stages: Vec<WorkflowStage>,
    pub status: WorkflowRunStatus,
    pub current_stage_index: usize,
    #[serde(default)]
    pub pause_reason: Option<String>,
    #[serde(default)]
    pub pending_feedback: Option<String>,
    #[serde(default)]
    pub stage_sessions: HashMap<String, String>,
    #[serde(default)]
    pub reject_loops: HashMap<String, u32>,
    #[serde(default = "default_true")]
    pub reuse_same_cli_session: bool,
    #[serde(default = "default_true")]
    pub allow_interactive_control: bool,
    #[serde(default)]
    pub cost_tier: WorkflowCostTier,
    #[serde(default)]
    pub max_budget_usd: Option<f64>,
    #[serde(default)]
    pub origin_workspace_path: Option<String>,
    #[serde(default)]
    pub worktree_path: Option<String>,
    #[serde(default)]
    pub worktree_branch: Option<String>,
    #[serde(default)]
    pub worktree_base_branch: Option<String>,
    #[serde(default)]
    pub worktree_cleaned: bool,
    #[serde(default)]
    pub base_commit_sha: Option<String>,
    #[serde(default)]
    pub error: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
    #[serde(default)]
    pub finished_at: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowRunDetail {
    pub run: WorkflowRun,
    pub stage_runs: Vec<WorkflowStageRun>,
    #[serde(default)]
    pub cost_summary: Option<WorkflowCostSummary>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowRunSummary {
    pub id: String,
    pub template_name: String,
    pub workspace_path: String,
    pub goal: String,
    pub status: WorkflowRunStatus,
    pub current_stage_index: usize,
    pub total_stages: usize,
    pub current_stage_name: String,
    #[serde(default)]
    pub pause_reason: Option<String>,
    #[serde(default)]
    pub worktree_branch: Option<String>,
    #[serde(default)]
    pub worktree_cleaned: bool,
    pub created_at: i64,
    pub updated_at: i64,
    #[serde(default)]
    pub finished_at: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "action", rename_all = "snake_case")]
pub enum HumanAction {
    Approve {
        #[serde(default)]
        note: Option<String>,
    },
    Reject {
        #[serde(rename = "targetStageId")]
        target_stage_id: String,
        #[serde(default)]
        note: String,
        #[serde(default, rename = "resetSession")]
        reset_session: Option<bool>,
    },
    Skip {
        #[serde(default)]
        note: Option<String>,
    },
    Retry {
        #[serde(default)]
        note: Option<String>,
        #[serde(default, rename = "executionModeOverride")]
        execution_mode_override: Option<ExecutionMode>,
    },
    Abort {
        #[serde(default)]
        note: Option<String>,
    },
}
