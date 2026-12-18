import type { Registry } from '@aico/tasks'
import { effectiveMinutes, workRange } from '@aico/time'
import { agreement, billingCycle, ownerDay } from './billing-cycle'
import type { Adjustment } from './billing-reconciliation'
import type { TimeEntryRow, WebStore } from './db'
import { draftReviews, fingerprint, preferences, publicTextPolicy } from './invoice-work'
import { cycleEntry, monthlyReview } from './monthly-review'

type Project = { id: string; rootPath: string | null }
type Visible = TimeEntryRow & { use_note_for_review?: true }

// Keep the original addresses on each row. For owner audits, send only the
// project aliases needed to compare this window's clocks and local signals.
export function auditAliases(
  store: WebStore,
  projectId: string,
  rows: { user_email: string }[],
  activity: { user_email: string }[],
) {
  const { aliases } = preferences(store, projectId)
  const used: Record<string, string> = {}
  if (!Object.keys(aliases).length) return used
  for (const records of [rows, activity]) {
    for (const { user_email } of records) {
      const email = user_email.toLowerCase()
      if (Object.hasOwn(aliases, email)) used[email] = aliases[email]
    }
  }
  return used
}

// The invoice description revision does not change when someone edits a private
// note. Bind edits to the note the caller actually saw, including owner overlays.
export function noteRevision(entry: Visible) {
  return fingerprint([
    entry.id,
    entry.project_id,
    entry.user_email,
    entry.updated_at,
    entry.started_at,
    entry.ended_at,
    entry.source,
    entry.source_ref,
    entry.raw_minutes,
    entry.billable_minutes,
    entry.adjustment_min,
    entry.status,
    entry.billable,
    entry.note,
    entry.use_note_for_review,
  ])
}

// These are the same review decisions used by the Time tab. Work in a narrow
// query can be part of a larger group, so inspect complete periods internally.
// Never publish review context, collect transcripts, or trigger new assessments.
export function auditTime(
  store: WebStore,
  registry: Pick<Registry, 'list'>,
  project: Project,
  viewer: string | null,
  rows: Visible[],
  immutable: Set<string | undefined>,
  frozen: (row: TimeEntryRow) => boolean,
) {
  const locked = (row: TimeEntryRow) =>
    row.status === 'invoiced' || !!row.invoice_id || immutable.has(row.id)
  const rules = viewer && publicTextPolicy(registry, store, project.id)
  const plan = viewer && agreement(store, project.id)
  const reviews: ReturnType<typeof draftReviews> = new Map()
  const pending = new Set<string>()
  const resolutions = new Map<string, Adjustment>()
  const flags = new Map<string, string>()
  const monthly = new Set<string>()
  if (viewer && rules) {
    const prefs = preferences(store, project.id)
    if (plan) {
      const opening = billingCycle(plan, plan.first)
      const periods = new Set<typeof opening>()
      // Time rows arrive in start order. Calculate local midnight boundaries
      // once per period, even if the query spans hundreds of short clocks.
      let period = opening
      for (const row of rows) {
        if (
          locked(row) ||
          frozen(row) ||
          !cycleEntry(row, viewer, plan) ||
          row.started_at < opening.fromIso
        )
          continue
        if (row.started_at > period.toIso) period = billingCycle(plan, ownerDay(row.started_at))
        periods.add(period)
      }
      for (const period of periods) {
        const cycle = store
          .listTimeEntries({
            projectId: project.id,
            from: period.fromIso,
            to: period.toIso,
          })
          .filter(
            (row) =>
              row.started_at >= period.fromIso &&
              !locked(row) &&
              !frozen(row) &&
              cycleEntry(row, viewer, plan),
          )
        const drafts = draftReviews(store, project, cycle, rules, prefs)
        const check = monthlyReview(store, cycle, drafts, rules, period.from)
        for (const [id, review] of drafts) {
          monthly.add(id)
          reviews.set(id, review)
        }
        for (const id of check.pending) pending.add(id)
        for (const item of check.status.reconciled) resolutions.set(item.id, item)
        for (const flag of check.status.flags) flags.set(flag.id, flag.reason)
      }
    }
    const other = rows.filter((row) => !locked(row) && !frozen(row) && !monthly.has(row.id))
    for (const [id, review] of draftReviews(store, project, other, rules, prefs))
      reviews.set(id, review)
  }
  return rows.map((row) => {
    const {
      id,
      project_id,
      user_email,
      user_name,
      started_at,
      ended_at,
      raw_minutes,
      source,
      source_ref,
      status,
      billable,
      note,
      updated_at,
      use_note_for_review,
    } = row
    const review = reviews.get(id)?.view
    const resolution = resolutions.get(id)
    const closed = frozen(row)
    const eligible =
      !locked(row) &&
      !closed &&
      billable &&
      source !== 'agent' &&
      effectiveMinutes(row) > 0 &&
      review?.state !== 'excluded'
    return {
      id,
      project_id,
      user_email,
      user_name,
      started_at,
      ended_at,
      raw_minutes,
      source,
      source_ref,
      status,
      billable,
      note,
      updated_at,
      use_note_for_review,
      work_range: workRange(row),
      revision: noteRevision(row),
      locked: locked(row),
      ...(closed && { frozen: true }),
      ...(resolution?.action === 'inactive' && { inactive: true }),
      ...(resolution && {
        resolution: {
          action: resolution.action,
          recorded_minutes: resolution.recordedMinutes,
          minutes: resolution.action === 'include' ? resolution.minutes : 0,
        },
      }),
      pending: monthly.has(id)
        ? pending.has(id)
        : eligible && (status === 'draft' || review?.state === 'suggested'),
      flagged: monthly.has(id) ? flags.has(id) : eligible && review?.state === 'review',
      ...(review && {
        review: {
          state: review.state,
          reason:
            resolution?.action === 'omit'
              ? 'Left off this bill by the owner.'
              : (flags.get(id) ?? review.reason),
          evidence: review.evidence,
        },
      }),
    }
  })
}
