# Proposal

## Why

На этапе 1 (`space-context-stage-1`) в `megabrain-core` заработала индексация и гибридный поиск по текстовым документам (PDF с текстовым слоем, DOCX, Markdown, HTML, код), однако скриншоты, фотографии документов, диаграммы, сканированные PDF без текстового слоя и длинные обсуждения в тредах Space по-прежнему остаются «невидимыми» для контекста. Этап 2 закрывает этот разрыв (концепт контекстов, разделы 8 и 12): подключает VLM/OCR-индексацию изображений и сканов PDF с кэшированием в `.derived/` (переиспользуя существующий контур `image.analyze` / `armada`) и фоновые выжимки решений/фактов из тредов Space, чтобы визуальные материалы и итоги переписки автоматически становились цитируемой частью памяти Space.

## What Changes

- **Мультимодальный VLM/OCR-ингест изображений и сканов PDF:**
  - Расширение `@megabrain/contracts`: опциональное поле `modality` у `ContextBlock` и строгая схема `.derived/{path}.vision.json` (`ContextVisionDocument`, `ContextVisionRegion`) с нормализованными координатами `bbox: [x1, y1, x2, y2]` в диапазоне `[0, 1]`.
  - Новый сервис VLM/OCR-анализа в `@megabrain/activities` (`vision-ingest.ts`), переиспользующий `detectImageMediaType`, `selectVisionModelRefs` и `resolveVisionModels`, а также рендеринг страниц сканированных PDF (без текстового слоя) в PNG через `pdftoppm` в изолированной временной директории (по образцу `doc-visual-qa.ts`, с лимитом страниц и гарантированной очисткой).
  - Кэширование результата VLM в S3 `.derived/{path}.vision.json` + `.derived/{path}.blocks.json` + `.derived/{path}.txt` по `sha256`, чтобы повторные загрузки того же файла и blue/green-переиндексация `reindexContextWorkflow` переиспользовали кэш без повторных вызовов VLM.
  - Интеграция в `ingestSourceWorkflow` (под `patched("context-vision-v1")`, тяжёлый шаг на очереди `tools-docs` с heartbeat) с корректным `sourceKind = "image"` для растровых изображений (PNG/JPEG/WebP/GIF/BMP), гибридным объединением нативных и сканированных страниц PDF, а также мягкой деградацией (skip без падения загрузки), если vision-модель или `pdftoppm` недоступны.
- **Фоновые выжимки решений и фактов из тредов Space:**
  - Новый детерминированный `summarizeThreadWorkflow` (`thread-summary/{tenant}/{spaceId}/{threadId}@seq-{toSeq}`), запускаемый из `spaceThreadWorkflow` под `patched("thread-summary-v1")` при накоплении порога новых сообщений или после паузы/архивации треда без блокировки основного чата.
  - Активность дистилляции на очереди `tools-llm`, извлекающая структурированные решения, факты и задачи из окна переписки (`<thread_transcript untrusted="true">`) с привязкой каждого элемента к реальному `{ messageId, seq }` исходного треда.
  - Сохранение выжимок в `.derived/threads/{threadId}.summary.json` (для повторного использования при blue/green-переиндексации `reindexContextWorkflow`) и запись чанков в `mb_context` (`scope = "shared:{spaceId}"`, `source_kind = "thread"`, `source_id = "thread:{threadId}"`, `origin_thread_id = threadId`, `modality = "summary"`, `anchor = { kind: "message", threadId, messageId, seq }`).
- **Улучшения поиска и чтения по мультимодальным якорям:**
  - Поддержка `sourceKind = "image"` при маппинге `filePath` в `ContextSearchHit` и фильтрация по `anchor.kind === "image"` (`page` / `bbox`) в `filterChunksByAnchor` для `context.read@1`.
  - Сохранение всех инвариантов безопасности: `untrusted: true` и `untrustedContextReadInTurn` для изображений и выжимок, строгий запрет контента в `mb.space.events` и Cortex, строгая изоляция `personal:{userId}` от `shared:{spaceId}`.
- **Явно отложено на следующие этапы:**
  - **Этап 3:** именованные контексты (`contexts`, `context_members`, `context_shares`, `context_snapshots`), инструменты `context.save@1` и `context.share@1`.
  - **Этап 4:** табличный движок DuckDB по XLSX/CSV, `mb_context.datasets`, `context.query@1` и семантический каталог внешних БД `mcp-toolbox`.
  - **Этап 5:** контексты Департамента и Компании в админке, `Verified`/TTL-курация, `llm.reranker_model` и профиль `pgvectorscale`.
  - **Отложено (Post-MVP):** аудио/видео транскрибация (ASR, `llm.stt_model`, `tools-asr`, якорь `audio`).

## Capabilities

### New Capabilities

_(Новые отдельные capability не вводятся: Stage 2 расширяет существующие capability конвейера ингеста и извлечения контекста.)_

### Modified Capabilities

- `context-ingestion`: добавляются VLM/OCR-индексация растровых изображений и сканированных страниц PDF с `sha256`-кэшированием в `.derived/{path}.vision.json` и `.blocks.json`, `sourceKind = "image"`, а также фоновые выжимки решений/фактов из тредов Space (`summarizeThreadWorkflow`, `sourceKind = "thread"`, `modality = "summary"`, кэш `.derived/threads/{threadId}.summary.json` для blue/green-переиндексации).
- `context-retrieval`: расширяется возврат и чтение мультимодальных источников (`modality = "vision" | "ocr" | "summary"`), якорная фильтрация `anchor.kind === "image"` (`page`, `bbox`) и `anchor.kind === "message"` в `context.read@1`, корректное заполнение `filePath` для `sourceKind = "image"` и форматирование image/thread якорей в `citations[]`.

## Impact

- **`@megabrain/contracts`**: `packages/contracts/src/context.ts` (опциональный `modality` в `ContextBlock`, схемы `ContextVisionRegion` / `ContextVisionDocument`, экспорт `isRasterImagePath` / `sourceKindForSpaceFile`).
- **`@megabrain/space`**: `packages/space/src/block-extract.ts`, `chunker.ts`, `context-store.ts`, `server.ts` (детектор сканированных страниц PDF, конвертация `ContextVisionDocument -> ContextBlock[]`, пер-блоковая `modality` в чанкере, `filterChunksByAnchor` для `image`, `sourceKind` для изображений при upload/delete, чтение `.blocks.json` для изображений).
- **`@megabrain/activities`**: новый модуль `packages/activities/src/tools/builtin/vision-ingest.ts` (VLM-экстракция с `bbox` и `pdftoppm`-рендеринг сканированных PDF) и новый модуль дистилляции тредов `packages/activities/src/context/thread-summary.ts`.
- **`@megabrain/workflows`**: `packages/workflows/src/context/ingest-workflow.ts` (`patched("context-vision-v1")`), новый `packages/workflows/src/context/summarize-thread-workflow.ts`, обновление `packages/workflows/src/space/space-thread-workflow.ts` (`patched("thread-summary-v1")`) и `packages/workflows/src/agent/context-citations.ts`.
- **`@megabrain/worker`**: `packages/worker/src/context-ingest.ts`, `packages/worker/src/space-threads.ts` (или `runtime.ts`) — регистрация `extractVisionBlocks` на очереди `tools-docs`, `distillThreadMessages` на очереди `tools-llm`, `scheduleThreadSummary` на `tools-system`, повторное использование `.derived/` кэша при `reindexContextWorkflow`.
- **Схема БД `mb_context`**: новые SQL-миграции не требуются — существующие таблицы `indexed_sources` (`source_kind IN ('file','audio','image','table','thread','connection')`) и `context_chunks` (`modality`, `anchor jsonb`) уже поддерживают все типы Stage 2.
