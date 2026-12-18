use crate::ChatStreamEvent;
use serde_json::Value;
use session_hub_core::CliSource;

pub struct StreamParseState {
    pub source: CliSource,
    pub resolved_native_id: Option<String>,
    pub session_announced: bool,
    pub received_delta: bool,
}

impl StreamParseState {
    pub fn new(source: CliSource, initial_native_id: Option<String>) -> Self {
        Self {
            source,
            resolved_native_id: initial_native_id,
            session_announced: false,
            received_delta: false,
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
        "stream_event" => {
            if let Some(inner) = val.get("event") {
                let inner_type = inner.get("type").and_then(Value::as_str).unwrap_or("");
                if inner_type == "content_block_delta" {
                    if let Some(delta) = inner.get("delta") {
                        match delta.get("type").and_then(Value::as_str).unwrap_or("") {
                            "text_delta" => {
                                if let Some(t) = delta.get("text").and_then(Value::as_str) {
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
                                if let Some(t) = delta.get("thinking").and_then(Value::as_str) {
                                    if !t.is_empty() {
                                        events.push(ChatStreamEvent::ThinkingDelta {
                                            run_id: run_id.to_string(),
                                            text: t.to_string(),
                                        });
                                    }
                                }
                            }
                            _ => {}
                        }
                    }
                } else if inner_type == "content_block_start" {
                    if let Some(cb) = inner.get("content_block") {
                        if cb.get("type").and_then(Value::as_str) == Some("tool_use") {
                            let name = cb
                                .get("name")
                                .and_then(Value::as_str)
                                .unwrap_or("tool")
                                .to_string();
                            events.push(ChatStreamEvent::ToolActivity {
                                run_id: run_id.to_string(),
                                name,
                                detail: "正在调用工具…".to_string(),
                            });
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
                            let name = block
                                .get("name")
                                .and_then(Value::as_str)
                                .unwrap_or("tool")
                                .to_string();
                            let detail = block
                                .get("input")
                                .map(|v| {
                                    let s = v.to_string();
                                    s.chars().take(120).collect::<String>()
                                })
                                .unwrap_or_default();
                            events.push(ChatStreamEvent::ToolActivity {
                                run_id: run_id.to_string(),
                                name,
                                detail,
                            });
                        }
                        "text" if !state.received_delta => {
                            if let Some(t) = block.get("text").and_then(Value::as_str) {
                                if !t.is_empty() {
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
        }
        "item.started" | "item.updated" | "item.completed" => {
            if let Some(item) = val.get("item") {
                let item_type = item.get("type").and_then(Value::as_str).unwrap_or("");
                match item_type {
                    "agent_message" => {
                        if let Some(text) = item.get("text").and_then(Value::as_str) {
                            if !text.is_empty() {
                                events.push(ChatStreamEvent::TextReplace {
                                    run_id: run_id.to_string(),
                                    text: text.to_string(),
                                });
                            }
                        }
                    }
                    "reasoning" => {
                        if ev_type == "item.completed" {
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
                        let status = item
                            .get("status")
                            .and_then(Value::as_str)
                            .unwrap_or(ev_type);
                        events.push(ChatStreamEvent::ToolActivity {
                            run_id: run_id.to_string(),
                            name: "command".to_string(),
                            detail: format!("[{status}] {cmd}"),
                        });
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
                            .or_else(|| item.get("status"))
                            .and_then(Value::as_str)
                            .unwrap_or("")
                            .to_string();
                        events.push(ChatStreamEvent::ToolActivity {
                            run_id: run_id.to_string(),
                            name,
                            detail,
                        });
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
                events.push(ChatStreamEvent::StderrLine {
                    run_id: run_id.to_string(),
                    line: msg.to_string(),
                });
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
        .and_then(Value::as_str);
    if let Some(ev) = state.maybe_announce_session(run_id, sid) {
        events.push(ev);
    }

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
        "thinking" | "thinking_delta" => {
            if let Some(t) = val
                .get("thinking")
                .or_else(|| val.get("text"))
                .and_then(Value::as_str)
            {
                if !t.is_empty() {
                    events.push(ChatStreamEvent::ThinkingDelta {
                        run_id: run_id.to_string(),
                        text: t.to_string(),
                    });
                }
            }
        }
        "tool_call" | "tool_use" => {
            let name = val
                .get("name")
                .and_then(Value::as_str)
                .unwrap_or("tool")
                .to_string();
            let detail = val
                .get("args")
                .or_else(|| val.get("input"))
                .map(|v| v.to_string().chars().take(120).collect())
                .unwrap_or_default();
            events.push(ChatStreamEvent::ToolActivity {
                run_id: run_id.to_string(),
                name,
                detail,
            });
        }
        _ => {
            // Lenient fallback for structured planner response events
            if let Some(t) = val.get("thinking").and_then(Value::as_str) {
                if !t.trim().is_empty() {
                    events.push(ChatStreamEvent::ThinkingDelta {
                        run_id: run_id.to_string(),
                        text: format!("{t}\n"),
                    });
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
}
