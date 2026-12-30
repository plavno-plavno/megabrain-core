import fs from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  MAX_BUNDLE_BYTES,
  SANDBOX_ELECTRON_VERSION,
  SandboxApiError,
  SandboxHttpClient,
} from "./index.js";
import { startHeadlessSandbox, type RunningSandbox } from "./test-harness.js";

describe("page-sandbox: Интеграция с headless Electron 45.7.0 (сборка, check, behave, шлюзы)", () => {
  let sbx: RunningSandbox;

  beforeAll(async () => {
    sbx = await startHeadlessSandbox();
  }, 45_000);

  afterAll(async () => {
    await sbx?.stop();
  }, 20_000);

  it("page-sandbox: Фиксация версии движка в /health и манифесте (Electron 45.7.0)", async () => {
    const h = await sbx.client.health();
    expect(h.ok).toBe(true);
    expect(h.electron).toBe(SANDBOX_ELECTRON_VERSION);
    expect(h.chromium.length).toBeGreaterThan(2);
    expect(h.maxIterations).toBe(8);
  });

  it("page-sandbox: Белый список путей и неизменяемый шаблон проекта + sandbox-import-guard", async () => {
    const forbidden = ["../etc/passwd", "vite.config.ts", "index.html", "src/main.tsx", "src/kit/Chart.tsx"];
    for (const bad of forbidden) {
      await expect(sbx.client.writeFiles({ files: { [bad]: "hack" } })).rejects.toMatchObject({ status: 400 });
    }

    // Rollup sandbox-import-guard blocks escaping src/ via relative imports.
    await sbx.client.writeFiles({
      reset: true,
      files: {
        "src/App.tsx": 'import pkg from "../../package.json"; export default function App() { return <pre>{JSON.stringify(pkg)}</pre>; }',
      },
    });
    const escapeBuild = await sbx.client.build();
    expect(escapeBuild.ok).toBe(false);
    expect(escapeBuild.log).toContain("sandbox-import-guard");
  }, 45_000);

  it("page-sandbox: Обнаружение дефектов вёрстки, контраста, консоли и размеченные скриншоты", async () => {
    const brokenApp = `
import { useEffect } from "react";
export default function App() {
  useEffect(() => { console.error("failed to load rates"); }, []);
  return (
    <main className="font-sans p-4 bg-white">
      <h1 className="text-3xl font-semibold text-slate-900">Вклад «Надёжный»</h1>
      <table><caption id="hidden-caption" className="sr-only">Описание таблицы</caption>
        <tbody><tr><td>Данные</td></tr></tbody>
      </table>
      <p id="clipped-label" className="sr-only" style={{position:"static", width:40, height:16, clip:"auto", overflow:"hidden"}}>Visible clipped label</p>
      <section className="w-[600px] mt-4 rounded-xl bg-slate-100 p-4">
        <p className="text-slate-700">Ставка до 18% годовых</p>
      </section>
      <div className="h-6 overflow-hidden mt-4 w-48 text-slate-700">
        Досрочное расторжение договора возможно с сохранением процентов по ставке до востребования
      </div>
      <div className="mt-6 h-24 rounded-lg bg-blue-100 p-3">Сумма</div>
      <div className="-mt-12 h-24 rounded-lg bg-amber-100 p-3">Срок</div>
      <img src="./missing-logo.png" alt="Логотип" className="mt-4 h-10 w-10" />
      <p className="mt-2 text-[9px] text-slate-300">Не является публичной офертой</p>
    </main>
  );
}
`;
    await sbx.client.writeFiles({ reset: true, files: { "src/App.tsx": brokenApp } });
    const build = await sbx.client.build();
    expect(build.ok).toBe(true);
    expect(build.files).toEqual(["/index.html"]);
    expect(build.bytes).toBeLessThanOrEqual(MAX_BUNDLE_BYTES);

    const check = await sbx.client.check({ kind: "report" });
    expect(check.pass).toBe(false);
    const mobile = check.results.find((r) => r.viewport === "mobile");
    expect(mobile?.pass).toBe(false);
    const rules = new Set(mobile?.issues.map((i) => i.rule) ?? []);
    expect(rules.has("page-horizontal-overflow")).toBe(true);
    expect(rules.has("off-viewport")).toBe(true);
    expect(rules.has("text-clipped")).toBe(true);
    expect(mobile?.issues.some(i => i.selector === "#hidden-caption")).toBe(false);
    expect(mobile?.issues.some(i => i.selector === "#clipped-label" && i.rule === "text-clipped")).toBe(true);
    expect(rules.has("overlap")).toBe(true);
    expect(rules.has("image-broken")).toBe(true);
    expect(mobile?.consoleErrors.some((c) => c.message.includes("failed to load rates"))).toBe(true);
    expect(mobile?.axe.some((v) => v.id === "color-contrast" && v.impact === "serious")).toBe(true);
    expect(mobile?.annotated).toBeTruthy();
    await expect(fs.stat(mobile!.annotated!)).resolves.toBeDefined();

    // Snapshot without force fails with 409 GATE_NOT_MET.
    await expect(sbx.client.snapshot({ kind: "report" })).rejects.toMatchObject({
      status: 409,
      code: "GATE_NOT_MET",
    });
  }, 90_000);

  it("page-sandbox: Полный успешный цикл build -> check -> behave (свежая сессия) -> trusted review -> snapshot + лимит итераций", async () => {
    const interactiveApp = `
import { useState } from "react";
import { Footer, Report, Section, StatusPill } from "./kit";

export default function App() {
  const [count, setCount] = useState(0);
  const [tooltip, setTooltip] = useState(false);
  const [tab, setTab] = useState<"summary" | "details">("summary");
  return (
    <Report title="Сводка показателей" subtitle="Проверка интерактивности и шлюзов">
      <Section id="main" title="Основные данные" badge={<StatusPill status="on_track" label="В норме" />}>
        <div className="flex flex-wrap items-center gap-3">
          <button
            type="button"
            data-testid="inc"
            onClick={() => setCount((c) => c + 1)}
            className="cursor-pointer rounded-lg bg-blue-700 px-3 py-2 text-sm font-semibold text-white"
          >
            Увеличить счётчик
          </button>
          <span data-testid="count" className="text-sm font-semibold text-slate-900">Счётчик: {count}</span>
          <button
            type="button"
            data-testid="tab-details"
            onClick={() => setTab("details")}
            className="cursor-pointer rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm font-medium text-slate-900"
          >
            Подробности
          </button>
        </div>
        <svg width="140" height="140" aria-label="Продажи" role="img">
          <circle id="arc" cx="70" cy="70" r="50" fill="none" stroke="#1d4ed8" strokeWidth="20" strokeDasharray="80 500"
            onClick={() => setCount(1)} onMouseEnter={() => setTooltip(true)} onMouseLeave={() => setTooltip(false)} />
        </svg>
        {tooltip && <p role="tooltip" className="text-sm text-slate-900">Продажи 125</p>}
        {tab === "details" ? (
          <p data-testid="details-panel" className="text-sm text-slate-700">Открыта вкладка подробностей без переполнения.</p>
        ) : (
          <p data-testid="summary-panel" className="text-sm text-slate-700">Краткая сводка по текущему периоду.</p>
        )}
      </Section>
      <Footer updatedAt="2026-05-15" sources={["inbox/metrics.csv"]} />
    </Report>
  );
}
`;
    await sbx.client.writeFiles({ reset: true, maxIterations: 2, files: { "src/App.tsx": interactiveApp } });
    const build = await sbx.client.build();
    expect(build.ok).toBe(true);
    expect(build.iterations).toBe(1);
    expect(build.typeErrors).toEqual([]);

    const check = await sbx.client.check({ kind: "report" });
    expect(check.pass).toBe(true);
    expect(check.errors).toBe(0);
    expect(check.interactiveControls).toBeGreaterThanOrEqual(2);
    expect(check.print.pass).toBe(true);

    // Scenario 2 MUST start from fresh state (count === 0)!
    const behave = await sbx.client.behave({
      kind: "report",
      scenarios: [
        {
          name: "increment-and-switch-tab",
          steps: [
            { action: "click", selector: '[data-testid="inc"]' },
            { action: "assert", selector: '[data-testid="count"]', expect: { textContains: "Счётчик: 1" } },
            { action: "click", selector: '[data-testid="tab-details"]', checkpoint: true },
            { action: "assert", selector: '[data-testid="details-panel"]', expect: { visible: true, textContains: "подробностей" } },
          ],
        },
        {
          name: "fresh-session-isolation",
          steps: [
            { action: "assert", selector: '[data-testid="count"]', expect: { textContains: "Счётчик: 0" } },
            { action: "assert", selector: '[data-testid="summary-panel"]', expect: { visible: true } },
          ],
        },
        {
          name: "hover-arc-outside-centre",
          steps: [
            { action: "assert", selector: '[role="tooltip"]', expect: { hidden: true } },
            { action: "hover", selector: "#arc" },
            { action: "assert", selector: '[role="tooltip"]', expect: { visible: true, textContains: "125" } },
            { action: "click", selector: "#arc" },
            { action: "assert", selector: '[data-testid="count"]', expect: { textContains: "Счётчик: 1" } },
            { action: "hover", selector: '[data-testid="inc"]' },
            { action: "assert", selector: '[role="tooltip"]', expect: { hidden: true } },
          ],
        },
      ],
    });
    expect(behave.pass).toBe(true);
    expect(behave.scenarios).toHaveLength(3);
    expect(behave.scenarios[2]?.hoverProof).toMatchObject({ hoverStep: 1, assertStep: 2 });
    expect(behave.scenarios.every((s) => s.pass)).toBe(true);

    // Snapshot still blocked because trusted review verdict is missing.
    await expect(sbx.client.snapshot({ kind: "report" })).rejects.toMatchObject({
      status: 409,
      code: "GATE_NOT_MET",
    });

    // Unauthorized review gate call must fail with 401.
    const untrustedClient = new SandboxHttpClient({
      mode: "uds",
      socketPath: path.join(sbx.workDir, "api.sock"),
      reviewToken: "wrong-token",
    });
    await expect(
      untrustedClient.recordReviewGate({
        buildHash: build.hash!,
        overall: 5,
        minScore: 5,
        scores: { hierarchy: 5 },
        kindChecksPassed: true,
        decision: "accept", briefSatisfied: true,
      }),
    ).rejects.toBeInstanceOf(SandboxApiError);

    // Trusted review gate passes -> snapshot succeeds!
    await sbx.client.recordReviewGate({
      buildHash: build.hash!,
      overall: 4.6,
      minScore: 4,
      scores: { hierarchy: 5, alignment: 5, spacing: 4, typography: 5, color: 5, dataViz: 4, consistency: 5, density: 4 },
      kindChecksPassed: true,
      decision: "accept", briefSatisfied: true,
      model: "test/vlm",
    });

    const snap = await sbx.client.snapshot({ kind: "report" });
    expect(snap.ok).toBe(true);
    expect(snap.gates.runtime).toBe(true);
    expect(snap.status).toBe("passed");
    expect(snap.electron).toBe(SANDBOX_ELECTRON_VERSION);
    expect(snap.sha256).toMatch(/^[0-9a-f]{64}$/);
    const html = await fs.readFile(snap.htmlPath, "utf8");
    expect(html).toContain("<!doctype html>");

    // Iteration 2 (new content -> new buildHash invalidates gates) allowed, iteration 3 rejected with MAX_ITERATIONS_EXCEEDED!
    await sbx.client.writeFiles({
      files: { "src/App.tsx": interactiveApp + `
if (window.innerWidth === 832) {
  setTimeout(() => { throw new Error("late startup error"); }, 350);
}` },
    });
    const build2 = await sbx.client.build();
    expect(build2.ok).toBe(true);
    expect(build2.iterations).toBe(2);
    expect(build2.hash).not.toBe(build.hash);
    await expect(sbx.client.build()).rejects.toMatchObject({
      status: 409,
      code: "MAX_ITERATIONS_EXCEEDED",
    });

    await expect(sbx.client.writeFiles({ files: { "src/App.tsx": "broken" } }))
      .rejects.toMatchObject({ code: "MAX_ITERATIONS_EXCEEDED" });
    expect((await sbx.client.health()).lastBuild).toBe(build2.hash);
    // Without force, build2 is rejected because check/behave/review were for build1.
    await expect(sbx.client.snapshot({ kind: "report" })).rejects.toMatchObject({
      status: 409,
      code: "GATE_NOT_MET",
    });

    await expect(sbx.client.snapshot({ force: true, kind: "report" })).rejects.toMatchObject({ code: "GATE_NOT_MET" });
    expect((await sbx.client.check({ kind: "report" })).pass).toBe(true);
    const click = { action: "click", selector: '[data-testid="inc"]' } as const;
    await expect(sbx.client.behave({ scenarios: [{ name: "no-assertion", steps: [click] }] }))
      .rejects.toMatchObject({ code: "INVALID_SCENARIO" });
    const rerun = await sbx.client.behave({ kind: "report", scenarios: [{
      name: "increment",
      steps: [click, { action: "assert", selector: '[data-testid="count"]', expect: { textContains: "Счётчик: 1" } }],
    }] });
    expect(rerun.pass).toBe(true);
    await sbx.client.recordReviewGate({
      buildHash: build2.hash!, overall: 5, minScore: 5, scores: { hierarchy: 5 },
      kindChecksPassed: true, decision: "accept", briefSatisfied: true,
    });
    // A delayed exception at the final preview width must block publication even with a positive verdict.
    await expect(sbx.client.snapshot({ kind: "report", force: true })).rejects.toMatchObject({ code: "RUNTIME_ERROR" });
    await expect(sbx.client.snapshot({ kind: "report" })).rejects.toMatchObject({ code: "NO_BUILD" });
  }, 120_000);

  it("targets chart coordinates and restores a checked version after a broken final edit without reusing gates", async () => {
    const source = `
import { useState } from "react";
import { Report, Section, Footer } from "./kit";
export default function App() {
  const [label, setLabel] = useState("Total");
  return <Report title="Продажи"><Section id="main" title="Доли продаж">
    <svg id="donut" width="200" height="200" role="img" aria-label="Доли"
      onClick={e => setLabel(e.clientX - e.currentTarget.getBoundingClientRect().left > 140 ? "85,8%" : "11,2%")}>
      <circle cx="100" cy="100" r="80" fill="none" stroke="#222" strokeWidth="20" />
    </svg><p id="center">{label}</p>
  </Section><Footer updatedAt="2026-05-15" /></Report>;
}`;
    await sbx.client.writeFiles({ reset: true, maxIterations: 2, files: { "src/App.tsx": source } });
    const build = await sbx.client.build();
    expect(build.typeErrors).toEqual([]);
    const check = await sbx.client.check({ kind: "report" });
    expect(check.pass, JSON.stringify(check.results.map(r => r.issues))).toBe(true);
    await sbx.client.writeFiles({ files: { "src/App.tsx": source + "\nconst broken: number = 'x';" } });
    const failed = await sbx.client.build();
    expect(failed.typeErrors.length).toBeGreaterThan(0);
    expect(failed.thumbnail).toBeUndefined();
    await expect(sbx.client.restore("unknown")).rejects.toMatchObject({ status: 409 });
    expect(build.thumbnail).toMatch(/^data:image\/jpeg;base64,/);
    expect(await sbx.client.restore(build.hash!)).toMatchObject({ hash: build.hash, iterations: 2, thumbnail: build.thumbnail });
    expect((await sbx.client.health()).gates).toEqual({});
    expect(await fs.readFile(path.join(sbx.workDir, "app/src/App.tsx"), "utf8")).toBe(source);
    const invalid = await sbx.client.behave({ scenarios: [{ name: "bad point", steps: [
      { action: "click", selector: "#donut", position: { x: 250, y: 100 } },
      { action: "assert", selector: "#center", expect: { textContains: "11,2%" } },
    ] }] });
    expect(invalid.scenarios[0]?.error).toContain("outside");
    const valid = await sbx.client.behave({ scenarios: [{ name: "switch sectors", steps: [
      { action: "click", selector: "#donut", position: { x: 180, y: 100 } },
      { action: "assert", selector: "#center", expect: { textContains: "85,8%" } },
      { action: "click", selector: "#donut", offsetX: 20, offsetY: 100 },
      { action: "assert", selector: "#center", expect: { textContains: "11,2%" } },
    ] }] });
    expect(valid.pass, JSON.stringify(valid.scenarios)).toBe(true);
    expect((await sbx.client.health()).iterations).toBe(2);
  }, 90_000);
});
