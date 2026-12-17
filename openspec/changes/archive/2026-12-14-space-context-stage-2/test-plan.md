# Test Plan: space-context-stage-2 (megabrain-core)

## Уровни тестов

| Уровень | Что проверяет | Инструменты и стенд | Когда запускается |
|---|---|---|---|
| **Unit-тесты контрактов и Space** | Валидация `ContextVisionDocument` / `ContextBlock.modality`, санитизация `bbox`, детекция сканированных PDF, пер-блоковая `modality` в чанкере, `filterChunksByAnchor` для `image`, `sourceKindForSpaceFile` | Vitest (`packages/contracts`, `packages/space`) без внешних сервисов | Каждый коммит, PR, CI |
| **Unit-тесты VLM/OCR и дистилляции** | Промпт и парсинг VLM-ответов (JSON, fenced, `0..1000` нормализация, fallback), инъектируемый `pdftoppm`, кэш `.derived/*.vision.json` по `sha256`, дистилляция тредов и валидация `messageId`/`seq`, graceful skip | Vitest (`packages/activities`, `packages/worker`) с моками VLM/LLM и `execFile` | Каждый коммит, PR, CI |
| **Workflow & Temporal Replay-тесты** | `ingestSourceWorkflow` (`patched("context-vision-v1")`), `reindexContextWorkflow` (0 повторных VLM/LLM-вызовов), `summarizeThreadWorkflow`, `spaceThreadWorkflow` (`patched("thread-summary-v1")`), обратный replay старых историй, `untrustedContextReadInTurn` | Vitest + Temporal TestWorkflowEnvironment / Replayer (`packages/workflows`) | Каждый коммит, PR, CI |
| **Интеграционные тесты PG + `pgvector`** | Запись/поиск/фильтрация чанков `modality IN ('vision', 'ocr', 'summary')`, `source_kind IN ('image', 'thread')`, `POST /v1/context/{search,read,blocks}`, удаление `file`/`image`, RLS-изоляция `personal:*` от `shared:*` | Vitest (`*.int.test.ts`) против PostgreSQL 17 + `pgvector` (Single-DB и Split-DB) | PR, CI, перед приёмкой |

## Исполнители

- **Разработка и автотесты:** инженерная команда / AI-агент на этапе `openspec apply`.
- **Верификация и приёмка:** прогон всех уровней тестов + `openspec verify` + утверждение владельцем проекта перед архивацией.

## Матрица трассировки

### context-ingestion

| Требование | Сценариев | Уровень | Задачи |
|---|---:|---|---|
| VLM/OCR-индексация растровых изображений и сканированных страниц PDF | 4 | Unit, Workflow, Integration | 1.1, 1.2, 1.3, 2.1, 2.2, 4.2 |
| Кэширование `.derived/` по `sha256` и переиспользование при переиндексации | 2 | Unit, Workflow | 2.2, 3.2 |
| Фоновые выжимки решений и фактов из тредов Space | 3 | Unit, Workflow, Replay | 3.1, 3.2, 4.2 |

### context-retrieval

| Требование | Сценариев | Уровень | Задачи |
|---|---:|---|---|
| Поиск, якорное чтение и цитирование изображений, сканов и выжимок тредов | 3 | Unit, Workflow, Integration | 1.2, 1.3, 4.1, 4.2 |

## Ручные проверки

| Сценарий | Почему не автотест | Как проверяется |
|---|---|---|
| Качество OCR/VLM-распознавания и точность `bbox` на реальном русскоязычном скане договора через `armada` / внешнюю VLM | Требует живого GPU/внешнего VLM-провайдера с недетерминированными весами | Ручная загрузка PNG-скана в Space на стенде, проверка `.derived/*.vision.json` и подсветки `bbox` в `megabrain-client` |
| Субъективное качество формулировок выжимок длинного рабочего треда | Зависит от конкретной живой LLM организации | Прогон реального треда из 12+ сообщений на стенде и проверка ответа агента из соседнего треда со ссылкой на выжимку |

## Сквозные сценарии

| Сценарий | Приложения | Наблюдаемый результат |
|---|---|---|
| Загрузка скриншота допсоглашения → VLM/OCR → вопрос в треде → цитата с `bbox` → 60% превью | `megabrain-client` + `megabrain-core` + `megabrain-cortex` | Скриншот индексируется как `sourceKind = "image"`, поиск находит текст по `modality = "ocr"`, ответ содержит `CitationRef` с `anchor = { kind: "image", bbox }`, клик в клиенте открывает 60% панель с SVG-подсветкой области |
| Обсуждение решения в `#pricing` → фоновая выжимка → вопрос в `#order-prep` → переход к сообщению | `megabrain-client` + `megabrain-core` | После порога сообщений формируется выжимка `modality = "summary"`, агент в `#order-prep` цитирует решение со ссылкой `anchor = { kind: "message", threadId: "pricing", messageId, seq }`, клик в клиенте переводит в `#pricing` на нужное сообщение |
| Смена модели эмбеддингов → blue/green `reindexContextWorkflow` | `megabrain-cortex` + `megabrain-core` | Изображения и выжимки тредов переиндексируются в новое поколение `embed_generation` строго из `.derived/` кэша с нулём повторных VLM/LLM-вызовов |

## Критерии приёмки

- 100% сценариев из `specs/context-ingestion/spec.md` и `specs/context-retrieval/spec.md` покрыты автоматическими тестами (имена тестов отражают проверяемые сценарии).
- `pnpm build`, `eslint`, все unit-тесты (`vitest`), replay-тесты Temporal и интеграционные тесты (`context-store.int.test.ts`, `space.int.test.ts`) проходят с **0 ошибок**.
- Ноль `NondeterminismError` при replay историй `ingestSourceWorkflow` и `spaceThreadWorkflow` до этапа 2.
- При `reindexContextWorkflow` счётчик повторных VLM- и LLM-вызовов для кэшированных по `sha256` изображений и тредов строго равен **0**.
- Ноль утечек текстового контента, OCR-распознавания или выжимок в `mb.space.events`, `mb.agent.events` и Cortex.

## Данные и стенды

- **Фикстуры изображений:** валидные минимальные буферы PNG/JPEG/WebP/GIF/BMP с корректными magic bytes для тестов `detectImageMediaType` и `sourceKindForSpaceFile`.
- **Фикстуры PDF:** программно сгенерированные (`pdf-lib`) многостраничные PDF — чисто текстовый, чисто сканированный (пустой текстовый слой) и гибридный (стр. 1 текст + стр. 2 скан).
- **Моки моделей:** детерминированные stub `LanguageModelV4` / `VisionModelsResolver` (валидный JSON, fenced JSON, Qwen `0..1000` bbox, невалидный текст, отказ модели) и stub `execFile` для `pdftoppm`.
- **Стенд БД:** PostgreSQL 17 с `pgvector` (как в Stage 1 `*.int.test.ts`), S3-мок (`InMemoryObjectStore`) и Temporal TestWorkflowEnvironment.
