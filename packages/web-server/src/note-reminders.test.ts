import type { IncomingMessage, ServerResponse } from 'node:http'
import { NotesStore } from '@aico/notes/db'
import { Notifier, NotifyStore, parseNotice, typeOf } from '@aico/notify'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Ask } from './asks'
import { WebStore } from './db'
import { Router } from './http'
import { ago, registerReminderRoutes, sendDueReminders } from './note-reminders'
import { applyPage, changesSince, createCollaboratorWebFilter } from './sync/engine'
import { Link, openHost, settle } from './sync/harness'
import { serveRoutes } from './testing'
import { resolvePermissions } from './users'

const MIN = 60_000
const T0 = 1_700_000_000_000

describe('note reminders', () => {
  let wall: number
  let store: NotesStore
  let notices: Record<string, unknown>[]
  let failNext: boolean
  const notifier = {
    receive: (value: unknown) => {
      if (failNext) throw new Error('refused')
      notices.push(value as Record<string, unknown>)
      return {} as never
    },
  }
  const deps = (host: string | null = 'aico.example.dev') => ({
    store,
    notifier,
    publicHost: host,
    now: () => wall,
  })

  beforeEach(() => {
    wall = T0
    notices = []
    failNext = false
    store = new NotesStore(':memory:', { hostName: 'here', now: () => wall })
  })
  afterEach(() => store.close())

  it('sends a reminder once, when its time has come', () => {
    const note = store.notes.create({ title: 'Car service', remindAt: T0 + 10 * MIN })
    expect(sendDueReminders(deps())).toEqual({ sent: 0, failed: 0 })
    wall = T0 + 10 * MIN
    expect(sendDueReminders(deps())).toEqual({ sent: 1, failed: 0 })
    expect(sendDueReminders(deps())).toEqual({ sent: 0, failed: 0 })
    expect(notices).toHaveLength(1)
    // Warning, because only warnings and criticals reach the phone (notice.ts).
    expect(notices[0]).toMatchObject({
      v: 1,
      source: 'aico',
      kind: 'info',
      severity: 'warning',
      push: 'phone',
      title: 'Reminder: Car service',
      body: 'It is due now.',
      key: `reminder:${note.id}:${T0 + 10 * MIN}`,
      open: `https://aico.example.dev/notes?id=${note.id}`,
    })
    expect(store.notes.getNote(note.id)?.reminded_at).toBe(wall)
  })

  it('says how late a reminder is when the hosts were down, and passes the notice contract', async () => {
    const { parseNotice } = await import('@aico/notify')
    store.notes.create({ title: 'Renew plates', remindAt: T0 })
    wall = T0 + 3 * 3_600_000
    sendDueReminders(deps(null))
    expect(notices[0]?.body).toBe('This was due 3 h ago.')
    expect(notices[0]).not.toHaveProperty('open')
    expect(parseNotice(notices[0])).toMatchObject({ push: 'phone', severity: 'warning' })
    expect(ago(90 * 1000)).toBe('2 min ago')
    expect(ago(60 * MIN)).toBe('1 h ago')
    expect(ago(3 * 86_400_000)).toBe('3 days ago')
  })

  it('names an untitled note by its first line, hides secrets, and skips deleted notes', () => {
    store.notes.create({ body: 'Call the garage\nsecond line', remindAt: T0 })
    store.notes.create({
      // split so secret scanners don't flag the fake token
      title: `bot ${'7012345678'}:${'AAFakeFakeFake_0123456789abcdefXYZ'}w`,
      remindAt: T0,
    })
    const gone = store.notes.create({ title: 'Gone', remindAt: T0 })
    store.notes.remove(gone.id)
    store.notes.create({ remindAt: T0 })
    sendDueReminders(deps())
    const titles = notices.map((n) => n.title as string).sort()
    expect(titles).toHaveLength(3)
    expect(titles).toContain('Reminder: Call the garage')
    expect(titles).toContain('Reminder: Untitled note')
    expect(titles.join('\n')).not.toContain('AAFakeFake')
    expect(titles.join('\n')).not.toContain('Gone')
  })

  it('sends again when the owner moves the time, and not when it is cleared', () => {
    const note = store.notes.create({ title: 'Dentist', remindAt: T0 })
    sendDueReminders(deps())
    store.notes.update(note.id, { remindAt: T0 + 60 * MIN })
    expect(store.notes.getNote(note.id)?.reminded_at).toBeNull()
    wall = T0 + 60 * MIN
    sendDueReminders(deps())
    expect(notices).toHaveLength(2)
    store.notes.update(note.id, { remindAt: wall + MIN })
    store.notes.update(note.id, { remindAt: null })
    wall += 5 * MIN
    sendDueReminders(deps())
    expect(notices).toHaveLength(2)
  })

  it('takes the sent mark back when the notice cannot be queued, then tries again', () => {
    const note = store.notes.create({ title: 'Pills', remindAt: T0 })
    failNext = true
    expect(sendDueReminders(deps())).toEqual({ sent: 0, failed: 1 })
    expect(store.notes.getNote(note.id)?.reminded_at).toBeNull()
    failNext = false
    expect(sendDueReminders(deps())).toEqual({ sent: 1, failed: 0 })
  })

  it('claims a reminder for one caller only', () => {
    const note = store.notes.create({ title: 'Once', remindAt: T0 })
    expect(store.notes.claimReminder(note.id, wall)).not.toBeNull()
    expect(store.notes.claimReminder(note.id, wall)).toBeNull()
    // Not yet due, or moved after the list was read: no claim.
    const later = store.notes.create({ title: 'Later', remindAt: T0 + MIN })
    expect(store.notes.claimReminder(later.id, wall)).toBeNull()
  })

  it('the other host sees the sent mark after a sync and does not send again', async () => {
    const link = new Link()
    const a = openHost('workstation')
    const b = openHost('gem', { clock: a.clock })
    try {
      const note = a.notes.notes.create({ title: 'Brakes', remindAt: a.clock.ms + MIN })
      await settle(a, b, link)
      a.clock.advance(2 * MIN)
      const sentBy: string[] = []
      const send = (host: typeof a) =>
        sendDueReminders({
          store: host.notes,
          notifier: {
            receive: () => {
              sentBy.push(host.name)
              return {} as never
            },
          },
          publicHost: null,
          now: a.clock.now,
        })
      expect(send(a).sent).toBe(1)
      await settle(a, b, link)
      expect(send(b).sent).toBe(0)
      expect(sentBy).toEqual(['workstation'])
      expect(b.notes.notes.getNote(note.id)?.reminded_at).not.toBeNull()
    } finally {
      a.notes.close()
      a.web.close()
      b.notes.close()
      b.web.close()
    }
  })

  it('the other host sends it when the first never did (its host was down)', async () => {
    const link = new Link()
    const a = openHost('workstation')
    const b = openHost('gem', { clock: a.clock })
    try {
      a.notes.notes.create({ title: 'Brakes', remindAt: a.clock.ms + MIN })
      await settle(a, b, link)
      link.down()
      a.clock.advance(2 * MIN)
      const result = sendDueReminders({
        store: b.notes,
        notifier,
        publicHost: null,
        now: a.clock.now,
      })
      expect(result.sent).toBe(1)
      expect(notices).toHaveLength(1)
    } finally {
      a.notes.close()
      a.web.close()
      b.notes.close()
      b.web.close()
    }
  })

  describe('POST /api/notes/reminders/run', () => {
    it('runs from this machine and reports plainly', async () => {
      store.notes.create({ title: 'Car service', remindAt: T0 })
      const api = await serveRoutes((router: Router) => registerReminderRoutes(router, deps()))
      try {
        const run = async () => {
          const response = await fetch(`${api.base}/api/notes/reminders/run`, { method: 'POST' })
          return { status: response.status, body: await response.json() }
        }
        expect(await run()).toMatchObject({
          status: 200,
          body: { state: 'ok', message: 'Sent 1 reminder.', sent: 1 },
        })
        expect((await run()).body).toMatchObject({ state: 'ok', message: 'No reminders due.' })
        failNext = true
        store.notes.create({ title: 'Two', remindAt: T0 })
        expect((await run()).body).toMatchObject({
          state: 'failed',
          message: '1 reminder could not be queued.',
        })
      } finally {
        await api.close()
      }
    })

    it('refuses a request that came through the public host', async () => {
      const api = await serveRoutes((router: Router) => registerReminderRoutes(router, deps()))
      try {
        const response = await fetch(`${api.base}/api/notes/reminders/run`, {
          method: 'POST',
          headers: { 'x-forwarded-for': '203.0.113.9' },
        })
        expect(response.status).toBe(403)
      } finally {
        await api.close()
      }
    })
  })

  describe('private billing reviews on the leased reminder tick', () => {
    let billing: WebStore
    const run = () => sendDueReminders({ ...deps(), billing })

    beforeEach(() => {
      vi.stubEnv('TZ', undefined)
      vi.stubEnv('AICO_OWNER_TZ', 'America/New_York')
      wall = Date.parse('2028-01-18T05:00:00Z')
      billing = new WebStore(':memory:', { hostName: 'davion-sidarli', now: () => wall })
    })
    afterEach(() => {
      billing.close()
      vi.unstubAllEnvs()
    })

    it('queues one generic review across projects on the owner day and syncs the mark privately', () => {
      billing.upsertProjectSettings('client-one', {
        billingEnabled: true,
        billingClient: 'Private',
      })
      billing.upsertProjectSettings('client-two', { billingEnabled: true })
      billing.saveOwnerBilling('payer:private', 'Private client')
      wall -= MIN
      expect(run().sent).toBe(0)
      wall += MIN
      expect(run()).toEqual({ sent: 1, failed: 0 })
      expect(run().sent).toBe(0)
      expect(notices).toEqual([
        {
          v: 1,
          source: 'aico',
          kind: 'info',
          severity: 'warning',
          push: 'phone',
          interrupt: 'reminder',
          title: 'Billing review',
          body: 'Check whether a payment is needed.',
          key: 'reminder:billing:2028-01-18',
          open: 'https://aico.example.dev/billing',
          actions: ['open', 'mark-read'],
          primary: 'open',
          cooldown: 86_400,
        },
      ])
      const parsed = parseNotice(notices[0])
      expect(typeOf(parsed)).toBe('reminder')
      expect(parsed.push).toBe('phone')
      const peer = new WebStore(':memory:', { hostName: 'aico', now: () => wall })
      try {
        applyPage(peer.syncHandle(), changesSince(billing.syncHandle(), 0, 100).rows)
        expect(peer.billingEnabled('client-one')).toBe(true)
        expect(peer.ownerBilling('tax-reminder:2027:Q4')).toBeTruthy()
        expect(sendDueReminders({ ...deps(), billing: peer }).sent).toBe(0)
        const filter = createCollaboratorWebFilter({ allowedProjects: 'all' })
        expect(filter.allowTable('owner_billing')).toBe(false)
      } finally {
        peer.close()
      }
    })

    it('skips disabled projects and never catches up a missed review on a later day', () => {
      billing.upsertProjectSettings('client', { billingEnabled: false })
      expect(run().sent).toBe(0)
      wall = Date.parse('2028-01-19T05:00:00Z')
      billing.upsertProjectSettings('client', { billingEnabled: true })
      expect(run().sent).toBe(0)
      expect(billing.listOwnerBilling('tax-reminder')).toEqual([])
      wall = Date.parse('2028-04-18T16:00:00Z')
      expect(run().sent).toBe(1)
      expect(notices).toHaveLength(1)
    })

    it('matches a January payment by its explicit tax year and quarter only', () => {
      billing.upsertProjectSettings('client', { billingEnabled: true })
      const payment = { tax_year: 2027, quarter: 4, paid_on: '2028-01-05', amount_cents: 123456 }
      billing.saveOwnerBilling('tax:match', { ...payment, id: 'match' })
      expect(run().sent).toBe(0)
      billing.saveOwnerBilling('tax:match', null)
      billing.saveOwnerBilling('tax:other', { ...payment, id: 'other', tax_year: 2028 })
      billing.saveOwnerBilling('tax:unassigned', { ...payment, id: 'unassigned', quarter: null })
      billing.saveOwnerBilling('tax:earlier', { ...payment, id: 'earlier', quarter: 3 })
      expect(run().sent).toBe(1)
      expect(JSON.stringify(notices)).not.toContain('123456')
    })

    it('releases the synced claim if the stub queue refuses the reminder', () => {
      billing.upsertProjectSettings('client', { billingEnabled: true })
      failNext = true
      expect(run()).toEqual({ sent: 0, failed: 1 })
      expect(billing.listOwnerBilling('tax-reminder')).toEqual([])
      failNext = false
      expect(run()).toEqual({ sent: 1, failed: 0 })
      expect(run().sent).toBe(0)
    })

    it('keeps the local job owner-only, including when a collaborator can access all projects', async () => {
      billing.upsertProjectSettings('client', { billingEnabled: true })
      const router = new Router()
      registerReminderRoutes(router, { ...deps(), billing })
      const url = new URL('http://localhost/api/notes/reminders/run')
      const req = {
        method: 'POST',
        headers: { host: 'localhost' },
        socket: { remoteAddress: '127.0.0.1' },
      } as IncomingMessage
      const res = { setHeader: vi.fn(), end: vi.fn() } as unknown as ServerResponse
      await router.handle(req, res, url, {
        email: 'guest@example.com',
        name: 'Guest',
        role: 'collaborator',
        mode: 'cloudflare-access',
        multiUser: true,
        permissions: resolvePermissions('collaborator', { projects: 'all' }),
      })
      expect(res.statusCode).toBe(403)
      expect(notices).toHaveLength(0)
      await router.handle(req, res, url)
      expect(res.statusCode).toBe(200)
      expect(notices).toHaveLength(1)
    })

    it('does not read private billing on a collaborator hub', () => {
      const guest = new WebStore(':memory:', { hostName: 'collab-guest' })
      try {
        guest.upsertProjectSettings('client', { billingEnabled: true })
        const read = vi.spyOn(guest, 'ownerBilling')
        expect(sendDueReminders({ ...deps(), billing: guest }).sent).toBe(0)
        expect(read).not.toHaveBeenCalled()
      } finally {
        guest.close()
      }
    })
  })

  describe('expired ask snoozes on the 1-min reminder tick', () => {
    let web: WebStore

    beforeEach(() => {
      web = new WebStore(':memory:', { hostName: 'davion-sidarli', now: () => wall })
    })
    afterEach(() => web.close())

    const openAsk = (id: string, patch: Partial<Ask> = {}): Ask => ({
      id,
      session: '0123abcd',
      requester: 'harness-trim',
      question: 'Secret question text that should not leak to push',
      options: ['Yes', 'No'],
      recommended: 0,
      body: null,
      command: null,
      share: null,
      attached: [],
      wantsFiles: null,
      files: [],
      blocking: true,
      state: 'open',
      answer: null,
      note: null,
      delivery: null,
      createdAt: T0 - MIN,
      updatedAt: T0 - MIN,
      answeredAt: null,
      ...patch,
    })

    it('wakes due snoozes once through Notifier.receive with interrupt: reminder and passes parseNotice/typeOf', () => {
      web.upsertSnooze('abcdef123456', T0 + 10 * MIN, T0)
      const withSnoozes = () => ({ ...deps(), snoozes: web })

      expect(sendDueReminders(withSnoozes())).toEqual({ sent: 0, failed: 0 })

      wall = T0 + 10 * MIN
      expect(sendDueReminders(withSnoozes())).toEqual({ sent: 1, failed: 0 })
      // Second tick does not send again once reminded_at is claimed.
      expect(sendDueReminders(withSnoozes())).toEqual({ sent: 0, failed: 0 })
      expect(notices).toHaveLength(1)

      const sentNotice = notices[0] as Record<string, unknown>
      expect(sentNotice).toMatchObject({
        v: 1,
        source: 'aico',
        kind: 'info',
        severity: 'warning',
        push: 'phone',
        interrupt: 'reminder',
        key: `reminder:snooze:abcdef123456:${T0 + 10 * MIN}`,
        open: 'https://aico.example.dev/?ask=abcdef123456',
      })
      const parsed = parseNotice(sentNotice)
      expect(parsed).toMatchObject({
        push: 'phone',
        interrupt: 'reminder',
        phone_reason: 'A reminder you set.',
        severity: 'warning',
      })
      expect(typeOf(parsed)).toBe('reminder')
      expect(web.getSnooze('abcdef123456')?.reminded_at).toBe(wall)
      // Never leaks raw ask question into push payload.
      expect(JSON.stringify(sentNotice)).not.toContain('Secret question text')
    })

    it('releases the claim on queue failure, retries, and wakes again when re-snoozed', () => {
      web.upsertSnooze('abcdef123456', T0, T0 - MIN)
      const withSnoozes = () => ({ ...deps(), snoozes: web })

      failNext = true
      expect(sendDueReminders(withSnoozes())).toEqual({ sent: 0, failed: 1 })
      expect(web.getSnooze('abcdef123456')?.reminded_at).toBeNull()

      failNext = false
      expect(sendDueReminders(withSnoozes())).toEqual({ sent: 1, failed: 0 })
      expect(web.getSnooze('abcdef123456')?.reminded_at).toBe(wall)

      // Re-snoozing resets reminded_at so the new deadline wakes again.
      web.upsertSnooze('abcdef123456', T0 + 30 * MIN, wall)
      wall = T0 + 30 * MIN
      expect(sendDueReminders(withSnoozes())).toEqual({ sent: 1, failed: 0 })
      expect(notices).toHaveLength(2)
    })

    it('obeys Settings > Notifications switches when routed through the real Notifier door', () => {
      const notifyStore = new NotifyStore(':memory:')
      const realNotifier = new Notifier({
        store: notifyStore,
        sender: { devices: () => [] } as never,
        outbox: { kick: async () => 0 } as never,
        needsYou: { noticeAccepted: async () => {} } as never,
        // Owner turned off Reminders on phone in Settings > Notifications.
        choices: {
          choice: (type, channel) => (type === 'reminder' && channel === 'phone' ? false : null),
        },
        log: () => {},
      })
      try {
        web.upsertSnooze('abcdef123456', T0, T0 - MIN)
        const result = sendDueReminders({
          store,
          snoozes: web,
          notifier: realNotifier,
          publicHost: 'aico.example.dev',
          now: () => wall,
        })
        expect(result).toEqual({ sent: 1, failed: 0 })
        const [stored] = notifyStore.list(10)
        // Phone switch stopped the push while keeping the notice in the log.
        expect(stored?.notice.push).toBe('tray')
        expect(stored?.notice.phone_silenced).toBeTruthy()
        expect(stored?.notice.interrupt).toBe('reminder')
      } finally {
        notifyStore.close()
      }
    })

    it('skips and prunes snoozes whose ask is already answered or gone on POST /api/notes/reminders/run', async () => {
      web.upsertSnooze('abcdef123456', T0, T0 - MIN)
      web.upsertSnooze('111122223333', T0, T0 - MIN)
      web.upsertSnooze('999999999999', T0, T0 - MIN)
      const api = await serveRoutes((router: Router) =>
        registerReminderRoutes(router, {
          ...deps(),
          snoozes: web,
          asks: {
            list: async () => [
              openAsk('abcdef123456'),
              openAsk('111122223333', { state: 'answered', answer: 'Yes' }),
            ],
          },
        }),
      )
      try {
        const res = await fetch(`${api.base}/api/notes/reminders/run`, { method: 'POST' })
        expect(res.status).toBe(200)
        expect(await res.json()).toMatchObject({ state: 'ok', sent: 1 })
        expect(notices).toHaveLength(1)
        expect(notices[0]?.key).toBe(`reminder:snooze:abcdef123456:${T0}`)
        // Answered and missing asks were pruned without sending notifications.
        expect(web.getSnooze('111122223333')).toBeNull()
        expect(web.getSnooze('999999999999')).toBeNull()
        expect(web.getSnooze('abcdef123456')?.reminded_at).toBe(T0)
      } finally {
        await api.close()
      }
    })
  })
})
