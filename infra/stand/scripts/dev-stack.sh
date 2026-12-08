#!/usr/bin/env bash
# Стек core для десктоп-клиента с настоящим cortex (шлюз ws://127.0.0.1:18443/v1/connect).
# Нужны: стенд (`pnpm stand:up`, базы — профиль connectors), cortex на хосте, `pnpm build`.
# В .env cortex: CORTEX_TEMPORAL_NAMESPACE=acme, CORTEX_PROVISION_TASK_QUEUE=harness-dev — подготовка при входе
# идёт в воркеры этого стека. Секреты не печатаются: токены и пароль оператора передаются через окружение.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../../.." && pwd)"
CORTEX_DIR="${CORTEX_DIR:-$ROOT/../megabrain-cortex}"
val() { grep -E "^$1=" "$CORTEX_DIR/.env" | tail -1 | cut -d= -f2-; }
export MB_CORTEX_URL="${MB_CORTEX_URL:-http://127.0.0.1:$(val APP_PORT)}"
export MB_CORTEX_OPERATOR_EMAIL="$(val CORTEX_OPERATOR_EMAIL)"
export MB_CORTEX_OPERATOR_PASSWORD="$(val CORTEX_OPERATOR_PASSWORD)"
MB_CORTEX_RUNTIME_TOKEN="$(cd "$CORTEX_DIR" && npm run -s account -- create dev-runtime internal:runtime,internal:tools 2>/dev/null | tail -1)"
MB_CORTEX_CI_TOKEN="$(cd "$CORTEX_DIR" && npm run -s account -- create dev-ci internal:agents:upload 2>/dev/null | tail -1)"
export MB_CORTEX_RUNTIME_TOKEN MB_CORTEX_CI_TOKEN
cd "$ROOT/packages/worker"
exec node --env-file=../../.env.local --experimental-strip-types scripts/dev-stack.ts
