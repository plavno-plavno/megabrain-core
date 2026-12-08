import { proxyActivities } from "@temporalio/workflow";
import { QUEUE_ACTIVITY_OPTIONS, toolTaskQueue } from "../agent/dispatch.js";

export interface ProvisioningActivities {
  createUserSpace(input: { tenant: string; userId: string; quotas?: { spaceBytes: number } }): Promise<{ created: boolean }>;
  startHarness(input: { tenant: string; userId: string }): Promise<{ workflowId: string; started: boolean }>;
}

const acts = proxyActivities<ProvisioningActivities>({
  ...QUEUE_ACTIVITY_OPTIONS.system,
  taskQueue: toolTaskQueue("system"),
  retry: { initialInterval: "2 seconds", backoffCoefficient: 2, maximumInterval: "5 minutes", maximumAttempts: 20 },
});

export interface ProvisionResult {
  readonly spaceCreated: boolean;
  readonly harnessWorkflowId: string;
  readonly harnessStarted: boolean;
}

/**
 * Подготовка пользователя (design, решение 15): пространство, затем harness. Запускает cortex с
 * детерминированным ID `provision/{tenant}/{user}`; оба шага идемпотентны, сбой между ними повторяется.
 */
export async function provisionUserWorkflow(input: { tenant: string; userId: string; quotas?: { spaceBytes: number } }): Promise<ProvisionResult> {
  const space = await acts.createUserSpace(input);
  const harness = await acts.startHarness({ tenant: input.tenant, userId: input.userId });
  return { spaceCreated: space.created, harnessWorkflowId: harness.workflowId, harnessStarted: harness.started };
}
