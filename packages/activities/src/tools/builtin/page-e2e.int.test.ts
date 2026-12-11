import { createHash } from "node:crypto";
import type { StreamEventDraft } from "@megabrain/contracts";
import { pageBuilderSpecBlobs } from "@megabrain/page-skills";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { MemoryBlobStore } from "../../blob/store.js";
import { FakeLanguageModel } from "../../testing/fake-model.js";
import type { SpaceClient } from "../space.js";
import type { ToolCallContext } from "../types.js";
import { pageReviewTool } from "./page-review.js";
import { LocalProcessSandboxManager } from "./page-sandbox-manager.js";
import { MemoryPageSessionStore, type ProgressStreamPublisher } from "./page-session.js";
import { pageSandboxTools } from "./page-tools.js";

/**
 * Offline end-to-end 6-phase loop integration test:
 * Exercises REAL `pageSandboxTools` + REAL `pageReviewTool` + REAL `LocalProcessSandboxManager`
 * running headless Electron 45.7.0 + in-memory Space & BlobStore (no external Docker/Postgres/Redis).
 */
describe("page-generation: Полный офлайн 6-фазный цикл (load_data -> plan -> build/fix -> check -> behave -> review -> snapshot) в реальном Electron 45.7.0", () => {
  const runId = "run/acme/page-e2e-real";
  const sandbox = new LocalProcessSandboxManager({ maxConcurrent: 2 });
  const sessions = new MemoryPageSessionStore();
  const blobs = new MemoryBlobStore();
  const published: StreamEventDraft[] = [];
  const savedSpaceArtifacts = new Map<string, { name: string; title: string; mediaType: string; content: string }>();

  const stream: ProgressStreamPublisher = {
    publish: async (_k, draft) => {
      published.push(draft);
    },
  };

  const space = {
    call: vi.fn(async (_r: string, _m: string, p: string, body?: unknown) => {
      if (p === "/v1/files/read") {
        const csv = "region,revenue\nEU,420\nAPAC,315\n";
        return { path: (body as { path: string }).path, text: csv, offset: 0, total: csv.length, truncated: false, untrusted: true };
      }
      if (p === "/v1/artifacts") {
        const b = body as { name: string; title: string; mediaType: string; content: string };
        const fullPath = `artifacts/page-builder/run-e2e/${b.name}`;
        savedSpaceArtifacts.set(b.name, b);
        return {
          id: `art-${savedSpaceArtifacts.size}`,
          type: b.mediaType,
          title: b.title,
          path: fullPath,
          author: { user: "user:42", agent: "page-builder", runId },
          sources: [],
          createdAt: new Date().toISOString(),
        };
      }
      return {};
    }),
  } as unknown as SpaceClient;

  const ctx: ToolCallContext = {
    runId,
    workflowId: runId,
    toolCallId: "tc-e2e",
    idempotencyKey: `${runId}/tc-e2e`,
    tenant: "acme",
    userId: "user:42",
    agentId: "page-builder",
    signal: new AbortController().signal,
    heartbeat: vi.fn(),
  };

  beforeAll(async () => {
    for (const [ref, text] of Object.entries(pageBuilderSpecBlobs(1))) {
      await blobs.putText(ref, text);
    }
    await sessions.set({
      runId,
      parentRunId: "harness/acme/user:42",
      parentStreamKey: "harness/acme/user:42",
      tenant: "acme",
      userId: "user:42",
      kind: "dashboard",
      maxIterations: 5,
      iterations: 0,
      dataSources: ["inbox/sales.csv"],
      updatedAt: new Date().toISOString(),
    });
  });

  afterAll(async () => {
    await sandbox.closeAll();
  }, 20_000);

  it("выполняет все 6 фаз с итерацией исправления в реальном Electron 45.7.0 и сохраняет plan.json, .html и .report.json", async () => {
    const tools = new Map(
      [
        ...pageSandboxTools({ sandbox, sessions, blobs, space, stream }),
        pageReviewTool({
          blobs,
          sessions,
          sandbox,
          stream,
          resolveModels: async () => [
            {
              ref: { provider: "armada", id: "qwen3.8-vl" },
              model: new FakeLanguageModel([
                {
                  text: [
                    JSON.stringify({
                      scores: { hierarchy: 5, alignment: 5, spacing: 4, typography: 5, color: 5, dataViz: 5, consistency: 5, density: 4 },
                      kindChecksPassed: true,
                      issues: [],
                      summary: "Отличная иерархия и читаемость на всех экранах.",
                    }),
                  ],
                },
              ]),
            },
          ],
        }),
      ].map((h) => [h.name, h]),
    );

    // Phase 1: load_data
    const loaded = (await tools.get("page.load_data")!.execute(
      "page.load_data@1",
      { sources: [{ path: "inbox/sales.csv" }] },
      ctx,
    )) as { untrusted: boolean; loaded: { sandboxPath: string }[] };
    expect(loaded.untrusted).toBe(true);
    expect(loaded.loaded[0]?.sandboxPath).toBe("src/data/sales.json");

    // Phase 2: plan -> Space plan.json
    const planRes = (await tools.get("page.write_files")!.execute(
      "page.write_files@1",
      {
        plan: {
          kind: "dashboard",
          title: "Продажи по регионам",
          tldr: "Рост EU на 18%",
          skillsUsed: ["page-analytics"],
          sections: [{ id: "main", title: "Срез продаж", components: ["KpiCard", "Chart", "DataTable"] }],
        },
      },
      ctx,
    )) as { planPath?: string };
    expect(planRes.planPath).toContain("plan.json");
    expect(savedSpaceArtifacts.has("plan.json")).toBe(true);

    // Phase 3 (Iteration 1): write deliberately overflowing dashboard -> build -> check FAILS!
    await tools.get("page.write_files")!.execute(
      "page.write_files@1",
      {
        files: {
          "src/App.tsx": `
import { Dashboard, Footer } from "./kit";
export default function App() {
  return <Dashboard title="Продажи"><div className="w-[620px] p-4 bg-slate-100">Слишком широко</div><Footer updatedAt="2026-05-15" /></Dashboard>;
}`,
        },
      },
      ctx,
    );
    const build1 = (await tools.get("page.build")!.execute("page.build@1", {}, ctx)) as { ok: boolean; iterations: number };
    expect(build1.ok).toBe(true);
    expect(build1.iterations).toBe(1);

    const check1 = (await tools.get("page.check")!.execute("page.check@1", { kind: "dashboard" }, ctx)) as { pass: boolean; errors: number };
    expect(check1.pass).toBe(false);
    expect(check1.errors).toBeGreaterThan(0);

    // Snapshot MUST be blocked by hard gate!
    await expect(
      tools.get("page.snapshot")!.execute("page.snapshot@1", { slug: "sales", title: "Продажи по регионам" }, ctx),
    ).rejects.toMatchObject({ code: "GATE_NOT_MET" });

    // Phase 3 (Iteration 2): fix layout using loaded src/data/sales.json + Page Kit!
    await tools.get("page.write_files")!.execute(
      "page.write_files@1",
      {
        files: {
          "src/App.tsx": `
import { useState } from "react";
import rawRows from "./data/sales.json";
import { Chart, Dashboard, DataTable, FilterBar, Footer, KpiCard, StatusPill } from "./kit";

type Row = { region: string; revenue: string; status?: string };
const ROWS: Row[] = (rawRows as Row[]).map((r) => ({ ...r, status: "ok" }));

export default function App() {
  const [q, setQ] = useState("");
  const visible = ROWS.filter((r) => r.region.toLowerCase().includes(q.toLowerCase()));
  return (
    <Dashboard title="Продажи по регионам" subtitle="Загружено из Space inbox/sales.csv">
      <div className="pk-grid-2">
        <KpiCard label="Регионов" value={visible.length} status={{ kind: "on_track", label: "Активно" }} />
        <KpiCard label="Источник" value="CSV" hint="Space grant" />
      </div>
      <FilterBar search={q} onSearchChange={setQ} activeCount={q ? 1 : 0} onReset={() => setQ("")} />
      <Chart
        title="Выручка (млн ₽)"
        height={240}
        option={{
          xAxis: { type: "category", data: visible.map((r) => r.region), name: "Регион" },
          yAxis: { type: "value", name: "млн ₽" },
          series: [{ type: "bar", data: visible.map((r) => Number(r.revenue)), itemStyle: { color: "#1d4ed8" } }],
        }}
      />
      <DataTable
        rows={visible}
        totalRows={100}
        columns={[
          { key: "region", label: "Регион" },
          { key: "revenue", label: "Выручка", align: "right" },
          { key: "status", label: "Статус", render: () => <StatusPill status="ok" label="OK" /> },
        ]}
      />
      <Footer updatedAt="2026-05-15" sources={["inbox/sales.csv"]} />
    </Dashboard>
  );
}`,
        },
      },
      ctx,
    );
    const build2 = (await tools.get("page.build")!.execute("page.build@1", {}, ctx)) as { ok: boolean; hash: string; iterations: number };
    expect(build2.ok).toBe(true);
    expect(build2.iterations).toBe(2);

    // Phase 4: behave
    const behave2 = (await tools.get("page.behave")!.execute(
      "page.behave@1",
      {
        kind: "dashboard",
        scenarios: [
          {
            name: "filter-eu",
            steps: [
              { action: "type", selector: 'input[type="search"]', text: "EU", checkpoint: true },
              { action: "assert", selector: "[data-truncation-notice]", expect: { textContains: "Показано 1 из 100" } },
            ],
          },
        ],
      },
      ctx,
    )) as { pass: boolean; scenarios: { name: string; pass: boolean; error?: string }[] };
    expect(behave2.scenarios.filter((s) => !s.pass)).toEqual([]);
    expect(behave2.pass).toBe(true);

    // Phase 5: check
    const check2 = (await tools.get("page.check")!.execute("page.check@1", { kind: "dashboard" }, ctx)) as {
      pass: boolean;
      screenshots: { viewport: string; blobRef: string }[];
    };
    expect(check2.pass).toBe(true);
    expect(check2.screenshots.length).toBeGreaterThanOrEqual(1);

    // Phase 6a: visual VLM review (unlocks trusted sandbox review gate!)
    const review2 = (await tools.get("page.review")!.execute(
      "page.review@1",
      {
        buildHash: build2.hash,
        kind: "dashboard",
        screenshots: check2.screenshots.slice(0, 2).map((s) => ({ viewport: s.viewport, blobRef: s.blobRef })),
      },
      ctx,
    )) as { pass: boolean; overall: number };
    expect(review2.pass).toBe(true);
    expect(review2.overall).toBeGreaterThanOrEqual(4);

    // Phase 6b: snapshot saves paired .html and .report.json!
    const snap = (await tools.get("page.snapshot")!.execute(
      "page.snapshot@1",
      { slug: "sales", title: "Продажи по регионам", kind: "dashboard", skillsUsed: ["page-analytics"], sources: ["inbox/sales.csv"] },
      ctx,
    )) as { status: string; artifact: { path: string; sha256: string; electron: string }; report: { path: string } };

    expect(snap.status).toBe("passed");
    expect(snap.artifact.electron).toBe("45.7.0");
    const savedHtml = savedSpaceArtifacts.get("sales.html")!.content;
    expect(createHash("sha256").update(savedHtml).digest("hex")).toBe(snap.artifact.sha256);
    const savedReport = JSON.parse(savedSpaceArtifacts.get("sales.report.json")!.content) as Record<string, unknown>;
    expect(Object.keys(savedReport)).toEqual(["manifest", "build", "checks", "behave", "visual"]);
    expect((savedReport.manifest as { iterations: number; electron: string }).iterations).toBe(2);
    expect((savedReport.manifest as { electron: string }).electron).toBe("45.7.0");

    // Verify durable page.progress phases published in order.
    const phases = published.map((e) => (e as { phase?: string }).phase);
    expect(phases).toEqual(expect.arrayContaining(["plan", "generate", "check", "behavior", "visual", "snapshot"]));
  }, 120_000);
});
