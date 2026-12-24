import {
  type ExecFileException,
  type ExecFileOptionsWithBufferEncoding,
  execFileSync,
} from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { git } from './git'
import { productionDestination, provisionProduction } from './production-sync'
import { applyReviewSync } from './review-apply'
import { planReviewSync, publishReviewSource, type ReviewSourceRepo } from './review-source'

// Redirect Fleet's git reads to the test repositories. The installed CLI and
// any network, credentials or real remote are outside this test.
vi.mock('node:child_process', async (original) => {
  const real = await original<typeof import('node:child_process')>()
  return {
    ...real,
    execFile: (
      _file: string,
      args: string[],
      options: ExecFileOptionsWithBufferEncoding,
      callback: (err: ExecFileException | null, stdout: Buffer, stderr: Buffer) => void,
    ) =>
      real.execFile(
        '/usr/bin/git',
        args.slice(args.indexOf('/usr/bin/git') + 1),
        options,
        callback,
      ),
  }
})

const source = 'SeeYouSundayOrg/seeyousunday'
const branch = 'release/public'
const page = 'web/preview/app/page.tsx'
const asset = 'coming-soon/public/assets/logo.png'
const secret = 'ops/private.json'
const lock = 'web/pnpm-lock.yaml'
const cssConfig = 'web/postcss.config.mjs'
const dbAdapter = 'web/src/db/index.ts'

function fixture() {
  const home = mkdtempSync(join(tmpdir(), 'production-sync-'))
  onTestFinished(() => rmSync(home, { recursive: true, force: true }))
  // Noninteractive managed sync runs without the editor's identity.
  const syncEnv = {
    PATH: '/usr/bin:/bin',
    HOME: home,
    TMPDIR: home,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
  }
  const env = {
    ...syncEnv,
    GIT_AUTHOR_NAME: 'Editor',
    GIT_AUTHOR_EMAIL: 'editor@example.test',
    GIT_COMMITTER_NAME: 'Editor',
    GIT_COMMITTER_EMAIL: 'editor@example.test',
  }
  const root = join(home, 'source')
  const checkout = join(home, 'projects', 'production')
  const review = join(home, 'projects', 'review')
  const repoAt =
    (dir: string): ReviewSourceRepo['git'] =>
    (args, input) =>
      git(dir, args, input, env)
  const local = repoAt(root)
  const guest = repoAt(checkout)
  const put = (dir: string, path: string, value: string | Buffer) => {
    mkdirSync(dirname(join(dir, path)), { recursive: true })
    writeFileSync(join(dir, path), value)
  }
  const commit = (run: ReviewSourceRepo['git']) => {
    run(['add', '-A'])
    run(['commit', '-qm', 'Edit site'])
    return run(['rev-parse', 'HEAD']).trim()
  }
  mkdirSync(root)
  local(['init', '-qb', branch, '--template='])
  put(root, page, 'Welcome')
  put(root, asset, Buffer.from([0, 1, 255]))
  put(root, lock, 'locked')
  put(root, cssConfig, 'export default { plugins: {} }')
  put(root, dbAdapter, 'export function getDb() {}')
  put(root, secret, 'private')
  put(root, 'web/src/lib/private.ts', 'private')
  put(root, 'web/preview/service/review-data.json', 'private')
  put(root, '.github/workflows/production.yml', 'private')
  put(root, 'web/preview/service/wrangler.production.jsonc', '{}')
  put(root, 'web/preview/service/wrangler.review.jsonc', 'private')
  const upstream = commit(local)
  const transport = join(home, 'transport')
  git(home, ['clone', '-q', '--bare', root, transport], undefined, env)
  const bare = repoAt(transport)
  const push = vi.fn((next: string, previous: string, dryRun: boolean) => {
    if (!dryRun) bare(['update-ref', 'refs/heads/release/public', next, previous])
  })
  const repo = { git: bare, push }
  const run = async ([file, ...args]: string[], input?: string) =>
    execFileSync(file, args, {
      cwd: home,
      env: syncEnv,
      input: input ?? '',
      encoding: 'utf8',
      stdio: 'pipe',
    })
  put(review, 'work.txt', 'ongoing Review work')
  put(
    home,
    '.config/aico/delivery.json',
    JSON.stringify({
      projects: {
        site: {
          actor: 'editor',
          reviewHub: { source, checkout: review },
          productionCheckout: checkout,
        },
      },
    }),
  )
  const st = join(home, '.local/bin/st')
  mkdirSync(dirname(st), { recursive: true })
  writeFileSync(
    st,
    `#!/bin/bash
set -eu
case "$1 $2" in
  "projects show") echo '${JSON.stringify({ root_path: review })}' ;;
  "aico sessions") echo '{"items":[]}' ;;
  "lease --guard"|"lease --release"|"check --acceptance") : ;;
  "lease --foreign") echo '{}' ;;
  "lease --hold") echo 'release with --release 0abc1234' ;;
  "commit -m") subject=$3; shift 4; git --literal-pathspecs commit --only -qm "$subject" -- "$@" ;;
  *) exit 2 ;;
esac
`,
    { mode: 0o700 },
  )
  const recheck = vi.fn(async () => {})
  const opts = { project: 'site', actor: 'editor', source, checkout, run, repo, upstream, recheck }
  const prepare = async () => {
    const pins = await provisionProduction(opts)
    if (!pins) throw new Error('Missing guest pins')
    return {
      root,
      branch: 'release/public' as const,
      peer: 'collab-editor',
      source,
      upstream,
      projection: { checkout, ...pins },
      recheck,
      repo,
      withSourceRepo: <T>(use: (repo: ReviewSourceRepo) => Promise<T>) => use(repo),
    }
  }
  return { opts, prepare, review, local, root, commit, put, guest, push, bare, checkout }
}

it('rejects a full guest Review checkout collision even if the designated path does not yet exist', async () => {
  const { opts, checkout, root } = fixture()
  const policy = join(dirname(root), '.config/aico/delivery.json')
  const data = JSON.parse(readFileSync(policy, 'utf8'))
  data.projects.site.reviewHub.checkout = checkout
  writeFileSync(policy, JSON.stringify(data))
  expect(await productionDestination(opts)).toBe('protected')
})

it('seeds only approved files and never writes to an existing checkout or symlink', async () => {
  const { opts, checkout, review, prepare, guest } = fixture()
  expect(await productionDestination(opts)).toBe('ready')
  expect(await productionDestination({ ...opts, actor: 'other' })).toBe('protected')
  symlinkSync(review, checkout)
  expect(await productionDestination(opts)).toBe('protected')
  rmSync(checkout)
  const { projection } = await prepare()
  expect(await productionDestination(opts)).toBe('protected')
  expect(await provisionProduction(opts)).toBeUndefined()
  expect(guest(['rev-parse', 'HEAD']).trim()).toBe(projection.guestBase)
  expect(guest(['rev-list', '--count', 'HEAD']).trim()).toBe('1')
  expect(guest(['branch', '--show-current']).trim()).toBe(branch)
  expect(guest(['ls-tree', '-r', '--name-only', 'HEAD']).trim().split('\n')).toEqual(
    [
      asset,
      page,
      lock,
      cssConfig,
      dbAdapter,
      'web/preview/service/wrangler.production.jsonc',
    ].sort(),
  )
  expect(guest(['status', '--porcelain'])).toBe('')
  expect(readFileSync(join(review, 'work.txt'), 'utf8')).toBe('ongoing Review work')
})

it('round-trips guest edits, syncs a second editor and preserves private and unpublished data', async () => {
  const { opts, prepare, local, root, commit, put, guest, push, bare, checkout } = fixture()
  const route = await prepare()
  expect((await planReviewSync(route)).state).toBe('current')
  put(checkout, page, 'Editor')
  const revision = commit(guest)
  expect((await planReviewSync(route)).state).toBe('diverged')
  const result = await publishReviewSource({ ...route, revision, dryRun: false })
  expect(push).toHaveBeenCalledWith(result.revision, opts.upstream, false)
  expect(bare(['show', result.revision + ':' + secret])).toBe('private')
  expect(bare(['show', result.revision + ':' + page])).toBe('Editor')
  expect(bare(['log', '-1', '--format=%B', result.revision])).toContain(
    'Aico-Production-Peer: collab-editor',
  )
  local(['fetch', '-q', join(root, '../transport'), result.revision])
  local(['merge', '--ff-only', 'FETCH_HEAD'])
  put(root, page, 'Other editor')
  put(root, secret, 'updated private')
  put(root, lock, 'new version')
  const upstream = commit(local)
  bare(['fetch', '-q', root, upstream])
  const plan = await planReviewSync({ ...route, upstream })
  if (plan.state !== 'ready') throw new Error('Expected ready')
  expect(plan.patch).not.toContain('private')
  const sync = { ...plan, ...opts, branch: route.branch, upstream }
  // Make absence of a configured identity deterministic even on machines
  // where Git can guess a usable email from the hostname.
  guest(['config', 'user.useConfigOnly', 'true'])
  const configBefore = guest(['config', '--local', '--list'])
  const identity = ['show', '-s', '--format=%an <%ae> / %cn <%ce>']
  put(checkout, page, 'Not committed')
  expect(await applyReviewSync(sync)).toBe('busy')
  expect(readFileSync(join(checkout, page), 'utf8')).toBe('Not committed')
  put(checkout, page, 'Editor')
  expect(await applyReviewSync(sync)).toBe('updated')
  expect(guest(identity)).toBe(guest([...identity, route.projection.guestBase]))
  expect(guest(['config', '--local', '--list'])).toBe(configBefore)
  expect(guest(['show', 'HEAD:' + page])).toBe('Other editor')
  expect(guest(['show', 'HEAD:' + lock])).toBe('new version')
  expect((await planReviewSync({ ...route, upstream })).state).toBe('current')
})

it.each([
  lock,
  cssConfig,
  dbAdapter,
  secret,
  'web/preview/service/wrangler.production.jsonc',
  '.github/workflows/new.yml',
])('rejects changes to %s', async (path) => {
  const { prepare, checkout, put, commit, guest, push } = fixture()
  const route = await prepare()
  put(checkout, path, 'guest')
  const revision = commit(guest)
  await expect(publishReviewSource({ ...route, revision, dryRun: false })).rejects.toThrow()
  expect(push).not.toHaveBeenCalled()
})
