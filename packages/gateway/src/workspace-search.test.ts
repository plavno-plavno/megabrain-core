import { describe, expect, it, vi } from "vitest";
import { ServerMessage, type ShownMessage } from "@megabrain/contracts";
import type { SessionTokenClaims, UserSpaceSummary } from "@megabrain/contracts/cortex";
import { MemoryWorkspaceSearchStore } from "@megabrain/stream";
import { ClientConnection, type ConnectionDeps } from "./connection.js";
import type { SpaceAccessPort } from "./space-access.js";
import { FakeRuntime } from "./testing.js";

function claimsFor(sub: string): SessionTokenClaims {
  return {
    tenant: "acme",
    sub,
    exp: Math.floor(Date.now() / 1000) + 3600,
    iat: Math.floor(Date.now() / 1000),
  } as unknown as SessionTokenClaims;
}

function makeDeps(opts?: {
  workspaceSearch?: MemoryWorkspaceSearchStore;
  userSpaces?: UserSpaceSummary[];
}) {
  const runtime = new FakeRuntime();
  const spaces = opts?.userSpaces ?? [
    { id: "spc_fin", title: "Финансы", slug: "finance-q4", description: "Бюджеты и квартальные отчёты", role: "owner", status: "active" },
    { id: "spc_sales", title: "Продажи", slug: "sales", description: "Контракты с поставщиками", role: "editor", status: "active" },
    { id: "spc_arch", title: "Архив Финансы", slug: "finance-old", description: "Старый бюджет", role: "owner", status: "archived" },
  ];
  const activeSpaces = spaces.filter((s) => s.status === "active");

  const spaceAccess: SpaceAccessPort = {
    async getMember(_tenant, spaceId, userId) {
      const sp = activeSpaces.find((s) => s.id === spaceId);
      if (!sp) return undefined;
      return { spaceId, userId, userName: "Alice", role: sp.role, spaceToken: "tok" };
    },
    async listActiveSpaces() {
      return activeSpaces;
    },
    async invalidate() {},
    async invalidateUserSpaces() {},
  };

  const deps = {
    runtime,
    spaceAccess,
    ...(opts?.workspaceSearch ? { workspaceSearch: opts.workspaceSearch } : {}),
    presence: { announce: async () => undefined, touch: async () => undefined, leave: async () => undefined, list: async () => [] },
    bridge: { pendingFor: async () => [] },
    subscribeDeviceCalls: async () => () => undefined,
    gatewayId: "gw-test",
  } as unknown as ConnectionDeps;

  return { deps, runtime, spaceAccess };
}

function connect(sub: string, deps: ConnectionDeps) {
  const sent: ServerMessage[] = [];
  let closed = false;
  const conn = new ClientConnection(
    {
      send: (m) => sent.push(m),
      close: () => {
        closed = true;
      },
    },
    claimsFor(sub),
    deps,
  );
  return { conn, sent, isClosed: () => closed };
}

describe("workspace-search: ClientConnection search.query и search.context", () => {
  it("возвращает unavailable при отсутствии workspaceSearch и invalid_message при невалидных параметрах без разрыва соединения", async () => {
    const { deps } = makeDeps({ workspaceSearch: undefined });
    const c = connect("user:42", deps);

    await c.conn.onMessage(JSON.stringify({ type: "search.query", requestId: "r-unavail", query: "бюджет" }));
    expect(c.sent.at(-1)).toMatchObject({ type: "error", code: "unavailable", ref: "r-unavail" });
    expect(c.isClosed()).toBe(false);

    await c.conn.onMessage(JSON.stringify({ type: "search.query", requestId: "r-empty", query: "   " }));
    expect(c.sent.at(-1)).toMatchObject({ type: "error", code: "invalid_message" });
    expect(c.isClosed()).toBe(false);

    await c.conn.onMessage(JSON.stringify({ type: "search.query", requestId: "r-limit", query: "ok", limit: 99 }));
    expect(c.sent.at(-1)).toMatchObject({ type: "error", code: "invalid_message" });
    expect(c.isClosed()).toBe(false);
  });

  it("сопоставляет активные Spaces в памяти (игнорируя архивные), объединяет с индексом, обогащает spaceTitle/spaceRole, поддерживает пагинацию и сужение spaceId", async () => {
    const store = new MemoryWorkspaceSearchStore();
    await store.upsertMany([
      {
        tenant: "acme",
        scope: "personal:user:42",
        entityType: "personal_message",
        entityId: "conv-1:0",
        conversationId: "conv-1",
        messageId: "0",
        messageSeq: 1,
        title: "Личный бюджет",
        body: "Сводный бюджет на Q4 по договору",
        updatedAt: "2026-12-11T10:00:00.000Z",
      },
      {
        tenant: "acme",
        scope: "shared:spc_fin",
        entityType: "file",
        entityId: "docs/budget-q4.xlsx",
        spaceId: "spc_fin",
        filePath: "docs/budget-q4.xlsx",
        mediaType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        title: "Бюджет Q4.xlsx",
        body: "Таблица бюджета и расходов",
        updatedAt: "2026-12-11T10:05:00.000Z",
      },
      {
        tenant: "acme",
        scope: "shared:spc_foreign",
        entityType: "file",
        entityId: "docs/secret-budget.md",
        spaceId: "spc_foreign",
        filePath: "docs/secret-budget.md",
        title: "Чужой бюджет",
        body: "Бюджет чужого пространства",
        updatedAt: "2026-12-11T10:10:00.000Z",
      },
      {
        tenant: "acme",
        scope: "shared:spc_arch",
        entityType: "thread_message",
        entityId: "thr_arch:1",
        spaceId: "spc_arch",
        threadId: "thr_arch",
        messageId: "m-arch",
        messageSeq: 1,
        title: "Архивный бюджет",
        body: "Бюджет архивного пространства",
      },
    ]);

    const { deps } = makeDeps({ workspaceSearch: store });
    const c = connect("user:42", deps);

    // 1. Global search merges active Space + personal chat + shared file, excludes foreign & archived.
    await c.conn.onMessage(JSON.stringify({ type: "search.query", requestId: "q-all", query: "бюджет", limit: 2, offset: 0 }));
    const r1 = c.sent.at(-1);
    expect(ServerMessage.safeParse(r1).success).toBe(true);
    expect(r1).toMatchObject({
      type: "search.results",
      requestId: "q-all",
      totalByCategory: { spaces: 1, chats: 1, threads: 0, files: 1 },
      hasMore: true,
    });
    if (r1?.type === "search.results") {
      expect(r1.hits).toHaveLength(2);
      expect(r1.hits.some((h) => h.spaceId === "spc_foreign" || h.spaceId === "spc_arch")).toBe(false);
    }

    // Second page (offset: 2, limit: 2) returns the 3rd hit and hasMore: false.
    await c.conn.onMessage(JSON.stringify({ type: "search.query", requestId: "q-p2", query: "бюджет", limit: 2, offset: 2 }));
    const r2 = c.sent.at(-1);
    expect(r2).toMatchObject({ type: "search.results", requestId: "q-p2", hasMore: false });
    if (r2?.type === "search.results") {
      expect(r2.hits).toHaveLength(1);
    }

    // Enriched spaceTitle/spaceRole on file hit.
    await c.conn.onMessage(JSON.stringify({ type: "search.query", requestId: "q-files", query: "бюджет", types: ["file"] }));
    const rFiles = c.sent.at(-1);
    if (rFiles?.type === "search.results") {
      expect(rFiles.hits).toHaveLength(1);
      expect(rFiles.hits[0]).toMatchObject({
        kind: "file",
        spaceId: "spc_fin",
        spaceTitle: "Финансы",
        spaceRole: "owner",
      });
    }

    // 2. types: ["space"] matches by slug in memory WITHOUT calling store.search.
    const spy = vi.spyOn(store, "search");
    await c.conn.onMessage(JSON.stringify({ type: "search.query", requestId: "q-space-only", query: "finance-q4", types: ["space"] }));
    expect(spy).not.toHaveBeenCalled();
    const rSpace = c.sent.at(-1);
    expect(rSpace).toMatchObject({
      type: "search.results",
      requestId: "q-space-only",
      totalByCategory: { spaces: 1, chats: 0, threads: 0, files: 0 },
      hits: [{ kind: "space", spaceId: "spc_fin", spaceRole: "owner" }],
      hasMore: false,
    });

    // 3. spaceId: "personal" returns ONLY personal scope, zero spaces.
    await c.conn.onMessage(JSON.stringify({ type: "search.query", requestId: "q-pers", query: "бюджет", spaceId: "personal" }));
    const rPers = c.sent.at(-1);
    expect(rPers).toMatchObject({
      type: "search.results",
      requestId: "q-pers",
      totalByCategory: { spaces: 0, chats: 1, threads: 0, files: 0 },
    });

    // 4. Foreign or archived spaceId returns empty results without leaking existence.
    for (const badSpace of ["spc_foreign", "spc_arch", "spc_missing"]) {
      await c.conn.onMessage(JSON.stringify({ type: "search.query", requestId: `q-${badSpace}`, query: "бюджет", spaceId: badSpace }));
      expect(c.sent.at(-1)).toEqual({
        type: "search.results",
        requestId: `q-${badSpace}`,
        query: "бюджет",
        totalByCategory: { spaces: 0, chats: 0, threads: 0, files: 0 },
        hits: [],
        hasMore: false,
      });
    }
  });

  it("threads.create индексирует тред, а threads.delete немедленно удаляет тред и его сообщения из индекса", async () => {
    const store = new MemoryWorkspaceSearchStore();
    const { deps } = makeDeps({ workspaceSearch: store });
    const c = connect("user:42", deps);

    await c.conn.onMessage(JSON.stringify({ type: "threads.create", requestId: "tc-1", spaceId: "spc_fin", title: "Аудит поставок" }));
    const created = c.sent.at(-1);
    expect(created?.type).toBe("thread.created");
    const threadId = created?.type === "thread.created" ? created.thread.id : "";

    await store.upsert({
      tenant: "acme",
      scope: "shared:spc_fin",
      entityType: "thread_message",
      entityId: `${threadId}:1`,
      spaceId: "spc_fin",
      threadId,
      messageId: "m-1",
      messageSeq: 1,
      title: "Аудит поставок",
      body: "Детали аудита поставок",
    });

    await c.conn.onMessage(JSON.stringify({ type: "search.query", requestId: "q-before-del", query: "аудит" }));
    expect(c.sent.at(-1)).toMatchObject({ type: "search.results", totalByCategory: { threads: 2 } });

    await c.conn.onMessage(JSON.stringify({ type: "threads.delete", requestId: "td-1", spaceId: "spc_fin", threadId }));
    expect(c.sent.at(-1)).toMatchObject({ type: "thread.deleted", requestId: "td-1", threadId });

    await c.conn.onMessage(JSON.stringify({ type: "search.query", requestId: "q-after-del", query: "аудит" }));
    expect(c.sent.at(-1)).toMatchObject({ type: "search.results", totalByCategory: { threads: 0 }, hits: [] });
  });

  it("search.context возвращает окно для личного чата и для треда >1000 сообщений с проверкой членства", async () => {
    const store = new MemoryWorkspaceSearchStore();
    const { deps, runtime } = makeDeps({ workspaceSearch: store });
    const c = connect("user:42", deps);

    // 1. Personal conversation context.
    const personalMsgs: ShownMessage[] = Array.from({ length: 10 }, (_, i) => ({
      role: i % 2 === 0 ? "user" : "assistant",
      id: String(i),
      text: `Реплика ${i}`,
    }));
    runtime.conversationResult = { conversationId: "conv-77", messages: personalMsgs };

    await c.conn.onMessage(
      JSON.stringify({ type: "search.context", requestId: "ctx-p1", scope: "personal", conversationId: "conv-77", messageId: "4", radius: 2 }),
    );
    const pRes = c.sent.at(-1);
    expect(ServerMessage.safeParse(pRes).success).toBe(true);
    expect(pRes).toMatchObject({
      type: "search.context.result",
      requestId: "ctx-p1",
      scope: "personal",
      conversationId: "conv-77",
      focusMessageId: "4",
      hasOlder: true,
      hasNewer: true,
    });
    if (pRes?.type === "search.context.result") {
      expect(pRes.messages.map((m) => m.id)).toEqual(["2", "3", "4", "5", "6"]);
    }

    // 2. Space thread with 1200 messages — jump to early message #15 (beyond last 1000 cap!).
    const threadMsgs: ShownMessage[] = Array.from({ length: 1200 }, (_, i) => ({
      role: i % 2 === 0 ? "user" : "assistant",
      id: `m-${i + 1}`,
      text: `Сообщение ${i + 1}`,
      seq: i + 1,
    }));
    runtime.spaceSnapshots.set("spc_fin/thr_huge", {
      ready: true,
      archived: false,
      spaceId: "spc_fin",
      threadId: "thr_huge",
      title: "Огромный тред",
      updatedAt: "2026-12-11T12:00:00.000Z",
      messageCount: 1200,
      messages: threadMsgs,
      activeRuns: [],
    });

    await c.conn.onMessage(
      JSON.stringify({ type: "search.context", requestId: "ctx-s1", scope: "space", spaceId: "spc_fin", threadId: "thr_huge", messageId: "m-15", radius: 3 }),
    );
    const sRes = c.sent.at(-1);
    expect(ServerMessage.safeParse(sRes).success).toBe(true);
    expect(sRes).toMatchObject({
      type: "search.context.result",
      requestId: "ctx-s1",
      scope: "space",
      spaceId: "spc_fin",
      threadId: "thr_huge",
      focusMessageId: "m-15",
      hasOlder: true,
      hasNewer: true,
    });
    if (sRes?.type === "search.context.result") {
      expect(sRes.messages.map((m) => m.id)).toEqual(["m-12", "m-13", "m-14", "m-15", "m-16", "m-17", "m-18"]);
    }

    // 3. Foreign space -> forbidden.
    await c.conn.onMessage(
      JSON.stringify({ type: "search.context", requestId: "ctx-forb", scope: "space", spaceId: "spc_foreign", threadId: "thr_1", messageId: "m-1" }),
    );
    expect(c.sent.at(-1)).toMatchObject({ type: "error", code: "forbidden", ref: "ctx-forb" });

    // 4. Missing message -> not_found.
    await c.conn.onMessage(
      JSON.stringify({ type: "search.context", requestId: "ctx-nf", scope: "space", spaceId: "spc_fin", threadId: "thr_huge", messageId: "m-99999" }),
    );
    expect(c.sent.at(-1)).toMatchObject({ type: "error", code: "not_found", ref: "ctx-nf" });
  });
});
