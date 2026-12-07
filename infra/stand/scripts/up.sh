#!/usr/bin/env bash
# Поднимает стенд одной командой: сервисы, одноразовые задачи инициализации, затем проверка.
set -euo pipefail
cd "$(dirname "$0")/.."
[ -f .env ] || cp .env.example .env
DC="docker compose --env-file .env -f compose.yaml"
$DC up -d
# `docker compose wait` не видит уже завершившиеся контейнеры, поэтому ждём через docker wait.
for job in temporal-schema temporal-init redpanda-init s3-init; do
  id=""
  for _ in $(seq 1 120); do id=$($DC ps -a -q "$job"); [ -n "$id" ] && break; sleep 1; done
  [ -n "$id" ] || { echo "init job $job did not start"; exit 1; }
  code=$(docker wait "$id")
  [ "$code" = 0 ] || { echo "init job $job failed with exit code $code"; $DC logs "$job" | tail -20; exit 1; }
done
for svc in postgres temporal redis redpanda s3 openbao mailpit; do
  for _ in $(seq 1 60); do
    [ "$(docker inspect -f '{{.State.Health.Status}}' "$($DC ps -q "$svc")")" = healthy ] && break
    sleep 2
  done
done
exec ./scripts/check.sh
