use crate::models::{
    StageKind, StageRole, StageVerdict, VerdictConfidence, VerdictDecision, WorkflowRun,
    WorkflowStage,
};

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TransitionOutcome {
    AdvanceTo {
        next_stage_index: usize,
    },
    LoopBackTo {
        target_stage_index: usize,
        feedback: String,
    },
    PauseForHuman {
        reason: String,
        next_stage_index_if_approved: usize,
    },
    Complete,
}

fn format_verdict_feedback(stage_name: &str, verdict: &StageVerdict) -> String {
    let mut out = format!("阶段「{stage_name}」判定为 REJECT。");
    if !verdict.summary.trim().is_empty() {
        out.push_str(&format!("\n\n总结：{}", verdict.summary.trim()));
    }
    if !verdict.issues.is_empty() {
        out.push_str("\n\n待修复问题：");
        for (idx, issue) in verdict.issues.iter().enumerate() {
            out.push_str(&format!("\n{}. {}", idx + 1, issue.trim()));
        }
    }
    out
}

fn advance_or_complete(current_idx: usize, total: usize, pause_after: bool) -> TransitionOutcome {
    let next_idx = current_idx + 1;
    if pause_after {
        return TransitionOutcome::PauseForHuman {
            reason: "stage_pause_after".to_string(),
            next_stage_index_if_approved: next_idx,
        };
    }
    if next_idx >= total {
        TransitionOutcome::Complete
    } else {
        TransitionOutcome::AdvanceTo {
            next_stage_index: next_idx,
        }
    }
}

fn resolve_reject_target(run: &WorkflowRun, stage: &WorkflowStage) -> Option<usize> {
    let target_id = stage.reject_target_stage_id.as_deref()?.trim();
    if target_id.is_empty() {
        return None;
    }
    run.stages
        .iter()
        .position(|s| s.id == target_id)
        .filter(|&idx| idx <= run.current_stage_index)
}

/// Pure deterministic state transition after a stage finishes executing without fatal spawn/cancellation errors.
pub fn decide_next_transition(
    run: &WorkflowRun,
    stage: &WorkflowStage,
    verdict: Option<&StageVerdict>,
    command_failed_output: Option<&str>,
) -> TransitionOutcome {
    let current_idx = run.current_stage_index;
    let total = run.stages.len();

    if stage.kind == StageKind::Command {
        if let Some(fail_log) = command_failed_output {
            let used = run.reject_loops.get(&stage.id).copied().unwrap_or(0);
            if let Some(target_idx) = resolve_reject_target(run, stage) {
                if used < stage.max_reject_loops {
                    let feedback = format!(
                        "自动验证命令阶段「{}」执行失败（exit 非 0），请排查并修复以下报错：\n```\n{}\n```",
                        stage.name,
                        fail_log.trim()
                    );
                    return TransitionOutcome::LoopBackTo {
                        target_stage_index: target_idx,
                        feedback,
                    };
                }
                return TransitionOutcome::PauseForHuman {
                    reason: "max_reject_loops_reached".to_string(),
                    next_stage_index_if_approved: current_idx + 1,
                };
            }
            return TransitionOutcome::PauseForHuman {
                reason: "command_failed".to_string(),
                next_stage_index_if_approved: current_idx + 1,
            };
        }
        return advance_or_complete(current_idx, total, stage.pause_after);
    }

    // Agent stage
    if stage.role == StageRole::Worker {
        return advance_or_complete(current_idx, total, stage.pause_after);
    }

    // Reviewer agent stage
    let Some(v) = verdict else {
        return TransitionOutcome::PauseForHuman {
            reason: "verdict_unparsed".to_string(),
            next_stage_index_if_approved: current_idx + 1,
        };
    };

    if v.confidence == VerdictConfidence::Inferred {
        let reason = match v.decision {
            VerdictDecision::Pass => "verdict_inferred_pass",
            VerdictDecision::Reject => "verdict_inferred_reject",
        };
        return TransitionOutcome::PauseForHuman {
            reason: reason.to_string(),
            next_stage_index_if_approved: current_idx + 1,
        };
    }

    match v.decision {
        VerdictDecision::Pass => advance_or_complete(current_idx, total, stage.pause_after),
        VerdictDecision::Reject => {
            let Some(target_idx) = resolve_reject_target(run, stage) else {
                return TransitionOutcome::PauseForHuman {
                    reason: "review_rejected_no_target".to_string(),
                    next_stage_index_if_approved: current_idx + 1,
                };
            };
            let used = run.reject_loops.get(&stage.id).copied().unwrap_or(0);
            if used < stage.max_reject_loops {
                TransitionOutcome::LoopBackTo {
                    target_stage_index: target_idx,
                    feedback: format_verdict_feedback(&stage.name, v),
                }
            } else {
                TransitionOutcome::PauseForHuman {
                    reason: "max_reject_loops_reached".to_string(),
                    next_stage_index_if_approved: current_idx + 1,
                }
            }
        }
    }
}
