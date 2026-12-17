#!/usr/bin/env bash
# Optional SwiftBar menubar plugin for on-demand Aico macOS Lima VM control.
# Install SwiftBar (`brew install --cask swiftbar`) and symlink this file into
# your SwiftBar plugins folder to get a lightweight menubar indicator.
set -euo pipefail

PORT="${AICO_LIMA_HOST_PORT:-7489}"
TOKEN_FILE="${AICO_LIMA_HOST_TOKEN_FILE:-$HOME/.config/aico-lima-host/token}"
HUB_URL="${AICO_HUB_URL:-https://aico.summitflow.dev}"
WEB_PORT="${AICO_WEB_PORT:-3002}"
[[ $WEB_PORT =~ ^[1-9][0-9]{0,4}$ && $WEB_PORT -le 65535 ]] || WEB_PORT=3002
LOCAL_URL="http://localhost:$WEB_PORT"

if [ ! -r "$TOKEN_FILE" ]; then
  echo "Aico VM ⚠️"
  echo "---"
  echo "aico-lima-host token missing ($TOKEN_FILE)"
  exit 0
fi

TOKEN="$(<"$TOKEN_FILE")"
if [[ ${1:-} == --vm ]]; then
  [[ $# == 3 && $2 =~ ^[a-z0-9][a-z0-9-]{0,31}$ && $3 =~ ^(start|stop)$ ]] || exit 2
  exec curl --noproxy '*' -fsS -X POST -H @- "http://127.0.0.1:$PORT/guests/$2/$3"     <<< "Authorization: Bearer $TOKEN"
fi
JSON="$(curl --noproxy '*' -fsS --max-time 2 -H @- "http://127.0.0.1:$PORT/guests" 2>/dev/null <<< "Authorization: Bearer $TOKEN" || true)"
if [ -z "$JSON" ]; then
  echo "Aico VM ⚠️"
  echo "---"
  echo "VM dashboard unavailable"
  echo "Open Local Aico | href=$LOCAL_URL"
  echo "Remote Aico | href=$HUB_URL"
  exit 0
fi

if [[ $JSON == *'"status":"running"'* ]]; then
  echo "Aico VM 🟢"
  echo "---"
  echo "Open Local Aico | href=$LOCAL_URL"
else
  echo "Aico Off ⚪"
  echo "---"
fi
echo "Open VM Control Dashboard | href=http://127.0.0.1:$PORT"
echo "Remote Aico | href=$HUB_URL"
echo "---"
node -e '
const data = JSON.parse(process.argv[1]);
const script = process.argv[2];
for (const g of data.guests || []) {
  if (!/^[a-z0-9][a-z0-9-]{0,31}$/.test(g.name)) continue;
  const on = g.status === "running";
  console.log(`${g.name}: ${on ? "Running" : "Stopped"}`);
  const action = on ? "stop" : "start";
  const label = on ? "Stop VM (free RAM)" : "Start VM";
  console.log(`--${label} | bash=/bin/bash param1="${script}" param2=--vm param3=${g.name} param4=${action} terminal=false refresh=true`);
}
' "$JSON" "${BASH_SOURCE[0]}" 2>/dev/null || true
