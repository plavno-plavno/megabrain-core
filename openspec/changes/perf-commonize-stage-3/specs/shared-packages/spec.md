# Spec Delta

## Purpose

Определяет контракты публикации и синхронизации переиспользуемых пакетов `@megabrain/contracts 0.2.0` и `@megabrain/docx-kit 0.2.0`, общих утилит разбора таблиц и типов файлов, а также модульной декомпозиции внутренних подсистем `megabrain-core` (концепт 4, 15; аудит 2.1, 2.2).

## ADDED Requirements

### Requirement: Публикация единого пакета @megabrain/contracts 0.2.0 и синхронизация со смежными контурами
`@megabrain/contracts` версии `0.2.0` SHALL экспортировать единым источником правды все схемы Этапов 1–5, константы `SA_*`, `routeTool`, помощники скоупов/путей, кириллический слагификатор и форматтеры квот без Node-only зависимостей, а CI-воркфлоу и скрипт упаковки MUST собирать проверяемые `.tgz` для offline/Docker-сборок Cortex и Client (концепт 4, 15; аудит 2.1).

#### Scenario: Сборка и проверка экспортов @megabrain/contracts 0.2.0
- **WHEN** выполняется сборка и упаковка `@megabrain/contracts` (`0.2.0`) через `pnpm --filter @megabrain/contracts build` и скрипт синхронизации тарболов
- **THEN** тарбол содержит валидные ESM-модули и `.d.ts` для всех объявленных `exports`, включая схемы Этапов 1–5, `SA_*`, `routeTool`, помощники скоупов/путей, кириллический слагификатор и форматтеры квот
- **AND** в собранных файлах отсутствуют импорты `node:*`, несовместимые с браузерным/renderer-бандлером

#### Scenario: Согласованность тега релиза и локальной синхронизации тарболов
- **WHEN** запускается `.github/workflows/release-contracts.yml` для тега `contracts-v0.2.0` или локальный скрипт `scripts/pack-shared-packages.mjs`
- **THEN** проверяется совпадение версии `package.json` с тегом, прогоняются сборка и тесты пакета и создаётся воспроизводимый `.tgz` с детерминированным именем для установки в offline/Docker-средах

### Requirement: Публикация общего пакета @megabrain/docx-kit 0.2.0 и унификация file-types и табличного парсера
`@megabrain/docx-kit` `0.2.0` SHALL публиковаться чистым ESM с `release-docx-kit.yml`; табличный парсер CSV/TSV/XLSX SHALL экспортироваться общим модулем для Core и Client; `packages/space/src/file-types.ts` и `execFileBuffered` MUST заменить дубли `startsWithMagic`, `fileExtension` (исправив `.env`), `htmlToText`, извлечения PDF/DOCX и `defaultExecFile` (концепт контекстов 8; аудит 2.1, 2.2).

#### Scenario: Чистый ESM-пакет @megabrain/docx-kit 0.2.0 и общий табличный парсер
- **WHEN** собираются и тестируются `@megabrain/docx-kit` (`0.2.0`) и общий модуль табличного парсера (`@megabrain/contracts/tabular` или `@megabrain/tabular`)
- **THEN** общий вход `@megabrain/docx-kit` не содержит Node-only зависимостей, имеет workflow `.github/workflows/release-docx-kit.yml` и сохраняет полную совместимость `parseDocx`/`compileDocx`/`applyDocPatch`
- **AND** общий табличный парсер детерминированно разбирает CSV/TSV/XLSX с приведением типов ячеек и переиспользуется `@megabrain/space` без локального дублирования

#### Scenario: Единый file-types.ts исправляет баг расширения .env и дедуплицирует утилиты файлов
- **WHEN** `fileExtension`, `startsWithMagic`, `htmlToText`, `TEXT_EXTENSIONS`, `isBinaryMedia`, нормализация bbox и `execFileBuffered` вызываются из `block-extract`, `text-extract`, `tabular` и активностей документов/визуальной проверки
- **THEN** `fileExtension(".env")` и `fileExtension("dir/.env")` возвращают пустую строку `""` вместо `".env"`, а проверка magic bytes, HTML→text, извлечение PDF/DOCX и запуск подпроцессов используют единую реализацию без расхождений

#### Scenario: Отсутствие дублирующих копий утилит и констант в кодовой базе core
- **WHEN** проверяется кодовая база `packages/{space,activities,worker}` после унификации
- **THEN** в пакетах остаётся ровно 1 определение `startsWithMagic`, `fileExtension`, `htmlToText`, `TEXT_EXTENSIONS`, нормализации bbox и `execFileBuffered`, а все прежние потребители импортируют общий модуль

### Requirement: Модульная декомпозиция хранилища контекстов, транзакций PG и потокового LLM-фолбэка
`context-store.ts` SHALL быть разделён на `context-db.ts`, `context-scoring.ts`, `context-store-base.ts`, `context-store-pg.ts` и `context-store-memory.ts` без изменения публичного API; `pg-tx.ts`, `fallback-stream.ts` (с троттлингом heartbeat), `TtlSingleflightCache<T>`, `CortexClient`, `SpaceClient`, `startKafkaConsumer` и `indexWrittenFile` MUST устранить внутренние дубли (концепт 4, 5; аудит 2.2).

#### Scenario: Декомпозиция context-store.ts сохраняет публичный контракт и убирает внутренние дубли
- **WHEN** потребители импортируют `ContextDb`, `PostgresContextStore`, `InMemoryContextStore` и `buildEffectiveContextPlan` из `@megabrain/space`
- **THEN** все публичные типы, методы и поведение полностью сохраняются при распределении реализации по 5 модулям без циклических импортов
- **AND** логика `fallbackSearch`, RRF+rerank, `sourceMatchesGrant`, `queryDataset` и `createOrgContext` определена однократно в `context-scoring.ts` и `context-store-base.ts`

#### Scenario: Единая PG RLS-обёртка и мультимодельный fallback-stream с троттлингом heartbeat
- **WHEN** выполняются транзакции с RLS в `store`/`outbox`/`thread-state`/`workspace-search`/`search-backfill`/`context-db` или потоковый вызов с фолбэком моделей в `image-analyze`/`vision-ingest`/`doc-visual-qa`/`page-review`/`thread-summary`
- **THEN** все PG-хранилища используют `pg-tx.ts` с обязательным сбросом/настройкой `SET LOCAL`, а все 5 LLM-раннеров используют `fallback-stream.ts` и общий парсер fenced JSON
- **AND** `fallback-stream.ts` отправляет Temporal `heartbeat` с троттлингом (не чаще заданного интервала, например 2 с) вместо вызова на каждый токен

#### Scenario: Единые TtlSingleflightCache, CortexClient с таймаутами, SpaceClient и утилиты воркера
- **WHEN** `llm-resolver`, `embedding-client`, `reranker-client`, `runtime.ts` и файловые инструменты обращаются к Cortex, Space или Kafka
- **THEN** все 30-секундные кэши используют `TtlSingleflightCache<T>`, все запросы к Cortex идут через `CortexClient` с явным `AbortSignal.timeout` (включая `fetchConnection`), бинарные скачивания с лимитом байт идут через `SpaceClient`, а запуск Kafka-консьюмера и индексация записанных файлов используют единые `startKafkaConsumer` и `indexWrittenFile`
