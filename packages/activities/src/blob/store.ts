import { GetObjectCommand, NoSuchKey, PutObjectCommand, S3Client, type S3ClientConfig } from "@aws-sdk/client-s3";

/** Хранилище объектов платформы по ссылкам `blob://…` (инструкции, скиллы, крупные результаты). */
export interface BlobStore {
  /** Текст объекта; `BlobNotFoundError`, если объекта нет. */
  getText(ref: string): Promise<string>;
  putText(ref: string, text: string, contentType?: string): Promise<void>;
}

export class BlobNotFoundError extends Error {
  constructor(readonly ref: string) {
    super(`blob not found: ${ref}`);
    this.name = "BlobNotFoundError";
  }
}

const BLOB = /^blob:\/\/(.+)$/;

export function blobKey(ref: string): string {
  const m = BLOB.exec(ref);
  if (!m?.[1]) throw new Error(`not a blob reference: ${ref}`);
  return m[1];
}

export class MemoryBlobStore implements BlobStore {
  readonly objects = new Map<string, string>();
  async getText(ref: string): Promise<string> {
    const v = this.objects.get(blobKey(ref));
    if (v === undefined) throw new BlobNotFoundError(ref);
    return v;
  }
  async putText(ref: string, text: string): Promise<void> {
    this.objects.set(blobKey(ref), text);
  }
}

export interface S3BlobStoreOptions {
  readonly bucket: string;
  /** Префикс ключей платформы внутри бакета. */
  readonly prefix?: string;
  readonly client?: S3Client;
  readonly config?: S3ClientConfig;
}

/** Хранилище на S3-совместимом сервисе (на стенде — SeaweedFS). */
export class S3BlobStore implements BlobStore {
  private readonly s3: S3Client;
  private readonly prefix: string;
  constructor(private readonly opts: S3BlobStoreOptions) {
    this.s3 = opts.client ?? new S3Client({ forcePathStyle: true, region: "us-east-1", ...opts.config });
    this.prefix = opts.prefix ?? "platform/";
  }

  async getText(ref: string): Promise<string> {
    try {
      const res = await this.s3.send(new GetObjectCommand({ Bucket: this.opts.bucket, Key: this.prefix + blobKey(ref) }));
      return (await res.Body?.transformToString("utf-8")) ?? "";
    } catch (e) {
      if (e instanceof NoSuchKey || (e as { name?: string }).name === "NoSuchKey") throw new BlobNotFoundError(ref);
      throw e;
    }
  }

  async putText(ref: string, text: string, contentType = "text/plain; charset=utf-8"): Promise<void> {
    await this.s3.send(
      new PutObjectCommand({ Bucket: this.opts.bucket, Key: this.prefix + blobKey(ref), Body: text, ContentType: contentType }),
    );
  }
}
