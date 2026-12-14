# Протокол клиент↔шлюз

Для разработчиков клиентов megabrain2 (десктоп, веб, мобильный). Схемы всех сообщений — пакет `@megabrain/contracts` (`ClientMessage`, `ServerMessage`, `LOCAL_TOOL_SCHEMAS`); этот документ объясняет, как ими пользоваться. Требования — спеки `client-gateway` и `device-tools-bridge` в `openspec/changes/stage-1-runtime-skeleton/specs/`.

## Подключение

- Адрес: `wss://<шлюз>/ws`. Подпротокол `megabrain.v1`.
- Сессионный токен cortex — в заголовке `Authorization: Bearer <токен>`. Браузерный WebSocket заголовков не задаёт: тогда токен передаётся вторым подпротоколом `bearer.<токен>`.
- Без токена, с недействительным или истёкшим токеном шлюз отвечает на upgrade `401`; токен отозванного устройства — `403`.
- Когда срок токена истекает при открытом соединении, шлюз присылает `error` с кодом `auth_expired` и закрывает соединение кодом `4401`: нужно обновить токен у cortex и подключиться заново.
- Отзыв устройства администратором: `error` с кодом `forbidden` и закрытие кодом `4403`. Клиент удаляет токен и показывает вход.

## Конверт

Каждое сообщение — JSON-объект с полем `type`. Неизвестный тип — `error` с кодом `unknown_type`; нарушение схемы — `error` с кодом `invalid_message` и путём поля в `message`. Соединение после ошибки остаётся открытым.

| Клиент → шлюз | Назначение |
|---|---|
| `client.hello` | Устройство и его локальные инструменты: `protocol`, `deviceId`, `capabilities`, `roots`. Повторный `client.hello` полностью заменяет объявление |
| `stream.resume` | Подписка на поток диалога с позиции после `cursor`; без курсора — с начала хранимого потока |
| `user.message` | Реплика в личный harness или общий тред (`spaceId`, `threadId`, `mentions`, `attachments`); `clientMessageId` защищает от повтора |
| `space.subscribe`, `space.unsubscribe` | Подписка и отписка от потока треда общего пространства (`spaceId`, `threadId`, `cursor?`) |
| `threads.list`, `threads.create`, `threads.read` | Список тредов Space, создание нового треда, чтение истории треда; ответ несёт `requestId` |
| `artifacts.pin` | Закрепление/открепление артефакта в Space (`spaceId`, `artifactId`, `pinned`, `tags?`) |
| `approval.decision` | Решение по запросу согласования; `decisionId` защищает от повтора |
| `task.cancel`, `task.pause` | Управление своей задачей фермы |
| `device.result` | Результат локального инструмента по `callId` |
| `files.list`, `files.upload`, `files.upload.confirm`, `files.download`, `files.write`, `files.delete` | Файлы личного пространства или общего Space (`spaceId?`); `files.write` поддерживает `encoding?: "utf8" \| "base64"` и `expectedSha256?`; ответ несёт тот же `requestId` |
| `conversations.list`, `conversations.read`, `conversations.switch` | Список диалогов, текст диалога, переключение (без `conversationId` — новый диалог); ответ несёт тот же `requestId` |
| `search.query`, `search.context` | Глобальный поиск по личным чатам, активным пространствам, тредам и файлам (`query`, `types?`, `spaceId?`, `limit?`, `offset?`) и загрузка окна контекста вокруг сообщения (`scope`, `messageId`, `seq?`, `radius?`); ответ несёт тот же `requestId` |

| Шлюз → клиент | Назначение |
|---|---|
| `assistant.delta`, `assistant.message` | Фрагменты и готовый ответ (в общих тредах несут `spaceId`, `threadId`, `runId`, `author`); `responseId` связывает их |
| `thread.message` | Человеческая реплика в треде общего пространства с `author` без запуска LLM |
| `assistant.reset` | Частичный ответ `responseId` отменён (повтор вызова модели): убрать накопленный текст |
| `tool.started`, `tool.finished` | Индикатор работы инструмента, без аргументов (в Space несут `spaceId`, `threadId`, `runId`, `author`) |
| `approval.request`, `approval.resolved` | Запрос согласования и его снятие (решён на другом устройстве, отменён, истёк) |
| `task.update`, `notification` | Статус задач и уведомления |
| `stream.snapshot` | Состояние диалога или треда (`spaceId?`, `threadId?`) вместо пропуска, если курсор клиента старше хранимого |
| `device.call` | Вызов локального инструмента на этом устройстве |
| `files.listing`, `files.upload.ready`, `files.uploaded`, `files.download.ready`, `files.written`, `files.deleted` | Ответы на `files.*` (`SpaceFile` включает опциональное поле `sha256`) |
| `conversations.listing`, `conversations.transcript`, `conversations.switched` | Ответы на `conversations.*`; текст диалога — только реплики пользователя и ассистента |
| `threads.listing`, `thread.created`, `thread.transcript`, `artifact.pinned` | Ответы на `threads.*` и `artifacts.pin` |
| `search.results`, `search.context.result` | Результаты глобального поиска (`totalByCategory`, `hits` с безопасными plain-text сниппетами и диапазонами подсветки, `hasMore`) и окно сообщений вокруг `focusMessageId` (`messages`, `hasOlder`, `hasNewer`) |
| `conversation.switched` | Событие потока: harness сменил текущий диалог, устройство запрашивает его текст через `conversations.read` |
| `error` | Ошибка с кодом из `ErrorCode` |

## Поток и курсор

У каждого события потока есть `cursor`. Клиент хранит курсор последнего полученного события и после разрыва отправляет `stream.resume { cursor }` — шлюз отдаёт всё после него, без пропусков и повторов. Если курсор старше хранимого (поток хранится 7 дней и не длиннее 10 000 событий), приходит `stream.snapshot` с диалогом, ожидающими согласованиями и курсором, с которого поток продолжается.

`device.call` в поток не входит: курсора у него нет, при `stream.resume` он не повторяется и приходит только устройству-адресату.

## Устройство и локальные инструменты

- `deviceId` в `client.hello` должен совпадать с `device_id` сессионного токена (устройство регистрирует cortex при входе). Иначе — `error` с кодом `device_mismatch`, локальные инструменты не включаются. Токен без `device_id` даёт диалог без локальных инструментов.
- Файл адресуется парой «папка из `roots` + относительный путь». Аргументы и результаты — `LOCAL_TOOL_SCHEMAS`.
- Вызов исполняет устройство, с которого пришла текущая реплика.
- `fs.upload`: в аргументах `device.call` — временная ссылка загрузки; клиент загружает файл и возвращает размер и SHA-256. Подтверждает загрузку платформа.

### Сроки моста (задача 10.7)

| Значение | Где задано | Величина |
|---|---|---|
| Срок ответа устройства (`deadline` в `device.call`) | `deviceTools({ callTimeoutMs })` | 25 с |
| Таймаут activity очереди `device` | `QUEUE_ACTIVITY_OPTIONS.device` | 30 с, без повторов |
| Сколько клиент хранит результат по `callId` для повторной отправки | Клиент | Не меньше 120 с — больше таймаута activity |
| Предел размера результата | `maxDeviceResultBytes` шлюза | 512 КБ; больше — ошибка `too_large`, целый документ — через `fs.upload` |

Повторный `device.result` с тем же `callId` безопасен: шлюз принимает результат один раз.

## Пример сессии

Сообщения клиента по порядку (пример воспроизводится тестом `packages/gateway/src/protocol-doc.int.test.ts`):

```jsonl
{"type":"client.hello","protocol":1,"deviceId":"dev-1","capabilities":["fs.search","fs.read"],"roots":[{"id":"r1","name":"Договоры","path":"/home/user/Договоры"}]}
{"type":"stream.resume"}
{"type":"user.message","clientMessageId":"m-1","text":"Найди договоры с поставщиком Ромашка"}
{"type":"device.result","callId":"harness/acme/user:42#call-1","ok":true,"result":{"matches":[{"path":"Ромашка/договор.pdf","kind":"file"}],"truncated":false}}
{"type":"approval.decision","requestId":"harness/acme/user:42|call-2","decisionId":"d-1","decision":"approve"}
{"type":"stream.resume","cursor":"1796640000000-0"}
```

Ответы шлюза в такой сессии: поток `tool.started`/`tool.finished`, `device.call` для `fs.search`, `assistant.delta` и `assistant.message`, при необходимости `approval.request` и `approval.resolved`.

## Совместные пространства (Collaborative Spaces)

- Клиент остаётся подписан на личный harness (`stream.resume`), запрашивает треды (`threads.list`, `threads.create`, `threads.read`) и для каждого открытого треда общего пространства отправляет `space.subscribe { spaceId, threadId, cursor? }` (и `space.unsubscribe` при закрытии вкладки).
- События треда идут в поток `thread/{tenant}/{spaceId}/{threadId}` и всегда несут `spaceId`, `threadId` и атрибуцию `author: { kind, id, name, agentVersion? }`.
- Сообщения `user.message { spaceId, threadId }` без упоминания `agent:{id}` в `mentions` транслируются в `thread.message` без вызова LLM. При вызове `@agent` локальные инструменты `fs.*` и `device.call` в Space не выдаются.
- Присутствие участников в Space отслеживается в Redis `mb:space-presence:{tenant}:{spaceId}`; при отзыве доступа (`space.member_removed`, `space.member_role_changed`, `space.archived` из `mb.cortex.events`) шлюз немедленно сбрасывает кэш ролей и отписывает затронутые потоки.
- Операции с файлами `files.* { spaceId }` проверяют роль участника в Cortex (`/internal/v1/spaces/{spaceId}/members/{userId}`): `owner`/`editor` могут загружать, удалять и вызывать `artifacts.pin`; `viewer` ограничен чтением и скачиванием (`403 forbidden` на запись).

## Внутренний API Cortex для Spaces (проверяется `@megabrain/cortex-stub`)

- `GET /internal/v1/spaces/{spaceId}` — метаданные и ростер (`agents`, `connections` с `allowedTools`).
- `GET /internal/v1/spaces/{spaceId}/members/{userId}` — роль участника и короткоживущий ES256 `spaceToken` (`space_id = "shared:{spaceId}"`, `space_role`).
- `GET /internal/v1/users/{userId}/spaces` — список доступных Space пользователя (`id`, `title`, `role`, `status`, опциональные `slug`, `description`).
- `POST /internal/v1/runs` — опциональные `spaceId`, `threadId`, `clientFacing`, `dataSources`; при наличии `spaceId` токен полномочий содержит `space_id`, `space_role` и не содержит `fs.*`.
- События `mb.cortex.events`: `space.member_removed`, `space.member_role_changed`, `space.roster_changed`, `space.archived`.

## Генерация HTML-страниц (`page-builder`, концепт §11.5.1)

- **`page.progress` (сервер → клиент, долговечное событие `StreamEvent` с `cursor`):** публикуется в родительский поток (личный harness или тред Space) во время работы делегированного `page-builder`, воспроизводится на `stream.resume { cursor }` и дедуплицируется по курсору. Поля: `runId` (дочерний запуск), `parentRunId`, `phase` (`analyze | plan | generate | behavior | check | visual | snapshot | done | failed`), `iteration`, `maxIterations` (1..8, по умолчанию 8), опциональные `message`, `plan: { title, sections }`, `checks: { errors, warnings }`, `behavior: { passed, total }`, `review: { overall (0..5), pass }`, `thumbnail` (Space-путь внутри `artifacts/` или растровый `data:image/(png|jpeg|webp);base64,...` ≤ 512 КБ; SVG и `http(s)://` запрещены), а также `spaceId`, `threadId`, `author`.
- **`tool.finished.artifact.page` (опциональное расширение):** при завершении `registry:page.create@1` с сохранённым HTML-артефактом карточка артефакта включает `page: { sha256, status: "passed" | "passed_with_warnings" | "best_effort", electron: "45.7.0", reportPath?, kind? }`. Клиент открывает HTML в изолированной правой 60% сплит-панели и сверяет `electron` с локальной версией. Обычные артефакты без поля `page` полностью совместимы.

## Глобальный поиск (`workspace-search`, концепт §11.10)

- **`search.query` → `search.results`:** клиент отправляет `{ type: "search.query", requestId, query, types?, spaceId?, limit?, offset? }` (`query` 1..200 символов после trim, `limit` 1..50 по умолчанию 20, `offset >= 0` по умолчанию 0). Шлюз определяет допустимые области (`personal:{userId}` и активные `shared:{spaceId}` из Cortex) строго на сервере, сопоставляет сами пространства по `title`/`slug`/`description` в памяти, объединяет с двуязычным FTS+trigram поиском по `search_documents` и отвечает `search.results { requestId, query, totalByCategory: { spaces, chats, threads, files }, hits, hasMore }`. При `spaceId = "personal"` поиск ограничен личным пространством; при чужом/архивном `spaceId` возвращается пустой список без раскрытия существования пространства; если индекс не подключён — `error` с кодом `unavailable` и `ref = requestId`.
- **`search.context` → `search.context.result`:** клиент запрашивает окно контекста вокруг сообщения `{ type: "search.context", requestId, scope: "personal" | "space", spaceId?, conversationId?, threadId?, messageId, seq?, radius? }` (`radius` 1..100, по умолчанию 25). Шлюз проверяет права (личный harness или активное членство в Space) и возвращает `search.context.result { requestId, scope, spaceId?, conversationId?, threadId?, focusMessageId, messages, hasOlder, hasNewer }`.
- **Безопасность сниппетов:** поля `title` и `snippet` в `SearchHit` всегда содержат обычный текст без сырого HTML; позиции подсветки передаются в `titleHighlights` и `snippetHighlights` (`{ start, end }[]`).

## Структурированные документы Word (`.docx`, концепт §11.5.2)

- **`files.write` → `files.written` (`encoding`, `expectedSha256`, `SpaceFile.sha256`):** клиент может записывать как текстовые (`encoding: "utf8"` по умолчанию, до `2_000_000` символов), так и бинарные файлы (`encoding: "base64"`, строка до `14_000_000` символов, декодированный буфер до `10_485_760` байт). Опциональное поле `expectedSha256` (64 hex-символа) включает оптимистическую блокировку: при успехе `files.written` (а также `files.listing` и `files.uploaded`) возвращает `SpaceFile` с актуальным `sha256`; при конкурентном изменении (HTTP `409` от Space) шлюз отправляет `error { code: "conflict", message, ref: requestId }` без разрыва соединения. Лимит фрейма WebSocket шлюза — `20 MiB`.
- **`tool.finished.artifact.doc` (опциональное расширение):** при завершении `registry:doc.create@1` или `registry:doc.edit@1` с сохранённым `.docx` карточка артефакта включает `doc: { pageCount?, wordCount, sectionsCount, fidelity: "lossless" | "imported", visualStatus?: "passed" | "skipped" | "warnings", visualIssues? }`. Существующие события `tool.finished` без `artifact.doc` полностью совместимы.

## Возобновляемые квоты токенов (`token-quotas`)

- **`error` с кодом `"quota_exceeded"`:** при отклонении запуска или хода из-за исчерпанной квоты шлюз отправляет `{ type: "error", code: "quota_exceeded", message, ref?, quota: { scope, window, limit, used, remaining: 0, resetsAt, departmentName? } }`.
- **`quota.exceeded` (сервер → клиент, долговечное событие `StreamEvent` с `cursor`):** публикуется в поток личного диалога или треда Space при жёстком стопе по квоте, воспроизводится на `stream.resume` и содержит `quota: QuotaExceededDetail`, опциональное `message` и контекст `spaceId`/`threadId`/`author`.
