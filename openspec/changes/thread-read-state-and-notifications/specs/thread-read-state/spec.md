# thread-read-state Specification

## Purpose

Обеспечить детерминированный учёт пропущенных сообщений, статусы прочтения (`Top-2 Watermark`), `@упоминания` и лёгкую real-time рассылку активности тредов Space без нагрузки на историю Temporal и без вызовов `megabrain-cortex` на горячем пути.

## ADDED Requirements

### Requirement: Монотонная нумерация канонических сообщений в треде
`SpaceThreadWorkflow` SHALL назначать строго возрастающий `seq` каждому каноническому сообщению треда (`thread.message` и финальный `assistant.message`), не инкрементируя `seq` на транзиентных событиях (`assistant.delta`, `tool.*`, `task.update`) и не добавляя отдельных событий истории Temporal (спецификация thread-notifications 3.1, 3.2).

#### Scenario: Последовательная нумерация сообщений без дублирования при повторе
- **WHEN** участник отправляет `user.message` с новым `clientMessageId`, а затем агент завершает ответ `taskResultSignal`
- **THEN** `thread.message` получает `seq = N + 1` и `ts`, а финальный `assistant.message` получает `seq = N + 2` и `ts`
- **AND** повторный сигнал с тем же `clientMessageId` отбрасывается до инкремента `nextSeq` и сохраняет `nextSeq` неизменным в `SpaceThreadCarried`

### Requirement: PostgreSQL-проекция индекса тредов, курсоров и упоминаний
`@megabrain/space` и `@megabrain/thread-state` SHALL хранить в таблице `thread_index` (1 строка на тред) `latest_seq`, превью и `Top-2 Watermark`, в `thread_read_state` (1 строка на `(user, thread)`) — `last_read_seq`, `baseline_seq` и `notify_mode`, а в `thread_mentions` — только непрочитанные `@user` упоминания (спецификация thread-notifications 4.1, 4.2).

#### Scenario: Вычисление непрочитанных без дрейфа и замена N+1 в threads.list
- **WHEN** клиент запрашивает `threads.list` или `spaces.unread.sync` для пространства с тредами
- **THEN** сервер вычисляет `unreadCount = GREATEST(0, latest_seq - GREATEST(last_read_seq, baseline_seq))` и `unreadMentions` одним запросом к проекции без вызова Temporal `threadSnapshotQuery`
- **AND** при архивации или удалении треда (`threads.delete` / `cancelSignal`) строка помечается `archived = true` и её непрочитанные упоминания удаляются

### Requirement: Статус прочтения Top-2 Watermark и ленивый список читателей
`ThreadStatePort` SHALL обновлять `last_read_seq` монотонно (`GREATEST`) и поддерживать инвариант `Top-2 Watermark` (`max_read_seq`, `max_read_by_user`, `second_read_seq`), а также отдавать список прочитавших по требованию `thread.readers` (спецификация thread-notifications 5.2, 5.3).

#### Scenario: Лидер чтения догоняется коллегой и получает галочку прочтения
- **WHEN** автор A отправил сообщение `seq = 10` (`last_read_seq = 10`, `max_read_by_user = A`, `second_read_seq = 8`), а затем коллега B вызывает `thread.mark_read { seq: 10 }`
- **THEN** `second_read_seq` обновляется до `10`, `watermarkChanged` становится `true`
- **AND** функция `otherReadWatermark(A)` возвращает `10`, позволяя клиенту A переключить статус сообщения `seq = 10` на «прочитано (`✓✓`)»

#### Scenario: Ленивый запрос списка прочитавших конкретное сообщение
- **WHEN** участник пространства вызывает `thread.readers { spaceId, threadId, seq }`
- **THEN** шлюз проверяет членство в Space и возвращает `thread.readers.result` со списком пользователей из `thread_read_state`, у которых `last_read_seq >= seq`

### Requirement: O(1) рассылка активности и водных отметок по Space через Redis Pub/Sub
`SpaceActivityBus` и шлюз `megabrain.v1` SHALL транслировать события `thread.activity` и `thread.read_watermark` по каналу `mb:space-activity:{tenant}:{spaceId}` всем онлайн-участникам Space (включая все устройства одного пользователя) без подписки на неактивные Redis Streams и без вызовов `megabrain-cortex` на горячем пути (спецификация thread-notifications 6.1–6.4, 7.1).

#### Scenario: Активность в другом треде и синхронизация прочтения между устройствами
- **WHEN** сообщение появляется в треде `T1`, а пользователь B онлайн в треде `T2`, затем B открывает `T1` на одном из своих устройств и шлёт `thread.mark_read`
- **THEN** сначала все устройства B получают `thread.activity` для `T1` через канал Space, а после `thread.mark_read` все устройства B и автор сообщения получают `thread.read_watermark`
- **AND** шлюз также отвечает на `spaces.unread.sync` актуальным `spaces.unread.snapshot` для восстановления состояния после реконнекта

### Requirement: Управление режимами уведомлений и офлайн `@user` эскалация
Шлюз SHALL позволять участнику менять `notify_mode` (`all | mentions | muted`) через `thread.notify_mode`, исключая `muted`-треды из общего счётчика Space по обычным сообщениям, а воркер треда SHALL вызывать `notifyOwner` только для `@user` упоминаний офлайн-участников (спецификация thread-notifications 7.1, 8.4).

#### Scenario: Настройка notify_mode треда и офлайн-упоминание
- **WHEN** участник отправляет `thread.notify_mode { spaceId, threadId, mode: "muted" }`
- **THEN** шлюз сохраняет настройку в `thread_read_state` и отвечает `thread.notify_mode.updated`
- **AND** при явном `@user` упоминании пользователя, у которого нет активного presence-подключения, воркер инициирует `notifyOwner` с заголовком пространства и треда
