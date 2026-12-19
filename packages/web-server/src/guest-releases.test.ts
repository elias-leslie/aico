import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { controlSocketPath } from '@aico/tether-client/term'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { guestReleaseReader, registerGuestReleases } from './guest-releases'
import { Router } from './http'
import type { RequestUser } from './users'

const host = 'collab-mac'
const base = '/api/collab/my-releases'
const path = base + '/' + host
const email = 'owner@example.test'
const digest = 'e'.repeat(64)
function pendingRead() {
  let resolve!: (value: unknown) => void
  const promise = new Promise<unknown>((done) => {
    resolve = done
  })
  return { promise, resolve }
}
const account = (): RequestUser => ({
  email,
  role: 'collaborator',
  mode: 'cloudflare-access',
  name: 'Guest',
  multiUser: true,
  permissions: {
    hosts: [host, 'collab-other'],
    projects: ['demo'],
    interactiveTerminals: true,
    linkPeerHub: true,
    managePreviews: false,
  },
})

it('reads a fresh dispatch snapshot even during an older list read and preserves source time', async () => {
  const pending = pendingRead()
  const current = {
    mode: 'manual',
    state: 'Current',
    checkedAt: '2026-01-01T00:00:00.000000+00:00',
  }
  const read = vi
    .fn()
    .mockReturnValueOnce(pending.promise)
    .mockResolvedValueOnce({ ...current, state: 'Deferred' })
  const list = guestReleaseReader(read)
  const roster = {
    machineFingerprint: 'b'.repeat(64),
    items: [
      {
        name: host,
        hostname: host,
        control: controlSocketPath(host),
        machineFingerprint: 'a'.repeat(64),
        state: 'connected',
      },
    ],
  }
  const now = () => Date.parse('2026-02-01')
  const earlier = list(roster, now)
  expect((await list(roster, now, host))[0]?.release?.state).toBe('Deferred')
  pending.resolve(current)
  expect((await earlier)[0]).toMatchObject({
    releaseObservedAt: now(),
    release: { checkedAt: '2026-01-01T00:00:00.000Z', state: 'Current' },
  })
})

describe('Own guest release controls', () => {
  let viewer: RequestUser
  let address: string, close: () => void
  const peer = () => ({
    peerHub: true,
    name: host,
    hostname: host,
    control: controlSocketPath(host),
    machineFingerprint: 'a'.repeat(64),
    state: 'connected',
  })
  let machine: ReturnType<typeof peer>
  const roster = vi.fn(async () => ({ machineFingerprint: 'b'.repeat(64), items: [machine] }))
  const run = vi.fn<NonNullable<Parameters<typeof registerGuestReleases>[1]['run']>>()
  const invite = () => ({
    device_slug: 'mac',
    enrolled_device: 'mac',
    email,
    domain_mode: 'host' as const,
    peer_hostname: host + '.example.test',
  })
  const current = {
    status: 200,
    data: { installKind: 'collab-guest', busySessions: 0, state: 'Current' },
  }
  let enrolled: ReturnType<Parameters<typeof registerGuestReleases>[1]['invites']>[number]
  beforeEach(async () => {
    viewer = account()
    machine = peer()
    enrolled = { ...invite(), status: 'setup' }
    vi.clearAllMocks()
    const router = new Router()
    registerGuestReleases(router, {
      localHostName: 'workstation',
      dedicatedHosts: () => ({ 'collab-other': email }),
      invites: () => [
        enrolled,
        { ...invite(), status: 'revoked', enrolled_device: 'other' },
        { ...invite(), status: 'paired', enrolled_device: 'other', email: 'other@example.test' },
      ],
      resolve: () => ({ ok: true, user: viewer }),
      roster,
      run,
    })
    const server = createServer((req, res) => {
      void router.handle(req, res, new URL(req.url ?? '/', address), viewer).then((found) => {
        if (!found) {
          res.statusCode = 404
          res.end()
        }
      })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    address = 'http://127.0.0.1:' + (server.address() as { port: number }).port
    close = () => {
      server.closeAllConnections()
      server.close()
    }
  })
  afterEach(() => close())
  const get = (suffix = path) => fetch(address + suffix)
  const post = (action: string, body: object) =>
    fetch(address + path + '/' + action, { method: 'POST', body: JSON.stringify(body) })
  it('lists only the VM the collaborator enrolled, without dialing a guest', async () => {
    expect(await (await get(base)).json()).toEqual({ hosts: [host] })
    expect(roster).not.toHaveBeenCalled()
    expect((await get(base + '/collab-other')).status).toBe(403)
    viewer.permissions.interactiveTerminals = false
    expect((await get()).status).toBe(403)
    viewer = account()
    viewer.permissions.linkPeerHub = false
    expect((await get()).status).toBe(403)
    viewer = account()
    viewer.permissions.hosts = []
    expect((await get()).status).toBe(403)
    viewer = account()
    viewer.role = 'owner'
    expect((await get()).status).toBe(403)
    expect(run).not.toHaveBeenCalled()
  })
  it('lists and checks the single granted VM on the shared site without a personal hostname', async () => {
    enrolled.peer_hostname = null
    expect(await (await get(base)).json()).toEqual({ hosts: [host] })
    run.mockResolvedValueOnce({ status: 202, data: { op: { action: 'check' } } })
    expect((await post('check', {})).status).toBe(200)
    expect(run.mock.calls[0][0]).toMatchObject({
      host,
      action: 'check',
      ownerHash: createHash('sha256').update(email).digest('hex'),
    })
  })
  it.each([
    { peer_hostname: null, device_slug: null },
    { peer_hostname: null, device_slug: 'other' },
    { peer_hostname: 'collab-other.example.test', device_slug: 'mac' },
  ])('rejects a missing or mismatched setup location %o', async (fields) => {
    Object.assign(enrolled, fields)
    expect(await (await get(base)).json()).toEqual({ hosts: [] })
    expect((await post('check', {})).status).toBe(403)
    expect(roster).not.toHaveBeenCalled()
    expect(run).not.toHaveBeenCalled()
  })
  it('does not let setup select between hosts, claim a fallback, or rely on wildcard access', async () => {
    viewer.permissions.hosts = 'all'
    expect((await get()).status).toBe(403)
    viewer.permissions.hosts = [host, 'collab-second']
    expect((await get()).status).toBe(403)
    enrolled.status = 'paired'
    expect(await (await get(base)).json()).toEqual({ hosts: [host] })
    enrolled.status = 'enrolled'
    expect((await get()).status).toBe(403)
    viewer = account()
    enrolled = {
      ...invite(),
      status: 'setup',
      enrolled_device: 'other',
      peer_hostname: 'collab-other.example.test',
    }
    expect((await get(base + '/collab-other')).status).toBe(403)
    enrolled = { ...invite(), status: 'setup', domain_mode: 'custom' }
    expect((await get()).status).toBe(403)
    enrolled = { ...invite(), status: 'setup', enrolled_device: null }
    expect((await get()).status).toBe(403)
    expect(run).not.toHaveBeenCalled()
  })
  it.each(['LIMA-Collab-Mac.local', 'COLLAB-MAC.internal'])(
    'matches qualified guest hostname %s',
    async (hostname) => {
      machine.hostname = hostname
      run.mockResolvedValueOnce(current)
      expect((await get()).status).toBe(200)
    },
  )
  it('shares concurrent reads, keeps a live viewer connected, and forgets the result after completion', async () => {
    const pending = pendingRead()
    run.mockReturnValueOnce(pending.promise)
    const tab = new AbortController()
    const first = fetch(address + path, { signal: tab.signal }).catch(() => null)
    const second = get()
    await vi.waitFor(() => expect(roster).toHaveBeenCalledTimes(2))
    expect(run).toHaveBeenCalledTimes(1)
    tab.abort()
    await first
    expect(run.mock.calls[0][1].aborted).toBe(false)
    pending.resolve(current)
    expect((await second).status).toBe(200)
    run.mockResolvedValueOnce({ status: 503 })
    expect((await get()).status).toBe(503)
    expect(run).toHaveBeenCalledTimes(2)
  })
  it('closes the pending Fleet read after the last tab leaves', async () => {
    const pending = pendingRead()
    run.mockReturnValueOnce(pending.promise)
    const tab = new AbortController()
    const read = fetch(address + path, { signal: tab.signal }).catch(() => null)
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1))
    tab.abort()
    await read
    await vi.waitFor(() => expect(run.mock.calls[0][1].aborted).toBe(true))
    pending.resolve(current)
  })
  it('does not reuse a pre-update status check for the post-update read', async () => {
    const pending = pendingRead()
    run
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValueOnce({ status: 202, data: { op: { action: 'update' } } })
      .mockResolvedValueOnce(current)
    const before = get()
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1))
    expect((await post('update', { digest })).status).toBe(200)
    const after = get()
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(3))
    pending.resolve(current)
    expect((await before).status).toBe(200)
    expect((await after).status).toBe(200)
  })
  it.each([
    { state: 'offline' },
    { hostname: 'workstation' },
    { hostname: 'lima-collab-mac-other.local' },
    { peerHub: false },
    { machineFingerprint: 'b'.repeat(64) },
    { machineFingerprint: '' },
    { control: '/other.sock' },
  ])('rejects an unverified route %o', async (change) => {
    Object.assign(machine, change)
    expect((await get()).status).toBe(409)
    expect(run).not.toHaveBeenCalled()
  })
  it('rechecks live permission after waiting on a roster', async () => {
    roster.mockImplementationOnce(async () => {
      viewer.permissions.linkPeerHub = false
      return { items: [machine], machineFingerprint: 'b'.repeat(64) }
    })
    expect((await post('check', {})).status).toBe(403)
    expect(run).not.toHaveBeenCalled()
  })
  it('leaves owner-only metadata on the guest and reports active sessions', async () => {
    run.mockResolvedValueOnce({
      status: 200,
      data: {
        installKind: 'collab-guest',
        state: 'Deferred',
        busySessions: 2,
        supportsLiveUpdate: true,
        installed: '9-abcd',
        queuedInstall: { id: '11-dcba', digest },
        pinReason: 'private',
        team: { projects: ['private'] },
        activeOp: { id: 'op', detail: 'private', status: 'running' },
      },
    })
    const result = await (await get()).json()
    expect(result).toMatchObject({
      busySessions: 2,
      supportsLiveUpdate: true,
      installed: '9-abcd',
      queuedInstall: { digest },
      activeOp: { status: 'running' },
    })
    expect(JSON.stringify(result)).not.toContain('private')
    expect(run).toHaveBeenCalledWith(
      expect.objectContaining({
        host,
        ownerHash: createHash('sha256').update(email).digest('hex'),
      }),
      expect.any(AbortSignal),
      expect.any(Number),
    )
  })
  it('allows only fixed actions and binds a mutation to the selected digest', async () => {
    expect((await post('rollback', {})).status).toBe(404)
    expect((await post('mode', {})).status).toBe(404)
    expect((await post('update', {})).status).toBe(422)
    expect((await post('install-when-idle', { digest: 'bad' })).status).toBe(422)
    expect(run).not.toHaveBeenCalled()
    for (const action of ['check', 'update', 'install-when-idle', 'cancel-install']) {
      run.mockResolvedValueOnce({
        status: 202,
        data: { op: { id: 'op', status: 'running', action } },
      })
      expect(
        await (await post(action, { digest, host: 'other', command: 'untrusted' })).json(),
      ).toEqual({ op: { id: 'op', action, status: 'running' } })
      expect(run).toHaveBeenLastCalledWith(
        {
          host,
          action,
          ownerHash: expect.any(String),
          digest: action === 'check' ? undefined : digest,
        },
        expect.any(AbortSignal),
        expect.any(Number),
      )
    }
  })
  it('honors the VM owner check and never replays a failed action', async () => {
    run.mockResolvedValueOnce({ status: 403 })
    expect((await get()).status).toBe(403)
    run.mockRejectedValueOnce(new Error('private'))
    const response = await post('update', { digest })
    expect(response.status).toBe(502)
    expect(await response.text()).not.toContain('private')
    expect(run).toHaveBeenCalledTimes(2)
  })
})
