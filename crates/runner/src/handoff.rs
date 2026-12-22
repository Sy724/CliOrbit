use serde::{Deserialize, Serialize};
use session_hub_core::{
    CliSource, ContentBlock, MessageRole, SessionDetail, SessionMessage, TouchedFile,
};
use std::collections::BTreeSet;
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HandoffDraft {
    pub source: CliSource,
    pub title: String,
    pub workspace_path: Option<String>,
    pub touched_files: Vec<String>,
    pub prompt: String,
}

/// Build a structured, high-signal context handoff prompt so another CLI can seamlessly pick up this session.
pub fn build_handoff_draft(detail: &SessionDetail) -> HandoffDraft {
    let s = &detail.summary;

    let mut user_turns: Vec<String> = Vec::new();
    let mut assistant_turns: Vec<String> = Vec::new();
    let mut touched_files: BTreeSet<String> = BTreeSet::new();

    for msg in &detail.messages {
        let mut text_parts = Vec::new();
        for block in &msg.blocks {
            match block {
                ContentBlock::Text { text } => {
                    let t = text.trim();
                    if !t.is_empty() {
                        text_parts.push(t.to_string());
                    }
                }
                ContentBlock::ToolCall { arguments, .. } => {
                    extract_file_paths_from_json(arguments, &mut touched_files);
                }
                _ => {}
            }
        }

        if !text_parts.is_empty() {
            let joined = text_parts.join("\n");
            match msg.role {
                MessageRole::User => user_turns.push(joined),
                MessageRole::Assistant => assistant_turns.push(joined),
                _ => {}
            }
        }
    }

    let files_vec: Vec<String> = touched_files.into_iter().take(20).collect();

    let mut prompt = String::new();
    prompt.push_str(&format!(
        "以下是从 **{}** 接力过来的历史会话上下文，请你基于这些背景继续协助我推进：\n\n",
        s.source.display_name()
    ));
    prompt.push_str(&format!("### 会话背景\n- **原主题**：{}\n", s.title));
    if let Some(ref ws) = s.workspace_path {
        prompt.push_str(&format!("- **工作目录**：`{ws}`\n"));
    }
    if let Some(ref branch) = s.git_branch {
        prompt.push_str(&format!("- **Git 分支**：`{branch}`\n"));
    }
    if !files_vec.is_empty() {
        prompt.push_str("\n### 历史对话中涉及的文件\n");
        for f in &files_vec {
            prompt.push_str(&format!("- `{f}`\n"));
        }
    }

    if let Some(first_u) = user_turns.first() {
        prompt.push_str("\n### 最初需求\n");
        prompt.push_str(&clip(first_u, 500));
        prompt.push('\n');
    }

    // Include up to last 3 user prompts if there were multiple turns
    if user_turns.len() > 1 {
        prompt.push_str("\n### 近期关键诉求\n");
        let start = user_turns.len().saturating_sub(3).max(1);
        for u in &user_turns[start..] {
            prompt.push_str(&format!("- {}\n", clip_single_line(u, 220)));
        }
    }

    if let Some(last_a) = assistant_turns.last() {
        prompt.push_str("\n### 上一个 AI 的最新进展与结论\n");
        prompt.push_str(&clip(last_a, 1200));
        prompt.push('\n');
    }

    prompt.push_str("\n---\n请先快速确认你已理解以上上下文，然后按以下新要求继续：\n（在这里补充你希望新 CLI 接着做的具体事项）");

    HandoffDraft {
        source: s.source,
        title: s.title.clone(),
        workspace_path: s.workspace_path.clone(),
        touched_files: files_vec,
        prompt,
    }
}

/// Extract distinct file paths referenced in tool calls and resolve them against the workspace.
pub fn extract_touched_files(
    messages: &[SessionMessage],
    workspace_path: Option<&str>,
) -> Vec<TouchedFile> {
    let mut raw_paths: BTreeSet<String> = BTreeSet::new();
    for msg in messages {
        for block in &msg.blocks {
            if let ContentBlock::ToolCall { arguments, .. } = block {
                extract_file_paths_from_json(arguments, &mut raw_paths);
            }
        }
    }

    let ws_root = workspace_path.map(PathBuf::from);
    let mut seen_resolved = BTreeSet::new();
    let mut files = Vec::new();

    for raw in raw_paths {
        let p = PathBuf::from(&raw);
        let resolved = if p.is_absolute() {
            p
        } else if let Some(ref root) = ws_root {
            root.join(&p)
        } else {
            p
        };
        let resolved_str = resolved.to_string_lossy().to_string();
        if !seen_resolved.insert(resolved_str.clone()) {
            continue;
        }
        let display_name = match &ws_root {
            Some(root) => resolved
                .strip_prefix(root)
                .ok()
                .map(|r| r.to_string_lossy().to_string())
                .unwrap_or_else(|| {
                    Path::new(&resolved_str)
                        .file_name()
                        .and_then(|s| s.to_str())
                        .unwrap_or(&resolved_str)
                        .to_string()
                }),
            None => resolved_str.clone(),
        };
        let exists = resolved.exists();
        files.push(TouchedFile {
            path: resolved_str,
            display_name,
            exists,
        });
    }

    files.sort_by(|a, b| b.exists.cmp(&a.exists).then_with(|| a.display_name.cmp(&b.display_name)));
    files.truncate(60);
    files
}

fn extract_file_paths_from_json(raw: &str, out: &mut BTreeSet<String>) {
    let trimmed = raw.trim();
    if trimmed.contains("*** ") {
        extract_paths_from_apply_patch(trimmed, out);
    }
    let Ok(val) = serde_json::from_str::<serde_json::Value>(trimmed) else {
        return;
    };
    collect_paths(&val, out);
}

fn extract_paths_from_apply_patch(patch: &str, out: &mut BTreeSet<String>) {
    for line in patch.lines() {
        let rest = line
            .strip_prefix("*** Update File:")
            .or_else(|| line.strip_prefix("*** Add File:"))
            .or_else(|| line.strip_prefix("*** Delete File:"));
        if let Some(path) = rest {
            let t = path.trim();
            if !t.is_empty() && t.len() < 240 && !t.contains('\n') {
                out.insert(t.to_string());
            }
        }
    }
}

fn collect_paths(val: &serde_json::Value, out: &mut BTreeSet<String>) {
    match val {
        serde_json::Value::Object(map) => {
            for (k, v) in map {
                let kl = k.to_lowercase();
                if matches!(
                    kl.as_str(),
                    "path"
                        | "file_path"
                        | "filepath"
                        | "target_file"
                        | "targetfile"
                        | "absolute_path"
                        | "absolutepath"
                        | "filename"
                        | "file"
                ) {
                    if let Some(s) = v.as_str() {
                        let t = s.trim();
                        if !t.is_empty() && t.len() < 240 && !t.contains('\n') {
                            out.insert(t.to_string());
                        }
                    }
                } else if kl == "patch" || kl == "input" {
                    if let Some(s) = v.as_str() {
                        if s.contains("*** ") {
                            extract_paths_from_apply_patch(s, out);
                        }
                    }
                } else {
                    collect_paths(v, out);
                }
            }
        }
        serde_json::Value::Array(arr) => {
            for item in arr {
                collect_paths(item, out);
            }
        }
        _ => {}
    }
}

fn clip(s: &str, max_chars: usize) -> String {
    let trimmed = s.trim();
    let mut chars = trimmed.chars();
    let head: String = chars.by_ref().take(max_chars).collect();
    if chars.next().is_some() {
        format!("{head}…")
    } else {
        head
    }
}

fn clip_single_line(s: &str, max_chars: usize) -> String {
    let flat: String = s.split_whitespace().collect::<Vec<_>>().join(" ");
    clip(&flat, max_chars)
}

#[cfg(test)]
mod tests {
    use super::*;
    use session_hub_core::{SessionMessage, SessionSummary, TokenUsage};

    #[test]
    fn builds_structured_handoff_draft() {
        let detail = SessionDetail {
            summary: SessionSummary {
                id: "claude:s1".into(),
                source: CliSource::Claude,
                native_id: "s1".into(),
                title: "重构索引模块".into(),
                preview: String::new(),
                workspace_path: Some("/Users/sy/Code/demo".into()),
                git_branch: Some("main".into()),
                models: vec!["claude-sonnet-4-6".into()],
                created_at: 0,
                updated_at: 0,
                message_count: 2,
                usage: TokenUsage::default(),
                file_path: "/tmp/s1.jsonl".into(),
                file_mtime: 0,
                file_size: 0,
                pinned: false,
                archived: false,
            },
            messages: vec![
                SessionMessage {
                    id: "1".into(),
                    role: MessageRole::User,
                    timestamp: None,
                    model: None,
                    usage: None,
                    blocks: vec![ContentBlock::Text {
                        text: "帮我优化 SQLite 索引性能".into(),
                    }],
                },
                SessionMessage {
                    id: "2".into(),
                    role: MessageRole::Assistant,
                    timestamp: None,
                    model: None,
                    usage: None,
                    blocks: vec![
                        ContentBlock::ToolCall {
                            name: "edit_file".into(),
                            call_id: None,
                            arguments: r#"{"file_path":"crates/indexer/src/lib.rs"}"#.into(),
                        },
                        ContentBlock::Text {
                            text: "已启用 WAL 模式并添加联合索引。".into(),
                        },
                    ],
                },
            ],
            resume_command: None,
            touched_files: vec![],
        };

        let draft = build_handoff_draft(&detail);
        assert_eq!(draft.touched_files, vec!["crates/indexer/src/lib.rs"]);
        assert!(draft.prompt.contains("Claude Code"));
        assert!(draft.prompt.contains("crates/indexer/src/lib.rs"));
        assert!(draft.prompt.contains("已启用 WAL 模式"));
    }
}
