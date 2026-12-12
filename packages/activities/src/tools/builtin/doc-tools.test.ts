import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { DOCX_MEDIA_TYPE } from "@megabrain/contracts";
import { compileDocx, parseDocx, type DocBlueprintInput } from "@megabrain/docx-kit";
import type { SpaceClient } from "../space.js";
import { ToolError, type ToolCallContext } from "../types.js";
import { docCreateTool, docEditTool, docReadTool } from "./doc-tools.js";

function makeCtx(overrides: Partial<ToolCallContext> = {}): ToolCallContext {
  return {
    runId: "run-doc-1",
    workflowId: "wf-doc-1",
    toolCallId: "tc-1",
    idempotencyKey: "wf-doc-1/tc-1",
    tenant: "acme",
    userId: "user:42",
    agentId: "harness",
    signal: new AbortController().signal,
    heartbeat: vi.fn(),
    ...overrides,
  };
}

function sampleDoc(): DocBlueprintInput {
  return {
    version: 1,
    meta: { title: "Коммерческое предложение", author: "Менеджер" },
    theme: "corporate",
    blocks: [
      { id: "h1", type: "heading", level: 1, runs: [{ text: "1. Предмет предложения" }] },
      { id: "p1", type: "paragraph", runs: [{ text: "Поставка оборудования в срок 14 дней." }] },
      {
        id: "t1",
        type: "table",
        headerRow: true,
        columns: [{ widthPct: 60 }, { widthPct: 40, align: "right" }],
        rows: [
          { cells: [{ runs: [{ text: "Позиция" }] }, { runs: [{ text: "Сумма, ₽" }] }] },
          { cells: [{ runs: [{ text: "Сервер Rack 2U" }] }, { runs: [{ text: "450 000" }] }] },
        ],
      },
    ],
  };
}

function createMockSpace() {
  const files = new Map<string, { bytes: Uint8Array; sha256: string; versionId: string }>();
  let ver = 0;
  let denyWrite = false;
  let denyRead = false;

  const space = {
    setDenyWrite: (v: boolean) => {
      denyWrite = v;
    },
    setDenyRead: (v: boolean) => {
      denyRead = v;
    },
    files,
    call: vi.fn(async (_runId: string, method: string, path: string, body?: Record<string, unknown>) => {
      if (method === "POST" && path === "/v1/artifacts") {
        const buf = Buffer.from(body!.content as string, "base64");
        const sha256 = createHash("sha256").update(buf).digest("hex");
        const filePath = `artifacts/harness/run-doc-1/${body!.name as string}`;
        ver += 1;
        files.set(filePath, { bytes: new Uint8Array(buf), sha256, versionId: `v${ver}` });
        return {
          id: "art-1",
          type: body!.mediaType,
          title: body!.title,
          path: filePath,
          author: { user: "user:42", agent: "harness", runId: "run-doc-1" },
          sources: body!.sources ?? [],
          createdAt: "2026-12-12T10:00:00.000Z",
        };
      }
      if (method === "POST" && path === "/v1/files/write") {
        if (denyWrite) throw new ToolError("forbidden", "write requires owner or editor role");
        const targetPath = body!.path as string;
        const expected = body!.expectedSha256 as string | undefined;
        const existing = files.get(targetPath);
        if (expected && (!existing || existing.sha256 !== expected)) {
          throw new ToolError("conflict", `file was modified concurrently (currentSha256=${existing?.sha256 ?? "none"})`);
        }
        const buf = Buffer.from(body!.content as string, "base64");
        const sha256 = createHash("sha256").update(buf).digest("hex");
        ver += 1;
        const versionId = `v${ver}`;
        files.set(targetPath, { bytes: new Uint8Array(buf), sha256, versionId });
        return {
          path: targetPath,
          size: buf.byteLength,
          mediaType: body!.mediaType,
          sha256,
          versionId,
          createdAt: "2026-12-12T10:01:00.000Z",
          author: { user: "user:42" },
          sources: body!.sources ?? [],
        };
      }
      throw new Error(`unexpected Space call ${method} ${path}`);
    }),
    downloadBinary: vi.fn(async (_runId: string, filePath: string) => {
      if (denyRead) throw new ToolError("not_found", "not found");
      const entry = files.get(filePath);
      if (!entry) throw new ToolError("not_found", "not found");
      return entry.bytes;
    }),
  };

  return space;
}

describe("tool-execution: doc.create@1, doc.read@1 и doc.edit@1", () => {
  it("doc.create@1 создаёт .docx в artifacts/ и в docs/, возвращает artifact.doc и visualStatus", async () => {
    const mock = createMockSpace();
    const create = docCreateTool({
      space: mock as unknown as SpaceClient,
      visualQa: {
        execFile: async () => {
          throw new Error("no soffice");
        },
      },
    });

    // 1. Default artifacts/ path with verifyVisual=false
    const r1 = (await create.execute("doc.create@1", { blueprint: sampleDoc(), slug: "offer-q4", verifyVisual: false }, makeCtx())) as Record<string, unknown>;
    expect(r1.path).toBe("artifacts/harness/run-doc-1/offer-q4.docx");
    expect(r1.visualStatus).toBe("skipped");
    expect(r1.wordCount).toBeGreaterThan(5);
    expect(r1.sectionsCount).toBe(1);
    expect(r1.artifact).toMatchObject({
      path: "artifacts/harness/run-doc-1/offer-q4.docx",
      title: "Коммерческое предложение",
      mediaType: DOCX_MEDIA_TYPE,
      doc: {
        wordCount: r1.wordCount,
        sectionsCount: 1,
        fidelity: "lossless",
        visualStatus: "skipped",
      },
    });

    // Stored bytes are valid lossless .docx
    const stored = mock.files.get("artifacts/harness/run-doc-1/offer-q4.docx")!;
    const parsed = await parseDocx(stored.bytes);
    expect(parsed.fidelity).toBe("lossless");
    expect(parsed.blueprint.meta.title).toBe("Коммерческое предложение");

    // 2. Explicit docs/ path uses POST /v1/files/write
    const r2 = (await create.execute(
      "doc.create@1",
      { blueprint: sampleDoc(), slug: "offer-docs", path: "docs/offer-q4.docx", verifyVisual: true },
      makeCtx(),
    )) as Record<string, unknown>;
    expect(r2.path).toBe("docs/offer-q4.docx");
    expect(r2.visualStatus).toBe("skipped"); // graceful degradation when soffice throws
  });

  it("doc.create@1 отклоняет пустой документ, небезопасную ссылку, путь вне docs/ и 403 при отсутствии прав записи", async () => {
    const mock = createMockSpace();
    const create = docCreateTool({ space: mock as unknown as SpaceClient });

    // Empty whitespace-only body
    await expect(
      create.execute(
        "doc.create@1",
        {
          slug: "empty-doc",
          blueprint: { version: 1, meta: { title: "Пустой" }, blocks: [{ id: "p1", type: "paragraph", runs: [{ text: "   " }] }] },
        },
        makeCtx(),
      ),
    ).rejects.toMatchObject({ code: "invalid_input" });

    // Unsafe javascript: link
    await expect(
      create.execute(
        "doc.create@1",
        {
          slug: "xss-doc",
          blueprint: {
            version: 1,
            meta: { title: "XSS" },
            blocks: [{ id: "p1", type: "paragraph", runs: [{ text: "click", link: "javascript:alert(1)" }] }],
          },
        },
        makeCtx(),
      ),
    ).rejects.toMatchObject({ code: "invalid_input" });

    // Path outside docs/
    await expect(
      create.execute("doc.create@1", { slug: "bad-path", path: "inbox/x.docx", blueprint: sampleDoc() }, makeCtx()),
    ).rejects.toMatchObject({ code: "invalid_input" });

    // No write permission in docs/ -> 403 forbidden
    mock.setDenyWrite(true);
    await expect(
      create.execute("doc.create@1", { slug: "no-perm", path: "docs/no-perm.docx", blueprint: sampleDoc(), verifyVisual: false }, makeCtx()),
    ).rejects.toMatchObject({ code: "forbidden" });
    expect(mock.files.size).toBe(0);
  });

  it("doc.read@1 возвращает структуру с id, sha256, untrusted=true и соблюдает гранты и invalid_docx", async () => {
    const mock = createMockSpace();
    const compiled = await compileDocx(sampleDoc());
    mock.files.set("docs/proposal.docx", { bytes: compiled.bytes, sha256: compiled.sha256, versionId: "v1" });
    mock.files.set("docs/corrupt.docx", { bytes: Buffer.from("not a zip"), sha256: "e".repeat(64), versionId: "v1" });

    const read = docReadTool({ space: mock as unknown as SpaceClient });
    const res = (await read.execute("doc.read@1", { path: "docs/proposal.docx" }, makeCtx())) as Record<string, unknown>;
    expect(res.untrusted).toBe(true);
    expect(res.fidelity).toBe("lossless");
    expect(res.warnings).toEqual([]);
    expect(res.sha256).toBe(compiled.sha256);
    expect((res.blocks as Array<{ id: string }>).map((b) => b.id)).toEqual(["h1", "p1", "t1"]);

    // Corrupt file -> invalid_docx
    await expect(read.execute("doc.read@1", { path: "docs/corrupt.docx" }, makeCtx())).rejects.toMatchObject({
      code: "invalid_docx",
    });

    // Missing grant -> not_found
    mock.setDenyRead(true);
    await expect(read.execute("doc.read@1", { path: "docs/proposal.docx" }, makeCtx())).rejects.toMatchObject({
      code: "not_found",
    });
  });

  it("doc.edit@1 атомарно применяет ops, проверяет expectedSha256 (conflict) и соблюдает 403 для viewer", async () => {
    const mock = createMockSpace();
    const compiled = await compileDocx(sampleDoc());
    mock.files.set("docs/proposal.docx", { bytes: compiled.bytes, sha256: compiled.sha256, versionId: "v1" });

    const edit = docEditTool({ space: mock as unknown as SpaceClient });

    // Stale expectedSha256 fails early with conflict and currentSha256
    try {
      await edit.execute(
        "doc.edit@1",
        {
          path: "docs/proposal.docx",
          expectedSha256: "0".repeat(64),
          ops: [{ op: "set_meta", meta: { title: "Конфликт" } }],
          verifyVisual: false,
        },
        makeCtx(),
      );
      expect.unreachable("expected conflict");
    } catch (err) {
      expect(err).toBeInstanceOf(ToolError);
      expect((err as ToolError).code).toBe("conflict");
      expect((err as ToolError).message).toContain(compiled.sha256);
    }

    // Valid edit with matching expectedSha256
    const res = (await edit.execute(
      "doc.edit@1",
      {
        path: "docs/proposal.docx",
        expectedSha256: compiled.sha256,
        ops: [
          {
            op: "update_table",
            blockId: "t1",
            action: "setCell",
            rowIndex: 1,
            colIndex: 1,
            cell: { runs: [{ text: "490 000", bold: true }] },
          },
          { op: "append", blocks: [{ id: "p_note", type: "paragraph", runs: [{ text: "Цены включают НДС." }] }] },
        ],
        verifyVisual: false,
      },
      makeCtx(),
    )) as Record<string, unknown>;

    expect(res.appliedOps).toBe(2);
    expect(res.sha256).not.toBe(compiled.sha256);
    expect(res.versionId).toBe("v1");
    expect(res.artifact).toMatchObject({
      path: "docs/proposal.docx",
      mediaType: DOCX_MEDIA_TYPE,
      doc: { fidelity: "lossless", visualStatus: "skipped" },
    });

    const parsedAfter = await parseDocx(mock.files.get("docs/proposal.docx")!.bytes);
    expect(parsedAfter.plainText).toContain("490 000");
    expect(parsedAfter.plainText).toContain("Цены включают НДС.");
    expect(parsedAfter.blueprint.blocks.find((b) => b.id === "h1")).toBeDefined();

    // Viewer gets 403 forbidden
    mock.setDenyWrite(true);
    await expect(
      edit.execute(
        "doc.edit@1",
        {
          path: "docs/proposal.docx",
          expectedSha256: res.sha256 as string,
          ops: [{ op: "set_theme", theme: "minimal" }],
          verifyVisual: false,
        },
        makeCtx(),
      ),
    ).rejects.toMatchObject({ code: "forbidden" });
  });
});
