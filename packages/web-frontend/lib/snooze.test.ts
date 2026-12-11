// @vitest-environment node

import { describe, expect, it } from 'vitest'
import {
  canSnoozeAsk,
  defaultCustomSnooze,
  formatSnoozeRemaining,
  formatSnoozeTooltip,
  isAskSnoozed,
  MAX_SNOOZE_MS,
  parseSnoozeDateTimeInput,
  partitionOpenAsks,
  snoozePresets,
  toSnoozeDateTimeInput,
} from './snooze'

const MIN = 60_000
const HOUR = 3_600_000
const DAY = 86_400_000

const localTime = (
  year: number,
  month: number,
  day: number,
  hour: number,
  minute = 0,
) => new Date(year, month - 1, day, hour, minute, 0, 0).getTime()

describe('snoozePresets', () => {
  it('computes 1 hour, This evening (6 pm), and Tomorrow morning (8 am) during daytime', () => {
    const now = localTime(2026, 12, 11, 14, 30)
    const presets = snoozePresets(now)
    expect(presets).toEqual([
      {
        id: '1h',
        label: '1 hour',
        hint: '1h',
        until: localTime(2026, 12, 11, 15, 30),
      },
      {
        id: 'this-evening',
        label: 'This evening',
        hint: '6 pm',
        until: localTime(2026, 12, 11, 18, 0),
      },
      {
        id: 'tomorrow-morning',
        label: 'Tomorrow morning',
        hint: '8 am',
        until: localTime(2026, 12, 12, 8, 0),
      },
    ])
    expect(presets.every((p) => p.until > now)).toBe(true)
  })

  it('rolls evening to tomorrow once 6 pm has arrived or passed', () => {
    const atSix = localTime(2026, 12, 11, 18, 0)
    const presetsAtSix = snoozePresets(atSix)
    expect(presetsAtSix[1]).toEqual({
      id: 'this-evening',
      label: 'Tomorrow evening',
      hint: 'Tomorrow 6 pm',
      until: localTime(2026, 12, 12, 18, 0),
    })

    const lateNight = localTime(2026, 12, 11, 21, 15)
    const presetsLate = snoozePresets(lateNight)
    expect(presetsLate[1]?.until).toBe(localTime(2026, 12, 12, 18, 0))
    expect(presetsLate[2]).toEqual({
      id: 'tomorrow-morning',
      label: 'Tomorrow morning',
      hint: '8 am',
      until: localTime(2026, 12, 12, 8, 0),
    })
    expect(presetsLate.every((p) => p.until > lateNight)).toBe(true)
  })

  it('targets the coming morning when before 8 am', () => {
    const preDawn = localTime(2026, 12, 11, 2, 15)
    const presets = snoozePresets(preDawn)
    expect(presets[1]).toEqual({
      id: 'this-evening',
      label: 'This evening',
      hint: '6 pm',
      until: localTime(2026, 12, 11, 18, 0),
    })
    expect(presets[2]).toEqual({
      id: 'tomorrow-morning',
      label: 'This morning',
      hint: '8 am',
      until: localTime(2026, 12, 11, 8, 0),
    })
    expect(presets.every((p) => p.until > preDawn)).toBe(true)
  })

  it('honors custom evening/morning hours', () => {
    const now = localTime(2026, 12, 11, 10, 0)
    const presets = snoozePresets(now, { evening: 19, morning: 9 })
    expect(presets[1]).toMatchObject({
      hint: '7 pm',
      until: localTime(2026, 12, 11, 19, 0),
    })
    expect(presets[2]).toMatchObject({
      hint: '9 am',
      until: localTime(2026, 12, 12, 9, 0),
    })
  })
})

describe('formatSnoozeRemaining', () => {
  const T0 = 1_700_000_000_000

  it('formats minutes, hours, days, and boundaries cleanly', () => {
    expect(formatSnoozeRemaining(T0 - 1_000, T0)).toBe('now')
    expect(formatSnoozeRemaining(T0, T0)).toBe('now')
    expect(formatSnoozeRemaining(T0 + 30_000, T0)).toBe('<1m')
    expect(formatSnoozeRemaining(T0 + 1 * MIN, T0)).toBe('1m')
    expect(formatSnoozeRemaining(T0 + 45 * MIN, T0)).toBe('45m')
    expect(formatSnoozeRemaining(T0 + 59 * MIN, T0)).toBe('59m')
    // Boundary rounds up to 1h rather than displaying 60m.
    expect(formatSnoozeRemaining(T0 + 59 * MIN + 40_000, T0)).toBe('1h')
    expect(formatSnoozeRemaining(T0 + 3 * HOUR, T0)).toBe('3h')
    expect(formatSnoozeRemaining(T0 + 23 * HOUR, T0)).toBe('23h')
    // Boundary rounds up to 1d rather than displaying 24h.
    expect(formatSnoozeRemaining(T0 + 23 * HOUR + 40 * MIN, T0)).toBe('1d')
    expect(formatSnoozeRemaining(T0 + 2 * DAY, T0)).toBe('2d')
  })
})

describe('partitionOpenAsks, canSnoozeAsk, and tooltips', () => {
  const T0 = localTime(2026, 12, 11, 14, 0)

  it('separates active asks (oldest first) from snoozed asks (soonest to wake first)', () => {
    const items = [
      { id: 'a1', state: 'open', createdAt: 300 },
      { id: 'a2', state: 'open', createdAt: 100 },
      { id: 's1', state: 'open', createdAt: 200, snoozedUntil: T0 + 3 * HOUR },
      { id: 's2', state: 'open', createdAt: 250, snoozedUntil: T0 + 1 * HOUR },
      { id: 'expired', state: 'open', createdAt: 50, snoozedUntil: T0 },
      {
        id: 'closed',
        state: 'answered',
        createdAt: 10,
        snoozedUntil: T0 + HOUR,
      },
    ]
    const { active, snoozed } = partitionOpenAsks(items, T0)
    expect(active.map((a) => a.id)).toEqual(['expired', 'a2', 'a1'])
    expect(snoozed.map((a) => a.id)).toEqual(['s2', 's1'])
    expect(isAskSnoozed(items[2]!, T0)).toBe(true)
    expect(isAskSnoozed(items[4]!, T0)).toBe(false)
    expect(isAskSnoozed(items[5]!, T0)).toBe(false)
  })

  it('allows snoozing open agent asks only (refuses notices and closed asks)', () => {
    expect(canSnoozeAsk({ state: 'open' })).toBe(true)
    expect(canSnoozeAsk({ state: 'open', origin: null })).toBe(true)
    expect(canSnoozeAsk({ state: 'open', origin: 'notice' })).toBe(false)
    expect(canSnoozeAsk({ state: 'answered' })).toBe(false)
  })

  it('produces readable tooltip text for today, tomorrow, future date, and due now', () => {
    expect(formatSnoozeTooltip(T0, T0)).toBe('Coming back now')
    expect(formatSnoozeTooltip(localTime(2026, 12, 11, 18, 0), T0)).toMatch(
      /^Comes back today at /,
    )
    expect(formatSnoozeTooltip(localTime(2026, 12, 12, 8, 0), T0)).toMatch(
      /^Comes back tomorrow at /,
    )
    expect(formatSnoozeTooltip(localTime(2026, 12, 15, 9, 0), T0)).toMatch(
      /^Comes back .+ at /,
    )
  })
})

describe('custom datetime-local parsing', () => {
  const now = localTime(2026, 12, 11, 14, 7)

  it('defaults to +2h rounded up to 15 minutes and round-trips through datetime-local input', () => {
    const def = defaultCustomSnooze(now)
    expect(def).toBe(localTime(2026, 12, 11, 16, 15))
    const formatted = toSnoozeDateTimeInput(def)
    expect(parseSnoozeDateTimeInput(formatted, now)).toEqual({
      ok: true,
      until: def,
    })
  })

  it('rejects empty, past, and over-one-year inputs', () => {
    expect(parseSnoozeDateTimeInput('', now)).toEqual({
      ok: false,
      error: 'Pick a date and time.',
    })
    expect(
      parseSnoozeDateTimeInput(toSnoozeDateTimeInput(now - 5 * MIN), now),
    ).toEqual({
      ok: false,
      error: 'Pick a time in the future.',
    })
    expect(
      parseSnoozeDateTimeInput(
        toSnoozeDateTimeInput(now + MAX_SNOOZE_MS + DAY),
        now,
      ),
    ).toEqual({
      ok: false,
      error: 'Pick a time within a year.',
    })
  })
})
