import { describe, expect, it, vi } from "vitest";
import type { ServerMessage } from "@megabrain/contracts";
import type { SessionTokenClaims } from "@megabrain/contracts/cortex";
import { MemorySpaceActivityBus, MemoryThreadStateStore } from "@megabrain/stream";
import { ClientConnection, type ConnectionDeps } from "./connection.js";
import type { SpaceAccessPort } from "./space-access.js";
import { FakeRuntime } from "./testing.js";

function claimsFor(sub: string, deviceId?: string): SessionTokenClaims {
  return {
    tenant: "acme",
    sub,
    ...(deviceId ? { device_id: deviceId } : {}),
    exp: Math.floor(Date.now() / 1000) + 3600,
  } as unknown as SessionTokenClaims;
}

function makeDeps(overrides: Partial<ConnectionDeps> = {}) {
  const runtime = new FakeRuntime();
  const threadState = new MemoryThreadStateStore();
  const spaceActivity = new MemorySpaceActivityBus();
  const members = new Map<string, "owner" | "editor" | "viewer">([
    ["spc_1:user:1", "owner"],
    ["spc_1:user:2", "editor"],
  ]);
  const spaceAccess: SpaceAccessPort = {
    async getMember(_tenant, spaceId, userId) {
      const role = members.get(`${spaceId}:${userId}`);
      return role ? { role, userName: userId === "user:1" ? "Alice" : "Bob", spaceToken: `tok-${userId}` } : null;
    },
    async invalidate() {},
  };
  const deps = {
    runtime,
    threadState,
    spaceActivity,
    spaceAccess,
    listUserSpaces: async () => ["spc_1"],
    presence: {
      announce: async () => undefined,
      touch: async () => undefined,
      leave: async () => undefined,
      list: async () => [],
    },
    bridge: { pendingFor: async () => [] },
    subscribeDeviceCalls: async () => () => undefined,
    gatewayId: "gw-test",
    ...overrides,
  } as unknown as ConnectionDeps;

  return { deps, runtime, threadState, spaceActivity, members };
}

function connectUser(sub: string, deps: ConnectionDeps, deviceId?: string) {
  const sent: ServerMessage[] = [];
  const conn = new ClientConnection({ send: (m) => sent.push(m), close: () => undefined }, claimsFor(sub, deviceId), deps);
  return { conn, sent };
}

describe("thread-read-state: Gateway notifications, counters & Top-2 Watermark", () => {
  it("обрабатывает spaces.unread.sync, быстрый threads.list и ленивый backfill из runtime", async () => {
    const { deps, runtime, threadState } = makeDeps();
    runtime.spaceThreads.set("spc_1", [
      { id: "thr_legacy", spaceId: "spc_1", title: "Старый тред", updatedAt: "2026-12-10T09:00:00.000Z", messageCount: 4 },
    ]);

    const bob = connectUser("user:2", deps);
    // Initially thread_index is empty -> pulls thr_legacy into threadState and returns unreadCount=4
    await bob.conn.onMessage(JSON.stringify({ type: "threads.list", requestId: "t1", spaceId: "spc_1" }));
    const listing = bob.sent.find((m) => m.type === "threads.listing");
    expect(listing).toMatchObject({
      type: "threads.listing",
      requestId: "t1",
      spaceId: "spc_1",
      threads: [{ id: "thr_legacy", unreadCount: 4, latestSeq: 4, notifyMode: "all" }],
    });

    // Subsequent threads.list reads from threadState without calling runtime.listSpaceThreads
    const spy = vi.spyOn(runtime, "listSpaceThreads");
    await bob.conn.onMessage(JSON.stringify({ type: "threads.list", requestId: "t2", spaceId: "spc_1" }));
    expect(spy).not.toHaveBeenCalled();

    // New message from Alice + @user:2 mention
    await threadState.recordMessage({
      tenant: "acme",
      spaceId: "spc_1",
      threadId: "thr_legacy",
      seq: 5,
      messageId: "m-5",
      ts: "2026-12-11T10:00:00.000Z",
      author: { kind: "user", id: "user:1", name: "Alice" },
      preview: "@user:2 посмотри",
      mentionedUserIds: ["user:2"],
      autoReadUserId: "user:1",
    });

    await bob.conn.onMessage(JSON.stringify({ type: "spaces.unread.sync", requestId: "u1" }));
    expect(bob.sent.at(-1)).toEqual({
      type: "spaces.unread.snapshot",
      requestId: "u1",
      spaces: [{ spaceId: "spc_1", unreadCount: 5, unreadMentions: 1, latestMsgAt: "2026-12-11T10:00:00.000Z" }],
    });
    await bob.conn.dispose();
  });

  it("рассылает thread.read_watermark на второе устройство и автору при thread.mark_read, поддерживает readers и notify_mode", async () => {
    const { deps, threadState, spaceActivity, members } = makeDeps();
    const alice = connectUser("user:1", deps, "dev-a");
    const bob1 = connectUser("user:2", deps, "dev-b1");
    const bob2 = connectUser("user:2", deps, "dev-b2");

    await alice.conn.onMessage(JSON.stringify({ type: "spaces.unread.sync", requestId: "a0" }));
    await bob1.conn.onMessage(JSON.stringify({ type: "spaces.unread.sync", requestId: "b10" }));
    await bob2.conn.onMessage(JSON.stringify({ type: "spaces.unread.sync", requestId: "b20" }));

    await threadState.recordMessage({
      tenant: "acme",
      spaceId: "spc_1",
      threadId: "thr_1",
      title: "Финансы",
      seq: 1,
      messageId: "m-1",
      ts: "2026-12-11T10:00:00.000Z",
      author: { kind: "user", id: "user:1", name: "Alice" },
      preview: "Счёт выставлен",
      autoReadUserId: "user:1",
    });
    await spaceActivity.publish("acme", "spc_1", {
      type: "thread.activity",
      spaceId: "spc_1",
      threadId: "thr_1",
      seq: 1,
      messageId: "m-1",
      ts: "2026-12-11T10:00:00.000Z",
      author: { kind: "user", id: "user:1", name: "Alice" },
      preview: "Счёт выставлен",
      mentionedUserIds: [],
    });

    expect(bob1.sent.some((m) => m.type === "thread.activity" && m.seq === 1)).toBe(true);
    expect(bob2.sent.some((m) => m.type === "thread.activity" && m.seq === 1)).toBe(true);

    // Bob on device 1 reads seq=1
    await bob1.conn.onMessage(JSON.stringify({ type: "thread.mark_read", requestId: "r1", spaceId: "spc_1", threadId: "thr_1", seq: 1 }));

    const expectedWatermark = {
      type: "thread.read_watermark",
      spaceId: "spc_1",
      threadId: "thr_1",
      readerUserId: "user:2",
      readerLastReadSeq: 1,
      maxReadSeq: 1,
      maxReadByUser: "user:1",
      secondReadSeq: 1,
    };
    expect(alice.sent.at(-1)).toEqual(expectedWatermark);
    expect(bob1.sent.at(-1)).toEqual(expectedWatermark);
    expect(bob2.sent.at(-1)).toEqual(expectedWatermark);

    // Query readers for seq=1
    await alice.conn.onMessage(JSON.stringify({ type: "thread.readers", requestId: "rd1", spaceId: "spc_1", threadId: "thr_1", seq: 1 }));
    const readersMsg = alice.sent.at(-1);
    expect(readersMsg?.type).toBe("thread.readers.result");
    if (readersMsg?.type === "thread.readers.result") {
      expect(readersMsg.readers.map((r) => r.userId).sort()).toEqual(["user:1", "user:2"]);
    }

    // Check notify_mode -> muted zeroes the Space counter for regular messages
    await bob1.conn.onMessage(JSON.stringify({ type: "thread.notify_mode", requestId: "nm1", spaceId: "spc_1", threadId: "thr_1", mode: "muted" }));
    expect(bob1.sent.at(-1)).toEqual({ type: "thread.notify_mode.updated", requestId: "nm1", spaceId: "spc_1", threadId: "thr_1", mode: "muted" });

    // Revoking permissions disables the SpaceActivity subscription
    members.delete("spc_1:user:2");
    await bob1.conn.revokeSpace("spc_1", "removed");
    const countBefore = bob1.sent.length;
    await spaceActivity.publish("acme", "spc_1", {
      type: "thread.activity",
      spaceId: "spc_1",
      threadId: "thr_1",
      seq: 2,
      messageId: "m-2",
      ts: "2026-12-11T10:05:00.000Z",
      author: { kind: "user", id: "user:1", name: "Alice" },
      preview: "Скрыто",
      mentionedUserIds: [],
    });
    expect(bob1.sent.length).toBe(countBefore);

    await alice.conn.dispose();
    await bob1.conn.dispose();
    await bob2.conn.dispose();
  });

  it("нормализует отсутствующие seq у старых сообщений при threads.read и сохраняет существующие seq", async () => {
    const { deps, runtime } = makeDeps();
    runtime.spaceSnapshots.set("spc_1/thr_legacy", {
      ready: true,
      archived: false,
      spaceId: "spc_1",
      threadId: "thr_legacy",
      title: "Старый тред",
      updatedAt: "2026-12-10T09:00:00.000Z",
      messageCount: 3,
      messages: [
        { role: "user", id: "m1", text: "Один" },
        { role: "assistant", id: "m2", text: "Два" },
        { role: "user", id: "m3", text: "Три", seq: 7 },
      ],
      activeRuns: [],
    });

    const bob = connectUser("user:2", deps);
    await bob.conn.onMessage(JSON.stringify({ type: "threads.read", requestId: "tr1", spaceId: "spc_1", threadId: "thr_legacy" }));
    const transcript = bob.sent.find((m) => m.type === "thread.transcript");
    expect(transcript?.type).toBe("thread.transcript");
    if (transcript?.type === "thread.transcript") {
      expect(transcript.messages.map((m) => m.seq)).toEqual([1, 2, 7]);
    }
    await bob.conn.dispose();
  });
});
