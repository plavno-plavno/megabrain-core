import { proxyActivities } from "@temporalio/workflow";
import { routeTool } from "@megabrain/contracts";
import { QUEUE_ACTIVITY_OPTIONS, toolActivity, toolTaskQueue, type ToolActivities, type ToolOutcomeLike } from "../agent/dispatch.js";

export interface ToolProbeOverrides {
  readonly heartbeatTimeout?: string;
  readonly maximumAttempts?: number;
}

/** Проверочный workflow: один вызов инструмента через очередь его класса (тесты задачи 6.1). */
export async function toolProbeWorkflow(tool: string, input: unknown, overrides?: ToolProbeOverrides): Promise<ToolOutcomeLike> {
  const route = routeTool(tool);
  if (!route) return { ok: false, error: { code: "tool_unavailable", message: tool } };
  const acts = overrides
    ? proxyActivities<ToolActivities>({
        ...QUEUE_ACTIVITY_OPTIONS[route.queue],
        taskQueue: toolTaskQueue(route.queue),
        ...(overrides.heartbeatTimeout ? { heartbeatTimeout: overrides.heartbeatTimeout as never } : {}),
        retry: { ...QUEUE_ACTIVITY_OPTIONS[route.queue].retry, initialInterval: "100 milliseconds", ...(overrides.maximumAttempts ? { maximumAttempts: overrides.maximumAttempts } : {}) },
      })
    : (toolActivity(tool, "user:probe") as ToolActivities);
  return acts.executeTool({
    runId: "probe",
    workflowId: "probe",
    toolCallId: "c1",
    tool,
    input,
    tenant: "acme",
    userId: "user:probe",
    agentId: "probe",
  });
}
