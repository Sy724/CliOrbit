pub mod agy;
pub mod claude;
pub mod codex;

use session_hub_core::{CliAdapter, CliSource};
use std::sync::Arc;

pub use agy::AgyAdapter;
pub use claude::ClaudeAdapter;
pub use codex::{
    is_codex_thread_active_and_visible, is_codex_thread_active_and_visible_in,
    lookup_codex_rollout_path, lookup_codex_rollout_path_in,
    promote_codex_exec_thread_to_interactive, promote_codex_exec_thread_to_interactive_in,
    supersede_codex_fork_parent, supersede_codex_fork_parent_in, CodexAdapter,
};

pub fn default_adapters() -> Vec<Arc<dyn CliAdapter>> {
    vec![
        Arc::new(AgyAdapter::default()),
        Arc::new(ClaudeAdapter::default()),
        Arc::new(CodexAdapter::default()),
    ]
}

pub fn adapter_for(source: CliSource) -> Arc<dyn CliAdapter> {
    match source {
        CliSource::Agy => Arc::new(AgyAdapter::default()),
        CliSource::Claude => Arc::new(ClaudeAdapter::default()),
        CliSource::Codex => Arc::new(CodexAdapter::default()),
    }
}

pub(crate) fn shell_escape(s: &str) -> String {
    #[cfg(windows)]
    {
        format!("'{}'", s.replace('\'', "''"))
    }
    #[cfg(not(windows))]
    {
        format!("'{}'", s.replace('\'', "'\\''"))
    }
}

pub(crate) fn build_resume_command(
    bin: &str,
    args: &[&str],
    workspace_path: Option<&str>,
) -> String {
    let escaped_args: Vec<String> = args
        .iter()
        .map(|a| {
            if a.starts_with('-') {
                (*a).to_string()
            } else {
                shell_escape(a)
            }
        })
        .collect();
    let cmd = if escaped_args.is_empty() {
        bin.to_string()
    } else {
        format!("{bin} {}", escaped_args.join(" "))
    };
    match workspace_path {
        Some(dir) if !dir.trim().is_empty() => {
            #[cfg(windows)]
            {
                format!("Set-Location -LiteralPath {}; {cmd}", shell_escape(dir))
            }
            #[cfg(not(windows))]
            {
                format!("cd {} && {cmd}", shell_escape(dir))
            }
        }
        _ => cmd,
    }
}
