# Design

## Context

Мотивация и распределение ответственности с `megabrain-cortex` и `megabrain-client` приведены в `proposal.md`. Текущая архитектура `megabrain-core`:
- `@megabrain/space`: `001_space.sql` использует `(tenant, owner)` и политику RLS `owner_only` (`mb.tenant`, `mb.owner`); `ObjectStore.key(tenant, owner, path)` строит путь `space/{tenant}/{owner}/{path}`; `buildSpaceServer` принимает только capability-токен запуска `CapabilityTokenClaims` и различает лишь `c.harness` (`agent.id === "harness"`) vs агент фермы.
- `AgentWorkflow`: в режиме `harness` жёстко привязан к `harness/{tenant}/{userId}` и проверяет `userId === input.userId` в обработчиках обновлений; в режиме `farm` отправляет поток событий в `harness/{tenant}/{userId}`.
- `StreamHub`: уже умеет мультиплексировать произвольные `streamKey` через единый `XREAD`-цикл, но `ClientConnection` хранит единственную подписку `this.unsubscribeStream` на `this.harnessId`.
- `cortex-events.ts`: дедуплицирует события `mb.cortex.events` в Redis (`mb:cortex-event:{id}`) и рассылает Temporal-сигналы `cancelSignal`/`permissionsChangedSignal` по поисковым атрибутам + публикует `device.revoked` в Redis pub/sub для шлюзов.

Ограничения:
- На этапе 1 MVP (`megabrain-spaces-concept.md` §10) не включаются: `Compare` веер нескольких агентов, эскалация `steered`, taint-флаг `spaceReadInTurn`, общие `Collections`/`Datasets` и сервисные агенты по расписанию — однако интерфейсы (`SpaceThreadWorkflow`, `AgentRunInput`, `UserMessage`, `artifacts`) закладываются без ломки для этапа 2.
- Пересечение прав `User ∩ Agent ∩ Space` вычисляется в `megabrain-cortex`; `megabrain-core` проверяет токен и членство через внутренние API Cortex (и кэш в Redis с инвалидацией по `mb.cortex.events`) и гарантирует исключение `fs.*` на уровне сборки инструментов запуска.

## Goals / Non-Goals

**Goals:**
- Безопасно обобщить `@megabrain/space` на `personal:{userId}` и `shared:{spaceId}` с миграцией без перезагрузки объектов в S3.
- Реализовать `SpaceThreadWorkflow` как долговечный координатор треда с безтокенным общением людей и запуском одиночных `@agent` на очередях фермы.
- Расширить `StreamHub`/`ClientConnection` до мультиплексирования подписок и добавить полный набор сообщений Space/Threads/Pin в протокол `megabrain.v1`.
- Обеспечить немедленный отзыв доступа и присутствие участников Space через Redis и `mb.cortex.events`.

**Non-Goals:**
- Реализация параллельного `Compare` (при получении `compareAgents` или нескольких `@agent` в MVP этап 1 допустима явная ошибка/ограничение одиночным вызовом или отложение поля до фазы 2 — в MVP поддерживается одиночный `@agent`).
- Реализация `steered`-эскалации и `spaceReadInTurn` (в `SpaceThreadWorkflow` закладывается отслеживание `othersJoinedTurn`, но политика эскалации включается на этапе 2).
- Разработка Cortex-сущностей `Space`/`SpaceMember` (в `megabrain-core` добавляются клиентские схемы в `@megabrain/contracts/cortex` и поддержка в `@megabrain/cortex-stub` для интеграционных тестов).

## Decisions

### 1. Эволюция `@megabrain/space`: `002_shared_spaces.sql`, `SpaceDb`, `ObjectStore`, роли
- **Миграция `002_shared_spaces.sql`:**
  - Во все 5 таблиц (`spaces`, `files`, `uploads`, `grants`, `artifacts`) добавляется `space_id text`, выполняется backfill `space_id = 'personal:' || owner`, для `spaces` добавляются `kind text NOT NULL DEFAULT 'personal'` и `owner_user text` (`owner_user = owner`).
  - Первичный ключ `spaces` переключается на `(tenant, space_id)`, обновляются уникальные/поисковые индексы (`files_current_path`, `files_prefix`, `uploads`, `grants_run`) на `space_id` вместо `owner` (колонку `owner` можно сделать nullable или временно заполнять для переходной совместимости, если нужно, но политики RLS `owner_only` заменяются на `space_scoped`: `tenant = current_setting('mb.tenant', true) AND space_id = current_setting('mb.space', true)`).
  - В `artifacts` добавляются `pinned boolean NOT NULL DEFAULT false`, `pinned_by text`, `pinned_at timestamptz`, `thread_id text`, `tags jsonb NOT NULL DEFAULT '[]'`.
- **Обратная совместимость `SpaceDb` и `ObjectStore`:**
  - `SpaceDb.as(tenant, spaceId, fn)` выставляет `mb.tenant` и `mb.space`. Если вызывающий передал голый `userId` без префикса (`personal:` / `shared:`), нормализатор `toSpaceId(ownerOrSpaceId)` трактует его как `personal:{userId}`.
  - `ObjectStore.key(tenant, spaceId, path)`: для `spaceId.startsWith("personal:")` формирует `space/{tenant}/{userId}/{path}` (сохраняя 100% старых S3-ключей), а для `shared:{id}` — `space/{tenant}/spaces/{id}/{path}`.
- **Авторизация участников и агентов в `buildSpaceServer`:**
  - `CapabilityTokenClaims` (`packages/contracts/src/cortex.ts`) расширяется опциональными `space_id?: string` и `space_role?: "owner" | "editor" | "viewer" | "agent"`.
  - Для HTTP-запросов участников из шлюза шлюз предъявляет space-scoped capability/member-токен (либо получает его от Cortex `/internal/v1/spaces/{spaceId}/members/{userId}` и кэширует в Redis по `(tenant, spaceId, userId, pv)`, сбрасывая при событиях отзыва).
  - `buildSpaceServer` извлекает `spaceId = claims.space_id ?? "personal:" + claims.sub` и `role`:
    - `personal:*` + `harness` → полные права владельца (как раньше);
    - `shared:*` + `space_role = "owner" | "editor"` → чтение, список, версии, загрузка (`inbox/`, `docs/`), запись, удаление, `artifacts.pin`;
    - `shared:*` + `space_role = "viewer"` → только список, чтение, версии и `download-url` (запись/загрузка/удаление/pin → `403 forbidden`);
    - агент фермы (`agent.id !== "harness"` и нет прав участника-редактора, либо `space_role = "agent"`) → запись только в `artifacts/{agentId}/{runId}/` (с `author_user = claims.sub`) и чтение только по активным `grants` для `run_id`.
  - Новый маршрут `POST /v1/artifacts/:artifactId/pin` (или по `path`) обновляет `pinned`, `pinned_by`, `pinned_at`, `tags` при роли `owner`/`editor`.

### 2. `SpaceThreadWorkflow` и интеграция с `AgentWorkflow`
- **Workflow ID и поиск:** `thread/{tenant}/{spaceId}/{threadId}`, поисковые атрибуты `SA_TENANT`, `SA_KIND = "space_thread"`, `SA_SPACE = spaceId`, `SA_STATUS`. Очередь: отдельная или `harness`-очередь воркера.
- **Состояние и долговечность:** хранит `messages` (с `author: { kind, id, name, agentVersion? }`, `id`, `text`, `attachments`, `ts`), `seenMessageIds`, `activeRuns: Map<runId, { userId, agentId, othersJoinedTurn }>`, `archived`/`locked` флаг; при превышении `INLINE_TRANSCRIPT_BYTES` выгружает транскрипт в S3 (`storeTranscript`/`loadTranscript`) перед `Continue-As-New` с переносом `CarriedState`.
- **Обработка сообщений:**
  - `threadMessageSignal`: дедупликация по `clientMessageId`, проверка прав участника (`owner`/`editor` — проверка выполняется на входе в шлюзе и подтверждается при вызове). Если `activeRuns` не пуст и автор сообщения отличается от инициатора активного запуска — выставляется `othersJoinedTurn = true` у активного запуска (сигналом или в состоянии треда).
  - Если в `mentions` нет `agent:{id}`: сообщение добавляется в историю треда и публикуется в `RedisStreamPort` (`streamKey = workflowId`) как событие потока (`thread.message` / `ShownMessage`), без вызова LLM.
  - Если указан `agent:{id}`: activity `dispatchSpaceAgentRun` (очередь `system`) запрашивает токен полномочий `POST /internal/v1/runs` с `{ runId, userId, agentId, version, spaceId, threadId }`, создаёт гранты в `@megabrain/space` (для `shared:{spaceId}`) на приложенные `attachments`, и стартует дочерний `agentWorkflow` с `kind: "farm"`, `spaceId`, `threadId`, `streamKey: workflowId`, `parent: { workflowId, taskId: runId }`, поисковыми атрибутами `SA_SPACE = spaceId` и `SA_AGENT = agentId`.
  - По завершении дочернего `agentWorkflow` шлёт `taskResultSignal` в `SpaceThreadWorkflow`, который записывает ответ агента в историю треда с `author: { kind: "agent", id: agentId, name, agentVersion }` и публикует `assistant.message` (с `author`, `spaceId`, `threadId`, `runId`) в поток треда.
- **Изоляция `fs.*`:** В `prepareRun` / `turnTools` (`packages/activities/`), если у запуска задан `spaceId`, `deviceId` игнорируется, а любые локальные инструменты `fs.*` исключаются из `RunSetup.tools` (дополнительный рубеж обороны поверх Cortex).
- **Обработка `space.archived`:** При получении `cancelSignal` от `handleCortexEvent` `SpaceThreadWorkflow` помечает себя завершённым/заархивированным, отменяет активные дочерние запуски и отклоняет новые сообщения.

### 3. Протокол `megabrain.v1`, `ClientConnection` и `SpacePresence`
- **Контракты (`packages/contracts/src/protocol.ts`):**
  - Клиент → шлюз: `SpaceSubscribe { type: "space.subscribe", spaceId, threadId, cursor? }`, `SpaceUnsubscribe { type: "space.unsubscribe", spaceId, threadId }`, `ThreadsList { type: "threads.list", requestId, spaceId }`, `ThreadsCreate { type: "threads.create", requestId, spaceId, title }`, `ThreadsRead { type: "threads.read", requestId, spaceId, threadId }`, `ArtifactsPin { type: "artifacts.pin", requestId, spaceId, artifactId, pinned, tags? }`.
  - Расширения существующих сообщений: `UserMessage` (+ `spaceId?`, `threadId?`, `mentions?: string[]`), `FilesList`/`FilesUpload`/`FilesUploadConfirm`/`FilesDownload`/`FilesDelete` (+ `spaceId?`).
  - Шлюз → клиент: `AuthorAttribution = { kind: "user" | "agent", id, name, agentVersion? }`; добавляется в `ShownMessage`, `AssistantMessage`, `AssistantDelta`, `AssistantReset`, `ToolStarted`, `ToolFinished`, `ApprovalRequest`, `ApprovalResolved`, `TaskUpdate`, а также новое событие потока `ThreadMessage` (`type: "thread.message"`, `cursor`, `messageId`, `spaceId`, `threadId`, `author`, `text`, `attachments?`); ответы `ThreadsListing`, `ThreadCreated`, `ThreadTranscript`, `ArtifactPinned`.
  - **Альтернатива для `user.message`:** вводить отдельный тип `thread.message` для отправки с клиента вместо расширения `user.message`. Отклонено: расширение `user.message` опциональными `spaceId`/`threadId`/`mentions` даёт единый входной конверт и упрощает эволюцию клиента, при этом `stream`-событие `thread.message` чётко обозначает человеческую реплику в ленте треда.
- **Мультиплексирование в `ClientConnection` (`packages/gateway/src/connection.ts`):**
  - Заменить одиночный `unsubscribeStream` на `subscriptions: Map<string, () => void>` (ключ — `streamKey`).
  - При `stream.resume` восстанавливается подписка на `this.harnessId`; при `space.subscribe` проверяется членство пользователя в `spaceId` (через `SpaceAccessPort` → Cortex internal API `/internal/v1/spaces/{spaceId}/members/{userId}` с Redis-кэшем), затем вызывается `hub.subscribe(threadStreamKey, cursor, ...)` с отдачей `stream.snapshot` (содержащего `spaceId`, `threadId`) при `stale: true`.
  - Переписка в потоке `space` доставляет `approval.decision` в указанный `requestId.split("|")[0]` (`AgentWorkflow`), а `TemporalRuntime.controlTask` разрешает отмену/паузу в Space-запусках инициатору или владельцу/редактору по проверке Cortex/атрибутов.
- **Space Presence (`packages/stream/src/presence.ts`):**
  - Отдельный класс `SpacePresenceRegistry` (или расширение с префиксом `mb:space-presence:`): ключ `mb:space-presence:{tenant}:{spaceId}`, поля `{userId}:{connectionId}` или `{userId}` с `HEXPIRE` TTL (60 с), продление по таймеру `ClientConnection` и очистка при `space.unsubscribe` / закрытии сокета.

### 4. События `mb.cortex.events` и мгновенный отзыв
- В `packages/contracts/src/cortex.ts` добавить 4 варианта `CortexEvent`: `space.member_removed`, `space.member_role_changed`, `space.roster_changed`, `space.archived`, плюс схемы внутренних ответов Cortex `/internal/v1/spaces/{spaceId}`, `/internal/v1/spaces/{spaceId}/members/{userId}`, `/internal/v1/users/{userId}/spaces` и опциональные `spaceId`, `threadId` в `AuthorizeRunRequest`.
- В `packages/worker/src/cortex-events.ts`:
  - `space.member_removed` → `signalAll` по `tenant = ... AND space = ... AND owner = ...` с `cancelSignal` + публикация в Redis pub/sub канал `mb:space-revoked`.
  - `space.member_role_changed` → `signalAll` по `tenant = ... AND space = ...` (или с `owner = ...`) с `permissionsChangedSignal` + публикация в `mb:space-revoked` (для сброса кэша ролей и отключения write-действий при понижении до `viewer`).
  - `space.roster_changed` → `signalAll` по `tenant = ... AND space = ...` с `permissionsChangedSignal`.
  - `space.archived` → `signalAll` по `tenant = ... AND space = ...` с `cancelSignal` + публикация в `mb:space-revoked`.
- В `packages/gateway/src/revocation-feed.ts` и `server.ts`: подписка на `mb:space-revoked` немедленно сбрасывает кэш доступа и отписывает/закрывает активные `space.subscribe` потоки затронутых пользователей.

## Risks / Trade-offs

- **[Миграция PK `spaces` и `owner` → `space_id` на непустой БД]** → Выполнять `002_shared_spaces.sql` транзакционно, с `IF NOT EXISTS` / идемпотентным backfill; сохранить временный хелпер преобразования `userId` → `personal:{userId}` на границе `SpaceDb` и `ObjectStore`.
- **[Гонки между `space.member_removed` и кэшем членства в шлюзе]** → Кэш членства в Redis имеет короткий TTL и принудительно инвалидируется по каналу `mb:space-revoked` при обработке `mb.cortex.events`; токен запуска в Cortex проверяется повторно при `AuthorizeRunRequest`.
- **[Вызов `AgentWorkflow` из `SpaceThreadWorkflow` и переполнение истории треда]** → Выгружать транскрипт треда в S3 (`storeTranscript`) при превышении порога 256 КБ, аналогично `agent-workflow.ts`, и ограничивать окно контекста, передаваемое в дочерний `AgentWorkflow`.
- **[Зависимость от `SA_SPACE` из `agent-observability-events`]** → Использовать ту же константу `SA_SPACE` (`space`); при совместной реализации изменения в `temporal-init.sh` и `system.ts` полностью согласованы.

## Migration Plan

1. Применить `002_shared_spaces.sql` (создаёт `space_id`, переносит `owner` → `personal:{owner}`, включает RLS `space_scoped`, добавляет колонки `artifacts`).
2. Обновить контракты (`protocol.ts`, `space.ts`, `cortex.ts`) и `cortex-stub`.
3. Обновить `@megabrain/space`, `@megabrain/stream`, `@megabrain/workflows` (`SpaceThreadWorkflow`), `@megabrain/worker` (`cortex-events.ts`) и `@megabrain/gateway`.
4. Прогнать `protocol-doc.int.test.ts` (обновив `docs/protocol/`), `space.int.test.ts`, `gateway.int.test.ts`, `cortex-events.int.test.ts`.
