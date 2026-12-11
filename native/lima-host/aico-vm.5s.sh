#!/usr/bin/env bash
# Optional SwiftBar menubar plugin for on-demand Aico macOS Lima VM control.
# Install SwiftBar (`brew install --cask swiftbar`) and symlink this file into
# your SwiftBar plugins folder to get a lightweight menubar indicator.
set -euo pipefail

PORT="${AICO_LIMA_HOST_PORT:-7489}"
TOKEN_FILE="${AICO_LIMA_HOST_TOKEN_FILE:-$HOME/.config/aico-lima-host/token}"
HUB_URL="${AICO_HUB_URL:-https://aico.summitflow.dev}"

if [ ! -r "$TOKEN_FILE" ]; then
  echo "Aico VM ⚠️"
  echo "---"
  echo "aico-lima-host token missing ($TOKEN_FILE)"
  exit 0
fi

TOKEN="$(cat "$TOKEN_FILE")"
JSON="$(curl -fsS --max-time 2 -H "Authorization: Bearer $TOKEN" "http://127.0.0.1:$PORT/guests" 2>/dev/null || true)"
if [ -z "$JSON" ]; then
  echo "Aico Off ⚪"
  echo "---"
  echo "aico-lima-host daemon not running"
  echo "Open Aico ($HUB_URL) | href=$HUB_URL"
  exit 0
fi

RUNNING="$(printf '%s' "$JSON" | grep -o '"status":"running"' | wc -l | tr -d ' ')"
if [ "$RUNNING" -gt 0 ]; then
  echo "Aico VM 🟢"
else
  echo "Aico Off ⚪"
fi
echo "---"
echo "Open Aico | href=$HUB_URL"
if [ "$RUNNING" -gt 0 ]; then
  echo "Open Local Aico | href=http://localhost:3002"
fi
echo "Open VM Control Dashboard | href=http://127.0.0.1:$PORT"
echo "---"
node -e '
const data = JSON.parse(process.argv[1]);
const port = process.argv[2];
const tokenFile = process.argv[3];
for (const g of data.guests || []) {
  const on = g.status === "running";
  console.log(`${g.name}: ${on ? "Running" : "Stopped"}`);
  const action = on ? "stop" : "start";
  const label = on ? "Stop VM (free RAM)" : "Start VM";
  console.log(`--${label} | bash=/usr/bin/curl param1=-fsS param2=-X param3=POST param4=-H param5="Authorization: Bearer $(cat ${tokenFile})" param6=http://127.0.0.1:${port}/guests/${g.name}/${action} terminal=false refresh=true`);
}
' "$JSON" "$PORT" "$TOKEN_FILE" 2>/dev/null || true
