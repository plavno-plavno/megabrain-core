# Spec Delta

## Purpose

Расширенная наблюдаемость runtime — обогащает метаданные событий `mb.agent.events`, устраняет пробелы учёта токенов и отказов, поддерживает актуальный статус и поисковые атрибуты Temporal и отдаёт агрегированную сводку квот Space без раскрытия содержимого.

## ADDED Requirements

### Requirement: Расширение контракта событий метаданными
Контракт `AgentEvent` (`schema: 1`) SHALL поддерживать обратно совместимые опциональные поля: `kind`, `spaceId`, `threadId`, `conversationId` на базовом конверте; `model` на `run.started`, `turn.completed` и `run.completed`; `errorCode` и `artifactPath` на `tool.called`; `decidedByUserId` на `approval.decided`; `reason` на `run.completed` (концепт observability 4.1).

#### Scenario: Событие запуска в пространстве
- **WHEN** событие `run.started` формируется с `kind: "space_thread"`, `spaceId`, `threadId` и `model`
- **THEN** схема `AgentEvent` принимает событие без изменения версии `schema: 1`

#### Scenario: Прежний формат без новых полей
- **WHEN** публикуется событие `schema: 1` без опциональных полей контекста и модели
- **THEN** проверка схемой `AgentEvent` проходит успешно

#### Scenario: Карточка артефакта и код ошибки вызова
- **WHEN** `tool.called` передаёт `errorCode` при сбое или `artifactPath` при сохранении артефакта
- **THEN** оба поля принимаются строгой схемой `ToolCalled`

### Requirement: Строгая изоляция содержимого в событиях
События `AgentEvent` MUST оставаться строго метаданными и SHALL сохранять режим `.strict()`: тексты промптов, ответы ассистента, аргументы и результаты инструментов, содержимое файлов, имена пользовательских файлов вне пути артефакта и секреты MUST NOT допускаться схемой (концепт observability 2, 4.1).

#### Scenario: Неизвестное поле с содержимым
- **WHEN** в объект `AgentEvent` добавлено произвольное поле вроде `prompt`, `args`, `content` или `secret`
- **THEN** валидация `AgentEvent` отклоняет событие

#### Scenario: Различение субъекта решения
- **WHEN** `approval.decided` содержит `decidedByUserId`
- **THEN** в событии присутствует только идентификатор пользователя без текста комментария или аргументов вызова

### Requirement: Единый формат идентификатора события
Функция формирования идентификатора события `agentEventId` SHALL возвращать детерминированную строку формата `${workflowId}@${runId}#${seq}`, совпадающую с форматом идентификаторов, публикуемых из workflow (концепт observability 4.1).

#### Scenario: Повторная генерация идентификатора
- **WHEN** `agentEventId` вызывается дважды с одинаковыми `workflowId`, `runId` и `seq`
- **THEN** оба вызова возвращают идентичную строку `${workflowId}@${runId}#${seq}`

#### Scenario: Разные отрезки исполнения одного workflow
- **WHEN** workflow переносится через `Continue-As-New` с новым `runId` и тем же `seq`
- **THEN** идентификаторы событий разных отрезков не совпадают

### Requirement: Учёт автоматического согласования и его токенов
При оценке вызова с политикой `auto` workflow SHALL публиковать событие `approval.decided` с `decidedBy: "auto"` и `decision` (`"approved"` или `"rejected"`) и MUST включать расход токенов вызова классификатора в суммарный расход `turn.completed` и `run.completed` (концепт observability 4.2).

#### Scenario: Классификатор одобрил вызов
- **WHEN** инструмент с политикой `auto` получает от классификатора ответ `clear`
- **THEN** в `mb.agent.events` уходит `approval.decided` с `decidedBy: "auto"` и `decision: "approved"`
- **AND** токены классификатора добавляются к расходу текущего хода и всего запуска

#### Scenario: Сбой или отказ классификатора передаётся человеку
- **WHEN** классификатор возвращает `caution` или завершается ошибкой
- **THEN** его токены (если модель вернула расход) учитываются в расходе хода
- **AND** для человека создаётся `approval.requested`, а событие `approval.decided` с `decidedBy: "auto"` не публикуется

### Requirement: Событие при недоступном инструменте
Когда при исполнении шага `toolActivity` возвращает `undefined` (маршрут или обработчик инструмента отсутствует), workflow SHALL публиковать событие `tool.called` с `outcome: "failed"` и `errorCode: "tool_unavailable"` (концепт observability 4.2).

#### Scenario: Обработчик инструмента не найден в runtime
- **WHEN** инструмент разрешён правами, но `toolActivity` возвращает `undefined`
- **THEN** в `mb.agent.events` публикуется `tool.called` с `outcome: "failed"` и `errorCode: "tool_unavailable"`
- **AND** модель получает ошибку инструмента с кодом `tool_unavailable`

### Requirement: Немедленная отправка событий завершения хода
В многоходовых запусках фермы (включая запуски в контексте Space) workflow SHALL отправлять событие `turn.completed` в поток сразу по завершении каждого хода, не откладывая публикацию до окончания всего запуска (концепт observability 4.2).

#### Scenario: Многоходовый запуск фермы
- **WHEN** запуск фермы завершает очередной ход и переходит к следующему
- **THEN** `turn.completed` текущего хода публикуется немедленно через `publishStream` с актуальным `usage`

### Requirement: Актуальный атрибут статуса workflow в Temporal
`AgentWorkflow` и `WatchWorkflow` SHALL обновлять поисковый атрибут `SA_STATUS` через `upsertSearchAttributes` при каждом переходе жизненного цикла (`running`, `idle`, `waiting_approval`, `paused`, `completed`, `failed`, `cancelled`) (концепт observability 1, 4.2).

#### Scenario: Переход в ожидание согласования и возврат в работу
- **WHEN** `AgentWorkflow` приостанавливает шаг в ожидании решения человека и затем продолжает ход
- **THEN** `SA_STATUS` обновляется сначала на `waiting_approval`, а после получения решения — на `running`

#### Scenario: Завершение или отмена запуска
- **WHEN** `AgentWorkflow` или `WatchWorkflow` завершается штатно, с ошибкой или по отмене
- **THEN** `SA_STATUS` обновляется на конечный статус (`completed`, `failed` или `cancelled`) до выхода из workflow

### Requirement: Поисковые атрибуты наблюдений и пространств
При запуске `WatchWorkflow` стартер наблюдений SHALL выставлять поисковый атрибут `SA_AGENT = "watch"`, а инфраструктура стенда и воркеры MUST регистрировать ключевой поисковый атрибут `SA_SPACE` (`space`) для фильтрации запусков по пространству (концепт observability 4.2).

#### Scenario: Старт наблюдения с атрибутом агента
- **WHEN** вызывается инструмент `create_watch`
- **THEN** `watchWorkflow` запускается с поисковым атрибутом `SA_AGENT = "watch"`

#### Scenario: Инициализация поисковых атрибутов стенда
- **WHEN** выполняется скрипт `temporal-init.sh` для namespace установки
- **THEN** в namespace присутствует ключевой поисковый атрибут `space` наряду с `tenant`, `owner`, `kind`, `status`, `agent`

### Requirement: Агрегированная сводка пространства без имён файлов
Space-сервис SHALL предоставлять внутренний эндпоинт `GET /v1/internal/spaces/:tenant/:spaceId/summary`, доступный только по `technicalTokens`, который возвращает `{ spaceId, usedBytes, maxBytes, fileCount, artifactCount, activeGrantCount }` без имён и содержимого файлов (концепт observability 4.3).

#### Scenario: Запрос сводки с техническим токеном
- **WHEN** сервис с валидным техническим токеном запрашивает `GET /v1/internal/spaces/{tenant}/{spaceId}/summary` для существующего пространства
- **THEN** ответ `200` содержит только `spaceId`, `usedBytes`, `maxBytes`, `fileCount`, `artifactCount` и `activeGrantCount`

#### Scenario: Запрос без технического токена
- **WHEN** к `GET /v1/internal/spaces/{tenant}/{spaceId}/summary` обращаются без токена или с пользовательским токеном полномочий
- **THEN** сервер отвечает `401` и не раскрывает состояние пространства

#### Scenario: Несуществующее пространство
- **WHEN** запрашивается сводка для отсутствующего `tenant`/`spaceId`
- **THEN** сервер отвечает `404 not_found`
