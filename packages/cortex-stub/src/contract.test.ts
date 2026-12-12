import { CORTEX_CONTRACT_CASES } from "@megabrain/contracts/cortex-contract";
import { InternalUserSpaces } from "@megabrain/contracts/cortex";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startStub, type RunningStub } from "./testing.js";

// Task 4.1: cortex contract tests (shared with the real cortex) against the stub.
describe("cortex-stub: контракт cortex для runtime", () => {
  let stub: RunningStub;
  beforeAll(async () => {
    stub = await startStub();
  });
  afterAll(async () => {
    await stub.close();
  });

  for (const c of CORTEX_CONTRACT_CASES) {
    it(c.name, () => c.run({ baseUrl: stub.baseUrl, technicalToken: stub.technicalToken }));
  }

  it("GET /internal/v1/users/:userId/spaces возвращает slug и description", async () => {
    const res = await fetch(`${stub.baseUrl}/internal/v1/users/${encodeURIComponent("user:42")}/spaces`, {
      headers: { authorization: `Bearer ${stub.technicalToken}` },
    });
    expect(res.status).toBe(200);
    const parsed = InternalUserSpaces.parse(await res.json());
    const finance = parsed.spaces.find((s) => s.id === "spc_finance");
    expect(finance).toEqual({
      id: "spc_finance",
      title: "Финансы и отчётность",
      slug: "finance",
      description: "Бюджеты, квартальные отчёты и инвойсы",
      role: "owner",
      status: "active",
    });
  });
});
