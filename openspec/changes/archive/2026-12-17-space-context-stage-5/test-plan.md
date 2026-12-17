# Test Plan

## Уровни тестов

| Уровень | Что проверяет | Инструменты и стенд | Когда запускается |
|---|---|---|---|
| **Unit** | Контракты Zod (`context.ts`, `cortex.ts`, `space.ts`), `toSpaceId`/`ObjectStore.key`, ранжирование `verified` (+0.20) / `expires_at` (-0.30), фильтрация `confidential` при `has_external_tools`, `RerankerClient` (парсинг Cohere/Jina/Voyage/TEI, таймаут, фолбэк), `pgvectorscale` fallback-логика, `formatAmbientSnippetsBlock` и `buildCitationsFromAnswer`, защита `contexts.share` на `department` | Vitest (`pnpm test`), без Docker | На каждый коммит / PR |
| **HTTP / Store Integration** | Миграция `004_curation_and_policies.sql` (Single-DB и Split-DB + `megabrain_context_ro` + `FORCE RLS`), metadata-only Governance API (`/v1/internal/contexts/:tenant*`, `/v1/internal/context-sources/:tenant`), `POST /v1/context/blocks` для `dept:*`/`company:*`, сохранение `verified` при переиндексации, `listActiveContexts` с названиями департаментов, реранкер + `retrieval_log` | Vitest + `InMemoryContextStore` + `PostgresContextStore` (`context-store.test.ts`, `context-server.test.ts`, `context-store.int.test.ts`) | На каждый PR и при запущенном PG |
| **Workflow & Replay** | `agentWorkflow` с `verified`/`expired`/`confidential` чанками и детерминированный `replay.test.ts`; `cortex-events.test.ts` на `llm.reranker_model_changed`, `policy.context_updated`, `user.department_changed` | Vitest (`@megabrain/workflows`, `@megabrain/worker`) | На каждый PR |
| **Build & Lint** | Строгая компиляция TypeScript и ESLint без предупреждений | `pnpm build`, `eslint` | Перед завершением этапа |

## Исполнители

- Автоматические прогоны выполняются разработчиком/агентом через `pnpm build`, `eslint`, `vitest run`.

## Матрица трассировки

### `org-context-governance`

| Требование | Сценариев | Уровень | Задачи |
|---|---|---|---|
| Изолированное хранение и доступ к org-скоупам `dept:{id}` и `company:{tenant}` | 2 | Unit + HTTP Integration | 1.1, 2.1, 2.2, 3.1 |
| Курация метаданных (`verified`, `expires_at`, `sensitivity`, `rules`) с сохранением при переиндексации | 2 | HTTP + Store Integration | 2.1, 2.2, 3.2 |
| Строгая двухконтурная приватность служебного Governance API | 1 | HTTP Integration | 3.2 |

### `context-storage`

| Требование | Сценариев | Уровень | Задачи |
|---|---|---|---|
| Миграция `004_curation_and_policies.sql` для `sensitivity`, `expires_at` и роли `megabrain_context_ro` | 2 | Unit + PG Integration | 2.1, 5.1 |
| Опциональный профиль индекса `pgvectorscale` (`StreamingDiskANN`) и compose-профили масштабирования | 2 | Unit + Compose Check | 5.1, 5.2 |

### `context-retrieval`

| Требование | Сценариев | Уровень | Задачи |
|---|---|---|---|
| Приоритет активного `Verified` (+0.20) и штраф за просроченный `expires_at` (-0.30) | 2 | Unit + Store + Workflow | 2.2, 4.2 |
| Фильтрация `sensitivity = 'confidential'` по `TenantPolicy.context_policy` и наличию `external` инструментов | 2 | Unit + HTTP + Gateway | 1.1, 2.2, 3.1, 4.3 |
| Опциональный реранкер (`llm.reranker_model`) поверх топ-25 кандидатов RRF | 2 | Unit + HTTP + Worker | 1.1, 4.1, 4.2 |

## Ручные проверки

| Сценарий | Почему не автотест | Как проверяется |
|---|---|---|
| Поднятие `compose.yaml` с профилем `context-db-scale` (`pgvectorscale`) | Требует загрузки внешнего Docker-образа с `vectorscale` | Проверка валидности YAML (`docker compose config`) и unit-тест DDL/фолбэка `ensureGenerationIndex` |

## Сквозные сценарии

| Сценарий | Приложения | Наблюдаемый результат |
|---|---|---|
| Куратор публикует регламент Компании (`Verified`), сотрудник задаёт вопрос в Space | Cortex → Core → Client | Регламент Компании побеждает локальный черновик (+0.20), ответ содержит `citations[].verified = true`, клик открывает 60% превью с бейджем «Проверено» |
| Агент с MCP `risk = 'external'` ищет контекст при наличии `confidential` файла | Cortex → Core | Токен несёт `has_external_tools: true` и `context_policy`; `confidential` чанки не попадают в поиск и `context.read` |
| Админ включает реранкер в `/settings/llm`, затем реранкер недоступен | Cortex → Core | При работающем реранкере возвращается `reranked: true`; при таймауте/503 поиск мгновенно деградирует к RRF (`reranked: false`) |

## Критерии приёмки

- `pnpm build` и `eslint` по `packages/{contracts,auth,space,activities,workflows,gateway,worker,cortex-stub}/src` завершаются с кодом 0.
- 100% unit и integration тестов проходят без регрессий, включая `replay.test.ts`.
- Все 8 эндпоинтов Governance API проверены тестом на отсутствие текстовых полей (`body`, `text`, `snippet`, `embedding`).

## Данные и стенды

- Локальные in-memory тесты + `PostgresContextStore` (при доступном `MB_TEST_PG_URL`), мок-HTTP сервер для `RerankerClient` и `cortex-stub`.
