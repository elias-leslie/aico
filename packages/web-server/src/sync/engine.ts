// The sync engine: row-level, two-way, no CRDT library. It works on a
// registry of tables (`SyncTable`) in one SQLite file (`SyncHandle`), so one
// engine covers notes.db and the view state in web.db. Everything here is a
// function of a handle and data: no timers, no network. `pullSet` takes a
// transport (5b supplies the unix-socket one; the test harness a fake).
//
// Rules, in short (docs/plans/notes-and-capture.md "Sync"):
// - Every synced row carries `<clock>` (a hybrid logical clock), `origin`,
//   `prev` + `prev_origin` (the newest version by another host that the edit
//   is built on, carried across a host's own edits), `deleted` and `seq` (a
//   per-file change counter). A peer asks for "rows after my cursor".
// - A remote row R meets the local row L: identical stamp -> skip; R descends
//   from L -> take R; L descends from R -> skip; otherwise the newer (clock,
//   then origin) wins the whole row, and a losing local edit is kept as a
//   conflict revision. One host's versions of a row are one history (the
//   later descends from the earlier); across hosts, R descends from L when
//   R's base is a version of L's host at or after L.
// - Applying a page is one transaction that also moves the cursor, so half a
//   page changes nothing and a page applied twice changes nothing.

import { createHash, randomUUID } from 'node:crypto'
import type { FleetRole } from '@aico/fleet/trust'
import { baseOf } from '@aico/shared/hlc'
import type { Database } from '@aico/store'
import { type PeerReleaseSnapshot, sanitizePeerReleaseSnapshot } from '../collab-release'
import { DEFAULT_MAX_AHEAD_HOURS } from '../config'
import {
  canAccessHost,
  canAccessProject,
  canReviewChanges,
  canViewChanges,
  type RequestUser,
  sessionVisibilityFor,
} from '../users'

/** Web tables strictly reserved for mutually trusted full owner hubs (never replicated to/from collaborator peers). */
const COLLAB_EXCLUDED_WEB_TABLES: ReadonlySet<string> = new Set([
  'owner_billing',
  'invoice_reviews',
  'time_entries',
  'project_expenses',
  'invoices',
  'notice_choices',
  'session_host_orders',
  'monitors',
  'monitor_hours',
  'session_seen',
])

/** Owner-only billing columns on `project_settings` stripped whenever replicating with collaborator peers. */
const PROJECT_SETTINGS_BILLING_COLUMNS: ReadonlySet<string> = new Set([
  'billing_enabled',
  'billing_client',
  'billing_role',
  'billing_rates',
  'billing_base_rate_cents',
  'billing_discounts',
  'billing_round_min',
  'billing_idle_min',
  'billing_retainer_cents',
  'billing_retainer_label',
  'billing_retainer_includes_hours',
  'billing_retainer_hours',
  'billing_retainer_rollover',
  'billing_overage_rate_cents',
  'billing_recurring_expenses',
])

export type SyncValue = string | number | null
export type SyncRow = Record<string, SyncValue>

export interface SyncTable {
  name: string
  /** Primary key columns (single column for every table today). */
  keys: string[]
  /** The hybrid-clock column; default `updated_at`. */
  clock?: string
  /**
   * `row` (default): the row rules and tombstones above. `{ max }`: no clock and
   * no tombstones; the larger value of that column wins (`session_seen`), after `rank` if set.
   */
  merge?: 'row' | { max: string; rank?: { column: string; order: readonly string[] } }
  /** Text columns whose losing value is kept as a `conflict` revision. */
  text?: string[]
  /** Columns that must stay unique across rows; the loser's value gets `~<key>` appended. */
  unique?: string[]
  /** A column holding a blob hash (original file) the row needs. */
  blob?: string
  /** Columns that belong to each host's copy: a peer's values never come in. */
  localOnly?: string[]
  /** Two live rows with the same unique value are one thing made twice: the loser is also tombstoned. */
  dropDuplicate?: boolean
  /**
   * Monotonic invoice lock: once a live row reaches `status === 'invoiced'` with a non-empty
   * `invoice_id`, that immutable claim takes precedence over mutable edits, downgrades, and
   * deletions regardless of HLC clock ordering, and rejects conflicting invoice claims.
   */
  invoiceLock?: boolean
  /** Once a live row exists (e.g. a frozen invoice snapshot), peers may never mutate or delete it. */
  immutable?: boolean
}

export interface SyncRowFilterContext {
  handle: SyncHandle
  direction: 'serve' | 'apply'
  batchPanes?: ReadonlyMap<string, string | null>
  batchLinkPanes?: ReadonlyMap<string, string>
}

export interface SyncRowFilter {
  /** Changing a grant invalidates only this peer's filtered cursor. */
  scope?: string
  allowProject?(id: string): boolean
  allowTable(table: string): boolean
  filterRow(table: string, row: SyncRow, context: SyncRowFilterContext): SyncRow | null
}

export interface ConflictRevision {
  id: string
  table: string
  rowId: string
  field: string
  text: string
}

export interface SyncHandle {
  /** `notes` or `web`: what a peer names this file in `?set=`. */
  set: string
  tables: readonly SyncTable[]
  hostName: string
  db: Database
  now(): number
  schemaVersion(): number
  meta(key: string): string | null
  setMeta(key: string, value: string): void
  /** One transaction; a call made inside another joins it. */
  transaction<T>(work: () => T): T
  /** A local write: the next change number and clock value. Call inside `transaction`. */
  stamp(): { at: number; origin: string; seq: number }
  /** Moves the hybrid clock past a stamp seen from a peer. */
  observe(at: number): void
  /** Keeps a losing text as a revision (insert-only; the same id twice adds nothing). */
  saveRevision?(revision: ConflictRevision): void
  /** Rows were applied (or renamed): refresh anything derived from them (search index). */
  afterApply?(touched: { table: string; row: SyncRow }[]): void
}

export interface ChangePage {
  db_id: string
  rows: { table: string; row: SyncRow }[]
  /** The cursor after this page (the last row's `seq`; unchanged for an empty page). */
  next: number
  more: boolean
}

export type { PeerReleaseSnapshot }

export interface Hello {
  host: string
  /** The listener's served:/handed: key for this caller. Older listeners omit it. */
  cursor_host?: string
  /** The peer's wall clock, for the skew estimate. */
  now: number
  sets: Record<string, { db_id: string; schema_version: number; seq: number }>
  /** Which build the peer runs (a fingerprint of its server bundle); older peers omit it. */
  build_id?: string
  /** This Aico stands in for a primary (AICO_PRIMARY_HOST): it sends only when none is alive. */
  standby?: boolean
  /** Bounded, sanitized optional release metadata (never includes pinReason, paths, projects, or secrets). */
  release?: PeerReleaseSnapshot
}

export const SYNC_DATABASES = ['web', 'notes', 'notify'] as const
export type SyncDatabase = (typeof SYNC_DATABASES)[number]
const FULL_SYNC_DATABASES: readonly SyncDatabase[] = ['web', 'notes', 'notify']

export interface PeerSyncPolicy {
  name: string
  wan?: boolean
  peerHub?: boolean
  syncUsers?: readonly string[]
  /** Explicit per-peer database allowlist. Collab/WAN peers can never exceed `['web']`. */
  databases?: readonly SyncDatabase[]
  /** Explicitly marked personal LAN standby peer (eligible for all 3 DBs on LAN). */
  personal?: boolean
  /** Fleet pin role when known (`'full'` personal LAN standby vs `'worker'` vs `'collaborator'`). */
  role?: FleetRole
}

function isSyncDatabase(value: unknown): value is SyncDatabase {
  return value === 'web' || value === 'notes' || value === 'notify'
}

/** True when `peer` or this hub is a collab/WAN peer that must NEVER sync personal `notes` or `notify`. */
export function isCollabSyncPeer(
  peer: Pick<PeerSyncPolicy, 'name' | 'wan' | 'peerHub' | 'role'>,
  localHostName?: string,
): boolean {
  if (peer.role === 'collaborator' || peer.wan === true || peer.peerHub === true) return true
  if (peer.name.trim().toLowerCase().startsWith('collab-')) return true
  if (localHostName?.trim().toLowerCase().startsWith('collab-')) return true
  return false
}

/**
 * Row-level web.db filter for collaborator peers (enforced on BOTH outbound serve and inbound apply):
 * - Completely excludes private billing tables (`owner_billing`, `invoice_reviews`, `time_entries`, `project_expenses`, `invoices`)
 *   and private hub settings (`notice_choices`, `session_host_orders`, `monitors`, `monitor_hours`, `session_seen`).
 * - Strictly restricts project-bearing tables (`panes`, `session_links`, `project_settings`,
 *   `previews`, `change_reviews`, `session_owners`, `user_session_seen`) to explicitly granted projects.
 * - Strips all owner-only `billing_*` columns from `project_settings`.
 */
export function createCollaboratorWebFilter(options: {
  allowedProjects: 'all' | readonly string[]
  collaboratorEmail?: string | null
  peerHost?: string
  users?: readonly RequestUser[]
}): SyncRowFilter {
  const allowAll = options.allowedProjects === 'all'
  const allowedSet =
    options.allowedProjects === 'all'
      ? null
      : new Set(
          options.allowedProjects.map((project) => project.trim().toLowerCase()).filter(Boolean),
        )
  const collabEmail = options.collaboratorEmail?.trim().toLowerCase() || null
  const users = options.users ?? []

  const isProjectAllowed = (value: SyncValue | undefined): boolean => {
    if (typeof value !== 'string') return false
    const normalized = value.trim().toLowerCase()
    if (!normalized) return false
    return (
      (allowAll || Boolean(allowedSet?.has(normalized))) &&
      users.every((user) => canAccessProject(user, normalized))
    )
  }
  const visibleSession = (project: SyncValue | undefined) =>
    typeof project === 'string' &&
    isProjectAllowed(project) &&
    users.every((user) => sessionVisibilityFor(user, project) !== 'hidden')

  const paneProjectId = (paneId: string, context: SyncRowFilterContext): string | null => {
    if (context.batchPanes?.has(paneId)) return context.batchPanes.get(paneId) ?? null
    const row = context.handle.db
      .prepare('SELECT project_id FROM panes WHERE id = ?')
      .get(paneId) as { project_id?: SyncValue } | undefined
    return typeof row?.project_id === 'string' ? row.project_id : null
  }

  const sessionProjectId = (sessionId: string, context: SyncRowFilterContext): string | null => {
    const batchPane = context.batchLinkPanes?.get(sessionId)
    if (batchPane) return paneProjectId(batchPane, context)
    const row = context.handle.db
      .prepare(
        `SELECT p.project_id FROM session_links l
         JOIN panes p ON p.id = l.pane_id
         WHERE l.session_id = ?`,
      )
      .get(sessionId) as { project_id?: SyncValue } | undefined
    return typeof row?.project_id === 'string' ? row.project_id : null
  }

  const allowTable = (table: string): boolean => !COLLAB_EXCLUDED_WEB_TABLES.has(table)

  return {
    scope: JSON.stringify([
      allowedSet ? [...allowedSet].sort() : 'all',
      collabEmail,
      options.peerHost,
      users.map((user) => [user.permissions, [...(user.excludedHosts ?? [])].sort()]),
    ]),
    allowTable,
    allowProject: isProjectAllowed,
    filterRow(table, row, context) {
      if (!allowTable(table)) return null
      // A peer can supply an existing key with a new project/host. Never
      // transfer a local row into a shared scope just because its key matches.
      if (
        context.direction === 'apply' &&
        (table === 'panes' || table === 'previews' || table === 'change_reviews')
      ) {
        const existing = readRow(context.handle, tableOf(context.handle, table), row)
        if (existing && (existing.project_id !== row.project_id || existing.host !== row.host))
          return null
      }
      switch (table) {
        case 'panes':
          return visibleSession(row.project_id) ? row : null
        case 'previews':
          if (!isProjectAllowed(row.project_id) || typeof row.host !== 'string') return null
          if (context.direction === 'apply' && options.peerHost)
            return row.host === options.peerHost ? row : null
          return users.every((user) => canAccessHost(user, String(row.host))) ? row : null
        case 'change_reviews':
          return isProjectAllowed(row.project_id) &&
            users.every(context.direction === 'serve' ? canViewChanges : canReviewChanges)
            ? row
            : null
        case 'project_settings': {
          // A project tombstone also hides this hub's private billing settings.
          if (!isProjectAllowed(row.project_id) || Number(row.deleted)) return null
          const sanitized: SyncRow = {}
          for (const [column, value] of Object.entries(row)) {
            if (column.startsWith('billing_') || PROJECT_SETTINGS_BILLING_COLUMNS.has(column)) {
              continue
            }
            sanitized[column] = value
          }
          return sanitized
        }
        case 'session_links': {
          if (typeof row.pane_id !== 'string' || !row.pane_id) return null
          if (context.direction === 'apply' && typeof row.session_id === 'string') {
            const previous = sessionProjectId(row.session_id, {
              ...context,
              batchLinkPanes: undefined,
            })
            if (previous && previous !== paneProjectId(row.pane_id, context)) return null
          }
          return visibleSession(paneProjectId(row.pane_id, context)) ? row : null
        }
        case 'session_owners': {
          if (typeof row.session_id !== 'string' || !row.session_id) return null
          if (context.direction === 'apply') {
            const prior = readRow(context.handle, tableOf(context.handle, table), row)
            if (prior && (prior.owner_email !== row.owner_email || row.deleted)) return null
          }
          return visibleSession(sessionProjectId(row.session_id, context)) ? row : null
        }
        case 'user_session_seen': {
          if (!collabEmail || typeof row.user_email !== 'string') return null
          if (row.user_email.trim().toLowerCase() !== collabEmail) return null
          if (typeof row.session_id !== 'string' || !row.session_id) return null
          return visibleSession(sessionProjectId(row.session_id, context)) ? row : null
        }
        default:
          return null
      }
    },
  }
}

/**
 * Resolve which sync databases a peer may exchange (enforced on both outbound pull and inbound serve).
 *
 * Rules (fail-closed):
 * - Unknown/null peer -> `[]` (zero access).
 * - Collab/WAN peers (`wan: true`, `peerHub: true`, `collab-*`, or local hub `collab-*`)
 *   are ALWAYS capped to `['web']` ONLY — never `notes` or `notify`, even if misconfigured.
 * - Personal LAN peers (non-WAN, non-`peerHub`, non-`collab-*` on a non-`collab-*` hub):
 *   - Explicit `databases` allowlist is respected as-is (validated subset of `SYNC_DATABASES`).
 *   - Explicitly configured personal/full peers (`personal: true` or pinned `role: 'full'`)
 *     may sync all 3 (`['web', 'notes', 'notify']`).
 *   - Any other unclassified LAN peer defaults fail-closed to `['web']`.
 */
export function resolvePeerDatabases(
  peer: PeerSyncPolicy | null | undefined,
  options: { localHostName?: string } = {},
): SyncDatabase[] {
  if (!peer) return []
  const explicit =
    peer.databases !== undefined
      ? [...new Set(peer.databases.filter((db): db is SyncDatabase => isSyncDatabase(db)))]
      : undefined
  if (isCollabSyncPeer(peer, options.localHostName)) {
    if (explicit !== undefined) return explicit.filter((db) => db === 'web')
    return ['web']
  }
  if (explicit !== undefined) return explicit
  if (peer.personal === true || peer.role === 'full') return [...FULL_SYNC_DATABASES]
  return ['web']
}

export interface PeerTransport {
  hello(host?: string): Promise<Hello>
  changes(request: { set: string; since: number; limit: number; peer: string }): Promise<ChangePage>
}

export class SyncError extends Error {}
export class SyncForbiddenError extends SyncError {}

const DEFAULT_PAGE_LIMIT = 500
const MAX_AHEAD_MS = DEFAULT_MAX_AHEAD_HOURS * 3_600_000

const clockOf = (table: SyncTable) => table.clock ?? 'updated_at'
const isMax = (table: SyncTable) => typeof table.merge === 'object'
const keyText = (table: SyncTable, row: SyncRow) => table.keys.map((key) => row[key]).join('|')

function tableOf(handle: SyncHandle, name: unknown): SyncTable {
  const table = handle.tables.find((candidate) => candidate.name === name)
  if (!table) throw new SyncError(`Unknown sync table ${String(name)}`)
  return table
}

const columnCache = new WeakMap<Database, Map<string, string[]>>()

function columnsOf(handle: SyncHandle, table: SyncTable): string[] {
  const tables = columnCache.get(handle.db) ?? new Map<string, string[]>()
  columnCache.set(handle.db, tables)
  const known = tables.get(table.name)
  if (known) return known
  const info = handle.db.prepare(`PRAGMA table_info(${table.name})`).all() as { name: string }[]
  const columns = info.map((column) => column.name)
  tables.set(table.name, columns)
  return columns
}

function readRow(handle: SyncHandle, table: SyncTable, row: SyncRow): SyncRow | null {
  const where = table.keys.map((key) => `${key} = ?`).join(' AND ')
  const found = handle.db
    .prepare(`SELECT * FROM ${table.name} WHERE ${where}`)
    .get(...table.keys.map((key) => row[key])) as SyncRow | undefined
  return found ? { ...found } : null
}

function nextSeq(handle: SyncHandle): number {
  const seq = Number(handle.meta('seq') ?? 0) + 1
  handle.setMeta('seq', String(seq))
  return seq
}

// -- Serving changes ------------------------------------------------------------

// A filtered pull advances past invisible rows. Replay from zero on either
// side's grant change so a newly shared project appears without a fresh edit.
const scopedId = (id: string, filter?: SyncRowFilter): string =>
  filter?.scope
    ? createHash('sha256').update(id).update('\0').update(filter.scope).digest('hex')
    : id

/** Rows with `seq` after `since`, oldest change first, at most `limit`. */
export function changesSince(
  handle: SyncHandle,
  since: number,
  limit: number,
  rowFilter?: SyncRowFilter,
): ChangePage {
  if (!rowFilter) {
    const found: { table: string; row: SyncRow }[] = []
    for (const table of handle.tables) {
      const rows = handle.db
        .prepare(`SELECT * FROM ${table.name} WHERE seq > ? ORDER BY seq LIMIT ?`)
        .all(since, limit + 1) as SyncRow[]
      for (const row of rows) found.push({ table: table.name, row: { ...row } })
    }
    found.sort((a, b) => Number(a.row.seq) - Number(b.row.seq))
    const rows = found.slice(0, limit)
    const next = rows.length > 0 ? Number(rows[rows.length - 1]?.row.seq) : since
    for (const entry of rows) delete entry.row.seq // the receiver numbers its own changes
    return { db_id: handle.meta('db_id') ?? '', rows, next, more: found.length > limit }
  }

  // Filtered k-way merge scan: advances cursors cleanly past skipped rows without leaking or stalling.
  const batchSize = Math.max(limit + 1, 250)
  const cursors = handle.tables
    .filter((table) => rowFilter.allowTable(table.name))
    .map((table) => {
      const stmt = handle.db.prepare(
        `SELECT * FROM ${table.name} WHERE seq > ? ORDER BY seq LIMIT ?`,
      )
      const buffer = (stmt.all(since, batchSize) as SyncRow[]).map((row) => ({ ...row }))
      return { table: table.name, stmt, buffer, index: 0, exhausted: buffer.length < batchSize }
    })

  const accepted: { table: string; row: SyncRow; seq: number }[] = []
  let lastScannedSeq = since

  for (;;) {
    let best: (typeof cursors)[number] | null = null
    let bestSeq = Number.POSITIVE_INFINITY
    for (const cursor of cursors) {
      if (cursor.index >= cursor.buffer.length && !cursor.exhausted) {
        const last = cursor.buffer[cursor.buffer.length - 1]
        const from = last ? Number(last.seq) : since
        cursor.buffer = (cursor.stmt.all(from, batchSize) as SyncRow[]).map((row) => ({ ...row }))
        cursor.index = 0
        if (cursor.buffer.length < batchSize) cursor.exhausted = true
      }
      if (cursor.index < cursor.buffer.length) {
        const seq = Number(cursor.buffer[cursor.index]?.seq)
        if (seq < bestSeq) {
          bestSeq = seq
          best = cursor
        }
      }
    }
    if (!best) break
    const raw = best.buffer[best.index++] as SyncRow
    const seq = Number(raw.seq)
    const filtered = rowFilter.filterRow(best.table, raw, { handle, direction: 'serve' })
    if (filtered) {
      accepted.push({ table: best.table, row: filtered, seq })
      if (accepted.length > limit) break
    }
    lastScannedSeq = seq
  }

  const more = accepted.length > limit
  const picked = accepted.slice(0, limit)
  const next = more
    ? (picked[picked.length - 1]?.seq ?? since)
    : Math.max(lastScannedSeq, picked[picked.length - 1]?.seq ?? since)
  const rows = picked.map(({ table, row }) => {
    const copy = { ...row }
    delete copy.seq
    return { table, row: copy }
  })
  return { db_id: scopedId(handle.meta('db_id') ?? '', rowFilter), rows, next, more }
}

/** The host in the response identifies the remote database for peer: cursors. Fleet authenticates the link. */
export function serveHello(
  handles: readonly SyncHandle[],
  host: string,
  now: number,
  buildId?: string,
  standby = false,
  allowedSets?: readonly SyncDatabase[],
  webFilter?: SyncRowFilter,
  release?: PeerReleaseSnapshot | null,
): Hello {
  const sets: Hello['sets'] = {}
  for (const handle of handles) {
    if (allowedSets && !allowedSets.includes(handle.set as SyncDatabase)) continue
    sets[handle.set] = {
      db_id: scopedId(handle.meta('db_id') ?? '', handle.set === 'web' ? webFilter : undefined),
      schema_version: handle.schemaVersion(),
      seq: Number(handle.meta('seq') ?? 0),
    }
  }
  const sanitizedRelease = sanitizePeerReleaseSnapshot(release)
  return {
    host,
    now,
    sets,
    ...(buildId ? { build_id: buildId } : {}),
    ...(standby ? { standby } : {}),
    ...(sanitizedRelease ? { release: sanitizedRelease } : {}),
  }
}

/**
 * Answers `GET /sync/changes`. Notes which cursor the peer holds (what it
 * has applied from us), for tombstone cleanup, and the furthest page handed to
 * it. A cursor beyond either means this file was replaced by an older copy: it
 * takes a new `db_id`, and the peer, seeing the new id, starts over from 0.
 */
export function serveChanges(
  handle: SyncHandle,
  request: {
    since: number
    limit: number
    peer: string
    allowedSets?: readonly SyncDatabase[]
    rowFilter?: SyncRowFilter
  },
): ChangePage {
  if (request.allowedSets && !request.allowedSets.includes(handle.set as SyncDatabase)) {
    throw new SyncForbiddenError(
      `Sync database "${handle.set}" is not allowed for peer ${request.peer || '(unknown)'}`,
    )
  }
  const since = Math.max(0, Math.trunc(request.since) || 0)
  const limit = Math.min(Math.max(Math.trunc(request.limit) || DEFAULT_PAGE_LIMIT, 1), 2000)
  const seq = Number(handle.meta('seq') ?? 0)
  // A restored file has forgotten what it handed out: the peer's cursor is past
  // our `seq`, or past the last page we recorded giving this peer (our own
  // edits and pulls since the restore may have carried `seq` beyond it).
  const handed = Number(handle.meta(`handed:${request.peer}`) ?? 0)
  if (since > seq || (request.peer && since > handed)) {
    resetDbId(handle)
    return {
      db_id: scopedId(handle.meta('db_id') ?? '', request.rowFilter),
      rows: [],
      next: 0,
      more: false,
    }
  }
  const page = changesSince(handle, since, limit, request.rowFilter)
  if (request.peer) {
    const key = `served:${request.peer}`
    if (handle.meta(key) !== String(since)) handle.setMeta(key, String(since))
    if (page.next > handed) handle.setMeta(`handed:${request.peer}`, String(page.next))
  }
  return page
}

/** A restored file must not look like the one peers already pulled from. */
export function resetDbId(handle: SyncHandle): void {
  handle.transaction(() => {
    handle.setMeta('db_id', randomUUID())
    handle.db.prepare("DELETE FROM meta WHERE key LIKE 'served:%' OR key LIKE 'handed:%'").run()
  })
}

// -- Applying a page ----------------------------------------------------------

export interface ApplyOptions {
  /** Refuse a batch with a stamp further ahead than this (default one day). */
  maxAheadMs?: number
  /** Saved with the page, in the same transaction, so a half page never moves the cursor. */
  cursor?: { host: string; db_id: string; next: number }
  /** Optional peer-scoped inbound row filter (drops disallowed tables/projects & strips private columns). */
  rowFilter?: SyncRowFilter
}

export interface ApplyResult {
  status: 'ok' | 'clock_ahead'
  applied: number
  skipped: number
  conflicts: number
}

interface PeerState {
  db_id: string
  cursor: number
  skew_ms?: number
  status?: string
  at?: number
}

export function readPeer(handle: SyncHandle, host: string): PeerState | null {
  const text = handle.meta(`peer:${host}`)
  return text ? (JSON.parse(text) as PeerState) : null
}

function writePeer(handle: SyncHandle, host: string, state: PeerState): void {
  handle.setMeta(`peer:${host}`, JSON.stringify(state))
}

/**
 * The base a new edit of `current` is built on: the newest version by another
 * host in its history. An edit of another host's version builds on that
 * version; an edit of our own carries the base forward, so a peer that has
 * only seen the first of several edits still sees them as built on its copy.
 * Call with the table's stamp (`{ at, origin }` from `handle.stamp()`).
 */
/** True when `later` is `earlier` or was built on it. */
function descends(later: SyncRow, earlier: SyncRow, clock: string): boolean {
  if (later.origin === earlier.origin) return Number(later[clock]) >= Number(earlier[clock])
  return (
    later.prev != null &&
    later.prev_origin === earlier.origin &&
    Number(later.prev) >= Number(earlier[clock])
  )
}

const newer = (a: SyncRow, b: SyncRow, clock: string): boolean =>
  Number(a[clock]) !== Number(b[clock])
    ? Number(a[clock]) > Number(b[clock])
    : String(a.origin) > String(b.origin)

/**
 * Applies a page of changes in one transaction; applying it again changes
 * nothing. Throws `SyncError` (nothing applied) for a malformed page.
 */
export function applyPage(
  handle: SyncHandle,
  rows: readonly { table: string; row: SyncRow }[],
  options: ApplyOptions = {},
): ApplyResult {
  const limit = handle.now() + (options.maxAheadMs ?? MAX_AHEAD_MS)
  const entries = rows.map((entry) => {
    const table = tableOf(handle, entry?.table)
    if (!entry.row || typeof entry.row !== 'object' || table.keys.some((k) => entry.row[k] == null))
      throw new SyncError(`A ${table.name} row has no key`)
    if (!isMax(table) && !Number.isFinite(Number(entry.row[clockOf(table)])))
      throw new SyncError(`A ${table.name} row has no clock`)
    return { table, row: entry.row }
  })
  const ahead = entries.some(
    ({ table, row }) => !isMax(table) && Number(row[clockOf(table)]) > limit,
  )
  const result: ApplyResult = { status: 'ok', applied: 0, skipped: 0, conflicts: 0 }
  if (ahead) return { ...result, status: 'clock_ahead' }

  handle.transaction(() => {
    const touched: { table: string; row: SyncRow }[] = []
    let highest = 0
    const rowFilter = options.rowFilter
    const batchPanes = rowFilter ? new Map<string, string | null>() : undefined
    const batchLinkPanes = rowFilter ? new Map<string, string>() : undefined
    if (rowFilter && batchPanes && batchLinkPanes) {
      for (const { table, row } of entries) {
        if (table.name === 'panes' && typeof row.id === 'string') {
          const acceptedPane = rowFilter.filterRow('panes', row, { handle, direction: 'apply' })
          if (acceptedPane) {
            batchPanes.set(
              row.id,
              typeof acceptedPane.project_id === 'string' ? acceptedPane.project_id : null,
            )
          }
        }
      }
      for (const { table, row } of entries) {
        if (
          table.name === 'session_links' &&
          typeof row.session_id === 'string' &&
          typeof row.pane_id === 'string'
        ) {
          const acceptedLink = rowFilter.filterRow('session_links', row, {
            handle,
            direction: 'apply',
            batchPanes,
          })
          if (acceptedLink) batchLinkPanes.set(row.session_id, row.pane_id)
        }
      }
    }
    for (const { table, row } of entries) {
      let effectiveRow: SyncRow = row
      if (rowFilter) {
        if (!rowFilter.allowTable(table.name)) {
          result.skipped += 1
          continue
        }
        const filtered = rowFilter.filterRow(table.name, row, {
          handle,
          direction: 'apply',
          batchPanes,
          batchLinkPanes,
        })
        if (!filtered) {
          result.skipped += 1
          continue
        }
        effectiveRow = filtered
      }
      if (!isMax(table)) highest = Math.max(highest, Number(effectiveRow[clockOf(table)]))
      const outcome = applyRow(handle, table, effectiveRow, touched)
      if (outcome === 'skipped') result.skipped += 1
      else result.applied += 1
      if (outcome === 'conflict') result.conflicts += 1
    }
    if (highest > 0) handle.observe(highest)
    if (touched.length > 0) handle.afterApply?.(touched)
    if (options.cursor) {
      const { host, db_id, next } = options.cursor
      writePeer(handle, host, {
        ...(readPeer(handle, host) ?? { db_id, cursor: 0 }),
        db_id,
        cursor: next,
      })
    }
  })
  return result
}

type Outcome = 'applied' | 'skipped' | 'conflict'

function isInvoicedRow(row: SyncRow | null | undefined): boolean {
  if (!row) return false
  return (
    Number(row.deleted ?? 0) === 0 &&
    row.status === 'invoiced' &&
    typeof row.invoice_id === 'string' &&
    row.invoice_id.trim().length > 0
  )
}

function applyRow(
  handle: SyncHandle,
  table: SyncTable,
  remote: SyncRow,
  touched: { table: string; row: SyncRow }[],
): Outcome {
  const local = readRow(handle, table, remote)
  if (isMax(table)) {
    const { max: column, rank } = table.merge as Exclude<SyncTable['merge'], 'row' | undefined>
    // A rank (later in its order is higher) decides first, so every host lands on the same row.
    const ranked = (row: SyncRow) => (rank ? rank.order.indexOf(String(row[rank.column])) : 0)
    if (
      local &&
      (ranked(local) > ranked(remote) ||
        (ranked(local) === ranked(remote) && Number(local[column]) >= Number(remote[column])))
    )
      return 'skipped'
    write(handle, table, remote, touched)
    return 'applied'
  }
  if (!local) {
    write(handle, table, remote, touched)
    return 'applied'
  }
  const clock = clockOf(table)
  if (Number(remote[clock]) === Number(local[clock]) && remote.origin === local.origin)
    return 'skipped' // identical
  if (table.immutable) {
    if (Number(local.deleted ?? 0) === 0) return 'skipped'
    if (Number(remote.deleted ?? 0) === 0) {
      write(handle, table, remote, touched, local)
      return 'applied'
    }
  }
  if (table.invoiceLock) {
    const localLocked = isInvoicedRow(local)
    const remoteLocked = isInvoicedRow(remote)
    // Monotonic invoice lock: once invoiced, local row can never be downgraded, cleared,
    // mutated, tombstoned, or reassigned to a conflicting invoice.
    if (localLocked) return 'skipped'
    // An immutable invoice claim always supersedes mutable draft/approved edits or deletions,
    // even when a concurrent offline edit carries a higher clock.
    if (remoteLocked) {
      let conflict = false
      if (local.origin === handle.hostName && remote.origin !== handle.hostName)
        conflict = keepLoser(handle, table, local, remote)
      write(handle, table, remote, touched, local)
      return conflict ? 'conflict' : 'applied'
    }
  }
  if (descends(remote, local, clock)) {
    write(handle, table, remote, touched, local) // built on what we have
    return 'applied'
  }
  if (descends(local, remote, clock)) return 'skipped' // we are past it
  // Edited apart. The newer wins the whole row.
  if (!newer(remote, local, clock)) return 'skipped'
  let conflict = false
  // Our own edit loses: keep its text. A row our own host wrote that the peer
  // also wrote (same origin both sides) is just a newer version of one history.
  if (local.origin === handle.hostName && remote.origin !== handle.hostName)
    conflict = keepLoser(handle, table, local, remote)
  write(handle, table, remote, touched, local)
  return conflict ? 'conflict' : 'applied'
}

/** Saves the local text that is about to be replaced; true when anything was kept. */
function keepLoser(handle: SyncHandle, table: SyncTable, loser: SyncRow, winner: SyncRow): boolean {
  let kept = false
  const clock = clockOf(table)
  for (const field of table.text ?? []) {
    const text = loser[field]
    if (typeof text !== 'string' || text === '' || text === winner[field]) continue
    // Both hosts reach the same loser, so the id is derived: the revision made
    // on each side is the same row, not two.
    const id = createHash('sha256')
      .update([table.name, keyText(table, loser), field, loser[clock], loser.origin].join('|'))
      .digest('hex')
      .slice(0, 12)
    handle.saveRevision?.({ id, table: table.name, rowId: keyText(table, loser), field, text })
    kept = true
  }
  return kept
}

/** Inserts or replaces the row with a fresh local `seq`, first making room for its unique values. */
function write(
  handle: SyncHandle,
  table: SyncTable,
  remote: SyncRow,
  touched: { table: string; row: SyncRow }[],
  replaced?: SyncRow,
): void {
  const row = { ...remote }
  for (const column of table.unique ?? []) claimUnique(handle, table, row, column, touched)
  const known = new Set(columnsOf(handle, table))
  const columns = Object.keys(row).filter(
    (column) => known.has(column) && column !== 'seq' && !table.localOnly?.includes(column),
  )
  const names = [...columns, 'seq']
  const values = [...columns.map((column) => row[column] as SyncValue), nextSeq(handle)]
  const updates = names.filter((name) => !table.keys.includes(name))
  handle.db
    .prepare(
      `INSERT INTO ${table.name} (${names.join(', ')}) VALUES (${names.map(() => '?').join(', ')})
       ON CONFLICT (${table.keys.join(', ')}) DO UPDATE SET ${updates.map((name) => `${name} = excluded.${name}`).join(', ')}`,
    )
    .run(...values)
  // The row it replaced is touched too: an item that moved notes leaves the old one's search entry stale.
  if (replaced) touched.push({ table: table.name, row: replaced })
  touched.push({ table: table.name, row })
}

/**
 * Two hosts can make different rows with the same unique value (the Groceries
 * list on both doors, the same upload retried against each). The row with the
 * lower key keeps the value (a live row beats a tombstone); the other gets
 * `value~key`. Whichever side holds the loser, the rename is a local edit with
 * its own stamp, built on the version it changed, so it syncs back and both
 * hosts end with the same row. A table with `dropDuplicate` also tombstones a
 * live loser (a retried upload is one capture, read once).
 */
function claimUnique(
  handle: SyncHandle,
  table: SyncTable,
  row: SyncRow,
  column: string,
  touched: { table: string; row: SyncRow }[],
): void {
  const value = row[column]
  if (value === null || value === undefined) return
  const other = handle.db
    .prepare(`SELECT * FROM ${table.name} WHERE ${column} = ?`)
    .all(value)
    .map((found) => ({ ...(found as SyncRow) }))
    .find((found) => keyText(table, found) !== keyText(table, row))
  if (!other) return
  const clock = clockOf(table)
  const incomingLoses =
    Number(row.deleted) !== Number(other.deleted)
      ? Number(row.deleted) === 1
      : keyText(table, row) > keyText(table, other)
  const loser = incomingLoses ? row : other
  const drop = table.dropDuplicate && Number(row.deleted) === 0 && Number(other.deleted) === 0
  // The stamp must sort after the version it changes, which may be a peer's.
  handle.observe(Number(loser[clock]))
  const stamp = handle.stamp()
  const renamed: Record<string, SyncValue> = {
    [column]: `${value}~${keyText(table, loser)}`,
    [clock]: stamp.at,
    origin: stamp.origin,
    ...baseOf(handle.hostName, loser, loser[clock]),
    ...(drop ? { deleted: 1 } : {}),
  }
  if (incomingLoses) {
    Object.assign(row, renamed) // written by the caller
    return
  }
  const names = Object.keys(renamed)
  const where = table.keys.map((key) => `${key} = ?`).join(' AND ')
  handle.db
    .prepare(
      `UPDATE ${table.name} SET ${names.map((name) => `${name} = ?`).join(', ')}, seq = ? WHERE ${where}`,
    )
    .run(
      ...names.map((name) => renamed[name] as SyncValue),
      stamp.seq,
      ...table.keys.map((key) => other[key] as SyncValue),
    )
  const updated = readRow(handle, table, other)
  if (updated) touched.push({ table: table.name, row: updated })
}

// -- Pulling from a peer ------------------------------------------------------

export type PullStatus =
  | 'ok'
  /** Peer or link down: skip quietly, try on the next tick. */
  | 'unreachable'
  /** The two files have different schemas: sync waits, local use goes on. */
  | 'schema_mismatch'
  /** The peer sent a stamp more than a day ahead of this host's clock. */
  | 'clock_ahead'
  | 'error'

export interface PullResult {
  status: PullStatus
  host?: string
  /** The peer's build, when it said. */
  buildId?: string
  /** The peer stands in for a primary. */
  standby?: boolean
  /** Optional sanitized release snapshot from `/sync/hello` (omitted by older peers). */
  release?: PeerReleaseSnapshot
  applied: number
  pages: number
  /** Peer clock minus ours, estimated; null when the peer was not reached. */
  skewMs: number | null
  error?: string
}

export interface PullOptions {
  limit?: number
  maxAheadMs?: number
  /** When set, refuse to pull any handle whose `set` is outside this allowlist. */
  allowedSets?: readonly SyncDatabase[]
  /** Optional inbound row filter enforced on every page pulled from this peer. */
  rowFilter?: SyncRowFilter
}

/**
 * One pass over a peer for one file: hello, then pages until `more` is false.
 * Never throws; a failure is the result's status.
 */
export async function pullSet(
  handle: SyncHandle,
  transport: PeerTransport,
  options: PullOptions = {},
): Promise<PullResult> {
  const result: PullResult = { status: 'ok', applied: 0, pages: 0, skewMs: null }
  if (options.allowedSets && !options.allowedSets.includes(handle.set as SyncDatabase)) {
    return {
      ...result,
      status: 'error',
      error: `Sync database "${handle.set}" is not allowed for this peer`,
    }
  }
  const limit = options.limit ?? DEFAULT_PAGE_LIMIT
  let hello: Hello
  const started = handle.now()
  try {
    hello = await transport.hello(handle.hostName)
  } catch (error) {
    return { ...result, status: 'unreachable', error: String((error as Error).message ?? error) }
  }
  const finished = handle.now()
  result.host = hello.host
  if (hello.build_id) result.buildId = hello.build_id
  result.standby = hello.standby === true
  const peerRelease = sanitizePeerReleaseSnapshot(hello.release)
  if (peerRelease) result.release = peerRelease
  result.skewMs = Math.round(hello.now - (started + finished) / 2)
  const theirs = hello.sets[handle.set]
  const remember = (state: Partial<PeerState>) =>
    handle.transaction(() =>
      writePeer(handle, hello.host, {
        ...(readPeer(handle, hello.host) ?? { db_id: theirs?.db_id ?? '', cursor: 0 }),
        ...state,
        skew_ms: result.skewMs ?? undefined,
        at: handle.now(),
      }),
    )
  if (!theirs || theirs.schema_version !== handle.schemaVersion()) {
    remember({ status: 'schema_mismatch' })
    return { ...result, status: 'schema_mismatch' }
  }
  const state = readPeer(handle, hello.host)
  let dbId = theirs.db_id
  let cursor = state?.db_id === scopedId(dbId, options.rowFilter) ? state.cursor : 0
  let resets = 0
  for (;;) {
    let page: ChangePage
    try {
      page = await transport.changes({
        set: handle.set,
        since: cursor,
        limit,
        peer: handle.hostName,
      })
    } catch (error) {
      return { ...result, status: 'unreachable', error: String((error as Error).message ?? error) }
    }
    if (page.db_id !== dbId) {
      // The peer's file was restored since hello: begin again from 0 (once).
      if (++resets > 1)
        return { ...result, status: 'error', error: 'The peer keeps changing its database id' }
      dbId = page.db_id
      cursor = 0
      continue
    }
    try {
      const applied = applyPage(handle, page.rows, {
        maxAheadMs: options.maxAheadMs,
        cursor: { host: hello.host, db_id: scopedId(dbId, options.rowFilter), next: page.next },
        ...(options.rowFilter ? { rowFilter: options.rowFilter } : {}),
      })
      if (applied.status === 'clock_ahead') {
        remember({ status: 'clock_ahead' })
        return { ...result, status: 'clock_ahead' }
      }
      result.applied += applied.applied
    } catch (error) {
      return { ...result, status: 'error', error: String((error as Error).message ?? error) }
    }
    result.pages += 1
    cursor = page.next
    if (!page.more) break
  }
  remember({ status: 'ok' })
  return result
}

// -- Tombstones ---------------------------------------------------------------

/**
 * Removes tombstones older than the retention that every peer has already
 * pulled (its cursor on our file is at or past the row's `seq`). A peer we
 * have never heard from counts as cursor 0, so nothing is removed until it
 * has pulled. Returns how many rows went.
 */
export function purgeTombstones(
  handle: SyncHandle,
  options: { retentionMs: number; peers: readonly string[] },
): number {
  if (options.peers.length === 0) return 0 // no named peers: nobody to wait for is not "everyone has pulled"
  const floor = Math.min(...options.peers.map((peer) => Number(handle.meta(`served:${peer}`) ?? 0)))
  const before = handle.now() - options.retentionMs
  let removed = 0
  handle.transaction(() => {
    for (const table of handle.tables) {
      if (isMax(table)) continue
      // Built-ins are part of the installed inventory. Their tombstone is the
      // owner's ongoing choice to leave them removed, even after both hubs saw it.
      const disposable = table.name === 'monitors' ? " AND id LIKE 'site:custom-%'" : ''
      const result = handle.db
        .prepare(
          `DELETE FROM ${table.name} WHERE deleted = 1 AND ${clockOf(table)} < ? AND seq <= ?${disposable}`,
        )
        .run(before, floor)
      removed += Number(result.changes)
    }
  })
  return removed
}

// -- Blobs --------------------------------------------------------------------

/** Hashes that live rows point at and `has` says are not on disk here. */
export function missingBlobs(handle: SyncHandle, has: (hash: string) => boolean): string[] {
  const missing = new Set<string>()
  for (const table of handle.tables) {
    if (!table.blob) continue
    const rows = handle.db
      .prepare(
        `SELECT DISTINCT ${table.blob} AS hash FROM ${table.name} WHERE deleted = 0 AND ${table.blob} IS NOT NULL`,
      )
      .all() as { hash: string }[]
    for (const { hash } of rows) if (!has(hash)) missing.add(hash)
  }
  return [...missing].sort()
}
