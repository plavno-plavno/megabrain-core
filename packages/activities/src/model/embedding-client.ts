/**
 * OpenAI-compatible embeddings client (`space-context-stage-1`, Task 3.3).
 *
 * Reads configuration from Cortex `GET /internal/v1/llm-connections/embedding` (cached 30s,
 * invalidated immediately on `llm.embedding_model_changed`), reads API keys solely from OpenBao Vault
 * via `secretRef` (optional for `local` servers with `auth.mode === "none"`), supports dev env fallback
 * (`MB_EMBEDDING_URL`, `MB_EMBEDDING_MODEL`, `MB_EMBEDDING_API_KEY`, `MB_EMBEDDING_DIMS`), and batches
 * inputs by `batchSize`.
 */
import type { InternalEmbeddingConfig } from "@megabrain/contracts/cortex";
import type { SecretReader } from "../secrets/vault.js";

export class EmbeddingError extends Error {
  constructor(
    message: string,
    readonly retryable: boolean,
  ) {
    super(message);
    this.name = "EmbeddingError";
  }
}

export interface EmbeddingEnvFallback {
  readonly baseUrl: string;
  readonly model: string;
  readonly apiKey?: string;
  readonly dimensions?: number;
  readonly batchSize?: number;
  readonly maxInputTokens?: number;
}

export interface EmbeddingClientOptions {
  /** Fetches `InternalEmbeddingConfig` from Cortex (`/internal/v1/llm-connections/embedding`). */
  readonly getConfig: () => Promise<InternalEmbeddingConfig>;
  readonly secrets: SecretReader;
  /** Optional dev/standalone env fallback when Cortex returns `enabled: false`. */
  readonly envFallback?: EmbeddingEnvFallback;
  /** Config cache TTL in ms (default 30s). */
  readonly ttlMs?: number;
  /** HTTP timeout per batch in ms (default 30s). */
  readonly timeoutMs?: number;
  readonly now?: () => number;
  readonly fetch?: typeof fetch;
}

export interface EmbedBatchResult {
  readonly embeddings: number[][];
  readonly model: string;
  readonly dimensions: number;
  readonly generation: number;
}

export interface ResolvedEmbeddingRuntime {
  readonly enabled: true;
  readonly baseUrl: string;
  readonly model: string;
  readonly dimensions: number;
  readonly generation: number;
  readonly batchSize: number;
  readonly maxInputTokens: number;
  readonly apiKey?: string;
}

export function loadEmbeddingEnvFallback(env: NodeJS.ProcessEnv = process.env): EmbeddingEnvFallback | undefined {
  const baseUrl = env.MB_EMBEDDING_URL?.trim();
  const model = env.MB_EMBEDDING_MODEL?.trim();
  if (!baseUrl || !model) return undefined;
  const dimsRaw = env.MB_EMBEDDING_DIMS ? Number(env.MB_EMBEDDING_DIMS) : undefined;
  const batchRaw = env.MB_EMBEDDING_BATCH_SIZE ? Number(env.MB_EMBEDDING_BATCH_SIZE) : undefined;
  return {
    baseUrl,
    model,
    ...(env.MB_EMBEDDING_API_KEY ? { apiKey: env.MB_EMBEDDING_API_KEY } : {}),
    ...(dimsRaw && Number.isInteger(dimsRaw) && dimsRaw >= 64 && dimsRaw <= 4000 ? { dimensions: dimsRaw } : {}),
    ...(batchRaw && Number.isInteger(batchRaw) && batchRaw >= 1 && batchRaw <= 256 ? { batchSize: batchRaw } : {}),
  };
}

interface OpenAiEmbeddingResponse {
  data?: Array<{ index?: number; embedding?: unknown }>;
  error?: { message?: string };
}

export class EmbeddingClient {
  private readonly ttlMs: number;
  private readonly timeoutMs: number;
  private readonly now: () => number;
  private readonly fetchImpl: typeof fetch;
  private cache: { at: number; config: InternalEmbeddingConfig } | null = null;
  private loading: Promise<InternalEmbeddingConfig> | null = null;

  constructor(private readonly opts: EmbeddingClientOptions) {
    this.ttlMs = opts.ttlMs ?? 30_000;
    this.timeoutMs = opts.timeoutMs ?? 30_000;
    this.now = opts.now ?? Date.now;
    this.fetchImpl = opts.fetch ?? fetch;
  }

  /** Immediately invalidates cached Cortex config (called on `llm.embedding_model_changed`). */
  invalidateCache(): void {
    this.cache = null;
  }

  async getConfig(): Promise<InternalEmbeddingConfig> {
    if (this.cache && this.now() - this.cache.at < this.ttlMs) {
      return this.cache.config;
    }
    this.loading ??= this.opts
      .getConfig()
      .then((config) => {
        this.cache = { at: this.now(), config };
        return config;
      })
      .finally(() => {
        this.loading = null;
      });
    try {
      return await this.loading;
    } catch (e) {
      if (this.cache) return this.cache.config;
      throw new EmbeddingError(`embedding config unavailable: ${e instanceof Error ? e.message : String(e)}`, true);
    }
  }

  async resolveRuntime(): Promise<ResolvedEmbeddingRuntime | null> {
    let cfg: InternalEmbeddingConfig | null = null;
    try {
      cfg = await this.getConfig();
    } catch (e) {
      if (!this.opts.envFallback) throw e;
    }

    if (cfg && cfg.enabled && cfg.baseUrl && cfg.model) {
      const apiKey = cfg.secretRef ? await this.opts.secrets.read(cfg.secretRef) : undefined;
      return {
        enabled: true,
        baseUrl: cfg.baseUrl.replace(/\/+$/, ""),
        model: cfg.model,
        dimensions: cfg.dimensions ?? 0,
        generation: Math.max(1, cfg.generation),
        batchSize: Math.max(1, Math.min(256, cfg.batchSize || 32)),
        maxInputTokens: 8192,
        ...(apiKey ? { apiKey } : {}),
      };
    }

    const fb = this.opts.envFallback;
    if (fb) {
      return {
        enabled: true,
        baseUrl: fb.baseUrl.replace(/\/+$/, ""),
        model: fb.model,
        dimensions: fb.dimensions ?? 0,
        generation: 1,
        batchSize: Math.max(1, Math.min(256, fb.batchSize ?? 32)),
        maxInputTokens: Math.max(256, fb.maxInputTokens ?? 8192),
        ...(fb.apiKey ? { apiKey: fb.apiKey } : {}),
      };
    }

    return null;
  }

  /**
   * Computes embeddings for a list of strings in batches of `batchSize`.
   * Returns `null` when embeddings are disabled (lexical-only fallback mode).
   */
  async embedBatch(texts: readonly string[]): Promise<EmbedBatchResult | null> {
    const rt = await this.resolveRuntime();
    if (!rt) return null;
    if (texts.length === 0) {
      return {
        embeddings: [],
        model: rt.model,
        dimensions: rt.dimensions,
        generation: rt.generation,
      };
    }

    const allEmbeddings: number[][] = [];
    let detectedDims = rt.dimensions;

    for (let start = 0; start < texts.length; start += rt.batchSize) {
      const slice = texts.slice(start, start + rt.batchSize);
      const batchVectors = await this.requestBatch(rt, slice);
      for (const vec of batchVectors) {
        if (vec.length < 64 || vec.length > 4000) {
          throw new EmbeddingError(`unsupported embedding dimension ${vec.length} (expected 64..4000)`, false);
        }
        if (detectedDims === 0) {
          detectedDims = vec.length;
        } else if (vec.length !== detectedDims) {
          throw new EmbeddingError(`embedding dimension mismatch: expected ${detectedDims}, got ${vec.length}`, false);
        }
        allEmbeddings.push(vec);
      }
    }

    return {
      embeddings: allEmbeddings,
      model: rt.model,
      dimensions: detectedDims,
      generation: rt.generation,
    };
  }

  /** Computes a single query embedding, or `null` if embeddings are disabled. */
  async embedQuery(query: string): Promise<{ embedding: number[]; model: string; dims: number; generation: number } | null> {
    const res = await this.embedBatch([query]);
    if (!res || res.embeddings.length === 0) return null;
    return {
      embedding: res.embeddings[0]!,
      model: res.model,
      dims: res.dimensions,
      generation: res.generation,
    };
  }

  private async requestBatch(rt: ResolvedEmbeddingRuntime, inputs: readonly string[]): Promise<number[][]> {
    const url = `${rt.baseUrl}/embeddings`;
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (rt.apiKey) headers.authorization = `Bearer ${rt.apiKey}`;

    let res: Response;
    try {
      res = await this.fetchImpl(url, {
        method: "POST",
        headers,
        body: JSON.stringify({ model: rt.model, input: inputs }),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (e) {
      throw new EmbeddingError(`embedding request failed: ${e instanceof Error ? e.message : String(e)}`, true);
    }

    const rawText = await res.text();
    let parsed: OpenAiEmbeddingResponse | null;
    try {
      parsed = rawText ? (JSON.parse(rawText) as OpenAiEmbeddingResponse) : null;
    } catch {
      parsed = null;
    }

    if (!res.ok) {
      const retryable = res.status === 408 || res.status === 429 || res.status >= 500;
      const errMsg = parsed?.error?.message ?? rawText.slice(0, 200) ?? `HTTP ${res.status}`;
      throw new EmbeddingError(`embedding endpoint HTTP ${res.status}: ${errMsg}`, retryable);
    }

    if (!parsed?.data || !Array.isArray(parsed.data) || parsed.data.length !== inputs.length) {
      throw new EmbeddingError(
        `embedding endpoint returned ${parsed?.data?.length ?? 0} vectors for ${inputs.length} inputs`,
        false,
      );
    }

    const sorted = [...parsed.data].sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
    return sorted.map((item) => {
      if (!Array.isArray(item.embedding) || !item.embedding.every((n) => typeof n === "number" && Number.isFinite(n))) {
        throw new EmbeddingError("embedding endpoint returned non-numeric vector", false);
      }
      return item.embedding as number[];
    });
  }
}

export interface EmbedTextsInput {
  readonly texts: readonly string[];
}

export interface EmbedTextsOutput {
  readonly enabled: boolean;
  readonly embeddings: number[][];
  readonly model: string;
  readonly dimensions: number;
  readonly generation: number;
}

/** Temporal activities served on the `tools-embed` task queue (`space-context-stage-1`). */
export function createEmbedActivities(client: EmbeddingClient) {
  return {
    async embedTexts(input: EmbedTextsInput): Promise<EmbedTextsOutput> {
      const res = await client.embedBatch(input.texts);
      if (!res) {
        return { enabled: false, embeddings: [], model: "", dimensions: 0, generation: 0 };
      }
      return {
        enabled: true,
        embeddings: res.embeddings,
        model: res.model,
        dimensions: res.dimensions,
        generation: res.generation,
      };
    },

    async getEmbeddingModelInfo(): Promise<{ enabled: boolean; model: string; dimensions: number; generation: number }> {
      const rt = await client.resolveRuntime();
      if (!rt) return { enabled: false, model: "", dimensions: 0, generation: 0 };
      return { enabled: true, model: rt.model, dimensions: rt.dimensions, generation: rt.generation };
    },
  };
}
