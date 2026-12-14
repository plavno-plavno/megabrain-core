# context-ingestion Specification

## ADDED Requirements

### Requirement: Структурное извлечение документов и сохранение `.derived/{path}.blocks.json`
Система SHALL разбирать PDF (постранично с `mergePages: false`), DOCX, Markdown, HTML и текст/код в `.derived/{path}.blocks.json` (с номерами страниц, иерархией заголовков или строками) и `.derived/{path}.txt`. Служебные файлы `.derived/*` MUST NOT индексироваться как самостоятельные источники.

#### Scenario: Постраничный разбор PDF
- **WHEN** в Space загружается многостраничный PDF-документ
- **THEN** экстрактор формирует `.derived/{path}.blocks.json` с отдельными блоками для каждой страницы (`page: 1..N`), не склеивая страницы в один неразмеченный текст

#### Scenario: Чтение структурных блоков для превью
- **WHEN** авторизованный клиент или инструмент запрашивает `POST /v1/context/blocks` для проиндексированного PDF
- **THEN** Space-сервис возвращает постраничные блоки из `.derived/{path}.blocks.json` с соблюдением прав доступа к файлу

### Requirement: Нарезка чанков с Contextual Chunk Headers и `parent_id`
При индексации документа система SHALL разбивать структурные блоки на чанки целевого размера 350–500 токенов с перекрытием ~10%, присваивая каждому чанку `parent_id` (раздел/страница), `chunk_index` и точный `anchor`. Перед расчётом эмбеддинга система SHALL добавлять структурный заголовок контекста (`[Контекст: <space/personal> | Файл: <path> | Раздел: <section_path> | <Стр./Стр. кода>]`) в текст, передаваемый модели эмбеддингов.

#### Scenario: Фрагмент без повторения названия договора находит запрос по названию
- **WHEN** документ `contract-romashka.pdf` содержит на стр. 4 абзац «Штраф составляет 0.1% в день» без упоминания слова «Ромашка»
- **THEN** текст для эмбеддинга этого чанка включает заголовок с именем файла и разделом, а в `anchor` сохраняется `{ kind: "pdf", page: 4, quote }`

### Requirement: Индексация файла треда в контекст всего Space с бустом родного треда
Файл, загруженный или прикреплённый в тред Space, SHALL индексироваться в скоуп всего пространства `shared:{spaceId}` с сохранением метаданных `origin_thread_id = <threadId>` в `mb_context.indexed_sources`. Файл становится доступен для поиска из любого треда этого Space, а в родном треде получает повышенный вес при ранжировании.

#### Scenario: Файл из треда `#pricing` виден в треде `#order-prep`
- **WHEN** пользователь загружает `romashka-brief.pdf` в тред `#pricing` Space `spc_1`
- **THEN** файл индексируется с `scope = "shared:spc_1"` и `origin_thread_id = "pricing"`
- **AND** поиск из треда `#order-prep` того же Space находит фрагменты этого файла, а поиск из `#pricing` ранжирует их выше при прочих равных

### Requirement: Реактивный `ingestSourceWorkflow` и blue/green `reindexContextWorkflow`
Система SHALL асинхронно индексировать источники через `ingestSourceWorkflow` (`ingest/{tenant}/{scope}/{sourceId}@{versionId}`, очередь `tools-embed`, дедупликация по `sha256`). При событии `llm.embedding_model_changed` с новым `generation` система SHALL запускать `reindexContextWorkflow` для фоновой переиндексации активных источников без простоя поиска.

#### Scenario: Успешная индексация файла и обновление статуса
- **WHEN** подтверждена загрузка нового файла (`POST /v1/uploads/:id/confirm` или `POST /v1/files/write` / `POST /v1/artifacts`)
- **THEN** `indexed_sources.status` переходит `queued → indexing → ready`, публикуются metadata-only события `mb.space.events` и `UiEvent`/`StreamEvent` `context.indexing` без содержимого файла

#### Scenario: Ошибка разбора или недоступность провайдера эмбеддингов
- **WHEN** файл повреждён или внешний сервер эмбеддингов недоступен после исчерпания ретраев
- **THEN** `indexed_sources.status` фиксируется как `failed` с безопасным кодом ошибки (без секретов), либо сохраняются лексические чанки без векторов при недоступности только модели эмбеддингов

#### Scenario: Получение конфигурации эмбеддингов из Cortex и OpenBao
- **WHEN** воркер `tools-embed` выполняет расчёт эмбеддингов
- **THEN** он читает `GET /internal/v1/llm-connections/embedding` (кэш 30 с + сброс по `mb.cortex.events`), получает API-ключ из OpenBao по `secretRef` (либо работает без ключа, если `secretRef = null`) и вызывает OpenAI-совместимый `POST {baseUrl}/embeddings` батчами по `batchSize`

### Requirement: Metadata-only события `mb.space.events`
События, публикуемые в Redpanda-топик `mb.space.events`, MUST содержать только метаданные (`event`, `tenant`, `scope`, `sourceKind`, `sourceId`, `versionId`, `sha256`, `originThreadId?`, `status?`, `chunkCount?`, `at`) и MUST NOT содержать текст документов, чанки, векторы или секреты.

#### Scenario: Валидация схемы события `mb.space.events`
- **WHEN** релей публикует событие индексации в `mb.space.events`
- **THEN** полезная нагрузка проходит строгую `.strict()` Zod-схему `SpaceEvent` без текстовых полей
