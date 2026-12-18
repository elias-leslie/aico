#!/usr/bin/env bash
# Run as root inside the isolated Lima guest during setup, never on normal boots.
# Keep this with the installer so reruns can repair an older, partially prepared VM.
set -euo pipefail

[[ "${2:-}" =~ ^[0-9]+\.[0-9]+$ ]] || { echo "collab-join: missing Go version for aico-hook" >&2; exit 1; }
go_package="golang-$2-go"

node_ready() {
  command -v npm >/dev/null && node -e '
    const [major, minor] = process.versions.node.split(".").map(Number)
    process.exit(major > 22 || (major === 22 && minor >= 19) ? 0 : 1)
  '
}

tools=(curl git gh rg jq tmux openssl make g++ python3 caddy restic)
if [ "$1" = tunnel ]; then tools+=(cloudflared); fi
ready=true
for tool in "${tools[@]}"; do
  command -v "$tool" >/dev/null || ready=false
done
if "$ready" && node_ready && [[ "$(dpkg-query -W -f='${Status}' "$go_package" 2>/dev/null)" = 'install ok installed' ]]; then exit 0; fi

export DEBIAN_FRONTEND=noninteractive
apt-get update
apt-get install -y --no-install-recommends \
  ca-certificates curl git gh ripgrep jq tmux openssl build-essential python3 python3-venv \
  caddy restic gnupg lsb-release "$go_package"
# Only the user service in collab-join.sh should be serving previews.
systemctl --no-ask-password disable --now caddy.service
if ! node_ready; then
  curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
  apt-get install -y nodejs
  node_ready || { echo "collab-join: Ubuntu needs Node.js 22.19+ with npm" >&2; exit 1; }
fi
if [ "$1" = tunnel ] && ! command -v cloudflared >/dev/null; then
  install -d -m 0755 /usr/share/keyrings
  curl -fsSL https://pkg.cloudflare.com/cloudflare-main.gpg -o /usr/share/keyrings/cloudflare-main.gpg
  echo 'deb [signed-by=/usr/share/keyrings/cloudflare-main.gpg] https://pkg.cloudflare.com/cloudflared any main' \
    > /etc/apt/sources.list.d/cloudflared.list
  apt-get update
  apt-get install -y cloudflared
fi
