# Proposal: Контекст и векторный поиск — Этап 1 (`space-context-stage-1`)

## Why

В `megabrain-core` сейчас реализован только полнотекстовый UI-поиск (`search_documents`), а у агентов и `HarnessWorkflow` нет ни одного инструмента поиска по файлам и тредам Space (`space.search` не реализован), нет векторного поиска, `SpaceThreadWorkflow` выдаёт временные read-гранты только на вложения последнего сообщения треда, а PDF склеиваются без номеров страниц. В результате сотрудник вынужден вручную переприкреплять файлы и не получает ответы с проверяемыми ссылками на страницы документов. Этап 1 («Умный Space») внедряет фундамент системы контекстов из `docs/concept/megabrain-context-concept.md`: Postgres-first векторно-гибридное хранилище (`pgvector 0.8+`, 1 БД по умолчанию + опциональный выделенный сервер `MB_CONTEXT_DB`), конвейер фоновой индексации документов и тредов (`IngestWorkflow`), платформенные инструменты `context.{search,read,list}@1`, cache-safe ambient retrieval, taint-защиту от prompt injection и передачу структурных цитат `citations[]` клиенту.

## What Changes

- **Концепция и единые контракты (`docs/concept/megabrain-context-concept.md`, `packages/contracts/`):**
  - Сохраняется согласованный концепт `docs/concept/megabrain-context-concept.md` (v1.0).
  - В `packages/contracts/src/cortex.ts` добавляются схемы `EmbeddingPresetId`, `EmbeddingModelMode`, `InternalEmbeddingConfig`, событие `llm.embedding_model_changed` в `CortexEvent`, опциональное поле `dept_ancestors` в `CapabilityTokenClaims` и константы `PLATFORM_CONTEXT_TOOL_KEYS`.
  - В `packages/contracts/src/tool-classes.ts` добавляется очередь `embed` (`tools-embed`) и маршрутизация `context.{search,read,list}@1` в очередь `space`.
  - В `packages/contracts/src/space.ts` и `packages/contracts/src/protocol.ts` добавляются схемы `ContextAnchor` (`pdf`, `doc`, `code`, `message`, плюс зарезервированные `image`/`table`/`db`/`audio`), `CitationRef`, `IndexStatus` (`queued | indexing | ready | failed`), опциональные `citations?: CitationRef[]` на `AssistantMessage` / `StreamEvent`, опциональный `indexStatus` на `FileEntry`, событие статуса индексации `context.indexing` и metadata-only контракт `SpaceEvent` (`mb.space.events`).
- **Двойная топология БД и векторное хранилище (`context-storage`, `packages/space/`, `infra/stand/`):**
  - В `infra/stand/compose.yaml` образ Postgres обновляется на `pgvector/pgvector:pg17` (PG 17 + `pgvector 0.8+`), добавляется опциональный профиль `context-db` для тестирования раздельной БД.
  - Вводятся раздельные миграции:
    - `packages/space/src/migrations/core/` (`001`–`004` + `005_space_outbox.sql` — транзакционная очередь `space_outbox` в основной OLTP-БД, без зависимости от `pgvector`);
    - `packages/space/src/migrations/context/001_context_schema.sql` — схема `mb_context`, расширение `vector`, роль `megabrain_context` (`NOSUPERUSER NOBYPASSRLS`), `FORCE RLS` по `mb.tenant`, таблицы `indexed_sources` (с `origin_thread_id`), `context_chunks` (нетипизированный `embedding halfvec`, `embed_model`, `embed_dims`, `embed_generation`, `parent_id`, `section_path`, `anchor jsonb`, генерируемые `tsv_ru`/`tsv_en`/`tsv_simple`), `retrieval_log` (партиционируемая по месяцам) и `context_index_state` (активное поколение `active_generation`). **Ноль cross-DB / cross-schema `FOREIGN KEY` на `public.*`.**
  - Реализуется `ContextDb` (`MB_CONTEXT_DB` по умолчанию = `MB_SPACE_DB`, опционально отдельный PG-сервер + `MB_CONTEXT_DB_READ_URL` для чтения) с собственным ограниченным пулом (`MB_CONTEXT_DB_POOL_MAX`, `statement_timeout`), частичными blue/green HNSW-индексами `((embedding::halfvec(N)) halfvec_cosine_ops) WHERE is_current = true AND embed_generation = G` (поддержка до 4000 dim), `hnsw.iterative_scan = relaxed_order`, fast-path delete (<10 мс) + релеем `space_outbox` → Redpanda `mb.space.events`, фоновым сверщиком и graceful degradation до `search_documents` при недоступности `MB_CONTEXT_DB` или модели эмбеддингов.
- **Структурный ингест и `IngestWorkflow` (`context-ingestion`, `packages/space/`, `packages/activities/`, `packages/workflows/`, `packages/worker/`):**
  - Добавляется структурный экстрактор документов `packages/space/src/block-extract.ts` (PDF постранично через `unpdf` с `mergePages: false`, DOCX по заголовкам/абзацам, Markdown/HTML по секциям, код по строкам) с сохранением `.derived/{path}.blocks.json` + `.txt` и нарезкой чанков (350–500 токенов, overlap 10%, `parent_id`, **Contextual Chunk Headers** `[Контекст | Файл | Раздел | Стр.]`).
  - Файл, загруженный в тред Space, сразу индексируется в `shared:{spaceId}` с сохранением `origin_thread_id` (виден всему Space, получает буст в родном треде).
  - Добавляется OpenAI-совместимый клиент эмбеддингов (`packages/activities/src/model/embedding-client.ts`), получающий конфиг из Cortex `GET /internal/v1/llm-connections/embedding` (кэш 30 с + мгновенный сброс по `mb.cortex.events` `llm.embedding_model_changed`, секрет из OpenBao по `secretRef`, fallback из `MB_EMBEDDING_*` для dev-стенда).
  - Реализуются Temporal workflow `ingestSourceWorkflow` (`ingest/{tenant}/{scope}/{sourceId}@{versionId}`, дедупликация по `sha256`) и `reindexContextWorkflow` (фоновая blue/green переиндексация при смене `generation` без простоя поиска) + воркер очереди `tools-embed`.
  - В `packages/space/src/server.ts` добавляются HTTP-эндпоинты `/v1/context/search`, `/v1/context/read`, `/v1/context/list`, `/v1/context/blocks` (чтение структурных блоков/страниц для превью), а также публикация `indexStatus` в `FileEntry` и `context.indexing` в `SpaceActivityBus`/стрим.
- **Гибридный поиск, инструменты агента, Ambient Retrieval и безопасность (`context-retrieval`, `packages/activities/`, `packages/workflows/`, `packages/gateway/`, `packages/cortex-stub/`):**
  - В `@megabrain/space` реализуется серверный расчёт `EffectiveContextPlan` (каскад `thread/conv → space → dept_ancestors → company`, **строгая изоляция `personal:{userId}` от общих Space**, веса уровней + `origin_thread_id` boost + `verified` boost) и гибридный RRF-поиск (`tsvector`/`pg_trgm` + `pgvector halfvec` + `iterative_scan` + parent-child расширение).
  - Реализуются и регистрируются платформенные инструменты `context.search@1`, `context.read@1`, `context.list@1` (`packages/activities/src/tools/context.ts`, `catalog.ts`, `cortex-stub`).
  - В `agentWorkflow` добавляется cache-safe ambient retrieval (activity `retrieveContext` под `patched("context-ambient-v1")`, бюджет ~3000 токенов / top-6, вставка в текущий user-turn в `<context_snippets untrusted="true">`, **не** в `systemPrompt` — сохраняет KV-cache LLM и не раздувает историю Temporal), а также парсинг цитатных маркеров ответа модели в структурированный `citations[]` события `assistant.message`.
  - В `packages/workflows/src/agent/policy.ts` реализуется taint-флаг `untrustedContextReadInTurn` (при чтении шаренного/корпоративного контекста в ходе любой инструмент с `risk = "external" | "irreversible"` требует согласования пользователя с `reason: "untrusted_context"`).

### Что отложено на следующие этапы (Этап 2+)

- **Этап 2:** VLM/OCR-кэширование изображений и сканированных PDF в `.derived/`, фоновые выжимки решений из длинных тредов.
- **Этап 3:** именованные пользовательские контексты (`mb_context.contexts`, `context_members`, `context_shares`, `context_snapshots`), межчатовый шаринг `live`/`snapshot`, инструменты `context.save@1` и `context.share@1`.
- **Этап 4:** гибридные таблицы (`context.query@1`: read-only DuckDB для XLSX/CSV поверх S3 + `mb_context.datasets` JSONB в PG) и автоинтроспекция каталога БД `mcp-toolbox`.
- **Этап 5:** публикация и курация контекстов Департамента и Компании, `Verified`/`expires_at`, правила `sensitivity` в `TenantPolicy`, cross-encoder reranker и профиль `pgvectorscale` / `pg_search`.
- **Отложено (Post-MVP):** аудио / видео ASR (`tools-asr`, `llm.stt_model`, `.derived/{path}.transcript.json`).

## Capabilities

### New Capabilities
- `context-storage`: схема `mb_context` с `pgvector 0.8+` (динамический `halfvec`, частичные blue/green HNSW-индексы по `embed_generation`, `iterative_scan`, `FORCE RLS`, ноль cross-DB FK), двойная топология БД (1 БД по умолчанию + опциональные `MB_CONTEXT_DB` / `MB_CONTEXT_DB_READ_URL`), синхронизация через `space_outbox` + fast-path delete + сверщик и graceful degradation до `search_documents`.
- `context-ingestion`: структурный разбор документов (постраничный PDF, DOCX, MD, HTML, код) в `.derived/{path}.blocks.json`, нарезка чанков с Contextual Chunk Headers и `parent_id`, пометка `origin_thread_id`, OpenAI-совместимый клиент эмбеддингов (конфиг Cortex + OpenBao + кэш), Temporal workflows `ingestSourceWorkflow` и `reindexContextWorkflow`, очередь `tools-embed` и metadata-only события `mb.space.events`.
- `context-retrieval`: серверный расчёт `EffectiveContextPlan` со строгой изоляцией личного контекста от Space, гибридный RRF-поиск, платформенные инструменты `context.search@1`, `context.read@1`, `context.list@1`, cache-safe ambient retrieval в `agentWorkflow`, taint-защита `untrustedContextReadInTurn` и протокольные цитаты `citations[]` / статусы индексации.

### Modified Capabilities
<!-- В megabrain-core/openspec/specs/ ещё нет заархивированных спецификаций -->

## Impact

- **Пакеты `megabrain-core`:** `packages/contracts`, `packages/auth`, `packages/space`, `packages/stream`, `packages/activities`, `packages/workflows`, `packages/gateway`, `packages/worker`, `packages/cortex-stub`.
- **Инфраструктура:** `infra/stand/compose.yaml` (`pgvector/pgvector:pg17`, опциональный профиль `context-db`, топик `mb.space.events`).
- **Смежные репозитории:** `megabrain-cortex` (настройка `llm.embedding_model`, платформенные `context.*@1`, `dept_ancestors`) и `megabrain-client` (цитатные чипы, статус индексации, постраничное 60%-превью).
