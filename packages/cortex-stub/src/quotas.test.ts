import { decodeJwt } from "jose";
import { describe, expect, it } from "vitest";
import { UserQuotaSnapshot } from "@megabrain/contracts/cortex";
import { startStub } from "./index.js";

describe("cortex-stub: Имитация исчерпания квоты в cortex-stub", () => {
  it("выдаёт claim quota, списывает иерархический бюджет отдела, возвращает 429 quota_exceeded и отдаёт GET /api/v1/me/quotas", async () => {
    let clock = 1_800_000_000;
    const stub = await startStub(
      (cfg) => {
        cfg.quotas = {
          sessionWindowHours: 5,
          timezone: "UTC",
          weights: { input: 0.25, cachedInput: 0.05, output: 1 },
          modelMultipliers: { "deepseek/deepseek-chat": 2 },
          defaultSessionLimit: 100_000,
          defaultWeeklyLimit: 500_000,
          tenantSessionLimit: null,
          tenantWeeklyLimit: null,
          departments: {
            moscow: { id: 1, name: "Москва", sessionLimit: null, weeklyLimit: 50_000 },
            sales: { id: 2, name: "Отдел продаж", parentId: "moscow", sessionLimit: null, weeklyLimit: 20_000 },
          },
          users: {
            "user:42": { departmentKey: "sales" },
          },
        };
      },
      () => clock,
    );
    try {
      const hdr = { authorization: `Bearer ${stub.technicalToken}`, "content-type": "application/json" };
      const auth = await fetch(`${stub.baseUrl}/internal/v1/runs`, {
        method: "POST",
        headers: hdr,
        body: JSON.stringify({ runId: "r-stub-1", userId: "user:42", agentId: "harness", version: 1 }),
      });
      expect(auth.status).toBe(200);
      const { token } = (await auth.json()) as { token: string };
      const claims = decodeJwt(token) as { quota?: { remainingUnits: number; limitingScope: string; departmentName?: string } };
      expect(claims.quota).toMatchObject({ remainingUnits: 20_000, limitingScope: "department", departmentName: "Отдел продаж" });

      // Charge 22_000 weighted units (output=11_000 * mult=2) -> exhausts sales department weekly budget.
      const usageRes = await fetch(`${stub.baseUrl}/internal/v1/runs/r-stub-1/usage`, {
        method: "POST",
        headers: hdr,
        body: JSON.stringify({
          stepId: "s-1",
          model: { provider: "deepseek", id: "deepseek-chat" },
          inputTokens: 0,
          cachedInputTokens: 0,
          outputTokens: 11_000,
        }),
      });
      expect(usageRes.status).toBe(200);
      const usageBody = (await usageRes.json()) as { unitsCharged: number; exhausted: boolean; exceeded?: { scope: string; departmentName?: string } };
      expect(usageBody.unitsCharged).toBe(22_000);
      expect(usageBody.exhausted).toBe(true);
      expect(usageBody.exceeded).toMatchObject({ scope: "department", departmentName: "Отдел продаж" });

      // Next authorize returns 429 quota_exceeded.
      const blocked = await fetch(`${stub.baseUrl}/internal/v1/runs`, {
        method: "POST",
        headers: hdr,
        body: JSON.stringify({ runId: "r-stub-2", userId: "user:42", agentId: "harness", version: 1 }),
      });
      expect(blocked.status).toBe(429);

      // User-facing GET /api/v1/me/quotas returns validated snapshot with blocked=true.
      const sessRes = await fetch(`${stub.baseUrl}/stub/session`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ userId: "user:42" }),
      });
      const { token: sessionToken } = (await sessRes.json()) as { token: string };
      const meRes = await fetch(`${stub.baseUrl}/api/v1/me/quotas`, {
        headers: { authorization: `Bearer ${sessionToken}` },
      });
      expect(meRes.status).toBe(200);
      const snap = UserQuotaSnapshot.parse(await meRes.json());
      expect(snap.blocked).toBe(true);
      expect(snap.blockedBy?.departmentName).toBe("Отдел продаж");
      expect(snap.department?.departmentName).toBe("Отдел продаж");

      // Advance clock past weekly boundary -> unblocked.
      clock += 7 * 24 * 3600 + 1;
      const after = await fetch(`${stub.baseUrl}/internal/v1/runs`, {
        method: "POST",
        headers: hdr,
        body: JSON.stringify({ runId: "r-stub-3", userId: "user:42", agentId: "harness", version: 1 }),
      });
      expect(after.status).toBe(200);
    } finally {
      await stub.close();
    }
  });
});
