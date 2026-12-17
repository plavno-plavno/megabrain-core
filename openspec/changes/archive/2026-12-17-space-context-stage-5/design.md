# Design

## Context

См. [proposal.md](./proposal.md) и `docs/concept/megabrain-context-concept.md` (§5–§12). На этапах 1–4 в `megabrain-core` уже реализованы:
- `ContextDb` с поддержкой `writePool` и `readPool` (`MB_CONTEXT_DB_READ_URL`), схема `mb_context` без cross-schema FK и с `FORCE RLS`;
- `buildEffectiveContextPlan`, который уже строит каскад `allowedScopes = [primary, ...dept:*, company:{tenant}]` и весит уровни (`1.25 / 1.15 / 1.10 / 1.05 / 1.00`);
- `indexed_sources.{verified, sensitivity, expires_at}`, `context_chunks.verified`, `contexts.{verified, rules}`;
- `EmbeddingClient` + `CortexClient.getEmbeddingConfig()` + `VaultSecretReader` + hot-reload через `mb.cortex.events`.

Аудит текущей кодовой базы выявил конкретные пробелы для Этапа 5:
1. `toSpaceId()` и `ObjectStore.key()` (`packages/space/src/store.ts:80-84, 133-149`) портят скоупы `dept:*` / `company:*`, добавляя префикс `personal:`.
2. `POST /v1/context/blocks` (`packages/space/src/server.ts:1454-1469`) не проверяет `plan.allowedScopes.includes(targetScope)`, блокируя чтение org-файлов.
3. `listContexts` / `getContext` / `resolveFilteredContextGrantsPg` (`context-store.ts`) не включают org-контексты (`dept:*` / `company:*`) из `plan.allowedScopes`, а `listActiveContexts` возвращает один неименованный чип `"Департамент"` и не проверяет `mb_context.contexts` для `company:*`.
4. `replaceSourceChunks` (`context-store.ts:1255`) затирает `verified` обратно в `false` при переиндексации, `expires_at` вообще не участвует в ранжировании, а `sensitivity` и `context_policy` не фильтруются (причём для токенов с `tools_hash` Space-сервис не видит риски инструментов без явного claim `has_external_tools`).
5. `ContextDb.ensureGenerationIndex` и `search()` жёстко привязаны к `hnsw`, а в `dev-stack.ts:83` `ContextDb` не подставляет `spaceDbUrl` по умолчанию.

## Goals / Non-Goals

**Goals:**
- Сделать уровни `dept:{id}` (наследование по `Department.ancestors[]`) и `company:{tenant}` полноценными первоклассными скоупами для хранения, поиска, превью, инспекции и курации.
- Реализовать кураторскую модель (`verified`, `expires_at`, `sensitivity`, `rules`, `promote`) с metadata-only служебным API для Cortex Admin Console (ноль контента в Cortex) и сохранением флагов при переиндексации.
- Обеспечить ранжирование по концепту (`+0.20` только для неистёкшего `verified`, `-0.30` для `expires_at <= now()`) и строгую серверную фильтрацию `sensitivity = 'confidential'` при `context_policy.blockConfidentialWithExternalTools && has_external_tools`.
- Подключить опциональный реранкер `llm.reranker_model` поверх топ-25 кандидатов RRF с кэшем 30 с, hot-reload и мгновенной деградацией к RRF.
- Оформить профиль масштабирования: `MB_CONTEXT_INDEX_PROFILE=hnsw|diskann` (`pgvectorscale` с автофолбэком на `hnsw`), роль `megabrain_context_ro` и compose-профили `context-db-ro` / `context-db-scale`.

**Non-Goals:**
- Аудио/видео индексация и ASR (`llm.stt_model`, `tools-asr`) — Post-MVP.
- Замена `tsvector` на `ParadeDB pg_search` — отложено.
- Прямая запись контента в `dept:*`/`company:*` обычными пользователями через клиентский WS без кураторской авторизации.

## Decisions

### 1. Контракты (`@megabrain/contracts`)
- `packages/contracts/src/context.ts`:
  - `ContextSensitivity = z.enum(["public", "internal", "confidential"])`.
  - `TenantContextPolicy`:
    ```ts
    export const TenantContextPolicy = z.object({
      blockConfidentialWithExternalTools: z.boolean().default(true),
      defaultSensitivity: ContextSensitivity.default("internal"),
      allowDepartmentPublishByUnitHead: z.boolean().default(true),
      defaultExpirationDays: z.number().int().positive().max(3650).nullable().default(null),
      allowExternalShare: z.boolean().default(false),
    });
    ```
  - Расширить `ContextSearchHit`, `ContextListItem`, `CitationRef`, `NamedContextSummary/Detail`, `ActiveContextChip` опциональными полями `sensitivity?`, `expiresAt?`, `expired?`, `level?`, `departmentName?`, а `ContextSearchResponse` — `reranked?: boolean`.
  - Добавить DTO для metadata-only Governance API: `InternalCreateOrgContextRequest`, `InternalCurateContextRequest`, `InternalPromoteContextRequest`, `InternalCurateSourceRequest`, `InternalContextSourceSummary` (строго без `body`/`text`/`snippet`/`embedding`!).
- `packages/contracts/src/cortex.ts`:
  - Добавить `dept_ancestors?: number[]` в `SessionTokenClaims`.
  - Добавить `context_policy?: TenantContextPolicy` в `CapabilityTokenClaims` и `SpaceTokenClaims`, и `has_external_tools?: boolean` в `CapabilityTokenClaims`.
  - Добавить `InternalRerankerConfig` (`{ enabled, baseUrl?, secretRef?, model?, topN, provider? }`), `InternalDepartmentSummary` (`{ id, name, parentId, ancestors }`).
  - Добавить в `CortexEvent`: `llm.reranker_model_changed`, `policy.context_updated`, `user.department_changed`.
- `packages/contracts/src/space.ts`: расширить `CreateSpaceRequest.kind` на `"personal" | "shared" | "department" | "company"`.

### 2. Миграция `004_curation_and_policies.sql` и Org-скоупы
- `packages/space/src/migrations/context/004_curation_and_policies.sql` (строго в `mb_context`, без FK на `public.*`):
  - `ALTER TABLE mb_context.context_chunks ADD COLUMN IF NOT EXISTS sensitivity text NOT NULL DEFAULT 'internal' CHECK (sensitivity IN ('public','internal','confidential'));`
  - `ALTER TABLE mb_context.context_chunks ADD COLUMN IF NOT EXISTS expires_at timestamptz;`
  - `ALTER TABLE mb_context.contexts ADD COLUMN IF NOT EXISTS sensitivity text NOT NULL DEFAULT 'internal' CHECK (sensitivity IN ('public','internal','confidential'));`
  - `ALTER TABLE mb_context.contexts ADD COLUMN IF NOT EXISTS expires_at timestamptz;`
  - Индекс `idx_chunks_curation ON mb_context.context_chunks (tenant, scope, sensitivity, expires_at) WHERE is_current = true`.
  - Идемпотентный `DO $$ ... END $$` блок: если роль `megabrain_context_ro` существует, выдать ей `USAGE ON SCHEMA mb_context` и `SELECT ON ALL TABLES IN SCHEMA mb_context` (плюс `ALTER DEFAULT PRIVILEGES` на `SELECT`).
- `packages/space/src/store.ts`:
  - `toSpaceId(id)`: распознавать `personal:`, `shared:`, `dept:`, `company:` — не добавлять `personal:` к `dept:*` и `company:*`!
  - `ObjectStore.key(tenant, spaceId, path)`: для `dept:{id}` / `company:{tenant}` формировать `${tenant}/${spaceId}/${cleanPath}`.

### 3. Курация, ранжирование, `sensitivity` и Governance API (`@megabrain/space`)
- `replaceSourceChunks`: если вызывающий (например, `commitIndexedChunks`) не передал `verified`/`sensitivity`/`expiresAt`, сохранять текущие значения из `mb_context.indexed_sources` (`COALESCE(EXCLUDED..., indexed_sources...)` либо явное чтение перед перезаписью) и копировать их в новые строки `context_chunks`!
- Ранжирование в `PostgresContextStore.search()` и `InMemoryContextStore.search()`:
  - `isExpired = Boolean(row.expiresAt && Date.parse(row.expiresAt) <= nowMs)`.
  - `verifiedBonus = row.verified && !isExpired ? 0.20 : 0`.
  - `expiredPenalty = isExpired ? -0.30 : 0`.
  - Итоговый скор RRF = `rrfScore * levelWeight + verifiedBonus + expiredPenalty`.
- Серверная фильтрация `sensitivity`:
  - `EffectiveContextPlan` получает `excludeConfidential: boolean`, вычисляемый в `caller()` (`server.ts`) как `(contextPolicy.blockConfidentialWithExternalTools !== false) && hasExternalTools`, где `hasExternalTools = claims.has_external_tools === true || (hasInlineTools && claims.tools.some(t => t.risk === "external"))`.
  - При `excludeConfidential === true`: SQL и InMemory фильтруют `sensitivity <> 'confidential'` в `search`, `readSourceChunks`, `listSources`, а `blocks` / `table` / `file-download-url` отклоняют чтение `confidential`-источника с `403`.
- Org-контексты в `listContexts`, `getContext`, `listActiveContexts`, `resolveFilteredContextGrantsPg`:
  - Контексты с `scope_id IN plan.allowedScopes` и `level IN ('department','company')` всегда включаются в `listContexts` / `getContext` с `readOnly: true` и доступны для фильтра `contextIds[]`.
  - `listActiveContexts` проверяет `mb_context.contexts` и `mb_context.indexed_sources` для каждого `dept:{id}` из `deptAncestors` и `company:{tenant}`, разрешая названия департаментов через опциональный `resolveDepartmentNames` (кэшированный вызов `CortexClient.listDepartments()`, TTL 60 с) и возвращая адаптивные чипы с `contextId?`, `sourceScope`, `label`, `verified`, `expiresAt?`, `departmentName?`.
- Metadata-only Governance API (`server.ts`, под `technical(req)`):
  - `GET /v1/internal/contexts/:tenant`, `POST /v1/internal/contexts/:tenant`, `GET /v1/internal/contexts/:tenant/:contextId`, `PATCH /v1/internal/contexts/:tenant/:contextId`, `POST /v1/internal/contexts/:tenant/:contextId/promote`, `DELETE /v1/internal/contexts/:tenant/:contextId/shares/:shareId`, `GET /v1/internal/context-sources/:tenant`, `PATCH /v1/internal/context-sources/:tenant`.
  - Строгая проверка: ни один обработчик не выбирает `body` / `embedding` и не возвращает тексты/сниппеты.

### 4. Реранкер (`llm.reranker_model`) и профиль `pgvectorscale` (`StreamingDiskANN`)
- `packages/auth/src/cortex-client.ts`: `getRerankerConfig()` (`GET /internal/v1/llm-connections/reranker`), `listDepartments()` (`GET /internal/v1/departments`), `getContextPolicy()` (`GET /internal/v1/policy/context`).
- `packages/activities/src/model/reranker-client.ts`:
  - `RerankerClient` (зеркало `EmbeddingClient`): 30 с кэш + `invalidateCache()`, `VaultSecretReader`, env-фолбэк (`MB_RERANKER_URL`, `MB_RERANKER_MODEL`, `MB_RERANKER_API_KEY`, `MB_RERANKER_TOP_N`), таймаут `2500ms`.
  - Поддержка стандартных форматов ответа `/rerank` (Cohere v2 / Jina / Voyage / TEI / vLLM: `results[]`, `data[]`, массив объектов с `index` и `relevance_score`/`score`).
  - При любой ошибке / таймауте / `enabled: false` возвращает `null` → поиск мгновенно оставляет порядок RRF (`reranked: false`).
- Точка интеграции реранкера: опциональный колбэк `rerankCandidates` в `ContextStoreSearchInput` (передаётся из `SpaceServerOptions.rerank`), вызывается поверх топ-25 RRF кандидатов до `.slice(0, safeLimit)` в `PostgresContextStore.search()` и `InMemoryContextStore.search()`, затем в `retrieval_log` пишутся финальные `chunk_ids`.
- `pgvectorscale` (`ContextDb` в `packages/space/src/context-store.ts`):
  - `MB_CONTEXT_INDEX_PROFILE` (`"hnsw" | "diskann"`, по умолчанию `"hnsw"`).
  - В `ensureGenerationIndex`: если `indexProfile === "diskann"`, проверяет `pg_available_extensions` на `'vectorscale'`; если доступно — `CREATE EXTENSION IF NOT EXISTS vectorscale` и создаёт индекс `USING diskann ((embedding::halfvec(${dims})) halfvec_cosine_ops) WHERE is_current = true AND embed_generation = ${gen}`; если нет — логирует предупреждение и откатывается на `hnsw`.
  - В `search()`: при активном `diskann` выполняет `SET LOCAL diskann.query_rescore = 50`, иначе `SET LOCAL hnsw.iterative_scan = relaxed_order`.
- `infra/stand/compose.yaml` + `.env.example`: добавить опциональные профили `context-db-ro` и `context-db-scale` (`timescale/timescaledb-ha:pg17` или конфигурируемый `${CONTEXT_DB_SCALE_IMAGE}`) и SQL создания `megabrain_context_ro`.

### 5. Gateway, Workflow и `cortex-stub`
- `packages/gateway/src/connection.ts`: запретить `contexts.share` с `targetType === "department"` для обычных пользователей (разрешать только если `roles` содержит `superuser` / `client-admin` / `context-curator` / `unit-head`).
- `packages/workflows/src/agent/context-citations.ts`: в `formatAmbientSnippetsBlock` добавлять теги `[Verified]` (если `verified && !expired`) и `[Устарело]` (если `expired`), а в `buildCitationsFromAnswer` пробрасывать `verified`, `expiresAt`, `expired`, `sensitivity`, `level`.
- `packages/workflows/src/agent/agent-workflow.ts` & `policy.ts`: дополнительная страховка — если в ходе появился хит с `sensitivity === "confidential"`, помечать `untrustedContextRead = true` (и при строгой политике эскалировать `external`-инструменты).
- `packages/cortex-stub/src/server.ts`: добавить `dept_ancestors`, `context_policy`, `has_external_tools` в `issueCapability` и `spaceToken`, а также заглушки `/internal/v1/llm-connections/reranker` и `/internal/v1/departments`.

## Risks / Trade-offs

- **[Risk] Переиндексация затирает `verified`/`sensitivity`/`expires_at`** → Решено на уровне SQL (`COALESCE` / сохранение текущих кураторских колонок при `replaceSourceChunks` без явного override) и покрыто тестами.
- **[Risk] Реранкер тормозит чат при деградации внешнего API** → Жёсткий таймаут `2500ms` + немедленный fallback на RRF с `reranked: false`, кэш конфигурации 30 с.
- **[Risk] Образ PG без `pgvectorscale` при включённом `MB_CONTEXT_INDEX_PROFILE=diskann`** → Автопроверка `pg_available_extensions` с безопасным откатом на `hnsw` и понятным логом.
- **[Risk] Рассинхрон `has_external_tools` при `tools_hash`** → Вычисление `has_external_tools` на стороне Cortex в момент выпуска capability-токена исключает сетевой поход из `@megabrain/space`.
