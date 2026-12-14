# context-retrieval Specification

## ADDED Requirements

### Requirement: Серверный расчёт `EffectiveContextPlan` и строгая изоляция личного контекста
Разрешённые скоупы поиска SHALL вычисляться сервером из проверенного capability-токена (`sub`, `tenant`, `space_id?`, `dept_ancestors[]`); агент MUST NOT подменять их аргументами. В личном чате доступны `[personal:{userId}, dept:*, company:{tenant}]`; в общем Space — `[shared:{spaceId}, dept:*, company:{tenant}]`, а `personal:{userId}` MUST NOT включаться никогда.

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
`POST /v1/context/search` SHALL объединять лексический (`tsvector`/`pg_trgm`) и векторный (`halfvec` + `hnsw.iterative_scan`) отбор через RRF с весами уровней (родной тред `1.25` > Space `1.10` > Департамент `1.05` > Компания `1.00`, +`0.20` за `verified`), возвращать чанки с `anchor` и `untrusted: true` и логировать ID выборки в `mb_context.retrieval_log`.

#### Scenario: Гибридный поиск находит и точный номер договора, и смысловой перефраз
- **WHEN** пользователь ищет «договор № 2026-481» или «условия отсрочки платежа»
- **THEN** лексическая ветка выводит точное совпадение номера, векторная ветка находит семантически релевантный раздел про «период оплаты после поставки», а RRF возвращает оба с точными якорями `anchor`

### Requirement: Платформенные инструменты `context.search@1`, `context.read@1`, `context.list@1`
Runtime SHALL регистрировать в очереди `space` три платформенных инструмента: `context.search@1` (гибридный поиск с `anchor` и `untrusted: true`), `context.read@1` (чтение фрагмента и соседних блоков по `anchor` из `.derived/`) и `context.list@1` (оглавление источников скоупа со статусами индексации).

#### Scenario: Агент уточняет детали на странице договора через `context.read@1`
- **WHEN** после получения чанка со стр. 4 агент вызывает `context.read@1` для `{ sourceId: "docs/contract.pdf", anchor: { kind: "pdf", page: 4 } }`
- **THEN** инструмент возвращает полный текст страницы 4 (и при `expandSiblings: true` соседних блоков) с флагом `untrusted: true`

#### Scenario: Инструменты работают внутри `AgentWorkflow` без ручного добавления в `AgentSpec`
- **WHEN** в Space запускается агент, в чьей спеке не указан `context.search@1`, но токен полномочий содержит автоподключённые `context.{search,read,list}@1`
- **THEN** `prepareRun` включает их в набор инструментов агента и модель может вызывать их в ходе работы

### Requirement: Cache-safe Ambient Retrieval и структурные цитаты (`citations[]`)
В `agentWorkflow` под `patched("context-ambient-v1")` система SHALL выполнять `retrieveContext` (до 6 чанков / ~3000 токенов) и подмешивать `<context_snippets untrusted="true">` в текущий user-turn, MUST NOT менять `systemPrompt` и MUST NOT хранить тела фрагментов прошлых ходов в истории workflow. Использованные цитаты SHALL публиковаться в `assistant.message` как `citations: CitationRef[]`.

#### Scenario: Ambient retrieval работает незаметно и сохраняет префикс `systemPrompt`
- **WHEN** пользователь задаёт вопрос в треде Space с проиндексированным PDF
- **THEN** `systemPrompt` остаётся неизменным между ходами, в текущий user-turn подмешиваются релевантные чанки `<context_snippets untrusted="true">`, а событие `assistant.message` содержит массив `citations[]` со ссылками на конкретные страницы PDF

#### Scenario: Replay старых workflow без слома детерминизма
- **WHEN** Temporal воспроизводит историю `agentWorkflow`, начатого до релиза `space-context-stage-1`
- **THEN** проверка `patched("context-ambient-v1")` возвращает `false` для старых ходов и replay завершается без `NondeterminismError`

### Requirement: Защита от prompt injection через taint-флаг `untrustedContextReadInTurn`
`ApprovalContext` SHALL включать флаг `untrustedContextReadInTurn`, выставляемый при попадании в ход фрагментов шаренного или корпоративного контекста (ambient, `context.search@1`, `context.read@1`). При `untrustedContextReadInTurn === true` любой инструмент с `risk = "external" | "irreversible"` MUST требовать согласования пользователя с `reason: "untrusted_context"`.

#### Scenario: Документ в Space пытается спровоцировать внешнюю отправку
- **WHEN** в текущем ходе ambient retrieval или `context.search@1` загрузил фрагмент из документа Space, после чего модель вызывает MCP-инструмент с `risk = "external"` (даже если для него стоит `approval = "never"`)
- **THEN** `planApproval` возвращает `{ kind: "ask", scope: "call", reason: "untrusted_context" }`, и выполнение ставится на паузу до подтверждения пользователем

#### Scenario: Read-инструменты после чтения контекста не блокируются
- **WHEN** `untrustedContextReadInTurn === true` и модель вызывает `context.read@1` или `space.read@1` (`risk = "read"`)
- **THEN** `planApproval` разрешает выполнение без лишнего запроса согласования
