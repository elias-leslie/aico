// Antigravity (`agy usage --json` + local transcripts): verifies real multi-pool JSON
// parsing (Gemini Models + Claude and GPT models), tabular text parsing, error states,
// incremental transcript collection with workspace/worktree attribution, and privacy.

import { appendFileSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDatabase } from '@aico/store'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { collectAgyCli, collectAgyUsage, parseAgyUsage, parseAgyUsagePools } from './agy'
import { agyPoolProviderForModel, collectAgyTranscripts } from './agy-transcripts'
import { collect } from './collect'
import { openUsage, usageDbPath } from './db'
import { latestReadings, loadFacts } from './facts'
import { usageReport } from './report'
import { brief, spendRows } from './spend'

const NOW_ISO = '2026-12-11T13:10:00.000Z'
const NOW = Date.parse(NOW_ISO)

const REAL_AGY_JSON = JSON.stringify({
  conversation_id: '',
  status: 'SUCCESS',
  response:
    'Gemini Models\tWeekly Limit Remaining\t100%\t2026-12-18T12:55:03Z\n' +
    'Gemini Models\tFive Hour Limit Remaining\t98%\t2026-12-11T17:55:03Z\n' +
    'Claude and GPT models\tWeekly Limit Remaining\t100%\t\n' +
    'Claude and GPT models\tFive Hour Limit Remaining\t100%\t\n',
  duration_seconds: 0,
  num_turns: 0,
  usage: {
    input_tokens: 0,
    output_tokens: 0,
    thinking_tokens: 0,
    cache_read_tokens: 0,
    total_tokens: 0,
  },
  command: {
    name: 'usage',
    data: {
      description: 'Within each group, models share a weekly limit and a 5-hour limit.',
      groups: [
        {
          name: 'Gemini Models',
          description:
            'Models within this group: Gemini 4 Neon, Gemini 4 Carbon, Gemini 4 Hydrogen',
          buckets: [
            {
              id: 'gemini-weekly',
              name: 'Weekly Limit Remaining',
              window: 'weekly',
              remaining_fraction: 0.9951553344726562,
              reset_time: '2026-12-18T12:55:03Z',
            },
            {
              id: 'gemini-5h',
              name: 'Five Hour Limit Remaining',
              window: '5h',
              remaining_fraction: 0.9821060299873352,
              reset_time: '2026-12-11T17:55:03Z',
            },
          ],
        },
        {
          name: 'Claude and GPT models',
          description: 'Models within this group: Claude Opus 5.5, Claude Sonnet 5.5',
          buckets: [
            {
              id: '3p-weekly',
              name: 'Weekly Limit Remaining',
              window: 'weekly',
              remaining_fraction: 1,
            },
            {
              id: '3p-5h',
              name: 'Five Hour Limit Remaining',
              window: '5h',
              remaining_fraction: 1,
            },
          ],
        },
      ],
    },
  },
})

const REAL_AGY_TEXT = `Quota:
Gemini Models          Weekly Limit Remaining     99%   2026-12-18 07:55 EST
Gemini Models          Five Hour Limit Remaining  98%   2026-12-11 12:55 EST
Claude and GPT models  Weekly Limit Remaining     65%   2026-12-17 09:00 EST
Claude and GPT models  Five Hour Limit Remaining  100%  
`

let dir: string
let home: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'aico-agy-usage-'))
  home = join(dir, 'home')
  mkdirSync(home)
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

describe('parseAgyUsagePools', () => {
  it('parses real agy usage --json into distinct Gemini and Claude/GPT pools', () => {
    const pools = parseAgyUsagePools(REAL_AGY_JSON)
    expect(pools).toHaveLength(2)
    expect(pools[0]).toEqual({
      provider: 'antigravity',
      name: 'Gemini Models',
      description: 'Models within this group: Gemini 4 Neon, Gemini 4 Carbon, Gemini 4 Hydrogen',
      windows: [
        {
          windowMinutes: 300,
          usedPercent: 1.79,
          resetsAtMs: Date.parse('2026-12-11T17:55:03Z'),
        },
        {
          windowMinutes: 10_080,
          usedPercent: 0.48,
          resetsAtMs: Date.parse('2026-12-18T12:55:03Z'),
        },
      ],
    })
    expect(pools[1]).toEqual({
      provider: 'antigravity-3p',
      name: 'Claude and GPT models',
      description: 'Models within this group: Claude Opus 5.5, Claude Sonnet 5.5',
      windows: [
        { windowMinutes: 300, usedPercent: 0, resetsAtMs: null },
        { windowMinutes: 10_080, usedPercent: 0, resetsAtMs: null },
      ],
    })
    // Backwards-compatible parseAgyUsage returns the primary Gemini pool windows.
    expect(parseAgyUsage(REAL_AGY_JSON)).toEqual(pools[0]?.windows)
  })

  it('parses real agy usage tabular plain text for both pools', () => {
    const pools = parseAgyUsagePools(REAL_AGY_TEXT)
    expect(pools.map((p) => p.provider)).toEqual(['antigravity', 'antigravity-3p'])
    expect(pools[0]?.windows).toEqual([
      { windowMinutes: 300, usedPercent: 2, resetsAtMs: Date.parse('2026-12-11 12:55 EST') },
      { windowMinutes: 10_080, usedPercent: 1, resetsAtMs: Date.parse('2026-12-18 07:55 EST') },
    ])
    expect(pools[1]?.windows).toEqual([
      { windowMinutes: 300, usedPercent: 0, resetsAtMs: null },
      { windowMinutes: 10_080, usedPercent: 35, resetsAtMs: Date.parse('2026-12-17 09:00 EST') },
    ])
  })

  it('rejects non-SUCCESS status JSON payloads', () => {
    expect(parseAgyUsagePools(JSON.stringify({ status: 'ERROR', error: 'Not logged in' }))).toEqual(
      [],
    )
  })
})

describe('collectAgyCli and multi-pool reporting', () => {
  it('stores all 4 windows across both pools, reports them separately, and handles mixed exhaustion', async () => {
    const db = openUsage(usageDbPath(dir))
    try {
      const done = await collect(db, {
        dataDir: dir,
        home,
        env: { XDG_STATE_HOME: join(home, 'state'), AICO_CODEX_SESSIONS: join(home, 'codex') },
        fetch: (async () => new Response('{}', { status: 500 })) as typeof fetch,
        now: NOW,
        plans: { plans: [], lots: [] },
        runAgyUsage: async () => REAL_AGY_JSON,
      })
      expect(done.failed).toEqual([])
      expect(done.problems.antigravity).toBeUndefined()

      const readings = latestReadings(db, NOW_ISO)
      expect(readings.map((r) => [r.provider, r.window_minutes, r.used_percent])).toEqual([
        ['antigravity', 300, 1.79],
        ['antigravity', 10_080, 0.48],
        ['antigravity-3p', 300, 0],
        ['antigravity-3p', 10_080, 0],
      ])

      const facts = loadFacts(db, { plans: [], lots: [] }, NOW_ISO)
      const spendIn = {
        facts,
        plans: { plans: [], lots: [] },
        machine: 'm',
        now: NOW_ISO,
        collectedAt: done.at,
        problems: done.problems,
      }
      const agyRow = spendRows(spendIn).find((r) => r.id === 'usage/antigravity')
      expect(agyRow?.state).toBe('ok')
      expect(agyRow?.meaning).toContain('Gemini Models: 5h 98.2% left')
      expect(agyRow?.meaning).toContain('Claude and GPT models: 5h 100% left; weekly 100% left')
      expect(brief({ id: 'antigravity', name: 'Antigravity' }, spendIn)).toBe(
        'Antigravity Gemini 98.2% 5h left, Claude and GPT 100% 5h left',
      )

      // Now simulate Claude/GPT pool exhausted while Gemini Models still has room.
      const mixedJson = JSON.stringify({
        status: 'SUCCESS',
        command: {
          name: 'usage',
          data: {
            groups: [
              {
                name: 'Gemini Models',
                buckets: [
                  {
                    id: 'gemini-5h',
                    window: '5h',
                    remaining_fraction: 0.9,
                    reset_time: '2026-12-11T17:55:03Z',
                  },
                ],
              },
              {
                name: 'Claude and GPT models',
                buckets: [
                  {
                    id: '3p-weekly',
                    window: 'weekly',
                    remaining_fraction: 0,
                    reset_time: '2026-12-15T12:00:00Z',
                  },
                ],
              },
            ],
          },
        },
      })
      collectAgyUsage(db, mixedJson, { observedAtMs: NOW + 60_000, minIntervalS: 0 })
    } finally {
      db.close()
    }

    const report = usageReport(dir, new Date(NOW + 120_000).toISOString())
    if ('error' in report) throw new Error(report.error)
    const agy = report.providers.find((p) => p.id === 'antigravity')
    expect(agy?.status).toBe('ok')
    expect(agy?.answer).toMatch(
      /Gemini Models: available now; Claude and GPT models: used up until/,
    )
    expect(agy?.pools?.map((p) => [p.id, p.name, p.status])).toEqual([
      ['antigravity', 'Gemini Models', 'ok'],
      ['antigravity-3p', 'Claude and GPT models', 'used_up'],
    ])
    expect(agy?.pools?.[0]?.description).toContain('Gemini 4 Neon')
    expect(agy?.pools?.[1]?.description).toContain('Claude Opus 5.5')
  })

  it('classifies sign-in required and malformed outputs cleanly', async () => {
    const db = openUsage(':memory:')
    try {
      await expect(
        collectAgyCli(db, {
          home,
          env: {},
          now: NOW,
          minIntervalS: 300,
          runAgyUsage: async () => JSON.stringify({ status: 'ERROR', error: 'Not logged in' }),
        }),
      ).rejects.toThrow(/not signed in/i)

      await expect(
        collectAgyCli(db, {
          home,
          env: {},
          now: NOW,
          minIntervalS: 300,
          runAgyUsage: async () => '{"status":"SUCCESS","command":{"name":"usage","data":{}}}',
        }),
      ).rejects.toThrow(/changed shape/)
    } finally {
      db.close()
    }
  })
})

describe('collectAgyTranscripts', () => {
  it('classifies Gemini vs Claude/GPT models cleanly', () => {
    expect(agyPoolProviderForModel('gemini-4-neon-xhigh')).toBe('antigravity')
    expect(agyPoolProviderForModel('gemini-4-carbon-low')).toBe('antigravity')
    expect(agyPoolProviderForModel('claude-opus-5-5')).toBe('antigravity-3p')
    expect(agyPoolProviderForModel('gpt-6.1-sol')).toBe('antigravity-3p')
  })

  it('attributes per-project tokens, resolves swarm worktrees to parent project, and protects private paths', () => {
    const agyDir = join(home, '.gemini', 'antigravity-cli')
    const convParent = 'parent-conv-1'
    const convWorker = 'worker-conv-2'
    const convPrivate = 'private-conv-3'
    mkdirSync(agyDir, { recursive: true })

    // Seed read-only conversation_summaries.db with parent + swarm worktree + private workspace.
    const sumDb = openDatabase(join(agyDir, 'conversation_summaries.db'), [
      `CREATE TABLE conversation_summaries (
         conversation_id TEXT PRIMARY KEY,
         workspace_uris TEXT NOT NULL,
         parent_conversation_id TEXT NOT NULL DEFAULT ''
       );`,
    ])
    sumDb
      .prepare(
        'INSERT INTO conversation_summaries (conversation_id, workspace_uris, parent_conversation_id) VALUES (?, ?, ?)',
      )
      .run(convParent, JSON.stringify(['file:///srv/workspaces/projects/aico']), '')
    sumDb
      .prepare(
        'INSERT INTO conversation_summaries (conversation_id, workspace_uris, parent_conversation_id) VALUES (?, ?, ?)',
      )
      .run(
        convWorker,
        JSON.stringify([
          `file://${home}/.gemini/antigravity-cli/worktrees/${convParent}/swarm-usage`,
        ]),
        convParent,
      )
    sumDb
      .prepare(
        'INSERT INTO conversation_summaries (conversation_id, workspace_uris, parent_conversation_id) VALUES (?, ?, ?)',
      )
      .run(convPrivate, JSON.stringify(['file:///srv/workspaces/projects/neri-hunters']), '')
    sumDb.close()

    const writeTranscript = (convId: string, lines: object[]) => {
      const path = join(agyDir, 'brain', convId, '.system_generated', 'logs', 'transcript.jsonl')
      mkdirSync(join(path, '..'), { recursive: true })
      writeFileSync(path, `${lines.map((item) => JSON.stringify(item)).join('\n')}\n`)
      utimesSync(path, NOW / 1000, NOW / 1000)
      return path
    }

    const workerPath = writeTranscript(convWorker, [
      {
        step_index: 3,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: NOW_ISO,
        model: 'gemini-4-neon-xhigh',
        input_tokens: 1000,
        cache_read_tokens: 500,
        output_tokens: 200,
      },
      {
        step_index: 5,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: NOW_ISO,
        model: 'claude-opus-5-5',
        input_tokens: 400,
        cache_read_tokens: 100,
        output_tokens: 150,
      },
    ])
    writeTranscript(convPrivate, [
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: NOW_ISO,
        model: 'gemini-4-neon-high',
        input_tokens: 300,
        cache_read_tokens: 0,
        output_tokens: 50,
      },
    ])

    const db = openUsage(':memory:')
    try {
      const opts = {
        roots: [agyDir],
        homes: [`${home}/`],
        isPrivate: (text: string) => /neri/i.test(text),
        now: NOW,
        cutoverDay: '2026-12-10',
      }
      const first = collectAgyTranscripts(db, opts)
      expect(first.requests).toBe(3)

      const rows = db
        .prepare(
          'SELECT provider, model, project, requests, input_tokens, cached_input_tokens, output_tokens, sessions FROM daily ORDER BY provider, project',
        )
        .all()
      expect(rows).toEqual([
        {
          provider: 'antigravity',
          model: 'gemini-4-neon-xhigh',
          project: 'aico',
          requests: 1,
          input_tokens: 1000,
          cached_input_tokens: 500,
          output_tokens: 200,
          sessions: 1,
        },
        {
          provider: 'antigravity',
          model: 'gemini-4-neon-high',
          project: 'private',
          requests: 1,
          input_tokens: 300,
          cached_input_tokens: 0,
          output_tokens: 50,
          sessions: 1,
        },
        {
          provider: 'antigravity-3p',
          model: 'claude-opus-5-5',
          project: 'aico',
          requests: 1,
          input_tokens: 400,
          cached_input_tokens: 100,
          output_tokens: 150,
          sessions: 1,
        },
      ])

      // Nothing private leaks into cursors.
      const cursorDump = JSON.stringify(db.prepare('SELECT * FROM cursors').all())
      expect(cursorDump).not.toMatch(/neri/i)
      expect(cursorDump).not.toContain(convPrivate)

      // Incremental append counts only the new step and does not double-count session.
      appendFileSync(
        workerPath,
        `${JSON.stringify({
          step_index: 7,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: NOW_ISO,
          model: 'gemini-4-neon-xhigh',
          input_tokens: 200,
          cache_read_tokens: 1000,
          output_tokens: 100,
        })}\n`,
      )
      const second = collectAgyTranscripts(db, opts)
      expect(second.requests).toBe(1)
      const updated = db
        .prepare(
          "SELECT requests, input_tokens, output_tokens, sessions FROM daily WHERE provider = 'antigravity' AND project = 'aico'",
        )
        .get()
      expect(updated).toEqual({
        requests: 2,
        input_tokens: 1200,
        output_tokens: 300,
        sessions: 1,
      })
    } finally {
      db.close()
    }
  })
})
