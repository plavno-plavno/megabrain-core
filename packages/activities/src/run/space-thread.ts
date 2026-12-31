import { createHash } from "node:crypto";
import { WorkflowExecutionAlreadyStartedError, type Client } from "@temporalio/client";
import { ApplicationFailure } from "@temporalio/activity";
import { CortexRefusedError, type CortexClient, type PermissionCache } from "@megabrain/auth";
import { QUOTA_EXCEEDED_ERROR_TYPE } from "../tools/execute.js";
import { SA_AGENT, SA_KIND, SA_OWNER, SA_SPACE, SA_STATUS, SA_TENANT } from "../tools/system.js";
import type { DistillThreadMessagesInput } from "../context/thread-summary.js";

/** Stable across activity retries. Also used by the read-only latency report. */
export function spaceAgentRunId(input: { tenant: string; threadWorkflowId: string; clientMessageId: string; agentId: string }) {
  const suffix = createHash("sha256")
    .update(`${input.threadWorkflowId}:${input.clientMessageId}:${input.agentId}`)
    .digest("hex").slice(0, 16);
  return `run/${input.tenant}/${suffix}`;
}

export interface SpaceThreadActivityDeps {
  readonly client: Client;
  readonly cortex: CortexClient;
  readonly permissions: PermissionCache;
  readonly farmTaskQueue: string;
  readonly spaceUrl?: string;
  readonly technicalToken?: string;
}

export function createSpaceThreadActivities(deps: SpaceThreadActivityDeps) {
  return {
    async dispatchSpaceAgentRun(input: {
      preferenceTurn?: { at: number; id: string; text: string };
      tenant: string;
      spaceId: string;
      threadId: string;
      threadWorkflowId: string;
      userId: string;
      agentId: string;
      prompt: string;
      taskTitle?: string;
      attachments?: readonly string[];
      clientMessageId: string;
      parallel?: boolean;
      autoTeam?: boolean;
      teamParentRunId?: string;
      verificationOnly?: boolean;
    }): Promise<{ runId: string; agentId: string; agentVersion: number; agentTitle: string }> {
      if (input.autoTeam && (input.agentId !== "harness" || input.teamParentRunId)) {
        throw ApplicationFailure.nonRetryable("Only the Space orchestrator can coordinate a team", "RunRefused");
      }
      if (input.teamParentRunId) {
        // Revalidate the initiating version before each launch. The model cannot select a parent or scope.
        const { claims } = await deps.permissions.get(input.teamParentRunId);
        if (claims.agent.id !== "harness" || claims.sub !== input.userId || claims.tenant !== input.tenant || claims.space_id !== `shared:${input.spaceId}` || input.agentId === "harness") {
          throw ApplicationFailure.nonRetryable("Invalid Space delegation", "RunRefused");
        }
        const { spec } = await deps.cortex.getAgentVersion("harness", claims.agent.version);
        if (!spec.capabilities.canRunAgents.includes(input.agentId)) {
          throw ApplicationFailure.nonRetryable("Agent not delegated to this orchestrator", "RunRefused");
        }
      }
      let agent;
      try {
        agent = await deps.cortex.getAgent(input.agentId);
      } catch (e) {
        if (e instanceof CortexRefusedError) {
          throw ApplicationFailure.nonRetryable(`agent ${input.agentId} is not available: ${e.code}`, "AgentUnavailable");
        }
        throw e;
      }
      if (agent.status !== "active" || agent.currentVersion === null) {
        throw ApplicationFailure.nonRetryable(`agent ${input.agentId} is not available`, "AgentUnavailable");
      }

      const runId = spaceAgentRunId(input);

      try {
        await deps.permissions.authorize({
          runId,
          userId: input.userId,
          agentId: input.agentId,
          version: agent.currentVersion,
          spaceId: input.spaceId,
          threadId: input.threadId,
          // Delegation must not auto-attach platform tools outside the parent grant.
          ...(input.teamParentRunId ? { parentRunId: input.teamParentRunId, clientFacing: false } : { clientFacing: true }),
        });
      } catch (e) {
        if (e instanceof CortexRefusedError) {
          if (e.code === "quota_exceeded") {
            throw ApplicationFailure.create({
              type: QUOTA_EXCEEDED_ERROR_TYPE,
              message: e.message,
              nonRetryable: true,
              details: e.quota ? [e.quota] : [],
            });
          }
          throw ApplicationFailure.nonRetryable(`cortex refused the run: ${e.code}`, "RunRefused");
        }
        throw e;
      }

      if (input.attachments?.length) {
        if (!deps.spaceUrl || !deps.technicalToken) {
          throw ApplicationFailure.nonRetryable("space service is not configured for attachments", "SpaceUnavailable");
        }
        const expiresAt = new Date(Date.now() + 7 * 86_400_000).toISOString();
        for (const att of input.attachments) {
          const resource = att.startsWith("files:") ? att : `files:${att}`;
          const res = await fetch(`${deps.spaceUrl}/v1/grants`, {
            method: "POST",
            headers: {
              authorization: `Bearer ${deps.technicalToken}`,
              "content-type": "application/json",
            },
            body: JSON.stringify({
              tenant: input.tenant,
              spaceId: `shared:${input.spaceId}`,
              owner: input.userId,
              runId,
              resource,
              expiresAt,
            }),
            signal: AbortSignal.timeout(10_000),
          });
          if (!res.ok) {
            throw new Error(`space grant failed (${res.status})`);
          }
        }
      }

      // A direct Atlas run already has its display title. Only team selection
      // needs the directory and the two independent, version-scoped lookups.
      const [available, teamConfig] = await Promise.all([
        input.autoTeam || input.agentId !== "harness"
          ? deps.cortex.listAvailableAgents(input.userId).catch(() => ({ agents: [] }))
          : undefined,
        input.autoTeam
          ? Promise.all([deps.cortex.getSpace(input.spaceId), deps.cortex.getAgentVersion("harness", agent.currentVersion)])
          : undefined,
      ]);
      const agentTitle = input.agentId === "harness" ? "Атлас" : (available?.agents.find((a) => a.id === input.agentId)?.title ?? input.agentId);
      let spaceTeam;
      if (teamConfig && available) {
        const [space, { spec }] = teamConfig;
        const candidates = available.agents
          .filter((a) => a.id !== "harness" && a.kind !== "system" && space.agents.includes(a.id) && spec.capabilities.canRunAgents.includes(a.id))
          .map(({ id, title, description }) => ({ id, title, description: description.slice(0, 500) }));
        spaceTeam = { candidates, attachments: input.attachments };
      }

      try {
        await deps.client.workflow.start("agentWorkflow", {
          taskQueue: deps.farmTaskQueue,
          workflowId: runId,
          workflowIdReusePolicy: "REJECT_DUPLICATE",
          args: [
            {
              runId,
              kind: "farm",
              tenant: input.tenant,
              userId: input.userId,
              agentId: input.agentId,
              agentVersion: agent.currentVersion,
              agentTitle,
              spaceId: input.spaceId,
              threadId: input.threadId,
              task: input.prompt,
              ...(input.preferenceTurn && !input.teamParentRunId && !input.autoTeam && !input.parallel && input.agentId === "harness"
                ? { preferenceTurn: input.preferenceTurn } : {}),
              ...(spaceTeam ? { spaceTeam } : {}),
              ...(input.teamParentRunId || input.parallel ? { teamBatch: input.teamParentRunId ?? input.clientMessageId } : {}),
              ...(input.teamParentRunId ? { teamParentRunId: input.teamParentRunId } : {}),
              ...(input.verificationOnly && input.teamParentRunId ? { verificationOnly: true } : {}),
              ...(input.taskTitle ? { taskTitle: input.taskTitle } : {}),
              streamKey: input.threadWorkflowId,
              parent: { workflowId: input.threadWorkflowId, taskId: runId },
            },
          ],
          typedSearchAttributes: [
            { key: SA_TENANT, value: input.tenant },
            { key: SA_OWNER, value: input.userId },
            { key: SA_KIND, value: "agent_run" },
            { key: SA_AGENT, value: input.agentId },
            { key: SA_SPACE, value: input.spaceId },
            { key: SA_STATUS, value: "running" },
          ],
        });
      } catch (e) {
        if (!(e instanceof WorkflowExecutionAlreadyStartedError)) throw e;
      }

      return { runId, agentId: input.agentId, agentVersion: agent.currentVersion, agentTitle };
    },

    async scheduleThreadSummary(input: DistillThreadMessagesInput): Promise<void> {
      const workflowId = `thread-summary/${input.tenant}/${input.spaceId}/${input.threadId}@seq-${input.toSeq}`;
      try {
        await deps.client.workflow.start("summarizeThreadWorkflow", {
          taskQueue: deps.farmTaskQueue,
          workflowId,
          args: [input],
        });
      } catch (e) {
        if (!(e instanceof WorkflowExecutionAlreadyStartedError)) throw e;
      }
    },
  };
}
