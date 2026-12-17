import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
  type S3ClientConfig,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import pg from "pg";

async function applySqlDir(client: pg.Client, relDir: string): Promise<void> {
  const dir = fileURLToPath(new URL(relDir, import.meta.url));
  for (const f of (await readdir(dir)).filter((x) => x.endsWith(".sql")).sort()) {
    await client.query(await readFile(dir + f, "utf8"));
  }
}

/** Applies primary OLTP Space migrations (`migrations/core/`). Does NOT require `pgvector`. */
export async function migrateCore(adminUrl: string): Promise<void> {
  const client = new pg.Client({ connectionString: adminUrl });
  await client.connect();
  try {
    await applySqlDir(client, "./migrations/core/");
  } finally {
    await client.end();
  }
}

/** Applies isolated Context & Vector migrations (`migrations/context/`, requires `pgvector`). */
export async function migrateContext(adminUrl: string): Promise<void> {
  const client = new pg.Client({ connectionString: adminUrl });
  await client.connect();
  try {
    await applySqlDir(client, "./migrations/context/");
  } finally {
    await client.end();
  }
}

/**
 * Applies SQL migrations using an admin role:
 * - Always applies `migrations/core/` on `adminUrl` (zero `pgvector` requirement on OLTP DB).
 * - When `contextAdminUrl` is provided, applies `migrations/context/` on that dedicated DB.
 * - Otherwise applies `migrations/context/` on `adminUrl` if `includeContext` is true or `pgvector` is installed.
 */
export async function migrate(
  adminUrl: string,
  opts?: { readonly contextAdminUrl?: string; readonly includeContext?: boolean },
): Promise<{ readonly contextMigrated: boolean }> {
  await migrateCore(adminUrl);
  if (opts?.contextAdminUrl) {
    await migrateContext(opts.contextAdminUrl);
    return { contextMigrated: true };
  }
  if (opts?.includeContext) {
    await migrateContext(adminUrl);
    return { contextMigrated: true };
  }
  const probe = new pg.Client({ connectionString: adminUrl });
  await probe.connect();
  try {
    const ext = await probe.query<{ ok: number }>(
      `SELECT 1 AS ok FROM pg_available_extensions WHERE name = 'vector' LIMIT 1`,
    );
    if (ext.rowCount && ext.rowCount > 0) {
      await applySqlDir(probe, "./migrations/context/");
      return { contextMigrated: true };
    }
    return { contextMigrated: false };
  } finally {
    await probe.end();
  }
}

/** Converts an owner ID (`user:42`) or `spaceId` (`personal:*`/`shared:*`/`dept:*`/`company:*`) to the canonical `space_id`. */
export function toSpaceId(ownerOrSpaceId: string): string {
  if (!ownerOrSpaceId) throw new Error("spaceId is required");
  if (
    ownerOrSpaceId.startsWith("personal:") ||
    ownerOrSpaceId.startsWith("shared:") ||
    ownerOrSpaceId.startsWith("dept:") ||
    ownerOrSpaceId.startsWith("company:")
  ) {
    return ownerOrSpaceId;
  }
  return `personal:${ownerOrSpaceId}`;
}

/** Catalog database: each operation is a transaction with `mb.tenant` and `mb.space`, which row-level security enforces on. */
export class SpaceDb {
  readonly pool: pg.Pool;
  constructor(url: string) {
    this.pool = new pg.Pool({ connectionString: url, max: 10 });
  }

  async as<T>(tenant: string, spaceIdOrOwner: string, fn: (q: pg.PoolClient) => Promise<T>): Promise<T> {
    const spaceId = toSpaceId(spaceIdOrOwner);
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT set_config('mb.tenant', $1, true), set_config('mb.space', $2, true)", [tenant, spaceId]);
      const result = await fn(client);
      await client.query("COMMIT");
      return result;
    } catch (e) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw e;
    } finally {
      client.release();
    }
  }

  close(): Promise<void> {
    return this.pool.end();
  }
}

export interface ObjectStoreOptions {
  readonly bucket: string;
  readonly config: S3ClientConfig;
  /** Storage endpoint reachable by user devices, used for upload and download links. */
  readonly publicEndpoint?: string;
}

/** Space objects in the versioned bucket: `space/{tenant}/{owner}/{path}` (design, decision 10). */
export class ObjectStore {
  private readonly s3: S3Client;
  private readonly signer: S3Client;
  constructor(private readonly opts: ObjectStoreOptions) {
    // Default SDK checksums end up in presigned URLs and break device uploads: only compute when required.
    const base = { forcePathStyle: true, region: "us-east-1", requestChecksumCalculation: "WHEN_REQUIRED", responseChecksumValidation: "WHEN_REQUIRED" } as const;
    this.s3 = new S3Client({ ...base, ...opts.config });
    this.signer = opts.publicEndpoint ? new S3Client({ ...base, ...opts.config, endpoint: opts.publicEndpoint }) : this.s3;
  }

  key(tenant: string, spaceIdOrOwner: string, path: string): string {
    const checkPart = (part: string) => {
      if (!part || part.includes("/") || part === "." || part === "..") {
        throw new Error(`invalid space key part ${part}`);
      }
    };
    checkPart(tenant);
    const spaceId = toSpaceId(spaceIdOrOwner);
    if (spaceId.startsWith("shared:")) {
      const id = spaceId.slice("shared:".length);
      checkPart(id);
      return `space/${tenant}/spaces/${id}/${path}`;
    }
    if (spaceId.startsWith("dept:")) {
      const id = spaceId.slice("dept:".length);
      checkPart(id);
      return `space/${tenant}/depts/${id}/${path}`;
    }
    if (spaceId.startsWith("company:")) {
      const id = spaceId.slice("company:".length);
      checkPart(id);
      return `space/${tenant}/company/${id}/${path}`;
    }
    const user = spaceId.slice("personal:".length);
    checkPart(user);
    return `space/${tenant}/${user}/${path}`;
  }

  async put(key: string, body: string | Uint8Array, mediaType: string): Promise<{ versionId: string; size: number; sha256: string }> {
    const bytes = typeof body === "string" ? Buffer.from(body, "utf8") : Buffer.from(body);
    const res = await this.s3.send(new PutObjectCommand({ Bucket: this.opts.bucket, Key: key, Body: bytes, ContentType: mediaType }));
    return { versionId: res.VersionId ?? "null", size: bytes.byteLength, sha256: createHash("sha256").update(bytes).digest("hex") };
  }

  async get(key: string, versionId?: string): Promise<Uint8Array> {
    const res = await this.s3.send(new GetObjectCommand({ Bucket: this.opts.bucket, Key: key, ...(versionId ? { VersionId: versionId } : {}) }));
    return (await res.Body?.transformToByteArray()) ?? new Uint8Array();
  }

  async head(key: string): Promise<{ size: number; versionId: string; mediaType: string } | undefined> {
    try {
      const h = await this.s3.send(new HeadObjectCommand({ Bucket: this.opts.bucket, Key: key }));
      return { size: Number(h.ContentLength ?? 0), versionId: h.VersionId ?? "null", mediaType: h.ContentType ?? "application/octet-stream" };
    } catch {
      return undefined;
    }
  }

  async remove(key: string): Promise<void> {
    await this.s3.send(new DeleteObjectCommand({ Bucket: this.opts.bucket, Key: key }));
  }

  /** Upload URL for this exact object; the signature covers the key, so another object cannot be written with it. */
  uploadUrl(key: string, expiresSec: number): Promise<string> {
    return getSignedUrl(this.signer, new PutObjectCommand({ Bucket: this.opts.bucket, Key: key }), { expiresIn: expiresSec });
  }

  downloadUrl(key: string, expiresSec: number, versionId?: string): Promise<string> {
    return getSignedUrl(this.signer, new GetObjectCommand({ Bucket: this.opts.bucket, Key: key, ...(versionId ? { VersionId: versionId } : {}) }), {
      expiresIn: expiresSec,
    });
  }
}
