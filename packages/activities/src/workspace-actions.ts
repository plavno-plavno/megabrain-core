import { createHash } from "node:crypto";
import { WorkspaceCommand, WorkspaceLookup } from "@megabrain/contracts";
import type { PermissionCache } from "@megabrain/auth";
import { z } from "zod";
import { ToolError, type ToolCallContext, type ToolHandler } from "./tools/types.js";

export type WorkspaceThread = { id: string; title: string };
export interface WorkspaceThreads {
  list(spaceId: string, ctx: ToolCallContext): Promise<WorkspaceThread[]>;
  get(spaceId: string, id: string, ctx: ToolCallContext): Promise<WorkspaceThread | undefined>;
  change(
    spaceId: string,
    command: WorkspaceCommand,
    ctx: ToolCallContext,
    actor: string,
    key: string,
    expected?: WorkspaceThread,
  ): Promise<WorkspaceThread | undefined>;
}
type Deps = {
  permissions: Pick<PermissionCache, "get" | "refresh">;
  request(body: unknown): Promise<unknown>;
  threads: WorkspaceThreads;
};
const proof = z.object({
  stamp: z.string().length(64),
  preview: z.object({
    actor: z.object({ name: z.string(), userId: z.string() }),
    space: z.object({ spaceId: z.string(), title: z.string() }).nullable(),
    members: z.array(z.object({ name: z.string(), userId: z.string(), before: z.string().nullable(), after: z.string().nullable() })),
  }),
});
const request = z.strictObject({
  phase: z.enum(["preview", "apply"]),
  command: WorkspaceCommand,
  approved: z
    .object({
      stamp: z.string(),
      actor: z.object({ name: z.string(), userId: z.string() }),
      thread: z.object({ id: z.string(), title: z.string() }).optional(),
    })
    .optional(),
});
const invalid = (message: string): never => {
  throw new ToolError("invalid_input", message);
};
const forbidden = (): never => {
  throw new ToolError("forbidden", "Нет доступа к действию с пространством.");
};
const changed = (): never => {
  throw new ToolError("workspace_changed", "Данные изменились. Обнови список и запроси новое подтверждение.");
};

export function workspaceTools(d: Deps): ToolHandler[] {
  async function authorize(ctx: ToolCallContext, write: boolean) {
    if (
      ctx.spaceId ||
      ctx.threadId ||
      ctx.agentId !== "harness" ||
      ctx.runId !== "harness/" + ctx.tenant + "/" + ctx.userId ||
      ctx.workflowId !== ctx.runId
    )
      forbidden();
    const grant = await (write ? d.permissions.refresh(ctx.runId) : d.permissions.get(ctx.runId));
    const c = grant.claims;
    if (c.space_id || c.tenant !== ctx.tenant || c.run_id !== ctx.runId || c.agent.id !== ctx.agentId || c.sub !== ctx.userId) forbidden();
    return { runId: ctx.runId, actor: ctx.userId };
  }
  return [
    {
      name: "workspace_lookup",
      async execute(_, input, ctx) {
        const { data: query } = WorkspaceLookup.safeParse(input);
        if (!query) return invalid("Выбери spaces, people с query, members или threads с spaceId.");
        const base = await authorize(ctx, false);
        const info = z.record(z.string(), z.unknown()).parse(await d.request({ ...base, phase: "read", query }));
        return { ...info, untrusted: true, ...(query.op === "threads" ? { threads: await d.threads.list(query.spaceId, ctx) } : {}) };
      },
    },
    {
      name: "workspace_apply",
      async execute(_, raw, ctx) {
        const args = request.safeParse(raw);
        if (!args.success)
          return invalid(
            "Уточни название, список участников и роль каждого. Укажи members=[] для пространства без приглашений. Используй идентификаторы из workspace_lookup.",
          );
        const { phase, command, approved } = args.data;
        const base = await authorize(ctx, phase === "apply");
        const prepared = phase === "preview" ? proof.parse(await d.request({ ...base, phase: "preview", command })) : undefined;
        const thread = "threadId" in command ? await d.threads.get(command.spaceId, command.threadId, ctx) : undefined;
        if ("threadId" in command && !thread) return changed();
        if (prepared) return { stamp: prepared.stamp, command, ...prepared.preview, ...(thread ? { thread } : {}) };
        if (
          !approved ||
          approved.actor.userId !== ctx.userId ||
          approved.thread?.id !== thread?.id ||
          approved.thread?.title !== thread?.title
        )
          return changed();
        const key = createHash("sha256").update(ctx.idempotencyKey).digest("hex");
        const { spaceId, replayed } = z
          .object({ spaceId: z.string(), replayed: z.boolean() })
          .parse(await d.request({ ...base, phase: "apply", command, stamp: approved.stamp, key }));
        const work: WorkspaceCommand[] =
          command.op === "create_space"
            ? (command.threads ?? []).map((title) => ({ op: "create_thread", spaceId, title }))
            : ["create_thread", "rename_thread", "post_message", "archive_thread"].includes(command.op)
              ? [command]
              : [];
        const completed: WorkspaceThread[] = [];
        for (const [i, op] of work.entries()) {
          try {
            const result = await d.threads.change(spaceId, op, ctx, approved.actor.name, key + "-" + i, thread);
            if (!result) throw Error("not confirmed");
            completed.push(result);
          } catch {
            return {
              status: command.op === "create_space" ? "partial" : "unconfirmed",
              spaceId,
              completed,
              unconfirmedFrom: i,
              message: "Проверь список тредов. Выполнение оставшихся действий не подтверждено. Не повторяй автоматически.",
            };
          }
        }
        return { status: "completed", spaceId, op: command.op, replayed, threads: completed };
      },
    },
  ];
}
