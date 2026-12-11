# Proposal

## Why

Пользователи и доменные агенты megabrain2 сейчас возвращают сложные результаты (исследования, презентации, дашборды, архитектурные схемы, дорожные карты, матрицы сравнения, спецификации) в виде плоского Markdown, который плохо читается при объёме больше одного экрана и не проходит визуальную или поведенческую проверку. Платформе нужен первый встроенный системный агент (`page-builder`, «Конструктор страниц»), который через 6-фазный цикл в изолированной air-gap песочнице на том же движке Electron (`45.7.0`), что и десктоп-клиент, собирает, интерактивно тестирует, детерминированно и визуально проверяет и сохраняет единую самодостаточную HTML-страницу как артефакт Space (концепт 11.5, 11.5.1, 12; `features/smart-sandbox/ARCHITECTURE.md`).

## What Changes

- **Новый пакет `@megabrain/page-sandbox` (`packages/page-sandbox/`) и очередь воркеров `sandbox` (`tools-sandbox`):**
  - Изолированная headless-песочница на базе прототипа `features/smart-sandbox` с закреплённой версией Electron `45.7.0`, запечённым стеком (React 19, Tailwind CSS 4, Page Kit, Apache ECharts SVG, subset Inter woff2, axe-core), однофайловой сборкой Vite (`≤ 10 МБ`, ноль внешних сетевых запросов) и контейнеризацией gVisor (`--network none`, `--read-only`, air-gap).
  - Конечный автомат жёстких шлюзов на стороне песочницы и инструментов: `page.build` ограничивает число итераций (`maxIterations` 1..8, по умолчанию 5); `page.snapshot` отклоняет публикацию (`GATE_NOT_MET` / 409), пока для одного и того же `buildHash` не пройдены `page.check`, `page.behave` (обязателен при интерактивных контролах или `kind ∈ {presentation, dashboard, comparison}`) и `page.review` (`overall >= 4`, минимум по каждому критерию `>= 3`), с обходом только по `force: true` (`best_effort`).
  - Расширенный набор детерминированных проверок (`page.check`) для адаптивных экранов (375×812, 699×900 / 768×1024, 1440×900; 1920×1080 для презентаций) и `media=print`, а также исполнитель агентских сценариев взаимодействия (`page.behave`) со свежей загрузкой на каждый сценарий и повторным прогоном проверок.
- **Системный агент `page-builder`, инструменты `page.*` и VLM-ревью (`packages/contracts/`, `packages/activities/`, `packages/workflows/`, `packages/worker/`, `packages/cortex-stub/`):**
  - Оркестрация 6-фазного цикла (`analyze → plan → generate → behavior → check → visual → snapshot`) в существующем Temporal `AgentWorkflow` (режим фермы, дочерний запуск) поверх `AiSdkModelPort` — без LangGraph (заменяет §3.5 `features/smart-sandbox/ARCHITECTURE.md`).
  - Единый инструмент делегирования `registry:page.create@1` (очередь `system`), запускающий дочерний `AgentWorkflow` агента `page-builder`, выдающий и гасящий Space-гранты на входные данные/артефакты, транслирующий отмену и возвращающий канонический результат (`status`, `artifact`, `report`, `iterations`, `summary`, `childRunId`).
  - Низкоуровневые инструменты `systemOnly: true`: `page.write_files@1`, `page.load_data@1`, `page.build@1`, `page.behave@1`, `page.check@1`, `page.snapshot@1` (очередь `sandbox`) и `page.review@1` (очередь `llm`, использующий существующий vision-резолвер как `image.analyze` и 8-критериальную рубрику качества).
  - Сохранение артефактов через Space API (`POST /v1/artifacts`): `artifacts/{agent}/{run}/{slug}.html` (`text/html`, ≤ 10 МБ), `{slug}.report.json` (проверки, поведение, ревью, манифест) и артефакт плана `plan.json`.
  - Расширение контракта протокола `megabrain.v1`: событие потока `page.progress`, публикуемое в родительский `streamKey`, и опциональное поле `page` в `tool.finished.artifact`; расширение `ToolRegistration` (`queue: "sandbox"`, `systemOnly?: boolean`) и фикстур `@megabrain/cortex-stub`.
- **Платформенный пакет скиллов и дизайн-система Page Kit (`packages/page-sandbox/template/src/kit/`, `packages/page-skills/`):**
  - 7 адаптированных скиллов из `f-labs-io/agent-html-skills` (MIT, с атрибуцией в `THIRD_PARTY_NOTICES`): `page-report`, `page-presentation`, `page-analytics`, `page-diagrams`, `page-timeline`, `page-comparison`, `page-spec`, с единым источником общего блока фундамента и CI-проверкой дрифта; все Claude-Code-специфичные механизмы вырезаны.
  - Встроенный набор компонентов Page Kit (`Report`, `Section`, `StickyTOC`, `Callout`, `SlideDeck`/`Slide`, `Dashboard`, `KpiCard`, `Chart`, `DataTable`/`FilterBar`, `StatusPill`, `Legend`, `Footer`, `DiagramNode`, `Timeline`, `WeightedMatrix`, `CodeBlock`, `ProgressBar`).
- **Документация:** добавление раздела «Генерация страниц (`page-builder`)» в `docs/concept/megabrain2-concept.md` (§11.5.1, чтобы не нарушать существующие ссылки на §11.6–§11.9), обновление `docs/tools.md`, `docs/protocol.md` и `docs/contracts/cortex.md`.

### Что отложено на следующие этапы

- **Этап 2+ (двусторонний Submit и интерактивные скиллы с возвратом в агента):** preload-мост `megabrain.submit` и скиллы с обратной отправкой (`testing-checklist`, `throwaway-editor`, `mind-map`, `brainstorm-grid`, `interactive-playground`, submit-режим `comparison-matrix`).
- **Брендинг и темы организаций:** настраиваемые корпоративные палитры, логотипы и шрифты per-org (на этом этапе используется только встроенная дизайн-система Page Kit).
- **Экспорт и расширенная доставка:** серверный экспорт в PDF/PPTX, прогрессивный стрим промежуточных снапшотов в клиент во время генерации, многостраничные сайты, галерея шаблонов и совместное редактирование страниц.
- **Живые внешние данные и эксплуатация в масштабе:** доступ генерируемой страницы к живым внешним API, автоскейлинг пула тёплых песочниц и нагрузочное тестирование под высокой конкурентностью, настраиваемые администратором пороги VLM-ревью.
- **Узко-разработческие скиллы:** `code-review`, `erd-explorer`, `design-tokens`.
- **Вне репозитория `megabrain-core`:** сидирование и автоподключение `registry:page.create@1` и спеки `page-builder` в реальном `megabrain-cortex` (в core обновляются потребительские схемы и `@megabrain/cortex-stub`), а также split-view предпросмотр `text/html` в `megabrain-client` на закреплённом Electron `45.7.0`.

## Capabilities

### New Capabilities

- `page-sandbox`: изолированная headless-песочница на Electron `45.7.0` (очередь `tools-sandbox`), однофайловая сборка Vite, загрузчик данных `page.load_data`, исполнитель сценариев взаимодействия `page.behave`, детерминированные проверки вёрстки/доступности/печати/безопасности `page.check` и конечный автомат жёстких шлюзов с лимитом итераций и публикацией снапшота `page.snapshot`.
- `page-generation`: системный агент `page-builder` на базе Temporal `AgentWorkflow`, инструмент делегирования `registry:page.create@1` (очередь `system`), VLM-ревью `registry:page.review@1` (очередь `llm`), модель полномочий `systemOnly`, сохранение артефактов `.html` / `.report.json` / `plan.json` в Space, а также события протокола `page.progress` и расширение `tool.finished.artifact.page`.
- `page-skills-pack`: пакет из 7 платформенных скиллов генерации страниц (`page-report`, `page-presentation`, `page-analytics`, `page-diagrams`, `page-timeline`, `page-comparison`, `page-spec`) с атрибуцией MIT, единым блоком фундамента и проверкой дрифта, а также запечённая дизайн-система Page Kit.

### Modified Capabilities

<!-- `openspec list --specs` пуст (предыдущие changes ещё не заархивированы); все новые требования фиксируются в трёх новых capabilities без конфликтов с `stage-1-runtime-skeleton` и `collaborative-spaces`. -->

## Impact

- **Новые пакеты:** `packages/page-sandbox` (`@megabrain/page-sandbox`, контейнерный образ и сервис песочницы с запечённым Page Kit и шаблоном Vite singlefile), `packages/page-skills` (`@megabrain/page-skills`, 7 скиллов, блок `foundation`, скрипт синхронизации/проверки дрифта, `THIRD_PARTY_NOTICES`, бандл инструкций `page-builder`).
- **Затронутые пакеты:**
  - `@megabrain/contracts`: `tool-classes.ts` (очередь `sandbox`, `page.*`), `protocol.ts` (`PageProgress`, `ToolFinished.artifact.page`), `cortex.ts` (`ToolRegistration` с `"sandbox"` и `systemOnly`, схема `AgentOrigin`/`AgentKind` при необходимости), `space.ts` (лимит `SaveArtifactRequest.content` до 10 MiB для однофайлового HTML).
  - `@megabrain/space`: увеличение Fastify `bodyLimit` (до 16 MiB) для приёма JSON-обёрнутого HTML-артефакта ≤ 10 МБ без 413.
  - `@megabrain/workflows`: `agent/dispatch.ts` (`QUEUE_ACTIVITY_OPTIONS.sandbox`, таймаут-переопределение для `page.create`), `agent/types.ts` и `agent/agent-workflow.ts` (извлечение `artifact` + `artifact.page` из результата `page.create`, поддержка тихого дочернего запуска без дублирования `taskResultSignal` и контекста `spaceId`/`threadId`/`streamKey` в `executeTool`).
  - `@megabrain/activities`: `run/catalog.ts` (дескрипторы `page.*`), `tools/builtin/page-*.ts` (обработчики `page.create`, `page.write_files`, `page.load_data`, `page.build`, `page.behave`, `page.check`, `page.review`, `page.snapshot`, менеджер сессий песочницы в Redis/S3).
  - `@megabrain/worker`: `runtime.ts` и `config.ts` (очередь `tools-sandbox`, регистрация `page.*`, настройки песочницы `MB_SANDBOX_*`, проброс `resolveVisionModels` в `page.review`).
  - `@megabrain/cortex-stub`: `fixtures/stub.json`, `permissions.ts`, `server.ts` (системный агент `page-builder`, `systemOnly`-инструменты `page.*`, правило `narrowToParent` для делегирования через `page.create@1`).
- **Внешние зависимости:** `electron@45.7.0` (синхронизирована с `megabrain-client`), `echarts` (SVG-рендерер), `vite-plugin-singlefile` (или эквивалентный встроенный inline-плагин Vite), `shiki`/`prism` для build-time подсветки `CodeBlock`, `@fontsource-variable/inter`, `axe-core`.
- **Обратная совместимость:** существующие агенты, личный harness и общие Spaces продолжают работать без изменений; новые поля `tool.finished.artifact.page` и `ToolRegistration.systemOnly` опциональны; событие `page.progress` добавляется в `StreamEvent` аддитивно.
