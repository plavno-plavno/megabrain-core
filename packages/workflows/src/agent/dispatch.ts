import { proxyActivities, type ActivityOptions } from "@temporalio/workflow";
import { routeTool, type ToolQueue } from "@megabrain/contracts";

/**
 * Параметры activity по очереди класса инструмента (спека `tool-execution`, «Таймауты и признак жизни»):
 * у каждого вызова есть предел времени, долгие вызовы подтверждают жизнь heartbeat'ом.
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
  // Устройство: короткий таймаут, повтора нет — пользователь получает быструю ошибку (спека `device-tools-bridge`).
  device: { startToCloseTimeout: "30 seconds", retry: { maximumAttempts: 1 } },
  notify: { startToCloseTimeout: "1 minute", retry: { initialInterval: "5 seconds", backoffCoefficient: 2, maximumAttempts: 10 } },
};

/** Имя очереди Temporal для класса инструмента. */
export function toolTaskQueue(queue: ToolQueue): string {
  return `tools-${queue}`;
}

export interface ToolActivities {
  executeTool(input: {
    runId: string;
    workflowId: string;
    toolCallId: string;
    tool: string;
    input: unknown;
    tenant: string;
    userId: string;
    agentId: string;
    deviceId?: string;
  }): Promise<ToolOutcomeLike>;
}

export type ToolOutcomeLike =
  | { ok: true; output: unknown }
  | { ok: true; ref: string; summary: string; size: number }
  | { ok: false; error: { code: string; message: string } };

const proxies = new Map<ToolQueue, ToolActivities>();

/** Activity `executeTool` в очереди класса инструмента; `undefined` — неизвестный инструмент. */
export function toolActivity(key: string, fairnessKey?: string): ToolActivities | undefined {
  const route = routeTool(key);
  if (!route) return undefined;
  if (fairnessKey) {
    // Fairness в этап 1 не входит, но ключ задаётся уже сейчас (design, решение 13).
    return proxyActivities<ToolActivities>({
      ...QUEUE_ACTIVITY_OPTIONS[route.queue],
      taskQueue: toolTaskQueue(route.queue),
      priority: { fairnessKey },
    });
  }
  let p = proxies.get(route.queue);
  if (!p) {
    p = proxyActivities<ToolActivities>({ ...QUEUE_ACTIVITY_OPTIONS[route.queue], taskQueue: toolTaskQueue(route.queue) });
    proxies.set(route.queue, p);
  }
  return p;
}
