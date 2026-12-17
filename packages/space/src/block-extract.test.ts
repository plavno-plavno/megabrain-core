import { describe, expect, it } from "vitest";
import { PDFDocument, StandardFonts } from "pdf-lib";
import {
  detectScannedPdfPages,
  extractDocumentBlocks,
  mergeHybridPdfBlocks,
  sanitizeNormalizedBbox,
  threadSummaryDocumentToBlocks,
  visionDocumentToBlocks,
} from "./block-extract.js";
import { chunkBlocksDocument } from "./chunker.js";

async function makeMultiPagePdf(pages: readonly string[]): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (const text of pages) {
    const page = doc.addPage([400, 400]);
    page.drawText(text, { x: 40, y: 340, size: 12, font });
  }
  return doc.save();
}

describe("block-extract and chunker", () => {
  it("extracts PDF page-by-page preserving 1-based page numbers without merging", async () => {
    const pdf = await makeMultiPagePdf([
      "Page One Introduction Terms",
      "Page Two Pricing Schedule",
      "Page Three Penalty Clause 0.1 percent daily",
    ]);
    const res = await extractDocumentBlocks({
      path: "docs/contract-romashka.pdf",
      mediaType: "application/pdf",
      sha256: "a".repeat(64),
      bytes: pdf,
    });

    expect(res.document.totalPages).toBe(3);
    expect(res.document.blocks).toHaveLength(3);
    expect(res.document.blocks[0]?.anchor).toMatchObject({ kind: "pdf", page: 1 });
    expect(res.document.blocks[1]?.anchor).toMatchObject({ kind: "pdf", page: 2 });
    expect(res.document.blocks[2]?.anchor).toMatchObject({ kind: "pdf", page: 3 });
    expect(res.document.blocks[2]?.text).toContain("Penalty Clause");

    const chunks = chunkBlocksDocument(res.document, { title: res.title, scopeLabel: "Q4 Romashka" });
    expect(chunks.length).toBe(3);
    // Contextual Chunk Header includes context, file path, and page even if paragraph lacks contract name
    expect(chunks[2]?.embeddingInput).toContain("Контекст: Q4 Romashka");
    expect(chunks[2]?.embeddingInput).toContain("Файл: docs/contract-romashka.pdf");
    expect(chunks[2]?.embeddingInput).toContain("Стр. 3");
    expect(chunks[2]?.body).not.toContain("Контекст: Q4 Romashka");
    expect(chunks[2]?.anchor).toMatchObject({ kind: "pdf", page: 3 });
  });

  it("extracts Markdown hierarchy into doc blocks with sectionPath", async () => {
    const md = "# Регламент закупок\n\n## 4. Скидки\n\nПри скидке свыше 5% требуется акцепт CFO.\n\n### 4.1 Исключения\n\nСрочные тендеры согласует CEO.\n";
    const res = await extractDocumentBlocks({
      path: "docs/reglament.md",
      mediaType: "text/markdown",
      sha256: "b".repeat(64),
      bytes: Buffer.from(md, "utf8"),
    });

    expect(res.document.blocks).toHaveLength(2);
    expect(res.document.blocks[0]?.sectionPath).toBe("Регламент закупок > 4. Скидки");
    expect(res.document.blocks[0]?.anchor).toMatchObject({ kind: "doc", heading: "4. Скидки" });
    expect(res.document.blocks[1]?.sectionPath).toBe("Регламент закупок > 4. Скидки > 4.1 Исключения");
  });

  it("extracts source code blocks with exact 1-based line ranges", async () => {
    const lines = Array.from({ length: 75 }, (_, i) => `const line_${i + 1} = ${i + 1};`).join("\n");
    const res = await extractDocumentBlocks({
      path: "docs/app.ts",
      mediaType: "text/typescript",
      sha256: "c".repeat(64),
      bytes: Buffer.from(lines, "utf8"),
    });

    expect(res.document.blocks).toHaveLength(2);
    expect(res.document.blocks[0]?.anchor).toMatchObject({ kind: "code", lineStart: 1, lineEnd: 50 });
    expect(res.document.blocks[1]?.anchor).toMatchObject({ kind: "code", lineStart: 51, lineEnd: 75 });
  });

  it("splits long blocks into overlapping chunks with shared parentId", () => {
    const longText = Array.from({ length: 30 }, (_, i) => `Sentence number ${i + 1} discussing procurement terms and discount approval.`).join(" ");
    const chunks = chunkBlocksDocument(
      {
        version: 1,
        path: "docs/long.pdf",
        mediaType: "application/pdf",
        sha256: "d".repeat(64),
        totalPages: 1,
        blocks: [
          {
            blockIndex: 0,
            parentId: "page:1",
            sectionPath: "Стр. 1",
            text: longText,
            anchor: { kind: "pdf", page: 1 },
          },
        ],
      },
      { title: "long.pdf", scopeLabel: "Space A", targetChars: 400, overlapChars: 60 },
    );

    expect(chunks.length).toBeGreaterThan(3);
    expect(chunks.every((c) => c.parentId === "page:1")).toBe(true);
    expect(chunks[0]?.chunkIndex).toBe(0);
    expect(chunks[1]?.chunkIndex).toBe(1);
  });

  it("detects scanned PDF pages, normalizes 0..1000 bboxes, merges hybrid PDF blocks, and preserves per-block modality", async () => {
    const doc = await PDFDocument.create();
    const font = await doc.embedFont(StandardFonts.Helvetica);
    const p1 = doc.addPage([400, 400]);
    p1.drawText("Native page one text with plenty of contract clauses", { x: 40, y: 340, size: 12, font });
    doc.addPage([400, 400]); // blank / scanned page 2
    doc.addPage([400, 400]); // blank / scanned page 3
    const pdfBytes = await doc.save();

    const native = await extractDocumentBlocks({
      path: "docs/hybrid.pdf",
      mediaType: "application/pdf",
      sha256: "e".repeat(64),
      bytes: pdfBytes,
    });
    expect(detectScannedPdfPages(native.document)).toEqual([2, 3]);

    // 0..1000 Qwen-VL normalization + degenerate box rejection
    expect(sanitizeNormalizedBbox([100, 250, 850, 450])).toEqual([0.1, 0.25, 0.85, 0.45]);
    expect(sanitizeNormalizedBbox([0.1, 0.2, 0.8, 0.4])).toEqual([0.1, 0.2, 0.8, 0.4]);
    expect(sanitizeNormalizedBbox([0.8, 0.2, 0.1, 0.4])).toBeUndefined();

    const vision = {
      version: 1 as const,
      path: "docs/hybrid.pdf",
      mediaType: "application/pdf",
      sha256: "e".repeat(64),
      model: "armada/qwen3.8-vl",
      summary: "",
      pageCount: 3,
      regions: [
        { page: 2, label: "Пункт 2", bbox: [0.1, 0.2, 0.85, 0.45] as [number, number, number, number], text: "Скидка 7% при предоплате", modality: "ocr" as const },
        { page: 3, label: "Диаграмма", text: "График поставок на Q4", modality: "vision" as const },
      ],
    };
    const merged = mergeHybridPdfBlocks(native.document, vision);
    expect(merged.document.totalPages).toBe(3);
    expect(merged.document.blocks).toHaveLength(3);

    const chunks = chunkBlocksDocument(merged.document, { title: "hybrid.pdf", scopeLabel: "Space A" });
    expect(chunks.map((c) => c.modality)).toEqual(["text", "ocr", "vision"]);
    expect(chunks[0]?.anchor).toMatchObject({ kind: "pdf", page: 1 });
    expect(chunks[1]?.anchor).toMatchObject({ kind: "image", page: 2, bbox: [0.1, 0.2, 0.85, 0.45] });
    expect(chunks[2]?.anchor).toMatchObject({ kind: "image", page: 3 });

    const imgBlocks = visionDocumentToBlocks({
      version: 1,
      path: "inbox/scan.png",
      mediaType: "image/png",
      sha256: "f".repeat(64),
      model: "armada/qwen3.8-vl",
      summary: "Скан допсоглашения",
      regions: [{ label: "Условия", bbox: [0.05, 0.3, 0.9, 0.6], text: "Отсрочка 30 дней", modality: "ocr" }],
    });
    expect(imgBlocks.map((b) => b.modality)).toEqual(["vision", "ocr"]);

    const summaryBlocks = threadSummaryDocumentToBlocks({
      version: 1,
      spaceId: "spc_1",
      threadId: "pricing",
      threadTitle: "#pricing",
      lastSeq: 12,
      updatedAt: "2026-12-14T20:00:00Z",
      items: [
        { kind: "decision", title: "Скидка утверждена", body: "Согласована скидка 7%", messageId: "m-12", seq: 12, windowId: "window:1-12" },
      ],
    });
    expect(summaryBlocks).toHaveLength(1);
    expect(summaryBlocks[0]?.modality).toBe("summary");
    expect(summaryBlocks[0]?.anchor).toEqual({ kind: "message", threadId: "pricing", messageId: "m-12", seq: 12 });
  });
});
