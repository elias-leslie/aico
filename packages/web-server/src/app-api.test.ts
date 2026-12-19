import { generateKeyPairSync, type KeyObject, sign } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { request, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { NOTIFY_SCHEMA_VERSION, NotifyStore, parseNotice } from '@aico/notify'
import { newMonitor } from '@aico/shared/monitors'
import { type StatusRow, StatusStore } from '@aico/status'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AppApi, feedRevision, setDrill } from './app-api'
import { AppError, canonical, deviceIdOf, PhoneRegistry } from './app-phones'
import { publishApk } from './app-release'
import { type Approval, type Ask, askNotice } from './asks'
import { BuiltinMonitors } from './builtin-monitors'
import { WebStore } from './db'
import { Router } from './http'
import { Monitors } from './monitors'
import { createWebServer } from './server'
import { applyPage, changesSince } from './sync/engine'
import { NOTIFY_SYNC_TABLES } from './sync/registry'
import type { TerminalHub } from './terminal'
import { buildTray } from './tray'

const NOW = Date.UTC(2026, 10, 3, 12, 0, 0)
const guard = {
  allowedHostnames: ['localhost', '127.0.0.1', 'aico.example.dev'],
  allowedOrigins: [],
  phoneHosts: ['phone.example.dev'],
}
const MINUTE = 60_000

let dir: string
let server: Server
let port: number
let status: StatusStore
let notify: NotifyStore
const syncNotices = vi.fn(async () => {})
let monitoring: WebStore
let phones: PhoneRegistry
let grants: Approval[] | null
let asks: Ask[]
let answered: { id: string; option: number }[]
let grantMessages: Record<string, unknown>[]
let clock: number
let device: string
let privateKey: KeyObject

const ask = (over: Partial<Ask> = {}): Ask => ({
  id: 'a1b2c3d4e5f6',
  session: null,
  requester: 'tester',
  question: 'Install the update?',
  options: ['Yes', 'Later'],
  recommended: 0,
  body: 'It takes a minute.',
  command: null,
  share: null,
  wantsFiles: null,
  files: [],
  blocking: true,
  state: 'open',
  answer: null,
  note: null,
  delivery: null,
  createdAt: NOW - 10 * MINUTE,
  updatedAt: NOW - 10 * MINUTE,
  answeredAt: null,
  ...over,
})

const row = (over: Partial<StatusRow>): StatusRow => ({
  id: 'here/check-x',
  what: 'Check x',
  kind: 'check',
  machine: 'here',
  state: 'ok',
  meaning: 'Fine.',
  ...over,
})

function reports(webAgoMin: number | null, checkAgoMin: number | null): void {
  const at = (agoMin: number) => {
    clock = NOW - agoMin * MINUTE
    return new Date(clock).toISOString()
  }
  // The machine's own row, so its other rows do not show unknown.
  status.upsert([
    row({
      id: 'here/machine',
      what: 'here',
      kind: 'machine',
      last_run: new Date(NOW).toISOString(),
      next_run: new Date(NOW + 60 * MINUTE).toISOString(),
    }),
  ])
  if (webAgoMin !== null)
    status.upsert([
      row({
        id: 'here/aico-web',
        what: 'Aico web server',
        kind: 'service',
        last_run: at(webAgoMin),
      }),
    ])
  if (checkAgoMin !== null) status.upsert([row({ last_run: at(checkAgoMin) })])
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'aico-app-'))
  const pair = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  privateKey = pair.privateKey
  const jwk = pair.publicKey.export({ format: 'jwk' })
  const point = Buffer.concat([
    Buffer.from([4]),
    Buffer.from(jwk.x as string, 'base64url'),
    Buffer.from(jwk.y as string, 'base64url'),
  ])
  const sigPub = point.toString('base64url')
  device = deviceIdOf(sigPub)
  const file = join(dir, 'phones.json')
  writeFileSync(
    file,
    JSON.stringify([{ id: device, sig_pub: sigPub, enc_pub: 'x', auth: 'y', fcm_token: 'old' }]),
  )
  phones = new PhoneRegistry(file, NOW / 1000 - 3600, async (pairings) =>
    grantMessages.push({ op: 'phone-sync', pairings }),
  )
  clock = NOW
  status = new StatusStore(':memory:', () => clock)
  notify = new NotifyStore(':memory:')
  syncNotices.mockReset()
  monitoring = new WebStore(':memory:')
  grants = []
  asks = []
  answered = []
  grantMessages = []
  const api = new AppApi({
    grantCall: async (msg) => {
      grantMessages.push(msg as Record<string, unknown>)
      return { state: 'pending' }
    },
    phoneLocalOff: () => ['phone-update'],
    phones,
    status,
    notify,
    syncNotices,
    monitoring,
    monitors: new Monitors(
      monitoring,
      { store: notify, notifier: { receive: vi.fn() } },
      async () => ({ at: NOW / 1000, state: 'ok', days: 45, detail: 'Passed.', ms: 106 }),
      () => NOW,
      new BuiltinMonitors(monitoring),
    ),
    asks: {
      list: async () => asks,
      answer: async (id, reply) => {
        answered.push({ id, option: reply.option })
        return ask({ id, state: 'answered' })
      },
      approvals: async () => grants,
    },
    machine: 'here',
    publicHost: 'aico.example.dev',
    dataDir: dir,
    now: () => NOW,
    watchMs: 40,
  })
  const router = new Router()
  api.register(router)
  server = createWebServer(guard, router, {} as TerminalHub)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  port = (server.address() as AddressInfo).port
})

afterEach(async () => {
  server.closeAllConnections()
  await new Promise((resolve) => server.close(resolve))
  status.close()
  notify.close()
  monitoring.close()
})

interface Reply {
  status: number
  type: string
  // biome-ignore lint/suspicious/noExplicitAny: test JSON answers
  body: any
  raw: Buffer
}

/** A request signed the way the app signs it; `tweak` changes the headers after signing. */
function call(
  method: string,
  path: string,
  options: { body?: unknown; ts?: number; headers?: Record<string, string> } = {},
): Promise<Reply> {
  const payload = Buffer.from(options.body === undefined ? '' : JSON.stringify(options.body))
  const ts = String(options.ts ?? Math.floor(NOW / 1000))
  const sig = sign('sha256', Buffer.from(canonical(method, path, ts, payload)), {
    key: privateKey,
    dsaEncoding: 'der',
  }).toString('base64url')
  return new Promise((resolve, reject) => {
    const req = request(
      {
        host: '127.0.0.1',
        port,
        method,
        path,
        headers: {
          host: `127.0.0.1:${port}`,
          'x-nightshift-device': device,
          'x-nightshift-ts': ts,
          'x-nightshift-sig': sig,
          ...options.headers,
        },
      },
      (res) => {
        const parts: Buffer[] = []
        res.on('data', (chunk: Buffer) => parts.push(chunk))
        res.on('end', () => {
          const raw = Buffer.concat(parts)
          const type = String(res.headers['content-type'] ?? '')
          resolve({
            status: res.statusCode ?? 0,
            type,
            body: type.includes('json') ? JSON.parse(raw.toString() || 'null') : null,
            raw,
          })
        })
      },
    )
    req.on('error', reject)
    req.end(payload)
  })
}

const launch = () =>
  row({
    id: 'jobs/seeyousunday-launch-check',
    kind: 'job',
    meaning: 'Private job output',
    last_run: new Date(NOW - MINUTE).toISOString(),
    next_run: new Date(NOW + 4 * MINUTE).toISOString(),
  })

describe('signed site monitoring', () => {
  const path = '/api/app/act/monitoring'
  const id = 'site:seeyousunday'
  const host = 'phone.example.dev'
  it('edits an existing launch check and restores it without affecting the diagnostic or a custom monitor', async () => {
    reports(1, 1)
    status.upsert([launch()])
    const read = async () => (await call('GET', '/api/app/items', { headers: { host } })).body
    const first = await read()
    const item = first.builtins.find((s: { id: string }) => s.id === id)
    expect(item.builtin).toMatchObject({ source: 'launch', phone: true })
    expect(first.monitors).toEqual([])
    const post = (body: Record<string, unknown>) => call('POST', path, { headers: { host }, body })
    const edited = { ...item, title: 'Pilot', homeMin: 15, phoneMin: 30, alerts: true }
    expect((await post({ op: 'save', monitor: edited, nonce: 'update' })).status).toBe(200)
    const health = await call('GET', '/api/app/health', { headers: { host } })
    expect(health.body.builtins).toContainEqual(
      expect.objectContaining({ id, title: 'Pilot', homeMin: 15, phoneMin: 30, alerts: true }),
    )
    expect(
      (await post({ op: 'save', monitor: { ...edited, enabled: false }, nonce: 'pause' })).status,
    ).toBe(200)
    const paused = await read()
    expect(paused.site_alerts).not.toContain(id)
    expect(paused.monitoring).toMatchObject([
      { id, title: 'Pilot', alerts: false, state: 'off', next_at: null },
    ])
    expect((await post({ id, alerts: false, nonce: 'paused' })).status).toBe(409)
    expect(monitoring.noticeChoice(id, 'phone')).toBe(true)
    expect((await post({ op: 'delete', id, nonce: 'delete' })).status).toBe(200)
    // A stale choice from a peer must not bring back the removed check.
    monitoring.setNoticeChoice(id, 'phone', true)
    const removed = await read()
    expect(removed.site_alerts).not.toContain(id)
    expect((await call('GET', '/api/app/health')).body.site_alerts).not.toContain(id)
    expect(removed.builtins).not.toContainEqual(expect.objectContaining({ id }))
    expect(removed.removedBuiltins).toMatchObject([{ id }])
    expect(removed.monitoring).toEqual([])
    expect(status.read().rows.some((s) => s.id === launch().id)).toBe(true)
    expect((await post({ id, alerts: true, nonce: 'legacy' })).status).toBe(404)
    status.upsert([row({ id: 'here/site-jobs', what: 'jobs.example.dev' })])
    const legacy = await post({ id: 'site:jobs', alerts: true, nonce: 'legacy-other' })
    expect(legacy.body.monitoring).toMatchObject([{ id: 'site:jobs', alerts: true }])
    expect((await post({ op: 'restore', id, nonce: 'restore' })).body.removedBuiltins).toEqual([])
    expect((await read()).builtins).toContainEqual(
      expect.objectContaining({ id, enabled: true, alerts: false, phoneMin: 0, title: item.title }),
    )
  })
  it('separates phone alerts from legacy public fallback and keeps unrelated switches', async () => {
    reports(1, 1)
    status.upsert([launch()])
    const post = (body: Record<string, unknown>) => call('POST', path, { headers: { host }, body })
    const monitor = { ...monitoring.monitorSetting(id), phoneMin: 0, alerts: false }
    expect((await post({ op: 'save', monitor, nonce: 'no-fallback' })).status).toBe(200)
    expect((await post({ id, alerts: true, nonce: 'alerts' })).status).toBe(200)
    monitoring.setNoticeChoice('site:legacy', 'phone', true)
    monitoring.setNoticeChoice('site:port', 'phone', true)
    for (const url of ['/api/app/health', '/api/app/items']) {
      const { body } = await call('GET', url, { headers: { host } })
      expect(body.builtins).toContainEqual(
        expect.objectContaining({ id, alerts: true, phoneMin: 0 }),
      )
      expect(body.site_alerts).toEqual(['site:legacy', 'site:port'])
    }
  })
  it('shares signed monitor edits, checks, histories and deletion with the home settings', async () => {
    // An empty standby can answer before it has any built-in site or host reports.
    const initial = await call('GET', '/api/app/items', { headers: { host } })
    expect(initial.status).toBe(200)
    expect(initial.body.unavailable).toContain('Status')
    expect(initial.body.monitors).toEqual([])
    const post = (body: Record<string, unknown>) => call('POST', path, { headers: { host }, body })
    const saved = await post({
      op: 'save',
      monitor: { ...newMonitor, target: 'example.com', alerts: true },
      nonce: 'new',
    })
    expect(saved.status).toBe(200)
    const first = await call('GET', '/api/app/items', { headers: { host } })
    expect(first.body.monitors).toEqual(saved.body.monitors)
    expect(feedRevision(first.body)).not.toBe(feedRevision(initial.body))
    const config = saved.body.monitors[0]
    expect(config).toMatchObject({
      target: 'https://example.com/',
      phoneMin: 30,
      homeMin: 5,
      alerts: true,
    })
    expect(monitoring.noticeChoice(config.id, 'phone')).toBe(true)
    const updated = { ...config, phoneMin: 15, homeMin: 1 }
    await post({ op: 'save', monitor: updated, nonce: 'edited' })
    const checked = await post({ op: 'check', id: config.id, nonce: 'checked' })
    expect(checked.body.monitors[0].latest.ms).toBe(106)
    for (const url of ['/api/app/health', '/api/app/items']) {
      const { body } = await call('GET', url, { headers: { host } })
      expect(body.monitors).toMatchObject([{ id: config.id, phoneMin: 15, homeMin: 1 }])
    }
    const history = await post({ op: 'history', id: config.id, days: 7, nonce: 'history' })
    expect(history.body.points).toHaveLength(1)
    expect((await post({ op: 'delete', id: config.id, nonce: 'removed' })).body.monitors).toEqual(
      [],
    )
    expect(monitoring.noticeChoice(config.id, 'phone')).toBeNull()
  })
  it('keeps existing job failures in Needs you without duplicating the per-site checks', async () => {
    reports(1, 1)
    status.upsert([
      { ...launch(), state: 'failed' },
      row({
        id: 'here/site-jobs',
        what: 'jobs.example.dev',
        state: 'warn',
        last_run: new Date(NOW).toISOString(),
        next_run: new Date(NOW + 5 * MINUTE).toISOString(),
      }),
    ])
    const { body } = await call('GET', '/api/app/items')
    expect(body.needs_you).toMatchObject([{ id: 'k:jobs/seeyousunday-launch-check' }])
    expect(body.monitoring).toMatchObject([
      { id, state: 'failed' },
      { id: 'site:jobs', state: 'warn' },
    ])
  })
  it('keeps all enabled phone switches when this server has only some site reports', async () => {
    reports(1, 1)
    status.upsert([launch()])
    monitoring.setNoticeChoice(id, 'phone', true)
    monitoring.setNoticeChoice('site:jobs', 'phone', true)
    const read = vi.spyOn(monitoring, 'noticeChoices')
    const { body } = await call('GET', '/api/app/items')
    expect(body.monitoring).toMatchObject([{ id, alerts: true }])
    expect(body.site_alerts).toEqual(['site:jobs', id])
    expect(read).toHaveBeenCalledTimes(1)
    monitoring.setNoticeChoice('site:jobs', 'phone', false)
    const next = (await call('GET', '/api/app/items')).body
    expect(next.site_alerts).toEqual([id])
    expect(feedRevision(next)).not.toBe(feedRevision(body))
  })
  it('saves the same owner switch as Settings and wakes the feed without changing other switches', async () => {
    reports(1, 1)
    status.upsert([launch()])
    monitoring.setNoticeChoice(id, 'desktop', true)
    monitoring.setNoticeChoice('approval', 'phone', true)
    const phoneSites = async () =>
      (await call('GET', '/api/app/health', { headers: { host } })).body.site_alerts
    expect(await phoneSites()).toEqual([])
    const first = (await call('GET', '/api/app/items', { headers: { host } })).body
    expect(first.monitoring).toEqual([
      {
        id,
        title: 'seeyousunday.com',
        state: 'ok',
        alerts: false,
        checked_at: NOW / 1000 - 60,
        next_at: NOW / 1000 + 240,
        detail: expect.stringContaining('signup'),
      },
    ])
    const options = { headers: { host }, body: { id, alerts: true, nonce: 'first' } }
    const reply = await call('POST', path, options)
    expect(reply.status).toBe(200)
    expect(reply.body).toMatchObject({ ok: true, monitoring: [{ id, alerts: true }] })
    expect(monitoring.noticeChoice(id, 'phone')).toBe(true)
    expect(await phoneSites()).toEqual([id])
    expect((await call('POST', path, options)).status).toBe(409)
    const second = (await call('GET', '/api/app/items')).body
    expect(feedRevision(second)).not.toBe(feedRevision(first))
    const off = await call('POST', path, { body: { id, alerts: false, nonce: 'second' } })
    expect(off.body.monitoring[0].alerts).toBe(false)
    expect(await phoneSites()).toEqual([])
    expect(monitoring.noticeChoice(id, 'desktop')).toBe(true)
  })
  it('refuses unsigned edits, other notice types, absent sites and nonboolean settings', async () => {
    reports(1, 1)
    status.upsert([launch()])
    expect(
      (
        await call('POST', path, {
          headers: { host, 'x-nightshift-sig': 'AAAA' },
          body: { id, alerts: true },
        })
      ).status,
    ).toBe(401)
    for (const other of ['approval', 'source:seeyousunday', 'site:missing']) {
      expect((await call('POST', path, { body: { id: other, alerts: true } })).status).toBe(404)
    }
    expect((await call('POST', path, { body: { id, alerts: 'false' } })).status).toBe(400)
    expect(monitoring.noticeChoices().size).toBe(0)
  })
})

describe('signed calls', () => {
  it('removes exactly the named phone and preserves other paired phones', async () => {
    const other = {
      ...(phones.get(device) as NonNullable<ReturnType<typeof phones.get>>),
      id: 'other-test-phone',
      fcm_token: 'other-token',
    }
    await phones.register(other)
    const reply = await call('DELETE', `/api/phone-app/${device}`)
    expect(reply.status).toBe(200)
    expect(reply.body).toEqual({ removed: true })
    expect(phones.get(device)).toBeNull()
    expect(grantMessages.at(-1)).toEqual({
      op: 'phone-sync',
      pairings: { [other.id]: phones.get(other.id)?.pairing_id },
    })
    expect(phones.get(other.id)).toMatchObject(other)
    expect(phones.get(other.id)?.pairing_id).toEqual(expect.any(String))
    expect((await call('DELETE', `/api/phone-app/${device}`)).body).toEqual({ removed: false })
  })

  it('removes a phone during a host outage and reconciles the authoritative list on the next pass', async () => {
    let online = false
    const offline = new PhoneRegistry(phones.path, NOW / 1000, async (pairings) => {
      if (!online) throw new Error('unavailable')
      grantMessages.push(pairings)
    })
    expect(await offline.remove(device)).toBe(true)
    expect(phones.get(device)).toBeNull()
    online = true
    await offline.reconcileApprovals()
    expect(grantMessages).toEqual([{}])
    writeFileSync(phones.path, 'broken')
    await offline.reconcileApprovals()
    expect(grantMessages).toHaveLength(1)
  })
  it('reports phone receipt metadata to the owner without pairing keys or tokens', async () => {
    const ack = { id: 'test-message', received_at: NOW / 1000, shown: true }
    await phones.ack(device, { acks: [{ t: 'm', ...ack }] }, NOW / 1000)
    const reply = await call('GET', '/api/phone-app')
    expect(reply.body.phones[0].last_message_ack).toEqual(ack)
    expect(Object.keys(reply.body.phones[0]).sort()).toEqual([
      'id',
      'last_ack',
      'last_message_ack',
      'name',
    ])
  })

  it('refuses a missing, wrong or old signature with {error}', async () => {
    const plain = await call('GET', '/api/app/health', { headers: { 'x-nightshift-sig': 'AAAA' } })
    expect(plain.status).toBe(401)
    expect(plain.body.error).toMatch(/signature/)
    const stranger = await call('GET', '/api/app/health', {
      headers: { 'x-nightshift-device': 'nobody' },
    })
    expect(stranger.status).toBe(401)
    expect(stranger.body.error).toMatch(/unknown device/)
    const late = await call('GET', '/api/app/health', { ts: Math.floor(NOW / 1000) - 400 })
    expect(late.status).toBe(401)
    expect(late.body.error).toMatch(/clock/)
  })

  it('does not accept a signature made for another path or body', async () => {
    const reply = await call('POST', '/api/app/token', {
      body: { fcm_token: 'new' },
      headers: { 'x-nightshift-sig': 'MEUCIQ' },
    })
    expect(reply.status).toBe(401)
  })
})

describe('health', () => {
  it('reports just the enabled site switches without waiting for site reports', async () => {
    monitoring.setNoticeChoice('site:port', 'phone', true)
    monitoring.setNoticeChoice('site:jobs', 'phone', false)
    monitoring.setNoticeChoice('site:aico', 'phone', true)
    const read = vi.spyOn(status, 'read')
    const { body } = await call('GET', '/api/app/health')
    expect(body.site_alerts).toEqual(['site:aico', 'site:port'])
    expect(read).toHaveBeenCalledTimes(1)
  })
  it('sends the local alert choices with the existing background check and foreground read', async () => {
    for (const path of ['/api/app/health', '/api/app/items']) {
      expect((await call('GET', path)).body.phone_local_off).toEqual(['phone-update'])
    }
  })

  it('is fresh when aico-web and a host check both reported lately, as the older of the two', async () => {
    reports(2, 20)
    const reply = await call('GET', '/api/app/health')
    expect(reply.status).toBe(200)
    expect(reply.body).toMatchObject({
      ok: true,
      now: NOW / 1000,
      checked_at: (NOW - 20 * MINUTE) / 1000,
    })
    expect(reply.body.line).toMatch(/^last check \d\d:\d\d, phone confirmed never$/)
  })

  it('has no checked_at when the host checks have not reported, so the phone sees it stale', async () => {
    reports(2, null)
    const reply = await call('GET', '/api/app/health')
    expect(reply.body.checked_at).toBeNull()
  })

  it('goes stale when aico-web itself stopped reporting', async () => {
    reports(90, 1)
    const reply = await call('GET', '/api/app/health')
    expect(reply.body.checked_at).toBe((NOW - 90 * MINUTE) / 1000)
  })

  it('records the probe, and answers 503 {drill:true} during a drill', async () => {
    reports(1, 1)
    await call('GET', '/api/app/health')
    expect(phones.get(device)?.last_probe).toBe(NOW / 1000)
    setDrill(dir, 10, NOW)
    const drill = await call('GET', '/api/app/health')
    expect(drill.status).toBe(503)
    expect(drill.body).toEqual({ drill: true })
    setDrill(dir, null, NOW)
    expect((await call('GET', '/api/app/health')).status).toBe(200)
  })

  it('moves the probe only for a request signed later than the last one', async () => {
    reports(1, 1)
    const at = NOW / 1000
    await call('GET', '/api/app/health', { ts: at - 30 })
    expect(phones.get(device)?.last_probe).toBe(at - 30)
    await call('GET', '/api/app/health', { ts: at - 60 }) // a copy of an older request
    expect(phones.get(device)?.last_probe).toBe(at - 30)
    await call('GET', '/api/app/health', { ts: at - 30 })
    expect(phones.get(device)?.last_probe).toBe(at - 30)
    await call('GET', '/api/app/health', { ts: at + 100 }) // never ahead of this clock
    expect(phones.get(device)?.last_probe).toBe(at)
  })

  it('shows only the requesting phone’s delivery status even with a newer second handset', async () => {
    const original = phones.get(device)!
    await phones.register({
      ...original,
      id: 'other-test-phone',
      fcm_token: 'other-token',
      last_ack: NOW / 1000,
    })
    const reply = await call('GET', '/api/app/health')
    expect(reply.body.phone_confirmed_at).toBeNull()
    expect((await call('GET', '/api/app/items')).body.health).toMatchObject({
      phone_confirmed_at: null,
    })
  })

  it('says why the phone cannot buzz, after an ack says notifications are off', async () => {
    reports(1, 1)
    await call('POST', '/api/app/ack', {
      body: { acks: [], state: { notifications: false, app_version: '0.3.0' } },
    })
    const reply = await call('GET', '/api/app/health')
    expect(reply.body.line).toMatch(/phone can't buzz: notifications are off/)
    expect(reply.body.phone_confirmed_at).toBe(NOW / 1000)
  })
})

describe('items', () => {
  it('lists Status problems, open questions with a button per option, and recent notices', async () => {
    reports(1, 1)
    status.upsert([
      row({
        id: 'here/check-bad',
        what: 'Backups',
        kind: 'backup',
        state: 'failed',
        meaning: 'Last run failed.',
      }),
    ])
    asks = [ask(), ask({ id: '000000000001', question: 'Row ask', state: 'open' })]
    notify.setRowAsk('here/check-bad', '000000000001', NOW)
    const stored = notify.accept(
      parseNotice({
        v: 1,
        source: 'tester',
        kind: 'alert',
        severity: 'warning',
        title: 'Disk is filling',
        body: '90 percent.',
        push: 'phone',
        interrupt: 'needs-you',
        open: 'https://aico.example.dev/status',
      }),
      'local',
      [device],
      NOW - 5 * MINUTE,
    )
    notify.accept(
      parseNotice({
        v: 1,
        source: 'tester',
        kind: 'info',
        severity: 'info',
        title: 'Desktop only',
        body: 'x',
      }),
      'local',
      [],
      NOW,
    )

    const reply = await call('GET', '/api/app/items')
    expect(reply.status).toBe(200)
    const needs = reply.body.needs_you
    expect(needs.map((r: { id: string }) => r.id)).toEqual(['q:a1b2c3d4e5f6', 'k:here/check-bad'])
    expect(needs[1]).toMatchObject({
      title: 'Backups failed',
      severity: 'critical',
      state: 'Failed',
      item: null,
    })
    expect(needs[1].actions[0]).toMatchObject({
      id: 'open',
      url: 'https://aico.example.dev/status',
    })
    const question = needs[0]
    expect(question).toMatchObject({
      item: 'a1b2c3d4e5f6',
      state: 'Needs your answer',
      age: '10 min',
    })
    expect(question.actions.map((a: { label: string }) => a.label)).toEqual([
      'Yes (recommended)',
      'Later',
      'Open in Aico to add a note',
    ])
    expect(question.actions[0].id).toMatch(/^choice:0:[0-9a-f]{8}$/)
    expect(reply.body.recent).toHaveLength(1)
    expect(reply.body.recent[0]).toMatchObject({
      id: `n:${stored.id}`,
      item: stored.id,
      title: 'Disk is filling',
      age: '5 min ago',
      url: 'https://aico.example.dev/status',
    })
    expect(reply.body.health.ok).toBe(true)
  })

  it('distinguishes long answers through the last character and posts the original choice', async () => {
    const question =
      'Should we move the pilot website and signup form to the new hosting account before tomorrow’s demo or wait for the leads to verify the test submission, check the backup and review the domain settings?'
    const prefix =
      'Use the previous backup to move the public website and its signup form to the new server in region '
    const options = [`${prefix}1`, `${prefix}2`]
    asks = [ask({ question, options, recommended: 1 })]
    const item = (await call('GET', '/api/app/items')).body.needs_you[0]
    expect(item.title).toBe(question)
    expect(item.actions).toMatchObject([
      { label: options[0], tier: 'plain' },
      { label: `${options[1]} (recommended)`, tier: 'plain' },
      { id: 'open' },
    ])
    const reply = await call('POST', `/api/app/items/${item.item}/act`, {
      body: { action: item.actions[1].id },
    })
    expect(reply.body.text).toBe(`Answered: ${options[1]}.`)
    expect(answered).toEqual([{ id: ask().id, option: 1 }])
  })

  it('keeps review material in Aico and identifies optional files without losing quick replies', async () => {
    const path = '/fixture/brief.md'
    const command = 'check --fixture'
    const open = 'https://outside.example/review'
    asks = [
      ask({
        body: `${path} ${command} ${open} token=example-only ${'More details. '.repeat(100)}`,
        command,
        open,
        attached: [{ path, name: 'brief.md', kind: 'file', size: 100 }],
        wantsFiles: { min: 0, max: 3, hint: null },
      }),
    ]
    const item = (await call('GET', '/api/app/items')).body.needs_you[0]
    for (const cue of ['1 attachment', 'Command', 'Linked page', 'Optional upload', 'Full details'])
      expect(item.body).toContain(cue)
    for (const value of ['brief.md', command, open, 'example-only'])
      expect(JSON.stringify(item)).not.toContain(value)
    expect(item.actions).toMatchObject([
      { tier: 'plain' },
      { tier: 'plain' },
      { id: 'open', label: 'Add files or a note in Aico', url: item.url },
    ])
    expect(item.url).toBe(`https://aico.example.dev/?ask=${ask().id}`)
  })

  it('routes required uploads and written replies to their own question in Aico', async () => {
    asks = [
      ask({ wantsFiles: { min: 2, max: 3, hint: null } }),
      ask({ id: '000000000002', options: [], recommended: null }),
    ]
    const [upload, reply] = (await call('GET', '/api/app/items')).body.needs_you
    expect(upload.item).toBeNull()
    expect(upload.body).toContain('2–3 files required')
    expect(upload.body).toContain('Yes (recommended)')
    expect(upload.actions).toEqual([
      {
        id: 'open',
        label: 'Add files in Aico',
        tier: 'view',
        url: `https://aico.example.dev/?ask=${ask().id}`,
      },
    ])
    expect(reply.item).toBeNull()
    expect(reply.actions).toMatchObject([
      { label: 'Write a reply in Aico', url: 'https://aico.example.dev/?ask=000000000002' },
    ])
    expect(answered).toEqual([])
  })

  it('avoids ambiguous quick answers when choices differ only by their attached paths', async () => {
    const paths = ['/fixture/draft.md', '/fixture/final.md']
    asks = [
      ask({
        command: 'ls',
        question: 'Which details should we share?',
        options: paths.map((path) => `Share ${path}`),
        attached: paths.map((path) => ({ path, name: 'notes.md', kind: 'file', size: 100 })),
      }),
    ]
    const item = (await call('GET', '/api/app/items')).body.needs_you[0]
    expect(item.title).toBe('Which details should we share?')
    expect(item.body).toContain('Review the full choices in Aico')
    expect(JSON.stringify(item)).not.toContain('/fixture/')
    expect(item.actions).toMatchObject([{ id: 'open', label: 'Review details in Aico' }])
  })

  it('keeps only current unread messages and separates phone grants from ordinary actions', async () => {
    const id = 'e'.repeat(32)
    grants = [
      {
        id,
        title: 'Open Chrome?',
        url: `https://aico.example/grants?request=${id}`,
        reason: 'Review billing',
        requester: 'desktop',
        expiresInS: 90,
        expires: NOW / 1000 + 90,
        mobile_approval: true,
        grant: 'owner-chrome',
        minutes: 10,
      },
    ]
    asks = [ask()]
    const push = (key: string, fields = {}, at = NOW - 1000) =>
      notify.accept(
        parseNotice({
          v: 1,
          source: 'aico',
          title: 'Check request',
          body: 'Review.',
          severity: 'warning',
          interrupt: 'needs-you',
          key,
          ...fields,
        }),
        'local',
        [device],
        at,
      ).id
    push(`approve:elevate:${id}`)
    push('ask:' + asks[0]?.id)
    const done = push('read')
    notify.markRead([done], 'desktop', NOW)
    push('closed')
    push('closed', { severity: 'ok', interrupt: undefined }, NOW)
    push('timeout', { expires: 60 }, NOW - 61000)
    push('new')
    const { body } = await call('GET', '/api/app/items')
    expect(body.needs_you[0]).toMatchObject({
      id: 'a:' + id,
      item: null,
      body: 'Review billing',
      mobile_approval: true,
      requester: 'desktop',
      ends: NOW / 1000 + 90,
    })
    expect(body.recent).toHaveLength(1)
  })

  it('links hardware requests to the browser without enabling phone biometrics', async () => {
    const url = 'https://aico.example.dev/grants?request=abc'
    grants = [
      {
        id: 'abc',
        url,
        title: 'GitHub admin?',
        reason: 'Review',
        grant: 'github-admin',
        minutes: 5,
        expiresInS: 180,
        mobile_approval: false,
        approval_tier: 'hardware_key',
      },
    ]
    const { body } = await call('GET', '/api/app/items')
    expect(body.needs_you[0]).toMatchObject({
      approval_tier: 'hardware_key',
      actions: [{ id: 'open', url }],
    })
    expect(body.needs_you[0].mobile_approval).toBeUndefined()
  })

  it('keeps snoozes and directs approvals to the tray, with a review link on the phone', async () => {
    asks = [ask({ snoozedUntil: NOW + MINUTE })]
    const url = 'https://aico.example.dev/grants?request=abc'
    grants = [{ id: 'abc', url, title: 'Access?', expiresInS: 180 }]
    const { body } = await call('GET', '/api/app/items')
    expect(body.needs_you).toHaveLength(1)
    expect(body.needs_you[0].body).toContain('Aico tray')
    expect(body.needs_you[0].actions).toEqual([
      { id: 'open', label: 'Review request', tier: 'view', url },
    ])
  })

  it('keeps available questions when approvals and Status cannot be read', async () => {
    grants = null
    asks = [ask()]
    const { body } = await call('GET', '/api/app/items')
    expect(body.needs_you[0].id).toBe('q:a1b2c3d4e5f6')
    expect(body.unavailable).toEqual(['Status', 'approvals'])
  })

  it('shows an empty list as empty', async () => {
    const reply = await call('GET', '/api/app/items')
    expect(reply.body.needs_you).toEqual([])
    expect(reply.body.recent).toEqual([])
  })
})

describe('signed phone approval bridge', () => {
  it('keeps desktop-only enrollments off unrelated phones', async () => {
    grants = ['phone-enroll', 'browser-enroll'].map((grant) => ({
      id: grant,
      grant,
      title: 'Add key?',
      url: 'https://aico.example/grants',
      expiresInS: 60,
    }))
    expect((await call('GET', '/api/app/items')).body.needs_you).toEqual([])
  })
  it('revokes the old approval on replacement and binds to the new pairing', async () => {
    const old = phones.get(device)!
    await phones.register(old)
    await expect(phones.withPairing(old, async () => true)).rejects.toThrow(/pairing changed/)
    const body = { public_key: 'AQID', pairing_id: 'spoofed' }
    expect((await call('POST', '/api/app/approvals/status', { body })).status).toBe(200)
    expect(grantMessages).toEqual([
      { op: 'phone-sync', pairings: { [device]: phones.get(device)?.pairing_id } },
      {
        op: 'phone-status',
        phone: device,
        public_key: 'AQID',
        pairing_id: phones.get(device)?.pairing_id,
      },
    ])
  })

  it('uses the paired device and selected operation only, never authority from the payload', async () => {
    const url = '/api/app/approvals/enroll'
    const body = { op: 'answer', phone: 'different', public_key: 'AQID', grant: 'owner-chrome' }
    expect(
      (await call('POST', url, { headers: { 'x-nightshift-sig': 'AAAA' }, body })).status,
    ).not.toBe(200)
    expect(grantMessages).toEqual([])
    expect((await call('POST', url, { body })).status).toBe(200)
    expect(grantMessages).toEqual([
      { op: 'phone-enroll', phone: device, pairing_id: 'legacy', public_key: 'AQID' },
    ])
    expect((await call('POST', '/api/app/approvals/use', { body })).status).not.toBe(200)
    expect((await call('POST', '/api/app/approvals/answer', { body })).status).not.toBe(200)
    expect(grantMessages).toHaveLength(1)
  })
})
describe('act', () => {
  async function choiceFor(index: number): Promise<string> {
    asks = [ask()]
    const items = await call('GET', '/api/app/items')
    return items.body.needs_you[0].actions[index].id
  }

  it('answers the question with the option the button names', async () => {
    const action = await choiceFor(1)
    const { id } = notify.accept(
      parseNotice(askNotice(ask(), null, 'aico.example.dev')),
      'local',
      [device],
      NOW,
    )
    const tray = () =>
      buildTray({
        now: NOW,
        publicHost: 'aico.example.dev',
        status: status.read(),
        notices: notify.list(),
        marks: notify.readMarks(),
        asks,
        askError: null,
        rowAsks: new Set(),
        approvals: [],
      })
    expect(tray().summary).toMatchObject({ unread_rows: [] })
    const reply = await call('POST', '/api/app/items/a1b2c3d4e5f6/act', { body: { action } })
    expect(reply.status).toBe(200)
    expect(reply.body).toMatchObject({ ok: true, text: 'Answered: Later.' })
    expect(answered).toEqual([{ id: 'a1b2c3d4e5f6', option: 1 }])
    // Keep the single live ask, and still mark the stored copy read.
    expect(tray().summary).toMatchObject({ unread_rows: [] })
    expect(notify.readMarks().reads.has(id)).toBe(true)
    expect(tray().read_marks).toMatchObject({
      pushes: [expect.objectContaining({ id: ask().id, read_at: NOW / 1000 })],
    })
  })

  it('takes the older route by row id too', async () => {
    const action = await choiceFor(0)
    const reply = await call('POST', '/api/app/act', { body: { row: 'q:a1b2c3d4e5f6', action } })
    expect(reply.body.ok).toBe(true)
    expect(answered).toEqual([{ id: 'a1b2c3d4e5f6', option: 0 }])
  })

  it('says no longer open when the ask closed or its options changed', async () => {
    const action = await choiceFor(0)
    asks = [ask({ state: 'answered' })]
    const closed = await call('POST', '/api/app/items/a1b2c3d4e5f6/act', { body: { action } })
    expect(closed.status).toBe(409)
    expect(closed.body.error).toBe('No longer open.')
    asks = [ask({ options: ['No', 'Never'] })]
    const changed = await call('POST', '/api/app/items/a1b2c3d4e5f6/act', {
      body: { action },
      ts: NOW / 1000 + 1,
    })
    expect(changed.status).toBe(409)
    expect(changed.body.error).toBe('No longer open.')
    expect(answered).toEqual([])
    expect(notify.readMarks().reads.size).toBe(0)
  })

  it('answers the plain 404 the app looks for when there is no such item', async () => {
    const reply = await call('POST', '/api/app/items/ffffffffffff/act', {
      body: { action: 'mark-read' },
    })
    expect(reply.status).toBe(404)
    expect(reply.body).toEqual({ error: 'not found' })
    const noAction = await call('POST', '/api/app/items/ffffffffffff/act', { body: {} })
    expect(noAction.status).toBe(400)
  })

  it('marks a notice read, and refuses an action it does not offer', async () => {
    const stored = notify.accept(
      parseNotice({
        v: 1,
        source: 'tester',
        kind: 'alert',
        severity: 'warning',
        title: 'T',
        body: 'B',
        push: 'phone',
        interrupt: 'needs-you',
      }),
      'local',
      [device],
      NOW,
    )
    const read = await call('POST', `/api/app/items/${stored.id}/act`, {
      body: { action: 'mark-read' },
    })
    expect(read.body).toMatchObject({ ok: true, text: 'Marked read.' })
    expect(notify.readMarks().reads.has(stored.id)).toBe(true)
    const odd = await call('POST', `/api/app/items/${stored.id}/act`, { body: { action: 'mute' } })
    expect(odd.status).toBe(400)
  })
})

describe('a signed POST is used once', () => {
  const body = { fcm_token: 'once' }
  const path = '/api/app/token'
  const signOnce = (ts = String(Math.floor(NOW / 1000))) =>
    sign('sha256', Buffer.from(canonical('POST', path, ts, Buffer.from(JSON.stringify(body)))), {
      key: privateKey,
      dsaEncoding: 'der',
    })
  const send = (sig: string) => call('POST', path, { body, headers: { 'x-nightshift-sig': sig } })

  it('answers a copy of the same signed request with 409, and a new signature is a new request', async () => {
    const sig = signOnce().toString('base64url')
    expect((await send(sig)).status).toBe(200)
    const copy = await send(sig)
    expect(copy.status).toBe(409)
    expect(copy.body.error).toMatch(/already used/)
    expect((await call('POST', path, { body, ts: NOW / 1000 + 1 })).status).toBe(200)
  })

  it('does not let a respelled signature through as a new key', async () => {
    const sig = signOnce().toString('base64url')
    expect((await send(sig)).status).toBe(200)
    for (const spelled of [`${sig}=`, `${sig}!`]) expect((await send(spelled)).status).toBe(409)
  })

  it('refuses a respelled signature before any use, and that does not burn the real one', async () => {
    const sig = signOnce().toString('base64url')
    for (const spelled of [`${sig}=`, `${sig}!`]) expect((await send(spelled)).status).toBe(401)
    expect((await send(sig)).status).toBe(200)
  })

  it('treats the other half of the same signature (r, n-s) as the same request', async () => {
    const n = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n
    const der = signOnce()
    // DER: 30 len 02 rl r 02 sl s
    const rl = der[3] as number
    const r = der.subarray(4, 4 + rl)
    const s = BigInt(`0x${der.subarray(6 + rl).toString('hex')}`)
    const flipped = n - s
    const sBytes = Buffer.from(flipped.toString(16).padStart(64, '0'), 'hex')
    const sInt = sBytes[0] & 0x80 ? Buffer.concat([Buffer.from([0]), sBytes]) : sBytes
    const body2 = Buffer.concat([
      Buffer.from([2, r.length]),
      r,
      Buffer.from([2, sInt.length]),
      sInt,
    ])
    const other = Buffer.concat([Buffer.from([0x30, body2.length]), body2])
    expect(other.equals(der)).toBe(false)
    expect((await send(der.toString('base64url'))).status).toBe(200)
    expect((await send(other.toString('base64url'))).status).toBe(409)
  })

  it('does not reopen after a restart: a POST signed before the process started is refused', () => {
    const file = phones.path
    const later = new PhoneRegistry(file, NOW / 1000 + 10)
    const bodyBuf = Buffer.from(JSON.stringify(body))
    const ts = String(Math.floor(NOW / 1000))
    const sig = sign('sha256', Buffer.from(canonical('POST', path, ts, bodyBuf)), {
      key: privateKey,
      dsaEncoding: 'der',
    }).toString('base64url')
    const headers = {
      'x-nightshift-device': device,
      'x-nightshift-ts': ts,
      'x-nightshift-sig': sig,
    }
    let caught: unknown
    try {
      later.verify('POST', path, headers, bodyBuf, NOW / 1000 + 20)
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(AppError)
    expect((caught as AppError).status).toBe(409)
    // a GET is not remembered at all, so it is not held back
    const get = {
      ...headers,
      'x-nightshift-sig': sign('sha256', Buffer.from(canonical('GET', path, ts, Buffer.alloc(0))), {
        key: privateKey,
        dsaEncoding: 'der',
      }).toString('base64url'),
    }
    expect(later.verify('GET', path, get, Buffer.alloc(0), NOW / 1000 + 20).id).toBe(device)
  })
})

describe('the phone host', () => {
  const onPhoneHost = (method: string, path: string) =>
    call(method, path, { headers: { host: 'phone.example.dev' } })

  it('answers the phone routes there, signed like anywhere else', async () => {
    expect((await onPhoneHost('GET', '/api/app/health')).status).toBe(200)
    const unsigned = await call('GET', '/api/app/health', {
      headers: { host: 'phone.example.dev', 'x-nightshift-sig': 'AAAA' },
    })
    expect(unsigned.status).toBe(401)
  })

  it('refuses every other path there, however it is written', async () => {
    for (const path of [
      '/api/status',
      '/api/app',
      '/api/app/../status',
      '/api/app/%2e%2e/status',
      '/api/app/%2E%2E/status',
      '/api/app/x/%2fstatus',
      '/api/app//health',
      '/api/app/..%5cstatus',
      '/',
    ]) {
      const reply = await onPhoneHost('GET', path)
      expect([path, reply.status]).toEqual([path, 403])
    }
    const page = await onPhoneHost('GET', '/api/app/health?x=1')
    expect(page.status).toBe(200)
  })

  it('keeps the owner routes on the owner hosts', async () => {
    expect((await call('GET', '/api/app/health')).status).toBe(200)
  })
})

describe('token and ack', () => {
  it('catches up once when deferred site pushes reach a standby before the notices do', async () => {
    const peer = new NotifyStore(':memory:', { hostName: 'primary' })
    const handle = (store: NotifyStore) => ({
      ...store.syncParts(),
      set: 'notify',
      tables: NOTIFY_SYNC_TABLES,
      schemaVersion: () => NOTIFY_SCHEMA_VERSION,
    })
    try {
      const ids = ['site:port', 'site:jobs'].map((key) => {
        monitoring.setNoticeChoice(key, 'phone', true)
        return peer.accept(
          {
            ...parseNotice({
              v: 1,
              source: 'aico',
              key,
              title: 'Check',
              body: 'Problem',
              severity: 'warning',
            }),
            push: 'phone',
          },
          'local',
          [device],
          NOW - MINUTE,
        ).id
      })
      syncNotices.mockImplementationOnce(async () => {
        applyPage(handle(notify), changesSince(handle(peer), 0, 100).rows)
      })
      const ack = async (nonce: number, pending_sites?: string[]) =>
        (
          await call('POST', '/api/app/ack', {
            body: {
              nonce,
              pending_sites,
              acks: ids.map((id) => ({ t: 'm', shown: false, id, received_at: NOW / 1000 })),
            },
          })
        ).body
      await ack(1)
      await ack(2, ['000000000000'])
      expect(syncNotices).not.toHaveBeenCalled()
      expect((await ack(3, ids)).active_site_ids).toEqual(ids)
      expect((await ack(4, ids)).active_site_ids).toEqual(ids)
      expect(syncNotices).toHaveBeenCalledTimes(1)
    } finally {
      peer.close()
    }
  })
  it('confirms only the current site incident after reconnect, even with a full recent list', async () => {
    const key = 'site:port'
    const later = `${key}:recovered`
    monitoring.setNoticeChoice(key, 'phone', true)
    const post = (key: string, severity: 'warning' | 'ok' | 'info' = 'warning') =>
      notify.accept(
        {
          ...parseNotice({
            v: 1,
            source: 'aico',
            key,
            title: 'Site check',
            body: 'Result',
            severity,
            cooldown: 0,
          }),
          push: severity === 'ok' ? 'tray' : 'phone',
        },
        'local',
        [device],
        NOW - MINUTE,
      ).id
    let nonce = 0
    const ack = async (ids: string[], shown = false) =>
      (
        await call('POST', '/api/app/ack', {
          body: {
            nonce: ++nonce,
            acks: ids.map((id) => ({ t: 'm', id, shown, received_at: NOW / 1000 })),
          },
        })
      ).body
    const warning = post(key)
    for (let i = 0; i < 201; i++) post(`other:${i}`)
    expect((await ack([warning, warning])).active_site_ids).toEqual([warning])
    expect(await ack([warning], true)).toEqual({ ok: true })
    expect(phones.get(device)?.last_message_ack).toMatchObject({ id: warning, shown: true })

    post(key, 'ok')
    const recovery = post(later, 'info')
    expect(await ack([warning, recovery])).toEqual({
      ok: true,
      active_site_ids: [recovery],
      site_recoveries: { [recovery]: warning },
    })
    const next = post(key)
    expect(await ack([warning, recovery, next])).toEqual({
      ok: true,
      active_site_ids: [next],
      site_recoveries: {},
    })
    monitoring.setNoticeChoice(key, 'phone', false)
    expect((await ack([next])).active_site_ids).toEqual([])
    monitoring.setNoticeChoice(key, 'phone', true)
    notify.markRead([next], 'owner', NOW)
    expect((await ack([next])).active_site_ids).toEqual([])
  })
  it('keeps the rotated FCM token and what the phone last said', async () => {
    const token = await call('POST', '/api/app/token', { body: { fcm_token: 'fresh' } })
    expect(token.body).toEqual({ ok: true })
    expect(phones.get(device)).toMatchObject({ fcm_token: 'fresh', token_at: NOW / 1000 })
    expect((await call('POST', '/api/app/token', { body: {} })).status).toBe(400)

    const ack = await call('POST', '/api/app/ack', {
      body: {
        acks: [{ id: 'x', t: 'e', error: 'BadTag' }],
        state: { notifications: true, channels: { critical: 4, bogus: 1 }, app_version: '0.3.0' },
      },
    })
    expect(ack.body).toEqual({ ok: true })
    const phone = phones.get(device)
    expect(phone).toMatchObject({ last_ack: NOW / 1000, read_error: 'BadTag' })
    expect(phone?.state?.channels).toEqual({ critical: 4 })
    await call('POST', '/api/app/ack', { body: { acks: [{ id: 'y', t: 'm' }] } })
    expect(phones.get(device)?.read_error).toBeUndefined()
  })

  it('refuses a body that is not a JSON object', async () => {
    const reply = await call('POST', '/api/app/ack', { body: [1] })
    expect(reply.status).toBe(400)
  })
})

describe('update and apk', () => {
  function buildApk(code: number, name: string): string {
    const out = join(dir, 'build')
    mkdirSync(out, { recursive: true })
    writeFileSync(
      join(out, 'app-release.apk'),
      Buffer.concat([Buffer.from('PK'), Buffer.alloc(300, code)]),
    )
    writeFileSync(
      join(out, 'output-metadata.json'),
      JSON.stringify({
        elements: [{ outputFile: 'app-release.apk', versionCode: code, versionName: name }],
      }),
    )
    return join(out, 'app-release.apk')
  }

  it('has nothing to offer before a publish', async () => {
    const reply = await call('GET', '/api/app/update')
    expect(reply.status).toBe(404)
    expect(reply.body.error).toMatch(/nothing/)
    expect((await call('GET', '/api/app/apk')).status).toBe(404)
  })

  it('offers the published version, and serves the bytes the record names', async () => {
    const release = publishApk(dir, buildApk(13, '0.3.0'))
    const update = await call('GET', '/api/app/update')
    expect(update.body).toEqual({
      version_code: 13,
      version_name: '0.3.0',
      sha256: release.sha256,
      size: 302,
      download: '/api/app/apk',
    })
    const apk = await call('GET', '/api/app/apk')
    expect(apk.type).toBe('application/vnd.android.package-archive')
    expect(apk.raw.length).toBe(302)
    expect(readFileSync(join(dir, 'app', 'aico.apk')).equals(apk.raw)).toBe(true)
  })

  it('keeps the previous download available after invalid release metadata', async () => {
    publishApk(dir, buildApk(13, '0.3.0'))
    for (const [code, name] of [
      [0, 'v1'],
      [14, '   '],
    ] as const) {
      expect(() => publishApk(dir, buildApk(code, name))).toThrow(/version/)
    }
    const phone = await call('GET', '/api/app/apk')
    const browser = await call('GET', '/app/aico.apk')
    expect(browser.status).toBe(200)
    expect(browser.raw).toEqual(phone.raw)
    expect((await call('GET', '/api/app/update')).body.version_code).toBe(13)
    const app = join(dir, 'app', 'aico.apk')
    rmSync(app)
    mkdirSync(app)
    expect((await call('GET', '/app/aico.apk')).status).toBe(404)
    expect((await call('GET', '/api/app/apk')).status).toBe(404)
  })

  it('does not publish something that is not an APK', () => {
    const bad = join(dir, 'bad.apk')
    writeFileSync(bad, 'nope')
    expect(() => publishApk(dir, bad)).toThrow(/not an APK/)
  })
})

/** Opens the live feed as the test phone; `closed` settles when the server ends it. */
function openFeed(): Promise<{ closed: Promise<void>; open: () => boolean; drop: () => void }> {
  const path = '/api/app/stream'
  const ts = String(Math.floor(NOW / 1000))
  const sig = sign('sha256', Buffer.from(canonical('GET', path, ts, Buffer.alloc(0))), {
    key: privateKey,
    dsaEncoding: 'der',
  }).toString('base64url')
  return new Promise((resolve, reject) => {
    const req = request(
      {
        host: '127.0.0.1',
        port,
        path,
        headers: {
          host: `127.0.0.1:${port}`,
          'x-nightshift-device': device,
          'x-nightshift-ts': ts,
          'x-nightshift-sig': sig,
        },
      },
      (res) => {
        let over = false
        const closed = new Promise<void>((done) => {
          res.on('end', () => {
            over = true
            done()
          })
          res.on('close', () => {
            over = true
            done()
          })
        })
        res.resume()
        resolve({ closed, open: () => !over, drop: () => req.destroy() })
      },
    )
    req.on('error', (error) => {
      if ((error as NodeJS.ErrnoException).code !== 'ECONNRESET') reject(error)
    })
    req.end()
  })
}

describe('live feeds', () => {
  it('ignores the ticking age label but refreshes a changed approval', async () => {
    grants = [
      { id: 'tap', title: 'Test request', url: 'https://aico.example/grants', expiresInS: 90 },
    ]
    const { body } = await call('GET', '/api/app/items')
    const first = feedRevision(body)
    body.needs_you[0].age = '1 min left'
    expect(feedRevision(body)).toBe(first)
    body.needs_you[0].title = 'Changed request'
    expect(feedRevision(body)).not.toBe(first)
  })

  it('keeps one feed per phone: a new one closes the oldest', async () => {
    const first = await openFeed()
    const second = await openFeed()
    await first.closed
    expect(first.open()).toBe(false)
    expect(second.open()).toBe(true)
    const third = await openFeed()
    await second.closed
    expect(third.open()).toBe(true)
    third.drop()
  })

  it('closes a phone feed once the phone is unpaired', async () => {
    const feed = await openFeed()
    writeFileSync(phones.path, '[]')
    await feed.closed
    expect(feed.open()).toBe(false)
  })

  it('reads status once on /api/app/items and coalesces multi-phone SSE polls while preserving per-device revocation and in-flight changes', async () => {
    reports(1, 1)
    const statusSpy = vi.spyOn(status, 'read')
    await call('GET', '/api/app/items')
    expect(statusSpy).toHaveBeenCalledTimes(1)

    // Pair a second phone alongside the first.
    const pair2 = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
    const jwk2 = pair2.publicKey.export({ format: 'jwk' })
    const sigPub2 = Buffer.concat([
      Buffer.from([4]),
      Buffer.from(jwk2.x as string, 'base64url'),
      Buffer.from(jwk2.y as string, 'base64url'),
    ]).toString('base64url')
    const device2 = deviceIdOf(sigPub2)
    await phones.register({
      id: device2,
      sig_pub: sigPub2,
      enc_pub: 'x2',
      auth: 'y2',
      fcm_token: 'tok2',
    })

    // Build an isolated AppApi with a controllable async asks.list() to verify coalescing + in-flight changed().
    let releaseFirstAsk: (() => void) | null = null
    let askCalls = 0
    let currentAsks: Ask[] = []
    const localStatusSpy = vi.spyOn(status, 'read')
    localStatusSpy.mockClear()
    const coalescedApi = new AppApi({
      phoneLocalOff: () => [],
      phones,
      status,
      notify,
      syncNotices,
      monitoring,
      monitors: new Monitors(
        monitoring,
        { store: notify, notifier: { receive: vi.fn() } },
        async () => ({ at: NOW / 1000, state: 'ok', days: 45, detail: 'Passed.', ms: 106 }),
        () => NOW,
        new BuiltinMonitors(monitoring),
      ),
      asks: {
        list: async () => {
          askCalls += 1
          const snap = [...currentAsks]
          if (askCalls === 1) {
            await new Promise<void>((resolve) => {
              releaseFirstAsk = resolve
            })
          }
          return snap
        },
        answer: async (id) => ask({ id, state: 'answered' }),
        approvals: async () => [],
      },
      machine: 'here',
      publicHost: 'aico.example.dev',
      dataDir: dir,
      now: () => NOW,
      watchMs: 60_000, // manual trigger via connect / changed() for deterministic counts
    })
    const localRouter = new Router()
    coalescedApi.register(localRouter)
    const localServer = createWebServer(guard, localRouter, {} as TerminalHub)
    await new Promise<void>((resolve) => localServer.listen(0, '127.0.0.1', resolve))
    const localPort = (localServer.address() as AddressInfo).port

    const openFor = (devId: string, key: KeyObject) =>
      new Promise<{
        events: () => string
        closed: Promise<void>
        open: () => boolean
        drop: () => void
      }>((resolve, reject) => {
        const path = '/api/app/stream'
        const ts = String(Math.floor(NOW / 1000))
        const sig = sign('sha256', Buffer.from(canonical('GET', path, ts, Buffer.alloc(0))), {
          key,
          dsaEncoding: 'der',
        }).toString('base64url')
        const req = request(
          {
            host: '127.0.0.1',
            port: localPort,
            path,
            headers: {
              host: `127.0.0.1:${localPort}`,
              'x-nightshift-device': devId,
              'x-nightshift-ts': ts,
              'x-nightshift-sig': sig,
            },
          },
          (res) => {
            let buf = ''
            let over = false
            const closed = new Promise<void>((done) => {
              res.on('end', () => {
                over = true
                done()
              })
              res.on('close', () => {
                over = true
                done()
              })
            })
            res.on('data', (chunk) => {
              buf += chunk.toString('utf8')
            })
            resolve({ events: () => buf, closed, open: () => !over, drop: () => req.destroy() })
          },
        )
        req.on('error', (error) => {
          if ((error as NodeJS.ErrnoException).code !== 'ECONNRESET') reject(error)
        })
        req.end()
      })

    try {
      const f1 = await openFor(device, privateKey)
      // Wait for first poll to start and pause inside asks.list().
      while (!releaseFirstAsk) await new Promise((r) => setTimeout(r, 5))
      const f2 = await openFor(device2, pair2.privateKey)

      // Trigger an in-flight state change while poll #1 is paused: poll #2 must follow automatically.
      currentAsks = [ask({ id: 'deadbeef1234', question: 'Ready now?' })]
      coalescedApi.changed()
      ;(releaseFirstAsk as () => void)()

      // Wait until both streams observe the follow-up item event.
      for (let i = 0; i < 40; i += 1) {
        if (f1.events().includes('event: item') && f2.events().includes('event: item')) break
        await new Promise((r) => setTimeout(r, 10))
      }
      expect(f1.events()).toContain('event: item')
      expect(f2.events()).toContain('event: item')
      // Shared across both phones: 2 polls total (initial + follow-up), never 2x per stream, and 1 status.read() per poll.
      expect(askCalls).toBe(2)
      expect(localStatusSpy).toHaveBeenCalledTimes(2)

      // Per-device health isolation: acking ONLY phone 2 emits `event: health` ONLY to phone 2.
      await phones.ack(device2, { acks: [] }, Math.floor(NOW / 1000))
      coalescedApi.changed()
      for (let i = 0; i < 40; i += 1) {
        if (f2.events().includes('event: health')) break
        await new Promise((r) => setTimeout(r, 10))
      }
      expect(f2.events()).toContain('event: health')
      expect(f1.events()).not.toContain('event: health')

      // Per-device revocation: removing phone 1 closes ONLY phone 1 while phone 2 stays open.
      await phones.remove(device)
      coalescedApi.changed()
      await f1.closed
      expect(f1.open()).toBe(false)
      expect(f2.open()).toBe(true)
      f2.drop()
    } finally {
      coalescedApi.stop()
      localServer.closeAllConnections()
      await new Promise((resolve) => localServer.close(resolve))
    }
  })

  it('isolates a throwing SSE stream so other phones still receive events and revocation', async () => {
    const registerExtraPhone = async (suffix: string) => {
      const pair = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
      const jwk = pair.publicKey.export({ format: 'jwk' })
      const sigPub = Buffer.concat([
        Buffer.from([4]),
        Buffer.from(jwk.x as string, 'base64url'),
        Buffer.from(jwk.y as string, 'base64url'),
      ]).toString('base64url')
      const devId = deviceIdOf(sigPub)
      await phones.register({
        id: devId,
        sig_pub: sigPub,
        enc_pub: `x-${suffix}`,
        auth: `y-${suffix}`,
        fcm_token: `tok-${suffix}`,
      })
      return { devId, key: pair.privateKey }
    }
    const phoneA = await registerExtraPhone('iso-a')
    const phoneB = await registerExtraPhone('iso-b')
    const phoneC = await registerExtraPhone('iso-c')

    let currentAsks: Ask[] = []
    let askCalls = 0
    const isoApi = new AppApi({
      phoneLocalOff: () => [],
      phones,
      status,
      notify,
      syncNotices,
      monitoring,
      monitors: new Monitors(
        monitoring,
        { store: notify, notifier: { receive: vi.fn() } },
        async () => ({ at: NOW / 1000, state: 'ok', days: 45, detail: 'Passed.', ms: 106 }),
        () => NOW,
        new BuiltinMonitors(monitoring),
      ),
      asks: {
        list: async () => {
          askCalls += 1
          return [...currentAsks]
        },
        answer: async (id) => ask({ id, state: 'answered' }),
        approvals: async () => [],
      },
      machine: 'here',
      publicHost: 'aico.example.dev',
      dataDir: dir,
      now: () => NOW,
      watchMs: 60_000,
    })
    const localRouter = new Router()
    isoApi.register(localRouter)
    const localServer = createWebServer(guard, localRouter, {} as TerminalHub)
    let failFirstStream = false
    let writeThrowCount = 0
    let firstWrapped = false
    localServer.prependListener('request', (_req, res) => {
      if (firstWrapped) return
      firstWrapped = true
      const origWrite = res.write.bind(res)
      res.write = ((chunk: unknown, ...rest: unknown[]) => {
        if (failFirstStream && String(chunk).includes('event: item')) {
          writeThrowCount += 1
          throw new Error('simulated broken socket')
        }
        return (origWrite as (...args: unknown[]) => boolean)(chunk, ...rest)
      }) as typeof res.write
    })
    await new Promise<void>((resolve) => localServer.listen(0, '127.0.0.1', resolve))
    const localPort = (localServer.address() as AddressInfo).port

    const openFor = (devId: string, key: KeyObject) =>
      new Promise<{
        events: () => string
        closed: Promise<void>
        open: () => boolean
        drop: () => void
      }>((resolve, reject) => {
        const path = '/api/app/stream'
        const ts = String(Math.floor(NOW / 1000))
        const sig = sign('sha256', Buffer.from(canonical('GET', path, ts, Buffer.alloc(0))), {
          key,
          dsaEncoding: 'der',
        }).toString('base64url')
        const req = request(
          {
            host: '127.0.0.1',
            port: localPort,
            path,
            headers: {
              host: `127.0.0.1:${localPort}`,
              'x-nightshift-device': devId,
              'x-nightshift-ts': ts,
              'x-nightshift-sig': sig,
            },
          },
          (res) => {
            let buf = ''
            let over = false
            const closed = new Promise<void>((done) => {
              res.on('end', () => {
                over = true
                done()
              })
              res.on('close', () => {
                over = true
                done()
              })
            })
            res.on('data', (chunk) => {
              buf += chunk.toString('utf8')
            })
            resolve({ events: () => buf, closed, open: () => !over, drop: () => req.destroy() })
          },
        )
        req.on('error', (error) => {
          if ((error as NodeJS.ErrnoException).code !== 'ECONNRESET') reject(error)
        })
        req.end()
      })

    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const fA = await openFor(phoneA.devId, phoneA.key)
      const fB = await openFor(phoneB.devId, phoneB.key)
      const fC = await openFor(phoneC.devId, phoneC.key)
      // Wait for initial baseline polls to settle across all 3 streams.
      for (let i = 0; i < 40 && askCalls < 3; i += 1) {
        await new Promise((r) => setTimeout(r, 10))
      }
      await new Promise((r) => setTimeout(r, 20))

      // Break phoneA's stream write, emit a new ask for phoneB, and unpair phoneC on the same tick.
      failFirstStream = true
      currentAsks = [ask({ id: 'cafebabe1234', question: 'Still delivered?' })]
      await phones.remove(phoneC.devId)
      isoApi.changed()

      for (let i = 0; i < 40; i += 1) {
        if (fB.events().includes('event: item') && !fC.open()) break
        await new Promise((r) => setTimeout(r, 10))
      }
      await fC.closed
      expect(writeThrowCount).toBeGreaterThanOrEqual(1)
      expect(fB.events()).toContain('event: item')
      expect(fB.open()).toBe(true)
      expect(fC.open()).toBe(false)
      fA.drop()
      fB.drop()
    } finally {
      errSpy.mockRestore()
      isoApi.stop()
      localServer.closeAllConnections()
      await new Promise((resolve) => localServer.close(resolve))
    }
  })
})

describe('live feed', () => {
  it('opens with retry and hello, then a reset for an id from the future', async () => {
    const text = await new Promise<string>((resolve, reject) => {
      const path = '/api/app/stream'
      const ts = String(Math.floor(NOW / 1000))
      const sig = sign('sha256', Buffer.from(canonical('GET', path, ts, Buffer.alloc(0))), {
        key: privateKey,
        dsaEncoding: 'der',
      }).toString('base64url')
      const req = request(
        {
          host: '127.0.0.1',
          port,
          path,
          headers: {
            host: `127.0.0.1:${port}`,
            'last-event-id': String(NOW + 10 * MINUTE),
            'x-nightshift-device': device,
            'x-nightshift-ts': ts,
            'x-nightshift-sig': sig,
          },
        },
        (res) => {
          expect(res.headers['content-type']).toBe('text/event-stream')
          let got = ''
          res.on('data', (chunk) => {
            got += chunk
            if (got.includes('event: hello')) {
              req.destroy()
              resolve(got)
            }
          })
        },
      )
      req.on('error', (error) => {
        if ((error as NodeJS.ErrnoException).code !== 'ECONNRESET') reject(error)
      })
      req.end()
    })
    expect(text).toContain('retry: 3000')
    expect(text.indexOf('event: reset')).toBeLessThan(text.indexOf('event: hello'))
  })
})

// contracts/phone-api-fixtures.json: the shapes the phone app parses (its tests read the same file).
describe('the phone API contract', () => {
  const fixtures = JSON.parse(
    readFileSync(
      fileURLToPath(new URL('../../../contracts/phone-api-fixtures.json', import.meta.url)),
      'utf8',
    ),
  )

  /** Keys and value types; an array is the sorted set of its elements' shapes. */
  function shape(value: unknown): unknown {
    if (value === null) return 'null'
    if (Array.isArray(value))
      return [...new Set(value.map((item) => JSON.stringify(shape(item))))].sort()
    if (typeof value === 'object')
      return Object.fromEntries(
        Object.entries(value as object)
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([key, item]) => [key, shape(item)]),
      )
    return typeof value
  }

  it('health, items, act, errors and the drill answer in those shapes', async () => {
    reports(1, 1)
    status.upsert([
      launch(),
      row({
        id: 'here/backups',
        what: 'Backups',
        kind: 'backup',
        state: 'failed',
        meaning: 'Failed.',
      }),
    ])
    asks = [ask()]
    notify.accept(
      parseNotice({
        v: 1,
        source: 'tester',
        kind: 'alert',
        severity: 'warning',
        title: 'Disk is filling',
        body: '90 percent.',
        push: 'phone',
        interrupt: 'needs-you',
        open: 'https://aico.example.dev/status',
      }),
      'local',
      [device],
      NOW,
    )
    // phone_confirmed_at is null until a phone has acked; the fixture's items sample is that case.
    const items = (await call('GET', '/api/app/items')).body
    expect(shape(items)).toEqual(shape(fixtures.items))
    await call('POST', '/api/app/ack', { body: { acks: [] } })
    expect(shape((await call('GET', '/api/app/health')).body)).toEqual(shape(fixtures.health))
    const choice = items.needs_you[0].actions[0].id
    const act = (
      await call('POST', '/api/app/act', { body: { row: 'q:a1b2c3d4e5f6', action: choice } })
    ).body
    expect(shape(act)).toEqual(shape(fixtures.act))
    asks = [ask({ state: 'answered' })]
    const closed = await call('POST', '/api/app/act', {
      body: { row: 'q:a1b2c3d4e5f6', action: choice },
      ts: NOW / 1000 + 1,
    })
    expect(closed.status).toBe(409)
    expect(closed.body).toEqual(fixtures.error)
    setDrill(dir, 5, NOW)
    expect((await call('GET', '/api/app/health')).body).toEqual(fixtures.drill)
  })

  it('update answers in the manifest shape', async () => {
    publishApk(
      dir,
      (() => {
        const out = join(dir, 'build')
        mkdirSync(out, { recursive: true })
        writeFileSync(
          join(out, 'app-release.apk'),
          Buffer.concat([Buffer.from('PK'), Buffer.alloc(40)]),
        )
        writeFileSync(
          join(out, 'output-metadata.json'),
          JSON.stringify({
            elements: [{ outputFile: 'app-release.apk', versionCode: 13, versionName: '0.3.0' }],
          }),
        )
        return join(out, 'app-release.apk')
      })(),
    )
    expect(shape((await call('GET', '/api/app/update')).body)).toEqual(shape(fixtures.update))
  })
})
