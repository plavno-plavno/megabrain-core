import { ApplicationFailure } from "@temporalio/common";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { callTools, createAgentTestEnv, reply, runInput, tool, type AgentTestEnv } from "../testing/agent-env.js";
import { decideApprovalUpdate, snapshotQuery, userMessageSignal } from "./messages.js";

// Tasks 7.5, 5.3, 5.3a: state carryover via Continue-As-New, agent version pinning,
// upgrading to a new version only with permissions for it. Continue-As-New threshold is lowered on the test server.
async function until(fn: () => boolean | Promise<boolean>, ms = 30_000): Promise<void> {
  const deadline = Date.now() + ms;
  for (;;) {
    if (await fn()) return;
    if (Date.now() > deadline) throw new Error("until timeout");
    await new Promise((r) => setTimeout(r, 100));
  }
}

const LOW_CAN = ["limit.historyCount.suggestContinueAsNew=40"];
const lastIsUser = (msgs: readonly { role: string }[]) => msgs[msgs.length - 1]?.role === "user";

async function runCount(t: AgentTestEnv, workflowId: string): Promise<number> {
  let n = 0;
  for await (const _ of t.env.client.workflow.list({ query: `WorkflowId = '${workflowId}'` })) n += 1;
  return n;
}

describe("agent-workflow: Длинный диалог", () => {
  let t: AgentTestEnv;
  beforeAll(async () => {
    t = await createAgentTestEnv({ dynamicConfig: LOW_CAN, model: (req) => reply(`ответ на «${(req.messages.at(-1) as { content?: string }).content}»`) });
  }, 120_000);
  afterAll(async () => t?.teardown());

  it("agent-workflow: Длинный диалог — harness продолжает в новом отрезке с тем же диалогом", async () => {
    const workflowId = `harness/acme/user:can-${Date.now()}`;
    const handle = await t.env.client.workflow.start("agentWorkflow", { taskQueue: t.taskQueue, workflowId, args: [runInput({ kind: "harness", task: undefined })] });
    try {
      for (let i = 1; i <= 8; i += 1) {
        await handle.signal(userMessageSignal, { clientMessageId: `m${i}`, text: `реплика ${i}` });
        await until(() => t.published.filter((e) => e.type === "assistant.message").length >= i);
      }
      await until(async () => (await runCount(t, workflowId)) >= 2);
      const snap = await t.env.client.workflow.getHandle(workflowId).query(snapshotQuery);
      const users = snap.messages.filter((m) => m.role === "user").map((m) => (m as { content: string }).content);
      expect(users).toEqual(Array.from({ length: 8 }, (_, i) => `реплика ${i + 1}`));
      expect((await t.env.client.workflow.getHandle(workflowId).describe()).status.name).toBe("RUNNING");
    } finally {
      await t.env.client.workflow.getHandle(workflowId).terminate().catch(() => undefined);
    }
  }, 120_000);

  it("agent-workflow: Крупный диалог переносится ссылкой на хранилище", async () => {
    const workflowId = `harness/acme/user:big-${Date.now()}`;
    const handle = await t.env.client.workflow.start("agentWorkflow", { taskQueue: t.taskQueue, workflowId, args: [runInput({ kind: "harness", task: undefined })] });
    try {
      const big = "x".repeat(300_000);
      let i = 0;
      while ((await runCount(t, workflowId)) < 2 && i < 12) {
        i += 1;
        await handle.signal(userMessageSignal, { clientMessageId: `b${i}`, text: i === 1 ? big : `ещё ${i}` });
        await until(() => t.published.filter((e) => e.type === "assistant.message" && e.responseId.startsWith(workflowId)).length >= i);
      }
      expect(t.transcripts.size).toBeGreaterThan(0);
      // The new run segment first loads the conversation from storage.
      await until(async () => (await t.env.client.workflow.getHandle(workflowId).query(snapshotQuery)).messages.some((m) => m.role === "user" && m.content === big));
    } finally {
      await t.env.client.workflow.getHandle(workflowId).terminate().catch(() => undefined);
    }
  }, 120_000);
});

describe("agent-workflow: Перенос при ожидающем согласовании", () => {
  let t: AgentTestEnv;
  beforeAll(async () => {
    t = await createAgentTestEnv({
      dynamicConfig: LOW_CAN,
      tools: [tool("mcp:erp/po.create", { approval: "always", risk: "irreversible" })],
      model: (req, n) => (lastIsUser(req.messages) && (req.messages.at(-1) as { content: string }).content === "создай заказ" ? callTools([{ id: `c${n}`, tool: "mcp:erp/po.create", input: { qty: 1 } }]) : reply("готово")),
    });
  }, 120_000);
  afterAll(async () => t?.teardown());

  it("agent-workflow: Перенос при ожидающем согласовании — запрос остаётся действующим после переноса", async () => {
    const workflowId = `harness/acme/user:pending-${Date.now()}`;
    const handle = await t.env.client.workflow.start("agentWorkflow", { taskQueue: t.taskQueue, workflowId, args: [runInput({ kind: "harness", task: undefined })] });
    try {
      await handle.signal(userMessageSignal, { clientMessageId: "m0", text: "создай заказ" });
      await until(() => t.published.some((e) => e.type === "approval.request"));
      const req = t.published.find((e) => e.type === "approval.request") as { requestId: string };
      // While waiting for a decision, signals bloat the history — the server suggests Continue-As-New.
      for (let i = 1; (await runCount(t, workflowId)) < 2 && i < 60; i += 1) {
        await handle.signal(userMessageSignal, { clientMessageId: `q${i}`, text: `в очереди ${i}` });
      }
      expect(await runCount(t, workflowId)).toBeGreaterThanOrEqual(2);
      const latest = t.env.client.workflow.getHandle(workflowId);
      expect((await latest.query(snapshotQuery)).pendingApprovals.map((p) => p.requestId)).toEqual([req.requestId]);
      const ack = await latest.executeUpdate(decideApprovalUpdate, { args: [{ requestId: req.requestId, decisionId: "d1", decision: "approve", userId: "user:42" }] });
      expect(ack.outcome).toBe("approved");
      await until(() => t.toolCalls.some((c) => c.tool === "mcp:erp/po.create"));
    } finally {
      await t.env.client.workflow.getHandle(workflowId).terminate().catch(() => undefined);
    }
  }, 120_000);
});

describe("agent-spec: Смена версии агента", () => {
  let current = 7;
  let refuseUpgrade = false;
  let t: AgentTestEnv;
  beforeAll(async () => {
    t = await createAgentTestEnv({
      dynamicConfig: LOW_CAN,
      model: () => reply("ok"),
      currentAgentVersion: () => current,
      onPrepare: (input, setup) => {
        if (input.upgrade && refuseUpgrade) throw ApplicationFailure.nonRetryable("cortex refused version", "CortexRefused");
        // Version 7 allows stock.get; version 8 also allows po.create.
        return { ...setup, tools: input.version >= 8 ? [tool("mcp:erp/stock.get"), tool("mcp:erp/po.create")] : [tool("mcp:erp/stock.get")] };
      },
    });
  }, 120_000);
  afterAll(async () => t?.teardown());

  it("agent-spec: Публикация во время запуска — идущий запуск остаётся на своей версии", async () => {
    current = 8;
    const result = await t.env.client.workflow.execute("agentWorkflow", { taskQueue: t.taskQueue, workflowId: `run-pin-${Date.now()}`, args: [runInput({ kind: "farm" })] });
    expect(result.status).toBe("completed");
    expect(t.prepareCalls.every((p) => p.version === 7)).toBe(true);
  }, 120_000);

  it("agent-spec: Долгоживущий workflow и У версий разные инструменты — версия 8 после переноса, если cortex её авторизовал, и po.create доступен", async () => {
    current = 8;
    refuseUpgrade = false;
    const workflowId = `harness/acme/user:upg-${Date.now()}`;
    const handle = await t.env.client.workflow.start("agentWorkflow", { taskQueue: t.taskQueue, workflowId, args: [runInput({ kind: "harness", task: undefined })] });
    try {
      for (let i = 1; (await runCount(t, workflowId)) < 2 && i < 40; i += 1) {
        await handle.signal(userMessageSignal, { clientMessageId: `u${i}`, text: `r${i}` });
        await new Promise((r) => setTimeout(r, 100));
      }
      await until(async () => (await t.env.client.workflow.getHandle(workflowId).query(snapshotQuery)).agent.version === 8);
      expect(t.prepareCalls.some((p) => p.version === 8 && p.upgrade === true)).toBe(true);
      // The next segment runs under spec 8: po.create is available to the model.
      const before = t.modelCalls.length;
      await handle.signal(userMessageSignal, { clientMessageId: `after-${Date.now()}`, text: "после перехода" });
      await until(async () => t.modelCalls.length > before);
      expect(t.modelCalls.at(-1)?.request.tools.map((x) => x.key)).toContain("mcp:erp/po.create");
    } finally {
      await t.env.client.workflow.getHandle(workflowId).terminate().catch(() => undefined);
    }
  }, 120_000);

  it("agent-spec: Cortex отказал в версии 8 и Cortex недоступен в точке перехода — работа продолжается по спеке 7, po.create недоступен", async () => {
    current = 8;
    refuseUpgrade = true;
    const workflowId = `harness/acme/user:refuse-${Date.now()}`;
    const handle = await t.env.client.workflow.start("agentWorkflow", { taskQueue: t.taskQueue, workflowId, args: [runInput({ kind: "harness", task: undefined })] });
    try {
      for (let i = 1; (await runCount(t, workflowId)) < 2 && i < 40; i += 1) {
        await handle.signal(userMessageSignal, { clientMessageId: `v${i}`, text: `s${i}` });
        await new Promise((r) => setTimeout(r, 100));
      }
      expect(await runCount(t, workflowId)).toBeGreaterThanOrEqual(2);
      expect((await t.env.client.workflow.getHandle(workflowId).query(snapshotQuery)).agent.version).toBe(7);
      const before = t.modelCalls.length;
      await handle.signal(userMessageSignal, { clientMessageId: `after-${Date.now()}`, text: "после отказа" });
      await until(async () => t.modelCalls.length > before);
      expect(t.modelCalls.at(-1)?.request.tools.map((x) => x.key)).not.toContain("mcp:erp/po.create");
    } finally {
      await t.env.client.workflow.getHandle(workflowId).terminate().catch(() => undefined);
    }
  }, 120_000);
});

describe("agent-spec: Смена версии перед ходом harness'а", () => {
  // Without a lowered Continue-As-New threshold: rollover is triggered only by an active version change in cortex.
  let current: number | null = 7;
  let refuse = false;
  let t: AgentTestEnv;
  beforeAll(async () => {
    t = await createAgentTestEnv({
      model: () => reply("ok"),
      currentAgentVersion: () => current,
      onPrepare: (input, setup) => {
        if (input.upgrade && refuse) throw ApplicationFailure.nonRetryable("cortex refused version", "CortexRefused");
        return { ...setup, tools: input.version >= 8 ? [tool("mcp:erp/stock.get"), tool("mcp:erp/po.create")] : [tool("mcp:erp/stock.get")] };
      },
    });
  }, 120_000);
  afterAll(async () => t?.teardown());

  const start = async (name: string, agentVersion = 7) => {
    const workflowId = `harness/acme/user:${name}-${Date.now()}`;
    const handle = await t.env.client.workflow.start("agentWorkflow", { taskQueue: t.taskQueue, workflowId, args: [runInput({ kind: "harness", task: undefined, agentVersion })] });
    return { workflowId, handle };
  };
  const say = async (workflowId: string, text: string) => {
    const before = t.modelCalls.length;
    await t.env.client.workflow.getHandle(workflowId).signal(userMessageSignal, { clientMessageId: `${text}-${Date.now()}`, text });
    await until(() => t.modelCalls.length > before);
    return t.modelCalls.at(-1)?.request.tools.map((x) => x.key) ?? [];
  };
  const version = async (workflowId: string) => (await t.env.client.workflow.getHandle(workflowId).query(snapshotQuery)).agent.version;

  it("agent-spec: Публикация между ходами — следующий ход уже на новой версии", async () => {
    current = 7;
    refuse = false;
    const { workflowId } = await start("pub");
    try {
      expect(await say(workflowId, "до публикации")).not.toContain("mcp:erp/po.create");
      current = 8;
      expect(await say(workflowId, "после публикации")).toContain("mcp:erp/po.create");
      expect(await version(workflowId)).toBe(8);
      expect(t.prepareCalls.some((p) => p.version === 8 && p.upgrade === true)).toBe(true);
    } finally {
      await t.env.client.workflow.getHandle(workflowId).terminate().catch(() => undefined);
    }
  }, 120_000);

  it("agent-spec: Откат — harness на версии 8 переходит на включённую прежнюю версию 7 с полномочиями на неё", async () => {
    current = 8;
    refuse = false;
    const { workflowId } = await start("rollback", 8);
    try {
      expect(await say(workflowId, "на восьмой")).toContain("mcp:erp/po.create");
      current = 7;
      expect(await say(workflowId, "после отката")).not.toContain("mcp:erp/po.create");
      expect(await version(workflowId)).toBe(7);
      expect(t.prepareCalls.some((p) => p.version === 7 && p.upgrade === true)).toBe(true);
    } finally {
      await t.env.client.workflow.getHandle(workflowId).terminate().catch(() => undefined);
    }
  }, 120_000);

  it("agent-spec: Отказ не повторяется на каждом ходу — один перенос, дальше ходы на прежней версии", async () => {
    current = 7;
    refuse = true;
    const { workflowId } = await start("refuse-loop");
    try {
      await say(workflowId, "первый");
      current = 8;
      for (let i = 0; i < 4; i += 1) expect(await say(workflowId, `ход ${i}`)).not.toContain("mcp:erp/po.create");
      expect(await version(workflowId)).toBe(7);
      expect(await runCount(t, workflowId)).toBe(2);
    } finally {
      await t.env.client.workflow.getHandle(workflowId).terminate().catch(() => undefined);
    }
  }, 120_000);
});
