# Spec Delta

## Purpose

Определяет требования к высокой пропускной способности и низкому потреблению памяти и соединений БД в Space-сервисе, хранилище контекстов, поиске по рабочему пространству и воркерах индексации (концепт 5.2, 8; аудит 1.2, 1.3).

## ADDED Requirements

### Requirement: Вынос S3 I/O и потокового SHA-256 за пределы транзакций Space DB
Обработчики `/uploads/:uploadId/confirm`, `/files/write` и `/artifacts` SHALL выполнять S3-операции и потоковый подсчёт SHA-256 (`crypto.createHash("sha256")`) вне транзакций PostgreSQL, переносить извлечение поискового текста в асинхронный фон и использовать покрывающий индекс `files (tenant, space_id) INCLUDE (size) WHERE current AND deleted_at IS NULL` для `checkQuota` (концепт 5.2; аудит 1.2).

#### Scenario: Подтверждение загрузки и запись файла не удерживают DB-транзакцию на время S3 I/O
- **WHEN** клиент вызывает `/v1/uploads/:uploadId/confirm`, `/v1/files/write` или `/v1/artifacts` для файла до 100 MiB
- **THEN** объект загружается в S3 (по уникальному/иммутабельному ключу) или потоково хэшируется через `createHash("sha256")` до открытия короткой коммит-транзакции PG без буферизации полного файла в памяти при подтверждении
- **AND** извлечение поискового текста выполняется асинхронно после возврата HTTP-ответа (либо в фоновой очереди), не блокируя соединение пула БД

#### Scenario: Покрывающий индекс ускоряет расчёт квоты пространства
- **WHEN** применяется миграция `packages/space/src/migrations/core/007_quota_covering_index.sql` и вызывается `checkQuota`
- **THEN** в Space DB существует частичный покрывающий индекс `files (tenant, space_id) INCLUDE (size) WHERE current AND deleted_at IS NULL` без зависимости от `pgvector`
- **AND** повторное применение миграции идемпотентно

### Requirement: Батчевая запись чанков и строк датасетов через UNNEST и устранение N+1
`PostgresContextStore` SHALL записывать чанки (`replaceSourceChunks`) и строки датасетов (`createDataset`, `upsertDatasetRows`) пакетными запросами через `UNNEST`, а `GET /v1/files`, `reconcileSpaceContext` и `expandContextMembersPg` MUST устранять N+1 запросы за счёт разовой загрузки грантов/статусов и единого `WITH RECURSIVE` (концепт 5.2, 7; аудит 1.2).

#### Scenario: Массовая вставка чанков и строк датасета выполняется батчами UNNEST
- **WHEN** `replaceSourceChunks` записывает 500 чанков или `upsertDatasetRows` записывает 5 000 строк датасета
- **THEN** хранилище выполняет фиксированное малое число пакетных `INSERT ... SELECT FROM UNNEST(...)` запросов вместо цикла из сотен или тысяч одиночных `INSERT`
- **AND** сохраняются все инварианты RLS, кураторские флаги (`verified`, `sensitivity`, `expires_at`) и порядок `row_index`

#### Scenario: Устранены N+1 запросы при листинге файлов, реконсиляции и раскрытии шарингов
- **WHEN** выполняется `GET /v1/files` (100 файлов), `reconcileSpaceContext` (500 файлов) или поиск с 10 активными `live`-шарингами
- **THEN** `GET /v1/files` загружает гранты прогона ровно 1 SQL-запросом, `reconcileSpaceContext` сравнивает батч-карту статусов без `getSourceStatus` на файл и без усечения на 1 000 сирот, а `expandContextMembersPg` раскрывает все `context_id` одним `WITH RECURSIVE`

### Requirement: Однопроходный workspace-search, общий пул PG на воркер и развязка db-catalog-ingest
`workspace-search` SHALL получать счётчики категорий и страницу хитов за один CTE-проход без повторного `to_tsvector`; воркер SHALL делить 1 `pg.Pool` и 1 `S3Client`; `db-catalog-ingest` MUST работать вне синхронного консьюмера `mb.cortex.events`, а табличные и файловые чтения SHALL поддерживать `.derived/*.parquet` для DuckDB и S3 `Range` в `/v1/files/read` (концепт 5.2, 8; аудит 1.2, 1.3).

#### Scenario: Однопроходный CTE в workspace-search и переиспользование highlight-спанов
- **WHEN** выполняется `PostgresWorkspaceSearchStore.search()` по рабочему пространству
- **THEN** подсчёт `totalByCategory` и выборка ранжированной страницы выполняются одним SQL-запросом с материализованным CTE без повторного сканирования и без 4× вызова `to_tsvector(..., d.title)`
- **AND** `buildSearchSnippet` вычисляет highlight-спаны по уже найденному окну без повторного прохода regex по полному сниппету

#### Scenario: Единый пул PG/S3 в воркере и неблокирующая обработка connection.catalog_changed
- **WHEN** стартует воркер (`createRuntime`) и в `mb.cortex.events` приходит событие `connection.catalog_changed` одновременно с `user.disabled`
- **THEN** `threadState`, `workspaceSearch` и `contextStore` (при Single-DB) используют 1 общий `pg.Pool`, а `S3BlobStore` и `ObjectStore` — 1 общий `S3Client`
- **AND** `db-catalog-ingest` планируется асинхронно вне обработчика отзыва прав и дедуплицирует эмбеддинги таблиц по уникальному списку таблиц (не `T × S`), не задерживая обработку `user.disabled`

#### Scenario: Parquet-кэш для DuckDB и частичные S3 Range-чтения в /v1/files/read
- **WHEN** повторно выполняется `context.query@1` по XLSX/CSV или `POST /v1/files/read` с `offset`/`length` для крупного текстового файла
- **THEN** DuckDB читает кэшированный `.derived/*.parquet` напрямую без передачи до 100k `INSERT`-строк через `stdin` (с фолбэком при отсутствии кэша)
- **AND** `/v1/files/read` запрашивает байтовый диапазон через S3 `Range` вместо скачивания всего файла, сохраняя корректные границы UTF-8 и `total`
