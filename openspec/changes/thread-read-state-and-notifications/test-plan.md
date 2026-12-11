# Test Plan

План проверки change `thread-read-state-and-notifications` в `megabrain-core`.

## Уровни тестов

| Уровень | Что проверяет | Инструменты |
|---|---|---|
| Модульные (М) | Схемы `protocol.ts` (`SpacesUnreadSync`, `ThreadMarkRead`, `ThreadReadersRequest`, `ThreadNotifyModeSet`, `seq`/`ts` в сообщениях треда), все 5 веток `Top-2 Watermark`, расчёт `unreadCount` и `otherReadWatermark`, очистка `thread_mentions`, ref-counting `MemorySpaceActivityBus` | Vitest (`packages/contracts`, `packages/stream`) |
| Workflow (В) | Назначение монотонного `seq` и `ts` в `SpaceThreadWorkflow`, отсутствие пропусков при дедупликации `clientMessageId`, перенос `nextSeq` при `Continue-As-New`, вызов `recordThreadMessage` / `archiveThreadIndex` | Vitest + `@temporalio/testing` (`packages/workflows/src/space/space-thread.test.ts`) |
| Интеграционные шлюза (И) | `ClientConnection`: `spaces.unread.sync`, `thread.mark_read` + broadcast `thread.read_watermark` автору и второму устройству, `thread.readers`, `thread.notify_mode`, `threads.list` через `threadState`, `stream.snapshot` с `lastReadSeq`/`otherReadWatermark` и `.slice(-1000)` | Vitest (`packages/gateway/src/thread-notifications.test.ts`) |
| Сквозные стенда (С) | Миграция `003_thread_state.sql` на PostgreSQL стенде, запуск `dev-stack.sh`, обмен сообщениями и галочками между 2 сессиями/клиентами | PostgreSQL + Redis + Temporal + `megabrain-client` |

## Матрица трассировки

| Требование | Уровень | Тест / проверка |
|---|---|---|
| Монотонная нумерация канонических сообщений в треде | М, В | `protocol.test.ts`, `space-thread.test.ts` |
| PostgreSQL-проекция индекса тредов, курсоров и упоминаний | М, И, С | `thread-state.test.ts`, `003_thread_state.sql` на стенде |
| Статус прочтения Top-2 Watermark и ленивый список читателей | М, И | `thread-state.test.ts`, `thread-notifications.test.ts` |
| O(1) рассылка активности и водных отметок по Space через Redis Pub/Sub | М, И | `space-activity.test.ts`, `thread-notifications.test.ts` |
| Управление режимами уведомлений и офлайн `@user` эскалация | И | `thread-notifications.test.ts`, `space-thread.ts` |

## Ручные проверки

| Сценарий | Почему | Как проверяется |
|---|---|---|
| Прогрев `003_thread_state.sql` поверх существующих тредов стенда | Проверяет реальный SQL Postgres с RLS и ролью `megabrain_space` | Запустить `dev-stack.sh` и убедиться, что миграция прошла без ошибок, а старые и новые треды отдаются в `threads.list` |

## Критерии приёмки

1. `pnpm build`, `pnpm lint`, `pnpm test` в `megabrain-core` проходят с кодом `0` без `skip`.
2. Все задачи в `tasks.md` отмечены `[x]`.
3. На стенде `dev-stack.sh` применяет `003_thread_state.sql` и обслуживает новые события протокола `megabrain.v1`.
