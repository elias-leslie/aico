import { generateKeyPairSync } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { loadIdentity, publicKeyOf } from '../identity'
import { readSettings } from '../settings'
import { approvePin, type Pin, readPins } from '../trust'
import { enrollmentBody, enrollmentQuestion, runFleet } from './fleet-cli'
import { TEST_PORTS } from './testing'

vi.mock('node:os', async (original) => ({
  ...(await original<typeof import('node:os')>()),
  hostname: () => 'collab-guest',
}))
vi.mock('../trust', async (original) => ({
  ...(await original<typeof import('../trust')>()),
  readPins: vi.fn(() => []),
  approvePin: vi.fn(),
}))
vi.mock('../identity', async (original) => ({
  ...(await original<typeof import('../identity')>()),
  loadIdentity: vi.fn(),
}))

const cleanups: string[] = []
afterEach(() => {
  vi.unstubAllEnvs()
  vi.resetAllMocks()
  for (const dir of cleanups.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'fleet-manager-'))
  cleanups.push(dir)
  const file = join(dir, 'fleet.json')
  const request = join(dir, 'manager.json')
  const socket = join(dir, 'control.sock')
  vi.stubEnv('XDG_RUNTIME_DIR', dir)
  vi.stubEnv('XDG_CONFIG_HOME', dir)
  vi.stubEnv('AICO_FLEET_CONFIG', file)
  const pin: Pin = {
    name: 'manager',
    publicKey: publicKeyOf(generateKeyPairSync('ed25519').publicKey),
    role: 'collaborator',
    manage: { guest: 'collab-guest', expiresAt: null },
  }
  writeFileSync(request, JSON.stringify(pin))
  const config = {
    machine: 'collab-guest',
    stateDir: dir,
    allowlist: join(dir, 'pins.json'),
    listen: { address: '127.0.0.1', port: 7473 },
    syncSocket: join(dir, 'sync.sock'),
    peerRoot: join(dir, 'aico', 'fleet'),
    retryMinMs: 1000,
    retryMaxMs: 5000,
    deadMs: 10000,
    statusMs: 5000,
    statusUrl: 'http://127.0.0.1:3002/api/status/rows',
    peers: [
      {
        name: 'web-peer',
        endpoint: { address: '127.0.0.1', port: 17449 },
        peerHub: true,
        wan: true,
        databases: ['web'],
        syncUsers: ['guest@example.org'],
      },
    ],
  }
  writeFileSync(file, JSON.stringify(config), { mode: 0o600 })
  const callSocket = vi.fn(async () => ({ status: 201, body: { id: 'ask' } }))
  const enroll = () =>
    runFleet(
      ['enroll', request, '--prepare-manager'],
      { socket },
      { out: vi.fn(), err: vi.fn() },
      { ...TEST_PORTS, callSocket },
    )
  return { config, file, request, socket, pin, callSocket, enroll }
}

it('stages an owner-hosted route without opening a VM-local ask or installing trust', async () => {
  const { request, socket, callSocket, config } = fixture()
  await runFleet(
    ['enroll', request, '--stage-manager'],
    { socket },
    { out: vi.fn(), err: vi.fn() },
    { ...TEST_PORTS, callSocket },
  )
  expect(readSettings(process.env, socket)?.peers.at(-1)).toMatchObject({
    name: 'manager',
    dial: false,
  })
  expect(callSocket).not.toHaveBeenCalled()
  expect(approvePin).not.toHaveBeenCalled()
  expect(existsSync(config.allowlist)).toBe(false)
})

it('binds a hosted VM to the managing hub’s exact owner approval and staged public list', async () => {
  const { request, socket, pin, config } = fixture()
  const manager = {
    ...pin,
    name: 'collab-guest',
    manage: { guest: 'collab-hosted', expiresAt: null },
  }
  writeFileSync(request, JSON.stringify(manager))
  const callSocket = vi.fn()
  const run = (...args: string[]) =>
    runFleet(args, { socket }, { out: vi.fn(), err: vi.fn() }, { ...TEST_PORTS, callSocket })
  const flags = ['--hosted-guest', manager.manage.guest]
  await expect(run('enroll', request)).rejects.toThrow('different guest')
  await expect(run('enroll', request, '--hosted-guest', 'collab-other')).rejects.toThrow(
    'named hosted',
  )
  vi.mocked(loadIdentity).mockReturnValue({ publicKey: 'different' } as ReturnType<
    typeof loadIdentity
  >)
  await expect(run('enroll', request, ...flags)).rejects.toThrow('management identity')
  expect(callSocket).not.toHaveBeenCalled()
  vi.mocked(loadIdentity).mockReturnValue({ publicKey: pin.publicKey } as ReturnType<
    typeof loadIdentity
  >)
  callSocket.mockResolvedValueOnce({ status: 201, body: { id: 'owner' } })
  expect(await run('enroll', request, ...flags)).toBe(0)
  const approval = {
    requester: 'fleet-enrollment',
    question: enrollmentQuestion(manager),
    body: enrollmentBody(manager),
    blocking: true,
  }
  expect(callSocket).toHaveBeenCalledWith('POST', '/v1/asks', expect.objectContaining(approval))
  const approve = () => run('approve', request, 'owner', config.allowlist, ...flags)
  const answer = { ...approval, id: 'owner', state: 'answered', answer: 'Approve' }
  for (const change of [
    { id: 'other' },
    { state: 'open' },
    { answer: 'Reject' },
    { requester: 'other' },
    { body: 'changed' },
  ]) {
    callSocket.mockResolvedValueOnce({ status: 200, body: { ...answer, ...change } })
    await expect(approve()).rejects.toThrow('not approved')
  }
  expect(approvePin).not.toHaveBeenCalled()
  callSocket.mockResolvedValueOnce({ status: 200, body: answer })
  expect(await approve()).toBe(0)
  expect(approvePin).toHaveBeenCalledWith(config.allowlist, manager, expect.any(String), 'owner')
})

it('prepares one inbound manager and asks the guest owner without granting trust or reverse access', async () => {
  const { config, file, socket, pin, callSocket, enroll } = fixture()
  expect(await enroll()).toBe(0)
  expect(callSocket).toHaveBeenCalledWith(
    'POST',
    '/v1/asks',
    expect.objectContaining({
      question: enrollmentQuestion(pin),
      body: enrollmentBody(pin),
      requester: 'fleet-enrollment',
    }),
  )
  const manager = {
    name: pin.name,
    endpoint: config.listen,
    peerHub: true,
    wan: true,
    dial: false,
    personal: false,
    databases: [],
    tools: [],
  }
  expect(readSettings(process.env, socket)?.peers).toEqual([...config.peers, manager])
  expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({
    ...config,
    peers: [...config.peers, manager],
  })
  expect(existsSync(config.allowlist)).toBe(false)
  expect(existsSync(join(config.stateDir, 'tether/hosts.json'))).toBe(false)
  vi.mocked(readPins).mockReturnValue([pin])
  expect(await enroll()).toBe(0)
  expect(readSettings(process.env, socket)?.peers).toEqual([...config.peers, manager])
})

it('refuses to activate a dormant pin, repurpose a sync link or enroll another guest', async () => {
  const { config, file, request, pin, callSocket, enroll } = fixture()
  vi.mocked(readPins).mockReturnValueOnce([pin])
  await expect(enroll()).rejects.toThrow('already pinned')
  writeFileSync(request, JSON.stringify({ ...pin, name: 'web-peer' }))
  await expect(enroll()).rejects.toThrow('web sync')
  writeFileSync(
    request,
    JSON.stringify({ ...pin, manage: { guest: 'collab-other', expiresAt: null } }),
  )
  await expect(enroll()).rejects.toThrow('different guest')
  writeFileSync(request, JSON.stringify({ ...pin, manage: undefined }))
  await expect(enroll()).rejects.toThrow('management identity')
  writeFileSync(request, 'synthetic-private-input')
  await expect(enroll()).rejects.toThrow(/^Expected a JSON file from tether fleet identity\.$/)
  expect(callSocket).not.toHaveBeenCalled()
  expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual(config)
})
