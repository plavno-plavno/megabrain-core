# Proposal

## Why

На этапах 1–4 реализованы хранение `mb_context`, мультимодальный ингест документов/изображений/выжимок, именованные контексты и шаринг (`live`/`snapshot`), а также таблицы (`context.query@1`) и каталог БД. Однако корпоративные уровни иерархии — контекст **Департамента** (`dept:{id}` по `Department.ancestors[]`) и контекст **Компании** (`company:{tenant}`) — не доведены до полного цикла управления: в `store.ts` и `server.ts` есть пробелы для org-скоупов, отсутствует курация (`verified`, `expires_at`, `sensitivity`, `rules`) и фильтрация по `TenantPolicy`, не подключён опциональный реранкер (`llm.reranker_model`), а профиль масштабирования на `MB_CONTEXT_DB_READ_URL` + `pgvectorscale` (`StreamingDiskANN`) ещё не оформлен. Этап 5 завершает целевую архитектуру **Megabrain Context v1.0** единой управляемой корпоративной памятью с запасом масштабирования.

## What Changes

- **Org-скоупы (`dept:{id}` и `company:{tenant}`) и явная публикация вверх:**
  - Исправить `toSpaceId()` и `ObjectStore.key()` (`packages/space/src/store.ts`), расширить `CreateSpaceRequest.kind` на `"department" | "company"`, разрешить `plan.allowedScopes.includes(targetScope)` в `/v1/context/blocks` и чтении/списке/превью org-контекстов (`listContexts`, `getContext`, `listActiveContexts`, `resolveFilteredContextGrantsPg`).
  - Реализовать точные адаптивные чипы `department` (по цепочке `Department.ancestors[]` с названиями отделов) и `company` в `listActiveContexts`, а также защиту `contexts.share` на `targetType === "department"` в Gateway.
- **Курация (`verified`, `expires_at`, `sensitivity`, `rules`) и metadata-only Governance API:**
  - Добавить миграцию `004_curation_and_policies.sql` (денормализация `sensitivity`/`expires_at` в `mb_context.context_chunks` и `mb_context.contexts`, составной индекс, опциональные гранты роли `megabrain_context_ro`, без cross-schema FK).
  - Исправить `replaceSourceChunks`, чтобы переиндексация сохраняла кураторские флаги (`verified`, `sensitivity`, `expires_at`).
  - Реализовать ранжирование по закону №4 концепта: бонус `+0.20` за `verified` применяется только при неистёкшем `expires_at`, просроченные источники получают штраф `-0.30` и маркируются в ответах/цитатах/ambient-сниппетах.
  - Добавить metadata-only служебные эндпоинты `/v1/internal/contexts/:tenant*` и `/v1/internal/context-sources/:tenant` (под техническим токеном Cortex) для создания org-контекстов, курации, явной публикации вверх (`promote`) и отзыва шарингов без утечки контента в Cortex.
- **Политика данных (`TenantPolicy.context_policy`) и защита `sensitivity = 'confidential'`:**
  - Расширить `@megabrain/contracts` (`ContextSensitivity`, `TenantContextPolicy`, `context_policy` и `has_external_tools` в `CapabilityTokenClaims`/`SpaceTokenClaims`, `dept_ancestors` в `SessionTokenClaims`, события `llm.reranker_model_changed`, `policy.context_updated`, `user.department_changed`).
  - Исключать источники `sensitivity = 'confidential'` на сервере при запуске с инструментами класса `external` (когда `context_policy.blockConfidentialWithExternalTools !== false`) и усилить защиту в `agent-workflow.ts`/`policy.ts`.
- **Опциональный реранкер (`llm.reranker_model`) и масштабирование (`MB_CONTEXT_DB_READ_URL`, `pgvectorscale`):**
  - Добавить `CortexClient.getRerankerConfig()`, `RerankerClient` (Vault `secretRef`, кэш 30 с, сброс по `llm.reranker_model_changed`, фолбэк при ошибке/таймауте) и переранжирование топ-25 кандидатов RRF внутри `ContextStore.search()`.
  - Добавить профиль индекса `MB_CONTEXT_INDEX_PROFILE=hnsw|diskann` (`pgvectorscale` `StreamingDiskANN` с безопасным фолбэком на `hnsw`), исправить дефолт `ContextDb` в `dev-stack.ts` и оформить профили `context-db-ro` и `context-db-scale` в `infra/stand/compose.yaml`.
- **Отложено на следующие этапы (Post-MVP):**
  - Индексация и транскрипция аудио/видео (`llm.stt_model`, очередь `tools-asr`, `.derived/*.transcript.json`) — остаётся отложенной задачей Post-MVP (архитектурные слоты в схеме и якорях сохранены).
  - Переход лексического поиска с `tsvector`/`pg_trgm` на `ParadeDB pg_search` (BM25/Tantivy) — отложен как опциональное расширение для 10M+ чанков.
  - Межтенантная федерация контекстов (Cortex single-tenant).

## Capabilities

### New Capabilities
- `org-context-governance`: управление контекстами уровней Департамента и Компании, курация (`verified`, `expires_at`, `sensitivity`, `rules`), явная публикация вверх (`promote`) и metadata-only служебный API для Cortex.

### Modified Capabilities
- `context-storage`: поддержка org-скоупов в `toSpaceId`/`ObjectStore`, денормализация `sensitivity`/`expires_at` в `004_curation_and_policies.sql`, роль `megabrain_context_ro`, профиль индекса `pgvectorscale` (`StreamingDiskANN`) и compose-профили `MB_CONTEXT_DB_READ_URL` / `pgvectorscale`.
- `context-retrieval`: ранжирование с учётом `verified` и просрочки `expires_at` (`-0.30`), серверная фильтрация `sensitivity = 'confidential'` по `context_policy` и `has_external_tools`, опциональный реранкер `llm.reranker_model` поверх топ-25 RRF, доступ и адаптивные чипы для org-контекстов `dept:*`/`company:*` и защита шаринга на департамент.

## Impact

- Пакеты: `@megabrain/contracts`, `@megabrain/auth`, `@megabrain/space`, `@megabrain/activities`, `@megabrain/workflows`, `@megabrain/worker`, `@megabrain/gateway`, `@megabrain/cortex-stub`, `infra/stand/`.
- Совместимость: все новые поля и миграции аддитивные; существующие Single-DB/HNSW установки продолжают работать без настройки реранкера и `pgvectorscale`.
- Смежные репозитории: `megabrain-cortex` (раздел `/contexts`, кураторские права, `context_policy`, `llm.reranker_model`, события переноса департамента) и `megabrain-client` (чипы Департамента/Компании, бейджи `Verified`/срока, read-only секция org-контекстов).
