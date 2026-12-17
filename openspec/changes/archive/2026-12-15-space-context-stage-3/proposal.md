# Proposal

## Why

На этапах 1 и 2 (`space-context-stage-1`, `space-context-stage-2`) Space научился автоматически индексировать документы, растровые изображения, сканы PDF и фоновые выжимки тредов с гибридным поиском, ambient retrieval и якорными цитатами в рамках одного Space. Однако команды всё ещё не могут собирать тематические подборки источников (например, «Тендер Ромашка» из выбранных договоров, смет и тредов) и контролируемо делиться ими с другим Space, конкретным тредом или личным чатом без дублирования файлов и векторов, с выбором между живой ссылкой (`live`) и замороженным снимком (`snapshot`) и с мгновенным отзывом доступа.

Этап 3 (`space-context-stage-3`, концепт `megabrain-context-concept.md` §§6, 7, 9.2, 10, 12) добавляет в исполняющий контур `megabrain-core` слой именованных контекстов (`mb_context.{contexts,context_members,context_shares,context_snapshots}`), серверное разрешение расшаренных `live`/`snapshot`-грантов в `EffectiveContextPlan`, платформенные инструменты `context.save@1` и `context.share@1` (с принудительным `approval: always` для шаринга), а также Space HTTP API `/v1/contexts/*` и клиентский WS-протокол `contexts.*`.

## What Changes

- **Схема `mb_context` (миграция `002_named_contexts.sql`):** добавление таблиц `mb_context.contexts`, `mb_context.context_members`, `mb_context.context_shares` и `mb_context.context_snapshots` с `FORCE ROW LEVEL SECURITY` по `mb.tenant` и нулём cross-schema FK (полная переносимость между Single-DB и Split-DB `MB_CONTEXT_DB`). Сохранение версий чанков (`is_current = false` вместо удаления), если на версию ссылается активный `context_snapshot` или `pinned_version`.
- **Управление именованными контекстами (ссылочная дедупликация):** CRUD именованных контекстов и управление ссылками (`file`, `prefix`, `thread`, вложенный `context` с рекурсией до глубины 3 и защитой от циклов; слоты `connection`/`dataset` в схеме под этап 4) без копирования векторов. Строгая проверка владения ссылаемым скоупом при добавлении участников.
- **Шаринг `live` и `snapshot` + мгновенный ACID-отзыв:** создание грантов `context_shares` (на целевой `space`, `thread`, `conversation`, `user`, `department`), создание замороженных `context_snapshots` с фиксацией `sourceId@versionId` и `sha256`, запрет перешаривания (`can_reshare = false` по умолчанию), мгновенный отзыв (`revoked_at = now()`), соблюдение `mb:space-revoked`.
- **Расширение `EffectiveContextPlan`, поиска, чтения и превью:** включение активных расшаренных `live` и `snapshot` контекстов в `POST /v1/context/search` (с опциональным фильтром `contextIds[]` и весом `1.15`), `POST /v1/context/read`, `POST /v1/context/list` и `POST /v1/context/blocks` (для открытия цитат расшаренных документов в 60%-сплит превью). Любой хит из расшаренного контекста выставляет `containsSharedContext = true` → `untrustedContextReadInTurn`. Строгий запрет на автоматическое подмешивание `personal:{userId}` и `target_type = 'user'` в общие Space сохраняется.
- **Платформенные инструменты `context.save@1` и `context.share@1`:** добавление в `@megabrain/contracts` (`PLATFORM_CONTEXT_TOOL_KEYS`, `REGISTRY_QUEUES`), `packages/activities` (`contextTools`, `BUILTIN_DESCRIPTORS`, `prepareRun`), `packages/workflows` (`summarizeToolCall`, и defense-in-depth принудительный `{ kind: "ask", scope: "call", reason: "policy" }` в `planApproval` для `context.share@1`).
- **Space HTTP API и Gateway WS-протокол:** эндпоинты `/v1/contexts/*` и `/v1/contexts/active` в `@megabrain/space`, а также WS-команды `contexts.{list,active,get,create,update,members.add,members.remove,share,share.revoke}` в `@megabrain/contracts` и `@megabrain/gateway`.

### Отложено на следующие этапы

- **Этап 4 (Таблицы и живые БД):** профилирование XLSX/CSV, read-only DuckDB в `tools-docs`, `mb_context.datasets`, автоинтроспекция БД `mcp-toolbox` в семантический каталог, инструмент `context.query@1`.
- **Этап 5 (Корпоративный контекст и масштаб):** раздел `/contexts` в Cortex Admin Console, публикация и курирование контекстов `department`/`company`, управление `Verified` и `expires_at` кураторами, фильтрация `sensitivity` по `TenantPolicy`, `llm.reranker_model` и профиль `pgvectorscale`.
- **Отложено (Post-MVP — Аудио / видео ASR):** `llm.stt_model`, очередь `tools-asr`, `.derived/{path}.transcript.json` и `AudioPreviewPane`.

## Capabilities

### New Capabilities
- `named-contexts`: Хранение именованных контекстов, ссылок на источники, шаринг в режимах `live`/`snapshot`, мгновенный ACID-отзыв, Space HTTP API `/v1/contexts/*` и Gateway WS-протокол `contexts.*`.

### Modified Capabilities
- `context-retrieval`: Расширение `EffectiveContextPlan`, поиска/чтения/превью на расшаренные `live`/`snapshot` контексты (с фильтром `contextIds[]` и сохранением всех инвариантов безопасности), а также платформенные инструменты `context.save@1` и `context.share@1` с принудительным `approval: always` для шаринга.

## Impact

- **`packages/contracts`:** расширение `tool-classes.ts` (`CONTEXT_SAVE_TOOL_KEY`, `CONTEXT_SHARE_TOOL_KEY`), `cortex.ts`, `context.ts` (схемы именованных контекстов, участников, шаринга, снимков, `contextIds?` в `ContextSearchRequest`, `sourceScope?`/`versionId?` в `ContextBlocksRequest`), `protocol.ts` (`contexts.*` WS-сообщения).
- **`packages/space`:** новая миграция `src/migrations/context/002_named_contexts.sql`, расширение `context-store.ts` (PG + `InMemoryContextStore` для `contexts`, `context_members`, `context_shares`, `context_snapshots`, сохранение pinned-версий чанков, расширенный `EffectiveContextPlan`) и новые роуты `/v1/contexts/*` в `server.ts`.
- **`packages/activities`:** расширение `tools/context.ts`, `run/catalog.ts` и `run/activities.ts` инструментами `context.save@1` и `context.share@1` (плюс `contextIds?` в `context.search@1`).
- **`packages/workflows`:** защита `context.share@1` в `agent/policy.ts` (`planApproval`), пользовательские подписи вызовов в `agent/agent-workflow.ts`.
- **`packages/gateway`:** расширение `space-files.ts` (`contexts.*` адаптер) и обработчики `contexts.*` в `connection.ts`.
- **Смежные репозитории:** `megabrain-cortex` (регистрация `context.save@1` и `context.share@1` в `tool-registry` и принудительный `approval: always` в `run-authorization`), `megabrain-client` (`<ContextBar>`, вкладка «Контексты», `ShareContextDialog`, IPC и `docs/architecture.md`).
