import { createHash } from "node:crypto";
import { WorkflowExecutionAlreadyStartedError, type Client } from "@temporalio/client";
import type { WorkspaceThreads } from "@megabrain/activities";
import type { CortexClient } from "@megabrain/auth";
import { TemporalRuntime } from "@megabrain/gateway";
import type { SpaceActivityBus, ThreadStatePort, WorkspaceSearchStore } from "@megabrain/stream";
import { spaceThreadWorkflowId } from "@megabrain/workflows";

export function workspaceThreads(
  client: Client,
  cortex: Pick<CortexClient, "getSpaceMember">,
  spaceTaskQueue: string,
  state?: ThreadStatePort,
  search?: WorkspaceSearchStore,
  activity?: SpaceActivityBus,
): WorkspaceThreads {
  const runtime = new TemporalRuntime(client, { spaceTaskQueue });
  return {
    async list(spaceId, { tenant, userId }) {
      const threads = state
        ? await state.listThreads({ spaceId, tenant, userId, limit: 500 })
        : await runtime.listSpaceThreads(tenant, spaceId);
      return threads.map(({ id, title }) => ({ id, title }));
    },
    async get(spaceId, id, { tenant }) {
      const snap = await runtime.spaceThreadSnapshot(tenant, spaceId, id);
      if (!snap?.ready || snap.archived || snap.spaceId !== spaceId || snap.threadId !== id) return;
      return { id, title: snap.title };
    },
    async change(spaceId, cmd, ctx, actor, key, expected) {
      const { tenant, userId } = ctx;
      const member = await cortex.getSpaceMember(spaceId, userId);
      if (member.spaceId !== spaceId || member.userId !== userId || !["editor", "owner"].includes(member.role)) return;
      const digest = createHash("sha256")
        .update(JSON.stringify([tenant, spaceId, userId, key]))
        .digest("hex")
        .slice(0, 32);
      const id = cmd.op === "create_thread" ? "thr_" + digest : expected?.id;
      if (!id) return;
      const handle = client.workflow.getHandle(spaceThreadWorkflowId(tenant, spaceId, id));
      if (cmd.op === "create_thread") {
        try {
          await runtime.createSpaceThread(tenant, spaceId, userId, cmd.title, id);
        } catch (e) {
          if (!(e instanceof WorkflowExecutionAlreadyStartedError)) throw e;
        }
      } else {
        if (!expected) return;
        const action =
          cmd.op === "rename_thread"
            ? { op: "rename", title: cmd.title }
            : cmd.op === "archive_thread"
              ? { op: "archive" }
              : cmd.op === "post_message"
                ? { op: "post", message: { clientMessageId: "workspace-" + digest, userId, userName: actor, text: cmd.text } }
                : null;
        if (!action) return;
        const accepted = await client.connection.withDeadline(Date.now() + 15000, () =>
          handle.executeUpdate("workspaceThreadAction", {
            args: [{ ...action, expectedTitle: expected.title }],
            updateId: "workspace-" + digest,
          }),
        );
        if (accepted !== true) return;
        if (cmd.op === "archive_thread") {
          await state?.archiveThread({ tenant, spaceId, threadId: id });
          await search?.deleteThread(tenant, spaceId, id);
          await activity?.publish(tenant, spaceId, { type: "thread.deleted_activity", spaceId, threadId: id }).catch(() => undefined);
          return expected;
        }
        if (cmd.op === "post_message") return expected;
      }
      const snap = await runtime.spaceThreadSnapshot(tenant, spaceId, id);
      if (!snap || snap.archived || !("title" in cmd) || snap.title !== cmd.title) return;
      const { title, updatedAt } = snap;
      await state?.upsertThread({ tenant, spaceId, threadId: id, title, updatedAt, latestSeq: snap.messageCount });
      await search?.upsert({
        tenant,
        scope: "shared:" + spaceId,
        entityType: "thread",
        entityId: id,
        spaceId,
        threadId: id,
        title,
        body: "",
        updatedAt,
      });
      return { id, title };
    },
  };
}
