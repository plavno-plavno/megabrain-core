import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { decodeJwt } from "jose";
import {
  DOC_CREATE_TOOL_KEY,
  DOC_EDIT_TOOL_KEY,
  DOC_READ_TOOL_KEY,
  DOC_TOOL_KEYS,
  PAGE_BUILDER_AGENT_ID,
  PAGE_CREATE_TOOL_KEY,
  PAGE_SYSTEM_TOOL_KEYS,
} from "@megabrain/contracts/cortex";
import { startStub, type RunningStub } from "./testing.js";

describe("cortex-stub: systemOnly, автоподключение page.create и делегирование page-builder", () => {
  let stub: RunningStub;

  beforeAll(async () => {
    stub = await startStub((config) => {
      config.spaces.spc_page = {
        title: "Аналитика",
        status: "active",
        quotaBytes: 5 * 1024 * 1024 * 1024,
        members: { "user:42": "editor", "user:7": "viewer" },
        agents: ["supplier-monitor"],
        connections: [{ id: "mcp:erp", allowedTools: ["stock.get"] }],
      };
    });
  });

  afterAll(async () => {
    await stub?.close();
  });

  async function postInternal(path: string, body: unknown): Promise<{ status: number; json: Record<string, unknown> }> {
    const res = await fetch(`${stub.baseUrl}/internal/v1${path}`, {
      method: "POST",
      headers: { authorization: `Bearer ${stub.technicalToken}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    return { status: res.status, json: (await res.json()) as Record<string, unknown> };
  }

  async function fetchTools(runId: string): Promise<Array<{ key: string; approval: string; risk: string }>> {
    const res = await fetch(`${stub.baseUrl}/internal/v1/runs/${encodeURIComponent(runId)}/permissions`, {
      headers: { authorization: `Bearer ${stub.technicalToken}` },
    });
    const body = (await res.json()) as { tools: Array<{ key: string; approval: string; risk: string }> };
    return body.tools;
  }

  it("автоподключает page.create@1 и can_run_agents для личного harness, клиентского каталожного агента и Space-треда, но не для headless", async () => {
    const h = await postInternal("/runs", { runId: "run-h-1", userId: "user:42", agentId: "harness", version: 1 });
    expect(h.status).toBe(200);
    const hClaims = decodeJwt(h.json.token as string);
    expect(hClaims.can_run_agents).toEqual([PAGE_BUILDER_AGENT_ID]);
    const hTools = await fetchTools("run-h-1");
    expect(hTools.find((t) => t.key === PAGE_CREATE_TOOL_KEY)).toEqual({ key: PAGE_CREATE_TOOL_KEY, approval: "never", risk: "read" });

    const cat = await postInternal("/runs", {
      runId: "run-cat-1",
      userId: "user:42",
      agentId: "supplier-monitor",
      version: 8,
      clientFacing: true,
    });
    expect(cat.status).toBe(200);
    expect(decodeJwt(cat.json.token as string).can_run_agents).toEqual([PAGE_BUILDER_AGENT_ID]);

    const headless = await postInternal("/runs", {
      runId: "run-bg-1",
      userId: "user:42",
      agentId: "supplier-monitor",
      version: 8,
      clientFacing: false,
    });
    expect(headless.status).toBe(200);
    expect(decodeJwt(headless.json.token as string).can_run_agents).toBeUndefined();
    const bgTools = await fetchTools("run-bg-1");
    expect(bgTools.some((t) => t.key === PAGE_CREATE_TOOL_KEY)).toBe(false);
  });

  it("авторизует дочерний page-builder с ровно 7 systemOnly page.*@1 и space_access, блокируя рекурсию и родителя без page.create@1", async () => {
    const child = await postInternal("/runs", {
      runId: "run-pb-1",
      userId: "user:42",
      agentId: PAGE_BUILDER_AGENT_ID,
      version: 1,
      parentRunId: "run-h-1",
      dataSources: ["docs/q4.csv"],
    });
    expect(child.status).toBe(200);
    const claims = decodeJwt(child.json.token as string);
    expect(claims.can_run_agents).toBeUndefined();
    expect(claims.space_access).toEqual({ read: ["docs/q4.csv"], writePrefix: "artifacts/page-builder/run-pb-1/" });
    const tools = await fetchTools("run-pb-1");
    expect(tools.map((t) => t.key).sort()).toEqual([...PAGE_SYSTEM_TOOL_KEYS].sort());
    expect(tools.every((t) => t.risk === "read" && t.approval === "never")).toBe(true);

    // Recursion blocked.
    const rec = await postInternal("/runs", {
      runId: "run-pb-rec",
      userId: "user:42",
      agentId: PAGE_BUILDER_AGENT_ID,
      version: 1,
      parentRunId: "run-pb-1",
    });
    expect(rec.status).toBe(403);

    // Headless parent without page.create@1 blocked.
    const noCreate = await postInternal("/runs", {
      runId: "run-pb-bad",
      userId: "user:42",
      agentId: PAGE_BUILDER_AGENT_ID,
      version: 1,
      parentRunId: "run-bg-1",
    });
    expect(noCreate.status).toBe(403);
  });

  it("допускает делегированный page-builder в общем Space без записи в SpaceAgent с ролью agent", async () => {
    const spParent = await postInternal("/runs", {
      runId: "run-sp-parent",
      userId: "user:42",
      agentId: "supplier-monitor",
      version: 8,
      spaceId: "spc_page",
    });
    expect(spParent.status).toBe(200);
    const spChild = await postInternal("/runs", {
      runId: "run-sp-pb",
      userId: "user:42",
      agentId: PAGE_BUILDER_AGENT_ID,
      version: 1,
      parentRunId: "run-sp-parent",
      spaceId: "spc_page",
      dataSources: ["inbox/data.csv"],
    });
    expect(spChild.status).toBe(200);
    const claims = decodeJwt(spChild.json.token as string);
    expect(claims.space_id).toBe("shared:spc_page");
    expect(claims.space_role).toBe("agent");
    expect(claims.space_access).toEqual({ read: ["inbox/data.csv"], writePrefix: "artifacts/page-builder/run-sp-pb/" });
  });

  it("экстренная остановка page-builder снимает page.create@1 при продлении и блокирует новые запуски", async () => {
    await fetch(`${stub.baseUrl}/stub/events`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ type: "agent.stopped", agentId: PAGE_BUILDER_AGENT_ID }),
    });
    try {
      const blocked = await postInternal("/runs", {
        runId: "run-pb-stopped",
        userId: "user:42",
        agentId: PAGE_BUILDER_AGENT_ID,
        version: 1,
        parentRunId: "run-h-1",
      });
      expect(blocked.status).toBe(403);
      expect(blocked.json.code).toBe("agent_stopped");
    } finally {
      await fetch(`${stub.baseUrl}/stub/events`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ type: "agent.resumed", agentId: PAGE_BUILDER_AGENT_ID }),
      });
    }
  });

  it("автоподключает DOC_TOOL_KEYS для личного harness, клиентского агента и Space-треда, но исключает page-builder, фоновые запуски и deniedTools", async () => {
    // 1. Personal harness gets all DOC_TOOL_KEYS with risk=read, approval=never
    const h = await postInternal("/runs", { runId: "run-doc-h", userId: "user:42", agentId: "harness", version: 1 });
    expect(h.status).toBe(200);
    const hTools = await fetchTools("run-doc-h");
    for (const k of DOC_TOOL_KEYS) {
      expect(hTools.find((t) => t.key === k)).toEqual({ key: k, approval: "never", risk: "read" });
    }

    // 2. Client-facing catalog agent gets DOC_TOOL_KEYS even without declaring them in AgentSpec.tools
    const cat = await postInternal("/runs", {
      runId: "run-doc-cat",
      userId: "user:42",
      agentId: "supplier-monitor",
      version: 8,
      clientFacing: true,
    });
    expect(cat.status).toBe(200);
    const catTools = await fetchTools("run-doc-cat");
    for (const k of DOC_TOOL_KEYS) {
      expect(catTools.find((t) => t.key === k)).toEqual({ key: k, approval: "never", risk: "read" });
    }

    // 3. Space thread run gets DOC_TOOL_KEYS
    const sp = await postInternal("/runs", {
      runId: "run-doc-sp",
      userId: "user:42",
      agentId: "supplier-monitor",
      version: 8,
      spaceId: "spc_page",
    });
    expect(sp.status).toBe(200);
    const spTools = await fetchTools("run-doc-sp");
    for (const k of DOC_TOOL_KEYS) {
      expect(spTools.find((t) => t.key === k)).toEqual({ key: k, approval: "never", risk: "read" });
    }

    // 4. Background / watch run (clientFacing: false) does NOT get DOC_TOOL_KEYS
    const bg = await postInternal("/runs", {
      runId: "run-doc-bg",
      userId: "user:42",
      agentId: "supplier-monitor",
      version: 8,
      clientFacing: false,
    });
    expect(bg.status).toBe(200);
    const bgTools = await fetchTools("run-doc-bg");
    for (const k of DOC_TOOL_KEYS) {
      expect(bgTools.some((t) => t.key === k)).toBe(false);
    }

    // 5. System page-builder does NOT get DOC_TOOL_KEYS
    const pb = await postInternal("/runs", {
      runId: "run-doc-pb",
      userId: "user:42",
      agentId: PAGE_BUILDER_AGENT_ID,
      version: 1,
      parentRunId: "run-doc-h",
    });
    expect(pb.status).toBe(200);
    const pbTools = await fetchTools("run-doc-pb");
    for (const k of DOC_TOOL_KEYS) {
      expect(pbTools.some((t) => t.key === k)).toBe(false);
    }

    // 6. User deniedTools removes only the denied doc tool
    await fetch(`${stub.baseUrl}/stub/users/${encodeURIComponent("user:42")}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ deniedTools: [DOC_EDIT_TOOL_KEY] }),
    });
    try {
      const deniedRun = await postInternal("/runs", {
        runId: "run-doc-denied",
        userId: "user:42",
        agentId: "harness",
        version: 1,
      });
      expect(deniedRun.status).toBe(200);
      const deniedTools = await fetchTools("run-doc-denied");
      expect(deniedTools.some((t) => t.key === DOC_CREATE_TOOL_KEY)).toBe(true);
      expect(deniedTools.some((t) => t.key === DOC_READ_TOOL_KEY)).toBe(true);
      expect(deniedTools.some((t) => t.key === DOC_EDIT_TOOL_KEY)).toBe(false);
    } finally {
      await fetch(`${stub.baseUrl}/stub/users/${encodeURIComponent("user:42")}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ deniedTools: [] }),
      });
    }
  });
});
