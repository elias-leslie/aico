import { LAUNCH_SITE, NotifyStore } from '@aico/notify'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { BuiltinMonitors } from './builtin-monitors'
import { WebStore } from './db'
import { Monitors, summarize } from './monitors'
import { applyPage, changesSince, purgeTombstones } from './sync/engine'

describe('built-in monitoring', () => {
  let store: WebStore
  let peer: WebStore
  let notices: NotifyStore
  let tracking: BuiltinMonitors
  let monitors: Monitors
  let now = 1_800_000_000_000
  const probe = vi.fn()
  const at = () => now / 1000
  const id = 'site:aico'
  const current = () => monitors.list().builtins!.find((m) => m.id === id)!
  const save = (changes: Record<string, unknown>) =>
    monitors.action({ op: 'save', monitor: { ...current(), ...changes } })
  const record = (state: 'ok' | 'warn' | 'unknown' | 'off' = 'ok', next = 300) =>
    tracking.record({
      id,
      checked_at: at(),
      next_at: state === 'off' ? null : at() + next,
      title: 'Aico',
      detail: 'Login',
      alerts: false,
      state,
      responseMs: 142,
    })
  beforeEach(() => {
    store = new WebStore(':memory:', { hostName: 'primary', now: () => now })
    peer = new WebStore(':memory:', { hostName: 'standby', now: () => now })
    notices = new NotifyStore(':memory:')
    tracking = new BuiltinMonitors(store)
    monitors = new Monitors(
      store,
      { store: notices, notifier: { receive: vi.fn() } },
      probe,
      () => now,
      tracking,
    )
  })
  afterEach(() => {
    peer.close()
    store.close()
    notices.close()
  })
  it('counts every observed result once even when the chart is hourly and no custom probe runs', async () => {
    await save({ homeMin: 60, title: 'Sign in' })
    for (let i = 0; i < 12; i++) {
      const state = i === 5 ? 'warn' : 'ok'
      record(state)
      record(state)
      now += 300_000
    }
    const result = await monitors.action({ op: 'history', id, days: 1 })
    expect(result).toMatchObject({
      count: 12,
      uptime: (100 * 11) / 12,
      incidents: [{ detail: 'Login' }],
    })
    expect(result).toMatchObject({ points: [{ ms: 142, state: 'failed' }] })
    expect(current().latest).toMatchObject({ state: 'ok', ms: 142 })
    await monitors.due()
    expect(probe).not.toHaveBeenCalled()
    now += 300_000
    expect(current().latest?.state).toBe('unknown')
    expect(store.latestMonitorSample(id)?.state).toBe('ok')
    for (const patch of [
      { homeMin: 1 },
      { phoneMin: 30 },
      { target: 'example.com' },
      { kind: 'tcp', port: 80 },
    ])
      await expect(save(patch)).rejects.toMatchObject({ status: 422 })
    await expect(monitors.action({ op: 'check', id })).rejects.toMatchObject({ status: 422 })
  })
  it('resolves initial public fallback from synced alert choices until explicitly edited', async () => {
    const launch = LAUNCH_SITE.id
    const settings = () => monitors.preferences().builtins!.find((m) => m.id === launch)!
    expect(settings().phoneMin).toBe(0)
    peer.setNoticeChoice(launch, 'phone', true)
    applyPage(store.syncHandle(), changesSince(peer.syncHandle(), 0, 100).rows)
    expect(settings().phoneMin).toBe(15)
    await monitors.action({ op: 'save', monitor: { ...settings(), phoneMin: 0 } })
    expect(settings().phoneMin).toBe(0)
    expect(settings().alerts).toBe(true)
  })
  it('preserves an explicit fallback opt-out even when the first save matches the seeded defaults', async () => {
    const launch = LAUNCH_SITE.id
    store.setNoticeChoice(launch, 'phone', true)
    await monitors.action({ op: 'save', monitor: store.monitorSetting(launch)! })
    store.setNoticeChoice(launch, 'phone', true)
    expect(monitors.preferences().builtins!.find((m) => m.id === launch)?.phoneMin).toBe(0)
  })
  it('honors the source deadline and distinguishes a paused job from missing results', async () => {
    record('ok', 1800)
    now += 900_000
    expect(current().latest?.state).toBe('ok')
    record('off')
    now += 3600_000
    expect(current().builtin?.paused).toBe(true)
    expect(current().next).toBeNull()
    record()
    expect(current().builtin?.paused).toBeUndefined()
    expect(current().latest?.state).toBe('ok')
  })
  it('keeps earlier response peaks when an unknown is resolved, in either arrival order', () => {
    record()
    const sample = store.latestMonitorSample(id)!
    const high = { ...sample, at: at() - 300, ms: 900 }
    const provisional = { ...sample, state: 'unknown' as const, ms: null }
    for (const pair of [
      [sample, provisional],
      [provisional, sample],
    ]) {
      expect(summarize([high, ...pair], at() - 86400, 86400, 60)).toMatchObject({
        count: 2,
        columns: 24,
        points: [{ state: 'ok', ms: 900 }],
      })
    }
  })
  it('accepts a completed result after a provisional one and counts a shared round only once', async () => {
    record('unknown')
    record('ok')
    expect(current().latest?.state).toBe('ok')
    new BuiltinMonitors(peer)
    peer.appendMonitorSample(id, store.latestMonitorSample(id)!)
    applyPage(store.syncHandle(), changesSince(peer.syncHandle(), 0, 100).rows)
    expect(await monitors.action({ op: 'history', id, days: 7 })).toMatchObject({
      count: 1,
      uptime: 100,
      points: [{ state: 'ok' }],
    })
  })
  it('syncs pause, deletion and restore, retaining the removal choice after ordinary tombstone cleanup', async () => {
    const standby = new BuiltinMonitors(peer)
    const sync = () => applyPage(peer.syncHandle(), changesSince(store.syncHandle(), 0, 100).rows)
    record()
    await save({ alerts: true, title: 'App' })
    sync()
    expect(peer.latestMonitorSample(id)?.ms).toBe(142)
    expect(standby.choice(id, 'phone')).toBe(true)
    now += 1000
    await save({ enabled: false })
    expect(current()).toMatchObject({
      enabled: false,
      next: null,
      latest: { state: 'ok', ms: 142 },
    })
    sync()
    expect(standby.choice(id, 'phone')).toBe(false)
    expect(standby.choice(id, 'desktop')).toBe(false)
    now += 300_000
    record('warn')
    expect(store.latestMonitorSample(id)).toBeNull()
    await monitors.action({ op: 'delete', id })
    sync()
    expect(peer.monitorSetting(id)).toBeNull()
    expect(standby.choice(id, 'phone')).toBe(false)
    now += 86400000
    const handle = store.syncHandle()
    handle.setMeta('served:standby', handle.meta('seq')!)
    expect(purgeTombstones(handle, { retentionMs: 0, peers: ['standby'] })).toBeGreaterThan(0)
    new BuiltinMonitors(store)
    expect(current()).toBeUndefined()
    expect(monitors.list().removedBuiltins).toMatchObject([{ id }])
    await monitors.action({ op: 'restore', id })
    sync()
    expect(peer.monitorSetting(id)).toMatchObject({ enabled: true, alerts: false })
    expect(current().latest).toBeNull()
    record('warn')
    expect(await monitors.action({ op: 'history', id, days: 1 })).toMatchObject({
      count: 0,
      incidents: [],
      points: [],
    })
    now += 300_000
    record()
    expect(current().latest?.state).toBe('ok')
  })
})
