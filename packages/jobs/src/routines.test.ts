import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { StatusRow } from '@aico/status'
import { describe, expect, it } from 'vitest'
import { whereOf } from './act'
import { leaseCall } from './fleet-leases'
import { type JobDef, nextRun } from './jobs'
import { JobStore } from './leases'
import { loadJobs, newRoutine, readEither, updateRoutineSchedule } from './routines'
import { parseAdd, parseEdit, type RoutineView, routinesCommand } from './routines-cli'
import { Runner } from './runner'

const scratch = () => mkdtempSync(join(tmpdir(), 'routines-'))
const jobsFile = (dir: string) => {
  const file = join(dir, 'jobs.json')
  writeFileSync(
    file,
    JSON.stringify({
      jobs: [
        {
          kind: 'export',
          what: 'Notes export',
          project: 'aico',
          home: 'ws',
          at: '03:30',
          run: { post: '/api/export/notes' },
          lease_s: 60,
        },
      ],
    }),
  )
  return file
}

const ADD = [
  '--project',
  'school-check',
  '--kind',
  'school-check',
  '--what',
  'Nightly school check',
]

function harness(machine = 'ws') {
  const dir = scratch()
  const store = new JobStore(':memory:')
  const file = jobsFile(dir)
  const lines: string[] = []
  const errors: string[] = []
  const rows: StatusRow[][] = []
  const removed: string[] = []
  const clock = { now: new Date(2026, 10, 7, 12, 0).getTime() }
  const run = (...args: string[]) =>
    routinesCommand(
      args,
      {
        jobs: loadJobs(file, store),
        store,
        machine,
        env: {},
        dataDir: dir,
        postRows: async (r) => void rows.push(r),
        removeRow: async (id) => void removed.push(id),
        now: () => clock.now,
      },
      (l) => lines.push(l),
      (l) => errors.push(l),
    )
  return { dir, store, file, lines, errors, rows, removed, clock, run }
}

describe('registering a routine', () => {
  it('parses --command as the rest of the line, and wants one schedule', () => {
    expect(
      parseAdd([...ADD, '--at', '19:00', '--command', 'sh', '-c', 'echo --at 3']),
    ).toMatchObject({
      kind: 'school-check',
      at: '19:00',
      command: ['sh', '-c', 'echo --at 3'],
    })
    expect(() => parseAdd([...ADD, '--command', 'true'])).toThrow('exactly one schedule')
    expect(() => parseAdd([...ADD, '--at', '19:00', '--every', '5'])).toThrow(
      'exactly one schedule',
    )
    expect(() => parseAdd(['--kind', 'x', '--at', '19:00'])).toThrow('--project is required')
  })

  it('refuses what the scheduler would refuse, naming the field', () => {
    const base = { kind: 'k', project: 'p', what: 'W', at: '19:00', command: ['/bin/true'] }
    const make = (extra: object) => newRoutine({ ...base, ...extra }, 'ws', new Set(), 0)
    expect(make({}).scope).toBe('user')
    expect(() => make({ at: '7pm' })).toThrow('at')
    expect(() => make({ kind: 'Bad Kind' })).toThrow('kind')
    expect(() => make({ project: 'School Check' })).toThrow('--project')
    expect(() => make({ host: 'gem' })).toThrow('run this on gem')
    expect(() => make({ post: '/x' })).toThrow('command to run')
    expect(() => make({ command: ['./run.sh'] })).toThrow('relative')
    expect(() => make({ scope: 'root' })).toThrow('scope')
    expect(() => make({ cwd: '/definitely/not/here' })).toThrow('not a folder')
    expect(() => newRoutine(base, 'ws', new Set(['k']), 0)).toThrow("already a routine or job 'k'")
  })
})

describe('aico routines', () => {
  it('requests one scheduled run, retaining a pause even between request and pickup', async () => {
    const h = harness()
    const at = h.clock.now
    h.store.ensure('export', at + 60_000)
    expect(await h.run('request', 'export')).toBe(0)
    expect(h.store.get('export')).toMatchObject({ nextRun: at, runNow: false })
    h.clock.now++
    expect(await h.run('request', 'export')).toBe(0)
    expect(h.store.get('export')?.nextRun).toBe(at)
    h.store.setPaused('export', true, h.clock.now)
    expect(await h.run('request', 'export')).toBe(1)
    expect(h.lines).toEqual(['queued', 'already-due', 'inactive'])
    expect(h.store.claim('export', { holder: 'w', machine: 'ws' }, h.clock.now, 1000)).toBeNull()
  })

  it('leaves a due, leased or manually queued run alone', async () => {
    const h = harness()
    const at = h.clock.now
    h.store.ensure('export', at)
    expect(await h.run('request', 'export')).toBe(0)
    const lease = h.store.claim('export', { holder: 'w', machine: 'ws' }, at, 1000)
    if (!lease) throw new Error('no lease')
    const held = h.store.get('export')
    expect(await h.run('request', 'export')).toBe(0)
    expect(h.store.get('export')).toEqual(held)
    h.store.release(lease, at + 60_000)
    h.store.runNow('export', at + 1)
    expect(await h.run('request', 'export')).toBe(0)
    expect(h.store.get('export')).toMatchObject({ nextRun: at + 1, runNow: true })
    expect(h.lines).toEqual(['already-due', 'running', 'already-due'])
  })

  it('declines requests without a known local authority and scheduled state', async () => {
    const h = harness()
    expect(await h.run('request', 'export')).toBe(1)
    h.store.ensure('removed', h.clock.now + 1000)
    expect(await h.run('request', 'removed')).toBe(1)
    expect(h.lines).toEqual(['unavailable', 'unavailable'])
    const peer = harness('peer')
    peer.store.ensure('export', peer.clock.now + 1000)
    expect(await peer.run('request', 'export')).toBe(1)
    expect(peer.lines).toEqual(['unavailable'])
    expect(peer.store.get('export')?.nextRun).toBe(peer.clock.now + 1000)
  })

  it('run during a run says so and asks for nothing, because finishing would clear it', async () => {
    const h = harness()
    expect(await h.run('add', ...ADD, '--at', '19:00', '--command', 'true')).toBe(0)
    h.store.ensure('school-check', h.clock.now)
    const running = h.store.claim(
      'school-check',
      { holder: 'w:1', machine: 'ws' },
      h.clock.now,
      1_000_000,
    )
    if (!running) throw new Error('no lease')
    expect(await h.run('run', 'school-check')).toBe(0)
    expect(h.lines.join('\n')).toContain('already running on ws')
    expect(h.store.get('school-check')?.runNow).toBe(false)
  })

  it('adds, lists with the built-in jobs, and removes', async () => {
    const h = harness()
    expect(await h.run('add', ...ADD, '--at', '19:00', '--command', 'true')).toBe(0)
    expect(h.lines.join('\n')).toContain('Registered school-check')
    // Same kind twice, or a built-in's kind, is refused.
    expect(await h.run('add', ...ADD, '--at', '19:00', '--command', 'true')).toBe(2)
    expect(
      await h.run(
        'add',
        ...'--project',
        'x',
        '--what',
        'Dup',
        '--kind',
        'export',
        '--at',
        '19:00',
        '--command',
        'true',
      ),
    ).toBe(2)
    h.lines.length = 0
    await h.run('list', '--json')
    const views = JSON.parse(h.lines[0] as string) as RoutineView[]
    expect(views.map((v) => [v.kind, v.source, v.project])).toEqual([
      ['export', 'built-in', 'aico'],
      ['school-check', 'registered', 'school-check'],
    ])
    expect(views[1]).toMatchObject({
      schedule: 'daily at 19:00',
      command: ['true'],
      started: false,
      paused: false,
    })
    expect(await h.run('remove', 'export')).toBe(2)
    expect(await h.run('remove', 'school-check')).toBe(0)
    expect(h.removed).toEqual(['jobs/school-check'])
    expect(h.store.routines()).toEqual([])
  })

  it('pauses (off, no next run, no scheduled runs) and resumes; run now works while paused', async () => {
    const h = harness()
    await h.run('add', ...ADD, '--every', '10', '--command', 'true')
    h.store.ensure('school-check', h.clock.now)
    expect(await h.run('pause', 'school-check')).toBe(0)
    expect(h.rows.at(-1)?.[0]).toMatchObject({ id: 'jobs/school-check', state: 'off' })
    expect(h.rows.at(-1)?.[0]).not.toHaveProperty('next_run')
    expect(
      h.store.claim('school-check', { holder: 'w:1', machine: 'ws' }, h.clock.now + 1e6, 1000),
    ).toBeNull()
    // Run now: due once even though paused; the finished run clears it.
    expect(await h.run('run', 'school-check')).toBe(0)
    const lease = h.store.claim(
      'school-check',
      { holder: 'w:1', machine: 'ws' },
      h.clock.now + 1,
      1000,
    )
    if (!lease) throw new Error('no lease')
    h.store.complete(lease, { state: 'ok', meaning: 'done' }, h.clock.now, h.clock.now + 600_000)
    expect(h.store.get('school-check')).toMatchObject({ paused: true, runNow: false })
    expect(
      h.store.claim('school-check', { holder: 'w:1', machine: 'ws' }, h.clock.now + 1e7, 1000),
    ).toBeNull()
    expect(await h.run('resume', 'school-check')).toBe(0)
    expect(h.rows.at(-1)?.[0]).toMatchObject({ state: 'ok' })
    expect(h.rows.at(-1)?.[0]).toHaveProperty('next_run')
    expect(
      h.store.claim('school-check', { holder: 'w:1', machine: 'ws' }, h.clock.now + 1, 1000),
    ).not.toBeNull()
  })

  it('registers a weekly or monthly routine, lists it in words and schedules its next day', async () => {
    const h = harness()
    expect(await h.run('add', ...ADD, '--at', '06:30', '--on', 'mon', '--command', 'true')).toBe(0)
    expect(h.lines.join('\n')).toContain('every Monday at 06:30')
    expect(h.store.routines()[0]).toMatchObject({ at: '06:30', on: 'mon' })
    expect(
      await h.run(
        'add',
        '--project',
        'p',
        '--kind',
        'scrub',
        '--what',
        'Scrub',
        '--at',
        '08:00',
        '--on',
        '3rd-sun',
        '--command',
        'true',
      ),
    ).toBe(0)
    h.lines.length = 0
    await h.run('list')
    expect(h.lines.find((l) => l.startsWith('school-check'))).toContain(
      'school-check  school-check  every Monday at 06:30  (registered)',
    )
    expect(h.lines.join('\n')).toContain('the third Sunday of each month at 08:00')
    h.lines.length = 0
    await h.run('list', 'school')
    expect(h.lines.filter((l) => !l.startsWith('  '))).toHaveLength(1)
    h.lines.length = 0
    await h.run('list', '--json')
    const views = JSON.parse(h.lines[0] as string) as RoutineView[]
    expect(views.find((v) => v.kind === 'school-check')).toMatchObject({
      at: '06:30',
      on: 'mon',
      schedule: 'every Monday at 06:30',
    })
    // The scheduler picks it up with its next Monday (12:00 Sat 7 Nov: Monday 9 Nov), not tomorrow.
    const [job] = loadJobs(h.file, h.store).filter((entry) => entry.kind === 'school-check')
    expect(job).toMatchObject({ on: 'mon' })
    const next = nextRun(job as JobDef, h.clock.now)
    expect(new Date(next).getDay()).toBe(1)
    expect(new Date(next).getTime()).toBeGreaterThan(h.clock.now)
    expect(new Date(next).getTime() - h.clock.now).toBeLessThan(3 * 86_400_000)
  })

  it('refuses a day without a time, a bad day, and a day on an interval', async () => {
    const h = harness()
    expect(() => parseAdd([...ADD, '--on', 'mon', '--command', 'true'])).toThrow('exactly one')
    expect(() => parseAdd([...ADD, '--at', '06:30', '--on', 'mon', '--every', '5'])).toThrow(
      'exactly one',
    )
    expect(await h.run('add', ...ADD, '--at', '06:30', '--on', 'monday', '--command', 'true')).toBe(
      2,
    )
    expect(h.errors.join('\n')).toContain('.on')
    expect(await h.run('add', ...ADD, '--at', '06:30', '--on', 'day-30', '--command', 'true')).toBe(
      2,
    )
    expect(h.store.routines()).toEqual([])
  })

  it('says so for an unknown routine and for one the scheduler has not started', async () => {
    const h = harness()
    expect(await h.run('run', 'nope')).toBe(2)
    expect(h.errors.join('')).toContain("no routine 'nope'")
    expect(await h.run('run', 'export')).toBe(1)
    expect(h.errors.join('')).toContain('has not started export yet')
  })
})

describe('a routine reads its time of day in one named zone', () => {
  const zonedFile = (dir: string) => {
    const file = join(dir, 'jobs.json')
    const job = (kind: string, home: string, extra: object = {}) => ({
      kind,
      what: kind,
      project: 'aico',
      home,
      at: '03:30',
      run: { post: '/api/export/notes' },
      lease_s: 60,
      ...extra,
    })
    writeFileSync(
      file,
      JSON.stringify({
        zones: { ws: 'America/New_York', gem: 'UTC' },
        jobs: [
          job('on-ws', 'ws'),
          job('on-gem', 'gem'),
          job('own-zone', 'gem', { tz: 'Asia/Tokyo' }),
          job('elsewhere', 'other'),
          { ...job('interval', 'gem'), at: undefined, every_min: 10 },
        ],
      }),
    )
    return file
  }

  it("gives a job the zone of its home machine, so its next run is that zone's 03:30", async () => {
    const dir = scratch()
    const store = new JobStore(':memory:')
    const jobs = loadJobs(zonedFile(dir), store)
    expect(jobs.map((job) => [job.kind, job.tz])).toEqual([
      ['on-ws', 'America/New_York'],
      ['on-gem', 'UTC'],
      ['own-zone', 'Asia/Tokyo'],
      ['elsewhere', undefined],
      ['interval', undefined],
    ])
    // 2026-11-08 08:30 UTC: the next 03:30 in each zone.
    const after = Date.UTC(2026, 10, 8, 8, 30)
    const next = (kind: string) => nextRun(jobs.find((job) => job.kind === kind) as JobDef, after)
    expect(next('on-ws')).toBe(Date.UTC(2026, 10, 9, 8, 30))
    expect(next('on-gem')).toBe(Date.UTC(2026, 10, 9, 3, 30))
    expect(next('own-zone')).toBe(Date.UTC(2026, 10, 8, 18, 30))
  })

  it('lists the zone with the schedule, so the schedule text and the next run agree', async () => {
    const dir = scratch()
    const store = new JobStore(':memory:')
    const jobs = loadJobs(zonedFile(dir), store)
    const lines: string[] = []
    await routinesCommand(
      ['list', '--json'],
      {
        jobs,
        store,
        machine: 'ws',
        env: {},
        dataDir: dir,
        postRows: async () => {},
        removeRow: async () => {},
        now: () => Date.UTC(2026, 10, 8, 8, 30),
      },
      (line) => lines.push(line),
    )
    const views = JSON.parse(lines[0] as string) as RoutineView[]
    expect(views.map((view) => [view.kind, view.tz])).toEqual([
      ['on-ws', 'America/New_York'],
      ['on-gem', 'UTC'],
      ['own-zone', 'Asia/Tokyo'],
      ['elsewhere', undefined],
      ['interval', undefined],
    ])
  })

  it('refuses a zone that does not exist', () => {
    const dir = scratch()
    const file = join(dir, 'jobs.json')
    writeFileSync(
      file,
      JSON.stringify({
        zones: { ws: 'Mars/Olympus' },
        jobs: [
          {
            kind: 'x',
            what: 'x',
            project: 'aico',
            home: 'ws',
            at: '03:30',
            run: { post: '/p' },
            lease_s: 60,
          },
        ],
      }),
    )
    expect(() => loadJobs(file, new JobStore(':memory:'))).toThrow('zones.ws')
  })
})

describe('scheduling a registered routine', () => {
  it('picks it up at the next tick, runs it in its folder and scope, and writes its Status row', async () => {
    const h = harness()
    const cwd = join(h.dir, 'project')
    mkdirSync(cwd)
    await h.run(
      'add',
      ...ADD,
      '--at',
      '19:00',
      '--cwd',
      cwd,
      '--scope',
      'system',
      '--command',
      'true',
    )
    const ran: JobDef[] = []
    const posted: StatusRow[][] = []
    const runner = new Runner({
      store: h.store,
      jobs: () => loadJobs(h.file, h.store),
      machine: 'ws',
      holder: 'ws:1',
      act: async (job) => {
        ran.push(job)
        return { state: 'failed', meaning: 'Exited 1: school site unreachable' }
      },
      postRows: async (rows) => void posted.push(rows),
      now: () => h.clock.now,
      log: () => {},
    })
    runner.start()
    await h.run(
      'add',
      '--project',
      'other',
      '--kind',
      'late-add',
      '--what',
      'Added while serving',
      '--every',
      '5',
      '--command',
      'true',
    )
    h.clock.now = new Date(2026, 10, 7, 19, 0, 1).getTime()
    await runner.tick()
    await runner.idle()
    expect(ran.map((j) => j.kind).sort()).toEqual(['late-add', 'school-check'])
    const job = ran.find((j) => j.kind === 'school-check') as JobDef
    expect(whereOf(job)).toEqual({ scope: 'system', cwd })
    const row = posted
      .flat()
      .filter((r) => r.id === 'jobs/school-check')
      .at(-1)
    expect(row).toMatchObject({
      project: 'school-check',
      kind: 'job',
      state: 'failed',
      meaning: 'Exited 1: school site unreachable',
    })
    // A routine removed while the scheduler runs is no longer started.
    await h.run('remove', 'late-add')
    ran.length = 0
    h.clock.now += 3_600_000
    await runner.tick()
    await runner.idle()
    expect(ran).toEqual([])
  })
})

describe('a routine that runs on either host', () => {
  const EITHER = { home: 'ws', lease_host: 'gem', workers: ['ws', 'gem'] }

  it('registers on both machines, runs once on the home host and is never taken over after', async () => {
    const dir = scratch()
    const file = join(dir, 'jobs.json')
    writeFileSync(file, JSON.stringify({ either: EITHER, jobs: [] }))
    expect(readEither(file)).toEqual(EITHER)
    const ws = new JobStore(':memory:')
    const gem = new JobStore(':memory:')
    // The gem side is the lease authority: its socket is leaseCall over its own store and job list.
    const call =
      (caller: string) =>
      (op: string, kind: string, extra: object = {}) =>
        leaseCall(
          gem,
          loadJobs(file, gem),
          'gem',
          { op, kind, ...extra } as never,
          caller,
          clock.now,
        )
    const clock = { now: new Date(2026, 10, 7, 12, 0).getTime() }
    const lines: string[] = []
    const errors: string[] = []
    const run = (...args: string[]) =>
      routinesCommand(
        args,
        {
          jobs: loadJobs(file, ws),
          store: ws,
          machine: 'ws',
          env: {},
          dataDir: dir,
          either: EITHER,
          peer: () => ({
            register: async (routine) => void call('ws')('register', routine.kind, { routine }),
            unregister: async (kind) => call('ws')('unregister', kind) as boolean,
            get: async (kind) => gem.get(kind),
            log: async (kind) => `last output of ${kind} on gem`,
          }),
          postRows: async () => {},
          removeRow: async () => {},
          now: () => clock.now,
        },
        (l) => lines.push(l),
        (l) => errors.push(l),
      )
    expect(
      await run('add', ...ADD, '--at', '19:00', '--hosts', 'either', '--command', 'true'),
    ).toBe(0)
    expect(lines.join('')).toContain('on ws or gem')
    for (const store of [ws, gem])
      expect(store.routines()[0]).toMatchObject({
        kind: 'school-check',
        host: 'ws',
        lease_host: 'gem',
        workers: ['ws', 'gem'],
      })
    // Both machines' schedulers run it against the gem authority.
    const gemJobs = () => loadJobs(file, gem)
    const ran: string[] = []
    const runnerOn = (machine: string, store: JobStore) =>
      new Runner({
        store,
        jobs: () => loadJobs(file, store),
        machine,
        holder: `${machine}:1`,
        authority: () => ({
          claim: (kind, who, now) =>
            leaseCall(
              gem,
              gemJobs(),
              'gem',
              { op: 'claim', kind, who } as never,
              machine,
              now,
            ) as never,
          renew: (lease, now) =>
            leaseCall(
              gem,
              gemJobs(),
              'gem',
              { op: 'renew', kind: lease.kind, lease } as never,
              machine,
              now,
            ) as boolean,
          complete: (lease, result, ranAt) => {
            leaseCall(
              gem,
              gemJobs(),
              'gem',
              { op: 'complete', kind: lease.kind, lease, result, ranAt } as never,
              machine,
              clock.now,
            )
          },
          release: () => {},
          get: (kind) => gem.get(kind),
        }),
        act: async () => {
          ran.push(machine)
          return { state: 'ok', meaning: 'fine' }
        },
        postRows: async () => {},
        now: () => clock.now,
        log: () => {},
      })
    const onWs = runnerOn('ws', ws)
    const onGem = runnerOn('gem', gem)
    onGem.start()
    clock.now = new Date(2026, 10, 7, 19, 0, 1).getTime()
    await onGem.tick()
    await onGem.idle()
    // The other machine waits one lease for the home host, so nobody has run it yet.
    expect(ran).toEqual([])
    await onWs.tick()
    await onWs.idle()
    expect(ran).toEqual(['ws'])
    // The home host is gone for the evening's retries: the day's slot is spent, not run again.
    clock.now += 3_600_000
    await onGem.tick()
    await onGem.idle()
    expect(ran).toEqual(['ws'])
    expect(gem.get('school-check')).toMatchObject({ lastMachine: 'ws', lastState: 'ok' })
    // If the home host is down at the slot, the other one takes it after the lease.
    clock.now = new Date(2026, 10, 8, 19, 0, 1).getTime()
    await onGem.tick()
    await onGem.idle()
    expect(ran).toEqual(['ws'])
    clock.now += 301_000
    await onGem.tick()
    await onGem.idle()
    expect(ran).toEqual(['ws', 'gem'])
    expect(gem.get('school-check')?.lastMachine).toBe('gem')
    // Removing it from ws removes it from gem too.
    // Its output is kept on gem, which holds it: log asks gem.
    expect(await run('log', 'school-check')).toBe(0)
    expect(lines.at(-1)).toBe('last output of school-check on gem')
    expect(await run('remove', 'school-check')).toBe(0)
    expect(gem.routines()).toEqual([])
  })

  it('reads --at in the zone of the pair, not the clock of the lease host', () => {
    const zoned = { ...EITHER, tz: 'America/New_York' }
    const routine = newRoutine(
      {
        kind: 'school-check',
        project: 'school-check',
        what: 'W',
        at: '16:30',
        hosts: 'either',
        command: ['/bin/true'],
      },
      'ws',
      new Set(),
      0,
      zoned,
    )
    expect(routine.tz).toBe('America/New_York')
    const store = new JobStore(':memory:')
    store.addRoutine(routine)
    const file = join(scratch(), 'jobs.json')
    writeFileSync(file, JSON.stringify({ either: zoned, jobs: [] }))
    expect(readEither(file)).toEqual(zoned)
    const [job] = loadJobs(file, store)
    // 11:00 UTC on 8 Nov is 06:00 EST: the next 16:30 is 21:30 UTC, whatever zone the process is in.
    expect(nextRun(job as JobDef, Date.UTC(2026, 10, 8, 11, 0))).toBe(Date.UTC(2026, 10, 8, 21, 30))
    expect(store.routines()[0]?.tz).toBe('America/New_York')
    // A routine stored before zones existed gets the pair's zone too.
    store.addRoutine({ ...routine, kind: 'older', tz: undefined })
    const older = loadJobs(file, store).find((entry) => entry.kind === 'older')
    expect(older?.tz).toBe('America/New_York')
  })

  it('reads a weekly routine in the pair zone on both machines', () => {
    const zoned = { ...EITHER, tz: 'America/New_York' }
    const routine = newRoutine(
      {
        kind: 'w',
        project: 'p',
        what: 'W',
        at: '06:30',
        on: 'mon',
        hosts: 'either',
        command: ['/bin/true'],
      },
      'ws',
      new Set(),
      0,
      zoned,
    )
    expect(routine).toMatchObject({ tz: 'America/New_York', on: 'mon' })
    // Sent to the other machine as data, it keeps its day.
    const other = new JobStore(':memory:')
    other.addRoutine(JSON.parse(JSON.stringify(routine)))
    expect(other.routines()[0]).toMatchObject({ on: 'mon', at: '06:30' })
  })

  it('needs the either entry, and refuses --host with it', () => {
    const base = { kind: 'k', project: 'p', what: 'W', at: '19:00', command: ['/bin/true'] }
    expect(() => newRoutine({ ...base, hosts: 'either' }, 'ws', new Set(), 0, null)).toThrow(
      "'either'",
    )
    expect(() =>
      newRoutine({ ...base, hosts: 'either', host: 'ws' }, 'ws', new Set(), 0, EITHER),
    ).toThrow('not both')
    expect(() => newRoutine({ ...base, hosts: 'both' }, 'ws', new Set(), 0, EITHER)).toThrow(
      '--hosts',
    )
    expect(() => newRoutine({ ...base, hosts: 'either' }, 'other', new Set(), 0, EITHER)).toThrow(
      'run this on ws',
    )
  })
})

describe('routines log for a job the other machine holds the lease for', () => {
  const job: JobDef = {
    kind: 'note-reminders',
    what: 'Note reminders',
    project: 'aico',
    home: 'ws',
    lease_host: 'gem',
    workers: ['ws', 'gem'],
    every_min: 5,
    lease_s: 60,
    run: { command: ['true'] },
  }
  const setup = (opts: {
    ranOn: string | null
    holderUp: boolean
    peerLog: string | null | Error
  }) => {
    const dir = scratch()
    mkdirSync(join(dir, 'job-runs'))
    const lines: string[] = []
    const errors: string[] = []
    const asked: string[] = []
    const run = () =>
      routinesCommand(
        ['log', job.kind],
        {
          jobs: [job],
          store: new JobStore(':memory:'),
          machine: 'ws',
          env: {},
          dataDir: dir,
          peer: (name) => {
            asked.push(name)
            return {
              register: async () => {},
              unregister: async () => true,
              get: async () => {
                if (!opts.holderUp) throw new Error('connect ECONNREFUSED')
                return { lastMachine: opts.ranOn } as never
              },
              log: async () => {
                if (opts.peerLog instanceof Error) throw opts.peerLog
                return opts.peerLog
              },
            }
          },
          postRows: async () => {},
          removeRow: async () => {},
        },
        (l) => lines.push(l),
        (l) => errors.push(l),
      )
    const keep = (text: string) =>
      writeFileSync(join(dir, 'job-runs', `${job.kind}.last.log`), text)
    return { run, keep, lines, errors, asked }
  }

  it('reads the file here when this machine ran it last, without asking the lease holder for it', async () => {
    const t = setup({ ranOn: 'ws', holderUp: true, peerLog: 'wrong' })
    t.keep('sent 2 reminders\n')
    expect(await t.run()).toBe(0)
    expect(t.lines).toEqual(['sent 2 reminders'])
  })

  it('asks the machine that ran it, not the lease holder', async () => {
    const t = setup({ ranOn: 'other', holderUp: true, peerLog: 'output on other' })
    expect(await t.run()).toBe(0)
    expect(t.lines).toEqual(['output on other'])
    expect(t.asked.at(-1)).toBe('other')
  })

  it('still shows the local file when the holder or the machine that ran it does not answer', async () => {
    const down = setup({ ranOn: null, holderUp: false, peerLog: new Error('refused') })
    down.keep('kept here\n')
    expect(await down.run()).toBe(0)
    expect(down.lines).toEqual(['kept here'])
    const away = setup({ ranOn: 'other', holderUp: true, peerLog: new Error('refused') })
    away.keep('kept here\n')
    expect(await away.run()).toBe(0)
    expect(away.lines.join('\n')).toContain('kept here')
    expect(away.lines.join('\n')).toContain('other ran it last and is not reachable')
  })

  it('fails with the unreachable machine when nothing is kept here', async () => {
    const t = setup({ ranOn: 'other', holderUp: true, peerLog: new Error('refused') })
    expect(await t.run()).toBe(1)
    expect(t.errors.join('')).toContain('other is not reachable')
  })
})

describe('editing a registered routine', () => {
  it('updates only the label and republishes the same failure and due time', async () => {
    const h = harness()
    const kind = 'school-check'
    expect(await h.run('add', ...ADD, '--every', '15', '--command', 'true')).toBe(0)
    const now = h.clock.now
    h.store.ensure(kind, now)
    const lease = h.store.claim(kind, { holder: 'w', machine: 'ws' }, now, 1000)
    if (!lease) throw new Error('no lease')
    const due = now + 42_000
    h.store.complete(lease, { state: 'failed', meaning: 'Missing receipt', runId: 'r1' }, now, due)
    const before = h.store.getRoutine(kind)
    const state = h.store.get(kind)
    const what = 'Verify the latest scheduled backup'
    expect(await h.run('edit', kind, '--what', what)).toBe(0)
    expect(h.store.getRoutine(kind)).toEqual({ ...before, what })
    expect(h.store.get(kind)).toEqual(state)
    expect(h.removed).toEqual([])
    expect(h.rows).toEqual([
      [
        expect.objectContaining({
          id: 'jobs/school-check',
          what,
          state: 'failed',
          meaning: 'Missing receipt',
          next_run: new Date(due).toISOString(),
          run_id: 'r1',
        }),
      ],
    ])
  })

  it('rejects invalid labels, mixed edits and partial edits of shared registrations', async () => {
    const h = harness()
    expect(await h.run('add', ...ADD, '--every', '15', '--command', 'true')).toBe(0)
    const kind = 'school-check'
    const before = h.store.getRoutine(kind)
    if (!before) throw new Error('no registration')
    for (const label of ['  ', 'x'.repeat(121)])
      expect(await h.run('edit', kind, '--what', label)).toBe(2)
    expect(await h.run('edit', kind, '--what', 'New', '--every', '1')).toBe(2)
    expect(await h.run('edit', 'export', '--what', 'New')).toBe(2)
    expect(h.store.getRoutine(kind)).toEqual(before)
    const shared = { ...before, workers: ['ws', 'gem'], lease_host: 'gem' }
    h.store.addRoutine(shared)
    expect(await h.run('edit', kind, '--what', 'New')).toBe(2)
    expect(h.store.getRoutine(kind)).toEqual(shared)
    expect(h.rows).toEqual([])
  })

  it('updates timed and interval schedules and rejects invalid combinations', () => {
    const timed = newRoutine(
      {
        kind: 'school-check',
        project: 'school',
        what: 'Check',
        at: '19:00',
        command: ['/bin/true'],
      },
      'ws',
      new Set(),
      100,
    )
    const weekly = updateRoutineSchedule(timed, { at: '07:30', on: 'mon', tz: 'UTC' })
    expect(weekly).toMatchObject({ at: '07:30', on: 'mon', tz: 'UTC' })
    expect(weekly.every_min).toBeUndefined()

    const dailyAgain = updateRoutineSchedule(weekly, { on: null })
    expect(dailyAgain.at).toBe('07:30')
    expect(dailyAgain.on).toBeUndefined()
    expect(dailyAgain.tz).toBe('UTC')

    const interval = updateRoutineSchedule(weekly, { every_min: 15 })
    expect(interval.every_min).toBe(15)
    expect(interval.at).toBeUndefined()
    expect(interval.on).toBeUndefined()
    expect(interval.tz).toBeUndefined()

    const backToTimed = updateRoutineSchedule(interval, { at: '06:00', tz: 'America/New_York' })
    expect(backToTimed).toMatchObject({ at: '06:00', tz: 'America/New_York' })
    expect(backToTimed.every_min).toBeUndefined()

    expect(() => updateRoutineSchedule(timed, {})).toThrow('schedule change')
    expect(() => updateRoutineSchedule(timed, { at: '08:00', every_min: 10 })).toThrow(
      'exactly one',
    )
    expect(() => updateRoutineSchedule(timed, { every_min: 10, on: 'mon' })).toThrow(
      'only apply with --at',
    )
    expect(() => updateRoutineSchedule(interval, { on: 'mon' })).toThrow('need --at')
    expect(() => updateRoutineSchedule(timed, { at: '25:99' })).toThrow('.at')
    expect(() => updateRoutineSchedule(timed, { tz: 'Mars/Olympus' })).toThrow('.tz')
  })

  it('edits registered routines via CLI, reschedules idle jobs, and refuses built-in and systemd timers', async () => {
    const h = harness()
    expect(await h.run('add', ...ADD, '--at', '19:00', '--command', 'true')).toBe(0)
    h.store.ensure('school-check', h.clock.now + 10_000_000)

    expect(parseEdit(['school-check', '--at', '08:15', '--on', 'mon', '--tz', 'UTC'])).toEqual({
      kind: 'school-check',
      patch: { at: '08:15', on: 'mon', tz: 'UTC' },
    })

    expect(await h.run('edit', 'school-check', '--at', '08:15', '--on', 'mon', '--tz', 'UTC')).toBe(
      0,
    )
    expect(h.store.getRoutine('school-check')).toMatchObject({
      at: '08:15',
      on: 'mon',
      tz: 'UTC',
    })
    expect(h.lines.at(-1)).toContain('every Monday at 08:15')

    // Clearing the day rule via --no-on switches back to daily and updates next_run.
    const beforeNext = h.store.get('school-check')?.nextRun
    expect(await h.run('edit', 'school-check', '--no-on')).toBe(0)
    expect(h.store.getRoutine('school-check')?.on).toBeUndefined()
    expect(h.store.get('school-check')?.nextRun).not.toBe(beforeNext)

    // Switching to interval drops at/on/tz.
    expect(await h.run('edit', 'school-check', '--every', '20')).toBe(0)
    expect(h.store.getRoutine('school-check')).toMatchObject({ every_min: 20 })
    expect(h.store.getRoutine('school-check')?.at).toBeUndefined()

    // Built-in job and unknown kind are refused with exit 2.
    expect(await h.run('edit', 'export', '--at', '04:00')).toBe(2)
    expect(h.errors.at(-1)).toContain('is built in')
    expect(await h.run('edit', 'nope', '--every', '5')).toBe(2)
    expect(h.errors.at(-1)).toContain("no routine 'nope'")

    // Systemd timer is refused as read-only.
    const errLines: string[] = []
    const timerCode = await routinesCommand(
      ['edit', 'host-steward-heartbeat@aico', '--every', '10'],
      {
        jobs: loadJobs(h.file, h.store),
        store: h.store,
        machine: 'ws',
        env: {},
        dataDir: h.dir,
        timers: {
          hosts: { aico: { tz: 'UTC' } },
          timers: [
            {
              unit: 'host-steward-heartbeat.timer',
              host: 'aico',
              scope: 'system',
              project: 'aico',
              what: 'Heartbeat',
              schedule: 'every 5 minutes',
            },
          ],
        },
        postRows: async () => {},
        removeRow: async () => {},
      },
      () => {},
      (l) => errLines.push(l),
    )
    expect(timerCode).toBe(2)
    expect(errLines.join('')).toContain('is a systemd timer')
  })

  it('syncs routine schedule edits to peer workers and rolls back on peer failure', async () => {
    const dir = scratch()
    const store = new JobStore(':memory:')
    const peerStore = new JobStore(':memory:')
    const file = jobsFile(dir)
    const either = { home: 'ws', lease_host: 'gem', workers: ['ws', 'gem'], tz: 'UTC' }
    const existing = newRoutine(
      {
        kind: 'school-check',
        project: 'school',
        what: 'Check',
        at: '19:00',
        hosts: 'either',
        command: ['/bin/true'],
      },
      'ws',
      new Set(),
      100,
      either,
    )
    store.addRoutine(existing)
    peerStore.addRoutine(existing)
    peerStore.ensure('school-check', 9_999_999_999_999)

    let failPeer = false
    const code = await routinesCommand(
      ['edit', 'school-check', '--every', '30'],
      {
        jobs: loadJobs(file, store),
        store,
        machine: 'ws',
        env: {},
        dataDir: dir,
        either,
        peer: () => ({
          register: async (routine) => {
            if (failPeer) throw new Error('peer down')
            leaseCall(
              peerStore,
              loadJobs(file, peerStore),
              'gem',
              {
                op: 'register',
                kind: routine.kind,
                routine,
              },
              'ws',
              1_000_000,
            )
          },
          unregister: async () => true,
          log: async () => null,
          get: async (kind) => peerStore.get(kind),
        }),
        postRows: async () => {},
        removeRow: async () => {},
        now: () => 1_000_000,
      },
      () => {},
      () => {},
    )
    expect(code).toBe(0)
    expect(peerStore.getRoutine('school-check')?.every_min).toBe(30)
    expect(peerStore.get('school-check')?.nextRun).toBe(1_000_000 + 30 * 60_000)

    failPeer = true
    const failedCode = await routinesCommand(
      ['edit', 'school-check', '--every', '45'],
      {
        jobs: loadJobs(file, store),
        store,
        machine: 'ws',
        env: {},
        dataDir: dir,
        either,
        peer: () => ({
          register: async () => {
            throw new Error('peer down')
          },
          unregister: async () => true,
          log: async () => null,
        }),
        postRows: async () => {},
        removeRow: async () => {},
      },
      () => {},
      () => {},
    )
    expect(failedCode).toBe(1)
    expect(store.getRoutine('school-check')?.every_min).toBe(30)
  })
})
