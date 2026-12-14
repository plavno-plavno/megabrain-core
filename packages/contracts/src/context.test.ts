import { describe, expect, it } from "vitest";
import {
  AssistantMessage,
  CitationRef,
  ContextAnchor,
  ContextBlocksRead,
  ContextIndexingEvent,
  PLATFORM_CONTEXT_TOOL_KEYS,
  parseClientMessage,
  routeTool,
  SpaceEvent,
  TOOL_QUEUES,
} from "./index.js";
import { CapabilityTokenClaims, CortexEvent, InternalEmbeddingConfig } from "./cortex.js";

describe("space-context-stage-1 contracts", () => {
  it("routes context.*@1 tools to the space queue and includes embed in TOOL_QUEUES", () => {
    expect(TOOL_QUEUES).toContain("embed");
    expect(PLATFORM_CONTEXT_TOOL_KEYS).toEqual(["context.search@1", "context.read@1", "context.list@1"]);
    for (const key of PLATFORM_CONTEXT_TOOL_KEYS) {
      const r = routeTool(key);
      expect(r?.source).toBe("registry");
      expect(r?.queue).toBe("space");
    }
  });

  it("validates ContextAnchor variants and CitationRef on AssistantMessage", () => {
    const anchor = ContextAnchor.parse({ kind: "pdf", page: 4, quote: "акцепт CFO" });
    const citation = CitationRef.parse({
      index: 1,
      citationId: "S1",
      sourceId: "docs/reglament.pdf",
      scope: "company:acme",
      filePath: "docs/reglament.pdf",
      title: "Регламент закупок",
      sectionPath: "4.2 Скидки",
      snippet: "При скидке свыше 5% требуется акцепт CFO.",
      anchor,
      verified: true,
    });
    const msg = AssistantMessage.parse({
      type: "assistant.message",
      cursor: "1-0",
      responseId: "resp-1",
      text: "Требуется акцепт CFO [1].",
      citations: [citation],
    });
    expect(msg.citations?.[0]?.anchor).toEqual({ kind: "pdf", page: 4, quote: "акцепт CFO" });
  });

  it("enforces strict metadata-only SpaceEvent without document text or vectors", () => {
    const ok = SpaceEvent.safeParse({
      event: "file.upserted",
      id: "ev-1",
      tenant: "acme",
      scope: "shared:spc_1",
      at: "2026-12-12T20:00:00Z",
      sourceKind: "file",
      sourceId: "inbox/brief.pdf",
      versionId: "v1",
      sha256: "a".repeat(64),
      originThreadId: "pricing",
    });
    expect(ok.success).toBe(true);

    const leaked = SpaceEvent.safeParse({
      event: "file.upserted",
      id: "ev-2",
      tenant: "acme",
      scope: "shared:spc_1",
      at: "2026-12-12T20:00:00Z",
      sourceKind: "file",
      sourceId: "inbox/brief.pdf",
      versionId: "v1",
      sha256: "a".repeat(64),
      body: "SECRET TEXT MUST BE REJECTED",
    });
    expect(leaked.success).toBe(false);
  });

  it("validates InternalEmbeddingConfig, llm.embedding_model_changed, and dept_ancestors", () => {
    const cfg = InternalEmbeddingConfig.parse({
      enabled: true,
      baseUrl: "https://api.openai.com/v1",
      secretRef: "megabrain/llm/embedding#apiKey",
      model: "text-embedding-3-small",
      dimensions: 1536,
      generation: 1,
    });
    expect(cfg.batchSize).toBe(64);

    const ev = CortexEvent.parse({
      type: "llm.embedding_model_changed",
      id: "evt-emb-1",
      time: "2026-12-12T20:00:00Z",
      tenant: "acme",
      pv: 5,
      enabled: true,
      model: "BAAI/bge-m3",
      dimensions: 1024,
      generation: 2,
    });
    expect(ev.type).toBe("llm.embedding_model_changed");

    const claims = CapabilityTokenClaims.parse({
      iss: "megabrain-cortex",
      iat: 1_796_634_000,
      exp: 1_796_634_300,
      jti: "jti-1",
      aud: "megabrain-run",
      sub: "user:42",
      tenant: "acme",
      run_id: "run-1",
      agent: { id: "harness", version: 1 },
      tools: [],
      limits: { maxSteps: 10, maxTokens: 10000, timeout: "5m" },
      pv: 1,
      dept_ancestors: [1, 4, 12],
    });
    expect(claims.dept_ancestors).toEqual([1, 4, 12]);
  });

  it("parses context.blocks client message and context.indexing server event", () => {
    const req = parseClientMessage(JSON.stringify({ type: "context.blocks", requestId: "r-1", path: "docs/a.pdf", spaceId: "spc_1" }));
    expect(req.ok).toBe(true);
    if (req.ok) {
      expect(ContextBlocksRead.parse(req.message).path).toBe("docs/a.pdf");
    }
    const idxEv = ContextIndexingEvent.parse({ type: "context.indexing", spaceId: "spc_1", path: "inbox/a.pdf", status: "indexing" });
    expect(idxEv.status).toBe("indexing");
  });
});
