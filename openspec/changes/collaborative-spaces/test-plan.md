# Test Plan

Что проверяется и по каким условиям принимается change `collaborative-spaces`. Каждый сценарий спецификации `collaborative-spaces` подтверждается автотестом или явно отнесён к ручной проверке.

## Уровни тестов

| Обозн. | Уровень | Что проверяет | Инструменты и стенд | Когда запускается |
|---|---|---|---|---|
| М | Модульный | Построение S3-ключей `ObjectStore.key`, фильтрация локальных `fs.*` инструментов при заданном `spaceId` | Vitest (`packages/space`, `packages/activities`) | Каждый коммит |
| К | Контрактный | Zod-схемы `protocol.ts` (`space.subscribe`, `user.message`, `files.*`, `threads.*`, `artifacts.pin`, `author`), `space.ts`, `cortex.ts` (`CapabilityTokenClaims`, `AuthorizeRunRequest`, `CortexEvent`) | Vitest (`packages/contracts`) | Каждый коммит |
| W | Тест workflow | `SpaceThreadWorkflow` с подменёнными activity: переписка без LLM, `@agent` запуск, `othersJoinedTurn`, `Continue-As-New` с выгрузкой в S3, реакция на отмену | Vitest + `@temporalio/testing` (`TestWorkflowEnvironment.createTimeSkipping`) | Каждый коммит |
| И | Интеграционный | Миграция `002_shared_spaces.sql` и RLS `space_scoped`, ролевые права `owner`/`editor`/`viewer` в `@megabrain/space`, мультиплексированный `StreamHub` в шлюзе, Redis `mb:space-presence`, обработка `mb.cortex.events` с `SA_SPACE` и `cortex-stub` | Vitest `--project integration` + локальный стенд (`pnpm stand:up`) | CI на PR и перед слиянием |
| Э | Сквозной | Сквозной сценарий совместного Space с реальными `megabrain-cortex` и `megabrain-client` (протокол, авторизация `User ∩ Agent ∩ Space`, стриминг двум участникам и отзыв) | Общий стенд трёх приложений | Перед приёмкой фазы 1 |

Правила именования тестов: `<capability>: <название сценария>` (например, `collaborative-spaces: Обмен сообщениями коллег без вызова агента`).

## Исполнители

- Автотесты уровней М, К, W и И пишут и поддерживают разработчики `megabrain-core` в рамках задач соответствующих групп.
- Сквозные сценарии уровня Э проверяются совместно с командами `megabrain-cortex` и `megabrain-client` на общем стенде.
- Приёмку change подписывает технический руководитель после зелёного `pnpm check`, `pnpm test:int` и проверки сквозного сценария в общем стенде.

## Матрица трассировки

### collaborative-spaces

| Требование | Сценариев | Уровень | Задачи |
|---|---|---|---|
| Изоляция личных и общих пространств в БД | 2 | И | 2.1, 2.4 |
| Совместимая структура ключей в объектном хранилище | 1 | М, И | 2.1, 2.4 |
| Ролевой доступ участников к файлам и артефактам | 2 | И | 2.2, 2.4 |
| Закрепление курируемых артефактов пространства | 1 | К, И | 1.2, 2.3, 2.4, 2.5 |
| Бестокенная переписка людей в треде пространства | 1 | W, И | 3.1, 3.4, 6.1 |
| Вызов агента в треде пространства | 3 | W, И | 3.2, 3.4, 6.1 |
| Изоляция локальных устройств в общих пространствах | 1 | М, W | 3.3, 3.4 |
| Мультиплексированные подписки и расширение протокола | 2 | К, И | 1.3, 4.1, 4.4, 4.5 |
| Атрибуция автора в сообщениях и событиях потока | 1 | К, W, И | 1.3, 3.2, 4.1, 4.4 |
| Присутствие участников в пространстве | 1 | И | 4.2, 4.4 |
| Реакция на события управления пространством из Cortex | 2 | К, И | 1.3, 5.1, 5.2, 5.3 |

## Ручные проверки

| Сценарий | Почему не автотест | Как проверяется |
|---|---|---|
| Совместная сессия двух реальных клиентов (`megabrain-client`) с настоящим `megabrain-cortex` | Кросс-репозиторная визуальная проверка рендера карточек авторов, переключения веток и живого присутствия | На общем стенде открыть Space в двух экземплярах `megabrain-client` под учётками `editor` и `viewer`, обменяться сообщениями, вызвать `@agent`, закрепить артефакт и убедиться, что `viewer` не может загружать/закреплять, а `editor` получает обновление в реальном времени |

## Сквозные сценарии

| Сценарий | Приложения | Наблюдаемый результат |
|---|---|---|
| Сотрудничество в треде без лишнего расхода токенов и вызов `@agent` | `megabrain-client` ↔ `megabrain-core` (Gateway + SpaceThreadWorkflow + AgentWorkflow + `@megabrain/space`) ↔ `megabrain-cortex` | Два коллеги обмениваются репликами без вызовов модели; тег `@agent` с вложением авторизуется в Cortex с `spaceId`/`threadId`, агент получает доступ только к вложению без `fs.*` и стримит ответ с `author` обоим подключённым клиентам; затем `editor` закрепляет артефакт |
| Исключение участника из Space во время работы | `megabrain-cortex` (`mb.cortex.events`) → `megabrain-core` (Worker + Gateway) → `megabrain-client` | После `space.member_removed` активные запуски исключённого пользователя в этом Space отменяются по `SA_SPACE`, а шлюз закрывает его `space.subscribe` поток и отклоняет последующие запросы |

## Критерии приёмки

1. `pnpm check` (`tsc -b`, `eslint`, `redocly lint docs/api/space.openapi.json`, `vitest run --project unit`) проходит с 0 ошибок.
2. `pnpm test:int` проходит полностью, включая `space.int.test.ts` (после `002_shared_spaces.sql`), `protocol-doc.int.test.ts`, `gateway.int.test.ts` и `cortex-events.int.test.ts`.
3. Существующие личные пространства (`personal:{userId}`) и личный `harness` работают без регрессий и без повторной загрузки S3-объектов.
4. Запуски агентов в общем Space никогда не содержат `fs.*` инструментов в `RunSetup.tools`.
5. `openspec validate collaborative-spaces --strict` не выдаёт ошибок и предупреждений.

## Данные и стенды

- Локальный стенд (`pnpm stand:up`): Temporal (с зарегистрированным атрибутом `space`), Postgres (`megabrain_space` с применёнными `001_space.sql` и `002_shared_spaces.sql`), MinIO/S3, Redis, Redpanda.
- Фикстуры:
  - `@megabrain/cortex-stub` с мок-пространством `shared:spc_romashka`, участниками (`owner`, `editor`, `viewer`), списком разрешённых агентов и эмуляцией `POST /internal/v1/runs` + `mb.cortex.events`;
  - предзагруженная БД с личным пространством `001_space.sql` для проверки backfill в `002_shared_spaces.sql`;
  - `ScriptedLanguageModel` и тестовый `StreamHub` с двумя одновременными подключениями разных пользователей.
