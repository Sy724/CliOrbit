mod export;
mod git;
mod platform;
mod terminal;
mod tray;
mod updater;
mod watcher;
mod workflow_runner;

use git::{
    GitScopeFilesReport, GitStatusReport, WorkflowDeliveryAction, WorktreeDeliveryResult,
    WorktreeMergeResult, WorktreeMergeStrategy, WorktreeStatusReport,
};
use platform::{DirEntryItem, FilePreview, SearchFileItem};
use terminal::{TerminalInfo, TerminalManager};
use updater::{AppVersionInfo, UpdateCheckResult, UpdaterManager};
use workflow_runner::{GeneratedCommitMessage, WorkflowManager};
use session_hub_workflow::{
    inspect_workspace_profile as profile_workspace,
    recommend_workflow_plan_with_tier as build_workflow_recommendation, HumanAction,
    WorkflowCostTier, WorkflowRecommendation, WorkflowRun, WorkflowRunDetail, WorkflowRunSummary,
    WorkflowStage, WorkflowTemplate, WorkspaceProfile,
};
use session_hub_adapters::{
    adapter_for, default_adapters, is_codex_thread_active_and_visible, lookup_codex_rollout_path,
    promote_codex_exec_thread_to_interactive, supersede_codex_fork_parent,
};
use session_hub_core::{
    clear_cli_version_cache, discover_all_clis, estimate_cost_usd, invalidate_path_cache,
    load_cached_cli_scan, CliAdapter, CliScanResult, CliSource, ContentBlock, DetectedCli,
    MessageRole, SessionDetail, SessionMessage, SessionQuery, SessionSummary, SyncReport,
    TokenStatsReport, WorkspaceStat,
};
use session_hub_indexer::SessionIndex;
use session_hub_runner::{
    agy_cli_has_trajectory, archive_codex_thread_via_cli, build_ai_handoff_synthesis_prompt,
    build_handoff_draft, build_handoff_draft_with_transcript, build_rewrite_context,
    can_use_codex_remote_resume, check_workspace_trust as check_cli_workspace_trust,
    codex_app_server_remote_addr, codex_thread_has_active_writer, discover_models_for_source,
    extract_touched_files, grant_workspace_trust as grant_cli_workspace_trust,
    wrap_ai_handoff_result, ChatInteractionResponse, ChatManager, ChatRequest, ChatStreamEvent,
    CliModelOption, HandoffDraft, WorkspaceTrustStatus,
};
use std::collections::HashMap;
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicI32, Ordering};
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Emitter, Manager, State, WindowEvent};
use tauri_plugin_notification::NotificationExt;

pub struct AppState {
    pub index: Arc<SessionIndex>,
    pub adapters: Vec<Arc<dyn CliAdapter>>,
    pub last_clis: Arc<Mutex<Vec<DetectedCli>>>,
    pub chat_manager: Arc<ChatManager>,
    pub workflow_manager: Arc<WorkflowManager>,
    pub terminal_manager: Arc<TerminalManager>,
    pub updater_manager: Arc<UpdaterManager>,
    pub close_to_tray: Arc<AtomicBool>,
    pub notification_sessions: Arc<Mutex<HashMap<i32, String>>>,
    pub next_notification_id: Arc<AtomicI32>,
}

#[tauri::command]
async fn detect_clis(
    app: AppHandle,
    state: State<'_, AppState>,
    force_refresh: Option<bool>,
) -> Result<CliScanResult, String> {
    let counts = state.index.counts_by_source().unwrap_or_default();

    if force_refresh != Some(true) {
        {
            let mut guard = state.last_clis.lock().expect("cli snapshot mutex poisoned");
            if !guard.is_empty() && guard.iter().any(|c| c.installed) {
                for cli in guard.iter_mut() {
                    cli.session_count = cli
                        .source
                        .and_then(|s| counts.get(&s).copied())
                        .unwrap_or(0);
                }
                return Ok(CliScanResult {
                    clis: guard.clone(),
                    scanned_at: chrono::Utc::now().timestamp_millis(),
                });
            }
        }

        // Cold start fast-path: return persisted CLI scan immediately and revalidate in background
        if let Some(cached) = load_cached_cli_scan(&counts) {
            {
                let mut guard = state.last_clis.lock().expect("cli snapshot mutex poisoned");
                *guard = cached.clis.clone();
            }
            let cached_clis = cached.clis.clone();
            let last_clis = state.last_clis.clone();
            let index = state.index.clone();
            tauri::async_runtime::spawn(async move {
                let latest_counts = index.counts_by_source().unwrap_or_default();
                let fresh = discover_all_clis(&latest_counts).await;
                let changed = {
                    let mut guard = last_clis.lock().expect("cli snapshot mutex poisoned");
                    let diff = *guard != fresh.clis;
                    if diff || *guard == cached_clis {
                        *guard = fresh.clis.clone();
                    }
                    diff
                };
                if changed {
                    let _ = app.emit("clis-updated", &fresh);
                }
            });
            return Ok(cached);
        }
    } else {
        invalidate_path_cache().await;
        clear_cli_version_cache();
    }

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
async fn toggle_archive_session(state: State<'_, AppState>, id: String) -> Result<bool, String> {
    let index = state.index.clone();
    tokio::task::spawn_blocking(move || index.toggle_archive(&id))
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn delete_archived_session(state: State<'_, AppState>, id: String) -> Result<(), String> {
    let index = state.index.clone();
    let adapters = state.adapters.clone();
    tokio::task::spawn_blocking(move || index.delete_archived_session(&id, &adapters))
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn get_archived_count(state: State<'_, AppState>) -> Result<usize, String> {
    let index = state.index.clone();
    tokio::task::spawn_blocking(move || index.archived_count())
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn list_workspaces(
    state: State<'_, AppState>,
    source: Option<CliSource>,
    archived_only: Option<bool>,
) -> Result<Vec<WorkspaceStat>, String> {
    let index = state.index.clone();
    let only_archived = archived_only.unwrap_or(false);
    tokio::task::spawn_blocking(move || index.list_workspaces(source, only_archived))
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

fn extract_user_texts(messages: &[SessionMessage]) -> Vec<String> {
    messages
        .iter()
        .filter(|m| m.role == MessageRole::User)
        .filter_map(|m| {
            let text = m
                .blocks
                .iter()
                .filter_map(|b| match b {
                    ContentBlock::Text { text } => Some(text.trim()),
                    _ => None,
                })
                .filter(|s| !s.is_empty())
                .collect::<Vec<_>>()
                .join("\n");
            if text.is_empty() {
                None
            } else {
                Some(text)
            }
        })
        .collect()
}

fn merge_continuation_messages(
    mut origin_msgs: Vec<SessionMessage>,
    mut cont_msgs: Vec<SessionMessage>,
    force_append: bool,
) -> Vec<SessionMessage> {
    if cont_msgs.is_empty() {
        return origin_msgs;
    }
    if origin_msgs.is_empty() {
        return cont_msgs;
    }
    if force_append {
        for m in &mut cont_msgs {
            m.id = format!("cont-{}", m.id);
        }
        origin_msgs.extend(cont_msgs);
        return origin_msgs;
    }

    let origin_users = extract_user_texts(&origin_msgs);
    let cont_users = extract_user_texts(&cont_msgs);
    let is_full_superset = !origin_users.is_empty()
        && (cont_users.starts_with(&origin_users)
            || (cont_users.first() == origin_users.first()
                && cont_msgs.len() >= origin_msgs.len()));

    if is_full_superset {
        cont_msgs
    } else {
        for m in &mut cont_msgs {
            m.id = format!("cont-{}", m.id);
        }
        origin_msgs.extend(cont_msgs);
        origin_msgs
    }
}

fn load_detail(index: &SessionIndex, id: &str) -> Result<SessionDetail, String> {
    let summary = index
        .get_session(id)
        .map_err(|e| e.to_string())?
        .ok_or_else(|| format!("Session not found: {id}"))?;
    let adapter = adapter_for(summary.source);
    let mut messages = adapter
        .parse_messages(Path::new(&summary.file_path))
        .map_err(|e| e.to_string())?;

    let mut resume_native_id = summary.native_id.clone();

    // If this session has a linked CLI continuation:
    // - Antigravity Desktop -> agy CLI: continuation contains only new turns, so append them.
    // - Other sources: replace only when the continuation is a full-history superset; otherwise
    //   append so earlier turns from the origin session are never lost.
    if let Ok(Some((_target_sid, target_native_id, target_file_opt))) =
        index.get_continuation(id)
    {
        let rewrite_prefix_opt = index.get_continuation_prefix(id).ok().flatten();
        let target_path = target_file_opt.or_else(|| match summary.source {
            CliSource::Agy => dirs::home_dir().map(|h| {
                h.join(".gemini/antigravity-cli/brain")
                    .join(&target_native_id)
                    .join(".system_generated/logs/transcript.jsonl")
                    .to_string_lossy()
                    .to_string()
            }),
            CliSource::Codex => lookup_codex_rollout_path(&target_native_id),
            CliSource::Claude => None,
        });
        if let Some(ref tp) = target_path {
            let p = Path::new(tp);
            if p.is_file() {
                if let Ok(cont_msgs) = adapter.parse_messages(p) {
                    if let Some(prefix_json) = rewrite_prefix_opt {
                        let mut combined: Vec<SessionMessage> =
                            serde_json::from_str(&prefix_json).unwrap_or_default();
                        for (idx, mut m) in cont_msgs.into_iter().enumerate() {
                            m.id = format!("rw-{idx}-{}", m.id);
                            combined.push(m);
                        }
                        messages = combined;
                    } else {
                        let norm_origin = summary.file_path.replace('\\', "/");
                        let norm_target = tp.replace('\\', "/");
                        let is_agy_desktop_to_cli = summary.source == CliSource::Agy
                            && norm_origin.contains("/.gemini/antigravity/")
                            && norm_target.contains("/.gemini/antigravity-cli/");
                        messages =
                            merge_continuation_messages(messages, cont_msgs, is_agy_desktop_to_cli);
                    }
                }
            }
        }
        resume_native_id = target_native_id;
    }

    let resume_command =
        adapter.resume_command(&resume_native_id, summary.workspace_path.as_deref());
    let touched_files = extract_touched_files(&messages, summary.workspace_path.as_deref());
    let fallback_model = summary.models.first().map(String::as_str);
    let mut has_msg_usage = false;
    let mut estimated_cost_usd = 0.0_f64;
    for m in &messages {
        if let Some(ref u) = m.usage {
            if u.total_tokens() > 0 {
                has_msg_usage = true;
                estimated_cost_usd +=
                    estimate_cost_usd(m.model.as_deref().or(fallback_model), u);
            }
        }
    }
    if !has_msg_usage && summary.usage.total_tokens() > 0 {
        estimated_cost_usd = estimate_cost_usd(fallback_model, &summary.usage);
    }
    Ok(SessionDetail {
        summary,
        messages,
        resume_command,
        touched_files,
        estimated_cost_usd,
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
        let markdown = export::render_session_markdown(&detail, false, true);
        let stem = format!("session-{}", detail.summary.native_id);
        let transcript_path = platform::save_handoff_file(&stem, &markdown).ok();
        Ok(build_handoff_draft_with_transcript(
            &detail,
            transcript_path.as_deref(),
        ))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn ai_summarize_handoff(
    state: State<'_, AppState>,
    id: String,
    preferred_source: Option<CliSource>,
    locale: Option<String>,
) -> Result<HandoffDraft, String> {
    let index = state.index.clone();
    let chat_manager = state.chat_manager.clone();
    let last_clis = state.last_clis.clone();
    let locale_val = locale.unwrap_or_else(|| "zh".to_string());

    let (detail, transcript_path) = tokio::task::spawn_blocking(move || -> Result<_, String> {
        let detail = load_detail(&index, &id)?;
        let markdown = export::render_session_markdown(&detail, false, true);
        let stem = format!("session-{}", detail.summary.native_id);
        let tp = platform::save_handoff_file(&stem, &markdown).ok();
        Ok((detail, tp))
    })
    .await
    .map_err(|e| e.to_string())??;

    let installed: Vec<CliSource> = last_clis
        .lock()
        .ok()
        .map(|list| {
            list.iter()
                .filter(|c| c.installed)
                .filter_map(|c| c.source)
                .collect()
        })
        .unwrap_or_default();

    let source = match preferred_source {
        Some(s) if installed.is_empty() || installed.contains(&s) => s,
        _ => [CliSource::Codex, CliSource::Claude, CliSource::Agy]
            .into_iter()
            .find(|s| installed.contains(s))
            .unwrap_or(detail.summary.source),
    };

    let synthesis_prompt = build_ai_handoff_synthesis_prompt(
        &detail,
        transcript_path.as_deref(),
        &locale_val,
    );
    let run_id = format!("handoff-ai-{}", chrono::Utc::now().timestamp_millis());
    let req = ChatRequest {
        run_id: run_id.clone(),
        source,
        native_session_id: None,
        workspace_path: detail
            .summary
            .workspace_path
            .clone()
            .filter(|w| std::path::Path::new(w).is_dir()),
        model: None,
        execution_mode: session_hub_core::ExecutionMode::Plan,
        reasoning_effort: session_hub_core::ReasoningEffort::Low,
        fork_session: false,
        codex_remote_addr: None,
        max_turns: Some(1),
        rewrite_from_message_index: None,
        attachments: Vec::new(),
        interactive_control: false,
        prompt: synthesis_prompt,
    };

    let text_buf = Arc::new(Mutex::new(String::new()));
    let err_buf = Arc::new(Mutex::new(None::<String>));
    let t_cb = text_buf.clone();
    let e_cb = err_buf.clone();

    let run_fut = chat_manager.run_turn(req, move |ev| match ev {
        ChatStreamEvent::TextDelta { text, .. } => {
            if let Ok(mut g) = t_cb.lock() {
                g.push_str(&text);
            }
        }
        ChatStreamEvent::TextReplace { text, .. } => {
            if let Ok(mut g) = t_cb.lock() {
                *g = text;
            }
        }
        ChatStreamEvent::Completed { error, .. } => {
            if let Ok(mut g) = e_cb.lock() {
                *g = error;
            }
        }
        _ => {}
    });

    match tokio::time::timeout(std::time::Duration::from_secs(75), run_fut).await {
        Ok(Ok(_)) => {}
        Ok(Err(e)) => return Err(e.to_string()),
        Err(_) => {
            let _ = chat_manager.cancel(&run_id);
            return Err("AI 语义提炼超时（75s）".to_string());
        }
    }

    let summary = text_buf.lock().map(|g| g.trim().to_string()).unwrap_or_default();
    if summary.is_empty() {
        let err = err_buf
            .lock()
            .ok()
            .and_then(|g| g.clone())
            .unwrap_or_else(|| "AI 未返回有效摘要内容".to_string());
        return Err(err);
    }

    let mut draft = build_handoff_draft_with_transcript(&detail, transcript_path.as_deref());
    draft.prompt = wrap_ai_handoff_result(
        &detail,
        &summary,
        transcript_path.as_deref(),
        &locale_val,
    );
    Ok(draft)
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
fn respond_chat_interaction(
    state: State<'_, AppState>,
    response: ChatInteractionResponse,
) -> Result<(), String> {
    state
        .chat_manager
        .respond_interaction(response)
        .map_err(|e| e.to_string())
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
    request.interactive_control = true;

    let chat_manager = state.chat_manager.clone();
    let index = state.index.clone();
    let adapters = state.adapters.clone();
    let run_id = request.run_id.clone();

    tauri::async_runtime::spawn(async move {
        // Antigravity Desktop App sessions live in `~/.gemini/antigravity`, whereas
        // `agy --resume <id>` only resolves trajectories in `~/.gemini/antigravity-cli`.
        // Link each Desktop session 1:1 to a single hidden CLI continuation trajectory
        // in `session_continuations` so continuing stays inside the exact same conversation
        // without creating duplicate sessions in the list.
        let mut linked_origin_session_id: Option<String> = None;
        let fallback_origin_id: Option<String> = request
            .native_session_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|nid| format!("{}:{nid}", request.source.as_str()));
        let mut rewrite_prefix_json: Option<String> = None;

        if let Some(cutoff) = request.rewrite_from_message_index {
            let Some(origin_id) = fallback_origin_id.clone() else {
                let _ = app.emit(
                    "chat-stream",
                    &ChatStreamEvent::Completed {
                        run_id,
                        exit_code: -1,
                        native_session_id: None,
                        session_id: None,
                        error: Some("重写消息缺少原会话标识".to_string()),
                    },
                );
                return;
            };
            linked_origin_session_id = Some(origin_id.clone());

            let idx_for_load = index.clone();
            let origin_for_load = origin_id.clone();
            let detail_res = tokio::task::spawn_blocking(move || {
                load_detail(&idx_for_load, &origin_for_load)
            })
            .await
            .map_err(|e| e.to_string())
            .and_then(|r| r);

            let detail = match detail_res {
                Ok(d) => d,
                Err(err) => {
                    let _ = app.emit(
                        "chat-stream",
                        &ChatStreamEvent::Completed {
                            run_id,
                            exit_code: -1,
                            native_session_id: None,
                            session_id: Some(origin_id),
                            error: Some(err),
                        },
                    );
                    return;
                }
            };

            let end = cutoff.min(detail.messages.len());
            let prefix = detail.messages[..end].to_vec();
            let prefix_json =
                serde_json::to_string(&prefix).unwrap_or_else(|_| "[]".to_string());
            rewrite_prefix_json = Some(prefix_json);

            if !prefix.is_empty() {
                let context_body = build_rewrite_context(
                    &prefix,
                    detail.summary.workspace_path.as_deref(),
                    &detail.summary.title,
                );
                request.prompt = format!(
                    "[CLIORBIT_CONTINUATION_CONTEXT]\n{context_body}\n[/CLIORBIT_CONTINUATION_CONTEXT]\n\n{}",
                    request.prompt.trim()
                );
            }
            request.native_session_id = None;
            request.fork_session = false;
        } else if request.source == CliSource::Agy {
            if let Some(native_id) = request.native_session_id.clone() {
                if !native_id.trim().is_empty() {
                    let origin_id = format!("agy:{native_id}");
                    if !agy_cli_has_trajectory(&native_id) {
                        linked_origin_session_id = Some(origin_id.clone());

                        let existing_cont = index
                            .get_continuation(&origin_id)
                            .ok()
                            .flatten()
                            .filter(|(_, target_nid, _)| agy_cli_has_trajectory(target_nid));

                        if let Some((_, target_nid, _)) = existing_cont {
                            // Reuse the already-linked CLI continuation trajectory in place
                            request.native_session_id = Some(target_nid);
                        } else {
                            // First time continuing this Desktop session in CliOrbit: carry over context once
                            let idx_for_handoff = index.clone();
                            let origin_for_load = origin_id.clone();
                            let handoff_opt = tokio::task::spawn_blocking(move || {
                                load_detail(&idx_for_handoff, &origin_for_load)
                                    .ok()
                                    .map(|d| build_handoff_draft(&d))
                            })
                            .await
                            .ok()
                            .flatten();

                            if let Some(draft) = handoff_opt {
                                let context_body = draft
                                    .prompt
                                    .split("\n---\n")
                                    .next()
                                    .unwrap_or(&draft.prompt)
                                    .trim();
                                request.prompt = format!(
                                    "[CLIORBIT_CONTINUATION_CONTEXT]\n{}\n[/CLIORBIT_CONTINUATION_CONTEXT]\n\n{}",
                                    context_body,
                                    request.prompt.trim()
                                );
                            }
                            request.native_session_id = None;
                        }
                    } else if let Some((_, target_nid, _)) = index
                        .get_continuation(&origin_id)
                        .ok()
                        .flatten()
                        .filter(|(_, target_nid, _)| agy_cli_has_trajectory(target_nid))
                    {
                        linked_origin_session_id = Some(origin_id);
                        request.native_session_id = Some(target_nid);
                    }
                }
            }
        } else if request.source == CliSource::Codex {
            if let Some(native_id) = request.native_session_id.clone() {
                if !native_id.trim().is_empty() {
                    let origin_id = format!("codex:{native_id}");
                    let existing_cont = index.get_continuation(&origin_id).ok().flatten();
                    let effective_nid = if let Some((_, target_nid, _)) = existing_cont {
                        linked_origin_session_id = Some(origin_id.clone());
                        request.native_session_id = Some(target_nid.clone());
                        target_nid
                    } else {
                        native_id
                    };

                    let has_active_writer = codex_thread_has_active_writer(&effective_nid);
                    if request.interactive_control {
                        // Local `codex app-server --listen stdio://` handles resume in-place
                        // when no external writer holds the lock; never proxy through
                        // `~/.codex/app-server-control/app-server-control.sock`.
                        request.codex_remote_addr = None;
                        if has_active_writer {
                            if linked_origin_session_id.is_none() {
                                linked_origin_session_id = Some(origin_id);
                            }
                            request.fork_session = true;
                            let _ = app.emit(
                                "chat-stream",
                                &ChatStreamEvent::Status {
                                    run_id: run_id.clone(),
                                    stage: "connected".to_string(),
                                    message: "检测到该 Codex 会话正被 VS Code 等其他进程占用，已自动继承完整上下文分叉续聊…".to_string(),
                                },
                            );
                        }
                    } else {
                        let codex_remote = codex_app_server_remote_addr();
                        if codex_remote.is_some() && can_use_codex_remote_resume(&request) {
                            request.codex_remote_addr = codex_remote;
                            request.fork_session = false;
                            if has_active_writer {
                                let _ = app.emit(
                                    "chat-stream",
                                    &ChatStreamEvent::Status {
                                        run_id: run_id.clone(),
                                        stage: "connected".to_string(),
                                        message: "检测到 Codex 正在使用该会话，已通过后台服务在原会话中原地续聊…".to_string(),
                                    },
                                );
                            }
                        } else if has_active_writer {
                            // Fallback when `--remote` cannot be used (e.g. Windows, Auto mode, images,
                            // or non-UUID ID): fork natively with full context and link 1:1 in
                            // `session_continuations` so the conversation stays unified.
                            if linked_origin_session_id.is_none() {
                                linked_origin_session_id = Some(origin_id);
                            }
                            request.fork_session = true;
                            let _ = app.emit(
                                "chat-stream",
                                &ChatStreamEvent::Status {
                                    run_id: run_id.clone(),
                                    stage: "connected".to_string(),
                                    message: "检测到该 Codex 会话正被 VS Code 等其他进程占用，已自动继承完整上下文分叉续聊…".to_string(),
                                },
                            );
                        }
                    }
                }
            }
        } else if let Some(origin_id) = fallback_origin_id.clone() {
            // Reuse linked continuation target for all other CLIs (e.g. Claude Code) if one exists
            if let Ok(Some((_, target_nid, _))) = index.get_continuation(&origin_id) {
                linked_origin_session_id = Some(origin_id);
                request.native_session_id = Some(target_nid);
            }
        }

        let request_source = request.source;
        let codex_remote_for_archive = if request.source == CliSource::Codex {
            request
                .codex_remote_addr
                .clone()
                .or_else(codex_app_server_remote_addr)
        } else {
            None
        };
        let mut codex_fork_parent_nid: Option<String> =
            if request.source == CliSource::Codex && request.fork_session {
                request.native_session_id.clone()
            } else {
                None
            };

        let mut fallback_request = request.clone();
        let attempt1_used_remote = request.codex_remote_addr.is_some();
        let attempt1_was_local_resume = request.source == CliSource::Codex
            && !request.fork_session
            && request.codex_remote_addr.is_none()
            && request.native_session_id.is_some();
        let attempt1_hold_preturn_errors = attempt1_used_remote || attempt1_was_local_resume;
        let attempt1_hold_fork_success = codex_fork_parent_nid.is_some();

        let turn_succeeded = Arc::new(AtomicBool::new(false));
        let emitted_turn_output = Arc::new(AtomicBool::new(false));
        let was_cancelled = Arc::new(AtomicBool::new(false));
        let buffered_stderr: Arc<Mutex<Vec<ChatStreamEvent>>> = Arc::new(Mutex::new(Vec::new()));
        let deferred_completed: Arc<Mutex<Option<ChatStreamEvent>>> = Arc::new(Mutex::new(None));
        let deferred_success_completed: Arc<Mutex<Option<ChatStreamEvent>>> =
            Arc::new(Mutex::new(None));

        let transform_event = {
            let index_for_emit = index.clone();
            let fallback_for_emit = fallback_origin_id.clone();
            let rewrite_prefix_for_emit = rewrite_prefix_json.clone();
            move |ev: &mut ChatStreamEvent, origin_for_emit: Option<&String>| {
                let effective_origin = origin_for_emit.or(fallback_for_emit.as_ref());
                let Some(origin_id) = effective_origin else {
                    return;
                };
                if let Some(ref prefix_json) = rewrite_prefix_for_emit {
                    match ev {
                        ChatStreamEvent::SessionResolved { session_id, .. } => {
                            // Do not commit rewrite continuation yet — keep original session intact on cancel/error
                            *session_id = origin_id.clone();
                        }
                        ChatStreamEvent::Completed {
                            exit_code,
                            error,
                            native_session_id,
                            session_id,
                            ..
                        } => {
                            if *exit_code == 0 && error.is_none() {
                                if let (Some(target_nid), Some(target_sid)) =
                                    (native_session_id.as_ref(), session_id.as_ref())
                                {
                                    let _ = index_for_emit.set_rewrite_continuation(
                                        origin_id,
                                        target_sid,
                                        target_nid,
                                        prefix_json,
                                    );
                                }
                            }
                            *session_id = Some(origin_id.clone());
                        }
                        _ => {}
                    }
                } else {
                    match ev {
                        ChatStreamEvent::SessionResolved {
                            native_session_id,
                            session_id,
                            ..
                        } => {
                            if origin_for_emit.is_some() || session_id != origin_id {
                                let _ = index_for_emit.set_continuation(
                                    origin_id,
                                    session_id,
                                    native_session_id,
                                );
                                *session_id = origin_id.clone();
                            }
                        }
                        ChatStreamEvent::Completed {
                            native_session_id,
                            session_id,
                            ..
                        } => {
                            let should_link = origin_for_emit.is_some()
                                || session_id.as_deref().is_some_and(|sid| sid != origin_id);
                            if should_link {
                                if let (Some(target_nid), Some(target_sid)) =
                                    (native_session_id.as_ref(), session_id.as_ref())
                                {
                                    let _ = index_for_emit.set_continuation(
                                        origin_id,
                                        target_sid,
                                        target_nid,
                                    );
                                }
                                *session_id = Some(origin_id.clone());
                            }
                        }
                        _ => {}
                    }
                }
            }
        };

        let turn_succeeded_a1 = turn_succeeded.clone();
        let emitted_a1 = emitted_turn_output.clone();
        let cancelled_a1 = was_cancelled.clone();
        let stderr_a1 = buffered_stderr.clone();
        let deferred_err_a1 = deferred_completed.clone();
        let deferred_ok_a1 = deferred_success_completed.clone();
        let app_a1 = app.clone();
        let origin_a1 = linked_origin_session_id.clone();
        let transform_a1 = transform_event.clone();

        let mut res = chat_manager
            .run_turn(request, move |mut ev| {
                let is_output = matches!(
                    ev,
                    ChatStreamEvent::TextDelta { .. }
                        | ChatStreamEvent::TextReplace { .. }
                        | ChatStreamEvent::ThinkingDelta { .. }
                        | ChatStreamEvent::ThinkingReplace { .. }
                        | ChatStreamEvent::ToolActivity { .. }
                );
                if is_output && !emitted_a1.swap(true, Ordering::Relaxed) && attempt1_hold_preturn_errors {
                    if let Ok(mut g) = stderr_a1.lock() {
                        for sev in g.drain(..) {
                            let _ = app_a1.emit("chat-stream", &sev);
                        }
                    }
                }

                if attempt1_hold_preturn_errors
                    && matches!(ev, ChatStreamEvent::StderrLine { .. })
                    && !emitted_a1.load(Ordering::Relaxed)
                {
                    if let Ok(mut g) = stderr_a1.lock() {
                        g.push(ev);
                    }
                    return;
                }

                if let ChatStreamEvent::Completed {
                    exit_code, error, ..
                } = &ev
                {
                    if error.as_deref() == Some("已手动停止生成") {
                        cancelled_a1.store(true, Ordering::Relaxed);
                    }
                    if *exit_code == 0 && error.is_none() {
                        turn_succeeded_a1.store(true, Ordering::Relaxed);
                    } else if attempt1_hold_preturn_errors
                        && !emitted_a1.load(Ordering::Relaxed)
                        && !cancelled_a1.load(Ordering::Relaxed)
                    {
                        transform_a1(&mut ev, origin_a1.as_ref());
                        if let Ok(mut g) = deferred_err_a1.lock() {
                            *g = Some(ev);
                        }
                        return;
                    }
                }

                transform_a1(&mut ev, origin_a1.as_ref());

                if attempt1_hold_fork_success
                    && matches!(
                        &ev,
                        ChatStreamEvent::Completed {
                            exit_code: 0,
                            error: None,
                            ..
                        }
                    )
                {
                    if let Ok(mut g) = deferred_ok_a1.lock() {
                        *g = Some(ev);
                    }
                    return;
                }

                let _ = app_a1.emit("chat-stream", &ev);
            })
            .await;

        let pending_retry_completed = deferred_completed
            .lock()
            .ok()
            .and_then(|mut g| g.take());
        if let Some(orig_completed) = pending_retry_completed {
            let buffered_lines: Vec<ChatStreamEvent> = buffered_stderr
                .lock()
                .ok()
                .map(|mut g| g.drain(..).collect())
                .unwrap_or_default();
            let writer_conflict = buffered_lines.iter().any(|ev| match ev {
                ChatStreamEvent::StderrLine { line, .. } => {
                    line.to_ascii_lowercase().contains("already has an active writer")
                }
                _ => false,
            });

            let should_retry = attempt1_used_remote || (attempt1_was_local_resume && writer_conflict);
            if should_retry {
                if attempt1_used_remote {
                    fallback_request.codex_remote_addr = None;
                    let locked_now = fallback_request
                        .native_session_id
                        .as_deref()
                        .is_some_and(codex_thread_has_active_writer);
                    fallback_request.fork_session = locked_now;
                    if locked_now {
                        if linked_origin_session_id.is_none() {
                            linked_origin_session_id = fallback_origin_id.clone();
                        }
                        codex_fork_parent_nid = fallback_request.native_session_id.clone();
                        let _ = app.emit(
                            "chat-stream",
                            &ChatStreamEvent::Status {
                                run_id: run_id.clone(),
                                stage: "connected".to_string(),
                                message: "Codex 后台服务续聊不可用，已自动回退为分叉续聊…".to_string(),
                            },
                        );
                    } else {
                        let _ = app.emit(
                            "chat-stream",
                            &ChatStreamEvent::Status {
                                run_id: run_id.clone(),
                                stage: "connected".to_string(),
                                message: "Codex 后台服务不可用，已自动回退为本地原地续聊…".to_string(),
                            },
                        );
                    }
                } else {
                    fallback_request.fork_session = true;
                    if linked_origin_session_id.is_none() {
                        linked_origin_session_id = fallback_origin_id.clone();
                    }
                    codex_fork_parent_nid = fallback_request.native_session_id.clone();
                    let _ = app.emit(
                        "chat-stream",
                        &ChatStreamEvent::Status {
                            run_id: run_id.clone(),
                            stage: "connected".to_string(),
                            message: "检测到 Codex 会话刚被其他客户端占用，已自动继承完整上下文分叉续聊…".to_string(),
                        },
                    );
                }

                turn_succeeded.store(false, Ordering::Relaxed);
                let hold_fork_success_a2 = codex_fork_parent_nid.is_some();
                let turn_succeeded_a2 = turn_succeeded.clone();
                let deferred_ok_a2 = deferred_success_completed.clone();
                let app_a2 = app.clone();
                let origin_a2 = linked_origin_session_id.clone();
                let transform_a2 = transform_event;

                res = chat_manager
                    .run_turn(fallback_request, move |mut ev| {
                        if let ChatStreamEvent::Completed {
                            exit_code, error, ..
                        } = &ev
                        {
                            if *exit_code == 0 && error.is_none() {
                                turn_succeeded_a2.store(true, Ordering::Relaxed);
                            }
                        }
                        transform_a2(&mut ev, origin_a2.as_ref());
                        if hold_fork_success_a2
                            && matches!(
                                &ev,
                                ChatStreamEvent::Completed {
                                    exit_code: 0,
                                    error: None,
                                    ..
                                }
                            )
                        {
                            if let Ok(mut g) = deferred_ok_a2.lock() {
                                *g = Some(ev);
                            }
                            return;
                        }
                        let _ = app_a2.emit("chat-stream", &ev);
                    })
                    .await;
            } else {
                for sev in buffered_lines {
                    let _ = app.emit("chat-stream", &sev);
                }
                let _ = app.emit("chat-stream", &orig_completed);
            }
        }

        let resolved_sid = match res {
            Ok(sid) => sid,
            Err(err) => {
                let _ = app.emit(
                    "chat-stream",
                    &ChatStreamEvent::Completed {
                        run_id,
                        exit_code: -1,
                        native_session_id: None,
                        session_id: linked_origin_session_id.clone(),
                        error: Some(err.to_string()),
                    },
                );
                return;
            }
        };

        // Ensure Codex threads created/forked via `codex exec` are marked `source = 'cli'`
        // so the Codex client lists them, and archive the superseded fork parent once the
        // child turn succeeded so only a single active session remains in the Codex client.
        if request_source == CliSource::Codex {
            if let Some(nid) = resolved_sid
                .as_deref()
                .and_then(|s| s.strip_prefix("codex:"))
                .map(str::to_string)
            {
                let succeeded = turn_succeeded.load(Ordering::Relaxed);
                let nid_for_promote = nid.clone();
                let child_visible = tokio::task::spawn_blocking(move || {
                    promote_codex_exec_thread_to_interactive(&nid_for_promote);
                    is_codex_thread_active_and_visible(&nid_for_promote)
                })
                .await
                .unwrap_or(false);

                if succeeded && child_visible {
                    if let Some(parent_nid) = codex_fork_parent_nid {
                        if parent_nid != nid {
                            let _ = archive_codex_thread_via_cli(
                                &parent_nid,
                                codex_remote_for_archive.as_deref(),
                            )
                            .await;
                            let parent_for_db = parent_nid.clone();
                            let child_for_db = nid.clone();
                            let _ = tokio::task::spawn_blocking(move || {
                                supersede_codex_fork_parent(&parent_for_db, &child_for_db);
                            })
                            .await;
                        }
                    }
                }
            }
        }

        let index_for_check = index.clone();
        let sync_res = tokio::task::spawn_blocking(move || index.sync_all(&adapters)).await;

        let final_display_sid = match (linked_origin_session_id.clone(), resolved_sid.clone()) {
            (Some(orig), Some(child))
                if orig != child
                    && matches!(index_for_check.get_session(&orig), Ok(None))
                    && matches!(index_for_check.get_session(&child), Ok(Some(_))) =>
            {
                Some(child)
            }
            (Some(orig), _) => Some(orig),
            (None, child) => child,
        };

        let pending_ok = deferred_success_completed
            .lock()
            .ok()
            .and_then(|mut g| g.take());
        if let Some(mut completed_ev) = pending_ok {
            if let ChatStreamEvent::Completed {
                native_session_id,
                session_id,
                ..
            } = &mut completed_ev
            {
                if let Some(ref sid) = final_display_sid {
                    *session_id = Some(sid.clone());
                    if let Some(nid) = sid.split_once(':').map(|(_, n)| n) {
                        *native_session_id = Some(nid.to_string());
                    }
                }
            }
            let _ = app.emit("chat-stream", &completed_ev);
        }

        if let Ok(Ok(mut report)) = sync_res {
            if let Some(sid) = final_display_sid {
                if !report.updated_session_ids.contains(&sid) {
                    report.updated_session_ids.push(sid);
                }
            }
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
async fn check_workspace_trust(
    source: CliSource,
    workspace_path: String,
) -> Result<WorkspaceTrustStatus, String> {
    tokio::task::spawn_blocking(move || check_cli_workspace_trust(source, &workspace_path))
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn trust_workspace(
    source: CliSource,
    workspace_path: String,
) -> Result<WorkspaceTrustStatus, String> {
    tokio::task::spawn_blocking(move || grant_cli_workspace_trust(source, &workspace_path))
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn get_home_dir() -> String {
    dirs::home_dir()
        .map(|p| p.to_string_lossy().to_string())
        .unwrap_or_else(|| {
            if cfg!(windows) {
                "C:\\".to_string()
            } else {
                "/".to_string()
            }
        })
}

#[tauri::command]
async fn pick_directory(app: AppHandle) -> Result<Option<String>, String> {
    platform::pick_directory(&app).await
}

#[tauri::command]
async fn pick_files(app: AppHandle) -> Result<Vec<platform::AttachmentItem>, String> {
    platform::pick_files(&app).await
}

#[tauri::command]
async fn inspect_attachment_paths(paths: Vec<String>) -> Result<Vec<platform::AttachmentItem>, String> {
    tokio::task::spawn_blocking(move || platform::inspect_attachment_paths(&paths))
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn save_pasted_attachment(
    file_name: String,
    bytes: Vec<u8>,
) -> Result<platform::AttachmentItem, String> {
    tokio::task::spawn_blocking(move || platform::save_pasted_attachment(&file_name, &bytes))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn delete_temp_attachment(path: String) -> Result<bool, String> {
    tokio::task::spawn_blocking(move || platform::delete_temp_attachment(&path))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn send_notification(
    app: AppHandle,
    state: State<'_, AppState>,
    title: String,
    body: String,
    session_id: Option<String>,
) -> Result<(), String> {
    let notif_id = state.next_notification_id.fetch_add(1, Ordering::Relaxed);
    if let Some(sid) = session_id.filter(|s| !s.trim().is_empty()) {
        if let Ok(mut map) = state.notification_sessions.lock() {
            if map.len() > 200 {
                map.clear();
            }
            map.insert(notif_id, sid);
        }
    }

    app.notification()
        .builder()
        .id(notif_id)
        .title(title)
        .body(body)
        .show()
        .map_err(|e| format!("发送通知失败: {e}"))
}

#[tauri::command]
async fn open_in_terminal(
    app: AppHandle,
    command: String,
    terminal_app: Option<String>,
) -> Result<(), String> {
    let hint = tokio::task::spawn_blocking(move || {
        platform::open_in_terminal(&command, terminal_app.as_deref())
    })
    .await
    .map_err(|e| e.to_string())??;
    if let Some(body) = hint {
        let _ = app
            .notification()
            .builder()
            .title("CliOrbit")
            .body(body)
            .show();
    }
    Ok(())
}

#[tauri::command]
async fn reveal_in_finder(app: AppHandle, path: String) -> Result<(), String> {
    platform::reveal_in_file_manager(&app, &path)
}

#[tauri::command]
async fn open_in_editor(
    app: AppHandle,
    path: String,
    editor: Option<String>,
) -> Result<(), String> {
    tokio::task::spawn_blocking(move || platform::open_in_editor(&app, &path, editor.as_deref()))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn read_file_preview(path: String) -> Result<FilePreview, String> {
    tokio::task::spawn_blocking(move || platform::read_file_preview(&path))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn list_directory(path: String) -> Result<Vec<DirEntryItem>, String> {
    tokio::task::spawn_blocking(move || platform::list_directory(&path))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn search_workspace_files(
    root_path: String,
    query: String,
    limit: Option<usize>,
) -> Result<Vec<SearchFileItem>, String> {
    let max_items = limit.unwrap_or(150);
    tokio::task::spawn_blocking(move || platform::search_workspace_files(&root_path, &query, max_items))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn open_external_url(app: AppHandle, url: String) -> Result<(), String> {
    platform::open_external_url(&app, &url)
}

#[tauri::command]
fn get_autostart() -> bool {
    platform::is_autostart_enabled()
}

#[tauri::command]
fn set_autostart(enabled: bool) -> Result<bool, String> {
    platform::set_autostart(enabled)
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
async fn git_staged_files(workspace_path: String) -> Result<GitScopeFilesReport, String> {
    tokio::task::spawn_blocking(move || git::git_staged_files(&workspace_path))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn git_commit_files(
    workspace_path: String,
    commit_hash: String,
) -> Result<GitScopeFilesReport, String> {
    tokio::task::spawn_blocking(move || git::git_commit_files(&workspace_path, &commit_hash))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn git_diff_file_scoped(
    workspace_path: String,
    file_path: String,
    scope: String,
    commit_hash: Option<String>,
    is_untracked: bool,
) -> Result<String, String> {
    tokio::task::spawn_blocking(move || {
        git::git_diff_file_scoped(
            &workspace_path,
            &file_path,
            &scope,
            commit_hash.as_deref(),
            is_untracked,
        )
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

#[tauri::command]
fn tray_get_running_count(state: State<'_, AppState>) -> usize {
    state.chat_manager.active_count() + state.workflow_manager.active_count()
}

#[tauri::command]
async fn list_workflow_templates(
    state: State<'_, AppState>,
) -> Result<Vec<WorkflowTemplate>, String> {
    let index = state.index.clone();
    tokio::task::spawn_blocking(move || index.list_workflow_templates())
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn save_workflow_template(
    state: State<'_, AppState>,
    template: WorkflowTemplate,
) -> Result<WorkflowTemplate, String> {
    let index = state.index.clone();
    tokio::task::spawn_blocking(move || index.upsert_workflow_template(&template))
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn delete_workflow_template(state: State<'_, AppState>, id: String) -> Result<bool, String> {
    let index = state.index.clone();
    tokio::task::spawn_blocking(move || index.delete_workflow_template(&id))
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn reset_builtin_workflow_templates(
    state: State<'_, AppState>,
) -> Result<Vec<WorkflowTemplate>, String> {
    let index = state.index.clone();
    tokio::task::spawn_blocking(move || index.reset_builtin_workflow_templates())
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn list_workflow_runs(
    state: State<'_, AppState>,
    limit: Option<usize>,
) -> Result<Vec<WorkflowRunSummary>, String> {
    let index = state.index.clone();
    let max_items = limit.unwrap_or(100);
    tokio::task::spawn_blocking(move || index.list_workflow_runs(max_items))
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn get_workflow_run_detail(
    state: State<'_, AppState>,
    run_id: String,
) -> Result<Option<WorkflowRunDetail>, String> {
    let index = state.index.clone();
    tokio::task::spawn_blocking(move || index.get_workflow_run_detail(&run_id))
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| e.to_string())
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
async fn start_workflow_run(
    app: AppHandle,
    state: State<'_, AppState>,
    template_id: String,
    workspace_path: String,
    goal: String,
    stages_override: Option<Vec<WorkflowStage>>,
    reuse_same_cli_session: Option<bool>,
    allow_interactive_control: Option<bool>,
    cost_tier: Option<WorkflowCostTier>,
    max_budget_usd: Option<f64>,
    use_worktree: Option<bool>,
) -> Result<WorkflowRun, String> {
    let wf_mgr = state.workflow_manager.clone();
    let index = state.index.clone();
    let adapters = state.adapters.clone();
    let chat_mgr = state.chat_manager.clone();
    let reuse = reuse_same_cli_session.unwrap_or(true);
    let tier = cost_tier.unwrap_or_default();
    let wt = use_worktree.unwrap_or(false);
    tokio::task::spawn_blocking(move || {
        wf_mgr.start_run(
            app,
            index,
            adapters,
            chat_mgr,
            template_id,
            workspace_path,
            goal,
            stages_override,
            reuse,
            allow_interactive_control,
            tier,
            max_budget_usd,
            wt,
        )
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn workflow_human_action(
    app: AppHandle,
    state: State<'_, AppState>,
    run_id: String,
    action: HumanAction,
) -> Result<WorkflowRun, String> {
    state.workflow_manager.resume_with_action(
        app,
        state.index.clone(),
        state.adapters.clone(),
        state.chat_manager.clone(),
        run_id,
        action,
    )
}

#[tauri::command]
async fn cancel_workflow_run(state: State<'_, AppState>, run_id: String) -> Result<bool, String> {
    Ok(state
        .workflow_manager
        .interrupt_run_and_wait(
            &run_id,
            &state.chat_manager,
            std::time::Duration::from_secs(2),
        )
        .await)
}

#[tauri::command]
async fn delete_workflow_run(state: State<'_, AppState>, run_id: String) -> Result<bool, String> {
    let _ = state
        .workflow_manager
        .cancel_run_and_wait(
            &run_id,
            &state.chat_manager,
            std::time::Duration::from_secs(2),
        )
        .await;
    state.workflow_manager.clear_diff_hashes_for_run(&run_id);
    let index = state.index.clone();
    tokio::task::spawn_blocking(move || {
        if let Ok(Some(run)) = index.get_workflow_run(&run_id) {
            if !run.worktree_cleaned {
                if let (Some(origin), Some(wt_root)) =
                    (run.origin_workspace_path.as_deref(), run.worktree_path.as_deref())
                {
                    let _ = git::cleanup_workflow_worktree(
                        origin,
                        wt_root,
                        run.worktree_branch.as_deref(),
                        true,
                    );
                }
            }
        }
        index.delete_workflow_run(&run_id)
    })
    .await
    .map_err(|e| e.to_string())?
    .map_err(|e| e.to_string())
}

#[tauri::command]
async fn workflow_worktree_status(
    state: State<'_, AppState>,
    run_id: String,
) -> Result<Option<WorktreeStatusReport>, String> {
    let index = state.index.clone();
    tokio::task::spawn_blocking(move || {
        let Some(run) = index.get_workflow_run(&run_id).map_err(|e| e.to_string())? else {
            return Ok(None);
        };
        let (Some(origin), Some(wt_root), Some(branch)) = (
            run.origin_workspace_path.as_deref(),
            run.worktree_path.as_deref(),
            run.worktree_branch.as_deref(),
        ) else {
            return Ok(None);
        };
        let base = run.worktree_base_branch.as_deref().unwrap_or("HEAD");
        git::worktree_status(origin, wt_root, branch, base).map(Some)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
async fn workflow_deliver_worktree(
    app: AppHandle,
    state: State<'_, AppState>,
    run_id: String,
    action: WorkflowDeliveryAction,
    strategy: Option<WorktreeMergeStrategy>,
    commit_message: String,
    new_branch_name: Option<String>,
    cleanup_after: bool,
) -> Result<WorktreeDeliveryResult, String> {
    if state.workflow_manager.is_running(&run_id) {
        return Err("工作流仍在运行中，请先完成或中止后再交付".to_string());
    }
    let index = state.index.clone();
    tokio::task::spawn_blocking(move || {
        let mut run = index
            .get_workflow_run(&run_id)
            .map_err(|e| e.to_string())?
            .ok_or_else(|| "未找到工作流运行记录".to_string())?;
        let (Some(origin), Some(wt_root), Some(branch)) = (
            run.origin_workspace_path.clone(),
            run.worktree_path.clone(),
            run.worktree_branch.clone(),
        ) else {
            return Err("该工作流未使用 Git Worktree 隔离".to_string());
        };
        let delivered = git::deliver_workflow_worktree(
            &origin,
            &wt_root,
            &branch,
            run.worktree_base_branch.as_deref(),
            action,
            strategy,
            &commit_message,
            new_branch_name.as_deref(),
            cleanup_after,
        )?;
        let mut dirty = false;
        if delivered.worktree_branch != branch {
            run.worktree_branch = Some(delivered.worktree_branch.clone());
            dirty = true;
        }
        if delivered.cleaned_up {
            run.worktree_cleaned = true;
            dirty = true;
        }
        if dirty {
            run.updated_at = chrono::Utc::now().timestamp_millis();
            let _ = index.update_workflow_run(&run);
        }
        if let Ok(Some(detail)) = index.get_workflow_run_detail(&run.id) {
            let _ = app.emit("workflow-run-updated", &detail);
        }
        Ok(delivered)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn workflow_generate_commit_message(
    state: State<'_, AppState>,
    run_id: String,
    locale: Option<String>,
) -> Result<GeneratedCommitMessage, String> {
    let index = state.index.clone();
    let run = tokio::task::spawn_blocking(move || {
        index
            .get_workflow_run(&run_id)
            .map_err(|e| e.to_string())?
            .ok_or_else(|| "未找到工作流运行记录".to_string())
    })
    .await
    .map_err(|e| e.to_string())??;

    let installed = resolve_installed_cli_sources(&state).await;
    workflow_runner::ai_generate_commit_message(
        state.chat_manager.clone(),
        run.origin_workspace_path.clone(),
        run.workspace_path.clone(),
        run.worktree_branch.clone(),
        run.worktree_base_branch.clone(),
        run.goal.clone(),
        locale.unwrap_or_else(|| "zh".to_string()),
        installed,
    )
    .await
}

#[tauri::command]
async fn workflow_merge_worktree(
    app: AppHandle,
    state: State<'_, AppState>,
    run_id: String,
    commit_message: String,
    cleanup_after: bool,
) -> Result<WorktreeMergeResult, String> {
    if state.workflow_manager.is_running(&run_id) {
        return Err("工作流仍在运行中，请先完成或中止后再合并".to_string());
    }
    let index = state.index.clone();
    let result = tokio::task::spawn_blocking(move || {
        let mut run = index
            .get_workflow_run(&run_id)
            .map_err(|e| e.to_string())?
            .ok_or_else(|| "未找到工作流运行记录".to_string())?;
        let (Some(origin), Some(wt_root), Some(branch)) = (
            run.origin_workspace_path.clone(),
            run.worktree_path.clone(),
            run.worktree_branch.clone(),
        ) else {
            return Err("该工作流未使用 Git Worktree 隔离".to_string());
        };
        let merged = git::merge_workflow_worktree(
            &origin,
            &wt_root,
            &branch,
            &commit_message,
            cleanup_after,
        )?;
        if cleanup_after {
            run.worktree_cleaned = true;
            run.updated_at = chrono::Utc::now().timestamp_millis();
            let _ = index.update_workflow_run(&run);
        }
        if let Ok(Some(detail)) = index.get_workflow_run_detail(&run.id) {
            let _ = app.emit("workflow-run-updated", &detail);
        }
        Ok(merged)
    })
    .await
    .map_err(|e| e.to_string())??;
    Ok(result)
}

#[tauri::command]
async fn workflow_cleanup_worktree(
    app: AppHandle,
    state: State<'_, AppState>,
    run_id: String,
    delete_branch: Option<bool>,
) -> Result<bool, String> {
    let _ = state
        .workflow_manager
        .cancel_run_and_wait(
            &run_id,
            &state.chat_manager,
            std::time::Duration::from_secs(2),
        )
        .await;
    state.workflow_manager.clear_diff_hashes_for_run(&run_id);
    let index = state.index.clone();
    let del_branch = delete_branch.unwrap_or(true);
    tokio::task::spawn_blocking(move || {
        let mut run = index
            .get_workflow_run(&run_id)
            .map_err(|e| e.to_string())?
            .ok_or_else(|| "未找到工作流运行记录".to_string())?;
        let (Some(origin), Some(wt_root)) =
            (run.origin_workspace_path.clone(), run.worktree_path.clone())
        else {
            return Ok(false);
        };
        git::cleanup_workflow_worktree(
            &origin,
            &wt_root,
            run.worktree_branch.as_deref(),
            del_branch,
        )?;
        run.worktree_cleaned = true;
        run.updated_at = chrono::Utc::now().timestamp_millis();
        let _ = index.update_workflow_run(&run);
        if let Ok(Some(detail)) = index.get_workflow_run_detail(&run.id) {
            let _ = app.emit("workflow-run-updated", &detail);
        }
        Ok(true)
    })
    .await
    .map_err(|e| e.to_string())?
}

async fn resolve_installed_cli_sources(state: &State<'_, AppState>) -> Vec<CliSource> {
    let snapshot: Vec<CliSource> = {
        let guard = state.last_clis.lock().expect("cli snapshot mutex poisoned");
        guard
            .iter()
            .filter(|c| c.installed && c.session_supported)
            .filter_map(|c| c.source)
            .collect()
    };
    if !snapshot.is_empty() {
        return snapshot;
    }
    let counts = state.index.counts_by_source().unwrap_or_default();
    let scan = discover_all_clis(&counts).await;
    {
        let mut guard = state.last_clis.lock().expect("cli snapshot mutex poisoned");
        *guard = scan.clis.clone();
    }
    scan.clis
        .iter()
        .filter(|c| c.installed && c.session_supported)
        .filter_map(|c| c.source)
        .collect()
}

#[tauri::command]
async fn inspect_workspace_profile(workspace_path: String) -> Result<WorkspaceProfile, String> {
    tokio::task::spawn_blocking(move || profile_workspace(&workspace_path))
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn recommend_workflow_plan(
    state: State<'_, AppState>,
    goal: String,
    workspace_path: String,
    cost_tier: Option<WorkflowCostTier>,
) -> Result<WorkflowRecommendation, String> {
    let installed = resolve_installed_cli_sources(&state).await;
    let profile = tokio::task::spawn_blocking(move || profile_workspace(&workspace_path))
        .await
        .map_err(|e| e.to_string())?;
    Ok(build_workflow_recommendation(
        &goal,
        &profile,
        &installed,
        cost_tier.unwrap_or_default(),
    ))
}

#[tauri::command]
async fn ai_generate_workflow_plan(
    state: State<'_, AppState>,
    goal: String,
    workspace_path: String,
    source: Option<CliSource>,
) -> Result<WorkflowRecommendation, String> {
    let installed = resolve_installed_cli_sources(&state).await;
    workflow_runner::ai_generate_workflow_plan(
        state.chat_manager.clone(),
        goal,
        workspace_path,
        installed,
        source,
    )
    .await
}

#[tauri::command]
fn tray_action(app: AppHandle, action: String) {
    tray::handle_tray_action(&app, &action);
}

#[tauri::command]
fn tray_hide_popover(app: AppHandle) {
    tray::hide_popover(&app);
}

#[tauri::command]
fn tray_resize_popover(app: AppHandle, height: f64) {
    tray::resize_popover(&app, height);
}

#[tauri::command]
async fn terminal_create(
    app: AppHandle,
    state: State<'_, AppState>,
    id: String,
    cwd: Option<String>,
    cols: u16,
    rows: u16,
) -> Result<TerminalInfo, String> {
    let mgr = state.terminal_manager.clone();
    tokio::task::spawn_blocking(move || mgr.create(app, id, cwd, cols, rows))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn terminal_write(
    state: State<'_, AppState>,
    id: String,
    data: String,
) -> Result<(), String> {
    let mgr = state.terminal_manager.clone();
    tokio::task::spawn_blocking(move || mgr.write(&id, &data))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn terminal_resize(
    state: State<'_, AppState>,
    id: String,
    cols: u16,
    rows: u16,
) -> Result<(), String> {
    let mgr = state.terminal_manager.clone();
    tokio::task::spawn_blocking(move || mgr.resize(&id, cols, rows))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn terminal_close(state: State<'_, AppState>, id: String) -> Result<(), String> {
    let mgr = state.terminal_manager.clone();
    tokio::task::spawn_blocking(move || mgr.close(&id))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
fn get_app_version_info() -> AppVersionInfo {
    updater::get_app_version_info()
}

#[tauri::command]
async fn check_for_updates() -> Result<UpdateCheckResult, String> {
    tokio::task::spawn_blocking(updater::check_for_updates)
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
fn start_background_update(app: AppHandle, state: State<'_, AppState>) -> Result<(), String> {
    state.updater_manager.start_background_update(app)
}

#[tauri::command]
fn cancel_background_update(state: State<'_, AppState>) -> bool {
    state.updater_manager.cancel_background_update()
}

#[tauri::command]
fn apply_update_and_restart(app: AppHandle, state: State<'_, AppState>) -> Result<(), String> {
    state.updater_manager.apply_update_and_restart(
        app,
        state.close_to_tray.clone(),
        state.chat_manager.clone(),
        state.terminal_manager.clone(),
    )
}

pub(crate) fn apply_main_window_effects(win: &tauri::WebviewWindow) {
    #[cfg(target_os = "macos")]
    {
        let _ = win.set_background_color(Some(tauri::window::Color(0, 0, 0, 0)));
        let _ = win.set_effects(tauri::utils::config::WindowEffectsConfig {
            effects: vec![
                tauri::window::Effect::LiquidGlassRegular,
                tauri::window::Effect::Sidebar,
            ],
            state: Some(tauri::window::EffectState::Active),
            radius: None,
            color: None,
            interactive: false,
        });
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = win;
    }
}

#[tauri::command]
fn reapply_window_effects(app: AppHandle) {
    if let Some(main_win) = app.get_webview_window("main") {
        apply_main_window_effects(&main_win);
    }
    #[cfg(target_os = "macos")]
    if let Some(pop) = app.get_webview_window(tray::POPOVER_LABEL) {
        if pop.is_visible().unwrap_or(false) {
            let _ = pop.set_background_color(Some(tauri::window::Color(0, 0, 0, 0)));
            let _ = pop.set_effects(tauri::utils::config::WindowEffectsConfig {
                effects: vec![
                    tauri::window::Effect::LiquidGlassRegular,
                    tauri::window::Effect::Popover,
                ],
                state: Some(tauri::window::EffectState::Active),
                radius: Some(16.0),
                color: None,
                interactive: false,
            });
        }
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let index = Arc::new(
        SessionIndex::open_default().expect("Failed to initialize SQLite session index"),
    );
    let adapters = default_adapters();
    let last_clis = Arc::new(Mutex::new(Vec::new()));
    let chat_manager = Arc::new(ChatManager::new());
    let workflow_manager = Arc::new(WorkflowManager::new());
    let terminal_manager = Arc::new(TerminalManager::new());
    let updater_manager = Arc::new(UpdaterManager::default());
    let close_to_tray = Arc::new(AtomicBool::new(true));
    let notification_sessions: Arc<Mutex<HashMap<i32, String>>> =
        Arc::new(Mutex::new(HashMap::new()));
    let next_notification_id = Arc::new(AtomicI32::new(1));

    let watcher_index = index.clone();
    let watcher_adapters = adapters.clone();
    let watcher_clis = last_clis.clone();
    let close_flag_win = close_to_tray.clone();
    let notif_map_for_setup = notification_sessions.clone();
    let exit_chat_manager = chat_manager.clone();
    let exit_workflow_manager = workflow_manager.clone();
    let exit_terminal_manager = terminal_manager.clone();
    let exit_updater_manager = updater_manager.clone();

    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_opener::init())
        .manage(AppState {
            index,
            adapters,
            last_clis,
            chat_manager,
            workflow_manager,
            terminal_manager,
            updater_manager,
            close_to_tray,
            notification_sessions,
            next_notification_id,
        })
        .setup(move |app| {
            let app_handle = app.handle().clone();
            let notif_map = notif_map_for_setup.clone();
            let _ = app.notification().on_action(move |action| {
                let target_sid = action
                    .notification()
                    .map(|n| n.id())
                    .and_then(|id| notif_map.lock().ok().and_then(|mut m| m.remove(&id)));
                tray::show_main_window(&app_handle);
                if let Some(sid) = target_sid {
                    let _ = app_handle.emit("notification-clicked", sid);
                }
            });

            if let Some(main_win) = app.get_webview_window("main") {
                apply_main_window_effects(&main_win);
            }

            let _ = tray::setup_tray(app.handle());
            std::thread::spawn(|| {
                platform::cleanup_expired_attachments(7);
                platform::cleanup_expired_handoffs(14);
            });
            let guard = watcher::start_watchers(
                app.handle().clone(),
                watcher_index,
                watcher_adapters,
                watcher_clis,
            );
            app.manage(guard);
            Ok(())
        })
        .on_window_event(move |window, event| {
            if window.label() != "main" {
                return;
            }
            match event {
                WindowEvent::CloseRequested { api, .. } => {
                    if close_flag_win.load(Ordering::Relaxed) {
                        api.prevent_close();
                        let _ = window.hide();
                    } else {
                        exit_workflow_manager.cancel_all(&exit_chat_manager);
                        exit_chat_manager.cancel_all();
                        exit_terminal_manager.close_all();
                        exit_updater_manager.cancel_background_update();
                    }
                }
                WindowEvent::Destroyed => {
                    exit_workflow_manager.cancel_all(&exit_chat_manager);
                    exit_chat_manager.cancel_all();
                    exit_terminal_manager.close_all();
                    exit_updater_manager.cancel_background_update();
                }
                WindowEvent::ThemeChanged(_) | WindowEvent::ScaleFactorChanged { .. } => {
                    if let Some(main_win) = window.app_handle().get_webview_window("main") {
                        apply_main_window_effects(&main_win);
                    }
                }
                _ => {}
            }
        })
        .invoke_handler(tauri::generate_handler![
            detect_clis,
            sync_sessions,
            list_sessions,
            toggle_pin_session,
            toggle_archive_session,
            delete_archived_session,
            get_archived_count,
            list_workspaces,
            get_session_detail,
            build_handoff_prompt,
            ai_summarize_handoff,
            get_token_stats,
            export_session_markdown,
            list_cli_models,
            send_chat_message,
            respond_chat_interaction,
            cancel_chat,
            check_workspace_trust,
            trust_workspace,
            get_home_dir,
            pick_directory,
            pick_files,
            inspect_attachment_paths,
            save_pasted_attachment,
            delete_temp_attachment,
            send_notification,
            open_in_terminal,
            reveal_in_finder,
            open_in_editor,
            read_file_preview,
            list_directory,
            search_workspace_files,
            open_external_url,
            get_autostart,
            set_autostart,
            git_status,
            git_diff_file,
            git_staged_files,
            git_commit_files,
            git_diff_file_scoped,
            git_commit,
            git_pull,
            git_push,
            git_checkout_branch,
            update_tray_status,
            set_close_to_tray,
            tray_get_running_count,
            tray_action,
            tray_hide_popover,
            tray_resize_popover,
            list_workflow_templates,
            save_workflow_template,
            delete_workflow_template,
            reset_builtin_workflow_templates,
            list_workflow_runs,
            get_workflow_run_detail,
            start_workflow_run,
            workflow_human_action,
            cancel_workflow_run,
            delete_workflow_run,
            workflow_worktree_status,
            workflow_deliver_worktree,
            workflow_generate_commit_message,
            workflow_merge_worktree,
            workflow_cleanup_worktree,
            inspect_workspace_profile,
            recommend_workflow_plan,
            ai_generate_workflow_plan,
            terminal_create,
            terminal_write,
            terminal_resize,
            terminal_close,
            reapply_window_effects,
            get_app_version_info,
            check_for_updates,
            start_background_update,
            cancel_background_update,
            apply_update_and_restart,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}

#[cfg(test)]
mod tests {
    use super::*;

    fn msg(id: &str, role: MessageRole, text: &str) -> SessionMessage {
        SessionMessage {
            id: id.to_string(),
            role,
            timestamp: None,
            model: None,
            usage: None,
            blocks: vec![ContentBlock::Text {
                text: text.to_string(),
            }],
        }
    }

    #[test]
    fn merge_continuation_replaces_when_full_history_superset() {
        let origin = vec![
            msg("u1", MessageRole::User, "Turn 1"),
            msg("a1", MessageRole::Assistant, "Reply 1"),
        ];
        let cont = vec![
            msg("u1", MessageRole::User, "Turn 1"),
            msg("a1", MessageRole::Assistant, "Reply 1"),
            msg("u2", MessageRole::User, "Turn 2"),
            msg("a2", MessageRole::Assistant, "Reply 2"),
        ];
        let merged = merge_continuation_messages(origin, cont, false);
        assert_eq!(merged.len(), 4);
        assert_eq!(merged[0].id, "u1");
        assert_eq!(merged[2].id, "u2");
    }

    #[test]
    fn merge_continuation_appends_when_continuation_missing_origin_turns() {
        let origin = vec![
            msg("u1", MessageRole::User, "Turn 1"),
            msg("a1", MessageRole::Assistant, "Reply 1"),
        ];
        let cont = vec![
            msg("u2", MessageRole::User, "Turn 2"),
            msg("a2", MessageRole::Assistant, "Reply 2"),
        ];
        let merged = merge_continuation_messages(origin, cont, false);
        assert_eq!(merged.len(), 4);
        assert_eq!(merged[0].id, "u1");
        assert_eq!(merged[2].id, "cont-u2");
        assert_eq!(merged[3].id, "cont-a2");
    }

    #[test]
    fn merge_continuation_force_appends_even_if_user_text_matches() {
        let origin = vec![
            msg("u1", MessageRole::User, "continue"),
            msg("a1", MessageRole::Assistant, "Reply 1"),
        ];
        let cont = vec![
            msg("u2", MessageRole::User, "continue"),
            msg("a2", MessageRole::Assistant, "Reply 2"),
        ];
        let merged = merge_continuation_messages(origin, cont, true);
        assert_eq!(merged.len(), 4);
        assert_eq!(merged[0].id, "u1");
        assert_eq!(merged[2].id, "cont-u2");
    }
}
