import { describe, expect, it, vi } from "vitest";
import type { RunGrant } from "@megabrain/auth";
import type { ToolCallContext } from "./tools/types.js";
import { compileTask, recurringActivities, recurringTools, Bindings } from "./recurring.js";

const bindings = Bindings.parse({
  orders: {
    description: "Номер отправления",
    read: "mcp:erp/get",
    field: "tracking",
    target: { name: "sap", read: "mcp:sap/get", write: "mcp:sap/fill", field: "tracking" },
  },
});
const grant = {
  claims: { agent: { version: 1 }, limits: { maxTokens: 5000 } },
  allows: () => true,
  tool: (key: string) => (key.endsWith("fill") ? { approval: "always", risk: "write" } : { approval: "never", risk: "read" }),
} as unknown as RunGrant;
const ctx = {
  tenant: "acme",
  userId: "user:42",
  agentId: "harness",
  idempotencyKey: "call",
  conversationId: "original",
} as ToolCallContext;
const base = {
  title: "Заказ 48291",
  trigger: { kind: "event", fallbackMinutes: 15 },
  source: { name: "orders", object: "48291" },
  filter: { op: "present" },
  action: { kind: "transfer", destination: "sap" },
  finish: "first",
  context: "none",
  expiresAt: new Date(Date.now() + 86400000).toISOString(),
};
const analyze = { kind: "analyze", instruction: "Есть ли риск задержки?", maxCalls: 2 };
function setup(overrides: Record<string, unknown> = {}) {
  const db = { erp: null as string | null, sap: null as string | null };
  const write = vi.fn((value: string) => {
    db.sap = value;
    throw new Error("lost ack");
  });
  const model = vi.fn(async (_req: unknown) => ({
    object: { notify: true, message: "Риск задержки" },
    usage: { inputTokens: 45, outputTokens: 5, totalTokens: 50 },
  }));
  const usage = vi.fn(async () => ({ exhausted: false }));
  const read = vi.fn(async () => ({ conversationId: "original", messages: [{ role: "user", text: "жду товар" }] }));
  const authorize = vi.fn(async () => grant);
  const ops = recurringActivities({
    specs: { getForStart: async () => ({ capabilities: { canCreateWatch: true }, model: { provider: "test", id: "test" } }) },
    bindings,
    permissions: { authorize, refresh: authorize },
    model: { call: model },
    cortex: { reportUsage: usage },
    client: { workflow: { getHandle: () => ({ executeUpdate: read }) } },
    execute: async ({ tool, input }: { tool: string; input: { value: string } }) => {
      if (tool.endsWith("fill")) write(input.value);
      return { ok: true, output: { tracking: tool.includes("erp") ? db.erp : db.sap } };
    },
    ...overrides,
  } as never);
  return { db, model, write, usage, read, authorize, run: ops.checkTask };
}
const compile = (raw: unknown) => compileTask(raw, ctx, grant, bindings, Date.now());
describe("поручения", () => {
  it("пустые проверки, смена номера после согласования, потеря ответа SAP и повтор", async () => {
    const { db, run, write, model } = setup();
    const args = { plan: compile(base), check: 1, calls: 0 };
    expect(args.plan.mode).toBe("code");
    expect((await run(args)).skipped).toBe(true);
    db.erp = "TR-100";
    const first = await run(args);
    expect(first.approval?.value).toBe(db.erp);
    db.erp = "TR-101";
    const next = await run({ ...args, approved: first.approval?.hash });
    expect(next.approval?.value).toBe(db.erp);
    expect(write).not.toHaveBeenCalled();
    for (let i = 0; i < 2; i++) expect((await run({ ...args, approved: next.approval?.hash })).message).toContain("проверено");
    expect(write).toHaveBeenCalledTimes(1);
    expect(model).not.toHaveBeenCalled();
    db.sap = "OTHER";
    expect((await run(args)).fault).toBe("conflict");
  });
  it("гибрид — 100 проверок, одна оценка и отчёт о реальном расходе", async () => {
    const { db, run, model, usage } = setup();
    const plan = compile({ ...base, action: analyze });
    expect(plan.mode).toBe("hybrid");
    let previous: string | undefined;
    let calls = 0;
    for (let check = 1; check <= 100; check++) {
      if (check === 50) db.erp = "погрузка задерживается";
      const result = await run({ plan, check, calls, previous });
      previous = result.hash;
      calls += result.calls ?? 0;
    }
    expect(model).toHaveBeenCalledTimes(1);
    expect(usage).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ inputTokens: 45, outputTokens: 5 }));
    expect((await run({ plan, check: 101, calls: 2 })).fault).toBe("budget");
    expect(model).toHaveBeenCalledTimes(1);
  });
  it("агент читает только исходный диалог и работает без инструментов", async () => {
    const { read, run, model } = setup();
    const plan = compile({
      ...base,
      source: undefined,
      filter: undefined,
      trigger: { kind: "daily", hour: 9, minute: 0, timeZone: "Europe/Minsk" },
      action: analyze,
      context: "dialog",
    });
    expect(plan.mode).toBe("agent");
    expect((await run({ plan, check: 1, calls: 0 })).tokens).toBe(50);
    expect(read).toHaveBeenCalledWith("readConversation", { args: [{ userId: ctx.userId, conversationId: "original" }] });
    expect(model.mock.calls[0]?.[0]).toMatchObject({ tools: [] });
    read.mockResolvedValueOnce({ conversationId: "another", messages: [] });
    expect((await run({ plan, check: 2, calls: 1 })).fault).toBe("access");
    expect(model).toHaveBeenCalledTimes(1);
  });
  it("запрещает подмену области, произвольный код и неподтверждённое направление", () => {
    for (const extra of [
      { context: "thread", action: analyze },
      { context: "space", action: analyze },
      { owner: "user:7" },
      { code: "return true" },
      { action: { kind: "transfer", destination: "crm" } },
    ])
      expect(() => compile({ ...base, ...extra })).toThrow();
  });
  it("изменение полномочий блокирует чтение", async () => {
    const { run, authorize, model } = setup();
    authorize.mockResolvedValueOnce({ ...grant, tool: () => undefined } as unknown as RunGrant);
    expect((await run({ plan: compile({ ...base, action: analyze }), check: 1, calls: 0 })).fault).toBe("access");
    expect(model).not.toHaveBeenCalled();
  });
});

it("склад — расчёт суммарного остатка и проверка порога без модели", async () => {
  const stock = Bindings.parse({ warehouse: { description: "Остатки по складам", read: "mcp:erp/stock", field: "qty", series: true } });
  const plan = compileTask(
    {
      ...base,
      source: { name: "warehouse", object: "SKU-01" },
      aggregate: "sum",
      filter: { op: "below", value: 100 },
      action: { kind: "notify", message: "Осталось {value} шт." },
    },
    ctx,
    grant,
    stock,
    Date.now(),
  );
  let qty = [55, 45, 2];
  const { run, model } = setup({ bindings: stock, execute: async () => ({ ok: true, output: { qty } }) });
  const args = { plan, calls: 0, check: 1 };
  expect((await run(args)).skipped).toBe(true);
  qty = [31, 22, 8];
  const result = await run({ ...args, check: 2 });
  expect(result.message).toBe("Осталось 61 шт.");
  expect((await run({ ...args, check: 3, previous: result.hash })).skipped).toBe(true);
  qty = [Number.MAX_SAFE_INTEGER, 10];
  expect((await run({ ...args, check: 4 })).fault).toBe("source");
  expect(model).not.toHaveBeenCalled();
});
it("тред и Space — проверка области при каждом запуске и пропуск прежнего контекста", async () => {
  const scoped = { ...grant, claims: { ...grant.claims, space_id: "shared:spc_1" } } as RunGrant;
  const make = (context: string) =>
    compileTask(
      {
        ...base,
        routing: { ownership: "personal", destination: "owner", notifications: "in_app" },
        source: undefined,
        filter: undefined,
        trigger: { kind: "interval", everyMinutes: 15 },
        action: analyze,
        context,
      },
      { ...ctx, spaceId: "spc_1", threadId: "thread1" },
      scoped,
      bindings,
      Date.now(),
    );
  const thread = make("thread"),
    space = make("space");
  const query = vi.fn(async () => ({
    ready: true,
    archived: false,
    spaceId: "spc_1",
    threadId: "thread1",
    messages: [
      { text: "Риск задержки", role: "user" },
      { text: "previous report", role: "assistant", runId: "job-result:abc" },
    ],
  }));
  const hit = {
    untrusted: true,
    chunkId: 1,
    citationId: "A",
    sourceKind: "file",
    sourceId: "src",
    scope: "shared:spc_1",
    spaceId: "spc_1",
    modality: "text",
    title: "Файл",
    sectionPath: "",
    snippet: "Важный фрагмент",
    anchor: { kind: "doc" },
    score: 1,
    sensitivity: "internal",
  };
  const { run, model } = setup({
    client: { workflow: { getHandle: () => ({ query }) } },
    permissions: { authorize: async () => scoped },
    execute: async () => ({
      ok: true,
      output: {
        hits: [
          hit,
          { ...hit, spaceId: "spc_2", scope: "shared:spc_2", snippet: "чужое" },
          { ...hit, scope: "company:acme", snippet: "чужое" },
        ],
      },
    }),
  });
  const args = { plan: thread, check: 1, calls: 0 };
  const loading = {
    ready: false,
    archived: false,
    spaceId: "spc_1",
    threadId: "thread1",
    messages: [{ role: "user", text: "частичный снимок" }],
  };
  query.mockResolvedValueOnce(loading);
  const first = await run(args);
  expect(query).toHaveBeenCalledTimes(2);
  expect(first.calls).toBe(1);
  expect(JSON.stringify(model.mock.calls)).not.toContain("частичный снимок");
  expect(JSON.stringify(model.mock.calls)).not.toContain("previous report");
  query.mockResolvedValueOnce({ ...loading, archived: true });
  expect((await run(args)).fault).toBe("access");
  expect(query).toHaveBeenCalledTimes(3);
  expect((await run({ ...args, previous: first.hash })).skipped).toBe(true);
  expect((await run({ ...args, plan: space })).calls).toBe(1);
  expect(JSON.stringify(model.mock.calls[1])).toContain("Важный фрагмент");
  expect(JSON.stringify(model.mock.calls)).not.toContain("чужое");
  expect((await setup().run(args)).fault).toBe("access");
});

it("результаты источника доступны в приложении, внешнему каналу скрыты и заголовок, и текст", async () => {
  const { createNotifyActivities } = await import("./notify/notify.js");
  const publish = vi.fn(),
    send = vi.fn();
  const { notifyOwner } = createNotifyActivities({
    stream: { publish },
    redis: { exists: async () => 0, set: async () => undefined },
    presence: { list: async () => [] },
    cortex: { getContacts: async () => ({ email: "test@example.org" }) },
    email: { send },
  } as never);
  await notifyOwner({ userId: "user:42", tenant: "acme", notificationId: "test", title: "Заказ 48291", body: "TR-22", privateBody: true });
  expect(publish).toHaveBeenCalledWith("harness/acme/user:42", expect.objectContaining({ title: "Заказ 48291", body: "TR-22" }));
  expect(send).toHaveBeenCalledTimes(1);
  expect(JSON.stringify(send.mock.calls)).not.toMatch(/48291|TR-22/);
});

it("HTTP MCP — отправка номера в пустое поле с ключом операции и контрольным чтением", async () => {
  const { startTestMcpServer } = await import("./testing/mcp-server.js");
  const { createToolActivities } = await import("./tools/execute.js");
  const { mcpTool } = await import("./tools/mcp/handler.js");
  const { z } = await import("zod");
  const secret = "fixture-auth";
  const writes: string[] = [];
  let tracking: string | null = null;
  const result = (value: string | null) => ({ content: [], structuredContent: { tracking: value } });
  const ep = await startTestMcpServer(secret, (server) => {
    const id = z.literal("48291");
    server.registerTool("lookup", { inputSchema: { id } }, async () => result("TR-101"));
    server.registerTool("get", { inputSchema: { id } }, async () => result(tracking));
    server.registerTool(
      "fill",
      { inputSchema: { id, value: z.string(), ifEmpty: z.literal(true), idempotencyKey: z.string().regex(/^[0-9a-f]{64}$/) } },
      async ({ value, idempotencyKey }) => {
        writes.push(idempotencyKey);
        tracking ??= value;
        return result(tracking);
      },
    );
  });
  const handlers = ["mcp:erp", "mcp:sap"].map((connectionId) =>
    mcpTool({
      connectionId,
      connections: async (id) => ({
        id,
        status: "open",
        url: ep.url,
        transport: "streamable-http",
        auth: { mode: "service_account", secretRef: "test#key" },
      }),
      secrets: { read: async () => secret },
    }),
  );
  try {
    const { executeTool } = createToolActivities({
      handlers,
      permissions: { get: async () => grant },
      blobs: {} as never,
      context: () => ({ cancellationSignal: new AbortController().signal, heartbeat: () => {} }),
    });
    const cfg = Bindings.parse({ orders: { ...bindings.orders, read: "mcp:erp/lookup" } });
    const { run, model } = setup({ execute: executeTool, bindings: cfg });
    const plan = compileTask(base, ctx, grant, cfg, Date.now());
    const first = await run({ plan, calls: 0, check: 1 });
    expect(first.approval?.value).toBe("TR-101");
    expect(writes).toHaveLength(0);
    const checked = await run({ plan, calls: 0, check: 2, approved: first.approval?.hash });
    expect(checked.message).toContain("проверено");
    expect(tracking).toBe("TR-101");
    expect((await run({ plan, calls: 0, check: 3 })).message).toContain("проверено");
    expect(writes).toHaveLength(1);
    expect(model).not.toHaveBeenCalled();
  } finally {
    await Promise.all(handlers.map((h) => h.close()));
    await ep.close();
  }
});

it("ERP Toolbox — параметр sku, строки складов и отказ при частичных данных", async () => {
  const stock = Bindings.parse({
    warehouse: { description: "Склад", read: "mcp:erp/stock_by_sku", field: "qty", objectParam: "sku", rows: "ndjson", series: true },
  });
  const plan = compileTask(
    { ...base, source: { name: "warehouse", object: "P-1001" }, aggregate: "sum", action: { kind: "notify", message: "{value} шт." } },
    ctx,
    grant,
    stock,
    Date.now(),
  );
  let text = '{"qty":0}\n{"qty":42}\n{"qty":15}';
  const execute = vi.fn(async () => ({ ok: true, output: { text } }));
  const { run, model } = setup({ bindings: stock, execute });
  const args = { plan, calls: 0, check: 1 };
  expect((await run(args)).message).toBe("57 шт.");
  expect(execute).toHaveBeenCalledWith(expect.objectContaining({ input: { sku: "P-1001" } }));
  for (const broken of ['{"qty":1}\n{}', '{"qty":5}\nbad', ""]) {
    text = broken;
    expect((await run(args)).fault).toBe("source");
  }
  expect(model).not.toHaveBeenCalled();
});

it("компилирует сравнение систем один раз и вызывает модель только после порога и изменения", async () => {
  const cfg = Bindings.parse({
    metrics: { description: "Сравнение цен", read: "mcp:demo/metrics", field: "price", variables: ["price", "quote"] },
  });
  const args = {
    ...base,
    source: { name: "metrics", object: "D-111" },
    formula: "abs(price - quote)",
    filter: { op: "above", value: 5 },
    action: analyze,
  };
  const plan = compileTask(args, ctx, grant, cfg, Date.now());
  expect(plan.program).toEqual(["$price", "$quote", "-", "abs"]);
  expect(plan.mode).toBe("hybrid");
  let quote = 101;
  const { run, model } = setup({ bindings: cfg, execute: async () => ({ ok: true, output: { quote, price: 100 } }) });
  expect((await run({ plan, check: 1, calls: 0 })).skipped).toBe(true);
  expect(model).not.toHaveBeenCalled();
  quote = 110;
  const result = await run({ plan, check: 2, calls: 0 });
  expect(result.calls).toBe(1);
  expect((await run({ plan, check: 3, calls: 1, previous: result.hash })).skipped).toBe(true);
  expect(model).toHaveBeenCalledTimes(1);
  expect(() => compileTask({ ...args, action: base.action }, ctx, grant, cfg, Date.now())).toThrow();
  expect(() => compileTask({ ...args, formula: "process.exit()" }, ctx, grant, cfg, Date.now())).toThrow();
});

it("отдельный исполнитель требует личный диалог, опубликованную версию и полномочия владельца", async () => {
  const { recurringTools } = await import("./recurring.js");
  const executor = { agentId: "task-lab", version: 1 };
  const cfg = Bindings.parse({ orders: { ...bindings.orders, executor }, notes: { ...bindings.orders, executor } });
  let active = false;
  const authorize = vi.fn(async () => {
    if (!active) throw Error("forbidden");
    return grant;
  });
  const start = vi.fn();
  const deps = {
    bindings: cfg,
    specs: { getForStart: async () => ({ capabilities: { canCreateWatch: true } }) },
    permissions: { get: async () => grant, authorize },
    client: { workflow: { start } },
    registry: async () => [],
  };
  const [list, create] = recurringTools(deps as never);
  const catalog = async (overrides = {}) =>
    ((await list!.execute("list_task_sources", {}, { ...ctx, ...overrides })) as { sources: unknown[] }).sources;
  expect(await catalog()).toHaveLength(0);
  expect(authorize).toHaveBeenCalledTimes(1);
  await expect(create!.execute("create_task", base, ctx)).rejects.toThrow();
  expect(start).not.toHaveBeenCalled();
  active = true;
  expect(await catalog({ spaceId: "secret" })).toHaveLength(0);
  expect(await catalog({ agentId: "other" })).toHaveLength(0);
  expect(await catalog()).toHaveLength(2);
  await expect(create!.execute("create_task", { ...base, context: "dialog", action: analyze }, ctx)).rejects.toThrow();
  await create!.execute("create_task", base, ctx);
  expect(authorize).toHaveBeenLastCalledWith(expect.objectContaining({ userId: ctx.userId, agentId: "task-lab", clientFacing: false }));
  expect(start.mock.calls[0]?.[1].args[0]).toMatchObject({ agentId: "task-lab", version: 1, owner: ctx.userId, context: "none" });
});

it("requires explicit Space routing and rechecks the writer on delivery", async () => {
  const scoped = { ...grant, claims: { ...grant.claims, space_id: "shared:one" } } as RunGrant;
  const here = { ...ctx, spaceId: "one", threadId: "two" };
  const routing = { ownership: "personal", destination: "thread", notifications: "attention_only" };
  expect(() => compileTask(base, here, scoped, bindings, Date.now())).toThrow();
  expect(() => compile({ ...base, routing })).toThrow();
  expect(() => compile({ ...base, routing: { ...routing, destination: "owner" } })).toThrow();
  const plan = compileTask({ ...base, routing }, here, scoped, bindings, Date.now());
  const executeUpdate = vi.fn(async () => true);
  const getHandle = vi.fn(() => ({ executeUpdate }));
  const notify = vi.fn();
  let role = "editor";
  const ops = recurringActivities({
    permissions: { authorize: async () => scoped },
    bindings,
    client: { workflow: { getHandle } },
    notify,
    cortex: { getSpaceMember: async () => ({ spaceId: "one", userId: ctx.userId, role }) },
  } as never);
  const args = { plan, check: 1, message: "report" };
  await ops.deliverTask(args);
  expect(getHandle).toHaveBeenCalledWith("thread/acme/one/two");
  expect(notify).not.toHaveBeenCalled();
  role = "viewer";
  await expect(ops.deliverTask(args)).rejects.toThrow();
  expect(executeUpdate).toHaveBeenCalledTimes(1);
  await ops.deliverTask({ ...args, plan: { ...plan, routing: { ownership: "personal", destination: "owner", notifications: "in_app" } } });
  expect(notify).toHaveBeenCalledWith(expect.objectContaining({ userId: ctx.userId, inAppOnly: true }));
});
it("only delegates to a listed analyst at the approved version and stops on revocation", async () => {
  const start = vi.fn();
  const executor = { agentId: "analyst", version: 1 };
  const model = vi.fn(async () => ({
    object: { notify: true, message: "ok" },
    usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
  }));
  const agents = [{ id: "analyst", title: "Analyst", version: 1 }];
  const deps = {
    blobs: { getText: async () => "Approved analyst instructions" },
    bindings,
    registry: async () => [],
    client: { workflow: { start } },
    permissions: { get: async () => grant, authorize: async () => grant },
    specs: { getForStart: async (id: string) => ({ capabilities: { canCreateWatch: id === "harness", canRunAgents: ["analyst"] } }) },
    cortex: { listAvailableAgents: async () => ({ agents }), reportUsage: async () => ({}) },
    model: { call: model },
    execute: async () => ({ ok: true, output: { tracking: "TR-101" } }),
  } as never;
  const [catalog, create] = recurringTools(deps);
  expect(await catalog!.execute("list_task_sources", {}, ctx)).toMatchObject({ executors: [executor] });
  const input = { ...base, action: analyze, executor };
  await expect(create!.execute("create_task", { ...input, executor: { ...executor, version: 2 } }, ctx)).rejects.toThrow();
  await create!.execute("create_task", input, ctx);
  const plan = start.mock.calls[0]![1].args[0];
  expect(plan.agentId).toBe("analyst");
  const check = () => recurringActivities(deps).checkTask({ plan, calls: 0, check: 1 });
  expect((await check()).message).toBe("ok");
  expect(JSON.stringify(model.mock.calls)).toContain("Approved analyst instructions");
  agents.pop();
  expect((await check()).fault).toBe("access");
  expect(model).toHaveBeenCalledTimes(1);
});

describe("linear jobs", () => {
  const cfg = Bindings.parse({ ...bindings, debt: { read: "mcp:ledger/read", field: "balance", description: "Invoice balance" } });
  const review = { executor: { agentId: "auditor", version: 2 }, instruction: "Check and return final report" };
  const action = { ...analyze, additionalSource: { name: "debt", object: "42" }, review };
  const plan = compileTask({ ...base, action }, ctx, grant, cfg, Date.now());
  const args = { plan, calls: 0, check: 1 };
  function fixture() {
    const reviewers = [{ id: "auditor", title: "Auditor", version: 2 }];
    let balance = 30;
    const execute = vi.fn(async ({ tool }: { tool: string }) => ({
      ok: true,
      output: tool === cfg.orders!.read ? { tracking: "TR-private" } : { balance },
    }));
    const call = vi.fn(async (req: { system: string; messages: { content: string }[] }) => ({
      object: { notify: true, message: req.system.startsWith("Auditor") ? "Reviewed" : "Draft" },
      usage: { inputTokens: 20, outputTokens: 10, totalTokens: 30 },
    }));
    const { run } = setup({
      model: { call },
      bindings: cfg,
      execute,
      blobs: { getText: async () => "Auditor" },
      specs: { getForStart: async () => ({ capabilities: { canCreateWatch: true, canRunAgents: ["auditor"] } }) },
      cortex: { listAvailableAgents: async () => ({ agents: reviewers }), reportUsage: async () => ({}) },
    });
    return {
      run,
      call,
      execute,
      reviewers,
      change: () => {
        balance++;
      },
    };
  }
  it("compares both sources, passes only the draft to review and counts both calls", async () => {
    const { run, call, execute, change } = fixture();
    const result = await run(args);
    expect(result).toMatchObject({ message: "Reviewed", calls: 2, tokens: 60 });
    expect(result.steps?.map((s) => s.name)).toEqual(["orders", "debt", "harness", "auditor"]);
    expect(execute.mock.calls.map(([x]) => x.tool)).toEqual(["mcp:erp/get", "mcp:ledger/read"]);
    expect(JSON.stringify(call.mock.calls[0])).toContain("TR-private");
    expect(JSON.stringify(call.mock.calls[1])).toContain("Draft");
    expect(JSON.stringify(call.mock.calls[1])).not.toContain("TR-private");
    expect(JSON.stringify(result)).not.toContain("Draft");
    expect((await run({ ...args, check: 2, previous: result.hash })).skipped).toBe(true);
    expect(call).toHaveBeenCalledTimes(2);
    change();
    expect((await run({ ...args, check: 3, previous: result.hash })).message).toBe("Reviewed");
    const records = JSON.parse(call.mock.calls[2]![0].messages[0]!.content).data.value;
    expect(records).toMatchObject([
      { name: "orders", changed: false },
      { name: "debt", changed: true },
    ]);
  });
  it("never releases a draft after revocation, exhausted budget or second read failure", async () => {
    const { run, call, reviewers, execute } = fixture();
    expect((await run({ ...args, calls: 1 })).fault).toBe("budget");
    expect(call).not.toHaveBeenCalled();
    reviewers.pop();
    const denied = await run(args);
    expect(denied).toMatchObject({ fault: "access", calls: 1, tokens: 30 });
    expect(denied.message).toBeUndefined();
    execute.mockResolvedValueOnce({ ok: true, output: { tracking: "ok" } }).mockRejectedValueOnce(new Error("offline"));
    const lost = await run(args);
    expect(lost.fault).toBe("source");
    expect(lost.steps?.at(-1)).toMatchObject({ name: "debt", status: "failed" });
    expect(call).toHaveBeenCalledTimes(1);
  });
  it("rejects mixed scopes, duplicate reads and a budget below one complete cycle", () => {
    const make = (extra: object, config = cfg) => compileTask({ ...base, action: { ...action, ...extra } }, ctx, grant, config, Date.now());
    expect(() => make({ maxCalls: 1 })).toThrow();
    expect(() => make({ additionalSource: base.source })).toThrow();
    expect(() => make({}, { ...cfg, debt: { ...cfg.debt!, executor: { agentId: "analyst", version: 1 } } })).toThrow();
    expect(() => make({ additionalSource: { name: "debt", object: "42", write: true } })).toThrow();
  });
  it("forwards only versioned interval changes from private chat", async () => {
    const registry = vi.fn();
    const tool = recurringTools({ registry } as never).find((t) => t.name === "control_task")!;
    const edit = { command: "reschedule", id: plan.id, everyMinutes: 20 };
    await expect(tool.execute("control_task", edit, ctx)).rejects.toThrow();
    await expect(tool.execute("control_task", { ...edit, revision: 3 }, { ...ctx, spaceId: "one" })).rejects.toThrow();
    await tool.execute("control_task", { ...edit, revision: 3 }, ctx);
    expect(registry).toHaveBeenCalledWith("control", { ...edit, owner: ctx.userId, revision: 3 });
  });
});
