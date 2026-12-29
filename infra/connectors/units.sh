#!/usr/bin/env bash
# Generate reviewable unit files alongside an assembled stand. No systemd changes here.
set -euo pipefail
infra=$(cd "$(dirname "$0")" && pwd)
stage=$(cd "$infra/../../.." && pwd)
config=$(realpath "${MB_STAND_ENV:-$infra/../stand/.env}")
[[ -r $config && -r "$stage/sources.json" && -f "$stage/megabrain-cortex/dist/main.js" ]]
[[ "$stage" =~ ^[a-zA-Z0-9_./-]+$ && "$config" =~ ^[a-zA-Z0-9_./-]+$ ]]
mkdir -p "$stage/units"
for unit in stand-prerequisites cortex core; do
  {
    echo "[Unit]"
    echo "Description=Meridian local stand $unit"
    echo "StartLimitIntervalSec=0"
    if [[ $unit != stand-prerequisites ]]; then
      echo "After=meridian0-stand-prerequisites.service"
      echo "Wants=meridian0-stand-prerequisites.service"
    fi
    [[ $unit != core ]] || echo 'After=meridian0-cortex.service'
    echo "[Service]"
    echo "Environment=PATH=$(dirname "$(command -v node)"):/usr/local/bin:/usr/bin:/bin"
    echo "RestartSec=10s"
    case $unit in
    stand-prerequisites)
      echo "Type=oneshot"
      echo "RemainAfterExit=yes"
      echo "Restart=on-failure"
      echo "TimeoutStartSec=240"
      echo "Environment=MB_STAND_ENV=$config"
      echo "ExecStart=$infra/stand.sh prepare";;
    cortex)
      echo "WorkingDirectory=$stage/megabrain-cortex"
      echo "Restart=always"
      echo "Environment=MB_CONNECTORS_LOCKED=1"
      echo "ExecStart=$(command -v npm) run start:prod";;
    core)
      echo "WorkingDirectory=$stage/megabrain-core"
      echo "Restart=always"
      echo "EnvironmentFile=$stage/state/core.env"
      echo "ExecStart=$infra/stand.sh core";;
    esac
    echo "[Install]"
    echo "WantedBy=default.target"
  } > "$stage/units/meridian0-$unit.service"
done
