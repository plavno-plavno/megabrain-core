# Design: Контекст и векторный поиск — Этап 1 (`megabrain-core`)

## Context

См. `proposal.md` (Why / What Changes) и `docs/concept/megabrain-context-concept.md` (v1.0). В `megabrain-core` уже работают:
- PostgreSQL `17.12-alpine` (`FORCE RLS` в `001_space.sql`–`004_workspace_search.sql`), `SpaceDb` и `PostgresWorkspaceSearchStore` (уже принимает `urlOrPool: string | pg.Pool`);
- SeaweedFS `4.56` с версионированием (`space/{tenant}/{user}/...` и `space/{tenant}/spaces/{spaceId}/...`, служебный префикс `.derived/`);
- `text-extract.ts` (`unpdf`, `mammoth`, `exceljs`), но PDF сейчас склеивает страницы (`mergePages: true`);
- Temporal 1.32.2 (`agentWorkflow`, `spaceThreadWorkflow`, `watchWorkflow`, `provisionUserWorkflow`), Redpanda v26.2.8 (`mb.agent.events`, `mb.cortex.events`), OpenBao KV v2, Redis 8.8.5;
- политика согласований `planApproval` (`policy.ts`) с `localReadInTurn`.

## Goals / Non-Goals

**Goals:**
- Запустить полноценный Postgres-first векторно-гибридный поиск (`pgvector 0.8+`) в одной БД по умолчанию с гарантированной возможностью перенести `mb_context` на выделенный PG-сервер (`MB_CONTEXT_DB` + `MB_CONTEXT_DB_READ_URL`) простым переключением env-переменной.
- Обеспечить безостановочную смену модели эмбеддингов (любой размерности `64..4000`) через нетипизированный `halfvec` + частичные HNSW-индексы по `embed_generation`.
- Встроить `context.{search,read,list}@1` и cache-safe ambient retrieval так, чтобы сотрудник получал проверяемые постраничные цитаты без единого лишнего клика, не ломая KV-cache LLM и replay Temporal.

**Non-Goals:**
- Отдельная векторная БД (Qdrant/Milvus/Weaviate) на старте.
- VLM/OCR-индексация изображений и выжимки тредов (Этап 2).
- Именованные пользовательские контексты и межчатовый шаринг (Этап 3).
- Таблицы DuckDB/Datasets и семантический каталог БД `mcp-toolbox` (Этап 4).
- Аудио/ASR (отложено Post-MVP).

## Decisions

### 1. Схема `mb_context` + опциональный `MB_CONTEXT_DB` с инвариантом «0 cross-DB FK»
- **Решение:** разделить `packages/space/src/migrations/` на две папки:
  - `migrations/core/` (`001`–`004` + `005_space_outbox.sql`) — накатываются на `MB_SPACE_DB` (без `pgvector`);
  - `migrations/context/` (`001_context_schema.sql`) — накатываются на `MB_CONTEXT_DB ?? MB_SPACE_DB` (создают `CREATE EXTENSION IF NOT EXISTS vector`, схему `mb_context`, роль `megabrain_context` с `FORCE RLS`).
- `ContextDb` всегда создаёт собственный `pg.Pool` (`max: MB_CONTEXT_DB_POOL_MAX ?? 10`, `statement_timeout: MB_CONTEXT_SEARCH_TIMEOUT_MS ?? 5000` на пуле чтения, `30000` на пуле записи), даже если URL совпадает с `MB_SPACE_DB`. При заданном `MB_CONTEXT_DB_READ_URL` открывается второй read-only пул для поиска.
- **Альтернатива:** положить таблицы чанков в `public` с `FOREIGN KEY (file_id) REFERENCES files(id)`.
- **Почему отвергнута:** внешние ключи делают невозможным вынос векторной нагрузки на отдельный PG-сервер без переписывания схемы и запросов, а также заставляют устанавливать `pgvector` на основной OLTP-сервер.

### 2. Консистентность между Space DB и Context DB: `space_outbox` + fast-path delete + сверщик
- **Решение:**
  1. В `packages/space/src/server.ts` при `files/write`, `uploads/:id/confirm`, `artifacts`, `DELETE /v1/files`, `purgeExpiredInbox` внутри той же PG-транзакции с `files` вставляется запись в `public.space_outbox` (metadata-only `SpaceEvent`).
  2. При `DELETE /v1/files` сразу после коммита делается best-effort вызов `contextStore.deleteSource(tenant, scope, path)` (<10 мс), чтобы удалённый файл исчез из выдачи мгновенно.
  3. Фоновый релей (аналог `OutboxService` в Cortex / `agent-events-relay.ts` в worker) вычитывает `space_outbox` (`FOR UPDATE SKIP LOCKED`), публикует в Redpanda `mb.space.events` и запускает `ingestSourceWorkflow` (или идемпотентную чистку при `file.deleted`).
  4. Периодический сверщик (`context-reconcile.ts`, по аналогии с `search-backfill.ts`) сверяет активные `files` против `mb_context.indexed_sources`.
- **Выигрыш:** не нужен 2PC; падение `MB_CONTEXT_DB` не ломает запись файлов и чаты; гарантирована доставка всех удалений и новых файлов.

### 3. Динамический `halfvec` + частичные HNSW-индексы на `embed_generation` + `iterative_scan`
- **Решение:**
  - Колонка `embedding halfvec` объявляется без фиксированной размерности; рядом хранятся `embed_dims integer` и `embed_generation integer`.
  - В `mb_context.context_index_state (tenant PK, active_generation, active_dims, active_model, building_generation?)` хранится текущее рабочее поколение.
  - При появлении нового поколения `G` с размерностью `D` `ensureGenerationIndex(G, D)` создаёт (если ещё нет) частичный индекс:
    `CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_chunks_hnsw_g{G} ON mb_context.context_chunks USING hnsw ((embedding::halfvec({D})) halfvec_cosine_ops) WITH (m = 16, ef_construction = 128) WHERE is_current = true AND embed_generation = {G};`
  - Поисковый запрос всегда фильтрует `WHERE is_current = true AND embed_generation = $gen` и кастует `embedding::halfvec(D) <=> $queryVec::halfvec(D)` с `SET LOCAL hnsw.iterative_scan = relaxed_order`.
- **Альтернатива:** жёстко зашить `vector(1024)` или `halfvec(1536)`.
- **Почему так лучше:** администратор в Cortex может свободно выбрать `bge-m3` (1024), `text-embedding-3-small` (1536) или `text-embedding-3-large` (3072) — `halfvec` HNSW в `pgvector 0.8+` поддерживает до 4000 dim и экономит 2× RAM, а смена модели идёт в режиме blue/green без простоя.

### 4. Постраничный `block-extract.ts` и Contextual Chunk Headers
- **Решение:** в `packages/space/src/block-extract.ts`:
  - PDF разбирается через `unpdf` (`extractText(bytes, { mergePages: false })`) → массив страниц `page: 1..N`;
  - DOCX — через `@megabrain/docx-kit` / `mammoth` с разбивкой по заголовкам (`heading`, `paragraph`);
  - Markdown/HTML — парсинг секций по `h1..h4` (`section_path`);
  - код/текст — блоки с `lineStart..lineEnd`.
  - Результат кэшируется в S3 `.derived/{path}.blocks.json` (структура для `context.read`, `POST /v1/context/blocks` и будущего превью) + `.derived/{path}.txt`.
  - Чанкер режет блоки по 350–500 токенов (эвристика ~4 символа/токен для EN, ~2.5–3 для RU, overlap 10%) и формирует `embeddingInput = "[Контекст: ${scopeLabel} | Файл: ${path} | Раздел: ${sectionPath} | ${anchorLabel}]\n${body}"`, сохраняя чистый `body` для отображения сниппетов и FTS.

### 5. `origin_thread_id` и расчёт `EffectiveContextPlan`
- **Решение:** в `POST /v1/uploads` и `POST /v1/files/write` добавляется опциональный параметр `originThreadId?: string` (передаётся шлюзом при загрузке вложения из `SpaceThreadView`). Файл сразу индексируется в `scope = "shared:${spaceId}"` с `origin_thread_id = originThreadId` в `mb_context.indexed_sources`.
- При поиске `EffectiveContextPlan` формируется на сервере `@megabrain/space` из проверенного JWT:
  - Если `token.space_id` начинается с `shared:` → разрешены `[token.space_id, ...deptScopes(token.dept_ancestors), "company:" + token.tenant]`. `personal:*` **жёстко исключён** (инвариант безопасности).
  - Если `token.space_id` отсутствует или `personal:*` → разрешены `["personal:" + token.sub, ...deptScopes(token.dept_ancestors), "company:" + token.tenant]`.
- Формула RRF: `score = (1 / (60 + rank_fts) + 1 / (60 + rank_vec)) * levelWeight + verifiedBonus`, где `levelWeight`: `origin_thread_id === currentThreadId` → `1.25`, `shared:{spaceId}` → `1.10`, `dept:*` → `1.05`, `company:*` → `1.00`.

### 6. Cache-safe Ambient Retrieval + `citations[]` + `untrustedContextReadInTurn`
- **Решение:**
  - В `agentWorkflow` перед `callModel` под `if (patched("context-ambient-v1"))` вызывается activity `retrieveContext` (очередь `tools-space`, таймаут 4 с, `nonRetryable` при деградации) — возвращает до 6 чанков в бюджете ~3000 токенов.
  - Фрагменты передаются в `callModel` как отдельный transient-блок в **текущем user-сообщении** (`<context_snippets untrusted="true">[S1] ...[/S1]</context_snippets>`) и **не** сохраняются телом в `state.messages` (в состоянии хода хранится только карта `citationCandidates: Map<string, CitationRef>` текущего хода). Это одновременно сохраняет KV-cache `systemPrompt` и не раздувает историю Temporal (>256 KiB).
  - При формировании `assistant.message` парсер извлекает использованные моделью маркеры `[S1]` / `[1]` (из ambient и из результатов `context.search@1` / `context.read@1` этого хода), перенумеровывает их в последовательные `[1]`, `[2]`... и прикладывает `citations: CitationRef[]` к `AssistantMessage`.
  - Если в текущем ходе получен хотя бы один фрагмент из `shared:*`, `dept:*` или `company:*` (через ambient или `context.search`/`context.read`), в `AgentWorkflow` выставляется `untrustedContextReadInTurn = true`. В `planApproval` (`policy.ts`) добавляется проверка: `if (ctx.untrustedContextReadInTurn && (tool.risk === "external" || tool.risk === "irreversible")) return { kind: "ask", scope: "call", reason: "untrusted_context" }`.

### 7. Инструменты `context.{search,read,list}@1` и доступ агентов фермы в Space
- **Решение:** для агентов фермы в Space (`space_role = 'agent'` или `space_id = 'shared:...'`) `SpaceClient` вызывает `/v1/context/search`, `/v1/context/read`, `/v1/context/list` с capability-токеном запуска. Сервер Space разрешает чтение проиндексированных файлов текущего `shared:{spaceId}` для авторизованных `context.*` вызовов (при этом `space.read` сохраняет прежнюю грантовую семантику), что естественно чинит текущий пробел `SpaceThreadWorkflow` (доступ к файлам ранних сообщений треда).

## Risks / Trade-offs

- **[Risk] Переиндексация большого числа файлов при смене модели эмбеддингов может нагрузить провайдера и БД** → Mitigation: `reindexContextWorkflow` обрабатывает источники ограниченной пачкой (concurrency 4, батчи по `batchSize`), поддерживает паузу/отмену при новом `generation` и не мешает поиску по `active_generation`.
- **[Risk] Большие PDF (>25 MiB или отсканированные без текстового слоя)** → Mitigation: жёсткий лимит размера 25 MiB (как в `text-extract.ts`), при пустом текстовом слое PDF файл помечается `ready` с 0 чанками текста (индексируется имя файла; OCR сканов — Этап 2), без падения воркера.
- **[Risk] Replay-совместимость долгоживущих `HarnessWorkflow`** → Mitigation: вся новая логика в `agentWorkflow` (вызов `retrieveContext`, передача `untrustedContextReadInTurn`, публикация `citations`) строго обёрнута в `patched("context-ambient-v1")`; добавлен отдельный replay-тест на сохранённой истории старой версии.
- **[Risk] Пересечение с активным change `token-quotas`** → Mitigation: изменения в `agentWorkflow` и `contracts` аддитивны (опциональные поля, отдельный патч-идентификатор) и не затрагивают учёт квот токенов.

## Migration Plan

1. Обновить `infra/stand/compose.yaml` (`pgvector/pgvector:pg17`, опциональный профиль `context-db`, создание топика `mb.space.events` в `scripts/up.sh`).
2. Прогнать `migrate()` (автоматически применяет `migrations/core/` на `MB_SPACE_DB` и `migrations/context/` на `MB_CONTEXT_DB ?? MB_SPACE_DB`).
3. Задеплоить `@megabrain/space`, воркеры (`harness`, `farm`, `tools-space`, `tools-docs`, `tools-embed`) и `gateway`.
4. При желании перенести существующие файлы Space в индекс запустить CLI-утилиту `context-backfill` (идемпотентно ставит `ingestSourceWorkflow` по существующим `files`).
5. Для переезда живой установки с 1 БД на 2 БД: `pg_dump --schema=mb_context $MB_SPACE_DB | psql $MB_CONTEXT_DB`, задать `MB_CONTEXT_DB`, перезапустить `@megabrain/space` и воркеры, после проверки выполнить `DROP SCHEMA mb_context CASCADE` на `MB_SPACE_DB`.
