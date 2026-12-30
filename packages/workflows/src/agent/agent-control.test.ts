import { describe, expect, it, vi } from "vitest";
import { callTools, createAgentTestEnv, reply, runInput, tool, type AgentTestOptions } from "../testing/agent-env.js";
import { snapshotQuery, taskResultSignal, userMessageSignal } from "./messages.js";
import type { AgentRunInput } from "./types.js";

const write = tool("mcp:erp/create_order", { risk: "irreversible" });
const read = tool("mcp:erp/stock.get");
const args = { qty: 2, sku: "A" };
const mutate = (id: string) => ({ tool: write.key, id, input: args });
const receipt = { ok: true as const, output: { order_id: 8, ...args } };
const partial = (text: string) => ({ ...reply(text), finishReason: "length" });
async function farm(opts: AgentTestOptions, overrides?: Partial<AgentRunInput>) {
  const env = await createAgentTestEnv(opts);
  try {
    const input = runInput(overrides);
    const result = await env.env.client.workflow.execute("agentWorkflow", {
      taskQueue: env.taskQueue, workflowId: input.runId, args: [input],
    });
    return { ...env, result };
  } finally {
    await env.teardown();
  }
}

describe("bounded recovery and effect checks", () => {
  it("joins streamed fragments once, charges every step and leaves no synthetic turns in personal history", async () => {
    const env = await createAgentTestEnv({
      tools: [write],
      model: (_req, n) => [partial("Part one. "), reply(""), reply("Part two.")][n]!,
    });
    try {
      const h = await env.env.client.workflow.start("agentWorkflow", {
        taskQueue: env.taskQueue, workflowId: "continuation", args: [runInput({ kind: "harness", task: undefined })],
      });
      await h.signal(userMessageSignal, { clientMessageId: "1", text: "Report" });
      await vi.waitFor(() => expect(env.published.some(e => e.type === "assistant.message")).toBe(true), { timeout: 12000 });
      const snap = await h.query(snapshotQuery);
      expect(snap.messages).toEqual([
        { role: "user", messageId: expect.stringMatching(/^m-/),meta:{ts:expect.any(String)}, content: "Report" },
        { role: "assistant", messageId: expect.stringMatching(/^continuation#/),meta:{ts:expect.any(String)}, content: "Part one. Part two." },
      ]);
      expect(env.usageReports).toHaveLength(3);
      expect(env.modelCalls[1]!.request.tools).toEqual([]);
      expect(new Set(env.modelCalls.map(c => c.stream?.responseId)).size).toBe(1);
      expect(env.published.filter(e => e.type === "assistant.message")).toHaveLength(1);
      await h.terminate();
    } finally { await env.teardown(); }
  }, 30000);

  it.each([
    ["empty", reply(" "), 2],
    ["length", partial("truncated"), 3],
    ["filtered", { ...reply("hidden"), finishReason: "content-filter" }, 1],
    ["truncated tool", { ...callTools([mutate("a")]), finishReason: "length" }, 1],
  ] as const)("does not mark %s as completed", async (_case, response, count) => {
    const t = await farm({ tools: [write], model: () => response });
    expect(t.result.status).toBe("failed");
    expect(t.modelCalls).toHaveLength(count);
    expect(t.toolCalls).toHaveLength(0);
    expect(t.result.text).not.toContain("hidden");
  }, 30000);

  it("checks the token budget before dispatch", async () => {
    const t = await farm({ tools: [write], setup: { limits: { maxSteps: 5, maxTokens: 15, timeoutMs: 60000 } },
      model: () => callTools([mutate("a")], 20) });
    expect(t.result.status).toBe("limit_exceeded");
    expect(t.toolCalls).toHaveLength(0);
  }, 30000);

  it("does not retry an MCP mutation when the response is lost", async () => {
    const t = await farm({ tools: [write], model: () => callTools([mutate("a")]),
      executeTool: () => { throw new Error("connection lost"); } });
    expect(t.result.status).toBe("failed");
    expect(t.result.text).toContain("Check the destination");
    expect(t.toolCalls).toHaveLength(1);
    expect(t.modelCalls).toHaveLength(1);
  }, 30000);

  it("still retries read transport errors", async () => {
    let attempts = 0;
    const t = await farm({ tools: [read], model: (_r, n) => n ? reply("OK") : callTools([{ id: "a", tool: read.key }]),
      executeTool: () => { if (!attempts++) throw new Error("connection lost"); return receipt; } });
    expect(t.result.status).toBe("completed");
    expect(t.toolCalls).toHaveLength(2);
  }, 30000);

  it("does not let a missing receipt or a subsequent model claim turn into a success", async () => {
    const t = await farm({ tools: [write], model: (_req, n) => n ? reply("Done") :
      callTools([mutate("a"), { ...mutate("b"), input: { ...args, sku: "B" } }]),
      executeTool: () => ({ ok: true, output: { order_id: 42, sku: "unrelated", qty: 2 } }) });
    expect(t.toolCalls).toHaveLength(1);
    expect(t.result.status).toBe("failed");
    expect(t.result.text).toContain("Check the destination");
  }, 30000);

  it("does not report a failed delivery as a successful task", async () => {
    const t = await farm({ tools: [write], model: (_req, n) => n ? reply("Done") : callTools([mutate("a")]),
      executeTool: () => ({ ok: false, error: { code: "invalid_input", message: "missing company" } }) });
    expect(t.result.status).toBe("failed");
    expect(t.result.text).not.toContain("Done");
  }, 30000);

  it.each([true, false])("handles a corrected Word request after invalid JSON (saved=%s)", async (saved) => {
    const key = "doc.create@1";
    const t = await farm({
      tools: [tool(key, { risk: "write" })],
      model: (_req, n) => n === 0 ? callTools([{ id: "a", tool: key, input: "{bad" }])
        : n === 1 ? callTools([{ id: "b", tool: key, input: { slug: "memo" } }]) : reply("Готово"),
      executeTool: ({ input }) => typeof input === "string"
        ? { ok: false, error: { code: "invalid_input", message: "expected object" } }
        : saved ? { ok: true, output: { path: "artifacts/harness/r/memo.docx", title: "Memo", wordCount: 4, sectionsCount: 1 } }
        : { ok: false, error: { code: "not_found", message: "space does not exist" } },
    });
    expect(t.result.status).toBe(saved ? "completed" : "failed");
    expect(t.result.text).toContain(saved ? "Готово" : "Файловое хранилище");
  }, 30000);

  it("allows polling while results change", async () => {
    let qty = 0;
    const t = await farm({ tools: [read], model: (_req, n) => n < 4 ? callTools([{ id: String(n), tool: read.key }]) : reply("OK"),
      executeTool: () => ({ ok: true, output: { qty: ++qty } }) });
    expect(t.result.status).toBe("completed");
    expect(t.toolCalls).toHaveLength(4);
  }, 30000);

  it.each([write.key, "doc.create@1", "space.save_artifact@1", "page.create@1"])("requires a receipt from %s", async key => {
    const t = await farm({ tools: [tool(key, { risk: "write" })],
      model: (_req, n) => n ? reply("Done") : callTools([{ id: "a", tool: key }]),
      executeTool: () => ({ ok: true, output: {} }) });
    expect(t.result.status).toBe("failed");
    expect(t.agentEvents.some(e => e.type === "tool.called" && e.errorCode === "outcome_unknown")).toBe(true);
  }, 30000);

  it("blocks a duplicate write in one batch and a regenerated call in the next", async () => {
    const t = await farm({ tools: [write],
      model: (_req, n) => n === 0 ? callTools([mutate("a"), mutate("b")]) : n === 1
        ? callTools([{ ...mutate("c"), input: { sku: "A", qty: 2 } }]) : reply("Order 8"),
      executeTool: () => receipt });
    expect(t.result.status).toBe("completed");
    expect(t.toolCalls).toHaveLength(1);
    expect(t.modelCalls[2]!.request.messages.at(-1)).toMatchObject({ isError: true, output: { error: { code: "repeat_blocked" } } });
  }, 30000);

  it("offers an alternative after stalled reads, then terminates a loop with fresh call IDs", async () => {
    const t = await farm({ tools: [read], model: (_r, n) => callTools([{ id: String(n), tool: read.key }]) });
    expect(t.result.status).toBe("limit_exceeded");
    expect(t.modelCalls).toHaveLength(4);
    expect(t.toolCalls).toHaveLength(2);
  }, 30000);

  it("restricts the second round to read-only tools, even on a hallucinated action", async () => {
    const t = await farm({ tools: [read, write], model: (_req, n) => n ? reply("No changes") : callTools([mutate("a")]) },
      { verificationOnly: true, teamParentRunId: "coordinator" });
    expect(t.modelCalls[0]!.request.tools.map(x => x.key)).toEqual([read.key]);
    expect(t.toolCalls).toHaveLength(0);
  }, 30000);
});

it.each(["failed", "conflicting"])("replans a %s team report once, then synthesizes both rounds", async mode => {
  const candidates = ["supply", "finance"].map(id => ({ id, title: id, description: id }));
  const plan = { assignments: [{ agentId: "supply", task: "check supply" }] };
  const verify = { assignments: [{ agentId: "finance", task: "verify totals" }] };
  const input = runInput({ agentId: "harness", spaceId: "s", threadId: "t", streamKey: "thread/acme/s/t", spaceTeam: { candidates } });
  const dispatch = vi.fn(async ({ agentId }: {agentId: string}) => ({ runId: "run-" + agentId, agentId, agentVersion: 1, agentTitle: agentId }));
  const t = await createAgentTestEnv({
    dispatchSpaceAgentRun: dispatch,
    model: (_req,n) => {
      if (!n) return { ...reply(""), object: plan };
      if (n === 1) return mode === "failed" ? { ...reply(""), object: verify } :
        callTools([{ id: "v", tool: "verify_team_findings", input: verify }]);
      return reply("Checked");
    },
  });
  try {
    const h = await t.env.client.workflow.start("agentWorkflow", { taskQueue: t.taskQueue, workflowId: input.runId, args: [input] });
    for (const [i, agentId] of ["supply","finance"].entries()) {
      await vi.waitFor(() => expect(dispatch).toHaveBeenCalledTimes(i + 1), { timeout: 10000 });
      await h.signal(taskResultSignal, { agentId, taskId: "run-" + agentId, title: agentId, text: "evidence-" + i,
        status: !i && mode === "failed" ? "failed" : "completed" });
    }
    expect((await h.result()).text).toBe("Checked");
    expect(dispatch.mock.calls[1]![0]).toMatchObject({ verificationOnly: true, clientMessageId: input.runId + "/verify" });
    expect(t.modelCalls[2]!.request.tools).toEqual([]);
    for (const n of [0,1]) expect(JSON.stringify(t.modelCalls[2]!.request.messages)).toContain("evidence-" + n);
  } finally { await t.teardown(); }
}, 30000);
