use crate::models::{ContextInjection, StageKind, StageRole, WorkflowCostTier, WorkflowStage};
use crate::profile::WorkspaceProfile;
use serde::{Deserialize, Serialize};
use session_hub_core::{CliSource, ExecutionMode, ReasoningEffort};
use std::collections::HashSet;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowRecommendation {
    pub name: String,
    pub description: String,
    /// "feature" | "bugfix" | "refactor" | "review" | "security"
    pub intent: String,
    pub rationale: String,
    pub stages: Vec<WorkflowStage>,
    pub profile: WorkspaceProfile,
}

pub fn pick_cli_for_role(preferred: &[CliSource], installed: &[CliSource]) -> CliSource {
    if !installed.is_empty() {
        for &src in preferred {
            if installed.contains(&src) {
                return src;
            }
        }
        return installed[0];
    }
    preferred.first().copied().unwrap_or(CliSource::Codex)
}

fn classify_intent(goal: &str) -> &'static str {
    let lower = goal.to_lowercase();
    let has_any = |keys: &[&str]| keys.iter().any(|k| lower.contains(k));

    if has_any(&[
        "安全", "漏洞", "权限", "鉴权", "注入", "越权", "security", "vuln", "auth", "xss", "csrf",
    ]) {
        return "security";
    }
    if has_any(&[
        "只读", "评审", "审查方案", "架构设计", "技术方案", "review only", "design doc", "audit",
        "compare", "对比方案",
    ]) {
        return "review";
    }
    if has_any(&[
        "修复", "bug", "报错", "崩溃", "异常", "排查", "失败", "fix", "crash", "error", "debug",
        "regression",
    ]) {
        return "bugfix";
    }
    if has_any(&[
        "重构", "优化", "清理", "性能", "解耦", "refactor", "optimize", "cleanup", "perf",
        "simplify",
    ]) {
        return "refactor";
    }
    "feature"
}

#[allow(clippy::too_many_arguments)]
fn agent_stage_with_effort(
    id: &str,
    name: &str,
    role: StageRole,
    source: CliSource,
    mode: ExecutionMode,
    effort: ReasoningEffort,
    prompt_template: &str,
    context: ContextInjection,
    pause_after: bool,
    reject_target: Option<&str>,
) -> WorkflowStage {
    WorkflowStage {
        id: id.to_string(),
        name: name.to_string(),
        kind: StageKind::Agent,
        role,
        source,
        model: None,
        reasoning_effort: effort,
        execution_mode: mode,
        prompt_template: prompt_template.to_string(),
        reuse_session_on_retry: true,
        command: None,
        timeout_seconds: if matches!(mode, ExecutionMode::Auto | ExecutionMode::AcceptEdits) {
            1800
        } else {
            900
        },
        idle_timeout_seconds: Some(300),
        context,
        pause_after,
        reject_target_stage_id: reject_target.map(str::to_string),
        max_reject_loops: 2,
    }
}

#[allow(clippy::too_many_arguments)]
fn agent_stage(
    id: &str,
    name: &str,
    role: StageRole,
    source: CliSource,
    mode: ExecutionMode,
    prompt_template: &str,
    context: ContextInjection,
    pause_after: bool,
    reject_target: Option<&str>,
) -> WorkflowStage {
    let effort = if role == StageRole::Reviewer {
        ReasoningEffort::Medium
    } else {
        ReasoningEffort::Default
    };
    agent_stage_with_effort(
        id,
        name,
        role,
        source,
        mode,
        effort,
        prompt_template,
        context,
        pause_after,
        reject_target,
    )
}

fn command_stage(id: &str, name: &str, command: &str, reject_target: &str) -> WorkflowStage {
    WorkflowStage {
        id: id.to_string(),
        name: name.to_string(),
        kind: StageKind::Command,
        role: StageRole::Reviewer,
        source: CliSource::Agy,
        model: None,
        reasoning_effort: ReasoningEffort::Default,
        execution_mode: ExecutionMode::Default,
        prompt_template: String::new(),
        reuse_session_on_retry: true,
        command: Some(command.to_string()),
        timeout_seconds: 300,
        idle_timeout_seconds: None,
        context: ContextInjection {
            include_goal: false,
            include_previous_output: false,
            include_git_diff: false,
            include_command_output: false,
        },
        pause_after: false,
        reject_target_stage_id: Some(reject_target.to_string()),
        max_reject_loops: 2,
    }
}

pub fn recommend_workflow_plan(
    goal: &str,
    profile: &WorkspaceProfile,
    installed_clis: &[CliSource],
) -> WorkflowRecommendation {
    recommend_workflow_plan_with_tier(goal, profile, installed_clis, WorkflowCostTier::Standard)
}

pub fn recommend_workflow_plan_with_tier(
    goal: &str,
    profile: &WorkspaceProfile,
    installed_clis: &[CliSource],
    tier: WorkflowCostTier,
) -> WorkflowRecommendation {
    let intent = classify_intent(goal);
    let planner_cli = pick_cli_for_role(
        &[CliSource::Codex, CliSource::Claude, CliSource::Agy],
        installed_clis,
    );
    let reviewer_cli = pick_cli_for_role(
        &[CliSource::Claude, CliSource::Codex, CliSource::Agy],
        installed_clis,
    );
    let coder_cli = pick_cli_for_role(
        &[CliSource::Agy, CliSource::Claude, CliSource::Codex],
        installed_clis,
    );

    let verify_cmd = profile.recommended_verify_command.as_deref();
    let mut stages: Vec<WorkflowStage> = Vec::new();

    // Eco tier: minimal cold starts, 0-token local gate first, low-effort lightweight diff verify
    if tier == WorkflowCostTier::Eco {
        let (name, description, mut rationale) = if intent == "review" {
            stages.push(agent_stage_with_effort(
                "review",
                "轻量方案评审",
                StageRole::Worker,
                planner_cli,
                ExecutionMode::Plan,
                ReasoningEffort::Low,
                "请简洁输出针对以下需求的关键方案要点与主要风险（只读不改代码）：\n\n### 项目环境\n{{project_profile}}\n\n### 需求\n{{goal}}",
                ContextInjection {
                    include_goal: true,
                    include_previous_output: false,
                    include_git_diff: false,
                    include_command_output: false,
                },
                false,
                None,
            ));
            (
                "省钱模式 · 快速只读评审".to_string(),
                "单阶段低成本评审".to_string(),
                "省钱模式（Eco）：精简为单阶段低思考深度评审，避免多模型重复读仓。".to_string(),
            )
        } else {
            stages.push(agent_stage_with_effort(
                "implement",
                "直接实现",
                StageRole::Worker,
                coder_cli,
                ExecutionMode::Auto,
                ReasoningEffort::Medium,
                "请简洁高效地直接完成以下需求，修改后用 3~5 行总结改动文件：\n\n### 项目环境\n{{project_profile}}\n\n### 需求\n{{goal}}",
                ContextInjection {
                    include_goal: true,
                    include_previous_output: false,
                    include_git_diff: false,
                    include_command_output: false,
                },
                false,
                None,
            ));
            if let Some(cmd) = verify_cmd {
                stages.push(command_stage("verify-cmd", "0 Token 验证门禁", cmd, "implement"));
            }
            stages.push(agent_stage_with_effort(
                "verify",
                "轻量 Diff 验收",
                StageRole::Reviewer,
                coder_cli,
                ExecutionMode::Plan,
                ReasoningEffort::Low,
                "请快速检查以下真实 Diff 与验证结果，判断是否存在明显缺陷。\n\n### 验证结果\n```\n{{command_output}}\n```\n\n### Git Diff\n```diff\n{{git_diff}}\n```",
                ContextInjection {
                    include_goal: false,
                    include_previous_output: true,
                    include_git_diff: true,
                    include_command_output: true,
                },
                false,
                Some("implement"),
            ));
            (
                "省钱模式 · 极速闭环".to_string(),
                "实现 → 0 Token 门禁 → 轻量复用验收".to_string(),
                "省钱模式（Eco）：跳过前置双模型规划，直接实现 + 0 Token 命令门禁 + 复用同 CLI 会话低强度验收，通常可省 50%~70% Token。".to_string(),
            )
        };
        if let Some(cmd) = verify_cmd {
            rationale.push_str(&format!(" 已自动接入本地命令 `{cmd}`。"));
        }
        return WorkflowRecommendation {
            name,
            description,
            intent: intent.to_string(),
            rationale,
            stages,
            profile: profile.clone(),
        };
    }

    let (name, description, mut rationale) = match intent {
        "review" => {
            stages.push(agent_stage(
                "draft",
                "方案起草",
                StageRole::Worker,
                planner_cli,
                ExecutionMode::Plan,
                "请结合项目画像，为以下需求输出结构化的技术/架构方案（只规划不改代码）：\n\n### 项目环境\n{{project_profile}}\n\n### 需求\n{{goal}}",
                ContextInjection {
                    include_goal: true,
                    include_previous_output: false,
                    include_git_diff: false,
                    include_command_output: false,
                },
                false,
                None,
            ));
            stages.push(agent_stage(
                "audit",
                "对抗审计",
                StageRole::Reviewer,
                reviewer_cli,
                ExecutionMode::Plan,
                "请从反方视角严格审计以下方案，找出遗漏边界、架构隐患与更简洁的替代方案。\n\n### 原始需求\n{{goal}}\n\n### 待审计方案\n{{prev_output}}",
                ContextInjection {
                    include_goal: true,
                    include_previous_output: true,
                    include_git_diff: false,
                    include_command_output: false,
                },
                false,
                Some("draft"),
            ));
            (
                "智能只读方案评审".to_string(),
                "双模型只读协作起草并审计方案".to_string(),
                "识别为只读规划/评审类任务，已匹配 2 阶段双模型对抗评审流程，避免误改代码。".to_string(),
            )
        }
        "bugfix" => {
            stages.push(agent_stage(
                "diagnose",
                "根因定位",
                StageRole::Worker,
                planner_cli,
                ExecutionMode::Plan,
                "你是排障专家，请只读分析以下问题，定位根因、涉及文件及最小安全修复方案：\n\n### 项目环境\n{{project_profile}}\n\n### 问题现象\n{{goal}}",
                ContextInjection {
                    include_goal: true,
                    include_previous_output: false,
                    include_git_diff: false,
                    include_command_output: false,
                },
                false,
                None,
            ));
            stages.push(agent_stage(
                "fix",
                "修复实现",
                StageRole::Worker,
                coder_cli,
                ExecutionMode::Auto,
                "请根据以下根因分析实施最小安全修复，并说明修改点与自测结果：\n\n### 原始问题\n{{goal}}\n\n### 根因与修复计划\n{{stage.diagnose.output}}",
                ContextInjection {
                    include_goal: true,
                    include_previous_output: false,
                    include_git_diff: false,
                    include_command_output: false,
                },
                false,
                None,
            ));
            if let Some(cmd) = verify_cmd {
                stages.push(command_stage("verify-cmd", "自动回归验证", cmd, "fix"));
            }
            stages.push(agent_stage(
                "verify",
                "修复验收",
                StageRole::Reviewer,
                reviewer_cli,
                ExecutionMode::Plan,
                "请对照问题现象、真实工作区 Git Diff 与验证命令输出，判断 Bug 是否已彻底修复且未引入回归。\n\n### 原始问题\n{{goal}}\n\n### 验证命令输出\n```\n{{command_output}}\n```\n\n### Git Diff\n```diff\n{{git_diff}}\n```",
                ContextInjection {
                    include_goal: true,
                    include_previous_output: true,
                    include_git_diff: true,
                    include_command_output: true,
                },
                false,
                Some("fix"),
            ));
            (
                "智能缺陷排查与修复".to_string(),
                "根因定位 → 修复实现 → 自动验证 → 验收闭环".to_string(),
                "识别为 Bug/排障类任务，跳过多余方案审批，直接走「定位 → 修复 → 自动回归 → 验收」快闭环。".to_string(),
            )
        }
        "security" => {
            stages.push(agent_stage(
                "plan",
                "安全方案设计",
                StageRole::Worker,
                planner_cli,
                ExecutionMode::Plan,
                "请针对以下安全/权限相关需求设计完整实施方案，明确威胁模型与防御边界：\n\n### 项目环境\n{{project_profile}}\n\n### 需求\n{{goal}}",
                ContextInjection {
                    include_goal: true,
                    include_previous_output: false,
                    include_git_diff: false,
                    include_command_output: false,
                },
                false,
                None,
            ));
            stages.push(agent_stage(
                "security-review",
                "安全方案审计",
                StageRole::Reviewer,
                reviewer_cli,
                ExecutionMode::Plan,
                "请从安全审计视角严格检查以下方案（鉴权、越权、注入、路径边界、信息泄露）：\n\n### 需求\n{{goal}}\n\n### 方案\n{{prev_output}}",
                ContextInjection {
                    include_goal: true,
                    include_previous_output: true,
                    include_git_diff: false,
                    include_command_output: false,
                },
                true,
                Some("plan"),
            ));
            stages.push(agent_stage(
                "implement",
                "安全加固实现",
                StageRole::Worker,
                coder_cli,
                ExecutionMode::Auto,
                "请严格按已审计的安全方案修改代码，补充必要边界校验：\n\n### 需求\n{{goal}}\n\n### 方案\n{{stage.plan.output}}\n\n### 审计意见\n{{stage.security-review.output}}",
                ContextInjection {
                    include_goal: true,
                    include_previous_output: false,
                    include_git_diff: false,
                    include_command_output: false,
                },
                false,
                None,
            ));
            if let Some(cmd) = verify_cmd {
                stages.push(command_stage("verify-cmd", "自动验证门禁", cmd, "implement"));
            }
            stages.push(agent_stage(
                "accept",
                "安全验收审查",
                StageRole::Reviewer,
                reviewer_cli,
                ExecutionMode::Plan,
                "请对照真实 Git Diff 做最终安全验收，确认无新引入漏洞或绕过风险。\n\n### 需求\n{{goal}}\n\n### Git Diff\n```diff\n{{git_diff}}\n```",
                ContextInjection {
                    include_goal: true,
                    include_previous_output: true,
                    include_git_diff: true,
                    include_command_output: true,
                },
                false,
                Some("implement"),
            ));
            (
                "智能安全加固交付".to_string(),
                "方案 → 安全审计（人工确认）→ 实现 → 验证 → 安全验收".to_string(),
                "识别为安全/权限类任务，已在方案审计后启用人工确认点，并在实现后增加安全 Diff 验收。".to_string(),
            )
        }
        "refactor" => {
            stages.push(agent_stage(
                "plan",
                "重构计划",
                StageRole::Worker,
                planner_cli,
                ExecutionMode::Plan,
                "请制定低风险、分步骤的重构/优化方案（保持对外行为不变）：\n\n### 项目环境\n{{project_profile}}\n\n### 目标\n{{goal}}",
                ContextInjection {
                    include_goal: true,
                    include_previous_output: false,
                    include_git_diff: false,
                    include_command_output: false,
                },
                false,
                None,
            ));
            stages.push(agent_stage(
                "implement",
                "重构执行",
                StageRole::Worker,
                coder_cli,
                ExecutionMode::Auto,
                "请按照计划实施重构并确保行为一致、无冗余代码：\n\n### 目标\n{{goal}}\n\n### 重构计划\n{{stage.plan.output}}",
                ContextInjection {
                    include_goal: true,
                    include_previous_output: false,
                    include_git_diff: false,
                    include_command_output: false,
                },
                false,
                None,
            ));
            if let Some(cmd) = verify_cmd {
                stages.push(command_stage("verify-cmd", "自动回归门禁", cmd, "implement"));
            }
            stages.push(agent_stage(
                "review",
                "重构 Diff 评审",
                StageRole::Reviewer,
                reviewer_cli,
                ExecutionMode::Plan,
                "请重点审查真实 Git Diff 是否保持语义等价、可读性是否提升以及有无过度改动。\n\n### 目标\n{{goal}}\n\n### Git Diff\n```diff\n{{git_diff}}\n```",
                ContextInjection {
                    include_goal: true,
                    include_previous_output: true,
                    include_git_diff: true,
                    include_command_output: true,
                },
                false,
                Some("implement"),
            ));
            (
                "智能重构与回归闭环".to_string(),
                "重构计划 → 执行 → 自动回归 → Diff 评审".to_string(),
                "识别为重构/优化类任务，强调自动回归验证与语义等价 Diff 评审。".to_string(),
            )
        }
        _ => {
            if tier == WorkflowCostTier::Standard {
                // Standard feature tier: skip extra cross-model plan review cold start,
                // reuse planner_cli warm session in Stage 4 verification!
                stages.push(agent_stage(
                    "plan",
                    "方案设计",
                    StageRole::Worker,
                    planner_cli,
                    ExecutionMode::Plan,
                    "你是架构师，请结合项目环境输出精炼可落地的实施方案（只规划不改代码）：\n\n### 项目环境\n{{project_profile}}\n\n### 需求\n{{goal}}",
                    ContextInjection {
                        include_goal: true,
                        include_previous_output: false,
                        include_git_diff: false,
                        include_command_output: false,
                    },
                    true,
                    None,
                ));
                stages.push(agent_stage(
                    "implement",
                    "代码实现",
                    StageRole::Worker,
                    coder_cli,
                    ExecutionMode::Auto,
                    "请严格按方案直接修改代码，完成后简明总结改动文件与结果。\n\n### 需求\n{{goal}}\n\n### 方案\n{{stage.plan.output}}",
                    ContextInjection {
                        include_goal: true,
                        include_previous_output: false,
                        include_git_diff: false,
                        include_command_output: false,
                    },
                    false,
                    None,
                ));
                if let Some(cmd) = verify_cmd {
                    stages.push(command_stage("verify-cmd", "自动验证门禁", cmd, "implement"));
                }
                stages.push(agent_stage(
                    "verify",
                    "最终验收",
                    StageRole::Reviewer,
                    planner_cli,
                    ExecutionMode::Plan,
                    "请对照需求、验证输出与真实 Git Diff 做客观验收（只读检查）。\n\n### 需求\n{{goal}}\n\n### 验证输出\n```\n{{command_output}}\n```\n\n### 真实 Git Diff\n```diff\n{{git_diff}}\n```",
                    ContextInjection {
                        include_goal: true,
                        include_previous_output: true,
                        include_git_diff: true,
                        include_command_output: true,
                    },
                    false,
                    Some("implement"),
                ));
                (
                    "均衡模式 · 协同交付".to_string(),
                    "规划（人工确认）→ 实现 → 自动验证 → 复用会话验收".to_string(),
                    "均衡模式（Standard）：规划后人工确认，最终验收自动复用规划阶段的热会话以命中 Prompt Cache。".to_string(),
                )
            } else {
                // Strict feature tier: full multi-vendor adversarial review
                stages.push(agent_stage(
                    "plan",
                    "方案设计",
                    StageRole::Worker,
                    planner_cli,
                    ExecutionMode::Plan,
                    "你是架构师，请结合项目环境为以下需求输出可直接落地的技术方案（只规划不改代码）：\n\n### 项目环境\n{{project_profile}}\n\n### 需求\n{{goal}}",
                    ContextInjection {
                        include_goal: true,
                        include_previous_output: false,
                        include_git_diff: false,
                        include_command_output: false,
                    },
                    false,
                    None,
                ));
                stages.push(agent_stage(
                    "review-plan",
                    "方案审查",
                    StageRole::Reviewer,
                    reviewer_cli,
                    ExecutionMode::Plan,
                    "你是严格的技术评审专家，请只读审查以下实施方案，检查边界条件、跨平台兼容与验证完备性。\n\n### 需求\n{{goal}}\n\n### 待审查方案\n{{prev_output}}",
                    ContextInjection {
                        include_goal: true,
                        include_previous_output: true,
                        include_git_diff: false,
                        include_command_output: false,
                    },
                    true,
                    Some("plan"),
                ));
                stages.push(agent_stage(
                    "implement",
                    "代码实现",
                    StageRole::Worker,
                    coder_cli,
                    ExecutionMode::Auto,
                    "请严格按已审查方案直接修改代码并运行必要校验，完成后总结修改文件与结果。\n\n### 需求\n{{goal}}\n\n### 方案\n{{stage.plan.output}}\n\n### 审查意见\n{{stage.review-plan.output}}",
                    ContextInjection {
                        include_goal: true,
                        include_previous_output: false,
                        include_git_diff: false,
                        include_command_output: false,
                    },
                    false,
                    None,
                ));
                if let Some(cmd) = verify_cmd {
                    stages.push(command_stage("verify-cmd", "自动验证门禁", cmd, "implement"));
                }
                stages.push(agent_stage(
                    "verify",
                    "最终验收",
                    StageRole::Reviewer,
                    planner_cli,
                    ExecutionMode::Plan,
                    "请对照需求、实现摘要、验证输出与真实 Git Diff 进行客观验收（只读检查）。\n\n### 需求\n{{goal}}\n\n### 验证输出\n```\n{{command_output}}\n```\n\n### 真实 Git Diff\n```diff\n{{git_diff}}\n```",
                    ContextInjection {
                        include_goal: true,
                        include_previous_output: true,
                        include_git_diff: true,
                        include_command_output: true,
                    },
                    false,
                    Some("implement"),
                ));
                (
                    "严格模式 · 四段协同交付".to_string(),
                    "规划 → 跨模型审查（人工确认）→ 实现 → 自动验证 → 最终验收".to_string(),
                    "严格模式（Strict）：完整跨模型方案对抗审查 + 实现 + 自动验证 + 最终验收闭环。".to_string(),
                )
            }
        }
    };

    if let Some(cmd) = verify_cmd {
        rationale.push_str(&format!(" 已自动探测并插入项目验证命令 `{cmd}`。"));
    }
    if !installed_clis.is_empty() {
        let names: Vec<&str> = installed_clis.iter().map(|c| c.display_name()).collect();
        rationale.push_str(&format!(" 已基于本机已安装工具（{}）自动分配。", names.join("、")));
    }

    WorkflowRecommendation {
        name,
        description,
        intent: intent.to_string(),
        rationale,
        stages,
        profile: profile.clone(),
    }
}

/// Automatically adapts an existing template's stages to the target workspace and installed CLIs.
pub fn adapt_template_to_workspace(
    stages: &[WorkflowStage],
    profile: &WorkspaceProfile,
    installed_clis: &[CliSource],
) -> (Vec<WorkflowStage>, Vec<String>) {
    let mut adapted = stages.to_vec();
    let mut notes = Vec::new();

    for st in &mut adapted {
        if st.kind == StageKind::Agent
            && !installed_clis.is_empty()
            && !installed_clis.contains(&st.source)
        {
            let replacement = pick_cli_for_role(&[st.source], installed_clis);
            notes.push(format!(
                "阶段「{}」的 {} 未安装，已自动切换为 {}",
                st.name,
                st.source.display_name(),
                replacement.display_name()
            ));
            st.source = replacement;
            st.model = None;
        }
        if st.kind == StageKind::Command {
            if let Some(ref rec_cmd) = profile.recommended_verify_command {
                let current_cmd = st.command.as_deref().unwrap_or("").trim();
                let is_generic_mismatch = matches!(current_cmd, "" | "pnpm test" | "npm test")
                    && !profile.verify_commands.iter().any(|c| c.command == current_cmd);
                if is_generic_mismatch {
                    notes.push(format!(
                        "门禁「{}」命令已自动适配为 `{rec_cmd}`",
                        st.name
                    ));
                    st.command = Some(rec_cmd.clone());
                }
            }
        }
    }

    (adapted, notes)
}

pub fn build_ai_architect_prompt(
    goal: &str,
    profile: &WorkspaceProfile,
    installed_clis: &[CliSource],
) -> String {
    let cli_list = if installed_clis.is_empty() {
        "codex, claude, agy".to_string()
    } else {
        installed_clis
            .iter()
            .map(|c| c.as_str())
            .collect::<Vec<_>>()
            .join(", ")
    };

    let profile_text = if profile.summary.is_empty() {
        "（未探测到特定技术栈清单）".to_string()
    } else {
        profile.summary.clone()
    };

    format!(
        "你是多 Agent 工作流编排架构师。请针对用户的任务目标与项目环境，设计一条最优的 2~5 阶段协同流水线。\n\
请只输出一个 JSON 代码块（不要修改任何文件），格式严格如下：\n\
```json\n\
{{\n\
  \"name\": \"工作流名称\",\n\
  \"description\": \"一句话描述\",\n\
  \"intent\": \"feature|bugfix|refactor|review|security\",\n\
  \"rationale\": \"说明为何这样编排及角色分工\",\n\
  \"stages\": [\n\
    {{\n\
      \"id\": \"plan\",\n\
      \"name\": \"方案设计\",\n\
      \"kind\": \"agent\",\n\
      \"role\": \"worker\",\n\
      \"source\": \"codex\",\n\
      \"executionMode\": \"plan\",\n\
      \"promptTemplate\": \"具体的阶段指令，可引用 {{{{goal}}}} {{{{prev_output}}}} {{{{git_diff}}}} {{{{command_output}}}} {{{{project_profile}}}}\",\n\
      \"includeGoal\": true,\n\
      \"includePreviousOutput\": false,\n\
      \"includeGitDiff\": false,\n\
      \"includeCommandOutput\": false,\n\
      \"pauseAfter\": false,\n\
      \"rejectTargetStageId\": null,\n\
      \"maxRejectLoops\": 2,\n\
      \"command\": null\n\
    }}\n\
  ]\n\
}}\n\
```\n\
约束：\n\
1. `source` 只能从以下本机已安装 CLI 中选择：{cli_list}\n\
2. 若插入 `kind: \"command\"` 验证门禁，请使用项目真实存在的命令。\n\
3. 审查/验收阶段设为 `role: \"reviewer\"` 与 `executionMode: \"plan\"`，并合理设置 `rejectTargetStageId` 指向前置阶段。\n\
4. 严禁调用文件读取、搜索或命令行工具，仅依据上方项目环境画像直接输出 JSON。\n\
\n\
### 项目环境\n{profile_text}\n\n### 任务目标\n{}",
        goal.trim()
    )
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawArchitectPlan {
    #[serde(default)]
    name: String,
    #[serde(default)]
    description: String,
    #[serde(default)]
    intent: String,
    #[serde(default)]
    rationale: String,
    stages: Vec<RawArchitectStage>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawArchitectStage {
    #[serde(default)]
    id: String,
    #[serde(default)]
    name: String,
    #[serde(default)]
    kind: String,
    #[serde(default)]
    role: String,
    #[serde(default)]
    source: String,
    #[serde(default)]
    execution_mode: String,
    #[serde(default)]
    prompt_template: String,
    #[serde(default = "default_true")]
    include_goal: bool,
    #[serde(default = "default_true")]
    include_previous_output: bool,
    #[serde(default)]
    include_git_diff: bool,
    #[serde(default)]
    include_command_output: bool,
    #[serde(default)]
    pause_after: bool,
    #[serde(default)]
    reject_target_stage_id: Option<String>,
    #[serde(default)]
    max_reject_loops: Option<u32>,
    #[serde(default)]
    command: Option<String>,
}

fn default_true() -> bool {
    true
}

fn extract_json_object(raw: &str) -> Option<&str> {
    if let Some(fence_start) = raw.rfind("```json") {
        let after = &raw[fence_start + "```json".len()..];
        if let Some(fence_end) = after.find("```") {
            return Some(after[..fence_end].trim());
        }
    }
    if let Some(fence_start) = raw.rfind("```") {
        let after = &raw[fence_start + 3..];
        if let Some(fence_end) = after.find("```") {
            let candidate = after[..fence_end].trim();
            if candidate.starts_with('{') {
                return Some(candidate);
            }
        }
    }
    let start = raw.find('{')?;
    let end = raw.rfind('}')?;
    if end > start {
        Some(raw[start..=end].trim())
    } else {
        None
    }
}

pub fn parse_ai_architect_output(
    raw: &str,
    profile: &WorkspaceProfile,
    installed_clis: &[CliSource],
) -> Option<WorkflowRecommendation> {
    let json_slice = extract_json_object(raw)?;
    let parsed: RawArchitectPlan = serde_json::from_str(json_slice).ok()?;
    if parsed.stages.is_empty() {
        return None;
    }

    let mut seen_ids: HashSet<String> = HashSet::new();
    let mut sanitized: Vec<WorkflowStage> = Vec::new();

    for (idx, st) in parsed.stages.into_iter().take(6).enumerate() {
        let mut id = st.id.trim().to_string();
        if id.is_empty() || seen_ids.contains(&id) {
            id = format!("stage-{}", idx + 1);
        }
        seen_ids.insert(id.clone());

        let stage_name = if st.name.trim().is_empty() {
            format!("阶段 {}", idx + 1)
        } else {
            st.name.trim().to_string()
        };

        let kind = if st.kind.trim().eq_ignore_ascii_case("command") {
            StageKind::Command
        } else {
            StageKind::Agent
        };

        let role = if kind == StageKind::Command || st.role.trim().eq_ignore_ascii_case("reviewer")
        {
            StageRole::Reviewer
        } else {
            StageRole::Worker
        };

        let raw_source = CliSource::from_str(st.source.trim()).unwrap_or(CliSource::Codex);
        let source = pick_cli_for_role(&[raw_source], installed_clis);

        let execution_mode = match st.execution_mode.trim().to_lowercase().as_str() {
            "plan" => ExecutionMode::Plan,
            "acceptedits" | "accept_edits" | "accept-edits" => ExecutionMode::AcceptEdits,
            "auto" => ExecutionMode::Auto,
            _ => {
                if role == StageRole::Reviewer {
                    ExecutionMode::Plan
                } else {
                    ExecutionMode::Default
                }
            }
        };

        let valid_target = st
            .reject_target_stage_id
            .as_deref()
            .map(str::trim)
            .filter(|tid| !tid.is_empty() && sanitized.iter().any(|prev| prev.id == *tid))
            .map(str::to_string);

        let command = if kind == StageKind::Command {
            let c = st.command.as_deref().unwrap_or("").trim();
            if c.is_empty() {
                profile.recommended_verify_command.clone()
            } else {
                Some(c.to_string())
            }
        } else {
            None
        };

        sanitized.push(WorkflowStage {
            id,
            name: stage_name,
            kind,
            role,
            source,
            model: None,
            reasoning_effort: ReasoningEffort::Default,
            execution_mode,
            prompt_template: st.prompt_template.trim().to_string(),
            reuse_session_on_retry: true,
            command,
            timeout_seconds: if matches!(
                execution_mode,
                ExecutionMode::Auto | ExecutionMode::AcceptEdits
            ) {
                1800
            } else {
                900
            },
            idle_timeout_seconds: if kind == StageKind::Agent {
                Some(300)
            } else {
                None
            },
            context: ContextInjection {
                include_goal: st.include_goal,
                include_previous_output: st.include_previous_output,
                include_git_diff: st.include_git_diff,
                include_command_output: st.include_command_output,
            },
            pause_after: st.pause_after,
            reject_target_stage_id: valid_target,
            max_reject_loops: st.max_reject_loops.unwrap_or(2).min(5),
        });
    }

    let intent = match parsed.intent.trim().to_lowercase().as_str() {
        "feature" | "bugfix" | "refactor" | "review" | "security" => {
            parsed.intent.trim().to_lowercase()
        }
        _ => "feature".to_string(),
    };

    Some(WorkflowRecommendation {
        name: if parsed.name.trim().is_empty() {
            "AI 编排工作流".to_string()
        } else {
            parsed.name.trim().to_string()
        },
        description: parsed.description.trim().to_string(),
        intent,
        rationale: parsed.rationale.trim().to_string(),
        stages: sanitized,
        profile: profile.clone(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_profile() -> WorkspaceProfile {
        WorkspaceProfile {
            workspace_path: "/tmp/demo".to_string(),
            project_name: "demo".to_string(),
            languages: vec!["Rust".to_string()],
            frameworks: vec![],
            package_manager: Some("cargo".to_string()),
            verify_commands: vec![],
            recommended_verify_command: Some("cargo test --workspace".to_string()),
            summary: "项目名称：demo\n语言：Rust".to_string(),
        }
    }

    #[test]
    fn classifies_intents_and_picks_installed_clis() {
        let profile = sample_profile();
        let installed = vec![CliSource::Claude, CliSource::Agy];

        let bug = recommend_workflow_plan("修复 Windows 启动崩溃 bug", &profile, &installed);
        assert_eq!(bug.intent, "bugfix");
        assert!(bug.stages.iter().all(|s| s.kind == StageKind::Command || installed.contains(&s.source)));
        assert!(bug.stages.iter().any(|s| s.kind == StageKind::Command && s.command.as_deref() == Some("cargo test --workspace")));

        let rev = recommend_workflow_plan("只读评审架构设计方案", &profile, &installed);
        assert_eq!(rev.intent, "review");
        assert_eq!(rev.stages.len(), 2);

        let sec = recommend_workflow_plan("检查权限鉴权漏洞", &profile, &installed);
        assert_eq!(sec.intent, "security");
        assert!(sec.stages.iter().any(|s| s.pause_after));
    }

    #[test]
    fn supports_eco_standard_and_strict_cost_tiers() {
        let profile = sample_profile();
        let installed = vec![CliSource::Codex, CliSource::Claude, CliSource::Agy];
        let eco = recommend_workflow_plan_with_tier("新增导出 PDF 功能", &profile, &installed, WorkflowCostTier::Eco);
        let std_plan = recommend_workflow_plan_with_tier("新增导出 PDF 功能", &profile, &installed, WorkflowCostTier::Standard);
        let strict = recommend_workflow_plan_with_tier("新增导出 PDF 功能", &profile, &installed, WorkflowCostTier::Strict);

        assert!(eco.stages.len() < std_plan.stages.len());
        assert!(std_plan.stages.len() < strict.stages.len());
        assert_eq!(eco.stages.last().unwrap().reasoning_effort, ReasoningEffort::Low);
        // Standard reuses planner CLI for verification
        assert_eq!(std_plan.stages.first().unwrap().source, std_plan.stages.last().unwrap().source);
    }

    #[test]
    fn sanitizes_ai_architect_json() {
        let profile = sample_profile();
        let installed = vec![CliSource::Claude];
        let raw = r#"
Here is the plan:
```json
{
  "name": "定制修复流",
  "description": "针对性修复",
  "intent": "bugfix",
  "rationale": "先查后修再测",
  "stages": [
    {"id":"diagnose","name":"定位","kind":"agent","role":"worker","source":"codex","executionMode":"plan","promptTemplate":"{{goal}}"},
    {"id":"fix","name":"修复","kind":"agent","role":"worker","source":"agy","executionMode":"auto","promptTemplate":"{{prev_output}}","rejectTargetStageId":"nonexistent"},
    {"id":"check","name":"验证","kind":"command","role":"reviewer","command":"","rejectTargetStageId":"fix"}
  ]
}
```
"#;
        let rec = parse_ai_architect_output(raw, &profile, &installed).expect("should parse");
        assert_eq!(rec.name, "定制修复流");
        assert_eq!(rec.stages.len(), 3);
        // Unavailable CLIs clamped to installed Claude
        assert_eq!(rec.stages[0].source, CliSource::Claude);
        assert_eq!(rec.stages[1].source, CliSource::Claude);
        // Invalid reject target stripped
        assert!(rec.stages[1].reject_target_stage_id.is_none());
        // Empty command falls back to detected verify command
        assert_eq!(rec.stages[2].command.as_deref(), Some("cargo test --workspace"));
        assert_eq!(rec.stages[2].reject_target_stage_id.as_deref(), Some("fix"));
    }
}
