use crate::models::{CliScanResult, CliSource, DetectedCli};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::time::{Duration, Instant};
use tokio::process::Command;
use tokio::sync::RwLock;

type PathCacheEntry = Option<(Instant, Vec<PathBuf>)>;
static PATH_CACHE: OnceLock<RwLock<PathCacheEntry>> = OnceLock::new();
const PATH_CACHE_TTL: Duration = Duration::from_secs(300);

pub async fn invalidate_path_cache() {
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

/// Resolve a comprehensive PATH suitable for macOS GUI apps (cached in memory with TTL).
pub async fn resolve_login_path() -> Vec<PathBuf> {
    let lock = PATH_CACHE.get_or_init(|| RwLock::new(None));
    {
        let guard = lock.read().await;
        if let Some((cached_at, ref paths)) = *guard {
            if cached_at.elapsed() < PATH_CACHE_TTL {
                return paths.clone();
            }
        }
    }

    let mut paths: Vec<PathBuf> = Vec::new();
    let mut seen: HashSet<PathBuf> = HashSet::new();

    let mut push_path = |p: PathBuf| {
        if !p.as_os_str().is_empty() && seen.insert(p.clone()) {
            paths.push(p);
        }
    };

    // 1. Try user's login shell PATH first (zsh on macOS)
    if let Ok(Ok(output)) = tokio::time::timeout(
        Duration::from_secs(3),
        Command::new("/bin/zsh")
            .args(["-l", "-c", "printf '%s' \"$PATH\""])
            .output(),
    )
    .await
    {
        if output.status.success() {
            let raw = String::from_utf8_lossy(&output.stdout);
            for segment in std::env::split_paths(raw.as_ref()) {
                push_path(segment);
            }
        }
    }

    // 2. Include current process PATH
    if let Some(env_path) = std::env::var_os("PATH") {
        for segment in std::env::split_paths(&env_path) {
            push_path(segment);
        }
    }

    // 3. Common macOS binary directories (local, pnpm, cargo, Homebrew, nvm)
    if let Some(home) = dirs::home_dir() {
        push_path(home.join(".local/bin"));
        push_path(home.join(".cargo/bin"));
        push_path(home.join("Library/pnpm"));
        push_path(home.join(".npm-global/bin"));
        push_path(home.join(".bun/bin"));
        push_path(home.join(".volta/bin"));
        push_path(home.join(".pyenv/shims"));

        // Scan nvm node versions (newest first)
        let nvm_versions = home.join(".nvm/versions/node");
        if let Ok(entries) = std::fs::read_dir(nvm_versions) {
            let mut node_dirs: Vec<PathBuf> = entries
                .flatten()
                .map(|e| e.path().join("bin"))
                .filter(|p| p.is_dir())
                .collect();
            node_dirs.sort();
            node_dirs.reverse();
            for dir in node_dirs {
                push_path(dir);
            }
        }
    }

    for common in ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin"] {
        push_path(PathBuf::from(common));
    }

    *lock.write().await = Some((Instant::now(), paths.clone()));
    paths
}

/// Return existing local bin directories that should be watched for CLI installs/uninstalls.
pub fn watchable_bin_dirs() -> Vec<PathBuf> {
    let mut dirs_to_watch = Vec::new();
    if let Some(home) = dirs::home_dir() {
        for rel in [".local/bin", "Library/pnpm", ".cargo/bin", ".bun/bin"] {
            let p = home.join(rel);
            if p.is_dir() {
                dirs_to_watch.push(p);
            }
        }
        let nvm_versions = home.join(".nvm/versions/node");
        if let Ok(entries) = std::fs::read_dir(nvm_versions) {
            for e in entries.flatten() {
                let bin = e.path().join("bin");
                if bin.is_dir() {
                    dirs_to_watch.push(bin);
                }
            }
        }
    }
    for sys in ["/opt/homebrew/bin", "/usr/local/bin"] {
        let p = PathBuf::from(sys);
        if p.is_dir() {
            dirs_to_watch.push(p);
        }
    }
    dirs_to_watch
}

fn is_executable_file(path: &Path) -> bool {
    if !path.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if let Ok(meta) = std::fs::metadata(path) {
            return meta.permissions().mode() & 0o111 != 0;
        }
    }
    true
}

/// Find binary path and query `<binary> --version` asynchronously with timeout.
pub async fn detect_cli_binary(
    binary_name: &str,
    search_paths: &[PathBuf],
) -> (Option<String>, Option<String>) {
    let found = search_paths
        .iter()
        .map(|dir| dir.join(binary_name))
        .find(|candidate| is_executable_file(candidate));

    let Some(bin_path) = found else {
        return (None, None);
    };

    let path_str = bin_path.to_string_lossy().to_string();

    // Build a joined PATH so node-based CLIs (like codex/claude) can find `node` in their shebang
    let joined_path = std::env::join_paths(search_paths).ok();
    let mut cmd = Command::new(&bin_path);
    cmd.arg("--version");
    if let Some(p) = joined_path {
        cmd.env("PATH", p);
    }

    let version = match tokio::time::timeout(Duration::from_secs(4), cmd.output()).await {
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

    (Some(path_str), version)
}

/// Automatically discover all supported & additional installed AI CLIs on this machine.
pub async fn discover_all_clis(session_counts: &HashMap<CliSource, usize>) -> CliScanResult {
    let search_paths = resolve_login_path().await;
    let home = dirs::home_dir().unwrap_or_else(|| PathBuf::from("."));

    let mut handles = Vec::with_capacity(CLI_CATALOG.len());
    for entry in CLI_CATALOG {
        let paths = search_paths.clone();
        let data_dir = home.join(entry.data_rel_home);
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

    CliScanResult {
        clis,
        scanned_at: chrono::Utc::now().timestamp_millis(),
    }
}
