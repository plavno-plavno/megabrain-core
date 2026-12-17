import { describe, expect, it } from "vitest";
import ExcelJS from "exceljs";
import {
  buildTablePreview,
  detectCsvDelimiter,
  MAX_TABULAR_BYTES,
  parseCsvRows,
  parseXlsxSheets,
  profileTabularFile,
  tableSchemaDocumentToBlocks,
  TabularParseError,
} from "./tabular.js";

async function makeSampleWorkbook(): Promise<Uint8Array> {
  const wb = new ExcelJS.Workbook();
  const q4 = wb.addWorksheet("Q4");
  q4.addRow(["sku", "category", "price", "margin", "active"]);
  q4.addRow(["RM-14", "Напитки", 120, 18.4, true]);
  q4.addRow(["RM-15", "Напитки", 95, 22.1, true]);
  q4.addRow(["RM-20", "Снеки", 60, 14.0, false]);

  const discounts = wb.addWorksheet("Скидки");
  discounts.addRow(["tier", "max_discount"]);
  discounts.addRow(["VIP", 7]);
  discounts.addRow(["Standard", 5]);

  const buf = await wb.xlsx.writeBuffer();
  return new Uint8Array(buf);
}

describe("space-context-stage-4: tabular parser & profiler", () => {
  it("profiles multi-sheet XLSX without slicing cells into raw vectors and supports schema-to-blocks reuse", async () => {
    const bytes = await makeSampleWorkbook();
    const res = await profileTabularFile({
      path: "docs/price-q4.xlsx",
      bytes,
      sha256: "a".repeat(64),
    });

    expect(res.title).toBe("price-q4.xlsx");
    expect(res.schemaDoc.format).toBe("xlsx");
    expect(res.schemaDoc.sheets).toHaveLength(2);

    const q4 = res.schemaDoc.sheets[0]!;
    expect(q4.name).toBe("Q4");
    expect(q4.rowCount).toBe(3);
    expect(q4.sampleRows).toHaveLength(3);
    expect(q4.columns.find((c) => c.name === "price")).toMatchObject({ type: "integer", min: 60, max: 120 });
    expect(q4.columns.find((c) => c.name === "margin")).toMatchObject({ type: "number", min: 14, max: 22.1 });
    expect(q4.columns.find((c) => c.name === "active")).toMatchObject({ type: "boolean" });

    // One compact schema block per sheet (never 1 chunk per row/cell)
    expect(res.blocksDoc.blocks).toHaveLength(2);
    expect(res.blocksDoc.blocks[0]!.modality).toBe("table_schema");
    expect(res.blocksDoc.blocks[0]!.anchor).toEqual({ kind: "table", sheet: "Q4", rowStart: 1, rowEnd: 3 });

    const rebuilt = tableSchemaDocumentToBlocks(res.schemaDoc);
    expect(rebuilt).toEqual(res.blocksDoc.blocks);
  });

  it("auto-detects semicolon CSV (with BOM and Russian decimals) and TSV cleanly", () => {
    const csv = "\uFEFFsku;supplier;margin\r\nRM-1;Ромашка;18,4\r\nRM-2;\"ООО \"\"Весна\"\"; Юг\";21,5\r\n";
    expect(detectCsvDelimiter(csv)).toBe(";");
    const parsed = parseCsvRows(csv);
    expect(parsed.delimiter).toBe(";");
    expect(parsed.columns).toEqual(["sku", "supplier", "margin"]);
    expect(parsed.rows[1]!.supplier).toBe('ООО "Весна"; Юг');
    expect(parsed.typedRows[0]!.margin).toBe(18.4);
    expect(parsed.typedRows[1]!.margin).toBe(21.5);

    const tsv = "colA\tcolB\n1\t2\n";
    expect(detectCsvDelimiter(tsv)).toBe("\t");
  });

  it("enforces size and row truncation caps safely", async () => {
    const huge = new Uint8Array(MAX_TABULAR_BYTES + 1);
    await expect(parseXlsxSheets(huge)).rejects.toMatchObject({ code: "too_large" });
    await expect(parseXlsxSheets(new Uint8Array([1, 2, 3, 4]))).rejects.toBeInstanceOf(TabularParseError);

    const csvLines = ["id,val", ...Array.from({ length: 12 }, (_, i) => `${i + 1},${i * 10}`)].join("\n");
    const preview = await buildTablePreview("inbox/many.csv", new TextEncoder().encode(csvLines), { maxRowsPerSheet: 5 });
    expect(preview.sheets[0]!.rows).toHaveLength(5);
    expect(preview.sheets[0]!.totalRows).toBe(12);
    expect(preview.sheets[0]!.truncated).toBe(true);
  });
});
