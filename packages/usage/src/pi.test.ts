// Pi Google AI Ultra 3rd-party harness pilot collector (`provider === 'google-ai-ultra'`):
// verifies session JSONL v3 parsing (messages + v1.9.1 usage/compaction entries), strict
// isolation from Antigravity native pools & other Pi providers, session counting, privacy,
// and honest pilot-window reporting without faking percentages.

import { appendFileSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { collect } from './collect'
import { openUsage, usageDbPath } from './db'
import { loadFacts } from './facts'
import { collectPi } from './pi'
import { usageReport } from './report'
import { brief, spendRows } from './spend'

const NOW_ISO = '2026-12-11T15:00:00.000Z'
const NOW = Date.parse(NOW_ISO)

let dir: string
let home: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'aico-pi-usage-'))
  home = join(dir, 'home')
  mkdirSync(home)
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

function writeSession(
  sessionsRoot: string,
  folder: string,
  filename: string,
  cwd: string,
  entries: object[],
) {
  const path = join(sessionsRoot, folder, filename)
  mkdirSync(join(path, '..'), { recursive: true })
  const header = {
    type: 'session',
    version: 3,
    id: filename.replace(/\.jsonl$/, ''),
    timestamp: NOW_ISO,
    cwd,
  }
  writeFileSync(path, `${[header, ...entries].map((line) => JSON.stringify(line)).join('\n')}\n`)
  utimesSync(path, NOW / 1000, NOW / 1000)
  return path
}

describe('collectPi (Google AI Ultra 3rd-party harness pilot)', () => {
  it('tracks only google-ai-ultra turns (messages + v1.9.1 usage entries) with sessions, models, projects, and privacy', () => {
    const sessionsRoot = join(home, '.pi', 'agent', 'sessions')
    const s1 = writeSession(
      sessionsRoot,
      '--srv-workspaces-projects-aico--',
      '2026-12-11T14-00-00-000Z_s1.jsonl',
      '/srv/workspaces/projects/aico',
      [
        // Non-Google-AI-Ultra provider in Pi must be ignored (never conflated!).
        {
          type: 'message',
          id: 'other-1',
          timestamp: NOW_ISO,
          message: {
            role: 'assistant',
            provider: 'opencode-go',
            model: 'glm-5.3',
            usage: { input: 5000, output: 500, cacheRead: 0, cacheWrite: 0, totalTokens: 5500 },
            stopReason: 'stop',
            timestamp: NOW,
          },
        },
        // Zero-token error turn must be skipped.
        {
          type: 'message',
          id: 'err-0',
          timestamp: NOW_ISO,
          message: {
            role: 'assistant',
            provider: 'google-ai-ultra',
            model: 'gemini-4-hydrogen',
            usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 },
            stopReason: 'error',
            timestamp: NOW,
          },
        },
        // Valid assistant turn on google-ai-ultra.
        {
          type: 'message',
          id: 'u1',
          timestamp: NOW_ISO,
          message: {
            role: 'assistant',
            api: 'google-interactions',
            provider: 'google-ai-ultra',
            model: 'gemini-4-hydrogen',
            usage: {
              input: 12_000,
              output: 1500,
              cacheRead: 3000,
              cacheWrite: 0,
              totalTokens: 16_500,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
            },
            stopReason: 'stop',
            timestamp: NOW,
          },
        },
        // Pi 1.9.1 non-message usage entry (e.g. compaction).
        {
          type: 'compaction',
          id: 'c1',
          timestamp: NOW_ISO,
          provider: 'google-ai-ultra',
          model: 'gemini-4-neon',
          usage: { input: 2000, output: 300, cacheRead: 500, cacheWrite: 0, cacheWrite1h: 100 },
        },
      ],
    )

    // Private session must redact path/cwd.
    writeSession(
      sessionsRoot,
      '--srv-workspaces-projects-neri-hunters--',
      '2026-12-11T14-10-00-000Z_s2.jsonl',
      '/srv/workspaces/projects/neri-hunters',
      [
        {
          type: 'message',
          id: 'p1',
          timestamp: NOW_ISO,
          message: {
            role: 'assistant',
            provider: 'google-ai-ultra',
            model: 'gemini-4-hydrogen',
            usage: { input: 4000, output: 500, cacheRead: 0, cacheWrite: 0, totalTokens: 4500 },
            stopReason: 'stop',
            timestamp: NOW,
          },
        },
      ],
    )

    const db = openUsage(':memory:')
    try {
      const opts = {
        roots: [sessionsRoot],
        homes: [`${home}/`],
        isPrivate: (text: string) => /neri/i.test(text),
        now: NOW,
        cutoverDay: '2026-12-10',
      }
      const first = collectPi(db, opts)
      expect(first.requests).toBe(3)

      const rows = db
        .prepare(
          'SELECT provider, model, project, requests, input_tokens, cached_input_tokens, cache_write_tokens, output_tokens, sessions FROM daily ORDER BY project, model',
        )
        .all()
      expect(rows).toEqual([
        {
          provider: 'google-ai-ultra',
          model: 'gemini-4-hydrogen',
          project: 'aico',
          requests: 1,
          input_tokens: 12_000,
          cached_input_tokens: 3000,
          cache_write_tokens: 0,
          output_tokens: 1500,
          sessions: 1,
        },
        {
          provider: 'google-ai-ultra',
          model: 'gemini-4-neon',
          project: 'aico',
          requests: 1,
          input_tokens: 2000,
          cached_input_tokens: 500,
          cache_write_tokens: 100,
          output_tokens: 300,
          sessions: 0,
        },
        {
          provider: 'google-ai-ultra',
          model: 'gemini-4-hydrogen',
          project: 'private',
          requests: 1,
          input_tokens: 4000,
          cached_input_tokens: 0,
          cache_write_tokens: 0,
          output_tokens: 500,
          sessions: 1,
        },
      ])

      // Private cursor never stores folder/path.
      const cursorDump = JSON.stringify(db.prepare('SELECT * FROM cursors').all())
      expect(cursorDump).not.toMatch(/neri/i)
      expect(cursorDump).not.toContain('_s2')

      // Re-running does not double-count; appending counts only the new turn.
      expect(collectPi(db, opts).requests).toBe(0)
      appendFileSync(
        s1,
        `${JSON.stringify({
          type: 'usage',
          id: 'u2',
          kind: 'helper',
          timestamp: NOW_ISO,
          provider: 'google-ai-ultra',
          model: 'gemini-4-hydrogen',
          usage: { input: 1000, output: 200, cacheRead: 0, cacheWrite: 0 },
        })}\n`,
      )
      expect(collectPi(db, opts).requests).toBe(1)
      const total = db
        .prepare(
          "SELECT SUM(requests) AS requests, SUM(sessions) AS sessions FROM daily WHERE provider = 'google-ai-ultra'",
        )
        .get()
      expect(total).toEqual({ requests: 4, sessions: 2 })
    } finally {
      db.close()
    }
  })

  it('reports separate 3rd-party bonus pool honestly (active pilot vs post-pilot, zero fake %)', async () => {
    const sessionsRoot = join(home, '.pi', 'agent', 'sessions')
    writeSession(
      sessionsRoot,
      '--srv-workspaces-projects-aico--',
      '2026-12-11T14-00-00-000Z_s1.jsonl',
      '/srv/workspaces/projects/aico',
      [
        {
          type: 'message',
          id: 'm1',
          timestamp: NOW_ISO,
          message: {
            role: 'assistant',
            provider: 'google-ai-ultra',
            model: 'gemini-4-hydrogen',
            usage: { input: 50_000, output: 10_000, cacheRead: 5000, cacheWrite: 0 },
            stopReason: 'stop',
            timestamp: NOW,
          },
        },
      ],
    )

    const db = openUsage(usageDbPath(dir))
    let collectedAt = NOW_ISO
    try {
      const done = await collect(db, {
        dataDir: dir,
        home,
        env: {
          XDG_STATE_HOME: join(home, 'state'),
          AICO_CODEX_SESSIONS: join(home, 'codex'),
          AICO_PI_SESSIONS: sessionsRoot,
        },
        fetch: (async () => new Response('{}', { status: 500 })) as typeof fetch,
        now: NOW,
        plans: { plans: [], lots: [] },
      })
      collectedAt = done.at
      expect(done.failed).toEqual([])

      const facts = loadFacts(db, { plans: [], lots: [] }, NOW_ISO)
      const input = {
        facts,
        plans: { plans: [], lots: [] },
        machine: 'm',
        now: NOW_ISO,
        collectedAt,
        problems: done.problems,
        activity: {
          'google-ai-ultra': {
            days: 7,
            requests: 1,
            tokens: 60_000,
            sessions: 1,
            models: [{ model: 'gemini-4-hydrogen', requests: 1, tokens: 60_000, sessions: 1 }],
          },
        },
      }
      const row = spendRows(input).find((r) => r.id === 'usage/google-ai-ultra')
      expect(row?.state).toBe('ok')
      expect(row?.meaning).toContain('Separate 3rd-party bonus pool')
      expect(row?.meaning).toContain('Dec 9, 2026 – Jan 9, 2027')
      expect(row?.meaning).toContain('60K tokens')
      expect(row?.meaning).toContain('no % meter from Google')
      expect(brief({ id: 'google-ai-ultra', name: 'Google AI Ultra (Pi)' }, input)).toBe(
        'Google AI Ultra (Pi) 60K tokens / 7d (bonus pool)',
      )
    } finally {
      db.close()
    }

    const activeReport = usageReport(dir, NOW_ISO, [{ id: 'aico', name: 'Aico' }])
    if ('error' in activeReport) throw new Error(activeReport.error)
    const pi = activeReport.providers.find((p) => p.id === 'google-ai-ultra')
    expect(pi?.status).toBe('ok')
    expect(pi?.windows).toEqual([])
    expect(pi?.allowance).toMatchObject({
      kind: 'third_party_bonus',
      separate_from: ['antigravity'],
      active: true,
      pilot_label: 'Dec 9, 2026 – Jan 9, 2027',
    })
    expect(pi?.activity).toEqual({
      days: 7,
      requests: 1,
      tokens: 60_000,
      sessions: 1,
      models: [{ model: 'gemini-4-hydrogen', requests: 1, tokens: 60_000, sessions: 1 }],
    })
    expect(pi?.by_project).toMatchObject({
      tracked: true,
      unit: 'tokens',
      total: 60_000,
    })
    expect(pi?.by_project.items[0]).toMatchObject({ id: 'aico', name: 'Aico', amount: 60_000 })

    // After Jan 9, 2027, the pilot window is honestly marked ended.
    const postPilot = usageReport(dir, '2027-01-12T12:00:00.000Z')
    if ('error' in postPilot) throw new Error(postPilot.error)
    const piAfter = postPilot.providers.find((p) => p.id === 'google-ai-ultra')
    expect(piAfter?.allowance?.active).toBe(false)
    expect(piAfter?.answer).toContain('pilot ended')
  })
})
