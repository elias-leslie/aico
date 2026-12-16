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
mkdir -p "$lib_dir"

# Acquire the update lock when called standalone; update.ts already holds it
# on fd 9 (Wave 2+ also sets TETHER_UPDATE_LOCKED=1, while pre-Wave-2 updaters
# inherit fd 9 without setting the env var). Reuse any inherited fd (>2) that
# already references $lock_file instead of opening a new file description on
# fd 8, which would self-deadlock waiting on our own parent's lock.
lock_file="$lib_dir/.update.lock"
if [ "${TETHER_UPDATE_LOCKED:-0}" != "1" ] && command -v flock >/dev/null 2>&1; then
  inherited_lock_fd=""
  fd_dir="/proc/${BASHPID:-$$}/fd"
  if [ -d "$fd_dir" ]; then
    for fd_path in "$fd_dir"/*; do
      [ "$fd_path" -ef "$lock_file" ] || continue
      fd_num="${fd_path##*/}"
      case "$fd_num" in
        '' | *[!0-9]*) continue ;;
      esac
      if [ "$fd_num" -gt 2 ]; then
        inherited_lock_fd="$fd_num"
        break
      fi
    done
  fi
  if [ -n "$inherited_lock_fd" ]; then
    flock "$inherited_lock_fd"
  else
    exec 8>"$lock_file"
    flock 8
  fi
fi

# Receiver-side fail-closed release pin enforcement under the update lock.
# An idempotent restart (ExecStartPre) whose files already match byte-for-byte
# changes nothing and stays allowed; any actual replacement while pinned or with
# a malformed/unreadable release-pin.json is refused before touching $lib_dir.
pin_file="${XDG_CONFIG_HOME:-$HOME/.config}/aico/release-pin.json"
needs_replacement() {
  local src dst
  for pair in \
    "$repo/dist/tether.mjs:$lib_dir/dist/tether.mjs" \
    "$repo/bin/tether:$lib_dir/bin/tether" \
    "$root_watch:$lib_dir/scripts/aico-root-watch.py" \
    "$repo/scripts/aico-blank-slate:$lib_dir/scripts/aico-blank-slate" \
    "$repo/scripts/install-release.sh:$lib_dir/scripts/install-release.sh" \
    "$repo/scripts/install-shims.sh:$lib_dir/scripts/install-shims.sh"; do
    src="${pair%%:*}"
    dst="${pair#*:}"
    if [ ! -f "$dst" ] || ! cmp -s "$src" "$dst"; then
      return 0
    fi
  done
  if [ -f "$repo/signed-update.json" ]; then
    if [ ! -f "$lib_dir/signed-update.json" ] || ! cmp -s "$repo/signed-update.json" "$lib_dir/signed-update.json"; then
      return 0
    fi
  fi
  return 1
}

if needs_replacement && { [ -e "$pin_file" ] || [ -L "$pin_file" ]; }; then
  pin_verdict="$(python3 - "$pin_file" <<'PY'
import json, sys
from pathlib import Path
p = Path(sys.argv[1])
try:
    if p.is_symlink() or not p.is_file():
        print("corrupt")
    else:
        doc = json.loads(p.read_bytes())
        if not isinstance(doc, dict) or type(doc.get("pinned")) is not bool:
            print("corrupt")
        elif doc["pinned"]:
            print("pinned")
        else:
            print("unpinned")
except Exception:
    print("corrupt")
PY
  )" || pin_verdict="corrupt"
  if [ "$pin_verdict" != "unpinned" ]; then
    if [ "$pin_verdict" = "pinned" ]; then
      echo "tether install-release: host release is pinned; refusing replacement" >&2
    else
      echo "tether install-release: release pin is malformed or unreadable; refusing replacement (fail-closed)" >&2
    fi
    exit 76
  fi
fi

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
