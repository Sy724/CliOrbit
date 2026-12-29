use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::io::Write;
use std::path::Path;
use std::process::{Command, Stdio};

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

fn run_git_with_stdin(
    cwd: &str,
    args: &[&str],
    input: &[u8],
) -> Result<std::process::Output, String> {
    let mut cmd = Command::new("git");
    cmd.arg("-c")
        .arg("core.quotepath=false")
        .args(args)
        .current_dir(cwd)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000);
    }
    if let Some(p) = enriched_git_path() {
        cmd.env("PATH", p);
    }
    let mut child = cmd.spawn().map_err(|e| format!("启动 git 失败: {e}"))?;
    if let Some(mut stdin) = child.stdin.take() {
        stdin
            .write_all(input)
            .map_err(|e| format!("写入 git stdin 失败: {e}"))?;
    }
    child
        .wait_with_output()
        .map_err(|e| format!("等待 git 输出失败: {e}"))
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

pub fn current_head_sha(workspace_path: &str) -> Option<String> {
    let p = Path::new(workspace_path);
    if !p.is_dir() {
        return None;
    }
    let out = run_git(workspace_path, &["rev-parse", "--verify", "HEAD"]).ok()?;
    if !out.status.success() {
        return None;
    }
    let sha = String::from_utf8_lossy(&out.stdout).trim().to_string();
    if sha.is_empty() {
        None
    } else {
        Some(sha)
    }
}

fn should_skip_untracked_preview(rel_path: &str) -> bool {
    let lower = rel_path.to_ascii_lowercase();
    let ignored_names = [
        "cargo.lock",
        "pnpm-lock.yaml",
        "package-lock.json",
        "yarn.lock",
        "bun.lock",
        "bun.lockb",
    ];
    let file_name = Path::new(&lower)
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or(&lower);
    if ignored_names.contains(&file_name) {
        return true;
    }
    for prefix in ["dist/", "target/", "node_modules/", "src-tauri/gen/"] {
        if lower.starts_with(prefix) || lower.contains(&format!("/{prefix}")) {
            return true;
        }
    }
    for ext in [
        ".min.js", ".min.css", ".snap", ".svg", ".map", ".pbtxt", ".png", ".jpg", ".jpeg", ".webp",
        ".gif", ".ico", ".pdf", ".zip", ".tar", ".gz", ".wasm", ".bin", ".exe", ".dll", ".so",
        ".dylib",
    ] {
        if lower.ends_with(ext) {
            return true;
        }
    }
    false
}

fn read_untracked_preview_section(repo_root: &str) -> String {
    const MAX_FILES: usize = 6;
    const MAX_FILE_BYTES: usize = 2_500;

    let Ok(out) = run_git(repo_root, &["ls-files", "--others", "--exclude-standard"]) else {
        return String::new();
    };
    if !out.status.success() {
        return String::new();
    }

    let mut entries = Vec::new();
    for line in String::from_utf8_lossy(&out.stdout).lines() {
        let rel = line.trim().trim_matches('"');
        if rel.is_empty() || rel.ends_with('/') || should_skip_untracked_preview(rel) {
            continue;
        }
        let full_path = Path::new(repo_root).join(rel);
        if !full_path.is_file() {
            continue;
        }
        let Ok(bytes) = std::fs::read(&full_path) else {
            continue;
        };
        let probe_len = bytes.len().min(4096);
        if bytes[..probe_len].contains(&0u8) {
            continue;
        }
        let text = String::from_utf8_lossy(&bytes);
        let snippet = if text.len() <= MAX_FILE_BYTES {
            text.to_string()
        } else {
            let cut = session_hub_workflow::truncate_utf8(&text, MAX_FILE_BYTES);
            format!("{cut}\n... (file preview truncated)")
        };
        entries.push(format!("--- /dev/null\n+++ b/{rel}\n{snippet}"));
        if entries.len() >= MAX_FILES {
            break;
        }
    }
    if entries.is_empty() {
        String::new()
    } else {
        format!("# untracked new files\n{}", entries.join("\n\n"))
    }
}

/// Collect a concise, lockfile-free, UTF-8-safe snapshot of the workspace's git status,
/// stat summary, commit log (when comparing against a base ref), compact diff, and
/// untracked text file previews so reviewer stages always see the full ground truth.
#[allow(dead_code)]
pub fn collect_workflow_git_diff(workspace_path: &str, max_bytes: usize) -> String {
    collect_workflow_git_diff_from_base(workspace_path, None, max_bytes, 2)
}

#[allow(dead_code)]
pub fn collect_workflow_git_diff_with_context(
    workspace_path: &str,
    max_bytes: usize,
    context_lines: u8,
) -> String {
    collect_workflow_git_diff_from_base(workspace_path, None, max_bytes, context_lines)
}

pub fn collect_workflow_git_diff_from_base(
    workspace_path: &str,
    base_ref: Option<&str>,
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

    let resolved_base = base_ref
        .map(str::trim)
        .filter(|s| !s.is_empty() && *s != "HEAD")
        .and_then(|raw| {
            // Try merge-base first (ideal for branch refs), then verify raw commit SHA
            if let Ok(mb) = run_git(&repo_root, &["merge-base", raw, "HEAD"]) {
                if mb.status.success() {
                    let s = String::from_utf8_lossy(&mb.stdout).trim().to_string();
                    if !s.is_empty() {
                        return Some(s);
                    }
                }
            }
            if let Ok(chk) = run_git(&repo_root, &["rev-parse", "--verify", raw]) {
                if chk.status.success() {
                    let s = String::from_utf8_lossy(&chk.stdout).trim().to_string();
                    if !s.is_empty() {
                        return Some(s);
                    }
                }
            }
            None
        });
    let effective_base = resolved_base.as_deref().unwrap_or("HEAD");

    let mut sections: Vec<String> = Vec::new();
    let status_short = run_git(&repo_root, &["status", "--short"])
        .ok()
        .filter(|o| o.status.success())
        .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
        .unwrap_or_default();
    if !status_short.is_empty() {
        sections.push(format!("# git status --short\n{status_short}"));
    }

    if effective_base != "HEAD" {
        let range = format!("{effective_base}..HEAD");
        if let Ok(log_out) = run_git(&repo_root, &["log", "--oneline", "-n", "15", &range]) {
            if log_out.status.success() {
                let s = String::from_utf8_lossy(&log_out.stdout).trim().to_string();
                if !s.is_empty() {
                    sections.push(format!("# git log --oneline {range}\n{s}"));
                }
            }
        }
    }

    let mut stat_args = vec!["diff", "--stat", effective_base, "--", "."];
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
    let mut diff_head_args = vec!["diff", ctx_arg.as_str(), effective_base, "--", "."];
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

    if !status_short.is_empty() {
        let untracked = read_untracked_preview_section(&repo_root);
        if !untracked.is_empty() {
            sections.push(untracked);
        }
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

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WorktreeMergeStrategy {
    #[default]
    Squash,
    MergeCommit,
    RebaseFf,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WorkflowDeliveryAction {
    Merge,
    CommitOnly,
    ApplyUncommitted,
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

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeDeliveryResult {
    pub action: WorkflowDeliveryAction,
    pub strategy: Option<WorktreeMergeStrategy>,
    pub merged_into_branch: Option<String>,
    pub worktree_branch: String,
    pub committed_changes: bool,
    pub cleaned_up: bool,
    pub message: String,
}

#[derive(Debug, Clone)]
pub struct DeliveryDiffContext {
    pub status_short: String,
    pub diff_stat: String,
    pub commit_log: String,
    pub diff_snippet: String,
    pub has_changes: bool,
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

fn collect_conflict_files(repo_dir: &str) -> Vec<String> {
    run_git(repo_dir, &["diff", "--name-only", "--diff-filter=U"])
        .ok()
        .filter(|o| o.status.success())
        .map(|o| {
            String::from_utf8_lossy(&o.stdout)
                .lines()
                .map(str::trim)
                .filter(|l| !l.is_empty())
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default()
}

fn format_conflict_suffix(files: &[String]) -> String {
    if files.is_empty() {
        return String::new();
    }
    let shown: Vec<&str> = files.iter().take(8).map(String::as_str).collect();
    let extra = files.len().saturating_sub(shown.len());
    if extra > 0 {
        format!("\n冲突文件：\n- {}\n- ... 等共 {} 个", shown.join("\n- "), files.len())
    } else {
        format!("\n冲突文件：\n- {}", shown.join("\n- "))
    }
}

fn resolve_delivery_base_ref(
    origin_workspace: Option<&str>,
    target_workspace: &str,
    base_branch: Option<&str>,
) -> Option<String> {
    let base_candidate = origin_workspace
        .filter(|p| Path::new(p).is_dir())
        .map(current_branch_name)
        .filter(|b| b != "HEAD")
        .or_else(|| {
            base_branch
                .map(str::trim)
                .filter(|b| !b.is_empty() && *b != "HEAD")
                .map(str::to_string)
        });
    if let Some(ref b) = base_candidate {
        if let Ok(out) = run_git(target_workspace, &["merge-base", b, "HEAD"]) {
            if out.status.success() {
                let mb = String::from_utf8_lossy(&out.stdout).trim().to_string();
                if !mb.is_empty() {
                    return Some(mb);
                }
            }
        }
    }
    if let Some(b) = base_branch.map(str::trim).filter(|b| !b.is_empty() && *b != "HEAD") {
        if let Ok(out) = run_git(target_workspace, &["merge-base", b, "HEAD"]) {
            if out.status.success() {
                let mb = String::from_utf8_lossy(&out.stdout).trim().to_string();
                if !mb.is_empty() {
                    return Some(mb);
                }
            }
        }
    }
    None
}

pub fn collect_delivery_diff_context(
    origin_workspace: Option<&str>,
    target_workspace: &str,
    _branch: Option<&str>,
    base_branch: Option<&str>,
    max_bytes: usize,
) -> Result<DeliveryDiffContext, String> {
    if !Path::new(target_workspace).is_dir() {
        return Err("目标工作目录不存在".to_string());
    }

    let status_short = run_git(target_workspace, &["status", "--short"])
        .ok()
        .filter(|o| o.status.success())
        .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
        .unwrap_or_default();

    let merge_base = resolve_delivery_base_ref(origin_workspace, target_workspace, base_branch);
    let diff_base = merge_base.as_deref().unwrap_or("HEAD");

    let diff_stat = run_git(target_workspace, &["diff", "--stat", diff_base])
        .ok()
        .filter(|o| o.status.success())
        .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
        .unwrap_or_default();

    let commit_log = if let Some(ref mb) = merge_base {
        let range = format!("{mb}..HEAD");
        run_git(target_workspace, &["log", "--oneline", "-n", "20", &range])
            .ok()
            .filter(|o| o.status.success())
            .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
            .unwrap_or_default()
    } else {
        String::new()
    };

    let exclude_specs = [
        "--",
        ".",
        ":(exclude)Cargo.lock",
        ":(exclude)pnpm-lock.yaml",
        ":(exclude)package-lock.json",
        ":(exclude)yarn.lock",
        ":(exclude)dist/*",
        ":(exclude)*.min.js",
    ];

    let mut diff_args: Vec<&str> = vec!["diff", "--no-color", "-U2", diff_base];
    diff_args.extend_from_slice(&exclude_specs);

    let mut diff_text = run_git(target_workspace, &diff_args)
        .ok()
        .filter(|o| o.status.success())
        .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
        .unwrap_or_default();

    // Include untracked file names / brief summary when working tree has new files
    let untracked_lines: Vec<String> = status_short
        .lines()
        .filter(|l| l.starts_with("?? "))
        .map(|l| l[3..].trim().to_string())
        .filter(|l| !l.is_empty())
        .collect();
    if !untracked_lines.is_empty() {
        let mut section = String::from("### 新增未跟踪文件\n");
        for path in untracked_lines.iter().take(20) {
            section.push_str(&format!("- {path}\n"));
        }
        if !diff_text.is_empty() {
            diff_text.push_str("\n\n");
        }
        diff_text.push_str(section.trim_end());
    }

    let diff_snippet = if diff_text.len() <= max_bytes {
        diff_text
    } else {
        let cut = session_hub_workflow::truncate_utf8(&diff_text, max_bytes);
        format!("{cut}\n... (diff 已截断)")
    };

    let has_changes = !status_short.is_empty()
        || !diff_stat.is_empty()
        || !commit_log.is_empty()
        || !diff_snippet.is_empty();

    Ok(DeliveryDiffContext {
        status_short,
        diff_stat,
        commit_log,
        diff_snippet,
        has_changes,
    })
}

pub fn build_heuristic_commit_message(
    goal: &str,
    status_short: &str,
    diff_stat: &str,
    locale: &str,
) -> String {
    let mut files: Vec<String> = Vec::new();
    for line in status_short.lines() {
        let trimmed = line.trim();
        if trimmed.len() > 2 {
            let path = trimmed[2..].trim().trim_start_matches("-> ").trim();
            if !path.is_empty() && !files.contains(&path.to_string()) {
                files.push(path.to_string());
            }
        }
    }
    if files.is_empty() {
        for line in diff_stat.lines() {
            if let Some((left, _)) = line.split_once('|') {
                let path = left.trim();
                if !path.is_empty() && !files.contains(&path.to_string()) {
                    files.push(path.to_string());
                }
            }
        }
    }

    let mut clean_goal = goal.to_string();
    while let (Some(open_idx), Some(close_idx)) = (
        clean_goal.find("<attached_files>"),
        clean_goal.find("</attached_files>"),
    ) {
        if open_idx < close_idx {
            let end = close_idx + "</attached_files>".len();
            clean_goal.replace_range(open_idx..end, "");
        } else {
            break;
        }
    }
    let lower_goal = clean_goal.trim().to_lowercase();
    let all_docs = !files.is_empty()
        && files
            .iter()
            .all(|f| f.ends_with(".md") || f.starts_with("docs/"));
    let all_tests = !files.is_empty()
        && files
            .iter()
            .all(|f| f.contains("test") || f.contains("spec"));

    let commit_type = if all_docs {
        "docs"
    } else if all_tests {
        "test"
    } else if ["fix", "bug", "error", "crash", "修复", "报错", "异常", "崩溃", "失败"]
        .iter()
        .any(|k| lower_goal.contains(k))
    {
        "fix"
    } else if ["refactor", "cleanup", "optimize", "重构", "优化", "清理"]
        .iter()
        .any(|k| lower_goal.contains(k))
    {
        "refactor"
    } else if ["chore", "config", "bump", "release", "配置", "升级"]
        .iter()
        .any(|k| lower_goal.contains(k))
    {
        "chore"
    } else {
        "feat"
    };

    let scope = files.first().and_then(|f| {
        let parts: Vec<&str> = f.split(['/', '\\']).filter(|p| !p.is_empty()).collect();
        if parts.len() >= 2 && matches!(parts[0], "crates" | "src" | "src-tauri" | "packages") {
            let candidate = parts[1].split('.').next().unwrap_or("");
            if !candidate.is_empty() && candidate != "src" && candidate != "components" {
                return Some(candidate.to_string());
            }
            if parts.len() >= 3 && parts[1] == "components" {
                let c = parts[2].split('.').next().unwrap_or("");
                if !c.is_empty() {
                    return Some(c.to_string());
                }
            }
        }
        None
    });

    let header_prefix = match scope {
        Some(ref s) => format!("{commit_type}({s}): "),
        None => format!("{commit_type}: "),
    };

    let is_en = locale.eq_ignore_ascii_case("en");
    if files.is_empty() {
        let fallback = if is_en {
            "apply workflow changes".to_string()
        } else {
            "应用工作流变更".to_string()
        };
        return format!("{header_prefix}{fallback}");
    }

    let names: Vec<String> = files
        .iter()
        .take(3)
        .map(|f| {
            f.rsplit(['/', '\\'])
                .next()
                .unwrap_or(f.as_str())
                .to_string()
        })
        .collect();
    let summary = if files.len() == 1 {
        if is_en {
            format!("update {}", names[0])
        } else {
            format!("更新 {}", names[0])
        }
    } else if files.len() <= 3 {
        if is_en {
            format!("update {}", names.join(", "))
        } else {
            format!("更新 {} 等 {} 个文件", names.join("、"), files.len())
        }
    } else if is_en {
        format!("update {} and {} more files", names[0], files.len() - 1)
    } else {
        format!("更新 {} 等 {} 个文件", names.join("、"), files.len())
    };

    format!("{header_prefix}{summary}")
}

#[allow(clippy::too_many_arguments)]
pub fn deliver_workflow_worktree(
    origin_workspace: &str,
    worktree_root: &str,
    branch: &str,
    base_branch: Option<&str>,
    action: WorkflowDeliveryAction,
    strategy: Option<WorktreeMergeStrategy>,
    commit_message: &str,
    new_branch_name: Option<&str>,
    cleanup_after: bool,
) -> Result<WorktreeDeliveryResult, String> {
    if !Path::new(worktree_root).is_dir() {
        return Err("隔离 Worktree 目录不存在或已被清理".to_string());
    }
    let root_out = run_git(origin_workspace, &["rev-parse", "--show-toplevel"])?;
    if !root_out.status.success() {
        return Err("主工作区已不是有效的 Git 仓库".to_string());
    }
    let origin_root = String::from_utf8_lossy(&root_out.stdout).trim().to_string();

    let effective_msg = {
        let t = commit_message.trim();
        if t.is_empty() {
            format!("feat: apply changes from {branch}")
        } else {
            t.to_string()
        }
    };

    match action {
        WorkflowDeliveryAction::Merge => {
            if is_dirty(&origin_root) {
                return Err("主工作区存在未提交改动，请先提交或暂存后再合并".to_string());
            }

            let mut committed_changes = false;
            if is_dirty(worktree_root) {
                let _ = git_commit(worktree_root, &effective_msg, true)?;
                committed_changes = true;
            }

            let ahead = count_commits_between(&origin_root, "HEAD", branch);
            if ahead == 0 {
                return Err("隔离分支相对于当前主分支没有可合并的新改动".to_string());
            }

            let main_branch = current_branch_name(&origin_root);
            let strat = strategy.unwrap_or_default();

            match strat {
                WorktreeMergeStrategy::Squash => {
                    let sq_out = run_git(&origin_root, &["merge", "--squash", branch])?;
                    if !sq_out.status.success() {
                        let conflicts = collect_conflict_files(&origin_root);
                        let stderr = String::from_utf8_lossy(&sq_out.stderr).trim().to_string();
                        let stdout = String::from_utf8_lossy(&sq_out.stdout).trim().to_string();
                        // Squash merge does not write MERGE_HEAD; reset --merge safely restores clean state
                        let _ = run_git(&origin_root, &["reset", "--merge"]);
                        let reason = if !stderr.is_empty() { stderr } else { stdout };
                        return Err(format!(
                            "Squash 合并存在冲突，已自动回滚主工作区（隔离分支 {branch} 已保留）: {reason}{}",
                            format_conflict_suffix(&conflicts)
                        ));
                    }
                    let commit_out = run_git(&origin_root, &["commit", "-m", &effective_msg])?;
                    if !commit_out.status.success() {
                        let stderr = String::from_utf8_lossy(&commit_out.stderr).trim().to_string();
                        let stdout = String::from_utf8_lossy(&commit_out.stdout).trim().to_string();
                        let _ = run_git(&origin_root, &["reset", "--merge"]);
                        let reason = if !stderr.is_empty() { stderr } else { stdout };
                        return Err(format!("创建 Squash 提交失败: {reason}"));
                    }
                }
                WorktreeMergeStrategy::MergeCommit => {
                    let merge_msg = {
                        let first_line = effective_msg.lines().next().unwrap_or(&effective_msg).trim();
                        if effective_msg.contains('\n') {
                            format!("Merge {branch}: {effective_msg}")
                        } else {
                            format!("Merge {branch}: {first_line}")
                        }
                    };
                    let merge_out =
                        run_git(&origin_root, &["merge", "--no-ff", branch, "-m", &merge_msg])?;
                    if !merge_out.status.success() {
                        let conflicts = collect_conflict_files(&origin_root);
                        let stderr = String::from_utf8_lossy(&merge_out.stderr).trim().to_string();
                        let stdout = String::from_utf8_lossy(&merge_out.stdout).trim().to_string();
                        let _ = run_git(&origin_root, &["merge", "--abort"]);
                        let reason = if !stderr.is_empty() { stderr } else { stdout };
                        return Err(format!(
                            "合并存在冲突，已自动中止以保护主工作区（隔离分支 {branch} 已保留）: {reason}{}",
                            format_conflict_suffix(&conflicts)
                        ));
                    }
                }
                WorktreeMergeStrategy::RebaseFf => {
                    let rb_out = run_git(worktree_root, &["rebase", &main_branch])?;
                    if !rb_out.status.success() {
                        let conflicts = collect_conflict_files(worktree_root);
                        let stderr = String::from_utf8_lossy(&rb_out.stderr).trim().to_string();
                        let stdout = String::from_utf8_lossy(&rb_out.stdout).trim().to_string();
                        let _ = run_git(worktree_root, &["rebase", "--abort"]);
                        let reason = if !stderr.is_empty() { stderr } else { stdout };
                        return Err(format!(
                            "Rebase 存在冲突，已自动中止（隔离分支 {branch} 与主工作区均未受损）: {reason}{}",
                            format_conflict_suffix(&conflicts)
                        ));
                    }
                    let ff_out = run_git(&origin_root, &["merge", "--ff-only", branch])?;
                    if !ff_out.status.success() {
                        let stderr = String::from_utf8_lossy(&ff_out.stderr).trim().to_string();
                        let stdout = String::from_utf8_lossy(&ff_out.stdout).trim().to_string();
                        let reason = if !stderr.is_empty() { stderr } else { stdout };
                        return Err(format!("Fast-Forward 合并失败: {reason}"));
                    }
                }
            }

            let mut cleaned_up = false;
            if cleanup_after {
                cleanup_workflow_worktree(&origin_root, worktree_root, Some(branch), true)?;
                cleaned_up = true;
            }

            Ok(WorktreeDeliveryResult {
                action: WorkflowDeliveryAction::Merge,
                strategy: Some(strat),
                merged_into_branch: Some(main_branch.clone()),
                worktree_branch: branch.to_string(),
                committed_changes,
                cleaned_up,
                message: format!("已成功合并 {branch} 到 {main_branch}"),
            })
        }
        WorkflowDeliveryAction::CommitOnly => {
            let mut committed_changes = false;
            if is_dirty(worktree_root) {
                let _ = git_commit(worktree_root, &effective_msg, true)?;
                committed_changes = true;
            }

            let compare_base = base_branch
                .map(str::trim)
                .filter(|b| !b.is_empty() && *b != "HEAD")
                .unwrap_or("HEAD");
            let ahead = if compare_base != "HEAD" {
                count_commits_between(&origin_root, compare_base, branch)
            } else {
                count_commits_between(&origin_root, "HEAD", branch)
            };
            if !committed_changes && ahead == 0 {
                return Err("隔离分支暂无可提交的新改动".to_string());
            }

            let mut effective_branch = branch.to_string();
            if let Some(raw_new) = new_branch_name.map(str::trim).filter(|s| !s.is_empty()) {
                if raw_new != branch {
                    let chk = run_git(worktree_root, &["check-ref-format", "--branch", raw_new])?;
                    if !chk.status.success() {
                        return Err(format!("无效的目标分支名称: {raw_new}"));
                    }
                    let mv = run_git(worktree_root, &["branch", "-m", branch, raw_new])?;
                    if !mv.status.success() {
                        let stderr = String::from_utf8_lossy(&mv.stderr).trim().to_string();
                        return Err(format!("重命名分支失败: {stderr}"));
                    }
                    effective_branch = raw_new.to_string();
                }
            }

            let mut cleaned_up = false;
            if cleanup_after {
                // Keep the local branch intact while removing the temporary worktree directory
                cleanup_workflow_worktree(&origin_root, worktree_root, Some(&effective_branch), false)?;
                cleaned_up = true;
            }

            Ok(WorktreeDeliveryResult {
                action: WorkflowDeliveryAction::CommitOnly,
                strategy: None,
                merged_into_branch: None,
                worktree_branch: effective_branch.clone(),
                committed_changes,
                cleaned_up,
                message: if cleaned_up {
                    format!("已提交到分支 {effective_branch} 并清理 Worktree 目录（分支已保留）")
                } else {
                    format!("已提交到隔离分支 {effective_branch}")
                },
            })
        }
        WorkflowDeliveryAction::ApplyUncommitted => {
            let merge_base = resolve_delivery_base_ref(Some(&origin_root), worktree_root, base_branch)
                .unwrap_or_else(|| "HEAD".to_string());

            let _ = run_git(worktree_root, &["add", "-N", "."]);
            let patch_out = run_git(worktree_root, &["diff", "--binary", &merge_base]);
            let _ = run_git(worktree_root, &["reset", "--mixed"]);

            let patch_out = patch_out?;
            if !patch_out.status.success() {
                let stderr = String::from_utf8_lossy(&patch_out.stderr).trim().to_string();
                return Err(format!("生成补丁失败: {stderr}"));
            }
            if patch_out.stdout.is_empty() {
                return Err("隔离分支暂无可应用的改动".to_string());
            }

            let check_out = run_git_with_stdin(&origin_root, &["apply", "--check"], &patch_out.stdout)?;
            if !check_out.status.success() {
                let stderr = String::from_utf8_lossy(&check_out.stderr).trim().to_string();
                return Err(format!(
                    "补丁无法干净应用到主工作区（主工作区未被修改，隔离分支 {branch} 已保留）: {stderr}"
                ));
            }

            let apply_out = run_git_with_stdin(&origin_root, &["apply"], &patch_out.stdout)?;
            if !apply_out.status.success() {
                let stderr = String::from_utf8_lossy(&apply_out.stderr).trim().to_string();
                return Err(format!("应用补丁失败: {stderr}"));
            }

            let mut cleaned_up = false;
            if cleanup_after {
                cleanup_workflow_worktree(&origin_root, worktree_root, Some(branch), true)?;
                cleaned_up = true;
            }

            Ok(WorktreeDeliveryResult {
                action: WorkflowDeliveryAction::ApplyUncommitted,
                strategy: None,
                merged_into_branch: None,
                worktree_branch: branch.to_string(),
                committed_changes: false,
                cleaned_up,
                message: if cleaned_up {
                    "已将改动应用到主工作区（未提交）并清理 Worktree".to_string()
                } else {
                    "已将改动应用到主工作区（未提交）".to_string()
                },
            })
        }
    }
}

pub fn merge_workflow_worktree(
    origin_workspace: &str,
    worktree_root: &str,
    branch: &str,
    commit_message: &str,
    cleanup_after: bool,
) -> Result<WorktreeMergeResult, String> {
    let res = deliver_workflow_worktree(
        origin_workspace,
        worktree_root,
        branch,
        None,
        WorkflowDeliveryAction::Merge,
        Some(WorktreeMergeStrategy::MergeCommit),
        commit_message,
        None,
        cleanup_after,
    )?;
    Ok(WorktreeMergeResult {
        merged_into_branch: res.merged_into_branch.unwrap_or_default(),
        worktree_branch: res.worktree_branch,
        committed_changes: res.committed_changes,
        cleaned_up: res.cleaned_up,
        message: res.message,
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

    #[test]
    fn worktree_squash_merge_compresses_commits_and_aborts_on_conflict() {
        let repo_dir = tempdir().unwrap();
        init_test_repo(repo_dir.path());
        let repo_str = repo_dir.path().to_string_lossy().to_string();

        let short_id = format!("sq{}", chrono::Utc::now().timestamp_nanos_opt().unwrap_or(0) & 0xffff_ffff);
        let wt = create_workflow_worktree(&repo_str, &short_id).unwrap();

        // Two commits in worktree
        std::fs::write(Path::new(&wt.worktree_root).join("a.txt"), "one\n").unwrap();
        let _ = git_commit(&wt.worktree_root, "step 1", true).unwrap();
        std::fs::write(Path::new(&wt.worktree_root).join("b.txt"), "two\n").unwrap();
        let _ = git_commit(&wt.worktree_root, "step 2", true).unwrap();

        let res = deliver_workflow_worktree(
            &repo_str,
            &wt.worktree_root,
            &wt.branch,
            Some(&wt.base_branch),
            WorkflowDeliveryAction::Merge,
            Some(WorktreeMergeStrategy::Squash),
            "feat: squashed workflow output",
            None,
            true,
        )
        .unwrap();
        assert!(res.cleaned_up);
        assert_eq!(res.strategy, Some(WorktreeMergeStrategy::Squash));
        // Main should be exactly 1 commit ahead of initial
        let log_out = run_git(&repo_str, &["log", "--oneline"]).unwrap();
        let lines: Vec<&str> = std::str::from_utf8(&log_out.stdout).unwrap().lines().collect();
        assert_eq!(lines.len(), 2);
        assert!(lines[0].contains("feat: squashed workflow output"));
        assert!(repo_dir.path().join("a.txt").is_file());
        assert!(repo_dir.path().join("b.txt").is_file());

        // Squash conflict aborts cleanly
        let short_id2 = format!("sqc{}", chrono::Utc::now().timestamp_nanos_opt().unwrap_or(0) & 0xffff_ffff);
        let wt2 = create_workflow_worktree(&repo_str, &short_id2).unwrap();
        std::fs::write(Path::new(&wt2.worktree_root).join("hello.txt"), "wt edit\n").unwrap();
        std::fs::write(repo_dir.path().join("hello.txt"), "main edit\n").unwrap();
        let _ = git_commit(&repo_str, "main hello edit", true).unwrap();

        let err = deliver_workflow_worktree(
            &repo_str,
            &wt2.worktree_root,
            &wt2.branch,
            Some(&wt2.base_branch),
            WorkflowDeliveryAction::Merge,
            Some(WorktreeMergeStrategy::Squash),
            "conflict squash",
            None,
            true,
        );
        assert!(err.is_err());
        assert!(err.unwrap_err().contains("hello.txt"));
        assert!(!is_dirty(&repo_str));
        let _ = cleanup_workflow_worktree(&repo_str, &wt2.worktree_root, Some(&wt2.branch), true);
    }

    #[test]
    fn worktree_commit_only_renames_branch_and_keeps_it_after_cleanup() {
        let repo_dir = tempdir().unwrap();
        init_test_repo(repo_dir.path());
        let repo_str = repo_dir.path().to_string_lossy().to_string();

        let short_id = format!("co{}", chrono::Utc::now().timestamp_nanos_opt().unwrap_or(0) & 0xffff_ffff);
        let wt = create_workflow_worktree(&repo_str, &short_id).unwrap();
        std::fs::write(Path::new(&wt.worktree_root).join("note.txt"), "saved\n").unwrap();

        let new_branch = format!("feat/wf-saved-{short_id}");
        let res = deliver_workflow_worktree(
            &repo_str,
            &wt.worktree_root,
            &wt.branch,
            Some(&wt.base_branch),
            WorkflowDeliveryAction::CommitOnly,
            None,
            "feat: save on feature branch",
            Some(&new_branch),
            true,
        )
        .unwrap();
        assert!(res.committed_changes);
        assert!(res.cleaned_up);
        assert_eq!(res.worktree_branch, new_branch);
        assert!(!Path::new(&wt.worktree_root).exists());
        assert!(!repo_dir.path().join("note.txt").exists());
        // Renamed branch must still exist in main repo
        let br_check = run_git(&repo_str, &["rev-parse", "--verify", &new_branch]).unwrap();
        assert!(br_check.status.success());
    }

    #[test]
    fn worktree_apply_uncommitted_transfers_modified_and_untracked_files() {
        let repo_dir = tempdir().unwrap();
        init_test_repo(repo_dir.path());
        let repo_str = repo_dir.path().to_string_lossy().to_string();

        let short_id = format!("ap{}", chrono::Utc::now().timestamp_nanos_opt().unwrap_or(0) & 0xffff_ffff);
        let wt = create_workflow_worktree(&repo_str, &short_id).unwrap();
        std::fs::write(Path::new(&wt.worktree_root).join("hello.txt"), "modified in wt\n").unwrap();
        std::fs::write(Path::new(&wt.worktree_root).join("new_file.txt"), "untracked in wt\n").unwrap();

        let res = deliver_workflow_worktree(
            &repo_str,
            &wt.worktree_root,
            &wt.branch,
            Some(&wt.base_branch),
            WorkflowDeliveryAction::ApplyUncommitted,
            None,
            "",
            None,
            true,
        )
        .unwrap();
        assert!(res.cleaned_up);
        assert!(!res.committed_changes);
        assert!(!Path::new(&wt.worktree_root).exists());
        assert_eq!(
            std::fs::read_to_string(repo_dir.path().join("hello.txt")).unwrap(),
            "modified in wt\n"
        );
        assert_eq!(
            std::fs::read_to_string(repo_dir.path().join("new_file.txt")).unwrap(),
            "untracked in wt\n"
        );
        assert!(is_dirty(&repo_str));
    }

    #[test]
    fn workflow_diff_from_base_captures_committed_and_untracked_text_only() {
        let repo_dir = tempdir().unwrap();
        init_test_repo(repo_dir.path());
        let repo_str = repo_dir.path().to_string_lossy().to_string();
        let base_sha = current_head_sha(&repo_str).expect("base sha");

        // Agent commits a change inside the stage
        std::fs::write(repo_dir.path().join("hello.txt"), "committed by agent\n").unwrap();
        let _ = run_git(&repo_str, &["add", "hello.txt"]).unwrap();
        let _ = run_git(&repo_str, &["commit", "-m", "agent commit"]).unwrap();

        // Plain HEAD diff is empty, but base_sha diff still sees the agent's commit
        assert!(collect_workflow_git_diff_from_base(&repo_str, None, 8000, 2).is_empty());
        let diff_from_base =
            collect_workflow_git_diff_from_base(&repo_str, Some(&base_sha), 8000, 2);
        assert!(diff_from_base.contains("committed by agent"));
        assert!(diff_from_base.contains("agent commit"));

        // Untracked text file (including inside a brand-new untracked directory) is previewed, binary file is skipped
        std::fs::write(repo_dir.path().join("notes.md"), "hello untracked\n").unwrap();
        std::fs::create_dir_all(repo_dir.path().join("new_dir")).unwrap();
        std::fs::write(repo_dir.path().join("new_dir/sub.txt"), "nested untracked file\n").unwrap();
        std::fs::write(repo_dir.path().join("blob.dat"), [0u8, 1u8, 2u8, 0u8]).unwrap();
        let diff_with_untracked =
            collect_workflow_git_diff_from_base(&repo_str, Some(&base_sha), 8000, 2);
        assert!(diff_with_untracked.contains("# untracked new files"));
        assert!(diff_with_untracked.contains("hello untracked"));
        assert!(diff_with_untracked.contains("new_dir/sub.txt"));
        assert!(diff_with_untracked.contains("nested untracked file"));
        assert!(!diff_with_untracked.contains("+++ b/blob.dat"));
    }
}
