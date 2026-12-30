use crate::{
    collect_effective_attachments, is_ignorable_cli_stderr, resolve_agy_model_with_effort,
    ChatInteractionRequest, ChatManager, ChatRequest, ChatStreamEvent, ExecutionMode,
    InteractionOption, InteractionQuestion, PendingInteractionMeta, PermissionOption,
    ReasoningEffort, StreamEmitFn,
};
use anyhow::{anyhow, Result};
use serde_json::{json, Value};
use session_hub_core::{
    join_paths_prioritizing, prepare_cli_command, resolve_executable, resolve_login_path,
    CliSource,
};
use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::Command;
use tokio::sync::{mpsc, oneshot};

#[derive(Default)]
pub(crate) struct AgyAcpState {
    pub session_id: Option<String>,
    pub has_emitted_text: bool,
    pub needs_text_separator: bool,
    pub has_emitted_thinking: bool,
    pub needs_thinking_separator: bool,
    pub prompt_completed: bool,
    pub prompt_error: Option<String>,
}

fn rpc_id_key(id: &Value) -> String {
    match id {
        Value::String(s) => s.clone(),
        Value::Number(n) => n.to_string(),
        other => other.to_string(),
    }
}

fn map_agy_mode_id(mode: ExecutionMode) -> &'static str {
    match mode {
        ExecutionMode::Default => "default",
        ExecutionMode::Plan => "plan",
        ExecutionMode::AcceptEdits => "accept-edits",
        ExecutionMode::Auto => "auto",
    }
}

fn map_agy_effort(effort: ReasoningEffort) -> Option<&'static str> {
    match effort {
        ReasoningEffort::Default => None,
        ReasoningEffort::Low => Some("low"),
        ReasoningEffort::Medium => Some("medium"),
        ReasoningEffort::High => Some("high"),
        ReasoningEffort::Xhigh => Some("xhigh"),
    }
}

fn natural_field_sort_key(key: &str) -> (String, u64, String) {
    let digits_start = key
        .char_indices()
        .rev()
        .take_while(|(_, c)| c.is_ascii_digit())
        .last()
        .map(|(i, _)| i);
    if let Some(idx) = digits_start {
        if let Ok(num) = key[idx..].parse::<u64>() {
            return (key[..idx].to_string(), num, key.to_string());
        }
    }
    (key.to_string(), u64::MAX, key.to_string())
}

fn extract_schema_options(prop: &Value) -> Vec<InteractionOption> {
    let mut out = Vec::new();
    let arr = prop
        .get("oneOf")
        .or_else(|| prop.get("anyOf"))
        .or_else(|| prop.pointer("/items/oneOf"))
        .or_else(|| prop.pointer("/items/anyOf"))
        .and_then(Value::as_array);
    if let Some(variants) = arr {
        for v in variants {
            let const_val = v
                .get("const")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty());
            let title = v
                .get("title")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty());
            let label = match title.or(const_val) {
                Some(l) => l.to_string(),
                None => continue,
            };
            let description = v
                .get("description")
                .and_then(Value::as_str)
                .map(str::trim)
                .unwrap_or("")
                .to_string();
            out.push(InteractionOption {
                label,
                description,
                preview: None,
                value: const_val.map(ToString::to_string),
            });
        }
        return out;
    }

    let enum_arr = prop
        .get("enum")
        .or_else(|| prop.pointer("/items/enum"))
        .and_then(Value::as_array);
    if let Some(vals) = enum_arr {
        for v in vals {
            if let Some(s) = v.as_str().map(str::trim).filter(|s| !s.is_empty()) {
                out.push(InteractionOption {
                    label: s.to_string(),
                    description: String::new(),
                    preview: None,
                    value: Some(s.to_string()),
                });
            }
        }
    }
    out
}

pub(crate) fn parse_agy_server_request(
    run_id: &str,
    msg: &Value,
) -> Option<(ChatInteractionRequest, PendingInteractionMeta, String)> {
    let rpc_id = msg.get("id")?.clone();
    let method = msg.get("method")?.as_str()?;
    let params = msg.get("params").cloned().unwrap_or_else(|| json!({}));
    let req_id = format!("agy-{}-{}", run_id, rpc_id_key(&rpc_id));

    match method {
        "session/request_permission" => {
            let tool_call = params.get("toolCall").cloned().unwrap_or_else(|| json!({}));
            let tool_name = tool_call
                .get("name")
                .or_else(|| tool_call.get("kind"))
                .and_then(Value::as_str)
                .unwrap_or("tool")
                .to_string();
            let tool_use_id = tool_call
                .get("toolCallId")
                .and_then(Value::as_str)
                .map(ToString::to_string);
            let title = tool_call
                .get("title")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToString::to_string);
            let input = tool_call
                .get("rawInput")
                .or_else(|| tool_call.get("args"))
                .cloned()
                .unwrap_or_else(|| json!({}));
            let permission_options: Vec<PermissionOption> = params
                .get("options")
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .filter_map(|opt| {
                            let id = opt
                                .get("optionId")
                                .and_then(Value::as_str)
                                .map(str::trim)
                                .filter(|s| !s.is_empty())?
                                .to_string();
                            let label = opt
                                .get("name")
                                .and_then(Value::as_str)
                                .map(str::trim)
                                .filter(|s| !s.is_empty())
                                .unwrap_or(&id)
                                .to_string();
                            let raw_kind = opt.get("kind").and_then(Value::as_str).unwrap_or("");
                            let kind = match raw_kind {
                                "allow_always" => "allow_always",
                                "reject_once" | "reject_always" => "deny",
                                _ => "allow_once",
                            }
                            .to_string();
                            Some(PermissionOption { id, label, kind })
                        })
                        .collect()
                })
                .unwrap_or_default();

            let req = ChatInteractionRequest {
                run_id: run_id.to_string(),
                request_id: req_id,
                kind: "tool_permission".to_string(),
                tool_name: tool_name.clone(),
                tool_use_id,
                input,
                questions: Vec::new(),
                description: title,
                decision_reason: None,
                blocked_path: None,
                permission_suggestions: None,
                permission_options,
            };
            let meta = PendingInteractionMeta::AgyPermission { rpc_id };
            Some((req, meta, format!("Agy 请求确认工具权限: {tool_name}…")))
        }
        "elicitation/create" => {
            let props_map = params
                .pointer("/requestedSchema/properties")
                .and_then(Value::as_object)?;
            let other_keys: HashSet<String> = props_map
                .keys()
                .filter(|k| k.ends_with("_other"))
                .cloned()
                .collect();
            let mut primary_keys: Vec<String> = props_map
                .keys()
                .filter(|k| !k.ends_with("_other"))
                .cloned()
                .collect();
            primary_keys.sort_by_key(|k| natural_field_sort_key(k));

            let mut questions = Vec::new();
            let mut field_meta = HashMap::new();
            for key in primary_keys {
                let prop = &props_map[&key];
                let multi_select = prop.get("type").and_then(Value::as_str) == Some("array");
                let question = prop
                    .get("title")
                    .or_else(|| prop.get("description"))
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .unwrap_or(&key)
                    .to_string();
                let options = extract_schema_options(prop);
                let paired_other = {
                    let cand = format!("{key}_other");
                    if other_keys.contains(&cand) {
                        Some(cand)
                    } else {
                        None
                    }
                };
                field_meta.insert(key.clone(), (multi_select, paired_other.clone()));
                questions.push(InteractionQuestion {
                    id: Some(key),
                    question,
                    header: String::new(),
                    multi_select,
                    is_secret: false,
                    other_field_id: paired_other,
                    options,
                });
            }

            let message = params
                .get("message")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToString::to_string);
            let tool_use_id = params
                .get("toolCallId")
                .and_then(Value::as_str)
                .map(ToString::to_string);

            let req = ChatInteractionRequest {
                run_id: run_id.to_string(),
                request_id: req_id,
                kind: "ask_user_question".to_string(),
                tool_name: "AskQuestion".to_string(),
                tool_use_id,
                input: params,
                questions,
                description: message,
                decision_reason: None,
                blocked_path: None,
                permission_suggestions: None,
                permission_options: Vec::new(),
            };
            let meta = PendingInteractionMeta::AgyElicitation { rpc_id, field_meta };
            Some((req, meta, "Agy 正在等待你回答问题…".to_string()))
        }
        _ => None,
    }
}

pub(crate) fn handle_agy_session_update(
    run_id: &str,
    params: &Value,
    state: &mut AgyAcpState,
) -> Vec<ChatStreamEvent> {
    let mut events = Vec::new();
    let Some(update) = params.get("update") else {
        return events;
    };
    let kind = update
        .get("sessionUpdate")
        .and_then(Value::as_str)
        .unwrap_or("");
    match kind {
        "agent_message_chunk" => {
            if let Some(text) = update.pointer("/content/text").and_then(Value::as_str) {
                if !text.is_empty() {
                    let payload = if state.needs_text_separator {
                        state.needs_text_separator = false;
                        format!("\n\n{text}")
                    } else {
                        text.to_string()
                    };
                    state.has_emitted_text = true;
                    events.push(ChatStreamEvent::TextDelta {
                        run_id: run_id.to_string(),
                        text: payload,
                    });
                }
            }
        }
        "agent_thought_chunk" => {
            if let Some(text) = update.pointer("/content/text").and_then(Value::as_str) {
                if !text.is_empty() {
                    let payload = if state.needs_thinking_separator {
                        state.needs_thinking_separator = false;
                        format!("\n\n{text}")
                    } else {
                        text.to_string()
                    };
                    state.has_emitted_thinking = true;
                    events.push(ChatStreamEvent::ThinkingDelta {
                        run_id: run_id.to_string(),
                        text: payload,
                    });
                }
            }
        }
        "tool_call" | "tool_call_update" => {
            let call_id = update
                .get("toolCallId")
                .and_then(Value::as_str)
                .map(ToString::to_string);
            let name = update
                .get("name")
                .or_else(|| update.get("title"))
                .and_then(Value::as_str)
                .unwrap_or("tool")
                .to_string();
            let detail = update
                .pointer("/rawInput/CommandLine")
                .or_else(|| update.pointer("/args/CommandLine"))
                .and_then(Value::as_str)
                .map(ToString::to_string)
                .or_else(|| {
                    update
                        .get("title")
                        .and_then(Value::as_str)
                        .filter(|t| *t != name)
                        .map(ToString::to_string)
                })
                .unwrap_or_default();
            let raw_status = update.get("status").and_then(Value::as_str).unwrap_or("in_progress");
            let status = match raw_status {
                "completed" => "done",
                "failed" | "cancelled" => "error",
                _ => "running",
            };
            if state.has_emitted_text {
                state.needs_text_separator = true;
            }
            events.push(ChatStreamEvent::ToolActivity {
                run_id: run_id.to_string(),
                call_id,
                name,
                detail,
                status: Some(status.to_string()),
            });
        }
        _ => {}
    }
    events
}

fn send_agy_session_setup_and_prompt(
    stdin_tx: &mpsc::UnboundedSender<String>,
    sid: &str,
    mode: ExecutionMode,
    model: Option<&str>,
    effort_val: Option<&str>,
    prompt: &str,
) {
    let mode_id = map_agy_mode_id(mode);
    let _ = stdin_tx.send(
        json!({
            "jsonrpc": "2.0",
            "id": 3,
            "method": "session/set_mode",
            "params": { "sessionId": sid, "modeId": mode_id }
        })
        .to_string(),
    );
    if let Some(m) = model {
        let resolved_model = resolve_agy_model_with_effort(m, effort_val);
        let _ = stdin_tx.send(
            json!({
                "jsonrpc": "2.0",
                "id": 4,
                "method": "session/set_model",
                "params": { "sessionId": sid, "modelId": resolved_model }
            })
            .to_string(),
        );
    }
    if let Some(eff) = effort_val {
        let _ = stdin_tx.send(
            json!({
                "jsonrpc": "2.0",
                "id": 5,
                "method": "session/set_config_option",
                "params": { "sessionId": sid, "configId": "thought_level", "value": eff }
            })
            .to_string(),
        );
    }
    let _ = stdin_tx.send(
        json!({
            "jsonrpc": "2.0",
            "id": 100,
            "method": "session/prompt",
            "params": {
                "sessionId": sid,
                "prompt": [{ "type": "text", "text": prompt }]
            }
        })
        .to_string(),
    );
}

pub(crate) async fn run_agy_interactive_turn(
    manager: &Arc<ChatManager>,
    req: ChatRequest,
    emit: StreamEmitFn,
) -> Result<Option<String>> {
    let cwd = req
        .workspace_path
        .as_deref()
        .filter(|s| !s.trim().is_empty())
        .map(PathBuf::from)
        .filter(|p| p.is_dir())
        .or_else(dirs::home_dir)
        .unwrap_or_else(|| PathBuf::from("."));

    let (_image_paths, extra_dirs, effective_prompt) = collect_effective_attachments(&req, &cwd);
    let search_paths = resolve_login_path().await;
    let bin_path = resolve_executable("agy", &search_paths)
        .ok_or_else(|| anyhow!("未找到可执行文件 `agy`，请确认已安装该 CLI"))?;

    let joined_path = join_paths_prioritizing(&bin_path, &search_paths);
    let (program, prefix_args) = prepare_cli_command(&bin_path, &search_paths);

    let mut args = vec!["acp".to_string(), "--stdio".to_string()];
    for dir in &extra_dirs {
        args.push("--add-dir".to_string());
        args.push(dir.clone());
    }
    if req.execution_mode == ExecutionMode::Auto {
        args.push("--dangerously-skip-permissions".to_string());
    }
    let preview = format!("agy {}", args.join(" "));

    let mut cmd = Command::new(&program);
    cmd.args(&prefix_args)
        .args(&args)
        .current_dir(&cwd)
        .env_remove("CLAUDECODE")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    #[cfg(windows)]
    {
        cmd.creation_flags(crate::CREATE_NO_WINDOW);
    }
    if let Some(p) = joined_path {
        cmd.env("PATH", p);
    }

    let mut child = cmd
        .spawn()
        .map_err(|e| anyhow!("启动 `agy acp` 失败: {e}"))?;

    let (cancel_tx, mut cancel_rx) = oneshot::channel::<()>();
    manager.register_cancel(&req.run_id, cancel_tx);

    let (stdin_tx, mut stdin_rx) = mpsc::unbounded_channel::<String>();
    manager.register_interaction_session(&req.run_id, CliSource::Agy, stdin_tx.clone(), emit.clone());
    let mut local_stdin_tx = Some(stdin_tx.clone());

    let stdin_task = child.stdin.take().map(|mut stdin_pipe| {
        tokio::spawn(async move {
            while let Some(line) = stdin_rx.recv().await {
                if stdin_pipe.write_all(line.as_bytes()).await.is_err() {
                    break;
                }
                if stdin_pipe.write_all(b"\n").await.is_err() {
                    break;
                }
                if stdin_pipe.flush().await.is_err() {
                    break;
                }
            }
            let _ = stdin_pipe.shutdown().await;
        })
    });

    emit(ChatStreamEvent::Started {
        run_id: req.run_id.clone(),
        source: CliSource::Agy,
        native_session_id: req.native_session_id.clone(),
        command_preview: preview,
    });

    let stderr_lines = Arc::new(Mutex::new(Vec::<String>::new()));
    let stderr_task = child.stderr.take().map(|err_pipe| {
        let emit_err = emit.clone();
        let run_id = req.run_id.clone();
        let buf = stderr_lines.clone();
        tokio::spawn(async move {
            let mut reader = BufReader::new(err_pipe).lines();
            while let Ok(Some(line)) = reader.next_line().await {
                let trimmed = line.trim().to_string();
                if trimmed.is_empty() || is_ignorable_cli_stderr(CliSource::Agy, &trimmed) {
                    continue;
                }
                if let Ok(mut g) = buf.lock() {
                    if g.len() < 40 {
                        g.push(trimmed.clone());
                    }
                }
                emit_err(ChatStreamEvent::StderrLine {
                    run_id: run_id.clone(),
                    line: trimmed,
                });
            }
        })
    });

    let model = req
        .model
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string);
    let effort_val = map_agy_effort(req.reasoning_effort);
    let resume_nid = req
        .native_session_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string);
    let cwd_str = cwd.to_string_lossy().to_string();

    let init_msg = json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": "initialize",
        "params": {
            "protocolVersion": 1,
            "clientCapabilities": {
                "fs": { "readTextFile": false, "writeTextFile": false },
                "terminal": false,
                "elicitation": { "form": {} }
            },
            "clientInfo": { "name": "cliorbit", "version": env!("CARGO_PKG_VERSION") }
        }
    });
    let _ = stdin_tx.send(init_msg.to_string());

    let mut state = AgyAcpState::default();
    let mut tried_load_fallback = false;
    let mut cancelled = false;
    let handshake_deadline = tokio::time::Instant::now() + Duration::from_secs(15);

    if let Some(out_pipe) = child.stdout.take() {
        let mut reader = BufReader::new(out_pipe).lines();
        loop {
            let handshake_pending = state.session_id.is_none() && !state.prompt_completed;
            tokio::select! {
                _ = &mut cancel_rx => {
                    cancelled = true;
                    if let Some(ref sid) = state.session_id {
                        let _ = stdin_tx.send(json!({
                            "jsonrpc": "2.0",
                            "method": "session/cancel",
                            "params": { "sessionId": sid }
                        }).to_string());
                        tokio::time::sleep(Duration::from_millis(150)).await;
                    }
                    let _ = child.kill().await;
                    break;
                }
                _ = tokio::time::sleep_until(handshake_deadline), if handshake_pending => {
                    state.prompt_error = Some("Agy ACP 启动握手超时，请重试".to_string());
                    let _ = child.kill().await;
                    break;
                }
                line_res = reader.next_line() => {
                    let line = match line_res {
                        Ok(Some(l)) => l,
                        Ok(None) | Err(_) => break,
                    };
                    let trimmed = line.trim();
                    if trimmed.is_empty() {
                        continue;
                    }
                    let Ok(msg) = serde_json::from_str::<Value>(trimmed) else {
                        continue;
                    };

                    // Incoming ACP server request (`session/request_permission`, `elicitation/create`)
                    if msg.get("method").is_some() && msg.get("id").is_some() {
                        if let Some((interaction, meta, status_msg)) =
                            parse_agy_server_request(&req.run_id, &msg)
                        {
                            manager.register_pending_interaction(
                                &req.run_id,
                                interaction.request_id.clone(),
                                meta,
                            );
                            emit(ChatStreamEvent::Status {
                                run_id: req.run_id.clone(),
                                stage: "waiting_input".to_string(),
                                message: status_msg,
                            });
                            emit(ChatStreamEvent::InteractionRequired {
                                run_id: req.run_id.clone(),
                                interaction,
                            });
                        } else if let Some(rpc_id) = msg.get("id") {
                            let unsupported = json!({
                                "jsonrpc": "2.0",
                                "id": rpc_id,
                                "error": { "code": -32601, "message": "Method not supported by CliOrbit" }
                            });
                            let _ = stdin_tx.send(unsupported.to_string());
                        }
                        continue;
                    }

                    // JSON-RPC responses
                    if let Some(id_num) = msg.get("id").and_then(Value::as_i64) {
                        if let Some(err) = msg.get("error") {
                            if id_num == 2 && !tried_load_fallback {
                                if let Some(ref nid) = resume_nid {
                                    tried_load_fallback = true;
                                    let _ = stdin_tx.send(json!({
                                        "jsonrpc": "2.0",
                                        "id": 20,
                                        "method": "session/load",
                                        "params": { "sessionId": nid, "cwd": cwd_str, "mcpServers": [] }
                                    }).to_string());
                                    continue;
                                }
                            }
                            if matches!(id_num, 3..=5) {
                                // Non-fatal config option warning
                                continue;
                            }
                            let err_msg = err
                                .get("message")
                                .and_then(Value::as_str)
                                .unwrap_or("Agy ACP 错误")
                                .to_string();
                            state.prompt_error = Some(err_msg);
                            break;
                        }

                        match id_num {
                            1 => {
                                if let Some(ref nid) = resume_nid {
                                    let _ = stdin_tx.send(json!({
                                        "jsonrpc": "2.0",
                                        "id": 2,
                                        "method": "session/resume",
                                        "params": { "sessionId": nid, "cwd": cwd_str, "mcpServers": [] }
                                    }).to_string());
                                } else {
                                    let _ = stdin_tx.send(json!({
                                        "jsonrpc": "2.0",
                                        "id": 2,
                                        "method": "session/new",
                                        "params": { "cwd": cwd_str, "mcpServers": [] }
                                    }).to_string());
                                }
                            }
                            2 | 20 => {
                                let sid = msg
                                    .pointer("/result/sessionId")
                                    .and_then(Value::as_str)
                                    .or(resume_nid.as_deref())
                                    .map(ToString::to_string);
                                let Some(sid) = sid else {
                                    state.prompt_error = Some("Agy ACP 未返回 sessionId".to_string());
                                    break;
                                };
                                state.session_id = Some(sid.clone());
                                emit(ChatStreamEvent::SessionResolved {
                                    run_id: req.run_id.clone(),
                                    source: CliSource::Agy,
                                    native_session_id: sid.clone(),
                                    session_id: format!("agy:{sid}"),
                                });
                                send_agy_session_setup_and_prompt(
                                    &stdin_tx,
                                    &sid,
                                    req.execution_mode,
                                    model.as_deref(),
                                    effort_val,
                                    &effective_prompt,
                                );
                            }
                            100 => {
                                state.prompt_completed = true;
                                if let Some(ref sid) = state.session_id {
                                    let _ = stdin_tx.send(json!({
                                        "jsonrpc": "2.0",
                                        "id": 101,
                                        "method": "session/close",
                                        "params": { "sessionId": sid }
                                    }).to_string());
                                }
                                break;
                            }
                            _ => {}
                        }
                        continue;
                    }

                    // JSON-RPC notifications
                    if msg.get("method").and_then(Value::as_str) == Some("session/update") {
                        let params = msg.get("params").cloned().unwrap_or_else(|| json!({}));
                        for ev in handle_agy_session_update(&req.run_id, &params, &mut state) {
                            emit(ev);
                        }
                    }
                }
            }
        }
    }

    manager.unregister_interaction_session(&req.run_id);
    drop(local_stdin_tx.take());
    drop(stdin_tx);

    if tokio::time::timeout(Duration::from_millis(800), child.wait())
        .await
        .is_err()
    {
        let _ = child.kill().await;
        let _ = child.wait().await;
    }
    if let Some(t) = stdin_task {
        let _ = t.await;
    }
    if let Some(t) = stderr_task {
        let _ = t.await;
    }
    manager.unregister_cancel(&req.run_id);

    let native_sid = state.session_id.or(resume_nid);
    let full_sid = native_sid.as_ref().map(|id| format!("agy:{id}"));
    let error = if cancelled {
        Some("已手动停止生成".to_string())
    } else if let Some(err) = state.prompt_error {
        Some(err)
    } else if !state.prompt_completed {
        let tail = stderr_lines
            .lock()
            .ok()
            .map(|v| v.join("\n"))
            .unwrap_or_default();
        if tail.is_empty() {
            Some("Agy ACP 会话意外中断".to_string())
        } else {
            Some(tail)
        }
    } else {
        None
    };
    let exit_code = if error.is_none() { 0 } else { -1 };

    emit(ChatStreamEvent::Completed {
        run_id: req.run_id,
        exit_code,
        native_session_id: native_sid,
        session_id: full_sid.clone(),
        error,
    });

    Ok(full_sid)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{build_interaction_wire_response, ChatInteractionResponse};

    #[test]
    fn parses_agy_permission_and_elicitation_requests() {
        let perm_msg = json!({
            "jsonrpc": "2.0",
            "id": "1",
            "method": "session/request_permission",
            "params": {
                "sessionId": "s1",
                "toolCall": {
                    "toolCallId": "call_1",
                    "name": "run_command",
                    "title": "touch /tmp/x",
                    "rawInput": { "CommandLine": "touch /tmp/x" }
                },
                "options": [
                    { "optionId": "allow", "name": "Allow", "kind": "allow_once" },
                    { "optionId": "deny", "name": "Deny", "kind": "reject_once" }
                ]
            }
        });
        let (preq, pmeta, _) = parse_agy_server_request("r1", &perm_msg).unwrap();
        assert_eq!(preq.kind, "tool_permission");
        assert_eq!(preq.tool_name, "run_command");
        assert_eq!(preq.permission_options.len(), 2);

        let pwire = build_interaction_wire_response(
            &pmeta,
            &ChatInteractionResponse {
                run_id: "r1".into(),
                request_id: preq.request_id,
                behavior: "allow".into(),
                tool_use_id: None,
                updated_input: None,
                updated_permissions: None,
                message: None,
                selected_option_id: Some("allow".into()),
                answers: None,
                other_answers: None,
            },
        );
        assert_eq!(pwire["id"], "1");
        assert_eq!(
            pwire["result"]["outcome"],
            json!({ "outcome": "selected", "optionId": "allow" })
        );

        let elicit_msg = json!({
            "jsonrpc": "2.0",
            "id": "2",
            "method": "elicitation/create",
            "params": {
                "toolCallId": "call_q",
                "message": "The agent has questions.",
                "requestedSchema": {
                    "type": "object",
                    "properties": {
                        "q10": {
                            "type": "string",
                            "title": "Tenth?",
                            "oneOf": [{ "const": "1", "title": "Yes" }]
                        },
                        "q2": {
                            "type": "array",
                            "title": "Select tags",
                            "items": { "oneOf": [{ "const": "a", "title": "Alpha" }, { "const": "b", "title": "Beta" }] }
                        },
                        "q1": {
                            "type": "string",
                            "title": "Pick one",
                            "oneOf": [{ "const": "1", "title": "A" }, { "const": "2", "title": "B" }]
                        },
                        "q1_other": { "type": "string", "title": "Other" }
                    }
                }
            }
        });
        let (ereq, emeta, _) = parse_agy_server_request("r1", &elicit_msg).unwrap();
        assert_eq!(ereq.kind, "ask_user_question");
        let ids: Vec<&str> = ereq
            .questions
            .iter()
            .filter_map(|q| q.id.as_deref())
            .collect();
        assert_eq!(ids, vec!["q1", "q2", "q10"]);
        assert_eq!(ereq.questions[0].other_field_id.as_deref(), Some("q1_other"));
        assert_eq!(ereq.questions[0].options[0].value.as_deref(), Some("1"));
        assert!(ereq.questions[1].multi_select);

        let mut answers = HashMap::new();
        answers.insert("q1".into(), vec!["1".into()]);
        answers.insert("q2".into(), vec!["a".into(), "b".into()]);
        let mut others = HashMap::new();
        others.insert("q1_other".into(), "custom note".into());
        let ewire = build_interaction_wire_response(
            &emeta,
            &ChatInteractionResponse {
                run_id: "r1".into(),
                request_id: ereq.request_id,
                behavior: "allow".into(),
                tool_use_id: None,
                updated_input: None,
                updated_permissions: None,
                message: None,
                selected_option_id: None,
                answers: Some(answers),
                other_answers: Some(others),
            },
        );
        assert_eq!(ewire["id"], "2");
        assert_eq!(ewire["result"]["action"], "accept");
        assert_eq!(ewire["result"]["content"]["q1"], "1");
        assert_eq!(ewire["result"]["content"]["q2"], json!(["a", "b"]));
        assert_eq!(ewire["result"]["content"]["q1_other"], "custom note");
    }

    #[test]
    fn maps_agy_session_updates_to_stream_events() {
        let mut st = AgyAcpState::default();
        let e1 = handle_agy_session_update(
            "r1",
            &json!({ "update": { "sessionUpdate": "agent_message_chunk", "content": { "type": "text", "text": "Hi" } } }),
            &mut st,
        );
        assert!(matches!(e1.first(), Some(ChatStreamEvent::TextDelta { text, .. }) if text == "Hi"));

        let e2 = handle_agy_session_update(
            "r1",
            &json!({ "update": { "sessionUpdate": "tool_call", "toolCallId": "t1", "name": "run_command", "status": "in_progress", "rawInput": { "CommandLine": "ls" } } }),
            &mut st,
        );
        assert!(matches!(e2.first(), Some(ChatStreamEvent::ToolActivity { name, detail, status: Some(s), .. }) if name == "run_command" && detail == "ls" && s == "running"));

        let e3 = handle_agy_session_update(
            "r1",
            &json!({ "update": { "sessionUpdate": "agent_message_chunk", "content": { "type": "text", "text": "Done" } } }),
            &mut st,
        );
        assert!(matches!(e3.first(), Some(ChatStreamEvent::TextDelta { text, .. }) if text == "\n\nDone"));
    }
}
