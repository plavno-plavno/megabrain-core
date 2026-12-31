import { describe, expect, it, vi } from "vitest";
import { StreamEvent } from "@megabrain/contracts";
import { StreamHub } from "./hub.js";
import { compareCursor, compareParsedCursor, parseCursor, RedisStreamPort } from "./redis-stream.js";

function createFakePort() {
  let pendingXread:
    | ((result: [string, [string, string[]][]][] | null) => void)
    | null = null;
  const queuedXreadResults: Array<[string, [string, string[]][]][] | null> = [];
  const xreadCalls: Array<unknown[]> = [];
  let closed = false;

  const reader = {
    xread: vi.fn((...args: unknown[]) => {
      xreadCalls.push(args);
      if (closed) return Promise.reject(new Error("disconnected"));
      if (queuedXreadResults.length > 0) {
        return Promise.resolve(queuedXreadResults.shift()!);
      }
      return new Promise<[string, [string, string[]][]][] | null>((resolve) => {
        pendingXread = resolve;
      });
    }),
    disconnect: vi.fn(() => {
      closed = true;
      if (pendingXread) {
        const resolve = pendingXread;
        pendingXread = null;
        resolve(null);
      }
    }),
  };

  const port = {
    redis: { duplicate: () => reader, multi: () => ({
      xadd() { return this; }, expire() { return this; }, exec: async () => []
    }) },
    key: (streamKey: string) => `mb:stream:${streamKey}`,
    readAfter: vi.fn(async () => ({ stale: false as const, records: [] as const })),
    lastCursor: vi.fn(async () => undefined),
  } as unknown as RedisStreamPort;

  const emitXread = (result: [string, [string, string[]][]][] | null) => {
    if (pendingXread) {
      const resolve = pendingXread;
      pendingXread = null;
      resolve(result);
    } else {
      queuedXreadResults.push(result);
    }
  };

  return { port, reader, xreadCalls, emitXread };
}

it("keeps the empty read boundary when a publish races the first subscription", async () => {
  const { port, xreadCalls, emitXread } = createFakePort();
  vi.mocked(port.lastCursor).mockResolvedValue("100-1");
  const hub = new StreamHub(port);
  const seen: string[] = [];
  try {
    await hub.subscribe("empty", undefined, (e) => seen.push(e.cursor));
    await expect.poll(() => xreadCalls.length).toBe(1);
    expect(port.lastCursor).not.toHaveBeenCalled();
    emitXread([["mb:stream:empty", [["100-1", ["e", JSON.stringify({ type: "assistant.delta", responseId: "r", text: "hi" })]]]]]);
    await expect.poll(() => seen).toEqual(["100-1"]);
  } finally {
    await hub.close();
  }
});

describe("parseCursor / compareCursor", () => {
  it("сравнивает стандартные курсоры [ms, seq] без аллокации BigInt и корректно обрабатывает длинные ID", () => {
    expect(parseCursor("1734470000123-42")).toEqual([1734470000123, 42]);
    expect(compareParsedCursor(parseCursor("100-1"), parseCursor("100-2"))).toBe(-1);
    expect(compareParsedCursor(parseCursor("100-2"), parseCursor("100-2"))).toBe(0);
    expect(compareParsedCursor(parseCursor("101-0"), parseCursor("100-999"))).toBe(1);

    const bigIntSpy = vi.spyOn(globalThis, "BigInt");
    try {
      expect(compareCursor("1734470000123-0", "1734470000123-1")).toBe(-1);
      expect(compareCursor("1734470000124-0", "1734470000123-99")).toBe(1);
      expect(compareCursor("1734470000123-5", "1734470000123-5")).toBe(0);
      expect(bigIntSpy).not.toHaveBeenCalled();
    } finally {
      bigIntSpy.mockRestore();
    }

    // Fallback for >15-digit synthetic IDs
    expect(compareCursor("99999999999999999999-0", "99999999999999999999-1")).toBe(-1);
  });
});

describe("StreamHub O(1) indexing by streamKey", () => {
  it("доставляет события целевому подписчику среди 500 стримов без обхода остальных и очищает пустые бакеты", async () => {
    const { port, xreadCalls, emitXread } = createFakePort();
    const hub = new StreamHub(port, 50);

    try {
      const receivedByIndex = new Map<number, StreamEvent[]>();
      const unsubs: Array<() => void> = [];

      for (let i = 0; i < 500; i += 1) {
        const list: StreamEvent[] = [];
        receivedByIndex.set(i, list);
        const sub = await hub.subscribe(`stream-${i}`, "1000-0", (ev) => list.push(ev));
        expect(sub.stale).toBe(false);
        if (!sub.stale) unsubs.push(sub.unsubscribe);
      }
      expect(hub.size).toBe(500);
      expect(hub.streamCount).toBe(500);

      // Spy on Set iteration of an unrelated bucket via private byKey Map to prove O(1) dispatch
      const byKey = (hub as unknown as { byKey: Map<string, Set<unknown>> }).byKey;
      const unrelatedBucket = byKey.get("stream-1")!;
      const unrelatedIterSpy = vi.spyOn(unrelatedBucket, Symbol.iterator);
      const targetBucket = byKey.get("stream-250")!;
      const targetIterSpy = vi.spyOn(targetBucket, Symbol.iterator);

      // Wait until hub enters xread
      const waitForXread = async (expectedCount: number) => {
        const deadline = Date.now() + 2_000;
        while (xreadCalls.length < expectedCount && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 10));
        }
      };
      await waitForXread(1);
      unrelatedIterSpy.mockClear();
      targetIterSpy.mockClear();

      // Emit two events for stream-250 (one older/duplicate cursor 1000-0, one fresh 1000-1, one 1000-2)
      emitXread([
        [
          "mb:stream:stream-250",
          [
            ["1000-0", ["e", JSON.stringify({ type: "assistant.delta", responseId: "r1", text: "dup" })]],
            ["1000-1", ["e", JSON.stringify({ type: "assistant.delta", responseId: "r1", text: "hello" })]],
            ["1000-2", ["e", JSON.stringify({ type: "assistant.delta", responseId: "r1", text: " world" })]],
          ],
        ],
      ]);

      await waitForXread(2);
      expect(receivedByIndex.get(250)?.map((e) => (e.type === "assistant.delta" ? e.text : ""))).toEqual(["hello", " world"]);
      expect(receivedByIndex.get(250)?.map((e) => e.cursor)).toEqual(["1000-1", "1000-2"]);
      // Unrelated bucket was NOT touched during dispatch of the 3 items (only once during next XREAD header build)
      expect(unrelatedIterSpy.mock.calls.length).toBeLessThanOrEqual(1);
      // Target bucket was iterated for the 3 dispatched items (+ 1 header build)
      expect(targetIterSpy.mock.calls.length).toBeGreaterThanOrEqual(3);

      // Unsubscribe all 500 (including double-unsubscribe idempotency) -> all buckets removed
      unsubs[250]!();
      unsubs[250]!();
      expect(hub.size).toBe(499);
      expect(hub.streamCount).toBe(499);
      expect(byKey.has("stream-250")).toBe(false);

      for (const u of unsubs) u();
      expect(hub.size).toBe(0);
      expect(hub.streamCount).toBe(0);
    } finally {
      await hub.close();
    }
  });

  it("использует минимальный курсор среди нескольких подписчиков одного стрима и соблюдает монотонность", async () => {
    const { port, xreadCalls, emitXread } = createFakePort();
    const hub = new StreamHub(port, 50);

    try {
      const gotSlow: string[] = [];
      const gotFast: string[] = [];
      const s1 = await hub.subscribe("shared", "2000-1", (e) => gotSlow.push(e.cursor));
      const s2 = await hub.subscribe("shared", "2000-5", (e) => gotFast.push(e.cursor));
      expect(hub.size).toBe(2);
      expect(hub.streamCount).toBe(1);

      const deadline = Date.now() + 2_000;
      while (xreadCalls.length < 1 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 10));
      }
      // XREAD must request from the minimum cursor ("2000-1")
      expect(xreadCalls[0]).toContain("mb:stream:shared");
      expect(xreadCalls[0]).toContain("2000-1");

      emitXread([
        [
          "mb:stream:shared",
          [
            ["2000-2", ["e", JSON.stringify({ type: "assistant.delta", responseId: "r1", text: "mid" })]],
            ["2000-6", ["e", JSON.stringify({ type: "assistant.delta", responseId: "r1", text: "new" })]],
          ],
        ],
      ]);

      const deadline2 = Date.now() + 2_000;
      while ((gotSlow.length < 2 || gotFast.length < 1) && Date.now() < deadline2) {
        await new Promise((r) => setTimeout(r, 10));
      }
      expect(gotSlow).toEqual(["2000-2", "2000-6"]);
      expect(gotFast).toEqual(["2000-6"]);

      if (!s1.stale) s1.unsubscribe();
      expect(hub.size).toBe(1);
      expect(hub.streamCount).toBe(1);
      if (!s2.stale) s2.unsubscribe();
      expect(hub.size).toBe(0);
      expect(hub.streamCount).toBe(0);
    } finally {
      await hub.close();
    }
  });
});

describe("RedisStreamPort.publishFast", () => {
  it("пропускает StreamEvent.parse и не вызывает MULTI/EXPIRE на каждом чанке", async () => {
    const multiCalls: number[] = [];
    const xaddCalls: unknown[][] = [];
    let seq = 1;
    const fakeRedis = Object.assign(Object.create(null), {
      multi: vi.fn(() => {
        multiCalls.push(1);
        const id = `5000-${seq++}`;
        const chain = {
          xadd: vi.fn(() => chain),
          expire: vi.fn(() => chain),
          exec: vi.fn(async () => [[null, id], [null, 1]]),
        };
        return chain;
      }),
      xadd: vi.fn(async (...args: unknown[]) => {
        xaddCalls.push(args);
        return `5000-${seq++}`;
      }),
      quit: vi.fn(async () => "OK"),
    });
    // Construct with owned=false by passing fakeRedis after instanceof check bypass: set prototype
    const { Redis } = await import("ioredis");
    Object.setPrototypeOf(fakeRedis, Redis.prototype);

    const port = new RedisStreamPort({ redis: fakeRedis, keyPrefix: "mb:test:", retentionSec: 3600 });
    const parseSpy = vi.spyOn(StreamEvent, "parse");
    try {
      const e1 = await port.publishFast("k1", { type: "assistant.delta", responseId: "r1", text: "a" });
      const e2 = await port.publishFast("k1", { type: "assistant.delta", responseId: "r1", text: "b" });
      const e3 = await port.publishFast("k1", { type: "assistant.delta", responseId: "r1", text: "c" });
      expect([e1.cursor, e2.cursor, e3.cursor]).toEqual(["5000-1", "5000-2", "5000-3"]);
      // First write refreshes TTL via multi, subsequent 2 writes use plain xadd without EXPIRE
      expect(multiCalls).toHaveLength(1);
      expect(xaddCalls).toHaveLength(2);
      expect(parseSpy).not.toHaveBeenCalled();
    } finally {
      parseSpy.mockRestore();
    }
  });
});
