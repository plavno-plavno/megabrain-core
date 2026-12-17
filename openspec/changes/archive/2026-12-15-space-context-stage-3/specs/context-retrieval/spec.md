# Spec Delta: context-retrieval

## ADDED Requirements

### Requirement: Разрешение расшаренных `live`/`snapshot` контекстов и фильтр `contextIds` в `EffectiveContextPlan`
`EffectiveContextPlan` SHALL включать активные `context_shares` для целевого Space/треда/диалога с весом `1.15`, поддерживать фильтр `contextIds[]` в `/v1/context/search` и открывать `/v1/context/{read,list,blocks}` для расшаренных источников. В общих Space MUST NOT включаться личные шары `target_type = 'user'`, а хиты из расшаренных контекстов MUST выставлять `containsSharedContext = true` и `untrusted = true` (концепт контекстов 6, 9, 10).

#### Scenario: Поиск и цитирование документа из расшаренного именованного контекста
- **WHEN** контекст `ctx_tender` из Space A расшарен в Space B и агент в Space B вызывает ambient retrieval или `context.search@1` (в том числе с `contextIds: ["ctx_tender"]`)
- **THEN** сервер возвращает релевантные чанки источников `ctx_tender` с весом уровня `1.15`, `untrusted: true` и `containsSharedContext = true`
- **AND** последующий вызов `context.read@1` и предпросмотр `POST /v1/context/blocks` для этого документа работают по активному гранту, а внешний инструмент в том же ходе эскалируется по `untrusted_context`

#### Scenario: Личные шары пользователя не утекают в общий тред Space
- **WHEN** контекст `ctx_private` расшарен лично Елене (`target_type = 'user', target_id = 'user:42'`), и Елена задаёт вопрос агенту в общем Space `spc_team`
- **THEN** `EffectiveContextPlan` в `spc_team` не включает `ctx_private`, пока он не будет явно расшарен в `spc_team` или конкретный тред

#### Scenario: Изоляция при отзыве участника Space (`mb:space-revoked`)
- **WHEN** пользователь удалён из целевого Space B (`space.member_removed` → `mb:space-revoked`)
- **THEN** все запросы `context.search`, `context.read`, `context.blocks` и `contexts.*` в контексте Space B немедленно отклоняются с `403`

### Requirement: Платформенные инструменты `context.save@1` и `context.share@1` с принудительным `approval: always` для шаринга
Runtime SHALL регистрировать в очереди `space` платформенные инструменты `context.save@1` и `context.share@1`, подключаемые в `prepareRun` при наличии в capability-токене. В `planApproval` (`policy.ts`) вызов `context.share@1` MUST всегда возвращать `{ kind: "ask", scope: "call", reason: "policy" }` независимо от `tool.approval` и `onceApproved` (концепт контекстов 9.2, 10).

#### Scenario: Сохранение подборки документов агентом через `context.save@1`
- **WHEN** агент в Space `spc_1` вызывает `context.save@1` с `{ name: "Тендер Ромашка", members: [{ refType: "file", refId: "docs/contract.pdf" }] }` и пользователь подтверждает действие
- **THEN** инструмент создаёт именованный контекст в `shared:spc_1` и возвращает `contextId` и состав участников

#### Scenario: Принудительное согласование при каждом вызове `context.share@1`
- **WHEN** агент вызывает `context.share@1` для передачи контекста в другой Space или чат, даже если в тестовом токене указано `approval: "never"` или ключ присутствует в `onceApproved`
- **THEN** `planApproval` возвращает `{ kind: "ask", scope: "call", reason: "policy" }`, ставя выполнение на паузу до явного подтверждения пользователем
