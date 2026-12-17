# Spec Delta: tabular-context-and-db-catalog

## Purpose

Определяет профилирование табличных файлов (XLSX/CSV/TSV → `.derived/{path}.schema.json` без нарезки ячеек в векторы), гибридное хранилище редактируемых таблиц `mb_context.datasets` / `mb_context.dataset_rows`, семантический каталог подключённых БД `mb_context.db_catalog_entries` (автоинтроспекция `{id}_tables`) и безопасный read-only табличный движок (`DuckDbTabularEngine` + встроенный фолбэк) (концепт контекстов 7, 8, 9.2, 12).

## ADDED Requirements

### Requirement: Общий парсер и профилировщик таблиц XLSX/CSV/TSV (`.derived/{path}.schema.json`)
Система SHALL вынести разбор CSV/TSV (с автоопределением `,`/`;`/`\t`) и XLSX (`exceljs`) в общий модуль `@megabrain/space` (переиспользуемый `page-tools.ts`, `space` и `worker`) и формировать `.derived/{path}.schema.json` (листы, колонки, типы, min/max, число строк, до 5 примеров строк). Ячейки таблиц MUST NOT нарезаться целиком в векторные чанки (концепт контекстов 8, 12).

#### Scenario: Профилирование многолистового Excel и CSV с разделителем `;`
- **WHEN** профилировщик разбирает `docs/price-q4.xlsx` (листы «Прайс» и «Скидки») и `inbox/export.csv` с разделителем `;`
- **THEN** формируется `.derived/{path}.schema.json` со списком листов, именами колонок, типами (`number`/`string`/`date`/`boolean`), min/max для чисел и до 5 примеров строк
- **AND** `page.load_data@1` в `page-tools.ts` использует тот же общий парсер без дублирования кода

#### Scenario: Защита от слишком больших таблиц и пустых листов
- **WHEN** передан XLSX/CSV больше лимита байт или числа строк (`25 MiB` / `100 000` строк)
- **THEN** парсер завершается детерминированной ошибкой `too_large` или контролируемым усечением с флагом `truncated = true`, не исчерпывая память воркера

### Requirement: Изолированная схема `mb_context.datasets`, `dataset_rows` и `db_catalog_entries`
Миграция `003_datasets_and_db_catalog.sql` SHALL создать в `mb_context` таблицы `datasets`, `dataset_rows` и `db_catalog_entries` с `FORCE ROW LEVEL SECURITY` по `mb.tenant`, грантами `megabrain_context` и без cross-schema FK на `public.*`. Таблицы MUST работать идентично в Single-DB и при вынесенной `MB_CONTEXT_DB` (концепт контекстов 5.2, 7, 8).

#### Scenario: CRUD редактируемого датасета и изоляция тенантов по RLS
- **WHEN** агент или пользователь создаёт датасет «План закупок» в `shared:spc_1` (`POST /v1/context/datasets`) с 20 JSONB-строками
- **THEN** метаданные сохраняются в `mb_context.datasets`, строки — в `mb_context.dataset_rows`, а схема индексируется в `context_chunks` с `source_kind = 'table'` и `modality = 'table_schema'`
- **AND** запросы под `mb.tenant = 'other'` не видят и не могут изменить строки тенанта `'acme'`

#### Scenario: Совместимость Single-DB и Split-DB без cross-schema FK
- **WHEN** миграция `003_datasets_and_db_catalog.sql` применяется к отдельной БД `MB_CONTEXT_DB`, не содержащей схемы `public`
- **THEN** миграция проходит успешно, все таблицы защищены `FORCE RLS`, а Space-сервис сохраняет и запрашивает датасеты и каталог БД без ошибок

### Requirement: Безопасный read-only табличный движок (`DuckDbTabularEngine` + встроенный фолбэк)
Для структурных запросов по файлам XLSX/CSV/TSV (фильтрация, группировка, агрегация `count`/`sum`/`avg`/`min`/`max`, сортировка, лимит) воркер `tools-docs` SHALL использовать интерфейс `TabularQueryEngine`: изолированный read-only DuckDB (`enable_external_access = false`, лимит памяти и таймаут `5s`) при наличии движка и детерминированный встроенный JS-движок как фолбэк, возвращая якоря `{ kind: "table", sheet, rowStart, rowEnd, col? }` без нагрузки на PG (концепт контекстов 8, 9.2, 13.6).

#### Scenario: Агрегация и фильтрация по листу Excel без обращения к основной БД
- **WHEN** выполняется запрос по `docs/price-q4.xlsx` (лист «Q4», фильтр `category = 'Напитки'`, группировка по `supplier`, агрегация `avg(margin)` и `sum(revenue)`)
- **THEN** движок возвращает точные агрегированные строки, число обработанных строк и якорь `{ kind: "table", sheet: "Q4", rowStart, rowEnd }` без записи строк файла в PostgreSQL

#### Scenario: Блокировка небезопасных SQL-операций в read-only режиме
- **WHEN** в `context.query@1` передаётся SQL-запрос с `INSERT`/`UPDATE`/`DELETE`/`COPY`/`ATTACH`/`READ_CSV` к файловой системе или произвольному URL
- **THEN** движок отклоняет запрос с ошибкой `invalid_args` / `forbidden` до выполнения

### Requirement: Автоинтроспекция семантического каталога подключённых БД (`mcp-toolbox`)
Воркер SHALL по событию `connection.catalog_changed` и фоновому синку запрашивать список БД у Cortex (`GET /internal/v1/connections/databases`), вызывать `{id}_tables` через `mcpTool` и сохранять только метаданные схем (таблицы, колонки, типы, FK, описания, безопасные примеры) в `mb_context.db_catalog_entries` и `context_chunks` (`modality = 'db_catalog'`). Сырые данные таблиц БД и секреты подключений MUST NOT сохраняться в `mb_context` и `mb.space.events` (концепт контекстов 4, 8, 10).

#### Scenario: Интроспекция PostgreSQL-подключения `erp` через `erp_tables`
- **WHEN** в Cortex добавлено или обновлено БД-подключение `erp` и опубликовано событие `connection.catalog_changed`
- **THEN** воркер вызывает `mcp:erp/erp_tables`, разбирает таблицы/колонки/FK, обновляет `mb_context.db_catalog_entries` и индексирует карточки таблиц в `context_chunks` с `source_kind = 'connection'`, `modality = 'db_catalog'` и `anchor = { kind: "db", connectionId: "mcp:erp", table }`
- **AND** при удалении подключения (`action = 'deleted'`) записи `db_catalog_entries` и соответствующие чанки немедленно удаляются
