import type { Redis } from "ioredis";
import type { StreamEvent } from "@megabrain/contracts";
import { compareCursor, type RedisStreamPort } from "./redis-stream.js";

export type StreamListener = (event: StreamEvent) => void;

interface Subscription {
  readonly key: string;
  cursor: string;
  readonly listener: StreamListener;
}

export type SubscribeResult = { readonly stale: true } | { readonly stale: false; readonly unsubscribe: () => void };

/**
 * Gateway stream subscriptions (design decision 3). All streams on a gateway instance are read via a single
 * blocking `XREAD` on a dedicated connection; events are fanned out to subscribers, one per connected device.
 */
export class StreamHub {
  private readonly subs = new Map<number, Subscription>();
  private readonly reader: Redis;
  private nextId = 1;
  private running = true;
  private loop: Promise<void>;

  constructor(
    private readonly port: RedisStreamPort,
    private readonly blockMs = 1_000,
  ) {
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
    if (position === "0-0") position = (await this.port.lastCursor(streamKey)) ?? "0-0";
    const id = this.nextId++;
    this.subs.set(id, { key: streamKey, cursor: position, listener });
    return { stale: false, unsubscribe: () => void this.subs.delete(id) };
  }

  /** Cursor of the latest stream event. */
  lastCursor(streamKey: string): Promise<string | undefined> {
    return this.port.lastCursor(streamKey);
  }

  get size(): number {
    return this.subs.size;
  }

  private async run(): Promise<void> {
    while (this.running) {
      // For each stream, read from the lowest cursor among its subscribers.
      const byKey = new Map<string, string>();
      for (const s of this.subs.values()) {
        const cur = byKey.get(s.key);
        if (cur === undefined || compareCursor(s.cursor, cur) < 0) byKey.set(s.key, s.cursor);
      }
      if (byKey.size === 0) {
        await new Promise((r) => setTimeout(r, 50));
        continue;
      }
      const keys = [...byKey.keys()];
      let res: [string, [string, string[]][]][] | null;
      try {
        res = (await this.reader.xread(
          "COUNT",
          500,
          "BLOCK",
          this.blockMs,
          "STREAMS",
          ...keys.map((k) => this.port.key(k)),
          ...keys.map((k) => byKey.get(k) as string),
        )) as [string, [string, string[]][]][] | null;
      } catch (e) {
        if (!this.running) return;
        await new Promise((r) => setTimeout(r, 500));
        void e;
        continue;
      }
      if (!res) continue;
      for (const [redisKey, items] of res) {
        const streamKey = redisKey.slice(this.port.key("").length);
        for (const [cursor, fields] of items) {
          const raw = fields[fields.indexOf("e") + 1];
          if (raw === undefined) continue;
          const event = { ...(JSON.parse(raw) as StreamEvent), cursor };
          for (const s of this.subs.values()) {
            if (s.key !== streamKey || compareCursor(cursor, s.cursor) <= 0) continue;
            s.cursor = cursor;
            s.listener(event);
          }
        }
      }
    }
  }

  async close(): Promise<void> {
    this.running = false;
    this.reader.disconnect();
    await this.loop.catch(() => undefined);
  }
}
