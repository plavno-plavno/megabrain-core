/**
 * Чтение секретов из хранилища с API Vault (на стенде — OpenBao), движок KV v2.
 * Секрет запрашивается в момент вызова и не кэшируется дольше `ttlMs` (концепт 7.2).
 */
export interface SecretReader {
  /** Ссылка `путь#поле`. */
  read(ref: string): Promise<string>;
}

export class SecretNotFoundError extends Error {
  constructor(readonly ref: string) {
    super(`secret ${ref} not found`);
    this.name = "SecretNotFoundError";
  }
}

export interface VaultOptions {
  readonly address: string;
  readonly token: string;
  readonly mount?: string;
  readonly ttlMs?: number;
  readonly fetch?: typeof fetch;
}

export class VaultSecretReader implements SecretReader {
  private readonly cache = new Map<string, { value: string; until: number }>();
  constructor(private readonly opts: VaultOptions) {}

  async read(ref: string): Promise<string> {
    const cached = this.cache.get(ref);
    if (cached && cached.until > Date.now()) return cached.value;
    const [path, field] = ref.split("#");
    if (!path || !field) throw new Error(`invalid secret reference ${ref}`);
    const mount = this.opts.mount ?? "secret";
    const res = await (this.opts.fetch ?? fetch)(`${this.opts.address}/v1/${mount}/data/${path}`, {
      headers: { "x-vault-token": this.opts.token },
      signal: AbortSignal.timeout(5_000),
    });
    if (res.status === 404) throw new SecretNotFoundError(ref);
    if (!res.ok) throw new Error(`secret store returned HTTP ${res.status}`);
    const body = (await res.json()) as { data?: { data?: Record<string, unknown> } };
    const value = body.data?.data?.[field];
    if (typeof value !== "string") throw new SecretNotFoundError(ref);
    this.cache.set(ref, { value, until: Date.now() + (this.opts.ttlMs ?? 60_000) });
    return value;
  }
}

export class MemorySecretReader implements SecretReader {
  constructor(private readonly values: Record<string, string>) {}
  async read(ref: string): Promise<string> {
    const v = this.values[ref];
    if (v === undefined) throw new SecretNotFoundError(ref);
    return v;
  }
}
