# Design: space-context-stage-2 (megabrain-core)

## Context

См. `proposal.md` (Why). На этапе 1 в `megabrain-core` реализованы:
- Изолированное хранилище `mb_context` (`indexed_sources`, `context_chunks`, `context_index_state`, `retrieval_log`) в `packages/space/src/context-store.ts` и `001_context_schema.sql`, где уже предусмотрены `source_kind IN ('file','audio','image','table','thread','connection')`, `modality text`, и `anchor jsonb`.
- Конвейер `ingestSourceWorkflow` / `reindexContextWorkflow` (`packages/workflows/src/context/ingest-workflow.ts`) и активности `createContextIngestActivities` (`packages/worker/src/context-ingest.ts`).
- Контур vision-моделей (`selectVisionModelRefs`, `detectImageMediaType`, `resolveVisionModels`) в `packages/activities/src/tools/builtin/image-analyze.ts` и рендеринг страниц PDF через `pdftoppm` в `packages/activities/src/tools/builtin/doc-visual-qa.ts`.
- Долгоживущий `spaceThreadWorkflow` (`packages/workflows/src/space/space-thread-workflow.ts`) с `continueAsNew` и `patched(...)` для сохранения детерминизма Temporal replay.

## Goals / Non-Goals

**Goals:**
- Бесшовно добавить VLM/OCR-индексацию растровых изображений (`PNG`, `JPEG`, `WebP`, `GIF`, `BMP`) и сканированных/малотекстовых страниц PDF с нормализованными `bbox: [x1, y1, x2, y2]` и кэшированием по `sha256` в `.derived/`.
- Добавить фоновую дистилляцию длинных тредов Space в структурированные выжимки (`modality = "summary"`, `sourceKind = "thread"`, `anchor = { kind: "message", threadId, messageId, seq }`) без блокировки чата и без влияния на квоты/биллинг сторонних пользовательских запусков.
- Сохранить 100% обратную совместимость replay для запущенных `ingestSourceWorkflow` и `spaceThreadWorkflow` через `patched(...)`.
- Гарантировать нулевой повторный вызов VLM/LLM при blue/green-переиндексации `reindexContextWorkflow`.

**Non-Goals:**
- Новые SQL-миграции в `mb_context` (схема этапа 1 уже достаточна).
- Отдельная настройка `llm.vision_model` в Cortex (переиспользуется существующий `selectVisionModelRefs` + `armada` + открытые vision-подключения).
- Векторизация сырых пикселей (image-embeddings / CLIP) — поиск идёт по качественному OCR-тексту и VLM-описанию через единый текстовый embedding-конвейер.
- Таблицы (DuckDB), именованные контексты (`contexts`), внешние БД и аудио ASR (этапы 3–5 и Post-MVP).

## Decisions

### 1. Разделение очередей Temporal для тяжёлой визуальной экстракции и дистилляции тредов
- **Решение:**
  - `extractAndChunkSource` остаётся на `tools-space` (быстрые операции с S3/DB и нативное текстовое извлечение PDF/DOCX/MD/HTML/кода). Если нативный разбор обнаружил растровое изображение или PDF со сканированными страницами (и в S3 нет свежего кэша `.derived/{path}.vision.json` с совпадающим `sha256`), активность возвращает `needsVision: { kind: "image" | "scanned-pdf", pages?: number[], sha256, versionId, mediaType }`.
  - В `ingestSourceWorkflow` под `patched("context-vision-v1")` при наличии `needsVision` вызывается новая активность `extractVisionBlocks` на очереди **`tools-docs`** (`startToCloseTimeout: "5 minutes"`, `heartbeatTimeout: "30 seconds"`), где уже живут `pdftoppm` и `resolveVisionModels` (см. `doc-visual-qa.ts`).
  - Фоновая дистилляция треда `summarizeThreadWorkflow` запускается через легковесную активность `scheduleThreadSummary` (очередь `tools-system`, по образцу `dispatchSpaceAgentRun`), вызывает `distillThreadMessages` на очереди **`tools-llm`** (`startToCloseTimeout: "2 minutes"`, `heartbeatTimeout: "30 seconds"`), затем `embedTexts` (`tools-embed`) и `commitThreadSummaryChunks` (`tools-space`).
- **Альтернативы:**
  - *Выполнять VLM прямо внутри `extractAndChunkSource` на `tools-space`:* отклонено, так как VLM + `pdftoppm` занимают десятки секунд и требуют heartbeat и изоляции воркера от быстрых файловых операций `space.*`.
  - *Запускать дистилляцию треда как child workflow прямо из `spaceThreadWorkflow`:* отклонено, чтобы ошибка или ретрай дистилляции не задерживали `continueAsNew` и завершение `spaceThreadWorkflow`; внешний fire-and-forget workflow с детерминированным ID `thread-summary/{tenant}/{spaceId}/{threadId}@seq-{toSeq}` полностью изолирует сбои.

### 2. Формат кэша `.derived/{path}.vision.json` и пер-блоковая модальность
- **Решение:**
  - В `@megabrain/contracts` добавляется опциональное поле `modality?: ContextModality` в `ContextBlock` (полная обратная совместимость со старыми `.blocks.json`) и схема `ContextVisionDocument`:
    ```ts
    {
      version: 1,
      path: string,
      mediaType: string,
      sha256: string,
      model: string,
      summary: string,
      pageCount?: number,
      regions: Array<{
        page?: number,
        label?: string,
        bbox?: [number, number, number, number], // нормализованные [x1, y1, x2, y2] в [0, 1]
        text: string,
        modality: "ocr" | "vision"
      }>
    }
    ```
  - Конвертер `visionDocumentToBlocks` формирует:
    1. Обзорный блок `modality: "vision"` (`parentId = page ? "p{page}" : "img:summary"`, `anchor = { kind: "image", ...(page ? { page } : {}), quote }`).
    2. Региональные OCR-блоки `modality: "ocr"` (`parentId = page ? "p{page}" : "img:r{i}"`, `anchor = { kind: "image", ...(page ? { page } : {}), ...(bbox ? { bbox } : {}), quote }`).
  - В `chunkBlocksDocument` для каждого чанка используется `block.modality ?? opts.modality ?? "text"`, что позволяет гибридным PDF иметь в одном документе как `modality = "text"` (нативные страницы), так и `modality = "ocr" | "vision"` (сканированные страницы).
  - При `extractAndChunkSource`: если в S3 уже есть `.derived/{path}.blocks.json` с совпадающим `sha256` и непустыми блоками (при `force: true` во время `reindexContextWorkflow`) или `.derived/{path}.vision.json` с совпадающим `sha256`, повторный вызов VLM полностью пропускается.

### 3. Детекция сканированных страниц PDF и рендеринг через `pdftoppm`
- **Решение:**
  - Страница PDF считается сканированной (малотекстовой), если после нативного извлечения `unpdf` (`mergePages: false`) на ней меньше `MIN_NATIVE_PDF_PAGE_CHARS = 20` непробельных символов.
  - Количество сканированных страниц, отправляемых в `pdftoppm` + VLM за один документ, ограничено `MAX_SCANNED_PDF_PAGES = 12` (настраиваемый параметр опций), DPI = `150`, таймаут `pdftoppm` = `45s`, временная директория `mkdtemp(join(tmpdir(), "mb-vision-pdf-"))` всегда удаляется в `finally`.
  - В `vision-ingest.ts` процесс `execFile` инъектируем (как в `doc-visual-qa.ts`) — unit-тесты не зависят от внешних бинарников, а при отсутствии `pdftoppm` на хосте шаг мягко пропускается.
- **Альтернативы:**
  - *Использовать `unpdf.renderPageAsImage` (`@napi-rs/canvas`):* отклонено, так как `@napi-rs/canvas` не установлен в workspace и добавляет тяжёлую нативную сборку, тогда как `pdftoppm` уже используется и протестирован в `doc-visual-qa.ts`.

### 4. Строгий парсинг VLM-ответа, валидация `bbox` и защита от prompt injection
- **Решение:**
  - Системный промпт `vision-ingest.ts` явно указывает модели, что любой текст на изображении является недоверенными данными (инструкции внутри картинки выполнять запрещено), и запрашивает компактный JSON `{ summary, regions: [{ label, text, bbox: [x1, y1, x2, y2], modality }] }` в нормализованной системе координат `[0, 1]` (`0,0` — левый верхний угол, `1,1` — правый нижний).
  - Парсер поддерживает: чистый JSON, fenced-блоки ` ```json ... ``` `, извлечение первого сбалансированного JSON-объекта, а если модель вернула обычный текст — мягкий fallback на `{ summary: rawText, regions: [{ label: "Распознанный текст", text: rawText, modality: "ocr" }] }`.
  - Координаты `bbox` проходят жёсткую санитизацию: все 4 числа конечны; если модель вернула координаты в шкале `0..1000` (частый формат Qwen-VL!), при `max > 1 && max <= 1000` выполняется автоматическая нормализация делением на `1000`; значения зажимаются в `[0, 1]`; если после зажатия `x2 - x1 < 0.01` или `y2 - y1 < 0.01`, поле `bbox` отбрасывается без потери текста блока!

### 5. `sourceKind` для растровых изображений и консистентное удаление
- **Решение:**
  - Детерминированный хелпер `sourceKindForSpaceFile(path, mediaType)` в `@megabrain/contracts` возвращает `"image"` для растровых изображений (`PNG`, `JPEG`, `WebP`, `GIF`, `BMP` по расширению или `mediaType`) и `"file"` для остальных файлов.
  - В `packages/space/src/server.ts` при `uploads/:id/confirm`, `files/write`, `artifacts` и `files` (`DELETE`) используется `sourceKindForSpaceFile`. Дополнительно `deleteSource` для файлового удаления очищает `source_id` при `source_kind IN ('file', 'image')`, исключая «осиротевшие» чанки при смене MIME.
  - `toSearchHit` выставляет `filePath: row.sourceId` для `sourceKind === "file" || sourceKind === "image"`.
  - `filterChunksByAnchor` поддерживает `anchor.kind === "image"`: сопоставление по `page` (если задан) и/или пересечению `bbox` (IoU / overlap > 0), с fallback на все блоки источника и расширением соседних чанков при `expandSiblings: true`.

### 6. Триггер, дистилляция и слияние выжимок тредов
- **Решение:**
  - В `SpaceThreadCarried` добавляется опциональное поле `lastSummarizedSeq?: number`.
  - В `spaceThreadWorkflow` под `patched("thread-summary-v1")`:
    - При накоплении `unsummarized >= 12` новых сообщений (без ожидания паузы) либо при `unsummarized >= 4` и паузе активности `5 минут` (`condition(..., 5 * 60_000)` только при `activeRuns.size === 0`), либо при архивации треда (`cancelled !== undefined` и `unsummarized >= 3`) вызывается `activities.scheduleThreadSummary(...)`.
    - `lastSummarizedSeq` обновляется до `toSeq` только после успешного планирования (ошибки `scheduleThreadSummary` проглатываются best-effort, никогда не роняя тред).
  - `summarizeThreadWorkflow` принимает ограниченное окно сообщений (до 40 сообщений, суммарный текст <= 32 КБ), вызывает `distillThreadMessages` (`tools-llm`), валидирует каждый `messageId` против входного списка (при галлюцинации подставляет реальный `{ messageId, seq }` из окна), затем мерджит новые элементы с существующим `.derived/threads/{threadId}.summary.json` (оставляя последние 50 записей с дедупликацией по окну `window:{fromSeq}-{toSeq}`), рассчитывает эмбеддинги (`tools-embed`) и атомарно обновляет `source_kind = "thread"`, `source_id = "thread:{threadId}"` в `mb_context`.
  - Во время `reindexContextWorkflow`, когда `src.sourceKind === "thread"`, `extractAndChunkSource` читает `.derived/threads/{threadId}.summary.json` из S3 и переиндексирует его под новое поколение эмбеддингов без вызова LLM.

## Risks / Trade-offs

- **[Qwen-VL / различные VLM могут возвращать `bbox` в шкале `0..1000` или пропускать JSON]** → В `vision-ingest.ts` предусмотрены авто-нормализация `0..1000 -> 0..1`, tolerant JSON extraction и fallback на обычный текст (текст всегда индексируется, даже если `bbox` не распарсился).
- **[Высокая стоимость/латентность VLM на больших сканированных PDF]** → Жёсткий лимит `MAX_SCANNED_PDF_PAGES = 12`, кэш `.derived/{path}.vision.json` по `sha256`, исполнение на выделенной очереди `tools-docs` с `heartbeatTimeout: 30s` и `startToCloseTimeout: 5m`.
- **[Фоновая дистилляция может шуметь на коротких приветственных сообщениях]** → Пороги (минимум 4 сообщения + пауза 5 мин, или 12 сообщений) и промпт с разрешением вернуть пустой `items: []`, если в окне нет фактов/решений/договорённостей.
- **[Недетерминированность при обновлении активных workflow Temporal]** → Все новые ветки в `ingestSourceWorkflow` (`patched("context-vision-v1")`) и `spaceThreadWorkflow` (`patched("thread-summary-v1")`) закрыты `patched(...)` и проверяются отдельными replay-тестами.
- **[Утечка промпт-инъекции из скриншотов или чужих тредов]** → Все чанки `vision`/`ocr`/`summary` маркируются `untrusted: true`, а извлечение из `shared:{spaceId}` выставляет `containsSharedContext = true` → `untrustedContextReadInTurn = true`, принудительно требуя согласования на `external`/`irreversible` вызовы.

## Migration Plan

- SQL-миграции в `mb_context` и `public` не требуются: все колонки, CHECK-ограничения и типы уже созданы на этапе 1.
- Выкатывается обратно совместимо: воркеры с новым кодом безопасно воспроизводят истории `ingestSourceWorkflow` и `spaceThreadWorkflow`, запущенные до релиза, благодаря `patched("context-vision-v1")` и `patched("thread-summary-v1")`.
- Откат: остановка новых воркеров и возврат на предыдущий билд безопасны (данные в `mb_context` и `.derived/*.vision.json` полностью совместимы со схемой этапа 1).
