import { effectiveMinutes } from '@aico/time'
import type { TimeEntryRow, WebStore } from './db'
import { objectBody, optionalString, requiredString } from './http'
import { fingerprint } from './invoice-work'
import { HttpError } from './tether'

type Allocation = {
  basis: string
  action: 'include' | 'omit'
  minutes: number
  reason: string
  at: number
  group?: string
}
export type Adjustment = {
  id: string
  started_at: string
  minutes: number
  recordedMinutes: number
  action: Allocation['action'] | 'covered' | 'inactive'
  group?: string
  reason: string
}
export type Flag = {
  id: string
  started_at: string
  minutes: number
  reason: string
  evidence: string[]
  suggestion: string
  canInclude: boolean
  recommendation?: { action: Allocation['action']; minutes: number }
}

const key = (e: TimeEntryRow) => 'time-resolution:' + e.project_id + ':' + e.id
// Editing the underlying time invalidates a choice. A new session note can
// change the wording but cannot undo the owner's allocation.
function basis(e: TimeEntryRow) {
  return fingerprint([
    e.user_email,
    e.source,
    e.source_ref,
    e.started_at,
    e.ended_at,
    e.billable_minutes,
    e.adjustment_min,
  ])
}
export function allocation(store: Pick<WebStore, 'ownerBilling'>, e: TimeEntryRow) {
  const value: Allocation | null = JSON.parse(store.ownerBilling(key(e)) ?? 'null')
  return value?.basis === basis(e) ? value : undefined
}

export function resolveTime(
  store: WebStore,
  project: string,
  review: { flags: Flag[]; reconciled: Adjustment[] },
  entries: unknown,
  step: number,
  now: number,
) {
  if (!Array.isArray(entries) || !entries.length) throw new HttpError(422, 'Choose time to review.')
  const seen = new Set<string>()
  const changes = entries.map((raw) => {
    const item = objectBody(raw)
    const id = requiredString(item, 'id')
    const action = item.action
    const row = store.getTimeEntry(id)
    const prior = review.reconciled.find((a) => a.id === id && a.action !== 'covered')
    const previous = prior?.action === 'inactive' ? undefined : prior
    const flag = review.flags.find((f) => f.id === id)
    if (
      !row ||
      seen.has(id) ||
      row.project_id !== project ||
      row.invoice_id ||
      row.status === 'invoiced' ||
      !row.billable ||
      row.source === 'agent' ||
      (!prior && !flag)
    )
      throw new HttpError(422, 'Choose a current flagged entry or a previous decision.')
    seen.add(id)
    const recorded = effectiveMinutes(row)
    if (
      row.started_at !== (prior ?? flag)!.started_at ||
      recorded !== (prior?.recordedMinutes ?? flag?.minutes)
    )
      throw new HttpError(409, 'Time changed. Refresh Billing and review the latest entries.')
    if (action === 'reopen' && previous) return { key: key(row), value: null }
    if (
      (action !== 'include' && action !== 'omit') ||
      (!flag && !(prior?.action === 'inactive' && action === 'include')) ||
      (action === 'include' && flag?.canInclude === false)
    )
      throw new HttpError(422, 'Choose a valid action for this entry.')
    const minutes = item.minutes === undefined ? recorded : item.minutes
    if (
      typeof minutes !== 'number' ||
      !Number.isInteger(minutes) ||
      minutes <= 0 ||
      minutes > recorded ||
      (minutes !== recorded && minutes % step !== 0) ||
      (action === 'omit' && item.minutes !== undefined)
    )
      throw new HttpError(
        422,
        'Use the recorded time or a smaller amount in ' + step + ' minute steps.',
      )
    const reason = optionalString(item, 'reason', { max: 2000 })?.trim() ?? ''
    const value: Allocation = {
      basis: basis(row),
      action,
      minutes: action === 'include' ? minutes : 0,
      reason,
      at: now,
    }
    return { key: key(row), value }
  })
  // A single shared note describes the included work in this selection.
  // Separate saves using similar words must never merge unrelated tasks.
  const noted = changes.filter((c) => c.value?.action === 'include' && c.value.reason)
  if (noted.length > 1 && noted.every((c) => c.value?.reason === noted[0].value?.reason)) {
    const group = fingerprint([project, now, noted.map((c) => c.key), noted[0].value?.reason])
    for (const change of noted) change.value!.group = group
  }
  store.syncHandle().transaction(() => {
    for (const change of changes) store.saveOwnerBilling(change.key, change.value)
  })
  return { updated: changes.length }
}

// Apply the choice only to invoice inputs. The activity log, raw minutes,
// approvals and any previously issued snapshot retain their original values.
export function invoiceTime(entries: TimeEntryRow[], choices: Adjustment[]) {
  const byId = new Map(choices.map((c) => [c.id, c]))
  return entries.flatMap((entry) => {
    const choice = byId.get(entry.id)
    if (!choice || entry.invoice_id || entry.status === 'invoiced') return [entry]
    if (choice.action !== 'include') return []
    return [{ ...entry, billable_minutes: choice.minutes, adjustment_min: 0 }]
  })
}
