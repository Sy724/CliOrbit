use crate::models::{StageVerdict, VerdictConfidence, VerdictDecision};
use serde::Deserialize;

pub const VERDICT_START: &str = "<<<WORKFLOW_VERDICT";
pub const VERDICT_END: &str = "WORKFLOW_VERDICT>>>";
pub const VERDICT_PROTOCOL_HEAD: &str = "请在你的回复最末尾严格附加以下结构化结论块";

pub fn verdict_protocol_instruction() -> &'static str {
    "\n\n---\n请在你的回复最末尾严格附加以下结构化结论块（JSON 格式，不要省略起止标记）：\n\
<<<WORKFLOW_VERDICT\n\
{\"decision\":\"PASS\",\"summary\":\"一句话总结审查/验收结论\",\"issues\":[]}\n\
WORKFLOW_VERDICT>>>\n\
如需打回修改，请将 decision 设为 \"REJECT\"，并在 issues 数组中列出所有必须修复的阻塞问题。"
}

#[derive(Debug, Deserialize)]
struct RawVerdict {
    decision: String,
    #[serde(default)]
    summary: String,
    #[serde(default)]
    issues: Vec<String>,
}

fn find_last_verdict_span(text: &str) -> Option<(usize, usize, &str)> {
    let mut search_end = text.len();
    while let Some(start) = text[..search_end].rfind(VERDICT_START) {
        let after_start = start + VERDICT_START.len();
        if let Some(rel_end) = text[after_start..].find(VERDICT_END) {
            let inner_end = after_start + rel_end;
            let block_end = inner_end + VERDICT_END.len();
            let inner = &text[after_start..inner_end];
            return Some((start, block_end, inner));
        }
        search_end = start;
    }
    None
}

fn clean_json_candidate(raw: &str) -> &str {
    let mut s = raw.trim();
    if let Some(rest) = s.strip_prefix("```") {
        let rest = rest
            .strip_prefix("json")
            .or_else(|| rest.strip_prefix("JSON"))
            .unwrap_or(rest);
        s = rest.trim_start();
        if let Some(stripped) = s.strip_suffix("```") {
            s = stripped.trim_end();
        }
    }
    s.trim()
}

fn parse_raw_json(candidate: &str) -> Option<StageVerdict> {
    let parsed: RawVerdict = serde_json::from_str(candidate).ok()?;
    let normalized = parsed.decision.trim().to_ascii_uppercase();
    let decision = match normalized.as_str() {
        "PASS" | "APPROVE" | "APPROVED" => VerdictDecision::Pass,
        "REJECT" | "FAIL" | "FAILED" | "CHANGES_REQUESTED" => VerdictDecision::Reject,
        _ => return None,
    };

    Some(StageVerdict {
        decision,
        confidence: VerdictConfidence::Strict,
        summary: parsed.summary.trim().to_string(),
        issues: parsed
            .issues
            .into_iter()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .collect(),
        raw_json: Some(candidate.to_string()),
    })
}

fn find_last_fenced_verdict(text: &str) -> Option<StageVerdict> {
    let mut search_end = text.len();
    while let Some(start) = text[..search_end].rfind("```") {
        let after = &text[start + 3..];
        let body = after
            .strip_prefix("json")
            .or_else(|| after.strip_prefix("JSON"))
            .unwrap_or(after);
        if let Some(end_rel) = body.find("```") {
            let candidate = body[..end_rel].trim();
            if candidate.starts_with('{') && candidate.contains("decision") {
                if let Some(v) = parse_raw_json(candidate) {
                    return Some(v);
                }
            }
        }
        search_end = start;
    }
    None
}

fn infer_natural_language_verdict(text: &str) -> Option<StageVerdict> {
    let tail_start = {
        let mut s = text.len().saturating_sub(600);
        while s < text.len() && !text.is_char_boundary(s) {
            s += 1;
        }
        s
    };
    let tail = text[tail_start..].trim();
    if tail.is_empty() {
        return None;
    }
    let lower = tail.to_ascii_lowercase();
    // Neutralize negated blocking-issue phrases before checking rejection markers
    let cleaned_for_reject = lower
        .replace("没有阻塞问题", "")
        .replace("无阻塞问题", "")
        .replace("未发现阻塞问题", "")
        .replace("no blocking issues", "")
        .replace("no blocker", "");

    let reject_markers = [
        "不通过",
        "打回",
        "阻塞问题",
        "必须修复",
        "存在严重问题",
        "changes requested",
        "must fix",
        "do not approve",
        "rejected",
    ];
    let pass_markers = [
        "验收通过",
        "审查通过",
        "无阻塞问题",
        "没有阻塞问题",
        "lgtm",
        "looks good to me",
        "approved",
    ];

    let has_reject = reject_markers.iter().any(|m| cleaned_for_reject.contains(m));
    let has_pass = pass_markers.iter().any(|m| lower.contains(m));

    if has_reject && !has_pass {
        return Some(StageVerdict {
            decision: VerdictDecision::Reject,
            confidence: VerdictConfidence::Inferred,
            summary: "AI 未返回标准结论块，系统根据回复语义推断为建议打回，请确认。".to_string(),
            issues: Vec::new(),
            raw_json: None,
        });
    }
    if has_pass && !has_reject {
        return Some(StageVerdict {
            decision: VerdictDecision::Pass,
            confidence: VerdictConfidence::Inferred,
            summary: "AI 未返回标准结论块，系统根据回复语义推断为建议通过，请确认。".to_string(),
            issues: Vec::new(),
            raw_json: None,
        });
    }
    None
}

/// Parses a verdict from `text` in 3 tiers:
/// 1) Strict sentinel block `<<<WORKFLOW_VERDICT ... WORKFLOW_VERDICT>>>`
/// 2) Strict fenced JSON block containing `"decision"`
/// 3) Conservative natural-language inference (`confidence = Inferred`, always pauses for human confirmation)
pub fn parse_verdict(text: &str) -> Option<StageVerdict> {
    if let Some((_, _, inner)) = find_last_verdict_span(text) {
        let cleaned = clean_json_candidate(inner);
        return parse_raw_json(cleaned);
    }
    if let Some(v) = find_last_fenced_verdict(text) {
        return Some(v);
    }
    infer_natural_language_verdict(text)
}

/// Removes the last verdict sentinel block from display text so rendered markdown stays clean.
pub fn strip_verdict_block(text: &str) -> String {
    let Some((start, end, _)) = find_last_verdict_span(text) else {
        return text.trim().to_string();
    };
    let before = text[..start].trim_end();
    let after = text[end..].trim_start();
    if after.is_empty() {
        before.to_string()
    } else if before.is_empty() {
        after.to_string()
    } else {
        format!("{before}\n\n{after}")
    }
}

/// Removes the internal verdict protocol instruction appended to Reviewer prompts so UI views stay clean.
pub fn strip_verdict_protocol_instruction(text: &str) -> String {
    let mut current = text.to_string();
    while let Some(head_idx) = current.rfind(VERDICT_PROTOCOL_HEAD) {
        let mut remove_start = current[..head_idx].trim_end().len();
        let before_trimmed = &current[..remove_start];
        let line_start = before_trimmed.rfind('\n').map(|i| i + 1).unwrap_or(0);
        if before_trimmed[line_start..].trim() == "---" {
            remove_start = current[..line_start].trim_end().len();
        }

        let remove_end = if let Some(rel_end) = current[head_idx..].find(VERDICT_END) {
            let mut end = head_idx + rel_end + VERDICT_END.len();
            let after_end = &current[end..];
            let ws_len = after_end.len() - after_end.trim_start().len();
            let next_non_ws = &after_end[ws_len..];
            if next_non_ws.starts_with("如需打回修改") {
                let tail_line_len = next_non_ws
                    .find('\n')
                    .map(|i| i + 1)
                    .unwrap_or(next_non_ws.len());
                end += ws_len + tail_line_len;
            }
            end
        } else {
            current.len()
        };

        let before = current[..remove_start].trim_end();
        let after = current[remove_end..].trim_start();
        current = if after.is_empty() {
            before.to_string()
        } else if before.is_empty() {
            after.to_string()
        } else {
            format!("{before}\n\n{after}")
        };
    }
    current.trim().to_string()
}
