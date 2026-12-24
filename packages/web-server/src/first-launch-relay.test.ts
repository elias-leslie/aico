import { generateKeyPairSync, randomUUID, sign, verify } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import type { IncomingHttpHeaders } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { firstLaunchDelivery } from '@aico/checks/review'
import { expect, it, onTestFinished, vi } from 'vitest'
import { firstLaunchHealth } from './first-launch-health'
import { candidate, delivery, statement } from './first-launch-record'
import { firstLaunchRelay } from './first-launch-relay'

type Transport = Awaited<ReturnType<typeof firstLaunchDelivery>>
const actions = { preflight: 11, launch: 22, rollback: 33 }
const states = { preflight: 'verified', launch: 'launched', rollback: 'rolled-back' } as const

function fixture(choice = 'approve') {
  const dataDir = mkdtempSync(join(tmpdir(), 'aico-relay-'))
  onTestFinished(() => rmSync(dataDir, { recursive: true }))
  const folder = join(dataDir, 'first-launch', 'seeyousunday')
  mkdirSync(folder, { recursive: true, mode: 0o700 })
  const store = (file: string, value: unknown) =>
    writeFileSync(join(folder, file), JSON.stringify(value), { mode: 0o600 })
  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  writeFileSync(join(dataDir, 'fleet-cert.pem'), publicKey.export({ type: 'spki', format: 'pem' }))
  const approvers = { elias: 'one@gmail.com', nate: 'two@gmail.com', hunt: 'three@gmail.com' }
  const revision = 'a'.repeat(40)
  const deliveryRevision = 'b'.repeat(40)
  const threadId = 'c'.repeat(64),
    threadVersion = 'd'.repeat(64)
  store('candidate.json', {
    revision,
    threadId,
    threadVersion,
    approvers,
    siteVersion: randomUUID(),
    directoryVersion: randomUUID(),
    zoneId: 'e'.repeat(32),
    startsAt: new Date(Date.now() - 3600000).toISOString(),
    expiresAt: new Date(Date.now() + 3600000).toISOString(),
    emailStatus: 'OK',
    accessStatus: 'Protected',
    limitations: 'Fixture',
  })
  const spec = candidate(folder)
  const at = new Date().toISOString()
  const payload = {
    choice,
    by: 'hunt',
    at,
    id: spec.id,
    email: approvers.hunt,
    threadId,
    threadVersion,
    candidate: spec.details,
  }
  const signature = sign(null, statement(payload), privateKey).toString('base64')
  const proof = (action: 'launch' | 'rollback') =>
    sign(null, delivery(action, 'hunt', at, spec, signature).bytes, privateKey).toString('base64')
  store('decision.json', {
    payload,
    signature,
    proofs:
      choice === 'hold' ? undefined : { launch: proof('launch'), rollback: proof('rollback') },
  })
  const arm = () => store('relay.json', { candidateId: spec.id, deliveryRevision })
  const sent: string[] = []
  const current = vi.fn(() => true)
  const check = vi.fn(async () => true)
  const enable = vi.fn()
  const locate = vi.fn<Transport['locate']>(async (action) => actions[action])
  const submit = vi.fn<Transport['submit']>(async (action, authorize) => {
    const raw = authorize()
    if (action === 'preflight') expect(raw).toBe('')
    else {
      expect(raw).not.toContain('@gmail.com')
      const delivery = JSON.parse(raw)
      expect(delivery.payload).toMatchObject({
        action,
        revision,
        threadId,
        threadVersion,
        candidateId: spec.id,
      })
      expect(
        verify(
          null,
          Buffer.from(
            JSON.stringify(['aico:first-launch:delivery:v1', 'seeyousunday', delivery.payload]),
          ),
          publicKey,
          Buffer.from(delivery.signature, 'base64'),
        ),
      ).toBe(true)
    }
    sent.push(action)
    return actions[action]
  })
  const observe = vi.fn<Transport['observe']>(async (action, run) => ({
    state: states[action],
    run,
    build: '900',
  }))
  const connect = vi.fn(async () => ({ submit, observe, enable, locate }))
  const hub = () => firstLaunchRelay({ dataDir, root: () => '/fixture', current, check, connect })
  const status = () => {
    const text = readFileSync(join(folder, 'relay-status.json'), 'utf8')
    expect(text).not.toMatch(/gmail|signature|proof|email/)
    return JSON.parse(text)
  }
  return {
    hub,
    current,
    connect,
    sent,
    observe,
    enable,
    check,
    locate,
    submit,
    arm,
    status,
    used: () => existsSync(join(folder, 'consumed.json')),
  }
}

it('does not contact CI without an owner pin and signed approval', async () => {
  const a = fixture()
  await a.hub().start()
  expect(a.connect).not.toHaveBeenCalled()
  const b = fixture('hold')
  b.arm()
  await b.hub().start()
  expect(b.connect).not.toHaveBeenCalled()
})

it('rechecks the current thread after preflight, before single-use consumption', async () => {
  const f = fixture()
  f.arm()
  f.observe.mockImplementationOnce(async () => {
    f.current.mockReturnValue(false)
    return { state: 'verified', run: 11, build: '900' }
  })
  await f.hub().start()
  expect(f.sent).toEqual(['preflight'])
  expect(f.used()).toBe(false)
  expect(f.enable).not.toHaveBeenCalled()
  expect(f.status().phase).toBe('blocked')
})

it('launches at most once across concurrent wakes and restarts, enabling only after verified health', async () => {
  const f = fixture()
  f.arm()
  const running = f.hub()
  await Promise.all([running.start(), running.start()])
  await f.hub().start()
  expect(f.sent).toEqual(['preflight', 'launch'])
  expect(f.status()).toMatchObject({ phase: 'launched', runs: { preflight: 11, launch: 22 } })
  expect(f.check).toHaveBeenCalledOnce()
  expect(f.enable).toHaveBeenCalledOnce()
  expect(f.enable.mock.invocationCallOrder[0]).toBeGreaterThan(f.check.mock.invocationCallOrder[0])
})

it('recovers an interrupted dispatch acknowledgement without a second authorized request', async () => {
  const f = fixture()
  f.arm()
  const first = f.hub()
  f.submit.mockImplementation(async (action, authorize) => {
    authorize()
    f.sent.push(action)
    if (action === 'launch') first.stop()
    return actions[action]
  })
  await first.start()
  expect(f.status().phase).toBe('submitting-launch')
  await f.hub().start()
  expect(f.sent).toEqual(['preflight', 'launch'])
  expect(f.locate).toHaveBeenCalledOnce()
  expect(f.locate).toHaveBeenCalledWith('launch', expect.any(Number), expect.any(AbortSignal))
  expect(f.status().phase).toBe('launched')
})

it.each(['900', '901'])(
  'recovers an interrupted rollback once and checks its build %s',
  async (build) => {
    const f = fixture()
    f.arm()
    const first = f.hub()
    f.check.mockResolvedValueOnce(false)
    f.submit.mockImplementation(async (action, authorize) => {
      authorize()
      f.sent.push(action)
      if (action === 'rollback') first.stop()
      return actions[action]
    })
    await first.start()
    expect(f.status().phase).toBe('submitting-rollback')
    f.current.mockReturnValue(false)
    f.observe.mockImplementation(async (action, run) => ({
      state: states[action],
      run,
      build: action === 'rollback' ? build : '900',
    }))
    await f.hub().start()
    expect(f.locate).toHaveBeenCalledWith('rollback', expect.any(Number), expect.any(AbortSignal))
    expect(f.sent).toEqual(['preflight', 'launch', 'rollback'])
    expect(f.check).toHaveBeenCalledOnce()
    expect(f.enable).not.toHaveBeenCalled()
    const id = f.status().decisionId
    expect(f.observe).toHaveBeenCalledWith(
      'rollback',
      actions.rollback,
      id,
      expect.any(AbortSignal),
    )
    expect(f.status().phase).toBe(build === '900' ? 'rolled-back' : 'unconfirmed')
  },
)

it('only requests rollback after a confirmed switch and unsuccessful public probes', async () => {
  const f = fixture()
  f.arm()
  f.check.mockResolvedValue(false)
  await f.hub().start()
  expect(f.sent).toEqual(['preflight', 'launch', 'rollback'])
  expect(f.status().phase).toBe('rolled-back')
  expect(f.enable).not.toHaveBeenCalled()
  const compensated = fixture()
  compensated.arm()
  compensated.observe.mockImplementation(async (action, run) => ({
    state: action === 'launch' ? 'restored' : 'verified',
    run,
    build: '900',
  }))
  await compensated.hub().start()
  expect(compensated.status().phase).toBe('restored')
  expect(compensated.sent).toEqual(['preflight', 'launch'])
  expect(compensated.enable).not.toHaveBeenCalled()
})

type Page = { code: number; headers: IncomingHttpHeaders; body: string }
const firstEdge = '192.0.2.1'
const secondEdge = '192.0.2.2'
const redirect = 'https://seeyousunday.com/about/?check=launch'

function healthy(path: string, www?: boolean): Page {
  if (www) return { code: 308, headers: { location: redirect }, body: '' }
  if (path === '/directory/session')
    return { code: 200, headers: { 'content-type': 'application/json' }, body: '{}' }
  if (path === '/directory/staff')
    return {
      code: 302,
      headers: {
        location: 'https://seeyousunday.cloudflareaccess.com/cdn-cgi/access/login/seeyousunday.com',
      },
      body: '',
    }
  const headers = {
    'content-type': 'text/html',
    'content-security-policy': "frame-ancestors 'none'",
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    'cache-control': 'no-store',
  }
  return {
    code: 200,
    headers,
    body: path === '/robots.txt' ? 'Disallow: /directory/' : '<body data-release="abc">',
  }
}

function health(mutate: (page: Page, path: string, edge: string) => void) {
  const edges: string[] = []
  const controller = new AbortController()
  const probe = (revision = 'abc') =>
    firstLaunchHealth(
      revision,
      controller.signal,
      (_, edge) => {
        edges.push(edge)
        return async (path, www) => {
          const page = healthy(path, www)
          mutate(page, path, edge)
          return page
        }
      },
      async () => [firstEdge, firstEdge, secondEdge],
    )
  return { probe, edges, controller }
}

function stale(page: Page, path: string) {
  if (path === '/directory/staff') return
  page.body = ''
  page.headers['x-vercel-id'] = 'old-route'
  if (path === '/') {
    page.body = '<title>SeeYouSunday | Find a Church That Feels Like Home</title>'
    page.headers['cache-control'] = 'public, max-age=0, must-revalidate'
  } else page.code = page.headers.location ? 307 : 404
}

it('uses one edge when healthy and fails a mismatched revision without fallback', async () => {
  const f = health(() => {})
  expect(await f.probe()).toBe(true)
  expect(f.edges).toEqual([firstEdge])
  expect(await f.probe('changed')).toBe(false)
  expect(f.edges).toEqual([firstEdge, firstEdge])
})

it('checks each distinct address once for old Vercel routes or a dropped connection', async () => {
  for (const mode of ['all', 'redirect', 'network']) {
    const f = health((page, path, edge) => {
      if (edge !== firstEdge) return
      if (mode === 'network' && path === '/')
        throw Object.assign(new Error(), { code: 'ECONNRESET' })
      if (mode === 'all' || (mode === 'redirect' && page.headers.location === redirect))
        stale(page, path)
    })
    expect(await f.probe()).toBe(true)
    expect(f.edges).toEqual([firstEdge, secondEdge])
  }
  const neither = health(stale)
  expect(await neither.probe()).toBe(false)
  expect(neither.edges).toEqual([firstEdge, secondEdge])
})

it('never combines partial successes across edges or accepts another host, bad headers or exposed staff', async () => {
  const mixed = health((page, path, edge) => {
    if (path === (edge === firstEdge ? '/' : '/about/')) stale(page, path)
  })
  expect(await mixed.probe()).toBe(false)
  for (const invalid of ['redirect', 'staff', 'security', 'release', 'missing-id', 'cookie']) {
    const f = health((page, path, edge) => {
      if (edge !== firstEdge) return
      if (path === '/directory/session') throw Object.assign(new Error(), { code: 'ETIMEDOUT' })
      if (invalid === 'staff' && path === '/directory/staff') page.code = 200
      if (invalid === 'redirect' && page.headers.location === redirect) {
        stale(page, path)
        page.headers.location = 'https://seeyousunday.com/about/'
      }
      if (path !== '/') return
      if (invalid === 'security') delete page.headers['content-security-policy']
      if (invalid === 'release') {
        stale(page, path)
        page.body = '<body data-release="wrong">'
      }
      if (invalid === 'missing-id' || invalid === 'cookie') {
        stale(page, path)
        if (invalid === 'missing-id') delete page.headers['x-vercel-id']
        else page.headers['set-cookie'] = ['unexpected=1']
      }
    })
    expect(await f.probe()).toBe(false)
    expect(f.edges).toEqual([firstEdge])
  }
})

it('does not move to another edge on cancellation or a TLS failure', async () => {
  const f = health(() => {
    throw Object.assign(new Error('certificate'), { code: 'ERR_TLS_CERT_ALTNAME_INVALID' })
  })
  await expect(f.probe()).rejects.toThrow('certificate')
  expect(f.edges).toEqual([firstEdge])
  const cancelled = health(() => cancelled.controller.abort())
  await expect(cancelled.probe()).rejects.toThrow()
  expect(cancelled.edges).toEqual([firstEdge])
})
