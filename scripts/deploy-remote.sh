#!/usr/bin/env bash
# Put a committed, already built Aico release on a standalone full peer (CT 190) and start it there.
# The peer has no checkout and too little memory to build: this copies the workstation's accepted
# release for that commit (source plus its node_modules and built bundles) into a new commit-named
# release folder on the peer, checks the copy, and runs that release's own installer with --prebuilt.
# Configuration and data on the peer are kept. docs/deployment.md has the order and the checks after.
#
#   scripts/deploy-remote.sh <ssh-host>                 the commit the workstation runs now
#   scripts/deploy-remote.sh <ssh-host> --sha COMMIT    a full 40-character commit
#   scripts/deploy-remote.sh <ssh-host> --dry-run       show what would be copied; change nothing
#   scripts/deploy-remote.sh <fleet-host> --fleet-socket /path/to/<fleet-host>/exec.sock
#      Use a connected Fleet exec channel instead of SSH. Keep Tether running for the transfer.
#      For a collaborator add --collab-build PATH to the clean, built clone of the filtered Aico.bundle.
#
# <ssh-host> is an alias from ~/.ssh/config that logs in as the peer's Aico user without a prompt.
# The release must already be built on the workstation (`st service rebuild aico`). A release whose
# deploy built no Tether (Tether did not change) keeps the peer's installed Tether; the workstation's
# signed Tether reaches it with `tether fleet push-update` (scripts/peer-release.sh does both).
# Remote command strings expand on the peer, so they stay single-quoted here.
# shellcheck disable=SC2016
set -euo pipefail

RELEASES="${AICO_RELEASES_DIR:-$HOME/.local/lib/aico/releases}"
# What the peer's installer runs; each one lands in this release by a deploy at its commit.
NEEDED=(web-server web-frontend jobs ops cli)
# Build caches and host-local environments: never part of what a peer runs.
FILTERS=(--exclude=/.aico-release.json --exclude=.next/ --exclude=.venv/ --exclude=__pycache__/
  --exclude=.dev-tools/)
HOST=""
SHA=""
DRY_RUN=0
FLEET_SOCKET=""
COLLAB_BUILD=""
while [ $# -gt 0 ]; do
  case "$1" in
    --dry-run) DRY_RUN=1 ;;
    --collab-build)
      [ "$#" -ge 2 ] && [ -n "$2" ] || { echo "deploy-remote: --collab-build needs a built snapshot" >&2; exit 2; }
      COLLAB_BUILD="$2"
      shift
      ;;
    --fleet-socket)
      [ "$#" -ge 2 ] && [ -n "$2" ] || { echo "deploy-remote: --fleet-socket needs an exec socket" >&2; exit 2; }
      FLEET_SOCKET="$2"
      shift
      ;;
    --sha)
      [ $# -ge 2 ] || { echo "deploy-remote: --sha needs a commit" >&2; exit 2; }
      SHA="$2"
      shift
      ;;
    -h | --help)
      sed -n '2,16p' "$0" | sed 's/^# \{0,1\}//'
      exit 0
      ;;
    -*)
      echo "deploy-remote: unknown argument: $1 (see --help)" >&2
      exit 2
      ;;
    *)
      [ -z "$HOST" ] || { echo "deploy-remote: one host at a time" >&2; exit 2; }
      HOST="$1"
      ;;
  esac
  shift
done
[ -n "$HOST" ] || { echo "usage: scripts/deploy-remote.sh <host> [--fleet-socket PATH] [--sha COMMIT] [--dry-run]" >&2; exit 2; }
fail() { echo "deploy-remote: $*" >&2; exit 1; }

if [ -z "$SHA" ]; then
  live="$(readlink -f "$HOME/.local/lib/aico/ops" 2>/dev/null || true)"
  SHA="$(basename "${live:-none}")"
fi
[[ "$SHA" =~ ^[0-9a-f]{40}$ ]] || fail "no full commit to send ($SHA); pass --sha COMMIT"
release="$RELEASES/$SHA"
[ -r "$release/.aico-release.json" ] || fail "no workstation release for $SHA; deploy it first: st service rebuild aico"
for pkg in "${NEEDED[@]}"; do
  grep -q "\"$pkg\"" "$release/.aico-release.json" || fail "the $SHA release has no $pkg build; run: st service rebuild aico"
done
install_flags=(--prebuilt --start)
if [ -n "$FLEET_SOCKET" ] || ! grep -q '"tether"' "$release/.aico-release.json"; then
  grep -q -- '--keep-tether)' "$release/scripts/install.sh" ||
    fail "the $SHA installer predates --keep-tether; send a later release"
  install_flags+=(--keep-tether)
  echo "==> $HOST keeps its installed Tether"
fi

peer() {
  if [ -n "$FLEET_SOCKET" ]; then
    "${TETHER_BIN:-tether}" fleet exec "$FLEET_SOCKET" -- bash -c "$1"
  else
    ssh -o BatchMode=yes "$HOST" "$@"
  fi
}
rsync_shell="ssh -o BatchMode=yes"
if [ -n "$FLEET_SOCKET" ]; then
  [[ "$FLEET_SOCKET" = /*/"$HOST"/exec.sock ]] || fail "the Fleet socket must belong to $HOST"
  [ "$(peer 'hostname -s')" = "$HOST" ] || fail "the connected Fleet host is not $HOST"
  # rsync supplies the host before the server command. Fleet already knows
  # the host from the socket. Drop that argument and keep the binary stream.
  export FLEET_SOCKET
  rsync_shell="bash -c 'shift; exec \"\${TETHER_BIN:-tether}\" fleet exec \"\$FLEET_SOCKET\" -- \"\$@\"' fleet-rsync"
  FILTERS+=(--exclude=.git/ --exclude=.env --exclude='.env.*' --exclude=.npmrc --exclude=.netrc
    --exclude=.ssh/ --exclude=.config/ --exclude='*.pem' --exclude='*.key' --exclude='*.age'
    --exclude='*.db' --exclude='*.sqlite*' --exclude='aico-join-*.json' --exclude='*.log' --exclude='*.tmp')
fi
# A collaborator gets the portable build of the same accepted source. The
# full owner release includes private operational defaults and documentation.
if [[ -n $FLEET_SOCKET && $HOST == collab-* && -z $COLLAB_BUILD ]]; then
  fail "use --collab-build with the filtered guest build for a collaborator"
fi
if [[ -n $COLLAB_BUILD ]]; then
  [[ -n $FLEET_SOCKET && -d $COLLAB_BUILD/.git ]] || fail "expected a fresh Fleet snapshot clone"
  [[ $(cat "$RELEASES/.accepted") == "$SHA" ]] || fail "only the accepted build can go to a collaborator"
  [[ $(git -C "$COLLAB_BUILD" log -1 --format=%s) == "Portable Aico from $SHA" &&
     $(git -C "$COLLAB_BUILD" rev-list --count --all) == 1 ]] || fail "snapshot does not match the requested release"
  git -C "$COLLAB_BUILD" diff --quiet HEAD -- || fail "the portable sources changed"
  extra=$(git -C "$COLLAB_BUILD" ls-files --others --directory --exclude='.home/' --exclude='node_modules/' \
    --exclude='packages/*/dist/' --exclude='packages/*/.tsbuild/' --exclude='packages/web-frontend/.next/' \
    --exclude='packages/web-frontend/next-env.d.ts' --exclude='packages/web-frontend/out/' \
    --exclude='__pycache__/' --exclude='units/')
  [[ -z $extra ]] || fail "unexpected files in the build, use a fresh portable clone"
  [[ -f $COLLAB_BUILD/team/toolkit/manifest.json && -f $COLLAB_BUILD/packages/web-frontend/out/index.html &&
     -f $COLLAB_BUILD/packages/web-server/dist/aico-web.mjs ]] || fail "missing guest toolkit or build"
  # The sessions CLI runs in the hook, outside the web release. Select only
  # the matching binary from the portable build, never the build HOME.
  hook_id=$(git -C "$COLLAB_BUILD" rev-parse HEAD)
  hook_binary="$(realpath "$COLLAB_BUILD")/.home/.local/lib/aico/hook/releases/$hook_id/aico-hook"
  [[ -f $hook_binary && -x $hook_binary && $(realpath "$hook_binary") == "$hook_binary" ]] ||
    fail "missing or mismatched portable aico-hook"
  FILTERS+=(--exclude=/.home/ --exclude=/units/ --exclude=.tsbuild/)
  release=$(realpath "$COLLAB_BUILD")
fi
remote_home="$(peer 'printf %s "$HOME"')"
[[ "$remote_home" =~ ^/[a-zA-Z0-9_./-]+$ ]] || fail "invalid remote home directory"
remote_releases="$remote_home/.local/lib/aico/releases"
target="$remote_releases/$SHA"
rsync_base=(-a --delete "${FILTERS[@]}" -e "$rsync_shell")

if peer "test -d '$target'"; then
  echo "==> $HOST already holds release $SHA"
else
  staging="$remote_releases/.$SHA.partial"
  # Unchanged files are hard links to the peer's current release; a new folder, never an overlay.
  previous="$(peer 'readlink -f "$HOME/.local/lib/aico/ops" 2>/dev/null || true')"
  link=()
  [ -n "$previous" ] && link=(--link-dest="$previous")
  if [ "$DRY_RUN" = 1 ]; then
    echo "==> Checking transfer of release $SHA to $HOST"
    rsync "${rsync_base[@]}" "${link[@]}" --dry-run --stats "$release/" "$HOST:$staging/" | tail -n 15
    echo "Dry run: nothing was changed. Next it would check the copy, then run scripts/install.sh ${install_flags[*]} there."
    exit 0
  fi
  echo "==> Copying release $SHA to $HOST"
  peer "mkdir -p '$remote_releases'"
  rsync "${rsync_base[@]}" "${link[@]}" "$release/" "$HOST:$staging/"
  # Excluded caches can change a directory's mtime while the release is live.
  # Verify every file's contents and permissions without comparing directory times.
  differences="$(rsync "${rsync_base[@]}" --checksum --omit-dir-times --dry-run --itemize-changes "$release/" "$HOST:$staging/")"
  [ -z "$differences" ] || fail "the copy on $HOST differs from the workstation release:
$(printf '%s\n' "$differences" | head -n 20)"
  peer "mv '$staging' '$target'"
  echo "==> Copy checked: $HOST matches the workstation release"
fi
if [ "$DRY_RUN" = 1 ]; then
  echo "Dry run: nothing was changed. Next it would run scripts/install.sh ${install_flags[*]} there."
  exit 0
fi

echo "==> Installing $SHA on $HOST"
if [[ -n $COLLAB_BUILD ]]; then
  hook_stage="$remote_releases/.$SHA.hook"
  digest=$(sha256sum "$hook_binary" | cut -d' ' -f1)
  rsync -a --checksum -e "$rsync_shell" "$hook_binary" "$HOST:$hook_stage"
  peer "cd '$target' && echo '$digest  $hook_stage' | sha256sum -c - &&
    AICO_HOOK_REL='$hook_id' bash native/hook/install.sh --binary-only --prebuilt '$hook_stage' &&
    rm -f -- '$hook_stage'"
fi
peer "cd '$target' && AICO_INSTALL_SOURCE_SHA='$SHA' bash scripts/install.sh ${install_flags[*]}"
peer 'for i in $(seq 1 30); do curl -fsS -o /dev/null http://127.0.0.1:3002/health && exit 0; sleep 1; done; exit 1' ||
  fail "Aico on $HOST did not answer its health check within 30 s"
running="$(peer 'basename "$(readlink -f "$HOME/.local/lib/aico/ops")"')"
[ "$running" = "$SHA" ] || fail "$HOST runs $running, not $SHA"
# A standalone peer owns its local deployment row. The initial HTTP probe
# alone leaves an old failed release on its dashboard after a successful swap.
if [[ -z "$FLEET_SOCKET" && -z "$COLLAB_BUILD" ]]; then
  # Noninteractive SSH may omit the CLI from PATH. The detached watcher
  # uses it again to look up the registered health endpoint.
  peer "AICO_BIN='$remote_home/.local/bin/aico' '$remote_home/.local/bin/aico' deploy watch aico --sha '$SHA' --detach" ||
    echo "Could not start the follow-up health check on $HOST" >&2
fi
# Keep the peer's disk from filling: the running release plus the newest few (ops.json deploy.keepReleases,
# as the workstation keeps); unfinished .partial copies go too. Releases its units or processes use stay.
keep="$(sed -n 's/.*"keepReleases": *\([0-9]*\).*/\1/p' "$release/packages/ops/data/ops.json" | head -n 1)"
pruned="$(peer "KEEP='${keep:-3}' RUNNING='$SHA' bash -s" <<'PRUNE'
set -euo pipefail
cd "$HOME/.local/lib/aico/releases"
newest="$(ls -1dt -- [0-9a-f]*/ 2>/dev/null | tr -d / | grep -xE '[0-9a-f]{40}' | head -n "$KEEP" || true)"
units="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
refs='releases/([0-9a-f]{40}|\.[0-9a-f]{40}\.partial)\b'
used="$(
  # Only retain release names. A working directory can be the release root itself.
  grep -ahoE "$refs" "$units"/*.service "$units"/*.service.d/*.conf /proc/[0-9]*/cmdline 2>/dev/null || true
  {
    for link in * ../* ../web/* "$HOME"/.local/bin/{aico,st} "$HOME"/.pi/agent/extensions/model-guard.ts \
      "$units"/*.service "$units"/*.service.d/*.conf; do
      if [ -L "$link" ]; then readlink -f "$link"; fi
    done
    find /proc/[0-9]*/{cwd,exe,fd} -maxdepth 1 -type l -printf '%l\n'
  } 2>/dev/null | grep -oE "$refs" || true
)"
n=0
for d in * .*.partial; do
  [[ "$d" =~ ^([0-9a-f]{40}|\.[0-9a-f]{40}\.partial)$ && -d "$d" && ! -L "$d" ]] || continue
  [ "$d" = "$RUNNING" ] && continue
  # With pipefail, grep -q closing a large pipe early looks like a failed match.
  grep -qxF -- "$d" <<<"$newest" && continue
  grep -qxF -- "releases/$d" <<<"$used" && continue
  rm -rf -- "$d"
  n=$((n + 1))
done
echo "$n"
PRUNE
)" || pruned="?"
echo "$HOST runs Aico $SHA and answers its health check (old releases removed: $pruned)."
