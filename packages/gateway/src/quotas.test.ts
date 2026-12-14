import { describe, expect, it } from "vitest";
import { CortexRefusedError } from "@megabrain/auth";
import type { QuotaExceededDetail, ServerMessage } from "@megabrain/contracts";
import type { SessionTokenClaims } from "@megabrain/contracts/cortex";
import { ClientConnection, type ConnectionDeps } from "./connection.js";
import { FakeRuntime } from "./testing.js";

const claims = { tenant: "acme", sub: "user:2", exp: Math.floor(Date.now() / 1000) + 3600 } as unknown as SessionTokenClaims;

const sampleQuota: QuotaExceededDetail = {
  scope: "user",
  window: "session",
  limit: 25_000,
  used: 25_000,
  remaining: 0,
  resetsAt: "2026-12-12T23:00:00.000Z",
};

describe("quota-enforcement: ClientConnection handling of 429 quota_exceeded", () => {
  it("отправляет клиенту error { code: 'quota_exceeded', quota, ref } при CortexRefusedError на user.message", async () => {
    const runtime = new FakeRuntime();
    runtime.sendUserMessage = async () => {
      throw new CortexRefusedError("quota_exceeded", 429, "Session token quota exceeded", sampleQuota);
    };
    const sent: ServerMessage[] = [];
    const conn = new ClientConnection({ send: (m) => sent.push(m), close: () => undefined }, claims, {
      runtime,
      gatewayId: "gw",
    } as unknown as ConnectionDeps);

    await conn.onMessage(JSON.stringify({ type: "user.message", clientMessageId: "m-1", text: "Привет" }));

    expect(sent).toEqual([
      {
        type: "error",
        code: "quota_exceeded",
        message: "Session token quota exceeded",
        ref: "user.message",
        quota: sampleQuota,
      },
    ]);
    await conn.dispose();
  });

  it("отправляет error { code: 'quota_exceeded', quota, ref } для user.message в Space при отказе квоты", async () => {
    const deptQuota: QuotaExceededDetail = {
      scope: "department",
      window: "weekly",
      limit: 100_000,
      used: 100_000,
      remaining: 0,
      resetsAt: "2026-12-14T00:00:00.000Z",
      departmentName: "Sales",
    };
    const runtime = new FakeRuntime();
    runtime.sendSpaceMessage = async () => {
      throw new CortexRefusedError("quota_exceeded", 429, "Department budget exhausted", deptQuota);
    };
    const sent: ServerMessage[] = [];
    const conn = new ClientConnection({ send: (m) => sent.push(m), close: () => undefined }, claims, {
      runtime,
      gatewayId: "gw",
      spaceAccess: {
        getMember: async () => ({ userId: "user:2", userName: "Анна", role: "editor" }),
      },
    } as unknown as ConnectionDeps);

    await conn.onMessage(
      JSON.stringify({
        type: "user.message",
        clientMessageId: "m-sp-1",
        spaceId: "spc_1",
        threadId: "thr_1",
        text: "@sales-report отчёт",
        mentions: ["agent:sales-report"],
      }),
    );

    expect(sent).toEqual([
      {
        type: "error",
        code: "quota_exceeded",
        message: "Department budget exhausted",
        ref: "user.message",
        quota: deptQuota,
      },
    ]);
    await conn.dispose();
  });
});
