import { execFile } from 'node:child_process'
import { homedir } from 'node:os'
import { isAbsolute, join, normalize } from 'node:path'
import {
  DeploymentError,
  matchesReviewSource,
  ReviewTipChanged,
  ReviewUnavailable,
} from './deploy-source'

export type GuestCommand = (args: string[], input?: string | Buffer) => Promise<string>

export function onGuest(root: string, peer: string, args: string[], input?: string | Buffer) {
  return new Promise<Buffer>((resolve, reject) => {
    const child = execFile(
      join(homedir(), '.local/bin/st'),
      ['aico', 'remote', 'exec', peer, '--', ...args],
      { cwd: root, encoding: 'buffer', maxBuffer: 256 * 1024 * 1024 },
      (error, out) => {
        if (error) reject(new ReviewUnavailable('Could not verify the guest Review checkout.'))
        else resolve(out)
      },
    )
    child.stdin?.on('error', () => {})
    child.stdin?.end(input)
  })
}

// Use the designated Review checkout, never a path supplied by a delivery request.
const location = `import json, os, subprocess, sys
with open(os.path.expanduser('~/.config/aico/delivery.json')) as file:
    route = json.load(file)['projects'][sys.argv[1]]
if route["actor"] != sys.argv[2] or route["reviewHub"]["source"] != sys.argv[3]:
    sys.exit(1)
checkout = route["reviewHub"].get("checkout")
if checkout is None:
    st = os.path.expanduser("~/.local/bin/st")
    checkout = json.loads(subprocess.check_output([st, "projects", "show", sys.argv[1]]))["root_path"]
if not os.path.isabs(checkout):
    sys.exit(1)
print(os.path.realpath(checkout))`

export function reviewGit(checkout: string, ...args: string[]) {
  return [
    '/usr/bin/env',
    '-i',
    'PATH=/usr/bin:/bin',
    'HOME=/nonexistent',
    'GIT_CONFIG_NOSYSTEM=1',
    'GIT_CONFIG_GLOBAL=/dev/null',
    'GIT_NO_LAZY_FETCH=1',
    'GIT_NO_REPLACE_OBJECTS=1',
    'GIT_TERMINAL_PROMPT=0',
    '/usr/bin/git',
    '-C',
    checkout,
    ...args,
  ]
}

const checkoutPath = (path: string) =>
  isAbsolute(path) && normalize(path) === path && !/[\p{C}]/u.test(path)

// Resolve a task only through the registered repository's worktree inventory.
// No filesystem path from a preview request crosses the hub boundary.
export async function taskCheckout(
  registered: string,
  branch: string,
  revision: string,
  run: GuestCommand,
) {
  if (!checkoutPath(registered)) throw new DeploymentError('Invalid checkout.')
  const records = (await run(reviewGit(registered, 'worktree', 'list', '--porcelain', '-z')))
    .split('\0\0')
    .map((record) => record.split('\0'))
    .filter((fields) => fields.includes(`branch refs/heads/${branch}`))
  const fields = records[0]
  const path = fields?.[0]?.startsWith('worktree ') ? fields[0].slice('worktree '.length) : ''
  const conflict = new ReviewTipChanged(
    'Use the clean, checked task branch in a registered worktree.',
  )
  if (records.length !== 1 || !fields?.includes(`HEAD ${revision}`) || !checkoutPath(path))
    throw conflict
  const common = async (root: string) =>
    (
      await run(reviewGit(root, 'rev-parse', '--path-format=absolute', '--git-common-dir'))
    ).trimEnd()
  if (
    (await common(registered)) !== (await common(path)) ||
    (await run(reviewGit(path, 'rev-parse', '--show-toplevel'))).trimEnd() !== path
  )
    throw conflict
  return path
}

export async function fullCheckout(
  project: string,
  actor: string,
  source: string,
  run: GuestCommand,
  task?: { branch: string; revision: string },
) {
  const registered = (
    await run(['/usr/bin/python3', '-I', '-c', location, project, actor, source])
  ).trimEnd()
  const checkout = task
    ? await taskCheckout(registered, task.branch, task.revision, run)
    : registered
  if (!checkoutPath(checkout)) throw new DeploymentError('Invalid checkout.')
  const read = async (...args: string[]) => (await run(reviewGit(checkout, ...args))).trim()
  if (
    (await read('rev-parse', '--show-toplevel')) !== checkout ||
    (await read('branch', '--show-current')) !== (task?.branch ?? 'preview/review') ||
    !matchesReviewSource(await read('remote', 'get-url', '--all', 'origin'), source)
  )
    return
  const [revision, tracking] = (
    await read('rev-parse', '--revs-only', 'HEAD', 'refs/remotes/origin/preview/review')
  ).split('\n')
  if (!/^[0-9a-f]{40}$/.test(revision)) throw new DeploymentError('Missing Review checkout.')
  return { checkout, revision, read, ...(tracking && { tracking }) }
}

export async function recheckCheckout(
  read: (...args: string[]) => Promise<Buffer>,
  revision: string,
  branch = 'preview/review',
) {
  const [head, tip, dirty] = await Promise.all([
    read('symbolic-ref', '-q', 'HEAD'),
    read('rev-parse', 'HEAD'),
    read(
      '--no-optional-locks',
      '-c',
      'core.fsmonitor=false',
      'status',
      '--porcelain',
      '--untracked-files=all',
      '--ignore-submodules=none',
    ),
  ])
  if (
    head.toString().trim() !== `refs/heads/${branch}` ||
    tip.toString().trim() !== revision ||
    dirty.length
  )
    throw new ReviewTipChanged(
      'Review checkout changed. Preserve local edits and check the new revision.',
    )
}
