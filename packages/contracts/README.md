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
