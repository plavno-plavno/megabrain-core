import { access, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { PDFDocument } from "pdf-lib";
import { describe, expect, it, vi } from "vitest";
import { compileDocx } from "@megabrain/docx-kit";
import { FakeLanguageModel } from "../../testing/fake-model.js";
import { parseVlmQaResponse, runDocVisualQa, type ExecFileRunner } from "./doc-visual-qa.js";

async function makeTinyPdf(pages: number): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  for (let i = 0; i < pages; i += 1) doc.addPage([595, 842]);
  return doc.save();
}

describe("docx-editor: Визуальный QA doc-visual-qa.ts", () => {
  const ctx = () => ({ signal: new AbortController().signal, heartbeat: vi.fn() });

  it("передаёт изолированный -env:UserInstallation, рендерит до 8 страниц 150 DPI, вызывает VLM и удаляет tmpDir в finally", async () => {
    const pdf = await makeTinyPdf(2);
    const execCalls: Array<{ file: string; args: readonly string[] }> = [];
    let observedTmpDir = "";

    const fakeExec: ExecFileRunner = async (file, args) => {
      execCalls.push({ file, args });
      if (file === "soffice") {
        const outIdx = args.indexOf("--outdir");
        const outDir = args[outIdx + 1]!;
        await writeFile(join(outDir, "doc.pdf"), pdf);
      } else if (file === "pdftoppm") {
        const prefix = args[args.length - 1]!;
        // Non-blank PNGs (> 7500 bytes)
        await writeFile(`${prefix}-1.png`, Buffer.alloc(12_000, 0x7a));
        await writeFile(`${prefix}-2.png`, Buffer.alloc(14_000, 0x7b));
      }
      return { stdout: "", stderr: "" };
    };

    const model = new FakeLanguageModel([
      { text: ['{"status":"passed","issues":[]}'], usage: { inputTokens: 600, cachedInputTokens: 50, outputTokens: 40 } },
    ]);
    const reportUsage = vi.fn(async () => {});
    const c = { ...ctx(), runId: "run/acme/doc-1", idempotencyKey: "wf-doc/tc-doc" };
    const res = await runDocVisualQa(new Uint8Array([0x50, 0x4b, 0x03, 0x04]), c, {
      execFile: fakeExec,
      resolveVisionModels: async () => [{ model, ref: { provider: "test", id: "vlm-1" } }],
      reportUsage,
      onTempDir: (d) => {
        observedTmpDir = d;
      },
    });

    expect(res).toEqual({ pageCount: 2, visualStatus: "passed" });
    expect(reportUsage).toHaveBeenCalledWith("run/acme/doc-1", {
      stepId: "tool:wf-doc/tc-doc:0",
      model: { provider: "test", id: "vlm-1" },
      inputTokens: 600,
      cachedInputTokens: 50,
      outputTokens: 40,
    });
    expect(c.heartbeat).toHaveBeenCalled();

    // Verify isolated LibreOffice profile flag & pdftoppm flags
    expect(execCalls[0]?.file).toBe("soffice");
    expect(execCalls[0]?.args.some((a) => a.startsWith("-env:UserInstallation=file://") && a.includes("lo-profile"))).toBe(true);
    expect(execCalls[1]?.file).toBe("pdftoppm");
    expect(execCalls[1]?.args).toEqual(expect.arrayContaining(["-png", "-r", "150", "-f", "1", "-l", "8"]));

    // Temp dir cleaned up in finally
    expect(observedTmpDir).toContain("mb-docx-qa-");
    await expect(access(observedTmpDir)).rejects.toThrow();
  });

  it("объединяет предупреждения о пустой странице и замечания VLM в visualStatus=warnings", async () => {
    const pdf = await makeTinyPdf(2);
    const fakeExec: ExecFileRunner = async (file, args) => {
      if (file === "soffice") {
        await writeFile(join(args[args.indexOf("--outdir") + 1]!, "doc.pdf"), pdf);
      } else if (file === "pdftoppm") {
        const prefix = args[args.length - 1]!;
        await writeFile(`${prefix}-1.png`, Buffer.alloc(15_000, 0x41));
        await writeFile(`${prefix}-2.png`, Buffer.alloc(1_200, 0x00)); // triggers blank-page warning
      }
      return { stdout: "", stderr: "" };
    };
    const model = new FakeLanguageModel([
      { text: '```json\n{"status":"warnings","issues":["На странице 1 таблица прижата к правому краю"]}\n```' },
    ]);

    const res = await runDocVisualQa(new Uint8Array([0x50, 0x4b, 0x03, 0x04]), ctx(), {
      execFile: fakeExec,
      resolveVisionModels: async () => [{ model, ref: { provider: "test", id: "vlm-1" } }],
    });

    expect(res.visualStatus).toBe("warnings");
    expect(res.pageCount).toBe(2);
    expect(res.visualIssues).toHaveLength(2);
    expect(res.visualIssues?.[0]).toContain("Страница 2");
    expect(res.visualIssues?.[1]).toContain("таблица прижата");
  });

  it("мягко деградирует в visualStatus=skipped при ENOENT, таймауте или отсутствии VLM и очищает tmpDir", async () => {
    let dir1 = "";
    const enoentExec: ExecFileRunner = async () => {
      const err = new Error("spawn soffice ENOENT") as NodeJS.ErrnoException;
      err.code = "ENOENT";
      throw err;
    };
    const r1 = await runDocVisualQa(new Uint8Array([0x50, 0x4b, 0x03, 0x04]), ctx(), {
      execFile: enoentExec,
      onTempDir: (d) => {
        dir1 = d;
      },
    });
    expect(r1).toEqual({ visualStatus: "skipped" });
    await expect(access(dir1)).rejects.toThrow();

    // Missing VLM still reports pageCount and returns visualStatus="skipped"
    const pdf = await makeTinyPdf(3);
    const okRender: ExecFileRunner = async (file, args) => {
      if (file === "soffice") await writeFile(join(args[args.indexOf("--outdir") + 1]!, "doc.pdf"), pdf);
      else if (file === "pdftoppm") {
        const prefix = args[args.length - 1]!;
        await writeFile(`${prefix}-1.png`, Buffer.alloc(12_000, 0x55));
      }
      return { stdout: "", stderr: "" };
    };
    const r2 = await runDocVisualQa(new Uint8Array([0x50, 0x4b, 0x03, 0x04]), ctx(), {
      execFile: okRender,
      resolveVisionModels: async () => [],
    });
    expect(r2).toEqual({ visualStatus: "skipped", pageCount: 3 });

    // parseVlmQaResponse rejects non-JSON safely
    expect(parseVlmQaResponse("not json")).toBeNull();
  });

  it("реальный рендеринг скомпилированного .docx через системные soffice + pdftoppm (если установлены)", async () => {
    const compiled = await compileDocx({
      version: 1,
      meta: { title: "Проверка LibreOffice QA" },
      theme: "corporate",
      blocks: [
        { id: "h1", type: "heading", level: 1, runs: [{ text: "Тестовый отчёт Q4" }] },
        { id: "p1", type: "paragraph", runs: [{ text: "Кириллица и таблицы корректно рендерятся в PDF и PNG." }] },
      ],
    });
    let observedDir = "";
    const model = new FakeLanguageModel([{ text: '{"status":"passed","issues":[]}' }]);
    const res = await runDocVisualQa(compiled.bytes, ctx(), {
      resolveVisionModels: async () => [{ model, ref: { provider: "mock", id: "vlm" } }],
      onTempDir: (d) => {
        observedDir = d;
      },
    });
    // On hosts with soffice + pdftoppm installed, real conversion produces pageCount >= 1 and passed/warnings;
    // on hosts without binaries, gracefully degrades to skipped.
    expect(["passed", "warnings", "skipped"]).toContain(res.visualStatus);
    if (res.visualStatus !== "skipped") {
      expect(res.pageCount).toBeGreaterThanOrEqual(1);
    }
    await expect(access(observedDir)).rejects.toThrow();
  }, 30_000);
});
