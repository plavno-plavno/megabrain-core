# context-storage Specification

## ADDED Requirements

### Requirement: Изолированная схема `mb_context` и двойная топология БД
Система SHALL хранить таблицы контекста в схеме `mb_context` с ролью `megabrain_context` (`FORCE RLS` по `mb.tenant`) и без cross-schema `FOREIGN KEY` на `public.*`. По умолчанию используется `MB_SPACE_DB` через отдельный ограниченный пул с `statement_timeout`; при заданном `MB_CONTEXT_DB` контекст работает на выделенном PG (и `MB_CONTEXT_DB_READ_URL` для чтения), а `MB_SPACE_DB` MUST NOT требовать `pgvector`.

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
Таблица `mb_context.context_chunks` SHALL хранить векторы в нетипизированной колонке `embedding halfvec` с полями `embed_model`, `embed_dims` (`64..4000`) и `embed_generation`. Для каждого активного поколения `G` система SHALL строить частичный HNSW-индекс по выражению `((embedding::halfvec(D)) halfvec_cosine_ops) WHERE is_current = true AND embed_generation = G` через `CREATE INDEX CONCURRENTLY`.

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
При записи, подтверждении загрузки или удалении файла Space-сервис SHALL в одной транзакции с `files` писать metadata-only событие в `space_outbox` (`file.upserted` / `file.deleted`), а при удалении дополнительно выполнять быстрый синхронный delete в `ContextDb`. Релей `space_outbox` SHALL доставлять события в `mb.space.events`, а сверщик — устранять расхождения между `files` и `indexed_sources`.

#### Scenario: Мгновенное исчезновение удалённого файла из поиска
- **WHEN** пользователь удаляет файл через `DELETE /v1/files`
- **THEN** в транзакции Space DB создаётся `space_outbox` запись `file.deleted`, fast-path немедленно помечает источник удалённым и удаляет его чанки из `mb_context.context_chunks`, а файл перестаёт находиться в поиске сразу после ответа API

#### Scenario: Восстановление после временной недоступности Context DB
- **WHEN** файл загружен или удалён в момент, когда выделенный сервер `MB_CONTEXT_DB` недоступен
- **THEN** операция с файлом в Space DB завершается успешно, событие сохраняется в `space_outbox`, и после возвращения `MB_CONTEXT_DB` релей гарантированно синхронизирует индекс

### Requirement: Отказоустойчивая деградация (Graceful Degradation)
При недоступности `MB_CONTEXT_DB`, таймауте поиска или отключённой/недоступной модели эмбеддингов система MUST NOT блокировать работу чатов, загрузку файлов и Space. Поиск контекста SHALL деградировать до лексического поиска (`tsvector` в `context_chunks`, а при недоступности `MB_CONTEXT_DB` — до `search_documents` в `MB_SPACE_DB`) с явным флагом `degraded: true` в метаданных ответа.

#### Scenario: Модель эмбеддингов не настроена в Cortex
- **WHEN** `GET /internal/v1/llm-connections/embedding` возвращает `enabled: false`
- **THEN** документы всё равно разбираются в структурные чанки и индексируются в `tsv_ru`/`tsv_en`/`tsv_simple`, а `context.search` работает в лексическом режиме без ошибок

#### Scenario: Выделенная Context DB временно недоступна
- **WHEN** `MB_CONTEXT_DB` не отвечает в пределах `MB_CONTEXT_SEARCH_TIMEOUT_MS`
- **THEN** отправка сообщений и загрузка файлов продолжают работать, а ambient retrieval и `context.search` выполняют fallback на `search_documents` в `MB_SPACE_DB` и возвращают `degraded: true`
