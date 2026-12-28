import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { agentName } from '@aico/shared/agent-name'
import { type SessionDescriptor, type TetherClient, TetherError } from '@aico/tether-client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { registerAgentCoordination } from './agent-coordination'
import { noticeStates, readPage } from './agent-mailbox'
import type { Wrap } from './agent-mailbox-store'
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
const directories: string[] = []
function state() {
  const dir = mkdtempSync(join(tmpdir(), 'aico-link-'))
  directories.push(dir)
  let saved: Buffer | undefined
  const wrap: Wrap = (op, input) => {
    if (op === 'encrypt') {
      saved = Buffer.from(input)
      return Buffer.from('credential stub')
    }
    if (!saved || input.toString() !== 'credential stub') throw new Error('Invalid credential')
    return Buffer.from(saved)
  }
  return Object.assign(new Map<string, string>(), {
    dir,
    runtime: join(dir, 'runtime'),
    wrap,
    maxBytes: Infinity,
  })
}
afterEach(async () => {
  for (const close of cleanup.splice(0)) await close()
  for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true })
})

async function fixture(guest?: GuestTeamClient, local = state()) {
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
  const deliveries = new Map<
    string,
    { id: string; sessionId: string; source: string; state: string }
  >()
  const receipts = vi.fn(async () => ({ body: { items: [...deliveries.values()] } }))
  const requests = vi.fn(async (_method: string, path: string, _body?: { source: string }) => {
    if (_method === 'GET') return receipts()
    const receiver = sessions[path.split('/')[3] as keyof typeof sessions]
    const body = {
      id: 'b'.repeat(12),
      sessionId: receiver.id,
      host: receiver.host,
      source: _body?.source ?? '',
      state: 'queued',
    }
    if (_method === 'POST') deliveries.set(body.id, body)
    return { body }
  })
  const otherOwner = { email: 'guest@example.test', name: 'Guest', machineScoped: false }
  const access = {
    missingPeer: 0,
    conflict: 'host_unavailable',
    state: 'pending',
    prove: true,
    stored: true,
  }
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
      mailboxDir: local.runtime,
      storageDir: local.dir,
      wrap: local.wrap,
      maxResponseBytes: local.maxBytes,
      receipts: () => ({ request: receipts as unknown as TetherClient['request'] }),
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
              access.missingPeer === 409 ? access.conflict : 'missing',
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
    deliveries,
    receipts,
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
  it('restores all unread notes after a reboot with no runtime directory', async () => {
    const local = state()
    const hub = await fixture(undefined, local)
    await hub.call(ask)
    hub.access.state = 'confirmed'
    await hub.links.tick()
    for (let i = 0; i < 24; i++) await hub.incoming({ action: 'send', text: message + i })
    await hub.links.shutdown()
    rmSync(local.runtime, { recursive: true, force: true })
    const restored = await fixture(undefined, local)
    const received = (await (await restored.call({ action: 'read', id })).json()) as {
      messages: { id: string; text: string; readAt: number }[]
    }
    expect(received.messages).toHaveLength(24)
    expect(received.messages[0]).toMatchObject({ text: message + '0', readAt: expect.any(Number) })
    const seen = await restored.incoming({ action: 'read' })
    expect(seen).toMatchObject({ messages: received.messages.slice(-20), partial: true })
  })

  it('preserves the oldest unread note even when another 20 follow it', async () => {
    const hub = await fixture()
    await hub.call(ask)
    hub.access.state = 'confirmed'
    await hub.links.tick()
    await hub.incoming({ action: 'send', text: 'unread original' })
    for (let i = 0; i < 20; i++) await hub.call({ action: 'send', id, text: 'update ' + i })
    expect(await (await hub.call({ action: 'list' })).json()).toMatchObject({
      links: [{ unread: 1 }],
    })
  })

  it('does not seal an empty window over inaccessible legacy storage', async () => {
    const local = state()
    const hub = await fixture(undefined, local)
    await hub.call(ask)
    hub.access.state = 'confirmed'
    await hub.links.tick()
    await hub.links.shutdown()
    rmSync(join(local.dir, id))
    const [pair] = JSON.parse(local.get('session_coordination')!)
    delete pair.sealed
    local.set('session_coordination', JSON.stringify([pair]))
    // ENOTDIR and EACCES are both hidden by existsSync.
    writeFileSync(local.runtime, 'blocked')
    const blocked = await fixture(undefined, local)
    expect((await blocked.call({ action: 'read', id })).status).toBe(503)
    expect(existsSync(join(local.dir, id))).toBe(false)
    await blocked.links.shutdown()
    rmSync(local.runtime)
    mkdirSync(local.runtime, { mode: 0o700 })
    writeFileSync(
      join(local.runtime, id),
      JSON.stringify({ messages: [{ id: 'original', from: agent, at: 2, text: message }] }),
      { mode: 0o600 },
    )
    const recovered = await fixture(undefined, local)
    expect(await (await recovered.call({ action: 'read', id })).json()).toMatchObject({
      messages: [{ text: message }],
    })
  })

  it('limits large hub responses to the capacity guaranteed on existing guests', () => {
    const messages = Array.from({ length: 350 }, (_, i) => ({
      id: String(i),
      at: i,
      text: 'a'.repeat(3600),
      from: owner,
    }))
    const result = readPage({ messages }, owner, project, new Map(), 10 * 1024 * 1024)
    expect(Buffer.byteLength(JSON.stringify(result.reply))).toBeLessThanOrEqual(1024 * 1024)
    expect(result.messages.filter((m) => m.readAt)).toHaveLength(result.reply.messages.length)
    expect(result.reply).toMatchObject({
      remainingUnread: messages.length - result.reply.messages.length,
    })
  })

  it('preserves an ambiguous Fleet miss until the owning guest confirms the session is gone', async () => {
    const local = state()
    const hub = await fixture(undefined, local)
    await hub.call(ask)
    hub.access.state = 'confirmed'
    await hub.links.tick()
    await hub.call({ action: 'send', id, text: message })
    hub.access.missingPeer = 404
    hub.receipts.mockRejectedValueOnce(new Error('Guest not yet connected'))
    await hub.links.tick()
    expect(hub.links.active()).toHaveLength(1)
    hub.receipts.mockRejectedValueOnce(new TetherError(404, 'not_found', {}))
    await hub.links.tick()
    expect(hub.links.active()).toEqual([])
    expect(existsSync(join(local.dir, id))).toBe(false)
  })

  it('migrates surviving private notes and receipts once, retaining identity and no plaintext copy', async () => {
    const local = state()
    const hub = await fixture(undefined, local)
    await hub.call(ask)
    hub.access.state = 'confirmed'
    await hub.links.tick()
    await hub.links.shutdown()
    const file = join(local.dir, id)
    const old = join(local.runtime, id)
    rmSync(file)
    const [pair] = JSON.parse(local.get('session_coordination')!)
    delete pair.sealed
    local.set('session_coordination', JSON.stringify([pair]))
    const note = { from: agent, id: 'legacy', at: 10, text: message, readAt: 20 }
    const unread = {
      from: owner,
      id: 'pending',
      at: 21,
      text: 'Sensitive delayed question',
      source: 'coordination:abcd',
      sourceKey: 'once',
    }
    mkdirSync(local.runtime, { mode: 0o700 })
    writeFileSync(old, JSON.stringify({ messages: [note, unread] }), { mode: 0o600 })
    const restored = await fixture(undefined, local)
    expect(existsSync(old)).toBe(false)
    expect(existsSync(join(local.dir, '.nobackup'))).toBe(true)
    expect(statSync(join(local.dir, 'data.cred')).mode & 0o777).toBe(0o600)
    expect(readFileSync(file).includes(message)).toBe(false)
    expect(local.get('session_coordination')).not.toContain(message)
    expect(
      await (
        await restored.call({ action: 'send', id, text: unread.text, sourceKey: 'once' })
      ).json(),
    ).toMatchObject({ duplicate: true, id: 'pending' })
    expect(restored.requests).not.toHaveBeenCalled()
    expect(await restored.incoming({ action: 'read' })).toMatchObject({
      messages: [note, { id: 'pending', text: unread.text, readAt: expect.any(Number) }],
    })
    await restored.links.shutdown()
    writeFileSync(old, JSON.stringify({ messages: [] }), { mode: 0o600 })
    const next = await fixture(undefined, local)
    expect(await next.incoming({ action: 'read' })).toMatchObject({
      messages: [note, { id: 'pending', readAt: expect.any(Number) }],
    })
    expect(existsSync(old)).toBe(false)
  })

  it('reminds only once per verified recipient recovery and outstanding batch, even across restarts', async () => {
    const local = state()
    const hub = await fixture(undefined, local)
    await hub.call(ask)
    hub.access.state = 'confirmed'
    await hub.links.tick()
    for (const text of [message, 'One more question.']) await hub.call({ action: 'send', id, text })
    await hub.links.shutdown()
    const fresh = await fixture(undefined, local)
    const peer = fresh.sessions[agent]
    fresh.access.missingPeer = 409
    fresh.access.conflict = 'identity_changed'
    await fresh.links.tick()
    fresh.access.missingPeer = 0
    peer.status = 'uncertain'
    await fresh.links.tick()
    peer.status = 'running'
    peer.generation = 'new'
    peer.continuityPending = true
    await fresh.links.tick()
    expect(fresh.links.active()).toHaveLength(1)
    expect(fresh.requests).not.toHaveBeenCalled()
    peer.continuityPending = false
    peer.continuityGeneration = 'g1'
    await Promise.all([fresh.links.tick(), fresh.links.tick()])
    await fresh.links.tick()
    expect(fresh.requests).toHaveBeenCalledTimes(1)
    expect(fresh.requests).toHaveBeenCalledWith(
      'POST',
      '/v1/sessions/' + agent + '/deliveries',
      expect.objectContaining({
        source: hub.requests.mock.calls[0][2]?.source,
        line: expect.stringContaining('coordinate list'),
      }),
    )
    expect(JSON.stringify(fresh.requests.mock.calls)).not.toContain(message)
    expect(fresh.grant).not.toHaveBeenCalled()
    await fresh.links.shutdown()
    const next = await fixture(undefined, local)
    Object.assign(next.sessions[agent], peer)
    await next.links.tick()
    expect(next.requests).not.toHaveBeenCalled()
    await next.incoming({ action: 'read' }, host, 'new')
    await next.call({ action: 'send', id, text: 'Thanks!' })
    next.sessions[agent].generation = 'another'
    await next.links.tick()
    expect(next.requests.mock.calls.map(([method]) => method)).toEqual(['DELETE'])
  })

  it('does not repeat a queued wake, or redrive an ambiguous recovery dispatch', async () => {
    const hub = await fixture()
    await hub.call(ask)
    hub.access.state = 'confirmed'
    await hub.links.tick()
    await hub.call({ action: 'send', id, text: message })
    const peer = hub.sessions[agent]
    peer.generation = 'second'
    peer.continuityGeneration = 'g1'
    await hub.links.tick()
    expect(hub.requests).toHaveBeenCalledTimes(1)
    hub.deliveries.clear()
    hub.requests.mockRejectedValueOnce(new Error('ambiguous'))
    peer.generation = 'third'
    await hub.links.tick()
    await hub.links.tick()
    expect(hub.requests).toHaveBeenCalledTimes(2)
    expect(await hub.incoming({ action: 'list' }, host, 'third')).toMatchObject({
      links: [{ unread: 1 }],
    })
  })

  it('acknowledges only the incoming notes that fit each remote read, including JSON escapes', async () => {
    const local = state()
    local.maxBytes = 800
    const hub = await fixture(undefined, local)
    await hub.call(ask)
    hub.access.state = 'confirmed'
    await hub.links.tick()
    const texts = Array.from({ length: 5 }, (_, i) => '☀"'.repeat(100) + i)
    for (const text of texts) await hub.call({ action: 'send', id, text })
    for (const [i, text] of texts.entries()) {
      const result = await hub.incoming({ action: 'read' })
      expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(local.maxBytes)
      expect(result).toMatchObject({
        messages: [{ text, readAt: expect.any(Number) }],
        remainingUnread: 4 - i,
      })
      expect(await hub.incoming({ action: 'list' })).toMatchObject({ links: [{ unread: 4 - i }] })
      expect(hub.requests.mock.calls.filter(([m]) => m === 'DELETE')).toHaveLength(i === 4 ? 1 : 0)
    }
  })

  it('batches large receipt lookups at the Tether protocol limit', async () => {
    const notes = Array.from({ length: 201 }, (_, n) => ({
      id: String(n),
      from: owner,
      at: n,
      text: message,
      source: 'coordination:abc',
      delivery: String(n).padStart(12, '0'),
    }))
    const request = vi.fn(async (_method: string, path: string) => {
      const refs = new URL(path, 'http://local').searchParams.getAll('ref')
      expect(refs.length).toBeLessThanOrEqual(100)
      return {
        body: {
          items: refs.map((id) => ({
            id,
            source: 'coordination:abc',
            sessionId: agent,
            state: 'delivered',
          })),
        },
      }
    })
    expect(
      (await noticeStates({ request: request as unknown as TetherClient['request'] }, notes, agent))
        .size,
    ).toBe(201)
    expect(request).toHaveBeenCalledTimes(3)
  })

  it('keeps a guest note and its silent read receipt through hub restarts', async () => {
    const local = state()
    let hub = await fixture(undefined, local)
    const guest = await fixture({ hosted: true, send: (input) => hub.links.remote(host, input) })
    await hub.call(ask)
    hub.access.state = 'confirmed'
    await hub.links.tick()
    const send = await guest.call({ action: 'send', session: agent, id, text: message })
    expect(send.ok).toBe(true)
    const read = () => guest.call({ action: 'read', session: agent, id }).then((r) => r.json())
    expect(await read()).toMatchObject({ messages: [{ text: message }] })
    const file = join(local.dir, id)
    expect(statSync(file).mode & 0o777).toBe(0o600)
    const source = hub.requests.mock.calls[0][2]?.source
    await hub.links.shutdown()
    expect(hub.requests.mock.calls.map(([method]) => method)).toEqual(['POST', 'GET'])
    hub = await fixture(undefined, local)
    expect(await (await hub.call({ action: 'list' })).json()).toMatchObject({
      links: [{ id, unread: 1, host }],
    })
    expect(hub.requests).not.toHaveBeenCalled()
    const delivered = (await (await hub.call({ action: 'read', id })).json()) as {
      messages: unknown[]
    }
    expect(delivered).toMatchObject({
      messages: [{ from: agent, text: message, readAt: expect.any(Number) }],
    })
    expect(hub.requests).toHaveBeenCalledWith(
      'DELETE',
      expect.stringContaining(encodeURIComponent(String(source))),
    )
    await hub.links.shutdown()
    hub = await fixture(undefined, local)
    expect(await read()).toMatchObject({ messages: delivered.messages })
    await hub.links.revoke(id)
    expect(existsSync(file)).toBe(false)
  })

  it('carries only signed links through hub and verified pane recovery without reauthorizing a replacement', async () => {
    const local = state()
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
    expect(await restored.incoming({ action: 'read' }, host, 'new')).toMatchObject({
      messages: [{ text: message, readAt: expect.any(Number) }],
    })
    expect((await restored.call({ action: 'send', id, text: message })).ok).toBe(true)
    expect(restored.grant).not.toHaveBeenCalled()
    delete peer.continuityGeneration
    expect((await restored.call({ action: 'send', id, text: message })).status).toBe(403)
    expect(local.get('session_coordination')).toBe('[]')
    const later = await fixture(undefined, local)
    expect(later.links.active()).toEqual([])
  })

  it('flags an unobservable peer without acknowledging, retrying or losing the queued handoff', async () => {
    const hub = await fixture()
    await hub.call(ask)
    hub.access.state = 'confirmed'
    await hub.links.tick()
    hub.sessions[agent].state = 'unknown'
    const list = async () => (await hub.call({ action: 'list' })).json()
    const read = async () => (await hub.call({ action: 'read', id })).json()
    const send = { action: 'send', id, text: message, sourceKey: 'unknown-wake' }
    const warning = { wakeWarning: expect.stringMatching(/unknown.*Team/) }
    expect(await list()).toMatchObject({ links: [{ peerState: 'unknown', awaitingRead: 0 }] })
    const sent = await (await hub.call(send)).json()
    expect(sent).toMatchObject({ notice: 'queued', ...warning })
    expect(await (await hub.call(send)).json()).toMatchObject({ duplicate: true, ...warning })
    expect(await read()).toMatchObject({ messages: [{ notice: 'queued' }], ...warning })
    expect(await list()).toMatchObject({ links: [{ unread: 0, awaitingRead: 1 }] })
    expect(await hub.incoming({ action: 'list' })).toMatchObject({
      selfWakeWarning: expect.stringContaining('Keep this session running'),
      links: [{ unread: 1, awaitingRead: 0 }],
    })
    hub.sessions[agent].state = 'working'
    expect(await hub.incoming({ action: 'list' })).not.toHaveProperty('selfWakeWarning')
    expect(await read()).not.toHaveProperty('wakeWarning')
    hub.sessions[agent].state = 'unknown'
    hub.deliveries.get('b'.repeat(12))!.state = 'delivered'
    expect(await read()).not.toHaveProperty('wakeWarning')
    expect(hub.requests).toHaveBeenCalledTimes(1)
    await hub.incoming({ action: 'read' })
    expect(await list()).toMatchObject({ links: [{ awaitingRead: 0 }] })
    expect(await read()).toMatchObject({ messages: [{ readAt: expect.any(Number) }] })
    expect(await (await hub.call(send)).json()).not.toHaveProperty('wakeWarning')
  })

  it('checks the receiving Tether on demand, preserves both directions and never requeues a duplicate', async () => {
    const local = state()
    const first = await fixture(undefined, local)
    await first.call(ask)
    first.access.state = 'confirmed'
    await first.links.tick()
    const send = { action: 'send', id, text: message, sourceKey: 'request-1' }
    const sent = (await (await first.call(send)).json()) as { id: string }
    expect(sent).toMatchObject({ notice: 'queued' })
    const receipt = first.deliveries.get('b'.repeat(12))!
    expect(first.receipts).not.toHaveBeenCalled()
    // Process loss, with no graceful shutdown.
    const hub = await fixture(undefined, local)
    const check = async () =>
      ((await (await hub.call({ action: 'read', id })).json()) as { messages: unknown[] }).messages
    expect(await check()).toMatchObject([{ notice: 'unconfirmed' }])
    hub.deliveries.set(receipt.id, receipt)
    expect(await check()).toMatchObject([{ notice: 'queued' }])
    receipt.state = 'delivered'
    receipt.sessionId = otherAgent
    expect(await check()).toMatchObject([{ notice: 'unconfirmed' }])
    receipt.sessionId = agent
    expect(await check()).toMatchObject([{ notice: 'delivered' }])
    expect((await check())[0]).not.toHaveProperty('readAt')
    receipt.state = 'dropped'
    expect(await check()).toMatchObject([{ notice: 'dropped' }])
    expect(await (await hub.call({ ...send, sourceKey: undefined })).json()).toMatchObject({
      id: sent.id,
      duplicate: true,
    })
    expect(hub.requests).not.toHaveBeenCalled()
    const received = await hub.incoming({ action: 'read' })
    expect(received).toMatchObject({ messages: [{ id: sent.id, readAt: expect.any(Number) }] })
    expect(hub.requests).toHaveBeenCalledTimes(1)
    const retry = (await (await hub.call(send)).json()) as { readAt: number }
    expect(retry).toMatchObject({ id: sent.id, duplicate: true, readAt: expect.any(Number) })
    expect((await hub.call({ ...send, text: 'different' })).status).toBe(422)
    expect(hub.requests).toHaveBeenCalledTimes(1)
    await hub.incoming({ action: 'send', text: 'Received, thanks.' })
    await hub.links.shutdown()
    const again = await fixture(undefined, local)
    expect(await (await again.call({ action: 'read', id })).json()).toMatchObject({
      messages: [
        { id: sent.id, readAt: retry.readAt },
        { from: agent, text: 'Received, thanks.' },
      ],
    })
    expect(again.requests).not.toHaveBeenCalled()
  })

  it('flags missing pre-upgrade history and keeps outstanding wakes until read or revocation', async () => {
    const local = state()
    let hub = await fixture(undefined, local)
    await hub.call(ask)
    hub.access.state = 'confirmed'
    await hub.links.tick()
    await hub.links.shutdown()
    const file = join(local.dir, id)
    rmSync(file)
    const [pair] = JSON.parse(local.get('session_coordination')!)
    delete pair.sealed
    local.set('session_coordination', JSON.stringify([pair]))
    hub = await fixture(undefined, local)
    expect(await hub.incoming({ action: 'read' })).toMatchObject({ partial: true, messages: [] })
    await hub.incoming({ action: 'send', text: 'oldest' })
    const old = hub.requests.mock.calls[0][2]?.source
    for (let i = 0; i < 20; i++) await hub.call({ action: 'send', id, text: 'update ' + i })
    expect(hub.requests).not.toHaveBeenCalledWith(
      'DELETE',
      expect.stringContaining(encodeURIComponent(String(old))),
    )
    const read = await hub.incoming({ action: 'read' })
    expect(read).toMatchObject({ partial: true, messages: expect.any(Array) })
    if (!('messages' in read) || !read.messages) throw new Error('missing history')
    expect(read.messages).toHaveLength(21)
    expect(read.messages[0].text).toBe('oldest')
    hub.sessions[agent].generation = 'replacement'
    expect((await hub.call({ action: 'read', id })).status).toBe(403)
    expect(existsSync(file)).toBe(false)
    expect((await fixture(undefined, local)).links.active()).toEqual([])
  })

  it.each(['missing', 'tampered', 'wrong link', 'missing key'])(
    'never falls back to stale plaintext for a %s sealed record',
    async (failure) => {
      const local = state()
      const hub = await fixture(undefined, local)
      await hub.call(ask)
      hub.access.state = 'confirmed'
      await hub.links.tick()
      await hub.incoming({ action: 'send', text: message })
      await hub.links.shutdown()
      const file = join(local.dir, id)
      const original = readFileSync(file)
      mkdirSync(local.runtime, { mode: 0o700 })
      writeFileSync(join(local.runtime, id), JSON.stringify({ messages: [] }), { mode: 0o600 })
      if (failure === 'missing') rmSync(file)
      if (failure === 'tampered') {
        original[original.length - 1] ^= 1
        writeFileSync(file, original)
      }
      if (failure === 'wrong link') {
        const [pair] = JSON.parse(local.get('session_coordination')!)
        pair.b.generation = 'changed'
        local.set('session_coordination', JSON.stringify([pair]))
      }
      if (failure === 'missing key') rmSync(join(local.dir, 'data.cred'))
      const next = await fixture(undefined, local)
      if (failure === 'wrong link') next.sessions[agent].generation = 'changed'
      expect((await next.call({ action: 'read', id })).status).toBe(503)
      expect((await next.call({ action: 'send', id, text: message })).status).toBe(503)
      if (failure !== 'missing') expect(readFileSync(file)).toEqual(original)
      expect(await next.links.revoke(id)).toBe(true)
      expect(existsSync(file)).toBe(false)
      expect(existsSync(join(local.runtime, id))).toBe(false)
    },
  )

  it('finishes interrupted link cleanup without restoring notes or touching unrelated files', async () => {
    const local = state()
    const hub = await fixture(undefined, local)
    await hub.call(ask)
    hub.access.state = 'confirmed'
    await hub.links.tick()
    await hub.incoming({ action: 'send', text: message })
    await hub.links.shutdown()
    local.set('session_coordination', '[]')
    writeFileSync(join(local.dir, 'another-file'), 'unrelated')
    mkdirSync(local.runtime, { mode: 0o700 })
    writeFileSync(join(local.runtime, id), 'orphan', { mode: 0o600 })
    const abandoned = join(local.dir, id + '.99999999.tmp')
    writeFileSync(abandoned, 'abandoned', { mode: 0o600 })
    const next = await fixture(undefined, local)
    expect(next.links.active()).toEqual([])
    expect(existsSync(join(local.dir, id))).toBe(false)
    expect(existsSync(join(local.dir, 'another-file'))).toBe(true)
    expect(existsSync(join(local.runtime, id))).toBe(false)
    expect(existsSync(abandoned)).toBe(false)
    expect(next.requests).not.toHaveBeenCalled()
  })

  it('prevents queued recovery work after access is lost during the receipt lookup', async () => {
    const local = state()
    const hub = await fixture(undefined, local)
    await hub.call(ask)
    hub.access.state = 'confirmed'
    await hub.links.tick()
    await hub.call({ action: 'send', id, text: message })
    const peer = hub.sessions[agent]
    peer.continuityGeneration = 'g1'
    peer.generation = 'new'
    hub.receipts.mockImplementationOnce(async () => {
      hub.users.replace({ users: [{ role: 'owner', name: 'Owner', email: 'host@example.test' }] })
      return { body: { items: [] } }
    })
    await hub.links.tick()
    expect(hub.requests.mock.calls.map(([method]) => method)).toEqual(['POST', 'DELETE'])
    expect(hub.links.active()).toEqual([])
    expect(existsSync(join(local.dir, id))).toBe(false)
  })

  it('keeps Stop available without overwriting an unreadable window or breaking the hub', async () => {
    const local = state()
    const hub = await fixture(undefined, local)
    await hub.call(ask)
    hub.access.state = 'confirmed'
    await hub.links.tick()
    await hub.links.shutdown()
    writeFileSync(join(local.dir, id), '{')
    const restored = await fixture(undefined, local)
    expect(await restored.incoming({ action: 'list' })).toMatchObject({
      links: [{ id, state: 'unavailable' }],
    })
    expect((await restored.call({ action: 'send', id, text: message })).status).toBe(503)
    expect(restored.requests).not.toHaveBeenCalled()
    expect(await restored.links.revoke(id)).toBe(true)
    expect(existsSync(join(local.dir, id))).toBe(false)
  })

  it('retains an accepted note through an ambiguous wake without retry or a false receipt', async () => {
    const local = state()
    const hub = await fixture(undefined, local)
    await hub.call(ask)
    hub.access.state = 'confirmed'
    await hub.links.tick()
    hub.requests.mockRejectedValueOnce(new Error('lost response'))
    const send = { action: 'send', text: message }
    expect(await hub.incoming(send)).toMatchObject({ notice: 'unconfirmed' })
    await hub.links.shutdown()
    const restored = await fixture(undefined, local)
    expect(await restored.incoming(send)).toMatchObject({ duplicate: true, notice: 'unconfirmed' })
    expect(await restored.incoming({ action: 'read' })).toMatchObject({
      messages: [{ text: message, notice: 'unconfirmed' }],
    })
    expect(restored.requests).not.toHaveBeenCalled()
    expect(await (await restored.call({ action: 'read', id })).json()).toMatchObject({
      messages: [{ readAt: expect.any(Number) }],
    })
    expect(restored.requests.mock.calls.map(([method]) => method)).toEqual(['DELETE'])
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

  it('keeps an approved guest link and unread note through exact recovery with the default audience', async () => {
    const local = state()
    const first = await fixture(undefined, local)
    await first.incoming({ action: 'request', target: otherAgent })
    first.access.state = 'confirmed'
    await first.links.tick()
    await first.other({ action: 'send', text: message })
    await first.links.shutdown()
    const hub = await fixture(undefined, local)
    const peer = hub.sessions[agent]
    peer.visibility = 'owner'
    peer.generation = 'recovered'
    peer.continuityPending = true
    await hub.links.tick()
    expect(hub.links.active()).toHaveLength(1)
    await expect(hub.incoming({ action: 'read' }, host, 'recovered')).rejects.toMatchObject({
      status: 403,
    })
    peer.continuityPending = false
    peer.continuityGeneration = 'g1'
    await hub.links.tick()
    expect(hub.links.active()).toHaveLength(1)
    await expect(hub.incoming({ action: 'read' }, host, 'g1')).rejects.toMatchObject({
      status: 403,
    })
    expect(await hub.other(ask)).toEqual({ id, state: 'active' })
    expect(
      await hub.incoming({ action: 'request', target: otherAgent }, host, 'recovered'),
    ).toEqual({ id, state: 'active' })
    expect(await hub.incoming({ action: 'list' }, host, 'recovered')).toMatchObject({
      links: [{ id, unread: 1 }],
    })
    expect(await hub.incoming({ action: 'read' }, host, 'recovered')).toMatchObject({
      messages: [{ text: message, readAt: expect.any(Number) }],
    })
    expect(
      await hub.incoming({ action: 'send', text: 'Follow up' }, host, 'recovered'),
    ).toMatchObject({ notice: 'queued' })
    expect(hub.grant).not.toHaveBeenCalled()
    peer.continuityGeneration = 'different'
    await hub.links.tick()
    expect(hub.links.active()).toEqual([])
  })

  it.each(['owner', 'machine grant', 'tool', 'work role', 'project', 'missing owner'])(
    'refuses recovery of an approved guest link with changed %s',
    async (change) => {
      const hub = await fixture()
      await hub.incoming({ action: 'request', target: otherAgent })
      hub.access.state = 'confirmed'
      await hub.links.tick()
      expect(hub.links.active()).toHaveLength(1)
      const run = hub.sessions[otherAgent]
      run.visibility = 'owner'
      run.generation = 'new'
      run.continuityGeneration = 'g1'
      if (change === 'owner') hub.otherOwner.email = 'other@example.test'
      if (change === 'machine grant') hub.otherOwner.machineScoped = true
      if (change === 'tool') run.tool = 'claude'
      if (change === 'work role') run.workRole = 'review'
      if (change === 'project') run.projectId = 'second'
      if (change === 'missing owner') hub.access.stored = false
      await hub.links.tick()
      expect(hub.links.active()).toEqual([])
    },
  )

  it('does not let a default audience open a new guest link even after recovery', async () => {
    const hub = await fixture()
    const peer = hub.sessions[agent]
    peer.visibility = 'owner'
    peer.generation = 'recovered'
    peer.continuityGeneration = 'g1'
    await expect(
      hub.incoming({ action: 'request', target: otherAgent }, host, 'recovered'),
    ).rejects.toMatchObject({ status: 403 })
    expect(hub.grant).not.toHaveBeenCalled()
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
    'coalesces per recipient, cancels on read or stop and preserves unread notices on shutdown (%s)',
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
      else {
        await links.shutdown()
        expect(requests).not.toHaveBeenCalledWith('DELETE', path(agent, reverse))
        expect(requests).not.toHaveBeenCalledWith('DELETE', path(owner, next))
        return
      }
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
      return {
        body: { id: 'b'.repeat(12), sessionId: agent, host, source: 'late', state: 'queued' },
      }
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
