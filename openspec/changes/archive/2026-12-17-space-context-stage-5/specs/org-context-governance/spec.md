# Spec Delta: org-context-governance

## Purpose

Определяет управление корпоративными контекстами уровней Департамента (`dept:{id}`) и Компании (`company:{tenant}`), кураторские метаданные (`verified`, `expires_at`, `sensitivity`, `rules`), явную публикацию вверх (`promote`) и metadata-only служебный API в `@megabrain/space` для Cortex Admin Console (концепт контекстов 4, 6, 7, 12).

## ADDED Requirements

### Requirement: Изолированное хранение и доступ к org-скоупам `dept:{id}` и `company:{tenant}`
`toSpaceId`, `ObjectStore.key`, `CreateSpaceRequest` и `SpaceServer` SHALL корректно обрабатывать скоупы `dept:{id}` и `company:{tenant}` без подмены префикса на `personal:`. Обычные пользователи SHALL видеть org-контексты своей ветки `Department.ancestors[]` и Компании строго в режиме `readOnly: true` без права их изменять (концепт контекстов 6, 7).

#### Scenario: Создание корпоративного контекста и чтение его файла сотрудником
- **WHEN** куратор создаёт контекст уровня `company` (`company:acme`) и добавляет файл `docs/policy.pdf`, а сотрудник в Space `spc_1` запрашивает `POST /v1/context/blocks` или `POST /v1/context/table` с `sourceScope = "company:acme"`
- **THEN** `ObjectStore.key` хранит файл под префиксом `acme/company:acme/...` (без `personal:`), а сервер разрешает чтение по `plan.allowedScopes.includes("company:acme")`
- **AND** попытка обычного сотрудника изменить, удалить или переименовать org-контекст отклоняется с `403`

#### Scenario: Адаптивные чипы Департамента и Компании в `GET /v1/contexts/active`
- **WHEN** у пользователя `dept_ancestors = [1, 7]`, при этом опубликованный контекст есть у департамента `7` (но не у `1`) и у `company:acme`
- **THEN** `listActiveContexts` возвращает `hasDepartmentContext = true`, `hasCompanyContext = true` и чипы для `dept:7` (с `contextId`, `sourceScope`, `label`, `verified`) и `company:acme`
- **AND** если ни у одного департамента из `dept_ancestors` нет ни активных контекстов, ни готовых `indexed_sources`, `hasDepartmentContext = false` и чип департамента не возвращается

### Requirement: Курация метаданных (`verified`, `expires_at`, `sensitivity`, `rules`) с сохранением при переиндексации
Система SHALL предоставлять служебные эндпоинты `/v1/internal/contexts/:tenant*` и `/v1/internal/context-sources/:tenant` (под техническим токеном Cortex) для создания, просмотра, курации (`verified`, `expires_at`, `sensitivity`, `rules`, `isDefault`, `archived`), отзыва шарингов и явной публикации вверх (`promote`). Переиндексация файла MUST NOT сбрасывать ранее выставленные `verified`, `sensitivity` и `expires_at` (концепт контекстов 6, 7, 12).

#### Scenario: Проставление `verified`, `sensitivity` и `expires_at` синхронизирует `indexed_sources` и `context_chunks`
- **WHEN** Cortex вызывает `PATCH /v1/internal/context-sources/acme` с `{ scope: "company:acme", sourceKind: "file", sourceId: "docs/reglament.pdf", verified: true, sensitivity: "confidential", expiresAt: "2027-01-01T00:00:00Z" }`
- **THEN** в одной транзакции обновляются `mb_context.indexed_sources` и все активные строки `mb_context.context_chunks` для этого источника
- **AND** при последующем запуске `ingestSourceWorkflow` / `reindexContextWorkflow` без явной передачи этих полей кураторские метаданные сохраняются

#### Scenario: Явная публикация вверх (`promote`) из Space в контекст Департамента или Компании
- **WHEN** куратор вызывает `POST /v1/internal/contexts/acme/:targetContextId/promote` для публикации источника из `shared:spc_1` в `company:acme` с `verified: true`
- **THEN** ссылка добавляется в целевой org-контекст и применяются кураторские атрибуты без автоматического раскрытия остальных файлов Space `spc_1`

### Requirement: Строгая двухконтурная приватность служебного Governance API
Все служебные эндпоинты `/v1/internal/contexts/:tenant*` и `/v1/internal/context-sources/:tenant` MUST возвращать только метаданные (идентификаторы, уровни, скоупы, счётчики, статусы, флаги `verified`/`sensitivity`/`expiresAt`, список ссылок участников и шарингов) и MUST NOT возвращать текст документов, чанки, сниппеты или эмбеддинги (концепт контекстов 4).

#### Scenario: Служебный список контекстов и источников не содержит контента
- **WHEN** Cortex запрашивает `GET /v1/internal/contexts/acme` и `GET /v1/internal/context-sources/acme`
- **THEN** ответы содержат только структурные метаданные и не включают поля `body`, `text`, `snippet`, `embedding` или сырое содержимое файлов
