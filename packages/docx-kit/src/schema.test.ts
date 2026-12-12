import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { DocBlueprint, parseBlueprint } from "./schema.js";
import { DocxKitError } from "./errors.js";
import { THEMES } from "./themes.js";
import { sampleFullBlueprint } from "./__fixtures__.js";

describe("docx-kit: Каноническая схема DocBlueprint v1", () => {
  it("принимает валидный DocBlueprint со всеми 13 типами блоков, темами и параметрами DocRun", () => {
    const parsed = parseBlueprint(sampleFullBlueprint());
    expect(parsed.version).toBe(1);
    expect(parsed.blocks).toHaveLength(16);
    expect(parsed.blocks.map((b) => b.id)).toContain("b_tbl");
    expect(Object.keys(THEMES)).toEqual(["corporate", "minimal", "legal"]);

    for (const theme of ["corporate", "minimal", "legal"] as const) {
      for (const size of ["A4", "Letter"] as const) {
        for (const orientation of ["portrait", "landscape"] as const) {
          for (const margins of ["normal", "narrow", "wide"] as const) {
            const res = DocBlueprint.safeParse({
              ...sampleFullBlueprint(),
              theme,
              page: { size, orientation, margins },
            });
            expect(res.success).toBe(true);
          }
        }
      }
    }
  });

  it("отклоняет небезопасные ссылки (javascript:, data:, file:), невалидные изображения, пустые/избыточные блоки и дубликаты id", () => {
    const base = sampleFullBlueprint();

    // Unsafe links
    for (const badLink of ["javascript:alert(1)", "data:text/html,<script>1</script>", "file:///etc/passwd", "vbscript:msgbox"]) {
      const res = DocBlueprint.safeParse({
        ...base,
        blocks: [{ id: "b1", type: "paragraph", runs: [{ text: "click", link: badLink }] }],
      });
      expect(res.success, badLink).toBe(false);
    }

    // Invalid image formats (SVG, HTTP URL, corrupted base64)
    for (const badImg of [
      "data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=",
      "https://example.com/pic.png",
      "data:image/gif;base64,R0lGODlhAQABAAAAACw=",
      "data:image/png;base64,not-valid-b64!",
    ]) {
      const res = DocBlueprint.safeParse({
        ...base,
        blocks: [{ id: "img1", type: "image", dataUri: badImg }],
      });
      expect(res.success, badImg).toBe(false);
    }

    // Empty blocks
    expect(DocBlueprint.safeParse({ ...base, blocks: [] }).success).toBe(false);

    // > 2000 blocks
    const tooMany = Array.from({ length: 2001 }, (_, i) => ({
      id: `b_${i}`,
      type: "paragraph" as const,
      runs: [{ text: "x" }],
    }));
    expect(DocBlueprint.safeParse({ ...base, blocks: tooMany }).success).toBe(false);

    // Duplicate block IDs
    const dup = DocBlueprint.safeParse({
      ...base,
      blocks: [
        { id: "dup_1", type: "paragraph", runs: [{ text: "A" }] },
        { id: "dup_1", type: "paragraph", runs: [{ text: "B" }] },
      ],
    });
    expect(dup.success).toBe(false);

    // parseBlueprint throws DocxKitError("INVALID_BLUEPRINT")
    expect(() => parseBlueprint({ ...base, blocks: [] })).toThrowError(DocxKitError);
    try {
      parseBlueprint({ ...base, blocks: [] });
    } catch (err) {
      expect((err as DocxKitError).code).toBe("INVALID_BLUEPRINT");
    }
  });

  it("отклоняет невалидные ширины и объединения ячеек таблиц", () => {
    const base = sampleFullBlueprint();
    // Sum of widthPct > 100
    expect(
      DocBlueprint.safeParse({
        ...base,
        blocks: [
          {
            id: "t1",
            type: "table",
            columns: [{ widthPct: 60 }, { widthPct: 60 }],
            headerRow: true,
            rows: [{ cells: [{ runs: [{ text: "A" }] }, { runs: [{ text: "B" }] }] }],
          },
        ],
      }).success,
    ).toBe(false);

    // colSpan exceeding column count
    expect(
      DocBlueprint.safeParse({
        ...base,
        blocks: [
          {
            id: "t2",
            type: "table",
            columns: [{ widthPct: 50 }, { widthPct: 50 }],
            headerRow: false,
            rows: [{ cells: [{ runs: [{ text: "A" }], colSpan: 3 }] }],
          },
        ],
      }).success,
    ).toBe(false);

    // rowSpan exceeding remaining rows
    expect(
      DocBlueprint.safeParse({
        ...base,
        blocks: [
          {
            id: "t3",
            type: "table",
            columns: [{ widthPct: 100 }],
            headerRow: false,
            rows: [{ cells: [{ runs: [{ text: "A" }], rowSpan: 2 }] }],
          },
        ],
      }).success,
    ).toBe(false);
  });

  it("пакет имеет лицензию MIT и нулевые зависимости от Electron и браузерного DOM", async () => {
    const pkgPath = fileURLToPath(new URL("../package.json", import.meta.url));
    const pkg = JSON.parse(await readFile(pkgPath, "utf8")) as {
      license?: string;
      dependencies?: Record<string, string>;
    };
    expect(pkg.license).toBe("MIT");
    const deps = Object.keys(pkg.dependencies ?? {});
    expect(deps.sort()).toEqual(["docx", "fast-xml-parser", "jszip", "zod"]);
    for (const d of deps) {
      expect(d).not.toMatch(/electron|dom|jsdom|happy-dom|puppeteer|playwright/i);
    }
  });
});
