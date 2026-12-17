# context-storage Specification

## Purpose

Определяет изолированное хранение векторных и полнотекстовых индексов контекста в схеме `mb_context` (PostgreSQL + `pgvector 0.8+`), двойную топологию БД (`MB_SPACE_DB` / `MB_CONTEXT_DB` / `MB_CONTEXT_DB_READ_URL`), смену поколений модели эмбеддингов без простоя, консистентность через `space_outbox` и отказоустойчивую деградацию (концепт контекстов 4–6).

## Requirements

### Requirement: Изолированная схема `mb_context` и двойная топология БД
Система SHALL хранить таблицы контекста в схеме `mb_context` с ролью `megabrain_context` (`FORCE RLS` по `mb.tenant`) и без cross-schema `FOREIGN KEY` на `public.*`. По умолчанию используется `MB_SPACE_DB` через отдельный ограниченный пул с `statement_timeout`; при заданном `MB_CONTEXT_DB` контекст работает на выделенном PG (и `MB_CONTEXT_DB_READ_URL` для чтения), а `MB_SPACE_DB` MUST NOT требовать `pgvector` (концепт контекстов 4.2, 6.1).

#### Scenario: Работа в режиме одной БД по умолчанию
- **WHEN** сервис `@megabrain/space` запускается только с `MB_SPACE_DB` (без `MB_CONTEXT_DB`)
- **THEN** миграции `migrations/core/` и `migrations/context/` применяются к одной БД, а операции контекста выполняются в схеме `mb_context` через изолированный пул с собственным `statement_timeout`

#### Scenario: Работа с выделенной Context DB и read-репликой
- **WHEN** заданы `MB_SPACE_DB` (чистый PG 17 без `pgvector`), `MB_CONTEXT_DB` (PG 17 + `pgvector`) и `MB_CONTEXT_DB_READ_URL`
- **THEN** миграции `core/` проходят без `pgvector` на `MB_SPACE_DB`, миграции `context/` применяются на `MB_CONTEXT_DB`, запись чанков идёт в `MB_CONTEXT_DB`, а поисковые запросы идут в `MB_CONTEXT_DB_READ_URL`

#### Scenario: Отсутствие межсхемных внешних ключей
- **WHEN** выполняются миграции `migrations/context/` в режиме одной БД или раздельных БД
- **THEN** ни одна таблица в `mb_context` не объявляет `FOREIGN KEY` на таблицы схемы `public`; связывание с файлами и пространствами идёт исключительно по логическим ключам `(tenant, scope, source_kind, source_id, version_id)`

### Requirement: Динамическая размерность `halfvec` и Blue/Green смена поколения (`embed_generation`)
Таблица `mb_context.context_chunks` SHALL хранить векторы в нетипизированной колонке `embedding halfvec` с полями `embed_model`, `embed_dims` (`64..4000`) и `embed_generation`. Для каждого активного поколения `G` система SHALL строить частичный HNSW-индекс по выражению `((embedding::halfvec(D)) halfvec_cosine_ops) WHERE is_current = true AND embed_generation = G` через `CREATE INDEX CONCURRENTLY` (концепт контекстов 5.1, 5.2).

#### Scenario: Поддержка моделей разной размерности до 4000 dim
- **WHEN** администратор выбирает модель размерности `1024` (`bge-m3`), `1536` (`text-embedding-3-small`) или `3072` (`text-embedding-3-large`)
- **THEN** хранилище сохраняет векторы в `context_chunks` и строит рабочий HNSW-индекс без изменения DDL таблицы

#### Scenario: Поиск при жёсткой фильтрации по скоупам (`iterative_scan`)
- **WHEN** выполняется векторный поиск с фильтром `FORCE RLS` и `scope IN (...)`
- **THEN** транзакция поиска устанавливает `SET LOCAL hnsw.iterative_scan = relaxed_order` и возвращает до `k` видимых чанков даже при малой доле доступных строк в общей таблице

#### Scenario: Переключение поколения без простоя поиска
- **WHEN** запускается переиндексация под `embed_generation = 2` при активном `active_generation = 1`
- **THEN** все текущие запросы поиска продолжают использовать `embed_generation = 1` до завершения индексации и построения HNSW-индекса поколения `2`, после чего `active_generation` атомарно переключается на `2`, а строки и индекс поколения `1` удаляются

### Requirement: Консистентность Space DB и Context DB (Outbox + Fast-path Delete + Сверка)
При записи, подтверждении загрузки или удалении файла Space-сервис SHALL в одной транзакции с `files` писать metadata-only событие в `space_outbox` (`file.upserted` / `file.deleted`), а при удалении дополнительно выполнять быстрый синхронный delete в `ContextDb`. Релей `space_outbox` SHALL доставлять события в `mb.space.events`, а сверщик — устранять расхождения между `files` и `indexed_sources` (концепт контекстов 6.2).

#### Scenario: Мгновенное исчезновение удалённого файла из поиска
- **WHEN** пользователь удаляет файл через `DELETE /v1/files`
- **THEN** в транзакции Space DB создаётся `space_outbox` запись `file.deleted`, fast-path немедленно помечает источник удалённым и удаляет его чанки из `mb_context.context_chunks`, а файл перестаёт находиться в поиске сразу после ответа API

#### Scenario: Восстановление после временной недоступности Context DB
- **WHEN** файл загружен или удалён в момент, когда выделенный сервер `MB_CONTEXT_DB` недоступен
- **THEN** операция с файлом в Space DB завершается успешно, событие сохраняется в `space_outbox`, и после возвращения `MB_CONTEXT_DB` релей гарантированно синхронизирует индекс

### Requirement: Отказоустойчивая деградация (Graceful Degradation)
При недоступности `MB_CONTEXT_DB`, таймауте поиска или отключённой/недоступной модели эмбеддингов система MUST NOT блокировать работу чатов, загрузку файлов и Space. Поиск контекста SHALL деградировать до лексического поиска (`tsvector` в `context_chunks`, а при недоступности `MB_CONTEXT_DB` — до `search_documents` в `MB_SPACE_DB`) с явным флагом `degraded: true` в метаданных ответа (концепт контекстов 6.3).

#### Scenario: Модель эмбеддингов не настроена в Cortex
- **WHEN** `GET /internal/v1/llm-connections/embedding` возвращает `enabled: false`
- **THEN** документы всё равно разбираются в структурные чанки и индексируются в `tsv_ru`/`tsv_en`/`tsv_simple`, а `context.search` работает в лексическом режиме без ошибок

#### Scenario: Выделенная Context DB временно недоступна
- **WHEN** `MB_CONTEXT_DB` не отвечает в пределах `MB_CONTEXT_SEARCH_TIMEOUT_MS`
- **THEN** отправка сообщений и загрузка файлов продолжают работать, а ambient retrieval и `context.search` выполняют fallback на `search_documents` в `MB_SPACE_DB` и возвращают `degraded: true`

### Requirement: Миграция `004_curation_and_policies.sql` для `sensitivity`, `expires_at` и роли `megabrain_context_ro`
Миграция `packages/space/src/migrations/context/004_curation_and_policies.sql` SHALL добавить колонки `sensitivity` (`'public' | 'internal' | 'confidential'`, по умолчанию `'internal'`) и `expires_at` (`timestamptz`) в `mb_context.context_chunks` и `mb_context.contexts` со вспомогательным индексом, без cross-schema FK и с сохранением `FORCE RLS`. При наличии роли `megabrain_context_ro` миграция SHALL выдавать ей права только на чтение `mb_context` (концепт контекстов 5.2, 7).

#### Scenario: Применение миграции `004_curation_and_policies.sql` в Single-DB и Split-DB режимах
- **WHEN** `migrateContext` запускается на основной БД (Single-DB) или на выделенной БД `MB_CONTEXT_DB` без схемы `public`
- **THEN** колонки `sensitivity` и `expires_at` добавляются идемпотентно в `mb_context.context_chunks` и `mb_context.contexts`, `FORCE RLS` остаётся активным, а роль `megabrain_context_ro` (если создана) получает `SELECT` на `mb_context.*`

#### Scenario: Выполнение запросов чтения через `MB_CONTEXT_DB_READ_URL` и дефолт в `dev-stack`
- **WHEN** заданы `MB_CONTEXT_DB` и `MB_CONTEXT_DB_READ_URL` (или `MB_CONTEXT_DB` не задан в `dev-stack`)
- **THEN** поисковые запросы выполняются через `readPool`, запись чанков и `retrieval_log` — через `writePool`, а при отсутствии `MB_CONTEXT_DB` `dev-stack` использует `MB_SPACE_DB` по умолчанию

### Requirement: Опциональный профиль индекса `pgvectorscale` (`StreamingDiskANN`) и compose-профили масштабирования
`ContextDb` SHALL поддерживать параметр `MB_CONTEXT_INDEX_PROFILE` (`"hnsw" | "diskann"`, по умолчанию `"hnsw"`). При профиле `"diskann"` система SHALL проверять доступность расширения `vectorscale`, строить частичный индекс `USING diskann` по активному `embed_generation` и выставлять `SET LOCAL diskann.query_rescore` на поиске, безопасно откатываясь на `"hnsw"` с предупреждением, если расширение отсутствует в образе PG (концепт контекстов 5.3, 5.4, 12).

#### Scenario: Построение индекса `diskann` при наличии `pgvectorscale` и безопасный фолбэк без него
- **WHEN** `MB_CONTEXT_INDEX_PROFILE=diskann` и в PostgreSQL установлено расширение `vectorscale`
- **THEN** `ensureGenerationIndex` создаёт частичный индекс `USING diskann` для `(embedding::halfvec(dims))`, а `search()` использует `diskann.query_rescore`
- **WHEN** `MB_CONTEXT_INDEX_PROFILE=diskann`, но образ PostgreSQL содержит только `pgvector` без `vectorscale`
- **THEN** `ContextDb` логирует предупреждение и безопасно строит стандартный HNSW-индекс без падения запуска

#### Scenario: Опциональные профили `context-db-ro` и `context-db-scale` в `infra/stand/compose.yaml`
- **WHEN** администратор поднимает локальный стенд со стандартным профилем или с профилем масштабирования
- **THEN** базовый стенд работает на одной БД без дополнительных сервисов, а `compose.yaml` и `.env.example` содержат готовые опциональные профили для выделенной `context-db`, read-реплики `MB_CONTEXT_DB_READ_URL` и `pgvectorscale`
