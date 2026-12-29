# Spec Delta

## ADDED Requirements

### Requirement: Исключение неиндексированного OR body ILIKE из первичного FTS-поиска
Первичный лексический запрос `ContextStore.search()` SHALL опираться только на индексированные `tsv_ru`/`tsv_en`/`tsv_simple` (GIN) и `title ILIKE` (`pg_trgm`) и MUST NOT включать `OR body ILIKE` в основное условие отбора. Ограниченный подстрочный фолбэк по `body` SHALL запускаться только если первичный FTS вернул меньше `limit` записей (концепт контекстов 9.1; аудит 1.2).

#### Scenario: Первичный FTS-поиск не сканирует body при достаточном числе хитов
- **WHEN** выполняется `ContextStore.search()` с запросом, по которому GIN-индексы `tsv_*` возвращают не менее `limit` релевантных чанков
- **THEN** первичный SQL-запрос не содержит предиката `body ILIKE` и дополнительный фолбэк-запрос не выполняется
- **AND** возвращаются релевантные чанки с сохранением ранжирования RRF и фильтров тенанта, скоупа и `excludeConfidential`

#### Scenario: Ограниченный подстрочный фолбэк добирает редкие совпадения
- **WHEN** первичный GIN FTS-запрос возвращает меньше `limit` записей для специфического фрагмента (например, кода или артикула внутри `body`)
- **THEN** хранилище выполняет отдельный ограниченный `ILIKE`-фолбэк по `body` с тем же фильтром тенанта, скоупов, `is_current` и `excludeConfidential`
- **AND** объединяет найденные чанки без дубликатов до лимита выборки

### Requirement: Единое применение excludeConfidential на всех маршрутах датасетов и каталога БД
Все HTTP-маршруты Space-сервиса для каталога БД и датасетов (`POST /v1/context/db-catalog/query`, `GET /v1/context/datasets`, `GET /v1/context/datasets/:datasetId`, `POST /v1/context/datasets/:datasetId/query`) SHALL строить `EffectiveContextPlan` через единый `callerPlan` и MUST исключать источники с `sensitivity = 'confidential'` при `excludeConfidential === true` (концепт контекстов 10; аудит 1.2, 2.2).

#### Scenario: Запрос к датасету с confidential-источником отклоняется при наличии external-инструментов
- **WHEN** агент с capability-токеном `has_external_tools: true` и политикой `blockConfidentialWithExternalTools: true` вызывает `GET /v1/context/datasets`, `GET /v1/context/datasets/:datasetId` или `POST /v1/context/datasets/:datasetId/query` для датасета, помеченного как `confidential`
- **THEN** маршрут формирует `EffectiveContextPlan` с `excludeConfidential: true` через `callerPlan`
- **AND** конфиденциальный датасет скрыт из списка и недоступен для чтения или запроса (HTTP `403` или `404` без утечки строк)

#### Scenario: Поиск по каталогу БД соблюдает excludeConfidential
- **WHEN** вызывается `POST /v1/context/db-catalog/query` с capability-токеном, требующим `excludeConfidential: true`
- **THEN** обработчик использует `callerPlan` вместо инлайнового `buildEffectiveContextPlan`
- **AND** записи каталога БД с классификацией `confidential` исключаются из выдачи
