# Spec Delta: context-ingestion

## ADDED Requirements

### Requirement: Индексация схем таблиц (`.xlsx`, `.csv`, `.tsv`) вместо нарезки ячеек в векторы
В `IngestWorkflow` и `extractAndChunkSource` файлы `.xlsx`, `.csv` и `.tsv` SHALL маршрутизироваться в профилировщик `profileTabularFile`, сохранять `.derived/{path}.schema.json` и `.derived/{path}.blocks.json` и индексироваться в `mb_context.context_chunks` с `source_kind = 'table'`, `modality = 'table_schema'` и якорями `anchor.kind = 'table'`. Сырые ячейки больших таблиц MUST NOT нарезаться в плоские текстовые чанки (концепт контекстов 8, 12).

#### Scenario: Загрузка `price-q4.xlsx` в Space индексирует схему листов и колонок
- **WHEN** пользователь загружает `docs/price-q4.xlsx` в Space `spc_1` и запускается `ingestSourceWorkflow`
- **THEN** в S3 сохраняется `.derived/docs/price-q4.xlsx.schema.json` и `.derived/docs/price-q4.xlsx.blocks.json`
- **AND** в `mb_context.context_chunks` создаются компактные чанки с `source_kind = 'table'`, `modality = 'table_schema'` и контекстными заголовками (название файла, лист, колонки, диапазоны и 5 примеров строк), а статус файла переходит в `ready`

#### Scenario: Повторная переиндексация переиспользует `.derived/{path}.schema.json`
- **WHEN** запускается `reindexContextWorkflow` после смены модели эмбеддингов для уже проиндексированного `price-q4.xlsx`
- **THEN** воркер читает кэшированный `.derived/docs/price-q4.xlsx.schema.json` и пересчитывает эмбеддинги без повторного парсинга бинарного XLSX

### Requirement: Реактивное обновление семантического каталога БД по событиям `mb.cortex.events`
Потребитель `mb.cortex.events` в `@megabrain/worker` SHALL обрабатывать событие `connection.catalog_changed` и инициировать идемпотентную интроспекцию/удаление каталога соответствующего БД-подключения в `mb_context.db_catalog_entries` и `context_chunks` без прерывания активных диалогов при временной недоступности внешней БД (концепт контекстов 8, 12).

#### Scenario: Сбой интроспекции недоступной внешней БД не ломает контур контекстов
- **WHEN** приходит `connection.catalog_changed` для БД `erp`, но `mcp-toolbox` временно недоступен
- **THEN** воркер фиксирует ошибку в статусе источника `failed` без падения процесса, а существующие индексы файлов и остальных подключений продолжают работать
