import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { sessionCapacity } from './session-capacity'

const host = vi.hoisted(() => ({
  load: 1,
  available: '',
  pressure: '' as string | null,
  admission: '',
}))
vi.mock('node:os', () => ({
  availableParallelism: () => 4,
  loadavg: () => [host.load],
}))
vi.mock('node:fs/promises', () => ({
  readFile: async (path: string) => {
    if (path === '/proc/meminfo') return host.available
    if (path === '/proc/pressure/memory') {
      if (host.pressure === null) throw Object.assign(new Error('Missing'), { code: 'ENOENT' })
      return host.pressure
    }
    return host.admission
  },
}))

beforeEach(() => {
  vi.stubEnv('TETHER_HOST_ADMISSION', '/test/admission.json')
  vi.stubEnv('AICO_AGENT_MIN_AVAILABLE_GIB', '2')
  host.load = 1
  host.available = 'MemAvailable: 4194304 kB'
  host.pressure = ['some', 'full']
    .map((kind) => `${kind} avg10=0.00 avg60=0.00 avg300=0.00 total=0`)
    .join('\n')
  host.admission = ''
})

afterEach(() => {
  vi.unstubAllEnvs()
})

it('samples spare CPUs, memory and pressure on each read, separating busy from unknown', async () => {
  expect(await sessionCapacity()).toEqual({ cpu: 3, memory: 4 * 1024 ** 3 })
  host.load = 4
  expect(await sessionCapacity()).toBe('busy')
  host.load = 1
  host.pressure = host.pressure?.replaceAll('avg10=0.00', 'avg10=100.00') ?? ''
  expect(await sessionCapacity()).toBe('busy')
  host.available = 'unreadable'
  expect(await sessionCapacity()).toBeNull()
})

it('keeps CPU and memory on guests without PSI while still rejecting low memory or malformed PSI', async () => {
  host.pressure = null
  expect(await sessionCapacity()).toEqual({ cpu: 3, memory: 4 * 1024 ** 3 })
  host.available = 'MemAvailable: 1048576 kB'
  expect(await sessionCapacity()).toBe('busy')
  host.available = 'MemAvailable: 4194304 kB'
  host.pressure = 'bad pressure data'
  expect(await sessionCapacity()).toBeNull()
})

it('honors a current host veto, but falls back to fresh local readings when it expires', async () => {
  const veto = { v: 1, state: 'red', admit: false }
  host.admission = JSON.stringify({ ...veto, expires_at: Date.now() / 1000 + 10 })
  expect(await sessionCapacity()).toBe('busy')
  host.admission = JSON.stringify({ ...veto, expires_at: Date.now() / 1000 - 10 })
  expect(await sessionCapacity()).toEqual({ cpu: 3, memory: 4 * 1024 ** 3 })
  host.available = 'MemAvailable: 1048576 kB'
  expect(await sessionCapacity()).toBe('busy')
})
