#!/bin/sh
# Creates the installation tenant namespace and registers search attributes (design, decision 13).
set -eu
NS="${MB_NAMESPACE:?MB_NAMESPACE is required}"
i=0
until temporal operator cluster health >/dev/null 2>&1; do
  i=$((i + 1)); [ "$i" -ge 60 ] && { echo "temporal is not healthy"; exit 1; }
  sleep 2
done
temporal operator namespace describe -n "$NS" >/dev/null 2>&1 || temporal operator namespace create -n "$NS" --retention 7d
i=0
until existing=$(temporal operator search-attribute list -n "$NS" -o json 2>/dev/null); do
  i=$((i + 1)); [ "$i" -ge 30 ] && { echo "namespace $NS is not visible"; exit 1; }
  sleep 2
done
for sa in tenant owner kind status agent space; do
  if echo "$existing" | grep -q "\"$sa\""; then
    echo "search attribute $sa exists"
  else
    temporal operator search-attribute create -n "$NS" --name "$sa" --type Keyword
  fi
done
echo "namespace $NS ready"
