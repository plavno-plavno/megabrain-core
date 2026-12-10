#!/usr/bin/env bash
# Проверка состояния стенда (задача 1.2): каждый сервис и поисковые атрибуты namespace.
set -uo pipefail
cd "$(dirname "$0")/.."
set -a; . ./.env; set +a
DC="docker compose --env-file .env -f compose.yaml"
fail=0
ok() { printf '  %-28s ok\n' "$1"; }
bad() { printf '  %-28s FAIL %s\n' "$1" "$2"; fail=1; }

echo "megabrain stand (tenant=${MB_TENANT})"
$DC exec -T postgres pg_isready -U temporal >/dev/null 2>&1 && ok postgres || bad postgres "not ready"
dbs=$($DC exec -T postgres psql -U temporal -Atc "select datname from pg_database" 2>/dev/null)
for db in temporal temporal_visibility megabrain; do
  echo "$dbs" | grep -qx "$db" && ok "postgres db $db" || bad "postgres db $db" missing
done
$DC exec -T temporal-ui true >/dev/null 2>&1 && ok temporal-ui || bad temporal-ui "not running"
health=$($DC run --rm -T --no-deps -e TEMPORAL_ADDRESS=temporal:7233 --entrypoint temporal temporal-init operator cluster health 2>&1)
echo "$health" | grep -q SERVING && ok "temporal ${TEMPORAL_VERSION}" || bad temporal "$health"
sas=$($DC run --rm -T --no-deps -e TEMPORAL_ADDRESS=temporal:7233 --entrypoint temporal temporal-init operator search-attribute list -n "$MB_TENANT" -o json 2>&1)
for sa in tenant owner kind status agent space; do
  echo "$sas" | grep -q "\"$sa\"" && ok "search attribute $sa" || bad "search attribute $sa" missing
done
[ "$($DC exec -T redis redis-cli ping 2>/dev/null | tr -d '\r')" = PONG ] && ok redis || bad redis "no PONG"
topics=$($DC exec -T redpanda rpk topic list 2>/dev/null)
for t in mb.agent.events mb.cortex.events; do
  echo "$topics" | grep -q "^$t " && ok "redpanda topic $t" || bad "redpanda topic $t" missing
done
ver=$($DC run --rm -T --no-deps s3-init "aws s3api get-bucket-versioning --bucket ${S3_BUCKET} --output text" 2>/dev/null | tr -d '\r')
[ "$ver" = Enabled ] && ok "s3 bucket ${S3_BUCKET} (versioned)" || bad "s3 bucket ${S3_BUCKET}" "versioning=${ver:-none}"
code=$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:${OPENBAO_PORT}/v1/sys/health")
[ "$code" = 200 ] && ok openbao || bad openbao "http $code"

code=$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:${MAILPIT_PORT}/api/v1/info")
[ "$code" = 200 ] && ok "mailpit (smtp :${SMTP_PORT})" || bad mailpit "http $code"

[ "$fail" = 0 ] && echo "stand OK" || { echo "stand NOT OK"; exit 1; }
