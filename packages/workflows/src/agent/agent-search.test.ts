import { randomUUID } from "node:crypto";
import { toShownMessages } from "@megabrain/contracts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { cancelSignal, snapshotQuery, userMessageSignal } from "./messages.js";
import { createAgentTestEnv, reply, runInput, type AgentTestEnv } from "../testing/agent-env.js";

async function until(fn: () => boolean | Promise<boolean>, timeoutMs = 15_000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error("timed out waiting for workflow state");
}

describe("workspace-search: индексация личных диалогов и реплик в agentWorkflow", () => {
  let t: AgentTestEnv;

  beforeAll(async () => {
    t = await createAgentTestEnv({
      model: () => reply("Договор INV-2026-042 проверен и согласован."),
    });
  }, 30_000);

  afterAll(async () => {
    await t?.teardown();
  });

  it("передаёт personalMeta для сообщения пользователя (с именами вложений без <attachments>) и ответа ассистента с точным ShownMessage.id", async () => {
    await t.run(async () => {
      const id = `harness-search-${randomUUID().slice(0, 8)}`;
      const handle = await t.env.client.workflow.start("agentWorkflow", {
        workflowId: id,
        taskQueue: t.taskQueue,
        args: [runInput({ runId: id, kind: "harness", agentId: "harness", agentVersion: 1, task: undefined })],
      });

      await handle.signal(userMessageSignal, {
        clientMessageId: "m-1",
        text: "Проверь договор INV-2026-042",
        attachments: ["inbox/Договор_Ромашка.docx"],
      });

      await until(() => t.published.some((e) => e.type === "assistant.message"));

      const snap = await handle.query(snapshotQuery);
      const shown = toShownMessages(snap.messages);
      expect(shown).toHaveLength(2);

      const personalPublishes = t.streamPublishes.filter((p) => p.personalMeta?.conversationId === snap.conversationId);
      expect(personalPublishes.length).toBeGreaterThanOrEqual(2);

      const userPub = personalPublishes.find((p) => p.personalMeta?.messages?.some((m) => m.role === "user"));
      expect(userPub?.personalMeta).toMatchObject({
        tenant: "acme",
        userId: "user:42",
        conversationId: snap.conversationId,
        title: "Проверь договор INV-2026-042",
      });
      expect(userPub?.personalMeta?.messages?.[0]).toMatchObject({
        role: "user",
        messageId: shown[0]!.id,
        seq: 1,
        text: "Проверь договор INV-2026-042",
        attachments: ["inbox/Договор_Ромашка.docx"],
      });
      expect(userPub?.personalMeta?.messages?.[0]?.text).not.toContain("<attachments>");

      const assistantPub = personalPublishes.find((p) => p.personalMeta?.messages?.some((m) => m.role === "assistant"));
      expect(assistantPub?.personalMeta?.messages?.[0]).toMatchObject({
        role: "assistant",
        messageId: shown[1]!.id,
        seq: 2,
        text: "Договор INV-2026-042 проверен и согласован.",
      });

      await handle.signal(cancelSignal, { reason: "done" });
      await handle.result();
    });
  }, 30_000);
});
