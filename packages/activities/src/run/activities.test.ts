import { ApplicationFailure } from "@temporalio/common";
import { describe, expect, it, vi } from "vitest";
import { RunRevokedError } from "@megabrain/auth";
import type { AgentSpec, QuotaExceededDetail, QuotaTokenBudget } from "@megabrain/contracts";
import {
  createRunActivities,
  QUOTA_EXCEEDED_ERROR_TYPE,
  SingleflightTtlCache,
  type ToolDescriptor,
} from "./activities.js";
import type { AgentContext } from "../spec/context.js";

const BUDGET: QuotaTokenBudget = {
  remainingUnits: 12_000,
  limitingScope: "user",
  limitingWindow: "session",
  resetsAt: "2026-12-18T12:00:00.000Z",
  weights: { input: 0.25, cachedInput: 0.05, output: 1, modelMultiplier: 1 },
};

const EXCEEDED: QuotaExceededDetail = {
  scope: "user",
  window: "session",
  limit: 12_000,
  used: 12_000,
  remaining: 0,
  resetsAt: "2026-12-18T12:00:00.000Z",
};

const MULTI_MCP_SPEC: AgentSpec = {
  id: "sales-analyst",
  version: 3,
  owner: { tenant: "acme", createdBy: "user:42" },
  model: { provider: "deepseek", id: "deepseek-chat" },
  instructions: "blob://specs/sales-analyst-v3.md",
  tools: [
    { ref: "mcp:crm", allow: ["deals"] },
    { ref: "mcp:erp", allow: ["orders"] },
    { ref: "mcp:bi", allow: ["query"] },
    { ref: "mcp:mail", allow: [{ name: "draft", approval: "once" }] },
  ],
  limits: { maxSteps: 10, maxTokens: 16_000, timeout: "5m" },
  skills: [],
  capabilities: { canRunAgents: [], canCreateWatch: false },
};

function makeGrant(quota?: QuotaTokenBudget) {
  return {
    claims: {
      agent: { id: MULTI_MCP_SPEC.id, version: MULTI_MCP_SPEC.version },
      limits: MULTI_MCP_SPEC.limits,
      ...(quota ? { quota } : {}),
    },
    tool: (key: string) => ({ key, approval: "never" as const, risk: "read" as const }),
  };
}

describe("run activities: checkQuota, 30s singleflight caches, and parallel MCP discovery (perf-commonize-stage-2, Task 3.3)", () => {
  it("checkQuota refreshes quota without fetching specs, S3 instructions, or mcp.listTools and maps revocations identically", async () => {
    const grant = makeGrant(BUDGET);
    const refresh = vi.fn(async () => grant);
    const specsGet = vi.fn(async () => MULTI_MCP_SPEC);
    const blobsGetText = vi.fn(async () => "Huge system prompt...".repeat(500));
    const mcpCatalog = vi.fn(async () => ({ deals: { description: "d", inputSchema: { type: "object" } } }));

    const acts = createRunActivities({
      permissions: { get: async () => grant, refresh, upgrade: async () => grant, forget: async () => undefined } as never,
      specs: { get: specsGet } as never,
      blobs: { getText: blobsGetText, putText: async () => undefined } as never,
      presence: { get: async () => undefined } as never,
      cortex: {} as never,
      mcpCatalog,
    });

    const res = await acts.checkQuota({ runId: "harness/acme/user:42" });
    expect(res).toEqual({ quota: BUDGET });
    expect(Buffer.byteLength(JSON.stringify(res), "utf8")).toBeLessThan(512);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(specsGet).not.toHaveBeenCalled();
    expect(blobsGetText).not.toHaveBeenCalled();
    expect(mcpCatalog).not.toHaveBeenCalled();

    // Quota exhaustion maps to non-retryable QUOTA_EXCEEDED_ERROR_TYPE with details
    refresh.mockRejectedValueOnce(new RunRevokedError("harness/acme/user:42", "quota_exceeded", EXCEEDED));
    try {
      await acts.checkQuota({ runId: "harness/acme/user:42" });
      expect.unreachable("expected QUOTA_EXCEEDED_ERROR_TYPE");
    } catch (e) {
      expect(e).toBeInstanceOf(ApplicationFailure);
      const af = e as ApplicationFailure;
      expect(af.type).toBe(QUOTA_EXCEEDED_ERROR_TYPE);
      expect(af.nonRetryable).toBe(true);
      expect(af.details).toEqual([EXCEEDED]);
    }
  });

  it("parallelizes mcp.listTools discovery in prepareRun and applies 30s singleflight caching for instructions and MCP catalogs with invalidation", async () => {
    let clock = 1_000_000;
    const instructionsCache = new SingleflightTtlCache<string, AgentContext>(30_000, () => clock);
    const mcpCatalogCache = new SingleflightTtlCache<string, Record<string, ToolDescriptor>>(30_000, () => clock);
    const grant = makeGrant(BUDGET);

    let inFlightMcp = 0;
    let maxInFlightMcp = 0;
    let releaseBarrier!: () => void;
    const barrier = new Promise<void>((resolve) => {
      releaseBarrier = resolve;
    });

    const blobsGetText = vi.fn(async () => {
      await new Promise((r) => setTimeout(r, 15));
      return "Sales analyst instructions";
    });
    const mcpCatalog = vi.fn(async (conn: string) => {
      inFlightMcp += 1;
      maxInFlightMcp = Math.max(maxInFlightMcp, inFlightMcp);
      if (inFlightMcp >= 4) releaseBarrier();
      await barrier;
      inFlightMcp -= 1;
      const toolName = conn === "mcp:crm" ? "deals" : conn === "mcp:erp" ? "orders" : conn === "mcp:bi" ? "query" : "draft";
      return { [toolName]: { description: `Tool from ${conn}`, inputSchema: { type: "object" } } };
    });

    const acts = createRunActivities({
      permissions: { get: async () => grant, refresh: async () => grant, upgrade: async () => grant, forget: async () => undefined } as never,
      specs: { get: async () => MULTI_MCP_SPEC } as never,
      blobs: { getText: blobsGetText, putText: async () => undefined } as never,
      presence: { get: async () => undefined } as never,
      cortex: {} as never,
      mcpCatalog,
      instructionsCache,
      mcpCatalogCache,
    });

    const req = {
      runId: "r-par-1",
      kind: "harness" as const,
      tenant: "acme",
      userId: "user:42",
      agentId: MULTI_MCP_SPEC.id,
      version: MULTI_MCP_SPEC.version,
    };

    // Two concurrent prepareRun calls: all 4 MCP connections execute in parallel AND singleflight deduplicates both calls
    const [setupA, setupB] = await Promise.all([acts.prepareRun(req), acts.prepareRun(req)]);
    expect(maxInFlightMcp).toBe(4);
    expect(blobsGetText).toHaveBeenCalledTimes(1);
    expect(mcpCatalog).toHaveBeenCalledTimes(4);
    expect(setupA.tools.map((t) => t.key)).toContain("mcp:crm/deals");
    expect(setupB.tools.map((t) => t.key)).toContain("mcp:bi/query");

    // Within 30s TTL -> 0 additional S3 or MCP calls
    clock += 15_000;
    await acts.prepareRun(req);
    expect(blobsGetText).toHaveBeenCalledTimes(1);
    expect(mcpCatalog).toHaveBeenCalledTimes(4);

    // Event-driven invalidation of single connection -> only that connection refreshes
    mcpCatalogCache.invalidate("mcp:crm");
    await acts.prepareRun(req);
    expect(blobsGetText).toHaveBeenCalledTimes(1);
    expect(mcpCatalog).toHaveBeenCalledTimes(5);

    // Past 30s TTL -> instructions and remaining connections refresh
    clock += 31_000;
    await acts.prepareRun(req);
    expect(blobsGetText).toHaveBeenCalledTimes(2);
    expect(mcpCatalog).toHaveBeenCalledTimes(9);
  });

  it("does not cache transient mcpCatalog rejections", async () => {
    const grant = makeGrant();
    let attempt = 0;
    const mcpCatalog = vi.fn(async (conn: string) => {
      attempt += 1;
      if (attempt <= 4) throw new Error("temporary MCP outage");
      return { deals: { description: `Recovered ${conn}`, inputSchema: { type: "object" } } };
    });
    const acts = createRunActivities({
      permissions: { get: async () => grant, refresh: async () => grant, upgrade: async () => grant, forget: async () => undefined } as never,
      specs: { get: async () => MULTI_MCP_SPEC } as never,
      blobs: { getText: async () => "sys", putText: async () => undefined } as never,
      presence: { get: async () => undefined } as never,
      cortex: {} as never,
      mcpCatalog,
    });

    const req = {
      runId: "r-retry-1",
      kind: "farm" as const,
      tenant: "acme",
      userId: "user:42",
      agentId: MULTI_MCP_SPEC.id,
      version: MULTI_MCP_SPEC.version,
    };

    const first = await acts.prepareRun(req);
    expect(first.tools.find((t) => t.key === "mcp:crm/deals")?.description).toContain("Инструмент deals");
    const second = await acts.prepareRun(req);
    expect(second.tools.find((t) => t.key === "mcp:crm/deals")?.description).toBe("Recovered mcp:crm");
  });
});

it.each(["harness", "farm"] as const)("platform grants preserve stricter spec approval and order in %s", async (kind) => {
  const grant = makeGrant();
  const keys = ["doc.edit@1", "context.search@1", "page.create@1"];
  const spec = { ...MULTI_MCP_SPEC, tools: keys.map(key => ({ ref: "registry:" + key, approval: "always" as const })) };
  const acts = createRunActivities({
    permissions: { get: async () => grant } as never,
    specs: { get: async () => spec } as never,
    blobs: { getText: async () => "Instructions" } as never,
    presence: { get: async () => undefined } as never,
    cortex: {} as never,
  });
  const setup = await acts.prepareRun({
    kind, tenant: "acme", userId: "user:42", runId: "r", agentId: spec.id, version: spec.version,
    ...(kind === "farm" ? { spaceId: "s" } : {}),
  });
  expect(setup.tools.slice(0, keys.length).map(t => t.key)).toEqual(keys);
  expect(setup.tools.filter(t => keys.includes(t.key)).map(t => t.approval)).toEqual(["always", "always", "always"]);
});
