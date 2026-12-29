#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."
[[ "$(uname -sm)" = 'Linux x86_64' ]] || { echo 'Requires Linux x86_64' >&2; exit 1; }
pnpm exec tsc -b packages/connectors
context=$(mktemp -d)
trap 'rm -r -- "$context"' EXIT
pnpm --filter @megabrain/meridian-connectors deploy --legacy --prod "$context/service"
cp infra/connectors/{Dockerfile,bootstrap.mjs,package.json,package-lock.json} "$context/"
npm ci --prefix "$context" --ignore-scripts --no-audit --no-fund
cp "$context"/node_modules/@prebuilt-tdlib/linux-x64-glibc/libtdjson.so "$context/"
cat > "$context/.dockerignore" <<'IGNORE'
node_modules
service/src
service/test
service/dist/*.map
service/dist/*.tsbuildinfo
IGNORE
docker build -t "${1:-meridian-connectors:stand}" "$context"
