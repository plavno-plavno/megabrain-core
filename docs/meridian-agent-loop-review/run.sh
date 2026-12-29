#!/usr/bin/env bash
# Run from this directory or pass CORE=/path/to/megabrain-core.
set -euo pipefail
review=$(cd "$(dirname "$0")" && pwd)
core=${CORE:-"$review/../.."}
lab=$(mktemp -d "${TMPDIR:-/tmp}/meridian-loop.XXXXXXXX")
printf 'Results in %s\n' "$lab"
cd "$lab"
mkdir sandbox test-home
cp "$review/exercise.mjs" .
if [ -n "${CLAUDE_BIN:-}" ]; then
  mkdir -p node_modules/.bin
  ln -s "$CLAUDE_BIN" node_modules/.bin/claude
else
  npm install --prefix "$lab" --no-audit --no-fund @anthropic-ai/claude-code@2.1.358
fi
node_modules/.bin/claude --version
node exercise.mjs stop pair length empty repeatLength repeatEmpty limit hook stream stream stream | tee cli.log
cd "$core"
probe=$(mktemp --suffix=.test.ts packages/workflows/src/agent/local-loop-observe-XXXXXXXX)
trap 'mv "$probe" "$lab/"' EXIT
cp "$review/meridian-loop-probe.test.ts.in" "$probe"
OBS_LOG="$lab/core.jsonl" pnpm exec vitest run --project unit "$probe" >"$lab/workflow.log" 2>&1 || { tail -40 "$lab/workflow.log"; exit 1; }
cat "$lab/core.jsonl"
