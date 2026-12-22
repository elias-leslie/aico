// Client time tracking & frozen-snapshot invoicing routes (P6).
//
// Thin HTTP + storage + collab-state-sync bridge over pure `@aico/time` domain logic:
// - Records local unsynced `time_activity` events ONLY when `project_settings.billing_enabled`
//   is true (zero separate frontend polling).
// - Sessionizes raw events with project-configured `billing_idle_min` and `billing_round_min`.
// - Summarizes unattended agent hours from Tether transcripts beside human draft blocks.
// - Mirrors new/approved entries to Option 2 `aico-collab-state` (`people/<id>/time/YYYY-MM.jsonl`),
//   advances watermarks (`watermarks/<id>.json`), and writes frozen `invoices/<project>/<id>.json`
//   when `aico-collab-state` is configured (calm no-op when unconfigured).
// - Enforces collaborator isolation (own entries only, cannot edit invoiced, cannot issue invoices)
//   and refuses period close if any contributing collaborator's watermark is behind `range.end`.

import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { promisify } from 'node:util'
import type { AskPort } from '@aico/notify'
import type { Registry } from '@aico/tasks'
import type { TetherClient } from '@aico/tether-client'
import {
  type ActivityEvent,
  type ActivityEventKind,
  type AgentDaySummary,
  type AgentTranscript,
  type BillingDiscount,
  type BuildInvoiceInput,
  buildInvoiceSnapshot,
  calendarMonthsInRange,
  computeEffectiveHourlyRate,
  computePrepaidRetainer,
  computeRetainerPeriod,
  DEFAULT_RETAINER_LABEL,
  type ExpenseStatus,
  effectiveMinutes,
  formatHubPrefix,
  type InvoiceClientSnapshot,
  type InvoiceDiscountLine,
  type InvoiceExpenseLine,
  type InvoiceLineItem,
  type InvoicePersonSummary,
  type InvoiceRateBreakdown,
  type InvoiceRetainerLine,
  type InvoiceRetainerSummary,
  type InvoiceSnapshot,
  type PeerWatermark,
  type ProjectExpense,
  type RecurringExpenseTemplate,
  roundUpMinutes,
  sessionizeActivity,
  summarizeAgentHours,
  type TimeEntryRecord,
  type WorkBlock,
  workRange,
} from '@aico/time'
import policy from '../data/invoice-work.json' with { type: 'json' }
import {
  AutomaticBillingPaused,
  automaticBillingAvailable,
  inAutomaticBilling,
  withAutomaticBilling,
} from './automatic-ai'
import {
  APPROVAL_FILE_BYTES,
  MAX_EXPENSE_CENTS,
  readApprovalFile,
  recordApproval,
  spending,
} from './billing-approvals'
import { activeBlocks, agreement, billingCycle, midnight, ownerLocalTime } from './billing-cycle'
import {
  approvedCopy,
  cleanBillingNote,
  draftKey,
  draftNotice,
  editDraft,
  finishDraftNotice,
  type MailDraft,
  type MailReviewer,
  milestoneDates,
} from './billing-drafts'
import {
  delivery,
  deliverySettings,
  type RequestRecord,
  requestDetails,
  requestEmail,
  requestedMinutes,
  requestKey,
  sendOnce,
} from './billing-mail'
import { reviewNarrative, savedNarrative } from './billing-narrative'
import { billingPdf, money } from './billing-pdf'
import { type Adjustment, invoiceTime, resolveTime } from './billing-reconciliation'
import { prepaidWorkSummary, reviewPrepaidSummary, workspaceUsage } from './billing-summary'
import {
  type CollabStateSync,
  personIdForEmail,
  type SyncedInvoiceSnapshot,
  type SyncedProjectExpense,
  type SyncedTimeEntry,
  type SyncedWatermark,
} from './collab-state-sync'
import {
  BillingConflictError,
  DEFAULT_BILLING_IDLE_MIN,
  DEFAULT_BILLING_ROUND_MIN,
  type InvoiceRow,
  type ProjectExpenseRow,
  type ProjectSettings,
  type TimeEntryRow,
  type TimeEntrySource,
  type TimeEntryStatus,
  type WebStore,
} from './db'
import { expenseCredit, expenseReceipts, prepaidExpenses } from './expense-receipts'
import {
  objectBody,
  optionalInt,
  optionalString,
  RAW,
  type Router,
  requiredString,
  sendJson,
} from './http'
import {
  checkSessionWork,
  commitMetadata,
  draftReviews,
  fingerprint,
  pendingEntry,
  pendingWork,
  preferences,
  publicTextPolicy,
  reviewFor,
  savePreferences,
  saveWork,
  suggestBatch,
  summarizeGroups,
  type WorkDrafter,
} from './invoice-work'
import type { Mail } from './mail'
import {
  cycleEntry,
  manualWorkKey,
  monthlyReview,
  reviewMonthlyWork,
  usesWorkNote,
} from './monthly-review'
import { type BillingDeps, billingProfile, ownerDay } from './owner-billing'
import {
  closedReceiptTime,
  confirmRefreshDelivery,
  latestRefresh,
  outstanding,
  receiptNotice,
  recordReceipt,
  refreshKey,
  refreshReceipts,
} from './retainer-refresh'
import { isTestRun } from './test-runs'
import { HttpError } from './tether'
import { auditAliases, auditTime, noteRevision } from './time-audit'
import {
  canAccessProject,
  canViewSession,
  isOwnSession,
  type RequestUser,
  type UserDirectory,
} from './users'
import { collectWorkNotes } from './work-journal'
import { WorkOutcomes } from './work-outcome'

const execFileAsync = promisify(execFile)

const PROJECT_ID_RE = /^[a-z0-9][a-z0-9._-]{0,79}$/
const ENTRY_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/
const INVOICE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/
const DATE_ONLY_RE = /^\d{4}-\d{2}-\d{2}$/
const MONTH_ONLY_RE = /^\d{4}-(?:0[1-9]|1[0-2])$/
const WS_THROTTLE_MS = 30_000
const GIT_COMMIT_SCAN_TIMEOUT_MS = 3_000
const DAY_MS = 86_400_000

export type TimeGitRunner = (
  root: string,
  args: string[],
  options?: { timeoutMs?: number },
) => Promise<string>

const defaultGit: TimeGitRunner = async (root, args, options) =>
  (
    await execFileAsync('git', ['-C', root, ...args], {
      timeout: options?.timeoutMs ?? GIT_COMMIT_SCAN_TIMEOUT_MS,
      maxBuffer: 4 << 20,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    })
  ).stdout

export interface TimeActivityInput {
  projectId: string | null | undefined
  userEmail?: string | null
  kind: ActivityEventKind
  at?: number
  sessionId?: string | null
  /** Transient owner send. Never copied to the clock or the outcome. */
  submitted?: string
  ref?: string | null
  meta?: Record<string, unknown>
}

export interface TimeActivityRecorderOptions {
  store: WebStore
  registry?: Pick<Registry, 'list' | 'get'>
  users?: () => UserDirectory
  now?: () => number
  throttleMs?: number
}

/**
 * Lightweight local activity recorder wired into existing server handlers (WS terminal,
 * chat, asks, change review, git commits). Records local `time_activity` rows ONLY when
 * the target project has `billing_enabled === true`.
 */
export class TimeActivityRecorder {
  readonly outcomes: WorkOutcomes
  private readonly lastRecorded = new Map<string, number>()
  private readonly throttleMs: number
  private readonly now: () => number

  constructor(private readonly options: TimeActivityRecorderOptions) {
    this.outcomes = new WorkOutcomes(options.store, options.registry)
    this.now = options.now ?? Date.now
    this.throttleMs = options.throttleMs ?? WS_THROTTLE_MS
  }

  private resolveEmail(userEmail?: string | null): string {
    const trimmed = userEmail?.trim().toLowerCase()
    if (trimmed) return trimmed
    const owner = this.options
      .users?.()
      .list()
      .find((u) => u.role === 'owner')
    return owner?.email?.trim().toLowerCase() || 'owner@local'
  }

  /** Resolve a project id from a working directory path using the project registry. */
  projectIdForPath(cwd: string | null | undefined): string | null {
    const target = cwd?.trim().replace(/\/+$/, '')
    if (!target || !this.options.registry) return null
    let best: { id: string; len: number } | null = null
    for (const project of this.options.registry.list()) {
      const root = project.root_path?.trim().replace(/\/+$/, '')
      if (!root) continue
      if (target === root || target.startsWith(`${root}/`)) {
        if (!best || root.length > best.len) {
          best = { id: project.id, len: root.length }
        }
      }
    }
    return best?.id ?? null
  }

  /** Record a raw activity event if (and only if) the project has billing enabled. */
  record(input: TimeActivityInput): boolean {
    try {
      const projectId = input.projectId?.trim().toLowerCase() ?? ''
      if ((!projectId && !input.sessionId) || input.kind === 'ws_visible') return false
      const userEmail = this.resolveEmail(input.userEmail)
      const at = input.at ?? this.now()
      const submitted =
        input.submitted !== undefined && !this.options.store.billingEnabled(projectId)
          ? input.submitted
          : undefined

      let key: string | undefined
      if (input.kind === 'ws_input' || input.kind === 'attention') {
        key = `${projectId}\0${userEmail}\0${input.kind}\0${input.sessionId ?? ''}`
        const prev = this.lastRecorded.get(key)
        if (
          prev !== undefined &&
          at - prev < this.throttleMs &&
          submitted === undefined &&
          !this.outcomes.switched(userEmail, input.sessionId, projectId)
        ) {
          return false
        }
      }
      const tracked =
        this.options.store.billingEnabled(projectId) &&
        (input.kind !== 'attention' || !!agreement(this.options.store, projectId))
      const activity = tracked
        ? this.options.store.recordTimeActivity({
            projectId,
            userEmail,
            kind: input.kind,
            at,
            sessionId: input.sessionId ?? null,
            ref: input.ref ?? null,
            metaJson: input.meta ? JSON.stringify(input.meta) : null,
            dedupeByRef: input.kind === 'git_commit',
          })
        : undefined
      this.outcomes.observe(
        {
          userEmail,
          at,
          source: projectId,
          project: tracked ? projectId : '',
          sessionId: input.sessionId,
          kind: input.kind,
          activity: activity?.id,
        },
        submitted,
      )
      if (key) {
        this.lastRecorded.set(key, at)
        if (this.lastRecorded.size > 2000) {
          const oldest = this.lastRecorded.keys().next().value
          if (oldest) this.lastRecorded.delete(oldest)
        }
      }
      return tracked
    } catch {
      // Activity recording must never disrupt live terminal, chat, ask, or review paths.
      return false
    }
  }
}

export interface TimeRoutesDeps {
  standby?: boolean
  publicHost?: string | null
  mail?: Mail
  asks?: AskPort
  mailReviewer?: MailReviewer
  schedule?: (run: (project: string, owner: string) => Promise<void>) => void
  reminder?: (project: string, key: string, body: string) => void
  store: WebStore
  registry: Pick<Registry, 'list' | 'get'>
  hostName: string
  tether?: Pick<TetherClient, 'history'> & Partial<Pick<TetherClient, 'historyEvents'>>
  users?: () => UserDirectory
  collabStateSync?: Pick<
    CollabStateSync,
    | 'configured'
    | 'appendTimeEntry'
    | 'readTimeEntries'
    | 'appendExpense'
    | 'readExpenses'
    | 'writeWatermark'
    | 'readWatermarks'
    | 'writeInvoice'
    | 'readInvoices'
  >
  recorder?: TimeActivityRecorder
  draftWork?: WorkDrafter
  git?: TimeGitRunner
  now?: () => number
}

interface TimeEntryView {
  work_range?: ReturnType<typeof workRange>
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
  use_note_for_review?: true
  invoice_id: string | null
  rate_cents: number
  amount_cents: number
  created_at: string
  updated_at: string
}

interface PersonInfo {
  email: string
  name: string
  role: 'owner' | 'collaborator'
  watermark: string | null
}

function isCollaborator(user?: RequestUser): boolean {
  return Boolean(user?.multiUser && user.role !== 'owner')
}

function currentUserIdentity(
  user: RequestUser | undefined,
  usersDir?: UserDirectory,
): { email: string; name: string } {
  if (user?.email?.trim()) {
    return {
      email: user.email.trim().toLowerCase(),
      name: user.name?.trim() || user.email.trim().toLowerCase(),
    }
  }
  const owner = usersDir?.list().find((u) => u.role === 'owner')
  if (owner) {
    return { email: owner.email.trim().toLowerCase(), name: owner.name.trim() || owner.email }
  }
  return { email: 'owner@local', name: user?.name?.trim() || 'Owner' }
}

const MAX_WATERMARK_FUTURE_SKEW_MS = 5 * 60_000

function findWatermarkForUser(
  watermarks: Record<string, SyncedWatermark>,
  email: string,
): SyncedWatermark | null {
  const lower = email.trim().toLowerCase()
  if (!lower) return null
  const key = personIdForEmail(lower)
  if (watermarks[key]) return watermarks[key]
  if (watermarks[lower]) return watermarks[lower]
  for (const wm of Object.values(watermarks)) {
    if (wm.email && wm.email.trim().toLowerCase() === lower) return wm
    const pid = wm.person_id.trim().toLowerCase()
    if (pid === lower || pid === key) return wm
  }
  return null
}

function resolveRateCents(
  rates: Record<string, number>,
  userEmail: string,
  fallbackDefaultCents?: number,
): number {
  const email = userEmail.trim().toLowerCase()
  const local = email.split('@')[0] ?? ''
  const lookup = new Map<string, number>()
  for (const [k, v] of Object.entries(rates)) {
    if (typeof v === 'number' && Number.isFinite(v) && v >= 0) {
      lookup.set(k.trim().toLowerCase(), v)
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

function monthBoundsUtc(monthRaw: string): {
  month: string
  fromIso: string
  toIso: string
  fromDate: string
  toDate: string
} {
  const month = monthRaw.slice(0, 7)
  const [yStr, mStr] = month.split('-')
  const year = Number(yStr)
  const monthIndex = Number(mStr) - 1
  const startMs = Date.UTC(year, monthIndex, 1, 0, 0, 0, 0)
  const endMs = Date.UTC(year, monthIndex + 1, 0, 23, 59, 59, 999)
  return {
    month,
    fromIso: new Date(startMs).toISOString(),
    toIso: new Date(endMs).toISOString(),
    fromDate: new Date(startMs).toISOString().slice(0, 10),
    toDate: new Date(endMs).toISOString().slice(0, 10),
  }
}

function projectEffectiveRate(settings: ProjectSettings) {
  const defaultDollars = settings.billing_rates.default
  const defaultCents =
    typeof defaultDollars === 'number' && Number.isFinite(defaultDollars) && defaultDollars >= 0
      ? Math.round(defaultDollars * 100)
      : 0
  return computeEffectiveHourlyRate(
    settings.billing_base_rate_cents,
    defaultCents,
    settings.billing_discounts,
  )
}

function parseDiscountsOverride(raw: unknown): BillingDiscount[] {
  if (!Array.isArray(raw)) throw new HttpError(422, 'discounts must be an array')
  if (raw.length > 50) throw new HttpError(422, 'discounts has too many entries')
  const out: BillingDiscount[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new HttpError(422, 'discounts items must be objects')
    }
    const rec = item as Record<string, unknown>
    const id =
      typeof rec.id === 'string' && rec.id.trim()
        ? rec.id.trim().slice(0, 80)
        : `d-${out.length + 1}`
    const label = typeof rec.label === 'string' ? rec.label.trim().slice(0, 120) : ''
    const kind = rec.kind
    if (!label) throw new HttpError(422, 'discount label is required')
    if (kind !== 'rate_cents' && kind !== 'percent' && kind !== 'fixed_cents') {
      throw new HttpError(422, 'discount kind must be rate_cents, percent, or fixed_cents')
    }
    const amount = rec.amount
    if (typeof amount !== 'number' || !Number.isFinite(amount) || amount < 0) {
      throw new HttpError(422, 'discount amount must be a non-negative number')
    }
    if (kind === 'percent' && amount > 100) {
      throw new HttpError(422, 'percent discount amount must be 0 to 100')
    }
    if (kind !== 'percent' && (!Number.isInteger(amount) || amount > MAX_EXPENSE_CENTS)) {
      throw new HttpError(422, 'cents discount amount must be a valid integer')
    }
    out.push({
      id,
      label,
      kind,
      amount: kind === 'percent' ? Math.round(amount * 100) / 100 : amount,
      active: rec.active !== false,
    })
  }
  return out
}

function normalizeDateRange(
  fromRaw: string | null | undefined,
  toRaw: string | null | undefined,
  nowMs: number,
): { fromIso: string; toIso: string; fromMs: number; toMs: number } {
  if (!fromRaw && !toRaw) {
    // Default to current UTC week (Monday 00:00:00Z through Sunday 23:59:59.999Z).
    const d = new Date(nowMs)
    const day = d.getUTCDay()
    const diffToMon = (day + 6) % 7
    const mondayMs = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - diffToMon)
    const sundayEndMs = mondayMs + 7 * DAY_MS - 1
    return {
      fromIso: new Date(mondayMs).toISOString(),
      toIso: new Date(sundayEndMs).toISOString(),
      fromMs: mondayMs,
      toMs: sundayEndMs,
    }
  }
  const parseBound = (raw: string, bound: 'start' | 'end'): number => {
    const trimmed = raw.trim()
    const normalized = DATE_ONLY_RE.test(trimmed)
      ? `${trimmed}${bound === 'start' ? 'T00:00:00.000Z' : 'T23:59:59.999Z'}`
      : trimmed
    const ms = Date.parse(normalized)
    if (Number.isNaN(ms)) throw new HttpError(422, `Invalid ${bound} date "${raw}"`)
    return ms
  }
  const fromMs = fromRaw ? parseBound(fromRaw, 'start') : nowMs - 7 * DAY_MS
  const toMs = toRaw ? parseBound(toRaw, 'end') : fromMs + 7 * DAY_MS - 1
  if (toMs < fromMs) throw new HttpError(422, 'Range end must be on or after range start')
  return {
    fromIso: new Date(fromMs).toISOString(),
    toIso: new Date(toMs).toISOString(),
    fromMs,
    toMs,
  }
}

function parseInvoiceRow(row: InvoiceRow, projectName: string, hubId: string): InvoiceSnapshot {
  let client: InvoiceClientSnapshot = { name: projectName }
  try {
    const parsed = JSON.parse(row.client_json) as Partial<InvoiceClientSnapshot>
    if (parsed && typeof parsed.name === 'string') {
      client = {
        name: parsed.name,
        ...(typeof parsed.email === 'string' ? { email: parsed.email } : {}),
        ...(typeof parsed.address === 'string' ? { address: parsed.address } : {}),
        ...(typeof parsed.notes === 'string' ? { notes: parsed.notes } : {}),
      }
    }
  } catch {
    // Keep fallback client name.
  }

  let lineItems: InvoiceLineItem[] = []
  try {
    const parsed = JSON.parse(row.line_items_json) as unknown
    if (Array.isArray(parsed)) lineItems = parsed as InvoiceLineItem[]
  } catch {
    lineItems = []
  }

  let retainerLine: InvoiceRetainerLine | null = null
  if (row.retainer_json) {
    try {
      const parsed = JSON.parse(row.retainer_json) as InvoiceRetainerLine
      if (parsed && typeof parsed === 'object' && typeof parsed.amount_cents === 'number') {
        retainerLine = parsed
      }
    } catch {
      retainerLine = null
    }
  }

  let expenseLines: InvoiceExpenseLine[] = []
  if (row.expenses_json) {
    try {
      const parsed = JSON.parse(row.expenses_json) as unknown
      if (Array.isArray(parsed)) expenseLines = parsed as InvoiceExpenseLine[]
    } catch {
      expenseLines = []
    }
  }

  const identity: Pick<
    InvoiceSnapshot,
    'billing_profile' | 'client_name_confirmed' | 'display_number'
  > = {}
  let presentation: InvoiceSnapshot['presentation']
  let frozenHubId = hubId
  let frozenProjectName = projectName
  let frozenCurrency = 'USD'
  let roleTitle: string | null = null
  let rateBreakdown: InvoiceRateBreakdown | null = null
  let retainerSummary: InvoiceRetainerSummary | null = null
  let retainerMonths: string[] | undefined
  let recurringExpenseMonths: Record<string, string[]> | undefined
  let discountLines: InvoiceDiscountLine[] = []
  let expenseCreditCents = 0
  let watermarksChecked: Record<string, string> = {}
  if (row.meta_json) {
    try {
      const meta = JSON.parse(row.meta_json) as Record<string, unknown>
      if (Array.isArray(meta.workBreakdown))
        Object.assign(identity, { workBreakdown: meta.workBreakdown })
      if (typeof meta.display_number === 'string')
        Object.assign(identity, {
          display_number: meta.display_number,
          client_name_confirmed: meta.client_name_confirmed === true,
          ...(meta.billing_profile && typeof meta.billing_profile === 'object'
            ? { billing_profile: meta.billing_profile }
            : {}),
        })
      if (
        meta.presentation &&
        typeof meta.presentation === 'object' &&
        Array.isArray((meta.presentation as { deliverables?: unknown }).deliverables)
      )
        presentation = meta.presentation as InvoiceSnapshot['presentation']
      if (typeof meta.hub_id === 'string' && meta.hub_id.trim()) {
        frozenHubId = meta.hub_id.trim()
      }
      if (typeof meta.project_name === 'string' && meta.project_name.trim()) {
        frozenProjectName = meta.project_name.trim()
      }
      if (typeof meta.currency === 'string' && meta.currency.trim()) {
        frozenCurrency = meta.currency.trim().toUpperCase()
      }
      if (typeof meta.role_title === 'string' && meta.role_title.trim()) {
        roleTitle = meta.role_title.trim()
      }
      if (meta.rate_breakdown && typeof meta.rate_breakdown === 'object') {
        rateBreakdown = meta.rate_breakdown as InvoiceRateBreakdown
      }
      if (meta.retainer_summary && typeof meta.retainer_summary === 'object') {
        retainerSummary = meta.retainer_summary as InvoiceRetainerSummary
      }
      if (Array.isArray(meta.retainer_months)) {
        const cleaned = meta.retainer_months.filter(
          (m): m is string => typeof m === 'string' && MONTH_ONLY_RE.test(m.trim()),
        )
        if (cleaned.length > 0) retainerMonths = cleaned
      }
      if (
        meta.recurring_expense_months &&
        typeof meta.recurring_expense_months === 'object' &&
        !Array.isArray(meta.recurring_expense_months)
      ) {
        const mapped: Record<string, string[]> = {}
        for (const [tplId, months] of Object.entries(
          meta.recurring_expense_months as Record<string, unknown>,
        )) {
          if (Array.isArray(months)) {
            const cleaned = months.filter(
              (m): m is string => typeof m === 'string' && MONTH_ONLY_RE.test(m.trim()),
            )
            if (cleaned.length > 0) mapped[tplId] = cleaned
          }
        }
        if (Object.keys(mapped).length > 0) recurringExpenseMonths = mapped
      }
      if (
        typeof meta.expense_credit_cents === 'number' &&
        Number.isSafeInteger(meta.expense_credit_cents) &&
        meta.expense_credit_cents > 0
      )
        expenseCreditCents = meta.expense_credit_cents
      if (Array.isArray(meta.discount_lines)) {
        discountLines = meta.discount_lines as InvoiceDiscountLine[]
      }
      if (meta.watermarks_checked && typeof meta.watermarks_checked === 'object') {
        watermarksChecked = meta.watermarks_checked as Record<string, string>
      }
    } catch {
      // Ignore malformed optional metadata JSON.
    }
  }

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
  for (const item of lineItems) {
    const acc = byPersonMap.get(item.user_email)
    if (acc) {
      acc.minutes += item.minutes
      acc.subtotal_cents += item.amount_cents
      acc.entry_count += 1
    } else {
      byPersonMap.set(item.user_email, {
        user_email: item.user_email,
        user_name: item.user_name,
        minutes: item.minutes,
        rate_cents: item.rate_cents,
        subtotal_cents: item.amount_cents,
        entry_count: 1,
      })
    }
  }
  const byPerson: InvoicePersonSummary[] = [...byPersonMap.values()].sort((a, b) =>
    a.user_name.localeCompare(b.user_name),
  )

  return {
    schema_version: 1,
    id: row.id,
    ...identity,
    ...(presentation ? { presentation } : {}),
    number: row.number,
    hub_id: frozenHubId,
    project_id: row.project_id,
    project_name: frozenProjectName,
    ...(roleTitle ? { role_title: roleTitle } : {}),
    client,
    range_start: row.range_start,
    range_end: row.range_end,
    rate_breakdown: rateBreakdown,
    retainer_line: retainerLine,
    retainer_summary: retainerSummary,
    ...(retainerMonths ? { retainer_months: retainerMonths } : {}),
    ...(recurringExpenseMonths ? { recurring_expense_months: recurringExpenseMonths } : {}),
    line_items: lineItems,
    labor_lines: lineItems,
    expense_lines: expenseLines,
    discount_lines: discountLines,
    by_person: byPerson,
    total_minutes: row.total_minutes,
    retainer_cents: row.retainer_cents,
    labor_cents: row.labor_cents,
    expenses_cents: row.expenses_cents,
    ...(expenseCreditCents ? { expense_credit_cents: expenseCreditCents } : {}),
    subtotal_cents: row.subtotal_cents,
    discount_cents: row.discount_cents,
    total_cents: row.total_cents,
    currency: frozenCurrency,
    issued_by: row.issued_by,
    issued_at: row.issued_at,
    watermarks_checked: watermarksChecked,
  }
}

function parseSyncedInvoice(
  raw: SyncedInvoiceSnapshot,
  projectName: string,
  hubId: string,
): InvoiceSnapshot | null {
  if (raw && typeof raw.number === 'string' && Array.isArray(raw.line_items)) {
    const existing = raw as unknown as Partial<InvoiceSnapshot>
    const lineItems = (existing.line_items ?? []) as InvoiceLineItem[]
    const subtotalCents =
      typeof existing.subtotal_cents === 'number'
        ? existing.subtotal_cents
        : lineItems.reduce((sum, item) => sum + (Number(item.amount_cents) || 0), 0)
    const retainerCents = typeof existing.retainer_cents === 'number' ? existing.retainer_cents : 0
    const expensesCents = typeof existing.expenses_cents === 'number' ? existing.expenses_cents : 0
    const discountCents = typeof existing.discount_cents === 'number' ? existing.discount_cents : 0
    const laborCents =
      typeof existing.labor_cents === 'number'
        ? existing.labor_cents
        : Math.max(0, subtotalCents - retainerCents - expensesCents)
    const totalCents =
      typeof existing.total_cents === 'number'
        ? existing.total_cents
        : Math.max(0, subtotalCents - discountCents)
    return {
      ...(existing as InvoiceSnapshot),
      hub_id:
        typeof existing.hub_id === 'string' && existing.hub_id.trim() ? existing.hub_id : hubId,
      project_name:
        typeof existing.project_name === 'string' && existing.project_name.trim()
          ? existing.project_name
          : projectName,
      rate_breakdown: existing.rate_breakdown ?? null,
      retainer_line: existing.retainer_line ?? null,
      retainer_summary: existing.retainer_summary ?? null,
      labor_lines: Array.isArray(existing.labor_lines) ? existing.labor_lines : lineItems,
      expense_lines: Array.isArray(existing.expense_lines) ? existing.expense_lines : [],
      discount_lines: Array.isArray(existing.discount_lines) ? existing.discount_lines : [],
      retainer_cents: retainerCents,
      labor_cents: laborCents,
      expenses_cents: expensesCents,
      discount_cents: discountCents,
      total_cents: totalCents,
    }
  }
  const lines = Array.isArray(raw.lines) ? (raw.lines as InvoiceLineItem[]) : []
  const totalMinutes =
    typeof raw.total_minutes === 'number'
      ? raw.total_minutes
      : lines.reduce((sum, item) => sum + (Number(item.minutes) || 0), 0)
  const subtotalCents =
    typeof raw.subtotal_cents === 'number'
      ? raw.subtotal_cents
      : lines.reduce((sum, item) => sum + (Number(item.amount_cents) || 0), 0)
  return {
    schema_version: 1,
    id: raw.id,
    number: typeof raw.invoice_number === 'string' ? raw.invoice_number : raw.id,
    hub_id: typeof raw.hub_id === 'string' ? raw.hub_id : hubId,
    project_id: raw.project_id,
    project_name: typeof raw.project_name === 'string' ? raw.project_name : projectName,
    client:
      raw.client && typeof raw.client === 'object'
        ? (raw.client as InvoiceClientSnapshot)
        : { name: projectName },
    range_start: typeof raw.period_start === 'string' ? raw.period_start : raw.issued_at,
    range_end: typeof raw.period_end === 'string' ? raw.period_end : raw.issued_at,
    rate_breakdown: null,
    retainer_line: null,
    retainer_summary: null,
    line_items: lines,
    labor_lines: lines,
    expense_lines: [],
    discount_lines: [],
    by_person: Array.isArray(raw.by_person) ? (raw.by_person as InvoicePersonSummary[]) : [],
    total_minutes: totalMinutes,
    retainer_cents: 0,
    labor_cents: subtotalCents,
    expenses_cents: 0,
    subtotal_cents: subtotalCents,
    discount_cents: 0,
    total_cents: subtotalCents,
    currency: typeof raw.currency === 'string' ? raw.currency : 'USD',
    issued_by: typeof raw.issued_by === 'string' ? raw.issued_by : 'owner',
    issued_at: raw.issued_at,
    watermarks_checked:
      raw.watermarks_checked && typeof raw.watermarks_checked === 'object'
        ? (raw.watermarks_checked as Record<string, string>)
        : {},
  }
}

function toProjectExpense(row: ProjectExpenseRow): ProjectExpense {
  return {
    id: row.id,
    projectId: row.project_id,
    userEmail: row.user_email,
    userName: row.user_name,
    incurredOn: row.incurred_on,
    description: row.description,
    category: row.category,
    amountCents: row.amount_cents,
    billable: row.billable,
    status: row.status,
    note: row.note,
    invoiceId: row.invoice_id,
    recurringTemplateId: row.recurring_template_id,
  }
}

function toTimeEntryRecord(row: TimeEntryRow): TimeEntryRecord {
  return {
    id: row.id,
    project_id: row.project_id,
    user_email: row.user_email,
    user_name: row.user_name,
    started_at: row.started_at,
    ended_at: row.ended_at,
    raw_minutes: row.raw_minutes,
    billable_minutes: row.billable_minutes,
    adjustment_min: row.adjustment_min,
    billable: row.billable,
    status: row.status,
    source: row.source,
    source_ref: row.source_ref,
    note: row.note,
    invoice_id: row.invoice_id,
  }
}

// Price the preview with the same engine and unmodified minutes. This projection
// is never used for issuing, locking entries or calculating the issue revision.
function printableDraft(
  input: BuildInvoiceInput,
  rows: TimeEntryRow[],
  pending: NonNullable<ReturnType<typeof pendingWork>>,
): InvoiceSnapshot | undefined {
  if (!input.presentation) return
  const work = { ...input.presentation.work }
  const wording = new Map<string, string>()
  for (const row of pending.entries) {
    const title = row.topic || row.title
    work[row.id] = { title, description: row.description }
    if (row.outcomeKey) wording.set(title, row.description)
  }
  // Use one sentence per topic. Prefer a current group summary, then any
  // confirmed wording. Individual descriptions remain in the optional appendix.
  for (const brief of pending.briefs) wording.set(brief.title, brief.description)
  for (const row of pending.entries)
    if (row.state === 'ready') wording.set(row.title, row.description)
  for (const item of Object.values(input.presentation.work))
    wording.set(item.title, item.description)
  const result = buildInvoiceSnapshot({
    ...input,
    preview: true,
    entries: [...input.entries, ...rows.map(toTimeEntryRecord)],
    presentation: { ...input.presentation, work },
  })
  if (!result.ok) return
  const { invoice } = result
  if (!invoice.presentation) return invoice
  return {
    ...invoice,
    presentation: {
      ...invoice.presentation,
      summary: input.presentation.summary,
      deliverables: invoice.presentation.deliverables.map((group) => ({
        ...group,
        description: wording.get(group.title) || group.description,
      })),
    },
  }
}

function extractSnapshotMonthlyClaims(inv: InvoiceSnapshot): {
  retainerMonths: string[]
  recurringMonths: Map<string, Set<string>>
} {
  const fallbackMonths = calendarMonthsInRange(inv.range_start, inv.range_end)
  const retainerSet = new Set<string>()
  const recurringMonths = new Map<string, Set<string>>()

  const addRecurring = (tplId: string, month: string) => {
    const cleanId = tplId.trim()
    const cleanMonth = month.trim()
    if (!cleanId || !MONTH_ONLY_RE.test(cleanMonth)) return
    let set = recurringMonths.get(cleanId)
    if (!set) {
      set = new Set<string>()
      recurringMonths.set(cleanId, set)
    }
    set.add(cleanMonth)
  }

  if (Array.isArray(inv.retainer_months) && inv.retainer_months.length > 0) {
    for (const m of inv.retainer_months) {
      if (MONTH_ONLY_RE.test(m.trim())) retainerSet.add(m.trim())
    }
  } else if (
    Array.isArray(inv.retainer_line?.billing_months) &&
    inv.retainer_line.billing_months.length > 0
  ) {
    for (const m of inv.retainer_line.billing_months) {
      if (MONTH_ONLY_RE.test(m.trim())) retainerSet.add(m.trim())
    }
  } else if (inv.retainer_line !== null || inv.retainer_cents > 0) {
    for (const m of fallbackMonths) retainerSet.add(m)
  }

  if (inv.recurring_expense_months) {
    for (const [tplId, months] of Object.entries(inv.recurring_expense_months)) {
      for (const m of months) addRecurring(tplId, m)
    }
  }
  for (const line of inv.expense_lines ?? []) {
    if (line.kind !== 'recurring' || !line.recurring_template_id) continue
    const explicitMonth =
      line.billing_month && MONTH_ONLY_RE.test(line.billing_month)
        ? line.billing_month
        : line.date && MONTH_ONLY_RE.test(line.date)
          ? line.date
          : null
    if (explicitMonth) {
      addRecurring(line.recurring_template_id, explicitMonth)
    } else if (!recurringMonths.has(line.recurring_template_id)) {
      for (const m of fallbackMonths) addRecurring(line.recurring_template_id, m)
    }
  }

  return { retainerMonths: [...retainerSet].sort(), recurringMonths }
}

function isSyncedInvoiced(item: { status?: string; invoice_id?: string | null }): boolean {
  return (
    item.status === 'invoiced' ||
    (typeof item.invoice_id === 'string' && item.invoice_id.trim().length > 0)
  )
}

function isSyncedDeleted(item: { deleted?: boolean | number }): boolean {
  return item.deleted === true || item.deleted === 1
}

function syncedUpdatedMs(item: { updated_at?: string }): number {
  if (typeof item.updated_at !== 'string') return Number.NEGATIVE_INFINITY
  const parsed = Date.parse(item.updated_at)
  return Number.isNaN(parsed) ? Number.NEGATIVE_INFINITY : parsed
}

function shouldReplaceSyncedRecord<
  T extends {
    status?: string
    invoice_id?: string | null
    updated_at?: string
    deleted?: boolean | number
  },
>(current: T, candidate: T): boolean {
  const curInv = isSyncedInvoiced(current)
  const candInv = isSyncedInvoiced(candidate)
  if (curInv && !candInv) return false
  if (candInv && !curInv) return true

  const curMs = syncedUpdatedMs(current)
  const candMs = syncedUpdatedMs(candidate)
  if (candMs > curMs) return true
  if (candMs < curMs) return false

  const curDel = isSyncedDeleted(current)
  const candDel = isSyncedDeleted(candidate)
  if (candDel && !curDel) return true
  if (curDel && !candDel) return false
  return true
}

export function registerTimeRoutes(router: Router, deps: TimeRoutesDeps): BillingDeps {
  const now = deps.now ?? Date.now
  const git = deps.git ?? defaultGit
  const journal = async (project: string, owner: string) => {
    const tether = deps.tether
    if (!tether?.historyEvents) return
    await collectWorkNotes(
      deps.store,
      {
        history: tether.history.bind(tether),
        historyEvents: tether.historyEvents.bind(tether),
      },
      deps.registry,
      project,
      owner,
    )
  }

  const mirrorEntryToStateRepo = async (
    entry: TimeEntryRow,
    options: { deleted?: boolean } = {},
  ): Promise<void> => {
    if (!deps.collabStateSync?.configured) return
    const personId = personIdForEmail(entry.user_email)
    const minutes = effectiveMinutes(entry)
    const payload: SyncedTimeEntry = {
      id: entry.id,
      project_id: entry.project_id,
      person_id: personId,
      user_email: entry.user_email,
      user_name: entry.user_name,
      started_at: entry.started_at,
      ended_at: entry.ended_at,
      raw_minutes: entry.raw_minutes,
      billable_minutes: entry.billable_minutes,
      adjustment_min: entry.adjustment_min,
      billable: entry.billable,
      status: entry.status,
      invoice_id: entry.invoice_id,
      minutes,
      source: entry.source,
      source_ref: entry.source_ref,
      updated_at: entry.updated_at,
      ...(options.deleted ? { deleted: true } : {}),
    }
    await deps.collabStateSync.appendTimeEntry(payload, { personId }).catch(() => {
      // Calm off: local DB entry is already saved.
    })
  }

  const mirrorExpenseToStateRepo = async (
    expense: ProjectExpenseRow,
    options: { deleted?: boolean } = {},
  ): Promise<void> => {
    if (!deps.collabStateSync?.configured) return
    const personId = personIdForEmail(expense.user_email)
    const payload: SyncedProjectExpense = {
      id: expense.id,
      project_id: expense.project_id,
      person_id: personId,
      user_email: expense.user_email,
      user_name: expense.user_name,
      incurred_on: expense.incurred_on,
      description: expense.description,
      category: expense.category,
      amount_cents: expense.amount_cents,
      billable: expense.billable,
      status: expense.status,
      invoice_id: expense.invoice_id,
      recurring_template_id: expense.recurring_template_id,
      updated_at: expense.updated_at,
      ...(options.deleted ? { deleted: true } : {}),
    }
    await deps.collabStateSync.appendExpense(payload, { personId }).catch(() => {
      // Calm off: local DB expense is already saved.
    })
  }

  const ingestStateRepoExpenses = (projectId: string): void => {
    if (!deps.collabStateSync?.configured) return
    let synced: SyncedProjectExpense[]
    try {
      synced = deps.collabStateSync.readExpenses({ projectId })
    } catch {
      return
    }
    // Resolve per-ID revisions by monotonic updated_at (invoiced wins over mutable, tombstones win ties).
    const latestById = new Map<string, SyncedProjectExpense>()
    for (const item of synced) {
      if (item.id && typeof item.id === 'string') {
        const prev = latestById.get(item.id)
        if (!prev || shouldReplaceSyncedRecord(prev, item)) {
          latestById.set(item.id, item)
        }
      }
    }
    if (latestById.size === 0) return
    deps.store.inTransaction(() => {
      for (const item of latestById.values()) {
        const record = deps.store.getProjectExpenseRecord(item.id)
        const remoteDeleted = isSyncedDeleted(item)
        const remoteUpdatedMs =
          typeof item.updated_at === 'string' ? Date.parse(item.updated_at) : Number.NaN
        const incurredOn =
          typeof item.incurred_on === 'string' && DATE_ONLY_RE.test(item.incurred_on.slice(0, 10))
            ? item.incurred_on.slice(0, 10)
            : new Date(now()).toISOString().slice(0, 10)
        const sourceUpdatedAt = !Number.isNaN(remoteUpdatedMs)
          ? new Date(remoteUpdatedMs).toISOString()
          : `${incurredOn}T00:00:00.000Z`
        const remoteInvoiceId =
          typeof item.invoice_id === 'string' && item.invoice_id.trim()
            ? item.invoice_id.trim()
            : null
        const remoteInvoiced = item.status === 'invoiced' || remoteInvoiceId !== null

        if (record?.deleted) {
          // An immutable invoiced lock restores & permanently locks a row even if deleted offline.
          if (remoteInvoiced && remoteInvoiceId) {
            deps.store.lockProjectExpenseFromInvoice(
              record.row.id,
              remoteInvoiceId,
              sourceUpdatedAt,
            )
          }
          continue
        }

        if (remoteDeleted && !remoteInvoiced) {
          if (record && record.row.status !== 'invoiced' && record.row.invoice_id === null) {
            const localUpdatedMs = Date.parse(record.row.updated_at)
            if (
              !Number.isNaN(remoteUpdatedMs) &&
              (Number.isNaN(localUpdatedMs) || remoteUpdatedMs >= localUpdatedMs)
            ) {
              deps.store.deleteProjectExpense(record.row.id, { updatedAt: sourceUpdatedAt })
            }
          }
          continue
        }

        const existing = record?.row ?? null
        const userEmail =
          typeof item.user_email === 'string' && item.user_email.trim()
            ? item.user_email.trim().toLowerCase()
            : item.person_id
              ? `${item.person_id}@collab.local`
              : 'peer@collab.local'
        const userName =
          typeof item.user_name === 'string' && item.user_name.trim()
            ? item.user_name.trim()
            : item.person_id || userEmail
        const amountCents =
          typeof item.amount_cents === 'number' && Number.isFinite(item.amount_cents)
            ? Math.max(1, Math.round(item.amount_cents))
            : 0
        if (amountCents <= 0) continue
        const status: ExpenseStatus = remoteInvoiced
          ? 'invoiced'
          : item.status === 'approved'
            ? 'approved'
            : 'draft'
        const description =
          typeof item.description === 'string' && item.description.trim()
            ? item.description.trim()
            : 'Expense'

        if (!existing) {
          deps.store.createProjectExpense({
            id: item.id,
            projectId,
            userEmail,
            userName,
            incurredOn,
            description,
            category: typeof item.category === 'string' ? item.category : null,
            amountCents,
            billable: item.billable !== false,
            status,
            note: typeof item.note === 'string' ? item.note : '',
            invoiceId: remoteInvoiceId,
            recurringTemplateId:
              typeof item.recurring_template_id === 'string' ? item.recurring_template_id : null,
            createdAt: sourceUpdatedAt,
            updatedAt: sourceUpdatedAt,
          })
        } else if (existing.status !== 'invoiced' && existing.invoice_id === null) {
          const localUpdatedMs = Date.parse(existing.updated_at)
          if (
            remoteInvoiced ||
            (!Number.isNaN(remoteUpdatedMs) &&
              (Number.isNaN(localUpdatedMs) || remoteUpdatedMs > localUpdatedMs))
          ) {
            deps.store.updateProjectExpense(existing.id, {
              incurredOn,
              description,
              category: typeof item.category === 'string' ? item.category : null,
              amountCents,
              billable: item.billable !== false,
              status,
              invoiceId: remoteInvoiced ? remoteInvoiceId : existing.invoice_id,
              note: typeof item.note === 'string' ? item.note : existing.note,
              updatedAt: sourceUpdatedAt,
            })
          }
        }
      }
    })
  }

  const ingestStateRepoEntries = (projectId: string, roundMin: number): void => {
    if (!deps.collabStateSync?.configured) return
    let synced: SyncedTimeEntry[]
    try {
      synced = deps.collabStateSync.readTimeEntries({ projectId })
    } catch {
      return
    }
    // Resolve per-ID revisions by monotonic updated_at (invoiced wins over mutable, tombstones win ties).
    const latestById = new Map<string, SyncedTimeEntry>()
    for (const item of synced) {
      if (item.id && typeof item.id === 'string') {
        const prev = latestById.get(item.id)
        if (!prev || shouldReplaceSyncedRecord(prev, item)) {
          latestById.set(item.id, item)
        }
      }
    }
    if (latestById.size === 0) return
    deps.store.inTransaction(() => {
      for (const item of latestById.values()) {
        const record = deps.store.getTimeEntryRecord(item.id)
        const remoteDeleted = isSyncedDeleted(item)
        const remoteUpdatedMs =
          typeof item.updated_at === 'string' ? Date.parse(item.updated_at) : Number.NaN
        const startedMs = Date.parse(item.started_at)
        const fallbackUpdatedAt =
          typeof item.ended_at === 'string' && !Number.isNaN(Date.parse(item.ended_at))
            ? new Date(Date.parse(item.ended_at)).toISOString()
            : !Number.isNaN(startedMs)
              ? new Date(startedMs).toISOString()
              : new Date(now()).toISOString()
        const sourceUpdatedAt = !Number.isNaN(remoteUpdatedMs)
          ? new Date(remoteUpdatedMs).toISOString()
          : fallbackUpdatedAt
        const remoteInvoiceId =
          typeof item.invoice_id === 'string' && item.invoice_id.trim()
            ? item.invoice_id.trim()
            : null
        const remoteInvoiced = item.status === 'invoiced' || remoteInvoiceId !== null

        const userEmail =
          typeof item.user_email === 'string' && item.user_email.trim()
            ? item.user_email.trim().toLowerCase()
            : item.person_id
              ? `${item.person_id}@collab.local`
              : 'peer@collab.local'
        const userName =
          typeof item.user_name === 'string' && item.user_name.trim()
            ? item.user_name.trim()
            : item.person_id || userEmail

        if (record?.deleted) {
          if (remoteInvoiced && remoteInvoiceId) {
            deps.store.lockTimeEntryFromInvoice(record.row.id, remoteInvoiceId, sourceUpdatedAt)
          }
          continue
        }

        if (remoteDeleted && !remoteInvoiced) {
          if (record && record.row.status !== 'invoiced' && record.row.invoice_id === null) {
            const localUpdatedMs = Date.parse(record.row.updated_at)
            if (
              !Number.isNaN(remoteUpdatedMs) &&
              (Number.isNaN(localUpdatedMs) || remoteUpdatedMs >= localUpdatedMs)
            ) {
              deps.store.deleteTimeEntry(record.row.id, { updatedAt: sourceUpdatedAt })
            }
          } else if (!record && typeof item.source_ref === 'string' && item.source_ref.trim()) {
            // Record tombstone locally so auto-sessionization does not recreate a peer-deleted auto block.
            deps.store.recordRemoteTimeEntryTombstone({
              id: item.id,
              projectId,
              userEmail,
              userName,
              startedAt: item.started_at,
              endedAt: typeof item.ended_at === 'string' ? item.ended_at : item.started_at,
              source: item.source === 'agent' || item.source === 'manual' ? item.source : 'auto',
              sourceRef: item.source_ref,
              updatedAt: sourceUpdatedAt,
            })
          }
          continue
        }

        const existing = record?.row ?? null
        const rawMinutes =
          typeof item.raw_minutes === 'number' && Number.isFinite(item.raw_minutes)
            ? Math.max(0, Math.round(item.raw_minutes))
            : Math.max(0, Math.round(item.minutes))
        const billableMinutes =
          typeof item.billable_minutes === 'number' && Number.isFinite(item.billable_minutes)
            ? Math.max(0, Math.round(item.billable_minutes))
            : roundUpMinutes(rawMinutes, roundMin)
        const adjustmentMin =
          typeof item.adjustment_min === 'number' && Number.isFinite(item.adjustment_min)
            ? Math.round(item.adjustment_min)
            : 0
        const status: TimeEntryStatus = remoteInvoiced
          ? 'invoiced'
          : item.status === 'approved'
            ? 'approved'
            : 'draft'
        const source: TimeEntrySource =
          item.source === 'agent' || item.source === 'manual' ? item.source : 'auto'

        if (!existing) {
          const endedAt =
            typeof item.ended_at === 'string' && item.ended_at.trim()
              ? item.ended_at
              : Number.isNaN(startedMs)
                ? item.started_at
                : new Date(startedMs + Math.max(1, rawMinutes) * 60_000).toISOString()
          deps.store.createTimeEntry({
            id: item.id,
            projectId,
            userEmail,
            userName,
            startedAt: item.started_at,
            endedAt,
            rawMinutes,
            billableMinutes,
            adjustmentMin,
            billable: item.billable !== false,
            status,
            source,
            sourceRef: typeof item.source_ref === 'string' ? item.source_ref : null,
            note: typeof item.note === 'string' ? item.note : '',
            invoiceId: remoteInvoiceId,
            createdAt: sourceUpdatedAt,
            updatedAt: sourceUpdatedAt,
          })
        } else if (existing.status !== 'invoiced' && existing.invoice_id === null) {
          // Apply remote state when invoiced lock arrives OR remote revision is strictly newer.
          const localUpdatedMs = Date.parse(existing.updated_at)
          if (
            remoteInvoiced ||
            (!Number.isNaN(remoteUpdatedMs) &&
              (Number.isNaN(localUpdatedMs) || remoteUpdatedMs > localUpdatedMs))
          ) {
            deps.store.updateTimeEntry(existing.id, {
              status,
              invoiceId: remoteInvoiced ? remoteInvoiceId : existing.invoice_id,
              adjustmentMin,
              billable: item.billable !== false,
              note: typeof item.note === 'string' ? item.note : existing.note,
              updatedAt: sourceUpdatedAt,
            })
          }
        }
      }
    })
  }

  const readProjectCommits = async (
    projectId: string,
    rootPath: string | null | undefined,
    fromIso: string,
    toIso: string,
    padMin = 60,
  ): Promise<Parameters<WebStore['recordTimeActivity']>[0][]> => {
    if (!rootPath || !existsSync(rootPath)) return []
    const padMs = Math.max(60, padMin) * 60_000
    const fromMs = Date.parse(fromIso)
    const toMs = Date.parse(toIso)
    const sinceIso = Number.isNaN(fromMs) ? fromIso : new Date(fromMs - padMs).toISOString()
    const untilIso = Number.isNaN(toMs) ? toIso : new Date(toMs + padMs).toISOString()
    let out = ''
    try {
      out = await git(rootPath, [
        'log',
        `--since=${sinceIso}`,
        `--until=${untilIso}`,
        '--format=%H%x1f%ae%x1f%at%x1f%s',
        '-n',
        '2000',
      ])
    } catch {
      return []
    }
    const commits: Parameters<WebStore['recordTimeActivity']>[0][] = []
    for (const line of out.split('\n')) {
      const trimmed = line.trim()
      if (!trimmed) continue
      const [sha, authorEmail, epochSec, subject = ''] = trimmed.split('\x1f')
      const sec = Number(epochSec)
      if (!sha || !authorEmail || !Number.isFinite(sec)) continue
      commits.push({
        metaJson: commitMetadata(subject),
        projectId,
        userEmail: authorEmail.trim().toLowerCase(),
        kind: 'git_commit',
        at: Math.trunc(sec * 1000),
        ref: sha.trim(),
        dedupeByRef: true,
      })
    }
    return commits
  }

  const requireBillingProject = (
    user: RequestUser | undefined,
    projectIdRaw: string,
  ): { id: string; name: string; rootPath: string | null; settings: ProjectSettings } => {
    const projectId = projectIdRaw.trim().toLowerCase()
    if (!PROJECT_ID_RE.test(projectId)) throw new HttpError(404, 'Project not found')
    if (!canAccessProject(user, projectId)) {
      throw new HttpError(403, `Access to project ${projectId} is not granted`)
    }
    const project = deps.registry.get(projectId)
    const settings = deps.store.getProjectSettings(projectId)
    if (!project && !settings) throw new HttpError(404, `Project ${projectId} not found`)
    if (!settings?.billing_enabled) {
      throw new HttpError(400, `Billing is not enabled for ${project?.name ?? projectId}`)
    }
    return {
      id: project?.id ?? projectId,
      name: project?.name ?? projectId,
      rootPath: project?.root_path ?? null,
      settings,
    }
  }

  async function automaticReview<T>(project: string, run: () => Promise<T>) {
    if (deps.standby || !automaticBillingAvailable()) return
    try {
      return await withAutomaticBilling(project, run)
    } catch (error) {
      if (!(error instanceof AutomaticBillingPaused)) throw error
    }
  }

  const inReview = new Map<
    string,
    { automatic: boolean; summary: boolean; run: ReturnType<typeof reviewMonthlyWork> }
  >()
  function checkCycle(
    project: ReturnType<typeof requireBillingProject>,
    owner: string,
    range: ReturnType<typeof billingCycle>,
    plan: NonNullable<ReturnType<typeof agreement>>,
    materializedAfter: number,
    summary = true,
  ): ReturnType<typeof reviewMonthlyWork> {
    const key = project.id + ':' + range.from
    const active = inReview.get(key)
    const automatic = inAutomaticBilling()
    if (active) {
      if ((automatic || !active.automatic) && (!summary || active.summary)) return active.run
      // An explicit request can finish work that an automatic run deferred.
      return active.run
        .catch(() => undefined)
        .then(() => checkCycle(project, owner, range, plan, materializedAfter, summary))
    }
    const rules = publicTextPolicy(deps.registry, deps.store, project.id)
    const readWork = () => {
      const locked = invoiceEntryIds(project.id, project.name)
      const rows = deps.store
        .listTimeEntries({
          projectId: project.id,
          from: range.fromIso,
          to: range.toIso,
          billableOnly: true,
        })
        .filter(
          (e) =>
            e.started_at >= range.fromIso &&
            !locked.has(e.id) &&
            cycleEntry(e, owner, plan) &&
            (!e.source_ref?.startsWith('clock:') || Date.parse(e.ended_at) < materializedAfter - 1),
        )
      const reviews = draftReviews(
        deps.store,
        project,
        rows,
        rules,
        preferences(deps.store, project.id),
        !deps.standby,
      )
      return { rows, reviews }
    }
    const run = reviewMonthlyWork(
      deps.store,
      project,
      readWork,
      rules,
      range.from,
      deps.draftWork,
      deps.draftWork,
      summary,
    )
      .then(async (result) => {
        if (summary && !deps.draftWork && deps.store.billingEnabled(project.id)) {
          const { rows, reviews } = readWork()
          const checked = monthlyReview(deps.store, rows, reviews, rules, range.from)
          const { work, status } = checked
          if (!status.flaggedMinutes && !status.pendingMinutes) {
            if (plan.mode === 'replenishing') {
              const summary = prepaidWorkSummary(
                deps.store,
                project.id,
                range,
                invoiceTime(rows, status.reconciled),
                checked,
                rules,
              )
              await reviewPrepaidSummary(deps.store, project, summary, rules)
            } else await reviewNarrative(deps.store, project, range.from, work, reviews)
          }
        }
        return result
      })
      .finally(() => inReview.delete(key))
    inReview.set(key, { automatic, summary, run })
    return run
  }

  const buildPeopleList = (
    projectId: string,
    entries: readonly TimeEntryRow[],
    watermarks: Record<string, SyncedWatermark>,
    currentUser: { email: string; name: string },
    collabUser: boolean,
  ): PersonInfo[] => {
    const byEmail = new Map<string, PersonInfo>()
    const usersDir = deps.users?.()
    if (usersDir) {
      for (const u of usersDir.list()) {
        const hasProject =
          u.role === 'owner' ||
          u.permissions?.projects === 'all' ||
          (Array.isArray(u.permissions?.projects) &&
            u.permissions.projects.some((p) => p.toLowerCase() === projectId))
        if (!hasProject) continue
        const email = u.email.trim().toLowerCase()
        const wm = findWatermarkForUser(watermarks, email)
        byEmail.set(email, {
          email,
          name: u.name,
          role: u.role,
          watermark: wm?.synced_at ?? null,
        })
      }
    }
    if (!byEmail.has(currentUser.email)) {
      const wm = findWatermarkForUser(watermarks, currentUser.email)
      byEmail.set(currentUser.email, {
        email: currentUser.email,
        name: currentUser.name,
        role: collabUser ? 'collaborator' : 'owner',
        watermark: wm?.synced_at ?? null,
      })
    }
    for (const entry of entries) {
      const email = entry.user_email.trim().toLowerCase()
      if (!byEmail.has(email)) {
        const wm = findWatermarkForUser(watermarks, email)
        byEmail.set(email, {
          email,
          name: entry.user_name || email,
          role: 'collaborator',
          watermark: wm?.synced_at ?? null,
        })
      }
    }
    const list = [...byEmail.values()].sort(
      (a, b) =>
        (a.role === 'owner' ? -1 : 1) - (b.role === 'owner' ? -1 : 1) ||
        a.name.localeCompare(b.name),
    )
    return collabUser ? list.filter((p) => p.email === currentUser.email) : list
  }

  const sessionizeProjectRange = (
    projectId: string,
    settings: ProjectSettings,
    fromMs: number,
    toMs: number,
    usersByEmail: ReadonlyMap<string, string>,
  ): {
    blocksByRef: Map<string, WorkBlock>
    changedEntries: TimeEntryRow[]
    supersededEntries: TimeEntryRow[]
  } => {
    const idleMin = settings.billing_idle_min || DEFAULT_BILLING_IDLE_MIN
    const roundMin = settings.billing_round_min || DEFAULT_BILLING_ROUND_MIN
    // Expand raw activity query backward/forward to actual inactivity boundaries so
    // continuous sessions crossing the window edge never truncate into duplicate blocks.
    const rawRows = deps.store.listContiguousTimeActivity({
      projectId,
      fromMs,
      toMs,
      idleGapMs: idleMin * 60_000,
    })
    const events: ActivityEvent[] = rawRows.map((row) => ({
      id: row.id,
      project_id: row.project_id,
      user_email: row.user_email,
      kind: row.kind as ActivityEventKind,
      at: row.at,
      session_id: row.session_id,
      ref: row.ref,
    }))
    const plan = agreement(deps.store, projectId)
    const blocks = plan
      ? activeBlocks(
          [
            '',
            ...[...deps.store.allProjectSettings()]
              .filter(([, billing]) => billing.billing_enabled)
              .map(([id]) => id),
          ].flatMap((id) =>
            deps.store.listTimeActivity({
              projectId: id,
              fromMs: Math.max(plan.trackingFrom, midnight(ownerDay(fromMs))),
              toMs: Math.min(now(), toMs + DAY_MS),
            }),
          ),
          projectId,
          now(),
          idleMin,
          roundMin,
        )
      : sessionizeActivity(events, { idleMin, roundMin })
    const blocksByRef = new Map<string, WorkBlock>()
    // Preserve earlier records verbatim, including adjustments and locked invoices.
    if (plan)
      for (const b of sessionizeActivity(
        events.filter((e) => Number(e.at) < plan.trackingFrom),
        { idleMin, roundMin },
      ))
        blocksByRef.set(b.key, b)
    const changedEntries: TimeEntryRow[] = []
    const supersededEntries: TimeEntryRow[] = []
    for (const block of blocks) {
      blocksByRef.set(block.key, block)
      const blockStartMs = Date.parse(block.started_at)
      const blockEndMs = Date.parse(block.ended_at)
      if (!Number.isNaN(blockStartMs) && !Number.isNaN(blockEndMs)) {
        if (blockEndMs < fromMs || blockStartMs > toMs) continue
      }
      const res = deps.store.upsertAutoTimeEntryWithStatus({
        projectId: block.project_id,
        userEmail: block.user_email,
        userName: usersByEmail.get(block.user_email) ?? block.user_email,
        startedAt: block.started_at,
        endedAt: block.ended_at,
        rawMinutes: block.raw_minutes,
        billableMinutes: block.billable_minutes,
        sourceRef: block.key,
        reallocate: 'reallocate' in block && block.reallocate === true,
      })
      if (res.changed && !res.tombstoned) {
        changedEntries.push(res.entry)
      }
      for (const stale of res.superseded) {
        supersededEntries.push(stale)
      }
    }
    return { blocksByRef, changedEntries, supersededEntries }
  }

  const materializeProjectRange = async (
    project: { id: string; rootPath: string | null; settings: ProjectSettings },
    fromIso: string,
    toIso: string,
    fromMs: number,
    toMs: number,
    usersByEmail: ReadonlyMap<string, string>,
  ): Promise<Map<string, WorkBlock>> => {
    const idleMin = project.settings.billing_idle_min || DEFAULT_BILLING_IDLE_MIN
    const commits = await readProjectCommits(project.id, project.rootPath, fromIso, toIso, idleMin)
    for (const commit of commits) deps.store.recordTimeActivity(commit)
    const { blocksByRef, changedEntries, supersededEntries } = sessionizeProjectRange(
      project.id,
      project.settings,
      fromMs,
      toMs,
      usersByEmail,
    )
    for (const entry of changedEntries) {
      await mirrorEntryToStateRepo(entry)
    }
    for (const stale of supersededEntries) {
      await mirrorEntryToStateRepo(stale, { deleted: true })
    }
    return blocksByRef
  }

  // A contributor can read and edit their own row. An owner's notes on
  // someone else's work belong only to the private owner hubs.
  const noteKey = (entry: TimeEntryRow) => 'note:' + entry.project_id + ':' + entry.id
  // Whole time rows have a single sync clock. A note on a stale hub must not
  // republish older approvals or adjustments, even on the private owner link.
  const authorNoteKey = (entry: TimeEntryRow) =>
    'entry-note:' + entry.project_id + ':' + entry.user_email + ':' + entry.id
  const visibleEntry = (
    entry: TimeEntryRow,
    collab: boolean,
    email: string,
    reads: Pick<WebStore, 'ownerBilling'> = deps.store,
  ) => {
    const own = entry.user_email.toLowerCase() === email
    if (!collab && own && usesWorkNote(reads, entry))
      return { ...entry, use_note_for_review: true as const }
    const ownerNote = !collab && !own ? reads.ownerBilling(noteKey(entry)) : null
    const saved = ownerNote ?? reads.ownerBilling(authorNoteKey(entry))
    return saved === null ? entry : { ...entry, note: JSON.parse(saved) as string }
  }

  const formatEntry = (
    entry: TimeEntryRow,
    rates: Record<string, number>,
    blocksByRef: ReadonlyMap<string, WorkBlock>,
    fallbackDefaultCents?: number,
  ): TimeEntryView => {
    const mins = effectiveMinutes(entry)
    const rateCents = resolveRateCents(rates, entry.user_email, fallbackDefaultCents)
    const amountCents = entry.billable ? Math.round((mins * rateCents) / 60) : 0
    const sources = entry.source_ref ? (blocksByRef.get(entry.source_ref)?.sources ?? []) : []
    return {
      ...entry,
      work_range: workRange(entry),
      effective_minutes: mins,
      sources,
      rate_cents: rateCents,
      amount_cents: amountCents,
    }
  }

  const ensurePrivateInvoices = (projectId?: string) => {
    if (
      deps.collabStateSync?.configured &&
      deps.collabStateSync
        .readInvoices(projectId)
        .some(
          (invoice) =>
            invoice.owner_invoice_sync_required === true && !deps.store.getInvoice(invoice.id),
        )
    )
      throw new HttpError(409, 'Owner billing is still syncing. Wait for the private invoice.')
  }

  const listAllProjectInvoices = (projectId?: string, projectName?: string): InvoiceSnapshot[] => {
    const byId = new Map<string, InvoiceSnapshot>()
    for (const row of deps.store.listInvoices(projectId)) {
      byId.set(row.id, parseInvoiceRow(row, projectName ?? row.project_id, deps.hostName))
    }
    if (deps.collabStateSync?.configured) {
      for (const remote of deps.collabStateSync.readInvoices(projectId)) {
        if (byId.has(remote.id)) continue
        const parsed = parseSyncedInvoice(remote, projectName ?? remote.project_id, deps.hostName)
        if (parsed) byId.set(parsed.id, parsed)
      }
    }
    return [...byId.values()].sort((a, b) => b.issued_at.localeCompare(a.issued_at))
  }

  /**
   * Reconcile ALL immutable invoice snapshots (local DB + mirrored `aico-collab-state`)
   * so any `entry_id` or `expense_id` referenced in an immutable invoice snapshot is
   * permanently locked as `invoiced` and can never be edited, deleted, or re-billed.
   */
  const reconcileProjectInvoiceLocks = (
    projectId: string,
    projectName?: string,
  ): {
    invoices: InvoiceSnapshot[]
    invoicedEntryIds: Map<string, string>
    invoicedExpenseIds: Map<string, string>
  } => {
    const invoices = listAllProjectInvoices(projectId, projectName ?? projectId)
    const invoicedEntryIds = new Map<string, string>()
    const invoicedExpenseIds = new Map<string, string>()

    for (const inv of invoices) {
      for (const line of inv.line_items ?? []) {
        if (typeof line.entry_id === 'string' && line.entry_id.trim()) {
          const entryId = line.entry_id.trim()
          if (!invoicedEntryIds.has(entryId)) invoicedEntryIds.set(entryId, inv.id)
          deps.store.lockTimeEntryFromInvoice(entryId, inv.id, inv.issued_at)
        }
      }
      for (const exp of inv.expense_lines ?? []) {
        if (typeof exp.expense_id === 'string' && exp.expense_id.trim()) {
          const expenseId = exp.expense_id.trim()
          if (!invoicedExpenseIds.has(expenseId)) invoicedExpenseIds.set(expenseId, inv.id)
          deps.store.lockProjectExpenseFromInvoice(expenseId, inv.id, inv.issued_at)
        }
      }
    }

    return { invoices, invoicedEntryIds, invoicedExpenseIds }
  }

  const findPriorCarryoverMinutes = (
    projectId: string,
    projectName: string,
    beforeIso: string,
    rolloverEnabled: boolean,
  ): number => {
    if (!rolloverEnabled) return 0
    const beforeMs = Date.parse(beforeIso)
    if (Number.isNaN(beforeMs)) return 0
    const prior = listAllProjectInvoices(projectId, projectName)
      .filter((inv) => {
        const endMs = Date.parse(inv.range_end)
        return (
          !Number.isNaN(endMs) &&
          endMs < beforeMs &&
          inv.retainer_summary !== null &&
          inv.retainer_summary.includes_hours === true
        )
      })
      .sort(
        (a, b) => b.range_end.localeCompare(a.range_end) || b.issued_at.localeCompare(a.issued_at),
      )[0]
    if (!prior?.retainer_summary?.includes_hours || !prior.retainer_summary.rollover) return 0
    return Math.max(0, Math.round(prior.retainer_summary.remaining_minutes))
  }

  // Issued cycles are frozen. A logged entry left off that bill (including
  // a change covered by another line) must not start consuming hours again.
  const frozenMinutes = (project: { id: string; name: string }, entries: TimeEntryRow[]) => {
    const frozen = new Map<string, number>()
    for (const invoice of listAllProjectInvoices(project.id, project.name)) {
      if (!invoice.presentation?.cycle) continue
      const minutes = new Map(invoice.line_items.map((line) => [line.entry_id, line.minutes]))
      for (const e of entries) {
        if (e.started_at >= invoice.range_start && e.started_at <= invoice.range_end)
          frozen.set(e.id, minutes.get(e.id) ?? 0)
      }
    }
    return frozen
  }

  // Use the same scope and owner decisions as the invoice preview, including
  // months the owner never closed. No agent or time capture is run here.
  const prepaidWork = (
    project: ReturnType<typeof requireBillingProject>,
    plan: NonNullable<ReturnType<typeof agreement>>,
    from: string,
    to: string,
    period: string,
  ) => {
    const rows = deps.store
      .listTimeEntries({ projectId: project.id, from, to, billableOnly: true })
      .filter(
        (e) =>
          e.started_at >= from &&
          e.started_at <= to &&
          !e.invoice_id &&
          e.status !== 'invoiced' &&
          cycleEntry(e, plan.owner ?? plan.priorAuthor, plan),
      )
    if (!rows.length) return []
    const rules = publicTextPolicy(deps.registry, deps.store, project.id)
    const reviews = draftReviews(
      deps.store,
      project,
      rows,
      rules,
      preferences(deps.store, project.id),
    )
    const { status } = monthlyReview(deps.store, rows, reviews, rules, period)
    const eligible = rows.filter((e) => reviews.get(e.id)?.view.state !== 'excluded')
    return invoiceTime(eligible, status.reconciled).map((e) => ({
      started_at: e.started_at,
      ended_at: e.ended_at,
      work_range: workRange(e),
      minutes: effectiveMinutes(e),
    }))
  }

  const giftKey = (project: string, from: string) => 'gift:' + project + ':' + from
  const savedGift = (
    project: string,
    from: string,
  ): { minutes: number; label: string } | undefined =>
    JSON.parse(deps.store.ownerBilling(giftKey(project, from)) ?? 'null') ?? undefined
  const prepaidInput = (
    project: ReturnType<typeof requireBillingProject>,
    plan: NonNullable<ReturnType<typeof agreement>>,
    cycle: ReturnType<typeof billingCycle>,
    invoices: InvoiceSnapshot[],
  ): NonNullable<BuildInvoiceInput['prepaid']> => {
    // Issued statements freeze the actual deductions, even if the local
    // activity log or review decisions change after closing.
    const closed = invoices
      .filter(
        (i) =>
          i.retainer_summary?.prepaid &&
          i.presentation?.cycle &&
          i.presentation.cycle.to < cycle.from,
      )
      .sort((a, b) => b.range_end.localeCompare(a.range_end))[0]
    const start = closed?.presentation?.cycle?.next ?? plan.first
    const opening = billingCycle(plan, start)
    const overageRateCents = rateFor(project.settings)
    const receipts: { paidAt: number; minutes: number; cents: number; opening?: boolean }[] =
      refreshReceipts(deps.store, project.id).filter(
        (r) => r.paidAt >= opening.fromMs && r.paidAt <= Math.min(now(), cycle.toMs),
      )
    if (!closed && plan.openingPaid && cycle.from >= plan.first) {
      // Work explicitly included from before the first payment uses the
      // opening block. Every subsequent receipt is effective when received.
      receipts.push({
        paidAt: opening.fromMs,
        opening: true,
        minutes:
          plan.openingMinutes ??
          Math.round(
            (includedMinutes(project.settings) * plan.openingPaid) /
              project.settings.billing_retainer_cents,
          ),
        cents: plan.openingPaid,
      })
    }
    let prior = closed?.retainer_summary?.prepaid
    const forPeriod = (p: typeof cycle) => ({
      prior,
      receipts: receipts.filter((r) => r.paidAt >= p.fromMs && r.paidAt <= p.toMs),
      overageRateCents,
      gift: savedGift(project.id, p.from),
    })
    // Apply gifts to work in their own period even before the previous
    // statement is issued. Only the paid balance carries forward.
    for (let p = opening; p.fromMs < cycle.fromMs; p = billingCycle(plan, p.next)) {
      prior = computePrepaidRetainer(
        forPeriod(p),
        prepaidWork(project, plan, p.fromIso, p.toIso, p.from),
      ).prepaid
    }
    return forPeriod(cycle)
  }

  const computeMonthlyRetainerBurn = (
    project: ReturnType<typeof requireBillingProject>,
    monthRaw: string,
  ) => {
    const retainerCents = project.settings.billing_retainer_cents
    if (retainerCents <= 0) return null
    const bounds = monthBoundsUtc(monthRaw)
    const rate = projectEffectiveRate(project.settings)
    const plan = agreement(deps.store, project.id)
    if (plan?.mode === 'replenishing') {
      const day = monthRaw.length === 7 ? bounds.toDate : monthRaw.slice(0, 10)
      const cycle = billingCycle(plan, day)
      const invoices = listAllProjectInvoices(project.id, project.name)
      const frozen = invoices.find(
        (i) => i.presentation?.cycle?.from === cycle.from,
      )?.retainer_summary
      const burn =
        frozen ??
        computePrepaidRetainer(
          prepaidInput(project, plan, cycle, invoices),
          prepaidWork(project, plan, cycle.fromIso, cycle.toIso, cycle.from),
        )
      return {
        ...burn,
        month: cycle.from.slice(0, 7),
        period_start: cycle.workFrom,
        period_end: cycle.to,
        retainer_cents: 0,
        retainer_label: burn.label,
        base_rate_cents: rate.base_rate_cents,
        effective_rate_cents: rate.effective_rate_cents,
      }
    }
    const entries = deps.store.listTimeEntries({
      projectId: project.id,
      from: bounds.fromIso,
      to: bounds.toIso,
      billableOnly: true,
    })
    const prefs = preferences(deps.store, project.id)
    const rules = publicTextPolicy(deps.registry, deps.store, project.id)
    const owner = plan?.owner
    const scoped = plan && owner ? entries.filter((e) => cycleEntry(e, owner, plan)) : entries
    const frozen = plan ? frozenMinutes(project, scoped) : new Map<string, number>()
    const reviews = plan
      ? draftReviews(deps.store, { ...project, rootPath: null }, scoped, rules, prefs)
      : null
    const choices = reviews
      ? monthlyReview(deps.store, scoped, reviews, rules, bounds.fromDate).status.reconciled
      : []
    const billableMinutes = invoiceTime(scoped, choices).reduce((sum, entry) => {
      if (entry.started_at < bounds.fromIso || entry.started_at > bounds.toIso) return sum
      if (frozen.has(entry.id)) return sum + frozen.get(entry.id)!
      if (entry.status !== 'invoiced') {
        const review = reviews?.get(entry.id) ?? reviewFor(deps.store, entry, rules, prefs)
        if ((!plan && review.mixed) || review.view.state === 'excluded') return sum
      }
      return sum + effectiveMinutes(entry)
    }, 0)
    if (!project.settings.billing_retainer_includes_hours) {
      return {
        month: bounds.month,
        period_start: bounds.fromDate,
        period_end: bounds.toDate,
        retainer_cents: retainerCents,
        retainer_label: project.settings.billing_retainer_label || DEFAULT_RETAINER_LABEL,
        includes_hours: false,
        rollover: false,
        base_rate_cents: rate.base_rate_cents,
        effective_rate_cents: rate.effective_rate_cents,
        included_minutes: 0,
        carryover_minutes: 0,
        available_minutes: 0,
        used_minutes: billableMinutes,
        remaining_minutes: 0,
        expired_minutes: 0,
        overage_minutes: 0,
        overage_rate_cents: 0,
        overage_cents: 0,
      }
    }
    const priorCarryoverMinutes = findPriorCarryoverMinutes(
      project.id,
      project.name,
      bounds.fromIso,
      project.settings.billing_retainer_rollover,
    )
    const period = computeRetainerPeriod({
      retainerCents,
      retainerHours: project.settings.billing_retainer_hours,
      effectiveRateCents: rate.effective_rate_cents,
      overageRateCents: project.settings.billing_overage_rate_cents,
      retainerRollover: project.settings.billing_retainer_rollover,
      priorCarryoverMinutes,
      billableMinutes,
    })
    return {
      month: bounds.month,
      period_start: bounds.fromDate,
      period_end: bounds.toDate,
      retainer_cents: retainerCents,
      retainer_label: project.settings.billing_retainer_label || DEFAULT_RETAINER_LABEL,
      includes_hours: true,
      rollover: project.settings.billing_retainer_rollover,
      base_rate_cents: rate.base_rate_cents,
      effective_rate_cents: rate.effective_rate_cents,
      included_minutes: period.includedMinutes,
      carryover_minutes: period.carryoverMinutes,
      available_minutes: period.availableMinutes,
      used_minutes: period.usedMinutes,
      remaining_minutes: period.remainingMinutes,
      expired_minutes: period.expiredMinutes,
      overage_minutes: period.overageMinutes,
      overage_rate_cents: period.overageRateCents,
      overage_cents: period.overageCents,
    }
  }

  const readAgentHoursForProject = async (
    projectId: string,
    fromMs: number,
    toMs: number,
    humanEntries: readonly TimeEntryRow[],
    roundMin: number,
    user: RequestUser | undefined,
  ): Promise<{ items: AgentDaySummary[]; incomplete: boolean }> => {
    if (!deps.tether) return { items: [], incomplete: true }
    const collab = isCollaborator(user)
    const hubOwnerEmail = !collab
      ? (deps
          .users?.()
          .list()
          .find((u) => u.role === 'owner')
          ?.email?.trim()
          .toLowerCase() ?? currentUserIdentity(user, deps.users?.()).email)
      : null
    try {
      const page = await deps.tether.history({ project: projectId, limit: policy.historyLimit })
      const owners = deps.store.sessionOwners()
      const transcripts: AgentTranscript[] = []
      for (const item of page.items) {
        if (item.project !== projectId || isTestRun(item)) continue
        if (typeof item.startedAt !== 'number' || typeof item.endedAt !== 'number') continue
        if (item.endedAt < fromMs || item.startedAt > toMs) continue
        const sessionOwner = owners.get(item.sessionId ?? item.id)
        const positiveOwnerEmail = sessionOwner?.email?.trim().toLowerCase() || null
        if (collab) {
          // Unattributed / historical sessions are strictly owner-only; collaborators see ONLY
          // sessions positively owned by them and visible under their permissions.
          if (!positiveOwnerEmail) continue
          if (!isOwnSession(user, positiveOwnerEmail)) continue
          if (!canViewSession(user, projectId, positiveOwnerEmail)) continue
        }
        const attributedEmail = positiveOwnerEmail ?? hubOwnerEmail
        if (!attributedEmail) continue
        transcripts.push({
          id: item.id,
          project_id: projectId,
          user_email: attributedEmail,
          started_at: Math.max(item.startedAt, fromMs),
          ended_at: Math.min(item.endedAt, toMs),
          tool: item.tool,
          title: item.title ?? null,
        })
      }
      const humanBlocks = humanEntries
        .filter((e) => e.source !== 'agent')
        .map((e) => ({
          project_id: e.project_id,
          user_email: e.user_email,
          started_at: e.started_at,
          ended_at: e.ended_at,
        }))
      return {
        items: summarizeAgentHours(transcripts, { humanBlocks, roundMin }),
        incomplete: page.items.length >= policy.historyLimit,
      }
    } catch {
      return { items: [], incomplete: true }
    }
  }

  const gatherInvoiceWatermarks = (
    projectId: string,
    issuerEmail: string,
    selectedPeople: readonly string[] | null,
    entries: readonly TimeEntryRow[],
    expenses: readonly ProjectExpenseRow[] = [],
    includeTimeEntries = true,
  ): PeerWatermark[] => {
    const synced = deps.collabStateSync ? deps.collabStateSync.readWatermarks() : {}
    const usersDir = deps.users?.()
    const requiredByEmail = new Map<string, { email: string; name: string | null }>()

    if (includeTimeEntries && usersDir) {
      for (const u of usersDir.list()) {
        if (u.role === 'owner') continue
        const hasProject =
          u.permissions?.projects === 'all' ||
          (Array.isArray(u.permissions?.projects) &&
            u.permissions.projects.some((p) => p.toLowerCase() === projectId))
        if (!hasProject) continue
        const email = u.email.trim().toLowerCase()
        if (selectedPeople && !selectedPeople.includes(email)) continue
        requiredByEmail.set(email, { email, name: u.name })
      }
    }

    for (const entry of entries) {
      const email = entry.user_email.trim().toLowerCase()
      if (!email || email === issuerEmail) continue
      if (!requiredByEmail.has(email)) {
        requiredByEmail.set(email, { email, name: entry.user_name || null })
      }
    }

    for (const expense of expenses) {
      const email = expense.user_email.trim().toLowerCase()
      if (!email || email === issuerEmail) continue
      if (!requiredByEmail.has(email)) {
        requiredByEmail.set(email, { email, name: expense.user_name || null })
      }
    }

    const peers: PeerWatermark[] = []
    for (const { email, name } of requiredByEmail.values()) {
      const wm = findWatermarkForUser(synced, email)
      peers.push({
        id: wm?.person_id ?? personIdForEmail(email),
        email,
        name,
        synced_at: wm?.synced_at ?? null,
      })
    }
    return peers
  }

  // -- Routes -----------------------------------------------------------------

  /** Today's billable blocks across accessible billing-enabled projects (HistoryToday overlay). */
  router.on(
    'GET',
    '/api/time/today',
    (ctx) => {
      const nowMs = now()
      const d = new Date(nowMs)
      const dayStartMs = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate())
      const dayEndMs = dayStartMs + DAY_MS - 1
      const fromIso = new Date(dayStartMs).toISOString()
      const toIso = new Date(dayEndMs).toISOString()
      const collab = isCollaborator(ctx.user)
      const me = currentUserIdentity(ctx.user, deps.users?.())
      const usersByEmail = new Map<string, string>()
      for (const u of deps.users?.().list() ?? []) {
        usersByEmail.set(u.email.trim().toLowerCase(), u.name)
      }
      usersByEmail.set(me.email, me.name)

      const items: {
        work_range?: ReturnType<typeof workRange>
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
      }[] = []

      for (const [projectId, settings] of deps.store.allProjectSettings()) {
        if (!settings.billing_enabled) continue
        if (!canAccessProject(ctx.user, projectId)) continue
        const { changedEntries, supersededEntries } = sessionizeProjectRange(
          projectId,
          settings,
          dayStartMs,
          dayEndMs,
          usersByEmail,
        )
        for (const entry of changedEntries) void mirrorEntryToStateRepo(entry)
        for (const stale of supersededEntries) void mirrorEntryToStateRepo(stale, { deleted: true })
        const projectName = deps.registry.get(projectId)?.name ?? projectId
        const entries = deps.store.listTimeEntries({
          projectId,
          ...(collab ? { userEmail: me.email } : {}),
          from: fromIso,
          to: toIso,
          billableOnly: true,
        })
        for (const entry of entries) {
          const mins = effectiveMinutes(entry)
          if (mins <= 0) continue
          items.push({
            id: entry.id,
            project_id: projectId,
            project_name: projectName,
            work_range: workRange(entry),
            user_email: entry.user_email,
            user_name: entry.user_name || usersByEmail.get(entry.user_email) || entry.user_email,
            started_at: entry.started_at,
            ended_at: entry.ended_at,
            effective_minutes: mins,
            status: entry.status,
            source: entry.source,
            note: visibleEntry(entry, collab, me.email).note,
          })
        }
      }

      items.sort((a, b) => a.started_at.localeCompare(b.started_at))
      const totalMinutes = items.reduce((sum, item) => sum + item.effective_minutes, 0)
      return {
        day_start: dayStartMs,
        day_end: dayEndMs,
        total_minutes: totalMinutes,
        items,
      }
    },
    { collaborator: true },
  )

  function bounded(body: Record<string, unknown>, key: string, max: number) {
    const n = optionalInt(body, key) ?? 0
    if (n < 0 || n > max) throw new HttpError(422, 'Check the amount or hours.')
    return n
  }
  const rateFor = (settings: ProjectSettings) =>
    settings.billing_overage_rate_cents ?? projectEffectiveRate(settings).effective_rate_cents
  const includedMinutes = (settings: ProjectSettings) =>
    computeRetainerPeriod({
      retainerCents: settings.billing_retainer_cents,
      retainerHours: settings.billing_retainer_hours,
      effectiveRateCents: projectEffectiveRate(settings).effective_rate_cents,
      billableMinutes: 0,
    }).includedMinutes
  const approvers = (project: string) => {
    const users = deps.users?.()
    if (!users || !deps.publicHost) return []
    return users
      .list()
      .filter((u) => {
        const resolved = users.resolve({ viaCloudflare: true, email: u.email })
        return (
          resolved.ok &&
          resolved.user.role === 'collaborator' &&
          canAccessProject(resolved.user, project)
        )
      })
      .map(({ name, email }) => ({ name, email }))
  }
  const mailState = (project: string) => {
    const destination = delivery(deps.store, project)
    const sender = deps.mail?.sender() ?? null
    const connected = !!sender && sender === destination.sender
    return {
      sender,
      recipient: destination.to,
      approver: destination.approver,
      approvers: approvers(project),
      enabled: connected && destination.enabled,
      overage: { ...destination.overage, enabled: connected && destination.overage.enabled },
      log: deps.store.listOwnerBilling('sent').flatMap((r) => {
        const item = JSON.parse(r.data)
        return item.project === project ? [item] : []
      }),
    }
  }
  router.on(
    'POST',
    '/api/time/projects/:projectId/delivery',
    async (ctx) => {
      const project = requireBillingProject(ctx.user, ctx.params.projectId)
      const body = objectBody(await ctx.body())
      const plan = agreement(deps.store, project.id)
      const settings = deliverySettings(
        body,
        deps.mail?.sender() ?? null,
        includedMinutes(project.settings),
        plan ? billingCycle(plan, ownerDay(now())).next : undefined,
        approvers(project.id).map((p) => p.email),
      )
      if (settings.overage.enabled && rateFor(project.settings) <= 0)
        throw new HttpError(422, 'Set an hourly rate before requesting extra time.')
      // Older servers used enabled to send automatically. A draft-only preference
      // must never turn into permission to email clients after a rollback.
      deps.store.saveOwnerBilling('delivery:' + project.id, {
        ...settings,
        overage: { ...settings.overage, prepare: settings.overage.enabled, enabled: false },
      })
      if (plan && deps.asks && deps.schedule)
        void queueDrafts(project.id, currentUserIdentity(ctx.user, deps.users?.()).email).catch(
          () => console.warn('[aico-web] Could not prepare billing drafts for', project.id),
        )
      return mailState(project.id)
    },
    { ownerOnly: true },
  )
  router.on(
    'POST',
    '/api/time/projects/:projectId/attention',
    (ctx) => {
      const project = requireBillingProject(ctx.user, ctx.params.projectId)
      if (agreement(deps.store, project.id))
        deps.recorder?.record({
          projectId: project.id,
          userEmail: ctx.user?.email,
          kind: 'attention',
        })
      return { ok: true }
    },
    { ownerOnly: true },
  )

  router.on(
    'POST',
    '/api/time/projects/:projectId/agreement',
    async (ctx) => {
      const project = requireBillingProject(ctx.user, ctx.params.projectId)
      const body = objectBody(await ctx.body())
      const prior = agreement(deps.store, project.id)
      const mode = body.mode === undefined ? (prior?.mode ?? 'monthly') : body.mode
      if (mode !== 'monthly' && mode !== 'replenishing')
        throw new HttpError(422, 'Choose monthly billing or prepaid refreshes.')
      const changedMode = mode !== (prior?.mode ?? 'monthly')
      if (changedMode && latestRefresh(deps.store, project.id))
        throw new HttpError(
          409,
          'Preserve the existing refresh and payment history for this agreement.',
        )
      const first = requiredString(body, 'first', { pattern: DATE_ONLY_RE })
      midnight(first)
      const includeEarlierWork =
        body.includeEarlierWork === undefined
          ? (prior?.includeEarlierWork ?? false)
          : body.includeEarlierWork
      if (typeof includeEarlierWork !== 'boolean')
        throw new HttpError(422, 'Check the first retainer setting.')
      const includeWorkspace =
        body.includeWorkspace === undefined ? prior?.includeWorkspace : body.includeWorkspace
      if (includeWorkspace !== undefined && typeof includeWorkspace !== 'boolean')
        throw new HttpError(422, 'Check the included workspace setting.')
      const firstWorkDay =
        mode === 'replenishing' && includeEarlierWork
          ? body.firstWorkDay === undefined
            ? prior?.firstWorkDay
            : optionalString(body, 'firstWorkDay', { pattern: DATE_ONLY_RE })
          : undefined
      if (firstWorkDay) {
        midnight(firstWorkDay)
        if (firstWorkDay > first || firstWorkDay.slice(0, 7) !== first.slice(0, 7))
          throw new HttpError(
            422,
            'Choose a start date in the first retainer month, on or before payment.',
          )
      }
      const openingPaid = bounded(body, 'openingPaid', project.settings.billing_retainer_cents)
      const expenseLimit = bounded(body, 'expenseLimit', MAX_EXPENSE_CENTS)
      const dueDays = bounded(body, 'dueDays', 365)
      if (
        !project.settings.billing_retainer_cents ||
        !project.settings.billing_retainer_includes_hours ||
        (mode === 'monthly' && project.settings.billing_retainer_rollover)
      )
        throw new HttpError(422, 'Choose a monthly retainer with included hours and no rollover.')
      if (openingPaid && first > ownerDay(now()))
        throw new HttpError(422, 'Check the payment date.')
      const blockMinutes = includedMinutes(project.settings)
      if (
        mode === 'replenishing' &&
        (!blockMinutes ||
          (openingPaid &&
            openingPaid !== project.settings.billing_retainer_cents &&
            prior?.openingPaid !== openingPaid))
      )
        throw new HttpError(
          422,
          'Use one full opening payment or zero, with a positive number of included hours.',
        )
      const priorAuthor =
        optionalString(body, 'priorAuthor', { max: 200 })?.trim().toLowerCase() ??
        prior?.priorAuthor ??
        ''
      if (
        priorAuthor &&
        !deps.store
          .listTimeEntries({ projectId: project.id })
          .some((e) => e.user_email === priorAuthor && e.source === 'auto')
      )
        throw new HttpError(422, 'Choose an existing project identity.')
      if (
        prior &&
        (changedMode ||
          first !== prior.first ||
          firstWorkDay !== prior.firstWorkDay ||
          includeEarlierWork !== !!prior.includeEarlierWork ||
          openingPaid !== prior.openingPaid ||
          priorAuthor !== prior.priorAuthor) &&
        (listAllProjectInvoices(project.id, project.name).length ||
          latestRefresh(deps.store, project.id))
      )
        throw new HttpError(409, 'Issued invoices already use this billing schedule.')
      const plan = {
        ...(mode === 'replenishing'
          ? {
              mode: 'replenishing' as const,
              ...(includeWorkspace && { includeWorkspace: true }),
              firstWorkDay,
              openingMinutes:
                prior?.openingPaid === openingPaid && prior?.openingMinutes !== undefined
                  ? prior.openingMinutes
                  : Math.round(
                      (blockMinutes * openingPaid) / project.settings.billing_retainer_cents,
                    ),
            }
          : {}),
        first,
        includeEarlierWork,
        openingPaid,
        expenseLimit,
        dueDays,
        priorAuthor,
        owner: currentUserIdentity(ctx.user, deps.users?.()).email,
        // Pick up today's unprocessed inputs without recalculating any saved time.
        trackingFrom:
          prior?.trackingFrom ??
          deps.store
            .listTimeEntries({
              projectId: project.id,
              from: new Date(midnight(ownerDay(now()))).toISOString(),
            })
            .filter((e) => e.source === 'auto')
            .reduce(
              (from, entry) => Math.max(from, Date.parse(entry.ended_at) + 1),
              midnight(ownerDay(now())),
            ),
      }
      deps.store.saveOwnerBilling('agreement:' + project.id, plan)
      if (prior && changedMode)
        await closeDraft(
          project.id,
          billingCycle(prior, ownerDay(now())).from,
          prior.mode === 'replenishing' ? 'refresh' : 'request',
          'withdraw',
        )
      return plan
    },
    { ownerOnly: true },
  )

  router.on(
    'POST',
    '/api/time/projects/:projectId/spending',
    async (ctx) => {
      const project = requireBillingProject(ctx.user, ctx.params.projectId)
      const plan = agreement(deps.store, project.id)
      const body = objectBody(await ctx.body())
      const from = requiredString(body, 'from', { pattern: DATE_ONLY_RE })
      midnight(from)
      if (!plan || from < plan.first || billingCycle(plan, from).from !== from)
        throw new HttpError(422, 'Choose a billing period.')
      if (
        listAllProjectInvoices(project.id, project.name).some(
          (i) => i.presentation?.cycle?.from === from,
        )
      )
        throw new HttpError(409, 'This billing period has already been invoiced.')
      return recordApproval(deps.store, project.id, from, rateFor(project.settings), body, now())
    },
    { ownerOnly: true, maxBodyBytes: 2 * APPROVAL_FILE_BYTES },
  )
  router.on(
    'GET',
    '/api/time/projects/:projectId/spending/:id',
    (ctx) => {
      const project = requireBillingProject(ctx.user, ctx.params.projectId)
      const file = readApprovalFile(deps.store, project.id, ctx.params.id)
      ctx.res.setHeader('Content-Type', 'application/octet-stream')
      ctx.res.setHeader(
        'Content-Disposition',
        "attachment; filename*=UTF-8''" + encodeURIComponent(file.name),
      )
      ctx.res.setHeader('X-Content-Type-Options', 'nosniff')
      ctx.res.setHeader('Cache-Control', 'no-store')
      ctx.res.end(file.data)
      return RAW
    },
    { ownerOnly: true },
  )

  router.on(
    'POST',
    '/api/time/projects/:projectId/outcomes',
    async (ctx) => {
      const body = objectBody(await ctx.body())
      const project = requireBillingProject(ctx.user, ctx.params.projectId)
      const owner = currentUserIdentity(ctx.user, deps.users?.()).email
      if (!deps.recorder || deps.standby)
        throw new HttpError(409, 'Record the outcome on the active hub.')
      return deps.recorder.outcomes.submit(
        project.id,
        owner,
        body,
        publicTextPolicy(deps.registry, deps.store, project.id),
        (at, inserting) => {
          const instant = new Date(at).toISOString()
          const day = ownerDay(at)
          return (
            listAllProjectInvoices(project.id, project.name).some(
              (i) => i.presentation?.cycle && i.range_start <= instant && i.range_end >= instant,
            ) ||
            deps.store
              .listTimeEntries({
                projectId: project.id,
                userEmail: owner,
                from: instant,
                to: inserting ? undefined : instant,
              })
              .some(
                (e) =>
                  (e.started_at <= instant ||
                    (e.source_ref?.startsWith('clock:') && ownerDay(e.started_at) === day)) &&
                  (!!e.invoice_id ||
                    e.status !== 'draft' ||
                    !e.billable ||
                    (inserting &&
                      (!!e.adjustment_min ||
                        !!deps.store.ownerBilling('time-resolution:' + project.id + ':' + e.id)))),
              )
          )
        },
      )
    },
    { ownerOnly: true },
  )

  /** Project Time tab view: week entries, unattended agent hours, people, and watermarks. */
  router.on(
    'GET',
    '/api/time/projects/:projectId',
    async (ctx) => {
      const project = requireBillingProject(ctx.user, ctx.params.projectId)
      const collab = isCollaborator(ctx.user)
      const me = currentUserIdentity(ctx.user, deps.users?.())
      const plan = !collab ? agreement(deps.store, project.id) : null
      const cycle =
        plan && ctx.query.has('cycle')
          ? billingCycle(plan, ownerDay(now()), Number(ctx.query.get('cycle')))
          : null
      const { fromIso, toIso, fromMs, toMs } =
        cycle ?? normalizeDateRange(ctx.query.get('from'), ctx.query.get('to'), now())
      const roundMin = project.settings.billing_round_min || DEFAULT_BILLING_ROUND_MIN
      const idleMin = project.settings.billing_idle_min || DEFAULT_BILLING_IDLE_MIN

      const usersByEmail = new Map<string, string>()
      for (const u of deps.users?.().list() ?? []) {
        usersByEmail.set(u.email.trim().toLowerCase(), u.name)
      }
      usersByEmail.set(me.email, me.name)

      const shouldRefresh = ctx.query.get('refresh') !== '0'
      let blocksByRef = new Map<string, WorkBlock>()
      if (shouldRefresh) {
        if (!collab && !plan)
          await journal(project.id, me.email).catch(() =>
            console.warn('[aico-web] Incomplete billing work journal for', project.id),
          )
        blocksByRef = await materializeProjectRange(
          project,
          fromIso,
          toIso,
          fromMs,
          toMs,
          usersByEmail,
        )
        ingestStateRepoEntries(project.id, roundMin)
        ingestStateRepoExpenses(project.id)
        reconcileProjectInvoiceLocks(project.id, project.name)
      }

      const requestedPerson = ctx.query.get('person')?.trim().toLowerCase() || null
      const effectivePerson = collab ? me.email : requestedPerson

      const allInRange = deps.store
        .listTimeEntries({
          projectId: project.id,
          from: fromIso,
          to: toIso,
        })
        .filter((entry) => !cycle || entry.started_at >= fromIso)
      const visibleEntries = effectivePerson
        ? allInRange.filter((e) => e.user_email.toLowerCase() === effectivePerson)
        : allInRange

      const visibleExpenses = deps.store.listProjectExpenses({
        projectId: project.id,
        ...(effectivePerson ? { userEmail: effectivePerson } : {}),
        ...(plan?.mode === 'replenishing' && cycle && !effectivePerson
          ? { userEmail: me.email }
          : {}),
        from:
          cycle && plan?.mode === 'replenishing'
            ? cycle.workFrom
            : (cycle?.from ?? fromIso.slice(0, 10)),
        to: cycle?.to ?? toIso.slice(0, 10),
      })

      const effectiveRate = projectEffectiveRate(project.settings)

      const visibleRates: Record<string, number> = collab
        ? {
            ...(project.settings.billing_rates[me.email] !== undefined
              ? { [me.email]: project.settings.billing_rates[me.email] }
              : {}),
            ...(project.settings.billing_rates.default !== undefined
              ? { default: project.settings.billing_rates.default }
              : effectiveRate.effective_rate_cents > 0
                ? { default: effectiveRate.effective_rate_cents / 100 }
                : {}),
          }
        : project.settings.billing_rates

      const prefs = preferences(deps.store, project.id)
      const rules = collab ? null : publicTextPolicy(deps.registry, deps.store, project.id)
      const automatic = !!rules && !deps.standby && automaticBillingAvailable()
      const reviews = rules
        ? draftReviews(deps.store, project, cycle ? allInRange : visibleEntries, rules, prefs)
        : null
      // A hidden legacy review panel must not launch a second review for an agreement.
      if ((!automatic || plan) && reviews)
        for (const { view } of reviews.values()) view.autoEligible = false
      let allocations: Adjustment[] = []
      const frozen = plan && cycle ? frozenMinutes(project, allInRange) : new Map<string, number>()
      if (plan && cycle && rules && reviews) {
        const { status } = monthlyReview(
          deps.store,
          allInRange.filter((e) => !frozen.has(e.id) && cycleEntry(e, me.email, plan)),
          reviews,
          rules,
          cycle.from,
        )
        allocations = status.reconciled
      }
      const notes = deps.store.billingReads(
        visibleEntries.flatMap((entry) => {
          const own = entry.user_email.toLowerCase() === me.email
          return [
            authorNoteKey(entry),
            ...(!collab && !own ? [noteKey(entry)] : []),
            ...(!collab && own && entry.source === 'manual' ? [manualWorkKey(entry)] : []),
          ]
        }),
      )
      const formattedEntries = visibleEntries.map((entry) => ({
        ...formatEntry(
          visibleEntry(entry, collab, me.email, notes),
          project.settings.billing_rates,
          blocksByRef,
          effectiveRate.effective_rate_cents,
        ),
        ...(reviews?.has(entry.id) ? { review: reviews.get(entry.id)?.view } : {}),
        ...(cycle && !workRange(entry)
          ? {
              sessions: [
                ...(reviews?.get(entry.id)?.sessions ??
                  new Set(
                    deps.store
                      .listTimeActivity({
                        projectId: project.id,
                        userEmail: entry.user_email,
                        fromMs: Date.parse(entry.started_at),
                        toMs: Date.parse(entry.ended_at),
                      })
                      .flatMap((e) => (e.session_id ? [e.session_id] : [])),
                  )),
              ],
            }
          : {}),
      }))

      const { items: rawAgentHours, incomplete: agentIncomplete } = await readAgentHoursForProject(
        project.id,
        fromMs,
        toMs,
        allInRange,
        roundMin,
        ctx.user,
      )
      const filteredAgentHours = effectivePerson
        ? rawAgentHours.filter((a) => a.user_email.toLowerCase() === effectivePerson)
        : rawAgentHours
      const burns = new Map<string, ReturnType<typeof computeMonthlyRetainerBurn>>()
      const agentHours = filteredAgentHours.map((summary) => {
        const ref = `agent:${summary.day}`
        const existing = allInRange.find(
          (e) =>
            e.source === 'agent' &&
            e.user_email.toLowerCase() === summary.user_email.toLowerCase() &&
            e.source_ref === ref,
        )
        const month = summary.day.slice(0, 7)
        // Agent runtime isn't client work under an agreement. Don't suggest
        // deducting those minutes from a prepaid balance.
        if (!collab && plan?.mode !== 'replenishing' && !burns.has(month))
          burns.set(month, computeMonthlyRetainerBurn(project, month))
        const burn = burns.get(month)
        const after =
          burn && !existing && burn.includes_hours
            ? computeRetainerPeriod({
                retainerCents: burn.retainer_cents,
                retainerHours: project.settings.billing_retainer_hours,
                effectiveRateCents: burn.effective_rate_cents,
                overageRateCents: burn.overage_rate_cents,
                retainerRollover: burn.rollover,
                priorCarryoverMinutes: burn.carryover_minutes,
                billableMinutes: burn.used_minutes + summary.rounded_minutes,
              })
            : null
        return {
          ...(after !== null
            ? {
                projected: {
                  remaining_minutes: after.remainingMinutes,
                  overage_minutes: after.overageMinutes,
                  overage_cents: after.overageCents,
                },
              }
            : {}),
          ...summary,
          included: Boolean(existing),
          entry_id: existing?.id ?? null,
        }
      })

      const watermarksRaw = deps.collabStateSync ? deps.collabStateSync.readWatermarks() : {}
      const people = buildPeopleList(project.id, allInRange, watermarksRaw, me, collab)

      let billableMinutes = 0
      let draftMinutes = 0
      let approvedMinutes = 0
      let invoicedMinutes = 0
      let billableCents = 0
      const charged = new Map(
        allocations.map((a) => [a.id, a.action === 'include' ? a.minutes : 0]),
      )
      for (const entry of formattedEntries) {
        if (!entry.billable) continue
        if (
          plan?.mode === 'replenishing' &&
          (!cycleEntry(entry, me.email, plan) ||
            (!frozen.has(entry.id) && entry.review?.state === 'excluded'))
        )
          continue
        const minutes = frozen.get(entry.id) ?? charged.get(entry.id) ?? entry.effective_minutes
        billableMinutes += minutes
        billableCents += entry.effective_minutes
          ? Math.round((entry.amount_cents * minutes) / entry.effective_minutes)
          : 0
        if (entry.status === 'draft') draftMinutes += minutes
        else if (entry.status === 'approved') approvedMinutes += minutes
        else if (entry.status === 'invoiced') invoicedMinutes += minutes
      }
      const unattendedAgentMinutes = agentHours
        .filter((a) => !a.included)
        .reduce((sum, a) => sum + a.unattended_minutes, 0)
      const expensesCents = visibleExpenses
        .filter((e) => e.billable)
        .reduce((sum, e) => sum + e.amount_cents, 0)

      const watermarksOut: Record<
        string,
        { person_id: string; host: string; synced_at: string | null }
      > = {}
      if (!collab) {
        for (const [id, wm] of Object.entries(watermarksRaw)) {
          watermarksOut[id] = {
            person_id: wm.person_id,
            host: wm.host,
            synced_at: wm.synced_at,
          }
        }
      }

      const replenishing = plan?.mode === 'replenishing'
      const retainerBurn = collab
        ? null
        : replenishing
          ? computeMonthlyRetainerBurn(
              project,
              cycle?.from ?? ownerDay(ctx.query.has('from') ? fromMs : now()),
            )
          : (burns.get(fromIso.slice(0, 7)) ?? computeMonthlyRetainerBurn(project, fromIso))

      return {
        project_id: project.id,
        project_name: project.name,
        billing: {
          enabled: true,
          client: project.settings.billing_client,
          role: project.settings.billing_role,
          rates: visibleRates,
          base_rate_cents: collab ? 0 : project.settings.billing_base_rate_cents,
          effective_rate_cents: effectiveRate.effective_rate_cents,
          discounts: collab ? [] : project.settings.billing_discounts,
          round_min: roundMin,
          idle_min: idleMin,
          retainer_cents: collab ? 0 : project.settings.billing_retainer_cents,
          retainer_label: collab ? null : project.settings.billing_retainer_label,
          retainer_includes_hours: project.settings.billing_retainer_includes_hours,
          retainer_hours: collab ? null : project.settings.billing_retainer_hours,
          retainer_rollover: collab
            ? false
            : replenishing || project.settings.billing_retainer_rollover,
          overage_rate_cents: collab ? null : project.settings.billing_overage_rate_cents,
          recurring_expenses:
            collab || replenishing ? [] : project.settings.billing_recurring_expenses,
        },
        range: { from: fromIso, to: toIso },
        ...(cycle && plan
          ? {
              cycle: {
                ...cycle,
                plan,
                mail: mailState(project.id),
                ...(plan.mode === 'replenishing'
                  ? {
                      refresh: latestRefresh(deps.store, project.id),
                      ...(!collab && { gift: savedGift(project.id, cycle.from) }),
                    }
                  : {}),
                approval: spending(deps.store, project.id, cycle.from, rateFor(project.settings)),
              },
            }
          : {}),
        is_owner: !collab,
        current_user: me,
        people,
        entries: formattedEntries,
        expenses: visibleExpenses,
        agent_hours: agentHours,
        agent_incomplete: agentIncomplete,
        ...(!collab ? { preferences: prefs, owner_today: ownerDay(now()) } : {}),
        retainer_burn: retainerBurn,
        totals: {
          billable_minutes: billableMinutes,
          draft_minutes: draftMinutes,
          approved_minutes: approvedMinutes,
          invoiced_minutes: invoicedMinutes,
          unattended_agent_minutes: unattendedAgentMinutes,
          billable_cents: billableCents,
          expenses_cents: expensesCents,
        },
        watermarks: watermarksOut,
      }
    },
    { collaborator: true },
  )

  /** Monthly retainer burn, effective rate breakdown, and recurring expenses summary. */
  router.on(
    'GET',
    '/api/time/projects/:projectId/summary',
    (ctx) => {
      const project = requireBillingProject(ctx.user, ctx.params.projectId)
      const collab = isCollaborator(ctx.user)
      const monthParam = ctx.query.get('month')?.trim() || new Date(now()).toISOString().slice(0, 7)
      if (!MONTH_ONLY_RE.test(monthParam)) {
        throw new HttpError(422, 'month must be YYYY-MM')
      }
      const bounds = monthBoundsUtc(monthParam)
      const effectiveRate = projectEffectiveRate(project.settings)
      const replenishing = !collab && agreement(deps.store, project.id)?.mode === 'replenishing'
      const retainerBurn = collab
        ? null
        : computeMonthlyRetainerBurn(
            project,
            replenishing && !ctx.query.get('month') ? ownerDay(now()) : monthParam,
          )
      const monthlyExpenses = deps.store.listProjectExpenses({
        projectId: project.id,
        ...(collab || replenishing
          ? { userEmail: currentUserIdentity(ctx.user, deps.users?.()).email }
          : {}),
        from: retainerBurn?.period_start ?? bounds.fromDate,
        to: retainerBurn?.period_end ?? bounds.toDate,
        billableOnly: true,
      })
      const oneOffCents = monthlyExpenses.reduce((sum, e) => sum + e.amount_cents, 0)
      const recurringExpenses =
        collab || replenishing ? [] : project.settings.billing_recurring_expenses
      const recurringCents = recurringExpenses
        .filter((r) => r.active)
        .reduce((sum, r) => sum + r.amountCents, 0)
      return {
        project_id: project.id,
        project_name: project.name,
        month: retainerBurn?.month ?? bounds.month,
        role_title: project.settings.billing_role,
        rate_breakdown: collab
          ? null
          : {
              role_title: project.settings.billing_role,
              base_rate_cents: effectiveRate.base_rate_cents,
              effective_rate_cents: effectiveRate.effective_rate_cents,
              rate_discounts: effectiveRate.rate_discounts,
            },
        retainer_burn: retainerBurn,
        recurring_expenses: recurringExpenses,
        monthly_recurring_cents: recurringCents,
        monthly_expenses_cents: oneOffCents,
      }
    },
    { collaborator: true },
  )

  // -- Project expenses routes (owner sees/manages all; collaborator owns only theirs) --

  router.on(
    'GET',
    '/api/time/projects/:projectId/expenses',
    (ctx) => {
      const project = requireBillingProject(ctx.user, ctx.params.projectId)
      const collab = isCollaborator(ctx.user)
      const me = currentUserIdentity(ctx.user, deps.users?.())
      if (ctx.query.get('refresh') !== '0') {
        ingestStateRepoExpenses(project.id)
        reconcileProjectInvoiceLocks(project.id, project.name)
      }
      const fromRaw = ctx.query.get('from')?.trim() || undefined
      const toRaw = ctx.query.get('to')?.trim() || undefined
      if (fromRaw && Number.isNaN(Date.parse(fromRaw))) {
        throw new HttpError(422, `Invalid from date "${fromRaw}"`)
      }
      if (toRaw && Number.isNaN(Date.parse(toRaw))) {
        throw new HttpError(422, `Invalid to date "${toRaw}"`)
      }
      const statusRaw = ctx.query.get('status')?.trim() || undefined
      if (
        statusRaw !== undefined &&
        statusRaw !== 'draft' &&
        statusRaw !== 'approved' &&
        statusRaw !== 'invoiced'
      ) {
        throw new HttpError(422, "status must be 'draft', 'approved', or 'invoiced'")
      }
      const requestedPerson = ctx.query.get('person')?.trim().toLowerCase() || undefined
      const effectivePerson = collab ? me.email : requestedPerson
      const expenses = deps.store.listProjectExpenses({
        projectId: project.id,
        ...(effectivePerson ? { userEmail: effectivePerson } : {}),
        ...(fromRaw ? { from: fromRaw.slice(0, 10) } : {}),
        ...(toRaw ? { to: toRaw.slice(0, 10) } : {}),
        ...(statusRaw ? { status: statusRaw } : {}),
      })
      return {
        project_id: project.id,
        recurring_expenses: collab ? [] : project.settings.billing_recurring_expenses,
        expenses,
      }
    },
    { collaborator: true },
  )

  router.on(
    'POST',
    '/api/time/projects/:projectId/expenses',
    async (ctx) => {
      const project = requireBillingProject(ctx.user, ctx.params.projectId)
      const collab = isCollaborator(ctx.user)
      const me = currentUserIdentity(ctx.user, deps.users?.())
      const body = objectBody(await ctx.body())

      const requestedEmail = optionalString(body, 'user_email', { max: 200 })?.trim().toLowerCase()
      if (collab && requestedEmail && requestedEmail !== me.email) {
        throw new HttpError(403, 'Collaborators can only log their own expenses')
      }
      const userEmail = collab ? me.email : requestedEmail || me.email
      const matchedUser = deps
        .users?.()
        .list()
        .find((u) => u.email.toLowerCase() === userEmail)
      const userName =
        optionalString(body, 'user_name', { max: 120 })?.trim() ||
        matchedUser?.name ||
        (userEmail === me.email ? me.name : userEmail)

      const incurredRaw =
        optionalString(body, 'incurred_on', { max: 64 }) ??
        optionalString(body, 'incurredOn', { max: 64 }) ??
        new Date(now()).toISOString().slice(0, 10)
      const incurredDate = incurredRaw.trim().slice(0, 10)
      if (
        !DATE_ONLY_RE.test(incurredDate) ||
        Number.isNaN(Date.parse(`${incurredDate}T00:00:00Z`))
      ) {
        throw new HttpError(422, 'incurred_on must be a valid YYYY-MM-DD date')
      }

      const description = requiredString(body, 'description', { max: 200 }).trim()
      if (!description) throw new HttpError(422, 'description is required')

      const amountCents = optionalInt(body, 'amount_cents') ?? optionalInt(body, 'amountCents')
      if (amountCents === undefined || amountCents < 1 || amountCents > MAX_EXPENSE_CENTS) {
        throw new HttpError(422, 'amount_cents must be a positive integer')
      }

      const category = optionalString(body, 'category', { max: 60 })?.trim() || null
      if (body.billable !== undefined && typeof body.billable !== 'boolean') {
        throw new HttpError(422, 'billable must be a boolean')
      }
      const billable = body.billable !== false
      const statusRaw = optionalString(body, 'status') ?? 'draft'
      if (statusRaw !== 'draft' && statusRaw !== 'approved') {
        throw new HttpError(422, "status must be 'draft' or 'approved'")
      }
      const note = optionalString(body, 'note', { max: 1000 }) ?? ''
      const recurringTemplateId =
        optionalString(body, 'recurring_template_id', { max: 80 }) ??
        optionalString(body, 'recurringTemplateId', { max: 80 }) ??
        null

      const created = deps.store.createProjectExpense({
        projectId: project.id,
        userEmail,
        userName,
        incurredOn: incurredDate,
        description,
        category,
        amountCents,
        billable,
        status: statusRaw,
        note,
        recurringTemplateId,
      })

      await mirrorExpenseToStateRepo(created)
      return created
    },
    { collaborator: true },
  )

  router.on(
    'PATCH',
    '/api/time/expenses/:expenseId',
    async (ctx) => {
      const expenseId = ctx.params.expenseId
      if (!ENTRY_ID_RE.test(expenseId)) throw new HttpError(404, 'Expense not found')
      const existing = deps.store.getProjectExpense(expenseId)
      if (!existing) throw new HttpError(404, 'Expense not found')

      const project = requireBillingProject(ctx.user, existing.project_id)
      const collab = isCollaborator(ctx.user)
      const me = currentUserIdentity(ctx.user, deps.users?.())
      if (collab && existing.user_email.toLowerCase() !== me.email) {
        throw new HttpError(403, 'Collaborators can only edit their own expenses')
      }
      const { invoicedExpenseIds } = reconcileProjectInvoiceLocks(project.id, project.name)
      if (
        existing.status === 'invoiced' ||
        existing.invoice_id !== null ||
        invoicedExpenseIds.has(existing.id)
      ) {
        throw new HttpError(409, 'Invoiced expenses cannot be modified')
      }

      const body = objectBody(await ctx.body())
      const patch: Parameters<WebStore['updateProjectExpense']>[1] = {}

      const incurredRaw =
        body.incurred_on !== undefined
          ? optionalString(body, 'incurred_on', { max: 64 })
          : body.incurredOn !== undefined
            ? optionalString(body, 'incurredOn', { max: 64 })
            : undefined
      if (incurredRaw !== undefined) {
        const d = incurredRaw.trim().slice(0, 10)
        if (!DATE_ONLY_RE.test(d) || Number.isNaN(Date.parse(`${d}T00:00:00Z`))) {
          throw new HttpError(422, 'incurred_on must be a valid YYYY-MM-DD date')
        }
        patch.incurredOn = d
      }
      if (body.description !== undefined) {
        const desc = requiredString(body, 'description', { max: 200 }).trim()
        if (!desc) throw new HttpError(422, 'description cannot be empty')
        patch.description = desc
      }
      if (body.category !== undefined) {
        if (body.category === null) patch.category = null
        else patch.category = optionalString(body, 'category', { max: 60 })?.trim() || null
      }
      if (body.amount_cents !== undefined || body.amountCents !== undefined) {
        const amt = optionalInt(body, 'amount_cents') ?? optionalInt(body, 'amountCents')
        if (amt === undefined || amt < 1 || amt > MAX_EXPENSE_CENTS) {
          throw new HttpError(422, 'amount_cents must be a positive integer')
        }
        patch.amountCents = amt
      }
      if (body.billable !== undefined) {
        if (typeof body.billable !== 'boolean') {
          throw new HttpError(422, 'billable must be a boolean')
        }
        patch.billable = body.billable
      }
      if (body.status !== undefined) {
        if (body.status !== 'draft' && body.status !== 'approved') {
          throw new HttpError(422, "status must be 'draft' or 'approved'")
        }
        patch.status = body.status
      }
      if (body.note !== undefined) {
        patch.note = optionalString(body, 'note', { max: 1000 }) ?? ''
      }

      const updated = deps.store.updateProjectExpense(existing.id, patch)
      if (!updated) throw new HttpError(404, 'Expense not found')
      await mirrorExpenseToStateRepo(updated)
      return updated
    },
    { collaborator: true },
  )

  router.on(
    'DELETE',
    '/api/time/expenses/:expenseId',
    async (ctx) => {
      const expenseId = ctx.params.expenseId
      if (!ENTRY_ID_RE.test(expenseId)) throw new HttpError(404, 'Expense not found')
      const existing = deps.store.getProjectExpense(expenseId)
      if (!existing) throw new HttpError(404, 'Expense not found')

      const project = requireBillingProject(ctx.user, existing.project_id)
      const collab = isCollaborator(ctx.user)
      const me = currentUserIdentity(ctx.user, deps.users?.())
      if (collab && existing.user_email.toLowerCase() !== me.email) {
        throw new HttpError(403, 'Collaborators can only delete their own expenses')
      }
      const { invoicedExpenseIds } = reconcileProjectInvoiceLocks(project.id, project.name)
      if (
        existing.status === 'invoiced' ||
        existing.invoice_id !== null ||
        invoicedExpenseIds.has(existing.id)
      ) {
        throw new HttpError(409, 'Invoiced expenses cannot be deleted')
      }

      deps.store.deleteProjectExpense(existing.id)
      await mirrorExpenseToStateRepo(
        { ...existing, updated_at: new Date(now()).toISOString() },
        { deleted: true },
      )
      return { deleted: true, id: existing.id }
    },
    { collaborator: true },
  )

  /** Add a manual time entry or include an unattended agent-hours summary as a time entry. */
  router.on(
    'POST',
    '/api/time/projects/:projectId/entries',
    async (ctx) => {
      const project = requireBillingProject(ctx.user, ctx.params.projectId)
      const collab = isCollaborator(ctx.user)
      const me = currentUserIdentity(ctx.user, deps.users?.())
      const body = objectBody(await ctx.body())

      const requestedEmail = optionalString(body, 'user_email', { max: 200 })?.trim().toLowerCase()
      if (collab && requestedEmail && requestedEmail !== me.email) {
        throw new HttpError(403, 'Collaborators can only log their own time entries')
      }
      const userEmail = collab ? me.email : requestedEmail || me.email
      const matchedUser = deps
        .users?.()
        .list()
        .find((u) => u.email.toLowerCase() === userEmail)
      const userName =
        optionalString(body, 'user_name', { max: 120 })?.trim() ||
        matchedUser?.name ||
        (userEmail === me.email ? me.name : userEmail)

      const sourceRaw = optionalString(body, 'source') ?? 'manual'
      if (sourceRaw !== 'manual' && sourceRaw !== 'agent') {
        throw new HttpError(422, "source must be 'manual' or 'agent'")
      }
      const useNote = body.use_note_for_review === true
      if (useNote && (collab || userEmail !== me.email))
        throw new HttpError(403, 'Only the owner can add their own work note to monthly review.')
      if (useNote && sourceRaw !== 'manual')
        throw new HttpError(422, 'Only manual time can use a work note.')
      const statusRaw = optionalString(body, 'status') ?? 'draft'
      if (statusRaw !== 'draft' && statusRaw !== 'approved') {
        throw new HttpError(422, "status must be 'draft' or 'approved'")
      }

      if (sourceRaw === 'agent' && statusRaw !== 'draft')
        throw new HttpError(422, 'Add agent time as a draft for review first.')
      const range = body.work_range === undefined ? undefined : objectBody(body.work_range)
      const ref =
        optionalString(
          body,
          'source_ref',
          range ? { max: 160, pattern: /^manual:[A-Za-z0-9._-]+$/ } : { max: 200 },
        )?.trim() || null
      if (ref?.startsWith('manual-range:')) throw new HttpError(422, 'Use dates for a work range.')
      let startedMs: number
      let maxMinutes = 1440
      let sourceRef = ref
      if (range) {
        if (!useNote || !ref || body.started_at !== undefined || body.ended_at !== undefined)
          throw new HttpError(422, 'Use one manual total for the date range, without clock times.')
        const from = requiredString(range, 'from', { pattern: DATE_ONLY_RE })
        const to = requiredString(range, 'to', { pattern: DATE_ONLY_RE })
        midnight(from)
        const last = midnight(to)
        if (from > to) throw new HttpError(422, 'Choose an end date on or after the start date.')
        // A single posting on the last day, including across billing periods.
        // No clock time is claimed and no hours are distributed across days.
        startedMs = Math.max(last, Date.parse(to))
        maxMinutes *= 1 + (Date.parse(to) - Date.parse(from)) / DAY_MS
        sourceRef = 'manual-range:' + from + ':' + to + ':' + ref.slice('manual:'.length)
      } else startedMs = Date.parse(requiredString(body, 'started_at', { max: 64 }))
      if (Number.isNaN(startedMs))
        throw new HttpError(422, 'started_at must be a valid ISO timestamp')

      const roundMin = project.settings.billing_round_min || DEFAULT_BILLING_ROUND_MIN
      const rawMinutesOpt = optionalInt(body, 'raw_minutes')
      const endedAtRaw = optionalString(body, 'ended_at', { max: 64 })
      let endedMs: number
      let rawMinutes: number
      if (rawMinutesOpt !== undefined) {
        if (rawMinutesOpt < 1 || rawMinutesOpt > maxMinutes) {
          throw new HttpError(422, 'raw_minutes must be between 1 and ' + maxMinutes)
        }
        rawMinutes = rawMinutesOpt
        endedMs = range
          ? startedMs
          : endedAtRaw && !Number.isNaN(Date.parse(endedAtRaw))
            ? Date.parse(endedAtRaw)
            : startedMs + rawMinutes * 60_000
      } else if (endedAtRaw) {
        endedMs = Date.parse(endedAtRaw)
        if (Number.isNaN(endedMs) || endedMs <= startedMs) {
          throw new HttpError(422, 'ended_at must be after started_at')
        }
        rawMinutes = Math.max(1, Math.ceil((endedMs - startedMs) / 60_000))
      } else {
        throw new HttpError(422, 'Provide raw_minutes or ended_at')
      }

      const billableMinutes = roundUpMinutes(rawMinutes, roundMin)
      const adjustmentMin = optionalInt(body, 'adjustment_min') ?? 0
      if (billableMinutes + adjustmentMin < 0) {
        throw new HttpError(422, 'Adjusted duration cannot be negative')
      }
      if (body.billable !== undefined && typeof body.billable !== 'boolean') {
        throw new HttpError(422, 'billable must be a boolean')
      }
      const billable = body.billable !== false
      const note = optionalString(body, 'note', { max: 1000 }) ?? ''

      const effectiveRate = projectEffectiveRate(project.settings)

      // Prevent duplicate inclusion of the same agent day summary.
      if (sourceRaw === 'agent' && sourceRef) {
        const dup = deps.store.findTimeEntryBySourceRef(project.id, userEmail, sourceRef)
        if (dup) {
          return formatEntry(
            visibleEntry(dup, collab, me.email),
            project.settings.billing_rates,
            new Map(),
            effectiveRate.effective_rate_cents,
          )
        }
      }

      const separateNote = !collab && userEmail !== me.email
      const create = (id?: string) =>
        deps.store.createTimeEntry({
          id,
          projectId: project.id,
          userEmail,
          userName,
          startedAt: new Date(startedMs).toISOString(),
          endedAt: new Date(endedMs).toISOString(),
          rawMinutes,
          billableMinutes,
          adjustmentMin,
          billable,
          status: statusRaw,
          source: sourceRaw,
          sourceRef,
          note: separateNote ? '' : note,
        })
      // A retry identifies one submission, never all entries with similar times.
      // Keep the original fingerprint so edits cannot be undone by a late retry.
      const { created, replay } = useNote
        ? deps.store.syncHandle().transaction(() => {
            const id = ref?.startsWith('manual:')
              ? 'manual-' + fingerprint([project.id, userEmail, ref])
              : undefined
            const submission = fingerprint([
              startedMs,
              endedMs,
              rawMinutes,
              adjustmentMin,
              billable,
              statusRaw,
              note.trim(),
            ])
            const prior = id && deps.store.getTimeEntryRecord(id)
            if (prior) {
              const { row, deleted } = prior
              if (
                deleted ||
                row.source !== 'manual' ||
                row.project_id !== project.id ||
                row.user_email !== userEmail ||
                row.source_ref !== sourceRef ||
                deps.store.ownerBilling(manualWorkKey(row)) !== JSON.stringify(submission)
              )
                throw new HttpError(
                  409,
                  'This submission already belongs to a different or deleted time entry.',
                )
              return { created: row, replay: true }
            }
            // A work span posts on its last day. Never add new billable work
            // behind an immutable statement, or reject a retry of its own row.
            if (billable) {
              const day = ownerDay(startedMs)
              const plan = agreement(deps.store, project.id)
              const opening = plan?.includeEarlierWork ? billingCycle(plan, plan.first) : null
              const issued = listAllProjectInvoices(project.id, project.name).some((invoice) => {
                const cycle = invoice.presentation?.cycle
                if (!cycle) return false
                const start = opening?.from === cycle.from ? opening.workFrom : cycle.from
                return day >= start && day <= cycle.to
              })
              if (issued)
                throw new HttpError(
                  409,
                  'An invoice has already been issued for this billing period. Check the work date or save the time as nonbillable.',
                )
            }
            const row = create(id)
            deps.store.saveOwnerBilling(manualWorkKey(row), submission)
            return { created: row, replay: false }
          })
        : { created: create(), replay: false }
      if (separateNote && note) deps.store.saveOwnerBilling(noteKey(created), note.trim())

      if (!replay) await mirrorEntryToStateRepo(created)
      return formatEntry(
        visibleEntry(created, collab, me.email),
        project.settings.billing_rates,
        new Map(),
        effectiveRate.effective_rate_cents,
      )
    },
    { collaborator: true },
  )

  /** Edit a draft/approved time entry (adjustment, billable toggle, note, approve). */
  router.on(
    'PATCH',
    '/api/time/entries/:entryId',
    async (ctx) => {
      const entryId = ctx.params.entryId
      if (!ENTRY_ID_RE.test(entryId)) throw new HttpError(404, 'Time entry not found')
      // Read the row and its invoice locks only after the full request arrives.
      const body = objectBody(await ctx.body())
      const existing = deps.store.getTimeEntry(entryId)
      if (!existing) throw new HttpError(404, 'Time entry not found')

      const project = requireBillingProject(ctx.user, existing.project_id)
      const collab = isCollaborator(ctx.user)
      const me = currentUserIdentity(ctx.user, deps.users?.())
      if (collab && existing.user_email.toLowerCase() !== me.email) {
        throw new HttpError(403, 'Collaborators can only edit their own time entries')
      }
      const { invoicedEntryIds } = reconcileProjectInvoiceLocks(project.id, project.name)
      if (
        existing.status === 'invoiced' ||
        existing.invoice_id !== null ||
        invoicedEntryIds.has(existing.id)
      ) {
        throw new HttpError(409, 'Invoiced time entries cannot be modified')
      }

      if (body.revision !== undefined) {
        const current = deps.store.getTimeEntry(entryId)
        if (
          !current ||
          current.project_id !== project.id ||
          collab ||
          reviewFor(
            deps.store,
            current,
            publicTextPolicy(deps.registry, deps.store, project.id),
            preferences(deps.store, project.id),
          ).view.revision !== body.revision
        )
          throw new HttpError(409, 'This work changed. Check the latest preview before approving.')
      }
      const patch: Parameters<WebStore['updateTimeEntry']>[1] = {}

      if (body.adjustment_min !== undefined) {
        const adj = optionalInt(body, 'adjustment_min')
        if (adj === undefined || existing.billable_minutes + adj < 0) {
          throw new HttpError(422, 'adjustment_min must keep billed duration non-negative')
        }
        patch.adjustmentMin = adj
      }
      if (body.billable !== undefined) {
        if (typeof body.billable !== 'boolean')
          throw new HttpError(422, 'billable must be a boolean')
        patch.billable = body.billable
      }
      if (body.note !== undefined) {
        patch.note = optionalString(body, 'note', { max: 1000 }) ?? ''
      }
      if (body.status !== undefined) {
        if (body.status !== 'draft' && body.status !== 'approved') {
          throw new HttpError(422, "status must be 'draft' or 'approved'")
        }
        patch.status = body.status
      }

      let privateKey: string | undefined
      const note = patch.note
      if (note !== undefined) {
        if (!collab && existing.user_email.toLowerCase() !== me.email)
          privateKey = noteKey(existing)
        else if (
          !usesWorkNote(deps.store, existing) &&
          (Object.keys(patch).length === 1 ||
            deps.store.ownerBilling(authorNoteKey(existing)) !== null)
        )
          privateKey = authorNoteKey(existing)
        if (privateKey) delete patch.note
      }
      const updated = Object.keys(patch).length
        ? deps.store.updateTimeEntry(existing.id, patch)
        : existing
      if (!updated) throw new HttpError(404, 'Time entry not found')
      if (privateKey && note !== undefined) deps.store.saveOwnerBilling(privateKey, note.trim())
      if (updated !== existing) await mirrorEntryToStateRepo(updated)
      return formatEntry(
        visibleEntry(updated, collab, me.email),
        project.settings.billing_rates,
        new Map(),
        projectEffectiveRate(project.settings).effective_rate_cents,
      )
    },
    { collaborator: true },
  )

  /** Tombstone a draft/approved time entry (never invoiced; collaborator owns only theirs). */
  router.on(
    'DELETE',
    '/api/time/entries/:entryId',
    async (ctx) => {
      const entryId = ctx.params.entryId
      if (!ENTRY_ID_RE.test(entryId)) throw new HttpError(404, 'Time entry not found')
      const existing = deps.store.getTimeEntry(entryId)
      if (!existing) throw new HttpError(404, 'Time entry not found')

      const project = requireBillingProject(ctx.user, existing.project_id)
      const collab = isCollaborator(ctx.user)
      const me = currentUserIdentity(ctx.user, deps.users?.())
      if (collab && existing.user_email.toLowerCase() !== me.email) {
        throw new HttpError(403, 'Collaborators can only delete their own time entries')
      }
      const { invoicedEntryIds } = reconcileProjectInvoiceLocks(project.id, project.name)
      if (
        existing.status === 'invoiced' ||
        existing.invoice_id !== null ||
        invoicedEntryIds.has(existing.id)
      ) {
        throw new HttpError(409, 'Invoiced time entries cannot be deleted')
      }

      deps.store.deleteTimeEntry(existing.id)
      await mirrorEntryToStateRepo(
        { ...existing, updated_at: new Date(now()).toISOString() },
        { deleted: true },
      )
      return { deleted: true, id: existing.id }
    },
    { collaborator: true },
  )

  /** Advance the current user's sync watermark in `aico-collab-state` (when configured). */
  router.on(
    'POST',
    '/api/time/watermark',
    async (ctx) => {
      const me = currentUserIdentity(ctx.user, deps.users?.())
      const body = objectBody(await ctx.body())
      const syncedAt =
        optionalString(body, 'synced_at', { max: 64 }) ?? new Date(now()).toISOString()
      const syncedMs = Date.parse(syncedAt)
      if (Number.isNaN(syncedMs)) {
        throw new HttpError(422, 'synced_at must be a valid ISO timestamp')
      }
      if (syncedMs > now() + MAX_WATERMARK_FUTURE_SKEW_MS) {
        throw new HttpError(422, 'synced_at cannot be in the future')
      }
      const personKey = personIdForEmail(me.email)
      if (!deps.collabStateSync?.configured) {
        return { configured: false, person_id: personKey, email: me.email, synced_at: syncedAt }
      }
      const wm = await deps.collabStateSync.writeWatermark(personKey, syncedAt, {
        email: me.email,
      })
      return { configured: true, ...wm }
    },
    { collaborator: true },
  )

  router.on(
    'POST',
    '/api/time/projects/:projectId/invoice-preferences',
    async (ctx) => {
      const project = requireBillingProject(ctx.user, ctx.params.projectId)
      savePreferences(deps.store, project.id, objectBody(await ctx.body()))
      return { updated: 1 }
    },
    { ownerOnly: true },
  )

  // Reading the invoice locks for copy edits must leave time entries untouched.
  const invoicedIds = (invoices: InvoiceSnapshot[]) =>
    new Set(
      invoices.flatMap((invoice) =>
        (invoice.line_items ?? []).map((line) => line.entry_id?.trim()),
      ),
    )
  const invoiceEntryIds = (projectId: string, name: string) =>
    invoicedIds(listAllProjectInvoices(projectId, name))

  function auditScope(user: RequestUser | undefined, id: string) {
    const project = requireBillingProject(user, id)
    const collab = isCollaborator(user)
    if (collab && !user?.email?.trim()) throw new HttpError(403, 'Missing contributor identity.')
    const { email } = currentUserIdentity(user, deps.users?.())
    const entry = (key: string) => {
      const row = ENTRY_ID_RE.test(key) ? deps.store.getTimeEntry(key) : null
      if (
        !row ||
        row.project_id !== project.id ||
        (collab && row.user_email.toLowerCase() !== email)
      )
        throw new HttpError(404, 'Time entry not found')
      return row
    }
    const visible = (row: TimeEntryRow) => visibleEntry(row, collab, email)
    const invoices = listAllProjectInvoices(project.id, project.name)
    const locks = invoicedIds(invoices)
    // Rows omitted from an issued cycle are not waiting for review again.
    const closed = invoices.filter((invoice) => invoice.presentation?.cycle)
    const frozen = (row: TimeEntryRow) =>
      closed.some(
        (invoice) => row.started_at >= invoice.range_start && row.started_at <= invoice.range_end,
      )
    const format = (rows: TimeEntryRow[]) =>
      auditTime(
        deps.store,
        deps.registry,
        project,
        collab ? null : email,
        rows.map(visible),
        locks,
        frozen,
      )
    return { project, collab, email, entry, visible, locks, format }
  }

  // Deliberately independent of sync, capture, lock reconciliation and billing runs.
  router.on(
    'GET',
    '/api/time/projects/:projectId/audit',
    (ctx) => {
      const { project, collab, email, entry, format } = auditScope(ctx.user, ctx.params.projectId)
      const { query } = ctx
      const key = query.get('entry')
      for (const field of query.keys())
        if (
          query.getAll(field).length !== 1 ||
          !(key !== null ? field === 'entry' : ['from', 'to'].includes(field))
        )
          throw new HttpError(422, 'Provide a date range or one entry ID.')
      const one = key !== null ? entry(key) : null
      const { fromIso, toIso, fromMs, toMs } = normalizeDateRange(
        one?.started_at ?? query.get('from'),
        one?.ended_at ?? query.get('to'),
        now(),
      )
      const filter = { projectId: project.id, ...(collab && { userEmail: email }) }
      const rows = one ? [one] : deps.store.listTimeEntries({ ...filter, from: fromIso, to: toIso })
      const activity =
        one && workRange(one)
          ? []
          : deps.store
              .listTimeActivity({
                ...filter,
                ...(one && { userEmail: one.user_email }),
                fromMs,
                toMs,
              })
              .map(({ at, user_email, kind, session_id }) => ({
                at,
                user_email,
                kind,
                session_id: collab ? null : session_id,
              }))
      return {
        project_id: project.id,
        from: fromIso,
        to: toIso,
        idle_min: project.settings.billing_idle_min || DEFAULT_BILLING_IDLE_MIN,
        entries: format(rows),
        ...(!collab && { clock_from: agreement(deps.store, project.id)?.trackingFrom }),
        ...(!collab && { aliases: auditAliases(deps.store, project.id, rows, activity) }),
        activity,
      }
    },
    { collaborator: true },
  )

  router.on(
    'PATCH',
    '/api/time/projects/:projectId/entries/:entryId/note',
    async (ctx) => {
      const body = objectBody(await ctx.body())
      const note = requiredString(body, 'note', { max: 1000 }).trim()
      const revision = requiredString(body, 'revision')
      if (!note || !revision || Object.keys(body).some((k) => k !== 'note' && k !== 'revision'))
        throw new HttpError(422, 'Provide just the work note and its current revision.')
      const { collab, email, entry, visible, locks, format } = auditScope(
        ctx.user,
        ctx.params.projectId,
      )
      return deps.store.syncHandle().transaction(() => {
        const row = entry(ctx.params.entryId)
        if (row.status === 'invoiced' || row.invoice_id !== null || locks.has(row.id))
          throw new HttpError(409, 'Invoiced time entries cannot be modified')
        const current = visible(row)
        if (revision !== noteRevision(current))
          throw new HttpError(409, 'This note changed. Read the entry again before editing.')
        if (current.note !== note) {
          if (!collab && row.user_email.toLowerCase() !== email) {
            deps.store.saveOwnerBilling(noteKey(row), note)
          } else {
            if (usesWorkNote(deps.store, row))
              throw new HttpError(
                409,
                'This note supplies monthly review evidence. Edit it in Time.',
              )
            // A first note can reclassify a passive reconnect as active work.
            if (row.source === 'auto' && !row.note.trim() && format([row])[0].inactive)
              throw new HttpError(
                409,
                'This passive session is excluded from work. Review it in Time.',
              )
            deps.store.saveOwnerBilling(authorNoteKey(row), note)
          }
        }
        return format([row])[0]
      })
    },
    { collaborator: true },
  )

  router.on(
    'POST',
    '/api/time/projects/:projectId/work/:entryId',
    async (ctx) => {
      const body = objectBody(await ctx.body())
      const project = requireBillingProject(ctx.user, ctx.params.projectId)
      if (body.sessionWork !== undefined)
        await checkSessionWork(body.sessionWork, deps.tether?.historyEvents?.bind(deps.tether))
      const entry = deps.store.getTimeEntry(ctx.params.entryId)
      if (!entry || entry.project_id !== project.id)
        throw new HttpError(404, 'Time entry not found')
      if (
        entry.invoice_id ||
        entry.status === 'invoiced' ||
        invoiceEntryIds(project.id, project.name).has(entry.id)
      )
        throw new HttpError(409, 'Invoiced work is locked.')
      saveWork(deps.store, entry, publicTextPolicy(deps.registry, deps.store, project.id), body)
      return { updated: 1 }
    },
    { ownerOnly: true },
  )

  // A description can cover several entries. It never approves, excludes or adjusts time.
  router.on(
    'POST',
    '/api/time/projects/:projectId/review-group',
    async (ctx) => {
      const project = requireBillingProject(ctx.user, ctx.params.projectId)
      const body = objectBody(await ctx.body())
      const range = normalizeDateRange(
        requiredString(body, 'from'),
        requiredString(body, 'to'),
        now(),
      )
      const items = body.entries
      if (!Array.isArray(items) || !items.length || body.action !== 'describe')
        throw new HttpError(422, 'Select entries to describe.')
      const rules = publicTextPolicy(deps.registry, deps.store, project.id)
      const prefs = preferences(deps.store, project.id)
      const locked = invoiceEntryIds(project.id, project.name)
      const seen = new Set<string>()
      const changes = items.map((input) => {
        const item = objectBody(input)
        const id = requiredString(item, 'id')
        const row = deps.store.getTimeEntry(id)
        if (
          seen.has(id) ||
          !row ||
          row.project_id !== project.id ||
          row.invoice_id ||
          locked.has(id) ||
          row.started_at < range.fromIso ||
          row.started_at > range.toIso ||
          row.status === 'invoiced' ||
          row.source === 'agent' ||
          !row.billable ||
          effectiveMinutes(row) <= 0
        )
          throw new HttpError(409, 'Time changed. Refresh before saving this description.')
        seen.add(id)
        const review = reviewFor(deps.store, row, rules, prefs)
        if (review.view.revision !== item.revision || review.mixed || review.manual)
          throw new HttpError(409, 'This work changed. Check the latest descriptions.')
        return { row, revision: review.view.revision }
      })
      if (changes.some(({ row }) => row.user_email !== changes[0].row.user_email))
        throw new HttpError(422, 'Review each person’s work separately.')
      deps.store.syncHandle().transaction(() => {
        for (const { row, revision } of changes)
          saveWork(deps.store, row, rules, {
            revision,
            state: 'ready',
            title: body.title,
            description: body.description,
          })
      })
      return { updated: changes.length }
    },
    { ownerOnly: true },
  )

  router.on(
    'POST',
    '/api/time/projects/:projectId/suggest-work',
    async (ctx) => {
      const body = objectBody(await ctx.body())
      const project = requireBillingProject(ctx.user, ctx.params.projectId)
      const automatic = body.automatic === true
      const range = normalizeDateRange(
        requiredString(body, 'from'),
        requiredString(body, 'to'),
        now(),
      )
      const suggest = async () => {
        const entries = deps.store.listTimeEntries({
          projectId: project.id,
          from: range.fromIso,
          to: range.toIso,
          billableOnly: true,
        })
        const locked = invoiceEntryIds(project.id, project.name)
        const editable = entries.filter((e) => !locked.has(e.id))
        await journal(project.id, currentUserIdentity(ctx.user, deps.users?.()).email)
        const plan = agreement(deps.store, project.id)
        if (plan) {
          const range = billingCycle(plan, requiredString(body, 'from').slice(0, 10))
          const me = currentUserIdentity(ctx.user, deps.users?.())
          const materializedAfter = now()
          await materializeProjectRange(
            project,
            range.fromIso,
            range.toIso,
            range.fromMs,
            range.toMs,
            new Map([[me.email, me.name]]),
          )
          return checkCycle(project, me.email, range, plan, materializedAfter)
        }
        const result = await suggestBatch(
          deps.store,
          editable,
          publicTextPolicy(deps.registry, deps.store, project.id),
          preferences(deps.store, project.id),
          project.rootPath ?? process.cwd(),
          deps.draftWork,
          automatic,
        )
        if (!deps.draftWork && entries.length) {
          await summarizeGroups(
            deps.store,
            project.id,
            editable,
            publicTextPolicy(deps.registry, deps.store, project.id),
            project.rootPath ?? process.cwd(),
          )
        }
        return result
      }
      return automatic
        ? ((await automaticReview(project.id, suggest)) ?? { updated: 0 })
        : suggest()
    },
    { ownerOnly: true },
  )

  // -- Owner-only invoicing routes --------------------------------------------

  /** List issued immutable invoices for a project. */
  router.on(
    'GET',
    '/api/time/projects/:projectId/invoices',
    (ctx) => {
      const project = requireBillingProject(ctx.user, ctx.params.projectId)
      ensurePrivateInvoices(project.id)
      const invoices = listAllProjectInvoices(project.id, project.name)
      return { project_id: project.id, invoices }
    },
    { ownerOnly: true },
  )

  /** Read one frozen immutable invoice by ID (used by InvoiceView & /invoices?id=...). */
  router.on(
    'GET',
    '/api/time/invoices/:invoiceId',
    (ctx) => {
      const invoiceId = ctx.params.invoiceId.trim()
      if (!INVOICE_ID_RE.test(invoiceId)) throw new HttpError(404, 'Invoice not found')
      const local = deps.store.getInvoice(invoiceId)
      if (local) {
        const name = deps.registry.get(local.project_id)?.name ?? local.project_id
        return { invoice: parseInvoiceRow(local, name, deps.hostName) }
      }
      if (deps.collabStateSync?.configured) {
        const remote = deps.collabStateSync.readInvoices().find((inv) => inv.id === invoiceId)
        if (remote) {
          if (remote.owner_invoice_sync_required === true)
            throw new HttpError(
              409,
              'Owner billing is still syncing. Wait for the private invoice.',
            )
          const name = deps.registry.get(remote.project_id)?.name ?? remote.project_id
          const parsed = parseSyncedInvoice(remote, name, deps.hostName)
          if (parsed) return { invoice: parsed }
        }
      }
      throw new HttpError(404, 'Invoice not found')
    },
    { ownerOnly: true },
  )

  const prepareInvoiceInput = async (
    project: { id: string; name: string; rootPath: string | null; settings: ProjectSettings },
    body: Record<string, unknown>,
    user: RequestUser | undefined,
    preview: boolean | 'captured' = false,
  ) => {
    const rangeStart = requiredString(body, 'range_start', { max: 64 })
    const rangeEnd = requiredString(body, 'range_end', { max: 64 })
    const plan = agreement(deps.store, project.id)
    if (plan) midnight(rangeStart)
    const cycle = plan ? billingCycle(plan, rangeStart) : null
    const replenishing = cycle?.mode === 'replenishing'
    if (cycle && plan) {
      if (
        !DATE_ONLY_RE.test(rangeStart) ||
        rangeStart !== cycle.from ||
        rangeEnd !== cycle.to ||
        cycle.from < plan.first
      )
        throw new HttpError(422, 'Use the billing period in the agreement.')
      if (!preview && (!body.revision || body.monthly !== true))
        throw new HttpError(409, 'Review the current monthly invoice before issuing.')
      if (!preview && now() <= cycle.toMs)
        throw new HttpError(
          409,
          'The billing period is still open. Save a progress report instead.',
        )
      body = {
        revision: body.revision,
        include_drafts: true,
        includeRetainer: !replenishing,
        retainerIncludesHours: true,
        retainerRollover: false,
        appendix: false,
        recurringExpenseIds: replenishing
          ? []
          : project.settings.billing_recurring_expenses.filter((e) => e.active).map((e) => e.id),
      }
    }
    const includeDrafts = body.include_drafts === true
    const includeTimeEntriesRaw = body.includeTimeEntries ?? body.include_time_entries
    if (includeTimeEntriesRaw !== undefined && typeof includeTimeEntriesRaw !== 'boolean') {
      throw new HttpError(422, 'includeTimeEntries must be a boolean')
    }
    const includeTimeEntries = includeTimeEntriesRaw !== false

    const includeRetainerRaw = body.includeRetainer ?? body.include_retainer
    if (includeRetainerRaw !== undefined && typeof includeRetainerRaw !== 'boolean') {
      throw new HttpError(422, 'includeRetainer must be a boolean')
    }
    const includeRetainer = includeRetainerRaw === true

    const retainerIncludesHoursRaw = body.retainerIncludesHours ?? body.retainer_includes_hours
    if (retainerIncludesHoursRaw !== undefined && typeof retainerIncludesHoursRaw !== 'boolean') {
      throw new HttpError(422, 'retainerIncludesHours must be a boolean')
    }
    const retainerIncludesHours =
      retainerIncludesHoursRaw ?? project.settings.billing_retainer_includes_hours

    const retainerRolloverRaw = body.retainerRollover ?? body.retainer_rollover
    if (retainerRolloverRaw !== undefined && typeof retainerRolloverRaw !== 'boolean') {
      throw new HttpError(422, 'retainerRollover must be a boolean')
    }
    const retainerRollover = retainerRolloverRaw ?? project.settings.billing_retainer_rollover

    const billOverageRaw = body.billOverage ?? body.bill_overage
    if (billOverageRaw !== undefined && typeof billOverageRaw !== 'boolean') {
      throw new HttpError(422, 'billOverage must be a boolean')
    }
    const billOverage = billOverageRaw !== false

    const hasOverageRate = 'overageRateCents' in body || 'overage_rate_cents' in body
    const overageRateRaw =
      'overageRateCents' in body ? body.overageRateCents : body.overage_rate_cents
    let overageRateCents: number | null = project.settings.billing_overage_rate_cents
    if (hasOverageRate && overageRateRaw !== undefined) {
      if (overageRateRaw === null) {
        overageRateCents = null
      } else if (
        typeof overageRateRaw !== 'number' ||
        !Number.isInteger(overageRateRaw) ||
        overageRateRaw < 0 ||
        overageRateRaw > MAX_EXPENSE_CENTS
      ) {
        throw new HttpError(422, 'overageRateCents must be a non-negative integer or null')
      } else {
        overageRateCents = overageRateRaw
      }
    }

    const hasRetainerHours = 'retainerHours' in body || 'retainer_hours' in body
    const retainerHoursRaw = 'retainerHours' in body ? body.retainerHours : body.retainer_hours
    let retainerHours: number | null = project.settings.billing_retainer_hours
    if (hasRetainerHours && retainerHoursRaw !== undefined) {
      if (retainerHoursRaw === null) {
        retainerHours = null
      } else if (
        typeof retainerHoursRaw !== 'number' ||
        !Number.isFinite(retainerHoursRaw) ||
        retainerHoursRaw <= 0 ||
        retainerHoursRaw > 744
      ) {
        throw new HttpError(422, 'retainerHours must be a positive number up to 744 or null')
      } else {
        retainerHours = Math.round(retainerHoursRaw * 100) / 100
      }
    }

    const hasRoleTitle = 'roleTitle' in body || 'role_title' in body
    const roleTitleRaw = 'roleTitle' in body ? body.roleTitle : body.role_title
    const roleTitle =
      !hasRoleTitle || roleTitleRaw === undefined
        ? project.settings.billing_role
        : roleTitleRaw === null
          ? null
          : typeof roleTitleRaw === 'string'
            ? roleTitleRaw.trim().slice(0, 160) || null
            : (() => {
                throw new HttpError(422, 'roleTitle must be a string or null')
              })()

    let selectedPeople: string[] | null = null
    if (body.people !== undefined && body.people !== null) {
      if (!Array.isArray(body.people) || !body.people.every((p) => typeof p === 'string')) {
        throw new HttpError(422, 'people must be an array of emails')
      }
      selectedPeople = body.people.map((p) => p.trim().toLowerCase()).filter(Boolean)
    }
    let explicitIds: Set<string> | null = null
    if (body.entry_ids !== undefined && body.entry_ids !== null) {
      if (!Array.isArray(body.entry_ids) || !body.entry_ids.every((id) => typeof id === 'string')) {
        throw new HttpError(422, 'entry_ids must be an array of entry IDs')
      }
      explicitIds = new Set(body.entry_ids)
    }

    const recurringIdsRaw = body.recurringExpenseIds ?? body.recurring_expense_ids
    const selectedRecurring: RecurringExpenseTemplate[] = []
    if (recurringIdsRaw !== undefined && recurringIdsRaw !== null) {
      if (
        !Array.isArray(recurringIdsRaw) ||
        !recurringIdsRaw.every((id) => typeof id === 'string')
      ) {
        throw new HttpError(422, 'recurringExpenseIds must be an array of template IDs')
      }
      const byId = new Map(project.settings.billing_recurring_expenses.map((t) => [t.id, t]))
      const seen = new Set<string>()
      for (const rawId of recurringIdsRaw) {
        const id = rawId.trim()
        if (!id || seen.has(id)) continue
        const tpl = byId.get(id)
        if (!tpl) throw new HttpError(422, `Unknown recurring expense template: ${id}`)
        seen.add(id)
        selectedRecurring.push({ ...tpl, active: true })
      }
    }

    const me = currentUserIdentity(user, deps.users?.())
    const usersByEmail = new Map<string, string>()
    for (const u of deps.users?.().list() ?? []) {
      usersByEmail.set(u.email.trim().toLowerCase(), u.name)
    }
    usersByEmail.set(me.email, me.name)

    const { fromIso, toIso, fromMs, toMs } =
      cycle ?? normalizeDateRange(rangeStart, rangeEnd, now())
    const roundMin = project.settings.billing_round_min || DEFAULT_BILLING_ROUND_MIN

    const commits =
      preview === true && includeTimeEntries
        ? await readProjectCommits(
            project.id,
            project.rootPath,
            fromIso,
            toIso,
            project.settings.billing_idle_min,
          )
        : []
    if (!preview && includeTimeEntries)
      await materializeProjectRange(project, fromIso, toIso, fromMs, toMs, usersByEmail)
    // Git reads complete before entering SQLite. Preview imports into a rollback-only
    // transaction, with no journal writes to the shared state repository.
    const calculate = () => {
      if (preview === true && includeTimeEntries) {
        for (const commit of commits) deps.store.recordTimeActivity(commit)
        sessionizeProjectRange(project.id, project.settings, fromMs, toMs, usersByEmail)
      }
      ingestStateRepoEntries(project.id, roundMin)
      ingestStateRepoExpenses(project.id)
      const {
        invoices: existingInvoices,
        invoicedEntryIds,
        invoicedExpenseIds,
      } = reconcileProjectInvoiceLocks(project.id, project.name)

      // Replenishing statements have no monthly retainer line to claim.
      // The closed period itself is the duplicate key.
      if (replenishing && existingInvoices.some((i) => i.presentation?.cycle?.from === cycle.from))
        throw new HttpError(409, 'This statement has already been issued.')

      const expenseIdsRaw = cycle
        ? deps.store
            .listProjectExpenses({
              projectId: project.id,
              from: replenishing ? cycle.workFrom : cycle.from,
              to: cycle.to,
              userEmail: me.email,
            })
            .filter((e) => e.billable && !e.invoice_id && e.status !== 'invoiced')
            .map((e) => e.id)
        : (body.expenseIds ?? body.expense_ids)
      const selectedExpenses: ProjectExpenseRow[] = []
      if (expenseIdsRaw !== undefined && expenseIdsRaw !== null) {
        if (!Array.isArray(expenseIdsRaw) || !expenseIdsRaw.every((id) => typeof id === 'string')) {
          throw new HttpError(422, 'expenseIds must be an array of expense IDs')
        }
        const seen = new Set<string>()
        for (const rawId of expenseIdsRaw) {
          const id = rawId.trim()
          if (!id || seen.has(id)) continue
          const found = deps.store.getProjectExpense(id)
          if (!found || found.project_id !== project.id) {
            throw new HttpError(422, `Expense ${id} not found for project ${project.id}`)
          }
          seen.add(id)
          selectedExpenses.push(found)
        }
      }

      let discounts: BillingDiscount[] = project.settings.billing_discounts
      const discountIdsRaw = body.discountIds ?? body.discount_ids
      if (body.discounts !== undefined && body.discounts !== null) {
        discounts = parseDiscountsOverride(body.discounts)
      } else if (discountIdsRaw !== undefined && discountIdsRaw !== null) {
        if (
          !Array.isArray(discountIdsRaw) ||
          !discountIdsRaw.every((id) => typeof id === 'string')
        ) {
          throw new HttpError(422, 'discountIds must be an array of discount IDs')
        }
        const wanted = new Set(discountIdsRaw.map((id) => id.trim()))
        discounts = project.settings.billing_discounts.map((d) => ({
          ...d,
          active: wanted.has(d.id),
        }))
      }

      let candidates: TimeEntryRow[] = []
      if (includeTimeEntries) {
        candidates = deps.store.listTimeEntries({
          projectId: project.id,
          from: fromIso,
          to: toIso,
        })
        if (explicitIds) {
          candidates = candidates.filter((e) => explicitIds.has(e.id))
        } else {
          candidates = candidates.filter(
            (e) => e.status !== 'invoiced' && e.invoice_id === null && !invoicedEntryIds.has(e.id),
          )
        }
        if (selectedPeople !== null) {
          candidates = candidates.filter((e) => selectedPeople.includes(e.user_email.toLowerCase()))
        }
      }

      // Check monthly retainer & recurring subscription claims against all existing invoices
      // (local DB + mirrored `aico-collab-state`) to prevent double-billing and compute multi-month claims.
      if (plan) candidates = candidates.filter((e) => cycleEntry(e, me.email, plan))
      const rangeMonths = cycle ? [cycle.next.slice(0, 7)] : calendarMonthsInRange(fromIso, toIso)
      const costMonths = cycle ? [cycle.from.slice(0, 7)] : rangeMonths
      const claimedRetainerMonths = new Map<string, string>()
      const claimedRecurringMonths = new Map<string, Map<string, string>>()
      for (const inv of existingInvoices) {
        const claims = extractSnapshotMonthlyClaims(inv)
        for (const m of claims.retainerMonths) {
          if (!claimedRetainerMonths.has(m)) claimedRetainerMonths.set(m, inv.number)
        }
        for (const [tplId, months] of claims.recurringMonths) {
          let map = claimedRecurringMonths.get(tplId)
          if (!map) {
            map = new Map<string, string>()
            claimedRecurringMonths.set(tplId, map)
          }
          for (const m of months) {
            if (!map.has(m)) map.set(m, inv.number)
          }
        }
      }

      const hubPrefix = formatHubPrefix(deps.hostName)
      const year = new Date(Date.parse(toIso)).getUTCFullYear()
      const seq = deps.store.nextInvoiceSequence(hubPrefix, year)

      const retainerCents = includeRetainer ? project.settings.billing_retainer_cents : 0
      let retainerBillingMonths: string[] | undefined
      if (includeRetainer && retainerCents > 0) {
        const unbilled = rangeMonths.filter((m) => !claimedRetainerMonths.has(m))
        if (unbilled.length === 0) {
          const existingNumbers = [
            ...new Set(
              rangeMonths
                .map((m) => claimedRetainerMonths.get(m))
                .filter((n): n is string => Boolean(n)),
            ),
          ]
          return {
            result: {
              ok: false as const,
              error: 'retainer_already_invoiced' as const,
              months: rangeMonths,
              detail: `Monthly retainer for ${rangeMonths.join(', ')} is already invoiced${existingNumbers.length > 0 ? ` (${existingNumbers.join(', ')})` : ''}`,
            },
            hubPrefix,
            year,
            seq,
            selectedExpenses,
          }
        }
        retainerBillingMonths = unbilled
      }

      const recurringBillingMonths: Record<string, string[]> = {}
      const duplicateRecurringTemplates: string[] = []
      const duplicateRecurringMonths = new Set<string>()
      for (const tpl of selectedRecurring) {
        const claimed = claimedRecurringMonths.get(tpl.id)
        const unbilled = costMonths.filter((m) => !claimed?.has(m))
        if (unbilled.length === 0) {
          duplicateRecurringTemplates.push(tpl.id)
          for (const m of costMonths) duplicateRecurringMonths.add(m)
        } else {
          recurringBillingMonths[tpl.id] = unbilled
        }
      }
      if (duplicateRecurringTemplates.length > 0) {
        const dupMonths = [...duplicateRecurringMonths].sort()
        return {
          result: {
            ok: false as const,
            error: 'recurring_expense_already_invoiced' as const,
            template_ids: duplicateRecurringTemplates,
            months: dupMonths,
            detail: `Recurring expense(s) ${duplicateRecurringTemplates.join(', ')} for ${dupMonths.join(', ')} already invoiced`,
          },
          hubPrefix,
          year,
          seq,
          selectedExpenses,
        }
      }

      // Displaying pending human work must not expand the billing or sync scope.
      const selected = (e: TimeEntryRow) =>
        e.status === 'approved' || includeDrafts || !!explicitIds
      const watermarks = gatherInvoiceWatermarks(
        project.id,
        me.email,
        cycle ? [me.email] : selectedPeople,
        candidates.filter(selected).filter((e) => !cycle || e.user_email === me.email),
        selectedExpenses,
        includeTimeEntries,
      )

      let client: string | InvoiceClientSnapshot | null = project.settings.billing_client
      if (body.client && typeof body.client === 'object' && !Array.isArray(body.client)) {
        const c = body.client as Record<string, unknown>
        client = {
          name:
            optionalString(c, 'name', { max: 200 })?.trim() ||
            project.settings.billing_client ||
            project.name,
          email: optionalString(c, 'email', { max: 200 }) ?? null,
          address: optionalString(c, 'address', { max: 500 }) ?? null,
          notes: optionalString(c, 'notes', { max: 1000 }) ?? null,
        }
      }

      const priorCarryoverRaw = body.priorCarryoverMinutes ?? body.prior_carryover_minutes
      const priorCarryoverMinutes =
        typeof priorCarryoverRaw === 'number' &&
        Number.isFinite(priorCarryoverRaw) &&
        priorCarryoverRaw >= 0
          ? Math.round(priorCarryoverRaw)
          : findPriorCarryoverMinutes(project.id, project.name, fromIso, retainerRollover)

      const retainerInput =
        includeRetainer && retainerCents > 0
          ? {
              label: project.settings.billing_retainer_label || DEFAULT_RETAINER_LABEL,
              amountCents: retainerCents,
              includesHours: retainerIncludesHours,
              retainerHours,
              retainerRollover,
              overageRateCents,
              priorCarryoverMinutes,
              billOverage,
              billingMonths: retainerBillingMonths,
            }
          : null

      // Ensure entries/expenses locked by mirrored snapshots carry invoiced status into buildInvoiceSnapshot.
      const reconciledCandidates = candidates.map((e) => {
        const invId = invoicedEntryIds.get(e.id)
        return invId ? { ...e, status: 'invoiced' as const, invoice_id: invId } : e
      })
      const reconciledExpenses = selectedExpenses.map((e) => {
        const invId = invoicedExpenseIds.get(e.id)
        return invId ? { ...e, status: 'invoiced' as const, invoice_id: invId } : e
      })

      const prefs = preferences(deps.store, project.id)
      const rules = publicTextPolicy(deps.registry, deps.store, project.id)
      if (
        [...selectedRecurring, ...selectedExpenses].some((item) => rules.foreign(item.description))
      )
        throw new HttpError(422, 'Remove charges that refer to another project before continuing.')
      const summary = optionalString(body, 'summary', { max: 360 })?.trim() ?? ''
      const appendix = typeof body.appendix === 'boolean' ? body.appendix : prefs.appendix
      if (summary && !rules.safe(summary))
        throw new HttpError(422, 'Remove private or unrelated details from the outcome summary.')
      const work: Record<string, { title: string; description: string; brief?: string }> =
        Object.create(null)
      const pendingEntries: ReturnType<typeof pendingEntry>[] = []
      const draftRows: TimeEntryRow[] = []
      const previews =
        preview || cycle
          ? draftReviews(deps.store, project, reconciledCandidates, rules, prefs)
          : null
      const approvedOutcomes = new Set<string>()
      let reviewCount = 0
      let draftCount = 0
      let blockingCount = 0
      let eligible = reconciledCandidates.filter((entry) => {
        if (entry.invoice_id || entry.status === 'invoiced') return true
        const minutes = effectiveMinutes(entry)
        if (
          !entry.billable ||
          minutes <= 0 ||
          entry.started_at < fromIso ||
          entry.started_at > toIso ||
          (!selected(entry) && (!preview || entry.source === 'agent'))
        )
          return false
        const assessment = previews?.get(entry.id) ?? reviewFor(deps.store, entry, rules, prefs)
        const { view, mixed, outcomeKey } = assessment
        if (view.state === 'excluded') return false
        if (cycle) {
          // Monthly review handles evidence conflicts and any explicit owner allocations.
          return true
        }
        if (entry.status === 'approved' && view.state === 'ready' && outcomeKey) {
          approvedOutcomes.add(outcomeKey)
          work[entry.id] = { title: view.title, description: view.description }
          return true
        }
        if (selected(entry)) blockingCount++
        if (entry.status === 'draft') draftCount++
        else reviewCount++
        if (preview && !mixed && entry.source !== 'agent') {
          pendingEntries.push(
            pendingEntry(entry, assessment, minutes, usersByEmail.get(entry.user_email)),
          )
          draftRows.push(entry)
        }
        return false
      })
      const expenses = reconciledExpenses.filter((e) => {
        if (cycle || e.status !== 'draft') return true
        draftCount++
        blockingCount++
        return false
      })
      if (
        summary &&
        body.summarySources !== undefined &&
        (!Array.isArray(body.summarySources) ||
          !body.summarySources.every((key) => approvedOutcomes.has(key)))
      ) {
        throw new HttpError(
          409,
          'Work behind this summary changed. Clear the outcome summary and review the latest draft.',
        )
      }
      const pending = cycle ? undefined : pendingWork(pendingEntries, rules, deps.store, project.id)
      const checked =
        cycle && previews
          ? monthlyReview(
              deps.store,
              reconciledCandidates.filter((e) => e.started_at >= fromIso && e.started_at <= toIso),
              previews,
              rules,
              cycle.from,
            )
          : undefined
      if (checked) eligible = invoiceTime(eligible, checked.status.reconciled)
      const grouped =
        checked && replenishing
          ? prepaidWorkSummary(deps.store, project.id, cycle, eligible, checked, rules)
          : undefined
      const workspace =
        replenishing && plan?.includeWorkspace
          ? workspaceUsage(deps.store, project.id, cycle.fromMs, Math.min(cycle.toMs, now()))
          : undefined
      const narrative = grouped
        ? grouped.narrative
        : checked && cycle
          ? savedNarrative(deps.store, project.id, cycle.from, checked.work)
          : undefined
      const workReview = checked
        ? {
            ...checked.status,
            ...(grouped ? { breakdown: grouped.breakdown } : {}),
            ...(!deps.draftWork && !narrative && checked.status.reviewedMinutes
              ? { narrativePending: true }
              : {}),
          }
        : undefined
      if (checked) {
        blockingCount = checked.status.flags.filter((f) => {
          const review = previews?.get(f.id)
          return review?.mixed || (review?.manual && review.view.state === 'review')
        }).length
        Object.assign(work, checked.work)
        if (
          !preview &&
          (checked.status.pendingMinutes ||
            checked.status.flaggedMinutes ||
            workReview?.narrativePending)
        )
          throw new HttpError(
            409,
            'Wait for the work review or resolve flagged time before issuing.',
          )
        if (
          !preview &&
          (blockingCount ||
            eligible.some((e) => !e.invoice_id && e.status !== 'invoiced' && !checked.work[e.id]))
        )
          throw new HttpError(
            409,
            'Resolve overlapping or unrelated work in Activity before issuing.',
          )
      }
      const publicLabel = (text: string | null | undefined, fallback: string) =>
        text && rules.safe(text) ? text : fallback
      const name = typeof client === 'string' ? client : client?.name
      if (name && !rules.safe(name))
        throw new HttpError(422, 'Check the client name for private or unrelated details.')
      // Include approved opening-period expenses even when they predate the first work entry.
      const workStart = cycle
        ? eligible.reduce(
            (start, entry) => {
              if (entry.invoice_id || entry.status === 'invoiced') return start
              const day = workRange(entry)?.from ?? ownerDay(entry.started_at)
              return day < start ? day : start
            },
            replenishing
              ? ((cycle.from === plan?.first ? plan.firstWorkDay : undefined) ??
                  expenses.reduce(
                    (date, e) => (e.incurred_on < date ? e.incurred_on : date),
                    cycle.from,
                  ))
              : cycle.from,
          )
        : undefined
      const prepaid =
        replenishing && plan ? prepaidInput(project, plan, cycle, existingInvoices) : undefined
      const receipts = expenseReceipts(deps.store, project.id).filter(
        (r) => r.received_on <= ownerDay(now()) && (!replenishing || r.received_on <= cycle.to),
      )
      const expenseBalance =
        replenishing && plan
          ? prepaidExpenses(
              deps.store,
              project.id,
              me.email,
              plan,
              cycle.from,
              receipts,
              existingInvoices,
            )
          : undefined
      const credit = expenseBalance?.credit ?? expenseCredit(receipts, existingInvoices)
      const input: BuildInvoiceInput = {
        preview: !!preview,
        presentation: {
          summary,
          appendix,
          work,
          narrative,
          ...(grouped ? { outcomes: grouped.outcomes, update: grouped.update } : {}),
          ...(cycle
            ? {
                cycle: {
                  ...(replenishing
                    ? {
                        mode: cycle.mode,
                        ...(workspace && { includedWorkspace: workspace.summary }),
                        payments: (prepaid?.receipts ?? [])
                          .map(({ paidAt, cents, minutes, opening }) => {
                            return {
                              date: opening ? cycle.first : ownerDay(paidAt),
                              cents,
                              minutes,
                              ...(opening ? { opening: true } : {}),
                            }
                          })
                          .sort(
                            (a, b) =>
                              Number(!!b.opening) - Number(!!a.opening) ||
                              a.date.localeCompare(b.date),
                          ),
                        expensePayments: expenseBalance?.payments,
                        expenseCreditBefore: expenseBalance?.before,
                        refresh: {
                          cents: project.settings.billing_retainer_cents,
                          minutes: includedMinutes(project.settings),
                        },
                      }
                    : {}),
                  from: cycle.from,
                  to: cycle.to,
                  next: cycle.next,
                  nextEnd: cycle.nextEnd,
                  due: cycle.due,
                  workStart,
                  ...(!replenishing &&
                  cycle.openingPaid > 0 &&
                  cycle.openingPaid >= project.settings.billing_retainer_cents
                    ? { paid: true }
                    : {}),
                },
              }
            : {}),
        },
        billingProfile: billingProfile(deps.store, project.id),
        publicSeries: fingerprint(hubPrefix).slice(0, 6).toUpperCase(),
        clientNameConfirmed: Boolean(
          name && (name === project.settings.billing_client || name !== project.name),
        ),
        hubId: deps.hostName,
        seq,
        project: { id: project.id, name: project.name },
        client: client || { name: publicLabel(project.name, 'Client') },
        roleTitle: publicLabel(roleTitle, '') || null,
        range: cycle
          ? {
              start:
                workStart && workStart > cycle.workFrom
                  ? new Date(midnight(workStart)).toISOString()
                  : cycle.fromIso,
              end: cycle.toIso,
            }
          : { start: rangeStart, end: rangeEnd },
        entries: eligible.map((e) =>
          toTimeEntryRecord(
            cycle && e.user_email !== me.email
              ? { ...e, user_email: me.email, user_name: me.name }
              : e,
          ),
        ),
        rates: project.settings.billing_rates,
        baseRateCents: project.settings.billing_base_rate_cents || null,
        discounts: discounts.map((d) => ({ ...d, label: publicLabel(d.label, 'Discount') })),
        expenseCreditCents: credit,
        prepaid,
        retainer: retainerInput
          ? { ...retainerInput, label: publicLabel(retainerInput.label, DEFAULT_RETAINER_LABEL) }
          : null,
        billOverage,
        recurringExpenses: selectedRecurring.map((t) => ({
          ...t,
          description: publicLabel(t.description, 'Subscription'),
          category: undefined,
        })),
        recurringBillingMonths,
        expenses: expenses.map((e) => ({
          ...toProjectExpense(e),
          description: publicLabel(e.description, 'Project expense'),
          category: null,
        })),
        watermarks,
        issuerEmail: me.email,
        issuedBy: me.name,
        now: now(),
      }
      const result = buildInvoiceSnapshot(input)
      const draftInvoice =
        preview && pending && (result.ok || result.error === 'no_billable_entries')
          ? printableDraft(input, draftRows, pending)
          : undefined
      const review = {
        workReview,
        approvedOutcomes: [...approvedOutcomes],
        reviewCount,
        draftCount,
        blockingCount,
        pending,
        draftInvoice,
      }

      if (
        (reviewCount || draftCount) &&
        ((!preview && result.ok) || (!result.ok && result.error === 'no_billable_entries'))
      ) {
        const detail =
          'Review the selected work in Time. Approve drafts, confirm descriptions or exclude unrelated entries before issuing.'
        if (!preview) throw new HttpError(409, detail)
        return {
          result: { ok: false as const, error: 'work_review' as const, detail, ...review },
          hubPrefix,
          year,
          seq,
          selectedExpenses,
        }
      }
      if (!result.ok) return { result, hubPrefix, year, seq, selectedExpenses }
      const snapshot = result.invoice
      if (snapshot.expense_credit_cents) ensurePrivateInvoices(project.id)
      const approval = cycle
        ? spending(deps.store, project.id, cycle.from, rateFor(project.settings))
        : null
      if (
        cycle &&
        approval &&
        !preview &&
        ((approval.extraCents !== undefined
          ? (snapshot.retainer_summary?.overage_cents ?? 0) > approval.extraCents
          : (snapshot.retainer_summary?.overage_minutes ?? 0) > approval.extraMinutes) ||
          snapshot.expenses_cents > Math.max(cycle.expenseLimit, approval.expenseCents))
      )
        throw new HttpError(
          409,
          'Record the client’s approval for extra time or expenses before issuing.',
        )
      // Clock, provisional number and sync timestamps can advance between preview and issue.
      const revision = fingerprint([
        ...(cycle
          ? [
              checked?.status,
              delivery(deps.store, project.id),
              milestoneDates(deps.store, project.id),
              deps.mail?.sender(),
              approval,
              snapshot.display_number,
              delivery(deps.store, project.id).to ? ownerDay(now()) : undefined,
            ]
          : []),
        snapshot.project_id,
        snapshot.client,
        snapshot.billing_profile,
        snapshot.client_name_confirmed,
        snapshot.role_title,
        snapshot.range_start,
        snapshot.range_end,
        snapshot.presentation,
        snapshot.rate_breakdown,
        cycle
          ? snapshot.line_items.map(({ ended_at: _end, raw_minutes: _raw, ...charged }) => charged)
          : snapshot.line_items,
        snapshot.retainer_line,
        snapshot.retainer_summary,
        snapshot.expense_lines,
        snapshot.discount_lines,
        snapshot.expense_credit_cents,
        snapshot.total_cents,
      ])
      if (!preview && body.revision !== undefined && body.revision !== revision)
        throw new HttpError(409, 'The invoice changed. Check the updated preview before issuing.')
      return {
        result: { ...result, revision, ...review, workspaceEvidence: workspace?.evidence },
        hubPrefix,
        year,
        seq,
        selectedExpenses,
      }
    }
    return preview ? deps.store.previewBilling(calculate) : calculate()
  }

  router.on(
    'POST',
    '/api/time/projects/:projectId/clean-note',
    async (ctx) => {
      const project = requireBillingProject(ctx.user, ctx.params.projectId)
      const body = objectBody(await ctx.body())
      return cleanBillingNote(
        requiredString(body, 'note', { max: 2000 }),
        project.rootPath ?? process.cwd(),
      )
    },
    { ownerOnly: true },
  )

  router.on(
    'POST',
    '/api/time/projects/:projectId/gift',
    async (ctx) => {
      const project = requireBillingProject(ctx.user, ctx.params.projectId)
      const body = objectBody(await ctx.body())
      const plan = agreement(deps.store, project.id)
      const from = requiredString(body, 'range_start')
      if (plan?.mode !== 'replenishing' || from > ownerDay(now()))
        throw new HttpError(422, 'Choose a current or earlier prepaid period.')
      midnight(from)
      const cycle = billingCycle(plan, from)
      const minutes = optionalInt(body, 'minutes')
      const step = project.settings.billing_round_min || DEFAULT_BILLING_ROUND_MIN
      if (minutes === undefined || minutes < 0 || minutes % step !== 0)
        throw new HttpError(422, 'Use increments of ' + step + ' minutes.')
      const label = optionalString(body, 'label', { max: 80 })?.trim() || 'Complimentary time'
      if (minutes && !publicTextPolicy(deps.registry, deps.store, project.id).safe(label))
        throw new HttpError(422, 'Choose a short label without private information.')
      const { result } = await prepareInvoiceInput(
        project,
        { monthly: true, range_start: from, range_end: cycle.to },
        ctx.user,
        true,
      )
      if (!result.ok || !result.revision || result.revision !== body.revision)
        throw new HttpError(409, 'Billing changed. Check the latest balance before gifting time.')
      if (
        listAllProjectInvoices(project.id, project.name).some(
          (i) => (i.presentation?.cycle?.from ?? '') >= from,
        )
      )
        throw new HttpError(409, 'An issued statement already covers this balance.')
      if (minutes > result.invoice.total_minutes)
        throw new HttpError(422, 'Gift only time worked in this period.')
      deps.store.saveOwnerBilling(
        giftKey(project.id, from),
        minutes ? { minutes, label, at: now() } : null,
      )
      return { updated: 1 }
    },
    { ownerOnly: true },
  )

  router.on(
    'POST',
    '/api/time/projects/:projectId/reconcile',
    async (ctx) => {
      const project = requireBillingProject(ctx.user, ctx.params.projectId)
      const body = objectBody(await ctx.body())
      const plan = agreement(deps.store, project.id)
      if (!plan || body.monthly !== true)
        throw new HttpError(422, 'Choose a monthly billing period.')
      const { result } = await prepareInvoiceInput(
        project,
        { range_start: body.range_start, range_end: body.range_end, monthly: true },
        ctx.user,
        true,
      )
      if (!result.ok || !result.workReview || body.revision !== result.revision)
        throw new HttpError(409, 'Billing changed. Refresh to see the current entries.')
      const saved = resolveTime(
        deps.store,
        project.id,
        result.workReview,
        body.entries,
        project.settings.billing_round_min || DEFAULT_BILLING_ROUND_MIN,
        now(),
      )
      if (deps.schedule) {
        const range = billingCycle(plan, requiredString(body, 'range_start'))
        const owner = currentUserIdentity(ctx.user, deps.users?.()).email
        void automaticReview(project.id, () => checkCycle(project, owner, range, plan, now()))
          .then(() => queueDrafts(project.id, owner))
          .catch(() => console.warn('[aico-web] Monthly work review unavailable for', project.id))
      }
      return saved
    },
    { ownerOnly: true },
  )

  function requestedCost(invoice: InvoiceSnapshot, minutes: number) {
    return Math.round((minutes * (invoice.retainer_summary?.overage_rate_cents ?? 0)) / 60)
  }
  function approvedExtra(invoice: InvoiceSnapshot) {
    const rate = invoice.retainer_summary!.overage_rate_cents
    const approval = spending(
      deps.store,
      invoice.project_id,
      invoice.presentation!.cycle!.from,
      rate,
    )
    return approval.extraCents ?? requestedCost(invoice, approval.extraMinutes)
  }
  function readyDraft(
    project: string,
    invoice: InvoiceSnapshot,
    kind: 'invoice' | 'request',
    revision: string,
    body: Record<string, unknown>,
  ) {
    const period = invoice.presentation!.cycle!.from
    if (!deps.draftWork && invoice.line_items.length && !invoice.presentation?.narrative)
      throw new HttpError(
        409,
        'The client summary is awaiting AI review. Refresh Billing before sending.',
      )
    return approvedCopy(
      deps.store,
      draftKey(
        project,
        period,
        kind === 'request' && invoice.presentation!.cycle!.refresh ? 'refresh' : kind,
      ),
      revision,
      body,
    )
  }
  const receiptNotices = new Map<string, Promise<void>>()
  function remindReceipt(id: string, name: string) {
    const current = latestRefresh(deps.store, id)
    if (!current) return
    const key = refreshKey(id, current.id)
    const active = receiptNotices.get(key)
    if (active) return active
    const job = receiptNotice(deps.store, deps.asks, deps.publicHost, id, name)
      .catch(() => console.warn('[aico-web] Could not update the payment reminder for', id))
      .finally(() => receiptNotices.delete(key))
    receiptNotices.set(key, job)
    return job
  }
  router.on(
    'POST',
    '/api/time/projects/:projectId/refresh-receipt',
    async (ctx) => {
      const project = requireBillingProject(ctx.user, ctx.params.projectId)
      if (agreement(deps.store, project.id)?.mode !== 'replenishing')
        throw new HttpError(409, 'Choose a replenishing agreement first.')
      const body = objectBody(await ctx.body())
      const at = body.paidAtLocal === undefined ? now() : ownerLocalTime(body.paidAtLocal)
      if (body.paidAtLocal !== undefined && body.received !== true)
        throw new HttpError(422, 'A receipt time is only for received payments.')
      if (at > now()) throw new HttpError(422, 'Use a receipt time through now.')
      const current = latestRefresh(deps.store, project.id)
      if (body.paidAtLocal !== undefined && current?.paidAt && current.paidAt !== at)
        throw new HttpError(409, 'This receipt is already recorded at a different time.')
      if (
        body.received === true &&
        !current?.paidAt &&
        reconcileProjectInvoiceLocks(project.id, project.name).invoices.some((invoice) =>
          closedReceiptTime(invoice, at),
        )
      )
        throw new HttpError(409, 'This receipt time falls in or before a closed statement.')
      const plan = agreement(deps.store, project.id)!
      if (body.received === true && at < midnight(plan.firstWorkDay ?? plan.first))
        throw new HttpError(422, 'Use a receipt time after the agreement starts.')
      const row = recordReceipt(
        deps.store,
        project.id,
        requiredString(body, 'id'),
        body.received,
        at,
      )
      if (row.status === 'received' && !current?.paidAt)
        deps.store.saveOwnerBilling(
          'skip:' + draftKey(project.id, billingCycle(plan, ownerDay(at)).from, 'refresh'),
          null,
        )
      await remindReceipt(project.id, project.name)
      return row
    },
    { ownerOnly: true },
  )
  async function sendRequest(invoice: InvoiceSnapshot, draft: MailDraft, replace?: string) {
    const { project_id: id } = invoice
    const destination = delivery(deps.store, id)
    const plan = agreement(deps.store, id)
    const range = plan && billingCycle(plan, ownerDay(now()))
    if (!range || range.from !== invoice.presentation?.cycle?.from)
      throw new HttpError(409, 'Requests are only available for the current period.')
    const refresh = invoice.presentation.cycle.refresh
    if (!!refresh !== (plan?.mode === 'replenishing'))
      throw new HttpError(409, 'Check the latest agreement before sending.')
    const key = draftKey(id, range.from, refresh ? 'refresh' : 'request')
    if (!destination.to || !deps.mail || destination.sender !== deps.mail.sender())
      throw new HttpError(409, 'Check the billing recipients and Gmail connection.')
    if (destination.approver && !approvers(id).some((p) => p.email === destination.approver))
      throw new HttpError(409, 'Choose a current project contact to approve extra hours.')
    const request = requestDetails(
      invoice,
      requestedCost(invoice, draft.requestMinutes),
      approvedExtra(invoice),
    )
    const approvalRevision = fingerprint(spending(deps.store, id, range.from, request.rateCents))
    const content = await requestEmail(
      invoice,
      request,
      ownerDay(now()),
      destination.approver ? deps.publicHost : null,
      false,
      draft,
    )
    if (
      now() > range.toMs ||
      JSON.parse(deps.store.ownerBilling(key) ?? 'null')?.version !== draft.version ||
      (refresh && outstanding(latestRefresh(deps.store, id))) ||
      fingerprint(agreement(deps.store, id)) !== fingerprint(plan) ||
      fingerprint(destination) !== fingerprint(delivery(deps.store, id)) ||
      approvalRevision !== fingerprint(spending(deps.store, id, range.from, request.rateCents))
    )
      return
    const sent = await sendOnce(
      deps.store,
      deps.mail,
      id,
      refresh ? 'refresh:' + request.id : 'request:' + range.from,
      destination,
      content,
      now(),
      {
        request,
        approvalRevision,
        approver: destination.approver,
        ...(refresh
          ? { coverage: Object.fromEntries(invoice.line_items.map((l) => [l.entry_id, l.minutes])) }
          : {}),
      },
      refresh ? undefined : replace,
    )
    if (refresh && sent) {
      // Retire the reviewed copy. A second pack requires a new review and send.
      if (JSON.parse(deps.store.ownerBilling(key) ?? 'null')?.version === draft.version)
        deps.store.saveOwnerBilling(key, null)
      await remindReceipt(id, invoice.project_name)
    }
    return sent
  }

  async function reviewedRequest(
    project: ReturnType<typeof requireBillingProject>,
    body: Record<string, unknown>,
    user: RequestUser | undefined,
  ) {
    const { result } = await prepareInvoiceInput(project, body, user, true)
    if (
      !result.ok ||
      result.revision !== body.revision ||
      result.workReview?.narrativePending ||
      result.workReview?.pendingMinutes ||
      result.workReview?.flaggedMinutes ||
      result.blockingCount ||
      result.behindPeers?.length
    )
      throw new HttpError(409, 'Refresh the work summary and check Activity before sending.')
    return result
  }

  router.on(
    'POST',
    '/api/time/projects/:projectId/refresh-delivery',
    async (ctx) => {
      const project = requireBillingProject(ctx.user, ctx.params.projectId)
      if (deps.standby) throw new HttpError(409, 'Confirm delivery on the active hub.')
      const body = objectBody(await ctx.body())
      if (body.confirmed !== true || body.monthly !== true)
        throw new HttpError(422, 'Confirm the delivered work update first.')
      const result = await reviewedRequest(project, body, ctx.user)
      const plan = agreement(deps.store, project.id)
      if (
        plan?.mode !== 'replenishing' ||
        result.invoice.presentation?.cycle?.from !== billingCycle(plan, ownerDay(now())).from
      )
        throw new HttpError(409, 'Check the current refresh period.')
      return confirmRefreshDelivery(deps.store, result.invoice, requiredString(body, 'id'), now())
    },
    { ownerOnly: true },
  )

  router.on(
    'POST',
    '/api/time/projects/:projectId/requests',
    async (ctx) => {
      const project = requireBillingProject(ctx.user, ctx.params.projectId)
      const body = objectBody(await ctx.body())
      const result = await reviewedRequest(project, body, ctx.user)
      const status = await sendRequest(
        result.invoice,
        readyDraft(project.id, result.invoice, 'request', result.revision, body),
        optionalString(body, 'replace'),
      )
      if (!status)
        throw new HttpError(409, 'The request changed or was already sent. Refresh the overview.')
      const cycle = result.invoice.presentation!.cycle!
      await closeDraft(project.id, cycle.from, cycle.refresh ? 'refresh' : 'request', 'done')
      return { status }
    },
    { ownerOnly: true },
  )

  // A link can be opened by a mail scanner. Only a signed-in project contact
  // can make a decision, and only via an explicit POST on the open period.
  for (const method of ['GET', 'POST'])
    router.on(
      method,
      '/api/time/projects/:projectId/requests/:id',
      async (ctx) => {
        const body = method === 'POST' ? objectBody(await ctx.body()) : undefined
        const cents = body ? optionalInt(body, 'cents') : undefined
        if (body && (cents === undefined || cents < 0 || cents > MAX_EXPENSE_CENTS))
          throw new HttpError(422, 'Enter a valid dollar amount.')
        const project = requireBillingProject(ctx.user, ctx.params.projectId)
        const plan = agreement(deps.store, project.id)
        if (!plan) throw new HttpError(404, 'Billing period not found.')
        const cycle = billingCycle(plan, ownerDay(now()))
        const test = /^test-(\d+)$/.exec(ctx.params.id)
        const decision = cents !== undefined ? { cents, at: now() } : undefined
        if (test && ctx.user?.role === 'owner') {
          const { result } = await prepareInvoiceInput(
            project,
            { range_start: cycle.from, range_end: cycle.to },
            ctx.user,
            true,
          )
          if (!result.ok) throw new HttpError(409, 'Refresh the work summary before testing.')
          return {
            ...requestDetails(result.invoice, Number(test[1]), approvedExtra(result.invoice)),
            test: true,
            decision,
          }
        }
        const refresh = plan.mode === 'replenishing'
        const key = refresh
          ? refreshKey(project.id, ctx.params.id)
          : requestKey(project.id, cycle.from)
        const saved = JSON.parse(deps.store.ownerBilling(key) ?? 'null') as RequestRecord | null
        const email = ctx.user?.email
        if (
          !email ||
          ctx.user?.mode !== 'cloudflare-access' ||
          !isCollaborator(ctx.user) ||
          !saved?.request ||
          saved.request.id !== ctx.params.id ||
          saved.approver !== email ||
          delivery(deps.store, project.id).approver !== email
        )
          throw new HttpError(
            403,
            'Use the invited account and the latest approval link for this period.',
          )
        const { request } = saved
        if (refresh) {
          const row = latestRefresh(deps.store, project.id)
          if (!row || row.id !== request.id || !request.refresh || row.status === 'withdrawn')
            throw new HttpError(409, 'This refresh has closed. Use the latest request.')
          if (decision && decision.cents !== 0 && decision.cents !== row.cents)
            throw new HttpError(422, 'Approve the amount shown or decline this refresh.')
          if (request.decision) {
            if (decision && decision.cents !== request.decision.cents)
              throw new HttpError(409, 'A decision is already recorded for this refresh.')
            return request
          }
          if (row.status === 'received')
            throw new HttpError(409, 'Payment has already been received.')
          if (!decision) return request
          request.decision = decision
          deps.store.saveOwnerBilling(key, saved)
          await remindReceipt(project.id, project.name)
          deps.reminder?.(
            project.id,
            key + ':decision',
            decision.cents
              ? 'The client approved one ' +
                  money(row.cents) +
                  ' refresh. Confirm receipt in Billing only after payment arrives.'
              : 'The client declined the refresh. Your prepaid balance is unchanged.',
          )
          return request
        }
        if (request.decision) {
          if (decision && decision.cents !== request.decision.cents)
            throw new HttpError(
              409,
              'A decision is already recorded. Ask for a new request to change it.',
            )
          return request
        }
        const approval = spending(deps.store, project.id, cycle.from, request.rateCents)
        if (
          request.through !== cycle.to ||
          includedMinutes(project.settings) !== request.includedMinutes ||
          rateFor(project.settings) !== request.rateCents ||
          saved.approvalRevision !== fingerprint(approval)
        )
          throw new HttpError(
            409,
            'The billing terms or approval changed. Ask for an updated request.',
          )
        const current =
          approval.extraCents ?? Math.round((approval.extraMinutes * request.rateCents) / 60)
        request.approvedCents = current
        if (!decision) return request
        if (decision.cents && decision.cents < current)
          throw new HttpError(
            422,
            'Choose a total at least as high as the current limit or decline the increase.',
          )
        deps.store.syncHandle().transaction(() => {
          if (decision.cents > current)
            recordApproval(
              deps.store,
              project.id,
              cycle.from,
              request.rateCents,
              {
                extraCents: decision.cents,
                expenseCents: approval.expenseCents,
                note:
                  'Confirmed by ' +
                  email +
                  ' on ' +
                  ownerDay(decision.at) +
                  ' for this period only.',
              },
              decision.at,
            )
          request.decision = decision
          deps.store.saveOwnerBilling(key, saved)
        })
        deps.reminder?.(
          project.id,
          key + ':' + request.id,
          !decision.cents
            ? 'The client declined extra hours. The current limit remains ' + money(current) + '.'
            : 'The client confirmed a limit of ' +
                money(decision.cents) +
                ' for extra work this period.',
        )
        return request
      },
      { collaborator: true },
    )

  async function closeDraft(
    id: string,
    period: string,
    kind: 'request' | 'invoice' | 'review' | 'refresh',
    how: 'done' | 'withdraw',
  ) {
    const key = draftKey(id, period, kind)
    if (!deps.store.ownerBilling('notice:' + key)) return
    await finishDraftNotice(deps.store, deps.asks, key, how).catch(() =>
      console.warn('[aico-web] Billing notice still open for', id),
    )
  }

  function draftInput(
    project: ReturnType<typeof requireBillingProject>,
    invoice: InvoiceSnapshot,
    revision: string,
    kind: 'invoice' | 'request',
  ) {
    return {
      store: deps.store,
      invoice,
      revision,
      kind,
      cwd: project.rootPath,
      reviewer: deps.mailReviewer,
      automaticReview: !deps.standby,
      approvedCents: approvedExtra(invoice),
      link: kind === 'request' && !!deps.publicHost && !!delivery(deps.store, project.id).approver,
    }
  }
  router.on(
    'POST',
    '/api/time/projects/:projectId/mail-draft',
    async (ctx) => {
      const project = requireBillingProject(ctx.user, ctx.params.projectId)
      const body = objectBody(await ctx.body())
      const kind = body.kind
      const plan = agreement(deps.store, project.id)
      if (!plan || (kind !== 'invoice' && kind !== 'request'))
        throw new HttpError(422, 'Choose a monthly billing draft.')
      const { result } = await prepareInvoiceInput(project, body, ctx.user, true)
      if (!result.ok || result.revision !== body.revision)
        throw new HttpError(409, 'Billing changed. Refresh the draft to see the latest hours.')
      const invoice = result.invoice
      const cycle = invoice.presentation!.cycle!
      if (kind === 'request' && billingCycle(plan, ownerDay(now())).from !== cycle.from)
        throw new HttpError(409, 'Extra hours requests apply to the current period only.')
      const input = draftInput(project, invoice, result.revision, kind)
      const draft = await editDraft(input, body)
      if (body.action === 'dismiss' && kind === 'request') {
        const which = cycle.refresh ? 'refresh' : kind
        deps.store.saveOwnerBilling('skip:' + draftKey(project.id, cycle.from, which), true)
        await closeDraft(project.id, cycle.from, which, 'withdraw')
      }
      if (body.action === 'test') {
        const sender = deps.mail?.sender()
        if (!sender || !deps.mail || sender !== currentUserIdentity(ctx.user, deps.users?.()).email)
          throw new HttpError(409, 'Connect your own Gmail account before sending a test.')
        const provisional = !!(
          result.workReview?.narrativePending ||
          result.workReview?.pendingMinutes ||
          result.workReview?.flaggedMinutes ||
          result.blockingCount
        )
        const content =
          kind === 'request'
            ? await requestEmail(
                invoice,
                requestDetails(
                  invoice,
                  requestedCost(invoice, draft.requestMinutes),
                  approvedExtra(invoice),
                ),
                ownerDay(now()),
                input.link ? deps.publicHost : null,
                true,
                draft,
                provisional,
              )
            : {
                message: draft.message,
                filename: invoice.retainer_summary?.prepaid ? 'statement.pdf' : 'invoice.pdf',
                pdf: await billingPdf(invoice, 'invoice', ownerDay(now()), provisional),
              }
        try {
          await deps.mail.send(sender, { ...content, subject: '[TEST] ' + draft.subject })
        } catch {
          throw new HttpError(
            502,
            'Test delivery unconfirmed. Check Sent in Gmail before trying again.',
          )
        }
      }
      return draft
    },
    { ownerOnly: true },
  )

  // Use the existing owner maintenance tick. Keep drafts dynamic and unnumbered
  // until the owner issues the reviewed statement, even if a reminder is missed.
  const preparing = new Map<string, Promise<void>>()
  deps.schedule?.(queueDrafts)
  function queueDrafts(id: string, owner: string) {
    const active = preparing.get(id)
    if (active) return active
    const run = prepareMonthlyDrafts(id, owner).finally(() => preparing.delete(id))
    preparing.set(id, run)
    return run
  }
  async function prepareMonthlyDrafts(id: string, owner: string) {
    const plan = agreement(deps.store, id)
    const today = ownerDay(now())
    if (!plan || today < plan.first) return
    const project = requireBillingProject(undefined, id)
    const refresh = plan.mode === 'replenishing'
    if (refresh) await remindReceipt(id, project.name)
    const requestKind = refresh ? 'refresh' : 'request'
    const names = new Map([[owner, currentUserIdentity(undefined, deps.users?.()).name]])
    const invoices = listAllProjectInvoices(id, project.name)
    for (const offset of [-1, 0]) {
      const range = billingCycle(plan, today, offset)
      const prefix = 'cycle-notice:' + id + ':' + range.from + ':'
      const note = (event: string, message: string) => {
        const key = prefix + event
        if (!deps.reminder || deps.store.ownerBilling(key)) return
        deps.reminder(id, key, message)
        deps.store.saveOwnerBilling(key, today)
      }
      if (
        range.from < plan.first ||
        invoices.some((v) => v.presentation?.cycle?.from === range.from)
      )
        continue
      const materializedAfter = now()
      await materializeProjectRange(
        project,
        range.fromIso,
        range.toIso,
        range.fromMs,
        range.toMs,
        names,
      )
      // Classify each changed, closed interval once. Prose for the whole period
      // only earns its cost at close, at a request threshold or on explicit demand.
      const review = async (summary: boolean) => {
        try {
          await automaticReview(id, () =>
            checkCycle(project, owner, range, plan, materializedAfter, summary),
          )
        } catch {
          console.warn('[aico-web] Monthly work review unavailable for', id)
        }
      }
      await review(offset === -1)
      const captured = () =>
        prepareInvoiceInput(
          project,
          { range_start: range.from, range_end: range.to },
          undefined,
          'captured',
        )
      let { result } = await captured()
      if (!result.ok) continue
      const destination = delivery(deps.store, id)
      const options = destination.overage
      const burn = result.invoice.retainer_summary
      const approved = spending(deps.store, id, range.from, rateFor(project.settings))
      const kind = offset === -1 ? 'invoice' : 'request'
      const key = draftKey(id, range.from, kind === 'request' ? requestKind : kind)
      const alreadyPrepared = () =>
        deps.store.ownerBilling('skip:' + key) || deps.store.ownerBilling('notice:' + key)
      if (
        kind === 'request' &&
        result.invoice.expenses_cents > Math.max(plan.expenseLimit, approved.expenseCents)
      )
        note('costs', 'Project expenses exceed the recorded approval.')
      if (kind === 'request') {
        const latest = refresh ? latestRefresh(deps.store, id) : undefined
        if (
          !options.enabled &&
          burn &&
          burn.used_minutes >= burn.available_minutes * policy.retainerWarningFraction
        )
          note(
            'hours',
            'Check the remaining retainer hours and any extra time approved for this period.',
          )
        if (
          !options.enabled ||
          !burn ||
          (!refresh && (!burn.available_minutes || !burn.used_minutes)) ||
          (options.startFrom && range.from < options.startFrom) ||
          (!refresh && (approved.extraCents ?? approved.extraMinutes) > 0) ||
          burn.remaining_minutes > options.remainingMinutes ||
          (refresh
            ? outstanding(latest) ||
              (latest &&
                latest.at >= range.fromMs &&
                (latest.remainingMinutes ?? 0) <= options.remainingMinutes &&
                (latest.status === 'declined' || latest.status === 'withdrawn'))
            : deps.store.ownerBilling(requestKey(id, range.from)))
        ) {
          await closeDraft(id, range.from, requestKind, 'withdraw')
          if (!result.workReview?.flaggedMinutes) await closeDraft(id, range.from, 'review', 'done')
          continue
        }
        if (
          !alreadyPrepared() &&
          !result.workReview?.flaggedMinutes &&
          (result.workReview?.pendingMinutes || result.workReview?.narrativePending)
        ) {
          await review(true)
          result = (await captured()).result
          if (!result.ok) continue
        }
      }
      if (deps.asks && deps.publicHost && result.workReview?.flaggedMinutes) {
        await closeDraft(id, range.from, requestKind, 'withdraw')
        await closeDraft(id, range.from, 'invoice', 'withdraw')
        await draftNotice(deps.store, deps.asks, deps.publicHost, result.invoice, 'review', true)
        continue
      }
      await closeDraft(id, range.from, 'review', 'done')
      const held = !!(
        result.workReview?.narrativePending ||
        result.workReview?.pendingMinutes ||
        result.workReview?.flaggedMinutes ||
        result.blockingCount ||
        result.behindPeers?.length
      )
      if (kind === 'invoice') {
        await closeDraft(id, range.from, requestKind, 'withdraw')
        if (!destination.enabled || !deps.asks || !deps.publicHost) {
          note(
            'review',
            held
              ? 'Your monthly invoice needs a time review.'
              : 'Your monthly invoice is ready for review.',
          )
          continue
        }
      }
      if (alreadyPrepared()) continue
      await editDraft(draftInput(project, result.invoice, result.revision, kind), {
        action: 'open',
      })
      if (deps.asks && deps.publicHost)
        await draftNotice(deps.store, deps.asks, deps.publicHost, result.invoice, kind, held)
      else
        note(
          'draft',
          'Your email draft is ready for review. Open Billing to check it before sending.',
        )
    }
  }

  const deliverInvoice = async (
    invoice: InvoiceSnapshot,
    destination: ReturnType<typeof delivery>,
    copy: MailDraft,
  ) => {
    if (!destination.enabled || !invoice.presentation?.cycle) return
    try {
      if (!deps.mail || destination.sender !== deps.mail.sender())
        throw new Error('Sender unavailable')
      const pdf = await billingPdf(invoice, 'invoice', ownerDay(now()))
      await sendOnce(
        deps.store,
        deps.mail,
        invoice.project_id,
        invoice.id,
        destination,
        {
          pdf,
          subject: copy.subject,
          filename: invoice.retainer_summary?.prepaid ? 'statement.pdf' : 'invoice.pdf',
          message: copy.message,
        },
        now(),
      )
    } catch {
      deps.store.saveOwnerBilling('sent:' + invoice.project_id + ':' + invoice.id, {
        project: invoice.project_id,
        id: invoice.id,
        to: destination.to,
        at: now(),
        status: 'unconfirmed',
      })
    }
  }
  router.on(
    'POST',
    '/api/time/projects/:projectId/document',
    async (ctx) => {
      const project = requireBillingProject(ctx.user, ctx.params.projectId)
      const body = objectBody(await ctx.body())
      const kind = requiredString(body, 'kind')
      if (
        kind !== 'progress' &&
        kind !== 'draft' &&
        kind !== 'invoice' &&
        kind !== 'request' &&
        kind !== 'issue-preview'
      )
        throw new HttpError(422, 'Choose a billing document.')
      let invoice: InvoiceSnapshot
      let provisional = false
      if (kind === 'invoice') {
        const saved = listAllProjectInvoices(project.id, project.name).find((i) => i.id === body.id)
        if (!saved?.presentation?.cycle) throw new HttpError(404, 'Invoice not found.')
        invoice = saved
      } else {
        if (!agreement(deps.store, project.id))
          throw new HttpError(422, 'Set the billing cycle first.')
        const { result } = await prepareInvoiceInput(project, body, ctx.user, true)
        if (!result.ok || result.revision !== body.revision)
          throw new HttpError(409, 'Work changed. Refresh your overview before exporting.')
        provisional = Boolean(
          result.workReview?.narrativePending ||
            result.workReview?.pendingMinutes ||
            result.workReview?.flaggedMinutes ||
            result.blockingCount,
        )
        invoice = result.invoice
        if (kind === 'issue-preview' && invoice.presentation!.cycle!.to >= ownerDay(now()))
          throw new HttpError(409, 'This period is open. Preview the draft invoice instead.')
      }
      if (kind === 'request' && body.test !== true)
        throw new HttpError(422, 'Only test requests can be sent here.')
      const request =
        kind === 'request'
          ? await requestEmail(
              invoice,
              requestDetails(
                invoice,
                requestedCost(invoice, requestedMinutes(body)),
                approvedExtra(invoice),
              ),
              ownerDay(now()),
              delivery(deps.store, project.id).approver ? deps.publicHost : null,
              true,
            )
          : null
      const pdf =
        request?.pdf ??
        (await billingPdf(
          invoice,
          kind === 'request' ? 'progress' : kind === 'issue-preview' ? 'invoice' : kind,
          ownerDay(now()),
          provisional,
        ))
      const filename = kind + '-' + invoice.presentation?.cycle?.from + '.pdf'
      if (body.test === true) {
        const sender = deps.mail?.sender()
        const me = currentUserIdentity(ctx.user, deps.users?.())
        if (!deps.mail || !sender || sender !== me.email)
          throw new HttpError(409, 'Connect your own Gmail account before sending a test.')
        try {
          await deps.mail.send(
            sender,
            request
              ? { ...request, subject: '[TEST] ' + request.subject }
              : {
                  pdf,
                  filename,
                  subject:
                    '[TEST] ' +
                    project.name +
                    ' ' +
                    (kind === 'progress' ? 'work progress' : 'invoice'),
                  message: 'Test copy for your review only. No payment requested.',
                },
          )
        } catch {
          throw new HttpError(
            502,
            'Test delivery unconfirmed. Check Sent in Gmail before trying again.',
          )
        }
        return { to: sender }
      }
      ctx.res.setHeader('Content-Type', 'application/pdf')
      ctx.res.setHeader('Content-Disposition', 'attachment; filename="' + filename + '"')
      ctx.res.setHeader('Cache-Control', 'no-store')
      ctx.res.end(pdf)
      return RAW
    },
    { ownerOnly: true },
  )

  /** Dry-run invoice preview & peer watermark validation (persists nothing). */
  router.on(
    'POST',
    '/api/time/projects/:projectId/invoices/preview',
    async (ctx) => {
      const project = requireBillingProject(ctx.user, ctx.params.projectId)
      const body = objectBody(await ctx.body())
      const { result } = await prepareInvoiceInput(project, body, ctx.user, true)
      // Preview may have found new or extended sessions that only existed
      // inside the dry run. Don't offer a save against an older row.
      if ('pending' in result && result.pending) {
        for (const row of result.pending.entries) {
          const saved = deps.store.getTimeEntry(row.id)
          if (
            !saved ||
            saved.started_at !== row.started_at ||
            saved.ended_at !== row.ended_at ||
            effectiveMinutes(saved) !== row.minutes ||
            (saved.status === 'approved') !== row.approved
          )
            row.needsRefresh = true
        }
      }
      if (!result.ok) {
        return result
      }
      return {
        ok: true,
        invoice: result.invoice,
        draftInvoice: result.draftInvoice,
        behindPeers: result.behindPeers,
        reviewCount: result.reviewCount,
        draftCount: result.draftCount,
        blockingCount: result.blockingCount,
        workReview: result.workReview,
        approvedOutcomes: result.approvedOutcomes,
        pending: result.pending,
        revision: result.revision,
      }
    },
    { ownerOnly: true },
  )

  /** Issue an immutable frozen-snapshot invoice and lock its time entries as `invoiced`. */
  router.on(
    'POST',
    '/api/time/projects/:projectId/invoices',
    async (ctx) => {
      const project = requireBillingProject(ctx.user, ctx.params.projectId)
      const body = objectBody(await ctx.body())
      const { result, hubPrefix, year, seq } = await prepareInvoiceInput(project, body, ctx.user)

      if (!result.ok) {
        if (result.error === 'peer_watermark_behind') {
          sendJson(ctx.res, 409, {
            error: 'peer_watermark_behind',
            detail:
              'Cannot close billing period until every contributing collaborator has synced past period end',
            range_end: result.range_end,
            peers: result.peers,
          })
          return RAW
        }
        if (result.error === 'entries_already_invoiced') {
          sendJson(ctx.res, 409, {
            error: 'entries_already_invoiced',
            detail: 'One or more selected time entries are already invoiced',
            entry_ids: result.entry_ids,
          })
          return RAW
        }
        if (result.error === 'expenses_already_invoiced') {
          sendJson(ctx.res, 409, {
            error: 'expenses_already_invoiced',
            detail: 'One or more selected expenses are already invoiced',
            expense_ids: result.expense_ids,
          })
          return RAW
        }
        if (result.error === 'retainer_already_invoiced') {
          sendJson(ctx.res, 409, {
            error: 'retainer_already_invoiced',
            detail: result.detail,
            months: result.months,
          })
          return RAW
        }
        if (result.error === 'recurring_expense_already_invoiced') {
          sendJson(ctx.res, 409, {
            error: 'recurring_expense_already_invoiced',
            detail: result.detail,
            template_ids: result.template_ids,
            months: result.months,
          })
          return RAW
        }
        if (result.error === 'no_billable_entries') {
          sendJson(ctx.res, 422, {
            error: 'no_billable_entries',
            detail: 'No billable time entries, retainer, or expenses match this billing period',
          })
          return RAW
        }
        sendJson(ctx.res, 422, { error: result.error, detail: result.detail })
        return RAW
      }

      const { invoice, line_items_json, retainer_json, expenses_json, meta_json, client_json } =
        result
      const destination = delivery(deps.store, project.id)
      const sending = body.approveSend === true
      if (
        sending &&
        (!invoice.presentation?.cycle ||
          !destination.enabled ||
          !destination.to ||
          !deps.mail ||
          destination.sender !== deps.mail.sender())
      )
        throw new HttpError(409, 'Check the invoice recipients and Gmail connection.')
      const copy = sending
        ? readyDraft(project.id, invoice, 'invoice', result.revision, body)
        : undefined
      const entryIds = invoice.line_items.map((item) => item.entry_id)
      const expenseIds = invoice.expense_lines
        .map((item) => item.expense_id)
        .filter((id): id is string => typeof id === 'string' && id.length > 0)

      const period = invoice.presentation?.cycle
      const through = period?.refresh ? period.to : ownerDay(now())
      // Preparation can yield while two requests are in flight. Recheck immediately
      // before the synchronous invoice transaction so one hub cannot spend credit twice.
      if (
        invoice.expense_credit_cents &&
        invoice.expense_credit_cents >
          expenseCredit(
            expenseReceipts(deps.store, project.id).filter((r) => r.received_on <= through),
            reconcileProjectInvoiceLocks(project.id, project.name).invoices,
          )
      )
        throw new HttpError(409, 'Expense funds changed. Check the updated preview before issuing.')
      try {
        deps.store.createInvoice(
          {
            id: invoice.id,
            number: invoice.number,
            projectId: invoice.project_id,
            clientJson: client_json,
            rangeStart: invoice.range_start,
            rangeEnd: invoice.range_end,
            lineItemsJson: line_items_json,
            retainerCents: invoice.retainer_cents,
            laborCents: invoice.labor_cents,
            expensesCents: invoice.expenses_cents,
            discountCents: invoice.discount_cents,
            totalCents: invoice.total_cents,
            expenseCreditCents: invoice.expense_credit_cents,
            expenseCreditThrough: through,
            retainerJson: retainer_json,
            expensesJson: expenses_json,
            // Freeze the grouping on the private invoice row, outside the
            // shared snapshot and both client documents.
            metaJson: result.workReview?.breakdown
              ? JSON.stringify({
                  ...JSON.parse(meta_json),
                  workBreakdown: result.workReview.breakdown,
                  workspaceEvidence: result.workspaceEvidence,
                })
              : meta_json,
            subtotalCents: invoice.subtotal_cents,
            totalMinutes: invoice.total_minutes,
            issuedBy: invoice.issued_by,
            issuedAt: invoice.issued_at,
            hubPrefix,
            year,
            seq,
          },
          entryIds,
          expenseIds,
        )
      } catch (error) {
        if (error instanceof BillingConflictError) {
          sendJson(ctx.res, 409, {
            error: error.code,
            detail: error.message,
            ...(error.details.entryIds ? { entry_ids: error.details.entryIds } : {}),
            ...(error.details.expenseIds ? { expense_ids: error.details.expenseIds } : {}),
            ...(error.details.months ? { months: error.details.months } : {}),
            ...(error.details.templateIds ? { template_ids: error.details.templateIds } : {}),
          })
          return RAW
        }
        throw new HttpError(409, (error as Error).message)
      }

      // Mirror BOTH locked time entries AND locked project expenses alongside the frozen invoice.
      for (const entryId of entryIds) {
        const lockedEntry = deps.store.getTimeEntry(entryId)
        if (lockedEntry) await mirrorEntryToStateRepo(lockedEntry)
      }
      for (const expId of expenseIds) {
        const lockedExp = deps.store.getProjectExpense(expId)
        if (lockedExp) await mirrorExpenseToStateRepo(lockedExp)
      }

      // Mirror frozen invoice snapshot to Option 2 `aico-collab-state` when configured.
      if (deps.collabStateSync?.configured) {
        await deps.collabStateSync
          .writeInvoice(invoice.project_id, invoice.id, {
            ...invoice,
            ...(invoice.presentation?.cycle?.refresh && {
              presentation: {
                ...invoice.presentation,
                cycle: {
                  ...invoice.presentation.cycle,
                  payments: undefined,
                  expensePayments: undefined,
                  expenseCreditBefore: undefined,
                },
              },
              ...(invoice.retainer_summary?.gift && {
                retainer_summary: {
                  ...invoice.retainer_summary,
                  gift: { ...invoice.retainer_summary.gift, before_overage_minutes: undefined },
                },
              }),
            }),
            // Public payee and payment instructions stay on owner hubs. The shared
            // mirror preserves the frozen financial claims and entry locks.
            billing_profile: undefined,
            // Expense payments are private owner records. The shared claim keeps
            // the original charge total and reveals no payment or balance.
            expense_credit_cents: undefined,
            owner_invoice_sync_required: true,
            total_cents: invoice.total_cents + (invoice.expense_credit_cents ?? 0),
            invoice_number: invoice.number,
            period_start: invoice.range_start,
            period_end: invoice.range_end,
            lines: [...invoice.line_items],
          })
          .catch(() => {
            // Calm off: local immutable invoice row is already committed.
          })
      }

      if (copy) await deliverInvoice(invoice, destination, copy)
      if (invoice.presentation?.cycle)
        await closeDraft(project.id, invoice.presentation.cycle.from, 'invoice', 'done')
      return {
        invoice: result.workReview?.breakdown
          ? { ...invoice, workBreakdown: result.workReview.breakdown }
          : invoice,
      }
    },
    { ownerOnly: true },
  )
  return {
    store: deps.store,
    registry: deps.registry,
    project: (ctx) => requireBillingProject(ctx.user, ctx.params.projectId).id,
    rate: (id) => projectEffectiveRate(deps.store.getProjectSettings(id)!).effective_rate_cents,
    invoices: listAllProjectInvoices,
    ensurePrivateInvoices,
    now,
  }
}
