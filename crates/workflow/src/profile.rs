use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::path::Path;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DetectedCommand {
    pub label: String,
    pub command: String,
    /// "test" | "build" | "lint" | "check"
    pub kind: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceProfile {
    pub workspace_path: String,
    pub project_name: String,
    pub languages: Vec<String>,
    pub frameworks: Vec<String>,
    pub package_manager: Option<String>,
    pub verify_commands: Vec<DetectedCommand>,
    pub recommended_verify_command: Option<String>,
    pub summary: String,
}

fn push_unique(vec: &mut Vec<String>, value: &str) {
    if !vec.iter().any(|item| item == value) {
        vec.push(value.to_string());
    }
}

fn push_unique_cmd(vec: &mut Vec<DetectedCommand>, label: &str, command: String, kind: &str) {
    if !vec.iter().any(|c| c.command == command) {
        vec.push(DetectedCommand {
            label: label.to_string(),
            command,
            kind: kind.to_string(),
        });
    }
}

fn has_dep(pkg: &Value, name: &str) -> bool {
    for section in ["dependencies", "devDependencies", "peerDependencies"] {
        if pkg
            .get(section)
            .and_then(|v| v.as_object())
            .is_some_and(|m| m.contains_key(name))
        {
            return true;
        }
    }
    false
}

fn pm_run_cmd(pm: &str, script: &str) -> String {
    match (pm, script) {
        ("pnpm", "test") => "pnpm test".to_string(),
        ("pnpm", s) => format!("pnpm {s}"),
        ("yarn", "test") => "yarn test".to_string(),
        ("yarn", s) => format!("yarn {s}"),
        ("bun", "test") => "bun test".to_string(),
        ("bun", s) => format!("bun run {s}"),
        ("npm", "test") => "npm test".to_string(),
        (_, s) => format!("npm run {s}"),
    }
}

/// Fast, root-level-only workspace profiler (never walks deep directories like node_modules/target).
pub fn inspect_workspace_profile(workspace_path: &str) -> WorkspaceProfile {
    let trimmed = workspace_path.trim();
    let root = Path::new(trimmed);
    let project_name = root
        .file_name()
        .and_then(|n| n.to_str())
        .filter(|s| !s.is_empty())
        .unwrap_or("workspace")
        .to_string();

    let mut languages: Vec<String> = Vec::new();
    let mut frameworks: Vec<String> = Vec::new();
    let mut package_manager: Option<String> = None;
    let mut verify_commands: Vec<DetectedCommand> = Vec::new();

    if !root.is_dir() {
        return WorkspaceProfile {
            workspace_path: trimmed.to_string(),
            project_name,
            languages,
            frameworks,
            package_manager,
            verify_commands,
            recommended_verify_command: None,
            summary: String::new(),
        };
    }

    // Rust / Cargo
    let cargo_path = root.join("Cargo.toml");
    if cargo_path.is_file() {
        push_unique(&mut languages, "Rust");
        if package_manager.is_none() {
            package_manager = Some("cargo".to_string());
        }
        let cargo_content = std::fs::read_to_string(&cargo_path).unwrap_or_default();
        let is_workspace = cargo_content.contains("[workspace]");
        if is_workspace {
            push_unique_cmd(
                &mut verify_commands,
                "Rust 单元测试",
                "cargo test --workspace".to_string(),
                "test",
            );
            push_unique_cmd(
                &mut verify_commands,
                "Rust Clippy 检查",
                "cargo clippy --workspace --all-targets".to_string(),
                "lint",
            );
        } else {
            push_unique_cmd(
                &mut verify_commands,
                "Rust 单元测试",
                "cargo test".to_string(),
                "test",
            );
            push_unique_cmd(
                &mut verify_commands,
                "Rust 编译检查",
                "cargo check".to_string(),
                "check",
            );
        }
    }

    // Tauri detection
    if root.join("src-tauri").join("tauri.conf.json").is_file() {
        push_unique(&mut frameworks, "Tauri");
    }

    // Node / TypeScript / JS
    let pkg_path = root.join("package.json");
    if pkg_path.is_file() {
        let js_pm = if root.join("pnpm-lock.yaml").is_file()
            || root.join("pnpm-workspace.yaml").is_file()
        {
            "pnpm"
        } else if root.join("bun.lockb").is_file() || root.join("bun.lock").is_file() {
            "bun"
        } else if root.join("yarn.lock").is_file() {
            "yarn"
        } else {
            "npm"
        };
        package_manager = Some(js_pm.to_string());

        if root.join("tsconfig.json").is_file() {
            push_unique(&mut languages, "TypeScript");
        } else {
            push_unique(&mut languages, "JavaScript");
        }

        if let Ok(raw_pkg) = std::fs::read_to_string(&pkg_path) {
            if let Ok(pkg) = serde_json::from_str::<Value>(&raw_pkg) {
                if has_dep(&pkg, "react") {
                    push_unique(&mut frameworks, "React");
                }
                if has_dep(&pkg, "next") {
                    push_unique(&mut frameworks, "Next.js");
                }
                if has_dep(&pkg, "vue") {
                    push_unique(&mut frameworks, "Vue");
                }
                if has_dep(&pkg, "vite") {
                    push_unique(&mut frameworks, "Vite");
                }
                if has_dep(&pkg, "@tauri-apps/api") || has_dep(&pkg, "@tauri-apps/cli") {
                    push_unique(&mut frameworks, "Tauri");
                }

                if let Some(scripts) = pkg.get("scripts").and_then(|v| v.as_object()) {
                    for (script_key, label, kind) in [
                        ("test", "前端测试", "test"),
                        ("typecheck", "类型检查", "check"),
                        ("lint", "Lint 检查", "lint"),
                        ("build", "前端构建", "build"),
                    ] {
                        if let Some(val) = scripts.get(script_key).and_then(|v| v.as_str()) {
                            let lower = val.to_ascii_lowercase();
                            if script_key == "test"
                                && (lower.contains("no test specified")
                                    || lower.trim().is_empty())
                            {
                                continue;
                            }
                            push_unique_cmd(
                                &mut verify_commands,
                                label,
                                pm_run_cmd(js_pm, script_key),
                                kind,
                            );
                        }
                    }
                }
            }
        }
    }

    // Python
    if root.join("pyproject.toml").is_file() || root.join("requirements.txt").is_file() {
        push_unique(&mut languages, "Python");
        let py_cmd = if root.join("uv.lock").is_file() {
            if package_manager.is_none() {
                package_manager = Some("uv".to_string());
            }
            "uv run pytest"
        } else if root.join("poetry.lock").is_file() {
            if package_manager.is_none() {
                package_manager = Some("poetry".to_string());
            }
            "poetry run pytest"
        } else {
            "pytest"
        };
        push_unique_cmd(
            &mut verify_commands,
            "Python 测试",
            py_cmd.to_string(),
            "test",
        );
    }

    // Go
    if root.join("go.mod").is_file() {
        push_unique(&mut languages, "Go");
        if package_manager.is_none() {
            package_manager = Some("go".to_string());
        }
        push_unique_cmd(
            &mut verify_commands,
            "Go 测试",
            "go test ./...".to_string(),
            "test",
        );
    }

    let recommended_verify_command = verify_commands
        .iter()
        .find(|c| c.kind == "test")
        .or_else(|| verify_commands.iter().find(|c| c.kind == "build"))
        .or_else(|| verify_commands.first())
        .map(|c| c.command.clone());

    let mut summary_lines: Vec<String> = Vec::new();
    summary_lines.push(format!("项目名称：{project_name}"));
    if !languages.is_empty() {
        summary_lines.push(format!("语言：{}", languages.join(", ")));
    }
    if !frameworks.is_empty() {
        summary_lines.push(format!("框架：{}", frameworks.join(", ")));
    }
    if let Some(ref pm) = package_manager {
        summary_lines.push(format!("包管理器：{pm}"));
    }
    if !verify_commands.is_empty() {
        let cmds: Vec<String> = verify_commands
            .iter()
            .take(5)
            .map(|c| format!("`{}`", c.command))
            .collect();
        summary_lines.push(format!("可用验证命令：{}", cmds.join("、")));
    }

    WorkspaceProfile {
        workspace_path: trimmed.to_string(),
        project_name,
        languages,
        frameworks,
        package_manager,
        verify_commands,
        recommended_verify_command,
        summary: summary_lines.join("\n"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn detects_rust_tauri_pnpm_workspace() {
        let dir = tempdir().unwrap();
        std::fs::write(
            dir.path().join("Cargo.toml"),
            "[workspace]\nmembers = [\"crates/a\"]\n",
        )
        .unwrap();
        std::fs::create_dir_all(dir.path().join("src-tauri")).unwrap();
        std::fs::write(dir.path().join("src-tauri/tauri.conf.json"), "{}").unwrap();
        std::fs::write(dir.path().join("pnpm-lock.yaml"), "").unwrap();
        std::fs::write(dir.path().join("tsconfig.json"), "{}").unwrap();
        std::fs::write(
            dir.path().join("package.json"),
            r#"{"scripts":{"build":"tsc && vite build","lint":"eslint ."},"dependencies":{"react":"^19"},"devDependencies":{"vite":"^6"}}"#,
        )
        .unwrap();

        let p = inspect_workspace_profile(&dir.path().to_string_lossy());
        assert!(p.languages.contains(&"Rust".to_string()));
        assert!(p.languages.contains(&"TypeScript".to_string()));
        assert!(p.frameworks.contains(&"Tauri".to_string()));
        assert!(p.frameworks.contains(&"React".to_string()));
        assert!(p.frameworks.contains(&"Vite".to_string()));
        assert_eq!(p.package_manager.as_deref(), Some("pnpm"));
        assert_eq!(
            p.recommended_verify_command.as_deref(),
            Some("cargo test --workspace")
        );
        assert!(p.verify_commands.iter().any(|c| c.command == "pnpm build"));
    }

    #[test]
    fn ignores_npm_placeholder_test_and_detects_python_go() {
        let dir_node = tempdir().unwrap();
        std::fs::write(
            dir_node.path().join("package.json"),
            r#"{"scripts":{"test":"echo \"Error: no test specified\" && exit 1","build":"vite build"}}"#,
        )
        .unwrap();
        let p_node = inspect_workspace_profile(&dir_node.path().to_string_lossy());
        assert_eq!(p_node.package_manager.as_deref(), Some("npm"));
        assert!(!p_node.verify_commands.iter().any(|c| c.command == "npm test"));
        assert_eq!(
            p_node.recommended_verify_command.as_deref(),
            Some("npm run build")
        );

        let dir_py = tempdir().unwrap();
        std::fs::write(dir_py.path().join("pyproject.toml"), "[project]\nname='x'\n").unwrap();
        std::fs::write(dir_py.path().join("uv.lock"), "").unwrap();
        let p_py = inspect_workspace_profile(&dir_py.path().to_string_lossy());
        assert_eq!(
            p_py.recommended_verify_command.as_deref(),
            Some("uv run pytest")
        );

        let dir_empty = tempdir().unwrap();
        let p_empty = inspect_workspace_profile(&dir_empty.path().to_string_lossy());
        assert!(p_empty.languages.is_empty());
        assert!(p_empty.recommended_verify_command.is_none());
    }
}
