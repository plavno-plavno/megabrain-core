# Test Plan

План проверки и приёмки change `docx-editor` в `megabrain-core`.

## Уровни тестов

| Уровень | Что проверяет | Инструменты и стенд | Когда запускается |
|---|---|---|---|
| Модульные (М) | Валидация `DocBlueprint` v1 (13 типов блоков, безопасные ссылки, изображения, уникальность `id`), `compileDocx` (OOXML-структура, `megabrain/blueprint.json`, `DOC_TOO_LARGE`), `parseDocx` (ZIP-бомбы 40 MiB / 500 записей / `..`, `invalid_docx`, lossless vs imported + `warnings[]`), `applyDocPatch` (11 операций, атомарность); схемы `@megabrain/contracts` (`WriteFileRequest`, `SaveArtifactRequest`, `FilesWrite`, `SpaceFile.sha256`, `ArtifactDocMeta`, `REGISTRY_QUEUES`); автовыдача в `@megabrain/cortex-stub`; `doc-tools.ts` и `doc-visual-qa.ts` (моки `SpaceClient`, `execFile`, `resolveVisionModels`, очистка `tmpDir`, мягкая деградация) | Vitest (`packages/docx-kit`, `packages/contracts`, `packages/cortex-stub`, `packages/gateway`, `packages/activities`) без внешней инфраструктуры | Каждый коммит, PR, CI |
| Workflow и Replay (В) | Заполнение `tool.finished.artifact.doc` через `artifactOf` для `doc.create` и `doc.edit`, человекочитаемые статусы `summarizeToolCall`, 100% детерминированное воспроизведение сохранённых историй Temporal (`replay.test.ts`) | Vitest + `@temporalio/testing` + `Worker.runReplayHistories` (`packages/workflows/src/agent/`, `packages/workflows/src/replay.test.ts`) | Каждый коммит, PR, CI |
| Интеграционные (И) | `POST /v1/files/write` и `POST /v1/artifacts` с `encoding: "base64"`, оптимистическая блокировка `expectedSha256` → HTTP `409` `{ code: "conflict", message, currentSha256 }` без мутации S3/БД, автоматическое извлечение plain text в `search_documents` и обновление `.derived/{path}.txt`, WS `files.write` в шлюзе (`encoding`, `expectedSha256`, `409` → WS `conflict`, `SpaceFile.sha256`), права записи `owner`/`editor` против `403` для `viewer` | Vitest + PostgreSQL 17 / MinIO(S3) / Redis / `@megabrain/cortex-stub` (`packages/space`, `packages/gateway`, `packages/worker`) | PR, CI, перед релизом |
| Сквозные стенда (С) | Полный цикл `dev-stack.ts` с реальным Space, S3, PostgreSQL 17, Temporal, шлюзом и очередью `tools-docs`: `doc.create@1` → карточка `tool.finished.artifact.doc` → поиск `search.query` → `doc.read@1` (`lossless`) → `doc.edit@1` (новая S3-версия + `expectedSha256` конфликт при параллельном `files.write`) → опциональный прогон визуального QA с реальными `soffice`/`pdftoppm` | Локальный/тестовый стенд (`infra/stand` + `packages/worker/scripts/dev-stack.ts`) | Перед слиянием и релизом |

## Исполнители

- **Разработка и автотесты:** инженер-разработчик `megabrain-core` реализует и поддерживает модульные, workflow/replay и интеграционные тесты в рамках задач `tasks.md`.
- **Сквозная проверка и приёмка:** технический лид / владелец контура `megabrain-core` проверяет прохождение CI, ручные проверки (включая открытие `.docx` в Microsoft Word / LibreOffice Writer и реальный прогон визуального QA) и подтверждает готовность к архивации change.

## Матрица трассировки

### docx-kit

| Требование | Сценариев | Уровень | Задачи |
|---|---:|---|---|
| Каноническая схема документа DocBlueprint v1 | 2 | М | 2.1 |
| Компиляция DocBlueprint в стандартный .docx с ограничением размера | 2 | М | 2.2 |
| Безопасный разбор .docx и защита от ZIP-бомб | 2 | М | 2.3 |
| Разбор без потерь (lossless) и импорт сторонних .docx | 2 | М | 2.3 |
| Атомарное точечное патчирование документа | 2 | М | 2.4 |

### docx-agent-tools

| Требование | Сценариев | Уровень | Задачи |
|---|---:|---|---|
| Бинарная запись и сохранение артефактов в Space API | 2 | М, И | 1.2, 3.1 |
| Оптимистическая блокировка expectedSha256 при записи файла | 2 | М, И, С | 1.2, 3.1, 4.5 |
| Автоматическая индексация и производный текст при сохранении .docx | 2 | И, С | 3.1, 4.5 |
| Расширение протокола megabrain.v1 и шлюза для .docx и карточек артефактов | 2 | М, В, И | 1.2, 3.2, 4.4 |
| Регистрация, маршрутизация и автовыдача инструментов doc.* | 2 | М, И | 1.2, 1.3, 4.1 |
| Создание структурированного .docx инструментом doc.create@1 | 2 | М, В, И, С | 4.3, 4.4, 4.5 |
| Визуальный контроль качества .docx с мягкой деградацией | 2 | М, И | 4.2, 4.3 |
| Структурированное чтение .docx инструментом doc.read@1 | 2 | М, И, С | 4.3, 4.5 |
| Точечное редактирование .docx инструментом doc.edit@1 | 2 | М, В, И, С | 4.3, 4.4, 4.5 |

## Ручные проверки

| Сценарий | Почему не автотест | Как проверяется |
|---|---|---|
| Открытие скомпилированных `.docx` (темы `corporate`, `minimal`, `legal` с таблицами, оглавлением, кириллицей, колонтитулами и изображениями) в Microsoft Word и LibreOffice Writer без предупреждений о восстановлении файла | Требует визуальной проверки рендеринга и совместимости в настольных офисных пакетах | Сгенерировать контрольный `.docx` через `@megabrain/docx-kit`, открыть в LibreOffice Writer и Microsoft Word, убедиться в отсутствии диалогов восстановления, корректности DXA-таблиц, повторении шапки на разрыве страниц, нумерации страниц и читаемости кириллицы |
| Живой прогон визуального QA (`soffice` + `pdftoppm` + VLM) на хосте с установленным LibreOffice | Наличие бинарей LibreOffice и живой VLM-модели зависит от окружения стенда | На стенде с `soffice`, `pdftoppm` и подключённой VLM вызвать `doc.create@1` (`verifyVisual: true`), убедиться в возврате `pageCount` и `visualStatus: "passed"` (или `"warnings"`), проверить отсутствие остаточных каталогов `mb-docx-qa-*` в `/tmp` |

## Сквозные сценарии

| Сценарий | Приложения | Наблюдаемый результат |
|---|---|---|
| Создание документа агентом, карточка артефакта и немедленный глобальный поиск | `megabrain-core` (worker `tools-docs`, workflows, space, gateway, Postgres, S3) | Агент вызывает `doc.create@1`, в поток `megabrain.v1` приходит `tool.finished` с `artifact.doc` (`wordCount`, `sectionsCount`, `fidelity: "lossless"`, `visualStatus`), а немедленный запрос `search.query` по тексту из `.docx` возвращает хит `kind: "file"` |
| Совместная правка: `doc.read@1` → `doc.edit@1` и защита от конфликта с правкой пользователя | `megabrain-core` (worker `tools-docs`, space, gateway, S3), WS-клиент / `megabrain-client` | Пользователь сохраняет правку через WS `files.write` (`encoding: "base64"`, `expectedSha256`) и получает `files.written` с новым `sha256`; попытка `doc.edit@1` со старым `expectedSha256` возвращает `conflict` с актуальным `currentSha256` без перезаписи, а повторный `doc.read@1` + `doc.edit@1` создаёт следующую S3-версию |
| Контроль прав в общем Space (`viewer` vs `editor`/`owner`) и чтение по гранту | `megabrain-core` (worker `tools-docs`, space, gateway), `megabrain-cortex` (или stub) | `viewer` может открыть `.docx` на чтение, но получает `403 forbidden` при попытке `files.write` или `doc.edit@1`; агент фермы без гранта получает `not_found`/`forbidden` при `doc.read@1` чужого документа |

## Критерии приёмки

1. Все 28 сценариев из `specs/docx-kit/spec.md` (10) и `specs/docx-agent-tools/spec.md` (18) покрыты автоматическими тестами (100% покрытие матрицы трассировки).
2. `pnpm build`, `pnpm lint` (включая `redocly lint docs/api/space.openapi.json`) и `pnpm test` в `/mnt/sata/negabrain/megabrain-core` проходят с кодом `0`, без пропущенных (`skip`) и упавших тестов.
3. Тест воспроизведения сохранённых историй `packages/workflows/src/replay.test.ts` проходит на 100% без нарушений детерминизма Temporal.
4. Модульные тесты `@megabrain/docx-kit` подтверждают 0 зависимостей от Electron/DOM, срабатывание `DOC_TOO_LARGE` (> 10 MiB), блокировку ZIP-бомб (40 MiB / 500 записей / `..`), lossless round-trip и переход в `imported` при внешней модификации `word/document.xml`.
5. Интеграционные тесты Space и шлюза подтверждают 0 мутаций S3/БД при `409 conflict`, немедленную индексацию `.docx` в `search_documents`, обновление `.derived/{path}.txt` и отказ `403` для `viewer`.
6. Обе ручные проверки выполнены и зафиксированы, все пункты `tasks.md` отмечены `[x]`.

## Данные и стенды

- **Модульные тесты (`@megabrain/docx-kit`, `@megabrain/contracts`, `@megabrain/activities`):** синтетические фикстуры `DocBlueprint` со всеми 13 типами блоков (включая встроенный валидный 1×1 PNG), намеренно повреждённые ZIP и синтетические ZIP-бомбы (> 500 записей, path traversal `../evil.xml`, сжимаемая нагрузка > 40 MiB), синтетические внешние `.docx` с маркерами `word/diagrams/`, `wp:anchor`, `word/vbaProject.bin`, `w:ins`/`w:del`, `word/comments.xml`, моки `SpaceClient`, `execFile` и `resolveVisionModels`.
- **Workflow и Replay тесты:** `FakeRuntime` и сохранённые Temporal-истории из `packages/workflows/test-histories/`.
- **Интеграционные тесты и сквозной стенд:** локальный стенд `infra/stand` (PostgreSQL 17, Redis, Temporal, MinIO/S3, Redpanda) + `@megabrain/cortex-stub` + `packages/worker/scripts/dev-stack.ts`.
