mod workflow_store;

use anyhow::{Context, Result};
use chrono::{Local, TimeZone, Timelike};
use rusqlite::{params, Connection, OptionalExtension};
use session_hub_core::adapter::file_stat;
use session_hub_core::{
    estimate_cost_usd, CliAdapter, CliSource, DailyTokenStat, HourlyTokenStat, ModelTokenStat,
    SessionQuery, SessionSummary, SourceTokenStat, SyncReport, TokenStatsReport, TokenUsage,
    WorkspaceStat, WorkspaceTokenStat,
};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

pub struct SessionIndex {
    conn: Mutex<Connection>,
    sync_lock: Mutex<()>,
}

impl SessionIndex {
    pub fn open_default() -> Result<Self> {
        let data_root = dirs::data_local_dir()
            .or_else(dirs::home_dir)
            .unwrap_or_else(|| PathBuf::from("."));
        let base = data_root.join("com.local.cli-orbit");
        std::fs::create_dir_all(&base)?;
        let db_path = base.join("index.sqlite");
        // Seamless one-time migration from legacy com.local.cli-hub index (preserves pinned sessions)
        if !db_path.exists() {
            let legacy = data_root.join("com.local.cli-hub").join("index.sqlite");
            if legacy.is_file() {
                let _ = std::fs::copy(&legacy, &db_path);
            }
        }
        Self::open(&db_path)
    }

    pub fn open(db_path: &Path) -> Result<Self> {
        if let Some(parent) = db_path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        let conn = Connection::open(db_path)
            .with_context(|| format!("failed to open sqlite index at {}", db_path.display()))?;
        conn.pragma_update(None, "journal_mode", "WAL")?;
        conn.pragma_update(None, "synchronous", "NORMAL")?;

        let index = Self {
            conn: Mutex::new(conn),
            sync_lock: Mutex::new(()),
        };
        index.init_schema()?;
        Ok(index)
    }

    fn init_schema(&self) -> Result<()> {
        let conn = self.conn.lock().expect("sqlite mutex poisoned");
        conn.execute_batch(
            "
            CREATE TABLE IF NOT EXISTS sessions (
                id TEXT PRIMARY KEY,
                source TEXT NOT NULL,
                native_id TEXT NOT NULL,
                title TEXT NOT NULL,
                preview TEXT NOT NULL,
                workspace_path TEXT,
                git_branch TEXT,
                models_json TEXT NOT NULL DEFAULT '[]',
                created_at INTEGER NOT NULL,
                updated_at INTEGER NOT NULL,
                message_count INTEGER NOT NULL DEFAULT 0,
                input_tokens INTEGER NOT NULL DEFAULT 0,
                output_tokens INTEGER NOT NULL DEFAULT 0,
                cache_read_tokens INTEGER NOT NULL DEFAULT 0,
                cache_write_tokens INTEGER NOT NULL DEFAULT 0,
                reasoning_tokens INTEGER NOT NULL DEFAULT 0,
                file_path TEXT NOT NULL UNIQUE,
                file_mtime INTEGER NOT NULL,
                file_size INTEGER NOT NULL,
                searchable_body TEXT NOT NULL DEFAULT ''
            );

            CREATE INDEX IF NOT EXISTS idx_sessions_updated ON sessions(updated_at DESC);
            CREATE INDEX IF NOT EXISTS idx_sessions_source ON sessions(source, updated_at DESC);
            CREATE INDEX IF NOT EXISTS idx_sessions_workspace ON sessions(workspace_path, updated_at DESC);

            CREATE TABLE IF NOT EXISTS turn_usages (
                session_id TEXT NOT NULL,
                turn_key TEXT NOT NULL,
                source TEXT NOT NULL,
                model TEXT NOT NULL,
                workspace_path TEXT,
                timestamp INTEGER NOT NULL,
                input_tokens INTEGER NOT NULL DEFAULT 0,
                output_tokens INTEGER NOT NULL DEFAULT 0,
                cache_read_tokens INTEGER NOT NULL DEFAULT 0,
                cache_write_tokens INTEGER NOT NULL DEFAULT 0,
                reasoning_tokens INTEGER NOT NULL DEFAULT 0,
                PRIMARY KEY (session_id, turn_key)
            );

            CREATE INDEX IF NOT EXISTS idx_turn_usages_ts ON turn_usages(timestamp DESC);

            CREATE TABLE IF NOT EXISTS session_pins (
                session_id TEXT PRIMARY KEY,
                pinned_at INTEGER NOT NULL
            );

            CREATE TABLE IF NOT EXISTS session_archives (
                session_id TEXT PRIMARY KEY,
                archived_at INTEGER NOT NULL
            );

            CREATE TABLE IF NOT EXISTS session_continuations (
                origin_session_id TEXT PRIMARY KEY,
                target_session_id TEXT NOT NULL UNIQUE,
                target_native_id TEXT NOT NULL,
                created_at INTEGER NOT NULL
            );

            CREATE TABLE IF NOT EXISTS session_continuation_targets (
                origin_session_id TEXT NOT NULL,
                target_session_id TEXT NOT NULL,
                target_native_id TEXT NOT NULL,
                created_at INTEGER NOT NULL,
                PRIMARY KEY (origin_session_id, target_session_id)
            );

            CREATE INDEX IF NOT EXISTS idx_cont_targets_target ON session_continuation_targets(target_session_id);

            CREATE VIRTUAL TABLE IF NOT EXISTS sessions_fts USING fts5(
                session_id UNINDEXED,
                title,
                workspace_path,
                body,
                tokenize = 'unicode61'
            );

            CREATE TABLE IF NOT EXISTS workflow_templates (
                id TEXT PRIMARY KEY,
                name TEXT NOT NULL,
                description TEXT NOT NULL,
                builtin INTEGER NOT NULL DEFAULT 0,
                stages_json TEXT NOT NULL,
                created_at INTEGER NOT NULL,
                updated_at INTEGER NOT NULL,
                allow_interactive_control INTEGER NOT NULL DEFAULT 1
            );

            CREATE TABLE IF NOT EXISTS workflow_runs (
                id TEXT PRIMARY KEY,
                template_id TEXT NOT NULL,
                template_name TEXT NOT NULL,
                workspace_path TEXT NOT NULL,
                goal TEXT NOT NULL,
                stages_json TEXT NOT NULL,
                status TEXT NOT NULL,
                current_stage_index INTEGER NOT NULL,
                pause_reason TEXT,
                pending_feedback TEXT,
                stage_sessions_json TEXT NOT NULL DEFAULT '{}',
                reject_loops_json TEXT NOT NULL DEFAULT '{}',
                reuse_same_cli_session INTEGER NOT NULL DEFAULT 1,
                cost_tier TEXT NOT NULL DEFAULT 'standard',
                max_budget_usd REAL,
                origin_workspace_path TEXT,
                worktree_path TEXT,
                worktree_branch TEXT,
                worktree_base_branch TEXT,
                worktree_cleaned INTEGER NOT NULL DEFAULT 0,
                base_commit_sha TEXT,
                error TEXT,
                created_at INTEGER NOT NULL,
                updated_at INTEGER NOT NULL,
                finished_at INTEGER,
                allow_interactive_control INTEGER NOT NULL DEFAULT 1
            );

            CREATE INDEX IF NOT EXISTS idx_workflow_runs_updated ON workflow_runs(updated_at DESC);

            CREATE TABLE IF NOT EXISTS workflow_stage_runs (
                id TEXT PRIMARY KEY,
                run_id TEXT NOT NULL,
                stage_id TEXT NOT NULL,
                stage_name TEXT NOT NULL,
                stage_index INTEGER NOT NULL,
                attempt INTEGER NOT NULL,
                kind TEXT NOT NULL,
                source TEXT,
                model TEXT,
                native_session_id TEXT,
                session_id TEXT,
                rendered_prompt TEXT NOT NULL,
                output_text TEXT NOT NULL DEFAULT '',
                command_exit_code INTEGER,
                status TEXT NOT NULL,
                verdict_json TEXT,
                human_note TEXT,
                error TEXT,
                started_at INTEGER NOT NULL,
                finished_at INTEGER
            );

            CREATE INDEX IF NOT EXISTS idx_workflow_stage_runs_run ON workflow_stage_runs(run_id, started_at ASC);
            CREATE INDEX IF NOT EXISTS idx_workflow_stage_runs_session ON workflow_stage_runs(session_id);

            CREATE TABLE IF NOT EXISTS workspace_aliases (
                alias_path TEXT PRIMARY KEY,
                canonical_path TEXT NOT NULL,
                run_id TEXT,
                created_at INTEGER NOT NULL
            );

            CREATE INDEX IF NOT EXISTS idx_workspace_aliases_canonical ON workspace_aliases(canonical_path);
            ",
        )?;

        // Idempotent column migrations for existing workflow_templates / workflow_runs tables
        let _ = conn.execute(
            "ALTER TABLE workflow_templates ADD COLUMN allow_interactive_control INTEGER NOT NULL DEFAULT 1",
            [],
        );
        let _ = conn.execute(
            "ALTER TABLE workflow_runs ADD COLUMN reuse_same_cli_session INTEGER NOT NULL DEFAULT 1",
            [],
        );
        let _ = conn.execute(
            "ALTER TABLE workflow_runs ADD COLUMN allow_interactive_control INTEGER NOT NULL DEFAULT 1",
            [],
        );
        let _ = conn.execute(
            "ALTER TABLE workflow_runs ADD COLUMN cost_tier TEXT NOT NULL DEFAULT 'standard'",
            [],
        );
        let _ = conn.execute(
            "ALTER TABLE workflow_runs ADD COLUMN max_budget_usd REAL",
            [],
        );
        let _ = conn.execute(
            "ALTER TABLE workflow_runs ADD COLUMN origin_workspace_path TEXT",
            [],
        );
        let _ = conn.execute(
            "ALTER TABLE workflow_runs ADD COLUMN worktree_path TEXT",
            [],
        );
        let _ = conn.execute(
            "ALTER TABLE workflow_runs ADD COLUMN worktree_branch TEXT",
            [],
        );
        let _ = conn.execute(
            "ALTER TABLE workflow_runs ADD COLUMN worktree_base_branch TEXT",
            [],
        );
        let _ = conn.execute(
            "ALTER TABLE workflow_runs ADD COLUMN worktree_cleaned INTEGER NOT NULL DEFAULT 0",
            [],
        );
        let _ = conn.execute(
            "ALTER TABLE workflow_runs ADD COLUMN base_commit_sha TEXT",
            [],
        );
        let _ = conn.execute(
            "ALTER TABLE session_continuations ADD COLUMN prefix_messages_json TEXT",
            [],
        );

        // Idempotently backfill workspace_aliases from historical worktree workflow runs
        let backfill_now = chrono::Utc::now().timestamp_millis();
        let _ = conn.execute(
            "INSERT OR IGNORE INTO workspace_aliases (alias_path, canonical_path, run_id, created_at)
             SELECT RTRIM(RTRIM(workspace_path, '/'), '\\'),
                    RTRIM(RTRIM(origin_workspace_path, '/'), '\\'),
                    id,
                    COALESCE(created_at, ?1)
             FROM workflow_runs
             WHERE origin_workspace_path IS NOT NULL
               AND origin_workspace_path != ''
               AND workspace_path IS NOT NULL
               AND workspace_path != ''
               AND RTRIM(RTRIM(workspace_path, '/'), '\\') != RTRIM(RTRIM(origin_workspace_path, '/'), '\\')",
            params![backfill_now],
        );
        let _ = conn.execute(
            "INSERT OR IGNORE INTO workspace_aliases (alias_path, canonical_path, run_id, created_at)
             SELECT RTRIM(RTRIM(worktree_path, '/'), '\\'),
                    RTRIM(RTRIM(origin_workspace_path, '/'), '\\'),
                    id,
                    COALESCE(created_at, ?1)
             FROM workflow_runs
             WHERE origin_workspace_path IS NOT NULL
               AND origin_workspace_path != ''
               AND worktree_path IS NOT NULL
               AND worktree_path != ''
               AND RTRIM(RTRIM(worktree_path, '/'), '\\') != RTRIM(RTRIM(origin_workspace_path, '/'), '\\')",
            params![backfill_now],
        );

        // Seed built-in workflow templates without overwriting user customizations,
        // and smoothly migrate legacy untouched timeout defaults (300s/600s without idle timeout).
        let builtin_list = session_hub_workflow::builtin_templates();
        for tpl in &builtin_list {
            let stages_json = serde_json::to_string(&tpl.stages)?;
            let _ = conn.execute(
                "INSERT OR IGNORE INTO workflow_templates (id, name, description, builtin, stages_json, created_at, updated_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
                params![
                    tpl.id,
                    tpl.name,
                    tpl.description,
                    if tpl.builtin { 1 } else { 0 },
                    stages_json,
                    tpl.created_at,
                    tpl.updated_at,
                ],
            );

            if let Ok(Some(existing_json)) = conn
                .query_row(
                    "SELECT stages_json FROM workflow_templates WHERE id = ?1 AND builtin = 1",
                    params![tpl.id],
                    |row| row.get::<_, String>(0),
                )
                .optional()
            {
                if let Ok(mut stored_stages) =
                    serde_json::from_str::<Vec<session_hub_workflow::WorkflowStage>>(&existing_json)
                {
                    let mut migrated = false;
                    for st in &mut stored_stages {
                        if st.kind == session_hub_workflow::StageKind::Agent
                            && st.idle_timeout_seconds.is_none()
                        {
                            st.idle_timeout_seconds = Some(300);
                            if st.timeout_seconds <= 600 {
                                let default_cap = tpl
                                    .stages
                                    .iter()
                                    .find(|b| b.id == st.id)
                                    .map(|b| b.timeout_seconds)
                                    .unwrap_or_else(|| {
                                        if matches!(
                                            st.execution_mode,
                                            session_hub_core::ExecutionMode::Auto
                                                | session_hub_core::ExecutionMode::AcceptEdits
                                        ) {
                                            1800
                                        } else {
                                            900
                                        }
                                    });
                                if default_cap > st.timeout_seconds {
                                    st.timeout_seconds = default_cap;
                                }
                            }
                            migrated = true;
                        }
                    }
                    if migrated {
                        if let Ok(updated_json) = serde_json::to_string(&stored_stages) {
                            let _ = conn.execute(
                                "UPDATE workflow_templates SET stages_json = ?2 WHERE id = ?1 AND builtin = 1",
                                params![tpl.id, updated_json],
                            );
                        }
                    }
                }
            }
        }

        // Recover any orphaned running workflows after an unexpected exit or restart
        let now_ms = chrono::Utc::now().timestamp_millis();
        let _ = conn.execute(
            "UPDATE workflow_runs
             SET status = 'waiting_human',
                 pause_reason = 'interrupted_by_restart',
                 updated_at = ?1
             WHERE status = 'running'",
            params![now_ms],
        );
        let _ = conn.execute(
            "UPDATE workflow_stage_runs
             SET status = 'cancelled',
                 error = COALESCE(error, '应用重启中断'),
                 finished_at = COALESCE(finished_at, ?1)
             WHERE status = 'running'",
            params![now_ms],
        );

        let schema_version: i64 = conn
            .query_row("PRAGMA user_version", [], |r| r.get(0))
            .unwrap_or(0);

        if schema_version < 1 {
            // One-time migration: if sessions already existed before turn_usages was added, force re-index once
            let has_sessions: i64 =
                conn.query_row("SELECT COUNT(*) FROM sessions WHERE (input_tokens + output_tokens + cache_read_tokens) > 0", [], |r| r.get(0))
                    .unwrap_or(0);
            let has_turns: i64 = conn
                .query_row("SELECT COUNT(*) FROM turn_usages", [], |r| r.get(0))
                .unwrap_or(0);
            if has_sessions > 0 && has_turns == 0 {
                let _ = conn.execute("UPDATE sessions SET file_mtime = 0", []);
            }

            // One-time cleanup: re-parse agy sessions whose cached title/preview still contains raw <USER_REQUEST> tags
            let _ = conn.execute(
                "UPDATE sessions SET file_mtime = 0 WHERE source = 'agy' AND (title LIKE '%<USER_REQUEST>%' OR preview LIKE '%<USER_REQUEST>%' OR searchable_body LIKE '%<USER_REQUEST>%')",
                [],
            );

            // One-time cleanup: re-parse Codex sessions whose cached title/preview/body captured injected AGENTS.md / <INSTRUCTIONS> blocks
            let _ = conn.execute(
                "UPDATE sessions SET file_mtime = 0 WHERE source = 'codex' AND (title LIKE '%AGENTS.md instructions%' OR preview LIKE '%AGENTS.md instructions%' OR searchable_body LIKE '%AGENTS.md instructions%' OR searchable_body LIKE '%<INSTRUCTIONS>%')",
                [],
            );

            // Backfill all active continuations into multi-hop continuation target history
            let _ = conn.execute(
                "INSERT OR IGNORE INTO session_continuation_targets (origin_session_id, target_session_id, target_native_id, created_at)
                 SELECT origin_session_id, target_session_id, target_native_id, created_at FROM session_continuations",
                [],
            );

            // One-time re-index for Codex rollouts whose file_path doesn't contain their stored native_id
            // (fixes forked rollouts previously mis-indexed under the parent's native_id)
            let _ = conn.execute(
                "UPDATE sessions SET file_mtime = 0 WHERE source = 'codex' AND instr(file_path, native_id) = 0",
                [],
            );

            let _ = conn.pragma_update(None, "user_version", 1);
        }

        Ok(())
    }

    /// Incrementally scan all adapters, skip unchanged files, upsert updated sessions + per-turn usages, and prune deleted files.
    pub fn sync_all(&self, adapters: &[Arc<dyn CliAdapter>]) -> Result<SyncReport> {
        self.sync_adapters_scoped(adapters, None)
    }

    /// Incrementally scan a single adapter, scoping stale-file pruning strictly to that source.
    pub fn sync_source(&self, adapter: &Arc<dyn CliAdapter>) -> Result<SyncReport> {
        self.sync_adapters_scoped(std::slice::from_ref(adapter), Some(adapter.source()))
    }

    fn sync_adapters_scoped(
        &self,
        adapters: &[Arc<dyn CliAdapter>],
        scoped_source: Option<CliSource>,
    ) -> Result<SyncReport> {
        let _sync_guard = self.sync_lock.lock().expect("sync mutex poisoned");
        let existing_stats: HashMap<String, (String, i64, u64)> = {
            let conn = self.conn.lock().expect("sqlite mutex poisoned");
            let mut map = HashMap::new();
            if let Some(src) = scoped_source {
                let mut stmt = conn.prepare(
                    "SELECT file_path, id, file_mtime, file_size FROM sessions WHERE source = ?1",
                )?;
                let rows = stmt.query_map(params![src.as_str()], |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, i64>(2)?,
                        r.get::<_, i64>(3)? as u64,
                    ))
                })?;
                for row in rows.flatten() {
                    map.insert(row.0, (row.1, row.2, row.3));
                }
            } else {
                let mut stmt =
                    conn.prepare("SELECT file_path, id, file_mtime, file_size FROM sessions")?;
                let rows = stmt.query_map([], |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, i64>(2)?,
                        r.get::<_, i64>(3)? as u64,
                    ))
                })?;
                for row in rows.flatten() {
                    map.insert(row.0, (row.1, row.2, row.3));
                }
            }
            map
        };

        let mut report = SyncReport {
            scanned_files: 0,
            indexed_sessions: 0,
            skipped_unchanged: 0,
            removed_sessions: 0,
            updated_session_ids: Vec::new(),
            errors: Vec::new(),
        };

        let mut discovered_paths: HashSet<String> = HashSet::new();
        let mut to_upsert = Vec::new();

        for adapter in adapters {
            let files = match adapter.discover_session_files() {
                Ok(f) => f,
                Err(e) => {
                    report
                        .errors
                        .push(format!("{}: discover failed: {e}", adapter.display_name()));
                    continue;
                }
            };

            let mut changed_paths: Vec<PathBuf> = Vec::new();
            for path in files {
                report.scanned_files += 1;
                let path_str = path.to_string_lossy().to_string();
                discovered_paths.insert(path_str.clone());

                let (mtime, size) = match file_stat(&path) {
                    Ok(stat) => stat,
                    Err(e) => {
                        report.errors.push(format!("{path_str}: stat failed: {e}"));
                        continue;
                    }
                };

                if let Some((_, old_mtime, old_size)) = existing_stats.get(&path_str) {
                    if *old_mtime == mtime && *old_size == size {
                        report.skipped_unchanged += 1;
                        continue;
                    }
                }

                changed_paths.push(path);
            }

            if !changed_paths.is_empty() {
                for (path, res) in adapter.parse_summaries_batch(&changed_paths) {
                    match res {
                        Ok(Some(parsed)) => to_upsert.push(parsed),
                        Ok(None) => {}
                        Err(e) => {
                            report
                                .errors
                                .push(format!("{}: parse failed: {e}", path.to_string_lossy()));
                        }
                    }
                }
            }
        }

        let mut conn = self.conn.lock().expect("sqlite mutex poisoned");
        let tx = conn.transaction()?;

        // Deduplicate parsed sessions by summary.id, keeping the fuller/newer file
        let mut deduped: HashMap<String, session_hub_core::ParsedSession> = HashMap::new();
        for parsed in to_upsert {
            let sid = parsed.summary.id.clone();
            if let Some(existing) = deduped.get(&sid) {
                let existing_key = (
                    existing.summary.message_count,
                    existing.summary.file_size,
                    existing.summary.updated_at,
                );
                let new_key = (
                    parsed.summary.message_count,
                    parsed.summary.file_size,
                    parsed.summary.updated_at,
                );
                if new_key > existing_key {
                    deduped.insert(sid, parsed);
                }
            } else {
                deduped.insert(sid, parsed);
            }
        }
        let existing_by_id: HashMap<String, (String, i64, u64)> = existing_stats
            .iter()
            .map(|(path, (id, mtime, size))| (id.clone(), (path.clone(), *mtime, *size)))
            .collect();
        let mut forked_links: Vec<(String, String, CliSource, String, i64)> = Vec::new();

        for parsed in deduped.into_values() {
            let s = &parsed.summary;
            if let Some((old_path, old_mtime, old_size)) = existing_by_id.get(&s.id) {
                if old_path != &s.file_path
                    && discovered_paths.contains(old_path)
                    && (*old_size, *old_mtime) > (s.file_size, s.file_mtime)
                {
                    continue;
                }
            }
            if let Some(ref parent_nid) = parsed.forked_from_id {
                if !parent_nid.is_empty() && parent_nid != &s.native_id {
                    forked_links.push((
                        s.id.clone(),
                        s.native_id.clone(),
                        s.source,
                        parent_nid.clone(),
                        s.updated_at,
                    ));
                }
            }
            let models_json = serde_json::to_string(&s.models).unwrap_or_else(|_| "[]".into());
            let body_bounded: String = parsed.searchable_text.chars().take(120_000).collect();

            tx.execute(
                "INSERT INTO sessions (
                    id, source, native_id, title, preview, workspace_path, git_branch,
                    models_json, created_at, updated_at, message_count,
                    input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, reasoning_tokens,
                    file_path, file_mtime, file_size, searchable_body
                ) VALUES (
                    ?1, ?2, ?3, ?4, ?5, ?6, ?7,
                    ?8, ?9, ?10, ?11,
                    ?12, ?13, ?14, ?15, ?16,
                    ?17, ?18, ?19, ?20
                )
                ON CONFLICT(id) DO UPDATE SET
                    title = excluded.title,
                    preview = excluded.preview,
                    workspace_path = excluded.workspace_path,
                    git_branch = excluded.git_branch,
                    models_json = excluded.models_json,
                    created_at = excluded.created_at,
                    updated_at = excluded.updated_at,
                    message_count = excluded.message_count,
                    input_tokens = excluded.input_tokens,
                    output_tokens = excluded.output_tokens,
                    cache_read_tokens = excluded.cache_read_tokens,
                    cache_write_tokens = excluded.cache_write_tokens,
                    reasoning_tokens = excluded.reasoning_tokens,
                    file_path = excluded.file_path,
                    file_mtime = excluded.file_mtime,
                    file_size = excluded.file_size,
                    searchable_body = excluded.searchable_body",
                params![
                    s.id,
                    s.source.as_str(),
                    s.native_id,
                    s.title,
                    s.preview,
                    s.workspace_path,
                    s.git_branch,
                    models_json,
                    s.created_at,
                    s.updated_at,
                    s.message_count as i64,
                    s.usage.input_tokens as i64,
                    s.usage.output_tokens as i64,
                    s.usage.cache_read_tokens as i64,
                    s.usage.cache_write_tokens as i64,
                    s.usage.reasoning_tokens as i64,
                    s.file_path,
                    s.file_mtime,
                    s.file_size as i64,
                    body_bounded,
                ],
            )?;

            tx.execute("DELETE FROM turn_usages WHERE session_id = ?1", [&s.id])?;
            for tu in &parsed.turn_usages {
                let model_name = tu
                    .model
                    .as_deref()
                    .filter(|m| !m.is_empty())
                    .or_else(|| s.models.first().map(|m| m.as_str()))
                    .unwrap_or("unknown");
                tx.execute(
                    "INSERT OR REPLACE INTO turn_usages (
                        session_id, turn_key, source, model, workspace_path, timestamp,
                        input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, reasoning_tokens
                    ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)",
                    params![
                        s.id,
                        tu.turn_key,
                        s.source.as_str(),
                        model_name,
                        s.workspace_path,
                        tu.timestamp,
                        tu.usage.input_tokens as i64,
                        tu.usage.output_tokens as i64,
                        tu.usage.cache_read_tokens as i64,
                        tu.usage.cache_write_tokens as i64,
                        tu.usage.reasoning_tokens as i64,
                    ],
                )?;
            }

            tx.execute("DELETE FROM sessions_fts WHERE session_id = ?1", [&s.id])?;
            tx.execute(
                "INSERT INTO sessions_fts (session_id, title, workspace_path, body) VALUES (?1, ?2, ?3, ?4)",
                params![
                    s.id,
                    s.title,
                    s.workspace_path.as_deref().unwrap_or(""),
                    body_bounded,
                ],
            )?;

            report.updated_session_ids.push(s.id.clone());
            report.indexed_sessions += 1;
        }

        // Remove stale entries whose backing files disappeared
        for (old_path, (old_id, _, _)) in &existing_stats {
            if !discovered_paths.contains(old_path) {
                // Before deleting an origin session (e.g. an archived Codex fork parent),
                // migrate pin/archive state to its surviving continuation target so user metadata is kept.
                let surviving_target: Option<String> = tx
                    .query_row(
                        "SELECT c.target_session_id
                         FROM session_continuations c
                         INNER JOIN sessions t ON t.id = c.target_session_id
                         WHERE c.origin_session_id = ?1
                         LIMIT 1",
                        [old_id],
                        |r| r.get(0),
                    )
                    .ok();
                if let Some(ref target_id) = surviving_target {
                    tx.execute(
                        "INSERT OR IGNORE INTO session_pins (session_id, pinned_at)
                         SELECT ?2, pinned_at FROM session_pins WHERE session_id = ?1",
                        params![old_id, target_id],
                    )?;
                    tx.execute(
                        "INSERT OR IGNORE INTO session_archives (session_id, archived_at)
                         SELECT ?2, archived_at FROM session_archives WHERE session_id = ?1",
                        params![old_id, target_id],
                    )?;
                    if !report.updated_session_ids.contains(target_id) {
                        report.updated_session_ids.push(target_id.clone());
                    }
                }
                let deleted = tx.execute(
                    "DELETE FROM sessions WHERE id = ?1 AND file_path = ?2",
                    params![old_id, old_path],
                )?;
                if deleted > 0 {
                    tx.execute("DELETE FROM turn_usages WHERE session_id = ?1", [old_id])?;
                    tx.execute("DELETE FROM sessions_fts WHERE session_id = ?1", [old_id])?;
                    tx.execute("DELETE FROM session_pins WHERE session_id = ?1", [old_id])?;
                    tx.execute("DELETE FROM session_archives WHERE session_id = ?1", [old_id])?;
                    tx.execute(
                        "DELETE FROM session_continuations WHERE origin_session_id = ?1 OR target_session_id = ?1",
                        [old_id],
                    )?;
                    tx.execute(
                        "DELETE FROM session_continuation_targets WHERE origin_session_id = ?1 OR target_session_id = ?1",
                        [old_id],
                    )?;
                    report.removed_sessions += 1;
                }
            }
        }

        // Auto-link forked sessions (e.g. Codex forked rollouts) to their root origin session.
        // Sort deterministically by timestamp and resolve multi-hop chains via an in-batch map
        // so `A -> B -> C` links `C` directly to root `A` regardless of HashMap iteration order.
        forked_links.sort_by(|a, b| a.4.cmp(&b.4).then_with(|| a.0.cmp(&b.0)));
        let batch_parent: HashMap<String, String> = forked_links
            .iter()
            .map(|(child_sid, _, source, parent_nid, _)| {
                (child_sid.clone(), format!("{}:{parent_nid}", source.as_str()))
            })
            .collect();

        for (child_sid, child_nid, source, parent_nid, child_updated_at) in forked_links {
            let mut root_origin = format!("{}:{parent_nid}", source.as_str());
            let mut visited: HashSet<String> = HashSet::new();
            visited.insert(child_sid.clone());
            while visited.insert(root_origin.clone()) {
                if let Some(next_parent) = batch_parent.get(&root_origin) {
                    root_origin = next_parent.clone();
                    continue;
                }
                let db_origin: Option<String> = tx
                    .query_row(
                        "SELECT origin_session_id FROM session_continuation_targets WHERE target_session_id = ?1 LIMIT 1",
                        [&root_origin],
                        |r| r.get(0),
                    )
                    .ok();
                if let Some(orig) = db_origin {
                    root_origin = orig;
                } else {
                    break;
                }
            }
            if root_origin == child_sid {
                continue;
            }
            let origin_exists: bool = tx
                .query_row(
                    "SELECT EXISTS(SELECT 1 FROM sessions WHERE id = ?1)",
                    [&root_origin],
                    |r| r.get::<_, i64>(0),
                )
                .unwrap_or(0)
                != 0;
            if !origin_exists {
                continue;
            }
            let now = chrono::Utc::now().timestamp_millis();
            tx.execute(
                "INSERT OR IGNORE INTO session_continuation_targets (
                    origin_session_id, target_session_id, target_native_id, created_at
                ) VALUES (?1, ?2, ?3, ?4)",
                params![&root_origin, &child_sid, &child_nid, now],
            )?;
            let current_target_updated: Option<i64> = tx
                .query_row(
                    "SELECT COALESCE(t.updated_at, 0)
                     FROM session_continuations c
                     LEFT JOIN sessions t ON t.id = c.target_session_id
                     WHERE c.origin_session_id = ?1 LIMIT 1",
                    [&root_origin],
                    |r| r.get(0),
                )
                .ok();
            if current_target_updated.is_none_or(|cur_u| child_updated_at >= cur_u) {
                tx.execute(
                    "INSERT INTO session_continuations (
                        origin_session_id, target_session_id, target_native_id, created_at
                    ) VALUES (?1, ?2, ?3, ?4)
                    ON CONFLICT(origin_session_id) DO UPDATE SET
                        target_session_id = excluded.target_session_id,
                        target_native_id = excluded.target_native_id,
                        created_at = excluded.created_at",
                    params![&root_origin, &child_sid, &child_nid, now],
                )?;
            }
            if !report.updated_session_ids.contains(&root_origin) {
                report.updated_session_ids.push(root_origin);
            }
        }

        // Propagate continuation target updates to their unified origin session IDs
        let mut extra_origins: Vec<String> = Vec::new();
        for sid in &report.updated_session_ids {
            let origin_opt: Option<String> = tx
                .query_row(
                    "SELECT origin_session_id FROM session_continuations WHERE target_session_id = ?1 LIMIT 1",
                    [sid],
                    |r| r.get::<_, String>(0),
                )
                .ok()
                .or_else(|| {
                    tx.query_row(
                        "SELECT origin_session_id FROM session_continuation_targets WHERE target_session_id = ?1 LIMIT 1",
                        [sid],
                        |r| r.get::<_, String>(0),
                    )
                    .ok()
                });
            if let Some(origin) = origin_opt {
                if !report.updated_session_ids.contains(&origin)
                    && !extra_origins.contains(&origin)
                {
                    extra_origins.push(origin);
                }
            }
        }
        report.updated_session_ids.extend(extra_origins);

        tx.commit()?;
        Ok(report)
    }

    pub fn set_continuation(
        &self,
        origin_session_id: &str,
        target_session_id: &str,
        target_native_id: &str,
    ) -> Result<()> {
        if origin_session_id == target_session_id {
            return Ok(());
        }
        let conn = self.conn.lock().expect("sqlite mutex poisoned");
        let root_origin: String = conn
            .query_row(
                "SELECT origin_session_id FROM session_continuation_targets WHERE target_session_id = ?1 LIMIT 1",
                [origin_session_id],
                |r| r.get(0),
            )
            .ok()
            .or_else(|| {
                conn.query_row(
                    "SELECT origin_session_id FROM session_continuations WHERE target_session_id = ?1 LIMIT 1",
                    [origin_session_id],
                    |r| r.get(0),
                )
                .ok()
            })
            .unwrap_or_else(|| origin_session_id.to_string());
        if root_origin == target_session_id {
            return Ok(());
        }
        let now = chrono::Utc::now().timestamp_millis();
        conn.execute(
            "INSERT OR IGNORE INTO session_continuation_targets (
                origin_session_id, target_session_id, target_native_id, created_at
            ) VALUES (?1, ?2, ?3, ?4)",
            params![&root_origin, target_session_id, target_native_id, now],
        )?;
        conn.execute(
            "INSERT INTO session_continuations (
                origin_session_id, target_session_id, target_native_id, created_at
            ) VALUES (?1, ?2, ?3, ?4)
            ON CONFLICT(origin_session_id) DO UPDATE SET
                target_session_id = excluded.target_session_id,
                target_native_id = excluded.target_native_id,
                created_at = excluded.created_at",
            params![&root_origin, target_session_id, target_native_id, now],
        )?;
        Ok(())
    }

    pub fn set_rewrite_continuation(
        &self,
        origin_session_id: &str,
        target_session_id: &str,
        target_native_id: &str,
        prefix_messages_json: &str,
    ) -> Result<()> {
        if origin_session_id == target_session_id {
            return Ok(());
        }
        let conn = self.conn.lock().expect("sqlite mutex poisoned");
        let root_origin: String = conn
            .query_row(
                "SELECT origin_session_id FROM session_continuation_targets WHERE target_session_id = ?1 LIMIT 1",
                [origin_session_id],
                |r| r.get(0),
            )
            .ok()
            .or_else(|| {
                conn.query_row(
                    "SELECT origin_session_id FROM session_continuations WHERE target_session_id = ?1 LIMIT 1",
                    [origin_session_id],
                    |r| r.get(0),
                )
                .ok()
            })
            .unwrap_or_else(|| origin_session_id.to_string());
        if root_origin == target_session_id {
            return Ok(());
        }
        let now = chrono::Utc::now().timestamp_millis();
        conn.execute(
            "INSERT OR IGNORE INTO session_continuation_targets (
                origin_session_id, target_session_id, target_native_id, created_at
            ) VALUES (?1, ?2, ?3, ?4)",
            params![&root_origin, target_session_id, target_native_id, now],
        )?;
        conn.execute(
            "INSERT INTO session_continuations (
                origin_session_id, target_session_id, target_native_id, created_at, prefix_messages_json
            ) VALUES (?1, ?2, ?3, ?4, ?5)
            ON CONFLICT(origin_session_id) DO UPDATE SET
                target_session_id = excluded.target_session_id,
                target_native_id = excluded.target_native_id,
                created_at = excluded.created_at,
                prefix_messages_json = excluded.prefix_messages_json",
            params![
                &root_origin,
                target_session_id,
                target_native_id,
                now,
                prefix_messages_json
            ],
        )?;
        Ok(())
    }

    /// Returns `(target_session_id, target_native_id, target_file_path_if_indexed)` for a linked continuation.
    pub fn get_continuation(
        &self,
        origin_session_id: &str,
    ) -> Result<Option<(String, String, Option<String>)>> {
        let conn = self.conn.lock().expect("sqlite mutex poisoned");
        let mut stmt = conn.prepare(
            "SELECT c.target_session_id, c.target_native_id, t.file_path
             FROM session_continuations c
             LEFT JOIN sessions t ON t.id = c.target_session_id
             WHERE c.origin_session_id = ?1
             LIMIT 1",
        )?;
        let mut rows = stmt.query_map([origin_session_id], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, Option<String>>(2)?,
            ))
        })?;
        match rows.next() {
            Some(row) => Ok(Some(row?)),
            None => Ok(None),
        }
    }

    /// Returns the stored JSON snapshot of prefix messages for a rewritten continuation, if any.
    pub fn get_continuation_prefix(&self, origin_session_id: &str) -> Result<Option<String>> {
        let conn = self.conn.lock().expect("sqlite mutex poisoned");
        let mut stmt = conn.prepare(
            "SELECT prefix_messages_json
             FROM session_continuations
             WHERE origin_session_id = ?1
             LIMIT 1",
        )?;
        let mut rows = stmt.query_map([origin_session_id], |r| r.get::<_, Option<String>>(0))?;
        match rows.next() {
            Some(row) => Ok(row?),
            None => Ok(None),
        }
    }

    pub fn toggle_pin(&self, session_id: &str) -> Result<bool> {
        let conn = self.conn.lock().expect("sqlite mutex poisoned");
        let exists: i64 = conn.query_row(
            "SELECT COUNT(*) FROM session_pins WHERE session_id = ?1",
            [session_id],
            |r| r.get(0),
        )?;
        if exists > 0 {
            conn.execute("DELETE FROM session_pins WHERE session_id = ?1", [session_id])?;
            Ok(false)
        } else {
            let now = chrono::Utc::now().timestamp_millis();
            conn.execute(
                "INSERT OR REPLACE INTO session_pins (session_id, pinned_at) VALUES (?1, ?2)",
                params![session_id, now],
            )?;
            Ok(true)
        }
    }

    pub fn toggle_archive(&self, session_id: &str) -> Result<bool> {
        let conn = self.conn.lock().expect("sqlite mutex poisoned");
        let exists: i64 = conn.query_row(
            "SELECT COUNT(*) FROM session_archives WHERE session_id = ?1",
            [session_id],
            |r| r.get(0),
        )?;
        if exists > 0 {
            conn.execute(
                "DELETE FROM session_archives WHERE session_id = ?1",
                [session_id],
            )?;
            Ok(false)
        } else {
            let now = chrono::Utc::now().timestamp_millis();
            conn.execute(
                "INSERT OR REPLACE INTO session_archives (session_id, archived_at) VALUES (?1, ?2)",
                params![session_id, now],
            )?;
            Ok(true)
        }
    }

    pub fn archived_count(&self) -> Result<usize> {
        let conn = self.conn.lock().expect("sqlite mutex poisoned");
        let count: i64 = conn.query_row(
            "SELECT COUNT(*)
             FROM sessions s
             INNER JOIN session_archives a ON a.session_id = s.id
             WHERE NOT EXISTS (
                 SELECT 1 FROM session_continuation_targets sc
                 INNER JOIN sessions orig ON orig.id = sc.origin_session_id
                 WHERE sc.target_session_id = s.id
             )",
            [],
            |r| r.get(0),
        )?;
        Ok(count as usize)
    }

    /// Permanently delete an archived session's local files (and any linked continuation files)
    /// and remove all of its indexed records from SQLite.
    /// Refuses to delete sessions that are not currently archived.
    pub fn delete_archived_session(
        &self,
        session_id: &str,
        adapters: &[Arc<dyn CliAdapter>],
    ) -> Result<()> {
        let _sync_guard = self.sync_lock.lock().expect("sync mutex poisoned");

        let (source, native_id, file_path, is_archived, continuations) = {
            let conn = self.conn.lock().expect("sqlite mutex poisoned");
            let row = conn.query_row(
                "SELECT s.source, s.native_id, s.file_path,
                        CASE WHEN a.session_id IS NOT NULL THEN 1 ELSE 0 END AS is_archived
                 FROM sessions s
                 LEFT JOIN session_archives a ON a.session_id = s.id
                 WHERE s.id = ?1
                 LIMIT 1",
                [session_id],
                |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, String>(2)?,
                        r.get::<_, i64>(3)? != 0,
                    ))
                },
            );
            let (source_str, native_id, file_path, is_archived) = match row {
                Ok(v) => v,
                Err(rusqlite::Error::QueryReturnedNoRows) => {
                    anyhow::bail!("Session not found: {session_id}");
                }
                Err(e) => return Err(e.into()),
            };
            let source = CliSource::from_str(&source_str)
                .ok_or_else(|| anyhow::anyhow!("Unknown CLI source: {source_str}"))?;

            let mut cont_list: Vec<(String, String, Option<String>)> = Vec::new();
            let mut seen_targets: HashSet<String> = HashSet::new();
            for sql in [
                "SELECT c.target_session_id, c.target_native_id, t.file_path
                 FROM session_continuation_targets c
                 LEFT JOIN sessions t ON t.id = c.target_session_id
                 WHERE c.origin_session_id = ?1",
                "SELECT c.target_session_id, c.target_native_id, t.file_path
                 FROM session_continuations c
                 LEFT JOIN sessions t ON t.id = c.target_session_id
                 WHERE c.origin_session_id = ?1",
            ] {
                if let Ok(mut stmt) = conn.prepare(sql) {
                    if let Ok(rows) = stmt.query_map([session_id], |r| {
                        Ok((
                            r.get::<_, String>(0)?,
                            r.get::<_, String>(1)?,
                            r.get::<_, Option<String>>(2)?,
                        ))
                    }) {
                        for item in rows.flatten() {
                            if seen_targets.insert(item.0.clone()) {
                                cont_list.push(item);
                            }
                        }
                    }
                }
            }

            (source, native_id, file_path, is_archived, cont_list)
        };

        if !is_archived {
            anyhow::bail!("Only archived sessions can be deleted");
        }

        let adapter = adapters
            .iter()
            .find(|a| a.source() == source)
            .ok_or_else(|| anyhow::anyhow!("No adapter configured for source {}", source.as_str()))?;

        adapter.delete_session_files(Path::new(&file_path), &native_id)?;

        // Also clean up all linked continuation files (including multi-hop targets)
        let mut ids_to_remove = vec![session_id.to_string()];
        for (target_sid, target_native_id, target_file_opt) in continuations {
            let target_path = target_file_opt.or_else(|| {
                if source == CliSource::Agy {
                    adapter
                        .extra_data_dirs()
                        .into_iter()
                        .map(|root| {
                            root.join("brain")
                                .join(&target_native_id)
                                .join(".system_generated/logs/transcript.jsonl")
                        })
                        .find(|p| p.exists())
                        .map(|p| p.to_string_lossy().to_string())
                } else {
                    None
                }
            });
            if let Some(tp) = target_path {
                let _ = adapter.delete_session_files(Path::new(&tp), &target_native_id);
            }
            ids_to_remove.push(target_sid);
        }

        let mut conn = self.conn.lock().expect("sqlite mutex poisoned");
        let tx = conn.transaction()?;
        for id in &ids_to_remove {
            tx.execute("DELETE FROM sessions WHERE id = ?1", [id])?;
            tx.execute("DELETE FROM turn_usages WHERE session_id = ?1", [id])?;
            tx.execute("DELETE FROM sessions_fts WHERE session_id = ?1", [id])?;
            tx.execute("DELETE FROM session_pins WHERE session_id = ?1", [id])?;
            tx.execute("DELETE FROM session_archives WHERE session_id = ?1", [id])?;
            tx.execute(
                "DELETE FROM session_continuations WHERE origin_session_id = ?1 OR target_session_id = ?1",
                [id],
            )?;
            tx.execute(
                "DELETE FROM session_continuation_targets WHERE origin_session_id = ?1 OR target_session_id = ?1",
                [id],
            )?;
        }
        tx.commit()?;

        Ok(())
    }

    pub fn query_sessions(&self, query: &SessionQuery) -> Result<Vec<SessionSummary>> {
        let conn = self.conn.lock().expect("sqlite mutex poisoned");
        let limit = query.limit.unwrap_or(200) as i64;
        let offset = query.offset.unwrap_or(0) as i64;

        let search_trimmed = query
            .search
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty());

        let mut conditions: Vec<String> = vec![
            // Hide linked continuation targets (including multi-hop targets) when their origin session is present
            "NOT EXISTS (
                SELECT 1 FROM session_continuation_targets sc
                INNER JOIN sessions orig ON orig.id = sc.origin_session_id
                WHERE sc.target_session_id = s.id
            )"
            .to_string(),
        ];
        let mut bind_values: Vec<rusqlite::types::Value> = Vec::new();

        if let Some(source) = query.source {
            bind_values.push(rusqlite::types::Value::Text(source.as_str().to_string()));
            conditions.push(format!("s.source = ?{}", bind_values.len()));
        }

        if let Some(ref ws) = query.workspace_path {
            if !ws.is_empty() {
                bind_values.push(rusqlite::types::Value::Text(normalize_alias_path(ws)));
                conditions.push(format!(
                    "RTRIM(RTRIM(COALESCE(wa.canonical_path, s.workspace_path), '/'), '\\') = ?{}",
                    bind_values.len()
                ));
            }
        }

        if query.hide_workflow_sessions == Some(true) {
            conditions.push(
                "NOT EXISTS (SELECT 1 FROM workflow_stage_runs wsr WHERE wsr.session_id = s.id)"
                    .to_string(),
            );
        }

        if query.pinned_only == Some(true) {
            conditions.push("p.session_id IS NOT NULL".to_string());
        }

        if query.archived_only == Some(true) {
            conditions.push("a.session_id IS NOT NULL".to_string());
        } else {
            conditions.push("a.session_id IS NULL".to_string());
        }

        if let Some(term) = search_trimmed {
            let fts_query = build_fts_query(term);
            let needs_body_like = term
                .chars()
                .any(|c| !c.is_ascii_alphanumeric() && !c.is_ascii_whitespace() && c != '_' && c != '-');

            if let Some(fts) = fts_query {
                bind_values.push(rusqlite::types::Value::Text(fts));
                let fts_idx = bind_values.len();
                if needs_body_like {
                    let like_pattern =
                        format!("%{}%", term.replace('%', "\\%").replace('_', "\\_"));
                    bind_values.push(rusqlite::types::Value::Text(like_pattern));
                    let like_idx = bind_values.len();
                    conditions.push(format!(
                        "(s.id IN (SELECT session_id FROM sessions_fts WHERE sessions_fts MATCH ?{fts_idx}) \
                         OR t.id IN (SELECT session_id FROM sessions_fts WHERE sessions_fts MATCH ?{fts_idx}) \
                         OR s.title LIKE ?{like_idx} ESCAPE '\\' \
                         OR s.searchable_body LIKE ?{like_idx} ESCAPE '\\' \
                         OR COALESCE(t.searchable_body, '') LIKE ?{like_idx} ESCAPE '\\' \
                         OR COALESCE(s.workspace_path, '') LIKE ?{like_idx} ESCAPE '\\' \
                         OR COALESCE(wa.canonical_path, '') LIKE ?{like_idx} ESCAPE '\\')"
                    ));
                } else {
                    conditions.push(format!(
                        "(s.id IN (SELECT session_id FROM sessions_fts WHERE sessions_fts MATCH ?{fts_idx}) \
                         OR t.id IN (SELECT session_id FROM sessions_fts WHERE sessions_fts MATCH ?{fts_idx}))"
                    ));
                }
            } else {
                let like_pattern = format!("%{}%", term.replace('%', "\\%").replace('_', "\\_"));
                bind_values.push(rusqlite::types::Value::Text(like_pattern));
                let like_idx = bind_values.len();
                conditions.push(format!(
                    "(s.title LIKE ?{like_idx} ESCAPE '\\' \
                     OR s.searchable_body LIKE ?{like_idx} ESCAPE '\\' \
                     OR COALESCE(t.searchable_body, '') LIKE ?{like_idx} ESCAPE '\\' \
                     OR COALESCE(s.workspace_path, '') LIKE ?{like_idx} ESCAPE '\\' \
                     OR COALESCE(wa.canonical_path, '') LIKE ?{like_idx} ESCAPE '\\')"
                ));
            }
        }

        let where_clause = if conditions.is_empty() {
            String::new()
        } else {
            format!("WHERE {}", conditions.join(" AND "))
        };

        bind_values.push(rusqlite::types::Value::Integer(limit));
        let limit_idx = bind_values.len();
        bind_values.push(rusqlite::types::Value::Integer(offset));
        let offset_idx = bind_values.len();

        let order_clause = if query.archived_only == Some(true) {
            "ORDER BY COALESCE(a.archived_at, 0) DESC, eff_updated_at DESC"
        } else {
            "ORDER BY is_pinned DESC, COALESCE(p.pinned_at, 0) DESC, eff_updated_at DESC"
        };

        let sql = format!(
            "SELECT
                s.id, s.source, s.native_id,
                CASE WHEN c.prefix_messages_json = '[]' AND t.id IS NOT NULL THEN t.title ELSE s.title END,
                CASE WHEN c.prefix_messages_json = '[]' AND t.id IS NOT NULL THEN t.preview ELSE s.preview END,
                s.workspace_path, s.git_branch,
                s.models_json, s.created_at,
                MAX(s.updated_at, COALESCE(t.updated_at, 0)) AS eff_updated_at,
                CASE
                    WHEN s.source != 'agy' AND t.id IS NOT NULL THEN MAX(s.message_count, t.message_count)
                    ELSE s.message_count + COALESCE(t.message_count, 0)
                END AS eff_message_count,
                CASE
                    WHEN s.source != 'agy' AND t.id IS NOT NULL THEN MAX(s.input_tokens, t.input_tokens)
                    ELSE s.input_tokens + COALESCE(t.input_tokens, 0)
                END,
                CASE
                    WHEN s.source != 'agy' AND t.id IS NOT NULL THEN MAX(s.output_tokens, t.output_tokens)
                    ELSE s.output_tokens + COALESCE(t.output_tokens, 0)
                END,
                CASE
                    WHEN s.source != 'agy' AND t.id IS NOT NULL THEN MAX(s.cache_read_tokens, t.cache_read_tokens)
                    ELSE s.cache_read_tokens + COALESCE(t.cache_read_tokens, 0)
                END,
                CASE
                    WHEN s.source != 'agy' AND t.id IS NOT NULL THEN MAX(s.cache_write_tokens, t.cache_write_tokens)
                    ELSE s.cache_write_tokens + COALESCE(t.cache_write_tokens, 0)
                END,
                CASE
                    WHEN s.source != 'agy' AND t.id IS NOT NULL THEN MAX(s.reasoning_tokens, t.reasoning_tokens)
                    ELSE s.reasoning_tokens + COALESCE(t.reasoning_tokens, 0)
                END,
                s.file_path, s.file_mtime, s.file_size,
                CASE WHEN p.session_id IS NOT NULL THEN 1 ELSE 0 END AS is_pinned,
                CASE WHEN a.session_id IS NOT NULL THEN 1 ELSE 0 END AS is_archived,
                wa.canonical_path,
                COALESCE((SELECT wsr.run_id FROM workflow_stage_runs wsr WHERE wsr.session_id = s.id LIMIT 1), wa.run_id)
            FROM sessions s
            LEFT JOIN session_pins p ON p.session_id = s.id
            LEFT JOIN session_archives a ON a.session_id = s.id
            LEFT JOIN session_continuations c ON c.origin_session_id = s.id
            LEFT JOIN sessions t ON t.id = c.target_session_id
            LEFT JOIN workspace_aliases wa ON wa.alias_path = RTRIM(RTRIM(s.workspace_path, '/'), '\\')
            {where_clause}
            {order_clause}
            LIMIT ?{limit_idx} OFFSET ?{offset_idx}"
        );

        let mut stmt = conn.prepare(&sql)?;
        let rows = stmt.query_map(rusqlite::params_from_iter(bind_values.iter()), row_to_summary)?;
        let mut results = Vec::new();
        for row in rows {
            results.push(row?);
        }
        Ok(results)
    }

    pub fn get_session(&self, id: &str) -> Result<Option<SessionSummary>> {
        let conn = self.conn.lock().expect("sqlite mutex poisoned");
        let mut stmt = conn.prepare(
            "SELECT
                s.id, s.source, s.native_id,
                CASE WHEN c.prefix_messages_json = '[]' AND t.id IS NOT NULL THEN t.title ELSE s.title END,
                CASE WHEN c.prefix_messages_json = '[]' AND t.id IS NOT NULL THEN t.preview ELSE s.preview END,
                s.workspace_path, s.git_branch,
                s.models_json, s.created_at,
                MAX(s.updated_at, COALESCE(t.updated_at, 0)),
                CASE
                    WHEN s.source != 'agy' AND t.id IS NOT NULL THEN MAX(s.message_count, t.message_count)
                    ELSE s.message_count + COALESCE(t.message_count, 0)
                END,
                CASE
                    WHEN s.source != 'agy' AND t.id IS NOT NULL THEN MAX(s.input_tokens, t.input_tokens)
                    ELSE s.input_tokens + COALESCE(t.input_tokens, 0)
                END,
                CASE
                    WHEN s.source != 'agy' AND t.id IS NOT NULL THEN MAX(s.output_tokens, t.output_tokens)
                    ELSE s.output_tokens + COALESCE(t.output_tokens, 0)
                END,
                CASE
                    WHEN s.source != 'agy' AND t.id IS NOT NULL THEN MAX(s.cache_read_tokens, t.cache_read_tokens)
                    ELSE s.cache_read_tokens + COALESCE(t.cache_read_tokens, 0)
                END,
                CASE
                    WHEN s.source != 'agy' AND t.id IS NOT NULL THEN MAX(s.cache_write_tokens, t.cache_write_tokens)
                    ELSE s.cache_write_tokens + COALESCE(t.cache_write_tokens, 0)
                END,
                CASE
                    WHEN s.source != 'agy' AND t.id IS NOT NULL THEN MAX(s.reasoning_tokens, t.reasoning_tokens)
                    ELSE s.reasoning_tokens + COALESCE(t.reasoning_tokens, 0)
                END,
                s.file_path, s.file_mtime, s.file_size,
                CASE WHEN p.session_id IS NOT NULL THEN 1 ELSE 0 END AS is_pinned,
                CASE WHEN a.session_id IS NOT NULL THEN 1 ELSE 0 END AS is_archived,
                wa.canonical_path,
                COALESCE((SELECT wsr.run_id FROM workflow_stage_runs wsr WHERE wsr.session_id = s.id LIMIT 1), wa.run_id)
            FROM sessions s
            LEFT JOIN session_pins p ON p.session_id = s.id
            LEFT JOIN session_archives a ON a.session_id = s.id
            LEFT JOIN session_continuations c ON c.origin_session_id = s.id
            LEFT JOIN sessions t ON t.id = c.target_session_id
            LEFT JOIN workspace_aliases wa ON wa.alias_path = RTRIM(RTRIM(s.workspace_path, '/'), '\\')
            WHERE s.id = ?1 LIMIT 1",
        )?;
        let mut rows = stmt.query_map([id], row_to_summary)?;
        match rows.next() {
            Some(row) => Ok(Some(row?)),
            None => Ok(None),
        }
    }

    pub fn upsert_workspace_alias(
        &self,
        alias_path: &str,
        canonical_path: &str,
        run_id: Option<&str>,
    ) -> Result<()> {
        let alias = normalize_alias_path(alias_path);
        let canonical = normalize_alias_path(canonical_path);
        if alias.is_empty() || canonical.is_empty() || alias == canonical {
            return Ok(());
        }
        let now = chrono::Utc::now().timestamp_millis();
        let conn = self.conn.lock().expect("sqlite mutex poisoned");
        conn.execute(
            "INSERT INTO workspace_aliases (alias_path, canonical_path, run_id, created_at)
             VALUES (?1, ?2, ?3, ?4)
             ON CONFLICT(alias_path) DO UPDATE SET
                 canonical_path = excluded.canonical_path,
                 run_id = COALESCE(excluded.run_id, workspace_aliases.run_id)",
            params![alias, canonical, run_id, now],
        )?;
        // Also store forward-slash variant on Windows-style paths so git/CLI logs match consistently
        let slash_alias = alias.replace('\\', "/");
        if slash_alias != alias {
            conn.execute(
                "INSERT INTO workspace_aliases (alias_path, canonical_path, run_id, created_at)
                 VALUES (?1, ?2, ?3, ?4)
                 ON CONFLICT(alias_path) DO UPDATE SET
                     canonical_path = excluded.canonical_path,
                     run_id = COALESCE(excluded.run_id, workspace_aliases.run_id)",
                params![slash_alias, canonical, run_id, now],
            )?;
        }
        Ok(())
    }

    pub fn list_workspaces(
        &self,
        source: Option<CliSource>,
        archived_only: bool,
    ) -> Result<Vec<WorkspaceStat>> {
        let conn = self.conn.lock().expect("sqlite mutex poisoned");
        let mut results = Vec::new();
        let hide_linked = "AND NOT EXISTS (
            SELECT 1 FROM session_continuation_targets sc
            INNER JOIN sessions orig ON orig.id = sc.origin_session_id
            WHERE sc.target_session_id = sessions.id
        )";
        let archive_filter = if archived_only {
            "AND EXISTS (
                SELECT 1 FROM session_archives sa
                WHERE sa.session_id = sessions.id
            )"
        } else {
            "AND NOT EXISTS (
                SELECT 1 FROM session_archives sa
                WHERE sa.session_id = sessions.id
            )"
        };

        if let Some(src) = source {
            let sql = format!(
                "SELECT COALESCE(wa.canonical_path, sessions.workspace_path) AS eff_ws, COUNT(*) as cnt
                 FROM sessions
                 LEFT JOIN workspace_aliases wa ON wa.alias_path = RTRIM(RTRIM(sessions.workspace_path, '/'), '\\')
                 WHERE sessions.workspace_path IS NOT NULL AND sessions.workspace_path != '' AND sessions.source = ?1
                 {hide_linked}
                 {archive_filter}
                 GROUP BY eff_ws
                 HAVING eff_ws IS NOT NULL AND eff_ws != ''
                 ORDER BY cnt DESC, eff_ws ASC"
            );
            let mut stmt = conn.prepare(&sql)?;
            let rows = stmt.query_map([src.as_str()], |row| {
                let ws: String = row.get(0)?;
                let cnt: i64 = row.get(1)?;
                Ok(build_workspace_stat(ws, cnt as usize))
            })?;
            for r in rows {
                results.push(r?);
            }
        } else {
            let sql = format!(
                "SELECT COALESCE(wa.canonical_path, sessions.workspace_path) AS eff_ws, COUNT(*) as cnt
                 FROM sessions
                 LEFT JOIN workspace_aliases wa ON wa.alias_path = RTRIM(RTRIM(sessions.workspace_path, '/'), '\\')
                 WHERE sessions.workspace_path IS NOT NULL AND sessions.workspace_path != ''
                 {hide_linked}
                 {archive_filter}
                 GROUP BY eff_ws
                 HAVING eff_ws IS NOT NULL AND eff_ws != ''
                 ORDER BY cnt DESC, eff_ws ASC"
            );
            let mut stmt = conn.prepare(&sql)?;
            let rows = stmt.query_map([], |row| {
                let ws: String = row.get(0)?;
                let cnt: i64 = row.get(1)?;
                Ok(build_workspace_stat(ws, cnt as usize))
            })?;
            for r in rows {
                results.push(r?);
            }
        }
        Ok(results)
    }

    pub fn counts_by_source(&self) -> Result<HashMap<CliSource, usize>> {
        let conn = self.conn.lock().expect("sqlite mutex poisoned");
        let mut stmt = conn.prepare(
            "SELECT source, COUNT(*) FROM sessions
             WHERE NOT EXISTS (
                 SELECT 1 FROM session_continuation_targets sc
                 INNER JOIN sessions orig ON orig.id = sc.origin_session_id
                 WHERE sc.target_session_id = sessions.id
             )
             AND NOT EXISTS (
                 SELECT 1 FROM session_archives sa
                 WHERE sa.session_id = sessions.id
             )
             GROUP BY source",
        )?;
        let rows = stmt.query_map([], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)? as usize))
        })?;
        let mut map = HashMap::new();
        for row in rows.flatten() {
            if let Some(src) = CliSource::from_str(&row.0) {
                map.insert(src, row.1);
            }
        }
        Ok(map)
    }

    pub fn distinct_models_for_source(&self, source: CliSource) -> Result<Vec<String>> {
        let conn = self.conn.lock().expect("sqlite mutex poisoned");
        let mut stmt = conn.prepare(
            "SELECT DISTINCT model FROM turn_usages
             WHERE source = ?1 AND model != '' AND model != 'unknown'
             ORDER BY model ASC",
        )?;
        let rows = stmt.query_map([source.as_str()], |r| r.get::<_, String>(0))?;
        let mut out = Vec::new();
        for row in rows.flatten() {
            out.push(row);
        }
        Ok(out)
    }

    /// Aggregate exact per-turn Token usage and estimated API-equivalent cost.
    /// `days == Some(1)` represents "Today" starting from local midnight (00:00:00).
    pub fn compute_token_stats(&self, days: Option<u32>) -> Result<TokenStatsReport> {
        let today_naive = Local::now().date_naive();
        let is_today = days == Some(1);
        let cutoff_ms: i64 = match days {
            Some(d) => {
                let today_midnight_ms = today_naive
                    .and_hms_opt(0, 0, 0)
                    .and_then(|naive| Local.from_local_datetime(&naive).earliest())
                    .map(|dt| dt.timestamp_millis())
                    .unwrap_or_else(|| chrono::Utc::now().timestamp_millis() - 86_400_000);
                let extra_days = d.saturating_sub(1) as i64;
                today_midnight_ms - extra_days * 86_400_000
            }
            None => 0,
        };

        struct TurnRow {
            session_id: String,
            source: CliSource,
            model: String,
            workspace_path: Option<String>,
            timestamp: i64,
            usage: TokenUsage,
        }

        let (turn_rows, active_msg_count) = {
            let conn = self.conn.lock().expect("sqlite mutex poisoned");
            let mut stmt = conn.prepare(
                "SELECT
                    session_id, source, model, workspace_path, timestamp,
                    input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, reasoning_tokens
                FROM turn_usages
                WHERE timestamp >= ?1
                  AND NOT (
                    source != 'agy' AND (
                      EXISTS (
                        SELECT 1 FROM session_continuations c
                        INNER JOIN sessions tgt ON tgt.id = c.target_session_id
                        WHERE c.origin_session_id = turn_usages.session_id
                      )
                      OR (
                        EXISTS (
                          SELECT 1 FROM session_continuation_targets ct
                          INNER JOIN sessions orig ON orig.id = ct.origin_session_id
                          WHERE ct.target_session_id = turn_usages.session_id
                        )
                        AND NOT EXISTS (
                          SELECT 1 FROM session_continuations c
                          WHERE c.target_session_id = turn_usages.session_id
                        )
                      )
                    )
                  )
                ORDER BY timestamp ASC",
            )?;
            let rows = stmt.query_map([cutoff_ms], |r| {
                let src_str: String = r.get(1)?;
                Ok(TurnRow {
                    session_id: r.get(0)?,
                    source: CliSource::from_str(&src_str).unwrap_or(CliSource::Claude),
                    model: r.get(2)?,
                    workspace_path: r.get(3)?,
                    timestamp: r.get(4)?,
                    usage: TokenUsage {
                        input_tokens: r.get::<_, i64>(5)? as u64,
                        output_tokens: r.get::<_, i64>(6)? as u64,
                        cache_read_tokens: r.get::<_, i64>(7)? as u64,
                        cache_write_tokens: r.get::<_, i64>(8)? as u64,
                        reasoning_tokens: r.get::<_, i64>(9)? as u64,
                    },
                })
            })?;
            let mut list = Vec::new();
            for row in rows {
                list.push(row?);
            }

            let msg_sum: usize = if days.is_some() {
                list.len()
            } else {
                conn.query_row(
                    "SELECT COALESCE(SUM(message_count), 0) FROM sessions",
                    [],
                    |r| r.get::<_, i64>(0),
                )
                .unwrap_or(0) as usize
            };
            (list, msg_sum)
        };

        let mut total_usage = TokenUsage::default();
        let mut total_cost: f64 = 0.0;
        let mut distinct_sessions: HashSet<String> = HashSet::new();

        let mut daily_map: BTreeMap<String, (TokenUsage, HashSet<String>, f64)> = BTreeMap::new();
        let mut hourly_buckets: [(TokenUsage, HashSet<String>, f64); 24] =
            std::array::from_fn(|_| (TokenUsage::default(), HashSet::new(), 0.0));
        let mut source_map: HashMap<CliSource, (TokenUsage, HashSet<String>, f64)> = HashMap::new();
        let mut model_map: HashMap<String, (TokenUsage, HashSet<String>, f64)> = HashMap::new();
        let mut ws_map: HashMap<String, (TokenUsage, HashSet<String>, f64)> = HashMap::new();

        for t in &turn_rows {
            distinct_sessions.insert(t.session_id.clone());
            total_usage.add_assign(&t.usage);

            let cost = estimate_cost_usd(Some(&t.model), &t.usage);
            total_cost += cost;

            let local_dt = Local.timestamp_millis_opt(t.timestamp).earliest();
            let date_str = local_dt
                .map(|dt| dt.format("%Y-%m-%d").to_string())
                .unwrap_or_else(|| "Unknown".to_string());
            let d_entry = daily_map
                .entry(date_str)
                .or_insert_with(|| (TokenUsage::default(), HashSet::new(), 0.0));
            d_entry.0.add_assign(&t.usage);
            d_entry.1.insert(t.session_id.clone());
            d_entry.2 += cost;

            if is_today {
                if let Some(dt) = local_dt {
                    if dt.date_naive() == today_naive {
                        let h = (dt.hour() as usize).min(23);
                        hourly_buckets[h].0.add_assign(&t.usage);
                        hourly_buckets[h].1.insert(t.session_id.clone());
                        hourly_buckets[h].2 += cost;
                    }
                }
            }

            let s_entry = source_map
                .entry(t.source)
                .or_insert_with(|| (TokenUsage::default(), HashSet::new(), 0.0));
            s_entry.0.add_assign(&t.usage);
            s_entry.1.insert(t.session_id.clone());
            s_entry.2 += cost;

            let m_entry = model_map
                .entry(t.model.clone())
                .or_insert_with(|| (TokenUsage::default(), HashSet::new(), 0.0));
            m_entry.0.add_assign(&t.usage);
            m_entry.1.insert(t.session_id.clone());
            m_entry.2 += cost;

            if let Some(ref ws) = t.workspace_path {
                if !ws.is_empty() {
                    let w_entry = ws_map
                        .entry(ws.clone())
                        .or_insert_with(|| (TokenUsage::default(), HashSet::new(), 0.0));
                    w_entry.0.add_assign(&t.usage);
                    w_entry.1.insert(t.session_id.clone());
                    w_entry.2 += cost;
                }
            }
        }

        let daily: Vec<DailyTokenStat> = daily_map
            .into_iter()
            .map(|(date, (u, sids, cost))| DailyTokenStat {
                date,
                input_tokens: u.input_tokens,
                output_tokens: u.output_tokens,
                cache_read_tokens: u.cache_read_tokens,
                cache_write_tokens: u.cache_write_tokens,
                reasoning_tokens: u.reasoning_tokens,
                total_tokens: u.total_tokens(),
                session_count: sids.len(),
                estimated_cost_usd: round_cost(cost),
            })
            .collect();

        let hourly: Vec<HourlyTokenStat> = if is_today && !turn_rows.is_empty() {
            hourly_buckets
                .into_iter()
                .enumerate()
                .map(|(h, (u, sids, cost))| HourlyTokenStat {
                    hour: format!("{h:02}:00"),
                    input_tokens: u.input_tokens,
                    output_tokens: u.output_tokens,
                    cache_read_tokens: u.cache_read_tokens,
                    cache_write_tokens: u.cache_write_tokens,
                    reasoning_tokens: u.reasoning_tokens,
                    total_tokens: u.total_tokens(),
                    session_count: sids.len(),
                    estimated_cost_usd: round_cost(cost),
                })
                .collect()
        } else {
            Vec::new()
        };

        let mut by_source: Vec<SourceTokenStat> = source_map
            .into_iter()
            .map(|(source, (usage, sids, cost))| {
                let total = usage.total_tokens();
                SourceTokenStat {
                    source,
                    display_name: source.display_name().to_string(),
                    session_count: sids.len(),
                    usage,
                    total_tokens: total,
                    estimated_cost_usd: round_cost(cost),
                }
            })
            .collect();
        by_source.sort_by_key(|a| std::cmp::Reverse(a.total_tokens));

        let mut by_model: Vec<ModelTokenStat> = model_map
            .into_iter()
            .map(|(model, (usage, sids, cost))| {
                let total = usage.total_tokens();
                ModelTokenStat {
                    model,
                    session_count: sids.len(),
                    usage,
                    total_tokens: total,
                    estimated_cost_usd: round_cost(cost),
                }
            })
            .collect();
        by_model.sort_by_key(|a| std::cmp::Reverse(a.total_tokens));

        let mut by_workspace: Vec<WorkspaceTokenStat> = ws_map
            .into_iter()
            .map(|(ws_path, (usage, sids, cost))| {
                let total = usage.total_tokens();
                let display_name = Path::new(&ws_path)
                    .file_name()
                    .and_then(|s| s.to_str())
                    .unwrap_or(&ws_path)
                    .to_string();
                WorkspaceTokenStat {
                    workspace_path: ws_path,
                    display_name,
                    session_count: sids.len(),
                    usage,
                    total_tokens: total,
                    estimated_cost_usd: round_cost(cost),
                }
            })
            .collect();
        by_workspace.sort_by_key(|a| std::cmp::Reverse(a.total_tokens));
        by_workspace.truncate(15);

        let prompt_denom = total_usage
            .input_tokens
            .saturating_add(total_usage.cache_read_tokens);
        let cache_hit_rate = if prompt_denom > 0 {
            ((total_usage.cache_read_tokens as f64 / prompt_denom as f64) * 1000.0).round() / 10.0
        } else {
            0.0
        };

        Ok(TokenStatsReport {
            days,
            total_sessions: distinct_sessions.len(),
            total_messages: active_msg_count,
            total_tokens: total_usage.total_tokens(),
            total_usage,
            cache_hit_rate,
            estimated_cost_usd: round_cost(total_cost),
            daily,
            hourly,
            by_source,
            by_model,
            by_workspace,
        })
    }
}

fn round_cost(v: f64) -> f64 {
    (v * 10_000.0).round() / 10_000.0
}

fn build_workspace_stat(workspace_path: String, session_count: usize) -> WorkspaceStat {
    let display_name = Path::new(&workspace_path)
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or(&workspace_path)
        .to_string();
    WorkspaceStat {
        workspace_path,
        display_name,
        session_count,
    }
}

fn build_fts_query(raw: &str) -> Option<String> {
    let tokens: Vec<String> = raw
        .split_whitespace()
        .map(|tok| tok.replace('"', ""))
        .filter(|tok| !tok.is_empty())
        .map(|tok| format!("\"{tok}\"*"))
        .collect();
    if tokens.is_empty() {
        None
    } else {
        Some(tokens.join(" AND "))
    }
}

fn normalize_alias_path(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let stripped = trimmed.trim_end_matches(['/', '\\']);
    if stripped.is_empty() {
        return "/".to_string();
    }
    // Preserve Windows drive root like "C:\"
    if stripped.len() == 2 && stripped.as_bytes()[1] == b':' {
        return format!("{stripped}\\");
    }
    stripped.to_string()
}

fn row_to_summary(row: &rusqlite::Row<'_>) -> rusqlite::Result<SessionSummary> {
    let source_str: String = row.get(1)?;
    let source = CliSource::from_str(&source_str).unwrap_or(CliSource::Claude);
    let models_json: String = row.get(7)?;
    let models: Vec<String> = serde_json::from_str(&models_json).unwrap_or_default();
    let raw_ws: Option<String> = row.get(5)?;
    let canonical_ws: Option<String> = row.get(21).unwrap_or(None);
    let workflow_run_id: Option<String> = row.get(22).unwrap_or(None);
    let is_worktree_session = canonical_ws.is_some();
    let resolved_ws = match canonical_ws {
        Some(canon) => {
            if raw_ws
                .as_deref()
                .is_none_or(|p| !std::path::Path::new(p).is_dir())
            {
                Some(canon)
            } else {
                raw_ws
            }
        }
        None => raw_ws,
    };

    Ok(SessionSummary {
        id: row.get(0)?,
        source,
        native_id: row.get(2)?,
        title: row.get(3)?,
        preview: row.get(4)?,
        workspace_path: resolved_ws,
        git_branch: row.get(6)?,
        models,
        created_at: row.get(8)?,
        updated_at: row.get(9)?,
        message_count: row.get::<_, i64>(10)? as usize,
        usage: TokenUsage {
            input_tokens: row.get::<_, i64>(11)? as u64,
            output_tokens: row.get::<_, i64>(12)? as u64,
            cache_read_tokens: row.get::<_, i64>(13)? as u64,
            cache_write_tokens: row.get::<_, i64>(14)? as u64,
            reasoning_tokens: row.get::<_, i64>(15)? as u64,
        },
        file_path: row.get(16)?,
        file_mtime: row.get(17)?,
        file_size: row.get::<_, i64>(18)? as u64,
        pinned: row.get::<_, i64>(19).unwrap_or(0) != 0,
        archived: row.get::<_, i64>(20).unwrap_or(0) != 0,
        workflow_run_id,
        is_worktree_session,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use session_hub_adapters::{AgyAdapter, ClaudeAdapter, CodexAdapter};
    use std::fs::File;
    use std::io::Write;
    use tempfile::TempDir;

    #[test]
    fn incremental_sync_pin_and_per_turn_stats_work() {
        let tmp = TempDir::new().unwrap();
        let proj = tmp.path().join("claude/projects/-Users-sy-demo");
        std::fs::create_dir_all(&proj).unwrap();
        let file = proj.join("s1.jsonl");
        let mut f = File::create(&file).unwrap();
        writeln!(f, r#"{{"type":"user","uuid":"u1","sessionId":"s1","cwd":"/Users/sy/demo","timestamp":"2026-12-10T10:00:00Z","message":{{"role":"user","content":"如何用 Rust 实现 SQLite 全文检索？"}}}}"#).unwrap();
        writeln!(f, r#"{{"type":"assistant","uuid":"a1","sessionId":"s1","timestamp":"2026-12-10T10:00:05Z","message":{{"id":"m1","model":"claude-opus-4-6","content":[{{"type":"text","text":"可以使用 rusqlite 搭配 FTS5 虚拟表。"}}],"usage":{{"input_tokens":500,"output_tokens":300,"cache_read_input_tokens":1500}}}}}}"#).unwrap();
        writeln!(f, r#"{{"type":"assistant","uuid":"a2","sessionId":"s1","timestamp":"2026-12-18T10:00:05Z","message":{{"id":"m2","model":"claude-sonnet-4-6","content":[{{"type":"text","text":"今天补充了一个索引。"}}],"usage":{{"input_tokens":100,"output_tokens":50}}}}}}"#).unwrap();

        let adapter: Arc<dyn CliAdapter> =
            Arc::new(ClaudeAdapter::with_root(tmp.path().join("claude")));
        let index = SessionIndex::open(&tmp.path().join("idx.sqlite")).unwrap();

        let r1 = index.sync_all(std::slice::from_ref(&adapter)).unwrap();
        assert_eq!(r1.indexed_sessions, 1);

        // Pin toggle
        assert!(index.toggle_pin("claude:s1").unwrap());
        let pinned = index
            .query_sessions(&SessionQuery {
                pinned_only: Some(true),
                ..Default::default()
            })
            .unwrap();
        assert_eq!(pinned.len(), 1);
        assert!(pinned[0].pinned);

        // Per-turn analytics splits two models inside the same session!
        let stats = index.compute_token_stats(None).unwrap();
        assert_eq!(stats.total_tokens, 2450);
        assert_eq!(stats.by_model.len(), 2);
        assert_eq!(stats.daily.len(), 2);
    }

    #[test]
    fn linked_continuation_hides_duplicate_and_merges_stats() {
        use session_hub_adapters::AgyAdapter;

        let tmp = TempDir::new().unwrap();
        let desktop_root = tmp.path().join("antigravity");
        let cli_root = tmp.path().join("antigravity-cli");

        let p_origin = desktop_root.join("brain/desk-1/.system_generated/logs");
        let p_target = cli_root.join("brain/cli-cont-1/.system_generated/logs");
        std::fs::create_dir_all(&p_origin).unwrap();
        std::fs::create_dir_all(&p_target).unwrap();

        let mut f1 = File::create(p_origin.join("transcript.jsonl")).unwrap();
        writeln!(f1, r#"{{"step_index":0,"type":"USER_INPUT","created_at":"2026-12-18T10:00:00Z","content":"Desktop origin prompt"}}"#).unwrap();
        writeln!(f1, r#"{{"step_index":1,"type":"PLANNER_RESPONSE","created_at":"2026-12-18T10:00:05Z","model":"gemini-4-neon-high","input_tokens":100,"output_tokens":50,"content":"Desktop reply"}}"#).unwrap();

        let mut f2 = File::create(p_target.join("transcript.jsonl")).unwrap();
        writeln!(f2, r#"{{"step_index":0,"type":"USER_INPUT","created_at":"2026-12-18T11:00:00Z","content":"[CLIORBIT_CONTINUATION_CONTEXT]\nold\n[/CLIORBIT_CONTINUATION_CONTEXT]\n\nFollow-up in CliOrbit"}}"#).unwrap();
        writeln!(f2, r#"{{"step_index":1,"type":"PLANNER_RESPONSE","created_at":"2026-12-18T11:00:05Z","model":"gemini-4-neon-high","input_tokens":200,"output_tokens":80,"content":"CLI continuation reply"}}"#).unwrap();

        let adapter: Arc<dyn CliAdapter> =
            Arc::new(AgyAdapter::with_roots(desktop_root, vec![cli_root]));
        let index = SessionIndex::open(&tmp.path().join("idx.sqlite")).unwrap();

        index.sync_all(std::slice::from_ref(&adapter)).unwrap();
        index
            .set_continuation("agy:desk-1", "agy:cli-cont-1", "cli-cont-1")
            .unwrap();

        // Only the unified origin session should appear in the session list and counts
        let list = index.query_sessions(&SessionQuery::default()).unwrap();
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].id, "agy:desk-1");
        assert_eq!(list[0].message_count, 4);
        assert_eq!(list[0].usage.input_tokens, 300);
        assert_eq!(list[0].usage.output_tokens, 130);

        let counts = index.counts_by_source().unwrap();
        assert_eq!(counts.get(&CliSource::Agy).copied(), Some(1));

        // Agy desktop -> CLI continuations are additive, so both turns remain counted in token stats
        let stats = index.compute_token_stats(None).unwrap();
        assert_eq!(stats.total_tokens, 430);

        // Searching a term from the continuation still finds the unified origin session
        let hits = index
            .query_sessions(&SessionQuery {
                search: Some("CliOrbit".into()),
                ..Default::default()
            })
            .unwrap();
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].id, "agy:desk-1");
    }

    #[test]
    fn archive_toggle_filters_lists_and_preserves_token_stats() {
        let tmp = TempDir::new().unwrap();
        let proj = tmp.path().join("claude/projects/-Users-sy-demo");
        std::fs::create_dir_all(&proj).unwrap();

        let mut f1 = File::create(proj.join("s1.jsonl")).unwrap();
        writeln!(f1, r#"{{"type":"user","uuid":"u1","sessionId":"s1","cwd":"/Users/sy/demo","timestamp":"2026-12-10T10:00:00Z","message":{{"role":"user","content":"Active session"}}}}"#).unwrap();
        writeln!(f1, r#"{{"type":"assistant","uuid":"a1","sessionId":"s1","timestamp":"2026-12-10T10:00:05Z","message":{{"id":"m1","model":"claude-sonnet-4-6","content":[{{"type":"text","text":"Reply 1"}}],"usage":{{"input_tokens":100,"output_tokens":50}}}}}}"#).unwrap();

        let mut f2 = File::create(proj.join("s2.jsonl")).unwrap();
        writeln!(f2, r#"{{"type":"user","uuid":"u2","sessionId":"s2","cwd":"/Users/sy/demo","timestamp":"2026-12-11T10:00:00Z","message":{{"role":"user","content":"To archive"}}}}"#).unwrap();
        writeln!(f2, r#"{{"type":"assistant","uuid":"a2","sessionId":"s2","timestamp":"2026-12-11T10:00:05Z","message":{{"id":"m2","model":"claude-sonnet-4-6","content":[{{"type":"text","text":"Reply 2"}}],"usage":{{"input_tokens":200,"output_tokens":100}}}}}}"#).unwrap();

        let adapter: Arc<dyn CliAdapter> =
            Arc::new(ClaudeAdapter::with_root(tmp.path().join("claude")));
        let index = SessionIndex::open(&tmp.path().join("idx.sqlite")).unwrap();
        index.sync_all(std::slice::from_ref(&adapter)).unwrap();

        assert_eq!(index.archived_count().unwrap(), 0);
        assert_eq!(index.query_sessions(&SessionQuery::default()).unwrap().len(), 2);

        // Archive s2
        assert!(index.toggle_archive("claude:s2").unwrap());
        assert_eq!(index.archived_count().unwrap(), 1);
        assert!(index.get_session("claude:s2").unwrap().unwrap().archived);

        // Active query excludes archived session; counts & workspaces exclude archived
        let active = index.query_sessions(&SessionQuery::default()).unwrap();
        assert_eq!(active.len(), 1);
        assert_eq!(active[0].id, "claude:s1");
        assert!(!active[0].archived);

        let counts = index.counts_by_source().unwrap();
        assert_eq!(counts.get(&CliSource::Claude).copied(), Some(1));

        let active_ws = index.list_workspaces(None, false).unwrap();
        assert_eq!(active_ws.len(), 1);
        assert_eq!(active_ws[0].session_count, 1);

        let archived_ws = index.list_workspaces(None, true).unwrap();
        assert_eq!(archived_ws.len(), 1);
        assert_eq!(archived_ws[0].session_count, 1);

        // Archived query returns only archived session
        let archived = index
            .query_sessions(&SessionQuery {
                archived_only: Some(true),
                ..Default::default()
            })
            .unwrap();
        assert_eq!(archived.len(), 1);
        assert_eq!(archived[0].id, "claude:s2");
        assert!(archived[0].archived);

        // Token analytics still includes both active and archived sessions
        let stats = index.compute_token_stats(None).unwrap();
        assert_eq!(stats.total_tokens, 450);

        // Unarchive s2
        assert!(!index.toggle_archive("claude:s2").unwrap());
        assert_eq!(index.archived_count().unwrap(), 0);
        assert_eq!(index.query_sessions(&SessionQuery::default()).unwrap().len(), 2);
    }

    #[test]
    fn delete_archived_session_removes_files_and_refuses_active_sessions() {
        let tmp = TempDir::new().unwrap();

        // 1. Claude session + companion dir + sessions-index.json
        let claude_proj = tmp.path().join("claude/projects/-Users-sy-demo");
        std::fs::create_dir_all(&claude_proj).unwrap();
        let claude_file = claude_proj.join("s-del.jsonl");
        {
            let mut f = File::create(&claude_file).unwrap();
            writeln!(f, r#"{{"type":"user","uuid":"u1","sessionId":"s-del","cwd":"/Users/sy/demo","timestamp":"2026-12-10T10:00:00Z","message":{{"role":"user","content":"Delete me"}}}}"#).unwrap();
        }
        let claude_companion = claude_proj.join("s-del");
        std::fs::create_dir_all(&claude_companion).unwrap();
        File::create(claude_companion.join("sub.jsonl")).unwrap();
        std::fs::write(
            claude_proj.join("sessions-index.json"),
            r#"{"version":1,"entries":[{"sessionId":"s-del"},{"sessionId":"s-keep"}]}"#,
        )
        .unwrap();

        // 2. Antigravity desktop session + linked CLI continuation
        let agy_desk_logs = tmp
            .path()
            .join("agy-desk/brain/desk-del/.system_generated/logs");
        let agy_cli_logs = tmp
            .path()
            .join("agy-cli/brain/cli-cont/.system_generated/logs");
        std::fs::create_dir_all(&agy_desk_logs).unwrap();
        std::fs::create_dir_all(&agy_cli_logs).unwrap();
        std::fs::create_dir_all(tmp.path().join("agy-desk/annotations")).unwrap();
        std::fs::write(
            tmp.path().join("agy-desk/annotations/desk-del.pbtxt"),
            "title:\"Delete me\"",
        )
        .unwrap();
        {
            let mut f = File::create(agy_desk_logs.join("transcript.jsonl")).unwrap();
            writeln!(f, r#"{{"step_index":0,"type":"USER_INPUT","created_at":"2026-12-10T10:00:00Z","content":"Desktop prompt"}}"#).unwrap();
            let mut f2 = File::create(agy_cli_logs.join("transcript.jsonl")).unwrap();
            writeln!(f2, r#"{{"step_index":0,"type":"USER_INPUT","created_at":"2026-12-10T10:05:00Z","content":"CLI continuation"}}"#).unwrap();
        }

        // 3. Codex rollout file + session_index.jsonl
        let codex_sess_dir = tmp.path().join("codex/sessions/2026/12/10");
        std::fs::create_dir_all(&codex_sess_dir).unwrap();
        let codex_file = codex_sess_dir.join("rollout-2026-12-10-codex-del.jsonl");
        {
            let mut f = File::create(&codex_file).unwrap();
            writeln!(f, r#"{{"timestamp":"2026-12-10T10:00:00Z","type":"session_meta","payload":{{"id":"codex-del","cwd":"/Users/sy/demo","model_provider":"openai"}}}}"#).unwrap();
            writeln!(f, r#"{{"timestamp":"2026-12-10T10:00:01Z","type":"event_msg","payload":{{"type":"user_message","message":"Codex delete test"}}}}"#).unwrap();
        }
        std::fs::write(
            tmp.path().join("codex/session_index.jsonl"),
            "{\"id\":\"codex-del\",\"thread_name\":\"Delete me\"}\n{\"id\":\"codex-keep\",\"thread_name\":\"Keep me\"}\n",
        )
        .unwrap();

        let adapters: Vec<Arc<dyn CliAdapter>> = vec![
            Arc::new(ClaudeAdapter::with_root(tmp.path().join("claude"))),
            Arc::new(CodexAdapter::with_root(tmp.path().join("codex"))),
            Arc::new(AgyAdapter::with_roots(
                tmp.path().join("agy-desk"),
                vec![tmp.path().join("agy-cli")],
            )),
        ];
        let index = SessionIndex::open(&tmp.path().join("idx.sqlite")).unwrap();
        index.sync_all(&adapters).unwrap();
        index
            .set_continuation("agy:desk-del", "agy:cli-cont", "cli-cont")
            .unwrap();

        // Active (non-archived) session MUST NOT be deleted
        assert!(index.delete_archived_session("claude:s-del", &adapters).is_err());
        assert!(claude_file.exists());

        // Archive and delete Claude session
        assert!(index.toggle_archive("claude:s-del").unwrap());
        index
            .delete_archived_session("claude:s-del", &adapters)
            .unwrap();
        assert!(!claude_file.exists());
        assert!(!claude_companion.exists());
        assert!(index.get_session("claude:s-del").unwrap().is_none());
        let idx_json = std::fs::read_to_string(claude_proj.join("sessions-index.json")).unwrap();
        assert!(!idx_json.contains("s-del"));
        assert!(idx_json.contains("s-keep"));

        // Archive and delete Codex session
        assert!(index.toggle_archive("codex:codex-del").unwrap());
        index
            .delete_archived_session("codex:codex-del", &adapters)
            .unwrap();
        assert!(!codex_file.exists());
        assert!(index.get_session("codex:codex-del").unwrap().is_none());
        let codex_idx = std::fs::read_to_string(tmp.path().join("codex/session_index.jsonl")).unwrap();
        assert!(!codex_idx.contains("codex-del"));
        assert!(codex_idx.contains("codex-keep"));

        // Archive and delete Antigravity session -> removes both desktop & linked CLI continuation
        assert!(index.toggle_archive("agy:desk-del").unwrap());
        index
            .delete_archived_session("agy:desk-del", &adapters)
            .unwrap();
        assert!(!tmp.path().join("agy-desk/brain/desk-del").exists());
        assert!(!tmp.path().join("agy-desk/annotations/desk-del.pbtxt").exists());
        assert!(!tmp.path().join("agy-cli/brain/cli-cont").exists());
        assert!(index.get_session("agy:desk-del").unwrap().is_none());
        assert!(index.get_session("agy:cli-cont").unwrap().is_none());
        assert_eq!(index.archived_count().unwrap(), 0);

        // Subsequent sync must not resurrect deleted sessions
        index.sync_all(&adapters).unwrap();
        assert!(index.query_sessions(&SessionQuery::default()).unwrap().is_empty());
    }

    #[test]
    fn codex_fork_auto_links_and_multihop_continuation_hides_and_deletes_all() {
        let tmp = TempDir::new().unwrap();
        let codex_dir = tmp.path().join("codex/sessions/2026/12/19");
        std::fs::create_dir_all(&codex_dir).unwrap();

        let origin_file = codex_dir.join("rollout-2026-12-19-a.jsonl");
        let mut fa = File::create(&origin_file).unwrap();
        writeln!(fa, r#"{{"timestamp":"2026-12-19T02:00:00Z","type":"session_meta","payload":{{"id":"id-a","source":"vscode","cwd":"/Users/sy/demo"}}}}"#).unwrap();
        writeln!(fa, r#"{{"timestamp":"2026-12-19T02:00:01Z","type":"event_msg","payload":{{"type":"user_message","message":"Turn 1"}}}}"#).unwrap();
        writeln!(fa, r#"{{"timestamp":"2026-12-19T02:00:02Z","type":"event_msg","payload":{{"type":"token_count","info":{{"total_token_usage":{{"input_tokens":100,"cached_input_tokens":0,"output_tokens":50,"total_tokens":150}}}}}}}}"#).unwrap();

        let fork1_file = codex_dir.join("rollout-2026-12-19-b.jsonl");
        let mut fb = File::create(&fork1_file).unwrap();
        writeln!(fb, r#"{{"timestamp":"2026-12-19T02:05:00Z","type":"session_meta","payload":{{"id":"id-b","source":"cli","forked_from_id":"id-a","cwd":"/Users/sy/demo"}}}}"#).unwrap();
        writeln!(fb, r#"{{"timestamp":"2026-12-19T02:00:00Z","type":"session_meta","payload":{{"id":"id-a","source":"vscode","cwd":"/Users/sy/demo"}}}}"#).unwrap();
        writeln!(fb, r#"{{"timestamp":"2026-12-19T02:00:01Z","type":"event_msg","payload":{{"type":"user_message","message":"Turn 1"}}}}"#).unwrap();
        writeln!(fb, r#"{{"timestamp":"2026-12-19T02:05:01Z","type":"event_msg","payload":{{"type":"user_message","message":"Turn 2"}}}}"#).unwrap();
        writeln!(fb, r#"{{"timestamp":"2026-12-19T02:05:02Z","type":"event_msg","payload":{{"type":"token_count","info":{{"total_token_usage":{{"input_tokens":250,"cached_input_tokens":0,"output_tokens":120,"total_tokens":370}}}}}}}}"#).unwrap();

        let fork2_file = codex_dir.join("rollout-2026-12-19-c.jsonl");
        let mut fc = File::create(&fork2_file).unwrap();
        writeln!(fc, r#"{{"timestamp":"2026-12-19T02:10:00Z","type":"session_meta","payload":{{"id":"id-c","source":"cli","forked_from_id":"id-b","cwd":"/Users/sy/demo"}}}}"#).unwrap();
        writeln!(fc, r#"{{"timestamp":"2026-12-19T02:00:00Z","type":"session_meta","payload":{{"id":"id-a","source":"vscode","cwd":"/Users/sy/demo"}}}}"#).unwrap();
        writeln!(fc, r#"{{"timestamp":"2026-12-19T02:00:01Z","type":"event_msg","payload":{{"type":"user_message","message":"Turn 1"}}}}"#).unwrap();
        writeln!(fc, r#"{{"timestamp":"2026-12-19T02:05:01Z","type":"event_msg","payload":{{"type":"user_message","message":"Turn 2"}}}}"#).unwrap();
        writeln!(fc, r#"{{"timestamp":"2026-12-19T02:10:01Z","type":"event_msg","payload":{{"type":"user_message","message":"Turn 3"}}}}"#).unwrap();
        writeln!(fc, r#"{{"timestamp":"2026-12-19T02:10:02Z","type":"event_msg","payload":{{"type":"token_count","info":{{"total_token_usage":{{"input_tokens":400,"cached_input_tokens":0,"output_tokens":200,"total_tokens":600}}}}}}}}"#).unwrap();

        let adapters: Vec<Arc<dyn CliAdapter>> =
            vec![Arc::new(CodexAdapter::with_root(tmp.path().join("codex")))];
        let index = SessionIndex::open(&tmp.path().join("idx.sqlite")).unwrap();
        index.sync_all(&adapters).unwrap();

        let list = index.query_sessions(&SessionQuery::default()).unwrap();
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].id, "codex:id-a");
        assert_eq!(list[0].message_count, 3);
        // Full-history fork uses MAX instead of summing tokens
        assert_eq!(list[0].usage.input_tokens, 400);
        assert_eq!(list[0].usage.output_tokens, 200);

        let cont = index.get_continuation("codex:id-a").unwrap().unwrap();
        assert_eq!(cont.0, "codex:id-c");

        // Token analytics must deduplicate superseded Codex fork ancestors and only count the latest target
        let stats = index.compute_token_stats(None).unwrap();
        assert_eq!(stats.total_tokens, 600);
        assert_eq!(stats.total_sessions, 1);

        // Deleting archived origin removes all multi-hop target files as well
        assert!(index.toggle_archive("codex:id-a").unwrap());
        index
            .delete_archived_session("codex:id-a", &adapters)
            .unwrap();
        assert!(!origin_file.exists());
        assert!(!fork1_file.exists());
        assert!(!fork2_file.exists());
        assert!(index.query_sessions(&SessionQuery::default()).unwrap().is_empty());
    }

    #[test]
    fn duplicate_codex_rollout_keeps_fuller_file() {
        let tmp = TempDir::new().unwrap();
        let codex_dir = tmp.path().join("codex/sessions/2026/12/19");
        std::fs::create_dir_all(&codex_dir).unwrap();

        let small_file = codex_dir.join("rollout-2026-12-19-same.jsonl");
        let mut f1 = File::create(&small_file).unwrap();
        writeln!(f1, r#"{{"timestamp":"2026-12-19T02:00:00Z","type":"session_meta","payload":{{"id":"same-id","cwd":"/Users/sy/demo"}}}}"#).unwrap();
        writeln!(f1, r#"{{"timestamp":"2026-12-19T02:00:01Z","type":"event_msg","payload":{{"type":"user_message","message":"Only 1"}}}}"#).unwrap();

        let big_file = codex_dir.join("rollout-2026-12-19-same_extra.jsonl");
        let mut f2 = File::create(&big_file).unwrap();
        writeln!(f2, r#"{{"timestamp":"2026-12-19T02:00:00Z","type":"session_meta","payload":{{"id":"same-id","cwd":"/Users/sy/demo"}}}}"#).unwrap();
        writeln!(f2, r#"{{"timestamp":"2026-12-19T02:00:01Z","type":"event_msg","payload":{{"type":"user_message","message":"Only 1"}}}}"#).unwrap();
        writeln!(f2, r#"{{"timestamp":"2026-12-19T02:00:02Z","type":"event_msg","payload":{{"type":"agent_message","message":"Full reply"}}}}"#).unwrap();

        let adapters: Vec<Arc<dyn CliAdapter>> =
            vec![Arc::new(CodexAdapter::with_root(tmp.path().join("codex")))];
        let index = SessionIndex::open(&tmp.path().join("idx.sqlite")).unwrap();
        index.sync_all(&adapters).unwrap();

        let list = index.query_sessions(&SessionQuery::default()).unwrap();
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].message_count, 2);
        assert!(list[0].file_path.ends_with("same_extra.jsonl"));
    }

    #[test]
    fn today_token_stats_includes_hourly_breakdown() {
        let today = Local::now().date_naive();
        let ts_h2 = today
            .and_hms_opt(2, 15, 0)
            .and_then(|n| Local.from_local_datetime(&n).earliest())
            .unwrap()
            .to_rfc3339();
        let ts_h10 = today
            .and_hms_opt(10, 30, 0)
            .and_then(|n| Local.from_local_datetime(&n).earliest())
            .unwrap()
            .to_rfc3339();
        let ts_old = (today - chrono::Duration::days(3))
            .and_hms_opt(14, 0, 0)
            .and_then(|n| Local.from_local_datetime(&n).earliest())
            .unwrap()
            .to_rfc3339();

        // Case 1: today has turns at 02:15 and 10:30 plus an older turn 3 days ago
        let tmp = TempDir::new().unwrap();
        let proj = tmp.path().join("claude/projects/-Users-sy-hourly");
        std::fs::create_dir_all(&proj).unwrap();
        let file = proj.join("h1.jsonl");
        {
            let mut f = File::create(&file).unwrap();
            writeln!(f, r#"{{"type":"user","uuid":"u1","sessionId":"h1","cwd":"/Users/sy/hourly","timestamp":"{ts_old}","message":{{"role":"user","content":"Old"}}}}"#).unwrap();
            writeln!(f, r#"{{"type":"assistant","uuid":"a0","sessionId":"h1","timestamp":"{ts_old}","message":{{"id":"m0","model":"claude-sonnet-4-6","content":[{{"type":"text","text":"Old reply"}}],"usage":{{"input_tokens":900,"output_tokens":100}}}}}}"#).unwrap();
            writeln!(f, r#"{{"type":"assistant","uuid":"a1","sessionId":"h1","timestamp":"{ts_h2}","message":{{"id":"m1","model":"claude-sonnet-4-6","content":[{{"type":"text","text":"Early reply"}}],"usage":{{"input_tokens":120,"output_tokens":30,"cache_read_input_tokens":50}}}}}}"#).unwrap();
            writeln!(f, r#"{{"type":"assistant","uuid":"a2","sessionId":"h1","timestamp":"{ts_h10}","message":{{"id":"m2","model":"claude-sonnet-4-6","content":[{{"type":"text","text":"Morning reply"}}],"usage":{{"input_tokens":200,"output_tokens":80}}}}}}"#).unwrap();
        }

        let adapter: Arc<dyn CliAdapter> =
            Arc::new(ClaudeAdapter::with_root(tmp.path().join("claude")));
        let index = SessionIndex::open(&tmp.path().join("idx.sqlite")).unwrap();
        index.sync_all(std::slice::from_ref(&adapter)).unwrap();

        let today_stats = index.compute_token_stats(Some(1)).unwrap();
        assert_eq!(today_stats.daily.len(), 1);
        assert_eq!(today_stats.hourly.len(), 24);
        assert_eq!(today_stats.total_tokens, 480);

        assert_eq!(today_stats.hourly[2].hour, "02:00");
        assert_eq!(today_stats.hourly[2].input_tokens, 120);
        assert_eq!(today_stats.hourly[2].output_tokens, 30);
        assert_eq!(today_stats.hourly[2].cache_read_tokens, 50);
        assert_eq!(today_stats.hourly[2].total_tokens, 200);
        assert_eq!(today_stats.hourly[2].session_count, 1);

        assert_eq!(today_stats.hourly[10].hour, "10:00");
        assert_eq!(today_stats.hourly[10].input_tokens, 200);
        assert_eq!(today_stats.hourly[10].output_tokens, 80);
        assert_eq!(today_stats.hourly[10].total_tokens, 280);
        assert_eq!(today_stats.hourly[10].session_count, 1);

        for (h, bucket) in today_stats.hourly.iter().enumerate() {
            if h != 2 && h != 10 {
                assert_eq!(bucket.total_tokens, 0);
                assert_eq!(bucket.session_count, 0);
            }
        }

        assert!(index.compute_token_stats(Some(7)).unwrap().hourly.is_empty());
        assert!(index.compute_token_stats(None).unwrap().hourly.is_empty());

        // Case 2: index only has older turn -> today hourly is empty
        let tmp_old = TempDir::new().unwrap();
        let proj_old = tmp_old.path().join("claude/projects/-Users-sy-old");
        std::fs::create_dir_all(&proj_old).unwrap();
        {
            let mut f = File::create(proj_old.join("old.jsonl")).unwrap();
            writeln!(f, r#"{{"type":"user","uuid":"u1","sessionId":"old1","cwd":"/Users/sy/old","timestamp":"{ts_old}","message":{{"role":"user","content":"Old only"}}}}"#).unwrap();
            writeln!(f, r#"{{"type":"assistant","uuid":"a1","sessionId":"old1","timestamp":"{ts_old}","message":{{"id":"m1","model":"claude-sonnet-4-6","content":[{{"type":"text","text":"Old reply"}}],"usage":{{"input_tokens":500,"output_tokens":50}}}}}}"#).unwrap();
        }
        let adapter_old: Arc<dyn CliAdapter> =
            Arc::new(ClaudeAdapter::with_root(tmp_old.path().join("claude")));
        let index_old = SessionIndex::open(&tmp_old.path().join("idx.sqlite")).unwrap();
        index_old
            .sync_all(std::slice::from_ref(&adapter_old))
            .unwrap();
        assert!(index_old
            .compute_token_stats(Some(1))
            .unwrap()
            .hourly
            .is_empty());
    }

    #[test]
    fn workspace_aliases_group_cleaned_worktree_sessions_and_filter_workflow_runs() {
        let tmp = TempDir::new().unwrap();
        let main_ws = tmp.path().join("my-repo");
        let wt_ws = tmp.path().join("worktrees/my-repo-abcd1234");
        std::fs::create_dir_all(&main_ws).unwrap();
        std::fs::create_dir_all(&wt_ws).unwrap();

        let main_ws_str = main_ws.to_string_lossy().to_string();
        let wt_ws_str = wt_ws.to_string_lossy().to_string();

        let proj_main = tmp.path().join("claude/projects/main-proj");
        let proj_wt = tmp.path().join("claude/projects/wt-proj");
        std::fs::create_dir_all(&proj_main).unwrap();
        std::fs::create_dir_all(&proj_wt).unwrap();

        {
            let mut f = File::create(proj_main.join("s-main.jsonl")).unwrap();
            writeln!(f, r#"{{"type":"user","uuid":"u1","sessionId":"s-main","cwd":{main_ws_json},"timestamp":"2026-12-28T10:00:00Z","message":{{"role":"user","content":"Main session"}}}}"#, main_ws_json = serde_json::to_string(&main_ws_str).unwrap()).unwrap();
            writeln!(f, r#"{{"type":"assistant","uuid":"a1","sessionId":"s-main","timestamp":"2026-12-28T10:00:05Z","message":{{"id":"m1","model":"claude-sonnet-4-6","content":[{{"type":"text","text":"ok"}}],"usage":{{"input_tokens":10,"output_tokens":5}}}}}}"#).unwrap();
        }
        {
            let mut f = File::create(proj_wt.join("s-wt.jsonl")).unwrap();
            writeln!(f, r#"{{"type":"user","uuid":"u2","sessionId":"s-wt","cwd":{wt_ws_json},"timestamp":"2026-12-28T11:00:00Z","message":{{"role":"user","content":"Worktree session"}}}}"#, wt_ws_json = serde_json::to_string(&wt_ws_str).unwrap()).unwrap();
            writeln!(f, r#"{{"type":"assistant","uuid":"a2","sessionId":"s-wt","timestamp":"2026-12-28T11:00:05Z","message":{{"id":"m2","model":"claude-sonnet-4-6","content":[{{"type":"text","text":"done"}}],"usage":{{"input_tokens":20,"output_tokens":10}}}}}}"#).unwrap();
        }

        let adapter: Arc<dyn CliAdapter> =
            Arc::new(ClaudeAdapter::with_root(tmp.path().join("claude")));
        let index = SessionIndex::open(&tmp.path().join("idx.sqlite")).unwrap();
        index.sync_all(std::slice::from_ref(&adapter)).unwrap();

        index
            .upsert_workspace_alias(&format!("{wt_ws_str}/"), &main_ws_str, Some("wfr-test-1"))
            .unwrap();
        // Record workflow stage run linked to s-wt for hide_workflow_sessions filter
        {
            let conn = index.conn.lock().unwrap();
            conn.execute(
                "INSERT INTO workflow_stage_runs (id, run_id, stage_id, stage_name, stage_index, attempt, kind, source, session_id, rendered_prompt, status, started_at)
                 VALUES ('sr-1', 'wfr-test-1', 'impl', 'Implement', 0, 1, 'agent', 'claude', 'claude:s-wt', 'p', 'completed', 1000)",
                [],
            ).unwrap();
        }

        // Delete physical worktree directory to simulate post-cleanup state
        std::fs::remove_dir_all(&wt_ws).unwrap();

        let workspaces = index.list_workspaces(None, false).unwrap();
        assert_eq!(workspaces.len(), 1);
        assert_eq!(workspaces[0].workspace_path, main_ws_str);
        assert_eq!(workspaces[0].session_count, 2);

        let all_in_main = index
            .query_sessions(&SessionQuery {
                workspace_path: Some(main_ws_str.clone()),
                ..Default::default()
            })
            .unwrap();
        assert_eq!(all_in_main.len(), 2);
        let wt_sess = all_in_main.iter().find(|s| s.id == "claude:s-wt").unwrap();
        assert!(wt_sess.is_worktree_session);
        assert_eq!(wt_sess.workflow_run_id.as_deref(), Some("wfr-test-1"));
        assert_eq!(wt_sess.workspace_path.as_deref(), Some(main_ws_str.as_str()));

        let filtered = index
            .query_sessions(&SessionQuery {
                workspace_path: Some(main_ws_str.clone()),
                hide_workflow_sessions: Some(true),
                ..Default::default()
            })
            .unwrap();
        assert_eq!(filtered.len(), 1);
        assert_eq!(filtered[0].id, "claude:s-main");
    }

    #[test]
    fn rewrite_continuation_preserves_prefix_and_updates_turn1_title() {
        let tmp = TempDir::new().unwrap();
        let db = tmp.path().join("index.sqlite");
        let index = SessionIndex::open(&db).unwrap();

        {
            let conn = index.conn.lock().unwrap();
            conn.execute(
                "INSERT INTO sessions (id, source, native_id, title, preview, workspace_path, created_at, updated_at, message_count, file_path, file_mtime, file_size)
                 VALUES ('claude:orig', 'claude', 'orig', 'Old Title', 'Old Preview', '/tmp', 1000, 1000, 4, '/tmp/orig.jsonl', 1000, 100)",
                [],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO sessions (id, source, native_id, title, preview, workspace_path, created_at, updated_at, message_count, file_path, file_mtime, file_size)
                 VALUES ('claude:rw1', 'claude', 'rw1', 'New Title', 'New Preview', '/tmp', 2000, 2000, 2, '/tmp/rw1.jsonl', 2000, 100)",
                [],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO sessions (id, source, native_id, title, preview, workspace_path, created_at, updated_at, message_count, file_path, file_mtime, file_size)
                 VALUES ('claude:rw2', 'claude', 'rw2', 'Chained Title', 'Chained Preview', '/tmp', 3000, 3000, 4, '/tmp/rw2.jsonl', 3000, 100)",
                [],
            )
            .unwrap();
        }

        // Mid-conversation rewrite preserves prefix across subsequent set_continuation
        let prefix = r#"[{"id":"u0","role":"user","timestamp":1000,"model":null,"usage":null,"blocks":[{"type":"text","text":"Keep me"}]}]"#;
        index
            .set_rewrite_continuation("claude:orig", "claude:rw1", "rw1", prefix)
            .unwrap();
        assert_eq!(
            index.get_continuation_prefix("claude:orig").unwrap().as_deref(),
            Some(prefix)
        );
        // Non-empty prefix keeps original session title/preview
        let s_mid = index.get_session("claude:orig").unwrap().unwrap();
        assert_eq!(s_mid.title, "Old Title");
        assert_eq!(s_mid.preview, "Old Preview");

        // Chaining a normal continuation onto rw1 keeps root origin's prefix intact
        index
            .set_continuation("claude:rw1", "claude:rw2", "rw2")
            .unwrap();
        assert_eq!(
            index.get_continuation_prefix("claude:orig").unwrap().as_deref(),
            Some(prefix)
        );
        let cont = index.get_continuation("claude:orig").unwrap().unwrap();
        assert_eq!(cont.0, "claude:rw2");

        // Rewriting Turn 1 ('[]') swaps displayed title/preview to the target session
        index
            .set_rewrite_continuation("claude:orig", "claude:rw1", "rw1", "[]")
            .unwrap();
        let s_t1 = index.get_session("claude:orig").unwrap().unwrap();
        assert_eq!(s_t1.title, "New Title");
        assert_eq!(s_t1.preview, "New Preview");
        let list = index
            .query_sessions(&SessionQuery::default())
            .unwrap();
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].title, "New Title");
        assert_eq!(list[0].preview, "New Preview");
    }

    #[test]
    fn migrates_pin_and_unhides_continuation_when_origin_file_removed() {
        let tmp = TempDir::new().unwrap();
        let codex_dir = tmp.path().join("codex/sessions/2026/12/30");
        std::fs::create_dir_all(&codex_dir).unwrap();

        let origin_file = codex_dir.join("rollout-2026-12-30-orig.jsonl");
        let mut fa = File::create(&origin_file).unwrap();
        writeln!(fa, r#"{{"timestamp":"2026-12-30T02:00:00Z","type":"session_meta","payload":{{"id":"orig-1","source":"vscode","cwd":"/Users/sy/demo"}}}}"#).unwrap();
        writeln!(fa, r#"{{"timestamp":"2026-12-30T02:00:01Z","type":"event_msg","payload":{{"type":"user_message","message":"Turn 1"}}}}"#).unwrap();

        let child_file = codex_dir.join("rollout-2026-12-30-child.jsonl");
        let mut fb = File::create(&child_file).unwrap();
        writeln!(fb, r#"{{"timestamp":"2026-12-30T02:05:00Z","type":"session_meta","payload":{{"id":"child-1","source":"cli","forked_from_id":"orig-1","cwd":"/Users/sy/demo"}}}}"#).unwrap();
        writeln!(fb, r#"{{"timestamp":"2026-12-30T02:05:01Z","type":"event_msg","payload":{{"type":"user_message","message":"Turn 1"}}}}"#).unwrap();
        writeln!(fb, r#"{{"timestamp":"2026-12-30T02:05:02Z","type":"event_msg","payload":{{"type":"user_message","message":"Turn 2"}}}}"#).unwrap();

        let index = SessionIndex::open(&tmp.path().join("index.sqlite")).unwrap();
        let adapters: Vec<Arc<dyn CliAdapter>> =
            vec![Arc::new(CodexAdapter::with_root(tmp.path().join("codex")))];
        index.sync_all(&adapters).unwrap();
        assert!(index.toggle_pin("codex:orig-1").unwrap());

        // Initially only origin is listed (child is hidden behind continuation link)
        let before = index.query_sessions(&SessionQuery::default()).unwrap();
        assert_eq!(before.len(), 1);
        assert_eq!(before[0].id, "codex:orig-1");
        assert!(before[0].pinned);

        // Origin file disappears (e.g. archived into archived_sessions/), child stays
        std::fs::remove_file(&origin_file).unwrap();
        let report = index.sync_all(&adapters).unwrap();
        assert_eq!(report.removed_sessions, 1);
        assert!(report.updated_session_ids.contains(&"codex:child-1".to_string()));

        // Child is now visible as the sole canonical session and inherited the pin
        let after = index.query_sessions(&SessionQuery::default()).unwrap();
        assert_eq!(after.len(), 1);
        assert_eq!(after[0].id, "codex:child-1");
        assert!(after[0].pinned);
    }
}
