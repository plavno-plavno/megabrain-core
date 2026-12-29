# Proposal

## Why

Аудит дублирования (аудит 2.1, 2.2) выявил системный источник регрессий и стоимости сопровождения по всей платформе: ~1 756 строк зеркалирования `@megabrain/contracts` в `megabrain-client` (прибитом к устаревшему `0.1.0`) и 25+ продублированных типов в `megabrain-cortex/admin`, форк `docx-kit` на 2 211 нетестовых строк с 35 пересекающимися экспортами, дублирование табличного парсера и 5 копий кириллического слагификатора, а внутри самого `megabrain-core` — монолит `context-store.ts` на 5 922 строки, 6 копий PG RLS-транзакций, 5 копий мультимодельного фолбэка `streamText` с нетроттленным `ctx.heartbeat()` на каждый токен, 5 копий `startsWithMagic`, 3 копии `fileExtension` с багом на `.env`, 4 копии TTL singleflight-кэша и 4 копии presigned-загрузки из Space. Этап 3 переводит общие контракты и ядро обработки документов на единые версионируемые пакеты `0.2.0` и декомпозирует внутренние подсистемы `megabrain-core`.

## What Changes

- **Единый пакет `@megabrain/contracts 0.2.0` и инфраструктура синхронизации (`shared-packages`):**
  - Поднять версию `@megabrain/contracts` до `0.2.0`, включив все схемы Этапов 1–5, константы Temporal Search Attributes (`SA_*`), `routeTool`, общие помощники скоупов/путей (`rawSpaceId` и валидаторы), единый кириллический слагификатор (`CYR_MAP`) и форматтеры сообщений квот.
  - Экспортировать общий табличный парсер CSV/TSV/XLSX с приведением типов ячеек через чистую подточку входа `@megabrain/contracts/tabular` (либо `@megabrain/tabular`) для переиспользования в `megabrain-core` и `megabrain-client`.
  - Обновить `.github/workflows/release-contracts.yml` и добавить локальный скрипт упаковки и синхронизации тарболов (`scripts/pack-shared-packages.mjs`) для offline/Docker-сборок в смежных репозиториях.
- **Единый пакет `@megabrain/docx-kit 0.2.0`, `file-types.ts` и `execFileBuffered` (`shared-packages`):**
  - Поднять `@megabrain/docx-kit` до `0.2.0` в формате чистого ESM (без Node-only зависимостей в общем входе), выровнять расхождения с клиентской копией (`parse.ts`, `compile.ts`, `schema.ts`, `themes.ts`) и добавить `.github/workflows/release-docx-kit.yml`.
  - Извлечь `packages/space/src/file-types.ts` (исправив баг расширения для dotfiles вроде `.env`) и `execFileBuffered`, дедуплицировав 5× `startsWithMagic`, 3× `fileExtension`, 3× `htmlToText`, 3× извлечение PDF/DOCX, 2× `TEXT_EXTENSIONS`/`isBinaryMedia`, 2× нормализацию bbox и 3× `defaultExecFile`.
- **Модульная декомпозиция внутренних подсистем `megabrain-core` (`shared-packages`):**
  - Разбить 5 922-строчный `packages/space/src/context-store.ts` на `context-db.ts`, `context-scoring.ts` (3× `fallbackSearch`, 2× RRF+rerank), `context-store-base.ts` (`queryDataset`, `createOrgContext`, 4× переиндексации датасетов, 4× матчинга грантов → `sourceMatchesGrant`), `context-store-pg.ts` и `context-store-memory.ts` с полным сохранением публичного API.
  - Извлечь `packages/space/src/pg-tx.ts` (6 копий PG RLS-обёрток) и `packages/activities/src/model/fallback-stream.ts` (5 копий мультимодельного фолбэка `streamText` + 4× парсер fenced JSON + троттлинг `ctx.heartbeat()`).
  - Извлечь `TtlSingleflightCache<T>` (4×), перенести 4 ad-hoc `fetch` Cortex из `worker/src/runtime.ts` в `CortexClient` с обязательными таймаутами (включая `fetchConnection`), вынести bounded binary download в `SpaceClient` (4× + 2× обёртки ошибок), а также унифицировать `startKafkaConsumer` (2×) и `indexWrittenFile` (2×).

## Что отложено на следующие этапы

- **Вынесение в смежные репозитории (Этап 3 в `megabrain-cortex` и `megabrain-client`):** переключение `megabrain-client/package.json` и `megabrain-cortex/admin/package.json` на тарболы/версии `@megabrain/contracts 0.2.0` и `@megabrain/docx-kit 0.2.0`, удаление ~1 756 строк зеркал `src/shared/*`, клиентского форка `src/shared/docx-kit/` (2 211 строк) и локальных копий `CYR_MAP`/табличного парсера выполняется в рамках изменений Этапа 3 соответствующих репозиториев сразу после выпуска пакетов `0.2.0` здесь.
- **Публикация в частный npm-реестр (Verdaccio/GitHub Packages):** остаётся опциональным шагом инфраструктуры; текущая схема с GitHub Releases и локальным скриптом `.tgz` полностью закрывает CI и offline/Docker-сборки без дополнительных сервисов.

## Capabilities

### New Capabilities

- `shared-packages`: единые версионируемые пакеты `@megabrain/contracts 0.2.0` и `@megabrain/docx-kit 0.2.0`, общий табличный парсер и утилиты типов файлов/запуска подпроцессов, а также модульная декомпозиция хранилища контекстов, PG-транзакций и потокового LLM-фолбэка в `megabrain-core`.

### Modified Capabilities

_(внешнее протокольное и функциональное поведение существующих возможностей не изменяется; требования к общим пакетам, контрактам сборки и внутренним инвариантам выделены в новую возможность `shared-packages`)_

## Impact

- Пакеты: `@megabrain/contracts`, `@megabrain/docx-kit`, `@megabrain/auth`, `@megabrain/space`, `@megabrain/activities`, `@megabrain/worker`, `@megabrain/gateway`, `.github/workflows/`, `scripts/`.
- Объём кода: удаление ~2 050+ дублирующих строк внутри `megabrain-core` и разблокировка удаления ~4 000+ дублирующих строк в `megabrain-client` и `megabrain-cortex`.
- Обратная совместимость: все публичные экспорты `@megabrain/space` и `@megabrain/activities` сохраняются через barrel-реэкспорты; минорный бамп `0.1.0 → 0.2.0` для `@megabrain/contracts` и `@megabrain/docx-kit` является аддитивным для совместимых потребителей и исправляет 6 расхождений схем.
- Temporal replay: выделение `fallback-stream.ts` и `TtlSingleflightCache<T>` происходит строго на уровне активностей и не меняет историю workflow.
