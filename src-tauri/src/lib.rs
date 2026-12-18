mod export;
mod git;
mod macos;
mod tray;
mod watcher;

use git::GitStatusReport;
use macos::{DirEntryItem, FilePreview};
use session_hub_adapters::{adapter_for, default_adapters};
use session_hub_core::{
    discover_all_clis, invalidate_path_cache, CliAdapter, CliScanResult, CliSource, DetectedCli,
    SessionDetail, SessionQuery, SessionSummary, SyncReport, TokenStatsReport, WorkspaceStat,
};
use session_hub_indexer::SessionIndex;
use session_hub_runner::{
    agy_cli_has_trajectory, build_handoff_draft, discover_models_for_source, extract_touched_files,
    ChatManager, ChatRequest, ChatStreamEvent, CliModelOption, HandoffDraft,
};
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Emitter, Manager, State, WindowEvent};

pub struct AppState {
    pub index: Arc<SessionIndex>,
    pub adapters: Vec<Arc<dyn CliAdapter>>,
    pub last_clis: Arc<Mutex<Vec<DetectedCli>>>,
    pub chat_manager: Arc<ChatManager>,
    pub close_to_tray: Arc<AtomicBool>,
}

#[tauri::command]
async fn detect_clis(
    state: State<'_, AppState>,
    force_refresh: Option<bool>,
) -> Result<CliScanResult, String> {
    if force_refresh == Some(true) {
        invalidate_path_cache().await;
    }
    let counts = state
        .index
        .counts_by_source()
        .map_err(|e| e.to_string())?;
    let scan = discover_all_clis(&counts).await;
    {
        let mut guard = state.last_clis.lock().expect("cli snapshot mutex poisoned");
        *guard = scan.clis.clone();
    }
    Ok(scan)
}

#[tauri::command]
async fn sync_sessions(state: State<'_, AppState>) -> Result<SyncReport, String> {
    let index = state.index.clone();
    let adapters = state.adapters.clone();
    tokio::task::spawn_blocking(move || index.sync_all(&adapters))
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn list_sessions(
    state: State<'_, AppState>,
    query: SessionQuery,
) -> Result<Vec<SessionSummary>, String> {
    let index = state.index.clone();
    tokio::task::spawn_blocking(move || index.query_sessions(&query))
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn toggle_pin_session(state: State<'_, AppState>, id: String) -> Result<bool, String> {
    let index = state.index.clone();
    tokio::task::spawn_blocking(move || index.toggle_pin(&id))
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn list_workspaces(
    state: State<'_, AppState>,
    source: Option<CliSource>,
) -> Result<Vec<WorkspaceStat>, String> {
    let index = state.index.clone();
    tokio::task::spawn_blocking(move || index.list_workspaces(source))
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn get_session_detail(
    state: State<'_, AppState>,
    id: String,
) -> Result<SessionDetail, String> {
    let index = state.index.clone();
    tokio::task::spawn_blocking(move || load_detail(&index, &id))
        .await
        .map_err(|e| e.to_string())?
}

fn load_detail(index: &SessionIndex, id: &str) -> Result<SessionDetail, String> {
    let summary = index
        .get_session(id)
        .map_err(|e| e.to_string())?
        .ok_or_else(|| format!("Session not found: {id}"))?;
    let adapter = adapter_for(summary.source);
    let messages = adapter
        .parse_messages(Path::new(&summary.file_path))
        .map_err(|e| e.to_string())?;
    let resume_command =
        adapter.resume_command(&summary.native_id, summary.workspace_path.as_deref());
    let touched_files = extract_touched_files(&messages, summary.workspace_path.as_deref());
    Ok(SessionDetail {
        summary,
        messages,
        resume_command,
        touched_files,
    })
}

#[tauri::command]
async fn build_handoff_prompt(
    state: State<'_, AppState>,
    id: String,
) -> Result<HandoffDraft, String> {
    let index = state.index.clone();
    tokio::task::spawn_blocking(move || {
        let detail = load_detail(&index, &id)?;
        Ok(build_handoff_draft(&detail))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn get_token_stats(
    state: State<'_, AppState>,
    days: Option<u32>,
) -> Result<TokenStatsReport, String> {
    let index = state.index.clone();
    tokio::task::spawn_blocking(move || index.compute_token_stats(days))
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn export_session_markdown(
    state: State<'_, AppState>,
    id: String,
    include_thinking: bool,
    include_tools: bool,
) -> Result<String, String> {
    let index = state.index.clone();
    tokio::task::spawn_blocking(move || {
        let detail = load_detail(&index, &id)?;
        let md = export::render_session_markdown(&detail, include_thinking, include_tools);
        let path = export::save_markdown_to_downloads(&detail.summary.title, &md)
            .map_err(|e| e.to_string())?;
        Ok(path.to_string_lossy().to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn list_cli_models(
    state: State<'_, AppState>,
    source: CliSource,
) -> Result<Vec<CliModelOption>, String> {
    let observed = state
        .index
        .distinct_models_for_source(source)
        .unwrap_or_default();
    Ok(discover_models_for_source(source, observed).await)
}

#[tauri::command]
async fn send_chat_message(
    app: AppHandle,
    state: State<'_, AppState>,
    mut request: ChatRequest,
) -> Result<(), String> {
    if request.prompt.trim().is_empty() {
        return Err("消息内容不能为空".into());
    }

    let chat_manager = state.chat_manager.clone();
    let index = state.index.clone();
    let adapters = state.adapters.clone();
    let run_id = request.run_id.clone();

    tauri::async_runtime::spawn(async move {
        // Antigravity Desktop App sessions live in `~/.gemini/antigravity`, whereas
        // `agy --resume <id>` only resolves trajectories in `~/.gemini/antigravity-cli`.
        // If the target trajectory isn't in `antigravity-cli`, seamlessly carry over the
        // conversation context into a fresh native `agy` CLI session instead of failing
        // with `not_found: trajectory not found`.
        if request.source == CliSource::Agy {
            if let Some(native_id) = request.native_session_id.clone() {
                if !native_id.trim().is_empty() && !agy_cli_has_trajectory(&native_id) {
                    let full_id = format!("agy:{native_id}");
                    let idx_for_handoff = index.clone();
                    let handoff_opt = tokio::task::spawn_blocking(move || {
                        load_detail(&idx_for_handoff, &full_id)
                            .ok()
                            .map(|d| build_handoff_draft(&d))
                    })
                    .await
                    .ok()
                    .flatten();

                    if let Some(draft) = handoff_opt {
                        request.prompt = format!(
                            "{}\n\n---\n\n请基于以上历史对话上下文，直接处理以下最新消息：\n{}",
                            draft.prompt,
                            request.prompt.trim()
                        );
                    }
                    request.native_session_id = None;

                    let _ = app.emit(
                        "chat-stream",
                        &ChatStreamEvent::ToolActivity {
                            run_id: run_id.clone(),
                            name: "会话续接".to_string(),
                            detail: "该会话源自 Antigravity 桌面端，已自动携带上下文在 agy CLI 中新建可续聊会话".to_string(),
                        },
                    );
                }
            }
        }

        let app_emit = app.clone();
        let res = chat_manager
            .run_turn(request, move |ev| {
                let _ = app_emit.emit("chat-stream", &ev);
            })
            .await;

        if let Err(err) = res {
            let _ = app.emit(
                "chat-stream",
                &ChatStreamEvent::Completed {
                    run_id,
                    exit_code: -1,
                    native_session_id: None,
                    session_id: None,
                    error: Some(err.to_string()),
                },
            );
            return;
        }

        if let Ok(Ok(report)) =
            tokio::task::spawn_blocking(move || index.sync_all(&adapters)).await
        {
            let _ = app.emit("sessions-updated", &report);
        }
    });

    Ok(())
}

#[tauri::command]
async fn cancel_chat(state: State<'_, AppState>, run_id: String) -> Result<bool, String> {
    Ok(state.chat_manager.cancel(&run_id))
}

#[tauri::command]
fn get_home_dir() -> String {
    dirs::home_dir()
        .map(|p| p.to_string_lossy().to_string())
        .unwrap_or_else(|| "/".to_string())
}

#[tauri::command]
async fn pick_directory() -> Result<Option<String>, String> {
    tokio::task::spawn_blocking(macos::pick_directory)
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn send_notification(title: String, body: String) -> Result<(), String> {
    tokio::task::spawn_blocking(move || macos::send_notification(&title, &body))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn open_in_terminal(
    command: String,
    terminal_app: Option<String>,
) -> Result<(), String> {
    tokio::task::spawn_blocking(move || {
        macos::open_in_terminal(&command, terminal_app.as_deref())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn reveal_in_finder(path: String) -> Result<(), String> {
    tokio::task::spawn_blocking(move || macos::reveal_in_finder(&path))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn open_in_editor(path: String, editor: Option<String>) -> Result<(), String> {
    tokio::task::spawn_blocking(move || macos::open_in_editor(&path, editor.as_deref()))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn read_file_preview(path: String) -> Result<FilePreview, String> {
    tokio::task::spawn_blocking(move || macos::read_file_preview(&path))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn list_directory(path: String) -> Result<Vec<DirEntryItem>, String> {
    tokio::task::spawn_blocking(move || macos::list_directory(&path))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn open_external_url(url: String) -> Result<(), String> {
    tokio::task::spawn_blocking(move || macos::open_external_url(&url))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
fn get_autostart() -> bool {
    macos::is_autostart_enabled()
}

#[tauri::command]
fn set_autostart(enabled: bool) -> Result<bool, String> {
    macos::set_autostart(enabled)
}

#[tauri::command]
async fn git_status(workspace_path: String) -> Result<GitStatusReport, String> {
    tokio::task::spawn_blocking(move || git::git_status(&workspace_path))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn git_diff_file(
    workspace_path: String,
    file_path: String,
    is_untracked: bool,
) -> Result<String, String> {
    tokio::task::spawn_blocking(move || {
        git::git_diff_file(&workspace_path, &file_path, is_untracked)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn git_commit(
    workspace_path: String,
    message: String,
    stage_all: bool,
) -> Result<String, String> {
    tokio::task::spawn_blocking(move || git::git_commit(&workspace_path, &message, stage_all))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn git_pull(workspace_path: String) -> Result<String, String> {
    tokio::task::spawn_blocking(move || git::git_pull(&workspace_path))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn git_push(workspace_path: String) -> Result<String, String> {
    tokio::task::spawn_blocking(move || git::git_push(&workspace_path))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn git_checkout_branch(
    workspace_path: String,
    branch: String,
    create_new: bool,
) -> Result<String, String> {
    tokio::task::spawn_blocking(move || {
        git::git_checkout_branch(&workspace_path, &branch, create_new)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
fn update_tray_status(
    app: AppHandle,
    running_count: usize,
    today_tokens: u64,
    today_cost_usd: f64,
    locale: Option<String>,
) {
    tray::update_tray_status(
        &app,
        running_count,
        today_tokens,
        today_cost_usd,
        locale.as_deref().unwrap_or("zh"),
    );
}

#[tauri::command]
fn set_close_to_tray(state: State<'_, AppState>, enabled: bool) {
    state.close_to_tray.store(enabled, Ordering::Relaxed);
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let index = Arc::new(
        SessionIndex::open_default().expect("Failed to initialize SQLite session index"),
    );
    let adapters = default_adapters();
    let last_clis = Arc::new(Mutex::new(Vec::new()));
    let chat_manager = Arc::new(ChatManager::new());
    let close_to_tray = Arc::new(AtomicBool::new(true));

    let watcher_index = index.clone();
    let watcher_adapters = adapters.clone();
    let watcher_clis = last_clis.clone();
    let close_flag_win = close_to_tray.clone();
    let exit_chat_manager = chat_manager.clone();

    tauri::Builder::default()
        .manage(AppState {
            index,
            adapters,
            last_clis,
            chat_manager,
            close_to_tray,
        })
        .setup(move |app| {
            let today = watcher_index.compute_token_stats(Some(1)).ok();
            let init_tokens = today.as_ref().map(|t| t.total_tokens).unwrap_or(0);
            let init_cost = today.as_ref().map(|t| t.estimated_cost_usd).unwrap_or(0.0);
            let _ = tray::setup_tray(app.handle(), init_tokens, init_cost);
            let guard = watcher::start_watchers(
                app.handle().clone(),
                watcher_index,
                watcher_adapters,
                watcher_clis,
            );
            app.manage(guard);
            Ok(())
        })
        .on_window_event(move |window, event| match event {
            WindowEvent::CloseRequested { api, .. } => {
                if close_flag_win.load(Ordering::Relaxed) {
                    api.prevent_close();
                    let _ = window.hide();
                } else {
                    exit_chat_manager.cancel_all();
                }
            }
            WindowEvent::Destroyed => {
                exit_chat_manager.cancel_all();
            }
            _ => {}
        })
        .invoke_handler(tauri::generate_handler![
            detect_clis,
            sync_sessions,
            list_sessions,
            toggle_pin_session,
            list_workspaces,
            get_session_detail,
            build_handoff_prompt,
            get_token_stats,
            export_session_markdown,
            list_cli_models,
            send_chat_message,
            cancel_chat,
            get_home_dir,
            pick_directory,
            send_notification,
            open_in_terminal,
            reveal_in_finder,
            open_in_editor,
            read_file_preview,
            list_directory,
            open_external_url,
            get_autostart,
            set_autostart,
            git_status,
            git_diff_file,
            git_commit,
            git_pull,
            git_push,
            git_checkout_branch,
            update_tray_status,
            set_close_to_tray,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
