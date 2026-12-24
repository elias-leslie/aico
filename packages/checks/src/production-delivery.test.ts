import { afterEach, expect, it, vi } from 'vitest'
import { type DispatchExecutor, productionDelivery, productionTarget } from './deploy'
import { productionCli, productionRequest } from './production-delivery'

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
