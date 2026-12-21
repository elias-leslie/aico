#!/usr/bin/env bash
# Join a Collab Aico hub using the authenticated join bundle downloaded from /invite?id=...
#
#   ./scripts/collab-join.sh --bundle ~/Downloads/aico-join-nate-mbp.json
#
# Add --existing-vm NAME on macOS to use a running guest without touching the Mac dashboard or ports.
# Managed Fleet enrollment is the next step after a shared-workspace install. Use --standalone for local-only work.
# On macOS: creates/starts an isolated Lima VM (`collab-<deviceSlug>`) and runs the
# Linux phase inside it (zero host home mounts, forwardAgent: false).
# On Linux (or inside Lima/WSL2): installs Aico, applies identity/users/Caddy/cloudflared
# config from the bundle. A separate peer-hub bundle can also configure its inviting hub.
set -euo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BUNDLE=""
EXISTING_VM=""
STANDALONE=""

while [ $# -gt 0 ]; do
  case "$1" in
    --bundle)
      [ $# -ge 2 ] || { echo "collab-join: --bundle requires a file path" >&2; exit 2; }
      BUNDLE="$2"
      shift 2
      ;;
    --existing-vm)
      [ $# -ge 2 ] && [ -n "$2" ] || { echo "collab-join: --existing-vm requires a name" >&2; exit 2; }
      EXISTING_VM="$2"
      shift 2
      ;;
    --standalone)
      STANDALONE=--standalone
      shift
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
TARGET="$(node - "$BUNDLE" "$STANDALONE" <<'NODE'
let b
try {
  b = JSON.parse(require('node:fs').readFileSync(process.argv[2], 'utf8'))
} catch {
  throw new Error('Cannot read the join bundle as JSON')
}
if (b?.schemaVersion !== 1 || typeof b.peerName !== 'string' || !/^collab-[a-z0-9][a-z0-9-]{0,27}$/.test(b.peerName) ||
    !Number.isInteger(b.identity?.runtime?.backend_port) || !b.users?.users?.some(u => u.role === 'owner' && u.email))
  throw new Error('Expected a Collab Aico join bundle')
const hub = b.remoteHub
const legacyPeer = hub?.name?.startsWith('collab-') && hub.publicKey && hub.fleetHostname
const mode = process.argv[3] === '--standalone' ? 'standalone' :
  b.fleetMode ?? (legacyPeer || b.cloudflare?.tunnelToken ? 'peer' : 'managed')
if (!['standalone', 'managed', 'peer'].includes(mode)) throw new Error('Invalid Fleet setup mode')
const pair = mode === 'peer' && legacyPeer
if ((mode === 'managed' || pair) && b.peerName.length > 32)
  throw new Error('Choose a device name of up to 25 letters, digits or hyphens for Fleet pairing.')
const tunnel = mode === 'peer' && (b.cloudflare?.tunnelToken || pair)
const owner = b.users.users.find(u => u.role === 'owner').email.toLowerCase()
const ownerHash = require('node:crypto').createHash('sha256').update(owner).digest('hex')
console.log(b.peerName, b.identity.runtime.backend_port, tunnel ? 'tunnel' : 'local', mode, pair ? 'peer' : 'none', ownerHash)
NODE
)"
read -r PEER_NAME PORT NETWORK FLEET_MODE PAIR OWNER_HASH <<< "$TARGET"

# Check both direct Linux joins and resumed guests before changing anything in
# them. Do not copy the private bundle or disclose its owner to a different VM.
check_owner='
  const fs = require("node:fs")
  const file = require("node:path").join(require("node:os").homedir(), ".config/aico/users.json")
  const hash = u => require("node:crypto").createHash("sha256").update(u.email.toLowerCase()).digest("hex")
  if (!JSON.parse(fs.readFileSync(file, "utf8")).users.some(u => u.role === "owner" && hash(u) === process.argv[1]))
    throw new Error("This VM belongs to a different Aico owner. Use the matching setup file or a separate VM.")
'

check_aico() {
  # Match the startup allowance in deploy-remote.sh. Both web and Tether must be ready.
  curl --noproxy '*' --retry-connrefused --retry 30 --retry-delay 1 -fsS "http://127.0.0.1:$PORT/health" |
    node -e '
      let result
      try { result = JSON.parse(require("node:fs").readFileSync(0, "utf8")) } catch {}
      process.exit(result?.service === "aico-web" && result.status === "healthy" && result.tether?.status === "healthy" ? 0 : 1)
    '
}

finish_join() {
  if [ -n "$EXISTING_VM" ]; then
    echo "==> Verified Aico and Tether inside $PEER_NAME"
  else
    echo "==> Verified Aico and Tether at http://localhost:$PORT"
  fi
  if [ "$PAIR" = peer ]; then
    local identity
    identity="$("$@" fleet identity collaborator)"
    echo "==> Paste this pairing string into your invite page:"
    node -e 'console.log("aico-peer:" + Buffer.from(JSON.stringify({ ...JSON.parse(process.argv[1]), dial: true })).toString("base64url"))' "$identity"
  elif [ "$FLEET_MODE" = managed ]; then
    echo "==> Fleet enrollment pending for $PEER_NAME."
    if [ "$(uname -s)" = Darwin ]; then
      echo 'In signed-in Setup Assist, use Download Mac kit when your Fleet offer is ready.'
    else
      echo 'Use the managed Ubuntu guest enrollment procedure with the hub owner.'
    fi
  elif [ "$FLEET_MODE" = standalone ]; then
    echo '==> Standalone Aico setup complete.'
  fi
}

# macOS host entrypoint: install lightweight on-demand VM controller + delegate into isolated Ubuntu Lima VM.
if [ "$(uname -s)" = "Darwin" ]; then
  command -v limactl >/dev/null 2>&1 || {
    echo "collab-join: Install Lima with brew install lima" >&2
    exit 1
  }
  SOURCE_SHA="$(git -C "$REPO" rev-parse --verify HEAD)"
  git -C "$REPO" cat-file -e "$SOURCE_SHA:scripts/collab-guest.sh" || {
    echo "collab-join: Open the verified Aico checkout with the complete Mac installer" >&2
    exit 1
  }
  instances="$(limactl list -q)" || {
    echo "collab-join: Cannot list Lima instances. Check limactl list before retrying." >&2
    exit 1
  }
  if [ -n "$EXISTING_VM" ]; then
    if [ "$PEER_NAME" != "$EXISTING_VM" ] || ! grep -Fx "$EXISTING_VM" >/dev/null <<< "$instances"; then
      echo "collab-join: Choose the existing Lima VM named in this setup file." >&2
      exit 1
    fi
  else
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
    node - "$REPO/native/lima-host/com.aico.lima-host.plist.example" > "$PLIST" <<'NODE'
const xml = value => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
const paths = { REPLACE_HOME: process.env.HOME, REPLACE_NODE: process.execPath }
const template = require('node:fs').readFileSync(process.argv[2], 'utf8')
process.stdout.write(template.replace(/REPLACE_(?:HOME|NODE)/g, key => xml(paths[key])))
NODE
    launchctl unload "$PLIST" >/dev/null 2>&1 || true
    if launchctl load -w "$PLIST"; then
      echo "==> VM dashboard installed at http://127.0.0.1:7489"
    else
      echo "collab-join: Could not load the optional dashboard. Use limactl to manage the VM." >&2
    fi

    if ! grep -Fx "$PEER_NAME" >/dev/null <<< "$instances"; then
      echo "==> Creating isolated Lima VM $PEER_NAME"
      limactl start --yes --name="$PEER_NAME" "$REPO/docs/collab/lima-collab.yaml"
    else
      limactl start --yes "$PEER_NAME"
    fi
  fi
  # The host cwd and home are not mounted. Resolve all paths in the guest.
  guest=(limactl shell --workdir / "$PEER_NAME" -- bash -ec)
  "${guest[@]}" '
    if [ -n "${SSH_AUTH_SOCK:-}" ] || ! mounts="$(findmnt -rn -o FSTYPE)" || grep -Ex "virtiofs|9p|fuse\.sshfs" >/dev/null <<< "$mounts"; then
      echo "collab-join: Use an isolated VM without host mounts or SSH agent forwarding" >&2
      exit 1
    fi
    if ! sudo test -f /etc/cloud/cloud.cfg.d/99-aico-hostname.cfg; then
      echo "collab-join: This VM is not prepared for Aico. Check its Lima provisioning before retrying." >&2
      exit 1
    fi
    if [ -f "$HOME/.config/aico/users.json" ]; then node -e "$2" "$3"; fi
    if [ -n "$4" ]; then
      [ "$(hostname -s)" = "$1" ] || { echo "collab-join: The running guest hostname does not match." >&2; exit 1; }
    else
      sudo hostnamectl set-hostname "$1"
    fi
  ' bash "$PEER_NAME" "$check_owner" "$OWNER_HASH" "$EXISTING_VM"
  # Export this commit only. Never stream the working tree, Git history or local state.
  git -C "$REPO" -c tar.umask=0077 archive --format=tar "$SOURCE_SHA" -- . \
    ':(exclude)docs' ':(exclude)evidence' ':(exclude)native/lima-host' ':(exclude).env*' ':(exclude)**/.env*' \
    ':(exclude)*.pem' ':(exclude)*.key' ':(exclude)*.db' ':(exclude)*.sqlite*' \
    ':(exclude)*.age' ':(exclude)aico-join-*.json' \
    | "${guest[@]}" '
        release="$HOME/.local/lib/aico/releases/$1"
        mkdir -p "$release"
        tar -xf - -C "$release"
        # Use the signed Ubuntu package for the module, even if /usr/bin/go is older.
        go_series=$(sed -nE "s/^go ([0-9]+\.[0-9]+).*$/\1/p" "$release/native/hook/go.mod")
        sudo bash "$release/scripts/collab-guest.sh" "$2" "$go_series" < /dev/null
      ' bash "$SOURCE_SHA" "$NETWORK"
  "${guest[@]}" '
    bundle=$(mktemp)
    trap "rm -f -- \"\$bundle\"" EXIT
    cat > "$bundle"
    export AICO_INSTALL_SOURCE_SHA="$1" AICO_LIMA_JOIN=1
    args=(--bundle "$bundle")
    if [ -n "$2" ]; then args+=("$2"); fi
    bash "$HOME/.local/lib/aico/releases/$1/scripts/collab-join.sh" "${args[@]}"
  ' bash "$SOURCE_SHA" "$STANDALONE" < "$BUNDLE"
  if [ -z "$EXISTING_VM" ]; then
    check_aico || {
      echo "collab-join: Ubuntu is ready but Mac port $PORT is not reaching Aico. Check port conflicts and Lima forwarding." >&2
      exit 1
    }
    # The assisted kit removes the checkout after joining. Keep the two committed
    # Mac sources beside the dashboard, without building or installing the app.
    if git -C "$REPO" archive --format=tar "$SOURCE_SHA:native/lima-host" -- AicoMenu.swift install-menu.sh |
      tar -xf - -C "$LIMA_HOST_DIR"; then
      echo "==> Optional Mac menu: bash ~/.local/share/aico-lima-host/install-menu.sh --guest $PEER_NAME --web-url http://127.0.0.1:$PORT"
    else
      echo 'collab-join: Could not save the optional menu installer. Use limactl to manage the VM.' >&2
    fi
  fi
  finish_join limactl shell --workdir / "$PEER_NAME" -- bash -ec '"$HOME/.local/bin/tether" "$@"' bash
  exit 0
fi

if [ -n "$EXISTING_VM" ]; then
  echo "collab-join: Use --existing-vm on the Mac host." >&2
  exit 2
fi
echo "==> Configuring Collab Aico hub $PEER_NAME"
if [ -f "$HOME/.config/aico/users.json" ]; then node -e "$check_owner" "$OWNER_HASH"; fi
if [ "$NETWORK" = tunnel ] && ! command -v cloudflared >/dev/null; then
  echo "collab-join: Install cloudflared in Ubuntu for this hub's tunnel before joining." >&2
  exit 1
fi
mkdir -p ~/.config/aico ~/.config/systemd/user/aico-web.service.d ~/.local/state/aico ~/workspaces/projects
chmod 700 ~/.config/aico

# Only isolated collaborator hubs with a public identity can join this fleet.
REMOTE="$(node - "$BUNDLE" "$(hostname)" "$PAIR" <<'NODE'
const bundle = JSON.parse(require('node:fs').readFileSync(process.argv[2], 'utf8'))
const hub = bundle.remoteHub
if (process.argv[4] !== 'peer') process.exit(0)
if (process.argv[3].toLowerCase().split('.')[0] !== bundle.peerName)
  throw new Error('The guest hostname must match the join bundle peerName')
if (!/^collab-[a-z0-9][a-z0-9-]{0,24}$/.test(hub.name) || hub.name === bundle.peerName ||
    !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/.test(hub.fleetHostname) ||
    hub.fleetHostname.length > 253 || !/^[A-Za-z0-9+/]{59}=$/.test(hub.publicKey))
  throw new Error('Invalid inviting hub identity or hostname')
// An empty database list may precede approval or survive revocation. A
// sync-only invitation must not convert this route, even without a pin.
const fs = require('node:fs')
const fleet = require('node:path').join(require('node:os').homedir(), '.config/aico/fleet.json')
if (fs.existsSync(fleet)) {
  const current = JSON.parse(fs.readFileSync(fleet, 'utf8'))
  if (current.machine && current.machine !== bundle.peerName)
    throw new Error('The existing Fleet guest does not match this setup file.')
  if (current.peers?.some(p => p.name === hub.name &&
    (p.personal === true || (p.databases !== undefined &&
      (!Array.isArray(p.databases) || !p.databases.includes('web'))))))
    throw new Error('A separate machine link already uses this name. Leaving web sync off.')
}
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
const missingIds = current.usedAskIds === undefined
if (missingIds) current.usedAskIds = []
const pins = current.pins
const idx = pins.findIndex(p => p.name === name)
if (idx >= 0 && pins[idx].publicKey !== publicKey)
  throw new Error('Revoke the old key before enrolling a replacement')
if (pins.some(p => p.name !== name && p.publicKey === publicKey))
  throw new Error('Duplicate fleet identity')
if (idx >= 0) {
  if (pins[idx].manage !== undefined || pins[idx].role !== 'collaborator')
    throw new Error('This key has a different role. It cannot be reused for web sync.')
  if (!missingIds) process.exit(0)
} else pins.push({ name, publicKey, role: 'collaborator' })
const next = file + '.tmp-' + process.pid
fs.writeFileSync(next, JSON.stringify(current, null, 2) + '\n', { mode: 0o644, flag: 'wx' })
fs.renameSync(next, file)
NODE
fi

# The guest phase runs for direct Ubuntu installs and for Lima. Set up
# runtime prerequisites before starting either service on a fresh machine.
if [[ -d $REPO/team && ! -x /snap/bin/chromium ]]; then
  if ! command -v snap >/dev/null; then
    sudo apt-get update
    sudo apt-get install -y snapd
  fi
  sudo snap install chromium
fi
if [[ -d $REPO/team || ${AICO_LIMA_JOIN:-} == 1 ]]; then
  go_series=$(sed -nE 's/^go ([0-9]+\.[0-9]+).*$/\1/p' "$REPO/native/hook/go.mod")
  [[ $go_series =~ ^[0-9]+\.[0-9]+$ ]] || { echo "Missing hook Go version" >&2; exit 1; }
  hook_go="/usr/lib/go-$go_series/bin/go"
  if [[ ${AICO_LIMA_JOIN:-} != 1 && ! -x $hook_go ]]; then
    if command -v go >/dev/null && [[ $(go env GOVERSION) == go"$go_series".* ]]; then
      hook_go=$(command -v go)
    else
      sudo apt-get update
      sudo apt-get install -y "golang-$go_series-go"
    fi
  fi
  AICO_HOOK_REL="${AICO_INSTALL_SOURCE_SHA:-}" AICO_HOOK_GO="$hook_go" \
    bash "$REPO/native/hook/install.sh" --binary-only < /dev/null
fi

# Write identity.json, users.json, previews.caddy and the peer config without echoing secrets.
node - "$BUNDLE" "$REMOTE_FLEET_HOST" "$REPO/team" "$FLEET_MODE" <<'NODE'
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

const separatePeerHub = process.argv[5] === 'peer'
if (!separatePeerHub) {
  if (bundle.identity.hosts) delete bundle.identity.hosts.browser_frontend
  delete bundle.identity.access
}
writeJson(path.join(home, '.config/aico/identity.json'), bundle.identity)
const usersPath = path.join(home, '.config/aico/users.json')
if (!fs.existsSync(usersPath)) writeJson(usersPath, bundle.users)

const browserEnv = fs.existsSync(process.argv[4]) ? [
  'Environment=ST_BROWSER_DISABLE_DEFAULT_VM_HOST=1',
  'Environment=ST_BROWSER_LOCAL_CHROME=/snap/bin/chromium',
] : []
const dropIn = [
  '[Service]',
  ...browserEnv,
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

// The standard workstation unit points at the installer's own Aico hub.
// Never send a guest's Needs you links there.
const tetherDropIn = path.join(home, '.config/systemd/user/tether@default.service.d')
fs.mkdirSync(tetherDropIn, { recursive: true })
const publicHost = bundle.identity.hosts?.browser_frontend
const origin = separatePeerHub && bundle.cloudflare?.tunnelToken && /^[a-z0-9][a-z0-9.-]+$/.test(publicHost ?? '')
  ? 'Environment=TETHER_AICO_URL=https://' + publicHost
  : 'UnsetEnvironment=TETHER_AICO_URL'
fs.writeFileSync(path.join(tetherDropIn, '10-collab.conf'), ['[Service]', ...browserEnv, origin, ''].join('\n'))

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
    dial: true,
    personal: false,
    databases: ['web'],
    syncUsers: bundle.users.users.filter(u => u.role === 'collaborator').map(u => u.email),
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

# A rerun can change the drop-ins without changing the service templates.
systemctl --user --no-ask-password daemon-reload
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
if [ "$FLEET_MODE" = peer ] && [ "$HAS_TOKEN" = "yes" ] && command -v cloudflared >/dev/null 2>&1; then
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

check_aico || {
  echo "collab-join: Aico or Tether is not ready in Ubuntu. Check journalctl --user -u aico-web -u tether@default." >&2
  exit 1
}
if [ -d "$REPO/team" ]; then
  echo "==> Checking agent integrations and installing the approved team tools"
  bash "$REPO/scripts/collab-team.sh" --apply "$REPO/team" --root "$REPO"
elif [ -f "$REPO/scripts/collab-adapters.sh" ]; then
  bash "$REPO/scripts/collab-adapters.sh" --apply --root "$REPO"
fi
if [ "${AICO_LIMA_JOIN:-}" != 1 ]; then finish_join "$HOME/.local/bin/tether"; fi
