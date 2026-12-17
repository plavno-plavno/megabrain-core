# Spec Delta: context-retrieval

## ADDED Requirements

### Requirement: Приоритет активного `Verified` (+0.20) и штраф за просроченный `expires_at` (-0.30)
В гибридном поиске (`PostgresContextStore.search` и `InMemoryContextStore.search`) бонус `+0.20` за `verified` SHALL применяться только при неистёкшем сроке (`expires_at IS NULL OR expires_at > now()`). Источники с истёкшим `expires_at <= now()` SHALL получать штраф `-0.30`, не получать бонус `verified` и передавать `expiresAt`/`expired: true` в `ContextSearchHit`, `CitationRef` и `formatAmbientSnippetsBlock` (концепт контекстов 6, 9.1).

#### Scenario: Актуальный `Verified` регламент Компании побеждает локальную копию в Space
- **WHEN** в Space `spc_1` лежит непроверенный локальный черновик с весом уровня `1.10`, а в `company:acme` — канонический регламент с `verified = true` и неистёкшим `expires_at` (вес `1.00 + 0.20 = 1.20`)
- **THEN** при близкой релевантности регламент Компании ранжируется выше локальной копии, а в `CitationRef` и ambient-сниппете передаётся `verified: true`

#### Scenario: Просроченный документ теряет бонус `verified` и получает штраф `-0.30`
- **WHEN** документ в `company:acme` имеет `verified = true`, но `expires_at` в прошлом (`expires_at <= now()`)
- **THEN** поиск применяет штраф `-0.30` вместо бонуса `+0.20`, выставляет `expired: true` в результате и цитате, а `formatAmbientSnippetsBlock` предупреждает модель об устаревании источника

### Requirement: Фильтрация `sensitivity = 'confidential'` по `TenantPolicy.context_policy` и наличию `external` инструментов
`EffectiveContextPlan`, `ContextStore` и `SpaceServer` SHALL учитывать `context_policy` и `has_external_tools` из проверенного capability-токена (включая токены с `tools_hash`). Когда `context_policy.blockConfidentialWithExternalTools !== false` и у запуска есть хотя бы один инструмент с `risk = 'external'`, источники с `sensitivity = 'confidential'` MUST исключаться из `search`, `read`, `list`, `blocks`, `table` и `file-download-url` (концепт контекстов 6, 10, 12).

#### Scenario: Исключение конфиденциального документа при запуске агента с внешними инструментами
- **WHEN** агент запускается с MCP-инструментом `risk = 'external'` (в том числе при `tools_hash`, где токен несёт `has_external_tools: true`) и `context_policy.blockConfidentialWithExternalTools = true`
- **THEN** ни ambient retrieval, ни `context.search@1`, ни `context.read@1` не возвращают чанки из источников с `sensitivity = 'confidential'`
- **AND** при запуске без внешних инструментов тот же пользователь видит этот документ в штатном режиме

#### Scenario: Защита `contexts.share` на целевой департамент в Gateway
- **WHEN** обычный пользователь без кураторских прав вызывает WS `contexts.share` с `targetType = "department"`
- **THEN** Gateway отклоняет запрос с `forbidden`, не позволяя несанкционированно публиковать контекст на целый департамент

### Requirement: Опциональный реранкер (`llm.reranker_model`) поверх топ-25 кандидатов RRF
Система SHALL получать конфигурацию реранкера через `GET /internal/v1/llm-connections/reranker` (`CortexClient.getRerankerConfig`, кэш 30 с, секрет из OpenBao, сброс по событию `llm.reranker_model_changed` без переиндексации). При `enabled = true` поиск `ContextStore.search()` SHALL переранжировать топ-25 кандидатов RRF до финального усечения `limit` с таймаутом и безопасной деградацией к порядку RRF при недоступности или ошибке реранкера (концепт контекстов 5.4, 8.1, 12).

#### Scenario: Переранжирование топ-25 кандидатов и точная запись `retrieval_log`
- **WHEN** в Cortex включён `llm.reranker_model` и выполняется `POST /v1/context/search` с `limit = 6`
- **THEN** `ContextStore.search` передаёт до 25 кандидатов RRF в `RerankerClient`, формирует финальный топ-6 с сохранением флагов `verified`/`expired`, записывает итоговые `chunk_ids` в `mb_context.retrieval_log` и возвращает `reranked: true`

#### Scenario: Таймаут или ошибка сервиса реранкера не ломают поиск
- **WHEN** сервис реранкера отвечает с ошибкой `503` или превышает таймаут `2.5s`
- **THEN** поиск мгновенно деградирует к ранжированию RRF, возвращает валидные чанки с `reranked: false` и не прерывает ответ агента
