// This is a proposal only. Never change the underlying timestamps or a posted amount.
import { effectiveMinutes, roundUpMinutes } from '@aico/time'
import policy from '../data/invoice-work.json' with { type: 'json' }
import type { TimeEntryRow, WebStore } from './db'
import { fingerprint } from './invoice-work'

const minute = 60_000
interface Estimate {
  minutes: number
  active: number
  reason: string
  revision: string
}

interface Span {
  row: TimeEntryRow
  start: number
  end: number
  duration: number
  session: string | null
}

// Each project has its own step and inactivity cutoff. Short returns to the same
// conversation share one rounding increment, but the idle gaps contribute no time.
export function workPeriods(store: WebStore, project: string, from: string, to: string) {
  const settings = store.getProjectSettings(project)
  const result = new Map<string, Estimate>()
  if (!settings?.billing_enabled) return result
  const rows = store.listTimeEntries({ projectId: project, from, to, billableOnly: true })
  const people = new Map<string, TimeEntryRow[]>()
  for (const row of rows) {
    if (
      row.source === 'agent' ||
      row.started_at < from ||
      JSON.parse(store.invoiceReview(project, row.id) ?? 'null')?.state === 'excluded'
    )
      continue
    const list = people.get(row.user_email) ?? []
    list.push(row)
    people.set(row.user_email, list)
  }
  for (const person of people.values()) {
    let period: Span[] = []
    const flush = () => {
      if (!period.length) return
      const total = period.reduce((sum, s) => sum + s.duration, 0)
      const rounded = roundUpMinutes(total / minute, settings.billing_round_min)
      const fixed = period
        .filter((s) => s.row.status !== 'draft')
        .reduce((sum, s) => sum + effectiveMinutes(s.row), 0)
      const drafts = period.filter((s) => s.row.status === 'draft')
      let left = Math.max(0, rounded - fixed)
      let duration = drafts.reduce((sum, s) => sum + s.duration, 0)
      const revision = fingerprint([
        rounded,
        period.map((s) => [
          s.row.id,
          s.start,
          s.end,
          s.duration,
          s.row.status,
          effectiveMinutes(s.row),
        ]),
      ])
      let restCapacity = drafts.reduce((sum, s) => sum + effectiveMinutes(s.row), 0)
      for (const span of drafts) {
        // Reserve enough capacity for later rows even when a tiny span borders a full increment.
        restCapacity -= effectiveMinutes(span.row)
        const minutes = Math.min(
          effectiveMinutes(span.row),
          Math.max(left - restCapacity, Math.round((left * span.duration) / duration)),
        )
        result.set(span.row.id, {
          minutes,
          active: Math.ceil(span.duration / minute),
          revision,
          reason:
            period.length > 1
              ? 'Shared rounding across the same conversation. Gaps omitted.'
              : 'Based on active interactions.',
        })
        left -= minutes
        duration -= span.duration
      }
      period = []
    }
    for (const row of person) {
      const fixed = (reason: string, minutes = 0) => {
        result.set(row.id, {
          minutes,
          active: 0,
          reason,
          revision: fingerprint([row.id, minutes, reason]),
        })
      }
      if (row.source !== 'auto' || (row.adjustment_min && row.status === 'draft')) {
        flush()
        fixed('Entered or adjusted by hand.', effectiveMinutes(row))
        continue
      }
      const start = Date.parse(row.started_at)
      const end = Date.parse(row.ended_at)
      const activity = store.listTimeActivity({
        projectId: project,
        userEmail: row.user_email,
        fromMs: start,
        toMs: end,
      })
      const signals = activity.filter((a) => a.kind !== 'ws_visible' && a.kind !== 'git_commit')
      if (!signals.length) {
        fixed(
          !activity.length
            ? 'No local activity. Check the original time.'
            : activity.some((e) => e.kind === 'git_commit')
              ? 'Code change only. Check for work already counted.'
              : 'Window visible only.',
        )
        continue
      }
      const overlapping = person.some(
        (other) =>
          other.id !== row.id &&
          other.started_at < row.ended_at &&
          other.ended_at > row.started_at &&
          other.started_at !== other.ended_at,
      )
      if (overlapping) {
        flush()
        fixed('Overlaps another entry for this person. Review before adding time.')
        continue
      }
      let duration = 0
      for (let i = 1; i < signals.length; i++) {
        const gap = signals[i].at - signals[i - 1].at
        if (gap <= settings.billing_idle_min * minute) duration += gap
      }
      if (!duration) {
        fixed('No measured duration. Confirm any time spent here.')
        continue
      }
      const session = signals.every((a) => a.session_id === signals[0].session_id)
        ? signals[0].session_id
        : null
      const prior = period.at(-1)
      if (
        prior &&
        (!session ||
          prior.session !== session ||
          signals[0].at - prior.end > policy.journal.relatedGapMinutes * minute ||
          prior.row.started_at.slice(0, 10) !== row.started_at.slice(0, 10))
      )
        flush()
      period.push({
        row,
        session,
        duration,
        start: signals[0].at,
        end: signals[signals.length - 1].at,
      })
    }
    flush()
  }
  return result
}
