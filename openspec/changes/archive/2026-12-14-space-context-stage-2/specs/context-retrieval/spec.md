# Spec Delta: context-retrieval

## ADDED Requirements

### Requirement: Поиск, якорное чтение и цитирование изображений, сканов и выжимок тредов
`POST /v1/context/search`, `POST /v1/context/read`, ambient retrieval и `citations[]` SHALL поддерживать модальности `vision`, `ocr` и `summary` с фильтрацией по `modalities[]`, заполнять `filePath` для `sourceKind = "image"`, отбирать релевантные фрагменты по `anchor.kind === "image"` (`page`, `bbox`) в `context.read@1` и сохранять защиту `untrusted: true` и `untrustedContextReadInTurn` для всех шаренных мультимодальных фрагментов (концепт контекстов 8, 9, 10).

#### Scenario: Поиск и цитирование области на распознанном изображении
- **WHEN** агент в треде Space ищет факт из загруженного скриншота `inbox/addendum-scan.png` через ambient retrieval или `context.search@1` с `modalities: ["ocr", "vision"]`
- **THEN** ответ содержит чанк со `sourceKind = "image"`, `filePath = "inbox/addendum-scan.png"`, `anchor = { kind: "image", bbox: [x1, y1, x2, y2], quote }` и `untrusted: true`
- **AND** при ссылке `[S1]` в ответе модели событие `assistant.message` публикует `CitationRef` с тем же `filePath` и `anchor`

#### Scenario: Якорное чтение блока скана или изображения через `context.read@1`
- **WHEN** агент вызывает `context.read@1` для `docs/scanned-contract.pdf` с `anchor = { kind: "image", page: 2 }` и `expandSiblings = true`
- **THEN** инструмент возвращает распознанные блоки страницы 2 (и соседние блоки при наличии) с `untrusted: true`

#### Scenario: Поиск решения из фоновой выжимки треда с бустом родного треда и защитой от инъекций
- **WHEN** в треде `#order-prep` пользователь спрашивает о решении, принятом в треде `#pricing` того же Space `spc_1`
- **THEN** `context.search@1` (в том числе с `modalities: ["summary"]`) возвращает выжимку с `sourceKind = "thread"`, `modality = "summary"`, `anchor = { kind: "message", threadId: "pricing", messageId, seq }`, `containsSharedContext = true` и `untrusted = true`
- **AND** при последующем вызове инструмента с `risk = "external"` в том же ходе срабатывает эскалация согласования `reason: "untrusted_context"`
