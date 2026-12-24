// Combine independently edited files on the owner's registered Review copy
// without changing HEAD, the working tree or index. Only verified Git objects
// enter the checkout. A merge must pass acceptance as its own exact commit.
import { spawn } from 'node:child_process'
import { homedir } from 'node:os'
import { join } from 'node:path'
import {
  checkPreviewBuild,
  ReviewBusy,
  ReviewCheckFailed,
  type ReviewSourceRepo,
  ReviewTipChanged,
} from './deploy-source'
import { git } from './git'
import { localCheck } from './local-check'

async function acceptance(root: string, revision: string) {
  const st = (args: string[]) =>
    new Promise<boolean>((resolve, reject) => {
      const run = spawn(join(homedir(), '.local/bin/st'), args, {
        cwd: root,
        stdio: 'ignore',
        env: { ...process.env, GIT_NO_REPLACE_OBJECTS: '1' },
      })
      run.once('error', reject)
      run.once('close', (code) => resolve(code === 0))
    })
  if (!(await st(['check', '--acceptance', '--sha', revision]))) {
    if (!(await st(['lease', '--guard', 'acceptance'])))
      throw new ReviewBusy('A project hold is blocking Review checks.')
    throw new ReviewCheckFailed('The combined Review changes did not pass acceptance.')
  }
  const receipt = localCheck(root, revision)
  if (!receipt?.passed || !['full', 'acceptance'].includes(receipt.lane))
    throw new ReviewCheckFailed('The combined Review commit has no acceptance receipt.')
}

export async function ownerCandidate(
  root: string,
  source: string,
  repo: ReviewSourceRepo,
  upstream: string,
  revision: string,
  check = acceptance,
) {
  const read = (...args: string[]) => repo.git(args)
  const conflict = new ReviewTipChanged(
    'Review changed on the same paths. Resolve the conflict locally and check the result before publishing.',
  )
  let base: string
  try {
    base = read('merge-base', '--all', upstream, revision).trim()
  } catch {
    throw conflict
  }
  if (!/^[0-9a-f]{40}$/.test(base) || base === revision) throw conflict
  if (base === upstream) return revision
  if (!repo.ownerPack) throw new ReviewCheckFailed('Review source unavailable.')
  const changed = (id: string) =>
    read('diff', '--no-renames', '--name-only', '-z', base, id).split('\0').filter(Boolean)
  const other = new Set(changed(upstream))
  if (changed(revision).some((path) => other.has(path))) throw conflict
  const env = {
    PATH: process.env.PATH,
    HOME: homedir(),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_NO_REPLACE_OBJECTS: '1',
    GIT_NO_LAZY_FETCH: '1',
  }
  let candidate: string
  try {
    const merge = ['-c', 'merge.renames=false', 'merge-tree', '--write-tree', upstream, revision]
    const tree = read(...merge).trim()
    if (!/^[0-9a-f]{40}$/.test(tree) || read('ls-tree', '-rz', tree, '--', '.github/workflows'))
      throw conflict
    git(root, ['index-pack', '--strict', '--stdin'], repo.ownerPack(base), env)
    if (git(root, merge, undefined, env).trim() !== tree) throw conflict
    candidate = read(
      'commit-tree',
      tree,
      '-p',
      upstream,
      '-p',
      revision,
      '-m',
      'Combine checked Review changes',
    ).trim()
    if (
      !/^[0-9a-f]{40}$/.test(candidate) ||
      git(
        root,
        ['hash-object', '-w', '-t', 'commit', '--stdin'],
        read('cat-file', 'commit', candidate),
        env,
      ).trim() !== candidate
    )
      throw conflict
  } catch {
    throw conflict
  }
  checkPreviewBuild(read, source, 'preview/review', candidate)
  await check(root, candidate)
  return candidate
}
