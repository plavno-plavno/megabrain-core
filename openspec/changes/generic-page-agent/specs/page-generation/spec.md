# Spec Delta

## Purpose

Системный агент генерации страниц (`page-builder`), единый инструмент делегирования `registry:page.create@1`, визуальное VLM-ревью `registry:page.review@1`, модель полномочий `systemOnly`, сохранение артефактов в Space и события прогресса в протоколе `megabrain.v1`.

## ADDED Requirements

### Requirement: Шестифазный цикл системного агента `page-builder` в `AgentWorkflow`
Системный агент `page-builder` («Конструктор страниц», `origin: "platform"`, `kind: "system"`) SHALL исполняться универсальным Temporal `AgentWorkflow` в режиме фермы поверх `AiSdkModelPort` (без LangGraph), последовательно выполняя фазы `analyze → plan → generate → behavior → check → visual → snapshot` с итеративным исправлением дефектов в пределах `maxIterations` (концепт 8.1, 11.5.1 (новый)).

#### Scenario: Полный успешный цикл генерации
- **WHEN** запускается `page-builder` с запросом на аналитический дашборд и входными данными
- **THEN** агент загружает данные и релевантный скилл (`analyze`), сохраняет план (`plan`), пишет код и собирает бандл (`generate`), прогоняет сценарии (`behavior`), детерминированные проверки (`check`), VLM-ревью (`visual`) и публикует проверенный HTML (`snapshot`)

#### Scenario: Итерация исправления после дефекта
- **WHEN** на фазе `behavior`, `check` или `visual` выявляются ошибки или оценка ревью ниже порога, а `iteration < maxIterations`
- **THEN** агент вносит правки в код и возвращается в фазу `generate` с новой сборкой и повторным прохождением шлюзов

#### Scenario: Исчерпание бюджета итераций
- **WHEN** `iteration` достигает `maxIterations`, а шлюзы качества не пройдены
- **THEN** агент либо публикует лучший собранный вариант через `page.snapshot@1 { force: true }` со статусом `best_effort`, либо завершается со статусом `failed` без публикации сломанной сборки

### Requirement: Персистенция плана страницы как артефакта запуска
На фазе `plan` агент `page-builder` SHALL сформировать структурированный план (TL;DR/нарратив, секции или слайды, компоненты и графики, сценарии взаимодействия, viewports и выбранные скиллы) и сохранить его как артефакт запуска в Space до начала генерации кода (концепт 11.5, 11.5.1 (новый)).

#### Scenario: Сохранение плана перед генерацией
- **WHEN** агент завершает фазу `analyze` и переходит к `plan`
- **THEN** в папке запуска Space сохраняется структурированный артефакт `plan.json` и публикуется событие прогресса с `phase: "plan"`

#### Scenario: Обновление плана в режиме доработки `revise`
- **WHEN** `page.create@1` вызван с параметром `revise: { artifactRef, instructions }`
- **THEN** агент читает исходный артефакт по гранту, включает необходимые правки в новый `plan.json` и сохраняет обновлённую версию страницы новым артефактом

### Requirement: Единый инструмент делегирования `registry:page.create@1`
Встроенный инструмент `registry:page.create@1` (очередь `system`) SHALL принимать канонический вход (`brief`, `kind?`, `title?`, `data?`, `locale?`, `revise?`, `maxIterations?`), идемпотентно запускать дочерний `AgentWorkflow` агента `page-builder` и возвращать `{ status, artifact?, report?, iterations, summary, childRunId }` с `summary` не длиннее 1000 символов (концепт 7.1, 11.5.1 (новый)).

#### Scenario: Делегирование из личного harness или доменного агента
- **WHEN** клиентский агент вызывает `registry:page.create@1` с `brief`, `kind: "report"` и массивом `data`
- **THEN** инструмент запускает дочерний `AgentWorkflow` (`page-builder`), дожидается его завершения с периодическим heartbeat и возвращает канонический результат с путями `.html` и `.report.json`

#### Scenario: Идемпотентность при повторе activity
- **WHEN** воркер очереди `system` перезапускается во время ожидания `page.create@1` и Temporal повторяет вызов с тем же `idempotencyKey`
- **THEN** инструмент подключается к уже идущему дочернему workflow с тем же детерминированным `childRunId` вместо создания дубликата

#### Scenario: Проброс отмены родительского запуска
- **WHEN** пользователь отменяет родительский запуск или приходит событие отзыва прав во время работы `page.create@1`
- **THEN** инструмент отправляет сигнал отмены дочернему workflow `page-builder`, гасит временные гранты и освобождает сессию песочницы

### Requirement: Полномочия `systemOnly` и минимальные временные гранты данных
Низкоуровневые инструменты `page.{write_files,load_data,build,behave,check,review,snapshot}@1` MUST регистрироваться с признаком `systemOnly: true` и быть доступны только `page-builder`; при делегировании через `page.create@1` дочерний запуск SHALL получать временные Space-гранты только на переданные `data`/`revise.artifactRef`, гасящиеся по завершении, без доступа к `fs.*` и внешним MCP (концепт 11.6, 11.5.1 (новый); концепт cortex 5).

#### Scenario: Запрет прямого использования `systemOnly`-инструментов
- **WHEN** обычный клиентский агент пытается запросить или вызвать `registry:page.build@1` или `registry:page.snapshot@1`
- **THEN** инструмент не выдаётся ему в токене полномочий и его вызов отклоняется с `denied`

#### Scenario: Делегирование `page-builder` при наличии `page.create@1` у родителя
- **WHEN** родительский агент, имеющий `registry:page.create@1`, запускает дочерний `page-builder` с `parentRunId`
- **THEN** cortex (и `cortex-stub`) авторизует `page-builder` с ровно 7 его системными `page.*@1` (`riskClass: "read"`, `approval: "never"`; runtime добавляет `skill.load` и `image.analyze`) и областью `space_access` без `space.save_artifact@1`, `page.create@1`, MCP, `web.fetch` и `fs.*`

#### Scenario: Временные гранты и работа в общем Space
- **WHEN** `page.create@1` вызывается с файлами `data` из личного пространства или общего Space (`spaceId` задан)
- **THEN** для `childRunId` создаются read-гранты только на указанные пути в соответствующем пространстве, а после завершения `childRunId` все его гранты немедленно гасятся

### Requirement: Визуальное VLM-ревью `registry:page.review@1`
Инструмент `registry:page.review@1` (очередь `llm`, `systemOnly: true`) SHALL читать скриншоты из S3, оценивать страницу через существующий vision-резолвер по 8 критериям 1–5 (`hierarchy`, `alignment`, `spacing`, `typography`, `color`, `dataViz`, `consistency`, `density`) и критериям `kind`, считать `pass: true` при `overall >= 4` и минимуме `>= 3`, и записывать доверенный вердикт для `buildHash` в автомат шлюзов (концепт 11.5.1 (новый), 12; ARCHITECTURE.md §3.5).

#### Scenario: Прохождение визуального ревью
- **WHEN** vision-модель возвращает валидную оценку со средним `overall >= 4` и всеми 8 критериями `>= 3`, а специфические проверки `kind` пройдены
- **THEN** `page.review@1` возвращает `pass: true`, фиксирует доверенный вердикт для данного `buildHash` в состоянии сессии и публикует `page.progress` с `phase: "visual"` и `{ overall, pass: true }`

#### Scenario: Провал ревью по одному слабому критерию
- **WHEN** `overall` равен 4.1, но критерий `spacing` оценён на 2 из 5
- **THEN** `page.review@1` возвращает `pass: false` с конкретными замечаниями по `spacing` и `page.snapshot@1` продолжает отклонять публикацию без `force: true`

#### Scenario: Недоступность vision-модели
- **WHEN** ни одна настроенная vision-модель недоступна или возвращает неустранимую ошибку
- **THEN** `page.review@1` возвращает ошибку `vision_unavailable`, не проставляя прохождение шлюза `review`

### Requirement: Сохранение HTML-артефакта и отчёта качества в Space
При успешном снапшоте `page.snapshot@1` SHALL сохранять рядом в папке запуска Space (`artifacts/{agent}/{run}/`) единый файл `{slug}.html` (`mediaType: "text/html"`, `≤ 10 МБ`) и отчёт `{slug}.report.json` с верхнеуровневыми секциями `manifest` (`buildHash`, `sha256`, `electron`, `chromium`, `iterations`, `status`, `kind`, `skillsUsed`), `build`, `checks`, `behave` и `visual` (концепт 11.5, 11.5.1 (новый)).

#### Scenario: Публикация пары `.html` и `.report.json`
- **WHEN** все шлюзы пройдены (или передан `force: true`) и `page.snapshot@1` публикует сборку
- **THEN** через Space `POST /v1/artifacts` в одной папке запуска создаются `{slug}.html` (`text/html`) и `{slug}.report.json` (`application/json`) с верхнеуровневыми секциями `manifest`, `build`, `checks`, `behave`, `visual` и согласованными `sha256`, `buildHash` и `electron: "45.7.0"`

#### Scenario: Приём самодостаточного HTML до 10 МБ сервисом Space
- **WHEN** `page.snapshot@1` отправляет в Space `POST /v1/artifacts` однофайловый HTML размером до 10 МБ
- **THEN** Space-сервис принимает тело запроса без ошибки превышения лимита тела и сохраняет объект и карточку артефакта

### Requirement: События `page.progress` и расширение `tool.finished.artifact` в протоколе `megabrain.v1`
Протокол `megabrain.v1` SHALL поддерживать долговечное событие потока `page.progress` с курсором (публикуется в родительский Redis Stream без трансляции внутренних шагов `page-builder`; `thumbnail` — только Space-путь `artifacts/...` или растровый `data:` URI ≤ 512 КБ) и опциональное поле `page` в `tool.finished.artifact` при завершении `page.create@1` (концепт 4.2, 11.5.1 (новый)).

#### Scenario: Публикация прогресса фаз в родительский поток
- **WHEN** дочерний `page-builder` переходит по фазам `analyze`, `plan`, `generate`, `behavior`, `check`, `visual`, `snapshot`, `done`
- **THEN** в родительский `streamKey` (личный harness или тред Space) публикуются долговечные события `page.progress` с `cursor`, `runId`, `parentRunId`, `phase`, `iteration`, `maxIterations`, а также опциональными `message`, `checks`, `review` и `thumbnail` (путь `artifacts/...` либо растровый `data:image/(png|jpeg|webp);base64,...` ≤ 512 КБ, без `http(s)://` и SVG)
- **AND** внутренние `assistant.delta` и `taskResultSignal` дочернего запуска не дублируются в родительский чат

#### Scenario: Карточка артефакта в `tool.finished` после `page.create@1`
- **WHEN** `registry:page.create@1` завершается со статусом `passed`, `passed_with_warnings` или `best_effort` и сохранённым HTML-артефактом
- **THEN** родительский `AgentWorkflow` публикует `tool.finished` с `artifact: { path, title, mediaType: "text/html", page: { sha256, status, electron, reportPath, kind } }`

#### Scenario: Обратная совместимость и догон потока
- **WHEN** клиент переподключается через `stream.resume { cursor }` во время генерации страницы или агент сохраняет обычный не-HTML артефакт через `space.save_artifact`
- **THEN** события `page.progress` воспроизводятся по курсору наравне с остальными `StreamEvent`, а `tool.finished.artifact` без поля `page` остаётся валидным
