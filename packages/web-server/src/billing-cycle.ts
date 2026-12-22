import { readingDay } from '@aico/shared/time'
import { type ActivityEventKind, roundUpMinutes, type WorkBlock } from '@aico/time'
import type { TimeActivityRow, WebStore } from './db'
import { HttpError } from './tether'

const DAY = 86_400_000
const iso = (date: number) => new Date(date).toISOString().slice(0, 10)
const ownerZone = () => process.env.TZ || process.env.AICO_OWNER_TZ || 'America/New_York'
// Reuse the calendar within one calculation. A later pass picks up a changed owner zone.
export function billingCalendar() {
  const calendar = new Intl.DateTimeFormat('en-CA', { timeZone: ownerZone() })
  return (at: number) => Date.parse(calendar.format(at))
}

export const ownerDay = (at: number | string) => iso(readingDay(at))
// Interpret a wall-clock input in the owner's zone, independently of the browser.
// Refuse repeated and skipped DST minutes rather than choosing an arbitrary instant.
export function ownerLocalTime(value: unknown): number {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d$/.test(value))
    throw new HttpError(422, 'Use a valid receipt date and time.')
  const nominal = Date.parse(value + ':00Z')
  if (!Number.isFinite(nominal) || new Date(nominal).toISOString().slice(0, 16) !== value)
    throw new HttpError(422, 'Use a valid receipt date and time.')
  const format = new Intl.DateTimeFormat('en-CA', {
    timeZone: ownerZone(),
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  })
  const matches: number[] = []
  for (let at = nominal - 15 * 60 * 60_000; at <= nominal + 15 * 60 * 60_000; at += 60_000) {
    const parts = Object.fromEntries(
      format.formatToParts(at).map(({ type, value }) => [type, value]),
    )
    if (`${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}` === value)
      matches.push(at)
  }
  if (matches.length !== 1)
    throw new HttpError(422, 'That local time is skipped or repeated. Choose another minute.')
  return matches[0]
}

export interface Agreement {
  mode?: 'monthly' | 'replenishing'
  includeWorkspace?: boolean
  first: string
  includeEarlierWork?: boolean
  firstWorkDay?: string
  openingPaid: number
  openingMinutes?: number
  expenseLimit: number
  dueDays: number
  trackingFrom: number
  priorAuthor: string
  owner?: string
}

export function agreement(
  store: Pick<WebStore, 'ownerBilling'>,
  project: string,
): Agreement | null {
  return JSON.parse(store.ownerBilling('agreement:' + project) ?? 'null')
}

// The owner calendar can differ from both the server and browser time zones.
// Find the actual boundary, including a 23- or 25-hour day.
export function midnight(date: string, dayOf = billingCalendar()) {
  const value = Date.parse(date)
  if (!Number.isFinite(value) || iso(value) !== date)
    throw new HttpError(422, 'Check the billing date.')
  let left = value - DAY
  let right = value + DAY
  while (left < right) {
    const middle = Math.floor((left + right) / 2)
    if (dayOf(middle) < value) left = middle + 1
    else right = middle
  }
  return left
}

export function billingCycle(plan: Agreement, today: string, offset = 0) {
  if (!Number.isInteger(offset) || Math.abs(offset) > 1200)
    throw new HttpError(422, 'Check the billing period.')
  const d = new Date(today)
  const anchor = new Date(plan.first).getUTCDate()
  const month = (n: number) => {
    const m = d.getUTCMonth() + n
    const last = new Date(Date.UTC(d.getUTCFullYear(), m + 1, 0)).getUTCDate()
    return Date.UTC(d.getUTCFullYear(), m, Math.min(last, anchor))
  }
  const index = offset + (month(0) > +d ? -1 : 0)
  const from = iso(month(index))
  const next = iso(month(index + 1))
  // The opening retainer can absorb earlier work in that calendar month.
  // Keep the payment date and recurring statement day on the original schedule.
  const opening = plan.includeEarlierWork
    ? (plan.firstWorkDay ?? plan.first.slice(0, 8) + '01')
    : plan.first
  const workFrom = from === plan.first ? opening : from
  const workUntil = next === plan.first ? opening : next
  const to = iso(month(index + 1) - DAY)
  const fromMs = midnight(workFrom)
  const toMs = midnight(workUntil) - 1
  return {
    ...(plan.mode === 'replenishing' ? { mode: plan.mode } : {}),
    from,
    workFrom,
    to,
    next,
    nextEnd: iso(month(index + 2) - DAY),
    due: iso(month(index + 1) + plan.dueDays * DAY),
    fromMs,
    toMs,
    fromIso: new Date(fromMs).toISOString(),
    toIso: new Date(toMs).toISOString(),
    openingPaid: from === plan.first ? plan.openingPaid : 0,
    expenseLimit: plan.expenseLimit,
    first: plan.first,
  }
}

// Only genuine input extends an interval. A foreground reconnect or a commit
// can explain work, but neither is evidence of how long a person was there.
export function activeBlocks(
  events: TimeActivityRow[],
  project: string,
  now: number,
  idle: number,
  step: number,
) {
  const byUser = new Map<string, TimeActivityRow[]>()
  for (const e of events) {
    if (e.at > now || e.kind === 'git_commit' || e.kind === 'ws_visible') continue
    const rows = byUser.get(e.user_email) ?? []
    rows.push(e)
    byUser.set(e.user_email, rows)
  }
  const result: (WorkBlock & { reallocate?: boolean })[] = []
  const dayOf = billingCalendar()
  const boundaries = new Map<number, number>()
  for (const [user, rows] of byUser) {
    // A user may subsequently identify the client of an initially untracked input.
    rows.sort(
      (a, b) => a.at - b.at || Number(b.kind === 'clock_stop') - Number(a.kind === 'clock_stop'),
    )
    const days = new Map<number, { start: number; end: number; events: TimeActivityRow[] }[]>()
    for (const [i, e] of rows.entries()) {
      if (e.project_id !== project) continue
      const day = dayOf(e.at)
      if (!boundaries.has(day)) boundaries.set(day, midnight(iso(day + DAY), dayOf))
      const end = Math.min(
        now,
        e.at + idle * 60000,
        rows[i + 1]?.at ?? Infinity,
        boundaries.get(day)!,
      )
      if (end <= e.at) continue
      const blocks = days.get(day) ?? []
      const last = blocks.at(-1)
      // A later attribution must not merge across a previously recorded
      // stop. The neighboring clock IDs carry reviews and owner decisions.
      if (last?.end === e.at && rows[i - 1]?.kind !== 'clock_stop') {
        last.end = end
        last.events.push(e)
      } else blocks.push({ start: e.at, end, events: [e] })
      days.set(day, blocks)
    }
    for (const blocks of days.values()) {
      let elapsed = 0
      let counted = 0
      let reallocate = false
      for (const block of blocks) {
        // An earlier input assigned after a later draft was materialized can
        // move a rounding increment between the two rows. Only that user's
        // remaining drafts on this day may need a downward correction.
        reallocate ||= block.events.some((e) => e.id.startsWith('outcome:'))
        elapsed += block.end - block.start
        const cumulative = roundUpMinutes(elapsed / 60000, step)
        const started_at = new Date(block.start).toISOString()
        result.push({
          ...(reallocate ? { reallocate: true } : {}),
          project_id: project,
          user_email: user,
          key: 'clock:' + project + ':' + user + ':' + started_at,
          started_at,
          ended_at: new Date(block.end - 1).toISOString(),
          raw_minutes: Math.ceil((block.end - block.start) / 60000),
          billable_minutes: cumulative - counted,
          event_count: block.events.length,
          sources: [...new Set(block.events.map((e) => e.kind as ActivityEventKind))],
          refs: [],
          source: 'auto',
          status: 'draft',
        })
        counted = cumulative
      }
    }
  }
  return result
}
