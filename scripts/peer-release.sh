#!/usr/bin/env bash
# Keep a standalone full peer (CT 190) or hosted collab guest on what the workstation runs.
# The aico-jobs jobs peer-release / peer-release-collab-kasadis-gem (packages/jobs/data/jobs.json)
# run this after routine deploys; by hand:
#
#   scripts/peer-release.sh <ssh-host> <fleet-machine>              e.g. aico-gem aico
#   scripts/peer-release.sh --collab-build <fleet-machine>          e.g. --collab-build collab-kasadis-gem
#     [--fleet-socket PATH] [--collab-dir PATH]
#
# - Checks receiver ~/.config/aico/release-pin.json BEFORE deploying (pinned or malformed =>
#   calm message, exit 0, never fails/alerts).
# - In normal mode: deploys accepted full release via SSH, pushes signed Tether over Fleet,
#   and runs peer-tools.sh.
# - In --collab-build mode: strictly uses Fleet transport (deploy-remote.sh --collab-build
#   --fleet-socket), never SSH full-owner artifacts, never owner peer-tools.sh, and never
#   transfers personal context. Preserves calm exit 0 when the host is powered off / away.
# While a deploy holds this machine's releases lock, the run does nothing and the next one sends it.
# The last line says what happened (the job's Status meaning).
set -euo pipefail

COLLAB_BUILD=0
FLEET_SOCKET=""
COLLAB_DIR="${AICO_COLLAB_BUILD_DIR:-}"
OP_FILE=""
POSITIONAL=()
while [ $# -gt 0 ]; do
  case "$1" in
    --collab-build)
      COLLAB_BUILD=1
      ;;
    --fleet-socket)
      [ $# -ge 2 ] && [ -n "$2" ] || { echo "peer-release: --fleet-socket needs a socket path" >&2; exit 2; }
      FLEET_SOCKET="$2"
      shift
      ;;
    --collab-dir)
      [ $# -ge 2 ] && [ -n "$2" ] || { echo "peer-release: --collab-dir needs a directory path" >&2; exit 2; }
      COLLAB_DIR="$2"
      shift
      ;;
    --op-file)
      [ $# -ge 2 ] && [ -n "$2" ] || { echo "peer-release: --op-file needs a path" >&2; exit 2; }
      OP_FILE="$2"
      shift
      ;;
    -h | --help)
      sed -n '2,18p' "$0" | sed 's/^# \{0,1\}//'
      exit 0
      ;;
    -*)
      echo "peer-release: unknown argument: $1" >&2
      exit 2
      ;;
    *)
      POSITIONAL+=("$1")
      ;;
  esac
  shift
done

if [ "$COLLAB_BUILD" = 1 ]; then
  if [ "${#POSITIONAL[@]}" -eq 1 ]; then
    HOST="${POSITIONAL[0]}"
    MACHINE="${POSITIONAL[0]}"
  elif [ "${#POSITIONAL[@]}" -eq 2 ]; then
    HOST="${POSITIONAL[0]}"
    MACHINE="${POSITIONAL[1]}"
  else
    echo "usage: scripts/peer-release.sh --collab-build <fleet-machine> [--fleet-socket PATH] [--collab-dir PATH]" >&2
    exit 2
  fi
else
  HOST="${POSITIONAL[0]:?usage: scripts/peer-release.sh <ssh-host> <fleet-machine>}"
  MACHINE="${POSITIONAL[1]:?usage: scripts/peer-release.sh <ssh-host> <fleet-machine>}"
fi

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
RELEASES="${AICO_RELEASES_DIR:-$HOME/.local/lib/aico/releases}"
TETHER="${TETHER_BIN:-$HOME/.local/bin/tether}"
TETHER_LIB="${TETHER_LIB_DIR:-$HOME/.local/lib/tether}"

if [ "$COLLAB_BUILD" = 1 ] && [ -z "$FLEET_SOCKET" ]; then
  FLEET_SOCKET="${AICO_FLEET_SOCKET:-${XDG_RUNTIME_DIR:-/run/user/$(id -u)}/aico/fleet/$MACHINE/exec.sock}"
fi

# Scheduled skips are healthy exits, but are never installation receipts.
OP_STATUS=skipped
OP_LAST_MSG=""
say_exit() {
  OP_LAST_MSG="$1"
  echo "$1"
  exit "$2"
}

COLLAB_TMP=""
collab_snapshot=""
on_exit() {
  local code=$?
  [ -z "$COLLAB_TMP" ] || rm -rf "$COLLAB_TMP"
  if [ -n "$OP_FILE" ]; then
    python3 - "$OP_FILE" "$MACHINE" "$code" "$OP_LAST_MSG" "$OP_STATUS" <<'PY' || true
import datetime, json, os, re, sys, tempfile
from pathlib import Path
raw_path, machine, code_str, msg = sys.argv[1:5]
code = int(code_str)
state_root = Path(os.environ.get("XDG_STATE_HOME") or (Path.home() / ".local/state"))
expected_dir = (state_root / "aico/collab-release/peer-ops").resolve()
target = Path(raw_path)
if target.is_symlink():
    sys.exit(0)
if target.parent.resolve() != expected_dir or not re.fullmatch(r"[a-z0-9][a-z0-9._-]{0,63}\.json", target.name):
    sys.exit(0)
existing = {}
try:
    if target.is_file():
        parsed = json.loads(target.read_bytes())
        if isinstance(parsed, dict):
            existing = parsed
except Exception:
    existing = {}
now = datetime.datetime.now(datetime.UTC).isoformat()
clean = re.sub(r"[\x00-\x1f\x7f]+", " ", msg or "").strip()[:200]
if not clean:
    clean = f"Updated {machine}." if code == 0 else f"Update failed for {machine}."
record = {
    "id": existing.get("id") if isinstance(existing.get("id"), str) else machine,
    "startedAt": existing.get("startedAt") if isinstance(existing.get("startedAt"), str) else now,
    "finishedAt": now,
    "status": sys.argv[5] if code == 0 else "failed",
    "detail": clean,
}
target.parent.mkdir(parents=True, exist_ok=True)
with tempfile.NamedTemporaryFile(dir=target.parent, delete=False) as out:
    out.write((json.dumps(record, sort_keys=True) + "\n").encode())
    out.flush()
    os.fsync(out.fileno())
os.chmod(out.name, 0o600)
os.replace(out.name, target)
PY
  fi
}
trap on_exit EXIT

mkdir -p "$RELEASES"
# Shared: a deploy (exclusive) waits for this run, and this run never starts during a deploy.
exec 9>>"$RELEASES/.deploy.flock"
flock -s -n 9 || {
  say_exit "A deploy is running here; the next run sends its release to $MACHINE." 0
}

# The scheduled job and the button stage to the same per-peer directory.
exec 8>>"$RELEASES/.peer-${MACHINE//\//_}.flock"
flock -n 8 || say_exit "An update is already running on $MACHINE." 0

want="$(tr -d '[:space:]' <"$RELEASES/.accepted" 2>/dev/null || true)"
if [ -z "$want" ]; then
  web="$(systemctl --user show -p WorkingDirectory --value aico-web.service)"
  want="$(basename "$(dirname "$(dirname "$web")")")"
fi
[[ "$want" =~ ^[0-9a-f]{40}$ ]] || {
  say_exit "Not sent: no accepted release folder here (${want:-none})" 1
}

remote_sh() {
  if [ "$COLLAB_BUILD" = 1 ]; then
    "$TETHER" fleet exec "$FLEET_SOCKET" -- bash -c "$1"
  else
    ssh -o BatchMode=yes -o ConnectTimeout=10 "$HOST" "$1"
  fi
}

# Off or restarting isn't a failed release: say so and let the next run send it. Any other failure stays one.
stop_if_away() {
  local code=0
  if [ "$COLLAB_BUILD" = 1 ]; then
    "$TETHER" fleet exec "$FLEET_SOCKET" -- true >/dev/null 2>&1 || code=$?
  else
    ssh -o BatchMode=yes -o ConnectTimeout=10 "$HOST" true >/dev/null 2>&1 || code=$?
  fi
  [ "$code" -eq 255 ] || return 0
  say_exit "$MACHINE isn't answering; the next run sends its release." 0
}

# Check receiver's release-pin.json BEFORE deploying (fail-closed, calm exit 0).
# shellcheck disable=SC2016
pin_status="$(remote_sh 'python3 -c '\''
import json, os, sys
from pathlib import Path
p = Path(os.environ.get("XDG_CONFIG_HOME") or (Path.home() / ".config")) / "aico" / "release-pin.json"
if not p.exists() and not p.is_symlink():
    print("unpinned")
    sys.exit(0)
try:
    if p.is_symlink() or not p.is_file():
        print("corrupt")
        sys.exit(0)
    doc = json.loads(p.read_bytes())
    if not isinstance(doc, dict) or type(doc.get("pinned")) is not bool:
        print("corrupt")
        sys.exit(0)
    if doc["pinned"]:
        reason = doc.get("reason")
        if isinstance(reason, str) and reason.strip():
            print("pinned:" + " ".join(reason.strip().split())[:160])
        else:
            print("pinned")
    else:
        print("unpinned")
except Exception:
    print("corrupt")
'\''')" || {
  code=$?
  stop_if_away
  exit "$code"
}
case "$pin_status" in
  unpinned) ;;
  pinned:*)
    say_exit "$MACHINE is pinned (${pin_status#pinned:}); skipping release." 0
    ;;
  pinned)
    say_exit "$MACHINE is pinned; skipping release." 0
    ;;
  *)
    say_exit "$MACHINE has an unreadable release pin; skipping release." 0
    ;;
esac

# install.sh moves ops before installing the units. Even after daemon-reload
# the previous processes may still be running if the restart failed.
# shellcheck disable=SC2016
have="$(remote_sh '
base="$HOME/.local/lib/aico"
ops=$(readlink -f "$base/ops") || ops=
have=${ops##*/}
if [ "$have" = "'"$want"'" ]; then
  [ "$ops" = "$base/releases/$have" ] || exit 1
  for pkg in web-server jobs; do
    unit="aico-${pkg%-server}.service"
    info=$(systemctl --user --no-ask-password show -p ActiveState,MainPID,WorkingDirectory "$unit") || exit 1
    state= pid= dir=
    while IFS="=" read -r key value; do
      case "$key" in
        ActiveState) state=$value ;;
        MainPID) pid=$value ;;
        WorkingDirectory) dir=$value ;;
      esac
    done <<EOF
$info
EOF
    case "$state" in
      active)
        [ -n "$dir" ] && [ "$pid" -gt 0 ] || exit 1
        cwd=$(readlink "/proc/$pid/cwd") || exit 1
        if [ "$dir" != "$ops/packages/$pkg" ] || [ "$cwd" != "$dir" ]; then have=incomplete; fi ;;
      inactive|failed) have=incomplete ;;
      activating|deactivating|reloading) echo changing; exit 0 ;;
      *) exit 1 ;;
    esac
  done
fi
echo "$have"
')" || {
  code=$?
  stop_if_away
  say_exit "Could not check the running Aico release on $MACHINE." "$code"
}
if [ "$have" = changing ]; then
  say_exit "Aico services are changing on $MACHINE. The next run checks the release." 0
fi

is_complete_collab_cache() {
  local dir="$1" hook_id
  [ -d "$dir/.git" ] &&
    [ -d "$dir/node_modules" ] &&
    [ -f "$dir/packages/cli/dist/aico-cli.mjs" ] &&
    [ -f "$dir/packages/ops/dist/aico-ops.mjs" ] &&
    [ -f "$dir/packages/jobs/dist/aico-jobs.mjs" ] &&
    [ -f "$dir/packages/web-server/dist/aico-web.mjs" ] &&
    [ -f "$dir/packages/web-server/dist/aico-web-cli.mjs" ] &&
    [ -f "$dir/packages/web-server/dist/aico-caretaker.mjs" ] &&
    [ -f "$dir/packages/web-frontend/out/index.html" ] &&
    [ -f "$dir/team/toolkit/manifest.json" ] &&
    [ -d "$dir/.home/.local/lib/aico/hook/releases" ] || return 1
  hook_id="$(git -C "$dir" rev-parse HEAD 2>/dev/null || true)"
  [ -n "$hook_id" ] && [ -x "$dir/.home/.local/lib/aico/hook/releases/$hook_id/aico-hook" ]
}

TEAM_PROJECT="${AICO_COLLAB_TEAM_PROJECT:-seeyousunday}"
select_team_presets() {
  local name file selected
  local -n output="$1"
  # Only these optional service settings can travel. The Team exporter
  # validates and selects one project again before writing the guest files.
  for name in review-sites team-drive team-relay; do
    file="$HOME/.config/aico/$name.json"
    if [[ $name == review-sites ]]; then file="$HOME/.config/aico/team-review-sites.json"; fi
    [[ -e $file || -L $file ]] || continue
    if [[ ! -f $file || -L $file || ! -O $file ]] ||
      ! selected=$(jq -r --arg id "$TEAM_PROJECT" '.projects | select(type == "object") | has($id)' "$file" 2>/dev/null) ||
      [[ $selected != true && $selected != false ]]; then
      echo "peer-release: check the owner-controlled $name settings." >&2
      return 1
    fi
    if [[ $selected == true ]]; then output+=("--$name" "$file"); fi
  done
}

# Missing presets remove prior defaults, even if the original bundle still has them.
prepare_hosted_team() {
  local work="$1" i kind
  local presets=() files=()
  select_team_presets presets
  jq -n --arg project "$TEAM_PROJECT" '{project: $project}' >"$work/context.json"
  chmod 600 "$work/context.json"
  for ((i=0; i<${#presets[@]}; i+=2)); do
    kind=${presets[i]#--}
    python3 "$HERE/collab_release_pack.py" --kind "$kind" --source "${presets[i+1]}" \
      --context "$work/context.json" --out "$work/$kind.json"
    files+=(--slurpfile "$kind" "$work/$kind.json")
  done
  jq -cS "${files[@]}" '. + {presets: ($ARGS.named | map_values(.[0]))}' "$work/context.json" >"$work/overlay"
}

# Git only tracks the executable bit. A checkout under a default ACL can
# produce 0664. Replace the entry instead of chmod on a shared release inode.
TEAM_FILES_PY='
import hashlib, json, os, stat, subprocess, sys, tempfile
from pathlib import Path

def owned_file(path):
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as stream:
        info = os.fstat(stream.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid():
            sys.exit("Expected an owner-controlled Team file.")
        return stat.S_IMODE(info.st_mode), stream.read()

def replace_private(path, data):
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as out:
        try:
            os.fchmod(out.fileno(), 0o600)
            out.write(data)
            out.flush()
            os.fsync(out.fileno())
            os.replace(out.name, path)
        finally:
            Path(out.name).unlink(missing_ok=True)
'

protect_build_team() {
  python3 -I -c "$TEAM_FILES_PY"'
team, checked = (Path(p).absolute() / "team" for p in sys.argv[1:])
if team.resolve(strict=True) != team or checked.resolve(strict=True) != checked:
    sys.exit("Expected ordinary Team directories.")
for name in ("context.json", "team-drive.json", "team-relay.json", "review-sites.json", "primer.json"):
    path, source = team / name, checked / name
    if path.is_symlink() or source.is_symlink():
        sys.exit("Unexpected link in the Team export.")
    if name != "context.json" and not path.exists() and not source.exists():
        continue
    mode, data = owned_file(path)
    if data != owned_file(source)[1]:
        sys.exit("The portable build differs from the approved Team export.")
    if mode != 0o600:
        replace_private(path, data)
' "$1" "$2"
}

# Compare against a committed snapshot, never the possibly writable worktree.
approved_context() {
  local build digest
  for build in "$collab_snapshot" "$RELEASES/.collab-builds/$want-"*; do
    [[ -n $build && ! -L $build && -d $build/.git && ! -L $build/.git ]] || continue
    is_complete_collab_cache "$build" || continue
    [[ $(git --no-replace-objects -C "$build" log -1 --format=%s) == "Portable Aico from $want" ]] || continue
    digest=$(git --no-replace-objects -C "$build" cat-file blob HEAD:team/context.json | sha256sum) || continue
    if [[ ${digest%% *} == "$1" ]]; then return 0; fi
  done
  return 1
}

# Check the destination before sending public settings and again on write.
# Apply the active release once even when both SHA and settings already match.
hosted_team() {
  [[ $FLEET_SOCKET == /*/"$MACHINE"/exec.sock ]] || return 1
  "$TETHER" fleet exec "$FLEET_SOCKET" -- python3 -I -c "$TEAM_FILES_PY"'
machine, sha, project, digest, action, approved = sys.argv[1:]
base = Path.home() / ".local/lib/aico"
release = base / "releases" / sha
context = release / "team/context.json"
dest = release / ".hosted-team.json"
if (subprocess.check_output(["hostname", "-s"], text=True).strip() != machine
        or release.resolve(strict=True) != release or (base / "ops").resolve(strict=True) != release
        or context.parent.resolve(strict=True) != context.parent):
    sys.exit("Check the hosted machine, active release and Team project.")
mode, raw = owned_file(context)
if json.loads(raw).get("project") != project:
    sys.exit("Check the hosted Team project.")
if dest.is_symlink() or (dest.exists() and (not dest.is_file() or dest.stat().st_uid != os.getuid())):
    sys.exit("Check the hosted Team settings file.")
if mode & 0o022 or approved:
    fingerprint = hashlib.sha256(raw).hexdigest()
    if action == "check":
        print("verify:" + fingerprint)
        sys.exit(0)
    if fingerprint != approved:
        sys.exit("The hosted Team context changed.")
if mode != 0o600:
    replace_private(context, raw)
if action == "check":
    current = (dest.exists() and stat.S_IMODE(dest.stat().st_mode) == 0o600
               and hashlib.sha256(dest.read_bytes()).hexdigest() == digest)
    if not current:
        print("update")
        sys.exit(0)
else:
    data = sys.stdin.buffer.read()
    if hashlib.sha256(data).hexdigest() != digest:
        sys.exit("Incomplete hosted Team settings.")

# Use the same checked installer as signed guests. Its receipts preserve local
# edits and skip downloads and installs for an unchanged toolkit manifest.
installer = release / "scripts/collab-team.sh"
if installer.resolve(strict=True) != installer:
    sys.exit("Expected the active hosted Team installer.")
result = subprocess.run(["bash", installer, "--apply", context.parent, "--root", release],
                        cwd=release, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                        stderr=subprocess.DEVNULL)
if result.returncode:
    sys.exit("Could not apply the hosted Team baseline. Check guest prerequisites and local overrides.")
if action == "check":
    print("current")
else:
    replace_private(dest, data)
' "$MACHINE" "$want" "$TEAM_PROJECT" "$1" "$2" "${3:-}"
}

prepare_collab_build() {
  # This function runs in a command substitution. A failed Team check must
  # stop the build even when the parent shell does not inherit errexit.
  set -e
  local target_dir="$1"
  if [ -n "$COLLAB_DIR" ]; then
    printf '%s\n' "$COLLAB_DIR"
    return 0
  fi
  # Scheduled jobs run from an installed release, without Git or sibling
  # checkouts. Keep executing the release's packers and read only accepted
  # source objects from the registered checkout.
  local pack_root repo_root
  pack_root="$(cd "$HERE/.." && pwd -P)"
  # st tools run exports the CLI installation as AICO_REPO_ROOT. A release
  # archive contains neither Git objects nor sibling tool checkouts.
  repo_root="${AICO_REPO_ROOT:-$pack_root}"
  if [[ ! -e $repo_root/.git ]]; then repo_root="$pack_root"; fi
  if [[ ! -e $repo_root/.git ]]; then
    repo_root=$("$pack_root/packages/web-server/scripts/aico" projects show aico |
      jq -er 'select(.id == "aico") | .root_path | select(type == "string" and startswith("/"))')
    [[ -e $repo_root/.git ]] || { echo "peer-release: missing registered Aico checkout" >&2; return 1; }
  fi
  local work="$target_dir" digest
  local presets=()
  select_team_presets presets
  AICO_REPO_ROOT="$repo_root" AICO_COLLAB_COMMIT="$want" bash "$HERE/collab-team.sh" --pack "$work/team" --root "$pack_root" --project "$TEAM_PROJECT" "${presets[@]}" >&2
  # Hash the exact export, never the operator's multi-project files. The
  # context includes the project ID and the toolkit manifest covers its files.
  digest=$(cd "$work/team" && sha256sum -- *.json toolkit/manifest.json | sha256sum)
  local cached="$RELEASES/.collab-builds/$want-${digest%% *}"
  if is_complete_collab_cache "$cached"; then
    protect_build_team "$cached" "$work"
    printf '%s\n' "$cached"
    return 0
  fi
  (cd "$repo_root" && python3 "$HERE/collab-bundle.py" --commit "$want" --team "$work/team" --out "$work/Aico.bundle") >&2
  git clone --quiet --template= "$work/Aico.bundle" "$work/build" >&2
  protect_build_team "$work/build" "$work"
  local isolated="$work/isolated"
  mkdir -p "$isolated"
  local hook_id
  hook_id="$(git -C "$work/build" rev-parse HEAD)"
  (
    cd "$work/build"
    HOME="$isolated" NEXT_TELEMETRY_DISABLED=1 bash scripts/install.sh --skip-systemd >&2
    HOME="$isolated" AICO_HOOK_REL="$hook_id" bash native/hook/install.sh --binary-only >&2
  )
  mkdir -p "$work/build/.home/.local"
  mv "$isolated/.local/lib" "$work/build/.home/.local/lib"
  mkdir -p "$RELEASES/.collab-builds"
  if [ -e "$cached" ] && ! is_complete_collab_cache "$cached"; then
    local stale="$RELEASES/.collab-builds/.stale-$want.$$"
    if mv -T "$cached" "$stale" 2>/dev/null; then
      rm -rf "$stale"
    fi
  fi
  if [ ! -e "$cached" ] && mv -T "$work/build" "$cached" 2>/dev/null; then
    printf '%s\n' "$cached"
  else
    printf '%s\n' "$work/build"
  fi
}

release="already ran ${want:0:8}"
if [ "$have" != "$want" ]; then
  if command -v nightshift >/dev/null; then
    nightshift declare --host "$MACHINE" --what units --hours 1 \
      --reason "Aico release ${want:0:8} to $MACHINE (peer-release job: copy, install --prebuilt, restart Aico units)" >/dev/null ||
      echo "peer-release: could not declare the change to Nightshift; deploying anyway" >&2
  fi
  if [ "$COLLAB_BUILD" = 1 ]; then
    COLLAB_TMP="$(mktemp -d "${TMPDIR:-/tmp}/aico-collab-build.XXXXXX")"
    collab_snapshot="$(prepare_collab_build "$COLLAB_TMP")"
    "$HERE/deploy-remote.sh" "$MACHINE" --sha "$want" --fleet-socket "$FLEET_SOCKET" --collab-build "$collab_snapshot" || {
      code=$?
      stop_if_away
      exit "$code"
    }
  else
    "$HERE/deploy-remote.sh" "$HOST" --sha "$want" || {
      code=$?
      stop_if_away
      exit "$code"
    }
  fi
  if [ "$have" = incomplete ]; then
    release="repaired an incomplete install of ${want:0:8}"
  else
    release="now runs ${want:0:8} (was ${have:0:8})"
  fi
fi

# Even a successful deployment can reactivate a previous install of this
# commit. Its settings may predate the current project export.
if [[ $COLLAB_BUILD == 1 && -z $COLLAB_DIR ]]; then
  if [[ -z $COLLAB_TMP ]]; then
    COLLAB_TMP="$(mktemp -d "${TMPDIR:-/tmp}/aico-hosted-team.XXXXXX")"
  fi
  prepare_hosted_team "$COLLAB_TMP"
  digest=$(sha256sum "$COLLAB_TMP/overlay")
  state=$(hosted_team "${digest%% *}" check) || {
    stop_if_away
    say_exit "Could not check Team settings or apply the Team baseline on $MACHINE." 1
  }
  approved=""
  if [[ $state =~ ^verify:([a-f0-9]{64})$ ]]; then
    approved=${BASH_REMATCH[1]}
    approved_context "$approved" ||
      say_exit "Cannot verify the writable Team context on $MACHINE against an accepted build." 1
    state=update
  fi
  if [[ $state == update ]]; then
    hosted_team "${digest%% *}" write "$approved" <"$COLLAB_TMP/overlay" || {
      stop_if_away
      say_exit "Could not update Team settings or apply the Team baseline on $MACHINE." 1
    }
    release="$release. Updated Team settings"
  elif [[ $state != current ]]; then
    say_exit "Could not verify Team settings on $MACHINE." 1
  fi
fi

tether="$("$TETHER" fleet push-update "$MACHINE" "$TETHER_LIB" 2>&1 | awk 'NF { last = $0 } END { print last }')" || {
  stop_if_away
  say_exit "$MACHINE $release, but its Tether update failed: $tether" 1
}
if [ "$COLLAB_BUILD" = 1 ]; then
  OP_STATUS=done
  say_exit "$MACHINE $release. Tether: ${tether:-sent}." 0
fi
tools="$("$HERE/peer-tools.sh" "$HOST" 2>&1 | awk 'NF { last = $0 } END { print last }')" || {
  stop_if_away
  say_exit "$MACHINE $release. Tether: ${tether:-sent}. Peer tools failed: $tools" 1
}
OP_STATUS=done
say_exit "$MACHINE $release. Tether: ${tether:-sent}. ${tools#"$HOST "}" 0
