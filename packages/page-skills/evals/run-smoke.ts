#!/usr/bin/env node
/**
 * Golden eval smoke runner across all 7 platform skills against real headless Electron 45.7.0
 * (`@megabrain/page-sandbox`) in air-gap mode (zero external network).
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SANDBOX_DIST = path.resolve(HERE, "../../page-sandbox/dist");

const GOLDEN_APPS: Record<string, string> = {
  "report-incident-redacted": `
import { Callout, CodeBlock, Footer, KpiCard, ProgressBar, Report, Section, StatusPill } from "./kit";

export default function App() {
  return (
    <Report
      title="Разбор инцидента платёжного шлюза #INC-402"
      subtitle="Кратковременный рост 502 при ротации ключей внешнего шлюза"
      badge={<StatusPill status="done" label="Решён" />}
      toc={[{ id: "tldr", label: "TL;DR" }, { id: "root-cause", label: "Первопричина" }, { id: "actions", label: "Действия" }]}
      tocVariant="bar"
    >
      <div className="pk-grid-3">
        <KpiCard label="Длительность" value="38 мин" status={{ kind: "warning", label: "SEV-2" }} />
        <KpiCard label="Затронуто запросов" value="4.2%" delta="-100% после отката" trend="down" />
        <KpiCard label="Потери транзакций" value="0" status={{ kind: "passed", label: "Нет" }} />
      </div>
      <Section id="tldr" title="TL;DR">
        <Callout variant="info" title="Итог разбора">
          Ошибочный таймаут пула соединений после ротации секретов привёл к деградации 4.2% запросов; откат занял 6 минут.
        </Callout>
      </Section>
      <Section id="root-cause" title="Первопричина и очищенный фрагмент лога">
        <CodeBlock
          language="bash"
          caption="Фрагмент журнала (секреты отредактированы)"
          code={"2026-05-14T10:12:04Z WARN auth header=Bearer <REDACTED:TOKEN>\\n2026-05-14T10:12:05Z ERROR db=postgres://pay:<REDACTED>@db.internal:5432/payments timeout"}
        />
      </Section>
      <Section id="actions" title="План корректирующих действий">
        <ProgressBar value={75} label="Выполнение корректирующих мер (3 из 4)" tone="success" />
        <div className="flex flex-wrap gap-2">
          <StatusPill status="done" label="Автопроверка конфига в CI" />
          <StatusPill status="in_progress" label="Канареечная ротация ключей" />
        </div>
      </Section>
      <Footer updatedAt="2026-05-15" sources={["inbox/inc-402-timeline.csv", "docs/postmortem-template.md"]} />
    </Report>
  );
}
`,

  "presentation-architecture-16x9": `
import { Slide, SlideDeck } from "./kit";

export default function App() {
  return (
    <SlideDeck title="Платформа генерации страниц Megabrain" footer="Техревью Q2 2026">
      <Slide variant="title" title="Конструктор страниц" subtitle="6-фазный цикл в air-gap песочнице Electron 45.7.0" notes="Представьте цель презентации за 30 секунд." />
      <Slide title="Почему не плоский Markdown" notes="Сравните читаемость длинных отчётов и интерактивных дашбордов.">
        <ul className="space-y-4">
          <li>Длинные отчёты теряют структуру и визуальную иерархию</li>
          <li>Нет интерактивных фильтров, графиков и живых весов</li>
          <li>Нет автоматической проверки вёрстки и контраста</li>
        </ul>
      </Slide>
      <Slide variant="section" title="6 фаз и жёсткие шлюзы" subtitle="analyze → plan → generate → behavior → check → visual → snapshot" notes="Подчеркните, что шлюзы нельзя обойти без force: true." />
      <Slide variant="closing" title="Три ключевых вывода" subtitle="Единый HTML ≤ 10 МБ • Electron 45.7.0 • Нулевой доступ в интернет" notes="Перейдите к вопросам аудитории." />
    </SlideDeck>
  );
}
`,

  "analytics-sales-dashboard": `
import { useMemo, useState } from "react";
import { Chart, Dashboard, DataTable, FilterBar, Footer, KpiCard, StatusPill } from "./kit";

const DATA = [
  { region: "EU", revenue: 420, failureRate: 0.8, status: "ok" },
  { region: "APAC", revenue: 315, failureRate: 1.4, status: "ok" },
  { region: "NA", revenue: 510, failureRate: 0.6, status: "ok" },
  { region: "LATAM", revenue: 185, failureRate: 3.1, status: "at_risk" },
];

export default function App() {
  const [search, setSearch] = useState("");
  const rows = useMemo(() => DATA.filter((r) => r.region.toLowerCase().includes(search.toLowerCase())), [search]);
  const totalRev = rows.reduce((s, r) => s + r.revenue, 0);

  return (
    <Dashboard
      title="Аналитика продаж и отказов платежей Q2 2026"
      subtitle="Региональный срез с живыми фильтрами"
      datasetDisclosure="Встроена агрегированная выборка (4 региона из 1240 исходных транзакций, секреты очищены)."
    >
      <div className="pk-grid-3">
        <KpiCard label="Выручка выборки" value={\`\${totalRev} млн ₽\`} delta="+14%" trend="up" />
        <KpiCard label="Регионов" value={rows.length} status={{ kind: "on_track", label: "Активно" }} />
        <KpiCard label="Макс. доля отказов" value="3.1%" status={{ kind: "at_risk", label: "LATAM" }} />
      </div>
      <FilterBar search={search} onSearchChange={setSearch} activeCount={search ? 1 : 0} onReset={() => setSearch("")} />
      <Chart
        title="Выручка по регионам (млн ₽)"
        height={280}
        option={{
          xAxis: { type: "category", data: rows.map((r) => r.region), name: "Регион" },
          yAxis: { type: "value", name: "млн ₽" },
          series: [{ type: "bar", data: rows.map((r) => r.revenue), itemStyle: { color: "#1d4ed8" } }],
        }}
      />
      <DataTable
        caption="Региональные показатели"
        rows={rows}
        totalRows={1240}
        columns={[
          { key: "region", label: "Регион" },
          { key: "revenue", label: "Выручка (млн ₽)", align: "right" },
          { key: "failureRate", label: "Отказы (%)", align: "right" },
          {
            key: "status",
            label: "Статус",
            render: (v) => <StatusPill status={v === "ok" ? "ok" : "at_risk"} label={v === "ok" ? "Норма" : "Риск"} />,
          },
        ]}
      />
      <Footer updatedAt="2026-05-15" sources={["inbox/payments-q2.csv"]} />
    </Dashboard>
  );
}
`,

  "diagrams-request-flow-svg": `
import { Callout, DiagramNode, Footer, Legend, Report, Section } from "./kit";

export default function App() {
  return (
    <Report title="Архитектура контура page-builder" subtitle="Разделение очередей system, sandbox и llm без доступа в интернет">
      <Section id="topology" title="Схема взаимодействия компонентов">
        <svg viewBox="0 0 940 240" className="block h-auto w-full rounded-xl border border-slate-200 bg-white">
          <DiagramNode x={20} y={60} width={180} height={110} title="Parent Agent" subtitle="harness / Space" badge="system" tone="neutral" />
          <DiagramNode x={260} y={60} width={200} height={110} title="page-builder" subtitle="Temporal AgentWorkflow" badge="farm" tone="accent" />
          <DiagramNode x={520} y={20} width={180} height={90} title="Page Sandbox" subtitle="Electron 45.7.0" badge="air-gap" tone="success" />
          <DiagramNode x={740} y={120} width={180} height={90} title="VLM Review" subtitle="tools-llm + S3" badge="gate" tone="warning" />
          <path d="M200 115 L260 115" stroke="#0f172a" strokeWidth={1.75} fill="none" />
          <rect x={205} y={100} width={50} height={18} rx={3} fill="#ffffff" />
          <text x={230} y={113} textAnchor="middle" fontSize="11" fill="#334155">create</text>
          <path d="M460 85 L520 65" stroke="#15803d" strokeWidth={1.75} fill="none" />
          <path d="M460 140 L740 165" stroke="#a16207" strokeWidth={1.75} strokeDasharray="6 4" fill="none" />
        </svg>
        <Legend
          items={[
            { label: "Синхронный вызов", color: "#0f172a", kind: "solid-line" },
            { label: "Асинхронное ревью через S3", color: "#a16207", kind: "dashed-line" },
            { label: "Air-gap песочница", color: "#15803d", kind: "swatch" },
          ]}
        />
        <Callout variant="info" title="Граница доверия">
          Песочница не имеет LLM-ключей и внешней сети; вердикт визуального ревью записывается доверенным воркером tools-llm.
        </Callout>
      </Section>
      <Footer updatedAt="2026-05-15" sources={["openspec/changes/generic-page-agent/design.md"]} />
    </Report>
  );
}
`,

  "timeline-q2-q3-roadmap": `
import { Footer, Legend, Report, Section, Timeline } from "./kit";

export default function App() {
  return (
    <Report title="Дорожная карта платформы Q2–Q3 2026" subtitle="Ключевые этапы запуска конструктора страниц">
      <Section id="roadmap" title="План по командам">
        <Legend
          items={[
            { label: "Готово", color: "#15803d", kind: "swatch" },
            { label: "В работе", color: "#1d4ed8", kind: "swatch" },
            { label: "Риск", color: "#a16207", kind: "swatch" },
            { label: "Запланировано", color: "#475569", kind: "swatch" },
          ]}
        />
        <Timeline
          columns={["Апр", "Май", "Июн", "Июл", "Авг", "Сен"]}
          todayColumn={1}
          lanes={[
            { id: "core", label: "Core Runtime", owner: "Platform" },
            { id: "sbx", label: "Page Sandbox", owner: "Runtime" },
            { id: "client", label: "Desktop Client", owner: "UI" },
          ]}
          items={[
            { id: "t1", laneId: "core", title: "Контракты и Space 10 МБ", start: 0, span: 2, status: "done", statusLabel: "Готово", periodLabel: "Апр–Май", detail: "Увеличен bodyLimit и добавлен page.progress." },
            { id: "t2", laneId: "sbx", title: "Electron 45.7.0 + Page Kit", start: 1, span: 2, status: "in_progress", statusLabel: "В работе", periodLabel: "Май–Июн", dependsOn: ["t1"], detail: "17 компонентов, behave и жёсткие шлюзы." },
            { id: "t3", laneId: "client", title: "Split-view предпросмотр 60%", start: 2, span: 2, status: "at_risk", statusLabel: "Риск", periodLabel: "Июн–Июл", dependsOn: ["t2"], detail: "Правая панель 60% без модальных окон." },
            { id: "t4", laneId: "core", title: "Пул тёплых песочниц (Этап 2)", start: 4, span: 2, status: "planned", statusLabel: "План", periodLabel: "Авг–Сен" },
          ]}
          milestones={[{ column: 2, label: "Beta Stage 1", dateLabel: "30 Июн" }, { column: 5, label: "GA Stage 2", dateLabel: "30 Сен" }]}
        />
      </Section>
      <Footer updatedAt="2026-05-15" sources={["docs/concept/megabrain2-concept.md"]} />
    </Report>
  );
}
`,

  "comparison-feature-flags-matrix": `
import { Callout, Footer, Report, Section, WeightedMatrix } from "./kit";

export default function App() {
  return (
    <Report title="Сравнение систем feature flags (on-prem)" subtitle="Оценка кандидатов для закрытого air-gap контура">
      <Section id="matrix" title="Взвешенная матрица выбора">
        <WeightedMatrix
          criteria={[
            { id: "onprem", label: "On-prem / Air-gap", weight: 0.45, description: "Простота автономного развёртывания" },
            { id: "dx", label: "DX и SDK", weight: 0.3, description: "Качество TypeScript/Python SDK" },
            { id: "cost", label: "Стоимость владения", weight: 0.25, description: "Лицензирование и эксплуатация" },
          ]}
          hardRequirements={[{ id: "airgap", label: "Работа без интернета" }]}
          candidates={[
            {
              id: "unleash",
              name: "Unleash",
              summary: "Open-source self-hosted на Postgres",
              hardRequirements: { airgap: true },
              scores: {
                onprem: { score: 9, rationale: "Штатный Docker/Helm без внешних зависимостей" },
                dx: { score: 8, rationale: "Зрелые SDK для Node и Python" },
                cost: { score: 9, rationale: "Apache-2.0 ядро без обязательной подписки" },
              },
            },
            {
              id: "flagsmith",
              name: "Flagsmith",
              summary: "Self-hosted с богатым UI",
              hardRequirements: { airgap: true },
              scores: {
                onprem: { score: 8, rationale: "Хороший on-prem, чуть тяжелее стек" },
                dx: { score: 9, rationale: "Удобные сегменты и понятные SDK" },
                cost: { score: 7, rationale: "Часть enterprise-функций в платной лицензии" },
              },
            },
            {
              id: "launchdarkly",
              name: "LaunchDarkly",
              summary: "Облачный лидер рынка",
              hardRequirements: { airgap: false },
              scores: {
                onprem: { score: 2, rationale: "Требует облачной контрольной плоскости" },
                dx: { score: 10, rationale: "Эталонный DX и экосистема" },
                cost: { score: 4, rationale: "Высокая подписка на сиденье" },
              },
            },
          ]}
        />
        <Callout variant="info" title="Проверка чувствительности">
          Unleash сохраняет лидерство при весе On-prem ≥ 25%; Flagsmith выходит вперёд, если поднять вес DX выше 60%.
        </Callout>
      </Section>
      <Footer updatedAt="2026-05-15" sources={["docs/rfc-feature-flags.md"]} />
    </Report>
  );
}
`,

  "spec-offline-sync-rfc": `
import { Callout, CodeBlock, Footer, ProgressBar, Report, Section, StatusPill } from "./kit";

export default function App() {
  return (
    <Report
      title="RFC-042: Протокол однофайловых HTML-артефактов"
      subtitle="Контракт доставки, проверок и хранения автономных страниц в Space"
      badge={<StatusPill status="in_progress" label="На ревью" />}
      toc={[
        { id: "context", label: "Контекст" },
        { id: "contract", label: "Контракт" },
        { id: "questions", label: "Открытые вопросы" },
      ]}
      tocVariant="bar"
    >
      <Section id="context" title="Контекст и границы">
        <p className="text-sm text-slate-700">
          Каждый HTML-артефакт собирается в единый самодостаточный файл размером не более 10 МБ и сохраняется рядом с отчётом проверки качества.
        </p>
        <ProgressBar value={90} label="Готовность спецификации" />
      </Section>
      <Section id="contract" title="Контракт метаданных">
        <CodeBlock
          language="ts"
          caption="ArtifactPageMeta (megabrain.v1)"
          code={"export interface ArtifactPageMeta {\\n  sha256: string;\\n  status: 'passed' | 'passed_with_warnings' | 'best_effort';\\n  electron: '45.7.0';\\n  reportPath?: string;\\n}"}
        />
      </Section>
      <Section id="questions" title="Открытые вопросы и Out of Scope">
        <Callout variant="warning" title="Открытый вопрос: TTL скриншотов в S3">
          По умолчанию предлагается S3 lifecycle rule на 7 дней для промежуточных скриншотов сессий.
        </Callout>
        <p className="text-sm text-slate-700">
          Вне рамок Этапа 1: двусторонний мост отправки обратно в агента и серверный экспорт PDF/PPTX.
        </p>
      </Section>
      <Footer updatedAt="2026-05-15" sources={["openspec/changes/generic-page-agent/proposal.md"]} />
    </Report>
  );
}
`,
};

async function main() {
  const { startHeadlessSandbox } = await import(path.join(SANDBOX_DIST, "test-harness.js"));
  const { MAX_BUNDLE_BYTES, SANDBOX_ELECTRON_VERSION } = await import(path.join(SANDBOX_DIST, "index.js"));
  const prompts = JSON.parse(fs.readFileSync(path.join(HERE, "prompts.json"), "utf8")) as {
    cases: { id: string; skill: string; kind: string; title: string; behave: unknown[] }[];
  };

  console.log(`Running ${prompts.cases.length} golden eval smoke cases in headless Electron ${SANDBOX_ELECTRON_VERSION}...`);
  const sbx = await startHeadlessSandbox();
  const failures: string[] = [];

  try {
    const health = await sbx.client.health();
    if (health.electron !== SANDBOX_ELECTRON_VERSION) {
      throw new Error(`expected Electron ${SANDBOX_ELECTRON_VERSION}, got ${health.electron}`);
    }

    for (const c of prompts.cases) {
      const code = GOLDEN_APPS[c.id];
      if (!code) {
        failures.push(`${c.id}: missing golden App fixture`);
        continue;
      }
      const t0 = Date.now();
      await sbx.client.writeFiles({ reset: true, files: { "src/App.tsx": code } });
      const build = await sbx.client.build();
      if (!build.ok || !build.hash || (build.bytes ?? 0) > MAX_BUNDLE_BYTES) {
        failures.push(`${c.id}: build failed (${build.code ?? build.log})`);
        continue;
      }
      if (build.typeErrors.length > 0) {
        failures.push(`${c.id}: type errors: ${build.typeErrors.join("; ")}`);
        continue;
      }
      const check = await sbx.client.check({ kind: c.kind });
      if (!check.pass || !check.print.pass) {
        const errs = [
          ...check.staticIssues.map((i: { rule: string; detail: string }) => `${i.rule}: ${i.detail}`),
          ...check.print.issues.map((i: { rule: string; detail: string }) => `print/${i.rule}: ${i.detail}`),
          ...check.results.flatMap((r: { viewport: string; issues: { severity: string; rule: string; detail: string }[]; axe: { id: string; impact: string }[] }) => [
            ...r.issues.filter((i) => i.severity === "error").map((i) => `${r.viewport}/${i.rule}: ${i.detail}`),
            ...r.axe.filter((a) => a.impact === "critical" || (a.id === "color-contrast" && a.impact === "serious")).map((a) => `${r.viewport}/axe:${a.id}`),
          ]),
        ];
        failures.push(`${c.id}: check failed — ${errs.join(" | ")}`);
        continue;
      }
      const behave = await sbx.client.behave({ kind: c.kind, scenarios: c.behave });
      if (!behave.pass) {
        const bErrs = behave.scenarios
          .filter((s: { pass: boolean }) => !s.pass)
          .map((s: { name: string; error?: string }) => `${s.name}: ${s.error}`);
        failures.push(`${c.id}: behave failed — ${bErrs.join(" | ")}`);
        continue;
      }
      await sbx.client.recordReviewGate({
        buildHash: build.hash,
        overall: 4.7,
        minScore: 4,
        scores: { hierarchy: 5, alignment: 5, spacing: 4, typography: 5, color: 5, dataViz: 4, consistency: 5, density: 4 },
        kindChecksPassed: true,
        briefSatisfied: true,
        decision: "accept",
        model: "eval-smoke/trusted",
      });
      const snap = await sbx.client.snapshot({ kind: c.kind });
      const kb = Math.round((build.bytes ?? 0) / 1024);
      console.log(`  PASS  ${c.skill.padEnd(18)} ${c.id.padEnd(32)} ${kb} KB  status=${snap.status}  ${Date.now() - t0}ms`);
    }
  } finally {
    await sbx.stop();
  }

  if (failures.length > 0) {
    console.error("\nGolden eval smoke FAILED:");
    for (const f of failures) console.error(`  - ${f}`);
    process.exit(1);
  }
  console.log(`\nOK: all ${prompts.cases.length}/7 golden eval smoke cases passed in headless Electron ${SANDBOX_ELECTRON_VERSION}!`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
