import { GetObjectCommand, NoSuchKey, PutObjectCommand, S3Client, type S3ClientConfig } from "@aws-sdk/client-s3";

/** Platform object storage addressed by `blob://…` URIs (instructions, skills, large results). */
export interface BlobStore {
  /** Object text; throws `BlobNotFoundError` if the object does not exist. */
  getText(ref: string): Promise<string>;
  putText(ref: string, text: string, contentType?: string): Promise<void>;
  getBytes(ref: string): Promise<Uint8Array>;
  putBytes(ref: string, bytes: Uint8Array, contentType?: string): Promise<void>;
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
  readonly objects = new Map<string, Uint8Array>();
  async getText(ref: string): Promise<string> {
    return new TextDecoder().decode(await this.getBytes(ref));
  }
  async putText(ref: string, text: string): Promise<void> {
    this.objects.set(blobKey(ref), new TextEncoder().encode(text));
  }
  async getBytes(ref: string): Promise<Uint8Array> {
    const v = this.objects.get(blobKey(ref));
    if (v === undefined) throw new BlobNotFoundError(ref);
    return v;
  }
  async putBytes(ref: string, bytes: Uint8Array): Promise<void> {
    this.objects.set(blobKey(ref), bytes);
  }
}

export interface S3BlobStoreOptions {
  readonly bucket: string;
  /** Platform key prefix inside the bucket. */
  readonly prefix?: string;
  readonly client?: S3Client;
  readonly config?: S3ClientConfig;
}

/** Storage backed by an S3-compatible service (SeaweedFS in the testbed). */
export class S3BlobStore implements BlobStore {
  private readonly s3: S3Client;
  private readonly prefix: string;
  constructor(private readonly opts: S3BlobStoreOptions) {
    this.s3 = opts.client ?? new S3Client({ forcePathStyle: true, region: "us-east-1", ...opts.config });
    this.prefix = opts.prefix ?? "platform/";
  }

  get client(): S3Client {
    return this.s3;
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

  async getBytes(ref: string): Promise<Uint8Array> {
    try {
      const res = await this.s3.send(new GetObjectCommand({ Bucket: this.opts.bucket, Key: this.prefix + blobKey(ref) }));
      return (await res.Body?.transformToByteArray()) ?? new Uint8Array();
    } catch (e) {
      if (e instanceof NoSuchKey || (e as { name?: string }).name === "NoSuchKey") throw new BlobNotFoundError(ref);
      throw e;
    }
  }

  async putBytes(ref: string, bytes: Uint8Array, contentType = "application/octet-stream"): Promise<void> {
    await this.s3.send(new PutObjectCommand({ Bucket: this.opts.bucket, Key: this.prefix + blobKey(ref), Body: bytes, ContentType: contentType }));
  }

  async putText(ref: string, text: string, contentType = "text/plain; charset=utf-8"): Promise<void> {
    await this.s3.send(
      new PutObjectCommand({ Bucket: this.opts.bucket, Key: this.prefix + blobKey(ref), Body: text, ContentType: contentType }),
    );
  }
}
