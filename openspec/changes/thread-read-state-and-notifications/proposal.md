# Proposal

## Why

Сейчас в `megabrain-core` у сообщений в тредах Space нет монотонного порядкового номера (`seq`), счётчики непрочитанных не хранятся и не передаются, а `threads.list` выполняет цикл N+1 запросов `threadSnapshotQuery` ко всем спящим Temporal workflow тредов (спецификация [megabrain-thread-notifications-spec.md](file:///mnt/sata/negabrain/megabrain-thread-notifications-spec.md) §1–2). Хранить курсоры прочтения в Temporal Signal/Update нельзя из-за раздувания истории и replay вытесненных workflow; при этом команда нуждается в мгновенных Telegram-подобных счётчиках пропущенных сообщений, статусах прочтения (`✓✓`) и неспамящих уведомлениях без нагрузки на `megabrain-cortex`.

## What Changes

- **Монотонная нумерация `seq` и `ts` (`packages/contracts/`, `packages/workflows/`, `packages/activities/`):**
  - Вводятся монотонный счётчик `nextSeq` в `SpaceThreadWorkflow` (0 дополнительных событий в истории Temporal, перенос в `SpaceThreadCarried`), поля `seq` и `ts` на `thread.message`, `assistant.message` и `ShownMessage`.
- **Лёгкая проекция состояния в PostgreSQL и `Top-2 Watermark` (`packages/space/`, `packages/stream/`):**
  - SQL-миграция `003_thread_state.sql` добавляет таблицы `thread_index`, `thread_read_state` и разрежённую `thread_mentions` с RLS-изоляцией по `mb.tenant`.
  - Вводятся интерфейс `ThreadStatePort`, in-memory реализация `MemoryThreadStateStore` и PostgreSQL-реализация `PostgresThreadStateStore` с атомарным обновлением `Top-2 Watermark` (`max_read_seq`, `max_read_by_user`, `second_read_seq`) и вычислением `otherReadWatermark` за $O(1)$.
- **O(1) Space Activity Fanout и контракты протокола (`packages/contracts/src/protocol.ts`, `packages/stream/`, `packages/gateway/`):**
  - Вводится `SpaceActivityBus` (`RedisSpaceActivityBus` по каналу `mb:space-activity:{tenant}:{spaceId}` и `MemorySpaceActivityBus`), оповещающий подключённых участников Space и дополнительные устройства одного пользователя без подписки на все Redis Streams тредов.
  - В `megabrain.v1` добавляются команды `spaces.unread.sync`, `thread.mark_read`, `thread.readers`, `thread.notify_mode` и события/ответы `spaces.unread.snapshot`, `thread.activity`, `thread.read_watermark`, `thread.readers.result`, `thread.notify_mode.updated`; `listSpaceThreads` переводится с N+1 Temporal queries на `thread_index`.
  - В `SpaceThreadActivities` добавляется выборочная офлайн-эскалация `@user` упоминаний через `notifyOwner`.

### Что отложено на следующие этапы

- Отдельный промежуточный статус «доставлено на конкретное устройство до открытия» (`last_delivered_seq` / `Top-2 Delivered`) отложен: базовая модель Telegram использует 3 состояния (`sending` → `sent ✓` → `read ✓✓`), но структура `thread_index` оставляет возможность симметричного расширения без миграции данных (спецификация §5.4).
- Изменение `megabrain-cortex` для события `space.member_added` в `mb.cortex.events` опционально и вынесено за рамки обязательного контура; базовая отметка нового участника (`baseline_seq`) работает без изменений в Cortex (спецификация §4.3).

## Capabilities

### New Capabilities

- `thread-read-state`: монотонная нумерация канонических сообщений тредов `SpaceThreadWorkflow`, PostgreSQL-проекция индекса тредов и персональных курсоров `last_read_seq` с `Top-2 Watermark`, разрежённым индексом `@упоминаний`, O(1) Redis Pub/Sub рассылкой активности по Space и протоколом синхронизации/прочтения в шлюзе.

### Modified Capabilities

<!-- Временная спецификация фиксируется в новой capability `thread-read-state` без ломки существующих контрактов личного harness и тредов. -->

## Impact

- Затронутые пакеты: `@megabrain/contracts` (`protocol.ts`), `@megabrain/stream` (`thread-state.ts`, `space-activity.ts`), `@megabrain/space` (`migrations/003_thread_state.sql`, `thread-state.ts`), `@megabrain/workflows` (`space/space-thread-workflow.ts`), `@megabrain/activities` (`run/space-thread.ts`), `@megabrain/worker` (`runtime.ts`, `scripts/dev-stack.ts`), `@megabrain/gateway` (`connection.ts`).
- Обратная совместимость: все новые поля на `ThreadMessage`, `AssistantMessage`, `ShownMessage`, `StreamSnapshot` и `ThreadSummary` опциональны на уровне схемы чтения старых версий; старые треды без строк в `thread_index` автоматически подхватываются fallback-чтением с ленивой индексацией.
