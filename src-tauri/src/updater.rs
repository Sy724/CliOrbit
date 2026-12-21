use serde::{Deserialize, Serialize};
use serde_json::Value;
use session_hub_runner::ChatManager;
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Emitter};

use crate::terminal::TerminalManager;

const DEFAULT_REPO_URL: &str = "https://github.com/Sy724/CliOrbit.git";
const DEFAULT_BRANCH: &str = "main";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct InstallMetaFile {
    install_mode: Option<String>,
    repo: Option<String>,
    branch: Option<String>,
    version: Option<String>,
    commit: Option<String>,
    short_commit: Option<String>,
    src_dir: Option<String>,
    install_dir: Option<String>,
    installed_at: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppVersionInfo {
    pub version: String,
    pub git_sha: String,
    pub git_short_sha: String,
    pub branch: String,
    pub build_ts: String,
    pub repo_url: String,
    pub install_mode: String,
    pub app_bundle_path: Option<String>,
    pub src_dir: String,
    pub can_auto_update: bool,
    pub cannot_update_reason: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateCommitItem {
    pub sha: String,
    pub message: String,
    pub date: String,
    pub author: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateCheckResult {
    pub current: AppVersionInfo,
    pub has_update: bool,
    pub latest_version: Option<String>,
    pub latest_sha: String,
    pub latest_short_sha: String,
    pub ahead_by: usize,
    pub commits: Vec<UpdateCommitItem>,
    pub compare_url: Option<String>,
    pub checked_at: i64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateProgressEvent {
    pub stage: String,
    pub message: String,
    pub log_line: Option<String>,
    pub built_app_path: Option<String>,
    pub built_commit: Option<String>,
    pub built_short_commit: Option<String>,
    pub built_version: Option<String>,
    pub error: Option<String>,
}

#[derive(Debug, Clone)]
struct ReadyUpdate {
    built_app_path: String,
    built_commit: String,
    built_short_commit: String,
    built_version: String,
    repo_url: String,
    branch: String,
    src_dir: String,
}

#[derive(Default)]
struct UpdaterInner {
    running_pid: Option<u32>,
    cancelled: bool,
    ready: Option<ReadyUpdate>,
}

#[derive(Default)]
pub struct UpdaterManager {
    inner: Mutex<UpdaterInner>,
}

fn default_src_dir() -> String {
    dirs::home_dir()
        .map(|h| h.join(".local/share/cliorbit-src").to_string_lossy().to_string())
        .unwrap_or_else(|| "/tmp/cliorbit-src".to_string())
}

fn detect_app_bundle_path() -> Option<PathBuf> {
    let exe = std::env::current_exe().ok()?;
    for ancestor in exe.ancestors() {
        if let Some(name) = ancestor.file_name().and_then(|s| s.to_str()) {
            if name.ends_with(".app") && ancestor.is_dir() {
                return Some(ancestor.to_path_buf());
            }
        }
    }
    None
}

fn is_dir_writable(dir: &Path) -> bool {
    if !dir.is_dir() {
        return false;
    }
    let probe = dir.join(format!(".cliorbit-write-probe-{}", std::process::id()));
    match std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&probe)
    {
        Ok(_) => {
            let _ = std::fs::remove_file(&probe);
            true
        }
        Err(_) => false,
    }
}

fn load_install_meta(bundle_path: Option<&Path>) -> Option<InstallMetaFile> {
    if let Some(bundle) = bundle_path {
        let p = bundle.join("Contents/Resources/install-meta.json");
        if let Ok(raw) = std::fs::read_to_string(&p) {
            if let Ok(meta) = serde_json::from_str::<InstallMetaFile>(&raw) {
                return Some(meta);
            }
        }
    }
    let fallback = PathBuf::from(default_src_dir()).join(".install-meta.json");
    if let Ok(raw) = std::fs::read_to_string(&fallback) {
        if let Ok(meta) = serde_json::from_str::<InstallMetaFile>(&raw) {
            return Some(meta);
        }
    }
    None
}

fn extract_github_owner_repo(repo_url: &str) -> Option<(String, String)> {
    let trimmed = repo_url.trim().trim_end_matches('/').trim_end_matches(".git");
    let rest = trimmed
        .strip_prefix("https://github.com/")
        .or_else(|| trimmed.strip_prefix("http://github.com/"))
        .or_else(|| trimmed.strip_prefix("git@github.com:"))?;
    let mut parts = rest.split('/');
    let owner = parts.next()?.trim();
    let repo = parts.next()?.trim();
    if owner.is_empty() || repo.is_empty() {
        return None;
    }
    Some((owner.to_string(), repo.to_string()))
}

fn is_valid_git_sha(s: &str) -> bool {
    let t = s.trim();
    t.len() >= 7 && t.len() <= 40 && t.chars().all(|c| c.is_ascii_hexdigit())
}

fn short_sha(s: &str) -> String {
    if s.len() >= 7 {
        s[..7].to_string()
    } else {
        s.to_string()
    }
}

fn is_working_cargo_dir(dir: &Path) -> bool {
    let cargo = dir.join("cargo");
    let rustc = dir.join("rustc");
    if !cargo.is_file() || !rustc.is_file() {
        return false;
    }
    Command::new(&cargo)
        .arg("--version")
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .map(|s| s.success())
        .unwrap_or(false)
        && Command::new(&rustc)
            .arg("--version")
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .map(|s| s.success())
            .unwrap_or(false)
}

fn enriched_path_env() -> String {
    let mut paths: Vec<String> = Vec::new();
    let mut push_if_exists = |p: String| {
        if Path::new(&p).is_dir() && !paths.contains(&p) {
            paths.push(p);
        }
    };

    // Place the first actually-working Rust toolchain bin directory at the very front of PATH
    let mut rust_candidates: Vec<PathBuf> = Vec::new();
    if let Some(home) = dirs::home_dir() {
        rust_candidates.push(home.join(".cargo/bin"));
    }
    rust_candidates.push(PathBuf::from("/opt/homebrew/opt/rustup/bin"));
    rust_candidates.push(PathBuf::from("/opt/homebrew/bin"));
    rust_candidates.push(PathBuf::from("/usr/local/bin"));
    for cand in &rust_candidates {
        if is_working_cargo_dir(cand) {
            push_if_exists(cand.to_string_lossy().to_string());
            break;
        }
    }

    push_if_exists("/opt/homebrew/bin".to_string());
    push_if_exists("/usr/local/bin".to_string());
    if let Some(home) = dirs::home_dir() {
        for rel in [
            ".cargo/bin",
            ".local/bin",
            ".local/share/pnpm",
            "Library/pnpm",
            ".volta/bin",
            ".asdf/shims",
        ] {
            push_if_exists(home.join(rel).to_string_lossy().to_string());
        }
        // Pick up latest nvm node bin if present
        let nvm_dir = home.join(".nvm/versions/node");
        if let Ok(entries) = std::fs::read_dir(&nvm_dir) {
            let mut versions: Vec<String> = entries
                .flatten()
                .map(|e| e.file_name().to_string_lossy().to_string())
                .collect();
            versions.sort();
            if let Some(latest) = versions.last() {
                push_if_exists(nvm_dir.join(latest).join("bin").to_string_lossy().to_string());
            }
        }
    }
    if let Ok(existing) = std::env::var("PATH") {
        for seg in existing.split(':') {
            if !seg.is_empty() && !paths.contains(&seg.to_string()) {
                paths.push(seg.to_string());
            }
        }
    }
    for sys in ["/usr/bin", "/bin", "/usr/sbin", "/sbin"] {
        if !paths.contains(&sys.to_string()) {
            paths.push(sys.to_string());
        }
    }
    paths.join(":")
}

fn curl_get_text(url: &str, timeout_secs: u32) -> Result<String, String> {
    let ua = format!("CliOrbit/{}", env!("CARGO_PKG_VERSION"));
    let mut cmd = Command::new("curl");
    cmd.args([
        "-fsSL",
        "--max-time",
        &timeout_secs.to_string(),
        "-H",
        "Accept: application/vnd.github+json",
        "-H",
        "X-GitHub-Api-Version: 2022-11-28",
        "-H",
        &format!("User-Agent: {ua}"),
    ]);
    if let Ok(token) = std::env::var("GITHUB_TOKEN").or_else(|_| std::env::var("GH_TOKEN")) {
        let trimmed = token.trim();
        if !trimmed.is_empty() {
            cmd.args(["-H", &format!("Authorization: Bearer {trimmed}")]);
        }
    }
    cmd.arg(url);

    let out = cmd
        .output()
        .map_err(|e| format!("无法调用 curl 检查更新: {e}"))?;

    if !out.status.success() {
        let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
        return Err(if stderr.is_empty() {
            format!("请求远端版本失败 (HTTP/curl error, status {:?})", out.status.code())
        } else {
            stderr
        });
    }

    String::from_utf8(out.stdout).map_err(|e| format!("解析响应编码失败: {e}"))
}

fn fetch_remote_version(owner: &str, repo: &str, branch: &str) -> Option<String> {
    let url = format!("https://raw.githubusercontent.com/{owner}/{repo}/{branch}/package.json");
    let raw = curl_get_text(&url, 5).ok()?;
    let json: Value = serde_json::from_str(&raw).ok()?;
    json.get("version")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string())
}

fn git_ls_remote_sha(repo_url: &str, branch: &str, path_env: &str) -> Result<String, String> {
    let refs = [
        format!("refs/heads/{branch}"),
        format!("refs/tags/{branch}^{{}}"),
        format!("refs/tags/{branch}"),
    ];
    let mut last_err = String::new();
    for r in &refs {
        let out = Command::new("git")
            .env("PATH", path_env)
            .env("GIT_TERMINAL_PROMPT", "0")
            .args(["ls-remote", repo_url, r])
            .output()
            .map_err(|e| format!("无法调用 git 检查更新: {e}"))?;
        if out.status.success() {
            let stdout = String::from_utf8_lossy(&out.stdout);
            if let Some(sha) = stdout
                .lines()
                .next()
                .and_then(|line| line.split_whitespace().next())
                .filter(|s| is_valid_git_sha(s))
            {
                return Ok(sha.to_string());
            }
        } else {
            let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
            if !stderr.is_empty() {
                last_err = stderr;
            }
        }
    }
    Err(if last_err.is_empty() {
        format!("无法从远端解析分支/标签 {branch}")
    } else {
        last_err
    })
}

fn check_updates_via_git(
    current: AppVersionInfo,
    owner_repo: Option<(String, String)>,
    checked_at: i64,
) -> Result<UpdateCheckResult, String> {
    let path_env = enriched_path_env();
    let latest_sha = git_ls_remote_sha(&current.repo_url, &current.branch, &path_env)?;
    let latest_short = short_sha(&latest_sha);

    let same_commit = is_valid_git_sha(&current.git_sha)
        && (latest_sha.starts_with(&current.git_sha) || current.git_sha.starts_with(&latest_sha));
    let has_update = !same_commit;

    let mut latest_version: Option<String> = None;
    let mut commits: Vec<UpdateCommitItem> = Vec::new();
    let mut ahead_by: usize = if has_update { 1 } else { 0 };

    // When an update exists and local source cache is present, fetch metadata without touching
    // the working tree so we can still display version & real commit changelog even without GitHub API.
    let src_git = Path::new(&current.src_dir).join(".git");
    if has_update && src_git.is_dir() {
        let _ = Command::new("git")
            .env("PATH", &path_env)
            .env("GIT_TERMINAL_PROMPT", "0")
            .args([
                "-C",
                &current.src_dir,
                "fetch",
                "--quiet",
                "--depth",
                "25",
                "origin",
                &current.branch,
            ])
            .status();

        if let Ok(pkg_out) = Command::new("git")
            .env("PATH", &path_env)
            .args(["-C", &current.src_dir, "show", "FETCH_HEAD:package.json"])
            .output()
        {
            if pkg_out.status.success() {
                if let Ok(json) = serde_json::from_slice::<Value>(&pkg_out.stdout) {
                    latest_version = json
                        .get("version")
                        .and_then(|v| v.as_str())
                        .map(|s| s.to_string());
                }
            }
        }

        let range_spec = if is_valid_git_sha(&current.git_sha) {
            format!("{}..FETCH_HEAD", current.git_sha)
        } else {
            "FETCH_HEAD".to_string()
        };

        let log_out = Command::new("git")
            .env("PATH", &path_env)
            .args([
                "-C",
                &current.src_dir,
                "log",
                "--format=%h%x1f%s%x1f%aI%x1f%an",
                "-n",
                "20",
                &range_spec,
            ])
            .output()
            .ok()
            .filter(|o| o.status.success() && !o.stdout.is_empty())
            .or_else(|| {
                Command::new("git")
                    .env("PATH", &path_env)
                    .args([
                        "-C",
                        &current.src_dir,
                        "log",
                        "--format=%h%x1f%s%x1f%aI%x1f%an",
                        "-n",
                        "10",
                        "FETCH_HEAD",
                    ])
                    .output()
                    .ok()
                    .filter(|o| o.status.success())
            });

        if let Some(out) = log_out {
            let text = String::from_utf8_lossy(&out.stdout);
            for line in text.lines() {
                let mut parts = line.split('\x1f');
                let sha = parts.next().unwrap_or("").trim().to_string();
                let message = parts.next().unwrap_or("").trim().to_string();
                let date = parts.next().unwrap_or("").trim().to_string();
                let author = parts.next().unwrap_or("").trim().to_string();
                if !sha.is_empty() {
                    commits.push(UpdateCommitItem {
                        sha,
                        message,
                        date,
                        author,
                    });
                }
            }
            if !commits.is_empty() {
                ahead_by = commits.len();
            }
        }
    }

    let compare_url = owner_repo.map(|(owner, repo)| {
        if is_valid_git_sha(&current.git_sha) && has_update {
            format!(
                "https://github.com/{owner}/{repo}/compare/{}...{}",
                current.git_short_sha, latest_short
            )
        } else {
            format!("https://github.com/{owner}/{repo}/commits/{}", current.branch)
        }
    });

    Ok(UpdateCheckResult {
        current,
        has_update,
        latest_version,
        latest_short_sha: latest_short,
        latest_sha,
        ahead_by,
        commits,
        compare_url,
        checked_at,
    })
}

pub fn get_app_version_info() -> AppVersionInfo {
    let version = env!("CARGO_PKG_VERSION").to_string();
    let compiled_sha = option_env!("CLIORBIT_GIT_SHA")
        .unwrap_or("unknown")
        .to_string();
    let compiled_branch = option_env!("CLIORBIT_GIT_BRANCH")
        .unwrap_or(DEFAULT_BRANCH)
        .to_string();
    let build_ts = option_env!("CLIORBIT_BUILD_TS").unwrap_or("0").to_string();

    let bundle_path = detect_app_bundle_path();
    let meta = load_install_meta(bundle_path.as_deref());

    let git_sha = if is_valid_git_sha(&compiled_sha) {
        compiled_sha
    } else {
        meta.as_ref()
            .and_then(|m| m.commit.clone())
            .filter(|s| is_valid_git_sha(s))
            .unwrap_or_else(|| "unknown".to_string())
    };
    let git_short_sha = if is_valid_git_sha(&git_sha) {
        short_sha(&git_sha)
    } else {
        option_env!("CLIORBIT_GIT_SHORT_SHA")
            .unwrap_or("unknown")
            .to_string()
    };

    let branch = meta
        .as_ref()
        .and_then(|m| m.branch.clone())
        .filter(|s| !s.trim().is_empty())
        .unwrap_or(compiled_branch);

    let repo_url = meta
        .as_ref()
        .and_then(|m| m.repo.clone())
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| DEFAULT_REPO_URL.to_string());

    let src_dir = meta
        .as_ref()
        .and_then(|m| m.src_dir.clone())
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(default_src_dir);

    let (install_mode, can_auto_update, cannot_update_reason) = match bundle_path.as_deref() {
        Some(bundle) => {
            let parent = bundle.parent().unwrap_or_else(|| Path::new("/Applications"));
            let mode = meta
                .as_ref()
                .and_then(|m| m.install_mode.clone())
                .unwrap_or_else(|| "script-source".to_string());
            if cfg!(target_os = "macos") {
                if is_dir_writable(parent) {
                    (mode, true, None)
                } else {
                    (
                        mode,
                        false,
                        Some(format!(
                            "当前应用目录 {} 无写入权限，请在终端运行升级脚本。",
                            parent.display()
                        )),
                    )
                }
            } else {
                (
                    mode,
                    false,
                    Some("当前仅支持 macOS 自动替换升级。".to_string()),
                )
            }
        }
        None => (
            "dev".to_string(),
            false,
            Some("当前处于开发调试模式（非 .app 安装包），请直接 git pull 更新。".to_string()),
        ),
    };

    AppVersionInfo {
        version,
        git_sha,
        git_short_sha,
        branch,
        build_ts,
        repo_url,
        install_mode,
        app_bundle_path: bundle_path.map(|p| p.to_string_lossy().to_string()),
        src_dir,
        can_auto_update,
        cannot_update_reason,
    }
}

pub fn check_for_updates() -> Result<UpdateCheckResult, String> {
    let current = get_app_version_info();
    let owner_repo = extract_github_owner_repo(&current.repo_url);
    let checked_at = chrono::Utc::now().timestamp_millis();

    // 1. Prefer GitHub compare API when available (single lightweight HTTP call with rich commit list)
    if let Some((ref owner, ref repo)) = owner_repo {
        if is_valid_git_sha(&current.git_sha) {
            let compare_api = format!(
                "https://api.github.com/repos/{owner}/{repo}/compare/{}...{}",
                current.git_sha, current.branch
            );
            if let Ok(raw) = curl_get_text(&compare_api, 8) {
                if let Ok(json) = serde_json::from_str::<Value>(&raw) {
                    let status = json
                        .get("status")
                        .and_then(|v| v.as_str())
                        .unwrap_or("identical");
                    let ahead_by = json
                        .get("ahead_by")
                        .and_then(|v| v.as_u64())
                        .unwrap_or(0) as usize;
                    let compare_url = json
                        .get("html_url")
                        .and_then(|v| v.as_str())
                        .map(|s| s.to_string());

                    let mut commits: Vec<UpdateCommitItem> = Vec::new();
                    let mut latest_sha = current.git_sha.clone();

                    if let Some(arr) = json.get("commits").and_then(|v| v.as_array()) {
                        if let Some(last_sha) = arr
                            .last()
                            .and_then(|c| c.get("sha"))
                            .and_then(|s| s.as_str())
                        {
                            latest_sha = last_sha.to_string();
                        }

                        for item in arr.iter().rev().take(20) {
                            let sha = item
                                .get("sha")
                                .and_then(|s| s.as_str())
                                .map(short_sha)
                                .unwrap_or_default();
                            let full_msg = item
                                .pointer("/commit/message")
                                .and_then(|s| s.as_str())
                                .unwrap_or("");
                            let message = full_msg.lines().next().unwrap_or("").trim().to_string();
                            let date = item
                                .pointer("/commit/committer/date")
                                .or_else(|| item.pointer("/commit/author/date"))
                                .and_then(|s| s.as_str())
                                .unwrap_or("")
                                .to_string();
                            let author = item
                                .pointer("/commit/author/name")
                                .and_then(|s| s.as_str())
                                .unwrap_or("")
                                .to_string();
                            if !sha.is_empty() {
                                commits.push(UpdateCommitItem {
                                    sha,
                                    message,
                                    date,
                                    author,
                                });
                            }
                        }
                    }

                    let has_update =
                        ahead_by > 0 || (status == "diverged" && latest_sha != current.git_sha);
                    let latest_version = if has_update {
                        fetch_remote_version(owner, repo, &current.branch)
                    } else {
                        Some(current.version.clone())
                    };

                    return Ok(UpdateCheckResult {
                        current,
                        has_update,
                        latest_version,
                        latest_short_sha: short_sha(&latest_sha),
                        latest_sha,
                        ahead_by,
                        commits,
                        compare_url,
                        checked_at,
                    });
                }
            }
        }
    }

    // 2. Resilient fallback via `git ls-remote` (+ local git cache changelog if available):
    // immune to GitHub REST API 403 rate limits and api.github.com proxy blocks.
    if let Ok(git_res) = check_updates_via_git(current.clone(), owner_repo.clone(), checked_at) {
        return Ok(git_res);
    }

    // 3. Final fallback: query branch tip commit via GitHub API
    let (owner, repo) = owner_repo
        .ok_or_else(|| format!("无法从仓库地址解析 GitHub 仓库: {}", current.repo_url))?;
    let tip_url = format!(
        "https://api.github.com/repos/{owner}/{repo}/commits/{}",
        current.branch
    );
    let raw = curl_get_text(&tip_url, 10)?;
    let json: Value =
        serde_json::from_str(&raw).map_err(|e| format!("解析 GitHub 提交信息失败: {e}"))?;

    let latest_sha = json
        .get("sha")
        .and_then(|s| s.as_str())
        .ok_or_else(|| "远端提交响应缺少 sha 字段".to_string())?
        .to_string();
    let latest_short = short_sha(&latest_sha);
    let has_update = !is_valid_git_sha(&current.git_sha)
        || !latest_sha.starts_with(&current.git_sha) && !current.git_sha.starts_with(&latest_sha);
    let latest_version = if has_update {
        fetch_remote_version(&owner, &repo, &current.branch)
    } else {
        Some(current.version.clone())
    };

    let mut commits = Vec::new();
    if has_update {
        let message = json
            .pointer("/commit/message")
            .and_then(|s| s.as_str())
            .unwrap_or("")
            .lines()
            .next()
            .unwrap_or("")
            .trim()
            .to_string();
        let date = json
            .pointer("/commit/committer/date")
            .or_else(|| json.pointer("/commit/author/date"))
            .and_then(|s| s.as_str())
            .unwrap_or("")
            .to_string();
        let author = json
            .pointer("/commit/author/name")
            .and_then(|s| s.as_str())
            .unwrap_or("")
            .to_string();
        commits.push(UpdateCommitItem {
            sha: latest_short.clone(),
            message,
            date,
            author,
        });
    }

    let compare_url = json
        .get("html_url")
        .and_then(|s| s.as_str())
        .map(|s| s.to_string());

    Ok(UpdateCheckResult {
        current,
        has_update,
        latest_version,
        latest_short_sha: latest_short,
        latest_sha,
        ahead_by: if has_update { 1 } else { 0 },
        commits,
        compare_url,
        checked_at,
    })
}

fn emit_progress(app: &AppHandle, ev: UpdateProgressEvent) {
    let _ = app.emit("app-update-progress", &ev);
}

fn shell_quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', "'\\''"))
}

fn sync_source_repo_for_script(
    repo_url: &str,
    branch: &str,
    src_dir: &str,
    path_env: &str,
) -> Result<(), String> {
    let src_path = Path::new(src_dir);
    if src_path.join(".git").is_dir() {
        let _ = Command::new("git")
            .env("PATH", path_env)
            .args(["-C", src_dir, "remote", "set-url", "origin", repo_url])
            .output();
        let fetch = Command::new("git")
            .env("PATH", path_env)
            .args(["-C", src_dir, "fetch", "--depth", "1", "origin", branch])
            .output()
            .map_err(|e| format!("拉取源码失败: {e}"))?;
        if !fetch.status.success() {
            return Err(format!(
                "git fetch 失败: {}",
                String::from_utf8_lossy(&fetch.stderr).trim()
            ));
        }
        let checkout = Command::new("git")
            .env("PATH", path_env)
            .args(["-C", src_dir, "checkout", "-q", "-B", branch, "FETCH_HEAD"])
            .output()
            .map_err(|e| format!("切换分支失败: {e}"))?;
        if !checkout.status.success() {
            return Err(format!(
                "git checkout 失败: {}",
                String::from_utf8_lossy(&checkout.stderr).trim()
            ));
        }
        let reset = Command::new("git")
            .env("PATH", path_env)
            .args(["-C", src_dir, "reset", "--hard", "-q", "FETCH_HEAD"])
            .output()
            .map_err(|e| format!("同步工作树失败: {e}"))?;
        if !reset.status.success() {
            return Err(format!(
                "git reset 失败: {}",
                String::from_utf8_lossy(&reset.stderr).trim()
            ));
        }
    } else {
        if let Some(parent) = src_path.parent() {
            std::fs::create_dir_all(parent).map_err(|e| format!("创建源码缓存目录失败: {e}"))?;
        }
        if src_path.exists() {
            let _ = std::fs::remove_dir_all(src_path);
        }
        let clone = Command::new("git")
            .env("PATH", path_env)
            .args([
                "clone", "--depth", "1", "--branch", branch, repo_url, src_dir,
            ])
            .output()
            .map_err(|e| format!("克隆仓库失败: {e}"))?;
        if !clone.status.success() {
            return Err(format!(
                "git clone 失败: {}",
                String::from_utf8_lossy(&clone.stderr).trim()
            ));
        }
    }
    Ok(())
}

impl UpdaterManager {
    pub fn start_background_update(
        self: &Arc<Self>,
        app: AppHandle,
    ) -> Result<(), String> {
        let info = get_app_version_info();
        if !info.can_auto_update {
            return Err(info
                .cannot_update_reason
                .unwrap_or_else(|| "当前安装环境不支持应用内自动升级".to_string()));
        }

        {
            let mut guard = self.inner.lock().expect("updater mutex poisoned");
            if guard.running_pid.is_some() {
                return Err("后台更新构建正在进行中，请稍候…".to_string());
            }
            guard.cancelled = false;
            guard.ready = None;
        }

        let manager = Arc::clone(self);
        std::thread::spawn(move || {
            manager.run_build_worker(app, info);
        });

        Ok(())
    }

    fn run_build_worker(self: Arc<Self>, app: AppHandle, info: AppVersionInfo) {
        let path_env = enriched_path_env();

        emit_progress(
            &app,
            UpdateProgressEvent {
                stage: "syncing".to_string(),
                message: format!("正在同步最新源码 ({})…", info.branch),
                log_line: Some(format!("==> Syncing {} ({}) into {}", info.repo_url, info.branch, info.src_dir)),
                built_app_path: None,
                built_commit: None,
                built_short_commit: None,
                built_version: None,
                error: None,
            },
        );

        if let Err(err) =
            sync_source_repo_for_script(&info.repo_url, &info.branch, &info.src_dir, &path_env)
        {
            emit_progress(
                &app,
                UpdateProgressEvent {
                    stage: "error".to_string(),
                    message: "同步源码失败".to_string(),
                    log_line: Some(err.clone()),
                    built_app_path: None,
                    built_commit: None,
                    built_short_commit: None,
                    built_version: None,
                    error: Some(err),
                },
            );
            return;
        }

        if self.inner.lock().expect("updater mutex poisoned").cancelled {
            emit_progress(
                &app,
                UpdateProgressEvent {
                    stage: "cancelled".to_string(),
                    message: "已取消更新".to_string(),
                    log_line: None,
                    built_app_path: None,
                    built_commit: None,
                    built_short_commit: None,
                    built_version: None,
                    error: None,
                },
            );
            return;
        }

        let script_path = Path::new(&info.src_dir).join("scripts/install.sh");
        if !script_path.is_file() {
            let err = format!("未找到构建脚本: {}", script_path.display());
            emit_progress(
                &app,
                UpdateProgressEvent {
                    stage: "error".to_string(),
                    message: "构建脚本缺失".to_string(),
                    log_line: Some(err.clone()),
                    built_app_path: None,
                    built_commit: None,
                    built_short_commit: None,
                    built_version: None,
                    error: Some(err),
                },
            );
            return;
        }

        // Run install.sh --build-only with stderr merged into stdout so we get chronological logs
        let cmd_str = format!(
            "exec /bin/sh {} --build-only --branch {} --dir {} 2>&1",
            shell_quote(&script_path.to_string_lossy()),
            shell_quote(&info.branch),
            shell_quote(&info.src_dir),
        );

        let mut cmd = Command::new("/bin/sh");
        cmd.args(["-c", &cmd_str])
            .env("PATH", &path_env)
            .env("CLIORBIT_REPO", &info.repo_url)
            .env("CI", "true")
            .stdout(Stdio::piped())
            .stderr(Stdio::null());

        #[cfg(unix)]
        {
            use std::os::unix::process::CommandExt;
            cmd.process_group(0);
        }

        let mut child = match cmd.spawn() {
            Ok(c) => c,
            Err(e) => {
                let err = format!("启动更新构建进程失败: {e}");
                emit_progress(
                    &app,
                    UpdateProgressEvent {
                        stage: "error".to_string(),
                        message: "启动构建失败".to_string(),
                        log_line: Some(err.clone()),
                        built_app_path: None,
                        built_commit: None,
                        built_short_commit: None,
                        built_version: None,
                        error: Some(err),
                    },
                );
                return;
            }
        };

        let child_pid = child.id();
        {
            let mut guard = self.inner.lock().expect("updater mutex poisoned");
            guard.running_pid = Some(child_pid);
        }

        let mut current_stage = "syncing".to_string();
        let mut built_app_path: Option<String> = None;
        let mut built_commit: Option<String> = None;
        let mut built_short_commit: Option<String> = None;
        let mut built_version: Option<String> = None;
        let mut last_error_lines: Vec<String> = Vec::new();

        if let Some(stdout) = child.stdout.take() {
            let reader = BufReader::new(stdout);
            for line in reader.lines().map_while(Result::ok) {
                let trimmed = line.trim();
                if let Some(st) = trimmed.strip_prefix("CLIORBIT_STAGE:") {
                    current_stage = st.trim().to_string();
                    let msg = match current_stage.as_str() {
                        "syncing" => "正在同步最新源码…",
                        "deps" => "正在同步前端依赖…",
                        "building" => "正在后台增量编译 CliOrbit.app…",
                        "ready" => "新版 CliOrbit.app 已构建就绪",
                        _ => "正在准备更新…",
                    };
                    if current_stage != "ready" {
                        emit_progress(
                            &app,
                            UpdateProgressEvent {
                                stage: current_stage.clone(),
                                message: msg.to_string(),
                                log_line: None,
                                built_app_path: None,
                                built_commit: None,
                                built_short_commit: None,
                                built_version: None,
                                error: None,
                            },
                        );
                    }
                    continue;
                }
                if let Some(v) = trimmed.strip_prefix("CLIORBIT_BUILT_APP:") {
                    built_app_path = Some(v.trim().to_string());
                    continue;
                }
                if let Some(v) = trimmed.strip_prefix("CLIORBIT_BUILT_COMMIT:") {
                    built_commit = Some(v.trim().to_string());
                    continue;
                }
                if let Some(v) = trimmed.strip_prefix("CLIORBIT_BUILT_SHORT_COMMIT:") {
                    built_short_commit = Some(v.trim().to_string());
                    continue;
                }
                if let Some(v) = trimmed.strip_prefix("CLIORBIT_BUILT_VERSION:") {
                    built_version = Some(v.trim().to_string());
                    continue;
                }

                if !trimmed.is_empty() {
                    if last_error_lines.len() >= 8 {
                        last_error_lines.remove(0);
                    }
                    last_error_lines.push(line.clone());
                }

                emit_progress(
                    &app,
                    UpdateProgressEvent {
                        stage: current_stage.clone(),
                        message: match current_stage.as_str() {
                            "deps" => "正在同步前端依赖…",
                            "building" => "正在后台增量编译 CliOrbit.app…",
                            _ => "正在同步最新源码…",
                        }
                        .to_string(),
                        log_line: Some(line),
                        built_app_path: None,
                        built_commit: None,
                        built_short_commit: None,
                        built_version: None,
                        error: None,
                    },
                );
            }
        }

        let status = child.wait();
        let was_cancelled = {
            let mut guard = self.inner.lock().expect("updater mutex poisoned");
            guard.running_pid = None;
            guard.cancelled
        };

        if was_cancelled {
            emit_progress(
                &app,
                UpdateProgressEvent {
                    stage: "cancelled".to_string(),
                    message: "已取消后台更新".to_string(),
                    log_line: None,
                    built_app_path: None,
                    built_commit: None,
                    built_short_commit: None,
                    built_version: None,
                    error: None,
                },
            );
            return;
        }

        let exit_ok = status.map(|s| s.success()).unwrap_or(false);
        if exit_ok {
            if let Some(app_path) = built_app_path.filter(|p| Path::new(p).is_dir()) {
                let commit = built_commit.unwrap_or_else(|| "unknown".to_string());
                let short = built_short_commit.unwrap_or_else(|| short_sha(&commit));
                let version = built_version.unwrap_or_else(|| info.version.clone());

                {
                    let mut guard = self.inner.lock().expect("updater mutex poisoned");
                    guard.ready = Some(ReadyUpdate {
                        built_app_path: app_path.clone(),
                        built_commit: commit.clone(),
                        built_short_commit: short.clone(),
                        built_version: version.clone(),
                        repo_url: info.repo_url.clone(),
                        branch: info.branch.clone(),
                        src_dir: info.src_dir.clone(),
                    });
                }

                emit_progress(
                    &app,
                    UpdateProgressEvent {
                        stage: "ready".to_string(),
                        message: format!("新版本 v{version} ({short}) 已构建完成，点击重启即可生效"),
                        log_line: None,
                        built_app_path: Some(app_path),
                        built_commit: Some(commit),
                        built_short_commit: Some(short),
                        built_version: Some(version),
                        error: None,
                    },
                );
                return;
            }
        }

        let err_tail = if last_error_lines.is_empty() {
            "后台编译失败，请查看构建日志".to_string()
        } else {
            last_error_lines.join("\n")
        };

        emit_progress(
            &app,
            UpdateProgressEvent {
                stage: "error".to_string(),
                message: "后台构建更新失败（当前版本未受影响）".to_string(),
                log_line: None,
                built_app_path: None,
                built_commit: None,
                built_short_commit: None,
                built_version: None,
                error: Some(err_tail),
            },
        );
    }

    pub fn cancel_background_update(&self) -> bool {
        let pid_opt = {
            let mut guard = self.inner.lock().expect("updater mutex poisoned");
            guard.cancelled = true;
            guard.running_pid
        };
        if let Some(pid) = pid_opt {
            #[cfg(unix)]
            {
                let _ = Command::new("kill")
                    .args(["-TERM", "--", &format!("-{pid}")])
                    .status();
            }
            return true;
        }
        false
    }

    pub fn apply_update_and_restart(
        &self,
        app: AppHandle,
        close_to_tray: Arc<AtomicBool>,
        chat_manager: Arc<ChatManager>,
        terminal_manager: Arc<TerminalManager>,
    ) -> Result<(), String> {
        let ready = {
            let guard = self.inner.lock().expect("updater mutex poisoned");
            guard.ready.clone()
        }
        .ok_or_else(|| "尚未构建就绪的新版本，请先执行后台更新构建。".to_string())?;

        if !Path::new(&ready.built_app_path).is_dir() {
            return Err(format!(
                "已构建的新版安装包不存在: {}",
                ready.built_app_path
            ));
        }

        let dest_app = detect_app_bundle_path()
            .ok_or_else(|| "未检测到当前运行中的 CliOrbit.app 路径（开发模式不支持原地替换）。".to_string())?;
        let dest_dir = dest_app
            .parent()
            .ok_or_else(|| "无法解析应用安装目录".to_string())?;
        if !is_dir_writable(dest_dir) {
            return Err(format!(
                "安装目录 {} 无写入权限，请在终端使用 install.sh 升级。",
                dest_dir.display()
            ));
        }

        let current_pid = std::process::id();
        let dest_app_str = dest_app.to_string_lossy().to_string();
        let dest_dir_str = dest_dir.to_string_lossy().to_string();
        let stage_app_str = dest_dir
            .join(".CliOrbit.app.installing")
            .to_string_lossy()
            .to_string();
        let backup_app_str = dest_dir
            .join(".CliOrbit.app.bak")
            .to_string_lossy()
            .to_string();

        let installed_at = chrono::Utc::now().to_rfc3339();
        let meta_json = serde_json::json!({
            "installMode": "script-source",
            "repo": ready.repo_url,
            "branch": ready.branch,
            "version": ready.built_version,
            "commit": ready.built_commit,
            "shortCommit": ready.built_short_commit,
            "srcDir": ready.src_dir,
            "installDir": dest_dir_str,
            "installedAt": installed_at,
        });
        let meta_pretty =
            serde_json::to_string_pretty(&meta_json).map_err(|e| e.to_string())?;

        let helper_path = std::env::temp_dir().join(format!("cliorbit-apply-{current_pid}.sh"));
        let helper_script = format!(
            r#"#!/bin/sh
set -eu
OLD_PID={old_pid}
BUILT_APP={built_app}
DEST_APP={dest_app}
STAGE_APP={stage_app}
BACKUP_APP={backup_app}
SRC_DIR={src_dir}
DEST_DIR={dest_dir}
BRANCH={branch}

# Wait for the running CliOrbit process to exit cleanly (up to 12 seconds)
waited=0
while kill -0 "$OLD_PID" 2>/dev/null && [ "$waited" -lt 24 ]; do
  sleep 0.5
  waited=$((waited + 1))
done
if kill -0 "$OLD_PID" 2>/dev/null; then
  kill -TERM "$OLD_PID" 2>/dev/null || true
  sleep 1
fi

rm -rf "$STAGE_APP"
cp -R "$BUILT_APP" "$STAGE_APP"

mkdir -p "$STAGE_APP/Contents/Resources"
cat >"$STAGE_APP/Contents/Resources/install-meta.json" <<'CLIORBIT_META_EOF'
{meta_pretty}
CLIORBIT_META_EOF

if [ -d "$SRC_DIR" ]; then
  cp "$STAGE_APP/Contents/Resources/install-meta.json" "$SRC_DIR/.install-meta.json" 2>/dev/null || true
fi

# Atomic swap with automatic rollback if launch fails
rm -rf "$BACKUP_APP"
if [ -d "$DEST_APP" ]; then
  mv "$DEST_APP" "$BACKUP_APP"
fi

if mv "$STAGE_APP" "$DEST_APP"; then
  xattr -cr "$DEST_APP" 2>/dev/null || true
  if open -n "$DEST_APP" 2>/dev/null; then
    rm -rf "$BACKUP_APP"
    if mkdir -p "$HOME/.local/bin" 2>/dev/null && [ -f "$SRC_DIR/scripts/install.sh" ]; then
      cat >"$HOME/.local/bin/cliorbit-update" <<CLIORBIT_HELPER_EOF
#!/bin/sh
exec sh "$SRC_DIR/scripts/install.sh" --dir "$SRC_DIR" --branch "$BRANCH" --install-dir "$DEST_DIR" "\$@"
CLIORBIT_HELPER_EOF
      chmod +x "$HOME/.local/bin/cliorbit-update" 2>/dev/null || true
    fi
  else
    rm -rf "$DEST_APP"
    if [ -d "$BACKUP_APP" ]; then
      mv "$BACKUP_APP" "$DEST_APP" || true
      open -n "$DEST_APP" 2>/dev/null || true
    fi
  fi
else
  if [ -d "$BACKUP_APP" ]; then
    mv "$BACKUP_APP" "$DEST_APP" || true
    open -n "$DEST_APP" 2>/dev/null || true
  fi
  rm -rf "$STAGE_APP"
fi

rm -f "$0"
"#,
            old_pid = current_pid,
            built_app = shell_quote(&ready.built_app_path),
            dest_app = shell_quote(&dest_app_str),
            stage_app = shell_quote(&stage_app_str),
            backup_app = shell_quote(&backup_app_str),
            src_dir = shell_quote(&ready.src_dir),
            dest_dir = shell_quote(&dest_dir_str),
            branch = shell_quote(&ready.branch),
            meta_pretty = meta_pretty,
        );

        std::fs::write(&helper_path, helper_script)
            .map_err(|e| format!("写入更新替换脚本失败: {e}"))?;

        let mut helper_cmd = Command::new("/bin/sh");
        helper_cmd
            .arg(&helper_path)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());

        #[cfg(unix)]
        {
            use std::os::unix::process::CommandExt;
            helper_cmd.process_group(0);
        }

        helper_cmd
            .spawn()
            .map_err(|e| format!("启动脱离式更新脚本失败: {e}"))?;

        emit_progress(
            &app,
            UpdateProgressEvent {
                stage: "applying".to_string(),
                message: "正在重启并应用新版本…".to_string(),
                log_line: None,
                built_app_path: Some(ready.built_app_path),
                built_commit: Some(ready.built_commit),
                built_short_commit: Some(ready.built_short_commit),
                built_version: Some(ready.built_version),
                error: None,
            },
        );

        // Bypass close-to-tray interception and cleanly stop active subprocesses before exiting
        close_to_tray.store(false, Ordering::Relaxed);
        chat_manager.cancel_all();
        terminal_manager.close_all();

        let app_exit = app.clone();
        std::thread::spawn(move || {
            std::thread::sleep(std::time::Duration::from_millis(160));
            app_exit.exit(0);
        });

        Ok(())
    }
}
