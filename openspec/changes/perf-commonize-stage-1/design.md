# Design

## Context

См. [proposal.md](./proposal.md) и результаты аудита (`performance-and-duplication-audit.md`, разделы 1.2, 1.3, 2.1). Текущее состояние кодовой базы `megabrain-core`:
1. В `packages/space/src/context-store.ts` (`PostgresContextStore.search()`, строки 1749–1756 и 1854–1861) первичный FTS-запрос содержит `OR c.body ILIKE '%' || $2 || '%'`, что обнуляет выигрыш GIN-индексов `idx_chunks_tsv_ru`/`en`/`simple` и `idx_chunks_title_trgm`, заставляя планировщик PostgreSQL выполнять `Seq Scan` по `mb_context.context_chunks.body` на каждом ambient-ходе и вызове `context.search@1`.
2. В `packages/space/src/server.ts` (строки 1902–1909, 1934–1941, 1969–1976, 2013–2020) четыре маршрута (`POST /v1/context/db-catalog/query`, `GET /v1/context/datasets`, `GET /v1/context/datasets/:datasetId`, `POST /v1/context/datasets/:datasetId/query`) вызывают `buildEffectiveContextPlan(...)` напрямую вместо `callerPlan(c, ...)`, теряя флаг `c.excludeConfidential`. Кроме того, `listDatasets`/`getDataset`/`queryDataset`/`searchDbCatalog` в `context-store.ts` не фильтруют конфиденциальные источники при `plan.excludeConfidential === true`.
3. В Space DB (`migrations/core/001..005`) отсутствуют индексы на `artifacts (tenant, space_id, file_id)`, `thread_mentions (tenant, user_id, space_id, thread_id, seq)` и `space_outbox (tenant, id) WHERE published_at IS NULL`. В Context DB (`migrations/context/001..004`) отсутствуют `GIN (context_snapshots.members_json)` и функциональные индексы на `split_part(source_id, '/', 1)` для `source_kind = 'connection'`, а `003_datasets_and_db_catalog.sql` содержит два 100%-дублирующих индекса (`idx_dataset_rows_dataset` дублирует PK `dataset_rows`, `idx_db_catalog_conn` дублирует ведущий префикс PK `db_catalog_entries`).
4. `ContextDb.ensureGenerationIndex()` (`packages/space/src/context-store.ts:707–738`) открывает соединение и выполняет `CREATE INDEX CONCURRENTLY IF NOT EXISTS` на каждый ингестируемый файл; `ObjectStore` (`packages/space/src/store.ts:174–186`) не имеет однозапросного `getOptional()`, из-за чего `context-ingest.ts` делает `HEAD`+`GET` на каждый кэш `.derived/` и исходник.
5. `EmbeddingClient.embedBatch()` и активность `embedTexts` (`packages/activities/src/model/embedding-client.ts:183–294`) прогоняют все батчи без единого вызова Temporal `heartbeat()`, рискуя таймаутом на больших документах.
6. `compareScalar` (`packages/space/src/tabular-query.ts:163`) вызывает `String(a).localeCompare(String(b), undefined, { numeric: true, sensitivity: "base" })` на каждом сравнении в `O(N log N)`.
7. В `@megabrain/contracts` (`packages/contracts/src/context.ts`, `cortex.ts`, `quotas.ts`) отсутствовало поле `expired?: boolean` у `NamedContextSummary` и не было сводного регрессионного теста канонических границ против 6 выявленных межрепозиторных расхождений.

## Goals / Non-Goals

**Goals:**
- Устранить `Seq Scan` по `context_chunks.body` в штатном FTS-поиске, сохранив recall для редких подстрочных запросов через ограниченный фолбэк.
- Закрыть утечку `confidential`-данных на всех 4 маршрутах датасетов и каталога БД через единый `callerPlan` и фильтрацию в `ContextStore`.
- Добавить 5 недостающих индексов в Space DB / Context DB и удалить 2 дублирующих индекса без нарушения Single-DB/Split-DB и без `pgvector` на Space DB.
- Убрать лишние DDL-обращения в `ensureGenerationIndex` и лишние S3 `HeadObject`-запросы в конвейере ингеста.
- Обеспечить регулярный Temporal `heartbeat` между батчами `embedTexts` и кэшированный `Intl.Collator` в табличном движке.
- Зафиксировать канонические границы `@megabrain/contracts` (включая `NamedContextSummary.expired`) для синхронизации с Cortex и Client.

**Non-Goals:**
- Рефакторинг `context-store.ts` на подмодули и выпуск `@megabrain/contracts 0.2.0` — выполняются на Этапе 3.
- Переписывание потокового тракта (`StreamHub`, `streamDeltaSink`, WS lanes), вынос S3 I/O из транзакций и `UNNEST`-батчевание — выполняются на Этапе 2.
- Изменение формата истории `ingestSourceWorkflow` или добавление `pg_trgm`-индекса на всю колонку `context_chunks.body` (высокая стоимость записи и размера индекса).

## Decisions

### 1. Разделение первичного GIN FTS и ограниченного `body ILIKE` фолбэка
- **Решение:** В обоих путях `PostgresContextStore.search()` (грантовый `runGrantQueries` и нативный запрос по `scopes`) убрать `OR c.body ILIKE '%' || $2 || '%'` из основного `WHERE`, оставив только индексированные `tsv_ru`, `tsv_en`, `tsv_simple`, `to_tsquery` и `title ILIKE` (под `idx_chunks_title_trgm`). Если после первичного запроса число FTS-хитов строго меньше `safeLimit` (и длина нормализованного запроса ≥ 3 символов), выполнить второй ограниченный запрос с `body ILIKE` и `LIMIT (safeLimit - ftsCount)` в той же транзакции `readPool` (под действующим `statement_timeout`), исключая уже найденные `id` (`AND id <> ALL($...)`).
- **Альтернативы:**
  1. Добавить `GIN (body gin_trgm_ops)` на `mb_context.context_chunks` — отклонено: существенно раздувает объём индекса и замедляет массовый ингест, тогда как >95% запросов закрываются `tsv_*` + `halfvec`.
  2. Полностью удалить `body ILIKE` — отклонено: потеряется точный поиск по редким кодам, артикулам и подстрокам без пробелов, не распадающимся на лексемы `tsvector`.

### 2. Единый `callerPlan` и фильтрация `excludeConfidential` для датасетов и каталога БД
- **Решение:** Заменить все 4 инлайновых `buildEffectiveContextPlan(...)` в `packages/space/src/server.ts` на `callerPlan(c, { threadId?, conversationId? })`. В `PostgresContextStore` и `InMemoryContextStore` для `listDatasets`, `getDataset`, `queryDataset` проверять связанную запись `mb_context.indexed_sources` (`source_kind = 'table'`, `source_id = 'dataset:' || d.id`): при `plan.excludeConfidential === true` исключать датасеты с `sensitivity = 'confidential'` (в `getDataset` и `queryDataset` возвращать `null` → HTTP `404`/`403` без раскрытия данных; на уровне HTTP-маршрута при явной проверке `lookupSourceCurationMeta` возвращать `403`, как на `/v1/context/blocks` и `/v1/context/table`). Для `searchDbCatalog` при `plan.excludeConfidential === true` исключать записи, для которых соответствующий `indexed_sources` (`source_kind = 'connection'`, `source_id = connection_id || '/' || schema_name || '.' || table_name`) имеет `sensitivity = 'confidential'`.
- **Альтернативы:**
  1. Добавить колонку `sensitivity` непосредственно в `datasets` и `db_catalog_entries` — отклонено на Этапе 1: источник правды по курации (`curateSource`) уже хранит `sensitivity` в `mb_context.indexed_sources`, а `LEFT JOIN`/`NOT EXISTS` по PK `(tenant, scope, source_kind, source_id)` даёт немедленную консистентность без лишней денормализации.

### 3. Миграции `core/006_performance_indexes.sql` и `context/005_performance_indexes.sql`
- **Решение:**
  - `packages/space/src/migrations/core/006_performance_indexes.sql` (только таблицы Space DB, без `pgvector`):
    - `CREATE INDEX IF NOT EXISTS idx_artifacts_space_file ON artifacts (tenant, space_id, file_id);`
    - `CREATE INDEX IF NOT EXISTS idx_thread_mentions_user_space ON thread_mentions (tenant, user_id, space_id, thread_id, seq);`
    - `CREATE INDEX IF NOT EXISTS idx_space_outbox_tenant_pending ON space_outbox (tenant, id ASC) WHERE published_at IS NULL;`
  - `packages/space/src/migrations/context/005_performance_indexes.sql` (строго в `mb_context`, без cross-schema FK):
    - `CREATE INDEX IF NOT EXISTS idx_context_snapshots_members_gin ON mb_context.context_snapshots USING GIN (members_json);`
    - `CREATE INDEX IF NOT EXISTS idx_chunks_conn_id ON mb_context.context_chunks (tenant, split_part(source_id, '/', 1)) WHERE source_kind = 'connection';`
    - `CREATE INDEX IF NOT EXISTS idx_indexed_sources_conn_id ON mb_context.indexed_sources (tenant, split_part(source_id, '/', 1)) WHERE source_kind = 'connection';`
    - `DROP INDEX IF EXISTS mb_context.idx_dataset_rows_dataset;`
    - `DROP INDEX IF EXISTS mb_context.idx_db_catalog_conn;`
- **Альтернативы:**
  1. Править `003_datasets_and_db_catalog.sql` задним числом — отклонено: уже применённые инсталляции не увидят удаление дублей, а миграции должны оставаться append-only и идемпотентными.
  2. Использовать `CREATE INDEX CONCURRENTLY` внутри SQL-файла миграции — отклонено: `applySqlDir` выполняет миграционный файл в транзакционном контексте/единым запросом, где `CONCURRENTLY` запрещён; для малых/средних таблиц на старте достаточно идемпотентного `IF NOT EXISTS`, а для горячих продовых баз в плане миграции указан безопасный порядок наката.

### 4. Мемоизация `ensureGenerationIndex` и однозапросный `ObjectStore.getOptional`
- **Решение:**
  - В `ContextDb` хранить `private readonly ensuredIndexes = new Set<string>()` с ключом `${generation}:${dims}:${profile}` (и in-flight `Map<string, Promise<void>>` для схлопывания параллельных гонок на одном воркере). При ошибке DDL ключ в `ensuredIndexes` не добавляется; при `dropGenerationIndex(generation)` удаляются все ключи с префиксом `${generation}:`.
  - В `ObjectStore` добавить `getOptional(key: string, versionId?: string): Promise<{ bytes: Uint8Array; versionId: string; mediaType: string; size: number } | undefined>`: выполняет один `GetObjectCommand` и возвращает `undefined` только при коде ошибки `NoSuchKey`/`NotFound` или HTTP-статусе `404` (прочие сетевые/5xx ошибки пробрасываются, чтобы не маскировать сбои S3!). Перевести `readCachedJson`, `extractAndChunkSource` и `extractVisionBlocks` в `packages/worker/src/context-ingest.ts` на `getOptional()`.
- **Альтернативы:**
  1. Перехватывать любую ошибку в `getOptional` — отклонено: скроет 503/таймаут MinIO/S3 и приведёт к ложному пропуску индексации.

### 5. Промежуточные `heartbeat` в `embedTexts`
- **Решение:** Расширить `EmbeddingClient.embedBatch(texts, opts?: { onBatchComplete?: (progress: { done: number; total: number }) => void })` (обратно совместимый опциональный параметр). В `createEmbedActivities` (`embedTexts`) передавать колбэк, который вызывает `try { Context.current().heartbeat(progress); } catch { /* вне контекста активности */ }` (или хелпер с проверкой `Context.current()`).
- **Альтернативы:**
  1. Импортировать `@temporalio/activity` прямо в `EmbeddingClient` — отклонено: `EmbeddingClient` используется также в Space HTTP-сервере (`embedQuery`) вне Temporal; обратный вызов `onBatchComplete` сохраняет чистую границу зависимостей.

### 6. Модульный `Intl.Collator` и канонические границы `@megabrain/contracts`
- **Решение:**
  - В `packages/space/src/tabular-query.ts` объявить константу уровня модуля `const SCALAR_COLLATOR = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });` и заменить `String(a).localeCompare(...)` в `compareScalar` на `SCALAR_COLLATOR.compare(String(a), String(b))`.
  - В `packages/contracts/src/context.ts` добавить `expired: z.boolean().optional()` в `NamedContextSummary` (приведя в соответствие с `ActiveContextChip`, `ContextListItem`, `CitationRef` и `AdminContextSummary`). Явно задокументировать и закрепить тестами канонические границы против 6 расхождений аудита:
    - `departmentName`: `z.string().max(200).optional()` (без `min(1)`, чтобы пустая строка не роняла парсинг клиента);
    - `IndexStatus`: строго `"queued" | "indexing" | "ready" | "failed"` (и `"queued" | "indexing" | "ready" | "failed" | "deleted"` в `InternalContextSourceSummary.status` — соответствует `CHECK`-ограничению `001_context_schema.sql`; Cortex Admin переводится с ошибочных `"processing" | "error"` на канон);
    - `InternalRerankerConfig.topN`: `min(1).max(50).default(25)`;
    - `InternalEmbeddingConfig.batchSize`: `min(1).max(512).default(64)`;
    - `QuotaExceededDetail.remaining`: `z.literal(0)`.
- **Альтернативы:**
  1. Расширить `IndexStatus` значениями `"processing" | "error"` ради обратной совместимости с багом в Cortex Admin — отклонено: противоречит БД `001_context_schema.sql` и спецификации `context-ingestion`; баг правится на стороне Cortex Admin.

## Risks / Trade-offs

- **[Риск] Потеря редких подстрочных совпадений при отключении `body ILIKE` в первичном запросе** → Митигация: при `ftsHits < limit` выполняется ограниченный `body ILIKE`-фолбэк в той же транзакции под `statement_timeout`, что сохраняет recall на редких артикулах при нулевой нагрузке на типовые запросы.
- **[Риск] Ошибочное затирание реальных сбоев S3 (503/сеть) внутри `ObjectStore.getOptional()`** → Митигация: в `undefined` преобразуются только коды `NoSuchKey`/`NotFound`/`NoSuchVersion` и HTTP `404`; все остальные ошибки пробрасываются на ретрай Temporal.
- **[Риск] Устаревание мемоизации `ensureGenerationIndex` при ручном удалении индекса администратором БД** → Митигация: `dropGenerationIndex(generation)` всегда чистит кэш, а при перезапуске воркера кэш пересобирается автоматически с идемпотентным `IF NOT EXISTS`.
- **[Риск] Блокировка таблицы при создании индексов в `006_performance_indexes.sql` / `005_performance_indexes.sql` на крупной живой БД** → Митигация: в `Migration Plan` описан преднакат `CREATE INDEX CONCURRENTLY` для крупных production-инсталляций до запуска стандартных миграций.

## Migration Plan

1. **Подготовка production БД (при наличии >1M строк в `context_chunks` / `files`):** при необходимости предварительно создать индексы `006_performance_indexes.sql` и `005_performance_indexes.sql` вручную с `CONCURRENTLY`, после чего стандартный мигратор `applySpaceMigrations` / `applyContextMigrations` пропустит их через `IF NOT EXISTS` и удалит 2 дубля.
2. **Порядок выкатки:** применить миграции Space DB (`006`) и Context DB (`005`) → раскатить обновлённые `@megabrain/space`, `@megabrain/worker` (включая `tools-embed`). Изменений истории Temporal нет — совместимо с работающими workflow без `patched(...)`.
3. **Откат:** код откатывается без отката БД (все новые индексы обратно совместимы; `NamedContextSummary.expired` опционально). При необходимости два удалённых дублирующих индекса не требуют восстановления, так как полностью покрываются первичными ключами.
