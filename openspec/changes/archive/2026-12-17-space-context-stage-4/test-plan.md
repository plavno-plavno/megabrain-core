# Test Plan

## Уровни тестов

| Уровень | Что проверяет | Инструменты и стенд | Когда запускается |
|---|---|---|---|
| Модульные (Vitest unit) | Контракты `@megabrain/contracts` (`context.query@1`, `ContextTableSchemaDocument`, `ContextQueryRequest`/`Response`, WS `context.table`), парсер и профилировщик `tabular.ts` (XLSX/CSV/TSV, `;`-разделитель, лимиты), read-only движок `tabular-query.ts` (фильтры, группировка, агрегации, блокировка DDL/DML/IO, `DuckDbTabularEngine` с mock runner и `InProcessTabularEngine`), `ContextStore` (датасеты, каталог БД, фильтрация `allowedConnections`, `ref_type = 'dataset'`), ингест таблиц и каталога БД в `worker`, `context.query@1` и taint в `workflows` | Vitest (`--project unit`), Node 24 | Каждый коммит / CI |
| HTTP / WS интеграционные (Fastify + Gateway) | Space HTTP API `/v1/context/datasets*`, `/v1/context/db-catalog/query`, `/v1/context/table` (включая расшаренные `live`/`snapshot` и отзыв доступа), Gateway WS `context.table` с проверкой членства и `mb:space-revoked`, Temporal replay (`replay.test.ts`) | Vitest + Fastify `inject()` + Temporal test env | Каждый коммит / CI |
| Интеграционные с PostgreSQL | Миграция `003_datasets_and_db_catalog.sql`, `FORCE RLS` на `datasets`, `dataset_rows` и `db_catalog_entries`, нуль cross-schema FK (Single-DB и Split-DB `MB_CONTEXT_DB`) | Vitest (`context-store.int.test.ts`) против PG 17 | Перед релизом / при запущенном PG |

## Исполнители

- Разработка и автотесты: агент / разработчик `megabrain-core`.
- Приёмка: владелец проекта по результатам `pnpm build`, `eslint`, unit/Fastify/replay тестов.

## Матрица трассировки

### tabular-context-and-db-catalog

| Требование | Сценариев | Уровень | Задачи |
|---|---|---|---|
| Общий парсер и профилировщик таблиц XLSX/CSV/TSV (`.derived/{path}.schema.json`) | 2 | Модульные | 2.1, 2.2 |
| Изолированная схема `mb_context.datasets`, `dataset_rows` и `db_catalog_entries` | 2 | Модульные + PG интеграционные | 3.1, 3.2, 6.1 |
| Безопасный read-only табличный движок (`DuckDbTabularEngine` + встроенный фолбэк) | 2 | Модульные | 2.3 |
| Автоинтроспекция семантического каталога подключённых БД (`mcp-toolbox`) | 1 | Модульные (worker) | 5.2 |

### context-ingestion

| Требование | Сценариев | Уровень | Задачи |
|---|---|---|---|
| Индексация схем таблиц (`.xlsx`, `.csv`, `.tsv`) вместо нарезки ячеек в векторы | 2 | Модульные (space + worker) | 2.1, 5.1 |
| Реактивное обновление семантического каталога БД по событиям `mb.cortex.events` | 1 | Модульные (worker) | 5.2 |

### context-retrieval

| Требование | Сценариев | Уровень | Задачи |
|---|---|---|---|
| Платформенный инструмент `context.query@1` (очередь `docs`) для таблиц, датасетов и каталога БД | 3 | Модульные + Fastify + Temporal replay | 1.1, 3.3, 4.1, 4.2 |
| Поддержка `table_schema`, `db_catalog`, `ref_type = 'dataset'` и WS `context.table` | 1 | Модульные + Fastify + Gateway | 1.2, 3.2, 3.3, 5.3 |

## Сквозные сценарии

| Сценарий | Приложения | Наблюдаемый результат |
|---|---|---|
| Загрузка `price-q4.xlsx` → профилирование `.schema.json` → `context.search@1` → `context.query@1` → `context.table` превью | `megabrain-core` + `megabrain-client` | В индексе только схема (не тысячи ячеек), `context.query@1` считает агрегаты и возвращает якорь `{ kind: "table", sheet, rowStart, rowEnd }`, а клиент открывает нужный лист и подсвечивает строки |
| Подключение БД `erp` в Cortex → `connection.catalog_changed` → интроспекция `erp_tables` → `context.query@1 (sourceType="db")` | `megabrain-cortex` + `megabrain-core` | Агент находит таблицы `erp` и получает подсказку `mcp:erp/erp_sql`, не имея доступа к таблицам запрещённой БД `hr_db` |

## Критерии приёмки

- 100% сценариев из всех 3 delta-спек покрыты автотестами.
- `pnpm build`, `eslint`, unit/Fastify/Gateway/worker/replay тесты проходят с нулевым кодом выхода.
- Подтверждено: `page-tools.ts` использует общий парсер без дублирования, `003_datasets_and_db_catalog.sql` не имеет cross-schema FK и включает `FORCE RLS`, а `context.query@1` соблюдает `untrustedContextReadInTurn` и Intersection Law.
