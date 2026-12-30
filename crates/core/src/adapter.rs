use crate::models::{CliSource, SessionMessage, SessionSummary, TurnUsageRecord};
use anyhow::Result;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};

#[derive(Debug, Clone)]
pub struct ParsedSession {
    pub summary: SessionSummary,
    pub searchable_text: String,
    pub turn_usages: Vec<TurnUsageRecord>,
    pub forked_from_id: Option<String>,
}

pub trait CliAdapter: Send + Sync {
    fn source(&self) -> CliSource;
    fn display_name(&self) -> &'static str;
    fn binary_name(&self) -> &'static str;
    fn data_dir(&self) -> PathBuf;

    /// Optional extra data directories (e.g. `~/.gemini/antigravity-cli` alongside `~/.gemini/antigravity`).
    fn extra_data_dirs(&self) -> Vec<PathBuf> {
        Vec::new()
    }

    /// Discover all candidate local session files on disk.
    fn discover_session_files(&self) -> Result<Vec<PathBuf>>;

    /// Parse session summary metadata and full searchable text for indexing.
    /// Returning `Ok(None)` skips empty or non-conversation files.
    fn parse_summary_and_text(&self, file_path: &Path) -> Result<Option<ParsedSession>>;

    /// Parse multiple changed session files in batch (default runs in parallel via scoped threads).
    fn parse_summaries_batch(
        &self,
        paths: &[PathBuf],
    ) -> Vec<(PathBuf, Result<Option<ParsedSession>>)>
    where
        Self: Sync,
    {
        parse_paths_parallel(paths, |p| self.parse_summary_and_text(p))
    }

    /// Parse full ordered conversation messages when a user opens a session.
    fn parse_messages(&self, file_path: &Path) -> Result<Vec<SessionMessage>>;

    /// Build a shell command to resume this session in the user's terminal.
    fn resume_command(&self, native_id: &str, workspace_path: Option<&str>) -> Option<String>;

    /// Permanently delete local session files on disk for a single session.
    /// Implementations MUST verify that `file_path` lies within the adapter's data directory.
    fn delete_session_files(&self, file_path: &Path, native_id: &str) -> Result<()>;
}

/// Parse multiple file paths in parallel using bounded scoped worker threads.
pub fn parse_paths_parallel<F>(
    paths: &[PathBuf],
    f: F,
) -> Vec<(PathBuf, Result<Option<ParsedSession>>)>
where
    F: Fn(&Path) -> Result<Option<ParsedSession>> + Sync,
{
    if paths.len() <= 2 {
        return paths
            .iter()
            .map(|p| (p.clone(), f(p.as_path())))
            .collect();
    }

    let workers = std::thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(4)
        .clamp(2, 8)
        .min(paths.len());
    let next_idx = AtomicUsize::new(0);

    let per_worker: Vec<Vec<(PathBuf, Result<Option<ParsedSession>>)>> = std::thread::scope(|s| {
        let handles: Vec<_> = (0..workers)
            .map(|_| {
                let next_idx = &next_idx;
                let f = &f;
                s.spawn(move || {
                    let mut local = Vec::new();
                    loop {
                        let i = next_idx.fetch_add(1, Ordering::Relaxed);
                        if i >= paths.len() {
                            break;
                        }
                        let p = &paths[i];
                        local.push((p.clone(), f(p.as_path())));
                    }
                    local
                })
            })
            .collect();
        handles
            .into_iter()
            .map(|h| h.join().unwrap_or_default())
            .collect()
    });

    let mut out = Vec::with_capacity(paths.len());
    for batch in per_worker {
        out.extend(batch);
    }
    out
}

/// Truncate a string cleanly on UTF-8 character boundaries for titles/previews.
pub fn truncate_text(input: &str, max_chars: usize) -> String {
    let trimmed = input.trim();
    let single_line: String = trimmed
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    let mut chars = single_line.chars();
    let collected: String = chars.by_ref().take(max_chars).collect();
    if chars.next().is_some() {
        format!("{collected}…")
    } else {
        collected
    }
}

/// Parse RFC3339 or common timestamp strings into epoch milliseconds.
pub fn parse_timestamp_ms(s: &str) -> Option<i64> {
    if let Ok(dt) = chrono::DateTime::parse_from_rfc3339(s) {
        return Some(dt.timestamp_millis());
    }
    if let Ok(naive) = chrono::NaiveDateTime::parse_from_str(s, "%Y-%m-%d %H:%M:%S") {
        return Some(naive.and_utc().timestamp_millis());
    }
    if let Ok(naive) = chrono::NaiveDateTime::parse_from_str(s, "%Y-%m-%d %H:%M:%S%.f") {
        return Some(naive.and_utc().timestamp_millis());
    }
    None
}

/// Strip CliOrbit's internal `[CLIORBIT_CONTINUATION_CONTEXT]...[/CLIORBIT_CONTINUATION_CONTEXT]`
/// wrapper block from a parsed user message so transcripts always display clean user prompts.
pub fn strip_continuation_context_wrapper(raw: &str) -> String {
    const CTX_OPEN: &str = "[CLIORBIT_CONTINUATION_CONTEXT]";
    const CTX_CLOSE: &str = "[/CLIORBIT_CONTINUATION_CONTEXT]";
    let mut cleaned = raw.to_string();
    while let Some(start) = cleaned.find(CTX_OPEN) {
        if let Some(rel_end) = cleaned[start..].find(CTX_CLOSE) {
            cleaned.replace_range(start..start + rel_end + CTX_CLOSE.len(), "");
        } else {
            break;
        }
    }
    cleaned.trim().to_string()
}

/// Return file (mtime_ms, size_bytes).
pub fn file_stat(path: &Path) -> Result<(i64, u64)> {
    let meta = std::fs::metadata(path)?;
    let size = meta.len();
    let mtime = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0);
    Ok((mtime, size))
}

#[cfg(test)]
mod tests {
    use super::strip_continuation_context_wrapper;

    #[test]
    fn strips_continuation_context_wrapper() {
        let wrapped = "[CLIORBIT_CONTINUATION_CONTEXT]\nprior context\n[/CLIORBIT_CONTINUATION_CONTEXT]\n\nHello world";
        assert_eq!(strip_continuation_context_wrapper(wrapped), "Hello world");
        assert_eq!(strip_continuation_context_wrapper("Plain prompt"), "Plain prompt");
    }
}
