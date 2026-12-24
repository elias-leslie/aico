import { agentName } from '@aico/shared/agent-name'
import { type SessionDescriptor, type TetherClient, TetherError } from '@aico/tether-client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { registerAgentCoordination } from './agent-coordination'
import { registerGrantRoutes } from './grants'
import type { GuestTeamClient } from './guest-team'
import { descriptor, serveRoutes } from './testing'
import { UserDirectory } from './users'

const id = 'a'.repeat(32)
const project = 'shared'
const host = 'collab-test'
const owner = '11111111'
const agent = '22222222'
const otherAgent = '33333333'
const otherHost = 'collab-remote'
const ask = { action: 'request', target: agent }
const message = 'Please check the shared plan.'
const cleanup: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const close of cleanup.splice(0)) await close()
})

async function fixture(guest?: GuestTeamClient, local = new Map<string, string>()) {
  const sessions: Record<typeof owner | typeof agent | typeof otherAgent, SessionDescriptor> = {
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
    [agent]: {
      ...descriptor({
        id: agent,
        projectId: project,
        host: guest ? undefined : host,
        tool: 'codex',
        name: 'Review',
      }),
      visibility: 'collaborator',
    },
    [otherAgent]: {
      ...descriptor({ id: otherAgent, projectId: project, host: otherHost, tool: 'codex' }),
      visibility: 'collaborator',
    },
  }
  const users = new UserDirectory({
    users: [
      { email: 'host@example.test', role: 'owner', name: 'Owner' },
      ...['guest@example.test', 'other@example.test'].map((email) => ({
        email,
        role: 'collaborator' as const,
        name: 'Guest',
        permissions: {
          projects: [project, 'second'],
          hosts: [host, otherHost],
          interactiveTerminals: true,
          managePreviews: false,
          linkPeerHub: false,
        },
      })),
    ],
    dedicatedHosts: { [host]: 'guest@example.test' },
  })
  const requests = vi.fn(async (_method: string, path: string, _body?: { source: string }) => {
    const receiver = sessions[path.split('/')[3] as keyof typeof sessions]
    return { body: { id: 'b'.repeat(12), sessionId: receiver.id, host: receiver.host } }
  })
  const otherOwner = { email: 'guest@example.test', name: 'Guest', machineScoped: false }
  const access = { missingPeer: 0, state: 'pending', prove: true, stored: true }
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
      host: guest ? host : 'main',
      guest,
      users: () => users,
      store: {
        meta: (key) => local.get(key) ?? null,
        setSessionState: (key, value) => {
          local.set('session_' + key, value)
        },
        sessionOwner: (key) => {
          if (key === agent && access.stored) return { email: 'guest@example.test', name: 'Guest' }
          return key === otherAgent ? otherOwner : null
        },
      },
      tether: {
        listSessions: async () => Object.values(sessions),
        getSession: async (key: string) => {
          if (key === agent && access.missingPeer)
            throw new TetherError(
              access.missingPeer,
              access.missingPeer === 409 ? 'host_unavailable' : 'missing',
              {},
            )
          return sessions[key as keyof typeof sessions]
        },
        request: requests as unknown as TetherClient['request'],
      },
      grant,
      prove: async () => access.prove,
    })
    registerGrantRoutes(router, grant, links)
  })
  cleanup.push(async () => {
    links.end(owner)
    links.end(agent, host)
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
  const other = (body: Record<string, unknown>) =>
    incoming({ session: otherAgent, ...body }, otherHost)
  return {
    access,
    call,
    requests,
    grant,
    incoming,
    other,
    otherOwner,
    links,
    sessions,
    users,
    base: server.base,
  }
}

describe('live agent message links', () => {
  it('carries only signed links through hub and verified pane recovery without reauthorizing a replacement', async () => {
    const local = new Map<string, string>()
    const first = await fixture(undefined, local)
    await first.call(ask)
    expect(local.size).toBe(0)
    first.access.state = 'confirmed'
    await first.links.tick()
    expect((await first.call({ action: 'send', id, text: message })).ok).toBe(true)
    await first.links.shutdown()
    expect(local.get('session_coordination')).not.toContain(message)
    const restored = await fixture(undefined, local)
    for (const status of [404, 409]) {
      restored.access.missingPeer = status
      await restored.links.tick()
      expect((await restored.call({ action: 'send', id, text: message })).status).toBe(403)
      expect(restored.links.active()).toHaveLength(1)
    }
    restored.access.missingPeer = 0
    const peer = restored.sessions[agent]
    peer.generation = 'new'
    peer.continuityPending = true
    await restored.links.tick()
    expect((await restored.call({ action: 'send', id, text: message })).status).toBe(403)
    peer.continuityPending = false
    peer.continuityGeneration = 'g1'
    expect((await restored.call({ action: 'send', id, text: message })).ok).toBe(true)
    expect(restored.grant).not.toHaveBeenCalled()
    delete peer.continuityGeneration
    expect((await restored.call({ action: 'send', id, text: message })).status).toBe(403)
    expect(local.get('session_coordination')).toBe('[]')
    const later = await fixture(undefined, local)
    expect(later.links.active()).toEqual([])
  })

  it('requires local process proof before routing a guest request through the hub', async () => {
    const hub = await fixture()
    const guest = await fixture({ hosted: true, send: (input) => hub.links.remote(host, input) })
    const proposal = { action: 'request', session: agent, target: otherAgent }
    guest.access.prove = false
    expect((await guest.call(proposal)).status).toBe(403)
    expect(hub.grant).not.toHaveBeenCalled()
    guest.access.prove = true
    expect(await (await guest.call(proposal)).json()).toEqual({ id, state: 'pending' })
    expect(guest.grant).not.toHaveBeenCalled()
    hub.access.state = 'confirmed'
    await hub.links.tick()
    expect(await (await guest.call({ action: 'stop', session: agent, id })).json()).toEqual({
      stopped: true,
    })
    await expect(hub.other({ action: 'read' })).rejects.toMatchObject({ status: 403 })
  })

  it('resolves exact names on the hub and still checks host, owner and approval', async () => {
    const { incoming, otherOwner, grant } = await fixture()
    const name = agentName(otherAgent) ?? ''
    const proposal = { action: 'request', target: name.toLowerCase(), targetHost: otherHost }
    await expect(incoming({ ...proposal, targetHost: host })).rejects.toMatchObject({ status: 422 })
    const email = otherOwner.email
    otherOwner.email = 'another@example.test'
    await expect(incoming(proposal)).rejects.toMatchObject({ status: 422 })
    expect(grant).not.toHaveBeenCalled()
    otherOwner.email = email
    expect(await incoming(proposal)).toMatchObject({ state: 'pending' })
    expect(grant.mock.calls[0][0].reason).toContain(name)
  })

  it('uses one owner decision for a same-person guest handoff in either direction', async () => {
    const { access, grant, incoming, other, requests, links, sessions } = await fixture()
    const toOther = { action: 'request', target: otherAgent, targetHost: otherHost }
    const pending = { id, state: 'pending' }
    expect(await Promise.all([incoming(toOther), other(ask)])).toEqual([pending, pending])
    expect(await other(ask)).toEqual(pending)
    expect(grant.mock.calls.filter(([r]) => r.op === 'coordination-approval')).toHaveLength(1)
    const send = { action: 'send', text: message }
    await expect(incoming(send)).rejects.toMatchObject({ status: 403 })
    expect(requests).not.toHaveBeenCalled()
    access.state = 'confirmed'
    await links.tick()
    expect(await other(ask)).toEqual({ id, state: 'active' })
    expect(await incoming({ action: 'list' })).toMatchObject({ links: [{ id, peer: otherAgent }] })
    expect(await other({ action: 'list' })).toMatchObject({ links: [{ id, peer: agent }] })
    expect(await incoming(send)).toMatchObject({ notice: 'queued' })
    expect(await other({ action: 'read' })).toMatchObject({
      messages: [{ from: agent, text: message, readAt: expect.any(Number) }],
    })
    const receipt = await incoming({ action: 'read' })
    expect(receipt).toMatchObject({ messages: [{ text: message, readAt: expect.any(Number) }] })
    if (!('messages' in receipt)) throw new Error('Missing read receipt')
    expect(await other({ action: 'read' })).toMatchObject({ messages: receipt.messages })
    expect(await other({ action: 'send', text: 'Received, thanks.' })).toMatchObject({
      notice: 'silent',
    })
    expect(requests.mock.calls.filter(([method]) => method === 'POST')).toHaveLength(1)
    expect(await other({ action: 'send', text: 'Plan updated' })).toMatchObject({
      notice: 'queued',
    })
    expect(await incoming({ action: 'read' })).toMatchObject({
      messages: [
        { from: agent, text: message },
        { from: otherAgent, text: 'Received, thanks.' },
        { from: otherAgent, text: 'Plan updated' },
      ],
    })
    expect(JSON.stringify(requests.mock.calls)).not.toContain(message)
    sessions[agent].visibility = 'owner'
    await expect(other(send)).rejects.toMatchObject({ status: 403 })
    expect(links.active()).toEqual([])
  })

  it('rejects substituted senders, mismatched runs, projects, hosts and owners before proposing', async () => {
    const { incoming, links, grant, otherOwner, sessions, access } = await fixture()
    const request = { action: 'request', target: otherAgent }
    const denied = { status: 403 }
    await expect(incoming(request, otherHost)).rejects.toMatchObject(denied)
    await expect(incoming(request, host, 'old')).rejects.toMatchObject(denied)
    await expect(
      links.remote(host, {
        op: 'coordinate',
        project: 'second',
        generation: 'g1',
        body: { session: agent, ...request },
      }),
    ).rejects.toMatchObject(denied)
    await expect(incoming({ ...request, targetHost: host })).rejects.toMatchObject(denied)
    await expect(incoming({ ...request, target: owner })).rejects.toMatchObject(denied)
    access.stored = false
    await expect(incoming(request)).rejects.toMatchObject(denied)
    access.stored = true
    const target = sessions[otherAgent]
    target.projectId = 'second'
    await expect(incoming(request)).rejects.toMatchObject(denied)
    target.projectId = project
    target.host = host
    await expect(incoming(request)).rejects.toMatchObject(denied)
    target.host = otherHost
    otherOwner.machineScoped = true
    await expect(incoming(request)).rejects.toMatchObject(denied)
    otherOwner.machineScoped = false
    otherOwner.email = 'other@example.test'
    await expect(incoming(request)).rejects.toMatchObject(denied)
    otherOwner.email = 'host@example.test'
    await expect(incoming(request)).rejects.toMatchObject(denied)
    expect(grant).not.toHaveBeenCalled()
  })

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
  it.each(['stop', 'shutdown'])(
    'coalesces unread notices per recipient and retires them on read or %s',
    async (end) => {
      const { access, call, incoming, requests, links } = await fixture()
      await call(ask)
      access.state = 'confirmed'
      await links.tick()
      await incoming({ action: 'send', text: 'First' })
      await incoming({ action: 'send', text: 'Second' })
      await call({ action: 'send', id, text: 'Other direction' })
      const [first, second, reverse] = requests.mock.calls.map(([, , body]) => body?.source)
      expect(first).toMatch(/^coordination:/)
      expect(second).toBe(first)
      expect(reverse).not.toBe(first)
      const read = await call({ action: 'read', id })
      expect(await read.json()).toMatchObject({
        messages: [{ text: 'First' }, { text: 'Second' }, { text: 'Other direction' }],
      })
      const path = (session: string, source: string | undefined) =>
        `/v1/sessions/${session}/deliveries?source=${encodeURIComponent(String(source))}`
      expect(requests).toHaveBeenLastCalledWith('DELETE', path(owner, first))
      expect(requests).not.toHaveBeenCalledWith('DELETE', path(agent, reverse))
      await incoming({ action: 'send', text: 'Third' })
      const next = requests.mock.calls.at(-1)?.[2]?.source
      expect(next).not.toBe(first)
      if (end === 'stop') await incoming({ action: 'stop' })
      else await links.shutdown()
      expect(requests).toHaveBeenCalledWith('DELETE', path(agent, reverse))
      expect(requests).toHaveBeenCalledWith('DELETE', path(owner, next))
    },
  )

  it('retires a delayed enqueue even when a new unread message follows the read', async () => {
    const { access, call, incoming, requests, links } = await fixture()
    await call(ask)
    access.state = 'confirmed'
    await links.tick()
    requests.mockImplementationOnce(async () => {
      await incoming({ action: 'read' })
      await call({ action: 'send', id, text: 'Still unread' })
      return { body: { id: 'b'.repeat(12), sessionId: agent, host } }
    })
    await call({ action: 'send', id, text: 'Already read' })
    const [first, read, next, late] = requests.mock.calls
    expect(first[2]?.source).not.toBe(next[2]?.source)
    expect(late).toEqual(read)
    expect(late[0]).toBe('DELETE')
    expect(decodeURIComponent(late[1])).toContain(first[2]?.source)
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
