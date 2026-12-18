use serde::{Deserialize, Serialize};
use std::path::Path;
use std::process::Command;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitChangedFile {
    pub path: String,
    pub status: String, // "M" | "A" | "D" | "R" | "??"
    pub staged: bool,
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
}

fn enriched_git_path() -> Option<std::ffi::OsString> {
    let mut dirs: Vec<std::path::PathBuf> = Vec::new();
    for extra in ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin"] {
        dirs.push(std::path::PathBuf::from(extra));
    }
    if let Some(existing) = std::env::var_os("PATH") {
        for seg in std::env::split_paths(&existing) {
            if !dirs.contains(&seg) {
                dirs.push(seg);
            }
        }
    }
    std::env::join_paths(dirs).ok()
}

fn run_git(cwd: &str, args: &[&str]) -> Result<std::process::Output, String> {
    let mut cmd = Command::new("git");
    cmd.args(args).current_dir(cwd);
    if let Some(p) = enriched_git_path() {
        cmd.env("PATH", p);
    }
    cmd.output().map_err(|e| format!("执行 git 失败: {e}"))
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
        });
    }
    let repo_root = String::from_utf8_lossy(&root_out.stdout).trim().to_string();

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
        });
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

    // Recent 10 commits
    let mut recent_commits = Vec::new();
    if let Ok(log_out) = run_git(
        &repo_root,
        &["log", "-n", "10", "--pretty=format:%h\t%s\t%cr\t%an"],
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
    })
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
