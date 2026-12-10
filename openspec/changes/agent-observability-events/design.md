# Design

## Context

Мотивация и границы этапа приведены в `proposal.md`. Сейчас в `megabrain-core` уже работают:
- строгие схемы `AgentEvent` (`packages/contracts/src/agent-events.ts`), при этом `agentEventId(workflowId, seq)` расходится с реальным форматом `${workflowId}@${info.runId}#${eventSeq}` в `agent-workflow.ts` и `watch-workflow.ts`;
- публикация событий через `run.publishStream` → Redis outbox (`mb:agent-events:outbox`) → `mb.agent.events`;
- `classify()` в `agent-workflow.ts`, возвращающий `"clear" | "caution"`, но не эмитящий `approval.decided` (`decidedBy: "auto"`) и не прибавляющий `r.usage` к `t.tokens` / `usage`;
- ветка `!acts` в `processCall`, возвращающая модели ошибку `tool_unavailable` без вызова `emit({ type: "tool.called", ... })`;
- поисковые атрибуты `SA_TENANT`, `SA_OWNER`, `SA_KIND`, `SA_STATUS`, `SA_AGENT` в `packages/activities/src/tools/system.ts` и `infra/stand/scripts/temporal-init.sh`, без `upsertSearchAttributes` внутри workflow, без `SA_AGENT` у `WatchWorkflow` и без `SA_SPACE`;
- таблица `spaces`, `files`, `uploads`, `grants`, `artifacts` в `@megabrain/space` с RLS по `(tenant, owner)` (`001_space.sql`) и проверкой `technicalTokens` в `packages/space/src/server.ts`.

Ограничения:
- Temporal SDK требует детерминизма в workflow и совместимости с уже запущенными историями (`patched(...)` там, где меняются команды workflow, если необходимо для долгоживущих harness/watch).
- События `mb.agent.events` должны оставаться строго метаданными (`schema: 1`, `.strict()`), а изменения Space summary не должны зависеть от завершения миграции `002_shared_spaces.sql`, но обязаны бесшовно с ней работать после внедрения `collaborative-spaces`.

## Goals / Non-Goals

**Goals:**
- Обеспечить полноту и точность метаданных в `mb.agent.events` для потребителей `megabrain-cortex` (контекст запуска, модель, коды ошибок, пути артефактов, учёт автосогласований и немедленный прогресс фермы).
- Обеспечить актуальность `SA_STATUS`, `SA_AGENT` и наличие `SA_SPACE` в Temporal Visibility для поиска и отмены активных запусков.
- Предоставить безопасный внутренний эндпоинт агрегированной сводки пространства для карточек пользователей и пространств.

**Non-Goals:**
- Реализация потребителя `ObservabilityConsumer`, таблиц проекций, RBAC и Admin UI (это зона `megabrain-cortex`).
- Создание топиков `mb.space.events` и `mb.audit` (отложено на фазы 2–3).
- Полная миграция `@megabrain/space` на `space_id` (выполняется в change `collaborative-spaces`).

## Decisions

### 1. Аддитивное расширение `AgentEvent` (`schema: 1`) и сохранение `.strict()`
- **Решение:** Расширить существующие схемы `base`, `RunStarted`, `TurnCompleted`, `ToolCalled`, `ApprovalDecided`, `RunCompleted` опциональными полями (`kind`, `spaceId`, `threadId`, `conversationId`, `model`, `errorCode`, `artifactPath`, `decidedByUserId`, `reason`), сохранив `schema: z.literal(1)` и `.strict()` на каждом объекте.
- **Альтернатива:** Поднять `schema` до `2`. Отклонено: потребует двойной поддержки парсинга в тестах и потребителях, тогда как добавление опциональных полей полностью обратно совместимо для существующих продюсеров и тестов.
- **Контроль приватности:** Для `errorCode` и `reason` задать ограничение длины (например, `max(100)`) и формат коротких машинных кодов, а для `artifactPath` — `SpacePath` (или строку относительного пути без содержимого). Поля `prompt`, `text`, `args`, `content`, `result`, `secret` по-прежнему отсутствуют и отклоняются `.strict()`.

### 2. Сигнатура `agentEventId(workflowId, runId, seq)`
- **Решение:** Привести `agentEventId` в `packages/contracts/src/agent-events.ts` к `(workflowId: string, runId: string, seq: number) => `${workflowId}@${runId}#${seq}`` и перевести `agent-workflow.ts` и `watch-workflow.ts` на прямой вызов `agentEventId(workflowId, info.runId, eventSeq)` вместо ручной интерполяции. Обновить существующие юнит-тесты `agent-events.test.ts` под новый канонический формат.
- **Альтернатива:** Оставить два разных формата (`id` в контракте без `runId`, в workflow — с `runId`). Отклонено: при `Continue-As-New` у одного `workflowId` счётчик `eventSeq` сбрасывается в `1`, поэтому `runId` обязателен для уникальности `event_id` в проекциях Postgres.

### 3. Исправления в `agent-workflow.ts` (classify, tool_unavailable, flush, SA_STATUS)
- **Решение по `classify()`:** В функции `classify()` возвращать `{ verdict, usage }` (или прибавлять `r.usage` к `t.tokens` и `usage` перед возвратом вердикта, даже если модель выбросила ошибку после ответа — при успехе `callModel` всегда прибавлять `r.usage`). Если `verdict === "clear"`, сразу в ветке `plan.kind === "classify"` (до перехода в `cs.status = "approved"`) вызывать `emit({ type: "approval.decided", requestId: `${workflowId}|${call.id}`, tool: call.tool, decision: "approved", decidedBy: "auto" })`. Если `verdict !== "clear"`, создаётся `approval.requested` как раньше, а `approval.decided` эмитится позже при решении пользователя.
- **Решение по `tool_unavailable`:** В ветке `if (!acts)` перед `return "ok"` вызывать `emit({ type: "tool.called", toolCallId: call.id, tool: call.tool, outcome: "failed", errorCode: "tool_unavailable", durationMs: 0 })` и `await publish([{ type: "tool.finished", toolCallId: call.id, tool: call.tool, outcome: "failed" }])` (при необходимости обновления UI-карточки).
- **Решение по `turn.completed` на ферме:** В `runTurn` при `resp.toolCalls.length === 0` вызывать `await publish([])` для не-harness запусков, если `publish` в этом ходе ещё не вызывался (для `isHarness` уже вызывается `await publish([{ type: "assistant.message", ... }])`, который забирает `agentEvents` в этом же батче). Для многоходовых запусков (и веток `limit` / `failed` / `cancelled`) также сбрасывать накопленный `agentEvents` через `publish([])` при завершении хода, чтобы `ObservabilityConsumer` получал `turn.completed` без задержки до конца запуска.
- **Решение по `SA_STATUS`:** Обернуть вызовы `upsertSearchAttributes({ [SA_STATUS]: [nextStatus] })` в детерминированный helper внутри `agentWorkflow` и `watchWorkflow` под проверкой `patched(...)` (для безопасного replay существующих долгоживущих workflow), вызывая обновление при реальной смене статуса: `running`, `idle`, `waiting_approval`, `paused` (в `watchWorkflow`), `completed`, `failed`, `cancelled` (`limit_exceeded` / `timed_out` можно отображать в `failed` или передавать точный статус, а в `watchWorkflow` — `active`/`paused`/`completed`/`failed`/`cancelled` согласно концепту 4.2).
- **Альтернатива для `SA_STATUS`:** Обновлять статус из activity `finishRun`. Отклонено: переходы `idle` ↔ `running` ↔ `waiting_approval` происходят без `finishRun`, и `upsertSearchAttributes` изнутри workflow выполняется синхронно в истории без лишнего round-trip activity.

### 4. Поисковые атрибуты `SA_AGENT` и `SA_SPACE`
- **Решение:** Определить `SA_SPACE = defineSearchAttributeKey("space", SearchAttributeType.KEYWORD)` в `packages/activities/src/tools/system.ts` (рядом с `SA_TENANT`, `SA_OWNER`, `SA_KIND`, `SA_STATUS`, `SA_AGENT`), добавить `SA_AGENT: "watch"` в `packages/activities/src/watch/tools.ts`, и добавить `space` в цикл регистрации `infra/stand/scripts/temporal-init.sh`.
- **Обратная совместимость:** В тестовой среде (`TestWorkflowEnvironment` / интеграционный стенд) `temporal-init.sh` и хелперы тестового Temporal окружения должны также регистрировать `space`.

### 5. Внутренний эндпоинт Space Summary (`GET /v1/internal/spaces/:tenant/:spaceId/summary`)
- **Решение:** Добавить маршрут в `packages/space/src/server.ts`, защищённый вызовом `technical(req)`.
- **Резолвинг `spaceId` до и после миграции `collaborative-spaces`:**
  - На текущий момент (`001_space.sql`) таблицы `spaces`, `files`, `grants`, `artifacts` используют колонку `owner`. Чтобы эндпоинт работал уже в фазе 1 до/независимо от `002_shared_spaces.sql`, транзакция `db.as(tenant, ownerKey, ...)` при префиксе `personal:` извлекает `userId` (`spaceId.startsWith("personal:") ? spaceId.slice("personal:".length) : spaceId`) как `owner` (а после внедрения `002_shared_spaces.sql` использует `space_id` напрямую).
  - Внутри транзакции выполняются агрегирующие SQL-запросы:
    - `spaces`: `quota_bytes` (`maxBytes`);
    - `files`: `coalesce(sum(size), 0)` (`usedBytes`) и `count(*)` (`fileCount`) при `current AND deleted_at IS NULL`;
    - `artifacts`: `count(*)` (`artifactCount`) для актуальных артефактов (присоединяя или считая по текущим файлам, где `deleted_at IS NULL`, либо по `artifacts` с `EXISTS` актуального файла);
    - `grants`: `count(*)` (`activeGrantCount`) при `revoked_at IS NULL AND expires_at > $now`.
  - Если запись в `spaces` не найдена — возвращать `404 not_found`.
  - Зафиксировать контракт ответа (`SpaceSummaryResponse`) в `packages/contracts/src/space.ts` и `docs/api/space.openapi.json`.

## Risks / Trade-offs

- **[Replay старых историй Temporal при добавлении `upsertSearchAttributes`]** → Использовать `patched("observability-sa-status")` в долгоживущих `agentWorkflow` и `watchWorkflow`, а в тестах прогнать replay/durability тесты.
- **[Изменение сигнатуры `agentEventId`]** → Обновить все вызовы и контрактные тесты в `@megabrain/contracts`, `@megabrain/workflows` в одной задаче, чтобы компиляция `tsc -b` гарантировала отсутствие старых вызовов.
- **[Несогласованность формата `spaceId` до миграции `002_shared_spaces.sql`]** → Нормализовать `personal:{userId}` → `userId` на текущем `owner`-слое в одном изолированном месте (`resolveSpaceScope`), чтобы после применения `collaborative-spaces` переключение на `space_id` затронуло только эту функцию.
- **[Блокировка при немедленном `publish([])` в ферме]** → `publishStream` пишет в Redis stream/outbox без ожидания Redpanda; сбой Redpanda по-прежнему не блокирует ход (инвариант `agent-events`).

## Migration Plan

1. Обновить контракт `@megabrain/contracts` (`agent-events.ts`, `space.ts`).
2. Обновить `infra/stand/scripts/temporal-init.sh` (добавление `space` безопасно идемпотентно на существующих стендах).
3. Обновить workflow и активности с `patched(...)` для обратной совместимости историй.
4. Добавить summary-эндпоинт в `@megabrain/space` и обновить `docs/api/space.openapi.json`.
5. Откат безопасен: все новые поля `AgentEvent` опциональны (`schema: 1`), новый summary-эндпоинт аддитивен.
