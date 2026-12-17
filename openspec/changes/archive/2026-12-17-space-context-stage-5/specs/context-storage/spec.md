# Spec Delta: context-storage

## ADDED Requirements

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
