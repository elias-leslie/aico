// Antigravity (`agy usage`) quota collector: parses JSON or structured text
// output from `agy usage` into standard usage.db readings (5-hour session and
// 7-day weekly windows), keyed per Google account via `accountProviderKey`.

import { accountProviderKey } from './accounts'
import type { Database } from './db'
import { storeReading } from './readings'

const AGY_SOURCE = 'agy_usage'

export interface ParsedAgyWindow {
  windowMinutes: number
  usedPercent: number
  resetsAtMs: number | null
}

function parseTimestampMs(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return value > 1e12 ? value : value * 1000
  }
  if (typeof value === 'string' && value.trim()) {
    const parsed = Date.parse(value.trim())
    if (Number.isFinite(parsed)) return parsed
  }
  return null
}

function windowMinutesFromLabel(label: string): number | null {
  const lower = label.toLowerCase()
  const hours = /(\d+)\s*(?:h|hr|hour)/.exec(lower)
  if (hours) return Number(hours[1]) * 60
  const days = /(\d+)\s*(?:d|day)/.exec(lower)
  if (days) return Number(days[1]) * 1440
  if (lower.includes('week')) return 10_080
  if (lower.includes('session') || lower.includes('five')) return 300
  if (lower.includes('day') || lower.includes('daily')) return 1440
  return null
}

function pushWindow(
  out: Map<number, ParsedAgyWindow>,
  windowMinutes: number,
  usedPercent: number,
  resetsAtMs: number | null,
) {
  if (!Number.isFinite(usedPercent) || usedPercent < 0 || usedPercent > 100) return
  const existing = out.get(windowMinutes)
  // Conservative: if multiple model buckets share a window duration, keep the highest usage %.
  if (!existing || usedPercent > existing.usedPercent) {
    out.set(windowMinutes, { windowMinutes, usedPercent, resetsAtMs })
  }
}

/** Parse `agy usage` output (JSON or plain text) into normalized quota windows. */
export function parseAgyUsage(raw: string): ParsedAgyWindow[] {
  const trimmed = raw.trim()
  if (!trimmed) return []
  const byWindow = new Map<number, ParsedAgyWindow>()

  // 1. JSON format (e.g. `{ windows: [{ window_minutes|label, used_percent|remaining_percent, resets_at }] }`
  //    or `{ buckets: [...] }`).
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed) as unknown
      const list = Array.isArray(parsed)
        ? parsed
        : Array.isArray((parsed as Record<string, unknown>)?.windows)
          ? ((parsed as Record<string, unknown>).windows as unknown[])
          : Array.isArray((parsed as Record<string, unknown>)?.buckets)
            ? ((parsed as Record<string, unknown>).buckets as unknown[])
            : []
      for (const item of list) {
        if (!item || typeof item !== 'object') continue
        const row = item as Record<string, unknown>
        const minutes =
          typeof row.window_minutes === 'number' && row.window_minutes > 0
            ? row.window_minutes
            : typeof row.windowMinutes === 'number' && row.windowMinutes > 0
              ? row.windowMinutes
              : typeof row.label === 'string'
                ? windowMinutesFromLabel(row.label)
                : typeof row.window === 'string'
                  ? windowMinutesFromLabel(row.window)
                  : null
        if (!minutes) continue
        const used =
          typeof row.used_percent === 'number'
            ? row.used_percent
            : typeof row.usedPercent === 'number'
              ? row.usedPercent
              : typeof row.remaining_percent === 'number'
                ? 100 - row.remaining_percent
                : typeof row.remainingPercent === 'number'
                  ? 100 - row.remainingPercent
                  : null
        if (used === null) continue
        const resetsAtMs = parseTimestampMs(row.resets_at ?? row.resetsAt ?? null)
        pushWindow(byWindow, minutes, used, resetsAtMs)
      }
      if (byWindow.size > 0) return [...byWindow.values()]
    } catch {
      // Fall through to plain-text parsing.
    }
  }

  // 2. Plain-text lines, e.g. "5h session: 42% used (resets 2026-12-09T18:00:00Z)"
  //    or "Weekly limit: 75% remaining"
  for (const line of trimmed.split('\n')) {
    const minutes = windowMinutesFromLabel(line)
    if (!minutes) continue
    const usedMatch = /(\d+(?:\.\d+)?)\s*%\s*used/i.exec(line)
    const remMatch = /(\d+(?:\.\d+)?)\s*%\s*(?:left|remaining)/i.exec(line)
    const used = usedMatch ? Number(usedMatch[1]) : remMatch ? 100 - Number(remMatch[1]) : null
    if (used === null) continue
    const isoMatch = /(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2}))/.exec(
      line,
    )
    pushWindow(byWindow, minutes, used, isoMatch ? parseTimestampMs(isoMatch[1]) : null)
  }

  return [...byWindow.values()]
}

/** Store parsed `agy usage` readings in `usage.db` under `antigravity` or `antigravity:<accountId>`. */
export function collectAgyUsage(
  db: Database,
  rawOutput: string,
  options: { accountId?: string | null; observedAtMs?: number; minIntervalS?: number } = {},
): number {
  const windows = parseAgyUsage(rawOutput)
  if (!windows.length) return 0
  const provider = accountProviderKey('antigravity', options.accountId)
  const observedAt = options.observedAtMs ?? Date.now()
  const minIntervalS = options.minIntervalS ?? 300
  let stored = 0
  for (const win of windows) {
    if (
      storeReading(
        db,
        {
          provider,
          window_minutes: win.windowMinutes,
          observedAt,
          used_percent: win.usedPercent,
          resetsAt: win.resetsAtMs,
          source: AGY_SOURCE,
          plan_type: null,
        },
        minIntervalS,
      )
    ) {
      stored += 1
    }
  }
  return stored
}
