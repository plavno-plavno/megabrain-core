import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { callTools, createAgentTestEnv, reply, runInput, tool, type AgentTestEnv } from "../testing/agent-env.js";
import { decideApprovalUpdate, userMessageSignal } from "./messages.js";

async function until(fn: () => boolean, ms = 20_000): Promise<void> {
  const deadline = Date.now() + ms;
  for (;;) {
    if (fn()) return;
    if (Date.now() > deadline) throw new Error("until timeout");
    await new Promise((r) => setTimeout(r, 100));
  }
}

describe("agent-observability: события и статусы workflow", () => {
  let mode: "auto-clear" | "auto-caution" | "tools" | "farm-flush" = "auto-clear";
  let turnCompletedBeforeSecondModel = false;
  let t: AgentTestEnv;

  beforeAll(async () => {
    t = await createAgentTestEnv({
      tools: [
        tool("web.fetch@1", { approval: "auto", risk: "write" }),
        tool("unknown.unroutable"),
        tool("space.save_artifact@1"),
      ],
      model: (req, n) => {
        if (mode === "auto-clear") {
          if (req.responseSchema) {
            return { text: "", toolCalls: [], finishReason: "stop", usage: { inputTokens: 7, outputTokens: 3, totalTokens: 10 }, object: { verdict: "clear" } };
          }
          if (req.messages.at(-1)?.role === "user") return callTools([{ id: `c-${n}`, tool: "web.fetch@1", input: { url: "https://example.com" } }], 11);
          return reply("готово", 13);
        }
        if (mode === "auto-caution") {
          if (req.responseSchema) {
            return { text: "", toolCalls: [], finishReason: "stop", usage: { inputTokens: 5, outputTokens: 2, totalTokens: 7 }, object: { verdict: "caution" } };
          }
          if (req.messages.at(-1)?.role === "user") return callTools([{ id: `c-${n}`, tool: "web.fetch@1", input: { url: "https://example.com" } }], 10);
          return reply("выполнено", 12);
        }
        if (mode === "tools") {
          const last = req.messages.at(-1);
          if (last?.role === "user") return callTools([{ id: "c-unavail", tool: "unknown.unroutable" }]);
          if (last?.role === "tool" && last.tool === "unknown.unroutable") {
            return callTools([{ id: "c-art", tool: "space.save_artifact@1", input: { name: "r.md", title: "Отчёт", content: "ok" } }]);
          }
          return reply("итог");
        }
        const userMsgs = req.messages.filter((m) => m.role === "user");
        if (userMsgs.length >= 2) {
          turnCompletedBeforeSecondModel = t.agentEvents.some((e) => e.type === "turn.completed");
        }
        return reply(`ответ ${userMsgs.length}`);
      },
      executeTool: ({ tool: name }) =>
        name === "space.save_artifact@1"
          ? { ok: true, output: { path: "artifacts/supplier-monitor/run-1/r.md", title: "Отчёт", type: "text/markdown" } }
          : { ok: true, output: {} },
    });
  }, 120_000);

  afterAll(async () => t?.teardown());

  beforeEach(() => {
    t.published.length = 0;
    t.agentEvents.length = 0;
    t.toolCalls.length = 0;
    turnCompletedBeforeSecondModel = false;
  });

  it("classify clear: эмитит approval.decided(auto/approved) и учитывает токены классификатора", async () => {
    mode = "auto-clear";
    const workflowId = `obs-auto-clear-${Date.now()}`;
    const res = await t.env.client.workflow.execute("agentWorkflow", {
      taskQueue: t.taskQueue,
      workflowId,
      args: [runInput({ kind: "farm" })],
    });
    expect(res.status).toBe("completed");
    // 11 (шаг 1) + 10 (классификатор) + 13 (шаг 2) = 34
    expect(res.usage.totalTokens).toBe(34);
    const autoDecided = t.agentEvents.find((e) => e.type === "approval.decided");
    expect(autoDecided).toMatchObject({ type: "approval.decided", decidedBy: "auto", decision: "approved", tool: "web.fetch@1" });
    const turnCompleted = t.agentEvents.find((e) => e.type === "turn.completed");
    expect(turnCompleted).toMatchObject({ type: "turn.completed", usage: { totalTokens: 34 }, model: { provider: "fake", id: "fake" } });
    expect(t.agentEvents.every((e) => /^[^@]+@[^#]+#\d+$/.test(e.id))).toBe(true);
  }, 120_000);

  it("classify caution: учитывает токены классификатора и передаёт решение человеку без auto-decided", async () => {
    mode = "auto-caution";
    const workflowId = `obs-auto-caution-${Date.now()}`;
    const handle = await t.env.client.workflow.start("agentWorkflow", {
      taskQueue: t.taskQueue,
      workflowId,
      args: [runInput({ kind: "farm" })],
    });
    await until(() => t.published.some((e) => e.type === "approval.request"));
    expect(t.agentEvents.some((e) => e.type === "approval.decided" && e.decidedBy === "auto")).toBe(false);
    expect(t.agentEvents.some((e) => e.type === "approval.requested" && e.policy === "auto")).toBe(true);
    const descWaiting = await handle.describe();
    expect(descWaiting.searchAttributes.status).toEqual(["waiting_approval"]);

    const req = t.published.find((e) => e.type === "approval.request") as { requestId: string };
    await handle.executeUpdate(decideApprovalUpdate, { args: [{ requestId: req.requestId, decisionId: "d1", decision: "approve", userId: "user:42" }] });
    const res = await handle.result();
    expect(res.status).toBe("completed");
    // 10 + 7 + 12 = 29
    expect(res.usage.totalTokens).toBe(29);
    const userDecided = t.agentEvents.find((e) => e.type === "approval.decided");
    expect(userDecided).toMatchObject({ type: "approval.decided", decidedBy: "user", decidedByUserId: "user:42", decision: "approved" });
    const descDone = await handle.describe();
    expect(descDone.searchAttributes.status).toEqual(["completed"]);
  }, 120_000);

  it("tool_unavailable и artifactPath: корректно эмитит коды ошибок и путь артефакта", async () => {
    mode = "tools";
    const res = await t.env.client.workflow.execute("agentWorkflow", {
      taskQueue: t.taskQueue,
      workflowId: `obs-tools-${Date.now()}`,
      args: [runInput({ kind: "farm" })],
    });
    expect(res.status).toBe("completed");
    const unavail = t.agentEvents.find((e) => e.type === "tool.called" && e.tool === "unknown.unroutable");
    expect(unavail).toMatchObject({ type: "tool.called", outcome: "failed", errorCode: "tool_unavailable" });
    expect(t.published.some((e) => e.type === "tool.finished" && e.tool === "unknown.unroutable" && e.outcome === "failed")).toBe(true);

    const saved = t.agentEvents.find((e) => e.type === "tool.called" && e.tool === "space.save_artifact@1");
    expect(saved).toMatchObject({ type: "tool.called", outcome: "ok", artifactPath: "artifacts/supplier-monitor/run-1/r.md" });
  }, 120_000);

  it("многоходовой farm: публикует turn.completed сразу после первого хода до старта второго хода", async () => {
    mode = "farm-flush";
    const handle = await t.env.client.workflow.start("agentWorkflow", {
      taskQueue: t.taskQueue,
      workflowId: `obs-farm-flush-${Date.now()}`,
      args: [runInput({ kind: "farm", task: "ход 1" })],
    });
    await handle.signal(userMessageSignal, { clientMessageId: "m2", text: "ход 2" });
    const res = await handle.result();
    expect(res.status).toBe("completed");
    expect(turnCompletedBeforeSecondModel).toBe(true);
    expect(t.agentEvents.filter((e) => e.type === "turn.completed")).toHaveLength(2);
  }, 120_000);
});
