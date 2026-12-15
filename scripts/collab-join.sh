#!/usr/bin/env bash
# Join a Collab Aico hub using the authenticated join bundle downloaded from /invite?id=...
#
#   ./scripts/collab-join.sh --bundle ~/Downloads/aico-join-nate-mbp.json
#
# On macOS: creates/starts an isolated Lima VM (`collab-<deviceSlug>`) and runs the
# Linux phase inside it (zero host home mounts, forwardAgent: false).
# On Linux (or inside Lima/WSL2): installs Aico, applies identity/users/Caddy/cloudflared
# config from the bundle, pins the inviting hub's Ed25519 key, and prints the single-line
# `aico-peer:...` pairing string to paste back into the invite page.
set -euo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BUNDLE=""

while [ $# -gt 0 ]; do
  case "$1" in
    --bundle)
      [ $# -ge 2 ] || { echo "collab-join: --bundle requires a file path" >&2; exit 2; }
      BUNDLE="$2"
      shift 2
      ;;
    -h | --help)
      sed -n '2,12p' "$0" | sed 's/^# \{0,1\}//'
      exit 0
      ;;
    *)
      echo "collab-join: unknown argument: $1" >&2
      exit 2
      ;;
  esac
done

[ -n "$BUNDLE" ] && [ -r "$BUNDLE" ] || {
  echo "collab-join: pass a readable join bundle with --bundle <file>" >&2
  exit 2
}
command -v node >/dev/null 2>&1 || { echo "collab-join: Node.js 22+ is required" >&2; exit 1; }

# Keep parser errors from printing fragments of a malformed bundle.
PEER_NAME="$(node - "$BUNDLE" <<'NODE'
let b
try {
  b = JSON.parse(require('node:fs').readFileSync(process.argv[2], 'utf8'))
} catch {
  throw new Error('Cannot read the join bundle as JSON')
}
if (b?.schemaVersion !== 1 || typeof b.peerName !== 'string' || !/^collab-[a-z0-9][a-z0-9-]{0,27}$/.test(b.peerName) ||
    !b.identity?.runtime?.backend_port || !b.users?.users?.some(u => u.role === 'owner'))
  throw new Error('Expected a Collab Aico join bundle')
console.log(b.peerName)
NODE
)"

# macOS host entrypoint: install lightweight on-demand VM controller + delegate into isolated Ubuntu Lima VM.
if [ "$(uname -s)" = "Darwin" ]; then
  command -v limactl >/dev/null 2>&1 || {
    echo "collab-join: Install Lima with brew install lima" >&2
    exit 1
  }
  SOURCE_SHA="$(git -C "$REPO" rev-parse --verify HEAD)"
  # Install lightweight aico-lima-host LaunchAgent (~15 MB idle RAM) so the VM can be started/stopped
  # on demand from http://127.0.0.1:7489 without burning battery/RAM when not collaborating.
  LIMA_HOST_DIR="$HOME/.local/share/aico-lima-host"
  LIMA_CFG_DIR="$HOME/.config/aico-lima-host"
  mkdir -p "$LIMA_HOST_DIR" "$LIMA_CFG_DIR" "$HOME/Library/LaunchAgents"
  chmod 700 "$LIMA_CFG_DIR"
  cp "$REPO/native/lima-host/lima-host.mjs" "$REPO/native/lima-host/server.mjs" "$REPO/native/lima-host/aico-vm.5s.sh" "$LIMA_HOST_DIR/"
  chmod +x "$LIMA_HOST_DIR/aico-vm.5s.sh"
  if [ ! -f "$LIMA_CFG_DIR/token" ]; then
    (umask 077 && openssl rand -hex 32 > "$LIMA_CFG_DIR/token")
  fi
  PLIST="$HOME/Library/LaunchAgents/com.aico.lima-host.plist"
  NODE_BIN="$(command -v node)"
  sed -e "s#REPLACE_USER#$USER#g" -e "s#/opt/homebrew/bin/node#$NODE_BIN#g" \
    "$REPO/native/lima-host/com.aico.lima-host.plist.example" > "$PLIST"
  launchctl unload "$PLIST" >/dev/null 2>&1 || true
  if launchctl load -w "$PLIST"; then
    echo "==> VM dashboard installed at http://127.0.0.1:7489"
  else
    echo "collab-join: Could not load the optional dashboard. Use limactl to manage the VM." >&2
  fi

  if ! limactl list -q | grep -Fx "$PEER_NAME" >/dev/null; then
    echo "==> Creating isolated Lima VM $PEER_NAME"
    limactl start --yes --name="$PEER_NAME" "$REPO/docs/collab/lima-collab.yaml"
  else
    limactl start --yes "$PEER_NAME"
  fi
  # The host cwd and home are not mounted. Resolve all paths in the guest.
  guest=(limactl shell --workdir / "$PEER_NAME" -- bash -ec)
  "${guest[@]}" '
    if [ -n "${SSH_AUTH_SOCK:-}" ] || findmnt -rn -t virtiofs,9p,fuse.sshfs >/dev/null; then
      echo "collab-join: Use an isolated VM without host mounts or SSH agent forwarding" >&2
      exit 1
    fi
    sudo hostnamectl set-hostname "$1"
  ' bash "$PEER_NAME"
  # Export this commit only. Never stream the working tree, Git history or local state.
  git -C "$REPO" archive --format=tar "$SOURCE_SHA" -- . \
    ':(exclude)docs' ':(exclude)evidence' ':(exclude).env*' ':(exclude)**/.env*' \
    ':(exclude)*.pem' ':(exclude)*.key' ':(exclude)*.db' ':(exclude)*.sqlite*' \
    ':(exclude)*.age' ':(exclude)aico-join-*.json' \
    | "${guest[@]}" '
        release="$HOME/.local/lib/aico/releases/$1"
        mkdir -p "$release"
        tar -xf - -C "$release"
      ' bash "$SOURCE_SHA"
  exec "${guest[@]}" '
    bundle=$(mktemp)
    trap "rm -f -- \"\$bundle\"" EXIT
    cat > "$bundle"
    export AICO_INSTALL_SOURCE_SHA="$1"
    bash "$HOME/.local/lib/aico/releases/$1/scripts/collab-join.sh" --bundle "$bundle"
  ' bash "$SOURCE_SHA" < "$BUNDLE"
fi

echo "==> Configuring Collab Aico hub $PEER_NAME"
mkdir -p ~/.config/aico ~/.config/systemd/user/aico-web.service.d ~/.local/state/aico ~/workspaces/projects
chmod 700 ~/.config/aico

# Only isolated collaborator hubs with a public identity can join this fleet.
REMOTE="$(node - "$BUNDLE" "$(hostname)" <<'NODE'
const bundle = JSON.parse(require('node:fs').readFileSync(process.argv[2], 'utf8'))
const hub = bundle.remoteHub
if (!hub?.name?.startsWith('collab-') || !hub.publicKey || !hub.fleetHostname) process.exit(0)
if (process.argv[3].toLowerCase().split('.')[0] !== bundle.peerName)
  throw new Error('The guest hostname must match the join bundle peerName')
if (!/^collab-[a-z0-9][a-z0-9-]{0,24}$/.test(hub.name) || hub.name === bundle.peerName ||
    !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/.test(hub.fleetHostname) ||
    hub.fleetHostname.length > 253 || !/^[A-Za-z0-9+/]{59}=$/.test(hub.publicKey))
  throw new Error('Invalid inviting hub identity or hostname')
console.log(hub.name, hub.publicKey, hub.fleetHostname)
NODE
)"
read -r REMOTE_NAME REMOTE_KEY REMOTE_FLEET_HOST <<< "$REMOTE"
if [ -n "$REMOTE" ]; then
  # Read before replacing. Piping into tee on the same file can erase all pins
  # and consumed approvals before the reader starts.
  sudo install -d -m 755 /etc/aico
  sudo node - /etc/aico/fleet-peers.json "$REMOTE_NAME" "$REMOTE_KEY" <<'NODE'
const fs = require('node:fs')
const { createPublicKey } = require('node:crypto')
const [file, name, publicKey] = process.argv.slice(2)
const key = createPublicKey({ key: Buffer.from(publicKey, 'base64'), format: 'der', type: 'spki' })
if (key.asymmetricKeyType !== 'ed25519' || key.export({ format: 'der', type: 'spki' }).toString('base64') !== publicKey)
  throw new Error('Expected an Ed25519 public key')
const current = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : { pins: [] }
if (!Array.isArray(current.pins)) throw new Error('Invalid fleet pins')
if (current.usedAskIds === undefined) current.usedAskIds = []
const pins = current.pins
const idx = pins.findIndex(p => p.name === name)
if (idx >= 0 && pins[idx].publicKey !== publicKey)
  throw new Error('Revoke the old key before enrolling a replacement')
if (pins.some(p => p.name !== name && p.publicKey === publicKey))
  throw new Error('Duplicate fleet identity')
const entry = { name, publicKey, role: 'collaborator' }
if (idx >= 0) pins[idx] = entry
else pins.push(entry)
const next = file + '.tmp-' + process.pid
fs.writeFileSync(next, JSON.stringify(current, null, 2) + '\n', { mode: 0o644, flag: 'wx' })
fs.renameSync(next, file)
NODE
else
  echo "==> Fleet link off. Pairing requires an isolated collab-* hub with a public key and fleet hostname."
fi

# Write identity.json, users.json, previews.caddy and the peer config without echoing secrets.
node - "$BUNDLE" "$REMOTE_FLEET_HOST" <<'NODE'
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const home = os.homedir()
const bundle = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'))
const read = (file, fallback) => fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : fallback
const writeJson = (file, value) => {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const next = file + '.tmp-' + process.pid
  fs.writeFileSync(next, JSON.stringify(value, null, 2) + '\n', { mode: 0o600, flag: 'wx' })
  fs.renameSync(next, file)
}

writeJson(path.join(home, '.config/aico/identity.json'), bundle.identity)
writeJson(path.join(home, '.config/aico/users.json'), bundle.users)

const dropIn = [
  '[Service]',
  'Environment=AICO_IDENTITY_FILE=%h/.config/aico/identity.json',
  'Environment=AICO_HOST_NAME=' + bundle.peerName,
  'Environment=AICO_USERS_CONFIG=%h/.config/aico/users.json',
  'Environment=AICO_PREVIEWS_CADDY_FILE=%h/.local/state/aico/previews.caddy',
  'Environment=AICO_PROJECTS_ROOT=%h/workspaces/projects',
  'Environment=AICO_PORTFOLIO_URL=off',
].join('\n') + '\n'
fs.writeFileSync(
  path.join(home, '.config/systemd/user/aico-web.service.d/10-collab.conf'),
  dropIn,
  { mode: 0o644 },
)

const previewsCaddy = path.join(home, '.local/state/aico/previews.caddy')
if (!fs.existsSync(previewsCaddy)) {
  fs.writeFileSync(previewsCaddy, '# Managed by Aico previews (do not edit by hand)\n', { mode: 0o644 })
}

if (process.argv[3]) {
  const fleetPath = path.join(home, '.config/aico/fleet.json')
  const hostsPath = path.join(home, '.config/tether/hosts.json')
  const current = read(fleetPath, {})
  const hosts = read(hostsPath, [])
  const peers = current.peers ?? []
  const runtime = process.env.XDG_RUNTIME_DIR || '/run/user/' + process.getuid()
  const syncSocket = path.join(runtime, 'aico/sync.sock')
  const name = bundle.remoteHub.name
  const upsert = (entries, values) => {
    const index = entries.findIndex(p => p.name === name)
    if (index >= 0) Object.assign(entries[index], values)
    else entries.push({ name, ...values })
  }
  upsert(peers, {
    endpoint: { address: '127.0.0.1', port: 17449 },
    wan: true,
    peerHub: true,
    personal: false,
    databases: ['web'],
    tunnelHostname: bundle.remoteHub.fleetHostname,
  })
  writeJson(fleetPath, {
    mode: 'full',
    listen: { address: '127.0.0.1', port: 7449 },
    stateDir: path.join(process.env.XDG_STATE_HOME || path.join(home, '.local/state'), 'aico'),
    syncSocket,
    retryMinMs: 2000,
    retryMaxMs: 300000,
    deadMs: 300000,
    statusMs: 30000,
    statusUrl: 'http://127.0.0.1:' + bundle.identity.runtime.backend_port + '/api/status/rows',
    ...current,
    machine: bundle.peerName,
    allowlist: '/etc/aico/fleet-peers.json',
    peerRoot: path.join(runtime, 'aico/fleet'),
    peers,
  })
  // The session hub and web sync discover their peers through this registry.
  upsert(hosts, {
    ssh: name,
    socket: path.join(runtime, 'tether/default/control.sock'),
    sync: syncSocket,
    peerHub: true,
  })
  writeJson(hostsPath, hosts)
}
NODE

# CLI self-updates use npm's global prefix. Tether already searches ~/.local/bin.
if command -v npm >/dev/null; then
  npm_prefix="$(npm prefix -g)"
  if [[ "$npm_prefix" = /usr || "$npm_prefix" = /usr/local ]] && [ ! -w "$npm_prefix" ]; then
    npm config set prefix "$HOME/.local" --location=user
  fi
fi

# Install and start Aico services.
(cd "$REPO" && bash scripts/install.sh --start)

# Preview routes are whole sites in the guest user's private home. Run their
# loopback listener as that user without replacing any system Caddy config.
if command -v caddy >/dev/null 2>&1; then
  cat > "$HOME/.config/aico/Caddyfile" <<'CADDY'
{
	admin off
	auto_https off
}

import ../../.local/state/aico/previews.caddy

:8080 {
	bind 127.0.0.1
	respond "No preview active on this host" 404
}
CADDY
  cat > "$HOME/.config/systemd/user/aico-previews.service" <<UNIT
[Unit]
Description=Aico local previews

[Service]
ExecStart=$(command -v caddy) run --config %h/.config/aico/Caddyfile
Restart=on-failure

[Install]
WantedBy=default.target
UNIT
  systemctl --user --no-ask-password daemon-reload
  systemctl --user --no-ask-password enable aico-previews.service
  systemctl --user --no-ask-password restart aico-previews.service
fi

# Install Cloudflare Tunnel token if included in the bundle (never echoed).
HAS_TOKEN="$(node -e 'const b=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); console.log(b.cloudflare?.tunnelToken ? "yes" : "no")' "$BUNDLE")"
if [ "$HAS_TOKEN" = "yes" ] && command -v cloudflared >/dev/null 2>&1; then
  sudo install -d -m 755 /etc/cloudflared
  node -e 'const b=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); process.stdout.write(String(b.cloudflare.tunnelToken).trim())' "$BUNDLE" \
    | sudo install -m 600 /dev/stdin /etc/cloudflared/collab-token
  sudo tee /etc/systemd/system/cloudflared-collab.service >/dev/null <<UNIT
[Unit]
Description=cloudflared (Collab Aico tunnel)
After=network-online.target
Wants=network-online.target

[Service]
TimeoutStartSec=15
Type=notify
ExecStart=$(command -v cloudflared) --no-autoupdate tunnel run --token-file /etc/cloudflared/collab-token
Restart=on-failure
RestartSec=5s

[Install]
WantedBy=multi-user.target
UNIT
  sudo systemctl --no-ask-password daemon-reload
  sudo systemctl --no-ask-password enable cloudflared-collab.service
  sudo systemctl --no-ask-password restart cloudflared-collab.service
fi

# Install and start local cloudflared TCP forwarder for the inviting hub's fleet tunnel.
if [ -n "$REMOTE_FLEET_HOST" ] && command -v cloudflared >/dev/null 2>&1; then
  sudo tee /etc/systemd/system/cloudflared-fleet-remote.service >/dev/null <<UNIT
[Unit]
Description=cloudflared TCP forwarder for remote Collab Aico hub
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
ExecStart=$(command -v cloudflared) access tcp --hostname ${REMOTE_FLEET_HOST} --url 127.0.0.1:17449
Restart=always
RestartSec=5s

[Install]
WantedBy=multi-user.target
UNIT
  sudo systemctl --no-ask-password daemon-reload
  sudo systemctl --no-ask-password enable cloudflared-fleet-remote.service
  sudo systemctl --no-ask-password restart cloudflared-fleet-remote.service
fi

echo ""
echo "==> Aico installed at http://localhost:3002"
[ -n "$REMOTE" ] || exit 0

# Return the public collaborator identity to the inviting hub.
ID_JSON="$("$HOME/.local/bin/tether" fleet identity collaborator)"
PAIRING="$(node -e 'const d=JSON.parse(process.argv[1]); console.log("aico-peer:" + Buffer.from(JSON.stringify(d)).toString("base64url"))' "$ID_JSON")"
INVITE_URL="$(node -e 'const b=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); console.log(b.inviteUrl || "")' "$BUNDLE")"

echo "==> Paste this pairing string into ${INVITE_URL:-your invite page}:"
echo ""
echo "$PAIRING"
echo ""
