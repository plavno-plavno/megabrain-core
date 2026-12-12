# Design

## Context

Мотивация и границы изменений зафиксированы в `proposal.md`, а внешние требования — в `specs/docx-kit/spec.md` и `specs/docx-agent-tools/spec.md`. Текущее состояние `megabrain-core` задаёт следующие опорные точки:

- В `packages/contracts/src/space.ts` схемы `WriteFileRequest` и `SaveArtifactRequest` принимают только UTF-8 строку `content` (до `10_485_760` символов) без поля `encoding` и без оптимистической блокировки `expectedSha256`. При этом `ObjectStore.put` (`packages/space/src/store.ts`) уже принимает `string | Uint8Array`, а таблица `files` уже хранит `sha256` и `version_id` на каждую версию объекта.
- В `packages/space/src/server.ts` Fastify сконфигурирован с `bodyLimit: 16 * 1024 * 1024`, а `extractSearchText` (`packages/space/src/text-extract.ts`) уже извлекает текст из бинарного `.docx` через `mammoth`. Однако `POST /v1/files/write` и `POST /v1/artifacts` передают `b.content` как UTF-8 строку, а `POST /v1/files/read` при наличии старого `.derived/{path}.txt` отдаёт его содержимое вместо пересчёта после перезаписи `.docx`.
- В `packages/contracts/src/protocol.ts` клиентский `FilesWrite` ограничен `2_000_000` символами без `encoding`/`expectedSha256`, `SpaceFile` не включает `sha256`, а `ToolFinished.artifact` поддерживает только опциональное поле `page` (`ArtifactPageMeta`). В `packages/gateway/src/space-files.ts` HTTP `409` из Space уже транслируется в `FilesError("conflict", ...)`.
- В `packages/contracts/src/tool-classes.ts` очередь `docs` (`tools-docs`) уже существует и обслуживается воркером `act("docs", tools)` в `packages/worker/src/runtime.ts` с таймаутами `startToCloseTimeout: "5 minutes"`, `heartbeatTimeout: "30 seconds"` (`packages/workflows/src/agent/dispatch.ts`).
- Автовыдача платформенных инструментов клиентским запускам уже реализована на примере `PAGE_CREATE_TOOL_KEY` (`packages/cortex-stub/src/permissions.ts` — `withPlatformAutoAttach`, `packages/activities/src/run/activities.ts` — `prepareRun`).
- Скачивание бинарных файлов из Space с проверкой грантов и вызов VLM уже отработаны в `packages/activities/src/tools/builtin/image-analyze.ts` (`spaceImageSource`, `VisionModelsResolver`) и `page-review.ts`.

## Goals / Non-Goals

**Goals:**

- Создать единый переносимый MIT-пакет `@megabrain/docx-kit` без зависимостей от Electron и браузера, одинаково работающий в Node-воркерах `megabrain-core` и main-процессе `megabrain-client`.
- Обеспечить loss-free round-trip для документов платформы через встроенный `megabrain/blueprint.json` с криптографической проверкой целостности `word/document.xml` и безопасный импорт внешних `.docx` с защитой от ZIP-бомб.
- Добавить бинарный режим (`encoding: "base64"`) и оптимистическую блокировку (`expectedSha256` → HTTP `409 conflict` с `currentSha256`) в Space API и шлюзе без новых SQL-миграций и без ломки обратной совместимости.
- Обеспечить немедленную индексацию `.docx` в `search_documents` и синхронизацию `.derived/{path}.txt` при сохранении из клиента и агентов.
- Предоставить агентам инструменты `doc.create@1`, `doc.read@1`, `doc.edit@1` на очереди `tools-docs` с опциональным визуальным QA (LibreOffice + `pdftoppm` + VLM) и гарантированной мягкой деградацией.

**Non-Goals:**

- CRDT-совместное редактирование в реальном времени (`Yjs`), серверный рендеринг Collabora/WOPI, маркетплейс корпоративных `.docx`-шаблонов (`docxtemplater`), нативные OOXML-комментарии/redline review UI и выделенный многоитерационный субагент `doc-builder` (отложено на этапы 2+, см. `proposal.md`).
- Клиентский UI-редактор в `megabrain-client` (использует экспортируемый `@megabrain/docx-kit` и протокольный контракт данного change в отдельном репозитории).

## Decisions

### 1. Чистый MIT-пакет `@megabrain/docx-kit` (`packages/docx-kit`) и `DocBlueprint` v1

**Решение:** Добавить новый workspace-пакет `packages/docx-kit` (`@megabrain/docx-kit`) и включить его в корневой `tsconfig.json` (а также в references `packages/activities/tsconfig.json`):

- Зависимости (исключительно MIT, без Electron/DOM): `zod`, `docx`, `jszip`, `fast-xml-parser`.
- Модульная структура:
  - `src/schema.ts`: Zod-схемы `DocBlueprint` v1, `DocRun`, 13 типов блоков (`heading` 1..4, `paragraph`, `bulletList`, `orderedList`, `taskList`, `table`, `callout`, `blockquote`, `codeBlock`, `toc` 1..3, `image`, `pageBreak`, `horizontalRule`), `DocMeta`, `DocPage`, `DocHeaderFooter`, `DocTheme` (`"corporate" | "minimal" | "legal"`), `DocPatchOp`, `DocImportWarning`.
  - Валидаторы безопасности в `schema.ts`:
    - ссылки `DocRun.link` допускают строго `http:`, `https:` и `mailto:` (отклоняются `javascript:`, `data:`, `file:`, `vbscript:` и пр.);
    - `image.dataUri` проверяется регулярным выражением `^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$` с проверкой декодированного размера (в пределах бюджета документа);
    - `blocks.length` в диапазоне `1..2000`, все `block.id` непустые и уникальные в пределах документа;
    - для `table`: положительные `widthPct`, корректные `colSpan`/`rowSpan`, непустой набор строк.
  - `src/themes.ts`: декларативные палитры и типографика для тем `corporate`, `minimal`, `legal` (шрифты с полноценной поддержкой кириллицы и латиницы, размеры кегля, отступы, цвета шапок таблиц и выносок `callout`).
  - `src/errors.ts`: `DocxKitError` с кодами `INVALID_BLUEPRINT`, `DOC_TOO_LARGE`, `invalid_docx`, `ZIP_GUARD_EXCEEDED`, `INVALID_PATCH`, `BLOCK_NOT_FOUND`.

**Альтернативы:**
- Использовать Markdown/HTML с конвертацией в `.docx` — отвергнуто: теряются параметры страницы, колонтитулы, точные ширины и объединения ячеек таблиц, стабильные `id` блоков и lossless round-trip.
- Использовать ProseMirror/TipTap JSON напрямую как канонический формат — отвергнуто: привязывает серверные воркеры и LLM-контракт к деталям конкретного браузерного редактора.

### 2. Компиляция `compileDocx`, встроенный `megabrain/blueprint.json` и безопасный `parseDocx`

**Решение:**

- **`compileDocx(blueprint)` (`src/compile.ts`):**
  1. Валидирует входной `blueprint` через `DocBlueprint.parse`.
  2. Вычисляет доступную ширину рабочей области страницы в DXA (twips: 1440 twips = 1 inch) из `page.size` (`A4`: 11906×16838 twips, `Letter`: 12240×15840 twips), `page.orientation` и `page.margins` (`normal`: 1440, `narrow`: 720, `wide`: 2160) и преобразует `columns[].widthPct` в точные DXA-ширины ячеек и сетки (`w:tblGrid` + `w:tcW`), предотвращая схлопывание таблиц в Microsoft Word и LibreOffice.
  3. Генерирует OOXML через библиотеку `docx` (`Document`, `Packer.toBuffer`):
     - стандартные стили Word `Heading1`–`Heading4`, `Normal` для корректной панели навигации и оглавления;
     - повторяющуюся шапку таблицы (`tableHeader: true` → `w:tblHeader`) при `headerRow: true`;
     - поле оглавления `TableOfContents` (с уровнем `maxLevel` 1..3) и флаг `features: { updateFields: true }`;
     - колонтитулы (`headerText`, `footerText`), номера страниц (`PageNumber.CURRENT` / `PageNumber.TOTAL_PAGES`) и `titlePage` при `differentFirstPage: true`;
     - стилизованные блоки `callout` (одноячеечная рамка с левой цветной полосой и фоном по типу `info`/`warning`/`success`/`note`), `blockquote`, `codeBlock` (моноширинный шрифт и лёгкая подложка), `taskList` (`☐`/`☑`), `image` (растр с пропорциональным расчётом размеров и опциональной подписью).
  4. Открывает сгенерированный ZIP через `JSZip`, читает `word/document.xml`, вычисляет `documentXmlSha256 = sha256(word/document.xml)` и записывает служебный файл `megabrain/blueprint.json` (`{ version: 1, blueprint, documentXmlSha256 }`).
  5. Упаковывает итоговый ZIP (`DEFLATE`), проверяет жёсткий лимит `bytes.byteLength <= 10_485_760` (при превышении бросает `DocxKitError("DOC_TOO_LARGE", ...)`), вычисляет `sha256`, `plainText`, `wordCount` и `sectionsCount` (число блоков `heading`).

- **`parseDocx(bytes)` (`src/parse.ts`):**
  1. Проверяет ZIP-сигнатуру (`PK\x03\x04`) и открывает архив через `JSZip`; при ошибке парсинга бросает `invalid_docx`.
  2. **Защита от ZIP-бомб до распаковки содержимого:**
     - проверяет число записей `<= 500`;
     - отклоняет любую запись с `..`, начальным `/`, `\` или NUL-байтом (path traversal);
     - читает записи с накопительным счётчиком распакованных байт и прерывается, как только сумма превышает `40 * 1024 * 1024` (40 MiB).
  3. Проверяет наличие `word/document.xml` (иначе `invalid_docx`).
  4. **Ветка lossless:** если присутствует `megabrain/blueprint.json`, парсит JSON, валидирует `DocBlueprint` и сверяет `sha256(word/document.xml) === payload.documentXmlSha256`. При точном совпадении возвращает `{ blueprint, fidelity: "lossless", warnings: [], plainText, wordCount, sectionsCount }`.
  5. **Ветка imported:** если `megabrain/blueprint.json` отсутствует или `word/document.xml` был изменён внешним редактором:
     - разбирает `word/document.xml`, `word/styles.xml`, `word/numbering.xml`, `word/_rels/document.xml.rels`, `word/header*.xml`, `word/footer*.xml` и растровые медиа `word/media/*.{png,jpg,jpeg,webp}` через `fast-xml-parser` (`preserveOrder: true`, DOM-free) в `DocBlueprint` с детерминированными устойчивыми `id` (`b_1`, `b_2`, ...);
     - определяет и собирает уникальные типизированные предупреждения `warnings[]`: `"smartart"` (`word/diagrams/*`, `dgm:relIds`), `"floating_shapes"` (`wp:anchor`, `v:shape`, `w:pict`), `"macros"` (`word/vbaProject.bin`), `"track_changes"` (`w:ins`, `w:del`, `w:moveFrom`, `w:moveTo`), `"comments"` (`word/comments.xml`, `w:commentRangeStart`), `"unsupported_elements"` (формулы `m:oMath`, встроенные OLE-объекты, сноски).

**Альтернативы:**
- Хранить `blueprint` отдельно в БД Space — отвергнуто: ломает переносимость файла при скачивании/пересылке и требует дополнительной синхронизации при версионировании S3.
- Доверять `megabrain/blueprint.json` без сверки `documentXmlSha256` — отвергнуто: правки, внесённые пользователем в Microsoft Word, были бы молча потеряны при повторном открытии.

### 3. Атомарное точечное патчирование `applyDocPatch(blueprint, ops)`

**Решение (`src/patch.ts`):**

- Поддерживаются операции:
  - `replace_section` (`blockId` заголовка уровня `L`, `blocks[]`, опционально `includeHeading?: boolean`, по умолчанию `true`): заменяет секцию от указанного заголовка до следующего заголовка уровня `<= L` (или конца документа).
  - `replace_block` (`blockId`, `block`): заменяет один блок на месте.
  - `insert_after` / `insert_before` (`blockId`, `blocks[]`): вставляет один или несколько блоков относительно `blockId`.
  - `append` (`blocks[]`): добавляет блоки в конец документа.
  - `delete_block` (`blockId`): удаляет блок (отклоняет попытку оставить 0 блоков).
  - `update_table` (`blockId`, один из режимов: `setCell` по `(rowIndex, colIndex)`, `replaceRow`, `appendRows`, `deleteRow`, `replaceTable`): точечно меняет существующую таблицу без переписывания всего документа.
  - `set_meta`, `set_page`, `set_header_footer`, `set_theme`: обновляют метаданные и оформление документа.
- Атомарность: входной `blueprint` клонируется через `structuredClone`; операции валидируются и применяются к копии последовательно; в финале результат проходит полную проверку `DocBlueprint.parse` (уникальность `id`, лимит 1..2000 блоков, валидность ссылок и таблиц). Любой сбой выбрасывает `DocxKitError`, не затрагивая исходный объект.

### 4. Расширения Space API: `encoding`, `expectedSha256` и индексация `.docx`

**Решение:**

- **Контракты (`packages/contracts/src/space.ts` и `docs/api/space.openapi.json`):**
  - В `WriteFileRequest`:
    - `encoding: z.enum(["utf8", "base64"]).default("utf8")`;
    - `content: z.string().max(14_000_000)` с `.superRefine`: для `utf8` `Buffer.byteLength(content, "utf8") <= 10_485_760`; для `base64` — строгая проверка допустимых символов/выравнивания и декодированный размер `<= 10_485_760` байт;
    - `expectedSha256: z.string().regex(/^[0-9a-f]{64}$/).optional()`.
  - В `SaveArtifactRequest`: аналогичное аддитивное `encoding: z.enum(["utf8", "base64"]).default("utf8")` и лимит декодированного буфера `<= 10_485_760` байт (строка base64 `<= 14_000_000`).
  - В `SpaceError`: опциональное поле `currentSha256: z.string().regex(/^[0-9a-f]{64}$/).optional()`.
- **Реализация в `packages/space/src/server.ts`:**
  - `bodyLimit` Fastify поднимается с `16 * 1024 * 1024` до `20 * 1024 * 1024` (с запасом под JSON-конверт вокруг 14M символов base64).
  - `HttpError` получает опциональное поле `extra?: Record<string, unknown>`, которое errorHandler включает в JSON-ответ (`{ code, message, ...extra }`).
  - Общий хелпер `decodePayload(content, encoding)` возвращает `Buffer` и бросает `HttpError(400, "invalid_request", ...)` при невалидном base64 или `bytes.byteLength > 10_485_760`.
  - В `POST /v1/files/write` внутри транзакции `db.as(c.tenant, c.spaceId, ...)`:
    - если передан `b.expectedSha256`, выполняется `SELECT * FROM files WHERE path = $1 AND current AND deleted_at IS NULL FOR UPDATE`;
    - если текущая запись отсутствует → `throw new HttpError(409, "conflict", "target file does not exist")`;
    - если `existing.sha256 !== b.expectedSha256` → `throw new HttpError(409, "conflict", "file was modified concurrently", { currentSha256: existing.sha256 })`;
    - оба отказа срабатывают ДО `checkQuota`, `objects.put` и `storeFile`, гарантируя нулевую мутацию S3 и БД;
    - далее `checkQuota(q, bytes.byteLength)`, `objects.put(key, bytes, b.mediaType)` и `storeFile(...)`.
  - В `POST /v1/artifacts`: аналогичное декодирование `decodePayload(b.content, b.encoding)` для `checkQuota` и `objects.put`.
  - **Поисковый индекс и `.derived/{path}.txt`:** при сохранении бинарного `.docx` (по расширению `.docx` или `mediaType` `wordprocessingml`) через `POST /v1/files/write` (не `.derived/*`) или `POST /v1/artifacts`:
    - в `extractSearchText({ path, mediaType, bytes })` передаётся декодированный `Buffer` (не base64-строка!), результат сразу пишется в `search_documents` (`file:{path}`);
    - если извлечённый plain text не пуст, Space в best-effort режиме обновляет `.derived/{path}.txt` в S3 и таблице `files` (с `sources: [path]`, без повторной записи `.derived/*` в `search_documents`), чтобы `POST /v1/files/read` (`space.read`) всегда возвращал свежий текст документа, а не устаревший кеш или сырой ZIP.

**Альтернативы:**
- Переводить сохранение клиентских `.docx` на двухшаговый `files.upload` + `PUT` + `files.upload.confirm` — отвергнуто: `files.upload` привязан к секции `inbox/`, не поддерживает перезапись в `docs/`/`artifacts/` и не имеет атомарной проверки `expectedSha256`.

### 5. Протокол `megabrain.v1`, шлюз (`@megabrain/gateway`) и `ArtifactDocMeta`

**Решение:**

- **`packages/contracts/src/protocol.ts`:**
  - `FilesWrite`: добавляются `encoding: z.enum(["utf8", "base64"]).optional()` и `expectedSha256: z.string().regex(/^[0-9a-f]{64}$/).optional()`; `content` допускает до `14_000_000` символов при `encoding === "base64"` (с проверкой декодированного размера `<= 10_485_760`) и сохраняет лимит `2_000_000` для текстового режима по умолчанию (`utf8`).
  - `SpaceFile`: добавляется опциональное поле `sha256: z.string().regex(/^[0-9a-f]{64}$/).optional()`.
  - `ArtifactDocMeta`:
    ```ts
    export const ArtifactDocMeta = z.object({
      pageCount: z.number().int().positive().optional(),
      wordCount: z.number().int().nonnegative(),
      sectionsCount: z.number().int().nonnegative(),
      fidelity: z.enum(["lossless", "imported"]),
      visualStatus: z.enum(["passed", "skipped", "warnings"]).optional(),
      visualIssues: z.array(z.string().max(500)).max(20).optional(),
    });
    ```
  - `ToolFinished.artifact` расширяется полем `doc: ArtifactDocMeta.optional()`.
- **`packages/gateway/src/space-files.ts`, `connection.ts`, `server.ts`:**
  - `FilesPort.writeFile` и `SpaceFiles.writeFile` принимают и пробрасывают `encoding?` и `expectedSha256?` в `POST /v1/files/write`.
  - `SpaceFiles` сохраняет `sha256` из `FileEntry` в возвращаемый `SpaceFile` (`list`, `confirmUpload`, `writeFile`).
  - При HTTP `409` от Space `SpaceFiles.call` сохраняет `currentSha256` в тексте ошибки `FilesError("conflict", ...)`, а `ClientConnection.onFiles` отправляет `error { code: "conflict", message, ref: m.requestId }`.
  - В `WebSocketServer` (`packages/gateway/src/server.ts`) подтверждается достаточный лимит фрейма (`maxPayload: 20 * 1024 * 1024`, явно задан вместо опоры на дефолт `ws`) для base64-сообщений до 14M символов.

### 6. Инструменты `doc.create@1`, `doc.read@1`, `doc.edit@1`, автовыдача и визуальный QA

**Решение:**

- **Маршрутизация и автовыдача:**
  - `packages/contracts/src/tool-classes.ts`: `"doc.create": "docs"`, `"doc.read": "docs"`, `"doc.edit": "docs"`.
  - `packages/contracts/src/space.ts` и `cortex.ts`: константы `DOC_CREATE_TOOL_KEY = "doc.create@1"`, `DOC_READ_TOOL_KEY = "doc.read@1"`, `DOC_EDIT_TOOL_KEY = "doc.edit@1"`, `DOC_TOOL_KEYS`.
  - `packages/cortex-stub/src/permissions.ts`, `server.ts`, `fixtures/stub.json`:
    - в `toolRisk` добавляются `"doc.create@1": "read"`, `"doc.read@1": "read"`, `"doc.edit@1": "read"`;
    - `withPlatformAutoAttach` при `clientFacing && !isSystem` автоподключает каждый инструмент из `DOC_TOOL_KEYS` (`approval: "never"`, `risk: "read"`), если он не входит в `user.deniedTools` и присутствует в `config.toolRisk` (при этом системный `page-builder` и фоновые/watch запуски их не получают).
  - `packages/activities/src/run/catalog.ts` и `activities.ts`:
    - в `BUILTIN_DESCRIPTORS` добавляются описания и JSON-схемы для `"doc.create"`, `"doc.read"`, `"doc.edit"`;
    - `prepareRun` добавляет выданные токеном полномочий `DOC_TOOL_KEYS` в `tools` (по аналогии с `PAGE_CREATE_TOOL_KEY`) и дополняет системную подсказку кратким руководством: когда использовать `doc.create@1`, как читать `id` блоков и `sha256` через `doc.read@1` и вносить точечные правки через `doc.edit@1` с `expectedSha256`.
- **Реализация инструментов (`packages/activities/src/tools/builtin/doc-tools.ts`):**
  - Общая загрузка бинарного `.docx` из Space: `POST /v1/files/download-url` (`{ path, versionId? }`) → HTTP `GET` с проверкой `https?://`, таймаутом `30s`, `ctx.signal` и жёстким лимитом `<= 15 MiB` (Space-сервис полностью проверяет `canRead` и гранты запуска!).
  - **`doc.create@1`:**
    1. Валидирует `{ blueprint, slug, path?, sources?, verifyVisual? }` (`slug`: `/^[a-z0-9][a-z0-9-]{0,80}$/`; если задан `path`, он обязан начинаться с `docs/` и оканчиваться на `.docx`).
    2. Запускает детерминированные структурные проверки (`validateDocStructure`: непустой суммарный текст документа, валидные ширины столбцов таблиц, безопасные URL, валидные data URI изображений).
    3. Вызывает `compileDocx(blueprint)` (гарантия `<= 10 MiB`), отправляет `ctx.heartbeat()`.
    4. Если `verifyVisual !== false`, вызывает `runDocVisualQa(compiled.bytes, ctx)`.
    5. Сохраняет файл:
       - без `path` → `POST /v1/artifacts` (`name: "${slug}.docx"`, `title: blueprint.meta.title`, `mediaType: DOCX_MEDIA_TYPE`, `encoding: "base64"`, `content`, `sources`, `threadId: ctx.threadId`);
       - с `path` (`docs/...`) → `POST /v1/files/write` (`path`, `encoding: "base64"`, `content`, `mediaType: DOCX_MEDIA_TYPE`, `sources`).
    6. Возвращает `{ path, title, sha256, ...(pageCount ? { pageCount } : {}), wordCount, sectionsCount, visualStatus, ...(visualIssues?.length ? { visualIssues } : {}), artifact }`.
  - **`doc.read@1`:**
    1. Валидирует `{ path, versionId? }`, скачивает байты через `POST /v1/files/download-url` + HTTP GET.
    2. Вычисляет `sha256` сырых байт и разбирает через `parseDocx(bytes)`.
    3. Возвращает `{ path, sha256, fidelity, warnings, meta, page, headerFooter, theme, blocks, wordCount, sectionsCount, untrusted: true as const }` (если JSON превышает порог 64 KiB, `executeTool` автоматически выгружает результат в `blob://` с выжимкой — без изменений в `executeTool`).
  - **`doc.edit@1`:**
    1. Валидирует `{ path, ops, expectedSha256?, verifyVisual? }`.
    2. Скачивает текущий `.docx` через `POST /v1/files/download-url` + HTTP GET и вычисляет `currentSha256`.
    3. Если передан `expectedSha256` и `expectedSha256 !== currentSha256`, немедленно бросает `ToolError("conflict", "... currentSha256=...")` до компиляции и QA.
    4. Вызывает `parseDocx(bytes)` → `applyDocPatch(parsed.blueprint, ops)` → структурные проверки → `compileDocx(updated)` → `ctx.heartbeat()` → опциональный `runDocVisualQa`.
    5. Записывает новую версию через `POST /v1/files/write` с `encoding: "base64"` и `expectedSha256: expectedSha256 ?? currentSha256`. Space атомарно проверяет права (`owner`/`editor`, иначе `403 forbidden`) и `expectedSha256` (иначе `409 conflict` с актуальным `currentSha256`).
    6. Возвращает `{ path, title, sha256: entry.sha256, versionId: entry.versionId, appliedOps: ops.length, ...(pageCount ? { pageCount } : {}), wordCount, sectionsCount, visualStatus, ...(visualIssues?.length ? { visualIssues } : {}), artifact }`.
- **Визуальный QA (`packages/activities/src/tools/builtin/doc-visual-qa.ts`):**
  - Исполняется только при `verifyVisual !== false`.
  - Создаёт изолированную временную директорию `mkdtemp(join(tmpdir(), "mb-docx-qa-"))` и отдельный профиль LibreOffice `-env:UserInstallation=file://${tmpDir}/lo-profile` (исключает гонки lock-файлов при параллельных вызовах на очереди `tools-docs`).
  - Вызывает бинари строго через `execFile` (без `shell: true`, без интерполяции пользовательских строк):
    1. `soffice --headless --nologo --nofirststartwizard --norestore -env:UserInstallation=... --convert-to pdf --outdir <tmpDir> <tmpDir>/doc.docx` (таймаут 30 с, отмена по `ctx.signal`, `ctx.heartbeat()`).
    2. `pdftoppm -png -r 150 -f 1 -l 8 <tmpDir>/doc.pdf <tmpDir>/page` (таймаут 20 с, до 8 страниц, 150 DPI).
  - Считает `pageCount` (через `unpdf` `getDocumentProxy` по PDF либо по числу PNG) и выполняет детерминированную проверку пустых страниц (эвристика минимального размера/энтропии сжатого PNG).
  - При наличии VLM (`resolveVisionModels()`): отправляет отрендеренные PNG (до 8 страниц) в первую доступную VLM с коротким системным промптом, ожидая JSON `{ status: "passed" | "warnings", issues: string[] }`. Объединяет детерминированные и VLM-замечания в `visualIssues`.
  - В блоке `finally` всегда удаляет `tmpDir` (`rm(tmpDir, { recursive: true, force: true })`).
  - **Мягкая деградация:** `ENOENT` на `soffice`/`pdftoppm`, таймаут подпроцесса или отсутствие VLM в `resolveVisionModels()` перехватываются и возвращают `{ visualStatus: "skipped", ...(pageCount ? { pageCount } : {}) }` без ошибки.
- **Workflow и Worker (`packages/workflows`, `packages/worker`):**
  - В `packages/workflows/src/agent/agent-workflow.ts`:
    - `saved` расширяется на `routedName === "doc.create" || routedName === "doc.edit"` (ветка чисто синхронна и недостижима для сохранённых историй без этих инструментов — 100% совместимость с `replay.test.ts`);
    - `artifactOf` извлекает `artifact.doc` (`ArtifactDocMeta`) из результата `doc.create` / `doc.edit`;
    - `summarizeToolCall` добавляет человекочитаемые описания для `doc.create`, `doc.read`, `doc.edit`.
  - В `packages/worker/src/runtime.ts`: при наличии `space` в `handlers` регистрируются `docCreateTool`, `docReadTool`, `docEditTool` (исполняются существующим воркером очереди `tools-docs`); в `scripts/dev-stack.ts` добавляются маппинги `queueOf` (`"docs"`) и `risk` (`"read"`).

## Risks / Trade-offs

- **[Параллельные запуски `soffice` конфликтуют за общий профиль пользователя]** → Каждый запуск визуального QA получает собственный каталог `-env:UserInstallation=file://<tmpDir>/lo-profile` внутри `mkdtemp` и гарантированную очистку в `finally`.
- **[Крупные base64-сообщения (~13.4 MiB для 10 MiB `.docx`) могут упираться в лимиты HTTP/WS]** → Явно заданы лимиты: Fastify `bodyLimit = 20 MiB`, WebSocket `maxPayload = 20 MiB`, Zod-валидация base64 `<= 14_000_000` символов и декодированного буфера `<= 10_485_760` байт.
- **[Внешняя правка `.docx` в Microsoft Word рассинхронизирует встроенный `megabrain/blueprint.json`]** → `parseDocx` всегда сверяет `sha256(word/document.xml)` с `documentXmlSha256` и при любом расхождении переходит в `fidelity: "imported"`, сохраняя правки пользователя и явно сигнализируя `warnings[]`.
- **[Вредоносные `.docx`: ZIP-бомбы, path traversal, `javascript:` ссылки, prompt injection]** → Пре-распаковочные лимиты (40 MiB, 500 записей, запрет `..`), белый список схем ссылок (`http`/`https`/`mailto`), строгая проверка растровых data URI и обязательный `untrusted: true` в ответе `doc.read@1`.
- **[Устаревший `.derived/{path}.txt` после редактирования `.docx` через `files.write`]** → Space автоматически пересчитывает `search_documents` и обновляет `.derived/{path}.txt` при сохранении бинарного `.docx`.
- **[Отсутствие LibreOffice / `pdftoppm` / VLM на части окружений]** → Детерминированные структурные проверки выполняются всегда; визуальный QA мягко деградирует в `visualStatus: "skipped"` без срыва создания или правки документа.

## Migration Plan

1. Миграции БД PostgreSQL не требуются: существующие таблицы `files`, `artifacts`, `grants` и `search_documents` уже содержат необходимые колонки (`sha256`, `version_id`, `media_type`).
2. Порядок выката (обратно совместимый):
   - Сборка `@megabrain/docx-kit` и `@megabrain/contracts`.
   - Обновление `@megabrain/space` (аддитивные `encoding`, `expectedSha256`, обновление `.derived/{path}.txt` и индекса для `.docx`).
   - Обновление `@megabrain/gateway`, `@megabrain/cortex-stub`, `@megabrain/activities`, `@megabrain/workflows`, `@megabrain/worker` (регистрация `doc.*` в реестре и на воркере очереди `tools-docs`).
   - Опциональная установка `libreoffice-writer` (`soffice`) и `poppler-utils` (`pdftoppm`) на хостах воркеров `tools-docs` для активации визуального QA (без них работает штатная деградация `visualStatus: "skipped"`).
3. Откат: все изменения в протоколе `megabrain.v1`, Space API и workflow строго аддитивны; откат сервисов не повреждает сохранённые в S3 `.docx`-файлы и существующие истории Temporal.
