import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startStub, type RunningStub } from "@megabrain/cortex-stub";
import { CortexClient, CortexRefusedError } from "./cortex-client.js";

describe("CortexClient.listUserSpaces", () => {
  let stub: RunningStub;
  let client: CortexClient;

  beforeAll(async () => {
    stub = await startStub();
    client = new CortexClient(stub.clientOptions);
  });

  afterAll(async () => {
    await stub.close();
  });

  it("возвращает slug и description в списке пространств пользователя", async () => {
    const res = await client.listUserSpaces("user:42");
    expect(res.spaces).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: "spc_finance",
          title: "Финансы и отчётность",
          slug: "finance",
          description: "Бюджеты, квартальные отчёты и инвойсы",
          role: "owner",
          status: "active",
        }),
        expect.objectContaining({
          id: "spc_archive",
          title: "Архивный проект",
          slug: "archive-2025",
          status: "archived",
        }),
      ]),
    );
  });
});

describe("CortexClient: reportUsage и разбор 429 quota_exceeded", () => {
  it("сохраняет QuotaExceededDetail на CortexRefusedError и поддерживает идемпотентный reportUsage", async () => {
    let clock = 1_800_000_000;
    const stub = await startStub(
      (cfg) => {
        cfg.quotas = {
          sessionWindowHours: 5,
          timezone: "UTC",
          weights: { input: 0.25, cachedInput: 0.05, output: 1 },
          modelMultipliers: { "deepseek/deepseek-chat": 1 },
          defaultSessionLimit: 10_000,
          defaultWeeklyLimit: 50_000,
          tenantSessionLimit: null,
          tenantWeeklyLimit: null,
          departments: {},
          users: {},
        };
      },
      () => clock,
    );
    try {
      const client = new CortexClient(stub.clientOptions);
      await client.authorizeRun({ runId: "run-q-1", userId: "user:42", agentId: "harness", version: 1 });
      const first = await client.reportUsage("run-q-1", {
        stepId: "turn-1:0",
        model: { provider: "deepseek", id: "deepseek-chat" },
        inputTokens: 40_000,
        cachedInputTokens: 0,
        outputTokens: 500,
      });
      expect(first.unitsCharged).toBe(10_500);
      expect(first.exhausted).toBe(true);
      expect(first.exceeded).toMatchObject({ scope: "user", window: "session", limit: 10_000, used: 10_500, remaining: 0 });

      // Idempotent retry with same stepId does not double-charge.
      const dup = await client.reportUsage("run-q-1", {
        stepId: "turn-1:0",
        model: { provider: "deepseek", id: "deepseek-chat" },
        inputTokens: 40_000,
        cachedInputTokens: 0,
        outputTokens: 500,
      });
      expect(dup.unitsCharged).toBe(10_500);
      expect(dup.exceeded?.used).toBe(10_500);

      // Subsequent run authorization fails with 429 quota_exceeded and structured detail.
      let caught: unknown;
      try {
        await client.authorizeRun({ runId: "run-q-2", userId: "user:42", agentId: "harness", version: 1 });
      } catch (e) {
        caught = e;
      }
      expect(caught).toBeInstanceOf(CortexRefusedError);
      const err = caught as CortexRefusedError;
      expect(err.status).toBe(429);
      expect(err.code).toBe("quota_exceeded");
      expect(err.quota).toMatchObject({ scope: "user", window: "session", remaining: 0 });

      // After 5h session window expires, authorization succeeds again.
      clock += 5 * 3600 + 1;
      const resumed = await client.authorizeRun({ runId: "run-q-3", userId: "user:42", agentId: "harness", version: 1 });
      expect(resumed.token).toBeTruthy();
    } finally {
      await stub.close();
    }
  });
});

describe("CortexClient Stage 5: getRerankerConfig, listDepartments, getContextPolicy", () => {
  it("читает конфигурацию реранкера, департаменты и политику контекста, и безопасно деградирует при 404", async () => {
    const okClient = new CortexClient({
      baseUrl: "http://cortex.test",
      technicalToken: "tok",
      fetch: (async (input: string | URL) => {
        const url = String(input);
        if (url.endsWith("/llm-connections/reranker")) {
          return new Response(
            JSON.stringify({
              enabled: true,
              baseUrl: "https://api.cohere.ai/v2/rerank",
              secretRef: "megabrain/llm/reranker#apiKey",
              model: "rerank-v3.5",
              topN: 20,
            }),
            { status: 200 },
          );
        }
        if (url.endsWith("/departments")) {
          return new Response(
            JSON.stringify({ departments: [{ id: 7, name: "Продажи", parentId: 1, ancestors: [1, 7] }] }),
            { status: 200 },
          );
        }
        if (url.endsWith("/policy/context")) {
          return new Response(
            JSON.stringify({
              blockConfidentialWithExternalTools: true,
              defaultSensitivity: "confidential",
              allowDepartmentPublishByUnitHead: false,
              defaultExpirationDays: 90,
              allowExternalShare: false,
            }),
            { status: 200 },
          );
        }
        return new Response(JSON.stringify({ code: "not_found", message: "not found" }), { status: 404 });
      }) as typeof fetch,
    });

    expect(await okClient.getRerankerConfig()).toMatchObject({ enabled: true, model: "rerank-v3.5", topN: 20 });
    expect((await okClient.listDepartments()).departments[0]!.name).toBe("Продажи");
    expect((await okClient.getContextPolicy()).defaultExpirationDays).toBe(90);

    const legacyClient = new CortexClient({
      baseUrl: "http://cortex.test",
      technicalToken: "tok",
      fetch: (async () =>
        new Response(JSON.stringify({ code: "not_found", message: "not found" }), { status: 404 })) as typeof fetch,
    });

    expect(await legacyClient.getRerankerConfig()).toEqual({ enabled: false, topN: 25 });
    expect(await legacyClient.listDepartments()).toEqual({ departments: [] });
    expect((await legacyClient.getContextPolicy()).blockConfidentialWithExternalTools).toBe(true);
  });
});
