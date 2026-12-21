#!/usr/bin/env bash
# Run as the existing Lima guest user from the private setup directory.
# manager.json is the hub's public `tether fleet identity` document.
set -euo pipefail
umask 077

fail() { printf 'Fleet setup: %s\n' "$*" >&2; exit 1; }

[[ $# == 2 && ( $1 == prepare || $1 == approve || $1 == activate ) ]] ||
  fail 'Use prepare, approve or activate followed by the guest hostname.'
phase=$1
guest=$2
[[ $EUID != 0 && $guest =~ ^collab-[a-z0-9][a-z0-9-]{0,24}$ && $(hostname -s) == "$guest" ]] ||
  fail 'Run this as the expected Ubuntu guest user.'
[[ -f /etc/cloud/cloud.cfg.d/99-aico-hostname.cfg ]] || fail 'This guest was not provisioned for Aico.'
mounts=$(findmnt -rn -o FSTYPE) || fail 'Cannot check guest mounts.'
if [[ -n ${SSH_AUTH_SOCK:-} ]] || grep -Exq 'virtiofs|9p|fuse\.sshfs' <<< "$mounts"; then
  fail 'Use an isolated guest without host mounts or SSH agent forwarding.'
fi
[[ -O . && $(stat -c '%a' .) == 700 ]] || fail 'Use the private guest setup directory.'
# Serialize the phases within this setup directory.
exec 9<.
flock -x 9
[[ -f manager.json && ! -L manager.json && -O manager.json ]] || fail 'Missing manager identity.'

declare_change() {
  if systemctl --no-ask-password is-active --quiet host-steward-check.timer; then
    "$HOME/.local/bin/aico" declare --host "$guest" --what "$1" --reason "$2"
  fi
}

export PATH="$HOME/.local/bin:/usr/local/bin:/usr/bin:/bin"
node=$(command -v node) || fail 'The guest Aico Node runtime is missing.'
# collab-guest.sh installs jq even for local-only joins. Repair an older guest if needed.
if ! command -v jq >/dev/null; then
  declare_change packages 'Restore the Aico guest jq dependency for Fleet setup'
  sudo -n apt-get update
  sudo -n env DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends jq
fi
manager=$(jq -er --arg guest "$guest" '
  select(.role == "collaborator" and .manage == {guest: $guest, expiresAt: null}) |
  .name | select(test("^[a-z0-9][a-z0-9-]{0,62}$") and . != $guest)
' manager.json) || fail 'Expected a public management identity for this guest.'

runtime="/run/user/$EUID"
socket="$runtime/tether/default/control.sock"
config="$HOME/.config/aico"
state="$HOME/.local/state/aico"
fleet="$config/fleet.json"
allowlist=/etc/aico/fleet-peers.json
token=/etc/cloudflared/aico-fleet-token
unit=cloudflared-aico-fleet.service
unit_file="/etc/systemd/system/$unit"
tether="$HOME/.local/bin/tether"
[[ -x $tether && -S $socket && -O $socket ]] || fail 'Local Aico must be running.'
port=$(jq -er '.runtime.backend_port | select(type == "number" and floor == . and . > 0 and . < 65536)' \
  "$config/identity.json") || fail 'Cannot determine the local Aico port.'
status_url="http://127.0.0.1:$port/api/status/rows"

local_tether() {
  TETHER_SOCKET="$socket" AICO_FLEET_CONFIG="$fleet" XDG_RUNTIME_DIR="$runtime" \
    TETHER_NODE="$node" "$tether" --instance default "$@"
}

request_id() {
  [[ -f request-id && ! -L request-id && -O request-id && $(stat -c '%a' request-id) == 600 ]] ||
    fail 'Prepare the approval request first.'
  local id
  id=$(<request-id)
  [[ $id =~ ^[a-f0-9]{12}$ ]] || fail 'Invalid Fleet approval request ID.'
  printf '%s\n' "$id"
}

check_config() {
  [[ -f $fleet && ! -L $fleet && -O $fleet ]] && jq -e \
    --arg guest "$guest" --arg manager "$manager" --arg allowlist "$allowlist" \
    --arg peerRoot "$runtime/aico/fleet" --arg state "$state" --arg sync "$runtime/aico/sync.sock" \
    --arg statusUrl "$status_url" '
      .machine == $guest and .mode == "full" and .allowlist == $allowlist and
      .stateDir == $state and .peerRoot == $peerRoot and .syncSocket == $sync and
      .statusUrl == $statusUrl and .proxmox != true and
      .listen == {address: "127.0.0.1", port: 7449} and
      (.peers == [] or .peers == [{name: $manager, endpoint: .listen, wan: true,
        peerHub: true, dial: false, personal: false, databases: [], tools: []}])
    ' "$fleet" >/dev/null || fail 'Existing Fleet settings differ from this guest setup.'
}

has_staged_peer() { jq -e '.peers | length == 1' "$fleet" >/dev/null; }

check_allowlist() {
  [[ -f $allowlist && ! -L $allowlist && $(stat -c '%u:%a' "$allowlist") == 0:644 ]] ||
    fail 'Check the root-owned Fleet allowlist.'
  jq -e '.pins | type == "array"' "$allowlist" >/dev/null || fail 'Invalid Fleet allowlist.'
}

has_pin() {
  jq -e --slurpfile manager manager.json --arg id "$1" '
    (.usedAskIds | index($id)) != null and
    .pins == [($manager[0] | {name, publicKey, role, manage})]
  ' "$allowlist" >/dev/null
}

prepare() {
  local id settings
  if [[ ! -e $fleet && ! -L $fleet ]]; then
    settings=$(jq -n --arg guest "$guest" --arg state "$state" --arg allowlist "$allowlist" \
      --arg runtime "$runtime/aico" --arg statusUrl "$status_url" '
        {machine: $guest, mode: "full", stateDir: $state, allowlist: $allowlist,
          listen: {address: "127.0.0.1", port: 7449}, peers: [],
          syncSocket: ($runtime + "/sync.sock"), peerRoot: ($runtime + "/fleet"),
          retryMinMs: 2000, retryMaxMs: 300000, deadMs: 300000, statusMs: 30000,
          statusUrl: $statusUrl}
      ')
    (set -o noclobber; printf '%s\n' "$settings" > "$fleet")
  fi
  check_config
  if [[ ! -e $allowlist && ! -L $allowlist ]]; then
    sudo -n mkdir -p /etc/aico
    sudo -n bash -ec 'umask 022; set -o noclobber; cat > "$1"' bash "$allowlist" <<'PINS'
{"pins":[],"usedAskIds":[]}
PINS
  fi
  check_allowlist
  if [[ -e request-id || -L request-id ]]; then
    id=$(request_id)
    has_staged_peer || fail 'The staged manager configuration is missing.'
    if has_pin "$id"; then
      printf 'Fleet request %s is approved.\n' "$id"
      return
    fi
    jq -e --arg id "$id" '.pins == [] and (.usedAskIds | index($id)) == null' "$allowlist" >/dev/null ||
      fail 'The Fleet grant changed after preparation.'
    local_tether --json ask get "$id" >/dev/null || fail 'The prepared request is missing.'
  else
    jq -e '.pins == [] and .usedAskIds == []' "$allowlist" >/dev/null ||
      fail 'The guest already has Fleet enrollment history.'
    id=$(local_tether fleet enroll manager.json --prepare-manager | jq -er '.id | select(test("^[a-f0-9]{12}$"))') ||
      fail 'Could not prepare the Fleet request.'
    (set -o noclobber; printf '%s\n' "$id" > request-id)
  fi
  printf 'Fleet request %s is in Needs you on this guest.\n' "$id"
}

approve() {
  local id
  id=$(request_id)
  check_config
  has_staged_peer || fail 'The staged manager configuration is missing.'
  check_allowlist
  if ! has_pin "$id"; then
    jq -e '.pins == []' "$allowlist" >/dev/null || fail 'The Fleet allowlist already has a pin.'
    local_tether --json ask get "$id" | jq -e --arg id "$id" '
      .id == $id and .requester == "fleet-enrollment" and .state == "answered" and .answer == "Approve"
    ' >/dev/null || fail 'Approve the Fleet request in Needs you on this guest first.'
    # The CLI compares the exact question and body to the supplied public key before writing the pin.
    sudo -n env -i HOME=/root PATH=/usr/local/bin:/usr/bin:/bin TETHER_SOCKET="$socket" TETHER_NODE="$node" \
      "$tether" --instance default fleet approve manager.json "$id" "$allowlist"
  fi
  has_pin "$id" || fail 'Could not verify the approved Fleet pin.'
}

fleet_loaded() {
  [[ -S $runtime/aico/fleet/$manager/control.sock ]] || return 1
  local pid
  pid=$(systemctl --user --no-ask-password show --property=MainPID --value tether@default.service)
  [[ $pid =~ ^[1-9][0-9]*$ ]] && ss -H -ltnp 'sport = :7449' | awk -v pid="$pid" '
    $4 == "127.0.0.1:7449" && index($0, "pid=" pid ",") { found = 1 }
    END { exit !found }
  '
}

install_cloudflared() {
  if [[ ! -x /usr/bin/cloudflared ]]; then
    declare_change packages 'Install cloudflared for the approved guest Fleet tunnel'
    sudo -n install -d -m 0755 /usr/share/keyrings
    sudo -n curl -fsSL https://pkg.cloudflare.com/cloudflare-main.gpg -o /usr/share/keyrings/cloudflare-main.gpg
    printf '%s\n' 'deb [signed-by=/usr/share/keyrings/cloudflare-main.gpg] https://pkg.cloudflare.com/cloudflared any main' |
      sudo -n tee /etc/apt/sources.list.d/cloudflared.list >/dev/null
    sudo -n apt-get update
    sudo -n env DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends cloudflared
  fi
  /usr/bin/cloudflared tunnel run --help | grep -F -- '--token-file' >/dev/null ||
    fail 'The installed cloudflared does not support token files.'
}

activate() {
  local id service snapshot source_sha
  id=$(request_id)
  check_config
  has_staged_peer || fail 'The staged manager configuration is missing.'
  check_allowlist
  has_pin "$id" || fail 'The exact Fleet grant must be approved before activation.'
  sudo -n test -f "$token" && sudo -n test ! -L "$token" && sudo -n test -s "$token" &&
    [[ $(sudo -n stat -c '%u:%a' "$token") == 0:600 ]] || fail 'The root-owned Fleet tunnel token is missing.'

  if ! fleet_loaded; then
    snapshot=$(readlink -f "$HOME/.local/lib/aico/ops") || fail 'The guest has no installed Aico snapshot.'
    [[ -f $snapshot/scripts/install.sh ]] || fail 'The guest has no installed Aico snapshot.'
    source_sha=${snapshot##*/}
    if [[ ! $source_sha =~ ^[a-f0-9]{40}$ ]]; then source_sha=; fi
    local_tether --json sessions list | jq -e '
      .items | type == "array" and all(.[]; (.host // "") != "" or .status == "ended")
    ' >/dev/null || fail 'Close active sessions in local Aico before running activate again.'
    declare_change listeners 'Load the approved guest Fleet listener on loopback'
    AICO_INSTALL_SOURCE_SHA="$source_sha" bash "$snapshot/scripts/install.sh" --prebuilt --start >&2
    # systemd's Type=simple reports active before the daemon binds its sockets.
    for _ in {1..15}; do
      fleet_loaded && break
      sleep 1
    done
    fleet_loaded || fail 'Tether did not open the expected Fleet loopback listener.'
  fi

  install_cloudflared
  service=$(cat <<'UNIT'
[Unit]
Description=Cloudflare Tunnel for Aico Fleet
Wants=network-online.target
After=network-online.target

[Service]
Type=notify
TimeoutStartSec=15
ExecStart=/usr/bin/cloudflared --no-autoupdate tunnel run --token-file /etc/cloudflared/aico-fleet-token
Restart=on-failure
RestartSec=5s

[Install]
WantedBy=multi-user.target
UNIT
  )
  if sudo -n test -e "$unit_file" || sudo -n test -L "$unit_file"; then
    sudo -n test -f "$unit_file" && sudo -n test ! -L "$unit_file" &&
      printf '%s\n' "$service" | sudo -n cmp -s - "$unit_file" || fail 'A different Fleet tunnel unit already exists.'
  else
    declare_change units 'Enable the approved guest Fleet tunnel'
    printf '%s\n' "$service" | sudo -n bash -ec 'umask 022; set -o noclobber; cat > "$1"' bash "$unit_file"
  fi
  sudo -n systemctl --no-ask-password daemon-reload
  sudo -n systemctl --no-ask-password enable --now "$unit"
  sudo -n systemctl --no-ask-password is-active --quiet "$unit"
  printf 'Fleet tunnel active on %s.\n' "$guest"
}

"$phase"
