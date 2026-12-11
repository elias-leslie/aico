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

PEER_NAME="$(node -e 'const b=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); console.log(b.peerName || "collab-dev")' "$BUNDLE")"

# macOS host entrypoint: install lightweight on-demand VM controller + delegate into isolated Ubuntu Lima VM.
if [ "$(uname -s)" = "Darwin" ]; then
  command -v limactl >/dev/null 2>&1 || {
    echo "collab-join: Lima is not installed. Run: brew install lima cloudflared node" >&2
    exit 1
  }
  # Install lightweight aico-lima-host LaunchAgent (~15 MB idle RAM) so the VM can be started/stopped
  # on demand from http://127.0.0.1:7489 without burning battery/RAM when not collaborating.
  LIMA_HOST_DIR="$HOME/.local/share/aico-lima-host"
  LIMA_CFG_DIR="$HOME/.config/aico-lima-host"
  mkdir -p "$LIMA_HOST_DIR" "$LIMA_CFG_DIR" "$HOME/Library/LaunchAgents"
  chmod 700 "$LIMA_CFG_DIR"
  cp "$REPO/native/lima-host/lima-host.mjs" "$REPO/native/lima-host/server.mjs" "$REPO/native/lima-host/aico-vm.5s.sh" "$LIMA_HOST_DIR/"
  chmod +x "$LIMA_HOST_DIR/aico-vm.5s.sh"
  if [ ! -f "$LIMA_CFG_DIR/token" ]; then
    openssl rand -hex 32 > "$LIMA_CFG_DIR/token"
    chmod 600 "$LIMA_CFG_DIR/token"
  fi
  PLIST="$HOME/Library/LaunchAgents/com.aico.lima-host.plist"
  NODE_BIN="$(command -v node)"
  sed -e "s#REPLACE_USER#$USER#g" -e "s#/opt/homebrew/bin/node#$NODE_BIN#g" \
    "$REPO/native/lima-host/com.aico.lima-host.plist.example" > "$PLIST"
  launchctl unload "$PLIST" >/dev/null 2>&1 || true
  launchctl load -w "$PLIST" >/dev/null 2>&1 || true
  echo "==> On-demand VM dashboard ready at http://127.0.0.1:7489 (bookmark or Add to Dock)"

  if ! limactl list -q | grep -qx "$PEER_NAME"; then
    echo "==> Creating isolated Lima VM $PEER_NAME (on-demand; stop anytime from http://127.0.0.1:7489)"
    limactl start --yes --name="$PEER_NAME" "$REPO/docs/collab/lima-collab.yaml"
  else
    limactl start "$PEER_NAME" >/dev/null 2>&1 || true
  fi
  limactl shell "$PEER_NAME" -- sudo hostnamectl set-hostname "$PEER_NAME" || true
  limactl shell "$PEER_NAME" -- bash -c 'mkdir -p ~/src/aico ~/.config/aico && chmod 700 ~/.config/aico'
  tar -C "$REPO" --exclude=node_modules --exclude=.next --exclude=.git -cf - . \
    | limactl shell "$PEER_NAME" -- tar -xf - -C ~/src/aico
  limactl shell "$PEER_NAME" -- bash -c 'cat > ~/.config/aico/join-bundle.json && chmod 600 ~/.config/aico/join-bundle.json' < "$BUNDLE"
  exec limactl shell "$PEER_NAME" -- bash ~/src/aico/scripts/collab-join.sh --bundle ~/.config/aico/join-bundle.json
fi

echo "==> Configuring Collab Aico hub $PEER_NAME"
mkdir -p ~/.config/aico ~/.config/systemd/user/aico-web.service.d ~/.local/state/aico ~/workspaces/projects
chmod 700 ~/.config/aico

# Write identity.json, users.json, previews.caddy, and fleet config without echoing secrets.
node - "$BUNDLE" <<'NODE'
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const home = os.homedir()
const bundle = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'))
const writeJson = (p, val, mode) => {
  fs.mkdirSync(path.dirname(p), { recursive: true })
  fs.writeFileSync(p, `${JSON.stringify(val, null, 2)}\n`, { mode })
}

writeJson(path.join(home, '.config/aico/identity.json'), bundle.identity, 0o600)
writeJson(path.join(home, '.config/aico/users.json'), bundle.users, 0o600)

const dropIn = [
  '[Service]',
  'Environment=AICO_IDENTITY_FILE=%h/.config/aico/identity.json',
  `Environment=AICO_HOST_NAME=${bundle.peerName}`,
  'Environment=AICO_USERS_CONFIG=%h/.config/aico/users.json',
  `Environment=AICO_PREVIEWS_DOMAIN=${bundle.domain || 'summitflow.dev'}`,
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

if (bundle.remoteHub?.name && bundle.remoteHub?.fleetHostname) {
  const fleetPath = path.join(home, '.config/aico/fleet.json')
  const current = fs.existsSync(fleetPath) ? JSON.parse(fs.readFileSync(fleetPath, 'utf8')) : {}
  const peers = Array.isArray(current.peers) ? current.peers : []
  const entry = {
    name: bundle.remoteHub.name,
    endpoint: { address: '127.0.0.1', port: 17449 },
    wan: true,
    peerHub: true,
    tunnelHostname: bundle.remoteHub.fleetHostname,
  }
  const idx = peers.findIndex((p) => p.name === entry.name)
  if (idx >= 0) peers[idx] = { ...peers[idx], ...entry }
  else peers.push(entry)
  writeJson(
    fleetPath,
    {
      ...current,
      machine: bundle.peerName,
      allowlist: '/etc/aico/fleet-peers.json',
      listen: current.listen || { address: '127.0.0.1', port: 7449 },
      peers,
    },
    0o600,
  )
}
NODE

# Pin the inviting hub's Ed25519 key in /etc/aico/fleet-peers.json if present.
REMOTE_NAME="$(node -e 'const b=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); console.log(b.remoteHub?.name || "")' "$BUNDLE")"
REMOTE_KEY="$(node -e 'const b=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); console.log(b.remoteHub?.publicKey || "")' "$BUNDLE")"
if [ -n "$REMOTE_NAME" ] && [ -n "$REMOTE_KEY" ]; then
  sudo install -d -m 755 /etc/aico
  node - "$REMOTE_NAME" "$REMOTE_KEY" <<'NODE' | sudo tee /etc/aico/fleet-peers.json >/dev/null
const fs = require('node:fs')
const [name, publicKey] = process.argv.slice(2)
const current = fs.existsSync('/etc/aico/fleet-peers.json')
  ? JSON.parse(fs.readFileSync('/etc/aico/fleet-peers.json', 'utf8'))
  : { pins: [] }
const pins = Array.isArray(current.pins) ? current.pins : []
const idx = pins.findIndex((p) => p.name === name)
const entry = { name, publicKey, role: 'full' }
if (idx >= 0) pins[idx] = entry
else pins.push(entry)
process.stdout.write(`${JSON.stringify({ ...current, pins }, null, 2)}\n`)
NODE
  sudo chmod 644 /etc/aico/fleet-peers.json
fi

# Install and start Aico services.
(cd "$REPO" && bash scripts/install.sh --start)

# Configure loopback Caddy for previews if installed.
if command -v caddy >/dev/null 2>&1; then
  sudo tee /etc/caddy/Caddyfile >/dev/null <<CADDY
{
	admin off
	auto_https off
}

:8080 {
	bind 127.0.0.1
	import $HOME/.local/state/aico/previews.caddy
	handle {
		respond "No preview active on this host" 404
	}
}
CADDY
  sudo systemctl enable --now caddy >/dev/null 2>&1 || true
  sudo systemctl restart caddy >/dev/null 2>&1 || true
fi

# Install Cloudflare Tunnel token if included in the bundle (never echoed).
HAS_TOKEN="$(node -e 'const b=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); console.log(b.cloudflare?.tunnelToken ? "yes" : "no")' "$BUNDLE")"
if [ "$HAS_TOKEN" = "yes" ] && command -v cloudflared >/dev/null 2>&1; then
  sudo install -d -m 755 /etc/cloudflared
  node -e 'const b=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); process.stdout.write(String(b.cloudflare.tunnelToken).trim())' "$BUNDLE" \
    | sudo tee /etc/cloudflared/collab-token >/dev/null
  sudo chmod 600 /etc/cloudflared/collab-token
  sudo chown root:root /etc/cloudflared/collab-token
  sudo tee /etc/systemd/system/cloudflared-collab.service >/dev/null <<'UNIT'
[Unit]
Description=cloudflared (Collab Aico tunnel)
After=network-online.target
Wants=network-online.target

[Service]
TimeoutStartSec=15
Type=notify
ExecStart=/usr/bin/cloudflared --no-autoupdate tunnel run --token-file /etc/cloudflared/collab-token
Restart=on-failure
RestartSec=5s

[Install]
WantedBy=multi-user.target
UNIT
  sudo systemctl daemon-reload
  sudo systemctl enable --now cloudflared-collab.service
fi

# Install and start local cloudflared TCP forwarder for the inviting hub's fleet tunnel.
REMOTE_FLEET_HOST="$(node -e 'const b=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); console.log(b.remoteHub?.fleetHostname || "")' "$BUNDLE")"
if [ -n "$REMOTE_FLEET_HOST" ] && command -v cloudflared >/dev/null 2>&1; then
  if [[ "$REMOTE_FLEET_HOST" =~ ^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$ ]]; then
    CLOUDFLARED_BIN="$(command -v cloudflared)"
    sudo tee /etc/systemd/system/cloudflared-fleet-remote.service >/dev/null <<UNIT
[Unit]
Description=cloudflared TCP forwarder for remote Collab Aico hub
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
ExecStart=${CLOUDFLARED_BIN} access tcp --hostname ${REMOTE_FLEET_HOST} --url 127.0.0.1:17449
Restart=always
RestartSec=5s

[Install]
WantedBy=multi-user.target
UNIT
    sudo systemctl daemon-reload
    sudo systemctl enable --now cloudflared-fleet-remote.service
    sudo systemctl restart cloudflared-fleet-remote.service
  else
    echo "collab-join: skipping cloudflared-fleet-remote.service (invalid remoteHub.fleetHostname)" >&2
  fi
fi

# Generate Ed25519 fleet identity and print the 1-line pairing string.
ID_JSON="$("$HOME/.local/bin/tether" fleet identity full)"
PAIRING="$(node -e 'const d=JSON.parse(process.argv[1]); console.log("aico-peer:" + Buffer.from(JSON.stringify(d)).toString("base64url"))' "$ID_JSON")"
INVITE_URL="$(node -e 'const b=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); console.log(b.inviteUrl || "")' "$BUNDLE")"

echo ""
echo "==> Done! Your local Aico hub is running at http://localhost:3002"
echo "==> Paste this pairing string into ${INVITE_URL:-your invite page}:"
echo ""
echo "$PAIRING"
echo ""
