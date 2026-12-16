#!/usr/bin/env bash
# Pack only the reviewed team export. Run guest commands from the selected
# release, including when it has not yet become the user's current CLI.
set -euo pipefail
umask 077
die() { printf 'Collab team: %s\n' "$1" >&2; exit 1; }
usage='Use --pack DIR --root ROOT --project ID, or --check|--apply DIR --root ROOT'
[[ ${3:-} == --root && -n ${2:-} && -d ${4:-} ]] || die "$usage"
root=$(realpath -- "$4")
[[ ! -L $2 ]] || die "Expected a team directory, not a link."
team=$(realpath -m -- "$2")
context="$root/packages/web-server/scripts/aico"
tools="$root/scripts/collab-toolkit.py"
adapters="$root/scripts/collab-adapters.sh"
export PATH="$HOME/.local/bin:/snap/bin:$PATH"

if [[ $1 == --pack ]]; then
  [[ $# == 6 && $5 == --project && -n $6 ]] || die "$usage"
  [[ ! -e $team ]] || die "Choose a new export directory."
  dest=$team
  mkdir -p -- "$(dirname "$dest")"
  team=$(mktemp -d "$dest.XXXXXXXX")
  trap 'rm -rf -- "$team"' EXIT
  "$context" prompt team export --project "$6" > "$team/context.json"
  "$context" prompt team check --project "$6" --file "$team/context.json"
  python3 "$tools" pack --out "$team/toolkit"
  mv -T -- "$team" "$dest"
  trap - EXIT
  exit 0
fi

[[ $# == 4 && ( $1 == --check || $1 == --apply ) ]] || die "$usage"
[[ -f $team/context.json && ! -L $team/context.json && -d $team/toolkit && ! -L $team/toolkit ]] ||
  die "Missing the approved context or tools."
project=$(jq -er '.project | select(type == "string" and length > 0)' "$team/context.json")
team_context() {
  "$context" prompt team "$1" --project "$project" --file "$team/context.json"
}
team_context check
python3 "$tools" check --source "$team/toolkit"
bash "$adapters" --check --root "$root"
[[ $1 == --apply ]] || exit 0

# The native adapters make additive changes pointing at the stable hook path.
# The context transaction preserves local edits. Only undo this installation's
# changes if the tool switch fails. A no-op must not consume a prior undo point.
bash "$adapters" --apply --root "$root"
receipt=$(team_context apply)
if ! python3 "$tools" apply --source "$team/toolkit"; then
  if jq -e '.changed == true' >/dev/null <<< "$receipt"; then
    "$context" prompt team rollback --project "$project"
  fi
  die "Toolkit activation failed. Check the guest prerequisites."
fi
jq '{project,installedVersion,changed,applied:(.applied|length),preserved:(.preserved|length)}' <<< "$receipt"
