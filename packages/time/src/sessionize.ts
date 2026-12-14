import {
  ACTIVITY_EVENT_KINDS,
  type ActivityEvent,
  type ActivityEventKind,
  DEFAULT_IDLE_MIN,
  DEFAULT_ROUND_MIN,
  type SessionizeOptions,
  type TimeEntryRecord,
  type WorkBlock,
} from './types'

const VALID_KINDS: ReadonlySet<string> = new Set(ACTIVITY_EVENT_KINDS)
const MINUTE_MS = 60_000

// A total logged over dates has no clock interval. Keep the inclusive dates
// in the same source reference that already follows entries between hubs.
export function workRange(entry: Pick<TimeEntryRecord, 'source' | 'source_ref'>) {
  if (entry.source !== 'manual') return
  const match = /^manual-range:(\d{4}-\d{2}-\d{2}):(\d{4}-\d{2}-\d{2}):.+$/.exec(
    entry.source_ref ?? '',
  )
  if (!match || match[1] > match[2]) return
  for (const day of [match[1], match[2]]) {
    const stamp = Date.parse(day)
    if (!Number.isFinite(stamp) || new Date(stamp).toISOString().slice(0, 10) !== day) return
  }
  return { from: match[1], to: match[2] }
}

/** Parse an epoch-ms number or ISO string into finite epoch ms, or null if invalid. */
export function parseTimestampMs(value: number | string | null | undefined): number | null {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? Math.trunc(value) : null
  }
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (!trimmed) return null
    const parsed = Date.parse(trimmed)
    return Number.isNaN(parsed) ? null : parsed
  }
  return null
}

/** Validate a positive integer minute configuration value (`idleMin`, `roundMin`). */
function assertPositiveMinutes(value: number, name: string): number {
  if (!Number.isFinite(value) || value <= 0) {
    throw new RangeError(`${name} must be a positive number (received ${String(value)})`)
  }
  return value
}

/**
 * Round raw active minutes UP to the nearest `roundMin` increment.
 * Non-positive durations stay 0; any positive duration rounds up to at least `roundMin`.
 */
export function roundUpMinutes(rawMinutes: number, roundMin: number): number {
  const step = assertPositiveMinutes(roundMin, 'roundMin')
  if (!Number.isFinite(rawMinutes) || rawMinutes <= 0) return 0
  return Math.ceil(rawMinutes / step) * step
}

/** Effective billed minutes for an entry after applying manual adjustment (clamped at 0). */
export function effectiveMinutes(
  entry: Pick<TimeEntryRecord, 'billable_minutes' | 'adjustment_min'>,
): number {
  const base = Number.isFinite(entry.billable_minutes) ? Math.round(entry.billable_minutes) : 0
  const adj = Number.isFinite(entry.adjustment_min) ? Math.round(entry.adjustment_min) : 0
  return Math.max(0, base + adj)
}

interface NormalizedEvent {
  project_id: string
  user_email: string
  kind: ActivityEventKind
  at: number
  ref: string | null
}

/**
 * Merge raw human-active events per `(project_id, user_email)` into contiguous `draft`
 * work blocks. A block closes whenever the gap to the next event exceeds `idleMin`,
 * and each billable work block rounds UP to `roundMin` increments.
 */
export function sessionizeActivity(
  events: readonly ActivityEvent[],
  options: SessionizeOptions = {},
): WorkBlock[] {
  const idleMin = assertPositiveMinutes(options.idleMin ?? DEFAULT_IDLE_MIN, 'idleMin')
  const roundMin = assertPositiveMinutes(options.roundMin ?? DEFAULT_ROUND_MIN, 'roundMin')
  const idleGapMs = idleMin * MINUTE_MS

  const groups = new Map<string, NormalizedEvent[]>()

  for (const event of events) {
    // A reconnect (including a restored tab after reboot) is not work.
    // Filter before grouping so probes cannot bridge an idle gap either.
    if (!event || event.kind === 'ws_visible' || !VALID_KINDS.has(event.kind)) continue
    const projectId = event.project_id.trim().toLowerCase()
    const userEmail = event.user_email.trim().toLowerCase()
    const at = parseTimestampMs(event.at)
    if (!projectId || !userEmail || at === null) continue
    const key = `${projectId}\0${userEmail}`
    let bucket = groups.get(key)
    if (!bucket) {
      bucket = []
      groups.set(key, bucket)
    }
    const ref = typeof event.ref === 'string' && event.ref.trim() ? event.ref.trim() : null
    bucket.push({ project_id: projectId, user_email: userEmail, kind: event.kind, at, ref })
  }

  const blocks: WorkBlock[] = []

  for (const group of groups.values()) {
    group.sort((a, b) => a.at - b.at)

    let startMs = group[0].at
    let endMs = group[0].at
    let count = 1
    const sources = new Set<ActivityEventKind>([group[0].kind])
    const refs = new Set<string>(group[0].ref ? [group[0].ref] : [])

    const flush = () => {
      const startedAt = new Date(startMs).toISOString()
      const endedAt = new Date(endMs).toISOString()
      const elapsedMs = Math.max(0, endMs - startMs)
      const rawMinutes = Math.max(1, Math.ceil(elapsedMs / MINUTE_MS))
      const billableMinutes = roundUpMinutes(rawMinutes, roundMin)
      const first = group[0]
      blocks.push({
        key: `${first.project_id}:${first.user_email}:${startedAt}`,
        project_id: first.project_id,
        user_email: first.user_email,
        started_at: startedAt,
        ended_at: endedAt,
        raw_minutes: rawMinutes,
        billable_minutes: billableMinutes,
        event_count: count,
        sources: [...sources],
        refs: [...refs],
        status: 'draft',
        source: 'auto',
      })
    }

    for (let i = 1; i < group.length; i += 1) {
      const next = group[i]
      if (next.at - endMs > idleGapMs) {
        flush()
        startMs = next.at
        endMs = next.at
        count = 1
        sources.clear()
        refs.clear()
        sources.add(next.kind)
        if (next.ref) refs.add(next.ref)
      } else {
        endMs = Math.max(endMs, next.at)
        count += 1
        sources.add(next.kind)
        if (next.ref) refs.add(next.ref)
      }
    }
    flush()
  }

  return blocks.sort(
    (a, b) =>
      a.started_at.localeCompare(b.started_at) ||
      a.project_id.localeCompare(b.project_id) ||
      a.user_email.localeCompare(b.user_email),
  )
}
