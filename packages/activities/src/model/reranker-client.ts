/**
 * Cross-encoder reranker client (`space-context-stage-5`, Task 4.1).
 *
 * Reads configuration from Cortex `GET /internal/v1/llm-connections/reranker` (cached 30s,
 * invalidated immediately on `llm.reranker_model_changed` without triggering reindexing),
 * reads API keys solely from OpenBao Vault via `secretRef`, supports dev env fallback
 * (`MB_RERANKER_URL`, `MB_RERANKER_MODEL`, `MB_RERANKER_API_KEY`, `MB_RERANKER_TOP_N`),
 * enforces a strict 2500ms timeout, and always degrades cleanly to `null` on failure.
 */
import type { InternalRerankerConfig } from "@megabrain/contracts/cortex";
import type { SecretReader } from "../secrets/vault.js";

export interface RerankerEnvFallback {
  readonly baseUrl: string;
  readonly model: string;
  readonly apiKey?: string;
  readonly topN?: number;
}

export interface RerankerClientOptions {
  /** Fetches `InternalRerankerConfig` from Cortex (`/internal/v1/llm-connections/reranker`). */
  readonly getConfig: () => Promise<InternalRerankerConfig>;
  readonly secrets: SecretReader;
  /** Optional dev/standalone env fallback when Cortex returns `enabled: false`. */
  readonly envFallback?: RerankerEnvFallback;
  /** Config cache TTL in ms (default 30s). */
  readonly ttlMs?: number;
  /** HTTP timeout per rerank request in ms (default 2500ms). */
  readonly timeoutMs?: number;
  readonly now?: () => number;
  readonly fetch?: typeof fetch;
  readonly onWarning?: (message: string) => void;
}

export interface ResolvedRerankerRuntime {
  readonly enabled: true;
  readonly baseUrl: string;
  readonly model: string;
  readonly topN: number;
  readonly apiKey?: string;
}

export interface RerankDocumentInput {
  readonly index: number;
  readonly text: string;
  readonly title?: string;
  readonly sectionPath?: string;
}

export interface RerankScoreItem {
  readonly index: number;
  readonly score: number;
}

export function loadRerankerEnvFallback(env: NodeJS.ProcessEnv = process.env): RerankerEnvFallback | undefined {
  const baseUrl = env.MB_RERANKER_URL?.trim();
  const model = env.MB_RERANKER_MODEL?.trim();
  if (!baseUrl || !model) return undefined;
  const topNRaw = env.MB_RERANKER_TOP_N ? Number(env.MB_RERANKER_TOP_N) : undefined;
  return {
    baseUrl,
    model,
    ...(env.MB_RERANKER_API_KEY ? { apiKey: env.MB_RERANKER_API_KEY } : {}),
    ...(topNRaw && Number.isInteger(topNRaw) && topNRaw >= 1 && topNRaw <= 100 ? { topN: topNRaw } : {}),
  };
}

interface RerankRawItem {
  index?: unknown;
  relevance_score?: unknown;
  score?: unknown;
}

interface RerankEnvelope {
  results?: unknown;
  data?: unknown;
}

function parseRerankItems(parsed: unknown, maxIndex: number): RerankScoreItem[] | null {
  let list: unknown[] | null = null;
  if (Array.isArray(parsed)) {
    // HuggingFace TEI top-level array: `[{ index, score }]`
    list = parsed;
  } else if (parsed && typeof parsed === "object") {
    const obj = parsed as RerankEnvelope;
    if (Array.isArray(obj.results)) {
      // Cohere v2 / Jina / vLLM: `{ results: [{ index, relevance_score | score }] }`
      list = obj.results;
    } else if (Array.isArray(obj.data)) {
      // Voyage AI: `{ data: [{ index, relevance_score | score }] }`
      list = obj.data;
    }
  }
  if (!list || list.length === 0) return null;

  const out: RerankScoreItem[] = [];
  for (const raw of list) {
    if (!raw || typeof raw !== "object") continue;
    const item = raw as RerankRawItem;
    const idx = typeof item.index === "number" ? item.index : Number.NaN;
    const rawScore = typeof item.relevance_score === "number" ? item.relevance_score : item.score;
    const score = typeof rawScore === "number" ? rawScore : Number.NaN;
    if (Number.isInteger(idx) && idx >= 0 && idx < maxIndex && Number.isFinite(score)) {
      out.push({ index: idx, score });
    }
  }
  return out.length > 0 ? out : null;
}

function formatDocumentForRerank(doc: RerankDocumentInput): string {
  const prefixParts: string[] = [];
  if (doc.title?.trim()) prefixParts.push(doc.title.trim());
  if (doc.sectionPath?.trim()) prefixParts.push(doc.sectionPath.trim());
  const text = doc.text.length > 2000 ? doc.text.slice(0, 2000) : doc.text;
  return prefixParts.length > 0 ? `${prefixParts.join(" — ")}\n${text}` : text;
}

export class RerankerClient {
  private readonly ttlMs: number;
  private readonly timeoutMs: number;
  private readonly now: () => number;
  private readonly fetchImpl: typeof fetch;
  private cache: { at: number; config: InternalRerankerConfig } | null = null;
  private loading: Promise<InternalRerankerConfig> | null = null;

  constructor(private readonly opts: RerankerClientOptions) {
    this.ttlMs = opts.ttlMs ?? 30_000;
    this.timeoutMs = opts.timeoutMs ?? 2500;
    this.now = opts.now ?? Date.now;
    this.fetchImpl = opts.fetch ?? fetch;
  }

  /** Immediately invalidates cached Cortex config (called on `llm.reranker_model_changed`). */
  invalidateCache(): void {
    this.cache = null;
  }

  async getConfig(): Promise<InternalRerankerConfig> {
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
      throw e;
    }
  }

  async resolveRuntime(): Promise<ResolvedRerankerRuntime | null> {
    let cfg: InternalRerankerConfig | null = null;
    try {
      cfg = await this.getConfig();
    } catch (e) {
      if (!this.opts.envFallback) {
        this.opts.onWarning?.(`reranker config unavailable: ${e instanceof Error ? e.message : String(e)}`);
        return null;
      }
    }

    if (cfg && cfg.enabled && cfg.baseUrl && cfg.model) {
      let apiKey: string | undefined;
      if (cfg.secretRef) {
        try {
          apiKey = await this.opts.secrets.read(cfg.secretRef);
        } catch (e) {
          this.opts.onWarning?.(`reranker secret unavailable: ${e instanceof Error ? e.message : String(e)}`);
          return null;
        }
      }
      return {
        enabled: true,
        baseUrl: cfg.baseUrl.replace(/\/+$/, ""),
        model: cfg.model,
        topN: Math.max(1, Math.min(100, cfg.topN || 25)),
        ...(apiKey ? { apiKey } : {}),
      };
    }

    const fb = this.opts.envFallback;
    if (fb) {
      return {
        enabled: true,
        baseUrl: fb.baseUrl.replace(/\/+$/, ""),
        model: fb.model,
        topN: Math.max(1, Math.min(100, fb.topN ?? 25)),
        ...(fb.apiKey ? { apiKey: fb.apiKey } : {}),
      };
    }

    return null;
  }

  /**
   * Scores candidate documents against `query`.
   * Returns `null` when reranker is disabled or on any network/timeout/HTTP/parse error
   * so search gracefully falls back to RRF ordering without failing the user request.
   */
  async rerank(
    query: string,
    documents: readonly RerankDocumentInput[],
    topN?: number,
  ): Promise<RerankScoreItem[] | null> {
    if (!query.trim() || documents.length <= 1) return null;
    const rt = await this.resolveRuntime();
    if (!rt) return null;

    const effectiveTopN = Math.min(documents.length, Math.max(1, topN ?? rt.topN));
    const url = /\/rerank$/i.test(rt.baseUrl) ? rt.baseUrl : `${rt.baseUrl}/rerank`;
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (rt.apiKey) headers.authorization = `Bearer ${rt.apiKey}`;
    const formattedDocs = documents.map(formatDocumentForRerank);

    try {
      const res = await this.fetchImpl(url, {
        method: "POST",
        headers,
        body: JSON.stringify({
          model: rt.model,
          query,
          documents: formattedDocs,
          top_n: effectiveTopN,
        }),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      if (!res.ok) {
        this.opts.onWarning?.(`reranker endpoint HTTP ${res.status}`);
        return null;
      }
      const rawText = await res.text();
      if (!rawText) return null;
      const parsed: unknown = JSON.parse(rawText);
      const items = parseRerankItems(parsed, documents.length);
      if (!items) {
        this.opts.onWarning?.("reranker endpoint returned unrecognized payload");
        return null;
      }
      return items.map((item) => ({
        index: documents[item.index]!.index,
        score: item.score,
      }));
    } catch (e) {
      this.opts.onWarning?.(`reranker request failed: ${e instanceof Error ? e.message : String(e)}`);
      return null;
    }
  }
}
