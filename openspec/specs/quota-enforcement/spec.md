# quota-enforcement Specification

## Purpose

Определяет аддитивные контракты возобновляемых квот, учёт фактического расхода LLM/VLM (включая кэшированные входные токены) и немедленный жёсткий стоп запусков при исчерпании квоты в контуре `megabrain-core`.

## Requirements

### Requirement: Аддитивные контракты квот в Cortex API и протоколе megabrain.v1
Пакет `@megabrain/contracts` SHALL определять схемы квот (`QuotaScope`, `QuotaWindowKind`, `QuotaWeights`, `QuotaTokenBudget`, `QuotaExceededDetail`, `ReportUsageRequest`, `ReportUsageResponse`, `UserQuotaSnapshot`), опциональное поле `quota` в `CapabilityTokenClaims`, код `quota_exceeded` в `CortexErrorCode` и `ErrorCode`, а также долговечное событие `quota.exceeded` в `StreamEvent` (концепт megabrain2 4.2, 6.2).

#### Scenario: Совместимость существующего токена без поля quota
- **WHEN** `CapabilityTokenClaims` валидирует токен полномочий без поля `quota`
- **THEN** валидация проходит успешно без изменения обязательных claims

#### Scenario: Валидация события quota.exceeded и ошибки протокола
- **WHEN** шлюз формирует `ErrorMessage` с `code: "quota_exceeded"` или событие `StreamEvent` типа `quota.exceeded` с заполненным `quota` (`scope`, `window`, `limit`, `used`, `remaining: 0`, `resetsAt`)
- **THEN** схемы `ServerMessage` и `StreamEvent` принимают сообщение, а невалидный `scope` или отрицательный `remaining` отклоняются

### Requirement: Извлечение cachedInputTokens и учёт расхода LLM и VLM
Runtime SHALL извлекать `cachedInputTokens` из ответа провайдера модели и отправлять идемпотентный отчёт `POST /internal/v1/runs/:runId/usage` в Cortex с детерминированным `stepId` для каждого шага модели и каждого VLM-вызова встроенных инструментов (`page.review`, `image.analyze`, `doc-visual-qa`) (концепт megabrain2 6.2, 8.1).

#### Scenario: Извлечение кэшированных токенов из ответа AI SDK
- **WHEN** провайдер возвращает `inputTokens: 120_000`, `cachedInputTokens: 90_000`, `outputTokens: 800`
- **THEN** `TokenUsage` содержит `cachedInputTokens: 90_000`, а в `POST /internal/v1/runs/:runId/usage` передаются все три счётчика вместе с `model: { provider, id }`

#### Scenario: Идемпотентный stepId при ретрае activity
- **WHEN** activity отчёта о расходе перезапускается Temporal после сетевого сбоя
- **THEN** повторный запрос использует тот же `stepId`, исключая двойное списание в Cortex

#### Scenario: Учёт VLM-вызова page.review в квоте запуска
- **WHEN** инструмент `page.review@1` в дочернем запуске `page-builder` получает ответ визуальной модели
- **THEN** runtime отправляет `POST /internal/v1/runs/:runId/usage` по `ctx.runId` с фактическим `usage` визуальной модели

### Requirement: Жёсткий стоп при исчерпании квоты в workflow и шлюзе
Runtime MUST выполнять жёсткий стоп запуска или хода при получении `429 quota_exceeded` от Cortex, при ответе `exhausted: true` от `reportUsage` либо при исчерпании локального остатка `quota.remainingUnits` и публиковать структурированное событие `quota.exceeded` с `resetsAt` (концепт megabrain2 4.3, 6.2, 8.1).

#### Scenario: Отказ на старте запуска в Space или личном чате
- **WHEN** Cortex возвращает `429 quota_exceeded` на `POST /internal/v1/runs` при обработке `user.message`
- **THEN** шлюз отправляет клиенту `error { code: "quota_exceeded", quota, ref }` (а для треда Space публикует `quota.exceeded`) и не запускает цикл модели

#### Scenario: Исчерпание квоты посреди хода личного harness
- **WHEN** после очередного шага модели `reportUsage` возвращает `exhausted: true` с `scope: "user", window: "session", resetsAt`
- **THEN** `agentWorkflow` немедленно останавливает текущий ход, публикует `quota.exceeded` в поток и остаётся живым для приёма новых реплик после `resetsAt`

#### Scenario: Исчерпание бюджета отдела в дочернем page-builder
- **WHEN** во время генерации HTML `page-builder` получает `exhausted: true` с `scope: "department", departmentName: "Отдел продаж"`
- **THEN** дочерний запуск завершается со статусом `quota_exceeded`, `page.create@1` не публикует страницу и возвращает структурированную причину блокировки с `resetsAt`

#### Scenario: Временная недоступность Cortex при списании
- **WHEN** `reportUsage` временно недоступен по сети, но у запуска в токене есть `quota: { remainingUnits, weights }`
- **THEN** `agentWorkflow` локально уменьшает `remainingUnits` по формуле взвешенных единиц и при достижении нуля всё равно выполняет жёсткий стоп

### Requirement: Поддержка квот в cortex-stub и детерминизм Temporal
Заглушка `cortex-stub` SHALL поддерживать настройку квот, выдачу `quota` claim, эндпоинт `POST /internal/v1/runs/:runId/usage` и возврат `429 quota_exceeded`, а изменения `agentWorkflow` MUST сохранять совместимость воспроизведения ранее записанных историй Temporal (концепт megabrain2 6.3, 8.2).

#### Scenario: Воспроизведение сохранённых историй Temporal
- **WHEN** запускается тест воспроизведения сохранённых историй `agentWorkflow`
- **THEN** все сохранённые истории воспроизводятся без ошибок недетерминизма

#### Scenario: Имитация исчерпания квоты в cortex-stub
- **WHEN** в `cortex-stub` задан лимит квоты и суммарное списание через `/runs/:runId/usage` достигает лимита
- **THEN** `reportUsage` возвращает `exhausted: true`, а следующий `POST /internal/v1/runs` получает HTTP `429 quota_exceeded`
