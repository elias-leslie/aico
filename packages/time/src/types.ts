export const DEFAULT_IDLE_MIN = 5
export const DEFAULT_ROUND_MIN = 15

export const ACTIVITY_EVENT_KINDS = [
  'ws_input',
  'ws_visible',
  'chat_send',
  'ask_answered',
  'change_review',
  'git_commit',
] as const

export type ActivityEventKind = (typeof ACTIVITY_EVENT_KINDS)[number]

export type TimeEntryStatus = 'draft' | 'approved' | 'invoiced'
export type TimeEntrySource = 'auto' | 'agent' | 'manual'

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
  notes?: string | null
}

export interface InvoiceLineItem {
  readonly entry_id: string
  readonly date: string
  readonly started_at: string
  readonly ended_at: string
  readonly user_email: string
  readonly user_name: string
  readonly source: TimeEntrySource
  readonly note: string
  readonly raw_minutes: number
  readonly billable_minutes: number
  readonly adjustment_min: number
  readonly minutes: number
  readonly rate_cents: number
  readonly amount_cents: number
}

export interface InvoicePersonSummary {
  readonly user_email: string
  readonly user_name: string
  readonly minutes: number
  readonly rate_cents: number
  readonly subtotal_cents: number
  readonly entry_count: number
}

export interface InvoiceSnapshot {
  readonly schema_version: 1
  readonly id: string
  readonly number: string
  readonly hub_id: string
  readonly project_id: string
  readonly project_name: string
  readonly client: Readonly<InvoiceClientSnapshot>
  readonly range_start: string
  readonly range_end: string
  readonly line_items: readonly InvoiceLineItem[]
  readonly by_person: readonly InvoicePersonSummary[]
  readonly total_minutes: number
  readonly subtotal_cents: number
  readonly currency: string
  readonly issued_by: string
  readonly issued_at: string
  readonly watermarks_checked: Readonly<Record<string, string>>
}

export interface BuildInvoiceInput {
  hubId: string
  seq: number
  project: { id: string; name: string }
  client: string | InvoiceClientSnapshot | null
  range: { start: string; end: string }
  entries: readonly TimeEntryRecord[]
  /** Hourly rates in major currency units (e.g. dollars/hour), keyed by email or `'default'`. */
  rates: Readonly<Record<string, number>>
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
      readonly line_items_json: string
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
      readonly error: 'no_billable_entries'
    }
  | {
      readonly ok: false
      readonly error: 'invalid_range'
      readonly detail: string
    }
