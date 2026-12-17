# Test Plan

## Уровни тестов

| Уровень | Что проверяет | Инструменты и стенд | Когда запускается |
|---|---|---|---|
| Контрактные и модульные (unit) | Zod-схемы `named-contexts` и WS-протокола `contexts.*`, `routeTool` для `context.save@1`/`context.share@1`, логику `InMemoryContextStore` (`live`/`snapshot`, вложенность и защита от циклов, сохранение pinned-версий, `contextIds`, веса и `containsSharedContext`), `planApproval` (`context.share@1` всегда `ask`), `contextTools` и Gateway `contexts.*` | Vitest (`pnpm test`), без внешних сервисов | Каждый коммит / CI |
| Интеграционные (HTTP Space + Gateway) | Роуты `/v1/contexts/*`, `/v1/context/{search,read,list,blocks}` с проверкой ролей (`owner`/`editor`/`viewer`), запретом подмены `ref_scope`, `live`/`snapshot`, мгновенным отзывом, `mb:space-revoked` и проверкой членства в целевом Space в Gateway | Vitest + Fastify `inject` + `InMemoryContextStore` / mock `SpaceFiles` | Каждый коммит / CI |
| Интеграционные БД (PostgreSQL 17 + pgvector) | Применение `002_named_contexts.sql`, `FORCE RLS` по `mb.tenant`, `WITH RECURSIVE` вложенных контекстов, сохранение `is_current = false` чанков для снимков, Single-DB и Split-DB режимы | Vitest `context-store.int.test.ts` + PG 17 + pgvector | CI / локальный Docker PG 17 |
| Temporal replay | Детерминированный replay историй `agentWorkflow` до и после этапа 3 | Vitest + `@temporalio/testing` (`replay.test.ts`, `context-ambient.test.ts`) | Каждый коммит / CI |

## Исполнители

- Разработка и автотесты: агент / разработчик `megabrain-core`.
- Приёмка: владелец проекта по результатам CI (сборка `pnpm build`, линт, unit + integration + replay тесты).

## Матрица трассировки

### named-contexts

| Требование | Сценариев | Уровень | Задачи |
|---|---|---|---|
| Изолированная схема именованных контекстов в `mb_context` без дублирования векторов | 2 | Модульные + Интеграционные БД | 1.1, 2.1, 2.2, 6.1 |
| Управление составом именованного контекста с проверкой владения и защитой от циклов | 3 | Модульные + Интеграционные HTTP | 2.2, 3.1, 6.1 |
| Шаринг именованных контекстов в режимах `live` и `snapshot` и мгновенный отзыв | 4 | Модульные + Интеграционные HTTP + БД | 2.2, 2.3, 3.1, 6.1 |
| Space HTTP API `/v1/contexts/*` и Gateway WS-протокол `contexts.*` | 2 | Интеграционные HTTP + Gateway | 1.2, 3.1, 5.1, 5.2 |

### context-retrieval

| Требование | Сценариев | Уровень | Задачи |
|---|---|---|---|
| Разрешение расшаренных `live`/`snapshot` контекстов и фильтр `contextIds` в `EffectiveContextPlan` | 3 | Модульные + Интеграционные HTTP + БД | 2.3, 3.2, 6.1 |
| Платформенные инструменты `context.save@1` и `context.share@1` с принудительным `approval: always` для шаринга | 2 | Модульные + Temporal replay | 1.1, 4.1, 4.2, 6.2 |

## Ручные проверки

| Сценарий | Почему не автотест | Как проверяется |
|---|---|---|
| Совместный прогон Single-DB и Split-DB (`MB_CONTEXT_DB`) на живом локальном Docker-стенде | Требует запущенного Docker-контейнера PostgreSQL 17 + pgvector | Запуск `context-store.int.test.ts` при поднятом стенде `infra/docker-compose.yml` |

## Сквозные сценарии

| Сценарий | Приложения | Наблюдаемый результат |
|---|---|---|
| Сборка именованного контекста в Space A и шаринг `snapshot` в Space B | `megabrain-core` + `megabrain-cortex` + `megabrain-client` | В Space B `<ContextBar>` показывает «… · снимок от DD.MM», агент находит и цитирует версию `v1` после обновления файла до `v2` в Space A, клик по цитате открывает 60%-сплит превью; после отзыва шаринга поиск и превью в Space B немедленно перестают видеть источник |
| Вызов `context.share@1` агентом | `megabrain-core` + `megabrain-cortex` + `megabrain-client` | Токен полномочий содержит `approval: "always"`, `planApproval` ставит ход на паузу (`ask`), окно `/approval` запрашивает явное подтверждение пользователя |

## Критерии приёмки

- 100% сценариев из `specs/named-contexts/spec.md` и `specs/context-retrieval/spec.md` покрыты автотестами.
- `pnpm build` проходит без ошибок во всех пакетах workspace.
- `eslint` по изменённым пакетам (`packages/contracts`, `packages/space`, `packages/activities`, `packages/workflows`, `packages/gateway`) завершается с 0 ошибок.
- Все unit-, HTTP- и Temporal replay-тесты (`pnpm test`) проходят на 100% без регрессий; `context-store.int.test.ts` компилируется и проходит при доступной PG 17.

## Данные и стенды

- Фикстуры: синтетические документы `docs/offer.pdf` (`v1`/`v2`), `docs/addendum.pdf`, `docs/secret-draft.pdf`, `personal:user:42`, два Space (`spc_a`, `spc_b`) с ролями `owner`/`editor`/`viewer` и симулируемый `isSpaceAccessRevoked`.
- Стенды: in-memory (`InMemoryContextStore`, Fastify `inject`, моки `SpaceFiles`/`SpaceClient`) и PostgreSQL 17 + `pgvector 0.8+` (для `context-store.int.test.ts`).
