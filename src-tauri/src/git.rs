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
