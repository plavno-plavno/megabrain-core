#!/usr/bin/env bash
# Launch one air-gap gVisor page-sandbox container for one page-builder run.
#   ./run-sandbox.sh <session-id>            -> UDS at /var/run/page-sandbox/<id>/api.sock (--network none)
#   SANDBOX_MODE=tcp ./run-sandbox.sh <id>   -> TCP :7070 on internal Docker network "sandbox-net"
set -euo pipefail

ID="${1:?usage: run-sandbox.sh <session-id>}"
[[ "$ID" =~ ^[a-z0-9-]{1,40}$ ]] || { echo "bad session id" >&2; exit 1; }

IMAGE="${SANDBOX_IMAGE:-megabrain/page-sandbox:page-fix-20261230-2}"
RUNTIME="${SANDBOX_RUNTIME:-runsc-sandbox}"
SOCK_DIR="/var/run/page-sandbox/$ID"
OUT_DIR="/srv/page-sandbox/out/$ID"

umask 022
mkdir -p "$SOCK_DIR" "$OUT_DIR"
chown 10001:10001 "$SOCK_DIR" "$OUT_DIR"

REVIEW_TOKEN="$(head -c 32 /dev/urandom | base64 | tr -d '/+=' )"

COMMON=(
  --name "page-sbx-$ID"
  --runtime "$RUNTIME"
  --detach --init=false
  --read-only
  --tmpfs /tmp:rw,size=512m,mode=1777
  --tmpfs /workspace:rw,size=1g,uid=10001,gid=10001
  --volume "$OUT_DIR:/workspace/out"
  --cpus 1 --memory 1g --memory-swap 1280m --pids-limit 512
  --shm-size 256m
  --cap-drop ALL
  --security-opt no-new-privileges
  --user 10001:10001
  --label "page-sandbox.session=$ID"
  -e "SANDBOX_REVIEW_TOKEN=$REVIEW_TOKEN"
)

if [[ "${SANDBOX_MODE:-uds}" == "tcp" ]]; then
  docker network inspect sandbox-net >/dev/null 2>&1 || docker network create --internal sandbox-net >/dev/null
  TOKEN="$(head -c 32 /dev/urandom | base64 | tr -d '/+=' )"
  docker run "${COMMON[@]}" --network sandbox-net \
    -e SANDBOX_TCP_PORT=7070 -e SANDBOX_TOKEN="$TOKEN" "$IMAGE" >/dev/null
  echo "{\"id\":\"$ID\",\"mode\":\"tcp\",\"host\":\"page-sbx-$ID\",\"port\":7070,\"token\":\"$TOKEN\",\"reviewToken\":\"$REVIEW_TOKEN\",\"out\":\"$OUT_DIR\"}"
else
  docker run "${COMMON[@]}" --network none \
    --volume "$SOCK_DIR:/run/sandbox" "$IMAGE" >/dev/null
  for _ in $(seq 1 145); do [[ -S "$SOCK_DIR/api.sock" ]] && break; sleep 0.1; done
  [[ -S "$SOCK_DIR/api.sock" ]] || { docker logs "page-sbx-$ID" >&2; exit 1; }
  echo "{\"id\":\"$ID\",\"mode\":\"uds\",\"socket\":\"$SOCK_DIR/api.sock\",\"reviewToken\":\"$REVIEW_TOKEN\",\"out\":\"$OUT_DIR\"}"
fi
