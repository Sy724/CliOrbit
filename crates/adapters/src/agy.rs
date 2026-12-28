use crate::build_resume_command;
use anyhow::Result;
use rusqlite::{Connection, OpenFlags};
use serde_json::Value;
use session_hub_core::adapter::{file_stat, parse_timestamp_ms, truncate_text, ParsedSession};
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
pub struct AgyAdapter {
    root_dir: PathBuf,
    extra_roots: Vec<PathBuf>,
}

impl Default for AgyAdapter {
    fn default() -> Self {
        let home = dirs::home_dir().unwrap_or_else(|| PathBuf::from("."));
        let root_dir = home.join(".gemini/antigravity");
        let cli_dir = home.join(".gemini/antigravity-cli");
        Self {
            root_dir,
            extra_roots: vec![cli_dir],
        }
    }
}

#[derive(Debug, Default, Clone)]
struct AgyDbMeta {
    title: Option<String>,
    preview: Option<String>,
    workspace_path: Option<String>,
}

impl AgyAdapter {
    pub fn with_root(root_dir: PathBuf) -> Self {
        Self {
            root_dir,
            extra_roots: Vec::new(),
        }
    }

    pub fn with_roots(root_dir: PathBuf, extra_roots: Vec<PathBuf>) -> Self {
        Self {
            root_dir,
            extra_roots,
        }
    }

    fn all_roots(&self) -> Vec<&Path> {
        let mut out: Vec<&Path> = vec![self.root_dir.as_path()];
        for r in &self.extra_roots {
            if !out.contains(&r.as_path()) {
                out.push(r.as_path());
            }
        }
        out
    }

    fn root_from_transcript_path(file_path: &Path) -> Option<&Path> {
        // Expected: <root>/brain/<conversation-id>/.system_generated/logs/transcript.jsonl
        file_path
            .parent() // logs
            .and_then(Path::parent) // .system_generated
            .and_then(Path::parent) // <conversation-id>
            .and_then(Path::parent) // brain
            .and_then(Path::parent) // <root>
    }

    fn conversation_id_from_path(file_path: &Path) -> String {
        // Expected: .../brain/<conversation-id>/.system_generated/logs/transcript.jsonl
        file_path
            .parent() // logs
            .and_then(Path::parent) // .system_generated
            .and_then(Path::parent) // <conversation-id>
            .and_then(Path::file_name)
            .and_then(|s| s.to_str())
            .unwrap_or("unknown")
            .to_string()
    }

    fn load_db_meta(&self, file_path: &Path, conversation_id: &str) -> AgyDbMeta {
        let mut candidate_roots: Vec<&Path> = Vec::new();
        if let Some(owner) = Self::root_from_transcript_path(file_path) {
            candidate_roots.push(owner);
        }
        for r in self.all_roots() {
            if !candidate_roots.contains(&r) {
                candidate_roots.push(r);
            }
        }

        for root in candidate_roots {
            let db_path = root.join("conversation_summaries.db");
            if !db_path.exists() {
                continue;
            }
            let Ok(conn) = Connection::open_with_flags(
                &db_path,
                OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
            ) else {
                continue;
            };

            let Ok(mut stmt) = conn.prepare(
                "SELECT title, preview, workspace_uris FROM conversation_summaries WHERE conversation_id = ?1 LIMIT 1",
            ) else {
                continue;
            };

            if let Ok((title, preview, workspace_uris)) =
                stmt.query_row([conversation_id], |row| {
                    Ok((
                        row.get::<_, String>(0).ok(),
                        row.get::<_, String>(1).ok(),
                        row.get::<_, String>(2).ok(),
                    ))
                })
            {
                return AgyDbMeta {
                    title: title.filter(|s| !s.trim().is_empty()),
                    preview: preview.filter(|s| !s.trim().is_empty()),
                    workspace_path: workspace_uris
                        .and_then(|raw| parse_first_workspace_uri(&raw)),
                };
            }
        }

        AgyDbMeta::default()
    }

    fn preload_db_meta(&self) -> HashMap<String, AgyDbMeta> {
        let mut map: HashMap<String, AgyDbMeta> = HashMap::new();
        for root in self.all_roots() {
            let db_path = root.join("conversation_summaries.db");
            if !db_path.exists() {
                continue;
            }
            let Ok(conn) = Connection::open_with_flags(
                &db_path,
                OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
            ) else {
                continue;
            };
            let Ok(mut stmt) = conn.prepare(
                "SELECT conversation_id, title, preview, workspace_uris FROM conversation_summaries",
            ) else {
                continue;
            };
            let Ok(rows) = stmt.query_map([], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, Option<String>>(1).ok().flatten(),
                    row.get::<_, Option<String>>(2).ok().flatten(),
                    row.get::<_, Option<String>>(3).ok().flatten(),
                ))
            }) else {
                continue;
            };
            for row in rows.flatten() {
                map.entry(row.0).or_insert_with(|| AgyDbMeta {
                    title: row.1.filter(|s| !s.trim().is_empty()),
                    preview: row.2.filter(|s| !s.trim().is_empty()),
                    workspace_path: row.3.and_then(|raw| parse_first_workspace_uri(&raw)),
                });
            }
        }
        map
    }

    fn parse_internal(
        &self,
        file_path: &Path,
        include_messages: bool,
        preloaded_meta: Option<&HashMap<String, AgyDbMeta>>,
    ) -> Result<Option<(ParsedSession, Vec<SessionMessage>)>> {
        let (file_mtime, file_size) = file_stat(file_path)?;

        // When reading full message bodies, prefer transcript_full.jsonl if present alongside transcript.jsonl
        let read_path = if include_messages {
            let full_sibling = file_path.with_file_name("transcript_full.jsonl");
            if full_sibling.exists() {
                full_sibling
            } else {
                file_path.to_path_buf()
            }
        } else {
            file_path.to_path_buf()
        };

        let file = File::open(&read_path)?;
        let reader = BufReader::new(file);

        let native_id = Self::conversation_id_from_path(file_path);
        let mut models = BTreeSet::new();
        let mut created_at: Option<i64> = None;
        let mut updated_at: Option<i64> = None;
        let mut first_user_text: Option<String> = None;
        let mut searchable_chunks: Vec<String> = Vec::new();
        let mut turn_usages: Vec<TurnUsageRecord> = Vec::new();
        let mut turn_usage_index_by_key: HashMap<String, usize> = HashMap::new();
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

            let ts = val
                .get("created_at")
                .and_then(Value::as_str)
                .and_then(parse_timestamp_ms);
            if let Some(t) = ts {
                created_at = Some(created_at.map_or(t, |cur| cur.min(t)));
                updated_at = Some(updated_at.map_or(t, |cur| cur.max(t)));
            }

            let step_type = val.get("type").and_then(Value::as_str).unwrap_or("");
            let step_idx = val
                .get("step_index")
                .and_then(Value::as_i64)
                .map(|i| i.to_string())
                .unwrap_or_else(|| line_idx.to_string());

            match step_type {
                "USER_INPUT" => {
                    let raw_content = val
                        .get("content")
                        .and_then(Value::as_str)
                        .unwrap_or("");
                    let content = clean_agy_user_content(raw_content);
                    if content.is_empty() {
                        continue;
                    }
                    if first_user_text.is_none() {
                        first_user_text = Some(content.clone());
                    }
                    searchable_chunks.push(content.clone());
                    let msg_id = format!("agy-u-{step_idx}");
                    if let Some(&existing_idx) = msg_index_by_id.get(&msg_id) {
                        if include_messages {
                            messages[existing_idx] = SessionMessage {
                                id: msg_id,
                                role: MessageRole::User,
                                timestamp: ts,
                                model: None,
                                usage: None,
                                blocks: vec![ContentBlock::Text { text: content }],
                            };
                        }
                    } else {
                        message_count += 1;
                        if include_messages {
                            let idx = messages.len();
                            msg_index_by_id.insert(msg_id.clone(), idx);
                            messages.push(SessionMessage {
                                id: msg_id,
                                role: MessageRole::User,
                                timestamp: ts,
                                model: None,
                                usage: None,
                                blocks: vec![ContentBlock::Text { text: content }],
                            });
                        } else {
                            msg_index_by_id.insert(msg_id, 0);
                        }
                    }
                }
                "PLANNER_RESPONSE" => {
                    let model = val
                        .get("model")
                        .and_then(Value::as_str)
                        .filter(|s| !s.is_empty())
                        .map(|s| s.to_string());
                    if let Some(ref m) = model {
                        models.insert(m.clone());
                    }

                    let turn_usage = TokenUsage {
                        input_tokens: val
                            .get("input_tokens")
                            .and_then(Value::as_u64)
                            .unwrap_or(0),
                        output_tokens: val
                            .get("output_tokens")
                            .and_then(Value::as_u64)
                            .unwrap_or(0),
                        cache_read_tokens: val
                            .get("cache_read_tokens")
                            .and_then(Value::as_u64)
                            .unwrap_or(0),
                        cache_write_tokens: 0,
                        reasoning_tokens: 0,
                    };
                    if !turn_usage.is_zero() {
                        let turn_key = format!("agy-step-{step_idx}");
                        let record = TurnUsageRecord {
                            turn_key: turn_key.clone(),
                            timestamp: ts.unwrap_or(file_mtime),
                            model: model.clone(),
                            usage: turn_usage.clone(),
                        };
                        if let Some(&u_idx) = turn_usage_index_by_key.get(&turn_key) {
                            turn_usages[u_idx] = record;
                        } else {
                            turn_usage_index_by_key.insert(turn_key, turn_usages.len());
                            turn_usages.push(record);
                        }
                    }

                    let mut blocks = Vec::new();
                    if let Some(thinking) = val.get("thinking").and_then(Value::as_str) {
                        if !thinking.trim().is_empty() {
                            blocks.push(ContentBlock::Thinking {
                                text: thinking.to_string(),
                            });
                        }
                    }
                    if let Some(content) = val.get("content").and_then(Value::as_str) {
                        if !content.trim().is_empty() {
                            searchable_chunks.push(content.to_string());
                            blocks.push(ContentBlock::Text {
                                text: content.to_string(),
                            });
                        }
                    }
                    if let Some(calls) = val.get("tool_calls").and_then(Value::as_array) {
                        for call in calls {
                            let name = call
                                .get("name")
                                .and_then(Value::as_str)
                                .unwrap_or("tool")
                                .to_string();
                            let arguments = call
                                .get("args")
                                .map(|v| serde_json::to_string_pretty(v).unwrap_or_default())
                                .unwrap_or_default();
                            blocks.push(ContentBlock::ToolCall {
                                name,
                                call_id: None,
                                arguments,
                            });
                        }
                    }

                    if !blocks.is_empty() {
                        let msg_id = format!("agy-a-{step_idx}");
                        if let Some(&existing_idx) = msg_index_by_id.get(&msg_id) {
                            if include_messages {
                                let effective_usage = if !turn_usage.is_zero() {
                                    Some(turn_usage)
                                } else {
                                    messages[existing_idx].usage.clone()
                                };
                                messages[existing_idx] = SessionMessage {
                                    id: msg_id,
                                    role: MessageRole::Assistant,
                                    timestamp: ts,
                                    model,
                                    usage: effective_usage,
                                    blocks,
                                };
                            }
                        } else {
                            message_count += 1;
                            if include_messages {
                                let idx = messages.len();
                                msg_index_by_id.insert(msg_id.clone(), idx);
                                messages.push(SessionMessage {
                                    id: msg_id,
                                    role: MessageRole::Assistant,
                                    timestamp: ts,
                                    model,
                                    usage: if turn_usage.is_zero() {
                                        None
                                    } else {
                                        Some(turn_usage)
                                    },
                                    blocks,
                                });
                            } else {
                                msg_index_by_id.insert(msg_id, 0);
                            }
                        }
                    }
                }
                "GENERIC" if include_messages => {
                    let content = val
                        .get("content")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string();
                    if !content.trim().is_empty() {
                        let exit_code = val.get("exit_code").and_then(Value::as_i64).unwrap_or(0);
                        let msg_id = format!("agy-t-{step_idx}");
                        let new_msg = SessionMessage {
                            id: msg_id.clone(),
                            role: MessageRole::Tool,
                            timestamp: ts,
                            model: None,
                            usage: None,
                            blocks: vec![ContentBlock::ToolResult {
                                call_id: None,
                                output: content,
                                is_error: exit_code != 0,
                            }],
                        };
                        if let Some(&existing_idx) = msg_index_by_id.get(&msg_id) {
                            messages[existing_idx] = new_msg;
                        } else {
                            let idx = messages.len();
                            msg_index_by_id.insert(msg_id, idx);
                            messages.push(new_msg);
                        }
                    }
                }
                _ => {}
            }
        }

        let mut total_usage = TokenUsage::default();
        for rec in &turn_usages {
            total_usage.add_assign(&rec.usage);
        }

        if message_count == 0 {
            return Ok(None);
        }

        let db_meta = match preloaded_meta {
            Some(map) => map.get(&native_id).cloned().unwrap_or_default(),
            None => self.load_db_meta(file_path, &native_id),
        };
        let title = db_meta
            .title
            .map(|t| truncate_text(&t, 72))
            .or_else(|| first_user_text.as_deref().map(|t| truncate_text(t, 72)))
            .unwrap_or_else(|| format!("Antigravity {}", &native_id[..native_id.len().min(8)]));
        let preview = db_meta
            .preview
            .map(|p| truncate_text(&p, 160))
            .or_else(|| first_user_text.as_deref().map(|t| truncate_text(t, 160)))
            .unwrap_or_default();

        let summary = SessionSummary {
            id: format!("agy:{native_id}"),
            source: CliSource::Agy,
            native_id,
            title,
            preview,
            workspace_path: db_meta.workspace_path,
            git_branch: None,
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

        Ok(Some((
            ParsedSession {
                summary,
                searchable_text: searchable_chunks.join("\n"),
                turn_usages,
                forked_from_id: None,
            },
            messages,
        )))
    }
}

fn clean_agy_user_content(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return String::new();
    }

    // Desktop Antigravity wraps user messages in <USER_REQUEST>...</USER_REQUEST>
    // followed by <ADDITIONAL_METADATA> and <USER_SETTINGS_CHANGE> blocks.
    let mut cleaned = if let Some(start) = trimmed.find("<USER_REQUEST>") {
        let after_start = &trimmed[start + "<USER_REQUEST>".len()..];
        if let Some(end) = after_start.find("</USER_REQUEST>") {
            after_start[..end].trim().to_string()
        } else {
            after_start.trim().to_string()
        }
    } else {
        let mut s = trimmed.to_string();
        for tag in ["ADDITIONAL_METADATA", "USER_SETTINGS_CHANGE"] {
            let open = format!("<{tag}>");
            let close = format!("</{tag}>");
            while let Some(idx) = s.find(&open) {
                if let Some(rel_e) = s[idx..].find(&close) {
                    s.replace_range(idx..idx + rel_e + close.len(), "");
                } else {
                    s.truncate(idx);
                    break;
                }
            }
        }
        s.trim().to_string()
    };

    // Strip internal CliOrbit desktop->CLI continuation context wrapper so only the user's real prompt is shown
    const CTX_OPEN: &str = "[CLIORBIT_CONTINUATION_CONTEXT]";
    const CTX_CLOSE: &str = "[/CLIORBIT_CONTINUATION_CONTEXT]";
    if let Some(start) = cleaned.find(CTX_OPEN) {
        if let Some(rel_end) = cleaned[start..].find(CTX_CLOSE) {
            cleaned.replace_range(start..start + rel_end + CTX_CLOSE.len(), "");
            cleaned = cleaned.trim().to_string();
        }
    }

    // Also clean legacy automatic continuation wrapper
    const LEGACY_MARKER: &str = "请基于以上历史对话上下文，直接处理以下最新消息：";
    if cleaned.contains("以下是从 **Antigravity** 接力过来的历史会话上下文") {
        if let Some(idx) = cleaned.find(LEGACY_MARKER) {
            let tail = cleaned[idx + LEGACY_MARKER.len()..].trim();
            if !tail.is_empty() {
                cleaned = tail.to_string();
            }
        }
    }

    cleaned
}

fn parse_first_workspace_uri(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    // workspace_uris may be a JSON array like ["file:///Users/sy/Code/MiHome"] or comma-separated
    let first = if trimmed.starts_with('[') {
        serde_json::from_str::<Vec<String>>(trimmed)
            .ok()
            .and_then(|v| v.into_iter().next())
    } else {
        trimmed.split(',').next().map(|s| s.trim().to_string())
    }?;

    let stripped = first
        .strip_prefix("file://localhost/")
        .map(|rest| format!("/{rest}"))
        .or_else(|| first.strip_prefix("file://").map(|s| s.to_string()))
        .unwrap_or(first);

    let decoded = percent_encoding::percent_decode_str(stripped.trim())
        .decode_utf8_lossy()
        .into_owned();
    if decoded.is_empty() {
        return None;
    }

    // Handle Windows drive URIs like `/C:/Users/Alice/project` -> `C:/Users/Alice/project`
    let bytes = decoded.as_bytes();
    let normalized = if bytes.len() >= 3
        && bytes[0] == b'/'
        && bytes[1].is_ascii_alphabetic()
        && bytes[2] == b':'
    {
        &decoded[1..]
    } else {
        decoded.as_str()
    };

    #[cfg(windows)]
    {
        Some(normalized.replace('/', "\\"))
    }
    #[cfg(not(windows))]
    {
        Some(normalized.to_string())
    }
}

impl CliAdapter for AgyAdapter {
    fn source(&self) -> CliSource {
        CliSource::Agy
    }

    fn display_name(&self) -> &'static str {
        "Antigravity"
    }

    fn binary_name(&self) -> &'static str {
        "agy"
    }

    fn data_dir(&self) -> PathBuf {
        self.root_dir.clone()
    }

    fn extra_data_dirs(&self) -> Vec<PathBuf> {
        self.extra_roots.clone()
    }

    fn discover_session_files(&self) -> Result<Vec<PathBuf>> {
        let mut files = Vec::new();
        for root in self.all_roots() {
            let brain = root.join("brain");
            if !brain.exists() {
                continue;
            }
            for entry in WalkDir::new(brain).max_depth(4).into_iter().flatten() {
                let path = entry.path();
                if path.is_file()
                    && path.file_name().and_then(|n| n.to_str()) == Some("transcript.jsonl")
                {
                    files.push(path.to_path_buf());
                }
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
        let meta_map = self.preload_db_meta();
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
            "agy",
            &["--resume", native_id],
            workspace_path,
        ))
    }

    fn delete_session_files(&self, file_path: &Path, native_id: &str) -> Result<()> {
        let expected_name = file_path.file_name().and_then(|s| s.to_str());
        if expected_name != Some("transcript.jsonl") {
            anyhow::bail!(
                "Refusing to delete unexpected Antigravity session path: {}",
                file_path.display()
            );
        }

        // Expected: <root>/brain/<conversation-id>/.system_generated/logs/transcript.jsonl
        let conv_dir = file_path
            .parent() // logs
            .and_then(Path::parent) // .system_generated
            .and_then(Path::parent); // <conversation-id>
        let owner_root = Self::root_from_transcript_path(file_path);

        let (Some(conv_dir), Some(owner_root)) = (conv_dir, owner_root) else {
            anyhow::bail!(
                "Invalid Antigravity session directory layout: {}",
                file_path.display()
            );
        };

        let allowed = self.all_roots().iter().any(|root| {
            match (std::fs::canonicalize(root), std::fs::canonicalize(owner_root)) {
                (Ok(a), Ok(b)) => a == b,
                _ => *root == owner_root,
            }
        });
        if !allowed {
            anyhow::bail!(
                "Refusing to delete Antigravity session outside known data dirs: {}",
                file_path.display()
            );
        }

        if conv_dir.exists() {
            let canon_brain = std::fs::canonicalize(owner_root.join("brain"))?;
            let canon_conv = std::fs::canonicalize(conv_dir)?;
            if !canon_conv.starts_with(&canon_brain) || canon_conv == canon_brain {
                anyhow::bail!(
                    "Refusing to delete Antigravity directory outside brain root: {}",
                    conv_dir.display()
                );
            }
            if let Err(e) = std::fs::remove_dir_all(&canon_conv) {
                if e.kind() != std::io::ErrorKind::NotFound {
                    return Err(e.into());
                }
            }
        }

        // Best-effort cleanup of sibling conversation DB & annotation files
        let conv_id = if !native_id.is_empty()
            && !native_id.contains('/')
            && !native_id.contains('\\')
            && native_id != "."
            && native_id != ".."
        {
            native_id.to_string()
        } else {
            Self::conversation_id_from_path(file_path)
        };
        if !conv_id.is_empty()
            && conv_id != "unknown"
            && !conv_id.contains('/')
            && !conv_id.contains('\\')
            && conv_id != "."
            && conv_id != ".."
        {
            let conv_db_dir = owner_root.join("conversations");
            for suffix in [".db", ".db-wal", ".db-shm"] {
                let p = conv_db_dir.join(format!("{conv_id}{suffix}"));
                if p.is_file() {
                    let _ = std::fs::remove_file(&p);
                }
            }
            let ann = owner_root.join("annotations").join(format!("{conv_id}.pbtxt"));
            if ann.is_file() {
                let _ = std::fs::remove_file(&ann);
            }
        }

        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;
    use tempfile::TempDir;

    #[test]
    fn parses_agy_transcript_jsonl() {
        let tmp = TempDir::new().unwrap();
        let logs = tmp
            .path()
            .join("brain/conv-999/.system_generated/logs");
        std::fs::create_dir_all(&logs).unwrap();
        let file = logs.join("transcript.jsonl");
        let mut f = File::create(&file).unwrap();

        writeln!(f, r#"{{"step_index":0,"type":"USER_INPUT","created_at":"2026-12-18T11:22:36Z","content":"Build a session hub"}}"#).unwrap();
        writeln!(f, r#"{{"step_index":1,"type":"PLANNER_RESPONSE","created_at":"2026-12-18T11:22:40Z","model":"gemini-4","input_tokens":800,"cache_read_tokens":200,"output_tokens":150,"thinking":"Design architecture","content":"Here is the plan.","tool_calls":[{{"name":"run_command","args":{{"CommandLine":"ls"}}}}]}}"#).unwrap();
        writeln!(f, r#"{{"step_index":2,"type":"GENERIC","created_at":"2026-12-18T11:22:41Z","exit_code":0,"content":"Cargo.toml"}}"#).unwrap();

        let adapter = AgyAdapter::with_root(tmp.path().to_path_buf());
        let parsed = adapter.parse_summary_and_text(&file).unwrap().unwrap();
        assert_eq!(parsed.summary.id, "agy:conv-999");
        assert_eq!(parsed.summary.title, "Build a session hub");
        assert_eq!(parsed.summary.models, vec!["gemini-4"]);
        assert_eq!(parsed.summary.usage.input_tokens, 800);
        assert_eq!(parsed.summary.usage.cache_read_tokens, 200);
        assert_eq!(parsed.summary.usage.output_tokens, 150);

        let msgs = adapter.parse_messages(&file).unwrap();
        assert_eq!(msgs.len(), 3);
        assert_eq!(msgs[1].blocks.len(), 3); // thinking + text + tool_call
    }

    #[test]
    fn cleans_agy_user_request_xml_wrapper() {
        let raw = "<USER_REQUEST>\n帮我优化布局\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: 2026-12-19T00:14:23+08:00.\n</ADDITIONAL_METADATA>";
        assert_eq!(clean_agy_user_content(raw), "帮我优化布局");
        assert_eq!(clean_agy_user_content("plain prompt"), "plain prompt");

        let cont = "<USER_REQUEST>\n[CLIORBIT_CONTINUATION_CONTEXT]\n### 背景\n旧内容\n[/CLIORBIT_CONTINUATION_CONTEXT]\n\n继续修复对齐问题\n</USER_REQUEST>";
        assert_eq!(clean_agy_user_content(cont), "继续修复对齐问题");
    }

    #[test]
    fn discovers_sessions_across_desktop_and_cli_roots() {
        let desktop = TempDir::new().unwrap();
        let cli = TempDir::new().unwrap();

        let p1 = desktop
            .path()
            .join("brain/desk-1/.system_generated/logs");
        let p2 = cli.path().join("brain/cli-2/.system_generated/logs");
        std::fs::create_dir_all(&p1).unwrap();
        std::fs::create_dir_all(&p2).unwrap();
        File::create(p1.join("transcript.jsonl")).unwrap();
        File::create(p2.join("transcript.jsonl")).unwrap();

        let adapter = AgyAdapter::with_roots(
            desktop.path().to_path_buf(),
            vec![cli.path().to_path_buf()],
        );
        let found = adapter.discover_session_files().unwrap();
        assert_eq!(found.len(), 2);
    }

    #[test]
    fn deduplicates_repeated_agy_step_indices_and_usage() {
        let tmp = TempDir::new().unwrap();
        let logs = tmp.path().join("brain/conv-dup/.system_generated/logs");
        std::fs::create_dir_all(&logs).unwrap();
        let file = logs.join("transcript.jsonl");
        let mut f = File::create(&file).unwrap();

        writeln!(f, r#"{{"step_index":0,"type":"USER_INPUT","created_at":"2026-12-18T11:22:36Z","content":"First prompt"}}"#).unwrap();
        writeln!(f, r#"{{"step_index":0,"type":"USER_INPUT","created_at":"2026-12-18T11:22:37Z","content":"Edited prompt"}}"#).unwrap();
        writeln!(f, r#"{{"step_index":1,"type":"PLANNER_RESPONSE","created_at":"2026-12-18T11:22:40Z","model":"gemini-4","input_tokens":100,"output_tokens":20,"content":"Draft answer"}}"#).unwrap();
        writeln!(f, r#"{{"step_index":1,"type":"PLANNER_RESPONSE","created_at":"2026-12-18T11:22:42Z","model":"gemini-4","input_tokens":150,"output_tokens":40,"content":"Final answer"}}"#).unwrap();
        writeln!(f, r#"{{"step_index":2,"type":"GENERIC","created_at":"2026-12-18T11:22:43Z","exit_code":0,"content":"old output"}}"#).unwrap();
        writeln!(f, r#"{{"step_index":2,"type":"GENERIC","created_at":"2026-12-18T11:22:44Z","exit_code":0,"content":"new output"}}"#).unwrap();

        let adapter = AgyAdapter::with_root(tmp.path().to_path_buf());
        let parsed = adapter.parse_summary_and_text(&file).unwrap().unwrap();
        assert_eq!(parsed.summary.message_count, 2);
        assert_eq!(parsed.summary.usage.input_tokens, 150);
        assert_eq!(parsed.summary.usage.output_tokens, 40);

        let msgs = adapter.parse_messages(&file).unwrap();
        assert_eq!(msgs.len(), 3);
        let ids: BTreeSet<_> = msgs.iter().map(|m| m.id.as_str()).collect();
        assert_eq!(ids.len(), 3);
        assert!(matches!(&msgs[0].blocks[0], ContentBlock::Text { text } if text == "Edited prompt"));
        assert!(matches!(&msgs[1].blocks[0], ContentBlock::Text { text } if text == "Final answer"));
        assert!(matches!(&msgs[2].blocks[0], ContentBlock::ToolResult { output, .. } if output == "new output"));
    }

    #[test]
    fn parses_windows_and_unix_workspace_uris() {
        #[cfg(windows)]
        {
            assert_eq!(
                parse_first_workspace_uri(r#"["file:///C:/Users/Alice%20Smith/Code/app"]"#),
                Some(r"C:\Users\Alice Smith\Code\app".to_string())
            );
            assert_eq!(
                parse_first_workspace_uri(r#"file:///c%3A/Users/dev/%E4%B8%AD%E6%96%87"#),
                Some(r"c:\Users\dev\中文".to_string())
            );
        }
        #[cfg(not(windows))]
        {
            assert_eq!(
                parse_first_workspace_uri(r#"["file:///C:/Users/Alice%20Smith/Code/app"]"#),
                Some("C:/Users/Alice Smith/Code/app".to_string())
            );
            assert_eq!(
                parse_first_workspace_uri(r#"file:///c%3A/Users/dev/%E4%B8%AD%E6%96%87"#),
                Some("c:/Users/dev/中文".to_string())
            );
            assert_eq!(
                parse_first_workspace_uri(r#"["file:///Users/sy/Code/app"]"#),
                Some("/Users/sy/Code/app".to_string())
            );
        }
    }
}
