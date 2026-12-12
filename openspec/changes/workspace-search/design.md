# Design

## Context

Мотивация и состав изменений зафиксированы в `proposal.md`. В текущем состоянии `megabrain-core`:

- В PostgreSQL 17 (БД `megabrain`) применяются миграции `packages/space/src/migrations/001_space.sql`, `002_shared_spaces.sql` и `003_thread_state.sql` с сервисной ролью `megabrain_space` и изоляцией через `FORCE ROW LEVEL SECURITY` по `current_setting('mb.tenant', true)` (см. `PostgresThreadStateStore` в `packages/space/src/thread-state.ts`).
- Контракт клиент ↔ шлюз (`megabrain.v1`) описан Zod-схемами в `packages/contracts/src/protocol.ts`; внутренний контракт Cortex (`InternalUserSpaces`, `CortexEvent`) — в `packages/contracts/src/cortex.ts` и `packages/auth/src/cortex-client.ts`.
- Шлюз (`packages/gateway/src/connection.ts`, `space-access.ts`, `revocation-feed.ts`) проверяет членство в Space через `CortexSpaceAccess` с Redis-кешем и подпиской на канал `mb:space-revoked`. При этом `packages/worker/src/cortex-events.ts` публикует `mb:space-revoked` для `space.member_removed` и `space.archived`, но ещё не публикует отзыв при `user.disabled`.
- `SpaceFiles` (`packages/gateway/src/space-files.ts`) при загрузке клиентских PDF/DOCX/XLSX сначала вызывает `POST /v1/uploads/:uploadId/confirm`, а затем пишет извлечённый текст в `.derived/{path}.txt` через `POST /v1/files/write`.
- Долгоживущий личный `agentWorkflow` (`packages/workflows/src/agent/agent-workflow.ts`) защищён тестами воспроизведения сохранённых историй (`packages/workflows/src/replay.test.ts`); `spaceThreadWorkflow` публикует канонические сообщения (`thread.message`, `assistant.message`) через `publishStream` (`packages/activities/src/run/stream-sink.ts`).
- По зависимостям монорепозитория `@megabrain/stream` не зависит от `pg`, `@megabrain/gateway` и `@megabrain/activities` зависят от `@megabrain/stream`, а `@megabrain/space` зависит от `@megabrain/stream` и `pg`. В `packages/worker/src/config.ts` и `main.ts` переменная `MB_SPACE_DB` сейчас не прокидывается (используется только в `scripts/dev-stack.ts`).

## Goals / Non-Goals

**Goals:**

- Единый серверный индекс в существующей БД `megabrain` (PostgreSQL 17) без новых инфраструктурных сервисов.
- Абстракция `WorkspaceSearchStore`, позволяющая на этапе 2+ добавить гибридный векторный поиск (`pgvector`) или внешний движок без изменений в протоколе `megabrain.v1` и клиенте.
- Строгая безопасность: RLS по `mb.tenant`, серверное вычисление `allowedScopes` по активным пространствам Cortex, мгновенная инвалидация кеша при отзыве доступа, отсутствие сырого HTML в сниппетах, соблюдение Two-Tier Privacy.
- Высокая релевантность для русского и английского языков, префиксов, опечаток и точных кодов/идентификаторов.
- 100% прохождение Temporal replay-тестов и минимальная нагрузка на горячий путь переписки.

**Non-Goals:**

- Векторный/семантический поиск (`pgvector`, `space.search@1`), поиск по локальным файлам `fs.*`, OCR по растровым изображениям, поиск по архивным пространствам и внешний поисковый кластер (зафиксировано в `proposal.md` как отложенное на этап 2+).
- Изменения в других репозиториях (`megabrain-client`, `megabrain-cortex`) — в данном change фиксируется канонический контракт и реализация в `megabrain-core` (включая `@megabrain/cortex-stub`).

## Decisions

### 1. Единая таблица `search_documents` в PostgreSQL 17 (`004_workspace_search.sql`)

**Решение:** Добавить миграцию `packages/space/src/migrations/004_workspace_search.sql` по шаблону `003_thread_state.sql`:

- Расширение: `CREATE EXTENSION IF NOT EXISTS pg_trgm;`.
- Таблица `search_documents`:
  - Идентификация и область: `tenant text NOT NULL`, `scope text NOT NULL` (`personal:{userId}` или `shared:{spaceId}`), `entity_type text NOT NULL CHECK (entity_type IN ('conversation', 'personal_message', 'thread', 'thread_message', 'file'))`, `entity_id text NOT NULL`, первичный ключ `(tenant, scope, entity_type, entity_id)`.
  - Ссылки на сущности и метаданные: `space_id text` (сырой `spc_...` из Cortex или `NULL` для `personal`), `conversation_id text`, `thread_id text`, `message_id text`, `message_seq integer`, `file_path text`, `media_type text`, `report_path text`.
  - Контент и атрибуция: `title text NOT NULL DEFAULT ''`, `body text NOT NULL DEFAULT ''`, `author_kind text`, `author_id text`, `author_name text`, `updated_at timestamptz NOT NULL DEFAULT now()`.
  - Хранимые генерируемые `tsvector`-колонки (веса `A` для `title`, `B` для `body`):
    - `tsv_ru tsvector GENERATED ALWAYS AS (setweight(to_tsvector('russian', coalesce(title, '')), 'A') || setweight(to_tsvector('russian', coalesce(body, '')), 'B')) STORED`
    - `tsv_en tsvector GENERATED ALWAYS AS (setweight(to_tsvector('english', coalesce(title, '')), 'A') || setweight(to_tsvector('english', coalesce(body, '')), 'B')) STORED`
    - `tsv_simple tsvector GENERATED ALWAYS AS (setweight(to_tsvector('simple', coalesce(title, '')), 'A') || setweight(to_tsvector('simple', coalesce(body, '')), 'B')) STORED`
- Индексы:
  - GIN: `tsv_ru`, `tsv_en`, `tsv_simple`, `title gin_trgm_ops`, `body gin_trgm_ops`.
  - B-tree: `(tenant, scope, entity_type, updated_at DESC)`, `(tenant, scope, thread_id)`, `(tenant, scope, conversation_id, message_seq)`.
- Безопасность: `ALTER TABLE search_documents ENABLE ROW LEVEL SECURITY`, `FORCE ROW LEVEL SECURITY`, политика `search_tenant` с условием `tenant = current_setting('mb.tenant', true)` на `USING` и `WITH CHECK`, `GRANT SELECT, INSERT, UPDATE, DELETE ON search_documents TO megabrain_space`.

**Альтернативы:**
- Отдельный поисковый кластер (OpenSearch/Meilisearch) — отвергнут для этапа 1 из-за усложнения on-prem развёртывания, дублирования контроля доступа и лишних точек отказа.
- Отдельные таблицы под каждый тип сущности — усложняют сквозное ранжирование, пагинацию и агрегацию `totalByCategory` в одном SQL-запросе.

### 2. Разделение интерфейса `WorkspaceSearchStore` и реализация `PostgresWorkspaceSearchStore`

**Решение:** По аналогии с `ThreadStatePort` / `PostgresThreadStateStore`:
- Интерфейс `WorkspaceSearchStore` (методы `upsert`, `upsertMany`, `deleteDocument`, `deleteThread`, `deleteScope`, `search`, `close`), типы `SearchDocumentInput`, `SearchStoreQuery`, `SearchStoreResult`, `MemoryWorkspaceSearchStore` (для быстрых модульных тестов шлюза и activities без Postgres) и чистые функции построения безопасных plain-text сниппетов и диапазонов подсветки размещаются в `@megabrain/stream` (`packages/stream/src/workspace-search.ts`).
- `packages/space/src/workspace-search.ts` реэкспортирует `WorkspaceSearchStore` (и сопутствующие типы) и реализует `PostgresWorkspaceSearchStore`, исполняя каждый запрос в транзакции `BEGIN` → `SELECT set_config('mb.tenant', $1, true)` → SQL → `COMMIT`.
- В `packages/worker/package.json` пакет `@megabrain/space` переносится из `devDependencies` в `dependencies`; в `packages/worker/src/config.ts` добавляется опциональное поле `spaceDbUrl` (`MB_SPACE_DB`), а `runtime.ts`, `main.ts` и `scripts/dev-stack.ts` инициализируют и передают `PostgresThreadStateStore` и `PostgresWorkspaceSearchStore` в activities, Space-сервер и шлюз.

**Альтернативы:** Подключение `@megabrain/space` напрямую в `@megabrain/gateway` и `@megabrain/activities` — отвергнуто, так как `@megabrain/space` зависит от `@megabrain/stream`, `pg`, `fastify` и бинарных парсеров документов, что утяжелило бы шлюз и создало риск циклических зависимостей.

### 3. Двуязычный запрос, ранжирование и безопасные сниппеты без HTML

**Решение:**
- Запрос пользователя (`1..200` символов) очищается от управляющих символов и нормализуется.
- В `PostgresWorkspaceSearchStore.search`:
  - Фильтр безопасности обязателен: `tenant = $1 AND scope = ANY($2::text[])` (при пустом `allowedScopes` запрос немедленно возвращает 0 хитов без обращения к БД).
  - Условие совпадения объединяет три канала:
    1. Двуязычный FTS (`tsv_ru @@ websearch_to_tsquery('russian', q)` OR `tsv_en @@ websearch_to_tsquery('english', q)` OR `tsv_simple @@ websearch_to_tsquery('simple', q)`), плюс префиксный `to_tsquery` (`token:*`) для последнего/незавершённого слова.
    2. Триграммный канал (`pg_trgm`: `title % q OR body % q OR word_similarity(q, title) >= 0.35 OR word_similarity(q, body) >= 0.35`) для запросов длиной ≥ 3 символов (опечатки, подстроки, технические ID вроде `INV-2026-042`).
    3. Для коротких запросов (1–2 символа) или точных подстрок — экранированный `ILIKE '%' || escape(q) || '%'` по `title`/`body`.
  - Ранжирование: `score = greatest(ts_rank_cd(tsv_ru, ...), ts_rank_cd(tsv_en, ...), ts_rank_cd(tsv_simple, ...)) * 2.0 + title_match_bonus + greatest(word_similarity(q, title) * 1.5, word_similarity(q, body)) + recency_boost`.
  - В одном проходе (или парой лёгких запросов в одной транзакции) вычисляются `totalByCategory` (агрегация `GROUP BY entity_type` без `LIMIT`/`OFFSET`, маппинг `conversation`/`personal_message` → `chats`, `thread`/`thread_message` → `threads`, `file` → `files`) и срез хитов с учётом `types`, `limit` и `offset`.
- Сниппеты и подсветки строятся в TypeScript по сырым plain-text `title` и `body` (без `ts_headline` с HTML-тегами):
  - Ищется наиболее плотное окно длиной ~160 символов вокруг первого совпавшего токена/подстроки, обрезается по границам слов с многоточием `…`.
  - Вычисляются непересекающиеся, отсортированные диапазоны `{ start, end }` для `titleHighlights` и `snippetHighlights` строго в пределах `[0, str.length]`. Ни один HTML-тег не генерируется.

**Альтернативы:** Использование `ts_headline(..., 'StartSel=<mark>, StopSel=</mark>')` — отвергнуто, так как смешивает текст документа с HTML-разметкой, требует экранирования и создаёт риск XSS при отображении в клиенте.

### 4. Серверный контроль прав, кеш активных пространств и мгновенный отзыв

**Решение:**
- В `packages/contracts/src/cortex.ts` схема элемента `InternalUserSpaces.spaces[]` (`UserSpaceSummary`) расширяется опциональными полями `slug: z.string().min(1).optional()` и `description: z.string().optional()`. Аналогично обновляются `@megabrain/auth` (автоматически через импорт `InternalUserSpaces`) и `@megabrain/cortex-stub` (`config.ts`, `server.ts`).
- `SpaceAccessPort` / `CortexSpaceAccess` (`packages/gateway/src/space-access.ts`) расширяется методом `listActiveSpaces(tenant, userId): Promise<UserSpaceSummary[]>`:
  - Читает Redis-ключ `mb:user-spaces:{tenant}:{userId}` (TTL 60 с); при промахе вызывает `cortex.listUserSpaces(userId)`, фильтрует строго `s.status === "active"` и кеширует результат.
  - Инвалидация: `invalidateUserSpaces(tenant, userId?)` удаляет ключ конкретного пользователя или сканирует `mb:user-spaces:{tenant}:*` при архивации пространства.
- Отзыв прав по `mb:space-revoked`:
  - В `packages/stream/src/revocations.ts` `SpaceRevocationMessage.kind` расширяется значением `"user_disabled"`.
  - В `packages/worker/src/cortex-events.ts` ветка `case "user.disabled"` дополнительно публикует `{ kind: "user_disabled", tenant: e.tenant, spaceId: "*", userId: e.userId }` в `SPACE_REVOKED_CHANNEL`.
  - В `packages/gateway/src/server.ts` метод `gateway.revokeSpace(msg)`:
    - всегда инвалидирует `mb:space-member:*` и `mb:user-spaces:*` (`userId` для `member_removed` / `user_disabled`; всех пользователей тенанта для `archived`);
    - для `user_disabled` дополнительно закрывает активные WS-подключения пользователя с `CLOSE_REVOKED` (`forbidden`, `"user was disabled"`).
- Обработка `search.query` в `packages/gateway/src/connection.ts`:
  - Шлюз никогда не принимает от клиента перечень доступных пространств.
  - Запрашивает `activeSpaces = await spaceAccess.listActiveSpaces(tenant, userId)`.
  - Определяет `allowedScopes`:
    - без `spaceId`: `["personal:" + userId, ...activeSpaces.map(s => "shared:" + s.id)]`;
    - `spaceId === "personal"`: `["personal:" + userId]`;
    - `spaceId === "spc_..."`: если есть в `activeSpaces` → `["shared:" + spaceId]`; иначе немедленно отвечает `search.results` с пустым `hits: []`, нулевыми `totalByCategory` и `hasMore: false` (не раскрывая существование чужого или архивного пространства).
  - Поиск по самим пространствам (`kind: "space"`): выполняется в памяти шлюза по `activeSpaces` (если `spaceId !== "personal"` и фильтр `types` не исключает `"space"`, а при указанном конкретном `spaceId` — только по этому пространству). Сравниваются `title`, `slug`, `description`, рассчитываются `score`, `snippet` (из `description` или `slug`), `titleHighlights`, `snippetHighlights`. Это полностью исключает рассинхронизацию метаданных пространств между Cortex и БД `megabrain`.
  - Слияние результатов: если `types` включает только `"space"`, запрос в Postgres не выполняется; иначе шлюз запрашивает `workspaceSearch.search(...)` с достаточным окном `limit + offset` (с учётом числа совпавших пространств), объединяет хиты, обогащает `spaceTitle`/`spaceRole` из `activeSpaces` map, суммирует `totalByCategory`, сортирует по `(score DESC, updatedAt DESC)` и применяет `offset`/`limit`, вычисляя `hasMore`.

### 5. Потоковая индексация и извлечение текста

**Решение:**
- **Личные чаты (`packages/workflows/src/agent/agent-workflow.ts`, `packages/activities/src/run/stream-sink.ts`):**
  - Вводится патч-маркер `const SEARCH_INDEX_PATCH = "search-index-v1";` и опциональное поле `personalMeta` в `StreamPublish` (`packages/workflows/src/agent/types.ts`) или dedicated activity `indexPersonalTurn` на очереди `system`, вызываемая только при `isHarness && patched(SEARCH_INDEX_PATCH)`.
  - При старте хода пользователя (`messages.push({ role: "user", content: withAttachments(...) })`) индекс получает:
    - документ `conversation` (`scope: "personal:" + userId`, `entity_id: conversationId`, `title: conversationTitle(messages)`, `body: ""`);
    - документ `personal_message` (`entity_id: `${conversationId}:${userMsgIdx}``, `message_id: String(userMsgIdx)` — точно совпадает с `ShownMessage.id` в `toShownMessages()`, `message_seq: shownSeq`, `title: conversationTitle(messages)`, `body`: текст из `splitAttachments(content).text` + имена вложений через пробел, без тегов `<attachments>` и служебной подсказки модели).
  - При завершении ответа ассистента (`runTurn`, `outcome.kind === "limit"`, `outcome.kind === "failed"`): через `publishStream` с `personalMeta` (для существующих вызовов `publish([{ type: "assistant.message", ... }])` это вообще не добавляет новой activity в историю, а для старта пользовательского хода защищено `patched("search-index-v1")`) индексируется ответ `personal_message` (`message_id: String(assistantMsgIdx)`, `message_seq: shownSeq`) и обновляется `updated_at` записи `conversation`.
- **Треды Space (`packages/activities/src/run/stream-sink.ts`, `packages/gateway/src/connection.ts`, `packages/workflows/src/space/space-thread-workflow.ts`):**
  - В `connection.ts` при `threads.create` выполняется `workspaceSearch?.upsert` для сущности `thread` (`scope: "shared:" + spaceId`, `entity_id: thread.id`, `title: thread.title`).
  - В `stream-sink.ts` при `publishStream` с `thread.message` или `assistant.message` (где заданы `spaceId`, `threadId`, `seq`) выполняется best-effort `upsertMany`:
    - обновляется `thread` (`entity_id: threadId`, `title`, `updated_at`);
    - записывается `thread_message` (`entity_id: `${threadId}:${e.seq}``, `message_id`: `e.messageId` для `thread.message` и `e.runId ?? e.responseId` для `assistant.message` для совпадения с `ShownMessage.id`, `message_seq: e.seq`, `title: threadMeta.title`, `body`: текст сообщения + имена вложений, `author_kind`/`author_id`/`author_name`).
  - При `threads.delete` в `connection.ts` (и при архивации/отмене треда в `spaceThreadWorkflow` с защитой `patched("search-index-v1")` либо через activity архивации) вызывается `workspaceSearch.deleteThread(tenant, spaceId, threadId)`, удаляющий все строки с данным `thread_id` (`entity_type IN ('thread', 'thread_message')`).
- **Файлы и артефакты (`packages/space/src/text-extract.ts`, `packages/space/src/server.ts`):**
  - Модуль `packages/space/src/text-extract.ts` (константа `MAX_INDEX_TEXT_BYTES = 256 * 1024`, UTF-8 безопасное усечение):
    - Текстовые/кодовые форматы (`text/*`, `application/json`, `application/xml`, `application/javascript`, `application/typescript`, `application/x-yaml`, а также по расширению `.md`, `.txt`, `.csv`, `.tsv`, `.json`, `.yaml`, `.yml`, `.xml`, `.sql`, `.ts`, `.tsx`, `.js`, `.jsx`, `.py`, `.go`, `.rs`, `.sh`, `.css`, `.env`, `.toml`, `.ini`).
    - HTML (`text/html`, `.html`/`.htm`): `htmlToText` удаляет комментарии и блоки `<script>`, `<style>`, `<noscript>`, `<template>`, `<svg>`, `<iframe>`, `<head>`, декодирует сущности, возвращает `{ title, text }`.
    - PDF (`%PDF` / `application/pdf` / `.pdf`): `unpdf` (`getDocumentProxy` + `extractText`).
    - DOCX (`PK..` / `wordprocessingml` / `.docx`): `mammoth.extractRawText`.
    - XLSX (`PK..` / `spreadsheetml` / `.xlsx`): `exceljs` (`Workbook.xlsx.load`, обход листов, имя листа + текстовые значения ячеек).
    - Неподдерживаемые бинарники (растровые изображения, архивы, видео): возвращают пустой `body`, индексируются по `title`/имени файла и пути.
  - Хуки в `packages/space/src/server.ts` (опциональное `search?: WorkspaceSearchStore` в `SpaceServerOptions`, ошибки индексации логируются и не срывают запись файла):
    - `POST /v1/files/write`:
      - Если `b.path` соответствует `^\.derived\/(.+)\.txt$` → находим активный `origPath` в `files`; если он существует и не удалён, обновляем документ `file:{origPath}` текстом `b.content` (усечённым до 256 KiB), не создавая документа для `.derived/*`.
      - Если `b.path` начинается с `inbox/`, `docs/` или `artifacts/`: извлекаем текст из `b.content`, для `{slug}.html` проверяем наличие парного `{slug}.report.json` и записываем `report_path`; для `{slug}.report.json` при наличии `{slug}.html` обновляем `report_path` у HTML-документа; делаем `upsert` `file:{b.path}`.
    - `POST /v1/uploads/:uploadId/confirm`: если `.derived/{target_path}.txt` уже есть в `files`, читаем его из `objects`; иначе извлекаем текст из уже загруженного буфера `bytes` (если размер ≤ 25 МБ) и делаем `upsert` `file:{target_path}`.
    - `POST /v1/artifacts`: используем `b.title` как `title` (fallback — базовое имя файла), извлекаем текст из `b.content`, определяем парный `report_path` для `{slug}.html`, делаем `upsert` `file:{path}`.
    - `DELETE /v1/files` и `purgeExpiredInbox`: немедленно вызываем `search.deleteDocument(tenant, scope, "file", path)` для удалённых путей (вне `.derived/*`).

### 6. Канонический протокол `search.query` и `search.context` (`packages/contracts/src/protocol.ts`)

**Решение:** Добавить в `packages/contracts/src/protocol.ts` строго типизированные схемы:
- `SearchEntityKind`: `"space" | "conversation" | "personal_message" | "thread" | "thread_message" | "file"`.
- `SearchHighlightSpan`: `{ start: int >= 0, end: int >= 0 }`.
- `SearchQuery` (client → gateway): `{ type: "search.query", requestId, query: string(1..200), types?: SearchEntityKind[], spaceId?: id, limit?: int(1..50, default 20), offset?: int(>=0, default 0) }`.
- `SearchHit`: `{ id, kind: SearchEntityKind, scope: "personal" | "space", spaceId?, spaceTitle?, spaceRole?, conversationId?, conversationTitle?, threadId?, threadTitle?, messageId?, seq?, filePath?, section?: "inbox/" | "docs/" | "artifacts/", mediaType?, reportPath?, title, snippet, titleHighlights: SearchHighlightSpan[], snippetHighlights: SearchHighlightSpan[], author?: { kind: "user" | "agent", id, name? }, updatedAt, score }`.
- `SearchResults` (gateway → client): `{ type: "search.results", requestId, query, totalByCategory: { spaces, chats, threads, files }, hits: SearchHit[], hasMore: boolean }`.
- `SearchContext` (client → gateway): `{ type: "search.context", requestId, scope: "personal" | "space", spaceId?, conversationId?, threadId?, messageId, seq?: int > 0, radius?: int(1..100, default 25) }`.
- `SearchContextResult` (gateway → client): `{ type: "search.context.result", requestId, scope: "personal" | "space", spaceId?, conversationId?, threadId?, focusMessageId, messages: ShownMessage[], hasOlder: boolean, hasNewer: boolean }`.

В `search.context` для `scope === "space"` используется полный массив `snap.messages` (с нормализацией 1-based `seq` до среза окна `radius`), что позволяет переходить даже к ранним сообщениям в тредах длиной более 1000 реплик. Для `scope === "personal"` используется `runtime.conversation(..., { kind: "read", conversationId })` с поиском по `m.id === messageId` (и fallback по `seq`).

### 7. Бэкфилл (`packages/space/src/search-backfill.ts`)

**Решение:** Реализовать идемпотентную функцию `backfillWorkspaceSearch(deps)` и CLI-обёртку:
1. **Файлы и артефакты:** постраничный обход таблицы `files` (`current = true AND deleted_at IS NULL AND path NOT LIKE '.derived/%'`) по тенантам (`set_config('mb.tenant', ...)`), с `LEFT JOIN artifacts` для `title`, проверкой существования `.derived/{path}.txt` (приоритет при чтении из `ObjectStore`) и `{slug}.report.json`, вызовом `extractSearchText` и пакетным `upsertMany`.
2. **Транскрипты (опционально при переданном Temporal `Client`):** перечисление активных `space_thread` и `harness` workflow по search attributes (`tenant = ...`), чтение `threadSnapshotQuery` / `snapshotQuery` + `readConversationUpdate` и идемпотентный `upsertMany` заголовков и сообщений (игнорируя архивные треды).

## Risks / Trade-offs

- **Нагрузка на CPU/память при серверном парсинге крупных PDF/DOCX/XLSX** → В клиентском потоке текст уже извлекается на устройстве и приходит через `.derived/{path}.txt`; для серверного fallback вводится потолок размера бинарного файла (25 МБ) и лимит извлекаемого текста (256 KiB), ошибки парсинга не срывают загрузку файла.
- **Кратковременное отставание индекса при сбое PostgreSQL** → Потоковая индексация в `stream-sink` и `Space` выполняется в режиме best-effort с предупреждением в логах; полное восстановление консистентности обеспечивается идемпотентным бэкфиллом `search-backfill.ts`.
- **Риск поломки детерминизма Temporal replay в `agentWorkflow`** → Все новые ветки с activity-вызовами в workflow закрыты `patched("search-index-v1")`, проверяются существующим набором `packages/workflows/src/replay.test.ts`.
- **Окно 1000 сообщений в `toShownMessages` для архивных личных диалогов** → Для тредов `search.context` режет окно по полному массиву `snap.messages`; для личных чатов на текущем этапе `readConversationUpdate` возвращает до 1000 последних сообщений (если `messageId` за пределами окна, шлюз возвращает `not_found`). При необходимости позже `readConversationUpdate` можно расширить параметром окна через `patched`.
- **Несовпадение `messageId` в `assistant.message` треда и `ShownMessage.id`** → В `stream-sink.ts` для `assistant.message` в треде в качестве `message_id` сохраняется `e.runId ?? e.responseId` вместе с `message_seq = e.seq`, а в `search.context` поиск в треде проверяет `m.id === messageId || (seq !== undefined && m.seq === seq)`, исключая расхождение.

## Migration Plan

1. Применить `packages/space/src/migrations/004_workspace_search.sql` штатной функцией `migrate(MB_SPACE_ADMIN_DB)` (миграция полностью идемпотентна: `IF NOT EXISTS`, `DROP POLICY IF EXISTS`).
2. Задать `MB_SPACE_DB` в конфигурации процессов `worker` / `gateway` и выкатить обновлённые пакеты `megabrain-core` (включая обновлённый `Space`-сервис с `search`).
3. Запустить `search-backfill.ts` для первичной индексации существующих файлов, артефактов и активных диалогов/тредов.
4. Откат: отключение `search` в `SpaceServerOptions` / `ConnectionDeps` возвращает шлюзу ответ `unavailable` на `search.query`/`search.context` без влияния на остальную функциональность; таблица `search_documents` не имеет внешних ключей от других таблиц и может быть очищена или удалена независимо.
