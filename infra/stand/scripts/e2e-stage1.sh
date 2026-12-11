#!/usr/bin/env bash
# End-to-end stage-1 check with real cortex (group 12 stage-1-first-launch in megabrain-cortex).
# Requires: testbed (`pnpm stand:up`), cortex on the host (`node dist/main` in megabrain-cortex, port from APP_PORT).
# Secrets are not printed: service account tokens and operator password are passed only via environment variables.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../../.." && pwd)"
CORTEX_DIR="${CORTEX_DIR:-$ROOT/../megabrain-cortex}"
val() { grep -E "^$1=" "$CORTEX_DIR/.env" | tail -1 | cut -d= -f2-; }
export MB_E2E_CORTEX_URL="${MB_E2E_CORTEX_URL:-http://127.0.0.1:$(val APP_PORT)}"
export MB_E2E_CORTEX_DIR="$CORTEX_DIR"
export MB_E2E_ADMIN_URL="${MB_E2E_ADMIN_URL:-http://localhost:3200}"
export MB_E2E_TENANT="$(val CORTEX_TENANT)"
export MB_E2E_OPERATOR_EMAIL="$(val CORTEX_OPERATOR_EMAIL)"
export MB_E2E_OPERATOR_PASSWORD="$(val CORTEX_OPERATOR_PASSWORD)"
MB_E2E_RUNTIME_TOKEN="$(cd "$CORTEX_DIR" && npm run -s account -- create e2e-runtime internal:runtime,internal:tools 2>/dev/null | tail -1)"
MB_E2E_CI_TOKEN="$(cd "$CORTEX_DIR" && npm run -s account -- create e2e-ci internal:agents:upload 2>/dev/null | tail -1)"
export MB_E2E_RUNTIME_TOKEN MB_E2E_CI_TOKEN
cd "$ROOT"
exec npx vitest run --reporter=verbose --project integration packages/worker/src/stage1-cortex.e2e.int.test.ts "$@"
