import { WorkflowExecutionAlreadyStartedError, type Client } from "@temporalio/client";
import type { CortexClient, PermissionCache } from "@megabrain/auth";
import { SA_AGENT, SA_KIND, SA_OWNER, SA_STATUS, SA_TENANT } from "../tools/system.js";

export const HARNESS_AGENT_ID = "harness";

export function harnessId(tenant: string, userId: string): string {
  return `harness/${tenant}/${userId}`;
}

export interface HarnessStarterDeps {
  readonly client: Client;
  readonly cortex: CortexClient;
  readonly permissions: PermissionCache;
  readonly harnessTaskQueue: string;
}

/**
 * Starts the user's harness (spec `harness`, "One harness per user"): strictly one workflow
 * `harness/{tenant}/{user}`; a repeated start returns the existing one. Capability token is issued before workflow start.
 */
export async function ensureHarness(deps: HarnessStarterDeps, tenant: string, userId: string): Promise<{ workflowId: string; started: boolean }> {
  const workflowId = harnessId(tenant, userId);
  try {
    const d = await deps.client.workflow.getHandle(workflowId).describe();
    if (d.status.name === "RUNNING") {
      // Harness is running, but its token is lost (e.g. token store was cleared): re-issue permissions,
      // otherwise the gateway and tools cannot act on its behalf. Cortex failures are not suppressed here.
      if (!(await deps.permissions.get(workflowId).then(() => true, () => false))) {
        // Version is the one the harness is currently running on (from its snapshot), otherwise the active one.
        const snap = await deps.client.workflow
          .getHandle(workflowId)
          .query<{ agent?: { version?: number } }>("snapshot")
          .catch(() => undefined);
        const version = snap?.agent?.version ?? (await deps.cortex.getAgent(HARNESS_AGENT_ID)).currentVersion;
        if (version === null || version === undefined) throw new Error("harness agent has no published version");
        await deps.permissions.authorize({ runId: workflowId, userId, agentId: HARNESS_AGENT_ID, version, clientFacing: true });
      }
      return { workflowId, started: false };
    }
  } catch {
    // no such workflow — start it
  }
  const agent = await deps.cortex.getAgent(HARNESS_AGENT_ID);
  if (agent.currentVersion === null) throw new Error("harness agent has no published version");
  await deps.permissions.authorize({ runId: workflowId, userId, agentId: HARNESS_AGENT_ID, version: agent.currentVersion, clientFacing: true });
  try {
    await deps.client.workflow.start("agentWorkflow", {
      taskQueue: deps.harnessTaskQueue,
      workflowId,
      workflowIdConflictPolicy: "USE_EXISTING",
      args: [{ runId: workflowId, kind: "harness", tenant, userId, agentId: HARNESS_AGENT_ID, agentVersion: agent.currentVersion }],
      typedSearchAttributes: [
        { key: SA_TENANT, value: tenant },
        { key: SA_OWNER, value: userId },
        { key: SA_KIND, value: "harness" },
        { key: SA_AGENT, value: HARNESS_AGENT_ID },
        { key: SA_STATUS, value: "running" },
      ],
    });
    return { workflowId, started: true };
  } catch (e) {
    if (e instanceof WorkflowExecutionAlreadyStartedError) return { workflowId, started: false };
    throw e;
  }
}

/** Creates a space in the Space service (`POST /v1/spaces`), idempotent. */
export type CreateSpace = (tenant: string, userId: string, quotas?: { spaceBytes: number }) => Promise<{ created: boolean }>;

/** Activities for the user provisioning workflow (design, decision 15). */
export function createProvisioningActivities(deps: HarnessStarterDeps & { createSpace: CreateSpace }) {
  return {
    async createUserSpace(input: { tenant: string; userId: string; quotas?: { spaceBytes: number } }): Promise<{ created: boolean }> {
      return deps.createSpace(input.tenant, input.userId, input.quotas);
    },
    async startHarness(input: { tenant: string; userId: string }): Promise<{ workflowId: string; started: boolean }> {
      return ensureHarness(deps, input.tenant, input.userId);
    },
  };
}
