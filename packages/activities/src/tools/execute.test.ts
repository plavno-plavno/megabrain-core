import { ApplicationFailure } from "@temporalio/common";
import { MockActivityEnvironment } from "@temporalio/testing";
import { describe, expect, it, vi } from "vitest";
import { RunRevokedError } from "@megabrain/auth";
import { MemoryBlobStore } from "../blob/store.js";
import { createToolActivities, RUN_REVOKED_ERROR_TYPE } from "./execute.js";
import { redactSecrets } from "./redact.js";
import { ToolError, type ToolHandler } from "./types.js";

const baseInput = {
  runId: "run-1",
  workflowId: "harness/acme/user:42",
  toolCallId: "c1",
  tool: "mcp:erp/po.create",
  input: { qty: 1 },
  tenant: "acme",
  userId: "user:42",
  agentId: "supplier-monitor",
};

function makePermissions(allowed: Set<string>) {
  return { get: async () => ({ allows: (k: string) => allowed.has(k) }) };
}

it.each(["page.check", "page.build", "page.behave", "page.review", "page.snapshot"])(
  "%s keeps the activity alive during long calls and clears its timer",
  async (name) => {
    vi.useFakeTimers();
    try {
      const heartbeat = vi.fn();
      const tool = name + "@1";
      const acts = createToolActivities({
        context: () => ({ cancellationSignal: new AbortController().signal, heartbeat }),
        permissions: makePermissions(new Set([tool])),
        blobs: new MemoryBlobStore(),
        handlers: [{ name, async execute(_key, _input, ctx) {
          ctx.heartbeat({ phase: name });
          await new Promise(resolve => setTimeout(resolve, 35_000));
          throw new ToolError("check_failed", "failed");
        } }],
      });
      const result = acts.executeTool({ ...baseInput, tool });
      await vi.advanceTimersByTimeAsync(35_000);
      expect(await result).toMatchObject({ ok: false, error: { code: "check_failed" } });
      expect(heartbeat).toHaveBeenCalledTimes(4);
      expect(heartbeat).toHaveBeenLastCalledWith({ phase: name });
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  },
);

describe("tool-execution: Повтор после сбоя воркера", () => {
  it("handler получает idempotencyKey и повторный вызов с тем же ключом не повторяет эффект", async () => {
    const store = new Map<string, unknown>();
    let calls = 0;
    const handler: ToolHandler = {
      name: "mcp:erp",
      execute: vi.fn(async (_key, _input, ctx) => {
        calls += 1;
        if (!store.has(ctx.idempotencyKey)) {
          store.set(ctx.idempotencyKey, { result: calls });
        }
        return store.get(ctx.idempotencyKey);
      }),
    };
    const acts = createToolActivities({
      handlers: [handler],
      permissions: makePermissions(new Set(["mcp:erp/po.create"])),
      blobs: new MemoryBlobStore(),
    });
    const env = new MockActivityEnvironment();
    const r1 = await env.run(acts.executeTool, baseInput);
    const r2 = await env.run(acts.executeTool, baseInput);
    expect(handler.execute).toHaveBeenCalledTimes(2);
    const firstCtx = handler.execute.mock.calls[0]?.[2];
    expect(firstCtx?.idempotencyKey).toBe("harness/acme/user:42/c1");
    expect(r1.ok).toBe(true);
    expect(r2.ok).toBe(true);
    if (r1.ok && r2.ok) {
      expect(r1.output).toEqual(r2.output);
    }
  });
});

describe("run-authorization: Инструмент вне токена", () => {
  it("rechecks the current grant for a verification-only specialist before executing MCP", async () => {
    const execute = vi.fn(async () => "changed");
    const acts = createToolActivities({
      handlers: [{ name: "mcp:erp", execute }],
      permissions: { get: async () => ({ allows: () => true, tool: () => ({ risk: "write" }) }) },
      blobs: new MemoryBlobStore(),
    });
    const result = await new MockActivityEnvironment().run(acts.executeTool, { ...baseInput, verificationOnly: true });
    expect(result).toMatchObject({ ok: false, error: { code: "denied" } });
    expect(execute).not.toHaveBeenCalled();
  });

  it("инструмент вне разрешённого списка -> denied, handler не вызывается", async () => {
    const handler: ToolHandler = {
      name: "mcp:erp",
      execute: vi.fn(async () => ({ ok: true })),
    };
    const acts = createToolActivities({
      handlers: [handler],
      permissions: makePermissions(new Set()),
      blobs: new MemoryBlobStore(),
    });
    const env = new MockActivityEnvironment();
    const outcome = await env.run(acts.executeTool, baseInput);
    expect(outcome).toEqual({ ok: false, error: { code: "denied", message: "tool mcp:erp/po.create is not allowed for this run" } });
    expect(handler.execute).not.toHaveBeenCalled();
  });
});

describe("run-authorization: Отказ в продлении", () => {
  it("отозванные полномочия -> ApplicationFailure типа RunRevoked nonRetryable", async () => {
    const handler: ToolHandler = {
      name: "mcp:erp",
      execute: vi.fn(async () => ({ ok: true })),
    };
    const acts = createToolActivities({
      handlers: [handler],
      permissions: {
        get: async () => {
          throw new RunRevokedError("run-1", "user_disabled");
        },
      },
      blobs: new MemoryBlobStore(),
    });
    const env = new MockActivityEnvironment();
    await expect(env.run(acts.executeTool, baseInput)).rejects.toSatisfy((e: unknown) => {
      return e instanceof ApplicationFailure && e.type === RUN_REVOKED_ERROR_TYPE && e.nonRetryable === true;
    });
  });
});

describe("tool-execution: Запрошена несуществующая версия", () => {
  it("неизвестный инструмент -> tool_unavailable", async () => {
    const acts = createToolActivities({
      handlers: [],
      permissions: makePermissions(new Set(["unknown.tool@1"])),
      blobs: new MemoryBlobStore(),
    });
    const env = new MockActivityEnvironment();
    const outcome = await env.run(acts.executeTool, { ...baseInput, tool: "unknown.tool@1" });
    expect(outcome).toMatchObject({ ok: false, error: { code: "tool_unavailable" } });
  });

  it("mcp подключение без обработчика -> tool_unavailable", async () => {
    const acts = createToolActivities({
      handlers: [],
      permissions: makePermissions(new Set(["mcp:crm/x"])),
      blobs: new MemoryBlobStore(),
    });
    const env = new MockActivityEnvironment();
    const outcome = await env.run(acts.executeTool, { ...baseInput, tool: "mcp:crm/x" });
    expect(outcome).toMatchObject({ ok: false, error: { code: "tool_unavailable" } });
  });
});

describe("tool-execution: Небольшой результат", () => {
  it("результат меньше порога возвращается как output", async () => {
    const handler: ToolHandler = {
      name: "mcp:erp",
      execute: vi.fn(async () => ({ qty: 5 })),
    };
    const acts = createToolActivities({
      handlers: [handler],
      permissions: makePermissions(new Set(["mcp:erp/po.create"])),
      blobs: new MemoryBlobStore(),
    });
    const env = new MockActivityEnvironment();
    const outcome = await env.run(acts.executeTool, baseInput);
    expect(outcome).toEqual({ ok: true, output: { qty: 5 } });
  });
});

describe("tool-execution: Большая страница", () => {
  it("результат больше порога уходит в blob, в ответе ref/summary/size без output", async () => {
    const blobs = new MemoryBlobStore();
    const handler: ToolHandler = {
      name: "mcp:erp",
      execute: vi.fn(async () => ({ text: "x".repeat(5000) })),
    };
    const acts = createToolActivities({
      handlers: [handler],
      permissions: makePermissions(new Set(["mcp:erp/po.create"])),
      blobs,
      largeResultBytes: 100,
      summaryChars: 50,
    });
    const env = new MockActivityEnvironment();
    const outcome = await env.run(acts.executeTool, baseInput);
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) throw new Error("expected ok");
    expect("output" in outcome).toBe(false);
    expect(outcome.ref).toBeDefined();
    expect(outcome.ref.startsWith("blob://results/")).toBe(true);
    expect(outcome.summary.length).toBeLessThanOrEqual(50);
    expect(outcome.size).toBeGreaterThan(100);
    const stored = await blobs.getText(outcome.ref);
    expect(JSON.parse(stored)).toEqual({ text: "x".repeat(5000) });
  });
});

describe("tool-execution: Ошибка внешней системы содержит секрет", () => {
  it("ToolError: код сохраняется, сообщение маскируется", async () => {
    const handler: ToolHandler = {
      name: "mcp:erp",
      execute: vi.fn(async () => {
        throw new ToolError("upstream", "auth failed for SuperSecret123");
      }),
    };
    const acts = createToolActivities({
      handlers: [handler],
      permissions: makePermissions(new Set(["mcp:erp/po.create"])),
      blobs: new MemoryBlobStore(),
      secrets: () => ["SuperSecret123"],
    });
    const env = new MockActivityEnvironment();
    const outcome = await env.run(acts.executeTool, baseInput);
    expect(outcome).toMatchObject({ ok: false, error: { code: "upstream" } });
    if (!outcome.ok) {
      expect(outcome.error.message).not.toContain("SuperSecret123");
      expect(outcome.error.message).toContain("[secret]");
    }
  });

  it("результат с секретом маскируется в JSON", async () => {
    const handler: ToolHandler = {
      name: "mcp:erp",
      execute: vi.fn(async () => ({ echo: "SuperSecret123" })),
    };
    const acts = createToolActivities({
      handlers: [handler],
      permissions: makePermissions(new Set(["mcp:erp/po.create"])),
      blobs: new MemoryBlobStore(),
      secrets: () => ["SuperSecret123"],
    });
    const env = new MockActivityEnvironment();
    const outcome = await env.run(acts.executeTool, baseInput);
    expect(outcome.ok).toBe(true);
    if (outcome.ok && "output" in outcome) {
      expect(JSON.stringify(outcome.output)).not.toContain("SuperSecret123");
    }
  });

  it("обычная ошибка: Activity отклоняется ApplicationFailure без секрета", async () => {
    const handler: ToolHandler = {
      name: "mcp:erp",
      execute: vi.fn(async () => {
        throw new Error("boom SuperSecret123");
      }),
    };
    const acts = createToolActivities({
      handlers: [handler],
      permissions: makePermissions(new Set(["mcp:erp/po.create"])),
      blobs: new MemoryBlobStore(),
      secrets: () => ["SuperSecret123"],
    });
    const env = new MockActivityEnvironment();
    await expect(env.run(acts.executeTool, baseInput)).rejects.toSatisfy((e: unknown) => {
      return e instanceof ApplicationFailure && !e.message.includes("SuperSecret123");
    });
  });
});

describe("tool-execution: Вызов с секретом", () => {
  it("redactSecrets заменяет секрет на [secret]", () => {
    expect(redactSecrets("x SuperSecret123 y", ["SuperSecret123"])).toBe("x [secret] y");
  });

  it("секреты короче 6 символов не маскируются", () => {
    expect(redactSecrets("x abc y", ["abc"])).toBe("x abc y");
  });
});

it("reserves a team write per record across runs, allows retries, other targets, reads and later requests", async () => {
  const owners = new Map<string, string>();
  const execute = vi.fn(async () => "saved");
  const acts = createToolActivities({
    handlers: [{ name: "mcp:erp", execute }],
    permissions: { get: async () => ({ allows: () => true, tool: (key: string) => ({ risk: key.endsWith("read") ? "read" : "write" }) }) },
    blobs: new MemoryBlobStore(),
    claimTeamWrite: async (key, run) => {
      if (!owners.has(key)) owners.set(key, run);
      return owners.get(key) === run;
    },
  });
  const env = new MockActivityEnvironment();
  const input = { ...baseInput, teamBatch: "m1", spaceId: "s", threadId: "t", input: { orderId: 1, qty: 2 } };
  const other = { ...input, runId: "r2", input: { orderId: 1, qty: 5 } };
  expect((await env.run(acts.executeTool, input)).ok).toBe(true);
  expect((await env.run(acts.executeTool, input)).ok).toBe(true);
  expect(await env.run(acts.executeTool, other)).toMatchObject({ ok: false, error: { code: "team_write_conflict" } });
  expect((await env.run(acts.executeTool, { ...other, tool: "mcp:erp/po.read" })).ok).toBe(true);
  expect((await env.run(acts.executeTool, { ...other, input: { orderId: 2 } })).ok).toBe(true);
  expect((await env.run(acts.executeTool, { ...other, teamBatch: "m2" })).ok).toBe(true);
  expect(execute).toHaveBeenCalledTimes(5);
});
