import { randomUUID } from "node:crypto";
import { readInbox } from "./approval-inbox.js";
import type { Redis } from "ioredis";
import type { StreamEvent } from "@megabrain/contracts";
import { parseCursor, type RedisStreamPort } from "./redis-stream.js";

export type StreamListener = (event: StreamEvent) => void;

interface Subscription {
  readonly key: string;
  cursor: string;
  ms: number;
  seq: number;
  readonly listener: StreamListener;
}

export type SubscribeResult = { readonly stale: true } | { readonly stale: false; readonly unsubscribe: () => void };

/**
 * Gateway stream subscriptions (design decision 3). All streams on a gateway instance are read via a single
 * blocking `XREAD` on a dedicated connection; events are fanned out to subscribers in `O(1)` by `streamKey`.
 */
export class StreamHub {
  /** Non-blocking Redis connection shared by gateway projections. */
  get storage(): Redis { return this.port.redis; }

  private readonly byKey = new Map<string, Set<Subscription>>();
  private totalSubs = 0;
  private readonly reader: Redis;
  private running = true;
  private loop: Promise<void>;
  private readonly wakeKey: string;
  private wakeCursor = "0-0";
  private idle?: () => void;
  private waiting = false;
  private signalled = false;

  constructor(
    private readonly port: RedisStreamPort,
    private readonly blockMs = 1_000,
  ) {
    this.wakeKey = port.key("hub-wake:" + randomUUID());
    this.reader = port.redis.duplicate();
    this.loop = this.run();
  }

  /**
   * Subscribes starting after `cursor`. Delivers missed events first (catch-up), then live events.
   * `stale` indicates the cursor is older than retained history and a snapshot is required.
   */
  async subscribe(streamKey: string, cursor: string | undefined, listener: StreamListener): Promise<SubscribeResult> {
    const catchUp = await this.port.readAfter(streamKey, cursor);
    if (catchUp.stale) return { stale: true };
    let position = cursor ?? "0-0";
    for (const r of catchUp.records) {
      listener(r.event);
      position = r.cursor;
    }
    // If XRANGE was empty, keep 0-0. A later lastCursor could skip a concurrent publish.
    return this.attach(streamKey, position, listener);
  }

  /** Register immediately after the supplied snapshot boundary. Redis retains intervening events. */
  attach(streamKey: string, position: string, listener: StreamListener): Extract<SubscribeResult, { stale: false }> {
    const [ms, seq] = parseCursor(position);
    const sub: Subscription = { key: streamKey, cursor: position, ms, seq, listener };
    let bucket = this.byKey.get(streamKey);
    if (!bucket) {
      bucket = new Set<Subscription>();
      this.byKey.set(streamKey, bucket);
      this.wake();
    }
    bucket.add(sub);
    this.totalSubs += 1;

    let active = true;
    return {
      stale: false,
      unsubscribe: () => {
        if (!active) return;
        active = false;
        const currentBucket = this.byKey.get(streamKey);
        if (currentBucket && currentBucket.delete(sub)) {
          this.totalSubs -= 1;
          if (currentBucket.size === 0) {
            this.byKey.delete(streamKey);
          }
        }
      },
    };
  }

  async artifacts(streamKey: string, runIds: string[]) {
    const cards: Extract<StreamEvent, { type: "tool.finished" }>[] = [];
    if (!runIds.length) return cards;
    const tx = this.storage.pipeline();
    for (const id of new Set(runIds)) tx.hvals(this.port.cardKey(streamKey, id));
    let bytes = 0;
    for (const [err, values] of (await tx.exec()) ?? []) {
      if (err || !Array.isArray(values)) continue;
      for (const raw of values as string[]) {
        bytes += Buffer.byteLength(raw);
        if (cards.length >= 100 || bytes > 256 * 1024) return cards;
        const event = JSON.parse(raw) as StreamEvent;
        if (event.type === "tool.finished" && event.artifact) cards.push({ ...event, cursor: "0-0" });
      }
    }
    return cards;
  }

  /** Cursor of the latest stream event. */
  lastCursor(streamKey: string): Promise<string | undefined> {
    return this.port.lastCursor(streamKey);
  }

  approvals(tenant: string, user: string) { return readInbox(this.port, tenant, user); }

  get size(): number {
    return this.totalSubs;
  }

  /** Number of distinct `streamKey` buckets currently indexed by the hub. */
  get streamCount(): number {
    return this.byKey.size;
  }

  // A blocked XREAD cannot see a new key until it returns. Coalesce subscription bursts
  // into one signal per read, with the normal timeout as a fallback on Redis errors.
  private wake(): void {
    if (this.idle) {
      this.idle();
      return;
    }
    if (!this.waiting || this.signalled) return;
    this.signalled = true;
    void this.port.redis.multi().xadd(this.wakeKey, "MAXLEN", 1, "*", "wake", "1")
      .expire(this.wakeKey, 60).exec().catch(() => undefined);
  }

  private async run(): Promise<void> {
    const prefixLen = this.port.key("").length;
    while (this.running) {
      if (this.byKey.size === 0) {
        await new Promise<void>((resolve) => { this.idle = resolve; });
        this.idle = undefined;
        continue;
      }
      // For each stream bucket, pick the lowest `[ms, seq]` cursor among its subscribers.
      const redisKeys: string[] = [];
      const cursors: string[] = [];
      for (const [streamKey, bucket] of this.byKey.entries()) {
        if (bucket.size === 0) continue;
        let minCursor = "";
        let minMs = Number.POSITIVE_INFINITY;
        let minSeq = Number.POSITIVE_INFINITY;
        for (const s of bucket) {
          if (s.ms < minMs || (s.ms === minMs && s.seq < minSeq)) {
            minMs = s.ms;
            minSeq = s.seq;
            minCursor = s.cursor;
          }
        }
        redisKeys.push(this.port.key(streamKey));
        cursors.push(minCursor);
      }
      if (redisKeys.length === 0) {
        await new Promise((r) => setTimeout(r, 50));
        continue;
      }
      redisKeys.push(this.wakeKey);
      cursors.push(this.wakeCursor);
      this.waiting = true;
      this.signalled = false;
      let res: [string, [string, string[]][]][] | null;
      try {
        res = (await this.reader.xread(
          "COUNT",
          500,
          "BLOCK",
          this.blockMs,
          "STREAMS",
          ...redisKeys,
          ...cursors,
        )) as [string, [string, string[]][]][] | null;
      } catch (e) {
        if (!this.running) return;
        await new Promise((r) => setTimeout(r, 500));
        void e;
        continue;
      }
      if (!res) continue;
      for (const [redisKey, items] of res) {
        if (redisKey === this.wakeKey) {
          this.wakeCursor = items.at(-1)?.[0] ?? this.wakeCursor;
          continue;
        }
        const streamKey = redisKey.slice(prefixLen);
        const bucket = this.byKey.get(streamKey);
        if (!bucket || bucket.size === 0) continue;
        for (const [cursor, fields] of items) {
          const idx = fields.indexOf("e");
          const raw = idx >= 0 ? fields[idx + 1] : undefined;
          if (raw === undefined) continue;
          const [ms, seq] = parseCursor(cursor);
          const event = { ...(JSON.parse(raw) as StreamEvent), cursor };
          for (const s of bucket) {
            if (ms < s.ms || (ms === s.ms && seq <= s.seq)) continue;
            s.cursor = cursor;
            s.ms = ms;
            s.seq = seq;
            s.listener(event);
          }
        }
      }
    }
  }

  async close(): Promise<void> {
    this.running = false;
    this.idle?.();
    this.reader.disconnect();
    await this.loop.catch(() => undefined);
  }
}
