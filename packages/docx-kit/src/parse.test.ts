import JSZip from "jszip";
import { describe, expect, it } from "vitest";
import { compileDocx } from "./compile.js";
import { DocxKitError } from "./errors.js";
import { parseDocx } from "./parse.js";
import { parseBlueprint } from "./schema.js";
import { sampleFullBlueprint } from "./__fixtures__.js";

describe("docx-kit: Безопасный разбор parseDocx, ZIP-защита, lossless и imported", () => {
  it("выполняет lossless round-trip с точным восстановлением blueprint, всех id и пустым warnings[]", async () => {
    const original = parseBlueprint(sampleFullBlueprint());
    const compiled = await compileDocx(original);
    const parsed = await parseDocx(compiled.bytes);

    expect(parsed.fidelity).toBe("lossless");
    expect(parsed.warnings).toEqual([]);
    expect(parsed.blueprint).toEqual(original);
    expect(parsed.sha256).toBe(compiled.sha256);
    expect(parsed.wordCount).toBe(compiled.wordCount);
    expect(parsed.sectionsCount).toBe(compiled.sectionsCount);
  });

  it("переключается в fidelity=imported при внешней модификации word/document.xml (несовпадение SHA-256)", async () => {
    const compiled = await compileDocx(sampleFullBlueprint());
    const zip = await JSZip.loadAsync(compiled.bytes);
    const xml = await zip.file("word/document.xml")!.async("string");
    // Simulate external edit in Microsoft Word
    const modified = xml.replace("ООО «Ромашка»", "ООО «Лютик»");
    expect(modified).not.toBe(xml);
    zip.file("word/document.xml", modified);
    const editedBytes = await zip.generateAsync({ type: "uint8array" });

    const parsed = await parseDocx(editedBytes);
    expect(parsed.fidelity).toBe("imported");
    expect(parsed.plainText).toContain("ООО «Лютик»");
    expect(parsed.plainText).not.toContain("ООО «Ромашка»");
    expect(parsed.blueprint.blocks.length).toBeGreaterThan(0);
    expect(parsed.blueprint.blocks[0]?.id).toBe("b_1");
  });

  it("импортирует внешний .docx без megabrain/blueprint.json и выявляет все 6 типов предупреждений", async () => {
    const zip = new JSZip();
    const docXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"
  xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"
  xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing"
  xmlns:dgm="http://schemas.openxmlformats.org/drawingml/2006/diagram"
  xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math">
  <w:body>
    <w:p>
      <w:pPr><w:pStyle w:val="Heading1"/></w:pPr>
      <w:r><w:t>Внешний договор</w:t></w:r>
    </w:p>
    <w:p>
      <w:r><w:rPr><w:b/></w:rPr><w:t>Важный пункт &amp; условие</w:t></w:r>
      <w:hyperlink r:id="rIdSafe"><w:r><w:t> сайт</w:t></w:r></w:hyperlink>
      <w:hyperlink r:id="rIdEvil"><w:r><w:t> опасная</w:t></w:r></w:hyperlink>
      <w:ins w:id="1" w:author="Ivan"><w:r><w:t> правка</w:t></w:r></w:ins>
      <w:commentRangeStart w:id="0"/>
      <w:r><w:drawing><wp:anchor/></w:drawing></w:r>
      <dgm:relIds/>
      <m:oMath><m:r><m:t>x=1</m:t></m:r></m:oMath>
    </w:p>
    <w:tbl>
      <w:tblGrid><w:gridCol w:w="4000"/><w:gridCol w:w="4000"/></w:tblGrid>
      <w:tr>
        <w:trPr><w:tblHeader/></w:trPr>
        <w:tc><w:p><w:r><w:t>Колонка 1</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>Колонка 2</w:t></w:r></w:p></w:tc>
      </w:tr>
      <w:tr>
        <w:tc><w:p><w:r><w:t>Значение 1</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>Значение 2</w:t></w:r></w:p></w:tc>
      </w:tr>
    </w:tbl>
    <w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:left="1440" w:right="1440" w:top="1440" w:bottom="1440"/></w:sectPr>
  </w:body>
</w:document>`;

    const relsXml = `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rIdSafe" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="https://example.org/terms" TargetMode="External"/>
  <Relationship Id="rIdEvil" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="javascript:alert(1)" TargetMode="External"/>
</Relationships>`;

    zip.file("word/document.xml", docXml);
    zip.file("word/_rels/document.xml.rels", relsXml);
    zip.file("word/diagrams/data1.xml", "<dgm:dataModel/>");
    zip.file("word/vbaProject.bin", new Uint8Array([1, 2, 3, 4]));
    zip.file("word/comments.xml", "<w:comments/>");

    const bytes = await zip.generateAsync({ type: "uint8array" });
    const parsed = await parseDocx(bytes);

    expect(parsed.fidelity).toBe("imported");
    expect(parsed.blueprint.meta.title).toBe("Внешний договор");
    expect([...parsed.warnings].sort()).toEqual([
      "comments",
      "floating_shapes",
      "macros",
      "smartart",
      "track_changes",
      "unsupported_elements",
    ]);

    // Check safe link preserved, unsafe javascript: link stripped, XML entity decoded
    const para = parsed.blueprint.blocks.find((b) => b.type === "paragraph");
    expect(para).toBeDefined();
    if (para && para.type === "paragraph") {
      expect(para.runs.some((r) => r.text.includes("Важный пункт & условие") && r.bold)).toBe(true);
      expect(para.runs.some((r) => r.link === "https://example.org/terms")).toBe(true);
      expect(para.runs.every((r) => !r.link?.startsWith("javascript:"))).toBe(true);
    }

    // Check imported table
    const tbl = parsed.blueprint.blocks.find((b) => b.type === "table");
    expect(tbl).toBeDefined();
    if (tbl && tbl.type === "table") {
      expect(tbl.headerRow).toBe(true);
      expect(tbl.rows).toHaveLength(2);
    }
  });

  it("отклоняет не-ZIP буфер, повреждённый ZIP и архив без word/document.xml кодом invalid_docx", async () => {
    await expect(parseDocx(Buffer.from("plain text not a zip"))).rejects.toMatchObject({
      code: "invalid_docx",
    });

    await expect(parseDocx(new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0xff, 0xfe, 0x00, 0x01]))).rejects.toMatchObject({
      code: "invalid_docx",
    });

    const emptyZip = new JSZip();
    emptyZip.file("readme.txt", "no word xml");
    const noDocBytes = await emptyZip.generateAsync({ type: "uint8array" });
    await expect(parseDocx(noDocBytes)).rejects.toMatchObject({ code: "invalid_docx" });
  });

  it("блокирует ZIP-бомбу (> 500 записей, > 40 MiB распакованных данных, path traversal .. и абсолютный путь)", async () => {
    // 1. > 500 entries
    const many = new JSZip();
    many.file("word/document.xml", "<w:document><w:body/></w:document>");
    for (let i = 0; i < 501; i += 1) {
      many.file(`word/extra_${i}.txt`, "x");
    }
    const manyBytes = await many.generateAsync({ type: "uint8array" });
    await expect(parseDocx(manyBytes)).rejects.toMatchObject({ code: "ZIP_GUARD_EXCEEDED" });

    // 2. Path traversal (..)
    const traversal = new JSZip();
    traversal.file("word/document.xml", "<w:document><w:body/></w:document>");
    traversal.file("../evil.xml", "<evil/>");
    const traversalBytes = await traversal.generateAsync({ type: "uint8array" });
    await expect(parseDocx(traversalBytes)).rejects.toMatchObject({ code: "ZIP_GUARD_EXCEEDED" });

    // 3. Absolute path
    const abs = new JSZip();
    abs.file("word/document.xml", "<w:document><w:body/></w:document>");
    abs.file("/etc/passwd", "root:x:0:0");
    const absBytes = await abs.generateAsync({ type: "uint8array" });
    await expect(parseDocx(absBytes)).rejects.toMatchObject({ code: "ZIP_GUARD_EXCEEDED" });

    // 4. Highly compressible > 40 MiB ZIP bomb (zeros compress to ~45 KiB!)
    const bomb = new JSZip();
    bomb.file("word/document.xml", "<w:document><w:body/></w:document>");
    bomb.file("word/bomb.txt", Buffer.alloc(42 * 1024 * 1024, 0x41));
    const bombBytes = await bomb.generateAsync({
      type: "uint8array",
      compression: "DEFLATE",
      compressionOptions: { level: 9 },
    });
    expect(bombBytes.byteLength).toBeLessThan(200_000);
    try {
      await parseDocx(bombBytes);
      expect.unreachable("bomb should have been rejected");
    } catch (err) {
      expect(err).toBeInstanceOf(DocxKitError);
      expect((err as DocxKitError).code).toBe("ZIP_GUARD_EXCEEDED");
    }
  });

  it("не раскрывает XML-сущности DOCTYPE (processEntities: false — защита от XXE/Billion Laughs)", async () => {
    const zip = new JSZip();
    zip.file(
      "word/document.xml",
      `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE foo [ <!ENTITY lol "SHOULD_NOT_EXPAND"> ]>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:p><w:r><w:t>Безопасно &lol; и &amp; текст</w:t></w:r></w:p>
  </w:body>
</w:document>`,
    );
    const bytes = await zip.generateAsync({ type: "uint8array" });
    const parsed = await parseDocx(bytes);
    expect(parsed.plainText).not.toContain("SHOULD_NOT_EXPAND");
    expect(parsed.plainText).toContain("& текст");
  });
});
