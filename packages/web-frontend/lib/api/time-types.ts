// Shared TypeScript contracts and billing cycle predicates for client time tracking & invoicing.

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
  gift?: { minutes: number; label: string }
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
    includeWorkspace?: boolean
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
  gift?: {
    minutes: number
    label: string
    value_cents: number
    before_overage_minutes?: number
  }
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

interface WorkOutcome {
  title: string
  description: string
  minutes: number
}

export interface InvoiceSnapshot {
  workBreakdown?: InvoiceWorkReview['breakdown']
  billing_profile?: BillingProfile
  display_number?: string
  client_name_confirmed?: boolean
  presentation?: {
    narrative?: { progress: string[]; invoice: string[]; highlight?: string }
    outcomes?: WorkOutcome[]
    update?: { since?: string; minutes: number; work: WorkOutcome[] }
    cycle?: {
      refresh?: RefreshOffer
      includedWorkspace?: string
      payments?: {
        date: string
        cents: number
        minutes: number
        opening?: boolean
      }[]
      expensePayments?: { date: string; cents: number }[]
      expenseCreditBefore?: number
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
  breakdown?: {
    id: string
    title: string
    minutes: number
    recentMinutes: number
    pending: boolean
  }[]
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
