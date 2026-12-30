import { MockAgent } from "undici";
import { describe, it, expect, vi, afterEach } from "vitest";
import { routeTool } from "@megabrain/contracts";
import type { ToolCallContext, ToolHandler } from "../types.js";
import { createWebTools } from "./web-search.js";

const ctx: ToolCallContext = {
  runId: "run1",
  agentId: "harness",
  tenant: "acme",
  userId: "a",
  workflowId: "wf",
  toolCallId: "c",
  idempotencyKey: "one",
  signal: new AbortController().signal,
  heartbeat: () => {},
};
const url = "https://example.org/";
const fixture = {
  name: "web.fetch",
  execute: vi.fn(async () => ({
    url,
    status: 200,
    title: "Новости",
    text: "Меридиан тестирование поиска",
    contentType: "text/html",
    truncated: false,
  })),
} satisfies ToolHandler;
const resources: Array<{ close: () => Promise<unknown> }> = [];
const setup = (...args: Parameters<typeof createWebTools>) => {
  const tools = createWebTools(...args);
  resources.push(tools);
  return tools;
};
afterEach(async () => {
  vi.useRealTimers();
  for (const r of resources.splice(0)) await r.close();
});
const mock = () => {
  const m = new MockAgent();
  m.disableNetConnect();
  resources.push(m);
  return m;
};

describe("orchestrator web tools", () => {
  it("routes both operations to the existing queue", () => {
    for (const key of ["web.fetch@1", "web.search@1"]) expect(routeTool(key)?.queue).toBe("web-fetch");
  });
  it("uses a private offline index without fallback and expires old results", async () => {
    vi.useFakeTimers();
    const w = setup({}, fixture);
    await w.page.execute("web.fetch@1", { url }, ctx);
    const q = (overrides: Partial<ToolCallContext> = {}) => w.search.execute("web.search@1", { query: "Меридиан" }, { ...ctx, ...overrides });
    expect(await q()).toMatchObject({ provider: "local", results: [{ url }], untrusted: true });
    for (const other of [{ userId: "b" }, { tenant: "other" }, { spaceId: "team" }, { threadId: "other" }])
      expect(await q(other)).toMatchObject({ results: [] });
    await expect(w.search.execute("web.search@1", { query: "test", scope: "internet" }, ctx)).rejects.toMatchObject({
      code: "provider_unavailable",
    });
    vi.advanceTimersByTime(8 * 86400000);
    expect(await q()).toMatchObject({ results: [] });
  });
  it("does not index private responses or URLs with parameters", async () => {
    const w = setup({}, { name: "web.fetch", execute: async () => ({ ...(await fixture.execute()), cacheable: false }) });
    await w.page.execute("web.fetch@1", { url }, ctx);
    expect(await w.search.execute("web.search@1", { query: "Новости" }, ctx)).toMatchObject({ results: [] });
    const b = setup({}, fixture);
    await b.page.execute("web.fetch@1", { url: url + "?id=1" }, ctx);
    expect(await b.search.execute("web.search@1", { query: "Новости" }, ctx)).toMatchObject({ results: [] });
  });
  it.each(["http://127.0.0.1/", "https://user:pass@example.com/", "http://metadata.internal/", "file:///private", "http://[::1]/"])(
    "blocks %s before loading provider credentials",
    async (target) => {
      const key = vi.fn();
      const w = setup({ provider: "deepseek", deepseekKey: key, dispatcher: mock() });
      await expect(w.page.execute("web.fetch@1", { url: target }, ctx)).rejects.toMatchObject({ code: "blocked_address" });
      expect(key).not.toHaveBeenCalled();
    },
  );
  it.each(["deepseek", "tavily"] as const)("calls %s with only explicit public fields and returns clean pages", async (provider) => {
    const dispatcher = mock();
    const ds = provider === "deepseek";
    const pool = dispatcher.get(ds ? "https://api.deepseek.com" : "https://api.tavily.com");
    const w = setup({ provider, deepseekKey: async () => "test-key", tavilyKey: async () => "test-key", dispatcher });
    const endpoint = (op: string) => (ds ? "/v1/tools/" + op : "/" + (op === "fetch" ? "extract" : op));
    const options = { method: "POST", headers: { authorization: "Bearer test-key" } };
    pool
      .intercept({
        ...options,
        path: endpoint("search"),
        body: JSON.stringify(
          ds
            ? { query: "Test", count: 5, need_content: false }
            : { query: "Test", max_results: 5, search_depth: "basic", include_answer: false, include_raw_content: false },
        ),
      })
      .reply(200, {
        results: [
          { url: "http://localhost", title: "blocked" },
          { url, title: "Page", ...(ds ? { summary: "Example" } : { content: "Example" }) },
        ],
      });
    const search = await w.search.execute("web.search@1", { query: "Test", scope: "internet", history: "DO NOT SEND" }, ctx);
    expect(search).toMatchObject({ provider, results: [{ title: "Page", url, snippet: "Example" }] });
    const target = "https://93.184.216.34/";
    const page = "A".repeat(501);
    pool
      .intercept({
        ...options,
        path: endpoint("fetch"),
        body: JSON.stringify(ds ? { url: target } : { urls: [target], extract_depth: "basic", format: "markdown" }),
      })
      .reply(200, ds ? { title: "Page", content: page } : { results: [{ url: target, raw_content: page }] });
    expect(await w.page.execute("web.fetch@1", { url: target, maxChars: 300 }, ctx)).toMatchObject({
      provider,
      next: 300,
      truncated: true,
      untrusted: true,
      text: "A".repeat(300),
    });
    dispatcher.assertNoPendingInterceptors();
  });
  it("fails closed for an unavailable provider, with no credential details", async () => {
    const dispatcher = mock();
    const w = setup({ provider: "tavily", dispatcher, tavilyKey: async () => "private-token" });
    dispatcher.get("https://api.tavily.com").intercept({ method: "POST", path: "/search" }).reply(401, "private-token");
    await expect(w.search.execute("web.search@1", { query: "public", scope: "internet" }, ctx)).rejects.toMatchObject({
      code: "provider_error",
      message: "tavily search HTTP 401",
    });
  });
});
