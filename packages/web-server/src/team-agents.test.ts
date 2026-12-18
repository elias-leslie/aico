import { type SessionDescriptor, TetherClient } from '@aico/tether-client'
import { expect, it, onTestFinished, vi } from 'vitest'
import { WebStore } from './db'
import { type TeamAgentTether, teamAgents } from './team-agents'
import { type RequestUser, resolvePermissions, UserDirectory } from './users'

function peerFixture(receipts?: Parameters<typeof teamAgents>[5]) {
  const store = new WebStore(':memory:')
  onTestFinished(() => store.close())
  const host = 'collab-test'
  const session = {
    id: 'aabb1234',
    generation: 'one',
    host,
    tool: 'claude-code',
    projectId: 'app',
    status: 'running',
    available: true,
  } as SessionDescriptor
  const request = vi.fn(async (_method: string, path: string, _body?: unknown) => {
    if (path === '/v1/tools?host=' + host + '&availability=1')
      return {
        body: {
          defaultSlug: 'codex',
          items: [
            { slug: 'codex', deliveries: true },
            { slug: 'claude-code', deliveries: true },
            { slug: 'disabled', enabled: false, deliveries: true },
            { slug: 'shell', deliveries: false },
          ],
        },
      }
    if (path === '/v1/sessions') return { body: session }
    if (path.endsWith('/deliveries'))
      return { body: { id: '012345abcdef', sessionId: session.id, host } }
    throw new Error('Unexpected path ' + path)
  })
  const tether: TeamAgentTether = {
    listSessions: async () => [],
    getSession: async () => session,
    projects: async () => [{ id: 'app', name: 'App', root: '/guest/app' }],
    hostRoster: async () => ({
      hostname: 'workstation',
      items: [
        { name: host, hostname: host, state: 'connected' } as Awaited<
          ReturnType<TeamAgentTether['hostRoster']>
        >['items'][number],
      ],
    }),
    request: request as unknown as TeamAgentTether['request'],
  }
  const actor: RequestUser = {
    role: 'collaborator',
    mode: 'cloudflare-access',
    multiUser: true,
    name: 'Ada',
    email: 'ada@example.org',
    permissions: resolvePermissions('collaborator', { projects: ['app'], hosts: [host] }),
  }
  const work = vi.fn(() => [{ project: 'app', host, expiresAt: null }])
  const recheck = vi.fn(async () => {})
  const authorizeLaunch = vi.fn(() => recheck)
  const agents = teamAgents(
    tether,
    store,
    'workstation',
    () => new UserDirectory(null),
    {
      work,
      authorizeLaunch,
    },
    receipts,
  )
  return { store, host, request, session, agents, actor, work, recheck, authorizeLaunch }
}

it('launches the explicitly chosen tool on a project-scoped machine after rechecking its grant', async () => {
  const { host, request, agents, actor, work, recheck, authorizeLaunch, session } = peerFixture()
  const team = { id: 'app', scope: 'app:123', config: {} }
  expect(await agents.choices(team, actor)).toMatchObject({
    canStart: false,
    startOn: [host],
    launchTools: [{ host, tools: ['codex', 'claude-code'] }],
  })
  for (const tool of ['disabled', 'shell', 'unavailable'])
    await expect(agents.start('app', actor, () => {}, host, tool)).rejects.toMatchObject({
      status: 409,
    })
  await agents.start('app', actor, () => {}, host, 'claude-code')
  expect(authorizeLaunch).toHaveBeenCalledWith(actor, 'app', host)
  expect(recheck).toHaveBeenCalledOnce()
  expect(request.mock.calls.filter(([method]) => method === 'POST')).toEqual([
    [
      'POST',
      '/v1/sessions',
      expect.objectContaining({
        host,
        tool: 'claude-code',
        ownerEmail: actor.email,
        visibility: 'collaborator',
        allowedProjects: ['app'],
      }),
      expect.anything(),
    ],
  ])
  expect(await agents.session(team, session.id, session.generation, actor, host)).toBe(session)
  work.mockReturnValue([])
  await expect(
    agents.session(team, session.id, session.generation, actor, host),
  ).rejects.toMatchObject({ status: 403 })
})

it('sends a brief single-line preview only to the requester’s own agent and points to the scoped read/reply commands', async () => {
  const { agents, session, request } = peerFixture()
  const post = 'a'.repeat(64)
  const body = {
    threadId: 'b'.repeat(64),
    mode: 'review',
    text: 'Review profiles\n\u202e password=fixture-only ' + 'abc '.repeat(100),
  }
  await agents.deliver(session, 'app', post, undefined, body)
  await agents.deliver(session, 'app', post, 'alice', body)
  const [mine, shared] = request.mock.calls.map(([, , body]) => (body as { line: string }).line)
  expect(mine).toContain('Review profiles')
  expect(mine).not.toContain('fixture-only')
  expect(shared).toContain('collaborator alice')
  expect(shared).not.toContain('Review profiles')
  for (const line of [mine, shared]) {
    expect(line.length).toBeLessThanOrEqual(500)
    expect(line).not.toMatch(/[\p{C}\u2028\u2029]/u)
    expect(line).toContain('thread bbbbbbbbbbbb (review)')
    expect(line).toContain('st -P app team read --at ' + post + ' --agent')
    expect(line).toContain('st -P app team reply --at ' + post)
  }
})

it('skips a missing VM default and accepts a project-relative tool whose availability is unknown', async () => {
  const { agents, host, actor, request } = peerFixture()
  const inventory = {
    body: {
      defaultSlug: 'codex',
      items: [
        { slug: 'codex', deliveries: true, launchable: false },
        { slug: 'claude-code', deliveries: true, launchable: null },
      ],
    },
  }
  request.mockResolvedValueOnce(inventory)
  const team = { id: 'app', scope: 'app:123', config: {} }
  expect(await agents.choices(team, actor)).toMatchObject({
    launchTools: [{ host, tools: ['claude-code'] }],
  })
  request.mockResolvedValueOnce(inventory)
  await agents.start('app', actor, () => {}, host)
  expect(request.mock.calls.at(-1)).toEqual([
    'POST',
    '/v1/sessions',
    expect.objectContaining({ host, tool: 'claude-code' }),
    expect.anything(),
  ])
})

it('keeps remote receipts off the chat path, coalesces probes and stops at final delivery', async () => {
  let now = 1
  let ready!: () => void
  const changed = new Promise<void>((resolve) => {
    ready = resolve
  })
  const notify = vi.fn(ready)
  const { store, host, session, agents, actor, work } = peerFixture({
    notify,
    now: () => now,
    heartbeatMs: 5,
    pageSize: 2,
  })
  const team = { id: 'app', scope: 'app:123', config: {} }
  const post = 'a'.repeat(64)
  const delivery = 'abc012345678'
  const target = { agent: 'Claude', agentRole: 'agent', host }
  store.reserveTeamAgent(team.scope, post, 'request', 'room', actor.email!)
  store.setTeamAgentSession(team.scope, post, session.id, session.generation, target)
  store.confirmTeamAgent(team.scope, post, 'target', delivery)
  let release!: () => void
  const pause = new Promise<void>((resolve) => {
    release = resolve
  })
  const probe = vi.spyOn(TetherClient.prototype, 'request').mockImplementation(async () => {
    await pause
    return {
      status: 200,
      body: { id: delivery, sessionId: session.id, source: 'team:' + post, state: 'delivered' },
    }
  })
  onTestFinished(() => {
    probe.mockRestore()
  })
  const read = async () =>
    (await agents.receipts(team, 'room', actor, [post])).get(post)?.agentDelivery
  expect(await Promise.all([read(), read()])).toEqual(['unknown', 'unknown'])
  release()
  await changed
  expect(notify).toHaveBeenCalledWith(team.scope)
  now += 100
  expect(await read()).toBe('delivered')
  expect((await agents.receipts(team, 'different', actor, [post])).size).toBe(0)
  expect(probe).toHaveBeenCalledOnce()
  work.mockReturnValue([])
  expect(await read()).toBeUndefined()
  work.mockReturnValue([{ project: 'app', host, expiresAt: null }])
  await agents.acknowledge(team.scope, post, session.id)
  expect(await read()).toBe('read')
})
