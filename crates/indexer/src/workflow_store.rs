use crate::SessionIndex;
use anyhow::Result;
use rusqlite::{params, OptionalExtension};
use session_hub_core::{estimate_cost_usd, CliSource, TokenUsage};
use session_hub_workflow::{
    builtin_templates, StageKind, StageRunStatus, StageVerdict, WorkflowCostSummary,
    WorkflowCostTier, WorkflowRun, WorkflowRunDetail, WorkflowRunStatus, WorkflowRunSummary,
    WorkflowStage, WorkflowStageRun, WorkflowTemplate,
};
use std::collections::{BTreeSet, HashMap};

fn parse_stage_kind(s: &str) -> StageKind {
    match s {
        "command" => StageKind::Command,
        _ => StageKind::Agent,
    }
}

fn stage_kind_str(kind: StageKind) -> &'static str {
    match kind {
        StageKind::Agent => "agent",
        StageKind::Command => "command",
    }
}

impl SessionIndex {
    pub fn list_workflow_templates(&self) -> Result<Vec<WorkflowTemplate>> {
        let conn = self.conn.lock().expect("sqlite mutex poisoned");
        let mut stmt = conn.prepare(
            "SELECT id, name, description, builtin, stages_json, created_at, updated_at, allow_interactive_control
             FROM workflow_templates
             ORDER BY builtin DESC, updated_at DESC, name ASC",
        )?;
        let rows = stmt.query_map([], |row| {
            let stages_json: String = row.get(4)?;
            let stages: Vec<WorkflowStage> =
                serde_json::from_str(&stages_json).unwrap_or_default();
            Ok(WorkflowTemplate {
                id: row.get(0)?,
                name: row.get(1)?,
                description: row.get(2)?,
                builtin: row.get::<_, i64>(3)? != 0,
                allow_interactive_control: row.get::<_, i64>(7)? != 0,
                stages,
                created_at: row.get(5)?,
                updated_at: row.get(6)?,
            })
        })?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r?);
        }
        Ok(out)
    }

    pub fn upsert_workflow_template(&self, tpl: &WorkflowTemplate) -> Result<WorkflowTemplate> {
        let conn = self.conn.lock().expect("sqlite mutex poisoned");
        let stages_json = serde_json::to_string(&tpl.stages)?;
        let now_ms = chrono::Utc::now().timestamp_millis();
        let created_at = if tpl.created_at > 0 {
            tpl.created_at
        } else {
            now_ms
        };
        let mut saved = tpl.clone();
        saved.created_at = created_at;
        saved.updated_at = now_ms;

        conn.execute(
            "INSERT INTO workflow_templates (id, name, description, builtin, stages_json, created_at, updated_at, allow_interactive_control)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
             ON CONFLICT(id) DO UPDATE SET
               name = excluded.name,
               description = excluded.description,
               stages_json = excluded.stages_json,
               updated_at = excluded.updated_at,
               allow_interactive_control = excluded.allow_interactive_control",
            params![
                saved.id,
                saved.name,
                saved.description,
                if saved.builtin { 1 } else { 0 },
                stages_json,
                saved.created_at,
                saved.updated_at,
                if saved.allow_interactive_control { 1 } else { 0 },
            ],
        )?;
        Ok(saved)
    }

    pub fn delete_workflow_template(&self, id: &str) -> Result<bool> {
        let conn = self.conn.lock().expect("sqlite mutex poisoned");
        let is_builtin: Option<i64> = conn
            .query_row(
                "SELECT builtin FROM workflow_templates WHERE id = ?1",
                params![id],
                |r| r.get(0),
            )
            .optional()?;
        match is_builtin {
            Some(1) => return Ok(false),
            None => return Ok(false),
            Some(_) => {}
        }
        let affected = conn.execute("DELETE FROM workflow_templates WHERE id = ?1", params![id])?;
        Ok(affected > 0)
    }

    pub fn reset_builtin_workflow_templates(&self) -> Result<Vec<WorkflowTemplate>> {
        {
            let conn = self.conn.lock().expect("sqlite mutex poisoned");
            let now_ms = chrono::Utc::now().timestamp_millis();
            for tpl in builtin_templates() {
                let stages_json = serde_json::to_string(&tpl.stages)?;
                conn.execute(
                    "INSERT INTO workflow_templates (id, name, description, builtin, stages_json, created_at, updated_at, allow_interactive_control)
                     VALUES (?1, ?2, ?3, 1, ?4, ?5, ?6, ?7)
                     ON CONFLICT(id) DO UPDATE SET
                       name = excluded.name,
                       description = excluded.description,
                       builtin = 1,
                       stages_json = excluded.stages_json,
                       updated_at = excluded.updated_at,
                       allow_interactive_control = excluded.allow_interactive_control",
                    params![
                        tpl.id,
                        tpl.name,
                        tpl.description,
                        stages_json,
                        tpl.created_at,
                        now_ms,
                        if tpl.allow_interactive_control { 1 } else { 0 },
                    ],
                )?;
            }
        }
        self.list_workflow_templates()
    }

    pub fn get_workflow_template(&self, id: &str) -> Result<Option<WorkflowTemplate>> {
        let conn = self.conn.lock().expect("sqlite mutex poisoned");
        let mut stmt = conn.prepare(
            "SELECT id, name, description, builtin, stages_json, created_at, updated_at, allow_interactive_control
             FROM workflow_templates WHERE id = ?1",
        )?;
        stmt.query_row(params![id], |row| {
            let stages_json: String = row.get(4)?;
            let stages: Vec<WorkflowStage> =
                serde_json::from_str(&stages_json).unwrap_or_default();
            Ok(WorkflowTemplate {
                id: row.get(0)?,
                name: row.get(1)?,
                description: row.get(2)?,
                builtin: row.get::<_, i64>(3)? != 0,
                allow_interactive_control: row.get::<_, i64>(7)? != 0,
                stages,
                created_at: row.get(5)?,
                updated_at: row.get(6)?,
            })
        })
        .optional()
        .map_err(Into::into)
    }

    pub fn create_workflow_run(&self, run: &WorkflowRun) -> Result<()> {
        let conn = self.conn.lock().expect("sqlite mutex poisoned");
        let stages_json = serde_json::to_string(&run.stages)?;
        let stage_sessions_json = serde_json::to_string(&run.stage_sessions)?;
        let reject_loops_json = serde_json::to_string(&run.reject_loops)?;
        conn.execute(
            "INSERT INTO workflow_runs (
                id, template_id, template_name, workspace_path, goal, stages_json,
                status, current_stage_index, pause_reason, pending_feedback,
                stage_sessions_json, reject_loops_json, reuse_same_cli_session, cost_tier, max_budget_usd,
                origin_workspace_path, worktree_path, worktree_branch, worktree_base_branch, worktree_cleaned,
                base_commit_sha, error, created_at, updated_at, finished_at, allow_interactive_control
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20, ?21, ?22, ?23, ?24, ?25, ?26)",
            params![
                run.id,
                run.template_id,
                run.template_name,
                run.workspace_path,
                run.goal,
                stages_json,
                run.status.as_str(),
                run.current_stage_index as i64,
                run.pause_reason,
                run.pending_feedback,
                stage_sessions_json,
                reject_loops_json,
                if run.reuse_same_cli_session { 1 } else { 0 },
                run.cost_tier.as_str(),
                run.max_budget_usd,
                run.origin_workspace_path,
                run.worktree_path,
                run.worktree_branch,
                run.worktree_base_branch,
                if run.worktree_cleaned { 1 } else { 0 },
                run.base_commit_sha,
                run.error,
                run.created_at,
                run.updated_at,
                run.finished_at,
                if run.allow_interactive_control { 1 } else { 0 },
            ],
        )?;
        Ok(())
    }

    pub fn update_workflow_run(&self, run: &WorkflowRun) -> Result<()> {
        let conn = self.conn.lock().expect("sqlite mutex poisoned");
        let stages_json = serde_json::to_string(&run.stages)?;
        let stage_sessions_json = serde_json::to_string(&run.stage_sessions)?;
        let reject_loops_json = serde_json::to_string(&run.reject_loops)?;
        conn.execute(
            "UPDATE workflow_runs SET
                template_name = ?2,
                workspace_path = ?3,
                goal = ?4,
                stages_json = ?5,
                status = ?6,
                current_stage_index = ?7,
                pause_reason = ?8,
                pending_feedback = ?9,
                stage_sessions_json = ?10,
                reject_loops_json = ?11,
                reuse_same_cli_session = ?12,
                cost_tier = ?13,
                max_budget_usd = ?14,
                origin_workspace_path = ?15,
                worktree_path = ?16,
                worktree_branch = ?17,
                worktree_base_branch = ?18,
                worktree_cleaned = ?19,
                base_commit_sha = ?20,
                error = ?21,
                updated_at = ?22,
                finished_at = ?23,
                allow_interactive_control = ?24
             WHERE id = ?1",
            params![
                run.id,
                run.template_name,
                run.workspace_path,
                run.goal,
                stages_json,
                run.status.as_str(),
                run.current_stage_index as i64,
                run.pause_reason,
                run.pending_feedback,
                stage_sessions_json,
                reject_loops_json,
                if run.reuse_same_cli_session { 1 } else { 0 },
                run.cost_tier.as_str(),
                run.max_budget_usd,
                run.origin_workspace_path,
                run.worktree_path,
                run.worktree_branch,
                run.worktree_base_branch,
                if run.worktree_cleaned { 1 } else { 0 },
                run.base_commit_sha,
                run.error,
                run.updated_at,
                run.finished_at,
                if run.allow_interactive_control { 1 } else { 0 },
            ],
        )?;
        Ok(())
    }

    pub fn list_workflow_runs(&self, limit: usize) -> Result<Vec<WorkflowRunSummary>> {
        let conn = self.conn.lock().expect("sqlite mutex poisoned");
        let mut stmt = conn.prepare(
            "SELECT id, template_name, workspace_path, goal, stages_json, status,
                    current_stage_index, pause_reason, worktree_branch, worktree_cleaned,
                    created_at, updated_at, finished_at
             FROM workflow_runs
             ORDER BY updated_at DESC
             LIMIT ?1",
        )?;
        let rows = stmt.query_map(params![limit.clamp(1, 500) as i64], |row| {
            let stages_json: String = row.get(4)?;
            let stages: Vec<WorkflowStage> =
                serde_json::from_str(&stages_json).unwrap_or_default();
            let current_idx = row.get::<_, i64>(6)?.max(0) as usize;
            let status_s: String = row.get(5)?;
            let current_stage_name = stages
                .get(current_idx)
                .map(|s| s.name.clone())
                .or_else(|| stages.last().map(|s| s.name.clone()))
                .unwrap_or_default();
            Ok(WorkflowRunSummary {
                id: row.get(0)?,
                template_name: row.get(1)?,
                workspace_path: row.get(2)?,
                goal: row.get(3)?,
                status: WorkflowRunStatus::from_db(&status_s),
                current_stage_index: current_idx,
                total_stages: stages.len(),
                current_stage_name,
                pause_reason: row.get(7)?,
                worktree_branch: row.get(8)?,
                worktree_cleaned: row.get::<_, i64>(9)? != 0,
                created_at: row.get(10)?,
                updated_at: row.get(11)?,
                finished_at: row.get(12)?,
            })
        })?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r?);
        }
        Ok(out)
    }

    pub fn get_workflow_run(&self, run_id: &str) -> Result<Option<WorkflowRun>> {
        let conn = self.conn.lock().expect("sqlite mutex poisoned");
        conn.query_row(
            "SELECT id, template_id, template_name, workspace_path, goal, stages_json,
                    status, current_stage_index, pause_reason, pending_feedback,
                    stage_sessions_json, reject_loops_json, reuse_same_cli_session, cost_tier, max_budget_usd,
                    origin_workspace_path, worktree_path, worktree_branch, worktree_base_branch, worktree_cleaned,
                    base_commit_sha, error, created_at, updated_at, finished_at, allow_interactive_control
             FROM workflow_runs WHERE id = ?1",
            params![run_id],
            |row| {
                let stages_json: String = row.get(5)?;
                let status_s: String = row.get(6)?;
                let sessions_json: String = row.get(10)?;
                let loops_json: String = row.get(11)?;
                let tier_s: String = row.get(13)?;
                let stages: Vec<WorkflowStage> =
                    serde_json::from_str(&stages_json).unwrap_or_default();
                let stage_sessions: HashMap<String, String> =
                    serde_json::from_str(&sessions_json).unwrap_or_default();
                let reject_loops: HashMap<String, u32> =
                    serde_json::from_str(&loops_json).unwrap_or_default();
                Ok(WorkflowRun {
                    id: row.get(0)?,
                    template_id: row.get(1)?,
                    template_name: row.get(2)?,
                    workspace_path: row.get(3)?,
                    goal: row.get(4)?,
                    stages,
                    status: WorkflowRunStatus::from_db(&status_s),
                    current_stage_index: row.get::<_, i64>(7)?.max(0) as usize,
                    pause_reason: row.get(8)?,
                    pending_feedback: row.get(9)?,
                    stage_sessions,
                    reject_loops,
                    reuse_same_cli_session: row.get::<_, i64>(12)? != 0,
                    allow_interactive_control: row.get::<_, i64>(25)? != 0,
                    cost_tier: WorkflowCostTier::from_db(&tier_s),
                    max_budget_usd: row.get(14)?,
                    origin_workspace_path: row.get(15)?,
                    worktree_path: row.get(16)?,
                    worktree_branch: row.get(17)?,
                    worktree_base_branch: row.get(18)?,
                    worktree_cleaned: row.get::<_, i64>(19)? != 0,
                    base_commit_sha: row.get(20)?,
                    error: row.get(21)?,
                    created_at: row.get(22)?,
                    updated_at: row.get(23)?,
                    finished_at: row.get(24)?,
                })
            },
        )
        .optional()
        .map_err(Into::into)
    }

    pub fn compute_workflow_run_cost(
        &self,
        run: &WorkflowRun,
        stage_runs: &[WorkflowStageRun],
    ) -> Result<Option<WorkflowCostSummary>> {
        let session_ids: BTreeSet<&str> = stage_runs
            .iter()
            .filter_map(|sr| sr.session_id.as_deref())
            .filter(|s| !s.trim().is_empty())
            .collect();
        if session_ids.is_empty() {
            return Ok(None);
        }

        let conn = self.conn.lock().expect("sqlite mutex poisoned");
        let min_ts = run.created_at.saturating_sub(5_000);
        let mut total_usage = TokenUsage::default();
        let mut cost_usd = 0.0f64;
        let mut found_any = false;

        let mut stmt = conn.prepare(
            "SELECT model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, reasoning_tokens
             FROM turn_usages
             WHERE session_id = ?1 AND timestamp >= ?2",
        )?;

        for sid in session_ids {
            let rows = stmt.query_map(params![sid, min_ts], |r| {
                let model: String = r.get(0)?;
                let usage = TokenUsage {
                    input_tokens: r.get::<_, i64>(1)?.max(0) as u64,
                    output_tokens: r.get::<_, i64>(2)?.max(0) as u64,
                    cache_read_tokens: r.get::<_, i64>(3)?.max(0) as u64,
                    cache_write_tokens: r.get::<_, i64>(4)?.max(0) as u64,
                    reasoning_tokens: r.get::<_, i64>(5)?.max(0) as u64,
                };
                Ok((model, usage))
            })?;
            for row in rows {
                let (model, usage) = row?;
                found_any = true;
                cost_usd += estimate_cost_usd(Some(&model), &usage);
                total_usage.add_assign(&usage);
            }
        }

        if !found_any {
            return Ok(None);
        }

        let prompt_total = total_usage
            .input_tokens
            .saturating_add(total_usage.cache_read_tokens)
            .saturating_add(total_usage.cache_write_tokens);
        let cache_hit_rate = if prompt_total > 0 {
            total_usage.cache_read_tokens as f64 / prompt_total as f64
        } else {
            0.0
        };

        Ok(Some(WorkflowCostSummary {
            total_tokens: total_usage.total_tokens(),
            input_tokens: total_usage.input_tokens,
            output_tokens: total_usage.output_tokens,
            cache_read_tokens: total_usage.cache_read_tokens,
            cache_write_tokens: total_usage.cache_write_tokens,
            reasoning_tokens: total_usage.reasoning_tokens,
            cache_hit_rate,
            estimated_cost_usd: cost_usd,
        }))
    }

    pub fn get_workflow_run_detail(&self, run_id: &str) -> Result<Option<WorkflowRunDetail>> {
        let Some(run) = self.get_workflow_run(run_id)? else {
            return Ok(None);
        };
        let stage_runs = self.list_stage_runs(run_id)?;
        let cost_summary = self.compute_workflow_run_cost(&run, &stage_runs)?;
        Ok(Some(WorkflowRunDetail {
            run,
            stage_runs,
            cost_summary,
        }))
    }

    pub fn delete_workflow_run(&self, run_id: &str) -> Result<bool> {
        let conn = self.conn.lock().expect("sqlite mutex poisoned");
        conn.execute(
            "DELETE FROM workflow_stage_runs WHERE run_id = ?1",
            params![run_id],
        )?;
        let affected = conn.execute("DELETE FROM workflow_runs WHERE id = ?1", params![run_id])?;
        Ok(affected > 0)
    }

    pub fn upsert_workflow_stage_run(&self, sr: &WorkflowStageRun) -> Result<()> {
        let conn = self.conn.lock().expect("sqlite mutex poisoned");
        let verdict_json = sr
            .verdict
            .as_ref()
            .and_then(|v| serde_json::to_string(v).ok());
        conn.execute(
            "INSERT INTO workflow_stage_runs (
                id, run_id, stage_id, stage_name, stage_index, attempt, kind, source, model,
                native_session_id, session_id, rendered_prompt, output_text, command_exit_code,
                status, verdict_json, human_note, error, started_at, finished_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20)
             ON CONFLICT(id) DO UPDATE SET
                native_session_id = excluded.native_session_id,
                session_id = excluded.session_id,
                output_text = excluded.output_text,
                command_exit_code = excluded.command_exit_code,
                status = excluded.status,
                verdict_json = excluded.verdict_json,
                human_note = excluded.human_note,
                error = excluded.error,
                finished_at = excluded.finished_at",
            params![
                sr.id,
                sr.run_id,
                sr.stage_id,
                sr.stage_name,
                sr.stage_index as i64,
                sr.attempt as i64,
                stage_kind_str(sr.kind),
                sr.source.map(|s| s.as_str().to_string()),
                sr.model,
                sr.native_session_id,
                sr.session_id,
                sr.rendered_prompt,
                sr.output_text,
                sr.command_exit_code,
                sr.status.as_str(),
                verdict_json,
                sr.human_note,
                sr.error,
                sr.started_at,
                sr.finished_at,
            ],
        )?;
        Ok(())
    }

    pub fn list_stage_runs(&self, run_id: &str) -> Result<Vec<WorkflowStageRun>> {
        let conn = self.conn.lock().expect("sqlite mutex poisoned");
        let mut stmt = conn.prepare(
            "SELECT id, run_id, stage_id, stage_name, stage_index, attempt, kind, source, model,
                    native_session_id, session_id, rendered_prompt, output_text, command_exit_code,
                    status, verdict_json, human_note, error, started_at, finished_at
             FROM workflow_stage_runs
             WHERE run_id = ?1
             ORDER BY started_at ASC, attempt ASC, id ASC",
        )?;
        let rows = stmt.query_map(params![run_id], |row| {
            let kind_s: String = row.get(6)?;
            let source_opt: Option<String> = row.get(7)?;
            let status_s: String = row.get(14)?;
            let verdict_json: Option<String> = row.get(15)?;
            let verdict: Option<StageVerdict> =
                verdict_json.and_then(|j| serde_json::from_str(&j).ok());
            Ok(WorkflowStageRun {
                id: row.get(0)?,
                run_id: row.get(1)?,
                stage_id: row.get(2)?,
                stage_name: row.get(3)?,
                stage_index: row.get::<_, i64>(4)?.max(0) as usize,
                attempt: row.get::<_, i64>(5)?.max(1) as u32,
                kind: parse_stage_kind(&kind_s),
                source: source_opt.as_deref().and_then(CliSource::from_str),
                model: row.get(8)?,
                native_session_id: row.get(9)?,
                session_id: row.get(10)?,
                rendered_prompt: row.get(11)?,
                output_text: row.get(12)?,
                command_exit_code: row.get(13)?,
                status: StageRunStatus::from_db(&status_s),
                verdict,
                human_note: row.get(16)?,
                error: row.get(17)?,
                started_at: row.get(18)?,
                finished_at: row.get(19)?,
            })
        })?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r?);
        }
        Ok(out)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use session_hub_workflow::{VerdictConfidence, VerdictDecision, WorkflowRunStatus};
    use tempfile::tempdir;

    #[test]
    fn seeds_builtins_crud_and_recovers_interrupted_runs() {
        let dir = tempdir().unwrap();
        let db_path = dir.path().join("index.sqlite");

        {
            let idx = SessionIndex::open(&db_path).unwrap();
            let templates = idx.list_workflow_templates().unwrap();
            assert_eq!(templates.len(), 3);
            assert!(templates.iter().all(|t| t.builtin));

            // Cannot delete builtin
            assert!(!idx.delete_workflow_template(&templates[0].id).unwrap());

            // Custom template CRUD
            let mut custom = templates[0].clone();
            custom.id = "custom-1".to_string();
            custom.name = "自定义流程".to_string();
            custom.builtin = false;
            idx.upsert_workflow_template(&custom).unwrap();
            assert_eq!(idx.list_workflow_templates().unwrap().len(), 4);

            // Create running workflow + stage run
            let run = WorkflowRun {
                id: "run-1".to_string(),
                template_id: custom.id.clone(),
                template_name: custom.name.clone(),
                workspace_path: "/tmp/proj".to_string(),
                goal: "Test goal".to_string(),
                stages: custom.stages.clone(),
                status: WorkflowRunStatus::Running,
                current_stage_index: 0,
                pause_reason: None,
                pending_feedback: None,
                stage_sessions: HashMap::new(),
                reject_loops: HashMap::new(),
                reuse_same_cli_session: true,
                allow_interactive_control: true,
                cost_tier: WorkflowCostTier::Standard,
                max_budget_usd: Some(0.5),
                origin_workspace_path: None,
                worktree_path: None,
                worktree_branch: None,
                worktree_base_branch: None,
                worktree_cleaned: false,
                base_commit_sha: None,
                error: None,
                created_at: 100,
                updated_at: 100,
                finished_at: None,
            };
            idx.create_workflow_run(&run).unwrap();

            let sr = WorkflowStageRun {
                id: "sr-1".to_string(),
                run_id: "run-1".to_string(),
                stage_id: "plan".to_string(),
                stage_name: "方案设计".to_string(),
                stage_index: 0,
                attempt: 1,
                kind: StageKind::Agent,
                source: Some(CliSource::Codex),
                model: None,
                native_session_id: Some("nid-1".to_string()),
                session_id: Some("codex:nid-1".to_string()),
                rendered_prompt: "prompt".to_string(),
                output_text: "out".to_string(),
                command_exit_code: None,
                status: StageRunStatus::Running,
                verdict: Some(StageVerdict {
                    decision: VerdictDecision::Pass,
                    confidence: VerdictConfidence::Strict,
                    summary: "ok".to_string(),
                    issues: vec![],
                    raw_json: None,
                }),
                human_note: None,
                error: None,
                started_at: 101,
                finished_at: None,
            };
            idx.upsert_workflow_stage_run(&sr).unwrap();

            assert!(idx.delete_workflow_template("custom-1").unwrap());
            assert_eq!(idx.list_workflow_templates().unwrap().len(), 3);
        }

        // Re-open simulates app restart -> orphaned running workflow becomes waiting_human
        let idx2 = SessionIndex::open(&db_path).unwrap();
        let detail = idx2.get_workflow_run_detail("run-1").unwrap().unwrap();
        assert_eq!(detail.run.status, WorkflowRunStatus::WaitingHuman);
        assert_eq!(
            detail.run.pause_reason.as_deref(),
            Some("interrupted_by_restart")
        );
        assert_eq!(detail.stage_runs.len(), 1);
        assert_eq!(detail.stage_runs[0].status, StageRunStatus::Cancelled);
        assert_eq!(
            detail.stage_runs[0].verdict.as_ref().unwrap().decision,
            VerdictDecision::Pass
        );

        // Verify cost aggregation deduplicates reused session_ids and calculates cache hit rate
        {
            let conn = idx2.conn.lock().unwrap();
            conn.execute(
                "INSERT INTO turn_usages (session_id, turn_key, source, model, workspace_path, timestamp, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, reasoning_tokens)
                 VALUES ('codex:nid-1', 't1', 'codex', 'claude-sonnet-4', '/tmp/proj', 150, 1000, 500, 3000, 0, 0)",
                [],
            ).unwrap();
        }
        let mut sr2 = detail.stage_runs[0].clone();
        sr2.id = "sr-2".to_string();
        sr2.stage_id = "verify".to_string();
        idx2.upsert_workflow_stage_run(&sr2).unwrap();
        let detail_with_cost = idx2.get_workflow_run_detail("run-1").unwrap().unwrap();
        let cost = detail_with_cost.cost_summary.expect("should compute cost");
        assert_eq!(cost.total_tokens, 4500);
        assert!((cost.cache_hit_rate - 0.75).abs() < 1e-6);
        assert!(cost.estimated_cost_usd > 0.0);

        assert!(idx2.delete_workflow_run("run-1").unwrap());
        assert!(idx2.list_workflow_runs(10).unwrap().is_empty());
    }
}
