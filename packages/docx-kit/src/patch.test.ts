import { describe, expect, it } from "vitest";
import { applyDocPatch } from "./patch.js";
import { DocxKitError } from "./errors.js";
import { parseBlueprint } from "./schema.js";
import { sampleFullBlueprint } from "./__fixtures__.js";

describe("docx-kit: Атомарное точечное патчирование applyDocPatch", () => {
  it("применяет все 11 операций без мутации исходного объекта и сохраняет id незатронутых блоков", () => {
    const original = parseBlueprint(sampleFullBlueprint());
    const snapshot = structuredClone(original);

    const updated = applyDocPatch(original, [
      { op: "set_meta", meta: { title: "Обновлённая записка Q4", author: "Финансовый департамент" } },
      { op: "set_page", page: { orientation: "landscape", margins: "narrow" } },
      { op: "set_header_footer", headerFooter: { headerText: "Версия 2", showPageNumbers: false } },
      { op: "set_theme", theme: "legal" },
      {
        op: "replace_block",
        blockId: "b_p1",
        block: { id: "b_p1", type: "paragraph", runs: [{ text: "Обновлённый абзац." }] },
      },
      {
        op: "insert_after",
        blockId: "b_p1",
        blocks: [{ id: "b_inserted_after", type: "paragraph", runs: [{ text: "Вставлено после p1." }] }],
      },
      {
        op: "insert_before",
        blockId: "b_h2",
        blocks: [{ id: "b_inserted_before", type: "horizontalRule" }],
      },
      {
        op: "update_table",
        blockId: "b_tbl",
        action: "setCell",
        rowIndex: 1,
        colIndex: 1,
        cell: { runs: [{ text: "15 000 000", bold: true }] },
      },
      {
        op: "update_table",
        blockId: "b_tbl",
        action: "appendRows",
        rows: [{ cells: [{ runs: [{ text: "ООО «Василёк»" }] }, { runs: [{ text: "3 000 000" }] }, { runs: [{ text: "Новый" }] }] }],
      },
      {
        op: "replace_section",
        blockId: "b_h3",
        includeHeading: true,
        blocks: [
          { id: "b_h3_new", type: "heading", level: 3, runs: [{ text: "Приложение А (ред. 2)" }] },
          { id: "b_app_p", type: "paragraph", runs: [{ text: "Новая редакция приложения." }] },
        ],
      },
      { op: "delete_block", blockId: "b_hr" },
      { op: "append", blocks: [{ id: "b_tail", type: "paragraph", runs: [{ text: "Конец документа." }] }] },
    ]);

    // Original completely unmutated
    expect(original).toEqual(snapshot);

    expect(updated.meta.title).toBe("Обновлённая записка Q4");
    expect(updated.meta.author).toBe("Финансовый департамент");
    expect(updated.page).toEqual({ size: "A4", orientation: "landscape", margins: "narrow" });
    expect(updated.headerFooter.headerText).toBe("Версия 2");
    expect(updated.headerFooter.showPageNumbers).toBe(false);
    expect(updated.theme).toBe("legal");

    const ids = updated.blocks.map((b) => b.id);
    expect(ids).toContain("b_toc");
    expect(ids).toContain("b_h1");
    expect(ids).toContain("b_inserted_after");
    expect(ids).toContain("b_inserted_before");
    expect(ids).not.toContain("b_hr");
    expect(ids).not.toContain("b_h3");
    expect(ids).not.toContain("b_h4"); // replaced as part of level-3 section b_h3
    expect(ids).toContain("b_h3_new");
    expect(ids[ids.length - 1]).toBe("b_tail");

    const tbl = updated.blocks.find((b) => b.id === "b_tbl");
    expect(tbl?.type).toBe("table");
    if (tbl && tbl.type === "table") {
      expect(tbl.rows[1]?.cells[1]?.runs[0]?.text).toBe("15 000 000");
      expect(tbl.rows).toHaveLength(4);
    }
  });

  it("поддерживает replaceRow, deleteRow, replaceTable и replace_section с includeHeading=false", () => {
    const bp = parseBlueprint({
      version: 1,
      meta: { title: "Секции и таблицы" },
      blocks: [
        { id: "h1", type: "heading", level: 1, runs: [{ text: "Раздел 1" }] },
        { id: "p1", type: "paragraph", runs: [{ text: "Старый текст 1" }] },
        { id: "h2", type: "heading", level: 1, runs: [{ text: "Раздел 2" }] },
        {
          id: "t1",
          type: "table",
          headerRow: true,
          columns: [{ widthPct: 50 }, { widthPct: 50 }],
          rows: [
            { cells: [{ runs: [{ text: "A" }] }, { runs: [{ text: "B" }] }] },
            { cells: [{ runs: [{ text: "1" }] }, { runs: [{ text: "2" }] }] },
            { cells: [{ runs: [{ text: "3" }] }, { runs: [{ text: "4" }] }] },
          ],
        },
      ],
    });

    const step1 = applyDocPatch(bp, [
      {
        op: "replace_section",
        blockId: "h1",
        includeHeading: false,
        blocks: [{ id: "p1_new", type: "paragraph", runs: [{ text: "Новый текст 1" }] }],
      },
      {
        op: "update_table",
        blockId: "t1",
        action: "replaceRow",
        rowIndex: 1,
        row: { cells: [{ runs: [{ text: "10" }] }, { runs: [{ text: "20" }] }] },
      },
      { op: "update_table", blockId: "t1", action: "deleteRow", rowIndex: 2 },
    ]);

    expect(step1.blocks.map((b) => b.id)).toEqual(["h1", "p1_new", "h2", "t1"]);
    const t1 = step1.blocks[3]!;
    expect(t1.type).toBe("table");
    if (t1.type === "table") {
      expect(t1.rows).toHaveLength(2);
      expect(t1.rows[1]?.cells[0]?.runs[0]?.text).toBe("10");
    }

    const step2 = applyDocPatch(step1, [
      {
        op: "update_table",
        blockId: "t1",
        action: "replaceTable",
        columns: [{ widthPct: 100 }],
        headerRow: false,
        rows: [{ cells: [{ runs: [{ text: "Одна колонка" }] }] }],
      },
    ]);
    const t2 = step2.blocks[3]!;
    if (t2.type === "table") {
      expect(t2.columns).toHaveLength(1);
      expect(t2.headerRow).toBe(false);
    }
  });

  it("отклоняет весь пакет атомарно при несуществующем blockId, дубликате id или удалении последнего блока", () => {
    const original = parseBlueprint({
      version: 1,
      meta: { title: "Атомарность" },
      blocks: [
        { id: "b1", type: "paragraph", runs: [{ text: "Первый" }] },
        { id: "b2", type: "paragraph", runs: [{ text: "Второй" }] },
      ],
    });
    const before = structuredClone(original);

    // Valid op 1 + missing blockId op 2 -> fails with BLOCK_NOT_FOUND, original untouched
    expect(() =>
      applyDocPatch(original, [
        { op: "set_meta", meta: { title: "Не должно примениться" } },
        { op: "delete_block", blockId: "missing_id" },
      ]),
    ).toThrowError(DocxKitError);

    try {
      applyDocPatch(original, [
        { op: "set_meta", meta: { title: "Не должно примениться" } },
        { op: "delete_block", blockId: "missing_id" },
      ]);
    } catch (err) {
      expect((err as DocxKitError).code).toBe("BLOCK_NOT_FOUND");
    }
    expect(original).toEqual(before);

    // Duplicate ID created by append -> fails with INVALID_PATCH
    try {
      applyDocPatch(original, [{ op: "append", blocks: [{ id: "b1", type: "paragraph", runs: [{ text: "Дубль" }] }] }]);
      expect.unreachable("should reject duplicate id");
    } catch (err) {
      expect((err as DocxKitError).code).toBe("INVALID_PATCH");
    }

    // Deleting down to 0 blocks -> fails with INVALID_PATCH
    try {
      applyDocPatch(original, [
        { op: "delete_block", blockId: "b1" },
        { op: "delete_block", blockId: "b2" },
      ]);
      expect.unreachable("should reject deleting last block");
    } catch (err) {
      expect((err as DocxKitError).code).toBe("INVALID_PATCH");
    }
  });
});
