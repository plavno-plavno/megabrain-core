import type { Pool } from "pg";
import { afterEach, expect, it, vi } from "vitest";
import { Health } from "./health.js";
import { listen } from "./http.js";
import type { ChatIndex } from "./chat-index.js";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

function pool(oldest = 0) {
  const db = { query: async () => ({ rows: [{ pending: oldest ? "1" : "0", oldest }] }), release: vi.fn() };
  return { connect: async () => db } as unknown as Pool;
}

it("reports stale reads, relay outages, queue age and failed sessions", async () => {
  let unavailable = 0;
  const health = new Health(false, () => unavailable, true);
  const now = vi.spyOn(Date, "now").mockReturnValue(100000);
  await health.check(pool(), "test");
  expect(health.snapshot().ready).toBe(false);
  health.polled();
  expect(health.snapshot().ready).toBe(true);
  now.mockReturnValue(130000);
  expect(health.snapshot()).toMatchObject({ ready: false, relay: false, registry: true });
  health.polled();
  now.mockReturnValue(145000);
  expect(health.snapshot()).toMatchObject({ ready: false, relay: true, registry: false });
  await health.check(pool(300), "test");
  expect(health.snapshot()).toMatchObject({ ready: false, oldestSeconds: 300, pending: 1 });
  unavailable = 1;
  await health.check(pool(), "test");
  expect(health.snapshot().ready).toBe(false);
  unavailable = 0;
  health.failed();
  expect(health.snapshot()).toMatchObject({ ready: false, failures: 1 });
});

it("keeps both login methods locked and counts only authenticated worker polls", async () => {
  const key = "a".repeat(32);
  const indexKey = "b".repeat(32);
  vi.stubEnv("MB_CONNECTORS_INDEX_TOKEN", indexKey);
  const health = new Health(true, () => 0, true);
  await health.check(pool(), "test");
  const execute = vi.fn(async () => ({ locked: true }));
  const server = await listen({ execute }, key, 0, { execute } as unknown as ChatIndex, health);
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw Error("no port");
    const base = "http://127.0.0.1:" + address.port;
    const post = (route: string, token: string, body: unknown) =>
      fetch(base + "/internal/" + route, {
        method: "POST",
        headers: { authorization: "Bearer " + token },
        body: JSON.stringify(body),
      });
    const user = { tenant: "test", owner: "user:2", sid: "session" };
    for (const mode of ["account", "bot"]) {
      expect((await post("connectors", key, { ...user, command: { op: "begin", mode } })).status).toBe(403);
    }
    expect((await post("chat-index", key, { op: "pending" })).status).toBe(403);
    expect((await fetch(base + "/readyz")).status).toBe(503);
    expect(await (await post("chat-index", indexKey, { op: "pending", tenant: "test" })).json()).toEqual([]);
    expect((await fetch(base + "/readyz")).status).toBe(200);
    expect(await (await fetch(base + "/metrics")).text()).toContain("meridian_connectors_locked 1");
    expect(execute).not.toHaveBeenCalled();
    expect((await post("connectors", key, { ...user, command: { op: "list" } })).status).toBe(200);
    expect(execute).toHaveBeenCalledOnce();
  } finally {
    server.close();
  }
});
