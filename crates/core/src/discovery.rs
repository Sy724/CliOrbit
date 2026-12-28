use crate::models::{CliScanResult, CliSource, DetectedCli};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};
#[cfg(not(windows))]
use tokio::io::AsyncReadExt;
use tokio::process::Command;
use tokio::sync::RwLock;

type PathCacheEntry = Option<(Instant, Duration, Vec<PathBuf>)>;
static PATH_CACHE: OnceLock<RwLock<PathCacheEntry>> = OnceLock::new();
static PATH_FORCE_REPROBE: AtomicBool = AtomicBool::new(false);
type VersionCacheMap = HashMap<String, (i64, u64, Option<String>)>;
static VERSION_CACHE: OnceLock<Mutex<VersionCacheMap>> = OnceLock::new();
const PATH_CACHE_TTL: Duration = Duration::from_secs(300);
const DISK_PATH_CACHE_MAX_AGE_MS: i64 = 24 * 60 * 60 * 1000;
const DISK_SCAN_CACHE_MAX_AGE_MS: i64 = 7 * 24 * 60 * 60 * 1000;
#[cfg(not(windows))]
const PATH_CACHE_FALLBACK_TTL: Duration = Duration::from_secs(15);

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
struct PersistentCliCache {
    #[serde(default)]
    saved_at_ms: i64,
    #[serde(default)]
    shell_paths: Vec<String>,
    #[serde(default)]
    version_cache: VersionCacheMap,
    #[serde(default)]
    last_scan: Vec<DetectedCli>,
}

fn cli_cache_path() -> Option<PathBuf> {
    let data_root = dirs::data_local_dir().or_else(dirs::home_dir)?;
    Some(data_root.join("com.local.cli-orbit").join("cli_cache.json"))
}

fn load_persistent_cli_cache() -> Option<PersistentCliCache> {
    if cfg!(test) {
        return None;
    }
    let path = cli_cache_path()?;
    let raw = std::fs::read_to_string(path).ok()?;
    serde_json::from_str::<PersistentCliCache>(&raw).ok()
}

fn update_persistent_cli_cache(f: impl FnOnce(&mut PersistentCliCache)) {
    if cfg!(test) {
        return;
    }
    let Some(path) = cli_cache_path() else {
        return;
    };
    let mut cache = load_persistent_cli_cache().unwrap_or_default();
    f(&mut cache);
    cache.saved_at_ms = chrono::Utc::now().timestamp_millis();
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    if let Ok(json) = serde_json::to_string(&cache) {
        let _ = std::fs::write(path, json);
    }
}

fn version_cache() -> &'static Mutex<VersionCacheMap> {
    VERSION_CACHE.get_or_init(|| {
        let initial = load_persistent_cli_cache()
            .map(|c| c.version_cache)
            .unwrap_or_default();
        Mutex::new(initial)
    })
}

pub fn clear_cli_version_cache() {
    if let Ok(mut guard) = version_cache().lock() {
        guard.clear();
    }
}

pub fn load_cached_cli_scan(session_counts: &HashMap<CliSource, usize>) -> Option<CliScanResult> {
    let cache = load_persistent_cli_cache()?;
    if cache.last_scan.is_empty() {
        return None;
    }
    let age_ms = chrono::Utc::now()
        .timestamp_millis()
        .saturating_sub(cache.saved_at_ms);
    if age_ms > DISK_SCAN_CACHE_MAX_AGE_MS {
        return None;
    }
    let mut clis = cache.last_scan;
    for cli in &mut clis {
        if cli.installed {
            let exists = cli
                .binary_path
                .as_deref()
                .is_some_and(|p| Path::new(p).is_file());
            if !exists {
                return None;
            }
        }
        cli.session_count = cli
            .source
            .and_then(|s| session_counts.get(&s).copied())
            .unwrap_or(0);
    }
    Some(CliScanResult {
        clis,
        scanned_at: cache.saved_at_ms,
    })
}

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

#[cfg(not(windows))]
const PATH_START_MARKER: &str = "__CLIORBIT_PATH_START__";
#[cfg(not(windows))]
const PATH_END_MARKER: &str = "__CLIORBIT_PATH_END__";
#[cfg(not(windows))]
const POSIX_PATH_CMD: &str =
    "printf '\\n__CLIORBIT_PATH_START__%s__CLIORBIT_PATH_END__\\n' \"$PATH\"";
#[cfg(not(windows))]
const FISH_PATH_CMD: &str =
    "printf '\\n__CLIORBIT_PATH_START__%s__CLIORBIT_PATH_END__\\n' (string join : $PATH)";

pub async fn invalidate_path_cache() {
    PATH_FORCE_REPROBE.store(true, Ordering::Relaxed);
    let lock = PATH_CACHE.get_or_init(|| RwLock::new(None));
    *lock.write().await = None;
}

#[derive(Debug, Clone, Copy)]
struct CliCatalogEntry {
    id: &'static str,
    source: Option<CliSource>,
    display_name: &'static str,
    vendor: &'static str,
    binaries: &'static [&'static str],
    data_rel_home: &'static str,
}

const CLI_CATALOG: &[CliCatalogEntry] = &[
    // First-class session-tracked CLIs
    CliCatalogEntry {
        id: "agy",
        source: Some(CliSource::Agy),
        display_name: "Antigravity",
        vendor: "Google",
        binaries: &["agy"],
        data_rel_home: ".gemini/antigravity",
    },
    CliCatalogEntry {
        id: "claude",
        source: Some(CliSource::Claude),
        display_name: "Claude Code",
        vendor: "Anthropic",
        binaries: &["claude"],
        data_rel_home: ".claude",
    },
    CliCatalogEntry {
        id: "codex",
        source: Some(CliSource::Codex),
        display_name: "Codex CLI",
        vendor: "OpenAI",
        binaries: &["codex"],
        data_rel_home: ".codex",
    },
    // Auto-detected additional AI CLIs
    CliCatalogEntry {
        id: "gemini",
        source: None,
        display_name: "Gemini CLI",
        vendor: "Google",
        binaries: &["gemini"],
        data_rel_home: ".gemini",
    },
    CliCatalogEntry {
        id: "opencode",
        source: None,
        display_name: "OpenCode",
        vendor: "OpenCode",
        binaries: &["opencode"],
        data_rel_home: ".local/share/opencode",
    },
    CliCatalogEntry {
        id: "aider",
        source: None,
        display_name: "Aider",
        vendor: "Community",
        binaries: &["aider"],
        data_rel_home: ".aider",
    },
    CliCatalogEntry {
        id: "goose",
        source: None,
        display_name: "Goose",
        vendor: "Block",
        binaries: &["goose"],
        data_rel_home: ".config/goose",
    },
    CliCatalogEntry {
        id: "qwen",
        source: None,
        display_name: "Qwen Code",
        vendor: "Alibaba",
        binaries: &["qwen"],
        data_rel_home: ".qwen",
    },
    CliCatalogEntry {
        id: "kimi",
        source: None,
        display_name: "Kimi CLI",
        vendor: "Moonshot",
        binaries: &["kimi"],
        data_rel_home: ".kimi",
    },
    CliCatalogEntry {
        id: "deepseek",
        source: None,
        display_name: "DeepSeek CLI",
        vendor: "DeepSeek",
        binaries: &["deepseek", "deepseek-cli"],
        data_rel_home: ".deepseek",
    },
    CliCatalogEntry {
        id: "ollama",
        source: None,
        display_name: "Ollama",
        vendor: "Ollama",
        binaries: &["ollama"],
        data_rel_home: ".ollama",
    },
    CliCatalogEntry {
        id: "amp",
        source: None,
        display_name: "Amp CLI",
        vendor: "Sourcegraph",
        binaries: &["amp"],
        data_rel_home: ".local/share/amp",
    },
    CliCatalogEntry {
        id: "cursor-agent",
        source: None,
        display_name: "Cursor CLI",
        vendor: "Cursor",
        binaries: &["cursor-agent"],
        data_rel_home: ".cursor",
    },
    CliCatalogEntry {
        id: "crush",
        source: None,
        display_name: "Crush",
        vendor: "Charm",
        binaries: &["crush"],
        data_rel_home: ".local/share/crush",
    },
    CliCatalogEntry {
        id: "llm",
        source: None,
        display_name: "LLM CLI",
        vendor: "Datasette",
        binaries: &["llm"],
        data_rel_home: "Library/Application Support/io.datasette.llm",
    },
    CliCatalogEntry {
        id: "cody",
        source: None,
        display_name: "Cody CLI",
        vendor: "Sourcegraph",
        binaries: &["cody"],
        data_rel_home: ".config/cody-cli",
    },
];

#[cfg(not(windows))]
fn extract_marked_paths(raw: &str) -> Vec<PathBuf> {
    let Some(start_idx) = raw.rfind(PATH_START_MARKER) else {
        return Vec::new();
    };
    let after_start = &raw[start_idx + PATH_START_MARKER.len()..];
    let Some(end_idx) = after_start.find(PATH_END_MARKER) else {
        return Vec::new();
    };
    let payload = &after_start[..end_idx];
    std::env::split_paths(payload)
        .filter(|p| {
            if p.as_os_str().is_empty() {
                return false;
            }
            let s = p.to_string_lossy();
            !s.contains('\n') && !s.contains('\r') && !s.contains('\0')
        })
        .collect()
}

#[cfg(not(windows))]
async fn probe_shell_path(shell: &str, args: &[&str], timeout: Duration) -> Vec<PathBuf> {
    if !Path::new(shell).is_file() {
        return Vec::new();
    }

    let mut cmd = Command::new(shell);
    cmd.args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .env("TERM", "dumb")
        .env("POWERLEVEL9K_INSTANT_PROMPT", "off")
        .env("ZSH_DISABLE_COMPFIX", "true")
        .env("DISABLE_AUTO_UPDATE", "true")
        .env("NONINTERACTIVE", "1");

    let Ok(mut child) = cmd.spawn() else {
        return Vec::new();
    };
    let Some(mut stdout) = child.stdout.take() else {
        let _ = child.start_kill();
        let _ = tokio::time::timeout(Duration::from_millis(150), child.wait()).await;
        return Vec::new();
    };

    let end_marker = PATH_END_MARKER.as_bytes();
    let max_bytes = 256 * 1024;
    let mut collected = Vec::new();
    let mut buf = [0u8; 4096];

    // Stop reading immediately once the end marker arrives so background daemons
    // spawned by .zshrc (e.g. gitstatusd) that inherit stdout never stall startup.
    let _ = tokio::time::timeout(timeout, async {
        while collected.len() < max_bytes {
            match stdout.read(&mut buf).await {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    let prev_len = collected.len();
                    let remaining = max_bytes - collected.len();
                    collected.extend_from_slice(&buf[..n.min(remaining)]);
                    let search_start = prev_len.saturating_sub(end_marker.len().saturating_sub(1));
                    if collected[search_start..]
                        .windows(end_marker.len())
                        .any(|w| w == end_marker)
                    {
                        break;
                    }
                }
            }
        }
    })
    .await;

    let _ = child.start_kill();
    let _ = tokio::time::timeout(Duration::from_millis(150), child.wait()).await;

    let raw = String::from_utf8_lossy(&collected);
    extract_marked_paths(raw.as_ref())
}

fn parse_version_key(name: &str) -> Vec<u64> {
    let trimmed = name.trim().trim_start_matches(['v', 'V']);
    trimmed
        .split(|c: char| !c.is_ascii_digit())
        .filter(|part| !part.is_empty())
        .filter_map(|part| part.parse::<u64>().ok())
        .collect()
}

fn collect_versioned_bin_dirs(parent: &Path, sub_rel: &str) -> Vec<PathBuf> {
    let Ok(entries) = std::fs::read_dir(parent) else {
        return Vec::new();
    };
    let mut items: Vec<(Vec<u64>, String, PathBuf)> = entries
        .flatten()
        .filter_map(|e| {
            let name = e.file_name().to_string_lossy().to_string();
            let bin = if sub_rel.is_empty() {
                e.path()
            } else {
                e.path().join(sub_rel)
            };
            if bin.is_dir() {
                Some((parse_version_key(&name), name, bin))
            } else {
                None
            }
        })
        .collect();
    items.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| b.1.cmp(&a.1)));
    items.into_iter().map(|(_, _, p)| p).collect()
}

/// Join `search_paths` into a `PATH` value with `bin_path.parent()` prioritized first.
pub fn join_paths_prioritizing(bin_path: &Path, search_paths: &[PathBuf]) -> Option<OsString> {
    let mut ordered: Vec<PathBuf> = Vec::with_capacity(search_paths.len() + 1);
    let mut seen: HashSet<String> = HashSet::new();
    let normalize_key = |p: &Path| -> String {
        #[cfg(windows)]
        {
            p.to_string_lossy().to_ascii_lowercase()
        }
        #[cfg(not(windows))]
        {
            p.to_string_lossy().into_owned()
        }
    };

    if let Some(parent) = bin_path.parent() {
        if !parent.as_os_str().is_empty() && seen.insert(normalize_key(parent)) {
            ordered.push(parent.to_path_buf());
        }
    }
    for dir in search_paths {
        if !dir.as_os_str().is_empty() && seen.insert(normalize_key(dir)) {
            ordered.push(dir.clone());
        }
    }
    std::env::join_paths(ordered).ok()
}

#[cfg(windows)]
fn expand_windows_env_vars(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let mut rest = raw;
    while let Some(start) = rest.find('%') {
        out.push_str(&rest[..start]);
        let after = &rest[start + 1..];
        if let Some(end) = after.find('%') {
            let var_name = &after[..end];
            if var_name.is_empty() {
                out.push('%');
            } else if let Ok(val) = std::env::var(var_name) {
                out.push_str(&val);
            } else {
                out.push('%');
                out.push_str(var_name);
                out.push('%');
            }
            rest = &after[end + 1..];
        } else {
            out.push_str(&rest[start..]);
            return out;
        }
    }
    out.push_str(rest);
    out
}

#[cfg(windows)]
fn read_windows_registry_paths() -> Vec<PathBuf> {
    use winreg::enums::{HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE};
    use winreg::RegKey;

    let mut out = Vec::new();
    let sources = [
        (HKEY_CURRENT_USER, "Environment"),
        (
            HKEY_LOCAL_MACHINE,
            r"SYSTEM\CurrentControlSet\Control\Session Manager\Environment",
        ),
    ];
    for (hive, subkey) in sources {
        if let Ok(key) = RegKey::predef(hive).open_subkey(subkey) {
            if let Ok(raw) = key.get_value::<String, _>("Path") {
                let expanded = expand_windows_env_vars(&raw);
                for seg in std::env::split_paths(&expanded) {
                    if !seg.as_os_str().is_empty() {
                        out.push(seg);
                    }
                }
            }
        }
    }
    out
}

#[cfg(not(windows))]
fn collect_static_search_paths() -> Vec<PathBuf> {
    let mut paths: Vec<PathBuf> = Vec::new();
    let mut seen: HashSet<PathBuf> = HashSet::new();
    let mut push_path = |p: PathBuf| {
        if !p.as_os_str().is_empty() && seen.insert(p.clone()) {
            paths.push(p);
        }
    };

    if let Some(env_path) = std::env::var_os("PATH") {
        for segment in std::env::split_paths(&env_path) {
            push_path(segment);
        }
    }

    if let Some(val) = std::env::var_os("PNPM_HOME").filter(|v| !v.is_empty()) {
        push_path(PathBuf::from(val));
    }
    for (var, rel) in [
        ("VOLTA_HOME", "bin"),
        ("BUN_INSTALL", "bin"),
        ("CARGO_HOME", "bin"),
        ("NPM_CONFIG_PREFIX", "bin"),
    ] {
        if let Some(val) = std::env::var_os(var).filter(|v| !v.is_empty()) {
            push_path(PathBuf::from(val).join(rel));
        }
    }
    if let Some(nvm_dir) = std::env::var_os("NVM_DIR").filter(|v| !v.is_empty()) {
        for dir in collect_versioned_bin_dirs(&PathBuf::from(nvm_dir).join("versions/node"), "bin") {
            push_path(dir);
        }
    }
    if let Some(fnm_dir) = std::env::var_os("FNM_DIR").filter(|v| !v.is_empty()) {
        let fnm_path = PathBuf::from(fnm_dir);
        push_path(fnm_path.join("aliases/default/bin"));
        for dir in collect_versioned_bin_dirs(&fnm_path.join("node-versions"), "installation/bin") {
            push_path(dir);
        }
    }

    if let Some(home) = dirs::home_dir() {
        for rel in [
            ".local/bin",
            ".claude/local",
            ".claude/local/node_modules/.bin",
            ".cargo/bin",
            "Library/pnpm",
            ".local/share/pnpm",
            ".npm-global/bin",
            ".npm-packages/bin",
            ".npm/bin",
            ".yarn/bin",
            ".config/yarn/global/node_modules/.bin",
            ".bun/bin",
            ".volta/bin",
            ".local/share/mise/shims",
            ".local/share/rtx/shims",
            ".asdf/shims",
            ".nodenv/shims",
            ".pyenv/shims",
            "n/bin",
            "go/bin",
            "miniconda3/bin",
            "anaconda3/bin",
            "miniforge3/bin",
            ".antigravity/antigravity/bin",
        ] {
            push_path(home.join(rel));
        }

        for fnm_rel in [
            "Library/Application Support/fnm",
            ".local/share/fnm",
            ".fnm",
        ] {
            let fnm_root = home.join(fnm_rel);
            push_path(fnm_root.join("aliases/default/bin"));
            for dir in collect_versioned_bin_dirs(&fnm_root.join("node-versions"), "installation/bin") {
                push_path(dir);
            }
        }

        for dir in collect_versioned_bin_dirs(&home.join(".nvm/versions/node"), "bin") {
            push_path(dir);
        }
    }

    for common in ["/opt/homebrew/bin", "/opt/homebrew/sbin", "/usr/local/bin", "/usr/local/sbin"] {
        push_path(PathBuf::from(common));
    }
    for dir in collect_versioned_bin_dirs(Path::new("/usr/local/n/versions/node"), "bin") {
        push_path(dir);
    }
    for sys in [
        "/Applications/Antigravity.app/Contents/Resources/app/bin",
        "/usr/bin",
        "/bin",
        "/usr/sbin",
        "/sbin",
    ] {
        push_path(PathBuf::from(sys));
    }

    paths
}

#[cfg(windows)]
fn collect_static_search_paths() -> Vec<PathBuf> {
    let mut paths: Vec<PathBuf> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();

    let mut push_path = |p: PathBuf| {
        if !p.as_os_str().is_empty() {
            let key = p.to_string_lossy().trim_end_matches(['\\', '/']).to_ascii_lowercase();
            if !key.is_empty() && seen.insert(key) {
                paths.push(p);
            }
        }
    };

    if let Some(env_path) = std::env::var_os("PATH") {
        for segment in std::env::split_paths(&env_path) {
            push_path(segment);
        }
    }

    for segment in read_windows_registry_paths() {
        push_path(segment);
    }

    for var in ["PNPM_HOME", "NPM_CONFIG_PREFIX", "NVM_SYMLINK"] {
        if let Some(val) = std::env::var_os(var).filter(|v| !v.is_empty()) {
            push_path(PathBuf::from(val));
        }
    }
    for (var, rel) in [
        ("VOLTA_HOME", "bin"),
        ("BUN_INSTALL", "bin"),
        ("CARGO_HOME", "bin"),
    ] {
        if let Some(val) = std::env::var_os(var).filter(|v| !v.is_empty()) {
            push_path(PathBuf::from(val).join(rel));
        }
    }
    if let Some(nvm_home) = std::env::var_os("NVM_HOME").filter(|v| !v.is_empty()) {
        for dir in collect_versioned_bin_dirs(&PathBuf::from(nvm_home), "") {
            push_path(dir);
        }
    }
    if let Some(fnm_dir) = std::env::var_os("FNM_DIR").filter(|v| !v.is_empty()) {
        let fnm_path = PathBuf::from(fnm_dir);
        push_path(fnm_path.join("aliases").join("default"));
        for dir in collect_versioned_bin_dirs(&fnm_path.join("node-versions"), "installation") {
            push_path(dir);
        }
    }

    if let Some(appdata) = std::env::var_os("APPDATA").filter(|v| !v.is_empty()) {
        let ad = PathBuf::from(appdata);
        push_path(ad.join("npm"));
        push_path(ad.join("fnm").join("aliases").join("default"));
    }
    if let Some(local_appdata) = std::env::var_os("LOCALAPPDATA").filter(|v| !v.is_empty()) {
        let lad = PathBuf::from(local_appdata);
        push_path(lad.join("pnpm"));
        push_path(lad.join("Microsoft").join("WinGet").join("Links"));
        push_path(lad.join("Programs").join("Antigravity").join("resources").join("app").join("bin"));
        push_path(lad.join("Programs").join("Antigravity").join("bin"));
        push_path(lad.join("Programs").join("Git").join("cmd"));
    }
    if let Some(home) = dirs::home_dir() {
        for rel in [
            r".local\bin",
            r".claude\local",
            r".claude\local\node_modules\.bin",
            r".cargo\bin",
            r".bun\bin",
            r".volta\bin",
            r"scoop\shims",
        ] {
            push_path(home.join(rel));
        }
    }
    if let Some(pf) = std::env::var_os("ProgramFiles").filter(|v| !v.is_empty()) {
        let pf_path = PathBuf::from(pf);
        push_path(pf_path.join("nodejs"));
        push_path(pf_path.join("Git").join("cmd"));
    }

    paths
}

fn merge_paths_dedup(primary: Vec<PathBuf>, secondary: Vec<PathBuf>) -> Vec<PathBuf> {
    let mut out = Vec::with_capacity(primary.len() + secondary.len());
    #[cfg(windows)]
    let mut seen: HashSet<String> = HashSet::new();
    #[cfg(not(windows))]
    let mut seen: HashSet<PathBuf> = HashSet::new();

    for p in primary.into_iter().chain(secondary.into_iter()) {
        if p.as_os_str().is_empty() {
            continue;
        }
        #[cfg(windows)]
        let inserted = {
            let key = p.to_string_lossy().trim_end_matches(['\\', '/']).to_ascii_lowercase();
            !key.is_empty() && seen.insert(key)
        };
        #[cfg(not(windows))]
        let inserted = seen.insert(p.clone());
        if inserted {
            out.push(p);
        }
    }
    out
}

/// Resolve a comprehensive PATH suitable for GUI apps (cached in memory + disk with TTL).
pub async fn resolve_login_path() -> Vec<PathBuf> {
    let lock = PATH_CACHE.get_or_init(|| RwLock::new(None));
    {
        let guard = lock.read().await;
        if let Some((cached_at, ttl, ref paths)) = *guard {
            if cached_at.elapsed() < ttl {
                return paths.clone();
            }
        }
    }

    let force_reprobe = PATH_FORCE_REPROBE.swap(false, Ordering::Relaxed);
    if !force_reprobe {
        if let Some(cache) = load_persistent_cli_cache() {
            let age_ms = chrono::Utc::now()
                .timestamp_millis()
                .saturating_sub(cache.saved_at_ms);
            if !cache.shell_paths.is_empty() && age_ms <= DISK_PATH_CACHE_MAX_AGE_MS {
                let shell_dirs: Vec<PathBuf> = cache
                    .shell_paths
                    .into_iter()
                    .map(PathBuf::from)
                    .collect();
                let merged = merge_paths_dedup(shell_dirs, collect_static_search_paths());
                *lock.write().await = Some((Instant::now(), PATH_CACHE_TTL, merged.clone()));
                return merged;
            }
        }
    }

    #[cfg(not(windows))]
    let (paths, ttl) = {
        let static_paths = collect_static_search_paths();

        // 1. Fast non-interactive login shell probe first (avoids heavy interactive .zshrc startup).
        let primary_shell = std::env::var("SHELL")
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty() && Path::new(s).is_file())
            .or_else(|| {
                ["/bin/zsh", "/bin/bash", "/bin/sh"]
                    .iter()
                    .find(|s| Path::new(s).is_file())
                    .map(|s| (*s).to_string())
            })
            .unwrap_or_else(|| "/bin/sh".to_string());

        let shell_family = Path::new(&primary_shell)
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("");

        let login_cmd = if shell_family == "fish" {
            FISH_PATH_CMD
        } else {
            POSIX_PATH_CMD
        };

        let mut shell_paths =
            probe_shell_path(&primary_shell, &["-l", "-c", login_cmd], Duration::from_millis(1500))
                .await;
        let mut shell_probe_ok = !shell_paths.is_empty();

        let fast_merged = merge_paths_dedup(shell_paths.clone(), static_paths.clone());
        let all_core_found = ["agy", "claude", "codex"]
            .iter()
            .all(|bin| resolve_executable(bin, &fast_merged).is_some());

        // 2. Only spawn the slower interactive shell when login probe failed or a core CLI is missing.
        if !shell_probe_ok || !all_core_found {
            let interactive_args: &[&str] = match shell_family {
                "bash" => &["-i", "-c", POSIX_PATH_CMD],
                "fish" => &["-l", "-i", "-c", FISH_PATH_CMD],
                _ => &["-l", "-i", "-c", POSIX_PATH_CMD],
            };
            let interactive_paths =
                probe_shell_path(&primary_shell, interactive_args, Duration::from_millis(2500))
                    .await;
            if !interactive_paths.is_empty() {
                shell_probe_ok = true;
                shell_paths = merge_paths_dedup(interactive_paths, shell_paths);
            }
        }

        if !shell_probe_ok && primary_shell != "/bin/zsh" && Path::new("/bin/zsh").is_file() {
            let fallback_zsh =
                probe_shell_path("/bin/zsh", &["-l", "-c", POSIX_PATH_CMD], Duration::from_millis(1500))
                    .await;
            if !fallback_zsh.is_empty() {
                shell_probe_ok = true;
                shell_paths = merge_paths_dedup(fallback_zsh, shell_paths);
            }
        }

        if shell_probe_ok && !shell_paths.is_empty() {
            let saved_shell_paths: Vec<String> = shell_paths
                .iter()
                .map(|p| p.to_string_lossy().to_string())
                .collect();
            update_persistent_cli_cache(|c| {
                c.shell_paths = saved_shell_paths;
            });
        }

        let merged = merge_paths_dedup(shell_paths, static_paths);
        let ttl = if shell_probe_ok {
            PATH_CACHE_TTL
        } else {
            PATH_CACHE_FALLBACK_TTL
        };
        (merged, ttl)
    };

    #[cfg(windows)]
    let (paths, ttl) = {
        let merged = collect_static_search_paths();
        (merged, PATH_CACHE_TTL)
    };

    *lock.write().await = Some((Instant::now(), ttl, paths.clone()));
    paths
}

/// Return existing local bin directories that should be watched for CLI installs/uninstalls.
pub fn watchable_bin_dirs() -> Vec<PathBuf> {
    let mut dirs_to_watch = Vec::new();
    let mut seen = HashSet::new();
    let mut push_if_dir = |p: PathBuf| {
        if p.is_dir() && seen.insert(p.clone()) {
            dirs_to_watch.push(p);
        }
    };

    #[cfg(not(windows))]
    {
        if let Some(home) = dirs::home_dir() {
            for rel in [
                ".local/bin",
                ".claude/local",
                "Library/pnpm",
                ".local/share/pnpm",
                ".cargo/bin",
                ".bun/bin",
                ".volta/bin",
                ".npm-global/bin",
                ".asdf/shims",
                ".local/share/mise/shims",
                "Library/Application Support/fnm/aliases/default/bin",
            ] {
                push_if_dir(home.join(rel));
            }
            for bin in collect_versioned_bin_dirs(&home.join(".nvm/versions/node"), "bin") {
                push_if_dir(bin);
            }
        }
        for sys in ["/opt/homebrew/bin", "/usr/local/bin"] {
            push_if_dir(PathBuf::from(sys));
        }
    }

    #[cfg(windows)]
    {
        if let Some(appdata) = std::env::var_os("APPDATA").filter(|v| !v.is_empty()) {
            push_if_dir(PathBuf::from(appdata).join("npm"));
        }
        if let Some(lad) = std::env::var_os("LOCALAPPDATA").filter(|v| !v.is_empty()) {
            let lad_path = PathBuf::from(lad);
            push_if_dir(lad_path.join("pnpm"));
            push_if_dir(lad_path.join("Microsoft").join("WinGet").join("Links"));
        }
        for var in ["PNPM_HOME", "NVM_SYMLINK"] {
            if let Some(val) = std::env::var_os(var).filter(|v| !v.is_empty()) {
                push_if_dir(PathBuf::from(val));
            }
        }
        if let Some(home) = dirs::home_dir() {
            for rel in [
                r".local\bin",
                r".claude\local",
                r".cargo\bin",
                r".bun\bin",
                r".volta\bin",
                r"scoop\shims",
            ] {
                push_if_dir(home.join(rel));
            }
        }
    }

    dirs_to_watch
}

#[cfg(unix)]
fn is_executable_file(path: &Path) -> bool {
    if !path.is_file() {
        return false;
    }
    use std::os::unix::fs::PermissionsExt;
    if let Ok(meta) = std::fs::metadata(path) {
        return meta.permissions().mode() & 0o111 != 0;
    }
    false
}

/// Resolve a Windows executable path strictly by PATHEXT priority (never matching
/// extensionless npm POSIX shims, which fail with OS error 193 on Windows).
pub fn resolve_executable_windows_in(
    binary_name: &str,
    search_paths: &[PathBuf],
    pathext: &[&str],
) -> Option<PathBuf> {
    if Path::new(binary_name).extension().is_some() {
        return search_paths
            .iter()
            .map(|dir| dir.join(binary_name))
            .find(|p| p.is_file());
    }

    const PREFERRED: &[&str] = &[".exe", ".cmd", ".bat", ".com"];
    let mut ordered_exts: Vec<String> = PREFERRED.iter().map(|s| (*s).to_string()).collect();
    for raw in pathext {
        let lower = raw.trim().to_ascii_lowercase();
        let norm = if lower.is_empty() {
            continue;
        } else if lower.starts_with('.') {
            lower
        } else {
            format!(".{lower}")
        };
        if PREFERRED.contains(&norm.as_str()) && !ordered_exts.contains(&norm) {
            ordered_exts.push(norm);
        }
    }
    // Deduplicate while preserving priority order, and only keep extensions present in pathext
    let pathext_set: HashSet<String> = pathext
        .iter()
        .map(|s| {
            let l = s.trim().to_ascii_lowercase();
            if l.starts_with('.') { l } else { format!(".{l}") }
        })
        .collect();
    let effective_exts: Vec<String> = if pathext_set.is_empty() {
        ordered_exts
    } else {
        ordered_exts
            .into_iter()
            .filter(|e| pathext_set.contains(e))
            .collect()
    };

    for dir in search_paths {
        for ext in &effective_exts {
            let candidate = dir.join(format!("{binary_name}{ext}"));
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }
    None
}

/// Resolve an executable binary across `search_paths` using platform-native rules.
pub fn resolve_executable(binary_name: &str, search_paths: &[PathBuf]) -> Option<PathBuf> {
    #[cfg(unix)]
    {
        search_paths
            .iter()
            .map(|dir| dir.join(binary_name))
            .find(|candidate| is_executable_file(candidate))
    }
    #[cfg(windows)]
    {
        let raw_pathext = std::env::var("PATHEXT")
            .unwrap_or_else(|_| ".COM;.EXE;.BAT;.CMD".to_string());
        let exts: Vec<&str> = raw_pathext.split(';').filter(|s| !s.trim().is_empty()).collect();
        resolve_executable_windows_in(binary_name, search_paths, &exts)
    }
}

/// Extract the underlying JS entrypoint script from an npm/pnpm Windows `.cmd` shim
/// so it can be launched directly via `node.exe <script>` (bypassing `cmd.exe` escaping
/// issues and the 8,191-character command line limit).
pub fn parse_npm_cmd_shim(shim_dir: &Path, content: &str) -> Option<PathBuf> {
    if content.len() > 8 * 1024 {
        return None;
    }
    for line in content.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('@') && trimmed.to_ascii_lowercase().starts_with("@echo") {
            continue;
        }
        // Look for quoted tokens containing %dp0% or %~dp0 referencing a .js/.cjs/.mjs file
        let mut idx = 0;
        while let Some(open_rel) = trimmed[idx..].find('"') {
            let start = idx + open_rel + 1;
            let Some(close_rel) = trimmed[start..].find('"') else {
                break;
            };
            let token = &trimmed[start..start + close_rel];
            idx = start + close_rel + 1;

            let lower = token.to_ascii_lowercase();
            let rel_opt = if let Some(pos) = lower.find("%~dp0") {
                Some(&token[pos + "%~dp0".len()..])
            } else if let Some(pos) = lower.find("%dp0%") {
                Some(&token[pos + "%dp0%".len()..])
            } else {
                None
            };
            let Some(rel_raw) = rel_opt else {
                continue;
            };
            let rel_clean = rel_raw.trim_start_matches(['\\', '/']);
            let rel_lower = rel_clean.to_ascii_lowercase();
            if !(rel_lower.ends_with(".js")
                || rel_lower.ends_with(".cjs")
                || rel_lower.ends_with(".mjs"))
            {
                continue;
            }
            let mut joined = shim_dir.to_path_buf();
            for seg in rel_clean.split(['\\', '/']) {
                if !seg.is_empty() {
                    joined.push(seg);
                }
            }
            if joined.is_file() {
                return Some(joined);
            }
        }
    }
    None
}

/// Prepare `(program, prefix_args)` to spawn a resolved CLI binary directly.
/// On Windows, unwraps standard npm/pnpm `.cmd`/`.bat` shims to `(node.exe, [script])`.
pub fn prepare_cli_command(bin_path: &Path, search_paths: &[PathBuf]) -> (PathBuf, Vec<String>) {
    #[cfg(windows)]
    {
        let ext = bin_path
            .extension()
            .and_then(|s| s.to_str())
            .map(|s| s.to_ascii_lowercase())
            .unwrap_or_default();
        if matches!(ext.as_str(), "cmd" | "bat") {
            if let Ok(meta) = std::fs::metadata(bin_path) {
                if meta.len() <= 8 * 1024 {
                    if let Ok(content) = std::fs::read_to_string(bin_path) {
                        if let Some(parent) = bin_path.parent() {
                            if let Some(script_path) = parse_npm_cmd_shim(parent, &content) {
                                let sibling_node = parent.join("node.exe");
                                let node_exe = if sibling_node.is_file() {
                                    Some(sibling_node)
                                } else {
                                    resolve_executable("node", search_paths)
                                };
                                if let Some(node) = node_exe {
                                    return (
                                        node,
                                        vec![script_path.to_string_lossy().to_string()],
                                    );
                                }
                            }
                        }
                    }
                }
            }
        }
    }
    #[cfg(not(windows))]
    let _ = search_paths;
    (bin_path.to_path_buf(), Vec::new())
}

/// Find binary path and query `<binary> --version` asynchronously with timeout (cached by path + mtime + size).
pub async fn detect_cli_binary(
    binary_name: &str,
    search_paths: &[PathBuf],
) -> (Option<String>, Option<String>) {
    let Some(bin_path) = resolve_executable(binary_name, search_paths) else {
        return (None, None);
    };

    let path_str = bin_path.to_string_lossy().to_string();
    let stat = crate::adapter::file_stat(&bin_path).ok();

    if let Some((mtime, size)) = stat {
        if let Ok(guard) = version_cache().lock() {
            if let Some((c_mtime, c_size, c_ver)) = guard.get(&path_str) {
                if *c_mtime == mtime && *c_size == size && c_ver.is_some() {
                    return (Some(path_str), c_ver.clone());
                }
            }
        }
    }

    // Put the binary's parent directory first so node-based CLIs (like codex/claude)
    // always resolve their sibling `node` runtime ahead of other versions.
    let joined_path = join_paths_prioritizing(&bin_path, search_paths);
    let (program, prefix_args) = prepare_cli_command(&bin_path, search_paths);
    let mut cmd = Command::new(&program);
    cmd.args(&prefix_args)
        .arg("--version")
        .stdin(Stdio::null())
        .env_remove("CLAUDECODE")
        .kill_on_drop(true);
    #[cfg(windows)]
    {
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    if let Some(p) = joined_path {
        cmd.env("PATH", p);
    }

    #[cfg(windows)]
    const VERSION_TIMEOUT_SECS: u64 = 8;
    #[cfg(not(windows))]
    const VERSION_TIMEOUT_SECS: u64 = 4;

    let version = match tokio::time::timeout(Duration::from_secs(VERSION_TIMEOUT_SECS), cmd.output()).await {
        Ok(Ok(out)) if out.status.success() => {
            let stdout = String::from_utf8_lossy(&out.stdout);
            let stderr = String::from_utf8_lossy(&out.stderr);
            let combined = if !stdout.trim().is_empty() {
                stdout
            } else {
                stderr
            };
            combined
                .lines()
                .map(str::trim)
                .find(|line| !line.is_empty())
                .map(|s| s.to_string())
        }
        _ => None,
    };

    if let Some((mtime, size)) = stat {
        if let Ok(mut guard) = version_cache().lock() {
            guard.insert(path_str.clone(), (mtime, size, version.clone()));
        }
    }

    (Some(path_str), version)
}

/// Automatically discover all supported & additional installed AI CLIs on this machine.
pub async fn discover_all_clis(session_counts: &HashMap<CliSource, usize>) -> CliScanResult {
    let search_paths = resolve_login_path().await;
    let home = dirs::home_dir().unwrap_or_else(|| PathBuf::from("."));

    let mut handles = Vec::with_capacity(CLI_CATALOG.len());
    for entry in CLI_CATALOG {
        let paths = search_paths.clone();
        let data_dir = resolve_cli_data_dir(entry, &home);
        let session_count = entry
            .source
            .and_then(|s| session_counts.get(&s).copied())
            .unwrap_or(0);

        handles.push(tokio::spawn(async move {
            let mut matched_binary = entry.binaries[0];
            let mut binary_path = None;
            let mut version = None;

            for &bin_name in entry.binaries {
                let (bp, ver) = detect_cli_binary(bin_name, &paths).await;
                if bp.is_some() {
                    matched_binary = bin_name;
                    binary_path = bp;
                    version = ver;
                    break;
                }
            }

            let installed = binary_path.is_some();
            let data_dir_exists = data_dir.exists();
            let session_supported = entry.source.is_some();

            // Always include session-supported CLIs; for extra catalog CLIs, include only when installed
            if !session_supported && !installed {
                return None;
            }

            Some(DetectedCli {
                id: entry.id.to_string(),
                source: entry.source,
                display_name: entry.display_name.to_string(),
                vendor: entry.vendor.to_string(),
                binary_name: matched_binary.to_string(),
                binary_path,
                version,
                installed,
                session_supported,
                data_dir: data_dir.to_string_lossy().to_string(),
                data_dir_exists,
                session_count,
            })
        }));
    }

    let mut clis = Vec::new();
    for handle in handles {
        if let Ok(Some(item)) = handle.await {
            clis.push(item);
        }
    }

    // Sort: session-supported first, then installed extras alphabetically
    clis.sort_by(|a, b| {
        b.session_supported
            .cmp(&a.session_supported)
            .then_with(|| b.installed.cmp(&a.installed))
            .then_with(|| a.display_name.cmp(&b.display_name))
    });

    let ver_snapshot = version_cache()
        .lock()
        .map(|g| g.clone())
        .unwrap_or_default();
    let clis_snapshot = clis.clone();
    update_persistent_cli_cache(|c| {
        c.version_cache = ver_snapshot;
        c.last_scan = clis_snapshot;
    });

    CliScanResult {
        clis,
        scanned_at: chrono::Utc::now().timestamp_millis(),
    }
}

fn resolve_cli_data_dir(entry: &CliCatalogEntry, home: &Path) -> PathBuf {
    #[cfg(windows)]
    {
        if entry.id == "llm" {
            if let Some(d) = dirs::data_dir() {
                return d.join("io.datasette.llm");
            }
        }
        let primary = home.join(entry.data_rel_home);
        if primary.exists() {
            return primary;
        }
        match entry.id {
            "opencode" | "amp" | "crush" => {
                if let Some(d) = dirs::data_local_dir() {
                    let cand = d.join(entry.id);
                    if cand.exists() {
                        return cand;
                    }
                }
                if let Some(d) = dirs::data_dir() {
                    let cand = d.join(entry.id);
                    if cand.exists() {
                        return cand;
                    }
                }
            }
            "goose" | "cody" => {
                let name = if entry.id == "cody" { "cody-cli" } else { entry.id };
                if let Some(d) = dirs::config_dir() {
                    let cand = d.join(name);
                    if cand.exists() {
                        return cand;
                    }
                }
            }
            _ => {}
        }
        return primary;
    }
    #[cfg(not(windows))]
    {
        home.join(entry.data_rel_home)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(not(windows))]
    #[test]
    fn extracts_marked_paths_ignoring_shell_noise() {
        let raw = concat!(
            "\x1b[32mWelcome banner\x1b[0m\n",
            "__CLIORBIT_PATH_START__/stale/path__CLIORBIT_PATH_END__\n",
            "some random plugin output\n",
            "__CLIORBIT_PATH_START__/opt/homebrew/bin::/usr/bin\nbad:/usr/local/bin:/tmp/ok__CLIORBIT_PATH_END__\n",
            "trailing noise\n"
        );
        let paths = extract_marked_paths(raw);
        assert_eq!(
            paths,
            vec![
                PathBuf::from("/opt/homebrew/bin"),
                PathBuf::from("/usr/local/bin"),
                PathBuf::from("/tmp/ok"),
            ]
        );
    }

    #[test]
    fn sorts_versioned_bin_dirs_semver_descending() {
        let tmp = tempfile::tempdir().unwrap();
        for ver in ["v9.11.0", "v20.18.0", "v22.14.0"] {
            std::fs::create_dir_all(tmp.path().join(ver).join("bin")).unwrap();
        }
        let sorted = collect_versioned_bin_dirs(tmp.path(), "bin");
        assert_eq!(
            sorted,
            vec![
                tmp.path().join("v22.14.0/bin"),
                tmp.path().join("v20.18.0/bin"),
                tmp.path().join("v9.11.0/bin"),
            ]
        );
    }

    #[tokio::test]
    async fn detects_executable_binary_and_ignores_non_executable() {
        let tmp = tempfile::tempdir().unwrap();
        let non_exec_dir = tmp.path().join("non-exec");
        let exec_dir = tmp.path().join("exec");
        std::fs::create_dir_all(&non_exec_dir).unwrap();
        std::fs::create_dir_all(&exec_dir).unwrap();

        let non_exec = non_exec_dir.join("demo-cli");
        std::fs::write(&non_exec, "#!/bin/sh\necho 0.0.0\n").unwrap();

        let exec = exec_dir.join("demo-cli");
        std::fs::write(&exec, "#!/bin/sh\necho 1.2.3\n").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mut perms = std::fs::metadata(&non_exec).unwrap().permissions();
            perms.set_mode(0o644);
            std::fs::set_permissions(&non_exec, perms).unwrap();

            let mut exec_perms = std::fs::metadata(&exec).unwrap().permissions();
            exec_perms.set_mode(0o755);
            std::fs::set_permissions(&exec, exec_perms).unwrap();
        }

        let (found_path, version) =
            detect_cli_binary("demo-cli", &[non_exec_dir, exec_dir.clone()]).await;
        assert_eq!(found_path, Some(exec.to_string_lossy().to_string()));
        assert_eq!(version, Some("1.2.3".to_string()));
    }

    #[test]
    fn join_paths_prioritizing_places_binary_parent_first() {
        let bin = Path::new("/Users/test/.nvm/versions/node/v22.14.0/bin/codex");
        let search = vec![
            PathBuf::from("/opt/homebrew/bin"),
            PathBuf::from("/Users/test/.nvm/versions/node/v22.14.0/bin"),
            PathBuf::from("/usr/bin"),
        ];
        let joined = join_paths_prioritizing(bin, &search).unwrap();
        let split: Vec<PathBuf> = std::env::split_paths(&joined).collect();
        assert_eq!(
            split,
            vec![
                PathBuf::from("/Users/test/.nvm/versions/node/v22.14.0/bin"),
                PathBuf::from("/opt/homebrew/bin"),
                PathBuf::from("/usr/bin"),
            ]
        );
    }

    #[test]
    fn resolve_executable_windows_prefers_exe_and_ignores_extensionless() {
        let tmp = tempfile::tempdir().unwrap();
        let npm_dir = tmp.path().join("npm");
        let bin_dir = tmp.path().join("bin");
        std::fs::create_dir_all(&npm_dir).unwrap();
        std::fs::create_dir_all(&bin_dir).unwrap();

        // Extensionless POSIX shim should never match on Windows
        std::fs::write(npm_dir.join("claude"), "#!/bin/sh\n").unwrap();
        let found_none = resolve_executable_windows_in(
            "claude",
            &[npm_dir.clone()],
            &[".COM", ".EXE", ".BAT", ".CMD"],
        );
        assert!(found_none.is_none());

        // .bat vs .cmd vs .exe priority in same dir
        std::fs::write(npm_dir.join("claude.bat"), "@echo off\n").unwrap();
        std::fs::write(npm_dir.join("claude.cmd"), "@echo off\n").unwrap();
        let found_cmd = resolve_executable_windows_in(
            "claude",
            &[npm_dir.clone()],
            &[".COM", ".EXE", ".BAT", ".CMD"],
        );
        assert_eq!(found_cmd, Some(npm_dir.join("claude.cmd")));

        std::fs::write(npm_dir.join("claude.exe"), b"MZ").unwrap();
        let found_exe = resolve_executable_windows_in(
            "claude",
            &[npm_dir, bin_dir],
            &[".COM", ".EXE", ".BAT", ".CMD"],
        );
        assert!(found_exe.unwrap().file_name().unwrap() == "claude.exe");
    }

    #[test]
    fn parse_npm_cmd_shim_extracts_js_entrypoint() {
        let tmp = tempfile::tempdir().unwrap();
        let script = tmp
            .path()
            .join("node_modules/@anthropic-ai/claude-code/cli.js");
        std::fs::create_dir_all(script.parent().unwrap()).unwrap();
        std::fs::write(&script, "console.log('ok');\n").unwrap();

        let shim = r#"@ECHO off
GOTO start
:find_dp0
SET dp0=%~dp0
EXIT /b
:start
SETLOCAL
IF EXIST "%dp0%\node.exe" (
  SET "_prog=%dp0%\node.exe"
) ELSE (
  SET "_prog=node"
)
endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%" "%dp0%\node_modules\@anthropic-ai\claude-code\cli.js" %*
"#;
        let parsed = parse_npm_cmd_shim(tmp.path(), shim);
        assert_eq!(parsed, Some(script));
    }
}
