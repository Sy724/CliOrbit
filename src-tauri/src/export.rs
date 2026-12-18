use anyhow::Result;
use chrono::{Local, TimeZone};
use session_hub_core::{ContentBlock, MessageRole, SessionDetail};
use std::path::PathBuf;

pub fn render_session_markdown(
    detail: &SessionDetail,
    include_thinking: bool,
    include_tools: bool,
) -> String {
    let s = &detail.summary;
    let mut out = String::new();

    out.push_str(&format!("# {}\n\n", s.title));
    out.push_str(&format!("- **CLI**: {}\n", s.source.display_name()));
    out.push_str(&format!("- **Session ID**: `{}`\n", s.native_id));
    if let Some(ref ws) = s.workspace_path {
        out.push_str(&format!("- **Workspace**: `{ws}`\n"));
    }
    if !s.models.is_empty() {
        out.push_str(&format!("- **Models**: `{}`\n", s.models.join(", ")));
    }
    if let Some(dt) = Local.timestamp_millis_opt(s.updated_at).single() {
        out.push_str(&format!(
            "- **Updated**: {}\n",
            dt.format("%Y-%m-%d %H:%M:%S")
        ));
    }
    if !s.usage.is_zero() {
        out.push_str(&format!(
            "- **Tokens**: {} total (input {}, cache_read {}, output {})\n",
            s.usage.total_tokens(),
            s.usage.input_tokens,
            s.usage.cache_read_tokens,
            s.usage.output_tokens
        ));
    }
    out.push_str("\n---\n\n");

    for msg in &detail.messages {
        if !include_tools && msg.role == MessageRole::Tool {
            continue;
        }
        let role_label = match msg.role {
            MessageRole::User => "User",
            MessageRole::Assistant => "Assistant",
            MessageRole::System => "System",
            MessageRole::Tool => "Tool Output",
        };

        let mut body = String::new();
        for block in &msg.blocks {
            match block {
                ContentBlock::Text { text } => {
                    body.push_str(text);
                    body.push_str("\n\n");
                }
                ContentBlock::Thinking { text } if include_thinking => {
                    body.push_str("<details>\n<summary>Thinking</summary>\n\n");
                    body.push_str(text);
                    body.push_str("\n\n</details>\n\n");
                }
                ContentBlock::ToolCall {
                    name, arguments, ..
                } if include_tools => {
                    body.push_str(&format!("**Tool Call**: `{name}`\n```json\n{arguments}\n```\n\n"));
                }
                ContentBlock::ToolResult {
                    output, is_error, ..
                } if include_tools => {
                    let tag = if *is_error { "Tool Error" } else { "Tool Output" };
                    body.push_str(&format!("<details>\n<summary>{tag}</summary>\n\n```text\n{output}\n```\n\n</details>\n\n"));
                }
                _ => {}
            }
        }

        if body.trim().is_empty() {
            continue;
        }

        let ts_suffix = msg
            .timestamp
            .and_then(|ms| Local.timestamp_millis_opt(ms).single())
            .map(|dt| format!(" · {}", dt.format("%H:%M:%S")))
            .unwrap_or_default();

        out.push_str(&format!("## {role_label}{ts_suffix}\n\n"));
        out.push_str(&body);
    }

    out
}

pub fn save_markdown_to_downloads(title: &str, content: &str) -> Result<PathBuf> {
    let dir = dirs::download_dir()
        .or_else(dirs::home_dir)
        .unwrap_or_else(|| PathBuf::from("."));
    std::fs::create_dir_all(&dir)?;

    let sanitized: String = title
        .chars()
        .map(|c| match c {
            '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|' | '\n' | '\r' => '_',
            _ => c,
        })
        .take(64)
        .collect();
    let stem = if sanitized.trim().is_empty() {
        "cli-orbit-session".to_string()
    } else {
        sanitized.trim().to_string()
    };

    let stamp = Local::now().format("%Y%m%d-%H%M%S");
    let path = dir.join(format!("{stem}_{stamp}.md"));
    std::fs::write(&path, content)?;
    Ok(path)
}
