# Proposal: Исполнение взвешенных квот токенов и жёсткого стопа (`token-quotas`)

## Why

В текущей реализации `megabrain-core` исполняющий контур контролирует только сырые `usage.totalTokens >= limits.maxTokens` на один ход/запуск без учёта кэшированных входных токенов, без учёта стоимости модели и без связи с возобновляемыми квотами пользователя, его отдела и тенанта. После перестройки экономики лимитов в `megabrain-cortex` (взвешенные токен-единицы, сессионное N-часовое окно, недельный лимит, иерархический бюджет отдела и жёсткий стоп) runtime должен передавать точный расход в Cortex, локально контролировать остаток и доводить структурированную причину блокировки до клиента.

## What Changes

- **Межрепозиторные контракты (`@megabrain/contracts`):**
  - В `packages/contracts/src/cortex.ts`: аддитивные схемы `QuotaScope`, `QuotaWindowKind`, `QuotaWeights`, `QuotaTokenBudget`, `QuotaExceededDetail`, `ReportUsageRequest`, `ReportUsageResponse`, `UserQuotaSnapshot`; опциональное поле `quota?: QuotaTokenBudget` в `CapabilityTokenClaims`; код `quota_exceeded` в `CortexErrorCode` и опциональное поле `quota?: QuotaExceededDetail` в `CortexError`.
  - В `packages/contracts/src/protocol.ts`: аддитивный код ошибки `"quota_exceeded"` в `ErrorCode`, опциональное поле `quota?: QuotaExceededDetail` в `ErrorMessage` и новое долговечное событие потока `QuotaExceeded` (`type: "quota.exceeded"`) в `StreamEvent` и `ServerMessage` (с `cursor`, `spaceId?`, `threadId?`, `author?`, `quota`).
- **Сбор `cachedInputTokens` в моделях и VLM (`@megabrain/activities`):**
  - Расширение `TokenUsage` (`cachedInputTokens?: number`) в `packages/activities/src/model/port.ts` и извлечение кэшированных входных токенов из ответа AI SDK в `AiSdkModelPort`.
  - Отправка идемпотентных отчётов о расходе (`POST /internal/v1/runs/:runId/usage`) после шагов `callModel`, а также из VLM-вызовов встроенных инструментов (`page.review`, `image.analyze`, `doc-visual-qa`).
- **Клиент Cortex и кэш полномочий (`@megabrain/auth`):**
  - Поддержка HTTP `429 quota_exceeded` в `CortexClient` с сохранением `QuotaExceededDetail` на `CortexRefusedError` и новый метод `reportUsage(runId, req)`.
- **Исполнение жёсткого стопа в Temporal workflow (`@megabrain/workflows`):**
  - Обновление `agentWorkflow` (с защитой детерминизма `patched("token-quotas-v1")`): учёт `setup.quota` из capability-токена, синхронный вызов activity `reportUsage` с детерминированным `stepId`, локальный контроль остатка взвешенных единиц при временной недоступности Cortex и немедленный жёсткий стоп при `exhausted === true` с публикацией `quota.exceeded`.
  - Для личного `harness` жёсткий стоп завершает текущий ход с публикацией `quota.exceeded`, сохраняя workflow живым для возобновления после `resetsAt`; для `farm`/Space-треда/`page-builder` — завершает запуск со статусом `quota_exceeded` и пробрасывает `QuotaExceededDetail` родителю.
- **Шлюз и заглушка (`@megabrain/gateway`, `@megabrain/cortex-stub`):**
  - Проброс `429 quota_exceeded` в шлюзе (`error { code: "quota_exceeded", quota, ref }` и публикация `quota.exceeded` для треда Space).
  - Поддержка `quota`, `POST /internal/v1/runs/:runId/usage` и имитации `429 quota_exceeded` в `cortex-stub` для интеграционных и e2e-тестов.
- **Отложено на следующие этапы:**
  - Автоматическое переключение (fallback) на более дешёвую модель при исчерпании квоты вместо жёсткого стопа.
  - Промежуточные события прогресса квот в WebSocket-потоке на каждом шаге (клиент обновляет индикатор из `GET /api/v1/me/quotas` после завершения хода и при `quota.exceeded`).

## Capabilities

### New Capabilities

- `quota-enforcement`: расширение контрактов Cortex и протокола `megabrain.v1`, сбор `cachedInputTokens`, идемпотентное списание расхода LLM/VLM в Cortex, локальный контроль остатка, жёсткий стоп workflow/шлюза при `quota_exceeded` и поддержка в `cortex-stub`.

### Modified Capabilities

<!-- Новые требования к уже существующим спекам отсутствуют (в megabrain-core/openspec/specs/ нет базовых файлов). -->

## Impact

- **Пакеты `megabrain-core`:** `@megabrain/contracts`, `@megabrain/auth`, `@megabrain/activities`, `@megabrain/workflows`, `@megabrain/gateway`, `@megabrain/worker`, `@megabrain/cortex-stub`.
- **Документация:** обновление `docs/contracts/cortex.md` и `docs/protocol.md`.
- **Обратная совместимость:** все изменения контрактов и протокола строго аддитивные; сохранённые истории Temporal воспроизводятся без ошибок благодаря `patched("token-quotas-v1")`.
