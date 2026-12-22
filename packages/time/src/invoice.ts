import { effectiveMinutes, parseTimestampMs, workRange } from './sessionize'
import {
  type BehindPeer,
  type BillingDiscount,
  type BuildInvoiceInput,
  type BuildInvoiceResult,
  DEFAULT_RETAINER_LABEL,
  type EffectiveRateBreakdown,
  type InvoiceClientSnapshot,
  type InvoiceDiscountLine,
  type InvoiceExpenseInput,
  type InvoiceExpenseLine,
  type InvoiceLineItem,
  type InvoicePersonSummary,
  type InvoicePresentation,
  type InvoiceRateBreakdown,
  type InvoiceRetainerLine,
  type InvoiceRetainerSummary,
  type InvoiceSnapshot,
  type PeerWatermark,
  type ProjectExpense,
  type RateDiscountApplied,
  type RetainerPeriodInput,
  type RetainerPeriodResult,
  type WatermarkInput,
} from './types'

const DATE_ONLY_RE = /^\d{4}-\d{2}-\d{2}$/
const MONTH_ONLY_RE = /^\d{4}-(?:0[1-9]|1[0-2])$/

/**
 * Enumerate every distinct UTC calendar month (`YYYY-MM`) touched by `[startRaw, endRaw]`.
 */
export function calendarMonthsInRange(startRaw: string, endRaw: string): string[] {
  const start = normalizeRangeBound(startRaw, 'start')
  const end = normalizeRangeBound(endRaw, 'end')
  if (!start || !end || end.ms < start.ms) return []
  const dStart = new Date(start.ms)
  const dEnd = new Date(end.ms)
  let year = dStart.getUTCFullYear()
  let month = dStart.getUTCMonth()
  const endYear = dEnd.getUTCFullYear()
  const endMonth = dEnd.getUTCMonth()
  const months: string[] = []
  while (year < endYear || (year === endYear && month <= endMonth)) {
    months.push(`${year}-${String(month + 1).padStart(2, '0')}`)
    month += 1
    if (month >= 12) {
      month = 0
      year += 1
    }
  }
  return months
}

/** Normalize a hub identifier into a collision-free invoice prefix (e.g. `KG` or `KASADIS-GEM`). */
export function formatHubPrefix(hubId: string): string {
  const cleaned = hubId
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
  return cleaned || 'HUB'
}

/** Format a hub-prefixed immutable invoice number: `<HUB>-YYYY-NNN`. */
export function formatInvoiceNumber(hubId: string, year: number, seq: number): string {
  if (!Number.isInteger(year) || year < 1970 || year > 9999) {
    throw new RangeError(`Invalid invoice year: ${String(year)}`)
  }
  if (!Number.isInteger(seq) || seq < 1) {
    throw new RangeError(`Invoice sequence must be a positive integer (received ${String(seq)})`)
  }
  return `${formatHubPrefix(hubId)}-${year}-${String(seq).padStart(3, '0')}`
}

function normalizeRangeBound(
  raw: string,
  bound: 'start' | 'end',
): { ms: number; iso: string } | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  const normalized = DATE_ONLY_RE.test(trimmed)
    ? `${trimmed}${bound === 'start' ? 'T00:00:00.000Z' : 'T23:59:59.999Z'}`
    : trimmed
  const ms = Date.parse(normalized)
  if (Number.isNaN(ms)) return null
  return { ms, iso: new Date(ms).toISOString() }
}

function normalizeWatermarks(input: WatermarkInput | undefined): PeerWatermark[] {
  if (!input) return []
  if (Array.isArray(input)) {
    return input.map((item) => ({
      id: item.id.trim().toLowerCase(),
      email: item.email ? item.email.trim().toLowerCase() : null,
      name: item.name ? item.name.trim() : null,
      synced_at: item.synced_at ? item.synced_at.trim() : null,
    }))
  }
  const out: PeerWatermark[] = []
  for (const [key, value] of Object.entries(input)) {
    const id = key.trim().toLowerCase()
    if (!id) continue
    if (value === null || typeof value === 'string') {
      out.push({
        id,
        email: id.includes('@') ? id : null,
        name: null,
        synced_at: value ? value.trim() : null,
      })
    } else {
      out.push({
        id,
        email: value.email ? value.email.trim().toLowerCase() : id.includes('@') ? id : null,
        name: value.name ? value.name.trim() : null,
        synced_at: value.synced_at ? value.synced_at.trim() : null,
      })
    }
  }
  return out
}

function peerMatchesEmail(peer: PeerWatermark, email: string): boolean {
  const target = email.trim().toLowerCase()
  if (!target) return false
  if (peer.email) {
    return peer.email.trim().toLowerCase() === target
  }
  return peer.id.trim().toLowerCase() === target
}

/**
 * Verify that every required collaborator's latest sync watermark is at or after `rangeEnd`.
 * Refuses period close if any peer has a missing, malformed, or stale watermark.
 */
export function checkPeriodWatermarks(
  rangeEnd: string,
  peers: readonly PeerWatermark[],
):
  | { ok: true; checked: Record<string, string> }
  | { ok: false; error: 'peer_watermark_behind'; range_end: string; peers: BehindPeer[] } {
  const end = normalizeRangeBound(rangeEnd, 'end')
  if (!end) {
    throw new RangeError(`Invalid rangeEnd timestamp: "${rangeEnd}"`)
  }
  const { checked, failure } = assessWatermarks(end, peers)
  return failure ?? { ok: true, checked }
}

// A preview needs both the verified sync times and the same failure that would block issue.
function assessWatermarks(end: { ms: number; iso: string }, peers: readonly PeerWatermark[]) {
  const behind: BehindPeer[] = []
  const checked: Record<string, string> = {}

  for (const peer of peers) {
    const syncedMs = parseTimestampMs(peer.synced_at)
    if (syncedMs === null || syncedMs < end.ms) {
      behind.push({
        id: peer.id,
        email: peer.email ?? null,
        name: peer.name ?? null,
        synced_at: syncedMs === null ? null : new Date(syncedMs).toISOString(),
        required_at: end.iso,
      })
    } else {
      checked[peer.email ?? peer.id] = new Date(syncedMs).toISOString()
    }
  }

  const failure =
    behind.length > 0
      ? ({ ok: false, error: 'peer_watermark_behind', range_end: end.iso, peers: behind } as const)
      : null
  return { checked, failure }
}

/**
 * Compute effective hourly rate (in cents) from an optional going/base rate,
 * a fallback configured rate, and active `rate_cents` discounts.
 */
export function computeEffectiveHourlyRate(
  baseRateCents: number | null | undefined,
  rateCents: number | null | undefined,
  discounts?: readonly BillingDiscount[] | null,
): EffectiveRateBreakdown {
  const rateDiscounts: RateDiscountApplied[] = []
  let totalDiscount = 0
  for (const d of discounts ?? []) {
    if (!d.active || d.kind !== 'rate_cents') continue
    if (typeof d.amount !== 'number' || !Number.isFinite(d.amount)) continue
    const amountCents = Math.round(d.amount)
    if (amountCents <= 0) continue
    rateDiscounts.push({
      id: d.id,
      label: d.label.trim() || 'Rate discount',
      amount_cents: amountCents,
    })
    totalDiscount += amountCents
  }

  const hasBase =
    typeof baseRateCents === 'number' &&
    Number.isFinite(baseRateCents) &&
    Math.round(baseRateCents) > 0
  const fallback =
    typeof rateCents === 'number' && Number.isFinite(rateCents) && rateCents >= 0
      ? Math.round(rateCents)
      : 0

  if (hasBase) {
    const base = Math.round(baseRateCents as number)
    return {
      base_rate_cents: base,
      effective_rate_cents: Math.max(0, base - totalDiscount),
      rate_discounts: rateDiscounts,
      total_rate_discount_cents: totalDiscount,
    }
  }

  return {
    base_rate_cents: rateDiscounts.length > 0 && fallback > 0 ? fallback : null,
    effective_rate_cents: Math.max(0, fallback - totalDiscount),
    rate_discounts: rateDiscounts,
    total_rate_discount_cents: totalDiscount,
  }
}

// Each payment buys time once. A later refresh cannot also cover work that
// already ran past the balance, even if both happened in one statement.
export function computePrepaidRetainer(
  { prior, receipts, overageRateCents, gift }: NonNullable<BuildInvoiceInput['prepaid']>,
  entries: readonly (Pick<InvoiceLineItem, 'started_at' | 'minutes' | 'work_range'> &
    Partial<Pick<InvoiceLineItem, 'ended_at'>>)[],
): InvoiceRetainerSummary {
  const deposits = receipts
    .map((r) => ({ ...r, workBefore: 0 }))
    .sort((a, b) => a.paidAt - b.paidAt)
  const carry = prior ? prior.purchased_minutes - prior.consumed_minutes : 0
  let used = 0
  for (const entry of entries) {
    used += entry.minutes
    const start = Date.parse(entry.started_at)
    // A manual date range posts a single total without clock times. Never
    // spread that work over the days between the two dates.
    const end = entry.work_range
      ? start + entry.minutes * 60_000
      : (parseTimestampMs(entry.ended_at) ?? start + entry.minutes * 60_000)
    // Split the already-rounded total. Measuring the cumulative share at
    // each payment avoids rounding each segment or advancing another entry.
    for (const d of deposits) {
      if (d.paidAt <= start) continue
      d.workBefore +=
        d.paidAt >= end
          ? entry.minutes
          : Math.round((entry.minutes * (d.paidAt - start)) / (end - start))
    }
  }
  // The largest shortfall before any payment (or at close) is the time
  // that could not have been covered by funds already on hand.
  let purchased = 0
  let received = 0
  let shortfall = 0
  for (const d of deposits) {
    shortfall = Math.max(shortfall, d.workBefore - carry - purchased)
    purchased += d.minutes
    received += d.cents
  }
  shortfall = Math.max(shortfall, used - carry - purchased)
  // Gifting the earliest work reduces every cumulative shortfall by the
  // same amount (down to zero). Apply it once to the largest shortfall.
  const gifted =
    gift && Number.isSafeInteger(gift.minutes) && gift.minutes > 0
      ? Math.min(gift.minutes, used)
      : 0
  const extra = Math.max(0, shortfall - gifted)
  const consumed = used - gifted - extra
  return {
    ...(gifted && gift
      ? {
          gift: {
            minutes: gifted,
            label: gift.label.trim() || 'Complimentary time',
            value_cents: Math.round((gifted * overageRateCents) / 60),
            before_overage_minutes: shortfall,
          },
        }
      : {}),
    prepaid: {
      purchased_minutes: (prior?.purchased_minutes ?? 0) + purchased,
      consumed_minutes: (prior?.consumed_minutes ?? 0) + consumed,
      paid_cents: (prior?.paid_cents ?? 0) + received,
      received_cents: received,
    },
    label: 'Prepaid time',
    amount_cents: 0,
    includes_hours: true,
    rollover: true,
    included_minutes: purchased,
    carryover_minutes: carry,
    available_minutes: carry + purchased,
    used_minutes: used,
    remaining_minutes: carry + purchased - consumed,
    expired_minutes: 0,
    overage_minutes: extra,
    overage_rate_cents: overageRateCents,
    overage_cents: Math.round((extra * overageRateCents) / 60),
    overage_waived: false,
    waived_overage_cents: 0,
  }
}

/**
 * Compute monthly retainer included hours, rollover carryover, remaining/expired hours,
 * and overage minutes/cost for a billing period.
 */
export function computeRetainerPeriod(input: RetainerPeriodInput): RetainerPeriodResult {
  const retainerCents =
    typeof input.retainerCents === 'number' &&
    Number.isFinite(input.retainerCents) &&
    input.retainerCents > 0
      ? Math.round(input.retainerCents)
      : 0
  const effectiveRateCents =
    typeof input.effectiveRateCents === 'number' &&
    Number.isFinite(input.effectiveRateCents) &&
    input.effectiveRateCents >= 0
      ? Math.round(input.effectiveRateCents)
      : 0

  let includedMinutes = 0
  if (
    typeof input.retainerHours === 'number' &&
    Number.isFinite(input.retainerHours) &&
    input.retainerHours > 0
  ) {
    includedMinutes = Math.round(input.retainerHours * 60)
  } else if (retainerCents > 0 && effectiveRateCents > 0) {
    includedMinutes = Math.round((retainerCents * 60) / effectiveRateCents)
  }

  const rollover = input.retainerRollover === true
  const carryoverMinutes =
    rollover &&
    typeof input.priorCarryoverMinutes === 'number' &&
    Number.isFinite(input.priorCarryoverMinutes) &&
    input.priorCarryoverMinutes > 0
      ? Math.round(input.priorCarryoverMinutes)
      : 0

  const availableMinutes = includedMinutes + carryoverMinutes
  const usedMinutes =
    typeof input.billableMinutes === 'number' &&
    Number.isFinite(input.billableMinutes) &&
    input.billableMinutes > 0
      ? Math.round(input.billableMinutes)
      : 0

  const overageRateCents =
    typeof input.overageRateCents === 'number' &&
    Number.isFinite(input.overageRateCents) &&
    input.overageRateCents >= 0
      ? Math.round(input.overageRateCents)
      : effectiveRateCents

  if (availableMinutes <= 0) {
    return {
      includedMinutes: 0,
      carryoverMinutes: 0,
      availableMinutes: 0,
      usedMinutes,
      remainingMinutes: 0,
      expiredMinutes: 0,
      overageMinutes: 0,
      overageRateCents,
      overageCents: 0,
      overageWaived: false,
      waivedOverageCents: 0,
    }
  }

  const remainingMinutes = Math.max(0, availableMinutes - usedMinutes)
  const expiredMinutes = rollover ? 0 : remainingMinutes
  const overageMinutes = Math.max(0, usedMinutes - availableMinutes)
  const rawOverageCents =
    overageMinutes > 0 ? Math.round((overageMinutes * overageRateCents) / 60) : 0
  const billOverage = input.billOverage !== false
  const overageWaived = overageMinutes > 0 && !billOverage
  const overageCents = overageWaived ? 0 : rawOverageCents
  const waivedOverageCents = overageWaived ? rawOverageCents : 0

  return {
    includedMinutes,
    carryoverMinutes,
    availableMinutes,
    usedMinutes,
    remainingMinutes,
    expiredMinutes,
    overageMinutes,
    overageRateCents,
    overageCents,
    overageWaived,
    waivedOverageCents,
  }
}

function resolveHourlyRateCents(
  rates: Readonly<Record<string, number>>,
  userEmail: string,
  fallbackDefaultCents?: number,
): number {
  const email = userEmail.trim().toLowerCase()
  const local = email.split('@')[0] ?? ''
  const lookup = new Map<string, number>()
  for (const [key, value] of Object.entries(rates)) {
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
      lookup.set(key.trim().toLowerCase(), value)
    }
  }
  const specific = lookup.get(email) ?? lookup.get(local)
  if (specific !== undefined) return Math.round(specific * 100)
  if (
    typeof fallbackDefaultCents === 'number' &&
    Number.isFinite(fallbackDefaultCents) &&
    fallbackDefaultCents >= 0
  ) {
    return Math.round(fallbackDefaultCents)
  }
  const dollars = lookup.get('default') ?? 0
  return Math.round(dollars * 100)
}

function normalizeClient(
  client: string | InvoiceClientSnapshot | null | undefined,
  fallbackName: string,
): InvoiceClientSnapshot {
  if (!client) return { name: fallbackName }
  if (typeof client === 'string') {
    return { name: client.trim() || fallbackName }
  }
  return {
    name: client.name.trim() || fallbackName,
    ...(client.email ? { email: client.email.trim() } : {}),
    ...(client.address ? { address: client.address.trim() } : {}),
  }
}

function summarizeTitles(titles: string[]): string {
  const [first, second, ...others] = titles
  return others.length > 1 ? `${first}, ${second} and ${others.length} more` : titles.join(', ')
}

// The owner can drill into work and payments by ID. Never copy those keys
// or freeze the caller's private records into the public presentation.
function publicOutcomes(work: NonNullable<InvoicePresentation['outcomes']>) {
  return work.map(({ title, description, minutes }) => ({ title, description, minutes }))
}

function publicCycle({
  payments,
  expensePayments,
  ...cycle
}: NonNullable<InvoicePresentation['cycle']>) {
  return {
    ...cycle,
    ...(payments && {
      payments: payments.map(({ date, cents, minutes, opening }) => ({
        date,
        cents,
        minutes,
        ...(opening !== undefined && { opening }),
      })),
    }),
    ...(expensePayments && {
      expensePayments: expensePayments.map(({ date, cents }) => ({ date, cents })),
    }),
  }
}

function buildPresentation(
  input: NonNullable<BuildInvoiceInput['presentation']>,
  lines: readonly InvoiceLineItem[],
): InvoicePresentation {
  const groups = new Map<
    string,
    {
      title: string
      description: string
      minutes: number
      amount_cents: number
      details: {
        date: string
        description: string
        minutes: number
        work_range?: InvoiceLineItem['work_range']
      }[]
    }
  >()
  // Use each priced line once, in invoice order. Retainer and overage stay separate.
  for (const line of lines) {
    const work = Object.hasOwn(input.work, line.entry_id) ? input.work[line.entry_id] : undefined
    const title = work?.title.trim() || 'Project work'
    const description = work?.description.trim() ?? ''
    let group = groups.get(title)
    if (!group) {
      group = { title, description: '', minutes: 0, amount_cents: 0, details: [] }
      groups.set(title, group)
    }
    // Lead with the first reviewed description and keep every entry in the appendix.
    group.description ||= work?.brief?.trim() || description
    group.minutes += line.minutes
    group.amount_cents += line.amount_cents
    group.details.push({
      date: line.date,
      description,
      minutes: line.minutes,
      ...(line.work_range && { work_range: line.work_range }),
    })
  }
  const outcomes = [
    ...new Set(
      [...groups.values()].map((g) => g.description).filter((text) => /[.!?]$/.test(text)),
    ),
  ].slice(0, 2)
  const lead = outcomes.join(' ')
  const { update } = input
  return {
    ...(update && {
      update: {
        ...(update.since && { since: update.since }),
        minutes: update.minutes,
        work: publicOutcomes(update.work),
      },
    }),
    ...(input.outcomes && { outcomes: publicOutcomes(input.outcomes) }),
    ...(input.narrative ? { narrative: input.narrative } : {}),
    ...(input.cycle ? { cycle: publicCycle(input.cycle) } : {}),
    summary: input.cycle
      ? ''
      : input.summary.trim() ||
        (lead.length <= 360 ? lead : outcomes[0]) ||
        summarizeTitles([...groups.keys()]),
    appendix: input.appendix,
    deliverables: [...groups.values()],
  }
}

function isProjectExpense(item: InvoiceExpenseInput): item is ProjectExpense {
  return 'incurredOn' in item
}

function expenseDateInRange(incurredOn: string, startMs: number, endMs: number): string | null {
  const trimmed = incurredOn.trim()
  if (!trimmed) return null
  if (DATE_ONLY_RE.test(trimmed)) {
    const dayStart = Date.parse(`${trimmed}T00:00:00.000Z`)
    const dayEnd = Date.parse(`${trimmed}T23:59:59.999Z`)
    if (Number.isNaN(dayStart) || Number.isNaN(dayEnd)) return null
    return dayEnd >= startMs && dayStart <= endMs ? trimmed : null
  }
  const ms = Date.parse(trimmed)
  if (Number.isNaN(ms)) return null
  if (ms < startMs || ms > endMs) return null
  return new Date(ms).toISOString().slice(0, 10)
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object') {
    Object.freeze(value)
    for (const key of Object.keys(value as Record<string, unknown>)) {
      deepFreeze((value as Record<string, unknown>)[key])
    }
  }
  return value
}

/**
 * Build a numbered, deeply-frozen immutable invoice snapshot with a period-close
 * peer watermark guard.
 *
 * - Refuses to issue/close the period if ANY contributing collaborator's latest sync
 *   watermark is earlier than `range.end` (`{ ok: false, error: 'peer_watermark_behind', peers }`).
 * - Refuses to double-bill entries that are already `invoiced`.
 * - Embeds a cloned, frozen `line_items` JSON snapshot immune to later edits or HLC LWW sync.
 */
export function buildInvoiceSnapshot(input: BuildInvoiceInput): BuildInvoiceResult {
  const start = normalizeRangeBound(input.range.start, 'start')
  const end = normalizeRangeBound(input.range.end, 'end')
  if (!start || !end) {
    return {
      ok: false,
      error: 'invalid_range',
      detail: 'Start and end dates must be valid ISO dates',
    }
  }
  if (end.ms < start.ms) {
    return {
      ok: false,
      error: 'invalid_range',
      detail: 'Period end must be on or after period start',
    }
  }

  const issuerEmail = input.issuerEmail?.trim().toLowerCase() || null
  const watermarkList = normalizeWatermarks(input.watermarks)

  // Every remote peer listed in `watermarks` (excluding the local issuer) PLUS every
  // non-issuer contributor appearing in `entries` must have synced past `range.end`.
  const requiredPeers: PeerWatermark[] = []
  const seenPeerKeys = new Set<string>()
  for (const peer of watermarkList) {
    if (issuerEmail && peerMatchesEmail(peer, issuerEmail)) continue
    const key = peer.email ?? peer.id
    if (seenPeerKeys.has(key)) continue
    seenPeerKeys.add(key)
    requiredPeers.push(peer)
  }

  const alreadyInvoiced: string[] = []
  const eligible = []

  for (const entry of input.entries) {
    if (entry.status === 'invoiced' || entry.invoice_id !== null) {
      alreadyInvoiced.push(entry.id)
      continue
    }
    if (!entry.billable) continue
    const entryStart = parseTimestampMs(entry.started_at)
    if (entryStart === null) continue
    if (entryStart < start.ms || entryStart > end.ms) continue
    const mins = effectiveMinutes(entry)
    if (mins <= 0) continue
    eligible.push(entry)

    const contributor = entry.user_email.trim().toLowerCase()
    if (contributor && contributor !== issuerEmail) {
      const matched = requiredPeers.some((peer) => peerMatchesEmail(peer, contributor))
      if (!matched) {
        requiredPeers.push({
          id: contributor,
          email: contributor,
          name: entry.user_name?.trim() || null,
          synced_at: null,
        })
      }
    }
  }

  const rangeMonths = calendarMonthsInRange(start.iso, end.iso)
  const normalizeMonths = (raw: readonly string[] | undefined): string[] => {
    if (!raw) return rangeMonths
    const valid = [...new Set(raw.map((m) => m.trim()).filter((m) => MONTH_ONLY_RE.test(m)))]
    return valid.sort()
  }

  let retainerLine: InvoiceRetainerLine | null = null
  let retainerMonths: string[] = []
  if (
    !input.prepaid &&
    input.retainer &&
    typeof input.retainer.amountCents === 'number' &&
    Number.isFinite(input.retainer.amountCents)
  ) {
    const monthlyAmountCents = Math.round(input.retainer.amountCents)
    const months = normalizeMonths(input.retainer.billingMonths)
    if (monthlyAmountCents > 0 && months.length > 0) {
      retainerMonths = months
      const baseLabel = input.retainer.label?.trim() || DEFAULT_RETAINER_LABEL
      const label =
        months.length > 1 ? `${baseLabel} (${months[0]} – ${months[months.length - 1]})` : baseLabel
      retainerLine = {
        label,
        amount_cents: monthlyAmountCents * months.length,
        includes_hours: input.retainer.includesHours !== false,
        billing_months: months,
      }
    }
  }

  const alreadyInvoicedExpenses: string[] = []
  const recurringLines: InvoiceExpenseLine[] = []
  const recurringExpenseMonths: Record<string, string[]> = {}
  const seenRecurringIds = new Set<string>()
  const oneOffExpenses: { expense: ProjectExpense; date: string }[] = []

  const pushRecurringLines = (
    tplId: string,
    description: string,
    category: string | null,
    amountCents: number,
  ) => {
    const months = normalizeMonths(input.recurringBillingMonths?.[tplId])
    if (months.length === 0) return
    recurringExpenseMonths[tplId] = months
    if (months.length === 1) {
      recurringLines.push({
        id: `recurring:${tplId}`,
        kind: 'recurring',
        date: null,
        billing_month: months[0],
        description,
        category,
        amount_cents: amountCents,
        expense_id: null,
        recurring_template_id: tplId,
        user_email: null,
        user_name: null,
      })
      return
    }
    for (const month of months) {
      recurringLines.push({
        id: `recurring:${tplId}:${month}`,
        kind: 'recurring',
        date: month,
        billing_month: month,
        description: `${description} (${month})`,
        category,
        amount_cents: amountCents,
        expense_id: null,
        recurring_template_id: tplId,
        user_email: null,
        user_name: null,
      })
    }
  }

  for (const tpl of input.recurringExpenses ?? []) {
    if (input.prepaid) continue
    if (!tpl.active) continue
    const amountCents = Math.round(tpl.amountCents)
    if (!Number.isFinite(amountCents) || amountCents <= 0) continue
    const tplId = tpl.id.trim()
    if (!tplId || seenRecurringIds.has(tplId)) continue
    seenRecurringIds.add(tplId)
    pushRecurringLines(
      tplId,
      tpl.description.trim() || 'Monthly expense',
      tpl.category?.trim() || null,
      amountCents,
    )
  }

  for (const item of input.expenses ?? []) {
    if (isProjectExpense(item)) {
      if (item.status === 'invoiced' || item.invoiceId !== null) {
        alreadyInvoicedExpenses.push(item.id)
        continue
      }
      if (!item.billable) continue
      const amountCents = Math.round(item.amountCents)
      if (!Number.isFinite(amountCents) || amountCents <= 0) continue
      const date = expenseDateInRange(item.incurredOn, start.ms, end.ms)
      if (!date) continue
      oneOffExpenses.push({ expense: item, date })

      const contributor = item.userEmail.trim().toLowerCase()
      if (contributor && contributor !== issuerEmail) {
        const matched = requiredPeers.some((peer) => peerMatchesEmail(peer, contributor))
        if (!matched) {
          requiredPeers.push({
            id: contributor,
            email: contributor,
            name: item.userName?.trim() || null,
            synced_at: null,
          })
        }
      }
    } else if (!input.prepaid) {
      const amountCents = Math.round(item.amountCents)
      if (!Number.isFinite(amountCents) || amountCents <= 0) continue
      const tplId = item.id.trim()
      if (!tplId || seenRecurringIds.has(tplId)) continue
      seenRecurringIds.add(tplId)
      pushRecurringLines(
        tplId,
        item.description.trim() || 'Monthly expense',
        item.category?.trim() || null,
        amountCents,
      )
    }
  }

  const { checked, failure } = assessWatermarks(end, requiredPeers)
  if (failure && input.preview !== true) return failure

  if (alreadyInvoiced.length > 0) {
    return {
      ok: false,
      error: 'entries_already_invoiced',
      entry_ids: alreadyInvoiced,
    }
  }

  if (alreadyInvoicedExpenses.length > 0) {
    return {
      ok: false,
      error: 'expenses_already_invoiced',
      expense_ids: alreadyInvoicedExpenses,
    }
  }

  const sortedOneOff = [...oneOffExpenses].sort(
    (a, b) => a.date.localeCompare(b.date) || a.expense.id.localeCompare(b.expense.id),
  )
  const expenseLines: InvoiceExpenseLine[] = [
    ...recurringLines,
    ...sortedOneOff.map(({ expense, date }): InvoiceExpenseLine => {
      const email = expense.userEmail.trim().toLowerCase()
      return {
        id: expense.id,
        kind: 'expense',
        date,
        description: expense.description.trim() || 'Project expense',
        category: expense.category?.trim() || null,
        amount_cents: Math.round(expense.amountCents),
        expense_id: expense.id,
        recurring_template_id: expense.recurringTemplateId?.trim() || null,
        user_email: email || null,
        user_name: expense.userName?.trim() || email || null,
      }
    }),
  ]

  if (
    !input.prepaid &&
    retainerLine === null &&
    eligible.length === 0 &&
    expenseLines.length === 0
  ) {
    return {
      ok: false,
      error: 'no_billable_entries',
    }
  }

  const nowMs = parseTimestampMs(input.now) ?? Date.now()
  const issuedAt = new Date(nowMs).toISOString()
  const year = new Date(end.ms).getUTCFullYear()
  const invoiceNumber = formatInvoiceNumber(input.hubId, year, input.seq)
  const invoiceId = input.invoiceId?.trim() || invoiceNumber

  const sorted = [...eligible].sort(
    (a, b) => a.started_at.localeCompare(b.started_at) || a.id.localeCompare(b.id),
  )

  const lineItems: InvoiceLineItem[] = []
  const byPersonMap = new Map<
    string,
    {
      user_email: string
      user_name: string
      minutes: number
      rate_cents: number
      subtotal_cents: number
      entry_count: number
    }
  >()

  const defaultRateRaw = input.rates.default ?? input.rates.DEFAULT
  const defaultRateCents =
    typeof defaultRateRaw === 'number' && Number.isFinite(defaultRateRaw) && defaultRateRaw >= 0
      ? Math.round(defaultRateRaw * 100)
      : 0
  const effectiveRateInfo = computeEffectiveHourlyRate(
    input.baseRateCents,
    defaultRateCents,
    input.discounts,
  )
  const roleTitle = input.roleTitle?.trim() || null
  const rateBreakdown: InvoiceRateBreakdown | null =
    roleTitle !== null ||
    effectiveRateInfo.base_rate_cents !== null ||
    effectiveRateInfo.rate_discounts.length > 0
      ? {
          role_title: roleTitle,
          base_rate_cents: effectiveRateInfo.base_rate_cents,
          effective_rate_cents: effectiveRateInfo.effective_rate_cents,
          rate_discounts: effectiveRateInfo.rate_discounts,
        }
      : null

  const hoursIncludedInRetainer = Boolean(input.prepaid || retainerLine?.includes_hours)
  let totalMinutes = 0
  let directLaborCents = 0

  for (const entry of sorted) {
    const email = entry.user_email.trim().toLowerCase()
    const userName = entry.user_name?.trim() || email
    const minutes = effectiveMinutes(entry)
    const rateCents = resolveHourlyRateCents(
      input.rates,
      email,
      effectiveRateInfo.effective_rate_cents,
    )
    const amountCents = hoursIncludedInRetainer ? 0 : Math.round((minutes * rateCents) / 60)

    const range = workRange(entry)
    const item: InvoiceLineItem = {
      entry_id: entry.id,
      date: range?.to ?? entry.started_at.slice(0, 10),
      ...(range && { work_range: range }),
      started_at: entry.started_at,
      ended_at: entry.ended_at,
      user_email: email,
      user_name: userName,
      source: entry.source,
      raw_minutes: entry.raw_minutes,
      billable_minutes: entry.billable_minutes,
      adjustment_min: entry.adjustment_min,
      minutes,
      rate_cents: rateCents,
      amount_cents: amountCents,
      ...(hoursIncludedInRetainer ? { included_in_retainer: true } : {}),
    }
    lineItems.push(item)
    totalMinutes += minutes
    directLaborCents += amountCents

    const acc = byPersonMap.get(email)
    if (acc) {
      acc.minutes += minutes
      acc.subtotal_cents += amountCents
      acc.entry_count += 1
    } else {
      byPersonMap.set(email, {
        user_email: email,
        user_name: userName,
        minutes,
        rate_cents: rateCents,
        subtotal_cents: amountCents,
        entry_count: 1,
      })
    }
  }

  let retainerSummary: InvoiceRetainerSummary | null = input.prepaid
    ? computePrepaidRetainer(input.prepaid, lineItems)
    : null
  if (retainerLine && input.retainer) {
    if (hoursIncludedInRetainer) {
      const billOverage = input.billOverage ?? input.retainer.billOverage ?? true
      const monthCount = Math.max(1, retainerMonths.length)
      const scaledRetainerHours =
        typeof input.retainer.retainerHours === 'number' &&
        Number.isFinite(input.retainer.retainerHours) &&
        input.retainer.retainerHours > 0
          ? input.retainer.retainerHours * monthCount
          : input.retainer.retainerHours
      const period = computeRetainerPeriod({
        retainerCents: retainerLine.amount_cents,
        retainerHours: scaledRetainerHours,
        effectiveRateCents: effectiveRateInfo.effective_rate_cents,
        overageRateCents: input.retainer.overageRateCents,
        retainerRollover: input.retainer.retainerRollover,
        priorCarryoverMinutes: input.retainer.priorCarryoverMinutes,
        billableMinutes: totalMinutes,
        billOverage,
      })
      retainerLine = {
        ...retainerLine,
        ...(period.includedMinutes > 0 ? { included_minutes: period.includedMinutes } : {}),
        ...(input.retainer.retainerRollover !== undefined
          ? { rollover: input.retainer.retainerRollover === true }
          : {}),
        ...(period.overageRateCents > 0 || input.retainer.overageRateCents === 0
          ? { overage_rate_cents: period.overageRateCents }
          : {}),
      }
      retainerSummary = {
        label: retainerLine.label,
        amount_cents: retainerLine.amount_cents,
        includes_hours: true,
        rollover: input.retainer.retainerRollover === true,
        included_minutes: period.includedMinutes,
        carryover_minutes: period.carryoverMinutes,
        available_minutes: period.availableMinutes,
        used_minutes: period.usedMinutes,
        remaining_minutes: period.remainingMinutes,
        expired_minutes: period.expiredMinutes,
        overage_minutes: period.overageMinutes,
        overage_rate_cents: period.overageRateCents,
        overage_cents: period.overageCents,
        overage_waived: period.overageWaived,
        waived_overage_cents: period.waivedOverageCents,
      }
    } else {
      // Add-on retainer (labor billed separately): never accrues or consumes hour allowance / rollover.
      retainerSummary = {
        label: retainerLine.label,
        amount_cents: retainerLine.amount_cents,
        includes_hours: false,
        rollover: false,
        included_minutes: 0,
        carryover_minutes: 0,
        available_minutes: 0,
        used_minutes: 0,
        remaining_minutes: 0,
        expired_minutes: 0,
        overage_minutes: 0,
        overage_rate_cents: 0,
        overage_cents: 0,
        overage_waived: false,
        waived_overage_cents: 0,
      }
    }
  }

  const retainerCents = retainerLine?.amount_cents ?? 0
  const laborCents = hoursIncludedInRetainer
    ? (retainerSummary?.overage_cents ?? 0)
    : directLaborCents
  const expensesCents = expenseLines.reduce((sum, item) => sum + item.amount_cents, 0)
  const subtotalCents = retainerCents + laborCents + expensesCents

  const discountLines: InvoiceDiscountLine[] = []
  let discountCents = 0
  let remainingSubtotal = subtotalCents
  for (const d of input.discounts ?? []) {
    if (!d.active) continue
    if (d.kind !== 'percent' && d.kind !== 'fixed_cents') continue
    if (typeof d.amount !== 'number' || !Number.isFinite(d.amount) || d.amount <= 0) continue
    if (remainingSubtotal <= 0) break
    const rawApplied =
      d.kind === 'percent'
        ? Math.round((subtotalCents * Math.min(100, d.amount)) / 100)
        : Math.round(d.amount)
    const applied = Math.min(remainingSubtotal, rawApplied)
    if (applied <= 0) continue
    discountLines.push({
      id: d.id,
      label: d.label.trim() || (d.kind === 'percent' ? `${d.amount}% discount` : 'Discount'),
      kind: d.kind,
      amount: d.kind === 'percent' ? Math.min(100, d.amount) : Math.round(d.amount),
      discount_cents: applied,
    })
    discountCents += applied
    remainingSubtotal -= applied
  }
  const expenseCreditCents = Math.min(
    expensesCents,
    remainingSubtotal,
    Math.max(0, Math.floor(input.expenseCreditCents ?? 0)),
  )
  const totalCents = remainingSubtotal - expenseCreditCents

  const clientSnapshot = normalizeClient(input.client, input.project.name)
  const byPerson: InvoicePersonSummary[] = [...byPersonMap.values()].sort((a, b) =>
    a.user_name.localeCompare(b.user_name),
  )

  const profile = input.billingProfile
  const displayNumber = [
    profile?.prefix,
    input.publicSeries,
    year,
    String(input.seq).padStart(3, '0'),
  ]
    .filter(Boolean)
    .join('-')
  const snapshot: InvoiceSnapshot = {
    ...(profile
      ? {
          billing_profile: { ...profile },
          display_number: displayNumber,
          client_name_confirmed: input.clientNameConfirmed === true,
        }
      : {}),
    schema_version: 1,
    id: invoiceId,
    number: invoiceNumber,
    hub_id: input.hubId.trim(),
    project_id: input.project.id.trim().toLowerCase(),
    project_name: input.project.name.trim() || input.project.id,
    ...(roleTitle ? { role_title: roleTitle } : {}),
    client: clientSnapshot,
    ...(input.presentation
      ? { presentation: buildPresentation(input.presentation, lineItems) }
      : {}),
    range_start: start.iso,
    range_end: end.iso,
    rate_breakdown: rateBreakdown,
    retainer_line: retainerLine,
    retainer_summary: retainerSummary,
    ...(retainerMonths.length > 0 ? { retainer_months: retainerMonths } : {}),
    ...(Object.keys(recurringExpenseMonths).length > 0
      ? { recurring_expense_months: recurringExpenseMonths }
      : {}),
    line_items: lineItems,
    labor_lines: lineItems.map((item) => ({ ...item })),
    expense_lines: expenseLines,
    discount_lines: discountLines,
    by_person: byPerson,
    total_minutes: totalMinutes,
    retainer_cents: retainerCents,
    labor_cents: laborCents,
    expenses_cents: expensesCents,
    ...(expenseCreditCents ? { expense_credit_cents: expenseCreditCents } : {}),
    subtotal_cents: subtotalCents,
    discount_cents: discountCents,
    total_cents: totalCents,
    currency: (input.currency?.trim() || 'USD').toUpperCase(),
    issued_by: input.issuedBy?.trim() || issuerEmail || 'owner',
    issued_at: issuedAt,
    watermarks_checked: checked,
  }

  const lineItemsJson = JSON.stringify(lineItems)
  const retainerJson = retainerLine ? JSON.stringify(retainerLine) : null
  const expensesJson = JSON.stringify(expenseLines)
  const metaJson = JSON.stringify({
    hub_id: snapshot.hub_id,
    project_name: snapshot.project_name,
    presentation: snapshot.presentation,
    billing_profile: snapshot.billing_profile,
    display_number: snapshot.display_number,
    client_name_confirmed: snapshot.client_name_confirmed,
    currency: snapshot.currency,
    role_title: roleTitle,
    rate_breakdown: rateBreakdown,
    retainer_summary: retainerSummary,
    retainer_months: retainerMonths,
    recurring_expense_months: recurringExpenseMonths,
    discount_lines: discountLines,
    ...(expenseCreditCents ? { expense_credit_cents: expenseCreditCents } : {}),
    watermarks_checked: snapshot.watermarks_checked,
  })
  const clientJson = JSON.stringify(clientSnapshot)

  return {
    ok: true,
    invoice: deepFreeze(snapshot),
    ...(failure ? { behindPeers: failure.peers } : {}),
    line_items_json: lineItemsJson,
    retainer_json: retainerJson,
    expenses_json: expensesJson,
    meta_json: metaJson,
    client_json: clientJson,
  }
}
