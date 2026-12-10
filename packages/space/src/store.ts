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

/** Применяет SQL-миграции административной ролью (роль сервиса создаётся первой миграцией). */
export async function migrate(adminUrl: string): Promise<void> {
  const client = new pg.Client({ connectionString: adminUrl });
  await client.connect();
  try {
    const dir = fileURLToPath(new URL("./migrations/", import.meta.url));
    for (const f of (await readdir(dir)).filter((x) => x.endsWith(".sql")).sort()) {
      await client.query(await readFile(dir + f, "utf8"));
    }
  } finally {
    await client.end();
  }
}

/** Преобразует идентификатор владельца (`user:42`) или `spaceId` (`personal:*`/`shared:*`) в канонический `space_id`. */
export function toSpaceId(ownerOrSpaceId: string): string {
  if (!ownerOrSpaceId) throw new Error("spaceId is required");
  if (ownerOrSpaceId.startsWith("personal:") || ownerOrSpaceId.startsWith("shared:")) return ownerOrSpaceId;
  return `personal:${ownerOrSpaceId}`;
}

/** База каталога: каждая операция — транзакция с `mb.tenant` и `mb.space`, по ним работает защита строк. */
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
  /** Адрес хранилища, доступный устройствам пользователей, для ссылок загрузки и скачивания. */
  readonly publicEndpoint?: string;
}

/** Объекты пространства в бакете с версионированием: `space/{tenant}/{owner}/{путь}` (design, решение 10). */
export class ObjectStore {
  private readonly s3: S3Client;
  private readonly signer: S3Client;
  constructor(private readonly opts: ObjectStoreOptions) {
    // Контрольные суммы SDK по умолчанию попадают в подписанные ссылки и ломают загрузку с устройства: только при необходимости.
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

  /** Ссылка на загрузку ровно этого объекта; подпись покрывает ключ, другой объект по ней не записать. */
  uploadUrl(key: string, expiresSec: number): Promise<string> {
    return getSignedUrl(this.signer, new PutObjectCommand({ Bucket: this.opts.bucket, Key: key }), { expiresIn: expiresSec });
  }

  downloadUrl(key: string, expiresSec: number, versionId?: string): Promise<string> {
    return getSignedUrl(this.signer, new GetObjectCommand({ Bucket: this.opts.bucket, Key: key, ...(versionId ? { VersionId: versionId } : {}) }), {
      expiresIn: expiresSec,
    });
  }
}
