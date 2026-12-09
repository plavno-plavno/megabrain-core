import { MemoryTokenStore, PermissionCache, PermissionsMismatchError, RunRevokedError } from "./permissions.js";
import { CortexClient, CortexRefusedError, CortexUnavailableError } from "./cortex-client.js";
import { TokenVerifier } from "./verifier.js";
import { startStub, type RunningStub } from "@megabrain/cortex-stub";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

describe("run-authorization: Старт запуска", () => {
  let stub: RunningStub;

  beforeAll(async () => {
    stub = await startStub();
  });

  afterAll(async () => {
    await stub.close();
  });

  it("authorize выдаёт grant с версией агента и перечнем инструментов v7", async () => {
    const cortex = new CortexClient({ baseUrl: stub.baseUrl, technicalToken: stub.technicalToken });
    const verifier = new TokenVerifier({ cortexUrl: stub.baseUrl });
    const cache = new PermissionCache({ cortex, verifier });
    const runId = `run-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const grant = await cache.authorize({ runId, userId: "user:42", agentId: "supplier-monitor", version: 7 });
    expect(grant.runId).toBe(runId);
    expect(grant.claims.agent.version).toBe(7);
    expect(grant.allows("web.fetch@1")).toBe(true);
    expect(grant.allows("mcp:erp/po.create")).toBe(false);
  });
});

describe("run-authorization: Cortex отказал", () => {
  let stub: RunningStub;

  beforeAll(async () => {
    stub = await startStub();
  });

  afterAll(async () => {
    await stub.close();
  });

  it("disabled user: authorize отклоняется как user_disabled", async () => {
    const cortex = new CortexClient({ baseUrl: stub.baseUrl, technicalToken: stub.technicalToken });
    const verifier = new TokenVerifier({ cortexUrl: stub.baseUrl });
    const cache = new PermissionCache({ cortex, verifier });
    const runId = `run-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    await expect(cache.authorize({ runId, userId: "user:13", agentId: "supplier-monitor", version: 7 })).rejects.toThrowError(CortexRefusedError);
    try {
      await cache.authorize({ runId, userId: "user:13", agentId: "supplier-monitor", version: 7 });
    } catch (e) {
      expect(e).toBeInstanceOf(CortexRefusedError);
      expect((e as CortexRefusedError).code).toBe("user_disabled");
    }
  });

  it("stopped agent: authorize отклоняется как agent_stopped", async () => {
    const res = await fetch(`${stub.baseUrl}/stub/events`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ type: "agent.stopped", agentId: "supplier-monitor" }),
    });
    expect(res.status).toBe(200);
    const cortex = new CortexClient({ baseUrl: stub.baseUrl, technicalToken: stub.technicalToken });
    const verifier = new TokenVerifier({ cortexUrl: stub.baseUrl });
    const cache = new PermissionCache({ cortex, verifier });
    const runId = `run-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    await expect(cache.authorize({ runId, userId: "user:42", agentId: "supplier-monitor", version: 7 })).rejects.toThrowError(CortexRefusedError);
    try {
      await cache.authorize({ runId, userId: "user:42", agentId: "supplier-monitor", version: 7 });
    } catch (e) {
      expect(e).toBeInstanceOf(CortexRefusedError);
      expect((e as CortexRefusedError).code).toBe("agent_stopped");
    }
  });
});

describe("run-authorization: Cortex недоступен при старте", () => {
  it("cortex на закрытом порту: authorize отклоняется как CortexUnavailableError", async () => {
    const cortex = new CortexClient({ baseUrl: "http://127.0.0.1:9", technicalToken: "x", timeoutMs: 500 });
    const verifier = new TokenVerifier({ jwks: { keys: [] } });
    const cache = new PermissionCache({ cortex, verifier });
    const runId = `run-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    await expect(cache.authorize({ runId, userId: "user:42", agentId: "supplier-monitor", version: 7 })).rejects.toThrowError(CortexUnavailableError);
  });
});

describe("run-authorization: Права сузились при продлении", () => {
  let stub: RunningStub;

  beforeAll(async () => {
    stub = await startStub();
  });

  afterAll(async () => {
    await stub.close();
  });

  it("после PATCH deniedTools refresh возвращает grant без запрещённого инструмента", async () => {
    const cortex = new CortexClient({ baseUrl: stub.baseUrl, technicalToken: stub.technicalToken });
    const verifier = new TokenVerifier({ cortexUrl: stub.baseUrl });
    const cache = new PermissionCache({ cortex, verifier });
    const runId = `run-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    await cache.authorize({ runId, userId: "user:42", agentId: "supplier-monitor", version: 7 });
    const res = await fetch(`${stub.baseUrl}/stub/users/user:42`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ deniedTools: ["mcp:erp/stock.get"] }),
    });
    expect(res.status).toBe(200);
    const renewed = await cache.refresh(runId);
    expect(renewed.allows("mcp:erp/stock.get")).toBe(false);
    expect(renewed.allows("web.fetch@1")).toBe(true);
  });
});

describe("run-authorization: Отказ в продлении", () => {
  let stub: RunningStub;

  beforeAll(async () => {
    stub = await startStub();
  });

  afterAll(async () => {
    await stub.close();
  });

  it("после события user.disabled refresh отклоняется как RunRevokedError и токен забыт", async () => {
    const cortex = new CortexClient({ baseUrl: stub.baseUrl, technicalToken: stub.technicalToken });
    const verifier = new TokenVerifier({ cortexUrl: stub.baseUrl });
    const cache = new PermissionCache({ cortex, verifier });
    const runId = `run-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    await cache.authorize({ runId, userId: "user:42", agentId: "supplier-monitor", version: 7 });
    const res = await fetch(`${stub.baseUrl}/stub/events`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ type: "user.disabled", userId: "user:42" }),
    });
    expect(res.status).toBe(200);
    const err = await cache.refresh(runId).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RunRevokedError);
    expect((err as RunRevokedError).code).toBe("user_disabled");
    await expect(cache.get(runId)).rejects.toThrowError(RunRevokedError);
  });
});

describe("run-authorization: Cortex кратко недоступен при продлении", () => {
  let stub: RunningStub;

  beforeAll(async () => {
    stub = await startStub();
  });

  afterAll(async () => {
    await stub.close();
  });

  it("после close() get возвращает действующий grant по текущему токenu", async () => {
    const cortex = new CortexClient({ baseUrl: stub.baseUrl, technicalToken: stub.technicalToken });
    const jwksRes = await fetch(`${stub.baseUrl}/.well-known/jwks.json`);
    const jwks = (await jwksRes.json()) as { keys: unknown[] };
    const verifier = new TokenVerifier({ jwks });
    const cache = new PermissionCache({ cortex, verifier, renewMarginMs: 600_000 });
    const runId = `run-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    await cache.authorize({ runId, userId: "user:42", agentId: "supplier-monitor", version: 7 });
    await stub.close();
    const grant = await cache.get(runId);
    expect(grant.runId).toBe(runId);
    expect(grant.allows("web.fetch@1")).toBe(true);
  });
});

describe("run-authorization: Событие отзыва потеряно", () => {
  let stub: RunningStub;

  beforeAll(async () => {
    stub = await startStub();
  });

  afterAll(async () => {
    await stub.close();
  });

  it("get с огромным margin продлевает и применяет сужение без события", async () => {
    const cortex = new CortexClient({ baseUrl: stub.baseUrl, technicalToken: stub.technicalToken });
    const verifier = new TokenVerifier({ cortexUrl: stub.baseUrl });
    const cache = new PermissionCache({ cortex, verifier, renewMarginMs: 600_000 });
    const runId = `run-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    await cache.authorize({ runId, userId: "user:42", agentId: "supplier-monitor", version: 7 });
    const res = await fetch(`${stub.baseUrl}/stub/users/user:42`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ deniedTools: ["mcp:erp/stock.get"] }),
    });
    expect(res.status).toBe(200);
    const grant = await cache.get(runId);
    expect(grant.allows("mcp:erp/stock.get")).toBe(false);
    expect(grant.allows("web.fetch@1")).toBe(true);
  });
});

describe("run-authorization: Набор по хэшу", () => {
  let stub: RunningStub;

  beforeAll(async () => {
    stub = await startStub();
  });

  afterAll(async () => {
    await stub.close();
  });

  it("v8: grant несёт tools_hash вместо tools и разрешает новый инструмент", async () => {
    const cortex = new CortexClient({ baseUrl: stub.baseUrl, technicalToken: stub.technicalToken });
    const verifier = new TokenVerifier({ cortexUrl: stub.baseUrl });
    const cache = new PermissionCache({ cortex, verifier });
    const runId = `run-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const grant = await cache.authorize({ runId, userId: "user:42", agentId: "supplier-monitor", version: 8 });
    expect(grant.claims.tools).toBeUndefined();
    expect(typeof grant.claims.tools_hash).toBe("string");
    expect(grant.allows("mcp:erp/po.create")).toBe(true);
    expect(grant.tool("mcp:erp/po.create")?.approval).toBe("always");
  });
});

describe("run-authorization: Хэш не совпал", () => {
  let stub: RunningStub;

  beforeAll(async () => {
    stub = await startStub();
  });

  afterAll(async () => {
    await stub.close();
  });

  it("расхождение хэша: authorize отклоняется как PermissionsMismatchError и вызывается onMismatch", async () => {
    let mismatchCalls = 0;
    const customFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.includes("/permissions")) {
        const hash = new URL(url).searchParams.get("hash") ?? "";
        return new Response(JSON.stringify({ hash, tools: [{ key: "web.fetch@1", approval: "never", risk: "read" }] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return fetch(input, init);
    };
    const cortex = new CortexClient({ baseUrl: stub.baseUrl, technicalToken: stub.technicalToken, fetch: customFetch });
    const verifier = new TokenVerifier({ cortexUrl: stub.baseUrl });
    const cache = new PermissionCache({
      cortex,
      verifier,
      onMismatch: () => {
        mismatchCalls += 1;
      },
    });
    const runId = `run-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    await expect(cache.authorize({ runId, userId: "user:42", agentId: "supplier-monitor", version: 8 })).rejects.toThrowError(PermissionsMismatchError);
    expect(mismatchCalls).toBe(1);
  });
});

describe("run-authorization: Cortex недоступен, набор в кэше", () => {
  let stub: RunningStub;

  beforeAll(async () => {
    stub = await startStub();
  });

  afterAll(async () => {
    await stub.close();
  });

  it("второй запуск v8 использует кэш набора прав: ровно один запрос /permissions", async () => {
    let permissionsCalls = 0;
    const countingFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.includes("/permissions")) {
        permissionsCalls += 1;
      }
      return fetch(input, init);
    };
    const cortex = new CortexClient({ baseUrl: stub.baseUrl, technicalToken: stub.technicalToken, fetch: countingFetch });
    const verifier = new TokenVerifier({ cortexUrl: stub.baseUrl });
    const cache = new PermissionCache({ cortex, verifier });
    const runIdA = `run-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    await cache.authorize({ runId: runIdA, userId: "user:42", agentId: "supplier-monitor", version: 8 });
    const runIdB = `run-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    await cache.authorize({ runId: runIdB, userId: "user:42", agentId: "supplier-monitor", version: 8 });
    expect(permissionsCalls).toBe(1);
  });
});

describe("run-authorization: Cortex недоступен, набора нет", () => {
  let stub: RunningStub;

  beforeAll(async () => {
    stub = await startStub();
  });

  afterAll(async () => {
    await stub.close();
  });

  it("без кэшированного набора и с down cortex: get отклоняется как CortexUnavailableError", async () => {
    const cortex1 = new CortexClient({ baseUrl: stub.baseUrl, technicalToken: stub.technicalToken });
    const verifier1 = new TokenVerifier({ cortexUrl: stub.baseUrl });
    const cache1 = new PermissionCache({ cortex: cortex1, verifier: verifier1 });
    const runId = `run-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const grant = await cache1.authorize({ runId, userId: "user:42", agentId: "supplier-monitor", version: 8 });

    const store = new MemoryTokenStore();
    await store.set(runId, grant.token, 60_000);
    const cortex2 = new CortexClient({ baseUrl: "http://127.0.0.1:9", technicalToken: "x", timeoutMs: 500 });
    const jwksRes = await fetch(`${stub.baseUrl}/.well-known/jwks.json`);
    const jwks = (await jwksRes.json()) as { keys: unknown[] };
    const verifier2 = new TokenVerifier({ jwks });
    const cache2 = new PermissionCache({ cortex: cortex2, verifier: verifier2, store, renewMarginMs: 600_000 });
    await expect(cache2.get(runId)).rejects.toThrowError(CortexUnavailableError);
  });
});

describe("run-authorization: Личный агент долго простаивал", () => {
  let stub: RunningStub;

  beforeAll(async () => {
    stub = await startStub();
  });

  afterAll(async () => {
    await stub.close();
  });

  /** Cortex отказывает в продлении: токен истёк слишком давно. */
  class ExpiredRenew extends CortexClient {
    authorized = 0;
    override renewRun(): Promise<never> {
      return Promise.reject(new CortexRefusedError("unauthorized" as never, 401, "token expired too long ago"));
    }
    override authorizeRun(req: Parameters<CortexClient["authorizeRun"]>[0]) {
      this.authorized += 1;
      return super.authorizeRun(req);
    }
  }

  it("harness: продление отклонено как слишком старое — права запрашиваются заново тем же запуском", async () => {
    const cortex = new ExpiredRenew({ baseUrl: stub.baseUrl, technicalToken: stub.technicalToken });
    const verifier = new TokenVerifier({ cortexUrl: stub.baseUrl });
    const probe = await new PermissionCache({ cortex, verifier }).authorize({ runId: `probe-${Date.now()}`, userId: "user:42", agentId: "supplier-monitor", version: 7 });
    const runId = `harness/${probe.claims.tenant}/user:42`;
    const cache = new PermissionCache({ cortex, verifier, renewMarginMs: 600_000 });
    await cache.authorize({ runId, userId: "user:42", agentId: "supplier-monitor", version: 7 });
    cortex.authorized = 0;
    const grant = await cache.get(runId);
    expect(cortex.authorized).toBe(1);
    expect(grant.runId).toBe(runId);
    expect(grant.claims.agent.version).toBe(7);
  });

  it("запуск фермы: тот же отказ — права отозваны, заново не запрашиваются", async () => {
    const cortex = new ExpiredRenew({ baseUrl: stub.baseUrl, technicalToken: stub.technicalToken });
    const verifier = new TokenVerifier({ cortexUrl: stub.baseUrl });
    const cache = new PermissionCache({ cortex, verifier, renewMarginMs: 600_000 });
    const runId = `run-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    await cache.authorize({ runId, userId: "user:42", agentId: "supplier-monitor", version: 7 });
    cortex.authorized = 0;
    await expect(cache.get(runId)).rejects.toThrowError(RunRevokedError);
    expect(cortex.authorized).toBe(0);
  });
});
