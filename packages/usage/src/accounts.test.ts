import { describe, expect, it } from 'vitest'
import { accountProviderKey, parseAccountProviderKey, rankAccountsByQuota } from './accounts'
import { collectAgyUsage, parseAgyUsage } from './agy'
import { openUsage } from './db'
import { storeReading } from './readings'

describe('Multi-account usage keys, agy usage parser, and quota ranking', () => {
  it('encodes and parses single-account and multi-account provider keys', () => {
    expect(accountProviderKey('claude')).toBe('claude')
    expect(accountProviderKey('claude', 'kasadis-1')).toBe('claude:kasadis-1')
    expect(parseAccountProviderKey('claude')).toEqual({ provider: 'claude', accountId: null })
    expect(parseAccountProviderKey('claude:kasadis-1')).toEqual({
      provider: 'claude',
      accountId: 'kasadis-1',
    })
    expect(() => accountProviderKey('claude', 'bad account!')).toThrow(/Invalid usage account id/)
  })

  it('parses both JSON and text agy usage outputs and stores per-account readings', () => {
    const db = openUsage(':memory:')
    try {
      const jsonOut = JSON.stringify({
        windows: [
          { label: '5-hour session', used_percent: 35, resets_at: '2026-12-09T18:00:00Z' },
          { label: 'Weekly limit', remaining_percent: 80, resets_at: '2026-12-14T00:00:00Z' },
        ],
      })
      expect(parseAgyUsage(jsonOut)).toEqual([
        { windowMinutes: 300, usedPercent: 35, resetsAtMs: Date.parse('2026-12-09T18:00:00Z') },
        { windowMinutes: 10_080, usedPercent: 20, resetsAtMs: Date.parse('2026-12-14T00:00:00Z') },
      ])

      const textOut = [
        '5h session: 60% used (resets 2026-12-09T19:00:00Z)',
        '7d weekly: 90% remaining (resets 2026-12-15T00:00:00Z)',
      ].join('\n')
      expect(parseAgyUsage(textOut)).toEqual([
        { windowMinutes: 300, usedPercent: 60, resetsAtMs: Date.parse('2026-12-09T19:00:00Z') },
        { windowMinutes: 10_080, usedPercent: 10, resetsAtMs: Date.parse('2026-12-15T00:00:00Z') },
      ])

      const observedAtMs = Date.parse('2026-12-09T15:00:00Z')
      expect(collectAgyUsage(db, jsonOut, { accountId: 'kasadis-1', observedAtMs })).toBe(2)
      expect(collectAgyUsage(db, textOut, { accountId: 'kasadis-2', observedAtMs })).toBe(2)

      const ranked = rankAccountsByQuota(
        db,
        'antigravity',
        ['kasadis-1', 'kasadis-2', 'kasadis-unknown'],
        '2026-12-09T15:05:00Z',
      )
      expect(ranked.map((r) => [r.accountId, r.minRemainingPercent])).toEqual([
        ['kasadis-1', 65],
        ['kasadis-2', 40],
        ['kasadis-unknown', null],
      ])
    } finally {
      db.close()
    }
  })

  it('ranks positive headroom > unknown > exhausted (0%) honestly', () => {
    const db = openUsage(':memory:')
    try {
      const nowMs = Date.parse('2026-12-09T15:00:00Z')
      storeReading(
        db,
        {
          provider: 'claude:sub-exhausted',
          window_minutes: 300,
          observedAt: nowMs,
          used_percent: 100,
          resetsAt: nowMs + 3600_000,
          source: 'claude_statusline',
          plan_type: null,
        },
        60,
      )
      storeReading(
        db,
        {
          provider: 'claude:sub-room',
          window_minutes: 300,
          observedAt: nowMs,
          used_percent: 25,
          resetsAt: nowMs + 3600_000,
          source: 'claude_statusline',
          plan_type: null,
        },
        60,
      )
      const ranked = rankAccountsByQuota(
        db,
        'claude',
        ['sub-exhausted', 'sub-unknown', 'sub-room'],
        '2026-12-09T15:01:00Z',
      )
      expect(ranked.map((r) => r.accountId)).toEqual(['sub-room', 'sub-unknown', 'sub-exhausted'])
    } finally {
      db.close()
    }
  })
})
