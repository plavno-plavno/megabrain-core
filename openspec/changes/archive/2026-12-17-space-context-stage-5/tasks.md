# Tasks

## 1. Контракты (`@megabrain/contracts`) и клиент Cortex (`@megabrain/auth`)

- [x] 1.1 Расширить `packages/contracts/src/context.ts` (`ContextSensitivity`, `TenantContextPolicy`, опциональные `sensitivity`/`expiresAt`/`expired`/`level`/`departmentName` на `ContextSearchHit`, `ContextListItem`, `CitationRef`, `NamedContextSummary/Detail`, `ActiveContextChip`, `reranked` на `ContextSearchResponse`, metadata-only DTO Governance API), `packages/contracts/src/cortex.ts` (`dept_ancestors` на `SessionTokenClaims`, `context_policy`/`has_external_tools` на `CapabilityTokenClaims`/`SpaceTokenClaims`, `InternalRerankerConfig`, `InternalDepartmentSummary`, события `llm.reranker_model_changed`, `policy.context_updated`, `user.department_changed`) и `packages/contracts/src/space.ts` (`CreateSpaceRequest.kind` с `"department" | "company"`). Проверка: `pnpm --filter @megabrain/contracts test` и `pnpm --filter @megabrain/contracts build`.
- [x] 1.2 Добавить в `packages/auth/src/cortex-client.ts` методы `getRerankerConfig()` (`GET /internal/v1/llm-connections/reranker` с безопасным фолбэком 404 → `enabled: false`), `listDepartments()` (`GET /internal/v1/departments`) и `getContextPolicy()` (`GET /internal/v1/policy/context`). Проверка: unit-тесты в `packages/auth/src/cortex-client.test.ts` (или `pnpm --filter @megabrain/auth test`).

## 2. Миграция `004_curation_and_policies.sql`, org-скоупы и логика `ContextStore`

- [x] 2.1 Создать миграцию `packages/space/src/migrations/context/004_curation_and_policies.sql` (`sensitivity` и `expires_at` в `mb_context.context_chunks` и `mb_context.contexts`, индекс `idx_chunks_curation`, опциональные гранты `megabrain_context_ro`, 0 cross-schema FK, `FORCE RLS`) и исправить `toSpaceId()` + `ObjectStore.key()` в `packages/space/src/store.ts` для скоупов `dept:{id}` и `company:{tenant}`. Проверка: unit-тесты в `packages/space/src/context-store.test.ts` и `packages/space/src/store.test.ts`.
- [x] 2.2 Обновить `PostgresContextStore` и `InMemoryContextStore` (`packages/space/src/context-store.ts`):
  - сохранять существующие `verified`/`sensitivity`/`expires_at` при переиндексации (`replaceSourceChunks`) и добавить кураторские методы `curateSource`, `curateContext`, `createOrgContext`, `promoteToOrgContext`, `listTenantContexts`, `listTenantSources`, `revokeShareAdmin`;
  - реализовать ранжирование `+0.20` (только для `verified && !expired`) и штраф `-0.30` (для `expires_at <= now()`), серверную фильтрацию `excludeConfidential` в `search`/`readSourceChunks`/`listSources`, доступ к org-контекстам (`dept:*`/`company:*`) в `listContexts`/`getContext`/`resolveFilteredContextGrantsPg` с `readOnly: true`, и адаптивные именованные чипы `department`/`company` в `listActiveContexts`;
  - добавить хук `rerankCandidates` поверх топ-25 RRF кандидатов до финального среза и записи `retrieval_log`.
  Проверка: расширенные unit-тесты `packages/space/src/context-store.test.ts` и `packages/space/src/context-store.int.test.ts`.

## 3. HTTP-сервер `@megabrain/space`: доступ org-скоупов, `sensitivity` и Governance API

- [x] 3.1 Обновить `packages/space/src/server.ts`: извлекать `context_policy` и `has_external_tools` в `caller()` (включая `tools_hash`), пробрасывать `excludeConfidential` во все context-маршруты (включая `403` на `confidential` в `blocks`/`table`/`file-download-url`), исправить `POST /v1/context/blocks` проверкой `plan.allowedScopes.includes(targetScope)`, поддержать `dept:*`/`company:*` в `POST /v1/spaces` и резолвинг названий департаментов в `GET /v1/contexts/active`. Проверка: тесты `packages/space/src/context-server.test.ts`.
- [x] 3.2 Добавить metadata-only служебные эндпоинты под `technical(req)` в `packages/space/src/server.ts`: `GET/POST /v1/internal/contexts/:tenant`, `GET/PATCH /v1/internal/contexts/:tenant/:contextId`, `POST /v1/internal/contexts/:tenant/:contextId/promote`, `DELETE /v1/internal/contexts/:tenant/:contextId/shares/:shareId`, `GET/PATCH /v1/internal/context-sources/:tenant` — со строгой проверкой отсутствия `body`/`text`/`snippet`/`embedding` в ответах. Проверка: тесты двухконтурной приватности и курации в `packages/space/src/context-server.test.ts`.

## 4. Реранкер (`llm.reranker_model`), `workflows`, `worker` и `gateway`

- [x] 4.1 Реализовать `packages/activities/src/model/reranker-client.ts` (`RerankerClient`: кэш 30 с, `invalidateCache()`, `VaultSecretReader`, env-фолбэк `MB_RERANKER_*`, таймаут `2500ms`, поддержка форматов Cohere/Jina/Voyage/TEI/vLLM, безопасная деградация в `null`) и экспортировать из `@megabrain/activities`. Проверка: unit-тесты `packages/activities/src/model/reranker-client.test.ts`.
- [x] 4.2 Подключить `RerankerClient` и события `llm.reranker_model_changed` / `policy.context_updated` / `user.department_changed` в `packages/worker/src/{cortex-events,runtime,main}.ts` и `packages/worker/scripts/dev-stack.ts` (включая кэшированный `resolveDepartmentNames` и сброс кэша реранкера без переиндексации), а также обновить `packages/workflows/src/agent/{context-citations,agent-workflow,policy}.ts` (`[Verified]`/`[Устарело]` в `formatAmbientSnippetsBlock`, проброс `expiresAt`/`expired`/`sensitivity`/`level` в `CitationRef`, защита `confidential` taint). Проверка: `packages/worker/src/cortex-events.test.ts`, `packages/workflows/src/agent/context-ambient.test.ts` и `packages/workflows/src/replay.test.ts`.
- [x] 4.3 Обновить `packages/gateway/src/connection.ts` (защита `contexts.share` с `targetType === "department"` для не-кураторов) и `packages/cortex-stub/src/server.ts` (`dept_ancestors`, `context_policy`, `has_external_tools` в `spaceToken`/`issueCapability` + заглушки `/internal/v1/llm-connections/reranker` и `/internal/v1/departments`). Проверка: unit-тесты `@megabrain/gateway` (`files.test.ts` / `connection.test.ts`).

## 5. Масштабирование (`MB_CONTEXT_DB_READ_URL`, `pgvectorscale`) и финальная верификация

- [x] 5.1 Добавить `MB_CONTEXT_INDEX_PROFILE` (`"hnsw" | "diskann"`, по умолчанию `"hnsw"`) в `packages/worker/src/config.ts` и `ContextDb` (`packages/space/src/context-store.ts`): проверка `pg_available_extensions` на `vectorscale`, построение частичного индекса `USING diskann` + `SET LOCAL diskann.query_rescore` с безопасным фолбэком на `hnsw`, и исправить дефолт `ContextDb` (`MB_CONTEXT_DB ?? MB_SPACE_DB`) в `packages/worker/scripts/dev-stack.ts`. Проверка: unit-тесты `ContextDb` на профили `hnsw`/`diskann` и фолбэк в `packages/space/src/context-store.test.ts`.
- [x] 5.2 Добавить опциональные профили `context-db-ro` и `context-db-scale` (`pgvectorscale`) и SQL роли `megabrain_context_ro` в `infra/stand/compose.yaml`, `infra/stand/.env.example` и `infra/stand/postgres/`. Проверка: валидация `compose.yaml` и проверка регрессии конфигурации стенда.
- [x] 5.3 Выполнить полную проверку качества `megabrain-core`: `pnpm build`, `eslint` по затронутым пакетам и полный прогон unit/workflow тестов (`pnpm test` + `replay.test.ts`). Проверка: 0 ошибок сборки/линта и 100% прохождение тестов.

## Workflow follow-up

- После реализации и верификации этапа 5 во всех трёх репозиториях синхронизировать delta-спеки и заархивировать `space-context-stage-5`.
