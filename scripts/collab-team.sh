#!/usr/bin/env bash
# Pack only the reviewed team export. Run guest commands from the selected
# release, including when it has not yet become the user's current CLI.
set -euo pipefail
umask 077
die() { printf 'Collab team: %s\n' "$1" >&2; exit 1; }
usage='Use --pack DIR --root ROOT --project ID [--review-sites FILE] [--team-drive FILE] [--team-relay FILE], or --check|--preflight|--apply|--rollback DIR --root ROOT'
[[ ${3:-} == --root && -n ${2:-} && -d ${4:-} ]] || die "$usage"
root=$(realpath -- "$4")
[[ ! -L $2 ]] || die "Expected a team directory, not a link."
team=$(realpath -m -- "$2")
context="$root/packages/web-server/scripts/aico"
tools="$root/scripts/collab-toolkit.py"
adapters="$root/scripts/collab-adapters.sh"
primer="$root/scripts/collab_primer.py"
export PATH="$HOME/.local/bin:/snap/bin:$PATH"

if [[ $1 == --pack ]]; then
  [[ ${5:-} == --project && -n ${6:-} ]] || die "$usage"
  [[ ! -e $team ]] || die "Choose a new export directory."
  dest=$team
  mkdir -p -- "$(dirname "$dest")"
  team=$(mktemp -d "$dest.XXXXXXXX")
  trap 'rm -rf -- "$team"' EXIT
  "$context" prompt team export --project "$6" > "$team/context.json"
  # A parent default ACL can grant group access despite the private umask.
  chmod 600 "$team/context.json"
  "$context" prompt team check --project "$6" --file "$team/context.json"
  source_root=${AICO_REPO_ROOT:-$root}
  if [[ ! -e $source_root/.git ]]; then source_root=$root; fi
  if [[ -f $source_root/.git/HEAD || -f $source_root/.git ]]; then
    python3 -I "$primer" --pack "$team" "$source_root" "${AICO_COLLAB_COMMIT:-HEAD}"
  fi
  shift 6
  while (( $# )); do
    [[ $1 =~ ^--(review-sites|team-drive|team-relay)$ && -n ${2:-} ]] || die "$usage"
    preset="$team/${1#--}.json"
    [[ ! -e $preset ]] || die "Specify each Team setting once."
    python3 "$root/scripts/collab_release_pack.py" --source "$2" --context "$team/context.json" \
      --kind "${1#--}" --out "$preset"
    chmod 600 "$preset"
    shift 2
  done
  python3 "$tools" pack --out "$team/toolkit"
  mv -T -- "$team" "$dest"
  trap - EXIT
  exit 0
fi

[[ $# == 4 && $1 =~ ^--(check|preflight|apply|rollback)$ ]] || die "$usage"
[[ -f $team/context.json && ! -L $team/context.json && -d $team/toolkit && ! -L $team/toolkit ]] ||
  die "Missing the approved context or tools."
project=$(jq -er '.project | select(type == "string" and length > 0)' "$team/context.json")
team_context() {
  local file=()
  if [[ $1 == check || $1 == apply ]]; then file=(--file "$team/context.json"); fi
  "$context" prompt team "$1" --project "$project" "${file[@]}" "${@:2}"
}
toolkit() { python3 "$tools" "$1" --source "$team/toolkit"; }

# Each signed release has its own root. Keep undo receipts outside the
# signed payload. The DB and toolkit own their respective backups.
key=$(printf '%s\0%s' "$root" "$project" | sha256sum)
markers="$HOME/.local/state/aico/collab-team/${key%% *}"
team_primer() {
  if [[ -e $team/primer.json || -L $team/primer.json ]]; then
    python3 -I "$primer" "$1" "$team" "$markers"
  fi
}
if [[ $1 == --rollback ]]; then
  team_primer --rollback
  if [[ -f $markers/tools ]]; then
    # The toolkit undoes only its matching active manifest.
    toolkit rollback
    rm -- "$markers/tools"
  fi
  if [[ -f $markers/context ]]; then
    status=$(team_context status)
    # An intent marker can predate a failed transaction. Never undo a
    # different receipt, even if it has the same version number.
    if jq -e '(.sha256 | type) == "string" and .installedSha256 == .sha256' >/dev/null <<< "$status"; then
      team_context rollback
    fi
    rm -- "$markers/context"
  fi
  exit 0
fi
if [[ $1 == --check ]]; then
  team_context check
  team_primer --check
  toolkit check
else
  team_context check --installed
  team_primer --preflight
  preview=$(toolkit preflight) || { echo "$preview" >&2; exit 1; }
fi
bash "$adapters" --check --root "$root"
[[ $1 == --apply ]] || exit 0

# The native adapters make additive changes pointing at the stable hook path.
# Mark intent before each transaction so recovery also covers a power loss
# immediately after commit. Never claim the undo point of an identical install.
bash "$adapters" --apply --root "$root"
mkdir -p -- "$markers"
status=$(team_context status)
if jq -e '.installedVersion != .version or (.pending | length > 0)' >/dev/null <<< "$status"; then
  touch -- "$markers/context"
fi
receipt=$(team_context apply)
if jq -e '.installed != .id' >/dev/null <<< "$preview"; then
  touch -- "$markers/tools"
fi
if ! toolkit apply; then
  if jq -e '.changed == true' >/dev/null <<< "$receipt"; then
    team_context rollback
    rm -f -- "$markers/context"
  fi
  die "Toolkit activation failed. Check the guest prerequisites."
fi
team_primer --apply
jq '{project,installedVersion,changed,applied:(.applied|length),preserved:(.preserved|length)}' <<< "$receipt"
