# Design

## Context

См. мотивацию и скоуп в [proposal.md](./proposal.md) и концепте `docs/concept/megabrain-context-concept.md` (§§7, 8, 9.2, 12).
В `megabrain-core` уже работают:
- `packages/space`: `ContextStore` (`PgContextStore` + `InMemoryContextStore`), миграции `001_context_schema.sql` и `002_named_contexts.sql`, `block-extract.ts`, `chunker.ts`, `server.ts`, `exceljs: ^4.4.0`.
- `packages/activities`: `tools/context.ts` (`context.{search,read,list,save,share}@1`), `tools/builtin/page-tools.ts` (где сейчас приватно живут `parseXlsxBytes` и `parseCsvRows`), `tools/mcp/handler.ts` (`mcpTool`), `run/catalog.ts`.
- `packages/worker`: `context-ingest.ts` (`ingestSourceWorkflow`, `reindexContextWorkflow`), `cortex-events.ts` (`mb.cortex.events`), `runtime.ts` (очереди `tools-space`, `tools-docs`, `tools-embed`, `tools-mcp`).
- `packages/gateway`: `space-files.ts` и `connection.ts` (WS-проксирование `files.*`, `context.blocks`, `contexts.*`).

## Goals / Non-Goals

**Goals:**
- Единый парсер/профилировщик CSV/TSV/XLSX без дублирования между `page-tools.ts`, `space` и `worker`.
- Гибридная модель таблиц: файлы XLSX/CSV/TSV опрашиваются read-only без записи строк в PG (через плагинный `TabularQueryEngine`: DuckDB при наличии + детерминированный встроенный JS-движок), а редактируемые таблицы агента/пользователя живут в `mb_context.datasets` / `dataset_rows` (JSONB).
- Автоматическая интроспекция БД `mcp-toolbox` (`{id}_tables`) в `mb_context.db_catalog_entries` без копирования строк БД, без утечки секретов и со строгой фильтрацией по разрешённым `mcp:{connectionId}/*` правам capability-токена.
- Полная совместимость Single-DB и Split-DB (`MB_CONTEXT_DB`), `FORCE RLS`, нуль cross-schema FK, сохранение `untrustedContextReadInTurn` и Temporal replay compatibility.

**Non-Goals:**
- Прямое исполнение живого SQL против внешних БД внутри `context.query@1` (агент всегда вызывает MCP `{id}_sql` со своим `RiskClass`, `approval` и Intersection Law).
- Кураторский UI и административный раздел `/contexts`, уровни Департамент/Компания и `MB_CONTEXT_DB_READ_URL` (Этап 5).
- Аудио/ASR (Post-MVP).

## Decisions

### 1. Контракты (`@megabrain/contracts`)
- **Tool routing (`tool-classes.ts`, `cortex.ts`):**
  - Добавить `CONTEXT_QUERY_TOOL_KEY = "context.query@1"`, включить в `PLATFORM_CONTEXT_TOOL_KEYS` (6 инструментов: `search`, `read`, `list`, `query`, `save`, `share`), маршрут в `REGISTRY_QUEUES["context.query"] = "docs"`.
- **Zod-схемы (`context.ts`):**
  - `ContextTableColumnProfile`, `ContextTableSheetProfile`, `ContextTableSchemaDocument` (формат `.derived/{path}.schema.json`, `version: 1`, `format: "xlsx" | "csv" | "tsv"`, `sheets[]` с колонками, типами, `min`/`max`, `nullCount`, `rowCount`, до 5 `sampleRows`).
  - `TabularFilterOp` (`eq|ne|gt|gte|lt|lte|contains|starts_with|in|is_null|not_null`), `TabularFilter`, `TabularAggregate` (`count|sum|avg|min|max`), `TabularOrderBy`.
  - `ContextQueryRequest` (дискриминированное объединение / структура для `sourceType: "file" | "dataset" | "db"`, `path?`, `sheet?`, `datasetId?`, `connectionId?`, `query?`, `sql?`, `select?`, `filters?`, `groupBy?`, `aggregates?`, `orderBy?`, `limit` ≤ 200, `offset`, `sourceScope?`, `versionId?`, `threadId?`, `conversationId?`).
  - `ContextQueryResponse` (`sourceType`, `engine: "duckdb" | "in_process" | "pg_dataset" | "db_catalog"`, `columns[]`, `rows[]`, `totalMatched`, `truncated`, `anchor?`, `dbMatches?` для `sourceType = "db"` с `{ connectionId, engine, title, table, schemaName, columns, foreignKeys, description, sampleQueries, sqlTool, anchor }`, `containsSharedContext`, `untrusted: true`).
  - `ContextDatasetRecord`, `ContextDatasetSummary`, `CreateDatasetRequest`, `UpsertDatasetRowsRequest`, `DbCatalogEntry`, `UpsertDbCatalogRequest`.
  - `ContextTablePreviewRequest` / `ContextTablePreviewResponse` + WS-сообщения `context.table` / `context.table.result` в `protocol.ts` (макс. 500 строк на лист, 50 листов).
  - Событие `ConnectionCatalogChangedEvent` в `cortex.ts` (`type: "connection.catalog_changed"`, `connectionId`, `kind: "database"`, `action: "upserted" | "deleted"`).
  - В `ContextSearchRequest` добавить опциональное `allowedConnections?: string[]` (передаётся сервером/активностью из capability-токена, чтобы Space-сервис фильтровал `db_catalog` строго по разрешённым подключениям запуска).

### 2. Единый табличный модуль и профилировщик (`packages/space/src/tabular.ts`)
- Выносим и усиливаем парсеры из `page-tools.ts`:
  - `isTabularPath(path)`: `/\.(xlsx|csv|tsv)$/i`.
  - `parseCsvRows(text, opts?)`: RFC-4180 с поддержкой кавычек, экранирования `""`, переносов внутри кавычек и автоопределения разделителя (`,` / `;` / `\t` по первой непустой строке), снятие UTF-8 BOM.
  - `parseXlsxSheets(bytes, opts?)`: `ExcelJS.Workbook`, лимиты `MAX_TABULAR_BYTES = 25 MiB`, `MAX_SHEETS = 50`, `MAX_ROWS_PER_SHEET = 100_000`, нормализация дат, формул (`cell.result`) и rich-text ячеек.
  - `profileTabularFile(path, bytes, sha256)`: возвращает `{ schemaDoc: ContextTableSchemaDocument, blocksDoc: ContextBlocksDocument, derivedText: string }`. Каждый лист порождает 1–2 компактных `ContextBlock` с `modality: "table_schema"`, `anchor: { kind: "table", sheet, rowStart: 1, rowEnd }` (описание колонок, типов, min/max и 5 примеров строк).
  - `buildTablePreview(path, bytes, maxRowsPerSheet = 500)`: возвращает структуру для WS `context.table.result` без передачи сырых байт клиенту.
- В `packages/activities/src/tools/builtin/page-tools.ts`: заменить локальные `parseCsvRows`/`parseXlsxBytes` на импорт из `@megabrain/space`.

### 3. Read-only `TabularQueryEngine` (`packages/space/src/tabular-query.ts`)
- Единый интерфейс `executeTabularQuery(sheets, req)`:
  - **Валидация безопасности (до любого движка):** если передан `sql`, разрешён ТОЛЬКО один `SELECT` / `WITH ... SELECT` без `;`-цепочек, без комментариев-инъекций и с жёстким запретом любых DDL/DML/IO-ключевых слов (`INSERT`, `UPDATE`, `DELETE`, `DROP`, `ALTER`, `CREATE`, `COPY`, `ATTACH`, `DETACH`, `PRAGMA`, `LOAD`, `INSTALL`, `EXPORT`, `IMPORT`, `READ_CSV`, `READ_PARQUET`, `READ_JSON`, `HTTPFS`, `GLOB`, `SHELL`).
  - **`DuckDbTabularEngine` (опциональный):** активируется при наличии `MB_DUCKDB_BIN` (или `duckdb` в PATH / динамически доступного `@duckdb/node-api`). Запускается в `:memory:` с `SET enable_external_access = false; SET memory_limit = '256MB'; SET threads = 2;`, таймаутом `5_000 ms`, загружая только выбранный лист через временный JSON/CSV-поток без доступа к файлам вне процесса.
  - **`InProcessTabularEngine` (встроенный фолбэк):** работает всегда без нативных бинарников. Поддерживает структурированный AST (`select`, `filters`, `groupBy`, `aggregates`, `orderBy`, `limit`, `offset`) и безопасный поднабор SQL `SELECT ... FROM sheet [WHERE ...] [GROUP BY ...] [ORDER BY ...] [LIMIT ...]`. Точно отслеживает 1-based индексы исходных строк Excel/CSV (`rowStart`, `rowEnd`) для кликабельных цитат!

### 4. Миграция `003_datasets_and_db_catalog.sql` и `ContextStore`
- Таблицы в схеме `mb_context` (без FK на `public.*`, `FORCE RLS` по `mb.tenant`, `GRANT` для `megabrain_context`):
  - `mb_context.datasets (tenant, id, scope, name, description, schema_json, row_count, version_id, created_by, updated_at, archived_at, PRIMARY KEY (tenant, id))`
  - `mb_context.dataset_rows (tenant, dataset_id, row_index, data jsonb, updated_at, PRIMARY KEY (tenant, dataset_id, row_index))`
  - `mb_context.db_catalog_entries (tenant, connection_id, scope, engine, title, schema_name, table_name, columns_json, foreign_keys_json, description, sample_queries_json, allowed_tools text[], updated_at, PRIMARY KEY (tenant, connection_id, scope, schema_name, table_name))`
- В `ContextStore` (`PgContextStore` и `InMemoryContextStore`):
  - Методы `listDatasets`, `getDataset`, `createDataset`, `replaceDatasetRows`, `deleteDataset`, `queryDataset` (с применением того же структурированного фильтра/группировки/агрегации и проверкой `EffectiveContextPlan`, включая `ref_type = 'dataset'` в `context_members` и `context_snapshots`).
  - Методы `replaceDbCatalogForConnection`, `deleteDbCatalogForConnection`, `searchDbCatalog` (строгая фильтрация по `allowedConnections[]` — при пустом списке `allowedConnections` возвращается `[]`, исключая любую утечку чужих схем!).
  - В `search()` (`context-store.ts`): если чанк имеет `source_kind = 'connection'` (`modality = 'db_catalog'`), возвращать его ТОЛЬКО если его `connectionId` (`source_id` до `/`) присутствует в `allowedConnections`!

### 5. Автоинтроспекция БД `mcp-toolbox` (`packages/worker/src/db-catalog-ingest.ts`)
- По событию `connection.catalog_changed` (из `cortex-events.ts`) или периодическому синку воркер:
  1. Запрашивает `GET /internal/v1/connections/databases` в Cortex (список открытых БД: `id`, `title`, `engine`, `tablesTool`, `sqlTool`, `spaceIds`).
  2. Для `action === "deleted"` или отсутствующего подключения — удаляет записи в `db_catalog_entries` и чанки `source_kind = 'connection'` через `ContextStore`.
  3. Для активного подключения — вызывает `mcpTool` по `mcp:{id}/{tablesTool}` (если у движка есть `tablesTool`; для SQLite/Oracle/Trino без `tablesTool` индексирует карточку самого подключения и метаданные), парсит JSON/текст списка таблиц/колонок/FK (поддерживая формат `mcp-toolbox` `postgres-list-tables`, `mysql-list-tables`, `mssql-list-tables`, `clickhouse-list-tables`), сохраняет в `mb_context.db_catalog_entries` и индексирует чанки (`modality = 'db_catalog'`, `anchor: { kind: "db", connectionId: "mcp:<id>", table }`) в скоупах привязанных Space (или `company:{tenant}` для общедоступных БД).

### 6. Инструмент `context.query@1` и Space/Gateway API
- **Space HTTP API (`packages/space/src/server.ts`):**
  - `GET/POST /v1/context/datasets`, `GET/PUT/DELETE /v1/context/datasets/:datasetId`, `POST /v1/context/datasets/:datasetId/query`
  - `POST /v1/context/db-catalog/query` (строго с `allowedConnections` из проверенного capability-токена!)
  - `POST /v1/context/table` (возвращает `ContextTablePreviewResponse` по `path`, `spaceId?`, `sourceScope?`, `versionId?`, `threadId?`, `conversationId?` — авторизует доступ через `EffectiveContextPlan`, читает файл из S3, разбирает до 500 строк на лист; при отсутствии бинарника у снимка отдаёт строки-примеры из `.derived/{path}.schema.json`)
  - `POST /v1/context/file-bytes` или существующий `/v1/files/download` + разрешение `sourceScope`/`versionId` по `EffectiveContextPlan` для воркера `tools-docs` при исполнении `context.query@1`!
- **`context.query@1` (`packages/activities/src/tools/context-query.ts`):**
  - Регистрируется на очереди `docs` (рядом с `doc.{parse,create,read,edit}@1`).
  - Из capability-токена (`runToken`) извлекает `allowedConnections` (все `mcp:{connId}/*`, присутствующие в `allowedTools` запуска) и передаёт в `db-catalog` запросы.
  - Выставляет `containsSharedContext` и `untrusted: true` — в `agent-workflow.ts` вызов `context.query@1` с `containsSharedContext === true` поднимает taint `untrustedContextReadInTurn = true`, защищая от prompt injection из данных Excel/CSV!
- **Gateway (`packages/gateway/src/connection.ts` & `space-files.ts`):**
  - Обработчик WS-команды `context.table` → `SpaceFiles.readTable(...)` → `context.table.result` с проверкой `requireSpaceMember` и `mb:space-revoked`.

## Risks / Trade-offs

- **[Risk] Отсутствие нативного бинарника DuckDB в части Docker-образов или CI** → Гибридный `TabularQueryEngine` (`DuckDbTabularEngine` + детерминированный `InProcessTabularEngine`) гарантирует 100% работоспособность и одинаковый контракт ответов везде, с бесшовным ускорением через DuckDB там, где он установлен.
- **[Risk] Утечка схем чужих БД через `db_catalog`** → Жёсткая серверная фильтрация по `allowedConnections[]` из capability-токена в обоих эндпоинтах (`/v1/context/search` и `/v1/context/db-catalog/query`), плюс `context.query@1` никогда не исполняет живой SQL напрямую.
- **[Risk] Prompt injection внутри ячеек Excel/CSV** → Все ответы `context.query@1` помечаются `untrusted: true`, а при чтении из шаренного/корпоративного контекста выставляется `untrustedContextReadInTurn = true` в `agent-workflow.ts`.
- **[Risk] Огромный XLSX выбивает OOM воркер `tools-docs`** → Жёсткие лимиты `25 MiB` / `50` листов / `100 000` строк при парсинге и `256MB` / `5s` для DuckDB.

## Migration Plan

1. Обновить `@megabrain/contracts` (`context.query@1`, схемы таблиц/датасетов/каталога БД, WS `context.table`, событие `connection.catalog_changed`).
2. Вынести `tabular.ts` + `tabular-query.ts` в `@megabrain/space` и переключить `page-tools.ts` на общий парсер.
3. Добавить миграцию `003_datasets_and_db_catalog.sql`, расширить `ContextStore`, `block-extract.ts` и `server.ts`.
4. Реализовать `context.query@1` в `@megabrain/activities`, обновить `agent-workflow.ts` (taint + summarizeToolCall) и `context-ingest.ts` + `db-catalog-ingest.ts` в `@megabrain/worker`.
5. Добавить WS-прокси `context.table` в `@megabrain/gateway` и прогнать полный набор тестов + Temporal replay.
