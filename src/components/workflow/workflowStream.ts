import type {
  ActiveChatTurn,
  WorkflowRunDetail,
  WorkflowStepStreamEvent,
} from "../../types";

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
        prompt: sr?.renderedPrompt ?? st?.command ?? "",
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
      };
      break;
  }

  return {
    ...prev,
    [stageRunId]: next,
  };
}
