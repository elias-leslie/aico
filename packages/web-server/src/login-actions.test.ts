import type { SessionDescriptor, TetherClient } from '@aico/tether-client'
import { afterEach, expect, it, vi } from 'vitest'
import { registerGrantRoutes } from './grants'
import { registerLoginActions } from './login-actions'
import { descriptor, serveRoutes } from './testing'
import { UserDirectory } from './users'

const session = 'aaaabbbb'
const local = '/api/logins/actions'
const message = '12345678-abcd-1234-abcd-000000000001'
const from = 'mail@example.test'
const target = { session, name: 'resend-demo', from, message }
const cleanup: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const close of cleanup.splice(0)) await close()
})
async function fixture(guest = false, state = new Map<string, string>()) {
  const host = 'collab-test'
  const user = { email: 'guest@example.test', name: 'Guest' }
  const users = new UserDirectory({
    users: [
      { email: 'owner@example.test', role: 'owner', name: 'Owner' },
      {
        ...user,
        role: 'collaborator',
        permissions: {
          projects: ['shared'],
          hosts: [host],
          interactiveTerminals: true,
          managePreviews: false,
          linkPeerHub: false,
        },
      },
    ],
    dedicatedHosts: { [host]: user.email },
  })
  const live: SessionDescriptor = {
    ...descriptor({
      id: session,
      projectId: 'shared',
      tool: 'codex',
      host: guest ? host : undefined,
    }),
    visibility: guest ? 'collaborator' : 'owner',
    workRole: null,
  }
  const access = { prove: true, stored: true, allowed: false, revision: 'first', state: 'pending' }
  const logins = {
    deliveryBinding: vi.fn(() => ({ allowed: access.allowed, revision: access.revision })),
    deliveryStatus: vi.fn(async () => 'delivered'),
  }
  let seq = 0
  const grant = vi.fn(async (body: Record<string, unknown>) =>
    body.op === 'login-approval'
      ? {
          grant: 'login-action',
          minutes: 1,
          expires: Math.floor(Date.now() / 1000) + 300,
          id: (++seq).toString(16).padStart(32, '0'),
          state: 'pending',
          reason: body.reason,
        }
      : body.op === 'revoke'
        ? { revoked: access.state === 'pending' ? 1 : 0 }
        : { state: access.state },
  )
  let actions!: ReturnType<typeof registerLoginActions>
  const server = await serveRoutes((router) => {
    actions = registerLoginActions(router, {
      host: 'main',
      users: () => users,
      store: {
        sessionOwner: () => (guest && access.stored ? user : null),
        meta: (key) => state.get(key) ?? null,
        setSessionState: (key, value) => {
          state.set('session_' + key, value)
        },
      },
      tether: {
        getSession: async () => live,
        listSessions: async () => [live],
        request: vi.fn() as unknown as TetherClient['request'],
      },
      grant,
      logins,
      prove: async () => access.prove,
    })
    registerGrantRoutes(router, grant, undefined, actions)
  })
  cleanup.push(async () => {
    await actions.shutdown()
    await server.close()
  })
  const post = (url: string, body: object) =>
    fetch(server.base + url, { method: 'POST', body: JSON.stringify(body) })
  const run = async (body: object = {}) => post(local + '/delivery-status', { ...target, ...body })
  const remote = (peer = host, generation = live.generation) =>
    actions.remote(peer, { op: 'login-action', body: target, generation, project: 'shared' })
  const list = async () =>
    (await (await fetch(server.base + local)).json()) as {
      actions: { id: string; scope: string; active: boolean }[]
    }
  return { access, live, logins, grant, actions, run, remote, post, list }
}
it('deduplicates requests and consumes one signed use even under concurrent calls', async () => {
  const { access, run, logins, grant, list } = await fixture()
  const [one, two] = await Promise.all([run(), run()])
  const { request } = (await one.json()) as { request: string }
  expect(request).toMatch(/^[a-f0-9]{32}$/)
  expect(await two.json()).toEqual({ state: 'pending', request })
  expect(grant.mock.calls.filter(([r]) => r.op === 'login-approval')).toHaveLength(1)
  const reason = String(grant.mock.calls[0][0].reason)
  for (const fact of [message, session, from, 'Once', 'main', 'shared', 'resend-demo'])
    expect(reason).toContain(fact)
  expect(logins.deliveryStatus).not.toHaveBeenCalled()
  access.state = 'confirmed'
  expect(await (await run({ request, from: 'other@example.test' })).json()).toEqual({
    state: 'closed',
  })
  const result = await Promise.all([run({ request }), run({ request })])
  expect(await Promise.all(result.map((r) => r.json()))).toContainEqual({
    state: 'checked',
    status: 'delivered',
  })
  expect(logins.deliveryStatus).toHaveBeenCalledTimes(1)
  expect((await list()).actions).toHaveLength(0)
  expect(await (await run({ request })).json()).toEqual({ state: 'closed' })
})
it('issues a fresh challenge for session use, binds the same message and stops immediately', async () => {
  const { access, run, post, grant, logins, list } = await fixture()
  const { request } = (await (await run()).json()) as { request: string }
  const result = await post(local + '/scope', { id: request, scope: 'session' })
  const { id } = (await result.json()) as { id: string }
  expect(id).toBeTruthy()
  expect(id).not.toBe(request)
  expect(grant).toHaveBeenCalledWith({ op: 'revoke', id: request })
  expect((await post(local + '/scope', { id: request, scope: 'session' })).status).toBe(403)
  access.state = 'confirmed'
  expect((await list()).actions).toMatchObject([{ id, active: true, scope: 'session' }])
  expect(grant).toHaveBeenCalledWith({
    op: 'login-approval',
    reason: expect.stringContaining('Recheck message ' + message),
  })
  expect(await (await run({ request })).json()).toMatchObject({ state: 'checked' })
  expect(await (await run({ request, message: message.slice(0, -1) + '2' })).json()).toEqual({
    state: 'closed',
  })
  expect(await (await run({ request })).json()).toMatchObject({ state: 'checked' })
  expect((await post('/api/grants/revoke', { id })).ok).toBe(true)
  expect(await (await run({ request })).json()).toMatchObject({ state: 'closed' })
  expect(logins.deliveryStatus).toHaveBeenCalledTimes(2)
})
it('cannot change duration after denial or revive a stale login', async () => {
  const { access, run, post, grant, list } = await fixture()
  const { request: id } = (await (await run()).json()) as { request: string }
  access.state = 'denied'
  expect((await post(local + '/scope', { id, scope: 'session' })).status).toBe(403)
  expect(grant.mock.calls.filter(([r]) => r.op === 'login-approval')).toHaveLength(1)
  access.state = 'pending'
  await run()
  access.revision = 'changed'
  expect((await list()).actions).toEqual([])
})
it.each(['denied', 'rotated', 'generation', 'ended', 'project', 'role'] as const)(
  'stops access on %s',
  async (change) => {
    const { access, run, live, logins, actions, list } = await fixture()
    const { request } = (await (await run()).json()) as { request: string }
    access.state = 'confirmed'
    if (change === 'denied') access.state = 'denied'
    if (change === 'rotated') access.revision = 'second'
    if (change === 'generation') live.generation = 'new'
    if (change === 'ended') actions.end(session)
    if (change === 'project') live.projectId = 'different'
    if (change === 'role') live.workRole = 'different'
    expect((await list()).actions).toHaveLength(0)
    expect(await (await run({ request })).json()).toMatchObject({ state: 'closed' })
    expect(logins.deliveryStatus).not.toHaveBeenCalled()
  },
)
it('uses existing permission without a prompt and rejects caller-supplied authority', async () => {
  const { access, run, grant, logins } = await fixture()
  access.allowed = true
  expect(await (await run()).json()).toEqual({ state: 'checked', status: 'delivered' })
  expect(grant).not.toHaveBeenCalled()
  expect((await run({ role: 'owner' })).status).toBe(422)
  expect((await run({ message: '../messages' })).status).toBe(422)
  access.prove = false
  expect((await run()).status).toBe(403)
  expect(logins.deliveryStatus).toHaveBeenCalledTimes(1)
})
it('binds Fleet requests to the authenticated peer, project, creator and live generation', async () => {
  const { access, run, remote, logins } = await fixture(true)
  expect((await run()).status).toBe(403)
  await expect(remote('other')).rejects.toThrow()
  await expect(remote('collab-test', 'stale')).rejects.toThrow()
  expect(await remote()).toMatchObject({ state: 'pending' })
  access.stored = false
  await expect(remote()).rejects.toThrow()
  expect(logins.deliveryStatus).not.toHaveBeenCalled()
})

it.each(['once', 'session'])(
  'keeps a signed %s check on the same verified recovery only',
  async (scope) => {
    const state = new Map<string, string>()
    const before = await fixture(false, state)
    const { request } = (await (await before.run()).json()) as { request: string }
    if (scope === 'session')
      expect((await before.post(local + '/scope', { id: request, scope })).ok).toBe(true)
    expect(state.size).toBe(0)
    before.access.state = 'confirmed'
    await before.actions.tick()
    await before.actions.shutdown()
    const after = await fixture(false, state)
    after.live.continuityPending = true
    after.live.generation = 'replacement'
    await after.actions.tick()
    expect((await after.run({ request })).status).toBe(403)
    after.live.continuityPending = false
    after.live.continuityGeneration = before.live.generation
    expect(await (await after.run({ request })).json()).toMatchObject({ state: 'checked' })
    expect(after.grant).not.toHaveBeenCalled()
    await after.actions.shutdown()
    const next = await fixture(false, state)
    expect(await (await next.run({ request })).json()).toMatchObject({
      state: scope === 'once' ? 'closed' : 'checked',
    })
    next.live.generation = 'replacement'
    expect((await next.list()).actions).toHaveLength(0)
    expect(state.get('session_actions')).toBe('[]')
  },
)
