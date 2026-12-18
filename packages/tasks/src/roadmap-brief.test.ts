import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { planData } from '@aico/shared/project-plan'
import { describe, expect, it, vi } from 'vitest'
import { openTasksDb } from './db'
import { Registry } from './projects'
import { runPulse } from './pulse-cli'
import { projectBrief, roadmapBrief } from './roadmap-brief'

const ROADMAP = `# Demo
A small demo project that does one thing well.

## Now
- Ship the thing (plan: docs/plans/x/plan.md)
## Next
- Second
- Third
- Fourth
- Fifth (blocked: waiting on the owner)
## Later
- Someday
`

describe('startup roadmap brief', () => {
  it('bounds item text without losing plan links or blockers', () => {
    const root = mkdtempSync(join(tmpdir(), 'roadmap-brief-'))
    const suffix = ' (plan: docs/plans/x.md) (blocked: waiting on the owner)'
    writeFileSync(
      join(root, 'ROADMAP.md'),
      `# Demo\n## Now\n- ${'a'.repeat(136)}🔎${'b'.repeat(900)}${suffix}\n## Next\n- ${'x'.repeat(140)}`,
    )
    const lines = roadmapBrief(root)
    expect(lines).toContain(`- ${'a'.repeat(136)}🔎...${suffix}`)
    expect(lines).toContain(`- ${'x'.repeat(140)}`)
  })

  it('shows the overview, Now and a bounded Next; nothing without a file', () => {
    const root = mkdtempSync(join(tmpdir(), 'roadmap-brief-'))
    expect(roadmapBrief(root)).toEqual([])
    expect(roadmapBrief(null)).toEqual([])
    writeFileSync(join(root, 'ROADMAP.md'), ROADMAP)
    expect(roadmapBrief(root)).toEqual([
      'Project roadmap (ROADMAP.md, Demo):',
      'A small demo project that does one thing well.',
      'Now:',
      '- Ship the thing (plan: docs/plans/x/plan.md)',
      'Next:',
      '- Second',
      '- Third',
      '- Fourth',
      '- +1 more in ROADMAP.md',
    ])
  })

  it('aico pulse --start prints it for the project holding the session cwd', async () => {
    const root = mkdtempSync(join(tmpdir(), 'roadmap-start-'))
    mkdirSync(join(root, 'src'))
    writeFileSync(join(root, 'ROADMAP.md'), ROADMAP)
    const db = openTasksDb(':memory:')
    new Registry(db).register({ id: 'demo', root, name: 'Demo' })
    const out: string[] = []
    const io = { out: (l: string) => out.push(l), err: (l: string) => out.push(`ERR ${l}`) }
    const env = {
      HOME: root,
      AICO_DATA_DIR: mkdtempSync(join(tmpdir(), 'pulse-data-')),
    } as NodeJS.ProcessEnv
    const sources = {
      now: () => Date.now(),
      sessions: async () => [],
      docNames: async () => [],
      doc: async () => null,
      findings: () => [],
    }
    const stdin = () => JSON.stringify({ cwd: join(root, 'src'), hook_event_name: 'SessionStart' })
    expect(await runPulse(['--start'], { db, cwd: '/', env, sources, stdin }, io)).toBe(0)
    expect(out[0]).toBe('Project roadmap (ROADMAP.md, Demo):')
    expect(out).toContain('- Ship the thing (plan: docs/plans/x/plan.md)')
    out.length = 0
    expect(
      await runPulse(
        ['--start'],
        { db, cwd: '/', env, sources, stdin: () => '{"cwd":"/nowhere"}' },
        io,
      ),
    ).toBe(0)
    expect(out).toEqual([])
  })
})

it('uses local enrollment and signed open milestones for startup without a parallel file fallback', async () => {
  const root = mkdtempSync(join(tmpdir(), 'plan-brief-'))
  const config = join(root, 'records.json')
  const env = {
    AICO_PROJECT_RECORDS_CONFIG: config,
    AICO_WEB_PORT: '4123',
    AICO_WEB_URL: 'https://elsewhere.invalid',
  }
  writeFileSync(join(root, 'ROADMAP.md'), ROADMAP)
  writeFileSync(config, JSON.stringify({ projects: { demo: {} } }), { mode: 0o600 })
  const data = planData({
    title: 'Review',
    phase: 'Pilot',
    lane: 'now',
    rank: 0,
    target: '2027-04-18',
    confirmed: false,
    done: false,
  })
  data.files = ['docs/plans/pilot.md']
  const snapshot = {
    enabled: true,
    state: 'applied',
    records: [
      { kind: 'milestone', id: 'a', heads: [{ version: 'v1', data }] },
      {
        kind: 'milestone',
        id: 'b',
        heads: [{ version: 'v2', data: { ...data, title: 'Done', done: true } }],
      },
    ],
  }
  const request = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json(snapshot))
    .mockResolvedValueOnce(Response.json({ ...snapshot, records: [] }))
    .mockResolvedValueOnce(new Response(null, { status: 403 }))
    .mockRejectedValueOnce(new Error('offline'))
  const output = async (project = 'demo') =>
    (await projectBrief(project, root, env, request)).join('\n')
  expect(await output('solo')).toContain('Ship the thing')
  expect(request).not.toHaveBeenCalled()
  const lines = await output()
  expect(request).toHaveBeenCalledWith('http://127.0.0.1:4123/api/projects/demo/records', {
    redirect: 'error',
  })
  expect(lines).toContain('st -P demo plan show')
  expect(lines).toContain('Review')
  expect(lines).toContain('2027-04-18 · Pilot · docs/plans/pilot.md')
  expect(lines).not.toMatch(/Ship the thing|Done/)
  expect(await output()).toContain('Now: nothing listed')
  expect(await output()).toContain('Shared Plan unavailable')
  expect(await output()).toContain('Shared Plan unavailable')
})
