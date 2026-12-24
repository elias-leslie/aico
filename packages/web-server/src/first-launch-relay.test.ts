import { generateKeyPairSync, randomUUID, sign, verify } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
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
  expect(f.status().phase).toBe('launched')
})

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

it('checks the served revision, staff Access boundary and full www redirect', async () => {
  const headers = {
    'content-type': 'text/html',
    'content-security-policy': "frame-ancestors 'none'",
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    'cache-control': 'no-store',
  }
  let staff = 302
  let redirect = 'https://seeyousunday.com/about/?check=launch'
  const probe = (revision = 'abc') =>
    firstLaunchHealth(revision, new AbortController().signal, async () => async (path, www) => {
      if (www) return { code: 308, headers: { location: redirect }, body: '' }
      if (path === '/directory/session')
        return { code: 200, headers: { 'content-type': 'application/json' }, body: '{}' }
      if (path === '/directory/staff')
        return {
          code: staff,
          headers: {
            location:
              'https://seeyousunday.cloudflareaccess.com/cdn-cgi/access/login/seeyousunday.com',
          },
          body: '',
        }
      return {
        code: 200,
        headers,
        body: path === '/robots.txt' ? 'Disallow: /directory/' : '<body data-release="abc">',
      }
    })
  expect(await probe()).toBe(true)
  expect(await probe('changed')).toBe(false)
  staff = 200
  expect(await probe()).toBe(false)
  staff = 302
  redirect = 'https://seeyousunday.com/about/'
  expect(await probe()).toBe(false)
})
