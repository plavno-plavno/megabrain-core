import { describe, expect, it, vi } from "vitest";
import { createSpaceThreadActivities, type SpaceThreadActivityDeps } from "@megabrain/activities";
import { createAgentTestEnv, lastUserText, reply, callTools, tool, runInput } from "../testing/agent-env.js";
import { threadMessageSignal, threadSnapshotQuery } from "./space-thread-workflow.js";
import { cancelSignal } from "../agent/messages.js";
import { assignmentsFor } from "./team.js";

const candidates = ["sales", "stock"].map((id) => ({ id, title: id.toUpperCase(), description: id }));
const assignments = candidates.map(({ id }) => ({ agentId: id, task: "Check " + id }));

describe("Space team", () => {
  it("rejects unlisted, duplicate and malformed assignments before any launch", () => {
    for (const bad of [assignments[0], { agentId: "outside", task: "read" }, { agentId: "stock", task: " " }]) {
      expect(assignmentsFor({ candidates }, { assignments: [assignments[0], bad] })).toBeUndefined();
    }
  });

  it("starts distinct specialists, reports their answers in the thread and synthesizes them once", async () => {
    const authorize = vi.fn();
    const getAgent = vi.fn(async (id: string) => ({ id, currentVersion: 7, status: "active" }));
    const cortex = {
      getAgent,
      getSpace: async () => ({ agents: ["sales", "stock", "forbidden"] }),
      getAgentVersion: async () => ({ spec: { capabilities: { canRunAgents: ["sales", "stock", "outside"] } } }),
      listAvailableAgents: async () => ({ agents: [...candidates, { id: "outside" }, { id: "forbidden" }] }),
    };
    const permissions = { authorize, get: async () => ({ claims: { sub: "user:42", tenant: "acme", space_id: "shared:spc_1", agent: { id: "harness", version: 7 } } }) };
    let release!: () => void;
    const hold = new Promise<void>(resolve => { release = resolve; });
    const t = await createAgentTestEnv({
      tools: [tool("mcp:erp/stock.get")],
      executeTool: async () => { await hold; return { ok: true, output: { stock: 12 } }; },
      dispatchSpaceAgentRun: (input) => createSpaceThreadActivities({
        client: t.env.client, farmTaskQueue: t.taskQueue, cortex, permissions,
      } as unknown as SpaceThreadActivityDeps).dispatchSpaceAgentRun(input),
      model: (req) => {
        const msg = lastUserText(req.messages);
        if (req.responseSchema) return { ...reply(""), object: { assignments } };
        if (msg.includes("Результаты команды")) return reply("Summary");
        if (msg.includes("Check stock")) return callTools([{ id: "stock", tool: "mcp:erp/stock.get" }]);
        return reply(msg.includes("Q1") ? "12 units" : "23 orders");
      },
    });
    try {
      const thread = await t.env.client.workflow.start("spaceThreadWorkflow", {
        workflowId: "thread/acme/spc_1/th_1", taskQueue: t.taskQueue,
        args: [{ tenant: "acme", spaceId: "spc_1", threadId: "th_1", title: "Team", createdBy: "user:42" }],
      });
      const msg = { clientMessageId: "m1", userId: "user:42", userName: "Anna", text: "Report", mentions: ["agent:harness", "team:auto"] };
      await thread.signal(threadMessageSignal, msg);
      await thread.signal(threadMessageSignal, msg);
      await vi.waitFor(() => expect(t.toolCalls).toHaveLength(1), { timeout: 10000 });
      const active = (await thread.query(threadSnapshotQuery)).activeRuns;
      const stock = active.find(run => run.agentId === "stock")!;
      expect(stock.taskTitle).toBe("Check stock");
      const follow = { ...msg, mentions: ["team:follow:" + stock.runId] };
      await thread.signal(threadMessageSignal, { ...follow, userId: "user:2", clientMessageId: "m2", text: "unauthorized" });
      await thread.signal(threadMessageSignal, { ...follow, clientMessageId: "m3", text: "Q1" });
      // Wait until the thread has finished handling the follow-up signal before releasing the tool.
      await thread.signal(threadMessageSignal, { ...msg, clientMessageId: "m4", text: "note", mentions: [] });
      await vi.waitFor(async () => expect((await thread.query(threadSnapshotQuery)).messages.some(m => m.text === "note")).toBe(true));
      release();
      await vi.waitFor(() => expect(t.published.some(e => e.type === "assistant.message" && e.text === "Summary")).toBe(true), { timeout: 15000 });
      const snap = await thread.query(threadSnapshotQuery);
      expect(snap.activeRuns).toEqual([]);
      expect(snap.messages.map(m => m.text)).toEqual(expect.arrayContaining(["12 units", "23 orders", "Report", "Summary", "Q1"]));
      expect(snap.messages.some(m => m.text.includes("Уточнение не доставлено"))).toBe(true);
      expect(t.modelCalls.every(c => !JSON.stringify(c.request.messages).includes("unauthorized"))).toBe(true);
      expect(t.modelCalls).toHaveLength(5);
      expect(t.modelCalls[0]!.stream).toBeUndefined();
      expect(t.modelCalls[0]!.request.system).not.toMatch(/outside|forbidden/);
      expect(lastUserText(t.modelCalls[4]!.request.messages)).toContain("12 units");
      expect(lastUserText(t.modelCalls[4]!.request.messages)).toContain("23 orders");
      expect(authorize).toHaveBeenCalledTimes(3);
      expect(authorize.mock.calls[0]![0]).toMatchObject({ agentId: "harness", clientFacing: true });
      for (const [req] of authorize.mock.calls.slice(1)) {
        expect(req).toMatchObject({ userId: "user:42", spaceId: "spc_1", threadId: "th_1", parentRunId: authorize.mock.calls[0]![0].runId, clientFacing: false });
      }
      expect(new Set(authorize.mock.calls.map(([req]) => req.runId)).size).toBe(3);
    } finally {
      release();
      await t.teardown();
    }
  }, 45000);
});

it("stops a waiting team and cancels the outstanding specialists", async () => {
  const dispatch = vi.fn(async ({ agentId }: { agentId: string }) => ({
    runId: "specialist-" + agentId, agentId, agentVersion: 1, agentTitle: agentId,
  }));
  const t = await createAgentTestEnv({
    dispatchSpaceAgentRun: dispatch,
    model: () => ({ ...reply(""), object: { assignments } }),
  });
  try {
    const children = await Promise.all(candidates.map(a => t.env.client.workflow.start("spaceThreadWorkflow", {
      taskQueue: t.taskQueue, workflowId: "specialist-" + a.id,
      args: [{ tenant: "acme", spaceId: "s", threadId: a.id, title: "child", createdBy: "user:42" }],
    })));
    const input = runInput({ agentId: "harness", spaceId: "s", threadId: "t", streamKey: "thread/acme/s/t", spaceTeam: { candidates } });
    const coordinator = await t.env.client.workflow.start("agentWorkflow", {
      taskQueue: t.taskQueue, workflowId: input.runId, args: [input],
    });
    await vi.waitFor(() => expect(dispatch).toHaveBeenCalledTimes(2), { timeout: 10000 });
    await coordinator.signal(cancelSignal, { reason: "stop team" });
    expect((await coordinator.result()).status).toBe("cancelled");
    for (const c of children) expect((await c.result()).archived).toBe(true);
    expect(t.modelCalls).toHaveLength(1);
  } finally {
    await t.teardown();
  }
}, 30000);
