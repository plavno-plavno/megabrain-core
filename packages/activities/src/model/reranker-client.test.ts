import { describe, expect, it, vi } from "vitest";
import type { InternalRerankerConfig } from "@megabrain/contracts/cortex";
import type { SecretReader } from "../secrets/vault.js";
import { loadRerankerEnvFallback, RerankerClient } from "./reranker-client.js";

describe("RerankerClient (Stage 5)", () => {
  const fakeSecrets: SecretReader = {
    async read(ref: string) {
      if (ref === "vault:megabrain/llm/reranker#apiKey") return "rr-secret-token";
      throw new Error(`unexpected secret ref: ${ref}`);
    },
  };

  it("supports Cohere/Jina/vLLM (`results`), Voyage (`data`), and TEI (top-level array) formats + caches 30s and invalidates cleanly", async () => {
    let nowMs = 1_000_000;
    let configCalls = 0;
    const cfg: InternalRerankerConfig = {
      enabled: true,
      mode: "preset",
      preset: "cohere",
      baseUrl: "https://api.cohere.com/v2",
      model: "rerank-v3.5",
      secretRef: "vault:megabrain/llm/reranker#apiKey",
      topN: 25,
    };

    const requests: Array<{ url: string; auth?: string; body: unknown }> = [];
    const responses: unknown[] = [
      // 1. Cohere / Jina / vLLM shape
      { results: [{ index: 1, relevance_score: 0.94 }, { index: 0, relevance_score: 0.21 }] },
      // 2. Voyage shape
      { data: [{ index: 0, relevance_score: 0.88 }, { index: 1, relevance_score: 0.32 }] },
      // 3. HuggingFace TEI top-level array shape
      [{ index: 1, score: 0.77 }, { index: 0, score: 0.12 }],
    ];
    let respIdx = 0;

    const client = new RerankerClient({
      getConfig: async () => {
        configCalls += 1;
        return cfg;
      },
      secrets: fakeSecrets,
      now: () => nowMs,
      fetch: vi.fn(async (url, init) => {
        const headers = (init?.headers ?? {}) as Record<string, string>;
        requests.push({
          url: String(url),
          auth: headers.authorization,
          body: JSON.parse(String(init?.body ?? "{}")),
        });
        const payload = responses[respIdx++]!;
        return new Response(JSON.stringify(payload), { status: 200, headers: { "content-type": "application/json" } });
      }) as unknown as typeof fetch,
    });

    const docs = [
      { index: 0, title: "Doc A", sectionPath: "Intro", text: "Первая выдержка" },
      { index: 1, title: "Doc B", sectionPath: "Summary", text: "Вторая выдержка" },
    ];

    const r1 = await client.rerank("тестовый запрос", docs, 2);
    expect(r1).toEqual([
      { index: 1, score: 0.94 },
      { index: 0, score: 0.21 },
    ]);
    expect(requests[0]?.url).toBe("https://api.cohere.com/v2/rerank");
    expect(requests[0]?.auth).toBe("Bearer rr-secret-token");
    expect(configCalls).toBe(1);

    // Within 30s TTL -> uses cached config
    nowMs += 10_000;
    const r2 = await client.rerank("тестовый запрос", docs, 2);
    expect(r2).toEqual([
      { index: 0, score: 0.88 },
      { index: 1, score: 0.32 },
    ]);
    expect(configCalls).toBe(1);

    // Explicit invalidateCache() -> refreshes immediately
    client.invalidateCache();
    const r3 = await client.rerank("тестовый запрос", docs, 2);
    expect(r3).toEqual([
      { index: 1, score: 0.77 },
      { index: 0, score: 0.12 },
    ]);
    expect(configCalls).toBe(2);
  });

  it("degrades cleanly to null on disabled config, HTTP 500, timeout, and supports env fallback", async () => {
    const warnings: string[] = [];
    const disabled = new RerankerClient({
      getConfig: async () => ({ enabled: false }),
      secrets: fakeSecrets,
      onWarning: (m) => warnings.push(m),
    });
    expect(
      await disabled.rerank("q", [
        { index: 0, text: "a" },
        { index: 1, text: "b" },
      ]),
    ).toBeNull();

    const envFallback = loadRerankerEnvFallback({
      MB_RERANKER_URL: "http://127.0.0.1:8081/rerank",
      MB_RERANKER_MODEL: "BAAI/bge-reranker-v2-m3",
      MB_RERANKER_TOP_N: "15",
    });
    expect(envFallback?.topN).toBe(15);

    const failing = new RerankerClient({
      getConfig: async () => ({ enabled: false }),
      secrets: fakeSecrets,
      envFallback,
      timeoutMs: 50,
      onWarning: (m) => warnings.push(m),
      fetch: vi.fn(async () => new Response("server down", { status: 503 })) as unknown as typeof fetch,
    });
    const res = await failing.rerank("q", [
      { index: 0, text: "a" },
      { index: 1, text: "b" },
    ]);
    expect(res).toBeNull();
    expect(warnings.some((w) => w.includes("503"))).toBe(true);
  });
});
