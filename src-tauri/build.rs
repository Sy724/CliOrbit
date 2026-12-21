use std::path::Path;
use std::process::Command;
use std::time::{SystemTime, UNIX_EPOCH};

fn run_git(args: &[&str]) -> Option<String> {
    let out = Command::new("git").args(args).output().ok()?;
    if !out.status.success() {
        return None;
    }
    let s = String::from_utf8(out.stdout).ok()?.trim().to_string();
    if s.is_empty() {
        None
    } else {
        Some(s)
    }
}

fn main() {
    // Re-run build script when git HEAD or the pointed branch ref changes
    let git_head = Path::new("../.git/HEAD");
    if git_head.exists() {
        println!("cargo:rerun-if-changed=../.git/HEAD");
        if let Ok(head_content) = std::fs::read_to_string(git_head) {
            if let Some(ref_path) = head_content.trim().strip_prefix("ref: ") {
                let full_ref = Path::new("../.git").join(ref_path);
                if full_ref.exists() {
                    println!("cargo:rerun-if-changed={}", full_ref.display());
                }
            }
        }
    }

    let git_sha = run_git(&["rev-parse", "HEAD"]).unwrap_or_else(|| "unknown".to_string());
    let git_short_sha = if git_sha.len() >= 7 && git_sha != "unknown" {
        git_sha[..7].to_string()
    } else {
        git_sha.clone()
    };
    let git_branch = run_git(&["rev-parse", "--abbrev-ref", "HEAD"])
        .filter(|b| b != "HEAD")
        .unwrap_or_else(|| "main".to_string());

    let build_ts = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs().to_string())
        .unwrap_or_else(|_| "0".to_string());

    println!("cargo:rustc-env=CLIORBIT_GIT_SHA={git_sha}");
    println!("cargo:rustc-env=CLIORBIT_GIT_SHORT_SHA={git_short_sha}");
    println!("cargo:rustc-env=CLIORBIT_GIT_BRANCH={git_branch}");
    println!("cargo:rustc-env=CLIORBIT_BUILD_TS={build_ts}");

    tauri_build::build()
}
