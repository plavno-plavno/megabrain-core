import { PDFDocument, StandardFonts } from "pdf-lib";
import { Document, Packer, Paragraph, TextRun } from "docx";
import { describe, expect, it, vi } from "vitest";
import { BlobNotFoundError, MemoryBlobStore } from "../../blob/store.js";
import { ToolError, type ToolCallContext } from "../types.js";
import { blobDocumentSource, docParseTool, type DocParseResult } from "./doc-parse.js";

const ctx: ToolCallContext = {
  runId: "r",
  workflowId: "w",
  toolCallId: "c",
  idempotencyKey: "w/c",
  tenant: "acme",
  userId: "u",
  agentId: "a",
  signal: new AbortController().signal,
  heartbeat: vi.fn(),
};

async function makePdfBytes(): Promise<Uint8Array> {
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const p1 = pdf.addPage([595, 842]);
  p1.drawText("Contract 42 with Romashka", { x: 50, y: 700, size: 16, font });
  const p2 = pdf.addPage([595, 842]);
  p2.drawText("Term until 2027-12-31", { x: 50, y: 700, size: 16, font });
  return await pdf.save();
}

async function makeDocxBytes(): Promise<Uint8Array> {
  const doc = new Document({
    sections: [
      {
        children: [
          new Paragraph({ children: [new TextRun("Договор поставки №7")] }),
          new Paragraph({ children: [new TextRun("Срок: 31.12.2027")] }),
        ],
      },
    ],
  });
  const buf = await Packer.toBuffer(doc);
  return new Uint8Array(buf);
}

describe("tool-execution: Разбор документов", () => {
  it("PDF из хранилища разбирается в текст с двумя страницами", async () => {
    const blobs = new MemoryBlobStore();
    await blobs.putBytes("blob://docs/a.pdf", await makePdfBytes());
    const tool = docParseTool(blobDocumentSource(blobs));
    const result = (await tool.execute("doc.parse@1", { ref: "blob://docs/a.pdf" }, ctx)) as DocParseResult;
    expect(result.format).toBe("pdf");
    expect(result.pages).toBe(2);
    expect(result.text).toContain("Contract 42");
    expect(result.text).toContain("2027-12-31");
    expect(result.truncated).toBe(false);
  });

  it("DOCX из хранилища разбирается в текст", async () => {
    const blobs = new MemoryBlobStore();
    await blobs.putBytes("blob://docs/b.docx", await makeDocxBytes());
    const tool = docParseTool(blobDocumentSource(blobs));
    const result = (await tool.execute("doc.parse@1", { ref: "blob://docs/b.docx" }, ctx)) as DocParseResult;
    expect(result.format).toBe("docx");
    expect(result.text).toContain("Договор поставки №7");
    expect(result.text).toContain("31.12.2027");
  });

  it("текстовый файл возвращается как text", async () => {
    const blobs = new MemoryBlobStore();
    await blobs.putText("blob://docs/c.txt", "plain text");
    const tool = docParseTool(blobDocumentSource(blobs));
    const result = (await tool.execute("doc.parse@1", { ref: "blob://docs/c.txt" }, ctx)) as DocParseResult;
    expect(result.format).toBe("text");
    expect(result.text).toBe("plain text");
  });

  it("heartbeat вызывается при успешном разборе", async () => {
    const blobs = new MemoryBlobStore();
    await blobs.putText("blob://docs/c.txt", "plain text");
    const tool = docParseTool(blobDocumentSource(blobs));
    await tool.execute("doc.parse@1", { ref: "blob://docs/c.txt" }, ctx);
    expect(ctx.heartbeat).toHaveBeenCalled();
  });

  it("maxChars 10 усекает текст и помечает truncated", async () => {
    const blobs = new MemoryBlobStore();
    await blobs.putText("blob://docs/c.txt", "plain text here");
    const tool = docParseTool(blobDocumentSource(blobs), { maxChars: 10 });
    const result = (await tool.execute("doc.parse@1", { ref: "blob://docs/c.txt" }, ctx)) as DocParseResult;
    expect(result.truncated).toBe(true);
    expect(result.text.length).toBe(10);
  });

  it("неизвестный бинарный формат -> unsupported_format", async () => {
    const blobs = new MemoryBlobStore();
    await blobs.putBytes("blob://docs/x.bin", new Uint8Array([1, 2, 3, 4]));
    const tool = docParseTool(blobDocumentSource(blobs));
    await expect(tool.execute("doc.parse@1", { ref: "blob://docs/x.bin" }, ctx)).rejects.toSatisfy(
      (e: unknown) => e instanceof ToolError && e.code === "unsupported_format",
    );
  });

  it("отсутствующий blob -> BlobNotFoundError", async () => {
    const blobs = new MemoryBlobStore();
    const tool = docParseTool(blobDocumentSource(blobs));
    await expect(tool.execute("doc.parse@1", { ref: "blob://docs/missing.pdf" }, ctx)).rejects.toBeInstanceOf(BlobNotFoundError);
  });

  it("ввод с path -> unsupported_source", async () => {
    const blobs = new MemoryBlobStore();
    const tool = docParseTool(blobDocumentSource(blobs));
    await expect(tool.execute("doc.parse@1", { path: "inbox/a.pdf" }, ctx)).rejects.toSatisfy(
      (e: unknown) => e instanceof ToolError && e.code === "unsupported_source",
    );
  });

  it("пустой ввод -> invalid_input", async () => {
    const blobs = new MemoryBlobStore();
    const tool = docParseTool(blobDocumentSource(blobs));
    await expect(tool.execute("doc.parse@1", {}, ctx)).rejects.toSatisfy(
      (e: unknown) => e instanceof ToolError && e.code === "invalid_input",
    );
  });
});
