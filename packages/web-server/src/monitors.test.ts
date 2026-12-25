import { LAUNCH_SITE, Notifier, NotifyStore } from '@aico/notify'
import { newMonitor, type Observation } from '@aico/shared/monitors'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { BuiltinMonitors } from './builtin-monitors'
import { WebStore } from './db'
import { Monitors, summarize } from './monitors'
import { applyPage, changesSince, createCollaboratorWebFilter } from './sync/engine'

describe('owner monitors', () => {
  let web: WebStore
  let notices: NotifyStore
  let service: Monitors
  let now = 1800000000000
  let state: Observation['state']
  const target = 'example.com'
  const save = (patch: Record<string, unknown> = {}) =>
    service.action({ op: 'save', monitor: { ...newMonitor, target, ...patch } })
  const first = () => service.list().monitors[0]!
  const probe = vi.fn(
    async (): Promise<Observation> => ({
      at: now / 1000,
      state,
      detail: 'sample',
      ms: 110,
      days: 20,
    }),
  )
  const round = async (s: Observation['state']) => {
    state = s
    await service.due()
    now += 300000
  }
  beforeEach(() => {
    state = 'ok'
    probe.mockClear()
    web = new WebStore(':memory:', { hostName: 'main', now: () => now })
    notices = new NotifyStore(':memory:')
    const notifier = new Notifier({
      store: notices,
      choices: { choice: web.noticeChoice.bind(web) },
      now: () => now,
      sender: { devices: () => [], send: vi.fn() },
      outbox: { kick: async () => 0 } as never,
      needsYou: { noticeAccepted: async () => {} } as never,
      log: () => {},
    })
    service = new Monitors(web, { store: notices, notifier }, probe, () => now)
  })
  afterEach(() => {
    web.close()
    notices.close()
  })
  it('validates signed and desktop inputs identically before scheduling', async () => {
    for (const patch of [
      { homeMin: 2 },
      { phoneMin: 1 },
      { slowMs: -10 },
      { failures: 0 },
      { alerts: 'yes' },
      { certDays: 500 },
      { target: 'http://localhost' },
      { target: '127.0.0.1' },
      { target: '192.168.1.9' },
    ])
      await expect(save(patch)).rejects.toMatchObject({ status: 422 })
    await save({ target: '10.1.0.5', private: true, kind: 'tcp', port: 443 })
    expect(first()).toMatchObject({ phoneMin: 0, port: 443 })
    await expect(
      save({ target: '10.1.0.5', private: true, kind: 'tcp', port: 443 }),
    ).rejects.toMatchObject({ status: 409 })
    expect(probe).not.toHaveBeenCalled()
  })
  it('rejects stale settings and removal without treating an updated reading as an edit', async () => {
    await save({ alerts: true })
    const prior = first()
    const { id } = prior
    await round('ok')
    await service.action({
      op: 'save',
      previous: { ...prior, target: 'EXAMPLE.COM' },
      monitor: { ...prior, title: 'Renamed' },
    })
    const stale = { status: 409, message: expect.stringContaining('Refresh Monitoring') }
    await expect(
      service.action({ op: 'save', previous: prior, monitor: { ...prior, enabled: false } }),
    ).rejects.toMatchObject(stale)
    await expect(service.action({ op: 'delete', id, previous: prior })).rejects.toMatchObject(stale)
    expect(first()).toMatchObject({ title: 'Renamed', enabled: true, latest: { state: 'ok' } })

    const renamed = first()
    web.setNoticeChoice(id, 'phone', false)
    await expect(
      service.action({ op: 'save', previous: renamed, monitor: { ...renamed, phoneMin: 60 } }),
    ).rejects.toMatchObject(stale)
    expect(first()).toMatchObject({ alerts: false, phoneMin: prior.phoneMin })
    const current = first()
    await service.action({ op: 'delete', id, previous: current })
    await expect(
      service.action({ op: 'save', previous: current, monitor: current }),
    ).rejects.toMatchObject(stale)
    expect(service.list().monitors).toEqual([])
  })
  it('compares the built-in fallback shown on first edit, then protects an explicit opt-out', async () => {
    const tracked = new Monitors(
      web,
      { store: notices, notifier: { receive: vi.fn() } },
      probe,
      () => now,
      new BuiltinMonitors(web),
    )
    const id = LAUNCH_SITE.id
    web.setNoticeChoice(id, 'phone', true)
    const row = () => tracked.list().builtins!.find((m) => m.id === id)!
    const previous = row()
    expect(previous.phoneMin).toBeGreaterThan(0)
    await tracked.action({ op: 'save', previous, monitor: { ...previous, phoneMin: 0 } })
    await expect(tracked.action({ op: 'delete', id, previous })).rejects.toMatchObject({
      status: 409,
    })
    expect(row()).toMatchObject({ phoneMin: 0, alerts: true })
  })
  it('deduplicates overlapping checks, honors schedule and pause, manual work does not change uptime', async () => {
    await save()
    const { id } = first()
    await Promise.all([service.due(), service.due()])
    now += 60000
    await service.due()
    expect(probe).toHaveBeenCalledTimes(1)
    const next = first().next
    state = 'failed'
    await service.action({ op: 'check', id })
    expect(first().next).toBe(next)
    expect(first().latest?.state).toBe('failed')
    expect(await service.action({ op: 'history', id, days: 1 })).toMatchObject({
      count: 1,
      uptime: 100,
    })
    await save({ id, enabled: false })
    now += 600000
    await service.due()
    expect(probe).toHaveBeenCalledTimes(2)
    await service.action({ op: 'check', id })
    expect(probe).toHaveBeenCalledTimes(3)
    await save({ id, enabled: true, homeMin: 1 })
    await service.due()
    expect(probe).toHaveBeenCalledTimes(4)
  })
  it('expires old readings in the list without changing history or delaying scheduled checks', async () => {
    await save({ homeMin: 15 })
    await service.due()
    const { id, latest } = first()
    now += 30 * 60_000 - 1000
    expect(first().latest?.state).toBe('ok')
    now += 1000
    expect(first().latest).toMatchObject({ at: latest?.at, state: 'unknown', ms: null, days: null })
    expect(web.latestMonitorSample(id)?.state).toBe('ok')
    await service.due()
    expect(first().latest).toMatchObject({ state: 'ok', at: now / 1000 })
    await save({ id, enabled: false })
    now += 60 * 60_000
    expect(first()).toMatchObject({ latest: { state: 'ok' }, next: null })
  })
  it('shows a fresh manual check even when the scheduled check is overdue', async () => {
    await save()
    await service.due()
    const { id } = first()
    now += 60 * 60_000
    state = 'failed'
    await service.action({ op: 'check', id })
    expect(first().latest?.state).toBe('failed')
    await service.due()
    expect(probe).toHaveBeenCalledTimes(3)
  })
  it('uses the notification switch and consecutive evidence, clears once and honors disabled recovery', async () => {
    await save({ alerts: true })
    const { id } = first()
    web.setNoticeChoice(id, 'phone', false)
    expect(first().alerts).toBe(false)
    await round('failed')
    await round('unknown')
    await round('warn')
    expect(notices.latestForKey('aico', id)).toBeFalsy()
    await round('warn')
    const warn = notices.latestForKey('aico', id)
    expect(warn?.notice.severity).toBe('warning')
    await round('unknown')
    await round('failed')
    expect(notices.latestForKey('aico', id)?.id).toEqual(warn?.id)
    await round('ok')
    expect(notices.latestForKey('aico', id)?.notice.severity).toBe('ok')
    expect(await service.action({ op: 'history', id, days: 7 })).toMatchObject({
      count: 5,
      uptime: 60,
      incidents: [{ end: now / 1000 - 300 }],
    })
    await save({ id, recovery: false, alerts: true })
    await round('failed')
    await round('failed')
    await round('ok')
    expect(notices.latestForKey('aico', id + ':recovered')).toBeFalsy()
  })
  it('shares hourly history with its standby, never collaborators, and clears obsolete histories', async () => {
    const peer = new WebStore(':memory:', { hostName: 'standby', now: () => now })
    try {
      await save({ alerts: true })
      const { id } = first()
      await round('ok')
      const filter = createCollaboratorWebFilter({ allowedProjects: 'all' })
      expect(changesSince(web.syncHandle(), 0, 100, filter).rows).toHaveLength(0)
      const sync = () => applyPage(peer.syncHandle(), changesSince(web.syncHandle(), 0, 100).rows)
      sync()
      expect(peer.latestMonitorSample(id)).toMatchObject({ state: 'ok' })
      expect(peer.monitorSettings()).toHaveLength(1)
      await save({ id, target: 'changed.example.org' })
      sync()
      expect(peer.latestMonitorSample(id)).toBeNull()
      await round('ok')
      await service.action({ op: 'delete', id })
      sync()
      expect(peer.monitorSettings()).toEqual([])
      expect(peer.monitorSamples(id, 0)).toEqual([])
    } finally {
      peer.close()
    }
  })
  it('does not import an old address from an offline worker after replacing it', async () => {
    const peer = new WebStore(':memory:', { hostName: 'offline', now: () => now })
    try {
      await save()
      const { id } = first()
      applyPage(peer.syncHandle(), changesSince(web.syncHandle(), 0, 100).rows)
      await save({ id, target: 'new.example.com' })
      now += 3600000
      peer.appendMonitorSample(id, {
        at: now / 1000,
        manual: false,
        incident: true,
        streak: 3,
        state: 'failed',
        detail: 'old',
        ms: 12,
        days: null,
      })
      applyPage(web.syncHandle(), changesSince(peer.syncHandle(), 0, 100).rows)
      expect(first()).toMatchObject({
        target: 'https://new.example.com/',
        latest: null,
        next: null,
      })
      expect(web.monitorSamples(id, 0)).toEqual([])
    } finally {
      peer.close()
    }
  })
  it('starts fresh evidence after pausing or changing expected content but keeps the graph', async () => {
    await save()
    const { id } = first()
    await round('failed')
    await save({ id, enabled: false })
    now += 1000
    await save({ id, enabled: true })
    now += 1000
    await round('failed')
    expect(notices.latestForKey('aico', id)).toBeFalsy()
    await save({ id, contains: 'New content' })
    now += 1000
    await round('failed')
    expect(notices.latestForKey('aico', id)).toBeFalsy()
    expect(await service.action({ op: 'history', id, days: 1 })).toMatchObject({ count: 3 })
    await round('failed')
    expect(notices.latestForKey('aico', id)?.notice.severity).toBe('warning')
  })
  it('counts a scheduled check even when a manual probe started it', async () => {
    await save()
    const { id } = first()
    await Promise.all([service.action({ op: 'check', id }), service.due()])
    expect(probe).toHaveBeenCalledTimes(1)
    expect(first().next).toBe(now / 1000 + 300)
    expect(await service.action({ op: 'history', id, days: 1 })).toMatchObject({ count: 1 })
  })
  it('discards results which crossed a pause and resume', async () => {
    await save()
    const { id } = first()
    const pending = service.due()
    await save({ id, enabled: false })
    await save({ id, enabled: true })
    await pending
    expect(first().latest).toBeNull()
  })
  it('escalates a confirmed outage during a warning and keeps template-like names routable', async () => {
    await save({ title: 'Test: Website {prod}', alerts: true })
    const { id } = first()
    await round('warn')
    await round('warn')
    const warning = notices.latestForKey('aico', id)
    expect(warning?.notice.title).toContain('Service warning')
    await round('failed')
    expect(notices.latestForKey('aico', id)?.id).toBe(warning?.id)
    await round('failed')
    const down = notices.latestForKey('aico', id)
    expect(down?.notice.title).toContain('Check failed')
    await round('failed')
    expect(notices.latestForKey('aico', id)?.id).toBe(down?.id)
    await round('ok')
    expect(notices.latestForKey('aico', id)?.notice.severity).toBe('ok')
  })
  it('isolates a failed worker and still records the other service', async () => {
    await save()
    await save({ target: 'example.net' })
    probe.mockRejectedValueOnce(new Error('synthetic'))
    expect(await service.due()).toMatchObject({ state: 'warn' })
    expect(service.list().monitors.filter((m) => m.latest?.state === 'ok')).toHaveLength(1)
  })
  it('keeps peaks and full counts when reducing a week of minute observations', () => {
    const many = Array.from({ length: 7 * 1440 }, (_, i) => ({
      at: i * 60,
      ms: i === 23 ? 940 : 120,
      state: 'ok' as const,
      manual: false,
      incident: false,
      days: null,
      streak: 0,
      detail: 'OK',
    }))
    const summary = summarize(many, 0, 7 * 86400)
    expect(summary.count).toBe(many.length)
    expect(summary.points).toHaveLength(144)
    expect(summary.points[0]?.ms).toBe(940)
    expect(summary.diagnostics).toMatchObject({
      medianMs: 120,
      p95Ms: 120,
      peakMs: 940,
      peakAt: 23 * 60,
    })
  })
  it('explains intermittent errors before escalation, separate from manual checks and missing data', () => {
    const row = { manual: false, incident: false, days: null, streak: 0, detail: 'OK', ms: 80 }
    const history = summarize(
      [
        { ...row, state: 'ok', at: 1 },
        { ...row, state: 'failed', at: 2, ms: null, detail: 'Timed out' },
        { ...row, state: 'unknown', at: 2, ms: null },
        { ...row, state: 'warn', at: 3, ms: 1200, detail: 'Slow' },
        { ...row, state: 'unknown', at: 4, ms: null, detail: 'No connection' },
        { ...row, state: 'failed', at: 5, ms: 3000, manual: true },
        { ...row, state: 'ok', at: 6, reset: true },
      ],
      0,
      86400,
      5,
    )
    expect(history).toMatchObject({
      count: 3,
      incidents: [],
      points: [{ ms: 3000 }],
      diagnostics: {
        timed: 2,
        medianMs: 640,
        p95Ms: 1200,
        peakMs: 1200,
        peakAt: 3,
        failed: 1,
        warnings: 1,
        unknown: 1,
        recent: [
          { at: 4, detail: 'No connection' },
          { at: 3, detail: 'Slow' },
          { at: 2, detail: 'Timed out' },
        ],
      },
    })
    expect(summarize([], 0, 86400).diagnostics).toMatchObject({
      timed: 0,
      medianMs: null,
      p95Ms: null,
      peakAt: null,
      recent: [],
    })
  })
})
