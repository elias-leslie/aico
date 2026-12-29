// The web app's own state (node:sqlite): which project each session it
// started belongs to, grouped as a project tab (a shell and an agent session
// toggled by `active_mode`), and each project's tab settings. Tether owns the
// sessions; losing this file loses only that grouping, never a session.
//
// Schema 2 makes this state syncable between doors: tabs, links and project
// settings carry the sync columns (`sync_at` is the hybrid-clock stamp, with
// `origin`, `prev`, `prev_origin`, `deleted`, `seq`), a delete is a tombstone that reads
// filter out, and `session_seen` carries `seq` (it merges by max). Nothing is
// deleted physically except by tombstone cleanup (sync/engine.ts).

import { createHash, randomUUID } from 'node:crypto'
import { baseOf, metaClock } from '@aico/shared/hlc'
import type { MonitorConfig, Observation } from '@aico/shared/monitors'
import { type Database, openPrivateDb, readMeta, writeMeta } from '@aico/store'
import {
  type BillingDiscount,
  calendarMonthsInRange,
  type ExpenseStatus,
  type RecurringExpenseTemplate,
} from '@aico/time'
import { hostNameFrom } from './config'
import type { SyncHandle } from './sync/engine'
import { WEB_SYNC_TABLES } from './sync/registry'

export function deterministicAutoEntryId(
  projectId: string,
  userEmail: string,
  sourceRef: string,
): string {
  const digest = createHash('sha256')
    .update(
      `${projectId.trim().toLowerCase()}\0${userEmail.trim().toLowerCase()}\0${sourceRef.trim()}`,
    )
    .digest('hex')
    .slice(0, 24)
  return `auto-${digest}`
}

export class BillingConflictError extends Error {
  constructor(
    public readonly code:
      | 'entries_already_invoiced'
      | 'expenses_already_invoiced'
      | 'retainer_already_invoiced'
      | 'recurring_expense_already_invoiced',
    message: string,
    public readonly details: {
      entryIds?: string[]
      expenseIds?: string[]
      months?: string[]
      templateIds?: string[]
    } = {},
  ) {
    super(message)
    this.name = 'BillingConflictError'
  }
}

export interface AutoUpsertResult {
  entry: TimeEntryRow
  changed: boolean
  tombstoned: boolean
  superseded: TimeEntryRow[]
}

/** Extract claimed retainer months and per-template recurring months from an InvoiceRow. */
function extractInvoiceMonthlyClaims(row: {
  range_start: string
  range_end: string
  retainer_cents: number
  retainer_json: string | null
  expenses_json: string
  meta_json: string | null
}): {
  retainerMonths: string[]
  recurringMonths: Map<string, Set<string>>
} {
  const fallbackMonths = calendarMonthsInRange(row.range_start, row.range_end)
  const retainerMonthSet = new Set<string>()
  const recurringMonths = new Map<string, Set<string>>()

  const addRecurring = (tplId: string, month: string) => {
    const cleanId = tplId.trim()
    const cleanMonth = month.trim()
    if (!cleanId || !/^\d{4}-(?:0[1-9]|1[0-2])$/.test(cleanMonth)) return
    let set = recurringMonths.get(cleanId)
    if (!set) {
      set = new Set<string>()
      recurringMonths.set(cleanId, set)
    }
    set.add(cleanMonth)
  }

  let hasExplicitRetainerMonths = false
  if (row.meta_json) {
    try {
      const meta = JSON.parse(row.meta_json) as Record<string, unknown>
      if (Array.isArray(meta.retainer_months)) {
        for (const m of meta.retainer_months) {
          if (typeof m === 'string' && /^\d{4}-(?:0[1-9]|1[0-2])$/.test(m.trim())) {
            retainerMonthSet.add(m.trim())
            hasExplicitRetainerMonths = true
          }
        }
      }
      if (
        meta.recurring_expense_months &&
        typeof meta.recurring_expense_months === 'object' &&
        !Array.isArray(meta.recurring_expense_months)
      ) {
        for (const [tplId, months] of Object.entries(
          meta.recurring_expense_months as Record<string, unknown>,
        )) {
          if (Array.isArray(months)) {
            for (const m of months) {
              if (typeof m === 'string') addRecurring(tplId, m)
            }
          }
        }
      }
    } catch {
      // Ignore malformed meta_json.
    }
  }

  if (!hasExplicitRetainerMonths && row.retainer_json) {
    try {
      const ret = JSON.parse(row.retainer_json) as Record<string, unknown>
      if (Array.isArray(ret.billing_months)) {
        for (const m of ret.billing_months) {
          if (typeof m === 'string' && /^\d{4}-(?:0[1-9]|1[0-2])$/.test(m.trim())) {
            retainerMonthSet.add(m.trim())
            hasExplicitRetainerMonths = true
          }
        }
      }
    } catch {
      // Ignore malformed retainer_json.
    }
  }

  if (!hasExplicitRetainerMonths && (row.retainer_cents > 0 || row.retainer_json !== null)) {
    for (const m of fallbackMonths) retainerMonthSet.add(m)
  }

  if (row.expenses_json) {
    try {
      const lines = JSON.parse(row.expenses_json) as unknown
      if (Array.isArray(lines)) {
        for (const rawLine of lines) {
          if (!rawLine || typeof rawLine !== 'object') continue
          const line = rawLine as Record<string, unknown>
          if (line.kind !== 'recurring') continue
          const tplId =
            typeof line.recurring_template_id === 'string' ? line.recurring_template_id.trim() : ''
          if (!tplId) continue
          const explicitMonth =
            typeof line.billing_month === 'string' &&
            /^\d{4}-(?:0[1-9]|1[0-2])$/.test(line.billing_month.trim())
              ? line.billing_month.trim()
              : typeof line.date === 'string' && /^\d{4}-(?:0[1-9]|1[0-2])$/.test(line.date.trim())
                ? line.date.trim()
                : null
          if (explicitMonth) {
            addRecurring(tplId, explicitMonth)
          } else if (!recurringMonths.has(tplId)) {
            for (const m of fallbackMonths) addRecurring(tplId, m)
          }
        }
      }
    } catch {
      // Ignore malformed expenses_json.
    }
  }

  return {
    retainerMonths: [...retainerMonthSet].sort(),
    recurringMonths,
  }
}

export const SCHEMA_VERSION = 16

const SYNC_COLUMNS = (table: string) => `
  ALTER TABLE ${table} ADD COLUMN sync_at INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE ${table} ADD COLUMN origin  TEXT    NOT NULL DEFAULT '';
  ALTER TABLE ${table} ADD COLUMN prev    INTEGER;
  ALTER TABLE ${table} ADD COLUMN deleted INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE ${table} ADD COLUMN seq     INTEGER NOT NULL DEFAULT 0;
  CREATE INDEX IF NOT EXISTS ${table}_seq ON ${table} (seq);`

/** Changes after version 1, in order; `MIGRATIONS[n]` takes the file to version n + 1. Additive only. */
const MIGRATIONS: Record<number, string> = {
  1: `${SYNC_COLUMNS('panes')}
      ${SYNC_COLUMNS('session_links')}
      ${SYNC_COLUMNS('project_settings')}
      ALTER TABLE session_seen ADD COLUMN seq INTEGER NOT NULL DEFAULT 0;
      CREATE INDEX IF NOT EXISTS session_seen_seq ON session_seen (seq);`,
  // `prev` now means the newest version by another host an edit is built on
  // (`baseOf`), so it needs that host's name. Older rows have none: no known base.
  2: `ALTER TABLE panes ADD COLUMN prev_origin TEXT;
      ALTER TABLE session_links ADD COLUMN prev_origin TEXT;
      ALTER TABLE project_settings ADD COLUMN prev_origin TEXT;`,
  // The owner's Settings > Notifications choices: one row per switch (<channel>:<type>), so two
  // doors flipping different switches of a type both stick.
  3: `CREATE TABLE IF NOT EXISTS notice_choices (
        choice      TEXT PRIMARY KEY,
        value       INTEGER NOT NULL,
        sync_at     INTEGER NOT NULL DEFAULT 0,
        origin      TEXT    NOT NULL DEFAULT '',
        prev        INTEGER,
        prev_origin TEXT,
        deleted     INTEGER NOT NULL DEFAULT 0,
        seq         INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS notice_choices_seq ON notice_choices (seq);`,
  // Multi-user (Collab Aico) session ownership and per-user seen timestamps.
  4: `CREATE TABLE IF NOT EXISTS session_owners (
        session_id  TEXT PRIMARY KEY,
        owner_email TEXT NOT NULL,
        owner_name  TEXT NOT NULL,
        sync_at     INTEGER NOT NULL DEFAULT 0,
        origin      TEXT    NOT NULL DEFAULT '',
        prev        INTEGER,
        prev_origin TEXT,
        deleted     INTEGER NOT NULL DEFAULT 0,
        seq         INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS session_owners_seq ON session_owners (seq);
      CREATE TABLE IF NOT EXISTS user_session_seen (
        user_email TEXT NOT NULL,
        session_id TEXT NOT NULL,
        seen_at    INTEGER NOT NULL,
        seq        INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (user_email, session_id)
      );
      CREATE INDEX IF NOT EXISTS user_session_seen_seq ON user_session_seen (seq);`,
  // M4/M5: synced test-server preview registry and async review markers across peer hubs.
  5: `CREATE TABLE IF NOT EXISTS previews (
        id          TEXT PRIMARY KEY,
        project_id  TEXT NOT NULL,
        slug        TEXT NOT NULL,
        host        TEXT NOT NULL,
        port        INTEGER NOT NULL,
        url         TEXT NOT NULL,
        branch      TEXT,
        owner_email TEXT,
        owner_name  TEXT,
        title       TEXT,
        created_at  TEXT NOT NULL,
        updated_at  TEXT NOT NULL,
        sync_at     INTEGER NOT NULL DEFAULT 0,
        origin      TEXT    NOT NULL DEFAULT '',
        prev        INTEGER,
        prev_origin TEXT,
        deleted     INTEGER NOT NULL DEFAULT 0,
        seq         INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS previews_seq ON previews (seq);
      CREATE TABLE IF NOT EXISTS change_reviews (
        change_key       TEXT PRIMARY KEY,
        project_id       TEXT NOT NULL,
        status           TEXT NOT NULL,
        note             TEXT NOT NULL DEFAULT '',
        updated_by_email TEXT,
        updated_by_name  TEXT,
        updated_at       TEXT NOT NULL,
        sync_at          INTEGER NOT NULL DEFAULT 0,
        origin           TEXT    NOT NULL DEFAULT '',
        prev             INTEGER,
        prev_origin      TEXT,
        deleted          INTEGER NOT NULL DEFAULT 0,
        seq              INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS change_reviews_seq ON change_reviews (seq);`,
  // Collaborator invites & peer onboarding state (hub-local, never synced across peers).
  6: `CREATE TABLE IF NOT EXISTS collab_invites (
        id                     TEXT PRIMARY KEY,
        email                  TEXT NOT NULL,
        name                   TEXT NOT NULL,
        role                   TEXT NOT NULL,
        permissions_json       TEXT NOT NULL,
        device_slug            TEXT,
        domain_mode            TEXT NOT NULL DEFAULT 'host',
        custom_domain          TEXT,
        peer_hostname          TEXT,
        fleet_hostname         TEXT,
        preview_hostname       TEXT,
        tunnel_id              TEXT,
        access_app_id          TEXT,
        access_aud             TEXT,
        status                 TEXT NOT NULL DEFAULT 'pending',
        enrolled_os            TEXT,
        enrolled_vm_mode       TEXT,
        enrolled_device        TEXT,
        enrolled_public_key    TEXT,
        enrolled_code          TEXT,
        created_by_email       TEXT,
        created_at             TEXT NOT NULL,
        expires_at             TEXT NOT NULL,
        updated_at             TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS collab_invites_email ON collab_invites (email);`,
  // P4c/P6: per-project billing settings synced across hubs on project_settings.
  // Applied via migrateProjectBilling() so rewound/replayed migrations stay idempotent.
  7: '',
  // P4d: local ask-only snoozes (strictly per-hub-owner, NEVER synced across hubs).
  8: `CREATE TABLE IF NOT EXISTS snoozes (
        ask_id      TEXT PRIMARY KEY,
        until       INTEGER NOT NULL,
        created_at  INTEGER NOT NULL,
        reminded_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS snoozes_until ON snoozes (until);`,
  // P6: local unsynced time_activity raw events + synced time_entries & frozen invoices.
  9: `CREATE TABLE IF NOT EXISTS time_activity (
        id         TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        user_email TEXT NOT NULL,
        kind       TEXT NOT NULL,
        at         INTEGER NOT NULL,
        session_id TEXT,
        ref        TEXT,
        meta_json  TEXT
      );
      CREATE INDEX IF NOT EXISTS time_activity_proj_at ON time_activity (project_id, at);
      CREATE INDEX IF NOT EXISTS time_activity_proj_user_at ON time_activity (project_id, user_email, at);
      CREATE INDEX IF NOT EXISTS time_activity_proj_kind_ref ON time_activity (project_id, kind, ref);
      CREATE TABLE IF NOT EXISTS time_entries (
        id               TEXT PRIMARY KEY,
        project_id       TEXT NOT NULL,
        user_email       TEXT NOT NULL,
        user_name        TEXT NOT NULL DEFAULT '',
        started_at       TEXT NOT NULL,
        ended_at         TEXT NOT NULL,
        raw_minutes      INTEGER NOT NULL,
        billable_minutes INTEGER NOT NULL,
        adjustment_min   INTEGER NOT NULL DEFAULT 0,
        billable         INTEGER NOT NULL DEFAULT 1 CHECK (billable IN (0, 1)),
        status           TEXT NOT NULL DEFAULT 'draft',
        source           TEXT NOT NULL DEFAULT 'auto',
        source_ref       TEXT,
        note             TEXT NOT NULL DEFAULT '',
        invoice_id       TEXT,
        created_at       TEXT NOT NULL,
        updated_at       TEXT NOT NULL,
        sync_at          INTEGER NOT NULL DEFAULT 0,
        origin           TEXT    NOT NULL DEFAULT '',
        prev             INTEGER,
        prev_origin      TEXT,
        deleted          INTEGER NOT NULL DEFAULT 0,
        seq              INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS time_entries_seq ON time_entries (seq);
      CREATE INDEX IF NOT EXISTS time_entries_proj_start ON time_entries (project_id, started_at);
      CREATE INDEX IF NOT EXISTS time_entries_invoice ON time_entries (invoice_id);
      CREATE INDEX IF NOT EXISTS time_entries_source_ref ON time_entries (project_id, user_email, source_ref);
      CREATE TABLE IF NOT EXISTS invoices (
        id              TEXT PRIMARY KEY,
        number          TEXT NOT NULL,
        project_id      TEXT NOT NULL,
        client_json     TEXT NOT NULL,
        range_start     TEXT NOT NULL,
        range_end       TEXT NOT NULL,
        line_items_json TEXT NOT NULL,
        subtotal_cents  INTEGER NOT NULL,
        total_minutes   INTEGER NOT NULL,
        issued_by       TEXT NOT NULL,
        issued_at       TEXT NOT NULL,
        sync_at         INTEGER NOT NULL DEFAULT 0,
        origin          TEXT    NOT NULL DEFAULT '',
        prev            INTEGER,
        prev_origin     TEXT,
        deleted         INTEGER NOT NULL DEFAULT 0,
        seq             INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS invoices_seq ON invoices (seq);
      CREATE INDEX IF NOT EXISTS invoices_proj_issued ON invoices (project_id, issued_at);`,
  // P6b: retainers, role/rate discounts, recurring/one-off project_expenses, and extended invoice columns.
  // Applied via migrateRetainerAndExpenses() so rewound/replayed migrations stay idempotent.
  10: '',
  // Independent of billable rows. Only trusted owner hubs exchange review decisions.
  11: `CREATE TABLE IF NOT EXISTS invoice_reviews (
        id TEXT PRIMARY KEY, project_id TEXT NOT NULL, data TEXT NOT NULL,
        sync_at INTEGER NOT NULL DEFAULT 0, origin TEXT NOT NULL DEFAULT '',
        prev INTEGER, prev_origin TEXT, deleted INTEGER NOT NULL DEFAULT 0,
        seq INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS invoice_reviews_seq ON invoice_reviews (seq);`,
  // Private billing facts have their own sync clock, never mutate an invoice.
  12: `CREATE TABLE IF NOT EXISTS owner_billing (
        id TEXT PRIMARY KEY, data TEXT NOT NULL,
        sync_at INTEGER NOT NULL DEFAULT 0, origin TEXT NOT NULL DEFAULT '',
        prev INTEGER, prev_origin TEXT, deleted INTEGER NOT NULL DEFAULT 0,
        seq INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS owner_billing_seq ON owner_billing (seq);`,
  // Settings and observations have separate clocks. A scheduled run must
  // never overwrite a change made to an alert or address on another hub.
  13: `CREATE TABLE IF NOT EXISTS monitors (
        id TEXT PRIMARY KEY, data TEXT NOT NULL, series TEXT NOT NULL, policy TEXT NOT NULL,
        sync_at INTEGER NOT NULL DEFAULT 0, origin TEXT NOT NULL DEFAULT '',
        prev INTEGER, prev_origin TEXT, deleted INTEGER NOT NULL DEFAULT 0,
        seq INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS monitors_seq ON monitors (seq);
      CREATE TABLE IF NOT EXISTS monitor_hours (
        id TEXT PRIMARY KEY, monitor TEXT NOT NULL, hour INTEGER NOT NULL,
        observed INTEGER NOT NULL, scheduled INTEGER, data TEXT NOT NULL,
        latest TEXT NOT NULL, last_round TEXT,
        sync_at INTEGER NOT NULL DEFAULT 0, origin TEXT NOT NULL DEFAULT '',
        prev INTEGER, prev_origin TEXT, deleted INTEGER NOT NULL DEFAULT 0,
        seq INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS monitor_hours_seq ON monitor_hours (seq);
      CREATE INDEX IF NOT EXISTS monitor_hours_recent ON monitor_hours (monitor, deleted, observed DESC);
      CREATE INDEX IF NOT EXISTS monitor_hours_run ON monitor_hours (monitor, deleted, scheduled DESC);`,
  // The row format changes even though the SQL columns stay the same.
  // Version 14 peers would actively probe every built-in as a custom URL.
  14: '-- Monitors now include source-backed Status checks.',
  // A whole preference order moves together, independently for each signed-in account.
  15: `CREATE TABLE IF NOT EXISTS session_host_orders (
        account TEXT PRIMARY KEY, hosts TEXT NOT NULL,
        sync_at INTEGER NOT NULL DEFAULT 0, origin TEXT NOT NULL DEFAULT '',
        prev INTEGER, prev_origin TEXT, deleted INTEGER NOT NULL DEFAULT 0,
        seq INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS session_host_orders_seq ON session_host_orders (seq);`,
}

/**
 * A link to a tab that is deleted (or never arrived) is no link: another door
 * can link a session to a tab this one just deleted, and the rows meet in sync.
 * Reads skip it; the row stays, and shows again if the tab comes back.
 */
const LIVE_PANE = 'pane_id IN (SELECT id FROM panes WHERE deleted = 0)'

/** The columns the app has always read; the sync columns stay inside. */
const PANE_COLUMNS = 'id, project_id, name, active_mode, created_at'
const LINK_COLUMNS = 'session_id, pane_id, mode, display_order, created_at, last_accessed_at'

// Version 1 as first shipped; MIGRATIONS bring it (and a new file) to SCHEMA_VERSION.
const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

-- Local, rebuildable from signed project records after publication. Pending
-- edits survive a restart. Not part of the web peer replication protocol.
CREATE TABLE IF NOT EXISTS project_records (
  scope TEXT NOT NULL, version TEXT NOT NULL, document TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('saved', 'published', 'applied')),
  PRIMARY KEY (scope, version)
);
CREATE INDEX IF NOT EXISTS project_records_message_id
  ON project_records(scope, json_extract(document, '$.change.id'))
  WHERE json_extract(document, '$.change.kind') = 'message';
CREATE INDEX IF NOT EXISTS project_records_nonchat ON project_records(scope)
  WHERE json_extract(document, '$.change.kind')!='message';
CREATE INDEX IF NOT EXISTS project_records_activity
  ON project_records(scope, state, json_extract(document, '$.change.at') DESC);

-- Chat and per-reader acknowledgments stay local. Only the signed team text
-- and opaque file IDs in project_records travel through the records channel.
CREATE TABLE IF NOT EXISTS team_messages (
  scope TEXT NOT NULL, id TEXT NOT NULL, author TEXT NOT NULL, at INTEGER NOT NULL,
  version TEXT, data TEXT NOT NULL, PRIMARY KEY (scope,id)
);
CREATE INDEX IF NOT EXISTS team_messages_page ON team_messages(scope,at,id);
CREATE INDEX IF NOT EXISTS team_retracted ON team_messages(scope)
  WHERE json_extract(data,'$.retracted') IS NOT NULL;
CREATE TABLE IF NOT EXISTS team_local_audience (
  scope TEXT NOT NULL, viewer TEXT NOT NULL, message TEXT NOT NULL,
  PRIMARY KEY(scope,viewer,message)
);
CREATE TABLE IF NOT EXISTS team_reads (
  scope TEXT NOT NULL, reader TEXT NOT NULL, message TEXT NOT NULL,
  PRIMARY KEY (scope,reader,message)
);

-- Sharing is authorized by this hub only. Never replicate grants to another hub.
CREATE TABLE IF NOT EXISTS machine_shares (
  id TEXT PRIMARY KEY, grantor TEXT NOT NULL, email TEXT NOT NULL,
  host TEXT NOT NULL, hostname TEXT NOT NULL, machine_fingerprint TEXT NOT NULL, project TEXT NOT NULL,
  scope TEXT NOT NULL DEFAULT 'join' CHECK (scope IN ('join','work')),
  expires_at INTEGER, granted_at INTEGER NOT NULL, UNIQUE(grantor,email,host,project)
);
-- The creator's identity must not confer permanent ownership or travel to a standby.
CREATE TABLE IF NOT EXISTS machine_session_owners (
  session_id TEXT PRIMARY KEY, owner_email TEXT NOT NULL, owner_name TEXT NOT NULL
);

-- Local support conversations are never replicated into project records or Team.
CREATE TABLE IF NOT EXISTS setup_threads (
  id TEXT PRIMARY KEY, project TEXT NOT NULL, participant TEXT NOT NULL,
  updated_at INTEGER NOT NULL, data TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS setup_participant ON setup_threads(participant,project,updated_at);

-- A project tab: the sessions of one project (or one ad hoc shell) shown together.
CREATE TABLE IF NOT EXISTS panes (
  id          TEXT PRIMARY KEY,
  project_id  TEXT,
  name        TEXT NOT NULL,
  active_mode TEXT NOT NULL DEFAULT 'shell',
  created_at  TEXT NOT NULL
);

-- One row per Tether session a tab shows.
CREATE TABLE IF NOT EXISTS session_links (
  session_id       TEXT PRIMARY KEY,
  pane_id          TEXT NOT NULL REFERENCES panes(id) ON DELETE CASCADE,
  mode             TEXT NOT NULL,
  display_order    INTEGER NOT NULL DEFAULT 0,
  created_at       TEXT NOT NULL,
  last_accessed_at TEXT
);
CREATE INDEX IF NOT EXISTS session_links_pane ON session_links(pane_id);

-- When the owner last had each session open in any browser or the phone app
-- (ms, this server's clock), so a session opened on one device does not read
-- "not opened yet" on another.
CREATE TABLE IF NOT EXISTS session_seen (
  session_id TEXT PRIMARY KEY,
  seen_at    INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS project_settings (
  project_id    TEXT PRIMARY KEY,
  enabled       INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
  display_order INTEGER NOT NULL DEFAULT 0,
  active_mode   TEXT NOT NULL DEFAULT 'shell',
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL
);
`

// Signed messages belong to their approved repository audience. Local ones
// additionally require the exact account that could read them when sent.
export type TeamViewer = string | readonly [string, string]
const viewers = (viewer: TeamViewer) => (typeof viewer === 'string' ? [viewer, viewer] : viewer)

const teamAudience = `(m.version IS NOT NULL OR EXISTS (
  SELECT 1 FROM team_local_audience AS a WHERE a.scope=m.scope AND a.viewer IN (?,?) AND a.message=m.id
))`

const teamVisibility = `${teamAudience} AND json_extract(m.data,'$.retracted') IS NULL`

export interface TeamMessage {
  id: string
  author: string
  at: number
  data: string
  version: string | null
}

export type TeamMessageView = TeamMessage & {
  state: ProjectRecordRow['state'] | 'local'
}

export interface ProjectRecordRow {
  version: string
  document: string
  state: 'saved' | 'published' | 'applied'
}

export interface RecordCheckpoint {
  tip: string | null
  at: number
}

export interface Pane {
  id: string
  project_id: string | null
  name: string
  active_mode: string
  created_at: string
}

export interface Link {
  session_id: string
  pane_id: string
  mode: string
  display_order: number
  created_at: string
  last_accessed_at: string | null
}

export const DEFAULT_BILLING_ROUND_MIN = 15
export const DEFAULT_BILLING_IDLE_MIN = 5

export interface ProjectSettings {
  project_id: string
  enabled: boolean
  display_order: number
  active_mode: string
  billing_enabled: boolean
  billing_client: string | null
  billing_role: string | null
  billing_rates: Record<string, number>
  billing_base_rate_cents: number
  billing_discounts: BillingDiscount[]
  billing_round_min: number
  billing_idle_min: number
  billing_retainer_cents: number
  billing_retainer_label: string | null
  billing_retainer_includes_hours: boolean
  billing_retainer_hours: number | null
  billing_retainer_rollover: boolean
  billing_overage_rate_cents: number | null
  billing_recurring_expenses: RecurringExpenseTemplate[]
}

export interface SessionOwner {
  email: string
  name: string
  machineScoped?: boolean
}

const SESSION_OWNERS = `SELECT session_id, owner_email, owner_name, 0 AS scoped
  FROM session_owners WHERE deleted = 0`
const TERMINAL_OWNERS = `${SESSION_OWNERS} UNION ALL
  SELECT session_id, owner_email, owner_name, 1 AS scoped FROM machine_session_owners`

function sessionOwnerRow(row: Row): SessionOwner {
  return {
    email: String(row.owner_email),
    name: String(row.owner_name),
    ...(row.scoped === 1 && { machineScoped: true }),
  }
}

export interface MachineShare {
  id: string
  grantor: string
  email: string
  host: string
  hostname: string
  machineFingerprint: string
  project: string
  scope: 'join' | 'work'
  expiresAt: number | null
  grantedAt: number
}

export interface PreviewRow {
  id: string
  project_id: string
  slug: string
  host: string
  port: number
  url: string
  branch: string | null
  owner_email: string | null
  owner_name: string | null
  title: string | null
  created_at: string
  updated_at: string
}

export type ChangeReviewStatus = 'needs_review' | 'reviewed' | 'none'

export interface ChangeReviewRow {
  change_key: string
  project_id: string
  status: ChangeReviewStatus
  note: string
  updated_by_email: string | null
  updated_by_name: string | null
  updated_at: string
}

// Only a digest of the exact local row can select a review for sharing.
// Timestamps alone can repeat across devices or after a clock adjustment.
export function changeReviewVersion(review: ChangeReviewRow) {
  return createHash('sha256')
    .update(
      JSON.stringify([
        review.project_id,
        review.change_key,
        review.status,
        review.note,
        review.updated_by_email,
        review.updated_at,
      ]),
    )
    .digest('hex')
}

export type CollabInviteStatus = 'pending' | 'setup' | 'enrolled' | 'paired' | 'revoked'

export interface CollabInviteRow {
  id: string
  email: string
  name: string
  role: 'owner' | 'collaborator'
  permissions_json: string
  device_slug: string | null
  domain_mode: 'host' | 'custom'
  custom_domain: string | null
  peer_hostname: string | null
  fleet_hostname: string | null
  preview_hostname: string | null
  tunnel_id: string | null
  access_app_id: string | null
  access_aud: string | null
  status: CollabInviteStatus
  enrolled_os: string | null
  enrolled_vm_mode: string | null
  enrolled_device: string | null
  enrolled_public_key: string | null
  enrolled_code: string | null
  created_by_email: string | null
  created_at: string
  expires_at: string
  updated_at: string
}

export interface SnoozeRow {
  ask_id: string
  until: number
  created_at: number
  reminded_at: number | null
}

export type TimeEntryStatus = 'draft' | 'approved' | 'invoiced'
export type TimeEntrySource = 'auto' | 'agent' | 'manual'

export interface TimeActivityRow {
  id: string
  project_id: string
  user_email: string
  kind: string
  at: number
  session_id: string | null
  ref: string | null
  meta_json: string | null
}

/** Activity is sorted by timestamp. Keep the inclusive bounds and tie order of listTimeActivity. */
function activityWindow<T extends { at: number }>(rows: T[], from: number, to: number) {
  let lo = 0
  let hi = rows.length
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2)
    if (rows[mid]!.at < from) lo = mid + 1
    else hi = mid
  }
  let end = lo
  while (end < rows.length && rows[end]!.at <= to) end++
  return rows.slice(lo, end)
}

export interface TimeEntryRow {
  id: string
  project_id: string
  user_email: string
  user_name: string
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
  created_at: string
  updated_at: string
}

export interface ProjectExpenseRow {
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

export interface InvoiceRow {
  id: string
  number: string
  project_id: string
  client_json: string
  range_start: string
  range_end: string
  line_items_json: string
  retainer_cents: number
  labor_cents: number
  expenses_cents: number
  discount_cents: number
  total_cents: number
  retainer_json: string | null
  expenses_json: string
  meta_json: string | null
  subtotal_cents: number
  total_minutes: number
  issued_by: string
  issued_at: string
}

type Row = Record<string, unknown>

const now = () => new Date().toISOString()

/** Seen records kept, newest first: well past the sessions anyone lists. */
const SEEN_KEEP = 500

function pane(row: Row | undefined): Pane | null {
  return row ? (row as unknown as Pane) : null
}

function parseBillingRates(raw: unknown): Record<string, number> {
  if (typeof raw !== 'string' || !raw.trim()) return {}
  try {
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const out: Record<string, number> = {}
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === 'number' && Number.isFinite(v) && v >= 0) out[k] = v
    }
    return out
  } catch {
    return {}
  }
}

function positiveIntOr(raw: unknown, fallback: number): number {
  const n = Number(raw)
  return Number.isInteger(n) && n > 0 ? n : fallback
}

function nonNegativeIntOr(raw: unknown, fallback: number): number {
  if (raw === null || raw === undefined || raw === '') return fallback
  const n = Number(raw)
  return Number.isInteger(n) && n >= 0 ? n : fallback
}

function nullableNonNegativeInt(raw: unknown): number | null {
  if (raw === null || raw === undefined || raw === '') return null
  const n = Number(raw)
  return Number.isInteger(n) && n >= 0 ? n : null
}

function nullablePositiveNumber(raw: unknown): number | null {
  if (raw === null || raw === undefined || raw === '') return null
  const n = Number(raw)
  return Number.isFinite(n) && n > 0 ? n : null
}

function parseBillingDiscounts(raw: unknown): BillingDiscount[] {
  if (typeof raw !== 'string' || !raw.trim()) return []
  try {
    const parsed = JSON.parse(raw) as unknown
    if (!Array.isArray(parsed)) return []
    const out: BillingDiscount[] = []
    for (const item of parsed) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue
      const rec = item as Record<string, unknown>
      const id = typeof rec.id === 'string' ? rec.id.trim() : ''
      const label = typeof rec.label === 'string' ? rec.label.trim() : ''
      const kind = rec.kind
      const amount = typeof rec.amount === 'number' ? rec.amount : Number.NaN
      if (
        !id ||
        !label ||
        (kind !== 'rate_cents' && kind !== 'percent' && kind !== 'fixed_cents') ||
        !Number.isFinite(amount) ||
        amount < 0
      ) {
        continue
      }
      out.push({
        id,
        label,
        kind,
        amount:
          kind === 'percent' ? Math.min(100, Math.round(amount * 100) / 100) : Math.round(amount),
        active: rec.active !== false,
      })
    }
    return out
  } catch {
    return []
  }
}

function parseRecurringExpenses(raw: unknown): RecurringExpenseTemplate[] {
  if (typeof raw !== 'string' || !raw.trim()) return []
  try {
    const parsed = JSON.parse(raw) as unknown
    if (!Array.isArray(parsed)) return []
    const out: RecurringExpenseTemplate[] = []
    for (const item of parsed) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue
      const rec = item as Record<string, unknown>
      const id = typeof rec.id === 'string' ? rec.id.trim() : ''
      const description = typeof rec.description === 'string' ? rec.description.trim() : ''
      const amountCents =
        typeof rec.amountCents === 'number' ? Math.round(rec.amountCents) : Number.NaN
      if (!id || !description || !Number.isFinite(amountCents) || amountCents <= 0) continue
      const category =
        typeof rec.category === 'string' && rec.category.trim() ? rec.category.trim() : undefined
      out.push({
        id,
        description,
        amountCents,
        ...(category ? { category } : {}),
        active: rec.active !== false,
      })
    }
    return out
  } catch {
    return []
  }
}

function settings(row: Row): ProjectSettings {
  return {
    project_id: String(row.project_id),
    enabled: Number(row.enabled) === 1,
    display_order: Number(row.display_order),
    active_mode: String(row.active_mode),
    billing_enabled: Number(row.billing_enabled ?? 0) === 1,
    billing_client:
      row.billing_client === null || row.billing_client === undefined
        ? null
        : String(row.billing_client),
    billing_role:
      row.billing_role === null || row.billing_role === undefined ? null : String(row.billing_role),
    billing_rates: parseBillingRates(row.billing_rates),
    billing_base_rate_cents: nonNegativeIntOr(row.billing_base_rate_cents, 0),
    billing_discounts: parseBillingDiscounts(row.billing_discounts),
    billing_round_min: positiveIntOr(row.billing_round_min, DEFAULT_BILLING_ROUND_MIN),
    billing_idle_min: positiveIntOr(row.billing_idle_min, DEFAULT_BILLING_IDLE_MIN),
    billing_retainer_cents: nonNegativeIntOr(row.billing_retainer_cents, 0),
    billing_retainer_label:
      row.billing_retainer_label === null || row.billing_retainer_label === undefined
        ? null
        : String(row.billing_retainer_label),
    billing_retainer_includes_hours:
      row.billing_retainer_includes_hours === null ||
      row.billing_retainer_includes_hours === undefined
        ? true
        : Number(row.billing_retainer_includes_hours) === 1,
    billing_retainer_hours: nullablePositiveNumber(row.billing_retainer_hours),
    billing_retainer_rollover: Number(row.billing_retainer_rollover ?? 0) === 1,
    billing_overage_rate_cents: nullableNonNegativeInt(row.billing_overage_rate_cents),
    billing_recurring_expenses: parseRecurringExpenses(row.billing_recurring_expenses),
  }
}

export interface WebStoreOptions {
  /** This host's name on rows it writes (`origin`); default AICO_HOST_NAME or the machine's. */
  hostName?: string
  /** The wall clock in ms; tests pass a fake. */
  now?: () => number
}

type Value = string | number | null

export interface MonitorSample extends Observation {
  manual: boolean
  streak: number
  incident: boolean
  outage?: boolean
  reset?: boolean
  lastReading?: Observation
}
export class WebStore {
  private readonly db: Database
  private clock: ReturnType<typeof metaClock>
  private readonly wall: () => number
  private txDepth = 0
  private txSeq = 0
  readonly hostName: string

  /** Opens (creating 0600 in a 0700 directory) and migrates; `':memory:'` for tests. */
  constructor(path: string, options: WebStoreOptions = {}) {
    this.hostName = options.hostName ?? hostNameFrom(process.env)
    this.wall = options.now ?? Date.now
    // No foreign keys: synced rows can arrive in any order, and the app keeps the links.
    this.db = openPrivateDb(path, { enableForeignKeyConstraints: false })
    try {
      this.db.exec(SCHEMA)
      const version = this.meta('schema_version')
      if (version !== null && Number(version) > SCHEMA_VERSION)
        throw new Error(`${path} has schema ${version}, newer than this Aico (${SCHEMA_VERSION})`)
      this.clock = this.createClock()
      this.transaction(() => {
        if (this.meta('db_id') === null) this.setMeta('db_id', randomUUID())
        if (this.meta('seq') === null) this.setMeta('seq', '0')
        this.setMeta('host_name', this.hostName)
        // Agent dispatch and reply authority is local to the hub that made the request.
        this.db.exec(`CREATE TABLE IF NOT EXISTS team_agent_requests (
          scope TEXT NOT NULL, message TEXT NOT NULL, request TEXT NOT NULL,
          room TEXT NOT NULL, email TEXT, session TEXT, generation TEXT, delivered_to TEXT, delivery_id TEXT, read_at INTEGER,
          PRIMARY KEY (scope, message)
        )`)
        if (
          !this.db
            .prepare(
              "SELECT 1 FROM pragma_table_info('team_agent_requests') WHERE name = 'delivered_to'",
            )
            .get()
        )
          this.db.exec('ALTER TABLE team_agent_requests ADD COLUMN delivered_to TEXT')
        if (
          !this.db
            .prepare(
              "SELECT 1 FROM pragma_table_info('team_agent_requests') WHERE name = 'delivery_id'",
            )
            .get()
        )
          this.db.exec('ALTER TABLE team_agent_requests ADD COLUMN delivery_id TEXT')
        if (
          !this.db
            .prepare(
              "SELECT 1 FROM pragma_table_info('team_agent_requests') WHERE name = 'read_at'",
            )
            .get()
        )
          this.db.exec('ALTER TABLE team_agent_requests ADD COLUMN read_at INTEGER')
        if (
          !this.db
            .prepare("SELECT 1 FROM pragma_table_info('team_agent_requests') WHERE name = 'target'")
            .get()
        )
          this.db.exec('ALTER TABLE team_agent_requests ADD COLUMN target TEXT')
        // Local grants are outside the replicated schema. Keep existing grants Join-only.
        if (
          !this.db
            .prepare("SELECT 1 FROM pragma_table_info('machine_shares') WHERE name = 'scope'")
            .get()
        )
          this.db.exec(
            "ALTER TABLE machine_shares ADD COLUMN scope TEXT NOT NULL DEFAULT 'join' CHECK (scope IN ('join','work'))",
          )
        // A new file starts at version 1 (SCHEMA above) and climbs like an old one.
        for (let from = Number(version ?? 1); from < SCHEMA_VERSION; from += 1) {
          if (from === 7) this.migrateProjectBilling()
          else if (from === 10) this.migrateRetainerAndExpenses()
          else this.db.exec(MIGRATIONS[from] as string)
          if (from === 1) this.backfillSync()
        }
        this.setMeta('schema_version', String(SCHEMA_VERSION))
      })
    } catch (error) {
      this.db.close()
      throw error
    }
  }

  close(): void {
    this.db.close()
  }

  meta(key: string): string | null {
    return readMeta(this.db, key)
  }

  /** Local session state is never replicated among hubs. */
  setSessionState(kind: 'work' | 'join' | 'coordination' | 'actions', serialized: string) {
    this.setMeta('session_' + kind, serialized)
  }

  setupThreads(participant?: string, project?: string, id?: string): string[] {
    const conditions: string[] = []
    const values: string[] = []
    for (const [key, value] of [
      ['participant', participant],
      ['project', project],
      ['id', id],
    ] as const) {
      if (value === undefined) continue
      conditions.push(key + '=?')
      values.push(value)
    }
    const where = conditions.length ? ' WHERE ' + conditions.join(' AND ') : ''
    return this.db
      .prepare('SELECT data FROM setup_threads' + where + ' ORDER BY updated_at DESC')
      .all(...values)
      .map((row) => String(row.data))
  }

  saveSetupThread(thread: {
    id: string
    project: string
    participant: string
    updatedAt: number
  }): void {
    this.db
      .prepare(
        'INSERT INTO setup_threads VALUES (?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET updated_at=excluded.updated_at,data=excluded.data',
      )
      .run(thread.id, thread.project, thread.participant, thread.updatedAt, JSON.stringify(thread))
  }

  private setMeta(key: string, value: string): void {
    writeMeta(this.db, key, value)
  }

  private createClock(): ReturnType<typeof metaClock> {
    return metaClock(
      { read: (key) => this.meta(key), write: (key, value) => this.setMeta(key, value) },
      this.wall,
    )
  }

  /**
   * Runs `work` in one write transaction (`BEGIN IMMEDIATE`). Nested calls use SQLite
   * `SAVEPOINT`s so a caught inner failure rolls back cleanly without corrupting outer writes,
   * and the in-memory HLC clock stays synchronized with SQLite's `meta.hlc_last` on rollback.
   */
  inTransaction<T>(work: () => T): T {
    if (this.txDepth > 0 || this.db.isTransaction) {
      const savepoint = `web_sp_${++this.txSeq}`
      this.db.exec(`SAVEPOINT ${savepoint}`)
      this.txDepth += 1
      try {
        const result = work()
        this.db.exec(`RELEASE SAVEPOINT ${savepoint}`)
        return result
      } catch (error) {
        if (this.db.isTransaction) {
          this.db.exec(`ROLLBACK TO SAVEPOINT ${savepoint}`)
          this.db.exec(`RELEASE SAVEPOINT ${savepoint}`)
          this.clock = this.createClock()
        }
        throw error
      } finally {
        this.txDepth -= 1
      }
    }
    this.db.exec('BEGIN IMMEDIATE')
    this.txDepth = 1
    try {
      const result = work()
      this.db.exec('COMMIT')
      return result
    } catch (error) {
      if (this.db.isTransaction) this.db.exec('ROLLBACK')
      this.clock = this.createClock()
      throw error
    } finally {
      this.txDepth -= 1
    }
  }

  /** One transaction; a call made inside another joins via a savepoint. */
  private transaction<T>(work: () => T): T {
    return this.inTransaction(work)
  }

  /** The sync columns for one write (`metaClock`), saved in the same transaction as the row. */
  private stamp(): { sync_at: number; origin: string; seq: number } {
    const { at, seq } = this.clock.stamp()
    return { sync_at: at, origin: this.hostName, seq }
  }

  /** Schema 7 -> 8: adds synced billing columns to project_settings when absent. */
  private migrateProjectBilling(): void {
    const existing = new Set(
      (this.db.prepare('PRAGMA table_info(project_settings)').all() as Row[]).map((col) =>
        String(col.name),
      ),
    )
    const columns: [string, string][] = [
      ['billing_enabled', 'INTEGER NOT NULL DEFAULT 0 CHECK (billing_enabled IN (0, 1))'],
      ['billing_client', 'TEXT'],
      ['billing_rates', "TEXT NOT NULL DEFAULT '{}'"],
      ['billing_round_min', 'INTEGER NOT NULL DEFAULT 15'],
      ['billing_idle_min', 'INTEGER NOT NULL DEFAULT 5'],
    ]
    for (const [name, definition] of columns) {
      if (!existing.has(name)) {
        this.db.exec(`ALTER TABLE project_settings ADD COLUMN ${name} ${definition}`)
      }
    }
  }

  /** Schema 10 -> 11: adds retainer, discount, role, recurring/one-off expense, and extended invoice columns. */
  private migrateRetainerAndExpenses(): void {
    const existingSettings = new Set(
      (this.db.prepare('PRAGMA table_info(project_settings)').all() as Row[]).map((col) =>
        String(col.name),
      ),
    )
    const settingsColumns: [string, string][] = [
      ['billing_role', 'TEXT'],
      ['billing_base_rate_cents', 'INTEGER NOT NULL DEFAULT 0'],
      ['billing_discounts', "TEXT NOT NULL DEFAULT '[]'"],
      ['billing_retainer_cents', 'INTEGER NOT NULL DEFAULT 0'],
      ['billing_retainer_label', 'TEXT'],
      [
        'billing_retainer_includes_hours',
        'INTEGER NOT NULL DEFAULT 1 CHECK (billing_retainer_includes_hours IN (0, 1))',
      ],
      ['billing_retainer_hours', 'REAL'],
      [
        'billing_retainer_rollover',
        'INTEGER NOT NULL DEFAULT 0 CHECK (billing_retainer_rollover IN (0, 1))',
      ],
      ['billing_overage_rate_cents', 'INTEGER'],
      ['billing_recurring_expenses', "TEXT NOT NULL DEFAULT '[]'"],
    ]
    for (const [name, definition] of settingsColumns) {
      if (!existingSettings.has(name)) {
        this.db.exec(`ALTER TABLE project_settings ADD COLUMN ${name} ${definition}`)
      }
    }

    this.db.exec(`
      CREATE TABLE IF NOT EXISTS project_expenses (
        id                    TEXT PRIMARY KEY,
        project_id            TEXT NOT NULL,
        user_email            TEXT NOT NULL,
        user_name             TEXT NOT NULL DEFAULT '',
        incurred_on           TEXT NOT NULL,
        description           TEXT NOT NULL,
        category              TEXT,
        amount_cents          INTEGER NOT NULL,
        billable              INTEGER NOT NULL DEFAULT 1 CHECK (billable IN (0, 1)),
        status                TEXT NOT NULL DEFAULT 'draft',
        note                  TEXT NOT NULL DEFAULT '',
        invoice_id            TEXT,
        recurring_template_id TEXT,
        created_at            TEXT NOT NULL,
        updated_at            TEXT NOT NULL,
        sync_at               INTEGER NOT NULL DEFAULT 0,
        origin                TEXT    NOT NULL DEFAULT '',
        prev                  INTEGER,
        prev_origin           TEXT,
        deleted               INTEGER NOT NULL DEFAULT 0,
        seq                   INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS project_expenses_seq ON project_expenses (seq);
      CREATE INDEX IF NOT EXISTS project_expenses_proj_date ON project_expenses (project_id, incurred_on);
      CREATE INDEX IF NOT EXISTS project_expenses_invoice ON project_expenses (invoice_id);
    `)

    const existingInvoices = new Set(
      (this.db.prepare('PRAGMA table_info(invoices)').all() as Row[]).map((col) =>
        String(col.name),
      ),
    )
    const invoiceColumns: [string, string][] = [
      ['retainer_cents', 'INTEGER NOT NULL DEFAULT 0'],
      ['labor_cents', 'INTEGER NOT NULL DEFAULT 0'],
      ['expenses_cents', 'INTEGER NOT NULL DEFAULT 0'],
      ['discount_cents', 'INTEGER NOT NULL DEFAULT 0'],
      ['total_cents', 'INTEGER NOT NULL DEFAULT 0'],
      ['retainer_json', 'TEXT'],
      ['expenses_json', "TEXT NOT NULL DEFAULT '[]'"],
      ['meta_json', 'TEXT'],
    ]
    for (const [name, definition] of invoiceColumns) {
      if (!existingInvoices.has(name)) {
        this.db.exec(`ALTER TABLE invoices ADD COLUMN ${name} ${definition}`)
      }
    }
  }

  /** Rows that predate schema 2 get a stamp and a change number, so they sync like new ones. */
  private backfillSync(): void {
    const sources: [string, string, string][] = [
      ['panes', 'id', 'created_at'],
      ['session_links', 'session_id', 'created_at'],
      ['project_settings', 'project_id', 'updated_at'],
    ]
    for (const [table, key, when] of sources) {
      const rows = this.db
        .prepare(`SELECT ${key} AS k, ${when} AS w FROM ${table} ORDER BY ${when}, ${key}`)
        .all() as Row[]
      for (const row of rows) {
        const parsed = Date.parse(String(row.w))
        const stamp = this.stamp()
        this.db
          .prepare(`UPDATE ${table} SET sync_at = ?, origin = ?, seq = ? WHERE ${key} = ?`)
          .run(
            Number.isNaN(parsed) ? stamp.sync_at : parsed,
            stamp.origin,
            stamp.seq,
            row.k as string,
          )
      }
    }
    const seen = this.db
      .prepare('SELECT session_id FROM session_seen ORDER BY session_id')
      .all() as Row[]
    for (const row of seen)
      this.db
        .prepare('UPDATE session_seen SET seq = ? WHERE session_id = ?')
        .run(this.stamp().seq, row.session_id as string)
  }

  /** What the sync engine needs to read and write this file. */
  syncHandle(): SyncHandle {
    return {
      set: 'web',
      tables: WEB_SYNC_TABLES,
      hostName: this.hostName,
      db: this.db,
      now: () => this.wall(),
      schemaVersion: () => SCHEMA_VERSION,
      meta: (key) => this.meta(key),
      setMeta: (key, value) => this.setMeta(key, value),
      transaction: (work) => this.transaction(work),
      stamp: () => {
        const stamp = this.stamp()
        return { at: stamp.sync_at, origin: stamp.origin, seq: stamp.seq }
      },
      observe: (at) => this.clock.observe(at),
    }
  }

  /** Inserts a row with the sync columns of a new write. Call inside `transaction`. */
  private insertRow(table: string, fields: Record<string, Value>): void {
    const stamp = this.stamp()
    const all: Record<string, Value> = { ...fields, ...stamp, prev: null, deleted: 0 }
    const names = Object.keys(all)
    this.db
      .prepare(
        `INSERT INTO ${table} (${names.join(', ')}) VALUES (${names.map(() => '?').join(', ')})`,
      )
      .run(...names.map((name) => all[name] as Value))
  }

  /**
   * Re-stamps one row with new values; `prev` is the base it is built on (`baseOf`).
   * Fields equal to what is stored change nothing (no new stamp). True when
   * the row changed. Call inside `transaction`.
   */
  private edit(
    table: string,
    keyColumn: string,
    key: string,
    fields: Record<string, Value>,
  ): boolean {
    const current = this.db.prepare(`SELECT * FROM ${table} WHERE ${keyColumn} = ?`).get(key) as
      | Row
      | undefined
    if (!current) return false
    const names = Object.keys(fields).filter((name) => current[name] !== fields[name])
    if (names.length === 0) return false
    const stamp = this.stamp()
    const base = baseOf(stamp.origin, current, current.sync_at)
    this.db
      .prepare(
        `UPDATE ${table} SET ${names.map((name) => `${name} = ?`).join(', ')},
           sync_at = ?, origin = ?, prev = ?, prev_origin = ?, seq = ? WHERE ${keyColumn} = ?`,
      )
      .run(
        ...names.map((name) => fields[name] as Value),
        stamp.sync_at,
        stamp.origin,
        base.prev,
        base.prev_origin,
        stamp.seq,
        key,
      )
    return true
  }

  // -- Tabs and links --------------------------------------------------------

  listPanes(): Pane[] {
    return this.db
      .prepare(`SELECT ${PANE_COLUMNS} FROM panes WHERE deleted = 0 ORDER BY created_at, id`)
      .all() as unknown as Pane[]
  }

  getPane(id: string): Pane | null {
    return pane(
      this.db.prepare(`SELECT ${PANE_COLUMNS} FROM panes WHERE id = ? AND deleted = 0`).get(id) as
        | Row
        | undefined,
    )
  }

  createPane(input: { projectId: string | null; name: string; activeMode: string }): Pane {
    const id = randomUUID()
    this.transaction(() =>
      this.insertRow('panes', {
        id,
        project_id: input.projectId,
        name: input.name,
        active_mode: input.activeMode,
        created_at: now(),
      }),
    )
    return this.getPane(id) as Pane
  }

  updatePane(id: string, fields: { name?: string; activeMode?: string }): Pane | null {
    this.transaction(() => {
      if (!this.getPane(id)) return
      const changes: Record<string, Value> = {}
      if (fields.name !== undefined) changes.name = fields.name
      if (fields.activeMode !== undefined) changes.active_mode = fields.activeMode
      this.edit('panes', 'id', id, changes)
    })
    return this.getPane(id)
  }

  /** Tombstones the tab and its links (never the sessions). */
  deletePane(id: string): boolean {
    return this.transaction(() => {
      if (!this.getPane(id)) return false
      for (const link of this.linksForPane(id))
        this.edit('session_links', 'session_id', link.session_id, { deleted: 1 })
      return this.edit('panes', 'id', id, { deleted: 1 })
    })
  }

  /** Tombstones tabs created before `cutoff` that show no session; returns how many. */
  deleteEmptyPanes(cutoff: Date): number {
    const empty = this.db
      .prepare(
        `SELECT id, created_at FROM panes p WHERE p.deleted = 0
         AND NOT EXISTS (SELECT 1 FROM session_links s WHERE s.pane_id = p.id AND s.deleted = 0)`,
      )
      .all() as Row[]
    let deleted = 0
    for (const row of empty) {
      const created = Date.parse(String(row.created_at))
      if (Number.isNaN(created) || created >= cutoff.getTime()) continue
      if (this.deletePane(String(row.id))) deleted += 1
    }
    return deleted
  }

  link(sessionId: string, paneId: string, mode: string): Link {
    this.transaction(() => {
      const at = now()
      const existing = this.db
        .prepare('SELECT deleted FROM session_links WHERE session_id = ?')
        .get(sessionId) as Row | undefined
      if (!existing)
        this.insertRow('session_links', {
          session_id: sessionId,
          pane_id: paneId,
          mode,
          display_order: 0,
          created_at: at,
          last_accessed_at: at,
        })
      else if (Number(existing.deleted) === 1)
        this.edit('session_links', 'session_id', sessionId, {
          pane_id: paneId,
          mode,
          deleted: 0,
          display_order: 0,
          created_at: at,
          last_accessed_at: at,
        })
      else this.edit('session_links', 'session_id', sessionId, { pane_id: paneId, mode })
    })
    return this.getLink(sessionId) as Link
  }

  unlink(sessionId: string): boolean {
    return this.transaction(
      () =>
        this.getLink(sessionId) !== null &&
        this.edit('session_links', 'session_id', sessionId, { deleted: 1 }),
    )
  }

  getLink(sessionId: string): Link | null {
    const row = this.db
      .prepare(
        `SELECT ${LINK_COLUMNS} FROM session_links WHERE session_id = ? AND deleted = 0 AND ${LIVE_PANE}`,
      )
      .get(sessionId)
    return (row as unknown as Link | undefined) ?? null
  }

  listLinks(): Link[] {
    return this.db
      .prepare(
        `SELECT ${LINK_COLUMNS} FROM session_links WHERE deleted = 0 AND ${LIVE_PANE} ORDER BY pane_id, mode`,
      )
      .all() as unknown as Link[]
  }

  linksForPane(paneId: string): Link[] {
    return this.db
      .prepare(
        `SELECT ${LINK_COLUMNS} FROM session_links WHERE pane_id = ? AND deleted = 0 AND ${LIVE_PANE} ORDER BY mode`,
      )
      .all(paneId) as unknown as Link[]
  }

  updateLink(sessionId: string, fields: { mode?: string; displayOrder?: number }): void {
    this.transaction(() => {
      if (!this.getLink(sessionId)) return
      const changes: Record<string, Value> = {}
      if (fields.mode !== undefined) changes.mode = fields.mode
      if (fields.displayOrder !== undefined) changes.display_order = fields.displayOrder
      this.edit('session_links', 'session_id', sessionId, changes)
    })
  }

  /** Not a synced change: opening a session must not make every door re-send its tab. */
  touchLink(sessionId: string): void {
    this.db
      .prepare('UPDATE session_links SET last_accessed_at = ? WHERE session_id = ? AND deleted = 0')
      .run(now(), sessionId)
  }

  /** Record that the owner has these sessions open at `at`; keeps the newest `keep`. */
  markSeen(sessionIds: readonly string[], at: number, keep = SEEN_KEEP): void {
    this.transaction(() => {
      const current = this.db.prepare('SELECT seen_at FROM session_seen WHERE session_id = ?')
      const upsert = this.db.prepare(
        `INSERT INTO session_seen (session_id, seen_at, seq) VALUES (?, ?, ?)
         ON CONFLICT (session_id) DO UPDATE SET seen_at = excluded.seen_at, seq = excluded.seq`,
      )
      for (const id of sessionIds) {
        const row = current.get(id) as Row | undefined
        if (!row || at > Number(row.seen_at)) upsert.run(id, at, this.stamp().seq)
      }
      this.db
        .prepare(
          'DELETE FROM session_seen WHERE session_id NOT IN (SELECT session_id FROM session_seen ORDER BY seen_at DESC LIMIT ?)',
        )
        .run(keep)
    })
  }

  /** When each session was last open anywhere (ms). */
  seenAt(): Map<string, number> {
    const rows = this.db.prepare('SELECT session_id, seen_at FROM session_seen').all() as Row[]
    return new Map(rows.map((row) => [String(row.session_id), Number(row.seen_at)]))
  }

  /** Record that a specific user had these sessions open at `at`; keeps the newest `keep` per user. */
  markUserSeen(
    userEmail: string,
    sessionIds: readonly string[],
    at: number,
    keep = SEEN_KEEP,
  ): void {
    const normalized = userEmail.trim().toLowerCase()
    if (!normalized) return
    this.transaction(() => {
      const current = this.db.prepare(
        'SELECT seen_at FROM user_session_seen WHERE user_email = ? AND session_id = ?',
      )
      const upsert = this.db.prepare(
        `INSERT INTO user_session_seen (user_email, session_id, seen_at, seq) VALUES (?, ?, ?, ?)
         ON CONFLICT (user_email, session_id) DO UPDATE SET seen_at = excluded.seen_at, seq = excluded.seq`,
      )
      for (const id of sessionIds) {
        const row = current.get(normalized, id) as Row | undefined
        if (!row || at > Number(row.seen_at)) upsert.run(normalized, id, at, this.stamp().seq)
      }
      this.db
        .prepare(
          `DELETE FROM user_session_seen
           WHERE user_email = ?
             AND session_id NOT IN (
               SELECT session_id FROM user_session_seen WHERE user_email = ? ORDER BY seen_at DESC LIMIT ?
             )`,
        )
        .run(normalized, normalized, keep)
    })
  }

  /** When each session was last open by a specific user (ms). */
  userSeenAt(userEmail: string): Map<string, number> {
    const normalized = userEmail.trim().toLowerCase()
    if (!normalized) return new Map()
    const rows = this.db
      .prepare('SELECT session_id, seen_at FROM user_session_seen WHERE user_email = ?')
      .all(normalized) as Row[]
    return new Map(rows.map((row) => [String(row.session_id), Number(row.seen_at)]))
  }

  /** A restored shared hub must not silently revert to single-owner access. */
  hasSharedAccessHistory(): boolean {
    return Boolean(
      this.db
        .prepare(`
      SELECT 1 WHERE EXISTS (SELECT 1 FROM collab_invites)
        OR EXISTS (SELECT 1 FROM session_owners)
        OR EXISTS (SELECT 1 FROM machine_shares)
        OR EXISTS (SELECT 1 FROM machine_session_owners)
    `)
        .get(),
    )
  }

  /** Work-grant launches and their permissions stay on the granting hub. */
  setSessionOwner(sessionId: string, email: string, name: string, machineScoped = false): void {
    const normalized = email.trim().toLowerCase()
    const label = name.trim() || normalized
    if (!normalized) return
    if (machineScoped) {
      this.db
        .prepare('INSERT OR REPLACE INTO machine_session_owners VALUES (?, ?, ?)')
        .run(sessionId, normalized, label)
      return
    }
    this.transaction(() => {
      this.db.prepare('DELETE FROM machine_session_owners WHERE session_id = ?').run(sessionId)
      const existing = this.db
        .prepare('SELECT session_id FROM session_owners WHERE session_id = ?')
        .get(sessionId)
      if (existing) {
        this.edit('session_owners', 'session_id', sessionId, {
          owner_email: normalized,
          owner_name: label,
          deleted: 0,
        })
      } else {
        this.insertRow('session_owners', {
          session_id: sessionId,
          owner_email: normalized,
          owner_name: label,
        })
      }
    })
  }

  /** Only terminal paths that enforce the machine grant should include scoped creators. */
  sessionOwner(sessionId: string, includeMachineScoped = false): SessionOwner | null {
    const row = this.db
      .prepare(
        `SELECT * FROM (${includeMachineScoped ? TERMINAL_OWNERS : SESSION_OWNERS}) WHERE session_id = ? ORDER BY scoped DESC LIMIT 1`,
      )
      .get(sessionId) as Row | undefined
    return row ? sessionOwnerRow(row) : null
  }

  sessionOwners(includeMachineScoped = false): Map<string, SessionOwner> {
    const rows = this.db
      .prepare(includeMachineScoped ? TERMINAL_OWNERS : SESSION_OWNERS)
      .all() as Row[]
    return new Map(rows.map((row) => [String(row.session_id), sessionOwnerRow(row)]))
  }

  // -- Test-server previews ----------------------------------------------------

  listPreviews(): PreviewRow[] {
    return this.db
      .prepare(
        `SELECT id, project_id, slug, host, port, url, branch, owner_email, owner_name, title, created_at, updated_at
         FROM previews WHERE deleted = 0 ORDER BY updated_at DESC, id`,
      )
      .all() as unknown as PreviewRow[]
  }

  getPreview(id: string): PreviewRow | null {
    const row = this.db
      .prepare(
        `SELECT id, project_id, slug, host, port, url, branch, owner_email, owner_name, title, created_at, updated_at
         FROM previews WHERE id = ? AND deleted = 0`,
      )
      .get(id) as unknown as PreviewRow | undefined
    return row ?? null
  }

  upsertPreview(input: {
    id: string
    projectId: string
    slug: string
    host: string
    port: number
    url: string
    branch?: string | null
    ownerEmail?: string | null
    ownerName?: string | null
    title?: string | null
  }): PreviewRow {
    const at = now()
    this.transaction(() => {
      const existing = this.db.prepare('SELECT id FROM previews WHERE id = ?').get(input.id)
      if (existing) {
        this.edit('previews', 'id', input.id, {
          project_id: input.projectId,
          slug: input.slug,
          host: input.host,
          port: input.port,
          url: input.url,
          branch: input.branch ?? null,
          owner_email: input.ownerEmail ?? null,
          owner_name: input.ownerName ?? null,
          title: input.title ?? null,
          updated_at: at,
          deleted: 0,
        })
      } else {
        this.insertRow('previews', {
          id: input.id,
          project_id: input.projectId,
          slug: input.slug,
          host: input.host,
          port: input.port,
          url: input.url,
          branch: input.branch ?? null,
          owner_email: input.ownerEmail ?? null,
          owner_name: input.ownerName ?? null,
          title: input.title ?? null,
          created_at: at,
          updated_at: at,
        })
      }
    })
    return this.getPreview(input.id) as PreviewRow
  }

  deletePreview(id: string): boolean {
    return this.transaction(() => {
      if (!this.getPreview(id)) return false
      return this.edit('previews', 'id', id, { deleted: 1, updated_at: now() })
    })
  }

  // -- Async change reviews ----------------------------------------------------

  listChangeReviews(): Map<string, ChangeReviewRow> {
    const rows = this.db
      .prepare(
        `SELECT change_key, project_id, status, note, updated_by_email, updated_by_name, updated_at
         FROM change_reviews WHERE deleted = 0`,
      )
      .all() as unknown as ChangeReviewRow[]
    return new Map(rows.map((row) => [row.change_key, row]))
  }

  setChangeReview(input: {
    changeKey: string
    projectId: string
    status: ChangeReviewStatus
    note: string
    updatedByEmail?: string | null
    updatedByName?: string | null
  }): ChangeReviewRow {
    const at = now()
    this.transaction(() => {
      const existing = this.db
        .prepare('SELECT change_key FROM change_reviews WHERE change_key = ?')
        .get(input.changeKey)
      if (existing) {
        this.edit('change_reviews', 'change_key', input.changeKey, {
          project_id: input.projectId,
          status: input.status,
          note: input.note,
          updated_by_email: input.updatedByEmail ?? null,
          updated_by_name: input.updatedByName ?? null,
          updated_at: at,
          deleted: 0,
        })
      } else {
        this.insertRow('change_reviews', {
          change_key: input.changeKey,
          project_id: input.projectId,
          status: input.status,
          note: input.note,
          updated_by_email: input.updatedByEmail ?? null,
          updated_by_name: input.updatedByName ?? null,
          updated_at: at,
        })
      }
    })
    return this.listChangeReviews().get(input.changeKey) as ChangeReviewRow
  }

  // -- Project settings --------------------------------------------------------

  allProjectSettings(): Map<string, ProjectSettings> {
    const rows = this.db.prepare('SELECT * FROM project_settings WHERE deleted = 0').all() as Row[]
    return new Map(rows.map((row) => [String(row.project_id), settings(row)]))
  }

  billingEnabled(projectId: string): boolean {
    return !!this.db
      .prepare(
        'SELECT 1 FROM project_settings WHERE project_id = ? AND deleted = 0 AND billing_enabled = 1',
      )
      .get(projectId)
  }

  getProjectSettings(projectId: string): ProjectSettings | null {
    const row = this.db
      .prepare('SELECT * FROM project_settings WHERE project_id = ? AND deleted = 0')
      .get(projectId) as Row | undefined
    return row ? settings(row) : null
  }

  // Monitors are owner-only on all surfaces, including peer replication.
  // Each hub starts with the same unedited defaults and shared history keys.
  // No sync stamp until an owner changes a setting. A removed row stays removed.
  initBuiltinMonitors(defaults: MonitorConfig[]) {
    this.transaction(() => {
      const seed = this.db.prepare(
        'INSERT OR IGNORE INTO monitors(id, data, series, policy) VALUES(?, ?, ?, ?)',
      )
      for (const m of defaults) seed.run(m.id, JSON.stringify(m), m.id, m.id)
    })
  }

  restoreBuiltinMonitor(config: MonitorConfig) {
    this.transaction(() => {
      const removed = this.db.prepare('SELECT deleted FROM monitors WHERE id=?').get(config.id)
      if (!removed?.deleted) return
      this.edit('monitors', 'id', config.id, {
        data: JSON.stringify(config),
        series: randomUUID(),
        policy: randomUUID(),
        deleted: 0,
      })
      // A restart may replay the last Status row from before the removal.
      this.resetMonitor(config.id)
      this.setNoticeChoice(config.id, 'phone', false)
      this.setNoticeChoice(config.id, 'desktop', false)
    })
  }

  monitorSettings(): MonitorConfig[] {
    return this.monitorRules().map(({ config }) => config)
  }

  monitorRules() {
    const rows = this.db
      .prepare('SELECT data, sync_at FROM monitors WHERE deleted = 0 ORDER BY id')
      .all()
    return rows.map((row) => ({
      config: JSON.parse(String(row.data)) as MonitorConfig,
      unedited: row.sync_at === 0,
    }))
  }

  monitorSetting(id: string): MonitorConfig | null {
    const row = this.db.prepare('SELECT data FROM monitors WHERE id=? AND deleted=0').get(id)
    return row ? (JSON.parse(String(row.data)) as MonitorConfig) : null
  }

  // A phone can ask for this at each signed health check. Read only the two
  // indexed summary values per target, without parsing any hourly history.
  monitorHeads() {
    const rows = this.db
      .prepare(`SELECT m.data, m.sync_at,
       (SELECT latest FROM monitor_hours WHERE monitor=m.series AND deleted=0 ORDER BY observed DESC LIMIT 1) AS latest,
       (SELECT last_round FROM monitor_hours WHERE monitor=m.series AND deleted=0 AND scheduled IS NOT NULL ORDER BY scheduled DESC LIMIT 1) AS last
       FROM monitors m WHERE m.deleted=0 ORDER BY m.id`)
      .all()
    const sample = (value: unknown): MonitorSample | null => {
      const data = value ? (JSON.parse(String(value)) as MonitorSample) : null
      return data?.reset ? null : data
    }
    return rows.map((row) => {
      const config = JSON.parse(String(row.data)) as MonitorConfig
      const latest = row.latest ? (JSON.parse(String(row.latest)) as MonitorSample) : null
      return {
        config,
        unedited: row.sync_at === 0,
        latest: latest?.reset ? (config.enabled ? null : (latest.lastReading ?? null)) : latest,
        last: sample(row.last),
      }
    })
  }

  monitorPolicy(id: string): string | null {
    const row = this.db.prepare('SELECT policy FROM monitors WHERE id=? AND deleted=0').get(id)
    return row ? String(row.policy) : null
  }

  saveMonitor(config: MonitorConfig, reset: boolean, remove = false, restart = false) {
    this.transaction(() => {
      const { id } = config
      const current = this.db
        .prepare('SELECT series, policy FROM monitors WHERE id=? AND deleted=0')
        .get(id)
      // A standby can have older observations we haven't seen. A replacement
      // address gets a new series, even if we later switch back to the first one.
      if (current && (remove || reset)) {
        for (const row of this.db
          .prepare('SELECT id FROM monitor_hours WHERE monitor = ? AND deleted = 0')
          .all(current.series))
          this.edit('monitor_hours', 'id', String(row.id), {
            deleted: 1,
            data: '[]',
            last_round: null,
            latest: '{}',
          })
      }
      if (remove) {
        this.edit('monitors', 'id', id, { deleted: 1, data: '{}' })
        for (const channel of ['phone', 'desktop'])
          this.edit('notice_choices', 'choice', `${channel}:${id}`, { deleted: 1 })
        return
      }
      const fields = {
        data: JSON.stringify(config),
        series: !current || reset ? randomUUID() : String(current.series),
        // Claim the seeded policy even if the owner's first save equals the defaults.
        policy:
          !current || current.policy === id || reset || restart
            ? randomUUID()
            : String(current.policy),
      }
      if (current) this.edit('monitors', 'id', id, fields)
      else this.insertRow('monitors', { id, ...fields })
      if (restart && !reset) this.resetMonitor(id)
      this.setNoticeChoice(id, 'phone', config.alerts)
    })
  }

  private resetMonitor(id: string) {
    const latest = this.latestMonitorSample(id)
    this.appendMonitorSample(id, {
      at: Math.floor(this.wall() / 1000),
      manual: false,
      streak: 0,
      incident: false,
      reset: true,
      ...(latest && { lastReading: latest }),
      state: 'unknown',
      detail: 'Check changed or paused.',
      ms: null,
      days: null,
    })
  }

  latestMonitorSample(id: string, scheduled = false, includeReset = false): MonitorSample | null {
    const row = this.db
      .prepare(
        scheduled
          ? 'SELECT last_round AS data FROM monitor_hours WHERE monitor=(SELECT series FROM monitors WHERE id=? AND deleted=0) AND deleted=0 AND scheduled IS NOT NULL ORDER BY scheduled DESC LIMIT 1'
          : 'SELECT latest AS data FROM monitor_hours WHERE monitor=(SELECT series FROM monitors WHERE id=? AND deleted=0) AND deleted=0 ORDER BY observed DESC LIMIT 1',
      )
      .get(id)
    if (!row) return null
    const sample = JSON.parse(String(row.data)) as MonitorSample
    return sample.reset && !includeReset ? null : sample
  }

  monitorSamples(id: string, since: number): MonitorSample[] {
    const rows = this.db
      .prepare(
        'SELECT data FROM monitor_hours WHERE monitor=(SELECT series FROM monitors WHERE id=? AND deleted=0) AND deleted=0 AND observed >= ?',
      )
      .all(id, since)
    return rows
      .flatMap((row) => JSON.parse(String(row.data)) as MonitorSample[])
      .filter((s) => s.at >= since)
      .sort((a, b) => a.at - b.at)
  }

  appendMonitorSample(target: string, sample: MonitorSample) {
    // A week plus the current partial hour, per worker. Sync one small
    // bucket per change, with separate keys across a handover.
    const hour = Math.floor(sample.at / 3600)
    this.transaction(() => {
      const active = this.db
        .prepare('SELECT series FROM monitors WHERE id=? AND deleted=0')
        .get(target)
      if (!active) return
      const monitor = String(active.series)
      const id = `${monitor}/${this.hostName}/${hour % (7 * 24 + 1)}`
      const row = this.db.prepare('SELECT hour,data FROM monitor_hours WHERE id=?').get(id)
      const samples: MonitorSample[] = row?.hour === hour ? JSON.parse(String(row.data)) : []
      // A burst of manual checks shouldn't grow the synced row without bound.
      const last = samples.at(-1)
      if (last?.manual && sample.manual && Math.floor(last.at / 60) === Math.floor(sample.at / 60))
        samples.pop()
      samples.push(sample)
      const scheduled = samples.findLast((s) => !s.manual)
      const fields = {
        monitor,
        hour,
        observed: sample.at,
        scheduled: scheduled?.at ?? null,
        last_round: scheduled ? JSON.stringify(scheduled) : null,
        latest: JSON.stringify(sample),
        data: JSON.stringify(samples),
      }
      if (row) this.edit('monitor_hours', 'id', id, { ...fields, deleted: 0 })
      else this.insertRow('monitor_hours', { id, ...fields })
    })
  }

  // -- Notification choices ----------------------------------------------------

  /** What the owner chose for a type on a channel; null when no choice is saved. */
  noticeChoice(type: string, channel: 'phone' | 'desktop'): boolean | null {
    const row = this.db
      .prepare('SELECT value FROM notice_choices WHERE choice = ? AND deleted = 0')
      .get(`${channel}:${type}`) as Row | undefined
    return row === undefined ? null : Number(row.value) === 1
  }

  machineShares(): MachineShare[] {
    return this.db
      .prepare(`SELECT id, grantor, email, host, hostname, machine_fingerprint AS machineFingerprint, project, scope,
          expires_at AS expiresAt, granted_at AS grantedAt FROM machine_shares`)
      .all() as unknown as MachineShare[]
  }

  setMachineShare(row: MachineShare): void {
    this.db
      .prepare(`INSERT OR REPLACE INTO machine_shares
        (id, grantor, email, host, hostname, machine_fingerprint, project, scope, expires_at, granted_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(
        row.id,
        row.grantor,
        row.email,
        row.host,
        row.hostname,
        row.machineFingerprint,
        row.project,
        row.scope,
        row.expiresAt,
        row.grantedAt,
      )
  }

  deleteMachineShare(id: string): void {
    this.db.prepare('DELETE FROM machine_shares WHERE id=?').run(id)
  }

  /** Preferences never grant access. Session placement checks the current roster and grants. */
  sessionHostOrder(account: string): string[] {
    const row = this.db
      .prepare('SELECT hosts FROM session_host_orders WHERE account=? AND deleted=0')
      .get(account)
    return row ? (JSON.parse(String(row.hosts)) as string[]) : []
  }

  setSessionHostOrder(account: string, order: string[]): void {
    const hosts = JSON.stringify(order)
    this.transaction(() => {
      if (this.db.prepare('SELECT 1 FROM session_host_orders WHERE account=?').get(account)) {
        this.edit('session_host_orders', 'account', account, {
          hosts,
          deleted: order.length ? 0 : 1,
        })
      } else if (order.length) this.insertRow('session_host_orders', { account, hosts })
    })
  }

  /** Every saved choice, by type. */
  noticeChoices(): Map<string, { phone: boolean | null; desktop: boolean | null }> {
    const rows = this.db
      .prepare('SELECT choice, value FROM notice_choices WHERE deleted = 0')
      .all() as Row[]
    const choices = new Map<string, { phone: boolean | null; desktop: boolean | null }>()
    for (const row of rows) {
      const choice = String(row.choice)
      const split = choice.indexOf(':')
      const type = choice.slice(split + 1)
      const channel = choice.slice(0, split) === 'phone' ? 'phone' : 'desktop'
      const known = choices.get(type) ?? { phone: null, desktop: null }
      choices.set(type, { ...known, [channel]: Number(row.value) === 1 })
    }
    return choices
  }

  /** Saves one switch. */
  setNoticeChoice(type: string, channel: 'phone' | 'desktop', value: boolean): void {
    const choice = `${channel}:${type}`
    const stored = value ? 1 : 0
    this.transaction(() => {
      const existing = this.db
        .prepare('SELECT 1 FROM notice_choices WHERE choice = ?')
        .get(choice) as Row | undefined
      if (existing) this.edit('notice_choices', 'choice', choice, { value: stored, deleted: 0 })
      else this.insertRow('notice_choices', { choice, value: stored })
    })
  }

  /** Tombstones the settings of projects not in `projectIds` (never all of them: an empty list prunes nothing). */
  pruneProjectSettings(projectIds: ReadonlySet<string>): number {
    if (projectIds.size === 0) return 0
    return this.transaction(() => {
      let deleted = 0
      for (const id of this.allProjectSettings().keys())
        if (!projectIds.has(id) && this.edit('project_settings', 'project_id', id, { deleted: 1 }))
          deleted += 1
      return deleted
    })
  }

  /** Create or update; only the given fields change on an existing row. */
  upsertProjectSettings(
    projectId: string,
    fields: {
      enabled?: boolean
      activeMode?: string
      displayOrder?: number
      billingEnabled?: boolean
      billingClient?: string | null
      billingRole?: string | null
      billingRates?: Record<string, number>
      billingBaseRateCents?: number
      billingDiscounts?: BillingDiscount[]
      billingRoundMin?: number
      billingIdleMin?: number
      billingRetainerCents?: number
      billingRetainerLabel?: string | null
      billingRetainerIncludesHours?: boolean
      billingRetainerHours?: number | null
      billingRetainerRollover?: boolean
      billingOverageRateCents?: number | null
      billingRecurringExpenses?: RecurringExpenseTemplate[]
    },
  ): ProjectSettings {
    this.transaction(() => {
      const at = now()
      const existing = this.db
        .prepare('SELECT deleted FROM project_settings WHERE project_id = ?')
        .get(projectId) as Row | undefined
      const fresh = {
        enabled: fields.enabled ? 1 : 0,
        display_order: fields.displayOrder ?? 0,
        active_mode: fields.activeMode ?? 'shell',
        billing_enabled: fields.billingEnabled ? 1 : 0,
        billing_client: fields.billingClient ?? null,
        billing_role: fields.billingRole ?? null,
        billing_rates: JSON.stringify(fields.billingRates ?? {}),
        billing_base_rate_cents: fields.billingBaseRateCents ?? 0,
        billing_discounts: JSON.stringify(fields.billingDiscounts ?? []),
        billing_round_min: fields.billingRoundMin ?? DEFAULT_BILLING_ROUND_MIN,
        billing_idle_min: fields.billingIdleMin ?? DEFAULT_BILLING_IDLE_MIN,
        billing_retainer_cents: fields.billingRetainerCents ?? 0,
        billing_retainer_label: fields.billingRetainerLabel ?? null,
        billing_retainer_includes_hours: fields.billingRetainerIncludesHours === false ? 0 : 1,
        billing_retainer_hours: fields.billingRetainerHours ?? null,
        billing_retainer_rollover: fields.billingRetainerRollover ? 1 : 0,
        billing_overage_rate_cents: fields.billingOverageRateCents ?? null,
        billing_recurring_expenses: JSON.stringify(fields.billingRecurringExpenses ?? []),
      }
      if (!existing)
        this.insertRow('project_settings', {
          project_id: projectId,
          ...fresh,
          created_at: at,
          updated_at: at,
        })
      else if (Number(existing.deleted) === 1)
        this.edit('project_settings', 'project_id', projectId, {
          ...fresh,
          deleted: 0,
          created_at: at,
          updated_at: at,
        })
      else {
        const changes: Record<string, Value> = {}
        if (fields.enabled !== undefined) changes.enabled = fields.enabled ? 1 : 0
        if (fields.displayOrder !== undefined) changes.display_order = fields.displayOrder
        if (fields.activeMode !== undefined) changes.active_mode = fields.activeMode
        if (fields.billingEnabled !== undefined)
          changes.billing_enabled = fields.billingEnabled ? 1 : 0
        if (fields.billingClient !== undefined) changes.billing_client = fields.billingClient
        if (fields.billingRole !== undefined) changes.billing_role = fields.billingRole
        if (fields.billingRates !== undefined)
          changes.billing_rates = JSON.stringify(fields.billingRates)
        if (fields.billingBaseRateCents !== undefined)
          changes.billing_base_rate_cents = Math.max(0, Math.round(fields.billingBaseRateCents))
        if (fields.billingDiscounts !== undefined)
          changes.billing_discounts = JSON.stringify(fields.billingDiscounts)
        if (fields.billingRoundMin !== undefined) changes.billing_round_min = fields.billingRoundMin
        if (fields.billingIdleMin !== undefined) changes.billing_idle_min = fields.billingIdleMin
        if (fields.billingRetainerCents !== undefined)
          changes.billing_retainer_cents = Math.max(0, Math.round(fields.billingRetainerCents))
        if (fields.billingRetainerLabel !== undefined)
          changes.billing_retainer_label = fields.billingRetainerLabel
        if (fields.billingRetainerIncludesHours !== undefined)
          changes.billing_retainer_includes_hours = fields.billingRetainerIncludesHours ? 1 : 0
        if (fields.billingRetainerHours !== undefined)
          changes.billing_retainer_hours = fields.billingRetainerHours
        if (fields.billingRetainerRollover !== undefined)
          changes.billing_retainer_rollover = fields.billingRetainerRollover ? 1 : 0
        if (fields.billingOverageRateCents !== undefined)
          changes.billing_overage_rate_cents = fields.billingOverageRateCents
        if (fields.billingRecurringExpenses !== undefined)
          changes.billing_recurring_expenses = JSON.stringify(fields.billingRecurringExpenses)
        if (this.edit('project_settings', 'project_id', projectId, changes))
          this.db
            .prepare('UPDATE project_settings SET updated_at = ? WHERE project_id = ?')
            .run(at, projectId)
      }
    })
    return settings(
      this.db.prepare('SELECT * FROM project_settings WHERE project_id = ?').get(projectId) as Row,
    )
  }

  // -- Collaborator invites (hub-local) ---------------------------------------

  private inviteFromRow(row: Row): CollabInviteRow {
    return {
      id: String(row.id),
      email: String(row.email),
      name: String(row.name),
      role: row.role === 'owner' ? 'owner' : 'collaborator',
      permissions_json: String(row.permissions_json),
      device_slug: row.device_slug === null ? null : String(row.device_slug),
      domain_mode: row.domain_mode === 'custom' ? 'custom' : 'host',
      custom_domain: row.custom_domain === null ? null : String(row.custom_domain),
      peer_hostname: row.peer_hostname === null ? null : String(row.peer_hostname),
      fleet_hostname: row.fleet_hostname === null ? null : String(row.fleet_hostname),
      preview_hostname: row.preview_hostname === null ? null : String(row.preview_hostname),
      tunnel_id: row.tunnel_id === null ? null : String(row.tunnel_id),
      access_app_id: row.access_app_id === null ? null : String(row.access_app_id),
      access_aud: row.access_aud === null ? null : String(row.access_aud),
      status: String(row.status) as CollabInviteStatus,
      enrolled_os: row.enrolled_os === null ? null : String(row.enrolled_os),
      enrolled_vm_mode: row.enrolled_vm_mode === null ? null : String(row.enrolled_vm_mode),
      enrolled_device: row.enrolled_device === null ? null : String(row.enrolled_device),
      enrolled_public_key:
        row.enrolled_public_key === null ? null : String(row.enrolled_public_key),
      enrolled_code: row.enrolled_code === null ? null : String(row.enrolled_code),
      created_by_email: row.created_by_email === null ? null : String(row.created_by_email),
      created_at: String(row.created_at),
      expires_at: String(row.expires_at),
      updated_at: String(row.updated_at),
    }
  }

  listCollabInvites(): CollabInviteRow[] {
    const rows = this.db
      .prepare('SELECT * FROM collab_invites ORDER BY created_at DESC')
      .all() as Row[]
    return rows.map((row) => this.inviteFromRow(row))
  }

  getCollabInvite(id: string): CollabInviteRow | null {
    const row = this.db.prepare('SELECT * FROM collab_invites WHERE id = ?').get(id) as
      | Row
      | undefined
    return row ? this.inviteFromRow(row) : null
  }

  /** Hub-local enrollment capability. An earlier installer needs name-based dial order. */
  collabPeerDials(id: string): boolean {
    return this.meta(`collab_invite_dial:${id}`) === '1'
  }

  createCollabInvite(input: {
    id: string
    email: string
    name: string
    role: 'owner' | 'collaborator'
    permissionsJson: string
    deviceSlug?: string | null
    domainMode?: 'host' | 'custom'
    customDomain?: string | null
    peerHostname?: string | null
    fleetHostname?: string | null
    previewHostname?: string | null
    tunnelId?: string | null
    accessAppId?: string | null
    accessAud?: string | null
    createdByEmail?: string | null
    expiresAt: string
  }): CollabInviteRow {
    const at = now()
    this.db
      .prepare(
        `INSERT INTO collab_invites (
          id, email, name, role, permissions_json, device_slug, domain_mode, custom_domain,
          peer_hostname, fleet_hostname, preview_hostname, tunnel_id, access_app_id, access_aud,
          status, created_by_email, created_at, expires_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?)`,
      )
      .run(
        input.id,
        input.email.trim().toLowerCase(),
        input.name.trim(),
        input.role,
        input.permissionsJson,
        input.deviceSlug ?? null,
        input.domainMode ?? 'host',
        input.customDomain ?? null,
        input.peerHostname ?? null,
        input.fleetHostname ?? null,
        input.previewHostname ?? null,
        input.tunnelId ?? null,
        input.accessAppId ?? null,
        input.accessAud ?? null,
        input.createdByEmail ?? null,
        at,
        input.expiresAt,
        at,
      )
    return this.getCollabInvite(input.id) as CollabInviteRow
  }

  updateCollabInvite(
    id: string,
    patch: Partial<{
      name: string
      role: 'owner' | 'collaborator'
      permissions_json: string
      device_slug: string | null
      domain_mode: 'host' | 'custom'
      custom_domain: string | null
      peer_hostname: string | null
      fleet_hostname: string | null
      preview_hostname: string | null
      tunnel_id: string | null
      access_app_id: string | null
      access_aud: string | null
      status: CollabInviteStatus
      enrolled_os: string | null
      enrolled_vm_mode: string | null
      enrolled_device: string | null
      enrolled_public_key: string | null
      enrolled_code: string | null
    }>,
    enrollment?: { peerDials: boolean },
  ): CollabInviteRow | null {
    const existing = this.getCollabInvite(id)
    if (!existing) return null
    const entries = Object.entries(patch).filter(([, v]) => v !== undefined)
    if (entries.length === 0) return existing
    const sets = entries.map(([k]) => `${k} = ?`)
    sets.push('updated_at = ?')
    const values = entries.map(([, v]) => v as Value)
    values.push(now(), id)
    this.transaction(() => {
      this.db.prepare(`UPDATE collab_invites SET ${sets.join(', ')} WHERE id = ?`).run(...values)
      if (enrollment) this.setMeta(`collab_invite_dial:${id}`, enrollment.peerDials ? '1' : '0')
    })
    return this.getCollabInvite(id)
  }

  // -- Ask snoozes (hub-local, never synced across peers) ---------------------

  private snoozeFromRow(row: Row): SnoozeRow {
    return {
      ask_id: String(row.ask_id),
      until: Number(row.until),
      created_at: Number(row.created_at),
      reminded_at:
        row.reminded_at === null || row.reminded_at === undefined ? null : Number(row.reminded_at),
    }
  }

  getSnooze(askId: string): SnoozeRow | null {
    const row = this.db
      .prepare('SELECT ask_id, until, created_at, reminded_at FROM snoozes WHERE ask_id = ?')
      .get(askId) as Row | undefined
    return row ? this.snoozeFromRow(row) : null
  }

  /** Active local snoozes whose deadline is still in the future, soonest first. */
  listActiveSnoozes(nowMs = this.wall()): SnoozeRow[] {
    const rows = this.db
      .prepare(
        'SELECT ask_id, until, created_at, reminded_at FROM snoozes WHERE until > ? ORDER BY until ASC, ask_id ASC',
      )
      .all(nowMs) as Row[]
    return rows.map((row) => this.snoozeFromRow(row))
  }

  /** Local snoozes whose deadline has arrived and whose wake reminder has not yet been sent. */
  dueSnoozes(nowMs = this.wall()): SnoozeRow[] {
    const rows = this.db
      .prepare(
        'SELECT ask_id, until, created_at, reminded_at FROM snoozes WHERE until <= ? AND reminded_at IS NULL ORDER BY until ASC, ask_id ASC',
      )
      .all(nowMs) as Row[]
    return rows.map((row) => this.snoozeFromRow(row))
  }

  /** Creates or replaces a local snooze for an ask; clears any prior `reminded_at`. */
  upsertSnooze(askId: string, until: number, createdAt = this.wall()): SnoozeRow {
    this.db
      .prepare(
        `INSERT INTO snoozes (ask_id, until, created_at, reminded_at) VALUES (?, ?, ?, NULL)
         ON CONFLICT (ask_id) DO UPDATE SET
           until = excluded.until,
           created_at = excluded.created_at,
           reminded_at = NULL`,
      )
      .run(askId, until, createdAt)
    return this.getSnooze(askId) as SnoozeRow
  }

  /** Removes a local snooze (manual Wake or ask closed); returns true if a row existed. */
  deleteSnooze(askId: string): boolean {
    const result = this.db.prepare('DELETE FROM snoozes WHERE ask_id = ?').run(askId)
    return Number(result.changes) > 0
  }

  /** Atomically marks one due snooze reminded so concurrent ticks never send twice. */
  claimSnooze(askId: string, nowMs = this.wall()): SnoozeRow | null {
    return this.transaction(() => {
      const result = this.db
        .prepare(
          'UPDATE snoozes SET reminded_at = ? WHERE ask_id = ? AND until <= ? AND reminded_at IS NULL',
        )
        .run(nowMs, askId, nowMs)
      if (Number(result.changes) === 0) return null
      return this.getSnooze(askId)
    })
  }

  /** Releases a claimed snooze when queuing the wake notice failed, if its deadline did not move. */
  releaseSnooze(askId: string, until: number): void {
    this.db
      .prepare('UPDATE snoozes SET reminded_at = NULL WHERE ask_id = ? AND until = ?')
      .run(askId, until)
  }

  // -- Local raw time activity (hub-local, NEVER synced across peers) ---------

  private activityFromRow(row: Row): TimeActivityRow {
    return {
      id: String(row.id),
      project_id: String(row.project_id),
      user_email: String(row.user_email),
      kind: String(row.kind),
      at: Number(row.at),
      session_id:
        row.session_id === null || row.session_id === undefined ? null : String(row.session_id),
      ref: row.ref === null || row.ref === undefined ? null : String(row.ref),
      meta_json:
        row.meta_json === null || row.meta_json === undefined ? null : String(row.meta_json),
    }
  }

  /** Record one local raw human-activity event without touching sync state. */
  recordTimeActivity(input: {
    id?: string
    projectId: string
    userEmail: string
    kind: string
    at?: number
    sessionId?: string | null
    ref?: string | null
    metaJson?: string | null
    dedupeByRef?: boolean
  }): TimeActivityRow {
    const projectId = input.projectId.trim().toLowerCase()
    const userEmail = input.userEmail.trim().toLowerCase()
    const at = input.at ?? this.wall()
    const ref = input.ref?.trim() || null
    if (input.dedupeByRef && ref) {
      const existing = this.db
        .prepare(
          `SELECT id, project_id, user_email, kind, at, session_id, ref, meta_json
           FROM time_activity WHERE project_id = ? AND user_email = ? AND kind = ? AND ref = ? LIMIT 1`,
        )
        .get(projectId, userEmail, input.kind, ref) as Row | undefined
      if (existing) {
        if (input.kind === 'git_commit' && input.metaJson && !existing.meta_json) {
          this.db
            .prepare('UPDATE time_activity SET meta_json=? WHERE id=?')
            .run(input.metaJson, String(existing.id))
          existing.meta_json = input.metaJson
        }
        return this.activityFromRow(existing)
      }
    }
    const id = input.id?.trim() || randomUUID()
    this.db
      .prepare(
        `INSERT INTO time_activity (id, project_id, user_email, kind, at, session_id, ref, meta_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        projectId,
        userEmail,
        input.kind,
        Math.trunc(at),
        input.sessionId ?? null,
        ref,
        input.metaJson ?? null,
      )
    return {
      id,
      project_id: projectId,
      user_email: userEmail,
      kind: input.kind,
      at: Math.trunc(at),
      session_id: input.sessionId ?? null,
      ref,
      meta_json: input.metaJson ?? null,
    }
  }

  hasRunningClock(user: string, at: number) {
    for (const [id, settings] of this.allProjectSettings()) {
      if (!settings.billing_enabled) continue
      if (
        this.db
          .prepare(`SELECT 1 FROM time_activity WHERE project_id=? AND user_email=?
         AND at BETWEEN ? AND ? AND kind NOT IN ('git_commit','ws_visible') LIMIT 1`)
          .get(id, user, at - settings.billing_idle_min * 60000, at)
      )
        return true
    }
    return false
  }

  attachOutcome(id: string, outcome: { title: string; description: string; uncertain: boolean }) {
    const changed = this.db
      .prepare(
        `UPDATE time_activity SET meta_json=json_insert(
        json_insert(COALESCE(meta_json,'{}'),'$.outcomes',json('[]')),
        '$.outcomes[#]',json(?)) WHERE id=?`,
      )
      .run(JSON.stringify(outcome), id)
    if (!changed.changes) throw new Error('Missing work activity')
  }

  // Keep work notes with their local activity. No new clock event, sync row or time entry.
  recordWorkNotes(cursor: string, next: number, notes: Map<string, string[]>, turn: string) {
    this.transaction(() => {
      if (Number(this.meta(cursor)) >= next) return
      const save = this.db.prepare(
        "UPDATE time_activity SET meta_json=json_set(COALESCE(meta_json,'{}'),'$.workNotes',json(?)) WHERE id=? AND kind!='git_commit'",
      )
      for (const [id, lines] of notes) save.run(JSON.stringify(lines), id)
      this.setMeta(cursor + ':turn', turn)
      this.setMeta(cursor, String(next))
    })
  }

  /** List local raw activity events for a project (optionally filtered by user and time window). */
  listTimeActivity(filter: {
    projectId: string
    sessionId?: string
    userEmail?: string
    fromMs?: number
    toMs?: number
  }): TimeActivityRow[] {
    const clauses: string[] = ['project_id = ?']
    const values: Value[] = [filter.projectId.trim().toLowerCase()]
    if (filter.sessionId) {
      clauses.push('session_id = ?')
      values.push(filter.sessionId)
    }
    if (filter.userEmail) {
      clauses.push('user_email = ?')
      values.push(filter.userEmail.trim().toLowerCase())
    }
    if (filter.fromMs !== undefined) {
      clauses.push('at >= ?')
      values.push(Math.trunc(filter.fromMs))
    }
    if (filter.toMs !== undefined) {
      clauses.push('at <= ?')
      values.push(Math.trunc(filter.toMs))
    }
    const rows = this.db
      .prepare(
        `SELECT id, project_id, user_email, kind, at, session_id, ref, meta_json
         FROM time_activity WHERE ${clauses.join(' AND ')} ORDER BY at ASC, id ASC`,
      )
      .all(...values) as Row[]
    return rows.map((row) => this.activityFromRow(row))
  }

  /**
   * Query raw `time_activity` events covering `[fromMs, toMs]` and expand backward/forward
   * per user until an actual inactivity gap (`> idleGapMs`) is found (bounded by `maxExpandMs`,
   * default 24h on each side) so continuous sessions crossing the window edge are never truncated
   * into overlapping duplicate draft blocks.
   */
  listContiguousTimeActivity(filter: {
    projectId: string
    fromMs: number
    toMs: number
    idleGapMs: number
    maxExpandMs?: number
  }): TimeActivityRow[] {
    const projectId = filter.projectId.trim().toLowerCase()
    const idleGapMs = Math.max(60_000, Math.trunc(filter.idleGapMs))
    const maxExpandMs = Math.max(idleGapMs, Math.trunc(filter.maxExpandMs ?? 24 * 60 * 60_000))
    const chunkMs = Math.max(idleGapMs * 12, 60 * 60_000)

    let cursorFrom = Math.trunc(filter.fromMs) - idleGapMs
    let cursorTo = Math.trunc(filter.toMs) + idleGapMs
    const minLimit = Math.trunc(filter.fromMs) - maxExpandMs
    const maxLimit = Math.trunc(filter.toMs) + maxExpandMs

    const byId = new Map<string, TimeActivityRow>()
    const earliestByUser = new Map<string, number>()
    const latestByUser = new Map<string, number>()

    const absorb = (rows: TimeActivityRow[]) => {
      for (const row of rows) {
        if (!byId.has(row.id)) byId.set(row.id, row)
        const user = row.user_email.toLowerCase()
        const prevMin = earliestByUser.get(user)
        if (prevMin === undefined || row.at < prevMin) earliestByUser.set(user, row.at)
        const prevMax = latestByUser.get(user)
        if (prevMax === undefined || row.at > prevMax) latestByUser.set(user, row.at)
      }
    }

    absorb(this.listTimeActivity({ projectId, fromMs: cursorFrom, toMs: cursorTo }))

    // Expand backward until no user has an event within `idleGapMs` of the left boundary.
    while (cursorFrom > minLimit) {
      const boundaryUsers = new Set<string>()
      for (const [user, minAt] of earliestByUser) {
        if (minAt - cursorFrom <= idleGapMs) boundaryUsers.add(user)
      }
      if (boundaryUsers.size === 0) break
      const nextFrom = Math.max(minLimit, cursorFrom - chunkMs)
      const chunk = this.listTimeActivity({ projectId, fromMs: nextFrom, toMs: cursorFrom - 1 })
      if (chunk.length === 0) break
      // Walk chunk in reverse chronological order per boundary user to connect continuous chains.
      let connectedAny = false
      const byUser = new Map<string, TimeActivityRow[]>()
      for (const row of chunk) {
        const user = row.user_email.toLowerCase()
        if (!boundaryUsers.has(user)) continue
        let list = byUser.get(user)
        if (!list) {
          list = []
          byUser.set(user, list)
        }
        list.push(row)
      }
      for (const [user, list] of byUser) {
        let anchor = earliestByUser.get(user) as number
        for (let i = list.length - 1; i >= 0; i -= 1) {
          const row = list[i]
          if (anchor - row.at <= idleGapMs) {
            if (!byId.has(row.id)) byId.set(row.id, row)
            anchor = row.at
            earliestByUser.set(user, anchor)
            connectedAny = true
          } else {
            break
          }
        }
      }
      cursorFrom = nextFrom
      if (!connectedAny) break
    }

    // Expand forward until no user has an event within `idleGapMs` of the right boundary.
    while (cursorTo < maxLimit) {
      const boundaryUsers = new Set<string>()
      for (const [user, maxAt] of latestByUser) {
        if (cursorTo - maxAt <= idleGapMs) boundaryUsers.add(user)
      }
      if (boundaryUsers.size === 0) break
      const nextTo = Math.min(maxLimit, cursorTo + chunkMs)
      const chunk = this.listTimeActivity({ projectId, fromMs: cursorTo + 1, toMs: nextTo })
      if (chunk.length === 0) break
      let connectedAny = false
      const byUser = new Map<string, TimeActivityRow[]>()
      for (const row of chunk) {
        const user = row.user_email.toLowerCase()
        if (!boundaryUsers.has(user)) continue
        let list = byUser.get(user)
        if (!list) {
          list = []
          byUser.set(user, list)
        }
        list.push(row)
      }
      for (const [user, list] of byUser) {
        let anchor = latestByUser.get(user) as number
        for (const row of list) {
          if (row.at - anchor <= idleGapMs) {
            if (!byId.has(row.id)) byId.set(row.id, row)
            anchor = row.at
            latestByUser.set(user, anchor)
            connectedAny = true
          } else {
            break
          }
        }
      }
      cursorTo = nextTo
      if (!connectedAny) break
    }

    return [...byId.values()].sort((a, b) => a.at - b.at || a.id.localeCompare(b.id))
  }

  /** One synchronous draft pass. A later pass (in particular after awaiting a reviewer)
   * reads again, including exclusions, late activity and decisions on other projects. */
  reviewReads(
    project: string,
    entries: TimeEntryRow[],
    identities: string[],
    contextMs: number,
  ): Pick<WebStore, 'ownerBilling' | 'invoiceReview' | 'listTimeActivity'> & {
    invoiceOverlap(
      entry: TimeEntryRow,
      identities: string[],
      counts: (other: TimeEntryRow) => boolean,
    ): boolean
  } {
    let first = entries[0]!.started_at
    let last = first
    let from = Infinity
    let to = -Infinity
    for (const entry of entries) {
      if (entry.started_at < first) first = entry.started_at
      if (entry.ended_at > last) last = entry.ended_at
      if (entry.started_at > last) last = entry.started_at
      from = Math.min(from, Date.parse(entry.started_at))
      to = Math.max(to, Date.parse(entry.ended_at))
    }
    const local = this.listTimeActivity({ projectId: project, fromMs: from, toMs: to + contextMs })
    const people = JSON.stringify(identities)
    // Other projects supply conflict signals only. Never merge their evidence into local work.
    const activity = this.db
      .prepare(`SELECT at, user_email, kind FROM time_activity WHERE project_id!=?
        AND at BETWEEN ? AND ? AND kind NOT IN ('ws_visible','clock_stop')
        AND user_email IN (SELECT value FROM json_each(?)) ORDER BY at`)
      .all(project, from, to, people)
      .map((row) => ({ at: Number(row.at), email: String(row.user_email), kind: row.kind }))
    const candidates = this.db
      .prepare(`SELECT * FROM time_entries WHERE deleted=0 AND started_at<=?
        AND (started_at>=? OR ended_at>?) AND user_email IN (SELECT value FROM json_each(?))
        AND (project_id!=? OR ?)`)
      .all(last, first, first, people, project, Number(identities.length > 1))
      .map((row) => this.timeEntryFromRow(row))
    const keys = entries.map((entry) => project + ':' + entry.id)
    const requested = new Set(keys)
    const reviews = new Map(
      this.db
        .prepare(`SELECT id,data FROM invoice_reviews WHERE project_id=? AND deleted=0
          AND id IN (SELECT value FROM json_each(?))`)
        .all(project, JSON.stringify(keys))
        .map((row) => [String(row.id), String(row.data)]),
    )
    const billing = this.billingReads([
      'agreement:' + project,
      ...keys.flatMap((key) => ['attempt:' + key, 'billing-context:' + key]),
    ])
    return {
      ...billing,
      invoiceReview: (id, entry) =>
        id === project && entry && requested.has(id + ':' + entry)
          ? (reviews.get(id + ':' + entry) ?? null)
          : this.invoiceReview(id, entry),
      listTimeActivity: (filter) => {
        const { fromMs, toMs, userEmail } = filter
        if (
          filter.projectId !== project ||
          fromMs === undefined ||
          toMs === undefined ||
          fromMs < from ||
          toMs > to + contextMs ||
          filter.sessionId
        )
          return this.listTimeActivity(filter)
        const rows = activityWindow(local, fromMs, toMs)
        const email = userEmail?.trim().toLowerCase()
        return email ? rows.filter((row) => row.user_email === email) : rows
      },
      invoiceOverlap: (entry, emails, counts) => {
        const start = Date.parse(entry.started_at)
        const end = Date.parse(entry.ended_at)
        const clock = entry.source_ref?.startsWith('clock:')
        return (
          candidates.some(
            (other) =>
              other.id !== entry.id &&
              emails.includes(other.user_email) &&
              (other.project_id !== project || other.user_email !== entry.user_email) &&
              (other.started_at === entry.started_at ||
                (other.started_at < entry.ended_at && other.ended_at > entry.started_at)) &&
              counts(other),
          ) ||
          activityWindow(activity, start, end).some(
            (row) => emails.includes(row.email) && (!clock || row.kind !== 'git_commit'),
          )
        )
      },
    }
  }

  // Each scope binds a project to one immutable GitHub repository ID.
  projectRecords(scope: string, view?: 'milestones' | 'records'): ProjectRecordRow[] {
    // Leave chat documents in SQLite when reading the plan, especially for the live Team count.
    const filter =
      view === 'milestones'
        ? " AND json_extract(document, '$.change.kind')='milestone'"
        : view === 'records'
          ? " AND json_extract(document, '$.change.kind')!='message'"
          : ''
    return this.db
      .prepare(
        'SELECT version, document, state FROM project_records WHERE scope=?' +
          filter +
          ' ORDER BY rowid',
      )
      .all(scope) as unknown as ProjectRecordRow[]
  }

  // Refresh links on arrival of either discussion metadata or Plan edits.
  // Signed clocks can differ between hubs.
  teamThreadRevision(scope: string) {
    return this.db
      .prepare(`SELECT max(rowid) AS revision FROM project_records WHERE scope=?
        AND json_extract(document, '$.change.kind')!='message'`)
      .get(scope)?.revision
  }

  teamThreadEvents(scope: string) {
    return this.db
      .prepare(`SELECT version,document FROM project_records WHERE scope=?
        AND json_extract(document, '$.change.kind')!='message'
        AND json_extract(document, '$.change.kind')='comment'
        AND json_extract(document, '$.change.data.source')='team-thread'`)
      .all(scope) as unknown as Pick<ProjectRecordRow, 'version' | 'document'>[]
  }

  teamFilePost(scope: string, id: string) {
    const row = this.db
      .prepare(`SELECT m.id FROM team_messages AS m, json_each(m.data,'$.files') AS f
        WHERE m.scope=? AND m.version IS NOT NULL AND json_extract(m.data,'$.retracted') IS NULL AND f.value=? LIMIT 1`)
      .get(scope, id)
    return row?.id as string | undefined
  }

  teamSharedPost(scope: string, id: string) {
    return this.db
      .prepare(`SELECT m.id,m.author,m.at,m.data,m.version,p.state,0 AS unread,
        EXISTS(SELECT 1 FROM team_agent_requests AS a WHERE a.scope=m.scope AND a.message=m.id) AS agentRequest
      FROM team_messages AS m JOIN project_records AS p ON p.scope=m.scope AND p.version=m.version
      WHERE m.scope=? AND m.id=?`)
      .get(scope, id) as (TeamMessageView & { unread: number; agentRequest: number }) | undefined
  }

  // Record timestamps are the signed change times, not transfer receipts.
  // The expression index lets each poll count just the queue and look up
  // the two newest changes without parsing every signed record again.
  projectRecordActivity(scope: string) {
    const activity = this.db
      .prepare(
        `SELECT (SELECT count(*) FROM project_records WHERE scope=$scope AND state='saved') AS pending,
                (SELECT max(json_extract(document, '$.change.at')) FROM project_records
                 WHERE scope=$scope AND state='published') AS lastPublishedAt,
                (SELECT max(json_extract(document, '$.change.at')) FROM project_records
                 WHERE scope=$scope AND state='applied') AS lastReceivedAt`,
      )
      .get({ $scope: scope }) as {
      pending: number
      lastPublishedAt: number | null
      lastReceivedAt: number | null
    }
    return { ...activity, lastSyncAt: this.projectCheckpoint(scope)?.at ?? null }
  }

  projectCheckpoint(scope: string): RecordCheckpoint | null {
    return JSON.parse(this.meta('project-records:' + scope) ?? 'null')
  }

  private insertProjectRecord(scope: string, row: ProjectRecordRow | null) {
    if (row)
      this.db
        .prepare("INSERT INTO project_records VALUES (?,?,?,'saved')")
        .run(scope, row.version, row.document)
  }

  projectMessageId(scope: string, version: string, author: string, device: string) {
    const row = this.db
      .prepare(`SELECT json_extract(document,'$.change.id') AS id FROM project_records
        WHERE scope=? AND version=? AND json_extract(document,'$.change.kind')='message'
        AND json_extract(document,'$.change.author')=? AND json_extract(document,'$.change.device')=?`)
      .get(scope, version, author, device)
    return typeof row?.id === 'string' ? row.id : undefined
  }

  projectMessageRecords(scope: string, id: string): ProjectRecordRow[] {
    return this.db
      .prepare(
        `SELECT version, document, state FROM project_records
         WHERE scope=? AND json_extract(document, '$.change.kind') = 'message'
           AND json_extract(document, '$.change.id') = ?
         ORDER BY rowid`,
      )
      .all(scope, id) as unknown as ProjectRecordRow[]
  }

  appendProjectRecord(
    scope: string,
    prepare: (rows: ProjectRecordRow[]) => ProjectRecordRow | null,
  ) {
    this.transaction(() => {
      this.insertProjectRecord(scope, prepare(this.projectRecords(scope, 'records')))
    })
  }

  appendProjectMessage(
    scope: string,
    id: string,
    prepare: (rows: ProjectRecordRow[]) => ProjectRecordRow | null,
  ) {
    this.transaction(() => {
      this.insertProjectRecord(scope, prepare(this.projectMessageRecords(scope, id)))
    })
  }

  // A lost push response is harmless. A later fetch upgrades only the records
  // actually observed on the remote and advances the cursor in the same write.
  acceptProjectRecords(scope: string, incoming: ProjectRecordRow[], checkpoint: RecordCheckpoint) {
    this.transaction(() => {
      const accept = this.db.prepare(`INSERT INTO project_records VALUES (?,?,?,'applied')
        ON CONFLICT(scope,version) DO UPDATE SET state='published' WHERE state='saved'`)
      for (const row of incoming) accept.run(scope, row.version, row.document)
      this.setMeta('project-records:' + scope, JSON.stringify(checkpoint))
    })
  }

  newTeamMessages(scope: string) {
    return this.db
      .prepare(`SELECT version,document FROM project_records AS r
      WHERE r.scope=? AND json_extract(document,'$.change.kind')='message' AND NOT EXISTS (
        SELECT 1 FROM team_messages AS m WHERE m.scope=r.scope AND m.id=r.version
      ) ORDER BY r.rowid`)
      .all(scope) as { version: string; document: string }[]
  }

  addTeamMessage(scope: string, row: TeamMessage, audience: string[]) {
    return this.transaction(() => {
      const saved = this.db
        .prepare(
          'INSERT OR IGNORE INTO team_messages(scope,id,author,at,version,data) VALUES (?,?,?,?,?,?)',
        )
        .run(scope, row.id, row.author, row.at, row.version, row.data).changes
      if (saved && audience.length) {
        const add = this.db.prepare(
          'INSERT INTO team_local_audience(scope,viewer,message) VALUES (?,?,?)',
        )
        for (const viewer of audience) add.run(scope, viewer, row.id)
      }
      return !!saved
    })
  }

  teamHasHistory(scope: string, viewer: TeamViewer) {
    return !!this.db
      .prepare('SELECT 1 FROM team_local_audience WHERE scope=? AND viewer IN (?,?) LIMIT 1')
      .get(scope, ...viewers(viewer))
  }

  teamHasFile(scope: string, id: string, viewer: TeamViewer) {
    return !!this.db
      .prepare(`SELECT 1 FROM team_messages AS m,json_each(m.data,'$.local') AS f
      WHERE m.scope=? AND json_extract(f.value,'$.id')=? AND ${teamVisibility} LIMIT 1`)
      .get(scope, id, ...viewers(viewer))
  }

  // Keep the exact session binding on the issuing hub, out of shared records.
  bindTeamAgentPost(scope: string, id: string, binding: string) {
    this.db
      .prepare(`UPDATE team_messages SET data=json_set(data,'$.agentBinding',?)
      WHERE scope=? AND id=? AND json_extract(data,'$.agentBinding') IS NULL`)
      .run(binding, scope, id)
  }

  // A retry must still prove authorship and audience after the post leaves the feed.
  teamRetractionTarget(scope: string, id: string, viewer: TeamViewer) {
    return this.db
      .prepare(`SELECT m.author,m.data FROM team_messages m
      WHERE m.scope=? AND m.id=? AND ${teamAudience}`)
      .get(scope, id, ...viewers(viewer)) as { author: string; data: string } | undefined
  }

  retractTeamMessage(scope: string, id: string, author: string) {
    this.db
      .prepare(`UPDATE team_messages SET data=json_set(data,'$.retracted',json('true'))
      WHERE scope=? AND id=? AND author=? AND json_extract(data,'$.retracted') IS NULL`)
      .run(scope, id, author)
  }

  // Only retractions invalidate older pages. Another heartbeat or post does not.
  teamRetractionCount(scope: string, viewer: TeamViewer) {
    return Number(
      this.db
        .prepare(`SELECT count(*) AS n FROM team_messages m
      WHERE m.scope=? AND json_extract(m.data,'$.retracted') IS NOT NULL AND ${teamAudience}`)
        .get(scope, ...viewers(viewer))?.n,
    )
  }

  teamMessage(scope: string, id: string) {
    return this.db
      .prepare('SELECT author,data FROM team_messages WHERE scope=? AND id=?')
      .get(scope, id)
  }

  teamAgentRequest(scope: string, message: string) {
    return this.db
      .prepare(
        `SELECT request, room, email, session, generation, delivered_to AS deliveredTo FROM team_agent_requests
       WHERE scope=? AND message=?`,
      )
      .get(scope, message) as
      | {
          request: string
          deliveredTo: string | null
          room: string
          email: string | null
          session: string | null
          generation: string | null
        }
      | undefined
  }

  reserveTeamAgent(
    scope: string,
    message: string,
    request: string,
    room: string,
    email: string | null,
  ) {
    return (
      this.db
        .prepare(
          'INSERT OR IGNORE INTO team_agent_requests (scope,message,request,room,email) VALUES (?,?,?,?,?)',
        )
        .run(scope, message, request, room, email).changes !== 0
    )
  }

  setTeamAgentSession(
    scope: string,
    message: string,
    session: string,
    generation: string,
    target: { agent: string; agentRole: string },
  ) {
    this.db
      .prepare(
        'UPDATE team_agent_requests SET session=?,generation=?,target=? WHERE scope=? AND message=?',
      )
      .run(session, generation, JSON.stringify(target), scope, message)
  }

  // Only enrich the local display cache. Signed records, plain human chat
  // and the role of an already attributed message must never change.
  rememberTeamAgents(
    scope: string,
    origin: string | null,
    agents: { session: string; generation: string; agent: string; agentRole: string }[],
  ) {
    if (!agents.length) return
    this.transaction(() => {
      const targets = this.db.prepare(`UPDATE team_agent_requests SET target=?
        WHERE scope=? AND session=? AND generation=? AND target IS NULL`)
      for (const { session, generation, agent, agentRole } of agents)
        targets.run(JSON.stringify({ agent, agentRole }), scope, session, generation)
      this.db
        .prepare(`UPDATE team_messages AS m
        SET data=json_set(m.data,'$.agentRole',json_extract(a.value,'$.agentRole'))
        FROM json_each(?) AS a
        WHERE m.scope=? AND json_extract(m.data,'$.origin') IS ?
          AND json_extract(m.data,'$.agentRole') IS NULL
          AND json_extract(m.data,'$.agent')=json_extract(a.value,'$.agent')`)
        .run(JSON.stringify(agents), scope, origin)
    })
  }

  confirmTeamAgent(scope: string, message: string, target: string, deliveryId: string) {
    this.db
      .prepare(
        'UPDATE team_agent_requests SET delivered_to=?, delivery_id=? WHERE scope=? AND message=?',
      )
      .run(target, deliveryId, scope, message)
  }

  teamAgentReceipts(scope: string, room: string, email: string | null, messages: string[]) {
    return this.db
      .prepare(
        `SELECT message, CASE WHEN delivered_to IS NOT NULL THEN session END AS session,
              delivery_id AS delivery, read_at AS readAt, target FROM team_agent_requests
       WHERE scope=? AND room=? AND email IS ? AND message IN (SELECT value FROM json_each(?))`,
      )
      .all(scope, room, email, JSON.stringify(messages)) as {
      message: string
      session: string | null
      delivery: string | null
      readAt: number | null
      target: string | null
    }[]
  }

  markTeamAgentRead(scope: string, message: string, session: string) {
    return (
      this.db
        .prepare(
          `UPDATE team_agent_requests SET read_at=? WHERE scope=? AND message=? AND session=?
       AND delivered_to IS NOT NULL AND read_at IS NULL`,
        )
        .run(this.wall(), scope, message, session).changes !== 0
    )
  }

  cancelTeamAgent(scope: string, message: string) {
    this.db
      .prepare('DELETE FROM team_agent_requests WHERE scope=? AND message=?')
      .run(scope, message)
  }

  teamUnread(scope: string, reader: string, viewer: TeamViewer) {
    const row = this.db
      .prepare(`SELECT m.id, count(*) OVER() AS unread,
      max(EXISTS(SELECT 1 FROM json_each(m.data,'$.notify') AS n WHERE n.value=?)) OVER() AS notified
      FROM team_messages AS m WHERE m.scope=? AND m.author!=? AND ${teamVisibility} AND NOT EXISTS (
        SELECT 1 FROM team_reads AS r WHERE r.scope=m.scope AND r.message=m.id AND r.reader=?
      ) ORDER BY m.rowid DESC LIMIT 1`)
      .get(reader, scope, reader, ...viewers(viewer), reader)
    return {
      unread: Number(row?.unread ?? 0),
      latestId: row ? String(row.id) : null,
      notified: !!row?.notified,
    }
  }

  // A topic is an optional first line in the signed text. Older clients retain it,
  // and the same room ACL still applies to topic counts, history and direct links.
  teamTopics(scope: string, reader: string, viewer: TeamViewer) {
    return this.db
      .prepare(`WITH visible AS (
        SELECT m.id,m.at,substr(json_extract(m.data,'$.text')||char(10),1,instr(json_extract(m.data,'$.text')||char(10),char(10))-1) AS tag,
          m.author!=? AND r.message IS NULL AS unread
        FROM team_messages AS m
        LEFT JOIN team_reads AS r ON m.scope=r.scope AND m.id=r.message AND r.reader=?
        WHERE m.scope=? AND ${teamVisibility} AND json_extract(m.data,'$.text') LIKE '[#%]%'
      ) SELECT substr(tag,3,length(tag)-3) AS name,count(*) AS count,sum(unread) AS unread
        FROM visible WHERE substr(tag,-1)=']' GROUP BY tag ORDER BY max(at) DESC,tag`)
      .all(reader, reader, scope, ...viewers(viewer)) as unknown as {
      name: string
      count: number
      unread: number
    }[]
  }

  teamMessages(
    scope: string,
    reader: string,
    viewer: TeamViewer,
    limit: number,
    before?: string,
    topic?: string,
    at?: string,
    search?: string,
  ) {
    const tag = topic ? '[#' + topic + ']' : null
    // A reference to an invisible message must not reveal even its timestamp.
    if (
      at &&
      !this.db
        .prepare(`SELECT 1 FROM team_messages m WHERE m.scope=? AND m.id=? AND ${teamVisibility}`)
        .get(scope, at, ...viewers(viewer))
    )
      return []
    return this.db
      .prepare(`SELECT m.id,m.author,m.at,m.data,m.version,COALESCE(p.state,'local') AS state,
      EXISTS(SELECT 1 FROM team_agent_requests AS a WHERE a.scope=m.scope AND a.message=m.id) AS agentRequest,
      m.author!=? AND r.message IS NULL AS unread FROM team_messages AS m
      LEFT JOIN team_reads AS r ON m.scope=r.scope AND m.id=r.message AND r.reader=?
      LEFT JOIN project_records AS p ON p.scope=m.scope AND p.version=m.version
      WHERE m.scope=? AND ${teamVisibility}
      ${tag ? "AND (json_extract(m.data,'$.text')=? OR instr(json_extract(m.data,'$.text'),?||char(10))=1)" : ''}
      ${topic === '' ? "AND substr(json_extract(m.data,'$.text')||char(10),1,instr(json_extract(m.data,'$.text')||char(10),char(10))-1) NOT LIKE '[#%]'" : ''}
      ${search ? "AND instr(lower(json_extract(m.data,'$.text')),lower(?))>0" : ''}
      ${before ? 'AND (m.at,m.id)<(SELECT at,id FROM team_messages WHERE scope=? AND id=?)' : ''}
      ${at ? 'AND (m.at,m.id)<=(SELECT at,id FROM team_messages WHERE scope=? AND id=?)' : ''}
      ORDER BY m.at DESC,m.id DESC LIMIT ?`)
      .all(
        reader,
        reader,
        scope,
        ...viewers(viewer),
        ...(tag ? [tag, tag] : []),
        ...(search ? [search] : []),
        ...(before ? [scope, before] : []),
        ...(at ? [scope, at] : []),
        limit,
      )
      .reverse() as unknown as (TeamMessage & {
      unread: number
      agentRequest: number
      state: ProjectRecordRow['state'] | 'local'
    })[]
  }

  teamLatestMessages(
    scope: string,
    viewer: TeamViewer,
    limit: number,
    topic?: string,
  ): { messages: TeamMessageView[]; older: boolean } {
    const rows = this.teamMessages(scope, '', viewer, limit + 1, undefined, topic)
    const older = rows.length > limit
    if (older) rows.shift()
    return { messages: rows, older }
  }

  teamMessageWindow(
    scope: string,
    viewer: TeamViewer,
    id: string,
    before: number,
    after: number,
  ): { messages: TeamMessageView[]; older: boolean; newer: boolean } | null {
    const target = this.db
      .prepare(`SELECT m.id,m.author,m.at,m.data,m.version,COALESCE(p.state,'local') AS state
      FROM team_messages AS m
      LEFT JOIN project_records AS p ON p.scope=m.scope AND p.version=m.version
      WHERE m.scope=? AND m.id=? AND ${teamVisibility}`)
      .get(scope, id, ...viewers(viewer)) as unknown as TeamMessageView | undefined
    if (!target) return null
    const prev = this.db
      .prepare(`SELECT m.id,m.author,m.at,m.data,m.version,COALESCE(p.state,'local') AS state
      FROM team_messages AS m
      LEFT JOIN project_records AS p ON p.scope=m.scope AND p.version=m.version
      WHERE m.scope=? AND ${teamVisibility} AND (m.at,m.id)<(?,?)
      ORDER BY m.at DESC,m.id DESC LIMIT ?`)
      .all(
        scope,
        ...viewers(viewer),
        target.at,
        target.id,
        before + 1,
      ) as unknown as TeamMessageView[]
    const older = prev.length > before
    if (older) prev.pop()
    const next = this.db
      .prepare(`SELECT m.id,m.author,m.at,m.data,m.version,COALESCE(p.state,'local') AS state
      FROM team_messages AS m
      LEFT JOIN project_records AS p ON p.scope=m.scope AND p.version=m.version
      WHERE m.scope=? AND ${teamVisibility} AND (m.at,m.id)>(?,?)
      ORDER BY m.at ASC,m.id ASC LIMIT ?`)
      .all(
        scope,
        ...viewers(viewer),
        target.at,
        target.id,
        after + 1,
      ) as unknown as TeamMessageView[]
    const newer = next.length > after
    if (newer) next.pop()
    return { messages: [...prev.reverse(), target, ...next], older, newer }
  }

  readTeamMessages(scope: string, reader: string, viewer: TeamViewer, ids: string[]) {
    this.transaction(() => {
      const mark = this.db.prepare(`INSERT OR IGNORE INTO team_reads(scope,reader,message)
        SELECT scope,?,id FROM team_messages AS m WHERE scope=? AND id=? AND author!=? AND ${teamVisibility}`)
      for (const id of ids) mark.run(reader, scope, id, reader, ...viewers(viewer))
    })
  }

  billingReads(keys: string[]): Pick<WebStore, 'ownerBilling'> {
    const values = new Map<string, string | null>(keys.map((id) => [id, null]))
    if (values.size) {
      const rows = this.db
        .prepare(
          'SELECT id,data FROM owner_billing WHERE deleted=0 AND id IN (SELECT value FROM json_each(?))',
        )
        .all(JSON.stringify([...values.keys()]))
      for (const row of rows) values.set(String(row.id), String(row.data))
    }
    return { ownerBilling: (id) => (values.has(id) ? values.get(id)! : this.ownerBilling(id)) }
  }

  ownerBilling(id: string): string | null {
    const row = this.db.prepare('SELECT data FROM owner_billing WHERE id=? AND deleted=0').get(id)
    return row ? String(row.data) : null
  }

  listOwnerBilling(kind: string): { id: string; data: string }[] {
    return this.db
      .prepare('SELECT id,data FROM owner_billing WHERE id GLOB ? AND deleted=0 ORDER BY id')
      .all(kind + ':*') as { id: string; data: string }[]
  }

  saveOwnerBilling(id: string, value: unknown): void {
    const data = JSON.stringify(value)
    this.transaction(() => {
      if (this.db.prepare('SELECT 1 FROM owner_billing WHERE id=?').get(id)) {
        this.edit('owner_billing', 'id', id, value === null ? { deleted: 1 } : { data, deleted: 0 })
      } else if (value !== null) this.insertRow('owner_billing', { id, data })
    })
  }

  invoiceReview(project: string, entryId?: string): string | null {
    const key = entryId ? `${project}:${entryId}` : project
    const row = this.db
      .prepare('SELECT data FROM invoice_reviews WHERE id=? AND project_id=? AND deleted=0')
      .get(key, project)
    return row ? String(row.data) : null
  }

  saveInvoiceReview(project: string, data: string, entryId?: string): void {
    const id = entryId ? `${project}:${entryId}` : project
    this.transaction(() => {
      if (this.db.prepare('SELECT 1 FROM invoice_reviews WHERE id=?').get(id)) {
        this.edit('invoice_reviews', 'id', id, { data, deleted: 0 })
      } else this.insertRow('invoice_reviews', { id, project_id: project, data })
    })
  }

  /** Run the same synchronous import and pricing queries, then discard all writes and sync stamps. */
  previewBilling<T>(calculate: () => T): T {
    const rollback = Symbol('preview')
    let result: T
    try {
      this.transaction(() => {
        result = calculate()
        throw rollback
      })
    } catch (err) {
      if (err !== rollback) throw err
    }
    return result!
  }

  // -- Synced time entries & frozen invoices ----------------------------------

  private timeEntryFromRow(row: Row): TimeEntryRow {
    const status = String(row.status)
    const source = String(row.source)
    return {
      id: String(row.id),
      project_id: String(row.project_id),
      user_email: String(row.user_email),
      user_name: String(row.user_name ?? ''),
      started_at: String(row.started_at),
      ended_at: String(row.ended_at),
      raw_minutes: Number(row.raw_minutes),
      billable_minutes: Number(row.billable_minutes),
      adjustment_min: Number(row.adjustment_min ?? 0),
      billable: Number(row.billable) === 1,
      status:
        status === 'approved' || status === 'invoiced' ? (status as TimeEntryStatus) : 'draft',
      source: source === 'agent' || source === 'manual' ? (source as TimeEntrySource) : 'auto',
      source_ref:
        row.source_ref === null || row.source_ref === undefined ? null : String(row.source_ref),
      note: String(row.note ?? ''),
      invoice_id:
        row.invoice_id === null || row.invoice_id === undefined ? null : String(row.invoice_id),
      created_at: String(row.created_at),
      updated_at: String(row.updated_at),
    }
  }

  getTimeEntry(id: string): TimeEntryRow | null {
    const row = this.db
      .prepare('SELECT * FROM time_entries WHERE id = ? AND deleted = 0')
      .get(id) as Row | undefined
    return row ? this.timeEntryFromRow(row) : null
  }

  /** Lookup a time entry by id including tombstoned rows (`deleted = 1`). */
  getTimeEntryRecord(id: string): { row: TimeEntryRow; deleted: boolean } | null {
    const row = this.db.prepare('SELECT * FROM time_entries WHERE id = ?').get(id) as
      | Row
      | undefined
    return row ? { row: this.timeEntryFromRow(row), deleted: Number(row.deleted) === 1 } : null
  }

  findTimeEntryBySourceRef(
    projectId: string,
    userEmail: string,
    sourceRef: string,
  ): TimeEntryRow | null {
    const row = this.db
      .prepare(
        `SELECT * FROM time_entries
         WHERE project_id = ? AND user_email = ? AND source_ref = ? AND deleted = 0
         LIMIT 1`,
      )
      .get(projectId.trim().toLowerCase(), userEmail.trim().toLowerCase(), sourceRef) as
      | Row
      | undefined
    return row ? this.timeEntryFromRow(row) : null
  }

  listTimeEntries(
    filter: {
      projectId?: string
      userEmail?: string
      from?: string
      to?: string
      status?: TimeEntryStatus
      billableOnly?: boolean
    } = {},
  ): TimeEntryRow[] {
    const clauses: string[] = ['deleted = 0']
    const values: Value[] = []
    if (filter.projectId) {
      clauses.push('project_id = ?')
      values.push(filter.projectId.trim().toLowerCase())
    }
    if (filter.userEmail) {
      clauses.push('user_email = ?')
      values.push(filter.userEmail.trim().toLowerCase())
    }
    if (filter.from) {
      clauses.push('ended_at >= ?')
      values.push(filter.from)
    }
    if (filter.to) {
      clauses.push('started_at <= ?')
      values.push(filter.to)
    }
    if (filter.status) {
      clauses.push('status = ?')
      values.push(filter.status)
    }
    if (filter.billableOnly) {
      clauses.push('billable = 1')
    }
    const rows = this.db
      .prepare(
        `SELECT * FROM time_entries WHERE ${clauses.join(' AND ')} ORDER BY started_at ASC, id ASC`,
      )
      .all(...values) as Row[]
    return rows.map((row) => this.timeEntryFromRow(row))
  }

  createTimeEntry(input: {
    id?: string
    projectId: string
    userEmail: string
    userName?: string
    startedAt: string
    endedAt: string
    rawMinutes: number
    billableMinutes: number
    adjustmentMin?: number
    billable?: boolean
    status?: TimeEntryStatus
    source: TimeEntrySource
    sourceRef?: string | null
    note?: string
    invoiceId?: string | null
    createdAt?: string
    updatedAt?: string
  }): TimeEntryRow {
    const projectId = input.projectId.trim().toLowerCase()
    const userEmail = input.userEmail.trim().toLowerCase()
    const sourceRef = input.sourceRef?.trim() || null
    const id =
      input.id?.trim() ||
      (input.source === 'auto' && sourceRef
        ? deterministicAutoEntryId(projectId, userEmail, sourceRef)
        : randomUUID())
    const nowIso = new Date(this.wall()).toISOString()
    const createdAt = input.createdAt?.trim() || nowIso
    const updatedAt = input.updatedAt?.trim() || createdAt
    this.transaction(() => {
      this.insertRow('time_entries', {
        id,
        project_id: projectId,
        user_email: userEmail,
        user_name: (input.userName ?? '').trim(),
        started_at: input.startedAt,
        ended_at: input.endedAt,
        raw_minutes: Math.max(0, Math.round(input.rawMinutes)),
        billable_minutes: Math.max(0, Math.round(input.billableMinutes)),
        adjustment_min: Math.round(input.adjustmentMin ?? 0),
        billable: input.billable === false ? 0 : 1,
        status: input.status ?? 'draft',
        source: input.source,
        source_ref: sourceRef,
        note: (input.note ?? '').trim().slice(0, 1000),
        invoice_id: input.invoiceId ?? null,
        created_at: createdAt,
        updated_at: updatedAt,
      })
    })
    return this.getTimeEntry(id) as TimeEntryRow
  }

  /**
   * Insert or update an auto-sessionized draft work block with a deterministic ID derived from
   * `(projectId, userEmail, sourceRef)`.
   * - Approved or invoiced blocks are NEVER modified by re-sessionization.
   * - Overlapping stale auto-drafts subsumed by the canonical block are tombstoned cleanly
   *   (carrying forward any user note), and overlapping invoiced/approved auto blocks are never duplicated.
   */
  upsertAutoTimeEntryWithStatus(input: {
    projectId: string
    userEmail: string
    userName?: string
    startedAt: string
    endedAt: string
    rawMinutes: number
    billableMinutes: number
    sourceRef: string
    reallocate?: boolean
  }): AutoUpsertResult {
    return this.transaction(() => {
      const projectId = input.projectId.trim().toLowerCase()
      const userEmail = input.userEmail.trim().toLowerCase()
      const sourceRef = input.sourceRef.trim()
      const deterministicId = deterministicAutoEntryId(projectId, userEmail, sourceRef)

      const byRef = this.findTimeEntryBySourceRef(projectId, userEmail, sourceRef)
      const byIdRec = this.getTimeEntryRecord(deterministicId)
      const existing = byRef ?? (byIdRec && !byIdRec.deleted ? byIdRec.row : null)

      if (!existing) {
        // Respect existing tombstones (either by deterministic id or by source_ref).
        const tombstoned =
          (byIdRec?.deleted ? byIdRec.row : null) ??
          (() => {
            const row = this.db
              .prepare(
                `SELECT * FROM time_entries
                 WHERE project_id = ? AND user_email = ? AND source_ref = ? AND deleted = 1
                 LIMIT 1`,
              )
              .get(projectId, userEmail, sourceRef) as Row | undefined
            return row ? this.timeEntryFromRow(row) : null
          })()
        if (tombstoned) {
          return {
            entry: tombstoned,
            changed: false,
            tombstoned: true,
            superseded: [],
          }
        }
      }

      const targetId = existing?.id ?? deterministicId
      const overlappingRows = (
        this.db
          .prepare(
            `SELECT * FROM time_entries
             WHERE project_id = ? AND user_email = ? AND source = 'auto' AND deleted = 0
               AND started_at <= ? AND ended_at >= ? AND id != ?`,
          )
          .all(projectId, userEmail, input.endedAt, input.startedAt, targetId) as Row[]
      ).map((r) => this.timeEntryFromRow(r))

      const lockedOverlap = overlappingRows.find(
        (r) => !r.billable || r.status !== 'draft' || r.invoice_id !== null,
      )
      if (!existing && lockedOverlap) {
        // Preserve exclusions as well as approved or invoiced time when the first event changes.
        return {
          entry: lockedOverlap,
          changed: false,
          tombstoned: false,
          superseded: [],
        }
      }

      if (existing && (existing.status !== 'draft' || existing.invoice_id !== null)) {
        return {
          entry: existing,
          changed: false,
          tombstoned: false,
          superseded: [],
        }
      }

      // Tombstone any overlapping stale auto-drafts subsumed by this canonical block.
      const superseded: TimeEntryRow[] = []
      let inheritedNote = ''
      let inheritedAdj = 0
      const at = new Date(this.wall()).toISOString()
      for (const stale of overlappingRows) {
        if (!stale.billable || stale.status !== 'draft' || stale.invoice_id !== null) continue
        if (!inheritedNote && stale.note.trim()) inheritedNote = stale.note.trim()
        if (inheritedAdj === 0 && stale.adjustment_min !== 0) inheritedAdj = stale.adjustment_min
        if (this.edit('time_entries', 'id', stale.id, { deleted: 1 })) {
          this.db.prepare('UPDATE time_entries SET updated_at = ? WHERE id = ?').run(at, stale.id)
          superseded.push({ ...stale, updated_at: at })
        }
      }

      if (!existing) {
        const created = this.createTimeEntry({
          id: deterministicId,
          projectId,
          userEmail,
          userName: input.userName,
          startedAt: input.startedAt,
          endedAt: input.endedAt,
          rawMinutes: input.rawMinutes,
          billableMinutes: input.billableMinutes,
          adjustmentMin: inheritedAdj,
          source: 'auto',
          sourceRef,
          note: inheritedNote,
          status: 'draft',
        })
        return { entry: created, changed: true, tombstoned: false, superseded }
      }

      const nextRaw = Math.max(existing.raw_minutes, Math.round(input.rawMinutes))
      const nextBillable =
        input.reallocate &&
        input.startedAt === existing.started_at &&
        input.endedAt >= existing.ended_at
          ? Math.round(input.billableMinutes)
          : Math.max(existing.billable_minutes, Math.round(input.billableMinutes))
      const nextEnded = input.endedAt > existing.ended_at ? input.endedAt : existing.ended_at
      const nextStarted =
        input.startedAt < existing.started_at ? input.startedAt : existing.started_at
      const nextNote = existing.note.trim() ? existing.note : inheritedNote
      if (
        nextRaw === existing.raw_minutes &&
        nextBillable === existing.billable_minutes &&
        nextEnded === existing.ended_at &&
        nextStarted === existing.started_at &&
        nextNote === existing.note
      ) {
        return { entry: existing, changed: false, tombstoned: false, superseded }
      }
      if (
        this.edit('time_entries', 'id', existing.id, {
          started_at: nextStarted,
          ended_at: nextEnded,
          raw_minutes: nextRaw,
          billable_minutes: nextBillable,
          note: nextNote,
        })
      ) {
        this.db.prepare('UPDATE time_entries SET updated_at = ? WHERE id = ?').run(at, existing.id)
      }
      return {
        entry: this.getTimeEntry(existing.id) as TimeEntryRow,
        changed: true,
        tombstoned: false,
        superseded,
      }
    })
  }

  /**
   * Insert or update an auto-sessionized draft work block keyed by `sourceRef`.
   * Approved or invoiced blocks are NEVER modified by re-sessionization, and a
   * user's note, adjustment, or billable toggle on a draft block is preserved.
   */
  upsertAutoTimeEntry(input: {
    projectId: string
    userEmail: string
    userName?: string
    startedAt: string
    endedAt: string
    rawMinutes: number
    billableMinutes: number
    sourceRef: string
  }): TimeEntryRow {
    return this.upsertAutoTimeEntryWithStatus(input).entry
  }

  updateTimeEntry(
    id: string,
    patch: {
      adjustmentMin?: number
      billable?: boolean
      note?: string
      status?: TimeEntryStatus
      invoiceId?: string | null
      startedAt?: string
      endedAt?: string
      rawMinutes?: number
      billableMinutes?: number
      updatedAt?: string
    },
  ): TimeEntryRow | null {
    return this.transaction(() => {
      const existing = this.getTimeEntry(id)
      if (!existing) return null
      if (existing.status === 'invoiced' || existing.invoice_id !== null) {
        throw new Error('Invoiced time entries cannot be modified')
      }
      const changes: Record<string, Value> = {}
      if (patch.adjustmentMin !== undefined)
        changes.adjustment_min = Math.round(patch.adjustmentMin)
      if (patch.billable !== undefined) changes.billable = patch.billable ? 1 : 0
      if (patch.note !== undefined) changes.note = patch.note.trim().slice(0, 1000)
      if (patch.status !== undefined) changes.status = patch.status
      if (patch.invoiceId !== undefined) changes.invoice_id = patch.invoiceId
      if (patch.startedAt !== undefined) changes.started_at = patch.startedAt
      if (patch.endedAt !== undefined) changes.ended_at = patch.endedAt
      if (patch.rawMinutes !== undefined)
        changes.raw_minutes = Math.max(0, Math.round(patch.rawMinutes))
      if (patch.billableMinutes !== undefined)
        changes.billable_minutes = Math.max(0, Math.round(patch.billableMinutes))
      const nextUpdatedAt = patch.updatedAt?.trim() || new Date(this.wall()).toISOString()
      if (this.edit('time_entries', 'id', id, changes)) {
        this.db
          .prepare('UPDATE time_entries SET updated_at = ? WHERE id = ?')
          .run(nextUpdatedAt, id)
      } else if (patch.updatedAt?.trim()) {
        const incomingMs = Date.parse(nextUpdatedAt)
        const existingMs = Date.parse(existing.updated_at)
        if (!Number.isNaN(incomingMs) && (Number.isNaN(existingMs) || incomingMs > existingMs)) {
          this.db
            .prepare('UPDATE time_entries SET updated_at = ? WHERE id = ?')
            .run(nextUpdatedAt, id)
        }
      }
      return this.getTimeEntry(id)
    })
  }

  /** Reconcile a time entry against an immutable invoice snapshot (restoring if tombstoned and locking as invoiced). */
  lockTimeEntryFromInvoice(id: string, invoiceId: string, updatedAt?: string): boolean {
    return this.transaction(() => {
      const rec = this.getTimeEntryRecord(id)
      if (!rec) return false
      if (!rec.deleted && rec.row.status === 'invoiced' && rec.row.invoice_id === invoiceId) {
        return false
      }
      const at = updatedAt?.trim() || new Date(this.wall()).toISOString()
      const changed = this.edit('time_entries', 'id', id, {
        deleted: 0,
        status: 'invoiced',
        invoice_id: invoiceId,
      })
      if (changed) {
        this.db.prepare('UPDATE time_entries SET updated_at = ? WHERE id = ?').run(at, id)
      }
      return changed
    })
  }

  deleteTimeEntry(id: string, options: { updatedAt?: string } = {}): boolean {
    return this.transaction(() => {
      const existing = this.getTimeEntry(id)
      if (!existing) return false
      if (existing.status === 'invoiced' || existing.invoice_id !== null) {
        throw new Error('Invoiced time entries cannot be deleted')
      }
      const changed = this.edit('time_entries', 'id', id, { deleted: 1 })
      if (changed) {
        this.db
          .prepare('UPDATE time_entries SET updated_at = ? WHERE id = ?')
          .run(options.updatedAt?.trim() || new Date(this.wall()).toISOString(), id)
      }
      return changed
    })
  }

  /** Record a tombstoned time entry learned from a remote mirror so local auto-sessionization will not recreate it. */
  recordRemoteTimeEntryTombstone(input: {
    id: string
    projectId: string
    userEmail: string
    userName?: string
    startedAt: string
    endedAt?: string
    source?: TimeEntrySource
    sourceRef?: string | null
    updatedAt?: string
  }): void {
    this.transaction(() => {
      const existing = this.getTimeEntryRecord(input.id)
      if (existing) return
      const at = input.updatedAt?.trim() || new Date(this.wall()).toISOString()
      const stamp = this.stamp()
      const fields: Record<string, Value> = {
        id: input.id,
        project_id: input.projectId.trim().toLowerCase(),
        user_email: input.userEmail.trim().toLowerCase(),
        user_name: (input.userName ?? '').trim(),
        started_at: input.startedAt,
        ended_at: input.endedAt ?? input.startedAt,
        raw_minutes: 0,
        billable_minutes: 0,
        adjustment_min: 0,
        billable: 0,
        status: 'draft',
        source: input.source ?? 'auto',
        source_ref: input.sourceRef?.trim() || null,
        note: '',
        invoice_id: null,
        created_at: at,
        updated_at: at,
        ...stamp,
        prev: null,
        deleted: 1,
      }
      const names = Object.keys(fields)
      this.db
        .prepare(
          `INSERT INTO time_entries (${names.join(', ')}) VALUES (${names.map(() => '?').join(', ')})`,
        )
        .run(...names.map((n) => fields[n] as Value))
    })
  }

  // -- Synced project expenses ------------------------------------------------

  private expenseFromRow(row: Row): ProjectExpenseRow {
    const status = String(row.status)
    return {
      id: String(row.id),
      project_id: String(row.project_id),
      user_email: String(row.user_email),
      user_name: String(row.user_name ?? ''),
      incurred_on: String(row.incurred_on),
      description: String(row.description),
      category: row.category === null || row.category === undefined ? null : String(row.category),
      amount_cents: Math.max(0, Math.round(Number(row.amount_cents))),
      billable: Number(row.billable) === 1,
      status: status === 'approved' || status === 'invoiced' ? (status as ExpenseStatus) : 'draft',
      note: String(row.note ?? ''),
      invoice_id:
        row.invoice_id === null || row.invoice_id === undefined ? null : String(row.invoice_id),
      recurring_template_id:
        row.recurring_template_id === null || row.recurring_template_id === undefined
          ? null
          : String(row.recurring_template_id),
      created_at: String(row.created_at),
      updated_at: String(row.updated_at),
    }
  }

  getProjectExpense(id: string): ProjectExpenseRow | null {
    const row = this.db
      .prepare('SELECT * FROM project_expenses WHERE id = ? AND deleted = 0')
      .get(id) as Row | undefined
    return row ? this.expenseFromRow(row) : null
  }

  /** Lookup an expense by id including tombstoned rows (`deleted = 1`). */
  getProjectExpenseRecord(id: string): { row: ProjectExpenseRow; deleted: boolean } | null {
    const row = this.db.prepare('SELECT * FROM project_expenses WHERE id = ?').get(id) as
      | Row
      | undefined
    return row ? { row: this.expenseFromRow(row), deleted: Number(row.deleted) === 1 } : null
  }

  listProjectExpenses(
    filter: {
      projectId?: string
      userEmail?: string
      from?: string
      to?: string
      status?: ExpenseStatus
      billableOnly?: boolean
    } = {},
  ): ProjectExpenseRow[] {
    const clauses: string[] = ['deleted = 0']
    const values: Value[] = []
    if (filter.projectId) {
      clauses.push('project_id = ?')
      values.push(filter.projectId.trim().toLowerCase())
    }
    if (filter.userEmail) {
      clauses.push('user_email = ?')
      values.push(filter.userEmail.trim().toLowerCase())
    }
    if (filter.from) {
      clauses.push('incurred_on >= ?')
      values.push(filter.from.slice(0, 10))
    }
    if (filter.to) {
      clauses.push('incurred_on <= ?')
      values.push(filter.to.slice(0, 10))
    }
    if (filter.status) {
      clauses.push('status = ?')
      values.push(filter.status)
    }
    if (filter.billableOnly) {
      clauses.push('billable = 1')
    }
    const rows = this.db
      .prepare(
        `SELECT * FROM project_expenses WHERE ${clauses.join(' AND ')} ORDER BY incurred_on DESC, created_at DESC, id ASC`,
      )
      .all(...values) as Row[]
    return rows.map((row) => this.expenseFromRow(row))
  }

  createProjectExpense(input: {
    id?: string
    projectId: string
    userEmail: string
    userName?: string
    incurredOn: string
    description: string
    category?: string | null
    amountCents: number
    billable?: boolean
    status?: ExpenseStatus
    note?: string
    invoiceId?: string | null
    recurringTemplateId?: string | null
    createdAt?: string
    updatedAt?: string
  }): ProjectExpenseRow {
    const id = input.id?.trim() || randomUUID()
    const nowIso = new Date(this.wall()).toISOString()
    const createdAt = input.createdAt?.trim() || nowIso
    const updatedAt = input.updatedAt?.trim() || createdAt
    this.transaction(() => {
      this.insertRow('project_expenses', {
        id,
        project_id: input.projectId.trim().toLowerCase(),
        user_email: input.userEmail.trim().toLowerCase(),
        user_name: (input.userName ?? '').trim(),
        incurred_on: input.incurredOn.trim().slice(0, 10),
        description: input.description.trim().slice(0, 200),
        category: input.category?.trim() ? input.category.trim().slice(0, 60) : null,
        amount_cents: Math.max(1, Math.round(input.amountCents)),
        billable: input.billable === false ? 0 : 1,
        status: input.status ?? 'draft',
        note: (input.note ?? '').trim().slice(0, 1000),
        invoice_id: input.invoiceId ?? null,
        recurring_template_id: input.recurringTemplateId?.trim() || null,
        created_at: createdAt,
        updated_at: updatedAt,
      })
    })
    return this.getProjectExpense(id) as ProjectExpenseRow
  }

  updateProjectExpense(
    id: string,
    patch: {
      incurredOn?: string
      description?: string
      category?: string | null
      amountCents?: number
      billable?: boolean
      status?: ExpenseStatus
      invoiceId?: string | null
      note?: string
      updatedAt?: string
    },
  ): ProjectExpenseRow | null {
    return this.transaction(() => {
      const existing = this.getProjectExpense(id)
      if (!existing) return null
      if (existing.status === 'invoiced' || existing.invoice_id !== null) {
        throw new Error('Invoiced expenses cannot be modified')
      }
      const changes: Record<string, Value> = {}
      if (patch.incurredOn !== undefined) changes.incurred_on = patch.incurredOn.trim().slice(0, 10)
      if (patch.description !== undefined)
        changes.description = patch.description.trim().slice(0, 200)
      if (patch.category !== undefined) {
        changes.category = patch.category?.trim() ? patch.category.trim().slice(0, 60) : null
      }
      if (patch.amountCents !== undefined)
        changes.amount_cents = Math.max(1, Math.round(patch.amountCents))
      if (patch.billable !== undefined) changes.billable = patch.billable ? 1 : 0
      if (patch.status !== undefined) changes.status = patch.status
      if (patch.invoiceId !== undefined) changes.invoice_id = patch.invoiceId
      if (patch.note !== undefined) changes.note = patch.note.trim().slice(0, 1000)
      const nextUpdatedAt = patch.updatedAt?.trim() || new Date(this.wall()).toISOString()
      if (this.edit('project_expenses', 'id', id, changes)) {
        this.db
          .prepare('UPDATE project_expenses SET updated_at = ? WHERE id = ?')
          .run(nextUpdatedAt, id)
      } else if (patch.updatedAt?.trim()) {
        const incomingMs = Date.parse(nextUpdatedAt)
        const existingMs = Date.parse(existing.updated_at)
        if (!Number.isNaN(incomingMs) && (Number.isNaN(existingMs) || incomingMs > existingMs)) {
          this.db
            .prepare('UPDATE project_expenses SET updated_at = ? WHERE id = ?')
            .run(nextUpdatedAt, id)
        }
      }
      return this.getProjectExpense(id)
    })
  }

  /** Reconcile a project expense against an immutable invoice snapshot (restoring if tombstoned and locking as invoiced). */
  lockProjectExpenseFromInvoice(id: string, invoiceId: string, updatedAt?: string): boolean {
    return this.transaction(() => {
      const rec = this.getProjectExpenseRecord(id)
      if (!rec) return false
      if (!rec.deleted && rec.row.status === 'invoiced' && rec.row.invoice_id === invoiceId) {
        return false
      }
      const at = updatedAt?.trim() || new Date(this.wall()).toISOString()
      const changed = this.edit('project_expenses', 'id', id, {
        deleted: 0,
        status: 'invoiced',
        invoice_id: invoiceId,
      })
      if (changed) {
        this.db.prepare('UPDATE project_expenses SET updated_at = ? WHERE id = ?').run(at, id)
      }
      return changed
    })
  }

  deleteProjectExpense(id: string, options: { updatedAt?: string } = {}): boolean {
    return this.transaction(() => {
      const existing = this.getProjectExpense(id)
      if (!existing) return false
      if (existing.status === 'invoiced' || existing.invoice_id !== null) {
        throw new Error('Invoiced expenses cannot be deleted')
      }
      const changed = this.edit('project_expenses', 'id', id, { deleted: 1 })
      if (changed) {
        this.db
          .prepare('UPDATE project_expenses SET updated_at = ? WHERE id = ?')
          .run(options.updatedAt?.trim() || new Date(this.wall()).toISOString(), id)
      }
      return changed
    })
  }

  private invoiceFromRow(row: Row): InvoiceRow {
    const subtotalCents = Number(row.subtotal_cents)
    const retainerCents = nonNegativeIntOr(row.retainer_cents, 0)
    const expensesCents = nonNegativeIntOr(row.expenses_cents, 0)
    const discountCents = nonNegativeIntOr(row.discount_cents, 0)
    const rawLabor = nonNegativeIntOr(row.labor_cents, 0)
    const rawTotal = nonNegativeIntOr(row.total_cents, 0)
    const metaJson =
      row.meta_json === null || row.meta_json === undefined ? null : String(row.meta_json)
    const retainerJson =
      row.retainer_json === null || row.retainer_json === undefined
        ? null
        : String(row.retainer_json)
    const isLegacy =
      metaJson === null &&
      retainerJson === null &&
      retainerCents === 0 &&
      expensesCents === 0 &&
      discountCents === 0 &&
      rawLabor === 0 &&
      rawTotal === 0
    return {
      id: String(row.id),
      number: String(row.number),
      project_id: String(row.project_id),
      client_json: String(row.client_json),
      range_start: String(row.range_start),
      range_end: String(row.range_end),
      line_items_json: String(row.line_items_json),
      retainer_cents: retainerCents,
      labor_cents: isLegacy ? subtotalCents : rawLabor,
      expenses_cents: expensesCents,
      discount_cents: discountCents,
      total_cents: isLegacy ? subtotalCents : rawTotal,
      retainer_json: retainerJson,
      expenses_json:
        row.expenses_json === null || row.expenses_json === undefined
          ? '[]'
          : String(row.expenses_json),
      meta_json: metaJson,
      subtotal_cents: subtotalCents,
      total_minutes: Number(row.total_minutes),
      issued_by: String(row.issued_by),
      issued_at: String(row.issued_at),
    }
  }

  listInvoices(projectId?: string): InvoiceRow[] {
    const rows = projectId
      ? (this.db
          .prepare(
            'SELECT * FROM invoices WHERE project_id = ? AND deleted = 0 ORDER BY issued_at DESC, id DESC',
          )
          .all(projectId.trim().toLowerCase()) as Row[])
      : (this.db
          .prepare('SELECT * FROM invoices WHERE deleted = 0 ORDER BY issued_at DESC, id DESC')
          .all() as Row[])
    return rows.map((row) => this.invoiceFromRow(row))
  }

  getInvoice(id: string): InvoiceRow | null {
    const row = this.db.prepare('SELECT * FROM invoices WHERE id = ? AND deleted = 0').get(id) as
      | Row
      | undefined
    return row ? this.invoiceFromRow(row) : null
  }

  /** Monotonic hub-scoped invoice sequence for `<HUB>-<YEAR>-NNN` (counts tombstones too so numbers never repeat). */
  nextInvoiceSequence(hubPrefix: string, year: number): number {
    const prefix = `${hubPrefix}-${year}-`
    const rows = this.db
      .prepare('SELECT number FROM invoices WHERE number LIKE ?')
      .all(`${prefix}%`) as Row[]
    let maxSeq = Number(this.meta(`invoice_seq:${hubPrefix}:${year}`) ?? 0)
    if (!Number.isFinite(maxSeq) || maxSeq < 0) maxSeq = 0
    for (const row of rows) {
      const num = String(row.number)
      if (!num.startsWith(prefix)) continue
      const parsed = Number.parseInt(num.slice(prefix.length), 10)
      if (Number.isInteger(parsed) && parsed > maxSeq) maxSeq = parsed
    }
    return maxSeq + 1
  }

  /**
   * Atomically persist a frozen invoice row and mark every included time entry & expense `invoiced`.
   * Refuses overwriting an existing invoice id or double-invoicing any entry or expense.
   */
  createInvoice(
    input: {
      id: string
      number: string
      projectId: string
      clientJson: string
      rangeStart: string
      rangeEnd: string
      lineItemsJson: string
      retainerCents?: number
      laborCents?: number
      expensesCents?: number
      discountCents?: number
      totalCents?: number
      expenseCreditCents?: number
      expenseCreditThrough?: string
      retainerJson?: string | null
      expensesJson?: string
      metaJson?: string | null
      subtotalCents: number
      totalMinutes: number
      issuedBy: string
      issuedAt: string
      hubPrefix?: string
      year?: number
      seq?: number
    },
    entryIds: readonly string[],
    expenseIds: readonly string[] = [],
  ): InvoiceRow {
    return this.transaction(() => {
      const projectId = input.projectId.trim().toLowerCase()
      const existing = this.db
        .prepare('SELECT id FROM invoices WHERE id = ? OR number = ?')
        .get(input.id, input.number)
      if (existing) {
        throw new Error(`Invoice ${input.number} already exists and cannot be overwritten`)
      }

      // Atomically verify against ALL existing non-deleted project invoices inside this write
      // transaction so neither entries, expenses, monthly retainers, nor recurring subscriptions
      // can ever be double-billed.
      const existingInvoices = this.listInvoices(projectId)
      if (input.expenseCreditCents) {
        const received = this.listOwnerBilling('expense-receipt:' + projectId)
          .map(
            ({ data }) =>
              JSON.parse(data) as { project_id: string; received_on: string; amount_cents: number },
          )
          .filter(
            (r) =>
              r.project_id === projectId && r.received_on <= (input.expenseCreditThrough ?? ''),
          )
          .reduce((sum, r) => sum + r.amount_cents, 0)
        const used = existingInvoices.reduce((sum, invoice) => {
          let credit = 0
          try {
            const meta = JSON.parse(invoice.meta_json ?? '{}')
            if (Number.isSafeInteger(meta?.expense_credit_cents) && meta.expense_credit_cents > 0)
              credit = meta.expense_credit_cents
          } catch {
            // Check the totals below even when optional metadata is unreadable.
          }
          const discrepancy = invoice.subtotal_cents - invoice.discount_cents - invoice.total_cents
          if ((credit > 0 || discrepancy > 0) && credit !== discrepancy)
            throw new Error(
              'An older invoice has unreadable payment details. Check it before applying expense funds.',
            )
          return sum + credit
        }, 0)
        if (input.expenseCreditCents > received - used)
          throw new Error('Expense funds changed. Check the updated preview before issuing.')
      }
      const claimedEntryIds = new Set<string>()
      const claimedExpenseIds = new Set<string>()
      const claimedRetainerMonths = new Map<string, string>()
      const claimedRecurringMonths = new Map<string, Map<string, string>>()

      for (const inv of existingInvoices) {
        try {
          const lines = JSON.parse(inv.line_items_json) as unknown
          if (Array.isArray(lines)) {
            for (const line of lines) {
              if (
                line &&
                typeof line === 'object' &&
                typeof (line as { entry_id?: unknown }).entry_id === 'string'
              ) {
                claimedEntryIds.add((line as { entry_id: string }).entry_id)
              }
            }
          }
        } catch {
          // Ignore malformed legacy JSON.
        }
        try {
          const exps = JSON.parse(inv.expenses_json) as unknown
          if (Array.isArray(exps)) {
            for (const exp of exps) {
              if (
                exp &&
                typeof exp === 'object' &&
                typeof (exp as { expense_id?: unknown }).expense_id === 'string'
              ) {
                const eid = (exp as { expense_id: string }).expense_id.trim()
                if (eid) claimedExpenseIds.add(eid)
              }
            }
          }
        } catch {
          // Ignore malformed legacy JSON.
        }
        const claims = extractInvoiceMonthlyClaims(inv)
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

      const incomingClaims = extractInvoiceMonthlyClaims({
        range_start: input.rangeStart,
        range_end: input.rangeEnd,
        retainer_cents: Math.max(0, Math.round(input.retainerCents ?? 0)),
        retainer_json: input.retainerJson ?? null,
        expenses_json: input.expensesJson ?? '[]',
        meta_json: input.metaJson ?? null,
      })

      const duplicateRetainerMonths = incomingClaims.retainerMonths.filter((m) =>
        claimedRetainerMonths.has(m),
      )
      if (duplicateRetainerMonths.length > 0) {
        const firstInv = claimedRetainerMonths.get(duplicateRetainerMonths[0])
        throw new BillingConflictError(
          'retainer_already_invoiced',
          `Monthly retainer for ${duplicateRetainerMonths.join(', ')} is already invoiced${firstInv ? ` (${firstInv})` : ''}`,
          { months: duplicateRetainerMonths },
        )
      }

      const duplicateRecurringTemplates: string[] = []
      const duplicateRecurringMonths = new Set<string>()
      for (const [tplId, months] of incomingClaims.recurringMonths) {
        const claimed = claimedRecurringMonths.get(tplId)
        if (!claimed) continue
        for (const m of months) {
          if (claimed.has(m)) {
            if (!duplicateRecurringTemplates.includes(tplId)) {
              duplicateRecurringTemplates.push(tplId)
            }
            duplicateRecurringMonths.add(m)
          }
        }
      }
      if (duplicateRecurringTemplates.length > 0) {
        const months = [...duplicateRecurringMonths].sort()
        throw new BillingConflictError(
          'recurring_expense_already_invoiced',
          `Recurring expense(s) ${duplicateRecurringTemplates.join(', ')} for ${months.join(', ')} already invoiced`,
          { templateIds: duplicateRecurringTemplates, months },
        )
      }

      const dupEntryIds: string[] = []
      for (const entryId of entryIds) {
        const entry = this.getTimeEntry(entryId)
        if (!entry) throw new Error(`Time entry ${entryId} not found`)
        if (
          entry.status === 'invoiced' ||
          entry.invoice_id !== null ||
          claimedEntryIds.has(entryId)
        ) {
          dupEntryIds.push(entryId)
        }
      }
      if (dupEntryIds.length > 0) {
        throw new BillingConflictError(
          'entries_already_invoiced',
          `Time entry ${dupEntryIds[0]} is already invoiced`,
          { entryIds: dupEntryIds },
        )
      }

      const dupExpenseIds: string[] = []
      for (const expenseId of expenseIds) {
        const expense = this.getProjectExpense(expenseId)
        if (!expense) throw new Error(`Expense ${expenseId} not found`)
        if (
          expense.status === 'invoiced' ||
          expense.invoice_id !== null ||
          claimedExpenseIds.has(expenseId)
        ) {
          dupExpenseIds.push(expenseId)
        }
      }
      if (dupExpenseIds.length > 0) {
        throw new BillingConflictError(
          'expenses_already_invoiced',
          `Expense ${dupExpenseIds[0]} is already invoiced`,
          { expenseIds: dupExpenseIds },
        )
      }
      const retainerCents = Math.max(0, Math.round(input.retainerCents ?? 0))
      const expensesCents = Math.max(0, Math.round(input.expensesCents ?? 0))
      const discountCents = Math.max(0, Math.round(input.discountCents ?? 0))
      const subtotalCents = Math.max(0, Math.round(input.subtotalCents))
      const laborCents =
        input.laborCents !== undefined
          ? Math.max(0, Math.round(input.laborCents))
          : Math.max(0, subtotalCents - retainerCents - expensesCents)
      const totalCents =
        input.totalCents !== undefined
          ? Math.max(0, Math.round(input.totalCents))
          : Math.max(0, subtotalCents - discountCents)

      this.insertRow('invoices', {
        id: input.id,
        number: input.number,
        project_id: input.projectId.trim().toLowerCase(),
        client_json: input.clientJson,
        range_start: input.rangeStart,
        range_end: input.rangeEnd,
        line_items_json: input.lineItemsJson,
        retainer_cents: retainerCents,
        labor_cents: laborCents,
        expenses_cents: expensesCents,
        discount_cents: discountCents,
        total_cents: totalCents,
        retainer_json: input.retainerJson ?? null,
        expenses_json: input.expensesJson ?? '[]',
        meta_json: input.metaJson ?? null,
        subtotal_cents: subtotalCents,
        total_minutes: Math.round(input.totalMinutes),
        issued_by: input.issuedBy,
        issued_at: input.issuedAt,
      })
      const at = new Date(this.wall()).toISOString()
      for (const entryId of entryIds) {
        if (
          this.edit('time_entries', 'id', entryId, {
            status: 'invoiced',
            invoice_id: input.id,
          })
        ) {
          this.db.prepare('UPDATE time_entries SET updated_at = ? WHERE id = ?').run(at, entryId)
        }
      }
      for (const expenseId of expenseIds) {
        if (
          this.edit('project_expenses', 'id', expenseId, {
            status: 'invoiced',
            invoice_id: input.id,
          })
        ) {
          this.db
            .prepare('UPDATE project_expenses SET updated_at = ? WHERE id = ?')
            .run(at, expenseId)
        }
      }
      if (input.hubPrefix && input.year && input.seq) {
        this.setMeta(`invoice_seq:${input.hubPrefix}:${input.year}`, String(input.seq))
      }
      return this.getInvoice(input.id) as InvoiceRow
    })
  }
}
