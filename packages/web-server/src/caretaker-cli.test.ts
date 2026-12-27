import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { modelActivity, saveAutomaticAi } from '@aico/agent'
import { jobEnv, type StatusRow } from '@aico/status'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { POLICY } from './caretaker'
import { runCaretakerCli, shoppingMachinePower, wakeCaretakerFixAgent } from './caretaker-cli'

const { ask, recordModelHealth, generate } = vi.hoisted(() => ({
  ask: vi.fn().mockResolvedValue({ outcome: { kind: 'done', text: 'ready' } }),
  recordModelHealth: vi.fn(),
  generate: vi.fn().mockResolvedValue({ text: 'ready' }),
}))
vi.mock('@aico/agent', async (original) => ({
  ...(await original<typeof import('@aico/agent')>()),
  ask,
  recordModelHealth,
}))
vi.mock('@aico/video', () => ({
  generate,
  silenceBound: () => async () => {},
}))

const dirs: string[] = []
afterEach(() => {
  vi.unstubAllGlobals()
  vi.clearAllMocks()
  vi.restoreAllMocks()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

it('reads guest power separately from workflow failures and preserves unknown', async () => {
  const fetcher = vi.fn(
    async () =>
      new Response(
        JSON.stringify({
          failure: null,
          items: [
            { machine: 'shopping-vm', state: 'running' },
            { machine: 'sleeping-vm', state: 'stopped' },
          ],
        }),
      ),
  )
  vi.stubGlobal('fetch', fetcher)
  expect(await shoppingMachinePower('http://local', 'shopping-vm')).toBe('on')
  expect(await shoppingMachinePower('http://local', 'sleeping-vm')).toBe('off')
  expect(await shoppingMachinePower('http://local', 'missing-vm')).toBe('unknown')
  fetcher.mockImplementation(
    async () =>
      new Response(
        JSON.stringify({
          failure: 'unreachable',
          items: [{ machine: 'shopping-vm', state: 'running' }],
        }),
      ),
  )
  expect(await shoppingMachinePower('http://local', 'shopping-vm')).toBe('unknown')
})

it('reports the caretaker and route-check deadlines from its scheduled interval', async () => {
  const now = Date.parse('2026-11-08T20:00:00Z')
  vi.spyOn(Date, 'now').mockReturnValue(now)
  const dataDir = mkdtempSync(join(tmpdir(), 'aico-caretaker-schedule-'))
  dirs.push(dataDir)
  const rows: StatusRow[] = []
  vi.stubGlobal('fetch', async (_url: unknown, init?: RequestInit) => {
    if (init?.body) rows.push(...JSON.parse(String(init.body)))
    return new Response(JSON.stringify({ rows: [] }))
  })
  const io = {
    out: () => {},
    err: () => {},
    baseUrl: 'http://local',
    dataDir,
    repoRoot: dataDir,
    projects: [],
    env: jobEnv('caretaker', now + 5 * 60_000, 5, 'caretaker-execution'),
  }
  expect(await runCaretakerCli(['run'], io)).toBe(0)
  expect(rows.find((row) => row.id.endsWith('/caretaker'))).toMatchObject({
    next_run: new Date(now + 5 * 60_000).toISOString(),
    run_by: 'jobs/caretaker',
    run_id: 'caretaker-execution',
  })
  expect(rows.find((row) => row.id.endsWith('/model-routes'))).toMatchObject({
    next_run: new Date(now + 5 * 60_000 + POLICY.route_check_hours * 3600_000).toISOString(),
    run_by: 'jobs/caretaker',
    run_id: 'caretaker-execution',
  })
  rows.length = 0
  const stamp = () => statSync(join(dataDir, 'caretaker', 'state.json')).ino
  const before = stamp()
  expect(await runCaretakerCli(['run'], { ...io, env: {} })).toBe(0)
  expect(rows[0]).not.toHaveProperty('next_run')
  expect(stamp()).toBe(before)
  expect(ask).toHaveBeenCalledTimes(1)
  expect(ask.mock.calls[0][0].model).toBe('gemini-4-carbon-low')
  expect(generate).toHaveBeenCalledTimes(1)
})

it('clears a legacy model warning when the original job reports recovery', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'aico-caretaker-job-'))
  dirs.push(dataDir)
  const directory = join(dataDir, 'caretaker')
  mkdirSync(directory)
  const now = new Date()
  const job = {
    id: 'jobs/usage-collect',
    what: 'Usage collection',
    shown: 'ok',
    kind: 'job',
    machine: 'here',
  }
  writeFileSync(
    join(directory, 'state.json'),
    JSON.stringify({
      day: now.toISOString().slice(0, 10),
      said: ['no-model'],
      routesAt: now.getTime(),
    }),
  )
  writeFileSync(
    join(directory, 'log.jsonl'),
    JSON.stringify({
      at: now.toISOString(),
      what: 'no-model',
      row: job.id,
      text: 'No model answered.',
    }) + '\n',
  )
  const rows: StatusRow[] = []
  vi.stubGlobal('fetch', async (_url: unknown, init?: RequestInit) => {
    if (init?.body) rows.push(...JSON.parse(String(init.body)))
    return Response.json({ rows: [job] })
  })
  expect(await runCaretakerCli(['run'], { ...io, dataDir })).toBe(0)
  expect(rows[0]).toMatchObject({
    state: 'ok',
    meaning: expect.stringContaining('Usage collection recovered'),
  })
})

it('keeps an unattributed model warning until a successful diagnosis', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'aico-caretaker-recovered-'))
  dirs.push(dataDir)
  const directory = join(dataDir, 'caretaker')
  mkdirSync(directory)
  const now = new Date()
  const day = now.toISOString().slice(0, 10)
  const saved = { day, said: ['no-model'], routesAt: now.getTime() }
  writeFileSync(join(directory, 'state.json'), JSON.stringify(saved))
  const rows: StatusRow[] = []
  vi.stubGlobal('fetch', async (_url: unknown, init?: RequestInit) => {
    if (init?.body) rows.push(...JSON.parse(String(init.body)))
    return Response.json({ rows: [] })
  })
  let log = ''
  for (const what of ['no-model', 'diagnosed', 'woke-agent', 'no-model']) {
    log += `${JSON.stringify({ at: now.toISOString(), what, text: what })}\n`
    writeFileSync(join(directory, 'log.jsonl'), log)
    expect(await runCaretakerCli(['run'], { ...io, dataDir })).toBe(0)
  }
  expect(rows.map((row) => row.state)).toEqual(['warn', 'ok', 'ok', 'warn'])
})

const io = {
  out: () => {},
  err: () => {},
  baseUrl: 'http://local',
  dataDir: '/tmp/data',
  repoRoot: '/srv/workspaces/projects/aico',
  projects: [],
  env: {},
}
it.each(['success', 'before', 'after'])(
  'tracks diagnosis dispatch across local preflight and errors (%s)',
  async (when) => {
    const dataDir = mkdtempSync(join(tmpdir(), 'aico-preflight-'))
    dirs.push(dataDir)
    const directory = join(dataDir, 'caretaker')
    mkdirSync(directory)
    const rows = ['missing', 'restricted', 'aico'].map((project) => ({
      id: project === 'aico' ? 'jobs/usage-collect' : 'deploy:' + project,
      project,
      what: 'Test',
      kind: 'job',
      machine: 'ws',
      shown: 'failed',
    }))
    const file = join(directory, 'state.json')
    writeFileSync(
      file,
      JSON.stringify({
        routesAt: Date.now(),
        seen: Object.fromEntries(
          rows.map((r) => [r.id, Date.now() - POLICY.settle_minutes * 60000]),
        ),
      }),
    )
    vi.stubGlobal('fetch', async (url: string) =>
      String(url).includes('/api/agent-tools')
        ? Response.json([
            { slug: 'codex', enabled: true, launchable: true, accepts_first_message: true },
          ])
        : Response.json({ rows }),
    )
    const run = vi.fn(async (argv: string[]) => ({
      code: 0,
      output: JSON.stringify({
        rows: [{ ...choice('codex', 'gpt-6.3-astra'), allowed: !argv.includes('restricted') }],
      }),
    }))
    ask.mockImplementationOnce(async (_, deps) => {
      if (when === 'before') throw new Error('Local input error')
      deps.onDispatch?.()
      if (when === 'after') throw new Error('Transport error')
      return { outcome: { kind: 'done', data: { diagnosis: 'Observed', action: 'none' } } }
    })
    saveAutomaticAi(dataDir, { repairs: false })
    const projects = [{ id: 'restricted', root: '/tmp/restricted' }]
    expect(await runCaretakerCli(['run'], { ...io, dataDir, run, projects })).toBe(0)
    expect(run.mock.calls.map(([argv]) => argv[argv.indexOf('--project') + 1])).toEqual([
      'restricted',
      'aico',
    ])
    expect(ask).toHaveBeenCalledTimes(1)
    const state = JSON.parse(readFileSync(file, 'utf8'))
    expect(state.calls).toBe(when === 'before' ? 0 : 1)
    if (when === 'success') expect(state.askAfter).toBeUndefined()
  },
)
it('reports a failed route lookup without collecting logs or charging a diagnosis', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'aico-no-routes-'))
  dirs.push(dataDir)
  const directory = join(dataDir, 'caretaker')
  mkdirSync(directory)
  const job = {
    id: 'jobs/usage-collect',
    kind: 'job',
    what: 'Usage',
    machine: 'ws',
    shown: 'failed',
    project: 'aico',
    actions: [{ kind: 'log', ref: 'aico logs aico-usage' }],
  }
  const file = join(directory, 'state.json')
  writeFileSync(
    file,
    JSON.stringify({
      routesAt: Date.now(),
      seen: { [job.id]: Date.now() - POLICY.settle_minutes * 60000 },
    }),
  )
  const sent: StatusRow[] = []
  vi.stubGlobal('fetch', async (_url: unknown, init?: RequestInit) => {
    if (init?.body) sent.push(...JSON.parse(String(init.body)))
    return Response.json({ rows: [job] })
  })
  const run = vi.fn(async (_argv: string[]) => ({ code: 1, output: '' }))
  for (let i = 0; i < 2; i++)
    expect(await runCaretakerCli(['run'], { ...io, run, dataDir })).toBe(0)
  expect(sent.at(-1)?.state).toBe('warn')
  expect(JSON.parse(readFileSync(file, 'utf8')).calls).toBe(0)
  expect(run.mock.calls.map(([args]) => args[0])).toEqual(['st'])
  expect(ask).not.toHaveBeenCalled()
})
it('does not display yesterday’s limit as today’s status after the normal reset', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'aico-rollover-'))
  dirs.push(dataDir)
  const directory = join(dataDir, 'caretaker')
  mkdirSync(directory)
  writeFileSync(
    join(directory, 'state.json'),
    JSON.stringify({
      routesAt: Date.now(),
      day: '2020-01-01',
      said: ['limit:calls'],
      calls: POLICY.max_model_calls_per_day,
    }),
  )
  writeFileSync(
    join(directory, 'log.jsonl'),
    JSON.stringify({
      at: '2020-01-01T15:00:00Z',
      what: 'limit',
      text: 'Daily limit on model calls reached.',
    }),
  )
  const sent: StatusRow[] = []
  vi.stubGlobal('fetch', async (_url: unknown, init?: RequestInit) => {
    if (init?.body) sent.push(...JSON.parse(String(init.body)))
    return Response.json({ rows: [] })
  })
  expect(await runCaretakerCli(['run'], { ...io, dataDir })).toBe(0)
  expect(sent).toMatchObject([{ state: 'ok', meaning: 'The daily budget has reset.' }])
  const at = new Date().toISOString()
  writeFileSync(
    join(directory, 'state.json'),
    JSON.stringify({
      routesAt: Date.now(),
      day: at.slice(0, 10),
      said: ['limit:calls'],
      calls: POLICY.max_model_calls_per_day,
    }),
  )
  writeFileSync(
    join(directory, 'log.jsonl'),
    [
      { at, what: 'limit', text: 'Daily limit on model calls reached.' },
      { at, what: 'cleared', text: 'Backup recovered.' },
    ]
      .map((event) => JSON.stringify(event))
      .join('\n'),
  )
  expect(await runCaretakerCli(['run'], { ...io, dataDir })).toBe(0)
  expect(sent.at(-1)).toMatchObject({
    state: 'warn',
    meaning: expect.stringContaining('Daily limit on model calls reached.'),
  })
  expect(ask).not.toHaveBeenCalled()
})

const baseReq = {
  requestId: 'caretaker-fix-deploy-myapp-1234',
  row: {
    id: 'deploy:myapp',
    what: 'myapp deploy',
    kind: 'service',
    machine: 'ws',
    project: 'myapp',
    shown: 'failed',
    meaning: 'HTTP 502',
  },
  project: 'myapp',
  diagnosis: 'Crash on boot.',
  logs: 'Error: boom',
  workRole: 'operations',
}

function available(...slugs: string[]) {
  vi.stubGlobal('fetch', async () =>
    Response.json(
      slugs.map((slug) => ({ slug, enabled: true, launchable: true, accepts_first_message: true })),
    ),
  )
}

const choice = (tool: string, model: string, status = 'ok') => ({
  tool,
  model,
  use: true,
  launchable: true,
  allowed: true,
  usage: { status },
})

it('previews the project routes without launching, ignoring ineligible and unrelated tools', async () => {
  available('pi', 'agy', 'codex', 'claude-code')
  const rows = [
    choice('unrelated', 'unknown'),
    choice('pi', 'opencode-go/deepseek-v4.1-flash'),
    choice('claude-code', 'sonnet', 'no_plan'),
    { ...choice('codex', 'gpt-6.3-astra'), effort: 'xhigh' },
    choice('antigravity', 'gemini-4-neon'),
  ]
  const run = vi.fn(async (_argv: string[]) => ({ code: 0, output: JSON.stringify({ rows }) }))
  let text = ''
  const preview = {
    ...io,
    run,
    out: (line: string) => {
      text += line
    },
  }
  expect(await runCaretakerCli(['routes', 'myapp'], preview)).toBe(0)
  expect(run.mock.calls).toEqual([
    [['st', 'models', 'route', '--role', 'operations', '--project', 'myapp', '--json']],
  ])
  expect(text).toContain('Diagnosis first tries gemini-4-carbon-low')
  expect(text).toContain('then codex/gpt-6.2-sol')
  expect(text).toContain('Repair first uses agy gemini-4-neon')
  expect(text).toContain('codex gpt-6.3-astra xhigh')
  expect(text).toContain('pi opencode-go/deepseek-v4.1-flash')
  expect(text).not.toContain('sonnet')
})

it('honors project model pins and never substitutes for unknown routes', async () => {
  available('codex', 'agy', 'pi')
  const rows = [
    { ...choice('codex', 'gpt-6.3-astra'), project_default: 'aico' },
    { ...choice('antigravity', 'gemini-4-neon-medium'), project_default: 'aico' },
    { ...choice('pi', 'unknown'), project_default: 'aico' },
  ]
  const out = vi.fn()
  const run = async () => ({ code: 0, output: JSON.stringify({ rows }) })
  expect(await runCaretakerCli(['routes'], { ...io, run, out })).toBe(0)
  expect(out).toHaveBeenCalledWith(
    'Diagnosis first tries gemini-4-neon-medium, then codex/gpt-6.3-astra.\n',
  )
  expect(out).toHaveBeenCalledWith('Repair first uses codex gpt-6.3-astra.\n')
})

it.each(['model_unknown', 'no_model', 'used_up', 'model_denied', 'egress_denied'])(
  'diagnoses within the project and respects %s when choosing another subscription',
  async (reason) => {
    const dataDir = mkdtempSync(join(tmpdir(), 'aico-caretaker-fallback-'))
    dirs.push(dataDir)
    const job = {
      id: 'jobs/usage-collect',
      project: 'myapp',
      what: 'Usage',
      kind: 'job',
      machine: 'ws',
      shown: 'failed',
    }
    const directory = join(dataDir, 'caretaker')
    mkdirSync(directory)
    writeFileSync(
      join(directory, 'state.json'),
      JSON.stringify({
        routesAt: Date.now(),
        seen: { [job.id]: Date.now() - POLICY.settle_minutes * 60_000 },
      }),
    )
    vi.stubGlobal('fetch', async (url: string) =>
      String(url).includes('/api/agent-tools')
        ? Response.json(
            ['codex', 'agy'].map((slug) => ({
              slug,
              enabled: true,
              launchable: true,
              accepts_first_message: true,
            })),
          )
        : Response.json({ rows: [job] }),
    )
    const choices = [
      choice('antigravity', 'gemini-4-neon-medium'),
      choice('codex', 'gpt-6.3-astra'),
    ]
    const run = vi.fn(async (_argv: string[]) => ({
      code: 0,
      output: JSON.stringify({ rows: choices }),
    }))
    const stop = reason.endsWith('_denied')
    ask.mockImplementationOnce(async ({ model, health }) => {
      if (!stop) health.push({ model, issue: reason === 'used_up' ? 'quota' : 'missing' })
      return { outcome: { kind: 'refused', reason, detail: 'private provider text' } }
    })
    if (!stop)
      ask.mockImplementationOnce(async ({ model, health }) => {
        health.push({ model, issue: null })
        return {
          outcome: {
            kind: 'done',
            data: { diagnosis: 'Retry once.', action: 'rerun-usage-collect' },
          },
        }
      })
    const out = vi.fn()
    const projects = [{ id: 'myapp', root: '/tmp/myapp' }]
    const err = vi.fn()
    const result = await runCaretakerCli(['run'], { ...io, run, out, projects, dataDir, err })
    expect(err.mock.calls).toEqual([])
    expect(result).toBe(0)
    expect(ask.mock.calls[0][0]).toMatchObject({
      model: 'gemini-4-carbon-low',
      cwd: '/tmp/myapp',
      role: 'operations',
      schema: { additionalProperties: false },
    })
    expect(ask).toHaveBeenCalledTimes(stop ? 1 : 2)
    expect(generate).not.toHaveBeenCalled()
    expect(JSON.stringify(out.mock.calls)).not.toContain('private provider text')
    if (stop) {
      const state = JSON.parse(readFileSync(join(directory, 'state.json'), 'utf8'))
      expect(state.calls).toBe(0)
      expect(state.askAfter).toBeUndefined()
      expect(run).toHaveBeenCalledTimes(1)
      expect(recordModelHealth).not.toHaveBeenCalled()
    } else {
      expect(ask.mock.calls[1][0]).toMatchObject({
        model: 'codex/gpt-6.2-sol',
        effort: 'low',
        codexSubscription: true,
        cwd: '/tmp/myapp',
      })
      expect(run.mock.calls[1][0]).toEqual(['aico', 'routines', 'run', 'usage-collect'])
      expect(recordModelHealth).toHaveBeenCalledTimes(1)
      expect(recordModelHealth.mock.calls[0][1]).toHaveLength(2)
    }
  },
)

it('excludes the failing model and its aliases when starting a repair session', async () => {
  available('codex', 'agy')
  const rows = [choice('codex', 'gpt-6.3-astra'), choice('antigravity', 'gemini-4-neon-medium')]
  const run = vi.fn(async (argv: string[]) => ({
    code: 0,
    output: argv[1] === 'models' ? JSON.stringify({ rows }) : '{}',
  }))
  const request = {
    ...baseReq,
    project: 'aico',
    row: {
      ...baseReq.row,
      project: 'aico',
      id: 'model-repair:ws:digest',
      kind: 'check',
      what: 'codex/gpt-6.3-astra',
    },
  }
  expect(await wakeCaretakerFixAgent(io, request, run)).toMatchObject({ woken: true, tool: 'agy' })
  expect(run.mock.calls[1][0]).toContain('gemini-4-neon-medium')
  expect(
    await wakeCaretakerFixAgent(io, { ...request, failedModels: ['codex-astra', 'neon'] }, run),
  ).toMatchObject({ woken: false })
  expect(run).toHaveBeenCalledTimes(3)
})

it('never launches the UI default on missing, disallowed, or unreadable routes', async () => {
  vi.stubGlobal('fetch', async () => Response.json({ defaultSlug: 'codex' }))
  for (const output of [
    'invalid',
    '{"rows":[]}',
    JSON.stringify({ rows: [choice('codex', 'gpt-6.3-astra', 'unknown')] }),
  ]) {
    const run = vi.fn(async (_argv: string[]) => ({ code: 0, output }))
    const result = await wakeCaretakerFixAgent(io, baseReq, run, [
      { id: 'myapp', root: '/tmp/myapp' },
    ])
    expect(result.woken).toBe(false)
    expect(run).toHaveBeenCalledTimes(1)
  }
})

it('uses the eligible installed repair tool, skipping unavailable, disallowed and spent choices', async () => {
  available('agy', 'pi', 'claude-code')
  const rows = [
    choice('codex', 'gpt-6.3-astra'),
    { ...choice('claude-code', 'sonnet'), use: false },
    choice('pi', 'opencode-go/example', 'on_credits'),
    choice('antigravity', 'gemini-4-neon'),
  ]
  const launches: string[][] = []
  const result = await wakeCaretakerFixAgent(
    io,
    baseReq,
    async (argv) => {
      if (argv[1] === 'models') return { code: 0, output: JSON.stringify({ rows }) }
      launches.push(argv)
      return { code: 0, output: '{"hostIdentity":"sess-gemini"}' }
    },
    [{ id: 'myapp', root: '/tmp/myapp' }],
  )
  expect(launches).toHaveLength(1)
  expect(launches[0]).toEqual(expect.arrayContaining(['--tool', 'agy', '--model', 'gemini-4-neon']))
  expect(result).toMatchObject({ woken: true, model: 'gemini-4-neon', session: 'sess-gemini' })
})

it('wakeCaretakerFixAgent dedupes live roots, routes models, and calls st aico create', async () => {
  available('claude-code')
  // Live prior root -> deduped without launching a second agent.
  const liveCalls: string[][] = []
  const liveRes = await wakeCaretakerFixAgent(
    io,
    { ...baseReq, previousRequestId: 'caretaker-fix-deploy-myapp-1000' },
    async (argv) => {
      liveCalls.push(argv)
      return { code: 0, output: JSON.stringify({ status: 'running', hostIdentity: 'sess-prev' }) }
    },
    [{ id: 'myapp', root: '/srv/workspaces/projects/myapp' }],
  )
  expect(liveRes).toEqual({ woken: false, alreadyRunning: true, session: 'sess-prev' })
  expect(liveCalls).toEqual([['st', 'aico', 'root', 'status', 'caretaker-fix-deploy-myapp-1000']])

  // Missing project root -> refuses cleanly.
  const missingRes = await wakeCaretakerFixAgent(
    io,
    baseReq,
    async () => ({ code: 0, output: '{}' }),
    [],
  )
  expect(missingRes.woken).toBe(false)
  expect(missingRes.reason).toContain('no local root')

  // Fresh wake -> routes model and invokes st aico create.
  const calls: string[][] = []
  const woken = await wakeCaretakerFixAgent(
    io,
    baseReq,
    async (argv) => {
      calls.push(argv)
      if (argv[1] === 'models') {
        return {
          code: 0,
          output: JSON.stringify({
            rows: [
              {
                tool: 'claude-code',
                model: 'claude-sonnet-4-6',
                effort: 'medium',
                use: true,
                allowed: true,
                launchable: true,
                usage: { status: 'ok' },
              },
            ],
          }),
        }
      }
      return { code: 0, output: JSON.stringify({ hostIdentity: 'sess-new-1' }) }
    },
    [{ id: 'myapp', root: '/srv/workspaces/projects/myapp' }],
  )
  expect(woken).toEqual({
    woken: true,
    session: 'sess-new-1',
    tool: 'claude-code',
    model: 'claude-sonnet-4-6',
  })
  expect(calls[1]?.slice(0, 4)).toEqual(['st', 'aico', 'create', 'caretaker-fix-deploy-myapp-1234'])
  expect(calls[1]).toContain('--tool')
  expect(calls[1]).toContain('claude-code')
  expect(calls[1]).toContain('--project-root')
  expect(calls[1]).toContain('/srv/workspaces/projects/myapp')
})

beforeEach(() => {
  io.dataDir = mkdtempSync(join(tmpdir(), 'caretaker-agent-test-'))
  dirs.push(io.dataDir)
})

it('keeps the Status pass alive without probes, diagnosis or new launches', async () => {
  saveAutomaticAi(io.dataDir, { repairs: false, diagnosis: false, providerChecks: false })
  const posted: StatusRow[] = []
  vi.stubGlobal('fetch', async (_url: unknown, init?: RequestInit) => {
    if (init?.body) posted.push(...JSON.parse(String(init.body)))
    return new Response(JSON.stringify({ rows: [] }))
  })
  expect(await runCaretakerCli(['run'], { ...io, projects: [] })).toBe(0)
  expect(posted.map((row) => row.what)).toEqual(['Caretaker'])
  expect(ask).not.toHaveBeenCalled()
  expect(generate).not.toHaveBeenCalled()
  expect(modelActivity(io.dataDir, 0).rows).toEqual([])
  available('agy')
  const run = vi.fn(async () => ({
    code: 0,
    output: JSON.stringify({ rows: [choice('antigravity', 'gemini-4-neon')] }),
  }))
  expect(
    await wakeCaretakerFixAgent(io, baseReq, run, [{ id: 'myapp', root: '/tmp/myapp' }]),
  ).toMatchObject({ woken: false, reason: 'Automatic repairs are off' })
  expect(run).toHaveBeenCalledTimes(1)
})

it('rechecks the provider switch before contacting a second service in the same pass', async () => {
  vi.stubGlobal('fetch', async () => Response.json({ rows: [] }))
  ask.mockImplementationOnce(async () => {
    saveAutomaticAi(io.dataDir, { providerChecks: false })
    return { outcome: { kind: 'done', text: 'ready' } }
  })
  expect(await runCaretakerCli(['run'], { ...io, projects: [] })).toBe(0)
  expect(ask).toHaveBeenCalledTimes(1)
  expect(generate).not.toHaveBeenCalled()
})

const recoveryCases = [
  ['agy', 'coverage'],
  ['codex', 'coverage'],
  ['agy', 'production-d1'],
  ['codex', 'd1'],
] as const
it.each(recoveryCases)(
  'uses an approved available recovery model on %s for SeeYouSunday job %s',
  async (selected, job) => {
    available(selected)
    const project = 'seeyousunday'
    const wake = {
      ...baseReq,
      project,
      row: { ...baseReq.row, project, kind: 'job', id: `jobs/seeyousunday-${job}` },
    }
    const launches: string[][] = []
    const result = await wakeCaretakerFixAgent(
      io,
      wake,
      async (argv) => {
        if (argv[1] === 'models') {
          const tool = argv[argv.indexOf('--tool') + 1]
          const model = argv[argv.indexOf('--model') + 1]
          return {
            code: 0,
            output: JSON.stringify({
              rows: [choice(tool === 'agy' ? 'antigravity' : 'codex', model)],
            }),
          }
        }
        launches.push(argv)
        return { code: 0, output: '{"hostIdentity":"synthetic"}' }
      },
      [{ id: project, root: '/tmp/seeyousunday' }],
    )
    expect(result).toMatchObject({
      woken: true,
      tool: selected,
      model: selected === 'agy' ? 'gemini-4-neon-xhigh' : 'gpt-6.3-astra',
    })
    expect(launches[0]?.[4]).toContain('ops/backups.md')
    expect(launches[0]?.[4]).not.toContain(baseReq.logs)
  },
)
