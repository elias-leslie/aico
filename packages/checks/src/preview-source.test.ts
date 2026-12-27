import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, expect, it, onTestFinished, vi } from 'vitest'
import { type DispatchExecutor, deployCli } from './deploy'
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

const scan = vi.hoisted(() => vi.fn())
vi.mock('node:child_process', async (load) => {
  const real = await load<typeof import('node:child_process')>()
  return {
    ...real,
    spawnSync: (command: string, args: string[], options: object) =>
      command.endsWith('/publication-pre-push')
        ? scan(options)
        : real.spawnSync(command, args, options),
  }
})
vi.mock('./review-source-guest', async (load) => ({
  ...(await load<typeof import('./review-source-guest')>()),
  onGuest: vi.fn(),
}))
afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  scan.mockReset()
  vi.unstubAllEnvs()
})

const actor = 'hunt'
const source = 'SeeYouSundayOrg/seeyousunday'
const personal = 'preview/' + actor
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
function fixture(filtered = false, withPlan = false) {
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
  if (withPlan) put(work, taskPlan, JSON.stringify(plan))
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

const planRoot = 'web/preview/service/development/'
const taskPlan = planRoot + actor + '/data.json'
const statement = { sql: 'INSERT INTO dev_notes (id) VALUES (?)', params: ['omit'] }
const plan = { id: 'stage-notes', database: 'DB', statements: [statement] }
it('binds schema and data receipts to the normalized checked private task without disclosing statements', async () => {
  const { options, work } = fixture(true)
  const schema = {
    ...plan,
    id: 'add-notes',
    statements: [{ sql: 'CREATE TABLE IF NOT EXISTS dev_notes (id TEXT)', params: [] }],
  }
  const schemaFile = planRoot + actor + '/schema.json'
  put(work, schemaFile, JSON.stringify(schema))
  const revision = commit(
    work,
    taskPlan,
    JSON.stringify(
      {
        statements: [{ params: statement.params, sql: statement.sql }],
        database: 'DB',
        id: plan.id,
      },
      null,
      2,
    ),
  )
  const { pendingChanges } = await publishPreviewSource({ ...options, revision, dryRun: true })
  expect(pendingChanges).toEqual([
    {
      file: schemaFile,
      kind: 'schema',
      database: 'DB',
      change: schema.id,
      rows: 0,
      digest: createHash('sha256').update(JSON.stringify(schema)).digest('hex'),
    },
    {
      file: taskPlan,
      kind: 'data',
      database: 'DB',
      change: plan.id,
      rows: 1,
      digest: createHash('sha256').update(JSON.stringify(plan)).digest('hex'),
    },
  ])
})

it.each([
  [planRoot + 'other/data.json', JSON.stringify(plan)],
  [taskPlan, JSON.stringify({ ...plan, database: 'NATIONAL' })],
  [taskPlan, 'not-a-plan'],
])('refuses foreign, national or malformed private plans before push %#', async (file, content) => {
  const { options, work, push } = fixture(true)
  const revision = commit(work, file, content)
  await expect(publishPreviewSource({ ...options, revision })).rejects.toThrow(ReviewCheckFailed)
  expect(push).not.toHaveBeenCalled()
})

it('does not inherit database instructions from shared Review', async () => {
  const { options, push, advance } = fixture()
  const reviewRevision = advance(taskPlan)
  await expect(publishPreviewSource({ ...options, reviewRevision })).rejects.toThrow(/inherited/)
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
    expect(dry.treeSha).toBe(repo(['rev-parse', dry.revision + '^{tree}']).trim())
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

function sourceFixture(withPlan = false) {
  const { options, work, root } = fixture(false, withPlan)
  const { revision, reviewRevision } = options
  recordLocalCheck(work, revision, { lane: 'acceptance', passed: true, results: [], ms: 1 })
  vi.stubEnv('HOME', root)
  const file = join(dirname(root), 'fixture')
  writeFileSync(file, 'fixture', { mode: 0o600 })
  const executor: DispatchExecutor = {
    source,
    repository: 'example/private',
    login: 'owner',
    ref: 'main',
    workflow: 'deploy.yml',
    development: { workflow: 'development.yml' },
    githubTokenFile: file,
    sourceTokenFile: file,
    reviewPeers: { 'collab-demo': actor },
    targets: Object.fromEntries(
      ['owner', actor, 'review'].map((key) => [
        key,
        { branch: 'preview/' + key, hostname: key + '.example.org', worker: key },
      ]),
    ),
  }
  const state = { shared: reviewRevision, personal: '', login: executor.login, default: 'main' }
  const network = vi.fn(async (path: string, init: RequestInit) => {
    expect(init.method).toBe('GET')
    const url = new URL(path).pathname
    if (url === '/user') return Response.json({ login: state.login })
    if (url === '/repos/' + source || url === '/repos/' + executor.repository)
      return Response.json({
        full_name: url.slice(7),
        private: true,
        archived: false,
        default_branch: url.endsWith(source) ? state.default : 'main',
      })
    if (url === '/repos/' + source + '/git/ref/heads/preview/review')
      return Response.json({ ref: review, object: { type: 'commit', sha: state.shared } })
    throw new Error('Unexpected request')
  })
  vi.stubGlobal('fetch', network)
  const original = vcs.git
  const pushes: string[][] = []
  scan.mockReturnValue({ status: 0 })
  vi.spyOn(vcs, 'git').mockImplementation((cwd, args, input, environment) => {
    if (args[0] === 'ls-remote')
      return [
        args.includes(review) && state.shared + '\t' + review,
        args.includes(ref) && state.personal && state.personal + '\t' + ref,
      ]
        .filter(Boolean)
        .join('\n')
    if (args[0] === 'fetch') return ''
    if (args.includes('FETCH_HEAD')) return state.shared
    if (args[0] === 'config' && args[1] === '--get') return 'Fixture'
    if (args[0] === 'push') {
      pushes.push(args)
      if (args.at(-1) === revision + ':' + review) state.shared = revision
      else if (args.at(-1) === revision + ':' + ref) state.personal = revision
      else throw new Error('Unexpected push')
      return ''
    }
    return original(cwd, args, input, environment)
  })
  const ctx = {
    executor,
    root: work,
    actor: 'owner',
    project: options.project,
    registeredRoot: root,
    recheck: vi.fn(),
    out: vi.fn(),
    err: vi.fn(),
  }
  const run = (target: string, ...args: string[]) =>
    deployCli(['source', '--target', target, ...args], ctx)
  return { run, ctx, executor, work, state, pushes, network, revision, reviewRevision }
}

it('keeps personal plans on their own task even for the owner source-only setup', async () => {
  const { run, ctx, pushes } = sourceFixture(true)
  expect(await run('review', '--dry-run')).toBe(1)
  expect(ctx.err).toHaveBeenLastCalledWith(expect.stringContaining('Personal database plans'))
  expect(pushes).toEqual([])
})

it('allows the same plan on a full personal task', async () => {
  const { options } = fixture(false, true)
  const result = await publishPreviewSource({ ...options, dryRun: true })
  expect(result.pendingChanges).toMatchObject([{ file: taskPlan, change: plan.id }])
})

it('prepares only checked source for shared Review and an absent personal ref without a deployment', async () => {
  const { run, ctx, state, pushes, network, revision, reviewRevision } = sourceFixture()
  expect(await run(actor)).toBe(1)
  expect(await run('review', '--dry-run')).toBe(0)
  expect(pushes).toEqual([])
  expect(state.shared).toBe(reviewRevision)
  expect(await run('review')).toBe(0)
  expect(state.shared).toBe(revision)
  expect(await run(actor, '--dry-run')).toBe(0)
  expect(state.personal).toBe('')
  expect(scan).toHaveBeenCalledTimes(2)
  expect(await run(actor)).toBe(0)
  expect(state.personal).toBe(revision)
  expect(JSON.parse(ctx.out.mock.calls.at(-1)?.[0])).toMatchObject({
    state: 'source_verified',
    actor: 'owner',
    target: actor,
    revision,
    deployment: 'unchanged',
  })
  expect(await run(actor)).toBe(1)
  expect(pushes).toHaveLength(2)
  expect(pushes[0]).toContain('--force-with-lease=' + review + ':' + reviewRevision)
  expect(pushes[1]).toContain('--force-with-lease=' + ref + ':')
  expect(
    network.mock.calls.every(([url, init]) => init.method === 'GET' && !url.includes('/actions/')),
  ).toBe(true)
})

it('refuses an invalid route, identity, existing trigger, changed task or failed outgoing check', async () => {
  const { run, ctx, state, pushes, executor, revision, work } = sourceFixture()
  for (const name of ['production', 'mine', 'other', 'preview/review', ''])
    expect(await run(name)).toBe(1)
  expect(await run('review', '--target', actor)).toBe(1)
  expect(await run('review', '--revision', revision)).toBe(1)
  executor.ownerLogin = 'other'
  expect(await run('review')).toBe(1)
  executor.ownerLogin = executor.login
  state.login = 'other'
  expect(await run('review')).toBe(1)
  state.login = executor.login
  executor.targets[actor].workflowSha256 = 'a'.repeat(64)
  expect(await run(actor)).toBe(1)
  delete executor.targets[actor].workflowSha256
  state.default = personal
  expect(await run(actor)).toBe(1)
  state.default = 'main'
  scan.mockReturnValueOnce({ status: 1 })
  expect(await run('review', '--dry-run')).toBe(1)
  expect(ctx.err).toHaveBeenLastCalledWith(expect.stringContaining('scan failed'))
  ctx.recheck.mockImplementationOnce(() => put(work, page, 'uncommitted'))
  expect(await run('review')).toBe(1)
  expect(ctx.err).toHaveBeenLastCalledWith(expect.stringContaining('changes'))
  expect(pushes).toEqual([])
})

it('refuses a different parent and a push workflow even with an accepted local commit', async () => {
  const { run, ctx, work, pushes } = sourceFixture()
  for (const path of [page, '.github/workflows/side-effect.yml']) {
    const sha = commit(work, path, 'change')
    recordLocalCheck(work, sha, { lane: 'acceptance', passed: true, results: [], ms: 1 })
    expect(await run('review')).toBe(1)
    expect(ctx.err).toHaveBeenLastCalledWith(
      expect.stringContaining(path === page ? 'directly' : 'workflow'),
    )
  }
  expect(pushes).toEqual([])
})
