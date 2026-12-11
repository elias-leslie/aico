import { parseTimestampMs, roundUpMinutes } from './sessionize'
import {
  type AgentDaySummary,
  type AgentTranscript,
  DEFAULT_ROUND_MIN,
  type SummarizeAgentOptions,
} from './types'

const DAY_MS = 86_400_000
const MINUTE_MS = 60_000

interface Span {
  start: number
  end: number
}

function utcDayKey(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10)
}

function utcDayStartMs(ms: number): number {
  const d = new Date(ms)
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate())
}

/** Split an interval `[start, end)` across UTC calendar days. */
function splitByUtcDay(start: number, end: number): { day: string; span: Span }[] {
  const parts: { day: string; span: Span }[] = []
  let cursor = start
  while (cursor < end) {
    const dayStart = utcDayStartMs(cursor)
    const nextDay = dayStart + DAY_MS
    const sliceEnd = Math.min(end, nextDay)
    parts.push({ day: utcDayKey(dayStart), span: { start: cursor, end: sliceEnd } })
    cursor = sliceEnd
  }
  return parts
}

/** Merge overlapping or touching half-open intervals `[start, end)`. */
function mergeSpans(spans: readonly Span[]): Span[] {
  if (spans.length === 0) return []
  const sorted = [...spans].sort((a, b) => a.start - b.start || a.end - b.end)
  const merged: Span[] = [{ ...sorted[0] }]
  for (let i = 1; i < sorted.length; i += 1) {
    const prev = merged[merged.length - 1]
    const curr = sorted[i]
    if (curr.start <= prev.end) {
      prev.end = Math.max(prev.end, curr.end)
    } else {
      merged.push({ ...curr })
    }
  }
  return merged
}

/** Subtract sorted/merged `cutouts` from merged `base` intervals. */
function subtractSpans(base: readonly Span[], cutouts: readonly Span[]): Span[] {
  if (base.length === 0 || cutouts.length === 0) return [...base]
  const mergedCuts = mergeSpans(cutouts)
  const result: Span[] = []
  for (const seg of base) {
    let cursor = seg.start
    for (const cut of mergedCuts) {
      if (cut.end <= cursor) continue
      if (cut.start >= seg.end) break
      if (cut.start > cursor) {
        result.push({ start: cursor, end: Math.min(cut.start, seg.end) })
      }
      cursor = Math.max(cursor, cut.end)
      if (cursor >= seg.end) break
    }
    if (cursor < seg.end) {
      result.push({ start: cursor, end: seg.end })
    }
  }
  return result
}

function sumSpanMs(spans: readonly Span[]): number {
  let total = 0
  for (const s of spans) total += Math.max(0, s.end - s.start)
  return total
}

interface DayBucket {
  project_id: string
  user_email: string
  day: string
  spans: Span[]
  sessionIds: Set<string>
}

/**
 * Summarize unattended agent hours per `(project_id, user_email, day)`.
 *
 * Overlapping agent runs are merged so concurrent agents never double-count wall-clock
 * hours. When `options.humanBlocks` is provided, intervals where the human was already
 * actively working on that project are subtracted so only truly unattended agent time
 * is offered for optional 1-click inclusion.
 */
export function summarizeAgentHours(
  transcripts: readonly AgentTranscript[],
  options: SummarizeAgentOptions = {},
): AgentDaySummary[] {
  const roundMin = options.roundMin ?? DEFAULT_ROUND_MIN
  if (!Number.isFinite(roundMin) || roundMin <= 0) {
    throw new RangeError(`roundMin must be a positive number (received ${String(roundMin)})`)
  }

  const buckets = new Map<string, DayBucket>()

  for (const transcript of transcripts) {
    if (!transcript || transcript.test === true) continue
    const projectId =
      typeof transcript.project_id === 'string' ? transcript.project_id.trim().toLowerCase() : ''
    const userEmail =
      typeof transcript.user_email === 'string' ? transcript.user_email.trim().toLowerCase() : ''
    const start = parseTimestampMs(transcript.started_at)
    const end = parseTimestampMs(transcript.ended_at)
    if (!projectId || !userEmail || start === null || end === null || end <= start) continue

    for (const { day, span } of splitByUtcDay(start, end)) {
      const key = `${projectId}\0${userEmail}\0${day}`
      let bucket = buckets.get(key)
      if (!bucket) {
        bucket = {
          project_id: projectId,
          user_email: userEmail,
          day,
          spans: [],
          sessionIds: new Set<string>(),
        }
        buckets.set(key, bucket)
      }
      bucket.spans.push(span)
      if (transcript.id) bucket.sessionIds.add(transcript.id)
    }
  }

  // Index optional human intervals by `(project_id, user_email, day)` for subtraction.
  const humanByKey = new Map<string, Span[]>()
  for (const block of options.humanBlocks ?? []) {
    const projectId = block.project_id.trim().toLowerCase()
    const userEmail = block.user_email.trim().toLowerCase()
    const start = parseTimestampMs(block.started_at)
    const end = parseTimestampMs(block.ended_at)
    if (!projectId || !userEmail || start === null || end === null || end <= start) continue
    for (const { day, span } of splitByUtcDay(start, end)) {
      const key = `${projectId}\0${userEmail}\0${day}`
      let list = humanByKey.get(key)
      if (!list) {
        list = []
        humanByKey.set(key, list)
      }
      list.push(span)
    }
  }

  const summaries: AgentDaySummary[] = []

  for (const [key, bucket] of buckets) {
    const mergedAgent = mergeSpans(bucket.spans)
    const rawMs = sumSpanMs(mergedAgent)
    const humanCutouts = humanByKey.get(key) ?? []
    const unattendedSpans = subtractSpans(mergedAgent, humanCutouts)
    const unattendedMs = sumSpanMs(unattendedSpans)
    const rawMinutes = Math.round(rawMs / MINUTE_MS)
    const unattendedMinutes =
      unattendedMs > 0 ? Math.max(1, Math.round(unattendedMs / MINUTE_MS)) : 0
    if (unattendedMinutes <= 0) continue

    const earliest = mergedAgent[0].start
    const latest = mergedAgent[mergedAgent.length - 1].end

    summaries.push({
      project_id: bucket.project_id,
      user_email: bucket.user_email,
      day: bucket.day,
      raw_minutes: Math.max(1, rawMinutes),
      unattended_minutes: unattendedMinutes,
      rounded_minutes: roundUpMinutes(unattendedMinutes, roundMin),
      session_count: bucket.sessionIds.size,
      session_ids: [...bucket.sessionIds].sort(),
      started_at: new Date(earliest).toISOString(),
      ended_at: new Date(latest).toISOString(),
    })
  }

  return summaries.sort(
    (a, b) =>
      a.day.localeCompare(b.day) ||
      a.project_id.localeCompare(b.project_id) ||
      a.user_email.localeCompare(b.user_email),
  )
}
