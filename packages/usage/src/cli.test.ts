// `aico usage`: bare means show, mistakes name the command and the problem, times are local with a zone.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { runUsageCli } from './cli'
import { openUsage, plansPath, putState, usageDbPath } from './db'
import { localDay } from './plans'
import { storeReading } from './readings'
import type { UsageReport } from './report'

let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'aico-usage-cli-'))
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

const NOW = Date.parse('2026-11-07T03:28:50.155Z')
const HOUR = 3_600_000

async function run(argv: string[], env: NodeJS.ProcessEnv = {}) {
  let out = ''
  let err = ''
  const code = await runUsageCli(argv, {
    out: (t) => {
      out += t
    },
    err: (t) => {
      err += t
    },
    dataDir: dir,
    home: dir,
    env,
    machine: 'm',
    statusUrl: null,
    fetch,
    now: () => new Date(NOW),
  })
  return { code, out, err }
}

function seed() {
  const db = openUsage(usageDbPath(dir))
  const event = (window_minutes: number, used_percent: number, resetsAt: number) => ({
    provider: 'opencode-go',
    window_minutes,
    observedAt: NOW - 1000,
    used_percent,
    resetsAt,
    source: 'opencode_go_usage',
    plan_type: null,
  })
  storeReading(db, event(300, 0, NOW + 5 * HOUR), 0)
  storeReading(db, event(10080, 100, NOW + 40 * HOUR), 0)
  putState(db, 'collected', { at: '2026-11-07T03:28:50.155Z', problems: {} })
  db.close()
}

it('shows by default, with local times that name their zone and no reset for an untouched window', async () => {
  seed()
  for (const argv of [[], ['show'], ['--json']]) {
    const result = await run(argv)
    expect(result.code).toBe(0)
    if (argv[0] === '--json')
      expect(JSON.parse(result.out).collected_at).toBe('2026-11-07T03:28:50.155Z')
    else {
      expect(result.out).toContain(
        'OpenCode Go usage: Used up until Nov 8, 2:28 PM EST (weekly). Windows: 5h 100% left; weekly used up until Nov 8, 2:28 PM EST.',
      )
      expect(result.out).not.toContain('5h 100% left, resets')
      expect(result.out).toContain('Collected Nov 6, 10:28 PM EST.')
      expect(result.out).not.toContain('Z.')
    }
  }
})

it('reports recent token activity with older credit draws and keeps mixed periods separate', async () => {
  seed()
  const db = openUsage(usageDbPath(dir))
  const day = (ago: number) => localDay(NOW - ago * 24 * HOUR)
  const daily = db.prepare(
    `INSERT INTO daily (day, provider, model, project, requests, input_tokens, cached_input_tokens,
                        cache_write_tokens, output_tokens, credits_drawn)
     VALUES (?, ?, 'm', ?, ?, ?, ?, ?, ?, ?)`,
  )
  daily.run(day(20), 'codex', 'old-project', 1, 5, 10, 0, 0, 40)
  daily.run(day(0), 'codex', 'aico', 3, 200, 700, 50, 100, 0)
  daily.run(day(0), 'antigravity', 'aico', 2, 500, 500, 0, 50, 0)
  daily.run(day(0), 'antigravity-3p', 'aico', 1, 70, 30, 0, 30, 0)

  const pastCredits = JSON.parse((await run(['--json'])).out) as UsageReport
  const codex = pastCredits.providers.find((provider) => provider.id === 'codex')
  expect(codex?.spend).toMatchObject({ unit: 'tokens', recorded_since: day(20) })
  expect(codex?.spend.days.at(-1)).toMatchObject({
    day: day(0),
    recorded: true,
    tokens: 350,
    cached_tokens: 700,
    requests: 3,
    credits: 0,
  })
  expect(codex?.by_project).toMatchObject({ unit: 'tokens', total: 350 })
  expect(codex?.credits_by_project).toBeUndefined()

  daily.run(day(1), 'codex', 'aico', 1, 50, 0, 0, 0, 2.5)
  db.close()
  const mixed = JSON.parse((await run(['--json'])).out) as UsageReport
  const mixedCodex = mixed.providers.find((provider) => provider.id === 'codex')
  expect(mixedCodex?.by_project).toMatchObject({ unit: 'tokens', total: 400 })
  expect(mixedCodex?.credits_by_project).toMatchObject({ unit: 'credits', total: 2.5 })
  expect(mixedCodex?.spend.days.at(-2)).toMatchObject({
    tokens: 50,
    cached_tokens: 0,
    requests: 1,
    credits: 2.5,
  })
  const agy = mixed.providers.find((provider) => provider.id === 'antigravity')
  expect(agy?.spend.days.at(-1)).toMatchObject({ tokens: 650, cached_tokens: 530, requests: 3 })
  expect(agy?.pools?.map(({ id, activity }) => [id, activity?.tokens, activity?.requests])).toEqual(
    [
      ['antigravity', 550, 2],
      ['antigravity-3p', 100, 1],
    ],
  )

  const { out } = await run(['show'])
  expect(out).toContain(
    '400 tokens, 700 cached read tokens counted separately, 4 logged requests, 2.5 credits drawn.',
  )
  expect(out).toContain('Codex by project, last 7 days (400 tokens):')
  expect(out).toContain('Gemini Models (last 7 days): 550 tokens, 2 logged requests.')
})

it('marks dates outside collection coverage as missing, including when the collection is stale', async () => {
  seed()
  const db = openUsage(usageDbPath(dir))
  putState(db, 'collected', { at: new Date(NOW - 24 * HOUR).toISOString(), problems: {} })
  db.prepare(
    `INSERT INTO daily (day, provider, model, project, requests, cached_input_tokens)
     VALUES (?, 'codex', 'm', 'aico', 1, 25)`,
  ).run(localDay(NOW - 2 * 24 * HOUR))
  db.close()

  const { providers } = JSON.parse((await run(['--json'])).out) as UsageReport
  const codex = providers.find((provider) => provider.id === 'codex')
  expect(
    codex?.spend.days
      .slice(-4)
      .map(({ recorded, tokens, cached_tokens, requests }) => [
        recorded,
        tokens,
        cached_tokens,
        requests,
      ]),
  ).toEqual([
    [false, 0, 0, 0],
    [true, 0, 25, 1],
    [true, 0, 0, 0],
    [false, 0, 0, 0],
  ])
  expect(providers.find((provider) => provider.id === 'claude')?.spend.days).toEqual([])
})

it('names the command and the problem on a mistake', async () => {
  const option = await run(['show', '--bogus'])
  expect(option.code).toBe(2)
  expect(option.err).toBe('aico usage show: unknown option --bogus (try --json)\n')
  // Bare `aico usage` does not name a subcommand the user never typed.
  expect((await run(['--bogus'])).err).toBe('aico usage: unknown option --bogus (try --json)\n')
  const command = await run(['shwo'])
  expect(command.code).toBe(2)
  expect(command.err).toBe(
    'aico usage: unknown command shwo (collect or show; aico usage --help)\n',
  )
  expect((await run(['--help'])).code).toBe(0)
  expect((await run(['collect', '--help'])).out).toContain('aico usage [show]')
})

it('collect fails on an unreadable snapshot, but not once that subscription has no plan', async () => {
  mkdirSync(join(dir, 'state', 'claude-usage'), { recursive: true })
  writeFileSync(join(dir, 'state', 'claude-usage', 'rate-limits.json'), 'not json')
  const env = { XDG_STATE_HOME: join(dir, 'state'), AICO_CODEX_SESSIONS: join(dir, 'codex') }
  const collect = await run(['collect', '--no-status'], env)
  expect(collect.code).toBe(1)
  expect(collect.out).toContain('Could not read claude')
  writeFileSync(
    plansPath(dir),
    JSON.stringify({
      plans: [
        {
          provider: 'claude',
          plan: 'max',
          monthly_usd: null,
          price_verified: false,
          evidence: null,
          effective_from: '2026-01-01T00:00:00+00:00',
          effective_to: '2026-11-06T00:00:00+00:00',
        },
      ],
      lots: [],
    }),
  )
  const ended = await run(['collect', '--no-status'], env)
  expect(ended.code).toBe(0)
  expect(ended.out).toContain('Claude no plan since')
})
