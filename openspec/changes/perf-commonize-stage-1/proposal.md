# Proposal

## Why

Аудит производительности и дублирования кода (аудит 1.2, 1.3, 2.1) выявил в `megabrain-core` критические узкие места с низким риском исправления и немедленным производственным эффектом: скрытую утечку конфиденциального контекста на 4 маршрутах датасетов и каталога БД из-за инлайнового `buildEffectiveContextPlan`, полное сканирование `mb_context.context_chunks.body` из-за `OR body ILIKE` в каждом FTS-запросе, 5 отсутствующих и 2 дублирующих индекса БД, DDL на каждый ингест в `ensureGenerationIndex`, двойные S3-запросы `HEAD+GET`, отсутствие Temporal `heartbeat()` в `embedTexts` при 30-секундном таймауте, некэшируемый `localeCompare` в табличной сортировке и 6 живых расхождений контрактов между `@megabrain/contracts`, `megabrain-cortex` и `megabrain-client`. Этап 1 закрывает эти быстрые победы и ошибки корректности до структурных изменений Этапов 2–3.

## What Changes

- **Поиск контекста и устранение утечки `confidential` (`context-retrieval`):**
  - Исключить неиндексированное условие `OR body ILIKE '%...%'` из первичного FTS-запроса `PostgresContextStore.search()` (как по нативным скоупам, так и по грантам шаринга) и выполнять ограниченный `ILIKE`-фолбэк только при числе FTS-совпадений меньше `limit`.
  - Заменить 4 инлайновых вызова `buildEffectiveContextPlan` в `packages/space/src/server.ts` (`POST /v1/context/db-catalog/query`, `GET /v1/context/datasets`, `GET /v1/context/datasets/:datasetId`, `POST /v1/context/datasets/:datasetId/query`) на единый помощник `callerPlan`, гарантируя применение `excludeConfidential` во всех маршрутах датасетов и каталога БД.
- **Индексы БД, мемоизация DDL и однозапросный S3 (`context-storage`):**
  - Добавить идемпотентную миграцию Space DB `packages/space/src/migrations/core/006_performance_indexes.sql` (3 недостающих индекса: `artifacts (tenant, space_id, file_id)`, `thread_mentions (tenant, user_id, space_id, thread_id, seq)`, `space_outbox (tenant, id) WHERE published_at IS NULL`).
  - Добавить идемпотентную миграцию Context DB `packages/space/src/migrations/context/005_performance_indexes.sql` (2 недостающих индекса: `GIN (context_snapshots.members_json)` и функциональные индексы по `split_part(source_id, '/', 1)` для `source_kind = 'connection'`; удаление 2 дублей из `003_datasets_and_db_catalog.sql`: `idx_dataset_rows_dataset` и `idx_db_catalog_conn`).
  - Мемоизировать успешные вызовы `ContextDb.ensureGenerationIndex(generation, dims)` по `(generation, dims, profile)` со сбросом при `dropGenerationIndex`.
  - Добавить однозапросный `ObjectStore.getOptional(key, versionId?)` (перехват `NoSuchKey`/`NotFound`/`404`) и устранить двойные пары `HEAD`+`GET` при чтении кэшей `.derived/` и исходников в `context-ingest.ts`.
- **Устойчивость эмбеддинга крупных файлов (`context-ingestion`):**
  - Передавать промежуточные `Context.current().heartbeat(...)` между батчами внутри активности `embedTexts` (`packages/activities/src/model/embedding-client.ts`), предотвращая ложные срывы по `heartbeatTimeout`/`startToCloseTimeout` на многостраничных документах.
- **Табличная сортировка и канонические границы контрактов (`tabular-context-and-db-catalog`):**
  - Вынести единый модульный экземпляр `Intl.Collator` в `packages/space/src/tabular-query.ts` вместо `String.prototype.localeCompare(..., options)` на каждое сравнение в `O(N log N)`.
  - Зафиксировать и покрыть тестами канонические границы `@megabrain/contracts` для синхронизации с `megabrain-cortex` и `megabrain-client`: добавить `expired?: boolean` в `NamedContextSummary`, закрепить `departmentName` как `.max(200)` без ломающего `min(1)`, подтвердить канонический `IndexStatus` (`"queued" | "indexing" | "ready" | "failed"`, плюс `"deleted"` в `InternalContextSourceSummary`), `InternalRerankerConfig.topN <= 50`, `InternalEmbeddingConfig.batchSize <= 512 / default 64` и `QuotaExceededDetail.remaining = 0`.

## Что отложено на следующие этапы

- **На Этап 2 (`perf-commonize-stage-2`):** индексация `StreamHub` по `Map<streamKey, Set<Sub>>`, коалесценция `assistant.delta` в `streamDeltaSink`, разделение полос входящего WebSocket в Gateway, вынос S3 I/O и потокового SHA-256 за пределы транзакций Space DB (включая покрывающий индекс квот `files (tenant, space_id) INCLUDE (size)`), батчевые `UNNEST`-записи `replaceSourceChunks`/`upsertDatasetRows`, устранение N+1 в `GET /v1/files`, `context-reconcile.ts` и `expandContextMembersPg`, однопроходный `workspace-search.ts`, общий пул PG/S3 в `worker`, развязка `db-catalog-ingest` от `mb.cortex.events`, `.derived/*.parquet` для DuckDB, S3 `Range`-чтения в `/v1/files/read`, S3-стейджинг в `ingestSourceWorkflow`, масштабируемый `reindexContextWorkflow` и отделение лёгкого `checkQuota` от `prepareRun`.
- **На Этап 3 (`perf-commonize-stage-3`):** релиз `@megabrain/contracts` `0.2.0` и `@megabrain/docx-kit` `0.2.0` со скриптами синхронизации тарболов, общий табличный парсер и кириллический слагификатор, модуль `file-types.ts` и `execFileBuffered`, декомпозиция `context-store.ts` (5 922 строки), `pg-tx.ts`, `fallback-stream.ts` и `TtlSingleflightCache<T>`.

## Capabilities

### New Capabilities

_(нет новых возможностей; все изменения уточняют существующие контракты производительности, безопасности и надёжности)_

### Modified Capabilities

- `context-retrieval`: исключение неиндексированного `OR body ILIKE` из первичного FTS-запроса (с ограниченным фолбэком при нехватке хитов) и единое применение `excludeConfidential` через `callerPlan` на всех маршрутах датасетов и каталога БД.
- `context-storage`: миграции производительности Space DB (`006_performance_indexes.sql`) и Context DB (`005_performance_indexes.sql`) с удалением двух дублирующих индексов, мемоизация `ensureGenerationIndex` и однозапросное чтение `ObjectStore.getOptional`.
- `context-ingestion`: промежуточные Temporal `heartbeat` между батчами в активности `embedTexts`.
- `tabular-context-and-db-catalog`: модульное кэширование `Intl.Collator` в табличном движке и выравнивание канонических границ `@megabrain/contracts` с Cortex и Client.

## Impact

- Пакеты: `@megabrain/contracts`, `@megabrain/space`, `@megabrain/activities`, `@megabrain/worker`.
- Схема БД: 2 новые аддитивные идемпотентные миграции (`migrations/core/006_performance_indexes.sql`, `migrations/context/005_performance_indexes.sql`), без cross-schema FK и без требования `pgvector` в Space DB; совместимы с Single-DB и Split-DB.
- API и совместимость: обратно совместимое расширение `NamedContextSummary.expired?: boolean`; исправление дефекта безопасности на 4 маршрутах Space (`/v1/context/db-catalog/query`, `/v1/context/datasets*`); отсутствие изменений истории Temporal workflow (изменяется только внутренняя реализация активности `embedTexts`).
- Смежные репозитории: `megabrain-cortex` и `megabrain-client` на своём Этапе 1 выравнивают локальные схемы под зафиксированные канонические границы `@megabrain/contracts`.
