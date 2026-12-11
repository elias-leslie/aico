// Client API & formatting helpers for P6 Client Time Tracking & PDF Invoicing.

import { apiFetch } from '@/lib/api-fetch'

export type ActivityEventKind =
  | 'ws_input'
  | 'ws_visible'
  | 'chat_send'
  | 'ask_answered'
  | 'change_review'
  | 'git_commit'

export type TimeEntryStatus = 'draft' | 'approved' | 'invoiced'
export type TimeEntrySource = 'auto' | 'agent' | 'manual'

export interface TimeEntryView {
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

export interface ProjectTimeResponse {
  project_id: string
  project_name: string
  billing: {
    enabled: boolean
    client: string | null
    rates: Record<string, number>
    round_min: number
    idle_min: number
  }
  range: { from: string; to: string }
  is_owner: boolean
  current_user: { email: string; name: string }
  people: TimePerson[]
  entries: TimeEntryView[]
  agent_hours: AgentHoursDay[]
  totals: {
    billable_minutes: number
    draft_minutes: number
    approved_minutes: number
    invoiced_minutes: number
    unattended_agent_minutes: number
    billable_cents: number
  }
  watermarks: Record<
    string,
    { person_id: string; host: string; synced_at: string | null }
  >
}

export interface TodayTimeBlock {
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
  schema_version: 1
  id: string
  number: string
  hub_id: string
  project_id: string
  project_name: string
  client: InvoiceClientSnapshot
  range_start: string
  range_end: string
  line_items: InvoiceLineItem[]
  by_person: InvoicePersonSummary[]
  total_minutes: number
  subtotal_cents: number
  currency: string
  issued_by: string
  issued_at: string
  watermarks_checked: Record<string, string>
}

export type InvoicePreviewResult =
  | { ok: true; invoice: InvoiceSnapshot }
  | {
      ok: false
      error: 'peer_watermark_behind'
      range_end: string
      peers: BehindPeer[]
    }
  | { ok: false; error: 'entries_already_invoiced'; entry_ids: string[] }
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
    }

export interface CreateTimeEntryInput {
  started_at: string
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
  adjustment_min?: number
  billable?: boolean
  note?: string
  status?: 'draft' | 'approved'
}

export interface InvoiceRequestInput {
  range_start: string
  range_end: string
  people?: string[]
  entry_ids?: string[]
  include_drafts?: boolean
  client?: Partial<InvoiceClientSnapshot>
}

// -- Formatting helpers ------------------------------------------------------

export function formatDuration(minutes: number): string {
  const safe = Math.max(0, Math.round(minutes))
  const hours = Math.floor(safe / 60)
  const mins = safe % 60
  return `${hours}h ${String(mins).padStart(2, '0')}m`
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
  options: { from?: string; to?: string; person?: string } = {},
): Promise<ProjectTimeResponse> {
  const params = new URLSearchParams()
  if (options.from) params.set('from', options.from)
  if (options.to) params.set('to', options.to)
  if (options.person) params.set('person', options.person)
  const qs = params.toString()
  return apiFetch<ProjectTimeResponse>(
    `/api/time/projects/${encodeURIComponent(projectId)}${qs ? `?${qs}` : ''}`,
    undefined,
    'Couldn’t load time entries',
  )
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
    }
  }
  return { ok: true, invoice: payload.invoice as InvoiceSnapshot }
}
