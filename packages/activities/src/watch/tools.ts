import { createHash } from "node:crypto";
import { WorkflowExecutionAlreadyStartedError, type Client } from "@temporalio/client";
import { externalChatCall } from "@megabrain/space";
import {
  ChatWatchUrl,
  CreateWatchInput,
  DEFAULT_WATCH_QUOTAS,
  durationToMs,
  type WatchQuotas,
  type WatchSpec,
  type WatchState,
} from "@megabrain/contracts";
import { SA_AGENT, SA_KIND, SA_OWNER, SA_STATUS, SA_TENANT } from "../tools/system.js";
import { ToolError, type ToolHandler } from "../tools/types.js";

export interface WatchToolDeps {
  readonly client: Client;
  readonly webFetch: ToolHandler;
  readonly taskQueue: string;
  readonly quotas?: WatchQuotas;
  readonly model: { provider: string; id: string };
  /** Notification channels configured in the installation; defaults to e-mail only. */
  readonly channels?: readonly ("email" | "whatsapp")[];
}

/** Harness watch tools: `create_watch`, `list_watches`, `cancel_watch` (specs `watches`, `harness`). */
export function watchTools(deps: WatchToolDeps): ToolHandler[] {
  const q = deps.quotas ?? DEFAULT_WATCH_QUOTAS;
  const ownerQuery = (tenant: string, userId: string) =>
    `tenant = '${tenant}' AND owner = '${userId.replace(/'/g, "\\'")}' AND kind = 'watch'`;
  return [
    {
      name: "create_watch",
      async execute(_key, raw, ctx) {
        const parsed = CreateWatchInput.safeParse(raw);
        if (!parsed.success) throw new ToolError("invalid_input", parsed.error.issues[0]?.message ?? "invalid input");
        const input = parsed.data;
        const interval = input.interval ?? q.defaultInterval;
        const until = input.until ?? new Date(Date.now() + Math.min(30, q.maxLifetimeDays) * 86_400_000).toISOString();
        const channels = deps.channels ?? ["email"];
        if (input.channel && !channels.includes(input.channel)) {
          throw new ToolError(
            "unsupported_channel",
            `channel ${input.channel} is not available; available: ${channels.join(", ")}`,
          );
        }
        const chat = ChatWatchUrl.safeParse(input.url).success;
        const scope =
          ctx.spaceId && !ctx.spaceId.startsWith("personal:")
            ? "shared:" + ctx.spaceId.replace(/^shared:/, "")
            : "personal:" + ctx.userId;
        if (input.kind && input.kind !== (chat ? "external_chat" : "web"))
          throw new ToolError("unsupported_target", `target kind ${input.kind} does not match the URL`);
        // Role quotas (spec "Watch quotas").
        if (durationToMs(interval) < durationToMs(q.minInterval))
          throw new ToolError("quota_interval", `interval is below the minimum ${q.minInterval}`);
        const expires = new Date(until.length === 10 ? `${until}T23:59:59Z` : until);
        const maxExpires = Date.now() + q.maxLifetimeDays * 86_400_000;
        if (expires.getTime() > maxExpires)
          throw new ToolError("quota_lifetime", `lifetime exceeds the maximum of ${q.maxLifetimeDays} days`);
        if (expires.getTime() <= Date.now()) throw new ToolError("invalid_input", "until must be in the future");
        const active = await deps.client.workflow.count(
          `${ownerQuery(ctx.tenant, ctx.userId)} AND ExecutionStatus = 'Running'`,
        );
        if (active.count >= q.maxActive)
          throw new ToolError("quota_active", `active watches limit ${q.maxActive} reached`);
        // Initial fetch: target is reachable and not on an internal network (spec "Target unreachable on creation").
        if (chat) {
          await externalChatCall({
            op: "watch",
            binding: input.url.slice("telegram://source/".length),
            tenant: ctx.tenant,
            owner: ctx.userId,
            scope,
          }).catch(() => {
            throw new ToolError("target_unavailable", "Telegram source unavailable");
          });
        } else
          try {
            const page = (await deps.webFetch.execute("web.fetch@1", { url: input.url }, ctx)) as { status: number };
            if (page.status >= 400) throw new ToolError("target_unavailable", `page returned HTTP ${page.status}`);
          } catch (e) {
            if (e instanceof ToolError)
              throw e.code === "target_unavailable" || e.code === "blocked_address"
                ? e
                : new ToolError("target_unavailable", e.message);
            throw new ToolError("target_unavailable", e instanceof Error ? e.message : String(e));
          }
        const id = `watch/${ctx.tenant}/${createHash("sha256").update(ctx.idempotencyKey).digest("hex").slice(0, 16)}`;
        const spec: WatchSpec = {
          id,
          owner: { tenant: ctx.tenant, userId: ctx.userId },
          title: input.title ?? input.condition.slice(0, 80),
          target: chat ? { kind: "external_chat", url: input.url, scope } : { kind: "web", url: input.url },
          // Jitter — 10% of the interval, capped at 5 minutes: checks across different watches do not align.
          schedule: { interval, jitter: `${Math.max(1, Math.min(300, Math.floor(durationToMs(interval) / 10_000)))}s` },
          condition: input.condition,
          onMatch: { ...(input.channel ? { channel: input.channel } : {}), then: "stop" },
          exit: { expiresAt: expires.toISOString(), maxConsecutiveErrors: 5 },
          budget: { maxLlmCalls: q.maxLlmCalls },
          model: deps.model,
        };
        try {
          await deps.client.workflow.start("watchWorkflow", {
            taskQueue: deps.taskQueue,
            workflowId: id,
            args: [{ spec }],
            typedSearchAttributes: [
              { key: SA_TENANT, value: ctx.tenant },
              { key: SA_OWNER, value: ctx.userId },
              { key: SA_KIND, value: "watch" },
              { key: SA_AGENT, value: "watch" },
              { key: SA_STATUS, value: "active" },
            ],
          });
        } catch (e) {
          if (!(e instanceof WorkflowExecutionAlreadyStartedError)) throw e; // retry — same watch
        }
        return {
          watchId: id,
          title: spec.title,
          interval,
          expiresAt: spec.exit.expiresAt,
          channel: input.channel ?? "по настройке пользователя",
        };
      },
    },
    {
      name: "list_watches",
      async execute(_key, _input, ctx) {
        const out: WatchState[] = [];
        for await (const wf of deps.client.workflow.list({ query: ownerQuery(ctx.tenant, ctx.userId) })) {
          if (wf.status.name === "RUNNING") {
            try {
              out.push(await deps.client.workflow.getHandle(wf.workflowId).query<WatchState>("watchState"));
              continue;
            } catch {
              // no response — show based on visibility
            }
          }
          const result =
            wf.status.name === "COMPLETED"
              ? await deps.client.workflow
                  .getHandle(wf.workflowId)
                  .result()
                  .catch(() => undefined)
              : undefined;
          if (result) out.push(result as WatchState);
        }
        return { watches: out };
      },
    },
    {
      name: "cancel_watch",
      async execute(_key, raw, ctx) {
        const watchId = (raw as { watchId?: unknown } | undefined)?.watchId;
        if (typeof watchId !== "string") throw new ToolError("invalid_input", "expected { watchId }");
        const h = deps.client.workflow.getHandle(watchId);
        const d = await h.describe().catch(() => undefined);
        if (!d || d.searchAttributes.owner?.[0] !== ctx.userId || d.searchAttributes.tenant?.[0] !== ctx.tenant)
          throw new ToolError("not_found", "watch not found");
        await h.signal("cancel", { reason: "cancelled by owner" });
        return { watchId, status: "cancelled" };
      },
    },
  ];
}
