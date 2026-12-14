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

/** Workflow search attributes (design, decision 13). */
export const SA_TENANT = defineSearchAttributeKey("tenant", SearchAttributeType.KEYWORD);
export const SA_OWNER = defineSearchAttributeKey("owner", SearchAttributeType.KEYWORD);
export const SA_KIND = defineSearchAttributeKey("kind", SearchAttributeType.KEYWORD);
export const SA_STATUS = defineSearchAttributeKey("status", SearchAttributeType.KEYWORD);
export const SA_AGENT = defineSearchAttributeKey("agent", SearchAttributeType.KEYWORD);
export const SA_SPACE = defineSearchAttributeKey("space", SearchAttributeType.KEYWORD);

/** `skill.load`: skill text requested by the model (spec `agent-spec`, "Model requests a skill"). */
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

/** Agents that the run is allowed to launch: `capabilities.canRunAgents` from its version spec (spec `harness`, "Run only listed agents"). */
export type AllowedAgents = (ctx: ToolCallContext) => Promise<readonly string[]>;

/** `allowedAgents` per the run's version spec from the authorization token. */
export function specAllowedAgents(deps: { specs: SpecRepository; permissions: PermissionCache }): AllowedAgents {
  return async (ctx) => {
    const grant = await deps.permissions.get(ctx.runId);
    return (await deps.specs.get(ctx.agentId, grant.claims.agent.version)).capabilities.canRunAgents;
  };
}

/** `list_agents` (spec `harness`, "List of available agents"): only agents the run is authorized to launch and that are listed in the spec. */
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
  /** Creating grants for run attachments (Space service, on behalf of the owner harness). */
  readonly grant?: (ownerRunId: string, childRunId: string, resource: string, expiresAt: string) => Promise<void>;
  readonly client: Client;
  readonly cortex: CortexClient;
  readonly permissions: PermissionCache;
  /** Farm deployment workflow queue. */
  readonly farmTaskQueue: string;
  /** List of agents allowed by the spec; if omitted, the check is skipped (stubbed tests). */
  readonly allowedAgents?: AllowedAgents;
}

const RunAgentInput = z.object({ agentId: z.string().min(1), task: z.string().min(1).max(20_000), attach: z.array(z.string()).max(50).optional() });

/**
 * `run_agent` (spec `harness`, "Launching a farm agent"): first acquire the run authorization token
 * (permissions no broader than the initiating harness), then start the farm workflow; returns immediately
 * without waiting for completion. Run ID is derived from the operation key: activity retry does not start a second run.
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
        if (e instanceof CortexRefusedError) throw new ToolError(e.code, `cortex refused the run: ${e.code}`, e.quota);
        throw e;
      }
      // Attachments: read grant scoped to this run only (user approval happens in the agent loop before the call).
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
