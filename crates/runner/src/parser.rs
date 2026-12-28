use crate::{is_ignorable_cli_stderr, ChatStreamEvent};
use serde_json::Value;
use session_hub_core::CliSource;
use std::collections::HashMap;

pub struct StreamParseState {
    pub source: CliSource,
    pub resolved_native_id: Option<String>,
    pub session_announced: bool,
    pub received_delta: bool,
    pub received_thinking_delta: bool,
    pub has_emitted_text: bool,
    pub needs_text_separator: bool,
    pub has_emitted_thinking: bool,
    pub needs_thinking_separator: bool,
    pub current_agy_step: Option<i64>,
    pub agy_step_received_text_delta: bool,
    pub agy_step_received_thinking_delta: bool,
    pub agy_last_text_snapshot: Option<String>,
    pub agy_last_thinking_snapshot: Option<String>,
    pub codex_last_agent_item_id: Option<String>,
    pub codex_last_agent_text: Option<String>,
    pub tool_names_by_id: HashMap<String, String>,
    pub tool_states_by_id: HashMap<String, String>,
}

impl StreamParseState {
    pub fn new(source: CliSource, initial_native_id: Option<String>) -> Self {
        Self {
            source,
            resolved_native_id: initial_native_id,
            session_announced: false,
            received_delta: false,
            received_thinking_delta: false,
            has_emitted_text: false,
            needs_text_separator: false,
            has_emitted_thinking: false,
            needs_thinking_separator: false,
            current_agy_step: None,
            agy_step_received_text_delta: false,
            agy_step_received_thinking_delta: false,
            agy_last_text_snapshot: None,
            agy_last_thinking_snapshot: None,
            codex_last_agent_item_id: None,
            codex_last_agent_text: None,
            tool_names_by_id: HashMap::new(),
            tool_states_by_id: HashMap::new(),
        }
    }

    fn maybe_announce_session(&mut self, run_id: &str, candidate: Option<&str>) -> Option<ChatStreamEvent> {
        let id = candidate.map(str::trim).filter(|s| !s.is_empty())?;
        let changed = self.resolved_native_id.as_deref() != Some(id);
        if changed || !self.session_announced {
            self.resolved_native_id = Some(id.to_string());
            self.session_announced = true;
            return Some(ChatStreamEvent::SessionResolved {
                run_id: run_id.to_string(),
                source: self.source,
                native_session_id: id.to_string(),
                session_id: format!("{}:{id}", self.source.as_str()),
            });
        }
        None
    }
}

pub fn parse_stream_line(
    run_id: &str,
    raw_line: &str,
    state: &mut StreamParseState,
) -> Vec<ChatStreamEvent> {
    let trimmed = raw_line.trim();
    if trimmed.is_empty() {
        return Vec::new();
    }

    let Ok(val) = serde_json::from_str::<Value>(trimmed) else {
        if is_ignorable_cli_stderr(state.source, trimmed) {
            return Vec::new();
        }
        // Non-JSON plain text fallback
        state.received_delta = true;
        return vec![ChatStreamEvent::TextDelta {
            run_id: run_id.to_string(),
            text: format!("{trimmed}\n"),
        }];
    };

    match state.source {
        CliSource::Claude => parse_claude_event(run_id, &val, state),
        CliSource::Codex => parse_codex_event(run_id, &val, state),
        CliSource::Agy => parse_agy_event(run_id, &val, state),
    }
}

fn parse_claude_event(
    run_id: &str,
    val: &Value,
    state: &mut StreamParseState,
) -> Vec<ChatStreamEvent> {
    let mut events = Vec::new();

    let sid = val.get("session_id").and_then(Value::as_str);
    if let Some(ev) = state.maybe_announce_session(run_id, sid) {
        events.push(ev);
    }

    let ev_type = val.get("type").and_then(Value::as_str).unwrap_or("");
    match ev_type {
        "system" => {
            if val.get("subtype").and_then(Value::as_str) == Some("init") {
                let model_hint = val
                    .get("model")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty());
                let msg = match model_hint {
                    Some(m) => format!("CLI 已就绪 ({m})"),
                    None => "CLI 已就绪，等待模型响应…".to_string(),
                };
                events.push(ChatStreamEvent::Status {
                    run_id: run_id.to_string(),
                    stage: "connected".to_string(),
                    message: msg,
                });
            }
        }
        "stream_event" => {
            if let Some(inner) = val.get("event") {
                let inner_type = inner.get("type").and_then(Value::as_str).unwrap_or("");
                if inner_type == "content_block_delta" {
                    if let Some(delta) = inner.get("delta") {
                        match delta.get("type").and_then(Value::as_str).unwrap_or("") {
                            "text_delta" => {
                                if let Some(t) = delta.get("text").and_then(Value::as_str) {
                                    if !t.is_empty() {
                                        let payload = if state.needs_text_separator {
                                            state.needs_text_separator = false;
                                            format!("\n\n{t}")
                                        } else {
                                            t.to_string()
                                        };
                                        state.received_delta = true;
                                        state.has_emitted_text = true;
                                        events.push(ChatStreamEvent::TextDelta {
                                            run_id: run_id.to_string(),
                                            text: payload,
                                        });
                                    }
                                }
                            }
                            "thinking_delta" => {
                                if let Some(t) = delta.get("thinking").and_then(Value::as_str) {
                                    if !t.is_empty() {
                                        let payload = if state.needs_thinking_separator {
                                            state.needs_thinking_separator = false;
                                            format!("\n\n{t}")
                                        } else {
                                            t.to_string()
                                        };
                                        state.received_thinking_delta = true;
                                        state.has_emitted_thinking = true;
                                        events.push(ChatStreamEvent::ThinkingDelta {
                                            run_id: run_id.to_string(),
                                            text: payload,
                                        });
                                    }
                                }
                            }
                            _ => {}
                        }
                    }
                } else if inner_type == "content_block_start" {
                    if let Some(cb) = inner.get("content_block") {
                        match cb.get("type").and_then(Value::as_str).unwrap_or("") {
                            "thinking" => {
                                if state.has_emitted_thinking {
                                    state.needs_thinking_separator = true;
                                }
                                events.push(ChatStreamEvent::Status {
                                    run_id: run_id.to_string(),
                                    stage: "thinking".to_string(),
                                    message: "模型正在思考…".to_string(),
                                });
                            }
                            "tool_use" => {
                                if state.has_emitted_text {
                                    state.needs_text_separator = true;
                                }
                                let name = cb
                                    .get("name")
                                    .and_then(Value::as_str)
                                    .unwrap_or("tool")
                                    .to_string();
                                let call_id = cb
                                    .get("id")
                                    .and_then(Value::as_str)
                                    .map(|s| s.to_string());
                                if let Some(ref cid) = call_id {
                                    state.tool_names_by_id.insert(cid.clone(), name.clone());
                                }
                                events.push(ChatStreamEvent::ToolActivity {
                                    run_id: run_id.to_string(),
                                    call_id,
                                    name,
                                    detail: String::new(),
                                    status: Some("running".to_string()),
                                });
                            }
                            _ => {}
                        }
                    }
                }
            }
        }
        "assistant" => {
            if let Some(arr) = val.pointer("/message/content").and_then(Value::as_array) {
                for block in arr {
                    match block.get("type").and_then(Value::as_str).unwrap_or("") {
                        "tool_use" => {
                            if state.has_emitted_text {
                                state.needs_text_separator = true;
                            }
                            let name = block
                                .get("name")
                                .and_then(Value::as_str)
                                .unwrap_or("tool")
                                .to_string();
                            let call_id = block
                                .get("id")
                                .and_then(Value::as_str)
                                .map(|s| s.to_string());
                            if let Some(ref cid) = call_id {
                                state.tool_names_by_id.insert(cid.clone(), name.clone());
                            }
                            let detail = block
                                .get("input")
                                .map(summarize_tool_input)
                                .unwrap_or_default();
                            events.push(ChatStreamEvent::ToolActivity {
                                run_id: run_id.to_string(),
                                call_id,
                                name,
                                detail,
                                status: Some("running".to_string()),
                            });
                        }
                        "text" if !state.received_delta => {
                            if let Some(t) = block.get("text").and_then(Value::as_str) {
                                if !t.is_empty() {
                                    state.has_emitted_text = true;
                                    events.push(ChatStreamEvent::TextReplace {
                                        run_id: run_id.to_string(),
                                        text: t.to_string(),
                                    });
                                }
                            }
                        }
                        _ => {}
                    }
                }
            }
        }
        "user" => {
            if let Some(arr) = val.pointer("/message/content").and_then(Value::as_array) {
                let mut completed_any = false;
                for block in arr {
                    if block.get("type").and_then(Value::as_str) == Some("tool_result") {
                        let call_id = block
                            .get("tool_use_id")
                            .and_then(Value::as_str)
                            .map(|s| s.to_string());
                        let is_error = block
                            .get("is_error")
                            .and_then(Value::as_bool)
                            .unwrap_or(false);
                        let name = call_id
                            .as_ref()
                            .and_then(|cid| state.tool_names_by_id.get(cid))
                            .cloned()
                            .unwrap_or_else(|| "tool".to_string());
                        events.push(ChatStreamEvent::ToolActivity {
                            run_id: run_id.to_string(),
                            call_id,
                            name,
                            detail: String::new(),
                            status: Some(if is_error { "error" } else { "done" }.to_string()),
                        });
                        completed_any = true;
                    }
                }
                if completed_any {
                    if state.has_emitted_text {
                        state.needs_text_separator = true;
                    }
                    events.push(ChatStreamEvent::Status {
                        run_id: run_id.to_string(),
                        stage: "thinking".to_string(),
                        message: "工具完成，等待模型下一步…".to_string(),
                    });
                }
            }
        }
        "result" => {
            if val.get("is_error").and_then(Value::as_bool) == Some(true) {
                if let Some(err_msg) = val
                    .get("result")
                    .or_else(|| val.get("error"))
                    .and_then(Value::as_str)
                {
                    if !err_msg.trim().is_empty() {
                        events.push(ChatStreamEvent::StderrLine {
                            run_id: run_id.to_string(),
                            line: err_msg.to_string(),
                        });
                    }
                }
            } else if !state.received_delta {
                if let Some(res) = val.get("result").and_then(Value::as_str) {
                    if !res.trim().is_empty() {
                        events.push(ChatStreamEvent::TextReplace {
                            run_id: run_id.to_string(),
                            text: res.to_string(),
                        });
                    }
                }
            }
        }
        _ => {}
    }

    events
}

fn parse_codex_event(
    run_id: &str,
    val: &Value,
    state: &mut StreamParseState,
) -> Vec<ChatStreamEvent> {
    let mut events = Vec::new();
    let ev_type = val.get("type").and_then(Value::as_str).unwrap_or("");

    match ev_type {
        "thread.started" => {
            let tid = val.get("thread_id").and_then(Value::as_str);
            if let Some(ev) = state.maybe_announce_session(run_id, tid) {
                events.push(ev);
            }
            events.push(ChatStreamEvent::Status {
                run_id: run_id.to_string(),
                stage: "connected".to_string(),
                message: "Codex 会话已连接…".to_string(),
            });
        }
        "turn.started" => {
            events.push(ChatStreamEvent::Status {
                run_id: run_id.to_string(),
                stage: "thinking".to_string(),
                message: "模型分析与规划中…".to_string(),
            });
        }
        "item.started" | "item.updated" | "item.completed" => {
            if let Some(item) = val.get("item") {
                let item_type = item.get("type").and_then(Value::as_str).unwrap_or("");
                let call_id = item.get("id").and_then(Value::as_str).map(|s| s.to_string());
                match item_type {
                    "agent_message" => {
                        if let Some(text) = item.get("text").and_then(Value::as_str) {
                            if !text.is_empty() {
                                if state.codex_last_agent_item_id == call_id
                                    && state.codex_last_agent_text.as_deref() == Some(text)
                                {
                                    // Skip duplicate snapshot for the same item
                                } else if call_id.is_some()
                                    && state.codex_last_agent_item_id.is_some()
                                    && state.codex_last_agent_item_id != call_id
                                {
                                    events.push(ChatStreamEvent::TextDelta {
                                        run_id: run_id.to_string(),
                                        text: format!("\n\n{text}"),
                                    });
                                    state.codex_last_agent_item_id = call_id;
                                    state.codex_last_agent_text = Some(text.to_string());
                                    state.has_emitted_text = true;
                                } else if call_id.is_some()
                                    && state.codex_last_agent_item_id == call_id
                                    && state.has_emitted_text
                                {
                                    if let Some(prev) = state.codex_last_agent_text.as_deref() {
                                        if let Some(suffix) = text.strip_prefix(prev) {
                                            if !suffix.is_empty() {
                                                events.push(ChatStreamEvent::TextDelta {
                                                    run_id: run_id.to_string(),
                                                    text: suffix.to_string(),
                                                });
                                            }
                                        }
                                    }
                                    state.codex_last_agent_text = Some(text.to_string());
                                } else {
                                    events.push(ChatStreamEvent::TextReplace {
                                        run_id: run_id.to_string(),
                                        text: text.to_string(),
                                    });
                                    state.codex_last_agent_item_id = call_id;
                                    state.codex_last_agent_text = Some(text.to_string());
                                }
                            }
                        }
                    }
                    "reasoning" => {
                        if ev_type == "item.started" {
                            events.push(ChatStreamEvent::Status {
                                run_id: run_id.to_string(),
                                stage: "thinking".to_string(),
                                message: "模型正在思考…".to_string(),
                            });
                        } else if ev_type == "item.completed" {
                            if let Some(text) = item.get("text").and_then(Value::as_str) {
                                if !text.is_empty() {
                                    events.push(ChatStreamEvent::ThinkingDelta {
                                        run_id: run_id.to_string(),
                                        text: format!("{text}\n"),
                                    });
                                }
                            }
                        }
                    }
                    "command_execution" => {
                        let cmd = item
                            .get("command")
                            .and_then(Value::as_str)
                            .unwrap_or("shell")
                            .to_string();
                        let raw_status = item.get("status").and_then(Value::as_str).unwrap_or("");
                        let exit_code = item.get("exit_code").and_then(Value::as_i64);
                        let norm_status = if raw_status.eq_ignore_ascii_case("failed")
                            || exit_code.is_some_and(|c| c != 0)
                        {
                            "error"
                        } else if ev_type == "item.completed"
                            || raw_status.eq_ignore_ascii_case("completed")
                        {
                            "done"
                        } else {
                            "running"
                        };
                        let should_emit = match &call_id {
                            Some(cid) => {
                                state.tool_states_by_id.get(cid).map(String::as_str)
                                    != Some(norm_status)
                            }
                            None => true,
                        };
                        if should_emit {
                            if let Some(ref cid) = call_id {
                                state
                                    .tool_states_by_id
                                    .insert(cid.clone(), norm_status.to_string());
                            }
                            events.push(ChatStreamEvent::ToolActivity {
                                run_id: run_id.to_string(),
                                call_id,
                                name: "command".to_string(),
                                detail: cmd.chars().take(140).collect(),
                                status: Some(norm_status.to_string()),
                            });
                        }
                    }
                    "mcp_tool_call" | "file_change" | "web_search" => {
                        let name = item
                            .get("tool")
                            .or_else(|| item.get("name"))
                            .and_then(Value::as_str)
                            .unwrap_or(item_type)
                            .to_string();
                        let detail = item
                            .get("query")
                            .or_else(|| item.get("path"))
                            .and_then(Value::as_str)
                            .map(|s| s.chars().take(140).collect())
                            .or_else(|| {
                                item.get("changes")
                                    .and_then(Value::as_array)
                                    .map(|arr| {
                                        let paths: Vec<&str> = arr
                                            .iter()
                                            .filter_map(|c| c.get("path").and_then(Value::as_str))
                                            .take(3)
                                            .collect();
                                        paths.join(", ")
                                    })
                            })
                            .unwrap_or_default();
                        let raw_status = item.get("status").and_then(Value::as_str).unwrap_or("");
                        let norm_status = if raw_status.eq_ignore_ascii_case("failed")
                            || item.get("error").is_some_and(|e| !e.is_null())
                        {
                            "error"
                        } else if ev_type == "item.completed"
                            || raw_status.eq_ignore_ascii_case("completed")
                        {
                            "done"
                        } else {
                            "running"
                        };
                        let should_emit = match &call_id {
                            Some(cid) => {
                                state.tool_states_by_id.get(cid).map(String::as_str)
                                    != Some(norm_status)
                            }
                            None => true,
                        };
                        if should_emit {
                            if let Some(ref cid) = call_id {
                                state
                                    .tool_states_by_id
                                    .insert(cid.clone(), norm_status.to_string());
                            }
                            events.push(ChatStreamEvent::ToolActivity {
                                run_id: run_id.to_string(),
                                call_id,
                                name,
                                detail,
                                status: Some(norm_status.to_string()),
                            });
                        }
                    }
                    _ => {}
                }
            }
        }
        "error" | "turn.failed" => {
            if let Some(msg) = val
                .get("message")
                .or_else(|| val.pointer("/error/message"))
                .and_then(Value::as_str)
            {
                if !is_ignorable_cli_stderr(CliSource::Codex, msg) {
                    events.push(ChatStreamEvent::StderrLine {
                        run_id: run_id.to_string(),
                        line: msg.to_string(),
                    });
                }
            }
        }
        _ => {}
    }

    events
}

fn parse_agy_event(
    run_id: &str,
    val: &Value,
    state: &mut StreamParseState,
) -> Vec<ChatStreamEvent> {
    let mut events = Vec::new();

    let sid = val
        .get("session_id")
        .or_else(|| val.get("conversation_id"))
        .or_else(|| val.get("conversationId"))
        .or_else(|| val.get("cascade_id"))
        .or_else(|| val.get("cascadeId"))
        .or_else(|| val.get("trajectory_id"))
        .or_else(|| val.get("trajectoryId"))
        .or_else(|| val.pointer("/step_update/conversation_id"))
        .or_else(|| val.pointer("/result/conversation_id"))
        .or_else(|| val.pointer("/init/conversation_id"))
        .and_then(Value::as_str);
    if let Some(ev) = state.maybe_announce_session(run_id, sid) {
        events.push(ev);
    }

    // Native `agy --output-format stream-json` uses top-level `"event": "init" | "step_update" | "result" | "error"`.
    if let Some(ev_name) = val.get("event").and_then(Value::as_str) {
        match ev_name {
            "init" => {
                events.push(ChatStreamEvent::Status {
                    run_id: run_id.to_string(),
                    stage: "connected".to_string(),
                    message: "Antigravity 会话已初始化…".to_string(),
                });
            }
            "step_update" => {
                if let Some(su) = val.get("step_update") {
                    let step_type = su.get("step_type").and_then(Value::as_str).unwrap_or("");
                    let step_state = su.get("state").and_then(Value::as_str).unwrap_or("");
                    let step_index = su.get("step_index").and_then(Value::as_i64);

                    match step_type {
                        "agent_response" => {
                            if step_index.is_some() && step_index != state.current_agy_step {
                                if state.agy_step_received_text_delta
                                    || state.agy_last_text_snapshot.is_some()
                                {
                                    state.has_emitted_text = true;
                                    state.needs_text_separator = true;
                                }
                                if state.agy_step_received_thinking_delta
                                    || state.agy_last_thinking_snapshot.is_some()
                                {
                                    state.has_emitted_thinking = true;
                                    state.needs_thinking_separator = true;
                                }
                                state.current_agy_step = step_index;
                                state.agy_step_received_text_delta = false;
                                state.agy_step_received_thinking_delta = false;
                                state.agy_last_text_snapshot = None;
                                state.agy_last_thinking_snapshot = None;
                            }

                            let mut emitted_content = false;
                            if let Some(thinking_delta) =
                                su.get("thinking_delta").and_then(Value::as_str)
                            {
                                if !thinking_delta.is_empty() {
                                    let payload = if state.needs_thinking_separator {
                                        state.needs_thinking_separator = false;
                                        format!("\n\n{thinking_delta}")
                                    } else {
                                        thinking_delta.to_string()
                                    };
                                    emitted_content = true;
                                    state.received_thinking_delta = true;
                                    state.agy_step_received_thinking_delta = true;
                                    state.has_emitted_thinking = true;
                                    events.push(ChatStreamEvent::ThinkingDelta {
                                        run_id: run_id.to_string(),
                                        text: payload,
                                    });
                                }
                            } else if !state.agy_step_received_thinking_delta {
                                if let Some(full) = su.get("thinking").and_then(Value::as_str) {
                                    if !full.is_empty() {
                                        emitted_content = true;
                                        if state.agy_last_thinking_snapshot.as_deref()
                                            != Some(full)
                                        {
                                            if !state.has_emitted_thinking {
                                                events.push(ChatStreamEvent::ThinkingReplace {
                                                    run_id: run_id.to_string(),
                                                    text: full.to_string(),
                                                });
                                            } else if let Some(suffix) = state
                                                .agy_last_thinking_snapshot
                                                .as_deref()
                                                .and_then(|prev| full.strip_prefix(prev))
                                            {
                                                if !suffix.is_empty() {
                                                    events.push(ChatStreamEvent::ThinkingDelta {
                                                        run_id: run_id.to_string(),
                                                        text: suffix.to_string(),
                                                    });
                                                }
                                            } else {
                                                let payload = if state.needs_thinking_separator {
                                                    state.needs_thinking_separator = false;
                                                    format!("\n\n{full}")
                                                } else {
                                                    full.to_string()
                                                };
                                                events.push(ChatStreamEvent::ThinkingDelta {
                                                    run_id: run_id.to_string(),
                                                    text: payload,
                                                });
                                            }
                                            state.agy_last_thinking_snapshot =
                                                Some(full.to_string());
                                        }
                                    }
                                }
                            }

                            if let Some(delta) = su.get("text_delta").and_then(Value::as_str) {
                                if !delta.is_empty() {
                                    let payload = if state.needs_text_separator {
                                        state.needs_text_separator = false;
                                        format!("\n\n{delta}")
                                    } else {
                                        delta.to_string()
                                    };
                                    emitted_content = true;
                                    state.received_delta = true;
                                    state.agy_step_received_text_delta = true;
                                    state.has_emitted_text = true;
                                    events.push(ChatStreamEvent::TextDelta {
                                        run_id: run_id.to_string(),
                                        text: payload,
                                    });
                                }
                            } else if !state.agy_step_received_text_delta {
                                if let Some(text) = su
                                    .get("text")
                                    .or_else(|| su.get("content"))
                                    .and_then(Value::as_str)
                                {
                                    if !text.trim().is_empty() {
                                        emitted_content = true;
                                        if state.agy_last_text_snapshot.as_deref() != Some(text) {
                                            if !state.has_emitted_text {
                                                events.push(ChatStreamEvent::TextReplace {
                                                    run_id: run_id.to_string(),
                                                    text: text.to_string(),
                                                });
                                            } else if let Some(suffix) = state
                                                .agy_last_text_snapshot
                                                .as_deref()
                                                .and_then(|prev| text.strip_prefix(prev))
                                            {
                                                if !suffix.is_empty() {
                                                    events.push(ChatStreamEvent::TextDelta {
                                                        run_id: run_id.to_string(),
                                                        text: suffix.to_string(),
                                                    });
                                                }
                                            } else {
                                                let payload = if state.needs_text_separator {
                                                    state.needs_text_separator = false;
                                                    format!("\n\n{text}")
                                                } else {
                                                    text.to_string()
                                                };
                                                events.push(ChatStreamEvent::TextDelta {
                                                    run_id: run_id.to_string(),
                                                    text: payload,
                                                });
                                            }
                                            state.agy_last_text_snapshot = Some(text.to_string());
                                        }
                                    }
                                }
                            }
                            if !emitted_content && step_state == "ACTIVE" {
                                events.push(ChatStreamEvent::Status {
                                    run_id: run_id.to_string(),
                                    stage: "thinking".to_string(),
                                    message: "模型思考与组织回复中…".to_string(),
                                });
                            }
                        }
                        "tool" => {
                            if state.has_emitted_text || state.agy_last_text_snapshot.is_some() {
                                state.needs_text_separator = true;
                            }
                            let norm_status = if step_state.eq_ignore_ascii_case("ERROR")
                                || step_state.eq_ignore_ascii_case("FAILED")
                            {
                                "error"
                            } else if step_state.eq_ignore_ascii_case("DONE")
                                || step_state.eq_ignore_ascii_case("COMPLETED")
                            {
                                "done"
                            } else {
                                "running"
                            };
                            let call_id = step_index.map(|i| format!("agy-step-{i}"));
                            let should_emit = match &call_id {
                                Some(cid) => {
                                    state.tool_states_by_id.get(cid).map(String::as_str)
                                        != Some(norm_status)
                                }
                                None => true,
                            };
                            if should_emit {
                                if let Some(ref cid) = call_id {
                                    state
                                        .tool_states_by_id
                                        .insert(cid.clone(), norm_status.to_string());
                                }
                                let name = su
                                    .get("tool_name")
                                    .or_else(|| su.pointer("/tool_info/name"))
                                    .and_then(Value::as_str)
                                    .unwrap_or("tool")
                                    .to_string();
                                let detail = format_agy_tool_detail(su);
                                events.push(ChatStreamEvent::ToolActivity {
                                    run_id: run_id.to_string(),
                                    call_id,
                                    name,
                                    detail,
                                    status: Some(norm_status.to_string()),
                                });
                            }
                        }
                        _ => {}
                    }

                    if step_state == "ERROR" {
                        if let Some(err_msg) = su
                            .get("error")
                            .or_else(|| su.get("message"))
                            .and_then(Value::as_str)
                        {
                            if !err_msg.trim().is_empty() {
                                events.push(ChatStreamEvent::StderrLine {
                                    run_id: run_id.to_string(),
                                    line: err_msg.to_string(),
                                });
                            }
                        }
                    }
                }
            }
            "result" => {
                if let Some(res) = val.get("result") {
                    let status = res.get("status").and_then(Value::as_str).unwrap_or("");
                    let err_msg = res
                        .get("error")
                        .or_else(|| res.pointer("/error/message"))
                        .and_then(Value::as_str)
                        .filter(|s| !s.trim().is_empty());

                    if status.eq_ignore_ascii_case("ERROR")
                        || status.eq_ignore_ascii_case("FAILED")
                        || err_msg.is_some()
                    {
                        let msg = err_msg.unwrap_or("agy 执行返回错误状态");
                        events.push(ChatStreamEvent::StderrLine {
                            run_id: run_id.to_string(),
                            line: msg.to_string(),
                        });
                    } else if !state.received_delta
                        && !state.has_emitted_text
                        && state.agy_last_text_snapshot.is_none()
                    {
                        if let Some(resp) = res
                            .get("response")
                            .or_else(|| res.get("text"))
                            .and_then(Value::as_str)
                        {
                            if !resp.trim().is_empty() {
                                events.push(ChatStreamEvent::TextReplace {
                                    run_id: run_id.to_string(),
                                    text: resp.to_string(),
                                });
                            }
                        }
                    }
                }
            }
            "error" => {
                if let Some(msg) = val
                    .get("message")
                    .or_else(|| val.get("error"))
                    .or_else(|| val.pointer("/error/message"))
                    .and_then(Value::as_str)
                {
                    if !msg.trim().is_empty() {
                        events.push(ChatStreamEvent::StderrLine {
                            run_id: run_id.to_string(),
                            line: msg.to_string(),
                        });
                    }
                }
            }
            _ => {}
        }
        return events;
    }

    // Legacy / Claude-compatible `"type"` schema fallback
    let ev_type = val.get("type").and_then(Value::as_str).unwrap_or("");
    match ev_type {
        "error" => {
            if let Some(msg) = val
                .get("message")
                .or_else(|| val.get("error"))
                .or_else(|| val.pointer("/error/message"))
                .and_then(Value::as_str)
            {
                if !msg.trim().is_empty() {
                    events.push(ChatStreamEvent::StderrLine {
                        run_id: run_id.to_string(),
                        line: msg.to_string(),
                    });
                }
            }
        }
        "stream_event" | "assistant" | "result" => {
            events.extend(parse_claude_event(run_id, val, state));
        }
        "text" | "text_delta" | "content_delta" | "delta" => {
            if let Some(t) = val
                .get("text")
                .or_else(|| val.get("delta"))
                .or_else(|| val.get("content"))
                .and_then(Value::as_str)
            {
                if !t.is_empty() {
                    state.received_delta = true;
                    events.push(ChatStreamEvent::TextDelta {
                        run_id: run_id.to_string(),
                        text: t.to_string(),
                    });
                }
            }
        }
        "thinking_delta" => {
            if let Some(t) = val
                .get("thinking")
                .or_else(|| val.get("text"))
                .and_then(Value::as_str)
            {
                if !t.is_empty() {
                    state.received_thinking_delta = true;
                    events.push(ChatStreamEvent::ThinkingDelta {
                        run_id: run_id.to_string(),
                        text: t.to_string(),
                    });
                }
            }
        }
        "thinking" => {
            if !state.received_thinking_delta {
                if let Some(t) = val
                    .get("thinking")
                    .or_else(|| val.get("text"))
                    .and_then(Value::as_str)
                {
                    if !t.is_empty() {
                        events.push(ChatStreamEvent::ThinkingReplace {
                            run_id: run_id.to_string(),
                            text: t.to_string(),
                        });
                    }
                }
            }
        }
        "tool_call" | "tool_use" => {
            let name = val
                .get("name")
                .and_then(Value::as_str)
                .unwrap_or("tool")
                .to_string();
            let call_id = val
                .get("id")
                .or_else(|| val.get("call_id"))
                .and_then(Value::as_str)
                .map(|s| s.to_string());
            let detail = val
                .get("args")
                .or_else(|| val.get("input"))
                .map(summarize_tool_input)
                .unwrap_or_default();
            events.push(ChatStreamEvent::ToolActivity {
                run_id: run_id.to_string(),
                call_id,
                name,
                detail,
                status: Some("running".to_string()),
            });
        }
        _ => {
            // Lenient fallback for structured planner response events
            if !state.received_thinking_delta {
                if let Some(t) = val.get("thinking").and_then(Value::as_str) {
                    if !t.trim().is_empty() {
                        events.push(ChatStreamEvent::ThinkingDelta {
                            run_id: run_id.to_string(),
                            text: format!("{t}\n"),
                        });
                    }
                }
            }
            if let Some(c) = val.get("content").and_then(Value::as_str) {
                if !c.trim().is_empty() && !state.received_delta {
                    events.push(ChatStreamEvent::TextReplace {
                        run_id: run_id.to_string(),
                        text: c.to_string(),
                    });
                }
            }
        }
    }

    events
}

fn summarize_tool_input(params: &Value) -> String {
    for key in [
        "CommandLine",
        "command",
        "file_path",
        "Path",
        "path",
        "pattern",
        "Query",
        "query",
        "SearchPath",
        "DirectoryPath",
        "url",
        "description",
        "prompt",
    ] {
        if let Some(v) = params.get(key).and_then(Value::as_str) {
            let trimmed = v.trim();
            if !trimmed.is_empty() {
                return trimmed.chars().take(140).collect();
            }
        }
    }
    let s = params.to_string();
    if s == "{}" || s == "null" {
        String::new()
    } else {
        s.chars().take(140).collect()
    }
}

fn format_agy_tool_detail(step_update: &Value) -> String {
    if let Some(params) = step_update.pointer("/tool_info/parameters") {
        let summarized = summarize_tool_input(params);
        if !summarized.is_empty() {
            return summarized;
        }
    }
    step_update
        .pointer("/tool_info/output")
        .and_then(Value::as_str)
        .map(|s| s.chars().take(140).collect())
        .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_claude_stream_json_events() {
        let mut st = StreamParseState::new(CliSource::Claude, None);
        let evs1 = parse_stream_line(
            "run1",
            r#"{"type":"system","subtype":"init","session_id":"uuid-1"}"#,
            &mut st,
        );
        assert!(matches!(
            evs1.first(),
            Some(ChatStreamEvent::SessionResolved { session_id, .. }) if session_id == "claude:uuid-1"
        ));

        let evs2 = parse_stream_line(
            "run1",
            r#"{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"Hello "}}}"#,
            &mut st,
        );
        assert!(matches!(
            evs2.first(),
            Some(ChatStreamEvent::TextDelta { text, .. }) if text == "Hello "
        ));
    }

    #[test]
    fn parses_codex_exec_json_events() {
        let mut st = StreamParseState::new(CliSource::Codex, None);
        let evs1 = parse_stream_line(
            "run2",
            r#"{"type":"thread.started","thread_id":"019d-test"}"#,
            &mut st,
        );
        assert!(matches!(
            evs1.first(),
            Some(ChatStreamEvent::SessionResolved { session_id, .. }) if session_id == "codex:019d-test"
        ));

        let evs2 = parse_stream_line(
            "run2",
            r#"{"type":"item.completed","item":{"type":"agent_message","text":"All tests pass."}}"#,
            &mut st,
        );
        assert!(matches!(
            evs2.first(),
            Some(ChatStreamEvent::TextReplace { text, .. }) if text == "All tests pass."
        ));
    }

    #[test]
    fn parses_agy_native_stream_json_events() {
        let mut st = StreamParseState::new(CliSource::Agy, None);

        let evs_init = parse_stream_line(
            "run3",
            r#"{"event":"init","conversation_id":"conv-agy-1","init":{"cwd":"/tmp"}}"#,
            &mut st,
        );
        assert!(matches!(
            evs_init.first(),
            Some(ChatStreamEvent::SessionResolved { session_id, .. }) if session_id == "agy:conv-agy-1"
        ));

        let evs_tool_active = parse_stream_line(
            "run3",
            r#"{"event":"step_update","step_update":{"conversation_id":"conv-agy-1","step_index":5,"state":"ACTIVE","step_type":"tool","tool_name":"read_file","tool_info":{"name":"read_file","parameters":{"Path":"/tmp/Cargo.toml"}}}}"#,
            &mut st,
        );
        assert!(matches!(
            evs_tool_active.first(),
            Some(ChatStreamEvent::ToolActivity { name, detail, .. }) if name == "read_file" && detail == "/tmp/Cargo.toml"
        ));

        // DONE transition for the same tool step updates its status to "done"
        let evs_tool_done = parse_stream_line(
            "run3",
            r#"{"event":"step_update","step_update":{"conversation_id":"conv-agy-1","step_index":5,"state":"DONE","step_type":"tool","tool_name":"read_file","tool_info":{"name":"read_file","output":"ok"}}}"#,
            &mut st,
        );
        assert!(matches!(
            evs_tool_done.first(),
            Some(ChatStreamEvent::ToolActivity { call_id, status, .. })
                if call_id.as_deref() == Some("agy-step-5") && status.as_deref() == Some("done")
        ));

        // Duplicate DONE for the same tool step should not spam again
        let evs_tool_done_dup = parse_stream_line(
            "run3",
            r#"{"event":"step_update","step_update":{"conversation_id":"conv-agy-1","step_index":5,"state":"DONE","step_type":"tool","tool_name":"read_file","tool_info":{"name":"read_file","output":"ok"}}}"#,
            &mut st,
        );
        assert!(evs_tool_done_dup.is_empty());

        let evs_delta = parse_stream_line(
            "run3",
            r#"{"event":"step_update","step_update":{"conversation_id":"conv-agy-1","step_index":6,"state":"ACTIVE","step_type":"agent_response","text_delta":"Hello world"}}"#,
            &mut st,
        );
        assert!(matches!(
            evs_delta.first(),
            Some(ChatStreamEvent::TextDelta { text, .. }) if text == "Hello world"
        ));

        // Result after deltas should not overwrite streamed text
        let evs_result = parse_stream_line(
            "run3",
            r#"{"event":"result","result":{"conversation_id":"conv-agy-1","status":"SUCCESS","response":"Hello world"}}"#,
            &mut st,
        );
        assert!(evs_result.is_empty());

        // Result when no deltas were received should populate text
        let mut st_nodelta = StreamParseState::new(CliSource::Agy, None);
        let evs_fallback = parse_stream_line(
            "run4",
            r#"{"event":"result","result":{"conversation_id":"conv-agy-2","status":"SUCCESS","response":"Final answer"}}"#,
            &mut st_nodelta,
        );
        assert!(evs_fallback.iter().any(|e| matches!(e, ChatStreamEvent::SessionResolved { session_id, .. } if session_id == "agy:conv-agy-2")));
        assert!(evs_fallback.iter().any(|e| matches!(e, ChatStreamEvent::TextReplace { text, .. } if text == "Final answer")));
    }

    #[test]
    fn agy_thinking_delta_followed_by_done_snapshot_does_not_duplicate() {
        let mut st = StreamParseState::new(CliSource::Agy, None);
        let e1 = parse_stream_line(
            "r1",
            r#"{"event":"step_update","step_update":{"step_index":1,"state":"ACTIVE","step_type":"agent_response","thinking_delta":"Plan "}}"#,
            &mut st,
        );
        let e2 = parse_stream_line(
            "r1",
            r#"{"event":"step_update","step_update":{"step_index":1,"state":"ACTIVE","step_type":"agent_response","thinking_delta":"now"}}"#,
            &mut st,
        );
        let e3 = parse_stream_line(
            "r1",
            r#"{"event":"step_update","step_update":{"step_index":1,"state":"DONE","step_type":"agent_response","thinking":"Plan now"}}"#,
            &mut st,
        );
        assert!(matches!(e1.first(), Some(ChatStreamEvent::ThinkingDelta { text, .. }) if text == "Plan "));
        assert!(matches!(e2.first(), Some(ChatStreamEvent::ThinkingDelta { text, .. }) if text == "now"));
        assert!(e3.is_empty());
    }

    #[test]
    fn agy_snapshot_thinking_replaces_and_skips_duplicate() {
        let mut st = StreamParseState::new(CliSource::Agy, None);
        let e1 = parse_stream_line(
            "r2",
            r#"{"event":"step_update","step_update":{"step_index":1,"state":"ACTIVE","step_type":"agent_response","thinking":"Thinking v1"}}"#,
            &mut st,
        );
        let e2 = parse_stream_line(
            "r2",
            r#"{"event":"step_update","step_update":{"step_index":1,"state":"DONE","step_type":"agent_response","thinking":"Thinking v1"}}"#,
            &mut st,
        );
        assert!(matches!(e1.first(), Some(ChatStreamEvent::ThinkingReplace { text, .. }) if text == "Thinking v1"));
        assert!(e2.is_empty());
    }

    #[test]
    fn agy_multistep_response_preserves_second_step_snapshot_with_separator() {
        let mut st = StreamParseState::new(CliSource::Agy, None);
        let e1 = parse_stream_line(
            "r3",
            r#"{"event":"step_update","step_update":{"step_index":1,"state":"ACTIVE","step_type":"agent_response","text_delta":"Checking..."}}"#,
            &mut st,
        );
        let _ = parse_stream_line(
            "r3",
            r#"{"event":"step_update","step_update":{"step_index":2,"state":"DONE","step_type":"tool","tool_name":"read_file"}}"#,
            &mut st,
        );
        let e3 = parse_stream_line(
            "r3",
            r#"{"event":"step_update","step_update":{"step_index":3,"state":"DONE","step_type":"agent_response","text":"Done!"}}"#,
            &mut st,
        );
        assert!(matches!(e1.first(), Some(ChatStreamEvent::TextDelta { text, .. }) if text == "Checking..."));
        assert!(matches!(e3.first(), Some(ChatStreamEvent::TextDelta { text, .. }) if text == "\n\nDone!"));
    }

    #[test]
    fn claude_inserts_separator_between_text_deltas_across_tool_call() {
        let mut st = StreamParseState::new(CliSource::Claude, None);
        let e1 = parse_stream_line(
            "r4",
            r#"{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"Checking"}}}"#,
            &mut st,
        );
        let _ = parse_stream_line(
            "r4",
            r#"{"type":"stream_event","event":{"type":"content_block_start","content_block":{"type":"tool_use","id":"t1","name":"Bash"}}}"#,
            &mut st,
        );
        let e3 = parse_stream_line(
            "r4",
            r#"{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"Finished"}}}"#,
            &mut st,
        );
        assert!(matches!(e1.first(), Some(ChatStreamEvent::TextDelta { text, .. }) if text == "Checking"));
        assert!(matches!(e3.first(), Some(ChatStreamEvent::TextDelta { text, .. }) if text == "\n\nFinished"));
    }

    #[test]
    fn codex_dedups_same_item_and_separates_distinct_agent_messages() {
        let mut st = StreamParseState::new(CliSource::Codex, None);
        let e1 = parse_stream_line(
            "r5",
            r#"{"type":"item.updated","item":{"id":"m1","type":"agent_message","text":"Step 1"}}"#,
            &mut st,
        );
        let e2 = parse_stream_line(
            "r5",
            r#"{"type":"item.completed","item":{"id":"m1","type":"agent_message","text":"Step 1"}}"#,
            &mut st,
        );
        let e3 = parse_stream_line(
            "r5",
            r#"{"type":"item.completed","item":{"id":"m2","type":"agent_message","text":"Step 2"}}"#,
            &mut st,
        );
        assert!(matches!(e1.first(), Some(ChatStreamEvent::TextReplace { text, .. }) if text == "Step 1"));
        assert!(e2.is_empty());
        assert!(matches!(e3.first(), Some(ChatStreamEvent::TextDelta { text, .. }) if text == "\n\nStep 2"));
    }
}
