use crate::git;
use serde::Serialize;
use sha2::{Digest, Sha256};
use session_hub_adapters::{
    is_codex_thread_active_and_visible, promote_codex_exec_thread_to_interactive,
    supersede_codex_fork_parent,
};
use session_hub_core::{
    resolve_login_path, CliAdapter, CliSource, ExecutionMode, ReasoningEffort,
};
use session_hub_indexer::SessionIndex;
use session_hub_runner::{
    archive_codex_thread_via_cli, build_attachments_from_paths, can_use_codex_remote_resume,
    check_workspace_trust, codex_app_server_remote_addr, codex_thread_has_active_writer,
    detect_permission_issue, extract_attached_file_paths, grant_workspace_trust, ChatManager,
    ChatRequest, ChatStreamEvent, PermissionIssueKind,
};
use session_hub_workflow::{
    build_ai_architect_prompt, decide_next_transition, inspect_workspace_profile,
    parse_ai_architect_output, parse_verdict, pick_cli_for_role,
    prompt::MAX_DELTA_STAGE_OUTPUT_BYTES, recommend_workflow_plan,
    render_stage_prompt_with_mode, strip_verdict_block, strip_verdict_protocol_instruction,
    truncate_utf8_tail, HumanAction, PromptRenderContext, PromptResumeMode, StageKind, StageRole,
    StageRunStatus, StageVerdict, TransitionOutcome, VerdictConfidence, VerdictDecision,
    WorkflowCostTier, WorkflowRecommendation, WorkflowRun, WorkflowRunStatus, WorkflowStage,
    WorkflowStageRun,
};
use std::collections::HashMap;
use std::path::Path;
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicI64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::{AppHandle, Emitter};
use tauri_plugin_notification::NotificationExt;
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::process::Command;
use tokio::sync::watch;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

const MAX_DIFF_BYTES: usize = 16_000;
const MAX_DIFF_BYTES_COMPACT: usize = 10_000;
const MAX_CMD_LOG_BYTES: usize = 6_000;
const MAX_CMD_BUFFER_BYTES: usize = 256 * 1024;
const CMD_STREAM_FLUSH_INTERVAL_MS: u64 = 75;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowStepStreamEvent {
    pub workflow_run_id: String,
    pub stage_run_id: String,
    pub stage_id: String,
    pub event: ChatStreamEvent,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum StopSignal {
    None,
    Interrupt,
    Cancel,
}

struct ActiveWorkflowHandle {
    cancel_tx: watch::Sender<StopSignal>,
    done_rx: watch::Receiver<bool>,
    active_chat_run_id: Arc<Mutex<Option<String>>>,
}

#[derive(Clone, Default)]
pub struct WorkflowManager {
    active_runs: Arc<Mutex<HashMap<String, ActiveWorkflowHandle>>>,
    diff_hashes: Arc<Mutex<HashMap<String, [u8; 32]>>>,
}

impl WorkflowManager {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn clear_diff_hashes_for_run(&self, run_id: &str) {
        let prefix = format!("{run_id}:");
        if let Ok(mut guard) = self.diff_hashes.lock() {
            guard.retain(|k, _| !k.starts_with(&prefix));
        }
    }

    pub fn active_count(&self) -> usize {
        self.active_runs.lock().map(|m| m.len()).unwrap_or(0)
    }

    pub fn is_running(&self, run_id: &str) -> bool {
        self.active_runs
            .lock()
            .map(|m| m.contains_key(run_id))
            .unwrap_or(false)
    }

    fn signal_run(
        &self,
        run_id: &str,
        chat_manager: &ChatManager,
        signal: StopSignal,
    ) -> Option<watch::Receiver<bool>> {
        let handle_info = {
            let guard = self.active_runs.lock().expect("workflow mutex poisoned");
            guard.get(run_id).map(|h| {
                let chat_id = h.active_chat_run_id.lock().ok().and_then(|g| g.clone());
                (h.cancel_tx.clone(), h.done_rx.clone(), chat_id)
            })
        };
        let (cancel_tx, done_rx, chat_id) = handle_info?;
        let _ = cancel_tx.send(signal);
        if let Some(cid) = chat_id {
            let _ = chat_manager.cancel(&cid);
        }
        Some(done_rx)
    }

    async fn wait_for_stop(
        &self,
        run_id: &str,
        chat_manager: &ChatManager,
        signal: StopSignal,
        max_wait: Duration,
    ) -> bool {
        let Some(mut done_rx) = self.signal_run(run_id, chat_manager, signal) else {
            return false;
        };
        let _ = tokio::time::timeout(max_wait, done_rx.wait_for(|&done| done)).await;
        true
    }

    #[allow(dead_code)]
    pub fn interrupt_run(&self, run_id: &str, chat_manager: &ChatManager) -> bool {
        self.signal_run(run_id, chat_manager, StopSignal::Interrupt)
            .is_some()
    }

    pub async fn interrupt_run_and_wait(
        &self,
        run_id: &str,
        chat_manager: &ChatManager,
        max_wait: Duration,
    ) -> bool {
        self.wait_for_stop(run_id, chat_manager, StopSignal::Interrupt, max_wait)
            .await
    }

    #[allow(dead_code)]
    pub fn cancel_run(&self, run_id: &str, chat_manager: &ChatManager) -> bool {
        self.signal_run(run_id, chat_manager, StopSignal::Cancel)
            .is_some()
    }

    pub async fn cancel_run_and_wait(
        &self,
        run_id: &str,
        chat_manager: &ChatManager,
        max_wait: Duration,
    ) -> bool {
        self.wait_for_stop(run_id, chat_manager, StopSignal::Cancel, max_wait)
            .await
    }

    pub fn cancel_all(&self, chat_manager: &ChatManager) {
        let snapshot: Vec<(watch::Sender<StopSignal>, Option<String>)> = {
            let guard = self.active_runs.lock().expect("workflow mutex poisoned");
            guard
                .values()
                .map(|h| {
                    let chat_id = h.active_chat_run_id.lock().ok().and_then(|g| g.clone());
                    (h.cancel_tx.clone(), chat_id)
                })
                .collect()
        };
        for (cancel_tx, chat_id) in snapshot {
            let _ = cancel_tx.send(StopSignal::Cancel);
            if let Some(cid) = chat_id {
                let _ = chat_manager.cancel(&cid);
            }
        }
    }

    #[allow(clippy::too_many_arguments)]
    pub fn start_run(
        &self,
        app: AppHandle,
        index: Arc<SessionIndex>,
        adapters: Vec<Arc<dyn CliAdapter>>,
        chat_manager: Arc<ChatManager>,
        template_id: String,
        workspace_path: String,
        goal: String,
        stages_override: Option<Vec<WorkflowStage>>,
        reuse_same_cli_session: bool,
        allow_interactive_control: Option<bool>,
        cost_tier: WorkflowCostTier,
        max_budget_usd: Option<f64>,
        use_worktree: bool,
    ) -> Result<WorkflowRun, String> {
        let goal_trimmed = goal.trim().to_string();
        if goal_trimmed.is_empty() {
            return Err("任务目标不能为空".to_string());
        }
        let ws = workspace_path.trim().to_string();
        if ws.is_empty() || !Path::new(&ws).is_dir() {
            return Err("请选择有效的本地工作目录".to_string());
        }

        let tpl = index
            .get_workflow_template(&template_id)
            .map_err(|e| e.to_string())?
            .ok_or_else(|| "未找到工作流模板".to_string())?;

        let stages = stages_override.unwrap_or_else(|| tpl.stages.clone());
        if stages.is_empty() {
            return Err("工作流至少需要一个阶段".to_string());
        }

        let now = chrono::Utc::now().timestamp_millis();
        let short_id = uuid_short();
        let run_id = format!("wfr-{now}-{short_id}");

        let (effective_ws, origin_ws, wt_path, wt_branch, wt_base) = if use_worktree {
            let created = git::create_workflow_worktree(&ws, &short_id)?;
            let _ = index.upsert_workspace_alias(&created.effective_workspace, &ws, Some(&run_id));
            if created.worktree_root != created.effective_workspace {
                let _ = index.upsert_workspace_alias(&created.worktree_root, &ws, Some(&run_id));
            }
            // Inherit workspace trust from the already-trusted origin repo into the temporary worktree
            let mut seen_trust_sources = Vec::new();
            for st in &stages {
                if st.kind == StageKind::Agent
                    && matches!(st.source, CliSource::Claude | CliSource::Codex)
                    && !seen_trust_sources.contains(&st.source)
                {
                    seen_trust_sources.push(st.source);
                    if check_workspace_trust(st.source, &ws).trusted {
                        let _ = grant_workspace_trust(st.source, &created.effective_workspace);
                        if created.worktree_root != created.effective_workspace {
                            let _ = grant_workspace_trust(st.source, &created.worktree_root);
                        }
                    }
                }
            }
            (
                created.effective_workspace,
                Some(ws.clone()),
                Some(created.worktree_root),
                Some(created.branch),
                Some(created.base_branch),
            )
        } else {
            (ws.clone(), None, None, None, None)
        };

        let base_commit_sha = git::current_head_sha(&effective_ws);

        let effective_allow_interactive =
            allow_interactive_control.unwrap_or(tpl.allow_interactive_control);

        let run = WorkflowRun {
            id: run_id.clone(),
            template_id: tpl.id,
            template_name: tpl.name,
            workspace_path: effective_ws,
            goal: goal_trimmed,
            stages,
            status: WorkflowRunStatus::Running,
            current_stage_index: 0,
            pause_reason: None,
            pending_feedback: None,
            stage_sessions: HashMap::new(),
            reject_loops: HashMap::new(),
            reuse_same_cli_session,
            allow_interactive_control: effective_allow_interactive,
            cost_tier,
            max_budget_usd: max_budget_usd.filter(|v| *v > 0.0),
            origin_workspace_path: origin_ws,
            worktree_path: wt_path,
            worktree_branch: wt_branch,
            worktree_base_branch: wt_base,
            worktree_cleaned: false,
            base_commit_sha,
            error: None,
            created_at: now,
            updated_at: now,
            finished_at: None,
        };

        index.create_workflow_run(&run).map_err(|e| e.to_string())?;
        emit_run_updated(&app, &index, &run.id);
        self.spawn_loop(app, index, adapters, chat_manager, run.clone());
        Ok(run)
    }

    pub fn resume_with_action(
        &self,
        app: AppHandle,
        index: Arc<SessionIndex>,
        adapters: Vec<Arc<dyn CliAdapter>>,
        chat_manager: Arc<ChatManager>,
        run_id: String,
        action: HumanAction,
    ) -> Result<WorkflowRun, String> {
        if self.is_running(&run_id) {
            return Err("该工作流正在运行中，请先停止后再操作".to_string());
        }
        let mut run = index
            .get_workflow_run(&run_id)
            .map_err(|e| e.to_string())?
            .ok_or_else(|| "未找到工作流运行记录".to_string())?;

        if run.stages.is_empty() {
            return Err("工作流没有可执行阶段".to_string());
        }

        if !matches!(action, HumanAction::Abort { .. }) {
            if run.worktree_cleaned {
                return Err(
                    "该工作流的隔离 Worktree 已被清理，无法继续或回退，请点击「再次运行」新建任务"
                        .to_string(),
                );
            }
            if !Path::new(&run.workspace_path).is_dir() {
                return Err(format!(
                    "工作目录不存在或已被移除，无法恢复执行：{}",
                    run.workspace_path
                ));
            }
        }

        let now = chrono::Utc::now().timestamp_millis();
        let stage_incomplete = matches!(
            run.pause_reason.as_deref(),
            Some(
                "interrupted_by_restart"
                    | "interrupted_by_user"
                    | "stage_execution_error"
                    | "stage_timeout"
            )
        );
        let was_budget_paused = run.pause_reason.as_deref() == Some("budget_limit_reached");
        let existing_srs = index.list_stage_runs(&run_id).unwrap_or_default();

        match action {
            HumanAction::Approve { note } => {
                if was_budget_paused {
                    run.max_budget_usd = None;
                }
                let note_clean = note
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string);
                if let Some(ref n) = note_clean {
                    attach_human_note_to_latest(&index, &existing_srs, n);
                    run.pending_feedback = Some(n.clone());
                }
                if !stage_incomplete && !was_budget_paused {
                    run.current_stage_index = run.current_stage_index.saturating_add(1);
                }
                if run.current_stage_index >= run.stages.len() {
                    run.status = WorkflowRunStatus::Completed;
                    run.pause_reason = None;
                    run.error = None;
                    run.updated_at = now;
                    run.finished_at = Some(now);
                    index.update_workflow_run(&run).map_err(|e| e.to_string())?;
                    emit_run_updated(&app, &index, &run.id);
                    send_workflow_notification(
                        &app,
                        format!("工作流已完成 · {}", run.template_name),
                        run.goal.clone(),
                    );
                    return Ok(run);
                }
                run.status = WorkflowRunStatus::Running;
                run.pause_reason = None;
                run.error = None;
                run.finished_at = None;
                run.updated_at = now;
            }
            HumanAction::Reject {
                target_stage_id,
                note,
                reset_session,
            } => {
                if was_budget_paused {
                    run.max_budget_usd = None;
                }
                let target_idx = run
                    .stages
                    .iter()
                    .position(|s| s.id == target_stage_id)
                    .ok_or_else(|| "找不到指定的回退目标阶段".to_string())?;
                let target_stage_name = run.stages[target_idx].name.clone();
                let note_clean = note.trim().to_string();
                if !note_clean.is_empty() {
                    attach_human_note_to_latest(&index, &existing_srs, &note_clean);
                    let current_stage_name = run
                        .stages
                        .get(run.current_stage_index)
                        .map(|s| s.name.as_str())
                        .unwrap_or("当前阶段");
                    run.pending_feedback = Some(format!(
                        "人工在阶段「{current_stage_name}」回退至「{target_stage_name}」并提出以下修改意见：\n\n{note_clean}"
                    ));
                } else {
                    run.pending_feedback = None;
                }
                for st in &run.stages[target_idx..] {
                    run.reject_loops.remove(&st.id);
                }
                let should_reset_session = reset_session.unwrap_or(note_clean.is_empty());
                prune_stage_sessions_for_rollback(&mut run, target_idx, should_reset_session);
                run.current_stage_index = target_idx;
                run.status = WorkflowRunStatus::Running;
                run.pause_reason = None;
                run.error = None;
                run.finished_at = None;
                run.updated_at = now;
            }
            HumanAction::Skip { note } => {
                if was_budget_paused {
                    run.max_budget_usd = None;
                }
                let stage_idx = run.current_stage_index.min(run.stages.len() - 1);
                let stage = &run.stages[stage_idx];
                let attempt = existing_srs
                    .iter()
                    .filter(|s| s.stage_id == stage.id)
                    .count() as u32
                    + 1;
                let note_clean = note
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string);
                let sr = WorkflowStageRun {
                    id: format!("wfs-{now}-{}", uuid_short()),
                    run_id: run.id.clone(),
                    stage_id: stage.id.clone(),
                    stage_name: stage.name.clone(),
                    stage_index: stage_idx,
                    attempt,
                    kind: stage.kind,
                    source: if stage.kind == StageKind::Agent {
                        Some(stage.source)
                    } else {
                        None
                    },
                    model: stage.model.clone(),
                    native_session_id: None,
                    session_id: None,
                    rendered_prompt: String::new(),
                    output_text: String::new(),
                    command_exit_code: None,
                    status: StageRunStatus::Skipped,
                    verdict: None,
                    human_note: note_clean,
                    error: None,
                    started_at: now,
                    finished_at: Some(now),
                };
                let _ = index.upsert_workflow_stage_run(&sr);

                run.pending_feedback = None;
                run.current_stage_index = stage_idx + 1;
                if run.current_stage_index >= run.stages.len() {
                    run.status = WorkflowRunStatus::Completed;
                    run.pause_reason = None;
                    run.error = None;
                    run.updated_at = now;
                    run.finished_at = Some(now);
                    index.update_workflow_run(&run).map_err(|e| e.to_string())?;
                    emit_run_updated(&app, &index, &run.id);
                    return Ok(run);
                }
                run.status = WorkflowRunStatus::Running;
                run.pause_reason = None;
                run.error = None;
                run.finished_at = None;
                run.updated_at = now;
            }
            HumanAction::Retry {
                note,
                execution_mode_override,
            } => {
                let was_timeout_paused = run.pause_reason.as_deref() == Some("stage_timeout");
                let was_trust_paused =
                    run.pause_reason.as_deref() == Some("workspace_trust_required");
                if was_budget_paused {
                    run.max_budget_usd = None;
                }
                let stage_idx = run.current_stage_index.min(run.stages.len() - 1);
                if was_timeout_paused {
                    if let Some(st) = run.stages.get_mut(stage_idx) {
                        if st.kind == StageKind::Agent && st.timeout_seconds > 0 {
                            st.timeout_seconds = st.timeout_seconds.saturating_add(600);
                        }
                    }
                }
                if let Some(mode) = execution_mode_override {
                    if let Some(st) = run.stages.get_mut(stage_idx) {
                        if st.kind == StageKind::Agent {
                            st.execution_mode = mode;
                        }
                    }
                }
                if was_trust_paused {
                    if let (Some(ref orig), Some(st)) =
                        (&run.origin_workspace_path, run.stages.get(stage_idx))
                    {
                        if st.kind == StageKind::Agent
                            && matches!(st.source, CliSource::Claude | CliSource::Codex)
                            && check_workspace_trust(st.source, orig).trusted
                        {
                            let _ = grant_workspace_trust(st.source, &run.workspace_path);
                        }
                    }
                }
                let stage_id = run.stages[stage_idx].id.clone();
                if let Some(n) = note
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    attach_human_note_to_latest(&index, &existing_srs, n);
                    run.pending_feedback = Some(n.to_string());
                } else if was_timeout_paused && run.stage_sessions.contains_key(&stage_id) {
                    run.pending_feedback = Some(
                        "上一轮执行达到时间上限后已暂停并保留会话，请基于当前工作区与已有上下文继续完成剩余工作，不要重复已完成部分。".to_string(),
                    );
                } else {
                    run.pending_feedback = None;
                }
                run.current_stage_index = stage_idx;
                run.status = WorkflowRunStatus::Running;
                run.pause_reason = None;
                run.error = None;
                run.finished_at = None;
                run.updated_at = now;
            }
            HumanAction::Abort { note } => {
                if let Some(n) = note
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    attach_human_note_to_latest(&index, &existing_srs, n);
                }
                run.status = WorkflowRunStatus::Cancelled;
                run.pause_reason = None;
                run.pending_feedback = None;
                run.error = None;
                run.updated_at = now;
                run.finished_at = Some(now);
                index.update_workflow_run(&run).map_err(|e| e.to_string())?;
                emit_run_updated(&app, &index, &run.id);
                return Ok(run);
            }
        }

        index.update_workflow_run(&run).map_err(|e| e.to_string())?;
        emit_run_updated(&app, &index, &run.id);
        self.spawn_loop(app, index, adapters, chat_manager, run.clone());
        Ok(run)
    }

    fn spawn_loop(
        &self,
        app: AppHandle,
        index: Arc<SessionIndex>,
        adapters: Vec<Arc<dyn CliAdapter>>,
        chat_manager: Arc<ChatManager>,
        run: WorkflowRun,
    ) {
        let (cancel_tx, cancel_rx) = watch::channel(StopSignal::None);
        let (done_tx, done_rx) = watch::channel(false);
        let active_chat_run_id = Arc::new(Mutex::new(None));
        {
            let mut guard = self.active_runs.lock().expect("workflow mutex poisoned");
            guard.insert(
                run.id.clone(),
                ActiveWorkflowHandle {
                    cancel_tx,
                    done_rx,
                    active_chat_run_id: active_chat_run_id.clone(),
                },
            );
        }

        let manager_clone = self.clone();
        let diff_hashes = self.diff_hashes.clone();
        let run_id = run.id.clone();
        tokio::spawn(async move {
            execute_workflow_loop(
                app,
                index,
                adapters,
                chat_manager,
                run,
                cancel_rx,
                active_chat_run_id,
                diff_hashes,
            )
            .await;

            if let Ok(mut guard) = manager_clone.active_runs.lock() {
                guard.remove(&run_id);
            }
            let _ = done_tx.send(true);
        });
    }
}

fn attach_human_note_to_latest(
    index: &SessionIndex,
    existing_srs: &[WorkflowStageRun],
    note: &str,
) {
    if let Some(last) = existing_srs.last() {
        let mut updated = last.clone();
        updated.human_note = Some(note.to_string());
        let _ = index.upsert_workflow_stage_run(&updated);
    }
}

fn uuid_short() -> String {
    let nanos = chrono::Utc::now().timestamp_nanos_opt().unwrap_or(0);
    format!("{:x}", (nanos as u64) & 0xffff_ffff)
}

fn emit_run_updated(app: &AppHandle, index: &SessionIndex, run_id: &str) {
    if let Ok(Some(detail)) = index.get_workflow_run_detail(run_id) {
        let _ = app.emit("workflow-run-updated", &detail);
    }
}

fn send_workflow_notification(app: &AppHandle, title: String, body: String) {
    let _ = app
        .notification()
        .builder()
        .title(title)
        .body(body)
        .show();
}

fn summarize_stage_output_for_downstream(sr: &WorkflowStageRun) -> String {
    if sr.kind == StageKind::Agent {
        if let Some(ref v) = sr.verdict {
            if v.confidence == VerdictConfidence::Strict
                && (!v.summary.trim().is_empty() || !v.issues.is_empty())
            {
                let dec = match v.decision {
                    VerdictDecision::Pass => "PASS",
                    VerdictDecision::Reject => "REJECT",
                };
                let mut out = format!("审查结论：{dec}");
                if !v.summary.trim().is_empty() {
                    out.push_str(&format!("\n摘要：{}", v.summary.trim()));
                }
                if !v.issues.is_empty() {
                    out.push_str("\n待修问题：");
                    for issue in &v.issues {
                        out.push_str(&format!("\n- {issue}"));
                    }
                }
                return out;
            }
        }
    }
    sr.output_text.clone()
}

fn build_prompt_context(
    run: &WorkflowRun,
    stage_runs: &[WorkflowStageRun],
    project_profile: String,
    git_diff: String,
) -> PromptRenderContext {
    // Track surviving outputs per stage index in chronological order.
    // Whenever an earlier stage completes again (after a rollback), purge all
    // downstream entries (> stage_index) so stale outputs/test results from an
    // older wave never leak into the new wave.
    let mut active_by_index: HashMap<usize, (&WorkflowStageRun, String)> = HashMap::new();

    for sr in stage_runs {
        if sr.status != StageRunStatus::Completed || sr.output_text.trim().is_empty() {
            continue;
        }
        let digest = if sr.kind == StageKind::Command {
            sr.output_text.clone()
        } else {
            summarize_stage_output_for_downstream(sr)
        };
        active_by_index.retain(|&idx, _| idx <= sr.stage_index);
        active_by_index.insert(sr.stage_index, (sr, digest));
    }

    let mut stage_outputs: HashMap<String, String> = HashMap::new();
    let mut prev_output = String::new();
    let mut best_prev_idx: Option<usize> = None;
    let mut command_output = String::new();
    let mut best_cmd_idx: Option<usize> = None;

    for (&idx, (sr, digest)) in &active_by_index {
        if idx >= run.current_stage_index {
            continue;
        }
        stage_outputs.insert(sr.stage_id.clone(), digest.clone());
        if best_prev_idx.is_none_or(|b| idx > b) {
            best_prev_idx = Some(idx);
            prev_output = digest.clone();
        }
        if sr.kind == StageKind::Command && best_cmd_idx.is_none_or(|b| idx > b) {
            best_cmd_idx = Some(idx);
            if sr.command_exit_code == Some(0) {
                command_output = format!("✅ 命令 `{}` 验证通过 (exit 0)", sr.rendered_prompt.trim());
            } else {
                command_output = sr.output_text.clone();
            }
        }
    }

    let mut prev_output_full_path: Option<String> = None;
    if let Some(best_idx) = best_prev_idx {
        if let Some((sr, _)) = active_by_index.get(&best_idx) {
            if sr.kind == StageKind::Agent && sr.output_text.len() > MAX_DELTA_STAGE_OUTPUT_BYTES {
                if let Ok(path) = crate::platform::save_handoff_file(
                    &format!("wf-{}-{}-a{}", run.id, sr.stage_id, sr.attempt),
                    &sr.output_text,
                ) {
                    prev_output_full_path = Some(path);
                }
            }
        }
    }

    PromptRenderContext {
        goal: run.goal.clone(),
        project_profile,
        prev_output,
        prev_output_full_path,
        stage_outputs,
        git_diff,
        command_output,
        reject_feedback: run.pending_feedback.clone().unwrap_or_default(),
    }
}

/// Runs a single read-only AI architect pass to synthesize a bespoke multi-agent workflow.
/// Gracefully falls back to the instant heuristic recommender if the CLI output isn't valid JSON.
pub async fn ai_generate_workflow_plan(
    chat_manager: Arc<ChatManager>,
    goal: String,
    workspace_path: String,
    installed_clis: Vec<CliSource>,
    preferred_source: Option<CliSource>,
) -> Result<WorkflowRecommendation, String> {
    let ws = workspace_path.clone();
    let profile = tokio::task::spawn_blocking(move || inspect_workspace_profile(&ws))
        .await
        .map_err(|e| e.to_string())?;

    let fallback = recommend_workflow_plan(&goal, &profile, &installed_clis);
    let source = match preferred_source {
        Some(s) if installed_clis.is_empty() || installed_clis.contains(&s) => s,
        _ => pick_cli_for_role(
            &[CliSource::Codex, CliSource::Claude, CliSource::Agy],
            &installed_clis,
        ),
    };

    let prompt = build_ai_architect_prompt(&goal, &profile, &installed_clis);
    let run_id = format!("wf-plan-{}", uuid_short());
    let req = ChatRequest {
        run_id: run_id.clone(),
        source,
        native_session_id: None,
        workspace_path: if Path::new(&workspace_path).is_dir() {
            Some(workspace_path)
        } else {
            None
        },
        model: None,
        execution_mode: ExecutionMode::Plan,
        reasoning_effort: ReasoningEffort::Low,
        fork_session: false,
        codex_remote_addr: None,
        max_turns: Some(1),
        rewrite_from_message_index: None,
        attachments: Vec::new(),
        interactive_control: false,
        prompt,
    };

    let text_buf = Arc::new(Mutex::new(String::new()));
    let text_cb = text_buf.clone();
    let run_fut = chat_manager.run_turn(req, move |ev| match ev {
        ChatStreamEvent::TextDelta { text, .. } => {
            if let Ok(mut g) = text_cb.lock() {
                g.push_str(&text);
            }
        }
        ChatStreamEvent::TextReplace { text, .. } => {
            if let Ok(mut g) = text_cb.lock() {
                *g = text;
            }
        }
        _ => {}
    });

    let res = tokio::time::timeout(Duration::from_secs(90), run_fut).await;
    let raw_output = text_buf.lock().map(|g| g.clone()).unwrap_or_default();

    match res {
        Ok(Ok(_)) => {
            if let Some(plan) = parse_ai_architect_output(&raw_output, &profile, &installed_clis) {
                Ok(plan)
            } else {
                let mut fb = fallback;
                fb.rationale = format!(
                    "{}（AI 编排未返回有效 JSON，已自动回退到智能规则推荐）",
                    fb.rationale
                );
                Ok(fb)
            }
        }
        _ => {
            let _ = chat_manager.cancel(&run_id);
            let mut fb = fallback;
            fb.rationale = format!(
                "{}（AI 编排超时或执行失败，已自动回退到智能规则推荐）",
                fb.rationale
            );
            Ok(fb)
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GeneratedCommitMessage {
    pub message: String,
    /// "ai" | "heuristic"
    pub source: String,
}

fn clean_generated_commit_message(raw: &str) -> String {
    let mut s = raw.trim().to_string();
    if let Some(rest) = s.strip_prefix("```") {
        let rest = rest
            .strip_prefix("text")
            .or_else(|| rest.strip_prefix("gitcommit"))
            .or_else(|| rest.strip_prefix("markdown"))
            .unwrap_or(rest);
        s = rest.trim_start().to_string();
        if let Some(stripped) = s.strip_suffix("```") {
            s = stripped.trim_end().to_string();
        }
    }
    let s = s.trim().trim_matches('"').trim_matches('`').trim();
    // Collapse excessive blank lines
    let mut out: Vec<&str> = Vec::new();
    let mut prev_blank = false;
    for line in s.lines() {
        let trimmed_end = line.trim_end();
        let is_blank = trimmed_end.trim().is_empty();
        if is_blank && prev_blank {
            continue;
        }
        out.push(trimmed_end);
        prev_blank = is_blank;
    }
    out.join("\n").trim().to_string()
}

#[allow(clippy::too_many_arguments)]
pub async fn ai_generate_commit_message(
    chat_manager: Arc<ChatManager>,
    origin_workspace: Option<String>,
    target_workspace: String,
    branch: Option<String>,
    base_branch: Option<String>,
    goal: String,
    locale: String,
    installed_clis: Vec<CliSource>,
) -> Result<GeneratedCommitMessage, String> {
    let origin_c = origin_workspace.clone();
    let target_c = target_workspace.clone();
    let branch_c = branch.clone();
    let base_c = base_branch.clone();
    let ctx = tokio::task::spawn_blocking(move || {
        git::collect_delivery_diff_context(
            origin_c.as_deref(),
            &target_c,
            branch_c.as_deref(),
            base_c.as_deref(),
            10_000,
        )
    })
    .await
    .map_err(|e| e.to_string())??;

    let heuristic =
        git::build_heuristic_commit_message(&goal, &ctx.status_short, &ctx.diff_stat, &locale);
    if !ctx.has_changes || installed_clis.is_empty() {
        return Ok(GeneratedCommitMessage {
            message: heuristic,
            source: "heuristic".to_string(),
        });
    }

    let source = pick_cli_for_role(
        &[CliSource::Claude, CliSource::Codex, CliSource::Agy],
        &installed_clis,
    );

    let lang_rule = if locale.eq_ignore_ascii_case("en") {
        "Write the subject and optional body bullets in concise English."
    } else {
        "类型前缀（feat/fix/refactor/docs/test/chore）保持英文，标题描述与可选要点正文使用简洁的中文。"
    };

    let commit_log_section = if ctx.commit_log.is_empty() {
        String::new()
    } else {
        format!("\n### 分支已有提交记录\n{}\n", ctx.commit_log)
    };
    let diff_stat_section = if ctx.diff_stat.is_empty() {
        String::new()
    } else {
        format!("\n### Diff Stat\n{}\n", ctx.diff_stat)
    };
    let status_section = if ctx.status_short.is_empty() {
        String::new()
    } else {
        format!("\n### Git Status\n{}\n", ctx.status_short)
    };

    let prompt = format!(
        "你是资深软件工程师。请**严格依据下面的真实 Git Diff 与文件变更统计**生成一条精准的 Conventional Commit Message。\n\
要求：\n\
1. 只输出 Commit Message 本身，不要任何解释、前后缀、引号或 Markdown 代码围栏。\n\
2. 第一行格式：`<type>(<scope>): <subject>`（scope 可选，标题尽量不超过 72 字符，末尾不加句号）。\n\
3. 若改动涉及多个模块，可在空一行后附 2~4 条简洁的 `- ` 要点；单点小改只需一行标题。\n\
4. {lang_rule}\n\
5. 原始任务目标仅作背景参考，**严禁虚构 Diff 中不存在的改动**。\n\
6. 严禁调用任何工具或读写文件，仅基于下方内容直接生成。\n\
{status_section}{diff_stat_section}{commit_log_section}\n### 真实 Diff 片段\n```diff\n{}\n```\n\n### 任务目标（仅供参考）\n{}",
        ctx.diff_snippet,
        goal.trim()
    );

    let run_id = format!("wf-commit-{}", uuid_short());
    let req = ChatRequest {
        run_id: run_id.clone(),
        source,
        native_session_id: None,
        workspace_path: if Path::new(&target_workspace).is_dir() {
            Some(target_workspace)
        } else {
            None
        },
        model: None,
        execution_mode: ExecutionMode::Plan,
        reasoning_effort: ReasoningEffort::Low,
        fork_session: false,
        codex_remote_addr: None,
        max_turns: Some(1),
        rewrite_from_message_index: None,
        attachments: Vec::new(),
        interactive_control: false,
        prompt,
    };

    let text_buf = Arc::new(Mutex::new(String::new()));
    let text_cb = text_buf.clone();
    let run_fut = chat_manager.run_turn(req, move |ev| match ev {
        ChatStreamEvent::TextDelta { text, .. } => {
            if let Ok(mut g) = text_cb.lock() {
                g.push_str(&text);
            }
        }
        ChatStreamEvent::TextReplace { text, .. } => {
            if let Ok(mut g) = text_cb.lock() {
                *g = text;
            }
        }
        _ => {}
    });

    let res = tokio::time::timeout(Duration::from_secs(30), run_fut).await;
    let raw = text_buf.lock().map(|g| g.clone()).unwrap_or_default();
    match res {
        Ok(Ok(_)) => {
            let cleaned = clean_generated_commit_message(&raw);
            if !cleaned.is_empty() && cleaned.len() <= 800 {
                Ok(GeneratedCommitMessage {
                    message: cleaned,
                    source: "ai".to_string(),
                })
            } else {
                Ok(GeneratedCommitMessage {
                    message: heuristic,
                    source: "heuristic".to_string(),
                })
            }
        }
        _ => {
            let _ = chat_manager.cancel(&run_id);
            Ok(GeneratedCommitMessage {
                message: heuristic,
                source: "heuristic".to_string(),
            })
        }
    }
}

fn append_bounded_tail(buf: &mut String, chunk: &str, max_bytes: usize) {
    buf.push_str(chunk);
    if buf.len() <= max_bytes {
        return;
    }
    let mut cut = buf.len().saturating_sub(max_bytes);
    while cut < buf.len() && !buf.is_char_boundary(cut) {
        cut += 1;
    }
    if let Some(nl_rel) = buf[cut..].find('\n') {
        cut += nl_rel + 1;
    }
    if cut > 0 && cut <= buf.len() {
        buf.drain(..cut);
    }
}

fn extract_handoff_paths_in_text(text: &str) -> Vec<String> {
    let mut out = Vec::new();
    for marker in [
        "完整审查报告原文指针（含完整上下文与行号，需核对细节时请直接读取）：",
        "如需完整细节请直接读取上游完整产出文件: ",
    ] {
        let mut cursor = 0;
        while let Some(rel) = text[cursor..].find(marker) {
            let start = cursor + rel + marker.len();
            let tail = &text[start..];
            let end = tail
                .find(|c| matches!(c, '\n' | '\r' | ')'))
                .unwrap_or(tail.len());
            let candidate = tail[..end].trim().trim_end_matches("...").trim();
            if !candidate.is_empty() && !out.contains(&candidate.to_string()) {
                out.push(candidate.to_string());
            }
            cursor = start + end;
        }
    }
    out
}

#[allow(clippy::too_many_arguments)]
async fn execute_workflow_loop(
    app: AppHandle,
    index: Arc<SessionIndex>,
    adapters: Vec<Arc<dyn CliAdapter>>,
    chat_manager: Arc<ChatManager>,
    mut run: WorkflowRun,
    mut cancel_rx: watch::Receiver<StopSignal>,
    active_chat_run_id: Arc<Mutex<Option<String>>>,
    diff_hashes: Arc<Mutex<HashMap<String, [u8; 32]>>>,
) {
    let ws_profile = {
        let ws = run.workspace_path.clone();
        tokio::task::spawn_blocking(move || inspect_workspace_profile(&ws).summary)
            .await
            .unwrap_or_default()
    };

    while run.status == WorkflowRunStatus::Running && run.current_stage_index < run.stages.len() {
        match *cancel_rx.borrow() {
            StopSignal::Interrupt => {
                mark_run_interrupted(&app, &index, &mut run);
                break;
            }
            StopSignal::Cancel => {
                mark_run_cancelled(&app, &index, &mut run);
                break;
            }
            StopSignal::None => {}
        }

        let stage = run.stages[run.current_stage_index].clone();
        let existing_srs = index.list_stage_runs(&run.id).unwrap_or_default();
        let attempt = existing_srs
            .iter()
            .filter(|s| s.stage_id == stage.id)
            .count() as u32
            + 1;

        let now = chrono::Utc::now().timestamp_millis();
        let stage_run_id = format!("wfs-{now}-{}", uuid_short());

        let mut git_diff = if stage.kind == StageKind::Agent && stage.context.include_git_diff {
            let ws = run.workspace_path.clone();
            let base_ref = run
                .base_commit_sha
                .clone()
                .or_else(|| run.worktree_base_branch.clone());
            let compact_diff = attempt > 1 || run.cost_tier == WorkflowCostTier::Eco;
            let (diff_max, diff_ctx) = if compact_diff {
                (MAX_DIFF_BYTES_COMPACT, 1)
            } else {
                (MAX_DIFF_BYTES, 2)
            };
            tokio::task::spawn_blocking(move || {
                git::collect_workflow_git_diff_from_base(
                    &ws,
                    base_ref.as_deref(),
                    diff_max,
                    diff_ctx,
                )
            })
            .await
            .unwrap_or_default()
        } else {
            String::new()
        };

        // 0-Token empty-diff pre-verify intercept: avoid waking an expensive reviewer when no code changed
        let had_edit_worker = run.stages[..run.current_stage_index].iter().any(|s| {
            s.kind == StageKind::Agent
                && matches!(
                    s.execution_mode,
                    ExecutionMode::Auto | ExecutionMode::AcceptEdits
                )
        });
        if stage.kind == StageKind::Agent
            && stage.role == StageRole::Reviewer
            && stage.context.include_git_diff
            && had_edit_worker
            && git_diff.trim().is_empty()
        {
            if let Some(target_id) = stage.reject_target_stage_id.as_deref() {
                if let Some(target_idx) = run.stages.iter().position(|s| s.id == target_id) {
                    let used = run.reject_loops.get(&stage.id).copied().unwrap_or(0);
                    if target_idx < run.current_stage_index && used < stage.max_reject_loops {
                        let sr_skip = WorkflowStageRun {
                            id: stage_run_id.clone(),
                            run_id: run.id.clone(),
                            stage_id: stage.id.clone(),
                            stage_name: stage.name.clone(),
                            stage_index: run.current_stage_index,
                            attempt,
                            kind: stage.kind,
                            source: Some(stage.source),
                            model: None,
                            native_session_id: None,
                            session_id: None,
                            rendered_prompt: "（0 Token 本地预检）工作区 git diff 为空".to_string(),
                            output_text: "（0 Token 预检拦截）检测到工作区无任何有效代码变更，跳过昂贵验收模型，已自动退回实现阶段。".to_string(),
                            command_exit_code: None,
                            status: StageRunStatus::Completed,
                            verdict: Some(StageVerdict {
                                decision: VerdictDecision::Reject,
                                confidence: VerdictConfidence::Strict,
                                summary: "工作区无代码改动（0 Token 预检拦截）".to_string(),
                                issues: vec!["尚未检测到任何代码修改，请直接落实修改后再进入验收".to_string()],
                                raw_json: None,
                            }),
                            human_note: None,
                            error: None,
                            started_at: now,
                            finished_at: Some(now),
                        };
                        let _ = index.upsert_workflow_stage_run(&sr_skip);
                        let entry = run.reject_loops.entry(stage.id.clone()).or_insert(0);
                        *entry = entry.saturating_add(1);
                        run.pending_feedback = Some(
                            "（0 Token 预检拦截）上一轮未检测到任何工作区文件改动，请实际落实代码修改后再结束本轮。".to_string(),
                        );
                        run.current_stage_index = target_idx;
                        run.updated_at = now;
                        let _ = index.update_workflow_run(&run);
                        emit_run_updated(&app, &index, &run.id);
                        continue;
                    }
                }
            }
        }

        // Choose warm session reuse strategy: same-stage retry > same-CLI cross-stage > fresh cold start
        let cli_session_key = format!("cli:{}", stage.source.as_str());
        let (existing_nid, resume_mode) = if stage.kind == StageKind::Agent {
            if stage.reuse_session_on_retry {
                if let Some(nid) = run.stage_sessions.get(&stage.id).cloned() {
                    (Some(nid), PromptResumeMode::SameStageRetry)
                } else if run.reuse_same_cli_session {
                    if let Some(nid) = run.stage_sessions.get(&cli_session_key).cloned() {
                        (Some(nid), PromptResumeMode::SameCliCrossStage)
                    } else {
                        (None, PromptResumeMode::Fresh)
                    }
                } else {
                    (None, PromptResumeMode::Fresh)
                }
            } else if run.reuse_same_cli_session {
                if let Some(nid) = run.stage_sessions.get(&cli_session_key).cloned() {
                    (Some(nid), PromptResumeMode::SameCliCrossStage)
                } else {
                    (None, PromptResumeMode::Fresh)
                }
            } else {
                (None, PromptResumeMode::Fresh)
            }
        } else {
            (None, PromptResumeMode::Fresh)
        };

        let current_diff_hash: Option<[u8; 32]> = if stage.kind == StageKind::Agent
            && stage.context.include_git_diff
            && !git_diff.trim().is_empty()
        {
            Some(Sha256::digest(git_diff.as_bytes()).into())
        } else {
            None
        };
        if let (Some(ref nid), Some(hash)) = (&existing_nid, current_diff_hash) {
            let sess_key = format!("{}:{}:{nid}", run.id, stage.source.as_str());
            let matched = diff_hashes
                .lock()
                .ok()
                .and_then(|g| g.get(&sess_key).copied())
                == Some(hash);
            if matched {
                git_diff = "（工作区 Git Diff 与当前会话上一轮已注入内容完全一致，已省略重复内容以节省 Token）".to_string();
            }
        }

        let (rendered_prompt, upstream_pointer_path) = if stage.kind == StageKind::Agent {
            let ctx = build_prompt_context(&run, &existing_srs, ws_profile.clone(), git_diff);
            let ptr = ctx.prev_output_full_path.clone();
            (render_stage_prompt_with_mode(&stage, &ctx, resume_mode), ptr)
        } else {
            (stage.command.clone().unwrap_or_default(), None)
        };
        let display_prompt = if stage.kind == StageKind::Agent {
            strip_verdict_protocol_instruction(&rendered_prompt)
        } else {
            rendered_prompt.clone()
        };

        let mut sr = WorkflowStageRun {
            id: stage_run_id.clone(),
            run_id: run.id.clone(),
            stage_id: stage.id.clone(),
            stage_name: stage.name.clone(),
            stage_index: run.current_stage_index,
            attempt,
            kind: stage.kind,
            source: if stage.kind == StageKind::Agent {
                Some(stage.source)
            } else {
                None
            },
            model: stage.model.clone(),
            native_session_id: existing_nid.clone(),
            session_id: existing_nid
                .as_ref()
                .map(|nid| format!("{}:{nid}", stage.source.as_str())),
            rendered_prompt: display_prompt,
            output_text: String::new(),
            command_exit_code: None,
            status: StageRunStatus::Running,
            verdict: None,
            human_note: None,
            error: None,
            started_at: now,
            finished_at: None,
        };

        let _ = index.upsert_workflow_stage_run(&sr);
        run.updated_at = now;
        let _ = index.update_workflow_run(&run);
        emit_run_updated(&app, &index, &run.id);

        let mut command_failed_output: Option<String> = None;
        let mut stage_error: Option<String> = None;
        let mut stage_stderr_lines: Vec<String> = Vec::new();
        let mut stage_timed_out = false;
        let mut cancelled = false;

        match stage.kind {
            StageKind::Agent => {
                let chat_run_id = format!("wf-{}-{}", run.id, stage_run_id);
                if let Ok(mut g) = active_chat_run_id.lock() {
                    *g = Some(chat_run_id.clone());
                }

                let max_turns = if stage.role == StageRole::Reviewer
                    && stage.execution_mode == ExecutionMode::Plan
                {
                    Some(if run.cost_tier == WorkflowCostTier::Eco {
                        4
                    } else {
                        8
                    })
                } else {
                    None
                };

                let mut att_paths = extract_attached_file_paths(&run.goal);
                for p in extract_attached_file_paths(&rendered_prompt) {
                    if !att_paths.contains(&p) {
                        att_paths.push(p);
                    }
                }
                if let Some(ref ptr) = upstream_pointer_path {
                    if !att_paths.contains(ptr) {
                        att_paths.push(ptr.clone());
                    }
                }
                for ptr in extract_handoff_paths_in_text(&rendered_prompt) {
                    if !att_paths.contains(&ptr) {
                        att_paths.push(ptr);
                    }
                }
                let attachments = build_attachments_from_paths(&att_paths);

                let mut req = ChatRequest {
                    run_id: chat_run_id.clone(),
                    source: stage.source,
                    native_session_id: existing_nid.clone(),
                    workspace_path: Some(run.workspace_path.clone()),
                    model: stage.model.clone(),
                    execution_mode: stage.execution_mode,
                    reasoning_effort: stage.reasoning_effort,
                    fork_session: false,
                    codex_remote_addr: None,
                    max_turns,
                    rewrite_from_message_index: None,
                    attachments,
                    interactive_control: run.allow_interactive_control,
                    prompt: rendered_prompt,
                };

                if stage.source == CliSource::Codex
                    && existing_nid
                        .as_deref()
                        .is_some_and(codex_thread_has_active_writer)
                {
                    if req.interactive_control {
                        req.codex_remote_addr = None;
                        req.fork_session = true;
                    } else {
                        let remote = codex_app_server_remote_addr();
                        if remote.is_some() && can_use_codex_remote_resume(&req) {
                            req.codex_remote_addr = remote;
                        } else {
                            req.fork_session = true;
                        }
                    }
                }
                let codex_fork_parent_nid: Option<String> =
                    if stage.source == CliSource::Codex && req.fork_session {
                        req.native_session_id.clone()
                    } else {
                        None
                    };
                let codex_remote_for_archive = if stage.source == CliSource::Codex {
                    req.codex_remote_addr
                        .clone()
                        .or_else(codex_app_server_remote_addr)
                } else {
                    None
                };

                let text_buf = Arc::new(Mutex::new(String::new()));
                let resolved_nid = Arc::new(Mutex::new(existing_nid.clone()));
                let resolved_sid = Arc::new(Mutex::new(sr.session_id.clone()));
                let exit_code_ref = Arc::new(Mutex::new(0i32));
                let err_ref = Arc::new(Mutex::new(None::<String>));
                let stderr_buf = Arc::new(Mutex::new(Vec::<String>::new()));
                let succeeded_flag = Arc::new(AtomicBool::new(false));

                let app_emit = app.clone();
                let wf_run_id = run.id.clone();
                let sr_id_emit = stage_run_id.clone();
                let st_id_emit = stage.id.clone();
                let text_cb = text_buf.clone();
                let nid_cb = resolved_nid.clone();
                let sid_cb = resolved_sid.clone();
                let exit_cb = exit_code_ref.clone();
                let err_cb = err_ref.clone();
                let stderr_cb = stderr_buf.clone();
                let ok_cb = succeeded_flag.clone();

                let idle_timeout_secs = stage.idle_timeout_seconds.unwrap_or(300).max(30);
                let hard_cap_secs = if stage.timeout_seconds == 0 {
                    None
                } else {
                    Some(stage.timeout_seconds.max(idle_timeout_secs))
                };
                let started_ms = chrono::Utc::now().timestamp_millis();
                let last_activity_ms = Arc::new(AtomicI64::new(started_ms));
                let activity_cb = last_activity_ms.clone();
                let awaiting_interaction = Arc::new(AtomicBool::new(false));
                let awaiting_cb = awaiting_interaction.clone();
                let app_notif = app.clone();
                let tpl_name_notif = run.template_name.clone();
                let stage_name_notif = stage.name.clone();

                let run_fut = chat_manager.run_turn(req, move |ev| {
                    activity_cb.store(chrono::Utc::now().timestamp_millis(), Ordering::Relaxed);
                    match &ev {
                        ChatStreamEvent::InteractionRequired { interaction, .. } => {
                            awaiting_cb.store(true, Ordering::Relaxed);
                            let body = if interaction.kind == "ask_user_question" {
                                format!("阶段「{stage_name_notif}」有待回答的问题，请点击处理")
                            } else {
                                format!(
                                    "阶段「{stage_name_notif}」请求使用工具 {}",
                                    interaction.tool_name
                                )
                            };
                            send_workflow_notification(
                                &app_notif,
                                format!("工作流等待交互确认 · {tpl_name_notif}"),
                                body,
                            );
                        }
                        ChatStreamEvent::InteractionResolved { .. } => {
                            awaiting_cb.store(false, Ordering::Relaxed);
                            activity_cb
                                .store(chrono::Utc::now().timestamp_millis(), Ordering::Relaxed);
                        }
                        ChatStreamEvent::SessionResolved {
                            native_session_id,
                            session_id,
                            ..
                        } => {
                            if let Ok(mut g) = nid_cb.lock() {
                                *g = Some(native_session_id.clone());
                            }
                            if let Ok(mut g) = sid_cb.lock() {
                                *g = Some(session_id.clone());
                            }
                        }
                        ChatStreamEvent::TextDelta { text, .. } => {
                            if let Ok(mut g) = text_cb.lock() {
                                g.push_str(text);
                            }
                        }
                        ChatStreamEvent::TextReplace { text, .. } => {
                            if let Ok(mut g) = text_cb.lock() {
                                *g = text.clone();
                            }
                        }
                        ChatStreamEvent::StderrLine { line, .. } => {
                            if let Ok(mut g) = stderr_cb.lock() {
                                if g.len() < 40 {
                                    g.push(line.clone());
                                }
                            }
                        }
                        ChatStreamEvent::Completed {
                            exit_code,
                            native_session_id,
                            session_id,
                            error,
                            ..
                        } => {
                            awaiting_cb.store(false, Ordering::Relaxed);
                            if let Ok(mut g) = exit_cb.lock() {
                                *g = *exit_code;
                            }
                            if let Some(nid) = native_session_id {
                                if let Ok(mut g) = nid_cb.lock() {
                                    *g = Some(nid.clone());
                                }
                            }
                            if let Some(sid) = session_id {
                                if let Ok(mut g) = sid_cb.lock() {
                                    *g = Some(sid.clone());
                                }
                            }
                            if let Ok(mut g) = err_cb.lock() {
                                *g = error.clone();
                            }
                            if *exit_code == 0 && error.is_none() {
                                ok_cb.store(true, Ordering::Relaxed);
                            }
                        }
                        _ => {}
                    }
                    let _ = app_emit.emit(
                        "workflow-step-stream",
                        &WorkflowStepStreamEvent {
                            workflow_run_id: wf_run_id.clone(),
                            stage_run_id: sr_id_emit.clone(),
                            stage_id: st_id_emit.clone(),
                            event: ev,
                        },
                    );
                });

                enum AgentWaitOutcome {
                    Finished(anyhow::Result<Option<String>>),
                    IdleTimeout,
                    HardCapTimeout,
                }

                let mut watchdog = tokio::time::interval(Duration::from_secs(1));
                watchdog.tick().await;
                let mut paused_interaction_ms: i64 = 0;
                let wait_outcome = {
                    tokio::pin!(run_fut);
                    loop {
                        tokio::select! {
                            res = &mut run_fut => {
                                break AgentWaitOutcome::Finished(res);
                            }
                            _ = watchdog.tick() => {
                                let now_ms = chrono::Utc::now().timestamp_millis();
                                if awaiting_interaction.load(Ordering::Relaxed) {
                                    paused_interaction_ms = paused_interaction_ms.saturating_add(1000);
                                    last_activity_ms.store(now_ms, Ordering::Relaxed);
                                    continue;
                                }
                                let last_ms = last_activity_ms.load(Ordering::Relaxed);
                                if now_ms.saturating_sub(last_ms) >= (idle_timeout_secs as i64) * 1000 {
                                    break AgentWaitOutcome::IdleTimeout;
                                }
                                if let Some(cap) = hard_cap_secs {
                                    let active_elapsed_ms = now_ms
                                        .saturating_sub(started_ms)
                                        .saturating_sub(paused_interaction_ms);
                                    if active_elapsed_ms >= (cap as i64) * 1000 {
                                        break AgentWaitOutcome::HardCapTimeout;
                                    }
                                }
                            }
                        }
                    }
                };

                if let Ok(mut g) = active_chat_run_id.lock() {
                    *g = None;
                }

                sr.output_text = text_buf.lock().map(|g| g.clone()).unwrap_or_default();
                sr.native_session_id = resolved_nid.lock().ok().and_then(|g| g.clone());
                sr.session_id = resolved_sid.lock().ok().and_then(|g| g.clone());
                stage_stderr_lines = stderr_buf.lock().map(|g| g.clone()).unwrap_or_default();

                if *cancel_rx.borrow() != StopSignal::None {
                    cancelled = true;
                } else {
                    match wait_outcome {
                        AgentWaitOutcome::IdleTimeout => {
                            let _ = chat_manager.cancel(&chat_run_id);
                            stage_timed_out = true;
                            stage_error = Some(format!(
                                "Agent 阶段连续 {idle_timeout_secs}s 无任何输出活动（空闲超时），已自动中止保护现场（已保留会话，可直接点击重试继续）"
                            ));
                        }
                        AgentWaitOutcome::HardCapTimeout => {
                            let _ = chat_manager.cancel(&chat_run_id);
                            stage_timed_out = true;
                            let cap = hard_cap_secs.unwrap_or(idle_timeout_secs);
                            stage_error = Some(format!(
                                "Agent 阶段总耗时达到上限 {cap}s，已自动中止保护现场（已保留会话，点击重试将自动延长上限并续聊）"
                            ));
                        }
                        AgentWaitOutcome::Finished(Ok(_)) => {
                            let code = exit_code_ref.lock().map(|g| *g).unwrap_or(-1);
                            let err = err_ref.lock().ok().and_then(|g| g.clone());
                            if code != 0 || err.is_some() {
                                stage_error =
                                    err.or_else(|| Some(format!("进程异常退出 (exit code {code})")));
                            }
                        }
                        AgentWaitOutcome::Finished(Err(e)) => {
                            stage_error = Some(e.to_string());
                        }
                    }
                }

                if !cancelled {
                    if let Some(ref nid) = sr.native_session_id {
                        if !stage_timed_out {
                            if let Some(hash) = current_diff_hash {
                                if let Ok(mut g) = diff_hashes.lock() {
                                    g.insert(
                                        format!("{}:{}:{nid}", run.id, stage.source.as_str()),
                                        hash,
                                    );
                                }
                            }
                        }
                        run.stage_sessions.insert(stage.id.clone(), nid.clone());
                        if run.reuse_same_cli_session {
                            run.stage_sessions
                                .insert(format!("cli:{}", stage.source.as_str()), nid.clone());
                        }
                        if !stage_timed_out
                            && stage.source == CliSource::Codex
                            && succeeded_flag.load(Ordering::Relaxed)
                        {
                            let nid_owned = nid.clone();
                            let child_visible = tokio::task::spawn_blocking(move || {
                                let _ = promote_codex_exec_thread_to_interactive(&nid_owned);
                                is_codex_thread_active_and_visible(&nid_owned)
                            })
                            .await
                            .unwrap_or(false);
                            if child_visible {
                                if let Some(parent_nid) = codex_fork_parent_nid {
                                    if parent_nid != *nid {
                                        let _ = archive_codex_thread_via_cli(
                                            &parent_nid,
                                            codex_remote_for_archive.as_deref(),
                                        )
                                        .await;
                                        let parent_for_db = parent_nid.clone();
                                        let child_for_db = nid.clone();
                                        let _ = tokio::task::spawn_blocking(move || {
                                            supersede_codex_fork_parent(
                                                &parent_for_db,
                                                &child_for_db,
                                            );
                                        })
                                        .await;
                                    }
                                }
                            }
                        }
                    }
                }

                // Refresh indexed sessions & token stats for this stage's CLI source only
                if !cancelled {
                    let idx_sync = index.clone();
                    let target_adapter = adapters
                        .iter()
                        .find(|a| a.source() == stage.source)
                        .cloned();
                    let adapters_sync = adapters.clone();
                    let app_sync = app.clone();
                    if let Ok(Ok(report)) = tokio::task::spawn_blocking(move || {
                        if let Some(adapter) = target_adapter {
                            idx_sync.sync_source(&adapter)
                        } else {
                            idx_sync.sync_all(&adapters_sync)
                        }
                    })
                    .await
                    {
                        let _ = app_sync.emit("sessions-updated", &report);
                    }
                }
            }
            StageKind::Command => {
                let cmd_str = stage.command.clone().unwrap_or_default();
                let res = run_shell_command(
                    &app,
                    &run.id,
                    &stage_run_id,
                    &stage.id,
                    &run.workspace_path,
                    &cmd_str,
                    stage.timeout_seconds.max(5),
                    &mut cancel_rx,
                )
                .await;

                match res {
                    CommandOutcome::Cancelled => {
                        cancelled = true;
                    }
                    CommandOutcome::Finished { exit_code, output } => {
                        sr.command_exit_code = Some(exit_code);
                        sr.output_text = output.clone();
                        if exit_code != 0 {
                            command_failed_output = Some(output);
                        }
                    }
                    CommandOutcome::TimedOut { output } => {
                        sr.command_exit_code = Some(-1);
                        sr.output_text = output.clone();
                        command_failed_output = Some(format!(
                            "命令执行超时（{}s）\n{output}",
                            stage.timeout_seconds.max(5)
                        ));
                    }
                    CommandOutcome::SpawnError(err) => {
                        stage_error = Some(err);
                    }
                }
            }
        }

        let end_ms = chrono::Utc::now().timestamp_millis();
        sr.finished_at = Some(end_ms);

        if cancelled {
            let stop = *cancel_rx.borrow();
            sr.status = StageRunStatus::Cancelled;
            if stop == StopSignal::Interrupt {
                sr.error = Some("已手动中断，等待下一步决策".to_string());
                let _ = index.upsert_workflow_stage_run(&sr);
                mark_run_interrupted(&app, &index, &mut run);
            } else {
                sr.error = Some("已手动停止工作流".to_string());
                let _ = index.upsert_workflow_stage_run(&sr);
                mark_run_cancelled(&app, &index, &mut run);
            }
            break;
        }

        if let Some(err_msg) = stage_error {
            sr.status = StageRunStatus::Failed;
            sr.error = Some(err_msg.clone());
            let _ = index.upsert_workflow_stage_run(&sr);

            let perm_issue = if stage.kind == StageKind::Agent && !stage_timed_out {
                detect_permission_issue(stage.source, Some(&err_msg), &stage_stderr_lines)
            } else {
                None
            };
            let pause_reason = if stage_timed_out {
                "stage_timeout"
            } else {
                match perm_issue {
                    Some(PermissionIssueKind::WorkspaceTrustRequired) => {
                        "workspace_trust_required"
                    }
                    Some(PermissionIssueKind::ApprovalRequired) => "permission_required",
                    None => "stage_execution_error",
                }
            };
            run.status = WorkflowRunStatus::WaitingHuman;
            run.pause_reason = Some(pause_reason.to_string());
            run.error = Some(err_msg.clone());
            run.updated_at = end_ms;
            let _ = index.update_workflow_run(&run);
            emit_run_updated(&app, &index, &run.id);
            let notif_title = match pause_reason {
                "workspace_trust_required" => {
                    format!("工作流等待权限确认（未信任工作区）· {}", run.template_name)
                }
                "permission_required" => {
                    format!("工作流等待权限确认 · {}", run.template_name)
                }
                _ => format!("工作流暂停（执行出错）· {}", run.template_name),
            };
            send_workflow_notification(&app, notif_title, err_msg);
            break;
        }

        let mut verdict = if stage.kind == StageKind::Agent && stage.role == StageRole::Reviewer {
            parse_verdict(&sr.output_text)
        } else {
            None
        };

        // P1 #6: One-shot low-cost repair when a Reviewer forgets the structured verdict block
        if stage.kind == StageKind::Agent
            && stage.role == StageRole::Reviewer
            && verdict.is_none()
            && !sr.output_text.trim().is_empty()
        {
            if let Some(ref nid) = sr.native_session_id {
                let repair_run_id = format!("wf-verdict-{}-{}", run.id, uuid_short());
                let repair_req = ChatRequest {
                    run_id: repair_run_id.clone(),
                    source: stage.source,
                    native_session_id: Some(nid.clone()),
                    workspace_path: Some(run.workspace_path.clone()),
                    model: stage.model.clone(),
                    execution_mode: ExecutionMode::Plan,
                    reasoning_effort: ReasoningEffort::Low,
                    fork_session: false,
                    codex_remote_addr: None,
                    max_turns: Some(1),
                    rewrite_from_message_index: None,
                    attachments: Vec::new(),
                    interactive_control: false,
                    prompt: "你的上一条审查回复缺少标准结论块。请不要调用工具或复述正文，仅输出如下 JSON 结论块：\n<<<WORKFLOW_VERDICT\n{\"decision\":\"PASS\"|\"REJECT\",\"summary\":\"一句话结论\",\"issues\":[]}\nWORKFLOW_VERDICT>>>".to_string(),
                };
                let repair_buf = Arc::new(Mutex::new(String::new()));
                let r_cb = repair_buf.clone();
                let repair_fut = chat_manager.run_turn(repair_req, move |ev| match ev {
                    ChatStreamEvent::TextDelta { text, .. } => {
                        if let Ok(mut g) = r_cb.lock() {
                            g.push_str(&text);
                        }
                    }
                    ChatStreamEvent::TextReplace { text, .. } => {
                        if let Ok(mut g) = r_cb.lock() {
                            *g = text;
                        }
                    }
                    _ => {}
                });
                if let Ok(Ok(_)) = tokio::time::timeout(Duration::from_secs(60), repair_fut).await {
                    let repaired_raw = repair_buf.lock().map(|g| g.clone()).unwrap_or_default();
                    if let Some(repaired) = parse_verdict(&repaired_raw) {
                        if repaired.confidence == VerdictConfidence::Strict {
                            verdict = Some(repaired);
                        }
                    }
                } else {
                    let _ = chat_manager.cancel(&repair_run_id);
                }
            }
        }

        sr.verdict = verdict.clone();
        sr.status = StageRunStatus::Completed;
        let _ = index.upsert_workflow_stage_run(&sr);

        // Clear one-shot feedback after this stage consumed it
        run.pending_feedback = None;
        run.error = None;

        let transition = decide_next_transition(
            &run,
            &stage,
            verdict.as_ref(),
            command_failed_output.as_deref(),
        );

        match transition {
            TransitionOutcome::AdvanceTo { next_stage_index } => {
                run.current_stage_index = next_stage_index;
                run.updated_at = end_ms;
            }
            TransitionOutcome::LoopBackTo {
                target_stage_index,
                mut feedback,
            } => {
                // P1 #7: Preserve full Reviewer Markdown report as a pointer file for the Worker
                if stage.kind == StageKind::Agent && !sr.output_text.trim().is_empty() {
                    let cleaned_review = strip_verdict_block(&sr.output_text);
                    if !cleaned_review.is_empty() {
                        if let Ok(review_path) = crate::platform::save_handoff_file(
                            &format!("wf-{}-{}-review-a{}", run.id, stage.id, sr.attempt),
                            &cleaned_review,
                        ) {
                            feedback.push_str(&format!(
                                "\n\n完整审查报告原文指针（含完整上下文与行号，需核对细节时请直接读取）：{review_path}"
                            ));
                        }
                    }
                }
                let entry = run.reject_loops.entry(stage.id.clone()).or_insert(0);
                *entry = entry.saturating_add(1);
                run.pending_feedback = Some(feedback);
                run.current_stage_index = target_stage_index;
                run.updated_at = end_ms;
            }
            TransitionOutcome::PauseForHuman { reason, .. } => {
                run.status = WorkflowRunStatus::WaitingHuman;
                run.pause_reason = Some(reason.clone());
                run.updated_at = end_ms;
                let _ = index.update_workflow_run(&run);
                emit_run_updated(&app, &index, &run.id);
                send_workflow_notification(
                    &app,
                    format!("工作流等待确认 · {}", run.template_name),
                    format!("阶段「{}」已结束，请确认下一步操作", stage.name),
                );
                break;
            }
            TransitionOutcome::Complete => {
                run.status = WorkflowRunStatus::Completed;
                run.pause_reason = None;
                run.updated_at = end_ms;
                run.finished_at = Some(end_ms);
                let _ = index.update_workflow_run(&run);
                emit_run_updated(&app, &index, &run.id);
                let prefix = format!("{}:", run.id);
                if let Ok(mut g) = diff_hashes.lock() {
                    g.retain(|k, _| !k.starts_with(&prefix));
                }
                send_workflow_notification(
                    &app,
                    format!("工作流已完成 · {}", run.template_name),
                    run.goal.clone(),
                );
                break;
            }
        }

        // P0 #1: Budget fuse runs AFTER applying AdvanceTo / LoopBackTo so pending feedback & target stage are preserved
        if let Some(budget_limit) = run.max_budget_usd {
            let all_srs = index.list_stage_runs(&run.id).unwrap_or_default();
            if let Ok(Some(cost)) = index.compute_workflow_run_cost(&run, &all_srs) {
                if cost.estimated_cost_usd >= budget_limit {
                    run.status = WorkflowRunStatus::WaitingHuman;
                    run.pause_reason = Some("budget_limit_reached".to_string());
                    run.updated_at = end_ms;
                    let _ = index.update_workflow_run(&run);
                    emit_run_updated(&app, &index, &run.id);
                    send_workflow_notification(
                        &app,
                        format!("工作流触发预算熔断 · {}", run.template_name),
                        format!(
                            "当前估算费用 ${:.3} 已达上限 ${:.2}，已暂停等待确认",
                            cost.estimated_cost_usd, budget_limit
                        ),
                    );
                    break;
                }
            }
        }
        let _ = index.update_workflow_run(&run);
        emit_run_updated(&app, &index, &run.id);
    }
}

fn prune_stage_sessions_for_rollback(
    run: &mut WorkflowRun,
    target_idx: usize,
    should_reset_session: bool,
) {
    let start_idx = if should_reset_session {
        target_idx
    } else {
        target_idx.saturating_add(1)
    };
    for st in run.stages.iter().skip(start_idx) {
        if let Some(removed_nid) = run.stage_sessions.remove(&st.id) {
            let cli_key = format!("cli:{}", st.source.as_str());
            if run.stage_sessions.get(&cli_key) == Some(&removed_nid) {
                run.stage_sessions.remove(&cli_key);
            }
        }
    }
    if !should_reset_session && run.reuse_same_cli_session {
        if let Some(target_stage) = run.stages.get(target_idx) {
            if let Some(nid) = run.stage_sessions.get(&target_stage.id).cloned() {
                run.stage_sessions
                    .insert(format!("cli:{}", target_stage.source.as_str()), nid);
            }
        }
    }
}

fn mark_run_interrupted(app: &AppHandle, index: &SessionIndex, run: &mut WorkflowRun) {
    let now = chrono::Utc::now().timestamp_millis();
    run.status = WorkflowRunStatus::WaitingHuman;
    run.pause_reason = Some("interrupted_by_user".to_string());
    run.error = None;
    run.finished_at = None;
    run.updated_at = now;
    let _ = index.update_workflow_run(run);
    emit_run_updated(app, index, &run.id);
}

fn mark_run_cancelled(app: &AppHandle, index: &SessionIndex, run: &mut WorkflowRun) {
    let now = chrono::Utc::now().timestamp_millis();
    run.status = WorkflowRunStatus::Cancelled;
    run.pause_reason = None;
    run.updated_at = now;
    run.finished_at = Some(now);
    let _ = index.update_workflow_run(run);
    emit_run_updated(app, index, &run.id);
}

enum CommandOutcome {
    Finished { exit_code: i32, output: String },
    TimedOut { output: String },
    Cancelled,
    SpawnError(String),
}

#[allow(clippy::too_many_arguments)]
async fn run_shell_command(
    app: &AppHandle,
    workflow_run_id: &str,
    stage_run_id: &str,
    stage_id: &str,
    workspace_path: &str,
    command_str: &str,
    timeout_seconds: u64,
    cancel_rx: &mut watch::Receiver<StopSignal>,
) -> CommandOutcome {
    let trimmed = command_str.trim();
    if trimmed.is_empty() {
        return CommandOutcome::SpawnError("验证命令不能为空".to_string());
    }

    let synthetic_run_id = format!("wf-{workflow_run_id}-{stage_run_id}");
    let emit = |event: ChatStreamEvent| {
        let _ = app.emit(
            "workflow-step-stream",
            &WorkflowStepStreamEvent {
                workflow_run_id: workflow_run_id.to_string(),
                stage_run_id: stage_run_id.to_string(),
                stage_id: stage_id.to_string(),
                event,
            },
        );
    };

    emit(ChatStreamEvent::Started {
        run_id: synthetic_run_id.clone(),
        source: CliSource::Agy,
        native_session_id: None,
        command_preview: trimmed.to_string(),
    });

    #[cfg(windows)]
    let mut cmd = {
        let mut c = Command::new("cmd");
        c.args(["/C", trimmed]).creation_flags(CREATE_NO_WINDOW);
        c
    };
    #[cfg(not(windows))]
    let mut cmd = {
        let mut c = Command::new("sh");
        c.args(["-lc", trimmed]);
        c
    };

    let login_path = resolve_login_path().await;
    if !login_path.is_empty() {
        if let Ok(joined) = std::env::join_paths(&login_path) {
            cmd.env("PATH", joined);
        }
    }

    cmd.current_dir(workspace_path)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    #[cfg(unix)]
    {
        cmd.process_group(0);
    }

    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(e) => {
            let msg = format!("启动命令失败: {e}");
            emit(ChatStreamEvent::Completed {
                run_id: synthetic_run_id,
                exit_code: -1,
                native_session_id: None,
                session_id: None,
                error: Some(msg.clone()),
            });
            return CommandOutcome::SpawnError(msg);
        }
    };

    let out_buf = Arc::new(Mutex::new(String::new()));
    let (stream_tx, mut stream_rx) = tokio::sync::mpsc::unbounded_channel::<(bool, String)>();

    let flusher_task = {
        let app_c = app.clone();
        let wfr = workflow_run_id.to_string();
        let sri = stage_run_id.to_string();
        let sti = stage_id.to_string();
        let syn = synthetic_run_id.clone();
        tokio::spawn(async move {
            let mut stdout_batch = String::new();
            let mut stderr_batch = String::new();
            let mut ticker =
                tokio::time::interval(Duration::from_millis(CMD_STREAM_FLUSH_INTERVAL_MS));
            ticker.tick().await;

            let emit_batches = |out: &mut String, err: &mut String| {
                if !out.is_empty() {
                    let chunk = std::mem::take(out);
                    let _ = app_c.emit(
                        "workflow-step-stream",
                        &WorkflowStepStreamEvent {
                            workflow_run_id: wfr.clone(),
                            stage_run_id: sri.clone(),
                            stage_id: sti.clone(),
                            event: ChatStreamEvent::TextDelta {
                                run_id: syn.clone(),
                                text: chunk,
                            },
                        },
                    );
                }
                if !err.is_empty() {
                    let chunk = std::mem::take(err);
                    let _ = app_c.emit(
                        "workflow-step-stream",
                        &WorkflowStepStreamEvent {
                            workflow_run_id: wfr.clone(),
                            stage_run_id: sri.clone(),
                            stage_id: sti.clone(),
                            event: ChatStreamEvent::StderrLine {
                                run_id: syn.clone(),
                                line: chunk.trim_end_matches('\n').to_string(),
                            },
                        },
                    );
                }
            };

            loop {
                tokio::select! {
                    maybe_item = stream_rx.recv() => {
                        match maybe_item {
                            Some((false, line)) => {
                                stdout_batch.push_str(&line);
                                stdout_batch.push('\n');
                            }
                            Some((true, line)) => {
                                stderr_batch.push_str(&line);
                                stderr_batch.push('\n');
                            }
                            None => {
                                emit_batches(&mut stdout_batch, &mut stderr_batch);
                                break;
                            }
                        }
                    }
                    _ = ticker.tick() => {
                        emit_batches(&mut stdout_batch, &mut stderr_batch);
                    }
                }
            }
        })
    };

    let stdout_task = child.stdout.take().map(|pipe| {
        let buf = out_buf.clone();
        let tx = stream_tx.clone();
        tokio::spawn(async move {
            let mut reader = BufReader::new(pipe).lines();
            while let Ok(Some(line)) = reader.next_line().await {
                if let Ok(mut g) = buf.lock() {
                    append_bounded_tail(&mut g, &line, MAX_CMD_BUFFER_BYTES);
                    append_bounded_tail(&mut g, "\n", MAX_CMD_BUFFER_BYTES);
                }
                let _ = tx.send((false, line));
            }
        })
    });

    let stderr_task = child.stderr.take().map(|pipe| {
        let buf = out_buf.clone();
        let tx = stream_tx.clone();
        tokio::spawn(async move {
            let mut reader = BufReader::new(pipe).lines();
            while let Ok(Some(line)) = reader.next_line().await {
                if let Ok(mut g) = buf.lock() {
                    append_bounded_tail(&mut g, &line, MAX_CMD_BUFFER_BYTES);
                    append_bounded_tail(&mut g, "\n", MAX_CMD_BUFFER_BYTES);
                }
                let _ = tx.send((true, line));
            }
        })
    });
    drop(stream_tx);

    let sleep = tokio::time::sleep(Duration::from_secs(timeout_seconds));
    tokio::pin!(sleep);

    let outcome = tokio::select! {
        _ = async {
            loop {
                if *cancel_rx.borrow() != StopSignal::None {
                    break;
                }
                if cancel_rx.changed().await.is_err() {
                    std::future::pending::<()>().await;
                }
            }
        } => {
            kill_child(&mut child).await;
            let _ = flusher_task.await;
            CommandOutcome::Cancelled
        }
        _ = &mut sleep => {
            kill_child(&mut child).await;
            let _ = flusher_task.await;
            let raw = out_buf.lock().map(|g| g.clone()).unwrap_or_default();
            CommandOutcome::TimedOut {
                output: truncate_utf8_tail(&raw, MAX_CMD_LOG_BYTES),
            }
        }
        status_res = child.wait() => {
            if let Some(t) = stdout_task {
                let _ = t.await;
            }
            if let Some(t) = stderr_task {
                let _ = t.await;
            }
            let _ = flusher_task.await;
            let exit_code = status_res.ok().and_then(|s| s.code()).unwrap_or(-1);
            let raw = out_buf.lock().map(|g| g.clone()).unwrap_or_default();
            CommandOutcome::Finished {
                exit_code,
                output: truncate_utf8_tail(&raw, MAX_CMD_LOG_BYTES),
            }
        }
    };

    let (code, err) = match &outcome {
        CommandOutcome::Finished { exit_code, .. } => (
            *exit_code,
            if *exit_code != 0 {
                Some(format!("命令退出码 {exit_code}"))
            } else {
                None
            },
        ),
        CommandOutcome::TimedOut { .. } => (-1, Some("命令执行超时".to_string())),
        CommandOutcome::Cancelled => (-1, Some("已手动停止".to_string())),
        CommandOutcome::SpawnError(e) => (-1, Some(e.clone())),
    };
    emit(ChatStreamEvent::Completed {
        run_id: synthetic_run_id,
        exit_code: code,
        native_session_id: None,
        session_id: None,
        error: err,
    });

    outcome
}

async fn kill_child(child: &mut tokio::process::Child) {
    #[cfg(unix)]
    if let Some(pid) = child.id() {
        let pgid = format!("-{pid}");
        let _ = std::process::Command::new("kill")
            .args(["-TERM", &pgid])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
        tokio::time::sleep(Duration::from_millis(80)).await;
        let _ = std::process::Command::new("kill")
            .args(["-KILL", &pgid])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
    }
    #[cfg(windows)]
    if let Some(pid) = child.id() {
        use std::os::windows::process::CommandExt;
        let _ = std::process::Command::new("taskkill")
            .args(["/F", "/T", "/PID", &pid.to_string()])
            .creation_flags(CREATE_NO_WINDOW)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
    }
    let _ = child.kill().await;
    let _ = child.wait().await;
}

#[cfg(test)]
mod tests {
    use super::*;
    use session_hub_workflow::builtin_templates;

    fn make_test_run() -> WorkflowRun {
        let tpl = builtin_templates().into_iter().next().unwrap();
        // builtin-four-stage-delivery: plan(Codex), review-plan(Claude), implement(Agy), verify(Codex)
        WorkflowRun {
            id: "wfr-test".to_string(),
            template_id: tpl.id,
            template_name: tpl.name,
            workspace_path: "/tmp/repo".to_string(),
            goal: "test rollback".to_string(),
            stages: tpl.stages,
            status: WorkflowRunStatus::WaitingHuman,
            current_stage_index: 2,
            pause_reason: Some("interrupted_by_user".to_string()),
            pending_feedback: None,
            stage_sessions: HashMap::new(),
            reject_loops: HashMap::new(),
            reuse_same_cli_session: true,
            allow_interactive_control: true,
            cost_tier: WorkflowCostTier::Standard,
            max_budget_usd: None,
            origin_workspace_path: None,
            worktree_path: None,
            worktree_branch: None,
            worktree_base_branch: None,
            worktree_cleaned: false,
            base_commit_sha: None,
            error: None,
            created_at: 0,
            updated_at: 0,
            finished_at: None,
        }
    }

    #[test]
    fn rollback_with_reset_session_clears_target_and_downstream_sessions() {
        let mut run = make_test_run();
        run.stage_sessions.insert("plan".into(), "nid-plan".into());
        run.stage_sessions
            .insert("cli:codex".into(), "nid-verify".into());
        run.stage_sessions
            .insert("review-plan".into(), "nid-review".into());
        run.stage_sessions
            .insert("cli:claude".into(), "nid-review".into());
        run.stage_sessions
            .insert("implement".into(), "nid-impl".into());
        run.stage_sessions
            .insert("cli:agy".into(), "nid-impl".into());
        run.stage_sessions
            .insert("verify".into(), "nid-verify".into());

        prune_stage_sessions_for_rollback(&mut run, 0, true);
        assert!(run.stage_sessions.is_empty());
    }

    #[test]
    fn rollback_preserving_target_session_prunes_downstream_and_restores_cli_key() {
        let mut run = make_test_run();
        run.stage_sessions.insert("plan".into(), "nid-plan".into());
        run.stage_sessions
            .insert("cli:codex".into(), "nid-verify".into());
        run.stage_sessions
            .insert("review-plan".into(), "nid-review".into());
        run.stage_sessions
            .insert("cli:claude".into(), "nid-review".into());
        run.stage_sessions
            .insert("implement".into(), "nid-impl".into());
        run.stage_sessions
            .insert("cli:agy".into(), "nid-impl".into());
        run.stage_sessions
            .insert("verify".into(), "nid-verify".into());

        prune_stage_sessions_for_rollback(&mut run, 0, false);
        assert_eq!(
            run.stage_sessions.get("plan").map(String::as_str),
            Some("nid-plan")
        );
        assert_eq!(
            run.stage_sessions.get("cli:codex").map(String::as_str),
            Some("nid-plan")
        );
        assert!(!run.stage_sessions.contains_key("review-plan"));
        assert!(!run.stage_sessions.contains_key("cli:claude"));
        assert!(!run.stage_sessions.contains_key("implement"));
        assert!(!run.stage_sessions.contains_key("cli:agy"));
        assert!(!run.stage_sessions.contains_key("verify"));
    }

    fn make_stage_run(
        id: &str,
        stage_id: &str,
        stage_index: usize,
        kind: StageKind,
        output_text: &str,
        exit_code: Option<i32>,
    ) -> WorkflowStageRun {
        WorkflowStageRun {
            id: id.to_string(),
            run_id: "wfr-test".to_string(),
            stage_id: stage_id.to_string(),
            stage_name: stage_id.to_string(),
            stage_index,
            attempt: 1,
            kind,
            source: if kind == StageKind::Agent {
                Some(CliSource::Codex)
            } else {
                None
            },
            model: None,
            native_session_id: None,
            session_id: None,
            rendered_prompt: if kind == StageKind::Command {
                "cargo test".to_string()
            } else {
                String::new()
            },
            output_text: output_text.to_string(),
            command_exit_code: exit_code,
            status: StageRunStatus::Completed,
            verdict: None,
            human_note: None,
            error: None,
            started_at: 0,
            finished_at: Some(1),
        }
    }

    #[test]
    fn prompt_context_purges_stale_downstream_outputs_after_rollback() {
        let mut run = make_test_run();
        let history = vec![
            make_stage_run("s1", "plan", 0, StageKind::Agent, "plan-v1", None),
            make_stage_run("s2", "review-plan", 1, StageKind::Agent, "review-v1", None),
            make_stage_run("s3", "implement", 2, StageKind::Command, "ok-v1", Some(0)),
            // Rolled back to stage 0 and finished plan-v2
            make_stage_run("s4", "plan", 0, StageKind::Agent, "plan-v2", None),
        ];

        // At stage 0: prev_output and command_output must be empty (no leak from future stages)
        run.current_stage_index = 0;
        let ctx0 = build_prompt_context(&run, &history, String::new(), String::new());
        assert!(ctx0.prev_output.is_empty());
        assert!(ctx0.stage_outputs.is_empty());
        assert!(ctx0.command_output.is_empty());

        // At stage 1: sees plan-v2, NOT review-v1 or ok-v1
        run.current_stage_index = 1;
        let ctx1 = build_prompt_context(&run, &history, String::new(), String::new());
        assert_eq!(ctx1.prev_output, "plan-v2");
        assert_eq!(
            ctx1.stage_outputs.get("plan").map(String::as_str),
            Some("plan-v2")
        );
        assert!(!ctx1.stage_outputs.contains_key("review-plan"));
        assert!(!ctx1.stage_outputs.contains_key("implement"));
        assert!(ctx1.command_output.is_empty());

        // Linear progression after wave 2 stage 1 completes
        let mut history2 = history;
        history2.push(make_stage_run(
            "s5",
            "review-plan",
            1,
            StageKind::Agent,
            "review-v2",
            None,
        ));
        run.current_stage_index = 2;
        let ctx2 = build_prompt_context(&run, &history2, String::new(), String::new());
        assert_eq!(ctx2.prev_output, "review-v2");
        assert_eq!(
            ctx2.stage_outputs.get("plan").map(String::as_str),
            Some("plan-v2")
        );
        assert_eq!(
            ctx2.stage_outputs.get("review-plan").map(String::as_str),
            Some("review-v2")
        );
        assert!(ctx2.command_output.is_empty());
    }

    #[test]
    fn bounded_tail_and_handoff_pointer_extraction_work() {
        let mut buf = String::new();
        for i in 0..20 {
            append_bounded_tail(&mut buf, &format!("line-{i:02}\n"), 40);
        }
        assert!(buf.len() <= 40);
        assert!(buf.contains("line-19"));
        assert!(!buf.contains("line-00"));

        let text = "说明\n\n完整审查报告原文指针（含完整上下文与行号，需核对细节时请直接读取）：/tmp/handoffs/rev-1.md\n\n... (已自动精简中间冗长内容以节省 Token；如需完整细节请直接读取上游完整产出文件: /tmp/handoffs/up-2.md) ...";
        let ptrs = extract_handoff_paths_in_text(text);
        assert_eq!(
            ptrs,
            vec!["/tmp/handoffs/rev-1.md", "/tmp/handoffs/up-2.md"]
        );
    }
}
