#!/usr/bin/env bash
# Synthetic only. A run owns a fresh database, secrets, broker and TDLib directory.
set -euo pipefail
umask 077
cd "$(dirname "$0")/../.."
for cmd in docker node; do command -v "$cmd" >/dev/null; done
test -f ../megabrain-cortex/node_modules/ts-node/register/transpile-only.js || {
  echo "Install the dependencies of the adjacent megabrain-cortex checkout first." >&2
  exit 1
}
if [[ "$(docker context inspect --format '{{.Endpoints.docker.Host}}')" != unix://* || "${DOCKER_HOST:-unix://}" != unix://* ]]; then
  echo "The pilot requires a local Docker socket." >&2
  exit 1
fi
secret() { node -p 'require("node:crypto").randomBytes(32).toString("hex")'; }
id="meridian-pilot-$(node -p 'crypto.randomUUID()')"
containers=()
cleanup() {
  local result=$?
  trap - EXIT
  if (( ${#containers[@]} )); then
    docker stop -t 4 "${containers[@]}" >/dev/null || result=1
  fi
  exit "$result"
}
trap cleanup EXIT
trap 'exit 130' INT TERM
start_service() {
  local label=$1 port=$2 container
  shift 2
  container=$(docker run --rm -d --name "$id-$label" --label "meridian.pilot=$id" \
    --log-driver none -p "127.0.0.1:$port" "$@")
  containers+=("$container")
  address=$(docker port "$container" "${port##*:}/tcp")
  [[ "$address" == 127.0.0.1:* ]]
}
export POSTGRES_PASSWORD BAO_DEV_ROOT_TOKEN_ID BAO_DEV_LISTEN_ADDRESS=0.0.0.0:8200
POSTGRES_PASSWORD=$(secret)
BAO_DEV_ROOT_TOKEN_ID=$(secret)
echo "Preparing disposable services for $id"
start_service pg :5432 --tmpfs /var/lib/postgresql/data:rw -e POSTGRES_PASSWORD postgres:16-alpine
db="postgres://postgres:$POSTGRES_PASSWORD@$address/postgres"
start_service bao :8200 -e BAO_DEV_ROOT_TOKEN_ID -e BAO_DEV_LISTEN_ADDRESS --cap-add IPC_LOCK openbao/openbao:2.7.3
vault="http://$address"
port=$(node -e 'const s=require("node:net").createServer(); s.listen(0,"127.0.0.1",()=>{console.log(s.address().port);s.close()})')
start_service broker "$port:29092" redpandadata/redpanda:v26.2.8 redpanda start --mode dev-container \
  --smp 1 --memory 512M --reserve-memory 0M \
  --kafka-addr internal://0.0.0.0:9092,external://0.0.0.0:29092 \
  --advertise-kafka-addr "internal://127.0.0.1:9092,external://127.0.0.1:$port"
for attempt in {1..40}; do
  if docker exec "$id-pg" pg_isready -h 127.0.0.1 -U postgres >/dev/null &&
     docker exec "$id-broker" rpk topic list -X brokers=127.0.0.1:9092 >/dev/null 2>&1 &&
     docker exec -e BAO_ADDR=http://127.0.0.1:8200 "$id-bao" bao status >/dev/null 2>&1; then break; fi
  if (( attempt == 40 )); then
    echo "Pilot services did not become ready in time." >&2
    exit 1
  fi
  sleep 1
done
docker exec "$id-broker" rpk topic create mb.space.events -X brokers=127.0.0.1:9092
# Use an allowlist so inherited production credentials and model settings cannot reach the stand.
# Keep the ephemeral passwords out of command-line arguments.
env -i PATH="$PATH" HOME="$HOME" node infra/connectors-pilot/run.mjs <<CONFIG
$id
$db
$vault
$address
$BAO_DEV_ROOT_TOKEN_ID
CONFIG
