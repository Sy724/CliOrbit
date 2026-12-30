use crate::{
    collect_effective_attachments, is_codex_thread_uuid, is_ignorable_cli_stderr,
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
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::Command;
use tokio::sync::{mpsc, oneshot};

#[derive(Default)]
pub(crate) struct CodexRpcState {
    pub thread_id: Option<String>,
    pub turn_id: Option<String>,
    pub received_text_delta_item: Option<String>,
    pub has_emitted_text: bool,
    pub needs_text_separator: bool,
    pub has_emitted_thinking: bool,
    pub needs_thinking_separator: bool,
    pub turn_completed: bool,
    pub turn_error: Option<String>,
}

fn rpc_id_key(id: &Value) -> String {
    match id {
        Value::String(s) => s.clone(),
        Value::Number(n) => n.to_string(),
        other => other.to_string(),
    }
}

fn map_codex_execution_mode(
    mode: ExecutionMode,
    cwd: &Path,
    extra_dirs: &[String],
) -> (&'static str, &'static str, Value) {
    match mode {
        ExecutionMode::Auto => ("never", "danger-full-access", json!({ "type": "dangerFullAccess" })),
        ExecutionMode::Plan => ("on-request", "read-only", json!({ "type": "readOnly" })),
        ExecutionMode::Default | ExecutionMode::AcceptEdits => {
            let mut roots = vec![cwd.to_string_lossy().to_string()];
            for d in extra_dirs {
                if !roots.contains(d) {
                    roots.push(d.clone());
                }
            }
            let policy = if extra_dirs.is_empty() {
                json!({ "type": "workspaceWrite" })
            } else {
                json!({
                    "type": "workspaceWrite",
                    "writableRoots": roots,
                })
            };
            ("on-request", "workspace-write", policy)
        }
    }
}

fn map_codex_effort(effort: ReasoningEffort) -> Option<&'static str> {
    match effort {
        ReasoningEffort::Default => None,
        ReasoningEffort::Low => Some("low"),
        ReasoningEffort::Medium => Some("medium"),
        ReasoningEffort::High => Some("high"),
        ReasoningEffort::Xhigh => Some("xhigh"),
    }
}

fn summarize_codex_item_tool(item: &Value) -> Option<(String, String, String)> {
    let item_type = item.get("type").and_then(Value::as_str).unwrap_or("");
    let call_id = item
        .get("id")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    match item_type {
        "commandExecution" => {
            let cmd = item
                .get("command")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim()
                .to_string();
            Some((call_id, "Bash".to_string(), cmd))
        }
        "fileChange" => {
            let detail = item
                .get("changes")
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .filter_map(|c| c.get("path").and_then(Value::as_str))
                        .take(3)
                        .collect::<Vec<_>>()
                        .join(", ")
                })
                .unwrap_or_default();
            Some((call_id, "FileChange".to_string(), detail))
        }
        "mcpToolCall" => {
            let server = item.get("server").and_then(Value::as_str).unwrap_or("mcp");
            let tool = item.get("tool").and_then(Value::as_str).unwrap_or("tool");
            let detail = item
                .get("arguments")
                .map(|v| {
                    let s = v.to_string();
                    if s.len() > 140 {
                        format!("{}…", s.chars().take(140).collect::<String>())
                    } else {
                        s
                    }
                })
                .unwrap_or_default();
            Some((call_id, format!("{server}.{tool}"), detail))
        }
        "dynamicToolCall" => {
            let tool = item.get("tool").and_then(Value::as_str).unwrap_or("tool");
            Some((call_id, tool.to_string(), String::new()))
        }
        "webSearch" => {
            let q = item
                .get("query")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            Some((call_id, "WebSearch".to_string(), q))
        }
        "imageView" => {
            let p = item
                .get("path")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            Some((call_id, "ImageView".to_string(), p))
        }
        "collabAgentToolCall" => {
            let tool = item.get("tool").and_then(Value::as_str).unwrap_or("agent");
            let p = item
                .get("prompt")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            Some((call_id, format!("Agent.{tool}"), p))
        }
        _ => None,
    }
}

fn parse_command_decision_options(
    available: Option<&Value>,
    execpolicy_amendment: Option<&Value>,
) -> Vec<PermissionOption> {
    let mut out = Vec::new();
    if let Some(arr) = available.and_then(Value::as_array) {
        for item in arr {
            if let Some(s) = item.as_str() {
                match s {
                    "accept" => out.push(PermissionOption {
                        id: "accept".to_string(),
                        label: "允许一次".to_string(),
                        kind: "allow_once".to_string(),
                    }),
                    "acceptForSession" => out.push(PermissionOption {
                        id: "acceptForSession".to_string(),
                        label: "本次会话始终允许".to_string(),
                        kind: "allow_always".to_string(),
                    }),
                    "decline" => out.push(PermissionOption {
                        id: "decline".to_string(),
                        label: "拒绝".to_string(),
                        kind: "deny".to_string(),
                    }),
                    "cancel" => out.push(PermissionOption {
                        id: "cancel".to_string(),
                        label: "拒绝并中断".to_string(),
                        kind: "cancel".to_string(),
                    }),
                    _ => {}
                }
            } else if item.is_object()
                && item.get("acceptWithExecpolicyAmendment").is_some()
                && execpolicy_amendment.is_some()
            {
                out.push(PermissionOption {
                    id: "accept_execpolicy".to_string(),
                    label: "记住规则并允许".to_string(),
                    kind: "allow_always".to_string(),
                });
            }
        }
    }
    if out.is_empty() {
        out.push(PermissionOption {
            id: "accept".to_string(),
            label: "允许一次".to_string(),
            kind: "allow_once".to_string(),
        });
        out.push(PermissionOption {
            id: "acceptForSession".to_string(),
            label: "本次会话始终允许".to_string(),
            kind: "allow_always".to_string(),
        });
        out.push(PermissionOption {
            id: "decline".to_string(),
            label: "拒绝".to_string(),
            kind: "deny".to_string(),
        });
    }
    out
}

pub(crate) fn parse_codex_server_request(
    run_id: &str,
    msg: &Value,
) -> Option<(ChatInteractionRequest, PendingInteractionMeta, String)> {
    let rpc_id = msg.get("id")?.clone();
    let method = msg.get("method")?.as_str()?;
    let params = msg.get("params").cloned().unwrap_or_else(|| json!({}));
    let req_id = format!("codex-{}-{}", run_id, rpc_id_key(&rpc_id));

    match method {
        "item/commandExecution/requestApproval" => {
            let item_id = params
                .get("itemId")
                .and_then(Value::as_str)
                .map(ToString::to_string);
            let cmd = params
                .get("command")
                .and_then(Value::as_str)
                .unwrap_or("");
            let cwd = params.get("cwd").and_then(Value::as_str).unwrap_or("");
            let reason = params
                .get("reason")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToString::to_string);
            let execpolicy_amendment = params
                .get("proposedExecpolicyAmendment")
                .filter(|v| v.as_array().is_some_and(|a| !a.is_empty()))
                .cloned();
            let options = parse_command_decision_options(
                params.get("availableDecisions"),
                execpolicy_amendment.as_ref(),
            );
            let req = ChatInteractionRequest {
                run_id: run_id.to_string(),
                request_id: req_id,
                kind: "tool_permission".to_string(),
                tool_name: "Bash".to_string(),
                tool_use_id: item_id,
                input: json!({
                    "command": cmd,
                    "cwd": cwd,
                }),
                questions: Vec::new(),
                description: None,
                decision_reason: reason,
                blocked_path: if cwd.is_empty() {
                    None
                } else {
                    Some(cwd.to_string())
                },
                permission_suggestions: None,
                permission_options: options,
            };
            let meta = PendingInteractionMeta::CodexCommandApproval {
                rpc_id,
                execpolicy_amendment,
            };
            Some((req, meta, "Codex 请求确认执行命令…".to_string()))
        }
        "item/fileChange/requestApproval" => {
            let item_id = params
                .get("itemId")
                .and_then(Value::as_str)
                .map(ToString::to_string);
            let reason = params
                .get("reason")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToString::to_string);
            let grant_root = params
                .get("grantRoot")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToString::to_string);
            let options = vec![
                PermissionOption {
                    id: "accept".to_string(),
                    label: "允许一次".to_string(),
                    kind: "allow_once".to_string(),
                },
                PermissionOption {
                    id: "acceptForSession".to_string(),
                    label: "本次会话始终允许".to_string(),
                    kind: "allow_always".to_string(),
                },
                PermissionOption {
                    id: "decline".to_string(),
                    label: "拒绝".to_string(),
                    kind: "deny".to_string(),
                },
                PermissionOption {
                    id: "cancel".to_string(),
                    label: "拒绝并中断".to_string(),
                    kind: "cancel".to_string(),
                },
            ];
            let req = ChatInteractionRequest {
                run_id: run_id.to_string(),
                request_id: req_id,
                kind: "tool_permission".to_string(),
                tool_name: "FileChange".to_string(),
                tool_use_id: item_id,
                input: json!({
                    "grantRoot": grant_root,
                    "reason": reason,
                }),
                questions: Vec::new(),
                description: None,
                decision_reason: reason,
                blocked_path: grant_root,
                permission_suggestions: None,
                permission_options: options,
            };
            let meta = PendingInteractionMeta::CodexFileChangeApproval { rpc_id };
            Some((req, meta, "Codex 请求确认修改文件…".to_string()))
        }
        "item/permissions/requestApproval" => {
            let item_id = params
                .get("itemId")
                .and_then(Value::as_str)
                .map(ToString::to_string);
            let cwd = params
                .get("cwd")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToString::to_string);
            let reason = params
                .get("reason")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToString::to_string);
            let requested_permissions = params
                .get("permissions")
                .cloned()
                .unwrap_or_else(|| json!({}));
            let options = vec![
                PermissionOption {
                    id: "accept".to_string(),
                    label: "允许本轮".to_string(),
                    kind: "allow_once".to_string(),
                },
                PermissionOption {
                    id: "acceptForSession".to_string(),
                    label: "本次会话始终允许".to_string(),
                    kind: "allow_always".to_string(),
                },
                PermissionOption {
                    id: "decline".to_string(),
                    label: "拒绝".to_string(),
                    kind: "deny".to_string(),
                },
            ];
            let req = ChatInteractionRequest {
                run_id: run_id.to_string(),
                request_id: req_id,
                kind: "tool_permission".to_string(),
                tool_name: "Permissions".to_string(),
                tool_use_id: item_id,
                input: requested_permissions.clone(),
                questions: Vec::new(),
                description: None,
                decision_reason: reason,
                blocked_path: cwd,
                permission_suggestions: None,
                permission_options: options,
            };
            let meta = PendingInteractionMeta::CodexPermissionsApproval {
                rpc_id,
                requested_permissions,
            };
            Some((req, meta, "Codex 请求额外权限…".to_string()))
        }
        "item/tool/requestUserInput" => {
            let item_id = params
                .get("itemId")
                .and_then(Value::as_str)
                .map(ToString::to_string);
            let questions = params
                .get("questions")
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .filter_map(|q| {
                            let id = q
                                .get("id")
                                .and_then(Value::as_str)
                                .map(str::trim)
                                .filter(|s| !s.is_empty())?
                                .to_string();
                            let question = q
                                .get("question")
                                .and_then(Value::as_str)
                                .map(str::trim)
                                .filter(|s| !s.is_empty())?
                                .to_string();
                            let header = q
                                .get("header")
                                .and_then(Value::as_str)
                                .map(str::trim)
                                .unwrap_or("")
                                .to_string();
                            let is_secret = q
                                .get("isSecret")
                                .and_then(Value::as_bool)
                                .unwrap_or(false);
                            let options = q
                                .get("options")
                                .and_then(Value::as_array)
                                .map(|opts| {
                                    opts.iter()
                                        .filter_map(|opt| {
                                            let label = opt
                                                .get("label")
                                                .and_then(Value::as_str)
                                                .map(str::trim)
                                                .filter(|s| !s.is_empty())?
                                                .to_string();
                                            let description = opt
                                                .get("description")
                                                .and_then(Value::as_str)
                                                .map(str::trim)
                                                .unwrap_or("")
                                                .to_string();
                                            Some(InteractionOption {
                                                label,
                                                description,
                                                preview: None,
                                                value: None,
                                            })
                                        })
                                        .collect()
                                })
                                .unwrap_or_default();
                            Some(InteractionQuestion {
                                id: Some(id),
                                question,
                                header,
                                multi_select: false,
                                is_secret,
                                other_field_id: None,
                                options,
                            })
                        })
                        .collect()
                })
                .unwrap_or_default();
            let req = ChatInteractionRequest {
                run_id: run_id.to_string(),
                request_id: req_id,
                kind: "ask_user_question".to_string(),
                tool_name: "RequestUserInput".to_string(),
                tool_use_id: item_id,
                input: params,
                questions,
                description: None,
                decision_reason: None,
                blocked_path: None,
                permission_suggestions: None,
                permission_options: Vec::new(),
            };
            let meta = PendingInteractionMeta::CodexUserInput { rpc_id };
            Some((req, meta, "Codex 正在等待你回答问题…".to_string()))
        }
        "mcpServer/elicitation/request" => {
            let server_name = params
                .get("serverName")
                .and_then(Value::as_str)
                .unwrap_or("MCP")
                .to_string();
            let message = params
                .get("message")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToString::to_string);
            let req = ChatInteractionRequest {
                run_id: run_id.to_string(),
                request_id: req_id,
                kind: "tool_permission".to_string(),
                tool_name: server_name.clone(),
                tool_use_id: None,
                input: params.get("requestedSchema").cloned().unwrap_or(params),
                questions: Vec::new(),
                description: message,
                decision_reason: None,
                blocked_path: None,
                permission_suggestions: None,
                permission_options: vec![
                    PermissionOption {
                        id: "accept".to_string(),
                        label: "允许".to_string(),
                        kind: "allow_once".to_string(),
                    },
                    PermissionOption {
                        id: "decline".to_string(),
                        label: "拒绝".to_string(),
                        kind: "deny".to_string(),
                    },
                ],
            };
            let meta = PendingInteractionMeta::CodexMcpElicitation { rpc_id };
            Some((req, meta, format!("MCP ({server_name}) 请求确认…")))
        }
        _ => None,
    }
}

pub(crate) fn handle_codex_notification(
    run_id: &str,
    method: &str,
    params: &Value,
    state: &mut CodexRpcState,
) -> (Vec<ChatStreamEvent>, Option<String>) {
    let mut events = Vec::new();
    let mut resolved_req_id = None;

    match method {
        "turn/started" => {
            if let Some(tid) = params.pointer("/turn/id").and_then(Value::as_str) {
                state.turn_id = Some(tid.to_string());
            }
            events.push(ChatStreamEvent::Status {
                run_id: run_id.to_string(),
                stage: "thinking".to_string(),
                message: "Codex 正在分析与规划…".to_string(),
            });
        }
        "item/reasoning/textDelta" | "item/reasoning/summaryTextDelta" => {
            if let Some(delta) = params.get("delta").and_then(Value::as_str) {
                if !delta.is_empty() {
                    let payload = if state.needs_thinking_separator {
                        state.needs_thinking_separator = false;
                        format!("\n\n{delta}")
                    } else {
                        delta.to_string()
                    };
                    state.has_emitted_thinking = true;
                    events.push(ChatStreamEvent::ThinkingDelta {
                        run_id: run_id.to_string(),
                        text: payload,
                    });
                }
            }
        }
        "item/agentMessage/delta" => {
            if let Some(delta) = params.get("delta").and_then(Value::as_str) {
                if !delta.is_empty() {
                    let item_id = params
                        .get("itemId")
                        .and_then(Value::as_str)
                        .map(ToString::to_string);
                    let payload = if state.needs_text_separator {
                        state.needs_text_separator = false;
                        format!("\n\n{delta}")
                    } else {
                        delta.to_string()
                    };
                    state.received_text_delta_item = item_id;
                    state.has_emitted_text = true;
                    events.push(ChatStreamEvent::TextDelta {
                        run_id: run_id.to_string(),
                        text: payload,
                    });
                }
            }
        }
        "item/started" => {
            if let Some(item) = params.get("item") {
                let item_type = item.get("type").and_then(Value::as_str).unwrap_or("");
                if item_type == "reasoning" {
                    if state.has_emitted_thinking {
                        state.needs_thinking_separator = true;
                    }
                    events.push(ChatStreamEvent::Status {
                        run_id: run_id.to_string(),
                        stage: "thinking".to_string(),
                        message: "模型正在思考…".to_string(),
                    });
                } else if let Some((call_id, name, detail)) = summarize_codex_item_tool(item) {
                    if state.has_emitted_text {
                        state.needs_text_separator = true;
                    }
                    events.push(ChatStreamEvent::ToolActivity {
                        run_id: run_id.to_string(),
                        call_id: if call_id.is_empty() {
                            None
                        } else {
                            Some(call_id)
                        },
                        name,
                        detail,
                        status: Some("running".to_string()),
                    });
                }
            }
        }
        "item/completed" => {
            if let Some(item) = params.get("item") {
                let item_type = item.get("type").and_then(Value::as_str).unwrap_or("");
                if item_type == "agentMessage" {
                    let item_id = item.get("id").and_then(Value::as_str).map(ToString::to_string);
                    let text = item.get("text").and_then(Value::as_str).unwrap_or("");
                    if !text.is_empty() && state.received_text_delta_item != item_id {
                        let payload = if state.needs_text_separator {
                            state.needs_text_separator = false;
                            format!("\n\n{text}")
                        } else {
                            text.to_string()
                        };
                        if state.has_emitted_text {
                            events.push(ChatStreamEvent::TextDelta {
                                run_id: run_id.to_string(),
                                text: payload,
                            });
                        } else {
                            events.push(ChatStreamEvent::TextReplace {
                                run_id: run_id.to_string(),
                                text: payload,
                            });
                        }
                        state.has_emitted_text = true;
                    }
                } else if let Some((call_id, name, detail)) = summarize_codex_item_tool(item) {
                    let status_str = item
                        .get("status")
                        .and_then(Value::as_str)
                        .unwrap_or("completed");
                    let mapped_status = if matches!(status_str, "failed" | "declined" | "error") {
                        "error"
                    } else {
                        "done"
                    };
                    if state.has_emitted_text {
                        state.needs_text_separator = true;
                    }
                    events.push(ChatStreamEvent::ToolActivity {
                        run_id: run_id.to_string(),
                        call_id: if call_id.is_empty() {
                            None
                        } else {
                            Some(call_id)
                        },
                        name,
                        detail,
                        status: Some(mapped_status.to_string()),
                    });
                }
            }
        }
        "serverRequest/resolved" => {
            if let Some(id_val) = params.get("requestId") {
                let req_id = format!("codex-{}-{}", run_id, rpc_id_key(id_val));
                resolved_req_id = Some(req_id.clone());
                events.push(ChatStreamEvent::InteractionResolved {
                    run_id: run_id.to_string(),
                    request_id: req_id,
                });
            }
        }
        "turn/completed" => {
            state.turn_completed = true;
            let status = params
                .pointer("/turn/status")
                .and_then(Value::as_str)
                .unwrap_or("completed");
            if status == "failed" {
                let msg = params
                    .pointer("/turn/error/message")
                    .or_else(|| params.pointer("/turn/error"))
                    .and_then(Value::as_str)
                    .unwrap_or("Codex 执行失败")
                    .to_string();
                state.turn_error = Some(msg);
            } else if status == "interrupted" {
                state.turn_error = Some("已中断当前轮次".to_string());
            }
        }
        _ => {}
    }

    (events, resolved_req_id)
}

pub(crate) async fn run_codex_interactive_turn(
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

    let (image_paths, extra_dirs, effective_prompt) = collect_effective_attachments(&req, &cwd);
    let search_paths = resolve_login_path().await;
    let bin_path = resolve_executable("codex", &search_paths)
        .ok_or_else(|| anyhow!("未找到可执行文件 `codex`，请确认已安装该 CLI"))?;

    let joined_path = join_paths_prioritizing(&bin_path, &search_paths);
    let (program, prefix_args) = prepare_cli_command(&bin_path, &search_paths);

    let args = vec![
        "app-server".to_string(),
        "--enable".to_string(),
        "default_mode_request_user_input".to_string(),
        "--listen".to_string(),
        "stdio://".to_string(),
    ];
    let preview =
        "codex app-server --enable default_mode_request_user_input --listen stdio://".to_string();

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
        .map_err(|e| anyhow!("启动 `codex app-server` 失败: {e}"))?;

    let (cancel_tx, mut cancel_rx) = oneshot::channel::<()>();
    manager.register_cancel(&req.run_id, cancel_tx);

    let (stdin_tx, mut stdin_rx) = mpsc::unbounded_channel::<String>();
    manager.register_interaction_session(&req.run_id, CliSource::Codex, stdin_tx.clone(), emit.clone());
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
        source: CliSource::Codex,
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
                if trimmed.is_empty() || is_ignorable_cli_stderr(CliSource::Codex, &trimmed) {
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

    let (approval_policy, sandbox_mode, sandbox_policy) =
        map_codex_execution_mode(req.execution_mode, &cwd, &extra_dirs);
    let model = req
        .model
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string);
    let effort_val = map_codex_effort(req.reasoning_effort);
    let resume_nid = req
        .native_session_id
        .as_deref()
        .map(str::trim)
        .filter(|s| is_codex_thread_uuid(s))
        .map(ToString::to_string);

    // Send initialize handshake (send `initialized` after receiving id=1 response)
    let init_msg = json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": "initialize",
        "params": {
            "clientInfo": { "name": "cliorbit", "version": env!("CARGO_PKG_VERSION") },
            "capabilities": { "experimentalApi": true }
        }
    });
    let _ = stdin_tx.send(init_msg.to_string());

    let mut state = CodexRpcState::default();
    let mut cancelled = false;
    let handshake_deadline = tokio::time::Instant::now() + Duration::from_secs(15);

    if let Some(out_pipe) = child.stdout.take() {
        let mut reader = BufReader::new(out_pipe).lines();
        loop {
            let handshake_pending = state.turn_id.is_none() && !state.turn_completed;
            tokio::select! {
                _ = &mut cancel_rx => {
                    cancelled = true;
                    if let (Some(tid), Some(turn_id)) = (state.thread_id.as_ref(), state.turn_id.as_ref()) {
                        let interrupt = json!({
                            "jsonrpc": "2.0",
                            "id": 999,
                            "method": "turn/interrupt",
                            "params": { "threadId": tid, "turnId": turn_id }
                        });
                        let _ = stdin_tx.send(interrupt.to_string());
                        tokio::time::sleep(Duration::from_millis(150)).await;
                    }
                    let _ = child.kill().await;
                    break;
                }
                _ = tokio::time::sleep_until(handshake_deadline), if handshake_pending => {
                    state.turn_error = Some("Codex app-server 启动握手超时，请重试".to_string());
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

                    // Incoming JSON-RPC server request (approval / user input / elicitation)
                    if msg.get("method").is_some() && msg.get("id").is_some() {
                        if let Some((interaction, meta, status_msg)) = parse_codex_server_request(&req.run_id, &msg) {
                            manager.register_pending_interaction(&req.run_id, interaction.request_id.clone(), meta);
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

                    // JSON-RPC responses to our handshake/start/turn requests
                    if let Some(id_num) = msg.get("id").and_then(Value::as_i64) {
                        if let Some(err) = msg.get("error") {
                            let err_msg = err
                                .get("message")
                                .and_then(Value::as_str)
                                .unwrap_or("Codex RPC 错误")
                                .to_string();
                            state.turn_error = Some(err_msg);
                            break;
                        }
                        match id_num {
                            1 => {
                                let _ = stdin_tx.send(
                                    json!({ "jsonrpc": "2.0", "method": "initialized" }).to_string(),
                                );
                                let (method, mut params) = if let Some(ref nid) = resume_nid {
                                    let m = if req.fork_session { "thread/fork" } else { "thread/resume" };
                                    (m, json!({
                                        "threadId": nid,
                                        "cwd": cwd.to_string_lossy().to_string(),
                                        "approvalPolicy": approval_policy,
                                        "sandbox": sandbox_mode,
                                    }))
                                } else {
                                    ("thread/start", json!({
                                        "cwd": cwd.to_string_lossy().to_string(),
                                        "approvalPolicy": approval_policy,
                                        "sandbox": sandbox_mode,
                                    }))
                                };
                                if let Some(ref m) = model {
                                    params["model"] = json!(m);
                                }
                                let _ = stdin_tx.send(json!({
                                    "jsonrpc": "2.0",
                                    "id": 2,
                                    "method": method,
                                    "params": params,
                                }).to_string());
                            }
                            2 => {
                                let Some(tid) = msg.pointer("/result/thread/id").and_then(Value::as_str) else {
                                    state.turn_error = Some("Codex 未返回有效 thread id".to_string());
                                    break;
                                };
                                state.thread_id = Some(tid.to_string());
                                emit(ChatStreamEvent::SessionResolved {
                                    run_id: req.run_id.clone(),
                                    source: CliSource::Codex,
                                    native_session_id: tid.to_string(),
                                    session_id: format!("codex:{tid}"),
                                });
                                let mut input_items: Vec<Value> = image_paths
                                    .iter()
                                    .map(|p| json!({ "type": "localImage", "path": p }))
                                    .collect();
                                input_items.push(json!({ "type": "text", "text": effective_prompt }));
                                let mut params = json!({
                                    "threadId": tid,
                                    "input": input_items,
                                    "cwd": cwd.to_string_lossy().to_string(),
                                    "approvalPolicy": approval_policy,
                                    "sandboxPolicy": sandbox_policy,
                                });
                                if let Some(ref m) = model {
                                    params["model"] = json!(m);
                                }
                                if let Some(eff) = effort_val {
                                    params["effort"] = json!(eff);
                                }
                                let _ = stdin_tx.send(json!({
                                    "jsonrpc": "2.0",
                                    "id": 3,
                                    "method": "turn/start",
                                    "params": params,
                                }).to_string());
                            }
                            3 => {
                                if let Some(turn_id) = msg.pointer("/result/turn/id").and_then(Value::as_str) {
                                    state.turn_id = Some(turn_id.to_string());
                                }
                            }
                            _ => {}
                        }
                        continue;
                    }

                    // JSON-RPC notifications
                    if let Some(method) = msg.get("method").and_then(Value::as_str) {
                        let params = msg.get("params").cloned().unwrap_or_else(|| json!({}));
                        let (events, resolved_req_id) =
                            handle_codex_notification(&req.run_id, method, &params, &mut state);
                        if let Some(rid) = resolved_req_id {
                            manager.remove_pending_interaction(&req.run_id, &rid);
                        }
                        for ev in events {
                            emit(ev);
                        }
                        if state.turn_completed {
                            break;
                        }
                    }
                }
            }
        }
    }

    manager.unregister_interaction_session(&req.run_id);
    drop(local_stdin_tx.take());
    drop(stdin_tx);

    // `codex app-server` is a persistent server; give it a brief chance to close on EOF, then kill.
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

    let native_sid = state.thread_id.or_else(|| {
        if req.fork_session {
            None
        } else {
            req.native_session_id.clone()
        }
    });
    let full_sid = native_sid.as_ref().map(|id| format!("codex:{id}"));
    let error = if cancelled {
        Some("已手动停止生成".to_string())
    } else if let Some(err) = state.turn_error {
        Some(err)
    } else if !state.turn_completed {
        let tail = stderr_lines
            .lock()
            .ok()
            .map(|v| v.join("\n"))
            .unwrap_or_default();
        if tail.is_empty() {
            Some("Codex 会话意外中断".to_string())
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
    fn parses_codex_approvals_and_encodes_wire_responses() {
        let msg = json!({
            "jsonrpc": "2.0",
            "id": 0,
            "method": "item/commandExecution/requestApproval",
            "params": {
                "itemId": "call_1",
                "command": "rm -rf /tmp/demo",
                "cwd": "/tmp",
                "reason": "Needs approval",
                "proposedExecpolicyAmendment": ["rm", "-rf"],
                "availableDecisions": [
                    "accept",
                    "acceptForSession",
                    { "acceptWithExecpolicyAmendment": { "execpolicy_amendment": ["rm", "-rf"] } },
                    "decline",
                    "cancel"
                ]
            }
        });
        let (req, meta, _) = parse_codex_server_request("r1", &msg).unwrap();
        assert_eq!(req.kind, "tool_permission");
        assert_eq!(req.tool_name, "Bash");
        assert_eq!(req.permission_options.len(), 5);
        assert_eq!(req.permission_options[2].id, "accept_execpolicy");

        let wire_exec = build_interaction_wire_response(
            &meta,
            &ChatInteractionResponse {
                run_id: "r1".into(),
                request_id: req.request_id.clone(),
                behavior: "allow".into(),
                tool_use_id: None,
                updated_input: None,
                updated_permissions: None,
                message: None,
                selected_option_id: Some("accept_execpolicy".into()),
                answers: None,
                other_answers: None,
            },
        );
        assert_eq!(wire_exec["id"], 0);
        assert_eq!(
            wire_exec["result"]["decision"]["acceptWithExecpolicyAmendment"]["execpolicy_amendment"],
            json!(["rm", "-rf"])
        );

        let user_input_msg = json!({
            "jsonrpc": "2.0",
            "id": 7,
            "method": "item/tool/requestUserInput",
            "params": {
                "itemId": "call_q",
                "questions": [{
                    "id": "q_env",
                    "header": "环境",
                    "question": "部署到哪个环境？",
                    "isSecret": false,
                    "options": [{ "label": "Staging", "description": "预发" }]
                }]
            }
        });
        let (qreq, qmeta, _) = parse_codex_server_request("r1", &user_input_msg).unwrap();
        assert_eq!(qreq.kind, "ask_user_question");
        assert_eq!(qreq.questions[0].id.as_deref(), Some("q_env"));
        let mut ans = std::collections::HashMap::new();
        ans.insert("q_env".into(), vec!["Staging".into()]);
        let qwire = build_interaction_wire_response(
            &qmeta,
            &ChatInteractionResponse {
                run_id: "r1".into(),
                request_id: qreq.request_id,
                behavior: "allow".into(),
                tool_use_id: None,
                updated_input: None,
                updated_permissions: None,
                message: None,
                selected_option_id: None,
                answers: Some(ans),
                other_answers: None,
            },
        );
        assert_eq!(qwire["id"], 7);
        assert_eq!(qwire["result"]["answers"]["q_env"]["answers"], json!(["Staging"]));
    }

    #[test]
    fn maps_codex_notifications_to_stream_events() {
        let mut st = CodexRpcState::default();
        let (evs1, _) = handle_codex_notification(
            "r1",
            "item/agentMessage/delta",
            &json!({ "itemId": "m1", "delta": "Hello" }),
            &mut st,
        );
        assert!(matches!(evs1.first(), Some(ChatStreamEvent::TextDelta { text, .. }) if text == "Hello"));

        let (evs2, _) = handle_codex_notification(
            "r1",
            "item/started",
            &json!({ "item": { "type": "commandExecution", "id": "c1", "command": "ls" } }),
            &mut st,
        );
        assert!(matches!(evs2.first(), Some(ChatStreamEvent::ToolActivity { name, status: Some(s), .. }) if name == "Bash" && s == "running"));

        let (evs3, _) = handle_codex_notification(
            "r1",
            "item/agentMessage/delta",
            &json!({ "itemId": "m2", "delta": "Done" }),
            &mut st,
        );
        assert!(matches!(evs3.first(), Some(ChatStreamEvent::TextDelta { text, .. }) if text == "\n\nDone"));

        let (evs4, resolved) = handle_codex_notification(
            "r1",
            "serverRequest/resolved",
            &json!({ "requestId": 0 }),
            &mut st,
        );
        assert_eq!(resolved.as_deref(), Some("codex-r1-0"));
        assert!(matches!(evs4.first(), Some(ChatStreamEvent::InteractionResolved { request_id, .. }) if request_id == "codex-r1-0"));

        let _ = handle_codex_notification(
            "r1",
            "turn/completed",
            &json!({ "turn": { "status": "completed" } }),
            &mut st,
        );
        assert!(st.turn_completed);
        assert!(st.turn_error.is_none());
    }
}
