use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::Path;
use std::process::Command;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitChangedFile {
    pub path: String,
    pub status: String, // "M" | "A" | "D" | "R" | "??"
    pub staged: bool,
    #[serde(default)]
    pub additions: u32,
    #[serde(default)]
    pub deletions: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitCommitEntry {
    pub hash: String,
    pub subject: String,
    pub relative_time: String,
    pub author: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitStatusReport {
    pub is_repo: bool,
    pub repo_root: Option<String>,
    pub branch: String,
    pub branches: Vec<String>,
    pub ahead: u32,
    pub behind: u32,
    pub files: Vec<GitChangedFile>,
    pub recent_commits: Vec<GitCommitEntry>,
    #[serde(default)]
    pub total_additions: u32,
    #[serde(default)]
    pub total_deletions: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitScopeFilesReport {
    pub files: Vec<GitChangedFile>,
    pub total_additions: u32,
    pub total_deletions: u32,
}

fn enriched_git_path() -> Option<std::ffi::OsString> {
    let mut dirs: Vec<std::path::PathBuf> = Vec::new();
    #[cfg(not(windows))]
    {
        for extra in ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin"] {
            dirs.push(std::path::PathBuf::from(extra));
        }
    }
    if let Some(existing) = std::env::var_os("PATH") {
        for seg in std::env::split_paths(&existing) {
            if !dirs.contains(&seg) {
                dirs.push(seg);
            }
        }
    }
    #[cfg(windows)]
    {
        let mut extras = Vec::new();
        if let Some(pf) = std::env::var_os("ProgramFiles") {
            extras.push(std::path::PathBuf::from(pf).join(r"Git\cmd"));
        }
        if let Some(pf86) = std::env::var_os("ProgramFiles(x86)") {
            extras.push(std::path::PathBuf::from(pf86).join(r"Git\cmd"));
        }
        if let Some(lad) = std::env::var_os("LOCALAPPDATA") {
            extras.push(std::path::PathBuf::from(lad).join(r"Programs\Git\cmd"));
        }
        if let Some(home) = dirs::home_dir() {
            extras.push(home.join(r"scoop\shims"));
        }
        for seg in extras {
            if seg.is_dir() && !dirs.contains(&seg) {
                dirs.push(seg);
            }
        }
    }
    std::env::join_paths(dirs).ok()
}

fn run_git(cwd: &str, args: &[&str]) -> Result<std::process::Output, String> {
    let mut cmd = Command::new("git");
    cmd.arg("-c")
        .arg("core.quotepath=false")
        .args(args)
        .current_dir(cwd);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000);
    }
    if let Some(p) = enriched_git_path() {
        cmd.env("PATH", p);
    }
    cmd.output().map_err(|e| format!("执行 git 失败: {e}"))
}

fn merge_numstat_into(stdout: &[u8], map: &mut HashMap<String, (u32, u32)>) {
    for line in String::from_utf8_lossy(stdout).lines() {
        let mut parts = line.splitn(3, '\t');
        let Some(add_s) = parts.next() else { continue };
        let Some(del_s) = parts.next() else { continue };
        let Some(raw_path) = parts.next() else { continue };
        let add: u32 = add_s.trim().parse().unwrap_or(0);
        let del: u32 = del_s.trim().parse().unwrap_or(0);
        let cleaned = normalize_numstat_path(raw_path);
        let entry = map.entry(cleaned).or_insert((0, 0));
        entry.0 = entry.0.saturating_add(add);
        entry.1 = entry.1.saturating_add(del);
    }
}

fn parse_numstat_map(stdout: &[u8]) -> HashMap<String, (u32, u32)> {
    let mut map = HashMap::new();
    merge_numstat_into(stdout, &mut map);
    map
}

fn parse_name_status_files(
    name_status_stdout: &[u8],
    numstats: &HashMap<String, (u32, u32)>,
    staged: bool,
) -> GitScopeFilesReport {
    let mut files = Vec::new();
    let mut total_additions: u32 = 0;
    let mut total_deletions: u32 = 0;

    for line in String::from_utf8_lossy(name_status_stdout).lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let parts: Vec<&str> = line.split('\t').collect();
        if parts.len() < 2 {
            continue;
        }
        let status_code = parts[0].trim();
        let status = status_code
            .chars()
            .next()
            .map(|c| c.to_string())
            .unwrap_or_else(|| "M".to_string());
        let raw_path = if parts.len() >= 3 { parts[2] } else { parts[1] };
        let path = raw_path.trim().trim_matches('"').to_string();
        if path.is_empty() {
            continue;
        }
        let (additions, deletions) = numstats.get(&path).copied().unwrap_or((0, 0));
        total_additions = total_additions.saturating_add(additions);
        total_deletions = total_deletions.saturating_add(deletions);
        files.push(GitChangedFile {
            path,
            status,
            staged,
            additions,
            deletions,
        });
    }

    GitScopeFilesReport {
        files,
        total_additions,
        total_deletions,
    }
}

fn validate_commit_hash(hash: &str) -> Result<&str, String> {
    let trimmed = hash.trim();
    if trimmed.is_empty()
        || trimmed.len() > 64
        || !trimmed.chars().all(|c| c.is_ascii_hexdigit())
    {
        return Err(format!("无效的提交哈希: {hash}"));
    }
    Ok(trimmed)
}

pub fn git_status(workspace_path: &str) -> Result<GitStatusReport, String> {
    if !Path::new(workspace_path).is_dir() {
        return Ok(GitStatusReport {
            is_repo: false,
            repo_root: None,
            branch: String::new(),
            branches: Vec::new(),
            ahead: 0,
            behind: 0,
            files: Vec::new(),
            recent_commits: Vec::new(),
            total_additions: 0,
            total_deletions: 0,
        });
    }

    let root_out = run_git(workspace_path, &["rev-parse", "--show-toplevel"])?;
    if !root_out.status.success() {
        return Ok(GitStatusReport {
            is_repo: false,
            repo_root: None,
            branch: String::new(),
            branches: Vec::new(),
            ahead: 0,
            behind: 0,
            files: Vec::new(),
            recent_commits: Vec::new(),
            total_additions: 0,
            total_deletions: 0,
        });
    }
    let repo_root = {
        let raw = String::from_utf8_lossy(&root_out.stdout).trim().to_string();
        #[cfg(windows)]
        {
            raw.replace('/', "\\")
        }
        #[cfg(not(windows))]
        {
            raw
        }
    };

    // Parse porcelain v1 with branch header
    let status_out = run_git(&repo_root, &["status", "--porcelain=v1", "-b"])?;
    let status_text = String::from_utf8_lossy(&status_out.stdout);

    let mut branch = String::from("HEAD");
    let mut ahead: u32 = 0;
    let mut behind: u32 = 0;
    let mut files = Vec::new();

    for (idx, line) in status_text.lines().enumerate() {
        if idx == 0 && line.starts_with("## ") {
            let header = &line[3..];
            let branch_part = header.split("...").next().unwrap_or(header);
            branch = branch_part
                .strip_prefix("No commits yet on ")
                .unwrap_or(branch_part)
                .trim()
                .to_string();

            if let Some(bracket_start) = header.find('[') {
                let meta = &header[bracket_start + 1..header.len().saturating_sub(1)];
                for part in meta.split(',') {
                    let p = part.trim();
                    if let Some(n) = p.strip_prefix("ahead ") {
                        ahead = n.trim().parse().unwrap_or(0);
                    } else if let Some(n) = p.strip_prefix("behind ") {
                        behind = n.trim().parse().unwrap_or(0);
                    }
                }
            }
            continue;
        }

        if line.len() < 4 {
            continue;
        }
        let code = &line[0..2];
        let raw_path = line[3..].trim();
        let path = raw_path
            .split(" -> ")
            .last()
            .unwrap_or(raw_path)
            .trim_matches('"')
            .to_string();

        let (status, staged) = if code == "??" {
            ("??".to_string(), false)
        } else {
            let idx_ch = code.chars().next().unwrap_or(' ');
            let wt_ch = code.chars().nth(1).unwrap_or(' ');
            let st = if wt_ch != ' ' { wt_ch } else { idx_ch };
            (st.to_string(), idx_ch != ' ' && idx_ch != '?')
        };

        files.push(GitChangedFile {
            path,
            status,
            staged,
            additions: 0,
            deletions: 0,
        });
    }

    // Collect per-file line diff stats via `git diff --numstat`
    let mut numstats: HashMap<String, (u32, u32)> = HashMap::new();
    let head_numstat = run_git(&repo_root, &["diff", "--numstat", "HEAD"]);
    match head_numstat {
        Ok(out) if out.status.success() => {
            merge_numstat_into(&out.stdout, &mut numstats);
        }
        _ => {
            if let Ok(out) = run_git(&repo_root, &["diff", "--numstat"]) {
                if out.status.success() {
                    merge_numstat_into(&out.stdout, &mut numstats);
                }
            }
            if let Ok(out) = run_git(&repo_root, &["diff", "--cached", "--numstat"]) {
                if out.status.success() {
                    merge_numstat_into(&out.stdout, &mut numstats);
                }
            }
        }
    }

    let mut total_additions: u32 = 0;
    let mut total_deletions: u32 = 0;
    for f in &mut files {
        if let Some(&(add, del)) = numstats.get(&f.path) {
            f.additions = add;
            f.deletions = del;
        } else if f.status == "??" {
            let full = Path::new(&repo_root).join(&f.path);
            if let Ok(meta) = std::fs::metadata(&full) {
                if meta.is_file() && meta.len() <= 512 * 1024 {
                    if let Ok(bytes) = std::fs::read(&full) {
                        let sample_len = bytes.len().min(1024);
                        if !bytes[..sample_len].contains(&0) {
                            let text = String::from_utf8_lossy(&bytes);
                            f.additions = text.lines().count() as u32;
                        }
                    }
                }
            }
        }
        total_additions = total_additions.saturating_add(f.additions);
        total_deletions = total_deletions.saturating_add(f.deletions);
    }

    // Local branches (sorted by most recently committed first)
    let mut branches = Vec::new();
    if let Ok(br_out) = run_git(
        &repo_root,
        &[
            "for-each-ref",
            "--sort=-committerdate",
            "--format=%(refname:short)",
            "refs/heads/",
        ],
    ) {
        if br_out.status.success() {
            for line in String::from_utf8_lossy(&br_out.stdout).lines() {
                let name = line.trim();
                if !name.is_empty() && !branches.iter().any(|b| b == name) {
                    branches.push(name.to_string());
                }
            }
        }
    }
    if !branch.is_empty() && branch != "HEAD" && !branches.iter().any(|b| b == &branch) {
        branches.insert(0, branch.clone());
    }

    // Recent 25 commits
    let mut recent_commits = Vec::new();
    if let Ok(log_out) = run_git(
        &repo_root,
        &["log", "-n", "25", "--pretty=format:%h\t%s\t%cr\t%an"],
    ) {
        if log_out.status.success() {
            let log_text = String::from_utf8_lossy(&log_out.stdout);
            for line in log_text.lines() {
                let parts: Vec<&str> = line.split('\t').collect();
                if parts.len() >= 4 {
                    recent_commits.push(GitCommitEntry {
                        hash: parts[0].to_string(),
                        subject: parts[1].to_string(),
                        relative_time: parts[2].to_string(),
                        author: parts[3].to_string(),
                    });
                }
            }
        }
    }

    Ok(GitStatusReport {
        is_repo: true,
        repo_root: Some(repo_root),
        branch,
        branches,
        ahead,
        behind,
        files,
        recent_commits,
        total_additions,
        total_deletions,
    })
}

fn normalize_numstat_path(raw: &str) -> String {
    let trimmed = raw.trim().trim_matches('"');
    if let (Some(open), Some(close)) = (trimmed.find('{'), trimmed.find('}')) {
        if open < close {
            let inner = &trimmed[open + 1..close];
            if let Some((_, new_part)) = inner.split_once(" => ") {
                let prefix = &trimmed[..open];
                let suffix = &trimmed[close + 1..];
                return format!("{prefix}{new_part}{suffix}")
                    .replace("//", "/")
                    .trim_matches('"')
                    .to_string();
            }
        }
    }
    if let Some((_, new_part)) = trimmed.split_once(" => ") {
        return new_part.trim().trim_matches('"').to_string();
    }
    trimmed.to_string()
}

pub fn git_diff_file(
    workspace_path: &str,
    file_path: &str,
    is_untracked: bool,
) -> Result<String, String> {
    if is_untracked {
        let full = Path::new(workspace_path).join(file_path);
        let content = std::fs::read_to_string(&full)
            .map_err(|e| format!("无法读取未跟踪文件: {e}"))?;
        let preview: String = content
            .lines()
            .take(300)
            .map(|l| format!("+{l}"))
            .collect::<Vec<_>>()
            .join("\n");
        return Ok(format!("--- /dev/null\n+++ b/{file_path}\n{preview}"));
    }

    let out = run_git(workspace_path, &["diff", "HEAD", "--", file_path])?;
    let diff = String::from_utf8_lossy(&out.stdout).to_string();
    if diff.trim().is_empty() {
        let cached = run_git(workspace_path, &["diff", "--cached", "--", file_path])?;
        Ok(String::from_utf8_lossy(&cached.stdout).to_string())
    } else {
        Ok(diff)
    }
}

pub fn git_staged_files(workspace_path: &str) -> Result<GitScopeFilesReport, String> {
    let status_out = run_git(workspace_path, &["diff", "--cached", "--name-status"])?;
    if !status_out.status.success() {
        return Err(String::from_utf8_lossy(&status_out.stderr).trim().to_string());
    }
    let numstat_out = run_git(workspace_path, &["diff", "--cached", "--numstat"])?;
    let numstats = if numstat_out.status.success() {
        parse_numstat_map(&numstat_out.stdout)
    } else {
        HashMap::new()
    };
    Ok(parse_name_status_files(&status_out.stdout, &numstats, true))
}

pub fn git_commit_files(
    workspace_path: &str,
    commit_hash: &str,
) -> Result<GitScopeFilesReport, String> {
    let hash = validate_commit_hash(commit_hash)?;
    let status_out = run_git(
        workspace_path,
        &[
            "diff-tree",
            "--no-commit-id",
            "-r",
            "--name-status",
            "--root",
            "-m",
            "--first-parent",
            hash,
        ],
    )?;
    if !status_out.status.success() {
        return Err(String::from_utf8_lossy(&status_out.stderr).trim().to_string());
    }
    let numstat_out = run_git(
        workspace_path,
        &[
            "diff-tree",
            "--no-commit-id",
            "-r",
            "--numstat",
            "--root",
            "-m",
            "--first-parent",
            hash,
        ],
    )?;
    let numstats = if numstat_out.status.success() {
        parse_numstat_map(&numstat_out.stdout)
    } else {
        HashMap::new()
    };
    Ok(parse_name_status_files(&status_out.stdout, &numstats, false))
}

pub fn git_diff_file_scoped(
    workspace_path: &str,
    file_path: &str,
    scope: &str,
    commit_hash: Option<&str>,
    is_untracked: bool,
) -> Result<String, String> {
    match scope {
        "staged" => {
            let out = run_git(workspace_path, &["diff", "--cached", "--", file_path])?;
            if !out.status.success() {
                return Err(String::from_utf8_lossy(&out.stderr).trim().to_string());
            }
            Ok(String::from_utf8_lossy(&out.stdout).to_string())
        }
        "commit" => {
            let hash = validate_commit_hash(
                commit_hash.ok_or_else(|| "缺少提交哈希参数".to_string())?,
            )?;
            let out = run_git(
                workspace_path,
                &[
                    "diff-tree",
                    "-p",
                    "--no-commit-id",
                    "--root",
                    "-m",
                    "--first-parent",
                    hash,
                    "--",
                    file_path,
                ],
            )?;
            if !out.status.success() {
                return Err(String::from_utf8_lossy(&out.stderr).trim().to_string());
            }
            Ok(String::from_utf8_lossy(&out.stdout).to_string())
        }
        _ => git_diff_file(workspace_path, file_path, is_untracked),
    }
}

pub fn git_commit(
    workspace_path: &str,
    message: &str,
    stage_all: bool,
) -> Result<String, String> {
    let trimmed = message.trim();
    if trimmed.is_empty() {
        return Err("提交信息不能为空".into());
    }
    if stage_all {
        let add = run_git(workspace_path, &["add", "-A"])?;
        if !add.status.success() {
            return Err(String::from_utf8_lossy(&add.stderr).trim().to_string());
        }
    }
    let out = run_git(workspace_path, &["commit", "-m", trimmed])?;
    if out.status.success() {
        Ok(String::from_utf8_lossy(&out.stdout).trim().to_string())
    } else {
        let err = String::from_utf8_lossy(&out.stderr).trim().to_string();
        let stdout = String::from_utf8_lossy(&out.stdout).trim().to_string();
        Err(if !err.is_empty() { err } else { stdout })
    }
}

pub fn git_pull(workspace_path: &str) -> Result<String, String> {
    let out = run_git(workspace_path, &["pull"])?;
    if out.status.success() {
        Ok(String::from_utf8_lossy(&out.stdout).trim().to_string())
    } else {
        Err(String::from_utf8_lossy(&out.stderr).trim().to_string())
    }
}

pub fn git_push(workspace_path: &str) -> Result<String, String> {
    let out = run_git(workspace_path, &["push"])?;
    if out.status.success() {
        let s = String::from_utf8_lossy(&out.stdout).trim().to_string();
        let e = String::from_utf8_lossy(&out.stderr).trim().to_string();
        Ok(if !s.is_empty() { s } else { e })
    } else {
        Err(String::from_utf8_lossy(&out.stderr).trim().to_string())
    }
}

pub fn git_checkout_branch(
    workspace_path: &str,
    branch: &str,
    create_new: bool,
) -> Result<String, String> {
    let name = branch.trim();
    if name.is_empty() {
        return Err("分支名不能为空".into());
    }
    if name.starts_with('-') || name.contains("..") || name.contains(' ') {
        return Err(format!("无效的分支名: {name}"));
    }

    let args: Vec<&str> = if create_new {
        vec!["checkout", "-b", name]
    } else {
        vec!["checkout", name]
    };

    let out = run_git(workspace_path, &args)?;
    if out.status.success() {
        let s = String::from_utf8_lossy(&out.stdout).trim().to_string();
        let e = String::from_utf8_lossy(&out.stderr).trim().to_string();
        Ok(if !s.is_empty() { s } else { e })
    } else {
        let e = String::from_utf8_lossy(&out.stderr).trim().to_string();
        let s = String::from_utf8_lossy(&out.stdout).trim().to_string();
        Err(if !e.is_empty() { e } else { s })
    }
}

/// Collect a concise, lockfile-free, UTF-8-safe snapshot of the workspace's git status,
/// stat summary, and compact `-U2` diff to inject objective ground-truth context without wasting tokens.
#[allow(dead_code)]
pub fn collect_workflow_git_diff(workspace_path: &str, max_bytes: usize) -> String {
    collect_workflow_git_diff_with_context(workspace_path, max_bytes, 2)
}

pub fn collect_workflow_git_diff_with_context(
    workspace_path: &str,
    max_bytes: usize,
    context_lines: u8,
) -> String {
    const DIFF_EXCLUDES: &[&str] = &[
        ":(exclude)Cargo.lock",
        ":(exclude)pnpm-lock.yaml",
        ":(exclude)package-lock.json",
        ":(exclude)yarn.lock",
        ":(exclude)bun.lock",
        ":(exclude)bun.lockb",
        ":(exclude)*.min.js",
        ":(exclude)*.min.css",
        ":(exclude)dist/**",
        ":(exclude)target/**",
        ":(exclude)node_modules/**",
        ":(exclude)src-tauri/gen/**",
        ":(exclude)*.snap",
        ":(exclude)*.svg",
        ":(exclude)*.map",
        ":(exclude)*.pbtxt",
    ];

    let p = Path::new(workspace_path);
    if !p.is_dir() {
        return String::new();
    }
    let Ok(root_out) = run_git(workspace_path, &["rev-parse", "--show-toplevel"]) else {
        return String::new();
    };
    if !root_out.status.success() {
        return String::new();
    }
    let repo_root = String::from_utf8_lossy(&root_out.stdout).trim().to_string();
    if repo_root.is_empty() {
        return String::new();
    }

    let mut sections: Vec<String> = Vec::new();
    if let Ok(status_out) = run_git(&repo_root, &["status", "--short"]) {
        if status_out.status.success() {
            let s = String::from_utf8_lossy(&status_out.stdout).trim().to_string();
            if !s.is_empty() {
                sections.push(format!("# git status --short\n{s}"));
            }
        }
    }

    let mut stat_args = vec!["diff", "--stat", "HEAD", "--", "."];
    stat_args.extend_from_slice(DIFF_EXCLUDES);
    if let Ok(stat_out) = run_git(&repo_root, &stat_args) {
        if stat_out.status.success() {
            let s = String::from_utf8_lossy(&stat_out.stdout).trim().to_string();
            if !s.is_empty() {
                sections.push(format!("# git diff --stat\n{s}"));
            }
        }
    }

    let ctx_arg = format!("-U{}", context_lines.min(5));
    let mut diff_head_args = vec!["diff", ctx_arg.as_str(), "HEAD", "--", "."];
    diff_head_args.extend_from_slice(DIFF_EXCLUDES);
    let diff_text = match run_git(&repo_root, &diff_head_args) {
        Ok(out) if out.status.success() => {
            String::from_utf8_lossy(&out.stdout).trim().to_string()
        }
        _ => {
            let mut parts = Vec::new();
            let mut cached_args = vec!["diff", ctx_arg.as_str(), "--cached", "--", "."];
            cached_args.extend_from_slice(DIFF_EXCLUDES);
            if let Ok(out) = run_git(&repo_root, &cached_args) {
                if out.status.success() {
                    let s = String::from_utf8_lossy(&out.stdout).trim().to_string();
                    if !s.is_empty() {
                        parts.push(s);
                    }
                }
            }
            let mut wt_args = vec!["diff", ctx_arg.as_str(), "--", "."];
            wt_args.extend_from_slice(DIFF_EXCLUDES);
            if let Ok(out) = run_git(&repo_root, &wt_args) {
                if out.status.success() {
                    let s = String::from_utf8_lossy(&out.stdout).trim().to_string();
                    if !s.is_empty() {
                        parts.push(s);
                    }
                }
            }
            parts.join("\n")
        }
    };
    if !diff_text.is_empty() {
        sections.push(diff_text);
    }

    let combined = sections.join("\n\n");
    if combined.is_empty() {
        return String::new();
    }
    if combined.len() <= max_bytes {
        combined
    } else {
        let truncated = session_hub_workflow::truncate_utf8(&combined, max_bytes);
        format!("{truncated}\n... (diff truncated to save tokens)")
    }
}

// ---------- Git Worktree Isolation for Multi-Agent Workflows ----------

#[derive(Debug, Clone)]
pub struct CreatedWorktree {
    pub worktree_root: String,
    pub effective_workspace: String,
    pub branch: String,
    pub base_branch: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeStatusReport {
    pub exists: bool,
    pub branch: String,
    pub base_branch: String,
    pub main_current_branch: String,
    pub main_dirty: bool,
    pub uncommitted_files: usize,
    pub ahead_commits: u32,
    pub total_additions: u32,
    pub total_deletions: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeMergeResult {
    pub merged_into_branch: String,
    pub worktree_branch: String,
    pub committed_changes: bool,
    pub cleaned_up: bool,
    pub message: String,
}

fn worktrees_base_dir() -> Result<std::path::PathBuf, String> {
    let root = dirs::data_local_dir()
        .or_else(dirs::home_dir)
        .ok_or_else(|| "无法确定本地数据目录以创建 Worktree".to_string())?;
    let dir = root.join("com.local.cli-orbit").join("worktrees");
    std::fs::create_dir_all(&dir).map_err(|e| format!("创建 worktrees 目录失败: {e}"))?;
    Ok(dir)
}

fn sanitize_slug(raw: &str) -> String {
    let mut out = String::new();
    for ch in raw.chars() {
        if ch.is_ascii_alphanumeric() || ch == '-' || ch == '_' {
            out.push(ch);
        } else if !out.ends_with('-') {
            out.push('-');
        }
    }
    let trimmed = out.trim_matches('-');
    if trimmed.is_empty() {
        "repo".to_string()
    } else {
        trimmed.chars().take(32).collect()
    }
}

fn current_branch_name(repo_dir: &str) -> String {
    if let Ok(out) = run_git(repo_dir, &["symbolic-ref", "--short", "HEAD"]) {
        if out.status.success() {
            let s = String::from_utf8_lossy(&out.stdout).trim().to_string();
            if !s.is_empty() {
                return s;
            }
        }
    }
    if let Ok(out) = run_git(repo_dir, &["rev-parse", "--short", "HEAD"]) {
        if out.status.success() {
            let s = String::from_utf8_lossy(&out.stdout).trim().to_string();
            if !s.is_empty() {
                return s;
            }
        }
    }
    "HEAD".to_string()
}

fn is_dirty(repo_dir: &str) -> bool {
    run_git(repo_dir, &["status", "--porcelain"])
        .map(|o| o.status.success() && !String::from_utf8_lossy(&o.stdout).trim().is_empty())
        .unwrap_or(false)
}

fn count_commits_between(repo_dir: &str, base: &str, target: &str) -> u32 {
    let range = format!("{base}..{target}");
    run_git(repo_dir, &["rev-list", "--count", &range])
        .ok()
        .filter(|o| o.status.success())
        .and_then(|o| String::from_utf8_lossy(&o.stdout).trim().parse::<u32>().ok())
        .unwrap_or(0)
}

pub fn create_workflow_worktree(
    workspace_path: &str,
    run_short_id: &str,
) -> Result<CreatedWorktree, String> {
    let ws = Path::new(workspace_path);
    if !ws.is_dir() {
        return Err("目标工作目录不存在".to_string());
    }

    let root_out = run_git(workspace_path, &["rev-parse", "--show-toplevel"])?;
    if !root_out.status.success() {
        return Err("该目录不是 Git 仓库，无法启用 Git Worktree 隔离".to_string());
    }
    let repo_root_str = String::from_utf8_lossy(&root_out.stdout).trim().to_string();
    let repo_root = Path::new(&repo_root_str);

    let head_check = run_git(&repo_root_str, &["rev-parse", "--verify", "HEAD"])?;
    if !head_check.status.success() {
        return Err("该 Git 仓库尚无任何提交（HEAD 不存在），请先创建初始提交后再启用 Worktree 隔离".to_string());
    }

    let base_branch = current_branch_name(&repo_root_str);

    // Preserve relative subdirectory if user launched from inside a subfolder of the repo
    let rel_subdir = ws
        .canonicalize()
        .ok()
        .zip(repo_root.canonicalize().ok())
        .and_then(|(w, r)| w.strip_prefix(&r).ok().map(std::path::PathBuf::from))
        .unwrap_or_default();

    let repo_name = repo_root
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("repo");
    let slug = sanitize_slug(repo_name);
    let short_clean = sanitize_slug(run_short_id);
    let branch = format!("cliorbit/wf-{short_clean}");

    let base_dir = worktrees_base_dir()?;
    let wt_root = base_dir.join(format!("{slug}-{short_clean}"));
    let wt_root_str = wt_root.to_string_lossy().to_string();

    let add_out = run_git(
        &repo_root_str,
        &["worktree", "add", "-b", &branch, &wt_root_str, "HEAD"],
    )?;
    if !add_out.status.success() {
        let stderr = String::from_utf8_lossy(&add_out.stderr).trim().to_string();
        return Err(format!("创建 Git Worktree 失败: {stderr}"));
    }

    let effective_path = if rel_subdir.as_os_str().is_empty() {
        wt_root.clone()
    } else {
        wt_root.join(rel_subdir)
    };
    let effective_workspace = if effective_path.is_dir() {
        effective_path.to_string_lossy().to_string()
    } else {
        wt_root_str.clone()
    };

    Ok(CreatedWorktree {
        worktree_root: wt_root_str,
        effective_workspace,
        branch,
        base_branch,
    })
}

pub fn worktree_status(
    origin_workspace: &str,
    worktree_root: &str,
    branch: &str,
    base_branch: &str,
) -> Result<WorktreeStatusReport, String> {
    let main_current_branch = current_branch_name(origin_workspace);
    let main_dirty = is_dirty(origin_workspace);
    let exists = Path::new(worktree_root).is_dir();
    if !exists {
        return Ok(WorktreeStatusReport {
            exists: false,
            branch: branch.to_string(),
            base_branch: base_branch.to_string(),
            main_current_branch,
            main_dirty,
            uncommitted_files: 0,
            ahead_commits: 0,
            total_additions: 0,
            total_deletions: 0,
        });
    }

    let wt_git = git_status(worktree_root)?;
    let ahead_commits = count_commits_between(origin_workspace, &main_current_branch, branch);

    Ok(WorktreeStatusReport {
        exists: true,
        branch: branch.to_string(),
        base_branch: base_branch.to_string(),
        main_current_branch,
        main_dirty,
        uncommitted_files: wt_git.files.len(),
        ahead_commits,
        total_additions: wt_git.total_additions,
        total_deletions: wt_git.total_deletions,
    })
}

pub fn merge_workflow_worktree(
    origin_workspace: &str,
    worktree_root: &str,
    branch: &str,
    commit_message: &str,
    cleanup_after: bool,
) -> Result<WorktreeMergeResult, String> {
    if !Path::new(worktree_root).is_dir() {
        return Err("隔离 Worktree 目录不存在或已被清理".to_string());
    }
    let root_out = run_git(origin_workspace, &["rev-parse", "--show-toplevel"])?;
    if !root_out.status.success() {
        return Err("主工作区已不是有效的 Git 仓库".to_string());
    }
    let origin_root = String::from_utf8_lossy(&root_out.stdout).trim().to_string();

    if is_dirty(&origin_root) {
        return Err("主工作区存在未提交改动，请先提交或暂存后再合并".to_string());
    }

    let mut committed_changes = false;
    if is_dirty(worktree_root) {
        let msg = {
            let t = commit_message.trim();
            if t.is_empty() {
                format!("feat: apply changes from {branch}")
            } else {
                t.to_string()
            }
        };
        let _ = git_commit(worktree_root, &msg, true)?;
        committed_changes = true;
    }

    let ahead = count_commits_between(&origin_root, "HEAD", branch);
    if ahead == 0 {
        return Err("隔离分支相对于当前主分支没有可合并的新改动".to_string());
    }

    let main_branch = current_branch_name(&origin_root);
    let merge_msg = {
        let t = commit_message.trim();
        if t.is_empty() {
            format!("Merge {branch} into {main_branch}")
        } else {
            format!("Merge {branch}: {t}")
        }
    };

    let merge_out = run_git(&origin_root, &["merge", "--no-ff", branch, "-m", &merge_msg])?;
    if !merge_out.status.success() {
        let stderr = String::from_utf8_lossy(&merge_out.stderr).trim().to_string();
        let stdout = String::from_utf8_lossy(&merge_out.stdout).trim().to_string();
        // Always abort conflicted merge so the main repo stays clean
        let _ = run_git(&origin_root, &["merge", "--abort"]);
        let reason = if !stderr.is_empty() { stderr } else { stdout };
        return Err(format!(
            "合并存在冲突，已自动中止以保护主工作区（隔离分支 {branch} 已保留）: {reason}"
        ));
    }

    let mut cleaned_up = false;
    if cleanup_after {
        cleanup_workflow_worktree(&origin_root, worktree_root, Some(branch), true)?;
        cleaned_up = true;
    }

    Ok(WorktreeMergeResult {
        merged_into_branch: main_branch.clone(),
        worktree_branch: branch.to_string(),
        committed_changes,
        cleaned_up,
        message: format!("已成功合并 {branch} 到 {main_branch}"),
    })
}

pub fn cleanup_workflow_worktree(
    origin_workspace: &str,
    worktree_root: &str,
    branch: Option<&str>,
    delete_branch: bool,
) -> Result<(), String> {
    if Path::new(origin_workspace).is_dir() {
        let rm_out = run_git(
            origin_workspace,
            &["worktree", "remove", "--force", worktree_root],
        );
        if !matches!(rm_out, Ok(ref o) if o.status.success()) && Path::new(worktree_root).exists() {
            let _ = std::fs::remove_dir_all(worktree_root);
        }
        let _ = run_git(origin_workspace, &["worktree", "prune"]);

        if delete_branch {
            if let Some(b) = branch {
                // Only ever force-delete branches created by CliOrbit workflows
                if b.starts_with("cliorbit/wf-") {
                    let _ = run_git(origin_workspace, &["branch", "-D", b]);
                }
            }
        }
    } else if Path::new(worktree_root).exists() {
        let _ = std::fs::remove_dir_all(worktree_root);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    fn init_test_repo(dir: &Path) {
        let run = |args: &[&str]| {
            let out = Command::new("git")
                .args(args)
                .current_dir(dir)
                .output()
                .expect("git command should run");
            assert!(
                out.status.success(),
                "git {:?} failed: {}",
                args,
                String::from_utf8_lossy(&out.stderr)
            );
        };
        run(&["init", "-b", "main"]);
        run(&["config", "user.email", "test@cliorbit.local"]);
        run(&["config", "user.name", "CliOrbit Test"]);
        std::fs::write(dir.join("hello.txt"), "initial\n").unwrap();
        run(&["add", "."]);
        run(&["commit", "-m", "initial commit"]);
    }

    #[test]
    fn worktree_lifecycle_isolates_and_merges_cleanly() {
        let repo_dir = tempdir().unwrap();
        init_test_repo(repo_dir.path());
        let repo_str = repo_dir.path().to_string_lossy().to_string();

        let short_id = format!("t{}", chrono::Utc::now().timestamp_nanos_opt().unwrap_or(0) & 0xffff_ffff);
        let wt = create_workflow_worktree(&repo_str, &short_id).expect("should create worktree");
        assert!(Path::new(&wt.worktree_root).is_dir());
        assert!(wt.branch.starts_with("cliorbit/wf-"));

        // Edit inside isolated worktree -> main repo stays untouched
        std::fs::write(Path::new(&wt.worktree_root).join("feature.txt"), "from wt\n").unwrap();
        assert!(!repo_dir.path().join("feature.txt").exists());

        let status = worktree_status(&repo_str, &wt.worktree_root, &wt.branch, &wt.base_branch)
            .expect("status should work");
        assert!(status.exists);
        assert!(!status.main_dirty);
        assert_eq!(status.uncommitted_files, 1);

        let merged = merge_workflow_worktree(
            &repo_str,
            &wt.worktree_root,
            &wt.branch,
            "add feature from workflow",
            true,
        )
        .expect("merge should succeed");
        assert!(merged.committed_changes);
        assert!(merged.cleaned_up);
        assert_eq!(merged.merged_into_branch, "main");
        assert!(repo_dir.path().join("feature.txt").is_file());
        assert!(!Path::new(&wt.worktree_root).exists());
    }

    #[test]
    fn worktree_merge_aborts_cleanly_on_conflict() {
        let repo_dir = tempdir().unwrap();
        init_test_repo(repo_dir.path());
        let repo_str = repo_dir.path().to_string_lossy().to_string();

        let short_id = format!("c{}", chrono::Utc::now().timestamp_nanos_opt().unwrap_or(0) & 0xffff_ffff);
        let wt = create_workflow_worktree(&repo_str, &short_id).expect("should create worktree");

        // Conflicting edits on both worktree and main
        std::fs::write(Path::new(&wt.worktree_root).join("hello.txt"), "worktree change\n").unwrap();
        std::fs::write(repo_dir.path().join("hello.txt"), "main change\n").unwrap();
        assert!(run_git(&repo_str, &["add", "hello.txt"]).unwrap().status.success());
        assert!(run_git(&repo_str, &["commit", "-m", "main edit"]).unwrap().status.success());

        let err = merge_workflow_worktree(
            &repo_str,
            &wt.worktree_root,
            &wt.branch,
            "conflicting change",
            true,
        );
        assert!(err.is_err());
        // Main repo must remain completely clean without unfinished merge state
        assert!(!is_dirty(&repo_str));
        assert_eq!(
            std::fs::read_to_string(repo_dir.path().join("hello.txt")).unwrap(),
            "main change\n"
        );
        // Clean up test worktree
        let _ = cleanup_workflow_worktree(&repo_str, &wt.worktree_root, Some(&wt.branch), true);
    }
}
