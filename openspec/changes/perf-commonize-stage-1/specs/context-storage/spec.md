# Spec Delta

## ADDED Requirements

### Requirement: Производственные индексы Space DB и Context DB и удаление дублей
Идемпотентные миграции `core/006_performance_indexes.sql` и `context/005_performance_indexes.sql` SHALL создать 5 недостающих индексов (`artifacts`, `thread_mentions`, `space_outbox`, GIN `context_snapshots.members_json`, `split_part(source_id, '/', 1)`) и удалить 2 дубля из `003_datasets_and_db_catalog.sql`, соблюдая запрет cross-schema FK и независимость Space DB от `pgvector` (концепт контекстов 5.2; аудит 1.2).

#### Scenario: Идемпотентное применение миграции Space DB `006_performance_indexes.sql`
- **WHEN** миграция `packages/space/src/migrations/core/006_performance_indexes.sql` применяется однократно или повторно на базе без расширения `pgvector`
- **THEN** в Space DB созданы индексы на `artifacts (tenant, space_id, file_id)`, `thread_mentions (tenant, user_id, space_id, thread_id, seq)` и `space_outbox (tenant, id) WHERE published_at IS NULL`
- **AND** повторный прогон завершается без ошибок и не требует расширения `pgvector`

#### Scenario: Идемпотентное применение миграции Context DB `005_performance_indexes.sql`
- **WHEN** миграция `packages/space/src/migrations/context/005_performance_indexes.sql` применяется в режиме Single-DB или Split-DB
- **THEN** созданы GIN-индекс на `mb_context.context_snapshots (members_json)` и функциональные индексы на `split_part(source_id, '/', 1)` для `source_kind = 'connection'`
- **AND** дублирующие индексы `mb_context.idx_dataset_rows_dataset` и `mb_context.idx_db_catalog_conn` удалены, при нулевом числе cross-schema FK

### Requirement: Мемоизация ensureGenerationIndex и однозапросное чтение S3 getOptional
`ContextDb.ensureGenerationIndex()` SHALL мемоизировать уже проверенные пары `(generation, dims)` для активного профиля индекса, выполняя DDL не чаще одного раза до вызова `dropGenerationIndex()`, а `ObjectStore.getOptional()` SHALL читать объект за один S3 `GetObject`, возвращая `undefined` при отсутствии ключа вместо пары `HEAD`+`GET` (концепт контекстов 5.2, 6; аудит 1.3).

#### Scenario: Повторный вызов ensureGenerationIndex не выполняет DDL
- **WHEN** `ContextDb.ensureGenerationIndex(generation, dims)` вызывается повторно с теми же `generation` и `dims` после успешного первого вызова
- **THEN** DDL `CREATE INDEX CONCURRENTLY` выполняется ровно один раз и последующие вызовы возвращаются из кэша без обращения к PostgreSQL
- **AND** после `dropGenerationIndex(generation)` запись кэша сбрасывается и следующий `ensureGenerationIndex` снова проверяет индекс в БД

#### Scenario: Однозапросное чтение отсутствующего и существующего объекта через getOptional
- **WHEN** `ObjectStore.getOptional(key, versionId?)` вызывается для существующего или отсутствующего объекта (в том числе кэша `.derived/` при ингесте)
- **THEN** выполняется ровно один S3-запрос `GetObject` без предварительного `HeadObject`
- **AND** для существующего объекта возвращаются его байты и метаданные, а при `NoSuchKey`/`NotFound`/HTTP `404` возвращается `undefined` без генерации исключения
