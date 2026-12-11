import { Footer, Report, Section } from "./kit";

export default function App() {
  return (
    <Report title="Megabrain Page Template" subtitle="Готовый шаблон страницы Page Kit">
      <Section id="overview" title="Обзор">
        <p className="text-slate-700">Шаблон готов к сборке автономной HTML-страницы.</p>
      </Section>
      <Footer updatedAt="2026-05-15" />
    </Report>
  );
}
