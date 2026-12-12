import { describe, expect, it } from "vitest";
import { MemoryWorkspaceSearchStore } from "@megabrain/stream";
import {
  backfillWorkspaceSearch,
  type BackfillFileRow,
  type BackfillFileSource,
  type BackfillTranscriptSource,
} from "./search-backfill.js";

describe("workspace-search: идемпотентный бэкфилл search-backfill.ts", () => {
  it("индексирует файлы (с приоритетом .derived и без .derived/*-хитов), HTML+reportPath, диалоги и активные треды; повторный запуск не создаёт дубликатов", async () => {
    const store = new MemoryWorkspaceSearchStore();
    const objects = new Map<string, Uint8Array>([
      ["acme|shared:spc_1|.derived/docs/contract.pdf.txt", Buffer.from("Извлечённый текст договора INV-2026-042", "utf8")],
      ["acme|shared:spc_1|docs/contract.pdf", Buffer.from("%PDF-binary", "utf8")],
      [
        "acme|shared:spc_1|artifacts/page-builder/r1/q4.html",
        Buffer.from("<html><head><title>Отчёт Q4</title><script>xss()</script></head><body><p>Выручка Q4</p></body></html>", "utf8"),
      ],
    ]);

    const rows: BackfillFileRow[] = [
      {
        tenant: "acme",
        space_id: "shared:spc_1",
        path: "docs/contract.pdf",
        version_id: "v1",
        media_type: "application/pdf",
        author_user: "user:42",
        author_agent: null,
        created_at: "2026-12-11T10:00:00.000Z",
        artifact_title: null,
        derived_version_id: "v1",
        has_report: false,
      },
      {
        tenant: "acme",
        space_id: "shared:spc_1",
        path: "artifacts/page-builder/r1/q4.html",
        version_id: "v1",
        media_type: "text/html",
        author_user: "user:42",
        author_agent: "page-builder",
        created_at: "2026-12-11T10:05:00.000Z",
        artifact_title: "Квартальный отчёт Q4",
        derived_version_id: null,
        has_report: true,
      },
      {
        tenant: "acme",
        space_id: "shared:spc_1",
        path: ".derived/docs/contract.pdf.txt",
        version_id: "v1",
        media_type: "text/plain",
        author_user: "user:42",
        author_agent: null,
        created_at: "2026-12-11T10:00:01.000Z",
        artifact_title: null,
        derived_version_id: null,
        has_report: false,
      },
    ];

    const files: BackfillFileSource = {
      listScopes: async () => [{ tenant: "acme", spaceId: "shared:spc_1" }],
      listScopeFiles: async (_scope, _pageSize, afterPath) => (afterPath ? [] : rows),
      readObject: async (tenant, spaceId, path) => objects.get(`${tenant}|${spaceId}|${path}`) ?? new Uint8Array(),
    };

    const transcripts: BackfillTranscriptSource = {
      listPersonalConversations: async () => [
        {
          tenant: "acme",
          userId: "user:42",
          conversationId: "conv-1",
          title: "Анализ поставок",
          updatedAt: "2026-12-11T11:00:00.000Z",
          messages: [
            { id: "0", seq: 1, role: "user", text: "Проверь контракт INV-2026-042", attachments: ["inbox/spec.pdf"] },
            { id: "1", seq: 2, role: "assistant", text: "Контракт проверен, отклонений нет." },
          ],
        },
      ],
      listSpaceThreads: async () => [
        {
          tenant: "acme",
          spaceId: "spc_1",
          threadId: "thr_active",
          title: "Бюджетный комитет",
          archived: false,
          updatedAt: "2026-12-11T11:10:00.000Z",
          messages: [
            { id: "m-1", seq: 1, text: "Согласовали INV-2026-042", authorKind: "user", authorId: "user:42", authorName: "Alice" },
          ],
        },
        {
          tenant: "acme",
          spaceId: "spc_1",
          threadId: "thr_archived",
          title: "Архивный тред INV-2026-042",
          archived: true,
          updatedAt: "2026-12-10T11:10:00.000Z",
          messages: [{ id: "m-9", seq: 1, text: "Старое сообщение INV-2026-042" }],
        },
      ],
    };

    const first = await backfillWorkspaceSearch({ search: store, files, transcripts });
    expect(first).toEqual({
      filesIndexed: 2,
      filesSkipped: 1,
      conversationsIndexed: 1,
      personalMessagesIndexed: 2,
      threadsIndexed: 1,
      threadMessagesIndexed: 1,
      archivedThreadsSkipped: 1,
    });
    const sizeAfterFirst = store.size();
    expect(sizeAfterFirst).toBe(7); // 2 files + 1 conv + 2 personal_msgs + 1 thread + 1 thread_msg

    // Second run is completely idempotent: zero duplicates.
    const second = await backfillWorkspaceSearch({ search: store, files, transcripts });
    expect(second).toEqual(first);
    expect(store.size()).toBe(sizeAfterFirst);

    // Search checks: derived text indexed under contract.pdf, no .derived/* hits, HTML has reportPath, archived thread excluded.
    const inv = await store.search({
      tenant: "acme",
      allowedScopes: ["personal:user:42", "shared:spc_1"],
      query: "INV-2026-042",
      limit: 20,
      offset: 0,
    });
    expect(inv.hits.some((h) => h.filePath === "docs/contract.pdf")).toBe(true);
    expect(inv.hits.some((h) => h.filePath?.startsWith(".derived/"))).toBe(false);
    expect(inv.hits.some((h) => h.threadId === "thr_archived")).toBe(false);
    expect(inv.hits.some((h) => h.threadId === "thr_active")).toBe(true);
    expect(inv.hits.some((h) => h.conversationId === "conv-1")).toBe(true);

    const htmlRes = await store.search({
      tenant: "acme",
      allowedScopes: ["shared:spc_1"],
      query: "Выручка",
      limit: 10,
      offset: 0,
    });
    expect(htmlRes.hits).toHaveLength(1);
    expect(htmlRes.hits[0]).toMatchObject({
      filePath: "artifacts/page-builder/r1/q4.html",
      reportPath: "artifacts/page-builder/r1/q4.report.json",
      title: "Квартальный отчёт Q4",
    });
    expect(htmlRes.hits[0]!.snippet).not.toContain("xss()");
  });
});
