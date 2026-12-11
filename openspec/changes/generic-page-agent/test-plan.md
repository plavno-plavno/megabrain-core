# Test Plan

Стратегия проверки и условия приёмки change `generic-page-agent` в `megabrain-core`. Каждый сценарий спецификаций `page-sandbox`, `page-generation` и `page-skills-pack` подтверждается автотестом или явно отнесён к закрытому перечню ручных проверок.

## Уровни тестов

| Обозн. | Уровень | Что проверяет | Инструменты и стенд | Когда запускается |
|---|---|---|---|---|
| М | Модульный | Схемы и логика без внешних сервисов: `routeTool`, статические правила (`doc-shell`, `net-none`, `secrets-grep`, `no-dangerous-html`, `no-local-storage`), `sync-skills.mjs --check`, парсинг VLM-ответов и расчёт порога `page.review`, обработчики `page.*` с моками, `narrowToParent` в `cortex-stub` | Vitest `--project unit` (`packages/contracts`, `packages/page-skills`, `packages/page-sandbox`, `packages/activities`, `packages/cortex-stub`, `packages/worker`) | Каждый коммит |
| К | Контрактный | Zod-схемы `protocol.ts` (`PageProgress`, `ToolFinished.artifact.page`), `cortex.ts` (`ToolRegistration` с `"sandbox"` и `systemOnly`), `space.ts` (`SaveArtifactRequest` 10 MiB), `tool-classes.ts`, соответствие `docs/protocol.md` и `AgentSpec.skills` | Vitest (`packages/contracts`, `packages/gateway/src/protocol-doc.int.test.ts`) | Каждый коммит |
| W | Тест workflow | 6-фазный цикл `page-builder` в `AgentWorkflow`, `delegated.silent`, проброс `spaceId`/`threadId`/`streamKey`, извлечение `tool.finished.artifact.page` из `page.create@1`, отмена и совместимость истории `replay.test.ts` | Vitest + `@temporalio/testing` (`TestWorkflowEnvironment.createTimeSkipping`, `packages/workflows`) | Каждый коммит |
| И | Интеграционный | Реальный headless Electron `45.7.0` (`@megabrain/page-sandbox` в `unshare -n`), сборка Page Kit и singlefile ≤ 10 МБ, все правила `page.check` и фикстуры `agent-html-skills`, `page.behave`, шлюзы `GATE_NOT_MET` / `MAX_ITERATIONS_EXCEEDED`, сохранение 10 МБ HTML в `@megabrain/space`, сквозной прогон в `packages/worker` с `cortex-stub`, Temporal, Redis, MinIO и `ScriptedLanguageModel` | Vitest `--project integration` + локальный стенд (`pnpm stand:up`) + локальный headless Electron `45.7.0` | CI на PR и перед слиянием |
| E | Регрессионный / Eval | Набор golden-промптов и регрессионных фикстур из `f-labs-io/agent-html-skills` (7 скиллов, `svg-text-fit`, sticky-header anchor jump, блочный `ProgressBar`, редакция секретов, 16:9 презентация и печать) против реальной песочницы | Vitest / eval-харнес (`packages/page-skills/evals/`, `packages/page-sandbox`) | CI на PR (smoke) и перед релизом (full с живой LLM/VLM) |
| Э | Сквозной | Полный сценарий генерации и отображения HTML-страницы через все три приложения (`megabrain-client` split-view ↔ `megabrain-core` ↔ `megabrain-cortex` с реальной LLM и VLM) | Общий стенд трёх приложений + air-gap Docker/gVisor стенд | Перед приёмкой change |

Правило именования автотестов: `<capability>: <название сценария>` (например, `page-sandbox: Отказ при непройденной или устаревшей проверке`).

## Исполнители

- Автотесты уровней М, К, W, И и E пишут и поддерживают разработчики `megabrain-core` в рамках соответствующих групп задач `tasks.md`.
- Сборку и проверку air-gap контейнера в gVisor (`runsc-sandbox`, `--network none`) и сквозные прогоны уровня Э выполняют совместно инженеры платформы, `megabrain-cortex` и `megabrain-client`.
- Приёмку change подписывает технический руководитель после зелёных `pnpm check`, `pnpm test:int`, `eval:smoke` и закрытия ручных проверок.

## Матрица трассировки

### page-sandbox

| Требование | Сценариев | Уровень | Задачи |
|---|---|---|---|
| Изолированная air-gap среда и закреплённая версия Electron | 3 | М, И, Э | 3.1, 3.5 |
| Белый список путей и неизменяемый шаблон проекта | 3 | М, И | 3.1, 3.5 |
| Загрузка входных данных в сессию песочницы | 3 | М, И | 4.2, 5.1 |
| Однофайловая сборка и жёсткий лимит итераций | 4 | М, И | 3.1, 3.4, 3.5 |
| Детерминированные проверки вёрстки, доступности, печати и безопасности | 4 | М, И, E | 3.2, 3.5, 5.2 |
| Исполнение интерактивных сценариев поведения (`page.behave`) | 3 | И, E | 3.3, 3.5, 5.2 |
| Конечный автомат жёстких шлюзов при публикации снапшота | 4 | М, И | 3.4, 4.2, 5.1 |
| Исполнение в выделенной очереди `sandbox` и очистка сессии | 2 | К, И | 1.3, 4.1, 4.4, 5.1 |

### page-generation

| Требование | Сценариев | Уровень | Задачи |
|---|---|---|---|
| Шестифазный цикл системного агента `page-builder` в `AgentWorkflow` | 3 | W, И, Э | 4.5, 5.1 |
| Персистенция плана страницы как артефакта запуска | 2 | W, И | 4.2, 4.5, 5.1 |
| Единый инструмент делегирования `registry:page.create@1` | 3 | М, W, И | 4.4, 4.5, 5.1 |
| Полномочия `systemOnly` и минимальные временные гранты данных | 3 | М, К, И | 1.3, 4.4, 5.1 |
| Визуальное VLM-ревью `registry:page.review@1` | 3 | М, И, Э | 4.3, 5.1 |
| Сохранение HTML-артефакта и отчёта качества в Space | 2 | К, И | 1.3, 4.2, 5.1 |
| События `page.progress` и расширение `tool.finished.artifact` в протоколе `megabrain.v1` | 3 | К, W, И | 1.3, 1.4, 4.5, 5.1 |

### page-skills-pack

| Требование | Сценариев | Уровень | Задачи |
|---|---|---|---|
| Семь адаптированных платформенных скиллов генерации страниц | 2 | М, И, E | 2.1, 2.4, 5.2 |
| Полное удаление Claude-Code-специфичных и сетевых механизмов | 1 | М | 2.2, 2.4 |
| Единый блок фундамента, контроль дрифта и атрибуция MIT | 3 | М | 2.1, 2.2, 2.4 |
| Встроенная дизайн-система Page Kit | 2 | М, И | 2.3, 2.4, 3.5 |

## Ручные проверки

| Сценарий | Почему не автотест | Как проверяется |
|---|---|---|
| Двухстадийная сборка Docker-образа `@megabrain/page-sandbox` и прогон в gVisor (`runsc-sandbox`, `--network none`, `--read-only`) | Требует хоста Linux с установленным `runsc` и правами Docker daemon, недоступными в обычном unit/int CI-раннере | Собрать образ через `docker build`, перенести в офлайн-контур (`docker save \| docker load`), запустить через `deploy/run-sandbox.sh`, проверить `GET /health` (`electron: "45.7.0"`), прогон smoke-набора и отсутствие исходящего трафика на сетевом интерфейсе хоста |
| Визуальная приёмка 7 эталонных страниц с живой LLM/VLM и открытием в split-view `megabrain-client` | Оценка композиционной эстетики человеком и кросс-репозиторная визуальная проверка рендера в реальном окне `megabrain-client` | На общем стенде трёх приложений сгенерировать по 1 странице каждого `kind` (`report`, `presentation`, `dashboard`, `diagram`, `timeline`, `comparison`, `spec`), проверить ленту `page.progress`, открыть каждый артефакт в правой 60% split-view панели клиента и сравнить рендер со скриншотом из `.report.json` |

## Сквозные сценарии

| Сценарий | Приложения | Наблюдаемый результат |
|---|---|---|
| Генерация интерактивного аналитического дашборда из личного чата с итерацией исправления | `megabrain-client` ↔ `megabrain-core` (Gateway + Harness + `page.create` + `page-builder` + `tools-sandbox` + `tools-llm` + `@megabrain/space`) ↔ `megabrain-cortex` | Пользователь прикладывает CSV и просит собрать дашборд; harness вызывает `page.create@1`; в клиент идут `page.progress` по фазам `analyze → plan → generate → behavior → check → visual → snapshot → done`; на итерации 1 `check` ловит дефект, на итерации 2 все шлюзы пройдены; в `tool.finished` приходит карточка с `artifact.page` (`status: "passed"`, `electron: "45.7.0"`), а в Space лежат `{slug}.html` (≤ 10 МБ), `{slug}.report.json` и `plan.json` |
| Доработка (`revise`) отчёта в общем Space и отмена по отзыву доступа | `megabrain-client` ↔ `megabrain-core` (`SpaceThreadWorkflow` + `page.create` + `page-builder`) ↔ `megabrain-cortex` (`mb.cortex.events`) | Участник `editor` просит доработать существующий HTML-артефакт в треде Space; `page-builder` получает временный грант в `shared:{spaceId}` без `fs.*`; при поступлении `space.member_removed` или `task.cancel` дочерний `page-builder` отменяется, гранты гасятся и песочница освобождается |
| Защита шлюзов и режим `best_effort` при исчерпании `maxIterations` | `megabrain-core` (`page-builder` + `tools-sandbox` + `tools-llm` + `@megabrain/space`) | При попытке вызвать `page.snapshot@1` без пройденного `check`/`behave`/`review` песочница возвращает `GATE_NOT_MET`; на `maxIterations + 1` сборке `page.build@1` возвращает `MAX_ITERATIONS_EXCEEDED`; вызов `page.snapshot@1 { force: true }` сохраняет артефакт со статусом `best_effort` и полным перечнем проваленных проверок в `.report.json` |

## Критерии приёмки

1. `pnpm check` (`pnpm build`, `eslint`, `redocly lint docs/api/space.openapi.json`, `sync-skills.mjs --check`, `vitest run --project unit`) завершается с кодом 0 и 0 ошибок.
2. `pnpm test:int` проходит на 100%, включая `packages/page-sandbox`, `packages/space/src/space.int.test.ts` (10 МБ HTML), `packages/gateway/src/protocol-doc.int.test.ts` и `packages/worker/src/page-generation.int.test.ts`.
3. `packages/workflows/src/replay.test.ts` проходит без нарушений детерминизма для ранее сохранённых историй `agentWorkflow`.
4. Версия Electron в `packages/page-sandbox/package.json` строго закреплена как `"45.7.0"` и совпадает с ответом `GET /health` и манифестом `.report.json`.
5. Все 7 скиллов `@megabrain/page-skills` проходят `sync-skills.mjs --check`, не содержат запрещённых Claude-Code/сетевых маркеров и сопровождаются `THIRD_PARTY_NOTICES` (MIT, Fiverr Labs).
6. Регрессионный и golden-eval smoke-набор (`eval:smoke` + фикстуры `svg-text-fit`, sticky-header anchor jump, блочный `ProgressBar`, `secrets-grep`, `hang` watchdog, 16:9 `deck-fit`, `print-layout`, бюджет размера ≤ 10 МБ) проходит на 100% в режиме без внешней сети (`unshare -n`).
7. `openspec validate generic-page-agent --strict` завершается с 0 ошибок и 0 предупреждений.

## Данные и стенды

- **Локальный стенд (`pnpm stand:up`):** Temporal, Postgres (`megabrain_space`), MinIO/S3, Redis, Redpanda + локальный headless Electron `45.7.0` (`@megabrain/page-sandbox` в режиме `process`, с изоляцией сети через `unshare -n` в Linux CI).
- **Фикстуры и заглушки:**
  - `@megabrain/cortex-stub` (`fixtures/stub.json`): добавлен системный агент `page-builder` с 7 скиллами из `@megabrain/page-skills`, все 8 инструментов `page.*` (7 из них с `systemOnly: true`), `page.create@1` в спеке `harness`;
  - `ScriptedLanguageModel` для воспроизводимого прогона 6 фаз, итераций исправления и мок-ответов VLM `page.review@1` (успех `overall >= 4 / min >= 3`, провал по одному критерию `< 3`, ошибка `vision_unavailable`);
  - регрессионные фикстуры, перенесённые и адаптированные из `features/smart-sandbox/test/` (`broken-App.tsx`, `good-App.tsx`, `loop-App.tsx`) и `f-labs-io/agent-html-skills` (`examples/svg-text-fit-demo.html`, sticky-header anchor jump без и с `scroll-margin-top`, inline vs block `ProgressBar`, набор секретов PEM/AKIA/`ghp_`/`xox`/`sk-`/`AIza`/JWT/userinfo vs `<REDACTED:KIND>`, 16:9 презентация с `< 24px` и `>= 24px`, матрица с весами);
  - 7 golden-промптов (`packages/page-skills/evals/prompts.json`) с эталонными входными данными (CSV/JSON) и поведенческими сценариями `page.behave` для каждого из 7 платформенных скиллов.
