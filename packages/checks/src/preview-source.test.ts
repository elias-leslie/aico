import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, expect, it, onTestFinished, vi } from 'vitest'
import {
  ReviewCheckFailed,
  ReviewDenied,
  type ReviewSourceRepo,
  ReviewTipChanged,
  withReviewRepo,
} from './deploy-source'
import * as vcs from './git'
import { recordLocalCheck } from './local-check'
import { checkedTaskPreview, previewTaskBranch, publishPreviewSource } from './preview-source'
import { onGuest } from './review-source-guest'

vi.mock('./review-source-guest', async (load) => ({
  ...(await load<typeof import('./review-source-guest')>()),
  onGuest: vi.fn(),
}))
afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
})

const actor = 'demo'
const source = 'SeeYouSundayOrg/seeyousunday'
const personal = 'preview/demo'
const branch = 'tasks/design'
const page = 'web/preview/app/page.tsx'
const other = 'web/preview/app/other.tsx'
const hidden = 'private/notes.txt'
const oldTask = 'web/preview/app/prior.tsx'
const ref = 'refs/heads/' + personal
const review = 'refs/heads/preview/review'
const env = {
  PATH: process.env.PATH,
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 'Preview',
  GIT_AUTHOR_EMAIL: 'test@example.org',
  GIT_COMMITTER_NAME: 'Preview',
  GIT_COMMITTER_EMAIL: 'test@example.org',
}
function put(root: string, path: string, text: string) {
  mkdirSync(dirname(join(root, path)), { recursive: true })
  writeFileSync(join(root, path), text)
}
function read(root: string) {
  return (...args: string[]) => vcs.git(root, args, undefined, env).trim()
}
function commit(root: string, path: string, text: string) {
  const run = read(root)
  put(root, path, text)
  run('add', '--all')
  run('commit', '-qm', 'Task')
  return run('rev-parse', 'HEAD')
}
function fixture(filtered = false) {
  const dir = mkdtempSync(join(tmpdir(), 'aico-personal-'))
  vi.stubEnv('AICO_DATA_DIR', join(dir, 'data'))
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
  const root = join(dir, 'hub')
  const registered = join(dir, 'guest')
  const work = join(dir, 'work tree')
  const bare = join(dir, 'bare')
  const init = (path: string) => {
    mkdirSync(path)
    read(path)('init', '-q', '--template=', '-b', 'preview/review')
    put(
      path,
      'web/package.json',
      JSON.stringify({
        scripts: {
          'build:preview': 'build',
          'verify:preview': 'verify',
          'build:personal-preview': 'build',
          'verify:personal-preview': 'verify',
        },
      }),
    )
    for (const file of [
      'web/pnpm-lock.yaml',
      'web/preview/app/layout.tsx',
      'web/preview/verify.mjs',
      'web/preview/service/private-preview-worker.ts',
      'web/preview/service/personalPreview.ts',
      'web/tests/preview.test.mjs',
    ])
      put(path, file, 'build')
    if (path === root) put(path, hidden, 'private')
    return commit(path, page, 'original')
  }
  const hub = read(root)
  const sourceBase = init(root)
  const guest = read(registered)
  if (!filtered) read(dir)('clone', '-q', root, registered)
  const guestBase = filtered ? init(registered) : sourceBase
  const origin = 'https://github.com/' + source + '.git'
  guest('remote', ...(filtered ? ['add'] : ['set-url']), 'origin', origin)
  guest('worktree', 'add', '-q', '-b', branch, work)
  const revision = commit(work, page, 'design')
  put(registered, 'unfinished', 'local changes to keep')
  hub('switch', '-qc', personal)
  const upstream = commit(root, oldTask, 'unrelated')
  hub('switch', '-q', 'preview/review')
  hub('branch', 'release/public')
  hub('branch', 'preview/other')
  read(dir)('clone', '-q', '--bare', root, bare)
  const repo: ReviewSourceRepo['git'] = (args, input) => vcs.git(bare, args, input, env)
  const push = vi.fn((next: string, old: string, dry: boolean) => {
    if (!dry) repo(['update-ref', ref, next, old])
  })
  const accepted: string[] = []
  vi.mocked(onGuest).mockImplementation(async (_root, _peer, args, input) => {
    if (args[0] === '/usr/bin/python3') return Buffer.from(registered)
    if (args.includes('review-check')) {
      expect(args.at(-2)).toBe(work)
      const id = args.at(-1)!
      expect(read(work)('rev-parse', id + '^{commit}')).toBe(id)
      accepted.push(id)
      return Buffer.from('passed')
    }
    if (args.includes('review-combine')) return execFileSync(args[0], args.slice(1), { env, input })
    const git = args.indexOf('/usr/bin/git')
    if (git < 0) throw new Error('Unrecognized guest call')
    const command = args.slice(git + 1)
    if (command.includes('fetch')) command[command.length - 2] = root
    return execFileSync('/usr/bin/git', command, { input, env, stdio: ['pipe', 'pipe', 'pipe'] })
  })
  const options = {
    project: 'seeyousunday',
    root,
    source,
    actor,
    peer: 'collab-demo',
    target: { branch: personal, worker: 'demo', hostname: 'demo.example.org' },
    projection: filtered ? { checkout: registered, guestBase, sourceBase } : undefined,
    branch,
    revision,
    upstream,
    reviewRevision: sourceBase,
    dryRun: false,
    recheck: vi.fn(),
    withSourceRepo: <T>(use: (repo: ReviewSourceRepo) => Promise<T>) => use({ git: repo, push }),
  }
  const advance = (path: string) => {
    const next = commit(root, path, 'shared update')
    repo(['fetch', '-q', root, review + ':' + review])
    return next
  }
  return { options, root, guest, work, repo, accepted, push, advance }
}

it('rejects the older Review build before publishing even when the task passed acceptance', async () => {
  const { options, advance, push } = fixture()
  const reviewRevision = advance('web/package.json')
  await expect(publishPreviewSource({ ...options, reviewRevision })).rejects.toThrow(
    ReviewCheckFailed,
  )
  expect(push).not.toHaveBeenCalled()
})
it('accepts ordinary task names and excludes protected, delivery and malformed refs', () => {
  for (const name of ['copy', 'task/hero-v2', 'hunt/design', 'bugfix.2'])
    expect(previewTaskBranch(name)).toBe(true)
  for (const name of [
    '',
    'HEAD',
    'main',
    'production',
    'release/public',
    'preview/review',
    'preview/demo',
    'refs/heads/topic',
    'task..old',
    'task//old',
    'name.lock',
    'task/@{1}',
    '--help',
    'task:other',
    'task\nnext',
    'task/.hidden',
  ])
    expect(previewTaskBranch(name)).toBe(false)
})

for (const filtered of [false, true]) {
  const kind = filtered ? 'filtered' : 'full'
  it(`uses only the checked ${kind} task and latest Review files, without moving another ref or checkout`, async () => {
    const { options, guest, work, repo, accepted, push, advance } = fixture(filtered)
    const reviewRevision = advance(other)
    const result = await publishPreviewSource({ ...options, reviewRevision })
    expect(push).toHaveBeenCalledExactlyOnceWith(result.revision, options.upstream, false)
    expect(repo(['rev-parse', ref]).trim()).toBe(result.revision)
    expect(repo(['rev-parse', ref + '^']).trim()).toBe(options.upstream)
    expect(repo(['show', ref + ':' + page])).toBe('design')
    expect(repo(['show', ref + ':' + other])).toBe('shared update')
    expect(repo(['show', ref + ':' + hidden])).toBe('private')
    expect(repo(['ls-tree', ref, '--', oldTask])).toBe('')
    expect(repo(['rev-parse', review]).trim()).toBe(reviewRevision)
    for (const name of ['release/public', 'preview/other'])
      expect(repo(['rev-parse', name]).trim()).toBe(options.reviewRevision)
    expect(accepted).toEqual([result.checkedRevision])
    expect(read(work)('show', result.checkedRevision + ':' + other)).toBe('shared update')
    if (filtered) expect(read(work)('ls-tree', result.checkedRevision!, '--', hidden)).toBe('')
    expect(read(work)('rev-parse', 'HEAD')).toBe(options.revision)
    expect(guest('status', '--porcelain')).toBe('?? unfinished')
    expect(guest('branch', '--show-current')).toBe('preview/review')
  })
  it(`blocks conflicting, private or dirty ${kind} task changes`, async () => {
    const { options, work, push, advance } = fixture(filtered)
    const reviewRevision = advance(page)
    await expect(publishPreviewSource({ ...options, reviewRevision })).rejects.toBeInstanceOf(
      ReviewTipChanged,
    )
    const revision = commit(work, hidden, 'overwrite')
    await expect(publishPreviewSource({ ...options, revision })).rejects.toBeInstanceOf(
      ReviewDenied,
    )
    put(work, page, 'dirty')
    await expect(publishPreviewSource({ ...options, revision })).rejects.toBeInstanceOf(
      ReviewTipChanged,
    )
    expect(push).not.toHaveBeenCalled()
  })
  it(`rechecks the selected ${kind} worktree before sending and leaves rehearsals untouched`, async () => {
    const { options, work, push, repo } = fixture(filtered)
    const dry = await publishPreviewSource({ ...options, dryRun: true })
    expect(push).toHaveBeenCalledExactlyOnceWith(dry.revision, options.upstream, true)
    expect(repo(['rev-parse', ref]).trim()).toBe(options.upstream)
    const submit = vi.fn(async (_result: unknown, send: () => Promise<void>) => {
      commit(work, page, 'another edit')
      await send()
    })
    await expect(publishPreviewSource({ ...options, submit })).rejects.toBeInstanceOf(
      ReviewTipChanged,
    )
    expect(submit).toHaveBeenCalledOnce()
    expect(push).toHaveBeenCalledOnce()
  })
}

it('rejects a substituted actor, target, task, revision, or unapproved workflow', async () => {
  const { options, advance, push } = fixture()
  for (const name of ['preview/review', 'preview/other', 'release/public'])
    await expect(
      publishPreviewSource({ ...options, target: { ...options.target, branch: name } }),
    ).rejects.toBeInstanceOf(ReviewDenied)
  await expect(publishPreviewSource({ ...options, actor: 'review' })).rejects.toBeInstanceOf(
    ReviewDenied,
  )
  await expect(publishPreviewSource({ ...options, branch: 'someone/else' })).rejects.toBeInstanceOf(
    ReviewTipChanged,
  )
  await expect(
    publishPreviewSource({ ...options, revision: options.reviewRevision }),
  ).rejects.toBeInstanceOf(ReviewTipChanged)
  const reviewRevision = advance('.github/workflows/example.yml')
  await expect(publishPreviewSource({ ...options, reviewRevision })).rejects.toBeInstanceOf(
    ReviewCheckFailed,
  )
  expect(push).not.toHaveBeenCalled()
})

it('requires exact CLI acceptance, canonical origin and a clean task checkout', () => {
  const { options, work } = fixture()
  const check = () => checkedTaskPreview(work, source, actor)
  expect(check).toThrow(/acceptance/)
  recordLocalCheck(work, options.revision, { lane: 'acceptance', passed: true, results: [], ms: 1 })
  expect(check()).toEqual({ branch, revision: options.revision })
  expect(() => checkedTaskPreview(work, 'foreign/repo', actor)).toThrow(/repository/)
  put(work, page, 'dirty')
  expect(check).toThrow(/changes/)
})

it('prepares a first owner preview without a guest, rooted at the verified Review tip', async () => {
  const { options, work, repo, push } = fixture()
  recordLocalCheck(work, options.revision, { lane: 'acceptance', passed: true, results: [], ms: 1 })
  repo(['fetch', '-q', work, 'refs/heads/' + branch])
  repo(['update-ref', '-d', ref, options.upstream])
  const result = await publishPreviewSource({
    ...options,
    root: work,
    peer: undefined,
    upstream: '',
  })
  expect(push).toHaveBeenCalledExactlyOnceWith(result.revision, '', false)
  expect(repo(['rev-parse', ref + '^']).trim()).toBe(options.reviewRevision)
  expect(repo(['rev-parse', ref + '^{tree}']).trim()).toBe(
    repo(['rev-parse', options.revision + '^{tree}']).trim(),
  )
  expect(repo(['rev-parse', review]).trim()).toBe(options.reviewRevision)
})

it('checks both remote tips and leases only the selected personal ref, including first creation', async () => {
  const { root, options } = fixture()
  const { reviewRevision, revision } = options
  vi.stubEnv('HOME', root)
  const original = vcs.git
  let latest = reviewRevision
  let prior = ''
  let fetchHead = ''
  let prepared = ''
  const pushes: string[][] = []
  vi.spyOn(vcs, 'git').mockImplementation((cwd, args, input, environment) => {
    if (args[0] === 'ls-remote') {
      if (args.at(-1) === ref) return prior + '\t' + ref + '\n'
      expect(args.slice(-2)).toEqual([ref, review])
      return latest + '\t' + review + '\n' + (prior ? prior + '\t' + ref + '\n' : '')
    }
    if (args[0] === 'fetch') {
      fetchHead = args.at(-1) === ref ? prior : latest
      return ''
    }
    if (args.includes('FETCH_HEAD')) return fetchHead
    if (args[0] === 'config' && args[1] === '--get') return 'Fixture'
    if (args[0] === 'push') {
      pushes.push(args)
      prior = prepared
      return ''
    }
    return original(cwd, args, input, environment)
  })
  const stage = (before: string, change?: () => void) =>
    withReviewRepo(
      root,
      source,
      join(root, 'unused-fixture'),
      before,
      false,
      vi.fn(),
      async (repo) => {
        prepared = repo
          .git([
            'commit-tree',
            reviewRevision + '^{tree}',
            '-p',
            before || reviewRevision,
            '-m',
            'personal',
          ])
          .trim()
        change?.()
        await repo.push(prepared, before, false)
      },
      { actor, reviewRevision },
    )
  for (const before of ['', options.upstream]) {
    prior = before
    await stage(before)
    expect(pushes.at(-1)?.at(-1)).toBe(prepared + ':' + ref)
    expect(pushes.at(-1)).toContain('--force-with-lease=' + ref + ':' + before)
  }
  prior = options.upstream
  await expect(
    stage(prior, () => {
      prior = revision
    }),
  ).rejects.toBeInstanceOf(ReviewTipChanged)
  prior = options.upstream
  await expect(
    stage(prior, () => {
      latest = revision
    }),
  ).rejects.toBeInstanceOf(ReviewTipChanged)
  expect(pushes).toHaveLength(2)
})

it('does not stack an earlier personal preview hidden underneath a new task branch', async () => {
  const { root, work, options, push } = fixture()
  const branch = 'dev/other'
  read(work)('fetch', '-q', root, ref)
  read(work)('switch', '-qc', branch, 'FETCH_HEAD')
  const revision = commit(work, page, 'one new change')
  await expect(publishPreviewSource({ ...options, branch, revision })).rejects.toThrow(
    /Base this task on Review/,
  )
  expect(push).not.toHaveBeenCalled()
})

it('only a personal destination can be created without a prior tip', async () => {
  const use = vi.fn()
  for (const target of ['preview/review', 'release/public'] as const) {
    await expect(
      withReviewRepo('', source, '', '', true, vi.fn(), use, target),
    ).rejects.toBeInstanceOf(ReviewTipChanged)
  }
  expect(use).not.toHaveBeenCalled()
})
