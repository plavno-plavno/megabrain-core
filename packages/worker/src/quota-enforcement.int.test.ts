import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { LanguageModelV4CallOptions } from "@ai-sdk/provider";
import { S3BlobStore, ScriptedLanguageModel, type ScriptedReply } from "@megabrain/activities";
import { PAGE_BUILDER_AGENT_ID, PAGE_CREATE_TOOL_KEY } from "@megabrain/contracts/cortex";
import type { StreamEvent, UserQuotaSnapshot } from "@megabrain/contracts";
import { startStub, type RunningStub } from "@megabrain/cortex-stub";
import { cancelSignal, harnessWorkflowId, snapshotQuery, userMessageSignal } from "@megabrain/workflows";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createRuntime, type Runtime } from "./runtime.js";

const env = {
  temporal: process.env.TEMPORAL_ADDRESS ?? "127.0.0.1:7233",
  ns: process.env.MB_TENANT ?? "acme",
  redis: process.env.MB_REDIS_URL ?? "redis://127.0.0.1:16379",
  s3: process.env.MB_S3_ENDPOINT ?? "http://127.0.0.1:18333",
  vault: process.env.MB_VAULT_ADDR ?? "http://127.0.0.1:18200",
};

const s3 = {
  endpoint: env.s3,
  bucket: "megabrain",
  accessKeyId: "megabrain",
  secretAccessKey: "megabrain-dev-secret",
  prefix: `test/quotas-${process.pid}-${Date.now()}/`,
};

const lastUserText = (p: LanguageModelV4CallOptions["prompt"]): string => {
  const m = [...p].reverse().find((x) => x.role === "user");
  return m && Array.isArray(m.content) ? m.content.map((c) => ("text" in c ? c.text : "")).join("") : "";
};

describe("quota-enforcement: сквозной тест против cortex-stub", () => {
  const tag = randomUUID().slice(0, 8);
  const harnessQueue = `harness-quota-${tag}`;
  const farmQueue = `farm-quota-${tag}`;
  let clockSec = Math.floor(Date.now() / 1000);
  let stub: RunningStub;
  let rt: Runtime;
  let modelCallCount = 0;

  const eventsOf = (key: string): Promise<StreamEvent[]> =>
    rt.stream.readAfter(key, undefined).then((r) => r.records.map((x) => x.event));

  const until = async (fn: () => Promise<boolean>, ms = 60_000) => {
    const deadline = Date.now() + ms;
    while (!(await fn())) {
      if (Date.now() > deadline) throw new Error("timeout waiting for condition");
      await delay(150);
    }
  };

  beforeAll(async () => {
    stub = await startStub(
      (c) => {
        const baseUser = c.users["user:42"]!;
        c.users[`user:quota-${tag}`] = {
          ...baseUser,
          canRun: ["harness", PAGE_BUILDER_AGENT_ID],
          deniedTools: [],
        };
        c.users[`user:dept-${tag}`] = {
          ...baseUser,
          canRun: ["harness", PAGE_BUILDER_AGENT_ID],
          deniedTools: [],
        };
        c.agents[PAGE_BUILDER_AGENT_ID] = {
          status: "active",
          origin: "platform",
          kind: "system",
          title: "Page Builder",
          description: "Generates interactive HTML pages",
          currentVersion: 1,
          versions: {
            "1": {
              id: PAGE_BUILDER_AGENT_ID,
              version: 1,
              owner: { tenant: "acme", createdBy: "system" },
              model: { provider: "deepseek", id: "deepseek-chat" },
              instructions: `blob://specs/${PAGE_BUILDER_AGENT_ID}/1/instructions.md`,
              tools: [],
              limits: { maxSteps: 10, maxTokens: 500_000, timeout: "5m" },
              skills: [],
              capabilities: { canRunAgents: [], canCreateWatch: false },
            },
          },
        };
        // Ensure harness grants page.create@1
        const hv1 = c.agents.harness?.versions["1"];
        if (hv1 && !hv1.tools.some((t) => t.ref === `registry:${PAGE_CREATE_TOOL_KEY}`)) {
          hv1.tools = [...hv1.tools, { ref: `registry:${PAGE_CREATE_TOOL_KEY}` }];
        }
        c.toolRisk[PAGE_CREATE_TOOL_KEY] ??= "read";
        c.quotas = {
          sessionWindowHours: 5,
          timezone: "UTC",
          weights: { input: 0.25, cachedInput: 0.05, output: 1.0 },
          modelMultipliers: {},
          defaultSessionLimit: 500,
          defaultWeeklyLimit: 5_000,
          tenantSessionLimit: null,
          tenantWeeklyLimit: null,
          departments: {
            sales: {
              id: 10,
              name: "Отдел продаж",
              sessionLimit: 300,
              weeklyLimit: null,
            },
          },
          users: {
            [`user:dept-${tag}`]: {
              departmentKey: "sales",
              sessionLimit: 10_000,
              weeklyLimit: 100_000,
            },
          },
        };
      },
      () => clockSec,
    );

    const blobs = new S3BlobStore({
      bucket: s3.bucket,
      prefix: s3.prefix,
      config: { endpoint: s3.endpoint, credentials: { accessKeyId: s3.accessKeyId, secretAccessKey: s3.secretAccessKey } },
    });
    await blobs.putText("blob://specs/harness/1/instructions.md", "Ты тестовый оркестратор.");
    await blobs.putText(`blob://specs/${PAGE_BUILDER_AGENT_ID}/1/instructions.md`, "Ты тестовый page-builder.");

    const model = new ScriptedLanguageModel((o): ScriptedReply => {
      modelCallCount += 1;
      const user = lastUserText(o.prompt);
      if (user.includes("Собери страницу")) {
        return {
          toolCalls: [{ id: `tc-page-${modelCallCount}`, name: "page_create_1", input: { brief: "Дашборд продаж", title: "Продажи" } }],
          usage: { inputTokens: 40, cachedInputTokens: 0, outputTokens: 10 }, // 20 units (dept remaining: 280)
        };
      }
      if (user.includes("Задача на генерацию однофайловой HTML-страницы")) {
        // Child page-builder consumes 350 weighted units > 280 remaining department budget -> hard stop!
        return {
          text: ["Начинаю генерацию..."],
          usage: { inputTokens: 400, cachedInputTokens: 0, outputTokens: 250 }, // 100 + 250 = 350 units
        };
      }
      if (user.includes("Тяжёлый запрос")) {
        // 1000 * 0.25 + 300 * 1.0 = 550 units >= 500 session limit -> exhausts immediately!
        return {
          text: ["Частичный ответ"],
          usage: { inputTokens: 1_000, cachedInputTokens: 0, outputTokens: 300 },
        };
      }
      return {
        text: ["После сброса квоты всё работает!"],
        usage: { inputTokens: 40, cachedInputTokens: 20, outputTokens: 10 }, // (20*0.25 + 20*0.05 + 10) = 16 units
      };
    });

    rt = await createRuntime(
      {
        temporalAddress: env.temporal,
        namespace: env.ns,
        buildId: `test-quota-${tag}`,
        redisUrl: env.redis,
        cortexUrl: stub.baseUrl,
        cortexToken: stub.technicalToken,
        s3,
        vault: { address: env.vault, token: "dev-root" },
        mcpConnections: [],
        harnessTaskQueue: harnessQueue,
        farmTaskQueue: farmQueue,
        unversioned: true,
      },
      { modelResolver: () => model },
    );
    void rt.run();
  }, 60_000);

  afterAll(async () => {
    await rt?.shutdown();
    await stub?.close();
  }, 60_000);

  it("исчерпание сессионного окна, повторная доставка stepId и разблокировка после resetsAt", async () => {
    const userId = `user:quota-${tag}`;
    const wfId = harnessWorkflowId("acme", userId);
    await rt.permissions.authorize({ runId: wfId, userId, agentId: "harness", version: 1 });
    const handle = await rt.client.workflow.start("agentWorkflow", {
      taskQueue: harnessQueue,
      workflowId: wfId,
      args: [{ runId: wfId, kind: "harness", tenant: "acme", userId, agentId: "harness", agentVersion: 1 }],
    });

    try {
      await until(async () => {
        const s = await handle.query(snapshotQuery);
        return s.ready && s.status === "idle";
      });

      // Step 1: idempotent stepId check directly against cortex-stub
      const r1 = await rt.cortex.reportUsage(wfId, {
        stepId: "idemp-check-1",
        model: { provider: "deepseek", id: "deepseek-chat" },
        inputTokens: 200,
        cachedInputTokens: 100,
        outputTokens: 20,
      });
      // (100*0.25 + 100*0.05 + 20) = 50 units
      expect(r1.unitsCharged).toBe(50);
      expect(r1.exhausted).toBe(false);
      const r2 = await rt.cortex.reportUsage(wfId, {
        stepId: "idemp-check-1",
        model: { provider: "deepseek", id: "deepseek-chat" },
        inputTokens: 200,
        cachedInputTokens: 100,
        outputTokens: 20,
      });
      expect(r2.unitsCharged).toBe(50);
      expect(r2.quota?.remainingUnits).toBe(450);

      // Step 2: send heavy utterance exhausting remaining 450 session units
      const callsBefore = modelCallCount;
      await handle.signal(userMessageSignal, { clientMessageId: "m-heavy", text: "Тяжёлый запрос" });
      await until(async () => (await eventsOf(wfId)).filter((e) => e.type === "quota.exceeded").length >= 1);
      await until(async () => (await handle.query(snapshotQuery)).status === "idle");
      expect(modelCallCount).toBe(callsBefore + 1);

      const firstQuotaEvent = (await eventsOf(wfId)).find((e) => e.type === "quota.exceeded");
      expect(firstQuotaEvent).toMatchObject({
        type: "quota.exceeded",
        quota: { scope: "user", window: "session", remaining: 0 },
      });

      // Step 3: send another utterance before resetsAt -> blocked on pre-turn refresh, model NOT called
      await handle.signal(userMessageSignal, { clientMessageId: "m-blocked", text: "Ещё до сброса" });
      await until(async () => (await eventsOf(wfId)).filter((e) => e.type === "quota.exceeded").length >= 2);
      await until(async () => (await handle.query(snapshotQuery)).status === "idle");
      expect(modelCallCount).toBe(callsBefore + 1);

      // Step 4: advance stub clock past 5h resetsAt -> unblocked, model answers normally
      clockSec += 5 * 3600 + 5;
      const sessRes = await fetch(`${stub.baseUrl}/stub/session`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ userId }),
      });
      const { token: sessionToken } = (await sessRes.json()) as { token: string };
      const snapRes = await fetch(`${stub.baseUrl}/api/v1/me/quotas`, {
        headers: { authorization: `Bearer ${sessionToken}` },
      });
      expect(snapRes.ok).toBe(true);
      const snapJson = (await snapRes.json()) as UserQuotaSnapshot;
      expect(snapJson.blocked).toBe(false);

      await handle.signal(userMessageSignal, { clientMessageId: "m-after", text: "После сброса" });
      await until(async () =>
        (await eventsOf(wfId)).some((e) => e.type === "assistant.message" && e.text.includes("После сброса квоты всё работает")),
      );
      expect(modelCallCount).toBe(callsBefore + 2);
    } finally {
      await handle.signal(cancelSignal, { reason: "test_done" }).catch(() => undefined);
      await handle.result().catch(() => undefined);
    }
  });

  it("исчерпание бюджета отдела в дочернем page-builder блокирует публикацию и шлёт quota.exceeded с departmentName", async () => {
    const userId = `user:dept-${tag}`;
    const wfId = harnessWorkflowId("acme", userId);
    await rt.permissions.authorize({ runId: wfId, userId, agentId: "harness", version: 1 });
    const handle = await rt.client.workflow.start("agentWorkflow", {
      taskQueue: harnessQueue,
      workflowId: wfId,
      args: [{ runId: wfId, kind: "harness", tenant: "acme", userId, agentId: "harness", agentVersion: 1 }],
    });

    try {
      await until(async () => {
        const s = await handle.query(snapshotQuery);
        return s.ready && s.status === "idle";
      });

      await handle.signal(userMessageSignal, { clientMessageId: "m-page", text: "Собери страницу дашборда" });
      await until(async () => (await eventsOf(wfId)).some((e) => e.type === "quota.exceeded"));
      await until(async () => (await handle.query(snapshotQuery)).status === "idle");

      const allEvents = await eventsOf(wfId);
      const qe = allEvents.find((e) => e.type === "quota.exceeded");
      expect(qe).toMatchObject({
        type: "quota.exceeded",
        quota: {
          scope: "department",
          window: "session",
          remaining: 0,
          departmentName: "Отдел продаж",
        },
      });
      expect(allEvents.some((e) => e.type === "page.progress" && e.phase === "failed")).toBe(true);
      expect(allEvents.some((e) => e.type === "page.progress" && e.phase === "done")).toBe(false);
    } finally {
      await handle.signal(cancelSignal, { reason: "test_done" }).catch(() => undefined);
      await handle.result().catch(() => undefined);
    }
  });
});
