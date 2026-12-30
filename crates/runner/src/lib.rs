pub mod agy_acp;
pub mod codex_rpc;
pub mod handoff;
pub mod parser;
pub mod trust;

use anyhow::{anyhow, Result};
use parser::{parse_stream_line, StreamParseState};
use serde::{Deserialize, Serialize};
use session_hub_core::{
    join_paths_prioritizing, prepare_cli_command, resolve_executable, resolve_login_path,
    CliSource,
};
pub use session_hub_core::{ExecutionMode, ReasoningEffort};

#[cfg(windows)]
pub(crate) const CREATE_NO_WINDOW: u32 = 0x0800_0000;
use std::collections::{BTreeSet, HashMap};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::Command;
use tokio::sync::{mpsc, oneshot, RwLock};

pub use handoff::{
    build_ai_handoff_synthesis_prompt, build_handoff_draft, build_handoff_draft_with_transcript,
    build_rewrite_context, extract_touched_files, wrap_ai_handoff_result, HandoffDraft,
};
pub use trust::{
    check_workspace_trust, check_workspace_trust_in, detect_permission_issue,
    grant_workspace_trust, grant_workspace_trust_in, PermissionIssueKind, WorkspaceTrustStatus,
};

/// Returns true if `agy` CLI's own store (`~/.gemini/antigravity-cli`) contains
/// a resumable trajectory for `native_id`. Conversations created in the
/// Antigravity Desktop App live under `~/.gemini/antigravity` instead and
/// cannot be passed to `agy --resume <id>` (which returns `trajectory not found`).
pub fn agy_cli_has_trajectory(native_id: &str) -> bool {
    let Some(home) = dirs::home_dir() else {
        return false;
    };
    agy_cli_has_trajectory_in(&home.join(".gemini/antigravity-cli"), native_id)
}

pub fn agy_cli_has_trajectory_in(cli_root: &Path, native_id: &str) -> bool {
    let id = native_id.trim();
    if id.is_empty() {
        return false;
    }
    if cli_root
        .join("conversations")
        .join(format!("{id}.db"))
        .is_file()
    {
        return true;
    }
    if cli_root
        .join("conversations")
        .join(format!("{id}.pb"))
        .is_file()
    {
        return true;
    }
    if cli_root.join("brain").join(id).is_dir() {
        return true;
    }
    false
}

/// Returns true if another process (e.g. VS Code Codex extension or Desktop app)
/// currently holds the exclusive OS writer lock on `~/.codex/thread-writer-locks/<native_id>.lock`.
pub fn codex_thread_has_active_writer(native_id: &str) -> bool {
    let Some(home) = dirs::home_dir() else {
        return false;
    };
    codex_thread_has_active_writer_in(&home.join(".codex"), native_id)
}

pub fn codex_thread_has_active_writer_in(codex_root: &Path, native_id: &str) -> bool {
    let id = native_id.trim();
    if id.is_empty() || id.contains('/') || id.contains('\\') || id == "." || id == ".." {
        return false;
    }
    let lock_path = codex_root
        .join("thread-writer-locks")
        .join(format!("{id}.lock"));
    if !lock_path.is_file() {
        return false;
    }
    #[cfg(windows)]
    {
        let file = match std::fs::File::open(&lock_path) {
            Ok(f) => f,
            Err(e) => {
                // ERROR_SHARING_VIOLATION (32) or ERROR_LOCK_VIOLATION (33) means another writer holds it
                return matches!(e.raw_os_error(), Some(32) | Some(33));
            }
        };
        // On Windows, `try_lock()` (LOCKFILE_EXCLUSIVE_LOCK) requires write access, whereas
        // `try_lock_shared()` works on read-only handles and still returns WouldBlock when
        // another process holds an exclusive writer lock.
        match file.try_lock_shared() {
            Ok(()) => {
                let _ = file.unlock();
                false
            }
            Err(std::fs::TryLockError::WouldBlock) => true,
            Err(_) => false,
        }
    }
    #[cfg(not(windows))]
    {
        let Ok(file) = std::fs::File::open(&lock_path) else {
            return false;
        };
        match file.try_lock() {
            Ok(()) => {
                let _ = file.unlock();
                false
            }
            Err(std::fs::TryLockError::WouldBlock) => true,
            Err(_) => false,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CliModelOption {
    pub id: String,
    pub label: String,
    #[serde(default)]
    pub supported_efforts: Vec<String>,
    #[serde(default)]
    pub is_default: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatAttachment {
    pub path: String,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub size: u64,
    #[serde(default)]
    pub is_image: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatRequest {
    pub run_id: String,
    pub source: CliSource,
    pub native_session_id: Option<String>,
    pub workspace_path: Option<String>,
    pub model: Option<String>,
    #[serde(default)]
    pub execution_mode: ExecutionMode,
    #[serde(default)]
    pub reasoning_effort: ReasoningEffort,
    #[serde(default)]
    pub fork_session: bool,
    #[serde(default)]
    pub codex_remote_addr: Option<String>,
    #[serde(default)]
    pub max_turns: Option<u32>,
    #[serde(default)]
    pub rewrite_from_message_index: Option<usize>,
    #[serde(default)]
    pub attachments: Vec<ChatAttachment>,
    #[serde(default)]
    pub interactive_control: bool,
    pub prompt: String,
}

/// Returns true if `id` is a standard 36-byte hyphenated UUID (`8-4-4-4-12` ASCII hex).
pub fn is_codex_thread_uuid(id: &str) -> bool {
    let s = id.trim();
    if s.len() != 36 {
        return false;
    }
    let bytes = s.as_bytes();
    for (i, &b) in bytes.iter().enumerate() {
        if matches!(i, 8 | 13 | 18 | 23) {
            if b != b'-' {
                return false;
            }
        } else if !b.is_ascii_hexdigit() {
            return false;
        }
    }
    true
}

/// Returns `Some("unix://<sock>")` when a local Codex app-server daemon socket is live and accepting connections.
pub fn codex_app_server_remote_addr() -> Option<String> {
    let home = dirs::home_dir()?;
    codex_app_server_remote_addr_in(&home.join(".codex"))
}

pub fn codex_app_server_remote_addr_in(codex_root: &Path) -> Option<String> {
    #[cfg(unix)]
    {
        let sock_path = codex_root
            .join("app-server-control")
            .join("app-server-control.sock");
        if std::os::unix::net::UnixStream::connect(&sock_path).is_ok() {
            return Some(format!("unix://{}", sock_path.display()));
        }
        None
    }
    #[cfg(not(unix))]
    {
        let _ = codex_root;
        None
    }
}

/// Returns true if `req` satisfies the flag/mode constraints of `codex exec resume --remote`.
pub fn can_use_codex_remote_resume(req: &ChatRequest) -> bool {
    if req.source != CliSource::Codex || req.fork_session || req.execution_mode == ExecutionMode::Auto {
        return false;
    }
    let Some(id) = req
        .native_session_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    else {
        return false;
    };
    if !is_codex_thread_uuid(id) {
        return false;
    }
    let cwd = req
        .workspace_path
        .as_deref()
        .filter(|s| !s.trim().is_empty())
        .map(PathBuf::from)
        .filter(|p| p.is_dir())
        .or_else(dirs::home_dir)
        .unwrap_or_else(|| PathBuf::from("."));
    let (image_paths, _, _) = collect_effective_attachments(req, &cwd);
    image_paths.is_empty()
}

/// Archive a Codex thread via `codex archive` (preferring `--remote <addr>` when provided).
pub async fn archive_codex_thread_via_cli(native_id: &str, remote_addr: Option<&str>) -> bool {
    let id = native_id.trim();
    if id.is_empty() {
        return false;
    }
    let paths = resolve_login_path().await;
    let Some(bin) = resolve_executable("codex", &paths) else {
        return false;
    };
    let (program, prefix_args) = prepare_cli_command(&bin, &paths);
    let joined_path = join_paths_prioritizing(&bin, &paths);

    let run_archive = |remote: Option<&str>| {
        let mut cmd = Command::new(&program);
        cmd.args(&prefix_args).arg("archive");
        if let Some(addr) = remote.map(str::trim).filter(|s| !s.is_empty()) {
            cmd.arg("--remote").arg(addr);
        }
        cmd.arg(id)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .kill_on_drop(true);
        #[cfg(windows)]
        {
            cmd.creation_flags(CREATE_NO_WINDOW);
        }
        if let Some(ref p) = joined_path {
            cmd.env("PATH", p);
        }
        cmd
    };

    if let Some(addr) = remote_addr.map(str::trim).filter(|s| !s.is_empty()) {
        let mut cmd = run_archive(Some(addr));
        if let Ok(Ok(status)) = tokio::time::timeout(Duration::from_secs(5), cmd.status()).await {
            if status.success() {
                return true;
            }
        }
    }

    let mut cmd = run_archive(None);
    matches!(
        tokio::time::timeout(Duration::from_secs(5), cmd.status()).await,
        Ok(Ok(status)) if status.success()
    )
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InteractionOption {
    pub label: String,
    #[serde(default)]
    pub description: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub preview: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub value: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InteractionQuestion {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    pub question: String,
    #[serde(default)]
    pub header: String,
    #[serde(default)]
    pub multi_select: bool,
    #[serde(default)]
    pub is_secret: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub other_field_id: Option<String>,
    #[serde(default)]
    pub options: Vec<InteractionOption>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PermissionOption {
    pub id: String,
    pub label: String,
    /// `"allow_once"` | `"allow_always"` | `"deny"` | `"cancel"`
    pub kind: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatInteractionRequest {
    pub run_id: String,
    pub request_id: String,
    /// `"ask_user_question"` or `"tool_permission"`
    pub kind: String,
    pub tool_name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tool_use_id: Option<String>,
    #[serde(default)]
    pub input: serde_json::Value,
    #[serde(default)]
    pub questions: Vec<InteractionQuestion>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub decision_reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub blocked_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub permission_suggestions: Option<serde_json::Value>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub permission_options: Vec<PermissionOption>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatInteractionResponse {
    pub run_id: String,
    pub request_id: String,
    /// `"allow"` or `"deny"`
    pub behavior: String,
    #[serde(default)]
    pub tool_use_id: Option<String>,
    #[serde(default)]
    pub updated_input: Option<serde_json::Value>,
    #[serde(default)]
    pub updated_permissions: Option<serde_json::Value>,
    #[serde(default)]
    pub message: Option<String>,
    #[serde(default)]
    pub selected_option_id: Option<String>,
    #[serde(default)]
    pub answers: Option<HashMap<String, Vec<String>>>,
    #[serde(default)]
    pub other_answers: Option<HashMap<String, String>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ChatStreamEvent {
    Started {
        #[serde(rename = "runId")]
        run_id: String,
        source: CliSource,
        #[serde(rename = "nativeSessionId")]
        native_session_id: Option<String>,
        #[serde(rename = "commandPreview")]
        command_preview: String,
    },
    SessionResolved {
        #[serde(rename = "runId")]
        run_id: String,
        source: CliSource,
        #[serde(rename = "nativeSessionId")]
        native_session_id: String,
        #[serde(rename = "sessionId")]
        session_id: String,
    },
    TextDelta {
        #[serde(rename = "runId")]
        run_id: String,
        text: String,
    },
    TextReplace {
        #[serde(rename = "runId")]
        run_id: String,
        text: String,
    },
    ThinkingDelta {
        #[serde(rename = "runId")]
        run_id: String,
        text: String,
    },
    ThinkingReplace {
        #[serde(rename = "runId")]
        run_id: String,
        text: String,
    },
    ToolActivity {
        #[serde(rename = "runId")]
        run_id: String,
        #[serde(rename = "callId", skip_serializing_if = "Option::is_none")]
        call_id: Option<String>,
        name: String,
        detail: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        status: Option<String>,
    },
    Status {
        #[serde(rename = "runId")]
        run_id: String,
        stage: String,
        message: String,
    },
    StderrLine {
        #[serde(rename = "runId")]
        run_id: String,
        line: String,
    },
    InteractionRequired {
        #[serde(rename = "runId")]
        run_id: String,
        interaction: ChatInteractionRequest,
    },
    InteractionResolved {
        #[serde(rename = "runId")]
        run_id: String,
        #[serde(rename = "requestId")]
        request_id: String,
    },
    Completed {
        #[serde(rename = "runId")]
        run_id: String,
        #[serde(rename = "exitCode")]
        exit_code: i32,
        #[serde(rename = "nativeSessionId")]
        native_session_id: Option<String>,
        #[serde(rename = "sessionId")]
        session_id: Option<String>,
        error: Option<String>,
    },
}

#[derive(Debug, Clone)]
pub struct BuiltCommand {
    pub binary_name: &'static str,
    pub args: Vec<String>,
    pub env_overrides: Vec<(String, String)>,
    pub cwd: PathBuf,
    pub preview: String,
    pub stdin_initial_line: Option<String>,
}

pub fn is_raster_image_path(path: &str) -> bool {
    let ext = Path::new(path)
        .extension()
        .and_then(|s| s.to_str())
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_default();
    matches!(ext.as_str(), "png" | "jpg" | "jpeg" | "webp" | "gif")
}

/// Extract deduplicated file paths from all `<attached_files>...</attached_files>` blocks.
pub fn extract_attached_file_paths(text: &str) -> Vec<String> {
    const OPEN: &str = "<attached_files>";
    const CLOSE: &str = "</attached_files>";
    let mut paths = Vec::new();
    let mut seen = BTreeSet::new();
    let mut cursor = 0;

    while let Some(rel_start) = text[cursor..].find(OPEN) {
        let content_start = cursor + rel_start + OPEN.len();
        let Some(rel_end) = text[content_start..].find(CLOSE) else {
            break;
        };
        let block = &text[content_start..content_start + rel_end];
        for raw_line in block.lines() {
            let trimmed = raw_line.trim();
            if trimmed.is_empty() {
                continue;
            }
            let path = trimmed
                .strip_prefix("- ")
                .or_else(|| trimmed.strip_prefix("* "))
                .unwrap_or(trimmed)
                .trim();
            if !path.is_empty() && seen.insert(path.to_string()) {
                paths.push(path.to_string());
            }
        }
        cursor = content_start + rel_end + CLOSE.len();
    }
    paths
}

pub fn build_attachments_from_paths(paths: &[String]) -> Vec<ChatAttachment> {
    let mut seen = BTreeSet::new();
    let mut out = Vec::new();
    for raw in paths {
        let trimmed = raw.trim();
        if trimmed.is_empty() || !seen.insert(trimmed.to_string()) {
            continue;
        }
        let p = Path::new(trimmed);
        let name = p
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or(trimmed)
            .to_string();
        let size = std::fs::metadata(p).map(|m| m.len()).unwrap_or(0);
        out.push(ChatAttachment {
            path: trimmed.to_string(),
            name,
            size,
            is_image: is_raster_image_path(trimmed),
        });
    }
    out
}

fn is_path_within(child: &Path, parent: &Path) -> bool {
    if let (Ok(cc), Ok(cp)) = (std::fs::canonicalize(child), std::fs::canonicalize(parent)) {
        cc.starts_with(cp)
    } else {
        child.starts_with(parent)
    }
}

pub(crate) fn collect_effective_attachments(req: &ChatRequest, cwd: &Path) -> (Vec<String>, Vec<String>, String) {
    let prompt_paths = extract_attached_file_paths(&req.prompt);
    let prompt_path_set: BTreeSet<String> = prompt_paths.iter().cloned().collect();

    let mut merged = Vec::new();
    let mut seen = BTreeSet::new();
    let mut missing_from_prompt = Vec::new();

    for att in &req.attachments {
        let p = att.path.trim();
        if p.is_empty() {
            continue;
        }
        if seen.insert(p.to_string()) {
            merged.push(p.to_string());
        }
        if !prompt_path_set.contains(p)
            && !req.prompt.contains(p)
            && !missing_from_prompt.iter().any(|x: &String| x == p)
        {
            missing_from_prompt.push(p.to_string());
        }
    }
    for p in prompt_paths {
        if seen.insert(p.clone()) {
            merged.push(p);
        }
    }

    let effective_prompt = if missing_from_prompt.is_empty() {
        req.prompt.clone()
    } else {
        let missing_block = missing_from_prompt
            .iter()
            .map(|p| format!("- {p}"))
            .collect::<Vec<_>>()
            .join("\n");
        if let (Some(open_idx), Some(close_rel)) = (
            req.prompt.find("<attached_files>"),
            req.prompt.find("</attached_files>"),
        ) {
            if open_idx < close_rel {
                let mut merged_prompt = String::with_capacity(req.prompt.len() + missing_block.len() + 2);
                merged_prompt.push_str(&req.prompt[..close_rel]);
                if !merged_prompt.ends_with('\n') {
                    merged_prompt.push('\n');
                }
                merged_prompt.push_str(&missing_block);
                merged_prompt.push('\n');
                merged_prompt.push_str(&req.prompt[close_rel..]);
                merged_prompt
            } else {
                format!("<attached_files>\n{missing_block}\n</attached_files>\n\n{}", req.prompt)
            }
        } else if req.prompt.trim().is_empty() {
            format!("<attached_files>\n{missing_block}\n</attached_files>")
        } else {
            format!("<attached_files>\n{missing_block}\n</attached_files>\n\n{}", req.prompt)
        }
    };

    let mut image_paths = Vec::new();
    let mut extra_dirs = Vec::new();
    let mut seen_dirs = BTreeSet::new();

    for p_str in &merged {
        let p = Path::new(p_str);
        if is_raster_image_path(p_str) && p.is_file() {
            image_paths.push(p_str.clone());
        }
        if let Some(parent) = p.parent() {
            if parent.is_dir() && !is_path_within(parent, cwd) {
                let key = std::fs::canonicalize(parent)
                    .map(|c| c.to_string_lossy().to_string())
                    .unwrap_or_else(|_| parent.to_string_lossy().to_string());
                if seen_dirs.insert(key) {
                    extra_dirs.push(parent.to_string_lossy().to_string());
                }
            }
        }
    }

    (image_paths, extra_dirs, effective_prompt)
}

pub fn build_cli_command(req: &ChatRequest) -> BuiltCommand {
    let cwd = req
        .workspace_path
        .as_deref()
        .filter(|s| !s.trim().is_empty())
        .map(PathBuf::from)
        .filter(|p| p.is_dir())
        .or_else(dirs::home_dir)
        .unwrap_or_else(|| PathBuf::from("."));

    let (image_paths, extra_dirs, effective_prompt) = collect_effective_attachments(req, &cwd);

    let model = req
        .model
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());

    let native_id = req
        .native_session_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());

    let mut env_overrides: Vec<(String, String)> = Vec::new();

    match req.source {
        CliSource::Claude => {
            let mut args = if req.interactive_control {
                vec![
                    "-p".to_string(),
                    "--output-format".to_string(),
                    "stream-json".to_string(),
                    "--input-format".to_string(),
                    "stream-json".to_string(),
                    "--permission-prompt-tool".to_string(),
                    "stdio".to_string(),
                    "--verbose".to_string(),
                    "--include-partial-messages".to_string(),
                ]
            } else {
                vec![
                    "-p".to_string(),
                    "--output-format".to_string(),
                    "stream-json".to_string(),
                    "--verbose".to_string(),
                    "--include-partial-messages".to_string(),
                    // Non-interactive helper calls must never block waiting for AskUserQuestion.
                    "--disallowedTools=AskUserQuestion".to_string(),
                ]
            };
            match req.execution_mode {
                ExecutionMode::Default => {}
                ExecutionMode::Plan => {
                    args.push("--permission-mode".to_string());
                    args.push("plan".to_string());
                }
                ExecutionMode::AcceptEdits => {
                    args.push("--permission-mode".to_string());
                    args.push("acceptEdits".to_string());
                }
                ExecutionMode::Auto => {
                    args.push("--permission-mode".to_string());
                    args.push("bypassPermissions".to_string());
                }
            }
            if let Some(id) = native_id {
                args.push("--resume".to_string());
                args.push(id.to_string());
            }
            if let Some(m) = model {
                args.push("--model".to_string());
                args.push(m.to_string());
            }
            if let Some(max_turns) = req.max_turns.filter(|&n| n > 0) {
                args.push("--max-turns".to_string());
                args.push(max_turns.to_string());
            }
            // Claude Code controls thinking budget via MAX_THINKING_TOKENS env var
            match req.reasoning_effort {
                ReasoningEffort::Default => {}
                ReasoningEffort::Low => {
                    env_overrides.push(("MAX_THINKING_TOKENS".into(), "4000".into()));
                }
                ReasoningEffort::Medium => {
                    env_overrides.push(("MAX_THINKING_TOKENS".into(), "10000".into()));
                }
                ReasoningEffort::High => {
                    env_overrides.push(("MAX_THINKING_TOKENS".into(), "20000".into()));
                }
                ReasoningEffort::Xhigh => {
                    env_overrides.push(("MAX_THINKING_TOKENS".into(), "32000".into()));
                }
            }
            for dir in &extra_dirs {
                args.push("--add-dir".to_string());
                args.push(dir.clone());
            }
            let (stdin_initial_line, preview) = if req.interactive_control {
                let user_msg = serde_json::json!({
                    "type": "user",
                    "session_id": "",
                    "message": {
                        "role": "user",
                        "content": effective_prompt,
                    },
                    "parent_tool_use_id": serde_json::Value::Null,
                });
                (Some(user_msg.to_string()), format_preview("claude", &args, true))
            } else {
                args.push("--".to_string());
                args.push(effective_prompt);
                (None, format_preview("claude", &args, false))
            };
            BuiltCommand {
                binary_name: "claude",
                args,
                env_overrides,
                cwd,
                preview,
                stdin_initial_line,
            }
        }
        CliSource::Codex => {
            let mut args = vec!["exec".to_string()];
            let effort_val = match req.reasoning_effort {
                ReasoningEffort::Default => None,
                ReasoningEffort::Low => Some("low"),
                ReasoningEffort::Medium => Some("medium"),
                ReasoningEffort::High => Some("high"),
                ReasoningEffort::Xhigh => Some("xhigh"),
            };

            if let Some(id) = native_id {
                let remote_addr = req
                    .codex_remote_addr
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty());
                let use_remote_resume = !req.fork_session
                    && remote_addr.is_some()
                    && is_codex_thread_uuid(id)
                    && image_paths.is_empty()
                    && req.execution_mode != ExecutionMode::Auto;

                if use_remote_resume {
                    args.push("resume".to_string());
                    args.push("--remote".to_string());
                    args.push(remote_addr.unwrap().to_string());
                    args.push("--json".to_string());
                    args.push("--skip-git-repo-check".to_string());
                    if let Some(m) = model {
                        args.push("-m".to_string());
                        args.push(m.to_string());
                    }
                    if let Some(eff) = effort_val {
                        args.push("-c".to_string());
                        args.push(format!("model_reasoning_effort={eff}"));
                    }
                    args.push(id.to_string());
                    args.push(effective_prompt);
                } else {
                    if req.fork_session {
                        args.push("fork".to_string());
                        for img in &image_paths {
                            args.push("-i".to_string());
                            args.push(img.clone());
                        }
                        args.push("--json".to_string());
                        args.push("--skip-git-repo-check".to_string());
                    } else {
                        args.push("resume".to_string());
                        for img in &image_paths {
                            args.push("-i".to_string());
                            args.push(img.clone());
                        }
                        args.push("--json".to_string());
                        args.push("--all".to_string());
                        args.push("--skip-git-repo-check".to_string());
                    }
                    if req.execution_mode == ExecutionMode::Auto {
                        args.push("--dangerously-bypass-approvals-and-sandbox".to_string());
                    }
                    if let Some(m) = model {
                        args.push("-m".to_string());
                        args.push(m.to_string());
                    }
                    if let Some(eff) = effort_val {
                        args.push("-c".to_string());
                        args.push(format!("model_reasoning_effort={eff}"));
                    }
                    args.push(id.to_string());
                    args.push(effective_prompt);
                }
            } else {
                for img in &image_paths {
                    args.push("-i".to_string());
                    args.push(img.clone());
                }
                args.push("--json".to_string());
                args.push("--skip-git-repo-check".to_string());
                match req.execution_mode {
                    ExecutionMode::Default => {}
                    ExecutionMode::Plan => {
                        args.push("-s".to_string());
                        args.push("read-only".to_string());
                    }
                    ExecutionMode::AcceptEdits => {
                        args.push("-s".to_string());
                        args.push("workspace-write".to_string());
                    }
                    ExecutionMode::Auto => {
                        args.push("--dangerously-bypass-approvals-and-sandbox".to_string());
                    }
                }
                for dir in &extra_dirs {
                    args.push("--add-dir".to_string());
                    args.push(dir.clone());
                }
                args.push("-C".to_string());
                args.push(cwd.to_string_lossy().to_string());
                if let Some(m) = model {
                    args.push("-m".to_string());
                    args.push(m.to_string());
                }
                if let Some(eff) = effort_val {
                    args.push("-c".to_string());
                    args.push(format!("model_reasoning_effort={eff}"));
                }
                args.push(effective_prompt);
            }
            let preview = format_preview("codex", &args, false);
            BuiltCommand {
                binary_name: "codex",
                args,
                env_overrides,
                cwd,
                preview,
                stdin_initial_line: None,
            }
        }
        CliSource::Agy => {
            // IMPORTANT: agy uses Go flag parsing where `-p` takes the prompt value (`-p=<prompt>`),
            // so `--output-format` and other options MUST NOT appear as `-p`'s value!
            let mut args = vec![
                "--output-format".to_string(),
                "stream-json".to_string(),
            ];
            match req.execution_mode {
                ExecutionMode::Default => {}
                ExecutionMode::Plan => {
                    args.push("--mode".to_string());
                    args.push("plan".to_string());
                }
                ExecutionMode::AcceptEdits => {
                    args.push("--mode".to_string());
                    args.push("accept-edits".to_string());
                }
                ExecutionMode::Auto => {
                    args.push("--mode".to_string());
                    args.push("auto".to_string());
                    args.push("--dangerously-skip-permissions".to_string());
                }
            }
            if let Some(id) = native_id {
                args.push("--resume".to_string());
                args.push(id.to_string());
            }
            let effort_val = match req.reasoning_effort {
                ReasoningEffort::Default => None,
                ReasoningEffort::Low => Some("low"),
                ReasoningEffort::Medium => Some("medium"),
                ReasoningEffort::High => Some("high"),
                ReasoningEffort::Xhigh => Some("xhigh"),
            };
            if let Some(m) = model {
                let resolved_model = resolve_agy_model_with_effort(m, effort_val);
                args.push("--model".to_string());
                args.push(resolved_model);
                // Only pass --effort separately when model doesn't already encode effort in its ID
                if !has_effort_suffix(m) && !is_agy_effort_family(m) {
                    if let Some(eff) = effort_val {
                        args.push("--effort".to_string());
                        args.push(eff.to_string());
                    }
                }
            } else if let Some(eff) = effort_val {
                args.push("--effort".to_string());
                args.push(eff.to_string());
            }
            for dir in &extra_dirs {
                args.push("--add-dir".to_string());
                args.push(dir.clone());
            }
            args.push(format!("-p={effective_prompt}"));
            let preview = format_preview("agy", &args, false);
            BuiltCommand {
                binary_name: "agy",
                args,
                env_overrides,
                cwd,
                preview,
                stdin_initial_line: None,
            }
        }
    }
}

fn format_preview(bin: &str, args: &[String], prompt_via_stdin: bool) -> String {
    let shown: Vec<String> = args
        .iter()
        .map(|a| {
            if a.starts_with("-p=") {
                "-p=<prompt>".to_string()
            } else {
                a.clone()
            }
        })
        .collect();
    if prompt_via_stdin {
        format!("{bin} {} <stdin-stream-json>", shown.join(" "))
    } else if shown.last().map(|s| s == "-p=<prompt>").unwrap_or(false) {
        format!("{bin} {}", shown.join(" "))
    } else {
        let head: Vec<String> = shown.into_iter().take(args.len().saturating_sub(1)).collect();
        format!("{bin} {} <prompt>", head.join(" "))
    }
}

type AgyModelsCacheEntry = Option<(Instant, Vec<CliModelOption>)>;
static AGY_MODELS_CACHE: OnceLock<RwLock<AgyModelsCacheEntry>> = OnceLock::new();
static AGY_DYNAMIC_EFFORT_FAMILIES: OnceLock<Mutex<BTreeSet<String>>> = OnceLock::new();

const EFFORT_SUFFIXES: &[&str] = &["-xhigh", "-high", "-medium", "-low"];

fn record_agy_effort_families(models: &[CliModelOption]) {
    let lock = AGY_DYNAMIC_EFFORT_FAMILIES.get_or_init(|| Mutex::new(BTreeSet::new()));
    if let Ok(mut guard) = lock.lock() {
        for m in models {
            if !m.supported_efforts.is_empty() {
                guard.insert(m.id.clone());
            }
        }
    }
}

fn has_effort_suffix(id: &str) -> bool {
    EFFORT_SUFFIXES.iter().any(|s| id.ends_with(s))
}

fn strip_effort_suffix(id: &str) -> (&str, Option<&'static str>) {
    for &suf in EFFORT_SUFFIXES {
        if let Some(base) = id.strip_suffix(suf) {
            return (base, Some(&suf[1..]));
        }
    }
    (id, None)
}

fn strip_effort_label(label: &str) -> String {
    let mut out = label.trim().to_string();
    for tag in ["(XHigh)", "(High)", "(Medium)", "(Low)"] {
        if let Some(stripped) = out.strip_suffix(tag) {
            out = stripped.trim().to_string();
            break;
        }
    }
    out
}

fn is_agy_effort_family(id: &str) -> bool {
    if let Some(lock) = AGY_DYNAMIC_EFFORT_FAMILIES.get() {
        if let Ok(guard) = lock.lock() {
            if guard.contains(id) {
                return true;
            }
        }
    }
    matches!(
        id,
        "gemini-4-neon"
            | "gemini-4-carbon"
            | "gemini-helium"
            | "gemini-4-hydrogen"
            | "claude-opus-5-5"
            | "claude-sonnet-5-5"
    )
}

pub(crate) fn resolve_agy_model_with_effort(model: &str, effort: Option<&str>) -> String {
    let (base, existing_eff) = strip_effort_suffix(model);
    if existing_eff.is_some() || is_agy_effort_family(base) {
        let mut chosen = effort.or(existing_eff).unwrap_or("high");
        // Clamp to a supported effort if live model metadata is available
        let supported_from_cache = AGY_MODELS_CACHE
            .get()
            .and_then(|l| l.try_read().ok())
            .and_then(|g| {
                g.as_ref().and_then(|(_, list)| {
                    list.iter()
                        .find(|m| m.id == base)
                        .map(|m| m.supported_efforts.clone())
                })
            });
        if let Some(supported) = supported_from_cache {
            if !supported.is_empty() && !supported.iter().any(|s| s == chosen) {
                chosen = if chosen == "xhigh" && supported.iter().any(|s| s == "high") {
                    "high"
                } else if supported.iter().any(|s| s == "high") {
                    "high"
                } else if supported.iter().any(|s| s == "medium") {
                    "medium"
                } else {
                    existing_eff.unwrap_or("high")
                };
            }
        } else if chosen == "xhigh"
            && matches!(
                base,
                "gemini-4-carbon" | "claude-opus-5-5" | "claude-sonnet-5-5"
            )
        {
            chosen = "high";
        }
        return format!("{base}-{chosen}");
    }
    model.to_string()
}

fn eff_rank(s: &str) -> u8 {
    match s {
        "low" => 0,
        "medium" => 1,
        "high" => 2,
        "xhigh" => 3,
        _ => 4,
    }
}

fn group_agy_models(raw: Vec<(String, String)>) -> Vec<CliModelOption> {
    let mut order: Vec<String> = Vec::new();
    let mut labels: HashMap<String, String> = HashMap::new();
    let mut efforts: HashMap<String, Vec<String>> = HashMap::new();

    for (id, label) in raw {
        let (base, eff) = strip_effort_suffix(&id);
        let base_key = base.to_string();
        if !labels.contains_key(&base_key) {
            order.push(base_key.clone());
            labels.insert(base_key.clone(), strip_effort_label(&label));
        }
        if let Some(e) = eff {
            let entry = efforts.entry(base_key).or_default();
            if !entry.iter().any(|x| x == e) {
                entry.push(e.to_string());
            }
        }
    }

    order
        .into_iter()
        .map(|id| {
            let mut sup = efforts.remove(&id).unwrap_or_default();
            sup.sort_by_key(|e| eff_rank(e));
            CliModelOption {
                label: labels.remove(&id).unwrap_or_else(|| id.clone()),
                id,
                supported_efforts: sup,
                is_default: false,
            }
        })
        .collect()
}

fn strip_toml_string(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if let Some(rest) = trimmed.strip_prefix('"') {
        let end = rest.find('"')?;
        return Some(rest[..end].trim().to_string());
    }
    if let Some(rest) = trimmed.strip_prefix('\'') {
        let end = rest.find('\'')?;
        return Some(rest[..end].trim().to_string());
    }
    let no_comment = trimmed.split('#').next().unwrap_or("").trim();
    if no_comment.is_empty() {
        None
    } else {
        Some(no_comment.to_string())
    }
}

fn parse_codex_config_and_catalog(codex_root: &Path) -> (Option<String>, Vec<CliModelOption>) {
    let config_path = codex_root.join("config.toml");
    let Ok(config_text) = std::fs::read_to_string(&config_path) else {
        return (None, Vec::new());
    };

    let mut default_model: Option<String> = None;
    let mut catalog_path_str: Option<String> = None;

    for raw_line in config_text.lines() {
        let line = raw_line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        if line.starts_with('[') {
            break;
        }
        let Some((k, v)) = line.split_once('=') else {
            continue;
        };
        let key = k.trim();
        if key == "model" {
            default_model = strip_toml_string(v).filter(|s| !s.is_empty());
        } else if key == "model_catalog_json" {
            catalog_path_str = strip_toml_string(v).filter(|s| !s.is_empty());
        }
    }

    let mut catalog_models = Vec::new();
    if let Some(raw_cat) = catalog_path_str {
        let cat_path = if let Some(rest) = raw_cat
            .strip_prefix("~/")
            .or_else(|| raw_cat.strip_prefix("~\\"))
        {
            dirs::home_dir()
                .map(|h| h.join(rest))
                .unwrap_or_else(|| PathBuf::from(&raw_cat))
        } else {
            PathBuf::from(&raw_cat)
        };
        if let Ok(cat_text) = std::fs::read_to_string(&cat_path) {
            if let Ok(val) = serde_json::from_str::<serde_json::Value>(&cat_text) {
                if let Some(arr) = val.get("models").and_then(serde_json::Value::as_array) {
                    for item in arr {
                        let Some(slug) = item
                            .get("slug")
                            .and_then(serde_json::Value::as_str)
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                        else {
                            continue;
                        };
                        let label = item
                            .get("display_name")
                            .and_then(serde_json::Value::as_str)
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .unwrap_or(slug)
                            .to_string();
                        let mut efforts: Vec<String> = Vec::new();
                        if let Some(levels) = item
                            .get("supported_reasoning_levels")
                            .and_then(serde_json::Value::as_array)
                        {
                            for lvl in levels {
                                if let Some(raw_eff) =
                                    lvl.get("effort").and_then(serde_json::Value::as_str)
                                {
                                    let norm = match raw_eff.trim().to_ascii_lowercase().as_str() {
                                        "low" => Some("low"),
                                        "medium" => Some("medium"),
                                        "high" => Some("high"),
                                        "xhigh" | "max" => Some("xhigh"),
                                        _ => None,
                                    };
                                    if let Some(e) = norm {
                                        if !efforts.iter().any(|x| x == e) {
                                            efforts.push(e.to_string());
                                        }
                                    }
                                }
                            }
                        }
                        efforts.sort_by_key(|e| eff_rank(e));
                        catalog_models.push(CliModelOption {
                            id: slug.to_string(),
                            label,
                            supported_efforts: efforts,
                            is_default: false,
                        });
                    }
                }
            }
        }
    }

    (default_model, catalog_models)
}

fn claude_alias_label(id: &str) -> String {
    match id {
        "sonnet" => "Claude Sonnet".to_string(),
        "opus" => "Claude Opus".to_string(),
        "haiku" => "Claude Haiku".to_string(),
        _ => id.to_string(),
    }
}

fn parse_claude_settings_models(claude_root: &Path) -> (Option<String>, Vec<(String, String)>) {
    let settings_path = claude_root.join("settings.json");
    let Ok(text) = std::fs::read_to_string(&settings_path) else {
        return (None, Vec::new());
    };
    let Ok(val) = serde_json::from_str::<serde_json::Value>(&text) else {
        return (None, Vec::new());
    };

    let env_str = |key: &str| -> Option<String> {
        val.get("env")
            .and_then(|e| e.get(key))
            .and_then(serde_json::Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string)
    };

    let anthropic_model = env_str("ANTHROPIC_MODEL");
    let sonnet_env = env_str("ANTHROPIC_DEFAULT_SONNET_MODEL");
    let opus_env = env_str("ANTHROPIC_DEFAULT_OPUS_MODEL");
    let haiku_env = env_str("ANTHROPIC_DEFAULT_HAIKU_MODEL");
    let opus_name = env_str("ANTHROPIC_DEFAULT_OPUS_MODEL_NAME");

    let top_model = val
        .get("model")
        .and_then(serde_json::Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string);

    let default_model = match top_model.as_deref().map(|s| s.to_ascii_lowercase()) {
        Some(ref alias) if alias == "sonnet" => sonnet_env.clone().or(Some("sonnet".to_string())),
        Some(ref alias) if alias == "opus" => opus_env.clone().or(Some("opus".to_string())),
        Some(ref alias) if alias == "haiku" => haiku_env.clone().or(Some("haiku".to_string())),
        Some(_) => top_model,
        None => anthropic_model.clone(),
    };

    let mut extra_models: Vec<(String, String)> = Vec::new();
    let mut push_extra = |id: Option<String>, custom_label: Option<String>| {
        if let Some(m) = id {
            let label = custom_label.unwrap_or_else(|| claude_alias_label(&m));
            if !extra_models.iter().any(|(existing, _)| existing == &m) {
                extra_models.push((m, label));
            }
        }
    };
    push_extra(anthropic_model, None);
    push_extra(sonnet_env, None);
    push_extra(opus_env, opus_name);
    push_extra(haiku_env, None);

    (default_model, extra_models)
}

fn read_agy_default_model(agy_cli_root: &Path) -> Option<String> {
    let settings_path = agy_cli_root.join("settings.json");
    let text = std::fs::read_to_string(&settings_path).ok()?;
    let val = serde_json::from_str::<serde_json::Value>(&text).ok()?;
    let raw = val
        .get("model")
        .and_then(serde_json::Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())?;
    let (base, _) = strip_effort_suffix(raw);
    Some(base.to_string())
}

/// Fetch live + curated available models for the requested CLI source (deduplicated by base model).
pub async fn discover_models_for_source(
    source: CliSource,
    observed_models: Vec<String>,
) -> Vec<CliModelOption> {
    let mut options: Vec<CliModelOption> = Vec::new();
    let mut seen: BTreeSet<String> = BTreeSet::new();

    let mut push_opt = |id: String, label: String, supported_efforts: Vec<String>| {
        if !id.is_empty() && seen.insert(id.clone()) {
            options.push(CliModelOption {
                id,
                label,
                supported_efforts,
                is_default: false,
            });
        }
    };

    let all_four = || {
        vec![
            "low".to_string(),
            "medium".to_string(),
            "high".to_string(),
            "xhigh".to_string(),
        ]
    };
    let three = || vec!["low".to_string(), "medium".to_string(), "high".to_string()];
    let home = dirs::home_dir();

    match source {
        CliSource::Agy => {
            let live = fetch_agy_models_cached().await;
            let had_live = !live.is_empty();
            for item in live {
                push_opt(item.id, item.label, item.supported_efforts);
            }
            if !had_live {
                push_opt("gemini-4-neon".into(), "Gemini 4 Neon".into(), all_four());
                push_opt("gemini-4-carbon".into(), "Gemini 4 Carbon".into(), three());
                push_opt("gemini-helium".into(), "Gemini Helium".into(), all_four());
                push_opt("gemini-4-hydrogen".into(), "Gemini 4 Hydrogen".into(), all_four());
                push_opt("claude-sonnet-5-5".into(), "Claude Sonnet 5.5".into(), three());
                push_opt("claude-opus-5-5".into(), "Claude Opus 5.5".into(), three());
            }
            // Merge any observed agy models by base family so duplicates never reappear
            for m in observed_models {
                let (base, _) = strip_effort_suffix(&m);
                push_opt(base.to_string(), base.to_string(), three());
            }
            if let Some(def_id) = home
                .as_deref()
                .and_then(|h| read_agy_default_model(&h.join(".gemini/antigravity-cli")))
            {
                if let Some(pos) = options.iter().position(|o| o.id == def_id) {
                    let item = options.remove(pos);
                    options.insert(0, item);
                } else {
                    options.insert(
                        0,
                        CliModelOption {
                            id: def_id.clone(),
                            label: def_id,
                            supported_efforts: three(),
                            is_default: false,
                        },
                    );
                }
            }
        }
        CliSource::Claude => {
            let (default_id, extra_models) = home
                .as_deref()
                .map(|h| parse_claude_settings_models(&h.join(".claude")))
                .unwrap_or((None, Vec::new()));
            if let Some(def) = default_id {
                let label = extra_models
                    .iter()
                    .find(|(id, _)| id == &def)
                    .map(|(_, l)| l.clone())
                    .unwrap_or_else(|| claude_alias_label(&def));
                push_opt(def, label, all_four());
            }
            for (id, label) in extra_models {
                push_opt(id, label, all_four());
            }
            for m in &observed_models {
                push_opt(m.clone(), claude_alias_label(m), all_four());
            }
            for (id, label) in [
                ("sonnet", "Claude Sonnet"),
                ("opus", "Claude Opus"),
                ("haiku", "Claude Haiku"),
            ] {
                push_opt(id.into(), label.into(), all_four());
            }
        }
        CliSource::Codex => {
            let (default_slug, catalog) = home
                .as_deref()
                .map(|h| parse_codex_config_and_catalog(&h.join(".codex")))
                .unwrap_or((None, Vec::new()));
            if let Some(slug) = default_slug {
                if let Some(cat_item) = catalog.iter().find(|c| c.id == slug) {
                    push_opt(
                        cat_item.id.clone(),
                        cat_item.label.clone(),
                        cat_item.supported_efforts.clone(),
                    );
                } else {
                    push_opt(slug.clone(), slug, all_four());
                }
            }
            for item in catalog {
                push_opt(item.id, item.label, item.supported_efforts);
            }
            for m in &observed_models {
                push_opt(m.clone(), m.clone(), all_four());
            }
            for (id, label) in [
                ("gpt-5.4", "GPT-5.4"),
                ("gpt-5.3-codex", "GPT-5.3 Codex"),
                ("o4-mini", "o4-mini"),
                ("o3", "o3"),
            ] {
                push_opt(id.into(), label.into(), all_four());
            }
        }
    }

    if let Some(first) = options.first_mut() {
        first.is_default = true;
    }

    options
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct AgyModelsDiskCache {
    saved_at_secs: u64,
    models: Vec<CliModelOption>,
}

fn agy_models_cache_path() -> Option<PathBuf> {
    let base = dirs::data_local_dir()
        .or_else(dirs::home_dir)?
        .join("com.local.cli-orbit");
    Some(base.join("agy_models_cache.json"))
}

fn now_unix_secs() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

fn read_agy_models_disk_cache() -> Option<(u64, Vec<CliModelOption>)> {
    if cfg!(test) {
        return None;
    }
    let path = agy_models_cache_path()?;
    let raw = std::fs::read_to_string(&path).ok()?;
    let parsed: AgyModelsDiskCache = serde_json::from_str(&raw).ok()?;
    if parsed.models.is_empty() {
        return None;
    }
    let age_secs = now_unix_secs().saturating_sub(parsed.saved_at_secs);
    if age_secs > 24 * 60 * 60 {
        return None;
    }
    Some((age_secs, parsed.models))
}

fn write_agy_models_disk_cache(models: &[CliModelOption]) {
    if cfg!(test) || models.is_empty() {
        return;
    }
    let Some(path) = agy_models_cache_path() else {
        return;
    };
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let payload = AgyModelsDiskCache {
        saved_at_secs: now_unix_secs(),
        models: models.to_vec(),
    };
    if let Ok(json) = serde_json::to_string(&payload) {
        let _ = std::fs::write(&path, json);
    }
}

async fn refresh_agy_models_live() -> Vec<CliModelOption> {
    let lock = AGY_MODELS_CACHE.get_or_init(|| RwLock::new(None));
    let paths = resolve_login_path().await;
    let Some(bin) = resolve_executable("agy", &paths) else {
        return Vec::new();
    };

    let (program, prefix_args) = prepare_cli_command(&bin, &paths);
    let mut cmd = Command::new(&program);
    cmd.args(&prefix_args).arg("models").stdin(Stdio::null());
    #[cfg(windows)]
    {
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    if let Some(p) = join_paths_prioritizing(&bin, &paths) {
        cmd.env("PATH", p);
    }

    let mut raw_pairs = Vec::new();
    if let Ok(Ok(out)) = tokio::time::timeout(Duration::from_secs(6), cmd.output()).await {
        if out.status.success() {
            let text = String::from_utf8_lossy(&out.stdout);
            for raw_line in text.lines() {
                let line = raw_line.rsplit('\r').next().unwrap_or(raw_line).trim();
                if line.is_empty() || line.starts_with("Fetching") {
                    continue;
                }
                if let Some((id_part, label_part)) = line.split_once(char::is_whitespace) {
                    let id = id_part.trim();
                    let label = label_part.trim();
                    if !id.is_empty() && !id.contains(' ') {
                        raw_pairs.push((
                            id.to_string(),
                            if label.is_empty() {
                                id.to_string()
                            } else {
                                label.to_string()
                            },
                        ));
                    }
                }
            }
        }
    }

    let parsed = group_agy_models(raw_pairs);
    if !parsed.is_empty() {
        record_agy_effort_families(&parsed);
        *lock.write().await = Some((Instant::now(), parsed.clone()));
        write_agy_models_disk_cache(&parsed);
    }
    parsed
}

async fn fetch_agy_models_cached() -> Vec<CliModelOption> {
    let lock = AGY_MODELS_CACHE.get_or_init(|| RwLock::new(None));
    {
        let guard = lock.read().await;
        if let Some((ts, ref list)) = *guard {
            if ts.elapsed() < Duration::from_secs(600) && !list.is_empty() {
                return list.clone();
            }
        }
    }

    if let Some((age_secs, disk_models)) = read_agy_models_disk_cache() {
        record_agy_effort_families(&disk_models);
        *lock.write().await = Some((Instant::now(), disk_models.clone()));
        if age_secs > 600 {
            tokio::spawn(async {
                let _ = refresh_agy_models_live().await;
            });
        }
        return disk_models;
    }

    refresh_agy_models_live().await
}

fn strip_ansi_codes(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut chars = s.chars().peekable();
    while let Some(ch) = chars.next() {
        if ch == '\x1b' && chars.peek() == Some(&'[') {
            chars.next();
            for next in chars.by_ref() {
                if ('\x40'..='\x7e').contains(&next) {
                    break;
                }
            }
            continue;
        }
        out.push(ch);
    }
    out
}

fn is_codex_stdin_info(source: CliSource, clean: &str) -> bool {
    source == CliSource::Codex
        && clean == "Reading additional input from stdin. Close stdin to start the turn."
}

pub(crate) fn is_ignorable_cli_stderr(source: CliSource, raw_line: &str) -> bool {
    let stripped = strip_ansi_codes(raw_line);
    let clean = stripped.trim();
    if clean.is_empty() {
        return true;
    }
    if is_codex_stdin_info(source, clean) {
        return true;
    }
    if clean.contains("rmcp::transport::worker")
        && (clean.contains("AuthRequired")
            || clean.contains("www_authenticate_header")
            || clean.contains("oauth-protected-resource")
            || clean.contains("Transport channel closed"))
    {
        return true;
    }
    if clean.contains("rmcp::transport::")
        && (clean.contains("AuthRequired")
            || clean.contains("AuthRequiredError")
            || clean.contains("www_authenticate_header"))
    {
        return true;
    }
    if source == CliSource::Codex
        && (clean.contains("codex_rmcp_client") || clean.contains("codex_core::mcp"))
        && (clean.contains("AuthRequired")
            || clean.contains("AuthRequiredError")
            || clean.contains("www_authenticate_header")
            || clean.contains("oauth-protected-resource"))
    {
        return true;
    }
    false
}

pub(crate) type StreamEmitFn = Arc<dyn Fn(ChatStreamEvent) + Send + Sync>;

#[derive(Debug, Clone)]
pub enum PendingInteractionMeta {
    Claude,
    CodexCommandApproval {
        rpc_id: serde_json::Value,
        execpolicy_amendment: Option<serde_json::Value>,
    },
    CodexFileChangeApproval {
        rpc_id: serde_json::Value,
    },
    CodexPermissionsApproval {
        rpc_id: serde_json::Value,
        requested_permissions: serde_json::Value,
    },
    CodexUserInput {
        rpc_id: serde_json::Value,
    },
    CodexMcpElicitation {
        rpc_id: serde_json::Value,
    },
    AgyPermission {
        rpc_id: serde_json::Value,
    },
    AgyElicitation {
        rpc_id: serde_json::Value,
        /// Maps field key -> `(is_multi_select, optional_other_field_id)`
        field_meta: HashMap<String, (bool, Option<String>)>,
    },
}

struct ActiveInteractionSession {
    source: CliSource,
    stdin_tx: mpsc::UnboundedSender<String>,
    emit: StreamEmitFn,
    pending: HashMap<String, PendingInteractionMeta>,
}

/// Build the exact `control_response` NDJSON payload expected by Claude Code's
/// bidirectional `--input-format stream-json --permission-prompt-tool stdio` mode.
pub fn build_claude_control_response(resp: &ChatInteractionResponse) -> serde_json::Value {
    let mut inner = serde_json::Map::new();
    let behavior = if resp.behavior.eq_ignore_ascii_case("allow") {
        "allow"
    } else {
        "deny"
    };
    inner.insert(
        "behavior".to_string(),
        serde_json::Value::String(behavior.to_string()),
    );

    if behavior == "allow" {
        if let Some(updated_input) = resp.updated_input.as_ref() {
            inner.insert("updatedInput".to_string(), updated_input.clone());
        }
        if let Some(perms) = resp.updated_permissions.as_ref() {
            let is_non_empty_array = perms.as_array().is_some_and(|a| !a.is_empty());
            if is_non_empty_array {
                inner.insert("updatedPermissions".to_string(), perms.clone());
            }
        }
    } else {
        let msg = resp
            .message
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("User declined the request");
        inner.insert(
            "message".to_string(),
            serde_json::Value::String(msg.to_string()),
        );
    }

    if let Some(tool_use_id) = resp
        .tool_use_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        inner.insert(
            "toolUseID".to_string(),
            serde_json::Value::String(tool_use_id.to_string()),
        );
    }

    serde_json::json!({
        "type": "control_response",
        "response": {
            "subtype": "success",
            "request_id": resp.request_id,
            "response": serde_json::Value::Object(inner),
        }
    })
}

/// Encode a user's interaction response into the exact wire payload for Claude, Codex, or Agy.
pub fn build_interaction_wire_response(
    meta: &PendingInteractionMeta,
    resp: &ChatInteractionResponse,
) -> serde_json::Value {
    let is_allow = resp.behavior.eq_ignore_ascii_case("allow");
    let sel = resp
        .selected_option_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());

    match meta {
        PendingInteractionMeta::Claude => build_claude_control_response(resp),
        PendingInteractionMeta::CodexCommandApproval {
            rpc_id,
            execpolicy_amendment,
        } => {
            let decision = match sel {
                Some("accept_execpolicy") => {
                    if let Some(amend) = execpolicy_amendment {
                        serde_json::json!({
                            "acceptWithExecpolicyAmendment": {
                                "execpolicy_amendment": amend
                            }
                        })
                    } else {
                        serde_json::Value::String("accept".to_string())
                    }
                }
                Some("acceptForSession") => {
                    serde_json::Value::String("acceptForSession".to_string())
                }
                Some("accept") => serde_json::Value::String("accept".to_string()),
                Some("cancel") => serde_json::Value::String("cancel".to_string()),
                Some("decline") => serde_json::Value::String("decline".to_string()),
                _ => {
                    if is_allow {
                        serde_json::Value::String("accept".to_string())
                    } else {
                        serde_json::Value::String("decline".to_string())
                    }
                }
            };
            serde_json::json!({
                "jsonrpc": "2.0",
                "id": rpc_id,
                "result": { "decision": decision }
            })
        }
        PendingInteractionMeta::CodexFileChangeApproval { rpc_id } => {
            let decision = match sel {
                Some("acceptForSession") => "acceptForSession",
                Some("accept") => "accept",
                Some("cancel") => "cancel",
                Some("decline") => "decline",
                _ => {
                    if is_allow {
                        "accept"
                    } else {
                        "decline"
                    }
                }
            };
            serde_json::json!({
                "jsonrpc": "2.0",
                "id": rpc_id,
                "result": { "decision": decision }
            })
        }
        PendingInteractionMeta::CodexPermissionsApproval {
            rpc_id,
            requested_permissions,
        } => {
            let result = if is_allow {
                let scope = if sel == Some("acceptForSession") {
                    "session"
                } else {
                    "turn"
                };
                serde_json::json!({
                    "permissions": requested_permissions,
                    "scope": scope
                })
            } else {
                serde_json::json!({ "permissions": {} })
            };
            serde_json::json!({
                "jsonrpc": "2.0",
                "id": rpc_id,
                "result": result
            })
        }
        PendingInteractionMeta::CodexUserInput { rpc_id } => {
            let mut answers_map = serde_json::Map::new();
            if is_allow {
                if let Some(answers) = resp.answers.as_ref() {
                    for (qid, vals) in answers {
                        answers_map.insert(
                            qid.clone(),
                            serde_json::json!({ "answers": vals }),
                        );
                    }
                }
            }
            serde_json::json!({
                "jsonrpc": "2.0",
                "id": rpc_id,
                "result": { "answers": serde_json::Value::Object(answers_map) }
            })
        }
        PendingInteractionMeta::CodexMcpElicitation { rpc_id } => {
            let result = if is_allow {
                let content = resp
                    .updated_input
                    .clone()
                    .unwrap_or_else(|| serde_json::json!({}));
                serde_json::json!({ "action": "accept", "content": content })
            } else {
                serde_json::json!({ "action": "decline" })
            };
            serde_json::json!({
                "jsonrpc": "2.0",
                "id": rpc_id,
                "result": result
            })
        }
        PendingInteractionMeta::AgyPermission { rpc_id } => {
            let outcome = if let Some(opt_id) = sel {
                if !is_allow && opt_id == "cancel" {
                    serde_json::json!({ "outcome": "cancelled" })
                } else {
                    serde_json::json!({ "outcome": "selected", "optionId": opt_id })
                }
            } else if is_allow {
                serde_json::json!({ "outcome": "selected", "optionId": "allow" })
            } else {
                serde_json::json!({ "outcome": "cancelled" })
            };
            serde_json::json!({
                "jsonrpc": "2.0",
                "id": rpc_id,
                "result": { "outcome": outcome }
            })
        }
        PendingInteractionMeta::AgyElicitation { rpc_id, field_meta } => {
            let result = if is_allow {
                let mut content = serde_json::Map::new();
                if let Some(answers) = resp.answers.as_ref() {
                    for (field_id, vals) in answers {
                        if vals.is_empty() {
                            continue;
                        }
                        let is_multi = field_meta
                            .get(field_id)
                            .map(|(m, _)| *m)
                            .unwrap_or(false);
                        if is_multi {
                            content.insert(
                                field_id.clone(),
                                serde_json::Value::Array(
                                    vals.iter()
                                        .cloned()
                                        .map(serde_json::Value::String)
                                        .collect(),
                                ),
                            );
                        } else {
                            content.insert(
                                field_id.clone(),
                                serde_json::Value::String(vals[0].clone()),
                            );
                        }
                    }
                }
                if let Some(others) = resp.other_answers.as_ref() {
                    for (other_key, text) in others {
                        let trimmed = text.trim();
                        if !trimmed.is_empty() {
                            content.insert(
                                other_key.clone(),
                                serde_json::Value::String(trimmed.to_string()),
                            );
                        }
                    }
                }
                serde_json::json!({
                    "action": "accept",
                    "content": serde_json::Value::Object(content)
                })
            } else {
                serde_json::json!({ "action": "decline" })
            };
            serde_json::json!({
                "jsonrpc": "2.0",
                "id": rpc_id,
                "result": result
            })
        }
    }
}

#[derive(Default)]
pub struct ChatManager {
    active_cancels: Mutex<HashMap<String, oneshot::Sender<()>>>,
    active_interactions: Mutex<HashMap<String, ActiveInteractionSession>>,
}

impl ChatManager {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn active_count(&self) -> usize {
        self.active_cancels
            .lock()
            .map(|g| g.len())
            .unwrap_or(0)
    }

    pub(crate) fn register_cancel(&self, run_id: &str, tx: oneshot::Sender<()>) {
        let mut guard = self.active_cancels.lock().expect("cancel mutex poisoned");
        guard.insert(run_id.to_string(), tx);
    }

    pub(crate) fn unregister_cancel(&self, run_id: &str) {
        let mut guard = self.active_cancels.lock().expect("cancel mutex poisoned");
        guard.remove(run_id);
    }

    pub(crate) fn register_interaction_session(
        &self,
        run_id: &str,
        source: CliSource,
        stdin_tx: mpsc::UnboundedSender<String>,
        emit: StreamEmitFn,
    ) {
        if let Ok(mut guard) = self.active_interactions.lock() {
            guard.insert(
                run_id.to_string(),
                ActiveInteractionSession {
                    source,
                    stdin_tx,
                    emit,
                    pending: HashMap::new(),
                },
            );
        }
    }

    pub(crate) fn unregister_interaction_session(&self, run_id: &str) {
        if let Ok(mut guard) = self.active_interactions.lock() {
            guard.remove(run_id);
        }
    }

    pub(crate) fn register_pending_interaction(
        &self,
        run_id: &str,
        request_id: String,
        meta: PendingInteractionMeta,
    ) {
        if let Ok(mut guard) = self.active_interactions.lock() {
            if let Some(session) = guard.get_mut(run_id) {
                session.pending.insert(request_id, meta);
            }
        }
    }

    pub(crate) fn remove_pending_interaction(&self, run_id: &str, request_id: &str) {
        if let Ok(mut guard) = self.active_interactions.lock() {
            if let Some(session) = guard.get_mut(run_id) {
                session.pending.remove(request_id);
            }
        }
    }

    pub fn cancel(&self, run_id: &str) -> bool {
        if let Ok(mut interactions) = self.active_interactions.lock() {
            interactions.remove(run_id);
        }
        let mut guard = self.active_cancels.lock().expect("cancel mutex poisoned");
        if let Some(tx) = guard.remove(run_id) {
            let _ = tx.send(());
            true
        } else {
            false
        }
    }

    pub fn cancel_all(&self) {
        if let Ok(mut interactions) = self.active_interactions.lock() {
            interactions.clear();
        }
        let mut guard = self.active_cancels.lock().expect("cancel mutex poisoned");
        for (_, tx) in guard.drain() {
            let _ = tx.send(());
        }
    }

    /// Write a real-time interaction response (Claude `control_response`, Codex JSON-RPC
    /// approval/input response, or Agy ACP permission/elicitation response) back to the live CLI.
    pub fn respond_interaction(&self, resp: ChatInteractionResponse) -> Result<()> {
        let (stdin_tx, emit, meta) = {
            let mut guard = self
                .active_interactions
                .lock()
                .expect("interaction mutex poisoned");
            let session = guard
                .get_mut(&resp.run_id)
                .ok_or_else(|| anyhow!("当前会话已结束或不支持交互回复"))?;
            let meta = match session.pending.remove(&resp.request_id) {
                Some(m) => m,
                None if session.source == CliSource::Claude => PendingInteractionMeta::Claude,
                None => return Err(anyhow!("交互请求已过期或不存在")),
            };
            (session.stdin_tx.clone(), session.emit.clone(), meta)
        };

        let payload = serde_json::to_string(&build_interaction_wire_response(&meta, &resp))?;
        stdin_tx
            .send(payload)
            .map_err(|_| anyhow!("CLI 输入通道已关闭"))?;

        let status_msg = if resp.behavior.eq_ignore_ascii_case("allow") {
            "已提交确认，等待模型继续…"
        } else {
            "已拒绝请求，等待模型继续…"
        };
        emit(ChatStreamEvent::InteractionResolved {
            run_id: resp.run_id.clone(),
            request_id: resp.request_id.clone(),
        });
        emit(ChatStreamEvent::Status {
            run_id: resp.run_id,
            stage: "thinking".to_string(),
            message: status_msg.to_string(),
        });
        Ok(())
    }

    /// Execute a CLI chat turn asynchronously, streaming parsed events to `emit`.
    pub async fn run_turn<F>(
        self: &Arc<Self>,
        req: ChatRequest,
        emit: F,
    ) -> Result<Option<String>>
    where
        F: Fn(ChatStreamEvent) + Send + Sync + 'static,
    {
        let emit: StreamEmitFn = Arc::new(emit);
        if req.interactive_control {
            match req.source {
                CliSource::Codex => {
                    return codex_rpc::run_codex_interactive_turn(self, req, emit).await;
                }
                CliSource::Agy => {
                    return agy_acp::run_agy_interactive_turn(self, req, emit).await;
                }
                CliSource::Claude => {}
            }
        }
        let built = build_cli_command(&req);
        let search_paths = resolve_login_path().await;

        let bin_path = resolve_executable(built.binary_name, &search_paths)
            .ok_or_else(|| anyhow!("未找到可执行文件 `{}`，请确认已安装该 CLI", built.binary_name))?;

        let joined_path = join_paths_prioritizing(&bin_path, &search_paths);
        let (program, prefix_args) = prepare_cli_command(&bin_path, &search_paths);

        let use_stdin = built.stdin_initial_line.is_some();
        let mut cmd = Command::new(&program);
        cmd.args(&prefix_args)
            .args(&built.args)
            .current_dir(&built.cwd)
            .env_remove("CLAUDECODE")
            .stdin(if use_stdin {
                Stdio::piped()
            } else {
                Stdio::null()
            })
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        #[cfg(windows)]
        {
            cmd.creation_flags(CREATE_NO_WINDOW);
        }
        if let Some(p) = joined_path {
            cmd.env("PATH", p);
        }
        for (k, v) in &built.env_overrides {
            cmd.env(k, v);
        }

        let mut child = cmd
            .spawn()
            .map_err(|e| anyhow!("启动 `{}` 失败: {e}", built.binary_name))?;

        let (cancel_tx, mut cancel_rx) = oneshot::channel::<()>();
        {
            let mut guard = self.active_cancels.lock().expect("cancel mutex poisoned");
            guard.insert(req.run_id.clone(), cancel_tx);
        }

        let mut local_stdin_tx: Option<mpsc::UnboundedSender<String>> = None;
        let stdin_task = if let Some(initial_line) = built.stdin_initial_line {
            let (stdin_tx, mut stdin_rx) = mpsc::unbounded_channel::<String>();
            let _ = stdin_tx.send(initial_line);
            self.register_interaction_session(
                &req.run_id,
                req.source,
                stdin_tx.clone(),
                emit.clone(),
            );
            local_stdin_tx = Some(stdin_tx);
            child.stdin.take().map(|mut stdin_pipe| {
                tokio::spawn(async move {
                    while let Some(line) = stdin_rx.recv().await {
                        if stdin_pipe.write_all(line.as_bytes()).await.is_err() {
                            break;
                        }
                        if stdin_pipe.write_all(b"\n").await.is_err() {
                            break;
                        }
                        if stdin_pipe.flush().await.is_err() {
                            break;
                        }
                    }
                    let _ = stdin_pipe.shutdown().await;
                })
            })
        } else {
            None
        };

        emit(ChatStreamEvent::Started {
            run_id: req.run_id.clone(),
            source: req.source,
            native_session_id: req.native_session_id.clone(),
            command_preview: built.preview,
        });

        let stdout = child.stdout.take();
        let stderr = child.stderr.take();

        let stderr_lines = Arc::new(Mutex::new(Vec::<String>::new()));
        let suppressed_stderr_lines = Arc::new(Mutex::new(Vec::<String>::new()));
        let req_source = req.source;
        let stderr_task = stderr.map(|err_pipe| {
            let emit_err = emit.clone();
            let run_id = req.run_id.clone();
            let buf = stderr_lines.clone();
            let suppressed_buf = suppressed_stderr_lines.clone();
            tokio::spawn(async move {
                let mut reader = BufReader::new(err_pipe).lines();
                while let Ok(Some(line)) = reader.next_line().await {
                    let trimmed = line.trim().to_string();
                    if trimmed.is_empty() {
                        continue;
                    }
                    if is_ignorable_cli_stderr(req_source, &trimmed) {
                        let stripped = strip_ansi_codes(&trimmed);
                        let clean = stripped.trim();
                        if !clean.is_empty() && !is_codex_stdin_info(req_source, clean) {
                            if let Ok(mut g) = suppressed_buf.lock() {
                                if g.len() < 20 {
                                    g.push(trimmed);
                                }
                            }
                        }
                        continue;
                    }
                    if let Ok(mut g) = buf.lock() {
                        if g.len() < 40 {
                            g.push(trimmed.clone());
                        }
                    }
                    emit_err(ChatStreamEvent::StderrLine {
                        run_id: run_id.clone(),
                        line: trimmed,
                    });
                }
            })
        });

        let initial_native_id = if req.fork_session {
            None
        } else {
            req.native_session_id.clone()
        };
        let mut parse_state = StreamParseState::new(req.source, initial_native_id);
        let mut cancelled = false;

        if let Some(out_pipe) = stdout {
            let mut reader = BufReader::new(out_pipe).lines();
            loop {
                tokio::select! {
                    _ = &mut cancel_rx => {
                        cancelled = true;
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
                        break;
                    }
                    line_res = reader.next_line() => {
                        match line_res {
                            Ok(Some(line)) => {
                                let events = parse_stream_line(&req.run_id, &line, &mut parse_state);
                                for ev in events {
                                    emit(ev);
                                }
                                if parse_state.received_result && local_stdin_tx.is_some() {
                                    if let Ok(mut interactions) = self.active_interactions.lock() {
                                        interactions.remove(&req.run_id);
                                    }
                                    drop(local_stdin_tx.take());
                                }
                            }
                            Ok(None) => break,
                            Err(_) => break,
                        }
                    }
                }
            }
        }

        if let Ok(mut interactions) = self.active_interactions.lock() {
            interactions.remove(&req.run_id);
        }
        drop(local_stdin_tx.take());

        let status = child.wait().await.ok();
        if let Some(t) = stdin_task {
            let _ = t.await;
        }
        if let Some(t) = stderr_task {
            let _ = t.await;
        }

        {
            let mut guard = self.active_cancels.lock().expect("cancel mutex poisoned");
            guard.remove(&req.run_id);
        }

        let exit_code = status.and_then(|s| s.code()).unwrap_or(-1);
        let native_sid = parse_state.resolved_native_id.clone();
        let full_sid = native_sid
            .as_ref()
            .map(|id| format!("{}:{id}", req.source.as_str()));

        let error = if cancelled {
            Some("已手动停止生成".to_string())
        } else if exit_code != 0 {
            let tail = stderr_lines
                .lock()
                .ok()
                .map(|v| v.join("\n"))
                .unwrap_or_default();
            if tail.is_empty() {
                let suppressed_tail = suppressed_stderr_lines
                    .lock()
                    .ok()
                    .map(|v| v.join("\n"))
                    .unwrap_or_default();
                if suppressed_tail.is_empty() {
                    Some(format!("进程异常退出 (exit code {exit_code})"))
                } else {
                    Some(suppressed_tail)
                }
            } else {
                Some(tail)
            }
        } else {
            None
        };

        emit(ChatStreamEvent::Completed {
            run_id: req.run_id,
            exit_code,
            native_session_id: native_sid,
            session_id: full_sid.clone(),
            error,
        });

        Ok(full_sid)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn builds_commands_with_modes_and_reasoning_effort() {
        let req_claude = ChatRequest {
            run_id: "r1".into(),
            source: CliSource::Claude,
            native_session_id: Some("abc-123".into()),
            workspace_path: None,
            model: Some("sonnet".into()),
            execution_mode: ExecutionMode::AcceptEdits,
            reasoning_effort: ReasoningEffort::High,
            fork_session: false,
            codex_remote_addr: None,
            max_turns: Some(1),
            rewrite_from_message_index: None,
            attachments: Vec::new(),
            interactive_control: false,
            prompt: "hello".into(),
        };
        let c = build_cli_command(&req_claude);
        assert_eq!(c.binary_name, "claude");
        assert!(c.args.contains(&"--permission-mode".to_string()));
        assert!(c.args.contains(&"acceptEdits".to_string()));
        assert!(c.args.windows(2).any(|w| w == ["--max-turns", "1"]));
        assert!(c
            .env_overrides
            .contains(&("MAX_THINKING_TOKENS".into(), "20000".into())));

        let req_codex = ChatRequest {
            run_id: "r2".into(),
            source: CliSource::Codex,
            native_session_id: None,
            workspace_path: None,
            model: Some("gpt-5.4".into()),
            execution_mode: ExecutionMode::Plan,
            reasoning_effort: ReasoningEffort::Xhigh,
            fork_session: false,
            codex_remote_addr: None,
            max_turns: None,
            rewrite_from_message_index: None,
            attachments: Vec::new(),
            interactive_control: false,
            prompt: "hi".into(),
        };
        let cx = build_cli_command(&req_codex);
        assert!(cx.args.contains(&"-s".to_string()));
        assert!(cx.args.contains(&"read-only".to_string()));
        assert!(cx.args.contains(&"model_reasoning_effort=xhigh".to_string()));

        let req_codex_fork = ChatRequest {
            run_id: "r2b".into(),
            source: CliSource::Codex,
            native_session_id: Some("01a28a6f-f5f4-7120-811f-65709add5e6b".into()),
            workspace_path: None,
            model: None,
            execution_mode: ExecutionMode::Default,
            reasoning_effort: ReasoningEffort::Default,
            fork_session: true,
            codex_remote_addr: None,
            max_turns: None,
            rewrite_from_message_index: None,
            attachments: Vec::new(),
            interactive_control: false,
            prompt: "continue".into(),
        };
        let cxf = build_cli_command(&req_codex_fork);
        assert_eq!(cxf.args[0], "exec");
        assert_eq!(cxf.args[1], "fork");
        assert!(!cxf.args.contains(&"--all".to_string()));
        assert!(cxf.args.contains(&"--json".to_string()));
        assert_eq!(
            cxf.args.last().map(String::as_str),
            Some("continue")
        );

        let req_agy = ChatRequest {
            run_id: "r3".into(),
            source: CliSource::Agy,
            native_session_id: Some("conv-1".into()),
            workspace_path: None,
            model: Some("gemini-4-neon".into()),
            execution_mode: ExecutionMode::Auto,
            reasoning_effort: ReasoningEffort::Medium,
            fork_session: false,
            codex_remote_addr: None,
            max_turns: None,
            rewrite_from_message_index: None,
            attachments: Vec::new(),
            interactive_control: false,
            prompt: "你好".into(),
        };
        let ag = build_cli_command(&req_agy);
        assert_eq!(ag.binary_name, "agy");
        assert_eq!(ag.args[0], "--output-format");
        assert_eq!(ag.args[1], "stream-json");
        assert!(ag.args.contains(&"gemini-4-neon-medium".to_string()));
        assert!(!ag.args.contains(&"--effort".to_string()));
        assert_eq!(ag.args.last().map(String::as_str), Some("-p=你好"));

        let grouped = group_agy_models(vec![
            ("gemini-4-neon-high".into(), "Gemini 4 Neon (High)".into()),
            ("gemini-4-neon-low".into(), "Gemini 4 Neon (Low)".into()),
            ("gemini-4-neon-xhigh".into(), "Gemini 4 Neon (XHigh)".into()),
        ]);
        assert_eq!(grouped.len(), 1);
        assert_eq!(grouped[0].id, "gemini-4-neon");
        assert_eq!(grouped[0].label, "Gemini 4 Neon");
        assert_eq!(grouped[0].supported_efforts, vec!["low", "high", "xhigh"]);

        let tmp = std::env::temp_dir().join(format!(
            "cli-orbit-agy-traj-test-{}",
            std::process::id()
        ));
        let conv_dir = tmp.join("conversations");
        std::fs::create_dir_all(&conv_dir).unwrap();
        std::fs::write(conv_dir.join("cli-conv-1.db"), b"").unwrap();
        assert!(agy_cli_has_trajectory_in(&tmp, "cli-conv-1"));
        assert!(!agy_cli_has_trajectory_in(&tmp, "desktop-only-conv"));
        let _ = std::fs::remove_dir_all(&tmp);

        let codex_tmp = std::env::temp_dir().join(format!(
            "cli-orbit-codex-lock-test-{}",
            std::process::id()
        ));
        let lock_dir = codex_tmp.join("thread-writer-locks");
        std::fs::create_dir_all(&lock_dir).unwrap();
        let lock_file_path = lock_dir.join("thread-1.lock");
        let holder = std::fs::File::create(&lock_file_path).unwrap();
        assert!(!codex_thread_has_active_writer_in(&codex_tmp, "thread-1"));
        holder.lock().unwrap();
        assert!(codex_thread_has_active_writer_in(&codex_tmp, "thread-1"));
        holder.unlock().unwrap();
        drop(holder);
        assert!(!codex_thread_has_active_writer_in(&codex_tmp, "thread-1"));
        let _ = std::fs::remove_dir_all(&codex_tmp);
    }

    #[test]
    fn parses_codex_config_and_catalog_models() {
        let tmp = std::env::temp_dir().join(format!(
            "cli-orbit-codex-cfg-test-{}",
            std::process::id()
        ));
        std::fs::create_dir_all(&tmp).unwrap();
        let catalog_path = tmp.join("catalog.json");
        std::fs::write(
            &catalog_path,
            r#"{
              "models": [
                {
                  "slug": "deepseek-flash",
                  "display_name": "DeepSeek V4.1 Flash",
                  "supported_reasoning_levels": [
                    {"effort": "low"},
                    {"effort": "high"},
                    {"effort": "max"}
                  ]
                }
              ]
            }"#,
        )
        .unwrap();
        std::fs::write(
            tmp.join("config.toml"),
            format!(
                "model = \"deepseek-flash\"\nmodel_catalog_json = \"{}\"\n[desktop]\nmodel = \"ignored\"\n",
                catalog_path.to_string_lossy()
            ),
        )
        .unwrap();

        let (def, models) = parse_codex_config_and_catalog(&tmp);
        assert_eq!(def.as_deref(), Some("deepseek-flash"));
        assert_eq!(models.len(), 1);
        assert_eq!(models[0].label, "DeepSeek V4.1 Flash");
        assert_eq!(models[0].supported_efforts, vec!["low", "high", "xhigh"]);
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn parses_claude_settings_default_model_alias() {
        let tmp = std::env::temp_dir().join(format!(
            "cli-orbit-claude-cfg-test-{}",
            std::process::id()
        ));
        std::fs::create_dir_all(&tmp).unwrap();
        std::fs::write(
            tmp.join("settings.json"),
            r#"{
              "env": {
                "ANTHROPIC_DEFAULT_SONNET_MODEL": "deepseek-flash[1m]",
                "ANTHROPIC_DEFAULT_OPUS_MODEL": "deepseek-v4-pro[1m]",
                "ANTHROPIC_DEFAULT_OPUS_MODEL_NAME": "deepseek-v4-pro"
              },
              "model": "sonnet"
            }"#,
        )
        .unwrap();
        let (def, extra) = parse_claude_settings_models(&tmp);
        assert_eq!(def.as_deref(), Some("deepseek-flash[1m]"));
        assert!(extra.iter().any(|(id, l)| id == "deepseek-v4-pro[1m]" && l == "deepseek-v4-pro"));

        std::fs::write(tmp.join("settings.json"), r#"{"model": "opus"}"#).unwrap();
        let (def2, _) = parse_claude_settings_models(&tmp);
        assert_eq!(def2.as_deref(), Some("opus"));
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn filters_non_fatal_mcp_oauth_stderr_noise() {
        let plain = r#"rmcp::transport::worker: worker quit with fatal: Transport channel closed, when AuthRequired(AuthRequiredError { www_authenticate_header: "Bearer resource_metadata=\"https://mcp.postman.com/.well-known/oauth-protected-resource/mcp\"" })"#;
        let timestamped = format!("2026-12-28T13:37:09Z ERROR {plain}");
        let ansi = format!("\x1b[2m2026-12-28T13:37:09Z\x1b[0m \x1b[31mERROR\x1b[0m {plain}");

        assert!(is_ignorable_cli_stderr(CliSource::Codex, plain));
        assert!(is_ignorable_cli_stderr(CliSource::Codex, &timestamped));
        assert!(is_ignorable_cli_stderr(CliSource::Codex, &ansi));
        assert!(is_ignorable_cli_stderr(CliSource::Claude, plain));
        assert!(is_ignorable_cli_stderr(
            CliSource::Codex,
            "Reading additional input from stdin. Close stdin to start the turn."
        ));

        assert!(!is_ignorable_cli_stderr(
            CliSource::Codex,
            "Error: 401 Unauthorized"
        ));
        assert!(!is_ignorable_cli_stderr(
            CliSource::Codex,
            "fatal: not a git repository"
        ));
        assert!(!is_ignorable_cli_stderr(
            CliSource::Codex,
            "thread 'main' panicked at src/main.rs:12:5"
        ));
    }

    #[test]
    fn builds_cli_attachment_flags_and_extracts_blocks() {
        let base = std::env::temp_dir().join(format!("cli-orbit-att-test-{}", std::process::id()));
        let ws = base.join("ws");
        let ext = base.join("ext");
        std::fs::create_dir_all(&ws).unwrap();
        std::fs::create_dir_all(&ext).unwrap();

        let img_path = ext.join("shot.png");
        let doc_path = ext.join("spec.md");
        let svg_path = ext.join("icon.svg");
        let inner_path = ws.join("inside.txt");
        std::fs::write(&img_path, b"png").unwrap();
        std::fs::write(&doc_path, b"md").unwrap();
        std::fs::write(&svg_path, b"<svg/>").unwrap();
        std::fs::write(&inner_path, b"txt").unwrap();

        let img_s = img_path.to_string_lossy().to_string();
        let doc_s = doc_path.to_string_lossy().to_string();
        let svg_s = svg_path.to_string_lossy().to_string();
        let inner_s = inner_path.to_string_lossy().to_string();
        let ext_s = ext.to_string_lossy().to_string();

        let prompt_with_block = format!(
            "<attached_files>\n- {img_s}\n- {doc_s}\n- {img_s}\n</attached_files>\n\nAnalyze these"
        );
        let parsed = extract_attached_file_paths(&prompt_with_block);
        assert_eq!(parsed, vec![img_s.clone(), doc_s.clone()]);

        let attachments = build_attachments_from_paths(&[
            img_s.clone(),
            doc_s.clone(),
            svg_s.clone(),
            inner_s.clone(),
        ]);
        assert!(!is_raster_image_path(&svg_s));

        // Claude: --add-dir before "--", no duplicate <attached_files> block
        let claude_cmd = build_cli_command(&ChatRequest {
            run_id: "r1".into(),
            source: CliSource::Claude,
            native_session_id: None,
            workspace_path: Some(ws.to_string_lossy().to_string()),
            model: None,
            execution_mode: ExecutionMode::Default,
            reasoning_effort: ReasoningEffort::Default,
            fork_session: false,
            codex_remote_addr: None,
            max_turns: None,
            rewrite_from_message_index: None,
            attachments: attachments.clone(),
            interactive_control: false,
            prompt: prompt_with_block.clone(),
        });
        let add_dir_pos = claude_cmd.args.iter().position(|a| a == "--add-dir").unwrap();
        let disallow_pos = claude_cmd
            .args
            .iter()
            .position(|a| a == "--disallowedTools=AskUserQuestion")
            .unwrap();
        let sep_pos = claude_cmd.args.iter().position(|a| a == "--").unwrap();
        assert!(disallow_pos < sep_pos);
        assert!(add_dir_pos < sep_pos);
        assert_eq!(claude_cmd.args[add_dir_pos + 1], ext_s);
        let claude_add_dir_count = claude_cmd.args.iter().filter(|a| *a == "--add-dir").count();
        assert_eq!(claude_add_dir_count, 1);
        let claude_prompt = claude_cmd.args.last().unwrap();
        assert_eq!(claude_prompt.matches("<attached_files>").count(), 1);
        assert!(claude_prompt.contains(&svg_s));
        assert!(claude_prompt.contains(&inner_s));

        // Codex fresh: -i for raster image only before --json, --add-dir before -C
        let codex_fresh = build_cli_command(&ChatRequest {
            run_id: "r2".into(),
            source: CliSource::Codex,
            native_session_id: None,
            workspace_path: Some(ws.to_string_lossy().to_string()),
            model: None,
            execution_mode: ExecutionMode::Default,
            reasoning_effort: ReasoningEffort::Default,
            fork_session: false,
            codex_remote_addr: None,
            max_turns: None,
            rewrite_from_message_index: None,
            attachments: attachments.clone(),
            interactive_control: false,
            prompt: "Review".into(),
        });
        let i_pos = codex_fresh.args.iter().position(|a| a == "-i").unwrap();
        let json_pos = codex_fresh.args.iter().position(|a| a == "--json").unwrap();
        let ad_pos = codex_fresh.args.iter().position(|a| a == "--add-dir").unwrap();
        let c_pos = codex_fresh.args.iter().position(|a| a == "-C").unwrap();
        assert!(i_pos < json_pos);
        assert_eq!(codex_fresh.args[i_pos + 1], img_s);
        assert_eq!(codex_fresh.args.iter().filter(|a| *a == "-i").count(), 1);
        assert!(ad_pos < c_pos);
        assert_eq!(codex_fresh.args[ad_pos + 1], ext_s);
        assert!(codex_fresh.args.last().unwrap().contains("<attached_files>"));

        // Codex resume: -i before --json, NO --add-dir
        let codex_resume = build_cli_command(&ChatRequest {
            run_id: "r3".into(),
            source: CliSource::Codex,
            native_session_id: Some("thread-1".into()),
            workspace_path: Some(ws.to_string_lossy().to_string()),
            model: None,
            execution_mode: ExecutionMode::Default,
            reasoning_effort: ReasoningEffort::Default,
            fork_session: false,
            codex_remote_addr: None,
            max_turns: None,
            rewrite_from_message_index: None,
            attachments: attachments.clone(),
            interactive_control: false,
            prompt: "Follow up".into(),
        });
        let resume_pos = codex_resume.args.iter().position(|a| a == "resume").unwrap();
        let ri_pos = codex_resume.args.iter().position(|a| a == "-i").unwrap();
        let rjson_pos = codex_resume.args.iter().position(|a| a == "--json").unwrap();
        assert!(resume_pos < ri_pos && ri_pos < rjson_pos);
        assert!(!codex_resume.args.iter().any(|a| a == "--add-dir"));

        // Codex fork: -i before --json, NO --add-dir
        let codex_fork = build_cli_command(&ChatRequest {
            run_id: "r4".into(),
            source: CliSource::Codex,
            native_session_id: Some("thread-1".into()),
            workspace_path: Some(ws.to_string_lossy().to_string()),
            model: None,
            execution_mode: ExecutionMode::Default,
            reasoning_effort: ReasoningEffort::Default,
            fork_session: true,
            codex_remote_addr: None,
            max_turns: None,
            rewrite_from_message_index: None,
            attachments: attachments.clone(),
            interactive_control: false,
            prompt: "Fork".into(),
        });
        let fork_pos = codex_fork.args.iter().position(|a| a == "fork").unwrap();
        let fi_pos = codex_fork.args.iter().position(|a| a == "-i").unwrap();
        let fjson_pos = codex_fork.args.iter().position(|a| a == "--json").unwrap();
        assert!(fork_pos < fi_pos && fi_pos < fjson_pos);
        assert!(!codex_fork.args.iter().any(|a| a == "--add-dir"));

        // Agy: --add-dir before -p=
        let agy_cmd = build_cli_command(&ChatRequest {
            run_id: "r5".into(),
            source: CliSource::Agy,
            native_session_id: None,
            workspace_path: Some(ws.to_string_lossy().to_string()),
            model: None,
            execution_mode: ExecutionMode::Default,
            reasoning_effort: ReasoningEffort::Default,
            fork_session: false,
            codex_remote_addr: None,
            max_turns: None,
            rewrite_from_message_index: None,
            attachments,
            interactive_control: false,
            prompt: "Check".into(),
        });
        let agy_ad_pos = agy_cmd.args.iter().position(|a| a == "--add-dir").unwrap();
        let agy_p_pos = agy_cmd.args.iter().position(|a| a.starts_with("-p=")).unwrap();
        assert!(agy_ad_pos < agy_p_pos);
        assert_eq!(agy_cmd.args[agy_ad_pos + 1], ext_s);

        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn validates_codex_thread_uuid() {
        assert!(is_codex_thread_uuid("01a28a6f-f5f4-7120-811f-65709add5e6b"));
        assert!(is_codex_thread_uuid("  550E8400-E29B-41D4-A716-446655440000  "));
        assert!(!is_codex_thread_uuid(""));
        assert!(!is_codex_thread_uuid("thread-1"));
        assert!(!is_codex_thread_uuid("01a28a6f-f5f4-7120-811f-65709add5e6")); // too short
        assert!(!is_codex_thread_uuid("01a28a6f_f5f4_7120_811f_65709add5e6b")); // wrong separator
        assert!(!is_codex_thread_uuid("01a28a6f-f5f4-7120-811f-65709add5e6g")); // non-hex
    }

    #[cfg(unix)]
    #[test]
    fn detects_live_codex_app_server_socket() {
        use std::os::unix::net::UnixListener;

        // macOS SUN_LEN is 104 bytes; use `/tmp` so `<dir>/app-server-control/app-server-control.sock` fits.
        let tmp = PathBuf::from(format!("/tmp/cso-{}", std::process::id()));
        let sock_dir = tmp.join("app-server-control");
        let _ = std::fs::remove_dir_all(&tmp);
        std::fs::create_dir_all(&sock_dir).unwrap();
        let sock_path = sock_dir.join("app-server-control.sock");

        // Missing socket -> None
        assert_eq!(codex_app_server_remote_addr_in(&tmp), None);

        // Live listener -> Some("unix://<path>")
        let listener = UnixListener::bind(&sock_path).unwrap();
        let expected = format!("unix://{}", sock_path.display());
        assert_eq!(
            codex_app_server_remote_addr_in(&tmp).as_deref(),
            Some(expected.as_str())
        );

        // Dropped listener (stale socket file) -> None
        drop(listener);
        assert_eq!(codex_app_server_remote_addr_in(&tmp), None);

        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn builds_codex_remote_resume_and_enforces_constraints() {
        let uuid = "01a28a6f-f5f4-7120-811f-65709add5e6b";
        let remote = "unix:///tmp/codex.sock";

        let base_req = ChatRequest {
            run_id: "rm1".into(),
            source: CliSource::Codex,
            native_session_id: Some(uuid.into()),
            workspace_path: None,
            model: Some("deepseek-flash".into()),
            execution_mode: ExecutionMode::Default,
            reasoning_effort: ReasoningEffort::High,
            fork_session: false,
            codex_remote_addr: Some(remote.into()),
            max_turns: None,
            rewrite_from_message_index: None,
            attachments: Vec::new(),
            interactive_control: false,
            prompt: "next question".into(),
        };
        assert!(can_use_codex_remote_resume(&base_req));
        let cmd = build_cli_command(&base_req);
        assert_eq!(
            cmd.args,
            vec![
                "exec",
                "resume",
                "--remote",
                remote,
                "--json",
                "--skip-git-repo-check",
                "-m",
                "deepseek-flash",
                "-c",
                "model_reasoning_effort=high",
                uuid,
                "next question",
            ]
        );
        assert!(!cmd.args.iter().any(|a| a == "--all"));
        assert!(!cmd.args.iter().any(|a| a == "-i"));
        assert!(!cmd.args.iter().any(|a| a == "--dangerously-bypass-approvals-and-sandbox"));

        // Auto mode disallows --remote resume
        let mut auto_req = base_req.clone();
        auto_req.execution_mode = ExecutionMode::Auto;
        assert!(!can_use_codex_remote_resume(&auto_req));
        let auto_cmd = build_cli_command(&auto_req);
        assert!(!auto_cmd.args.iter().any(|a| a == "--remote"));
        assert!(auto_cmd.args.iter().any(|a| a == "--dangerously-bypass-approvals-and-sandbox"));

        // Non-UUID ID disallows --remote resume
        let mut named_req = base_req.clone();
        named_req.native_session_id = Some("my-session-name".into());
        assert!(!can_use_codex_remote_resume(&named_req));
        let named_cmd = build_cli_command(&named_req);
        assert!(!named_cmd.args.iter().any(|a| a == "--remote"));
        assert!(named_cmd.args.iter().any(|a| a == "--all"));

        // fork_session disallows --remote resume
        let mut fork_req = base_req.clone();
        fork_req.fork_session = true;
        assert!(!can_use_codex_remote_resume(&fork_req));
        let fork_cmd = build_cli_command(&fork_req);
        assert_eq!(fork_cmd.args[1], "fork");
        assert!(!fork_cmd.args.iter().any(|a| a == "--remote"));

        // Raster image attachment disallows --remote resume
        let img_tmp = std::env::temp_dir().join(format!("cso-rm-img-{}.png", std::process::id()));
        std::fs::write(&img_tmp, b"png").unwrap();
        let mut img_req = base_req;
        img_req.attachments = vec![ChatAttachment {
            path: img_tmp.to_string_lossy().to_string(),
            name: "img.png".into(),
            size: 3,
            is_image: true,
        }];
        assert!(!can_use_codex_remote_resume(&img_req));
        let img_cmd = build_cli_command(&img_req);
        assert!(!img_cmd.args.iter().any(|a| a == "--remote"));
        assert!(img_cmd.args.iter().any(|a| a == "-i"));
        let _ = std::fs::remove_file(&img_tmp);
    }

    #[test]
    fn builds_claude_interactive_stream_json_command_and_preview() {
        let req = ChatRequest {
            run_id: "int1".into(),
            source: CliSource::Claude,
            native_session_id: Some("sess-42".into()),
            workspace_path: None,
            model: Some("sonnet".into()),
            execution_mode: ExecutionMode::Plan,
            reasoning_effort: ReasoningEffort::Default,
            fork_session: false,
            codex_remote_addr: None,
            max_turns: None,
            rewrite_from_message_index: None,
            attachments: Vec::new(),
            interactive_control: true,
            prompt: "帮我重构认证模块".into(),
        };
        let cmd = build_cli_command(&req);
        assert_eq!(cmd.binary_name, "claude");
        assert!(cmd.args.windows(2).any(|w| w == ["--input-format", "stream-json"]));
        assert!(cmd.args.windows(2).any(|w| w == ["--output-format", "stream-json"]));
        assert!(cmd
            .args
            .windows(2)
            .any(|w| w == ["--permission-prompt-tool", "stdio"]));
        assert!(!cmd.args.iter().any(|a| a.contains("disallowedTools")));
        assert!(!cmd.args.iter().any(|a| a == "--"));
        assert!(!cmd.args.iter().any(|a| a == "帮我重构认证模块"));

        let initial_line = cmd
            .stdin_initial_line
            .expect("interactive claude must provide stdin_initial_line");
        let parsed: serde_json::Value = serde_json::from_str(&initial_line).unwrap();
        assert_eq!(parsed["type"], "user");
        assert_eq!(parsed["message"]["role"], "user");
        assert_eq!(parsed["message"]["content"], "帮我重构认证模块");
        assert!(parsed["parent_tool_use_id"].is_null());

        // Preview must retain the trailing flag value (`sonnet`) instead of stripping it
        assert!(cmd.preview.contains("--model sonnet"));
        assert!(cmd.preview.ends_with("<stdin-stream-json>"));

        // Non-interactive Claude keeps --disallowedTools=AskUserQuestion and positional prompt
        let mut non_int = req;
        non_int.interactive_control = false;
        let cmd2 = build_cli_command(&non_int);
        assert!(cmd2
            .args
            .iter()
            .any(|a| a == "--disallowedTools=AskUserQuestion"));
        assert!(cmd2.stdin_initial_line.is_none());
        assert!(cmd2.preview.ends_with("<prompt>"));
    }

    #[test]
    fn builds_claude_control_response_payloads() {
        let ask_allow = ChatInteractionResponse {
            run_id: "r1".into(),
            request_id: "req-ask".into(),
            behavior: "allow".into(),
            tool_use_id: Some("toolu_1".into()),
            updated_input: Some(serde_json::json!({
                "questions": [{ "question": "Pick one" }],
                "answers": { "Pick one": "Option A" }
            })),
            updated_permissions: None,
            message: None,
            selected_option_id: None,
            answers: None,
            other_answers: None,
        };
        let v1 = build_claude_control_response(&ask_allow);
        assert_eq!(v1["type"], "control_response");
        assert_eq!(v1["response"]["subtype"], "success");
        assert_eq!(v1["response"]["request_id"], "req-ask");
        assert_eq!(v1["response"]["response"]["behavior"], "allow");
        assert_eq!(
            v1["response"]["response"]["updatedInput"]["answers"]["Pick one"],
            "Option A"
        );
        assert_eq!(v1["response"]["response"]["toolUseID"], "toolu_1");
        assert!(v1["response"]["response"].get("updatedPermissions").is_none());

        let tool_allow = ChatInteractionResponse {
            run_id: "r1".into(),
            request_id: "req-bash".into(),
            behavior: "allow".into(),
            tool_use_id: None,
            updated_input: Some(serde_json::json!({ "command": "ls" })),
            updated_permissions: Some(serde_json::json!([{ "type": "addRules", "rules": [] }])),
            message: None,
            selected_option_id: None,
            answers: None,
            other_answers: None,
        };
        let v2 = build_claude_control_response(&tool_allow);
        assert_eq!(v2["response"]["response"]["behavior"], "allow");
        assert_eq!(v2["response"]["response"]["updatedInput"]["command"], "ls");
        assert!(v2["response"]["response"]["updatedPermissions"]
            .as_array()
            .is_some_and(|a| a.len() == 1));
        assert!(v2["response"]["response"].get("toolUseID").is_none());

        let deny_default = ChatInteractionResponse {
            run_id: "r1".into(),
            request_id: "req-deny".into(),
            behavior: "deny".into(),
            tool_use_id: Some("toolu_2".into()),
            updated_input: None,
            updated_permissions: Some(serde_json::json!([{ "ignored": true }])),
            message: Some("   ".into()),
            selected_option_id: None,
            answers: None,
            other_answers: None,
        };
        let v3 = build_claude_control_response(&deny_default);
        assert_eq!(v3["response"]["response"]["behavior"], "deny");
        assert_eq!(
            v3["response"]["response"]["message"],
            "User declined the request"
        );
        assert_eq!(v3["response"]["response"]["toolUseID"], "toolu_2");
        assert!(v3["response"]["response"].get("updatedInput").is_none());
        assert!(v3["response"]["response"].get("updatedPermissions").is_none());
    }
}
