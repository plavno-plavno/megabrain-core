# Test Plan

## Уровни тестов

| Уровень | Что проверяет | Инструменты и стенд | Когда запускается |
|---|---|---|---|
| **Unit** | Парсинг границ `@megabrain/contracts` (`NamedContextSummary.expired`, `departmentName`, `IndexStatus`, `topN`, `batchSize`, `QuotaExceededDetail.remaining`), `SCALAR_COLLATOR` в `tabular-query.ts`, мемоизация `ContextDb.ensureGenerationIndex` + сброс в `dropGenerationIndex`, `ObjectStore.getOptional` (200 / 404 / 503), `EmbeddingClient.embedBatch` + `embedTexts` с `heartbeat` между батчами, DDL-инварианты `006_performance_indexes.sql` и `005_performance_indexes.sql` | Vitest (`pnpm test`), без Docker | На каждый коммит / PR |
| **HTTP / Store Integration** | Первичный FTS без `OR body ILIKE` и условный фолбэк при `hits < limit`; единый `callerPlan` + `excludeConfidential` на всех 4 маршрутах датасетов и каталога БД (`/v1/context/db-catalog/query`, `/v1/context/datasets*`); однозапросный `getOptional` в `context-ingest.ts`; идемпотентность миграций `006` и `005` в Single-DB и Split-DB (PG) | Vitest (`context-store.test.ts`, `context-server.test.ts`, `context-ingest.test.ts`, `context-store.int.test.ts`, `space.int.test.ts`) + PostgreSQL (`MB_TEST_PG_URL`) | На каждый PR и при запущенном PG |
| **Workflow & Replay** | Отсутствие детерминистических регрессий в `agentWorkflow` / `ingestSourceWorkflow` | Vitest (`packages/workflows/src/replay.test.ts`) | На каждый PR |
| **Build & Lint** | Строгая компиляция TypeScript и ESLint без ошибок и предупреждений | `pnpm build`, `eslint` | Перед завершением этапа |

## Исполнители

- Автоматические unit-, integration- и replay-тесты разрабатываются и прогоняются исполнителем этапа в локальном окружении и CI (`pnpm build`, `eslint`, `pnpm test`).
- Приёмка этапа выполняется после проверки матрицы трассировки, прохождения всех критериев приёмки и подтверждения отсутствия регрессий.

## Матрица трассировки

### `context-retrieval`

| Требование | Сценариев | Уровень | Задачи |
|---|---|---|---|
| Исключение неиндексированного OR body ILIKE из первичного FTS-поиска | 2 | Unit + Store Integration | 2.1 |
| Единое применение excludeConfidential на всех маршрутах датасетов и каталога БД | 2 | Unit + HTTP Integration | 2.2 |

### `context-storage`

| Требование | Сценариев | Уровень | Задачи |
|---|---|---|---|
| Производственные индексы Space DB и Context DB и удаление дублей | 2 | Unit (DDL) + PG Integration | 1.1, 1.2 |
| Мемоизация ensureGenerationIndex и однозапросное чтение S3 getOptional | 2 | Unit + Worker Integration | 3.1, 3.2 |

### `context-ingestion`

| Требование | Сценариев | Уровень | Задачи |
|---|---|---|---|
| Промежуточные heartbeat между батчами в embedTexts | 2 | Unit | 3.3 |

### `tabular-context-and-db-catalog`

| Требование | Сценариев | Уровень | Задачи |
|---|---|---|---|
| Кэширование Intl.Collator и выравнивание границ контрактов с Cortex и Client | 2 | Unit | 4.1, 4.2 |

## Ручные проверки

| Сценарий | Почему не автотест | Как проверяется |
|---|---|---|
| План выполнения (`EXPLAIN (ANALYZE, BUFFERS)`) первичного FTS-запроса на реальном наборе ≥ 10k чанков | В unit-тестах и малых PG-фикстурах планировщик PostgreSQL может выбрать `Seq Scan` на таблице из нескольких строк | Выполнить `EXPLAIN (ANALYZE, BUFFERS)` на стенде с ≥ 10k строк в `mb_context.context_chunks` и убедиться в использовании `Bitmap Index Scan` по `idx_chunks_tsv_*` вместо `Seq Scan` по `body` |

## Сквозные сценарии

| Сценарий | Приложения | Наблюдаемый результат |
|---|---|---|
| Агент с `has_external_tools: true` запрашивает список/чтение/query датасета и каталог БД при наличии `confidential`-данных | Cortex → Core (Space) | Все 4 маршрута применяют `excludeConfidential: true`; конфиденциальные датасеты и таблицы каталога не утекают в ответ |
| Ингест крупного PDF (>200 чанков, >3 батчей эмбеддингов) через `ingestSourceWorkflow` | Core (Space + Worker `tools-embed`) | `ensureGenerationIndex` выполняет DDL не более 1 раза на `(generation, dims)`; `ObjectStore.getOptional` исключает лишние `HEAD`; `embedTexts` шлёт `heartbeat` после каждого батча и завершается со статусом `ready` |
| Поиск по документам в чате (ambient + `context.search@1`) | Client → Core (Gateway + Space) | Первичный запрос использует GIN `tsvector` без `body ILIKE`; при запросе редкого артикула срабатывает ограниченный фолбэк и возвращает релевантный фрагмент |

## Критерии приёмки

- `pnpm build` и `eslint` по `packages/{contracts,space,activities,worker}/src` завершаются с кодом `0` и `0` предупреждений.
- 100% unit-, HTTP-, worker- и `replay.test.ts` тестов проходят без регрессий; 0 не покрытых требований в матрице трассировки (6/6 требований, 12/12 сценариев).
- Первичный FTS SQL-запрос в `PostgresContextStore.search()` содержит `0` вхождений `body ILIKE`, а число S3-вызовов `HeadObject` в `readCachedJson` и `extractVisionBlocks` равно `0`.
- Повторные вызовы `ContextDb.ensureGenerationIndex(gen, dims)` выполняют `0` дополнительных SQL-запросов до вызова `dropGenerationIndex(gen)`.
- Для 3 батчей в `embedTexts` фиксируется ровно `3` вызова `heartbeat` с монотонно растущим `done`.
- Миграции `core/006_performance_indexes.sql` и `context/005_performance_indexes.sql` идемпотентны (двойной прогон проходит без ошибок), имеют `0` cross-schema FK и удаляют ровно `2` дублирующих индекса.

## Данные и стенды

- Локальные Vitest-фикстуры с мок-пулом `pg.Pool`, мок-`S3Client` (с подсчётом `HeadObjectCommand` vs `GetObjectCommand`), мок-Temporal `Context` и `InMemoryContextStore`.
- Для PG-интеграционных тестов (`space.int.test.ts`, `context-store.int.test.ts`): PostgreSQL 17 с `pgvector` и `pg_trgm` (`MB_TEST_PG_URL`), включая прогон миграций Space DB без `pgvector`.
