export const DEFAULT_IDLE_MIN = 5
export const DEFAULT_ROUND_MIN = 15
export const DEFAULT_RETAINER_LABEL = 'Monthly retainer'

export const ACTIVITY_EVENT_KINDS = [
  'ws_input',
  'ws_visible',
  'attention',
  'chat_send',
  'ask_answered',
  'change_review',
  'git_commit',
] as const

export type ActivityEventKind = (typeof ACTIVITY_EVENT_KINDS)[number]

export type TimeEntryStatus = 'draft' | 'approved' | 'invoiced'
export type TimeEntrySource = 'auto' | 'agent' | 'manual'
export type ExpenseStatus = 'draft' | 'approved' | 'invoiced'
export type BillingDiscountKind = 'rate_cents' | 'percent' | 'fixed_cents'

export interface BillingDiscount {
  id: string
  label: string
  kind: BillingDiscountKind
  /** Cents for `rate_cents` and `fixed_cents`; percentage points (`0..100`) for `percent`. */
  amount: number
  active: boolean
}

export interface RecurringExpenseTemplate {
  id: string
  description: string
  amountCents: number
  category?: string
  active: boolean
}

export interface ProjectBillingConfig {
  enabled: boolean
  client: string | null
  billingRole?: string | null
  rates: Record<string, number>
  baseRateCents?: number
  discounts?: BillingDiscount[]
  roundMin: number
  idleMin: number
  retainerCents?: number
  retainerLabel?: string | null
  retainerIncludesHours?: boolean
  retainerHours?: number | null
  retainerRollover?: boolean
  overageRateCents?: number | null
  recurringExpenses?: RecurringExpenseTemplate[]
}

export interface RateDiscountApplied {
  readonly id: string
  readonly label: string
  readonly amount_cents: number
}

export interface EffectiveRateBreakdown {
  readonly base_rate_cents: number | null
  readonly effective_rate_cents: number
  readonly rate_discounts: readonly RateDiscountApplied[]
  readonly total_rate_discount_cents: number
}

export interface RetainerPeriodInput {
  retainerCents: number
  retainerHours?: number | null
  effectiveRateCents?: number | null
  overageRateCents?: number | null
  retainerRollover?: boolean
  priorCarryoverMinutes?: number
  billableMinutes: number
  /** When false, overage hours are recorded as waived/complimentary ($0 billed). Defaults to true. */
  billOverage?: boolean
}

export interface RetainerPeriodResult {
  readonly includedMinutes: number
  readonly carryoverMinutes: number
  readonly availableMinutes: number
  readonly usedMinutes: number
  readonly remainingMinutes: number
  readonly expiredMinutes: number
  readonly overageMinutes: number
  readonly overageRateCents: number
  readonly overageCents: number
  readonly overageWaived: boolean
  readonly waivedOverageCents: number
}

export interface ProjectExpense {
  id: string
  projectId: string
  userEmail: string
  userName?: string | null
  /** UTC calendar date `YYYY-MM-DD`. */
  incurredOn: string
  description: string
  category?: string | null
  amountCents: number
  billable: boolean
  status: ExpenseStatus
  note: string
  invoiceId: string | null
  recurringTemplateId?: string | null
}

export interface ActivityEvent {
  id?: string
  project_id: string
  user_email: string
  kind: ActivityEventKind
  /** Epoch milliseconds or ISO-8601 timestamp. */
  at: number | string
  session_id?: string | null
  ref?: string | null
  meta?: Record<string, unknown> | null
}

export interface SessionizeOptions {
  /** Maximum idle gap (in minutes) before closing the current work block. */
  idleMin?: number
  /** Increment (in minutes) to round each billable work block UP to. */
  roundMin?: number
}

export interface WorkBlock {
  /** Deterministic key for `(project_id, user_email, started_at)` idempotent merging. */
  key: string
  project_id: string
  user_email: string
  started_at: string
  ended_at: string
  raw_minutes: number
  billable_minutes: number
  event_count: number
  sources: ActivityEventKind[]
  refs: string[]
  status: 'draft'
  source: 'auto'
}

export interface TimeEntryRecord {
  id: string
  project_id: string
  user_email: string
  user_name?: string | null
  started_at: string
  ended_at: string
  raw_minutes: number
  billable_minutes: number
  adjustment_min: number
  billable: boolean
  status: TimeEntryStatus
  source: TimeEntrySource
  source_ref: string | null
  note: string
  invoice_id: string | null
}

export interface AgentTranscript {
  id: string
  project_id: string
  user_email: string
  started_at: number | string
  ended_at: number | string
  tool?: string | null
  title?: string | null
  /** Test/smoke runs are ignored when summarizing agent hours. */
  test?: boolean
}

export interface HumanTimeInterval {
  project_id: string
  user_email: string
  started_at: number | string
  ended_at: number | string
}

export interface SummarizeAgentOptions {
  /** Human-active work intervals to subtract so only truly unattended hours remain. */
  humanBlocks?: readonly HumanTimeInterval[]
  /** Rounding increment (minutes) for `rounded_minutes` preview; defaults to 15. */
  roundMin?: number
}

export interface AgentDaySummary {
  project_id: string
  user_email: string
  /** UTC calendar day `YYYY-MM-DD`. */
  day: string
  /** Total merged wall-clock minutes of agent activity that day. */
  raw_minutes: number
  /** Unattended agent minutes (after subtracting any overlapping human blocks). */
  unattended_minutes: number
  /** `unattended_minutes` rounded up to `roundMin`. */
  rounded_minutes: number
  session_count: number
  session_ids: string[]
  started_at: string
  ended_at: string
}

export interface PeerWatermark {
  id: string
  email?: string | null
  name?: string | null
  /** ISO-8601 timestamp of the peer's latest completed sync, or null if never synced. */
  synced_at: string | null
}

export type WatermarkInput =
  | readonly PeerWatermark[]
  | Readonly<
      Record<
        string,
        | string
        | null
        | {
            synced_at: string | null
            email?: string | null
            name?: string | null
          }
      >
    >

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
  /** Older snapshots only. New invoices omit private notes. */
  notes?: string | null
}

export interface InvoiceLineItem {
  readonly work_range?: { from: string; to: string }
  readonly entry_id: string
  readonly date: string
  readonly started_at: string
  readonly ended_at: string
  readonly user_email: string
  readonly user_name: string
  readonly source: TimeEntrySource
  /** Older snapshots only. */
  readonly note?: string
  readonly raw_minutes: number
  readonly billable_minutes: number
  readonly adjustment_min: number
  readonly minutes: number
  readonly rate_cents: number
  readonly amount_cents: number
  readonly included_in_retainer?: boolean
}

export interface InvoiceRetainerLine {
  readonly label: string
  readonly amount_cents: number
  readonly includes_hours: boolean
  readonly included_minutes?: number
  readonly rollover?: boolean
  readonly overage_rate_cents?: number
  readonly billing_months?: readonly string[]
}

export interface InvoiceRateBreakdown {
  readonly role_title: string | null
  readonly base_rate_cents: number | null
  readonly effective_rate_cents: number
  readonly rate_discounts: readonly RateDiscountApplied[]
}

export interface InvoiceRetainerSummary {
  /** Complimentary work included in used_minutes, without a charge or prepaid deduction. */
  readonly gift?: {
    readonly minutes: number
    readonly label: string
    readonly value_cents: number
    /** Shortfall without the gift, for the owner's private comparison. */
    readonly before_overage_minutes?: number
  }
  /** Paid balances at statement close. Extra time is separate from prepaid usage. */
  readonly prepaid?: {
    readonly purchased_minutes: number
    readonly consumed_minutes: number
    readonly paid_cents: number
    readonly received_cents: number
  }
  readonly label: string
  readonly amount_cents: number
  readonly includes_hours: boolean
  readonly rollover: boolean
  readonly included_minutes: number
  readonly carryover_minutes: number
  readonly available_minutes: number
  readonly used_minutes: number
  readonly remaining_minutes: number
  readonly expired_minutes: number
  readonly overage_minutes: number
  readonly overage_rate_cents: number
  readonly overage_cents: number
  readonly overage_waived: boolean
  readonly waived_overage_cents: number
}

export interface InvoiceDiscountLine {
  readonly id: string
  readonly label: string
  readonly kind: 'percent' | 'fixed_cents'
  /** Percentage points (`0..100`) for `percent`, cents for `fixed_cents`. */
  readonly amount: number
  readonly discount_cents: number
}

export interface InvoiceExpenseLine {
  readonly id: string
  readonly kind: 'recurring' | 'expense'
  readonly date: string | null
  readonly billing_month?: string | null
  readonly description: string
  readonly category: string | null
  /** Older snapshots only. */
  readonly note?: string
  readonly amount_cents: number
  readonly expense_id: string | null
  readonly recurring_template_id: string | null
  readonly user_email: string | null
  readonly user_name: string | null
}

export interface InvoicePersonSummary {
  readonly user_email: string
  readonly user_name: string
  readonly minutes: number
  readonly rate_cents: number
  readonly subtotal_cents: number
  readonly entry_count: number
}

interface InvoiceOutcome {
  readonly title: string
  readonly description: string
  readonly minutes: number
}

export interface InvoicePresentation {
  /** Work since the last delivered update, independent of the statement period. */
  readonly update?: {
    readonly since?: string
    readonly minutes: number
    readonly work: readonly InvoiceOutcome[]
  }
  readonly outcomes?: readonly InvoiceOutcome[]
  readonly narrative?: { progress: string[]; invoice: string[]; highlight?: string }
  readonly cycle?: {
    readonly mode?: 'monthly' | 'replenishing'
    /** Frozen statement copy for managed access provided at no charge. */
    readonly includedWorkspace?: string
    readonly refresh?: { cents: number; minutes: number }
    readonly payments?: readonly {
      date: string
      cents: number
      minutes: number
      opening?: boolean
    }[]
    readonly expensePayments?: readonly { date: string; cents: number }[]
    readonly expenseCreditBefore?: number
    readonly paid?: boolean
    from: string
    to: string
    next: string
    nextEnd: string
    due: string
    /** Work covered, independent of the recurring billing date. */
    workStart?: string
    /** Older frozen snapshots only. */
    earlierWork?: { from: string; minutes: number }
  }
  readonly summary: string
  readonly appendix: boolean
  readonly deliverables: readonly {
    readonly title: string
    readonly description: string
    readonly minutes: number
    readonly amount_cents: number
    readonly details: readonly {
      readonly work_range?: InvoiceLineItem['work_range']
      readonly date: string
      readonly description: string
      readonly minutes: number
    }[]
  }[]
}

/** Owner-entered public details. The hub/login identity never fills these fields. */
export interface BillingProfile {
  readonly payee: string
  readonly business: string
  readonly contact: string
  readonly instructions: string
  readonly terms: string
  readonly prefix: string
}

export interface InvoiceSnapshot {
  readonly billing_profile?: BillingProfile
  readonly display_number?: string
  readonly client_name_confirmed?: boolean
  readonly schema_version: 1
  readonly id: string
  readonly number: string
  readonly hub_id: string
  readonly project_id: string
  readonly project_name: string
  readonly role_title?: string | null
  readonly client: Readonly<InvoiceClientSnapshot>
  readonly presentation?: InvoicePresentation
  readonly range_start: string
  readonly range_end: string
  readonly rate_breakdown: InvoiceRateBreakdown | null
  readonly retainer_line: InvoiceRetainerLine | null
  readonly retainer_summary: InvoiceRetainerSummary | null
  readonly retainer_months?: readonly string[]
  readonly recurring_expense_months?: Readonly<Record<string, readonly string[]>>
  readonly line_items: readonly InvoiceLineItem[]
  readonly labor_lines: readonly InvoiceLineItem[]
  readonly expense_lines: readonly InvoiceExpenseLine[]
  readonly discount_lines: readonly InvoiceDiscountLine[]
  readonly by_person: readonly InvoicePersonSummary[]
  readonly total_minutes: number
  readonly retainer_cents: number
  readonly labor_cents: number
  readonly expenses_cents: number
  /** Previously received funds applied to project expenses on this statement. */
  readonly expense_credit_cents?: number
  readonly subtotal_cents: number
  readonly discount_cents: number
  readonly total_cents: number
  readonly currency: string
  readonly issued_by: string
  readonly issued_at: string
  readonly watermarks_checked: Readonly<Record<string, string>>
}

export interface InvoiceRetainerInput {
  label?: string | null
  amountCents: number
  includesHours?: boolean
  retainerHours?: number | null
  retainerRollover?: boolean
  overageRateCents?: number | null
  priorCarryoverMinutes?: number
  billOverage?: boolean
  /** Distinct UTC calendar months (`YYYY-MM`) claimed for this retainer on this invoice. */
  billingMonths?: readonly string[]
}

export interface InvoiceRecurringExpenseInput {
  kind: 'recurring'
  id: string
  description: string
  amountCents: number
  category?: string | null
  note?: string
}

export type InvoiceExpenseInput = ProjectExpense | InvoiceRecurringExpenseInput

export interface BuildInvoiceInput {
  hubId: string
  seq: number
  project: { id: string; name: string }
  client: string | InvoiceClientSnapshot | null
  billingProfile?: BillingProfile
  clientNameConfirmed?: boolean
  /** Stable public code to distinguish otherwise identical sequences on different hubs. */
  publicSeries?: string
  range: { start: string; end: string }
  entries: readonly TimeEntryRecord[]
  /** Preview only. Report missing sync on success instead of refusing period close. */
  preview?: boolean
  /** Reviewed client text keyed by the original time entry ID. */
  presentation?: {
    update?: InvoicePresentation['update']
    outcomes?: InvoicePresentation['outcomes']
    narrative?: InvoicePresentation['narrative']
    cycle?: InvoicePresentation['cycle']
    summary: string
    appendix: boolean
    work: Readonly<Record<string, { title: string; description: string; brief?: string }>>
  }
  /** Hourly rates in major currency units (e.g. dollars/hour), keyed by email or `'default'`. */
  rates: Readonly<Record<string, number>>
  /** Optional role / title on the project (e.g. "Director of Engineering, Security, and Architecture"). */
  roleTitle?: string | null
  /** Optional standard / going hourly rate in cents (e.g. `17500` for `$175/hr`). */
  baseRateCents?: number | null
  /** Optional active rate discounts and invoice-level discounts. */
  discounts?: readonly BillingDiscount[]
  /** Unused funds already received toward expenses. */
  expenseCreditCents?: number
  /** Optional monthly retainer line included on this invoice. */
  retainer?: InvoiceRetainerInput | null
  /** Opening balance and confirmed deposits for this statement only. */
  prepaid?: {
    prior?: InvoiceRetainerSummary['prepaid']
    receipts: readonly { paidAt: number; minutes: number; cents: number; opening?: boolean }[]
    overageRateCents: number
    /** Earliest work this period provided at no charge. Never a deposit. */
    gift?: { minutes: number; label: string }
  }
  /** Whether overage hours beyond the retainer cap are billed (default `true`; `false` waives/comps overage). */
  billOverage?: boolean
  /** Optional selected recurring monthly expense templates included for this period. */
  recurringExpenses?: readonly RecurringExpenseTemplate[]
  /** Optional explicit calendar months (`YYYY-MM`) claimed per recurring template ID. */
  recurringBillingMonths?: Readonly<Record<string, readonly string[]>>
  /** Optional selected recurring or one-off `ProjectExpense` items included on this invoice. */
  expenses?: readonly InvoiceExpenseInput[]
  /** Latest known sync watermarks for contributing collaborators / peers. */
  watermarks?: WatermarkInput
  /** Email of the hub owner issuing the invoice (exempt from remote-peer watermark checks). */
  issuerEmail?: string | null
  /** Display identifier recorded as `issued_by`. */
  issuedBy?: string | null
  /** Optional explicit invoice ID (defaults to invoice number). */
  invoiceId?: string
  /** Optional ISO currency code (defaults to `'USD'`). */
  currency?: string
  /** Optional clock override (epoch ms or ISO string) for deterministic tests. */
  now?: number | string
}

export type BuildInvoiceResult =
  | {
      readonly ok: true
      readonly invoice: InvoiceSnapshot
      /** Preview only. Never part of the invoice or its serialized metadata. */
      readonly behindPeers?: readonly BehindPeer[]
      readonly line_items_json: string
      readonly retainer_json: string | null
      readonly expenses_json: string
      readonly meta_json: string
      readonly client_json: string
    }
  | {
      readonly ok: false
      readonly error: 'peer_watermark_behind'
      readonly range_end: string
      readonly peers: readonly BehindPeer[]
    }
  | {
      readonly ok: false
      readonly error: 'entries_already_invoiced'
      readonly entry_ids: readonly string[]
    }
  | {
      readonly ok: false
      readonly error: 'expenses_already_invoiced'
      readonly expense_ids: readonly string[]
    }
  | {
      readonly ok: false
      readonly error: 'retainer_already_invoiced'
      readonly months: readonly string[]
      readonly detail: string
    }
  | {
      readonly ok: false
      readonly error: 'recurring_expense_already_invoiced'
      readonly template_ids: readonly string[]
      readonly months: readonly string[]
      readonly detail: string
    }
  | {
      readonly ok: false
      readonly error: 'no_billable_entries'
    }
  | {
      readonly ok: false
      readonly error: 'invalid_range'
      readonly detail: string
    }
