use serde::{Deserialize, Serialize};
use serde_json::Value;
use session_hub_runner::ChatManager;
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::ffi::OsString;
use std::io::{BufRead, BufReader, Read};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Emitter};

use crate::terminal::TerminalManager;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;
#[cfg(windows)]
const CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;

const DEFAULT_REPO_URL: &str = "https://github.com/Sy724/CliOrbit.git";
const DEFAULT_BRANCH: &str = "main";
const DEFAULT_RELEASE_TAG: &str = "latest";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct InstallMetaFile {
    install_mode: Option<String>,
    repo: Option<String>,
    branch: Option<String>,
    release_tag: Option<String>,
    version: Option<String>,
    commit: Option<String>,
    short_commit: Option<String>,
    src_dir: Option<String>,
    install_dir: Option<String>,
    installed_at: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ReleaseAsset {
    name: String,
    url: String,
    sha256: String,
    #[serde(default)]
    size: u64,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ReleaseManifest {
    version: String,
    commit: String,
    short_commit: Option<String>,
    #[serde(default)]
    commits: Vec<UpdateCommitItem>,
    #[serde(default)]
    assets: HashMap<String, ReleaseAsset>,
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

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateCommitItem {
    pub sha: String,
    pub message: String,
    #[serde(default)]
    pub date: String,
    #[serde(default)]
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
    install_mode: String,
    repo_url: String,
    branch: String,
    src_dir: String,
    temp_dir: Option<String>,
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

fn host_asset_key(install_mode: &str) -> &'static str {
    #[cfg(target_os = "windows")]
    {
        if install_mode == "portable" {
            "windows-x64-portable"
        } else {
            "windows-x64"
        }
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = install_mode;
        if cfg!(target_arch = "aarch64") {
            "arm64"
        } else {
            "x64"
        }
    }
}

fn default_src_dir() -> String {
    dirs::home_dir()
        .map(|h| h.join(".local/share/cliorbit-src").to_string_lossy().to_string())
        .unwrap_or_else(|| std::env::temp_dir().join("cliorbit-src").to_string_lossy().to_string())
}

fn detect_app_bundle_path() -> Option<PathBuf> {
    #[cfg(target_os = "macos")]
    {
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
    #[cfg(target_os = "windows")]
    {
        detect_windows_install_dir()
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        None
    }
}

#[cfg(target_os = "windows")]
fn detect_windows_install_dir() -> Option<PathBuf> {
    let exe = std::env::current_exe().ok()?;
    let lower = exe.to_string_lossy().replace('/', "\\").to_ascii_lowercase();
    // Skip dev builds running directly out of cargo target directories
    if lower.contains("\\target\\debug\\") || lower.contains("\\target\\release\\") {
        return None;
    }
    exe.parent().map(|p| p.to_path_buf())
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
        let candidates = [
            bundle.join("Contents/Resources/install-meta.json"),
            bundle.join("install-meta.json"),
        ];
        for p in candidates {
            if let Ok(raw) = std::fs::read_to_string(&p) {
                if let Ok(meta) = serde_json::from_str::<InstallMetaFile>(&raw) {
                    return Some(meta);
                }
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

fn enriched_path_env() -> OsString {
    let mut paths: Vec<PathBuf> = Vec::new();
    let mut push_if_exists = |p: PathBuf| {
        if p.is_dir() && !paths.contains(&p) {
            paths.push(p);
        }
    };

    #[cfg(not(windows))]
    {
        push_if_exists(PathBuf::from("/opt/homebrew/bin"));
        push_if_exists(PathBuf::from("/usr/local/bin"));
        if let Some(home) = dirs::home_dir() {
            for rel in [
                ".cargo/bin",
                ".local/bin",
                ".local/share/pnpm",
                "Library/pnpm",
                ".volta/bin",
                ".asdf/shims",
            ] {
                push_if_exists(home.join(rel));
            }
        }
    }

    #[cfg(windows)]
    {
        if let Some(pf) = std::env::var_os("ProgramFiles") {
            push_if_exists(PathBuf::from(pf).join(r"Git\cmd"));
        }
        if let Some(lad) = std::env::var_os("LOCALAPPDATA") {
            push_if_exists(PathBuf::from(lad).join(r"Programs\Git\cmd"));
        }
        if let Some(home) = dirs::home_dir() {
            push_if_exists(home.join(r"scoop\shims"));
        }
    }

    if let Some(existing) = std::env::var_os("PATH") {
        for seg in std::env::split_paths(&existing) {
            if !seg.as_os_str().is_empty() && !paths.contains(&seg) {
                paths.push(seg);
            }
        }
    }

    #[cfg(not(windows))]
    for sys in ["/usr/bin", "/bin", "/usr/sbin", "/sbin"] {
        let p = PathBuf::from(sys);
        if !paths.contains(&p) {
            paths.push(p);
        }
    }

    std::env::join_paths(paths).unwrap_or_else(|_| std::env::var_os("PATH").unwrap_or_default())
}

fn curl_binary() -> &'static str {
    if cfg!(windows) { "curl.exe" } else { "curl" }
}

fn curl_get_text(url: &str, timeout_secs: u32, github_api: bool) -> Result<String, String> {
    let ua = format!("CliOrbit/{}", env!("CARGO_PKG_VERSION"));
    let mut cmd = Command::new(curl_binary());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    cmd.args([
        "-fsSL",
        "--max-time",
        &timeout_secs.to_string(),
        "-H",
        &format!("User-Agent: {ua}"),
    ]);
    if github_api {
        cmd.args([
            "-H",
            "Accept: application/vnd.github+json",
            "-H",
            "X-GitHub-Api-Version: 2022-11-28",
        ]);
        if let Ok(token) = std::env::var("GITHUB_TOKEN").or_else(|_| std::env::var("GH_TOKEN")) {
            let trimmed = token.trim();
            if !trimmed.is_empty() {
                cmd.args(["-H", &format!("Authorization: Bearer {trimmed}")]);
            }
        }
    }
    cmd.arg(url);

    let out = cmd
        .output()
        .map_err(|e| format!("无法调用 curl 检查更新: {e}"))?;

    if !out.status.success() {
        let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
        return Err(if stderr.is_empty() {
            format!("请求远端版本失败 (status {:?})", out.status.code())
        } else {
            stderr
        });
    }

    String::from_utf8(out.stdout).map_err(|e| format!("解析响应编码失败: {e}"))
}

fn fetch_release_manifest(owner: &str, repo: &str, tag: &str) -> Result<ReleaseManifest, String> {
    let url = format!("https://github.com/{owner}/{repo}/releases/download/{tag}/latest.json");
    let raw = curl_get_text(&url, 12, false)?;
    serde_json::from_str::<ReleaseManifest>(&raw)
        .map_err(|e| format!("解析更新清单 latest.json 失败: {e}"))
}

fn git_ls_remote_sha(repo_url: &str, branch: &str, path_env: &OsString) -> Result<String, String> {
    let refs = [
        format!("refs/heads/{branch}"),
        format!("refs/tags/{branch}^{{}}"),
        format!("refs/tags/{branch}"),
    ];
    let mut last_err = String::new();
    for r in &refs {
        let mut cmd = Command::new("git");
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(CREATE_NO_WINDOW);
        }
        let out = cmd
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
        latest_version: None,
        latest_short_sha: latest_short,
        latest_sha,
        ahead_by: if has_update { 1 } else { 0 },
        commits: Vec::new(),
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
            #[cfg(target_os = "macos")]
            {
                let parent = bundle.parent().unwrap_or_else(|| Path::new("/Applications"));
                let mode = meta
                    .as_ref()
                    .and_then(|m| m.install_mode.clone())
                    .unwrap_or_else(|| "prebuilt-release".to_string());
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
            }
            #[cfg(target_os = "windows")]
            {
                let mode = meta
                    .as_ref()
                    .and_then(|m| m.install_mode.clone())
                    .unwrap_or_else(|| "nsis".to_string());
                if mode == "portable" && !is_dir_writable(bundle) {
                    (
                        mode,
                        false,
                        Some(format!(
                            "当前便携版目录 {} 无写入权限，请使用升级脚本更新。",
                            bundle.display()
                        )),
                    )
                } else {
                    (mode, true, None)
                }
            }
            #[cfg(not(any(target_os = "macos", target_os = "windows")))]
            {
                let _ = bundle;
                let mode = meta
                    .as_ref()
                    .and_then(|m| m.install_mode.clone())
                    .unwrap_or_else(|| "prebuilt-release".to_string());
                (
                    mode,
                    false,
                    Some("当前平台暂不支持应用内自动替换升级。".to_string()),
                )
            }
        }
        None => (
            "dev".to_string(),
            false,
            Some("当前处于开发调试模式（非正式安装包），请直接 git pull 更新。".to_string()),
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

    // 1. Primary: GitHub Releases static `latest.json` (served via CDN — zero api.github.com 403 rate limit!)
    if let Some((ref owner, ref repo)) = owner_repo {
        if let Ok(manifest) = fetch_release_manifest(owner, repo, DEFAULT_RELEASE_TAG) {
            let latest_sha = manifest.commit.clone();
            let latest_short = manifest
                .short_commit
                .clone()
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| short_sha(&latest_sha));

            let same_commit = is_valid_git_sha(&current.git_sha)
                && (latest_sha.starts_with(&current.git_sha)
                    || current.git_sha.starts_with(&latest_sha));
            let has_update = !same_commit;

            // Slice commits up to the currently installed commit so only new changes are shown
            let mut new_commits: Vec<UpdateCommitItem> = Vec::new();
            if has_update {
                for c in manifest.commits {
                    if is_valid_git_sha(&current.git_short_sha)
                        && (c.sha.starts_with(&current.git_short_sha)
                            || current.git_short_sha.starts_with(&c.sha))
                    {
                        break;
                    }
                    new_commits.push(c);
                }
            }

            let ahead_by = if !has_update {
                0
            } else if !new_commits.is_empty() {
                new_commits.len()
            } else {
                1
            };

            let compare_url = if is_valid_git_sha(&current.git_short_sha) && has_update {
                Some(format!(
                    "https://github.com/{owner}/{repo}/compare/{}...{}",
                    current.git_short_sha, latest_short
                ))
            } else {
                Some(format!("https://github.com/{owner}/{repo}/releases/tag/{DEFAULT_RELEASE_TAG}"))
            };

            return Ok(UpdateCheckResult {
                current,
                has_update,
                latest_version: Some(manifest.version),
                latest_short_sha: latest_short,
                latest_sha,
                ahead_by,
                commits: new_commits,
                compare_url,
                checked_at,
            });
        }
    }

    // 2. Fallback: `git ls-remote` (also immune to api.github.com 403 rate limits)
    if let Ok(git_res) = check_updates_via_git(current.clone(), owner_repo.clone(), checked_at) {
        return Ok(git_res);
    }

    // 3. Final fallback: GitHub compare / commits API
    let (owner, repo) = owner_repo
        .ok_or_else(|| format!("无法从仓库地址解析 GitHub 仓库: {}", current.repo_url))?;
    let tip_url = format!(
        "https://api.github.com/repos/{owner}/{repo}/commits/{}",
        current.branch
    );
    let raw = curl_get_text(&tip_url, 10, true)?;
    let json: Value =
        serde_json::from_str(&raw).map_err(|e| format!("解析 GitHub 提交信息失败: {e}"))?;

    let latest_sha = json
        .get("sha")
        .and_then(|s| s.as_str())
        .ok_or_else(|| "远端提交响应缺少 sha 字段".to_string())?
        .to_string();
    let latest_short = short_sha(&latest_sha);
    let has_update = !is_valid_git_sha(&current.git_sha)
        || (!latest_sha.starts_with(&current.git_sha) && !current.git_sha.starts_with(&latest_sha));

    Ok(UpdateCheckResult {
        current,
        has_update,
        latest_version: None,
        latest_short_sha: latest_short,
        latest_sha,
        ahead_by: if has_update { 1 } else { 0 },
        commits: Vec::new(),
        compare_url: json
            .get("html_url")
            .and_then(|s| s.as_str())
            .map(|s| s.to_string()),
        checked_at,
    })
}

fn emit_progress(app: &AppHandle, ev: UpdateProgressEvent) {
    let _ = app.emit("app-update-progress", &ev);
}

#[cfg(target_os = "macos")]
fn shell_quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', "'\\''"))
}

#[cfg(target_os = "windows")]
fn ps_quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', "''"))
}

fn compute_file_sha256(path: &Path) -> Result<String, String> {
    let mut file =
        std::fs::File::open(path).map_err(|e| format!("无法打开安装包进行 SHA-256 校验: {e}"))?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 64 * 1024];
    loop {
        let n = file
            .read(&mut buf)
            .map_err(|e| format!("读取安装包校验失败: {e}"))?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    let digest = hasher.finalize();
    let mut hex = String::with_capacity(digest.len() * 2);
    for b in digest {
        use std::fmt::Write;
        let _ = write!(&mut hex, "{b:02x}");
    }
    Ok(hex)
}

impl UpdaterManager {
    pub fn start_background_update(self: &Arc<Self>, app: AppHandle) -> Result<(), String> {
        let info = get_app_version_info();
        if !info.can_auto_update {
            return Err(info
                .cannot_update_reason
                .unwrap_or_else(|| "当前安装环境不支持应用内自动升级".to_string()));
        }

        {
            let mut guard = self.inner.lock().expect("updater mutex poisoned");
            if guard.running_pid.is_some() {
                return Err("后台更新正在进行中，请稍候…".to_string());
            }
            guard.cancelled = false;
            guard.ready = None;
        }

        let manager = Arc::clone(self);
        std::thread::spawn(move || {
            manager.run_prebuilt_update_worker(app, info);
        });

        Ok(())
    }

    fn is_cancelled(&self) -> bool {
        self.inner.lock().expect("updater mutex poisoned").cancelled
    }

    fn run_prebuilt_update_worker(self: Arc<Self>, app: AppHandle, info: AppVersionInfo) {
        let asset_key = host_asset_key(&info.install_mode);
        let Some((owner, repo)) = extract_github_owner_repo(&info.repo_url) else {
            let err = format!("无法从仓库地址解析 GitHub 仓库: {}", info.repo_url);
            emit_progress(
                &app,
                UpdateProgressEvent {
                    stage: "error".to_string(),
                    message: "更新配置无效".to_string(),
                    log_line: Some(err.clone()),
                    built_app_path: None,
                    built_commit: None,
                    built_short_commit: None,
                    built_version: None,
                    error: Some(err),
                },
            );
            return;
        };

        // Stage 1: Fetch latest.json release manifest
        emit_progress(
            &app,
            UpdateProgressEvent {
                stage: "syncing".to_string(),
                message: format!("正在获取预编译更新清单 ({asset_key})…"),
                log_line: Some(format!(
                    "==> Fetching https://github.com/{owner}/{repo}/releases/download/{DEFAULT_RELEASE_TAG}/latest.json"
                )),
                built_app_path: None,
                built_commit: None,
                built_short_commit: None,
                built_version: None,
                error: None,
            },
        );

        let manifest = match fetch_release_manifest(&owner, &repo, DEFAULT_RELEASE_TAG) {
            Ok(m) => m,
            Err(err) => {
                let full_err = format!(
                    "获取预编译更新清单失败: {err}\n（若刚刚推送了新代码，请等待 GitHub Actions 构建完成后重试）"
                );
                emit_progress(
                    &app,
                    UpdateProgressEvent {
                        stage: "error".to_string(),
                        message: "获取预编译更新清单失败".to_string(),
                        log_line: Some(full_err.clone()),
                        built_app_path: None,
                        built_commit: None,
                        built_short_commit: None,
                        built_version: None,
                        error: Some(full_err),
                    },
                );
                return;
            }
        };

        if self.is_cancelled() {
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

        let Some(asset) = manifest.assets.get(asset_key) else {
            let err = format!(
                "最新 Release 清单中未包含 ({asset_key}) 预编译包，请稍后重试。"
            );
            emit_progress(
                &app,
                UpdateProgressEvent {
                    stage: "error".to_string(),
                    message: "未找到对应架构的安装包".to_string(),
                    log_line: Some(err.clone()),
                    built_app_path: None,
                    built_commit: None,
                    built_short_commit: None,
                    built_version: None,
                    error: Some(err),
                },
            );
            return;
        };

        let commit = manifest.commit.clone();
        let short = manifest
            .short_commit
            .clone()
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| short_sha(&commit));
        let version = manifest.version.clone();

        let stamp = chrono::Utc::now().timestamp_millis();
        let tmp_dir = std::env::temp_dir().join(format!(
            "cliorbit-update-{}-{stamp}",
            std::process::id()
        ));
        if let Err(e) = std::fs::create_dir_all(&tmp_dir) {
            let err = format!("创建临时更新目录失败: {e}");
            emit_progress(
                &app,
                UpdateProgressEvent {
                    stage: "error".to_string(),
                    message: "准备临时目录失败".to_string(),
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

        let archive_path = tmp_dir.join(&asset.name);
        let size_mb = if asset.size > 0 {
            format!(" ({:.1} MB)", asset.size as f64 / (1024.0 * 1024.0))
        } else {
            String::new()
        };

        // Stage 2: Download prebuilt tarball via curl (no browser quarantine xattr, zero Rust needed!)
        emit_progress(
            &app,
            UpdateProgressEvent {
                stage: "deps".to_string(),
                message: format!("正在下载预编译包 v{version} ({short}){size_mb}…"),
                log_line: Some(format!("==> Downloading {}", asset.url)),
                built_app_path: None,
                built_commit: None,
                built_short_commit: None,
                built_version: None,
                error: None,
            },
        );

        let mut dl_cmd = Command::new(curl_binary());
        dl_cmd
            .args([
                "-fSL",
                "--max-time",
                "180",
                "--retry",
                "2",
                &asset.url,
                "-o",
            ])
            .arg(&archive_path)
            .stdout(Stdio::null())
            .stderr(Stdio::piped());

        #[cfg(unix)]
        {
            use std::os::unix::process::CommandExt;
            dl_cmd.process_group(0);
        }
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            dl_cmd.creation_flags(CREATE_NO_WINDOW);
        }

        let mut child = match dl_cmd.spawn() {
            Ok(c) => c,
            Err(e) => {
                let _ = std::fs::remove_dir_all(&tmp_dir);
                let err = format!("启动下载进程失败: {e}");
                emit_progress(
                    &app,
                    UpdateProgressEvent {
                        stage: "error".to_string(),
                        message: "下载安装包失败".to_string(),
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

        {
            let mut guard = self.inner.lock().expect("updater mutex poisoned");
            guard.running_pid = Some(child.id());
        }

        let mut dl_err_lines = Vec::new();
        if let Some(stderr) = child.stderr.take() {
            let reader = BufReader::new(stderr);
            for line in reader.lines().map_while(Result::ok) {
                let trimmed = line.trim();
                if !trimmed.is_empty() && !trimmed.starts_with('%') {
                    if dl_err_lines.len() >= 6 {
                        dl_err_lines.remove(0);
                    }
                    dl_err_lines.push(trimmed.to_string());
                }
            }
        }

        let dl_status = child.wait();
        let was_cancelled = {
            let mut guard = self.inner.lock().expect("updater mutex poisoned");
            guard.running_pid = None;
            guard.cancelled
        };

        if was_cancelled {
            let _ = std::fs::remove_dir_all(&tmp_dir);
            emit_progress(
                &app,
                UpdateProgressEvent {
                    stage: "cancelled".to_string(),
                    message: "已取消下载".to_string(),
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

        if !dl_status.map(|s| s.success()).unwrap_or(false) || !archive_path.is_file() {
            let _ = std::fs::remove_dir_all(&tmp_dir);
            let err = if dl_err_lines.is_empty() {
                "下载预编译安装包失败，请检查网络连接后重试".to_string()
            } else {
                format!("下载预编译安装包失败:\n{}", dl_err_lines.join("\n"))
            };
            emit_progress(
                &app,
                UpdateProgressEvent {
                    stage: "error".to_string(),
                    message: "下载更新包失败（当前版本未受影响）".to_string(),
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

        // Stage 3: Verify SHA-256 checksum & unpack CliOrbit.app & ad-hoc sign
        emit_progress(
            &app,
            UpdateProgressEvent {
                stage: "building".to_string(),
                message: "正在校验 SHA-256 并解压安装包…".to_string(),
                log_line: Some("==> Verifying SHA-256 checksum...".to_string()),
                built_app_path: None,
                built_commit: None,
                built_short_commit: None,
                built_version: None,
                error: None,
            },
        );

        if !asset.sha256.trim().is_empty() {
            match compute_file_sha256(&archive_path) {
                Ok(actual) => {
                    let expected = asset.sha256.trim().to_lowercase();
                    if actual != expected {
                        let _ = std::fs::remove_dir_all(&tmp_dir);
                        let err = format!(
                            "安装包 SHA-256 校验失败！\n期望: {expected}\n实际: {actual}"
                        );
                        emit_progress(
                            &app,
                            UpdateProgressEvent {
                                stage: "error".to_string(),
                                message: "安装包完整性校验失败".to_string(),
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
                    emit_progress(
                        &app,
                        UpdateProgressEvent {
                            stage: "building".to_string(),
                            message: "SHA-256 校验通过，正在解压…".to_string(),
                            log_line: Some(format!(" ✓  SHA-256 verified ({actual})")),
                            built_app_path: None,
                            built_commit: None,
                            built_short_commit: None,
                            built_version: None,
                            error: None,
                        },
                    );
                }
                Err(err) => {
                    let _ = std::fs::remove_dir_all(&tmp_dir);
                    emit_progress(
                        &app,
                        UpdateProgressEvent {
                            stage: "error".to_string(),
                            message: "校验 SHA-256 失败".to_string(),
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
            }
        }

        #[cfg(target_os = "macos")]
        let (built_path, ready_install_mode) = {
            let extract_dir = tmp_dir.join("extract");
            if let Err(e) = std::fs::create_dir_all(&extract_dir) {
                let _ = std::fs::remove_dir_all(&tmp_dir);
                let err = format!("创建解压目录失败: {e}");
                emit_progress(
                    &app,
                    UpdateProgressEvent {
                        stage: "error".to_string(),
                        message: "解压安装包失败".to_string(),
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

            let tar_out = Command::new("tar")
                .args(["-xzf"])
                .arg(&archive_path)
                .arg("-C")
                .arg(&extract_dir)
                .output();
            let extracted_app = extract_dir.join("CliOrbit.app");
            if !tar_out.as_ref().map(|o| o.status.success()).unwrap_or(false)
                || !extracted_app.is_dir()
            {
                let _ = std::fs::remove_dir_all(&tmp_dir);
                let stderr = tar_out
                    .map(|o| String::from_utf8_lossy(&o.stderr).trim().to_string())
                    .unwrap_or_else(|e| e.to_string());
                let err = format!("解压 CliOrbit.app 失败: {stderr}");
                emit_progress(
                    &app,
                    UpdateProgressEvent {
                        stage: "error".to_string(),
                        message: "解压安装包失败".to_string(),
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

            // Remove any quarantine xattrs; ad-hoc signing runs right after writing install-meta.json during apply
            let _ = Command::new("xattr")
                .args(["-cr"])
                .arg(&extracted_app)
                .status();

            (extracted_app, "prebuilt-release".to_string())
        };

        #[cfg(target_os = "windows")]
        let (built_path, ready_install_mode) = {
            use std::os::windows::process::CommandExt;
            let lower_name = asset.name.to_ascii_lowercase();
            if lower_name.ends_with(".zip") {
                let extract_dir = tmp_dir.join("extract");
                if let Err(e) = std::fs::create_dir_all(&extract_dir) {
                    let _ = std::fs::remove_dir_all(&tmp_dir);
                    let err = format!("创建解压目录失败: {e}");
                    emit_progress(
                        &app,
                        UpdateProgressEvent {
                            stage: "error".to_string(),
                            message: "解压安装包失败".to_string(),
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
                let ps_cmd = format!(
                    "Expand-Archive -LiteralPath {} -DestinationPath {} -Force",
                    ps_quote(&archive_path.to_string_lossy()),
                    ps_quote(&extract_dir.to_string_lossy())
                );
                let out = Command::new("powershell.exe")
                    .args(["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", &ps_cmd])
                    .creation_flags(CREATE_NO_WINDOW)
                    .output();
                let extracted_exe = extract_dir.join("CliOrbit.exe");
                if !out.as_ref().map(|o| o.status.success()).unwrap_or(false)
                    || !extracted_exe.is_file()
                {
                    let _ = std::fs::remove_dir_all(&tmp_dir);
                    let stderr = out
                        .map(|o| String::from_utf8_lossy(&o.stderr).trim().to_string())
                        .unwrap_or_else(|e| e.to_string());
                    let err = format!("解压便携版安装包失败: {stderr}");
                    emit_progress(
                        &app,
                        UpdateProgressEvent {
                            stage: "error".to_string(),
                            message: "解压安装包失败".to_string(),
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
                (extract_dir, "portable".to_string())
            } else {
                // NSIS installer executable: run silently during apply step
                (archive_path.clone(), "nsis".to_string())
            }
        };

        #[cfg(not(any(target_os = "macos", target_os = "windows")))]
        let (built_path, ready_install_mode) = (archive_path.clone(), info.install_mode.clone());

        let app_path_str = built_path.to_string_lossy().to_string();
        let tmp_dir_str = tmp_dir.to_string_lossy().to_string();
        {
            let mut guard = self.inner.lock().expect("updater mutex poisoned");
            guard.ready = Some(ReadyUpdate {
                built_app_path: app_path_str.clone(),
                built_commit: commit.clone(),
                built_short_commit: short.clone(),
                built_version: version.clone(),
                install_mode: ready_install_mode,
                repo_url: info.repo_url.clone(),
                branch: info.branch.clone(),
                src_dir: info.src_dir.clone(),
                temp_dir: Some(tmp_dir_str),
            });
        }

        emit_progress(
            &app,
            UpdateProgressEvent {
                stage: "ready".to_string(),
                message: format!("新版本 v{version} ({short}) 已准备就绪，点击重启即可生效"),
                log_line: Some(format!(" ✓  CliOrbit v{version} ({short}) ready to apply")),
                built_app_path: Some(app_path_str),
                built_commit: Some(commit),
                built_short_commit: Some(short),
                built_version: Some(version),
                error: None,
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
            #[cfg(windows)]
            {
                use std::os::windows::process::CommandExt;
                let _ = Command::new("taskkill")
                    .args(["/F", "/T", "/PID", &pid.to_string()])
                    .creation_flags(CREATE_NO_WINDOW)
                    .stdin(Stdio::null())
                    .stdout(Stdio::null())
                    .stderr(Stdio::null())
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
        .ok_or_else(|| "尚未准备好新版本，请先下载更新包。".to_string())?;

        if !Path::new(&ready.built_app_path).exists() {
            return Err(format!(
                "待替换的新版安装包不存在: {}",
                ready.built_app_path
            ));
        }

        let current_pid = std::process::id();
        let temp_cleanup_str = ready.temp_dir.clone().unwrap_or_default();
        let repo_slug = extract_github_owner_repo(&ready.repo_url)
            .map(|(o, r)| format!("{o}/{r}"))
            .unwrap_or_else(|| "Sy724/CliOrbit".to_string());

        let installed_at = chrono::Utc::now().to_rfc3339();

        #[cfg(target_os = "macos")]
        {
            let dest_app = detect_app_bundle_path().ok_or_else(|| {
                "未检测到当前运行中的 CliOrbit.app 路径（开发模式不支持原地替换）。".to_string()
            })?;
            let dest_dir = dest_app
                .parent()
                .ok_or_else(|| "无法解析应用安装目录".to_string())?;
            if !is_dir_writable(dest_dir) {
                return Err(format!(
                    "安装目录 {} 无写入权限，请在终端使用 install.sh 升级。",
                    dest_dir.display()
                ));
            }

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

            let meta_json = serde_json::json!({
                "installMode": ready.install_mode,
                "repo": ready.repo_url,
                "branch": ready.branch,
                "releaseTag": DEFAULT_RELEASE_TAG,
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
REPO_SLUG={repo_slug}
TEMP_CLEANUP={temp_cleanup}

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

xattr -cr "$STAGE_APP" 2>/dev/null || true
if command -v codesign >/dev/null 2>&1; then
  codesign --force --deep --sign - "$STAGE_APP" 2>/dev/null || true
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
    if mkdir -p "$HOME/.local/bin" 2>/dev/null; then
      cat >"$HOME/.local/bin/cliorbit-update" <<CLIORBIT_HELPER_EOF
#!/bin/sh
exec sh -c 'curl -fsSL "https://raw.githubusercontent.com/$REPO_SLUG/main/scripts/install.sh" | sh -s -- --install-dir "$DEST_DIR" "\$@"' -- "\$@"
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

if [ -n "$TEMP_CLEANUP" ] && [ -d "$TEMP_CLEANUP" ]; then
  rm -rf "$TEMP_CLEANUP" 2>/dev/null || true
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
                repo_slug = shell_quote(&repo_slug),
                temp_cleanup = shell_quote(&temp_cleanup_str),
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
        }

        #[cfg(target_os = "windows")]
        {
            use std::os::windows::process::CommandExt;
            let _ = repo_slug;
            let install_dir = detect_windows_install_dir().ok_or_else(|| {
                "未检测到当前安装目录（开发模式不支持自动更新）。".to_string()
            })?;
            let exe_path = std::env::current_exe()
                .map_err(|e| format!("无法获取当前程序路径: {e}"))?;
            let install_dir_str = install_dir.to_string_lossy().to_string();
            let exe_path_str = exe_path.to_string_lossy().to_string();
            let is_portable = ready.install_mode == "portable";

            let meta_json = serde_json::json!({
                "installMode": ready.install_mode,
                "repo": ready.repo_url,
                "branch": ready.branch,
                "releaseTag": DEFAULT_RELEASE_TAG,
                "version": ready.built_version,
                "commit": ready.built_commit,
                "shortCommit": ready.built_short_commit,
                "srcDir": ready.src_dir,
                "installDir": install_dir_str,
                "installedAt": installed_at,
            });
            let meta_pretty =
                serde_json::to_string_pretty(&meta_json).map_err(|e| e.to_string())?;

            let helper_path =
                std::env::temp_dir().join(format!("cliorbit-apply-{current_pid}.ps1"));
            let helper_script = format!(
                r#"$ErrorActionPreference = 'SilentlyContinue'
$OldPid = {old_pid}
$BuiltPath = {built_path}
$InstallDir = {install_dir}
$ExePath = {exe_path}
$TempCleanup = {temp_cleanup}
$IsPortable = {is_portable}
$MetaJson = @'
{meta_pretty}
'@

for ($i = 0; $i -lt 30; $i++) {{
  if (-not (Get-Process -Id $OldPid -ErrorAction SilentlyContinue)) {{ break }}
  Start-Sleep -Milliseconds 500
}}
if (Get-Process -Id $OldPid -ErrorAction SilentlyContinue) {{
  Stop-Process -Id $OldPid -Force -ErrorAction SilentlyContinue
  Start-Sleep -Milliseconds 800
}}

if ($IsPortable) {{
  if (Test-Path -LiteralPath $BuiltPath) {{
    Copy-Item -Path (Join-Path $BuiltPath '*') -Destination $InstallDir -Recurse -Force
  }}
  $MetaPath = Join-Path $InstallDir 'install-meta.json'
  Set-Content -LiteralPath $MetaPath -Value $MetaJson -Encoding UTF8
  if (Test-Path -LiteralPath $ExePath) {{
    Start-Process -FilePath $ExePath | Out-Null
  }}
}} else {{
  if (Test-Path -LiteralPath $BuiltPath) {{
    Start-Process -FilePath $BuiltPath -ArgumentList '/S' -Wait | Out-Null
  }}
  $CandidateExe = $ExePath
  if (-not (Test-Path -LiteralPath $CandidateExe)) {{
    $FallbackExe = Join-Path $env:LOCALAPPDATA 'CliOrbit\CliOrbit.exe'
    if (Test-Path -LiteralPath $FallbackExe) {{
      $CandidateExe = $FallbackExe
    }}
  }}
  $CandidateDir = Split-Path -Parent $CandidateExe
  if ($CandidateDir -and (Test-Path -LiteralPath $CandidateDir)) {{
    Set-Content -LiteralPath (Join-Path $CandidateDir 'install-meta.json') -Value $MetaJson -Encoding UTF8 -ErrorAction SilentlyContinue
  }}
  if (Test-Path -LiteralPath $CandidateExe) {{
    Start-Process -FilePath $CandidateExe | Out-Null
  }}
}}

if ($TempCleanup -and (Test-Path -LiteralPath $TempCleanup)) {{
  Remove-Item -LiteralPath $TempCleanup -Recurse -Force -ErrorAction SilentlyContinue
}}
Remove-Item -LiteralPath $MyInvocation.MyCommand.Path -Force -ErrorAction SilentlyContinue
"#,
                old_pid = current_pid,
                built_path = ps_quote(&ready.built_app_path),
                install_dir = ps_quote(&install_dir_str),
                exe_path = ps_quote(&exe_path_str),
                temp_cleanup = ps_quote(&temp_cleanup_str),
                is_portable = if is_portable { "$true" } else { "$false" },
                meta_pretty = meta_pretty,
            );

            std::fs::write(&helper_path, helper_script)
                .map_err(|e| format!("写入更新脚本失败: {e}"))?;

            Command::new("powershell.exe")
                .args([
                    "-NoProfile",
                    "-ExecutionPolicy",
                    "Bypass",
                    "-WindowStyle",
                    "Hidden",
                    "-File",
                ])
                .arg(&helper_path)
                .creation_flags(CREATE_NO_WINDOW | CREATE_NEW_PROCESS_GROUP)
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn()
                .map_err(|e| format!("启动脱离式更新脚本失败: {e}"))?;
        }

        #[cfg(not(any(target_os = "macos", target_os = "windows")))]
        {
            let _ = (current_pid, temp_cleanup_str, repo_slug, installed_at);
            return Err("当前平台暂不支持应用内自动重启更新".to_string());
        }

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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn computes_known_sha256_digest() {
        let dir = std::env::temp_dir().join(format!(
            "cliorbit-sha256-test-{}",
            std::process::id()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("hello.txt");
        std::fs::write(&file, b"hello world").unwrap();
        let got = compute_file_sha256(&file).unwrap();
        assert_eq!(
            got,
            "b94d27b9934d3e08a52e52d7da7dabfac484efe37a5380ee9088f7ace2efcde9"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }
}
