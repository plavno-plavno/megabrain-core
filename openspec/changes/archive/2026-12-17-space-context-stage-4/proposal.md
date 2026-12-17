# Proposal

## Why

На этапах 1–3 платформа получила векторно-гибридный поиск по документам, изображениям/сканам и выжимкам тредов, а также именованные контексты и `live`/`snapshot`-шаринг. Однако табличные файлы (`.xlsx`, `.csv`, `.tsv`) и корпоративные БД (`mcp-toolbox`) нельзя качественно опрашивать как плоский текст: нарезка ячеек Excel в векторы разрушает структуру строк и агрегации, а копировать данные живых ERP/БД в векторную базу небезопасно и избыточно. Этап 4 реализует гибридный слой структурированных данных: индексацию схем таблиц (`.derived/{path}.schema.json`), точные аналитические запросы через read-only DuckDB / встроенный табличный движок и `mb_context.datasets`, а также семантический каталог подключённых БД с соблюдением Intersection Law (концепт контекстов §§7, 8, 9.2, 12).

## What Changes

- Вынос единого парсера и профилировщика CSV/TSV/XLSX из `packages/activities/src/tools/builtin/page-tools.ts` в общий модуль `packages/space/src/tabular.ts` (переиспользуемый в `space`, `activities` и `worker`) с генерацией `.derived/{path}.schema.json` (листы, колонки, типы, min/max, до 5 примеров строк).
- Миграция `packages/space/src/migrations/context/003_datasets_and_db_catalog.sql`: таблицы `mb_context.datasets`, `mb_context.dataset_rows` и `mb_context.db_catalog_entries` с `FORCE ROW LEVEL SECURITY` по `mb.tenant` и нулём cross-schema FK (полная совместимость Single-DB и `MB_CONTEXT_DB`).
- Автоиндексация табличных файлов (`.xlsx`, `.csv`, `.tsv`) в `IngestWorkflow`: в `mb_context.context_chunks` векторизуются только схемы, имена листов/колонок и профили (`source_kind = 'table'`, `modality = 'table_schema'`), без нарезки всех ячеек в векторы.
- Автоинтроспекция подключённых БД `mcp-toolbox` (`{id}_tables` + метаданные из Cortex `GET /internal/v1/connections/databases`) по событиям `connection.catalog_changed` и фоновому синку в `mb_context.db_catalog_entries` и `context_chunks` (`source_kind = 'connection'`, `modality = 'db_catalog'`) без копирования строк БД и без утечки секретов.
- Платформенный инструмент `context.query@1` (очередь `docs`, `risk = 'read'`, `autoAttach = 'client-facing'`):
  - для файлов XLSX/CSV/TSV (включая расшаренные через активный `context_shares`) — read-only выполнение через плагинный движок `TabularQueryEngine` (изолированный DuckDB `:memory:` с `enable_external_access = false` при наличии бинарника/модуля, плюс детерминированный встроенный JS-движок как гарантированный фолбэк);
  - для редактируемых таблиц/записей агента (`mb_context.datasets`) — фильтрация, группировка и агрегация по JSONB-строкам с проверкой `EffectiveContextPlan`;
  - для внешних БД — поиск релевантных таблиц в `db_catalog_entries` строго в пределах `mcp:{connectionId}/*` прав из capability-токена с возвратом DDL/описания и имени MCP-инструмента `{id}_sql` (без выполнения живого SQL в обход Intersection Law).
- Расширение Space HTTP API (`/v1/context/datasets*`, `/v1/context/db-catalog*`, `/v1/context/table-schema`, `/v1/context/query`) и Gateway WS-протокола (`context.table` для безопасного предпросмотра таблиц и расшаренных снимков в клиенте).
- **Отложено на следующие этапы:** публикация и кураторский UI контекстов Департамента и Компании (`/contexts` в Cortex Admin, `Verified`/`expires_at`/`sensitivity`, `MB_CONTEXT_DB_READ_URL`, reranker, `pgvectorscale`) — **Этап 5**; аудио/видео (ASR, `tools-asr`, `AudioPreviewPane`) — **Post-MVP**.

## Capabilities

### New Capabilities
- `tabular-context-and-db-catalog`: профилирование таблиц XLSX/CSV/TSV (`.derived/{path}.schema.json`), гибридное хранилище `mb_context.{datasets,dataset_rows,db_catalog_entries}`, read-only табличный движок (`DuckDbTabularEngine` + встроенный фолбэк) и автоинтроспекция семантического каталога БД `mcp-toolbox`.

### Modified Capabilities
- `context-ingestion`: маршрутизация `.xlsx`/`.csv`/`.tsv` в профилировщик схем (`table_schema`) без нарезки ячеек в векторы и фоновая индексация каталога БД по событию `connection.catalog_changed`.
- `context-retrieval`: платформенный инструмент `context.query@1` (очередь `docs`), поиск и цитирование по `table_schema`/`db_catalog` и якорям `table`/`db`, поддержка `ref_type = 'dataset'` и строгая фильтрация каталога БД по разрешённым `mcp:*` подключениям токена.

## Impact

- Затронутые пакеты `megabrain-core`: `@megabrain/contracts`, `@megabrain/space`, `@megabrain/activities`, `@megabrain/workflows`, `@megabrain/gateway`, `@megabrain/worker`.
- Координация со смежными репозиториями: `megabrain-cortex` (регистрация `context.query@1`, `GET /internal/v1/connections/databases`, событие `connection.catalog_changed`) и `megabrain-client` (`TablePreviewPane` в правой 60% сплит-панели, IPC `space.readTable`, цитаты `table`/`db`).
- Безопасность: нуль cross-schema FK, `FORCE RLS`, `untrusted: true` и `containsSharedContext` для всех табличных/каталожных ответов, строгая изоляция DuckDB (`enable_external_access = false`, лимит памяти и таймаут), нуль обхода Intersection Law для живых БД.
