import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MAX_BUNDLE_BYTES, SANDBOX_ELECTRON_VERSION } from "./index.js";
import { startHeadlessSandbox } from "./test-harness.js";

describe("page-sandbox: Регрессионный набор фикстур (svg-text-fit, anchor-scroll-margin, progress-block, secrets, hang, deck-fit, 17 Page Kit)", () => {
  let sbx: Awaited<ReturnType<typeof startHeadlessSandbox>>;

  beforeAll(async () => {
    sbx = await startHeadlessSandbox();
  }, 45_000);

  afterAll(async () => {
    await sbx?.stop();
  }, 20_000);

  it("page-sandbox: svg-text-fit ловит переполнение <text> и пропускает DiagramNode (<foreignObject>)", async () => {
    const badSvg = `
import { Footer, Report, Section } from "./kit";
export default function App() {
  return (
    <Report title="Bad SVG">
      <Section id="diag" title="Диаграмма">
        <svg viewBox="0 0 300 120" className="w-full max-w-md h-auto block">
          <g transform="translate(20, 20)">
            <rect width="80" height="44" rx="8" fill="#fff" stroke="#0f172a" />
            <text x="40" y="28" textAnchor="middle" fontSize="14" fill="#0f172a">Authentication and Authorization Service</text>
          </g>
        </svg>
      </Section>
      <Footer updatedAt="2026-05-15" />
    </Report>
  );
}
`;
    await sbx.client.writeFiles({ reset: true, files: { "src/App.tsx": badSvg } });
    await sbx.client.build();
    const badCheck = await sbx.client.check({ kind: "diagram", viewports: [{ name: "desktop", width: 1440, height: 900 }] });
    expect(badCheck.pass).toBe(false);
    expect(badCheck.results[0]?.issues.some((i) => i.rule === "svg-text-fit")).toBe(true);

    const goodSvg = `
import { DiagramNode, Footer, Legend, Report, Section } from "./kit";
export default function App() {
  return (
    <Report title="SVG Text Fit Demo" subtitle="Адаптировано из agent-html-skills/examples/svg-text-fit-demo.html">
      <Section id="flow" title="Поток запросов">
        <svg viewBox="0 0 860 220" className="w-full h-auto block rounded-xl border border-slate-200 bg-white">
          <DiagramNode x={30} y={70} width={140} height={80} title="Client" subtitle="Desktop app" tone="neutral" />
          <DiagramNode x={240} y={50} width={240} height={120} title="API Gateway" subtitle="Authentication & Authorization Service" tone="accent" />
          <DiagramNode x={550} y={50} width={240} height={120} title="User Service" subtitle="Profile read/write & lifecycle" tone="success" />
          <path d="M170 110 L240 110" stroke="#0f172a" strokeWidth={1.5} fill="none" />
          <rect x={180} y={96} width={50} height={20} rx={3} fill="#ffffff" />
          <text x={205} y={110} textAnchor="middle" fontSize="11" fill="#334155">HTTPS</text>
          <path d="M480 110 L550 110" stroke="#0f172a" strokeWidth={1.5} fill="none" />
          <rect x={486} y={96} width={58} height={20} rx={3} fill="#ffffff" />
          <text x={515} y={110} textAnchor="middle" fontSize="11" fill="#334155">RPC+JWT</text>
        </svg>
        <Legend items={[{ label: "Синхронный вызов", color: "#0f172a", kind: "solid-line" }]} />
      </Section>
      <Footer updatedAt="2026-05-15" />
    </Report>
  );
}
`;
    await sbx.client.writeFiles({ reset: true, files: { "src/App.tsx": goodSvg } });
    await sbx.client.build();
    const goodCheck = await sbx.client.check({ kind: "diagram" });
    expect(goodCheck.pass).toBe(true);
  }, 90_000);

  it("page-sandbox: anchor-scroll-margin, progress-block и secrets-grep", async () => {
    const badAnchorsAndProgress = `
export default function App() {
  const leaked = "AKIAIOSFODNN7EXAMPLE";
  return (
    <div className="bg-white text-slate-900">
      <header className="sticky top-0 z-20 h-16 w-full bg-white border-b border-slate-200 px-6 flex items-center gap-4">
        <a href="#sec1" className="text-blue-800 underline">Раздел 1</a>
      </header>
      <main className="p-6">
        <section id="sec1">
          <h1 className="text-2xl font-bold">Раздел 1</h1>
          <span role="progressbar" aria-valuenow={40} aria-valuemin={0} aria-valuemax={100} className="inline">40%</span>
          <p className="text-sm text-slate-700">Ключ: {leaked}</p>
        </section>
      </main>
    </div>
  );
}
`;
    await sbx.client.writeFiles({ reset: true, files: { "src/App.tsx": badAnchorsAndProgress } });
    await sbx.client.build();
    const badCheck = await sbx.client.check({ kind: "spec", viewports: [{ name: "desktop", width: 1440, height: 900 }] });
    expect(badCheck.pass).toBe(false);
    expect(badCheck.staticIssues.some((i) => i.rule === "secrets-grep")).toBe(true);
    // The required matrix starts with mobile. Footer checks only run on desktop.
    const desktop = badCheck.results.find((r) => r.viewport === "desktop");
    const domRules = new Set(desktop?.issues.map((i) => i.rule) ?? []);
    expect(domRules.has("anchor-scroll-margin")).toBe(true);
    expect(domRules.has("progress-block")).toBe(true);
    expect(domRules.has("footer-updated")).toBe(true);

    const fixedApp = `
import { Footer, ProgressBar, Report, Section } from "./kit";
export default function App() {
  const safePlaceholder = "<REDACTED:AWS_KEY>";
  return (
    <Report title="Спецификация API" toc={[{ id: "sec1", label: "Раздел 1" }]} tocVariant="bar">
      <Section id="sec1" title="Раздел 1">
        <ProgressBar value={65} label="Готовность этапа" />
        <p className="text-sm text-slate-700">Очищенный ключ: {safePlaceholder}</p>
      </Section>
      <Footer updatedAt="2026-05-15" />
    </Report>
  );
}
`;
    await sbx.client.writeFiles({ reset: true, files: { "src/App.tsx": fixedApp } });
    await sbx.client.build();
    const goodCheck = await sbx.client.check({ kind: "spec" });
    expect(goodCheck.pass).toBe(true);
    expect(goodCheck.staticIssues).toEqual([]);
  }, 90_000);

  it("page-sandbox: Остановка зависшей страницы сторожем event loop (window.__sandboxTick) и восстановление сессии", async () => {
    const loopApp = `
export default function App() {
  for (;;) {
    (globalThis as Record<string, number>).__spin = ((globalThis as Record<string, number>).__spin ?? 0) + 1;
  }
}
`;
    await sbx.client.writeFiles({ reset: true, files: { "src/App.tsx": loopApp } });
    const b1 = await sbx.client.build();
    expect(b1.ok).toBe(true);
    const hangCheck = await sbx.client.check({
      viewports: [
        { name: "mobile", width: 375, height: 812, mobile: true },
        { name: "desktop", width: 1440, height: 900, mobile: false },
      ],
    });
    expect(hangCheck.pass).toBe(false);
    expect(hangCheck.results[0]?.pass).toBe(false);
    expect(hangCheck.results[0]?.fatal).toBeTruthy();
    expect(hangCheck.results[1]?.skipped).toBeTruthy();

    // Sandbox remains healthy for subsequent builds.
    const h = await sbx.client.health();
    expect(h.ok).toBe(true);
    expect(h.electron).toBe(SANDBOX_ELECTRON_VERSION);
  }, 60_000);

  it("page-sandbox: 16:9 deck-fit (кегль >= 24px при 1920x1080), print-layout и клавиатурная навигация behave", async () => {
    const tinyDeck = `
import { Slide, SlideDeck } from "./kit";
export default function App() {
  return (
    <SlideDeck title="Мелкий шрифт">
      <Slide title="Слайд 1">
        <p className="text-xs">Слишком мелкий текст на слайде 1920x1080</p>
      </Slide>
    </SlideDeck>
  );
}
`;
    await sbx.client.writeFiles({ reset: true, files: { "src/App.tsx": tinyDeck } });
    await sbx.client.build();
    const tinyCheck = await sbx.client.check({ kind: "presentation" });
    expect(tinyCheck.pass).toBe(false);
    expect(tinyCheck.results[0]?.issues.some((i) => i.rule === "deck-fit")).toBe(true);

    const goodDeck = `
import { Slide, SlideDeck } from "./kit";
export default function App() {
  return (
    <SlideDeck title="Архитектура Megabrain" footer="Q2 2026">
      <Slide variant="title" title="Конструктор страниц" subtitle="Автономные HTML-артефакты в Electron 45.7.0" notes="Приветствие и контекст." />
      <Slide title="Ключевые преимущества" notes="Расскажите о 6 фазах качества.">
        <ul className="space-y-4">
          <li>Однофайловая сборка без внешней сети</li>
          <li>Детерминированные проверки и axe-core WCAG AA</li>
          <li>Визуальное ревью и жёсткие шлюзы качества</li>
        </ul>
      </Slide>
    </SlideDeck>
  );
}
`;
    await sbx.client.writeFiles({ reset: true, files: { "src/App.tsx": goodDeck } });
    await sbx.client.build();
    const deckCheck = await sbx.client.check({ kind: "presentation" });
    expect(deckCheck.pass).toBe(true);
    expect(deckCheck.print.pass).toBe(true);

    const deckBehave = await sbx.client.behave({
      kind: "presentation",
      scenarios: [
        {
          name: "keyboard-navigation-and-notes",
          steps: [
            { action: "assert", selector: "[data-deck-counter]", expect: { textContains: "1 / 2" } },
            { action: "press", key: "ArrowRight", checkpoint: true },
            { action: "assert", selector: "[data-deck-counter]", expect: { textContains: "2 / 2" } },
            { action: "press", key: "n", checkpoint: true },
            { action: "assert", selector: "[data-deck-notes-panel]", expect: { visible: true, textContains: "6 фазах" } },
            { action: "press", key: "ArrowLeft" },
            { action: "assert", selector: "[data-deck-counter]", expect: { textContains: "1 / 2" } },
          ],
        },
      ],
    });
    expect(deckBehave.pass).toBe(true);
  }, 90_000);

  it("page-skills-pack: Сборка и проверка всех 17 компонентов Page Kit с бюджетом <= 10 МБ", async () => {
    const kitchenSink = `
import { useState } from "react";
import {
  Callout,
  Chart,
  CodeBlock,
  Dashboard,
  DataTable,
  DiagramNode,
  FilterBar,
  Footer,
  KpiCard,
  Legend,
  ProgressBar,
  Report,
  Section,
  Slide,
  SlideDeck,
  StatusPill,
  StickyTOC,
  Timeline,
  WeightedMatrix,
} from "./kit";

const ALL_ROWS = [
  { id: "1", service: "Gateway", latency: 18, status: "ok" },
  { id: "2", service: "Space", latency: 32, status: "ok" },
  { id: "3", service: "Sandbox", latency: 140, status: "at_risk" },
];

export default function App() {
  const [search, setSearch] = useState("");
  const [mode, setMode] = useState<"main" | "deck">("main");
  const filtered = ALL_ROWS.filter((r) => r.service.toLowerCase().includes(search.toLowerCase()));

  if (mode === "deck") {
    return (
      <SlideDeck title="Демо-слайд">
        <Slide variant="title" title="Все компоненты" subtitle="Page Kit" />
      </SlideDeck>
    );
  }

  return (
    <Dashboard title="Витрина 17 компонентов Page Kit" subtitle="Проверка сборки, бюджета размера и доступности">
      <div className="pk-grid-3">
        <KpiCard label="Задержка p95" value="140 мс" delta="-12%" trend="down" status={{ kind: "on_track", label: "В норме" }} />
        <KpiCard label="Компонентов" value={17} hint="Page Kit v1" />
        <KpiCard label="Бюджет" value="< 10 МБ" status={{ kind: "passed", label: "OK" }} />
      </div>

      <StickyTOC variant="bar" items={[{ id: "charts", label: "График" }, { id: "table", label: "Таблица" }, { id: "matrix", label: "Матрица" }]} />

      <Report title="Секции витрины">
        <Callout variant="info" title="Единый бандл">
          Все 17 компонентов Page Kit собираются в один автономный HTML-файл без внешних запросов.
        </Callout>

        <Section id="charts" title="График ECharts SVG и диаграмма">
          <Chart
            title="Задержка по сервисам (мс)"
            height={260}
            option={{
              xAxis: { type: "category", data: ["Gateway", "Space", "Sandbox"], name: "Сервис" },
              yAxis: { type: "value", name: "мс" },
              series: [{ type: "bar", data: [18, 32, 140], itemStyle: { color: "#1d4ed8" } }],
            }}
          />
          <svg viewBox="0 0 560 140" className="w-full h-auto block rounded-xl border border-slate-200 bg-white">
            <DiagramNode x={20} y={20} width={220} height={100} title="AgentWorkflow" subtitle="Temporal farm run" tone="accent" />
            <DiagramNode x={310} y={20} width={220} height={100} title="Page Sandbox" subtitle="Electron 45.7.0 air-gap" tone="success" />
            <path d="M240 70 L310 70" stroke="#0f172a" strokeWidth={1.5} fill="none" />
          </svg>
          <Legend items={[{ label: "Синхронный запрос", color: "#0f172a", kind: "solid-line" }, { label: "Активен", color: "#15803d", kind: "circle" }]} />
        </Section>

        <Section id="table" title="Фильтры, таблица, код и дорожная карта">
          <FilterBar search={search} onSearchChange={setSearch} activeCount={search ? 1 : 0} onReset={() => setSearch("")} />
          <DataTable
            columns={[
              { key: "service", label: "Сервис" },
              { key: "latency", label: "p95 (мс)", align: "right" },
              { key: "status", label: "Статус", render: (v) => <StatusPill status={v === "ok" ? "ok" : "at_risk"} label={String(v)} /> },
            ]}
            rows={filtered}
            totalRows={250}
          />
          <ProgressBar value={82} label="Покрытие проверок" />
          <CodeBlock language="ts" caption="Пример контракта" code={"export const engine = 'Electron 45.7.0';\\nexport const maxBytes = 10_485_760;"} />
          <Timeline
            columns={["Q1", "Q2", "Q3"]}
            todayColumn={1}
            lanes={[{ id: "core", label: "Платформа", owner: "Core" }]}
            items={[
              { id: "i1", laneId: "core", title: "Песочница Electron", start: 0, span: 2, status: "done", statusLabel: "Готово", periodLabel: "Q1–Q2" },
              { id: "i2", laneId: "core", title: "VLM-ревью", start: 1, span: 2, status: "in_progress", statusLabel: "В работе", periodLabel: "Q2–Q3" },
            ]}
          />
        </Section>

        <Section id="matrix" title="Взвешенная матрица">
          <WeightedMatrix
            criteria={[
              { id: "perf", label: "Скорость", weight: 0.6 },
              { id: "dx", label: "Удобство", weight: 0.4 },
            ]}
            candidates={[
              {
                id: "a",
                name: "Вариант A",
                scores: { perf: { score: 9, rationale: "Быстрый рендер" }, dx: { score: 7, rationale: "Простой API" } },
              },
              {
                id: "b",
                name: "Вариант B",
                scores: { perf: { score: 6, rationale: "Средняя скорость" }, dx: { score: 9, rationale: "Богатые типы" } },
              },
            ]}
          />
          <button
            type="button"
            data-testid="switch-deck"
            onClick={() => setMode("deck")}
            className="cursor-pointer rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-800"
          >
            Режим презентации
          </button>
        </Section>

        <Footer updatedAt="2026-05-15" sources={["Page Kit showcase"]} />
      </Report>
    </Dashboard>
  );
}
`;
    await sbx.client.writeFiles({ reset: true, files: { "src/App.tsx": kitchenSink } });
    const build = await sbx.client.build();
    expect(build.ok).toBe(true);
    expect(build.typeErrors).toEqual([]);
    expect(build.bytes).toBeGreaterThan(100_000);
    expect(build.bytes).toBeLessThanOrEqual(MAX_BUNDLE_BYTES);

    const check = await sbx.client.check({ kind: "dashboard" });
    expect(check.pass).toBe(true);
    expect(check.staticIssues).toEqual([]);
    expect(check.print.pass).toBe(true);

    const behave = await sbx.client.behave({
      kind: "dashboard",
      scenarios: [
        {
          name: "filter-and-matrix-recompute",
          steps: [
            { action: "type", selector: 'input[type="search"]', text: "Space", checkpoint: true },
            { action: "assert", selector: "[data-truncation-notice]", expect: { textContains: "Показано 1 из 250" } },
            { action: "click", selector: '[data-score-cell="a:perf"]', checkpoint: true },
            { action: "assert", selector: "[data-matrix-rationale]", expect: { visible: true, textContains: "Быстрый рендер" } },
          ],
        },
      ],
    });
    expect(behave.pass).toBe(true);
  }, 120_000);
});
