# Proposal

## Why

В `megabrain-core` пользователь работает одновременно с личными чатами (включая архив до 200 диалогов в `HarnessWorkflow`), общими пространствами (`Spaces`), тредами `SpaceThreadWorkflow`, загруженными документами (`inbox/`, `docs/`) и артефактами агентов (`artifacts/`, включая HTML-страницы `page-builder`), однако единого серверного поиска по этим сущностям нет. Найти конкретное сообщение в архивном личном диалоге, обсуждение в треде Space или текст внутри PDF/DOCX/XLSX/HTML-файла возможно только ручным перебором пространств, тредов и файлов; при этом поиск обязан строго соблюдать изоляцию тенанта (RLS), актуальный список активных пространств из `megabrain-cortex` с мгновенным отзывом прав и принцип двухконтурной приватности (нулевое хранение содержимого в Cortex и `mb.agent.events`).

## What Changes

- **Концепция (`docs/concept/megabrain2-concept.md`):**
  - Добавляется новый раздел **§11.10 «Глобальный поиск по чатам, пространствам и файлам»** (с сохранением §11.1–§11.9), фиксирующий область действия, модель безопасности, двуязычный полнотекстовый + триграммный индекс и протокол поиска.
- **Серверный индекс и хранилище PostgreSQL 17 (`packages/stream/`, `packages/space/`):**
  - SQL-миграция `packages/space/src/migrations/004_workspace_search.sql` включает расширение `pg_trgm` и создаёт таблицу `search_documents` в существующей БД `megabrain` с единым представлением личных диалогов (`conversation`, `personal_message`), тредов (`thread`, `thread_message`) и файлов/артефактов (`file`), хранимыми генерируемыми векторами `tsv_ru` (`russian`), `tsv_en` (`english`), `tsv_simple` (`simple`) с весами `A` (`title`) и `B` (`body`), GIN-индексами (FTS + `gin_trgm_ops`), btree-индексами выборки, `FORCE ROW LEVEL SECURITY` (`search_tenant` по `mb.tenant`) и правами для роли `megabrain_space`.
  - Вводится расширяемый интерфейс `WorkspaceSearchStore` (с in-memory реализацией для модульных тестов без БД) и PostgreSQL-реализация `PostgresWorkspaceSearchStore` в `packages/space/src/workspace-search.ts`, реализующая двуязычный FTS + триграммный поиск (префиксы, опечатки, кириллица/латиница, коды/ID), безопасные plain-text сниппеты (~160 символов без сырого HTML) с позициями подсветок (`titleHighlights`, `snippetHighlights`), ранжирование и фильтрацию по `allowedScopes`.
- **Извлечение текста, потоковая индексация и бэкфилл (`packages/space/`, `packages/workflows/`, `packages/activities/`, `packages/worker/`):**
  - Добавляется модуль `packages/space/src/text-extract.ts` (лимит 256 KiB plain text) для UTF-8 текстовых/кодовых форматов, HTML (очистка `<script|style|noscript|template|svg|iframe|head>` и связывание `{slug}.html` с `{slug}.report.json`), PDF (`unpdf`), DOCX (`mammoth`) и XLSX (`exceljs`) с приоритетом `.derived/{path}.txt` и серверным fallback для бинарных файлов, загруженных агентами.
  - В `packages/space/src/server.ts` индексация подключается в `POST /v1/files/write`, `POST /v1/uploads/:uploadId/confirm`, `POST /v1/artifacts`, `DELETE /v1/files` (мгновенное удаление из индекса) и `purgeExpiredInbox`; запись `.derived/{orig}.txt` обновляет документ `file:{orig}` и никогда не создаёт отдельную выдачу `.derived/*`.
  - Индексируются личные диалоги и сообщения `agentWorkflow` (вызовы новой активности или синхронизации в workflow защищены `patched("search-index-v1")` для 100% совместимости replay; разметка `<attachments>...</attachments>` очищается с сохранением имён вложенных файлов) и треды/сообщения `spaceThreadWorkflow` через `stream-sink` (с немедленным удалением строк треда при `threads.delete` / архивации).
  - Добавляется утилита бэкфилла `packages/space/src/search-backfill.ts` для первичной переиндексации существующих файлов/артефактов и транскриптов.
  - В `packages/worker/src/config.ts`, `runtime.ts`, `main.ts` и `packages/worker/scripts/dev-stack.ts` подключается `MB_SPACE_DB` для инициализации `PostgresThreadStateStore` и `PostgresWorkspaceSearchStore`.
- **Канонический протокол `megabrain.v1`, контракты Cortex и шлюз (`packages/contracts/`, `packages/auth/`, `packages/cortex-stub/`, `packages/gateway/`, `packages/stream/`):**
  - В `packages/contracts/src/protocol.ts` добавляются сообщения клиент → шлюз `search.query` и `search.context`, шлюз → клиент `search.results` (`totalByCategory`, `hits`, `hasMore`) и `search.context.result` (`focusMessageId`, `messages`, `hasOlder`, `hasNewer`), а также каноническая схема `SearchHit`.
  - В `packages/contracts/src/cortex.ts`, `packages/auth/src/cortex-client.ts` и `@megabrain/cortex-stub` список пространств пользователя `InternalUserSpaces` (`GET /internal/v1/users/{userId}/spaces`) расширяется опциональными полями `slug` и `description`.
  - В шлюзе (`packages/gateway/`) реализуются обработчики `search.query` и `search.context`: список доступных пространств вычисляется исключительно на сервере через Cortex (`status === 'active'`), кешируется в Redis с мгновенной инвалидацией по `mb:space-revoked` (включая `space.member_removed`, `space.archived` и `user.disabled`), а совпадения по самим пространствам (`title`, `slug`, `description`) вычисляются в памяти шлюза по свежему списку из Cortex.

### Что отложено на следующие этапы

- Семантический и векторный поиск (`pgvector`, коллекции `IngestWorkflow`, инструмент агента `space.search@1`, концепт 11.3, 15).
- Поиск по локальной файловой системе рабочей станции пользователя (локальные инструменты `fs.*` в Electron-клиенте, концепт 4.5).
- OCR по растровым изображениям и сканам без текстового слоя (PNG/JPEG/WebP, сканированные PDF — остаются за `image.analyze`).
- Поиск по архивным пространствам (`status === "archived"`).
- Вынос индекса в отдельный внешний поисковый кластер (Elasticsearch / OpenSearch / Meilisearch) — архитектура `WorkspaceSearchStore` позволяет подключить его или гибридный поиск на этапе 2+ без изменения протокола `megabrain.v1` и клиента.

## Capabilities

### New Capabilities

- `workspace-search`: серверный многоязычный (RU/EN + триграммы) глобальный поиск по личным чатам, активным пространствам, тредам, файлам и артефактам с RLS-изоляцией по тенанту, серверным контролем прав и мгновенным отзывом через Cortex/Redis, потоковой индексацией с извлечением текста, утилитой бэкфилла и протоколом `search.query` / `search.context` в шлюзе `megabrain.v1`.

### Modified Capabilities

<!-- В `openspec/specs/` репозитория `megabrain-core` нет активных спецификаций, требующих дельта-изменений; новое поведение полностью фиксируется в capability `workspace-search` без ломки существующих контрактов. -->

## Impact

- Затронутые пакеты:
  - `@megabrain/contracts` (`src/protocol.ts`, `src/cortex.ts`, тесты).
  - `@megabrain/auth` (`src/cortex-client.ts`, тесты).
  - `@megabrain/cortex-stub` (`src/config.ts`, `src/server.ts`).
  - `@megabrain/stream` (`src/workspace-search.ts`, `src/revocations.ts`, `src/index.ts`, тесты).
  - `@megabrain/space` (`package.json`, `src/migrations/004_workspace_search.sql`, `src/workspace-search.ts`, `src/text-extract.ts`, `src/search-backfill.ts`, `src/server.ts`, `src/index.ts`, тесты).
  - `@megabrain/workflows` (`src/agent/agent-workflow.ts`, `src/agent/types.ts`, `src/space/space-thread-workflow.ts`, replay-тесты и unit-тесты).
  - `@megabrain/activities` (`src/run/stream-sink.ts`, `src/run/activities.ts`, тесты).
  - `@megabrain/gateway` (`src/space-access.ts`, `src/connection.ts`, `src/server.ts`, `src/revocation-feed.ts`, тесты).
  - `@megabrain/worker` (`package.json`, `src/config.ts`, `src/runtime.ts`, `src/main.ts`, `src/cortex-events.ts`, `scripts/dev-stack.ts`).
  - Документация: `docs/concept/megabrain2-concept.md` (§11.10).
- Зависимости: в `@megabrain/space` добавляются `unpdf`, `mammoth`, `exceljs` (уже используются в `@megabrain/activities`); в `@megabrain/worker` пакет `@megabrain/space` переносится из `devDependencies` в `dependencies`.
- Обратная совместимость: новые сообщения протокола и поля `InternalUserSpaces` (`slug`, `description`) строго аддитивны; изменения в `agentWorkflow` защищены `patched("search-index-v1")` и не нарушают воспроизведение сохранённых историй Temporal (`replay.test.ts`); при отсутствии `MB_SPACE_DB` шлюз корректно возвращает код `unavailable` без деградации остальных функций.
