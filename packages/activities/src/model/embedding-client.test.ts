import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { MockActivityEnvironment } from "@temporalio/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { InternalEmbeddingConfig } from "@megabrain/contracts/cortex";
import { MemorySecretReader } from "../secrets/vault.js";
import { createEmbedActivities, EmbeddingClient, EmbeddingError } from "./embedding-client.js";

function deterministicVec(dims: number, seed: number): number[] {
  const out = new Array<number>(dims).fill(0);
  out[seed % dims] = 1;
  return out;
}

describe("EmbeddingClient (space-context-stage-1, Task 3.3)", () => {
  let baseUrl = "";
  let closeServer: () => Promise<void>;
  const received: Array<{ auth?: string; model: string; inputs: string[] }> = [];
  let dimsToReturn = 128;

  beforeAll(async () => {
    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      if (req.method !== "POST" || req.url !== "/v1/embeddings") {
        res.statusCode = 404;
        res.end("not found");
        return;
      }
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { model: string; input: string[] };
        received.push({
          ...(req.headers.authorization ? { auth: req.headers.authorization } : {}),
          model: body.model,
          inputs: body.input,
        });
        res.setHeader("content-type", "application/json");
        res.end(
          JSON.stringify({
            data: body.input.map((t, index) => ({
              index,
              embedding: deterministicVec(dimsToReturn, t.length + index),
            })),
          }),
        );
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}/v1`;
    closeServer = () => new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())));
  });

  afterAll(async () => {
    await closeServer?.();
  });

  it("batches inputs by batchSize and passes Vault API key for preset/external mode", async () => {
    received.length = 0;
    dimsToReturn = 128;
    let configCalls = 0;
    let nowMs = 1_000;

    const cfg: InternalEmbeddingConfig = {
      enabled: true,
      baseUrl,
      model: "text-embedding-3-small",
      dimensions: 128,
      generation: 3,
      batchSize: 2,
      secretRef: "megabrain/llm/embedding#apiKey",
    };

    const client = new EmbeddingClient({
      getConfig: async () => {
        configCalls += 1;
        return cfg;
      },
      secrets: new MemorySecretReader({ "megabrain/llm/embedding#apiKey": "sk-secret-emb" }),
      ttlMs: 30_000,
      now: () => nowMs,
    });

    const res = await client.embedBatch(["alpha", "beta", "gamma", "delta", "epsilon"]);
    expect(res).not.toBeNull();
    expect(res!.embeddings).toHaveLength(5);
    expect(res!.dimensions).toBe(128);
    expect(res!.generation).toBe(3);
    // 5 inputs with batchSize=2 => 3 HTTP calls (2 + 2 + 1)
    expect(received).toHaveLength(3);
    expect(received.map((r) => r.inputs.length)).toEqual([2, 2, 1]);
    expect(received.every((r) => r.auth === "Bearer sk-secret-emb")).toBe(true);
    expect(configCalls).toBe(1);

    // Within 30s TTL: config stays cached
    nowMs += 10_000;
    await client.embedQuery("cached query");
    expect(configCalls).toBe(1);

    // invalidateCache (from llm.embedding_model_changed) forces immediate refresh
    client.invalidateCache();
    await client.embedQuery("after invalidation");
    expect(configCalls).toBe(2);
  });

  it("supports local OpenAI-compatible server without API key (auth.mode = none)", async () => {
    received.length = 0;
    dimsToReturn = 256;
    const client = new EmbeddingClient({
      getConfig: async () => ({
        enabled: true,
        baseUrl,
        model: "bge-m3",
        dimensions: 256,
        generation: 1,
        batchSize: 16,
        secretRef: null,
      }),
      secrets: new MemorySecretReader({}),
    });

    const activities = createEmbedActivities(client);
    const out = await activities.embedTexts({ texts: ["текст 1", "текст 2"] });
    expect(out.enabled).toBe(true);
    expect(out.dimensions).toBe(256);
    expect(out.embeddings).toHaveLength(2);
    expect(received).toHaveLength(1);
    expect(received[0]?.auth).toBeUndefined();
  });

  it("returns null (lexical-only mode) when disabled and supports MB_EMBEDDING_* dev fallback", async () => {
    const disabledClient = new EmbeddingClient({
      getConfig: async () => ({
        enabled: false,
        generation: 0,
        batchSize: 32,
      }),
      secrets: new MemorySecretReader({}),
    });
    expect(await disabledClient.embedBatch(["hello"])).toBeNull();

    received.length = 0;
    dimsToReturn = 128;
    const fallbackClient = new EmbeddingClient({
      getConfig: async () => ({
        enabled: false,
        generation: 0,
        batchSize: 32,
      }),
      secrets: new MemorySecretReader({}),
      envFallback: { baseUrl, model: "local-dev-emb", dimensions: 128 },
    });
    const res = await fallbackClient.embedBatch(["fallback text"]);
    expect(res?.model).toBe("local-dev-emb");
    expect(res?.embeddings).toHaveLength(1);
  });

  it("rejects mismatched embedding dimensions with non-retryable EmbeddingError", async () => {
    dimsToReturn = 512;
    const client = new EmbeddingClient({
      getConfig: async () => ({
        enabled: true,
        baseUrl,
        model: "bge-m3",
        dimensions: 256,
        generation: 2,
        batchSize: 8,
        secretRef: null,
      }),
      secrets: new MemorySecretReader({}),
    });

    await expect(client.embedBatch(["mismatch"])).rejects.toThrow(EmbeddingError);
  });

  it("emits Temporal heartbeat({ done, total }) after each batch in embedTexts and works safely outside Temporal context", async () => {
    received.length = 0;
    dimsToReturn = 128;
    const client = new EmbeddingClient({
      getConfig: async () => ({
        enabled: true,
        baseUrl,
        model: "bge-m3",
        dimensions: 128,
        generation: 4,
        batchSize: 2,
        secretRef: null,
      }),
      secrets: new MemorySecretReader({}),
    });

    const inputs = ["a", "bb", "ccc", "dddd", "eeeee"];
    const activities = createEmbedActivities(client);

    // 1. Inside Temporal MockActivityEnvironment: 5 texts / batchSize 2 => 3 heartbeats
    const env = new MockActivityEnvironment({ attempt: 1 });
    const heartbeats: unknown[] = [];
    env.on("heartbeat", (details: unknown) => {
      heartbeats.push(details);
    });
    const out = await env.run(activities.embedTexts, { texts: inputs });
    expect(out.enabled).toBe(true);
    expect(out.dimensions).toBe(128);
    expect(out.generation).toBe(4);
    expect(out.embeddings).toHaveLength(5);
    expect(heartbeats).toEqual([
      { done: 2, total: 5 },
      { done: 4, total: 5 },
      { done: 5, total: 5 },
    ]);

    // 2. Order & dimensions match direct embedBatch call outside Temporal context
    const directProgress: Array<{ done: number; total: number }> = [];
    const direct = await client.embedBatch(inputs, {
      onBatchComplete: (p) => directProgress.push(p),
    });
    expect(direct?.embeddings).toEqual(out.embeddings);
    expect(directProgress).toEqual([
      { done: 2, total: 5 },
      { done: 4, total: 5 },
      { done: 5, total: 5 },
    ]);

    // 3. Direct call to activities.embedTexts outside Temporal context succeeds cleanly
    const noCtxOut = await activities.embedTexts({ texts: inputs });
    expect(noCtxOut.embeddings).toEqual(out.embeddings);
  });
});
