# Test Plan

Что проверяется и по каким условиям принимается change `agent-observability-events`. Каждый сценарий спецификации `agent-observability` подтверждается автотестом или явно отнесён к ручной проверке.

## Уровни тестов

| Обозн. | Уровень | Что проверяет | Инструменты и стенд | Когда запускается |
|---|---|---|---|---|
| К | Контрактный | Zod-схемы `AgentEvent` (`schema: 1`, `.strict()`), `SpaceSummaryResponse` и функцию `agentEventId` | Vitest (`packages/contracts`) | Каждый коммит |
| W | Тест workflow | Детерминированный код `agentWorkflow` и `watchWorkflow` с подменёнными activity, эмуляцией `classify`, `toolActivity = undefined`, многоходовыми запусками и переходом статусов | Vitest + `@temporalio/testing` (`TestWorkflowEnvironment.createTimeSkipping`) | Каждый коммит |
| В | Воспроизведение историй | Совместимость `patched(...)` для `upsertSearchAttributes` с ранее записанными историями долгоживущих workflow | `Worker.runReplayHistories` (`packages/workflows`) | CI и перед релизом |
| И | Интеграционный | Публикация `mb.agent.events` в Redpanda, реальные поисковые атрибуты Temporal (`SA_STATUS`, `SA_AGENT`, `SA_SPACE`), `temporal-init.sh` и HTTP-эндпоинт `@megabrain/space` против Postgres/S3 | Vitest `--project integration` + локальный стенд (`pnpm stand:up`) | CI на PR и перед слиянием |
| Э | Сквозной | Поток событий от `megabrain-core` через Redpanda до проекций и UI `megabrain-cortex` (проверка контракта на стыке контуров) | Общий стенд `megabrain-core` + `megabrain-cortex` | Перед приёмкой фазы 1 |

Правила именования тестов: `<capability>: <название сценария>` (например, `agent-observability: Классификатор одобрил вызов`).

## Исполнители

- Автотесты уровней К, W, В и И пишут и поддерживают разработчики `megabrain-core` в рамках соответствующих задач.
- Сквозные проверки уровня Э с реальным `ObservabilityConsumer` выполняются совместно с командой `megabrain-cortex` на общем стенде.
- Приёмку change подписывает технический руководитель после зелёного `pnpm check`, `pnpm test:int` и проверки сквозного сценария в Redpanda/Temporal.

## Матрица трассировки

### agent-observability

| Требование | Сценариев | Уровень | Задачи |
|---|---|---|---|
| Расширение контракта событий метаданными | 3 | К | 1.2 |
| Строгая изоляция содержимого в событиях | 2 | К | 1.2 |
| Единый формат идентификатора события | 2 | К, W | 1.2, 2.4 |
| Учёт автоматического согласования и его токенов | 2 | W | 2.1, 2.4 |
| Событие при недоступном инструменте | 1 | W | 2.2, 2.4 |
| Немедленная отправка событий завершения хода | 1 | W, И | 2.3, 2.4, 5.1 |
| Актуальный атрибут статуса workflow в Temporal | 2 | W, И | 3.1, 3.4, 5.1 |
| Поисковые атрибуты наблюдений и пространств | 2 | И | 3.2, 3.3, 3.4 |
| Агрегированная сводка пространства без имён файлов | 3 | И | 4.2, 4.3 |

## Ручные проверки

| Сценарий | Почему не автотест | Как проверяется |
|---|---|---|
| Инициализация поисковых атрибутов стенда (повторный запуск на существующем namespace с запущенными workflow) | Интеграционные тесты используют чистый namespace стенда; важно убедиться в идемпотентности на долгоживущем стенде | Запустить `infra/stand/scripts/temporal-init.sh` дважды на работающем стенде и выполнить `temporal operator search-attribute list -n "$MB_NAMESPACE" -o json`, убедившись, что `space` создан со второго/первого раза без ошибок |

## Сквозные сценарии

| Сценарий | Приложения | Наблюдаемый результат |
|---|---|---|
| Многоходовый запуск с `auto`-согласованием и недоступным инструментом | `megabrain-core` (Temporal + Redpanda) → `megabrain-cortex` (`ObservabilityConsumer`) | В `mb.agent.events` появляются события с общим форматом `id = ${workflowId}@${runId}#${seq}`, `approval.decided (decidedBy: "auto")`, `tool.called (errorCode: "tool_unavailable")`, немедленные `turn.completed` с токенами классификатора, а Temporal Visibility показывает актуальный `SA_STATUS` и `SA_SPACE` |
| Запрос метаданной сводки пространства | `megabrain-cortex` → `@megabrain/space` | `GET /v1/internal/spaces/:tenant/:spaceId/summary` с техническим токеном возвращает точные счётчики `usedBytes`, `maxBytes`, `fileCount`, `artifactCount`, `activeGrantCount` без имён файлов |

## Критерии приёмки

1. `pnpm check` (`tsc -b`, `eslint`, `redocly lint docs/api/space.openapi.json`, `vitest run --project unit`) проходит с 0 ошибок и 0 предупреждений линтера.
2. `pnpm test:int` проходит полностью (100% сценариев из матрицы трассировки покрыты и зелены).
3. Валидация схемы `AgentEvent` в `packages/contracts/src/agent-events.test.ts` отклоняет 100% тестовых полезных нагрузок с произвольными полями содержимого (`prompt`, `args`, `content`, `result`, `secret`, `text`).
4. Replay-тесты workflow подтверждают отсутствие `NonDeterminismError` на сохранённых историях `AgentWorkflow` и `WatchWorkflow`.
5. `openspec validate agent-observability-events --strict` не выдаёт ошибок и предупреждений.

## Данные и стенды

- Локальный стенд (`pnpm stand:up`): Temporal, Postgres, MinIO/S3, Redis, Redpanda.
- Фикстуры:
  - `ScriptedLanguageModel` для детерминированных ответов модели и `AUTO_CLASSIFIER_SCHEMA` (`clear` / `caution` / ошибка) с заданным `usage`;
  - тестовые пространства и файлы в Postgres (`megabrain_space`) с текущими и удалёнными файлами, артефактами, активными и отозванными грантами;
  - валидный технический токен из `technicalTokens` и невалидный/пользовательский токен для негативных проверок.
