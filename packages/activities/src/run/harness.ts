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
 * Запуск harness'а пользователя (спека `harness`, «Один harness на пользователя»): ровно один workflow
 * `harness/{tenant}/{user}`; повторный запуск возвращает существующий. Токен полномочий — до старта workflow.
 */
export async function ensureHarness(deps: HarnessStarterDeps, tenant: string, userId: string): Promise<{ workflowId: string; started: boolean }> {
  const workflowId = harnessId(tenant, userId);
  try {
    const d = await deps.client.workflow.getHandle(workflowId).describe();
    if (d.status.name === "RUNNING") {
      // Harness идёт, но его токен потерян (например, очищено хранилище токенов): права выдаются заново,
      // иначе шлюз и инструменты не могут действовать от его имени. Отказ cortex здесь не скрывается.
      if (!(await deps.permissions.get(workflowId).then(() => true, () => false))) {
        // Версия — та, на которой harness работает сейчас (из его снимка), иначе действующая.
        const snap = await deps.client.workflow
          .getHandle(workflowId)
          .query<{ agent?: { version?: number } }>("snapshot")
          .catch(() => undefined);
        const version = snap?.agent?.version ?? (await deps.cortex.getAgent(HARNESS_AGENT_ID)).currentVersion;
        if (version === null || version === undefined) throw new Error("harness agent has no published version");
        await deps.permissions.authorize({ runId: workflowId, userId, agentId: HARNESS_AGENT_ID, version });
      }
      return { workflowId, started: false };
    }
  } catch {
    // нет такого workflow — запускаем
  }
  const agent = await deps.cortex.getAgent(HARNESS_AGENT_ID);
  if (agent.currentVersion === null) throw new Error("harness agent has no published version");
  await deps.permissions.authorize({ runId: workflowId, userId, agentId: HARNESS_AGENT_ID, version: agent.currentVersion });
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

/** Создание пространства в Space-сервисе (`POST /v1/spaces`), идемпотентно. */
export type CreateSpace = (tenant: string, userId: string, quotas?: { spaceBytes: number }) => Promise<{ created: boolean }>;

/** Activity workflow подготовки пользователя (design, решение 15). */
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
