# Tasks

## 1. Контракты `@megabrain/contracts`, клиент `@megabrain/auth` и `cortex-stub`

- [x] 1.1 Расширить `packages/contracts/src/cortex.ts` (`QuotaScope`, `QuotaWindowKind`, `QuotaWeights`, `QuotaTokenBudget`, `QuotaExceededDetail`, `ReportUsageRequest`, `ReportUsageResponse`, `UserQuotaSnapshot`, `CapabilityTokenClaims.quota?`, `CortexErrorCode` + `"quota_exceeded"`, `CortexError.quota?`) и `packages/contracts/src/protocol.ts` (`ErrorCode` + `"quota_exceeded"`, `ErrorMessage.quota?`, событие `QuotaExceeded` в `StreamEvent` и `ServerMessage`); обновить `docs/contracts/cortex.md`, `docs/protocol.md` и покрыть тестами в `packages/contracts/src/cortex.test.ts` и `protocol.test.ts`. Проверка: `pnpm build && pnpm vitest run --project unit packages/contracts/`.
- [x] 1.2 Расширить `CortexClient` и `CortexRefusedError` в `packages/auth/src/cortex-client.ts` (сохранение `quota?: QuotaExceededDetail` при HTTP `429 quota_exceeded`, новый метод `reportUsage(runId, req)`) и поддержать квоты, `POST /internal/v1/runs/:runId/usage`, `GET /api/v1/me/quotas` и `429 quota_exceeded` в `packages/cortex-stub/`; покрыть тестами `packages/auth/src/cortex-client.test.ts` и `packages/cortex-stub/src/`. Проверка: `pnpm build && pnpm vitest run --project unit packages/auth/ packages/cortex-stub/`.

## 2. Сбор `cachedInputTokens`, отчётность расхода и жёсткий стоп в `agentWorkflow`

- [x] 2.1 Добавить `cachedInputTokens?: number` в `TokenUsage` (`packages/activities/src/model/port.ts`), извлекать кэшированные входные токены в `AiSdkModelPort` (`packages/activities/src/model/ai-sdk.ts`) и пробрасывать `quota` из capability-токена в `prepareRun` + добавить activity `reportRunUsage` в `packages/activities/src/run/activities.ts` (и проброс non-retryable `QUOTA_EXCEEDED_ERROR_TYPE` при `429 quota_exceeded`); покрыть модульными тестами. Проверка: `pnpm build && pnpm vitest run --project unit packages/activities/src/model/ packages/activities/src/run/`.
- [x] 2.2 Подключить списание расхода VLM (`reportUsage`) в `page-review.ts`, `image-analyze.ts`, `doc-visual-qa.ts` и обработку `quota_exceeded` в `page-create.ts` (`packages/activities/src/tools/builtin/`) и `packages/worker/src/runtime.ts`; покрыть модульными тестами. Проверка: `pnpm build && pnpm vitest run --project unit packages/activities/src/tools/builtin/page-review.test.ts packages/activities/src/tools/builtin/image-analyze.test.ts packages/activities/src/tools/builtin/doc-visual-qa.test.ts packages/activities/src/tools/builtin/page-create.test.ts`.
- [x] 2.3 Обновить `packages/workflows/src/agent/agent-workflow.ts` и `types.ts` под защитой `patched("token-quotas-v1")`: синхронный вызов `reportRunUsage` с детерминированным `stepId`, локальный расчёт взвешенных единиц при временной недоступности Cortex, жёсткий стоп хода (`harness`) и запуска (`farm`/`page-builder`) с публикацией `quota.exceeded` и проверкой обновления квоты при новом ходе `harness`; покрыть модульными тестами и убедиться в прохождении `replay.test.ts`. Проверка: `pnpm build && pnpm vitest run --project unit packages/workflows/`.

## 3. Шлюз `megabrain.v1`, интеграционный тест и полная проверка

- [x] 3.1 Обновить `packages/gateway/src/connection.ts` и `packages/workflows/src/space/space-thread-workflow.ts` для обработки `429 quota_exceeded` (отправка `error { code: "quota_exceeded", quota, ref }` и публикация долговечного `quota.exceeded` в поток треда Space); добавить тесты в `packages/gateway/src/`. Проверка: `pnpm build && pnpm vitest run --project unit packages/gateway/ packages/workflows/src/space/`.
- [x] 3.2 Добавить интеграционный тест `packages/worker/src/quota-enforcement.int.test.ts` против `cortex-stub` (исчерпание сессионного окна, бюджета отдела в дочернем `page-builder`, повторная доставка `stepId` и разблокировка после `resetsAt`) и выполнить полную проверку репозитория. Проверка: `pnpm build && pnpm lint && pnpm test && openspec validate token-quotas --strict` завершаются с кодом `0`.

## Workflow follow-up

- После реализации и сквозной приёмки на стенде выполнить `openspec verify token-quotas` и заархивировать change (`openspec archive token-quotas`).
