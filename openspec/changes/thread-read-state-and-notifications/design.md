# Design

## Архитектурный обзор

Дизайн следует модели Telegram Watermark из [megabrain-thread-notifications-spec.md](file:///mnt/sata/negabrain/megabrain-thread-notifications-spec.md):

1. **Единственный источник `seq`:** `SpaceThreadWorkflow` хранит `nextSeq: number` в памяти workflow (и в `SpaceThreadCarried` при `Continue-As-New`). Инкремент выполняется ровно 1 раз на каноническое сообщение (`thread.message`, завершённый `assistant.message`, ошибка диспетчеризации), не добавляя ни одного нового события в Temporal History.
2. **Внешняя проекция `@megabrain/stream` + `@megabrain/space`:**
   - Абстракция `ThreadStatePort` в `@megabrain/stream` (с чистой `MemoryThreadStateStore` для unit-тестов без БД) и SQL-реализация `PostgresThreadStateStore` в `@megabrain/space` (`migrations/003_thread_state.sql` в существующей БД `megabrain`).
   - Три таблицы: `thread_index` (1 строка на тред + `Top-2 Watermark`), `thread_read_state` (1 строка на `(user, thread)`), `thread_mentions` (разрежённая таблица непрочитанных `@user`).
   - Выполнение `threads.list` через `threadState.listThreads` с прозрачным fallback-прогревом на `runtime.listSpaceThreads` только если проекция ещё пуста.
3. **Канал активности Space (`RedisSpaceActivityBus`):**
   - Одно мультиплексированное `subRedis` соединение на инстанс `gateway` с ref-counting подписок на `mb:space-activity:{tenant}:{spaceId}`.
   - Все подключения участника Space (и все его устройства) получают `thread.activity` и `thread.read_watermark` за $O(1)$ рассылки в памяти шлюза.
4. **Best-effort контур и устойчивость:**
   - Запись в `ThreadStatePort` и публикация в `SpaceActivityBus` из activities треда обёрнуты так, чтобы временная недоступность проекции не ломала отправку и доставку сообщений в сам тред.
   - При переподключении клиента `spaces.unread.sync` восстанавливает точные счётчики непосредственно из `ThreadStatePort`.
