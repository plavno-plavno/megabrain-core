# Контракт megabrain-cortex для runtime

Задача 3.4. Владелец контракта — megabrain-cortex; здесь он записан со стороны потребителя (megabrain-core), чтобы обе стороны проверялись одними схемами и одним набором контрактных тестов.

| Что | Где в коде |
|---|---|
| Схемы токенов, внутреннего API и событий | `@megabrain/contracts/cortex` (`packages/contracts/src/cortex.ts`) |
| Контрактные тесты (не зависят от тестового фреймворка) | `@megabrain/contracts/cortex-contract` (`CORTEX_CONTRACT_CASES`, `CORTEX_CONTRACT_FIXTURES`) |
| Таблица сочетания политик `approval` | `@megabrain/contracts` (`combineApproval`, `APPROVAL_COMBINATION_EXAMPLES`) |
| Примеры токена полномочий перечнем и хэшем | `EXAMPLE_CAPABILITY_CLAIMS_LIST`, `EXAMPLE_CAPABILITY_CLAIMS_HASH` |

## Токены

Оба токена — JWT с подписью `ES256`; открытые ключи — `GET /.well-known/jwks.json`, у каждого ключа `kid`. Разные `aud` не дают предъявить один токен вместо другого.

| Токен | `aud` | Срок | Основные claims |
|---|---|---|---|
| Сессионный | `megabrain-session` | 1 час | `sub` (пользователь), `tenant`, `roles`, `pv` (версия политики), `sid`, `device_id` (если вход с зарегистрированного устройства) |
| Полномочий | `megabrain-run` | 5 минут | `sub`, `tenant`, `run_id`, `agent {id, version}`, `tools` **или** `tools_hash`, `limits`, `pv`, опционально `space_id`, `space_role`, `can_run_agents`, `space_access` |

Инструмент в `tools`: `{ key, approval, risk }`. `key` — как в `specTools`: `web.fetch@1`, `mcp:erp/po.create`. `risk` — `read`, `write`, `external`, `irreversible` (чтение, запись, внешняя отправка, необратимое).

`tools_hash` — `sha256:` и SHA-256 от JSON канонического вида: инструменты по возрастанию `key`, каждый как массив `[key, approval, risk]` (`toolsHash`).

## Внутренний API

Префикс `/internal/v1`, аутентификация `Authorization: Bearer <токен технической учётки>`. Ошибки — HTTP-статус и тело `{ code, message }`.

| Метод | Путь | Ответ | Ошибки |
|---|---|---|---|
| GET | `/agents/{agentId}` | `{ id, status, currentVersion }` | 404 `not_found` |
| GET | `/agents/{agentId}/versions/{version}` | `{ agentId, version, spec }` | 404 `version_not_found` |
| GET | `/users/{userId}/agents` | `{ agents: [{ id, title, description, version, origin?, kind? }] }` | — |
| POST | `/runs` `{ runId, userId, agentId, version, parentRunId?, spaceId?, threadId?, clientFacing?, dataSources? }` | `{ token, expiresAt }` | 403 `user_disabled`, `agent_stopped`, `forbidden`; 404 `version_not_found` |
| POST | `/runs/{runId}/renew` `{ token }` | `{ token, expiresAt }` — та же версия агента | 403 `user_disabled`, `agent_stopped` |
| POST | `/runs/{runId}/upgrade` `{ token, version }` | `{ token, expiresAt }` — новая версия | 403 `forbidden`; 404 `version_not_found`; 409 `version_not_published` |
| GET | `/runs/{runId}/permissions?hash=…` | `{ hash, tools }` | 409 `permissions_outdated` |
| GET | `/users/{userId}/contacts` | `{ email, phone, preferredChannel }` | 404 `not_found` |
| GET | `/connections/{connectionId}` | `{ id, url, transport, auth, status }` — секрета нет, только `auth.secretRef` (`путь#поле` в KV хранилища секретов) | 404 `not_found` |

## События `mb.cortex.events`

Общие поля: `id`, `type`, `time`, `tenant`, `pv`. Доставка — хотя бы один раз; runtime обрабатывает событие идемпотентно по `id`.

| `type` | Поля | Реакция runtime |
|---|---|---|
| `user.disabled` | `userId` | Остановить harness, запуски и наблюдения пользователя |
| `user.roles_changed` | `userId` | Сигнал «пересчитать права» затронутым workflow; сброс одобрений `once` |
| `agent.stopped` | `agentId` | Отменить идущие запуски агента |
| `device.revoked` | `userId`, `deviceId`, `revokedAt` | Шлюз закрывает соединения устройства и отклоняет его токены с `iat` ≤ `revokedAt` |
| `connection.closed` | `connectionId` (`mcp:…`) | Убрать инструменты подключения из идущих запусков |

## Сверка с change `stage-1-first-launch` (megabrain-cortex)

Сверено 2026-12-07 со спеками и design cortex. Требования совпадают; расхождения — в уровне детализации, cortex их не фиксировал:

1. **Конкретные адреса, имена claims и коды ошибок** в cortex не заданы (его задачи 6.7, 7.8, 9.7 только требуют описать их). Предложены здесь; cortex принимает или правит их через пакет `contracts`.
2. **Алгоритм подписи.** Cortex требует асимметричную подпись и JWKS (его design, решение 3), но алгоритм не называет. Предложен `ES256`.
3. **Имена событий.** Cortex перечисляет события по смыслу (отключение пользователя, изменение ролей, остановка агента, `device.revoked`, `connection.closed`), имена есть только у двух последних. Предложены `user.disabled`, `user.roles_changed`, `agent.stopped`.
4. **Включение обратно** пользователя или агента событием не сопровождается: runtime реагировать на него не нужно, новые запуски и так получат токен. Если cortex всё же публикует такие события, runtime их пропускает.
5. **Классы риска** у cortex названы по-русски; в контракте — `read`, `write`, `external`, `irreversible`.
6. **Запись MCP-подключения для воркера.** Cortex хранит адрес, транспорт, режим авторизации и ссылку на секрет (`connection-registry`), но выдачу записи runtime не описывает. Добавлен `GET /connections/{id}`; значение секрета воркер читает из хранилища секретов сам.
7. **Повторный запрос набора прав после пересчёта:** cortex требует отдать набор, соответствующий хэшу, либо отказ «набор устарел». В контракте отказ — 409 `permissions_outdated`.

Контрактные тесты (`CORTEX_CONTRACT_CASES`) проходят против заглушки cortex в задаче 4.1 и против настоящего cortex в задаче 14.1.

## Системный агент `page-builder` и инструменты `page.*` (`generic-page-agent`)

- **`POST /internal/v1/tools`:** поддерживает очередь `sandbox` и опциональный признак `systemOnly: boolean`. Все 8 платформенных инструментов (`page.create@1` на `system`, 6 инструментов сборки/проверок на `sandbox`, `page.review@1` на `llm`) имеют фиксированный класс риска `read` (`approval: "never"`).
- **Автоподключение `page.create@1`:** при `POST /internal/v1/runs` с `clientFacing = true` (либо fallback `agentId === "harness" || Boolean(spaceId)`) для несистемного агента при активном `page-builder` cortex включает `page.create@1` в `tools` и `"page-builder"` в claim `can_run_agents`. Не-клиентские запуски (`watch`/CI/headless) и сам `page-builder` инструмент не получают.
- **Контролируемое исключение из `narrowToParent` для `page-builder`:** при `POST /internal/v1/runs` для `agentId = "page-builder"` с `parentRunId` cortex проверяет владельца, отсутствие рекурсии (`parent.agentId !== "page-builder"`), наличие `page.create@1` в правах родителя и статус `page-builder === "active"`, после чего (без пересечения с инструментами родителя) выдаёт ровно 7 системных `page.*@1` (runtime добавляет `skill.load` и `image.analyze`), claim `space_access: { read: dataSources, writePrefix: "artifacts/page-builder/{runId}/" }` и (в Space) `space_role: "agent"`. Инструменты `space.read@1`, `space.save_artifact@1`, `page.create@1`, `fs.*`, `mcp:*` и `web.fetch` в дочерний токен не выдаются.
