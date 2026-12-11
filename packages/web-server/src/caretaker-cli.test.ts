import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { jobEnv, type StatusRow } from '@aico/status'
import { afterEach, expect, it, vi } from 'vitest'
import { POLICY } from './caretaker'
import { runCaretakerCli, shoppingMachinePower, wakeCaretakerFixAgent } from './caretaker-cli'

vi.mock('@aico/agent', () => ({
  ask: async () => ({ outcome: { kind: 'done', text: 'ready' } }),
}))
vi.mock('@aico/video', () => ({
  generate: async () => ({ text: 'ready' }),
  silenceBound: () => async () => {},
}))

const dirs: string[] = []
afterEach(() => {
  vi.unstubAllGlobals()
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
  expect(await runCaretakerCli(['run'], { ...io, env: {} })).toBe(0)
  expect(rows[0]).not.toHaveProperty('next_run')
})

it('wakeCaretakerFixAgent dedupes live roots, routes models, and calls st aico create', async () => {
  const io = {
    out: () => {},
    err: () => {},
    baseUrl: 'http://local',
    dataDir: '/tmp/data',
    repoRoot: '/srv/workspaces/projects/aico',
    env: {},
  }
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
  expect(woken).toEqual({ woken: true, session: 'sess-new-1' })
  expect(calls[1]?.slice(0, 4)).toEqual(['st', 'aico', 'create', 'caretaker-fix-deploy-myapp-1234'])
  expect(calls[1]).toContain('--tool')
  expect(calls[1]).toContain('claude-code')
  expect(calls[1]).toContain('--project-root')
  expect(calls[1]).toContain('/srv/workspaces/projects/myapp')
})
