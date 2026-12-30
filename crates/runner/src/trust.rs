use anyhow::{anyhow, Context, Result};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use session_hub_core::CliSource;
use std::path::Path;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceTrustStatus {
    pub source: CliSource,
    pub workspace_path: String,
    pub trusted: bool,
    pub config_path: Option<String>,
    pub has_local_settings: bool,
    pub reason: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PermissionIssueKind {
    WorkspaceTrustRequired,
    ApprovalRequired,
}

/// Trim whitespace and trailing path separators while preserving root `/` and Windows drive roots like `C:\`.
pub fn normalize_trust_path(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let bytes = trimmed.as_bytes();
    // Preserve POSIX root "/"
    if trimmed == "/" {
        return "/".to_string();
    }
    // Preserve Windows drive root e.g. "C:\" or "C:/"
    if bytes.len() == 3 && bytes[1] == b':' && (bytes[2] == b'\\' || bytes[2] == b'/') {
        return trimmed.to_string();
    }
    let mut s = trimmed;
    while s.len() > 1 && (s.ends_with('/') || s.ends_with('\\')) {
        let b = s.as_bytes();
        if b.len() == 3 && b[1] == b':' {
            break;
        }
        s = &s[..s.len() - 1];
    }
    s.to_string()
}

fn is_windows_abs_path(s: &str) -> bool {
    let b = s.as_bytes();
    (b.len() >= 2 && b[0].is_ascii_alphabetic() && b[1] == b':') || s.starts_with("\\\\")
}

fn normalize_for_compare(s: &str) -> String {
    let norm = normalize_trust_path(s);
    if cfg!(windows) || is_windows_abs_path(&norm) {
        norm.replace('\\', "/").to_ascii_lowercase()
    } else {
        norm
    }
}

fn paths_match(a: &str, b: &str) -> bool {
    let na = normalize_trust_path(a);
    let nb = normalize_trust_path(b);
    if na.is_empty() || nb.is_empty() {
        return false;
    }
    if normalize_for_compare(&na) == normalize_for_compare(&nb) {
        return true;
    }
    if let (Ok(ca), Ok(cb)) = (std::fs::canonicalize(&na), std::fs::canonicalize(&nb)) {
        return normalize_for_compare(&ca.to_string_lossy())
            == normalize_for_compare(&cb.to_string_lossy());
    }
    false
}

fn escape_toml_basic_string(raw: &str) -> String {
    raw.replace('\\', "\\\\").replace('"', "\\\"")
}

fn unescape_toml_basic_string(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let mut chars = raw.chars();
    while let Some(ch) = chars.next() {
        if ch == '\\' {
            match chars.next() {
                Some('\\') => out.push('\\'),
                Some('"') => out.push('"'),
                Some(other) => {
                    out.push('\\');
                    out.push(other);
                }
                None => out.push('\\'),
            }
        } else {
            out.push(ch);
        }
    }
    out
}

fn parse_codex_project_header(line: &str) -> Option<String> {
    let trimmed = line.trim();
    let inner = trimmed.strip_prefix("[projects.")?.strip_suffix(']')?;
    let inner = inner.trim();
    if let Some(rest) = inner.strip_prefix('"') {
        let end = rest.strip_suffix('"')?;
        return Some(unescape_toml_basic_string(end));
    }
    if let Some(rest) = inner.strip_prefix('\'') {
        let end = rest.strip_suffix('\'')?;
        return Some(end.to_string());
    }
    None
}

fn parse_toml_string_value(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if let Some(rest) = trimmed.strip_prefix('"') {
        let end = rest.find('"')?;
        return Some(unescape_toml_basic_string(&rest[..end]));
    }
    if let Some(rest) = trimmed.strip_prefix('\'') {
        let end = rest.find('\'')?;
        return Some(rest[..end].to_string());
    }
    let no_comment = trimmed.split('#').next().unwrap_or("").trim();
    if no_comment.is_empty() {
        None
    } else {
        Some(no_comment.to_string())
    }
}

fn has_claude_local_settings(ws: &Path) -> bool {
    ws.join(".claude/settings.local.json").is_file()
        || ws.join(".claude/settings.json").is_file()
        || ws.join(".mcp.json").is_file()
}

fn has_codex_local_settings(ws: &Path) -> bool {
    ws.join(".codex/config.toml").is_file() || ws.join("AGENTS.md").is_file()
}

fn atomic_write_text(path: &Path, content: &str) -> Result<()> {
    let parent = path
        .parent()
        .ok_or_else(|| anyhow!("无法确定配置父目录: {}", path.display()))?;
    std::fs::create_dir_all(parent)
        .with_context(|| format!("创建配置目录失败: {}", parent.display()))?;

    let file_name = path
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("config");
    let tmp_path = parent.join(format!(
        ".{file_name}.cliorbit-tmp-{}",
        std::process::id()
    ));
    std::fs::write(&tmp_path, content)
        .with_context(|| format!("写入临时配置文件失败: {}", tmp_path.display()))?;

    if let Err(e) = std::fs::rename(&tmp_path, path) {
        // On Windows, renaming over an existing file can fail; fall back to removing target first or direct copy.
        #[cfg(windows)]
        {
            if std::fs::copy(&tmp_path, path).is_ok() {
                let _ = std::fs::remove_file(&tmp_path);
                return Ok(());
            }
        }
        let _ = std::fs::remove_file(&tmp_path);
        return Err(anyhow!("原子更新配置文件失败 ({}): {e}", path.display()));
    }
    Ok(())
}

pub fn check_workspace_trust(source: CliSource, workspace_path: &str) -> WorkspaceTrustStatus {
    let Some(home) = dirs::home_dir() else {
        return WorkspaceTrustStatus {
            source,
            workspace_path: normalize_trust_path(workspace_path),
            trusted: true,
            config_path: None,
            has_local_settings: false,
            reason: None,
        };
    };
    check_workspace_trust_in(&home, source, workspace_path)
}

pub fn check_workspace_trust_in(
    home_dir: &Path,
    source: CliSource,
    workspace_path: &str,
) -> WorkspaceTrustStatus {
    let ws_norm = normalize_trust_path(workspace_path);
    let ws_path = Path::new(&ws_norm);

    if ws_norm.is_empty() {
        return WorkspaceTrustStatus {
            source,
            workspace_path: ws_norm,
            trusted: true,
            config_path: None,
            has_local_settings: false,
            reason: None,
        };
    }

    match source {
        CliSource::Claude => {
            let cfg_path = home_dir.join(".claude.json");
            let has_local = has_claude_local_settings(ws_path);
            let trusted = if let Ok(raw) = std::fs::read_to_string(&cfg_path) {
                serde_json::from_str::<Value>(&raw)
                    .ok()
                    .and_then(|v| v.get("projects").and_then(Value::as_object).cloned())
                    .map(|projects| {
                        projects.iter().any(|(k, entry)| {
                            paths_match(k, &ws_norm)
                                && entry
                                    .get("hasTrustDialogAccepted")
                                    .and_then(Value::as_bool)
                                    == Some(true)
                        })
                    })
                    .unwrap_or(false)
            } else {
                false
            };

            let reason = if trusted {
                None
            } else if has_local {
                Some(
                    "Claude Code 尚未信任此工作区，.claude/settings.local.json 或 MCP 配置中的允许规则可能会被忽略。"
                        .to_string(),
                )
            } else {
                Some("Claude Code 尚未信任此工作区，建议先确认信任后再执行。".to_string())
            };

            WorkspaceTrustStatus {
                source,
                workspace_path: ws_norm,
                trusted,
                config_path: Some(cfg_path.to_string_lossy().to_string()),
                has_local_settings: has_local,
                reason,
            }
        }
        CliSource::Codex => {
            let cfg_path = home_dir.join(".codex").join("config.toml");
            let has_local = has_codex_local_settings(ws_path);
            let mut trusted = false;
            if let Ok(raw) = std::fs::read_to_string(&cfg_path) {
                let mut in_matching_section = false;
                for line in raw.lines() {
                    let t = line.trim();
                    if t.starts_with('[') && t.ends_with(']') {
                        in_matching_section = parse_codex_project_header(t)
                            .is_some_and(|p| paths_match(&p, &ws_norm));
                        continue;
                    }
                    if in_matching_section && !t.starts_with('#') {
                        if let Some((k, v)) = t.split_once('=') {
                            if k.trim() == "trust_level" {
                                trusted = parse_toml_string_value(v)
                                    .is_some_and(|s| s.eq_ignore_ascii_case("trusted"));
                                if trusted {
                                    break;
                                }
                            }
                        }
                    }
                }
            }

            let reason = if trusted {
                None
            } else if has_local {
                Some(
                    "Codex CLI 尚未信任此工作区，项目级配置或命令规则可能会被限制。"
                        .to_string(),
                )
            } else {
                Some("Codex CLI 尚未信任此工作区，建议先确认信任后再执行。".to_string())
            };

            WorkspaceTrustStatus {
                source,
                workspace_path: ws_norm,
                trusted,
                config_path: Some(cfg_path.to_string_lossy().to_string()),
                has_local_settings: has_local,
                reason,
            }
        }
        CliSource::Agy => WorkspaceTrustStatus {
            source,
            workspace_path: ws_norm,
            trusted: true,
            config_path: None,
            has_local_settings: false,
            reason: None,
        },
    }
}

pub fn grant_workspace_trust(source: CliSource, workspace_path: &str) -> Result<WorkspaceTrustStatus> {
    let home = dirs::home_dir().ok_or_else(|| anyhow!("无法定位用户主目录"))?;
    grant_workspace_trust_in(&home, source, workspace_path)
}

pub fn grant_workspace_trust_in(
    home_dir: &Path,
    source: CliSource,
    workspace_path: &str,
) -> Result<WorkspaceTrustStatus> {
    let ws_norm = normalize_trust_path(workspace_path);
    if ws_norm.is_empty() {
        return Err(anyhow!("工作区路径不能为空"));
    }

    match source {
        CliSource::Claude => {
            let cfg_path = home_dir.join(".claude.json");
            let mut root: Value = if cfg_path.is_file() {
                let raw = std::fs::read_to_string(&cfg_path)
                    .with_context(|| format!("读取 {} 失败", cfg_path.display()))?;
                serde_json::from_str(&raw)
                    .with_context(|| format!("解析 {} 失败（JSON 格式无效，已中止写入以保护原配置）", cfg_path.display()))?
            } else {
                Value::Object(Map::new())
            };

            let root_obj = root
                .as_object_mut()
                .ok_or_else(|| anyhow!("{} 根节点不是 JSON 对象", cfg_path.display()))?;
            let projects_val = root_obj
                .entry("projects")
                .or_insert_with(|| Value::Object(Map::new()));
            let projects = projects_val
                .as_object_mut()
                .ok_or_else(|| anyhow!("{} 中的 projects 字段不是 JSON 对象", cfg_path.display()))?;

            let existing_key = projects
                .keys()
                .find(|k| paths_match(k, &ws_norm))
                .cloned();
            let target_key = existing_key.unwrap_or_else(|| ws_norm.clone());

            let entry_val = projects
                .entry(target_key)
                .or_insert_with(|| Value::Object(Map::new()));
            if let Some(entry_obj) = entry_val.as_object_mut() {
                entry_obj.insert("hasTrustDialogAccepted".to_string(), Value::Bool(true));
            } else {
                let mut m = Map::new();
                m.insert("hasTrustDialogAccepted".to_string(), Value::Bool(true));
                *entry_val = Value::Object(m);
            }

            let serialized = serde_json::to_string_pretty(&root)?;
            atomic_write_text(&cfg_path, &format!("{serialized}\n"))?;
            Ok(check_workspace_trust_in(home_dir, source, &ws_norm))
        }
        CliSource::Codex => {
            let codex_dir = home_dir.join(".codex");
            std::fs::create_dir_all(&codex_dir)
                .with_context(|| format!("创建目录失败: {}", codex_dir.display()))?;
            let cfg_path = codex_dir.join("config.toml");
            let existing = if cfg_path.is_file() {
                std::fs::read_to_string(&cfg_path)
                    .with_context(|| format!("读取 {} 失败", cfg_path.display()))?
            } else {
                String::new()
            };

            let updated = upsert_codex_project_trust(&existing, &ws_norm);
            atomic_write_text(&cfg_path, &updated)?;
            Ok(check_workspace_trust_in(home_dir, source, &ws_norm))
        }
        CliSource::Agy => Ok(check_workspace_trust_in(home_dir, source, &ws_norm)),
    }
}

fn upsert_codex_project_trust(existing: &str, ws_norm: &str) -> String {
    let lines: Vec<&str> = existing.lines().collect();
    let mut out: Vec<String> = Vec::with_capacity(lines.len() + 3);
    let mut found_section = false;
    let mut in_matching_section = false;
    let mut trust_written_in_section = false;

    for line in &lines {
        let t = line.trim();
        if t.starts_with('[') && t.ends_with(']') {
            if in_matching_section && !trust_written_in_section {
                out.push("trust_level = \"trusted\"".to_string());
                trust_written_in_section = true;
            }
            if let Some(p) = parse_codex_project_header(t) {
                if paths_match(&p, ws_norm) {
                    found_section = true;
                    in_matching_section = true;
                    trust_written_in_section = false;
                    out.push((*line).to_string());
                    continue;
                }
            }
            in_matching_section = false;
            out.push((*line).to_string());
            continue;
        }

        if in_matching_section && !t.starts_with('#') {
            if let Some((k, _)) = t.split_once('=') {
                if k.trim() == "trust_level" {
                    if !trust_written_in_section {
                        out.push("trust_level = \"trusted\"".to_string());
                        trust_written_in_section = true;
                    }
                    continue;
                }
            }
        }
        out.push((*line).to_string());
    }

    if in_matching_section && !trust_written_in_section {
        out.push("trust_level = \"trusted\"".to_string());
    }

    if !found_section {
        let escaped = escape_toml_basic_string(ws_norm);
        if !out.is_empty() && !out.last().is_some_and(|l| l.trim().is_empty()) {
            out.push(String::new());
        }
        out.push(format!("[projects.\"{escaped}\"]"));
        out.push("trust_level = \"trusted\"".to_string());
    }

    let mut result = out.join("\n");
    if !result.ends_with('\n') {
        result.push('\n');
    }
    result
}

/// Classify a CLI error/stderr transcript into a workspace-trust or tool-approval issue.
pub fn detect_permission_issue(
    _source: CliSource,
    error: Option<&str>,
    stderr_lines: &[String],
) -> Option<PermissionIssueKind> {
    let mut combined = String::new();
    if let Some(e) = error {
        combined.push_str(e);
        combined.push('\n');
    }
    for line in stderr_lines {
        combined.push_str(line);
        combined.push('\n');
    }
    let lower = combined.to_ascii_lowercase();
    if lower.trim().is_empty() {
        return None;
    }

    const TRUST_PATTERNS: &[&str] = &[
        "this workspace has not been trusted",
        "hastrustdialogaccepted",
        "accept the trust dialog",
        "untrusted project",
        "explicitly untrusted",
    ];
    if TRUST_PATTERNS.iter().any(|p| lower.contains(p)) {
        return Some(PermissionIssueKind::WorkspaceTrustRequired);
    }

    const APPROVAL_PATTERNS: &[&str] = &[
        "immediately rejects approval requests",
        "configured to ask a human for approval",
        "permission_denials",
        "haven't granted permission",
        "requires approval",
        "approval required",
        "requested permissions",
        "blocked by permission",
    ];
    if APPROVAL_PATTERNS.iter().any(|p| lower.contains(p)) {
        return Some(PermissionIssueKind::ApprovalRequired);
    }

    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    fn temp_home(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "cliorbit-trust-test-{tag}-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn claude_trust_check_and_grant_preserves_existing_json() {
        let home = temp_home("claude");
        let ws = home.join("repo");
        std::fs::create_dir_all(ws.join(".claude")).unwrap();
        std::fs::write(ws.join(".claude/settings.local.json"), "{}").unwrap();
        let ws_str = ws.to_string_lossy().to_string();

        // Missing ~/.claude.json -> untrusted, detects local settings
        let before = check_workspace_trust_in(&home, CliSource::Claude, &ws_str);
        assert!(!before.trusted);
        assert!(before.has_local_settings);
        assert!(before.reason.as_deref().unwrap_or("").contains("settings.local.json"));

        // Seed unrelated top-level key and another project
        std::fs::write(
            home.join(".claude.json"),
            r#"{"numStartups": 42, "projects": {"/other/proj": {"hasTrustDialogAccepted": false, "lastCost": 1.5}}}"#,
        )
        .unwrap();

        let after = grant_workspace_trust_in(&home, CliSource::Claude, &format!("{ws_str}/")).unwrap();
        assert!(after.trusted);
        assert!(after.reason.is_none());

        let saved: Value =
            serde_json::from_str(&std::fs::read_to_string(home.join(".claude.json")).unwrap())
                .unwrap();
        assert_eq!(saved.get("numStartups").and_then(Value::as_i64), Some(42));
        assert_eq!(
            saved
                .pointer("/projects/~1other~1proj/lastCost")
                .and_then(Value::as_f64),
            Some(1.5)
        );
        assert_eq!(
            saved
                .pointer("/projects/~1other~1proj/hasTrustDialogAccepted")
                .and_then(Value::as_bool),
            Some(false)
        );
        assert!(check_workspace_trust_in(&home, CliSource::Claude, &ws_str).trusted);

        // Corrupted JSON must error instead of wiping config
        std::fs::write(home.join(".claude.json"), "{not-valid-json").unwrap();
        assert!(grant_workspace_trust_in(&home, CliSource::Claude, &ws_str).is_err());

        let _ = std::fs::remove_dir_all(&home);
    }

    #[test]
    fn codex_trust_check_grant_and_windows_escaping() {
        let home = temp_home("codex");
        let ws = "/Users/demo/my-repo";

        // Missing config.toml -> untrusted
        assert!(!check_workspace_trust_in(&home, CliSource::Codex, ws).trusted);

        // Grant creates config.toml with project section
        let after = grant_workspace_trust_in(&home, CliSource::Codex, ws).unwrap();
        assert!(after.trusted);
        let raw = std::fs::read_to_string(home.join(".codex/config.toml")).unwrap();
        assert!(raw.contains(r#"[projects."/Users/demo/my-repo"]"#));
        assert!(raw.contains(r#"trust_level = "trusted""#));

        // Existing untrusted section gets updated in place without duplicating header
        let seeded = format!(
            "model = \"gpt-5.4\"\n\n[projects.\"{ws}\"]\ntrust_level = \"untrusted\"\nsandbox_mode = \"read-only\"\n"
        );
        std::fs::write(home.join(".codex/config.toml"), seeded).unwrap();
        assert!(!check_workspace_trust_in(&home, CliSource::Codex, ws).trusted);
        assert!(grant_workspace_trust_in(&home, CliSource::Codex, ws).unwrap().trusted);
        let updated = std::fs::read_to_string(home.join(".codex/config.toml")).unwrap();
        assert_eq!(updated.matches(&format!("[projects.\"{ws}\"]")).count(), 1);
        assert!(updated.contains("sandbox_mode = \"read-only\""));
        assert!(!updated.contains("untrusted"));

        // Windows backslash path escaping
        let win_ws = r"C:\Users\admin\code\app";
        let win_toml = upsert_codex_project_trust("", win_ws);
        assert!(win_toml.contains(r#"[projects."C:\\Users\\admin\\code\\app"]"#));
        assert!(win_toml.contains(r#"trust_level = "trusted""#));
        std::fs::write(home.join(".codex/config.toml"), win_toml).unwrap();
        assert!(check_workspace_trust_in(&home, CliSource::Codex, win_ws).trusted);

        let _ = std::fs::remove_dir_all(&home);
    }

    #[test]
    fn detects_workspace_trust_and_approval_errors() {
        let user_err = "Ignoring 4 permissions.allow entries from .claude/settings.local.json: this workspace has not been trusted. Run Claude Code interactively here once and accept the trust dialog, or set projects[\"/Users/administrator/Code/xrui-agent-open-platform\"].hasTrustDialogAccepted: true in /Users/administrator/.claude.json.";
        assert_eq!(
            detect_permission_issue(CliSource::Claude, Some(user_err), &[]),
            Some(PermissionIssueKind::WorkspaceTrustRequired)
        );
        assert_eq!(
            detect_permission_issue(
                CliSource::Codex,
                None,
                &["Error: project is inside an explicitly untrusted project".to_string()]
            ),
            Some(PermissionIssueKind::WorkspaceTrustRequired)
        );
        assert_eq!(
            detect_permission_issue(
                CliSource::Codex,
                Some("This thread is configured to ask a human for approval and immediately rejects approval requests it receives."),
                &[]
            ),
            Some(PermissionIssueKind::ApprovalRequired)
        );
        assert_eq!(
            detect_permission_issue(
                CliSource::Claude,
                None,
                &["[permission_denials] 工具权限被拒绝，需要确认授权: Bash, Edit".to_string()]
            ),
            Some(PermissionIssueKind::ApprovalRequired)
        );
        assert_eq!(
            detect_permission_issue(CliSource::Claude, Some("network timeout"), &[]),
            None
        );
    }
}
