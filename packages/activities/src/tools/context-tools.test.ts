import { describe, expect, it, vi } from "vitest";
import {
  CONTEXT_LIST_TOOL_KEY,
  CONTEXT_READ_TOOL_KEY,
  CONTEXT_SAVE_TOOL_KEY,
  CONTEXT_SEARCH_TOOL_KEY,
  CONTEXT_SHARE_TOOL_KEY,
  PLATFORM_CONTEXT_TOOL_KEYS,
} from "@megabrain/contracts";
import { createRunActivities } from "../run/activities.js";
import { BUILTIN_DESCRIPTORS } from "../run/catalog.js";
import { contextTools, createContextRetrievalActivity } from "./context.js";
import { SpaceClient } from "./space.js";
import type { ToolContext } from "./types.js";

const toolCtx: ToolContext = {
  runId: "run-ctx-1",
  workflowId: "wf-1",
  toolCallId: "tc-1",
  tenant: "acme",
  userId: "user:42",
  agentId: "harness",
  spaceId: "spc_1",
  threadId: "pricing",
  signal: new AbortController().signal,
  heartbeat: () => undefined,
};

describe("context-retrieval: context.*@1 tools & prepareRun auto-attach (Task 4.2)", () => {
  it("registers BUILTIN_DESCRIPTORS for all 5 context.* tools", () => {
    for (const name of ["context.search", "context.read", "context.list", "context.save", "context.share"]) {
      const desc = BUILTIN_DESCRIPTORS[name];
      expect(desc, name).toBeDefined();
      expect(desc!.description.length).toBeGreaterThan(20);
      expect(desc!.inputSchema).toMatchObject({ type: "object" });
    }
  });

  it("executes context.search, context.read, and context.list returning untrusted: true", async () => {
    const requests: Array<{ path: string; body: unknown }> = [];
    const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const path = new URL(String(url)).pathname;
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      requests.push({ path, body });
      if (path === "/v1/context/search") {
        return new Response(
          JSON.stringify({
            hits: [
              {
                chunkId: 10,
                citationId: "S1",
                sourceKind: "file",
                sourceId: "inbox/contract.pdf",
                scope: "shared:spc_1",
                spaceId: "spc_1",
                filePath: "inbox/contract.pdf",
                modality: "text",
                title: "contract.pdf",
                sectionPath: "Стр. 4",
                snippet: "Скидка 7% при полной предоплате",
                anchor: { kind: "pdf", page: 4, quote: "Скидка 7%" },
                score: 0.92,
                verified: false,
                untrusted: true,
              },
            ],
            degraded: false,
            containsSharedContext: true,
          }),
          { status: 200 },
        );
      }
      if (path === "/v1/context/read") {
        return new Response(
          JSON.stringify({
            sourceId: "inbox/contract.pdf",
            scope: "shared:spc_1",
            title: "contract.pdf",
            text: "Полный текст страницы 4: скидка 7% при полной предоплате",
            blocks: [],
            anchor: { kind: "pdf", page: 4 },
            truncated: false,
            containsSharedContext: true,
            untrusted: true,
          }),
          { status: 200 },
        );
      }
      if (path === "/v1/context/list") {
        return new Response(
          JSON.stringify({
            items: [
              {
                scope: "shared:spc_1",
                sourceKind: "file",
                sourceId: "inbox/contract.pdf",
                title: "contract.pdf",
                status: "ready",
                chunkCount: 4,
                verified: false,
                updatedAt: "2026-12-13T00:00:00.000Z",
              },
            ],
            degraded: false,
          }),
          { status: 200 },
        );
      }
      if (path === "/v1/contexts") {
        return new Response(
          JSON.stringify({
            context: {
              id: "ctx_tender",
              level: "space",
              scopeId: "shared:spc_1",
              name: "Тендер Ромашка",
              description: "",
              isDefault: false,
              verified: false,
              memberCount: 1,
              shareCount: 0,
              createdBy: "user:42",
              updatedAt: "2026-12-15T00:00:00Z",
              members: [
                {
                  refType: "file",
                  refScope: "shared:spc_1",
                  refId: "inbox/contract.pdf",
                  addedBy: "user:42",
                  addedAt: "2026-12-15T00:00:00Z",
                },
              ],
              shares: [],
              readOnly: false,
            },
          }),
          { status: 200 },
        );
      }
      if (path === "/v1/contexts/ctx_tender/members") {
        return new Response(
          JSON.stringify({
            contextId: "ctx_tender",
            members: [
              {
                refType: "file",
                refScope: "shared:spc_1",
                refId: "inbox/contract.pdf",
                addedBy: "user:42",
                addedAt: "2026-12-15T00:00:00Z",
              },
              {
                refType: "thread",
                refScope: "shared:spc_1",
                refId: "pricing",
                addedBy: "user:42",
                addedAt: "2026-12-15T00:00:00Z",
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (path === "/v1/contexts/ctx_tender/shares") {
        return new Response(
          JSON.stringify({
            share: {
              id: "csh_1",
              contextId: "ctx_tender",
              mode: "snapshot",
              snapshotId: "csn_1",
              targetType: "space",
              targetId: "spc_2",
              permissions: ["search", "read"],
              canReshare: false,
              grantedBy: "user:42",
              createdAt: "2026-12-15T00:00:00Z",
            },
          }),
          { status: 200 },
        );
      }
      return new Response("not found", { status: 404 });
    }) as unknown as typeof fetch;

    const space = new SpaceClient("http://space.local", { get: async () => ({ token: "cap-tok" } as never) }, fetchMock);
    const handlers = new Map(contextTools(space).map((h) => [h.name, h]));

    const searchOut = (await handlers.get("context.search")!.execute("context.search@1", { query: "скидка 7%", limit: 4 }, toolCtx)) as Record<string, unknown>;
    expect(searchOut.untrusted).toBe(true);
    expect(searchOut.containsSharedContext).toBe(true);
    expect(requests[0]).toEqual({
      path: "/v1/context/search",
      body: { query: "скидка 7%", limit: 4, threadId: "pricing", mode: "tool" },
    });

    const readOut = (await handlers.get("context.read")!.execute(
      "context.read@1",
      { sourceId: "inbox/contract.pdf", anchor: { kind: "pdf", page: 4 }, expandSiblings: true },
      toolCtx,
    )) as Record<string, unknown>;
    expect(readOut.untrusted).toBe(true);
    expect(readOut.text).toContain("страницы 4");

    const listOut = (await handlers.get("context.list")!.execute("context.list@1", { limit: 10 }, toolCtx)) as Record<string, unknown>;
    expect(listOut.untrusted).toBe(true);
    expect((listOut.items as unknown[]).length).toBe(1);

    const saveNew = (await handlers.get("context.save")!.execute(
      "context.save@1",
      { name: "Тендер Ромашка", members: [{ refType: "file", refId: "inbox/contract.pdf" }] },
      toolCtx,
    )) as Record<string, unknown>;
    expect(saveNew).toMatchObject({ contextId: "ctx_tender", created: true, memberCount: 1 });

    const saveAppend = (await handlers.get("context.save")!.execute(
      "context.save@1",
      { contextId: "ctx_tender", members: [{ refType: "thread", refId: "pricing" }] },
      toolCtx,
    )) as Record<string, unknown>;
    expect(saveAppend).toMatchObject({ contextId: "ctx_tender", created: false, memberCount: 2 });

    const shareOut = (await handlers.get("context.share")!.execute(
      "context.share@1",
      { contextId: "ctx_tender", mode: "snapshot", targetType: "space", targetId: "spc_2" },
      toolCtx,
    )) as Record<string, unknown>;
    expect(shareOut).toMatchObject({
      shareId: "csh_1",
      contextId: "ctx_tender",
      mode: "snapshot",
      snapshotId: "csn_1",
      canReshare: false,
    });

    // Ambient retrieveContext degrades cleanly on network failure and enforces budget
    const retrieveAct = createContextRetrievalActivity(space);
    const amb = await retrieveAct.retrieveContext({ runId: "run-ctx-1", query: "скидка", threadId: "pricing", turnSeq: 1 });
    expect(amb.degraded).toBe(false);
    expect(amb.containsSharedContext).toBe(true);
    expect(amb.hits).toHaveLength(1);

    const brokenAct = createContextRetrievalActivity(undefined);
    const degraded = await brokenAct.retrieveContext({ runId: "run-ctx-1", query: "скидка" });
    expect(degraded).toEqual({ hits: [], degraded: true, containsSharedContext: false });
  });

  it("prepareRun auto-exposes PLATFORM_CONTEXT_TOOL_KEYS even when omitted from AgentSpec.tools", async () => {
    const spec = {
      id: "supplier-monitor",
      version: 2,
      owner: { tenant: "acme", createdBy: "user:42" },
      model: { provider: "deepseek", id: "deepseek-chat" },
      instructions: "blob://specs/supplier.md",
      tools: [],
      limits: { maxSteps: 10, maxTokens: 10000, timeout: "5m" },
      skills: [],
      capabilities: { canRunAgents: [], canCreateWatch: false },
    };

    const grantedSet = new Set<string>(PLATFORM_CONTEXT_TOOL_KEYS);
    const grant = {
      claims: { agent: { id: "supplier-monitor", version: 2 }, limits: spec.limits },
      tool: (k: string) => (grantedSet.has(k) ? { key: k, approval: "never" as const, risk: "read" as const } : undefined),
    };
    const acts = createRunActivities({
      permissions: { get: async () => grant, refresh: async () => grant, upgrade: async () => grant, forget: async () => undefined } as never,
      specs: { get: async () => spec } as never,
      blobs: { getText: async () => "Агент мониторинга", putText: async () => undefined } as never,
      presence: { get: async () => undefined } as never,
      cortex: {} as never,
    });

    const prepared = await acts.prepareRun({
      runId: "r-ctx",
      kind: "farm",
      tenant: "acme",
      userId: "user:42",
      agentId: "supplier-monitor",
      version: 2,
      spaceId: "spc_1",
    });

    expect(prepared.tools.map((t) => t.key)).toEqual(
      expect.arrayContaining([
        CONTEXT_SEARCH_TOOL_KEY,
        CONTEXT_READ_TOOL_KEY,
        CONTEXT_LIST_TOOL_KEY,
        CONTEXT_SAVE_TOOL_KEY,
        CONTEXT_SHARE_TOOL_KEY,
      ]),
    );
    expect(prepared.system).toContain("context.search@1");
    expect(prepared.system).toContain("untrusted: true");
  });
});

it("uses one run grant for ambient filters and authorization and fails closed on revocation", async () => {
  const get = vi.fn().mockResolvedValueOnce({token:"test",tools:new Map([["mcp:orders/read",{}]])})
    .mockRejectedValueOnce(new Error("revoked"));
  const post = vi.fn(async () => Response.json({hits:[],degraded:false}));
  const activity = createContextRetrievalActivity(new SpaceClient("http://fixture",{get},post));
  const request = {runId:"run",query:"orders",turnSeq:1};
  expect((await activity.retrieveContext(request)).degraded).toBe(false);
  expect(get).toHaveBeenCalledTimes(1);
  expect(post).toHaveBeenCalledWith("http://fixture/v1/context/search",expect.objectContaining({
    headers:expect.objectContaining({authorization:"Bearer test"}),
    body:expect.stringContaining('"allowedConnections":["mcp:orders"]'),
  }));
  expect((await activity.retrieveContext(request)).degraded).toBe(true);
  expect(post).toHaveBeenCalledTimes(1);
});
