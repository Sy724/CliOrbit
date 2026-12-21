use serde::Serialize;
use std::path::Path;
use std::process::Command;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FilePreview {
    pub path: String,
    pub file_name: String,
    pub extension: String,
    pub content: String,
    pub truncated: bool,
    pub total_bytes: u64,
    pub is_binary: bool,
}

/// Read a local file safely for in-drawer code/text preview (capped at 200 KB).
pub fn read_file_preview(path: &str) -> Result<FilePreview, String> {
    let p = Path::new(path);
    if !p.exists() {
        return Err(format!("文件不存在: {path}"));
    }
    if p.is_dir() {
        return Err(format!("该路径是一个目录: {path}"));
    }
    let meta = std::fs::metadata(p).map_err(|e| format!("无法读取文件信息: {e}"))?;
    let total_bytes = meta.len();

    let file_name = p
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or(path)
        .to_string();
    let extension = p
        .extension()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .to_lowercase();

    use std::io::Read;
    let max_bytes: usize = 200 * 1024;
    let mut file = std::fs::File::open(p).map_err(|e| format!("无法打开文件: {e}"))?;
    let mut buf = Vec::with_capacity((total_bytes as usize).min(max_bytes));
    file.by_ref()
        .take(max_bytes as u64)
        .read_to_end(&mut buf)
        .map_err(|e| format!("读取文件失败: {e}"))?;

    // Simple binary detection: NUL byte in first 8KB
    let check_len = buf.len().min(8192);
    let is_binary = buf[..check_len].contains(&0);

    let truncated = total_bytes > max_bytes as u64;
    let content = if is_binary {
        String::new()
    } else {
        String::from_utf8_lossy(&buf).to_string()
    };

    Ok(FilePreview {
        path: path.to_string(),
        file_name,
        extension,
        content,
        truncated,
        total_bytes,
        is_binary,
    })
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DirEntryItem {
    pub name: String,
    pub path: String,
    pub is_dir: bool,
}

const IGNORED_DIRS: &[&str] = &[
    ".git",
    "node_modules",
    "target",
    "dist",
    "build",
    ".next",
    ".nuxt",
    ".venv",
    "__pycache__",
    ".DS_Store",
];

/// List immediate children of a directory (folders first, then files, skipping heavy build/VCS dirs).
pub fn list_directory(path: &str) -> Result<Vec<DirEntryItem>, String> {
    let entries = std::fs::read_dir(path).map_err(|e| format!("无法读取目录: {e}"))?;
    let mut items = Vec::new();
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        if IGNORED_DIRS.contains(&name.as_str()) {
            continue;
        }
        let p = entry.path();
        let is_dir = p.is_dir();
        items.push(DirEntryItem {
            name,
            path: p.to_string_lossy().to_string(),
            is_dir,
        });
    }
    items.sort_by(|a, b| {
        b.is_dir
            .cmp(&a.is_dir)
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
    });
    items.truncate(300);
    Ok(items)
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchFileItem {
    pub name: String,
    pub path: String,
    pub relative_path: String,
    pub is_dir: bool,
}

/// Recursively search files under `root_path` by case-insensitive whitespace-separated tokens,
/// skipping heavy build/VCS directories and symlink loops.
pub fn search_workspace_files(
    root_path: &str,
    query: &str,
    limit: usize,
) -> Result<Vec<SearchFileItem>, String> {
    let trimmed = query.trim();
    if trimmed.is_empty() {
        return Ok(Vec::new());
    }

    let root = Path::new(root_path);
    if !root.is_dir() {
        return Err(format!("目录不存在: {root_path}"));
    }

    let q_lower = trimmed.to_lowercase();
    let tokens: Vec<String> = q_lower
        .split_whitespace()
        .map(|s| s.to_string())
        .collect();
    if tokens.is_empty() {
        return Ok(Vec::new());
    }

    let max_results = limit.clamp(1, 300);
    let max_depth = 14usize;
    let max_visited = 20_000usize;
    let max_candidates = (max_results * 5).max(500);

    let mut queue = std::collections::VecDeque::new();
    queue.push_back((root.to_path_buf(), 0usize));

    let mut visited = 0usize;
    let mut scored: Vec<(u8, usize, String, SearchFileItem)> = Vec::new();

    while let Some((dir, depth)) = queue.pop_front() {
        if depth > max_depth || visited >= max_visited || scored.len() >= max_candidates {
            break;
        }
        let Ok(entries) = std::fs::read_dir(&dir) else {
            continue;
        };

        for entry in entries.flatten() {
            visited += 1;
            if visited >= max_visited {
                break;
            }

            let name = entry.file_name().to_string_lossy().to_string();
            if IGNORED_DIRS.contains(&name.as_str()) {
                continue;
            }

            let Ok(ft) = entry.file_type() else {
                continue;
            };
            if ft.is_symlink() {
                continue;
            }

            let p = entry.path();
            if ft.is_dir() {
                if depth + 1 <= max_depth {
                    queue.push_back((p, depth + 1));
                }
                continue;
            }

            let rel = p
                .strip_prefix(root)
                .map(|r| r.to_string_lossy().replace('\\', "/"))
                .unwrap_or_else(|_| name.clone());
            let rel_lower = rel.to_lowercase();

            if !tokens.iter().all(|tok| rel_lower.contains(tok.as_str())) {
                continue;
            }

            let name_lower = name.to_lowercase();
            let rank = if name_lower == q_lower {
                0
            } else if name_lower.starts_with(&q_lower) {
                1
            } else if tokens.iter().all(|tok| name_lower.contains(tok.as_str())) {
                2
            } else {
                3
            };

            let rel_len = rel.len();
            scored.push((
                rank,
                rel_len,
                rel_lower,
                SearchFileItem {
                    name,
                    path: p.to_string_lossy().to_string(),
                    relative_path: rel,
                    is_dir: false,
                },
            ));

            if scored.len() >= max_candidates {
                break;
            }
        }
    }

    scored.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.cmp(&b.1)).then_with(|| a.2.cmp(&b.2)));
    scored.truncate(max_results);
    Ok(scored.into_iter().map(|(_, _, _, item)| item).collect())
}

pub fn open_external_url(url: &str) -> Result<(), String> {
    if !(url.starts_with("http://") || url.starts_with("https://")) {
        return Err("仅支持打开 http/https 链接".into());
    }
    let status = Command::new("open")
        .arg(url)
        .status()
        .map_err(|e| format!("打开链接失败: {e}"))?;
    if !status.success() {
        return Err("无法调用默认浏览器打开链接".into());
    }
    Ok(())
}

fn escape_applescript(s: &str) -> String {
    s.replace('\\', "\\\\").replace('"', "\\\"")
}

/// Show native macOS Finder directory selection dialog. Returns `Ok(None)` if user cancels.
pub fn pick_directory() -> Result<Option<String>, String> {
    let script = r#"try
    POSIX path of (choose folder with prompt "选择项目工作目录")
on error number -128
    return ""
end try"#;

    let output = Command::new("osascript")
        .arg("-e")
        .arg(script)
        .output()
        .map_err(|e| format!("无法打开文件夹选择窗口: {e}"))?;

    if !output.status.success() {
        return Ok(None);
    }

    let path = String::from_utf8_lossy(&output.stdout).trim().to_string();
    if path.is_empty() {
        Ok(None)
    } else {
        Ok(Some(path.trim_end_matches('/').to_string()))
    }
}

/// Send a native macOS Notification Center notification.
pub fn send_notification(title: &str, body: &str) -> Result<(), String> {
    let t = escape_applescript(title);
    let b = escape_applescript(body);
    let script = format!("display notification \"{b}\" with title \"{t}\"");
    let _ = Command::new("osascript").arg("-e").arg(&script).status();
    Ok(())
}

/// Open and run a shell command in the user's preferred macOS terminal app.
pub fn open_in_terminal(command: &str, terminal_app: Option<&str>) -> Result<(), String> {
    let app = terminal_app.unwrap_or("Terminal");
    let escaped = escape_applescript(command);

    match app {
        "iTerm" => {
            let script = format!(
                r#"tell application "iTerm"
    activate
    try
        set newWin to (create window with default profile)
        tell current session of newWin
            write text "{escaped}"
        end tell
    on error
        create window with default profile command "{escaped}"
    end try
end tell"#
            );
            run_osascript(&script)
        }
        "Ghostty" => {
            // Launch Ghostty running an interactive login shell executing the command
            let status = Command::new("open")
                .args(["-na", "Ghostty", "--args", "-e", "/bin/zsh", "-l", "-i", "-c", &format!("{command}; exec /bin/zsh -l")])
                .status()
                .map_err(|e| format!("启动 Ghostty 失败: {e}"))?;
            if status.success() {
                Ok(())
            } else {
                Err("启动 Ghostty 失败，请确认已安装 Ghostty".into())
            }
        }
        "WezTerm" => {
            let status = Command::new("open")
                .args(["-na", "WezTerm", "--args", "start", "--", "/bin/zsh", "-l", "-i", "-c", &format!("{command}; exec /bin/zsh -l")])
                .status()
                .map_err(|e| format!("启动 WezTerm 失败: {e}"))?;
            if status.success() {
                Ok(())
            } else {
                Err("启动 WezTerm 失败，请确认已安装 WezTerm".into())
            }
        }
        "Warp" => {
            // Warp doesn't have AppleScript do-script; copy command to clipboard, open Warp, and paste-ready notify
            let _ = copy_to_clipboard(command);
            let status = Command::new("open")
                .args(["-a", "Warp"])
                .status()
                .map_err(|e| format!("启动 Warp 失败: {e}"))?;
            if status.success() {
                let _ = send_notification("CliOrbit", "恢复命令已复制到剪贴板，在 Warp 中粘贴即可执行");
                Ok(())
            } else {
                Err("启动 Warp 失败，请确认已安装 Warp".into())
            }
        }
        _ => {
            let script = format!(
                "tell application \"Terminal\"\nactivate\ndo script \"{escaped}\"\nend tell"
            );
            run_osascript(&script)
        }
    }
}

fn run_osascript(script: &str) -> Result<(), String> {
    let status = Command::new("osascript")
        .arg("-e")
        .arg(script)
        .status()
        .map_err(|e| format!("调用 AppleScript 失败: {e}"))?;
    if !status.success() {
        return Err("AppleScript 返回非零退出码".into());
    }
    Ok(())
}

fn copy_to_clipboard(text: &str) -> Result<(), String> {
    use std::io::Write;
    use std::process::Stdio;
    let mut child = Command::new("pbcopy")
        .stdin(Stdio::piped())
        .spawn()
        .map_err(|e| e.to_string())?;
    if let Some(mut stdin) = child.stdin.take() {
        let _ = stdin.write_all(text.as_bytes());
    }
    let _ = child.wait();
    Ok(())
}

pub fn reveal_in_finder(path: &str) -> Result<(), String> {
    let status = Command::new("open")
        .args(["-R", path])
        .status()
        .map_err(|e| format!("打开 Finder 失败: {e}"))?;
    if !status.success() {
        return Err("Finder 定位文件失败".into());
    }
    Ok(())
}

/// Open a file or folder in the specified macOS editor (VS Code, Cursor, or default system app).
pub fn open_in_editor(path: &str, editor: Option<&str>) -> Result<(), String> {
    let status = match editor.unwrap_or("default") {
        "vscode" => Command::new("open")
            .args(["-a", "Visual Studio Code", path])
            .status(),
        "cursor" => Command::new("open").args(["-a", "Cursor", path]).status(),
        _ => Command::new("open").arg(path).status(),
    }
    .map_err(|e| format!("打开文件失败: {e}"))?;

    if !status.success() {
        return Err("无法调用对应编辑器打开文件".into());
    }
    Ok(())
}

fn launch_agent_plist_path() -> Result<std::path::PathBuf, String> {
    let home = dirs::home_dir().ok_or_else(|| "无法获取用户主目录".to_string())?;
    Ok(home.join("Library/LaunchAgents/com.local.cli-orbit.plist"))
}

pub fn is_autostart_enabled() -> bool {
    launch_agent_plist_path()
        .map(|p| p.exists())
        .unwrap_or(false)
}

pub fn set_autostart(enabled: bool) -> Result<bool, String> {
    let plist_path = launch_agent_plist_path()?;
    if !enabled {
        if plist_path.exists() {
            std::fs::remove_file(&plist_path)
                .map_err(|e| format!("移除开机自启配置失败: {e}"))?;
        }
        return Ok(false);
    }

    if let Some(parent) = plist_path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }

    let exe = std::env::current_exe().map_err(|e| format!("无法获取程序路径: {e}"))?;
    let exe_str = exe.to_string_lossy();
    let plist_content = format!(
        r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>Label</key>
    <string>com.local.cli-orbit</string>
    <key>ProgramArguments</key>
    <array>
        <string>{exe_str}</string>
    </array>
    <key>RunAtLoad</key>
    <true/>
    <key>KeepAlive</key>
    <false/>
</dict>
</plist>
"#
    );

    std::fs::write(&plist_path, plist_content)
        .map_err(|e| format!("写入开机自启配置失败: {e}"))?;
    Ok(true)
}
