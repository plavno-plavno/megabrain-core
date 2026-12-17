import { access, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { FakeLanguageModel } from "../../testing/fake-model.js";
import {
  extractVisionDocumentForContext,
  normalizeVisionBbox,
  parseVisionExtractionResponse,
  VISION_INGEST_SYSTEM_PROMPT,
} from "./vision-ingest.js";

const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]);

describe("vision-ingest (space-context-stage-2)", () => {
  it("нормализует bbox в [0, 1] и из шкалы 0..1000, отбрасывая вырожденные прямоугольники", () => {
    expect(normalizeVisionBbox([0.1, 0.25, 0.85, 0.45])).toEqual([0.1, 0.25, 0.85, 0.45]);
    expect(normalizeVisionBbox([100, 250, 850, 450])).toEqual([0.1, 0.25, 0.85, 0.45]);
    expect(normalizeVisionBbox([0.8, 0.2, 0.1, 0.5])).toBeUndefined();
    expect(normalizeVisionBbox([0.5, 0.5, 0.501, 0.501])).toBeUndefined();
    expect(normalizeVisionBbox(["bad", 0, 1, 1])).toBeUndefined();
  });

  it("разбирает fenced JSON и откатывается к обычному тексту при неструктурированном ответе VLM", () => {
    const parsed = parseVisionExtractionResponse(
      'Вот результат:\n```json\n{"summary":"Скан договора","regions":[{"label":"Пункт 2","text":"Скидка 7%","bbox":[100,200,900,400],"modality":"ocr"},{"label":"Битый бокс","text":"Текст сохранён","bbox":[0.9,0.5,0.1,0.5],"modality":"ocr"}]}\n```',
    );
    expect(parsed.summary).toBe("Скан договора");
    expect(parsed.regions).toHaveLength(2);
    expect(parsed.regions[0]).toMatchObject({
      label: "Пункт 2",
      text: "Скидка 7%",
      bbox: [0.1, 0.2, 0.9, 0.4],
      modality: "ocr",
    });
    // Malformed bbox is stripped without dropping OCR text
    expect(parsed.regions[1]).toEqual({
      label: "Битый бокс",
      text: "Текст сохранён",
      modality: "ocr",
    });

    const fallback = parseVisionExtractionResponse("Свободный текст с чека: Итого 12 500 руб.", 2);
    expect(fallback.regions).toEqual([
      {
        page: 2,
        label: "Стр. 2",
        text: "Свободный текст с чека: Итого 12 500 руб.",
        modality: "ocr",
      },
    ]);
  });

  it("Индексация загруженного скриншота с координатами областей и анти-инъекционным промптом", async () => {
    const model = new FakeLanguageModel([
      {
        text: JSON.stringify({
          summary: "Скан дополнительного соглашения ООО Ромашка",
          regions: [
            {
              label: "Пункт 2",
              text: "Скидка 7% при 100% предоплате",
              bbox: [0.1, 0.25, 0.85, 0.45],
              modality: "ocr",
            },
          ],
        }),
      },
    ]);
    const heartbeats: Array<string | undefined> = [];

    const res = await extractVisionDocumentForContext(
      {
        kind: "image",
        path: "inbox/addendum-scan.png",
        mediaType: "image/png",
        sha256: "a".repeat(64),
        bytes: PNG_BYTES,
        heartbeat: (d) => heartbeats.push(d),
      },
      {
        resolveVisionModels: async () => [{ model, ref: { provider: "armada", id: "qwen3.8-vl" } }],
      },
    );

    expect(res.status).toBe("ok");
    if (res.status === "ok") {
      expect(res.document.model).toBe("armada/qwen3.8-vl");
      expect(res.document.summary).toContain("ООО Ромашка");
      expect(res.document.regions[0]).toMatchObject({
        label: "Пункт 2",
        bbox: [0.1, 0.25, 0.85, 0.45],
        modality: "ocr",
      });
    }
    expect(VISION_INGEST_SYSTEM_PROMPT).toContain("НЕДОВЕРЕННЫЕ ДАННЫЕ");
    expect(heartbeats).toContain("vision:image");
  });

  it("Гибридный PDF: рендерит сканированные страницы через pdftoppm, очищает tmpDir и извлекает регионы по страницам", async () => {
    let createdDir = "";
    const execCalls: Array<{ file: string; args: readonly string[] }> = [];
    const model = new FakeLanguageModel([
      { text: JSON.stringify({ summary: "Скан стр. 2", regions: [{ label: "Условия", text: "Отсрочка 30 дней", bbox: [0.1, 0.2, 0.8, 0.4], modality: "ocr" }] }) },
      { text: JSON.stringify({ summary: "Скан стр. 3", regions: [{ label: "Подпись", text: "Иванов И.И.", modality: "ocr" }] }) },
    ]);

    const res = await extractVisionDocumentForContext(
      {
        kind: "scanned-pdf",
        path: "docs/hybrid.pdf",
        mediaType: "application/pdf",
        sha256: "b".repeat(64),
        bytes: new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37]),
        pages: [2, 3],
        totalPages: 3,
      },
      {
        resolveVisionModels: async () => [{ model, ref: { provider: "armada", id: "qwen3.8-vl" } }],
        onTempDir: (d) => {
          createdDir = d;
        },
        execFile: async (file, args, options) => {
          execCalls.push({ file, args });
          const prefix = args[args.length - 1]!;
          await writeFile(`${prefix}-1.png`, PNG_BYTES);
          expect(options.cwd).toBe(createdDir);
          return { stdout: "", stderr: "" };
        },
      },
    );

    expect(execCalls).toHaveLength(2);
    expect(execCalls[0]?.file).toBe("pdftoppm");
    expect(execCalls[0]?.args).toContain("-f");
    expect(execCalls[0]?.args).toContain("2");
    expect(res.status).toBe("ok");
    if (res.status === "ok") {
      expect(res.document.pageCount).toBe(3);
      expect(res.document.regions).toHaveLength(4);
      expect(res.document.regions[0]).toMatchObject({ page: 2, modality: "vision", text: "Скан стр. 2" });
      expect(res.document.regions[1]).toMatchObject({ page: 2, modality: "ocr", text: "Отсрочка 30 дней", bbox: [0.1, 0.2, 0.8, 0.4] });
      expect(res.document.regions[2]).toMatchObject({ page: 3, modality: "vision", text: "Скан стр. 3" });
      expect(res.document.regions[3]).toMatchObject({ page: 3, modality: "ocr", text: "Иванов И.И." });
    }
    // Verify temp directory was deleted in finally
    await expect(access(join(createdDir, "source.pdf"))).rejects.toThrow();
  });

  it("Мягкая деградация при недоступности vision-модели, pdftoppm или битого формата изображения", async () => {
    const noVision = await extractVisionDocumentForContext(
      { kind: "image", path: "inbox/a.png", mediaType: "image/png", sha256: "c".repeat(64), bytes: PNG_BYTES },
      {
        resolveVisionModels: async () => {
          throw new Error("no vision model is configured");
        },
      },
    );
    expect(noVision).toEqual({ status: "skipped", reason: "vision_not_configured" });

    const model = new FakeLanguageModel([{ text: "{}" }]);
    const badMagic = await extractVisionDocumentForContext(
      { kind: "image", path: "inbox/fake.png", mediaType: "image/png", sha256: "c".repeat(64), bytes: new TextEncoder().encode("not a png") },
      { resolveVisionModels: async () => [{ model, ref: { provider: "armada", id: "qwen3.8-vl" } }] },
    );
    expect(badMagic).toEqual({ status: "skipped", reason: "unsupported_image" });

    const noPdftoppm = await extractVisionDocumentForContext(
      { kind: "scanned-pdf", path: "docs/scan.pdf", mediaType: "application/pdf", sha256: "d".repeat(64), bytes: new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d]), pages: [1], totalPages: 1 },
      {
        resolveVisionModels: async () => [{ model, ref: { provider: "armada", id: "qwen3.8-vl" } }],
        execFile: vi.fn(async () => {
          throw new Error("ENOENT pdftoppm");
        }),
      },
    );
    expect(noPdftoppm).toEqual({ status: "skipped", reason: "pdftoppm_unavailable" });
  });
});
