import { afterEach, expect, it, vi } from 'vitest'
import { teamWork } from './team-work'

const id = '12345678-1234-4234-8234-123456789abc'
const data = {
  source: 'team-work',
  title: 'Page',
  branch: 'mine',
  files: ['web/maps'],
  body: 'Review',
  status: 'active',
}
const claim = {
  kind: 'work',
  id,
  heads: [{ author: 'nate', version: 'first', state: 'applied', data }],
}
const paths = ['--branch', 'mine', '--path', 'web/maps/index.ts']
const start = ['start', '--title', 'Home', ...paths, '--topic', 'Design']
function setup(...records: (typeof claim)[]) {
  const out = vi.spyOn(console, 'log').mockImplementation(() => {})
  vi.spyOn(console, 'error').mockImplementation(() => {})
  const snapshot = {
    author: 'elias',
    enabled: true,
    canEdit: true,
    pending: 0,
    state: 'published',
    records,
  }
  const saves: { id: string; parents?: string[]; data: typeof data }[] = []
  const request = vi.fn(async (_url: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const body = init?.body && JSON.parse(String(init.body))
    if (body?.action === 'save') {
      saves.push(body)
      snapshot.records = [
        ...snapshot.records.filter((r) => r.id !== body.id),
        {
          kind: 'work',
          id: body.id,
          heads: [{ author: 'elias', version: 'next', state: 'published', data: body.data }],
        },
      ]
    }
    return Response.json(snapshot)
  })
  const run = (args: string[]) =>
    teamWork('app', args, { AICO_WEB_PORT: '4040', AICO_WEB_URL: 'https://other.invalid' }, request)
  return {
    run,
    request,
    saves,
    snapshot,
    result: () => JSON.parse(String(out.mock.calls.at(-1)?.[0])),
  }
}
afterEach(() => vi.restoreAllMocks())
it('sees browser notes and checks path segments, not siblings, even for another agent of the same author', async () => {
  const { run, request, result, saves } = setup(claim)
  expect(await run(['list'])).toBe(0)
  expect(result()).toMatchObject({
    localSnapshot: true,
    untrusted: true,
    work: [{ author: 'nate', files: ['web/maps'] }],
  })
  expect(request.mock.calls[0][0]).toBe('http://127.0.0.1:4040/api/projects/app/team/work')
  expect(await run(['check', ...paths])).toBe(1)
  expect(result().overlaps[0].id).toBe(id)
  expect(
    await run(['check', '--branch', 'mine', '--path', 'web/maps-old', '--path', 'web/header.ts']),
  ).toBe(0)
  expect(result().sameBranch).toHaveLength(1)
  expect(await run(start)).toBe(1)
  expect(saves).toHaveLength(0)
  const same = setup({ ...claim, heads: [{ ...claim.heads[0], author: 'elias' }] })
  expect(await same.run(start)).toBe(1)
  expect(same.saves).toHaveLength(0)
})
it('publishes the same signed note fields as the UI and finishes only the current head', async () => {
  const { run, saves, result, request } = setup()
  expect(await run(start)).toBe(0)
  const own = result().id
  expect(request).toHaveBeenCalledTimes(3)
  expect(saves[0]).toEqual({
    action: 'save',
    kind: 'work',
    id: own,
    data: { ...data, title: 'Home', files: ['web/maps/index.ts'], body: 'Design' },
  })
  expect(await run(['finish', '--id', own])).toBe(0)
  expect(saves[1]).toMatchObject({ id: own, parents: ['next'], data: { status: 'done' } })
})
it('distinguishes a conflict in another record from pending work on this device', async () => {
  const { run, saves, snapshot, result } = setup()
  Object.assign(snapshot, { state: 'conflict', syncState: 'applied' })
  expect(await run(start)).toBe(0)
  const own = result().id
  expect(await run(['finish', '--id', own])).toBe(0)
  Object.assign(snapshot, { syncState: 'saved', pending: 1 })
  expect(await run(start)).toBe(1)
  expect(saves).toHaveLength(2)
})
it('reports a competing claim arriving during sync, including the new local ID', async () => {
  const { run, request, result, snapshot } = setup()
  const send = request.getMockImplementation()
  if (!send) throw new Error('Missing mock transport')
  request
    .mockImplementationOnce(send)
    .mockImplementationOnce(send)
    .mockImplementationOnce(async () => {
      snapshot.records.push(claim)
      return Response.json(snapshot)
    })
  expect(await run(start)).toBe(1)
  expect(result()).toMatchObject({
    confirmed: true,
    id: expect.any(String),
    overlaps: [{ author: 'nate' }],
  })
})
it('never concludes that stale records are clear, never finishes another collaborator’s work, and rejects non-repository paths', async () => {
  const { run, snapshot, saves, request } = setup(claim)
  for (const path of ['/tmp', '../file', 'web/../../file', '*.ts', 'C:/Users'])
    expect(await run([...start, '--path', path])).toBe(2)
  expect(request).not.toHaveBeenCalled()
  expect(await run(['finish', '--id', id])).toBe(1)
  snapshot.records = []
  snapshot.state = 'blocked'
  expect(await run(start)).toBe(1)
  expect(saves).toHaveLength(0)
})

it('reads only the selected project work snapshot as the agent and checks overlaps locally without sending paths', async () => {
  const { request, snapshot, result } = setup(claim)
  const env = { AICO_WEB_PORT: '4040', AICO_WIDGET_ID: 'aico-widget-aabb1234' }
  const target = 'http://127.0.0.1:4040/api/projects/app/team/work'
  const run = (args: string[]) => teamWork('app', args, env, request)
  request.mockImplementation(async () =>
    Response.json({
      ...snapshot,
      hubSnapshot: true,
      canEdit: false,
      records: [{ ...claim, conflict: true }],
    }),
  )
  expect(await run(['list'])).toBe(0)
  expect(result()).toMatchObject({
    hubSnapshot: true,
    localSnapshot: false,
    work: [{ id, conflict: true }],
  })
  expect(request.mock.calls[0][0]).toBe(target + '?session=aabb1234')
  expect(await run(['check', ...paths])).toBe(1)
  expect(result()).toMatchObject({ clear: false, overlaps: [{ id, author: 'nate' }] })
  expect(request.mock.calls[1]).toEqual([
    target + '/check?session=aabb1234',
    { method: 'POST', redirect: 'error' },
  ])
  snapshot.state = 'off'
  expect(await run(['check', ...paths])).toBe(1)
  expect(result().confirmed).toBe(false)
  expect(result().clear).toBeUndefined()
  env.AICO_WIDGET_ID = 'unknown'
  expect(await run(['list'])).toBe(2)
  expect(request).toHaveBeenCalledTimes(3)
})

it('does not fall back to raw records after a refused Team work check', async () => {
  const { request, run } = setup()
  request.mockResolvedValueOnce(Response.json({}, { status: 403 }))
  await expect(run(['check', ...paths])).rejects.toThrow('Could not access signed records')
  expect(request).toHaveBeenCalledTimes(1)
})

it('binds claims, commits and partial releases to one proven session without falling back to raw records', async () => {
  const { request, snapshot, result } = setup()
  const env = { AICO_WEB_PORT: '4040', AICO_WIDGET_ID: 'aico-widget-aabb1234' }
  const run = (args: string[]) => teamWork('app', args, env, request)
  const revision = 'b'.repeat(40)
  const target = 'http://127.0.0.1:4040/api/projects/app/team/work/agent'
  request.mockImplementation(async () => Response.json({ ...snapshot, id, confirmed: true }))
  expect(await run(['claim', ...paths])).toBe(0)
  expect(result()).toMatchObject({ confirmed: true, id, overlaps: [] })
  expect(request.mock.calls[0][0]).toBe(target)
  expect(JSON.parse(String(request.mock.calls[0][1]?.body))).toEqual({
    action: 'claim',
    session: 'aabb1234',
    branch: 'mine',
    paths: ['web/maps/index.ts'],
  })
  expect(await run(['commit', '--revision', revision, ...paths])).toBe(0)
  expect(await run(['release', '--path', 'web/maps/index.ts'])).toBe(0)
  expect(await run(['release'])).toBe(0)
  expect(request.mock.calls.every(([url]) => url === target)).toBe(true)
  request.mockImplementation(async () =>
    Response.json({ ...snapshot, id, confirmed: true, records: [{ ...claim, id: 'foreign' }] }),
  )
  expect(await run(['claim', ...paths])).toBe(1)
  expect(result().overlaps[0].author).toBe('nate')
  request.mockImplementation(async () =>
    Response.json({ ...snapshot, id, confirmed: true, pending: 1 }),
  )
  expect(await run(['claim', ...paths])).toBe(1)
  expect(result().confirmed).toBe(false)
  expect(await run(['release', '--id', id])).toBe(2)
  expect(await run(['commit', '--revision', 'abc', ...paths])).toBe(2)
  expect(await run(['claim', ...paths, '--path', '../secret'])).toBe(2)
  env.AICO_WIDGET_ID = ''
  expect(await run(['claim', ...paths])).toBe(2)
  expect(request).toHaveBeenCalledTimes(6)
})

it('accepts dash-prefixed paths and clean commit evidence without accepting clean on claims', async () => {
  const { snapshot, request } = setup()
  const env = { AICO_WEB_PORT: '4040', AICO_WIDGET_ID: 'aabb1234' }
  request.mockImplementation(async () => Response.json({ ...snapshot, id, confirmed: true }))
  const args = ['--path', '-example.ts', '--branch', ' task ', '--clean']
  expect(await teamWork('app', ['claim', ...args], env, request)).toBe(2)
  expect(
    await teamWork('app', ['commit', '--revision', 'b'.repeat(40), ...args], env, request),
  ).toBe(0)
  expect(JSON.parse(String(request.mock.calls[0][1]?.body))).toMatchObject({
    branch: 'task',
    paths: ['-example.ts'],
    clean: true,
  })
})

it('distinguishes reported commits from exact, verified site deliveries in Team work list', async () => {
  const { request, run, snapshot, result } = setup()
  const commit = 'e'.repeat(40)
  const records = [
    { ...claim, heads: [{ ...claim.heads[0], data: { ...data, status: 'done', commit } }] },
  ]
  const deployment = { at: 100, target: 'review', guestRevision: commit, status: 'pending' }
  request.mockImplementation(async () =>
    Response.json({ ...snapshot, records, deliveries: [deployment] }),
  )
  expect(await run(['list'])).toBe(0)
  expect(result()).toMatchObject({
    work: [],
    changes: [{ commit, deployed: false }],
    deployments: [deployment],
  })
  deployment.status = 'verified'
  expect(await run(['list'])).toBe(0)
  expect(result().changes[0].deployed).toBe(true)
})

it('keeps literal route paths and allows only branch-scoped sync to ignore personal work', async () => {
  const { run, result } = setup(claim)
  const route = ['--path', 'web/maps/[slug]/[[...tab]]/index.ts']
  expect(await run(['check', '--branch', 'review', ...route])).toBe(1)
  expect(result().overlaps).toHaveLength(1)
  expect(await run(['check', '--branch', 'mine', ...route, '--same-branch'])).toBe(1)
  const sync = ['--branch', 'review', '--path', '.', '--same-branch']
  expect(await run(['check', ...sync])).toBe(0)
  expect(await run(['start', '--title', 'Update Review', ...sync])).toBe(0)
  expect(await run(['check', ...sync])).toBe(1)
})

it('the native hook uses the raw widget, never treats a local save as published and reports read-only access', async () => {
  const { snapshot, request, result } = setup()
  const run = () =>
    teamWork(
      'app',
      ['claim', '--hook', '--branch', 'preview/review', '--path', 'ops/private.ts'],
      { AICO_WEB_PORT: '4040', AICO_WIDGET_ID: 'aabb1234' },
      request,
    )
  request.mockResolvedValueOnce(
    Response.json({ ...snapshot, id, confirmed: false, state: 'saved', pending: 1 }),
  )
  expect(await run()).toBe(1)
  expect(JSON.parse(String(request.mock.calls[0][1]?.body))).toMatchObject({
    session: 'aabb1234',
    hook: true,
  })
  expect(result()).toMatchObject({ confirmed: false, pending: 1 })
  request.mockResolvedValueOnce(Response.json({ ...snapshot, readOnly: true, confirmed: false }))
  expect(await run()).toBe(1)
  expect(result()).toMatchObject({ readOnly: true, confirmed: false })
  const marker = 'Unshared files'
  request.mockResolvedValueOnce(
    Response.json({
      ...snapshot,
      sharedPaths: [marker],
      confirmed: false,
      records: [
        {
          ...claim,
          heads: [{ ...claim.heads[0], data: { ...data, files: [marker] } }],
        },
      ],
    }),
  )
  expect(await run()).toBe(1)
  expect(result().overlaps).toEqual([])
  expect(JSON.stringify(result())).not.toContain('ops/private.ts')
})
