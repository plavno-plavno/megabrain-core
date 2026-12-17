# Spec Delta: named-contexts

## Purpose

Определяет именованные контексты знаний в схеме `mb_context` (`contexts`, `context_members`, `context_shares`, `context_snapshots`) без дублирования векторов, режимы шаринга `live` и `snapshot`, мгновенный ACID-отзыв доступа и контракты Space HTTP API `/v1/contexts/*` и Gateway WS `contexts.*` (концепт контекстов 6, 7, 10).

## ADDED Requirements

### Requirement: Изолированная схема именованных контекстов в `mb_context` без дублирования векторов
Система SHALL хранить таблицы `mb_context.contexts`, `mb_context.context_members`, `mb_context.context_shares` и `mb_context.context_snapshots` с `FORCE ROW LEVEL SECURITY` по `mb.tenant` и без внешних ключей на `public.*`. Именованный контекст MUST хранить только ссылки на источники (`file`, `prefix`, `thread`, `context`, а также слоты `connection`/`dataset`), не копируя чанки и векторы (концепт контекстов 5.2, 7).

#### Scenario: Совместимость Single-DB и Split-DB (`MB_CONTEXT_DB`) и изоляция тенантов
- **WHEN** миграция `002_named_contexts.sql` применяется к основной БД Space или к выделенной `MB_CONTEXT_DB`
- **THEN** создаются таблицы `contexts`, `context_members`, `context_shares` и `context_snapshots` с `FORCE ROW LEVEL SECURITY` по `mb.tenant`, без cross-schema FK
- **AND** запрос под `mb.tenant = 'acme'` никогда не видит и не может изменить записи тенанта `globex`

#### Scenario: Один файл входит в несколько именованных контекстов без копирования векторов
- **WHEN** проиндексированный файл `docs/contract.pdf` добавляется в два разных контекста `ctx_a` и `ctx_b`
- **THEN** создаются только две записи в `mb_context.context_members`, а число строк в `mb_context.context_chunks` остаётся неизменным

### Requirement: Управление составом именованного контекста с проверкой владения и защитой от циклов
Создавать, изменять и архивировать контекст и его `context_members` SHALL только `owner`/`editor` скоупа (или агент с одобренным `context.save@1`). Система MUST проверять владение `ref_scope` (либо `can_reshare = true` для вложенного контекста) и ограничивать разворачивание `ref_type = 'context'` глубиной 3 без циклов (концепт контекстов 6, 7, 10).

#### Scenario: Запрет подмены чужого скоупа при добавлении участника
- **WHEN** редактор Space `spc_1` пытается добавить в свой контекст `context_member` с `ref_scope = 'shared:spc_foreign'`
- **THEN** Space-сервис отклоняет запрос с `403 forbidden` и не сохраняет ссылку

#### Scenario: Наблюдатель (`viewer`) может просматривать контексты Space, но не изменять их
- **WHEN** участник Space с ролью `viewer` запрашивает список/детали контекстов Space и затем пытается создать контекст или добавить файл
- **THEN** чтение завершается успешно, а любая мутация отклоняется с `403 forbidden`

#### Scenario: Защита от циклической вложенности контекстов
- **WHEN** контекст `ctx_a` ссылается на `ctx_b`, а `ctx_b` ссылается на `ctx_a` (либо глубина вложенности превышает 3)
- **THEN** разрешение участников завершается детерминированно без бесконечной рекурсии и ограничивается глубиной 3

### Requirement: Шаринг именованных контекстов в режимах `live` и `snapshot` и мгновенный отзыв
Система SHALL поддерживать шаринг контекста в `space`, `thread`, `conversation`, `user` или `department` в режиме `live` или `snapshot` (замороженный `context_snapshot` с `sourceId@versionId` и `sha256`), с `permissions = ['search','read']` и `can_reshare = false` по умолчанию. Отзыв (`revoked_at`) MUST немедленно закрывать доступ, а чанки активных снимков MUST сохраняться при обновлении файла (концепт контекстов 7, 10).

#### Scenario: Живая ссылка (`live`) отражает новые файлы контекста
- **WHEN** контекст `ctx_tender` из Space A расшарен в Space B в режиме `live`, а затем в `ctx_tender` добавляют новый файл `docs/addendum.pdf`
- **THEN** поиск и чтение в Space B сразу начинают находить фрагменты из `docs/addendum.pdf` без повторного шаринга

#### Scenario: Снимок (`snapshot`) изолирует целевой чат от последующих изменений
- **WHEN** контекст `ctx_tender` расшарен в Space B в режиме `snapshot` при версии `v1` файла `docs/offer.pdf`, после чего в Space A загружают `v2` файла и добавляют `docs/secret-draft.pdf` в `ctx_tender`
- **THEN** поиск и чтение в Space B по этому снимку возвращают только версию `v1` файла `docs/offer.pdf` и не видят ни изменений `v2`, ни нового `docs/secret-draft.pdf`

#### Scenario: Мгновенный ACID-отзыв шаринга и комплаенс-удаление файла
- **WHEN** владелец или редактор отзывает грант `csh_1` (`DELETE /v1/contexts/:id/shares/:shareId`)
- **THEN** следующий же запрос поиска, чтения или `POST /v1/context/blocks` из целевого чата/Space немедленно перестаёт видеть источники этого гранта
- **AND** при удалении файла в Space-источнике (`file.deleted`) его чанки удаляются полностью даже из снимков

#### Scenario: Шаринг контекста не обходит Intersection Law для живых БД и MCP
- **WHEN** именованный контекст содержит запись типа `connection` и расшаривается в другой Space
- **THEN** грант `context_shares` открывает только статические источники (`search`, `read`) и не предоставляет доступ к выполнению MCP/SQL-инструментов чужой БД

### Requirement: Space HTTP API `/v1/contexts/*` и Gateway WS-протокол `contexts.*`
Space-сервис SHALL предоставлять авторизованные эндпоинты `/v1/contexts` (список, создание), `/v1/contexts/active`, `/v1/contexts/:id` (детали, обновление/архивация), `/v1/contexts/:id/members` и `/v1/contexts/:id/shares`, а шлюз SHALL проксировать их по клиентским WS-командам `contexts.*` с проверкой членства в Space, отзывов `mb:space-revoked` и проверкой доступа к целевому Space при шаринге (концепт контекстов 10, 11).

#### Scenario: Загрузка активных контекстов для `<ContextBar>` через Gateway WS
- **WHEN** клиент отправляет `contexts.active` для треда `#pricing` Space `spc_1`
- **THEN** шлюз проверяет членство пользователя в `spc_1` и возвращает `contexts.active.result` со списком базовых уровней, адаптивным признаком наличия контекста департамента и активных расшаренных/прикреплённых именованных контекстов (с пометкой `live` или `snapshot` + дата снимка)

#### Scenario: Запрет шаринга в чужой Space через Gateway WS
- **WHEN** пользователь пытается отправить `contexts.share` с `targetType = 'space'` в Space `spc_foreign`, участником которого он не является
- **THEN** шлюз отклоняет запрос с ошибкой `forbidden` до обращения к Space-сервису
