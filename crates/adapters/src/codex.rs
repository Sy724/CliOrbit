use crate::build_resume_command;
use anyhow::Result;
use rusqlite::{Connection, OpenFlags};
use serde_json::Value;
use session_hub_core::adapter::{
    file_stat, parse_timestamp_ms, strip_continuation_context_wrapper, truncate_text, ParsedSession,
};
use session_hub_core::{
    CliAdapter, CliSource, ContentBlock, MessageRole, SessionMessage, SessionSummary, TokenUsage,
    TurnUsageRecord,
};
use std::collections::{BTreeSet, HashMap};
use std::fs::File;
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use walkdir::WalkDir;

#[derive(Debug, Clone)]
pub struct CodexAdapter {
    root_dir: PathBuf,
}

impl Default for CodexAdapter {
    fn default() -> Self {
        let root_dir = dirs::home_dir()
            .unwrap_or_else(|| PathBuf::from("."))
            .join(".codex");
        Self { root_dir }
    }
}

#[derive(Debug, Default, Clone)]
struct CodexThreadMeta {
    title: Option<String>,
    cwd: Option<String>,
    model: Option<String>,
    git_branch: Option<String>,
}

impl CodexAdapter {
    pub fn with_root(root_dir: PathBuf) -> Self {
        Self { root_dir }
    }

    fn sessions_dir(&self) -> PathBuf {
        self.root_dir.join("sessions")
    }

    fn load_thread_meta(&self, native_id: &str) -> CodexThreadMeta {
        let mut meta = CodexThreadMeta::default();

        // 1. Try state_5.sqlite (read-only, non-blocking)
        let db_path = self.root_dir.join("state_5.sqlite");
        if db_path.exists() {
            if let Ok(conn) = Connection::open_with_flags(
                &db_path,
                OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
            ) {
                let mut stmt = conn.prepare(
                    "SELECT title, cwd, model, git_branch FROM threads WHERE id = ?1 LIMIT 1",
                );
                if let Ok(ref mut st) = stmt {
                    if let Ok((title, cwd, model, branch)) = st.query_row([native_id], |row| {
                        Ok((
                            row.get::<_, Option<String>>(0)?,
                            row.get::<_, Option<String>>(1)?,
                            row.get::<_, Option<String>>(2)?,
                            row.get::<_, Option<String>>(3)?,
                        ))
                    }) {
                        meta.title = title.filter(|s| !s.trim().is_empty());
                        meta.cwd = cwd.filter(|s| !s.trim().is_empty());
                        meta.model = model.filter(|s| !s.trim().is_empty());
                        meta.git_branch = branch.filter(|s| !s.trim().is_empty());
                    }
                }
            }
        }

        // 2. Fallback title from session_index.jsonl (stream match without building full map)
        if meta.title.is_none() {
            let index_path = self.root_dir.join("session_index.jsonl");
            if let Ok(file) = File::open(index_path) {
                let reader = BufReader::new(file);
                let mut matched_title: Option<String> = None;
                for line in reader.lines().map_while(Result::ok) {
                    if !line.contains(native_id) {
                        continue;
                    }
                    if let Ok(v) = serde_json::from_str::<Value>(&line) {
                        if v.get("id").and_then(Value::as_str) == Some(native_id) {
                            if let Some(name) = v.get("thread_name").and_then(Value::as_str) {
                                if !name.trim().is_empty() {
                                    matched_title = Some(name.trim().to_string());
                                }
                            }
                        }
                    }
                }
                meta.title = matched_title;
            }
        }

        meta
    }

    fn preload_thread_meta(&self) -> HashMap<String, CodexThreadMeta> {
        let mut map: HashMap<String, CodexThreadMeta> = HashMap::new();

        // 1. Load all thread metadata from state_5.sqlite in a single pass
        let db_path = self.root_dir.join("state_5.sqlite");
        if db_path.exists() {
            if let Ok(conn) = Connection::open_with_flags(
                &db_path,
                OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
            ) {
                if let Ok(mut stmt) =
                    conn.prepare("SELECT id, title, cwd, model, git_branch FROM threads")
                {
                    if let Ok(rows) = stmt.query_map([], |row| {
                        Ok((
                            row.get::<_, String>(0)?,
                            row.get::<_, Option<String>>(1)?,
                            row.get::<_, Option<String>>(2)?,
                            row.get::<_, Option<String>>(3)?,
                            row.get::<_, Option<String>>(4)?,
                        ))
                    }) {
                        for row in rows.flatten() {
                            map.insert(
                                row.0,
                                CodexThreadMeta {
                                    title: row.1.filter(|s| !s.trim().is_empty()),
                                    cwd: row.2.filter(|s| !s.trim().is_empty()),
                                    model: row.3.filter(|s| !s.trim().is_empty()),
                                    git_branch: row.4.filter(|s| !s.trim().is_empty()),
                                },
                            );
                        }
                    }
                }
            }
        }

        // 2. Fill missing titles from session_index.jsonl in a single streaming pass
        let index_path = self.root_dir.join("session_index.jsonl");
        if let Ok(file) = File::open(index_path) {
            let reader = BufReader::new(file);
            for line in reader.lines().map_while(Result::ok) {
                if let Ok(v) = serde_json::from_str::<Value>(&line) {
                    if let (Some(id), Some(name)) = (
                        v.get("id").and_then(Value::as_str),
                        v.get("thread_name").and_then(Value::as_str),
                    ) {
                        let name_trimmed = name.trim();
                        if !id.is_empty() && !name_trimmed.is_empty() {
                            let entry = map.entry(id.to_string()).or_default();
                            if entry.title.is_none() {
                                entry.title = Some(name_trimmed.to_string());
                            }
                        }
                    }
                }
            }
        }

        map
    }

    fn parse_internal(
        &self,
        file_path: &Path,
        include_messages: bool,
        preloaded_meta: Option<&HashMap<String, CodexThreadMeta>>,
    ) -> Result<Option<(ParsedSession, Vec<SessionMessage>)>> {
        let (file_mtime, file_size) = file_stat(file_path)?;
        let file = File::open(file_path)?;
        let reader = BufReader::new(file);

        let fallback_native_id = file_path
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or("unknown")
            .to_string();

        let mut native_id: Option<String> = None;
        let mut forked_from_id: Option<String> = None;
        let mut workspace_path: Option<String> = None;
        let mut models = BTreeSet::new();
        let mut current_model: Option<String> = None;
        let mut created_at: Option<i64> = None;
        let mut updated_at: Option<i64> = None;
        let mut first_user_text: Option<String> = None;
        let mut searchable_chunks: Vec<String> = Vec::new();
        let mut max_total_usage = TokenUsage::default();
        let mut turn_usages: Vec<TurnUsageRecord> = Vec::new();
        let mut last_seen_total_tokens: u64 = 0;

        let mut messages: Vec<SessionMessage> = Vec::new();
        let mut message_count: usize = 0;
        let mut last_agent_text: Option<String> = None;
        let mut last_user_text: Option<String> = None;

        for (line_idx, line_res) in reader.lines().enumerate() {
            let Ok(line) = line_res else { continue };
            let trimmed = line.trim();
            if trimmed.is_empty() {
                continue;
            }
            let Ok(val) = serde_json::from_str::<Value>(trimmed) else {
                continue;
            };

            let ts = val
                .get("timestamp")
                .and_then(Value::as_str)
                .and_then(parse_timestamp_ms);
            if let Some(t) = ts {
                created_at = Some(created_at.map_or(t, |cur| cur.min(t)));
                updated_at = Some(updated_at.map_or(t, |cur| cur.max(t)));
            }

            let top_type = val.get("type").and_then(Value::as_str).unwrap_or("");
            let Some(payload) = val.get("payload") else {
                continue;
            };

            match top_type {
                "session_meta" => {
                    // Only the first session_meta identifies this rollout; forked rollouts
                    // copy the origin session's session_meta later in the file.
                    if native_id.is_none() {
                        if let Some(id) = payload.get("id").and_then(Value::as_str) {
                            if !id.is_empty() {
                                native_id = Some(id.to_string());
                            }
                        }
                    }
                    if forked_from_id.is_none() {
                        if let Some(fid) = payload.get("forked_from_id").and_then(Value::as_str) {
                            if !fid.trim().is_empty() {
                                forked_from_id = Some(fid.trim().to_string());
                            }
                        }
                    }
                    if let Some(cwd) = payload.get("cwd").and_then(Value::as_str) {
                        if workspace_path.is_none() && !cwd.is_empty() {
                            workspace_path = Some(cwd.to_string());
                        }
                    }
                }
                "turn_context" => {
                    if let Some(cwd) = payload.get("cwd").and_then(Value::as_str) {
                        if workspace_path.is_none() && !cwd.is_empty() {
                            workspace_path = Some(cwd.to_string());
                        }
                    }
                    if let Some(model) = payload.get("model").and_then(Value::as_str) {
                        if !model.is_empty() {
                            current_model = Some(model.to_string());
                            models.insert(model.to_string());
                        }
                    }
                }
                "event_msg" => {
                    let sub_type = payload.get("type").and_then(Value::as_str).unwrap_or("");
                    match sub_type {
                        "user_message" => {
                            if let Some(msg) = payload.get("message").and_then(Value::as_str) {
                                let cleaned = strip_continuation_context_wrapper(msg);
                                let trimmed_msg = cleaned.as_str();
                                if !trimmed_msg.is_empty()
                                    && !is_codex_injected_context(trimmed_msg)
                                    && last_user_text.as_deref() != Some(trimmed_msg)
                                {
                                    if first_user_text.is_none() {
                                        first_user_text = Some(trimmed_msg.to_string());
                                    }
                                    searchable_chunks.push(trimmed_msg.to_string());
                                    message_count += 1;
                                    last_agent_text = None;
                                    last_user_text = Some(trimmed_msg.to_string());
                                    if include_messages {
                                        messages.push(SessionMessage {
                                            id: format!("user-{line_idx}"),
                                            role: MessageRole::User,
                                            timestamp: ts,
                                            model: None,
                                            usage: None,
                                            blocks: vec![ContentBlock::Text {
                                                text: trimmed_msg.to_string(),
                                            }],
                                        });
                                    }
                                }
                            }
                        }
                        "agent_message" => {
                            if let Some(msg) = payload.get("message").and_then(Value::as_str) {
                                let trimmed_msg = msg.trim();
                                if !trimmed_msg.is_empty()
                                    && last_agent_text.as_deref() != Some(trimmed_msg)
                                {
                                    searchable_chunks.push(trimmed_msg.to_string());
                                    message_count += 1;
                                    last_user_text = None;
                                    last_agent_text = Some(trimmed_msg.to_string());
                                    if include_messages {
                                        messages.push(SessionMessage {
                                            id: format!("agent-{line_idx}"),
                                            role: MessageRole::Assistant,
                                            timestamp: ts,
                                            model: current_model.clone(),
                                            usage: None,
                                            blocks: vec![ContentBlock::Text {
                                                text: trimmed_msg.to_string(),
                                            }],
                                        });
                                    }
                                }
                            }
                        }
                        "token_count" => {
                            if let Some(tot) = payload.pointer("/info/total_token_usage") {
                                let input = tot
                                    .get("input_tokens")
                                    .and_then(Value::as_u64)
                                    .unwrap_or(0);
                                let cached = tot
                                    .get("cached_input_tokens")
                                    .and_then(Value::as_u64)
                                    .unwrap_or(0);
                                let output = tot
                                    .get("output_tokens")
                                    .and_then(Value::as_u64)
                                    .unwrap_or(0);
                                let reasoning = tot
                                    .get("reasoning_output_tokens")
                                    .and_then(Value::as_u64)
                                    .unwrap_or(0);
                                let total_tok = tot
                                    .get("total_tokens")
                                    .and_then(Value::as_u64)
                                    .unwrap_or(input + output);

                                // Codex `input_tokens` often includes cached_input_tokens; track non-cached input cleanly.
                                let net_input = input.saturating_sub(cached);
                                max_total_usage.input_tokens =
                                    max_total_usage.input_tokens.max(net_input);
                                max_total_usage.cache_read_tokens =
                                    max_total_usage.cache_read_tokens.max(cached);
                                max_total_usage.output_tokens =
                                    max_total_usage.output_tokens.max(output);
                                max_total_usage.reasoning_tokens =
                                    max_total_usage.reasoning_tokens.max(reasoning);

                                // Record per-turn usage when total_tokens advances
                                if total_tok > last_seen_total_tokens {
                                    last_seen_total_tokens = total_tok;
                                    if let Some(last) = payload.pointer("/info/last_token_usage") {
                                        let l_in = last.get("input_tokens").and_then(Value::as_u64).unwrap_or(0);
                                        let l_cache = last.get("cached_input_tokens").and_then(Value::as_u64).unwrap_or(0);
                                        let l_out = last.get("output_tokens").and_then(Value::as_u64).unwrap_or(0);
                                        let l_reason = last.get("reasoning_output_tokens").and_then(Value::as_u64).unwrap_or(0);
                                        let tu = TokenUsage {
                                            input_tokens: l_in.saturating_sub(l_cache),
                                            output_tokens: l_out,
                                            cache_read_tokens: l_cache,
                                            cache_write_tokens: 0,
                                            reasoning_tokens: l_reason,
                                        };
                                        if !tu.is_zero() {
                                            turn_usages.push(TurnUsageRecord {
                                                turn_key: format!("codex-t-{line_idx}"),
                                                timestamp: ts.unwrap_or(file_mtime),
                                                model: current_model.clone(),
                                                usage: tu,
                                            });
                                        }
                                    }
                                }
                            }
                        }
                        _ => {}
                    }
                }
                "response_item" => {
                    let sub_type = payload.get("type").and_then(Value::as_str).unwrap_or("");
                    match sub_type {
                        "message" => {
                            let role = payload.get("role").and_then(Value::as_str).unwrap_or("");
                            if role == "assistant" {
                                let text = extract_codex_message_text(payload.get("content"));
                                let trimmed_text = text.trim();
                                if !trimmed_text.is_empty()
                                    && last_agent_text.as_deref() != Some(trimmed_text)
                                {
                                    searchable_chunks.push(trimmed_text.to_string());
                                    message_count += 1;
                                    last_user_text = None;
                                    last_agent_text = Some(trimmed_text.to_string());
                                    if include_messages {
                                        messages.push(SessionMessage {
                                            id: format!("resp-{line_idx}"),
                                            role: MessageRole::Assistant,
                                            timestamp: ts,
                                            model: current_model.clone(),
                                            usage: None,
                                            blocks: vec![ContentBlock::Text {
                                                text: trimmed_text.to_string(),
                                            }],
                                        });
                                    }
                                }
                            } else if role == "user" {
                                let text = extract_codex_message_text(payload.get("content"));
                                let cleaned = strip_continuation_context_wrapper(&text);
                                let trimmed_text = cleaned.as_str();
                                if !trimmed_text.is_empty()
                                    && !is_codex_injected_context(trimmed_text)
                                    && last_user_text.as_deref() != Some(trimmed_text)
                                {
                                    if first_user_text.is_none() {
                                        first_user_text = Some(trimmed_text.to_string());
                                    }
                                    searchable_chunks.push(trimmed_text.to_string());
                                    message_count += 1;
                                    last_agent_text = None;
                                    last_user_text = Some(trimmed_text.to_string());
                                    if include_messages {
                                        messages.push(SessionMessage {
                                            id: format!("resp-u-{line_idx}"),
                                            role: MessageRole::User,
                                            timestamp: ts,
                                            model: None,
                                            usage: None,
                                            blocks: vec![ContentBlock::Text {
                                                text: trimmed_text.to_string(),
                                            }],
                                        });
                                    }
                                }
                            }
                        }
                        "reasoning" => {
                            if include_messages {
                                let summary_text = extract_codex_reasoning(payload);
                                if !summary_text.trim().is_empty() {
                                    messages.push(SessionMessage {
                                        id: format!("reason-{line_idx}"),
                                        role: MessageRole::Assistant,
                                        timestamp: ts,
                                        model: current_model.clone(),
                                        usage: None,
                                        blocks: vec![ContentBlock::Thinking {
                                            text: summary_text,
                                        }],
                                    });
                                }
                            }
                        }
                        "function_call" | "custom_tool_call" => {
                            if include_messages {
                                let name = payload
                                    .get("name")
                                    .and_then(Value::as_str)
                                    .unwrap_or("tool")
                                    .to_string();
                                let call_id = payload
                                    .get("call_id")
                                    .and_then(Value::as_str)
                                    .map(|s| s.to_string());
                                let arguments = payload
                                    .get("arguments")
                                    .or_else(|| payload.get("input"))
                                    .and_then(Value::as_str)
                                    .unwrap_or("")
                                    .to_string();
                                messages.push(SessionMessage {
                                    id: format!("call-{line_idx}"),
                                    role: MessageRole::Assistant,
                                    timestamp: ts,
                                    model: current_model.clone(),
                                    usage: None,
                                    blocks: vec![ContentBlock::ToolCall {
                                        name,
                                        call_id,
                                        arguments,
                                    }],
                                });
                            }
                        }
                        "function_call_output" | "custom_tool_call_output"
                            if include_messages =>
                        {
                            let call_id = payload
                                .get("call_id")
                                .and_then(Value::as_str)
                                .map(|s| s.to_string());
                            let output = payload
                                .get("output")
                                .and_then(Value::as_str)
                                .unwrap_or("")
                                .to_string();
                            messages.push(SessionMessage {
                                id: format!("out-{line_idx}"),
                                role: MessageRole::Tool,
                                timestamp: ts,
                                model: None,
                                usage: None,
                                blocks: vec![ContentBlock::ToolResult {
                                    call_id,
                                    output,
                                    is_error: false,
                                }],
                            });
                        }
                        _ => {}
                    }
                }
                _ => {}
            }
        }

        if message_count == 0 {
            return Ok(None);
        }

        let native_id = native_id.unwrap_or(fallback_native_id);
        let meta = match preloaded_meta {
            Some(map) => map.get(&native_id).cloned().unwrap_or_default(),
            None => self.load_thread_meta(&native_id),
        };

        if workspace_path.is_none() {
            workspace_path = meta.cwd;
        }
        if let Some(m) = meta.model {
            models.insert(m);
        }

        let title = meta
            .title
            .map(|t| truncate_text(&t, 72))
            .or_else(|| first_user_text.as_deref().map(|t| truncate_text(t, 72)))
            .unwrap_or_else(|| format!("Codex Session {}", &native_id[..native_id.len().min(8)]));
        let preview = first_user_text
            .as_deref()
            .map(|t| truncate_text(t, 160))
            .unwrap_or_default();

        if turn_usages.is_empty() && !max_total_usage.is_zero() {
            turn_usages.push(TurnUsageRecord {
                turn_key: "codex-summary".to_string(),
                timestamp: updated_at.unwrap_or(file_mtime),
                model: models.iter().next().cloned(),
                usage: max_total_usage.clone(),
            });
        }

        let summary = SessionSummary {
            id: format!("codex:{native_id}"),
            source: CliSource::Codex,
            native_id,
            title,
            preview,
            workspace_path,
            git_branch: meta.git_branch,
            models: models.into_iter().collect(),
            created_at: created_at.unwrap_or(file_mtime),
            updated_at: updated_at.unwrap_or(file_mtime),
            message_count,
            usage: max_total_usage,
            file_path: file_path.to_string_lossy().to_string(),
            file_mtime,
            file_size,
            pinned: false,
            archived: false,
            workflow_run_id: None,
            is_worktree_session: false,
        };

        Ok(Some((
            ParsedSession {
                summary,
                searchable_text: searchable_chunks.join("\n"),
                turn_usages,
                forked_from_id,
            },
            messages,
        )))
    }
}

fn extract_codex_message_text(content: Option<&Value>) -> String {
    match content {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Array(arr)) => arr
            .iter()
            .filter_map(|item| item.get("text").and_then(Value::as_str))
            .collect::<Vec<_>>()
            .join("\n"),
        _ => String::new(),
    }
}

fn is_codex_injected_context(text: &str) -> bool {
    let t = text.trim_start();
    t.starts_with("<environment_context>")
        || t.starts_with("<user_instructions>")
        || t.starts_with("<permissions instructions>")
        || t.starts_with("<skills_instructions>")
        || t.starts_with("<INSTRUCTIONS>")
        || t.starts_with("<AGENTS.md")
        || t.starts_with("# AGENTS.md instructions")
        || t.starts_with("AGENTS.md instructions\n")
        || t.starts_with("AGENTS.md instructions\r\n")
        || (t.starts_with("AGENTS.md instructions") && t.contains("<INSTRUCTIONS>"))
}

fn extract_codex_reasoning(payload: &Value) -> String {
    if let Some(arr) = payload.get("summary").and_then(Value::as_array) {
        let parts: Vec<&str> = arr
            .iter()
            .filter_map(|item| {
                item.get("text")
                    .and_then(Value::as_str)
                    .or_else(|| item.as_str())
            })
            .collect();
        if !parts.is_empty() {
            return parts.join("\n");
        }
    }
    payload
        .get("content")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string()
}

impl CliAdapter for CodexAdapter {
    fn source(&self) -> CliSource {
        CliSource::Codex
    }

    fn display_name(&self) -> &'static str {
        "Codex CLI"
    }

    fn binary_name(&self) -> &'static str {
        "codex"
    }

    fn data_dir(&self) -> PathBuf {
        self.root_dir.clone()
    }

    fn discover_session_files(&self) -> Result<Vec<PathBuf>> {
        let sessions = self.sessions_dir();
        if !sessions.exists() {
            return Ok(Vec::new());
        }
        let mut files = Vec::new();
        for entry in WalkDir::new(sessions).into_iter().flatten() {
            let path = entry.path();
            if path.is_file() && path.extension().and_then(|e| e.to_str()) == Some("jsonl") {
                files.push(path.to_path_buf());
            }
        }
        Ok(files)
    }

    fn parse_summary_and_text(&self, file_path: &Path) -> Result<Option<ParsedSession>> {
        Ok(self
            .parse_internal(file_path, false, None)?
            .map(|(parsed, _)| parsed))
    }

    fn parse_summaries_batch(
        &self,
        paths: &[PathBuf],
    ) -> Vec<(PathBuf, Result<Option<ParsedSession>>)> {
        let meta_map = self.preload_thread_meta();
        session_hub_core::adapter::parse_paths_parallel(paths, |p| {
            Ok(self
                .parse_internal(p, false, Some(&meta_map))?
                .map(|(parsed, _)| parsed))
        })
    }

    fn parse_messages(&self, file_path: &Path) -> Result<Vec<SessionMessage>> {
        Ok(self
            .parse_internal(file_path, true, None)?
            .map(|(_, msgs)| msgs)
            .unwrap_or_default())
    }

    fn resume_command(&self, native_id: &str, workspace_path: Option<&str>) -> Option<String> {
        Some(build_resume_command(
            "codex",
            &["resume", native_id],
            workspace_path,
        ))
    }

    fn delete_session_files(&self, file_path: &Path, native_id: &str) -> Result<()> {
        if file_path.extension().and_then(|e| e.to_str()) != Some("jsonl") {
            anyhow::bail!("Refusing to delete non-jsonl Codex session path: {}", file_path.display());
        }

        if file_path.exists() {
            let canon_file = std::fs::canonicalize(file_path)?;
            let allowed_roots = [
                self.sessions_dir(),
                self.root_dir.join("archived_sessions"),
            ];
            let inside_allowed = allowed_roots.iter().any(|root| {
                std::fs::canonicalize(root)
                    .map(|canon_root| canon_file.starts_with(&canon_root))
                    .unwrap_or(false)
            });
            if !inside_allowed {
                anyhow::bail!(
                    "Refusing to delete Codex session outside sessions dir: {}",
                    file_path.display()
                );
            }
            if let Err(e) = std::fs::remove_file(&canon_file) {
                if e.kind() != std::io::ErrorKind::NotFound {
                    return Err(e.into());
                }
            }
        }

        // Best-effort cleanup of Codex local metadata (non-fatal if locked by running app-server)
        self.prune_codex_metadata(native_id);
        Ok(())
    }
}

impl CodexAdapter {
    fn prune_codex_metadata(&self, native_id: &str) {
        let db_path = self.root_dir.join("state_5.sqlite");
        if db_path.is_file() {
            if let Ok(conn) = Connection::open(&db_path) {
                let _ = conn.busy_timeout(std::time::Duration::from_millis(400));
                let _ = conn.pragma_update(None, "foreign_keys", "ON");
                let _ = conn.execute("DELETE FROM threads WHERE id = ?1", [native_id]);
            }
        }

        let index_path = self.root_dir.join("session_index.jsonl");
        if let Ok(raw) = std::fs::read_to_string(&index_path) {
            let mut changed = false;
            let kept: Vec<&str> = raw
                .lines()
                .filter(|line| {
                    let matches = serde_json::from_str::<Value>(line)
                        .ok()
                        .and_then(|v| v.get("id").and_then(Value::as_str).map(|s| s == native_id))
                        .unwrap_or(false);
                    if matches {
                        changed = true;
                        false
                    } else {
                        true
                    }
                })
                .collect();
            if changed {
                let mut out = kept.join("\n");
                if !out.is_empty() {
                    out.push('\n');
                }
                let _ = std::fs::write(&index_path, out);
            }
        }
    }
}

/// Promote a Codex thread created/forked via `codex exec` (`source = 'exec'`) to
/// interactive `'cli'` in `~/.codex/state_5.sqlite` (and line 1 `session_meta` of its rollout)
/// so VS Code's Codex extension (`source IN ('cli', 'vscode', ...)`) lists it in its sidebar.
pub fn promote_codex_exec_thread_to_interactive(native_id: &str) -> bool {
    let Some(home) = dirs::home_dir() else {
        return false;
    };
    promote_codex_exec_thread_to_interactive_in(&home.join(".codex"), native_id)
}

pub fn promote_codex_exec_thread_to_interactive_in(codex_root: &Path, native_id: &str) -> bool {
    let id = native_id.trim();
    if id.is_empty() {
        return false;
    }
    let db_path = codex_root.join("state_5.sqlite");
    if !db_path.is_file() {
        return false;
    }
    let Ok(conn) = Connection::open(&db_path) else {
        return false;
    };
    let _ = conn.busy_timeout(std::time::Duration::from_millis(500));

    let row: Option<(String, String)> = conn
        .query_row(
            "SELECT source, rollout_path FROM threads WHERE id = ?1 LIMIT 1",
            [id],
            |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)),
        )
        .ok();

    let Some((source, rollout_path)) = row else {
        return false;
    };
    if source != "exec" {
        return false;
    }

    let updated = conn
        .execute(
            "UPDATE threads SET source = 'cli' WHERE id = ?1 AND source = 'exec'",
            [id],
        )
        .unwrap_or(0);
    if updated == 0 {
        return false;
    }

    // Best-effort update first line `session_meta.payload.source` in the rollout JSONL
    // so a future Codex DB rebuild preserves interactive visibility.
    let rp = Path::new(&rollout_path);
    if rp.is_file() {
        let _ = rewrite_codex_rollout_meta_source(rp, "cli");
    }
    true
}

fn rewrite_codex_rollout_meta_source(rollout_path: &Path, new_source: &str) -> Result<()> {
    let raw = std::fs::read_to_string(rollout_path)?;
    let Some((first_line, rest)) = raw.split_once('\n') else {
        return Ok(());
    };
    let mut val: Value = serde_json::from_str(first_line)?;
    if val.get("type").and_then(Value::as_str) != Some("session_meta") {
        return Ok(());
    }
    let Some(payload) = val.get_mut("payload").and_then(Value::as_object_mut) else {
        return Ok(());
    };
    if payload.get("source").and_then(Value::as_str) != Some("exec") {
        return Ok(());
    }
    payload.insert("source".to_string(), Value::String(new_source.to_string()));
    let updated_first = serde_json::to_string(&val)?;
    let mut out = String::with_capacity(updated_first.len() + 1 + rest.len());
    out.push_str(&updated_first);
    out.push('\n');
    out.push_str(rest);
    std::fs::write(rollout_path, out)?;
    Ok(())
}

/// Look up the rollout JSONL file path for a Codex thread ID in `~/.codex/state_5.sqlite`.
/// Returns `Some(path)` only if the path is non-empty and exists as a file on disk.
pub fn lookup_codex_rollout_path(native_id: &str) -> Option<String> {
    let home = dirs::home_dir()?;
    lookup_codex_rollout_path_in(&home.join(".codex"), native_id)
}

pub fn lookup_codex_rollout_path_in(codex_root: &Path, native_id: &str) -> Option<String> {
    let id = native_id.trim();
    if id.is_empty() {
        return None;
    }
    let db_path = codex_root.join("state_5.sqlite");
    if !db_path.is_file() {
        return None;
    }
    let conn = Connection::open_with_flags(
        &db_path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .ok()?;
    let path: String = conn
        .query_row(
            "SELECT rollout_path FROM threads WHERE id = ?1 LIMIT 1",
            [id],
            |r| r.get(0),
        )
        .ok()?;
    let trimmed = path.trim();
    if !trimmed.is_empty() && Path::new(trimmed).is_file() {
        Some(trimmed.to_string())
    } else {
        None
    }
}

/// Returns true if the Codex thread exists in `~/.codex/state_5.sqlite` with
/// `archived = 0` and `source != 'exec'` (i.e. active and visible in Codex clients).
pub fn is_codex_thread_active_and_visible(native_id: &str) -> bool {
    let Some(home) = dirs::home_dir() else {
        return false;
    };
    is_codex_thread_active_and_visible_in(&home.join(".codex"), native_id)
}

pub fn is_codex_thread_active_and_visible_in(codex_root: &Path, native_id: &str) -> bool {
    let id = native_id.trim();
    if id.is_empty() {
        return false;
    }
    let db_path = codex_root.join("state_5.sqlite");
    if !db_path.is_file() {
        return false;
    }
    let Ok(conn) = Connection::open_with_flags(
        &db_path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    ) else {
        return false;
    };
    conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM threads WHERE id = ?1 AND archived = 0 AND source != 'exec')",
        [id],
        |r| r.get::<_, i64>(0),
    )
    .unwrap_or(0)
        != 0
}

/// Archive a superseded Codex parent thread in `~/.codex/state_5.sqlite` after a fork
/// has succeeded and the child thread is active and visible (`archived = 0` and `source != 'exec'`),
/// so the Codex client shows only the unified child thread containing all turns.
pub fn supersede_codex_fork_parent(parent_native_id: &str, child_native_id: &str) -> bool {
    let Some(home) = dirs::home_dir() else {
        return false;
    };
    supersede_codex_fork_parent_in(&home.join(".codex"), parent_native_id, child_native_id)
}

pub fn supersede_codex_fork_parent_in(
    codex_root: &Path,
    parent_native_id: &str,
    child_native_id: &str,
) -> bool {
    let parent_id = parent_native_id.trim();
    let child_id = child_native_id.trim();
    if parent_id.is_empty() || child_id.is_empty() || parent_id == child_id {
        return false;
    }
    if !is_codex_thread_active_and_visible_in(codex_root, child_id) {
        return false;
    }
    let db_path = codex_root.join("state_5.sqlite");
    if !db_path.is_file() {
        return false;
    }
    let Ok(conn) = Connection::open(&db_path) else {
        return false;
    };
    let _ = conn.busy_timeout(std::time::Duration::from_millis(500));

    let now_secs = chrono::Utc::now().timestamp();
    let updated = conn
        .execute(
            "UPDATE threads SET archived = 1, archived_at = ?1 WHERE id = ?2 AND archived = 0",
            rusqlite::params![now_secs, parent_id],
        )
        .unwrap_or(0);
    updated > 0
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;
    use tempfile::TempDir;

    #[test]
    fn parses_codex_rollout_jsonl_and_tokens() {
        let tmp = TempDir::new().unwrap();
        let sess_dir = tmp.path().join("sessions/2026/03/26");
        std::fs::create_dir_all(&sess_dir).unwrap();
        let file = sess_dir.join("rollout-2026-03-26-abc.jsonl");
        let mut f = File::create(&file).unwrap();

        writeln!(f, r#"{{"timestamp":"2026-03-26T22:09:15Z","type":"session_meta","payload":{{"id":"019d2a7a","cwd":"/Users/sy/Code/demo","model_provider":"openai"}}}}"#).unwrap();
        writeln!(f, r#"{{"timestamp":"2026-03-26T22:09:16Z","type":"turn_context","payload":{{"model":"gpt-5.4","cwd":"/Users/sy/Code/demo"}}}}"#).unwrap();
        writeln!(f, r#"{{"timestamp":"2026-03-26T22:09:16Z","type":"event_msg","payload":{{"type":"user_message","message":"Fix the build error"}}}}"#).unwrap();
        writeln!(f, r#"{{"timestamp":"2026-03-26T22:09:20Z","type":"event_msg","payload":{{"type":"agent_message","message":"I fixed the missing import."}}}}"#).unwrap();
        writeln!(f, r#"{{"timestamp":"2026-03-26T22:09:20Z","type":"response_item","payload":{{"type":"message","role":"assistant","content":[{{"type":"output_text","text":"I fixed the missing import."}}]}}}}"#).unwrap();
        writeln!(f, r#"{{"timestamp":"2026-03-26T22:09:21Z","type":"event_msg","payload":{{"type":"token_count","info":{{"total_token_usage":{{"input_tokens":1200,"cached_input_tokens":800,"output_tokens":300,"reasoning_output_tokens":120,"total_tokens":1500}}}}}}}}"#).unwrap();

        let adapter = CodexAdapter::with_root(tmp.path().to_path_buf());
        let parsed = adapter.parse_summary_and_text(&file).unwrap().unwrap();
        assert_eq!(parsed.summary.id, "codex:019d2a7a");
        assert_eq!(parsed.summary.workspace_path.as_deref(), Some("/Users/sy/Code/demo"));
        assert_eq!(parsed.summary.models, vec!["gpt-5.4"]);
        assert_eq!(parsed.summary.usage.input_tokens, 400);
        assert_eq!(parsed.summary.usage.cache_read_tokens, 800);
        assert_eq!(parsed.summary.usage.output_tokens, 300);
        assert_eq!(parsed.summary.usage.reasoning_tokens, 120);
        assert_eq!(parsed.summary.message_count, 2); // deduplicated identical agent_message & response_item

        let msgs = adapter.parse_messages(&file).unwrap();
        assert_eq!(msgs.len(), 2);
    }

    #[test]
    fn promotes_codex_exec_thread_to_cli_in_db_and_rollout() {
        let tmp = TempDir::new().unwrap();
        let sess_dir = tmp.path().join("sessions/2026/12/19");
        std::fs::create_dir_all(&sess_dir).unwrap();
        let rollout = sess_dir.join("rollout-2026-12-19-t1.jsonl");
        std::fs::write(
            &rollout,
            concat!(
                r#"{"timestamp":"2026-12-19T02:00:00Z","type":"session_meta","payload":{"id":"t1","source":"exec","cwd":"/tmp"}}"#,
                "\n",
                r#"{"timestamp":"2026-12-19T02:00:01Z","type":"event_msg","payload":{"type":"user_message","message":"hi"}}"#,
                "\n"
            ),
        )
        .unwrap();

        let db_path = tmp.path().join("state_5.sqlite");
        let conn = Connection::open(&db_path).unwrap();
        conn.execute(
            "CREATE TABLE threads (id TEXT PRIMARY KEY, source TEXT NOT NULL, rollout_path TEXT NOT NULL)",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO threads (id, source, rollout_path) VALUES (?1, 'exec', ?2)",
            ["t1", rollout.to_string_lossy().as_ref()],
        )
        .unwrap();
        drop(conn);

        assert!(promote_codex_exec_thread_to_interactive_in(tmp.path(), "t1"));
        // Calling a second time is a no-op
        assert!(!promote_codex_exec_thread_to_interactive_in(tmp.path(), "t1"));

        let conn = Connection::open(&db_path).unwrap();
        let src: String = conn
            .query_row("SELECT source FROM threads WHERE id = 't1'", [], |r| r.get(0))
            .unwrap();
        assert_eq!(src, "cli");

        let content = std::fs::read_to_string(&rollout).unwrap();
        let first: Value = serde_json::from_str(content.lines().next().unwrap()).unwrap();
        assert_eq!(first.pointer("/payload/source").and_then(Value::as_str), Some("cli"));
        assert!(content.contains("\"user_message\""));
    }

    #[test]
    fn forked_codex_rollout_keeps_first_session_meta_id_and_parent() {
        let tmp = TempDir::new().unwrap();
        let sess_dir = tmp.path().join("sessions/2026/12/19");
        std::fs::create_dir_all(&sess_dir).unwrap();
        let rollout = sess_dir.join("rollout-2026-12-19-fork-id.jsonl");
        let mut f = File::create(&rollout).unwrap();
        writeln!(f, r#"{{"timestamp":"2026-12-19T02:41:05Z","type":"session_meta","payload":{{"id":"fork-id","source":"cli","forked_from_id":"origin-id","cwd":"/Users/sy/Code/demo"}}}}"#).unwrap();
        writeln!(f, r#"{{"timestamp":"2026-12-19T02:35:22Z","type":"session_meta","payload":{{"id":"origin-id","source":"vscode","cwd":"/Users/sy/Code/demo"}}}}"#).unwrap();
        writeln!(f, r#"{{"timestamp":"2026-12-19T02:35:23Z","type":"event_msg","payload":{{"type":"user_message","message":"First turn"}}}}"#).unwrap();
        writeln!(f, r#"{{"timestamp":"2026-12-19T02:41:10Z","type":"event_msg","payload":{{"type":"user_message","message":"Second forked turn"}}}}"#).unwrap();

        let adapter = CodexAdapter::with_root(tmp.path().to_path_buf());
        let parsed = adapter.parse_summary_and_text(&rollout).unwrap().unwrap();
        assert_eq!(parsed.summary.native_id, "fork-id");
        assert_eq!(parsed.summary.id, "codex:fork-id");
        assert_eq!(parsed.forked_from_id.as_deref(), Some("origin-id"));
        assert_eq!(parsed.summary.message_count, 2);
    }

    #[test]
    fn deduplicates_codex_messages_across_trailing_whitespace() {
        let tmp = TempDir::new().unwrap();
        let sess_dir = tmp.path().join("sessions/2026/12/19");
        std::fs::create_dir_all(&sess_dir).unwrap();
        let rollout = sess_dir.join("rollout-2026-12-19-ws.jsonl");
        let mut f = File::create(&rollout).unwrap();
        writeln!(f, r#"{{"timestamp":"2026-12-19T02:32:56Z","type":"session_meta","payload":{{"id":"ws-1","source":"cli","cwd":"/tmp"}}}}"#).unwrap();
        // Turn 1: event_msg has trailing newline, response_item does not
        writeln!(f, r#"{{"timestamp":"2026-12-19T02:32:57Z","type":"event_msg","payload":{{"type":"user_message","message":"查看版本号\n"}}}}"#).unwrap();
        writeln!(f, r#"{{"timestamp":"2026-12-19T02:32:58Z","type":"response_item","payload":{{"type":"message","role":"user","content":[{{"type":"input_text","text":"查看版本号"}}]}}}}"#).unwrap();
        writeln!(f, r#"{{"timestamp":"2026-12-19T02:32:59Z","type":"event_msg","payload":{{"type":"agent_message","message":"v1.0\n"}}}}"#).unwrap();
        writeln!(f, r#"{{"timestamp":"2026-12-19T02:33:00Z","type":"response_item","payload":{{"type":"message","role":"assistant","content":[{{"type":"output_text","text":"v1.0"}}]}}}}"#).unwrap();
        // Turn 2: identical user prompt in a separate turn after assistant reply must be preserved
        writeln!(f, r#"{{"timestamp":"2026-12-19T02:33:01Z","type":"event_msg","payload":{{"type":"user_message","message":"继续"}}}}"#).unwrap();
        writeln!(f, r#"{{"timestamp":"2026-12-19T02:33:02Z","type":"event_msg","payload":{{"type":"agent_message","message":"已完成第一步"}}}}"#).unwrap();
        writeln!(f, r#"{{"timestamp":"2026-12-19T02:33:03Z","type":"response_item","payload":{{"type":"message","role":"user","content":[{{"type":"input_text","text":"继续"}}]}}}}"#).unwrap();
        writeln!(f, r#"{{"timestamp":"2026-12-19T02:33:04Z","type":"event_msg","payload":{{"type":"agent_message","message":"已完成第二步"}}}}"#).unwrap();

        let adapter = CodexAdapter::with_root(tmp.path().to_path_buf());
        let parsed = adapter.parse_summary_and_text(&rollout).unwrap().unwrap();
        assert_eq!(parsed.summary.message_count, 6);

        let msgs = adapter.parse_messages(&rollout).unwrap();
        assert_eq!(msgs.len(), 6);
        assert!(matches!(&msgs[0].blocks[0], ContentBlock::Text { text } if text == "查看版本号"));
        assert!(matches!(&msgs[1].blocks[0], ContentBlock::Text { text } if text == "v1.0"));
        assert!(matches!(&msgs[2].blocks[0], ContentBlock::Text { text } if text == "继续"));
        assert!(matches!(&msgs[3].blocks[0], ContentBlock::Text { text } if text == "已完成第一步"));
        assert!(matches!(&msgs[4].blocks[0], ContentBlock::Text { text } if text == "继续"));
        assert!(matches!(&msgs[5].blocks[0], ContentBlock::Text { text } if text == "已完成第二步"));
    }

    #[test]
    fn supersedes_codex_fork_parent_only_when_child_is_active_and_visible() {
        let tmp = TempDir::new().unwrap();
        let db_path = tmp.path().join("state_5.sqlite");
        let conn = Connection::open(&db_path).unwrap();
        conn.execute(
            "CREATE TABLE threads (id TEXT PRIMARY KEY, source TEXT NOT NULL, rollout_path TEXT NOT NULL, archived INTEGER NOT NULL DEFAULT 0, archived_at INTEGER)",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO threads (id, source, rollout_path, archived) VALUES ('parent-1', 'vscode', '/tmp/p.jsonl', 0)",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO threads (id, source, rollout_path, archived) VALUES ('child-exec', 'exec', '/tmp/ce.jsonl', 0)",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO threads (id, source, rollout_path, archived) VALUES ('child-cli', 'cli', '/tmp/cc.jsonl', 0)",
            [],
        )
        .unwrap();
        drop(conn);

        // Refuses when child is missing or still `source = 'exec'`
        assert!(!supersede_codex_fork_parent_in(tmp.path(), "parent-1", "missing"));
        assert!(!supersede_codex_fork_parent_in(tmp.path(), "parent-1", "child-exec"));
        assert!(!supersede_codex_fork_parent_in(tmp.path(), "parent-1", "parent-1"));

        let conn = Connection::open(&db_path).unwrap();
        let arch_before: i64 = conn
            .query_row("SELECT archived FROM threads WHERE id = 'parent-1'", [], |r| r.get(0))
            .unwrap();
        assert_eq!(arch_before, 0);
        drop(conn);

        // Succeeds when child is active and non-`exec`
        assert!(supersede_codex_fork_parent_in(tmp.path(), "parent-1", "child-cli"));
        // Idempotent on second call
        assert!(!supersede_codex_fork_parent_in(tmp.path(), "parent-1", "child-cli"));

        let conn = Connection::open(&db_path).unwrap();
        let (arch_after, arch_at): (i64, Option<i64>) = conn
            .query_row(
                "SELECT archived, archived_at FROM threads WHERE id = 'parent-1'",
                [],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        assert_eq!(arch_after, 1);
        assert!(arch_at.is_some_and(|t| t > 1_000_000_000));
    }

    #[test]
    fn looks_up_codex_rollout_path_in_db() {
        let tmp = TempDir::new().unwrap();
        let rollout = tmp.path().join("rollout-exists.jsonl");
        std::fs::write(&rollout, b"{}\n").unwrap();

        let db_path = tmp.path().join("state_5.sqlite");
        let conn = Connection::open(&db_path).unwrap();
        conn.execute(
            "CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT NOT NULL)",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO threads (id, rollout_path) VALUES ('t-exists', ?1)",
            [rollout.to_string_lossy().as_ref()],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO threads (id, rollout_path) VALUES ('t-missing-file', ?1)",
            [tmp.path().join("missing.jsonl").to_string_lossy().as_ref()],
        )
        .unwrap();
        drop(conn);

        assert_eq!(
            lookup_codex_rollout_path_in(tmp.path(), "t-exists").as_deref(),
            Some(rollout.to_string_lossy().as_ref())
        );
        assert_eq!(lookup_codex_rollout_path_in(tmp.path(), "t-missing-file"), None);
        assert_eq!(lookup_codex_rollout_path_in(tmp.path(), "t-unknown"), None);
    }

    #[test]
    fn filters_agents_md_injected_context_without_for_suffix() {
        assert!(is_codex_injected_context("# AGENTS.md instructions\n\n<INSTRUCTIONS>"));
        assert!(is_codex_injected_context("# AGENTS.md instructions for /repo\n..."));
        assert!(is_codex_injected_context(
            "AGENTS.md instructions\n<INSTRUCTIONS> <!-- postman-cli:installation:start -->"
        ));
        assert!(is_codex_injected_context("<INSTRUCTIONS>\nrule\n</INSTRUCTIONS>"));
        assert!(is_codex_injected_context("<skills_instructions>\n...\n</skills_instructions>"));
        assert!(!is_codex_injected_context("Explain AGENTS.md instructions"));
    }

    #[test]
    fn excludes_injected_agents_md_from_parsed_messages_and_summary() {
        let tmp = TempDir::new().unwrap();
        let sess_dir = tmp.path().join("sessions/2026/12/24");
        std::fs::create_dir_all(&sess_dir).unwrap();
        let rollout = sess_dir.join("rollout-2026-12-24-agents.jsonl");
        let mut f = File::create(&rollout).unwrap();
        writeln!(f, r#"{{"timestamp":"2026-12-24T10:00:00Z","type":"session_meta","payload":{{"id":"agents-1","source":"cli","cwd":"/tmp"}}}}"#).unwrap();
        writeln!(f, r#"{{"timestamp":"2026-12-24T10:00:01Z","type":"event_msg","payload":{{"type":"user_message","message":"AGENTS.md instructions\n<INSTRUCTIONS> <!-- postman-cli:installation:start -->"}}}}"#).unwrap();
        writeln!(f, r##"{{"timestamp":"2026-12-24T10:00:01Z","type":"response_item","payload":{{"type":"message","role":"user","content":[{{"type":"input_text","text":"# AGENTS.md instructions\n\n<INSTRUCTIONS>\nPostman CLI"}}]}}}}"##).unwrap();
        writeln!(f, r#"{{"timestamp":"2026-12-24T10:00:02Z","type":"response_item","payload":{{"type":"message","role":"user","content":[{{"type":"input_text","text":"Real user question"}}]}}}}"#).unwrap();
        writeln!(f, r#"{{"timestamp":"2026-12-24T10:00:03Z","type":"response_item","payload":{{"type":"message","role":"assistant","content":[{{"type":"output_text","text":"Real reply"}}]}}}}"#).unwrap();

        let adapter = CodexAdapter::with_root(tmp.path().to_path_buf());
        let parsed = adapter.parse_summary_and_text(&rollout).unwrap().unwrap();
        assert_eq!(parsed.summary.message_count, 2);
        assert_eq!(parsed.summary.title, "Real user question");
        assert_eq!(parsed.summary.preview, "Real user question");
        assert!(!parsed.searchable_text.contains("<INSTRUCTIONS>"));

        let msgs = adapter.parse_messages(&rollout).unwrap();
        assert_eq!(msgs.len(), 2);
        assert!(matches!(&msgs[0].blocks[0], ContentBlock::Text { text } if text == "Real user question"));
        assert!(matches!(&msgs[1].blocks[0], ContentBlock::Text { text } if text == "Real reply"));
    }

    #[test]
    fn strips_continuation_context_wrapper_from_codex_user_messages() {
        let tmp = TempDir::new().unwrap();
        let sess_dir = tmp.path().join("sessions/2026/12/29");
        std::fs::create_dir_all(&sess_dir).unwrap();
        let rollout = sess_dir.join("rollout-2026-12-29-rw.jsonl");
        let mut f = File::create(&rollout).unwrap();
        writeln!(f, r#"{{"timestamp":"2026-12-29T10:00:00Z","type":"session_meta","payload":{{"id":"rw-1","source":"cli","cwd":"/tmp"}}}}"#).unwrap();
        writeln!(f, r#"{{"timestamp":"2026-12-29T10:00:01Z","type":"event_msg","payload":{{"type":"user_message","message":"[CLIORBIT_CONTINUATION_CONTEXT]\nprior\n[/CLIORBIT_CONTINUATION_CONTEXT]\n\nRewritten codex question"}}}}"#).unwrap();
        writeln!(f, r#"{{"timestamp":"2026-12-29T10:00:02Z","type":"response_item","payload":{{"type":"message","role":"user","content":[{{"type":"input_text","text":"[CLIORBIT_CONTINUATION_CONTEXT]\nprior\n[/CLIORBIT_CONTINUATION_CONTEXT]\n\nRewritten codex question"}}]}}}}"#).unwrap();
        writeln!(f, r#"{{"timestamp":"2026-12-29T10:00:03Z","type":"response_item","payload":{{"type":"message","role":"assistant","content":[{{"type":"output_text","text":"New codex reply"}}]}}}}"#).unwrap();

        let adapter = CodexAdapter::with_root(tmp.path().to_path_buf());
        let parsed = adapter.parse_summary_and_text(&rollout).unwrap().unwrap();
        assert_eq!(parsed.summary.title, "Rewritten codex question");
        assert!(!parsed.searchable_text.contains("CLIORBIT_CONTINUATION_CONTEXT"));

        let msgs = adapter.parse_messages(&rollout).unwrap();
        assert_eq!(msgs.len(), 2);
        assert!(matches!(&msgs[0].blocks[0], ContentBlock::Text { text } if text == "Rewritten codex question"));
        assert!(matches!(&msgs[1].blocks[0], ContentBlock::Text { text } if text == "New codex reply"));
    }

    #[test]
    fn checks_codex_thread_active_and_visible_in_db() {
        let tmp = TempDir::new().unwrap();
        assert!(!is_codex_thread_active_and_visible_in(tmp.path(), "any"));

        let db_path = tmp.path().join("state_5.sqlite");
        let conn = Connection::open(&db_path).unwrap();
        conn.execute(
            "CREATE TABLE threads (id TEXT PRIMARY KEY, source TEXT NOT NULL, archived INTEGER NOT NULL DEFAULT 0)",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO threads (id, source, archived) VALUES ('t-exec', 'exec', 0), ('t-arch', 'cli', 1), ('t-cli', 'cli', 0), ('t-vs', 'vscode', 0)",
            [],
        )
        .unwrap();
        drop(conn);

        assert!(!is_codex_thread_active_and_visible_in(tmp.path(), ""));
        assert!(!is_codex_thread_active_and_visible_in(tmp.path(), "missing"));
        assert!(!is_codex_thread_active_and_visible_in(tmp.path(), "t-exec"));
        assert!(!is_codex_thread_active_and_visible_in(tmp.path(), "t-arch"));
        assert!(is_codex_thread_active_and_visible_in(tmp.path(), "t-cli"));
        assert!(is_codex_thread_active_and_visible_in(tmp.path(), "t-vs"));
    }
}
