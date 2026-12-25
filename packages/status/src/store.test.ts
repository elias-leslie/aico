import { describe, expect, it, vi } from 'vitest'
import { parseRow, RowError } from './row'
import { machineId, StatusStore } from './store'

const row = (fields: Record<string, unknown> = {}) =>
  parseRow({
    id: 'a/web',
    what: 'Web',
    kind: 'service',
    machine: 'a',
    state: 'ok',
    meaning: 'Running.',
    ...fields,
  })

describe('StatusStore', () => {
  it('omits retired repo checks from alerts and totals while retaining their results and backup failures', () => {
    const retired = new Set(['old'])
    const store = new StatusStore(':memory:', Date.now, { retiredProjects: () => retired })
    const notify = vi.fn()
    store.onAlert(notify)
    const check = row({ kind: 'check', project: 'old', id: 'check:old', state: 'failed' })
    store.upsert([
      row({
        id: 'a/machine',
        kind: 'machine',
        next_run: new Date(Date.now() + 3600000).toISOString(),
      }),
      check,
      { ...check, kind: 'job', id: 'publish:old' },
    ])
    expect(notify).not.toHaveBeenCalled()
    expect(store.read().rows.map((r) => r.id)).toEqual(['a/machine'])
    store.upsert([
      { ...check, meaning: 'Late check report' },
      { ...check, id: 'a/backup/native/old', kind: 'backup' },
      { ...check, id: 'check:unregistered', project: 'unregistered' },
    ])
    expect(
      store
        .read()
        .rows.map((r) => r.id)
        .sort(),
    ).toEqual(['a/backup/native/old', 'a/machine', 'check:unregistered'])
    expect(store.rows()).toHaveLength(3)
    retired.clear()
    expect(store.rows()).toHaveLength(5)
    expect(store.read().rows.find((r) => r.id === check.id)?.meaning).toBe('Late check report')
    expect(store.checkAlerts()).toBeNull()
    store.upsert([{ ...check, state: 'ok' }])
    notify.mockClear()
    store.upsert([check])
    expect(notify).toHaveBeenCalledOnce()
    store.close()
  })

  it('replaces a row by id and stamps when it was written', () => {
    let now = Date.parse('2026-11-03T12:00:00Z')
    const store = new StatusStore(':memory:', () => now)
    store.upsert([row(), row({ id: 'a/job', what: 'Job', kind: 'job' })])
    now += 60_000
    store.upsert([row({ state: 'failed', meaning: 'Exited.' })])
    const result = store.read({ sort: 'what' })
    expect(result.rows.map((item) => [item.id, item.state, item.updated_at])).toEqual([
      ['a/job', 'ok', '2026-11-03T12:00:00.000Z'],
      ['a/web', 'failed', '2026-11-03T12:01:00.000Z'],
    ])
    store.close()
  })

  it('writes a batch all or none, and removes rows', () => {
    const store = new StatusStore(':memory:')
    const bad = { ...row({ id: 'a/two' }), id: undefined as unknown as string }
    expect(() => store.upsert([row({ id: 'a/one' }), bad])).toThrow(RowError)
    expect(store.rows()).toEqual([])
    store.upsert([row()])
    expect(store.remove('a/web')).toBe(true)
    expect(store.remove('a/web')).toBe(false)
    store.close()
  })

  it('shows a machine off since the first report that said so, not its latest', () => {
    let now = Date.parse('2026-11-08T05:00:00Z')
    const store = new StatusStore(':memory:', () => now)
    const link = (state: string) =>
      row({
        id: 'a/link',
        what: 'Link to b',
        kind: 'machine',
        machine: 'b',
        state,
        next_run: new Date(now + 10 * 60_000).toISOString(),
      })
    const job = row({ id: 'b/job', what: 'Job', kind: 'job', machine: 'b' })
    store.upsert([link('ok'), job])
    now += 60_000
    store.upsert([link('off')])
    const offAt = new Date(now).toISOString()
    now += 5 * 60_000
    store.upsert([link('off')])
    const shown = (id: string) => store.read().rows.find((item) => item.id === id)
    expect(shown('a/link')).toMatchObject({ shown: 'off', shown_since: offAt })
    expect(shown('b/job')).toMatchObject({ shown: 'off', machine_off: true, shown_since: offAt })
    now += 60_000
    store.upsert([link('ok')])
    expect(shown('a/link')).toMatchObject({ shown: 'ok', shown_since: null })
    store.close()
  })

  it('skips checkAlerts on no-op syncIntents and batches setObservedPowers into one pass', () => {
    let now = Date.parse('2026-11-08T12:00:00Z')
    const store = new StatusStore(':memory:', () => now)
    const alertSpy = vi.spyOn(store, 'checkAlerts')
    store.onAlert(() => {})

    store.syncIntents([
      { machine: 'g1', intent: 'on-demand' },
      { machine: 'g2', intent: 'always' },
    ])
    expect(alertSpy).toHaveBeenCalledTimes(1)

    // Unchanged intent sync is a no-op (zero extra alert passes).
    store.syncIntents([
      { machine: 'g1', intent: 'on-demand' },
      { machine: 'g2', intent: 'always' },
    ])
    expect(alertSpy).toHaveBeenCalledTimes(1)

    // Batched observed power writes fire checkAlerts at most once for N guests changing together.
    store.setObservedPowers([
      { machine: 'g1', running: false, at: now },
      { machine: 'g2', running: true, at: now, since: now - 60_000 },
    ])
    expect(alertSpy).toHaveBeenCalledTimes(2)
    expect(store.intents().find((m) => m.machine === 'g2')?.powerSince).toBe(now - 60_000)

    // Steady-state power poll does not re-trigger checkAlerts and keeps powerSince intact.
    now += 30_000
    store.setObservedPowers([
      { machine: 'g1', running: false, at: now },
      { machine: 'g2', running: true, at: now, since: now - 90_000 },
    ])
    expect(alertSpy).toHaveBeenCalledTimes(2)
    expect(store.intents().find((m) => m.machine === 'g2')?.powerSince).toBe(now - 90_000)
    expect(store.isExpectedOff('g1')).toBe(true)
    expect(store.isExpectedOff('g2')).toBe(false)

    // Changing or removing an intent still triggers checkAlerts.
    store.syncIntents([{ machine: 'g1', intent: 'off' }])
    expect(alertSpy).toHaveBeenCalledTimes(3)
    store.close()
  })

  it('reads machine_intent once per read() and checkAlerts() and batches sustained since updates', () => {
    let now = Date.parse('2026-11-08T12:00:00Z')
    const store = new StatusStore(':memory:', () => now)
    store.syncIntents([{ machine: 'b', intent: 'always' }])
    store.upsert([
      row({
        id: 'b/m',
        kind: 'machine',
        machine: 'b',
        state: 'ok',
        next_run: '2026-11-08T12:05:00Z',
      }),
      row({ id: 'b/s1', kind: 'service', machine: 'b', state: 'failed', meaning: 'Down.' }),
      row({ id: 'b/s2', kind: 'service', machine: 'b', state: 'failed', meaning: 'Down.' }),
    ])
    store.onSustained({ 'data-risk': 26 * 3600_000, outage: 30 * 60_000 }, () => {})

    const intentsSpy = vi.spyOn(store, 'intents')
    store.read()
    expect(intentsSpy).toHaveBeenCalledTimes(1)

    intentsSpy.mockClear()
    store.checkAlerts()
    expect(intentsSpy).toHaveBeenCalledTimes(1)

    // Machine going off clears `since` for both rows cleanly in one batch.
    now += 60_000
    store.upsert([
      row({
        id: 'b/m',
        kind: 'machine',
        machine: 'b',
        state: 'off',
        next_run: '2026-11-08T12:06:00Z',
      }),
    ])
    expect(store.read().rows.filter((r) => r.machine_off)).toHaveLength(2)
    store.close()
  })
})

describe('machineId', () => {
  it('is the short host name in lower case', () => {
    expect(machineId('Davion-Sidarli.lan')).toBe('davion-sidarli')
    expect(machineId('gem')).toBe('gem')
  })
})
