import { randomUUID } from "node:crypto";
import { readdir } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { Redis } from "ioredis";
import {
  createToolActivities,
  docCreateTool,
  docEditTool,
  docReadTool,
  FakeLanguageModel,
  S3BlobStore,
  SpaceClient,
  type ToolOutcome,
} from "@megabrain/activities";
import { CortexClient, MemoryTokenStore, PermissionCache, TokenVerifier } from "@megabrain/auth";
import { DOCX_MEDIA_TYPE, type ServerMessage } from "@megabrain/contracts";
import { startStub, type RunningStub } from "@megabrain/cortex-stub";
import { applyDocPatch, compileDocx, parseDocx, type DocBlueprintInput } from "@megabrain/docx-kit";
import { CortexSpaceAccess, openClient, SpaceFiles, startGateway, type Gateway, type TestClient } from "@megabrain/gateway";
import { buildSpaceServer, migrate, ObjectStore, PostgresWorkspaceSearchStore, SpaceDb } from "@megabrain/space";
import { DeviceBridge, DeviceRevocations, PresenceRegistry, RedisStreamPort, StreamHub } from "@megabrain/stream";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const ADMIN_URL = process.env.MB_SPACE_ADMIN_DB ?? "postgres://temporal:temporal@127.0.0.1:15432/megabrain";
const APP_URL = process.env.MB_SPACE_DB ?? "postgres://megabrain_space:megabrain_space@127.0.0.1:15432/megabrain";
const REDIS_URL = process.env.MB_REDIS_URL ?? "redis://127.0.0.1:16379";
const s3Cfg = {
  endpoint: process.env.MB_S3_ENDPOINT ?? "http://127.0.0.1:18333",
  bucket: "megabrain",
  accessKeyId: "megabrain",
  secretAccessKey: "megabrain-dev-secret",
};

describe("docx-editor: сквозной цикл doc.create@1 -> search.query -> doc.read@1 -> files.write -> doc.edit@1 + 409 + viewer 403 + real soffice QA", () => {
  const tag = randomUUID().slice(0, 8);
  const tenant = `docx-${tag}`;
  const spcId = `spc_doc_${tag}`;
  const OWNER = "user:42";
  const VIEWER = "user:7";

  let stub: RunningStub;
  let db: SpaceDb;
  let search: PostgresWorkspaceSearchStore;
  let redis: Redis;
  let spaceUrl: string;
  let closeSpace: () => Promise<void>;
  let gw: Gateway;
  let ownerClient: TestClient;
  let viewerClient: TestClient;
  let permissions: PermissionCache;
  let tokenStore: MemoryTokenStore;
  let tools: ReturnType<typeof createToolActivities>;
  let harnessRunId: string;
  let farmRunId: string;

  async function authorizeRun(
    userId: string,
    agentId: string,
    version: number,
    opts: { spaceId?: string; clientFacing?: boolean } = {},
  ): Promise<{ runId: string; token: string }> {
    const runId = `run-${tag}-${randomUUID().slice(0, 6)}`;
    const res = await fetch(`${stub.baseUrl}/internal/v1/runs`, {
      method: "POST",
      headers: { authorization: `Bearer ${stub.technicalToken}`, "content-type": "application/json" },
      body: JSON.stringify({
        runId,
        userId,
        agentId,
        version,
        ...(opts.spaceId ? { spaceId: opts.spaceId } : {}),
        ...(opts.clientFacing !== undefined ? { clientFacing: opts.clientFacing } : {}),
      }),
    });
    expect(res.status, `authorizeRun ${agentId}`).toBe(200);
    const { token } = (await res.json()) as { token: string };
    await tokenStore.set(runId, token);
    return { runId, token };
  }

  async function sessionToken(userId: string): Promise<string> {
    const res = await fetch(`${stub.baseUrl}/stub/session`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ userId }),
    });
    expect(res.status).toBe(200);
    return ((await res.json()) as { token: string }).token;
  }

  function makeBlueprint(tokenWord: string): DocBlueprintInput {
    return {
      version: 1,
      meta: { title: `Договор поставки ${tokenWord}`, author: "Отдел закупок" },
      page: { size: "A4", orientation: "portrait", margins: "normal" },
      headerFooter: { headerText: "Мегабрейн — Внутренний документ", footerText: "Стр.", showPageNumbers: true, differentFirstPage: false },
      theme: "corporate",
      blocks: [
        { id: "h1", type: "heading", level: 1, runs: [{ text: "1. Общие положения" }] },
        { id: "p1", type: "paragraph", runs: [{ text: `Поставка оборудования по контракту ${tokenWord} в течение 10 рабочих дней.` }] },
        {
          id: "t1",
          type: "table",
          headerRow: true,
          columns: [{ widthPct: 60 }, { widthPct: 40, align: "right" }],
          rows: [
            { cells: [{ runs: [{ text: "Наименование" }] }, { runs: [{ text: "Сумма, ₽" }] }] },
            { cells: [{ runs: [{ text: "Кластер хранения" }] }, { runs: [{ text: "1 200 000" }] }] },
          ],
        },
      ],
    };
  }

  beforeAll(async () => {
    await migrate(ADMIN_URL);
    stub = await startStub((cfg) => {
      cfg.tenant = tenant;
      cfg.spaces[spcId] = {
        title: `Документы ${tag}`,
        slug: `docs-${tag}`,
        description: "Общее пространство для .docx",
        status: "active",
        quotaBytes: 500 * 1024 * 1024,
        members: { [OWNER]: "owner", [VIEWER]: "viewer" },
        agents: ["supplier-monitor"],
        connections: [],
      };
    });

    db = new SpaceDb(APP_URL);
    search = new PostgresWorkspaceSearchStore(APP_URL);
    redis = new Redis(REDIS_URL);

    const objects = new ObjectStore({
      bucket: s3Cfg.bucket,
      config: { endpoint: s3Cfg.endpoint, credentials: { accessKeyId: s3Cfg.accessKeyId, secretAccessKey: s3Cfg.secretAccessKey } },
    });
    const verifier = new TokenVerifier({ cortexUrl: stub.baseUrl });
    const spaceApp = buildSpaceServer({
      db,
      objects,
      verifier,
      technicalTokens: [stub.technicalToken],
      search,
    });
    await spaceApp.listen({ port: 0, host: "127.0.0.1" });
    spaceUrl = `http://127.0.0.1:${(spaceApp.server.address() as AddressInfo).port}`;
    closeSpace = () => spaceApp.close();

    // Provision personal space for OWNER and shared space `spcId`
    for (const payload of [
      { tenant, user: OWNER },
      { tenant, spaceId: `shared:${spcId}`, kind: "shared" },
    ]) {
      const r = await fetch(`${spaceUrl}/v1/spaces`, {
        method: "POST",
        headers: { authorization: `Bearer ${stub.technicalToken}`, "content-type": "application/json" },
        body: JSON.stringify(payload),
      });
      expect(r.status).toBe(200);
    }

    const cortex = new CortexClient({ baseUrl: stub.baseUrl, technicalToken: stub.technicalToken });
    tokenStore = new MemoryTokenStore();
    permissions = new PermissionCache({ cortex, verifier, store: tokenStore });
    const spaceClient = new SpaceClient(spaceUrl, permissions);
    const blobs = new S3BlobStore({
      bucket: s3Cfg.bucket,
      prefix: `test/docx-${tag}/`,
      config: { endpoint: s3Cfg.endpoint, credentials: { accessKeyId: s3Cfg.accessKeyId, secretAccessKey: s3Cfg.secretAccessKey } },
    });

    const vlm = new FakeLanguageModel([
      { text: '{"status":"passed","issues":[]}' },
      { text: '{"status":"passed","issues":[]}' },
      { text: '{"status":"passed","issues":[]}' },
    ]);
    const resolveVisionModels = async () => [{ model: vlm, ref: { provider: "mock", id: "vlm" } }];

    tools = createToolActivities({
      handlers: [
        docCreateTool({ space: spaceClient, visualQa: { resolveVisionModels } }),
        docReadTool({ space: spaceClient }),
        docEditTool({ space: spaceClient, visualQa: { resolveVisionModels } }),
      ],
      permissions,
      blobs,
      context: () => ({ cancellationSignal: new AbortController().signal, heartbeat: () => undefined }),
    });

    const hAuth = await authorizeRun(OWNER, "harness", 1);
    harnessRunId = hAuth.runId;
    const fAuth = await authorizeRun(OWNER, "supplier-monitor", 8, { clientFacing: true });
    farmRunId = fAuth.runId;

    const spaceAccess = new CortexSpaceAccess(cortex, redis);
    const stream = new RedisStreamPort({ redis });
    gw = await startGateway({
      runtime: {} as never,
      hub: new StreamHub(stream, 100),
      presence: new PresenceRegistry(redis),
      bridge: new DeviceBridge(redis),
      revocations: new DeviceRevocations(redis),
      verifier,
      gatewayId: `gw-docx-${tag}`,
      spaceAccess,
      workspaceSearch: search,
      files: new SpaceFiles(spaceUrl, async () => hAuth.token, {
        spaceToken: async (t, sid, uid) => {
          const m = await spaceAccess.getMember(t, sid, uid);
          if (!m) throw new Error("forbidden");
          return m.spaceToken;
        },
      }),
      subscribeDeviceCalls: async () => () => undefined,
    });

    ownerClient = await openClient(gw.url, await sessionToken(OWNER));
    viewerClient = await openClient(gw.url, await sessionToken(VIEWER));
  }, 60_000);

  afterAll(async () => {
    await ownerClient?.close();
    await viewerClient?.close();
    await gw?.close();
    await closeSpace?.();
    // Clean up test rows for this isolated tenant
    const adminDb = new SpaceDb(ADMIN_URL);
    try {
      await adminDb.pool.query("DELETE FROM search_documents WHERE tenant = $1", [tenant]);
      await adminDb.pool.query("DELETE FROM artifacts WHERE tenant = $1", [tenant]);
      await adminDb.pool.query("DELETE FROM grants WHERE tenant = $1", [tenant]);
      await adminDb.pool.query("DELETE FROM files WHERE tenant = $1", [tenant]);
      await adminDb.pool.query("DELETE FROM spaces WHERE tenant = $1", [tenant]);
    } finally {
      await adminDb.close();
    }
    await search?.close();
    await db?.close();
    redis?.disconnect();
    await stub?.close();
  }, 60_000);

  it("выполняет полный цикл doc.create@1 (с реальным soffice+pdftoppm QA) -> search.query -> doc.read@1 -> files.write -> 409 conflict -> doc.edit@1", async () => {
    const uniqueWord = `КВАНТ-${tag.toUpperCase()}`;
    const docPath = `docs/contract-${tag}.docx`;
    const beforeTmp = new Set((await readdir(tmpdir())).filter((d) => d.startsWith("mb-docx-qa-")));

    // 1. Create document in docs/ with REAL LibreOffice + pdftoppm visual QA
    const createOut: ToolOutcome = await tools.executeTool({
      runId: harnessRunId,
      workflowId: `wf-${tag}`,
      toolCallId: "tc-create",
      tool: "doc.create@1",
      input: {
        slug: `contract-${tag}`,
        path: docPath,
        blueprint: makeBlueprint(uniqueWord),
        verifyVisual: true,
      },
      tenant,
      userId: OWNER,
      agentId: "harness",
    });

    expect(createOut.ok).toBe(true);
    if (!createOut.ok || !("output" in createOut)) throw new Error("expected inline output");
    const created = createOut.output as {
      path: string;
      sha256: string;
      pageCount?: number;
      wordCount: number;
      sectionsCount: number;
      visualStatus: string;
      artifact: { path: string; doc: { fidelity: string; visualStatus: string; pageCount?: number } };
    };
    expect(created.path).toBe(docPath);
    expect(created.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(created.visualStatus).toBe("passed");
    expect(created.pageCount).toBeGreaterThanOrEqual(1);
    expect(created.artifact.doc.fidelity).toBe("lossless");

    // Verify ZERO leaked mb-docx-qa-* temp dirs
    const afterTmp = (await readdir(tmpdir())).filter((d) => d.startsWith("mb-docx-qa-") && !beforeTmp.has(d));
    expect(afterTmp).toEqual([]);

    // 2. Immediate WebSocket search.query finds indexed text inside the .docx
    ownerClient.send({ type: "search.query", requestId: "sq-1", query: uniqueWord });
    const sq1 = (await ownerClient.waitFor((m) => m.type === "search.results" && m.requestId === "sq-1", 10_000)) as Extract<
      ServerMessage,
      { type: "search.results" }
    >;
    expect(sq1.hits.some((h) => h.kind === "file" && h.filePath === docPath)).toBe(true);

    // 3. Space /v1/files/read returns fresh .derived plain text (NOT raw ZIP!)
    const hTok = (await permissions.get(harnessRunId)).token;
    const spaceRead1 = await fetch(`${spaceUrl}/v1/files/read`, {
      method: "POST",
      headers: { authorization: `Bearer ${hTok}`, "content-type": "application/json" },
      body: JSON.stringify({ path: docPath }),
    });
    expect(spaceRead1.status).toBe(200);
    const spaceRead1Json = (await spaceRead1.json()) as { text: string; untrusted: boolean };
    expect(spaceRead1Json.text).toContain(uniqueWord);
    expect(spaceRead1Json.untrusted).toBe(true);

    // 4. doc.read@1 restores lossless blueprint with stable IDs and untrusted: true
    const readOut = await tools.executeTool({
      runId: harnessRunId,
      workflowId: `wf-${tag}`,
      toolCallId: "tc-read-1",
      tool: "doc.read@1",
      input: { path: docPath },
      tenant,
      userId: OWNER,
      agentId: "harness",
    });
    expect(readOut.ok).toBe(true);
    if (!readOut.ok || !("output" in readOut)) throw new Error("expected read output");
    const read1 = readOut.output as { sha256: string; fidelity: string; untrusted: boolean; blocks: Array<{ id: string }> };
    expect(read1.untrusted).toBe(true);
    expect(read1.fidelity).toBe("lossless");
    expect(read1.sha256).toBe(created.sha256);
    expect(read1.blocks.map((b) => b.id)).toEqual(["h1", "p1", "t1"]);

    // 5. User edits the document via Gateway WS files.write (base64 + expectedSha256)
    const userWord = `ПОЛЬЗОВАТЕЛЬ-${tag.toUpperCase()}`;
    const userPatched = applyDocPatch(makeBlueprint(uniqueWord), [
      { op: "append", blocks: [{ id: "p_user", type: "paragraph", runs: [{ text: `Правка клиента: ${userWord}` }] }] },
    ]);
    const userCompiled = await compileDocx(userPatched);

    ownerClient.send({
      type: "files.write",
      requestId: "fw-user-1",
      path: docPath,
      content: Buffer.from(userCompiled.bytes).toString("base64"),
      encoding: "base64",
      mediaType: DOCX_MEDIA_TYPE,
      expectedSha256: read1.sha256,
    });
    const fwRes = (await ownerClient.waitFor((m) => m.type === "files.written" && m.requestId === "fw-user-1", 10_000)) as Extract<
      ServerMessage,
      { type: "files.written" }
    >;
    expect(fwRes.file.sha256).toBe(userCompiled.sha256);

    // Search immediately sees the user's edit
    ownerClient.send({ type: "search.query", requestId: "sq-2", query: userWord });
    const sq2 = (await ownerClient.waitFor((m) => m.type === "search.results" && m.requestId === "sq-2", 10_000)) as Extract<
      ServerMessage,
      { type: "search.results" }
    >;
    expect(sq2.hits.some((h) => h.kind === "file" && h.filePath === docPath)).toBe(true);

    // 6. Agent doc.edit@1 with STALE expectedSha256 fails with conflict + currentSha256 (0 overwrite)
    const staleEdit = await tools.executeTool({
      runId: harnessRunId,
      workflowId: `wf-${tag}`,
      toolCallId: "tc-edit-stale",
      tool: "doc.edit@1",
      input: {
        path: docPath,
        expectedSha256: read1.sha256, // stale!
        ops: [{ op: "set_theme", theme: "minimal" }],
        verifyVisual: false,
      },
      tenant,
      userId: OWNER,
      agentId: "harness",
    });
    expect(staleEdit.ok).toBe(false);
    if (staleEdit.ok) throw new Error("expected conflict");
    expect(staleEdit.error.code).toBe("conflict");
    expect(staleEdit.error.message).toContain(userCompiled.sha256);

    // 7. Agent re-reads and applies doc.edit@1 with fresh expectedSha256
    const agentWord = `АГЕНТРЕД-${tag.toUpperCase()}`;
    const freshEdit = await tools.executeTool({
      runId: harnessRunId,
      workflowId: `wf-${tag}`,
      toolCallId: "tc-edit-fresh",
      tool: "doc.edit@1",
      input: {
        path: docPath,
        expectedSha256: userCompiled.sha256,
        ops: [
          {
            op: "update_table",
            blockId: "t1",
            action: "setCell",
            rowIndex: 1,
            colIndex: 1,
            cell: { runs: [{ text: "1 450 000", bold: true }] },
          },
          { op: "append", blocks: [{ id: "p_agent", type: "paragraph", runs: [{ text: `Уточнение агента: ${agentWord}` }] }] },
        ],
        verifyVisual: false,
      },
      tenant,
      userId: OWNER,
      agentId: "harness",
    });
    expect(freshEdit.ok).toBe(true);
    if (!freshEdit.ok || !("output" in freshEdit)) throw new Error("expected fresh edit ok");
    const edited = freshEdit.output as { sha256: string; appliedOps: number; versionId: string };
    expect(edited.appliedOps).toBe(2);
    expect(edited.sha256).not.toBe(userCompiled.sha256);

    // Both search.query and /v1/files/read reflect the latest agent edit!
    ownerClient.send({ type: "search.query", requestId: "sq-3", query: agentWord });
    const sq3 = (await ownerClient.waitFor((m) => m.type === "search.results" && m.requestId === "sq-3", 10_000)) as Extract<
      ServerMessage,
      { type: "search.results" }
    >;
    expect(sq3.hits.some((h) => h.kind === "file" && h.filePath === docPath)).toBe(true);

    const spaceRead2 = await fetch(`${spaceUrl}/v1/files/read`, {
      method: "POST",
      headers: { authorization: `Bearer ${hTok}`, "content-type": "application/json" },
      body: JSON.stringify({ path: docPath }),
    });
    expect(((await spaceRead2.json()) as { text: string }).text).toContain(agentWord);

    // 8. Farm agent without grant cannot doc.read@1 the owner's document
    const noGrantRead = await tools.executeTool({
      runId: farmRunId,
      workflowId: `wf-farm-${tag}`,
      toolCallId: "tc-farm-read",
      tool: "doc.read@1",
      input: { path: docPath },
      tenant,
      userId: OWNER,
      agentId: "supplier-monitor",
    });
    expect(noGrantRead.ok).toBe(false);
    if (!noGrantRead.ok) {
      expect(["not_found", "forbidden"]).toContain(noGrantRead.error.code);
    }
  }, 60_000);

  it("обеспечивает контроль прав в общем Space: owner записывает и конфликтует по 409, viewer читает и получает 403 на запись", async () => {
    const sharedPath = `docs/shared-${tag}.docx`;
    const compiled = await compileDocx(makeBlueprint(`ОБЩИЙ-${tag.toUpperCase()}`));
    const b64 = Buffer.from(compiled.bytes).toString("base64");

    // Owner writes to shared space
    ownerClient.send({
      type: "files.write",
      requestId: "sp-w1",
      spaceId: spcId,
      path: sharedPath,
      content: b64,
      encoding: "base64",
      mediaType: DOCX_MEDIA_TYPE,
    });
    const w1 = (await ownerClient.waitFor((m) => m.type === "files.written" && m.requestId === "sp-w1", 10_000)) as Extract<
      ServerMessage,
      { type: "files.written" }
    >;
    expect(w1.file.sha256).toBe(compiled.sha256);

    // Owner stale expectedSha256 -> WS error code="conflict" with connection staying alive
    ownerClient.send({
      type: "files.write",
      requestId: "sp-w-conflict",
      spaceId: spcId,
      path: sharedPath,
      content: b64,
      encoding: "base64",
      mediaType: DOCX_MEDIA_TYPE,
      expectedSha256: "0".repeat(64),
    });
    const wConflict = (await ownerClient.waitFor((m) => m.type === "error" && m.ref === "sp-w-conflict", 10_000)) as Extract<
      ServerMessage,
      { type: "error" }
    >;
    expect(wConflict.code).toBe("conflict");
    expect(wConflict.message).toContain(compiled.sha256);

    // Viewer can list & download shared .docx
    viewerClient.send({ type: "files.list", requestId: "sp-v-list", spaceId: spcId, prefix: "docs/" });
    const vList = (await viewerClient.waitFor((m) => m.type === "files.listing" && m.requestId === "sp-v-list", 10_000)) as Extract<
      ServerMessage,
      { type: "files.listing" }
    >;
    expect(vList.files.some((f) => f.path === sharedPath && f.sha256 === compiled.sha256)).toBe(true);

    viewerClient.send({ type: "files.download", requestId: "sp-v-dl", spaceId: spcId, path: sharedPath });
    const vDl = (await viewerClient.waitFor((m) => m.type === "files.download.ready" && m.requestId === "sp-v-dl", 10_000)) as Extract<
      ServerMessage,
      { type: "files.download.ready" }
    >;
    const dlBytes = new Uint8Array(await (await fetch(vDl.url)).arrayBuffer());
    const parsedShared = await parseDocx(dlBytes);
    expect(parsedShared.fidelity).toBe("lossless");

    // Viewer gets 403 forbidden on WS files.write
    viewerClient.send({
      type: "files.write",
      requestId: "sp-v-write",
      spaceId: spcId,
      path: sharedPath,
      content: b64,
      encoding: "base64",
      mediaType: DOCX_MEDIA_TYPE,
      expectedSha256: compiled.sha256,
    });
    const vErr = (await viewerClient.waitFor((m) => m.type === "error" && m.ref === "sp-v-write", 10_000)) as Extract<
      ServerMessage,
      { type: "error" }
    >;
    expect(vErr.code).toBe("forbidden");
  }, 60_000);
});
