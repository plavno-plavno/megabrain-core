import { describe, expect, it } from "vitest";
import { withAttachments } from "@megabrain/contracts";
import {
  buildSearchSnippet,
  findHighlightSpans,
  matchSpacesInMemory,
  MemoryWorkspaceSearchStore,
  sanitizeSearchText,
  stripAttachmentsForSearch,
} from "./workspace-search.js";

describe("workspace-search: безопасные сниппеты и диапазоны подсветки", () => {
  it("очищает сырой HTML (<script>, <b>, комментарии) и вычисляет точные UTF-16 диапазоны подсветки", () => {
    const raw =
      'Начало документа. <script>alert("xss")</script> Здесь <b>ключевой договор</b> &lt;tag&gt; по поставкам INV-2026-042 в квартале Q4. ' +
      "Длинный хвост текста ".repeat(15);
    const { snippet, snippetHighlights } = buildSearchSnippet(raw, "договор", 160);

    expect(snippet).not.toMatch(/<\/?[a-z][^>]*>/i);
    expect(snippet).not.toContain("<script>");
    expect(snippet).not.toContain("alert(");
    expect(snippet).not.toContain("<b>");
    expect(snippet).not.toContain("<mark>");
    expect(snippet.length).toBeLessThanOrEqual(175);
    expect(snippetHighlights.length).toBeGreaterThan(0);

    for (const span of snippetHighlights) {
      expect(span.start).toBeGreaterThanOrEqual(0);
      expect(span.end).toBeGreaterThan(span.start);
      expect(span.end).toBeLessThanOrEqual(snippet.length);
      expect(snippet.slice(span.start, span.end).toLowerCase()).toContain("договор");
    }
  });

  it("строит непересекающиеся отсортированные диапазоны для русского/английского, кодов и опечаток", () => {
    const title = sanitizeSearchText("<b>Отчёт</b> по контракту INV-2026-042 и договорам");
    expect(title).toBe("Отчёт по контракту INV-2026-042 и договорам");

    const codeSpans = findHighlightSpans(title, "INV-2026-042");
    expect(codeSpans).toEqual([{ start: 19, end: 31 }]);
    expect(title.slice(codeSpans[0]!.start, codeSpans[0]!.end)).toBe("INV-2026-042");

    const stemSpans = findHighlightSpans(title, "договор");
    expect(stemSpans.length).toBe(1);
    expect(title.slice(stemSpans[0]!.start, stemSpans[0]!.end).toLowerCase()).toBe("договор");

    const typoSpans = findHighlightSpans("Финансовый бюджет компании", "бюджит");
    expect(typoSpans.length).toBe(1);
    expect("Финансовый бюджет компании".slice(typoSpans[0]!.start, typoSpans[0]!.end).toLowerCase()).toBe("бюджет");
  });

  it("удаляет <attachments> и служебную подсказку, но сохраняет имена файлов для поиска", () => {
    const raw = withAttachments("Проверь условия поставки", ["inbox/Договор_Ромашка.docx", "docs/spec-v2.pdf"]);
    const indexed = stripAttachmentsForSearch(raw);
    expect(indexed).toContain("Проверь условия поставки");
    expect(indexed).toContain("Договор_Ромашка.docx");
    expect(indexed).toContain("spec-v2.pdf");
    expect(indexed).not.toContain("<attachments>");
    expect(indexed).not.toContain("space.read");
    expect(indexed).not.toContain("image.analyze");
  });
});

describe("workspace-search: MemoryWorkspaceSearchStore и matchSpacesInMemory", () => {
  it("изолирует тенантов и области, исключает .derived/*, ранжирует title выше body и считает totalByCategory", async () => {
    const store = new MemoryWorkspaceSearchStore();
    await store.upsertMany([
      {
        tenant: "acme",
        scope: "personal:user:1",
        entityType: "conversation",
        entityId: "c-1",
        conversationId: "c-1",
        title: "Договор поставки Ромашка",
        body: "Обсуждение условий",
        updatedAt: "2026-12-11T10:00:00.000Z",
      },
      {
        tenant: "acme",
        scope: "personal:user:1",
        entityType: "personal_message",
        entityId: "c-1:0",
        conversationId: "c-1",
        messageId: "0",
        messageSeq: 1,
        title: "Разные вопросы",
        body: "Проверь договор в приложении",
        updatedAt: "2026-12-11T10:01:00.000Z",
      },
      {
        tenant: "acme",
        scope: "personal:user:2",
        entityType: "personal_message",
        entityId: "c-2:0",
        conversationId: "c-2",
        messageId: "0",
        title: "Чужой личный чат",
        body: "Секретный договор user:2",
      },
      {
        tenant: "other-tenant",
        scope: "shared:spc_1",
        entityType: "file",
        entityId: "docs/contract.md",
        filePath: "docs/contract.md",
        title: "Договор другого тенанта",
        body: "Договор",
      },
      {
        tenant: "acme",
        scope: "shared:spc_1",
        entityType: "file",
        entityId: ".derived/docs/secret.pdf.txt",
        filePath: ".derived/docs/secret.pdf.txt",
        title: "Derived договор",
        body: "Договор",
      },
      {
        tenant: "acme",
        scope: "shared:spc_1",
        entityType: "file",
        entityId: "docs/contract.pdf",
        filePath: "docs/contract.pdf",
        mediaType: "application/pdf",
        title: "Договор PDF",
        body: "Текст договора поставки INV-2026-042",
        updatedAt: "2026-12-11T10:02:00.000Z",
      },
      {
        tenant: "acme",
        scope: "shared:spc_1",
        entityType: "thread_message",
        entityId: "thr_1:1",
        spaceId: "spc_1",
        threadId: "thr_1",
        messageId: "m-1",
        messageSeq: 1,
        title: "Обсуждение договора",
        body: "Договор согласован",
        authorKind: "user",
        authorId: "user:1",
        authorName: "Alice",
        updatedAt: "2026-12-11T10:03:00.000Z",
      },
    ]);

    const res = await store.search({
      tenant: "acme",
      allowedScopes: ["personal:user:1", "shared:spc_1"],
      query: "договор",
      limit: 20,
      offset: 0,
    });

    expect(res.totalByCategory).toEqual({ spaces: 0, chats: 2, threads: 1, files: 1 });
    expect(res.hits.some((h) => h.filePath?.startsWith(".derived/"))).toBe(false);
    expect(res.hits.some((h) => h.title.includes("Чужой"))).toBe(false);
    expect(res.hits.some((h) => h.title.includes("другого тенанта"))).toBe(false);
    // Title matches outrank body-only match.
    const bodyOnlyIdx = res.hits.findIndex((h) => h.kind === "personal_message");
    const titleHitIdx = res.hits.findIndex((h) => h.kind === "conversation");
    expect(titleHitIdx).toBeLessThan(bodyOnlyIdx);

    // Deleting a thread removes all its rows.
    await store.deleteThread("acme", "spc_1", "thr_1");
    const afterDelete = await store.search({
      tenant: "acme",
      allowedScopes: ["personal:user:1", "shared:spc_1"],
      query: "договор",
      limit: 20,
      offset: 0,
    });
    expect(afterDelete.totalByCategory.threads).toBe(0);
  });

  it("matchSpacesInMemory ищет только активные пространства по title, slug и description", () => {
    const hits = matchSpacesInMemory(
      [
        { id: "spc_fin", title: "Финансы", slug: "finance-q4", description: "Бюджеты и отчёты", role: "owner", status: "active" },
        { id: "spc_arch", title: "Финансы 2024", slug: "finance-old", description: "Архив", role: "owner", status: "archived" },
      ],
      "finance-q4",
    );
    expect(hits).toHaveLength(1);
    expect(hits[0]).toMatchObject({
      id: "space:spc_fin",
      kind: "space",
      scope: "space",
      spaceId: "spc_fin",
      spaceRole: "owner",
    });
  });

  it("buildSearchSnippet точно проецирует предвычисленные highlight-спаны на окно с троеточием и пробелами", () => {
    const prefixText = "Вводный абзац без ключевых слов ".repeat(12);
    const body = `${prefixText}   Договор поставки с ООО Ромашка содержит скидку 7% при полной предоплате.   ${"Хвостовой текст документа ".repeat(12)}`;
    const { snippet, snippetHighlights } = buildSearchSnippet(body, "договор ромашка", 140);
    expect(snippet.startsWith("…")).toBe(true);
    expect(snippet.endsWith("…")).toBe(true);
    expect(snippetHighlights.length).toBeGreaterThanOrEqual(2);
    const extracted = snippetHighlights.map((s) => {
      expect(s.start).toBeGreaterThanOrEqual(0);
      expect(s.end).toBeLessThanOrEqual(snippet.length);
      expect(s.end).toBeGreaterThan(s.start);
      return snippet.slice(s.start, s.end).toLowerCase();
    });
    expect(extracted).toContain("договор");
    expect(extracted).toContain("ромашка");
  });
});
