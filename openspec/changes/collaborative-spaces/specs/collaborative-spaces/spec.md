# Spec Delta

## Purpose

Совместные рабочие пространства (Collaborative Spaces) — позволяют командам работать с общими файлами, артефактами и тредами с безтокенной перепиской и вызовом агентов из реестра Space при строгом соблюдении прав участников.

## ADDED Requirements

### Requirement: Изоляция личных и общих пространств в БД
База каталога Space-сервиса SHALL индексировать таблицы `spaces`, `files`, `uploads`, `grants` и `artifacts` по `(tenant, space_id)` (`personal:{userId}` и `shared:{spaceId}`) с миграцией существующих записей и политикой RLS `space_scoped` по `mb.tenant` и `mb.space` (концепт spaces 4.2).

#### Scenario: Миграция существующего личного пространства
- **WHEN** применяется миграция `002_shared_spaces.sql` к базе с данными `001_space.sql`
- **THEN** существующие строки получают `space_id = 'personal:' || owner`, `kind = 'personal'` и `owner_user = owner` без потери файлов и грантов

#### Scenario: Изоляция общего пространства на уровне строк
- **WHEN** транзакция открыта для `shared:spc_1`, а запрос пытается прочитать строки `shared:spc_2` или `personal:user:1`
- **THEN** политика RLS `space_scoped` скрывает чужие строки

### Requirement: Совместимая структура ключей в объектном хранилище
Объектное хранилище SHALL сохранять для личных пространств прежний префикс ключей `space/{tenant}/{user}/...`, а для общих пространств использовать префикс `space/{tenant}/spaces/{spaceId}/...` с сохранением версионирования объектов (концепт spaces 4.2).

#### Scenario: Запись в личное и общее пространство
- **WHEN** файл сохраняется в `personal:user:42` и в `shared:spc_01`
- **THEN** ключи в бакете формируются как `space/{tenant}/user:42/...` и `space/{tenant}/spaces/spc_01/...` соответственно

### Requirement: Ролевой доступ участников к файлам и артефактам
Space-сервис SHALL проверять роль вызывающего в пространстве (`owner`, `editor`, `viewer`, `agent`): `owner` и `editor` могут читать, загружать, записывать, удалять и закреплять артефакты; `viewer` может только просматривать и скачивать; агент фермы пишет только в папку своего запуска и читает ресурсы только по активным грантам (концепт spaces 1, 4.2).

#### Scenario: Загрузка и удаление редактором и запрет наблюдателю
- **WHEN** `editor` загружает файл или удаляет существующий файл в общем пространстве, а `viewer` пытается выполнить ту же операцию
- **THEN** операция `editor` завершается успешно с `author_user`, а запрос `viewer` отклоняется с `403 forbidden`

#### Scenario: Доступ агента фермы в общем пространстве
- **WHEN** агент фермы, запущенный в Space, пытается прочитать файл без гранта для его `run_id`
- **THEN** запрос отклоняется и существование файла не раскрывается

### Requirement: Закрепление курируемых артефактов пространства
Таблица `artifacts` и API Space-сервиса SHALL хранить метаданные закрепления (`pinned`, `pinned_by`, `pinned_at`, `thread_id`, `tags`) и позволять участникам с ролью `owner` или `editor` закреплять и откреплять артефакты через `artifacts.pin` (концепт spaces 4.2, 5.3).

#### Scenario: Закрепление артефакта редактором
- **WHEN** `editor` отправляет `artifacts.pin` с `pinned: true` и `tags` для артефакта в Space
- **THEN** запись артефакта обновляет `pinned = true`, `pinned_by`, `pinned_at` и `tags`
- **AND** `viewer` при попытке закрепить артефакт получает ошибку `forbidden`

### Requirement: Бестокенная переписка людей в треде пространства
Каждый тред общего пространства SHALL обслуживаться долговечным workflow `SpaceThreadWorkflow` (`thread/{tenant}/{spaceId}/{threadId}`), который принимает человеческие сообщения без `@agent`, сохраняет историю с выгрузкой в S3 при `Continue-As-New` и транслирует их в поток треда без запуска LLM (концепт spaces 2, 5.2).

#### Scenario: Обмен сообщениями коллег без вызова агента
- **WHEN** два участника отправляют `user.message` в `spaceId`/`threadId` без `@agent` в `mentions`
- **THEN** сообщения сохраняются в состоянии треда и публикуются в `streamKey = thread/{tenant}/{spaceId}/{threadId}`
- **AND** ни одна активность LLM или `AgentWorkflow` не запускается

### Requirement: Вызов агента в треде пространства
При упоминании `@agent` участником с ролью `owner` или `editor` `SpaceThreadWorkflow` SHALL авторизовать запуск в Cortex с `spaceId` и `threadId`, создать гранты на вложения, запустить дочерний `AgentWorkflow` фермы со `streamKey` треда и отслеживать `othersJoinedTurn` при поступлении реплики другого участника во время активного хода (концепт spaces 5.2, 6.2).

#### Scenario: Успешный запуск агента из треда
- **WHEN** `editor` отправляет `user.message` с `mentions: ["agent:sales-report"]` и вложением
- **THEN** создаётся токен запуска через `POST /internal/v1/runs` с `spaceId` и `threadId`, открывается грант на вложение
- **AND** дочерний `AgentWorkflow` стримит события в `thread/{tenant}/{spaceId}/{threadId}` и сохраняет ответ в тред

#### Scenario: Вмешательство коллеги во время работы агента
- **WHEN** пока в треде активен запуск агента, другой участник отправляет сообщение в тот же тред
- **THEN** `SpaceThreadWorkflow` фиксирует `othersJoinedTurn = true` для активного запуска

#### Scenario: Попытка вызова агента наблюдателем
- **WHEN** `viewer` отправляет сообщение с `mentions` агента или текстовое сообщение в тред
- **THEN** шлюз или тред отклоняет действие с ошибкой `forbidden`

### Requirement: Изоляция локальных устройств в общих пространствах
Запуски агентов в общем пространстве MUST NOT получать локальные инструменты `fs.*` (`device.call`) и MUST исполняться только на серверных очередях инструментов; локальные файлы попадают в Space только через явную загрузку `files.upload` (концепт spaces 1, 2, 6.2).

#### Scenario: Сборка инструментов запуска с spaceId
- **WHEN** формируется набор инструментов для запуска в Space (`space_id` задан в контексте запуска)
- **THEN** локальные инструменты устройства (`fs.*`) не включаются и `deviceId` не передаётся

### Requirement: Мультиплексированные подписки и расширение протокола
Шлюз и контракт `megabrain.v1` SHALL поддерживать подписку на несколько потоков тредов поверх `StreamHub` (`space.subscribe`, `space.unsubscribe`) наряду с личным harness, опциональные `spaceId`/`threadId`/`mentions` в `user.message`, `spaceId` в `files.*`, а также сообщения `threads.list`, `threads.create`, `threads.read` и `artifacts.pin` (концепт spaces 5.3).

#### Scenario: Подписка на тред с догоном и снимком
- **WHEN** участник Space отправляет `space.subscribe { spaceId, threadId, cursor? }`
- **THEN** шлюз проверяет членство в Space и добавляет подписку на `thread/{tenant}/{spaceId}/{threadId}` с отдачей пропущенных событий или `stream.snapshot`
- **AND** личный поток harness продолжает работать независимо

#### Scenario: Обратная совместимость личного режима
- **WHEN** клиент отправляет `user.message` или `files.list` без `spaceId`
- **THEN** шлюз маршрутизирует запрос в личный harness и личное пространство пользователя

### Requirement: Атрибуция автора в сообщениях и событиях потока
Сообщения снимка (`ShownMessage`) и события потока (`StreamEvent`) в общих пространствах SHALL нести поле `author` (`{ kind: "user" | "agent", id, name, agentVersion? }`) и контекст `spaceId`, `threadId`, `runId` при наличии (концепт spaces 5.3).

#### Scenario: Публикация реплики человека и ответа агента
- **WHEN** в треде Space публикуется сообщение человека и ответ агента
- **THEN** события потока и `ShownMessage` содержат `spaceId`, `threadId` и соответствующий объект `author`

### Requirement: Присутствие участников в пространстве
Шлюз SHALL вести реестр присутствия участников Space в Redis-хэше `mb:space-presence:{tenant}:{spaceId}` с обновлением при активности/подписке, удалением при `space.unsubscribe` или разрыве соединения и автоматическим истечением по TTL (концепт spaces 5.3).

#### Scenario: Подключение и отключение участника Space
- **WHEN** клиент подписывается на Space через `space.subscribe`, а затем отписывается или закрывает WebSocket
- **THEN** его запись появляется в `mb:space-presence:{tenant}:{spaceId}` на время подписки и удаляется после отписки или истечения TTL

### Requirement: Реакция на события управления пространством из Cortex
Обработчик событий `mb.cortex.events` SHALL обрабатывать `space.member_removed`, `space.member_role_changed`, `space.roster_changed` и `space.archived`, отменяя или сигнализируя затронутые workflow по атрибуту `SA_SPACE` и уведомляя шлюзы для немедленного закрытия подписок и блокировки доступа (концепт spaces 6.3).

#### Scenario: Исключение участника из пространства
- **WHEN** приходит событие `space.member_removed` для `(spaceId, userId)`
- **THEN** активные запуски этого пользователя с `SA_SPACE = spaceId` получают отмену, а шлюз закрывает его `space.subscribe` потоки и отклоняет новые запросы к Space

#### Scenario: Архивация пространства или смена ростера
- **WHEN** приходит `space.archived` или `space.roster_changed` / `space.member_role_changed`
- **THEN** при `space.archived` активные workflow Space отменяются, а при `space.roster_changed` или `space.member_role_changed` активные запуски получают `permissionsChanged`
