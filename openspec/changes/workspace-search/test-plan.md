# Test Plan

План проверки и приёмки change `workspace-search` в `megabrain-core`.

## Уровни тестов

| Уровень | Что проверяет | Инструменты и стенд | Когда запускается |
|---|---|---|---|
| Модульные (М) | Схемы `protocol.ts` (`search.query`, `search.results`, `SearchHit`, `search.context`, `search.context.result`) и `cortex.ts` (`InternalUserSpaces` с `slug`/`description`), `MemoryWorkspaceSearchStore`, генерация безопасных plain-text сниппетов и `titleHighlights`/`snippetHighlights` без HTML, `text-extract.ts` (UTF-8, HTML, PDF, DOCX, XLSX, лимит 256 KiB), индексация в `stream-sink.ts` | Vitest (`packages/contracts`, `packages/auth`, `packages/stream`, `packages/space`, `packages/activities`) без внешней инфраструктуры | Каждый коммит, PR, CI |
| Workflow и Replay (В) | Патч `patched("search-index-v1")` в `agentWorkflow`, индексация личных диалогов и реплик без `<attachments>`-разметки, 100% детерминированное воспроизведение сохранённых историй Temporal, работа `spaceThreadWorkflow` с тредами | Vitest + `@temporalio/testing` + `Worker.runReplayHistories` (`packages/workflows/src/replay.test.ts`, `packages/workflows/src/agent/`, `packages/workflows/src/space/`) | Каждый коммит, PR, CI |
| Интеграционные (И) | Миграция `004_workspace_search.sql` (PostgreSQL 17, `pg_trgm`, RLS `search_tenant` под ролью `megabrain_space`), двуязычное FTS+trigram ранжирование в `PostgresWorkspaceSearchStore`, хуки `Space` HTTP API (`.derived/{orig}.txt`, `{slug}.report.json`, удаление), `search-backfill.ts`, шлюз `ClientConnection` (`search.query`, `search.context`, сопоставление Spaces в памяти, сужение `spaceId`, инвалидация по `mb:space-revoked` включая `user.disabled`) | Vitest + PostgreSQL 17 / Redis / `@megabrain/cortex-stub` (`packages/space`, `packages/gateway`, `packages/worker`) | PR, CI, перед релизом |
| Сквозные стенда (С) | Полный цикл `dev-stack.ts` с реальным PostgreSQL 17, Redis, Temporal, MinIO/S3 и `megabrain-cortex` (или stub): миграция `004_workspace_search.sql`, бэкфилл, живой поиск чатов/тредов/файлов/пространств, переход через `search.context`, мгновенное исчезновение хитов после отзыва доступа | Локальный/тестовый стенд (`infra/stand` + `packages/worker/scripts/dev-stack.ts` + `megabrain-client` / WS-клиент) | Перед слиянием и релизом |

## Исполнители

- **Разработка и автотесты:** инженер-разработчик `megabrain-core` пишет и поддерживает модульные, workflow/replay и интеграционные тесты в рамках задач `tasks.md`.
- **Сквозная проверка и приёмка:** технический лид / владелец контура `megabrain-core` проверяет прохождение CI, ручные проверки на стенде и согласует архивацию change.

## Матрица трассировки

### workspace-search

| Требование | Сценариев | Уровень | Задачи |
|---|---:|---|---|
| Изолированный поисковый индекс и защита тенанта | 2 | М, И, С | 2.1, 3.1, 3.3, 5.2 |
| Серверное определение доступных пространств и мгновенный отзыв | 3 | И, С | 5.1, 5.2 |
| Потоковая индексация личных чатов и тредов пространств | 3 | М, В, И | 4.1, 4.2, 5.2 |
| Индексация файлов, артефактов и извлечение текста | 3 | М, И | 3.2, 3.3 |
| Двуязычное ранжирование и безопасные текстовые сниппеты | 2 | М, И | 2.1, 3.1 |
| Протокол глобального поиска `search.query` и поиск пространств | 2 | М, И, С | 1.2, 1.3, 5.2 |
| Загрузка окна контекста вокруг сообщения `search.context` | 2 | М, И, С | 1.2, 5.2 |
| Идемпотентный бэкфилл существующих данных | 1 | И, С | 3.4, 5.3 |

## Ручные проверки

| Сценарий | Почему не автотест | Как проверяется |
|---|---|---|
| Применение `004_workspace_search.sql` и `search-backfill.ts` на реальном стенде поверх накопленных данных | Требует проверки совместимости с существующей схемой БД стенда, ролью `megabrain_space` и реальными S3-объектами без пересоздания кластера | Запустить стенд `dev-stack.sh`, убедиться в успешном выполнении `004_workspace_search.sql`, выполнить бэкфилл, проверить отсутствие ошибок и дубликатов в `search_documents`, выполнить контрольный `search.query` |
| Субъективная оценка качества релевантности на смешанных RU/EN запросах и опечатках в живом стенде | Калибровка весов `title`/`body`, морфологии и триграмм на реальных формулировках пользователей требует экспертной оценки | Выполнить набор из 10–15 контрольных запросов (русская морфология, английские термины, префиксы, опечатка в 1 символ, код вида `INV-2026-042`) через WS-клиент и проверить порядок первых 5 результатов |

## Сквозные сценарии

| Сценарий | Приложения | Наблюдаемый результат |
|---|---|---|
| Поиск по личному архивному чату и переход к сообщению | `megabrain-core` (worker, gateway, Postgres), WS-клиент / `megabrain-client` | Пользователь находит реплику из предыдущего личного диалога по ключевому слову и по имени вложения, отправляет `search.context` и получает окно сообщений с точным `focusMessageId`, `hasOlder` и `hasNewer` |
| Поиск файла PDF/DOCX/XLSX и HTML-артефакта в общем Space | `megabrain-core` (space, gateway, Postgres, S3), `megabrain-cortex` (или stub) | После загрузки файла и сохранения артефакта `{slug}.html` + `{slug}.report.json` запрос `search.query` возвращает хит `kind: "file"` с `reportPath`, без `.derived/*` и без сырого HTML в `snippet`; после `DELETE /v1/files` хит немедленно исчезает |
| Мгновенный отзыв доступа к Space и блокировка пользователя | `megabrain-core` (worker `cortex-events`, gateway, Redis, Postgres), `megabrain-cortex` (или stub) | Сразу после события `space.member_removed`, `space.archived` или `user.disabled` кеш `mb:user-spaces:*` сброшен, а повторный `search.query` возвращает 0 результатов из отозванного пространства и 0 совпадений по самому пространству |

## Критерии приёмки

1. Все 18 сценариев из `specs/workspace-search/spec.md` покрыты автоматическими тестами (100% покрытие матрицы трассировки).
2. `pnpm build`, `pnpm lint` и `pnpm test` в `megabrain-core` проходят с кодом `0`, без пропущенных (`skip`) и упавших тестов.
3. Тест воспроизведения историй `packages/workflows/src/replay.test.ts` проходит на 100% без нарушений детерминизма.
4. Интеграционные тесты RLS подтверждают 0 утечек между тенантами и между личными пространствами пользователей под сервисной ролью `megabrain_space`, а тесты сниппетов подтверждают 0 сырых HTML-тегов в выдаче.
5. Обе ручные проверки на стенде выполнены и зафиксированы, все пункты `tasks.md` отмечены `[x]`.

## Данные и стенды

- **Модульные и workflow-тесты:** in-memory `MemoryWorkspaceSearchStore`, `FakeRuntime`, синтетические фикстуры PDF (`pdf-lib`), DOCX (`docx`), XLSX (`exceljs`), HTML с `<script>`/`<style>`/`<svg>` и парным `.report.json`, сохранённые Temporal-истории из `packages/workflows/test-histories/`.
- **Интеграционные тесты БД и шлюза:** локальный PostgreSQL 17 стенда (`127.0.0.1:15432/megabrain` с админ-ролью для миграций и ограниченной ролью `megabrain_space` для проверки `FORCE ROW LEVEL SECURITY`), Redis (`127.0.0.1:16379`), `@megabrain/cortex-stub` с активными и архивными пространствами (с `slug` и `description`).
- **Сквозной стенд:** `infra/stand` (PostgreSQL 17, Redis, Temporal, MinIO, Redpanda) + `packages/worker/scripts/dev-stack.ts`.
