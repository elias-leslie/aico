import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, onTestFinished, vi } from 'vitest'
import { type DispatchExecutor, productionDelivery, productionTarget } from './deploy'
import { productionCli, productionRequest } from './production-delivery'

vi.mock('node:timers/promises', () => ({ setTimeout: async () => {} }))

const src = 'Example/private'
const route = { op: 'production-delivery' as const, project: 'fixture', source: src }
const rev = 'f'.repeat(40)
const version = '11111111-1111-4111-8111-111111111111'
const peer = 'collab-fixture-home'
const executor: DispatchExecutor = {
  repository: 'Example/delivery',
  login: 'hub',
  source: src,
  workflow: 'deploy.yml',
  ref: 'main',
  githubTokenFile: '/missing/key',
  sourceTokenFile: '/missing/other',
  targets: {},
  reviewPeers: { [peer]: 'alice' },
  production: {
    branch: 'release/public',
    worker: 'fixture-production',
    hostname: 'fixture.org',
    workflow: 'production.yml',
    actors: ['bob', 'alice'],
    live: false,
    sources: { [peer]: { checkout: '/guest/project', sourceBase: rev, guestBase: rev } },
  },
}
const ctx = { project: 'fixture', root: '/fixture', actor: 'bob', executor }
afterEach(() => vi.unstubAllGlobals())

it('production calls cannot choose a peer, credential, dispatch workflow, cloud resource or URL', () => {
  for (const action of ['backup', 'backup-status', 'inspect']) {
    const call = { ...route, action }
    expect(productionRequest(call)).toEqual(call)
    for (const key of [
      'target',
      'peer',
      'actor',
      'worker',
      'url',
      'token',
      'extra',
      'revision',
      'version',
      'workflow',
      'hostname',
      'owner',
      'branch',
    ]) {
      expect(productionRequest({ ...call, [key]: 'bad' })).toBeUndefined()
    }
  }
  for (const action of ['stage', 'check', 'source', 'schema', 'rollback', 'production']) {
    expect(productionRequest({ ...route, action })).toBeUndefined()
    const request = {
      ...route,
      action,
      revision: rev,
      ...(['production', 'rollback'].includes(action) && { version }),
    }
    expect(productionRequest(request)).toEqual(request)
    expect(productionRequest({ ...request, run: -1 })).toBeUndefined()
    expect(productionRequest({ ...request, revision: 'main' })).toBeUndefined()
  }
  expect(productionRequest({ ...route, action: 'backup', run: 77 })).toBeUndefined()
})

it('explicit policy checks the live member alongside the pinned device, distinct workflow and delivery targets', () => {
  expect(productionTarget(ctx, 'alice', peer)).toMatchObject({ branch: 'release/public' })
  expect(productionTarget(ctx, 'bob')).toMatchObject({ hostname: 'fixture.org' })
  expect(() => productionTarget(ctx, 'bob', peer)).toThrow()
  expect(() => productionTarget(ctx, 'alice')).toThrow()
  expect(() => productionTarget(ctx, 'alice', 'unrelated')).toThrow()
  expect(() =>
    productionTarget({ ...ctx, executor: { ...executor, production: undefined } }, 'bob'),
  ).toThrow()
  expect(() =>
    productionTarget(
      {
        ...ctx,
        executor: {
          ...executor,
          targets: {
            review: {
              worker: 'fixture-production',
              hostname: 'review.fixture.org',
              branch: 'preview/review',
            },
          },
        },
      },
      'bob',
    ),
  ).toThrow()
})

it('the private staging policy blocks production writes even from a trusted developer', async () => {
  const fetcher = vi.fn()
  vi.stubGlobal('fetch', fetcher)
  for (const action of ['production', 'rollback', 'schema'] as const) {
    await expect(
      productionDelivery(
        ctx,
        'alice',
        peer,
        { ...route, action, revision: rev, version },
        () => {},
      ),
    ).rejects.toThrow(/pending approval/)
  }
  expect(fetcher).not.toHaveBeenCalled()
})

it('sends only the selected staged pair from an existing guest and polls the hub ticket', async () => {
  const expected = {
    ...route,
    project: 'seeyousunday',
    action: 'production',
    revision: rev,
    version,
  }
  const request = vi.fn(async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body))
    expect(body).toEqual(body.run ? { ...expected, run: 42 } : expected)
    return Response.json({
      ...expected,
      actor: 'alice',
      target: 'production',
      liveEnabled: false,
      ...(body.run
        ? { state: 'published', privatePreview: true, decisionUpdated: true, run: 55 }
        : { state: 'submitted', run: 42 }),
    })
  })
  vi.stubGlobal('fetch', request)
  const policy = {
    actor: 'alice',
    reviewHub: { source: src },
    productionCheckout: '/guest/project',
    executor: undefined,
    productionGate: undefined,
  }
  const result = await productionCli(
    ['production', '--revision', rev, '--version', version],
    'seeyousunday',
    '/',
    policy,
    'http://localhost',
    () => {
      throw Error('no new source push')
    },
  )
  expect(result).toMatchObject({
    state: 'published',
    privatePreview: true,
    decisionUpdated: true,
    run: 55,
  })
  expect(request).toHaveBeenCalledTimes(2)
  for (const key of ['privateLaunch', 'beforePublish', 'observe', 'liveEnabled', 'privatePreview'])
    expect(productionRequest({ ...expected, [key]: true })).toBeUndefined()
})

it('finds a lost private activation only by an exact, unique subsequent run and never dispatches', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'private-activation-'))
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
  const root = join(dir, 'source')
  mkdirSync(root)
  const githubTokenFile = join(dir, 'fixture')
  writeFileSync(githubTokenFile, 'fixture-only', { mode: 0o600 })
  const project = 'seeyousunday'
  const deliveryRevision = 'e'.repeat(40)
  const title = `aico-v1 production ${project} alice production fixture-production fixture.org ${rev} ${version}`
  const run = {
    id: 43,
    head_sha: deliveryRevision,
    head_branch: 'main',
    actor: { login: 'hub' },
    event: 'workflow_dispatch',
    path: '.github/workflows/production.yml',
    run_attempt: 1,
    display_title: title,
    status: 'completed',
    conclusion: 'failure',
  }
  let matches = [run]
  const fetcher = vi.fn(async (url: string, init: RequestInit) => {
    expect(init.method).toBe('GET')
    if (url.endsWith('/user')) return Response.json({ login: 'hub' })
    if (url.endsWith('/repos/Example/delivery'))
      return Response.json({
        full_name: executor.repository,
        private: true,
        archived: false,
        default_branch: 'main',
      })
    if (url.includes('/production.yml/runs?'))
      return Response.json({
        workflow_runs: [
          { ...run, id: 40 },
          { ...run, id: 47, head_sha: rev },
          { ...run, id: 49, display_title: title.replace('alice', 'bob') },
          ...matches,
        ],
      })
    if (url.endsWith('/runs/43')) return Response.json(run)
    throw Error('unexpected request')
  })
  vi.stubGlobal('fetch', fetcher)
  const recover = () =>
    productionDelivery(
      { ...ctx, root, project, executor: { ...executor, githubTokenFile } },
      'alice',
      peer,
      { ...route, project, action: 'production', revision: rev, version },
      () => {},
      { observe: { ticket: 42, deliveryRevision } },
    )
  await expect(recover()).resolves.toMatchObject({ state: 'failed', run: 43 })
  matches = []
  await expect(recover()).rejects.toThrow(/unique/)
  matches = [run, { ...run, id: 44 }]
  await expect(recover()).rejects.toThrow(/unique/)
  expect(fetcher.mock.calls.every(([, init]) => init.method === 'GET')).toBe(true)
})

it('backup status from a guest never schedules a capture or selects Review', async () => {
  const request = vi.fn(async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body))
    expect(body).toEqual({ ...route, action: 'backup-status' })
    return Response.json({
      target: 'production',
      project: 'fixture',
      actor: 'alice',
      source: src,
      state: body.action,
      recovery: { db: { state: 'ok' } },
    })
  })
  vi.stubGlobal('fetch', request)
  const policy = {
    actor: 'alice',
    reviewHub: { source: src },
    productionCheckout: '/guest/project',
    executor: undefined,
    productionGate: undefined,
  }
  const result = await productionCli(
    ['backup', '--target', 'production', '--status'],
    'fixture',
    '/',
    policy,
    'http://localhost',
    () => {
      throw Error('checkout is not needed')
    },
  )
  expect(result?.state).toBe('backup-status')
  expect(request).toHaveBeenCalledTimes(1)
  expect(request.mock.calls[0][0]).toBe('http://localhost/api/projects/fixture/delivery/production')
})
