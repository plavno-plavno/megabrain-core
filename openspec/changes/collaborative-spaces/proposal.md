# Proposal

## Why

Сейчас `megabrain-core` строго однопользовательский: у каждого сотрудника один личный `HarnessWorkflow`, одно изолированное хранилище `space/{tenant}/{user}/` с RLS по `owner` и один поток подписки на соединение шлюза. Командам нужна совместная рабочая область (`Space`), где коллеги переписываются в тредах без лишнего расхода токенов, совместно работают с файлами и артефактами и вызывают агентов из реестра Space с соблюдением прав каждого участника (концепт spaces 1, 2).

## What Changes

- **Эволюция `@megabrain/space` (`002_shared_spaces.sql`, `store.ts`, `server.ts`, `contracts/src/space.ts`):**
  - Обобщение области изоляции `(tenant, owner)` → `(tenant, space_id)` (`personal:{userId}` и `shared:{spaceId}`) с миграцией существующих данных (`backfill`), обновлением индексов и политики RLS `space_scoped` (`tenant = mb.tenant AND space_id = mb.space`).
  - Разделение S3-префиксов: личные пространства остаются в `space/{tenant}/{user}/`, общие — в `space/{tenant}/spaces/{spaceId}/`.
  - Проверка ролей участников (`owner`, `editor`, `viewer`) для HTTP-вызовов от имени участников Space при сохранении правила грантов для агентов фермы.
  - Расширение таблицы `artifacts` колонками `pinned`, `pinned_by`, `pinned_at`, `thread_id`, `tags` и маршрутом закрепления/снятия закрепления.
- **`SpaceThreadWorkflow` и запуск агентов в Space (`packages/workflows/`, `packages/activities/`, `packages/worker/`):**
  - Долгоживущий workflow треда `thread/{tenant}/{spaceId}/{threadId}`, хранящий историю сообщений (с выносом в S3 при `Continue-As-New`) и публикующий события в поток `streamKey = thread/{tenant}/{spaceId}/{threadId}`.
  - Сообщения без `@agent` сохраняются в тред и транслируются участникам **без вызова LLM**.
  - Вызов `@agent` проверяет права `owner`/`editor`, запрашивает токен полномочий в Cortex с `spaceId` и `threadId` (`POST /internal/v1/runs`), запускает дочерний `AgentWorkflow` в режиме фермы со `streamKey` треда и запретом локальных инструментов `fs.*`.
  - Отслеживание вмешательства коллег в активный ход (`othersJoinedTurn`) и реакция `handleCortexEvent` (`packages/worker/src/cortex-events.ts`) на события `space.member_removed`, `space.member_role_changed`, `space.roster_changed`, `space.archived` через поисковый атрибут `SA_SPACE`.
- **Шлюз и протокол `megabrain.v1` (`packages/contracts/src/protocol.ts`, `packages/contracts/src/cortex.ts`, `packages/gateway/`, `packages/stream/`):**
  - Мультиплексирование подписок поверх `StreamHub` (`space.subscribe` / `space.unsubscribe` с независимыми курсорами при сохранении подписки на личный harness по умолчанию).
  - Расширение `user.message` опциональными полями `spaceId`, `threadId`, `mentions`; расширение `files.*` опциональным `spaceId`; новые сообщения `threads.list`, `threads.create`, `threads.read` и `artifacts.pin`.
  - Атрибуция `author` (`{ kind: "user" | "agent", id, name, agentVersion? }`) и контекст `spaceId`, `threadId`, `runId` в `ShownMessage` и `StreamEvent`.
  - Присутствие участников Space в Redis `mb:space-presence:{tenant}:{spaceId}` и мгновенная блокировка отзываемых участников в шлюзе.

### Что отложено на следующие этапы

- **Этап 2 (`megabrain-spaces-concept.md` §10):** параллельный многоагентный веер `Compare` (`compareAgents`) со сравнением карточек бок о бок, эскалация многостороннего согласования `steered` по `othersJoinedTurn`, защита от недоверенного чтения `spaceReadInTurn` (расширение taint-флага по аналогии с `localReadInTurn`), общие `Collections` (`IngestWorkflow`) и `Datasets`, членство в Space на уровне `Department`.
- **Этап 3 (`megabrain-spaces-concept.md` §10):** автономные сервисные агенты Space по расписанию и событиям (`WatchWorkflow`/Redpanda), кросс-Space публикация артефактов, политики хранения и экспорт в SIEM.
- **Вне репозитория:** сущности `Space`/`SpaceMember`/`SpaceAgent`/`SpaceConnection` и пересечение прав `User ∩ Agent ∩ Space` в `megabrain-cortex` (в core обновляются потребительские схемы контракта и заглушка `cortex-stub`), а также UI боковой панели, тредов, ролей файлов и атрибуции в `megabrain-client`.

## Capabilities

### New Capabilities

- `collaborative-spaces`: общие рабочие пространства (`Space`) в `@megabrain/space`, долговечный тред `SpaceThreadWorkflow` с безтокенной перепиской и запуском агентов фермы, мультиплексирование потоков и протокол `megabrain.v1` в шлюзе, присутствие участников и мгновенная реакция на события отзывов из `mb.cortex.events` (реализует фазу 1 MVP `docs/concept/megabrain-spaces-concept.md`).

### Modified Capabilities

<!-- `openspec list --specs` не содержит заархивированных спецификаций; изменения фиксируются в новой capability `collaborative-spaces` с сохранением обратной совместимости личных пространств и harness. -->

## Impact

- Затронутые пакеты: `@megabrain/contracts` (`protocol.ts`, `space.ts`, `cortex.ts`), `@megabrain/space` (`migrations/002_shared_spaces.sql`, `store.ts`, `server.ts`, `docs/api/space.openapi.json`), `@megabrain/stream` (`presence.ts`, `revocations.ts`), `@megabrain/workflows` (новый `space-thread-workflow.ts`, `agent/types.ts`, `agent/agent-workflow.ts`), `@megabrain/activities`, `@megabrain/worker` (`cortex-events.ts`), `@megabrain/gateway` (`connection.ts`, `space-files.ts`, `temporal-runtime.ts`, `server.ts`, `revocation-feed.ts`), `@megabrain/cortex-stub`, `docs/protocol/`.
- Зависимости: использует поисковый атрибут `SA_SPACE` (`space`), вводимый change `agent-observability-events` (или регистрируемый совместно на стенде).
- Обратная совместимость: личные пространства (`personal:{userId}`) мигрируют без повторной загрузки S3-объектов; сообщения протокола без `spaceId`/`threadId` продолжают маршрутизироваться в личный harness и личное пространство.
