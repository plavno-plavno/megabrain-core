# Как добавить встроенный инструмент

Встроенный инструмент (`registry:{имя}@{версия}`) — код в воркерах платформы. Цикл агента (`packages/workflows`) о конкретных инструментах не знает: он берёт список из спеки и токена полномочий, выбирает очередь по ключу и вызывает одну activity `executeTool`. Поэтому новый инструмент добавляется без правки workflow.

## Шаги

1. **Обработчик.** В `packages/activities/src/tools/builtin/` — функция, возвращающая `ToolHandler`:

   ```ts
   import { z } from "zod";
   import { ToolError, type ToolHandler } from "../types.js";

   const Input = z.object({ text: z.string().max(10_000) });

   export function textStatsTool(): ToolHandler {
     return {
       name: "text.stats", // ключ без версии
       async execute(_key, raw, ctx) {
         const input = Input.safeParse(raw);
         if (!input.success) throw new ToolError("invalid_input", "expected { text }");
         ctx.heartbeat(); // для долгих вызовов — регулярно
         return { chars: input.data.text.length, words: input.data.text.split(/\s+/).filter(Boolean).length };
       },
     };
   }
   ```

   Правила:
   - Ошибка, которую должна увидеть модель (неверные аргументы, отказ внешней системы), — `ToolError` с кодом: она становится результатом вызова, activity не повторяется.
   - Любая другая ошибка — временный сбой: activity повторится по политике очереди.
   - Побочный эффект — только с `ctx.idempotencyKey` (`workflowId/toolCallId`): по нему внешняя система или сам инструмент отсекают повтор.
   - Отмена — через `ctx.signal`.
   - Крупный результат возвращать как есть: больше 64 КБ activity сама вынесет его в хранилище и отдаст модели ссылку с выжимкой.
   - Секреты брать через `SecretReader` в момент вызова и вырезать из результата и ошибок (`redactSecrets`).

2. **Очередь класса.** В `packages/contracts/src/tool-classes.ts`, таблица `REGISTRY_QUEUES`, указать очередь: `"text.stats": "docs"`. Очереди: `llm`, `mcp`, `web-fetch`, `docs`, `space`, `system`, `device`, `notify`, `sandbox`. Таблица — чистые данные пакета контрактов, её читают и workflow, и воркеры. Для инструментов, которым законно требуется больший таймаут, чем дефолт очереди (например `page.create` на очереди `system`), используется `TOOL_ACTIVITY_OVERRIDES` в `packages/workflows/src/agent/dispatch.ts`.

3. **Регистрация в воркере очереди.** В процессе воркера этой очереди добавить обработчик в `createToolActivities({ handlers: [..., textStatsTool()] })`.

4. **Реестр cortex.** Инструмент становится доступен агентам только после того, как в реестре инструментов cortex у него есть версия, класс очереди и класс риска (cortex, `tool-registry`). Низкоуровневые платформенные инструменты песочницы (`page.write_files@1`, `page.load_data@1`, `page.build@1`, `page.behave@1`, `page.check@1`, `page.review@1`, `page.snapshot@1`) помечаются `systemOnly: true` и выдаются исключительно системному агенту `page-builder`, а `page.create@1` и набор инструментов документов Word (`doc.create@1`, `doc.read@1`, `doc.edit@1`, очередь `docs`, `riskClass: "read"`, `approval: "never"`) автоподключаются ко всем клиентским запускам (кроме системного `page-builder`, фоновых/watch запусков и запрещённых пользователю инструментов). Для заглушки — строки в `toolRisk` и `systemOnlyTools` файла `packages/cortex-stub/fixtures/stub.json`.

5. **Спека агента** ссылается на инструмент: `{ "ref": "registry:text.stats@1" }`, при необходимости с `approval`.

6. **Тест** обработчика — рядом с ним, по образцу `web-fetch.test.ts`: имена тестов `tool-execution: <сценарий>`.

## Что делает платформа без участия инструмента

| Что | Где |
|---|---|
| Проверка, что инструмент разрешён токеном полномочий запуска | `executeTool` (`packages/activities/src/tools/execute.ts`) |
| Согласование по политике `approval` | Цикл агента |
| Таймауты, heartbeat, повторы | Параметры очереди (`QUEUE_ACTIVITY_OPTIONS`, `packages/workflows/src/agent/dispatch.ts`) |
| Вынос крупного результата в хранилище | `executeTool` |
| Пометка результата как недоверенного текста | Цикл агента |

## Встроенные инструменты документов Word (очередь `docs`)

Инструменты реализуются в `packages/activities/src/tools/builtin/doc-tools.ts` (визуальный QA — `doc-visual-qa.ts`) поверх общего ядра `@megabrain/docx-kit`, маршрутизируются на очередь `docs` (`tools-docs`) и регистрируются в `packages/worker/src/runtime.ts`:

| Инструмент | Очередь | Риск | Назначение |
|---|---|---|---|
| `doc.create@1` | `docs` | `read` | Валидирует `DocBlueprint` v1, выполняет структурные проверки, компилирует `.docx` (≤ 10 MiB, с `megabrain/blueprint.json`), запускает опциональный визуальный QA (`soffice` → `pdftoppm` 150 DPI до 8 стр. → VLM, мягкая деградация в `visualStatus: "skipped"`), сохраняет в `artifacts/{agent}/{run}/{slug}.docx` или `docs/{slug}.docx` и возвращает метаданные для `tool.finished.artifact.doc`. |
| `doc.read@1` | `docs` | `read` | Скачивает `.docx` через `POST /v1/files/download-url` (с проверкой грантов Space), разбирает через `@megabrain/docx-kit` и возвращает структуру блоков с устойчивыми `id`, `sha256`, `fidelity`, `warnings` и `untrusted: true`. |
| `doc.edit@1` | `docs` | `read` | Читает текущую версию `.docx`, сверяет `expectedSha256`, атомарно применяет `applyDocPatch`, компилирует новую версию, опционально запускает визуальный QA и записывает новую S3-версию через `POST /v1/files/write` (`encoding: "base64"`, `expectedSha256`) с проверкой прав записи Space (`owner`/`editor`, отказ `403` для `viewer`). |
