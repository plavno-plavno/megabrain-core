import { createHash } from "node:crypto";
import { CortexRefusedError, type CortexClient, type PermissionCache } from "@megabrain/auth";
import type { QuotaExceededDetail, StreamEventDraft } from "@megabrain/contracts";
import { WorkflowExecutionAlreadyStartedError, type Client } from "@temporalio/client";
import { describe, expect, it, vi } from "vitest";
import type { ToolCallContext } from "../types.js";
import { deterministicPageRunId, pageCreateTool } from "./page-create.js";
import type { SandboxManager } from "./page-sandbox-manager.js";
import { MemoryPageSessionStore, type ProgressStreamPublisher } from "./page-session.js";

function makeCtx(overrides: Partial<ToolCallContext> = {}): ToolCallContext {
  return {
    runId: "harness/acme/user:42",
    workflowId: "harness/acme/user:42",
    toolCallId: "tc-create-1",
    idempotencyKey: "harness/acme/user:42/tc-create-1",
    tenant: "acme",
    userId: "user:42",
    agentId: "harness",
    streamKey: "harness/acme/user:42",
    signal: new AbortController().signal,
    heartbeat: vi.fn(),
    ...overrides,
  };
}

describe("page-generation: Единый инструмент делегирования registry:page.create@1", () => {
  it("запускает тихий дочерний page-builder, выдаёт и гасит временные гранты, освобождает песочницу и возвращает канонический результат", async () => {
    const sessions = new MemoryPageSessionStore();
    const published: StreamEventDraft[] = [];
    const stream: ProgressStreamPublisher = {
      publish: vi.fn(async (_k, draft) => {
        published.push(draft);
      }),
    };
    const authorizeCalls: unknown[] = [];
    const grantCalls: unknown[] = [];
    const closeCalls: unknown[] = [];
    const releaseCalls: string[] = [];
    const startCalls: unknown[] = [];

    const expectedChildId = deterministicPageRunId("acme", "harness/acme/user:42/tc-create-1");
    const sha256 = createHash("sha256").update("<html>ok</html>").digest("hex");

    const client = {
      workflow: {
        start: vi.fn(async (_wfName: string, opts: unknown) => {
          startCalls.push(opts);
          expect((await sessions.get(expectedChildId))?.maxIterations).toBe(8);
          // Simulate child page-builder recording a verified snapshot into Redis before completing.
          await sessions.update(expectedChildId, (cur) => ({
            ...cur,
            iterations: 2,
            lastSnapshot: {
              status: "passed",
              artifactPath: "artifacts/page-builder/run/sales.html",
              reportPath: "artifacts/page-builder/run/sales.report.json",
              title: "Продажи Q2",
              mediaType: "text/html",
              sha256,
              buildHash: "h2",
              electron: "45.7.0",
              chromium: "136.0.0.0",
              bytes: 120_000,
              iterations: 2,
              kind: "dashboard",
            },
          }));
          return {
            signal: vi.fn(async () => {}),
            result: async () => ({ status: "completed", text: "A".repeat(1500) }),
          };
        }),
      },
    } as unknown as Client;

    const cortex = {
      getAgent: vi.fn(async () => ({ id: "page-builder", status: "active", currentVersion: 1 })),
    } as unknown as CortexClient;
    const permissions = {
      authorize: vi.fn(async (req: unknown) => {
        authorizeCalls.push(req);
        return {} as never;
      }),
    } as unknown as PermissionCache;
    const sandbox = {
      release: vi.fn(async (runId: string) => {
        releaseCalls.push(runId);
      }),
    } as unknown as SandboxManager;

    const tool = pageCreateTool({
      client,
      cortex,
      permissions,
      farmTaskQueue: "farm",
      sessions,
      sandbox,
      stream,
      grantSpaceAccess: async (p) => {
        grantCalls.push(p);
      },
      closeSpaceRun: async (p) => {
        closeCalls.push(p);
      },
    });

    const out = (await tool.execute(
      "page.create@1",
      {
        brief: "Собери аналитический дашборд продаж",
        kind: "dashboard",
        title: "Продажи Q2",
        data: [{ path: "inbox/sales.csv" }],
        revise: { artifactRef: "artifacts/page-builder/prev/old.html", instructions: "Добавь фильтр" },
      },
      makeCtx({ spaceId: "spc_team", threadId: "thr_1", streamKey: "space/acme/spc_team/thr_1" }),
    )) as {
      status: string;
      artifact: { path: string; sha256: string; electron: string };
      report: { path: string };
      iterations: number;
      summary: string;
      childRunId: string;
    };

    expect(out.status).toBe("passed");
    expect(out.childRunId).toBe(expectedChildId);
    expect(out.iterations).toBe(2);
    expect(out.summary.length).toBeLessThanOrEqual(1000);
    expect(out.artifact).toMatchObject({
      path: "artifacts/page-builder/run/sales.html",
      revisionOf: "artifacts/page-builder/prev/old.html",
      sha256,
      electron: "45.7.0",
    });
    expect(out.report).toEqual({ path: "artifacts/page-builder/run/sales.report.json" });

    // Authorized with parentRunId, spaceId, threadId, and validated dataSources.
    expect(authorizeCalls[0]).toMatchObject({
      runId: expectedChildId,
      agentId: "page-builder",
      parentRunId: "harness/acme/user:42",
      spaceId: "spc_team",
      threadId: "thr_1",
      dataSources: ["inbox/sales.csv", "artifacts/page-builder/prev/old.html"],
    });
    // Temporary grants opened and then closed in finally + sandbox released!
    expect(grantCalls).toHaveLength(1);
    expect(closeCalls).toEqual([
      { childRunId: expectedChildId, tenant: "acme", userId: "user:42", spaceId: "spc_team" },
    ]);
    expect(releaseCalls).toEqual([expectedChildId]);
    // Started as silent delegated child with USE_EXISTING conflict policy.
    expect(startCalls[0]).toMatchObject({
      workflowId: expectedChildId,
      workflowIdConflictPolicy: "USE_EXISTING",
      args: [expect.objectContaining({ delegated: { parentRunId: "harness/acme/user:42", silent: true } })],
    });
    // Emitted analyze and terminal done progress events.
    expect(published.map((e) => (e as { phase?: string }).phase)).toEqual(["analyze", "done"]);
  });

  it("Идемпотентность при повторе activity подключается к существующему дочернему workflow", async () => {
    const sessions = new MemoryPageSessionStore();
    const expectedChildId = deterministicPageRunId("acme", "harness/acme/user:42/tc-create-1");
    const getHandleSpy = vi.fn(() => ({
      signal: vi.fn(async () => {}),
      result: async () => ({ status: "completed", text: "Страница готова!" }),
    }));
    const client = {
      workflow: {
        start: vi.fn(async () => {
          throw new WorkflowExecutionAlreadyStartedError("already started", expectedChildId, "agentWorkflow");
        }),
        getHandle: getHandleSpy,
      },
    } as unknown as Client;

    const tool = pageCreateTool({
      client,
      cortex: { getAgent: vi.fn(async () => ({ id: "page-builder", status: "active", currentVersion: 1 })) } as unknown as CortexClient,
      permissions: { authorize: vi.fn(async () => ({})) } as unknown as PermissionCache,
      farmTaskQueue: "farm",
      sessions,
      sandbox: { release: vi.fn(async () => {}) } as unknown as SandboxManager,
    });

    const out = (await tool.execute("page.create@1", { brief: "Отчёт" }, makeCtx())) as { childRunId: string; status: string };
    expect(out.childRunId).toBe(expectedChildId);
    expect(getHandleSpy).toHaveBeenCalledWith(expectedChildId);
    expect(out.status).toBe("failed");
    expect(out).toMatchObject({ summary: expect.stringContaining("Страница не опубликована") });
    expect(JSON.stringify(out)).not.toContain("Страница готова!");
  });

  it("hands off a live page on worker shutdown without cancelling it or releasing its sandbox", async () => {
    const controller = new AbortController();
    const signal = vi.fn();
    const release = vi.fn();
    const closeSpaceRun = vi.fn();
    const start = vi.fn(async () => ({
      signal,
      result: () => {
        controller.abort(new Error("WORKER_SHUTDOWN"));
        return new Promise(() => {});
      },
    }));
    const tool = pageCreateTool({
      client: { workflow: { start } } as unknown as Client,
      cortex: { getAgent: async () => ({ status: "active", currentVersion: 1 }) } as unknown as CortexClient,
      permissions: { authorize: async () => ({}) } as unknown as PermissionCache,
      farmTaskQueue: "farm",
      sessions: new MemoryPageSessionStore(),
      sandbox: { release } as unknown as SandboxManager,
      closeSpaceRun,
    });
    await expect(tool.execute("page.create@1", { brief: "Test" }, makeCtx({ signal: controller.signal })))
      .rejects.toThrow("WORKER_SHUTDOWN");
    expect(start).toHaveBeenCalledWith("agentWorkflow", expect.objectContaining({
      workflowIdConflictPolicy: "USE_EXISTING", workflowIdReusePolicy: "REJECT_DUPLICATE",
    }));
    expect(signal).not.toHaveBeenCalled();
    expect(release).not.toHaveBeenCalled();
    expect(closeSpaceRun).not.toHaveBeenCalled();
  });

  it("Проброс отмены родительского запуска отправляет cancelSignal дочернему workflow и освобождает ресурсы", async () => {
    const controller = new AbortController();
    const signalSpy = vi.fn(async () => {});
    const closeSpy = vi.fn(async () => {});
    const releaseSpy = vi.fn(async () => {});
    let rejectResult!: (err: Error) => void;

    const client = {
      workflow: {
        start: vi.fn(async () => ({
          signal: signalSpy,
          result: () =>
            new Promise((_resolve, reject) => {
              rejectResult = reject;
            }),
        })),
      },
    } as unknown as Client;

    const tool = pageCreateTool({
      client,
      cortex: { getAgent: vi.fn(async () => ({ id: "page-builder", status: "active", currentVersion: 1 })) } as unknown as CortexClient,
      permissions: { authorize: vi.fn(async () => ({})) } as unknown as PermissionCache,
      farmTaskQueue: "farm",
      sessions: new MemoryPageSessionStore(),
      sandbox: { release: releaseSpy } as unknown as SandboxManager,
      closeSpaceRun: closeSpy,
      heartbeatIntervalMs: 50,
    });

    const ctx = makeCtx({ signal: controller.signal });
    const runPromise = tool.execute("page.create@1", { brief: "Долгий отчёт" }, ctx);
    await new Promise((r) => setTimeout(r, 120));
    expect(ctx.heartbeat).toHaveBeenCalled();

    controller.abort();
    await new Promise((r) => setTimeout(r, 20));
    expect(signalSpy).toHaveBeenCalledWith("cancel", { reason: "parent_cancelled" });

    rejectResult(new Error("cancelled"));
    const out = (await runPromise) as { status: string };
    expect(out.status).toBe("failed");
    expect(closeSpy).toHaveBeenCalledTimes(1);
    expect(releaseSpy).toHaveBeenCalledTimes(1);
  });

  it("при 429 quota_exceeded на авторизации page-builder публикует page.progress(failed) и бросает ToolError(quota_exceeded) с quota", async () => {
    const published: StreamEventDraft[] = [];
    const quota: QuotaExceededDetail = {
      scope: "department",
      window: "weekly",
      limit: 50_000,
      used: 50_000,
      remaining: 0,
      resetsAt: "2026-12-14T00:00:00.000Z",
      departmentName: "Sales",
    };
    const tool = pageCreateTool({
      client: { workflow: { start: vi.fn() } } as unknown as Client,
      cortex: { getAgent: vi.fn(async () => ({ id: "page-builder", status: "active", currentVersion: 1 })) } as unknown as CortexClient,
      permissions: {
        authorize: vi.fn(async () => {
          throw new CortexRefusedError("quota_exceeded", 429, "department quota exhausted", quota);
        }),
      } as unknown as PermissionCache,
      farmTaskQueue: "farm",
      sessions: new MemoryPageSessionStore(),
      sandbox: { release: vi.fn(async () => {}) } as unknown as SandboxManager,
      stream: { publish: vi.fn(async (_k, d) => { published.push(d); }) },
    });

    await expect(tool.execute("page.create@1", { brief: "Дашборд", title: "Отчёт" }, makeCtx())).rejects.toMatchObject({
      name: "ToolError",
      code: "quota_exceeded",
      quota,
    });
    expect(published.some((e) => e.type === "page.progress" && e.phase === "failed" && e.message?.includes(quota.resetsAt))).toBe(true);
  });

  it("при завершении дочернего page-builder со статусом quota_exceeded публикует failed и бросает ToolError(quota_exceeded) с quota", async () => {
    const published: StreamEventDraft[] = [];
    const quota: QuotaExceededDetail = {
      scope: "user",
      window: "session",
      limit: 10_000,
      used: 10_000,
      remaining: 0,
      resetsAt: "2026-12-12T22:00:00.000Z",
    };
    const tool = pageCreateTool({
      client: {
        workflow: {
          start: vi.fn(async () => ({
            signal: vi.fn(async () => {}),
            result: async () => ({ status: "quota_exceeded", quota }),
          })),
        },
      } as unknown as Client,
      cortex: { getAgent: vi.fn(async () => ({ id: "page-builder", status: "active", currentVersion: 1 })) } as unknown as CortexClient,
      permissions: { authorize: vi.fn(async () => ({})) } as unknown as PermissionCache,
      farmTaskQueue: "farm",
      sessions: new MemoryPageSessionStore(),
      sandbox: { release: vi.fn(async () => {}) } as unknown as SandboxManager,
      stream: { publish: vi.fn(async (_k, d) => { published.push(d); }) },
    });

    await expect(tool.execute("page.create@1", { brief: "Отчёт" }, makeCtx())).rejects.toMatchObject({
      name: "ToolError",
      code: "quota_exceeded",
      quota,
    });
    expect(published.some((e) => e.type === "page.progress" && e.phase === "failed" && e.message?.includes(quota.resetsAt))).toBe(true);
  });
});
