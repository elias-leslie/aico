import type { AskPort } from '@aico/notify'
import type { InvoiceSnapshot } from '@aico/time'
import { midnight, ownerDay } from './billing-cycle'
import { delivery, type RequestRecord } from './billing-mail'
import { hours, money } from './billing-pdf'
import type { WebStore } from './db'
import { HttpError } from './tether'

// The signed-in contact decides whether to proceed. Only the owner records cash.
// Keep the receipt separate so a late mail/approval update cannot erase it.
type Sent = RequestRecord & { at: number; status: string; project: string; to: string }
export type Refresh = {
  id: string
  cents: number
  minutes: number
  at: number
  remainingMinutes?: number
  paidAt?: number
  status: 'requested' | 'unconfirmed' | 'approved' | 'declined' | 'received' | 'withdrawn'
}
export const refreshKey = (project: string, id: string) => 'sent:' + project + ':refresh:' + id
export const paymentKey = (project: string, id: string) => 'refresh-payment:' + project + ':' + id
const reminderKey = (project: string, id: string) => 'refresh-notice:' + project + ':' + id

export function refreshReceipts(
  store: WebStore,
  project: string,
): { paidAt: number; cents: number; minutes: number }[] {
  return store
    .listOwnerBilling('refresh-payment:' + project)
    .flatMap(({ data }) => {
      const row = JSON.parse(data)
      return row.project === project && row.paidAt
        ? [{ paidAt: row.paidAt, cents: row.cents, minutes: row.minutes }]
        : []
    })
    .sort((a, b) => a.paidAt - b.paidAt)
}

export function latestRefresh(store: WebStore, project: string): Refresh | undefined {
  const latest = store
    .listOwnerBilling('sent:' + project + ':refresh')
    .map(({ data }) => JSON.parse(data) as Sent)
    .filter((s) => s.project === project && s.request?.refresh)
    .sort((a, b) => b.at - a.at)[0]
  if (!latest) return
  const { request, at } = latest
  const { id, decision } = request
  const result = JSON.parse(store.ownerBilling(paymentKey(project, id)) ?? 'null')
  const status: Refresh['status'] = result?.paidAt
    ? 'received'
    : result?.withdrawnAt
      ? 'withdrawn'
      : decision
        ? decision.cents
          ? 'approved'
          : 'declined'
        : latest.status === 'sent'
          ? 'requested'
          : 'unconfirmed'
  return {
    id,
    at,
    ...request.refresh!,
    remainingMinutes: request.remainingMinutes,
    status,
    ...(result?.paidAt ? { paidAt: result.paidAt } : {}),
  }
}
export function outstanding(r: Refresh | undefined) {
  return r?.status === 'requested' || r?.status === 'approved' || r?.status === 'unconfirmed'
}

// The owner verified the corrected update in Gmail. Keep the existing approval
// link and receipt intact, and count only the work in that reviewed copy.
export function confirmRefreshDelivery(
  store: WebStore,
  invoice: InvoiceSnapshot,
  id: string,
  at: number,
): Refresh {
  const project = invoice.project_id
  const cycle = invoice.presentation?.cycle
  const plan = invoice.retainer_summary
  const key = refreshKey(project, id)
  return store.syncHandle().transaction(() => {
    const latest = latestRefresh(store, project)
    const saved = JSON.parse(store.ownerBilling(key) ?? 'null') as Sent | null
    if (
      latest?.id !== id ||
      latest.status === 'withdrawn' ||
      latest.status === 'received' ||
      saved?.project !== project ||
      saved.request.id !== id ||
      saved.status !== 'unconfirmed'
    )
      throw new HttpError(409, 'Check the latest refresh and its delivery status.')
    const { request } = saved
    const destination = delivery(store, project)
    if (
      !cycle?.refresh ||
      !plan?.prepaid ||
      !Number.isFinite(at) ||
      !Number.isFinite(saved.at) ||
      saved.to !== destination.to ||
      saved.approver !== destination.approver ||
      saved.at > at ||
      ownerDay(saved.at) < cycle.from ||
      ownerDay(at) > cycle.to ||
      request.through !== cycle.to ||
      request.rateCents !== plan.overage_rate_cents ||
      request.includedMinutes !== plan.available_minutes ||
      request.requestedCents !== cycle.refresh.cents ||
      latest.cents !== cycle.refresh.cents ||
      latest.minutes !== cycle.refresh.minutes
    )
      throw new HttpError(
        409,
        'The recipients or refresh terms changed. Check the original request.',
      )
    const { usedMinutes, remainingMinutes } = request
    store.saveOwnerBilling(key, {
      ...saved,
      status: 'sent',
      deliveryConfirmed: {
        at,
        previous: { usedMinutes, remainingMinutes, coverage: saved.coverage },
      },
      // If the contact answered while the owner was checking Sent, preserve
      // exactly what they saw. Only the work coverage needs updating.
      request: request.decision
        ? request
        : {
            ...request,
            usedMinutes: plan.used_minutes,
            remainingMinutes: plan.remaining_minutes,
          },
      coverage: Object.fromEntries(invoice.line_items.map((line) => [line.entry_id, line.minutes])),
    })
    return latestRefresh(store, project)!
  })
}

export function closedReceiptTime(invoice: InvoiceSnapshot, at: number): boolean {
  const day =
    invoice.presentation?.cycle?.to ??
    (/^\d{4}-\d\d-\d\d$/.test(invoice.range_end) ? invoice.range_end : null)
  if (!day) return Date.parse(invoice.range_end) >= at
  const nextDay = new Date(Date.parse(day) + 86_400_000).toISOString().slice(0, 10)
  return at < midnight(nextDay)
}

export function recordReceipt(
  store: WebStore,
  project: string,
  id: string,
  received: unknown,
  at: number,
) {
  if (typeof received !== 'boolean')
    throw new HttpError(422, 'Confirm whether payment was received.')
  const current = latestRefresh(store, project)
  if (!current || current.id !== id) throw new HttpError(409, 'Check the latest refresh request.')
  if (current.status === (received ? 'received' : 'withdrawn')) return current
  if (!outstanding(current)) throw new HttpError(409, 'This refresh is already closed.')
  store.saveOwnerBilling(paymentKey(project, id), {
    project,
    id,
    cents: current.cents,
    minutes: current.minutes,
    ...(received ? { paidAt: at } : { withdrawnAt: at }),
  })
  return latestRefresh(store, project)!
}

export async function receiptNotice(
  store: WebStore,
  asks: AskPort | undefined,
  host: string | undefined | null,
  project: string,
  name: string,
) {
  if (!asks || !host) return
  const row = latestRefresh(store, project)
  if (!row) return
  const key = reminderKey(project, row.id)
  const notice = store.ownerBilling(key)
  if (!outstanding(row)) {
    if (notice) {
      await asks.close(JSON.parse(notice), row.status === 'received' ? 'done' : 'withdraw')
      store.saveOwnerBilling(key, null)
    }
    return
  }
  if (notice) return
  const url = new URL('/projects', 'https://' + host)
  url.searchParams.set('id', project)
  url.searchParams.set('tab', 'time')
  url.hash = 'billing-refresh'
  const id = await asks.create({
    origin: 'notice',
    requester: 'Aico Billing',
    command: null,
    options: [],
    open: url.href,
    question: 'Have you received ' + money(row.cents) + ' for the ' + name + ' retainer refresh?',
    body:
      'Leave this open until the payment arrives. Open Billing and confirm receipt to credit ' +
      hours(row.minutes) +
      ' once. Approval alone adds no time.',
  })
  store.saveOwnerBilling(key, id)
  const after = latestRefresh(store, project)
  if (after?.id !== row.id || !outstanding(after)) {
    await asks.close(id, after?.id === row.id && after.status === 'received' ? 'done' : 'withdraw')
    store.saveOwnerBilling(key, null)
  }
}
