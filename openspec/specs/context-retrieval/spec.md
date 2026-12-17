# context-retrieval Specification

## Purpose

Определяет серверный расчёт разрешённых скоупов поиска (`EffectiveContextPlan`) со строгой изоляцией личного контекста от общих Space, гибридный RRF-поиск с весами уровней, платформенные инструменты `context.{search,read,list}@1`, cache-safe ambient retrieval с цитатами `citations[]` и защиту от prompt injection через `untrustedContextReadInTurn` (концепт контекстов 3, 9, 10).

## Requirements

### Requirement: Серверный расчёт `EffectiveContextPlan` и строгая изоляция личного контекста
Разрешённые скоупы поиска SHALL вычисляться сервером из проверенного capability-токена (`sub`, `tenant`, `space_id?`, `dept_ancestors[]`); агент MUST NOT подменять их аргументами. В личном чате доступны `[personal:{userId}, dept:*, company:{tenant}]`; в общем Space — `[shared:{spaceId}, dept:*, company:{tenant}]`, а `personal:{userId}` MUST NOT включаться никогда (концепт контекстов 3.1, 10).

#### Scenario: Личный документ не утекает в общий тред Space
- **WHEN** у Елены есть личный документ `salary-notes.md` в `personal:user:42` и она задаёт вопрос агенту в общем Space `shared:spc_1`
- **THEN** ни ambient retrieval, ни `context.search` не возвращают фрагменты из `personal:user:42`, даже если запрос дословно совпадает с текстом личного файла

#### Scenario: Доступ ко всем файлам треда и Space без ручного переприкрепления
- **WHEN** агент запускается в треде Space `spc_1`, где 10 сообщений назад был загружен `romashka-brief.pdf`
- **THEN** агент находит и читает `romashka-brief.pdf` через `context.search` / `context.read` в рамках `shared:spc_1` без необходимости повторно прикреплять файл в последнем сообщении

#### Scenario: Отзыв участника Space мгновенно закрывает доступ к контексту
- **WHEN** пользователь удалён из Space в Cortex (`space.member_removed` → `mb:space-revoked`)
- **THEN** последующие запросы `context.search` / `context.read` / `context.blocks` для этого Space отклоняются с `403`

### Requirement: Гибридный RRF-поиск с весами уровней и расширением соседних чанков
`POST /v1/context/search` SHALL объединять лексический (`tsvector`/`pg_trgm`) и векторный (`halfvec` + `hnsw.iterative_scan`) отбор через RRF с весами уровней (родной тред `1.25` > Space `1.10` > Департамент `1.05` > Компания `1.00`, +`0.20` за `verified`), возвращать чанки с `anchor` и `untrusted: true` и логировать ID выборки в `mb_context.retrieval_log` (концепт контекстов 5.3, 9.1).

#### Scenario: Гибридный поиск находит и точный номер договора, и смысловой перефраз
- **WHEN** пользователь ищет «договор № 2026-481» или «условия отсрочки платежа»
- **THEN** лексическая ветка выводит точное совпадение номера, векторная ветка находит семантически релевантный раздел про «период оплаты после поставки», а RRF возвращает оба с точными якорями `anchor`

### Requirement: Платформенные инструменты `context.search@1`, `context.read@1`, `context.list@1`
Runtime SHALL регистрировать в очереди `space` три платформенных инструмента: `context.search@1` (гибридный поиск с `anchor` и `untrusted: true`), `context.read@1` (чтение фрагмента и соседних блоков по `anchor` из `.derived/`) и `context.list@1` (оглавление источников скоупа со статусами индексации) (концепт контекстов 9.2).

#### Scenario: Агент уточняет детали на странице договора через `context.read@1`
- **WHEN** после получения чанка со стр. 4 агент вызывает `context.read@1` для `{ sourceId: "docs/contract.pdf", anchor: { kind: "pdf", page: 4 } }`
- **THEN** инструмент возвращает полный текст страницы 4 (и при `expandSiblings: true` соседних блоков) с флагом `untrusted: true`

#### Scenario: Инструменты работают внутри `AgentWorkflow` без ручного добавления в `AgentSpec`
- **WHEN** в Space запускается агент, в чьей спеке не указан `context.search@1`, но токен полномочий содержит автоподключённые `context.{search,read,list}@1`
- **THEN** `prepareRun` включает их в набор инструментов агента и модель может вызывать их в ходе работы

### Requirement: Cache-safe Ambient Retrieval и структурные цитаты (`citations[]`)
В `agentWorkflow` под `patched("context-ambient-v1")` система SHALL выполнять `retrieveContext` (до 6 чанков / ~3000 токенов) и подмешивать `<context_snippets untrusted="true">` в текущий user-turn, MUST NOT менять `systemPrompt` и MUST NOT хранить тела фрагментов прошлых ходов в истории workflow. Использованные цитаты SHALL публиковаться в `assistant.message` как `citations: CitationRef[]` (концепт контекстов 9.3).

#### Scenario: Ambient retrieval работает незаметно и сохраняет префикс `systemPrompt`
- **WHEN** пользователь задаёт вопрос в треде Space с проиндексированным PDF
- **THEN** `systemPrompt` остаётся неизменным между ходами, в текущий user-turn подмешиваются релевантные чанки `<context_snippets untrusted="true">`, а событие `assistant.message` содержит массив `citations[]` со ссылками на конкретные страницы PDF

#### Scenario: Replay старых workflow без слома детерминизма
- **WHEN** Temporal воспроизводит историю `agentWorkflow`, начатого до релиза `space-context-stage-1`
- **THEN** проверка `patched("context-ambient-v1")` возвращает `false` для старых ходов и replay завершается без `NondeterminismError`

### Requirement: Защита от prompt injection через taint-флаг `untrustedContextReadInTurn`
`ApprovalContext` SHALL включать флаг `untrustedContextReadInTurn`, выставляемый при попадании в ход фрагментов шаренного или корпоративного контекста (ambient, `context.search@1`, `context.read@1`). При `untrustedContextReadInTurn === true` любой инструмент с `risk = "external" | "irreversible"` MUST требовать согласования пользователя с `reason: "untrusted_context"` (концепт контекстов 10).

#### Scenario: Документ в Space пытается спровоцировать внешнюю отправку
- **WHEN** в текущем ходе ambient retrieval или `context.search@1` загрузил фрагмент из документа Space, после чего модель вызывает MCP-инструмент с `risk = "external"` (даже если для него стоит `approval = "never"`)
- **THEN** `planApproval` возвращает `{ kind: "ask", scope: "call", reason: "untrusted_context" }`, и выполнение ставится на паузу до подтверждения пользователем

#### Scenario: Read-инструменты после чтения контекста не блокируются
- **WHEN** `untrustedContextReadInTurn === true` и модель вызывает `context.read@1` или `space.read@1` (`risk = "read"`)
- **THEN** `planApproval` разрешает выполнение без лишнего запроса согласования

### Requirement: Поиск, якорное чтение и цитирование изображений, сканов и выжимок тредов
`POST /v1/context/search`, `POST /v1/context/read`, ambient retrieval и `citations[]` SHALL поддерживать модальности `vision`, `ocr` и `summary` с фильтрацией по `modalities[]`, заполнять `filePath` для `sourceKind = "image"`, отбирать релевантные фрагменты по `anchor.kind === "image"` (`page`, `bbox`) в `context.read@1` и сохранять защиту `untrusted: true` и `untrustedContextReadInTurn` для всех шаренных мультимодальных фрагментов (концепт контекстов 8, 9, 10).

#### Scenario: Поиск и цитирование области на распознанном изображении
- **WHEN** агент в треде Space ищет факт из загруженного скриншота `inbox/addendum-scan.png` через ambient retrieval или `context.search@1` с `modalities: ["ocr", "vision"]`
- **THEN** ответ содержит чанк со `sourceKind = "image"`, `filePath = "inbox/addendum-scan.png"`, `anchor = { kind: "image", bbox: [x1, y1, x2, y2], quote }` и `untrusted: true`
- **AND** при ссылке `[S1]` в ответе модели событие `assistant.message` публикует `CitationRef` с тем же `filePath` и `anchor`

#### Scenario: Якорное чтение блока скана или изображения через `context.read@1`
- **WHEN** агент вызывает `context.read@1` для `docs/scanned-contract.pdf` с `anchor = { kind: "image", page: 2 }` и `expandSiblings = true`
- **THEN** инструмент возвращает распознанные блоки страницы 2 (и соседние блоки при наличии) с `untrusted: true`

#### Scenario: Поиск решения из фоновой выжимки треда с бустом родного треда и защитой от инъекций
- **WHEN** в треде `#order-prep` пользователь спрашивает о решении, принятом в треде `#pricing` того же Space `spc_1`
- **THEN** `context.search@1` (в том числе с `modalities: ["summary"]`) возвращает выжимку с `sourceKind = "thread"`, `modality = "summary"`, `anchor = { kind: "message", threadId: "pricing", messageId, seq }`, `containsSharedContext = true` и `untrusted = true`
- **AND** при последующем вызове инструмента с `risk = "external"` в том же ходе срабатывает эскалация согласования `reason: "untrusted_context"`

### Requirement: Разрешение расшаренных `live`/`snapshot` контекстов и фильтр `contextIds` в `EffectiveContextPlan`
`EffectiveContextPlan` SHALL включать активные `context_shares` для целевого Space/треда/диалога с весом `1.15`, поддерживать фильтр `contextIds[]` в `/v1/context/search` и открывать `/v1/context/{read,list,blocks}` для расшаренных источников. В общих Space MUST NOT включаться личные шары `target_type = 'user'`, а хиты из расшаренных контекстов MUST выставлять `containsSharedContext = true` и `untrusted = true` (концепт контекстов 6, 9, 10).

#### Scenario: Поиск и цитирование документа из расшаренного именованного контекста
- **WHEN** контекст `ctx_tender` из Space A расшарен в Space B и агент в Space B вызывает ambient retrieval или `context.search@1` (в том числе с `contextIds: ["ctx_tender"]`)
- **THEN** сервер возвращает релевантные чанки источников `ctx_tender` с весом уровня `1.15`, `untrusted: true` и `containsSharedContext = true`
- **AND** последующий вызов `context.read@1` и предпросмотр `POST /v1/context/blocks` для этого документа работают по активному гранту, а внешний инструмент в том же ходе эскалируется по `untrusted_context`

#### Scenario: Личные шары пользователя не утекают в общий тред Space
- **WHEN** контекст `ctx_private` расшарен лично Елене (`target_type = 'user', target_id = 'user:42'`), и Елена задаёт вопрос агенту в общем Space `spc_team`
- **THEN** `EffectiveContextPlan` в `spc_team` не включает `ctx_private`, пока он не будет явно расшарен в `spc_team` или конкретный тред

#### Scenario: Изоляция при отзыве участника Space (`mb:space-revoked`)
- **WHEN** пользователь удалён из целевого Space B (`space.member_removed` → `mb:space-revoked`)
- **THEN** все запросы `context.search`, `context.read`, `context.blocks` и `contexts.*` в контексте Space B немедленно отклоняются с `403`

### Requirement: Платформенные инструменты `context.save@1` и `context.share@1` с принудительным `approval: always` для шаринга
Runtime SHALL регистрировать в очереди `space` платформенные инструменты `context.save@1` и `context.share@1`, подключаемые в `prepareRun` при наличии в capability-токене. В `planApproval` (`policy.ts`) вызов `context.share@1` MUST всегда возвращать `{ kind: "ask", scope: "call", reason: "policy" }` независимо от `tool.approval` и `onceApproved` (концепт контекстов 9.2, 10).

#### Scenario: Сохранение подборки документов агентом через `context.save@1`
- **WHEN** агент в Space `spc_1` вызывает `context.save@1` с `{ name: "Тендер Ромашка", members: [{ refType: "file", refId: "docs/contract.pdf" }] }` и пользователь подтверждает действие
- **THEN** инструмент создаёт именованный контекст в `shared:spc_1` и возвращает `contextId` и состав участников

#### Scenario: Принудительное согласование при каждом вызове `context.share@1`
- **WHEN** агент вызывает `context.share@1` для передачи контекста в другой Space или чат, даже если в тестовом токене указано `approval: "never"` или ключ присутствует в `onceApproved`
- **THEN** `planApproval` возвращает `{ kind: "ask", scope: "call", reason: "policy" }`, ставя выполнение на паузу до явного подтверждения пользователем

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

### Requirement: Приоритет активного `Verified` (+0.20) и штраф за просроченный `expires_at` (-0.30)
В гибридном поиске (`PostgresContextStore.search` и `InMemoryContextStore.search`) бонус `+0.20` за `verified` SHALL применяться только при неистёкшем сроке (`expires_at IS NULL OR expires_at > now()`). Источники с истёкшим `expires_at <= now()` SHALL получать штраф `-0.30`, не получать бонус `verified` и передавать `expiresAt`/`expired: true` в `ContextSearchHit`, `CitationRef` и `formatAmbientSnippetsBlock` (концепт контекстов 6, 9.1).

#### Scenario: Актуальный `Verified` регламент Компании побеждает локальную копию в Space
- **WHEN** в Space `spc_1` лежит непроверенный локальный черновик с весом уровня `1.10`, а в `company:acme` — канонический регламент с `verified = true` и неистёкшим `expires_at` (вес `1.00 + 0.20 = 1.20`)
- **THEN** при близкой релевантности регламент Компании ранжируется выше локальной копии, а в `CitationRef` и ambient-сниппете передаётся `verified: true`

#### Scenario: Просроченный документ теряет бонус `verified` и получает штраф `-0.30`
- **WHEN** документ в `company:acme` имеет `verified = true`, но `expires_at` в прошлом (`expires_at <= now()`)
- **THEN** поиск применяет штраф `-0.30` вместо бонуса `+0.20`, выставляет `expired: true` в результате и цитате, а `formatAmbientSnippetsBlock` предупреждает модель об устаревании источника

### Requirement: Фильтрация `sensitivity = 'confidential'` по `TenantPolicy.context_policy` и наличию `external` инструментов
`EffectiveContextPlan`, `ContextStore` и `SpaceServer` SHALL учитывать `context_policy` и `has_external_tools` из проверенного capability-токена (включая токены с `tools_hash`). Когда `context_policy.blockConfidentialWithExternalTools !== false` и у запуска есть хотя бы один инструмент с `risk = 'external'`, источники с `sensitivity = 'confidential'` MUST исключаться из `search`, `read`, `list`, `blocks`, `table` и `file-download-url` (концепт контекстов 6, 10, 12).

#### Scenario: Исключение конфиденциального документа при запуске агента с внешними инструментами
- **WHEN** агент запускается с MCP-инструментом `risk = 'external'` (в том числе при `tools_hash`, где токен несёт `has_external_tools: true`) и `context_policy.blockConfidentialWithExternalTools = true`
- **THEN** ни ambient retrieval, ни `context.search@1`, ни `context.read@1` не возвращают чанки из источников с `sensitivity = 'confidential'`
- **AND** при запуске без внешних инструментов тот же пользователь видит этот документ в штатном режиме

#### Scenario: Защита `contexts.share` на целевой департамент в Gateway
- **WHEN** обычный пользователь без кураторских прав вызывает WS `contexts.share` с `targetType = "department"`
- **THEN** Gateway отклоняет запрос с `forbidden`, не позволяя несанкционированно публиковать контекст на целый департамент

### Requirement: Опциональный реранкер (`llm.reranker_model`) поверх топ-25 кандидатов RRF
Система SHALL получать конфигурацию реранкера через `GET /internal/v1/llm-connections/reranker` (`CortexClient.getRerankerConfig`, кэш 30 с, секрет из OpenBao, сброс по событию `llm.reranker_model_changed` без переиндексации). При `enabled = true` поиск `ContextStore.search()` SHALL переранжировать топ-25 кандидатов RRF до финального усечения `limit` с таймаутом и безопасной деградацией к порядку RRF при недоступности или ошибке реранкера (концепт контекстов 5.4, 8.1, 12).

#### Scenario: Переранжирование топ-25 кандидатов и точная запись `retrieval_log`
- **WHEN** в Cortex включён `llm.reranker_model` и выполняется `POST /v1/context/search` с `limit = 6`
- **THEN** `ContextStore.search` передаёт до 25 кандидатов RRF в `RerankerClient`, формирует финальный топ-6 с сохранением флагов `verified`/`expired`, записывает итоговые `chunk_ids` в `mb_context.retrieval_log` и возвращает `reranked: true`

#### Scenario: Таймаут или ошибка сервиса реранкера не ломают поиск
- **WHEN** сервис реранкера отвечает с ошибкой `503` или превышает таймаут `2.5s`
- **THEN** поиск мгновенно деградирует к ранжированию RRF, возвращает валидные чанки с `reranked: false` и не прерывает ответ агента
