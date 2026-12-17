# Spec Delta: context-retrieval

## ADDED Requirements

### Requirement: Платформенный инструмент `context.query@1` (очередь `docs`) для таблиц, датасетов и каталога БД
Runtime SHALL регистрировать в очереди `docs` платформенный инструмент `context.query@1` (`risk = 'read'`). Для `'file'` он запрашивает XLSX/CSV/TSV через `TabularQueryEngine`, для `'dataset'` — `mb_context.datasets`, для `'db'` — ищет схемы в `db_catalog_entries` строго в пределах `mcp:*` прав токена без исполнения живого SQL. Все ответы MUST нести `untrusted: true` и `containsSharedContext` (концепт контекстов 8, 9.2, 10).

#### Scenario: Структурный запрос агента к Excel-прайсу в Space (или из расшаренного снимка)
- **WHEN** агент вызывает `context.query@1` с `{ sourceType: "file", path: "docs/price-q4.xlsx", sheet: "Q4", filter: [{ column: "sku", op: "eq", value: "RM-14" }], aggregates: [{ fn: "avg", column: "margin", as: "avg_margin" }] }`
- **THEN** инструмент проверяет доступ по `EffectiveContextPlan`, выполняет read-only запрос и возвращает строки/агрегаты, якорь `{ kind: "table", sheet: "Q4", rowStart, rowEnd }`, `untrusted: true` и `containsSharedContext`

#### Scenario: Запрос агента к редактируемому датасету `mb_context.datasets`
- **WHEN** агент вызывает `context.query@1` с `{ sourceType: "dataset", datasetId: "ds_1", groupBy: ["status"], aggregates: [{ fn: "count", as: "total" }] }`
- **THEN** инструмент выполняет группировку по `mb_context.dataset_rows` с проверкой `EffectiveContextPlan` и возвращает агрегаты и `untrusted: true`

#### Scenario: Каталог БД в `context.query@1` и `context.search@1` соблюдает Intersection Law
- **WHEN** в каталоге проиндексированы таблицы подключений `mcp:erp` и `mcp:hr_db`, но в capability-токене запуска разрешён только `mcp:erp/erp_sql`
- **THEN** `context.query@1` (`sourceType = "db"`) и `context.search@1` (`modalities: ["db_catalog"]`) возвращают только таблицы `mcp:erp` с указанием `sqlTool: "mcp:erp/erp_sql"` и `anchor: { kind: "db", connectionId: "mcp:erp", table }`, никогда не раскрывая схемы `mcp:hr_db` и не исполняя SQL напрямую

### Requirement: Поддержка `table_schema`, `db_catalog`, `ref_type = 'dataset'` и WS `context.table`
`context.search@1`, ambient retrieval и `citations[]` SHALL поддерживать модальности `table_schema` и `db_catalog` и якоря `table`/`db`, `EffectiveContextPlan` SHALL разрешать `ref_type = 'dataset'` в именованных контекстах (включая `live`/`snapshot`), а Gateway SHALL проксировать `context.table` для безопасного чтения табличного превью (включая расшаренные контексты и снимки) в клиенте (концепт контекстов 7, 8, 11).

#### Scenario: Цитата из Excel-прайса и предпросмотр через Gateway `context.table`
- **WHEN** агент находит схему `price-q4.xlsx` через `context.search@1`, уточняет цифры через `context.query@1`, а клиент запрашивает `context.table` для расшаренного файла `docs/price-q4.xlsx` с `sourceScope` и `versionId`
- **THEN** шлюз проверяет членство в Space и активный шаринг и возвращает структурированные листы, колонки и строки (с лимитом предпросмотра), не раскрывая чужие файлы после отзыва доступа
