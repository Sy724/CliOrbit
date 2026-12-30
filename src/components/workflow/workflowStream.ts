import type {
  ActiveChatTurn,
  WorkflowRunDetail,
  WorkflowStepStreamEvent,
} from "../../types";

const VERDICT_START_MARKER = "<<<WORKFLOW_VERDICT";
const VERDICT_END_MARKER = "WORKFLOW_VERDICT>>>";
const VERDICT_PROTOCOL_HEAD = "请在你的回复最末尾严格附加以下结构化结论块";

export function stripVerdictProtocolInstruction(text: string): string {
  if (!text || !text.includes(VERDICT_PROTOCOL_HEAD)) return text.trim();
  let cleaned = text.replace(
    /(?:(?:^|\r?\n)[ \t]*---[ \t]*\r?\n+)?请在你的回复最末尾严格附加以下结构化结论块[\s\S]*?WORKFLOW_VERDICT>>>(?:[ \t]*\r?\n+如需打回修改[^\r\n]*)?/g,
    ""
  );
  const headIdx = cleaned.lastIndexOf(VERDICT_PROTOCOL_HEAD);
  if (headIdx !== -1) {
    let before = cleaned.slice(0, headIdx).trimEnd();
    before = before.replace(/(?:^|\r?\n)[ \t]*---[ \t]*$/, "").trimEnd();
    cleaned = before;
  }
  return cleaned.trim();
}

export function stripVerdictBlock(text: string, isStreaming = false): string {
  const startIdx = text.lastIndexOf(VERDICT_START_MARKER);
  if (startIdx === -1) return text.trim();
  const endIdx = text.indexOf(
    VERDICT_END_MARKER,
    startIdx + VERDICT_START_MARKER.length
  );
  if (endIdx === -1) {
    if (!isStreaming) return text.trim();
    return text
      .slice(0, startIdx)
      .trimEnd()
      .replace(/(?:^|\r?\n)[ \t]*---[ \t]*$/, "")
      .trimEnd();
  }
  const before = text.slice(0, startIdx).trimEnd();
  const after = text.slice(endIdx + VERDICT_END_MARKER.length).trimStart();
  if (!after) return before;
  if (!before) return after;
  return `${before}\n\n${after}`;
}

export function applyWorkflowStreamEvent(
  prev: Record<string, ActiveChatTurn>,
  payload: WorkflowStepStreamEvent,
  runDetail: WorkflowRunDetail | null
): Record<string, ActiveChatTurn> {
  const { stageRunId, event: ev } = payload;
  const now = Date.now();
  const existing = prev[stageRunId];

  const base: ActiveChatTurn =
    existing ??
    (() => {
      const sr = runDetail?.stageRuns.find((s) => s.id === stageRunId);
      const st = runDetail?.run.stages.find((s) => s.id === payload.stageId);
      return {
        key: stageRunId,
        runId: ev.runId,
        source: sr?.source ?? st?.source ?? "codex",
        targetSessionId: sr?.sessionId ?? null,
        workspacePath: runDetail?.run.workspacePath ?? null,
        model: sr?.model ?? st?.model ?? null,
        executionMode: st?.executionMode ?? "default",
        reasoningEffort: st?.reasoningEffort ?? "default",
        prompt: stripVerdictProtocolInstruction(
          sr?.renderedPrompt ?? st?.command ?? ""
        ),
        startedAt: sr?.startedAt ?? now,
        lastActivityAt: now,
        finishedAt: null,
        commandPreview: "",
        phase: "starting",
        statusMessage: null,
        text: "",
        thinking: "",
        tools: [],
        runtimeLogs: [],
        stderr: [],
        status: "running",
        error: null,
        resolvedSessionId: sr?.sessionId ?? null,
        baseMessageCount: null,
        pendingInteraction: null,
      };
    })();

  let next: ActiveChatTurn = { ...base, lastActivityAt: now };

  switch (ev.type) {
    case "started":
      next = {
        ...next,
        source: ev.source,
        commandPreview: ev.commandPreview,
        phase: "connected",
      };
      break;
    case "session_resolved":
      next = {
        ...next,
        resolvedSessionId: ev.sessionId,
      };
      break;
    case "text_delta":
      next = {
        ...next,
        phase: "responding",
        text: next.text + ev.text,
      };
      break;
    case "text_replace":
      next = {
        ...next,
        phase: "responding",
        text: ev.text,
      };
      break;
    case "thinking_delta":
      next = {
        ...next,
        phase: next.text ? "responding" : "thinking",
        thinking: next.thinking + ev.text,
      };
      break;
    case "thinking_replace":
      next = {
        ...next,
        phase: next.text ? "responding" : "thinking",
        thinking: ev.text,
      };
      break;
    case "tool_activity": {
      const toolId = ev.callId || `${ev.name}-${now}`;
      const status = ev.status ?? "running";
      const idx = next.tools.findIndex((t) => t.id === toolId);
      const tools =
        idx >= 0
          ? next.tools.map((t, i) =>
              i === idx
                ? {
                    ...t,
                    detail: ev.detail || t.detail,
                    status,
                    finishedAt: status === "running" ? null : now,
                  }
                : t
            )
          : [
              ...next.tools,
              {
                id: toolId,
                name: ev.name,
                detail: ev.detail,
                status,
                startedAt: now,
                finishedAt: status === "running" ? null : now,
              },
            ];
      next = {
        ...next,
        phase: status === "running" ? "tool" : next.phase,
        tools,
        runtimeLogs: [
          ...next.runtimeLogs.slice(-80),
          {
            id: `${toolId}-${next.runtimeLogs.length}`,
            ts: now,
            kind: "tool",
            label: ev.name,
            detail: ev.detail,
            status,
          },
        ],
      };
      break;
    }
    case "status":
      next = {
        ...next,
        phase: ev.stage === "waiting_input" ? "waiting_input" : next.phase,
        statusMessage: ev.message,
        runtimeLogs: [
          ...next.runtimeLogs.slice(-80),
          {
            id: `st-${now}-${next.runtimeLogs.length}`,
            ts: now,
            kind: "status",
            label: ev.stage,
            detail: ev.message,
          },
        ],
      };
      break;
    case "interaction_required":
      next = {
        ...next,
        phase: "waiting_input",
        pendingInteraction: ev.interaction,
        statusMessage:
          ev.interaction.kind === "ask_user_question"
            ? ev.interaction.questions[0]?.question || ev.interaction.toolName
            : ev.interaction.toolName,
        runtimeLogs: [
          ...next.runtimeLogs.slice(-80),
          {
            id: `int-${ev.interaction.requestId}-${next.runtimeLogs.length}`,
            ts: now,
            kind: "status",
            label:
              ev.interaction.kind === "ask_user_question"
                ? "AskUserQuestion"
                : ev.interaction.toolName,
            detail:
              ev.interaction.kind === "ask_user_question"
                ? ev.interaction.questions[0]?.question || ""
                : ev.interaction.decisionReason || "",
          },
        ],
      };
      break;
    case "interaction_resolved":
      next = {
        ...next,
        phase: next.phase === "waiting_input" ? "thinking" : next.phase,
        pendingInteraction:
          next.pendingInteraction?.requestId === ev.requestId
            ? null
            : next.pendingInteraction,
      };
      break;
    case "stderr_line":
      next = {
        ...next,
        stderr: [...next.stderr.slice(-40), ev.line],
      };
      break;
    case "completed":
      next = {
        ...next,
        status: ev.error || ev.exitCode !== 0 ? "error" : "done",
        phase: ev.error || ev.exitCode !== 0 ? "error" : "done",
        error: ev.error,
        finishedAt: now,
        resolvedSessionId: ev.sessionId ?? next.resolvedSessionId,
        pendingInteraction: null,
      };
      break;
  }

  return {
    ...prev,
    [stageRunId]: next,
  };
}
