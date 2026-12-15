import {
  LAUNCH_SITE,
  Notifier,
  NotifyStore,
  Outbox,
  type PhoneSender,
  typeOf,
  validTypeId,
} from '@aico/notify'
import { siteChecks } from '@aico/shared/site-checks'
import { type StatusRow, StatusStore } from '@aico/status'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { WebStore } from './db'
import { monitoredSites, reportSiteChanges, siteId } from './site-monitoring'

const start = Date.UTC(2026, 11, 13, 15)
const minute = 60_000
let now: number
let status: StatusStore
let store: NotifyStore
let choices: WebStore
let notifier: Notifier
let outbox: Outbox
let sent: string[]
let failed: boolean
const iso = (offset = 0) => new Date(now + offset * minute).toISOString()
const row = (
  label: string,
  state: StatusRow['state'],
  extra: Partial<StatusRow> = {},
): StatusRow => ({
  id: `here/site-${label}`,
  kind: 'check',
  machine: 'here',
  what: `${label}.example.dev`,
  meaning: 'Public login gate check.',
  state,
  last_run: iso(),
  ...(state !== 'off' ? { next_run: iso(5) } : {}),
  ...extra,
})
const machine = (name: string, state: StatusRow['state'] = 'ok'): StatusRow =>
  row('machine', state, {
    id: `${name}/machine`,
    machine: name,
    kind: 'machine',
    next_run: iso(1440),
  })
const launch = (state: StatusRow['state']) =>
  row('launch', state, {
    id: LAUNCH_SITE.row,
    kind: 'job',
    meaning: 'Internal command output',
  })
const read = () => monitoredSites(status.read().rows, choices.noticeChoices())
function write(...rows: StatusRow[]) {
  status.upsert(rows)
  reportSiteChanges(rows, status, choices, { store, notifier })
  now += 1000
}
beforeEach(() => {
  now = start
  status = new StatusStore(':memory:', () => now)
  choices = new WebStore(':memory:')
  store = new NotifyStore(':memory:')
  sent = []
  failed = false
  const sender: PhoneSender = {
    devices: () => [{ id: 'phone', fcmToken: 'test', encPub: 'test', auth: 'test' }],
    send: async (_phone, body, _ttl, kind) => {
      if (failed) return 'gone'
      if (kind !== 'c') sent.push(JSON.parse(body.toString()).title)
      return 'sent' as const
    },
  }
  const saved = { choice: choices.noticeChoice.bind(choices) }
  outbox = new Outbox({ store, sender, choices: saved, now: () => now, publicHost: null })
  notifier = new Notifier({
    store,
    choices: saved,
    sender,
    now: () => now,
    outbox: { kick: async () => 0 } as never,
    needsYou: { noticeAccepted: async () => {} } as never,
    log: () => {},
  })
  status.upsert([machine('here')])
})
afterEach(() => {
  store.close()
  choices.close()
  status.close()
})

describe('site monitoring from Status', () => {
  it('shows the latest worker observation once, with the scheduler deadline on standby', () => {
    const standby = row('port', 'ok', { id: 'away/site-port', machine: 'away', last_run: iso(-1) })
    delete standby.next_run
    write(
      machine('away'),
      row('port', 'failed', { last_run: iso(-2) }),
      standby,
      row('job', 'ok', {
        kind: 'job',
        id: `jobs/${siteChecks.job}`,
        machine: 'away',
        last_run: iso(-1),
      }),
    )
    expect(read()).toEqual([
      expect.objectContaining({
        id: 'site:port',
        title: 'port.example.dev',
        state: 'ok',
        next_at: start / 1000 + 300,
        alerts: false,
      }),
    ])
    expect(store.list()).toEqual([])
    now += 10 * minute
    expect(read()[0]?.state).toBe('late')
  })
  it('never reports green without a completed check or when the worker is offline', () => {
    const first = row('jobs', 'ok')
    delete first.last_run
    write(first)
    expect(read()[0]).toMatchObject({ state: 'unknown', checked_at: null })
    write(machine('here', 'off'), row('jobs', 'failed'))
    expect(read()[0]).toMatchObject({ state: 'off', next_at: null })
    expect(store.list()).toEqual([])
    expect(siteId(row('port', 'ok', { machine: 'other' }))).toBeNull()
    expect(siteId(row('port', 'ok', { kind: 'service' }))).toBeNull()
    expect(siteId(row('port/extra', 'ok'))).toBeNull()
  })
  it('keeps alerts off by default and ends failures without an unsolicited recovery', () => {
    write(row('jobs', 'warn'))
    write(row('jobs', 'failed'))
    expect(store.list()).toHaveLength(1)
    expect(store.list()[0]).toMatchObject({ notice: { push: 'tray' }, deliveries: [] })
    write(row('jobs', 'ok'))
    expect(store.latestForKey('aico', 'site:jobs')?.notice.severity).toBe('ok')
    expect(store.list()).toHaveLength(2)
  })
  it('cancels a queued warning on recovery and never sends a recovery by itself', async () => {
    choices.setNoticeChoice('site:port', 'phone', true)
    choices.setNoticeChoice('site:port', 'desktop', true)
    write(row('port', 'failed'))
    write(row('port', 'ok'))
    await outbox.kick()
    expect(sent).toEqual([])
  })
  it('avoids a recovery when no phone received a failed warning', async () => {
    choices.setNoticeChoice('site:port', 'phone', true)
    failed = true
    write(row('port', 'failed'))
    await outbox.kick()
    failed = false
    write(row('port', 'ok'))
    await outbox.kick()
    expect(sent).toEqual([])
  })
  it('honors a paused job even when its child has a next run, then checks on worker handover', async () => {
    const job = { kind: 'job' as const, id: `jobs/${siteChecks.job}` }
    choices.setNoticeChoice('site:port', 'phone', true)
    write(row('job', 'off', job), row('port', 'ok'))
    expect(read()[0]?.state).toBe('off')
    write(row('port', 'warn'))
    expect(store.list()).toEqual([])
    write(row('job', 'ok', job))
    await outbox.kick()
    expect(sent).toEqual(['port.example.dev check reported a problem'])
  })
  it('routes one shared warning under an affected subscription, never the unaffected public page', async () => {
    for (const id of ['site:port', 'site:jobs', 'site:abcdef'])
      choices.setNoticeChoice(id, 'phone', true)
    write(row('port', 'off'), row('jobs', 'off'), row('abcdef', 'ok'), row('summitflow', 'warn'))
    expect(read().map(({ id, state }) => [id, state])).toEqual([
      ['site:summitflow', 'warn'],
      ['site:abcdef', 'ok'],
      ['site:jobs', 'unknown'],
      ['site:port', 'unknown'],
    ])
    await outbox.kick()
    expect(sent).toEqual(['jobs.example.dev check reported a problem'])
    write(row('port', 'off'), row('jobs', 'off'), row('abcdef', 'ok'), row('summitflow', 'warn'))
    await outbox.kick()
    expect(sent).toHaveLength(1)
    write(row('port', 'ok'), row('jobs', 'ok'), row('summitflow', 'ok'))
    await outbox.kick()
    expect(sent[1]).toBe('jobs.example.dev passed its check again')
  })
  it('sends only transitions to subscribers and does not mistake paused checks for recoveries', async () => {
    choices.setNoticeChoice('site:port', 'phone', true)
    write(row('port', 'ok'))
    write(row('port', 'warn'), row('jobs', 'failed'))
    write(row('port', 'failed'))
    await outbox.kick()
    expect(sent).toEqual(['port.example.dev check reported a problem'])
    write(row('port', 'off'))
    write(row('port', 'failed'))
    await outbox.kick()
    expect(sent).toHaveLength(1)
    write(row('port', 'ok'))
    write(row('port', 'ok'))
    await outbox.kick()
    expect(sent).toEqual([
      'port.example.dev check reported a problem',
      'port.example.dev passed its check again',
    ])
    write(row('port', 'failed'))
    await outbox.kick()
    expect(sent).toHaveLength(3)
  })
  it('keeps a common outage to one alert and respects switches turned off before delivery', async () => {
    for (const id of ['site:port', 'site:jobs', 'site:summitflow'])
      choices.setNoticeChoice(id, 'phone', true)
    write(row('port', 'off'), row('jobs', 'off'), row('summitflow', 'warn'))
    await outbox.kick()
    expect(sent).toEqual(['summitflow.example.dev check reported a problem'])
    write(row('summitflow', 'ok'), row('port', 'failed'))
    choices.setNoticeChoice('site:summitflow', 'phone', false)
    choices.setNoticeChoice('site:port', 'phone', false)
    await outbox.kick()
    expect(sent).toHaveLength(1)
  })
  it('coalesces direct SeeYouSunday alarms and job failures even when an incident outlasts the sender cooldown', async () => {
    choices.setNoticeChoice(LAUNCH_SITE.id, 'phone', true)
    const direct = () =>
      notifier.receive(
        {
          v: 1,
          source: LAUNCH_SITE.source,
          key: LAUNCH_SITE.key,
          kind: 'alert',
          severity: 'warning',
          title: 'SeeYouSunday launch check',
          body: 'The signup form is missing.',
        },
        'local',
      )
    const first = direct()
    write(launch('failed'))
    const type = typeOf(store.get(first.id)?.notice ?? { source: '', kind: '', title: '' })
    expect(type).toBe(LAUNCH_SITE.id)
    expect(validTypeId(type)).toBe(true)
    await outbox.kick()
    now += 90 * minute
    expect(direct().repeat).toBe(true)
    write(launch('failed'))
    await outbox.kick()
    expect(sent).toEqual(['SeeYouSunday launch check'])
    expect(read()[0]?.detail).not.toContain('Internal')
    write(launch('ok'))
    await outbox.kick()
    expect(sent[1]).toBe('seeyousunday.com passed its check again')
    expect(direct().repeat).toBe(false)
  })
})
