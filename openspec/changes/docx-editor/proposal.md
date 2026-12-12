# Proposal

## Why

Пользователи и агенты в `megabrain-core` ежедневно работают с деловыми документами Word (`.docx`) — аналитическими записками, коммерческими предложениями, договорами, отчётами и служебными документами, — однако сейчас платформа умеет только извлекать плоский текст из `.docx` (`doc.parse@1` и `extractSearchText`). Агенты не могут создавать качественно свёрстанные, совместимые с Microsoft Word документы `.docx` с таблицами, стилями заголовков, оглавлением, колонтитулами и проверяемой визуальной вёрсткой, не могут читать структуру и вносить точечные правки без разрушения форматирования, а клиент (`megabrain-client`) не может сохранять бинарные `.docx`-редакции обратно в Space с защитой от перезаписи чужих изменений (`optimistic concurrency`).

## What Changes

- **Концепция и документация (`docs/`):**
  - В `docs/concept/megabrain2-concept.md` добавляется новый подраздел **§11.5.2 «Структурированные документы Word (`.docx`)»** (с сохранением §11.5.1 и §11.6–§11.10), фиксирующий каноническую модель документа `DocBlueprint` v1, цикл создания/чтения/точечного редактирования агентами, визуальный контроль качества и защиту от конфликтов версий.
  - Обновляются `docs/protocol.md`, `docs/tools.md` и `docs/api/space.openapi.json` (проходит `redocly lint`).
- **Общее MIT-ядро документов (`packages/docx-kit`, `@megabrain/docx-kit`):**
  - Новый чистый TypeScript-пакет без зависимостей от Electron и браузера (только MIT-зависимости: `zod`, `docx`, `jszip`, лёгкий DOM-free парсер XML) для переиспользования в воркерах `megabrain-core` и в main-процессе `megabrain-client`.
  - Каноническая схема `DocBlueprint` v1 (`version: 1`, `meta`, `page`, `headerFooter`, `theme`, `blocks[]` с устойчивыми `id` от 1 до 2000 блоков: заголовки 1–4, абзацы, маркированные/нумерованные/чек-листы, таблицы с DXA-ширинами и `colSpan`/`rowSpan`/`shading`, выноски `callout`, цитаты, блоки кода, оглавление `toc`, встроенные растровые изображения, разрывы страниц и горизонтальные линии; форматированные `DocRun` с проверкой безопасных ссылок `http`/`https`/`mailto`).
  - `compileDocx(blueprint)` — генерация стандартного `.docx` со стилями Word, повторяющимися шапками таблиц (`tblHeader`), колонтитулами и нумерацией страниц, встраиванием служебной записи `megabrain/blueprint.json` (`{ blueprint, documentXmlSha256 }`) для round-trip без потерь и жёстким лимитом **10 MiB** (`DOC_TOO_LARGE`).
  - `parseDocx(bytes)` — защита от ZIP-бомб (не более 40 MiB распакованных данных, не более 500 записей, запрет path traversal `..`), режим без потерь (`fidelity: "lossless"`) при совпадении `sha256(word/document.xml)` с `documentXmlSha256` и режим импорта произвольных `.docx` (`fidelity: "imported"`) с типизированными предупреждениями (`warnings[]`).
  - `applyDocPatch(blueprint, ops)` — атомарные точечные операции редактирования блоков, секций, таблиц и метаданных без частичных мутаций при ошибке.
- **Расширения Space API, протокола `megabrain.v1`, шлюза и `@megabrain/cortex-stub`:**
  - `WriteFileRequest` (`packages/contracts/src/space.ts`) получает аддитивные поля `encoding?: "utf8" | "base64"` (по умолчанию `"utf8"`, декодированный бинарный буфер ≤ 10 MiB, строка base64 ≤ 14 000 000 символов) и `expectedSha256?: string` (64 hex-символа) с проверкой оптимистической блокировки внутри транзакции Space: несовпадение текущего `sha256` возвращает HTTP `409` `{ code: "conflict", message, currentSha256 }` без изменения S3 и БД.
  - `SaveArtifactRequest` получает аддитивное поле `encoding?: "utf8" | "base64"` (декодированный буфер ≤ 10 MiB).
  - Сохранение бинарного `.docx` через `POST /v1/files/write` или `POST /v1/artifacts` автоматически извлекает plain text в `search_documents` (`extractSearchText` / `mammoth`) и обновляет `.derived/{path}.txt`, чтобы глобальный поиск `Cmd/Ctrl+K` и `space.read` сразу отражали правки пользователей и документы агентов.
  - Протокол `megabrain.v1` (`packages/contracts/src/protocol.ts`, `packages/gateway/`): `files.write` поддерживает `encoding?` и `expectedSha256?`; ответ `SpaceFile` (`files.written`, `files.uploaded`, `files.listing`) дополняется опциональным `sha256`; HTTP `409 conflict` из Space отображается в WS-ошибку `error { code: "conflict", ref: requestId }`; карточка `ToolFinished.artifact` дополняется опциональным `doc?: ArtifactDocMeta`.
  - В `REGISTRY_QUEUES` (`packages/contracts/src/tool-classes.ts`) добавляются `"doc.create": "docs"`, `"doc.read": "docs"`, `"doc.edit": "docs"`.
  - `@megabrain/cortex-stub` регистрирует `doc.create@1`, `doc.read@1`, `doc.edit@1` (`riskClass: "read"`, очередь `docs`) и автоматически выдаёт их клиентским запускам (кроме системного `page-builder` и фоновых/watch запусков).
- **Инструменты агента и визуальный контроль качества (`@megabrain/activities`, `@megabrain/workflows`, `@megabrain/worker`):**
  - `doc.create@1` (очередь `tools-docs`): валидирует `DocBlueprint`, компилирует `.docx` через `@megabrain/docx-kit`, выполняет детерминированные структурные проверки и опциональный визуальный QA (`verifyVisual !== false`: конвертация `.docx` → PDF через `soffice` → PNG 150 DPI до 8 страниц через `pdftoppm` в изолированной временной директории с жёстким таймаутом и последующей VLM-проверкой через `resolveVisionModels`, с мягкой деградацией в `visualStatus: "skipped"` при отсутствии бинарей или VLM), сохраняет файл в `artifacts/{agent}/{run}/{slug}.docx` (или `docs/{slug}.docx`) и возвращает метаданные для карточки `tool.finished.artifact.doc`.
  - `doc.read@1` (очередь `tools-docs`): скачивает `.docx` из Space через `POST /v1/files/download-url` (с полным соблюдением грантов Space), разбирает через `parseDocx` и возвращает компактную структуру документа с `id` блоков, `sha256`, `fidelity`, `warnings` и пометкой `untrusted: true`.
  - `doc.edit@1` (очередь `tools-docs`): читает текущий `.docx`, проверяет `expectedSha256`, применяет `applyDocPatch`, компилирует обновлённый документ, опционально запускает визуальный QA и записывает новую S3-версию через `POST /v1/files/write` (`encoding: "base64"`, `expectedSha256`) с соблюдением прав записи Space (`owner`/`editor`, отказ `403` для `viewer`).
  - `agentWorkflow` (`packages/workflows/src/agent/agent-workflow.ts`) заполняет `tool.finished.artifact.doc` для `doc.create` и `doc.edit` и формирует человекочитаемые статусы прогресса (`summarizeToolCall`) без нарушения совместимости воспроизведения Temporal.

### Что отложено на следующие этапы

- Многопользовательское совместное редактирование документов в реальном времени через CRDT (`Yjs`).
- Серверный рендеринг через Collabora / WOPI для произвольно сложных унаследованных документов Word с макросами VBA, SmartArt и нестандартными плавающими объектами.
- Маркетплейс корпоративных `.docx`-шаблонов на фирменных бланках и заполнение шаблонных слотов (`docxtemplater`).
- Нативные OOXML-цепочки комментариев (threaded comments) и полноценный UI-процесс рецензирования правок (track changes / redline review workflow).
- Выделенный многоитерационный системный субагент `doc-builder` (по аналогии с `page-builder`).

## Capabilities

### New Capabilities

- `docx-kit`: чистое MIT-ядро работы со структурированными документами Word (`DocBlueprint` v1) — компиляция стандартных `.docx` со встроенным `megabrain/blueprint.json` и лимитом 10 MiB, безопасный разбор с защитой от ZIP-бомб (lossless round-trip и импорт сторонних `.docx` с предупреждениями) и атомарное точечное патчирование `applyDocPatch`.
- `docx-agent-tools`: бинарная запись и оптимистическая блокировка `expectedSha256` в Space API и шлюзе `megabrain.v1`, немедленная переиндексация `.docx` в глобальном поиске и `.derived/{path}.txt`, расширение `ToolFinished.artifact.doc`, автовыдача инструментов `doc.create@1`, `doc.read@1`, `doc.edit@1` на очереди `tools-docs` и опциональный визуальный QA (LibreOffice + `pdftoppm` + VLM) с мягкой деградацией.

### Modified Capabilities

<!-- В `openspec/specs/` репозитория `megabrain-core` нет активных спецификаций, требующих дельта-изменений; новые требования фиксируются в capabilities `docx-kit` и `docx-agent-tools` с сохранением полной обратной совместимости существующих контрактов. -->

## Impact

- Новые и затронутые пакеты:
  - Новый пакет `@megabrain/docx-kit` (`packages/docx-kit/`, подключение в корневой `tsconfig.json`).
  - `@megabrain/contracts` (`src/space.ts`, `src/protocol.ts`, `src/tool-classes.ts`, `src/cortex.ts`, тесты).
  - `@megabrain/space` (`src/server.ts`, тесты на `encoding: "base64"`, `expectedSha256` / `409`, индексацию `.docx` и `.derived/{path}.txt`).
  - `@megabrain/gateway` (`src/space-files.ts`, `src/connection.ts`, тесты).
  - `@megabrain/cortex-stub` (`src/permissions.ts`, `src/server.ts`, `fixtures/stub.json`, тесты).
  - `@megabrain/activities` (`src/run/catalog.ts`, `src/run/activities.ts`, `src/tools/space.ts`, `src/tools/builtin/doc-tools.ts`, `src/tools/builtin/doc-visual-qa.ts`, `src/tools/builtin/index.ts`, тесты).
  - `@megabrain/workflows` (`src/agent/agent-workflow.ts`, тесты и replay-тесты).
  - `@megabrain/worker` (`src/runtime.ts`, `scripts/dev-stack.ts`, интеграционные тесты).
  - Документация: `docs/concept/megabrain2-concept.md` (§11.5.2), `docs/protocol.md`, `docs/tools.md`, `docs/api/space.openapi.json`.
- Зависимости: в `@megabrain/docx-kit` добавляются MIT-пакеты `zod`, `docx`, `jszip` и лёгкий DOM-free XML-парсер (`fast-xml-parser`, MIT); в `@megabrain/activities` добавляется workspace-зависимость `@megabrain/docx-kit`. Опциональные системные утилиты на хосте воркера очереди `docs` — `soffice` (LibreOffice) и `pdftoppm` (poppler-utils) — не являются жёсткой зависимостью запуска благодаря мягкой деградации.
- Обратная совместимость: все изменения в `WriteFileRequest`, `SaveArtifactRequest`, `FilesWrite`, `SpaceFile`, `ToolFinished.artifact` и `SpaceError` строго аддитивны; поведение текстового `files.write` (`encoding: "utf8"` по умолчанию) и существующих артефактов не меняется; воспроизведение сохранённых историй Temporal (`replay.test.ts`) не затрагивается.
