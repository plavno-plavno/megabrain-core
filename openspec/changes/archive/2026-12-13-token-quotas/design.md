# Design: Исполнение взвешенных квот токенов и жёсткого стопа (`megabrain-core`)

## Context

Мотивация и состав изменений описаны в [proposal.md](./proposal.md) и согласованы со смежным изменением `token-quotas` в `megabrain-cortex`. В текущей реализации `megabrain-core`:
- `AiSdkModelPort` (`packages/activities/src/model/ai-sdk.ts`) читает только `inputTokens`, `outputTokens`, `totalTokens` и не извлекает `cachedInputTokens`;
- `agentWorkflow` (`packages/workflows/src/agent/agent-workflow.ts`) проверяет только `t.tokens >= l.maxTokens` (harness) или `usage.totalTokens >= l.maxTokens` (farm);
- `CortexClient` (`packages/auth/src/cortex-client.ts`) поддерживает `authorizeRun`/`renewRun`/`upgradeRun`, но не парсит HTTP `429 quota_exceeded` со структурированными деталями квоты и не отправляет отчёт о расходе;
- `page.review`, `image.analyze` и `doc-visual-qa` вызывают `streamText` напрямую без учёта токенов в Cortex;
- сохранённые истории Temporal проверяются тестом `packages/workflows/src/replay.test.ts`, поэтому любые изменения в теле workflow обязаны использовать `patched(...)`.

## Goals / Non-Goals

**Goals:**
- Зафиксировать единые аддитивные схемы квот в `@megabrain/contracts` (для `cortex`, `core` и `client`).
- Обеспечить точный сбор `cachedInputTokens` из AI SDK и идемпотентную отправку расхода в Cortex для всех LLM- и VLM-вызовов.
- Обеспечить немедленный жёсткий стоп (как на старте запуска, так и посреди выполнения при получении `exhausted: true` или при исчерпании локального остатка) без потери детерминизма Temporal.
- Доставлять клиенту структурированное событие `quota.exceeded` (с `scope`, `window`, `resetsAt`, `departmentName?`) и код `quota_exceeded` в `error`.

**Non-Goals:**
- Хранение квот, расписаний сброса или весов моделей в `megabrain-core` — единственным источником правды остаётся `megabrain-cortex`.
- Переключение на резервную модель при исчерпании квоты (жёсткий стоп).

## Decisions

### Решение 1. Схемы контрактов в `@megabrain/contracts`

- **В `packages/contracts/src/cortex.ts`:**
  - `QuotaScope = z.enum(["user", "department", "tenant"])`
  - `QuotaWindowKind = z.enum(["session", "weekly"])`
  - `QuotaWeights = z.object({ input: z.number().nonnegative(), cachedInput: z.number().nonnegative(), output: z.number().nonnegative(), modelMultiplier: z.number().positive() })`
  - `QuotaTokenBudget = z.object({ remainingUnits: z.number().int().nonnegative(), limitingScope: QuotaScope, limitingWindow: QuotaWindowKind, resetsAt: z.iso.datetime(), departmentName: z.string().max(200).optional(), weights: QuotaWeights })`
  - `QuotaExceededDetail = z.object({ scope: QuotaScope, window: QuotaWindowKind, limit: z.number().int().nonnegative(), used: z.number().int().nonnegative(), remaining: z.literal(0), resetsAt: z.iso.datetime(), departmentName: z.string().max(200).optional() })`
  - `ReportUsageRequest = z.object({ stepId: z.string().min(1).max(200), model: z.object({ provider: z.string().min(1).max(100), id: z.string().min(1).max(200) }), inputTokens: z.number().int().nonnegative(), cachedInputTokens: z.number().int().nonnegative().default(0), outputTokens: z.number().int().nonnegative() })`
  - `ReportUsageResponse = z.object({ unitsCharged: z.number().int().nonnegative(), exhausted: z.boolean(), quota: QuotaTokenBudget.optional(), exceeded: QuotaExceededDetail.optional() })`
  - `UserQuotaSnapshot` — контракт ответа `GET /api/v1/me/quotas` (переиспользуется клиентом и cortex).
  - В `CapabilityTokenClaims`: `quota: QuotaTokenBudget.optional()`.
  - В `CortexErrorCode`: добавить `"quota_exceeded"`; в `CortexError`: `quota: QuotaExceededDetail.optional()`.
- **В `packages/contracts/src/protocol.ts`:**
  - В `ErrorCode`: добавить `"quota_exceeded"`.
  - В `ErrorMessage`: добавить `quota: QuotaExceededDetail.optional()`.
  - Новое событие `QuotaExceeded = z.object({ type: z.literal("quota.exceeded"), ...streamed, ...spaceContext, quota: QuotaExceededDetail, message: z.string().max(500).optional() })`, включённое в `StreamEvent` и `ServerMessage`.

### Решение 2. Извлечение `cachedInputTokens` и отчётность из LLM/VLM

- В `packages/activities/src/model/port.ts` добавить `readonly cachedInputTokens?: number` в `TokenUsage`.
- В `packages/activities/src/model/ai-sdk.ts` читать `usage.inputTokenDetails?.cacheReadTokens ?? (usage as { cachedInputTokens?: number }).cachedInputTokens ?? 0` (безопасно для всех провайдеров AI SDK v7: OpenAI, Anthropic, DeepSeek, OpenAI-compatible).
- В `packages/activities/src/run/activities.ts`:
  - `prepareRun` пробрасывает `grant.claims.quota` в `RunSetupData`.
  - Новая activity `reportRunUsage(input: { runId: string } & ReportUsageRequest): Promise<ReportUsageResponse | null>`: вызывает `deps.cortex.reportUsage(...)`. При сетевой ошибке `CortexUnavailableError` после 2 быстрых ретраев возвращает `null` (не ломая ход, если локальный остаток ещё положителен — см. Решение 3).
- Для встроенных VLM-инструментов (`page-review.ts`, `image-analyze.ts`, `doc-visual-qa.ts`): добавить опциональную зависимость `reportUsage?: (req: ReportUsageRequest) => Promise<void>` (в `runtime.ts` подключённую к `cortex.reportUsage(ctx.runId, ...)` с детерминированным `stepId = tool:${ctx.idempotencyKey}:${attempt}`).

### Решение 3. Контроль квот и жёсткий стоп в `agentWorkflow` (с `patched`)

- Все новые шаги в `packages/workflows/src/agent/agent-workflow.ts` закрываются `patched("token-quotas-v1")`, чтобы сохранённые истории в `replay.test.ts` воспроизводились без ошибок.
- В памяти workflow поддерживается `quotaState?: { remainingUnits: number; limitingScope: QuotaScope; limitingWindow: QuotaWindowKind; resetsAt: string; departmentName?: string; weights: QuotaWeights }`, инициализируемый и обновляемый из `setup.quota` (при `prepareRun` / `refresh` / `upgrade`).
- **До начала хода личного `harness`:** если `patched("token-quotas-v1")` и `setup.quota` присутствует, при получении новой реплики (либо если ранее ход был остановлен по квоте и `now >= resetsAt`) вызывается `prepareRun({ refresh: true })` для актуализации остатка и проверки `429 quota_exceeded` от Cortex!
  - Если Cortex отказал `429 quota_exceeded` → `prepareRun` выбрасывает non-retryable `ApplicationFailure` типа `QUOTA_EXCEEDED_ERROR_TYPE` с `details: [quota]` → `harness` не вызывает модель, публикует `quota.exceeded` в поток и ждёт следующую реплику (workflow остаётся живым!).
- **После каждого шага модели (`callModel` и `classify`):**
  1. Детерминированный `stepId = ${turnId}:${stepIndex}` (устойчив к ретраям Temporal).
  2. Вызывается `reportRunUsage({ runId, stepId, model, inputTokens, cachedInputTokens, outputTokens })`.
  3. Если Cortex ответил:
     - при `res.exhausted === true` → немедленный жёсткий стоп с `res.exceeded`!
     - иначе обновляется `quotaState = res.quota`.
  4. Если Cortex был временно недоступен (`res === null`) и есть локальный `quotaState`:
     - вычисляется `localUnits` по той же формуле `ceil((max(0, in - cached) * w.input + cached * w.cachedInput + out * w.output) * w.modelMultiplier)`;
     - `quotaState.remainingUnits = Math.max(0, quotaState.remainingUnits - localUnits)`;
     - если `quotaState.remainingUnits === 0` → немедленный жёсткий стоп с локальным `QuotaExceededDetail`!
- **Дочерний `page-builder` (`page-create.ts`):**
  - Если `permissions.authorize` для `page-builder` получает `429 quota_exceeded`, либо дочерний `agentWorkflow` завершается с `{ status: "quota_exceeded", quota }`, `page.create@1` возвращает структурированный `ToolError("quota_exceeded", ...)` с `quota` (и публикует `page.progress { phase: "failed" }` с понятным текстом и `resetsAt`), а родительский workflow немедленно завершает ход с `quota.exceeded`.

### Решение 4. Шлюз и `cortex-stub`

- В `packages/gateway/src/connection.ts`: при перехвате `CortexRefusedError` с `code === "quota_exceeded"` (например, при старте Space-треда или авторизации) отправлять клиенту `error { code: "quota_exceeded", message, quota: err.quota, ref }` (и для Space-треда публиковать долговечное `quota.exceeded` в поток треда).
- В `packages/cortex-stub/`:
  - Расширить `StubConfig` опциональной секцией `quotas` (веса, лимиты по пользователям/отделам/тенанту, `resetsAt`).
  - Реализовать `POST /internal/v1/runs/:runId/usage` (идемпотентный по `stepId`) и возврат `429 quota_exceeded` при исчерпании, а также `GET /api/v1/me/quotas` для интеграционных и e2e-тестов клиента.

## Risks / Trade-offs

- **[Дополнительный HTTP-запрос `reportUsage` на каждый шаг модели]** → Один вызов на шаг (~2–3 мс на локальной сети против 2–15 с на ответ LLM) практически не влияет на задержку; при сетевом сбое Cortex не блокирует уже авторизованный шаг в пределах локального `remainingUnits`.
- **[Недетерминизм Temporal у старых работающих harness-workflow]** → Полностью закрывается `patched("token-quotas-v1")` и проверяется `packages/workflows/src/replay.test.ts`.
- **[Расхождение `cachedInputTokens` у разных провайдеров]** → Если провайдер не отдаёт число кэшированных токенов, используется `0` (безопасная консервативная оценка).
