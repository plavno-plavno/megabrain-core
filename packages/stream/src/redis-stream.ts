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

export type ParsedCursor = readonly [ms: number, seq: number];

/** Parses a Redis Streams entry ID (`ms-seq`) into numeric `[ms, seq]` without allocating BigInt. */
export function parseCursor(id: string): ParsedCursor {
  const dash = id.indexOf("-");
  if (dash < 0) {
    const ms = Number(id);
    return [Number.isFinite(ms) ? ms : 0, 0];
  }
  const ms = Number(id.slice(0, dash));
  const seq = Number(id.slice(dash + 1));
  return [Number.isFinite(ms) ? ms : 0, Number.isFinite(seq) ? seq : 0];
}

export function compareParsedCursor(a: ParsedCursor, b: ParsedCursor): number {
  if (a[0] !== b[0]) return a[0] < b[0] ? -1 : 1;
  if (a[1] !== b[1]) return a[1] < b[1] ? -1 : 1;
  return 0;
}

/** Compares two Redis Streams entry IDs without BigInt allocation for standard numeric cursors. */
export function compareCursor(a: string, b: string): number {
  if (a === b) return 0;
  const da = a.indexOf("-");
  const db = b.indexOf("-");
  const amStr = da < 0 ? a : a.slice(0, da);
  const asStr = da < 0 ? "0" : a.slice(da + 1);
  const bmStr = db < 0 ? b : b.slice(0, db);
  const bsStr = db < 0 ? "0" : b.slice(db + 1);
  if (amStr.length <= 15 && bmStr.length <= 15 && asStr.length <= 15 && bsStr.length <= 15) {
    const am = Number(amStr);
    const bm = Number(bmStr);
    if (Number.isFinite(am) && Number.isFinite(bm)) {
      if (am !== bm) return am < bm ? -1 : 1;
      const as = Number(asStr);
      const bs = Number(bsStr);
      if (Number.isFinite(as) && Number.isFinite(bs)) {
        if (as !== bs) return as < bs ? -1 : 1;
        return 0;
      }
    }
  }
  const amB = BigInt(amStr || "0");
  const bmB = BigInt(bmStr || "0");
  if (amB !== bmB) return amB < bmB ? -1 : 1;
  const asB = BigInt(asStr || "0");
  const bsB = BigInt(bsStr || "0");
  if (asB !== bsB) return asB < bsB ? -1 : 1;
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
  private readonly ttlRefreshedAt = new Map<string, number>();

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

  cardKey(streamKey: string, runId: string): string {
    return this.key("cards:" + JSON.stringify([streamKey, runId]));
  }

  /** Publishes an event; the stream assigns the cursor. Returns the event with its cursor. */
  async publish(streamKey: string, draft: StreamEventDraft): Promise<StreamEvent> {
    const key = this.key(streamKey);
    const body = JSON.stringify(draft);
    const tx = this.redis.multi().xadd(key, "MAXLEN", "~", String(this.maxLength), "*", FIELD, body).expire(key, this.retentionSec);
    // File cards are not part of the workflow transcript. Keep them by run for bounded page reads.
    if (streamKey.startsWith("thread/") && draft.type === "tool.finished" && draft.artifact && draft.runId) {
      const cards = this.cardKey(streamKey, draft.runId);
      tx.hset(cards, draft.toolCallId, body).expire(cards, this.retentionSec);
    }
    const [[addErr, id]] = (await tx.exec()) as [[Error | null, string]];
    if (addErr) throw addErr;
    this.recordTtlRefresh(key);
    return StreamEvent.parse({ ...draft, cursor: id });
  }

  /**
   * Fast trusted publish path for high-frequency internal deltas (`assistant.delta`):
   * skips redundant `StreamEvent.parse` and avoids `MULTI + EXPIRE` on every chunk by refreshing TTL periodically.
   */
  async publishFast(streamKey: string, draft: StreamEventDraft): Promise<StreamEvent> {
    const key = this.key(streamKey);
    const body = JSON.stringify(draft);
    const now = Date.now();
    const lastRefresh = this.ttlRefreshedAt.get(key) ?? 0;
    const refreshIntervalMs = Math.min(this.retentionSec * 500, 60_000);

    let id: string;
    if (now - lastRefresh >= refreshIntervalMs) {
      const [[addErr, addedId]] = (await this.redis
        .multi()
        .xadd(key, "MAXLEN", "~", String(this.maxLength), "*", FIELD, body)
        .expire(key, this.retentionSec)
        .exec()) as [[Error | null, string]];
      if (addErr) throw addErr;
      id = addedId;
      this.recordTtlRefresh(key, now);
    } else {
      const addedId = await this.redis.xadd(key, "MAXLEN", "~", String(this.maxLength), "*", FIELD, body);
      if (typeof addedId !== "string") {
        throw new Error(`Redis XADD returned unexpected id for ${key}`);
      }
      id = addedId;
    }
    return { ...draft, cursor: id } as StreamEvent;
  }

  private recordTtlRefresh(key: string, now = Date.now()): void {
    if (this.ttlRefreshedAt.size >= 10_000 && !this.ttlRefreshedAt.has(key)) {
      this.ttlRefreshedAt.clear();
    }
    this.ttlRefreshedAt.set(key, now);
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
