import { describe, expect, it } from "vitest";
import {
  ActiveContextsResponse,
  ActiveContextChip,
  AssistantMessage,
  CitationRef,
  CONTEXT_QUERY_TOOL_KEY,
  CONTEXT_SAVE_TOOL_KEY,
  CONTEXT_SHARE_TOOL_KEY,
  ContextAnchor,
  ContextBlock,
  ContextBlocksRead,
  ContextIndexingEvent,
  ContextQueryRequest,
  ContextQueryResponse,
  ContextSearchRequest,
  ContextShareRecord,
  ContextTableSchemaDocument,
  ContextThreadSummaryDocument,
  ContextVisionDocument,
  CreateSpaceRequest,
  IndexStatus,
  InternalContextSourceSummary,
  InternalCreateOrgContextRequest,
  InternalCurateSourceRequest,
  isRasterImagePath,
  isTabularPath,
  NamedContextDetail,
  NamedContextSummary,
  NormalizedBbox,
  PLATFORM_CONTEXT_TOOL_KEYS,
  parseClientMessage,
  routeTool,
  ServerMessage,
  sourceKindForSpaceFile,
  SpaceEvent,
  TenantContextPolicy,
  TOOL_QUEUES,
} from "./index.js";
import {
  CapabilityTokenClaims,
  CortexEvent,
  InternalDatabasesResponse,
  InternalDepartmentsResponse,
  InternalEmbeddingConfig,
  InternalRerankerConfig,
  SessionTokenClaims,
  SpaceTokenClaims,
} from "./cortex.js";

describe("space-context-stage-1 contracts", () => {
  it("routes context.*@1 tools to the expected queues and includes embed in TOOL_QUEUES", () => {
    expect(TOOL_QUEUES).toContain("embed");
    expect(PLATFORM_CONTEXT_TOOL_KEYS).toEqual([
      "context.search@1",
      "context.read@1",
      "context.list@1",
      CONTEXT_QUERY_TOOL_KEY,
      CONTEXT_SAVE_TOOL_KEY,
      CONTEXT_SHARE_TOOL_KEY,
    ]);
    for (const key of PLATFORM_CONTEXT_TOOL_KEYS) {
      const r = routeTool(key);
      expect(r?.source).toBe("registry");
      expect(r?.queue).toBe(key === CONTEXT_QUERY_TOOL_KEY ? "docs" : "space");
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

  it("validates Stage 2 ContextVisionDocument, ContextThreadSummaryDocument, ContextBlock.modality, and sourceKindForSpaceFile", () => {
    const block = ContextBlock.parse({
      blockIndex: 0,
      parentId: "img:r0",
      sectionPath: "Пункт 2",
      text: "Скидка 7% при предоплате",
      modality: "ocr",
      anchor: { kind: "image", bbox: [0.1, 0.2, 0.85, 0.45], quote: "Скидка 7%" },
    });
    expect(block.modality).toBe("ocr");

    // Backward compatibility: ContextBlock without modality still parses cleanly
    const legacyBlock = ContextBlock.parse({
      blockIndex: 1,
      parentId: "page:1",
      sectionPath: "Стр. 1",
      text: "Обычный текст",
      anchor: { kind: "pdf", page: 1 },
    });
    expect(legacyBlock.modality).toBeUndefined();

    expect(NormalizedBbox.safeParse([0.1, 0.2, 0.8, 0.4]).success).toBe(true);
    expect(NormalizedBbox.safeParse([0.8, 0.2, 0.1, 0.4]).success).toBe(false);
    expect(NormalizedBbox.safeParse([-0.1, 0, 0.5, 0.5]).success).toBe(false);

    const vision = ContextVisionDocument.parse({
      version: 1,
      path: "inbox/addendum-scan.png",
      mediaType: "image/png",
      sha256: "b".repeat(64),
      model: "armada/qwen3.8-vl",
      summary: "Скан дополнительного соглашения с условиями скидки 7%.",
      regions: [
        {
          label: "Пункт 2",
          bbox: [0.1, 0.25, 0.85, 0.45],
          text: "Скидка 7% при 100% предоплате.",
          modality: "ocr",
        },
      ],
    });
    expect(vision.regions).toHaveLength(1);

    const threadSummary = ContextThreadSummaryDocument.parse({
      version: 1,
      spaceId: "spc_1",
      threadId: "pricing",
      threadTitle: "#pricing",
      lastSeq: 14,
      updatedAt: "2026-12-14T20:00:00Z",
      items: [
        {
          kind: "decision",
          title: "Согласована скидка 7%",
          body: "Команда утвердила скидку 7% при полной предоплате.",
          messageId: "m-14",
          seq: 14,
          windowId: "window:1-14",
        },
      ],
    });
    expect(threadSummary.items[0]?.kind).toBe("decision");

    expect(isRasterImagePath("inbox/scan.PNG")).toBe(true);
    expect(isRasterImagePath("docs/photo.jpeg")).toBe(true);
    expect(isRasterImagePath("docs/pic.bmp")).toBe(true);
    expect(isRasterImagePath("docs/unknown", "image/webp; charset=binary")).toBe(true);
    expect(isRasterImagePath("docs/contract.pdf", "application/pdf")).toBe(false);
    expect(sourceKindForSpaceFile("inbox/addendum-scan.png")).toBe("image");
    expect(sourceKindForSpaceFile("docs/sales.xlsx")).toBe("table");
    expect(sourceKindForSpaceFile("inbox/data.csv")).toBe("table");
    expect(sourceKindForSpaceFile("docs/contract.pdf")).toBe("file");
  });

  it("validates Stage 3 named context schemas and contexts.* WS protocol messages", () => {
    const searchReq = ContextSearchRequest.parse({
      query: "условия оплаты",
      contextIds: ["ctx_tender"],
      conversationId: "conv-1",
    });
    expect(searchReq.contextIds).toEqual(["ctx_tender"]);

    const share = ContextShareRecord.parse({
      id: "csh_1",
      contextId: "ctx_tender",
      mode: "snapshot",
      snapshotId: "csn_1",
      snapshotAt: "2026-12-15T00:00:00Z",
      targetType: "space",
      targetId: "spc_b",
      grantedBy: "user:1",
      createdAt: "2026-12-15T00:00:00Z",
    });
    expect(share.canReshare).toBe(false);
    expect(share.permissions).toEqual(["search", "read"]);

    const detail = NamedContextDetail.parse({
      id: "ctx_tender",
      level: "space",
      scopeId: "shared:spc_a",
      spaceId: "spc_a",
      name: "Тендер Ромашка",
      memberCount: 1,
      shareCount: 1,
      createdBy: "user:1",
      updatedAt: "2026-12-15T00:00:00Z",
      members: [
        {
          refType: "file",
          refScope: "shared:spc_a",
          refId: "docs/offer.pdf",
          addedBy: "user:1",
          addedAt: "2026-12-15T00:00:00Z",
        },
      ],
      shares: [share],
    });
    expect(detail.readOnly).toBe(false);

    const active = ActiveContextsResponse.parse({
      items: [
        { kind: "thread", id: "thread:pricing", label: "Тред" },
        { kind: "space", id: "shared:spc_b", label: "Q4 Ромашка" },
        {
          kind: "named",
          id: "csh_1",
          label: "Тендер Ромашка",
          contextId: "ctx_tender",
          shareId: "csh_1",
          mode: "snapshot",
          snapshotAt: "2026-12-15T00:00:00Z",
          memberCount: 1,
        },
      ],
      hasDepartmentContext: false,
      hasCompanyContext: false,
    });
    expect(active.items).toHaveLength(3);

    const validMsgs = [
      { type: "contexts.list", requestId: "r-1", spaceId: "spc_a", includeShared: true },
      { type: "contexts.active", requestId: "r-2", spaceId: "spc_b", threadId: "pricing" },
      { type: "contexts.get", requestId: "r-3", contextId: "ctx_tender", spaceId: "spc_a" },
      {
        type: "contexts.create",
        requestId: "r-4",
        spaceId: "spc_a",
        name: "Тендер Ромашка",
        members: [{ refType: "file", refId: "docs/offer.pdf" }],
      },
      { type: "contexts.update", requestId: "r-5", contextId: "ctx_tender", spaceId: "spc_a", name: "Тендер 2026" },
      {
        type: "contexts.members.add",
        requestId: "r-6",
        contextId: "ctx_tender",
        spaceId: "spc_a",
        members: [{ refType: "thread", refId: "pricing" }],
      },
      {
        type: "contexts.members.remove",
        requestId: "r-7",
        contextId: "ctx_tender",
        spaceId: "spc_a",
        refType: "file",
        refScope: "shared:spc_a",
        refId: "docs/offer.pdf",
      },
      {
        type: "contexts.share",
        requestId: "r-8",
        contextId: "ctx_tender",
        spaceId: "spc_a",
        mode: "snapshot",
        targetType: "space",
        targetId: "spc_b",
      },
      { type: "contexts.share.revoke", requestId: "r-9", contextId: "ctx_tender", shareId: "csh_1", spaceId: "spc_a" },
      { type: "context.blocks", requestId: "r-10", path: "docs/offer.pdf", spaceId: "spc_b", sourceScope: "shared:spc_a", versionId: "v1" },
    ];
    for (const msg of validMsgs) {
      const parsed = parseClientMessage(JSON.stringify(msg));
      expect(parsed.ok).toBe(true);
    }

    const badShare = parseClientMessage(
      JSON.stringify({ type: "contexts.share", requestId: "r-bad", contextId: "ctx_1", mode: "copy", targetType: "space", targetId: "spc_b" }),
    );
    expect(badShare.ok).toBe(false);

    const serverMsg = ServerMessage.parse({ type: "contexts.shared", requestId: "r-8", share });
    expect(serverMsg.type).toBe("contexts.shared");
  });

  it("validates Stage 4 tabular schemas, context.query@1 routing, DB catalog events, and WS context.table", () => {
    expect(CONTEXT_QUERY_TOOL_KEY).toBe("context.query@1");
    expect(routeTool("context.query@1")).toEqual({ source: "registry", queue: "docs", name: "context.query" });
    expect(isTabularPath("docs/price-q4.xlsx")).toBe(true);
    expect(isTabularPath("inbox/export.csv")).toBe(true);
    expect(isTabularPath("inbox/data.tsv")).toBe(true);
    expect(isTabularPath("docs/report.pdf")).toBe(false);

    const schemaDoc = ContextTableSchemaDocument.parse({
      version: 1,
      path: "docs/price-q4.xlsx",
      format: "xlsx",
      sha256: "a".repeat(64),
      sheets: [
        {
          name: "Q4",
          rowCount: 25,
          columns: [
            { name: "sku", type: "string", nullCount: 0, distinctEstimate: 25 },
            { name: "margin", type: "number", nullCount: 0, min: 5.5, max: 32.1 },
          ],
          sampleRows: [{ sku: "RM-14", margin: 18.4 }],
        },
      ],
    });
    expect(schemaDoc.sheets[0]!.name).toBe("Q4");

    const qReq = ContextQueryRequest.parse({
      sourceType: "file",
      path: "docs/price-q4.xlsx",
      sheet: "Q4",
      filters: [{ column: "sku", op: "eq", value: "RM-14" }],
      aggregates: [{ fn: "avg", column: "margin", as: "avg_margin" }],
    });
    expect(qReq.limit).toBe(50);

    const qRes = ContextQueryResponse.parse({
      sourceType: "file",
      engine: "in_process",
      sheet: "Q4",
      columns: ["avg_margin"],
      rows: [{ avg_margin: 18.4 }],
      totalMatched: 1,
      anchor: { kind: "table", sheet: "Q4", rowStart: 14, rowEnd: 14, col: "margin" },
      containsSharedContext: true,
      untrusted: true,
    });
    expect(qRes.untrusted).toBe(true);

    const dbList = InternalDatabasesResponse.parse({
      databases: [
        {
          id: "erp",
          connectionId: "mcp:erp",
          title: "ERP Prod",
          engine: "postgres",
          status: "open",
          tablesTool: "erp_tables",
          sqlTool: "erp_sql",
          spaceIds: ["spc_1"],
        },
      ],
    });
    expect(dbList.databases[0]!.connectionId).toBe("mcp:erp");

    const ev = CortexEvent.parse({
      type: "connection.catalog_changed",
      id: "ev-1",
      time: "2026-12-15T00:00:00Z",
      tenant: "acme",
      pv: 5,
      connectionId: "mcp:erp",
      kind: "database",
      action: "upserted",
    });
    expect(ev.type).toBe("connection.catalog_changed");

    const tableReq = parseClientMessage(
      JSON.stringify({
        type: "context.table",
        requestId: "t-1",
        path: "docs/price-q4.xlsx",
        spaceId: "spc_b",
        sourceScope: "shared:spc_a",
        versionId: "v1",
      }),
    );
    expect(tableReq.ok).toBe(true);

    const tableRes = ServerMessage.parse({
      type: "context.table.result",
      requestId: "t-1",
      path: "docs/price-q4.xlsx",
      format: "xlsx",
      sheets: [{ name: "Q4", columns: ["sku", "margin"], rows: [{ sku: "RM-14", margin: 18.4 }], totalRows: 1 }],
    });
    expect(tableRes.type).toBe("context.table.result");
  });

  it("validates Stage 5 governance, policy, sensitivity, reranker, department, and org space schemas", () => {
    const policy = TenantContextPolicy.parse({});
    expect(policy.blockConfidentialWithExternalTools).toBe(true);
    expect(policy.defaultSensitivity).toBe("internal");

    const session = SessionTokenClaims.parse({
      iss: "megabrain-cortex",
      iat: 100,
      exp: 200,
      jti: "s-1",
      aud: "megabrain-session",
      sub: "user:42",
      tenant: "acme",
      roles: ["employee"],
      pv: 1,
      sid: "sid-1",
      dept_ancestors: [1, 7],
    });
    expect(session.dept_ancestors).toEqual([1, 7]);

    const cap = CapabilityTokenClaims.parse({
      iss: "megabrain-cortex",
      iat: 100,
      exp: 200,
      jti: "c-1",
      aud: "megabrain-run",
      sub: "user:42",
      tenant: "acme",
      run_id: "run-1",
      agent: { id: "harness", version: 1 },
      tools_hash: `sha256:${"a".repeat(64)}`,
      limits: { maxSteps: 10, maxTokens: 1000, timeout: "10m" },
      pv: 2,
      dept_ancestors: [1, 7],
      context_policy: policy,
      has_external_tools: true,
    });
    expect(cap.has_external_tools).toBe(true);
    expect(cap.context_policy?.blockConfidentialWithExternalTools).toBe(true);

    const spaceTok = SpaceTokenClaims.parse({
      iss: "megabrain-cortex",
      iat: 100,
      exp: 200,
      jti: "sp-1",
      aud: "megabrain-run",
      sub: "user:42",
      tenant: "acme",
      space_id: "spc_1",
      space_role: "editor",
      pv: 2,
      dept_ancestors: [1, 7],
      context_policy: policy,
    });
    expect(spaceTok.context_policy?.defaultSensitivity).toBe("internal");

    expect(CreateSpaceRequest.parse({ tenant: "acme", spaceId: "company:acme", kind: "company" }).kind).toBe("company");
    expect(CreateSpaceRequest.parse({ tenant: "acme", spaceId: "dept:7", kind: "department" }).kind).toBe("department");

    const reranker = InternalRerankerConfig.parse({
      enabled: true,
      baseUrl: "https://api.cohere.ai/v2/rerank",
      secretRef: "megabrain/llm/reranker#apiKey",
      model: "rerank-v3.5",
      topN: 25,
    });
    expect(reranker.topN).toBe(25);

    const depts = InternalDepartmentsResponse.parse({
      departments: [{ id: 7, name: "Продажи", parentId: 1, ancestors: [1, 7] }],
    });
    expect(depts.departments[0]!.name).toBe("Продажи");

    // Metadata-only source summary strictly rejects content fields like `body` or `snippet`
    expect(
      InternalContextSourceSummary.safeParse({
        scope: "company:acme",
        sourceKind: "file",
        sourceId: "docs/policy.pdf",
        versionId: "v1",
        status: "ready",
        chunkCount: 4,
        verified: true,
        sensitivity: "confidential",
        expired: false,
        updatedAt: "2026-12-17T00:00:00Z",
        body: "FORBIDDEN",
      }).success,
    ).toBe(false);

    expect(
      InternalCreateOrgContextRequest.parse({
        level: "department",
        departmentId: 7,
        name: "Регламенты продаж",
        verified: true,
        sensitivity: "internal",
        createdBy: "user:1",
      }).level,
    ).toBe("department");

    expect(
      InternalCurateSourceRequest.parse({
        scope: "company:acme",
        sourceKind: "file",
        sourceId: "docs/policy.pdf",
        verified: true,
        sensitivity: "confidential",
        expiresAt: "2027-01-01T00:00:00Z",
      }).sensitivity,
    ).toBe("confidential");

    for (const ev of [
      { type: "llm.reranker_model_changed", id: "e1", time: "2026-12-17T00:00:00Z", tenant: "acme", pv: 3, enabled: true, model: "rerank-v3.5" },
      { type: "policy.context_updated", id: "e2", time: "2026-12-17T00:00:00Z", tenant: "acme", pv: 4 },
      { type: "user.department_changed", id: "e3", time: "2026-12-17T00:00:00Z", tenant: "acme", pv: 5, userIds: ["user:42"], departmentId: 9 },
    ]) {
      expect(CortexEvent.parse(ev).type).toBe(ev.type);
    }
  });

  it("enforces canonical contract boundaries against cross-repo drift (NamedContextSummary.expired, departmentName, IndexStatus)", () => {
    // 1. NamedContextSummary accepts optional `expired` boolean and empty `departmentName` (up to 200 chars, no min(1))
    const baseSummary = {
      id: "ctx_1",
      level: "department" as const,
      scopeId: "dept:7",
      name: "Юротдел",
      memberCount: 3,
      createdBy: "curator:1",
      updatedAt: "2026-12-17T00:00:00Z",
    };
    expect(NamedContextSummary.parse({ ...baseSummary, expired: true, departmentName: "" })).toMatchObject({
      expired: true,
      departmentName: "",
    });
    expect(NamedContextSummary.safeParse({ ...baseSummary, departmentName: "a".repeat(201) }).success).toBe(false);

    // CitationRef and ActiveContextChip also accept empty departmentName without min(1), max 200
    const baseCitation = {
      index: 1,
      citationId: "S1",
      sourceId: "docs/a.pdf",
      scope: "dept:7",
      title: "a.pdf",
      snippet: "ok",
      anchor: { kind: "doc" as const },
    };
    expect(CitationRef.safeParse({ ...baseCitation, departmentName: "" }).success).toBe(true);
    expect(CitationRef.safeParse({ ...baseCitation, departmentName: "x".repeat(201) }).success).toBe(false);

    const baseChip = { kind: "department" as const, id: "dept:7", label: "Отдел" };
    expect(ActiveContextChip.safeParse({ ...baseChip, departmentName: "" }).success).toBe(true);
    expect(ActiveContextChip.safeParse({ ...baseChip, departmentName: "x".repeat(201) }).success).toBe(false);

    // 2. Canonical IndexStatus allows strictly queued|indexing|ready|failed; InternalContextSourceSummary adds deleted
    for (const ok of ["queued", "indexing", "ready", "failed"]) {
      expect(IndexStatus.safeParse(ok).success).toBe(true);
    }
    for (const bad of ["processing", "error", "deleted"]) {
      expect(IndexStatus.safeParse(bad).success).toBe(false);
    }

    const baseSource = {
      scope: "company:acme",
      sourceKind: "file" as const,
      sourceId: "docs/policy.pdf",
      versionId: "v1",
      chunkCount: 0,
      verified: false,
      sensitivity: "internal" as const,
      expired: false,
      updatedAt: "2026-12-17T00:00:00Z",
    };
    for (const ok of ["queued", "indexing", "ready", "failed", "deleted"]) {
      expect(InternalContextSourceSummary.safeParse({ ...baseSource, status: ok }).success).toBe(true);
    }
    for (const bad of ["processing", "error"]) {
      expect(InternalContextSourceSummary.safeParse({ ...baseSource, status: bad }).success).toBe(false);
    }
  });
});
