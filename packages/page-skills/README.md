# `@megabrain/page-skills`

Платформенный пакет навыков, единого блока фундамента и системных инструкций для агента `page-builder` («Конструктор страниц»). Адаптирован из `f-labs-io/agent-html-skills` (MIT, Fiverr Labs — см. [THIRD_PARTY_NOTICES](./THIRD_PARTY_NOTICES)) под стек **React 19 + Tailwind CSS 4 + Megabrain Page Kit + однофайловый HTML (air-gap)** без Claude-Code-специфичных механизмов, внешних CDN/шрифтов, `localStorage` и серверной отправки.

## Семь платформенных скиллов

| Скилл | `kind` | Назначение | Ключевые компоненты Page Kit |
|---|---|---|---|
| `page-report` | `report` | Исследовательские отчёты, концептуальные обзоры, разборы инцидентов, еженедельные статусы, decision memos | `Report`, `StickyTOC`, `Section`, `Callout`, `KpiCard`, `CodeBlock`, `StatusPill`, `ProgressBar`, `Footer` |
| `page-presentation` | `presentation` | Интерактивные презентации 16:9 (`1920×1080`, body `≥ 24px`), навигация с клавиатуры (`←`/`→`/`Space`/`f`/`n`/`Esc`), печать 1 слайд/страница | `SlideDeck`, `Slide`, `CodeBlock`, `Chart`, `DiagramNode`, `KpiCard`, `ProgressBar` |
| `page-analytics` | `dashboard` | Аналитические дашборды и исследователи CSV/XLSX/JSON с живыми фильтрами, ECharts SVG и раскрытием усечения («Показано N из M») | `Dashboard`, `KpiCard`, `FilterBar`, `Chart`, `DataTable`, `StatusPill`, `Legend`, `Footer` |
| `page-diagrams` | `diagram` | Технические и архитектурные inline SVG-диаграммы (`<foreignObject>`, padding `≥ 8px`, зазор `≥ 40px`, подложка под подписями рёбер) | `Report`, `Section`, `DiagramNode`, `Legend`, `Callout`, `StatusPill`, `Footer` |
| `page-timeline` | `timeline` | Дорожные карты, планы спринтов, хронологии релизов и инцидентов с линией «Сегодня» и вертикальным коллапсом `< 700px` | `Report`, `FilterBar`, `Timeline`, `StatusPill`, `Legend`, `Callout`, `ProgressBar`, `Footer` |
| `page-comparison` | `comparison` | Взвешенные матрицы сравнения с локальными ползунками весов (автонормализация до `1.0`), жёсткими pass/fail-требованиями и живым вердиктом | `Report`, `WeightedMatrix`, `StatusPill`, `Callout`, `ProgressBar`, `Footer` |
| `page-spec` | `spec` | Технические спецификации, RFC, дизайн-доки и планы реализации со sticky TOC, `scroll-margin-top` и выделенными открытыми вопросами | `Report`, `StickyTOC`, `Section`, `Callout`, `DiagramNode`, `CodeBlock`, `DataTable`, `StatusPill`, `ProgressBar`, `Footer` |

## Справочник 17 компонентов Page Kit (`packages/page-sandbox/template/src/kit/`)

1. **`Report`** — основной каркас документа с заголовком, подзаголовком, метаданными и адаптивной шириной.
2. **`Section`** — логический раздел с `id` и автоматическим `scroll-margin-top` под sticky-шапку.
3. **`StickyTOC`** — оглавление со ссылками на `#section-id`, сворачиваемое на экранах `< 700px`.
4. **`Callout`** — акцентная плашка (`info`, `warning`, `danger`, `success`) для TL;DR, рисков и открытых вопросов.
5. **`SlideDeck` / `Slide`** — презентационный контейнер 16:9 с шорткатами (`ArrowLeft`, `ArrowRight`, `Space`, `f`, `n`, `Escape`), счётчиком и `@media print` 1 слайд/страница.
6. **`Dashboard`** — каркас аналитической панели с раскрытием охвата датасета и сворачиванием сетки `< 700px`.
7. **`KpiCard`** — карточка ключевой метрики с дельтой, направлением и опциональным статусом.
8. **`Chart`** — обёртка над Apache ECharts со строгим векторным рендерером `{ renderer: "svg" }` и авторесайзом.
9. **`DataTable` / `FilterBar`** — сортируемая таблица с поиском/фасетными фильтрами, раскрытием строки и обязательным индикатором усечения («Показано N из M»).
10. **`StatusPill`** — бейдж статуса (`[data-status]`), всегда комбинирующий цвет с формой/иконкой и текстовой меткой.
11. **`Legend`** — легенда цветов, линий и фигур для диаграмм, графиков и дорожных карт.
12. **`Footer`** — подвал пересматриваемого документа с валидным `<time datetime="...">` и списком источников.
13. **`DiagramNode`** — SVG-узел (`<g>` + `<rect>` + `<foreignObject>`) с честным переносом длинных подписей и внутренним отступом `≥ 10px`.
14. **`Timeline`** — многодорожечная временная ось с линией «Сегодня», вехами и вертикальным коллапсом карточек `< 700px`.
15. **`WeightedMatrix`** — интерактивная матрица критериев × кандидатов с локальными ползунками весов (нормализация к `1.0`), pass/fail-фильтром и живым вердиктом.
16. **`CodeBlock`** — семантический `<pre><code>` с детерминированной build-time/локальной подсветкой синтаксиса без сетевых запросов.
17. **`ProgressBar`** — строго блочный индикатор прогресса с подписью и доступными ARIA-атрибутами.

## Контроль дрифта и синхронизация

Общий блок фундамента хранится в [blocks/foundation.md](./blocks/foundation.md) и вставляется между маркерами `<!-- block:foundation -->` … `<!-- /block:foundation -->` во все 7 скиллов:

```bash
pnpm --filter @megabrain/page-skills run sync:write   # синхронизировать блоки и версии
pnpm --filter @megabrain/page-skills run sync:check   # проверка дрифта (подключена в корневой pnpm lint)
pnpm --filter @megabrain/page-skills run eval:smoke   # прогон 7 golden-кейсов через Electron 45.7.0
```
