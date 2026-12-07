import { Redis, type RedisOptions } from "ioredis";
import { StreamEvent, type StreamEventDraft } from "@megabrain/contracts";

/**
 * StreamPort (design, решение 3): поток событий диалога в клиент. Реализация — Redis Streams с ключом по ID
 * workflow harness'а. Курсор — идентификатор записи Redis: монотонный внутри потока и не зависящий
 * от запусков workflow и попыток activity. Redis — не источник правды: готовые сообщения хранит workflow.
 */
export interface StreamPortOptions {
  readonly redis: Redis | RedisOptions | string;
  /** Сколько записей держать в потоке (приблизительно, `MAXLEN ~`). */
  readonly maxLength?: number;
  /** Срок хранения потока после последней записи, секунды. */
  readonly retentionSec?: number;
  readonly keyPrefix?: string;
}

export interface StreamRecord {
  readonly cursor: string;
  readonly event: StreamEvent;
}

export type ReadResult =
  | { readonly stale: false; readonly records: readonly StreamRecord[] }
  /** Курсор старше хранимого: клиенту нужен снимок состояния (`stream.snapshot`). */
  | { readonly stale: true; readonly records: readonly [] };

const FIELD = "e";

function parseId(id: string): [bigint, bigint] {
  const [ms, seq] = id.split("-");
  return [BigInt(ms ?? "0"), BigInt(seq ?? "0")];
}

/** Сравнение идентификаторов записей Redis Streams. */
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

  /** Публикует событие; курсор присваивает поток. Возвращает событие с курсором. */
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

  /** Курсор последнего события потока или `undefined`, если поток пуст. */
  async lastCursor(streamKey: string): Promise<string | undefined> {
    const items = await this.redis.xrevrange(this.key(streamKey), "+", "-", "COUNT", 1);
    return items[0]?.[0];
  }

  /**
   * События после курсора (без курсора — с начала хранимого). Если курсор старше первой хранимой записи,
   * часть событий обрезана — возвращается `stale` (спека `client-gateway`, «Курсор за пределами хранимого потока»).
   */
  async readAfter(streamKey: string, cursor: string | undefined, count = 1000): Promise<ReadResult> {
    const key = this.key(streamKey);
    if (cursor !== undefined) {
      if (!isCursor(cursor)) return { stale: true, records: [] };
      const info = await this.streamInfo(key);
      // Поток истёк целиком — или обрезан, а курсор клиента старше первой хранимой записи: события потеряны.
      // Курсор ровно на последней обрезанной записи тоже считается устаревшим: снимок в этом случае лишний, но верный.
      if (info === null || (info.trimmed && compareCursor(cursor, info.firstEntry) < 0)) return { stale: true, records: [] };
    }
    const start = cursor === undefined ? "-" : `(${cursor}`;
    return { stale: false, records: toRecords(await this.redis.xrange(key, start, "+", "COUNT", count)) };
  }

  /** Первая хранимая запись и был ли поток обрезан (`entries-added` больше `length`); `null`, если потока нет. */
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
