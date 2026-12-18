import type { TetherClient } from '@aico/tether-client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { registerAgentCoordination } from './agent-coordination'
import { registerGrantRoutes } from './grants'
import { descriptor, serveRoutes } from './testing'
import { UserDirectory } from './users'

const id = 'a'.repeat(32)
const project = 'shared'
const host = 'collab-test'
const owner = '11111111'
const agent = '22222222'
const ask = { action: 'request', target: agent }
const message = 'Please check the shared plan.'
const cleanup: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const close of cleanup.splice(0)) await close()
})

async function fixture() {
  const sessions = {
    [owner]: {
      ...descriptor({
        id: owner,
        projectId: 'tools',
        name: 'Coordinator',
        tool: 'codex',
        coordinator: true,
      }),
      visibility: 'owner',
    },
    [agent]: descriptor({ id: agent, projectId: project, host, tool: 'codex', name: 'Review' }),
  }
  const users = new UserDirectory({
    users: [
      { email: 'host@example.test', role: 'owner', name: 'Owner' },
      {
        email: 'guest@example.test',
        role: 'collaborator',
        name: 'Guest',
        permissions: {
          projects: [project],
          hosts: [host],
          interactiveTerminals: true,
          managePreviews: false,
          linkPeerHub: false,
        },
      },
    ],
    dedicatedHosts: { [host]: 'guest@example.test' },
  })
  const requests = vi.fn(async () => ({ body: { id: 'b'.repeat(12), sessionId: agent, host } }))
  const access = { state: 'pending', prove: true }
  const grant = vi.fn(async (body: Record<string, unknown>) => {
    if (body.op === 'list') return { requests: [], uses: [] }
    return body.op === 'coordination-approval'
      ? {
          id,
          grant: 'agent-coordination',
          reason: body.reason,
          state: 'pending',
          minutes: 1,
          expires: Math.floor(Date.now() / 1000) + 300,
        }
      : { state: access.state }
  })
  let links!: ReturnType<typeof registerAgentCoordination>
  const server = await serveRoutes((router) => {
    links = registerAgentCoordination(router, {
      host: 'main',
      users: () => users,
      store: { sessionOwner: () => null },
      tether: {
        getSession: async (key: string) => sessions[key as keyof typeof sessions],
        request: requests as unknown as TetherClient['request'],
      },
      grant,
      prove: async () => access.prove,
    })
    registerGrantRoutes(router, grant, links)
  })
  cleanup.push(async () => {
    links.end(owner)
    await server.close()
  })
  const call = (body: Record<string, unknown>, headers?: Record<string, string>) =>
    fetch(server.base + '/api/agent-coordination', {
      method: 'POST',
      headers,
      body: JSON.stringify({ session: owner, ...body }),
    })
  const incoming = (body: Record<string, unknown>, peer = host, generation = 'g1') =>
    links.remote(peer, {
      op: 'coordinate',
      generation,
      project,
      body: { session: agent, id, ...body },
    })
  return { access, call, requests, grant, incoming, links, sessions, users, base: server.base }
}

describe('live agent message links', () => {
  it('redeems a tray decision without waiting for either agent or scheduled maintenance', async () => {
    const { call, access, links, grant } = await fixture()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      await call(ask)
      access.state = 'confirmed'
      await vi.advanceTimersByTimeAsync(59_000)
      expect(links.active()).toMatchObject([{ id }])
      expect(grant.mock.calls.filter(([r]) => r.op === 'coordination-confirm')).toHaveLength(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('shows Stop immediately after approval and retires a changed run even without an end event', async () => {
    const { call, access, links, base, sessions } = await fixture()
    await call(ask)
    access.state = 'confirmed'
    const view = async () => (await fetch(base + '/api/grants')).json()
    expect(await view()).toMatchObject({ requests: [{ id, state: 'coordinating' }] })
    sessions[agent].generation = 'replacement'
    expect(await view()).toMatchObject({ requests: [] })
    expect(links.active()).toEqual([])
    sessions[agent].generation = 'g1'
    expect((await call({ action: 'read', id })).status).toBe(403)
  })

  it('requires an authenticated local coordinator and an allowed target', async () => {
    const { call, sessions, grant, access } = await fixture()
    expect((await call(ask, { origin: 'https://localhost' })).status).toBe(403)
    access.prove = false
    expect((await call(ask)).status).toBe(403)
    access.prove = true
    expect((await call({ ...ask, session: agent })).status).toBe(403)
    sessions[owner].coordinator = false
    expect((await call(ask)).status).toBe(403)
    sessions[owner].coordinator = true
    sessions[agent].projectId = 'private'
    expect((await call(ask)).status).toBe(403)
    sessions[agent].projectId = project
    sessions[agent].available = false
    expect((await call(ask)).status).toBe(403)
    expect(grant).not.toHaveBeenCalled()
  })
  it('binds a single consent to two runs and never pastes an agent-supplied message', async () => {
    const { access, call, grant, incoming, requests, links, base } = await fixture()
    expect(await (await call(ask)).json()).toMatchObject({
      id,
      state: 'pending',
      reason: expect.stringContaining('Guest'),
    })
    await call(ask)
    expect(grant.mock.calls.filter(([r]) => r.op === 'coordination-approval')).toHaveLength(1)
    expect((await call({ action: 'send', id, text: message })).status).toBe(403)
    expect(await incoming({ action: 'list' })).toEqual({ links: [] })
    expect(requests).not.toHaveBeenCalled()
    access.state = 'confirmed'
    await Promise.all([links.tick(), links.tick()])
    await expect(incoming({ action: 'read' }, 'different')).rejects.toMatchObject({ status: 403 })
    await expect(incoming({ action: 'read' }, host, 'old')).rejects.toMatchObject({ status: 403 })
    await expect(incoming({ action: 'request' })).rejects.toMatchObject({ status: 422 })
    expect((await call({ action: 'send', id, text: 'unsafe\x1b[2J' })).status).toBe(422)
    expect(await (await call({ action: 'send', id, text: message })).json()).toMatchObject({
      notice: 'queued',
    })
    expect(JSON.stringify(requests.mock.calls)).not.toContain(message)
    expect(await incoming({ action: 'read' })).toMatchObject({
      untrusted: true,
      messages: [{ text: message, from: owner }],
    })
    await incoming({ action: 'send', text: 'Report ready' })
    expect(await (await call({ action: 'read', id })).json()).toMatchObject({
      messages: [{ from: owner }, { from: agent, text: 'Report ready' }],
    })
    expect(await (await fetch(base + '/api/grants')).json()).toMatchObject({
      requests: [{ state: 'coordinating', id }],
    })
    expect(
      (await fetch(base + '/api/grants/revoke', { method: 'POST', body: JSON.stringify({ id }) }))
        .status,
    ).toBe(200)
    expect((await call({ action: 'read', id })).status).toBe(403)
    await expect(incoming({ action: 'send', text: 'late' })).rejects.toMatchObject({ status: 403 })
  })
  it.each(['denied', 'expired', 'revoked'])('closes a %s request', async (state) => {
    const { call, access, links } = await fixture()
    await call(ask)
    access.state = state
    await links.tick()
    expect(await (await call({ action: 'list' })).json()).toEqual({ links: [] })
  })
  it('fails closed during a disconnect and forgets a revoked pair when access returns', async () => {
    const { call, links, access, sessions, users } = await fixture()
    await call(ask)
    access.state = 'confirmed'
    await links.tick()
    sessions[agent].available = false
    expect((await call({ action: 'read', id })).status).toBe(403)
    expect(links.active()).toHaveLength(1)
    sessions[agent].available = true
    users.replace({ users: [{ role: 'owner', name: 'Owner', email: 'host@example.test' }] })
    await links.tick()
    expect(links.active()).toEqual([])
  })
  it('checks current generation, project access and session end for every exchange', async () => {
    const { call, links, access, sessions, users } = await fixture()
    await call(ask)
    access.state = 'confirmed'
    await links.tick()
    sessions[agent].generation = 'g2'
    expect((await call({ action: 'read', id })).status).toBe(403)
    sessions[agent].generation = 'g1'
    users.replace({ users: [{ role: 'owner', name: 'Owner', email: 'host@example.test' }] })
    expect((await call({ action: 'send', id, text: message })).status).toBe(403)
    links.end(agent, host)
    expect(links.active()).toEqual([])
  })
})
