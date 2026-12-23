import {
  type ExecFileException,
  type ExecFileOptionsWithBufferEncoding,
  execFile,
} from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { ReviewTipChanged } from './deploy'
import { git } from './git'
import { planReviewSync, publishReviewSource, type ReviewSourceRepo } from './review-source'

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
        return real.execFile('/usr/bin/git', args.slice(gitIndex + 1), options, callback)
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
  const sourcePath = join(dir, 'source')
  const checkout = join(dir, 'guest')
  const candidatePath = join(dir, 'transport')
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
  put(sourcePath, 'web/package.json', '{}')
  put(sourcePath, retained, 'reviewed test')
  put(sourcePath, privateFile, 'retained private code')
  put(sourcePath, '.github/workflows/preview.yml', 'trusted workflow')
  const sourceBase = commit(source)
  mkdirSync(checkout)
  guest(['init', '-qb', 'preview/review', '--template='])
  put(checkout, publicFile, 'original')
  put(checkout, 'web/package.json', '{}')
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

it('refuses a stale whole projection even when the guest and upstream changed different sites', async () => {
  const { opts, put, checkout, publicFile, commit, guest, sourcePath, source, candidate, push } =
    fixture()
  put(checkout, publicFile, 'guest change')
  const revision = commit(guest)
  put(sourcePath, 'web/preview/app/another.ts', 'upstream change')
  const upstream = commit(source)
  candidate(['fetch', '-q', sourcePath, 'refs/heads/preview/review:refs/heads/preview/review'])
  await expect(publishReviewSource({ ...opts, upstream, revision, dryRun: false })).rejects.toThrow(
    'different shared files',
  )
  expect(push).not.toHaveBeenCalled()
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
