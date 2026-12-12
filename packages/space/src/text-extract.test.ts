import ExcelJS from "exceljs";
import { Document, Packer, Paragraph, TextRun } from "docx";
import { PDFDocument, StandardFonts } from "pdf-lib";
import { describe, expect, it } from "vitest";
import { extractSearchText, htmlToText, MAX_INDEX_TEXT_BYTES, truncateUtf8Bytes } from "./text-extract.js";

async function makePdf(text: string): Promise<Uint8Array> {
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const page = pdf.addPage([595, 842]);
  page.drawText(text, { x: 50, y: 700, size: 14, font });
  return pdf.save();
}

async function makeDocx(lines: string[]): Promise<Uint8Array> {
  const doc = new Document({
    sections: [{ children: lines.map((l) => new Paragraph({ children: [new TextRun(l)] })) }],
  });
  return new Uint8Array(await Packer.toBuffer(doc));
}

async function makeXlsx(): Promise<Uint8Array> {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet("Бюджет Q4");
  ws.addRow(["Статья", "Сумма", "Код"]);
  ws.addRow(["Закупка серверов", 420000, "INV-2026-042"]);
  const buf = await wb.xlsx.writeBuffer();
  return new Uint8Array(buf);
}

describe("workspace-search: извлечение текста text-extract.ts", () => {
  it("извлекает текст из UTF-8 текстовых и кодовых файлов (md, json, ts, csv, yaml)", async () => {
    const md = await extractSearchText({
      path: "docs/plan.md",
      mediaType: "text/markdown; charset=utf-8",
      bytes: "# План Q4\nКонтракт INV-2026-042 с поставщиком Ромашка.",
    });
    expect(md.text).toContain("План Q4");
    expect(md.text).toContain("INV-2026-042");
    expect(md.truncated).toBe(false);

    const ts = await extractSearchText({
      path: "docs/helper.ts",
      mediaType: "application/octet-stream",
      bytes: Buffer.from("export function computeInvoiceTotal() { return 42; }", "utf8"),
    });
    expect(ts.text).toContain("computeInvoiceTotal");
  });

  it("htmlToText удаляет script/style/noscript/template/svg/iframe/head, теги и извлекает <title>", async () => {
    const html = `<!doctype html>
      <html>
        <head>
          <title>Финансовый отчёт Q4</title>
          <style>.secret-css { color: red; }</style>
          <script>window.__xss = "SHOULD_NOT_APPEAR";</script>
        </head>
        <body>
          <noscript>NOSCRIPT_HIDDEN</noscript>
          <template><p>TEMPLATE_HIDDEN</p></template>
          <svg><text>SVG_HIDDEN</text></svg>
          <iframe src="https://evil.example">IFRAME_HIDDEN</iframe>
          <h1>Квартальные показатели</h1>
          <p>Выручка выросла на &laquo;18%&raquo; по контракту <b>INV-2026-042</b>.</p>
          <script>alert("BOTTOM_XSS")</script>
        </body>
      </html>`;
    const res = htmlToText(html);
    expect(res.title).toBe("Финансовый отчёт Q4");
    expect(res.text).toContain("Квартальные показатели");
    expect(res.text).toContain("Выручка выросла на «18%»");
    expect(res.text).toContain("INV-2026-042");
    for (const forbidden of [
      "secret-css",
      "SHOULD_NOT_APPEAR",
      "NOSCRIPT_HIDDEN",
      "TEMPLATE_HIDDEN",
      "SVG_HIDDEN",
      "IFRAME_HIDDEN",
      "BOTTOM_XSS",
      "<script",
      "<b>",
    ]) {
      expect(res.text).not.toContain(forbidden);
    }
  });

  it("извлекает текст из PDF (unpdf), DOCX (mammoth) и XLSX (exceljs)", async () => {
    const pdfRes = await extractSearchText({
      path: "inbox/invoice.pdf",
      mediaType: "application/pdf",
      bytes: await makePdf("Quarterly Report INV-2026-042"),
    });
    expect(pdfRes.text).toContain("Quarterly Report");
    expect(pdfRes.text).toContain("INV-2026-042");

    const docxRes = await extractSearchText({
      path: "docs/contract.docx",
      mediaType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      bytes: await makeDocx(["Договор поставки №42", "Контрагент: ООО Ромашка"]),
    });
    expect(docxRes.text).toContain("Договор поставки №42");
    expect(docxRes.text).toContain("ООО Ромашка");

    const xlsxRes = await extractSearchText({
      path: "inbox/budget.xlsx",
      mediaType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      bytes: await makeXlsx(),
    });
    expect(xlsxRes.text).toContain("Бюджет Q4");
    expect(xlsxRes.text).toContain("Закупка серверов");
    expect(xlsxRes.text).toContain("INV-2026-042");
  });

  it("усекает извлечённый текст строго до 256 KiB UTF-8 без повреждения многобайтовых символов", async () => {
    const hugeCyrillic = "Договор ".repeat(30_000); // ~450 KiB in UTF-8
    expect(Buffer.byteLength(hugeCyrillic, "utf8")).toBeGreaterThan(MAX_INDEX_TEXT_BYTES);

    const res = await extractSearchText({
      path: "docs/huge.txt",
      mediaType: "text/plain; charset=utf-8",
      bytes: hugeCyrillic,
    });
    expect(res.truncated).toBe(true);
    expect(Buffer.byteLength(res.text, "utf8")).toBeLessThanOrEqual(MAX_INDEX_TEXT_BYTES);
    expect(res.text).not.toContain("\uFFFD");

    // Direct UTF-8 boundary check with 4-byte emoji + 2-byte Cyrillic.
    const boundary = truncateUtf8Bytes("АБВ😀ДЕЖ", 9); // А(2)+Б(2)+В(2)=6, 😀(4) would make 10 > 9
    expect(boundary.truncated).toBe(true);
    expect(Buffer.byteLength(boundary.text, "utf8")).toBeLessThanOrEqual(9);
    expect(boundary.text).toBe("АБВ");
  });

  it("возвращает пустое тело для растровых изображений и битых бинарников без исключений", async () => {
    const png = await extractSearchText({
      path: "inbox/photo.png",
      mediaType: "image/png",
      bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    });
    expect(png.text).toBe("");

    const brokenPdf = await extractSearchText({
      path: "inbox/broken.pdf",
      mediaType: "application/pdf",
      bytes: Buffer.from("%PDF-1.7 corrupted garbage", "utf8"),
    });
    expect(brokenPdf.text).toBe("");
  });
});
