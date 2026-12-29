# Spec Delta

## ADDED Requirements

### Requirement: Кэширование Intl.Collator и выравнивание границ контрактов с Cortex и Client
Встроенный табличный движок SHALL переиспользовать единый модульный `Intl.Collator` в `compareScalar` вместо создания локали на каждое сравнение, а `@megabrain/contracts` SHALL фиксировать канонические границы полей (`departmentName` `max(200)` без `min(1)`, `IndexStatus`, `topN <= 50`, `batchSize <= 512 / 64`, `QuotaExceededDetail.remaining`, `NamedContextSummary.expired`) (концепт контекстов 8, 12; аудит 1.3, 2.1).

#### Scenario: Детерминированная сортировка строк через кэшированный Intl.Collator
- **WHEN** табличный движок выполняет сортировку и фильтрацию набора строк со строковыми и числовыми значениями
- **THEN** сравнения строк делегируются единому предсозданному `Intl.Collator(undefined, { numeric: true, sensitivity: "base" })` без повторной аллокации локали
- **AND** порядок сортировки и результаты операторов `eq`/`ne`/`gt`/`gte`/`lt`/`lte`/`in` полностью совпадают с прежним поведением

#### Scenario: Валидация канонических границ контрактов против межрепозиторного дрейфа
- **WHEN** потребители (`core`, `cortex`, `client`) валидируют полезные нагрузки через `@megabrain/contracts`
- **THEN** `CitationRef`/`NamedContextSummary`/`ActiveContextChip` принимают пустую строку `departmentName` (до 200 символов) и опциональный флаг `expired` в `NamedContextSummary`
- **AND** `IndexStatus` допускает строго `"queued" | "indexing" | "ready" | "failed"` (плюс `"deleted"` в `InternalContextSourceSummary`), `InternalRerankerConfig.topN <= 50`, `InternalEmbeddingConfig.batchSize <= 512` (дефолт `64`) и `QuotaExceededDetail.remaining === 0`
