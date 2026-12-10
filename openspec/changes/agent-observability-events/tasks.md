# Tasks

## 1. Контракты событий и сводки Space

- [x] 1.1 Расширить схемы `AgentEvent` в `packages/contracts/src/agent-events.ts` (`kind`, `spaceId`, `threadId`, `conversationId`, `model`, `errorCode`, `artifactPath`, `decidedByUserId`, `reason`) с сохранением `schema: 1` и `.strict()`, унифицировать `agentEventId(workflowId, runId, seq)` и добавить `SpaceSummaryResponse` в `packages/contracts/src/space.ts`; проверить сборку командой `pnpm --filter @megabrain/contracts build` (или `pnpm typecheck`)
- [x] 1.2 Обновить и дополнить контрактные тесты в `packages/contracts/src/agent-events.test.ts` (новые опциональные поля, обратная совместимость, отклонение полей содержимого, новый формат `agentEventId`) и документировать поля в комментариях схемы; проверить прогоном `pnpm test -- packages/contracts/src/agent-events.test.ts`

## 2. Эмиссия событий в AgentWorkflow и WatchWorkflow

- [x] 2.1 В `packages/workflows/src/agent/agent-workflow.ts` перевести `emit` (и аналогично в `watch-workflow.ts`) на вызов `agentEventId`, добавить эмиссию `approval.decided` (`decidedBy: "auto"`) при вердикте `clear` и сложение токенов `classify()` в `t.tokens` и `usage`; проверить сборку `pnpm --filter @megabrain/workflows build`
- [x] 2.2 В `packages/workflows/src/agent/agent-workflow.ts` добавить эмиссию `tool.called` (`outcome: "failed"`, `errorCode: "tool_unavailable"`) и `tool.finished` в ветке `!acts` (`toolActivity` вернула `undefined`), а также передавать `artifactPath` при сохранении артефакта; проверить сборку `pnpm --filter @megabrain/workflows build`
- [x] 2.3 В `packages/workflows/src/agent/agent-workflow.ts` обеспечить немедленную публикацию `turn.completed` по завершении каждого хода в `farm`-запусках (и при завершении хода с лимитом/ошибкой); проверить сборку `pnpm --filter @megabrain/workflows build`
- [x] 2.4 Добавить workflow-тесты в `packages/workflows/src/agent/` (покрытие `classify` с `auto` и токенами, `tool_unavailable`, немедленный `turn.completed` на многоходовой ферме, единый формат `agentEventId`); проверить прогоном `pnpm test -- packages/workflows`

## 3. Видимость Temporal: SA_STATUS, SA_AGENT и SA_SPACE

- [x] 3.1 В `packages/workflows/src/agent/agent-workflow.ts` и `packages/workflows/src/watch/watch-workflow.ts` добавить обновление `SA_STATUS` через `upsertSearchAttributes` (под `patched(...)` для безопасного replay) на переходах (`running`, `idle`, `waiting_approval`, `paused`, `completed`, `failed`, `cancelled`); проверить прогон replay/durability тестов `pnpm test -- packages/workflows`
- [x] 3.2 Определить `SA_SPACE` (`space`) в `packages/activities/src/tools/system.ts` и добавить `SA_AGENT = "watch"` при старте `watchWorkflow` в `packages/activities/src/watch/tools.ts`; проверить сборку `pnpm --filter @megabrain/activities build`
- [x] 3.3 Добавить регистрацию ключевого поискового атрибута `space` в `infra/stand/scripts/temporal-init.sh` и в тестовую инициализацию Temporal; проверить синтаксис `sh -n infra/stand/scripts/temporal-init.sh` и идемпотентный прогон на стенде
- [x] 3.4 Добавить интеграционные проверки в `packages/worker/src/agent-events.int.test.ts` (актуализация `SA_STATUS` через Temporal Visibility, наличие `SA_AGENT="watch"` у нового наблюдения, наличие `SA_SPACE`); проверить прогоном `pnpm test:int -- packages/worker/src/agent-events.int.test.ts`

## 4. Метаданная сводка Space

- [x] 4.1 Реализовать `GET /v1/internal/spaces/:tenant/:spaceId/summary` в `packages/space/src/server.ts` (авторизация по `technicalTokens`, резолвинг `personal:{userId}` и `spaceId`, агрегаты из `spaces`, `files`, `artifacts`, `grants` без имён файлов, ответ `404` для неизвестного пространства); проверить сборку `pnpm --filter @megabrain/space build`
- [x] 4.2 Добавить интеграционные тесты в `packages/space/src/space.int.test.ts` на все сценарии сводки (`200` с агрегатами, исключение удалённых/неактивных записей, `401` без технического токена, `404` для отсутствующего пространства); проверить прогоном `pnpm test:int -- packages/space/src/space.int.test.ts`
- [x] 4.3 Обновить `docs/api/space.openapi.json` и `docs/api/space.md` описанием `GET /v1/internal/spaces/{tenant}/{spaceId}/summary`; проверить командой `pnpm lint:api`

## 5. Сквозная проверка контура

- [x] 5.1 Запустить полный набор проверок `pnpm check` и `pnpm test:int` против поднятого стенда (`pnpm stand:up`), проверив доставку всех новых событий `mb.agent.events` в Redpanda и прохождение всех сценариев из `test-plan.md`
