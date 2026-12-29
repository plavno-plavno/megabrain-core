import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { compareCursor, RedisStreamPort } from "./redis-stream.js";
import { StreamHub } from "./hub.js";

const redisUrl = process.env.MB_REDIS_URL ?? "redis://127.0.0.1:16379";

describe("client-gateway: Стрим ответа ассистента", () => {
  let port: RedisStreamPort;
  const keyPrefix = `test:${randomUUID()}:`;

  beforeAll(() => {
    port = new RedisStreamPort({ redis: redisUrl, keyPrefix });
  });

  afterAll(async () => {
    await port.close();
  });

  it("публикация дельт и сообщения возвращает события с монотонными курсорами", async () => {
    const k = "harness/acme/user:42";
    const e1 = await port.publish(k, { type: "assistant.delta", responseId: "r1", text: "a" });
    const e2 = await port.publish(k, { type: "assistant.delta", responseId: "r1", text: "b" });
    const e3 = await port.publish(k, { type: "assistant.delta", responseId: "r1", text: "c" });
    const e4 = await port.publish(k, { type: "assistant.message", responseId: "r1", text: "abc" });

    for (const e of [e1, e2, e3, e4]) {
      expect(e.cursor).toBeDefined();
      expect(typeof e.cursor).toBe("string");
      expect(e.cursor.length).toBeGreaterThan(0);
    }
    expect(compareCursor(e1.cursor, e2.cursor)).toBeLessThan(0);
    expect(compareCursor(e2.cursor, e3.cursor)).toBeLessThan(0);
    expect(compareCursor(e3.cursor, e4.cursor)).toBeLessThan(0);

    const res = await port.readAfter(k, undefined);
    expect(res.stale).toBe(false);
    expect(res.records).toHaveLength(4);
    expect(res.records[0].cursor).toBe(e1.cursor);
    expect(res.records[1].cursor).toBe(e2.cursor);
    expect(res.records[2].cursor).toBe(e3.cursor);
    expect(res.records[3].cursor).toBe(e4.cursor);
    expect(res.records[0].event.type).toBe("assistant.delta");
    expect(res.records[3].event.type).toBe("assistant.message");
  });
});

describe("client-gateway: Переподключение с курсором", () => {
  let port: RedisStreamPort;
  const keyPrefix = `test:${randomUUID()}:`;

  beforeAll(() => {
    port = new RedisStreamPort({ redis: redisUrl, keyPrefix });
  });

  afterAll(async () => {
    await port.close();
  });

  it("readAfter с курсором второго события возвращает только последующие без дубликатов", async () => {
    const k = "harness/acme/user:42";
    const events = [] as Array<{ cursor: string; event: unknown }>;
    for (let i = 1; i <= 5; i++) {
      const e = await port.publish(k, { type: "assistant.delta", responseId: "r1", text: `d${i}` });
      events.push({ cursor: e.cursor, event: e });
    }

    const res = await port.readAfter(k, events[1].cursor);
    expect(res.stale).toBe(false);
    expect(res.records).toHaveLength(3);
    expect(res.records[0].cursor).toBe(events[2].cursor);
    expect(res.records[1].cursor).toBe(events[3].cursor);
    expect(res.records[2].cursor).toBe(events[4].cursor);

    const last = await port.readAfter(k, events[4].cursor);
    expect(last.stale).toBe(false);
    expect(last.records).toHaveLength(0);
  });
});

describe("client-gateway: Курсор за пределами хранимого потока", () => {
  let port: RedisStreamPort;
  const keyPrefix = `test:${randomUUID()}:`;

  beforeAll(() => {
    port = new RedisStreamPort({ redis: redisUrl, keyPrefix, maxLength: 5 });
  });

  afterAll(async () => {
    await port.close();
  });

  it("обрезка делает старый курсор устаревшим, а свежий — нет", async () => {
    const k = "harness/acme/user:42";
    const cursors: string[] = [];
    for (let i = 1; i <= 10; i++) {
      const e = await port.publish(k, { type: "assistant.delta", responseId: "r1", text: `x${i}` });
      cursors.push(e.cursor);
    }
    // MAXLEN ~ is approximate; trim explicitly to a small count so the first entries are removed.
    await port.redis.xtrim(port.key(k), "MAXLEN", "2");

    const staleRes = await port.readAfter(k, cursors[0]);
    // BUG? readAfter relies on XINFO STREAM max-deleted-entry-id (Redis 7+); if the local stand is <7 or the field is absent, stale detection fails.
    expect(staleRes.stale).toBe(true);
    expect(staleRes.records).toHaveLength(0);

    const freshRes = await port.readAfter(k, cursors[8]);
    expect(freshRes.stale).toBe(false);
    expect(freshRes.records).toHaveLength(1);
  });

  it("неизвестный ключ с курсором '1-0' даёт stale", async () => {
    const k = `unknown-${randomUUID()}`;
    const res = await port.readAfter(k, "1-0");
    expect(res.stale).toBe(true);
    expect(res.records).toHaveLength(0);
  });

  it("некорректный курсор 'abc' даёт stale", async () => {
    const k = `unknown-${randomUUID()}`;
    const res = await port.readAfter(k, "abc");
    expect(res.stale).toBe(true);
    expect(res.records).toHaveLength(0);
  });

  it("пустой/неизвестный ключ без курсора даёт пустой результат со stale=false", async () => {
    const k = `empty-${randomUUID()}`;
    const res = await port.readAfter(k, undefined);
    expect(res.stale).toBe(false);
    expect(res.records).toHaveLength(0);
  });
});

describe("client-gateway: Два устройства", () => {
  let port: RedisStreamPort;
  let hub: StreamHub | null;
  const keyPrefix = `test:${randomUUID()}:`;

  beforeAll(() => {
    port = new RedisStreamPort({ redis: redisUrl, keyPrefix });
    hub = new StreamHub(port, 200);
  });

  afterEach(async () => {
    if (hub) {
      await hub.close();
      hub = null;
    }
  });

  afterAll(async () => {
    await port.close();
  });

  it("оба подписчика получают одинаковые события в порядке", async () => {
    const k = "harness/acme/user:42";
    const last = await port.lastCursor(k);

    const got1: string[] = [];
    const got2: string[] = [];
    const sub1 = await hub!.subscribe(k, last, (e) => got1.push(e.text));
    const sub2 = await hub!.subscribe(k, last, (e) => got2.push(e.text));
    expect(sub1.stale).toBe(false);
    expect(sub2.stale).toBe(false);

    await port.publish(k, { type: "assistant.delta", responseId: "r1", text: "one" });
    await port.publish(k, { type: "assistant.delta", responseId: "r1", text: "two" });
    await port.publish(k, { type: "assistant.delta", responseId: "r1", text: "three" });

    const deadline = Date.now() + 3_000;
    while (Date.now() < deadline && (got1.length < 3 || got2.length < 3)) {
      await new Promise((r) => setTimeout(r, 50));
    }

    expect(got1).toEqual(["one", "two", "three"]);
    expect(got2).toEqual(["one", "two", "three"]);

    sub1.unsubscribe();
    expect(hub!.size).toBe(1);
    expect(hub!.streamCount).toBe(1);
    sub2.unsubscribe();
    expect(hub!.size).toBe(0);
    expect(hub!.streamCount).toBe(0);
  });
});

describe("client-gateway: Перезапуск шлюза", () => {
  let port: RedisStreamPort;
  const keyPrefix = `test:${randomUUID()}:`;

  beforeAll(() => {
    port = new RedisStreamPort({ redis: redisUrl, keyPrefix });
  });

  afterAll(async () => {
    await port.close();
  });

  it("новый шлюз догоняет пропущенные события и получает живые без дубликатов", async () => {
    const k = "harness/acme/user:42";
    const hub1 = new StreamHub(port, 200);
    const received: string[] = [];
    const sub = await hub1.subscribe(k, undefined, (e) => received.push(e.text));
    expect(sub.stale).toBe(false);

    await port.publish(k, { type: "assistant.delta", responseId: "r1", text: "a" });
    await port.publish(k, { type: "assistant.delta", responseId: "r1", text: "b" });

    const deadline1 = Date.now() + 3_000;
    while (Date.now() < deadline1 && received.length < 2) {
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(received).toEqual(["a", "b"]);

    const recordedCursor = received.length > 0 ? (await port.readAfter(k, undefined)).records.at(-1)?.cursor : undefined;
    sub.unsubscribe();
    await hub1.close();

    await port.publish(k, { type: "assistant.delta", responseId: "r1", text: "c" });
    await port.publish(k, { type: "assistant.delta", responseId: "r1", text: "d" });

    const hub2 = new StreamHub(port, 200);
    const missed: string[] = [];
    const live: string[] = [];
    let phase: "catchup" | "live" = "catchup";
    const sub2 = await hub2.subscribe(k, recordedCursor, (e) => {
      if (phase === "catchup") missed.push(e.text);
      else live.push(e.text);
    });
    expect(sub2.stale).toBe(false);

    const deadline2 = Date.now() + 3_000;
    while (Date.now() < deadline2 && missed.length < 2) {
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(missed).toEqual(["c", "d"]);

    phase = "live";
    await port.publish(k, { type: "assistant.delta", responseId: "r1", text: "e" });

    const deadline3 = Date.now() + 3_000;
    while (Date.now() < deadline3 && live.length < 1) {
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(live).toEqual(["e"]);

    sub2.unsubscribe();
    await hub2.close();
  });
});

describe("client-gateway: Вызов модели повторён после сбоя", () => {
  let port: RedisStreamPort;
  let hub: StreamHub | null;
  const keyPrefix = `test:${randomUUID()}:`;

  beforeAll(() => {
    port = new RedisStreamPort({ redis: redisUrl, keyPrefix });
    hub = new StreamHub(port, 200);
  });

  afterEach(async () => {
    if (hub) {
      await hub.close();
      hub = null;
    }
  });

  afterAll(async () => {
    await port.close();
  });

  it("reset между дельтами сохраняется в порядке", async () => {
    const k = "harness/acme/user:42";
    const last = await port.lastCursor(k);
    const seen: string[] = [];
    const sub = await hub!.subscribe(k, last, (e) => seen.push(e.type));
    expect(sub.stale).toBe(false);

    await port.publish(k, { type: "assistant.delta", responseId: "r1", text: "a" });
    await port.publish(k, { type: "assistant.reset", responseId: "r1" });
    await port.publish(k, { type: "assistant.delta", responseId: "r1", text: "b" });

    const deadline = Date.now() + 3_000;
    while (Date.now() < deadline && seen.length < 3) {
      await new Promise((r) => setTimeout(r, 50));
    }

    expect(seen).toEqual(["assistant.delta", "assistant.reset", "assistant.delta"]);
    sub.unsubscribe();
  });
});

describe("client-gateway: TTL потока", () => {
  let port: RedisStreamPort;
  const keyPrefix = `test:${randomUUID()}:`;

  beforeAll(() => {
    port = new RedisStreamPort({ redis: redisUrl, keyPrefix, retentionSec: 60 });
  });

  afterAll(async () => {
    await port.close();
  });

  it("publish устанавливает TTL на ключ", async () => {
    const k = `ttl-${randomUUID()}`;
    await port.publish(k, { type: "assistant.delta", responseId: "r1", text: "a" });
    const ttl = await port.redis.ttl(port.key(k));
    expect(ttl).toBeGreaterThan(0);
  });

  it("publishFast записывает доверенные дельты с монотонными курсорами и TTL", async () => {
    const k = `fast-${randomUUID()}`;
    const e1 = await port.publishFast(k, { type: "assistant.delta", responseId: "r1", text: "fast-1" });
    const e2 = await port.publishFast(k, { type: "assistant.delta", responseId: "r1", text: "fast-2" });
    expect(compareCursor(e1.cursor, e2.cursor)).toBeLessThan(0);
    const ttl = await port.redis.ttl(port.key(k));
    expect(ttl).toBeGreaterThan(0);
    const res = await port.readAfter(k, undefined);
    expect(res.records.map((r) => (r.event.type === "assistant.delta" ? r.event.text : ""))).toEqual(["fast-1", "fast-2"]);
  });
});
