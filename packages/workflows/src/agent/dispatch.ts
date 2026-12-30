import { proxyActivities, type ActivityOptions } from "@temporalio/workflow";
import { routeTool, type ToolQueue } from "@megabrain/contracts";

/**
 * Activity options per tool-class queue (spec `tool-execution`, "Timeouts and liveness"):
 * every call has a time limit, and long-running calls signal liveness via heartbeat.
 */
export const QUEUE_ACTIVITY_OPTIONS: Readonly<Record<ToolQueue, ActivityOptions>> = {
  llm: {
    startToCloseTimeout: "5 minutes",
    heartbeatTimeout: "30 seconds",
    retry: { initialInterval: "2 seconds", backoffCoefficient: 2, maximumInterval: "1 minute", maximumAttempts: 5 },
  },
  mcp: {
    startToCloseTimeout: "2 minutes",
    heartbeatTimeout: "30 seconds",
    retry: { initialInterval: "1 second", backoffCoefficient: 2, maximumAttempts: 3 },
  },
  "web-fetch": {
    startToCloseTimeout: "1 minute",
    heartbeatTimeout: "20 seconds",
    retry: { initialInterval: "1 second", backoffCoefficient: 2, maximumAttempts: 3 },
  },
  docs: {
    startToCloseTimeout: "5 minutes",
    heartbeatTimeout: "30 seconds",
    retry: { initialInterval: "1 second", backoffCoefficient: 2, maximumAttempts: 3 },
  },
  space: { startToCloseTimeout: "1 minute", retry: { initialInterval: "1 second", maximumAttempts: 5 } },
  system: { startToCloseTimeout: "1 minute", retry: { initialInterval: "1 second", maximumAttempts: 5 } },
  // Device: short timeout, no retries — user receives a fast failure (spec `device-tools-bridge`).
  device: { startToCloseTimeout: "30 seconds", retry: { maximumAttempts: 1 } },
  notify: { startToCloseTimeout: "1 minute", retry: { initialInterval: "5 seconds", backoffCoefficient: 2, maximumAttempts: 10 } },
  sandbox: {
    startToCloseTimeout: "3 minutes",
    heartbeatTimeout: "30 seconds",
    retry: { initialInterval: "1 second", backoffCoefficient: 2, maximumAttempts: 2 },
  },
  embed: {
    startToCloseTimeout: "2 minutes",
    heartbeatTimeout: "30 seconds",
    retry: { initialInterval: "2 seconds", backoffCoefficient: 2, maximumInterval: "30 seconds", maximumAttempts: 5 },
  },
};

/** Per-tool activity overrides where a specific tool legitimately runs longer than its queue default. */
export const TOOL_ACTIVITY_OVERRIDES: Readonly<Record<string, ActivityOptions>> = {
  "page.create": {
    startToCloseTimeout: "15 minutes",
    heartbeatTimeout: "30 seconds",
    retry: { initialInterval: "2 seconds", backoffCoefficient: 2, maximumAttempts: 2 },
  },
};

/** Temporal task queue name for the tool class. */
export function toolTaskQueue(queue: ToolQueue): string {
  return `tools-${queue}`;
}

export interface ToolActivities {
  executeTool(input: {
    verificationOnly?: boolean;
    runId: string;
    workflowId: string;
    teamBatch?: string;
    checkApprover?: boolean;
    toolCallId: string;
    tool: string;
    input: unknown;
    tenant: string;
    userId: string;
    agentId: string;
    deviceId?: string;
    spaceId?: string;
    threadId?: string;
    readonly conversationId?: string;
    streamKey?: string;
  }): Promise<ToolOutcomeLike>;
}

export type ToolOutcomeLike =
  | { ok: true; output: unknown }
  | { ok: true; ref: string; summary: string; size: number }
  | { ok: false; error: { code: string; message: string } };

const proxies = new Map<string, ToolActivities>();

/** `executeTool` activity on the tool-class queue; `undefined` for an unknown tool. */
export function toolActivity(key: string, fairnessKey?: string, singleAttempt = false): ToolActivities | undefined {
  const route = routeTool(key);
  if (!route) return undefined;
  const override = TOOL_ACTIVITY_OVERRIDES[route.name];
  const opts = override ?? QUEUE_ACTIVITY_OPTIONS[route.queue];
  if (fairnessKey || singleAttempt) {
    // Fairness is out of scope for phase 1, but the key is already set now (design, decision 13).
    return proxyActivities<ToolActivities>({
      ...opts,
      taskQueue: toolTaskQueue(route.queue),
      ...(singleAttempt ? { retry: { maximumAttempts: 1 } } : {}),
      ...(fairnessKey ? { priority: { fairnessKey } } : {}),
    });
  }
  const cacheKey = override ? `${route.queue}:${route.name}` : route.queue;
  let p = proxies.get(cacheKey);
  if (!p) {
    p = proxyActivities<ToolActivities>({ ...opts, taskQueue: toolTaskQueue(route.queue) });
    proxies.set(cacheKey, p);
  }
  return p;
}
