use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
#[cfg(any(target_os = "macos", target_os = "windows"))]
use std::process::Command;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::AppHandle;
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_opener::OpenerExt;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

const MAX_IMAGE_PREVIEW_BYTES: u64 = 15 * 1024 * 1024;
const MAX_THUMBNAIL_BYTES: u64 = 4 * 1024 * 1024;
const MAX_PASTED_ATTACHMENT_BYTES: usize = 20 * 1024 * 1024;
static ATTACHMENT_SEQ: AtomicU64 = AtomicU64::new(1);

fn encode_base64(input: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(input.len().div_ceil(3) * 4);
    for chunk in input.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = if chunk.len() > 1 { chunk[1] as u32 } else { 0 };
        let b2 = if chunk.len() > 2 { chunk[2] as u32 } else { 0 };
        let n = (b0 << 16) | (b1 << 8) | b2;
        out.push(TABLE[((n >> 18) & 0x3f) as usize] as char);
        out.push(TABLE[((n >> 12) & 0x3f) as usize] as char);
        if chunk.len() > 1 {
            out.push(TABLE[((n >> 6) & 0x3f) as usize] as char);
        } else {
            out.push('=');
        }
        if chunk.len() > 2 {
            out.push(TABLE[(n & 0x3f) as usize] as char);
        } else {
            out.push('=');
        }
    }
    out
}

fn image_mime_for_ext(ext: &str) -> Option<&'static str> {
    match ext {
        "png" => Some("image/png"),
        "jpg" | "jpeg" => Some("image/jpeg"),
        "webp" => Some("image/webp"),
        "gif" => Some("image/gif"),
        "bmp" => Some("image/bmp"),
        "ico" => Some("image/x-icon"),
        "svg" => Some("image/svg+xml"),
        "avif" => Some("image/avif"),
        _ => None,
    }
}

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
    #[serde(skip_serializing_if = "Option::is_none")]
    pub image_data_url: Option<String>,
}

/// Read a local file safely for in-drawer code/text/image preview.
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

    if let Some(mime) = image_mime_for_ext(&extension) {
        if total_bytes <= MAX_IMAGE_PREVIEW_BYTES {
            let bytes = std::fs::read(p).map_err(|e| format!("读取图片失败: {e}"))?;
            let b64 = encode_base64(&bytes);
            return Ok(FilePreview {
                path: path.to_string(),
                file_name,
                extension,
                content: String::new(),
                truncated: false,
                total_bytes,
                is_binary: true,
                image_data_url: Some(format!("data:{mime};base64,{b64}")),
            });
        }
        return Ok(FilePreview {
            path: path.to_string(),
            file_name,
            extension,
            content: String::new(),
            truncated: true,
            total_bytes,
            is_binary: true,
            image_data_url: None,
        });
    }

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
        image_data_url: None,
    })
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AttachmentItem {
    pub path: String,
    pub name: String,
    pub size: u64,
    pub is_image: bool,
    pub is_temp: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub preview_data_url: Option<String>,
}

fn attachments_dir() -> PathBuf {
    dirs::home_dir()
        .map(|h| h.join(".cli-orbit").join("attachments"))
        .unwrap_or_else(|| std::env::temp_dir().join("cli-orbit-attachments"))
}

fn is_inside_attachments_dir(path: &Path) -> bool {
    let dir = attachments_dir();
    if let (Ok(cp), Ok(cd)) = (std::fs::canonicalize(path), std::fs::canonicalize(&dir)) {
        cp.starts_with(cd)
    } else {
        path.starts_with(&dir)
    }
}

fn sanitize_attachment_name(raw: &str) -> String {
    let base = Path::new(raw)
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("attachment");
    let cleaned: String = base
        .chars()
        .map(|c| {
            if c.is_control() || matches!(c, '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|') {
                '_'
            } else {
                c
            }
        })
        .collect();
    let trimmed = cleaned.trim().trim_matches('.');
    if trimmed.is_empty() {
        "attachment".to_string()
    } else {
        trimmed.chars().take(120).collect()
    }
}

fn build_attachment_item(path: &Path, is_temp: bool) -> Result<AttachmentItem, String> {
    if !path.is_file() {
        return Err(format!("文件不存在或不是普通文件: {}", path.display()));
    }
    let meta = std::fs::metadata(path).map_err(|e| format!("无法读取文件信息: {e}"))?;
    let size = meta.len();
    let name = path
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("file")
        .to_string();
    let ext = path
        .extension()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .to_lowercase();
    let mime = image_mime_for_ext(&ext);
    let is_image = mime.is_some();
    let preview_data_url = match mime {
        Some(m) if size <= MAX_THUMBNAIL_BYTES => std::fs::read(path)
            .ok()
            .map(|bytes| format!("data:{m};base64,{}", encode_base64(&bytes))),
        _ => None,
    };

    Ok(AttachmentItem {
        path: path.to_string_lossy().to_string(),
        name,
        size,
        is_image,
        is_temp,
        preview_data_url,
    })
}

/// Remove temporary pasted attachments older than `max_age_days` days.
pub fn cleanup_expired_attachments(max_age_days: u64) {
    let dir = attachments_dir();
    let Ok(entries) = std::fs::read_dir(&dir) else {
        return;
    };
    let max_age = Duration::from_secs(max_age_days.saturating_mul(24 * 60 * 60));
    let now = SystemTime::now();
    for entry in entries.flatten() {
        let p = entry.path();
        if !p.is_file() {
            continue;
        }
        let Ok(meta) = entry.metadata() else {
            continue;
        };
        let Ok(modified) = meta.modified() else {
            continue;
        };
        if let Ok(elapsed) = now.duration_since(modified) {
            if elapsed > max_age {
                let _ = std::fs::remove_file(&p);
            }
        }
    }
}

/// Show native OS multi-file selection dialog and return metadata for picked files.
pub async fn pick_files(app: &AppHandle) -> Result<Vec<AttachmentItem>, String> {
    let (tx, rx) = tokio::sync::oneshot::channel();
    app.dialog()
        .file()
        .set_title("选择附件文件")
        .pick_files(move |picked| {
            let _ = tx.send(picked);
        });

    let result = rx
        .await
        .map_err(|_| "文件选择窗口已关闭".to_string())?;
    let Some(fps) = result else {
        return Ok(Vec::new());
    };
    let mut items = Vec::new();
    for fp in fps {
        if let Ok(p) = fp.into_path() {
            if let Ok(item) = build_attachment_item(&p, is_inside_attachments_dir(&p)) {
                items.push(item);
            }
        }
    }
    Ok(items)
}

/// Inspect local file paths (e.g. from drag-and-drop or history), skipping directories and duplicates.
pub fn inspect_attachment_paths(paths: &[String]) -> Vec<AttachmentItem> {
    let mut seen = std::collections::HashSet::new();
    let mut out = Vec::new();
    for raw in paths {
        let trimmed = raw.trim();
        if trimmed.is_empty() || !seen.insert(trimmed.to_string()) {
            continue;
        }
        let p = Path::new(trimmed);
        if let Ok(item) = build_attachment_item(p, is_inside_attachments_dir(p)) {
            out.push(item);
        }
    }
    out
}

/// Save pasted clipboard bytes into the app attachment cache directory.
pub fn save_pasted_attachment(file_name: &str, bytes: &[u8]) -> Result<AttachmentItem, String> {
    if bytes.is_empty() {
        return Err("粘贴的文件为空".to_string());
    }
    if bytes.len() > MAX_PASTED_ATTACHMENT_BYTES {
        return Err("粘贴文件超过 20MB 上限".to_string());
    }
    let dir = attachments_dir();
    std::fs::create_dir_all(&dir).map_err(|e| format!("无法创建附件目录: {e}"))?;
    let safe_name = sanitize_attachment_name(file_name);
    let ts = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let seq = ATTACHMENT_SEQ.fetch_add(1, Ordering::Relaxed);
    let dest = dir.join(format!("{ts}-{seq}-{safe_name}"));
    std::fs::write(&dest, bytes).map_err(|e| format!("保存附件失败: {e}"))?;
    build_attachment_item(&dest, true)
}

/// Delete a temporary pasted attachment only if it resides inside the managed attachments directory.
pub fn delete_temp_attachment(path: &str) -> Result<bool, String> {
    let dir = attachments_dir();
    let Ok(canon_dir) = std::fs::canonicalize(&dir) else {
        return Ok(false);
    };
    let Ok(canon_path) = std::fs::canonicalize(Path::new(path)) else {
        return Ok(false);
    };
    if !canon_path.starts_with(&canon_dir) || !canon_path.is_file() {
        return Ok(false);
    }
    std::fs::remove_file(&canon_path).map_err(|e| format!("删除临时附件失败: {e}"))?;
    Ok(true)
}

fn handoffs_dir() -> PathBuf {
    dirs::home_dir()
        .map(|h| h.join(".cli-orbit").join("handoffs"))
        .unwrap_or_else(|| std::env::temp_dir().join("cli-orbit-handoffs"))
}

/// Save a lossless Markdown transcript or full upstream workflow stage artifact under `~/.cli-orbit/handoffs`.
pub fn save_handoff_file(file_stem: &str, content: &str) -> Result<String, String> {
    let dir = handoffs_dir();
    std::fs::create_dir_all(&dir).map_err(|e| format!("无法创建交接目录: {e}"))?;
    let safe_stem: String = file_stem
        .chars()
        .map(|c| {
            if c.is_control() || matches!(c, '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|') {
                '_'
            } else {
                c
            }
        })
        .take(80)
        .collect();
    let stem = safe_stem.trim().trim_matches('.');
    let final_stem = if stem.is_empty() { "handoff" } else { stem };
    let ts = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let seq = ATTACHMENT_SEQ.fetch_add(1, Ordering::Relaxed);
    let dest = dir.join(format!("{final_stem}-{ts}-{seq}.md"));
    std::fs::write(&dest, content.as_bytes()).map_err(|e| format!("写入交接原文失败: {e}"))?;
    Ok(dest.to_string_lossy().to_string())
}

/// Remove handoff transcript files older than `max_age_days` days.
pub fn cleanup_expired_handoffs(max_age_days: u64) {
    let dir = handoffs_dir();
    let Ok(entries) = std::fs::read_dir(&dir) else {
        return;
    };
    let max_age = Duration::from_secs(max_age_days.saturating_mul(24 * 60 * 60));
    let now = SystemTime::now();
    for entry in entries.flatten() {
        let p = entry.path();
        if !p.is_file() {
            continue;
        }
        let Ok(meta) = entry.metadata() else {
            continue;
        };
        let Ok(modified) = meta.modified() else {
            continue;
        };
        if let Ok(elapsed) = now.duration_since(modified) {
            if elapsed > max_age {
                let _ = std::fs::remove_file(&p);
            }
        }
    }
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

pub fn open_external_url(app: &AppHandle, url: &str) -> Result<(), String> {
    if !(url.starts_with("http://") || url.starts_with("https://")) {
        return Err("仅支持打开 http/https 链接".into());
    }
    app.opener()
        .open_url(url, None::<&str>)
        .map_err(|e| format!("打开链接失败: {e}"))
}

fn normalize_picked_directory(raw: String) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    #[cfg(windows)]
    {
        let normalized = trimmed.replace('/', "\\");
        let bytes = normalized.as_bytes();
        // Preserve drive root like `C:\`
        if bytes.len() == 3 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' && bytes[2] == b'\\' {
            Some(normalized)
        } else {
            Some(normalized.trim_end_matches('\\').to_string())
        }
    }
    #[cfg(not(windows))]
    {
        if trimmed == "/" {
            Some("/".to_string())
        } else {
            Some(trimmed.trim_end_matches('/').to_string())
        }
    }
}

/// Show native OS directory selection dialog. Returns `Ok(None)` if user cancels.
pub async fn pick_directory(app: &AppHandle) -> Result<Option<String>, String> {
    let (tx, rx) = tokio::sync::oneshot::channel();
    app.dialog()
        .file()
        .set_title("选择项目工作目录")
        .pick_folder(move |picked| {
            let _ = tx.send(picked);
        });

    let result = rx
        .await
        .map_err(|_| "文件夹选择窗口已关闭".to_string())?;
    let Some(fp) = result else {
        return Ok(None);
    };
    let path_str = match fp.into_path() {
        Ok(p) => p.to_string_lossy().to_string(),
        Err(_) => return Ok(None),
    };
    Ok(normalize_picked_directory(path_str))
}

#[cfg(target_os = "macos")]
fn escape_applescript(s: &str) -> String {
    s.replace('\\', "\\\\").replace('"', "\\\"")
}

/// Open and run a shell command in the user's preferred terminal app.
#[cfg(target_os = "macos")]
pub fn open_in_terminal(command: &str, terminal_app: Option<&str>) -> Result<Option<String>, String> {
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
            run_osascript(&script).map(|()| None)
        }
        "Ghostty" => {
            let status = Command::new("open")
                .args(["-na", "Ghostty", "--args", "-e", "/bin/zsh", "-l", "-i", "-c", &format!("{command}; exec /bin/zsh -l")])
                .status()
                .map_err(|e| format!("启动 Ghostty 失败: {e}"))?;
            if status.success() {
                Ok(None)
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
                Ok(None)
            } else {
                Err("启动 WezTerm 失败，请确认已安装 WezTerm".into())
            }
        }
        "Warp" => {
            let _ = copy_to_clipboard(command);
            let status = Command::new("open")
                .args(["-a", "Warp"])
                .status()
                .map_err(|e| format!("启动 Warp 失败: {e}"))?;
            if status.success() {
                Ok(Some("恢复命令已复制到剪贴板，在 Warp 中粘贴即可执行".to_string()))
            } else {
                Err("启动 Warp 失败，请确认已安装 Warp".into())
            }
        }
        _ => {
            let script = format!(
                "tell application \"Terminal\"\nactivate\ndo script \"{escaped}\"\nend tell"
            );
            run_osascript(&script).map(|()| None)
        }
    }
}

#[cfg(target_os = "macos")]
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

#[cfg(target_os = "macos")]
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

#[cfg(target_os = "windows")]
fn windows_path_dirs() -> Vec<std::path::PathBuf> {
    std::env::var_os("PATH")
        .map(|p| std::env::split_paths(&p).collect())
        .unwrap_or_default()
}

#[cfg(target_os = "windows")]
fn resolve_windows_powershell() -> std::path::PathBuf {
    let paths = windows_path_dirs();
    if let Some(pwsh) = session_hub_core::resolve_executable("pwsh", &paths) {
        return pwsh;
    }
    if let Some(pf) = std::env::var_os("ProgramFiles") {
        let cand = std::path::PathBuf::from(pf).join(r"PowerShell\7\pwsh.exe");
        if cand.is_file() {
            return cand;
        }
    }
    std::path::PathBuf::from("powershell.exe")
}

#[cfg(target_os = "windows")]
fn convert_ps_cd_to_cmd(command: &str) -> String {
    let prefix = "Set-Location -LiteralPath '";
    if let Some(rest) = command.strip_prefix(prefix) {
        if let Some(end_idx) = rest.find("'; ") {
            let dir = rest[..end_idx].replace("''", "'");
            let tail = &rest[end_idx + 3..];
            return format!("cd /d \"{dir}\" && {tail}");
        }
    }
    command.to_string()
}

#[cfg(target_os = "windows")]
pub fn open_in_terminal(command: &str, terminal_app: Option<&str>) -> Result<Option<String>, String> {
    let app = terminal_app.unwrap_or("WindowsTerminal");
    let paths = windows_path_dirs();
    let default_ps = resolve_windows_powershell();

    // Note: intentionally do NOT set CREATE_NO_WINDOW here because the user wants
    // a visible interactive external terminal window.
    match app {
        "PowerShell7" => {
            let pwsh = session_hub_core::resolve_executable("pwsh", &paths)
                .or_else(|| {
                    std::env::var_os("ProgramFiles")
                        .map(|pf| std::path::PathBuf::from(pf).join(r"PowerShell\7\pwsh.exe"))
                        .filter(|p| p.is_file())
                })
                .ok_or_else(|| "未找到 PowerShell 7 (pwsh.exe)，请先安装".to_string())?;
            Command::new(pwsh)
                .args(["-NoLogo", "-NoExit", "-Command", command])
                .spawn()
                .map_err(|e| format!("启动 PowerShell 7 失败: {e}"))?;
            Ok(None)
        }
        "PowerShell" => {
            Command::new("powershell.exe")
                .args(["-NoLogo", "-NoExit", "-Command", command])
                .spawn()
                .map_err(|e| format!("启动 Windows PowerShell 失败: {e}"))?;
            Ok(None)
        }
        "Cmd" => {
            let cmd_line = convert_ps_cd_to_cmd(command);
            Command::new("cmd.exe")
                .args(["/K", &cmd_line])
                .spawn()
                .map_err(|e| format!("启动命令提示符失败: {e}"))?;
            Ok(None)
        }
        "WezTerm" => {
            let wez = session_hub_core::resolve_executable("wezterm-gui", &paths)
                .or_else(|| session_hub_core::resolve_executable("wezterm", &paths))
                .ok_or_else(|| "未找到 WezTerm，请先安装".to_string())?;
            Command::new(wez)
                .args(["start", "--"])
                .arg(&default_ps)
                .args(["-NoLogo", "-NoExit", "-Command", command])
                .spawn()
                .map_err(|e| format!("启动 WezTerm 失败: {e}"))?;
            Ok(None)
        }
        "GitBash" => {
            let mut candidates = Vec::new();
            if let Some(pf) = std::env::var_os("ProgramFiles") {
                let pf_dir = std::path::PathBuf::from(pf);
                candidates.push(pf_dir.join(r"Git\git-bash.exe"));
                candidates.push(pf_dir.join(r"Git\bin\bash.exe"));
            }
            if let Some(lad) = std::env::var_os("LOCALAPPDATA") {
                let lad_dir = std::path::PathBuf::from(lad);
                candidates.push(lad_dir.join(r"Programs\Git\git-bash.exe"));
                candidates.push(lad_dir.join(r"Programs\Git\bin\bash.exe"));
            }
            let bash_exe = candidates
                .into_iter()
                .find(|p| p.is_file())
                .ok_or_else(|| "未找到 Git Bash，请确认已安装 Git for Windows".to_string())?;
            let is_mintty = bash_exe
                .file_name()
                .and_then(|s| s.to_str())
                .is_some_and(|n| n.eq_ignore_ascii_case("git-bash.exe"));
            let mut cmd = Command::new(bash_exe);
            if is_mintty {
                cmd.args(["-c", &format!("{command}; exec bash")]);
            } else {
                cmd.args(["-l", "-i", "-c", &format!("{command}; exec bash")]);
            }
            cmd.spawn()
                .map_err(|e| format!("启动 Git Bash 失败: {e}"))?;
            Ok(None)
        }
        _ => {
            // WindowsTerminal (default on Windows); fallback directly to PowerShell if wt.exe is absent
            if let Some(wt) = session_hub_core::resolve_executable("wt", &paths) {
                Command::new(wt)
                    .args(["new-tab", "--"])
                    .arg(&default_ps)
                    .args(["-NoLogo", "-NoExit", "-Command", command])
                    .spawn()
                    .map_err(|e| format!("启动 Windows Terminal 失败: {e}"))?;
            } else {
                Command::new(&default_ps)
                    .args(["-NoLogo", "-NoExit", "-Command", command])
                    .spawn()
                    .map_err(|e| format!("启动 PowerShell 失败: {e}"))?;
            }
            Ok(None)
        }
    }
}

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
pub fn open_in_terminal(_command: &str, _terminal_app: Option<&str>) -> Result<Option<String>, String> {
    Err("当前平台暂不支持一键打开外部终端".to_string())
}

pub fn reveal_in_file_manager(app: &AppHandle, path: &str) -> Result<(), String> {
    #[cfg(windows)]
    let normalized = path.replace('/', "\\");
    #[cfg(not(windows))]
    let normalized = path.to_string();

    app.opener()
        .reveal_item_in_dir(Path::new(&normalized))
        .map_err(|e| format!("打开文件管理器失败: {e}"))
}

#[cfg(target_os = "windows")]
fn find_windows_editor(editor: &str) -> Option<std::path::PathBuf> {
    let mut candidates = Vec::new();
    match editor {
        "vscode" => {
            if let Some(lad) = std::env::var_os("LOCALAPPDATA") {
                candidates.push(
                    std::path::PathBuf::from(lad).join(r"Programs\Microsoft VS Code\Code.exe"),
                );
            }
            if let Some(pf) = std::env::var_os("ProgramFiles") {
                candidates.push(std::path::PathBuf::from(pf).join(r"Microsoft VS Code\Code.exe"));
            }
            for c in candidates {
                if c.is_file() {
                    return Some(c);
                }
            }
            session_hub_core::resolve_executable("code", &windows_path_dirs())
        }
        "cursor" => {
            if let Some(lad) = std::env::var_os("LOCALAPPDATA") {
                candidates.push(std::path::PathBuf::from(lad).join(r"Programs\cursor\Cursor.exe"));
            }
            if let Some(pf) = std::env::var_os("ProgramFiles") {
                candidates.push(std::path::PathBuf::from(pf).join(r"cursor\Cursor.exe"));
            }
            for c in candidates {
                if c.is_file() {
                    return Some(c);
                }
            }
            session_hub_core::resolve_executable("cursor", &windows_path_dirs())
        }
        _ => None,
    }
}

/// Open a file or folder in the specified editor (VS Code, Cursor, or default system app).
pub fn open_in_editor(app: &AppHandle, path: &str, editor: Option<&str>) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        let _ = app;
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
        return Ok(());
    }

    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        let normalized = path.replace('/', "\\");
        match editor.unwrap_or("default") {
            name @ ("vscode" | "cursor") => {
                if let Some(exe) = find_windows_editor(name) {
                    Command::new(exe)
                        .arg(&normalized)
                        .creation_flags(CREATE_NO_WINDOW)
                        .spawn()
                        .map_err(|e| format!("打开编辑器失败: {e}"))?;
                    Ok(())
                } else {
                    Err(format!("未找到对应编辑器 ({name})，请确认已安装"))
                }
            }
            _ => app
                .opener()
                .open_path(&normalized, None::<&str>)
                .map_err(|e| format!("打开文件失败: {e}")),
        }
    }

    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        let _ = editor;
        app.opener()
            .open_path(path, None::<&str>)
            .map_err(|e| format!("打开文件失败: {e}"))
    }
}

#[cfg(target_os = "macos")]
fn launch_agent_plist_path() -> Result<std::path::PathBuf, String> {
    let home = dirs::home_dir().ok_or_else(|| "无法获取用户主目录".to_string())?;
    Ok(home.join("Library/LaunchAgents/com.local.cli-orbit.plist"))
}

#[cfg(target_os = "macos")]
pub fn is_autostart_enabled() -> bool {
    launch_agent_plist_path()
        .map(|p| p.exists())
        .unwrap_or(false)
}

#[cfg(target_os = "macos")]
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

#[cfg(target_os = "windows")]
const RUN_REG_SUBKEY: &str = r"Software\Microsoft\Windows\CurrentVersion\Run";
#[cfg(target_os = "windows")]
const RUN_REG_VALUE: &str = "CliOrbit";

#[cfg(target_os = "windows")]
pub fn is_autostart_enabled() -> bool {
    use winreg::enums::HKEY_CURRENT_USER;
    use winreg::RegKey;

    RegKey::predef(HKEY_CURRENT_USER)
        .open_subkey(RUN_REG_SUBKEY)
        .and_then(|key| key.get_value::<String, _>(RUN_REG_VALUE))
        .is_ok()
}

#[cfg(target_os = "windows")]
pub fn set_autostart(enabled: bool) -> Result<bool, String> {
    use winreg::enums::HKEY_CURRENT_USER;
    use winreg::RegKey;

    let hkcu = RegKey::predef(HKEY_CURRENT_USER);
    let (key, _) = hkcu
        .create_subkey(RUN_REG_SUBKEY)
        .map_err(|e| format!("打开注册表自启项失败: {e}"))?;

    if !enabled {
        let _ = key.delete_value(RUN_REG_VALUE);
        return Ok(false);
    }

    let exe = std::env::current_exe().map_err(|e| format!("无法获取程序路径: {e}"))?;
    let val = format!("\"{}\"", exe.display());
    key.set_value(RUN_REG_VALUE, &val)
        .map_err(|e| format!("写入开机自启注册表项失败: {e}"))?;
    Ok(true)
}

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
pub fn is_autostart_enabled() -> bool {
    false
}

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
pub fn set_autostart(_enabled: bool) -> Result<bool, String> {
    Err("当前平台暂不支持开机自启".to_string())
}
