# Proposal

## Why

По результатам системного аудита (аудит 1.1, 1.2, 1.3) основные производственные узкие места `megabrain-core` сосредоточены на трёх горячих трактах: потоковой доставке токенов LLM (`O(E × S)` сканирование в `StreamHub`, `StreamEvent.parse` + Redis `MULTI XADD+EXPIRE` на каждый токен, единая последовательная WebSocket-цепочка с блокировкой головы очереди), слое хранения Space/Context (транзакции PostgreSQL удерживаются открытыми на время S3 I/O и буферизации до 100 MiB RAM на загрузку, построчные `INSERT`-циклы до 100k строк, N+1 запросы, двойной прогон `workspace-search`, 3 избыточных `pg.Pool` на воркер и блокировка критического консьюмера отзыва прав `mb.cortex.events` ингестом каталога БД) и Temporal-пайплайнах (превышение лимита payload 2 MiB на 100-страничных PDF, скрытое усечение `reindexContextWorkflow` на 1 000 источниках и полный `prepareRun({ refresh: true })` на каждом ходе при активных квотах). Этап 2 устраняет эти узкие места пропускной способности и масштабирования с сохранением строгой совместимости replay в Temporal.

## What Changes

- **Потоковая доставка и WebSocket-шлюз (`runtime-streaming-performance`):**
  - Проиндексировать подписки `StreamHub` по `Map<streamKey, Set<Sub>>` с быстрым сравнением курсоров, устранив `O(E × S)` обход всех подписок на каждое событие и лишние аллокации `BigInt`.
  - Добавить коалесценцию дельт `assistant.delta` (окно 30–50 мс с немедленным сбросом перед `reset`, финалом и по порогу размера) в `streamDeltaSink` и убрать повторный `StreamEvent.parse` на внутренних доверенных записях дельт в `RedisStreamPort`.
  - Разделить входящий поток WebSocket в `packages/gateway/src/server.ts` на упорядоченную приоритетную полосу (чат, согласования, отмена, мутации) и ограниченно-параллельную читающую полосу (`context.table`, `search.query`, `context.blocks`, списки файлов/пространств).
- **Пропускная способность Space DB, Context DB и воркеров (`space-storage-throughput`):**
  - Вынести S3 I/O и потоковый расчёт SHA-256 (`crypto.createHash("sha256")`) за пределы транзакций Space DB в `/uploads/:uploadId/confirm`, `/files/write` и `/artifacts`; загружать иммутабельные S3-ключи до открытия коммит-транзакции; перевести извлечение поискового текста в асинхронный фон; добавить миграцию `packages/space/src/migrations/core/007_quota_covering_index.sql` с покрывающим индексом `files (tenant, space_id) INCLUDE (size) WHERE current AND deleted_at IS NULL` для `checkQuota`.
  - Перевести `replaceSourceChunks` и `upsertDatasetRows` на батчевые `UNNEST`-вставки; устранить N+1 в `GET /v1/files`, `context-reconcile.ts` и `expandContextMembersPg` (один `WITH RECURSIVE` для батча `contextIds`).
  - Объединить двойной запрос `workspace-search.ts` в один CTE без 4× пересчёта `to_tsvector` и переиспользовать вычисленные highlight-спаны; объединить 3 `pg.Pool` и 2 `S3Client` в `worker/src/runtime.ts` в 1 общий пул и 1 `S3Client`; вынести `db-catalog-ingest` с критического консьюмера `mb.cortex.events` в асинхронный фоновый тракт и убрать `T × S` дублирование эмбеддингов; добавить кэш `.derived/*.parquet` для DuckDB и поддержку S3 `Range`-чтений в `/v1/files/read`.
- **Масштабирование и латентность Temporal-конвейеров (`temporal-pipeline-efficiency`):**
  - Внедрить S3-стейджинг чанков и эмбеддингов (`.derived/staging/`) в `ingestSourceWorkflow` под `patched("ingest-s3-staging-v1")`, передавая между активностями компактную ссылку и гарантируя соблюдение лимита Temporal 2 MiB.
  - Перевести `reindexContextWorkflow` на курсорную пагинацию, дочерние workflow с ограниченным параллелизмом и `continueAsNew` под `patched("reindex-cursor-child-v1")`, сняв усечение на 1 000 источниках.
  - Отделить лёгкую активность `checkQuota` от полного `prepareRun` в `agentWorkflow` под `patched("preturn-lightweight-quota-v1")`, ввести 30-секундные singleflight-кэши для `instructions`, `engines`, `connections` и `mcp.listTools` и распараллелить MCP-дискавери и независимые предходовые активности.

## Что отложено на следующие этапы

- **На Этап 3 (`perf-commonize-stage-3`):** выпуск единых пакетов `@megabrain/contracts 0.2.0` и `@megabrain/docx-kit 0.2.0` с CI-воркфлоу и скриптом синхронизации тарболов, общий табличный парсер и кириллический слагификатор, извлечение `packages/space/src/file-types.ts` (включая исправление `.env`) и `execFileBuffered`, декомпозиция 5 922-строчного `context-store.ts` на 5 модулей, выделение `pg-tx.ts`, `fallback-stream.ts` с троттлингом heartbeat, обобщение `TtlSingleflightCache<T>`, `CortexClient`-расширения, `SpaceClient` bounded download, `startKafkaConsumer`, `indexWrittenFile` и форматтеры квот.

## Capabilities

### New Capabilities

- `runtime-streaming-performance`: высокопроизводительный потоковый тракт доставки ответов модели и WebSocket-маршрутизация без блокировки головы очереди (`StreamHub` за `O(1)`, коалесценция `assistant.delta`, разделённые полосы WS).
- `space-storage-throughput`: высокая пропускная способность Space DB, Context DB и воркеров (транзакции без S3 I/O и потоковый SHA-256, `UNNEST`-батчинг и устранение N+1, однопроходный `workspace-search`, общий пул PG/S3, развязка `db-catalog-ingest`, Parquet-кэш DuckDB и S3 `Range`-чтения).
- `temporal-pipeline-efficiency`: масштабируемость и низкая предходовая задержка Temporal-конвейеров (S3-стейджинг в `ingestSourceWorkflow`, курсорный `reindexContextWorkflow` с дочерними workflow и `continueAsNew`, лёгкая `checkQuota`, singleflight-кэширование и распараллеливание предходовых активностей с replay-совместимостью).

### Modified Capabilities

_(существующие спеки не меняют семантические контракты; новые требования к пропускной способности, масштабированию и задержкам выделены в три специализированные возможности)_

## Impact

- Пакеты: `@megabrain/stream`, `@megabrain/gateway`, `@megabrain/space`, `@megabrain/activities`, `@megabrain/workflows`, `@megabrain/worker`.
- Схема БД: 1 аддитивная миграция Space DB `packages/space/src/migrations/core/007_quota_covering_index.sql` (без `pgvector`).
- Temporal replay: все изменения графа вызовов в `ingestSourceWorkflow`, `reindexContextWorkflow` и `agentWorkflow` защищены `patched(...)` и верифицируются `replay.test.ts`.
- Наблюдаемое поведение для `megabrain-client`: сокращается число событий `assistant.delta` на ответ (крупнее куски текста, меньше сетевых/IPC кадров), при неизменной схеме протокола `StreamEvent`; ответы на тяжёлые запросы чтения больше не задерживают отправку сообщений и согласований.
