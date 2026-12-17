import { generateKeyPairSync, randomUUID, sign } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { collabReleaseStatus } from './collab-release'
import { registerMaintenance } from './maintenance'
import { MAINTENANCE_API, type Operation } from './maintenance-link'
import { serveRoutes } from './testing'
import { UserDirectory } from './users'

const guest = 'collab-example'
const host = guest + '.example.test'
const hub = 'workstation'
const email = 'helper@example.test'
const project = 'demo'
const digest = '4'.repeat(64)
const owner = { email: 'owner@example.test', role: 'owner' as const, name: 'Owner' }
const helper = {
  email,
  name: 'Helper',
  role: 'collaborator' as const,
  permissions: {
    interactiveTerminals: false,
    managePreviews: false,
    linkPeerHub: false,
    hosts: [guest],
    projects: [project],
  },
}
const { privateKey, publicKey } = generateKeyPairSync('ed25519')
const manager = {
  guest,
  hub,
  project,
  email,
  publicKey: publicKey.export({ format: 'der', type: 'spki' }).toString('base64'),
  audience: 'a'.repeat(64),
}
describe('Ubuntu guest maintenance', () => {
  let home: string, clock: number, users: UserDirectory
  let api: Awaited<ReturnType<typeof serveRoutes>>, link: ReturnType<typeof registerMaintenance>
  const install = vi.fn(async () => {})
  const dispatch = vi.fn(async () => {})
  const snapshot = () => ({
    ...collabReleaseStatus(home, { hostName: guest }),
    availableDigest: digest,
    available: '8-abc',
    busySessions: 0,
    pinReason: 'private',
    mode: 'manual' as const,
  })
  const release = vi.fn(async () => snapshot() as ReturnType<typeof collabReleaseStatus>)
  const connect = async (local = guest) => {
    api = await serveRoutes((router) => {
      link = registerMaintenance(router, {
        host: local,
        home,
        users,
        publicHost: host,
        teamDomain: 'team.cloudflareaccess.com',
        audiences: { [host]: 'b'.repeat(64) },
        now: () => clock,
        release,
        dispatch,
        install,
        tools: async () => ['pi', 'codex'],
      })
    })
  }
  const post = async (route: string, body: object) =>
    fetch(api.base + MAINTENANCE_API + '/' + route, { method: 'POST', body: JSON.stringify(body) })
  const get = async () =>
    (await fetch(api.base + MAINTENANCE_API)).json() as Promise<{
      manager: { mode: string }
      pending: { id: string }
      configurationError?: string
    }>
  const grant = async (mode = 'approve', scopes = ['status', 'tools', 'updates']) => {
    const answer = await post('grant', { mode, scopes })
    expect(answer.status).toBe(200)
    clock++
  }
  const signed = (op: Operation, id = randomUUID()) => {
    const input = Buffer.from(
      JSON.stringify([
        'aico-guest-maintenance-v1',
        hub,
        guest,
        project,
        clock,
        id,
        op.action,
        op.digest ?? null,
        op.receipt ?? null,
      ]),
    )
    return {
      ...op,
      at: clock,
      hub,
      guest,
      project,
      id,
      signature: sign(null, input, privateKey).toString('base64url'),
    }
  }
  beforeEach(async () => {
    vi.clearAllMocks()
    home = mkdtempSync(join(tmpdir(), 'aico-maint-'))
    const dir = join(home, '.config/aico/maintenance')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'manager.json'), JSON.stringify(manager), { mode: 0o600 })
    users = new UserDirectory({ users: [owner, helper] })
    clock = Date.now()
    await connect()
  })
  afterEach(async () => {
    await api.close()
    rmSync(home, { recursive: true, force: true })
  })
  it('local owner and agent use the same fixed handlers, a configured link initially grants nothing', async () => {
    expect((await get()).manager).toMatchObject({ eligible: true, mode: 'off' })
    await expect(link.receive(signed({ action: 'tools' }))).rejects.toMatchObject({ status: 403 })
    expect((await post('run', { host: guest, action: 'shell' })).status).toBe(422)
    expect((await post('run', { host: guest, action: 'tools' })).status).toBe(200)
    expect(install).toHaveBeenCalledTimes(1)
    await api.close()
    await connect('workstation')
    expect((await post('run', { host: 'workstation', action: 'tools' })).status).toBe(403)
    expect(link.exchange).toBeUndefined()
  })
  it('approves exactly once, persists over restart and makes the result available to the requester', async () => {
    await grant()
    const intent = signed({ action: 'tools' })
    expect(await link.receive(intent)).toMatchObject({ state: 'pending' })
    expect(install).not.toHaveBeenCalled()
    await api.close()
    await connect()
    const { id } = (await get()).pending
    expect(id).not.toBe(intent.id)
    expect((await post('decision', { id: 'wrong', approve: true })).status).toBe(409)
    expect((await post('decision', { id, approve: true })).status).toBe(200)
    await expect(link.receive(intent)).rejects.toMatchObject({ status: 409 })
    expect((await post('decision', { id, approve: true })).status).toBe(409)
    expect(await link.receive(signed({ action: 'status', receipt: intent.id }))).toMatchObject({
      state: 'completed',
    })
    expect(install).toHaveBeenCalledTimes(1)
  })
  it('denial, expiry, revocation and removal void outstanding operations', async () => {
    await grant()
    for (const action of ['deny', 'expire', 'off', 'remove']) {
      await link.receive(signed({ action: 'check' }))
      const { id } = (await get()).pending
      if (action === 'deny')
        expect((await post('decision', { id, approve: false })).status).toBe(200)
      if (action === 'expire') clock += 16 * 60_000
      if (action === 'off') {
        await grant('off', [])
        await grant()
      }
      if (action === 'remove') users.replace({ users: [owner] })
      expect((await post('decision', { id, approve: true })).status).toBe(409)
    }
    expect(dispatch).not.toHaveBeenCalled()
    expect((await get()).manager.mode).toBe('off')
  })
  it('scopes standing access to the allowed set and redacts sensitive release and user details', async () => {
    await grant('standing', ['status'])
    await expect(link.receive(signed({ action: 'tools' }))).rejects.toMatchObject({ status: 403 })
    const result = await link.receive(signed({ action: 'status' }))
    expect(result).toMatchObject({ state: 'completed', status: { tools: ['pi', 'codex'], digest } })
    expect(JSON.stringify(result)).not.toMatch(/private|@example|pinReason|toolkitHash/)
    users.replace({
      users: [owner, { ...helper, permissions: { ...helper.permissions, hosts: [] } }],
    })
    await expect(link.receive(signed({ action: 'status' }))).rejects.toMatchObject({ status: 403 })
    expect((await get()).manager.mode).toBe('off')
  })
  it('rejects changes to an already signed release and protects guests with busy sessions, pins and queues', async () => {
    await grant('standing')
    const request = signed({ action: 'install', digest })
    await expect(link.receive({ ...request, digest: 'a'.repeat(64) })).rejects.toMatchObject({
      status: 403,
    })
    for (const overrides of [
      { mode: 'pinned' as const },
      { busySessions: 1 },
      { availableDigest: '3'.repeat(64) },
      { queuedInstall: { id: 'newer', digest } },
    ]) {
      release.mockResolvedValueOnce({ ...snapshot(), ...overrides })
      await expect(link.receive(signed({ action: 'install', digest }))).rejects.toMatchObject({
        status: 409,
      })
    }
    expect(dispatch).not.toHaveBeenCalled()
    expect(await link.receive(request)).toMatchObject({ state: 'started' })
    expect(dispatch).toHaveBeenCalledWith('update', digest, expect.any(Function))
    await api.close()
    await connect()
    await expect(link.receive(request)).rejects.toMatchObject({ status: 409 })
  })
  it('rechecks delegated authority after async preflight', async () => {
    await grant('standing')
    release.mockImplementationOnce(async () => {
      link.clear(email)
      return snapshot()
    })
    await expect(link.receive(signed({ action: 'tools' }))).rejects.toMatchObject({ status: 403 })
    expect(install).not.toHaveBeenCalled()
  })

  it('an expired approval cannot approve a different action with the same sender ID', async () => {
    await grant()
    const req = signed({ action: 'status' })
    await link.receive(req)
    const { id } = (await get()).pending
    clock += 16 * 60_000
    await link.receive(signed({ action: 'tools' }, req.id))
    expect((await post('decision', { id, approve: true })).status).toBe(409)
    expect(install).not.toHaveBeenCalled()
  })
  it('malformed profiles disable the exchange without preventing local startup', async () => {
    await api.close()
    writeFileSync(join(home, '.config/aico/maintenance/manager.json'), '{')
    await connect()
    expect(link.exchange).toBeUndefined()
    expect((await get()).configurationError).toMatch(/unavailable/)
    expect((await post('run', { host: guest, action: 'status' })).status).toBe(200)
  })
  it('clears a mixed-case grant before the same collaborator can be added back', async () => {
    await api.close()
    writeFileSync(
      join(home, '.config/aico/maintenance/manager.json'),
      JSON.stringify({ ...manager, email: email.toUpperCase() }),
    )
    await connect()
    await grant('standing')
    users.replace({ users: [owner] })
    link.clear(email)
    users.replace({ users: [owner, helper] })
    await expect(link.receive(signed({ action: 'tools' }))).rejects.toMatchObject({ status: 403 })
  })
})
