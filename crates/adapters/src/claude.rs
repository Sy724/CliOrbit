use crate::build_resume_command;
use anyhow::Result;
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
pub struct ClaudeAdapter {
    root_dir: PathBuf,
}

impl Default for ClaudeAdapter {
    fn default() -> Self {
        let root_dir = dirs::home_dir()
            .unwrap_or_else(|| PathBuf::from("."))
            .join(".claude");
        Self { root_dir }
    }
}

impl ClaudeAdapter {
    pub fn with_root(root_dir: PathBuf) -> Self {
        Self { root_dir }
    }

    fn projects_dir(&self) -> PathBuf {
        self.root_dir.join("projects")
    }

    fn parse_internal(&self, file_path: &Path, include_messages: bool) -> Result<Option<(ParsedSession, Vec<SessionMessage>)>> {
        let (file_mtime, file_size) = file_stat(file_path)?;
        let file = File::open(file_path)?;
        let reader = BufReader::new(file);

        let fallback_native_id = file_path
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or("unknown")
            .to_string();

        let mut native_id: Option<String> = None;
        let mut ai_title: Option<String> = None;
        let mut first_user_text: Option<String> = None;
        let mut workspace_path: Option<String> = None;
        let mut git_branch: Option<String> = None;
        let mut models = BTreeSet::new();
        let mut created_at: Option<i64> = None;
        let mut updated_at: Option<i64> = None;
        let mut searchable_chunks: Vec<String> = Vec::new();

        // Deduplicate assistant usage by message.id so streamed chunks aren't double-counted.
        // Track (timestamp, model, usage) per message.id for exact per-turn analytics.
        let mut usage_by_msg_id: HashMap<String, (i64, Option<String>, TokenUsage)> = HashMap::new();
        let mut messages: Vec<SessionMessage> = Vec::new();
        let mut msg_index_by_id: HashMap<String, usize> = HashMap::new();
        let mut message_count: usize = 0;

        for (line_idx, line_res) in reader.lines().enumerate() {
            let Ok(line) = line_res else { continue };
            let trimmed = line.trim();
            if trimmed.is_empty() {
                continue;
            }
            let Ok(val) = serde_json::from_str::<Value>(trimmed) else {
                continue;
            };

            let event_type = val.get("type").and_then(Value::as_str).unwrap_or("");
            if let Some(sid) = val.get("sessionId").and_then(Value::as_str) {
                if native_id.is_none() && !sid.is_empty() {
                    native_id = Some(sid.to_string());
                }
            }
            if let Some(cwd) = val.get("cwd").and_then(Value::as_str) {
                if workspace_path.is_none() && !cwd.is_empty() {
                    workspace_path = Some(cwd.to_string());
                }
            }
            if let Some(branch) = val.get("gitBranch").and_then(Value::as_str) {
                if git_branch.is_none() && !branch.is_empty() {
                    git_branch = Some(branch.to_string());
                }
            }

            let ts = val
                .get("timestamp")
                .and_then(Value::as_str)
                .and_then(parse_timestamp_ms);
            if let Some(t) = ts {
                created_at = Some(created_at.map_or(t, |cur| cur.min(t)));
                updated_at = Some(updated_at.map_or(t, |cur| cur.max(t)));
            }

            match event_type {
                "ai-title" => {
                    if let Some(t) = val.get("aiTitle").and_then(Value::as_str) {
                        if !t.trim().is_empty() {
                            ai_title = Some(t.trim().to_string());
                        }
                    }
                }
                "user" => {
                    // Skip sidechain sub-agent chatter for top-level conversation clarity
                    if val.get("isSidechain").and_then(Value::as_bool) == Some(true) {
                        continue;
                    }
                    let blocks: Vec<ContentBlock> =
                        extract_claude_content_blocks(val.pointer("/message/content"))
                            .into_iter()
                            .filter_map(|b| match b {
                                ContentBlock::Text { text } => {
                                    let cleaned = strip_continuation_context_wrapper(&text);
                                    if cleaned.is_empty() {
                                        None
                                    } else {
                                        Some(ContentBlock::Text { text: cleaned })
                                    }
                                }
                                other => Some(other),
                            })
                            .collect();
                    if blocks.is_empty() {
                        continue;
                    }
                    let is_only_tool_results = blocks
                        .iter()
                        .all(|b| matches!(b, ContentBlock::ToolResult { .. }));

                    for block in &blocks {
                        if let ContentBlock::Text { text } = block {
                            if !text.trim().is_empty() {
                                if first_user_text.is_none() && !text.starts_with("<command-") {
                                    first_user_text = Some(text.clone());
                                }
                                searchable_chunks.push(text.clone());
                            }
                        }
                    }

                    let role = if is_only_tool_results {
                        MessageRole::Tool
                    } else {
                        message_count += 1;
                        MessageRole::User
                    };

                    if include_messages {
                        let id = val
                            .get("uuid")
                            .and_then(Value::as_str)
                            .map(|s| s.to_string())
                            .unwrap_or_else(|| format!("user-{line_idx}"));
                        messages.push(SessionMessage {
                            id,
                            role,
                            timestamp: ts,
                            model: None,
                            usage: None,
                            blocks,
                        });
                    }
                }
                "assistant" => {
                    if val.get("isSidechain").and_then(Value::as_bool) == Some(true) {
                        continue;
                    }
                    let msg_obj = match val.get("message") {
                        Some(m) => m,
                        None => continue,
                    };
                    let msg_id = msg_obj
                        .get("id")
                        .and_then(Value::as_str)
                        .map(|s| s.to_string())
                        .or_else(|| {
                            val.get("uuid")
                                .and_then(Value::as_str)
                                .map(|s| s.to_string())
                        })
                        .unwrap_or_else(|| format!("assistant-{line_idx}"));

                    let model = msg_obj
                        .get("model")
                        .and_then(Value::as_str)
                        .map(|s| s.to_string());
                    if let Some(ref m) = model {
                        if !m.is_empty() && m != "<synthetic>" {
                            models.insert(m.clone());
                        }
                    }

                    let turn_usage = extract_claude_usage(msg_obj.get("usage"));
                    if let Some(ref u) = turn_usage {
                        let ts_val = ts.unwrap_or(file_mtime);
                        let clean_model = model
                            .as_ref()
                            .filter(|m| !m.is_empty() && m.as_str() != "<synthetic>")
                            .cloned();
                        usage_by_msg_id
                            .entry(msg_id.clone())
                            .and_modify(|(existing_ts, existing_model, existing)| {
                                *existing_ts = (*existing_ts).max(ts_val);
                                if existing_model.is_none() {
                                    *existing_model = clean_model.clone();
                                }
                                existing.input_tokens = existing.input_tokens.max(u.input_tokens);
                                existing.output_tokens = existing.output_tokens.max(u.output_tokens);
                                existing.cache_read_tokens =
                                    existing.cache_read_tokens.max(u.cache_read_tokens);
                                existing.cache_write_tokens =
                                    existing.cache_write_tokens.max(u.cache_write_tokens);
                                existing.reasoning_tokens =
                                    existing.reasoning_tokens.max(u.reasoning_tokens);
                            })
                            .or_insert_with(|| (ts_val, clean_model, u.clone()));
                    }

                    let blocks = extract_claude_content_blocks(msg_obj.get("content"));
                    for block in &blocks {
                        if let ContentBlock::Text { text } = block {
                            if !text.trim().is_empty() {
                                searchable_chunks.push(text.clone());
                            }
                        }
                    }

                    if !blocks.is_empty() {
                        if let Some(&existing_idx) = msg_index_by_id.get(&msg_id) {
                            if include_messages {
                                merge_claude_blocks(&mut messages[existing_idx].blocks, blocks);
                                if let Some((_, _, u)) = usage_by_msg_id.get(&msg_id) {
                                    messages[existing_idx].usage = Some(u.clone());
                                }
                            }
                        } else {
                            message_count += 1;
                            if include_messages {
                                let idx = messages.len();
                                msg_index_by_id.insert(msg_id.clone(), idx);
                                messages.push(SessionMessage {
                                    id: msg_id.clone(),
                                    role: MessageRole::Assistant,
                                    timestamp: ts,
                                    model,
                                    usage: turn_usage,
                                    blocks,
                                });
                            } else {
                                msg_index_by_id.insert(msg_id, 0);
                            }
                        }
                    }
                }
                _ => {}
            }
        }

        if message_count == 0 {
            return Ok(None);
        }

        let native_id = native_id.unwrap_or(fallback_native_id);
        let mut total_usage = TokenUsage::default();
        let mut turn_usages = Vec::with_capacity(usage_by_msg_id.len());
        for (mid, (t_ms, t_model, u)) in usage_by_msg_id {
            total_usage.add_assign(&u);
            turn_usages.push(TurnUsageRecord {
                turn_key: mid,
                timestamp: t_ms,
                model: t_model,
                usage: u,
            });
        }

        let title = ai_title
            .or_else(|| first_user_text.as_deref().map(|t| truncate_text(t, 72)))
            .unwrap_or_else(|| format!("Claude Session {}", &native_id[..native_id.len().min(8)]));
        let preview = first_user_text
            .as_deref()
            .map(|t| truncate_text(t, 160))
            .unwrap_or_default();

        let summary = SessionSummary {
            id: format!("claude:{native_id}"),
            source: CliSource::Claude,
            native_id,
            title,
            preview,
            workspace_path,
            git_branch,
            models: models.into_iter().collect(),
            created_at: created_at.unwrap_or(file_mtime),
            updated_at: updated_at.unwrap_or(file_mtime),
            message_count,
            usage: total_usage,
            file_path: file_path.to_string_lossy().to_string(),
            file_mtime,
            file_size,
            pinned: false,
            archived: false,
            workflow_run_id: None,
            is_worktree_session: false,
        };

        let searchable_text = searchable_chunks.join("\n");
        Ok(Some((
            ParsedSession {
                summary,
                searchable_text,
                turn_usages,
                forked_from_id: None,
            },
            messages,
        )))
    }
}

fn extract_claude_usage(val: Option<&Value>) -> Option<TokenUsage> {
    let v = val?;
    let obj = v.as_object()?;
    let usage = TokenUsage {
        input_tokens: obj.get("input_tokens").and_then(Value::as_u64).unwrap_or(0),
        output_tokens: obj.get("output_tokens").and_then(Value::as_u64).unwrap_or(0),
        cache_read_tokens: obj
            .get("cache_read_input_tokens")
            .and_then(Value::as_u64)
            .unwrap_or(0),
        cache_write_tokens: obj
            .get("cache_creation_input_tokens")
            .and_then(Value::as_u64)
            .unwrap_or(0),
        reasoning_tokens: v
            .pointer("/output_tokens_details/thinking_tokens")
            .and_then(Value::as_u64)
            .unwrap_or(0),
    };
    if usage.is_zero() {
        None
    } else {
        Some(usage)
    }
}

fn extract_claude_content_blocks(content: Option<&Value>) -> Vec<ContentBlock> {
    let mut blocks = Vec::new();
    let Some(content) = content else {
        return blocks;
    };

    if let Some(s) = content.as_str() {
        if !s.trim().is_empty() {
            blocks.push(ContentBlock::Text {
                text: s.to_string(),
            });
        }
        return blocks;
    }

    if let Some(arr) = content.as_array() {
        for item in arr {
            let block_type = item.get("type").and_then(Value::as_str).unwrap_or("");
            match block_type {
                "text" => {
                    if let Some(t) = item.get("text").and_then(Value::as_str) {
                        if !t.trim().is_empty() {
                            blocks.push(ContentBlock::Text {
                                text: t.to_string(),
                            });
                        }
                    }
                }
                "thinking" => {
                    if let Some(t) = item.get("thinking").and_then(Value::as_str) {
                        if !t.trim().is_empty() {
                            blocks.push(ContentBlock::Thinking {
                                text: t.to_string(),
                            });
                        }
                    }
                }
                "tool_use" => {
                    let name = item
                        .get("name")
                        .and_then(Value::as_str)
                        .unwrap_or("tool")
                        .to_string();
                    let call_id = item.get("id").and_then(Value::as_str).map(|s| s.to_string());
                    let arguments = item
                        .get("input")
                        .map(|v| serde_json::to_string_pretty(v).unwrap_or_default())
                        .unwrap_or_default();
                    blocks.push(ContentBlock::ToolCall {
                        name,
                        call_id,
                        arguments,
                    });
                }
                "tool_result" => {
                    let call_id = item
                        .get("tool_use_id")
                        .and_then(Value::as_str)
                        .map(|s| s.to_string());
                    let is_error = item
                        .get("is_error")
                        .and_then(Value::as_bool)
                        .unwrap_or(false);
                    let output = extract_tool_result_text(item.get("content"));
                    blocks.push(ContentBlock::ToolResult {
                        call_id,
                        output,
                        is_error,
                    });
                }
                _ => {}
            }
        }
    }
    blocks
}

fn extract_tool_result_text(content: Option<&Value>) -> String {
    let Some(val) = content else {
        return String::new();
    };
    if let Some(s) = val.as_str() {
        return s.to_string();
    }
    if let Some(arr) = val.as_array() {
        let parts: Vec<String> = arr
            .iter()
            .filter_map(|item| {
                item.get("text")
                    .and_then(Value::as_str)
                    .map(|s| s.to_string())
            })
            .collect();
        return parts.join("\n");
    }
    serde_json::to_string_pretty(val).unwrap_or_default()
}

impl CliAdapter for ClaudeAdapter {
    fn source(&self) -> CliSource {
        CliSource::Claude
    }

    fn display_name(&self) -> &'static str {
        "Claude Code"
    }

    fn binary_name(&self) -> &'static str {
        "claude"
    }

    fn data_dir(&self) -> PathBuf {
        self.root_dir.clone()
    }

    fn discover_session_files(&self) -> Result<Vec<PathBuf>> {
        let projects = self.projects_dir();
        if !projects.exists() {
            return Ok(Vec::new());
        }
        let mut files = Vec::new();
        for entry in WalkDir::new(projects).max_depth(2).into_iter().flatten() {
            let path = entry.path();
            if path.is_file()
                && path.extension().and_then(|e| e.to_str()) == Some("jsonl")
                && !path
                    .file_name()
                    .and_then(|n| n.to_str())
                    .unwrap_or("")
                    .starts_with("agent-")
            {
                files.push(path.to_path_buf());
            }
        }
        Ok(files)
    }

    fn parse_summary_and_text(&self, file_path: &Path) -> Result<Option<ParsedSession>> {
        Ok(self.parse_internal(file_path, false)?.map(|(parsed, _)| parsed))
    }

    fn parse_messages(&self, file_path: &Path) -> Result<Vec<SessionMessage>> {
        Ok(self
            .parse_internal(file_path, true)?
            .map(|(_, msgs)| msgs)
            .unwrap_or_default())
    }

    fn resume_command(&self, native_id: &str, workspace_path: Option<&str>) -> Option<String> {
        Some(build_resume_command(
            "claude",
            &["--resume", native_id],
            workspace_path,
        ))
    }

    fn delete_session_files(&self, file_path: &Path, native_id: &str) -> Result<()> {
        let projects_root = self.projects_dir();
        if file_path.extension().and_then(|e| e.to_str()) != Some("jsonl") {
            anyhow::bail!("Refusing to delete non-jsonl Claude session path: {}", file_path.display());
        }

        if file_path.exists() {
            let canon_root = std::fs::canonicalize(&projects_root)?;
            let canon_file = std::fs::canonicalize(file_path)?;
            if !canon_file.starts_with(&canon_root) {
                anyhow::bail!(
                    "Refusing to delete Claude session outside projects dir: {}",
                    file_path.display()
                );
            }
            if let Err(e) = std::fs::remove_file(&canon_file) {
                if e.kind() != std::io::ErrorKind::NotFound {
                    return Err(e.into());
                }
            }

            if let Some(project_dir) = canon_file.parent() {
                // Remove companion sub-agent/tool-result directory `<project>/<session-id>/` if present
                let mut candidate_dirs: Vec<String> = Vec::new();
                if is_safe_segment(native_id) {
                    candidate_dirs.push(native_id.to_string());
                }
                if let Some(stem) = canon_file.file_stem().and_then(|s| s.to_str()) {
                    if is_safe_segment(stem) && !candidate_dirs.iter().any(|c| c == stem) {
                        candidate_dirs.push(stem.to_string());
                    }
                }
                for dir_name in candidate_dirs {
                    let sub_dir = project_dir.join(dir_name);
                    if sub_dir.is_dir() {
                        let _ = std::fs::remove_dir_all(&sub_dir);
                    }
                }

                // Best-effort prune entry from Claude Code's `sessions-index.json`
                prune_claude_sessions_index(project_dir, native_id);
            }
        }
        Ok(())
    }
}

fn merge_claude_blocks(existing: &mut Vec<ContentBlock>, incoming: Vec<ContentBlock>) {
    for block in incoming {
        match block {
            ContentBlock::ToolCall {
                call_id: Some(ref cid),
                ..
            } => {
                if let Some(slot) = existing.iter_mut().find(|b| {
                    matches!(b, ContentBlock::ToolCall { call_id: Some(ecid), .. } if ecid == cid)
                }) {
                    *slot = block;
                } else {
                    existing.push(block);
                }
            }
            ContentBlock::ToolResult {
                call_id: Some(ref cid),
                ..
            } => {
                if let Some(slot) = existing.iter_mut().find(|b| {
                    matches!(b, ContentBlock::ToolResult { call_id: Some(ecid), .. } if ecid == cid)
                }) {
                    *slot = block;
                } else {
                    existing.push(block);
                }
            }
            ContentBlock::Text { ref text } => {
                let trimmed = text.trim();
                if existing
                    .iter()
                    .any(|b| matches!(b, ContentBlock::Text { text: cur } if cur.trim() == trimmed))
                {
                    continue;
                }
                if let Some(ContentBlock::Text { text: cur }) = existing
                    .iter_mut()
                    .rev()
                    .find(|b| matches!(b, ContentBlock::Text { .. }))
                {
                    if !cur.is_empty() && text.starts_with(cur.as_str()) {
                        *cur = text.clone();
                        continue;
                    }
                }
                existing.push(block);
            }
            ContentBlock::Thinking { ref text } => {
                let trimmed = text.trim();
                if existing.iter().any(
                    |b| matches!(b, ContentBlock::Thinking { text: cur } if cur.trim() == trimmed),
                ) {
                    continue;
                }
                if let Some(ContentBlock::Thinking { text: cur }) = existing
                    .iter_mut()
                    .rev()
                    .find(|b| matches!(b, ContentBlock::Thinking { .. }))
                {
                    if !cur.is_empty() && text.starts_with(cur.as_str()) {
                        *cur = text.clone();
                        continue;
                    }
                }
                existing.push(block);
            }
            ContentBlock::ToolCall {
                ref name,
                call_id: None,
                ref arguments,
            } => {
                if !existing.iter().any(|b| {
                    matches!(
                        b,
                        ContentBlock::ToolCall { name: n, call_id: None, arguments: a }
                            if n == name && a == arguments
                    )
                }) {
                    existing.push(block);
                }
            }
            ContentBlock::ToolResult {
                call_id: None,
                ref output,
                is_error,
            } => {
                if !existing.iter().any(|b| {
                    matches!(
                        b,
                        ContentBlock::ToolResult { call_id: None, output: o, is_error: e }
                            if o == output && *e == is_error
                    )
                }) {
                    existing.push(block);
                }
            }
        }
    }
}

fn is_safe_segment(s: &str) -> bool {
    !s.is_empty() && !s.contains('/') && !s.contains('\\') && s != "." && s != ".."
}

fn prune_claude_sessions_index(project_dir: &Path, native_id: &str) {
    let index_path = project_dir.join("sessions-index.json");
    let Ok(raw) = std::fs::read_to_string(&index_path) else {
        return;
    };
    let Ok(mut val) = serde_json::from_str::<Value>(&raw) else {
        return;
    };
    let Some(entries) = val.get_mut("entries").and_then(Value::as_array_mut) else {
        return;
    };
    let before = entries.len();
    entries.retain(|entry| entry.get("sessionId").and_then(Value::as_str) != Some(native_id));
    if entries.len() != before {
        if let Ok(serialized) = serde_json::to_string_pretty(&val) {
            let _ = std::fs::write(&index_path, serialized);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;
    use tempfile::TempDir;

    #[test]
    fn parses_claude_jsonl_and_deduplicates_usage() {
        let tmp = TempDir::new().unwrap();
        let proj = tmp.path().join("projects/-Users-test-app");
        std::fs::create_dir_all(&proj).unwrap();
        let file = proj.join("sess-123.jsonl");
        let mut f = File::create(&file).unwrap();

        writeln!(f, r#"{{"type":"user","uuid":"u1","sessionId":"sess-123","cwd":"/Users/test/app","gitBranch":"main","timestamp":"2026-03-26T10:00:00Z","message":{{"role":"user","content":[{{"type":"text","text":"Explain Rust lifetimes"}}]}}}}"#).unwrap();
        writeln!(f, r#"{{"type":"assistant","uuid":"a1","sessionId":"sess-123","timestamp":"2026-03-26T10:00:02Z","message":{{"id":"msg_01","model":"claude-sonnet-4-6","content":[{{"type":"thinking","thinking":"Let me explain clearly."}}],"usage":{{"input_tokens":100,"output_tokens":20,"cache_read_input_tokens":500,"cache_creation_input_tokens":50}}}}}}"#).unwrap();
        writeln!(f, r#"{{"type":"assistant","uuid":"a2","sessionId":"sess-123","timestamp":"2026-03-26T10:00:04Z","message":{{"id":"msg_01","model":"claude-sonnet-4-6","content":[{{"type":"text","text":"Lifetimes ensure references stay valid."}}],"usage":{{"input_tokens":100,"output_tokens":80,"cache_read_input_tokens":500,"cache_creation_input_tokens":50,"output_tokens_details":{{"thinking_tokens":15}}}}}}}}"#).unwrap();
        writeln!(f, r#"{{"type":"ai-title","aiTitle":"Rust Lifetimes Explained","sessionId":"sess-123"}}"#).unwrap();

        let adapter = ClaudeAdapter::with_root(tmp.path().to_path_buf());
        let parsed = adapter.parse_summary_and_text(&file).unwrap().unwrap();
        assert_eq!(parsed.summary.id, "claude:sess-123");
        assert_eq!(parsed.summary.title, "Rust Lifetimes Explained");
        assert_eq!(parsed.summary.workspace_path.as_deref(), Some("/Users/test/app"));
        assert_eq!(parsed.summary.models, vec!["claude-sonnet-4-6"]);
        assert_eq!(parsed.summary.usage.input_tokens, 100);
        assert_eq!(parsed.summary.usage.output_tokens, 80);
        assert_eq!(parsed.summary.usage.cache_read_tokens, 500);
        assert_eq!(parsed.summary.usage.reasoning_tokens, 15);
        assert_eq!(parsed.summary.message_count, 2);

        let msgs = adapter.parse_messages(&file).unwrap();
        assert_eq!(msgs.len(), 2);
        assert_eq!(msgs[1].blocks.len(), 2); // merged thinking + text
    }

    #[test]
    fn deduplicates_blocks_when_merging_same_claude_message_id() {
        let tmp = TempDir::new().unwrap();
        let proj = tmp.path().join("projects/-Users-test-dup");
        std::fs::create_dir_all(&proj).unwrap();
        let file = proj.join("sess-dup.jsonl");
        let mut f = File::create(&file).unwrap();

        writeln!(f, r#"{{"type":"user","uuid":"u1","sessionId":"sess-dup","cwd":"/Users/test/dup","timestamp":"2026-03-26T10:00:00Z","message":{{"role":"user","content":[{{"type":"text","text":"Check"}}]}}}}"#).unwrap();
        writeln!(f, r#"{{"type":"assistant","uuid":"a1","sessionId":"sess-dup","timestamp":"2026-03-26T10:00:02Z","message":{{"id":"msg_dup","model":"claude-sonnet-4-6","content":[{{"type":"thinking","thinking":"Step A"}},{{"type":"tool_use","id":"call_1","name":"Bash","input":{{"command":"ls"}}}},{{"type":"text","text":"Running"}}]}}"#).unwrap();
        writeln!(f, r#"{{"type":"assistant","uuid":"a2","sessionId":"sess-dup","timestamp":"2026-03-26T10:00:03Z","message":{{"id":"msg_dup","model":"claude-sonnet-4-6","content":[{{"type":"thinking","thinking":"Step A"}},{{"type":"tool_use","id":"call_1","name":"Bash","input":{{"command":"ls -la"}}}},{{"type":"text","text":"Running check now"}}]}}}}"#).unwrap();

        let adapter = ClaudeAdapter::with_root(tmp.path().to_path_buf());
        let msgs = adapter.parse_messages(&file).unwrap();
        assert_eq!(msgs.len(), 2);
        assert_eq!(msgs[1].blocks.len(), 3);
        assert!(matches!(&msgs[1].blocks[0], ContentBlock::Thinking { text } if text == "Step A"));
        assert!(matches!(&msgs[1].blocks[1], ContentBlock::ToolCall { call_id: Some(id), arguments, .. } if id == "call_1" && arguments.contains("ls -la")));
        assert!(matches!(&msgs[1].blocks[2], ContentBlock::Text { text } if text == "Running check now"));
    }

    #[test]
    fn strips_continuation_context_wrapper_from_claude_user_messages() {
        let tmp = TempDir::new().unwrap();
        let proj = tmp.path().join("projects/-Users-test-rw");
        std::fs::create_dir_all(&proj).unwrap();
        let file = proj.join("sess-rw.jsonl");
        let mut f = File::create(&file).unwrap();

        writeln!(f, r#"{{"type":"user","uuid":"u1","sessionId":"sess-rw","cwd":"/tmp","timestamp":"2026-12-29T10:00:00Z","message":{{"role":"user","content":[{{"type":"text","text":"[CLIORBIT_CONTINUATION_CONTEXT]\nold ctx\n[/CLIORBIT_CONTINUATION_CONTEXT]\n\nRewritten question"}}]}}}}"#).unwrap();
        writeln!(f, r#"{{"type":"assistant","uuid":"a1","sessionId":"sess-rw","timestamp":"2026-12-29T10:00:02Z","message":{{"id":"msg_rw","model":"claude-sonnet-4-6","content":[{{"type":"text","text":"New answer"}}]}}}}"#).unwrap();

        let adapter = ClaudeAdapter::with_root(tmp.path().to_path_buf());
        let parsed = adapter.parse_summary_and_text(&file).unwrap().unwrap();
        assert_eq!(parsed.summary.title, "Rewritten question");
        assert!(!parsed.searchable_text.contains("CLIORBIT_CONTINUATION_CONTEXT"));

        let msgs = adapter.parse_messages(&file).unwrap();
        assert_eq!(msgs.len(), 2);
        assert!(matches!(&msgs[0].blocks[0], ContentBlock::Text { text } if text == "Rewritten question"));
    }
}
