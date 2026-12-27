import { afterEach, expect, it, vi } from 'vitest'
import { personalCli } from './personal-cli'

const mocks = vi.hoisted(() => ({ check: vi.fn(), owner: vi.fn() }))
vi.mock('./development-preview', () => ({
  personalPreviewRequest: (input: object) => input,
  runPersonalPreview: mocks.owner,
}))
vi.mock('./preview-source', () => ({ checkedTaskPreview: mocks.check }))
const revision = 'b'.repeat(40)
const version = '00000000-0000-0000-0000-000000000001'
const receipt = {
  actor: 'demo',
  target: 'demo',
  branch: 'preview/demo',
  project: 'example',
  source: 'example/file',
}
const guest = {
  actor: 'demo',
  reviewHub: { development: true, source: receipt.source, checkout: '/review' },
  executor: undefined,
  productionCheckout: undefined,
  productionGate: undefined,
}
const select = vi.fn(() => '/task')
const run = (args: string[], policy: Parameters<typeof personalCli>[3] = guest) =>
  personalCli(args, 'example', '/project', policy, 'http://localhost', select)
afterEach(() => {
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})
it('relays only the checked task, leaving the authenticated actor and destination to the hub', async () => {
  mocks.check.mockReturnValue({ branch: 'tasks/copy', revision })
  const result = { ...receipt, guestRevision: revision, treeSha: 'c'.repeat(40), state: 'dry_run' }
  const request = vi.fn(async (_url: string, _init: RequestInit) => Response.json(result))
  vi.stubGlobal('fetch', request)
  expect(await run(['preview', '--target', 'mine', '--dry-run'])).toEqual(result)
  expect(select).toHaveBeenCalledWith('/review')
  expect(mocks.check).toHaveBeenCalledWith('/task', receipt.source, 'demo')
  expect(request.mock.calls[0][0]).toBe(
    'http://localhost/api/projects/example/delivery/personal-preview',
  )
  expect(JSON.parse(String(request.mock.calls[0][1].body))).toEqual({
    op: 'personal-preview',
    project: 'example',
    source: receipt.source,
    action: 'check',
    branch: 'tasks/copy',
    revision,
  })
  expect(mocks.owner).not.toHaveBeenCalled()
})
it('supports inspection and explicit version rollback without requiring a working tree', async () => {
  const request = vi.fn()
  vi.stubGlobal('fetch', request)
  for (const cmd of ['status', 'history']) {
    request.mockResolvedValueOnce(Response.json({ ...receipt, state: 'observed' }))
    expect(await run([cmd, '--target', 'mine'])).toMatchObject({ state: 'observed' })
  }
  request.mockResolvedValueOnce(Response.json({ ...receipt, state: 'submitted', version }))
  expect(await run(['rollback', '--target', 'mine', '--version', version])).toMatchObject({
    version,
  })
  expect(mocks.check).not.toHaveBeenCalled()
  expect(select).not.toHaveBeenCalled()
})
it('leaves legacy, Review and production paths untouched and refuses malformed personal actions', async () => {
  const request = vi.fn()
  vi.stubGlobal('fetch', request)
  expect(
    await run(['preview', '--target', 'mine'], { ...guest, reviewHub: { source: receipt.source } }),
  ).toBeUndefined()
  for (const target of ['review', 'production'])
    expect(await run(['preview', '--target', target])).toBeUndefined()
  for (const args of [
    ['preview', '--component', 'schema'],
    ['preview'],
    ['preview', '--dry-run'],
    ['rollback', '--version', version],
    ['rollback'],
    ['history', '--dry-run'],
    ['status', '--version', version],
    ['preview', '--target', 'mine', '--target', 'mine'],
  ])
    await expect(run(args)).rejects.toThrow()
  expect(request).not.toHaveBeenCalled()
})
it('does not accept an unrelated receipt or retry after a lost response', async () => {
  const request = vi.fn()
  vi.stubGlobal('fetch', request)
  for (const mismatch of [
    { actor: 'other' },
    { branch: 'preview/review' },
    { target: 'production' },
    { state: 'submitted' },
    { project: 'wrong' },
  ]) {
    request.mockResolvedValueOnce(Response.json({ ...receipt, state: 'observed', ...mismatch }))
    await expect(run(['status'])).rejects.toThrow('verify')
  }
  request.mockRejectedValueOnce(new Error('disconnect'))
  await expect(run(['status'])).rejects.toThrow('verify')
  request.mockResolvedValueOnce(new Response('{'))
  await expect(run(['status'])).rejects.toThrow('verify')
  expect(request).toHaveBeenCalledTimes(7)
})

const executor = {
  repository: 'example/delivery',
  workflow: 'deploy.yml',
  development: { workflow: 'development.yml' as const },
  source: receipt.source,
  login: 'runner',
  githubTokenFile: '/fixture',
  ref: 'main',
  targets: {},
}

it('uses the selected local owner worktree and rejects a simultaneous guest route', async () => {
  const local = { ...guest, reviewHub: undefined, executor }
  mocks.check.mockReturnValue({ branch: 'task/edit', revision })
  const result = { ...receipt, guestRevision: revision, state: 'submitted' }
  mocks.owner.mockResolvedValueOnce(result)
  expect(await run(['preview', '--target', 'mine'], local)).toEqual(result)
  expect(select).toHaveBeenCalledWith('/project')
  const [input, peer, root, resolveActor] = mocks.owner.mock.calls[0]
  expect(input).toMatchObject({ action: 'preview', branch: 'task/edit', revision })
  expect(peer).toBeUndefined()
  expect(root).toBe('/task')
  expect(resolveActor()).toBe('demo')
  await expect(run(['preview'], { ...guest, executor })).rejects.toThrow('Use preview')
  expect(mocks.owner).toHaveBeenCalledTimes(1)
})

it.each(['elias', 'nate'])('keeps the existing %s route until enrolled', async (actor) => {
  const target = {
    hostname: `${actor}.seeyousunday.com`,
    worker: `seeyousunday-preview-${actor}`,
    branch: `preview/${actor}`,
  }
  const local = {
    ...guest,
    actor,
    reviewHub: undefined,
    executor: { ...executor, targets: { [actor]: target } },
  }
  const request = (args: string[]) =>
    personalCli(args, 'seeyousunday', '/project', local, null, select)
  for (const args of [
    ['status'],
    ['history', '--target', 'mine'],
    ['preview', '--target', 'mine'],
    ['preview', '--target', 'mine', '--dry-run'],
    ['rollback', '--target', 'mine', '--version', version],
  ])
    expect(await request(args)).toBeUndefined()
  expect(mocks.owner).not.toHaveBeenCalled()
  expect(select).not.toHaveBeenCalled()
  target.worker = `seeyousunday-development-${actor}`
  const result = {
    ...target,
    actor,
    project: 'seeyousunday',
    source: receipt.source,
    target: actor,
    state: 'observed',
  }
  mocks.owner.mockResolvedValueOnce(result)
  expect(await request(['status'])).toEqual(result)
})
