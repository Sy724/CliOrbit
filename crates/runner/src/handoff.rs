use serde::{Deserialize, Serialize};
use session_hub_core::{
    CliSource, ContentBlock, MessageRole, SessionDetail, SessionMessage, TouchedFile,
};
use std::collections::BTreeSet;
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HandoffDraft {
    pub session_id: String,
    pub source: CliSource,
    pub title: String,
    pub workspace_path: Option<String>,
    pub touched_files: Vec<String>,
    #[serde(default)]
    pub transcript_path: Option<String>,
    #[serde(default)]
    pub message_count: usize,
    pub prompt: String,
}

fn is_constraint_line(line: &str) -> bool {
    let trimmed = line.trim();
    if trimmed.chars().count() < 4 {
        return false;
    }
    let lower = trimmed.to_lowercase();
    const ZH_MARKERS: &[&str] = &[
        "不要",
        "不能",
        "必须",
        "务必",
        "保留",
        "兼容",
        "禁止",
        "注意",
        "只改",
        "仅改",
        "不要改",
        "严禁",
        "避免",
        "确保",
    ];
    const EN_MARKERS: &[&str] = &[
        "must ",
        "must not",
        "don't ",
        "do not ",
        "never ",
        "avoid ",
        "keep ",
        "require",
        "backward compat",
        "only modify",
        "only change",
    ];
    ZH_MARKERS.iter().any(|m| trimmed.contains(m))
        || EN_MARKERS.iter().any(|m| lower.contains(m))
}

fn extract_constraints(user_turns: &[String]) -> Vec<String> {
    let mut out = Vec::new();
    let mut seen = BTreeSet::new();
    for turn in user_turns {
        for raw_line in turn.lines() {
            let line = raw_line
                .trim()
                .trim_start_matches(['-', '*', '•'])
                .trim();
            if line.is_empty() || !is_constraint_line(line) {
                continue;
            }
            let clipped = clip_single_line(line, 180);
            if seen.insert(clipped.clone()) {
                out.push(clipped);
                if out.len() >= 10 {
                    return out;
                }
            }
        }
    }
    out
}

fn extract_latest_tool_error(messages: &[SessionMessage]) -> Option<String> {
    for msg in messages.iter().rev() {
        for block in msg.blocks.iter().rev() {
            if let ContentBlock::ToolResult {
                output,
                is_error: true,
                ..
            } = block
            {
                let trimmed = output.trim();
                if !trimmed.is_empty() {
                    return Some(clip(trimmed, 500));
                }
            }
        }
    }
    None
}

/// Build a structured, high-signal context handoff prompt without an external transcript pointer.
pub fn build_handoff_draft(detail: &SessionDetail) -> HandoffDraft {
    build_handoff_draft_with_transcript(detail, None)
}

/// Build a structured handoff prompt backed by an optional lossless local Markdown transcript pointer
/// so the receiving CLI can verify any mid-turn detail without losing semantics.
pub fn build_handoff_draft_with_transcript(
    detail: &SessionDetail,
    transcript_path: Option<&str>,
) -> HandoffDraft {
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

    let files_vec: Vec<String> = touched_files.into_iter().take(25).collect();
    let constraints = extract_constraints(&user_turns);
    let latest_error = extract_latest_tool_error(&detail.messages);
    let clean_transcript = transcript_path
        .map(str::trim)
        .filter(|p| !p.is_empty())
        .map(str::to_string);

    let mut prompt = String::new();
    if let Some(ref tp) = clean_transcript {
        prompt.push_str(&format!(
            "<attached_files>\n- {tp}\n</attached_files>\n\n"
        ));
    }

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
    if let Some(ref tp) = clean_transcript {
        prompt.push_str(&format!(
            "\n### 完整上下文原文指针\n- 完整对话记录已无损保存至：`{tp}`（共 {} 条消息）\n- 下方内容为结构化摘要；遇到任何约束细节、中间讨论或代码片段不确定时，请直接读取该原文文件或对应源码文件确认。\n",
            detail.messages.len()
        ));
    }
    if !files_vec.is_empty() {
        prompt.push_str("\n### 历史对话中涉及的文件\n");
        for f in &files_vec {
            prompt.push_str(&format!("- `{f}`\n"));
        }
    }

    if let Some(first_u) = user_turns.first() {
        prompt.push_str("\n### 最初需求\n");
        let compacted = collapse_code_fences(first_u);
        prompt.push_str(&clip(&compacted, 1000));
        prompt.push('\n');
    }

    if !constraints.is_empty() {
        prompt.push_str("\n### 关键约束与明确要求（全会话提取）\n");
        for c in &constraints {
            prompt.push_str(&format!("- {c}\n"));
        }
    }

    // Include up to last 5 user prompts if there were multiple turns
    if user_turns.len() > 1 {
        prompt.push_str("\n### 近期关键诉求\n");
        let start = user_turns.len().saturating_sub(5).max(1);
        for u in &user_turns[start..] {
            prompt.push_str(&format!("- {}\n", clip_single_line(u, 300)));
        }
    }

    if let Some(ref err) = latest_error {
        prompt.push_str(&format!("\n### 最近报错现场\n```text\n{err}\n```\n"));
    }

    if let Some(last_a) = assistant_turns.last() {
        prompt.push_str("\n### 上一个 AI 的最新进展与结论\n");
        let compacted = collapse_code_fences(last_a);
        prompt.push_str(&clip(&compacted, 2200));
        prompt.push('\n');
    }

    prompt.push_str("\n---\n请直接基于以上上下文处理以下新要求（无需复述背景）：\n（在这里补充你希望新 CLI 接着做的具体事项）");

    HandoffDraft {
        session_id: s.id.clone(),
        source: s.source,
        title: s.title.clone(),
        workspace_path: s.workspace_path.clone(),
        touched_files: files_vec,
        transcript_path: clean_transcript,
        message_count: detail.messages.len(),
        prompt,
    }
}

/// Build a bounded synthesis prompt asking an AI model to distill the full session into
/// a lossless 5-slot semantic handoff contract (no tools allowed).
pub fn build_ai_handoff_synthesis_prompt(
    detail: &SessionDetail,
    transcript_path: Option<&str>,
    locale: &str,
) -> String {
    let is_en = locale == "en";
    let mut touched_files: BTreeSet<String> = BTreeSet::new();
    let mut lines: Vec<String> = Vec::new();
    for msg in &detail.messages {
        let role = match msg.role {
            MessageRole::User => "USER",
            MessageRole::Assistant => "ASSISTANT",
            MessageRole::System => "SYSTEM",
            MessageRole::Tool => "TOOL",
        };
        let mut parts = Vec::new();
        for b in &msg.blocks {
            match b {
                ContentBlock::Text { text } => {
                    let t = text.trim();
                    if !t.is_empty() {
                        parts.push(clip(&collapse_code_fences(t), 1500));
                    }
                }
                ContentBlock::ToolCall { arguments, .. } => {
                    extract_file_paths_from_json(arguments, &mut touched_files);
                }
                ContentBlock::ToolResult {
                    output,
                    is_error: true,
                    ..
                } => {
                    let t = output.trim();
                    if !t.is_empty() {
                        parts.push(format!("[TOOL_ERROR] {}", clip(t, 400)));
                    }
                }
                _ => {}
            }
        }
        if !parts.is_empty() {
            lines.push(format!("[{role}]\n{}", parts.join("\n")));
        }
    }

    // Keep head + tail within ~26KB so the synthesis call stays fast and cheap
    let max_digest_bytes = 26_000usize;
    let joined = lines.join("\n\n");
    let digest = if joined.len() <= max_digest_bytes {
        joined
    } else {
        let head = clip_bytes(&joined, 8_000);
        let tail = clip_bytes_tail(&joined, 16_000);
        format!("{head}\n\n... (middle turns omitted from inline digest; rely on facts shown) ...\n\n{tail}")
    };

    let files_list = touched_files
        .into_iter()
        .take(25)
        .map(|f| format!("- `{f}`"))
        .collect::<Vec<_>>()
        .join("\n");

    let pointer_note = transcript_path
        .map(str::trim)
        .filter(|p| !p.is_empty())
        .map(|p| format!("Full transcript file: `{p}`\n"))
        .unwrap_or_default();

    if is_en {
        format!(
            "You are preparing a high-fidelity context handoff summary so another coding CLI can continue this session without losing critical constraints or decisions.\n\
Rules:\n\
- Do NOT call any tools or read any files. Output pure Markdown only.\n\
- Be concise, factual, and strictly grounded in the transcript below (never invent facts).\n\
- Preserve exact file paths, error messages, hard constraints (must / must not), and rejected approaches.\n\
- Structure the output with these exact 5 headings:\n\
  ### 1. Final Goal & Hard Constraints\n\
  ### 2. Confirmed Decisions & Rejected Approaches\n\
  ### 3. Current Progress & Code State\n\
  ### 4. Open Issues & Error Context\n\
  ### 5. Recommended Next Steps\n\n\
Session: {title} ({source})\n{pointer_note}\nTouched files:\n{files_list}\n\nTranscript digest:\n{digest}",
            title = detail.summary.title,
            source = detail.summary.source.display_name(),
        )
    } else {
        format!(
            "你正在为跨 CLI 任务接力生成一份高保真语义交接摘要，确保新接手的 AI 不丢失关键约束与决策。\n\
要求：\n\
- 严禁调用任何工具或读写文件，直接输出纯 Markdown 内容，不要前后寒暄。\n\
- 严格基于下方对话摘要提炼，严禁虚构不存在的改动或结论。\n\
- 完整保留关键文件路径、报错信息、硬性约束（必须/不能/不要/兼容边界）以及已排除的方案（避坑）。\n\
- 严格使用以下 5 个小节输出：\n\
  ### 1. 最终目标与硬性约束\n\
  ### 2. 已达成决策与已排除方案\n\
  ### 3. 当前进展与代码现场\n\
  ### 4. 未解决问题与报错现场\n\
  ### 5. 建议下一步\n\n\
原会话：{title}（{source}）\n{pointer_note}\n涉及文件：\n{files_list}\n\n对话摘录：\n{digest}",
            title = detail.summary.title,
            source = detail.summary.source.display_name(),
        )
    }
}

/// Wrap an AI-synthesized summary with the lossless transcript attachment pointer and metadata.
pub fn wrap_ai_handoff_result(
    detail: &SessionDetail,
    ai_summary: &str,
    transcript_path: Option<&str>,
    locale: &str,
) -> String {
    let is_en = locale == "en";
    let s = &detail.summary;
    let clean_tp = transcript_path.map(str::trim).filter(|p| !p.is_empty());
    let mut out = String::new();
    if let Some(tp) = clean_tp {
        out.push_str(&format!("<attached_files>\n- {tp}\n</attached_files>\n\n"));
    }
    if is_en {
        out.push_str(&format!(
            "Context handoff from **{}** ({title}):\n",
            s.source.display_name(),
            title = s.title
        ));
        if let Some(ws) = &s.workspace_path {
            out.push_str(&format!("- **Workspace**: `{ws}`\n"));
        }
        if let Some(br) = &s.git_branch {
            out.push_str(&format!("- **Branch**: `{br}`\n"));
        }
        if let Some(tp) = clean_tp {
            out.push_str(&format!(
                "- **Full transcript pointer**: `{tp}` ({} messages). Read this file directly if any exact detail or constraint is ambiguous.\n",
                detail.messages.len()
            ));
        }
        out.push_str("\n");
        out.push_str(ai_summary.trim());
        out.push_str("\n\n---\nPlease continue directly based on the context above (no need to recap):\n(Add your next instruction here)");
    } else {
        out.push_str(&format!(
            "以下是从 **{}** 接力过来的 AI 语义提炼上下文（原主题：{}）：\n",
            s.source.display_name(),
            s.title
        ));
        if let Some(ws) = &s.workspace_path {
            out.push_str(&format!("- **工作目录**：`{ws}`\n"));
        }
        if let Some(br) = &s.git_branch {
            out.push_str(&format!("- **Git 分支**：`{br}`\n"));
        }
        if let Some(tp) = clean_tp {
            out.push_str(&format!(
                "- **完整原文指针**：`{tp}`（共 {} 条消息）。如对任何细节、历史约束或代码片段不确定，请直接读取该文件核实。\n",
                detail.messages.len()
            ));
        }
        out.push_str("\n");
        out.push_str(ai_summary.trim());
        out.push_str("\n\n---\n请直接基于以上上下文处理以下新要求（无需复述背景）：\n（在这里补充你希望新 CLI 接着做的具体事项）");
    }
    out
}

fn clip_bytes(s: &str, max_bytes: usize) -> String {
    if s.len() <= max_bytes {
        return s.to_string();
    }
    let mut end = max_bytes;
    while end > 0 && !s.is_char_boundary(end) {
        end -= 1;
    }
    s[..end].to_string()
}

fn clip_bytes_tail(s: &str, max_bytes: usize) -> String {
    if s.len() <= max_bytes {
        return s.to_string();
    }
    let mut start = s.len().saturating_sub(max_bytes);
    while start < s.len() && !s.is_char_boundary(start) {
        start += 1;
    }
    s[start..].to_string()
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

fn collapse_code_fences(input: &str) -> String {
    let mut out: Vec<String> = Vec::new();
    let mut in_fence = false;
    let mut open_line = String::new();
    let mut body: Vec<String> = Vec::new();

    for line in input.lines() {
        let trimmed = line.trim_start();
        if !in_fence {
            if trimmed.starts_with("```") {
                in_fence = true;
                open_line = line.to_string();
                body.clear();
            } else {
                out.push(line.to_string());
            }
        } else if trimmed.starts_with("```") {
            let line_count = body.len();
            let char_count: usize = body.iter().map(|l| l.chars().count() + 1).sum();
            out.push(open_line.clone());
            if line_count > 8 || char_count > 320 {
                out.push(format!(
                    "... (已省略 {line_count} 行代码片段，需要时请直接读取对应文件) ..."
                ));
            } else {
                out.extend(body.iter().cloned());
            }
            out.push(line.to_string());
            in_fence = false;
            open_line.clear();
            body.clear();
        } else {
            body.push(line.to_string());
        }
    }

    if in_fence {
        out.push(open_line);
        out.extend(body);
    }

    out.join("\n")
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

/// Build a concise prior-conversation context block used when rewriting an earlier user message.
/// Preserves chronological user/assistant text (prioritizing the most recent turns within ~14,000 chars)
/// and notes touched files without injecting noisy raw tool output.
pub fn build_rewrite_context(
    prefix_messages: &[SessionMessage],
    workspace_path: Option<&str>,
    title: &str,
) -> String {
    const MAX_TOTAL_CHARS: usize = 14_000;
    const MAX_ENTRY_CHARS: usize = 3_000;

    let mut touched_files: BTreeSet<String> = BTreeSet::new();
    let mut entries: Vec<String> = Vec::new();

    for msg in prefix_messages {
        let mut text_parts: Vec<String> = Vec::new();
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
        if text_parts.is_empty() {
            continue;
        }
        let role = match msg.role {
            MessageRole::User => "USER",
            MessageRole::Assistant => "ASSISTANT",
            MessageRole::System => "SYSTEM",
            MessageRole::Tool => continue,
        };
        let joined = collapse_code_fences(&text_parts.join("\n"));
        entries.push(format!("{role}: {}", clip(&joined, MAX_ENTRY_CHARS)));
    }

    let mut kept_rev: Vec<String> = Vec::new();
    let mut used_chars: usize = 0;
    let mut omitted = 0usize;
    for entry in entries.into_iter().rev() {
        let len = entry.chars().count();
        if !kept_rev.is_empty() && used_chars + len > MAX_TOTAL_CHARS {
            omitted += 1;
            continue;
        }
        used_chars += len + 2;
        kept_rev.push(entry);
    }
    kept_rev.reverse();

    let mut out = String::new();
    out.push_str("以下是重写消息之前的历史对话上下文，请直接基于这些背景响应用户紧随其后的新消息（无需复述背景）：\n");
    if !title.trim().is_empty() {
        out.push_str(&format!("- 会话主题：{}\n", title.trim()));
    }
    if let Some(ws) = workspace_path.map(str::trim).filter(|s| !s.is_empty()) {
        out.push_str(&format!("- 工作目录：`{ws}`\n"));
    }
    if !touched_files.is_empty() {
        let files: Vec<String> = touched_files.into_iter().take(20).collect();
        out.push_str(&format!("- 已涉及文件：{}\n", files.join(", ")));
    }
    if omitted > 0 {
        out.push_str(&format!("\n（较早的 {omitted} 条消息已省略以控制上下文长度）\n"));
    }
    if !kept_rev.is_empty() {
        out.push('\n');
        out.push_str(&kept_rev.join("\n\n"));
    }
    out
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
                workflow_run_id: None,
                is_worktree_session: false,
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
            estimated_cost_usd: 0.0,
        };

        let draft = build_handoff_draft(&detail);
        assert_eq!(draft.touched_files, vec!["crates/indexer/src/lib.rs"]);
        assert!(draft.prompt.contains("Claude Code"));
        assert!(draft.prompt.contains("crates/indexer/src/lib.rs"));
        assert!(draft.prompt.contains("已启用 WAL 模式"));
        assert!(draft.prompt.contains("无需复述背景"));
    }

    #[test]
    fn collapses_long_code_fences_in_handoff_draft() {
        let long_code = (1..=12)
            .map(|i| format!("let x{i} = {i};"))
            .collect::<Vec<_>>()
            .join("\n");
        let short_code = "let a = 1;\nlet b = 2;";
        let assistant_text = format!(
            "说明文字保留\n```rust\n{short_code}\n```\n长代码折叠：\n```rust\n{long_code}\n```\n结尾保留"
        );
        let detail = SessionDetail {
            summary: SessionSummary {
                id: "codex:s2".into(),
                source: CliSource::Codex,
                native_id: "s2".into(),
                title: "折叠测试".into(),
                preview: String::new(),
                workspace_path: None,
                git_branch: None,
                models: vec![],
                created_at: 0,
                updated_at: 0,
                message_count: 1,
                usage: TokenUsage::default(),
                file_path: "/tmp/s2.jsonl".into(),
                file_mtime: 0,
                file_size: 0,
                pinned: false,
                archived: false,
                workflow_run_id: None,
                is_worktree_session: false,
            },
            messages: vec![SessionMessage {
                id: "a1".into(),
                role: MessageRole::Assistant,
                timestamp: None,
                model: None,
                usage: None,
                blocks: vec![ContentBlock::Text {
                    text: assistant_text,
                }],
            }],
            resume_command: None,
            touched_files: vec![],
            estimated_cost_usd: 0.0,
        };

        let draft = build_handoff_draft(&detail);
        assert!(draft.prompt.contains("说明文字保留"));
        assert!(draft.prompt.contains("let a = 1;"));
        assert!(draft.prompt.contains("已省略 12 行代码片段"));
        assert!(!draft.prompt.contains("let x10 = 10;"));
        assert!(draft.prompt.contains("结尾保留"));
    }

    #[test]
    fn preserves_mid_turn_constraints_error_and_transcript_pointer() {
        let detail = SessionDetail {
            summary: SessionSummary {
                id: "claude:c1".into(),
                source: CliSource::Claude,
                native_id: "c1".into(),
                title: "兼容改造".into(),
                preview: String::new(),
                workspace_path: Some("/tmp/ws".into()),
                git_branch: None,
                models: vec![],
                created_at: 0,
                updated_at: 0,
                message_count: 3,
                usage: TokenUsage::default(),
                file_path: "/tmp/c1.jsonl".into(),
                file_mtime: 0,
                file_size: 0,
                pinned: false,
                archived: false,
                workflow_run_id: None,
                is_worktree_session: false,
            },
            messages: vec![
                SessionMessage {
                    id: "1".into(),
                    role: MessageRole::User,
                    timestamp: None,
                    model: None,
                    usage: None,
                    blocks: vec![ContentBlock::Text {
                        text: "帮我调整导出逻辑".into(),
                    }],
                },
                SessionMessage {
                    id: "2".into(),
                    role: MessageRole::User,
                    timestamp: None,
                    model: None,
                    usage: None,
                    blocks: vec![ContentBlock::Text {
                        text: "注意：不要修改数据库表结构，必须保留旧 API 兼容".into(),
                    }],
                },
                SessionMessage {
                    id: "3".into(),
                    role: MessageRole::Tool,
                    timestamp: None,
                    model: None,
                    usage: None,
                    blocks: vec![ContentBlock::ToolResult {
                        call_id: None,
                        output: "error[E0308]: mismatched types".into(),
                        is_error: true,
                    }],
                },
            ],
            resume_command: None,
            touched_files: vec![],
            estimated_cost_usd: 0.0,
        };

        let tp = "/Users/sy/.cli-orbit/handoffs/test.md";
        let draft = build_handoff_draft_with_transcript(&detail, Some(tp));
        assert_eq!(draft.transcript_path.as_deref(), Some(tp));
        assert_eq!(draft.message_count, 3);
        assert!(draft.prompt.contains(&format!("<attached_files>\n- {tp}\n</attached_files>")));
        assert!(draft.prompt.contains("完整上下文原文指针"));
        assert!(draft.prompt.contains("关键约束与明确要求"));
        assert!(draft.prompt.contains("不要修改数据库表结构"));
        assert!(draft.prompt.contains("最近报错现场"));
        assert!(draft.prompt.contains("error[E0308]"));
    }

    #[test]
    fn builds_rewrite_context_prioritizing_recent_turns() {
        let msgs = vec![
            SessionMessage {
                id: "1".into(),
                role: MessageRole::User,
                timestamp: None,
                model: None,
                usage: None,
                blocks: vec![ContentBlock::Text {
                    text: "First question".into(),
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
                        name: "Edit".into(),
                        call_id: None,
                        arguments: r#"{"file_path":"/repo/src/main.rs"}"#.into(),
                    },
                    ContentBlock::Text {
                        text: "First answer".into(),
                    },
                ],
            },
        ];
        let ctx = build_rewrite_context(&msgs, Some("/repo"), "Demo");
        assert!(ctx.contains("Demo"));
        assert!(ctx.contains("First question"));
        assert!(ctx.contains("First answer"));
        assert!(ctx.contains("/repo/src/main.rs"));
    }
}
