import type { Redis } from "ioredis";
import { describe, expect, it, vi } from "vitest";
import { MemorySpaceActivityBus, RedisSpaceActivityBus, spaceActivityChannel } from "./space-activity.js";

describe("thread-read-state: SpaceActivityBus", () => {
  it("MemorySpaceActivityBus изолирует каналы по (tenant, spaceId) и снимает подписку", async () => {
    const bus = new MemorySpaceActivityBus();
    const seen: string[] = [];
    const off1 = bus.subscribe("acme", "spc_1", (e) => seen.push(`1:${e.type}:${e.threadId}`));
    const off2 = bus.subscribe("acme", "spc_2", (e) => seen.push(`2:${e.type}:${e.threadId}`));

    await bus.publish("acme", "spc_1", {
      type: "thread.activity",
      spaceId: "spc_1",
      threadId: "thr_1",
      seq: 1,
      messageId: "m-1",
      ts: "2026-12-11T10:00:00.000Z",
      author: { kind: "user", id: "user:1", name: "Alice" },
      preview: "hi",
      mentionedUserIds: [],
    });

    expect(seen).toEqual(["1:thread.activity:thr_1"]);
    off1();
    await bus.publish("acme", "spc_1", { type: "thread.deleted_activity", spaceId: "spc_1", threadId: "thr_1" });
    expect(seen).toEqual(["1:thread.activity:thr_1"]);
    off2();
  });

  it("RedisSpaceActivityBus делает subscribe/unsubscribe один раз по ref-count", async () => {
    let handler: ((ch: string, msg: string) => void) | undefined;
    const pub = { publish: vi.fn(async () => 1) } as unknown as Redis;
    const sub = {
      on: vi.fn((_ev: string, cb: (ch: string, msg: string) => void) => {
        handler = cb;
      }),
      off: vi.fn(),
      subscribe: vi.fn(async () => 1),
      unsubscribe: vi.fn(async () => 0),
      disconnect: vi.fn(),
    } as unknown as Redis;

    const bus = new RedisSpaceActivityBus(pub, sub);
    const a: unknown[] = [];
    const b: unknown[] = [];
    const offA = bus.subscribe("acme", "spc_1", (e) => a.push(e));
    const offB = bus.subscribe("acme", "spc_1", (e) => b.push(e));

    expect(sub.subscribe).toHaveBeenCalledTimes(1);
    expect(sub.subscribe).toHaveBeenCalledWith(spaceActivityChannel("acme", "spc_1"));

    const payload = {
      type: "thread.read_watermark",
      spaceId: "spc_1",
      threadId: "thr_1",
      readerUserId: "user:2",
      readerLastReadSeq: 5,
      maxReadSeq: 5,
      maxReadByUser: "user:2",
      secondReadSeq: 4,
    };
    handler?.(spaceActivityChannel("acme", "spc_1"), JSON.stringify(payload));
    expect(a).toEqual([payload]);
    expect(b).toEqual([payload]);

    offA();
    expect(sub.unsubscribe).not.toHaveBeenCalled();
    offB();
    expect(sub.unsubscribe).toHaveBeenCalledTimes(1);
  });
});
