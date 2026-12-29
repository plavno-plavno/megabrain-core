# @megabrain/contracts

Контракты megabrain-core для megabrain-client и megabrain-cortex. Схемы — Zod 4; из них же выводятся типы TypeScript.

| Импорт | Содержимое |
|---|---|
| `@megabrain/contracts` | Протокол клиент↔шлюз (`ClientMessage`, `ServerMessage`, `parseClientMessage`), локальные инструменты (`LOCAL_TOOL_SCHEMAS`), AgentSpec (`AgentSpec`, `parseAgentSpec`), политики согласования (`combineApproval`, `APPROVAL_COMBINATION_EXAMPLES`), события `mb.agent.events`, API Space-сервиса |
| `@megabrain/contracts/cortex` | Токены, внутренний API cortex для runtime, события `mb.cortex.events`, `toolsHash` (только Node.js) |
| `@megabrain/contracts/cortex-contract` | Контрактные тесты cortex (`CORTEX_CONTRACT_CASES`) — для заглушки и настоящего cortex |

Основной вход не зависит от Node.js и подходит для renderer'а клиента. Описание контрактов — в `docs/` репозитория megabrain-core.

## Установка

Пакет публикуется архивом в выпусках репозитория megabrain-core:

```bash
pnpm add https://github.com/plavno-plavno/megabrain-core/releases/download/contracts-v0.1.0/megabrain-contracts-0.1.0.tgz
```

## Канонические границы схем (синхронизация с Cortex и Client)

Следующие границы считаются каноническими для всех потребителей (`megabrain-core`, `megabrain-cortex`, `megabrain-client`) и покрыты регрессионными тестами в `src/context.test.ts` и `src/cortex.test.ts`:

- `departmentName` в `CitationRef`, `ContextListItem`, `NamedContextSummary`, `ActiveContextChip`: `z.string().max(200).optional()` (без `min(1)`, пустая строка допускается).
- `NamedContextSummary.expired`: `z.boolean().optional()` (выровнено с `ActiveContextChip`, `ContextListItem` и `CitationRef`).
- `IndexStatus`: строго `"queued" | "indexing" | "ready" | "failed"` (в `InternalContextSourceSummary.status` дополнительно `"deleted"`, соответствует `CHECK` в `001_context_schema.sql`; значения `"processing"` и `"error"` запрещены).
- `InternalRerankerConfig.topN`: `min(1).max(50).default(25)`.
- `InternalEmbeddingConfig.batchSize`: `min(1).max(512).default(64)`.
- `QuotaExceededDetail.remaining`: `z.literal(0)`.
