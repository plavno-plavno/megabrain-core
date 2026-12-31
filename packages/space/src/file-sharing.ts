import { createHash } from "node:crypto";
import { SpacePath, sourceKindForSpaceFile, ContextSensitivity } from "@megabrain/contracts";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import type { SpaceServerOptions } from "./server.js";

const scope = z.object({ tenant: z.string().min(1), spaceId: z.string().regex(/^(personal:user:\d+|shared:[\w-]+)$/) });
const file = scope
  .extend({
    confidentialDefault: z.boolean().default(false),
    path: SpacePath.refine((p) => /^(inbox|docs|artifacts)\//.test(p) && !/[\\\x00-\x1f]/.test(p)),
    fileId: z.string().uuid().optional(),
  })
  .strict();
const claim = scope.extend({
  confidentialDefault: z.boolean().default(false),
  fileId: z.string().uuid(),
  mode: z.enum(["internal", "email", "link"]),
  approved: z.boolean(),
  sensitivity: ContextSensitivity,
});
type Row = {
  id: string;
  path: string;
  size: string;
  version_id: string;
  sha256: string;
  media_type: string;
  sources: string[];
  fallback?: Buffer | null;
};
const max = 25 * 1024 * 1024;
const matches = (data: Uint8Array, row: Row) =>
  data.length === Number(row.size) && createHash("sha256").update(data).digest("hex") === row.sha256;

export function registerFileSharing(app: FastifyInstance, opts: SpaceServerOptions, technical: (req: FastifyRequest) => void) {
  const { db, objects, context } = opts;
  async function sensitivity(tenant: string, space: string, row: Row, confidentialDefault: boolean) {
    const fallback = confidentialDefault ? "confidential" : "internal";
    if (!context) return fallback;
    const kind = sourceKindForSpaceFile(row.path, row.media_type);
    const meta = await context.getSourceStatus(tenant, space, kind, row.path);
    const expired = (x: { expiresAt?: string | null }) => !!x.expiresAt && Date.parse(x.expiresAt) <= Date.now();
    if (meta && (expired(meta) || meta.status === "deleted")) return null;
    let level = meta?.sensitivity ?? fallback;
    for (const src of new Set(row.sources)) {
      if (!src || src === "device" || src === row.path) continue;
      if (!/^(docs|artifacts|inbox)\//.test(src)) {
        if (level === "public") level = "internal";
        continue;
      }
      const source = await context.getSourceStatus(tenant, space, sourceKindForSpaceFile(src, ""), src);
      if (source && (expired(source) || source.status === "deleted")) return null;
      if (!source || source.sensitivity === "confidential") return "confidential";
      if (level === "public" && source.sensitivity === "internal") level = "internal";
    }
    return level;
  }
  // Describe first. Confirmation must name this exact revision, even for an old artifact card.
  app.post("/v1/internal/file-snapshots", async (req, reply) => {
    technical(req);
    const { tenant, spaceId, path, fileId, confidentialDefault } = file.parse(req.body);
    const current = () =>
      db.as(
        tenant,
        spaceId,
        async (q) =>
          (
            await q.query<Row>(
              "SELECT id,path,size,sha256,version_id,media_type,sources FROM files WHERE path=$1 AND current AND deleted_at IS NULL",
              [path],
            )
          ).rows[0],
      );
    const row = await current();
    if (!row) return reply.code(404).send({});
    if (fileId && row.id !== fileId) return reply.code(409).send({});
    if (Number(row.size) > max) return reply.code(413).send({});
    const level = await sensitivity(tenant, spaceId, row, confidentialDefault);
    if (!level) return reply.code(403).send({});
    if (fileId) {
      const unversioned = !row.version_id || row.version_id === "null";
      const data = unversioned ? await objects.get(objects.key(tenant, spaceId, row.path)) : null;
      if (data && !matches(data, row)) return reply.code(409).send({});
      const ok = await db.as(tenant, spaceId, async (q) => {
        if (!(await q.query("SELECT 1 FROM files WHERE id=$1 AND current AND deleted_at IS NULL FOR SHARE", [fileId])).rowCount)
          return false;
        await q.query("INSERT INTO file_snapshots(file_id,tenant,space_id,path,fallback) VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING", [
          fileId,
          tenant,
          spaceId,
          path,
          data,
        ]);
        return true;
      });
      if (!ok) return reply.code(409).send({});
    }
    return { fileId: row.id, name: path.split("/").at(-1), size: Number(row.size), sha256: row.sha256, sensitivity: level };
  });

  // Only this exact route is public. No caller-supplied tenant, object key or version.
  app.post("/api/v1/file-shares/content", { bodyLimit: 1024 }, async (req, reply) => {
    reply.header("cache-control", "no-store").header("x-content-type-options", "nosniff");
    const body = z
      .object({ ticket: z.string().regex(/^[\w-]{43}$/) })
      .strict()
      .safeParse(req.body);
    const url = process.env.MB_CORTEX_URL,
      token = process.env.MB_CORTEX_RUNTIME_TOKEN;
    if (!body.success || !url || !token) return reply.code(403).send({});
    const result = await fetch(new URL("/internal/v1/file-shares/consume", url), {
      method: "POST",
      headers: { authorization: "Bearer " + token, "content-type": "application/json" },
      body: JSON.stringify(body.data),
      redirect: "error",
      signal: AbortSignal.timeout(8000),
    });
    if (!result.ok) return reply.code(403).send({});
    const c = claim.parse(await result.json());
    const row = await db.as(
      c.tenant,
      c.spaceId,
      async (q) =>
        (
          await q.query<Row>(
            "SELECT f.id,f.path,f.size,f.sha256,f.version_id,f.media_type,f.sources,s.fallback FROM file_snapshots s JOIN files f ON f.id=s.file_id WHERE f.id=$1 AND f.deleted_at IS NULL",
            [c.fileId],
          )
        ).rows[0],
    );
    if (!row || Number(row.size) > max) return reply.code(410).send({});
    const level = await sensitivity(c.tenant, c.spaceId, row, c.confidentialDefault);
    if (!level || (c.mode === "link" && level !== "public") || (level === "confidential" && (c.mode !== "internal" || !c.approved)))
      return reply.code(403).send({});
    const data = row.fallback ?? (await objects.get(objects.key(c.tenant, c.spaceId, row.path), row.version_id));
    if (!matches(data, row)) return reply.code(410).send({});
    const name = encodeURIComponent(row.path.split("/").at(-1)!).replaceAll("'", "%27");
    return reply
      .header("content-disposition", "attachment; filename*=UTF-8''" + name)
      .type("application/octet-stream")
      .send(Buffer.from(data));
  });
}
