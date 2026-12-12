import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MemoryWorkspaceSearchStore, SPACE_REVOKED_CHANNEL, type SpaceRevocationMessage } from "@megabrain/stream";
import { followDeviceRevocations } from "./revocation-feed.js";
import { FakeRuntime, startTestGateway, type TestGateway } from "./testing.js";

describe("workspace-search: шлюз + Redis кеш mb:user-spaces и мгновенный отзыв прав", () => {
  let t: TestGateway;
  let search: MemoryWorkspaceSearchStore;
  let stopRevocations: () => Promise<void>;
  let sub: ReturnType<TestGateway["redis"]["duplicate"]>;

  beforeAll(async () => {
    search = new MemoryWorkspaceSearchStore();
    t = await startTestGateway(
      new FakeRuntime(),
      (cfg) => {
        cfg.spaces.spc_alpha = {
          title: "Альфа Проект",
          slug: "alpha-ops",
          description: "Закупки и контракты Альфа",
          status: "active",
          quotaBytes: 10_000_000,
          members: { "user:42": "owner", "user:7": "editor" },
          agents: [],
          connections: [],
        };
        cfg.spaces.spc_beta = {
          title: "Бета Архив",
          slug: "beta-ops",
          description: "Закупки Бета",
          status: "active",
          quotaBytes: 10_000_000,
          members: { "user:42": "owner", "user:7": "editor" },
          agents: [],
          connections: [],
        };
      },
      { workspaceSearch: search },
    );

    sub = t.redis.duplicate();
    stopRevocations = await followDeviceRevocations(t.gateway, sub);

    await search.upsertMany([
      {
        tenant: "acme",
        scope: "shared:spc_alpha",
        entityType: "file",
        entityId: "docs/alpha.md",
        spaceId: "spc_alpha",
        filePath: "docs/alpha.md",
        title: "Закупки Альфа",
        body: "Ключевой контракт альфа",
      },
      {
        tenant: "acme",
        scope: "shared:spc_beta",
        entityType: "file",
        entityId: "docs/beta.md",
        spaceId: "spc_beta",
        filePath: "docs/beta.md",
        title: "Закупки Бета",
        body: "Ключевой контракт бета",
      },
    ]);
  });

  afterAll(async () => {
    await stopRevocations?.();
    sub?.disconnect();
    await t?.close();
  });

  it("мгновенно удаляет результаты после space.member_removed, space.archived и закрывает WS при user_disabled", async () => {
    const c7 = await t.connect(await t.sessionToken("user:7"));
    const c42 = await t.connect(await t.sessionToken("user:42"));

    // Warm Redis cache for user:7 -> sees both spc_alpha and spc_beta.
    c7.send({ type: "search.query", requestId: "s-init", query: "Закупки" });
    const initRes = await c7.waitFor((m) => m.type === "search.results" && m.requestId === "s-init");
    if (initRes.type === "search.results") {
      expect(initRes.hits.some((h) => h.spaceId === "spc_alpha")).toBe(true);
      expect(initRes.hits.some((h) => h.spaceId === "spc_beta")).toBe(true);
    }

    // 1. Remove user:7 from spc_alpha in stub + publish member_removed on mb:space-revoked.
    delete t.stub.config.spaces.spc_alpha!.members["user:7"];
    const removedMsg: SpaceRevocationMessage = { kind: "member_removed", tenant: "acme", spaceId: "spc_alpha", userId: "user:7" };
    await t.redis.publish(SPACE_REVOKED_CHANNEL, JSON.stringify(removedMsg));
    await new Promise((r) => setTimeout(r, 100));

    c7.send({ type: "search.query", requestId: "s-after-remove", query: "Закупки" });
    const afterRemove = await c7.waitFor((m) => m.type === "search.results" && m.requestId === "s-after-remove");
    if (afterRemove.type === "search.results") {
      expect(afterRemove.hits.some((h) => h.spaceId === "spc_alpha")).toBe(false);
      expect(afterRemove.hits.some((h) => h.spaceId === "spc_beta")).toBe(true);
    }

    // 2. Archive spc_beta -> invalidates cache for ALL tenant users (both user:7 and user:42).
    t.stub.config.spaces.spc_beta!.status = "archived";
    const archivedMsg: SpaceRevocationMessage = { kind: "archived", tenant: "acme", spaceId: "spc_beta" };
    await t.redis.publish(SPACE_REVOKED_CHANNEL, JSON.stringify(archivedMsg));
    await new Promise((r) => setTimeout(r, 100));

    c42.send({ type: "search.query", requestId: "s-after-arch", query: "Бета" });
    const afterArch = await c42.waitFor((m) => m.type === "search.results" && m.requestId === "s-after-arch");
    if (afterArch.type === "search.results") {
      expect(afterArch.hits).toHaveLength(0);
      expect(afterArch.totalByCategory).toEqual({ spaces: 0, chats: 0, threads: 0, files: 0 });
    }

    // 3. user_disabled -> invalidates user-spaces cache and closes user:7 WS with 4403 + forbidden error.
    const closedPromise = new Promise<number>((resolve) => {
      c7.ws.once("close", (code) => resolve(code));
    });
    const disabledMsg: SpaceRevocationMessage = { kind: "user_disabled", tenant: "acme", spaceId: "*", userId: "user:7" };
    await t.redis.publish(SPACE_REVOKED_CHANNEL, JSON.stringify(disabledMsg));

    const closeCode = await closedPromise;
    expect(closeCode).toBe(4403);
    expect(c7.received.some((m) => m.type === "error" && m.code === "forbidden")).toBe(true);
    // user:42 connection stays open.
    expect(c42.ws.readyState).toBe(c42.ws.OPEN);
  });
});
