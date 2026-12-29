import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { describe, expect, it, vi } from "vitest";
import { createEmbedActivities, EmbeddingClient, FakeLanguageModel } from "@megabrain/activities";
import { buildEffectiveContextPlan, InMemoryContextStore, type ObjectStore } from "@megabrain/space";
import { MemoryWorkspaceSearchStore } from "@megabrain/stream";
import {
  createContextIngestActivities,
  createContextVisionActivities,
  createThreadSummarySpaceActivities,
} from "./context-ingest.js";

/** Builds a minimal valid 2-page PDF (page 1 has text, page 2 is blank/scanned) without external dependencies. */
function makeMinimalHybridPdf(): Buffer {
  const objects: string[] = [];
  const addObj = (body: string) => {
    objects.push(body);
    return objects.length;
  };
  const catalog = addObj("<< /Type /Catalog /Pages 2 0 R >>");
  addObj("<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>");
  addObj("<< /Type /Page /Parent 2 0 R /MediaBox [0 0 400 400] /Resources << /Font << /F1 5 0 R >> >> /Contents 6 0 R >>");
  addObj("<< /Type /Page /Parent 2 0 R /MediaBox [0 0 400 400] >>");
  addObj("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>");
  const stream = "BT /F1 12 Tf 40 340 Td (Native page one contract clauses for Romashka) Tj ET";
  addObj(`<< /Length ${Buffer.byteLength(stream, "utf8")} >>\nstream\n${stream}\nendstream`);

  let out = "%PDF-1.4\n";
  const offsets: number[] = [0];
  for (let i = 0; i < objects.length; i += 1) {
    offsets.push(Buffer.byteLength(out, "utf8"));
    out += `${i + 1} 0 obj\n${objects[i]}\nendobj\n`;
  }
  const xrefPos = Buffer.byteLength(out, "utf8");
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i < offsets.length; i += 1) {
    out += `${String(offsets[i]).padStart(10, "0")} 00000 n \n`;
  }
  out += `trailer\n<< /Size ${objects.length + 1} /Root ${catalog} 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`;
  return Buffer.from(out, "utf8");
}

const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
const PNG_BYTES_V2 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 5, 6, 7, 8]);

function createFakeObjectStore() {
  const store = new Map<string, { bytes: Buffer; mediaType: string; versionId: string }>();
  let ver = 1;
  let headCalls = 0;
  let getOptionalCalls = 0;
  const objects = {
    key(tenant: string, spaceId: string, path: string) {
      return `${tenant}/${spaceId}/${path}`;
    },
    async put(key: string, body: Buffer | Uint8Array, mediaType: string) {
      const bytes = Buffer.from(body);
      const versionId = `v${ver++}`;
      store.set(key, { bytes, mediaType, versionId });
      return {
        versionId,
        size: bytes.byteLength,
        sha256: createHash("sha256").update(bytes).digest("hex"),
      };
    },
    async head(key: string) {
      headCalls += 1;
      const item = store.get(key);
      if (!item) return undefined;
      return { versionId: item.versionId, size: item.bytes.byteLength, mediaType: item.mediaType };
    },
    async get(key: string) {
      const item = store.get(key);
      if (!item) throw new Error(`missing key ${key}`);
      return item.bytes;
    },
    async getOptional(key: string) {
      getOptionalCalls += 1;
      const item = store.get(key);
      if (!item) return undefined;
      return {
        bytes: item.bytes,
        versionId: item.versionId,
        mediaType: item.mediaType,
        size: item.bytes.byteLength,
      };
    },
    async remove(key: string) {
      store.delete(key);
    },
  } as unknown as ObjectStore;
  return {
    objects,
    store,
    getStats: () => ({ headCalls, getOptionalCalls }),
  };
}

describe("context-ingest activities & .derived/ VLM cache (space-context-stage-2)", () => {
  it("caches VLM extraction in .derived/*.vision.json by sha256, reuses on blue/green reindex with 0 VLM calls, and invalidates on new sha256", async () => {
    const { objects, store } = createFakeObjectStore();
    const contextStore = new InMemoryContextStore();
    const workspaceSearch = new MemoryWorkspaceSearchStore();

    const sha1 = createHash("sha256").update(PNG_BYTES).digest("hex");
    await objects.put(objects.key("acme", "shared:spc_1", "inbox/addendum-scan.png"), PNG_BYTES, "image/png");

    const resolveVisionModels = vi.fn(async () => [
      {
        model: new FakeLanguageModel([
          {
            text: JSON.stringify({
              summary: "Скан допсоглашения ООО Ромашка",
              regions: [
                {
                  label: "Пункт 2",
                  text: "Скидка 7% при полной предоплате",
                  bbox: [0.1, 0.25, 0.85, 0.45],
                  modality: "ocr",
                },
              ],
            }),
          },
        ]),
        ref: { provider: "armada", id: "qwen3.8-vl" },
      },
    ]);

    const spaceActs = createContextIngestActivities({ objects, contextStore });
    const visionActs = createContextVisionActivities({ objects, resolveVisionModels, workspaceSearch });

    // 1. First extract requests vision processing on tools-docs
    const ext1 = await spaceActs.extractAndChunkSource({
      tenant: "acme",
      scope: "shared:spc_1",
      sourceKind: "image",
      sourceId: "inbox/addendum-scan.png",
      versionId: "v1",
      sha256: sha1,
      mediaType: "image/png",
      originThreadId: "pricing",
    });
    expect(ext1.skipped).toBe(false);
    expect(ext1.needsVision).toEqual({ kind: "image", mediaType: "image/png" });

    // 2. extractVisionBlocks runs VLM once and persists .derived/*.vision.json, .blocks.json, .txt
    const vis1 = await visionActs.extractVisionBlocks({
      tenant: "acme",
      scope: "shared:spc_1",
      sourceKind: "image",
      sourceId: "inbox/addendum-scan.png",
      versionId: ext1.versionId,
      sha256: sha1,
      mediaType: "image/png",
      kind: "image",
    });
    expect(vis1.status).toBe("ok");
    expect(vis1.chunks.map((c) => c.modality)).toEqual(["vision", "ocr"]);
    expect(vis1.chunks[1]?.anchor).toMatchObject({ kind: "image", bbox: [0.1, 0.25, 0.85, 0.45] });
    expect(resolveVisionModels).toHaveBeenCalledTimes(1);
    expect(store.has("acme/shared:spc_1/.derived/inbox/addendum-scan.png.vision.json")).toBe(true);
    expect(store.has("acme/shared:spc_1/.derived/inbox/addendum-scan.png.blocks.json")).toBe(true);
    expect(store.has("acme/shared:spc_1/.derived/inbox/addendum-scan.png.txt")).toBe(true);

    // 3. Blue/green reindex (`force: true`) reuses cached `.blocks.json` with ZERO VLM calls!
    const reindexExt = await spaceActs.extractAndChunkSource({
      tenant: "acme",
      scope: "shared:spc_1",
      sourceKind: "image",
      sourceId: "inbox/addendum-scan.png",
      versionId: "v1",
      sha256: sha1,
      force: true,
      targetGeneration: 2,
    });
    expect(reindexExt.skipped).toBe(false);
    expect(reindexExt.needsVision).toBeUndefined();
    expect(reindexExt.chunks).toHaveLength(2);
    expect(resolveVisionModels).toHaveBeenCalledTimes(1);

    // 4. Updating the image with a NEW sha256 invalidates the cache and triggers VLM again
    const sha2 = createHash("sha256").update(PNG_BYTES_V2).digest("hex");
    await objects.put(objects.key("acme", "shared:spc_1", "inbox/addendum-scan.png"), PNG_BYTES_V2, "image/png");
    const ext2 = await spaceActs.extractAndChunkSource({
      tenant: "acme",
      scope: "shared:spc_1",
      sourceKind: "image",
      sourceId: "inbox/addendum-scan.png",
      versionId: "v2",
      sha256: sha2,
      mediaType: "image/png",
    });
    expect(ext2.skipped).toBe(false);
    expect(ext2.needsVision).toEqual({ kind: "image", mediaType: "image/png" });
  });

  it("merges hybrid PDF native + scanned pages and reuses thread summary cache on reindex with 0 LLM calls", async () => {
    const { objects } = createFakeObjectStore();
    const contextStore = new InMemoryContextStore();

    const pdfBytes = makeMinimalHybridPdf();
    const sha = createHash("sha256").update(pdfBytes).digest("hex");
    await objects.put(objects.key("acme", "shared:spc_1", "docs/hybrid.pdf"), pdfBytes, "application/pdf");

    const spaceActs = createContextIngestActivities({ objects, contextStore });
    const ext = await spaceActs.extractAndChunkSource({
      tenant: "acme",
      scope: "shared:spc_1",
      sourceKind: "file",
      sourceId: "docs/hybrid.pdf",
      versionId: "v1",
      sha256: sha,
      mediaType: "application/pdf",
    });
    expect(ext.needsVision).toMatchObject({ kind: "scanned-pdf", pages: [2], totalPages: 2 });

    const visionActs = createContextVisionActivities({
      objects,
      resolveVisionModels: async () => [
        {
          model: new FakeLanguageModel([
            {
              text: JSON.stringify({
                summary: "Скан стр. 2",
                regions: [{ label: "Условия", text: "Акцепт CFO обязателен", bbox: [0.1, 0.2, 0.8, 0.4], modality: "ocr" }],
              }),
            },
          ]),
          ref: { provider: "armada", id: "qwen3.8-vl" },
        },
      ],
      execFile: async (_file, args) => {
        const prefix = args[args.length - 1]!;
        await writeFile(`${prefix}-1.png`, PNG_BYTES);
        return { stdout: "", stderr: "" };
      },
    });

    const vis = await visionActs.extractVisionBlocks({
      tenant: "acme",
      scope: "shared:spc_1",
      sourceKind: "file",
      sourceId: "docs/hybrid.pdf",
      versionId: ext.versionId,
      sha256: sha,
      mediaType: "application/pdf",
      kind: "scanned-pdf",
      pages: [2],
      totalPages: 2,
    });
    expect(vis.status).toBe("ok");
    expect(vis.chunks.map((c) => c.modality)).toEqual(["text", "vision", "ocr"]);
    expect(vis.chunks[0]?.anchor).toMatchObject({ kind: "pdf", page: 1 });
    expect(vis.chunks[2]?.anchor).toMatchObject({ kind: "image", page: 2, bbox: [0.1, 0.2, 0.8, 0.4] });

    // Cached thread summary reindex (0 LLM calls)
    await objects.put(
      objects.key("acme", "shared:spc_1", ".derived/threads/pricing.summary.json"),
      Buffer.from(
        JSON.stringify({
          version: 1,
          spaceId: "spc_1",
          threadId: "pricing",
          threadTitle: "#pricing",
          lastSeq: 12,
          updatedAt: "2026-12-14T20:00:00Z",
          items: [
            {
              kind: "decision",
              title: "Скидка 7%",
              body: "Утверждена скидка 7% при предоплате.",
              messageId: "m-12",
              seq: 12,
              windowId: "window:1-12",
            },
          ],
        }),
        "utf8",
      ),
      "application/json",
    );

    const threadExt = await spaceActs.extractAndChunkSource({
      tenant: "acme",
      scope: "shared:spc_1",
      sourceKind: "thread",
      sourceId: "thread:pricing",
      force: true,
      targetGeneration: 2,
    });
    expect(threadExt.skipped).toBe(false);
    expect(threadExt.needsVision).toBeUndefined();
    expect(threadExt.originThreadId).toBe("pricing");
    expect(threadExt.chunks[0]).toMatchObject({
      modality: "summary",
      anchor: { kind: "message", threadId: "pricing", messageId: "m-12", seq: 12 },
    });

    // mergeAndChunkThreadSummary merges multiple windows and deduplicates retries of the same windowId
    const sumSpaceActs = createThreadSummarySpaceActivities({ objects, contextStore });
    const merged1 = await sumSpaceActs.mergeAndChunkThreadSummary({
      tenant: "acme",
      spaceId: "spc_1",
      threadId: "pricing",
      threadTitle: "#pricing",
      lastSeq: 18,
      windowId: "window:13-18",
      newItems: [
        {
          kind: "action_item",
          title: "Подписать допсоглашение",
          body: "Юристы готовят текст до среды.",
          messageId: "m-18",
          seq: 18,
          windowId: "window:13-18",
        },
      ],
    });
    expect(merged1.skipped).toBe(false);
    expect(merged1.totalItems).toBe(2);
    expect(merged1.chunks).toHaveLength(2);

    // Retry of window:13-18 replaces its own window without duplicating
    const mergedRetry = await sumSpaceActs.mergeAndChunkThreadSummary({
      tenant: "acme",
      spaceId: "spc_1",
      threadId: "pricing",
      threadTitle: "#pricing",
      lastSeq: 18,
      windowId: "window:13-18",
      newItems: [
        {
          kind: "action_item",
          title: "Подписать допсоглашение (обновлено)",
          body: "Юристы готовят текст до четверга.",
          messageId: "m-18",
          seq: 18,
          windowId: "window:13-18",
        },
      ],
    });
    expect(mergedRetry.totalItems).toBe(2);
  });

  it("profiles tabular CSV/XLSX into .derived/{path}.schema.json with table_schema modality and reuses cache on force reindex (Stage 4)", async () => {
    const store = new Map<string, { bytes: Buffer; versionId: string; mediaType: string }>();
    let getObjectCalls = 0;
    const objects = {
      key: (tenant: string, scope: string, path: string) => `space/${tenant}/${scope}/${path}`,
      put: async (key: string, body: string | Uint8Array, mediaType: string) => {
        const bytes = typeof body === "string" ? Buffer.from(body, "utf8") : Buffer.from(body);
        store.set(key, { bytes, versionId: "v1", mediaType });
        return { versionId: "v1", size: bytes.byteLength, sha256: "a".repeat(64) };
      },
      head: async (key: string) => {
        const entry = store.get(key);
        return entry ? { size: entry.bytes.byteLength, versionId: entry.versionId, mediaType: entry.mediaType } : undefined;
      },
      get: async (key: string) => {
        if (!key.includes(".derived/")) getObjectCalls += 1;
        const entry = store.get(key);
        if (!entry) throw new Error(`missing ${key}`);
        return entry.bytes;
      },
      getOptional: async (key: string) => {
        if (!key.includes(".derived/")) getObjectCalls += 1;
        const entry = store.get(key);
        if (!entry) return undefined;
        return {
          bytes: entry.bytes,
          versionId: entry.versionId,
          mediaType: entry.mediaType,
          size: entry.bytes.byteLength,
        };
      },
    } as unknown as ObjectStore;

    const contextStore = new InMemoryContextStore();
    const csvRows = ["Region;Amount", ...Array.from({ length: 120 }, (_, i) => `R${i};${(i + 1) * 10}`)].join("\n");
    const csvBytes = Buffer.from(csvRows, "utf8");
    const csvKey = objects.key("acme", "shared:spc_sales", "docs/sales.csv");
    await objects.put(csvKey, csvBytes, "text/csv");

    const spaceActs = createContextIngestActivities({ objects, contextStore });
    const first = await spaceActs.extractAndChunkSource({
      tenant: "acme",
      scope: "shared:spc_sales",
      sourceKind: "table",
      sourceId: "docs/sales.csv",
      versionId: "v1",
      mediaType: "text/csv",
    });

    expect(first.skipped).toBe(false);
    expect(first.chunks.length).toBeGreaterThan(0);
    // Compact schema only (120 rows MUST NOT explode into 120 row chunks!)
    expect(first.chunks.length).toBeLessThanOrEqual(2);
    expect(first.chunks[0]?.modality).toBe("table_schema");
    expect(first.chunks[0]?.anchor).toMatchObject({ kind: "table", rowStart: 1, rowEnd: 120 });

    const schemaKey = objects.key("acme", "shared:spc_sales", ".derived/docs/sales.csv.schema.json");
    expect(store.has(schemaKey)).toBe(true);
    expect(getObjectCalls).toBe(1);

    // Blue/green force reindex reuses `.derived/{path}.schema.json` WITHOUT fetching raw CSV again
    const reindexed = await spaceActs.extractAndChunkSource({
      tenant: "acme",
      scope: "shared:spc_sales",
      sourceKind: "table",
      sourceId: "docs/sales.csv",
      versionId: "v1",
      sha256: first.sha256,
      force: true,
      targetGeneration: 2,
    });
    expect(reindexed.skipped).toBe(false);
    expect(reindexed.chunks[0]?.modality).toBe("table_schema");
    expect(getObjectCalls).toBe(1);
  });

  it("uses single-request ObjectStore.getOptional with 0 HeadObject calls in extractAndChunkSource/extractVisionBlocks and propagates 503", async () => {
    const { objects, getStats } = createFakeObjectStore();
    const contextStore = new InMemoryContextStore();
    const mdBytes = Buffer.from("# Title\n\nBody text for single-request S3 read.", "utf8");
    const sha = createHash("sha256").update(mdBytes).digest("hex");
    await objects.put(objects.key("acme", "shared:spc_1", "docs/note.md"), mdBytes, "text/markdown");

    const spaceActs = createContextIngestActivities({ objects, contextStore });
    const res = await spaceActs.extractAndChunkSource({
      tenant: "acme",
      scope: "shared:spc_1",
      sourceKind: "file",
      sourceId: "docs/note.md",
      versionId: "v1",
      sha256: sha,
      mediaType: "text/markdown",
    });
    expect(res.skipped).toBe(false);
    expect(getStats().headCalls).toBe(0);
    expect(getStats().getOptionalCalls).toBeGreaterThan(0);

    // Missing object returns skipped: true without HeadObject
    const missingRes = await spaceActs.extractAndChunkSource({
      tenant: "acme",
      scope: "shared:spc_1",
      sourceKind: "file",
      sourceId: "docs/missing.md",
      versionId: "v1",
    });
    expect(missingRes.skipped).toBe(true);
    expect(missingRes.reason).toBe("object_missing");
    expect(getStats().headCalls).toBe(0);

    // Vision activity also uses 0 HeadObject calls for missing and existing objects
    const visionActs = createContextVisionActivities({ objects });
    const missingVis = await visionActs.extractVisionBlocks({
      tenant: "acme",
      scope: "shared:spc_1",
      sourceId: "inbox/absent.png",
      versionId: "v1",
      sha256: "0".repeat(64),
      mediaType: "image/png",
      kind: "image",
    });
    expect(missingVis.status).toBe("skipped");
    expect(getStats().headCalls).toBe(0);

    // 503 errors from ObjectStore.getOptional propagate so Temporal retries instead of skipping
    const failingObjects = {
      key: objects.key,
      async head() {
        throw new Error("head must not be called");
      },
      async getOptional() {
        throw Object.assign(new Error("S3 503 ServiceUnavailable"), { $metadata: { httpStatusCode: 503 } });
      },
    } as unknown as ObjectStore;
    const failingActs = createContextIngestActivities({ objects: failingObjects, contextStore });
    await expect(
      failingActs.extractAndChunkSource({
        tenant: "acme",
        scope: "shared:spc_1",
        sourceKind: "file",
        sourceId: "docs/note.md",
        versionId: "v1",
      }),
    ).rejects.toThrow("S3 503 ServiceUnavailable");
  });

  it("perf-commonize-stage-2 (3.1): S3-stages chunks & 1536-dim embeddings with <16 KiB payloads and cleans up staging objects on commit and error", async () => {
    const { objects, store } = createFakeObjectStore();
    const contextStore = new InMemoryContextStore();

    // Build a large multi-section Markdown doc producing ~300 chunks
    const sections = Array.from(
      { length: 300 },
      (_, i) => `## Раздел ${i + 1}\n\nПункт ${i + 1} договора поставки: маркер STAGED_SECTION_${i + 1} и подробное описание условий поставки оборудования, гарантийных обязательств, сроков приёмки и штрафных санкций.\n`,
    ).join("\n");
    const docBytes = Buffer.from(sections, "utf8");
    const sha = createHash("sha256").update(docBytes).digest("hex");
    await objects.put(objects.key("acme", "shared:spc_1", "docs/big-contract.md"), docBytes, "text/markdown");

    const spaceActs = createContextIngestActivities({ objects, contextStore });
    const embeddingClient = new EmbeddingClient({
      getConfig: async () => ({
        enabled: true,
        baseUrl: "http://embed.local/v1",
        model: "bge-m3-1536",
        dimensions: 1536,
        generation: 1,
        batchSize: 64,
      }),
      secrets: { read: async () => undefined },
      fetch: (async (_url: string, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as { input: string[] };
        return new Response(
          JSON.stringify({
            data: body.input.map((_, idx) => {
              const vec = new Array<number>(1536).fill(0);
              vec[idx % 1536] = 1;
              return { index: idx, embedding: vec };
            }),
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }) as typeof fetch,
    });
    const embedActs = createEmbedActivities(embeddingClient, objects);

    const chunksStagingKey = ".derived/staging/acme/run-300/chunks.json";
    const embeddingsStagingKey = ".derived/staging/acme/run-300/embeddings.json";

    const extracted = await spaceActs.extractAndChunkSource({
      tenant: "acme",
      scope: "shared:spc_1",
      sourceKind: "file",
      sourceId: "docs/big-contract.md",
      versionId: "v1",
      sha256: sha,
      mediaType: "text/markdown",
      stagingKey: chunksStagingKey,
    });
    expect(extracted.skipped).toBe(false);
    expect(extracted.stagingKey).toBe(chunksStagingKey);
    expect(extracted.chunks).toEqual([]);
    expect(extracted.chunkCount).toBeGreaterThanOrEqual(50);
    expect(Buffer.byteLength(JSON.stringify(extracted), "utf8")).toBeLessThan(16 * 1024);
    expect(store.has(chunksStagingKey)).toBe(true);

    const embedded = await embedActs.embedTexts({
      stagingKey: chunksStagingKey,
      embeddingsKey: embeddingsStagingKey,
    });
    expect(embedded.enabled).toBe(true);
    expect(embedded.embeddings).toEqual([]);
    expect(embedded.embeddingsKey).toBe(embeddingsStagingKey);
    expect(embedded.dimensions).toBe(1536);
    expect(Buffer.byteLength(JSON.stringify(embedded), "utf8")).toBeLessThan(16 * 1024);
    expect(store.has(embeddingsStagingKey)).toBe(true);

    const committed = await spaceActs.commitIndexedChunks({
      tenant: "acme",
      scope: "shared:spc_1",
      sourceKind: "file",
      sourceId: "docs/big-contract.md",
      versionId: extracted.versionId,
      sha256: extracted.sha256,
      title: extracted.title,
      embedModel: embedded.model,
      embedDims: embedded.dimensions,
      embedGeneration: embedded.generation,
      replaceOtherGenerations: true,
      stagingKey: chunksStagingKey,
      embeddingsKey: embeddingsStagingKey,
      chunks: [],
    });
    expect(committed.chunkCount).toBe(extracted.chunkCount);
    // Staging objects are removed after commit
    expect(store.has(chunksStagingKey)).toBe(false);
    expect(store.has(embeddingsStagingKey)).toBe(false);

    const plan = buildEffectiveContextPlan({ tenant: "acme", userId: "user:1", spaceId: "shared:spc_1" });
    const search = await contextStore.search({
      plan,
      query: "STAGED_SECTION_150",
      limit: 5,
      mode: "tool",
    });
    expect(search.hits.length).toBeGreaterThanOrEqual(1);

    // Failure path also removes staging objects best-effort via markIndexFailed
    const failKey = ".derived/staging/acme/run-fail/chunks.json";
    await objects.put(failKey, Buffer.from("[]", "utf8"), "application/json");
    expect(store.has(failKey)).toBe(true);
    await spaceActs.markIndexFailed({
      tenant: "acme",
      scope: "shared:spc_1",
      sourceKind: "file",
      sourceId: "docs/broken.md",
      error: "embed failed",
      stagingKeys: [failKey],
    });
    expect(store.has(failKey)).toBe(false);
  });
});
