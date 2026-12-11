// Plan-boundary reading filtering and negligible credit balance handling.

import { describe, expect, it } from 'vitest'
import { openUsage } from './db'
import { latestReadings, loadFacts } from './facts'
import type { Plan, Plans } from './plans'
import { storeReading } from './readings'
import { answerText, creditText, spendRow } from './spend'
import { optionUsage, windowFacts } from './windows'

const NOW = '2026-12-11T19:40:00.000Z'

const plan = (over: Partial<Plan> & Pick<Plan, 'provider' | 'plan' | 'effective_from'>): Plan => ({
  monthly_usd: null,
  price_verified: false,
  effective_to: null,
  evidence: null,
  ...over,
})

function insertReading(
  db: ReturnType<typeof openUsage>,
  row: {
    provider: string
    window_minutes: number
    observed_at: string
    used_percent: number
    resets_at: string | null
    source?: string
    plan_type?: string | null
  },
) {
  db.prepare(
    'INSERT INTO readings (provider, window_minutes, observed_at, used_percent, resets_at, source, plan_type) VALUES (?, ?, ?, ?, ?, ?, ?)',
  ).run(
    row.provider,
    row.window_minutes,
    row.observed_at,
    row.used_percent,
    row.resets_at,
    row.source ?? 'codex_session_log',
    row.plan_type ?? null,
  )
}

describe('latestReadings plan-boundary filtering', () => {
  const proUpgradePlans: Plans = {
    plans: [
      plan({
        provider: 'codex',
        plan: 'plus',
        monthly_usd: 20,
        price_verified: true,
        effective_from: '2026-10-10T14:05:10.000Z',
        effective_to: '2026-12-09T21:09:23.000Z',
      }),
      plan({
        provider: 'codex',
        plan: 'free',
        monthly_usd: 0,
        price_verified: true,
        effective_from: '2026-12-09T21:09:23.000Z',
        effective_to: '2026-12-11T19:32:45.000Z',
      }),
      plan({
        provider: 'codex',
        plan: 'pro',
        monthly_usd: 200,
        price_verified: true,
        effective_from: '2026-12-11T19:32:45.000Z',
        effective_to: null,
      }),
    ],
    lots: [],
  }

  it('drops stale plus/free readings recorded before currentPlan.effective_from immediately on upgrade', () => {
    const db = openUsage(':memory:')
    // Stale Plus weekly reading (Dec 9) and Free monthly reading (Dec 11 morning) inside 8-day lookback.
    insertReading(db, {
      provider: 'codex',
      window_minutes: 10080,
      observed_at: '2026-12-09T21:00:00.000Z',
      used_percent: 73,
      resets_at: '2026-12-12T14:03:00.000Z',
      plan_type: 'plus',
    })
    insertReading(db, {
      provider: 'codex',
      window_minutes: 43200,
      observed_at: '2026-12-11T14:04:00.000Z',
      used_percent: 1,
      resets_at: '2027-01-08T21:09:00.000Z',
      plan_type: 'free',
    })
    // Another provider with no active plan entry stays unaffected.
    insertReading(db, {
      provider: 'claude',
      window_minutes: 10080,
      observed_at: '2026-12-11T19:00:00.000Z',
      used_percent: 25,
      resets_at: '2026-12-15T00:00:00.000Z',
      source: 'claude_statusline',
      plan_type: null,
    })

    const readings = latestReadings(db, NOW, proUpgradePlans)
    expect(readings.filter((r) => r.provider === 'codex')).toEqual([])
    expect(readings.filter((r) => r.provider === 'claude')).toHaveLength(1)

    // Once a Pro weekly reading arrives at or after effective_from, only the Pro window appears.
    insertReading(db, {
      provider: 'codex',
      window_minutes: 10080,
      observed_at: '2026-12-11T19:32:45.000Z',
      used_percent: 0,
      resets_at: '2026-12-18T19:32:45.000Z',
      source: 'codex_app_server',
      plan_type: 'pro',
    })

    const facts = loadFacts(db, proUpgradePlans, NOW)
    const codexReadings = facts.readings.filter((r) => r.provider === 'codex')
    expect(codexReadings).toEqual([
      {
        provider: 'codex',
        window_minutes: 10080,
        observed_at: '2026-12-11T19:32:45.000Z',
        used_percent: 0,
        resets_at: '2026-12-18T19:32:45.000Z',
        source: 'codex_app_server',
      },
    ])
  })

  it('drops prior plan_type windows once a newer plan_type is recorded, even without plans metadata', () => {
    const db = openUsage(':memory:')
    insertReading(db, {
      provider: 'codex',
      window_minutes: 300,
      observed_at: '2026-12-09T20:00:00.000Z',
      used_percent: 40,
      resets_at: '2026-12-09T23:00:00.000Z',
      plan_type: 'plus',
    })
    insertReading(db, {
      provider: 'codex',
      window_minutes: 43200,
      observed_at: '2026-12-11T14:04:00.000Z',
      used_percent: 1,
      resets_at: '2027-01-08T21:09:00.000Z',
      plan_type: 'free',
    })
    insertReading(db, {
      provider: 'codex',
      window_minutes: 10080,
      observed_at: '2026-12-11T19:35:00.000Z',
      used_percent: 0,
      resets_at: '2026-12-18T19:32:45.000Z',
      source: 'codex_app_server',
      plan_type: 'pro',
    })

    const readings = latestReadings(db, NOW)
    expect(readings).toEqual([
      {
        provider: 'codex',
        window_minutes: 10080,
        observed_at: '2026-12-11T19:35:00.000Z',
        used_percent: 0,
        resets_at: '2026-12-18T19:32:45.000Z',
        source: 'codex_app_server',
      },
    ])
  })

  it('drops a lingering post-upgrade reading from a prior plan_type once the new plan reading arrives', () => {
    const db = openUsage(':memory:')
    // A lingering session emitted a stale `free` monthly reading 1 minute after effective_from.
    insertReading(db, {
      provider: 'codex',
      window_minutes: 43200,
      observed_at: '2026-12-11T19:33:45.000Z',
      used_percent: 1,
      resets_at: '2027-01-08T21:09:00.000Z',
      plan_type: 'free',
    })
    // Live probe records `pro` weekly reading at 19:35:00Z.
    insertReading(db, {
      provider: 'codex',
      window_minutes: 10080,
      observed_at: '2026-12-11T19:35:00.000Z',
      used_percent: 0,
      resets_at: '2026-12-18T19:32:45.000Z',
      source: 'codex_app_server',
      plan_type: 'pro',
    })

    const readings = latestReadings(db, NOW, proUpgradePlans)
    expect(readings.map((r) => [r.window_minutes, r.source])).toEqual([[10080, 'codex_app_server']])
  })

  it('applies plan effective_from boundaries to multi-pool and per-account provider keys', () => {
    const db = openUsage(':memory:')
    const plans: Plans = {
      plans: [
        plan({
          provider: 'antigravity',
          plan: 'ultra',
          effective_from: '2026-12-11T12:00:00.000Z',
        }),
        plan({
          provider: 'codex',
          plan: 'pro',
          effective_from: '2026-12-11T12:00:00.000Z',
        }),
      ],
      lots: [],
    }
    insertReading(db, {
      provider: 'antigravity-3p',
      window_minutes: 10080,
      observed_at: '2026-12-11T10:00:00.000Z',
      used_percent: 90,
      resets_at: '2026-12-18T00:00:00.000Z',
      source: 'agy_usage',
    })
    insertReading(db, {
      provider: 'codex:personal',
      window_minutes: 43200,
      observed_at: '2026-12-11T11:00:00.000Z',
      used_percent: 5,
      resets_at: '2027-01-08T00:00:00.000Z',
      plan_type: 'free',
    })
    insertReading(db, {
      provider: 'codex:personal',
      window_minutes: 10080,
      observed_at: '2026-12-11T13:00:00.000Z',
      used_percent: 0,
      resets_at: '2026-12-18T12:00:00.000Z',
      plan_type: 'pro',
    })

    const readings = latestReadings(db, NOW, plans)
    expect(readings.map((r) => [r.provider, r.window_minutes])).toEqual([['codex:personal', 10080]])
  })

  it('allows storeReading to start a fresh window on plan_type change even with lower usage or earlier reset', () => {
    const db = openUsage(':memory:')
    expect(
      storeReading(
        db,
        {
          provider: 'codex',
          window_minutes: 10080,
          observedAt: Date.parse('2026-12-11T18:00:00.000Z'),
          used_percent: 73,
          resetsAt: Date.parse('2026-12-19T12:00:00.000Z'),
          source: 'codex_session_log',
          plan_type: 'plus',
        },
        900,
      ),
    ).toBe(true)

    // Upgrading to pro resets the cycle earlier (Dec 18) with 0% used.
    expect(
      storeReading(
        db,
        {
          provider: 'codex',
          window_minutes: 10080,
          observedAt: Date.parse('2026-12-11T19:35:00.000Z'),
          used_percent: 0,
          resetsAt: Date.parse('2026-12-18T19:32:45.000Z'),
          source: 'codex_app_server',
          plan_type: 'pro',
        },
        900,
      ),
    ).toBe(true)

    const readings = latestReadings(db, NOW)
    expect(readings).toHaveLength(1)
    expect(readings[0]).toMatchObject({
      provider: 'codex',
      window_minutes: 10080,
      used_percent: 0,
      resets_at: '2026-12-18T19:32:45.000Z',
      source: 'codex_app_server',
    })
  })
})

describe('negligible credit balance (< 0.5)', () => {
  it('does not show misleading "0 credits left, runs out about..." text or claim on_credits for 0.1 residual credits', () => {
    const windows = windowFacts(
      [
        {
          provider: 'codex',
          window_minutes: 10080,
          observed_at: '2026-12-11T19:35:00.000Z',
          used_percent: 0,
          resets_at: '2026-12-18T19:32:45.000Z',
          source: 'codex_app_server',
        },
      ],
      NOW,
    )
    const credits = {
      codex: {
        balance: 0.1,
        pace_per_day_7d: 50,
        earliest_expiry: '2026-12-31T23:59:59.000Z',
      },
    }

    const usage = optionUsage('codex', windows, credits)
    expect(usage.status).toBe('ok')
    expect(usage.credits).toMatchObject({
      balance: 0.1,
      lasts_days: 0,
      lasts_past_reset: false,
    })
    if (!usage.credits) throw new Error('expected credits object')
    expect(creditText(usage.credits, NOW)).toBe('0 credits left')

    // Full spend row with residual 0.1 credits prints cleanly with no "runs out about..." contradiction.
    const row = spendRow(
      { id: 'codex', name: 'Codex' },
      {
        facts: {
          readings: [
            {
              provider: 'codex',
              window_minutes: 10080,
              observed_at: '2026-12-11T19:35:00.000Z',
              used_percent: 0,
              resets_at: '2026-12-18T19:32:45.000Z',
              source: 'codex_app_server',
            },
          ],
          credits,
        },
        plans: {
          plans: [
            plan({ provider: 'codex', plan: 'pro', effective_from: '2026-12-11T19:32:45.000Z' }),
          ],
          lots: [],
        },
        machine: 'm',
        now: NOW,
        collectedAt: NOW,
        problems: {},
      },
    )
    expect(row.meaning).toBe('Available now. Windows: weekly 100% left. 0 credits left. Plan: pro.')
    expect(row.meaning).not.toContain('runs out')
    expect(row.meaning).not.toContain('expire')

    // A used-up window with only 0.1 residual credits is used_up, not on_credits.
    const exhaustedWindows = windowFacts(
      [
        {
          provider: 'codex',
          window_minutes: 10080,
          observed_at: '2026-12-11T19:35:00.000Z',
          used_percent: 100,
          resets_at: '2026-12-18T19:32:45.000Z',
          source: 'codex_app_server',
        },
      ],
      NOW,
    )
    const exhausted = optionUsage('codex', exhaustedWindows, credits)
    expect(exhausted.status).toBe('used_up')
    expect(answerText(exhausted, NOW)).toMatch(/^Used up until Dec 18/)

    // A provider whose plan ended with only 0.1 residual credits is no_plan, not on_credits.
    const ended = optionUsage('codex', {}, credits, { codex: '2026-12-10T00:00:00.000Z' })
    expect(ended.status).toBe('no_plan')
  })

  it('keeps balances >= 0.5 active as usable credits', () => {
    const windows = windowFacts(
      [
        {
          provider: 'codex',
          window_minutes: 10080,
          observed_at: '2026-12-11T19:35:00.000Z',
          used_percent: 100,
          resets_at: '2026-12-18T19:32:45.000Z',
          source: 'codex_app_server',
        },
      ],
      NOW,
    )
    const usage = optionUsage('codex', windows, {
      codex: { balance: 0.5, pace_per_day_7d: 0.1, earliest_expiry: null },
    })
    expect(usage.status).toBe('on_credits')
    if (!usage.credits) throw new Error('expected credits object')
    expect(creditText(usage.credits, NOW)).toBe(
      '1 credits left, runs out about Dec 16, before the Dec 18 reset',
    )
  })
})
