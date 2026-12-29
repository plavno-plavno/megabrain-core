# Test Plan

## Уровни тестов

| Уровень | Что проверяет | Инструменты и стенд | Когда запускается |
|---|---|---|---|
| **Unit** | Экспорты `@megabrain/contracts 0.2.0` (`SA_*`, `routeTool`, `slugifyCyrillic`, `paths`, `formatQuotaExceededMessage`, `./tabular` CSV/TSV/XLSX coercion), чистый ESM `@megabrain/docx-kit 0.2.0` (`parseDocx`, `compileDocx`, `applyDocPatch`, `themes`), `file-types.ts` (`.env`, magic bytes, `htmlToText`, `TEXT_EXTENSIONS`, bbox), `execFileBuffered`, `context-scoring.ts`, `context-store-base.ts` (`sourceMatchesGrant`), `pg-tx.ts` (RLS `set_config` + `ROLLBACK`), `fallback-stream.ts` (троттлинг `heartbeat`, фолбэк моделей, `parseFencedJson`), `TtlSingleflightCache<T>` (TTL, singleflight, `invalidate`, `staleWhileError`), `CortexClient` таймауты, `SpaceClient.downloadBounded`, `startKafkaConsumer` | Vitest (`pnpm test`), без Docker | На каждый коммит / PR |
| **Package & Packaging Verification** | Отсутствие `node:*` импортов в browser-safe бандлах `@megabrain/contracts 0.2.0` и `@megabrain/docx-kit 0.2.0`, валидность `exports`/`types` в собранных `.tgz`, проверка скрипта `scripts/pack-shared-packages.mjs`, отсутствие циклических импортов в `packages/space/src/context-*.ts` | `pnpm build`, `node scripts/pack-shared-packages.mjs --check`, smoke-import распакованного `.tgz` | На каждый PR и перед релизом тега |
| **HTTP / Store / Workflow Integration** | Полная регрессия `PostgresContextStore` и `InMemoryContextStore` после декомпозиции, Space HTTP-сервер (`indexWrittenFile`), `replay.test.ts`, `cortex-events.test.ts`, `docx-flow.int.test.ts`, `space.int.test.ts` | Vitest + PostgreSQL (`MB_TEST_PG_URL` при наличии) | На каждый PR |
| **Build & Lint** | Строгая компиляция TypeScript во всех пакетах workspace и ESLint без предупреждений | `pnpm build`, `eslint` | Перед завершением этапа |

## Исполнители

- Автоматические тесты, проверка тарболов и регрессия выполняются исполнителем этапа локально и в CI.
- Приёмка этапа выполняется после прохождения матрицы трассировки, валидации `.tgz` артефактов `0.2.0` и подтверждения нулевых регрессий.

## Матрица трассировки

### `shared-packages`

| Требование | Сценариев | Уровень | Задачи |
|---|---|---|---|
| Публикация единого пакета @megabrain/contracts 0.2.0 и синхронизация со смежными контурами | 2 | Unit + Packaging Verification | 1.1, 1.2 |
| Публикация общего пакета @megabrain/docx-kit 0.2.0 и унификация file-types и табличного парсера | 3 | Unit + Packaging Verification + Static Check | 1.1, 2.1, 2.2 |
| Модульная декомпозиция хранилища контекстов, транзакций PG и потокового LLM-фолбэка | 3 | Unit + Store/HTTP/Workflow Integration | 3.1, 3.2, 3.3 |

## Ручные проверки

| Сценарий | Почему не автотест | Как проверяется |
|---|---|---|
| Релизные GitHub Actions (`release-contracts.yml`, `release-docx-kit.yml`) по тегам `contracts-v0.2.0` / `docx-kit-v0.2.0` | Создание GitHub Release требует запушенного тега и `GH_TOKEN` на GitHub-раннере | Локальная проверка логики тегов и упаковки через `scripts/pack-shared-packages.mjs --check` + валидация YAML-синтаксиса workflow |
| Пробная установка собранных `.tgz` в `megabrain-client` и `megabrain-cortex/admin` | Межрепозиторный импорт выполняется в рамках Этапа 3 соседних репозиториев | Локальный dry-run установки `.tgz` во временный ESM-проект с проверкой `tsc --noEmit` |

## Сквозные сценарии

| Сценарий | Приложения | Наблюдаемый результат |
|---|---|---|
| Упаковка `@megabrain/contracts 0.2.0` и `@megabrain/docx-kit 0.2.0` и импорт во внешнем ESM-потребителе без Node-полифилов | Core → (Cortex Admin / Client consumer) | Все схемы Этапов 1–5, `./tabular`, `SA_*`, `slugifyCyrillic` и `parseDocx`/`compileDocx` импортируются и проходят строгую проверку TypeScript без `node:*` ошибок |
| Ингест PDF/DOCX/изображений + `doc.visual_qa` + `thread-summary` с отказом первой модели | Core (Space + Activities + Worker) | `file-types.ts` и `execFileBuffered` извлекают содержимое; `fallback-stream.ts` переключается на резервную модель, шлёт троттленный `heartbeat` и парсит JSON; `PostgresContextStore` (после декомпозиции) сохраняет и ищет чанки без регрессий |
| Параллельный всплеск обращений к Cortex (`llm-resolver`, `embedding`, `reranker`, `departments`) | Core (Auth + Activities + Worker) | `TtlSingleflightCache<T>` схлопывает параллельные вызовы в 1 HTTP-запрос через `CortexClient` с гарантированным таймаутом |

## Критерии приёмки

- `pnpm build` и `eslint` по всем затронутым пакетам завершаются с кодом `0` и `0` предупреждений.
- 100% unit-, integration- и `replay.test.ts` тестов проходят без регрессий; 3/3 требования (8/8 сценариев) покрыты в матрице трассировки.
- В собранных browser-safe точках входа `@megabrain/contracts 0.2.0` и `@megabrain/docx-kit 0.2.0` зафиксировано `0` импортов `node:*`.
- `packages/space/src/context-store.ts` сокращён с `5 922` строк до тонкого barrel-файла (`<= 100` строк), при `0` циклических зависимостях между `context-{db,scoring,store-base,store-pg,store-memory}.ts`.
- Число определений `startsWithMagic`, `fileExtension`, `htmlToText`, `defaultExecFile` и `fallback-stream` раннеров по `packages/{space,activities,worker}/src` сведено к ровно `1` канонической реализации каждого; `fileExtension(".env") === ""`.
- В тесте `fallback-stream.ts` на потоке из `50` токенов за `200 мс` при `heartbeatIntervalMs = 2000` выполняется `<= 2` вызова `heartbeat` (вместо `50`).
- `scripts/pack-shared-packages.mjs --check` успешно собирает и валидирует оба тарбола `megabrain-contracts-0.2.0.tgz` и `megabrain-docx-kit-0.2.0.tgz`.

## Данные и стенды

- Локальные Vitest-фикстуры для парсинга CSV/TSV/XLSX, `.docx`, `.env`/magic-bytes, мок-моделей `streamText`, мок-HTTP Cortex/Space и `InMemoryContextStore` / `PostgresContextStore`.
- Временный каталог упаковки тарболов (например, `tmp/` в тесте, очищаемый после прогона) для smoke-проверки импорта `.tgz`.
