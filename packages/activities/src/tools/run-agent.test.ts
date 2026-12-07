import type { Client } from "@temporalio/client";
import { CortexClient, MemoryTokenStore, PermissionCache, TokenVerifier } from "@megabrain/auth";
import { startStub, type RunningStub } from "@megabrain/cortex-stub";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runAgentTool } from "./system.js";
import { ToolError, type ToolCallContext } from "./types.js";

// run_agent с заглушкой cortex в процессе: отказ в праве на агента и полномочия агента в пределах прав пользователя.
describe("harness: Запуск агента фермы — права", () => {
  let stub: RunningStub;
  let started = 0;
  const client = { workflow: { start: async () => { started += 1; } } } as unknown as Client;
  const ctx = (userId: string): ToolCallContext => ({
    runId: `harness-run-${userId}`,
    workflowId: `harness/acme/${userId}`,
    toolCallId: `c-${Math.random().toString(36).slice(2)}`,
    idempotencyKey: `k-${Math.random().toString(36).slice(2)}`,
    tenant: "acme",
    userId,
    agentId: "harness",
    signal: new AbortController().signal,
    heartbeat: () => undefined,
  });
  let permissions: PermissionCache;
  let cortex: CortexClient;

  beforeAll(async () => {
    stub = await startStub((c) => {
      const u = c.users["user:7"] as { canRun: string[] };
      u.canRun = ["harness"];
    });
    cortex = new CortexClient({ baseUrl: stub.baseUrl, technicalToken: stub.technicalToken });
    permissions = new PermissionCache({ cortex, verifier: new TokenVerifier({ cortexUrl: stub.baseUrl }), store: new MemoryTokenStore() });
  });
  afterAll(async () => stub?.close());

  it("harness: Нет права на агента — запуск не стартует, пользователь получает причину", async () => {
    const tool = runAgentTool({ client, cortex, permissions, farmTaskQueue: "farm" });
    const err = await tool.execute("run_agent", { agentId: "supplier-monitor", task: "обзор" }, ctx("user:7")).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ToolError);
    expect((err as ToolError).message).toMatch(/cortex refused the run/);
    expect(started).toBe(0);
  });

  it("run-authorization: Запуск агента из harness'а — полномочия агента не шире прав пользователя", async () => {
    const res = await fetch(`${stub.baseUrl}/stub/users/user:42`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ deniedTools: ["mcp:erp/stock.get"] }) });
    expect(res.status).toBe(200);
    const tool = runAgentTool({ client, cortex, permissions, farmTaskQueue: "farm" });
    const out = (await tool.execute("run_agent", { agentId: "supplier-monitor", task: "обзор" }, ctx("user:42"))) as { taskId: string };
    expect(started).toBe(1);
    const grant = await permissions.get(out.taskId);
    expect(grant.allows("mcp:erp/stock.get")).toBe(false);
    expect(grant.allows("web.fetch@1")).toBe(true);
  });
});
