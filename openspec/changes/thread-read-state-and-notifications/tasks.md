# Tasks

## 1. Контракты протокола `megabrain.v1`

- [x] 1.1 Расширить `ThreadMessage`, `AssistantMessage`, `ShownMessage`, `StreamSnapshot` и `ThreadSummary` полями `seq`, `ts`, `unreadCount`, `unreadMentions`, `lastReadSeq`, `otherReadWatermark`, `notifyMode`, `lastPreview`, и добавить новые сообщения `spaces.unread.*`, `thread.mark_read`, `thread.activity`, `thread.read_watermark`, `thread.readers*`, `thread.notify_mode*` в `packages/contracts/src/protocol.ts`. Проверка: `pnpm --filter @megabrain/contracts test` (unit-тесты в `protocol.test.ts`).

## 2. Порт состояния `ThreadStatePort` и шина `SpaceActivityBus`

- [x] 2.1 Реализовать `ThreadStatePort`, `MemoryThreadStateStore`, `computeOtherReadWatermark` и юнит-тесты всех 5 случаев `Top-2 Watermark`, упоминаний и `muted`-режима в `packages/stream/src/thread-state.ts` и `thread-state.test.ts`. Проверка: `pnpm --filter @megabrain/stream test`.
- [x] 2.2 Реализовать `SpaceActivityBus`, `RedisSpaceActivityBus` и `MemorySpaceActivityBus` с ref-counting подписок по `mb:space-activity:{tenant}:{spaceId}` в `packages/stream/src/space-activity.ts` и `space-activity.test.ts`. Проверка: `pnpm --filter @megabrain/stream test`.

## 3. PostgreSQL-проекция в `@megabrain/space`

- [x] 3.1 Добавить SQL-миграцию `packages/space/src/migrations/003_thread_state.sql` (`thread_index`, `thread_read_state`, `thread_mentions`, RLS и права `megabrain_space`) и реализацию `PostgresThreadStateStore` в `packages/space/src/thread-state.ts`. Проверка: `pnpm --filter @megabrain/space build` + проверка миграции на стендовой Postgres.

## 4. Нумерация `seq` в `SpaceThreadWorkflow` и публикация активности

- [x] 4.1 Добавить `nextSeq`, `seq` и `ts` в `packages/workflows/src/space/space-thread-workflow.ts` с переносом через `SpaceThreadCarried`, вызовом `upsertThreadIndex`, `recordThreadMessage` и `archiveThreadIndex`, а также обновить `packages/workflows/src/space/space-thread.test.ts`. Проверка: `pnpm --filter @megabrain/workflows test`.
- [x] 4.2 Расширить `createSpaceThreadActivities` в `packages/activities/src/run/space-thread.ts` и `RuntimeConfig` в `packages/worker/src/runtime.ts` записью в `threadState`, публикацией в `spaceActivity` и офлайн `@user` эскалацией через `notifyOwner`. Проверка: `pnpm --filter @megabrain/activities build && pnpm --filter @megabrain/worker build`.

## 5. Обработчики шлюза и подключение на dev-стенде

- [x] 5.1 Интегрировать `threadState`, `spaceActivity`, `spaces.unread.sync`, `thread.mark_read`, `thread.readers`, `thread.notify_mode`, быстрый `threads.list` и `stream.snapshot` с watermark в `packages/gateway/src/connection.ts`, добавить тесты `packages/gateway/src/thread-notifications.test.ts`. Проверка: `pnpm --filter @megabrain/gateway test`.
- [x] 5.2 Подключить `PostgresThreadStateStore` и `RedisSpaceActivityBus` в `packages/worker/scripts/dev-stack.ts`, прогнать полный `pnpm build && pnpm lint && pnpm test` и проверить запуск стенда. Проверка: все пакеты собираются и тесты проходят с кодом `0`.
