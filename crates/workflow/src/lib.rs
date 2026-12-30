pub mod models;
pub mod planner;
pub mod profile;
pub mod prompt;
pub mod state;
pub mod templates;
pub mod verdict;

pub use models::*;
pub use planner::{
    adapt_template_to_workspace, build_ai_architect_prompt, parse_ai_architect_output,
    pick_cli_for_role, recommend_workflow_plan, recommend_workflow_plan_with_tier,
    WorkflowRecommendation,
};
pub use profile::{inspect_workspace_profile, DetectedCommand, WorkspaceProfile};
pub use prompt::{
    compact_stage_output, render_stage_prompt, render_stage_prompt_with_mode, truncate_utf8,
    truncate_utf8_tail, PromptRenderContext, PromptResumeMode,
};
pub use state::{decide_next_transition, TransitionOutcome};
pub use templates::builtin_templates;
pub use verdict::{
    parse_verdict, strip_verdict_block, strip_verdict_protocol_instruction,
    verdict_protocol_instruction,
};

#[cfg(test)]
mod tests {
    use super::*;
    use session_hub_core::{CliSource, ExecutionMode, ReasoningEffort};
    use std::collections::HashMap;

    fn sample_run() -> WorkflowRun {
        let tpl = builtin_templates().into_iter().next().unwrap();
        WorkflowRun {
            id: "run-1".to_string(),
            template_id: tpl.id,
            template_name: tpl.name,
            workspace_path: "/tmp/repo".to_string(),
            goal: "实现多 Agent 协同".to_string(),
            stages: tpl.stages,
            status: WorkflowRunStatus::Running,
            current_stage_index: 0,
            pause_reason: None,
            pending_feedback: None,
            stage_sessions: HashMap::new(),
            reject_loops: HashMap::new(),
            reuse_same_cli_session: true,
            allow_interactive_control: true,
            cost_tier: WorkflowCostTier::Standard,
            max_budget_usd: None,
            origin_workspace_path: None,
            worktree_path: None,
            worktree_branch: None,
            worktree_base_branch: None,
            worktree_cleaned: false,
            base_commit_sha: None,
            error: None,
            created_at: 0,
            updated_at: 0,
            finished_at: None,
        }
    }

    #[test]
    fn parses_clean_and_fenced_verdict_blocks() {
        let raw = "一切正常。\n<<<WORKFLOW_VERDICT\n{\"decision\":\"PASS\",\"summary\":\"方案完备\",\"issues\":[]}\nWORKFLOW_VERDICT>>>";
        let v = parse_verdict(raw).expect("should parse clean verdict");
        assert_eq!(v.decision, VerdictDecision::Pass);
        assert_eq!(v.summary, "方案完备");
        assert!(v.issues.is_empty());
        assert_eq!(strip_verdict_block(raw), "一切正常。");

        let fenced = "发现问题：\n<<<WORKFLOW_VERDICT\n```json\n{\"decision\":\"reject\",\"summary\":\"有风险\",\"issues\":[\"缺少超时\",\"未处理空输入\"]}\n```\nWORKFLOW_VERDICT>>>";
        let v2 = parse_verdict(fenced).expect("should parse fenced verdict");
        assert_eq!(v2.decision, VerdictDecision::Reject);
        assert_eq!(v2.issues.len(), 2);
        assert_eq!(strip_verdict_block(fenced), "发现问题：");
    }

    #[test]
    fn takes_last_verdict_block_and_handles_invalid_gracefully() {
        let multiple = "示例:\n<<<WORKFLOW_VERDICT\n{\"decision\":\"PASS\",\"summary\":\"example\"}\nWORKFLOW_VERDICT>>>\n结论:\n<<<WORKFLOW_VERDICT\n{\"decision\":\"CHANGES_REQUESTED\",\"summary\":\"real reject\",\"issues\":[\"fix bug\"]}\nWORKFLOW_VERDICT>>>";
        let v = parse_verdict(multiple).expect("should parse last verdict");
        assert_eq!(v.decision, VerdictDecision::Reject);
        assert_eq!(v.summary, "real reject");

        assert!(parse_verdict("没有结论块").is_none());
        assert!(parse_verdict("<<<WORKFLOW_VERDICT\n{bad json}\nWORKFLOW_VERDICT>>>").is_none());
        assert!(parse_verdict("<<<WORKFLOW_VERDICT\n{\"decision\":\"MAYBE\"}\nWORKFLOW_VERDICT>>>").is_none());
    }

    #[test]
    fn renders_prompt_with_placeholders_auto_append_and_resume_followup() {
        let stage = WorkflowStage {
            id: "verify".to_string(),
            name: "验收".to_string(),
            kind: StageKind::Agent,
            role: StageRole::Reviewer,
            source: CliSource::Codex,
            model: None,
            reasoning_effort: ReasoningEffort::Default,
            execution_mode: ExecutionMode::Plan,
            prompt_template: "请审查 {{stage.plan.output}}".to_string(),
            reuse_session_on_retry: true,
            command: None,
            timeout_seconds: 300,
            idle_timeout_seconds: Some(300),
            context: ContextInjection {
                include_goal: true,
                include_previous_output: true,
                include_git_diff: true,
                include_command_output: true,
            },
            pause_after: false,
            reject_target_stage_id: Some("implement".to_string()),
            max_reject_loops: 2,
        };
        let mut stage_outputs = HashMap::new();
        stage_outputs.insert("plan".to_string(), "计划内容A".to_string());
        let ctx = PromptRenderContext {
            goal: "需求G".to_string(),
            project_profile: "语言：Rust".to_string(),
            prev_output: "实现摘要I".to_string(),
            prev_output_full_path: None,
            stage_outputs,
            git_diff: "+line".to_string(),
            command_output: "ok".to_string(),
            reject_feedback: "请补测试".to_string(),
        };

        let fresh = render_stage_prompt(&stage, &ctx, false);
        assert!(fresh.contains("计划内容A"));
        assert!(fresh.contains("需求G"));
        assert!(fresh.contains("+line"));
        assert!(fresh.contains("<<<WORKFLOW_VERDICT"));

        let resumed = render_stage_prompt(&stage, &ctx, true);
        assert!(resumed.contains("请补测试"));
        assert!(!resumed.contains("计划内容A"));
        assert!(resumed.contains("+line"));
        assert!(resumed.contains("<<<WORKFLOW_VERDICT"));

        let stripped_fresh = strip_verdict_protocol_instruction(&fresh);
        assert!(stripped_fresh.contains("计划内容A"));
        assert!(!stripped_fresh.contains("<<<WORKFLOW_VERDICT"));
        assert!(!stripped_fresh.contains("请在你的回复最末尾严格附加"));
        assert!(!stripped_fresh.ends_with("---"));

        let stripped_resumed = strip_verdict_protocol_instruction(&resumed);
        assert!(stripped_resumed.contains("请补测试"));
        assert!(!stripped_resumed.contains("<<<WORKFLOW_VERDICT"));
        assert!(!stripped_resumed.contains("请在你的回复最末尾严格附加"));
        assert!(!stripped_resumed.ends_with("---"));

        let cross = render_stage_prompt_with_mode(&stage, &ctx, PromptResumeMode::SameCliCrossStage);
        assert!(cross.contains("<<<WORKFLOW_VERDICT"));
        let stripped_cross = strip_verdict_protocol_instruction(&cross);
        assert!(!stripped_cross.contains("<<<WORKFLOW_VERDICT"));
        assert!(!stripped_cross.contains("请在你的回复最末尾严格附加"));
        assert!(!stripped_cross.ends_with("---"));

        let worker_stage = WorkflowStage {
            role: StageRole::Worker,
            prompt_template: "直接实现 {{goal}}".to_string(),
            ..stage
        };
        let worker_prompt = render_stage_prompt(&worker_stage, &ctx, false);
        assert_eq!(strip_verdict_protocol_instruction(&worker_prompt), worker_prompt.trim());
    }

    #[test]
    fn delta_prompt_and_compaction_save_tokens() {
        let stage = WorkflowStage {
            id: "verify".to_string(),
            name: "最终验收".to_string(),
            kind: StageKind::Agent,
            role: StageRole::Reviewer,
            source: CliSource::Codex,
            model: None,
            reasoning_effort: ReasoningEffort::Medium,
            execution_mode: ExecutionMode::Plan,
            prompt_template: "全量模板 {{goal}} {{project_profile}}".to_string(),
            reuse_session_on_retry: true,
            command: None,
            timeout_seconds: 300,
            idle_timeout_seconds: Some(300),
            context: ContextInjection {
                include_goal: true,
                include_previous_output: true,
                include_git_diff: true,
                include_command_output: true,
            },
            pause_after: false,
            reject_target_stage_id: Some("implement".to_string()),
            max_reject_loops: 2,
        };
        let ctx = PromptRenderContext {
            goal: "HUGE_GOAL_MARKER".to_string(),
            project_profile: "HUGE_PROFILE_MARKER".to_string(),
            prev_output: "实现总结\n<<<WORKFLOW_VERDICT\n{\"decision\":\"PASS\"}\nWORKFLOW_VERDICT>>>".to_string(),
            prev_output_full_path: None,
            stage_outputs: HashMap::new(),
            git_diff: "+new_line".to_string(),
            command_output: "✅ passed".to_string(),
            reject_feedback: String::new(),
        };

        let delta = render_stage_prompt_with_mode(&stage, &ctx, PromptResumeMode::SameCliCrossStage);
        assert!(!delta.contains("HUGE_GOAL_MARKER"));
        assert!(!delta.contains("HUGE_PROFILE_MARKER"));
        assert!(delta.contains("+new_line"));
        assert!(delta.contains("不要全仓扫描"));

        let long_zh = "测试".repeat(2000);
        let compacted = compact_stage_output(&long_zh, 600);
        assert!(compacted.len() < long_zh.len());
        assert!(compacted.contains("已自动精简"));
    }

    #[test]
    fn truncate_utf8_preserves_multibyte_boundaries() {
        let s = "你好世界abc";
        let t = truncate_utf8(s, 7);
        assert_eq!(t, "你好");
        let tail = truncate_utf8_tail(s, 5);
        assert_eq!(tail, "abc");
    }

    #[test]
    fn infers_natural_language_and_fenced_verdict_fallback() {
        let fenced = "审查完毕：\n```json\n{\"decision\":\"PASS\",\"summary\":\"nice\",\"issues\":[]}\n```";
        let v1 = parse_verdict(fenced).expect("fenced json");
        assert_eq!(v1.decision, VerdictDecision::Pass);
        assert_eq!(v1.confidence, VerdictConfidence::Strict);

        let nl_reject = "总体实现不错，但目前存在阻塞问题，建议打回修改后再测。";
        let v2 = parse_verdict(nl_reject).expect("inferred reject");
        assert_eq!(v2.decision, VerdictDecision::Reject);
        assert_eq!(v2.confidence, VerdictConfidence::Inferred);

        let nl_pass = "所有变更已逐行检查，没有阻塞问题，验收通过，LGTM！";
        let v3 = parse_verdict(nl_pass).expect("inferred pass");
        assert_eq!(v3.decision, VerdictDecision::Pass);
        assert_eq!(v3.confidence, VerdictConfidence::Inferred);
    }

    #[test]
    fn state_machine_handles_advance_pause_loop_fuse_unparsed_and_command() {
        let mut run = sample_run();
        // Stage 0: worker plan -> advance to 1
        assert_eq!(
            decide_next_transition(&run, &run.stages[0], None, None),
            TransitionOutcome::AdvanceTo { next_stage_index: 1 }
        );

        // Stage 1: reviewer with pause_after=true
        run.current_stage_index = 1;
        // Unparsed verdict -> pause
        assert_eq!(
            decide_next_transition(&run, &run.stages[1], None, None),
            TransitionOutcome::PauseForHuman {
                reason: "verdict_unparsed".to_string(),
                next_stage_index_if_approved: 2,
            }
        );
        // Pass -> pause because pause_after=true
        let pass = StageVerdict {
            decision: VerdictDecision::Pass,
            confidence: VerdictConfidence::Strict,
            summary: "ok".to_string(),
            issues: vec![],
            raw_json: None,
        };
        assert_eq!(
            decide_next_transition(&run, &run.stages[1], Some(&pass), None),
            TransitionOutcome::PauseForHuman {
                reason: "stage_pause_after".to_string(),
                next_stage_index_if_approved: 2,
            }
        );
        // Inferred pass/reject always pauses for human confirmation with recommendation reason
        let inferred_pass = StageVerdict {
            decision: VerdictDecision::Pass,
            confidence: VerdictConfidence::Inferred,
            summary: "looks ok".to_string(),
            issues: vec![],
            raw_json: None,
        };
        assert_eq!(
            decide_next_transition(&run, &run.stages[1], Some(&inferred_pass), None),
            TransitionOutcome::PauseForHuman {
                reason: "verdict_inferred_pass".to_string(),
                next_stage_index_if_approved: 2,
            }
        );
        // Reject within limit -> loop back to 0
        let reject = StageVerdict {
            decision: VerdictDecision::Reject,
            confidence: VerdictConfidence::Strict,
            summary: "缺边界".to_string(),
            issues: vec!["补 Windows".to_string()],
            raw_json: None,
        };
        match decide_next_transition(&run, &run.stages[1], Some(&reject), None) {
            TransitionOutcome::LoopBackTo {
                target_stage_index,
                feedback,
            } => {
                assert_eq!(target_stage_index, 0);
                assert!(feedback.contains("补 Windows"));
            }
            other => panic!("expected LoopBackTo, got {other:?}"),
        }
        // Reject at max_reject_loops -> pause
        run.reject_loops.insert(run.stages[1].id.clone(), 2);
        assert_eq!(
            decide_next_transition(&run, &run.stages[1], Some(&reject), None),
            TransitionOutcome::PauseForHuman {
                reason: "max_reject_loops_reached".to_string(),
                next_stage_index_if_approved: 2,
            }
        );

        // Final reviewer pass -> Complete
        run.current_stage_index = 3;
        assert_eq!(
            decide_next_transition(&run, &run.stages[3], Some(&pass), None),
            TransitionOutcome::Complete
        );

        // Command stage pass / fail
        let tpl2 = builtin_templates().into_iter().nth(1).unwrap();
        let mut run2 = sample_run();
        run2.stages = tpl2.stages;
        run2.current_stage_index = 1;
        assert_eq!(
            decide_next_transition(&run2, &run2.stages[1], None, None),
            TransitionOutcome::AdvanceTo { next_stage_index: 2 }
        );
        match decide_next_transition(&run2, &run2.stages[1], None, Some("test failed")) {
            TransitionOutcome::LoopBackTo {
                target_stage_index,
                feedback,
            } => {
                assert_eq!(target_stage_index, 0);
                assert!(feedback.contains("test failed"));
            }
            other => panic!("expected LoopBackTo, got {other:?}"),
        }
    }

    #[test]
    fn deserializes_human_action_reject_and_abort_variants() {
        let empty_note: HumanAction =
            serde_json::from_str(r#"{"action":"reject","targetStageId":"plan"}"#)
                .expect("reject with omitted note should deserialize");
        assert_eq!(
            empty_note,
            HumanAction::Reject {
                target_stage_id: "plan".to_string(),
                note: String::new(),
                reset_session: None,
            }
        );

        let with_note: HumanAction = serde_json::from_str(
            r#"{"action":"reject","targetStageId":"plan","note":"fix","resetSession":false}"#,
        )
        .expect("reject with note and resetSession should deserialize");
        assert_eq!(
            with_note,
            HumanAction::Reject {
                target_stage_id: "plan".to_string(),
                note: "fix".to_string(),
                reset_session: Some(false),
            }
        );

        let abort: HumanAction =
            serde_json::from_str(r#"{"action":"abort"}"#).expect("abort should deserialize");
        assert_eq!(abort, HumanAction::Abort { note: None });
    }
}
