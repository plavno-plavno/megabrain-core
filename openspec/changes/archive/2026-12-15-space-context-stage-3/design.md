# Design

## Context

См. мотивацию и скоуп этапа 3 в [proposal.md](./proposal.md).
На этапах 1–2 в `megabrain-core` уже реализованы:
- изолированная схема `mb_context` (`packages/space/src/migrations/context/001_context_schema.sql`) с `FORCE RLS` по `mb.tenant`, таблицами `context_index_state`, `indexed_sources`, `context_chunks` (с полями `version_id` и `is_current`) и `retrieval_log`, работающая в Single-DB и Split-DB (`MB_CONTEXT_DB`);
- `buildEffectiveContextPlan`, `PgContextStore` / `InMemoryContextStore` (`packages/space/src/context-store.ts`) и роуты `/v1/context/{search,read,list,blocks}` (`packages/space/src/server.ts`);
- платформенные инструменты `context.{search,read,list}@1` (`packages/contracts/src/tool-classes.ts`, `packages/activities/src/tools/context.ts`, `packages/activities/src/run/activities.ts`) и `planApproval` с защитой `untrustedContextReadInTurn` (`packages/workflows/src/agent/policy.ts`);
- проксирование `files.*` и `context.blocks` из Gateway (`packages/gateway/src/space-files.ts`, `connection.ts`).

Этап 3 добавляет именованные контексты, ссылочный состав, режимы шаринга `live`/`snapshot`, мгновенный ACID-отзыв и инструменты `context.save@1` / `context.share@1`.

## Goals / Non-Goals

**Goals:**
- Полная переносимость `mb_context`: ноль cross-schema FK, идентичная работа в Single-DB и Split-DB (`MB_CONTEXT_DB`), `FORCE RLS` на всех 4 новых таблицах.
- Ссылочная дедупликация: ноль дублирования строк `context_chunks` и эмбеддингов при включении источника в произвольное число контекстов.
- Настоящая неизменяемость режима `snapshot`: загрузка новой версии файла в Space-источнике не меняет и не ломает выдачу ранее созданного снимка; удаление файла в Space (комплаенс) по-прежнему удаляет чанки немедленно.
- Серверная авторизация без доверия клиенту/агенту: проверка владения `ref_scope`, проверка членства в целевом Space на Gateway при шаринге, строгий запрет утечки `personal:*` и `target_type = 'user'` в общие Space, defense-in-depth `approval: always` для `context.share@1` в `policy.ts`.

**Non-Goals:**
- Профилирование XLSX/CSV, DuckDB и `context.query@1` (этап 4).
- Админ-консоль `/contexts`, кураторские `Verified`/TTL и политика `sensitivity` (этап 5).
- Аудио/ASR (отложено в Post-MVP).

## Decisions

### 1. Миграция `002_named_contexts.sql` и сохранение версий чанков для активных снимков
- **Выбор:** Новая идемпотентная миграция `packages/space/src/migrations/context/002_named_contexts.sql` создаёт:
  - `mb_context.contexts (tenant, id, level, scope_id, thread_id, name, description, rules, is_default, verified, created_by, updated_at, archived_at)` с `PK (tenant, id)` и индексом `(tenant, scope_id, archived_at)`;
  - `mb_context.context_members (tenant, context_id, ref_type, ref_scope, ref_id, pinned_version, label, added_by, added_at)` с `PK (tenant, context_id, ref_type, ref_scope, ref_id)` и локальным FK `(tenant, context_id) -> mb_context.contexts(tenant, id) ON DELETE CASCADE` (внутри одной схемы `mb_context`!);
  - `mb_context.context_snapshots (tenant, id, context_id, members_json, created_by, created_at)` с `PK (tenant, id)` и локальным FK на `mb_context.contexts`;
  - `mb_context.context_shares (tenant, id, context_id, mode, snapshot_id, target_type, target_id, permissions, can_reshare, granted_by, expires_at, revoked_at, created_at)` с `PK (tenant, id)` и индексом `(tenant, target_type, target_id) WHERE revoked_at IS NULL`;
  - `GRANT` роли `megabrain_context` и `ENABLE`/`FORCE ROW LEVEL SECURITY` с политикой `context_tenant` на всех 4 таблицах.
- **Сохранение версий для снимков:** В `replaceSourceChunks` перед заменой чанков источника проверяем, ссылается ли на старую `(scope, source_id, version_id)` хотя бы один активный (неотозванный, неистёкший) `context_shares` с `mode = 'snapshot'` (через `context_snapshots.members_json`) или `context_members.pinned_version`. Если да — старые чанки помечаются `UPDATE ... SET is_current = false` вместо `DELETE`, чтобы поиск по снимку продолжал находить точную версию `v1`, а live-поиск (`is_current = true`) видел только `v2`. Если старая версия нигде не закреплена — удаляем как раньше. При `deleteSource` (удаление файла пользователем) чанки удаляются полностью (требование комплаенса §10).
- **Альтернатива:** Копировать тексты и векторы чанков в отдельную таблицу снимков. Отвергнуто: нарушает принцип дедупликации векторов §7, раздувает память HNSW и усложняет комплаенс-удаление.

### 2. Серверное расширение `EffectiveContextPlan` и разрешение `live`/`snapshot` грантов
- **Выбор:** Расширяем `EffectiveContextPlan` полями:
  - `sharedGrants: readonly ResolvedSharedGrant[]` (вычисляется внутри `ContextStore.resolveActiveGrants` по целевым парам `(target_type, target_id)` вызывающего);
  - `contextIds?: readonly string[]` (опциональный сужающий фильтр из `ContextSearchRequest`; сервер пересекает его с контекстами, доступными вызывающему в его `primaryScope` или через `sharedGrants`, так что передать чужой `ctx_foreign` невозможно).
- **Целевые идентификаторы вызывающего (строго на сервере из токена + контекста запроса):**
  - В общем Space (`isSharedSpace = true`, `spaceId = 'spc_1'`):
    - `('space', 'spc_1')`
    - `('thread', 'spc_1/' + threadId)` (если передан `threadId`)
    - `('department', String(deptId))` для каждого `deptId` из `dept_ancestors`
    - **`('user', userId)` намеренно ИСКЛЮЧЁН** в общем Space, чтобы личные шары не утекали в коллективный чат.
  - В личном чате (`isSharedSpace = false`):
    - `('conversation', conversationId)` (если передан `conversationId`)
    - `('user', userId)`
    - `('department', String(deptId))` для каждого `deptId` из `dept_ancestors`.
- **Разрешение участников:**
  - `mode = 'live'`: рекурсивное разворачивание `context_members` с `max_depth = 3` и `visited: Set<string>` для защиты от циклов. Для `ref_type = 'file'` → `(scope = ref_scope, source_id = ref_id, version_id = pinned_version ?? CURRENT)`; для `ref_type = 'prefix'` → `(scope = ref_scope, source_id LIKE prefix || '%', CURRENT)`; для `ref_type = 'thread'` → `(scope = ref_scope, (source_id = 'thread:' || ref_id OR origin_thread_id = ref_id), CURRENT)`; `connection`/`dataset` пропускаются при поиске статических чанков (никогда не обходят MCP Intersection Law).
  - `mode = 'snapshot'`: берётся исключительно `members_json` из `context_snapshots WHERE id = share.snapshot_id` — список конкретных `{ refType, refScope, refId, versionId, sha256 }` на момент создания снимка (вложенные контексты, префиксы и треды материализуются в конкретные `(refScope, refId, versionId)` прямо при создании снимка!).
- **Поиск, веса и taint:**
  - В `PgContextStore.search` и `InMemoryContextStore.search` к базовым чанкам `allowedScopes` (`is_current = true`) добавляются чанки, соответствующие разрешённым `sharedGrants` (для snapshot-ссылок — с фильтром `version_id = pinnedVersion`, без требования `is_current = true`). При заданном `contextIds[]` поиск выполняется только по источникам запрошенных разрешённых контекстов.
  - Вес уровня чанка из расшаренного/прикреплённого контекста — `1.15` (между родным тредом `1.25` и базовым Space `1.10`, концепт §6).
  - Любой хит, полученный через `sharedGrants` (или из `shared:`/`dept:`/`company:`), выставляет `containsSharedContext = true` → в `agentWorkflow` выставляется `untrustedContextReadInTurn = true`.
  - В `ContextSearchHit` добавляется опциональное поле `contextId?: string` / `shareId?: string` (и `versionId?: string`), чтобы клиент и `context.read@1` могли точно открыть версию снимка.

### 3. Доступ к чтению (`POST /v1/context/read`) и превью (`POST /v1/context/blocks`) для расшаренных источников
- **Выбор:**
  - `POST /v1/context/read` принимает опциональные `threadId?`, `conversationId?`, `versionId?` и разрешает чтение как по `plan.allowedScopes`, так и по активным `sharedGrants` (с проверкой `versionId` для снимка).
  - `POST /v1/context/blocks` принимает опциональные `sourceScope?`, `versionId?`, `threadId?`, `conversationId?`. Если `sourceScope` не задан или равен `c.spaceId`, действует прежняя проверка `canRead`. Если `sourceScope !== c.spaceId`, Space-сервис проверяет наличие активного `sharedGrant`, покрывающего `(sourceScope, path, versionId?)`, и при наличии читает `.derived/{path}.blocks.json` (или извлекает блоки нужной `versionId` из S3, если `versionId` задана) из скоупа `sourceScope`. При отзыве шаринга или `mb:space-revoked` сразу возвращается `403`/`404`.
  - В `SpaceFiles` и Gateway `context.blocks` пробрасываются `sourceScope?`, `versionId?`, `threadId?`, `conversationId?`.

### 4. Платформенные инструменты `context.save@1` и `context.share@1` и принудительное согласование
- **Выбор:**
  - В `@megabrain/contracts/src/tool-classes.ts`: добавляем `CONTEXT_SAVE_TOOL_KEY = "context.save@1"` и `CONTEXT_SHARE_TOOL_KEY = "context.share@1"`, включаем их в `PLATFORM_CONTEXT_TOOL_KEYS` и `REGISTRY_QUEUES` (оба → очередь `"space"`).
  - В `packages/activities/src/tools/context.ts` и `packages/activities/src/run/catalog.ts`:
    - `context.search@1`: добавляем опциональный `contextIds?: string[]` и `conversationId?`.
    - `context.save@1`: `{ contextId?, name?, description?, members: [{ refType: 'file'|'prefix'|'thread'|'context', refId, label? }] }` — создаёт новый именованный контекст в текущем скоупе запуска или добавляет участников в существующий (`POST /v1/contexts` или `POST /v1/contexts/:id/members`).
    - `context.share@1`: `{ contextId, mode: 'live'|'snapshot', targetType: 'space'|'thread'|'conversation'|'user', targetId, expiresAt? }` — вызывает `POST /v1/contexts/:id/shares`.
  - В `packages/workflows/src/agent/policy.ts`:
    - В `planApproval` добавляем безусловное правило до `switch (tool.approval)`:
      если `tool.key === "context.share@1" || tool.key === "registry:context.share@1"`, всегда возвращать `{ kind: "ask", scope: "call", reason: "policy" }`. Это служит defense-in-depth поверх `approval: "always"` в capability-токене Cortex.
  - В `packages/workflows/src/agent/agent-workflow.ts`:
    - В `summarizeToolCall` добавляем человекочитаемые описания без ML-жаргона (`context.save` → «Сохраняет контекст «...»», `context.share` → «Делится контекстом…»).
    - Для `retrieveContext` и `context.search`/`read` пробрасываем `conversationId` (для личного harness) наряду с `threadId` (для Space), чтобы активные шары на конкретный диалог тоже подхватывались в ambient retrieval! Проверим replay-безопасность: добавление опционального поля `conversationId` в существующий вход `retrieveContext` внутри уже защищённой ветки `patched("context-ambient-v1")` не добавляет новых команд Temporal и полностью детерминировано при replay!

### 5. Space HTTP API `/v1/contexts/*` и Gateway WS `contexts.*`
- **Выбор:**
  - Space HTTP (авторизация тем же ES256 capability/space токеном + `isSpaceAccessRevoked`):
    - `GET /v1/contexts?includeShared=true` — контексты текущего скоупа + входящие активные шары;
    - `GET /v1/contexts/active?threadId=...&conversationId=...` — компактный список активных контекстов для `<ContextBar>` (базовый уровень + `hasDepartmentContext` + активные расшаренные/прикреплённые контексты с `mode`, `snapshotAt`, `memberCount`);
    - `POST /v1/contexts` — создать контекст (с опциональными начальными `members`);
    - `GET /v1/contexts/:contextId` — детали контекста, `members[]` и `shares[]` (только для участников скоупа-владельца либо получателя активного шаринга; получателю чужого шаринга возвращается read-only состав без списка чужих `shares[]`!);
    - `PATCH /v1/contexts/:contextId` — переименовать, обновить `description` или архивировать (`archived: true`);
    - `POST /v1/contexts/:contextId/members` и `DELETE /v1/contexts/:contextId/members` — добавить/удалить ссылки (удаление ссылки не удаляет файл);
    - `POST /v1/contexts/:contextId/shares` — расшарить (`live` или `snapshot`, при `snapshot` материализует `context_snapshots` в той же транзакции);
    - `DELETE /v1/contexts/:contextId/shares/:shareId` — мгновенный отзыв (`revoked_at = now()`).
  - Gateway WS (`packages/contracts/src/protocol.ts`, `packages/gateway/src/connection.ts`, `space-files.ts`):
    - Команды `contexts.list`, `contexts.active`, `contexts.get`, `contexts.create`, `contexts.update`, `contexts.members.add`, `contexts.members.remove`, `contexts.share`, `contexts.share.revoke`.
    - При `contexts.share` в `targetType = 'space'` или `'thread'` Gateway проверяет членство вызывающего пользователя в целевом Space через `requireSpaceMember(targetSpaceId)` до отправки в Space-сервис — это гарантирует, что пользователь не может навязать контекст в чужой Space, где он не состоит.

## Risks / Trade-offs

- **[Risk] Рост числа неактуальных версий в `mb_context.context_chunks` при большом количестве снимков** → Сохраняются (`is_current = false`) только версии, на которые ссылается хотя бы один активный `context_snapshot` или `pinned_version`; для неиспользуемых версий сохраняется прежний `DELETE`, а частичные HNSW/GIN индексы (`WHERE is_current = true`) не раздуваются старыми версиями.
- **[Risk] Снимок ссылается на файл, который переиндексировался на новое поколение эмбеддингов** → Для snapshot-версий лексический поиск (`tsv_ru`/`tsv_en`/`tsv_simple`) и чтение `readSourceChunks` работают по `(scope, source_id, version_id)` без жёсткой отсечки по `is_current = true`, а `embed_generation` допускает fallback к сохранившимся чанкам закреплённой версии.
- **[Risk] Утечка списка чужих шарингов при открытии расшаренного контекста получателем** → `GET /v1/contexts/:id` возвращает массив `shares[]` только если `context.scope_id === c.spaceId`; получатель шаринга из другого Space видит только название, описание, режим/дату снимка и список участников.
- **[Risk] Нарушение replay старых `agentWorkflow`** → Не добавляются новые шаги/активности в старую историю; защита `context.share@1` в `policy.ts` чистая и детерминированная, а `conversationId` передаётся только в новые вызовы внутри существующего `patched("context-ambient-v1")`.

## Migration Plan

1. Применить идемпотентную миграцию `002_named_contexts.sql` на `MB_CONTEXT_DB` (или `MB_SPACE_DB` в Single-DB режиме) — миграция чисто аддитивная (`CREATE TABLE IF NOT EXISTS`), не блокирует существующий поиск и индексацию.
2. Обновить `@megabrain/contracts` (пересобрать пакет, чтобы `megabrain-cortex` подхватил `CONTEXT_SAVE_TOOL_KEY` и `CONTEXT_SHARE_TOOL_KEY`).
3. Развернуть обновлённые Space-сервис, воркеры (`tools-space`) и Gateway; старые клиенты без поддержки `contexts.*` продолжают работать без изменений.
4. Откат: остановка использования новых роутов/инструментов и (при необходимости) `DROP TABLE` четырёх новых таблиц без затрагивания `indexed_sources` и `context_chunks`.
