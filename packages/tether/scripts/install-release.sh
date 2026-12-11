#!/usr/bin/env bash
# Install an already built release (dist/tether.mjs, bin/tether and the
# `st aico` client) into the stable path ~/.local/lib/tether, without building.
# SummitFlow's rendered tether@default.service runs it as ExecStartPre, so
# `st service rebuild aico --worker tether@default` puts the release it built
# live on restart. scripts/install.sh runs it for source installs.
set -euo pipefail

repo=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
# A source checkout keeps the root-watch script and its aico_cli package in
# native/host-steward; an installed release (what a hub sends to a host) has
# the single self-contained zipapp already built under scripts/.
root_watch="$repo/scripts/aico-root-watch.py"
root_watch_tmp=""
cleanup_root_watch() {
  [ -z "$root_watch_tmp" ] || rm -f "$root_watch_tmp"
}
trap cleanup_root_watch EXIT
if [ ! -f "$root_watch" ]; then
  steward_dir="$repo/../../native/host-steward"
  if [ -f "$steward_dir/aico_cli/bundle.py" ]; then
    root_watch_tmp="$(mktemp "${TMPDIR:-/tmp}/aico-root-watch.XXXXXX")"
    python3 "$steward_dir/aico_cli/bundle.py" "$steward_dir" "$root_watch_tmp"
    root_watch="$root_watch_tmp"
  else
    root_watch="$steward_dir/aico-root-watch.py"
  fi
fi
lib_dir="${TETHER_LIB_DIR:-$HOME/.local/lib/tether}"

install_copy() {
  local source="$1" target="$2" mode="$3"
  [ -f "$source" ] || {
    echo "tether install-release: missing $source" >&2
    exit 1
  }
  if [ -f "$target" ] && cmp -s "$source" "$target"; then
    return 0
  fi
  mkdir -p "$(dirname "$target")"
  local tmp
  tmp="$(mktemp "$target.XXXXXX")"
  cp "$source" "$tmp"
  chmod "$mode" "$tmp"
  mv -f "$tmp" "$target"
  echo "installed $target from $repo"
}

install_copy "$repo/dist/tether.mjs" "$lib_dir/dist/tether.mjs" 0644
install_copy "$repo/bin/tether" "$lib_dir/bin/tether" 0755
install_copy "$root_watch" "$lib_dir/scripts/aico-root-watch.py" 0755
install_copy "$repo/scripts/aico-blank-slate" "$lib_dir/scripts/aico-blank-slate" 0755
# The installer itself, so a hub can install this release on a remote host
# (src/hub/update.ts sends the installed release there).
install_copy "$repo/scripts/install-release.sh" "$lib_dir/scripts/install-release.sh" 0755
install_copy "$repo/scripts/install-shims.sh" "$lib_dir/scripts/install-shims.sh" 0644
if [ -f "$repo/signed-update.json" ]; then
  install_copy "$repo/signed-update.json" "$lib_dir/signed-update.json" 0600
else
  rm -f "$lib_dir/signed-update.json"
fi
# shellcheck source=scripts/install-shims.sh
source "$repo/scripts/install-shims.sh"
install_shims "$repo" "$lib_dir"
# A machine holding the update signing key (a full peer that publishes
# releases) signs what it just installed, so its hub can send this release to
# peers on link-up (src/hub/update.ts pushRelease). Elsewhere the release stays
# as received: signed by its sender, or unsigned.
signing_key="${AICO_DATA_DIR:-${XDG_STATE_HOME:-$HOME/.local/state}/aico}/secrets/update-signing-key"
if [ ! -f "$repo/signed-update.json" ] && [ -f "$signing_key" ]; then
  "$lib_dir/bin/tether" fleet sign-update "$lib_dir" >/dev/null ||
    echo "tether install-release: could not sign $lib_dir; peers will not receive this release" >&2
fi
