import { ApplicationFailure } from "@temporalio/common";
import type { QuotaExceededDetail, QuotaTokenBudget } from "@megabrain/contracts";
import { describe, expect, it } from "vitest";
import { cancelSignal, permissionsChangedSignal, snapshotQuery, userMessageSignal } from "./messages.js";
import { callTools, createAgentTestEnv, reply, runInput, tool } from "../testing/agent-env.js";

const sessionExceeded: QuotaExceededDetail = {
  scope: "user",
  window: "session",
  limit: 1_000,
  used: 1_000,
  remaining: 0,
  resetsAt: "2026-12-12T22:00:00.000Z",
};

const deptExceeded: QuotaExceededDetail = {
  scope: "department",
  window: "weekly",
  limit: 50_000,
  used: 50_000,
  remaining: 0,
  resetsAt: "2026-12-14T00:00:00.000Z",
  departmentName: "Отдел продаж",
};

const initialBudget: QuotaTokenBudget = {
  remainingUnits: 500,
  limitingScope: "user",
  limitingWindow: "session",
  resetsAt: "2026-12-12T22:00:00.000Z",
  weights: { input: 0.25, cachedInput: 0.05, output: 1, modelMultiplier: 1 },
};

async function waitFor<T>(fn: () => Promise<T> | T, predicate: (v: T) => boolean, timeoutMs = 15_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (predicate(v)) return v;
    if (Date.now() > deadline) throw new Error(`waitFor timeout: ${JSON.stringify(v)}`);
    await new Promise((r) => setTimeout(r, 40));
  }
}

describe("quota-enforcement: agentWorkflow hard-stop & fallback", () => {
  it("отправляет reportRunUsage с детерминированным stepId и cachedInputTokens; при exhausted=true останавливает farm-запуск немедленно", async () => {
    const env = await createAgentTestEnv({
      setup: { quota: initialBudget },
      tools: [tool("web.fetch@1")],
      model: (_req, call) => {
        if (call === 0) {
          return {
            text: "",
            toolCalls: [{ id: "tc-1", tool: "web.fetch@1", input: { url: "https://example.test" } }],
            finishReason: "tool-calls",
            usage: { inputTokens: 1_000, cachedInputTokens: 600, outputTokens: 400, totalTokens: 1_400 },
          };
        }
        return reply("done");
      },
      onReportUsage: () => ({
        unitsCharged: 530,
        exhausted: true,
        exceeded: deptExceeded,
      }),
    });

    try {
      const result = await env.run(async () => {
        const handle = await env.env.client.workflow.start("agentWorkflow", {
          taskQueue: env.taskQueue,
          workflowId: `wf-quota-farm-${Date.now()}`,
          args: [runInput({ kind: "farm" })],
        });
        return handle.result();
      });

      expect(result.status).toBe("quota_exceeded");
      expect(result.quota).toEqual(deptExceeded);
      expect(env.toolCalls).toHaveLength(0);
      expect(env.usageReports).toHaveLength(1);
      expect(env.usageReports[0]).toMatchObject({
        stepId: "1:1",
        inputTokens: 1_000,
        cachedInputTokens: 600,
        outputTokens: 400,
      });
      const quotaEvents = env.published.filter((e) => e.type === "quota.exceeded");
      expect(quotaEvents).toHaveLength(1);
      expect(quotaEvents[0]).toMatchObject({ type: "quota.exceeded", quota: deptExceeded });
    } finally {
      await env.teardown();
    }
  }, 30_000);

  it("личный harness останавливает ход при exhausted=true, остаётся живым, блокирует повторную реплику до сброса и восстанавливается после сброса", async () => {
    let blocked = false;
    let modelCallsCount = 0;

    const env = await createAgentTestEnv({
      setup: { quota: initialBudget },
      tools: [tool("web.fetch@1")],
      onCheckQuota: () => {
        if (blocked) {
          throw ApplicationFailure.create({
            type: "QuotaExceededError",
            message: "quota exceeded",
            nonRetryable: true,
            details: [sessionExceeded],
          });
        }
        return { quota: initialBudget };
      },
      model: (_req, call) => {
        modelCallsCount += 1;
        if (call === 0) return callTools([{ id: "tc-1", tool: "web.fetch@1" }], 400);
        return reply("После сброса всё работает!");
      },
      onReportUsage: (req) => {
        if (req.stepId.endsWith(":1:1")) {
          blocked = true;
          return { unitsCharged: 1_000, exhausted: true, exceeded: sessionExceeded };
        }
        return { unitsCharged: 10, exhausted: false, quota: { ...initialBudget, remainingUnits: 490 } };
      },
    });

    try {
      await env.run(async () => {
        const handle = await env.env.client.workflow.start("agentWorkflow", {
          taskQueue: env.taskQueue,
          workflowId: `harness/acme/user:quota-${Date.now()}`,
          args: [runInput({ kind: "harness", agentId: "harness", task: undefined })],
        });

        await waitFor(() => handle.query(snapshotQuery), (s) => s.ready && s.status === "idle");
        // Initial setup calls prepareRun once (refresh is unset)
        expect(env.prepareCalls).toHaveLength(1);

        // Turn 1: exhausts quota mid-turn before executing tool
        await handle.signal(userMessageSignal, { clientMessageId: "m1", text: "Первый запрос" });
        await waitFor(
          () => env.published.filter((e) => e.type === "quota.exceeded").length,
          (n) => n === 1,
        );
        await waitFor(() => handle.query(snapshotQuery), (s) => s.status === "idle");
        expect(env.toolCalls).toHaveLength(0);
        expect(modelCallsCount).toBe(1);
        expect(env.prepareCalls.filter((c) => c.refresh)).toHaveLength(0);
        expect(env.checkQuotaCalls).toHaveLength(1);

        // Turn 2 while still blocked: lightweight checkQuota rejects -> 0 prepareRun(refresh), 0 model call, second quota.exceeded emitted
        await handle.signal(userMessageSignal, { clientMessageId: "m2", text: "Второй запрос до сброса" });
        await waitFor(
          () => env.published.filter((e) => e.type === "quota.exceeded").length,
          (n) => n === 2,
        );
        await waitFor(() => handle.query(snapshotQuery), (s) => s.status === "idle");
        expect(modelCallsCount).toBe(1);
        expect(env.prepareCalls.filter((c) => c.refresh)).toHaveLength(0);
        expect(env.checkQuotaCalls).toHaveLength(2);

        // Simulate window reset -> Turn 3 succeeds via lightweight checkQuota with STILL 0 prepareRun(refresh) calls!
        blocked = false;
        await handle.signal(userMessageSignal, { clientMessageId: "m3", text: "Третий запрос после сброса" });
        await waitFor(
          () => env.published.some((e) => e.type === "assistant.message" && e.text === "После сброса всё работает!"),
          (ok) => ok,
        );
        expect(modelCallsCount).toBe(2);
        expect(env.prepareCalls.filter((c) => c.refresh)).toHaveLength(0);
        expect(env.checkQuotaCalls).toHaveLength(3);

        // When permissionsChangedSignal arrives (permissionsDirty = true), next turn DOES call prepareRun(refresh: true)
        await handle.signal(permissionsChangedSignal, { eventId: "evt-roles-1" });
        await handle.signal(userMessageSignal, { clientMessageId: "m4", text: "Четвёртый запрос после смены ролей" });
        await waitFor(
          () => env.published.filter((e) => e.type === "assistant.message").length,
          (n) => n === 2,
        );
        expect(env.prepareCalls.filter((c) => c.refresh)).toHaveLength(1);
        expect(env.checkQuotaCalls).toHaveLength(3);

        await handle.signal(cancelSignal, { reason: "test_done" });
        await handle.result();
      });
    } finally {
      await env.teardown();
    }
  }, 30_000);

  it("при временной недоступности Cortex (reportRunUsage === null) локально списывает взвешенные единицы и выполняет жёсткий стоп при 0", async () => {
    // Budget = 500 units; weights: input=0.25, cached=0.05, output=1.0
    // Step 1: input=1000, cached=600, output=100 -> uncached=400*0.25=100, cached=600*0.05=30, out=100 => 230 units (remaining=270)
    // Step 2: input=800, cached=0, output=100 -> 200 + 100 = 300 units >= 270 => remaining=0 -> hard stop!
    const env = await createAgentTestEnv({
      setup: { quota: initialBudget },
      tools: [tool("web.fetch@1")],
      model: (_req, call) => {
        if (call === 0) {
          return {
            text: "",
            toolCalls: [{ id: "tc-1", tool: "web.fetch@1", input: {} }],
            finishReason: "tool-calls",
            usage: { inputTokens: 1_000, cachedInputTokens: 600, outputTokens: 100, totalTokens: 1_100 },
          };
        }
        return {
          text: "",
          toolCalls: [{ id: "tc-2", tool: "web.fetch@1", input: {} }],
          finishReason: "tool-calls",
          usage: { inputTokens: 800, cachedInputTokens: 0, outputTokens: 100, totalTokens: 900 },
        };
      },
      onReportUsage: () => null,
    });

    try {
      const result = await env.run(async () => {
        const handle = await env.env.client.workflow.start("agentWorkflow", {
          taskQueue: env.taskQueue,
          workflowId: `wf-quota-local-${Date.now()}`,
          args: [runInput({ kind: "farm" })],
        });
        return handle.result();
      });

      expect(result.status).toBe("quota_exceeded");
      expect(result.quota).toMatchObject({
        scope: "user",
        window: "session",
        remaining: 0,
        resetsAt: initialBudget.resetsAt,
      });
      // Step 1 tool executed, Step 2 tool blocked by local hard stop
      expect(env.toolCalls).toHaveLength(1);
    } finally {
      await env.teardown();
    }
  }, 30_000);

  it("при возврате инструментом page.create@1 ошибки quota_exceeded родительский harness немедленно публикует quota.exceeded", async () => {
    const env = await createAgentTestEnv({
      tools: [tool("page.create@1")],
      model: (_req, call) => {
        if (call === 0) return callTools([{ id: "tc-page", tool: "page.create@1", input: { brief: "Отчёт" } }]);
        return reply("never reached");
      },
      executeTool: () => ({
        ok: false,
        error: {
          code: "quota_exceeded",
          message: "Исчерпан бюджет отдела «Отдел продаж»",
          quota: deptExceeded,
        },
      }),
      onReportUsage: () => ({ unitsCharged: 10, exhausted: false }),
    });

    try {
      await env.run(async () => {
        const handle = await env.env.client.workflow.start("agentWorkflow", {
          taskQueue: env.taskQueue,
          workflowId: `harness/acme/user:page-q-${Date.now()}`,
          args: [runInput({ kind: "harness", agentId: "harness", task: undefined })],
        });
        await waitFor(() => handle.query(snapshotQuery), (s) => s.ready && s.status === "idle");

        await handle.signal(userMessageSignal, { clientMessageId: "mp1", text: "Сделай дашборд" });
        await waitFor(
          () => env.published.filter((e) => e.type === "quota.exceeded").length,
          (n) => n === 1,
        );
        await waitFor(() => handle.query(snapshotQuery), (s) => s.status === "idle");
        expect(env.modelCalls).toHaveLength(1);
        expect(env.published.find((e) => e.type === "quota.exceeded")).toMatchObject({
          type: "quota.exceeded",
          quota: deptExceeded,
        });

        await handle.signal(cancelSignal, { reason: "test_done" });
        await handle.result();
      });
    } finally {
      await env.teardown();
    }
  }, 30_000);

  it("perf-commonize-stage-2 (3.3): executes pre-turn retrieveContext and user search-index publish in parallel under patched('preturn-parallel-v1')", async () => {
    let retrieveCalls = 0;
    const env = await createAgentTestEnv({
      setup: { quota: initialBudget },
      tools: [tool("context.search@1")],
      onRetrieveContext: async () => {
        retrieveCalls += 1;
        await new Promise((r) => setTimeout(r, 30));
        return { hits: [], degraded: false, containsSharedContext: false };
      },
      onReportUsage: () => ({ unitsCharged: 10, exhausted: false, quota: initialBudget }),
      model: () => reply("Готово!"),
    });

    try {
      await env.run(async () => {
        const wfId = `harness/acme/user:parallel-${Date.now()}`;
        const handle = await env.env.client.workflow.start("agentWorkflow", {
          taskQueue: env.taskQueue,
          workflowId: wfId,
          args: [runInput({ runId: wfId, kind: "harness", agentId: "harness", task: undefined })],
        });
        await waitFor(() => handle.query(snapshotQuery), (s) => s.ready && s.status === "idle");

        await handle.signal(userMessageSignal, { clientMessageId: "mp-par-1", text: "Найди договор" });
        await waitFor(
          () => env.published.some((e) => e.type === "assistant.message" && e.text === "Готово!"),
          (ok) => ok,
        );

        expect(retrieveCalls).toBe(1);
        expect(env.prepareCalls).toHaveLength(1);
        expect(env.checkQuotaCalls).toHaveLength(1);
        // Verify Temporal history scheduled turnTools, publishStream (user search index), and retrieveContext in the same workflow task!
        const history = await handle.fetchHistory();
        const scheduledNames = (history.events ?? [])
          .map((e) => e.activityTaskScheduledEventAttributes?.activityType?.name)
          .filter((n): n is string => Boolean(n));
        expect(scheduledNames).toContain("checkQuota");
        expect(scheduledNames).toContain("retrieveContext");
        expect(scheduledNames).toContain("publishStream");
        expect(scheduledNames.filter((n) => n === "prepareRun")).toHaveLength(1);

        // Find the event indices for turnTools, publishStream (user index), and retrieveContext:
        // under preturn-parallel-v1, all 3 are scheduled in the same workflow task BEFORE any of them completes!
        const preturnEvents = (history.events ?? []).filter(
          (e) =>
            e.activityTaskScheduledEventAttributes?.activityType?.name === "turnTools" ||
            e.activityTaskScheduledEventAttributes?.activityType?.name === "retrieveContext" ||
            e.activityTaskScheduledEventAttributes?.activityType?.name === "publishStream",
        );
        const firstTurnToolsTask = preturnEvents.find(
          (e) => e.activityTaskScheduledEventAttributes?.activityType?.name === "turnTools",
        )?.activityTaskScheduledEventAttributes?.workflowTaskCompletedEventId;
        const firstRetrieveTask = preturnEvents.find(
          (e) => e.activityTaskScheduledEventAttributes?.activityType?.name === "retrieveContext",
        )?.activityTaskScheduledEventAttributes?.workflowTaskCompletedEventId;
        const firstPublishTask = preturnEvents.find(
          (e) => e.activityTaskScheduledEventAttributes?.activityType?.name === "publishStream",
        )?.activityTaskScheduledEventAttributes?.workflowTaskCompletedEventId;
        expect(firstTurnToolsTask).toBeDefined();
        expect(firstRetrieveTask).toEqual(firstTurnToolsTask);
        expect(firstPublishTask).toEqual(firstTurnToolsTask);

        await handle.signal(cancelSignal, { reason: "test_done" });
        await handle.result();
      });
    } finally {
      await env.teardown();
    }
  }, 30_000);
});
