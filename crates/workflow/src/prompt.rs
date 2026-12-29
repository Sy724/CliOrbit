use crate::models::{StageRole, WorkflowStage};
use crate::verdict::{strip_verdict_block, verdict_protocol_instruction};
use std::collections::HashMap;

pub const MAX_INJECTED_STAGE_OUTPUT_BYTES: usize = 6_000;
pub const MAX_DELTA_STAGE_OUTPUT_BYTES: usize = 4_000;

const ANTI_ROAMING_INSTRUCTION: &str =
    "\n\n注意：请优先基于以上提供的 Diff 与摘要做定点审查，仅在存在明确疑点时读取相关文件，不要全仓扫描或重复执行 git diff。";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PromptResumeMode {
    Fresh,
    SameStageRetry,
    SameCliCrossStage,
}

#[derive(Debug, Clone, Default)]
pub struct PromptRenderContext {
    pub goal: String,
    pub project_profile: String,
    pub prev_output: String,
    pub prev_output_full_path: Option<String>,
    pub stage_outputs: HashMap<String, String>,
    pub git_diff: String,
    pub command_output: String,
    pub reject_feedback: String,
}

/// Strictly UTF-8 char-boundary-safe truncation by maximum byte length.
pub fn truncate_utf8(s: &str, max_bytes: usize) -> String {
    if s.len() <= max_bytes {
        return s.to_string();
    }
    let mut end = max_bytes;
    while end > 0 && !s.is_char_boundary(end) {
        end -= 1;
    }
    s[..end].to_string()
}

/// Tail-keeping UTF-8 truncation useful for command error logs.
pub fn truncate_utf8_tail(s: &str, max_bytes: usize) -> String {
    if s.len() <= max_bytes {
        return s.to_string();
    }
    let mut start = s.len().saturating_sub(max_bytes);
    while start < s.len() && !s.is_char_boundary(start) {
        start += 1;
    }
    s[start..].to_string()
}

/// Strips verdict sentinel blocks and caps verbose upstream outputs while preserving head and tail.
pub fn compact_stage_output(raw: &str, max_bytes: usize) -> String {
    compact_stage_output_with_pointer(raw, max_bytes, None)
}

/// Strips verdict sentinel blocks and caps verbose upstream outputs, optionally attaching
/// a local file pointer so downstream agents can read the full untruncated artifact on demand.
pub fn compact_stage_output_with_pointer(
    raw: &str,
    max_bytes: usize,
    full_path: Option<&str>,
) -> String {
    let cleaned = strip_verdict_block(raw);
    if cleaned.len() <= max_bytes {
        return cleaned;
    }
    let head_budget = (max_bytes * 65) / 100;
    let tail_budget = (max_bytes * 30) / 100;
    let head = truncate_utf8(&cleaned, head_budget);
    let tail = truncate_utf8_tail(&cleaned, tail_budget);
    if let Some(path) = full_path.filter(|p| !p.trim().is_empty()) {
        format!(
            "{head}\n\n... (已自动精简中间冗长内容以节省 Token；如需完整细节请直接读取上游完整产出文件: {path}) ...\n\n{tail}"
        )
    } else {
        format!(
            "{head}\n\n... (已自动精简中间冗长内容以节省 Token) ...\n\n{tail}"
        )
    }
}

fn replace_stage_output_placeholders(
    template: &str,
    stage_outputs: &HashMap<String, String>,
) -> String {
    let mut out = String::with_capacity(template.len());
    let mut cursor = 0;
    while let Some(rel_start) = template[cursor..].find("{{stage.") {
        let start = cursor + rel_start;
        out.push_str(&template[cursor..start]);
        let key_start = start + "{{stage.".len();
        if let Some(rel_end) = template[key_start..].find(".output}}") {
            let stage_id = &template[key_start..key_start + rel_end];
            if let Some(val) = stage_outputs.get(stage_id) {
                out.push_str(&compact_stage_output(val, MAX_INJECTED_STAGE_OUTPUT_BYTES));
            }
            cursor = key_start + rel_end + ".output}}".len();
        } else {
            out.push_str("{{stage.");
            cursor = key_start;
        }
    }
    out.push_str(&template[cursor..]);
    out
}

pub fn render_stage_prompt(
    stage: &WorkflowStage,
    ctx: &PromptRenderContext,
    is_resuming_session: bool,
) -> String {
    let mode = if is_resuming_session {
        PromptResumeMode::SameStageRetry
    } else {
        PromptResumeMode::Fresh
    };
    render_stage_prompt_with_mode(stage, ctx, mode)
}

pub fn render_stage_prompt_with_mode(
    stage: &WorkflowStage,
    ctx: &PromptRenderContext,
    resume_mode: PromptResumeMode,
) -> String {
    let feedback = ctx.reject_feedback.trim();

    match resume_mode {
        PromptResumeMode::SameStageRetry if !feedback.is_empty() => {
            let mut out = format!(
                "上一轮在后续阶段被退回/补充了反馈，请针对以下问题继续修正：\n\n### 反馈与待修问题\n{feedback}"
            );
            if stage.context.include_command_output && !ctx.command_output.trim().is_empty() {
                out.push_str("\n\n### 最新命令验证输出\n```\n");
                out.push_str(ctx.command_output.trim());
                out.push_str("\n```");
            }
            if stage.context.include_git_diff && !ctx.git_diff.trim().is_empty() {
                out.push_str("\n\n### 当前工作区 Git Diff\n```diff\n");
                out.push_str(ctx.git_diff.trim());
                out.push_str("\n```");
            }
            if stage.role == StageRole::Reviewer && stage.context.include_git_diff {
                out.push_str(ANTI_ROAMING_INSTRUCTION);
            }
            if stage.role == StageRole::Reviewer {
                out.push_str(verdict_protocol_instruction());
            }
            return out;
        }
        PromptResumeMode::SameCliCrossStage => {
            // Warm cross-stage session reuse: the CLI already has goal, project profile,
            // and its own earlier reasoning cached. Send ONLY compact delta artifacts.
            let mut out = format!(
                "（继续当前会话，进入新阶段：{}）\n你已了解原始需求与项目环境，请基于以下新增增量产出继续执行：",
                stage.name
            );
            if !feedback.is_empty() {
                out.push_str("\n\n### 退回意见与人工批注\n");
                out.push_str(feedback);
            }
            if stage.context.include_previous_output && !ctx.prev_output.trim().is_empty() {
                let compact = compact_stage_output_with_pointer(
                    &ctx.prev_output,
                    MAX_DELTA_STAGE_OUTPUT_BYTES,
                    ctx.prev_output_full_path.as_deref(),
                );
                out.push_str("\n\n### 上游阶段最新产出\n");
                out.push_str(&compact);
            }
            if stage.context.include_command_output && !ctx.command_output.trim().is_empty() {
                out.push_str("\n\n### 最新命令验证结果\n```\n");
                out.push_str(ctx.command_output.trim());
                out.push_str("\n```");
            }
            if stage.context.include_git_diff && !ctx.git_diff.trim().is_empty() {
                out.push_str("\n\n### 当前工作区 Git Diff\n```diff\n");
                out.push_str(ctx.git_diff.trim());
                out.push_str("\n```");
            }
            if stage.role == StageRole::Reviewer && stage.context.include_git_diff {
                out.push_str(ANTI_ROAMING_INSTRUCTION);
            }
            if stage.role == StageRole::Reviewer {
                out.push_str(verdict_protocol_instruction());
            }
            return out;
        }
        _ => {}
    }

    let tpl = if stage.prompt_template.trim().is_empty() {
        "{{goal}}".to_string()
    } else {
        stage.prompt_template.clone()
    };

    let has_goal = tpl.contains("{{goal}}");
    let has_profile = tpl.contains("{{project_profile}}");
    let has_prev = tpl.contains("{{prev_output}}");
    let has_diff = tpl.contains("{{git_diff}}");
    let has_cmd = tpl.contains("{{command_output}}");
    let has_feedback = tpl.contains("{{reject_feedback}}");

    let compact_prev = compact_stage_output_with_pointer(
        &ctx.prev_output,
        MAX_INJECTED_STAGE_OUTPUT_BYTES,
        ctx.prev_output_full_path.as_deref(),
    );

    let mut rendered = tpl
        .replace("{{goal}}", ctx.goal.trim())
        .replace("{{project_profile}}", ctx.project_profile.trim())
        .replace("{{prev_output}}", &compact_prev)
        .replace("{{git_diff}}", ctx.git_diff.trim())
        .replace("{{command_output}}", ctx.command_output.trim())
        .replace("{{reject_feedback}}", feedback);
    rendered = replace_stage_output_placeholders(&rendered, &ctx.stage_outputs);

    if stage.context.include_goal && !has_profile && !ctx.project_profile.trim().is_empty() {
        rendered.push_str("\n\n### 项目环境画像\n");
        rendered.push_str(ctx.project_profile.trim());
    }
    if stage.context.include_goal && !has_goal && !ctx.goal.trim().is_empty() {
        rendered.push_str("\n\n### 原始需求\n");
        rendered.push_str(ctx.goal.trim());
    }
    if stage.context.include_previous_output && !has_prev && !compact_prev.is_empty() {
        rendered.push_str("\n\n### 上一阶段产出\n");
        rendered.push_str(&compact_prev);
    }
    if stage.context.include_command_output && !has_cmd && !ctx.command_output.trim().is_empty() {
        rendered.push_str("\n\n### 最近验证命令输出\n```\n");
        rendered.push_str(ctx.command_output.trim());
        rendered.push_str("\n```");
    }
    if stage.context.include_git_diff && !has_diff && !ctx.git_diff.trim().is_empty() {
        rendered.push_str("\n\n### 当前工作区 Git Diff\n```diff\n");
        rendered.push_str(ctx.git_diff.trim());
        rendered.push_str("\n```");
    }
    if !has_feedback && !feedback.is_empty() {
        rendered.push_str("\n\n### 退回意见与人工批注\n");
        rendered.push_str(feedback);
    }

    if stage.role == StageRole::Reviewer && stage.context.include_git_diff {
        rendered.push_str(ANTI_ROAMING_INSTRUCTION);
    }
    if stage.role == StageRole::Reviewer {
        rendered.push_str(verdict_protocol_instruction());
    }

    rendered
}
