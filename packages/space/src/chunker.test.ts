import { describe, expect, it } from "vitest";
import type { ContextBlocksDocument } from "@megabrain/contracts";
import { buildContextualEmbeddingInput, chunkBlocksDocument } from "./chunker.js";

describe("chunker", () => {
  it("formats Contextual Chunk Headers with scope, file path, section, and PDF page", () => {
    const embeddingInput = buildContextualEmbeddingInput({
      scopeLabel: "Сделка Q4 Ромашка",
      path: "inbox/contract.pdf",
      sectionPath: "4. Оплата и неустойки",
      anchor: { kind: "pdf", page: 12 },
      body: "Неустойка составляет 0.1% в день.",
    });
    expect(embeddingInput).toBe(
      "[Контекст: Сделка Q4 Ромашка | Файл: inbox/contract.pdf | Раздел: 4. Оплата и неустойки | Стр. 12]\nНеустойка составляет 0.1% в день.",
    );
  });

  it("splits long paragraphs into overlapping chunks preserving parentId and clean body vs embeddingInput", () => {
    const sentences = Array.from(
      { length: 28 },
      (_, i) => `Пункт ${i + 1}: скидка для контрагента ООО Ромашка согласуется финансовым директором.`,
    ).join(" ");
    const doc: ContextBlocksDocument = {
      version: 1,
      path: "docs/policy.pdf",
      mediaType: "application/pdf",
      sha256: "e".repeat(64),
      totalPages: 2,
      blocks: [
        {
          blockIndex: 0,
          parentId: "page:2",
          sectionPath: "Стр. 2",
          text: sentences,
          anchor: { kind: "pdf", page: 2 },
        },
      ],
    };

    const chunks = chunkBlocksDocument(doc, {
      title: "policy.pdf",
      scopeLabel: "Отдел продаж",
      targetChars: 500,
      overlapChars: 80,
    });

    expect(chunks.length).toBeGreaterThanOrEqual(4);
    for (let i = 0; i < chunks.length; i += 1) {
      expect(chunks[i]!.chunkIndex).toBe(i);
      expect(chunks[i]!.parentId).toBe("page:2");
      expect(chunks[i]!.anchor.kind).toBe("pdf");
      if (chunks[i]!.anchor.kind === "pdf") {
        expect(chunks[i]!.anchor.page).toBe(2);
      }
      expect(chunks[i]!.embeddingInput).toContain("[Контекст: Отдел продаж | Файл: docs/policy.pdf");
      expect(chunks[i]!.body).not.toContain("[Контекст: Отдел продаж");
    }

    // Verify overlap between consecutive chunks
    const tailOfFirst = chunks[0]!.body.slice(-30).trim();
    expect(chunks[1]!.body).toContain(tailOfFirst.slice(-15));
  });

  it("preserves code line anchors with quote and skips empty blocks", () => {
    const doc: ContextBlocksDocument = {
      version: 1,
      path: "docs/calc.ts",
      mediaType: "text/typescript",
      sha256: "f".repeat(64),
      blocks: [
        { blockIndex: 0, parentId: "lines:1-10", sectionPath: "Строки 1–10", text: "   ", anchor: { kind: "code", lineStart: 1, lineEnd: 10 } },
        { blockIndex: 1, parentId: "lines:11-20", sectionPath: "Строки 11–20", text: "export const DISCOUNT_LIMIT = 0.05;", anchor: { kind: "code", lineStart: 11, lineEnd: 20 } },
      ],
    };
    const chunks = chunkBlocksDocument(doc, { title: "calc.ts", scopeLabel: "Инженерия" });
    expect(chunks).toHaveLength(1);
    expect(chunks[0]!.anchor).toEqual({
      kind: "code",
      lineStart: 11,
      lineEnd: 20,
      quote: "export const DISCOUNT_LIMIT = 0.05;",
    });
  });
});
