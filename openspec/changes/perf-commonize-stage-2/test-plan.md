# Test Plan

## Уровни тестов

| Уровень | Что проверяет | Инструменты и стенд | Когда запускается |
|---|---|---|---|
| **Unit** | `StreamHub` `Map<streamKey, Set<Sub>>` и сравнение курсоров без `BigInt`, коалесценция `streamDeltaSink` (30–50 мс, `flush`, `reset`) и `publishFast`, классификация WS-полос и лимит параллелизма чтений, потоковый `ObjectStore.getStreamAndHash` и `getRange`, `UNNEST`-генерация SQL, `reconcileSpaceContext` без N+1, `buildSearchSnippet` с проекцией спанов, дедупликация эмбеддингов `db-catalog-ingest`, асинхронный диспатч в `cortex-events`, singleflight-кэши и `checkQuota`, DDL `007_quota_covering_index.sql` | Vitest (`pnpm test`), без Docker | На каждый коммит / PR |
| **HTTP / Store / Stream Integration** | Реальный Redis Streams (`stream.int.test.ts`), Gateway WS без head-of-line блокировки (`gateway.int.test.ts`), Space `/uploads/:id/confirm`, `/files/write`, `/artifacts`, `/files/read` (`Range`), `GET /v1/files` (1 запрос `grants`), однопроходный `PostgresWorkspaceSearchStore.search()`, `UNNEST` в `PostgresContextStore`, DuckDB `.derived/*.parquet`, 1 общий `pg.Pool` + 1 `S3Client` в `runtime.ts` | Vitest + PostgreSQL (`MB_TEST_PG_URL`) + Redis (`MB_TEST_REDIS_URL`) + MinIO/S3-мок (`stream.int.test.ts`, `gateway.int.test.ts`, `space.int.test.ts`, `workspace-search.int.test.ts`, `context-store.int.test.ts`) | На каждый PR и на стенде с PG/Redis |
| **Workflow & Replay** | S3-стейджинг в `ingestSourceWorkflow` (`ingest-s3-staging-v1`), курсорная пагинация + child workflows + `continueAsNew` в `reindexContextWorkflow` (`reindex-cursor-child-v1`, >1 000 источников), `checkQuota` и параллелизм в `agentWorkflow` (`preturn-lightweight-quota-v1`, `preturn-parallel-v1`), полный детерминированный replay старых и новых историй | Vitest + Temporal Test Env (`packages/workflows/src/replay.test.ts`, `context-ingest.test.ts`) | На каждый PR |
| **Build & Lint** | Строгая компиляция TypeScript и ESLint без предупреждений | `pnpm build`, `eslint` | Перед завершением этапа |

## Исполнители

- Разработка, прогон автотестов и регрессии replay выполняются исполнителем этапа в локальном окружении и CI.
- Приёмка этапа выполняется после подтверждения 100% покрытия матрицы трассировки, прохождения всех replay-фикстур и достижения целевых порогов производительности.

## Матрица трассировки

### `runtime-streaming-performance`

| Требование | Сценариев | Уровень | Задачи |
|---|---|---|---|
| Индексация подписок StreamHub по streamKey за O(1) | 2 | Unit + Stream Integration | 1.1 |
| Коалесценция дельт assistant.delta в streamDeltaSink | 2 | Unit + Stream Integration | 1.2 |
| Разделение входящего WebSocket-потока на приоритетную и параллельную читающую полосы | 2 | Unit + Gateway Integration | 1.3 |

### `space-storage-throughput`

| Требование | Сценариев | Уровень | Задачи |
|---|---|---|---|
| Вынос S3 I/O и потокового SHA-256 за пределы транзакций Space DB | 2 | Unit + HTTP/PG Integration | 2.1 |
| Батчевая запись чанков и строк датасетов через UNNEST и устранение N+1 | 2 | Unit + Store/HTTP Integration | 2.2 |
| Однопроходный workspace-search, общий пул PG на воркер и развязка db-catalog-ingest | 3 | Unit + Store/Worker Integration | 2.3, 2.4 |

### `temporal-pipeline-efficiency`

| Требование | Сценариев | Уровень | Задачи |
|---|---|---|---|
| S3-стейджинг чанков и эмбеддингов в ingestSourceWorkflow | 2 | Workflow + Replay + Worker | 3.1 |
| Масштабируемый reindexContextWorkflow без усечения на 1000 источниках | 2 | Workflow + Replay + Store | 3.2 |
| Лёгкая проверка квот без полного prepareRun и однополётное TTL-кэширование Cortex/MCP | 2 | Unit + Workflow + Replay | 3.3 |

## Ручные проверки

| Сценарий | Почему не автотест | Как проверяется |
|---|---|---|
| Нагрузочный профиль потоковой генерации (50 параллельных стримов × 1 000 токенов) и замер CPU/Redis ops/sec | Требует многопоточной генерации трафика на реальном Redis + Gateway для оценки p95 задержки и ops/sec | Прогон нагрузочного скрипта против локального стенда (`infra/stand`), проверка сокращения Redis `XADD` ≥ 10× и отсутствия роста CPU `StreamHub` |
| Нагрузочный тест 10 параллельных загрузок файлов 50–100 MiB в Space-сервис | Требует реального MinIO и мониторинга RSS памяти и ожидания соединений `SpaceDb` | Запустить 10 параллельных `upload → confirm`, проверить отсутствие исчерпания пула PG (`max: 10`) и ограниченный пик RSS |

## Сквозные сценарии

| Сценарий | Приложения | Наблюдаемый результат |
|---|---|---|
| Пользователь открывает тяжёлый `context.table` и сразу отправляет сообщение и подтверждение `approval.decide` | Client → Core (Gateway + Space + Worker) | Сообщение и согласование проходят без ожидания `context.table`; потоковый ответ приходит укрупнёнными дельтами без потери символов |
| Событие `connection.catalog_changed` и `user.disabled` приходят в `mb.cortex.events` одновременно | Cortex → Core (Worker + Gateway) | Отзыв сессии и отмена workflow `user.disabled` срабатывают мгновенно (<1 с), пока `db-catalog-ingest` выполняется в фоне |
| Смена модели эмбеддингов в тенанте с >1 000 документами и загрузка 100-страничного PDF | Cortex → Core (Worker + Temporal + Space + S3) | `ingestSourceWorkflow` проходит через `.derived/staging/` с payload <16 KiB; `reindexContextWorkflow` переиндексирует все источники без усечения и атомарно активирует новое поколение |

## Критерии приёмки

- `pnpm build` и `eslint` по `packages/{stream,gateway,space,activities,workflows,worker}/src` завершаются с кодом `0`.
- 100% unit-, integration- и `replay.test.ts` тестов проходят без регрессий; 9/9 требований (19/19 сценариев) покрыты в матрице трассировки.
- Коалесценция `streamDeltaSink` на тесте из 100 токенов за 120 мс сокращает число записей `XADD` минимум в `10×` при 100% побайтовом совпадении собранного ответа.
- `StreamHub` при 500 подписках на разные стримы проверяет ровно `1` подписку при поступлении события в целевой стрим (`O(1)`).
- В `GET /v1/files` для 100 файлов число SQL-запросов к таблице `grants` равно `<= 1`; в `replaceSourceChunks` (500 чанков) и `upsertDatasetRows` (5 000 строк) число `INSERT`-запросов равно `<= 10` (батчевый `UNNEST`).
- В `PostgresWorkspaceSearchStore.search()` выполняется ровно `1` SQL-запрос вместо `2` (`countRes` + `rowsRes`).
- `createRuntime()` в Single-DB режиме создаёт ровно `1` `pg.Pool` для `spaceDbUrl` и `1` `S3Client`.
- В `ingestSourceWorkflow` с `ingest-s3-staging-v1` размер аргументов/результатов активностей в истории Temporal `< 16 KiB` для документа с 300 чанками × 1536 dims; `reindexContextWorkflow` в тесте с `1 250` источниками обрабатывает все `1 250` без усечения.
- На повторном ходе с активной квотой и `permissionsDirty === false` выполняется `0` вызовов `prepareRun` и ровно `1` вызов лёгкой активности `checkQuota`.

## Данные и стенды

- Локальные Vitest-фикстуры, мок-Redis/S3/PG и `Temporal TestWorkflowEnvironment` + сохранённые JSON-истории `replay.test.ts` (до и после патчей).
- Интеграционный стенд (`infra/stand`): PostgreSQL 17 (`pgvector`, `pg_trgm`), Redis 7, MinIO, опциональный бинарник DuckDB.
