import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import example from '../data/deploy/example.json' with { type: 'json' }
import config from '../data/deploy.json' with { type: 'json' }
import { collaborationCli } from './collaboration'
import {
  type DeployContext,
  type DeployExecutor,
  deployCli,
  reconcileReviewDelivery,
} from './deploy'
import { approved, authorize, staticDigest } from './deploy-executor'
import * as sourceTransport from './deploy-source'
import { DeploymentError, pushPreview, ReviewTipChanged, withReviewRepo } from './deploy-source'
import * as vcs from './git'
import { recordLocalCheck } from './local-check'
import {
  authorizeReviewBackup,
  dedicatedReviewActor,
  guestReview,
  isReviewBackup,
  reviewDelivery,
  reviewRequest,
  teamDelivery,
} from './review'
import * as dedicated from './review-source'

// Never let a fixture reach the developer's active GitHub CLI or transport.
const gh = vi.hoisted(() => vi.fn())
vi.mock('node:child_process', async (original) => {
  const real = await original<typeof import('node:child_process')>()
  return {
    ...real,
    spawnSync: (cmd: string, args: string[], options: object) =>
      cmd === 'gh' ? gh(args, options) : real.spawnSync(cmd, args, options),
  }
})

const roots: string[] = []
afterEach(() => {
  gh.mockReset()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})
const revision = '1'.repeat(40)
const version = '12345678-abcd-1234-1234-0123456789ab'
const current = '99999999-abcd-1234-1234-0123456789ab'
const digest = 'a'.repeat(64)
const record = { version, revision, sha256: digest, created: '2026-01-01T00:00:00Z' }
const prior = { ...record, version: current, revision: '2'.repeat(40) }
const targets = {
  ...example.targets,
  production: { worker: 'website', hostname: 'www.example.org', branch: 'main' },
}
const login = 'developer'
const policy = {
  ...example,
  actors: { developer: 'elias', collaborator: 'nate' },
  ownerLogin: 'owner',
  targets,
}
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'aico-delivery-'))
  roots.push(dir)
  vi.stubEnv('AICO_DATA_DIR', join(dir, '.local/state/aico'))
  const root = join(dir, 'repo')
  mkdirSync(root)
  const githubTokenFile = join(dir, 'test-token')
  writeFileSync(githubTokenFile, 'fixture-only', { mode: 0o600 })
  const out = vi.fn()
  const err = vi.fn()
  const executor: DeployExecutor = {
    githubTokenFile,
    repository: 'example/private-actions',
    source: policy.source,
    ref: 'main',
    workflow: 'deploy.yml',
    login,
    ownerLogin: policy.ownerLogin,
    targets: structuredClone(targets),
  }
  const ctx: DeployContext = { project: policy.project, actor: 'elias', root, executor, out, err }
  return { ctx, out, err, executor, root }
}
function checkout(root: string, branch = 'preview/elias', workflow?: string, reviewBuild = false) {
  const git = (...args: string[]) => vcs.git(root, args).trim()
  git('init', '-q', '-b', branch)
  git('remote', 'add', 'origin', `https://github.com/${policy.source}.git`)
  if (workflow) {
    mkdirSync(join(root, '.github/workflows'), { recursive: true })
    writeFileSync(join(root, '.github/workflows/nate-preview.yml'), workflow)
  }
  const build = config.builds.find((item) => !item.personal && item.branches.includes(branch))
  if (build && (branch !== 'preview/review' || reviewBuild)) {
    for (const file of build.paths) {
      mkdirSync(dirname(join(root, file)), { recursive: true })
      writeFileSync(join(root, file), 'test fixture')
    }
    writeFileSync(
      join(root, 'web/package.json'),
      JSON.stringify({ scripts: { 'build:preview': 'build', 'verify:preview': 'verify' } }),
    )
  }
  writeFileSync(join(root, 'file'), 'contents')
  git('add', '.')
  git('-c', 'user.name=Test', '-c', 'user.email=dev@example.org', 'commit', '-qm', 'Initial')
  const sha = git('rev-parse', 'HEAD')
  const check = (lane: 'quick' | 'acceptance') =>
    recordLocalCheck(root, sha, { lane, passed: true, results: [], ms: 1 })
  return { sha, git, check }
}
function mockHub(
  options: {
    reviewer?: string
    versions?: (typeof record)[]
    corrupt?: boolean
    stage?: boolean
    changed?: boolean
    reviewTip?: string
    duplicateReceipt?: boolean
    inspection?: Record<string, unknown>
    waiting?: boolean | 'queued'
    failure?: boolean
    lostAck?: boolean
    absent?: boolean
    ambiguous?: boolean
    transient?: 'list' | 'zip' | 'run' | 'not-visible'
    tips?: string[]
    sequence?: number
    misdirect?: boolean
  } = {},
) {
  const calls: Record<string, string>[] = []
  let artifact: Buffer = Buffer.alloc(0)
  const json = (data: unknown) => new Response(JSON.stringify(data))
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit) => {
      const path = new URL(url).pathname
      if (options.reviewTip && path === `/repos/${policy.source}/git/ref/heads/preview/review`)
        return json({
          ref: 'refs/heads/preview/review',
          object: { type: 'commit', sha: options.tips?.shift() ?? options.reviewTip },
        })
      if (path === '/user') return json({ login })
      if (path === '/repos/example/private-actions' || path === `/repos/${policy.source}`)
        return json({
          full_name: path.slice('/repos/'.length),
          private: true,
          archived: false,
          default_branch: 'main',
        })
      if (path.endsWith('/environments/production'))
        return json({
          name: 'production',
          protection_rules: [
            {
              type: 'required_reviewers',
              reviewers: [
                { type: 'User', reviewer: { login: options.reviewer ?? policy.ownerLogin } },
              ],
            },
          ],
        })
      if (path.endsWith('/dispatches')) {
        const request = JSON.parse(String(init.body))
        calls.push(request.inputs)
        const id = calls.length
        const inputs = request.inputs
        const stage = inputs.action === 'stage'
        const prod = inputs.target === 'production' && options.stage
        const evidence = {
          ...inputs,
          run: String(id),
          active: prod && !(stage && options.changed) ? current : version,
          versions: prod
            ? stage
              ? [prior, record]
              : [prior]
            : (options.versions ??
              (inputs.action === 'preview'
                ? [{ ...record, revision: inputs.revision, build: String(id) }, prior]
                : [record, prior])),
          ...options.inspection,
        }
        artifact = execFileSync(
          'python3',
          [
            '-I',
            '-c',
            'import io,sys,zipfile; b=io.BytesIO(); z=zipfile.ZipFile(b,"w"); z.writestr("evidence.json",sys.stdin.buffer.read()); z.close(); sys.stdout.buffer.write(b.getvalue())',
          ],
          { input: JSON.stringify(evidence) },
        )
        if (options.lostAck) throw new Error('Submission response lost.')
        return json({
          workflow_run_id: id,
          html_url: `https://github.com/example/private-actions/actions/runs/${id}`,
        })
      }
      if (path.endsWith('/actions/runs/' + calls.length) && options.transient === 'not-visible')
        return new Response(null, { status: 404 })
      if (path.endsWith('/artifacts') && options.transient === 'list')
        return new Response(null, { status: 429 })
      if (path.endsWith('/zip') && options.transient === 'zip')
        return new Response(null, { status: 502 })
      if (path.includes('/actions/runs/') && options.transient === 'run')
        return new Response(null, { status: 503 })
      if (path.endsWith('/artifacts'))
        return json({
          artifacts: [
            ...(options.stage ? [{ name: 'public-site' }, { name: 'public-directory' }] : []),
            ...(options.duplicateReceipt ? [{ name: 'worker-evidence' }] : []),
            {
              id: 9,
              expired: false,
              name: 'worker-evidence',
              digest:
                'sha256:' +
                (options.corrupt ? 'invalid' : createHash('sha256').update(artifact).digest('hex')),
              workflow_run: { id: calls.length },
            },
          ],
        })
      if (path.endsWith('/zip')) return new Response(Uint8Array.from(artifact))
      const request = calls.at(-1)
      if (!request && path.endsWith('/deploy.yml/runs')) return json({ workflow_runs: [] })
      if (request && (path.includes('/actions/runs/') || path.endsWith('/deploy.yml/runs'))) {
        const run = {
          id: calls.length,
          run_number: options.sequence ?? calls.length,
          display_title: [
            'aico-v1',
            request.action,
            request.project,
            request.actor,
            request.target,
            request.worker,
            request.hostname,
            request.revision,
            request.version,
          ]
            .join(' ')
            .trim(),
          actor: { login: options.misdirect ? 'someone-else' : login },
          created_at: new Date().toISOString(),
          event: 'workflow_dispatch',
          run_attempt: 1,
          head_branch: 'main',
          status: options.waiting === true ? 'in_progress' : options.waiting || 'completed',
          conclusion: options.waiting ? null : options.failure ? 'failure' : 'success',
          path: '.github/workflows/deploy.yml',
        }
        const runs = options.absent
          ? []
          : options.ambiguous
            ? [run, { ...run, id: run.id + 1, run_number: run.run_number + 1 }]
            : [run]
        return json(path.endsWith('/deploy.yml/runs') ? { workflow_runs: runs } : run)
      }
      throw new Error('unexpected network call')
    }),
  )
  return calls
}

// Exercise the installed hub policy, file lock and durable receipts. Git
// preparation and all GitHub calls are fixtures, including the lost response.
function reviewFixture(options: NonNullable<Parameters<typeof mockHub>[0]> = {}, inspect = false) {
  const { root, executor, ctx } = fixture()
  const home = dirname(root)
  const dir = join(home, '.config/aico')
  const peer = 'collab-full'
  const filtered = 'collab-filtered'
  const { project, source } = policy
  const installed = {
    ...executor,
    sourceTokenFile: executor.githubTokenFile,
    reviewPeers: { [peer]: 'nate', [filtered]: 'builder' },
    reviewMembers: { builder: 'builder@example.org' },
    ...(inspect && { reviewInspections: { builder: 'review-directory' } }),
    reviewSources: {
      [filtered]: { checkout: '/guest', guestBase: revision, sourceBase: prior.revision },
    },
  }
  mkdirSync(dir, { recursive: true })
  writeFileSync(
    join(dir, 'delivery.json'),
    JSON.stringify({ projects: { [project]: { actor: 'elias', executor: installed } } }),
    { mode: 0o600 },
  )
  options.reviewTip ??= revision
  const calls = mockHub(options)
  const recheckGuest = vi.fn(async () => {})
  const push = vi.fn(async (next: string) => {
    options.reviewTip = next
  })
  const prepare = vi.spyOn(dedicated, 'publishReviewSource').mockImplementation(async (input) => {
    const result = {
      guestRevision: input.revision,
      revision: input.revision,
      checkedRevision: input.revision,
      baseRevision: input.upstream,
      changedPaths: ['web/preview/site.ts'],
      recheckGuest,
    }
    if (input.revision !== input.upstream && !input.dryRun)
      await input.submit?.(result, () => push(input.revision))
    return result
  })
  const request = { op: 'review-preview', project, source, action: 'preview', revision } as const
  const grant = vi.fn(() => 'nate')
  const recovery = vi.fn(async () => ({
    db: { state: 'ok', receipt: 'verified', tables: 9 },
    git: { state: 'ok' },
  }))
  const submit = (oid = revision) =>
    reviewDelivery({ ...request, revision: oid }, peer, root, grant, home, recovery)
  const status = () =>
    reviewDelivery(
      { op: 'review-preview', project, source, action: 'status' },
      peer,
      root,
      grant,
      home,
    )
  const sync = () => reconcileReviewDelivery({ ...ctx, executor: installed }, () => {})
  return {
    home,
    root,
    peer,
    owner: { ...ctx, executor: installed },
    filtered,
    request,
    options,
    grant,
    prepare,
    push,
    recheckGuest,
    recovery,
    calls,
    submit,
    status,
    sync,
    team: () => teamDelivery(project, root),
  }
}

it('publishes only the checked full guest candidate, serializes Review and reconciles on sync', async () => {
  const f = reviewFixture({ waiting: true, reviewTip: prior.revision })
  const submissions = await Promise.all([f.submit(), f.submit()])
  expect(submissions).toMatchObject([
    { state: 'submitted', revision, run: { id: 1 } },
    { state: 'submitted', revision, run: { id: 1 } },
  ])
  expect(submissions.filter((item) => 'duplicate' in item)).toHaveLength(1)
  expect(f.push).toHaveBeenCalledTimes(1)
  expect(f.prepare).toHaveBeenCalledWith(
    expect.objectContaining({
      peer: f.peer,
      actor: 'nate',
      useHubPack: false,
      project: policy.project,
      projection: undefined,
      upstream: prior.revision,
      revision,
      dryRun: false,
    }),
  )
  expect(f.recheckGuest).toHaveBeenCalledTimes(2)
  expect(f.calls).toEqual([
    {
      action: 'preview',
      source: policy.source,
      actor: 'nate',
      project: policy.project,
      target: 'review',
      revision,
      version: '',
      ...targets.review,
    },
  ])
  expect(f.team()).toMatchObject([
    {
      target: 'review',
      status: 'deploying',
      revision,
      recovery: 'Database copy verified. Git recovery verified.',
    },
  ])
  expect(teamDelivery(policy.project, '/other')).toEqual([])
  expect(JSON.stringify(f.team())).not.toMatch(/tables|fixture-only|example\.org|site\.ts/i)
  await expect(f.submit('3'.repeat(40))).rejects.toThrow('current Review delivery')
  expect(f.push).toHaveBeenCalledTimes(1)
  f.options.waiting = false
  await f.sync()
  expect(f.team()).toMatchObject([{ status: 'verified', revision }])
  await expect(f.status()).resolves.toMatchObject({
    deployment: 'verified',
    delivery: { status: 'verified', revision, run: 1, active: version, digest },
  })
  await expect(f.submit()).resolves.toMatchObject({ duplicate: true, run: { id: 1 } })
  expect(f.calls).toHaveLength(1)
})

it('recovers a lost dispatch response only from one matching private workflow and artifact', async () => {
  const f = reviewFixture({ lostAck: true, misdirect: true })
  await expect(f.submit()).rejects.toThrow('unconfirmed')
  expect(f.team()[0]?.status).toBe('deploying')
  await f.sync()
  expect(f.team()[0]?.status).toBe('unverified')
  f.options.misdirect = false
  await expect(f.status()).resolves.toMatchObject({
    deployment: 'verified',
    delivery: { active: version, run: 1 },
  })
  expect(f.calls).toHaveLength(1)
})

it.each([
  [{ failure: true }, 'failed'],
  [{ corrupt: true }, 'unverified'],
  [{ duplicateReceipt: true }, 'unverified'],
  [{ inspection: { actor: 'elias' } }, 'unverified'],
  [{ inspection: { target: 'production' } }, 'unverified'],
  [{ inspection: { revision: prior.revision } }, 'unverified'],
  [{ inspection: { active: current } }, 'unverified'],
  [{ inspection: { versions: [{ ...record, build: '2' }] } }, 'unverified'],
] as const)(
  'never turns a failed or misbound workflow into a verified deployment (%j)',
  async (options, status) => {
    const f = reviewFixture({ ...options })
    await f.submit()
    await expect(f.status()).resolves.toMatchObject({ delivery: { status, run: 1 } })
    expect(f.team()[0]?.status).toBe(status)
    expect(f.calls).toHaveLength(1)
  },
)

it('does not dispatch when the upstream changes after preparation or the guest is revoked', async () => {
  const f = reviewFixture({ tips: [prior.revision, prior.revision, '3'.repeat(40)] })
  await expect(f.submit()).rejects.toThrow('Review source changed')
  expect(f.team()[0]?.status).toBe('conflict')
  f.recheckGuest.mockImplementationOnce(async () => {
    f.grant.mockReturnValue('elias')
  })
  await expect(f.submit()).rejects.toThrow('Review access changed')
  expect(f.calls).toEqual([])
})

it('uses the paired filtered revision, rechecks the live checkout, and preserves the exact rollback version', async () => {
  const f = reviewFixture()
  await f.submit()
  await f.sync()
  const next = '4'.repeat(40)
  const guest = '5'.repeat(40)
  f.options.tips = [revision, revision, next]
  f.options.reviewTip = next
  f.options.inspection = {
    active: current,
    versions: [
      { ...prior, revision: next, build: '2' },
      { ...record, build: '1' },
    ],
  }
  f.prepare.mockResolvedValueOnce({
    revision: next,
    guestRevision: guest,
    checkedRevision: guest,
    baseRevision: revision,
    recheckGuest: f.recheckGuest,
  })
  await expect(
    reviewDelivery({ ...f.request, revision: guest }, f.filtered, f.root, () => 'builder', f.home),
  ).resolves.toMatchObject({ revision: next, guestRevision: guest, run: { id: 2 } })
  expect(f.calls[1]).toMatchObject({
    actor: 'builder',
    revision: next,
    target: 'review',
    action: 'preview',
  })
  await expect(f.status()).resolves.toMatchObject({
    delivery: {
      status: 'verified',
      active: current,
      revision: next,
      guestRevision: guest,
      rollback: { version, revision },
    },
  })
  expect(f.team()[0]).toMatchObject({ status: 'verified', revision: next, guestRevision: guest })
})

it.each([{ absent: true }, { ambiguous: true }])(
  'will not resubmit an uncertain request before GitHub indexes one confirmed run (%j)',
  async (flags) => {
    const f = reviewFixture({ ...flags, lostAck: true })
    await expect(f.submit()).rejects.toThrow('unconfirmed')
    await expect(f.status()).resolves.toMatchObject({ delivery: { status: 'unverified' } })
    expect(f.calls).toHaveLength(1)
    f.options.lostAck = false
    await expect(f.submit()).rejects.toThrow('unconfirmed')
    expect(f.calls).toHaveLength(1)
    f.options.absent = false
    f.options.ambiguous = false
    if (flags.absent) {
      await f.sync()
      expect(f.team()[0].status).toBe('verified')
    }
    await expect(f.status()).resolves.toMatchObject({ delivery: { status: 'verified' } })
  },
)

it('blocks other submissions while several candidate runs are still executing and clears ambiguity once resolved', async () => {
  const f = reviewFixture({ lostAck: true, ambiguous: true, waiting: true })
  await expect(f.submit()).rejects.toThrow('unconfirmed')
  f.options.lostAck = false
  await expect(f.submit(prior.revision)).rejects.toThrow()
  expect(f.calls).toHaveLength(1)
  f.options.ambiguous = false
  f.options.waiting = false
  f.options.failure = true
  await f.sync()
  expect(f.team()[0].status).toBe('failed')
  f.options.failure = false
  await expect(f.submit()).resolves.toMatchObject({ run: { id: 2 } })
})

it('recovers an unindexed guest request after an authenticated owner inspection with a nonconsecutive sequence', async () => {
  const f = reviewFixture({ lostAck: true, absent: true })
  await expect(f.submit()).rejects.toThrow('unconfirmed')
  f.options.lostAck = false
  f.options.absent = false
  f.options.sequence = 19
  expect(await deployCli(['status', '--target', 'review'], f.owner)).toBe(1)
  expect(f.calls.at(-1)?.action).toBe('inspect')
  await expect(f.submit(prior.revision)).resolves.toMatchObject({ run: { id: 3 } })
})

it('never shows a stale site proof or deduplicates after an unverified rollback', async () => {
  const f = reviewFixture()
  await f.submit()
  await f.sync()
  expect(await deployCli(['rollback', '--target', 'review', '--version', current], f.owner)).toBe(0)
  // The fixture is still serving the original version, not the requested rollback.
  const status = await f.status()
  expect(status).toMatchObject({ deployment: 'unverified', delivery: { status: 'unverified' } })
  expect(status).not.toHaveProperty('site')
  expect(f.team().some((item) => item.status === 'verified')).toBe(false)
  await expect(f.submit()).resolves.toMatchObject({ run: { id: 4 } })
})

it('deduplicates a verified deployment from a different actor after a rejected candidate', async () => {
  const f = reviewFixture()
  await f.submit()
  await f.sync()
  f.recheckGuest.mockRejectedValueOnce(new DeploymentError('Invalid checkout'))
  await expect(f.submit(prior.revision)).rejects.toThrow()
  await expect(
    reviewDelivery(f.request, f.filtered, f.root, () => 'builder', f.home),
  ).resolves.toMatchObject({ duplicate: true, run: { id: 1 } })
  expect(f.calls).toHaveLength(1)
})

it.each(['list', 'zip', 'run'] as const)(
  'keeps a transient %s failure pending and reconciles on the existing sync',
  async (transient) => {
    const f = reviewFixture({ transient })
    await f.submit()
    await expect(f.status()).resolves.toMatchObject({ delivery: { status: 'deploying', run: 1 } })
    await expect(f.submit()).resolves.toMatchObject({ duplicate: true })
    f.options.transient = undefined
    await f.sync()
    expect(f.team()[0].status).toBe('verified')
    expect(f.calls).toHaveLength(1)
  },
)

it('records a completed mismatched run as unverified and leaves room for another submission', async () => {
  const f = reviewFixture({ misdirect: true })
  await f.submit()
  await expect(f.status()).resolves.toMatchObject({ delivery: { status: 'unverified' } })
  f.options.misdirect = false
  await expect(f.submit()).resolves.toMatchObject({ state: 'submitted', run: { id: 2 } })
  await expect(f.status()).resolves.toMatchObject({ delivery: { status: 'verified', run: 2 } })
})

it('keeps the live proof visible after a rejected edit and deduplicates the original checked guest', async () => {
  const f = reviewFixture()
  await f.submit()
  await f.sync()
  f.recheckGuest.mockRejectedValueOnce(new DeploymentError('Guest checkout changed'))
  await expect(f.submit(prior.revision)).rejects.toThrow('Guest checkout changed')
  await expect(f.status()).resolves.toMatchObject({
    deployment: 'verified',
    site: { active: version },
    delivery: { status: 'failed' },
  })
  expect(f.team().map((row) => row.status)).toEqual(['failed', 'verified'])
  await expect(f.submit()).resolves.toMatchObject({ duplicate: true, run: { id: 1 } })
  expect(f.calls).toHaveLength(1)
})

it('records exactly the owner commits included in a checked fast-forward', async () => {
  const { ctx, executor, root } = fixture()
  const { sha: base, git } = checkout(root, 'preview/review', undefined, true)
  const commits = ['one', 'two'].map((message) => {
    git(
      '-c',
      'user.name=Test',
      '-c',
      'user.email=test@example.org',
      'commit',
      '--allow-empty',
      '-qm',
      message,
    )
    return git('rev-parse', 'HEAD')
  })
  recordLocalCheck(root, commits[1], { lane: 'acceptance', passed: true, results: [], ms: 1 })
  executor.sourceTokenFile = executor.githubTokenFile
  const options = { reviewTip: base }
  mockHub(options)
  vi.spyOn(sourceTransport, 'withReviewRepo').mockImplementation(
    async (_root, _source, _file, _upstream, _dry, _check, use) =>
      use({
        git: (args) => vcs.git(root, args),
        push: (revision) => {
          options.reviewTip = revision
        },
      }),
  )
  expect(await deployCli(['preview', '--target', 'review'], ctx)).toBe(0)
  await reconcileReviewDelivery({ ...ctx, executor }, () => {})
  expect(teamDelivery(ctx.project, root)).toMatchObject([
    { status: 'verified', includedRevisions: commits },
  ])
})

it('checks an owner Review dry run without writing, inspecting or dispatching any target', async () => {
  const { ctx, root, executor, out } = fixture()
  const { sha, check } = checkout(root, 'preview/review', undefined, true)
  check('acceptance')
  executor.sourceTokenFile = executor.githubTokenFile
  const calls = mockHub({ reviewTip: sha })
  ctx.reviewRecovery = vi.fn(async () => undefined)
  expect(await deployCli(['preview', '--target', 'review', '--dry-run'], ctx)).toBe(0)
  expect(JSON.parse(out.mock.calls[0][0])).toMatchObject({
    state: 'dry_run',
    revision: sha,
    upstream: sha,
  })
  expect(ctx.reviewRecovery).not.toHaveBeenCalled()
  for (const target of ['mine', 'production'])
    expect(await deployCli(['preview', '--target', target, '--dry-run'], ctx)).toBe(1)
  expect(calls).toEqual([])
  expect(teamDelivery(ctx.project, root)).toEqual([])
})

it.each([
  ['directory', { versions: [{ ...record, build: '1' }] }],
  ['schema', { schema: digest, tables: ['accounts'] }],
  ['data', { database: 'DB', digest, change: 'adjust' }],
] as const)(
  'verifies only the requested Review %s proof without claiming site traffic',
  async (component, evidence) => {
    const f = reviewFixture({ inspection: { ...evidence, directoryWorker: 'review-directory' } })
    await reviewDelivery({ ...f.request, component }, f.filtered, f.root, () => 'builder', f.home)
    await expect(f.status()).resolves.toMatchObject({
      deployment: 'unverified',
      delivery: { status: 'verified', component, digest },
    })
    expect(f.calls).toHaveLength(1)
  },
)

it('checks the guest checkout and exact published Review tip before using the hub transport', async () => {
  const { root, executor } = fixture()
  const { sha, check } = checkout(root, 'preview/review', undefined, true)
  const home = dirname(root)
  const dir = join(home, '.config/aico')
  mkdirSync(dir, { recursive: true })
  const peer = 'collab-guest'
  const { project, source } = policy
  const installed = {
    ...executor,
    reviewPeers: { [peer]: 'nate', 'collab-owner': 'elias' },
    sourceTokenFile: executor.githubTokenFile,
  }
  writeFileSync(
    join(dir, 'delivery.json'),
    JSON.stringify({ projects: { [project]: { actor: 'elias', executor: installed } } }),
    { mode: 0o600 },
  )
  const calls = mockHub({ reviewTip: sha })
  const api = fetch
  vi.spyOn(dedicated, 'publishReviewSource').mockImplementation(async (options) => {
    if (options.revision !== sha) throw new DeploymentError('Review tip changed.')
    return { guestRevision: sha, revision: sha }
  })
  const command = (...args: string[]) =>
    guestReview(args, project, { source }, () => root, 'http://localhost')
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (!url.startsWith('http://localhost/') && !url.startsWith('http://127.0.0.1:4040/'))
      return api(url, init)
    const call = reviewRequest(JSON.parse(String(init.body)))
    if (!call || isReviewBackup(call)) throw new Error('invalid request')
    return Response.json(await reviewDelivery(call, peer, root, () => 'nate', home))
  })
  await expect(command('status', '--target', 'review')).resolves.toMatchObject({
    state: 'source_verified',
    revision: sha,
  })
  await expect(command('preview', '--target', 'review')).rejects.toThrow('acceptance')
  check('acceptance')
  const { openTasksDb, Registry } = await import('@aico/tasks')
  const dbFile = join(home, 'tasks.db')
  const db = openTasksDb(dbFile)
  new Registry(db).register({ id: project, root: join(home, 'other-checkout') })
  db.close()
  const guest = join(home, 'guest')
  mkdirSync(join(guest, '.config/aico'), { recursive: true })
  writeFileSync(
    join(guest, '.config/aico/delivery.json'),
    JSON.stringify({
      projects: { [project]: { actor: 'nate', reviewHub: { source, checkout: root } } },
    }),
    { mode: 0o600 },
  )
  vi.stubEnv('HOME', guest)
  vi.spyOn(process, 'cwd').mockReturnValue(root)
  const printed = vi.spyOn(console, 'log').mockImplementation(() => {})
  const env = { AICO_PROJECT_ID: project, AICO_TASKS_DB: dbFile, AICO_WEB_PORT: '4040' }
  const prepare = () => collaborationCli('delivery', ['prepare', '--target', 'review'], env)
  const relay = fetch
  const prepareRequest = vi.fn(async (_url: string, init: RequestInit) => {
    const request = reviewRequest(JSON.parse(String(init.body)))
    expect(request).toEqual({
      op: 'review-preview',
      action: 'prepare',
      source,
      project,
      revision: sha,
    })
    return Response.json({
      project,
      source,
      target: 'review',
      revision: sha,
      state: 'ahead',
      upstream: revision,
    })
  })
  vi.stubGlobal('fetch', prepareRequest)
  expect(await prepare()).toBe(0)
  expect(JSON.parse(printed.mock.calls.at(-1)?.[0])).toMatchObject({
    state: 'ahead',
    revision: sha,
  })
  writeFileSync(join(root, 'unsaved'), 'local edits')
  expect(await prepare()).toBe(0)
  expect(JSON.parse(printed.mock.calls.at(-1)?.[0])).toMatchObject({ state: 'busy' })
  expect(prepareRequest).toHaveBeenCalledTimes(1)
  expect(readFileSync(join(root, 'unsaved'), 'utf8')).toBe('local edits')
  rmSync(join(root, 'unsaved'))
  vi.stubGlobal('fetch', async () => {
    throw new Error('Offline.')
  })
  expect(await prepare()).toBe(0)
  expect(JSON.parse(printed.mock.calls.at(-1)?.[0])).toMatchObject({ state: 'offline' })
  vi.stubGlobal('fetch', relay)
  printed.mockClear()
  expect(
    await collaborationCli('delivery', ['preview', '--target', 'review', '--dry-run'], env),
  ).toBe(0)
  expect(JSON.parse(printed.mock.calls[0][0])).toMatchObject({
    state: 'dry_run',
    revision: sha,
  })
  const call = { op: 'review-preview', action: 'preview', source, project, revision: sha } as const
  for (const extra of [{ target: 'production' }, { actor: 'nate' }, { action: 'rollback' }])
    expect(reviewRequest({ ...call, ...extra })).toBeUndefined()
  await expect(reviewDelivery(call, 'collab-other', root, () => 'nate', home)).rejects.toThrow()
  await expect(reviewDelivery(call, peer, root, () => 'other', home)).rejects.toThrow()
  await expect(reviewDelivery(call, peer, root, () => 'elias', home)).rejects.toThrow()
  await expect(reviewDelivery(call, 'collab-owner', root, () => 'nate', home)).rejects.toThrow()
  await expect(
    reviewDelivery({ ...call, action: 'check' }, 'collab-owner', root, () => 'elias', home),
  ).resolves.toMatchObject({
    actor: 'elias',
    state: 'dry_run',
    target: 'review',
    revision: sha,
  })
  await expect(
    reviewDelivery({ ...call, revision }, peer, root, () => 'nate', home),
  ).rejects.toThrow('tip changed')
  await expect(
    reviewDelivery(
      call,
      peer,
      root,
      vi.fn().mockReturnValueOnce('nate').mockReturnValue('other'),
      home,
    ),
  ).rejects.toThrow()
  expect(calls).toEqual([])
  await expect(command('preview', '--target', 'review')).resolves.toMatchObject({
    state: 'submitted',
    revision: sha,
  })
  expect(calls).toEqual([
    {
      actor: 'nate',
      project,
      source,
      target: 'review',
      revision: sha,
      action: 'preview',
      version: '',
      ...targets.review,
    },
  ])
})

it('distinguishes an out-of-date shared Review copy from missing access on the guest', async () => {
  const { root } = fixture()
  checkout(root, 'preview/review', undefined, true).check('acceptance')
  const { project, source } = policy
  const preview = () =>
    guestReview(
      ['preview', '--target', 'review', '--dry-run'],
      project,
      { source },
      () => root,
      'http://localhost',
    )
  vi.stubGlobal('fetch', async () => new Response(null, { status: 409 }))
  await expect(preview()).rejects.toThrow('checkout or shared files changed')
  await expect(preview()).rejects.toThrow('git rebase origin/preview/review')
  vi.stubGlobal('fetch', async () => new Response(null, { status: 422 }))
  await expect(preview()).rejects.toThrow('Review checks failed')
  vi.stubGlobal('fetch', async () => new Response(null, { status: 503 }))
  await expect(preview()).rejects.toThrow('Could not confirm Review')
  vi.stubGlobal('fetch', async () => new Response(null, { status: 423 }))
  await expect(preview()).rejects.toThrow('delivery is in progress')
  vi.stubGlobal('fetch', async () => new Response(null, { status: 403 }))
  await expect(preview()).rejects.toThrow('cannot deliver Review')
})

it('sends the selected Review component from the guest for checks and deployments', async () => {
  const { root } = fixture()
  const { sha, check } = checkout(root, 'preview/review', undefined, true)
  check('acceptance')
  const { project, source } = policy
  vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
    const call = reviewRequest(JSON.parse(String(init.body)))
    if (!call || !('revision' in call) || call.action === 'prepare')
      throw new Error('invalid request')
    return Response.json({
      project,
      source,
      target: 'review',
      branch: 'preview/review',
      revision: sha,
      component: call.component,
      state: call.action === 'check' ? 'dry_run' : 'submitted',
    })
  })
  for (const component of ['directory', 'schema', 'data']) {
    for (const flags of [[], ['--dry-run']]) {
      await expect(
        guestReview(
          ['preview', '--target', 'review', '--component', component, ...flags],
          project,
          { source },
          () => root,
          'http://localhost',
        ),
      ).resolves.toMatchObject({ component, state: flags.length ? 'dry_run' : 'submitted' })
    }
  }
})

it('restricts backend and database deployments to a dedicated guest and the verified Review projection', async () => {
  const { root, executor } = fixture()
  const home = dirname(root)
  const dir = join(home, '.config/aico')
  mkdirSync(dir, { recursive: true })
  const peer = 'collab-dedicated'
  const member = 'builder@example.org'
  const { project, source } = policy
  const installed = {
    ...executor,
    sourceTokenFile: executor.githubTokenFile,
    reviewPeers: { [peer]: 'builder', 'collab-standard': 'other' },
    reviewMembers: { builder: member },
    reviewSources: {
      [peer]: { checkout: '/guest', guestBase: revision, sourceBase: prior.revision },
    },
  }
  writeFileSync(
    join(dir, 'delivery.json'),
    JSON.stringify({ projects: { [project]: { actor: 'elias', executor: installed } } }),
    { mode: 0o600 },
  )
  const calls = mockHub({ reviewTip: prior.revision })
  const projectSource = vi
    .spyOn(dedicated, 'publishReviewSource')
    .mockResolvedValue({ revision: prior.revision, guestRevision: revision })
  const base = { op: 'review-preview', project, source, revision, action: 'preview' } as const
  expect(reviewRequest({ ...base, component: 'production' })).toBeUndefined()
  expect(
    reviewRequest({ op: 'review-preview', project, source, component: 'data', action: 'status' }),
  ).toBeUndefined()
  for (const component of ['directory', 'schema', 'data'] as const) {
    const request = reviewRequest({ ...base, component })
    if (!request || isReviewBackup(request)) throw new Error('Expected Review preview.')
    await expect(
      reviewDelivery(request, 'collab-standard', root, () => 'other', home),
    ).rejects.toThrow()
    const count = calls.length
    await expect(
      reviewDelivery({ ...base, component, action: 'check' }, peer, root, () => 'builder', home),
    ).resolves.toMatchObject({
      component,
      state: 'dry_run',
      guestRevision: revision,
      revision: prior.revision,
    })
    expect(calls).toHaveLength(count)
    expect(projectSource).toHaveBeenLastCalledWith(
      expect.objectContaining({ peer, dryRun: true, upstream: prior.revision, revision }),
    )
    await expect(reviewDelivery(request, peer, root, () => 'builder', home)).resolves.toMatchObject(
      { component, state: 'submitted' },
    )
    expect(calls.at(-1)).toEqual({
      actor: 'builder',
      project,
      source,
      target: 'review',
      revision: prior.revision,
      action: component === 'directory' ? 'directory-preview' : 'directory-' + component,
      version: '',
      ...targets.review,
    })
  }
  projectSource.mockResolvedValueOnce({ revision: prior.revision, guestRevision: prior.revision })
  await expect(reviewDelivery(base, peer, root, () => 'builder', home)).rejects.toThrow(
    'verification failed',
  )
  expect(calls).toHaveLength(3)
})

it('pairs full Review directory access with the active editor and the exact guest', async () => {
  const { root, executor } = fixture()
  const home = dirname(root)
  const dir = join(home, '.config/aico')
  mkdirSync(dir, { recursive: true })
  const { project, source } = policy
  const peer = 'collab-laptop'
  const directoryWorker = 'example-directory'
  const installed = {
    ...executor,
    reviewPeers: { [peer]: 'editor', 'collab-other': 'editor' },
    reviewInspections: { editor: directoryWorker },
    sourceTokenFile: executor.githubTokenFile,
  }
  const save = (actor?: string, identity = 'team', member = true) => {
    const reviewDirectoryPeers = actor ? { [peer]: { actor, identity } } : {}
    const reviewMembers = member ? { editor: 'editor@example.org' } : {}
    const route = {
      actor: 'elias',
      executor: { ...installed, reviewDirectoryPeers, reviewMembers },
    }
    writeFileSync(join(dir, 'delivery.json'), JSON.stringify({ projects: { [project]: route } }), {
      mode: 0o600,
    })
  }
  const resolve = vi.fn(() => 'editor')
  const base = { op: 'review-preview', project, source } as const
  const backup = (host = peer) =>
    authorizeReviewBackup({ ...base, action: 'backup' }, host, root, resolve, home)
  const check = { ...base, action: 'check', revision, component: 'schema' } as const
  const calls = mockHub({ reviewTip: revision, waiting: true })
  const publish = vi.spyOn(dedicated, 'publishReviewSource')
  save('other')
  expect(() => backup()).toThrow()
  await expect(reviewDelivery(check, peer, root, resolve, home)).rejects.toThrow()
  save('editor')
  expect(() => backup('collab-other')).toThrow()
  const recheck = backup()
  recheck()
  expect(resolve).toHaveBeenCalledWith({ dedicated: false, ownerGuest: false })
  expect(calls).toHaveLength(0)
  expect(publish).not.toHaveBeenCalled()
  publish.mockResolvedValue({ revision, guestRevision: revision })
  for (const component of ['directory', 'schema', 'data'] as const) {
    await expect(
      reviewDelivery({ ...check, component }, peer, root, resolve, home),
    ).resolves.toMatchObject({ component, state: 'dry_run' })
    expect(publish).toHaveBeenLastCalledWith(
      expect.objectContaining({ peer, projection: undefined }),
    )
  }
  expect(calls).toHaveLength(0)
  await reviewDelivery({ ...base, action: 'status' }, peer, root, resolve, home)
  expect(calls).toHaveLength(1)
  expect(calls[0]).toMatchObject({ action: 'directory-inspect', actor: 'editor', revision })
  save('editor', 'dedicated', false)
  expect(recheck).toThrow()
  expect(() => backup()).toThrow()
  save('editor', 'dedicated')
  const hosted = backup()
  hosted()
  expect(resolve).toHaveBeenCalledWith({ dedicated: true, ownerGuest: false })
  save()
  expect(hosted).toThrow()
  expect(() => backup()).toThrow()
})

async function collectInspection<T>(read: () => Promise<T>) {
  await expect(read()).resolves.toMatchObject({ inspection: { state: 'pending' } })
  return read()
}

async function inspectedReview() {
  const f = reviewFixture({}, true)
  await f.submit()
  await f.sync()
  const read = (grant = () => 'builder') =>
    reviewDelivery(
      { op: 'review-preview', project: policy.project, source: policy.source, action: 'status' },
      f.filtered,
      f.root,
      grant,
      f.home,
    )
  const site = { version: current, revision, sha256: 'b'.repeat(64), build: '42', extra: 'private' }
  const directory = { ...site, version: 'cccccccc-abcd-1234-1234-0123456789ab' }
  const inspection = {
    state: 'inspected',
    directoryWorker: 'review-directory',
    observedAt: '2026-12-27T15:29:05Z',
    active: directory.version,
    activeDatabase: 'master',
    stageBuild: '42',
    site,
    directory,
    accounts: { accounts: 7 },
    national: { listings: 90, counties: 20, editionTotal: 95 },
  }
  f.options.inspection = inspection
  return { ...f, read, inspection }
}

it('collects the same guest inspection when dispatch precedes run visibility', async () => {
  const f = await inspectedReview()
  f.options.transient = 'not-visible'
  vi.mocked(fetch).mockClear()
  const pending = { deployment: 'unverified', inspection: { state: 'pending', run: 2 } }
  await expect(f.read()).resolves.toMatchObject(pending)
  const reads = () =>
    vi.mocked(fetch).mock.calls.filter(([url]) => String(url).endsWith('/actions/runs/2'))
  expect(reads()).toHaveLength(0)
  await expect(f.read()).resolves.toMatchObject(pending)
  expect(reads()).toHaveLength(1)
  f.options.transient = undefined
  f.options.waiting = 'queued'
  await expect(f.read()).resolves.toMatchObject(pending)
  f.options.waiting = true
  await expect(f.read()).resolves.toMatchObject(pending)
  f.options.waiting = false
  for (const transient of ['run', 'list', 'zip'] as const) {
    f.options.transient = transient
    await expect(f.read()).resolves.toMatchObject(pending)
  }
  f.options.transient = undefined
  await expect(f.read()).resolves.toMatchObject({
    deployment: 'verified',
    inspection: { state: 'verified', run: 2 },
  })
  expect(f.calls.map((call) => call.action)).toEqual(['preview', 'directory-inspect'])
})

it('does not retain an unconfirmed dispatch or reuse a pending inspection for a changed tip', async () => {
  const f = await inspectedReview()
  f.options.lostAck = true
  await expect(f.read()).resolves.toMatchObject({ inspection: { state: 'unavailable' } })
  f.options.lostAck = false
  await expect(f.read()).resolves.toMatchObject({ inspection: { state: 'pending', run: 3 } })
  f.options.reviewTip = prior.revision
  await expect(f.read()).resolves.toMatchObject({ inspection: { state: 'pending', run: 4 } })
  await expect(f.read()).resolves.toMatchObject({ inspection: { state: 'verified', run: 4 } })
  expect(f.calls).toHaveLength(4)
})

it('uses the inspected master site even when the journal records the same source on an older version', async () => {
  const f = await inspectedReview()
  const result = await collectInspection(f.read)
  expect(result).toMatchObject({
    actor: 'builder',
    deployment: 'verified',
    site: { active: current, revision, digest: f.inspection.site.sha256, build: '42' },
    inspection: {
      state: 'verified',
      activeDatabase: 'master',
      version: f.inspection.active,
      listings: 90,
      accounts: 7,
    },
  })
  expect(result).not.toHaveProperty('delivery')
  expect(JSON.stringify(result)).not.toContain('private')
  f.options.reviewTip = prior.revision
  await expect(collectInspection(f.read)).resolves.toMatchObject({
    deployment: 'unverified',
    revision: prior.revision,
    site: { active: current, revision },
  })
  const restricted = await f.status()
  expect(restricted).not.toHaveProperty('inspection')
  expect(restricted).not.toHaveProperty('site')
  expect(restricted).not.toHaveProperty('delivery')
  expect(f.calls.map((call) => call.action)).toEqual([
    'preview',
    'directory-inspect',
    'directory-inspect',
  ])
  expect(f.team()).toMatchObject([{ status: 'verified', revision }])
})

it('accepts a separate site build only with its own matching verified receipt', async () => {
  const f = await inspectedReview()
  f.inspection.site = { ...f.inspection.site, version, sha256: digest, build: '1' }
  f.inspection.directory.revision = prior.revision
  await expect(collectInspection(f.read)).resolves.toMatchObject({
    deployment: 'verified',
    site: { active: version, revision },
    delivery: { run: 1 },
  })
  f.inspection.site.sha256 = 'f'.repeat(64)
  await expect(collectInspection(f.read)).resolves.toMatchObject({
    deployment: 'unverified',
    inspection: { state: 'unavailable' },
  })
})

it('rejects incomplete or mismatched master evidence without falling back to an old release', async () => {
  const f = await inspectedReview()
  const { site, directory } = f.inspection
  for (const change of [
    { activeDatabase: undefined },
    { activeDatabase: 'other' },
    { stageBuild: 42 },
    { site: undefined },
    { directory: undefined },
    { active: version },
    { site: directory },
    { site: { ...site, build: '43' } },
    { directory: { ...directory, revision: prior.revision } },
    { directory: { ...directory, sha256: 'invalid' } },
    { actor: 'elias' },
  ]) {
    f.options.inspection = { ...f.inspection, ...change }
    const result = await collectInspection(f.read)
    expect(result).toMatchObject({ deployment: 'unverified', inspection: { state: 'unavailable' } })
    expect(result).not.toHaveProperty('site')
    expect(result).not.toHaveProperty('delivery')
  }
})

it('does not present the journal site as live when a Review inspection cannot confirm traffic', async () => {
  const f = await inspectedReview()
  f.options.waiting = true
  const pending = await f.read()
  expect(pending).toMatchObject({ deployment: 'unverified', inspection: { state: 'pending' } })
  expect(pending).not.toHaveProperty('site')
  expect(pending).not.toHaveProperty('delivery')
  f.options.waiting = false
  f.options.failure = true
  const failed = await f.read()
  expect(failed).toMatchObject({ deployment: 'unverified', inspection: { state: 'unavailable' } })
  expect(failed).not.toHaveProperty('site')
  expect(failed).not.toHaveProperty('delivery')
  expect(f.calls.map((call) => call.action)).toEqual(['preview', 'directory-inspect'])
  expect(f.team()).toMatchObject([{ status: 'verified', revision }])
})

it('checks the inspection login and rechecks the guest grant before disclosing a master release', async () => {
  const f = await inspectedReview()
  f.options.misdirect = true
  await expect(collectInspection(f.read)).resolves.toMatchObject({
    deployment: 'unverified',
    inspection: { state: 'unavailable' },
  })
  f.options.misdirect = false
  await expect(f.read()).resolves.toMatchObject({ inspection: { state: 'pending', run: 3 } })
  const collected = () =>
    vi.mocked(fetch).mock.calls.some(([url]) => String(url).endsWith('/actions/runs/3'))
  await expect(f.read(() => (collected() ? 'other' : 'builder'))).rejects.toThrow(
    'Review access changed',
  )
})

it('keeps the original site receipt when a restored legacy directory is inspected', async () => {
  const f = await inspectedReview()
  const { state, observedAt, directoryWorker, national, accounts } = f.inspection
  f.options.inspection = { state, observedAt, directoryWorker, national, accounts, active: current }
  await expect(collectInspection(f.read)).resolves.toMatchObject({
    deployment: 'verified',
    site: { active: version, revision },
    delivery: { run: 1 },
    inspection: { state: 'verified', version: current },
  })
})

it('collects one verified, aggregate-only directory inspection for the opted-in guest', async () => {
  const { root, executor } = fixture()
  const home = dirname(root)
  const dir = join(home, '.config/aico')
  mkdirSync(dir, { recursive: true })
  const peer = 'collab-dedicated'
  const { project, source } = policy
  const directoryWorker = 'example-directory'
  const installed = {
    ...executor,
    reviewPeers: { [peer]: 'builder', 'collab-standard': 'other' },
    reviewMembers: { builder: 'builder@example.org' },
    reviewSources: { [peer]: { checkout: '/guest', guestBase: revision, sourceBase: revision } },
    reviewInspections: { builder: directoryWorker, other: directoryWorker },
    sourceTokenFile: executor.githubTokenFile,
  }
  writeFileSync(
    join(dir, 'delivery.json'),
    JSON.stringify({ projects: { [project]: { actor: 'elias', executor: installed } } }),
    { mode: 0o600 },
  )
  const request = { op: 'review-preview', project, source, action: 'status' } as const
  const read = () => reviewDelivery(request, peer, root, () => 'builder', home)
  const observedAt = '2026-12-21T01:02:03.000Z'
  const inspection = {
    state: 'inspected',
    directoryWorker,
    observedAt,
    accounts: { accounts: 0, details: 'private' },
    national: { listings: 9, counties: 2, editionTotal: 10 },
  }
  const options = { reviewTip: revision, waiting: true, inspection }
  const calls = mockHub(options)
  expect(
    await reviewDelivery(request, 'collab-standard', root, () => 'other', home),
  ).not.toHaveProperty('inspection')
  expect(calls).toHaveLength(0)
  const pending = await Promise.all([read(), read()])
  for (const status of pending)
    expect(status).toMatchObject({ inspection: { state: 'pending', run: 1 } })
  options.waiting = false
  const result = await read()
  expect(calls).toHaveLength(1)
  expect(calls[0]).toMatchObject({ action: 'directory-inspect', actor: 'builder', revision })
  expect(result).toHaveProperty('inspection', {
    state: 'verified',
    run: 1,
    worker: directoryWorker,
    version,
    observedAt,
    listings: 9,
    counties: 2,
    editionTotal: 10,
    accounts: 0,
  })
  inspection.national.listings = -1
  await expect(collectInspection(read)).resolves.toMatchObject({
    inspection: { state: 'unavailable' },
  })
  inspection.national.listings = 9
  inspection.directoryWorker = 'another-worker'
  await expect(collectInspection(read)).resolves.toMatchObject({
    inspection: { state: 'unavailable' },
  })
  mockHub({ reviewTip: revision, inspection: { ...inspection, directoryWorker }, corrupt: true })
  await expect(collectInspection(read)).resolves.toMatchObject({
    inspection: { state: 'unavailable' },
  })
})

it('sends only fixed Review backup actions without opening a checkout or dispatching a preview', async () => {
  const { project, source } = policy
  const base = { op: 'review-preview', project, source }
  const db = { state: 'ok' }
  const evidence = (action: string) => (action === 'backup' ? { db, request: 'queued' } : { db })
  const send = vi.fn(async (_url: string, init: RequestInit) => {
    const { action } = JSON.parse(String(init.body))
    return Response.json({
      project,
      source,
      state: action,
      target: 'review',
      recovery: evidence(action),
    })
  })
  vi.stubGlobal('fetch', send)
  const checkout = vi.fn()
  const command = (...args: string[]) =>
    guestReview(args, project, { source }, checkout, 'http://localhost')
  for (const action of ['backup-status', 'backup']) {
    const request = { ...base, action }
    expect(reviewRequest(request)).toEqual(request)
    const flags = action === 'backup-status' ? ['--status'] : []
    await expect(command('backup', '--target', 'review', ...flags)).resolves.toEqual({
      project,
      source,
      target: 'review',
      state: action,
      recovery: evidence(action),
    })
    const [url, init] = send.mock.calls.at(-1)!
    expect(url).toBe(`http://localhost/api/projects/${project}/delivery/review`)
    expect(JSON.parse(String(init.body))).toEqual(request)
    for (const extra of [
      { target: 'production' },
      { revision },
      { revision: null },
      { component: 'schema' },
      { actor: 'elias' },
      { peer: 'collab-other' },
      { job: 'other' },
      { action: 'restore' },
    ])
      expect(reviewRequest({ ...request, ...extra })).toBeUndefined()
  }
  for (const args of [
    ['backup'],
    ['backup', '--target', 'mine'],
    ['backup', '--target', 'production'],
    ['backup', '--target', 'review', '--dry-run'],
    ['backup', '--target', 'review', '--component', 'data'],
    ['backup', '--target', 'review', '--status', '--status'],
    ['backup', '--target', 'review', '--job', 'other'],
    ['backup', '--target', 'review', '--target', 'review'],
    ['preview', '--target', 'review', '--status'],
  ])
    await expect(command(...args)).rejects.toThrow()
  expect(send).toHaveBeenCalledTimes(2)
  expect(checkout).not.toHaveBeenCalled()
  expect(gh).not.toHaveBeenCalled()
})

it('rejects ambiguous backup responses and never resubmits on an uncertain result', async () => {
  const { project, source } = policy
  const request = () =>
    guestReview(['backup', '--target', 'review'], project, { source }, vi.fn(), 'http://localhost')
  const db = { state: 'ok' }
  const good = {
    project,
    source,
    target: 'review',
    state: 'backup',
    recovery: { db, request: 'queued' },
  }
  const send = vi.fn()
  vi.stubGlobal('fetch', send)
  for (const extra of [
    { project: 'other' },
    { source: 'other/source' },
    { target: 'production' },
    { state: 'backup-status' },
    { state: 'submitted' },
    { recovery: null },
    { recovery: [] },
    { recovery: {} },
    { recovery: { db } },
    { recovery: { db, request: 'submitted' } },
    { recovery: { request: 'queued' } },
  ]) {
    send.mockResolvedValueOnce(Response.json({ ...good, ...extra }))
    await expect(request()).rejects.toThrow('unconfirmed')
  }
  send.mockClear().mockRejectedValueOnce(new Error('offline'))
  await expect(request()).rejects.toThrow('--status')
  expect(send).toHaveBeenCalledOnce()
  send.mockResolvedValueOnce(new Response(null, { status: 403 }))
  await expect(request()).rejects.toThrow('did not authorize')
})

it('prints the hub receipt and reports unsuccessful backup requests on the guest CLI', async () => {
  const { project, source } = policy
  const { root } = fixture()
  const home = dirname(root)
  const dir = join(home, '.config/aico')
  mkdirSync(dir, { recursive: true })
  writeFileSync(
    join(dir, 'delivery.json'),
    JSON.stringify({
      projects: { [project]: { actor: 'builder', reviewHub: { source } } },
    }),
    { mode: 0o600 },
  )
  vi.stubEnv('HOME', home)
  const { openTasksDb, Registry } = await import('@aico/tasks')
  const dbFile = join(home, 'tasks.db')
  const db = openTasksDb(dbFile)
  new Registry(db).register({ id: project, root })
  db.close()
  const env = { AICO_PROJECT_ID: project, AICO_TASKS_DB: dbFile, AICO_WEB_PORT: '4040' }
  const printed = vi.spyOn(console, 'log').mockImplementation(() => {})
  const send = vi.fn()
  vi.stubGlobal('fetch', send)
  for (const request of ['queued', 'already-due', 'running', 'inactive', 'unavailable']) {
    const receipt = {
      project,
      source,
      target: 'review',
      state: 'backup',
      recovery: { db: { state: 'ok' }, request },
    }
    send.mockResolvedValueOnce(Response.json(receipt))
    expect(await collaborationCli('delivery', ['backup', '--target', 'review'], env)).toBe(
      request === 'inactive' || request === 'unavailable' ? 1 : 0,
    )
    expect(JSON.parse(printed.mock.calls.at(-1)![0])).toEqual(receipt)
  }
  expect(send).toHaveBeenCalledTimes(5)

  // The hub already serves its own read-only route. Never forward a request to start a job.
  writeFileSync(
    join(dir, 'delivery.json'),
    JSON.stringify({
      projects: { [project]: { actor: 'elias', executor: { source } } },
    }),
    { mode: 0o600 },
  )
  const receipt = {
    project,
    source,
    target: 'review',
    state: 'backup-status',
    recovery: { db: { state: 'ok' } },
  }
  send.mockClear().mockResolvedValueOnce(Response.json(receipt))
  expect(
    await collaborationCli('delivery', ['backup', '--target', 'review', '--status'], env),
  ).toBe(0)
  expect(JSON.parse(printed.mock.calls.at(-1)![0])).toEqual(receipt)
  expect(JSON.parse(send.mock.calls[0][1].body)).toMatchObject({ action: 'backup-status', source })
  vi.spyOn(console, 'error').mockImplementation(() => {})
  expect(await collaborationCli('delivery', ['backup', '--target', 'review'], env)).toBe(1)
  expect(send).toHaveBeenCalledOnce()
})

it('authorizes backup with the live dedicated Review policy without GitHub or source access', async () => {
  const { root, executor } = fixture()
  const home = dirname(root)
  const dir = join(home, '.config/aico')
  mkdirSync(dir, { recursive: true })
  const peer = 'collab-dedicated'
  const { project, source } = policy
  const installed = {
    ...executor,
    reviewPeers: { [peer]: 'builder', 'collab-standard': 'builder' },
    reviewMembers: { builder: 'builder@example.org' },
    reviewSources: { [peer]: { checkout: '/guest', guestBase: revision, sourceBase: revision } },
    sourceTokenFile: join(home, 'absent'),
  }
  const save = (changes = {}) =>
    writeFileSync(
      join(dir, 'delivery.json'),
      JSON.stringify({
        projects: { [project]: { actor: 'elias', executor: { ...installed, ...changes } } },
      }),
      { mode: 0o600 },
    )
  const request = { op: 'review-preview', project, source, action: 'backup' } as const
  const resolve = vi.fn(() => 'builder')
  const grant = () => authorizeReviewBackup(request, peer, root, resolve, home)
  const fetch = vi.fn()
  vi.stubGlobal('fetch', fetch)
  const publish = vi.spyOn(dedicated, 'publishReviewSource')
  save()
  const recheck = grant()
  recheck()
  authorizeReviewBackup({ ...request, action: 'backup-status' }, peer, root, resolve, home)()
  expect(() => authorizeReviewBackup(request, 'collab-standard', root, resolve, home)).toThrow()
  expect(() =>
    authorizeReviewBackup({ ...request, source: 'other/app' }, peer, root, resolve, home),
  ).toThrow()
  expect(() =>
    authorizeReviewBackup({ ...request, project: 'other' }, peer, root, resolve, home),
  ).toThrow()
  resolve.mockReturnValueOnce('another')
  expect(recheck).toThrow('changed')
  // A misrouted request must still fail before any GitHub call.
  await expect(reviewDelivery(request as never, peer, root, resolve, home)).rejects.toThrow(
    'Invalid Review action',
  )
  for (const changes of [
    { reviewPeers: {} },
    { reviewMembers: {} },
    { reviewSources: {} },
    { reviewSources: { [peer]: {} } },
    { targets: { ...targets, review: { ...targets.review, branch: 'main' } } },
    { sourceTokenFile: undefined },
    { sourceGithubCli: true },
  ]) {
    save(changes)
    expect(grant).toThrow()
    expect(recheck).toThrow()
  }
  expect(fetch).not.toHaveBeenCalled()
  expect(publish).not.toHaveBeenCalled()
  expect(gh).not.toHaveBeenCalled()
})

it('matches the current dedicated guest, collaborator and Review project on every request', () => {
  const { root, executor } = fixture()
  const home = dirname(root)
  const dir = join(home, '.config/aico')
  mkdirSync(dir, { recursive: true })
  const peer = 'collab-guest'
  const member = 'editor@example.org'
  const resolve = () => dedicatedReviewActor(policy.project, peer, member, home)
  const save = (actor: string, email: string) => {
    const route = { ...executor, reviewPeers: { [peer]: actor }, reviewMembers: { [actor]: email } }
    const project = { actor: 'elias', executor: route }
    writeFileSync(
      join(dir, 'delivery.json'),
      JSON.stringify({ projects: { [policy.project]: project } }),
      {
        mode: 0o600,
      },
    )
  }
  expect(resolve()).toBeUndefined()
  save('guest', member)
  expect(resolve()).toBe('guest')
  expect(dedicatedReviewActor(policy.project, 'other', member, home)).toBeUndefined()
  expect(dedicatedReviewActor('other', peer, member, home)).toBeUndefined()
  save('guest', 'other@example.org')
  expect(resolve()).toBeUndefined()
  save('elias', member)
  expect(resolve()).toBeUndefined()
})

it('allows only a named Review preview through the project hub transport', () => {
  const trusted = { ...policy, reviewHub: { [login]: 'nate' } }
  const req = {
    project: policy.project,
    source: policy.source,
    actor: 'nate',
    target: 'review',
    action: 'preview',
    revision,
    version: '',
    ...targets.review,
  }
  expect(() => authorize(policy, req, login)).toThrow()
  expect(authorize(trusted, req, login)).toBe('preview-review')
  const shared = { ...policy, reviewHub: { [login]: ['nate', 'hunt'] } }
  const added = { ...req, actor: 'hunt' }
  expect(authorize(shared, req, login)).toBe('preview-review')
  expect(authorize(shared, added, login)).toBe('preview-review')
  expect(() => authorize(trusted, added, login)).toThrow()
  expect(() => authorize(shared, added, 'other')).toThrow()
  for (const change of [
    { actor: 'other' },
    { project: 'other' },
    { action: 'rollback', version },
    { action: 'inspect', revision: '' },
    { target: 'nate', ...targets.nate },
    { target: 'production', action: 'production', version, ...targets.production },
  ]) {
    expect(() => authorize(trusted, { ...req, ...change }, login)).toThrow()
    expect(() => authorize(shared, { ...added, ...change }, login)).toThrow()
  }
})

it('requires an explicit target, clean matching branch, correct project, exact whole-tree proof and an unchanged workflow', async () => {
  const { root, ctx, out } = fixture()
  const { sha, check, git } = checkout(root)
  const calls = mockHub()
  const run = (...args: string[]) => deployCli(['preview', ...args], ctx)
  check('quick')
  expect(await run('--target', 'mine')).toBe(1)
  check('acceptance')
  expect(await run()).toBe(1)
  expect(await run('--target', 'mine', '--target', 'review')).toBe(1)
  expect(await run('--target', 'review')).toBe(1)
  expect(await run('--target', 'production')).toBe(1)
  expect(await run('--target', 'nate')).toBe(1)
  writeFileSync(join(root, 'new-file'), 'edit')
  expect(await run('--target', 'mine')).toBe(1)
  rmSync(join(root, 'new-file'))
  git('remote', 'set-url', 'origin', 'https://github.com/other/project.git')
  expect(await run('--target', 'mine')).toBe(1)
  git('remote', 'set-url', 'origin', `git@github.com:${policy.source}.git`)
  expect(fetch).not.toHaveBeenCalled()
  expect(await run('--target', 'mine')).toBe(0)
  expect(calls).toEqual([
    expect.objectContaining({ action: 'preview', target: 'elias', revision: sha }),
  ])
  expect(JSON.parse(out.mock.calls[0][0])).toMatchObject({ state: 'submitted', revision: sha })
  git('switch', '-q', '--detach')
  expect(await run('--target', 'mine')).toBe(1)
})

it('stops before sending a checked review branch that predates the preview build', async () => {
  const { ctx, root, executor, err } = fixture()
  const { check } = checkout(root, 'preview/review')
  check('acceptance')
  executor.sourceTokenFile = executor.githubTokenFile
  mockHub()
  expect(await deployCli(['preview', '--target', 'review'], ctx)).toBe(1)
  expect(err.mock.calls[0][0]).toContain('missing its preview build')
  expect(fetch).not.toHaveBeenCalled()
})

it.each(['preview/review', 'release/public'])(
  'keeps personal plans out of owner %s checkouts',
  (branch) => {
    const { root } = fixture()
    const { git } = checkout(root, branch, undefined, true)
    const path = 'web/preview/service/development/hunt/data.json'
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), 'fixture')
    git('add', '--', path)
    git('-c', 'user.name=Test', '-c', 'user.email=dev@example.org', 'commit', '-qm', 'plan')
    const target = { branch, worker: 'fixture', hostname: 'fixture.example' }
    expect(() => sourceTransport.checkedPreview(root, target, policy.source)).toThrow(
      /Personal database plans/,
    )
  },
)

it('does not report an unsent change or an access denial if Review advances after the push', async () => {
  const { root, executor } = fixture()
  const { sha, git } = checkout(root, 'preview/review')
  const candidate = git(
    '-c',
    'user.name=Test',
    '-c',
    'user.email=dev@example.org',
    'commit-tree',
    `${sha}^{tree}`,
    '-p',
    sha,
    '-m',
    'fixture',
  )
  const local = vcs.git
  let pushed = false
  vi.spyOn(vcs, 'git').mockImplementation((cwd, args, input, env) => {
    if (args[0] === 'ls-remote')
      return `${pushed ? prior.revision : sha}\trefs/heads/preview/review\n`
    if (args[0] === 'fetch') return ''
    if (args[0] === 'config' && args[1] === '--get') return 'fixture'
    if (args[0] === 'show' || args.includes('FETCH_HEAD')) return sha
    if (args[0] === 'push') {
      pushed = true
      return ''
    }
    return local(cwd, args, input, env)
  })
  const result = withReviewRepo(
    root,
    policy.source,
    executor.githubTokenFile,
    sha,
    false,
    vi.fn(),
    async (repo) => repo.push(candidate, sha, false),
  )
  await expect(result).rejects.not.toBeInstanceOf(DeploymentError)
  expect(pushed).toBe(true)
})

it('supplies the other parent of a merge to an owner with only the Review snapshot', async () => {
  const { root, executor } = fixture()
  const { git, sha } = checkout(root, 'preview/review')
  const make = (...parents: string[]) =>
    git(
      '-c',
      'user.name=Test',
      '-c',
      'user.email=test@example.org',
      'commit-tree',
      `${sha}^{tree}`,
      ...parents.flatMap((p) => ['-p', p]),
      '-m',
      'fixture',
    )
  const previous = make(sha)
  const other = make(sha, previous)
  const tip = make(other, previous)
  git('update-ref', 'refs/heads/preview/review', previous)
  const guest = join(root, 'shallow')
  git(
    '-c',
    'protocol.file.allow=always',
    'clone',
    '-q',
    '--bare',
    '--depth=1',
    `file://${root}`,
    guest,
  )
  expect(git('--git-dir', guest, 'rev-list', '--count', 'HEAD')).toBe('1')
  const local = vcs.git
  vi.spyOn(vcs, 'git').mockImplementation((cwd, args, input, env) => {
    if (args[0] === 'ls-remote') return `${tip}\trefs/heads/preview/review\n`
    if (args[0] === 'fetch') return ''
    if (args[0] === 'config' && args[1] === '--get') return 'fixture'
    if (args.includes('FETCH_HEAD')) return tip
    return local(cwd, args, input, env)
  })
  await withReviewRepo(
    root,
    policy.source,
    executor.githubTokenFile,
    tip,
    true,
    vi.fn(),
    async (repo) => {
      const pack = repo.ownerPack?.(previous)
      expect(pack).toBeDefined()
      local(guest, ['index-pack', '--strict', '--stdin'], pack)
      expect(local(guest, ['rev-parse', `${tip}^1^1`]).trim()).toBe(sha)
      expect(local(guest, ['rev-parse', 'HEAD']).trim()).toBe(previous)
    },
  )
})

it('compares the direct owner Review push to the exact previous ref, including an absent branch', () => {
  const { root, executor } = fixture()
  const { sha, git } = checkout(root, 'preview/review', undefined, true)
  git(
    '-c',
    'user.name=Fixture',
    '-c',
    'user.email=fixture@example.org',
    'commit',
    '--allow-empty',
    '-qm',
    'new',
  )
  const next = git('rev-parse', 'HEAD')
  recordLocalCheck(root, next, { lane: 'acceptance', passed: true, results: [], ms: 1 })
  const ref = 'refs/heads/preview/review'
  const local = vcs.git
  let remote = revision
  const pushes: string[][] = []
  vi.spyOn(vcs, 'git').mockImplementation((cwd, args, input, env) => {
    if (args[0] === 'ls-remote') return remote ? `${remote}\t${ref}\n` : ''
    if (args[0] === 'push') {
      pushes.push(args)
      remote = next
      return ''
    }
    return local(cwd, args, input, env)
  })
  const push = () =>
    pushPreview(root, targets.review, next, policy.source, executor.githubTokenFile)
  expect(push).toThrow(ReviewTipChanged)
  expect(pushes).toHaveLength(0)
  for (const before of [sha, '']) {
    remote = before
    push()
    expect(pushes.at(-1)).toContain(`--force-with-lease=${ref}:${before}`)
  }
})

it('pins Nate’s native workflow, refuses divergence and uses only its scanned source push', async () => {
  const { root, ctx, executor, out, err } = fixture()
  ctx.actor = 'nate'
  executor.sourceTokenFile = executor.githubTokenFile
  const workflow = 'test preview workflow'
  const { sha, check, git } = checkout(root, 'preview/nate', workflow)
  check('acceptance')
  const calls = mockHub()
  const run = () => deployCli(['preview', '--target', 'mine'], ctx)
  expect(await run()).toBe(1)
  expect(fetch).not.toHaveBeenCalled()
  executor.targets.nate.workflowSha256 = createHash('sha256').update(workflow).digest('hex')
  git('config', 'remote.origin.pushurl', 'https://example.invalid/elsewhere')
  const ref = 'refs/heads/preview/nate'
  const url = `https://github.com/${policy.source}.git`
  let remote = revision
  const pushes: string[][] = []
  const local = vcs.git
  vi.spyOn(vcs, 'git').mockImplementation((cwd, args, input, env) => {
    if (args[0] === 'ls-remote') return remote ? `${remote}\t${ref}\n` : ''
    if (args[0] === 'push') {
      expect(cwd).not.toBe(root)
      expect(lstatSync(join(cwd, 'hooks/pre-push')).isSymbolicLink()).toBe(true)
      expect(readFileSync(join(cwd, 'config'), 'utf8')).not.toContain('fixture-only')
      pushes.push(args)
      remote = sha
      return ''
    }
    return local(cwd, args, input, env)
  })
  expect(await run()).toBe(1)
  expect(err.mock.calls.at(-1)?.[0]).toContain('diverged')
  remote = ''
  expect(await run()).toBe(0)
  expect(await run()).toBe(0)
  expect(pushes).toEqual([
    ['push', '--porcelain', '--no-follow-tags', '--recurse-submodules=no', url, `${sha}:${ref}`],
  ])
  expect(JSON.parse(out.mock.calls[0][0])).toMatchObject({
    state: 'source_on_remote',
    revision: sha,
  })
  expect(calls).toEqual([])
})

it('uses the saved GitHub CLI account only for a verified native preview on its own branch', async () => {
  const { root, ctx, out, err } = fixture()
  const workflow = 'fixture workflow'
  const { sha, check } = checkout(root, 'preview/nate', workflow)
  const target = {
    ...targets.nate,
    workflowSha256: createHash('sha256').update(workflow).digest('hex'),
  }
  ctx.actor = 'nate'
  ctx.executor = {
    sourceGithubCli: true,
    sourceLogin: login,
    source: policy.source,
    targets: { nate: target, review: targets.review, production: targets.production },
  }
  const calls = mockHub()
  const home = dirname(root)
  vi.stubEnv('HOME', home)
  for (const key of ['GH_TOKEN', 'GITHUB_TOKEN', 'GH_CONFIG_DIR', 'GH_HOST', 'GH_DEBUG'])
    vi.stubEnv(key, 'fixture-only')
  const repo = {
    full_name: policy.source,
    private: true,
    archived: false,
    default_branch: 'main',
    permissions: { push: true },
  }
  let metadata: object = repo
  gh.mockImplementation((args) => ({
    status: 0,
    stdout: JSON.stringify(args[3] === 'user' ? { login } : metadata),
  }))
  const local = vcs.git
  const pushes: string[][] = []
  const url = `https://github.com/${policy.source}.git`
  const ref = 'refs/heads/preview/nate'
  vi.spyOn(vcs, 'git').mockImplementation((cwd, args, input, env) => {
    if (args[0] === 'ls-remote') return pushes.length ? `${sha}\t${ref}\n` : ''
    if (args[0] === 'push') {
      pushes.push(args)
      expect(env?.HOME).not.toBe(home)
      expect(env?.GH_CONFIG_DIR).toBe(join(home, '.config/gh'))
      expect(env?.AICO_DEPLOY_SOURCE_FILE).toBeUndefined()
      expect(lstatSync(join(cwd, 'hooks/pre-push')).isSymbolicLink()).toBe(true)
      expect(local(cwd, ['config', `credential.${url}.username`], undefined, env).trim()).toBe(
        login,
      )
      const helper = local(cwd, ['config', `credential.${url}.helper`], undefined, env)
      expect(helper).toContain('if test "$1" = get; then gh auth git-credential get')
      expect(readFileSync(join(cwd, 'config'), 'utf8')).not.toContain('fixture-only')
      return ''
    }
    return local(cwd, args, input, env)
  })
  const run = () => deployCli(['preview', '--target', 'mine'], ctx)
  check('quick')
  expect(await run()).toBe(1)
  check('acceptance')
  expect(await deployCli(['preview', '--target', 'review'], ctx)).toBe(1)
  expect(await deployCli(['status', '--target', 'production'], ctx)).toBe(1)
  expect(await deployCli(['production', '--revision', revision], ctx)).toBe(1)
  expect(await deployCli(['rollback', '--version', version], ctx)).toBe(1)
  const pin = target.workflowSha256
  target.workflowSha256 = ''
  expect(await run()).toBe(1)
  target.workflowSha256 = digest
  expect(await run()).toBe(1)
  target.workflowSha256 = pin
  ctx.executor.sourceLogin = ''
  expect(await run()).toBe(1)
  ctx.executor.sourceLogin = login
  Object.assign(ctx.executor, { sourceTokenFile: 'unexpected' })
  expect(await run()).toBe(1)
  delete ctx.executor.sourceTokenFile
  expect(gh).not.toHaveBeenCalled()
  gh.mockReturnValueOnce({ status: 0, stdout: JSON.stringify({ login: 'other' }) })
  expect(await run()).toBe(1)
  gh.mockReturnValueOnce({ status: 1, stderr: 'fixture-only' })
  expect(await run()).toBe(1)
  for (const change of [
    { full_name: 'other/repository' },
    { archived: true },
    { private: false },
    { permissions: { push: false } },
    { default_branch: target.branch },
  ]) {
    metadata = { ...repo, ...change }
    expect(await run()).toBe(1)
  }
  expect(pushes).toEqual([])
  metadata = repo
  expect(await run()).toBe(0)
  expect(await run()).toBe(0)
  expect(pushes).toEqual([
    ['push', '--porcelain', '--no-follow-tags', '--recurse-submodules=no', url, `${sha}:${ref}`],
  ])
  expect(gh.mock.calls.slice(-2).map(([args]) => args)).toEqual([
    ['api', '--hostname', 'github.com', 'user'],
    ['api', '--hostname', 'github.com', `repos/${policy.source}`],
  ])
  for (const [, options] of gh.mock.calls) {
    expect(options.env.GH_CONFIG_DIR).toBe(join(home, '.config/gh'))
    expect(options.env.GH_PROMPT_DISABLED).toBe('1')
    expect(options.env.PATH).not.toBe(process.env.PATH)
    expect(JSON.stringify(options.env)).not.toContain('fixture-only')
  }
  expect(JSON.parse(out.mock.calls[0][0])).toMatchObject({
    state: 'source_on_remote',
    revision: sha,
  })
  expect(JSON.stringify(err.mock.calls)).not.toContain('fixture-only')
  expect(fetch).not.toHaveBeenCalled()
  expect(calls).toEqual([])
})

function guestStatus() {
  const { ctx, out, err, root } = fixture()
  const source = policy.source
  const branch = targets.nate.branch
  const path = '.github/workflows/nate-preview.yml'
  const workflow = Buffer.from('fixture workflow')
  const pin = createHash('sha256').update(workflow).digest('hex')
  const blob = 'b'.repeat(40)
  ctx.actor = 'nate'
  ctx.executor = {
    sourceGithubCli: true,
    sourceLogin: login,
    source,
    targets: { nate: { ...targets.nate, workflowSha256: pin } },
  }
  vi.stubEnv('HOME', dirname(root))
  for (const key of ['GH_TOKEN', 'GITHUB_TOKEN', 'GH_CONFIG_DIR', 'GH_HOST', 'GH_DEBUG'])
    vi.stubEnv(key, 'fixture-only')
  mockHub()
  const repo = { full_name: source, private: true, archived: false, default_branch: 'main' }
  const run = {
    id: 12,
    path,
    repository: repo,
    head_repository: repo,
    head_branch: branch,
    head_sha: revision,
    event: 'push',
    status: 'completed',
    conclusion: 'success',
    display_title: 'fixture-only',
  }
  const routes = {
    user: { login },
    [`repos/${source}`]: { ...repo, permissions: { push: false } },
    [`repos/${source}/git/ref/heads/${branch}`]: {
      ref: `refs/heads/${branch}`,
      object: { type: 'commit', sha: revision },
    },
    [`repos/${source}/contents/.github/workflows?ref=${revision}`]: [
      { path, type: 'file', sha: blob },
    ],
    [`repos/${source}/git/blobs/${blob}`]: {
      sha: blob,
      encoding: 'base64',
      content: workflow.toString('base64'),
    },
    [`repos/${source}/actions/runs?branch=${encodeURIComponent(branch)}&event=push&head_sha=${revision}&per_page=1`]:
      { workflow_runs: [run] },
  }
  const responses = new Map<string, unknown>(Object.entries(routes))
  gh.mockImplementation((args) =>
    responses.has(args[3])
      ? { status: 0, stdout: JSON.stringify(responses.get(args[3])) }
      : { status: 1, stderr: 'fixture-only' },
  )
  const status = (...args: string[]) => deployCli(['status', ...args], ctx)
  const last = () => JSON.parse(out.mock.calls.at(-1)?.[0])
  return { ctx, status, out, err, last, responses, run, source, path }
}

it.each(['darwin', 'linux'])(
  'locates GitHub CLI on %s without inheriting an agent path',
  async (platform) => {
    const { status, last } = guestStatus()
    vi.stubEnv('PATH', '/tmp/untrusted-fixture-only')
    const previous = Object.getOwnPropertyDescriptor(process, 'platform')
    if (!previous) throw new Error('Expected a Node platform')
    try {
      Object.defineProperty(process, 'platform', { value: platform })
      await status('--target', 'mine', '--json')
      expect(last().state).toBe('source_on_remote')
      const path = gh.mock.calls.at(-1)?.[1].env.PATH
      expect(path).not.toContain('fixture-only')
      expect(path.split(':').includes('/opt/homebrew/bin')).toBe(platform === 'darwin')
    } finally {
      Object.defineProperty(process, 'platform', previous)
    }
  },
)

it('reads the guest preview tip, pinned workflow and matching CI without claiming a live deployment', async () => {
  const { status, out, last, source, path, responses } = guestStatus()
  const git = vi.spyOn(vcs, 'git')
  expect(await status('--target', 'mine', '--json')).toBe(1)
  expect(last()).toMatchObject({
    state: 'source_on_remote',
    target: 'nate',
    revision,
    repositoryPushAccess: false,
    workflow: path,
    ci: {
      status: 'completed',
      conclusion: 'success',
      url: `https://github.com/${source}/actions/runs/12`,
    },
    deployment: 'unverified',
  })
  expect(last()).not.toHaveProperty('active')
  expect(gh.mock.calls.map(([args]) => args)).toEqual(
    [...responses.keys()].map((endpoint) => ['api', '--hostname', 'github.com', endpoint]),
  )
  for (const [, options] of gh.mock.calls) {
    expect(options.env.GH_PROMPT_DISABLED).toBe('1')
    expect(JSON.stringify(options.env)).not.toContain('fixture-only')
  }
  expect(JSON.stringify(out.mock.calls)).not.toContain('fixture-only')
  expect(git).not.toHaveBeenCalled()
  expect(fetch).not.toHaveBeenCalled()
})

it('never substitutes another branch, workflow, revision or repository for the matching push', async () => {
  const { status, last, responses, run, out, err } = guestStatus()
  const endpoint = [...responses.keys()].at(-1) as string
  responses.delete(endpoint)
  expect(await status()).toBe(1)
  expect(last().ci.status).toBe('unavailable')
  responses.set(endpoint, { workflow_runs: [] })
  expect(await status()).toBe(1)
  expect(last().ci.status).toBe('not_found')
  responses.set(endpoint, { workflow_runs: [{ ...run, status: 'in_progress', conclusion: null }] })
  expect(await status()).toBe(1)
  expect(last().ci.status).toBe('in_progress')
  out.mockClear()
  for (const patch of [
    { path: '.github/workflows/unrelated.yml' },
    { head_branch: 'preview/review' },
    { event: 'workflow_dispatch' },
    { head_sha: 'c'.repeat(40) },
    { repository: { full_name: 'other/repo' } },
    { head_repository: { full_name: 'other/repo' } },
    { id: 'fixture-only' },
    { conclusion: 'fixture-only' },
  ]) {
    responses.set(endpoint, { workflow_runs: [{ ...run, ...patch }] })
    expect(await status()).toBe(1)
    expect(err).toHaveBeenLastCalledWith(expect.stringContaining('expected preview run'))
  }
  expect(out).not.toHaveBeenCalled()
  expect(JSON.stringify([out.mock.calls, err.mock.calls])).not.toContain('fixture-only')
  expect(fetch).not.toHaveBeenCalled()
})

it('rejects guest identity, ref, workflow and pin mismatches before inspecting Actions', async () => {
  const { ctx, status, responses, out } = guestStatus()
  const [user, , ref, files, blob, actions] = [...responses.keys()]
  for (const [key, value] of [
    [user, { login: 'another' }],
    [ref, { ref: 'refs/heads/preview/review', object: { type: 'commit', sha: revision } }],
    [files, [responses.get(files), responses.get(files)].flat()],
    [blob, { ...Object(responses.get(blob)), content: Buffer.from('changed').toString('base64') }],
  ] as const) {
    const original = responses.get(key)
    responses.set(key, value)
    expect(await status()).toBe(1)
    responses.set(key, original)
  }
  expect(gh.mock.calls.some(([args]) => args.includes(actions))).toBe(false)
  gh.mockClear()
  delete ctx.executor.targets.nate.workflowSha256
  expect(await status()).toBe(1)
  expect(gh).not.toHaveBeenCalled()
  expect(out).not.toHaveBeenCalled()
})

it('guides a guest without a Review executor to the owner hub without any outside calls', async () => {
  const { ctx, status, last, out } = guestStatus()
  expect(await status('--target', 'review')).toBe(1)
  expect(last()).toMatchObject({
    target: 'review',
    state: 'owner_hub_required',
    deployment: 'unverified',
    next: expect.stringContaining('delivery status --target review'),
  })
  expect(last()).not.toHaveProperty('active')
  expect(await deployCli(['preview', '--target', 'review'], ctx)).toBe(1)
  expect(await status('--target', 'production')).toBe(1)
  expect(await status('--target', 'review', '--target', 'mine')).toBe(1)
  expect(out).toHaveBeenCalledTimes(1)
  expect(gh).not.toHaveBeenCalled()
  expect(fetch).not.toHaveBeenCalled()
})

it('uses the isolated guest hook, toolkit scanner and personal path rules when present', () => {
  const { root, executor } = fixture()
  const home = dirname(root)
  const remote = join(home, 'remote.git')
  const bin = join(home, '.local/bin')
  mkdirSync(bin, { recursive: true })
  const scanner = join(bin, 'gitleaks')
  writeFileSync(scanner, '#!/bin/sh\ntest "$1" = git && touch "$0.ran"\n', { mode: 0o700 })
  vi.stubEnv('HOME', home)
  vi.stubEnv('PATH', '/usr/bin:/bin')
  vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1')
  vi.stubEnv('GIT_CONFIG_GLOBAL', '/dev/null')
  const target = targets.elias
  const { sha, git } = checkout(root, target.branch)
  git('init', '-q', '--bare', '--template=', remote)
  const url = `https://github.com/${policy.source}.git`
  const local = vcs.git
  // Change only the transport. Git runs the actual hook in pushPreview's temporary bare repo.
  vi.spyOn(vcs, 'git').mockImplementation((cwd, args, input, env) => {
    const redirected = args.map((arg) => (arg === url ? remote : arg))
    return local(cwd, redirected, input, {
      ...(env ?? process.env),
      GIT_ALLOW_PROTOCOL: 'file',
      ST_HEAVY_LOCK_DIR: join(home, 'heavy-lane'),
    })
  })
  const push = () => {
    const head = git('rev-parse', 'HEAD')
    recordLocalCheck(root, head, { lane: 'acceptance', passed: true, results: [], ms: 1 })
    pushPreview(root, target, head, policy.source, executor.githubTokenFile)
  }
  const personal = join(home, '.config/git/secretguard')
  mkdirSync(personal, { recursive: true })
  writeFileSync(join(personal, 'denylist.txt'), 'file\n')
  writeFileSync(join(personal, 'allowlist.txt'), '')
  expect(push).toThrow(/outgoing history scan/)
  rmSync(join(personal, 'allowlist.txt'))
  expect(push).toThrow(/outgoing history scan/)
  rmSync(personal, { recursive: true })
  symlinkSync(join(home, 'missing'), personal)
  expect(push).toThrow(/outgoing history scan/)
  rmSync(personal)
  expect(git('--git-dir', remote, 'for-each-ref')).toBe('')

  push()
  const tip = () => git('--git-dir', remote, 'rev-parse', `refs/heads/${target.branch}`)
  expect(tip()).toBe(sha)
  expect(lstatSync(`${scanner}.ran`).isFile()).toBe(true)
  expect(lstatSync(personal, { throwIfNoEntry: false })).toBeUndefined()
  writeFileSync(join(root, '.env.local'), '')
  git('add', '.env.local')
  git('-c', 'user.name=Test', '-c', 'user.email=dev@example.org', 'commit', '-qm', 'Denied path')
  expect(push).toThrow(/outgoing history scan/)
  expect(tip()).toBe(sha)
})

it('rejects configuration collisions, actor overrides, repository secrets and diagnostic leakage', async () => {
  const { ctx, executor, root, err } = fixture()
  const run = () => deployCli(['status'], ctx)
  mockHub()
  executor.targets.review.worker = targets.production.worker
  expect(await run()).toBe(1)
  executor.targets.review.worker = targets.review.worker
  expect(await deployCli(['status', '--actor', 'nate'], ctx)).toBe(1)
  const original = executor.githubTokenFile
  executor.githubTokenFile = join(root, 'token')
  writeFileSync(executor.githubTokenFile, 'fixture-only', { mode: 0o600 })
  expect(await run()).toBe(1)
  expect(fetch).not.toHaveBeenCalled()
  executor.githubTokenFile = original
  executor.login = 'different'
  expect(await run()).toBe(1)
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => {
      throw new Error('fixture-only')
    }),
  )
  expect(await run()).toBe(1)
  expect(JSON.stringify(err.mock.calls)).not.toContain('fixture-only')
})

it('reports only validated status/history and restricts rollback to a version on that Worker', async () => {
  const { ctx, out } = fixture()
  const calls = mockHub()
  expect(await deployCli(['history', '--target', 'review'], ctx)).toBe(0)
  expect(JSON.parse(out.mock.calls[0][0])).toMatchObject({
    active: { version },
    versions: [{ version }, { version: current }],
  })
  expect(await deployCli(['rollback', '--target', 'review', '--version', current], ctx)).toBe(0)
  expect(calls.at(-1)).toMatchObject({
    action: 'rollback',
    version: current,
    revision: prior.revision,
    target: 'review',
  })
  expect(await deployCli(['rollback', '--version', current.replace('9', '1')], ctx)).toBe(1)
  expect(calls.at(-1)?.action).toBe('inspect')
  mockHub({ corrupt: true })
  expect(await deployCli(['status'], ctx)).toBe(1)
})

it('requires sole owner review, including production rollback, and refuses duplicate or unknown revisions', async () => {
  const { ctx, out } = fixture()
  const run = () => deployCli(['production', '--revision', revision], ctx)
  const wrong = mockHub({ reviewer: 'another' })
  expect(await run()).toBe(1)
  expect(await deployCli(['rollback', '--target', 'production', '--version', version], ctx)).toBe(1)
  expect(wrong).toEqual([])
  const duplicate = mockHub({ versions: [record, { ...prior, revision }] })
  expect(await run()).toBe(1)
  expect(await deployCli(['production', '--revision', 'f'.repeat(40)], ctx)).toBe(1)
  expect(duplicate.every((entry) => entry.action === 'inspect')).toBe(true)
  const calls = mockHub()
  expect(await run()).toBe(0)
  expect(calls.at(-1)).toMatchObject({
    action: 'production',
    revision,
    version,
    target: 'production',
  })
  expect(JSON.parse(out.mock.calls[0][0])).toMatchObject({
    state: 'owner_review_required',
    version,
    revision,
  })
})

it('binds staging to the current review artifact and unchanged production traffic before requesting approval', async () => {
  const { ctx, executor } = fixture()
  executor.stageFromReview = true
  const run = () => deployCli(['production', '--revision', revision], ctx)
  mockHub({ stage: true, duplicateReceipt: true })
  expect(await run()).toBe(1)
  const changed = mockHub({ stage: true, changed: true })
  expect(await run()).toBe(1)
  expect(changed.at(-1)?.action).toBe('stage')
  const calls = mockHub({ stage: true })
  expect(await run()).toBe(0)
  expect(calls.map((row) => [row.target, row.action])).toEqual([
    ['production', 'inspect'],
    ['review', 'inspect'],
    ['production', 'stage'],
    ['production', 'production'],
  ])
  expect(calls.at(-1)).toMatchObject({ revision, version })
})

it('rechecks authenticated actor, private target and actual run approval away from the guest', () => {
  const req = {
    project: policy.project,
    actor: 'elias',
    target: 'review',
    action: 'preview',
    revision,
    version: '',
    source: policy.source,
    ...targets.review,
  }
  expect(authorize(policy, req, login)).toBe('preview-review')
  expect(() => authorize(policy, req, 'collaborator')).toThrow()
  expect(() => authorize(policy, { ...req, target: 'nate', ...targets.nate }, login)).toThrow()
  expect(() => authorize(policy, { ...req, worker: targets.production.worker }, login)).toThrow()
  const prod = {
    ...req,
    action: 'production',
    version,
    target: 'production',
    ...targets.production,
  }
  expect(authorize(policy, prod, login)).toBe('production')
  expect(() => authorize(policy, { ...prod, action: 'stage' }, login)).toThrow()
  expect(() => authorize(policy, { ...prod, action: 'preview', version: '' }, login)).toThrow()
  const approval = {
    state: 'approved',
    user: { login: 'owner' },
    environments: [{ name: 'production' }],
  }
  expect(approved([], 'owner')).toBe(false)
  expect(approved([approval], 'other')).toBe(false)
  expect(approved([{ ...approval, state: 'rejected' }], 'owner')).toBe(false)
  expect(approved([{ ...approval, environments: [{ name: 'review' }] }], 'owner')).toBe(false)
  expect(approved([approval], 'owner')).toBe(true)
})

it('rehashes downloaded static content, rejecting links, live calls, alternate code and stale revisions', () => {
  const { root } = fixture()
  for (const file of ['about/index.html', 'churches/sample-1/index.html', 'dm-sans-license.txt']) {
    mkdirSync(dirname(join(root, file)), { recursive: true })
    writeFileSync(join(root, file), 'safe')
  }
  const index = join(root, 'index.html')
  const html = `<aside data-branch="preview/review" data-revision="${revision}"><code>${revision.slice(0, 8)}</code></aside><meta content="noindex, nofollow"><meta content="no-referrer">`
  const inspect = () => staticDigest(root, 'preview/review', revision)
  writeFileSync(index, html)
  const before = inspect()
  const photo = join(root, '_next/static/media/hero.abcd.jpg')
  mkdirSync(dirname(photo), { recursive: true })
  writeFileSync(photo, 'renamed text')
  expect(inspect).toThrow('Unexpected JPEG content')
  const jpeg = Buffer.from('ffd8ffe000040000ffd9', 'hex')
  writeFileSync(photo, jpeg)
  expect(inspect()).not.toBe(before)
  writeFileSync(join(root, 'unrelated.jpg'), jpeg)
  expect(inspect).toThrow('Unexpected static file')
  rmSync(join(root, 'unrelated.jpg'))
  rmSync(photo)
  writeFileSync(index, html + 'changed')
  expect(inspect()).not.toBe(before)
  writeFileSync(index, html + '/api/export')
  expect(inspect).toThrow()
  writeFileSync(index, html)
  expect(() => staticDigest(root, 'preview/elias', revision)).toThrow()
  writeFileSync(join(root, '_worker.js'), 'unsafe')
  expect(inspect).toThrow()
  rmSync(join(root, '_worker.js'))
  rmSync(index)
  symlinkSync(join(root, 'about/index.html'), index)
  expect(inspect).toThrow()
})

it('runs the isolated executor against provider fixtures, requires review and reads back exactly one active production version', () => {
  const { root } = fixture()
  writeFileSync(join(root, 'policy.json'), JSON.stringify(policy))
  const script = new URL('./deploy-executor.ts', import.meta.url)
  const inputs = {
    action: 'production',
    project: policy.project,
    actor: 'elias',
    target: 'production',
    revision,
    version,
    source: policy.source,
    ...targets.production,
  }
  // Exercise the standalone file with no runner credentials, local Git config or network.
  const mock = `
    import {writeFileSync} from 'node:fs'
    let active = '${current}'
    globalThis.fetch = async (url, init) => {
      const path = new URL(url).pathname + new URL(url).search
      const cf = result => Response.json({success:true,result})
      if (path.endsWith('/actions/runs/12/approvals'))
        return Response.json([{state:'approved',user:{login:process.env.REVIEWER},environments:[{name:'production'}]}])
      if (path.endsWith('/workers/scripts/website/subdomain')) return cf({enabled:false,previews_enabled:false})
      if (path.endsWith('/workers/scripts/website/deployments')) {
        if (init.method === 'POST') {
          writeFileSync('switch.json',init.body)
          active = JSON.parse(init.body).versions[0].version_id
        }
        return cf({deployments:[{versions:[{version_id:active,percentage:100}]}]})
      }
      if (path.endsWith('/workers/scripts/website/versions?deployable=true'))
        return cf({items:[{id:'${current}',created_on:'2026-01-02T00:00:00Z'},{id:'${version}',metadata:{created_on:'2026-01-03T00:00:00Z'}}]})
      if (path.endsWith('/workers/workers/website/versions?per_page=100'))
        return cf([{id:'${version}',annotations:{'workers/message':'aico ${revision} ${digest} 8'}}])
      throw new Error('Unexpected endpoint')
    }`
  const run = (extra: Record<string, string>) =>
    execFileSync(
      process.execPath,
      [
        '--experimental-strip-types',
        '--import',
        `data:text/javascript,${encodeURIComponent(mock)}`,
        script.pathname,
        'execute',
      ],
      {
        cwd: root,
        stdio: 'pipe',
        env: {
          GITHUB_RUN_ID: '12',
          GITHUB_REF: 'refs/heads/main',
          DEFAULT_BRANCH: 'main',
          GITHUB_RUN_ATTEMPT: '1',
          GITHUB_REPOSITORY: 'example/private-actions',
          GITHUB_ACTOR: login,
          GITHUB_TOKEN: 'fixture',
          CLOUDFLARE_API_TOKEN: 'fixture',
          CLOUDFLARE_ACCOUNT_ID: 'example',
          DEPLOY_ENVIRONMENT: 'production',
          DEPLOY_INPUTS: JSON.stringify(inputs),
          REVIEWER: 'owner',
          ...extra,
        },
      },
    )
  expect(() => run({ REVIEWER: 'another' })).toThrow()
  expect(() => run({ GITHUB_RUN_ATTEMPT: '2' })).toThrow()
  expect(() => run({ PREVIEW_ONLY: 'true' })).toThrow()
  // GitHub omits empty optional dispatch inputs from toJSON(inputs).
  run({
    DEPLOY_ENVIRONMENT: 'inspect-production',
    DEPLOY_INPUTS: JSON.stringify({
      ...inputs,
      action: 'inspect',
      revision: undefined,
      version: undefined,
    }),
  })
  const receipt = join(root, 'evidence.json')
  expect(JSON.parse(readFileSync(receipt, 'utf8'))).toMatchObject({
    action: 'inspect',
    revision: '',
    version: '',
    active: current,
  })
  rmSync(receipt)
  expect(() => readFileSync(join(root, 'switch.json'))).toThrow()
  run({})
  expect(JSON.parse(readFileSync(join(root, 'switch.json'), 'utf8'))).toEqual({
    strategy: 'percentage',
    versions: [{ version_id: version, percentage: 100 }],
  })
  expect(JSON.parse(readFileSync(join(root, 'evidence.json'), 'utf8'))).toMatchObject({
    active: version,
    versions: [
      { version: current, revision: null },
      { version, revision, sha256: digest, build: '8' },
    ],
  })
})
