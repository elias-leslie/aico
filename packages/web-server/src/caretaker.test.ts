import { describe, expect, it, vi } from 'vitest'
import {
  actionsFor,
  askChain,
  type CaretakerDeps,
  type CaretakerEvent,
  canWakeFixAgent,
  emptyState,
  type FixAgentRequest,
  type FixAgentResult,
  fixAgentPrompt,
  POLICY,
  type Policy,
  type ProblemRow,
  parseAnswer,
  pass,
  question,
  routeCheck,
} from './caretaker'

const POLICY_FOR_TEST: Policy = {
  ...POLICY,
  settle_minutes: 10,
  verify_minutes: 10,
  actions: [
    {
      id: 'rerun-x',
      what: 'Run it again',
      rows: ['jobs/x'],
      argv: ['aico', 'routines', 'run', 'x'],
    },
    { id: 'heal', what: 'Heal', rows: ['*/web'], argv: ['aico', 'service', 'heal', 'aico'] },
  ],
}
const MIN = 60_000

const job: ProblemRow = {
  id: 'jobs/x',
  what: 'Job X',
  kind: 'job',
  machine: 'here',
  shown: 'failed',
  meaning: 'It failed.',
}
const web: ProblemRow = { ...job, id: 'here/web', what: 'Web', kind: 'service' }

function harness(
  rows: ProblemRow[],
  answer: () => { diagnosis: string; action: string } | { failed: string },
) {
  let clock = 1_000_000 * MIN
  const events: CaretakerEvent[] = []
  const ran: string[][] = []
  const notices: Record<string, unknown>[] = []
  const resolved: string[] = []
  const questions: string[] = []
  const box = { rows, code: 0 }
  const deps: CaretakerDeps = {
    now: () => clock,
    rows: async () => box.rows,
    ask: async (text) => {
      questions.push(await text())
      const out = answer()
      return 'failed' in out ? out : { ...out, model: 'm' }
    },
    run: async (argv) => {
      ran.push(argv)
      return { code: box.code, output: '' }
    },
    notify: async (notice) => {
      notices.push(notice)
    },
    resolve: async (key) => {
      resolved.push(key)
    },
    log: (event) => events.push(event),
  }
  const state = emptyState()
  return {
    box,
    deps,
    state,
    events,
    ran,
    notices,
    resolved,
    questions,
    advance: (minutes: number) => {
      clock += minutes * MIN
    },
    go: () => pass(POLICY_FOR_TEST, state, deps),
  }
}
const whats = (events: CaretakerEvent[]) => events.map((event) => event.what)

describe('caretaker pass', () => {
  it('does not call a grouped backup recovered when its drive is unplugged', async () => {
    const row = {
      ...job,
      kind: 'backup',
      id: 'here/backup/native/one',
      actions: [{ kind: 'run' as const, ref: 'aico backups request native' }],
    }
    const h = harness([row], () => ({ diagnosis: 'Retry', action: 'backup-native' }))
    await pass(POLICY, h.state, h.deps)
    h.advance(11)
    await pass(POLICY, h.state, h.deps)
    h.box.rows = [{ ...row, shown: 'off', actions: undefined }]
    await pass(POLICY, h.state, h.deps)
    expect(whats(h.events)).not.toContain('cleared')
  })
  it('keeps every affected backup in a failed diagnosis until all report healthy', async () => {
    const rows = ['a', 'b'].map((name) => ({
      ...job,
      kind: 'backup',
      id: 'here/backup/native/' + name,
      actions: [{ kind: 'run' as const, ref: 'aico backups request native' }],
    }))
    const h = harness(rows, () => ({ failed: 'model unavailable' }))
    await pass(POLICY, h.state, h.deps)
    h.advance(11)
    await pass(POLICY, h.state, h.deps)
    expect(h.state.unanswered).toEqual(rows.map((row) => row.id))
    h.box.rows[0] = { ...rows[0], shown: 'ok' }
    await pass(POLICY, h.state, h.deps)
    expect(h.state.said).toContain('no-model')
  })

  it('diagnoses one managed backup cause once in the backup service project across source churn', async () => {
    const sources = Array.from({ length: 49 }, (_, i) => ({
      ...job,
      kind: 'backup',
      id: 'here/backup/native/' + i,
      project: 'not-registered-' + i,
      actions: [{ kind: 'run' as const, ref: 'aico backups request native' }],
    }))
    const h = harness(sources, () => ({ diagnosis: 'Retry', action: 'backup-native' }))
    const ask = vi.spyOn(h.deps, 'ask')
    const go = () => pass(POLICY, h.state, h.deps)
    await go()
    h.advance(11)
    await go()
    expect(h.state.calls).toBe(1)
    expect(ask).toHaveBeenCalledWith(expect.any(Function), 'aico')
    expect(h.ran).toEqual([['aico', 'backups', 'request', 'native']])
    h.box.rows = sources.slice(1).reverse()
    h.advance(241)
    await go()
    expect(h.state.calls).toBe(1)
    expect(h.notices).toEqual([])
    h.box.rows[0] = { ...h.box.rows[0], meaning: 'A different failure' }
    await go()
    h.advance(11)
    await go()
    expect(h.state.calls).toBe(2)
  })

  it('waits for self-healing, acts once, then sees it cleared', async () => {
    const h = harness([job], () => ({ diagnosis: 'Flaky.', action: 'rerun-x' }))
    await h.go()
    expect(h.ran).toEqual([])
    h.advance(10)
    await h.go()
    expect(h.ran).toEqual([['aico', 'routines', 'run', 'x']])
    h.box.rows = [{ ...job, shown: 'ok' }]
    h.advance(5)
    await h.go()
    expect(whats(h.events)).toEqual(['diagnosed', 'acted', 'cleared'])
    expect(h.notices).toEqual([])
  })

  it('runs only what the list has for that row, and logs the refusal', async () => {
    for (const action of ['delete-backups', 'heal', 'rm -rf /']) {
      const h = harness([job], () => ({ diagnosis: 'Hm.', action }))
      await h.go()
      h.advance(10)
      await h.go()
      expect(h.ran).toEqual([])
      expect(whats(h.events)).toContain('refused')
    }
  })

  it('tries one thing per problem and does not ask again', async () => {
    const h = harness([job], () => ({ diagnosis: 'Flaky.', action: 'rerun-x' }))
    await h.go()
    for (let i = 0; i < 6; i++) {
      h.advance(10)
      await h.go()
    }
    expect(h.ran.length).toBe(1)
    expect(h.questions.length).toBe(1)
    expect(whats(h.events)).toEqual(['diagnosed', 'acted', 'stayed'])
    // A job that isn't serious stays on Status: no phone.
    expect(h.notices).toEqual([])
  })

  it('a problem that comes straight back is the same problem until the retry window', async () => {
    const h = harness([job], () => ({ diagnosis: 'Flaky.', action: 'rerun-x' }))
    await h.go()
    h.advance(10)
    await h.go()
    h.box.rows = []
    h.advance(5)
    await h.go()
    h.box.rows = [job]
    h.advance(30)
    await h.go()
    h.advance(30)
    await h.go()
    expect(h.ran.length).toBe(1)
  })

  it('a serious row still down gets one notice, under the sustained key, and it ends when well', async () => {
    const h = harness([web], () => ({ diagnosis: 'Crashing.', action: 'heal' }))
    await h.go()
    h.advance(10)
    await h.go()
    h.advance(10)
    await h.go()
    h.advance(10)
    await h.go()
    expect(h.notices.length).toBe(1)
    expect(h.notices[0]).toMatchObject({
      interrupt: 'outage',
      key: 'status-sustained:here/web',
      source: 'aico',
    })
    h.box.rows = [{ ...web, shown: 'ok' }]
    h.advance(1)
    await h.go()
    expect(h.resolved).toEqual(['status-sustained:here/web'])
  })

  it('a failed backup never interrupts from here: Status tells after its retry window', async () => {
    const backup = { ...job, id: 'here/backup/x', kind: 'backup' }
    const h = harness([backup], () => ({ diagnosis: 'Hm.', action: 'none' }))
    await h.go()
    h.advance(10)
    await h.go()
    expect(h.notices).toEqual([])
  })

  it('stays off rows that are off, ignored, warnings or not its kind', async () => {
    const h = harness(
      [
        { ...job, machine_off: true },
        { ...job, id: 'here/check-sudo', kind: 'check' },
        { ...job, id: 'jobs/y', shown: 'warn' },
        { ...job, id: 'g', kind: 'grant' },
      ],
      () => ({ diagnosis: '', action: 'rerun-x' }),
    )
    await h.go()
    h.advance(60)
    await h.go()
    expect(h.questions).toEqual([])
  })

  it('spends nothing on a row with no action unless it is serious', async () => {
    const h = harness([{ ...job, id: 'jobs/other' }], () => ({ diagnosis: '', action: 'none' }))
    await h.go()
    h.advance(20)
    await h.go()
    h.advance(20)
    await h.go()
    expect(h.questions).toEqual([])
    expect(whats(h.events)).toEqual(['skipped'])
  })

  it('holds to the daily limits and says so once', async () => {
    const h = harness([job], () => ({ diagnosis: 'd', action: 'none' }))
    h.state.day = new Date(1_000_000 * MIN + 10 * MIN).toISOString().slice(0, 10)
    h.state.calls = POLICY.max_model_calls_per_day
    await h.go()
    h.advance(10)
    await h.go()
    h.advance(10)
    await h.go()
    expect(h.questions).toEqual([])
    expect(whats(h.events)).toEqual(['limit'])
  })

  it('no model answering is logged once and tries again later', async () => {
    let up = false
    const h = harness([job], () =>
      up ? { diagnosis: 'd', action: 'rerun-x' } : { failed: 'all down' },
    )
    await h.go()
    h.advance(10)
    await h.go()
    h.advance(10)
    await h.go()
    expect(h.questions).toHaveLength(1)
    expect(whats(h.events)).toEqual(['no-model'])
    up = true
    h.advance(POLICY_FOR_TEST.no_model_wait_minutes)
    await h.go()
    expect(h.ran.length).toBe(1)
  })

  it('a failed action stops there', async () => {
    const h = harness([job], () => ({ diagnosis: 'd', action: 'rerun-x' }))
    h.box.code = 1
    await h.go()
    h.advance(10)
    await h.go()
    h.advance(10)
    await h.go()
    expect(h.ran.length).toBe(1)
    expect(whats(h.events)).toEqual(['diagnosed', 'acted', 'stayed'])
  })
})

describe('caretaker reaches the owner whatever else fails', () => {
  const storage: ProblemRow = { ...job, id: 'here/check-storage', kind: 'check', what: 'Disk' }

  it('a notice that fails is sent on the next pass, and the row is not asked about again', async () => {
    const h = harness([storage], () => ({ diagnosis: 'full', action: 'none' }))
    const notify = h.deps.notify
    let down = true
    h.deps.notify = async (notice) => {
      if (down) throw new Error('tray is down')
      await notify(notice)
    }
    await h.go()
    h.advance(11)
    await h.go()
    expect(h.notices).toHaveLength(0)
    expect(whats(h.events)).toContain('notify-failed')
    down = false
    await h.go()
    await h.go()
    expect(h.notices).toHaveLength(1)
    expect(h.questions).toHaveLength(1)
  })

  it('a serious row is told when the daily limits are used up, without asking', async () => {
    const h = harness([storage], () => ({ diagnosis: 'full', action: 'none' }))
    await h.go()
    h.advance(11)
    h.state.calls = POLICY_FOR_TEST.max_model_calls_per_day
    await h.go()
    expect(h.notices).toHaveLength(1)
    expect(h.questions).toHaveLength(0)
  })

  it('no model: one ask, none until the wait is over, and a bad row stops nothing', async () => {
    const h = harness([job, { ...job, id: 'jobs/y' }], () => ({ failed: 'both down' }))
    h.deps.ask = async (text) => {
      h.questions.push(await text())
      throw new Error('both down')
    }
    await h.go()
    h.advance(11)
    await h.go()
    await h.go()
    expect(h.questions).toHaveLength(1)
    h.advance(POLICY_FOR_TEST.no_model_wait_minutes + 1)
    await h.go()
    expect(h.questions).toHaveLength(2)
    expect(whats(h.events).filter((what) => what === 'no-model')).toHaveLength(1)
  })

  it('keeps a failed diagnosis visible until every affected row reports healthy', async () => {
    const h = harness([job], () => ({ failed: 'down' }))
    await h.go()
    h.advance(11)
    await h.go()
    expect(h.state.unanswered).toEqual([job.id])
    h.box.rows = []
    await h.go()
    expect(h.state.said).toContain('no-model')
    h.box.rows = [{ ...job, shown: 'ok' }]
    await h.go()
    expect(h.state.said).not.toContain('no-model')
    expect(h.state.askAfter).toBeUndefined()
    expect(h.questions).toHaveLength(1)
    expect(h.events.at(-1)).toMatchObject({ what: 'cleared', row: job.id })
  })

  it('a strange row id still makes a notice key the notice rules accept', async () => {
    const h = harness([{ ...web, id: 'here/a b;$(id)' }], () => ({
      diagnosis: 'full',
      action: 'none',
    }))
    await h.go()
    h.advance(11)
    await h.go()
    expect(h.notices[0]?.key).toMatch(/^[A-Za-z0-9][A-Za-z0-9_.:/@+=,-]{0,199}$/)
  })

  it('names an outage for a service, and needs-you for a serious check', async () => {
    const h = harness([web, storage], () => ({ diagnosis: 'd', action: 'none' }))
    await h.go()
    h.advance(11)
    await h.go()
    expect(h.notices.map((notice) => notice.interrupt).sort()).toEqual(['needs-you', 'outage'])
  })

  it('a diagnosis with braces in it still reaches the owner', async () => {
    const h = harness([storage], () => ({ diagnosis: 'pid {pid:12} in {unit}', action: 'none' }))
    await h.go()
    h.advance(11)
    await h.go()
    expect(String(h.notices[0]?.body)).toContain('pid pid:12 in unit')
  })

  it('a serious row that clears and comes back is told again, unless it was only turned off', async () => {
    const h = harness([storage], () => ({ diagnosis: 'full', action: 'none' }))
    await h.go()
    h.advance(11)
    await h.go()
    expect(h.notices).toHaveLength(1)
    h.box.rows = [{ ...storage, shown: 'ok' }]
    await h.go()
    h.box.rows = [storage]
    await h.go()
    expect(h.notices).toHaveLength(2)
    h.box.rows = [{ ...storage, shown: 'off', machine_off: true }]
    await h.go()
    h.box.rows = [storage]
    await h.go()
    expect(h.notices).toHaveLength(2)
    expect(h.questions).toHaveLength(1)
  })

  it('a notice still owed when the row briefly clears is told when it comes back', async () => {
    const h = harness([storage], () => ({ diagnosis: 'full', action: 'none' }))
    const notify = h.deps.notify
    let down = true
    h.deps.notify = async (notice) => {
      if (down) throw new Error('tray is down')
      await notify(notice)
    }
    await h.go()
    h.advance(11)
    await h.go()
    h.box.rows = [{ ...storage, shown: 'ok' }]
    await h.go()
    down = false
    h.box.rows = [storage]
    await h.go()
    expect(h.notices).toHaveLength(1)
  })

  it('a notice that could not be ended is ended on the next pass', async () => {
    const h = harness([storage], () => ({ diagnosis: 'full', action: 'none' }))
    const resolve = h.deps.resolve
    let down = true
    h.deps.resolve = async (key, text) => {
      if (down) throw new Error('tray is down')
      await resolve(key, text)
    }
    await h.go()
    h.advance(11)
    await h.go()
    h.box.rows = [{ ...storage, shown: 'ok' }]
    await h.go()
    expect(h.resolved).toHaveLength(0)
    down = false
    await h.go()
    await h.go()
    expect(h.resolved).toHaveLength(1)
  })

  it('told at the limit, the repair still runs once the day turns over, with no second notice', async () => {
    const h = harness([web], () => ({ diagnosis: 'd', action: 'heal' }))
    await h.go()
    h.advance(11)
    h.state.actions = POLICY_FOR_TEST.max_actions_per_day
    await h.go()
    expect(h.notices).toHaveLength(1)
    expect(h.ran).toHaveLength(0)
    h.advance(24 * 60)
    await h.go()
    expect(h.ran).toHaveLength(1)
    expect(h.notices).toHaveLength(1)
  })

  it('a log that can not be written and an action that throws stop nothing', async () => {
    const h = harness([storage, web], () => ({ diagnosis: 'd', action: 'none' }))
    h.deps.log = () => {
      throw new Error('disk full')
    }
    await h.go()
    h.advance(11)
    await h.go()
    expect(h.notices).toHaveLength(2)
    const r = harness([web], () => ({ diagnosis: 'd', action: 'heal' }))
    r.deps.run = async () => {
      throw new Error('no such command')
    }
    await r.go()
    r.advance(11)
    await r.go()
    expect(r.notices).toHaveLength(1)
  })

  it('reads the first object when a model says it twice, and caps a long action', () => {
    const one = '{"diagnosis":"d {x} \\" }","action":"none"}'
    expect(parseAnswer(`${one}\n${one}`)).toEqual({ diagnosis: 'd {x} " }', action: 'none' })
    expect(parseAnswer({ diagnosis: 'd', action: 'x'.repeat(5000) })?.action).toHaveLength(80)
  })
})

describe('caretaker question and answers', () => {
  it('gives the model the row, its actions and masked evidence', () => {
    const text = question(
      POLICY_FOR_TEST,
      job,
      actionsFor(POLICY_FOR_TEST, 'jobs/x'),
      'password=hunter2hunter2',
    )
    expect(text).toContain('rerun-x')
    expect(text).not.toContain('heal:')
  })

  it('reads an answer with or without a fence, and turns down anything else', () => {
    expect(parseAnswer('```json\n{"diagnosis":"d","action":"none"}\n```')).toEqual({
      diagnosis: 'd',
      action: 'none',
    })
    expect(parseAnswer({ diagnosis: 'd', action: 'x' })).toEqual({ diagnosis: 'd', action: 'x' })
    expect(parseAnswer('no json here')).toBeNull()
    expect(parseAnswer({ action: 'x' })).toBeNull()
  })

  it('only permits the free tier with the synthetic drill', async () => {
    const down = { sub: async () => ({ failed: 'signed out' }) }
    const free = vi.fn(async () => '{"diagnosis":"d","action":"none"}')
    const failed = await askChain(POLICY, 'private diagnostic evidence', { ...down, free })
    expect('failed' in failed && failed.failed).toContain('signed out')
    expect(free).not.toHaveBeenCalled()
    expect(await askChain(POLICY, 'synthetic drill', { ...down, free }, true)).toEqual({
      diagnosis: 'd',
      action: 'none',
      model: POLICY.free_tier_models[0],
    })
  })

  it('can move past an unavailable subscription but stops at a policy refusal', async () => {
    const sub = vi
      .fn()
      .mockResolvedValueOnce({ failed: 'signed out' })
      .mockResolvedValueOnce({ failed: 'refused', stop: true })
      .mockResolvedValueOnce({ data: { diagnosis: 'not permitted', action: 'none' } })
    const result = await askChain({ ...POLICY, models: ['first', 'second', 'third'] }, 'diagnose', {
      sub,
      free: vi.fn(),
    })
    expect(result).toEqual({ failed: 'first: signed out; second: refused' })
    expect(sub).toHaveBeenCalledTimes(2)
  })

  it('the shipped policy gives no action any way to delete, deploy, publish or send', () => {
    for (const action of POLICY.actions) {
      const words = action.argv.join(' ')
      expect(words).not.toMatch(/\b(rm|forget|prune|deploy|rebuild|publish|digest|dadbot-digest)\b/)
      if (action.argv[0] === 'sudo')
        expect(action.argv.slice(1, 5)).toEqual(['-n', 'systemctl', '--no-ask-password', 'start'])
    }
  })
})

describe('caretaker route check', () => {
  const up = { sub: async () => ({ text: 'ready' }), free: async () => 'ready' }
  const subDown = { ...up, sub: async () => ({ failed: 'signed out' }) }
  const freeDown = {
    ...up,
    free: async () => {
      throw new Error('quota')
    },
  }
  it('says which route answers', async () => {
    expect((await routeCheck(POLICY, up)).state).toBe('ok')
    expect(await routeCheck(POLICY, subDown)).toMatchObject({
      state: 'warn',
      meaning: expect.stringContaining('signed out'),
    })
    expect(await routeCheck(POLICY, freeDown)).toMatchObject({
      state: 'warn',
      meaning: expect.stringContaining('quota'),
    })
    expect((await routeCheck(POLICY, { ...subDown, free: freeDown.free })).state).toBe('failed')
  })
})

describe('caretaker with no model', () => {
  it('still tells the owner about a serious row', async () => {
    const disk = { ...job, id: 'here/check-storage', what: 'Disk', kind: 'check' as const }
    const h = harness([disk, job], () => ({ failed: 'all down' }))
    await h.go()
    h.advance(10)
    await h.go()
    expect(h.notices.length).toBe(1)
    expect(h.notices[0]).toMatchObject({ interrupt: 'needs-you' })
  })
})

describe('caretaker deploy handling and short-lived fixing-agent wake', () => {
  const fault = {
    ...job,
    id: 'model-repair:here:digest',
    kind: 'check',
    project: 'aico',
    what: 'codex/gpt-6.3-astra',
    meaning: 'Model unavailable.',
  }

  it('sends a settled catalog fault straight to one repair agent, without asking the failed model', async () => {
    const h = harness([fault, { ...fault, id: 'model-health:here:auth' }], () => ({
      failed: 'diagnosis should not run',
    }))
    const wake = vi.fn(async () => ({ woken: true }))
    h.deps.wakeFixAgent = wake
    await h.go()
    expect(wake).not.toHaveBeenCalled()
    h.advance(POLICY.settle_minutes)
    await h.go()
    await h.go()
    expect(wake).toHaveBeenCalledTimes(1)
    expect(wake).toHaveBeenCalledWith(
      expect.objectContaining({ row: fault, project: 'aico', failedModels: [fault.what] }),
    )
    expect(h.state.calls).toBe(0)
    expect(h.state.fixWakes).toBe(1)
    expect(h.questions).toEqual([])
    expect(h.ran).toEqual([])
    expect(h.notices).toEqual([])
    expect(canWakeFixAgent(POLICY, { ...fault, shown: 'warn' })).toBe(false)
    expect(canWakeFixAgent(POLICY, { ...fault, machine_off: true })).toBe(false)
    expect(canWakeFixAgent(POLICY, { ...fault, project: 'myapp' })).toBe(false)
    expect(
      canWakeFixAgent(POLICY, {
        ...fault,
        actions: [{ kind: 'run', ref: 'sign in', owner_only: true }],
      }),
    ).toBe(false)
  })

  it('keeps one request for an unstarted model repair until a session is confirmed', async () => {
    const h = harness([fault], () => ({ failed: 'must not diagnose' }))
    const wake = vi
      .fn()
      .mockResolvedValueOnce({ woken: false, reason: 'No eligible tool' })
      .mockRejectedValueOnce(new Error('Lost response'))
      .mockResolvedValueOnce({ woken: false, alreadyRunning: true, session: 'live' })
    h.deps.wakeFixAgent = wake
    await h.go()
    h.advance(POLICY.settle_minutes)
    for (let attempt = 0; attempt < 2; attempt++) {
      await h.go()
      expect(h.state.episodes[fault.id]).toBeUndefined()
      h.advance(5)
    }
    await h.go()
    await h.go()
    expect(wake).toHaveBeenCalledTimes(3)
    expect(new Set(wake.mock.calls.map(([request]) => request.requestId)).size).toBe(1)
    expect(h.state.episodes[fault.id]?.fixAgent?.session).toBe('live')
    expect(h.state.fixWakes).toBe(0)
    expect(h.questions).toEqual([])
  })

  it('repairs a persistent model fault when both the wake budget and cooldown permit it', async () => {
    const h = harness([fault], () => ({ failed: 'must not diagnose' }))
    const wake = vi.fn(async () => ({ woken: true }))
    h.deps.wakeFixAgent = wake
    await h.go()
    h.advance(POLICY.settle_minutes)
    h.state.fixWakes = POLICY.fix_agent.max_wakes_per_day
    await h.go()
    expect(h.state.episodes[fault.id]).toBeUndefined()
    h.advance(24 * 60)
    h.state.fixCooldowns = { [fault.id]: { at: h.deps.now(), requestId: 'prior' } }
    await h.go()
    expect(h.state.episodes[fault.id]).toBeUndefined()
    expect(wake).not.toHaveBeenCalled()
    h.advance(POLICY.fix_agent.cooldown_hours * 60)
    await h.go()
    await h.go()
    expect(wake).toHaveBeenCalledTimes(1)
    expect(wake).toHaveBeenCalledWith(expect.objectContaining({ previousRequestId: 'prior' }))
    expect(h.state.fixWakes).toBe(1)
    expect(h.questions).toEqual([])
  })

  const deployRow: ProblemRow = {
    id: 'deploy:seeyousunday',
    what: 'seeyousunday deploy',
    kind: 'service',
    machine: 'ws',
    project: 'seeyousunday',
    shown: 'failed',
    meaning: 'Post-deploy health failed: http://127.0.0.1:4100/health answered 502.',
    actions: [{ kind: 'log', ref: 'aico logs seeyousunday' }],
  }

  it('shipped policy watches deploy:* rows with auto heal actions and no owner-approval gate', () => {
    expect(POLICY.ignore).not.toContain('deploy:*')
    expect(actionsFor(POLICY, 'deploy:aico').map((a) => a.id)).toContain('heal-aico')
    expect(actionsFor(POLICY, 'deploy:seeyousunday').map((a) => a.id)).toContain('heal-services')
    // No approval: owner gate on allowlisted actions.
    for (const action of POLICY.actions) {
      expect(action).not.toHaveProperty('approval')
    }
  })

  it('auto-runs allowlisted heal on deploy:* and wakes one fixing agent if verify fails', async () => {
    const wakes: FixAgentRequest[] = []
    const h = harness([deployRow], () => ({
      diagnosis: 'Service crashed after deploy; restarting once.',
      action: 'heal-services',
    }))
    h.deps.wakeFixAgent = async (req): Promise<FixAgentResult> => {
      wakes.push(req)
      return { woken: true, session: 'fix-sess-1' }
    }
    const runPass = () => pass(POLICY, h.state, h.deps)

    await runPass() // noticed
    h.advance(POLICY.settle_minutes)
    await runPass() // reads aico logs, diagnoses, auto-runs st service heal
    expect(h.ran).toContainEqual(['aico', 'logs', 'seeyousunday'])
    expect(h.ran).toContainEqual(['st', 'service', 'heal'])
    expect(wakes).toHaveLength(0)

    // Still failed after verify window -> wakes one short-lived fixing agent instead of paging phone.
    h.advance(POLICY.verify_minutes)
    await runPass()
    expect(wakes).toHaveLength(1)
    expect(wakes[0]).toMatchObject({
      project: 'seeyousunday',
      attemptedAction: 'heal-services',
      workRole: 'operations',
    })
    expect(whats(h.events)).toContain('woke-agent')
    expect(h.notices).toHaveLength(0)

    // Subsequent passes never spawn duplicate fixing agents for the same fault.
    h.advance(10)
    await runPass()
    h.advance(10)
    await runPass()
    expect(wakes).toHaveLength(1)
  })

  it('wakes a fixing agent directly when model picks none for a code regression', async () => {
    const wakes: FixAgentRequest[] = []
    const h = harness([deployRow], () => ({
      diagnosis: 'TypeError in new migration on startup; restart cannot fix it.',
      action: 'none',
    }))
    h.deps.wakeFixAgent = async (req) => {
      wakes.push(req)
      return { woken: true, session: 'fix-sess-2' }
    }
    await pass(POLICY, h.state, h.deps)
    h.advance(POLICY.settle_minutes)
    await pass(POLICY, h.state, h.deps)
    expect(wakes).toHaveLength(1)
    expect(wakes[0]?.attemptedAction).toBeUndefined()
    expect(h.notices).toHaveLength(0)
    expect(fixAgentPrompt(wakes[0] as FixAgentRequest)).toContain('Do not stay running to monitor')
  })

  it('enforces cooldown and daily cap and falls back to owner notice when wake fails or is capped', async () => {
    const wakes: FixAgentRequest[] = []
    const h = harness([deployRow], () => ({ diagnosis: 'Broken build.', action: 'none' }))
    h.state.day = new Date(1_000_000 * MIN + POLICY.settle_minutes * MIN).toISOString().slice(0, 10)
    h.state.fixWakes = POLICY.fix_agent?.max_wakes_per_day ?? 4
    h.deps.wakeFixAgent = async (req) => {
      wakes.push(req)
      return { woken: true, session: 'should-not-happen' }
    }
    await pass(POLICY, h.state, h.deps)
    h.advance(POLICY.settle_minutes)
    await pass(POLICY, h.state, h.deps)
    expect(wakes).toHaveLength(0)
    expect(whats(h.events)).toContain('limit')
    // Serious outage row still alerts the owner when daily fixing-agent budget is spent.
    expect(h.notices).toHaveLength(1)
  })

  it('dedupes when a prior fixing session is still running', async () => {
    const h = harness([deployRow], () => ({ diagnosis: 'Broken config.', action: 'none' }))
    h.deps.wakeFixAgent = async () => ({ woken: false, alreadyRunning: true, session: 'live-1' })
    await pass(POLICY, h.state, h.deps)
    h.advance(POLICY.settle_minutes)
    await pass(POLICY, h.state, h.deps)
    expect(whats(h.events)).toContain('fix-active')
    expect(h.state.fixWakes).toBe(0)
    expect(h.notices).toHaveLength(0)
  })

  it('never wakes a fixing agent for owner-only actions, backups, storage checks, or off machines', async () => {
    const ownerOnlyDeploy: ProblemRow = {
      ...deployRow,
      actions: [{ kind: 'run', ref: 'aico logins fix', owner_only: true }],
    }
    expect(canWakeFixAgent(POLICY, ownerOnlyDeploy)).toBe(false)
    expect(canWakeFixAgent(POLICY, { ...deployRow, machine_off: true })).toBe(false)
    expect(canWakeFixAgent(POLICY, { ...job, id: 'ws/backup/native/aico', kind: 'backup' })).toBe(
      false,
    )
    expect(canWakeFixAgent(POLICY, { ...job, id: 'ws/check-storage', kind: 'check' })).toBe(false)

    const wakes: FixAgentRequest[] = []
    const h = harness([ownerOnlyDeploy], () => ({
      diagnosis: 'Missing API token.',
      action: 'none',
    }))
    h.deps.wakeFixAgent = async (req) => {
      wakes.push(req)
      return { woken: true, session: 'never' }
    }
    await pass(POLICY, h.state, h.deps)
    h.advance(POLICY.settle_minutes)
    await pass(POLICY, h.state, h.deps)
    expect(wakes).toHaveLength(0)
    expect(h.notices).toHaveLength(1)
  })
})

it('observes new failures with diagnosis off and handles the pending failure once enabled', async () => {
  const h = harness([job], () => ({ diagnosis: 'Fix', action: 'rerun-x' }))
  h.deps.diagnosisEnabled = () => false
  await h.go()
  h.advance(20)
  await h.go()
  expect(h.questions).toHaveLength(0)
  expect(h.state.calls).toBe(0)
  expect(h.ran).toHaveLength(0)
  h.deps.diagnosisEnabled = () => true
  await h.go()
  expect(h.questions).toHaveLength(1)
})
