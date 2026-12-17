# Tasks

## 1. Контракты и WS-протокол (`@megabrain/contracts`)

- [x] 1.1 Добавить `CONTEXT_QUERY_TOOL_KEY = "context.query@1"` в `packages/contracts/src/tool-classes.ts` (`PLATFORM_CONTEXT_TOOL_KEYS`, `REGISTRY_QUEUES["context.query"] = "docs"`) и реэкспорт в `cortex.ts`; расширить `packages/contracts/src/context.ts` Zod-схемами `ContextTableSchemaDocument`, `ContextQueryRequest`, `ContextQueryResponse`, `ContextDatasetRecord`, `DbCatalogEntry`, `ContextTablePreviewRequest`/`Response`, `allowedConnections?` в `ContextSearchRequest`, и `ConnectionCatalogChangedEvent` в `cortex.ts`. Проверка: unit-тесты в `packages/contracts/src/context.test.ts` и `tool-classes.test.ts` (`pnpm exec vitest run --project unit packages/contracts` + `npx tsc -b packages/contracts`).
- [x] 1.2 Добавить WS-сообщения `context.table` и `context.table.result` в `packages/contracts/src/protocol.ts`. Проверка: unit-тесты парсинга в `packages/contracts/src/context.test.ts`.

## 2. Единый табличный парсер, профилировщик и read-only движок (`@megabrain/space` + `page-tools`)

- [x] 2.1 Создать `packages/space/src/tabular.ts`: `isTabularPath`, RFC-4180 `parseCsvRows` (автоопределение `,`/`;`/`\t`, UTF-8 BOM), `parseXlsxSheets` (`exceljs`, лимиты `25 MiB` / `50` листов / `100 000` строк), `profileTabularFile` (`.derived/{path}.schema.json` + компактные `ContextBlock[]` с `modality: "table_schema"`, без нарезки ячеек в векторы) и `buildTablePreview` (до 500 строк на лист); обновить `block-extract.ts` для маршрутизации `.xlsx`/`.csv`/`.tsv`. Проверка: unit-тесты в `packages/space/src/tabular.test.ts`.
- [x] 2.2 Перевести `packages/activities/src/tools/builtin/page-tools.ts` на общий парсер CSV/XLSX из `@megabrain/space` без изменения поведения `page.load_data@1`. Проверка: `pnpm exec vitest run --project unit packages/activities/src/tools/builtin/page-tools.test.ts`.
- [x] 2.3 Создать `packages/space/src/tabular-query.ts`: `TabularQueryEngine`, строгая SQL-валидация (только одиночный `SELECT`/`WITH`, блок DDL/DML/COPY/ATTACH/READ_CSV/IO), `DuckDbTabularEngine` (изолированный `:memory:` с `enable_external_access = false`, лимитом памяти и таймаутом 5 с при наличии бинарника) и встроенный детерминированный `InProcessTabularEngine` (фильтры, `groupBy`, `count`/`sum`/`avg`/`min`/`max`, `orderBy`, `limit`/`offset`, якоря `{ kind: "table", sheet, rowStart, rowEnd }`). Проверка: unit-тесты в `packages/space/src/tabular-query.test.ts`.

## 3. Хранилище `datasets` / `db_catalog` и Space HTTP API (`@megabrain/space`)

- [x] 3.1 Создать идемпотентную миграцию `packages/space/src/migrations/context/003_datasets_and_db_catalog.sql` (`mb_context.datasets`, `mb_context.dataset_rows`, `mb_context.db_catalog_entries`, нуль cross-schema FK, `FORCE RLS` по `mb.tenant`, `GRANT` для `megabrain_context`). Проверка: компиляция (`build:sql`) и unit-проверка миграции в `packages/space/src/context-store.test.ts`.
- [x] 3.2 Расширить `ContextStore` (`PgContextStore` и `InMemoryContextStore` в `packages/space/src/context-store.ts`): CRUD и запросы `datasets`/`dataset_rows` с `ref_type = 'dataset'` в `EffectiveContextPlan`, запись/удаление/поиск `db_catalog_entries` и строгая фильтрация `source_kind = 'connection'` по `allowedConnections[]` в `search()` и `searchDbCatalog()`. Проверка: unit-тесты в `packages/space/src/context-store.test.ts`.
- [x] 3.3 Расширить `packages/space/src/server.ts` авторизованными маршрутами `/v1/context/datasets` (`GET`/`POST`), `/v1/context/datasets/:datasetId` (`GET`/`PUT`/`DELETE`), `/v1/context/datasets/:datasetId/query` (`POST`), `/v1/context/db-catalog/query` (`POST`), `/v1/context/table` (`POST`, включая расшаренные `live`/`snapshot` файлы) и извлечением `allowedConnections` из capability-токена для `/v1/context/search` и `/v1/context/db-catalog/query`. Проверка: Fastify-тесты в `packages/space/src/context-server.test.ts`.

## 4. Инструмент `context.query@1` и политика (`activities` + `workflows`)

- [x] 4.1 Реализовать `context.query@1` (`packages/activities/src/tools/context-query.ts` на очереди `docs`, поддержка `sourceType: "file" | "dataset" | "db"`, передача `allowedConnections` из токена, `untrusted: true` и `containsSharedContext`), зарегистрировать в `packages/activities/src/run/catalog.ts`, `activities.ts`, `worker/src/runtime.ts` и обновить подсказку в `prepareRun`. Проверка: unit-тесты в `packages/activities/src/tools/context-query.test.ts`.
- [x] 4.2 Обновить `packages/workflows/src/agent/agent-workflow.ts` (`summarizeToolCall` для `context.query`, выставление `untrustedContextReadInTurn` при `containsSharedContext === true` в результате `context.query@1`) и `context-citations.ts` (поддержка якорей `table`/`db`). Проверка: `pnpm exec vitest run --project unit packages/workflows`.

## 5. Ингест таблиц, автоинтроспекция каталога БД и Gateway WS (`worker` + `gateway`)

- [x] 5.1 Обновить `packages/worker/src/context-ingest.ts`: для `.xlsx`/`.csv`/`.tsv` вызывать `profileTabularFile`, сохранять `.derived/{path}.schema.json` и `.derived/{path}.blocks.json`, индексировать только схему (`source_kind = 'table'`, `modality = 'table_schema'`) и переиспользовать кэш `.schema.json` при `reindexContextWorkflow`. Проверка: unit-тесты в `packages/worker/src/context-ingest.test.ts`.
- [x] 5.2 Создать `packages/worker/src/db-catalog-ingest.ts` и подключить обработку `connection.catalog_changed` в `packages/worker/src/cortex-events.ts`: запрос `GET /internal/v1/connections/databases`, интроспекция `{id}_tables` через `mcpTool`, разбор схем/колонок/FK и обновление/удаление `mb_context.db_catalog_entries` + `context_chunks` без хранения строк БД и секретов. Проверка: unit-тесты в `packages/worker/src/db-catalog-ingest.test.ts` и `cortex-events.test.ts`.
- [x] 5.3 Добавить `readTable` в `packages/gateway/src/space-files.ts` и обработчик WS `context.table` → `context.table.result` в `packages/gateway/src/connection.ts` (с `requireSpaceMember` и проверкой отзывов). Проверка: unit-тесты в `packages/gateway/src/files.test.ts`.

## 6. Интеграционная проверка и сборка

- [x] 6.1 Добавить интеграционный тест этапа 4 в `packages/space/src/context-store.int.test.ts` (миграция `003_datasets_and_db_catalog.sql`, `FORCE RLS`, `datasets` CRUD/query, `db_catalog_entries` и фильтрация `allowedConnections`). Проверка: компиляция и прогон `pnpm exec vitest run --project unit packages/space`.
- [x] 6.2 Выполнить полную проверку качества `megabrain-core`: `pnpm build`, `eslint` по всем затронутым пакетам и `vitest` (включая `replay.test.ts`) без регрессий. Проверка: нулевой код выхода всех команд и 100% прохождение тестов.

## Workflow follow-up

- После реализации и верификации этапа 4 во всех трёх репозиториях синхронизировать delta-спеки и заархивировать `space-context-stage-4`.
