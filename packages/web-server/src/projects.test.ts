import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Guest, GuestTask } from '@aico/fleet/power'
import { parseRow, type ShownRow, StatusStore } from '@aico/status'
import { openTasksDb, type Place, Registry } from '@aico/tasks'
import { describe, expect, it, vi } from 'vitest'
import type { Ask } from './asks'
import { WebStore } from './db'
import { Router } from './http'
import { type GuestSource, Places } from './places'
import {
  groupDays,
  type OverviewRow,
  ProjectsService,
  parseLog,
  problemKind,
  problemsOf,
  readmeIntro,
  registerProjectRoutes,
  sortOverview,
  stripTrailers,
  timeline,
} from './projects'
import { type RequestUser, UserDirectory } from './users'

const T0 = Date.parse('2026-11-06T12:00:00Z')

const overviewRow = (fields: Partial<OverviewRow>): OverviewRow => ({
  id: 'p',
  name: 'P',
  archived: false,
  top: null,
  waiting: null,
  runState: null,
  problems: [],
  agents: 0,
  lastActivity: null,
  billingEnabled: false,
  mergeMode: 'changes',
  ...fields,
})

describe('sortOverview', () => {
  it('sorts by name whatever is waiting, broken or recent, archived last', () => {
    const sorted = sortOverview([
      overviewRow({ id: 'old', name: 'B', lastActivity: '2026-11-01T00:00:00Z' }),
      overviewRow({ id: 'new', name: 'E', lastActivity: '2026-11-06T00:00:00Z' }),
      overviewRow({
        id: 'warn',
        name: 'C',
        problems: [{ kind: 'quiet', count: 30, worst: 'unknown' }],
      }),
      overviewRow({
        id: 'failed',
        name: 'D',
        problems: [{ kind: 'fail', count: 1, worst: 'failed' }],
      }),
      overviewRow({ id: 'waiting', name: 'A', waiting: { askId: 'a', title: 'Q' } }),
      overviewRow({ id: 'gone', name: 'A0', archived: true, waiting: { askId: 'b', title: 'Q' } }),
    ])
    expect(sorted.map((row) => row.id)).toEqual(['waiting', 'old', 'warn', 'failed', 'new', 'gone'])
  })

  it('keeps a project in place when it gains a waiting session', () => {
    const rows = [overviewRow({ id: 'a', name: 'Aico' }), overviewRow({ id: 'n', name: 'Neri' })]
    const after = rows.map((row) =>
      row.id === 'n' ? { ...row, waiting: { askId: 'x', title: 'Q' } } : row,
    )
    expect(sortOverview(after).map((row) => row.id)).toEqual(['a', 'n'])
  })
})

const shown = (fields: Record<string, unknown>, state = 'failed', why?: string): ShownRow =>
  ({
    ...parseRow({
      kind: 'job',
      machine: 'm',
      state: 'ok',
      meaning: 'Fine.',
      id: 'x',
      what: 'X',
      ...fields,
    }),
    shown: state,
    updated_at: '',
    shown_since: null,
    ...(why ? { unknown_why: why } : {}),
  }) as ShownRow

describe('problems', () => {
  it('groups counted rows of the project by badge and leaves quiet ones out', () => {
    const rows = [
      shown({ id: 'b/1', what: 'Backup', kind: 'backup', project: 'p' }),
      shown({ id: 'jobs/github-publish', what: 'Publish', project: 'p' }),
      shown({ id: 'c/1', what: 'Check', project: 'p' }, 'warn'),
      shown({ id: 'c/2', what: 'Check 2', project: 'p' }),
      shown({ id: 'q/1', what: 'Quiet', project: 'p' }, 'unknown', 'missing'),
      shown({ id: 'q/2', what: 'Waiting', project: 'p' }, 'unknown', 'back'),
      shown({ id: 'o/1', what: 'Other', project: 'other' }),
    ]
    expect(problemsOf(rows, 'p').map(({ kind, count, worst }) => ({ kind, count, worst }))).toEqual(
      [
        { kind: 'fail', count: 1, worst: 'failed' },
        { kind: 'publish', count: 1, worst: 'failed' },
        { kind: 'backup', count: 1, worst: 'failed' },
        { kind: 'quiet', count: 1, worst: 'unknown' },
        { kind: 'warn', count: 1, worst: 'warn' },
      ],
    )
    expect(problemKind({ kind: 'job', id: 'publish:x', shown: 'failed' })).toBe('publish')
    // Failed means Status's failed state; warnings are counted apart.
    expect(problemKind({ kind: 'check', id: 'c', shown: 'warn' })).toBe('warn')
    expect(problemKind({ kind: 'job', id: 'j', shown: 'failed' })).toBe('fail')
  })
})

describe('timeline', () => {
  const log = (n: number, from = 0) =>
    Array.from({ length: n }, (_, i) => {
      const at = Math.floor(T0 / 1000) - (from + i) * 7200
      return `${String(from + i).padStart(40, 'a')}\x1f${at}\x1fCommit ${from + i}`
    }).join('\n')

  it('parses commits, versions and groups them by day', () => {
    const commits = parseLog(`${'a'.repeat(40)}\x1f${T0 / 1000}\x1fRelease 1.8.107 (hub only)`)
    expect(commits[0]).toMatchObject({ release: '1.8.107', subject: 'Release 1.8.107 (hub only)' })
    const days = groupDays(parseLog(log(5)))
    expect(days.flatMap((day) => day.commits)).toHaveLength(5)
    expect(days[0]?.date).toMatch(/^\d{4}-\d{2}-\d{2}$/)
  })

  it('never shows git trailers as changes', async () => {
    const trailer = 'Co-Authored-By: Claude Sonnet 5.5 <noreply@anthropic.com>'
    // What `git log --format=%s` prints: a message folded to one line per paragraph.
    expect(stripTrailers(trailer)).toBe('')
    expect(stripTrailers(`Fix the Rail width ${trailer}`)).toBe('Fix the Rail width')
    expect(stripTrailers(`Fix it Signed-off-by: A B <a@b.c> Co-Authored-By: C D <c@d.e>`)).toBe(
      'Fix it',
    )
    expect(stripTrailers('Fix co-authored work in the roadmap')).toBe(
      'Fix co-authored work in the roadmap',
    )
    const line = (sha: string, at: number, subject: string) =>
      `${sha.padStart(40, 'a')}\x1f${at}\x1f${subject}`
    const t = Math.floor(T0 / 1000)
    const git = async () =>
      [
        line('1', t, 'Pages keep the session the owner had open'),
        line('2', t - 60, trailer),
        line('3', t - 120, `Quota glance reads used up ${trailer}`),
        line('4', t - 180, 'Older change'),
      ].join('\n')
    const page = await timeline(git, '/r', undefined, 3)
    const shown = page.days.flatMap((day) => day.commits.map((c) => c.subject))
    expect(shown).toEqual([
      'Pages keep the session the owner had open',
      'Quota glance reads used up',
    ])
    // The hidden commit still counts as a row of the page: more follows, and `next` is the last row.
    expect(page.end).toBe(false)
    expect(page.next).toBe(line('3', 0, '').split('\x1f')[0])
  })

  it('pages: one more than the limit means more, fewer means the end', async () => {
    const git = async (_root: string, args: string[]) =>
      args[0] === 'log' ? log(Number(args[2])) : ''
    const page = await timeline(git, '/r', undefined, 3)
    expect(page.end).toBe(false)
    expect(page.days.flatMap((d) => d.commits)).toHaveLength(3)
    const last = async (_r: string, args: string[]) => (args[0] === 'log' ? log(2) : '')
    expect((await timeline(last, '/r', undefined, 3)).end).toBe(true)
  })

  it('treats a missing checkout as unavailable and a bad cursor as an error', async () => {
    const broken = async () => {
      throw new Error('fatal: not a git repository')
    }
    expect(await timeline(broken, '/nope', undefined, 5)).toEqual({
      days: [],
      end: true,
      available: false,
    })
    await expect(timeline(broken, '/r', 'abcdef1', 5)).rejects.toMatchObject({ status: 422 })
  })
})

describe('readmeIntro', () => {
  it('takes the first prose paragraph', () => {
    const dir = mkdtempSync(join(tmpdir(), 'readme-'))
    expect(readmeIntro(dir)).toBeNull()
    writeFileSync(
      join(dir, 'README.md'),
      '# Title\n\n[![ci](x)](y)\n\nIt does the thing\nacross two lines.\n\n## More\n',
    )
    expect(readmeIntro(dir)).toBe('It does the thing across two lines.')
  })
})

// -- Power --------------------------------------------------------------------------------

const CT: Place = {
  kind: 'ct',
  id: 191,
  label: 'CT 191',
  power: true,
  intent: 'on-demand',
  machine: 'jobinator',
}

function guests(initial: Partial<Guest> = {}) {
  const list: Guest[] = [
    {
      vmid: 191,
      type: 'lxc',
      node: 'gem',
      name: 'jobinator',
      status: 'running',
      uptime: 5000,
      maxmem: 0,
      maxcpu: 0,
      template: false,
      ...initial,
    },
    {
      vmid: 180,
      type: 'qemu',
      node: 'gem',
      name: 'apps',
      status: 'stopped',
      uptime: 0,
      maxmem: 0,
      maxcpu: 0,
      template: false,
    },
  ]
  const calls: string[] = []
  const source: GuestSource & {
    fail?: boolean
    down?: boolean
    outcome: GuestTask
    tasks: string[]
  } = {
    outcome: { state: 'running' } as GuestTask,
    tasks: [],
    async list() {
      if (source.down) throw new Error('ssh: connect timed out')
      return list
    },
    async act(guest, action) {
      if (source.fail) throw new Error('boom')
      calls.push(`${guest.vmid}:${action}`)
      return `UPID:gem:${calls.length}`
    },
    async task(_guest, task) {
      source.tasks.push(task)
      return source.outcome
    },
    async setOnboot() {},
  }
  return { list, calls, source }
}

function places(source: GuestSource | null, clock = { now: T0 }, place: Place = CT) {
  const status = new StatusStore(':memory:', () => clock.now)
  const p = new Places({
    guests: source,
    status,
    declared: () => [place],
    machine: 'davion-sidarli',
    pollMs: 30_000,
    busyMs: 600_000,
    now: () => clock.now,
  })
  return { p, status, clock }
}

const ALWAYS: Place = { ...CT, intent: 'always' }

describe('Places power', () => {
  it('maps the buttons to start, a clean shutdown and a clean reboot; never a hard stop', async () => {
    const g = guests()
    const { p } = places(g.source)
    await p.power(CT, 'restart')
    expect(g.calls).toEqual(['191:reboot'])
    await expect(p.power(CT, 'shutdown')).rejects.toMatchObject({ status: 409 })
    expect(g.calls.every((call) => !call.endsWith(':stop'))).toBe(true)
  })

  it('marks an on-demand place stopped before a shutdown, reads stopped, and start clears the stop', async () => {
    const g = guests()
    const { p, status } = places(g.source)
    await p.refresh()
    const view = await p.power(CT, 'shutdown')
    expect(g.calls).toEqual(['191:shutdown'])
    expect(view.busy).toBe('shutdown')
    expect(status.intents()[0]).toMatchObject({ machine: 'jobinator', stoppedAt: T0 })
    g.list[0]!.status = 'stopped'
    g.list[0]!.uptime = 0
    await p.refresh()
    await p.refresh()
    expect(p.view(CT)).toMatchObject({ state: 'stopped', busy: null })
    await p.power(CT, 'start')
    expect(g.calls).toEqual(['191:shutdown', '191:start'])
    expect(p.view(CT).state).toBe('starting')
    expect(status.intents()[0]).toMatchObject({ stoppedAt: null })
  })

  it('clears the busy state when Proxmox ends the shutdown in an error, says why, and lets the owner force it off', async () => {
    const g = guests()
    const { p, status } = places(g.source, { now: T0 }, ALWAYS)
    await p.refresh()
    await p.power(ALWAYS, 'shutdown')
    expect(p.view(ALWAYS)).toMatchObject({ busy: 'shutdown', failed: null })
    // Still running and the task still going: waiting is right.
    await p.refresh()
    expect(p.view(ALWAYS)).toMatchObject({ busy: 'shutdown', failed: null })
    expect(status.intents()[0]).toMatchObject({ stoppedAt: T0 })
    g.source.outcome = { state: 'failed', reason: 'VM quit/powerdown failed - got timeout' }
    await p.refresh()
    expect(p.view(ALWAYS)).toMatchObject({
      state: 'running',
      busy: null,
      failed: { action: 'shutdown', reason: 'VM quit/powerdown failed - got timeout' },
    })
    // The owner-stopped mark is put back: the guest is still up.
    expect(status.intents()[0]).toMatchObject({ stoppedAt: null })
    // Retrying is not blocked; a new action clears the failure.
    g.source.outcome = { state: 'running' }
    await p.power(ALWAYS, 'restart')
    expect(p.view(ALWAYS)).toMatchObject({ busy: 'restart', failed: null })
    g.source.outcome = { state: 'failed', reason: 'got timeout' }
    await p.refresh() // joins the read the action started
    await p.refresh()
    expect(p.view(ALWAYS)).toMatchObject({ busy: null, failed: { action: 'restart' } })
    // Force off is a hard stop, shown as a shutdown while it runs.
    g.source.outcome = { state: 'running' }
    expect((await p.power(ALWAYS, 'stop')).busy).toBe('shutdown')
    expect(g.calls.at(-1)).toBe('191:stop')
    g.list[0]!.status = 'stopped'
    g.list[0]!.uptime = 0
    await p.refresh()
    await p.refresh()
    expect(p.view(ALWAYS)).toMatchObject({ busy: null, failed: null })
  })

  it('reads an always-on place that is off as down, and a stopped one the owner shut as stopped', async () => {
    const g = guests({ status: 'stopped', uptime: 0 })
    const { p, status } = places(g.source, { now: T0 }, ALWAYS)
    await p.refresh()
    expect(p.view(ALWAYS).state).toBe('down')
    status.markStopped('jobinator', T0)
    expect(p.view(ALWAYS).state).toBe('stopped')
  })

  it('does not hold the marks when Proxmox refuses', async () => {
    const g = guests()
    g.source.fail = true
    const { p, status } = places(g.source)
    await expect(p.power(CT, 'shutdown')).rejects.toMatchObject({ status: 502 })
    expect(status.intents()[0]).toMatchObject({ stoppedAt: null })
  })

  it('refuses places the page does not power, restart of a stopped guest, and a busy guest', async () => {
    const g = guests({ status: 'stopped', uptime: 0 })
    const { p } = places(g.source)
    await expect(p.power({ ...CT, power: false }, 'start')).rejects.toMatchObject({ status: 422 })
    await expect(p.power({ ...CT, kind: 'vm' }, 'start')).rejects.toMatchObject({ status: 409 })
    await expect(
      p.power({ kind: 'host', label: 'Workstation', power: false, intent: 'always' }, 'shutdown'),
    ).rejects.toMatchObject({ status: 422 })
    await expect(p.power(CT, 'restart')).rejects.toMatchObject({ status: 409 })
    await p.power(CT, 'start')
    await expect(p.power(CT, 'start')).rejects.toMatchObject({ status: 409 })
  })

  it('shutting down a stopped guest only records the owner meant it', async () => {
    const g = guests({ status: 'stopped', uptime: 0 })
    const { p, status } = places(g.source, { now: T0 }, ALWAYS)
    expect(p.view(ALWAYS).state).toBe('unknown') // not read yet
    await p.refresh()
    expect(p.view(ALWAYS).state).toBe('down')
    await p.power(ALWAYS, 'shutdown')
    expect(g.calls).toEqual([])
    expect(status.expectedOff().has('jobinator')).toBe(true)
    expect(p.view(ALWAYS).state).toBe('stopped')
  })

  it('is unknown with the last good time when Proxmox does not answer', async () => {
    const g = guests()
    const clock = { now: T0 }
    const { p } = places(g.source, clock)
    await p.refresh()
    expect(p.view(CT)).toMatchObject({ state: 'running', asOf: new Date(T0).toISOString() })
    g.source.down = true
    clock.now = T0 + 60_000
    await p.refresh()
    const view = p.view(CT)
    expect(view.state).toBe('unknown')
    expect(view.asOf).toBe(new Date(T0).toISOString())
    await expect(p.power(CT, 'shutdown')).rejects.toMatchObject({ status: 503 })
  })

  it('derives expectations from observed power with no marks, and keeps them when Proxmox is unreachable', async () => {
    const g = guests({ status: 'stopped', uptime: 0 })
    const clock = { now: T0 }
    const { p, status } = places(g.source, clock)
    status.upsert([
      parseRow({
        id: 'jobinator/machine',
        what: 'jobinator',
        kind: 'machine',
        machine: 'jobinator',
        state: 'ok',
        meaning: 'Fine.',
        next_run: new Date(T0 - 3_600_000).toISOString(),
      }),
    ])
    clock.now = T0 + 3_600_000
    await p.refresh()
    // Stopped outside the page: off, not late, no marks.
    expect(status.intents()[0]).toMatchObject({ stoppedAt: null, power: 'off' })
    expect(status.read().rows[0]?.shown).toBe('off')
    expect(p.view(CT).state).toBe('stopped')
    // Started outside the page: expected on, and quiet while it boots.
    g.list[0]!.status = 'running'
    g.list[0]!.uptime = 60
    clock.now += 60_000
    await p.refresh()
    expect(status.isExpectedOff('jobinator')).toBe(false)
    expect(status.read().rows[0]?.shown).toBe('unknown')
    // On and still silent once that has passed: late.
    g.list[0]!.uptime = 960
    clock.now += 900_000
    await p.refresh()
    expect(status.read().rows[0]?.shown).toBe('late')
    // Proxmox unreachable: the last reading stays, as of its own time.
    const seenAt = clock.now
    g.source.down = true
    clock.now += 600_000
    await p.refresh()
    expect(status.intents()[0]).toMatchObject({ power: 'on', powerAt: seenAt })
    expect(status.isExpectedOff('jobinator')).toBe(false)
  })

  it('does not flip a stopped on-demand place to late when Proxmox cannot be reached', async () => {
    const g = guests({ status: 'stopped', uptime: 0 })
    const clock = { now: T0 }
    const { p, status } = places(g.source, clock)
    await p.refresh()
    g.source.down = true
    clock.now += 600_000
    await p.refresh()
    expect(status.intents()[0]).toMatchObject({ power: 'off', powerAt: T0 })
    expect(status.isExpectedOff('jobinator')).toBe(true)
  })

  it('ends a machine with no report of its own once it is running again', async () => {
    const g = guests()
    const clock = { now: T0 }
    const { p, status } = places(g.source, clock, ALWAYS)
    await p.refresh()
    status.markStopped('jobinator', T0 - 3_600_000)
    g.list[0]!.uptime = 60
    await p.refresh()
    expect(status.intents()[0]?.stoppedAt).toBeNull()
  })
})

// -- The service ----------------------------------------------------------------------------

describe('ProjectsService', () => {
  it('lets terminal I/O run between Git launches without waiting for earlier reads to finish', async () => {
    const registry = new Registry(openTasksDb(':memory:'))
    for (const id of ['one', 'two', 'three']) {
      registry.register({ id, root: join(tmpdir(), 'activity-test', id), name: id })
    }
    const { p, status } = places(guests().source)
    const starts: number[] = []
    let turns = 0
    let finish = () => {}
    const first = new Promise<void>((resolve) => {
      finish = resolve
    })
    const service = new ProjectsService({
      registry,
      status,
      places: p,
      tether: { listSessions: async () => [] },
      asks: { list: async () => [] },
      git: async () => {
        starts.push(turns)
        setImmediate(() => {
          turns++
        })
        if (starts.length === 1) await first
        return String(T0 / 1000)
      },
      activityMs: 1000,
      now: () => T0,
    })
    const results = Promise.all([service.overview(), service.overview()])
    try {
      await vi.waitFor(() => expect(starts).toHaveLength(3))
      expect(starts).toEqual([0, 1, 2])
    } finally {
      finish()
      await results
      status.close()
    }
    for (const rows of await results) {
      expect(rows).toHaveLength(3)
      expect(rows.every((r) => r.lastActivity === new Date(T0).toISOString())).toBe(true)
    }
  })

  it('builds the overview from roadmap, status, sessions, asks and places', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'proj-'))
    writeFileSync(join(dir, 'ROADMAP.md'), '# One\nIt is one.\n## Now\n- Ship it (plan: a.md)\n')
    const registry = new Registry(openTasksDb(':memory:'))
    registry.register({ id: 'one', root: dir, name: 'One' })
    registry.register({ id: 'two', root: join(dir, 'missing'), name: 'Two' })
    registry.setRuntime('one', [CT])
    const g = guests()
    const { p, status } = places(g.source)
    await p.refresh()
    status.upsert([
      parseRow({
        id: 'm/machine',
        what: 'm',
        kind: 'machine',
        machine: 'm',
        state: 'ok',
        meaning: 'Fine.',
        next_run: new Date(T0 + 3_600_000).toISOString(),
      }),
      parseRow({
        id: 'b/1',
        what: 'Backup',
        kind: 'backup',
        machine: 'm',
        state: 'failed',
        meaning: 'Late.',
        project: 'one',
      }),
    ])
    const ask = {
      id: 'abcdefabcdef',
      session: 's1',
      requester: null,
      question: 'Which way?',
      blocking: true,
      state: 'open',
      createdAt: 1,
    } as Ask
    const service = new ProjectsService({
      registry,
      status,
      tether: {
        listSessions: async () =>
          [
            {
              id: 's1',
              projectId: 'one',
              tool: 'claude-code',
              status: 'running',
              state: 'blocked',
              label: 'S1',
              name: null,
            },
            {
              id: 's2',
              projectId: 'one',
              tool: 'shell',
              status: 'running',
              label: 'S2',
              name: null,
            },
            {
              id: 's3',
              projectId: 'one',
              tool: 'codex',
              status: 'running',
              state: 'working',
              label: 'S3',
              name: null,
            },
          ] as never,
      },
      asks: { list: async () => [ask] },
      places: p,
      git: async () => '',
      activityMs: 1000,
    })
    const overview = await service.overview()
    expect(overview.map((row) => row.id)).toEqual(['one', 'two'])
    expect(overview[0]).toMatchObject({
      top: 'Ship it',
      runState: 'running',
      agents: 2,
      waiting: { askId: 'abcdefabcdef', title: 'Which way?' },
      problems: [{ kind: 'backup', count: 1, worst: 'failed' }],
    })
    expect(overview[1]).toMatchObject({ top: null, runState: null, agents: 0 })
    const detail = await service.detail('one')
    expect(detail).toMatchObject({
      overview: 'It is one.',
      now: [{ text: 'Ship it', plan: 'a.md' }],
      roadmap: { found: true },
      agents: [
        { sessionId: 's1', blocked: true },
        { sessionId: 's3', blocked: false },
      ],
    })
    expect((await service.detail('two')).roadmap.found).toBe(false)
    await expect(service.detail('nope')).rejects.toMatchObject({ status: 404 })
    await expect(service.power('one', 5, 'start')).rejects.toMatchObject({ status: 404 })
  })

  it('uses the shared Plan in the overview, keeping old Git entries available for owner review only', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'shared-plan-'))
    writeFileSync(join(dir, 'ROADMAP.md'), '# Old plan\n## Now\n- Older title\n')
    const registry = new Registry(openTasksDb(':memory:'))
    registry.register({ id: 'one', root: dir, name: 'One' })
    const { p, status } = places(guests().source)
    const service = new ProjectsService({
      registry,
      status,
      places: p,
      tether: { listSessions: async () => [] },
      asks: { list: async () => [] },
      git: async () => '',
      activityMs: 1000,
      plan: { enrolled: () => true, planTop: () => 'Team title' },
    })
    expect((await service.overview())[0].top).toBe('Team title')
    expect(await service.detail('one')).toMatchObject({
      sharedPlan: true,
      now: [{ text: 'Older title', source: expect.stringMatching(/^roadmap:[a-f0-9]{64}$/) }],
    })
    await expect(
      service.editRoadmap('one', { op: 'add', lane: 'now', text: 'Duplicate' }),
    ).rejects.toMatchObject({ status: 409 })
    mkdirSync(join(dir, 'docs'))
    writeFileSync(join(dir, 'docs/launch.md'), 'Release steps')
    writeFileSync(join(dir, 'docs/other.md'), 'Other material')
    writeFileSync(
      join(dir, 'ROADMAP.md'),
      '# One\nSee [plan: Launch](docs/launch.md) and [notes](docs/other.md).\n## Now\n## Next\n## Later\n',
    )
    expect((await service.detail('one')).overview).toBe('See Launch and [notes](docs/other.md).')
    expect((await service.plan('one', 'docs/launch.md')).content).toBe('Release steps')
    await expect(service.plan('one', 'docs/other.md')).rejects.toMatchObject({ status: 404 })
  })

  it('opens only the plans the roadmap links, inside the project folder, with secrets hidden', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'plan-'))
    mkdirSync(join(dir, 'docs'))
    writeFileSync(
      join(dir, 'ROADMAP.md'),
      '# One\n## Now\n- Ship it (plan: ./docs/plan.md)\n- Link out (plan: /etc/hostname)\n- Escape (plan: ../outside.md)\n- Env (plan: .env)\n- Hop (plan: docs/hop.md)\n',
    )
    writeFileSync(
      join(dir, 'docs', 'plan.md'),
      `# Plan\nKey: ${['sk', 'ant', 'api03', 'abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGH'].join('-')}\n`,
    )
    writeFileSync(join(dir, 'docs', 'unlinked.md'), 'not advertised')
    writeFileSync(join(dir, '.env'), 'SECRET=1')
    writeFileSync(join(dir, '..', 'outside.md'), 'outside')
    symlinkSync('/etc/hostname', join(dir, 'docs', 'hop.md'))
    const registry = new Registry(openTasksDb(':memory:'))
    registry.register({ id: 'one', root: dir, name: 'One' })
    registry.register({ id: 'bare', root: mkdtempSync(join(tmpdir(), 'bare-')), name: 'Bare' })
    const { p, status } = places(guests().source)
    const service = new ProjectsService({
      registry,
      status,
      tether: { listSessions: async () => [] },
      asks: { list: async () => [] },
      places: p,
      git: async () => '',
      activityMs: 1000,
    })
    const plan = await service.plan('one', 'docs/plan.md')
    expect(plan).toMatchObject({ path: 'docs/plan.md', name: 'plan.md', binary: false })
    expect(plan.content).toContain('# Plan')
    expect(plan.content).not.toContain('sk-ant-api03')
    // The advertised spelling works too.
    expect((await service.plan('one', './docs/plan.md')).name).toBe('plan.md')
    for (const path of ['docs/unlinked.md', 'ROADMAP.md', '/etc/hostname', '../outside.md', '.env'])
      await expect(service.plan('one', path)).rejects.toMatchObject({ status: expect.any(Number) })
    await expect(service.plan('one', 'docs/unlinked.md')).rejects.toMatchObject({ status: 404 })
    await expect(service.plan('one', '/etc/hostname')).rejects.toMatchObject({ status: 404 })
    // Linked but resolving outside the folder (a link out) is refused.
    await expect(service.plan('one', 'docs/hop.md')).rejects.toMatchObject({ status: 403 })
    await expect(service.plan('bare', 'docs/plan.md')).rejects.toMatchObject({ status: 404 })
    await expect(service.plan('nope', 'x')).rejects.toMatchObject({ status: 404 })
  })
})

// -- Project settings & Roadmap quick-edit HTTP + real Git tests ----------------------------

const cleanGitEnv: NodeJS.ProcessEnv = {
  ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_'))),
  GIT_TERMINAL_PROMPT: '0',
}

function gitSync(root: string, args: string[]): string {
  return execFileSync('git', ['-C', root, ...args], {
    env: cleanGitEnv,
    encoding: 'utf8',
  })
}

function initGitRepo(dir: string): void {
  gitSync(dir, ['init', '--quiet', '--initial-branch=main'])
  gitSync(dir, ['config', 'user.name', 'Test Owner'])
  gitSync(dir, ['config', 'user.email', 'owner@example.com'])
  gitSync(dir, ['config', 'commit.gpgsign', 'false'])
  gitSync(dir, ['config', 'core.hooksPath', '/dev/null'])
}

async function startRouteServer(
  service: ProjectsService,
  userFor: () => RequestUser | undefined,
): Promise<{ base: string; close: () => Promise<void> }> {
  const router = new Router()
  registerProjectRoutes(router, service)
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    void router.handle(req, res, url, userFor())
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as { port: number }).port
  return {
    base: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}

const OWNER_USER: RequestUser = {
  email: 'owner@example.com',
  name: 'Owner',
  role: 'owner',
  mode: 'local',
  multiUser: true,
  permissions: {
    projects: 'all',
    hosts: 'all',
    interactiveTerminals: true,
    managePreviews: true,
    linkPeerHub: true,
  },
}

const COLLAB_USER: RequestUser = {
  email: 'nate@example.com',
  name: 'Nate Freeman',
  role: 'collaborator',
  mode: 'cloudflare-access',
  multiUser: true,
  permissions: {
    projects: ['one'],
    hosts: ['collab-gem'],
    interactiveTerminals: true,
    managePreviews: true,
    linkPeerHub: true,
  },
}

type DetailPayload = Awaited<ReturnType<ProjectsService['detail']>>
type RoadmapEditPayload = Awaited<ReturnType<ProjectsService['editRoadmap']>>

async function readJson<T>(res: Response): Promise<T> {
  return (await res.json()) as T
}

describe('PATCH /api/projects/:id (Project Settings)', () => {
  it('updates local registry and synced billing settings, keeps project.identity.json read-only, and enforces owner-only auth', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'proj-settings-'))
    writeFileSync(
      join(dir, 'project.identity.json'),
      JSON.stringify({
        project: { id: 'one', display_name: 'One App', lifecycle: 'active' },
        repository: { owner: 'acme', name: 'one', https_url: 'https://github.com/acme/one' },
        hosts: { browser_frontend: 'one.example.dev' },
        runtime: { backend_port: 4000, health_endpoint: '/health' },
        services: { backend: 'one.service', default_workers: ['one-worker.service'] },
      }),
    )
    const registry = new Registry(openTasksDb(':memory:'))
    registry.register({ id: 'one', root: dir, name: 'One' })
    const store = new WebStore(':memory:', { hostName: 'collab-gem' })
    const users = new UserDirectory({
      users: [
        { email: 'owner@example.com', name: 'Owner', role: 'owner' },
        {
          email: 'nate@example.com',
          name: 'Nate Freeman',
          role: 'collaborator',
          permissions: {
            projects: ['one'],
            hosts: ['collab-gem'],
            interactiveTerminals: true,
            managePreviews: true,
            linkPeerHub: true,
          },
        },
        {
          email: 'other@example.com',
          name: 'Other Person',
          role: 'collaborator',
          permissions: {
            projects: ['other'],
            hosts: ['collab-gem'],
            interactiveTerminals: true,
            managePreviews: true,
            linkPeerHub: true,
          },
        },
      ],
    })
    let tetherRefreshes = 0
    const { p, status } = places(guests().source)
    const service = new ProjectsService({
      registry,
      status,
      tether: {
        listSessions: async () => [],
        projects: async () => {
          tetherRefreshes += 1
          return []
        },
      },
      asks: { list: async () => [] },
      places: p,
      store,
      users: () => users,
      hostName: 'collab-gem',
      git: async () => '',
      activityMs: 1000,
    })

    let currentUser: RequestUser = OWNER_USER
    const srv = await startRouteServer(service, () => currentUser)
    try {
      // Owner GET returns repoOwned facts + project collaborators.
      const before = await readJson<DetailPayload>(await fetch(`${srv.base}/api/projects/one`))
      expect(before.repoOwned).toMatchObject({
        found: true,
        id: 'one',
        repository: { owner: 'acme', name: 'one' },
        hosts: { browser_frontend: 'one.example.dev' },
        runtime: { backendPort: 4000, healthEndpoint: '/health' },
      })
      expect(before.collaborators).toEqual({
        multiUser: true,
        members: [{ email: 'nate@example.com', name: 'Nate Freeman', scope: 'project' }],
      })

      // PATCH updates name, preview template, mergeMode, runtime, and synced billing config.
      const res = await fetch(`${srv.base}/api/projects/one`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          name: 'One Renamed',
          previewHostnameTemplate: '{{slug}}.one.example.dev',
          mergeMode: 'pr',
          runtime: [{ kind: 'host', label: 'Collab Gem', power: false, intent: 'always' }],
          billing: {
            enabled: true,
            client: 'Acme Corp',
            rates: { default: 145, 'nate@example.com': 120 },
            roundMin: 15,
            idleMin: 10,
          },
        }),
      })
      expect(res.status).toBe(200)
      const updated = await readJson<DetailPayload>(res)
      expect(updated.name).toBe('One Renamed')
      expect(updated.billingEnabled).toBe(true)
      expect(updated.settings).toMatchObject({
        previewHostnameTemplate: '{{slug}}.one.example.dev',
        mergeMode: 'pr',
        runtime: [{ kind: 'host', label: 'Collab Gem', power: false, intent: 'always' }],
        billing: {
          enabled: true,
          client: 'Acme Corp',
          rates: { default: 145, 'nate@example.com': 120 },
          roundMin: 15,
          idleMin: 10,
        },
      })
      expect(tetherRefreshes).toBe(1)
      expect((await service.overview(currentUser)).find((p) => p.id === 'one')).toMatchObject({
        billingEnabled: true,
        billingRoundMin: 15,
      })
      expect(store.getProjectSettings('one')).toMatchObject({
        billing_enabled: true,
        billing_client: 'Acme Corp',
        billing_rates: { default: 145, 'nate@example.com': 120 },
        billing_round_min: 15,
        billing_idle_min: 10,
      })

      const patch = (body: unknown) =>
        fetch(`${srv.base}/api/projects/one`, {
          method: 'PATCH',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        })
      const power = (body: unknown) =>
        fetch(`${srv.base}/api/projects/one/places/0/power`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        })
      const environment = {
        id: 'site',
        name: 'Test',
        tier: 'test',
        url: 'http://127.0.0.2:3000',
        machineKey: 'demo',
      }
      const machines = [
        { ...CT, key: 'demo', machine: 'collab-gem', ssh: 'secret-alias' },
        { ...CT, id: 202, key: 'other' },
      ]
      const linked = await readJson<DetailPayload>(
        await patch({ runtime: machines, environments: [environment] }),
      )
      expect(linked.settings?.environments).toEqual([environment])
      expect(linked.environments).toMatchObject([
        { isLocalOnly: true, machine: { label: CT.label } },
      ])
      expect(
        (
          await patch({
            name: 'Ignored',
            environments: [{ ...environment, machineKey: 'elsewhere' }],
          })
        ).status,
      ).toBe(422)
      expect(registry.get('one')?.name).toBe('One Renamed')
      expect((await power({ action: 'shutdown', machineKey: 'other' })).status).toBe(409)
      expect((await power({ action: 'shutdown', machineKey: 'demo', guestId: 202 })).status).toBe(
        409,
      )
      expect((await power({ action: 'shutdown', machineKey: null })).status).toBe(422)
      expect((await patch({ runtime: [machines[1], machines[0]] })).status).toBe(200)
      expect((await power({ action: 'shutdown', machineKey: 'demo' })).status).toBe(409)

      // Archive and unarchive round-trip cleanly.
      const archivedRes = await fetch(`${srv.base}/api/projects/one`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ archived: true, archivedReason: 'Client wrapped' }),
      })
      expect(archivedRes.status).toBe(200)
      const archived = await readJson<DetailPayload>(archivedRes)
      expect(archived.archived).toBe(true)
      expect(archived.settings?.archivedReason).toBe('Client wrapped')

      const unarchivedRes = await fetch(`${srv.base}/api/projects/one`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ archived: false }),
      })
      expect(unarchivedRes.status).toBe(200)
      expect((await readJson<DetailPayload>(unarchivedRes)).archived).toBe(false)

      // Refuses attempts to mutate repo-owned fields.
      const roRes = await fetch(`${srv.base}/api/projects/one`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ root_path: '/tmp/hacked' }),
      })
      expect(roRes.status).toBe(422)

      // Refuses invalid billing / template values without mutating stored settings.
      const badRes = await fetch(`${srv.base}/api/projects/one`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ billing: { roundMin: 0 } }),
      })
      expect(badRes.status).toBe(422)
      expect(store.getProjectSettings('one')?.billing_round_min).toBe(15)

      // Saves retainer, role, base rate, discounts, rollover, overage rate, and recurring subscriptions cleanly.
      const retainerRes = await fetch(`${srv.base}/api/projects/one`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          billing: {
            billingRole: 'Director of Engineering, Security, and Architecture',
            baseRateCents: 17_500,
            discounts: [
              {
                id: 'np',
                label: 'Non-profit discount',
                kind: 'rate_cents',
                amount: 2_500,
                active: true,
              },
              {
                id: 'ret',
                label: 'Retainer discount',
                kind: 'rate_cents',
                amount: 2_500,
                active: true,
              },
            ],
            retainerCents: 300_000,
            retainerLabel: 'Monthly retainer',
            retainerIncludesHours: true,
            retainerHours: 24,
            retainerRollover: false,
            overageRateCents: 12_500,
            recurringExpenses: [
              {
                id: 'codex',
                description: 'Codex Pro subscription',
                amountCents: 20_000,
                category: 'AI',
                active: true,
              },
              {
                id: 'gemini',
                description: 'Gemini subscription',
                amountCents: 20_000,
                category: 'AI',
                active: true,
              },
            ],
          },
        }),
      })
      expect(retainerRes.status).toBe(200)
      const retainerUpdated = await readJson<DetailPayload>(retainerRes)
      expect(retainerUpdated.settings?.billing).toMatchObject({
        billingRole: 'Director of Engineering, Security, and Architecture',
        baseRateCents: 17_500,
        retainerCents: 300_000,
        retainerLabel: 'Monthly retainer',
        retainerIncludesHours: true,
        retainerHours: 24,
        retainerRollover: false,
        overageRateCents: 12_500,
      })
      expect(store.getProjectSettings('one')).toMatchObject({
        billing_role: 'Director of Engineering, Security, and Architecture',
        billing_base_rate_cents: 17_500,
        billing_retainer_cents: 300_000,
        billing_retainer_hours: 24,
        billing_retainer_rollover: false,
        billing_overage_rate_cents: 12_500,
      })

      // Rejects malformed recurring expenses / discounts without mutating stored config.
      const badExpRes = await fetch(`${srv.base}/api/projects/one`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          billing: {
            recurringExpenses: [
              { id: 'bad', description: 'Zero cost', amountCents: 0, active: true },
            ],
          },
        }),
      })
      expect(badExpRes.status).toBe(422)
      const badDiscRes = await fetch(`${srv.base}/api/projects/one`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          billing: {
            discounts: [
              { id: 'over', label: 'Too big', kind: 'percent', amount: 150, active: true },
            ],
          },
        }),
      })
      expect(badDiscRes.status).toBe(422)

      // Collaborator GET sees billingEnabled (for Time tab) but never owner settings/collaborators,
      // and collaborator PATCH is refused with 403 owner_required.
      currentUser = COLLAB_USER
      const collabGet = await readJson<DetailPayload>(await fetch(`${srv.base}/api/projects/one`))
      expect(collabGet.billingEnabled).toBe(true)
      expect(collabGet.settings).toBeUndefined()
      expect(collabGet.collaborators).toBeUndefined()
      expect(collabGet.repoOwned).toBeUndefined()
      expect(collabGet.environments).toEqual([
        {
          id: 'site',
          name: 'Test',
          tier: 'test',
          url: environment.url,
          isLocalOnly: true,
          machine: { label: CT.label, state: 'unknown' },
        },
      ])
      expect(collabGet.places).toHaveLength(1)
      expect(collabGet.places[0].power).toBe(false)
      expect(collabGet.places[0]).not.toHaveProperty('ssh')
      expect(collabGet.places[0]).not.toHaveProperty('key')
      expect((await power({ action: 'shutdown', machineKey: 'other' })).status).toBe(403)

      const collabPatch = await fetch(`${srv.base}/api/projects/one`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'Hijacked' }),
      })
      expect(collabPatch.status).toBe(403)
    } finally {
      await srv.close()
      store.close()
    }
  })
})

describe('PATCH /api/projects/:id/roadmap (scoped --only ROADMAP.md commits)', () => {
  it('commits strictly --only ROADMAP.md while leaving unrelated staged, dirty and untracked files untouched', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'proj-roadmap-git-'))
    initGitRepo(dir)
    mkdirSync(join(dir, 'docs'), { recursive: true })
    writeFileSync(join(dir, 'docs/plan.md'), '# Plan\n')
    writeFileSync(join(dir, 'dirty.txt'), 'original\n')
    writeFileSync(join(dir, 'staged.txt'), 'v1\n')
    writeFileSync(
      join(dir, 'ROADMAP.md'),
      '# Demo\nDemo project overview.\n\n## Now\n- Ship auth (plan: docs/plan.md)\n\n## Next\n- Add invoicing\n\n## Later\n',
    )
    gitSync(dir, ['add', '.'])
    gitSync(dir, ['commit', '-m', 'initial'])

    // Create unrelated staged, unstaged, and untracked changes in the working tree.
    writeFileSync(join(dir, 'staged.txt'), 'v2 staged\n')
    gitSync(dir, ['add', 'staged.txt'])
    writeFileSync(join(dir, 'dirty.txt'), 'modified unstaged\n')
    writeFileSync(join(dir, 'untracked.txt'), 'scratch\n')

    const registry = new Registry(openTasksDb(':memory:'))
    registry.register({ id: 'demo', root: dir, name: 'Demo' })
    const store = new WebStore(':memory:')
    const { p, status } = places(guests().source)
    const service = new ProjectsService({
      registry,
      status,
      tether: { listSessions: async () => [] },
      asks: { list: async () => [] },
      places: p,
      store,
      activityMs: 1000,
    })

    let currentUser: RequestUser = OWNER_USER
    const srv = await startRouteServer(service, () => currentUser)
    try {
      const patch = (body: Record<string, unknown>) =>
        fetch(`${srv.base}/api/projects/demo/roadmap`, {
          method: 'PATCH',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        })

      // 1. Add item to Later.
      const addRes = await patch({ op: 'add', lane: 'later', text: 'Build PDF export' })
      expect(addRes.status).toBe(200)
      const added = await readJson<RoadmapEditPayload>(addRes)
      expect(added.changed).toBe(true)
      expect(added.commit).toMatch(/^[0-9a-f]{7,}$/)
      expect(added.detail.later).toEqual([{ text: 'Build PDF export' }])

      // Verify HEAD touched ONLY ROADMAP.md and unrelated dirty/staged/untracked files stayed intact!
      const headFiles = gitSync(dir, ['show', '--name-only', '--format=', 'HEAD'])
        .trim()
        .split('\n')
        .filter(Boolean)
      expect(headFiles).toEqual(['ROADMAP.md'])
      expect(gitSync(dir, ['diff', '--cached', '--name-only']).trim()).toBe('staged.txt')
      expect(readFileSync(join(dir, 'dirty.txt'), 'utf8')).toBe('modified unstaged\n')
      expect(readFileSync(join(dir, 'untracked.txt'), 'utf8')).toBe('scratch\n')
      expect(gitSync(dir, ['status', '--porcelain=v1', '--', 'ROADMAP.md']).trim()).toBe('')

      // 2. Move item from Next to Now.
      const moveRes = await patch({
        op: 'move',
        from: 'next',
        index: 0,
        to: 'now',
        expectedText: 'Add invoicing',
      })
      expect(moveRes.status).toBe(200)
      const moved = await readJson<RoadmapEditPayload>(moveRes)
      expect(moved.detail.now.map((i) => i.text)).toEqual(['Ship auth', 'Add invoicing'])
      expect(moved.detail.next).toEqual([])
      expect(gitSync(dir, ['diff', '--cached', '--name-only']).trim()).toBe('staged.txt')

      // 3. Edit item (set blocked, then clear blocked).
      const blockRes = await patch({
        op: 'edit',
        lane: 'now',
        index: 1,
        blocked: 'waiting on rate',
        expectedText: 'Add invoicing',
      })
      expect(blockRes.status).toBe(200)
      expect((await readJson<RoadmapEditPayload>(blockRes)).detail.now[1]).toEqual({
        text: 'Add invoicing',
        blocked: 'waiting on rate',
      })

      const unblockRes = await patch({
        op: 'edit',
        lane: 'now',
        index: 1,
        blocked: null,
        expectedText: 'Add invoicing',
      })
      expect(unblockRes.status).toBe(200)
      expect((await readJson<RoadmapEditPayload>(unblockRes)).detail.now[1]).toEqual({
        text: 'Add invoicing',
      })

      // 4. Delete item.
      const delRes = await patch({
        op: 'delete',
        lane: 'later',
        index: 0,
        expectedText: 'Build PDF export',
      })
      expect(delRes.status).toBe(200)
      expect((await readJson<RoadmapEditPayload>(delRes)).detail.later).toEqual([])
      expect(gitSync(dir, ['diff', '--cached', '--name-only']).trim()).toBe('staged.txt')

      // 5. Refuse invalid roadmap format (missing plan file) with 422, leaving disk & git untouched.
      const headBeforeInvalid = gitSync(dir, ['rev-parse', 'HEAD']).trim()
      const diskBeforeInvalid = readFileSync(join(dir, 'ROADMAP.md'), 'utf8')
      const badPlanRes = await patch({
        op: 'add',
        lane: 'now',
        text: 'Broken plan link',
        plan: 'docs/does-not-exist.md',
      })
      expect(badPlanRes.status).toBe(422)
      expect(gitSync(dir, ['rev-parse', 'HEAD']).trim()).toBe(headBeforeInvalid)
      expect(readFileSync(join(dir, 'ROADMAP.md'), 'utf8')).toBe(diskBeforeInvalid)

      // 6. Refuse dirty ROADMAP.md conflict (unstaged edit) with 409.
      writeFileSync(join(dir, 'ROADMAP.md'), `${diskBeforeInvalid}- local edit\n`)
      const dirtyRes = await patch({ op: 'add', lane: 'now', text: 'Should fail' })
      expect(dirtyRes.status).toBe(409)
      expect(gitSync(dir, ['rev-parse', 'HEAD']).trim()).toBe(headBeforeInvalid)

      // 7. Refuse staged ROADMAP.md conflict with 409 as well.
      gitSync(dir, ['add', 'ROADMAP.md'])
      const stagedRoadmapRes = await patch({ op: 'add', lane: 'now', text: 'Should also fail' })
      expect(stagedRoadmapRes.status).toBe(409)
      gitSync(dir, ['reset', 'HEAD', '--', 'ROADMAP.md'])
      writeFileSync(join(dir, 'ROADMAP.md'), diskBeforeInvalid)

      // 8. Collaborator cannot edit roadmap (403 owner_required).
      currentUser = COLLAB_USER
      const collabRes = await patch({ op: 'add', lane: 'now', text: 'Nope' })
      expect(collabRes.status).toBe(403)
    } finally {
      await srv.close()
      store.close()
    }
  })

  it('refuses editing an existing ROADMAP.md that fails format rules (e.g. missing overview)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'proj-roadmap-bad-'))
    initGitRepo(dir)
    writeFileSync(join(dir, 'ROADMAP.md'), '# Bad\n\n## Now\n- Existing\n')
    gitSync(dir, ['add', 'ROADMAP.md'])
    gitSync(dir, ['commit', '-m', 'bad roadmap'])

    const registry = new Registry(openTasksDb(':memory:'))
    registry.register({ id: 'bad', root: dir, name: 'Bad' })
    const { p, status } = places(guests().source)
    const service = new ProjectsService({
      registry,
      status,
      tether: { listSessions: async () => [] },
      asks: { list: async () => [] },
      places: p,
      activityMs: 1000,
    })

    const beforeDisk = readFileSync(join(dir, 'ROADMAP.md'), 'utf8')
    await expect(
      service.editRoadmap('bad', { op: 'add', lane: 'now', text: 'Another' }),
    ).rejects.toMatchObject({ status: 422 })
    expect(readFileSync(join(dir, 'ROADMAP.md'), 'utf8')).toBe(beforeDisk)
  })

  it('filters hidden sessions and asks by collaborator session visibility and host permissions in overview and detail (#7)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'proj-visibility-'))
    const registry = new Registry(openTasksDb(':memory:'))
    registry.register({ id: 'seeyousunday', root: dir, name: 'SeeYouSunday' })
    registry.register({ id: 'private-proj', root: dir, name: 'Private' })

    const webStore = new WebStore(':memory:', { hostName: 'collab-kasadis-gem' })
    webStore.setSessionOwner('1111aaaa', 'owner@gmail.com', 'Owner')
    webStore.setSessionOwner('2222bbbb', 'nate@gmail.com', 'Nate')
    webStore.setSessionOwner('3333cccc', 'nate@gmail.com', 'Nate')
    webStore.setSessionOwner('4444dddd', 'owner@gmail.com', 'Owner')

    const { p, status } = places(guests().source)
    const sessions = [
      {
        id: '1111aaaa',
        projectId: 'seeyousunday',
        tool: 'claude-code',
        status: 'running',
        displayTitle: 'Owner Secret Session',
        state: 'blocked',
        host: 'collab-kasadis-gem',
        asks: [{ id: 'ask000000001', blocking: true, question: 'Approve production key?' }],
      },
      {
        id: '2222bbbb',
        projectId: 'seeyousunday',
        tool: 'codex',
        status: 'running',
        displayTitle: 'Nate Own Session',
        state: 'working',
        host: 'collab-kasadis-gem',
        asks: [],
      },
      {
        id: '3333cccc',
        projectId: 'seeyousunday',
        tool: 'codex',
        status: 'running',
        displayTitle: 'Nate On Disallowed Host',
        state: 'blocked',
        host: 'davion-sidarli',
        asks: [{ id: 'ask000000002', blocking: true, question: 'Disallowed host ask' }],
      },
      {
        id: '4444dddd',
        projectId: 'private-proj',
        tool: 'claude-code',
        status: 'running',
        displayTitle: 'Private Project Session',
        state: 'working',
        host: 'collab-kasadis-gem',
        asks: [],
      },
    ]
    const openAsks: Ask[] = [
      {
        id: 'ask000000001',
        session: '1111aaaa',
        requester: 'seeyousunday',
        question: 'Approve production key?',
        options: ['Yes', 'No'],
        recommended: 0,
        body: null,
        command: null,
        share: null,
        wantsFiles: null,
        files: [],
        blocking: true,
        state: 'open',
        answer: null,
        note: null,
        delivery: null,
        createdAt: 1000,
        updatedAt: 1000,
        answeredAt: null,
        host: 'collab-kasadis-gem',
      },
      {
        id: 'ask000000002',
        session: '3333cccc',
        requester: 'seeyousunday',
        question: 'Disallowed host ask',
        options: ['Yes', 'No'],
        recommended: 0,
        body: null,
        command: null,
        share: null,
        wantsFiles: null,
        files: [],
        blocking: true,
        state: 'open',
        answer: null,
        note: null,
        delivery: null,
        createdAt: 1001,
        updatedAt: 1001,
        answeredAt: null,
        host: 'davion-sidarli',
      },
      {
        id: 'ask000000003',
        session: null,
        requester: 'seeyousunday',
        question: 'Owner-only sessionless ask',
        options: ['Yes', 'No'],
        recommended: 0,
        body: null,
        command: null,
        share: null,
        wantsFiles: null,
        files: [],
        blocking: true,
        state: 'open',
        answer: null,
        note: null,
        delivery: null,
        createdAt: 1002,
        updatedAt: 1002,
        answeredAt: null,
      },
    ]

    const service = new ProjectsService({
      registry,
      status,
      tether: { listSessions: async () => sessions as never },
      asks: { list: async () => openAsks },
      places: p,
      store: webStore,
      hostName: 'collab-kasadis-gem',
      activityMs: 1000,
    })

    const hiddenCollab: RequestUser = {
      email: 'nate@gmail.com',
      name: 'Nate',
      role: 'collaborator',
      mode: 'cloudflare-access',
      multiUser: true,
      permissions: {
        projects: ['seeyousunday'],
        hosts: ['collab-kasadis-gem'],
        interactiveTerminals: false,
        managePreviews: false,
        linkPeerHub: false,
        yourSessions: 'hidden',
        yourSessionsByProject: {},
      },
    }

    // Collaborator with yourSessions='hidden' sees ONLY their own session on allowed host; owner session, disallowed-host session, and ALL hidden/sessionless asks are omitted!
    const collabOverview = await service.overview(hiddenCollab)
    expect(collabOverview.map((r) => r.id)).toEqual(['seeyousunday'])
    expect(collabOverview[0]?.agents).toBe(1)
    expect(collabOverview[0]?.waiting).toBeNull()

    const collabDetail = await service.detail('seeyousunday', hiddenCollab)
    expect(collabDetail.agents).toEqual([
      { sessionId: '2222bbbb', title: 'Nate Own Session', blocked: false },
    ])
    expect(collabDetail.waiting).toBeNull()

    // Collaborator with yourSessions='watch' on seeyousunday + allowed host sees both sessions on allowed host & owner's visible ask (still NOT disallowed-host session!).
    const watchCollab: RequestUser = {
      ...hiddenCollab,
      permissions: { ...hiddenCollab.permissions, yourSessions: 'watch' },
    }
    const watchDetail = await service.detail('seeyousunday', watchCollab)
    expect(watchDetail.agents.map((a) => a.sessionId).sort()).toEqual(['1111aaaa', '2222bbbb'])
    expect(watchDetail.waiting).toEqual({
      askId: 'ask000000001',
      title: 'Approve production key?',
    })

    // Owner keeps full unfiltered view of all projects, sessions, and asks.
    const ownerUser: RequestUser = {
      email: 'owner@gmail.com',
      name: 'Owner',
      role: 'owner',
      mode: 'local',
      multiUser: true,
      permissions: {
        projects: 'all',
        hosts: 'all',
        interactiveTerminals: true,
        managePreviews: true,
        linkPeerHub: true,
        yourSessions: 'join',
      },
    }
    const ownerOverview = await service.overview(ownerUser)
    expect(ownerOverview.map((r) => r.id).sort()).toEqual(['private-proj', 'seeyousunday'])
    expect(ownerOverview.find((r) => r.id === 'seeyousunday')?.agents).toBe(3)
    expect(ownerOverview.find((r) => r.id === 'seeyousunday')?.waiting?.askId).toBe('ask000000001')

    webStore.close()
  })

  it('calls tether.listSessions once in overview() and detail() and reuses expectedOff across places', async () => {
    const db = openTasksDb(':memory:')
    const registry = new Registry(db)
    const dir = mkdtempSync(join(tmpdir(), 'aico-proj-dedup-'))
    registry.register({ id: 'alpha', name: 'Alpha', root: dir })
    registry.register({ id: 'beta', name: 'Beta', root: dir })
    registry.setRuntime('alpha', [
      { kind: 'ct', id: 201, label: 'A1', machine: 'a1', intent: 'on-demand', power: true },
      { kind: 'ct', id: 202, label: 'A2', machine: 'a2', intent: 'on-demand', power: true },
    ])
    registry.setRuntime('beta', [
      { kind: 'ct', id: 203, label: 'B1', machine: 'b1', intent: 'on-demand', power: true },
    ])

    const status = new StatusStore(':memory:', () => T0)
    const places = new Places({
      guests: {
        list: async () => [
          {
            type: 'lxc',
            node: 'pve',
            vmid: 201,
            name: 'a1',
            status: 'stopped',
            uptime: 0,
            maxmem: 0,
            maxcpu: 0,
            template: false,
          },
          {
            type: 'lxc',
            node: 'pve',
            vmid: 202,
            name: 'a2',
            status: 'stopped',
            uptime: 0,
            maxmem: 0,
            maxcpu: 0,
            template: false,
          },
          {
            type: 'lxc',
            node: 'pve',
            vmid: 203,
            name: 'b1',
            status: 'stopped',
            uptime: 0,
            maxmem: 0,
            maxcpu: 0,
            template: false,
          },
        ],
        act: async () => null,
        setOnboot: async () => {},
      },
      declared: () => registry.list().flatMap((p) => p.runtime),
      machine: 'here',
      pollMs: 60_000,
      busyMs: 60_000,
      status,
    })
    await places.refresh()

    const listSessions = vi.fn(async () => [
      {
        id: 'abcd1234',
        projectId: 'alpha',
        tool: 'codex',
        status: 'running',
        state: 'working',
        label: 'Codex',
      },
    ])
    const service = new ProjectsService({
      registry,
      status,
      tether: { listSessions } as never,
      asks: {
        list: async () => [
          {
            id: 'ask111111111',
            session: 'abcd1234',
            requester: null,
            question: 'Need check?',
            options: [],
            recommended: null,
            body: null,
            command: null,
            share: null,
            wantsFiles: null,
            files: [],
            blocking: true,
            state: 'open',
            answer: null,
            note: null,
            delivery: null,
            createdAt: T0,
            updatedAt: T0,
            answeredAt: null,
          } as Ask,
        ],
      },
      places,
      git: async () => '',
      activityMs: 60_000,
      now: () => T0,
    })

    const expectedOffSpy = vi.spyOn(status, 'expectedOff')
    const overview = await service.overview()
    expect(overview.find((r) => r.id === 'alpha')?.waiting?.askId).toBe('ask111111111')
    expect(overview.find((r) => r.id === 'alpha')?.agents).toBe(1)
    expect(listSessions).toHaveBeenCalledTimes(1)
    expect(expectedOffSpy).toHaveBeenCalledTimes(1)

    listSessions.mockClear()
    const detail = await service.detail('alpha')
    expect(detail.agents).toHaveLength(1)
    expect(detail.waiting?.askId).toBe('ask111111111')
    expect(listSessions).toHaveBeenCalledTimes(1)
    status.close()
  })
})
