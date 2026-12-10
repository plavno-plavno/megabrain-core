# Tasks

## 1. Контракты протокола, Space и Cortex

- [x] 1.1 Расширить `packages/contracts/src/protocol.ts` (`space.subscribe`, `space.unsubscribe`, `threads.list`, `threads.create`, `threads.read`, `artifacts.pin`, `spaceId`/`threadId`/`mentions` в `user.message`, `spaceId` в `files.*`, `author` и контекст `spaceId`/`threadId`/`runId` в `ShownMessage` и `StreamEvent`, событие потока `thread.message`), `packages/contracts/src/space.ts` (`PinArtifactRequest`, поля закрепления в артефакте) и `packages/contracts/src/cortex.ts` (`space_id`/`space_role` в `CapabilityTokenClaims`, `spaceId`/`threadId` в `AuthorizeRunRequest`, внутренние схемы Space API и 4 события `space.*` в `CortexEvent`); проверить сборку `pnpm --filter @megabrain/contracts build`
- [x] 1.2 Добавить примеры и контрактные тесты в `packages/contracts/src/protocol.test.ts` и `packages/contracts/src/cortex.test.ts` на все новые типы сообщений, атрибуцию `author` и события `space.*`; проверить прогоном `pnpm test -- packages/contracts`
- [x] 1.3 Обновить документацию протокола в `docs/protocol/` и `packages/cortex-stub/` (внутренние маршруты `/internal/v1/spaces/...`, генерация `space.*` событий и `space_id`/`space_role` в токенах); проверить командой `pnpm test:int -- packages/gateway/src/protocol-doc.int.test.ts`

## 2. Эволюция хранилища `@megabrain/space`

- [x] 2.1 Создать миграцию `packages/space/src/migrations/002_shared_spaces.sql` (обобщение `owner` → `space_id` с backfill `personal:{owner}`, `kind`, `owner_user`, индексы, RLS `space_scoped`, колонки `pinned`/`pinned_by`/`pinned_at`/`thread_id`/`tags` в `artifacts`) и обновить `SpaceDb` и `ObjectStore.key` в `packages/space/src/store.ts` (`space/{tenant}/{user}/...` vs `space/{tenant}/spaces/{spaceId}/...`); проверить юнит-тестом `ObjectStore.key` и `pnpm --filter @megabrain/space build`
- [x] 2.2 Обновить `buildSpaceServer` в `packages/space/src/server.ts` для работы с `space_id` и ролями `owner`/`editor`/`viewer`/`agent` (запрет записи/удаления для `viewer`, сохранение правил грантов и папки запуска для агента фермы); проверить сборку `pnpm --filter @megabrain/space build`
- [x] 2.3 Добавить эндпоинт закрепления/снятия закрепления артефактов (`POST /v1/artifacts/:artifactId/pin` с проверкой роли `owner`/`editor`) в `packages/space/src/server.ts`; проверить сборку `pnpm --filter @megabrain/space build`
- [x] 2.4 Расширить `packages/space/src/space.int.test.ts` тестами на миграцию/backfill, изоляцию RLS `space_scoped`, S3-ключи, ролевой доступ `owner`/`editor`/`viewer`/агент и закрепление артефактов; проверить прогоном `pnpm test:int -- packages/space/src/space.int.test.ts`
- [x] 2.5 Обновить `docs/api/space.openapi.json` и `docs/api/space.md` описанием `space_id` и маршрута закрепления артефактов; проверить командой `pnpm lint:api`

## 3. `SpaceThreadWorkflow` и изоляция инструментов

- [x] 3.1 Реализовать `SpaceThreadWorkflow` (`thread/{tenant}/{spaceId}/{threadId}`) в `packages/workflows/src/space/space-thread-workflow.ts` (обработка человеческих сообщений без запуска LLM, дедупликация по `clientMessageId`, публикация `thread.message` с `author`, выгрузка транскрипта в S3 при `Continue-As-New`); проверить сборку `pnpm --filter @megabrain/workflows build`
- [x] 3.2 Добавить в `SpaceThreadWorkflow` и `packages/activities/` запуск дочернего `AgentWorkflow` по `@agent` (`POST /internal/v1/runs` с `spaceId`/`threadId`, создание грантов на вложения, `streamKey = thread/{tenant}/{spaceId}/{threadId}`, обработка `taskResultSignal`, отслеживание `othersJoinedTurn` при репликах коллег в активный ход); проверить сборку `pnpm --filter @megabrain/workflows build && pnpm --filter @megabrain/activities build`
- [x] 3.3 Обеспечить в `packages/activities/` (`prepareRun` / `turnTools`) строгое исключение локальных инструментов `fs.*` и игнорирование `deviceId` при наличии `spaceId` в запуске; проверить модульным тестом сборки инструментов `pnpm test -- packages/activities`
- [x] 3.4 Написать workflow-тесты `SpaceThreadWorkflow` в `packages/workflows/src/space/space-thread.test.ts` (безтокенная переписка, вызов `@agent` со стримом, `othersJoinedTurn`, `Continue-As-New`, отмена при архивации); проверить прогоном `pnpm test -- packages/workflows`

## 4. Шлюз: мультиплексирование подписок и Space Presence

- [x] 4.1 Обновить `ClientConnection` и `TemporalRuntime` (`packages/gateway/src/connection.ts`, `temporal-runtime.ts`, `runtime-port.ts`) для мультиплексирования подписок `Map<streamKey, Unsubscribe>` поверх `StreamHub`, маршрутизации `space.subscribe`/`space.unsubscribe`, `user.message` в Space, `threads.{list,create,read}`, `artifacts.pin` и проверки членства/роли через Cortex + Redis-кэш; проверить сборку `pnpm --filter @megabrain/gateway build`
- [x] 4.2 Реализовать `SpacePresenceRegistry` (`mb:space-presence:{tenant}:{spaceId}`) в `packages/stream/src/presence.ts` с продлением TTL и очисткой при отписке/разрыве и подключить его в `ClientConnection`; проверить сборку `pnpm --filter @megabrain/stream build`
- [x] 4.3 Расширить `SpaceFiles` (`packages/gateway/src/space-files.ts`) поддержкой опционального `spaceId` (токен участника Space для общих пространств, harness-токен для личных) и вызовом `artifacts.pin`; проверить сборку `pnpm --filter @megabrain/gateway build`
- [x] 4.4 Добавить интеграционные тесты шлюза и файлов в `packages/gateway/src/gateway.int.test.ts` и `packages/gateway/src/files.test.ts` (одновременная подписка на harness и несколько тредов, догон/снимок, `viewer` read-only, присутствие в Redis `mb:space-presence`); проверить прогоном `pnpm test -- packages/gateway && pnpm test:int -- packages/gateway/src/gateway.int.test.ts`
- [x] 4.5 Обновить спецификацию шлюза/присутствия в `docs/protocol/` при необходимости и проверить `pnpm test:int -- packages/gateway/src/protocol-doc.int.test.ts`

## 5. Обработка событий `mb.cortex.events` и мгновенный отзыв

- [x] 5.1 Расширить `handleCortexEvent` (`packages/worker/src/cortex-events.ts`) обработкой `space.member_removed`, `space.member_role_changed`, `space.roster_changed` и `space.archived` с поиском Temporal workflow по `SA_SPACE` и публикацией уведомлений отзыва в Redis pub/sub (`mb:space-revoked`); проверить сборку `pnpm --filter @megabrain/worker build`
- [x] 5.2 Подписать шлюз (`packages/gateway/src/revocation-feed.ts`, `server.ts`) на канал `mb:space-revoked` для немедленной инвалидации кэша ролей, закрытия `space.subscribe` потоков исключённых/архивированных участников и отказа на новые запросы; проверить сборку `pnpm --filter @megabrain/gateway build`
- [x] 5.3 Добавить интеграционные тесты в `packages/worker/src/cortex-events.int.test.ts` на все 4 события `space.*` (отмена запусков и тредов через `SA_SPACE`, сигнал `permissionsChanged`, реакция шлюза); проверить прогоном `pnpm test:int -- packages/worker/src/cortex-events.int.test.ts`

## 6. Сквозная проверка MVP Space

- [x] 6.1 Запустить полный набор `pnpm check` и `pnpm test:int` против поднятого стенда (`pnpm stand:up`), прогнав сквозной интеграционный сценарий в `packages/worker/` с `cortex-stub` (общение без LLM, `@agent`, файлы по ролям, закрепление артефакта и отзыв участника)
