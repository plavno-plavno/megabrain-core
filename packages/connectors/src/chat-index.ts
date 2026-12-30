import { z } from "zod";
import type { PoolClient } from "pg";
import type { Projection } from "./projection.js";

const vector = z.array(z.number().finite()).min(1).max(16384).nullish();
const event = z.object({
  id: z.string().regex(/^\d+$/),
  bindingId: z.uuid(),
  generation: z.number().int().positive(),
  tenant: z.string(),
});
const request = z.discriminatedUnion("op", [
  z.object({ op: z.literal("pending") }),
  z.object({ op: z.enum(["prepare", "commit"]), event, vector }),
  z.object({
    op: z.literal("search"),
    scope: z.string(),
    query: z.string().min(1).max(2000),
    limit: z.number().int().min(1).max(30),
    vector,
  }),
  z.object({ op: z.literal("read"), scope: z.string(), sourceId: z.string(), versionId: z.string().optional() }),
  z.object({ op: z.literal("sources"), scope: z.string(), owner: z.string() }),
  z.object({ op: z.literal("watch"), scope: z.string(), owner: z.string(), binding: z.uuid() }),
]);
const tables = `meridian_connectors.messages m JOIN meridian_connectors.bindings b USING(tenant,binding_id,generation)`;
const valid = `b.tenant=$1 AND b.binding_id=ANY($2::uuid[]) AND b.state IN ('active','paused')
  AND b.valid_until>clock_timestamp() AND NOT m.deleted AND m.sent>=extract(epoch FROM b.history_from)`;
const columns =
  "m.message_key,m.reply_key,m.author,m.sent,m.body,m.indexed_id,m.revision,b.binding_id,b.chat_id,b.audience";
interface Row {
  message_key: string;
  reply_key: string | null;
  author: string;
  sent: string;
  body: string;
  indexed_id: string;
  revision: string;
  binding_id: string;
  chat_id: string;
  audience: string;
  score?: number;
}
function line(m: Row) {
  return (
    new Date(Number(m.sent) * 1000).toISOString() +
    " · " +
    m.author +
    " · " +
    m.message_key +
    (m.reply_key ? " ↪ " + m.reply_key : "") +
    "\n" +
    m.body.replace(/[<>]/g, (c) => (c === "<" ? "‹" : "›"))
  );
}
function title(m: Row) {
  return "Telegram · " + m.chat_id + " · " + m.author;
}
function source(m: Row) {
  return "external_chat/" + m.binding_id + "/" + m.message_key;
}
function order(a: Row, b: Row) {
  return Number(a.sent) - Number(b.sent) || Number(a.indexed_id) - Number(b.indexed_id);
}
function summarize(rows: Row[]) {
  const decisions = rows.filter((r) =>
    /согласова|решили|перен[её]с|обеща|утверд|договорил|agreed|approved|deadline/iu.test(r.body),
  );
  return (
    (decisions.length
      ? "Договорённости по времени\n" +
        decisions
          .slice(-4)
          .map((r) => line(r).slice(0, 280))
          .join("\n") +
        "\n\n"
      : "") + rows.map(line).join("\n\n")
  );
}

export class ChatIndex {
  constructor(private readonly projection: Projection) {}
  private async transaction<T>(fn: (db: PoolClient) => Promise<T>) {
    const db = await this.projection.pool.connect();
    try {
      await db.query("BEGIN");
      await db.query("SELECT set_config('mb.tenant',$1,true)", [this.projection.tenant]);
      const result = await fn(db);
      await db.query("COMMIT");
      return result;
    } catch (error) {
      await db.query("ROLLBACK");
      throw error;
    } finally {
      db.release();
    }
  }
  async fragment(scope: string, sourceId: string, versionId?: string) {
    const { tenant } = this.projection;
    const [, binding, key] = /^external_chat\/([\da-f-]+)\/((?:server|account|bot):\d+)$/.exec(sourceId) ?? [];
    if (!binding || !key) throw new Error("not_found");
    const { sources } = await this.projection.refresh();
    const ids = sources
      .filter((s) => s.id === binding && s.audience === scope && ["active", "paused"].includes(s.state))
      .map((s) => s.id);
    if (!ids.length) throw new Error("not_found");
    return this.transaction(async (db) => {
      const { rows } = await db.query(
        `SELECT ${columns},m.media_name,m.media_kind,m.media_mime,m.media_data FROM ${tables}
       WHERE ${valid} AND m.message_key=$3 AND b.audience=$4 AND m.indexed_id IS NOT NULL AND ($5::text IS NULL OR m.revision::text=$5)`,
        [tenant, ids, key, scope, versionId ?? null],
      );
      const m = rows[0];
      if (!m) throw new Error("not_found");
      const link =
        key.startsWith("server:") && String(m.chat_id).startsWith("-100")
          ? "https://t.me/c/" + String(m.chat_id).slice(4) + "/" + key.slice(7)
          : undefined;
      return {
        title: title(m),
        text: line(m),
        link,
        media: m.media_name
          ? {
              name: m.media_name,
              kind: m.media_kind,
              mime: m.media_mime,
              data: m.media_mime === "text/plain" ? undefined : m.media_data?.toString("base64"),
            }
          : undefined,
      };
    });
  }
  async execute(raw: unknown) {
    const { tenant } = z.object({ tenant: z.string() }).parse(raw);
    if (tenant !== this.projection.tenant) throw new Error("not_found");
    const q = request.parse(raw);
    if (q.op === "pending")
      return this.transaction(async (db) => {
        const result = await db.query(
          `WITH batch AS(
       SELECT id FROM meridian_connectors.outbox WHERE tenant=$1 AND processed_at IS NULL
       AND (dispatched_at IS NULL OR dispatched_at<now()-interval '2 minutes')
       ORDER BY id LIMIT 100 FOR UPDATE SKIP LOCKED)
       UPDATE meridian_connectors.outbox o SET dispatched_at=now() FROM batch WHERE o.id=batch.id
       RETURNING o.id,o.binding_id,o.generation,o.created_at`,
          [tenant],
        );
        return result.rows.map((row) => ({
          event: "external_chat.changed",
          sourceKind: "external_chat",
          tenant,
          scope: "connectors",
          bindingId: row.binding_id,
          id: row.id,
          generation: row.generation,
          at: row.created_at.toISOString(),
        }));
      });
    const { sources } = await this.projection.refresh();
    const allowed = sources.filter((s) => ["active", "paused"].includes(s.state));
    // Any unclassified model, including embeddings and Watch evaluation, is external.
    const models = allowed.filter((s) => s.externalModels || process.env.MB_CONNECTORS_LOCAL_MODELS === "1");
    if (q.op === "sources") return models.filter(s => s.owner === q.owner && s.audience === q.scope && s.state === "active").map(s => s.id);
    const ids = models.map((s) => s.id);
    return this.transaction(async (db) => {
      if (q.op === "prepare" || q.op === "commit") {
        const e = q.event;
        if (e.tenant !== tenant) throw new Error("not_found");
        const params = [tenant, allowed.map((s) => s.id), e.bindingId, e.id, e.generation];
        const row = await db.query(
          `SELECT m.body FROM ${tables} JOIN meridian_connectors.outbox o
         ON (o.tenant,o.binding_id,o.generation,o.message_key,o.revision)=(m.tenant,m.binding_id,m.generation,m.message_key,m.revision)
         WHERE ${valid} AND o.binding_id=$3 AND o.id=$4 AND o.generation=$5 AND o.processed_at IS NULL
         AND o.operation='text' FOR UPDATE OF m,b,o`,
          params,
        );
        if (row.rowCount && q.op === "prepare")
          return ids.includes(e.bindingId) ? { text: row.rows[0].body.slice(0, 8000) } : {};
        if (row.rowCount) {
          await db.query(
            `UPDATE meridian_connectors.messages m SET indexed_id=o.id,embedding=$5,
           terms=to_tsvector('russian',m.body)||to_tsvector('simple',m.body)
           FROM meridian_connectors.outbox o WHERE o.tenant=$1 AND o.id=$2 AND o.binding_id=$3 AND o.generation=$4
           AND (m.tenant,m.binding_id,m.generation,m.message_key,m.revision)=(o.tenant,o.binding_id,o.generation,o.message_key,o.revision)`,
            [tenant, e.id, e.bindingId, e.generation, ids.includes(e.bindingId) ? q.vector : null],
          );
        }
        // Leave temporarily blocked jobs for redelivery when policy or consent is restored.
        if (!row.rowCount && sources.some((s) => s.id === e.bindingId && s.state === "pending")) return { skip: true };
        await db.query(
          `UPDATE meridian_connectors.outbox SET processed_at=now() WHERE tenant=$1 AND id=$2 AND binding_id=$3 AND generation=$4`,
          [tenant, e.id, e.bindingId, e.generation],
        );
        return { skip: !row.rowCount };
      }
      if (q.op === "watch") {
        if (
          !models.some(
            (s) => s.id === q.binding && s.audience === q.scope && s.owner === q.owner && s.state === "active",
          )
        )
          throw new Error("forbidden");
        const { rows } = await db.query<Row>(
          `SELECT ${columns} FROM ${tables} WHERE ${valid} AND m.indexed_id IS NOT NULL
          ORDER BY m.sent DESC,m.indexed_id DESC LIMIT 30`,
          [tenant, [q.binding]],
        );
        return { text: summarize(rows.sort(order)).slice(-60000) };
      }
      if (q.op === "search") {
        const { rows } = await db.query<Row>(
          `WITH candidates AS (
         SELECT ${columns},
           ts_rank(m.terms,words.query) AS lexical,
           CASE WHEN cardinality(m.embedding)=cardinality($5::real[]) THEN
            (SELECT sum(x::float8*y)/nullif(sqrt(sum(x::float8*x)*sum(y::float8*y)),0) FROM unnest(m.embedding,$5::real[]) v(x,y)) END AS similarity
         FROM ${tables} CROSS JOIN (SELECT to_tsquery('russian',
           coalesce((SELECT string_agg(quote_literal(t),' | ') FROM unnest(tsvector_to_array(to_tsvector('russian',$4))) t),'')) query) words
         WHERE ${valid} AND b.audience=$3 AND m.indexed_id IS NOT NULL
         AND (m.terms @@ words.query OR (m.embedding IS NOT NULL AND $5::real[] IS NOT NULL))
       ), ranked AS (
         SELECT *,row_number() OVER(PARTITION BY chat_id,message_key,
          CASE WHEN message_key LIKE 'server:%' THEN NULL ELSE binding_id END ORDER BY revision DESC,indexed_id DESC) n
         FROM candidates WHERE lexical>0 OR similarity>=0.38)
       SELECT *, (least(1,lexical*5)+greatest(0,coalesce(similarity,0)))/50 score
       FROM ranked WHERE n=1 ORDER BY score DESC,sent DESC LIMIT $6`,
          [tenant, ids, q.scope, q.query, q.vector, q.limit],
        );
        return rows.map((m, i) => ({
          chunkId: Number(m.indexed_id),
          citationId: "S" + (i + 1),
          sourceKind: "external_chat",
          sourceId: source(m),
          scope: q.scope,
          title: title(m),
          sectionPath: new Date(Number(m.sent) * 1000).toISOString(),
          snippet: line(m).slice(0, 3950),
          versionId: String(m.revision),
          modality: "text",
          score: Number(m.score),
          anchor: { kind: "message", messageId: source(m) },
          sensitivity: "confidential",
          untrusted: true,
        }));
      }
      if (q.op !== "read") throw new Error("invalid_request");
      const [, binding, key] = /^external_chat\/([\da-f-]+)\/((?:server|account|bot):\d+)$/.exec(q.sourceId) ?? [];
      if (!binding || !key || !ids.includes(binding)) throw new Error("not_found");
      const { rows } = await db.query<Row>(
        `WITH target AS (SELECT * FROM meridian_connectors.messages WHERE tenant=$1
       AND binding_id=$3 AND message_key=$4 AND NOT deleted AND indexed_id IS NOT NULL AND ($6::text IS NULL OR revision::text=$6))
       SELECT ${columns} FROM ${tables} JOIN target t ON t.generation=m.generation
       WHERE ${valid} AND b.binding_id=$3 AND b.audience=$5 AND m.indexed_id IS NOT NULL AND
         (m.message_key=t.reply_key OR m.reply_key=t.message_key OR abs(m.sent-t.sent)<=300)
       ORDER BY (m.message_key=t.message_key) DESC,(m.message_key=t.reply_key OR m.reply_key=t.message_key) DESC NULLS LAST,abs(m.sent-t.sent) LIMIT 12`,
        [tenant, ids, binding, key, q.scope, q.versionId ?? null],
      );
      const m = rows.find((r) => r.message_key === key);
      if (!m) throw new Error("not_found");
      return {
        sourceId: q.sourceId,
        title: title(m),
        scope: q.scope,
        text: summarize(rows.sort(order)),
        blocks: [],
        anchor: { kind: "message", messageId: q.sourceId },
        untrusted: true,
        containsSharedContext: true,
        truncated: false,
      };
    });
  }
}
