# Design

## Context

См. [proposal.md](./proposal.md) и аудит (`performance-and-duplication-audit.md`, разделы 2.1 и 2.2). К началу Этапа 3 критические узкие места производительности уже закрыты на Этапах 1–2, однако кодовая база `megabrain-core` и смежных репозиториев страдает от масштабного дублирования и монолитности:
1. **Межрепозиторные пакеты:**
   - `@megabrain/contracts` имеет версию `0.1.0`; смежные репозитории (`megabrain-client`, `megabrain-cortex/admin`) вынуждены поддерживать ~1 756 строк зеркал и 25+ локальных типов, а также 5 копий кириллического слагификатора `CYR_MAP` и 2 копии табличного парсера (`packages/space/src/tabular.ts` 596L vs `megabrain-client/src/main/tabular-preview.ts` 216L).
   - `@megabrain/docx-kit` (версия `0.1.0`, 2 997 LOC) не имеет CI-релиза и форкнут в `megabrain-client/src/shared/docx-kit/` (2 211 LOC, 35 пересекающихся экспортов с уже накопившимся дрейфом).
   - `SA_*` (Temporal Search Attributes) реэкспортируются из `activities/src/tools/system.ts` и дублируются по пакету вместо централизованного контракта; `formatQuotaExceededMessage` дублируется между пакетами.
2. **Внутренние дубли и монолиты `megabrain-core`:**
   - `packages/space/src/context-store.ts` вырос до **5 922 строк** и совмещает управление пулом/индексами (`ContextDb`), ранжирование (3× `fallbackSearch`, 2× RRF+rerank), общую доменную логику (`queryDataset`, `createOrgContext`, 4× переиндексация датасетов, 4× матчинг грантов), PostgreSQL-реализацию и InMemory-реализацию.
   - 6 копий PG RLS-транзакций (`store.ts`, `outbox.ts`, `thread-state.ts`, `workspace-search.ts`, `search-backfill.ts`, `context-store.ts`).
   - 5 копий мультимодельного фолбэк-раннера `streamText` (`image-analyze.ts`, `vision-ingest.ts`, `doc-visual-qa.ts`, `page-review.ts`, `thread-summary.ts`) + 4× парсер fenced JSON, причём часть копий шлёт `ctx.heartbeat()` на **каждый** токен.
   - 5× `startsWithMagic`, 3× `fileExtension` (с багом на `.env`, где `lastIndexOf('.') === 0` возвращает `".env"` как расширение!), 3× `htmlToText`, 3× PDF/DOCX-извлечение, 2× `TEXT_EXTENSIONS`/`isBinaryMedia`, 2× нормализация bbox, 3× `defaultExecFile`.
   - 4× 30-секундных singleflight TTL-кэшей (`llm-resolver.ts`, `embedding-client.ts`, `reranker-client.ts`, `worker/src/runtime.ts`), 4× ad-hoc `fetch` к Cortex в `worker/src/runtime.ts` (включая `fetchConnection` без таймаута), 4× bounded binary download из Space (`space.ts`, `context-query.ts`, `image-analyze.ts`, `page-tools.ts`), 2× обёртки HTTP-ошибок Space, 5× `rawSpaceId`, 2× `indexWrittenFile`, 2× `startKafkaConsumer`.

## Goals / Non-Goals

**Goals:**
- Выпустить готовые к потреблению `megabrain-cortex` и `megabrain-client` чистые ESM-пакеты `@megabrain/contracts 0.2.0` (включая подточку `./tabular`, `SA_*`, `routeTool`, scope/path helpers, кириллический слагификатор, форматтеры квот) и `@megabrain/docx-kit 0.2.0` с воспроизводимой сборкой `.tgz` (CI + локальный скрипт).
- Устранить все выявленные внутренние дубли в `megabrain-core` и разбить 5 922-строчный `context-store.ts` на 5 модулей без единого breaking change в публичных импортах и без циклических зависимостей.
- Исправить скрытые баги, обнаруженные в дублях: `.env` в `fileExtension`, отсутствие таймаута на `fetchConnection`, спам `ctx.heartbeat()` на каждый токен в мультимодельном фолбэке.

**Non-Goals:**
- Правка исходников `megabrain-cortex` и `megabrain-client` в рамках этого изменения (эти репозитории обновят зависимости на `0.2.0` и удалят локальные зеркала в своих изменениях Этапа 3).
- Смена поведения SQL-запросов, алгоритма RRF или истории Temporal workflow (чисто структурная декомпозиция и унификация).

## Decisions

### 1. Пакет `@megabrain/contracts 0.2.0` и размещение общего табличного парсера
- **Решение:**
  - Поднять `packages/contracts/package.json` до `"version": "0.2.0"`.
  - Добавить/выровнять чистые модули без `node:*` импортов:
    - `src/search-attributes.ts`: `SA_TENANT`, `SA_OWNER`, `SA_KIND`, `SA_AGENT`, `SA_SPACE`, `SA_STATUS` (реэкспорт из `@megabrain/contracts` и обратная совместимость реэкспорта из `@megabrain/activities`).
    - `src/slug.ts`: единый `slugifyCyrillic(input, opts?)` с канонической таблицей `CYR_MAP`, используемой в `core`, `cortex` и `client`.
    - `src/paths.ts`: общие валидаторы и помощники путей/скоупов (`rawSpaceId`, `toSpaceId`, `isDerivedPath`, `isIndexableFilePath`, `isPreviewablePath`, безопасная проверка сегментов).
    - `src/quotas.ts`: добавить `formatQuotaExceededMessage(detail)` (устранив 2 копии в `core`).
    - `src/tabular.ts` и export subpath `"./tabular"` (отдельный subpath, чтобы `exceljs` оставался опциональной peer/отдельной зависимостью либо парсер CSV/TSV + cell coercion был 100% browser-safe, а XLSX-обёртка принимала инъекцию или `exceljs` только в `./tabular-xlsx` / опциональном peer-импорте).
  - Обновить `.github/workflows/release-contracts.yml` (проверка экспортируемых подточек входа, отсутствие `node:*` в `dist/`) и создать `scripts/pack-shared-packages.mjs` (собирает `megabrain-contracts-0.2.0.tgz` и `megabrain-docx-kit-0.2.0.tgz` в целевую директорию и проверяет `npm pack --dry-run`/экспорты).
- **Альтернативы:**
  1. Создать отдельный 15-й пакет `@megabrain/tabular` — допустимо, но добавляет третий `.tgz` артефакт и третий release-workflow для 250–400 строк парсера; subpath `@megabrain/contracts/tabular` (с чистым CSV/TSV + cell coercion без тяжёлых зависимостей и общей сигнатурой для XLSX-адаптера) минимизирует накладные расходы релизов и полностью устраняет расхождение между `core` и `client`.

### 2. Пакет `@megabrain/docx-kit 0.2.0` и CI-релиз
- **Решение:**
  - Проверить все файлы `packages/docx-kit/src/*` на отсутствие Node-only API (`node:fs`, `node:path`, `Buffer` там, где нужен `Uint8Array` в браузере/Electron renderer); сохранить зависимости `docx`, `fast-xml-parser`, `jszip`, `zod` (все совместимы с ESM и Web/Electron).
  - Сверить и включить совместимые улучшения из клиентской копии (`parse.ts`, `compile.ts`, `schema.ts`, `themes.ts`), поднять версию до `0.2.0`, создать `.github/workflows/release-docx-kit.yml` по шаблону `release-contracts.yml` (тег `docx-kit-v0.2.0`) и добавить `packages/docx-kit/README.md`.
- **Альтернативы:**
  1. Оставить две копии и синхронизировать скриптом копирования — отклонено: именно это привело к 35 расходящимся экспортам.

### 3. `packages/space/src/file-types.ts` и `execFileBuffered`
- **Решение:**
  - Создать `packages/space/src/file-types.ts` с едиными реализациями:
    - `PDF_MAGIC`, `ZIP_MAGIC`, `PNG_MAGIC`, `JPEG_MAGIC`, `WEBP_MAGIC`, `GIF_MAGIC`, `startsWithMagic(bytes, magic)`.
    - `fileExtension(path)`: брать `base = path.slice(Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\")) + 1)`; если `dot <= 0` (нет точки ИЛИ файл начинается с точки без второго расширения, например `.env`, `.gitignore`), возвращать `""`, иначе `base.slice(dot).toLowerCase()`! Это исправляет баг `.env`.
    - `TEXT_EXTENSIONS`, `isBinaryMedia(mediaType)`, `normalizeBbox(bbox)`.
    - Единый `htmlToText` (переиспользуемый `text-extract.ts`, `block-extract.ts` и `activities/src/tools/builtin/web-fetch.ts` через импорт из `@megabrain/space` или `@megabrain/contracts/text`).
    - Выделить общие загрузчики извлечения текста/блоков из PDF и DOCX для `text-extract.ts` и `block-extract.ts`.
  - Создать `execFileBuffered` (единый запуск `child_process.execFile` с `maxBuffer`, таймаутом, корректной обработкой `ETIMEDOUT`/`ENOENT` и сбором `stdout`/`stderr`) и заменить 3 копии `defaultExecFile` (`vision-ingest.ts`, `doc-visual-qa.ts`, `tabular-query.ts`).
- **Альтернативы:**
  1. Поместить `execFileBuffered` в `@megabrain/contracts` — отклонено: `@megabrain/contracts` обязан оставаться без `node:child_process`, поэтому `execFileBuffered` живёт в серверном пакете (`@megabrain/space` или `@megabrain/activities`).

### 4. Декомпозиция `context-store.ts` на 5 модулей и выделение `pg-tx.ts`
- **Решение:**
  - Создать `packages/space/src/pg-tx.ts` с `runInRlsTx(pool, settings: Record<string, string>, fn, opts?: { readOnly?: boolean; statementTimeoutMs?: number })` — единая реализация `BEGIN` / `SET LOCAL` (через параметризованный `set_config($1, $2, true)`) / `COMMIT` / `ROLLBACK` / `release()` для `store.ts`, `outbox.ts`, `thread-state.ts`, `workspace-search.ts`, `search-backfill.ts` и `context-db.ts`.
  - Разделить `packages/space/src/context-store.ts` (5 922 строки) на 5 модулей с однонаправленным графом зависимостей (0 циклов):
    1. `context-db.ts`: `ContextDb`, пулы `writePool`/`readPool`, `asTenant` (через `pg-tx.ts`), `ensureGenerationIndex` (мемоизированный из Этапа 1), `dropGenerationIndex`, `resolveIndexProfile`.
    2. `context-scoring.ts`: чистые функции ранжирования — RRF + веса уровней + курация (`+0.20`/`-0.30`) + опциональный `rerankCandidates`, единый `fallbackSearch` (заменяет 3 копии), скоринг `scoreDbCatalogEntry`, `buildEffectiveContextPlan`.
    3. `context-store-base.ts`: интерфейсы `ContextStore`, типы входов/выходов, общая доменная логика (единый `sourceMatchesGrant` вместо 4 копий, общие `queryDataset`, `createOrgContext`, помощник переиндексации схемы датасета вместо 4 копий).
    4. `context-store-pg.ts`: `PostgresContextStore` (использует `context-db.ts`, `context-scoring.ts`, `context-store-base.ts`).
    5. `context-store-memory.ts`: `InMemoryContextStore` (использует `context-scoring.ts`, `context-store-base.ts`).
    - `context-store.ts` становится тонким barrel-реэкспортом (≤ 60 строк), полностью сохраняя совместимость всех импортов в `@megabrain/space`, `@megabrain/worker` и тестах.
- **Альтернативы:**
  1. Вынести `context-store` в отдельный пакет `@megabrain/context` — отклонено: добавит лишнюю сборку/конфигурацию пакетов и циклические связи с `tabular.ts`/`store.ts`; 5 модулей внутри `@megabrain/space` решают проблему читаемости и дублирования без изменения топологии workspace.

### 5. `fallback-stream.ts`, `TtlSingleflightCache<T>`, `CortexClient`, `SpaceClient` и утилиты воркера
- **Решение:**
  - `packages/activities/src/model/fallback-stream.ts`: обобщённый `runFallbackStreamText({ resolveModels, buildRequest, reportUsage?, onHeartbeat?, heartbeatIntervalMs = 2000 })` + единый `parseFencedJson<T>(raw, schema?)` (заменяет 4 копии). Отправка `heartbeat` троттлится по `Date.now() - lastHeartbeatAt >= heartbeatIntervalMs` (устраняет спам Temporal на каждый токен!). Перевести все 5 потребителей: `image-analyze.ts`, `vision-ingest.ts`, `doc-visual-qa.ts`, `page-review.ts`, `thread-summary.ts`.
  - `TtlSingleflightCache<T>` (в `@megabrain/auth` или `@megabrain/activities`, переиспользуемый в `worker`): универсальный класс с `get()`, `invalidate()`, `ttlMs`, `staleWhileError`, дедупликацией параллельных `inFlight` промисов. Заменить 4 ручные реализации в `llm-resolver.ts`, `embedding-client.ts`, `reranker-client.ts` и `worker/src/runtime.ts` (а также кэши Этапа 2).
  - `packages/auth/src/cortex-client.ts`: перенести 4 ad-hoc `fetch` из `worker/src/runtime.ts` (`fetchConnection`, `fetchLlmConnections`, `fetchAgent`, и др.) в методы `CortexClient` с общим `AbortSignal.timeout(this.timeoutMs)` (исправляя отсутствие таймаута на `fetchConnection`).
  - `packages/activities/src/tools/builtin/space.ts` (`SpaceClient`): добавить единый `downloadBounded(runId, path, maxBytes, opts?)` и единую обёртку ошибок Space HTTP (заменив 4 копии presigned bounded binary fetch в `space.ts`, `context-query.ts`, `image-analyze.ts`, `page-tools.ts` и 2 копии обработки ошибок).
  - В `packages/worker/src/`: выделить общий `startKafkaConsumer` (заменив 2 копии запуска KafkaJS-консьюмера с ретраями и graceful shutdown) и в `packages/space/src/server.ts` выделить `indexWrittenFile` (заменив 2 копии пост-записной индексации в `/files/write` и `/artifacts`).
- **Альтернативы:**
  1. Подключить стороннюю библиотеку кэширования (`lru-cache`) ради `TtlSingleflightCache<T>` — отклонено: для 1–50 ключей простой 40-строчный `TtlSingleflightCache<T>` без внешних зависимостей даёт точную семантику `staleWhileError` и нулевой вес бандла.

## Risks / Trade-offs

- **[Риск] Случайная поломка импортов или циклические зависимости при разбиении `context-store.ts`** → Митигация: строгая 3-уровневая иерархия (`context-db` / `context-scoring` → `context-store-base` → `context-store-pg` / `context-store-memory` → barrel `context-store.ts`), проверка `pnpm build` и автоматическая проверка отсутствия циклов импортов.
- **[Риск] Попадание Node-only модулей (`node:crypto`, `Buffer`) в браузерные входы `@megabrain/contracts 0.2.0` или `@megabrain/docx-kit 0.2.0`** → Митигация: автоматический тест-инвариант в `scripts/pack-shared-packages.mjs` и unit-тест проверяют `dist/*.js` на отсутствие `node:` импортов в browser-safe точках входа.
- **[Риск] Потеря специфичных параметров `streamText` при унификации 5 фолбэк-раннеров в `fallback-stream.ts`** → Митигация: `buildRequest(target)` принимает полный контекст модели и возвращает стандартный объект параметров `streamText`, позволяя каждому потребителю сохранять свои `messages`, `maxOutputTokens`, `temperature` и формат отчёта usage.
- **[Риск] Изменение поведения для скрытых файлов с расширением вроде `.env.local` при исправлении `fileExtension`** → Митигация: правило `dot <= 0` возвращает `""` для `.env`, `.gitignore`, но корректно возвращает `".local"` для `.env.local` (если нужно — покрыто явными unit-тестами для `.env`, `dir/.env`, `.env.local`, `report.PDF`, `noext`).

## Migration Plan

1. Сначала выпустить и провалидировать внутри `megabrain-core` все модульные рефакторинги и пакеты `@megabrain/contracts 0.2.0` и `@megabrain/docx-kit 0.2.0`.
2. Выполнить `scripts/pack-shared-packages.mjs` для проверки сборки `.tgz`, экспортов и отсутствия Node-only зависимостей, а при релизе поставить теги `contracts-v0.2.0` и `docx-kit-v0.2.0` (активирующие GitHub Actions `release-contracts.yml` и `release-docx-kit.yml`).
3. После публикации `0.2.0` смежные репозитории (`megabrain-cortex`, `megabrain-client`) переключаются на новые пакеты на своём Этапе 3.
4. Откат: версии `0.1.0` остаются неизменными в GitHub Releases; внутренний рефакторинг `megabrain-core` не меняет схемы БД и историю Temporal, поэтому откатывается стандартным откатом коммита/образа.
