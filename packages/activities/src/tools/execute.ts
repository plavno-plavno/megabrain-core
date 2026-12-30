import { ApplicationFailure, CompleteAsyncError, Context } from "@temporalio/activity";
import { idempotencyKey, routeTool } from "@megabrain/contracts";
import { CortexUnavailableError, RunRevokedError, type PermissionCache } from "@megabrain/auth";
import { extractAllowedConnectionsFromTools } from "@megabrain/space";
import type { BlobStore } from "../blob/store.js";
import { writeClaimKey } from "./team-write.js";
import { redactSecrets } from "./redact.js";
import { ToolError, type ExecuteToolInput, type ToolHandler, type ToolOutcome } from "./types.js";

export const RUN_REVOKED_ERROR_TYPE = "RunRevoked";
export const QUOTA_EXCEEDED_ERROR_TYPE = "QuotaExceededError";

export interface ToolActivityDeps {
  readonly canApprove?: (spaceId: string, userId: string) => Promise<boolean>;
  readonly claimTeamWrite?: (key: string, runId: string) => Promise<boolean>;
  readonly handlers: readonly ToolHandler[];
  /** Verifying a call against the authorization token (spec `run-authorization`, "Local token verification"). */
  readonly permissions: Pick<PermissionCache, "get">;
  readonly blobs: BlobStore;
  /** Result exceeding the threshold (JSON bytes) is offloaded to storage (design, decision 13: 64 KB). */
  readonly largeResultBytes?: number;
  /** Summary length for a large result, in characters. */
  readonly summaryChars?: number;
  /** Secrets that must not be returned to the model: values are redacted from results and errors. */
  readonly secrets?: () => readonly string[];
  /** Optional activity context provider (defaults to Temporal `Context.current()`). */
  readonly context?: () => { readonly cancellationSignal: AbortSignal; heartbeat(details?: unknown): void };
}

/**
 * Tool execution activity. Registered on workers of each queue in its class;
 * the workflow decides which queue to pick via `routeTool`.
 */
export function createToolActivities(deps: ToolActivityDeps) {
  const byName = new Map(deps.handlers.map((h) => [h.name, h]));
  const threshold = deps.largeResultBytes ?? 64 * 1024;
  const summaryChars = deps.summaryChars ?? 2_000;

  const handlerFor = (key: string): ToolHandler | undefined => {
    const route = routeTool(key);
    if (!route) return undefined;
    if (route.source === "mcp") return byName.get(key.split("/")[0] as string);
    return byName.get(route.name);
  };

  return {
    async executeTool(input: ExecuteToolInput): Promise<ToolOutcome> {
      const ctx = deps.context ? deps.context() : Context.current();
      const route = routeTool(input.tool);
      const handler = handlerFor(input.tool);
      if (!route || !handler) return { ok: false, error: { code: "tool_unavailable", message: `tool ${input.tool} is not available` } };

      if (input.checkApprover && input.spaceId && !(await deps.canApprove?.(input.spaceId, input.userId))) {
        return { ok: false, error: { code: "denied", message: "Space access changed before execution." } };
      }

      // Registry and connection tools are authorized only by the run's authorization token.
      let allowedConnections: string[] | undefined;
      if (route.source === "registry" || route.source === "mcp") {
        try {
          const grant = await deps.permissions.get(input.runId);
          if (!grant.allows(input.tool)) {
            return { ok: false, error: { code: "denied", message: `tool ${input.tool} is not allowed for this run` } };
          }
          if (input.verificationOnly && grant.tool(input.tool)?.risk !== "read") {
            return { ok: false, error: { code: "denied", message: "Team verification is read-only." } };
          }
          if (input.teamBatch && input.spaceId && grant.tool(input.tool)?.risk !== "read") {
            if (!deps.claimTeamWrite || !(await deps.claimTeamWrite(writeClaimKey(input), input.runId))) {
              return { ok: false, error: { code: "team_write_conflict", message: "Another specialist may already be changing this target. Stop this write and report the conflict." } };
            }
          }
          if (grant.tools) {
            allowedConnections = extractAllowedConnectionsFromTools(Array.from(grant.tools.keys()));
          }
        } catch (e) {
          if (e instanceof RunRevokedError) {
            if (e.code === "quota_exceeded") {
              throw ApplicationFailure.create({
                type: QUOTA_EXCEEDED_ERROR_TYPE,
                message: e.message,
                nonRetryable: true,
                details: e.quota ? [e.quota] : [],
              });
            }
            throw ApplicationFailure.create({ type: RUN_REVOKED_ERROR_TYPE, message: e.message, nonRetryable: true });
          }
          if (e instanceof CortexUnavailableError) throw e; // retry per activity policy
          throw e;
        }
      }

      const secrets = deps.secrets?.() ?? [];
      // Sandbox requests and visual reviews can outlast the 30s Temporal
      // heartbeat deadline. page.create manages its own child-run heartbeat.
      let progress: unknown = { tool: route.name };
      const timer = route.queue === "sandbox" || route.name === "page.review"
        ? setInterval(() => ctx.heartbeat(progress), 10_000)
        : undefined;
      try {
        const output = await handler.execute(input.tool, input.input, {
          runId: input.runId,
          workflowId: input.workflowId,
          toolCallId: input.toolCallId,
          idempotencyKey: idempotencyKey(input.workflowId, input.toolCallId),
          tenant: input.tenant,
          userId: input.userId,
          agentId: input.agentId,
          ...(input.deviceId ? { deviceId: input.deviceId } : {}),
          ...(input.spaceId ? { spaceId: input.spaceId } : {}),
          ...(input.conversationId ? { conversationId: input.conversationId } : {}),
          ...(input.threadId ? { threadId: input.threadId } : {}),
          ...(input.streamKey ? { streamKey: input.streamKey } : {}),
          ...(allowedConnections !== undefined ? { allowedConnections } : {}),
          signal: ctx.cancellationSignal,
          heartbeat: (d) => {
            progress = d;
            ctx.heartbeat(d);
          },
        });
        const json = redactSecrets(JSON.stringify(output ?? null), secrets);
        if (Buffer.byteLength(json, "utf8") <= threshold) return { ok: true, output: JSON.parse(json) as unknown };
        const ref = `blob://results/${encodeURIComponent(input.workflowId)}/${encodeURIComponent(input.toolCallId)}.json`;
        await deps.blobs.putText(ref, json, "application/json");
        return { ok: true, ref, summary: json.slice(0, summaryChars), size: Buffer.byteLength(json, "utf8") };
      } catch (e) {
        if (e instanceof ToolError) {
          return {
            ok: false,
            error: {
              code: e.code,
              message: redactSecrets(e.message, secrets),
              ...(e.quota ? { quota: e.quota } : {}),
            },
          };
        }
        if (e instanceof ApplicationFailure || e instanceof CompleteAsyncError) throw e;
        // Transient failure: the activity will retry per its policy. Error message has no secrets.
        throw ApplicationFailure.create({
          type: "ToolFailure",
          message: redactSecrets(e instanceof Error ? e.message : String(e), secrets),
        });
      } finally {
        clearInterval(timer);
      }
    },
  };
}
