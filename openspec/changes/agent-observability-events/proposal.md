# Proposal

## Why

Платформа `megabrain-core` уже публикует метаданные событий `mb.agent.events` в Redpanda, но без контекста режима запуска, модели, пространства, причины сбоя и точного учёта токенов классификатора `megabrain-cortex` не может строить сквозные трассировки, отчёты по расходу и живой контроль запусков (концепт observability 1, 4). Кроме того, `SA_STATUS` в Temporal сейчас выставляется только при старте, а у `@megabrain/space` нет метаданной сводки квот для карточек пользователей и пространств.

## What Changes

- **Расширение контракта `AgentEvent` (`packages/contracts/src/agent-events.ts`):**
  - Добавление обратно совместимых опциональных полей (`schema: 1`, `.strict()`): `kind` (`"harness" | "farm" | "space_thread"`), `spaceId`, `threadId`, `conversationId` на базовом конверте; `model` (`{ provider, id }`) на `run.started`, `turn.completed`, `run.completed`; `errorCode` и `artifactPath` на `tool.called`; `decidedByUserId` на `approval.decided`; `reason` на `run.completed`.
  - Сохранение жёсткого запрета на передачу текстов диалога, промптов, ответов, аргументов инструментов, содержимого файлов и секретов.
  - Унификация `agentEventId(workflowId, runId, seq)` в формат `${workflowId}@${runId}#${seq}`, уже используемый в workflow.
- **Исправления эмиссии событий в `agentWorkflow` (`packages/workflows/src/agent/agent-workflow.ts`):**
  - Эмиссия `approval.decided` с `decidedBy: "auto"` для `classify()` и включение токенов классификатора в расход хода и запуска (`turn.completed`, `run.completed`).
  - Эмиссия `tool.called` (`outcome: "failed"`, `errorCode: "tool_unavailable"`) при возврате `undefined` из `toolActivity`.
  - Немедленная публикация `turn.completed` по завершении каждого хода в многоходовых запусках фермы.
- **Видимость и поисковые атрибуты Temporal:**
  - Обновление `SA_STATUS` через `upsertSearchAttributes` при смене состояний в `agentWorkflow` (`running`, `idle`, `waiting_approval`, `paused`, `completed`, `failed`, `cancelled`) и в `watchWorkflow`.
  - Выставление `SA_AGENT = "watch"` при старте `WatchWorkflow` (`packages/activities/src/watch/tools.ts`).
  - Регистрация нового ключевого поискового атрибута `SA_SPACE` (`space`) в `infra/stand/scripts/temporal-init.sh` и контрактах/активностях.
- **Внутренняя метаданная сводка Space (`packages/space/`):**
  - Эндпоинт `GET /v1/internal/spaces/:tenant/:spaceId/summary`, защищённый `technicalTokens`, возвращающий только агрегаты `{ spaceId, usedBytes, maxBytes, fileCount, artifactCount, activeGrantCount }` без имён и содержимого файлов.

### Что отложено на следующие этапы

- **Этап 2 (`megabrain-observability-concept.md` §9):** публикация событий пространства `mb.space.events` (`space.file_uploaded`, `space.file_deleted`, `space.artifact_pinned`, `space.grant_created/revoked`) из `@megabrain/space` и жёсткие бюджетные квоты токенов.
- **Этап 3 (`megabrain-observability-concept.md` §9):** единый топик аудита `mb.audit`, экспорт в SIEM (JSONL / webhook / syslog) и аудитируемый break-glass доступ к текстам диалогов.
- **Вне репозитория (`megabrain-cortex`):** потребитель Redpanda `ObservabilityConsumer`, таблицы проекций Postgres, админские API и экраны консоли администратора.

## Capabilities

### New Capabilities

- `agent-observability`: расширение контракта `mb.agent.events`, полнота и своевременность эмиссии метаданных workflow, актуальные поисковые атрибуты Temporal (`SA_STATUS`, `SA_AGENT`, `SA_SPACE`) и метаданная сводка хранилища Space (реализует фазу 1 `docs/concept/megabrain-observability-concept.md`, развивая незаархивированные спеки `agent-events`, `agent-workflow`, `watches`, `user-space` из `stage-1-runtime-skeleton`).

### Modified Capabilities

<!-- `openspec list --specs` не содержит заархивированных спецификаций; изменения фиксируются в новой capability `agent-observability`. -->

## Impact

- Затронутые пакеты: `@megabrain/contracts` (`src/agent-events.ts`, `src/space.ts`), `@megabrain/workflows` (`src/agent/agent-workflow.ts`, `src/watch/watch-workflow.ts`), `@megabrain/activities` (`src/tools/system.ts`, `src/watch/tools.ts`), `@megabrain/space` (`src/server.ts`, `docs/api/space.openapi.json`), `infra/stand/scripts/temporal-init.sh`.
- Совместимость: все новые поля `AgentEvent` опциональны (`schema: 1`), `agentEventId` сохраняет сигнатурную совместимость или явно обновляется во всех вызывающих точках и тестах; `spaceId` в summary-эндпоинте поддерживает как формат `personal:{userId}` / `shared:{spaceId}`, так и текущее `owner`-хранение до миграции `collaborative-spaces`.
- Безопасность: в `mb.agent.events` и `/v1/internal/spaces/:tenant/:spaceId/summary` не попадают тексты, имена файлов, аргументы инструментов и секреты.
