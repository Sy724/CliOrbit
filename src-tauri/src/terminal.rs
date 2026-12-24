use portable_pty::{native_pty_system, Child, CommandBuilder, MasterPty, PtySize};
use serde::Serialize;
use std::collections::HashMap;
use std::io::{Read, Write};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Emitter};

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TerminalInfo {
    pub id: String,
    pub shell: String,
    pub cwd: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct TerminalOutputEvent {
    id: String,
    data: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct TerminalExitEvent {
    id: String,
    exit_code: i32,
}

struct PtySession {
    master: Box<dyn MasterPty + Send>,
    writer: Box<dyn Write + Send>,
    child: Box<dyn Child + Send + Sync>,
}

pub struct TerminalManager {
    sessions: Arc<Mutex<HashMap<String, PtySession>>>,
}

impl Default for TerminalManager {
    fn default() -> Self {
        Self::new()
    }
}

impl TerminalManager {
    pub fn new() -> Self {
        Self {
            sessions: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    pub fn create(
        &self,
        app: AppHandle,
        id: String,
        cwd: Option<String>,
        cols: u16,
        rows: u16,
    ) -> Result<TerminalInfo, String> {
        let pty_system = native_pty_system();
        let size = PtySize {
            rows: rows.max(4),
            cols: cols.max(10),
            pixel_width: 0,
            pixel_height: 0,
        };

        let pair = pty_system
            .openpty(size)
            .map_err(|e| format!("无法创建终端 PTY: {e}"))?;

        #[cfg(not(windows))]
        let (shell_path, shell_name, shell_args, effective_cwd) = {
            let shell_path = std::env::var("SHELL")
                .ok()
                .filter(|s| !s.trim().is_empty() && PathBuf::from(s).exists())
                .unwrap_or_else(|| "/bin/zsh".to_string());

            let shell_name = PathBuf::from(&shell_path)
                .file_name()
                .and_then(|s| s.to_str())
                .unwrap_or("zsh")
                .to_string();

            let effective_cwd = cwd
                .map(|p| PathBuf::from(p.trim()))
                .filter(|p| p.is_dir())
                .or_else(dirs::home_dir)
                .unwrap_or_else(|| PathBuf::from("/"));

            (shell_path, shell_name, vec!["-l".to_string()], effective_cwd)
        };

        #[cfg(windows)]
        let (shell_path, shell_name, shell_args, effective_cwd) = {
            let path_dirs: Vec<PathBuf> = std::env::var_os("PATH")
                .map(|p| std::env::split_paths(&p).collect())
                .unwrap_or_default();

            let pwsh_path = session_hub_core::resolve_executable("pwsh", &path_dirs).or_else(|| {
                std::env::var_os("ProgramFiles")
                    .map(|pf| PathBuf::from(pf).join(r"PowerShell\7\pwsh.exe"))
                    .filter(|p| p.is_file())
            });

            let (shell_path, shell_args) = if let Some(pwsh) = pwsh_path {
                (pwsh.to_string_lossy().to_string(), vec!["-NoLogo".to_string()])
            } else if let Some(ps) = session_hub_core::resolve_executable("powershell", &path_dirs) {
                (ps.to_string_lossy().to_string(), vec!["-NoLogo".to_string()])
            } else {
                let comspec = std::env::var("COMSPEC")
                    .ok()
                    .filter(|s| !s.trim().is_empty() && PathBuf::from(s).is_file())
                    .unwrap_or_else(|| r"C:\Windows\System32\cmd.exe".to_string());
                (comspec, Vec::new())
            };

            let shell_name = PathBuf::from(&shell_path)
                .file_stem()
                .and_then(|s| s.to_str())
                .unwrap_or("powershell")
                .to_string();

            let effective_cwd = cwd
                .map(|p| PathBuf::from(p.trim()))
                .filter(|p| p.is_dir())
                .or_else(dirs::home_dir)
                .unwrap_or_else(|| PathBuf::from(r"C:\"));

            (shell_path, shell_name, shell_args, effective_cwd)
        };

        let mut cmd = CommandBuilder::new(&shell_path);
        for arg in &shell_args {
            cmd.arg(arg);
        }
        cmd.cwd(&effective_cwd);
        cmd.env("TERM", "xterm-256color");
        cmd.env("COLORTERM", "truecolor");
        cmd.env("TERM_PROGRAM", "CliOrbit");
        #[cfg(not(windows))]
        if std::env::var("LANG").is_err() {
            cmd.env("LANG", "en_US.UTF-8");
        }

        let child = pair
            .slave
            .spawn_command(cmd)
            .map_err(|e| format!("启动终端 Shell 失败: {e}"))?;
        // Drop slave side in parent so EOF propagates cleanly when child exits
        drop(pair.slave);

        let mut reader = pair
            .master
            .try_clone_reader()
            .map_err(|e| format!("无法监听终端输出: {e}"))?;
        let writer = pair
            .master
            .take_writer()
            .map_err(|e| format!("无法获取终端输入流: {e}"))?;

        let info = TerminalInfo {
            id: id.clone(),
            shell: shell_name,
            cwd: effective_cwd.to_string_lossy().to_string(),
        };

        {
            let mut guard = self.sessions.lock().expect("terminal mutex poisoned");
            if let Some(mut old) = guard.remove(&id) {
                let _ = old.child.kill();
            }
            guard.insert(
                id.clone(),
                PtySession {
                    master: pair.master,
                    writer,
                    child,
                },
            );
        }

        let sessions_ref = self.sessions.clone();
        let term_id = id.clone();
        std::thread::Builder::new()
            .name(format!("pty-reader-{term_id}"))
            .spawn(move || {
                let mut buf = [0u8; 4096];
                let mut pending: Vec<u8> = Vec::new();
                loop {
                    match reader.read(&mut buf) {
                        Ok(0) => break,
                        Ok(n) => {
                            pending.extend_from_slice(&buf[..n]);
                            let out = drain_valid_utf8(&mut pending);
                            if !out.is_empty() {
                                let _ = app.emit(
                                    "terminal-output",
                                    TerminalOutputEvent {
                                        id: term_id.clone(),
                                        data: out,
                                    },
                                );
                            }
                        }
                        Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
                        Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                            std::thread::sleep(std::time::Duration::from_millis(10));
                            continue;
                        }
                        Err(_) => break,
                    }
                }
                if !pending.is_empty() {
                    let tail = String::from_utf8_lossy(&pending).to_string();
                    let _ = app.emit(
                        "terminal-output",
                        TerminalOutputEvent {
                            id: term_id.clone(),
                            data: tail,
                        },
                    );
                }

                let exit_code = {
                    let mut guard = sessions_ref.lock().expect("terminal mutex poisoned");
                    if let Some(mut sess) = guard.remove(&term_id) {
                        match sess.child.try_wait() {
                            Ok(Some(status)) => status.exit_code() as i32,
                            Ok(None) => sess
                                .child
                                .wait()
                                .map(|s| s.exit_code() as i32)
                                .unwrap_or(0),
                            Err(_) => 0,
                        }
                    } else {
                        0
                    }
                };

                let _ = app.emit(
                    "terminal-exit",
                    TerminalExitEvent {
                        id: term_id,
                        exit_code,
                    },
                );
            })
            .map_err(|e| format!("无法启动终端读取线程: {e}"))?;

        Ok(info)
    }

    pub fn write(&self, id: &str, data: &str) -> Result<(), String> {
        let mut guard = self.sessions.lock().expect("terminal mutex poisoned");
        let sess = guard
            .get_mut(id)
            .ok_or_else(|| format!("终端会话不存在或已关闭: {id}"))?;
        sess.writer
            .write_all(data.as_bytes())
            .map_err(|e| format!("写入终端失败: {e}"))?;
        let _ = sess.writer.flush();
        Ok(())
    }

    pub fn resize(&self, id: &str, cols: u16, rows: u16) -> Result<(), String> {
        let guard = self.sessions.lock().expect("terminal mutex poisoned");
        let Some(sess) = guard.get(id) else {
            return Ok(());
        };
        sess.master
            .resize(PtySize {
                rows: rows.max(4),
                cols: cols.max(10),
                pixel_width: 0,
                pixel_height: 0,
            })
            .map_err(|e| format!("调整终端尺寸失败: {e}"))?;
        Ok(())
    }

    pub fn close(&self, id: &str) -> Result<(), String> {
        let removed = {
            let mut guard = self.sessions.lock().expect("terminal mutex poisoned");
            guard.remove(id)
        };
        if let Some(mut sess) = removed {
            let _ = sess.child.kill();
            // Drop writer and master outside the lock so ConPTY EOF unblocks the reader cleanly
            drop(sess);
        }
        Ok(())
    }

    pub fn close_all(&self) {
        let drained: Vec<PtySession> = {
            let mut guard = self.sessions.lock().expect("terminal mutex poisoned");
            guard.drain().map(|(_, sess)| sess).collect()
        };
        for mut sess in drained {
            let _ = sess.child.kill();
            drop(sess);
        }
    }
}

/// Extract valid UTF-8 chunks from `pending`, preserving any incomplete multi-byte
/// UTF-8 sequence at the tail for the next PTY read.
fn drain_valid_utf8(pending: &mut Vec<u8>) -> String {
    let mut out = String::new();
    let mut idx = 0;
    while idx < pending.len() {
        match std::str::from_utf8(&pending[idx..]) {
            Ok(valid) => {
                out.push_str(valid);
                idx = pending.len();
                break;
            }
            Err(err) => {
                let valid_len = err.valid_up_to();
                if valid_len > 0 {
                    if let Ok(s) = std::str::from_utf8(&pending[idx..idx + valid_len]) {
                        out.push_str(s);
                    }
                    idx += valid_len;
                }
                if let Some(invalid_len) = err.error_len() {
                    out.push('\u{FFFD}');
                    idx += invalid_len;
                } else {
                    // Incomplete multi-byte sequence at tail: keep for next read
                    break;
                }
            }
        }
    }
    if idx > 0 {
        pending.drain(..idx);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::drain_valid_utf8;

    #[test]
    fn handles_split_multibyte_utf8_cleanly() {
        // "中文" in UTF-8 is [0xE4, 0xB8, 0xAD, 0xE6, 0x96, 0x87]
        let bytes = "hello 中文!".as_bytes();
        let mut pending = bytes[..8].to_vec(); // splits inside '中' (2 of 3 bytes)
        let part1 = drain_valid_utf8(&mut pending);
        assert_eq!(part1, "hello ");
        assert_eq!(pending.len(), 2);

        pending.extend_from_slice(&bytes[8..]);
        let part2 = drain_valid_utf8(&mut pending);
        assert_eq!(part2, "中文!");
        assert!(pending.is_empty());
    }
}
