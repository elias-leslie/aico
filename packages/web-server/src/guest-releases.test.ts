import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { controlSocketPath } from '@aico/tether-client/term'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { registerGuestReleases } from './guest-releases'
import { Router } from './http'
import type { RequestUser } from './users'

const host = 'collab-mac'
const base = '/api/collab/my-releases'
const path = base + '/' + host
const email = 'owner@example.test'
const digest = 'e'.repeat(64)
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
  const run = vi.fn<(args: unknown) => Promise<unknown>>()
  beforeEach(async () => {
    viewer = account()
    machine = peer()
    vi.clearAllMocks()
    const router = new Router()
    registerGuestReleases(router, {
      invites: () => [
        { status: 'setup', enrolled_device: 'mac', email },
        { status: 'revoked', enrolled_device: 'other', email },
        { status: 'paired', enrolled_device: 'other', email: 'other@example.test' },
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
  it.each([
    { state: 'offline' },
    { hostname: 'workstation' },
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
      expect(run).toHaveBeenLastCalledWith({
        host,
        action,
        ownerHash: expect.any(String),
        digest: action === 'check' ? undefined : digest,
      })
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
