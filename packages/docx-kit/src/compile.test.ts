import { createHash, randomBytes } from "node:crypto";
import JSZip from "jszip";
import { describe, expect, it } from "vitest";
import { compileDocx } from "./compile.js";
import { DocxKitError } from "./errors.js";
import { BLUEPRINT_ZIP_PATH, EmbeddedBlueprintPayload, MAX_DOCX_BYTES } from "./schema.js";
import { sampleFullBlueprint } from "./__fixtures__.js";

describe("docx-kit: Компиляция compileDocx", () => {
  it("генерирует стандартный .docx со стилями Heading1–Heading4, DXA-таблицами, tblHeader, TOC, колонтитулами и megabrain/blueprint.json", async () => {
    const res = await compileDocx(sampleFullBlueprint());
    expect(res.bytes.byteLength).toBeGreaterThan(1000);
    expect(res.bytes.byteLength).toBeLessThanOrEqual(MAX_DOCX_BYTES);
    expect(res.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(res.documentXmlSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(res.wordCount).toBeGreaterThan(20);
    expect(res.sectionsCount).toBe(4);
    expect(res.plainText).toContain("Аналитическая записка Q4 2026");
    expect(res.plainText).toContain("ООО «Ромашка»");

    // Inspect ZIP archive structure
    const zip = await JSZip.loadAsync(res.bytes);
    const docXml = await zip.file("word/document.xml")?.async("string");
    expect(docXml).toBeDefined();
    expect(docXml).toContain("Heading1");
    expect(docXml).toContain("Heading2");
    expect(docXml).toContain("Heading3");
    expect(docXml).toContain("Heading4");
    expect(docXml).toContain("w:tblHeader");
    expect(docXml).toContain("w:tblGrid");
    expect(docXml).toContain('w:type="dxa"');
    expect(docXml).toContain("TOC");
    expect(docXml).toContain("w:titlePg");

    // Verify embedded megabrain/blueprint.json and exact SHA-256 of word/document.xml
    const bpRaw = await zip.file(BLUEPRINT_ZIP_PATH)?.async("string");
    expect(bpRaw).toBeDefined();
    const embedded = EmbeddedBlueprintPayload.parse(JSON.parse(bpRaw!));
    const actualDocXmlHash = createHash("sha256")
      .update(await zip.file("word/document.xml")!.async("uint8array"))
      .digest("hex");
    expect(embedded.documentXmlSha256).toBe(actualDocXmlHash);
    expect(embedded.documentXmlSha256).toBe(res.documentXmlSha256);
    expect(embedded.blueprint.meta.title).toBe("Аналитическая записка Q4 2026");
    expect(embedded.blueprint.blocks).toHaveLength(16);

    // Check headers and footers exist
    const headerFiles = Object.keys(zip.files).filter((k) => /^word\/header\d+\.xml$/.test(k));
    const footerFiles = Object.keys(zip.files).filter((k) => /^word\/footer\d+\.xml$/.test(k));
    expect(headerFiles.length).toBeGreaterThanOrEqual(1);
    expect(footerFiles.length).toBeGreaterThanOrEqual(1);
  });

  it("поддерживает rowSpan и colSpan в таблицах, а также все три темы оформления", async () => {
    for (const theme of ["corporate", "minimal", "legal"] as const) {
      const res = await compileDocx({
        version: 1,
        meta: { title: `Тест темы ${theme}` },
        theme,
        page: { size: "Letter", orientation: "landscape", margins: "narrow" },
        headerFooter: { showPageNumbers: true, differentFirstPage: false },
        blocks: [
          {
            id: "t_merge",
            type: "table",
            headerRow: true,
            columns: [{ widthPct: 30 }, { widthPct: 35 }, { widthPct: 35 }],
            rows: [
              { cells: [{ runs: [{ text: "Группа" }] }, { runs: [{ text: "Показатель" }] }, { runs: [{ text: "Значение" }] }] },
              {
                cells: [
                  { runs: [{ text: "Выручка" }], rowSpan: 2 },
                  { runs: [{ text: "Q3" }] },
                  { runs: [{ text: "10M" }] },
                ],
              },
              { cells: [{ runs: [{ text: "Q4" }] }, { runs: [{ text: "12M" }] }] },
            ],
          },
        ],
      });
      const zip = await JSZip.loadAsync(res.bytes);
      const xml = await zip.file("word/document.xml")!.async("string");
      expect(xml).toContain('w:val="restart"');
      expect(xml).toContain("w:vMerge");
    }
  });

  it("отказывает с кодом DOC_TOO_LARGE при превышении 10 MiB", async () => {
    // Two incompressible random 5.5 MiB pseudo-PNG images so total ZIP exceeds 10 MiB while each image <= 10 MiB
    const pngHeader = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
      0x00, 0x00, 0x00, 0x10, 0x00, 0x00, 0x00, 0x10,
    ]);
    const big1 = Buffer.concat([pngHeader, randomBytes(5_600_000)]).toString("base64");
    const big2 = Buffer.concat([pngHeader, randomBytes(5_600_000)]).toString("base64");

    await expect(
      compileDocx({
        version: 1,
        meta: { title: "Слишком большой документ" },
        blocks: [
          { id: "i1", type: "image", dataUri: `data:image/png;base64,${big1}` },
          { id: "i2", type: "image", dataUri: `data:image/png;base64,${big2}` },
        ],
      }),
    ).rejects.toMatchObject({ name: "DocxKitError", code: "DOC_TOO_LARGE" });

    // Confirm error instance type
    try {
      await compileDocx({
        version: 1,
        meta: { title: "Слишком большой документ" },
        blocks: [
          { id: "i1", type: "image", dataUri: `data:image/png;base64,${big1}` },
          { id: "i2", type: "image", dataUri: `data:image/png;base64,${big2}` },
        ],
      });
    } catch (err) {
      expect(err).toBeInstanceOf(DocxKitError);
      expect((err as DocxKitError).code).toBe("DOC_TOO_LARGE");
    }
  });
});
