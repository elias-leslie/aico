import { EventEmitter, getEventListeners } from 'node:events'
import { Readable } from 'node:stream'
import { TLSSocket } from 'node:tls'
import { type MonitorConfig, newMonitor } from '@aico/shared/monitors'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { normalizeTarget, probeMonitor } from './monitor-probe'

// Exercise the actual URL, DNS, timeout, result and stream paths without opening any sockets.
const io = vi.hoisted(() => ({
  lookup: vi.fn(),
  http: vi.fn(),
  https: vi.fn(),
  tcp: vi.fn(),
  tls: vi.fn(),
}))
vi.mock('node:dns/promises', () => ({ lookup: io.lookup }))
vi.mock('node:http', () => ({ get: io.http }))
vi.mock('node:https', () => ({ get: io.https }))
vi.mock('node:net', async (original) => ({
  ...(await original<typeof import('node:net')>()),
  connect: io.tcp,
}))
vi.mock('node:tls', async (original) => ({
  ...(await original<typeof import('node:tls')>()),
  connect: io.tls,
}))

const config = (target: string, options: Partial<MonitorConfig> = {}): MonitorConfig => ({
  ...newMonitor,
  target,
  ...options,
})
const web = config('service.example.org:8443/health')
const tls = config('service.example.org', { kind: 'tls', port: 8443 })
const publicIp = '1.1.1.1'
const privateIp = '192.168.1.5'

function socket(days?: number) {
  const s = new EventEmitter()
  if (days !== undefined) Object.setPrototypeOf(s, TLSSocket.prototype)
  return Object.assign(s, {
    getPeerCertificate: () => ({
      valid_to: new Date(Date.now() + ((days ?? 0) + 0.5) * 86400000).toISOString(),
    }),
    destroy: vi.fn(),
  })
}

function reply(statusCode = 200, chunks: string[] = [], headers = {}) {
  const response = Object.assign(Readable.from(chunks.map((chunk) => Buffer.from(chunk))), {
    statusCode,
    headers,
    socket: socket(60),
  })
  io.https.mockImplementationOnce((_options, done) => {
    done(response)
    return new EventEmitter()
  })
  return response
}

beforeEach(() => {
  vi.resetAllMocks()
  io.lookup.mockResolvedValue([{ address: publicIp }])
})
afterEach(() => vi.restoreAllMocks())

it('accepts URLs and IP literals, preserving web ports, TLS checks and private-network scope', () => {
  expect(normalizeTarget(web)).toMatchObject({
    target: 'https://service.example.org:8443/health',
    port: null,
  })
  expect(normalizeTarget(config('http://ROUTER.example.org:80/', { private: true }))).toMatchObject(
    {
      target: 'http://router.example.org/',
      phoneMin: 0,
      certDays: 0,
    },
  )
  expect(normalizeTarget(config('2606:4700:4700::1111')).target).toBe(
    'https://[2606:4700:4700::1111]/',
  )
  expect(normalizeTarget({ ...tls, target: '[fd21:0::1]', private: true })).toMatchObject({
    target: 'fd21::1',
    port: 8443,
    phoneMin: 0,
  })
  for (const address of ['10.2.3.4', '172.18.3.2', privateIp, 'fd12:3456::1']) {
    expect(() => normalizeTarget(config(address))).toThrow()
    expect(normalizeTarget(config(address, { private: true })).phoneMin).toBe(0)
  }
})

it('rejects credentials, query strings, invalid schemes and non-service ports on save', () => {
  for (const bad of [
    'https://guest@service.example.org',
    'service.example.org/?k=x',
    'ftp://service.example.org',
    'unsupported.protocol://example.org',
    'https:///service.example.org',
    'service.example.org:',
    'https://@service.example.org',
    'localhost',
    'a.b.localhost',
    'service.example.org#news',
    'https://service.example.org:0',
    'a..b',
    'bad\\name.example.com',
  ]) {
    expect(() => normalizeTarget(config(bad))).toThrow()
  }
  for (const port of [null, -1, 0, 1.5, 65536])
    expect(() => normalizeTarget({ ...tls, port })).toThrow()
  for (const target of [
    'https://service.example.org',
    'service.example.org:443',
    '127.0.0.1:80',
    'a.b/',
  ])
    expect(() => normalizeTarget({ ...tls, target })).toThrow()
})

it('rejects platform services and local or reserved addresses regardless of scope', () => {
  for (const target of [
    '0.0.0.0',
    '127.1',
    '0x7F000001',
    '::1',
    '::ffff:127.0.0.1',
    'fe80::1',
    'ff00::1',
    '169.254.169.254',
    '100.100.100.200',
    '168.63.129.16',
    'fd00:ec2::254',
    '::ffff:168.63.129.16',
    '2001:db8::1',
    '2002:7f00:1::',
    '64:ff9b::1',
    '198.18.0.1',
    '224.0.0.1',
  ]) {
    for (const local of [true, false])
      expect(() => normalizeTarget(config(target, { private: local })), target).toThrow()
  }
})

it('rejects mixed DNS answers and never connects across the selected network boundary', async () => {
  io.lookup.mockResolvedValueOnce([{ address: publicIp }, { address: privateIp }])
  expect((await probeMonitor(web)).state).toBe('unknown')
  expect((await probeMonitor({ ...tls, private: true })).state).toBe('unknown')
  io.lookup.mockResolvedValueOnce([{ address: '169.254.169.254' }])
  expect((await probeMonitor({ ...tls, kind: 'tcp', private: true })).state).toBe('unknown')
  expect(io.https).not.toHaveBeenCalled()
  expect(io.tls).not.toHaveBeenCalled()
  expect(io.tcp).not.toHaveBeenCalled()
})

it.each(['web', 'tcp', 'tls'] as const)(
  'pins both families from one lookup for %s checks',
  async (kind) => {
    const answers = [
      { address: '2606:4700:4700::1111', family: 6 },
      { address: publicIp, family: 4 },
    ]
    io.lookup.mockResolvedValueOnce(answers)
    const transport = kind === 'web' ? io.https : io[kind]
    if (kind === 'web') reply()
    else
      transport.mockImplementationOnce(() => {
        const service = socket()
        queueMicrotask(() => service.emit(kind === 'tls' ? 'secureConnect' : 'connect'))
        return service
      })
    expect((await probeMonitor(kind === 'web' ? web : { ...tls, kind })).state).toBe('ok')
    const options = transport.mock.calls[0][0]
    expect(options.autoSelectFamily).toBe(true)
    expect(options.host ?? options.hostname).toBe(tls.target)
    const all = vi.fn()
    const single = vi.fn()
    options.lookup(tls.target, { all: true }, all)
    options.lookup(tls.target, { all: false }, single)
    await Promise.resolve()
    expect(all).toHaveBeenCalledWith(null, answers)
    expect(single).toHaveBeenCalledWith(null, answers[0].address, 6)
    expect(io.lookup).toHaveBeenCalledTimes(1)
  },
)

it('releases DNS listeners on success and failure and timestamps slow checks when they start', async () => {
  const controller = new AbortController()
  vi.spyOn(AbortSignal, 'timeout').mockReturnValue(controller.signal)
  vi.spyOn(Date, 'now').mockReturnValueOnce(1_001_900).mockReturnValue(1_004_300)
  reply(503)
  expect(await probeMonitor(web)).toMatchObject({ at: 1001, state: 'failed' })
  expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0)
  io.lookup.mockRejectedValueOnce(new Error('lookup unavailable'))
  expect((await probeMonitor(web)).state).toBe('unknown')
  expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0)
})

it('pins the HTTPS address, keeps the original Host and SNI, checks UTF-8 across chunks and closes the body', async () => {
  const response = reply(200, ['First part ', '✓'])
  expect(await probeMonitor({ ...web, contains: 'part ✓' })).toMatchObject({
    state: 'ok',
    detail: 'HTTP 200',
    days: 60,
    ms: expect.any(Number),
  })
  expect(io.lookup).toHaveBeenCalledTimes(1)
  expect(io.https).toHaveBeenCalledWith(
    expect.objectContaining({
      hostname: publicIp,
      port: '8443',
      servername: 'service.example.org',
      rejectUnauthorized: true,
      path: '/health',
      headers: { host: 'service.example.org:8443', 'accept-encoding': 'identity' },
      agent: false,
    }),
    expect.any(Function),
  )
  expect(response.destroyed).toBe(true)
})

it('keeps private HTTP at home, never re-resolves a number and follows no redirects', async () => {
  const response = Object.assign(Readable.from([]), {
    headers: { location: 'https://example.org/' },
    statusCode: 302,
  })
  io.http.mockImplementationOnce((_options, done) => {
    done(response)
    return new EventEmitter()
  })
  expect((await probeMonitor(config(`http://${privateIp}/`, { private: true }))).state).toBe(
    'failed',
  )
  expect(response.destroyed).toBe(true)
  expect(io.lookup).not.toHaveBeenCalled()
  expect(io.https).not.toHaveBeenCalled()
  expect(io.http).toHaveBeenCalledTimes(1)
})

it('finishes an inconclusive request even when the socket closes without headers', async () => {
  const closed = new EventEmitter()
  io.https.mockImplementationOnce(() => {
    queueMicrotask(() => closed.emit('close'))
    return closed
  })
  expect(await probeMonitor(web)).toMatchObject({ state: 'unknown', days: null, ms: null })
})

it('separates failed status, unconfirmed checks, missing content and warnings without exposing the response', async () => {
  reply(503)
  expect((await probeMonitor(web)).state).toBe('failed')
  reply(403, [], { 'cf-mitigated': 'challenge' })
  expect((await probeMonitor(web)).state).toBe('unknown')
  reply(200, ['x'.repeat(65536), 'not-in-sample'])
  const missing = await probeMonitor({ ...web, contains: 'not-in-sample' })
  expect(missing.state).toBe('failed')
  expect(JSON.stringify(missing)).not.toContain('not-in-sample')
  reply(200, ['matches'], { 'content-encoding': 'gzip' })
  expect((await probeMonitor({ ...web, contains: 'matches' })).state).toBe('unknown')
  reply()
  vi.spyOn(performance, 'now').mockReturnValueOnce(10).mockReturnValueOnce(2110)
  expect(await probeMonitor(web)).toMatchObject({ state: 'warn', ms: 2100 })
})

it('checks a single private TCP port and sends no data', async () => {
  const service = socket()
  io.tcp.mockImplementation(() => {
    queueMicrotask(() => service.emit('connect'))
    return service
  })
  expect(
    await probeMonitor({ ...tls, kind: 'tcp', target: privateIp, private: true }),
  ).toMatchObject({ state: 'ok', days: null })
  expect(io.tcp).toHaveBeenCalledWith(expect.objectContaining({ host: privateIp, port: 8443 }))
  expect(service.destroy).toHaveBeenCalledTimes(1)
})

it('verifies TLS, reports expiring certificates, excludes sensitive errors and releases sockets', async () => {
  const service = socket(4)
  io.tls.mockImplementationOnce(() => {
    queueMicrotask(() => service.emit('secureConnect'))
    return service
  })
  expect(await probeMonitor(tls)).toMatchObject({ state: 'warn', days: 4 })
  expect(io.tls).toHaveBeenCalledWith(
    expect.objectContaining({
      host: publicIp,
      servername: tls.target,
      port: 8443,
      rejectUnauthorized: true,
    }),
  )
  expect(service.destroy).toHaveBeenCalledTimes(1)
  for (const [code, state] of [
    ['CERT_HAS_EXPIRED', 'failed'],
    ['ECONNREFUSED', 'failed'],
    ['ENETUNREACH', 'unknown'],
  ]) {
    const closed = socket()
    io.tls.mockImplementationOnce(() => {
      queueMicrotask(() =>
        closed.emit('error', Object.assign(new Error('private message'), { code })),
      )
      return closed
    })
    const result = await probeMonitor(tls)
    expect(result.state).toBe(state)
    expect(result.detail).not.toContain('private message')
    expect(closed.destroy).toHaveBeenCalledTimes(1)
  }
})

it('bounds DNS and connection work together, ignoring a late DNS answer', async () => {
  const dns = new AbortController()
  vi.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(dns.signal)
  let answer!: () => void
  io.lookup.mockReturnValueOnce(
    new Promise((resolve) => {
      answer = () => resolve([{ address: publicIp }])
    }),
  )
  const result = probeMonitor(tls)
  dns.abort()
  expect((await result).state).toBe('unknown')
  answer()
  expect(io.tls).not.toHaveBeenCalled()
  const handshake = new AbortController()
  vi.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(handshake.signal)
  const stalled = socket()
  io.tls.mockImplementationOnce(() => {
    queueMicrotask(() => handshake.abort())
    return stalled
  })
  expect((await probeMonitor(tls)).state).toBe('failed')
  expect(stalled.destroy).toHaveBeenCalledTimes(1)
})
