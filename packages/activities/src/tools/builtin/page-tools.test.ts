import { createHash } from "node:crypto";
import type { StreamEventDraft } from "@megabrain/contracts";
import ExcelJS from "exceljs";
import { describe, expect, it, vi } from "vitest";
import { MemoryBlobStore } from "../../blob/store.js";
import type { SpaceClient } from "../space.js";
import { ToolError, type ToolCallContext } from "../types.js";
import { SandboxTransportError, type SandboxConnection, type SandboxManager } from "./page-sandbox-manager.js";
import { MemoryPageSessionStore, type ProgressStreamPublisher } from "./page-session.js";
import { pageSandboxTools } from "./page-tools.js";

const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=",
  "base64",
);

function makeCtx(overrides: Partial<ToolCallContext> = {}): ToolCallContext {
  return {
    runId: "run/acme/page-1234",
    workflowId: "run/acme/page-1234",
    toolCallId: "tc-1",
    idempotencyKey: "run/acme/page-1234/tc-1",
    tenant: "acme",
    userId: "user:42",
    agentId: "page-builder",
    signal: new AbortController().signal,
    heartbeat: vi.fn(),
    ...overrides,
  };
}

describe("page-sandbox / page-generation: обработчики очереди tools-sandbox (page-tools)", () => {
  it("page.load_data@1 читает CSV и XLSX из Space, inline-данные, ставит untrusted: true и ловит too_large и отказ без гранта", async () => {
    const wb = new ExcelJS.Workbook();
    const sheet = wb.addWorksheet("Sales");
    sheet.addRow(["Region", "Revenue"]);
    sheet.addRow(["EU", 1200]);
    sheet.addRow(["APAC", 950]);
    const xlsxBuf = Buffer.from(await wb.xlsx.writeBuffer());

    const writtenToSandbox: Record<string, string> = {};
    const conn: SandboxConnection = {
      endpoint: { mode: "uds", socketPath: "/tmp/s.sock", reviewToken: "rev" },
      request: vi.fn(async (_m, p, body) => {
        if (p === "/files") Object.assign(writtenToSandbox, (body as { files: Record<string, string> }).files);
        return { ok: true, written: Object.keys(writtenToSandbox), deleted: [] } as never;
      }),
    };
    const sandbox: SandboxManager = {
      acquire: vi.fn(async () => conn),
      connect: vi.fn(() => conn),
      release: vi.fn(async () => {}),
      closeAll: vi.fn(async () => {}),
    };

    const spaceCalls: unknown[] = [];
    const space = {
      call: vi.fn(async (_runId: string, method: string, p: string, body?: unknown) => {
        spaceCalls.push({ method, p, body });
        if (p === "/v1/files/read") {
          const pathArg = (body as { path: string }).path;
          if (pathArg === "inbox/forbidden.csv") throw new ToolError("not_found", "not found");
          const csv = "city,users\nMinsk,400\nBerlin,700\n";
          return { path: pathArg, text: csv, offset: 0, total: csv.length, truncated: false, untrusted: true };
        }
        if (p === "/v1/files/download-url") {
          return { url: "https://space.local/sales.xlsx", expiresAt: new Date().toISOString() };
        }
        return {};
      }),
    } as unknown as SpaceClient;

    const sessions = new MemoryPageSessionStore();
    const blobs = new MemoryBlobStore();
    const handlers = new Map(
      pageSandboxTools({
        sandbox,
        sessions,
        blobs,
        space,
        maxInputBytes: 50_000,
        fetch: vi.fn(async () => new Response(xlsxBuf, { status: 200 })) as unknown as typeof fetch,
      }).map((h) => [h.name, h]),
    );
    const loadData = handlers.get("page.load_data")!;

    const res = (await loadData.execute(
      "page.load_data@1",
      {
        sources: [
          { path: "inbox/metrics.csv" },
          { path: "inbox/sales.xlsx" },
          { name: "extra", inline: [{ k: 1 }, { k: 2 }] },
        ],
      },
      makeCtx(),
    )) as { untrusted: boolean; loaded: { format: string; rowCount?: number }[] };

    expect(res.untrusted).toBe(true);
    expect(res.loaded).toHaveLength(3);
    expect(writtenToSandbox["src/data/metrics.json"]).toContain("Minsk");
    expect(writtenToSandbox["src/data/sales.json"]).toContain("APAC");
    expect(writtenToSandbox["src/data/extra.json"]).toContain('"k": 1');

    // Space denial returns ToolError("not_found") without leaking existence.
    await expect(
      loadData.execute("page.load_data@1", { sources: [{ path: "inbox/forbidden.csv" }] }, makeCtx()),
    ).rejects.toMatchObject({ code: "not_found" });

    // Oversized inline payload fails with too_large BEFORE writing to sandbox.
    await expect(
      loadData.execute("page.load_data@1", { sources: [{ name: "huge", inline: "x".repeat(60_000) }] }, makeCtx()),
    ).rejects.toMatchObject({ code: "too_large" });
  });

  it("page.write_files@1 сохраняет plan.json в Space и публикует page.progress { phase: plan }", async () => {
    const published: StreamEventDraft[] = [];
    const stream: ProgressStreamPublisher = {
      publish: vi.fn(async (_k, draft) => {
        published.push(draft);
      }),
    };
    const artifacts: unknown[] = [];
    const space = {
      call: vi.fn(async (_runId: string, _m: string, p: string, body?: unknown) => {
        artifacts.push({ p, body });
        return {
          id: "art-1",
          type: "application/json",
          title: "План",
          path: "artifacts/page-builder/run%2Facme%2Fpage-1234/plan.json",
          author: { user: "user:42", agent: "page-builder" },
          sources: [],
          createdAt: new Date().toISOString(),
        };
      }),
    } as unknown as SpaceClient;

    const sessions = new MemoryPageSessionStore();
    await sessions.set({
      runId: "run/acme/page-1234",
      parentRunId: "harness/acme/user:42",
      parentStreamKey: "harness/acme/user:42",
      tenant: "acme",
      userId: "user:42",
      maxIterations: 5,
      iterations: 0,
      updatedAt: new Date().toISOString(),
    });

    const conn: SandboxConnection = {
      endpoint: { mode: "uds", socketPath: "/tmp/s.sock" },
      request: vi.fn(async () => ({ ok: true, written: ["src/App.tsx"], deleted: [] }) as never),
    };
    const sandbox: SandboxManager = {
      acquire: vi.fn(async () => conn),
      connect: vi.fn(() => conn),
      release: vi.fn(async () => {}),
      closeAll: vi.fn(async () => {}),
    };

    const writeFiles = pageSandboxTools({ sandbox, sessions, blobs: new MemoryBlobStore(), space, stream }).find(
      (h) => h.name === "page.write_files",
    )!;

    const out = (await writeFiles.execute(
      "page.write_files@1",
      {
        plan: {
          kind: "dashboard",
          title: "Продажи Q2",
          tldr: "Рост выручки на 18%",
          skillsUsed: ["page-analytics"],
          sections: [{ id: "kpi", title: "Ключевые метрики", components: ["KpiCard", "Chart"] }],
        },
      },
      makeCtx(),
    )) as { ok: boolean; planPath?: string };

    expect(out.ok).toBe(true);
    expect(out.planPath).toContain("plan.json");
    expect(artifacts).toHaveLength(1);
    expect(published).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: "page.progress", phase: "plan", runId: "run/acme/page-1234" }),
      ]),
    );
    expect((await sessions.get("run/acme/page-1234"))?.planPath).toBe(out.planPath);
  });

  it("page.build@1, page.behave@1, page.check@1 (S3 + thumbnail) и page.snapshot@1 (.html + .report.json) работают согласованно", async () => {
    const published: StreamEventDraft[] = [];
    const stream: ProgressStreamPublisher = {
      publish: vi.fn(async (_k, draft) => {
        published.push(draft);
      }),
    };
    const htmlContent = "<!doctype html><html lang='ru'><head><meta charset='utf-8'><meta name='viewport' content='width=device-width'><title>OK</title></head><body>OK</body></html>";
    const sha256 = createHash("sha256").update(htmlContent).digest("hex");

    const savedArtifacts: { name: string; mediaType: string; content: string }[] = [];
    const space = {
      call: vi.fn(async (_runId: string, _m: string, _p: string, body?: unknown) => {
        const b = body as { name: string; title: string; mediaType: string; content: string };
        savedArtifacts.push({ name: b.name, mediaType: b.mediaType, content: b.content });
        return {
          id: `art-${savedArtifacts.length}`,
          type: b.mediaType,
          title: b.title,
          path: `artifacts/page-builder/run%2Facme%2Fpage-1234/${b.name}`,
          author: { user: "user:42", agent: "page-builder" },
          sources: [],
          createdAt: new Date().toISOString(),
        };
      }),
    } as unknown as SpaceClient;

    let gateOpen = false;
    let startupPassed = false;
    let finalBytes = htmlContent + "changed";
    const conn: SandboxConnection = {
      endpoint: { mode: "uds", socketPath: "/tmp/s.sock", reviewToken: "rev" },
      request: vi.fn(async (_m, p) => {
        if (p === "/build") {
          return { ok: true, durationMs: 420, iterations: 1, maxIterations: 5, hash: "build-hash-1", bytes: htmlContent.length, typeErrors: [] } as never;
        }
        if (p === "/behave") {
          return {
            hash: "build-hash-1",
            pass: true,
            totalDurationMs: 500,
            scenarios: [{ name: "filter", pass: true, stepsCompleted: 2, totalSteps: 2, durationMs: 500, issues: [], consoleErrors: [], runtime: [] }],
          } as never;
        }
        if (p === "/check") {
          return {
            hash: "build-hash-1",
            pass: true,
            errors: 0,
            warnings: 0,
            interactiveControls: 2,
            staticIssues: [],
            print: { pass: true, issues: [] },
            results: [
              {
                viewport: "desktop",
                width: 1440,
                height: 900,
                pass: true,
                errors: 0,
                warnings: 0,
                interactiveControls: 2,
                issues: [],
                consoleErrors: [],
                runtime: [],
                axe: [],
                screenshot: "/tmp/desktop.png",
              },
            ],
          } as never;
        }
        if (p === "/snapshot") {
          if (!gateOpen) {
            throw new SandboxTransportError(409, "GATE_NOT_MET", "review missing", { code: "GATE_NOT_MET" });
          }
          return {
            ok: true,
            status: "passed",
            htmlPath: "/tmp/snapshot.html",
            hash: "build-hash-1",
            sha256,
            bytes: htmlContent.length,
            iterations: 1,
            electron: "45.7.0",
            chromium: "136.0.0.0",
            createdAt: new Date().toISOString(),
            gates: { runtime: startupPassed, check: true, behaveRequired: true, behave: true, review: true, forced: false, missing: [] },
          } as never;
        }
        return {} as never;
      }),
    };
    const sandbox: SandboxManager = {
      acquire: vi.fn(async () => conn),
      connect: vi.fn(() => conn),
      release: vi.fn(async () => {}),
      closeAll: vi.fn(async () => {}),
    };

    const sessions = new MemoryPageSessionStore();
    await sessions.set({
      runId: "run/acme/page-1234",
      parentRunId: "harness/acme/user:42",
      parentStreamKey: "harness/acme/user:42",
      tenant: "acme",
      userId: "user:42",
      kind: "dashboard",
      maxIterations: 5,
      iterations: 0,
      planPath: "artifacts/page-builder/run%2Facme%2Fpage-1234/plan.json",
      updatedAt: new Date().toISOString(),
    });
    const blobs = new MemoryBlobStore();

    const tools = new Map(
      pageSandboxTools({
        sandbox,
        sessions,
        blobs,
        space,
        stream,
        readLocalFile: async (p) => (p.endsWith(".png") ? TINY_PNG : Buffer.from(finalBytes, "utf8")),
      }).map((h) => [h.name, h]),
    );

    const buildOut = (await tools.get("page.build")!.execute("page.build@1", {}, makeCtx())) as { ok: boolean; hash: string };
    expect(buildOut.ok).toBe(true);
    expect(buildOut.hash).toBe("build-hash-1");

    const behaveOut = (await tools.get("page.behave")!.execute(
      "page.behave@1",
      { scenarios: [{ name: "filter", steps: [{ action: "click", selector: "button" }, { action: "assert", selector: "#total", expect: { textContains: "42" } }] }] },
      makeCtx(),
    )) as { pass: boolean };
    expect(behaveOut.pass).toBe(true);

    const checkOut = (await tools.get("page.check")!.execute("page.check@1", { kind: "dashboard" }, makeCtx())) as {
      pass: boolean;
      screenshots: { viewport: string; blobRef: string }[];
    };
    expect(checkOut.pass).toBe(true);
    expect(checkOut.screenshots[0]?.blobRef).toMatch(/^blob:\/\/page-sessions\//);
    expect(Buffer.from(await blobs.getBytes(checkOut.screenshots[0]!.blobRef)).equals(TINY_PNG)).toBe(true);
    // Verify thumbnail published in page.progress is compact PNG data URI.
    const checkProgress = published.find((e) => e.type === "page.progress" && e.phase === "check" && e.checks);
    expect(checkProgress).toBeDefined();
    expect((checkProgress as { thumbnail?: string }).thumbnail).toMatch(/^data:image\/png;base64,/);

    // Snapshot rejected before review gate opens.
    await expect(
      tools.get("page.snapshot")!.execute("page.snapshot@1", { slug: "sales-q2", title: "Продажи Q2" }, makeCtx()),
    ).rejects.toMatchObject({ code: "GATE_NOT_MET" });

    // Open review gate and publish paired .html + .report.json!
    gateOpen = true;
    await sessions.update("run/acme/page-1234", (cur) => ({
      ...cur,
      lastReview: {
        buildHash: "build-hash-1",
        overall: 4.5,
        minScore: 4,
        scores: { hierarchy: 5, alignment: 4, spacing: 4, typography: 5, color: 4, dataViz: 5, consistency: 4, density: 5 },
        kindChecksPassed: true,
        evidence: ["Видны результаты фильтрации"], decision: "accept", briefSatisfied: true,
        pass: true,
        model: "armada/qwen",
        issues: [],
      },
    }));

    const publish = () => tools.get("page.snapshot")!.execute("page.snapshot@1", { slug: "sales-q2", title: "Продажи Q2" }, makeCtx());
    await expect(publish()).rejects.toMatchObject({ code: "GATE_NOT_MET" });
    startupPassed = true;
    await expect(publish()).rejects.toMatchObject({ code: "GATE_NOT_MET" });
    expect(savedArtifacts).toHaveLength(0);
    finalBytes = htmlContent;
    const snapOut = (await tools.get("page.snapshot")!.execute(
      "page.snapshot@1",
      { slug: "sales-q2", title: "Продажи Q2", skillsUsed: ["page-analytics"], sources: ["inbox/metrics.csv"] },
      makeCtx(),
    )) as { status: string; artifact: { path: string; sha256: string }; report: { path: string } };

    expect(snapOut.status).toBe("passed");
    expect(snapOut.artifact.path).toContain("sales-q2.html");
    expect(snapOut.report.path).toContain("sales-q2.report.json");
    expect(savedArtifacts).toHaveLength(2);
    expect(savedArtifacts[0]?.mediaType).toBe("text/html");
    expect(savedArtifacts[1]?.mediaType).toBe("application/json");

    const parsedReport = JSON.parse(savedArtifacts[1]!.content) as Record<string, unknown>;
    expect(parsedReport).toMatchObject({
      kind: "dashboard",
      manifest: { gates: { runtime: true } },
      checks: { results: expect.arrayContaining([expect.objectContaining({ consoleErrors: 0 })]) },
      behave: { pass: true },
      visual: { decision: "accept", briefSatisfied: true, pass: true },
    });
    expect((parsedReport.manifest as { electron: string; sha256: string; planPath: string })).toMatchObject({
      electron: "45.7.0",
      sha256,
      planPath: "artifacts/page-builder/run%2Facme%2Fpage-1234/plan.json",
    });

    // Trusted session state holds lastSnapshot for page.create@1.
    expect((await sessions.get("run/acme/page-1234"))?.lastSnapshot?.sha256).toBe(sha256);
  });
});
