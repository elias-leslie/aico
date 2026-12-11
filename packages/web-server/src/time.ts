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
import type { Registry } from '@aico/tasks'
import type { TetherClient } from '@aico/tether-client'
import {
  type ActivityEvent,
  type ActivityEventKind,
  type AgentDaySummary,
  type AgentTranscript,
  buildInvoiceSnapshot,
  effectiveMinutes,
  formatHubPrefix,
  type InvoiceClientSnapshot,
  type InvoiceLineItem,
  type InvoicePersonSummary,
  type InvoiceSnapshot,
  type PeerWatermark,
  roundUpMinutes,
  sessionizeActivity,
  summarizeAgentHours,
  type TimeEntryRecord,
  type WorkBlock,
} from '@aico/time'
import {
  type CollabStateSync,
  normalizePersonId,
  type SyncedInvoiceSnapshot,
  type SyncedTimeEntry,
  type SyncedWatermark,
} from './collab-state-sync'
import {
  DEFAULT_BILLING_IDLE_MIN,
  DEFAULT_BILLING_ROUND_MIN,
  type InvoiceRow,
  type ProjectSettings,
  type TimeEntryRow,
  type TimeEntrySource,
  type TimeEntryStatus,
  type WebStore,
} from './db'
import {
  objectBody,
  optionalInt,
  optionalString,
  RAW,
  type Router,
  requiredString,
  sendJson,
} from './http'
import { isTestRun } from './test-runs'
import { HttpError } from './tether'
import { canAccessProject, type RequestUser, type UserDirectory } from './users'

const execFileAsync = promisify(execFile)

const PROJECT_ID_RE = /^[a-z0-9][a-z0-9._-]{0,79}$/
const ENTRY_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/
const INVOICE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/
const DATE_ONLY_RE = /^\d{4}-\d{2}-\d{2}$/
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
  private readonly lastRecorded = new Map<string, number>()
  private readonly throttleMs: number
  private readonly now: () => number

  constructor(private readonly options: TimeActivityRecorderOptions) {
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
      const projectId = input.projectId?.trim().toLowerCase()
      if (!projectId) return false
      const settings = this.options.store.getProjectSettings(projectId)
      if (!settings?.billing_enabled) return false

      const userEmail = this.resolveEmail(input.userEmail)
      const at = input.at ?? this.now()

      if (input.kind === 'ws_input' || input.kind === 'ws_visible') {
        const key = `${projectId}\0${userEmail}\0${input.kind}\0${input.sessionId ?? ''}`
        const prev = this.lastRecorded.get(key)
        if (prev !== undefined && at - prev < this.throttleMs) {
          return false
        }
        this.lastRecorded.set(key, at)
        if (this.lastRecorded.size > 2000) {
          const oldest = this.lastRecorded.keys().next().value
          if (oldest) this.lastRecorded.delete(oldest)
        }
      }

      this.options.store.recordTimeActivity({
        projectId,
        userEmail,
        kind: input.kind,
        at,
        sessionId: input.sessionId ?? null,
        ref: input.ref ?? null,
        metaJson: input.meta ? JSON.stringify(input.meta) : null,
        dedupeByRef: input.kind === 'git_commit',
      })
      return true
    } catch {
      // Activity recording must never disrupt live terminal, chat, ask, or review paths.
      return false
    }
  }
}

export interface TimeRoutesDeps {
  store: WebStore
  registry: Pick<Registry, 'list' | 'get'>
  hostName: string
  tether?: Pick<TetherClient, 'history'>
  users?: () => UserDirectory
  collabStateSync?: Pick<
    CollabStateSync,
    | 'status'
    | 'appendTimeEntry'
    | 'readTimeEntries'
    | 'writeWatermark'
    | 'readWatermarks'
    | 'writeInvoice'
    | 'readInvoices'
  >
  recorder?: TimeActivityRecorder
  git?: TimeGitRunner
  now?: () => number
}

interface TimeEntryView {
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

function personIdForEmail(email: string): string {
  const normalized = email.trim().toLowerCase()
  const local = normalized.split('@')[0]
  return normalizePersonId(local || normalized)
}

function findWatermarkForUser(
  watermarks: Record<string, SyncedWatermark>,
  email: string,
  name?: string | null,
): SyncedWatermark | null {
  const lower = email.trim().toLowerCase()
  const local = lower.split('@')[0] ?? ''
  const candidates = [
    normalizePersonId(lower),
    ...(local ? [normalizePersonId(local)] : []),
    ...(name ? [normalizePersonId(name)] : []),
  ]
  for (const id of candidates) {
    if (watermarks[id]) return watermarks[id]
  }
  for (const wm of Object.values(watermarks)) {
    const pid = wm.person_id.toLowerCase()
    if (pid === lower || (local && pid === local)) return wm
  }
  return null
}

function resolveRateCents(rates: Record<string, number>, userEmail: string): number {
  const email = userEmail.trim().toLowerCase()
  const local = email.split('@')[0] ?? ''
  const lookup = new Map<string, number>()
  for (const [k, v] of Object.entries(rates)) {
    if (typeof v === 'number' && Number.isFinite(v) && v >= 0) {
      lookup.set(k.trim().toLowerCase(), v)
    }
  }
  const dollars = lookup.get(email) ?? lookup.get(local) ?? lookup.get('default') ?? 0
  return Math.round(dollars * 100)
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
    number: row.number,
    hub_id: hubId,
    project_id: row.project_id,
    project_name: projectName,
    client,
    range_start: row.range_start,
    range_end: row.range_end,
    line_items: lineItems,
    by_person: byPerson,
    total_minutes: row.total_minutes,
    subtotal_cents: row.subtotal_cents,
    currency: 'USD',
    issued_by: row.issued_by,
    issued_at: row.issued_at,
    watermarks_checked: {},
  }
}

function parseSyncedInvoice(
  raw: SyncedInvoiceSnapshot,
  projectName: string,
  hubId: string,
): InvoiceSnapshot | null {
  if (raw && typeof raw.number === 'string' && Array.isArray(raw.line_items)) {
    return raw as unknown as InvoiceSnapshot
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
    line_items: lines,
    by_person: Array.isArray(raw.by_person) ? (raw.by_person as InvoicePersonSummary[]) : [],
    total_minutes: totalMinutes,
    subtotal_cents: subtotalCents,
    currency: typeof raw.currency === 'string' ? raw.currency : 'USD',
    issued_by: typeof raw.issued_by === 'string' ? raw.issued_by : 'owner',
    issued_at: raw.issued_at,
    watermarks_checked:
      raw.watermarks_checked && typeof raw.watermarks_checked === 'object'
        ? (raw.watermarks_checked as Record<string, string>)
        : {},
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

export function registerTimeRoutes(router: Router, deps: TimeRoutesDeps): void {
  const now = deps.now ?? Date.now
  const git = deps.git ?? defaultGit

  const isStateSyncConfigured = (): boolean => {
    try {
      return Boolean(deps.collabStateSync?.status().configured)
    } catch {
      return false
    }
  }

  const mirrorEntryToStateRepo = async (
    entry: TimeEntryRow,
    options: { deleted?: boolean } = {},
  ): Promise<void> => {
    if (!deps.collabStateSync || !isStateSyncConfigured()) return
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
      minutes,
      note: entry.note,
      source: entry.source,
      source_ref: entry.source_ref,
      updated_at: entry.updated_at,
      ...(options.deleted ? { deleted: true } : {}),
    }
    await deps.collabStateSync.appendTimeEntry(payload, { personId }).catch(() => {
      // Calm off: local DB entry is already saved.
    })
  }

  const ingestStateRepoEntries = (projectId: string, roundMin: number): void => {
    if (!deps.collabStateSync || !isStateSyncConfigured()) return
    let synced: SyncedTimeEntry[]
    try {
      synced = deps.collabStateSync.readTimeEntries({ projectId })
    } catch {
      return
    }
    // Keep latest record per entry id (append-only JSONL may contain later updates for same id).
    const latestById = new Map<string, SyncedTimeEntry>()
    for (const item of synced) {
      if (item.id && typeof item.id === 'string') {
        latestById.set(item.id, item)
      }
    }
    for (const item of latestById.values()) {
      const record = deps.store.getTimeEntryRecord(item.id)
      const remoteDeleted = item.deleted === true || item.deleted === 1
      const remoteUpdatedMs =
        typeof item.updated_at === 'string' ? Date.parse(item.updated_at) : Number.NaN

      // Tombstoned rows stay deleted locally; never re-insert or resurrect them.
      if (record?.deleted) continue

      if (remoteDeleted) {
        if (record && record.row.status !== 'invoiced' && record.row.invoice_id === null) {
          const localUpdatedMs = Date.parse(record.row.updated_at)
          if (
            !Number.isNaN(remoteUpdatedMs) &&
            (Number.isNaN(localUpdatedMs) || remoteUpdatedMs > localUpdatedMs)
          ) {
            deps.store.deleteTimeEntry(record.row.id)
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
      const status: TimeEntryStatus =
        item.status === 'approved' || item.status === 'invoiced' ? item.status : 'draft'
      const source: TimeEntrySource =
        item.source === 'agent' || item.source === 'manual' ? item.source : 'auto'

      if (!existing) {
        const startedMs = Date.parse(item.started_at)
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
        })
      } else if (existing.status !== 'invoiced' && existing.invoice_id === null) {
        // Apply remote state only when strictly newer than the local row (never revert local edits).
        const localUpdatedMs = Date.parse(existing.updated_at)
        if (
          !Number.isNaN(remoteUpdatedMs) &&
          (Number.isNaN(localUpdatedMs) || remoteUpdatedMs > localUpdatedMs)
        ) {
          deps.store.updateTimeEntry(existing.id, {
            status: status === 'approved' ? 'approved' : 'draft',
            adjustmentMin,
            billable: item.billable !== false,
            note: typeof item.note === 'string' ? item.note : existing.note,
          })
        }
      }
    }
  }

  const scanProjectCommits = async (
    projectId: string,
    rootPath: string | null | undefined,
    fromIso: string,
    toIso: string,
  ): Promise<void> => {
    if (!rootPath || !existsSync(rootPath)) return
    let out = ''
    try {
      out = await git(rootPath, [
        'log',
        `--since=${fromIso}`,
        `--until=${toIso}`,
        '--format=%H%x1f%ae%x1f%at',
        '-n',
        '200',
      ])
    } catch {
      return
    }
    for (const line of out.split('\n')) {
      const trimmed = line.trim()
      if (!trimmed) continue
      const [sha, authorEmail, epochSec] = trimmed.split('\x1f')
      const sec = Number(epochSec)
      if (!sha || !authorEmail || !Number.isFinite(sec)) continue
      deps.store.recordTimeActivity({
        projectId,
        userEmail: authorEmail.trim().toLowerCase(),
        kind: 'git_commit',
        at: Math.trunc(sec * 1000),
        ref: sha.trim(),
        dedupeByRef: true,
      })
    }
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
        const wm = findWatermarkForUser(watermarks, email, u.name)
        byEmail.set(email, {
          email,
          name: u.name,
          role: u.role,
          watermark: wm?.synced_at ?? null,
        })
      }
    }
    if (!byEmail.has(currentUser.email)) {
      const wm = findWatermarkForUser(watermarks, currentUser.email, currentUser.name)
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
        const wm = findWatermarkForUser(watermarks, email, entry.user_name)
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
  ): Map<string, WorkBlock> => {
    const idleMin = settings.billing_idle_min || DEFAULT_BILLING_IDLE_MIN
    const roundMin = settings.billing_round_min || DEFAULT_BILLING_ROUND_MIN
    // Widen query slightly on either side by idleMin so boundary events merge cleanly.
    const padMs = idleMin * 60_000
    const rawRows = deps.store.listTimeActivity({
      projectId,
      fromMs: fromMs - padMs,
      toMs: toMs + padMs,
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
    const blocks = sessionizeActivity(events, { idleMin, roundMin })
    const byRef = new Map<string, WorkBlock>()
    for (const block of blocks) {
      byRef.set(block.key, block)
      deps.store.upsertAutoTimeEntry({
        projectId: block.project_id,
        userEmail: block.user_email,
        userName: usersByEmail.get(block.user_email) ?? block.user_email,
        startedAt: block.started_at,
        endedAt: block.ended_at,
        rawMinutes: block.raw_minutes,
        billableMinutes: block.billable_minutes,
        sourceRef: block.key,
      })
    }
    return byRef
  }

  const formatEntry = (
    entry: TimeEntryRow,
    rates: Record<string, number>,
    blocksByRef: ReadonlyMap<string, WorkBlock>,
  ): TimeEntryView => {
    const mins = effectiveMinutes(entry)
    const rateCents = resolveRateCents(rates, entry.user_email)
    const amountCents = entry.billable ? Math.round((mins / 60) * rateCents) : 0
    const sources = entry.source_ref ? (blocksByRef.get(entry.source_ref)?.sources ?? []) : []
    return {
      ...entry,
      effective_minutes: mins,
      sources,
      rate_cents: rateCents,
      amount_cents: amountCents,
    }
  }

  const readAgentHoursForProject = async (
    projectId: string,
    fromMs: number,
    toMs: number,
    humanEntries: readonly TimeEntryRow[],
    roundMin: number,
    defaultEmail: string,
  ): Promise<AgentDaySummary[]> => {
    if (!deps.tether) return []
    try {
      const page = await deps.tether.history({ project: projectId, limit: 150 })
      const owners = deps.store.sessionOwners()
      const transcripts: AgentTranscript[] = []
      for (const item of page.items) {
        if (isTestRun(item)) continue
        if (typeof item.startedAt !== 'number' || typeof item.endedAt !== 'number') continue
        if (item.endedAt < fromMs || item.startedAt > toMs) continue
        const sessionOwner = owners.get(item.id)
        transcripts.push({
          id: item.id,
          project_id: projectId,
          user_email: sessionOwner?.email?.toLowerCase() ?? defaultEmail,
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
      return summarizeAgentHours(transcripts, { humanBlocks, roundMin })
    } catch {
      return []
    }
  }

  const gatherInvoiceWatermarks = (
    projectId: string,
    issuerEmail: string,
    selectedPeople: readonly string[] | null,
    entries: readonly TimeEntryRow[],
  ): PeerWatermark[] => {
    const synced = deps.collabStateSync ? deps.collabStateSync.readWatermarks() : {}
    const usersDir = deps.users?.()
    const requiredByEmail = new Map<string, { email: string; name: string | null }>()

    if (usersDir) {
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

    const peers: PeerWatermark[] = []
    for (const { email, name } of requiredByEmail.values()) {
      const wm = findWatermarkForUser(synced, email, name)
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
        sessionizeProjectRange(projectId, settings, dayStartMs, dayEndMs, usersByEmail)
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
            user_email: entry.user_email,
            user_name: entry.user_name || usersByEmail.get(entry.user_email) || entry.user_email,
            started_at: entry.started_at,
            ended_at: entry.ended_at,
            effective_minutes: mins,
            status: entry.status,
            source: entry.source,
            note: entry.note,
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

  /** Project Time tab view: week entries, unattended agent hours, people, and watermarks. */
  router.on(
    'GET',
    '/api/time/projects/:projectId',
    async (ctx) => {
      const project = requireBillingProject(ctx.user, ctx.params.projectId)
      const collab = isCollaborator(ctx.user)
      const me = currentUserIdentity(ctx.user, deps.users?.())
      const { fromIso, toIso, fromMs, toMs } = normalizeDateRange(
        ctx.query.get('from'),
        ctx.query.get('to'),
        now(),
      )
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
        await scanProjectCommits(project.id, project.rootPath, fromIso, toIso)
        blocksByRef = sessionizeProjectRange(
          project.id,
          project.settings,
          fromMs,
          toMs,
          usersByEmail,
        )
        ingestStateRepoEntries(project.id, roundMin)
      }

      const requestedPerson = ctx.query.get('person')?.trim().toLowerCase() || null
      const effectivePerson = collab ? me.email : requestedPerson

      const allInRange = deps.store.listTimeEntries({
        projectId: project.id,
        from: fromIso,
        to: toIso,
      })
      const visibleEntries = effectivePerson
        ? allInRange.filter((e) => e.user_email.toLowerCase() === effectivePerson)
        : allInRange

      const visibleRates: Record<string, number> = collab
        ? {
            ...(project.settings.billing_rates[me.email] !== undefined
              ? { [me.email]: project.settings.billing_rates[me.email] }
              : {}),
            ...(project.settings.billing_rates.default !== undefined
              ? { default: project.settings.billing_rates.default }
              : {}),
          }
        : project.settings.billing_rates

      const formattedEntries = visibleEntries.map((entry) =>
        formatEntry(entry, project.settings.billing_rates, blocksByRef),
      )

      const rawAgentHours = await readAgentHoursForProject(
        project.id,
        fromMs,
        toMs,
        allInRange,
        roundMin,
        me.email,
      )
      const filteredAgentHours = effectivePerson
        ? rawAgentHours.filter((a) => a.user_email.toLowerCase() === effectivePerson)
        : rawAgentHours
      const agentHours = filteredAgentHours.map((summary) => {
        const ref = `agent:${summary.day}`
        const existing = allInRange.find(
          (e) =>
            e.source === 'agent' &&
            e.user_email.toLowerCase() === summary.user_email.toLowerCase() &&
            e.source_ref === ref,
        )
        return {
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
      for (const entry of formattedEntries) {
        if (!entry.billable) continue
        billableMinutes += entry.effective_minutes
        billableCents += entry.amount_cents
        if (entry.status === 'draft') draftMinutes += entry.effective_minutes
        else if (entry.status === 'approved') approvedMinutes += entry.effective_minutes
        else if (entry.status === 'invoiced') invoicedMinutes += entry.effective_minutes
      }
      const unattendedAgentMinutes = agentHours
        .filter((a) => !a.included)
        .reduce((sum, a) => sum + a.unattended_minutes, 0)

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

      return {
        project_id: project.id,
        project_name: project.name,
        billing: {
          enabled: true,
          client: project.settings.billing_client,
          rates: visibleRates,
          round_min: roundMin,
          idle_min: idleMin,
        },
        range: { from: fromIso, to: toIso },
        is_owner: !collab,
        current_user: me,
        people,
        entries: formattedEntries,
        agent_hours: agentHours,
        totals: {
          billable_minutes: billableMinutes,
          draft_minutes: draftMinutes,
          approved_minutes: approvedMinutes,
          invoiced_minutes: invoicedMinutes,
          unattended_agent_minutes: unattendedAgentMinutes,
          billable_cents: billableCents,
        },
        watermarks: watermarksOut,
      }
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
      const statusRaw = optionalString(body, 'status') ?? 'draft'
      if (statusRaw !== 'draft' && statusRaw !== 'approved') {
        throw new HttpError(422, "status must be 'draft' or 'approved'")
      }

      const startedAtRaw = requiredString(body, 'started_at', { max: 64 })
      const startedMs = Date.parse(startedAtRaw)
      if (Number.isNaN(startedMs))
        throw new HttpError(422, 'started_at must be a valid ISO timestamp')

      const roundMin = project.settings.billing_round_min || DEFAULT_BILLING_ROUND_MIN
      const rawMinutesOpt = optionalInt(body, 'raw_minutes')
      const endedAtRaw = optionalString(body, 'ended_at', { max: 64 })
      let endedMs: number
      let rawMinutes: number
      if (rawMinutesOpt !== undefined) {
        if (rawMinutesOpt < 1 || rawMinutesOpt > 24 * 60) {
          throw new HttpError(422, 'raw_minutes must be between 1 and 1440')
        }
        rawMinutes = rawMinutesOpt
        endedMs =
          endedAtRaw && !Number.isNaN(Date.parse(endedAtRaw))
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
      const sourceRef = optionalString(body, 'source_ref', { max: 200 }) ?? null

      // Prevent duplicate inclusion of the same agent day summary.
      if (sourceRaw === 'agent' && sourceRef) {
        const dup = deps.store.findTimeEntryBySourceRef(project.id, userEmail, sourceRef)
        if (dup) {
          return formatEntry(dup, project.settings.billing_rates, new Map())
        }
      }

      const created = deps.store.createTimeEntry({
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
        note,
      })

      await mirrorEntryToStateRepo(created)
      return formatEntry(created, project.settings.billing_rates, new Map())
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
      const existing = deps.store.getTimeEntry(entryId)
      if (!existing) throw new HttpError(404, 'Time entry not found')

      const project = requireBillingProject(ctx.user, existing.project_id)
      const collab = isCollaborator(ctx.user)
      const me = currentUserIdentity(ctx.user, deps.users?.())
      if (collab && existing.user_email.toLowerCase() !== me.email) {
        throw new HttpError(403, 'Collaborators can only edit their own time entries')
      }
      if (existing.status === 'invoiced' || existing.invoice_id !== null) {
        throw new HttpError(409, 'Invoiced time entries cannot be modified')
      }

      const body = objectBody(await ctx.body())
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

      const updated = deps.store.updateTimeEntry(existing.id, patch)
      if (!updated) throw new HttpError(404, 'Time entry not found')
      await mirrorEntryToStateRepo(updated)
      return formatEntry(updated, project.settings.billing_rates, new Map())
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

      requireBillingProject(ctx.user, existing.project_id)
      const collab = isCollaborator(ctx.user)
      const me = currentUserIdentity(ctx.user, deps.users?.())
      if (collab && existing.user_email.toLowerCase() !== me.email) {
        throw new HttpError(403, 'Collaborators can only delete their own time entries')
      }
      if (existing.status === 'invoiced' || existing.invoice_id !== null) {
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
      if (Number.isNaN(Date.parse(syncedAt))) {
        throw new HttpError(422, 'synced_at must be a valid ISO timestamp')
      }
      if (!deps.collabStateSync || !isStateSyncConfigured()) {
        return { configured: false, person_id: personIdForEmail(me.email), synced_at: syncedAt }
      }
      const wm = await deps.collabStateSync.writeWatermark(personIdForEmail(me.email), syncedAt)
      return { configured: true, ...wm }
    },
    { collaborator: true },
  )

  // -- Owner-only invoicing routes --------------------------------------------

  /** List issued immutable invoices for a project. */
  router.on(
    'GET',
    '/api/time/projects/:projectId/invoices',
    (ctx) => {
      const project = requireBillingProject(ctx.user, ctx.params.projectId)
      const byId = new Map<string, InvoiceSnapshot>()
      for (const row of deps.store.listInvoices(project.id)) {
        byId.set(row.id, parseInvoiceRow(row, project.name, deps.hostName))
      }
      if (deps.collabStateSync && isStateSyncConfigured()) {
        for (const remote of deps.collabStateSync.readInvoices(project.id)) {
          if (byId.has(remote.id)) continue
          const parsed = parseSyncedInvoice(remote, project.name, deps.hostName)
          if (parsed) byId.set(parsed.id, parsed)
        }
      }
      const invoices = [...byId.values()].sort((a, b) => b.issued_at.localeCompare(a.issued_at))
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
      if (deps.collabStateSync && isStateSyncConfigured()) {
        const remote = deps.collabStateSync.readInvoices().find((inv) => inv.id === invoiceId)
        if (remote) {
          const name = deps.registry.get(remote.project_id)?.name ?? remote.project_id
          const parsed = parseSyncedInvoice(remote, name, deps.hostName)
          if (parsed) return { invoice: parsed }
        }
      }
      throw new HttpError(404, 'Invoice not found')
    },
    { ownerOnly: true },
  )

  const prepareInvoiceInput = (
    project: { id: string; name: string; settings: ProjectSettings },
    body: Record<string, unknown>,
    user: RequestUser | undefined,
  ) => {
    const rangeStart = requiredString(body, 'range_start', { max: 64 })
    const rangeEnd = requiredString(body, 'range_end', { max: 64 })
    const includeDrafts = body.include_drafts === true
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

    const roundMin = project.settings.billing_round_min || DEFAULT_BILLING_ROUND_MIN
    ingestStateRepoEntries(project.id, roundMin)

    const { fromIso, toIso } = normalizeDateRange(rangeStart, rangeEnd, now())
    let candidates = deps.store.listTimeEntries({
      projectId: project.id,
      from: fromIso,
      to: toIso,
    })
    if (explicitIds) {
      candidates = candidates.filter((e) => explicitIds.has(e.id))
    } else {
      candidates = candidates.filter((e) => e.status !== 'invoiced' && e.invoice_id === null)
      if (!includeDrafts) {
        candidates = candidates.filter((e) => e.status === 'approved')
      }
    }
    if (selectedPeople !== null) {
      candidates = candidates.filter((e) => selectedPeople.includes(e.user_email.toLowerCase()))
    }

    const me = currentUserIdentity(user, deps.users?.())
    const watermarks = gatherInvoiceWatermarks(project.id, me.email, selectedPeople, candidates)
    const hubPrefix = formatHubPrefix(deps.hostName)
    const year = new Date(Date.parse(toIso)).getUTCFullYear()
    const seq = deps.store.nextInvoiceSequence(hubPrefix, year)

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

    const result = buildInvoiceSnapshot({
      hubId: deps.hostName,
      seq,
      project: { id: project.id, name: project.name },
      client,
      range: { start: rangeStart, end: rangeEnd },
      entries: candidates.map(toTimeEntryRecord),
      rates: project.settings.billing_rates,
      watermarks,
      issuerEmail: me.email,
      issuedBy: me.name,
      now: now(),
    })

    return { result, hubPrefix, year, seq }
  }

  /** Dry-run invoice preview & peer watermark validation (persists nothing). */
  router.on(
    'POST',
    '/api/time/projects/:projectId/invoices/preview',
    async (ctx) => {
      const project = requireBillingProject(ctx.user, ctx.params.projectId)
      const body = objectBody(await ctx.body())
      const { result } = prepareInvoiceInput(project, body, ctx.user)
      if (!result.ok) {
        return result
      }
      return { ok: true, invoice: result.invoice }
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
      const { result, hubPrefix, year, seq } = prepareInvoiceInput(project, body, ctx.user)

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
        if (result.error === 'no_billable_entries') {
          sendJson(ctx.res, 422, {
            error: 'no_billable_entries',
            detail: 'No billable time entries match this billing period',
          })
          return RAW
        }
        sendJson(ctx.res, 422, { error: result.error, detail: result.detail })
        return RAW
      }

      const { invoice, line_items_json, client_json } = result
      const entryIds = invoice.line_items.map((item) => item.entry_id)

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
            subtotalCents: invoice.subtotal_cents,
            totalMinutes: invoice.total_minutes,
            issuedBy: invoice.issued_by,
            issuedAt: invoice.issued_at,
            hubPrefix,
            year,
            seq,
          },
          entryIds,
        )
      } catch (error) {
        throw new HttpError(409, (error as Error).message)
      }

      // Mirror frozen invoice snapshot to Option 2 `aico-collab-state` when configured.
      if (deps.collabStateSync && isStateSyncConfigured()) {
        await deps.collabStateSync
          .writeInvoice(invoice.project_id, invoice.id, {
            ...invoice,
            invoice_number: invoice.number,
            period_start: invoice.range_start,
            period_end: invoice.range_end,
            lines: [...invoice.line_items],
          })
          .catch(() => {
            // Calm off: local immutable invoice row is already committed.
          })
      }

      return { invoice }
    },
    { ownerOnly: true },
  )
}
