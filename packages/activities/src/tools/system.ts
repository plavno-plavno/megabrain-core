import { createHash } from "node:crypto";
import { WorkflowExecutionAlreadyStartedError, type Client } from "@temporalio/client";
import { defineSearchAttributeKey, SearchAttributeType } from "@temporalio/common";
import { z } from "zod";
import type { CortexClient, PermissionCache } from "@megabrain/auth";
import { CortexRefusedError } from "@megabrain/auth";
import type { BlobStore } from "../blob/store.js";
import { loadSkill } from "../spec/context.js";
import type { SpecRepository } from "../spec/repository.js";
import { ToolError, type ToolCallContext, type ToolHandler } from "./types.js";

/** Поисковые атрибуты workflow (design, решение 13). */
export const SA_TENANT = defineSearchAttributeKey("tenant", SearchAttributeType.KEYWORD);
export const SA_OWNER = defineSearchAttributeKey("owner", SearchAttributeType.KEYWORD);
export const SA_KIND = defineSearchAttributeKey("kind", SearchAttributeType.KEYWORD);
export const SA_STATUS = defineSearchAttributeKey("status", SearchAttributeType.KEYWORD);
export const SA_AGENT = defineSearchAttributeKey("agent", SearchAttributeType.KEYWORD);
export const SA_SPACE = defineSearchAttributeKey("space", SearchAttributeType.KEYWORD);

/** `skill.load`: текст скилла по запросу модели (спека `agent-spec`, «Модель запрашивает скилл»). */
export function skillLoadTool(deps: { specs: SpecRepository; blobs: BlobStore; permissions: PermissionCache }): ToolHandler {
  return {
    name: "skill.load",
    async execute(_key, input, ctx) {
      const name = z.object({ name: z.string() }).safeParse(input);
      if (!name.success) throw new ToolError("invalid_input", "expected { name }");
      const grant = await deps.permissions.get(ctx.runId);
      const spec = await deps.specs.get(ctx.agentId, grant.claims.agent.version);
      const text = await loadSkill(spec, name.data.name, deps.blobs);
      if (text === undefined) throw new ToolError("not_found", `skill ${name.data.name} is not in the agent spec`);
      return { name: name.data.name, text };
    },
  };
}

/** Агенты, которых запуск может запускать: `capabilities.canRunAgents` спеки его версии (спека `harness`, «Запуск только перечисленных агентов»). */
export type AllowedAgents = (ctx: ToolCallContext) => Promise<readonly string[]>;

/** `allowedAgents` по спеке версии запуска из токена полномочий. */
export function specAllowedAgents(deps: { specs: SpecRepository; permissions: PermissionCache }): AllowedAgents {
  return async (ctx) => {
    const grant = await deps.permissions.get(ctx.runId);
    return (await deps.specs.get(ctx.agentId, grant.claims.agent.version)).capabilities.canRunAgents;
  };
}

/** `list_agents` (спека `harness`, «Список доступных агентов»): только агенты, на запуск которых есть право и которые перечислены в спеке. */
export function listAgentsTool(cortex: CortexClient, allowedAgents?: AllowedAgents): ToolHandler {
  return {
    name: "list_agents",
    async execute(_key, _input, ctx) {
      const all = await cortex.listAvailableAgents(ctx.userId);
      if (!allowedAgents) return all;
      const allowed = new Set(await allowedAgents(ctx));
      return { ...all, agents: all.agents.filter((a) => allowed.has(a.id)) };
    },
  };
}

export interface RunAgentDeps {
  /** Создание грантов на вложения запуска (Space-сервис, от имени harness'а-владельца). */
  readonly grant?: (ownerRunId: string, childRunId: string, resource: string, expiresAt: string) => Promise<void>;
  readonly client: Client;
  readonly cortex: CortexClient;
  readonly permissions: PermissionCache;
  /** Очередь workflow развёртывания фермы. */
  readonly farmTaskQueue: string;
  /** Список разрешённых спекой агентов; без него проверка не выполняется (тесты с заглушкой). */
  readonly allowedAgents?: AllowedAgents;
}

const RunAgentInput = z.object({ agentId: z.string().min(1), task: z.string().min(1).max(20_000), attach: z.array(z.string()).max(50).optional() });

/**
 * `run_agent` (спека `harness`, «Запуск агента фермы»): сначала токен полномочий запуска (права не шире
 * прав harness'а-инициатора), затем старт workflow фермы; ответ — сразу, без ожидания итога.
 * Идентификатор запуска выводится из ключа операции: повтор activity не стартует второй запуск.
 */
export function runAgentTool(deps: RunAgentDeps): ToolHandler {
  return {
    name: "run_agent",
    async execute(_key, raw, ctx) {
      const input = RunAgentInput.safeParse(raw);
      if (!input.success) throw new ToolError("invalid_input", input.error.issues[0]?.message ?? "invalid input");
      const { agentId, task } = input.data;
      if (deps.allowedAgents && !(await deps.allowedAgents(ctx)).includes(agentId)) throw new ToolError("not_allowed", `agent ${agentId} is not in the list of agents this agent may run`);
      const agent = await deps.cortex.getAgent(agentId).catch((e: unknown) => {
        if (e instanceof CortexRefusedError) throw new ToolError("not_found", `agent ${agentId} is not available`);
        throw e;
      });
      if (agent.status !== "active" || agent.currentVersion === null) throw new ToolError("not_available", `agent ${agentId} is not available`);
      const suffix = createHash("sha256").update(ctx.idempotencyKey).digest("hex").slice(0, 16);
      const taskId = `run/${ctx.tenant}/${suffix}`;
      try {
        await deps.permissions.authorize({ runId: taskId, userId: ctx.userId, agentId, version: agent.currentVersion, parentRunId: ctx.runId });
      } catch (e) {
        if (e instanceof CortexRefusedError) throw new ToolError(e.code, `cortex refused the run: ${e.code}`);
        throw e;
      }
      // Вложения: грант на чтение только этому запуску (согласование пользователя — в цикле агента, до вызова).
      for (const resource of input.data.attach ?? []) {
        if (!deps.grant) throw new ToolError("attachments_unavailable", "space service is not configured");
        if (!/^files:(inbox|docs|artifacts)\/\S*$/.test(resource)) throw new ToolError("invalid_input", `attachment ${resource} must be files:{path}`);
        await deps.grant(ctx.runId, taskId, resource, new Date(Date.now() + 7 * 86_400_000).toISOString());
      }
      try {
        await deps.client.workflow.start("agentWorkflow", {
          taskQueue: deps.farmTaskQueue,
          workflowId: taskId,
          args: [
            {
              runId: taskId,
              kind: "farm",
              tenant: ctx.tenant,
              userId: ctx.userId,
              agentId,
              agentVersion: agent.currentVersion,
              task,
              streamKey: ctx.workflowId,
              parent: { workflowId: ctx.workflowId, taskId },
            },
          ],
          typedSearchAttributes: [
            { key: SA_TENANT, value: ctx.tenant },
            { key: SA_OWNER, value: ctx.userId },
            { key: SA_KIND, value: "agent_run" },
            { key: SA_AGENT, value: agentId },
            { key: SA_STATUS, value: "running" },
          ],
        });
      } catch (e) {
        if (!(e instanceof WorkflowExecutionAlreadyStartedError)) throw e;
      }
      return { taskId, agentId, status: "started", note: "Итог придёт отдельным сообщением, когда агент закончит." };
    },
  };
}
