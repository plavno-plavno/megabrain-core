import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { WorkflowUpdateFailedError } from "@temporalio/client";
import { callTools, createAgentTestEnv, lastUserText, reply, runInput, tool, type AgentTestEnv } from "../testing/agent-env.js";
import { readConversationUpdate, snapshotQuery, switchConversationUpdate, userMessageSignal } from "./messages.js";

async function until(fn: () => boolean, ms = 20_000): Promise<void> {
  const deadline = Date.now() + ms;
  for (;;) {
    if (fn()) return;
    if (Date.now() > deadline) throw new Error("until timeout");
    await new Promise((r) => setTimeout(r, 100));
  }
}

const answers = (t: AgentTestEnv) => t.published.filter((e) => e.type === "assistant.message").length;

/** Rejection message from the Update validator. */
async function rejection(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    if (e instanceof WorkflowUpdateFailedError) return (e.cause as Error | undefined)?.message ?? e.message;
    throw e;
  }
  throw new Error("update was accepted");
}

describe("harness: Несколько диалогов пользователя", () => {
  let t: AgentTestEnv;
  beforeAll(async () => {
    t = await createAgentTestEnv({
      tools: [tool("mcp:erp/po.create", { approval: "always", risk: "irreversible" })],
      // The model reports how many user messages it sees and the last one.
      model: (req) =>
        lastUserText(req.messages) === "закажи"
          ? callTools([{ id: "c1", tool: "mcp:erp/po.create", input: { qty: 1 } }])
          : reply(`видно ${req.messages.filter((m) => m.role === "user").length}: ${lastUserText(req.messages)}`),
    });
  }, 120_000);
  afterAll(async () => t?.teardown());

  it("harness: Новый диалог и Возврат к прежнему диалогу — контекст модели и архив", async () => {
    const handle = await t.run(() =>
      t.env.client.workflow.start("agentWorkflow", { taskQueue: t.taskQueue, workflowId: `wf-conv-${Date.now()}`, args: [runInput({ kind: "harness", task: undefined })] }),
    );
    try {
      await t.run(() => handle.signal(userMessageSignal, { clientMessageId: "m1", text: "Остаток болтов М8?" }));
      await until(() => answers(t) >= 1);
      const first = (await t.run(() => handle.query(snapshotQuery))).conversationId as string;

      // New conversation: the model sees only the new message; the previous one is archived, titled after its first message.
      const fresh = await t.run(() => handle.executeUpdate(switchConversationUpdate, { args: [{ userId: "user:42" }] }));
      expect(fresh.conversationId).not.toBe(first);
      expect(fresh.messages).toEqual([]);
      expect(t.published.some((e) => e.type === "conversation.switched" && e.conversationId === fresh.conversationId)).toBe(true);
      await t.run(() => handle.signal(userMessageSignal, { clientMessageId: "m2", text: "Курс евро" }));
      await until(() => answers(t) >= 2);
      expect(t.published.filter((e) => e.type === "assistant.message").at(-1)).toMatchObject({ text: "видно 1: Курс евро" });
      const snap = await t.run(() => handle.query(snapshotQuery));
      expect(snap.conversations?.map((c) => [c.id, c.title, c.messageCount])).toEqual([
        [fresh.conversationId, "Курс евро", 2],
        [first, "Остаток болтов М8?", 2],
      ]);

      // The previous conversation can be read without switching.
      const read = await t.run(() => handle.executeUpdate(readConversationUpdate, { args: [{ userId: "user:42", conversationId: first }] }));
      expect(read.messages.map((m) => m.text)).toEqual(["Остаток болтов М8?", "видно 1: Остаток болтов М8?"]);

      // Switch back: the previous conversation is current, the model sees its messages, and the vacated one is archived.
      const back = await t.run(() => handle.executeUpdate(switchConversationUpdate, { args: [{ userId: "user:42", conversationId: first }] }));
      expect(back.conversationId).toBe(first);
      expect(back.messages).toHaveLength(2);
      await t.run(() => handle.signal(userMessageSignal, { clientMessageId: "m3", text: "А М10?" }));
      await until(() => answers(t) >= 3);
      expect(t.published.filter((e) => e.type === "assistant.message").at(-1)).toMatchObject({ text: "видно 2: А М10?" });
      const after = await t.run(() => handle.query(snapshotQuery));
      expect(after.conversationId).toBe(first);
      expect(after.conversations?.map((c) => c.id)).toEqual([first, fresh.conversationId]);

      // Foreign user and unknown conversation.
      expect(await rejection(t.run(() => handle.executeUpdate(readConversationUpdate, { args: [{ userId: "user:7", conversationId: first }] })))).toMatch(/^forbidden:/);
      expect(await rejection(t.run(() => handle.executeUpdate(switchConversationUpdate, { args: [{ userId: "user:42", conversationId: "c-none" }] })))).toMatch(/^not_found:/);
    } finally {
      await t.run(() => handle.terminate());
    }
  }, 120_000);

  it("harness: Переключение во время хода — отказ conflict, диалог не меняется", async () => {
    const handle = await t.run(() =>
      t.env.client.workflow.start("agentWorkflow", { taskQueue: t.taskQueue, workflowId: `wf-conv-busy-${Date.now()}`, args: [runInput({ kind: "harness", task: undefined })] }),
    );
    try {
      await t.run(() => handle.signal(userMessageSignal, { clientMessageId: "b1", text: "закажи" }));
      await until(() => t.published.some((e) => e.type === "approval.request" && e.requestId.startsWith(handle.workflowId)));
      const before = (await t.run(() => handle.query(snapshotQuery))).conversationId;
      expect(await rejection(t.run(() => handle.executeUpdate(switchConversationUpdate, { args: [{ userId: "user:42" }] })))).toMatch(/^conflict:/);
      expect((await t.run(() => handle.query(snapshotQuery))).conversationId).toBe(before);
    } finally {
      await t.run(() => handle.terminate());
    }
  }, 120_000);
});
