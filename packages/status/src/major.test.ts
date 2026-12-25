// What reaches the phone from Status (major.ts): only a major row that stayed bad past its
// window, once, and its recovery. A first late or failed run, a guest or a drive catching up, and
// a project's own checks never do.

import { describe, expect, it, vi } from 'vitest'
import { majorOf } from './major'
import { parseRow, type StatusRow } from './row'
import type { Sustained } from './show'
import { StatusStore } from './store'

const T0 = Date.parse('2026-11-07T12:00:00Z')
const MIN = 60_000
const HOUR = 60 * MIN
const WINDOWS = { 'data-risk': 26 * HOUR, outage: 30 * MIN }

const FAR = new Date(T0 + 1000 * HOUR).toISOString()
const host = () => row({ id: 'host/machine', kind: 'machine', next_run: FAR })
const row = (fields: Record<string, unknown>): StatusRow =>
  parseRow({
    kind: 'job',
    machine: 'host',
    state: 'ok',
    meaning: 'Fine.',
    what: 'Thing',
    ...fields,
  })

function world() {
  const clock = { now: T0 }
  const store = new StatusStore(':memory:', () => clock.now)
  const told: { stayed: Sustained[]; recovered: string[]; ended: string[] }[] = []
  store.onSustained(WINDOWS, (item) => told.push(item))
  store.syncIntents([
    { machine: 'host', intent: 'always' },
    { machine: 'guest', intent: 'on-demand' },
  ])
  const step = (ms: number) => {
    clock.now += ms
    store.checkAlerts()
  }
  const stayed = () => told.flatMap((item) => item.stayed.map((s) => s.row.id))
  return { store, clock, told, step, stayed }
}

function managed(name: string, meaning = 'Fault A') {
  return row({
    kind: 'backup',
    id: 'host/backup/native/' + name,
    state: 'failed',
    meaning,
    actions: [{ kind: 'run', ref: 'aico backups request native' }],
  })
}

describe('major rows that stay bad', () => {
  it('holds the last membership across a failed async close and never resolves it twice in flight', async () => {
    const w = world()
    const a = managed('a')
    w.store.upsert([host(), a])
    w.step(27 * HOUR)
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    const close = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValue(undefined)
    w.store.onSustained(WINDOWS, close)
    try {
      w.store.upsert([{ ...a, state: 'ok' }])
      w.store.checkAlerts()
      expect(close).toHaveBeenCalledTimes(1)
      await new Promise((resolve) => setImmediate(resolve))
      w.store.checkAlerts()
      expect(close).toHaveBeenCalledTimes(2)
      await new Promise((resolve) => setImmediate(resolve))
      w.store.checkAlerts()
      expect(close).toHaveBeenCalledTimes(2)
    } finally {
      log.mockRestore()
    }
  })

  it.each(['before', 'after'])(
    'rearms only the recovered backup when it fails again %s the offline notice closes',
    async (when) => {
      const w = world()
      const a = managed('a')
      const b = managed('b')
      w.store.upsert([host(), a, b])
      w.step(27 * HOUR)
      expect(w.told[0].stayed[0].group?.count).toBe(2)
      w.store.onSustained(WINDOWS, (item) => {
        w.told.push(item)
        if (item.ended.length) return Promise.resolve()
      })
      // Keep the close callback pending until the synchronous reports have landed.
      w.store.upsert([
        { ...a, state: 'off' },
        { ...b, state: 'off' },
      ])
      w.store.upsert([{ ...a, state: 'ok' }])
      if (when === 'before') w.store.upsert([a, b])
      await new Promise((resolve) => setImmediate(resolve))
      if (when === 'after') w.store.upsert([a, b])
      w.step(25 * HOUR)
      expect(w.stayed()).toEqual([a.id])
      w.step(2 * HOUR)
      expect(w.stayed()).toEqual([a.id, a.id])
      expect(w.told.at(-1)!.stayed[0].group?.count).toBe(1)
      expect(w.told.flatMap((item) => item.ended)).toHaveLength(1)
    },
  )

  it('rearms a source added back while its old notice is closing', async () => {
    const w = world()
    const a = managed('a')
    w.store.upsert([host(), a])
    w.step(27 * HOUR)
    w.store.onSustained(WINDOWS, (item) => {
      w.told.push(item)
      if (item.ended.length) return Promise.resolve()
    })
    w.store.remove(a.id)
    w.store.upsert([a])
    await new Promise((resolve) => setImmediate(resolve))
    w.step(1)
    expect(w.stayed()).toHaveLength(1)
    w.step(27 * HOUR)
    expect(w.stayed()).toHaveLength(2)
  })

  it('groups overdue backups independently of their old success text', () => {
    const w = world()
    w.store.upsert([
      host(),
      ...['one', 'two'].map((name) => ({
        ...managed(name, name + ' copied'),
        state: 'ok' as const,
        next_run: new Date(T0 + HOUR).toISOString(),
      })),
    ])
    w.step(27 * HOUR)
    expect(w.stayed()).toHaveLength(1)
    expect(w.told[0].stayed[0].group?.count).toBe(2)
  })
  it('ends the old failure after its last member changes cause or is removed and gives the new cause its own window', () => {
    const w = world()
    const first = managed('one')
    const last = managed('two')
    w.store.upsert([host(), first, last])
    w.step(27 * HOUR)
    const a = w.told[0].stayed[0].group!.id
    w.store.upsert([{ ...first, meaning: 'Fault B' }])
    expect(w.told).toHaveLength(1)
    expect(w.store.remove(last.id)).toBe(true)
    expect(w.told.flatMap((t) => t.ended)).toEqual([a])
    w.step(25 * HOUR)
    expect(w.stayed()).toHaveLength(1)
    w.step(2 * HOUR)
    const b = w.told.at(-1)!.stayed[0].group!.id
    expect(b).not.toBe(a)
    expect(w.store.remove(first.id)).toBe(true)
    expect(w.told.flatMap((t) => t.ended)).toEqual([a, b])
    expect(w.told.flatMap((t) => t.recovered)).toEqual([])
  })
  it('retries only a failed sustained delivery or recovery without losing sibling notices', () => {
    const w = world()
    const seen: string[] = []
    const one = managed('one')
    const two = managed('two', 'Fault B')
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    let fail = true
    w.store.onSustained(WINDOWS, ({ stayed, recovered }) => {
      if (fail && (stayed.some((x) => x.row.id === one.id) || recovered.length))
        throw new Error('unavailable')
      seen.push(...stayed.map((x) => x.row.id), ...recovered)
    })
    try {
      w.store.upsert([host(), one, two])
      w.step(27 * HOUR)
      expect(seen).toEqual([two.id])
      fail = false
      w.step(MIN)
      expect(seen).toEqual([two.id, one.id])
      fail = true
      w.store.upsert([{ ...one, state: 'ok' }])
      fail = false
      w.step(MIN)
      expect(seen).toHaveLength(3)
    } finally {
      log.mockRestore()
    }
  })

  it('keeps one shared backup notice until the last affected source recovers', () => {
    const w = world()
    const source = (id: string, meaning = 'Nested subvolume', target = 'native') =>
      row({
        id: 'host/backup/' + target + '/' + id,
        kind: 'backup',
        state: 'failed',
        meaning,
        actions: [{ kind: 'run', ref: 'aico backups request ' + target }],
      })
    const affected = Array.from({ length: 49 }, (_, i) => source('source-' + i))
    w.store.upsert([
      host(),
      ...affected,
      source('different', 'Disk missing'),
      source('copy', 'Nested subvolume', 'drive'),
    ])
    w.step(25 * HOUR)
    expect(w.stayed()).toEqual([])
    w.step(2 * HOUR)
    const reports = w.told.flatMap((item) => item.stayed)
    expect(reports).toHaveLength(3)
    const group = reports.find((r) => r.group?.count === 49)!.group!
    expect(w.store.read().rows.filter((r) => r.shown === 'failed')).toHaveLength(51)
    w.store.upsert(affected.slice(0, -1).map((r) => ({ ...r, state: 'ok' })))
    expect(w.told.flatMap((item) => item.recovered)).toEqual([])
    w.store.upsert([source('later')])
    w.step(27 * HOUR)
    expect(w.stayed()).toHaveLength(3)
    w.store.upsert([{ ...affected.at(-1)!, state: 'ok' }])
    expect(w.told.flatMap((item) => item.recovered)).toEqual([])
    w.store.upsert([{ ...source('later'), state: 'ok' }])
    expect(w.told.flatMap((item) => item.recovered)).toEqual([group.id])
    w.store.upsert(affected)
    w.step(27 * HOUR)
    expect(w.stayed()).toHaveLength(4)
  })

  it('a backup failing is told only after its window, once, and again never until it recovered', () => {
    const w = world()
    w.store.upsert([host(), row({ id: 'host/backup/a', kind: 'backup', state: 'ok' })])
    w.store.checkAlerts()
    w.store.upsert([row({ id: 'host/backup/a', kind: 'backup', state: 'failed' })])
    expect(w.stayed()).toEqual([])
    w.step(25 * HOUR)
    expect(w.stayed()).toEqual([])
    w.step(2 * HOUR)
    expect(w.stayed()).toEqual(['host/backup/a'])
    w.step(5 * HOUR)
    expect(w.stayed()).toEqual(['host/backup/a'])
    w.clock.now += MIN
    w.store.upsert([row({ id: 'host/backup/a', kind: 'backup', state: 'ok' })])
    expect(w.told.at(-1)?.recovered).toEqual(['host/backup/a'])
  })

  it('a backup that recovers on its retry never reaches the phone', () => {
    const w = world()
    w.store.upsert([host(), row({ id: 'host/backup/a', kind: 'backup', state: 'failed' })])
    w.step(20 * HOUR)
    w.clock.now += MIN
    w.store.upsert([row({ id: 'host/backup/a', kind: 'backup', state: 'ok' })])
    w.step(30 * HOUR)
    expect(w.told).toEqual([])
  })

  it('a backup row late past its due time counts from when it fell due', () => {
    const w = world()
    const due = new Date(T0 + HOUR).toISOString()
    w.store.upsert([
      host(),
      row({ id: 'host/backup/a', kind: 'backup', state: 'ok', next_run: due }),
    ])
    w.step(2 * HOUR)
    expect(w.stayed()).toEqual([])
    w.step(25 * HOUR)
    expect(w.stayed()).toEqual(['host/backup/a'])
  })

  it('an always-on machine that stays late is an outage after half an hour; an on-demand one is not', () => {
    const w = world()
    const due = new Date(T0 + MIN).toISOString()
    w.store.upsert([
      row({ id: 'host/machine', kind: 'machine', next_run: due }),
      row({ id: 'guest/machine', kind: 'machine', machine: 'guest', next_run: due }),
    ])
    w.step(10 * MIN)
    expect(w.stayed()).toEqual([])
    w.step(30 * MIN)
    expect(w.stayed()).toEqual(['host/machine'])
  })

  it('a link to a guest no project declares is not an always-on machine', () => {
    const row = { kind: 'machine', machine: 'guest', shown: 'late' }
    expect(majorOf({ ...row, id: 'fleet/here/guest' }, new Map())).toBeNull()
    expect(majorOf({ ...row, id: 'fleet/here/guest' }, new Map([['guest', 'always']]))).toBe(
      'outage',
    )
    expect(majorOf({ ...row, id: 'gem/machine' }, new Map())).toBe('outage')
  })

  describe('one notice per row until the row itself is well', () => {
    const guestLink = (state: 'ok' | 'off') =>
      row({
        id: 'guest/link',
        kind: 'machine',
        machine: 'guest',
        state,
        next_run: new Date(T0 + 1000 * HOUR).toISOString(),
      })
    const failedService = row({
      id: 'guest/web',
      kind: 'service',
      machine: 'guest',
      state: 'failed',
    })

    it('its machine going off and back ends the notice and never repeats it', () => {
      const w = world()
      w.store.syncIntents([{ machine: 'guest', intent: 'always' }])
      w.store.upsert([guestLink('ok'), failedService])
      w.step(31 * MIN)
      expect(w.stayed()).toEqual(['guest/web'])
      for (let i = 0; i < 5; i++) {
        w.store.upsert([guestLink('off')])
        w.step(MIN)
        w.store.upsert([guestLink('ok')])
        w.step(31 * MIN)
      }
      expect(w.stayed()).toEqual(['guest/web'])
      expect(w.told.flatMap((t) => t.ended)).toEqual(['guest/web'])
      expect(w.told.flatMap((t) => t.recovered)).toEqual([])
    })

    it('a told backup that itself goes off and comes back failing is not told again', () => {
      const w = world()
      const copy = (state: string) => row({ id: 'host/backup/a', kind: 'backup', state })
      w.store.upsert([host(), copy('ok')])
      w.store.checkAlerts()
      w.store.upsert([copy('failed')])
      w.step(27 * HOUR)
      expect(w.stayed()).toEqual(['host/backup/a'])
      for (let i = 0; i < 3; i++) {
        w.store.upsert([copy('off')])
        w.step(MIN)
        w.store.upsert([copy('failed')])
        w.step(27 * HOUR)
      }
      expect(w.stayed()).toEqual(['host/backup/a'])
      expect(w.told.flatMap((t) => t.ended)).toEqual(['host/backup/a'])
      expect(w.told.flatMap((t) => t.recovered)).toEqual([])
      // Well again: the next failure is a new one.
      w.store.upsert([copy('ok')])
      w.step(MIN)
      w.store.upsert([copy('failed')])
      w.step(27 * HOUR)
      expect(w.stayed()).toEqual(['host/backup/a', 'host/backup/a'])
    })

    it('after its machine was off, a failure not yet told gets its whole window from the return', () => {
      const w = world()
      w.store.syncIntents([{ machine: 'guest', intent: 'always' }])
      w.store.upsert([guestLink('ok'), failedService])
      w.step(5 * MIN)
      w.store.upsert([guestLink('off')])
      w.step(100 * HOUR)
      w.store.upsert([guestLink('ok')])
      w.step(29 * MIN)
      expect(w.stayed()).toEqual([])
      w.step(2 * MIN)
      expect(w.stayed()).toEqual(['guest/web'])
    })

    it('going from failed to late is the same trouble, not a new notice', () => {
      const w = world()
      const due = new Date(T0 + HOUR).toISOString()
      w.store.upsert([host(), row({ id: 'host/web', kind: 'backup', state: 'failed' })])
      w.step(27 * HOUR)
      expect(w.stayed()).toEqual(['host/web'])
      w.store.upsert([row({ id: 'host/web', kind: 'backup', state: 'ok', next_run: due })])
      w.step(40 * HOUR)
      expect(w.stayed()).toEqual(['host/web'])
    })

    it('tells again once the row was well and goes bad again', () => {
      const w = world()
      w.store.upsert([host(), row({ id: 'host/web', kind: 'service', state: 'failed' })])
      w.step(31 * MIN)
      w.store.upsert([row({ id: 'host/web', kind: 'service', state: 'ok' })])
      w.step(MIN)
      w.store.upsert([row({ id: 'host/web', kind: 'service', state: 'failed' })])
      w.step(31 * MIN)
      expect(w.stayed()).toEqual(['host/web', 'host/web'])
    })
  })

  it('a failed service is an outage after its window', () => {
    const w = world()
    w.store.upsert([host(), row({ id: 'host/web', kind: 'service', state: 'failed' })])
    w.step(31 * MIN)
    expect(w.told[0]?.stayed[0]).toMatchObject({ major: 'outage' })
  })

  it('never tells of jobs, checks, links, publication or a failed row off with its machine', () => {
    const w = world()
    w.store.upsert([
      host(),
      row({ id: 'host/job', kind: 'job', state: 'failed' }),
      row({ id: 'host/check', kind: 'check', state: 'failed' }),
      row({ id: 'host/link', kind: 'link', state: 'failed' }),
      row({ id: 'host/repo', kind: 'repo', state: 'failed', project: 'x' }),
    ])
    w.step(100 * HOUR)
    expect(w.told).toEqual([])
  })

  it('a backup of a machine turned off on purpose is off, not a problem', () => {
    const w = world()
    w.store.upsert([
      row({ id: 'guest/backup/a', kind: 'backup', machine: 'guest', state: 'failed' }),
    ])
    w.store.markStopped('guest')
    w.step(100 * HOUR)
    expect(w.told).toEqual([])
  })
})
