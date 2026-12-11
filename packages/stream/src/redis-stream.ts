import { Redis, type RedisOptions } from "ioredis";
import { StreamEvent, type StreamEventDraft } from "@megabrain/contracts";

/**
 * StreamPort (design decision 3): client-facing conversation event stream, backed by Redis Streams keyed by
 * the harness workflow ID. The cursor is the Redis entry ID: monotonic within the stream and independent of
 * workflow runs and activity attempts. Redis is not the source of truth; finalized messages live in the workflow.
 */
export interface StreamPortOptions {
  readonly redis: Redis | RedisOptions | string;
  /** Approximate number of entries to retain in the stream (`MAXLEN ~`). */
  readonly maxLength?: number;
  /** Stream retention TTL after the last write, in seconds. */
  readonly retentionSec?: number;
  readonly keyPrefix?: string;
}

export interface StreamRecord {
  readonly cursor: string;
  readonly event: StreamEvent;
}

export type ReadResult =
  | { readonly stale: false; readonly records: readonly StreamRecord[] }
  /** Cursor is older than retained entries: the client needs a state snapshot (`stream.snapshot`). */
  | { readonly stale: true; readonly records: readonly [] };

const FIELD = "e";

function parseId(id: string): [bigint, bigint] {
  const [ms, seq] = id.split("-");
  return [BigInt(ms ?? "0"), BigInt(seq ?? "0")];
}

/** Compares two Redis Streams entry IDs. */
export function compareCursor(a: string, b: string): number {
  const [am, as] = parseId(a);
  const [bm, bs] = parseId(b);
  if (am !== bm) return am < bm ? -1 : 1;
  if (as !== bs) return as < bs ? -1 : 1;
  return 0;
}

export function isCursor(value: string): boolean {
  return /^\d+-\d+$/.test(value);
}

function toRecords(items: [id: string, fields: string[]][]): StreamRecord[] {
  const out: StreamRecord[] = [];
  for (const [id, fields] of items) {
    const i = fields.indexOf(FIELD);
    const raw = i >= 0 ? fields[i + 1] : undefined;
    if (raw === undefined) continue;
    out.push({ cursor: id, event: { ...(JSON.parse(raw) as StreamEvent), cursor: id } });
  }
  return out;
}

export class RedisStreamPort {
  readonly redis: Redis;
  private readonly maxLength: number;
  private readonly retentionSec: number;
  private readonly prefix: string;
  private readonly owned: boolean;

  constructor(opts: StreamPortOptions) {
    this.owned = !(opts.redis instanceof Redis);
    this.redis = opts.redis instanceof Redis ? opts.redis : typeof opts.redis === "string" ? new Redis(opts.redis) : new Redis(opts.redis);
    this.maxLength = opts.maxLength ?? 10_000;
    this.retentionSec = opts.retentionSec ?? 7 * 24 * 3600;
    this.prefix = opts.keyPrefix ?? "mb:stream:";
  }

  key(streamKey: string): string {
    return `${this.prefix}${streamKey}`;
  }

  /** Publishes an event; the stream assigns the cursor. Returns the event with its cursor. */
  async publish(streamKey: string, draft: StreamEventDraft): Promise<StreamEvent> {
    const key = this.key(streamKey);
    const body = JSON.stringify(draft);
    const [[addErr, id]] = (await this.redis
      .multi()
      .xadd(key, "MAXLEN", "~", String(this.maxLength), "*", FIELD, body)
      .expire(key, this.retentionSec)
      .exec()) as [[Error | null, string]];
    if (addErr) throw addErr;
    return StreamEvent.parse({ ...draft, cursor: id });
  }

  /** Cursor of the latest event in the stream, or `undefined` if the stream is empty. */
  async lastCursor(streamKey: string): Promise<string | undefined> {
    const items = await this.redis.xrevrange(this.key(streamKey), "+", "-", "COUNT", 1);
    return items[0]?.[0];
  }

  /**
   * Events after the cursor (or from the start of retained history if omitted). If the cursor is older than the
   * first retained entry, some events were trimmed and `stale` is returned (`client-gateway` spec, "Cursor outside retained stream").
   */
  async readAfter(streamKey: string, cursor: string | undefined, count = 1000): Promise<ReadResult> {
    const key = this.key(streamKey);
    if (cursor !== undefined) {
      if (!isCursor(cursor)) return { stale: true, records: [] };
      const info = await this.streamInfo(key);
      // Stream expired entirely — or was trimmed and the client cursor is older than the first retained entry: events lost.
      // A cursor pointing at the last trimmed entry is also treated as stale: a snapshot is redundant here, but safe.
      if (info === null || (info.trimmed && compareCursor(cursor, info.firstEntry) < 0)) return { stale: true, records: [] };
    }
    const start = cursor === undefined ? "-" : `(${cursor}`;
    return { stale: false, records: toRecords(await this.redis.xrange(key, start, "+", "COUNT", count)) };
  }

  /** First retained entry and whether the stream was trimmed (`entries-added` > `length`); `null` if the stream does not exist. */
  private async streamInfo(key: string): Promise<{ firstEntry: string; trimmed: boolean } | null> {
    let info: unknown[];
    try {
      info = (await this.redis.call("XINFO", "STREAM", key)) as unknown[];
    } catch {
      return null;
    }
    const field = (name: string): unknown => info[info.indexOf(name) + 1];
    const first = field("first-entry");
    const firstEntry = Array.isArray(first) ? String(first[0]) : "0-0";
    return { firstEntry, trimmed: Number(field("entries-added")) > Number(field("length")) };
  }

  async close(): Promise<void> {
    if (this.owned) await this.redis.quit();
  }
}
