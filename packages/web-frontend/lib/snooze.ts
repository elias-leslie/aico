/** Pure preset math, partitioning, and remaining-time labels for local ask-only snoozes. */

import { fromLocalInput, toLocalInput } from './note-reminder'

const MIN_MS = 60_000
const HOUR_MS = 3_600_000
const DAY_MS = 86_400_000

/** Maximum snooze horizon: one year ahead (matches server MAX_SNOOZE_MS). */
export const MAX_SNOOZE_MS = 365 * DAY_MS

export interface SnoozeHours {
  evening: number
  morning: number
}

const DEFAULT_SNOOZE_HOURS: SnoozeHours = {
  evening: 18,
  morning: 8,
}

export type SnoozePresetId = '1h' | 'this-evening' | 'tomorrow-morning'

export interface SnoozePreset {
  id: SnoozePresetId
  label: string
  hint: string
  until: number
}

function localAtHour(now: number, hour: number, dayOffset: number): number {
  const date = new Date(now)
  date.setDate(date.getDate() + dayOffset)
  date.setHours(hour, 0, 0, 0)
  return date.getTime()
}

function sameLocalDay(a: number, b: number): boolean {
  const da = new Date(a)
  const db = new Date(b)
  return (
    da.getFullYear() === db.getFullYear() &&
    da.getMonth() === db.getMonth() &&
    da.getDate() === db.getDate()
  )
}

function formatHourShort(hour: number): string {
  const h = ((hour % 24) + 24) % 24
  const period = h < 12 ? 'am' : 'pm'
  const clock = h % 12 === 0 ? 12 : h % 12
  return `${clock} ${period}`
}

/**
 * Quick snooze choices relative to `now` (epoch ms), guaranteed strictly in the future:
 * - `1 hour` (`now + 1h`)
 * - `This evening` (today 6 pm, rolling to `Tomorrow evening` once 6 pm has passed)
 * - `Tomorrow morning` (tomorrow 8 am, or `This morning` when before 8 am)
 */
export function snoozePresets(
  now: number,
  hours: SnoozeHours = DEFAULT_SNOOZE_HOURS,
): SnoozePreset[] {
  const eveningToday = localAtHour(now, hours.evening, 0)
  const evening =
    eveningToday > now ? eveningToday : localAtHour(now, hours.evening, 1)
  const eveningIsToday = sameLocalDay(evening, now)

  const morningToday = localAtHour(now, hours.morning, 0)
  const morning =
    morningToday > now ? morningToday : localAtHour(now, hours.morning, 1)
  const morningIsToday = sameLocalDay(morning, now)

  const eveningClock = formatHourShort(hours.evening)
  const morningClock = formatHourShort(hours.morning)

  return [
    {
      id: '1h',
      label: '1 hour',
      hint: '1h',
      until: now + HOUR_MS,
    },
    {
      id: 'this-evening',
      label: eveningIsToday ? 'This evening' : 'Tomorrow evening',
      hint: eveningIsToday ? eveningClock : `Tomorrow ${eveningClock}`,
      until: evening,
    },
    {
      id: 'tomorrow-morning',
      label: morningIsToday ? 'This morning' : 'Tomorrow morning',
      hint: morningClock,
      until: morning,
    },
  ]
}

/**
 * Compact remaining time for the `Snoozed N` fold (`<1m`, `45m`, `3h`, `2d`, `now`).
 * Rounds cleanly across unit boundaries so `59m40s` reads `1h` and `23h40m` reads `1d`.
 */
export function formatSnoozeRemaining(until: number, now: number): string {
  const diff = until - now
  if (diff <= 0) return 'now'
  if (diff < MIN_MS) return '<1m'
  const mins = Math.round(diff / MIN_MS)
  if (mins < 60) return `${mins}m`
  const hours = Math.round(diff / HOUR_MS)
  if (hours < 24) return `${hours}h`
  const days = Math.round(diff / DAY_MS)
  return `${days}d`
}

/** Plain-words tooltip for when a snoozed ask comes back. */
export function formatSnoozeTooltip(until: number, now: number): string {
  if (until <= now) return 'Coming back now'
  const target = new Date(until)
  const time = target.toLocaleTimeString(undefined, {
    hour: 'numeric',
    minute: '2-digit',
  })
  if (sameLocalDay(until, now)) return `Comes back today at ${time}`
  const tomorrow = new Date(now)
  tomorrow.setDate(tomorrow.getDate() + 1)
  if (sameLocalDay(until, tomorrow.getTime()))
    return `Comes back tomorrow at ${time}`
  const date = target.toLocaleDateString(undefined, {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
  })
  return `Comes back ${date} at ${time}`
}

/** Whether an open ask is actively snoozed at `now`. */
export function isAskSnoozed(
  ask: { state: string; snoozedUntil?: number | null },
  now: number,
): boolean {
  return (
    ask.state === 'open' &&
    typeof ask.snoozedUntil === 'number' &&
    ask.snoozedUntil > now
  )
}

/** Only open non-notice asks may be snoozed (never notices, sessions, or key taps). */
export function canSnoozeAsk(ask: {
  state: string
  origin?: string | null
}): boolean {
  return ask.state === 'open' && ask.origin !== 'notice'
}

/** Splits open asks into active (oldest first) and actively snoozed (soonest to wake first). */
export function partitionOpenAsks<
  T extends { state: string; snoozedUntil?: number | null; createdAt: number },
>(asks: readonly T[], now: number): { active: T[]; snoozed: T[] } {
  const active: T[] = []
  const snoozed: T[] = []
  for (const ask of asks) {
    if (ask.state !== 'open') continue
    if (isAskSnoozed(ask, now)) snoozed.push(ask)
    else active.push(ask)
  }
  active.sort((a, b) => a.createdAt - b.createdAt)
  snoozed.sort(
    (a, b) =>
      (a.snoozedUntil ?? 0) - (b.snoozedUntil ?? 0) ||
      a.createdAt - b.createdAt,
  )
  return { active, snoozed }
}

/** Default initial timestamp for "Pick a time…": 2 hours ahead, rounded up to the next 15 minutes. */
export function defaultCustomSnooze(now: number): number {
  const step = 15 * MIN_MS
  return Math.ceil((now + 2 * HOUR_MS) / step) * step
}

export const toSnoozeDateTimeInput = (ms: number): string => toLocalInput(ms)

export function parseSnoozeDateTimeInput(
  value: string,
  now: number,
): { ok: true; until: number } | { ok: false; error: string } {
  const ms = fromLocalInput(value)
  if (ms === null) return { ok: false, error: 'Pick a date and time.' }
  if (ms <= now) return { ok: false, error: 'Pick a time in the future.' }
  if (ms > now + MAX_SNOOZE_MS)
    return { ok: false, error: 'Pick a time within a year.' }
  return { ok: true, until: ms }
}
