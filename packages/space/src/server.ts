import { createHash, randomUUID } from "node:crypto";
import Fastify, { type FastifyInstance, type FastifyRequest } from "fastify";
import type pg from "pg";
import {
  ConfirmUploadRequest,
  CreateGrantRequest,
  CreateSpaceRequest,
  CreateUploadRequest,
  DownloadUrlRequest,
  HARNESS_AGENT_ID,
  PinArtifactRequest,
  PinArtifactResponse,
  ReadFileRequest,
  SaveArtifactRequest,
  SpacePath,
  SpaceSummaryResponse,
  WriteFileRequest,
  type FileEntry,
  type SpaceRole,
} from "@megabrain/contracts";
import type { TokenVerifier } from "@megabrain/auth";
import { toSpaceId, type ObjectStore, type SpaceDb } from "./store.js";

/** Caller identity: space, user, role, and (for a run) run and agent IDs. */
export interface Caller {
  readonly tenant: string;
  readonly spaceId: string;
  readonly user: string;
  readonly owner: string;
  readonly role: SpaceRole;
  readonly runId?: string;
  readonly agentId?: string;
  readonly harness: boolean;
}

export interface SpaceServerOptions {
  readonly db: SpaceDb;
  readonly objects: ObjectStore;
  readonly verifier: TokenVerifier;
  readonly technicalTokens: readonly string[];
  readonly uploadTtlSec?: number;
  readonly downloadTtlSec?: number;
  readonly now?: () => Date;
}

class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

const notFound = () => new HttpError(404, "not_found", "not found");

interface FileRow {
  id: string;
  path: string;
  version_id: string;
  size: string;
  sha256: string;
  media_type: string;
  author_user: string;
  author_agent: string | null;
  author_run: string | null;
  sources: string[];
  created_at: Date;
  current: boolean;
}

function toEntry(r: FileRow): FileEntry {
  return {
    path: r.path,
    size: Number(r.size),
    mediaType: r.media_type,
    sha256: r.sha256,
    versionId: r.version_id,
    createdAt: r.created_at.toISOString(),
    author: { user: r.author_user, ...(r.author_agent ? { agent: r.author_agent } : {}), ...(r.author_run ? { runId: r.author_run } : {}) },
    sources: r.sources ?? [],
  };
}

function runFolder(c: Caller): string {
  return `artifacts/${c.agentId ?? "unknown"}/${encodeURIComponent(c.runId ?? "unknown")}/`;
}

const canMemberRead = (c: Caller): boolean => c.role === "owner" || c.role === "editor" || c.role === "viewer";
const canMemberWrite = (c: Caller): boolean => c.role === "owner" || c.role === "editor";

/**
 * Space service (`user-space` spec; API — `docs/api/space.md`). Every call checks both the capability token
 * and current grants in the database; foreign resources return 404 to avoid leaking their existence.
 */
export function buildSpaceServer(opts: SpaceServerOptions): FastifyInstance {
  const { db, objects } = opts;
  const now = opts.now ?? (() => new Date());
  // 16 MiB bodyLimit gives headroom for JSON-escaped 10 MiB single-file HTML artifacts.
  const app = Fastify({ logger: false, bodyLimit: 16 * 1024 * 1024 });

  app.setErrorHandler((e, _req, reply) => {
    if (e instanceof HttpError) return reply.code(e.status).send({ code: e.code, message: e.message });
    if ((e as { validation?: unknown }).validation || (e as { name?: string }).name === "ZodError") {
      return reply.code(400).send({ code: "invalid_request", message: (e as Error).message });
    }
    return reply.code(500).send({ code: "internal", message: "internal error" });
  });

  const bearer = (req: FastifyRequest): string => {
    const h = req.headers.authorization ?? "";
    if (!h.startsWith("Bearer ")) throw new HttpError(401, "unauthorized", "token required");
    return h.slice(7);
  };
  const technical = (req: FastifyRequest): void => {
    if (!opts.technicalTokens.includes(bearer(req))) throw new HttpError(401, "unauthorized", "technical account token required");
  };
  const caller = async (req: FastifyRequest): Promise<Caller> => {
    let claims;
    try {
      claims = await opts.verifier.verifySpaceCaller(bearer(req));
    } catch {
      throw new HttpError(401, "unauthorized", "valid capability or space token required");
    }
    if ("run_id" in claims) {
      const harness = claims.agent.id === HARNESS_AGENT_ID;
      const spaceId = claims.space_id ? toSpaceId(claims.space_id) : toSpaceId(claims.sub);
      const role: SpaceRole = harness ? (claims.space_role ?? "owner") : "agent";
      return {
        tenant: claims.tenant,
        spaceId,
        user: claims.sub,
        owner: claims.sub,
        role,
        runId: claims.run_id,
        agentId: claims.agent.id,
        harness,
      };
    }
    return {
      tenant: claims.tenant,
      spaceId: toSpaceId(claims.space_id),
      user: claims.sub,
      owner: claims.sub,
      role: claims.space_role,
      harness: false,
    };
  };

  /** Path read permission: Space members (owner/editor/viewer) — everything; agent — run directory or active grant. */
  const canRead = async (q: pg.PoolClient, c: Caller, path: string): Promise<boolean> => {
    if (canMemberRead(c)) return true;
    if (c.runId && c.agentId && path.startsWith(runFolder(c))) return true;
    if (!c.runId) return false;
    const r = await q.query<{ resource: string }>(
      "SELECT resource FROM grants WHERE run_id = $1 AND revoked_at IS NULL AND expires_at > $2",
      [c.runId, now()],
    );
    return r.rows.some(({ resource }) => {
      const prefix = resource.slice("files:".length);
      return path === prefix || (prefix.endsWith("/") && path.startsWith(prefix));
    });
  };

  const currentFile = async (q: pg.PoolClient, path: string): Promise<FileRow | undefined> =>
    (await q.query<FileRow>("SELECT * FROM files WHERE path = $1 AND current AND deleted_at IS NULL", [path])).rows[0];

  const checkQuota = async (q: pg.PoolClient, addBytes: number): Promise<void> => {
    const s = (await q.query<{ quota_bytes: string; quota_files: number }>("SELECT quota_bytes, quota_files FROM spaces")).rows[0];
    if (!s) throw new HttpError(404, "not_found", "space does not exist");
    const u = (await q.query<{ bytes: string; files: string }>(
      "SELECT coalesce(sum(size), 0) AS bytes, count(*) AS files FROM files WHERE current AND deleted_at IS NULL",
    )).rows[0] as { bytes: string; files: string };
    if (Number(u.bytes) + addBytes > Number(s.quota_bytes) || Number(u.files) + 1 > s.quota_files) {
      throw new HttpError(413, "quota_exceeded", "space quota would be exceeded");
    }
  };

  /** New file version: the previous version remains accessible to members with read permission ("File Versions" spec). */
  const storeFile = async (
    q: pg.PoolClient,
    c: { tenant: string; spaceId: string; user: string },
    path: string,
    meta: { versionId: string; size: number; sha256: string; mediaType: string; authorUser: string; authorAgent?: string; authorRun?: string; sources: string[] },
  ): Promise<FileRow> => {
    await q.query("UPDATE files SET current = false WHERE path = $1 AND current", [path]);
    return (
      await q.query<FileRow>(
        `INSERT INTO files (tenant, space_id, owner, path, version_id, size, sha256, media_type, author_user, author_agent, author_run, sources)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING *`,
        [c.tenant, c.spaceId, c.user, path, meta.versionId, meta.size, meta.sha256, meta.mediaType, meta.authorUser, meta.authorAgent ?? null, meta.authorRun ?? null, JSON.stringify(meta.sources)],
      )
    ).rows[0] as FileRow;
  };

  app.get("/healthz", async () => "ok");

  app.post("/v1/spaces", async (req) => {
    technical(req);
    const b = CreateSpaceRequest.parse(req.body);
    const spaceId = toSpaceId(b.spaceId ?? (b.user as string));
    const kind = b.kind ?? (spaceId.startsWith("shared:") ? "shared" : "personal");
    const ownerUser = b.user ?? (kind === "personal" ? spaceId.slice("personal:".length) : null);
    return db.as(b.tenant, spaceId, async (q) => {
      const r = b.quotaBytes
        ? await q.query(
            "INSERT INTO spaces (tenant, space_id, kind, owner_user, owner, quota_bytes) VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (tenant, space_id) DO NOTHING",
            [b.tenant, spaceId, kind, ownerUser, ownerUser, b.quotaBytes],
          )
        : await q.query(
            "INSERT INTO spaces (tenant, space_id, kind, owner_user, owner) VALUES ($1, $2, $3, $4, $5) ON CONFLICT (tenant, space_id) DO NOTHING",
            [b.tenant, spaceId, kind, ownerUser, ownerUser],
          );
      // Repeated provisioning does not create a second space, but applies the quota.
      if (r.rowCount === 0 && b.quotaBytes) await q.query("UPDATE spaces SET quota_bytes = $1", [b.quotaBytes]);
      return { created: r.rowCount === 1 };
    });
  });

  app.get("/v1/quota", async (req) => {
    const c = await caller(req);
    if (!canMemberRead(c)) throw new HttpError(403, "forbidden", "quota requires space membership");
    return db.as(c.tenant, c.spaceId, async (q) => {
      const s = (await q.query<{ quota_bytes: string; quota_files: number; inbox_retention_days: number }>("SELECT * FROM spaces")).rows[0];
      if (!s) throw notFound();
      const u = (await q.query<{ bytes: string; files: string }>("SELECT coalesce(sum(size),0) AS bytes, count(*) AS files FROM files WHERE current AND deleted_at IS NULL")).rows[0] as { bytes: string; files: string };
      return { usedBytes: Number(u.bytes), maxBytes: Number(s.quota_bytes), files: Number(u.files), maxFiles: s.quota_files, inboxRetentionDays: s.inbox_retention_days };
    });
  });

  app.get<{ Querystring: { prefix?: string } }>("/v1/files", async (req) => {
    const c = await caller(req);
    const prefix = req.query.prefix ?? "";
    return db.as(c.tenant, c.spaceId, async (q) => {
      const rows = (await q.query<FileRow>("SELECT * FROM files WHERE current AND deleted_at IS NULL AND path LIKE $1 ORDER BY path", [`${prefix.replace(/[%_]/g, "\\$&")}%`])).rows;
      const visible: FileEntry[] = [];
      for (const r of rows) if (await canRead(q, c, r.path)) visible.push(toEntry(r));
      return { entries: visible };
    });
  });

  app.get<{ Querystring: { path: string } }>("/v1/files/versions", async (req) => {
    const c = await caller(req);
    if (!canMemberRead(c)) throw notFound();
    const path = SpacePath.parse(req.query.path);
    return db.as(c.tenant, c.spaceId, async (q) => {
      const rows = (await q.query<FileRow>("SELECT * FROM files WHERE path = $1 ORDER BY created_at DESC", [path])).rows;
      if (rows.length === 0) throw notFound();
      return {
        path,
        versions: rows.map((r) => ({ versionId: r.version_id, size: Number(r.size), createdAt: r.created_at.toISOString(), author: toEntry(r).author, current: r.current })),
      };
    });
  });

  const isTextual = (mediaType: string): boolean => /^text\/|json|xml|csv|markdown|yaml/i.test(mediaType);

  app.post("/v1/files/read", async (req) => {
    const c = await caller(req);
    const b = ReadFileRequest.parse(req.body);
    const row = await db.as(c.tenant, c.spaceId, async (q) => {
      if (!(await canRead(q, c, b.path))) throw notFound();
      if (b.versionId) return (await q.query<FileRow>("SELECT * FROM files WHERE path = $1 AND version_id = $2", [b.path, b.versionId])).rows[0];
      return currentFile(q, b.path);
    });
    if (!row) throw notFound();
    // For PDF, DOCX, XLSX from the client, extracted text sits nearby (`.derived/{path}.txt`): the model reads it.
    const derived = b.versionId || isTextual(row.media_type) ? undefined : await db.as(c.tenant, c.spaceId, (q) => currentFile(q, `.derived/${row.path}.txt`));
    if (!derived && /^image\//i.test(row.media_type) && !/svg/i.test(row.media_type)) {
      throw new HttpError(422, "binary_image", `File ${row.path} is an image (${row.media_type}); use image.analyze to inspect its contents.`);
    }
    const source = derived ?? row;
    const text = new TextDecoder().decode(await objects.get(objects.key(c.tenant, c.spaceId, source.path), source.version_id === "null" ? undefined : source.version_id));
    const length = b.length ?? 65_536;
    return { path: row.path, text: text.slice(b.offset, b.offset + length), offset: b.offset, total: text.length, truncated: b.offset + length < text.length, untrusted: true as const };
  });

  app.post("/v1/files/write", async (req) => {
    const c = await caller(req);
    if (!canMemberWrite(c)) throw new HttpError(403, "forbidden", "write requires owner or editor role");
    const b = WriteFileRequest.parse(req.body);
    return db.as(c.tenant, c.spaceId, async (q) => {
      await checkQuota(q, Buffer.byteLength(b.content, "utf8"));
      const put = await objects.put(objects.key(c.tenant, c.spaceId, b.path), b.content, b.mediaType);
      return toEntry(await storeFile(q, c, b.path, { ...put, mediaType: b.mediaType, authorUser: c.user, authorAgent: c.agentId, authorRun: c.runId, sources: b.sources }));
    });
  });

  app.delete<{ Querystring: { path: string } }>("/v1/files", async (req) => {
    const c = await caller(req);
    if (!canMemberWrite(c)) throw new HttpError(403, "forbidden", "delete requires owner or editor role");
    const path = SpacePath.parse(req.query.path);
    await db.as(c.tenant, c.spaceId, async (q) => {
      const r = await q.query("UPDATE files SET deleted_at = now() WHERE path = $1 AND current AND deleted_at IS NULL", [path]);
      if (r.rowCount === 0) throw notFound();
    });
    await objects.remove(objects.key(c.tenant, c.spaceId, path)); // versions remain in the bucket
    return { path, deleted: true as const };
  });

  app.post("/v1/files/download-url", async (req) => {
    const c = await caller(req);
    const b = DownloadUrlRequest.parse(req.body);
    const row = await db.as(c.tenant, c.spaceId, async (q) => ((await canRead(q, c, b.path)) ? currentFile(q, b.path) : undefined));
    if (!row) throw notFound();
    const ttl = opts.downloadTtlSec ?? 300;
    const url = await objects.downloadUrl(objects.key(c.tenant, c.spaceId, row.path), ttl, b.versionId ?? (row.version_id === "null" ? undefined : row.version_id));
    return { url, expiresAt: new Date(now().getTime() + ttl * 1000).toISOString() };
  });

  app.post("/v1/uploads", async (req) => {
    const c = await caller(req);
    if (!canMemberWrite(c)) throw new HttpError(403, "forbidden", "uploads require owner or editor role");
    const b = CreateUploadRequest.parse(req.body);
    const ttl = opts.uploadTtlSec ?? 600;
    return db.as(c.tenant, c.spaceId, async (q) => {
      const existing = (await q.query<{ id: string; object_key: string; max_bytes: string; expires_at: Date }>("SELECT * FROM uploads WHERE idempotency_key = $1", [b.idempotencyKey])).rows[0];
      if (existing) {
        // Retrying the call with the same key returns the same upload.
        return { uploadId: existing.id, url: await objects.uploadUrl(existing.object_key, ttl), expiresAt: existing.expires_at.toISOString(), maxBytes: Number(existing.max_bytes) };
      }
      await checkQuota(q, b.maxBytes);
      const id = randomUUID();
      const objectKey = objects.key(c.tenant, c.spaceId, b.targetPath);
      const expiresAt = new Date(now().getTime() + ttl * 1000);
      await q.query("INSERT INTO uploads (id, tenant, space_id, owner, target_path, object_key, max_bytes, idempotency_key, expires_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)", [
        id, c.tenant, c.spaceId, c.user, b.targetPath, objectKey, b.maxBytes, b.idempotencyKey, expiresAt,
      ]);
      return { uploadId: id, url: await objects.uploadUrl(objectKey, ttl), expiresAt: expiresAt.toISOString(), maxBytes: b.maxBytes };
    });
  });

  app.post<{ Params: { uploadId: string } }>("/v1/uploads/:uploadId/confirm", async (req) => {
    const c = await caller(req);
    if (!canMemberWrite(c)) throw new HttpError(403, "forbidden", "upload confirmation requires owner or editor role");
    const b = ConfirmUploadRequest.parse(req.body);
    return db.as(c.tenant, c.spaceId, async (q) => {
      const up = (await q.query<{ id: string; target_path: string; object_key: string; max_bytes: string; file_id: string | null }>("SELECT * FROM uploads WHERE id = $1 FOR UPDATE", [req.params.uploadId])).rows[0];
      if (!up) throw notFound();
      if (up.file_id) {
        // Repeated confirmation (device response lost, call retried) yields the same catalog entry.
        return toEntry((await q.query<FileRow>("SELECT * FROM files WHERE id = $1", [up.file_id])).rows[0] as FileRow);
      }
      const head = await objects.head(up.object_key);
      if (!head) throw new HttpError(409, "upload_mismatch", "the object was not uploaded");
      const bytes = await objects.get(up.object_key, head.versionId === "null" ? undefined : head.versionId);
      const sha = createHash("sha256").update(bytes).digest("hex");
      if (bytes.byteLength !== b.size || sha !== b.sha256 || bytes.byteLength > Number(up.max_bytes)) {
        throw new HttpError(409, "upload_mismatch", "uploaded object does not match the reported size and hash");
      }
      const row = await storeFile(q, c, up.target_path, { versionId: head.versionId, size: b.size, sha256: sha, mediaType: head.mediaType, authorUser: c.user, authorRun: c.runId, sources: ["device"] });
      await q.query("UPDATE uploads SET file_id = $1 WHERE id = $2", [row.id, up.id]);
      return toEntry(row);
    });
  });

  app.post("/v1/artifacts", async (req) => {
    const c = await caller(req);
    if (!c.runId || !c.agentId) throw new HttpError(403, "forbidden", "artifacts require an agent or harness run token");
    const b = SaveArtifactRequest.parse(req.body);
    const path = runFolder(c) + b.name;
    return db.as(c.tenant, c.spaceId, async (q) => {
      await checkQuota(q, Buffer.byteLength(b.content, "utf8"));
      const put = await objects.put(objects.key(c.tenant, c.spaceId, path), b.content, b.mediaType);
      const file = await storeFile(q, c, path, { ...put, mediaType: b.mediaType, authorUser: c.user, authorAgent: c.agentId, authorRun: c.runId, sources: b.sources });
      const tags = b.tags ?? [];
      const a = (
        await q.query<{ id: string; created_at: Date; pinned: boolean; pinned_by: string | null; pinned_at: Date | null; thread_id: string | null; tags: string[] }>(
          "INSERT INTO artifacts (tenant, space_id, owner, file_id, type, title, thread_id, tags) VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb) RETURNING id, created_at, pinned, pinned_by, pinned_at, thread_id, tags",
          [c.tenant, c.spaceId, c.user, file.id, b.mediaType, b.title, b.threadId ?? null, JSON.stringify(tags)],
        )
      ).rows[0] as { id: string; created_at: Date; pinned: boolean; pinned_by: string | null; pinned_at: Date | null; thread_id: string | null; tags: string[] };
      return {
        id: a.id,
        type: b.mediaType,
        title: b.title,
        path,
        author: toEntry(file).author,
        sources: b.sources,
        createdAt: a.created_at.toISOString(),
        pinned: a.pinned,
        pinnedBy: a.pinned_by,
        pinnedAt: a.pinned_at?.toISOString() ?? null,
        threadId: a.thread_id,
        tags: a.tags ?? [],
      };
    });
  });

  app.post<{ Params: { artifactId: string } }>("/v1/artifacts/:artifactId/pin", async (req) => {
    const c = await caller(req);
    if (!canMemberWrite(c)) throw new HttpError(403, "forbidden", "pinning artifacts requires owner or editor role");
    const b = PinArtifactRequest.parse(req.body);
    return db.as(c.tenant, c.spaceId, async (q) => {
      const updated = await q.query<{
        id: string;
        file_id: string;
        pinned: boolean;
        pinned_by: string | null;
        pinned_at: Date | null;
        thread_id: string | null;
        tags: string[];
      }>(
        `UPDATE artifacts
            SET pinned = $1,
                pinned_by = $2,
                pinned_at = CASE WHEN $1 THEN $3::timestamptz ELSE NULL END,
                tags = COALESCE($4::jsonb, tags)
          WHERE id = $5
          RETURNING id, file_id, pinned, pinned_by, pinned_at, thread_id, tags`,
        [b.pinned, b.pinned ? c.user : null, now().toISOString(), b.tags !== undefined ? JSON.stringify(b.tags) : null, req.params.artifactId],
      );
      const row = updated.rows[0];
      if (!row) throw notFound();
      const file = (await q.query<{ path: string }>("SELECT path FROM files WHERE id = $1", [row.file_id])).rows[0];
      if (!file) throw notFound();
      return PinArtifactResponse.parse({
        id: row.id,
        path: file.path,
        pinned: row.pinned,
        pinnedBy: row.pinned_by,
        pinnedAt: row.pinned_at?.toISOString() ?? null,
        threadId: row.thread_id,
        tags: row.tags ?? [],
      });
    });
  });

  app.post("/v1/grants", async (req) => {
    const token = bearer(req);
    if (opts.technicalTokens.includes(token)) {
      const raw = req.body as { tenant?: string; spaceId?: string; owner?: string };
      const tenant = typeof raw?.tenant === "string" && raw.tenant ? raw.tenant : "";
      const rawSpace = raw?.spaceId ?? raw?.owner ?? "";
      if (!tenant || !rawSpace) throw new HttpError(400, "invalid_request", "tenant and spaceId are required");
      const spaceId = toSpaceId(rawSpace);
      const b = CreateGrantRequest.parse(req.body);
      return db.as(tenant, spaceId, async (q) => {
        const g = (
          await q.query("INSERT INTO grants (tenant, space_id, owner, run_id, resource, expires_at) VALUES ($1,$2,$3,$4,$5,$6) RETURNING *", [
            tenant,
            spaceId,
            raw?.owner ?? spaceId,
            b.runId,
            b.resource,
            b.expiresAt,
          ])
        ).rows[0];
        return grantOut(g);
      });
    }
    const c = await caller(req);
    if (!canMemberWrite(c)) throw new HttpError(403, "forbidden", "grants are created by owner or editor");
    const b = CreateGrantRequest.parse(req.body);
    return db.as(c.tenant, c.spaceId, async (q) => {
      const g = (await q.query("INSERT INTO grants (tenant, space_id, owner, run_id, resource, expires_at) VALUES ($1,$2,$3,$4,$5,$6) RETURNING *", [c.tenant, c.spaceId, c.user, b.runId, b.resource, b.expiresAt])).rows[0];
      return grantOut(g);
    });
  });

  app.delete<{ Params: { grantId: string } }>("/v1/grants/:grantId", async (req) => {
    const c = await caller(req);
    if (!canMemberWrite(c)) throw new HttpError(403, "forbidden", "grants are revoked by owner or editor");
    return db.as(c.tenant, c.spaceId, async (q) => {
      const g = (await q.query("UPDATE grants SET revoked_at = coalesce(revoked_at, now()) WHERE id = $1 RETURNING *", [req.params.grantId])).rows[0];
      if (!g) throw notFound();
      return grantOut(g);
    });
  });

  app.post<{ Params: { runId: string }; Body: { tenant: string; spaceId?: string; owner?: string } }>("/v1/runs/:runId/close", async (req) => {
    technical(req);
    const b = req.body as { tenant: string; spaceId?: string; owner?: string };
    const spaceId = toSpaceId(b.spaceId ?? b.owner ?? "");
    return db.as(b.tenant, spaceId, async (q) => {
      const r = await q.query("UPDATE grants SET revoked_at = now() WHERE run_id = $1 AND revoked_at IS NULL", [req.params.runId]);
      return { runId: req.params.runId, revokedGrants: r.rowCount ?? 0 };
    });
  });

  app.get<{ Params: { tenant: string; spaceId: string } }>("/v1/internal/spaces/:tenant/:spaceId/summary", async (req) => {
    technical(req);
    const { tenant, spaceId } = req.params;
    return db.as(tenant, spaceId, async (q) => {
      const s = (await q.query<{ quota_bytes: string }>("SELECT quota_bytes FROM spaces")).rows[0];
      if (!s) throw notFound();
      const u = (
        await q.query<{ bytes: string; files: string }>("SELECT coalesce(sum(size), 0) AS bytes, count(*) AS files FROM files WHERE current AND deleted_at IS NULL")
      ).rows[0] as { bytes: string; files: string };
      const a = (
        await q.query<{ artifacts: string }>("SELECT count(*) AS artifacts FROM artifacts a JOIN files f ON f.id = a.file_id WHERE f.current AND f.deleted_at IS NULL")
      ).rows[0] as { artifacts: string };
      const g = (
        await q.query<{ grants: string }>("SELECT count(*) AS grants FROM grants WHERE revoked_at IS NULL AND expires_at > $1", [now()])
      ).rows[0] as { grants: string };
      return SpaceSummaryResponse.parse({
        spaceId,
        usedBytes: Number(u.bytes),
        maxBytes: Number(s.quota_bytes),
        fileCount: Number(u.files),
        artifactCount: Number(a.artifacts),
        activeGrantCount: Number(g.grants),
      });
    });
  });

  return app;
}

function grantOut(g: { id: string; run_id: string; resource: string; permission: string; expires_at: Date; revoked_at: Date | null }) {
  return { id: g.id, runId: g.run_id, resource: g.resource, permission: "read" as const, expiresAt: g.expires_at.toISOString(), revokedAt: g.revoked_at?.toISOString() ?? null };
}

/** Deletes files from `inbox/` older than the role retention period ("Space Quotas" spec). */
export async function purgeExpiredInbox(db: SpaceDb, objects: ObjectStore, tenant: string, owner: string, now = new Date()): Promise<string[]> {
  const removed = await db.as(tenant, owner, async (q) => {
    const s = (await q.query<{ inbox_retention_days: number }>("SELECT inbox_retention_days FROM spaces")).rows[0];
    if (!s) return [];
    const cutoff = new Date(now.getTime() - s.inbox_retention_days * 86_400_000);
    const r = await q.query<{ path: string }>(
      "UPDATE files SET deleted_at = $1 WHERE path LIKE 'inbox/%' AND current AND deleted_at IS NULL AND created_at < $2 RETURNING path",
      [now, cutoff],
    );
    return r.rows.map((x) => x.path);
  });
  for (const p of removed) await objects.remove(objects.key(tenant, owner, p));
  return removed;
}
