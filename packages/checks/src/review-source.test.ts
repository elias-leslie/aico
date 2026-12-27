import {
  type ExecFileException,
  type ExecFileOptionsWithBufferEncoding,
  execFile,
  execFileSync,
} from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import config from '../data/deploy.json' with { type: 'json' }
import {
  ReviewBusy,
  ReviewCheckFailed,
  ReviewDenied,
  ReviewTipChanged,
  ReviewUnavailable,
} from './deploy-source'
import { git } from './git'
import {
  planReviewSync,
  prepareReviewTask,
  publishReviewSource,
  type ReviewSourceRepo,
  sharedReviewPath,
} from './review-source'
import { fullCheckout } from './review-source-guest'

it('keeps nested Review reservations while hiding protected files and private paths', () => {
  const visible = (path: string) => sharedReviewPath('SeeYouSundayOrg/seeyousunday', path)
  expect(visible('web/preview/service')).toBe(true)
  expect(visible('web/preview/app')).toBe(true)
  expect(visible('web/preview/service/personalPreview.ts')).toBe(true)
  for (const path of [
    'web/preview/service/wrangler.jsonc',
    'web/preview/service/.env',
    'web/preview/.private',
    'web/preview/../internal',
    'web/preview/secret.key',
    'web/preview/unknown-private-name',
    'web/tests/preview.test.mjs',
    'web/preview/tsconfig.json',
    'web/preview/private.config',
    'ops/internal',
    'web',
  ])
    expect(visible(path)).toBe(false)
})

const fleet = vi.hoisted(() => ({
  checkout: '',
  accepted: [] as string[],
  fail: false,
  busy: false,
  disconnected: false,
  afterCheck: () => {},
  source: '',
}))

vi.mock('node:child_process', async (original) => {
  const real = await original<typeof import('node:child_process')>()
  return {
    ...real,
    execFile: vi.fn(
      (
        _file: string,
        args: string[],
        options: ExecFileOptionsWithBufferEncoding,
        callback: (error: ExecFileException | null, stdout: Buffer, stderr: Buffer) => void,
      ) => {
        const gitIndex = args.indexOf('/usr/bin/git')
        if (args.includes('/usr/bin/python3'))
          return real.execFile('/usr/bin/printf', ['%s', fleet.checkout], options, callback)
        if (args.includes('review-combine'))
          return real.execFile(
            '/bin/bash',
            args.slice(args.indexOf('/bin/bash') + 1),
            options,
            callback,
          )
        if (args.includes('review-check')) {
          const id = args.at(-1)!
          fleet.accepted.push(id)
          fleet.afterCheck()
          if (fleet.disconnected) return real.execFile('/usr/bin/false', [], options, callback)
          return real.execFile(
            '/bin/bash',
            args.slice(args.indexOf('/bin/bash') + 1),
            {
              ...options,
              env: {
                PATH: '/usr/bin:/bin',
                HOME: dirname(fleet.checkout),
                FAIL: fleet.fail || fleet.busy ? 'yes' : 'no',
                BUSY: fleet.busy ? 'yes' : 'no',
              },
            },
            callback,
          )
        }
        if (gitIndex < 0) throw new Error('Not a fixture Git operation')
        const cmd = args.slice(gitIndex + 1)
        if (cmd.includes('fetch')) cmd[cmd.length - 2] = fleet.source
        return real.execFile('/usr/bin/git', cmd, options, callback)
      },
    ),
  }
})

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'review-source-'))
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
  const env = {
    ...process.env,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_AUTHOR_NAME: 'Reviewer',
    GIT_AUTHOR_EMAIL: 'reviewer@example.test',
    GIT_COMMITTER_NAME: 'Reviewer',
    GIT_COMMITTER_EMAIL: 'reviewer@example.test',
  }
  mkdirSync(join(dir, '.local/bin'), { recursive: true })
  writeFileSync(
    join(dir, '.local/bin/st'),
    `#!/bin/bash
case "$1 $2" in
  'check --acceptance') [[ "$3" == --sha && $(git rev-parse "$4^{commit}") == "$4" && $FAIL == no ]] ;;
  'lease --guard') [[ "$3" == acceptance && $BUSY == no ]] ;;
  *) exit 2 ;;
esac
`,
    { mode: 0o700 },
  )
  const sourcePath = join(dir, 'source')
  const checkout = join(dir, 'guest')
  const candidatePath = join(dir, 'transport')
  Object.assign(fleet, {
    checkout,
    source: sourcePath,
    accepted: [],
    fail: false,
    busy: false,
    disconnected: false,
    afterCheck: () => {},
  })
  const source: ReviewSourceRepo['git'] = (args, input) => git(sourcePath, args, input, env)
  const guest: ReviewSourceRepo['git'] = (args, input) => git(checkout, args, input, env)
  const candidate: ReviewSourceRepo['git'] = (args, input) => git(candidatePath, args, input, env)
  const put = (base: string, path: string, content: string | Buffer) => {
    const target = join(base, path)
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, content)
  }
  const commit = (run: ReviewSourceRepo['git'], subject = 'Fixture update') => {
    run(['add', '--all'])
    run(['-c', 'core.hooksPath=/dev/null', 'commit', '-qm', subject])
    return run(['rev-parse', 'HEAD']).trim()
  }
  const publicFile = 'web/preview/app/page.tsx'
  const retained = 'web/tests/preview.test.mjs'
  const privateFile = 'web/src/lib/private.ts'
  const localFile = 'web/preview/service/wrangler.jsonc'
  mkdirSync(sourcePath)
  source(['init', '-qb', 'preview/review', '--template='])
  put(sourcePath, publicFile, 'original')
  const build = (root: string) => {
    put(
      root,
      'web/package.json',
      JSON.stringify({ scripts: { 'build:preview': 'build', 'verify:preview': 'verify' } }),
    )
    put(root, 'web/pnpm-lock.yaml', 'lock')
    put(root, 'web/preview/app/layout.tsx', 'layout')
    put(root, 'web/preview/verify.mjs', 'verify')
  }
  build(sourcePath)
  put(sourcePath, retained, 'reviewed test')
  put(sourcePath, privateFile, 'retained private code')
  put(sourcePath, '.github/workflows/preview.yml', 'trusted workflow')
  const sourceBase = commit(source)
  mkdirSync(checkout)
  guest(['init', '-qb', 'preview/review', '--template='])
  put(checkout, publicFile, 'original')
  build(checkout)
  const guestBase = commit(guest)
  put(checkout, retained, 'reviewed test')
  put(checkout, localFile, 'guest-only config')
  commit(guest, `Sync shared Review website and tests from ${sourceBase}`)
  git(dir, ['clone', '-q', '--bare', sourcePath, candidatePath], undefined, env)

  const push = vi.fn((next: string, old: string, dryRun: boolean) => {
    if (!dryRun) candidate(['update-ref', 'refs/heads/preview/review', next, old])
  })
  const recheck = vi.fn()
  const opts = {
    root: sourcePath,
    peer: 'collab-test',
    source: 'SeeYouSundayOrg/seeyousunday',
    projection: { checkout, guestBase, sourceBase },
    recheck,
    withSourceRepo: <T>(use: (repo: ReviewSourceRepo) => Promise<T>) =>
      use({ git: candidate, push }),
  }
  return {
    opts,
    plan: (upstream: string) => planReviewSync({ ...opts, upstream, repo: { git: source, push } }),
    checkout,
    sourcePath,
    candidatePath,
    source,
    candidate,
    push,
    commit,
    guest,
    publicFile,
    privateFile,
    localFile,
    put,
  }
}

it('reuses the verified guest baseline within one sync plan and rechecks the next checkout', async () => {
  const { opts, guest, localFile, commit, plan } = fixture()
  guest(['rm', '-q', localFile])
  const revision = commit(guest)
  opts.projection.guestBase = revision
  const remote = vi.mocked(execFile)
  remote.mockClear()
  expect(await plan(opts.projection.sourceBase)).toEqual({ state: 'current', revision })
  expect(remote).toHaveBeenCalledTimes(6)
  const treeReads = () => remote.mock.calls.filter(([, args]) => args?.includes('ls-tree'))
  expect(treeReads()).toHaveLength(1)
  guest(['switch', '-qc', 'task/other'])
  expect(await plan(opts.projection.sourceBase)).toEqual({ state: 'diverged', revision })
  expect(treeReads()).toHaveLength(2)
})

it('plans a literal, filtered guest refresh with binary additions and removals, then recognizes the result', async () => {
  const {
    opts,
    source,
    guest,
    plan,
    sourcePath,
    put,
    commit,
    privateFile,
    publicFile,
    localFile,
    push,
  } = fixture()
  const from = opts.projection.sourceBase
  const revision = guest(['rev-parse', 'HEAD']).trim()
  expect(await plan(from)).toEqual({ state: 'current', revision })
  const asset = 'web/preview/[id]/picture.png'
  put(sourcePath, asset, Buffer.from([0, 255, 1, 254]))
  put(sourcePath, privateFile, 'hidden source')
  put(sourcePath, 'web/preview/.internal.txt', 'hidden source')
  put(sourcePath, localFile, 'hub configuration')
  rmSync(join(sourcePath, publicFile))
  const upstream = commit(source)
  const result = await plan(upstream)
  if (result.state !== 'ready') throw new Error(result.state)
  expect(result.from).toBe(from)
  expect(result.revision).toBe(revision)
  expect(result.paths.sort()).toEqual([asset, publicFile].sort())
  expect(result.expected).toEqual([
    { path: asset, mode: '100644', hash: source(['rev-parse', `${upstream}:${asset}`]).trim() },
  ])
  expect(result.patch).toContain('GIT binary patch')
  expect(result.patch).not.toMatch(/hidden source|private\.ts|\.internal|wrangler/)
  expect(guest(['status', '--porcelain'])).toBe('')
  guest(['apply', '--index', '-'], result.patch)
  commit(guest, `Sync Hunt’s shared Review website and tests from ${upstream}`)
  expect(guest(['rev-parse', `HEAD:${asset}`])).toBe(source(['rev-parse', `${upstream}:${asset}`]))
  expect(guest(['ls-tree', 'HEAD', '--', publicFile])).toBe('')
  expect(guest(['show', `HEAD:${localFile}`])).toBe('guest-only config')
  expect((await plan(upstream)).state).toBe('current')
  expect(push).not.toHaveBeenCalled()
})

it('syncs approved public image copies only at the pinned Review destinations', async () => {
  const { source, guest, plan, sourcePath, put, commit, push } = fixture()
  const policy = config.reviewProjections[0]
  const original = policy.publicCopies
  onTestFinished(() => {
    policy.publicCopies = original
  })
  const assets = ['hero-desktop.jpg', 'hero-mobile.jpg'].map((file, index) => {
    const path = 'web/preview/app/' + file
    const data = Buffer.from([0, 255, index, 254])
    put(sourcePath, 'private/' + file, data)
    put(sourcePath, path, data)
    return { path, data, hash: source(['hash-object', '--stdin'], data).trim() }
  })
  const upstream = commit(source)
  expect((await plan(upstream)).state).toBe('protected')
  expect(original.map(({ path }) => path).sort()).toEqual(assets.map(({ path }) => path))
  policy.publicCopies = assets.map(({ path, hash }) => ({ path, hash }))
  const result = await plan(upstream)
  if (result.state !== 'ready') throw new Error(result.state)
  expect(result.paths).toEqual(assets.map(({ path }) => path))
  expect(result.patch).not.toContain('private/')
  const [desktop, mobile] = assets
  put(sourcePath, desktop.path, mobile.data)
  expect((await plan(commit(source))).state).toBe('protected')
  put(sourcePath, desktop.path, desktop.data)
  const other = 'web/preview/app/other.jpg'
  put(sourcePath, other, desktop.data)
  expect((await plan(commit(source))).state).toBe('protected')
  rmSync(join(sourcePath, other))
  chmodSync(join(sourcePath, desktop.path), 0o755)
  expect((await plan(commit(source))).state).toBe('protected')
  guest(['apply', '--index', '-'], result.patch)
  commit(guest, `Sync shared Review website and tests from ${upstream}`)
  expect((await plan(upstream)).state).toBe('current')
  expect(push).not.toHaveBeenCalled()
})

it('syncs only the exact personal build manifest from its matching baseline, never guest changes', async () => {
  const { opts, source, guest, plan, sourcePath, put, commit, candidate, checkout, push } =
    fixture()
  const file = 'web/package.json'
  const scripts = JSON.parse(source(['show', 'HEAD:' + file]))
  scripts.scripts['build:personal-preview'] = 'personal'
  scripts.scripts['verify:personal-preview'] = 'check'
  const before = source(['rev-parse', 'HEAD:' + file]).trim()
  put(sourcePath, file, JSON.stringify(scripts))
  const upstream = commit(source)
  const after = source(['rev-parse', 'HEAD:' + file]).trim()
  const policy = config.reviewProjections[0]
  const original = policy.personalManifest
  onTestFinished(() => {
    policy.personalManifest = original
  })
  policy.personalManifest = { before: 'a'.repeat(40), after }
  expect((await plan(upstream)).state).toBe('protected')
  policy.personalManifest = { before, after }
  const result = await plan(upstream)
  if (result.state !== 'ready') throw new Error(result.state)
  expect(result.paths).toEqual([file])
  guest(['apply', '--index', '-'], result.patch)
  const revision = commit(guest, `Sync shared Review website and tests from ${upstream}`)
  expect((await plan(upstream)).state).toBe('current')
  candidate(['fetch', '-q', sourcePath, 'refs/heads/preview/review:refs/heads/preview/review'])
  await expect(
    publishReviewSource({ ...opts, upstream, revision, dryRun: true }),
  ).resolves.toMatchObject({ revision: upstream })
  scripts.scripts.postinstall = 'other'
  put(sourcePath, file, JSON.stringify(scripts))
  expect((await plan(commit(source))).state).toBe('protected')
  put(checkout, file, JSON.stringify(scripts))
  await expect(
    publishReviewSource({ ...opts, upstream, revision: commit(guest), dryRun: true }),
  ).rejects.toBeInstanceOf(ReviewDenied)
  expect(push).not.toHaveBeenCalled()
})

it('uses the last imported guest tip as the exact base for later inbound changes', async () => {
  const {
    opts,
    source,
    candidatePath,
    guest,
    plan,
    sourcePath,
    checkout,
    publicFile,
    put,
    commit,
  } = fixture()
  put(checkout, publicFile, 'guest contribution')
  const revision = commit(guest)
  const imported = await publishReviewSource({
    ...opts,
    upstream: opts.projection.sourceBase,
    revision,
    dryRun: false,
  })
  source(['fetch', '-q', candidatePath, imported.revision])
  source(['merge', '--ff-only', 'FETCH_HEAD'])
  put(sourcePath, publicFile, 'other contributor')
  const upstream = commit(source)
  expect(await plan(upstream)).toMatchObject({
    state: 'ready',
    from: imported.revision,
    revision,
    paths: [publicFile],
  })
})

it('does not replace unpublished commits even with a forged sync subject or historical match', async () => {
  const { source, guest, plan, sourcePath, checkout, publicFile, put, commit, opts } = fixture()
  put(sourcePath, publicFile, 'intermediate')
  commit(source)
  put(sourcePath, publicFile, 'latest')
  const upstream = commit(source)
  put(checkout, publicFile, 'intermediate')
  let revision = commit(guest)
  expect(await plan(upstream)).toEqual({ state: 'diverged', revision })
  put(checkout, publicFile, 'unpublished')
  revision = commit(
    guest,
    `Sync shared Review website and tests from ${opts.projection.sourceBase}`,
  )
  expect(await plan(upstream)).toEqual({ state: 'diverged', revision })
  expect(guest(['show', `HEAD:${publicFile}`])).toBe('unpublished')
})

it('refuses a matching but unrelated sync even when the asserted source exists locally', async () => {
  const { source, guest, plan, sourcePath, publicFile, put, commit } = fixture()
  source(['switch', '-q', '-c', 'unpublished'])
  source(['commit', '--allow-empty', '-qm', 'unpublished'])
  const other = source(['rev-parse', 'HEAD']).trim()
  source(['switch', '-q', 'preview/review'])
  put(sourcePath, publicFile, 'shared work')
  const upstream = commit(source)
  guest(['commit', '--allow-empty', '-qm', `Sync shared Review website and tests from ${other}`])
  expect((await plan(upstream)).state).toBe('diverged')
})

it.each([
  'protected build',
  'retained',
  'symlink',
  'private move',
  'private copy',
  'new private copy',
  'private descendant',
])('does not generate a patch for unsafe deltas: %s', async (kind) => {
  const { source, guest, plan, sourcePath, publicFile, privateFile, put, commit } = fixture()
  if (kind === 'protected build') put(sourcePath, 'web/package.json', '{"changed":true}')
  if (kind === 'retained') put(sourcePath, 'web/tests/preview.test.mjs', 'changed')
  if (kind === 'symlink') symlinkSync('/private/file', join(sourcePath, 'web/preview/link.ts'))
  if (kind === 'private move') source(['mv', privateFile, 'web/preview/moved.ts'])
  if (kind === 'private copy') put(sourcePath, 'web/preview/copy.ts', 'retained private code')
  if (kind === 'new private copy') {
    put(sourcePath, privateFile, 'new private content')
    put(sourcePath, 'web/preview/copy.ts', 'new private content')
  }
  if (kind === 'private descendant') {
    rmSync(join(sourcePath, publicFile))
    put(sourcePath, `${publicFile}/.excluded`, 'excluded private file')
  }
  const upstream = commit(source)
  expect(await plan(upstream)).toEqual({
    state: 'protected',
    revision: guest(['rev-parse', 'HEAD']).trim(),
  })
})

it('fast-forwards the exact public projection repeatedly and retains private files', async () => {
  const {
    opts,
    checkout,
    put,
    publicFile,
    privateFile,
    localFile,
    commit,
    guest,
    candidate,
    push,
  } = fixture()
  const assets = 'web/preview/app/hero.png'
  const bytes = Buffer.from([0, 255, 17, 9])
  put(checkout, publicFile, 'first guest revision')
  put(checkout, assets, bytes)
  const first = commit(guest)
  const initial = opts.projection.sourceBase
  const preview = await publishReviewSource({
    ...opts,
    upstream: initial,
    revision: first,
    dryRun: true,
  })
  expect(preview.guestRevision).toBe(first)
  expect(push).toHaveBeenCalledWith(preview.revision, initial, true)
  expect(candidate(['rev-parse', 'refs/heads/preview/review']).trim()).toBe(initial)
  const imported = await publishReviewSource({
    ...opts,
    upstream: initial,
    revision: first,
    dryRun: false,
  })
  expect(push).toHaveBeenCalledWith(imported.revision, initial, false)
  expect(candidate(['show', `${imported.revision}:${publicFile}`])).toBe('first guest revision')
  expect(candidate(['show', `${imported.revision}:${privateFile}`])).toBe('retained private code')
  expect(candidate(['show', `${imported.revision}:.github/workflows/preview.yml`])).toBe(
    'trusted workflow',
  )
  expect(candidate(['ls-tree', imported.revision, '--', localFile])).toBe('')
  const hash = guest(['rev-parse', `${first}:${assets}`]).trim()
  expect(candidate(['rev-parse', `${imported.revision}:${assets}`]).trim()).toBe(hash)

  put(checkout, publicFile, 'second guest revision')
  rmSync(join(checkout, assets))
  const second = commit(guest)
  const repeated = await publishReviewSource({
    ...opts,
    upstream: imported.revision,
    revision: second,
    dryRun: false,
  })
  expect(push).toHaveBeenLastCalledWith(repeated.revision, imported.revision, false)
  expect(candidate(['show', `${repeated.revision}:${publicFile}`])).toBe('second guest revision')
  expect(candidate(['ls-tree', repeated.revision, '--', assets])).toBe('')
  expect(
    (
      await publishReviewSource({
        ...opts,
        upstream: repeated.revision,
        revision: second,
        dryRun: false,
      })
    ).revision,
  ).toBe(repeated.revision)
  expect(push).toHaveBeenCalledTimes(3)
})

it('recognizes a shared refresh after an import and publishes only subsequent edits', async () => {
  const {
    opts,
    put,
    checkout,
    publicFile,
    privateFile,
    commit,
    guest,
    sourcePath,
    source,
    candidate,
    candidatePath,
    push,
  } = fixture()
  const removed = 'web/preview/old.ts'
  const added = 'web/preview/new.ts'
  put(checkout, removed, 'previous contribution')
  const first = await publishReviewSource({
    ...opts,
    upstream: opts.projection.sourceBase,
    revision: commit(guest),
    dryRun: false,
  })
  source(['fetch', '-q', candidatePath, first.revision])
  source(['merge', '--ff-only', 'FETCH_HEAD'])
  for (const dir of [sourcePath, checkout]) {
    rmSync(join(dir, removed))
    put(dir, publicFile, 'editor update')
    put(dir, added, 'new shared file')
  }
  put(sourcePath, privateFile, 'upstream only')
  const upstream = commit(source)
  candidate(['fetch', '-q', sourcePath, 'refs/heads/preview/review:refs/heads/preview/review'])
  const sync = commit(guest)
  push.mockClear()
  for (const dryRun of [true, false]) {
    await expect(
      publishReviewSource({ ...opts, upstream, revision: sync, dryRun }),
    ).resolves.toEqual({
      revision: upstream,
      guestRevision: sync,
    })
  }
  expect(push).not.toHaveBeenCalled()

  put(checkout, publicFile, 'first edit after refresh')
  commit(guest)
  put(checkout, publicFile, 'second edit after refresh')
  const revision = commit(guest)
  const result = await publishReviewSource({ ...opts, upstream, revision, dryRun: false })
  expect(push).toHaveBeenCalledExactlyOnceWith(result.revision, upstream, false)
  expect(candidate(['diff', '--name-only', upstream, result.revision]).trim()).toBe(publicFile)
  expect(candidate(['show', `${result.revision}:${privateFile}`])).toBe('upstream only')
  expect(candidate(['show', `${result.revision}:${publicFile}`])).toBe('second edit after refresh')
})

it.each([false, true])(
  'never restores an upstream revert from an older match (prior sync: %s)',
  async (priorSync) => {
    const { opts, put, checkout, publicFile, commit, guest, sourcePath, source, candidate, push } =
      fixture()
    if (priorSync) {
      for (const dir of [sourcePath, checkout]) put(dir, publicFile, 'shared update')
      commit(source)
      commit(guest)
    }
    const removed = 'web/preview/withdrawn.ts'
    for (const dir of [sourcePath, checkout]) put(dir, removed, 'discontinued')
    commit(source)
    commit(guest)
    rmSync(join(sourcePath, removed))
    const upstream = commit(source)
    candidate(['fetch', '-q', sourcePath, 'refs/heads/preview/review:refs/heads/preview/review'])
    put(checkout, publicFile, 'independent guest work')
    const revision = commit(guest)
    await expect(
      publishReviewSource({ ...opts, upstream, revision, dryRun: false }),
    ).rejects.toBeInstanceOf(ReviewTipChanged)
    expect(push).not.toHaveBeenCalled()
  },
)

it('recognizes a complete refresh merged into local work and matches the exact peer name', async () => {
  const { opts, put, checkout, publicFile, commit, guest, sourcePath, source, candidate, push } =
    fixture()
  const added = 'web/preview/refresh.ts'
  put(sourcePath, added, 'shared')
  commit(source)
  source(['commit', '--allow-empty', '-qm', 'Aico-Review-Peer: collab-test-backup'])
  const upstream = source(['rev-parse', 'HEAD']).trim()
  candidate(['fetch', '-q', sourcePath, 'refs/heads/preview/review:refs/heads/preview/review'])
  guest(['branch', 'sync'])
  put(checkout, publicFile, 'independent work')
  commit(guest)
  guest(['switch', '-q', 'sync'])
  put(checkout, added, 'shared')
  commit(guest)
  guest(['switch', '-q', 'preview/review'])
  guest(['merge', '--no-edit', 'sync'])
  const revision = guest(['rev-parse', 'HEAD']).trim()
  const result = await publishReviewSource({ ...opts, upstream, revision, dryRun: true })
  expect(push).toHaveBeenCalledExactlyOnceWith(result.revision, upstream, true)
  expect(candidate(['diff', '--name-only', upstream, result.revision]).trim()).toBe(publicFile)
})

it('rejects a partial refresh or conflicting edit without a complete shared snapshot', async () => {
  const { opts, put, checkout, publicFile, commit, guest, sourcePath, source, candidate, push } =
    fixture()
  const added = 'web/preview/other.ts'
  put(sourcePath, added, 'new shared file')
  put(sourcePath, publicFile, 'upstream')
  const upstream = commit(source)
  candidate(['fetch', '-q', sourcePath, 'refs/heads/preview/review:refs/heads/preview/review'])
  put(checkout, added, 'new shared file')
  commit(guest)
  put(checkout, publicFile, 'conflicting guest edit')
  const revision = commit(guest)
  await expect(
    publishReviewSource({ ...opts, upstream, revision, dryRun: true }),
  ).rejects.toBeInstanceOf(ReviewTipChanged)
  expect(push).not.toHaveBeenCalled()
})

it('retests a stale filtered submission with another editor’s changes and refreshes it afterwards', async () => {
  const {
    opts,
    put,
    checkout,
    publicFile,
    privateFile,
    commit,
    guest,
    sourcePath,
    source,
    candidate,
    candidatePath,
    push,
    plan,
  } = fixture()
  put(checkout, publicFile, 'guest change')
  const revision = commit(guest)
  const other = 'web/preview/app/another.ts'
  put(sourcePath, other, 'upstream change')
  put(sourcePath, privateFile, 'hub only')
  const upstream = commit(source)
  candidate(['fetch', '-q', sourcePath, 'refs/heads/preview/review:refs/heads/preview/review'])
  const result = await publishReviewSource({ ...opts, upstream, revision, dryRun: false })
  expect(push).toHaveBeenCalledExactlyOnceWith(result.revision, upstream, false)
  expect(result).toMatchObject({
    guestRevision: revision,
    baseRevision: upstream,
    changedPaths: [publicFile],
  })
  expect(fleet.accepted).toEqual([result.checkedRevision])
  for (const [run, id] of [
    [candidate, result.revision],
    [guest, result.checkedRevision],
  ] as const) {
    expect(run(['show', `${id}:${other}`])).toBe('upstream change')
    expect(run(['show', `${id}:${publicFile}`])).toBe('guest change')
  }
  expect(guest(['ls-tree', result.checkedRevision!, '--', privateFile])).toBe('')
  expect(guest(['rev-parse', 'HEAD']).trim()).toBe(revision)
  expect(guest(['status', '--porcelain'])).toBe('')
  source(['fetch', '-q', candidatePath, result.revision])
  source(['merge', '--ff-only', 'FETCH_HEAD'])
  const refresh = await plan(result.revision)
  if (refresh.state !== 'ready') throw new Error(refresh.state)
  expect(refresh.paths).toEqual([other])
  expect(refresh.patch).not.toContain('hub only')
  guest(['apply', '--index', '-'], refresh.patch)
  const synced = commit(guest, `Sync shared Review website and tests from ${result.revision}`)
  expect(await plan(result.revision)).toEqual({ state: 'current', revision: synced })
})

it('treats upstream changes to pinned build files as stale even after a guest copies them', async () => {
  const { opts, put, checkout, commit, guest, sourcePath, source, candidate, push } = fixture()
  for (const dir of [sourcePath, checkout]) put(dir, 'web/package.json', '{"private":true}')
  const upstream = commit(source)
  candidate(['fetch', '-q', sourcePath, 'refs/heads/preview/review:refs/heads/preview/review'])
  const revision = commit(guest)
  await expect(
    publishReviewSource({ ...opts, upstream, revision, dryRun: true }),
  ).rejects.toBeInstanceOf(ReviewTipChanged)
  expect(push).not.toHaveBeenCalled()
})

it.each(['private', 'hidden', 'config', 'symlink', 'retained'])(
  'refuses %s changes before reading guest blobs',
  async (kind) => {
    const { opts, put, checkout, privateFile, commit, guest, push } = fixture()
    const remote = vi.mocked(execFile)
    remote.mockClear()
    if (kind === 'symlink') symlinkSync('/private/file', join(checkout, 'web/preview/app/leak.ts'))
    else if (kind === 'retained') put(checkout, 'web/tests/preview.test.mjs', 'altered')
    else
      put(
        checkout,
        kind === 'private'
          ? privateFile
          : kind === 'hidden'
            ? 'web/preview/.hidden.ts'
            : 'web/preview/new.config.ts',
        'outside projection',
      )
    const revision = commit(guest)
    await expect(
      publishReviewSource({
        ...opts,
        upstream: opts.projection.sourceBase,
        revision,
        dryRun: false,
      }),
    ).rejects.toThrow('approved projection')
    expect(remote.mock.calls.some((call) => (call[1] as string[]).includes('cat-file'))).toBe(false)
    expect(push).not.toHaveBeenCalled()
  },
)

it('rechecks the direct publication request after staging and before the push', async () => {
  const { opts, put, checkout, publicFile, commit, guest, push } = fixture()
  put(checkout, publicFile, 'revoked after transfer')
  const revision = commit(guest)
  opts.recheck.mockImplementation(() => {
    throw new Error('Review access changed')
  })
  await expect(
    publishReviewSource({ ...opts, upstream: opts.projection.sourceBase, revision, dryRun: false }),
  ).rejects.toThrow('access changed')
  expect(push).not.toHaveBeenCalled()
})

function fullFixture() {
  const data = fixture()
  const { opts, guest, sourcePath, candidate, source, put, checkout, commit } = data
  const { sourceBase } = opts.projection
  guest(['remote', 'add', 'origin', `https://github.com/${opts.source}.git`])
  guest(['fetch', '-q', sourcePath, sourceBase])
  guest(['reset', '--hard', sourceBase])
  const publish = (revision: string, upstream = sourceBase, dryRun = false) =>
    publishReviewSource({
      ...opts,
      actor: 'editor',
      project: 'site',
      projection: undefined,
      revision,
      upstream,
      dryRun,
    })
  const upstreamEdit = (path: string, text: string) => {
    put(sourcePath, path, text)
    const upstream = commit(source)
    candidate(['fetch', '-q', sourcePath, 'refs/heads/preview/review:refs/heads/preview/review'])
    return upstream
  }
  const edit = (path: string, text: string) => {
    put(checkout, path, text)
    return commit(guest)
  }
  return { ...data, publish, sourceBase, edit, upstreamEdit }
}

it('blocks a filtered Review task with personal plans before reading guest blobs', async () => {
  const { opts, checkout, put, guest, commit, publicFile, push } = fixture()
  const path = 'web/preview/service/development/hunt/schema.json'
  put(checkout, publicFile, 'shared changes')
  put(checkout, path, 'fixture')
  const upstream = opts.projection.sourceBase
  const revision = commit(guest)
  vi.mocked(execFile).mockClear()
  await expect(publishReviewSource({ ...opts, upstream, revision, dryRun: false })).rejects.toThrow(
    /Personal database plans/,
  )
  expect(vi.mocked(execFile).mock.calls.some((call) => call[1]?.includes('cat-file'))).toBe(false)
  expect(push).not.toHaveBeenCalled()
  // Only the resulting snapshot leaves a filtered guest.
  rmSync(join(checkout, path))
  put(checkout, 'web/preview/service/review-data.json', 'Review fixture')
  await publishReviewSource({ ...opts, upstream, revision: commit(guest), dryRun: true })
  expect(push).toHaveBeenCalledOnce()
})

it('rejects a personal plan in each outgoing full guest commit', async () => {
  const { publish, edit, sourceBase, checkout, publicFile, push } = fullFixture()
  const path = 'web/preview/service/development/hunt/data.json'
  const revision = edit(path, 'fixture')
  await expect(publish(revision, sourceBase, true)).rejects.toThrow(/Personal database plans/)
  rmSync(join(checkout, path))
  await expect(publish(edit(publicFile, 'shared changes'))).rejects.toThrow(
    /Personal database plans/,
  )
  expect(push).not.toHaveBeenCalled()
})

it('imports a full guest one checked commit ahead without rewriting its commit, branch or working tree', async () => {
  const { publish, sourceBase, edit, publicFile, guest, push, candidate } = fullFixture()
  const revision = edit(publicFile, 'from full guest')
  const rehearsal = await publish(revision, sourceBase, true)
  expect(rehearsal.revision).toBe(revision)
  expect(candidate(['rev-parse', 'HEAD']).trim()).toBe(sourceBase)
  const result = await publish(revision)
  expect(result).toMatchObject({
    revision,
    guestRevision: revision,
    baseRevision: sourceBase,
    checkedRevision: revision,
    changedPaths: [publicFile],
  })
  expect(fleet.accepted).toEqual([revision, revision])
  expect(push).toHaveBeenLastCalledWith(revision, sourceBase, false, revision)
  expect(candidate(['rev-parse', 'HEAD']).trim()).toBe(revision)
  expect(guest(['rev-parse', 'HEAD']).trim()).toBe(revision)
  expect(guest(['status', '--porcelain'])).toBe('')
  await publish(revision, revision)
  expect(push).toHaveBeenCalledTimes(2)
})

it.each(['shared', 'personal'])(
  'combines %s full mirror edits without a guest GitHub login',
  async (kind) => {
    const { opts, guest, candidate, candidatePath, edit, publicFile, upstreamEdit, push } =
      fullFixture()
    const branch = 'task/private'
    if (kind === 'personal') guest(['switch', '-qc', branch])
    const revision = edit(publicFile, 'mine')
    const other = 'web/preview/app/other.ts'
    const upstream = upstreamEdit(other, 'theirs')
    fleet.source = '/no-guest-origin'
    const repo = {
      git: candidate,
      push,
      ownerPack: (previous: string) =>
        execFileSync('git', ['-C', candidatePath, 'pack-objects', '--stdout', '--revs'], {
          input: upstream + '\n^' + previous + '\n',
        }),
    }
    const options = {
      ...opts,
      project: 'site',
      actor: 'editor',
      projection: undefined,
      useHubPack: true,
      upstream,
      revision,
    }
    const result =
      kind === 'personal'
        ? await prepareReviewTask(options, branch, repo)
        : await publishReviewSource({
            ...options,
            dryRun: true,
            withSourceRepo: (use) => use(repo),
          })
    expect(guest(['show', result.revision + ':' + other])).toBe('theirs')
    expect(guest(['show', result.revision + ':' + publicFile])).toBe('mine')
    expect(guest(['rev-parse', 'HEAD']).trim()).toBe(revision)
  },
)

it('preserves both full guest histories, testing the exact combined commit and leaving the checkout untouched', async () => {
  const { publish, edit, publicFile, guest, candidate, upstreamEdit } = fullFixture()
  const revision = edit(publicFile, 'one')
  const other = 'web/preview/app/other.ts'
  const upstream = upstreamEdit(other, 'two')
  const result = await publish(revision, upstream)
  expect(result.revision).not.toBe(revision)
  expect(fleet.accepted).toEqual([result.revision])
  expect(candidate(['show', '-s', '--format=%P', result.revision]).trim()).toBe(
    `${upstream} ${revision}`,
  )
  expect(guest(['rev-parse', 'HEAD']).trim()).toBe(revision)
  for (const run of [guest, candidate]) {
    expect(run(['show', `${result.revision}:${publicFile}`])).toBe('one')
    expect(run(['show', `${result.revision}:${other}`])).toBe('two')
  }
})

it.each([
  'conflict',
  'dirty',
  'branch',
  'failure',
  'late edit',
  'role',
  'workflow',
  'reverted protected edit',
])('preserves the full checkout and refuses to submit on %s', async (kind) => {
  const { publish, edit, publicFile, upstreamEdit, guest, put, checkout, push, sourceBase, opts } =
    fullFixture()
  const workflow = '.github/workflows/preview.yml'
  if (kind === 'reverted protected edit') {
    edit(workflow, 'unapproved')
    edit(workflow, 'trusted workflow')
  }
  const revision = edit(kind === 'workflow' ? workflow : publicFile, 'unpublished')
  const upstream = kind === 'conflict' ? upstreamEdit(publicFile, 'conflict') : sourceBase
  if (kind === 'branch') guest(['switch', '-qc', 'preview/mine'])
  if (kind === 'failure') fleet.fail = true
  if (kind === 'role')
    opts.recheck
      .mockImplementationOnce(() => {})
      .mockImplementation(() => {
        throw new Error('revoked')
      })
  const local = () => put(checkout, 'offline.txt', 'unsaved')
  if (kind === 'dirty') local()
  if (kind === 'late edit') fleet.afterCheck = local
  await expect(publish(revision, upstream)).rejects.toThrow()
  if (kind === 'late edit' || kind === 'dirty')
    expect(guest(['status', '--porcelain'])).toContain('offline.txt')
  expect(guest(['rev-parse', 'HEAD']).trim()).toBe(revision)
  expect(push).not.toHaveBeenCalled()
})

it.each(['private move', 'failed check', 'late edit'])(
  'refuses a stale filtered combination on %s',
  async (kind) => {
    const {
      opts,
      put,
      sourcePath,
      guest,
      source,
      checkout,
      publicFile,
      privateFile,
      commit,
      candidate,
      push,
    } = fixture()
    put(checkout, publicFile, 'guest change')
    const revision = commit(guest)
    const other = 'web/preview/app/other.ts'
    if (kind === 'private move') source(['mv', privateFile, other])
    else put(sourcePath, other, 'upstream change')
    const upstream = commit(source)
    candidate(['fetch', '-q', sourcePath, 'refs/heads/preview/review:refs/heads/preview/review'])
    fleet.fail = kind === 'failed check'
    if (kind === 'late edit') fleet.afterCheck = () => put(checkout, publicFile, 'offline edit')
    await expect(
      publishReviewSource({ ...opts, revision, upstream, dryRun: false }),
    ).rejects.toThrow()
    expect(guest(['rev-parse', 'HEAD']).trim()).toBe(revision)
    expect(push).not.toHaveBeenCalled()
    if (kind === 'private move') expect(fleet.accepted).toEqual([])
    if (kind === 'late edit') expect(guest(['status', '--porcelain'])).toContain(publicFile)
  },
)

it('recognizes an ahead-only filtered guest without applying anything, including after a refresh', async () => {
  const { opts, sourcePath, checkout, source, guest, publicFile, put, commit, plan, push } =
    fixture()
  put(checkout, publicFile, 'guest')
  let revision = commit(guest)
  expect(await plan(opts.projection.sourceBase)).toEqual({ state: 'ahead', revision })
  const file = 'web/preview/new.ts'
  for (const dir of [sourcePath, checkout]) put(dir, file, 'other')
  put(checkout, publicFile, 'original')
  const upstream = commit(source)
  commit(guest, `Sync shared Review website and tests from ${upstream}`)
  put(checkout, publicFile, 'next guest change')
  revision = commit(guest)
  expect(await plan(upstream)).toEqual({ state: 'ahead', revision })
  expect(push).not.toHaveBeenCalled()
  put(checkout, 'web/package.json', 'not allowed')
  revision = commit(guest)
  expect(await plan(upstream)).toEqual({ state: 'protected', revision })
})

it.each(['full', 'filtered'])(
  'verifies the hub build against the %s candidate, even if a guest skipped the CLI',
  async (kind) => {
    const data = kind === 'full' ? fullFixture() : fixture()
    const { opts, checkout, guest, commit, push } = data
    rmSync(join(checkout, 'web/preview/verify.mjs'))
    const revision = commit(guest)
    await expect(
      publishReviewSource({
        ...opts,
        project: 'site',
        actor: 'editor',
        projection: kind === 'full' ? undefined : opts.projection,
        upstream: opts.projection.sourceBase,
        revision,
        dryRun: false,
      }),
    ).rejects.toThrow('missing its preview build')
    expect(push).not.toHaveBeenCalled()
    expect(fleet.accepted).toEqual([])
  },
)

it('checks required build scripts even when the accepted full guest matches the published tip', async () => {
  const { publish, guest, upstreamEdit, sourcePath, push } = fullFixture()
  const invalid = upstreamEdit('web/package.json', '{"scripts":{}}')
  guest(['fetch', '-q', sourcePath, invalid])
  guest(['merge', '--ff-only', 'FETCH_HEAD'])
  await expect(publish(invalid, invalid)).rejects.toThrow('missing its preview build')
  expect(push).not.toHaveBeenCalled()
})

it('accepts SSH origins, preserves multiple linear commits and does not transfer another project’s source', async () => {
  const { publish, guest, edit, publicFile, opts, sourceBase, push } = fullFixture()
  guest(['remote', 'set-url', 'origin', `git@github.com:${opts.source}.git`])
  edit(publicFile, 'part one')
  const second = edit(publicFile, 'part two')
  expect((await publish(second, sourceBase, true)).revision).toBe(second)
  guest(['remote', 'set-url', 'origin', 'git@github.com:elsewhere/repo.git'])
  await expect(publish(second)).rejects.toThrow()
  expect(push).toHaveBeenCalledOnce()
})

it('uses the registered, canonical Review checkout only when the optional separate checkout is absent', async () => {
  const { guest, checkout, opts, sourceBase } = fullFixture()
  guest(['remote', 'set-url', 'origin', `ssh://git@github.com/${opts.source}.git`])
  const home = dirname(checkout)
  const link = join(home, 'alias')
  symlinkSync(checkout, link)
  const bin = join(home, '.local/bin')
  mkdirSync(bin, { recursive: true })
  writeFileSync(
    join(bin, 'st'),
    `#!/bin/sh
test "$*" = 'projects show site' || exit 1
echo '${JSON.stringify({ root_path: link })}'
`,
    { mode: 0o700 },
  )
  const config = join(home, '.config/aico')
  mkdirSync(config, { recursive: true })
  const set = (path?: string) =>
    writeFileSync(
      join(config, 'delivery.json'),
      JSON.stringify({
        projects: { site: { actor: 'editor', reviewHub: { source: opts.source, checkout: path } } },
      }),
    )
  const run = async ([cmd, ...args]: string[]) =>
    execFileSync(cmd, args, {
      env: { HOME: home, PATH: '/usr/bin:/bin' },
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'pipe'],
    })
  const read = () => fullCheckout('site', 'editor', opts.source, run)
  for (const path of [undefined, link]) {
    set(path)
    expect(await read()).toMatchObject({ checkout, revision: sourceBase })
  }
  set('relative')
  await expect(read()).rejects.toThrow()
})

it('allows already-published full guest checks without inventing a source policy for another project', async () => {
  const { guest, sourceBase, edit, publicFile, opts, push } = fullFixture()
  const source = 'org/another-app'
  guest(['remote', 'set-url', 'origin', `https://github.com/${source}.git`])
  const publish = (revision: string) =>
    publishReviewSource({
      ...opts,
      source,
      actor: 'editor',
      project: 'site',
      projection: undefined,
      revision,
      upstream: sourceBase,
      dryRun: true,
    })
  expect((await publish(sourceBase)).revision).toBe(sourceBase)
  await expect(publish(edit(publicFile, 'new'))).rejects.toThrow('No approved Review source paths')
  expect(push).not.toHaveBeenCalled()
})

it.each([
  ['held', ReviewBusy],
  ['failed', ReviewCheckFailed],
  ['disconnected', ReviewUnavailable],
  ['denied', ReviewDenied],
] as const)(
  'distinguishes %s in a full guest acceptance from a permission failure',
  async (kind, Failure) => {
    const { publish, edit, publicFile, push } = fullFixture()
    const revision = edit(
      kind === 'denied' ? '.github/workflows/changed.yml' : publicFile,
      'new change',
    )
    fleet.fail = kind === 'failed'
    fleet.busy = kind === 'held'
    fleet.disconnected = kind === 'disconnected'
    await expect(publish(revision)).rejects.toBeInstanceOf(Failure)
    expect(push).not.toHaveBeenCalled()
  },
)

it('rejects a nonlinear full guest history as a conflict without sending either branch', async () => {
  const { publish, edit, publicFile, push, guest } = fullFixture()
  guest(['switch', '-qc', 'other'])
  edit('web/preview/other.ts', 'side edit')
  guest(['switch', '-q', 'preview/review'])
  edit(publicFile, 'first parent')
  guest(['merge', '--no-edit', 'other'])
  const revision = guest(['rev-parse', 'HEAD']).trim()
  const conflict = publish(revision)
  await expect(conflict).rejects.toBeInstanceOf(ReviewTipChanged)
  await expect(conflict).rejects.toThrow('rebase')
  expect(push).not.toHaveBeenCalled()
  expect(guest(['rev-parse', 'HEAD']).trim()).toBe(revision)
})

it('reports a directory/file collision as a conflict before any guest test or publication', async () => {
  const { publish, edit, upstreamEdit, push } = fullFixture()
  const p = 'web/preview/old.ts'
  const revision = edit(p, 'guest')
  const upstream = upstreamEdit(p + '/child.ts', 'remote')
  await expect(publish(revision, upstream)).rejects.toBeInstanceOf(ReviewTipChanged)
  expect(push).not.toHaveBeenCalled()
  expect(fleet.accepted).toEqual([])
})

it('includes only guest commits whose paths were submitted in the combined projection', async () => {
  const { opts, guest, put, publicFile, checkout, localFile, commit } = fixture()
  put(checkout, publicFile, 'guest first')
  const first = commit(guest)
  put(checkout, localFile, 'private setting')
  commit(guest)
  put(checkout, publicFile, 'guest final')
  const revision = commit(guest)
  const result = await publishReviewSource({
    ...opts,
    upstream: opts.projection.sourceBase,
    revision,
    dryRun: true,
  })
  expect(result.includedRevisions).toEqual([revision, first])
})

it('associates every approved full guest commit with the exact accepted tip', async () => {
  const { publish, edit, publicFile } = fullFixture()
  const first = edit(publicFile, 'first')
  const revision = edit(publicFile, 'second')
  expect((await publish(revision)).includedRevisions).toEqual([first, revision])
})

it.each([false, true])(
  'combines filtered tasks against their own approved lineage after another import (conflict %s)',
  async (conflict) => {
    const { opts, guest, checkout, publicFile, put, commit, push, candidate } = fixture()
    guest(['branch', 'task/sibling'])
    put(checkout, publicFile, 'merged on Review')
    const first = commit(guest)
    const imported = await publishReviewSource({
      ...opts,
      revision: first,
      upstream: opts.projection.sourceBase,
      dryRun: false,
    })
    guest(['switch', '-q', 'task/sibling'])
    const sibling = 'web/preview/sibling.ts'
    put(checkout, conflict ? publicFile : sibling, 'new task')
    const revision = commit(guest)
    const run = prepareReviewTask(
      { ...opts, project: 'site', actor: 'editor', upstream: imported.revision, revision },
      'task/sibling',
      { git: candidate, push },
    )
    if (conflict) await expect(run).rejects.toBeInstanceOf(ReviewTipChanged)
    else {
      const result = await run
      expect(candidate(['show', result.revision + ':' + publicFile])).toBe('merged on Review')
      expect(candidate(['show', result.revision + ':' + sibling])).toBe('new task')
      expect(guest(['show', result.checkedRevision + ':' + publicFile])).toBe('merged on Review')
      expect(guest(['rev-parse', 'HEAD']).trim()).toBe(revision)
    }
    expect(push).toHaveBeenCalledOnce()
    expect(candidate(['rev-parse', 'preview/review']).trim()).toBe(imported.revision)
  },
)

it('classifies a sync subject naming an unrelated source revision as a conflict', async () => {
  const { opts, guest, source, checkout, sourcePath, put, commit, candidate, push, publicFile } =
    fixture()
  const added = 'web/preview/older.ts'
  for (const root of [checkout, sourcePath]) put(root, added, 'older')
  commit(source)
  commit(guest, 'Sync shared Review website and tests from ' + '1'.repeat(40))
  put(sourcePath, added, 'updated')
  const upstream = commit(source)
  candidate(['fetch', '-q', sourcePath, 'refs/heads/preview/review:refs/heads/preview/review'])
  put(checkout, publicFile, 'separate')
  const revision = commit(guest)
  await expect(
    publishReviewSource({ ...opts, revision, upstream, dryRun: false }),
  ).rejects.toBeInstanceOf(ReviewTipChanged)
  expect(push).not.toHaveBeenCalled()
})

it('preserves existing symlinks and submodules in a full checkout but will not edit them', async () => {
  const {
    sourcePath,
    source,
    guest,
    checkout,
    publicFile,
    edit,
    upstreamEdit,
    publish,
    push,
    sourceBase,
  } = fullFixture()
  const path = 'web/preview/link.ts'
  symlinkSync('app/page.tsx', join(sourcePath, path))
  source(['update-index', '--add', '--cacheinfo', '160000,' + sourceBase + ',vendor/example'])
  source(['add', path])
  source(['commit', '-qm', 'existing symlink and gitlink'])
  const upstream = upstreamEdit('private/file', 'unrelated')
  guest(['fetch', '-q', sourcePath, upstream])
  guest(['reset', '--hard', upstream])
  const revision = edit(publicFile, 'permitted')
  await expect(publish(revision, upstream, true)).resolves.toMatchObject({ revision })
  rmSync(join(checkout, path))
  await expect(publish(edit(path, 'changed mode'), upstream, true)).rejects.toBeInstanceOf(
    ReviewDenied,
  )
  expect(push).toHaveBeenCalledOnce()
})

it('uses the newest shared import on a filtered task rather than the initial projection or a sibling', async () => {
  const { opts, guest, checkout, publicFile, put, commit, push, candidate } = fixture()
  const submit = async (upstream: string) =>
    publishReviewSource({ ...opts, revision: commit(guest), upstream, dryRun: false })
  put(checkout, publicFile, 'first shared change')
  const first = await submit(opts.projection.sourceBase)
  guest(['branch', 'task/parallel'])
  const other = 'web/preview/another.ts'
  put(checkout, other, 'second shared change')
  const second = await submit(first.revision)
  guest(['switch', '-q', 'task/parallel'])
  put(checkout, publicFile, 'task edit over first shared change')
  const revision = commit(guest)
  const result = await prepareReviewTask(
    { ...opts, project: 'site', actor: 'editor', upstream: second.revision, revision },
    'task/parallel',
    { git: candidate, push },
  )
  expect(candidate(['show', result.revision + ':' + publicFile])).toBe(
    'task edit over first shared change',
  )
  expect(candidate(['show', result.revision + ':' + other])).toBe('second shared change')
  expect(guest(['show', result.checkedRevision + ':' + other])).toBe('second shared change')
  expect(push).toHaveBeenCalledTimes(2)
})
