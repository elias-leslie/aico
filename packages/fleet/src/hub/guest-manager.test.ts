import { generateKeyPairSync } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { publicKeyOf } from '../identity'
import { readSettings } from '../settings'
import { type Pin, readPins } from '../trust'
import { enrollmentBody, enrollmentQuestion, runFleet } from './fleet-cli'
import { TEST_PORTS } from './testing'

vi.mock('node:os', async (original) => ({
  ...(await original<typeof import('node:os')>()),
  hostname: () => 'collab-guest',
}))
vi.mock('../trust', async (original) => ({
  ...(await original<typeof import('../trust')>()),
  readPins: vi.fn(() => []),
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
