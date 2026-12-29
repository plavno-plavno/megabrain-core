#!/usr/bin/env bash
# Start the existing loopback stand. Keep running dependencies (especially dev OpenBao) intact.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
stage=$(cd "$here/../../.." && pwd)
state="$stage/state"
case "${1:-}" in
  prepare)
    docker info >/dev/null
    for service in postgres redis openbao redpanda context-db s3 mailpit directory demo-db temporal demo-hr db-toolbox cortex-admin; do
      container=megabrain-stand-$service-1
      if [[ $(docker inspect -f '{{.State.Running}}' "$container") != true ]]; then
        docker start "$container"
      fi
      case "$service" in
        postgres|redis|openbao|redpanda|context-db|s3|temporal)
          until [[ $(docker inspect -f '{{.State.Health.Status}}' "$container") == healthy ]]; do sleep 2; done ;;
      esac
    done
    node "$here/provision.mjs" "$state"
    docker compose --env-file "$state/compose.env" -f "$here/compose.yaml" up -d --no-build --pull never
    ;;
  core)
    export MB_DEV_SKIP_BOOTSTRAP=1
    MB_TASK_SOURCES=$(cat "$stage/sources.json")
    export MB_TASK_SOURCES
    exec "$here/../stand/scripts/dev-stack.sh"
    ;;
  status)
    curl -fsS --max-time 5 http://127.0.0.1:18541/metrics
    curl --fail-with-body -sS --max-time 5 http://127.0.0.1:18541/readyz
    echo
    ;;
  *) echo "Usage: $0 prepare|core|status" >&2; exit 2 ;;
esac
