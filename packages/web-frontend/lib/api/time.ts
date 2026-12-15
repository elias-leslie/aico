// Client API & formatting helpers for P6 Client Time Tracking & PDF Invoicing.

import { apiFetch } from '@/lib/api-fetch'
import type { BillingDiscount, RecurringExpenseTemplate } from '@/lib/projects'

export type { BillingDiscount, RecurringExpenseTemplate }

export type ActivityEventKind =
  | 'ws_input'
  | 'ws_visible'
  | 'attention'
  | 'chat_send'
  | 'ask_answered'
  | 'change_review'
  | 'git_commit'

export type TimeEntryStatus = 'draft' | 'approved' | 'invoiced'
export type TimeEntrySource = 'auto' | 'agent' | 'manual'
export type ExpenseStatus = 'draft' | 'approved' | 'invoiced'

export interface ProjectExpenseView {
  id: string
  project_id: string
  user_email: string
  user_name: string
  incurred_on: string
  description: string
  category: string | null
  amount_cents: number
  billable: boolean
  status: ExpenseStatus
  note: string
  invoice_id: string | null
  recurring_template_id: string | null
  created_at: string
  updated_at: string
}

interface PrepaidBalance {
  purchased_minutes: number
  consumed_minutes: number
  paid_cents: number
  received_cents: number
}

export interface RetainerBurnSummary {
  prepaid?: PrepaidBalance
  month: string
  period_start: string
  period_end: string
  retainer_cents: number
  retainer_label: string
  includes_hours: boolean
  rollover: boolean
  base_rate_cents: number | null
  effective_rate_cents: number
  included_minutes: number
  carryover_minutes: number
  available_minutes: number
  used_minutes: number
  remaining_minutes: number
  expired_minutes: number
  overage_minutes: number
  overage_rate_cents: number
  overage_cents: number
}

export interface InvoicePreferences {
  period: 'week' | 'month'
  appendix: boolean
  aliases: Record<string, string>
}

export interface BillingProfile {
  payee: string
  business: string
  contact: string
  instructions: string
  terms: string
  prefix: string
}

export interface WorkReview {
  autoEligible?: boolean
  state: 'review' | 'suggested' | 'ready' | 'excluded'
  title: string
  description: string
  reason: string
  evidence: string[]
  revision: string
}

export type WorkRange = { from: string; to: string }
export interface TimeEntryView {
  work_range?: WorkRange
  use_note_for_review?: boolean
  sessions?: string[]
  review?: WorkReview
  id: string
  project_id: string
  user_email: string
  user_name: string
  started_at: string
  ended_at: string
  raw_minutes: number
  billable_minutes: number
  adjustment_min: number
  effective_minutes: number
  billable: boolean
  status: TimeEntryStatus
  source: TimeEntrySource
  source_ref: string | null
  sources: ActivityEventKind[]
  note: string
  invoice_id: string | null
  rate_cents: number
  amount_cents: number
  created_at: string
  updated_at: string
}

export interface AgentHoursDay {
  projected?: {
    remaining_minutes: number
    overage_minutes: number
    overage_cents: number
  }
  project_id: string
  user_email: string
  day: string
  raw_minutes: number
  unattended_minutes: number
  rounded_minutes: number
  session_count: number
  session_ids: string[]
  started_at: string
  ended_at: string
  included: boolean
  entry_id: string | null
}

export interface TimePerson {
  email: string
  name: string
  role: 'owner' | 'collaborator'
  watermark: string | null
}

interface Approval {
  extraMinutes: number
  extraCents?: number
  expenseCents: number
  scope?: 'period' | 'monthly'
  from?: string
  standingCents?: number
  note?: string
  attachment?: { name: string; id: string }
  at?: number
}

export interface BillingMailDraft {
  subject: string
  message: string
  note: string
  requestMinutes: number
  version: string
  revision: string
  link: boolean
  reviewed: boolean
  warnings: string[]
  conversation: { role: 'user' | 'assistant'; text: string }[]
}

type RetainerMode = 'monthly' | 'replenishing'

export interface RefreshOffer {
  cents: number
  minutes: number
}

export interface BillingCycle {
  mode?: RetainerMode
  refresh?: RefreshOffer & {
    id: string
    status:
      | 'requested'
      | 'approved'
      | 'declined'
      | 'received'
      | 'unconfirmed'
      | 'withdrawn'
    at: number
    paidAt?: number
  }
  mail: {
    sender: string | null
    recipient: string
    approver?: string
    approvers?: { name: string; email: string }[]
    enabled: boolean
    overage: {
      enabled: boolean
      remainingMinutes: number
      requestMinutes: number
      startFrom?: string
    }
    log: {
      id: string
      status: string
      to: string
      at: number
      approver?: string
      request?: {
        id: string
        requestedCents: number
        decision?: { cents: number; at: number }
      }
    }[]
  }
  from: string
  to: string
  next: string
  nextEnd: string
  due: string
  openingPaid: number
  expenseLimit: number
  first: string
  plan: {
    mode?: RetainerMode
    first: string
    includeEarlierWork?: boolean
    firstWorkDay?: string
    openingPaid: number
    expenseLimit: number
    dueDays: number
    priorAuthor: string
    trackingFrom: number
  }
  approval: Approval
}

export function isReplenishing(cycle: BillingCycle) {
  return (cycle.mode ?? cycle.plan?.mode) === 'replenishing'
}

export function refreshPending(cycle: BillingCycle) {
  const status = cycle.refresh?.status
  return (
    isReplenishing(cycle) &&
    (status === 'requested' ||
      status === 'approved' ||
      status === 'unconfirmed')
  )
}

export function refreshOffer(
  billing: ProjectTimeResponse['billing'],
): RefreshOffer {
  const cents = billing.retainer_cents ?? 0
  const rate = billing.effective_rate_cents ?? 0
  const hours = billing.retainer_hours || (rate > 0 ? cents / rate : 0)
  return { cents, minutes: Math.round(hours * 60) }
}

export interface ProjectTimeResponse {
  cycle?: BillingCycle
  owner_today?: string
  preferences?: InvoicePreferences
  agent_incomplete?: boolean
  project_id: string
  project_name: string
  billing: {
    enabled: boolean
    client: string | null
    role?: string | null
    rates: Record<string, number>
    base_rate_cents?: number
    effective_rate_cents?: number
    discounts?: BillingDiscount[]
    round_min: number
    idle_min: number
    retainer_cents?: number
    retainer_label?: string | null
    retainer_includes_hours?: boolean
    retainer_hours?: number | null
    retainer_rollover?: boolean
    overage_rate_cents?: number | null
    recurring_expenses?: RecurringExpenseTemplate[]
  }
  range: { from: string; to: string }
  is_owner: boolean
  current_user: { email: string; name: string }
  people: TimePerson[]
  entries: TimeEntryView[]
  expenses?: ProjectExpenseView[]
  agent_hours: AgentHoursDay[]
  retainer_burn?: RetainerBurnSummary | null
  totals: {
    billable_minutes: number
    draft_minutes: number
    approved_minutes: number
    invoiced_minutes: number
    unattended_agent_minutes: number
    billable_cents: number
    expenses_cents?: number
  }
  watermarks: Record<
    string,
    { person_id: string; host: string; synced_at: string | null }
  >
}

export interface TodayTimeBlock {
  work_range?: WorkRange
  id: string
  project_id: string
  project_name: string
  user_email: string
  user_name: string
  started_at: string
  ended_at: string
  effective_minutes: number
  status: TimeEntryStatus
  source: TimeEntrySource
  note: string
}

export interface TodayTimeResponse {
  day_start: number
  day_end: number
  total_minutes: number
  items: TodayTimeBlock[]
}

export interface BehindPeer {
  id: string
  email: string | null
  name: string | null
  synced_at: string | null
  required_at: string
}

export interface InvoiceClientSnapshot {
  name: string
  email?: string | null
  address?: string | null
  notes?: string | null
}

export interface InvoiceLineItem {
  work_range?: WorkRange
  entry_id: string
  date: string
  started_at: string
  ended_at: string
  user_email: string
  user_name: string
  source: TimeEntrySource
  note: string
  raw_minutes: number
  billable_minutes: number
  adjustment_min: number
  minutes: number
  rate_cents: number
  amount_cents: number
  included_in_retainer?: boolean
}

export interface RateDiscountApplied {
  id: string
  label: string
  amount_cents: number
}

export interface InvoiceRateBreakdown {
  role_title: string | null
  base_rate_cents: number | null
  effective_rate_cents: number
  rate_discounts: RateDiscountApplied[]
}

export interface InvoiceRetainerLine {
  label: string
  amount_cents: number
  includes_hours: boolean
  included_minutes?: number
  rollover?: boolean
  overage_rate_cents?: number
}

export interface InvoiceRetainerSummary {
  prepaid?: PrepaidBalance
  label: string
  amount_cents: number
  includes_hours: boolean
  rollover: boolean
  included_minutes: number
  carryover_minutes: number
  available_minutes: number
  used_minutes: number
  remaining_minutes: number
  expired_minutes: number
  overage_minutes: number
  overage_rate_cents: number
  overage_cents: number
  overage_waived: boolean
  waived_overage_cents: number
}

export interface InvoiceExpenseLine {
  id: string
  kind: 'recurring' | 'expense'
  date: string | null
  description: string
  category: string | null
  note: string
  amount_cents: number
  expense_id: string | null
  recurring_template_id: string | null
  user_email: string | null
  user_name: string | null
}

export interface InvoiceDiscountLine {
  id: string
  label: string
  kind: 'percent' | 'fixed_cents'
  amount: number
  discount_cents: number
}

export interface InvoicePersonSummary {
  user_email: string
  user_name: string
  minutes: number
  rate_cents: number
  subtotal_cents: number
  entry_count: number
}

export interface InvoiceSnapshot {
  billing_profile?: BillingProfile
  display_number?: string
  client_name_confirmed?: boolean
  presentation?: {
    narrative?: { progress: string[]; invoice: string[]; highlight?: string }
    cycle?: {
      refresh?: RefreshOffer
      paid?: boolean
      from: string
      to: string
      next: string
      nextEnd: string
      due: string
      workStart?: string
      earlierWork?: { from: string; minutes: number }
    }
    summary: string
    appendix: boolean
    deliverables: readonly {
      title: string
      description: string
      minutes: number
      amount_cents: number
      details: readonly {
        date: string
        description: string
        minutes: number
        work_range?: WorkRange
      }[]
    }[]
  }
  schema_version: 1
  id: string
  number: string
  hub_id: string
  project_id: string
  project_name: string
  role_title?: string | null
  client: InvoiceClientSnapshot
  range_start: string
  range_end: string
  rate_breakdown?: InvoiceRateBreakdown | null
  retainer_line?: InvoiceRetainerLine | null
  retainer_summary?: InvoiceRetainerSummary | null
  line_items: InvoiceLineItem[]
  labor_lines?: InvoiceLineItem[]
  expense_lines?: InvoiceExpenseLine[]
  discount_lines?: InvoiceDiscountLine[]
  by_person: InvoicePersonSummary[]
  total_minutes: number
  retainer_cents?: number
  labor_cents?: number
  expenses_cents?: number
  expense_credit_cents?: number
  subtotal_cents: number
  discount_cents?: number
  total_cents?: number
  currency: string
  issued_by: string
  issued_at: string
  watermarks_checked: Record<string, string>
}

export interface PendingWork {
  briefs?: { groupId?: string; title: string; description: string }[]
  minutes: number
  approvedMinutes: number
  unconfirmedCount: number
  summary: string
  deliverables: {
    title: string
    description: string
    minutes: number
    count: number
  }[]
  entries: (Pick<WorkReview, 'title' | 'description' | 'state' | 'revision'> & {
    work_range?: WorkRange
    id: string
    started_at: string
    ended_at: string
    minutes: number
    approved: boolean
    outcomeKey: string | null
    person?: string
    groupId?: string
    topic?: string
    needsRefresh?: boolean
  })[]
}

interface InvoiceReview {
  draftInvoice?: InvoiceSnapshot
  approvedOutcomes?: string[]
  pending?: PendingWork
  reviewCount?: number
  draftCount?: number
  blockingCount?: number
}

interface ReviewedTime {
  id: string
  started_at: string
  minutes: number
  reason: string
}

export interface BillingDecision {
  id: string
  action: 'include' | 'omit' | 'reopen'
  minutes?: number
  reason?: string
}

export interface InvoiceWorkReview {
  narrativePending?: boolean
  pendingMinutes: number
  flaggedMinutes: number
  reviewedMinutes: number
  flags: (ReviewedTime & {
    recommendation?: { action: 'include' | 'omit'; minutes: number }
    suggestion?: string
    evidence?: string[]
    canInclude?: boolean
  })[]
  reconciled?: (ReviewedTime & {
    action: 'covered' | 'omit' | 'include' | 'inactive'
    recordedMinutes?: number
    group?: string
  })[]
}

export type InvoicePreviewResult =
  | (InvoiceReview & {
      ok: true
      invoice: InvoiceSnapshot
      workReview?: InvoiceWorkReview
      behindPeers?: BehindPeer[]
      revision?: string
    })
  | (InvoiceReview & { ok: false; error: 'work_review'; detail: string })
  | {
      ok: false
      error: 'peer_watermark_behind'
      range_end: string
      peers: BehindPeer[]
    }
  | { ok: false; error: 'entries_already_invoiced'; entry_ids: string[] }
  | { ok: false; error: 'expenses_already_invoiced'; expense_ids: string[] }
  | { ok: false; error: 'no_billable_entries' }
  | { ok: false; error: 'invalid_range'; detail: string }

export type InvoiceIssueResult =
  | { ok: true; invoice: InvoiceSnapshot }
  | {
      ok: false
      error: string
      detail: string
      range_end?: string
      peers?: BehindPeer[]
      entry_ids?: string[]
      expense_ids?: string[]
    }

export interface CreateProjectExpenseInput {
  incurred_on: string
  description: string
  amount_cents: number
  category?: string | null
  billable?: boolean
  status?: 'draft' | 'approved'
  note?: string
  recurring_template_id?: string | null
}

export interface UpdateProjectExpensePatch {
  incurred_on?: string
  description?: string
  amount_cents?: number
  category?: string | null
  billable?: boolean
  status?: 'draft' | 'approved'
  note?: string
}

export interface ProjectExpensesResponse {
  project_id: string
  recurring_expenses: RecurringExpenseTemplate[]
  expenses: ProjectExpenseView[]
}

export interface CreateTimeEntryInput {
  use_note_for_review?: boolean
  work_range?: WorkRange
  started_at?: string
  ended_at?: string
  raw_minutes?: number
  adjustment_min?: number
  billable?: boolean
  status?: 'draft' | 'approved'
  source?: 'manual' | 'agent'
  source_ref?: string | null
  note?: string
  user_email?: string
  user_name?: string
}

export interface UpdateTimeEntryPatch {
  revision?: string
  adjustment_min?: number
  billable?: boolean
  note?: string
  status?: 'draft' | 'approved'
}

export interface InvoiceRequestInput {
  draftVersion?: string
  approveSend?: boolean
  monthly?: boolean
  summarySources?: string[]
  summary?: string
  appendix?: boolean
  revision?: string
  range_start: string
  range_end: string
  people?: string[]
  entry_ids?: string[]
  include_drafts?: boolean
  includeTimeEntries?: boolean
  includeRetainer?: boolean
  retainerIncludesHours?: boolean
  retainerRollover?: boolean
  retainerHours?: number | null
  overageRateCents?: number | null
  billOverage?: boolean
  roleTitle?: string | null
  discountIds?: string[]
  discounts?: BillingDiscount[]
  recurringExpenseIds?: string[]
  expenseIds?: string[]
  client?: Partial<InvoiceClientSnapshot>
}

// -- Formatting helpers ------------------------------------------------------

export function formatDuration(minutes: number): string {
  const safe = Math.max(0, Math.round(minutes))
  const hours = Math.floor(safe / 60)
  const mins = safe % 60
  return `${hours}h ${String(mins).padStart(2, '0')}m`
}

export function formatHoursDecimal(minutes: number): string {
  const safe = Math.max(0, minutes)
  const hours = safe / 60
  const rounded = Math.round(hours * 100) / 100
  return `${Number.isInteger(rounded) ? rounded : rounded.toFixed(rounded * 10 === Math.round(rounded * 10) ? 1 : 2)}h`
}

export function computeEffectiveRateCents(
  baseRateCents: number | null | undefined,
  fallbackRateCents: number | null | undefined,
  discounts?: readonly BillingDiscount[] | null,
): number {
  const rateDiscount = (discounts ?? [])
    .filter((d) => d.active && d.kind === 'rate_cents' && d.amount > 0)
    .reduce((sum, d) => sum + Math.round(d.amount), 0)
  const base =
    typeof baseRateCents === 'number' && baseRateCents > 0
      ? Math.round(baseRateCents)
      : typeof fallbackRateCents === 'number' && fallbackRateCents > 0
        ? Math.round(fallbackRateCents)
        : 0
  return Math.max(0, base - rateDiscount)
}

export function formatMoney(cents: number, currency = 'USD'): string {
  const dollars = cents / 100
  if (currency.toUpperCase() === 'USD') {
    return `$${dollars.toLocaleString('en-US', {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    })}`
  }
  return `${dollars.toFixed(2)} ${currency.toUpperCase()}`
}

export function formatDayShort(isoOrDate: string): string {
  const normalized =
    isoOrDate.length === 10 ? `${isoOrDate}T12:00:00Z` : isoOrDate
  const ms = Date.parse(normalized)
  if (Number.isNaN(ms)) return isoOrDate
  return new Date(ms).toLocaleDateString('en-US', {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    timeZone: 'UTC',
  })
}

export function formatDateLong(isoOrDate: string): string {
  const normalized =
    isoOrDate.length === 10 ? `${isoOrDate}T12:00:00Z` : isoOrDate
  const ms = Date.parse(normalized)
  if (Number.isNaN(ms)) return isoOrDate
  return new Date(ms).toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    timeZone: 'UTC',
  })
}

export function formatTimeSpan(startedAt: string, endedAt: string): string {
  const s = Date.parse(startedAt)
  const e = Date.parse(endedAt)
  if (Number.isNaN(s) || Number.isNaN(e)) return ''
  const fmt = (ms: number) =>
    new Date(ms).toLocaleTimeString('en-GB', {
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    })
  return `${fmt(s)}–${fmt(e)}`
}

export function formatSyncTimestamp(iso: string | null): string {
  if (!iso) return 'Not synced yet'
  const ms = Date.parse(iso)
  if (Number.isNaN(ms)) return iso
  return new Date(ms).toLocaleString('en-US', {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
    timeZone: 'UTC',
  })
}

const DAY_MS = 86_400_000

/** Monday–Sunday UTC week range offset by `weekOffset` (0 = this week, -1 = last week). */
export function weekRange(
  weekOffset = 0,
  nowMs = Date.now(),
): { fromDate: string; toDate: string; label: string } {
  const d = new Date(nowMs)
  const day = d.getUTCDay()
  const diffToMon = (day + 6) % 7
  const mondayMs =
    Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - diffToMon) +
    weekOffset * 7 * DAY_MS
  const sundayMs = mondayMs + 6 * DAY_MS
  const fromDate = new Date(mondayMs).toISOString().slice(0, 10)
  const toDate = new Date(sundayMs).toISOString().slice(0, 10)
  const short = (ms: number) =>
    new Date(ms).toLocaleDateString('en-US', {
      month: 'short',
      day: 'numeric',
      timeZone: 'UTC',
    })
  return { fromDate, toDate, label: `${short(mondayMs)} – ${short(sundayMs)}` }
}

export function personInitials(nameOrEmail: string): string {
  const clean = nameOrEmail.trim()
  if (!clean) return '?'
  const base = clean.includes('@') ? clean.split('@')[0] : clean
  const parts = base.split(/[\s._-]+/).filter(Boolean)
  if (parts.length === 0) return '?'
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase()
  return `${parts[0][0] ?? ''}${parts[parts.length - 1][0] ?? ''}`.toUpperCase()
}

// -- API calls ---------------------------------------------------------------

export function fetchProjectTime(
  projectId: string,
  options: {
    from?: string
    to?: string
    person?: string
    refresh?: boolean
    cycle?: number
  } = {},
): Promise<ProjectTimeResponse> {
  const params = new URLSearchParams()
  if (options.from) params.set('from', options.from)
  if (options.to) params.set('to', options.to)
  if (options.person) params.set('person', options.person)
  if (options.cycle !== undefined) params.set('cycle', String(options.cycle))
  if (options.refresh === false) params.set('refresh', '0')
  const qs = params.toString()
  return apiFetch<ProjectTimeResponse>(
    `/api/time/projects/${encodeURIComponent(projectId)}${qs ? `?${qs}` : ''}`,
    undefined,
    'Couldn’t load time entries',
  )
}

function updateReview(projectId: string, path: string, input: unknown) {
  return apiFetch<{ updated: number }>(
    `/api/time/projects/${encodeURIComponent(projectId)}/${path}`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(input),
    },
    'Couldn’t update the invoice review',
  )
}

export function saveInvoicePreferences(
  projectId: string,
  prefs: InvoicePreferences,
) {
  return updateReview(projectId, 'invoice-preferences', prefs)
}

function billingProfileUrl(projectId: string) {
  return `/api/time/projects/${encodeURIComponent(projectId)}/billing-profile`
}

export function fetchBillingProfile(projectId: string) {
  return apiFetch<BillingProfile>(
    billingProfileUrl(projectId),
    undefined,
    'Couldn’t load the billing profile.',
  )
}

export function saveBillingProfile(projectId: string, profile: BillingProfile) {
  const { payee, business, contact, instructions, terms, prefix } = profile
  return apiFetch<{ updated: 1 }>(
    billingProfileUrl(projectId),
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        payee,
        business,
        contact,
        instructions,
        terms,
        prefix,
      }),
    },
    'Couldn’t save the billing profile.',
  )
}

export function suggestWork(
  projectId: string,
  range: { from: string; to: string; automatic?: boolean },
) {
  return updateReview(projectId, 'suggest-work', range)
}

export function saveGroupDescription(
  projectId: string,
  range: { from: string; to: string },
  rows: PendingWork['entries'],
  title: string,
  description: string,
) {
  return updateReview(projectId, 'review-group', {
    ...range,
    action: 'describe',
    title,
    description,
    entries: rows.map((row) => ({
      id: row.id,
      revision: row.revision,
    })),
  })
}

export function saveWorkReview(
  projectId: string,
  entryId: string,
  input: Pick<WorkReview, 'title' | 'description' | 'revision'> & {
    state: 'ready' | 'review' | 'excluded'
  },
) {
  return updateReview(projectId, `work/${encodeURIComponent(entryId)}`, input)
}

export function createTimeEntry(
  projectId: string,
  input: CreateTimeEntryInput,
): Promise<TimeEntryView> {
  return apiFetch<TimeEntryView>(
    `/api/time/projects/${encodeURIComponent(projectId)}/entries`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(input),
    },
    'Couldn’t add time entry',
  )
}

export function updateTimeEntry(
  entryId: string,
  patch: UpdateTimeEntryPatch,
): Promise<TimeEntryView> {
  return apiFetch<TimeEntryView>(
    `/api/time/entries/${encodeURIComponent(entryId)}`,
    {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(patch),
    },
    'Couldn’t update time entry',
  )
}

export function deleteTimeEntry(
  entryId: string,
): Promise<{ deleted: boolean; id: string }> {
  return apiFetch<{ deleted: boolean; id: string }>(
    `/api/time/entries/${encodeURIComponent(entryId)}`,
    { method: 'DELETE' },
    'Couldn’t delete time entry',
  )
}

export function fetchProjectExpenses(
  projectId: string,
  options: {
    from?: string
    to?: string
    person?: string
    status?: ExpenseStatus
  } = {},
): Promise<ProjectExpensesResponse> {
  const params = new URLSearchParams({ refresh: '0' })
  if (options.from) params.set('from', options.from)
  if (options.to) params.set('to', options.to)
  if (options.person) params.set('person', options.person)
  if (options.status) params.set('status', options.status)
  const qs = params.toString()
  return apiFetch<ProjectExpensesResponse>(
    `/api/time/projects/${encodeURIComponent(projectId)}/expenses${qs ? `?${qs}` : ''}`,
    undefined,
    'Couldn’t load project expenses',
  )
}

export function createProjectExpense(
  projectId: string,
  input: CreateProjectExpenseInput,
): Promise<ProjectExpenseView> {
  return apiFetch<ProjectExpenseView>(
    `/api/time/projects/${encodeURIComponent(projectId)}/expenses`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(input),
    },
    'Couldn’t add expense',
  )
}

export function updateProjectExpense(
  expenseId: string,
  patch: UpdateProjectExpensePatch,
): Promise<ProjectExpenseView> {
  return apiFetch<ProjectExpenseView>(
    `/api/time/expenses/${encodeURIComponent(expenseId)}`,
    {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(patch),
    },
    'Couldn’t update expense',
  )
}

export function deleteProjectExpense(
  expenseId: string,
): Promise<{ deleted: boolean; id: string }> {
  return apiFetch<{ deleted: boolean; id: string }>(
    `/api/time/expenses/${encodeURIComponent(expenseId)}`,
    { method: 'DELETE' },
    'Couldn’t delete expense',
  )
}

const EMPTY_TODAY: TodayTimeResponse = {
  day_start: 0,
  day_end: 0,
  total_minutes: 0,
  items: [],
}

/** Lightweight read for HistoryToday; silently returns empty when no billing projects exist. */
export async function fetchTodayTime(): Promise<TodayTimeResponse> {
  try {
    const res = await fetch('/api/time/today')
    if (!res?.ok) return EMPTY_TODAY
    const data = (await res.json()) as Partial<TodayTimeResponse>
    if (!data || !Array.isArray(data.items)) return EMPTY_TODAY
    return {
      day_start: Number(data.day_start ?? 0),
      day_end: Number(data.day_end ?? 0),
      total_minutes: Number(data.total_minutes ?? 0),
      items: data.items,
    }
  } catch {
    return EMPTY_TODAY
  }
}

export function fetchProjectInvoices(
  projectId: string,
): Promise<{ project_id: string; invoices: InvoiceSnapshot[] }> {
  return apiFetch<{ project_id: string; invoices: InvoiceSnapshot[] }>(
    `/api/time/projects/${encodeURIComponent(projectId)}/invoices`,
    undefined,
    'Couldn’t load invoices',
  )
}

export function fetchInvoice(
  invoiceId: string,
): Promise<{ invoice: InvoiceSnapshot }> {
  return apiFetch<{ invoice: InvoiceSnapshot }>(
    `/api/time/invoices/${encodeURIComponent(invoiceId)}`,
    undefined,
    'Couldn’t load this invoice',
  )
}

export function previewInvoice(
  projectId: string,
  input: InvoiceRequestInput,
): Promise<InvoicePreviewResult> {
  return apiFetch<InvoicePreviewResult>(
    `/api/time/projects/${encodeURIComponent(projectId)}/invoices/preview`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(input),
    },
    'Couldn’t preview invoice',
  )
}

export async function issueInvoice(
  projectId: string,
  input: InvoiceRequestInput,
): Promise<InvoiceIssueResult> {
  const res = await fetch(
    `/api/time/projects/${encodeURIComponent(projectId)}/invoices`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(input),
    },
  )
  const payload = (await res.json().catch(() => ({}))) as Record<
    string,
    unknown
  >
  if (!res.ok) {
    return {
      ok: false,
      error: typeof payload.error === 'string' ? payload.error : 'issue_failed',
      detail:
        typeof payload.detail === 'string'
          ? payload.detail
          : 'Couldn’t issue invoice',
      range_end:
        typeof payload.range_end === 'string' ? payload.range_end : undefined,
      peers: Array.isArray(payload.peers)
        ? (payload.peers as BehindPeer[])
        : undefined,
      entry_ids: Array.isArray(payload.entry_ids)
        ? (payload.entry_ids as string[])
        : undefined,
      expense_ids: Array.isArray(payload.expense_ids)
        ? (payload.expense_ids as string[])
        : undefined,
    }
  }
  return { ok: true, invoice: payload.invoice as InvoiceSnapshot }
}
