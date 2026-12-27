import { createHash, randomUUID } from 'node:crypto'
import { isAbsolute, normalize } from 'node:path'

type Guest = {
  branch?: 'release/public'
  project: string
  checkout: string
  preparingSession?: string
  revision: string
  upstream: string
  paths: string[]
  run(args: string[], input?: string): Promise<string>
  recheck(): Promise<void>
  receive?(): Promise<void>
}
type Restricted = Guest & {
  patch: string
  expected: { path: string; mode: string; hash: string }[]
}

type Outcome = 'updated' | 'busy' | 'diverged'

// All values, including repository filenames, travel as argv or stdin. Keep
// temporary worktree and hold cleanup inside the guest's own process.
const start = String.raw`
set -euo pipefail
export GIT_NO_REPLACE_OBJECTS=1 GIT_NO_LAZY_FETCH=1 GIT_TERMINAL_PROMPT=0
cd -P -- "$1"
st="$HOME/.local/bin/st"
[[ $PWD == "$1" ]] || exit 1
base=$2
target=$3
expected_branch=$4
label=Review
if [[ $expected_branch == release/public ]]; then label=Production; fi
shift 4
stop() { echo "$1"; exit 0; }
`

const check = String.raw`
if "$st" lease --guard commit >/dev/null; then :; else
  [[ $? == 1 ]] && stop busy
  exit 1
fi
if (( $# )); then foreign=$("$st" lease --foreign "$@")
else foreign=$("$st" lease --foreign .)
fi
[[ $foreign == '{}' ]] || stop busy
root=$(git rev-parse --show-toplevel)
[[ $root == "$PWD" ]] || stop diverged
if (( $# )); then
  ignored=$(git --literal-pathspecs ls-files --others --ignored --exclude-standard -- "$@")
  [[ -z $ignored ]] || stop busy
fi
for marker in index.lock MERGE_HEAD CHERRY_PICK_HEAD REVERT_HEAD rebase-apply rebase-merge BISECT_LOG sequencer; do
  path=$(git rev-parse --git-path "$marker")
  [[ ! -e $path ]] || stop busy
done
dirty=$(git --no-optional-locks status --porcelain=v1 --untracked-files=all)
[[ -z $dirty ]] || stop busy
head=$(git rev-parse HEAD)
branch=$(git branch --show-current)
[[ $branch == "$expected_branch" && $head == "$base" ]] || stop diverged
`

const prepare = String.raw`
digest=$1
shift
scratch=$(mktemp -d)
work="$scratch/tree"
cleanup() {
  if [[ -d $work && ! -L $work && -f $work/.git ]]; then
    git worktree remove --force "$work"
  fi
  rmdir "$scratch"
}
trap cleanup EXIT
git worktree add -q --detach "$work" "$base"
(
  cd "$work"
  git apply --index --whitespace=nowarn -
  git diff --cached --no-renames --name-only -z | cmp - <(printf '%s\0' "$@" | LC_ALL=C sort -z)
  actual=$(git --literal-pathspecs ls-files --stage -z -- "$@" | sha256sum | cut -d' ' -f1)
  [[ $actual == "$digest" ]]
  tree=$(git write-tree)
  # Match initial provisioning, even on a guest with no Git identity.
  GIT_AUTHOR_NAME=Aico GIT_AUTHOR_EMAIL=aico@localhost \
    GIT_COMMITTER_NAME=Aico GIT_COMMITTER_EMAIL=aico@localhost \
    "$st" commit -m "Sync shared $label website and tests from $target" --paths "$@" >/dev/null
  [[ $(git rev-parse 'HEAD^{tree}') == "$tree" && $(git show -s --format=%P HEAD) == "$base" ]]
  git rev-parse HEAD
)
`

// Only take a hold while installing the tested commit. Never hold up an
// editor for a dependency check, a hub round trip or the acceptance suite.
const install =
  String.raw`
verified_remote=$1
shift
notice=$("$st" lease --hold "Fast-forward shared $label files")
[[ $notice =~ --release[[:space:]]([a-f0-9]+)$ ]]
hold=$(printf '%s' "$notice" | awk '{print $NF}')
trap '"$st" lease --release "$hold" >/dev/null' EXIT
` +
  check +
  String.raw`
git merge --ff-only --no-overwrite-ignore --no-autostash --no-edit -q "$target"
[[ $(git rev-parse HEAD) == "$target" ]]
# A full mirror can be several publications ahead of its last fetch.
# Compare and swap only an ancestor. Never rewind a concurrent fetch.
tracking=refs/remotes/origin/$expected_branch
if previous=$(git rev-parse --verify -q "$tracking") &&
   [[ $previous == "$base" || ( $expected_branch == preview/review && $target == "$verified_remote" ) ]] &&
   git merge-base --is-ancestor "$previous" "$base"; then
  git update-ref --no-deref "$tracking" "$target" "$previous"
fi
echo updated
`

const oid = /^[0-9a-f]{40}$/

async function apply(options: Guest | Restricted): Promise<Outcome> {
  const { checkout, project, revision, upstream, paths, recheck, run } = options
  if (
    (options.branch !== undefined &&
      (options.branch !== 'release/public' || !('patch' in options))) ||
    !isAbsolute(checkout) ||
    normalize(checkout) !== checkout ||
    !oid.test(revision) ||
    !oid.test(upstream) ||
    (!paths.length && 'patch' in options) ||
    paths.some(
      (path) =>
        !path ||
        isAbsolute(path) ||
        path.startsWith('-') ||
        path.split('/').some((part) => !part || part === '..' || part === '.'),
    )
  )
    throw new Error('Invalid Review sync inputs.')
  const session = randomUUID()
  const exec = (body: string, target: string, args: string[] = [], input?: string) =>
    run(
      [
        '/usr/bin/env',
        `ST_SESSION_ID=${session}`,
        `ST_PROJECT_ID=${project}`,
        '/bin/bash',
        '-c',
        start + body,
        'review-sync',
        checkout,
        revision,
        target,
        options.branch ?? 'preview/review',
        ...args,
      ],
      input,
    )
  const busy = async () => {
    const sessions = JSON.parse(
      await exec('"$st" aico sessions --project "$ST_PROJECT_ID"', upstream),
    )
    // A first edit may prepare its own clean copy. Every other working
    // session, and any work during a scheduled refresh, still protects it.
    return sessions.items.some(
      (row: { state: string; widgetId?: string }) =>
        row.state === 'working' &&
        (!options.preparingSession || row.widgetId !== options.preparingSession),
    )
  }
  await recheck()
  if (await busy()) return 'busy'
  const initial = (await exec(check, upstream, paths)).trim()
  if (initial === 'busy' || initial === 'diverged') return initial
  if (initial) throw new Error('Unexpected Review checkout state.')

  let candidate = upstream
  if ('patch' in options) {
    const hash = createHash('sha256')
    const byPath = [...options.expected].sort((a, b) =>
      Buffer.compare(Buffer.from(a.path), Buffer.from(b.path)),
    )
    for (const { mode, hash: blob, path } of byPath) hash.update(`${mode} ${blob} 0\t${path}\0`)
    candidate = (
      await exec(prepare, upstream, [hash.digest('hex'), ...paths], options.patch)
    ).trim()
    if (!oid.test(candidate)) throw new Error('Missing verified Review commit.')
  } else await options.receive?.()
  await exec(
    'git merge-base --is-ancestor "$base" "$target" && "$st" check --acceptance --sha "$target"',
    candidate,
  )
  await recheck()
  if (await busy()) return 'busy'
  const result = (await exec(install, candidate, [upstream, ...paths])).trim()
  if (result !== 'busy' && result !== 'diverged' && result !== 'updated')
    throw new Error('Could not confirm the Review update.')
  return result
}

export function applyReviewSync(options: Restricted) {
  return apply(options)
}

export function fastForwardReview(options: Guest) {
  return apply(options)
}
