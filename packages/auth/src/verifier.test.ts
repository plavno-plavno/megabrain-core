import { CAPABILITY_TOKEN_AUDIENCE, SESSION_TOKEN_AUDIENCE } from "@megabrain/contracts/cortex";
import { createSigningKey, signToken, startStub, type RunningStub } from "@megabrain/cortex-stub";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { TokenError, TokenVerifier } from "./verifier.js";

describe("client-gateway: Действительный токен", () => {
  let stub: RunningStub;
  let sessionToken: string;

  beforeAll(async () => {
    stub = await startStub();
    const res = await fetch(`${stub.baseUrl}/stub/session`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ userId: "user:42", deviceId: "dev-1" }),
    });
    const data = (await res.json()) as { token: string };
    sessionToken = data.token;
  });

  afterAll(async () => {
    await stub.close();
  });

  it("verifySession возвращает claims с sub user:42, tenant acme и device_id dev-1", async () => {
    const verifier = new TokenVerifier({ cortexUrl: stub.baseUrl });
    const claims = await verifier.verifySession(sessionToken);
    expect(claims.sub).toBe("user:42");
    expect(claims.tenant).toBe("acme");
    expect(claims.device_id).toBe("dev-1");
  });
});

describe("client-gateway: Недействительный токен", () => {
  let stub: RunningStub;

  beforeAll(async () => {
    stub = await startStub();
  });

  afterAll(async () => {
    await stub.close();
  });

  it("forged: токен с теми же claims, подписанный другим ключом, отклоняется как invalid", async () => {
    const otherKey = await createSigningKey();
    const nowSec = Math.floor(Date.now() / 1000);
    const forged = await signToken(otherKey, {
      sub: "user:42",
      tenant: "acme",
      device_id: "dev-1",
      aud: SESSION_TOKEN_AUDIENCE,
      iat: nowSec,
      exp: nowSec + 600,
    });
    const verifier = new TokenVerifier({ cortexUrl: stub.baseUrl });
    await expect(verifier.verifySession(forged)).rejects.toThrowError(TokenError);
    try {
      await verifier.verifySession(forged);
    } catch (e) {
      expect(e).toBeInstanceOf(TokenError);
      expect((e as TokenError).code).toBe("invalid");
    }
  });

  it("expired: истёкший токен, подписанный доверенным ключом, отклоняется как expired", async () => {
    const key = await createSigningKey();
    const nowSec = Math.floor(Date.now() / 1000);
    const expired = await signToken(key, {
      sub: "user:42",
      tenant: "acme",
      device_id: "dev-1",
      aud: SESSION_TOKEN_AUDIENCE,
      iat: nowSec - 600,
      exp: nowSec - 120,
    });
    const verifier = new TokenVerifier({ jwks: { keys: [key.publicJwk] } });
    await expect(verifier.verifySession(expired)).rejects.toThrowError(TokenError);
    try {
      await verifier.verifySession(expired);
    } catch (e) {
      expect(e).toBeInstanceOf(TokenError);
      expect((e as TokenError).code).toBe("expired");
    }
  });

  it("garbage: строка 'abc' отклоняется как invalid", async () => {
    const verifier = new TokenVerifier({ cortexUrl: stub.baseUrl });
    await expect(verifier.verifySession("abc")).rejects.toThrowError(TokenError);
    try {
      await verifier.verifySession("abc");
    } catch (e) {
      expect(e).toBeInstanceOf(TokenError);
      expect((e as TokenError).code).toBe("invalid");
    }
  });
});

describe("run-authorization: Вызов с действительным токеном", () => {
  let stub: RunningStub;
  let capabilityToken: string;

  beforeAll(async () => {
    stub = await startStub();
    const res = await fetch(`${stub.baseUrl}/internal/v1/runs`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${stub.technicalToken}`,
      },
      body: JSON.stringify({
        runId: `run-${Date.now()}-${Math.random().toString(36).slice(2)}`,
        userId: "user:42",
        agentId: "supplier-monitor",
        version: 7,
      }),
    });
    const data = (await res.json()) as { token: string };
    capabilityToken = data.token;
  });

  afterAll(async () => {
    await stub.close();
  });

  it("verifyCapability возвращает claims с run_id, agent {id supplier-monitor, version 7} и tools array", async () => {
    const verifier = new TokenVerifier({ cortexUrl: stub.baseUrl });
    const claims = await verifier.verifyCapability(capabilityToken);
    expect(typeof claims.run_id).toBe("string");
    expect(claims.agent.id).toBe("supplier-monitor");
    expect(claims.agent.version).toBe(7);
    expect(Array.isArray(claims.tools)).toBe(true);
  });
});

describe("run-authorization: Поддельный или истёкший токен", () => {
  let stub: RunningStub;
  let capabilityToken: string;
  let sessionToken: string;

  beforeAll(async () => {
    stub = await startStub();
    const capRes = await fetch(`${stub.baseUrl}/internal/v1/runs`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${stub.technicalToken}`,
      },
      body: JSON.stringify({
        runId: `run-${Date.now()}-${Math.random().toString(36).slice(2)}`,
        userId: "user:42",
        agentId: "supplier-monitor",
        version: 7,
      }),
    });
    const capData = (await capRes.json()) as { token: string };
    capabilityToken = capData.token;

    const sesRes = await fetch(`${stub.baseUrl}/stub/session`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ userId: "user:42", deviceId: "dev-1" }),
    });
    const sesData = (await sesRes.json()) as { token: string };
    sessionToken = sesData.token;
  });

  afterAll(async () => {
    await stub.close();
  });

  it("capability claims, подписанные недоверенным ключом, отклоняются как invalid", async () => {
    const otherKey = await createSigningKey();
    const nowSec = Math.floor(Date.now() / 1000);
    const forged = await signToken(otherKey, {
      run_id: "run-forged",
      agent: { id: "supplier-monitor", version: 7 },
      tools: [],
      aud: CAPABILITY_TOKEN_AUDIENCE,
      iat: nowSec,
      exp: nowSec + 600,
    });
    const verifier = new TokenVerifier({ cortexUrl: stub.baseUrl });
    await expect(verifier.verifyCapability(forged)).rejects.toThrowError(TokenError);
    try {
      await verifier.verifyCapability(forged);
    } catch (e) {
      expect(e).toBeInstanceOf(TokenError);
      expect((e as TokenError).code).toBe("invalid");
    }
  });

  it("session токен, переданный в verifyCapability, отклоняется как wrong_audience", async () => {
    const verifier = new TokenVerifier({ cortexUrl: stub.baseUrl });
    await expect(verifier.verifyCapability(sessionToken)).rejects.toThrowError(TokenError);
    try {
      await verifier.verifyCapability(sessionToken);
    } catch (e) {
      expect(e).toBeInstanceOf(TokenError);
      expect((e as TokenError).code).toBe("wrong_audience");
    }
  });

  it("capability токен, переданный в verifySession, отклоняется как wrong_audience", async () => {
    const verifier = new TokenVerifier({ cortexUrl: stub.baseUrl });
    await expect(verifier.verifySession(capabilityToken)).rejects.toThrowError(TokenError);
    try {
      await verifier.verifySession(capabilityToken);
    } catch (e) {
      expect(e).toBeInstanceOf(TokenError);
      expect((e as TokenError).code).toBe("wrong_audience");
    }
  });
});

describe("run-authorization: Локальная проверка токена", () => {
  let stub: RunningStub;
  let capabilityToken: string;

  beforeAll(async () => {
    stub = await startStub();
    const res = await fetch(`${stub.baseUrl}/internal/v1/runs`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${stub.technicalToken}`,
      },
      body: JSON.stringify({
        runId: `run-${Date.now()}-${Math.random().toString(36).slice(2)}`,
        userId: "user:42",
        agentId: "supplier-monitor",
        version: 7,
      }),
    });
    const data = (await res.json()) as { token: string };
    capabilityToken = data.token;
  });

  it("после первого verify повторная проверка не перечитывает JWKS (ключи кэшируются)", async () => {
    const verifier = new TokenVerifier({ cortexUrl: stub.baseUrl });
    const first = await verifier.verifyCapability(capabilityToken);
    expect(first.agent.id).toBe("supplier-monitor");

    await stub.close();

    const second = await verifier.verifyCapability(capabilityToken);
    expect(second.agent.id).toBe("supplier-monitor");
  });
});
