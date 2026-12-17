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
  expect(request.mock.calls[0][0]).toBe('http://127.0.0.1:4040/api/projects/app/records')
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
