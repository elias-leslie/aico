// The Projects page's API (docs/plans/projects-page/plan.md & docs/plans/t3-learnings/plan.md):
//
//   GET   /api/projects/overview                      one row per project, sorted
//   GET   /api/projects/:id                           the detail: roadmap, places, problems, agents, settings
//   PATCH /api/projects/:id                           update local registry & synced billing settings (owner-only)
//   PATCH /api/projects/:id/roadmap                   atomic ROADMAP.md quick-edit + --only ROADMAP.md commit
//   GET   /api/projects/:id/timeline?before=&limit=   git history of the project's root, paged
//   GET   /api/projects/:id/plan?path=                a plan document its roadmap links, as text
//   POST  /api/projects/:id/places/:index/power       {action: start | shutdown | restart}
//
// Everything is read from the sources that own it: the registry (projects, where they run),
// ROADMAP.md in the project root, project.identity.json (read-only), web.db project_settings,
// git, Status rows, Tether sessions and Aico asks.

import { execFile } from 'node:child_process'
import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { MAX_PROJECT_NAME } from '@aico/shared/project-name'
import { maskSecrets } from '@aico/shared/secrets'
import { counted, type ShownRow, type StatusStore } from '@aico/status'
import {
  applyRoadmapEdit,
  bootstrapRoadmap,
  MERGE_MODES,
  type MergeMode,
  type Place,
  type Project,
  ProjectError,
  parsePreviewHostnameTemplate,
  parseRuntime,
  type Registry,
  ROADMAP_FILE,
  ROADMAP_SECTIONS,
  type Roadmap,
  type RoadmapEdit,
  RoadmapEditError,
  type RoadmapSection,
  readRoadmap,
  validateRoadmap,
} from '@aico/tasks'
import type { TetherClient } from '@aico/tether-client'
import { readFile } from '@aico/tether-client/files'
import type { Ask } from './asks'
import { DEFAULT_BILLING_IDLE_MIN, DEFAULT_BILLING_ROUND_MIN, type WebStore } from './db'
import { objectBody, optionalInt, optionalString, type Router, requiredString } from './http'
import { translate } from './pane-files'
import { type Places, type PlaceView, POWER_ACTIONS, type PowerAction, runStateOf } from './places'
import { SHELL_MODE } from './sessions'
import { HttpError } from './tether'
import { canAccessProject, type RequestUser, type UserDirectory } from './users'

const exec = promisify(execFile)
const gitEnv: NodeJS.ProcessEnv = {
  ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_'))),
  GIT_TERMINAL_PROMPT: '0',
}

// -- Problems -----------------------------------------------------------------------------

const PROBLEM_KINDS = ['fail', 'warn', 'quiet', 'publish', 'backup'] as const
export type ProblemKind = (typeof PROBLEM_KINDS)[number]
export type Worst = 'failed' | 'late' | 'unknown' | 'warn'

/** Which badge a counted problem row belongs to. */
export function problemKind(row: Pick<ShownRow, 'kind' | 'id' | 'shown'>): ProblemKind {
  if (row.kind === 'backup') return 'backup'
  if (/publish/i.test(row.id)) return 'publish'
  if (row.shown === 'unknown' || row.shown === 'late') return 'quiet'
  // Only Status's own failed state counts as failed; a warning is a warning.
  return row.shown === 'failed' ? 'fail' : 'warn'
}

export interface ProblemGroup {
  kind: ProblemKind
  count: number
  /** The worst state among its rows. */
  worst: Worst
  rows: { name: string; detail: string }[]
}

const SEVERITY: Record<Worst, number> = { failed: 3, late: 2, unknown: 1, warn: 0 }

/** The project's counted problem rows grouped by badge, worst group first. */
export function problemsOf(rows: readonly ShownRow[], project: string): ProblemGroup[] {
  const groups = new Map<ProblemKind, ProblemGroup>()
  for (const row of rows) {
    if (row.project !== project || !counted(row)) continue
    const kind = problemKind(row)
    const worst = row.shown as Worst
    const group = groups.get(kind) ?? { kind, count: 0, worst, rows: [] }
    group.count += 1
    if (SEVERITY[worst] > SEVERITY[group.worst]) group.worst = worst
    group.rows.push({ name: row.what, detail: row.meaning })
    groups.set(kind, group)
  }
  return [...groups.values()].sort(
    (a, b) =>
      SEVERITY[b.worst] - SEVERITY[a.worst] ||
      PROBLEM_KINDS.indexOf(a.kind) - PROBLEM_KINDS.indexOf(b.kind),
  )
}

// -- Sorting ------------------------------------------------------------------------------

export interface OverviewRow {
  id: string
  name: string
  archived: boolean
  top: string | null
  waiting: { askId: string; title: string } | null
  runState: PlaceView['state'] | null
  problems: { kind: ProblemKind; count: number; worst: Worst }[]
  agents: number
  lastActivity: string | null
  billingEnabled: boolean
  mergeMode: MergeMode
}

/** By name, so a project never moves when its state changes. Archived projects follow, by name. */
export function sortOverview(rows: readonly OverviewRow[]): OverviewRow[] {
  const named = (archived: boolean) =>
    rows.filter((row) => row.archived === archived).sort((a, b) => a.name.localeCompare(b.name))
  return [...named(false), ...named(true)]
}

// -- Git ----------------------------------------------------------------------------------

export type Git = (root: string, args: string[]) => Promise<string>

const realGit: Git = async (root, args) =>
  (await exec('git', ['-C', root, ...args], { timeout: 10_000, maxBuffer: 16 << 20, env: gitEnv }))
    .stdout

const SHA = /^[0-9a-f]{7,40}$/
const MAX_SUBJECT = 400

export interface Commit {
  sha: string
  subject: string
  at: string
  release?: string
}
export interface Day {
  date: string
  commits: Commit[]
}

const localDate = (ms: number) => {
  const d = new Date(ms)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

// Git trailers (Co-Authored-By, Signed-off-by ...) are not changes. `%s` folds a message's first
// paragraph into one line, so a trailer written right under the subject (no blank line) comes
// back glued to it, and a message that is only a trailer comes back as the whole subject.
const TRAILER =
  /(?:^|\s)(?:co-authored-by|signed-off-by|reviewed-by|acked-by|tested-by|reported-by|suggested-by|helped-by|generated-by|assisted-by|change-id|cc)\s*:.*$/is

/** The subject without trailing trailer lines; empty when the message was only trailers. */
export function stripTrailers(subject: string): string {
  return subject.replace(TRAILER, '').trim()
}

/** `git log` lines (`sha US unix-seconds US subject`) as commits, newest first. */
export function parseLog(out: string): Commit[] {
  return out
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const [sha, seconds, ...subject] = line.split('\x1f')
      const text = stripTrailers(subject.join('\x1f'))
      const release = /^Release v?(\d+(?:\.\d+)+)/i.exec(text)?.[1]
      return {
        sha: sha as string,
        subject: text.length > MAX_SUBJECT ? `${text.slice(0, MAX_SUBJECT - 1)}…` : text,
        at: new Date(Number(seconds) * 1000).toISOString(),
        ...(release ? { release } : {}),
      }
    })
}

/** Commits grouped by (local) day, in the order given. */
export function groupDays(commits: readonly Commit[]): Day[] {
  const days: Day[] = []
  for (const commit of commits) {
    const date = localDate(Date.parse(commit.at))
    const last = days[days.length - 1]
    if (last?.date === date) last.commits.push(commit)
    else days.push({ date, commits: [commit] })
  }
  return days
}

export async function timeline(
  git: Git,
  root: string,
  before: string | undefined,
  limit: number,
): Promise<{ days: Day[]; end: boolean; available: boolean; next?: string }> {
  const format = '--format=%H%x1f%ct%x1f%s'
  let rev = 'HEAD'
  try {
    if (before) {
      await git(root, ['rev-parse', '--verify', '--quiet', `${before}^{commit}`])
      try {
        await git(root, ['rev-parse', '--verify', '--quiet', `${before}^`])
      } catch {
        return { days: [], end: true, available: true }
      }
      rev = `${before}^`
    }
    const out = await git(root, ['log', '-n', String(limit + 1), format, rev])
    const commits = parseLog(out)
    const page = commits.slice(0, limit)
    return {
      // A commit that was only trailers has no subject and is not shown, but still counts for
      // paging: `next` is where the following page starts even if this page shows nothing.
      days: groupDays(page.filter((commit) => commit.subject)),
      end: commits.length <= limit,
      available: true,
      ...(page.length ? { next: (page[page.length - 1] as Commit).sha } : {}),
    }
  } catch {
    if (before) throw new HttpError(422, 'before must be a commit of this project')
    // No checkout here, not a git repository, or no commits yet: history is unavailable.
    return { days: [], end: true, available: false }
  }
}

// -- Repo-owned identity (read-only) ------------------------------------------------------

interface RepoOwnedIdentity {
  found: boolean
  file: 'project.identity.json'
  id: string | null
  displayName: string | null
  lifecycle: string | null
  repository: {
    owner: string | null
    name: string | null
    httpsUrl: string | null
    sshUrl: string | null
  } | null
  hosts: Record<string, string>
  runtime: {
    backendPort: number | null
    frontendPort: number | null
    healthEndpoint: string | null
    backendDir: string | null
    frontendDir: string | null
  } | null
  services: {
    backend: string | null
    defaultWorkers: string[]
  } | null
}

function asObj(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function strOrNull(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

function intOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) ? value : null
}

/** Reads read-only repo facts from `project.identity.json`. Never throws. */
function readRepoIdentity(root: string | null): RepoOwnedIdentity {
  const empty: RepoOwnedIdentity = {
    found: false,
    file: 'project.identity.json',
    id: null,
    displayName: null,
    lifecycle: null,
    repository: null,
    hosts: {},
    runtime: null,
    services: null,
  }
  if (!root) return empty
  const file = join(root, 'project.identity.json')
  if (!existsSync(file)) return empty
  let parsed: Record<string, unknown> | null = null
  try {
    parsed = asObj(JSON.parse(readFileSync(file, 'utf8')))
  } catch {
    return empty
  }
  if (!parsed) return empty
  const project = asObj(parsed.project)
  const repo = asObj(parsed.repository)
  const rawHosts = asObj(parsed.hosts)
  const hosts: Record<string, string> = {}
  if (rawHosts) {
    for (const [key, val] of Object.entries(rawHosts)) {
      if (typeof val === 'string' && val.trim()) hosts[key] = val.trim()
    }
  }
  const rt = asObj(parsed.runtime)
  const svc = asObj(parsed.services)
  const workers = Array.isArray(svc?.default_workers)
    ? svc.default_workers.filter((w): w is string => typeof w === 'string' && Boolean(w.trim()))
    : []
  return {
    found: true,
    file: 'project.identity.json',
    id: strOrNull(project?.id),
    displayName: strOrNull(project?.display_name),
    lifecycle: strOrNull(project?.lifecycle),
    repository: repo
      ? {
          owner: strOrNull(repo.owner),
          name: strOrNull(repo.name),
          httpsUrl: strOrNull(repo.https_url),
          sshUrl: strOrNull(repo.ssh_url),
        }
      : null,
    hosts,
    runtime: rt
      ? {
          backendPort: intOrNull(rt.backend_port),
          frontendPort: intOrNull(rt.frontend_port),
          healthEndpoint: strOrNull(rt.health_endpoint),
          backendDir: strOrNull(rt.backend_dir),
          frontendDir: strOrNull(rt.frontend_dir),
        }
      : null,
    services: svc
      ? {
          backend: strOrNull(svc.backend),
          defaultWorkers: workers,
        }
      : null,
  }
}

// -- Project settings update contract -----------------------------------------------------

interface ProjectBillingConfig {
  enabled: boolean
  client: string | null
  rates: Record<string, number>
  roundMin: number
  idleMin: number
}

interface ProjectCollaborator {
  email: string
  name: string
  scope: 'all' | 'project'
}

interface ProjectSettingsPatch {
  name?: string
  archived?: boolean
  archivedReason?: string
  previewHostnameTemplate?: string | null
  mergeMode?: MergeMode
  runtime?: Place[]
  billing?: {
    enabled?: boolean
    client?: string | null
    rates?: Record<string, number>
    roundMin?: number
    idleMin?: number
  }
}

const READ_ONLY_SETTING_KEYS = new Set([
  'id',
  'root',
  'root_path',
  'repoOwned',
  'repository',
  'project_identity',
])

const ALLOWED_SETTING_KEYS = new Set([
  'name',
  'archived',
  'archivedReason',
  'previewHostnameTemplate',
  'mergeMode',
  'runtime',
  'billing',
  'billing_enabled',
  'billing_client',
  'billing_rates',
  'billing_round_min',
  'billing_idle_min',
])

const CONTROL_CHARS = /[\p{Cc}\u2028\u2029]/u

function parseBillingRatesInput(raw: unknown): Record<string, number> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw))
    throw new HttpError(422, 'billing.rates must be an object mapping keys to hourly rates')
  const entries = Object.entries(raw as Record<string, unknown>)
  if (entries.length > 50) throw new HttpError(422, 'billing.rates has too many entries')
  const out: Record<string, number> = {}
  for (const [rawKey, val] of entries) {
    const key = rawKey.trim()
    if (!key || key.length > 120 || CONTROL_CHARS.test(key))
      throw new HttpError(422, 'billing.rates keys must be non-empty single-line strings')
    if (typeof val !== 'number' || !Number.isFinite(val) || val < 0 || val > 100_000)
      throw new HttpError(422, `billing.rates.${key} must be a non-negative number`)
    out[key] = Math.round(val * 100) / 100
  }
  return out
}

function parseBillingMinutes(raw: unknown, field: string): number {
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 1 || raw > 240)
    throw new HttpError(422, `${field} must be an integer between 1 and 240`)
  return raw
}

function parseBillingClient(raw: unknown): string | null {
  if (raw === null) return null
  if (typeof raw !== 'string') throw new HttpError(422, 'billing.client must be a string or null')
  const trimmed = raw.trim()
  if (!trimmed) return null
  if (trimmed.length > 120 || CONTROL_CHARS.test(trimmed))
    throw new HttpError(422, 'billing.client must be a single line up to 120 characters')
  return trimmed
}

function parseProjectSettingsPatch(body: Record<string, unknown>): ProjectSettingsPatch {
  for (const key of Object.keys(body)) {
    if (READ_ONLY_SETTING_KEYS.has(key))
      throw new HttpError(422, `${key} is repo-owned and read-only (edit project.identity.json)`)
    if (!ALLOWED_SETTING_KEYS.has(key)) throw new HttpError(422, `Unknown project setting: ${key}`)
  }

  const patch: ProjectSettingsPatch = {}

  if (body.name !== undefined) {
    if (typeof body.name !== 'string') throw new HttpError(422, 'name must be a string')
    const trimmed = body.name.trim()
    if (!trimmed || trimmed.length > MAX_PROJECT_NAME || CONTROL_CHARS.test(trimmed))
      throw new HttpError(422, `name must be on one line (1 to ${MAX_PROJECT_NAME} characters)`)
    patch.name = trimmed
  }

  if (body.archived !== undefined) {
    if (typeof body.archived !== 'boolean') throw new HttpError(422, 'archived must be a boolean')
    patch.archived = body.archived
  }

  if (body.archivedReason !== undefined) {
    if (typeof body.archivedReason !== 'string')
      throw new HttpError(422, 'archivedReason must be a string')
    const trimmed = body.archivedReason.trim()
    if (trimmed.length > 200 || CONTROL_CHARS.test(trimmed))
      throw new HttpError(422, 'archivedReason must be on one line up to 200 characters')
    patch.archivedReason = trimmed
  }

  if (body.previewHostnameTemplate !== undefined) {
    if (body.previewHostnameTemplate !== null && typeof body.previewHostnameTemplate !== 'string')
      throw new HttpError(422, 'previewHostnameTemplate must be a string or null')
    try {
      patch.previewHostnameTemplate = parsePreviewHostnameTemplate(body.previewHostnameTemplate)
    } catch (error) {
      throw new HttpError(422, (error as Error).message)
    }
  }

  if (body.mergeMode !== undefined) {
    if (
      typeof body.mergeMode !== 'string' ||
      !(MERGE_MODES as readonly string[]).includes(body.mergeMode)
    )
      throw new HttpError(422, `mergeMode must be ${MERGE_MODES.join(' or ')}`)
    patch.mergeMode = body.mergeMode as MergeMode
  }

  if (body.runtime !== undefined) {
    try {
      patch.runtime = parseRuntime(body.runtime)
    } catch (error) {
      throw new HttpError(422, (error as Error).message)
    }
  }

  const billing: NonNullable<ProjectSettingsPatch['billing']> = {}
  let hasBilling = false

  if (body.billing !== undefined) {
    const raw = asObj(body.billing)
    if (!raw) throw new HttpError(422, 'billing must be an object')
    for (const key of Object.keys(raw)) {
      if (!['enabled', 'client', 'rates', 'roundMin', 'idleMin'].includes(key))
        throw new HttpError(422, `Unknown billing setting: ${key}`)
    }
    if (raw.enabled !== undefined) {
      if (typeof raw.enabled !== 'boolean')
        throw new HttpError(422, 'billing.enabled must be a boolean')
      billing.enabled = raw.enabled
      hasBilling = true
    }
    if (raw.client !== undefined) {
      billing.client = parseBillingClient(raw.client)
      hasBilling = true
    }
    if (raw.rates !== undefined) {
      billing.rates = parseBillingRatesInput(raw.rates)
      hasBilling = true
    }
    if (raw.roundMin !== undefined) {
      billing.roundMin = parseBillingMinutes(raw.roundMin, 'billing.roundMin')
      hasBilling = true
    }
    if (raw.idleMin !== undefined) {
      billing.idleMin = parseBillingMinutes(raw.idleMin, 'billing.idleMin')
      hasBilling = true
    }
  }

  if (body.billing_enabled !== undefined) {
    if (typeof body.billing_enabled !== 'boolean')
      throw new HttpError(422, 'billing_enabled must be a boolean')
    billing.enabled = body.billing_enabled
    hasBilling = true
  }
  if (body.billing_client !== undefined) {
    billing.client = parseBillingClient(body.billing_client)
    hasBilling = true
  }
  if (body.billing_rates !== undefined) {
    billing.rates = parseBillingRatesInput(body.billing_rates)
    hasBilling = true
  }
  if (body.billing_round_min !== undefined) {
    billing.roundMin = parseBillingMinutes(body.billing_round_min, 'billing_round_min')
    hasBilling = true
  }
  if (body.billing_idle_min !== undefined) {
    billing.idleMin = parseBillingMinutes(body.billing_idle_min, 'billing_idle_min')
    hasBilling = true
  }

  if (hasBilling) patch.billing = billing
  return patch
}

function parseLane(body: Record<string, unknown>, key: string): RoadmapSection {
  const value = requiredString(body, key, { max: 16 }).toLowerCase()
  if (!(ROADMAP_SECTIONS as readonly string[]).includes(value))
    throw new HttpError(422, `${key} must be ${ROADMAP_SECTIONS.join(', ')}`)
  return value as RoadmapSection
}

function parseIndex(body: Record<string, unknown>, key: string): number {
  const value = optionalInt(body, key)
  if (value === undefined || value < 0)
    throw new HttpError(422, `${key} must be a non-negative integer`)
  return value
}

function parseRoadmapEditBody(body: Record<string, unknown>): RoadmapEdit {
  const op = requiredString(body, 'op', { max: 16 })
  const expectedText = optionalString(body, 'expectedText', { max: 1200 })

  switch (op) {
    case 'add': {
      const lane = parseLane(body, 'lane')
      const text = requiredString(body, 'text', { max: 1000 })
      const blocked = optionalString(body, 'blocked', { max: 200 })
      const plan = optionalString(body, 'plan', { max: 260 })
      return {
        op: 'add',
        lane,
        text,
        ...(blocked !== undefined ? { blocked } : {}),
        ...(plan !== undefined ? { plan } : {}),
      }
    }
    case 'move': {
      const from = parseLane(body, 'from')
      const to = parseLane(body, 'to')
      const index = parseIndex(body, 'index')
      const toIndex = optionalInt(body, 'toIndex')
      if (toIndex !== undefined && toIndex < 0)
        throw new HttpError(422, 'toIndex must be a non-negative integer')
      return {
        op: 'move',
        from,
        index,
        to,
        ...(toIndex !== undefined ? { toIndex } : {}),
        ...(expectedText !== undefined ? { expectedText } : {}),
      }
    }
    case 'edit': {
      const lane = parseLane(body, 'lane')
      const index = parseIndex(body, 'index')
      const text = optionalString(body, 'text', { max: 1000 })
      let blocked: string | null | undefined
      if (body.blocked === null) blocked = null
      else if (body.blocked !== undefined) blocked = optionalString(body, 'blocked', { max: 200 })
      let plan: string | null | undefined
      if (body.plan === null) plan = null
      else if (body.plan !== undefined) plan = optionalString(body, 'plan', { max: 260 })
      if (text === undefined && blocked === undefined && plan === undefined)
        throw new HttpError(422, 'edit requires text, blocked, or plan')
      return {
        op: 'edit',
        lane,
        index,
        ...(text !== undefined ? { text } : {}),
        ...(blocked !== undefined ? { blocked } : {}),
        ...(plan !== undefined ? { plan } : {}),
        ...(expectedText !== undefined ? { expectedText } : {}),
      }
    }
    case 'delete': {
      const lane = parseLane(body, 'lane')
      const index = parseIndex(body, 'index')
      return {
        op: 'delete',
        lane,
        index,
        ...(expectedText !== undefined ? { expectedText } : {}),
      }
    }
    default:
      throw new HttpError(422, 'op must be add, move, edit, or delete')
  }
}

// -- The service --------------------------------------------------------------------------

export interface ProjectsDeps {
  registry: Pick<Registry, 'list' | 'get'> &
    Partial<
      Pick<
        Registry,
        | 'rename'
        | 'setRuntime'
        | 'setMergeMode'
        | 'setPreviewHostnameTemplate'
        | 'retire'
        | 'reactivate'
      >
    >
  status: Pick<StatusStore, 'read'>
  tether: Pick<TetherClient, 'listSessions'> & Partial<Pick<TetherClient, 'projects'>>
  asks: { list(): Promise<Ask[]> }
  places: Places
  store?: Pick<WebStore, 'allProjectSettings' | 'getProjectSettings' | 'upsertProjectSettings'>
  users?: () => Pick<UserDirectory, 'enabled' | 'list'>
  hostName?: string
  git?: Git
  activityMs: number
  now?: () => number
}

interface AgentRow {
  sessionId: string
  title: string
  blocked: boolean
}

export class ProjectsService {
  private readonly git: Git
  private readonly now: () => number
  private readonly activity = new Map<string, { at: number; value: Promise<string | null> }>()
  private readonly roadmapLocks = new Map<string, Promise<unknown>>()

  constructor(private readonly deps: ProjectsDeps) {
    this.git = deps.git ?? realGit
    this.now = deps.now ?? Date.now
  }

  private lastActivity(root: string | null): Promise<string | null> {
    if (!root) return Promise.resolve(null)
    const cached = this.activity.get(root)
    if (cached && this.now() - cached.at < this.deps.activityMs) return cached.value
    const value = this.git(root, ['log', '-1', '--format=%ct'])
      .then((out) => (out.trim() ? new Date(Number(out.trim()) * 1000).toISOString() : null))
      .catch(() => null)
    this.activity.set(root, { at: this.now(), value })
    return value
  }

  private async agents(): Promise<Map<string, AgentRow[]>> {
    const byProject = new Map<string, AgentRow[]>()
    let sessions: Awaited<ReturnType<TetherClient['listSessions']>> = []
    try {
      sessions = await this.deps.tether.listSessions()
    } catch {
      return byProject
    }
    for (const s of sessions) {
      if (!s.projectId || s.tool === SHELL_MODE || s.status !== 'running' || s.peer) continue
      const rows = byProject.get(s.projectId) ?? []
      rows.push({
        sessionId: s.id,
        title: s.displayTitle || s.name || s.label,
        blocked: s.state === 'blocked' || (s.asks ?? []).some((ask) => ask.blocking),
      })
      byProject.set(s.projectId, rows)
    }
    return byProject
  }

  /** Open asks per project: through the asking session's project, else the requester's name. */
  private async waiting(
    projects: readonly string[],
  ): Promise<Map<string, { askId: string; title: string }>> {
    const waiting = new Map<string, { askId: string; title: string }>()
    let asks: Ask[] = []
    let sessionProject = new Map<string, string>()
    try {
      asks = (await this.deps.asks.list()).filter((ask) => ask.state === 'open')
      if (asks.length)
        sessionProject = new Map(
          (await this.deps.tether.listSessions())
            .filter((s) => s.projectId)
            .map((s) => [s.id, s.projectId as string]),
        )
    } catch {
      // Without asks or sessions nothing is waiting that we can tie to a project.
    }
    const known = new Set(projects)
    // The blocking ones first, then oldest first: the one the owner should look at.
    asks.sort((a, b) => Number(b.blocking) - Number(a.blocking) || a.createdAt - b.createdAt)
    for (const ask of asks) {
      const id = (ask.session && sessionProject.get(ask.session)) || ask.requester
      if (id && known.has(id) && !waiting.has(id))
        waiting.set(id, { askId: ask.id, title: ask.question })
    }
    return waiting
  }

  private views(project: Project): PlaceView[] {
    return project.runtime.map((place) => this.deps.places.view(place))
  }

  private billingConfig(projectId: string): ProjectBillingConfig {
    const row = this.deps.store?.getProjectSettings(projectId)
    return {
      enabled: row?.billing_enabled ?? false,
      client: row?.billing_client ?? null,
      rates: row?.billing_rates ?? {},
      roundMin: row?.billing_round_min ?? DEFAULT_BILLING_ROUND_MIN,
      idleMin: row?.billing_idle_min ?? DEFAULT_BILLING_IDLE_MIN,
    }
  }

  private isPersonalHub(): boolean {
    const dir = this.deps.users?.()
    if (this.deps.hostName?.trim().toLowerCase() === 'davion-sidarli') return true
    return dir ? !dir.enabled : false
  }

  private collaboratorsOf(projectId: string): {
    multiUser: boolean
    members: ProjectCollaborator[]
  } {
    const dir = this.deps.users?.()
    if (!dir) return { multiUser: false, members: [] }
    const needle = projectId.toLowerCase()
    const members: ProjectCollaborator[] = dir
      .list()
      .filter((u) => {
        if (u.role !== 'collaborator') return false
        const projects = u.permissions?.projects
        if (projects === 'all') return true
        return Array.isArray(projects) && projects.some((p) => p.toLowerCase() === needle)
      })
      .map((u) => ({
        email: u.email,
        name: u.name,
        scope: u.permissions?.projects === 'all' ? 'all' : 'project',
      }))
    return { multiUser: dir.enabled, members }
  }

  async overview(): Promise<OverviewRow[]> {
    const projects = this.deps.registry.list({ all: true })
    const rows = this.deps.status.read().rows
    const settingsByProject = this.deps.store?.allProjectSettings()
    const [agents, waiting] = await Promise.all([
      this.agents(),
      this.waiting(projects.map((p) => p.id)),
    ])
    const result = await Promise.all(
      projects.map(async (project): Promise<OverviewRow> => {
        const roadmap = project.root_path ? readRoadmap(project.root_path) : null
        return {
          id: project.id,
          name: project.name,
          archived: project.retired_at !== null,
          top: roadmap?.now[0]?.text ?? null,
          waiting: waiting.get(project.id) ?? null,
          runState: runStateOf(this.views(project)),
          problems: problemsOf(rows, project.id).map(({ kind, count, worst }) => ({
            kind,
            count,
            worst,
          })),
          agents: agents.get(project.id)?.length ?? 0,
          lastActivity: await this.lastActivity(project.root_path),
          billingEnabled: settingsByProject?.get(project.id)?.billing_enabled ?? false,
          mergeMode: project.merge_mode,
        }
      }),
    )
    return sortOverview(result)
  }

  private project(id: string): Project {
    const project = this.deps.registry.get(id)
    if (!project) throw new HttpError(404, `No project ${id}`)
    return project
  }

  async detail(id: string, user?: RequestUser) {
    const project = this.project(id)
    const isOwner = !user?.multiUser || user.role === 'owner'
    const roadmap = project.root_path ? readRoadmap(project.root_path) : null
    const billing = this.billingConfig(id)
    const [agents, waiting, lastActivity, roadmapEdited] = await Promise.all([
      this.agents(),
      this.waiting([id]),
      this.lastActivity(project.root_path),
      roadmapEditedAt(this.git, project.root_path, roadmap),
    ])
    return {
      id: project.id,
      name: project.name,
      archived: project.retired_at !== null,
      overview: roadmap?.overview ?? readmeIntro(project.root_path),
      now: roadmap?.now ?? [],
      next: roadmap?.next ?? [],
      later: roadmap?.later ?? [],
      roadmap: {
        found: roadmap !== null,
        editedAt: roadmapEdited,
        // Lines that do not follow the format; the items above already carry them as raw.
        problems: roadmap?.problems ?? [],
        other: roadmap?.other ?? [],
      },
      places: this.views(project),
      runState: runStateOf(this.views(project)),
      problems: problemsOf(this.deps.status.read().rows, id),
      agents: agents.get(id) ?? [],
      waiting: waiting.get(id) ?? null,
      lastActivity,
      billingEnabled: billing.enabled,
      billingSummary: {
        client: billing.client,
        roundMin: billing.roundMin,
        idleMin: billing.idleMin,
        defaultRate: typeof billing.rates.default === 'number' ? billing.rates.default : null,
      },
      ...(isOwner
        ? {
            settings: {
              previewHostnameTemplate: project.preview_hostname_template,
              mergeMode: project.merge_mode,
              runtime: project.runtime,
              archivedReason: project.retired_reason,
              billing,
              personalHost: this.isPersonalHub(),
            },
            repoOwned: readRepoIdentity(project.root_path),
            collaborators: this.collaboratorsOf(id),
          }
        : {}),
    }
  }

  async updateSettings(id: string, patch: ProjectSettingsPatch, user?: RequestUser) {
    const current = this.project(id)
    let refreshTether = false
    try {
      if (patch.name !== undefined && patch.name !== current.name) {
        if (!this.deps.registry.rename)
          throw new HttpError(500, 'Project rename is unavailable on this server')
        this.deps.registry.rename(id, patch.name)
        refreshTether = true
      }
      if (patch.previewHostnameTemplate !== undefined) {
        if (!this.deps.registry.setPreviewHostnameTemplate)
          throw new HttpError(500, 'Preview hostname update is unavailable on this server')
        this.deps.registry.setPreviewHostnameTemplate(id, patch.previewHostnameTemplate)
      }
      if (patch.mergeMode !== undefined) {
        if (!this.deps.registry.setMergeMode)
          throw new HttpError(500, 'Merge mode update is unavailable on this server')
        this.deps.registry.setMergeMode(id, patch.mergeMode)
      }
      if (patch.runtime !== undefined) {
        if (!this.deps.registry.setRuntime)
          throw new HttpError(500, 'Places update is unavailable on this server')
        this.deps.registry.setRuntime(id, patch.runtime)
      }
      if (patch.archived !== undefined) {
        const isArchived = current.retired_at !== null
        if (patch.archived && !isArchived) {
          if (!this.deps.registry.retire)
            throw new HttpError(500, 'Project archiving is unavailable on this server')
          this.deps.registry.retire(
            id,
            patch.archivedReason?.trim() || 'Archived from Projects',
            user?.email ?? null,
          )
          refreshTether = true
        } else if (!patch.archived && isArchived) {
          if (!this.deps.registry.reactivate)
            throw new HttpError(500, 'Project unarchiving is unavailable on this server')
          this.deps.registry.reactivate(id, user?.email ?? null, patch.archivedReason ?? null)
          refreshTether = true
        }
      }
    } catch (error) {
      if (error instanceof ProjectError) throw new HttpError(422, error.message)
      throw error
    }

    if (patch.billing) {
      if (!this.deps.store)
        throw new HttpError(500, 'Synced project settings store is unavailable on this server')
      this.deps.store.upsertProjectSettings(id, {
        ...(patch.billing.enabled !== undefined ? { billingEnabled: patch.billing.enabled } : {}),
        ...(patch.billing.client !== undefined ? { billingClient: patch.billing.client } : {}),
        ...(patch.billing.rates !== undefined ? { billingRates: patch.billing.rates } : {}),
        ...(patch.billing.roundMin !== undefined
          ? { billingRoundMin: patch.billing.roundMin }
          : {}),
        ...(patch.billing.idleMin !== undefined ? { billingIdleMin: patch.billing.idleMin } : {}),
      })
    }

    if (refreshTether) {
      await this.deps.tether.projects?.(true).catch(() => undefined)
    }
    return this.detail(id, user)
  }

  private withRoadmapLock<T>(projectId: string, work: () => Promise<T>): Promise<T> {
    const prior = this.roadmapLocks.get(projectId) ?? Promise.resolve()
    const next = prior.catch(() => undefined).then(work)
    this.roadmapLocks.set(projectId, next)
    const cleanup = () => {
      if (this.roadmapLocks.get(projectId) === next) this.roadmapLocks.delete(projectId)
    }
    void next.then(cleanup, cleanup)
    return next
  }

  async editRoadmap(id: string, edit: RoadmapEdit, user?: RequestUser) {
    return this.withRoadmapLock(id, async () => {
      const project = this.project(id)
      if (project.retired_at !== null)
        throw new HttpError(
          409,
          `${project.name} is archived. Unarchive it before editing the roadmap.`,
        )
      const root = project.root_path
      if (!root || !existsSync(root))
        throw new HttpError(409, `${project.name} has no local folder on this machine.`)

      try {
        const inside = (await this.git(root, ['rev-parse', '--is-inside-work-tree'])).trim()
        if (inside !== 'true') throw new Error('not a git worktree')
      } catch {
        throw new HttpError(409, `${project.name} is not a Git repository.`)
      }

      const roadmapStatus = (
        await this.git(root, ['status', '--porcelain=v1', '--', ROADMAP_FILE])
      ).trim()
      if (roadmapStatus) {
        throw new HttpError(
          409,
          'ROADMAP.md has uncommitted local changes. Commit or discard them before quick-editing.',
        )
      }

      let hasHead = true
      try {
        await this.git(root, ['rev-parse', '--verify', '--quiet', 'HEAD'])
      } catch {
        hasHead = false
      }
      if (!hasHead) {
        const staged = (await this.git(root, ['diff', '--cached', '--name-only'])).trim()
        if (staged) {
          throw new HttpError(
            409,
            'Other files are staged before the first commit. Commit or unstage them before editing ROADMAP.md.',
          )
        }
      }

      const roadmapPath = join(root, ROADMAP_FILE)
      const existedBefore = existsSync(roadmapPath)
      let previousSource = ''
      if (existedBefore) {
        previousSource = readFileSync(roadmapPath, 'utf8')
      } else if (edit.op === 'add') {
        previousSource = bootstrapRoadmap(
          project.name,
          readmeIntro(root) ?? `${project.name} project roadmap.`,
        )
      } else {
        throw new HttpError(404, 'ROADMAP.md does not exist in this project.')
      }

      let applied: { content: string; changed: boolean; summary: string }
      try {
        applied = applyRoadmapEdit(previousSource, edit)
      } catch (error) {
        if (error instanceof RoadmapEditError) {
          const status = error.code === 'not_found' ? 404 : error.code === 'conflict' ? 409 : 422
          throw new HttpError(status, error.message)
        }
        throw error
      }

      if (!applied.changed) {
        return {
          changed: false,
          commit: null as string | null,
          detail: await this.detail(id, user),
        }
      }

      const problems = validateRoadmap(applied.content, (relPath) =>
        existsSync(join(root, relPath)),
      )
      if (problems.length > 0) {
        const [first] = problems
        const more = problems.length > 1 ? ` (+${problems.length - 1} more)` : ''
        throw new HttpError(422, `${ROADMAP_FILE}:${first.line}: ${first.message}${more}`)
      }

      writeFileSync(roadmapPath, applied.content, 'utf8')
      let markedIntent = false
      try {
        if (hasHead) {
          if (!existedBefore) {
            await this.git(root, ['add', '-N', '--', ROADMAP_FILE])
            markedIntent = true
          }
          await this.git(root, ['commit', '--only', '-m', applied.summary, '--', ROADMAP_FILE])
        } else {
          await this.git(root, ['add', '--', ROADMAP_FILE])
          markedIntent = true
          await this.git(root, ['commit', '-m', applied.summary, '--', ROADMAP_FILE])
        }
      } catch (error) {
        try {
          if (existedBefore) writeFileSync(roadmapPath, previousSource, 'utf8')
          else unlinkSync(roadmapPath)
        } catch {
          // Best-effort rollback on commit failure.
        }
        if (markedIntent) {
          await this.git(root, ['reset', '--', ROADMAP_FILE]).catch(() => undefined)
        }
        const detail =
          (error as { stderr?: string; message?: string }).stderr?.trim() ||
          (error as Error).message ||
          'git commit failed'
        throw new HttpError(409, `Couldn’t commit ROADMAP.md: ${detail}`)
      }

      const commit =
        (await this.git(root, ['rev-parse', '--short', 'HEAD']).catch(() => '')).trim() || null
      this.activity.delete(root)
      return { changed: true, commit, detail: await this.detail(id, user) }
    })
  }

  async timeline(id: string, before: string | undefined, limit: number) {
    const project = this.project(id)
    if (!project.root_path) return { days: [], end: true, available: false }
    return timeline(this.git, project.root_path, before, limit)
  }

  /**
   * A plan document the project's roadmap links, as text with secrets hidden. Only the paths the
   * roadmap itself advertises, read inside the project's folder; nothing else is readable here.
   */
  async plan(id: string, path: string) {
    const project = this.project(id)
    const roadmap = project.root_path ? readRoadmap(project.root_path) : null
    const wanted = cleanPlanPath(path)
    const linked = new Set(
      roadmap
        ? [...roadmap.now, ...roadmap.next, ...roadmap.later].flatMap((item) =>
            item.plan ? [cleanPlanPath(item.plan)] : [],
          )
        : [],
    )
    if (!project.root_path || !wanted || !linked.has(wanted))
      throw new HttpError(404, 'The roadmap does not link this plan')
    try {
      const file = readFile(project.root_path, wanted)
      return {
        path: wanted,
        name: file.name,
        content: file.is_binary || file.content === null ? null : maskSecrets(file.content),
        truncated: file.truncated,
        binary: file.is_binary,
      }
    } catch (error) {
      throw translate(error)
    }
  }

  async power(id: string, index: number, action: PowerAction): Promise<PlaceView> {
    const project = this.project(id)
    if (project.retired_at !== null) throw new HttpError(409, `${project.name} is archived.`)
    const place = project.runtime[index]
    if (!place) throw new HttpError(404, `${project.name} has no place ${index}`)
    return this.deps.places.power(place, action)
  }
}

/** A roadmap plan path as written ("./docs/x.md" and "docs/x.md" are one); '' when unusable. */
function cleanPlanPath(path: string): string {
  const clean = path.trim().replace(/^(\.\/)+/, '')
  return clean.startsWith('/') || clean.includes('\0') ? '' : clean
}

async function roadmapEditedAt(
  git: Git,
  root: string | null,
  roadmap: Roadmap | null,
): Promise<string | null> {
  if (!root || !roadmap) return null
  try {
    const out = (await git(root, ['log', '-1', '--format=%ct', '--', 'ROADMAP.md'])).trim()
    return out ? new Date(Number(out) * 1000).toISOString() : null
  } catch {
    return null
  }
}

/** The first prose paragraph of README.md, for a project with no roadmap overview. */
export function readmeIntro(root: string | null): string | null {
  if (!root) return null
  const file = join(root, 'README.md')
  if (!existsSync(file)) return null
  let text: string
  try {
    text = readFileSync(file, 'utf8')
  } catch {
    return null
  }
  const paragraphs = text.split(/\n\s*\n/).map((p) => p.trim())
  const prose = paragraphs.find(
    (p) => p && !/^(#|!\[|\[!\[|<|```|\||>|[-*]\s|---)/.test(p) && /[a-z]{3}/i.test(p),
  )
  if (!prose) return null
  const flat = prose.replace(/\s+/g, ' ')
  return flat.length > 600 ? `${flat.slice(0, 599)}…` : flat
}

// -- Routes -------------------------------------------------------------------------------

const DEFAULT_TIMELINE = 40
const MAX_TIMELINE = 100

export function registerProjectRoutes(router: Router, service: ProjectsService): void {
  router.on(
    'GET',
    '/api/projects/overview',
    async (ctx) => (await service.overview()).filter((row) => canAccessProject(ctx.user, row.id)),
    { collaborator: true },
  )
  router.on(
    'GET',
    '/api/projects/:id',
    (ctx) => {
      if (!canAccessProject(ctx.user, ctx.params.id))
        throw new HttpError(403, `Access to project ${ctx.params.id} is not granted`)
      return service.detail(ctx.params.id, ctx.user)
    },
    { collaborator: true },
  )
  router.on(
    'PATCH',
    '/api/projects/:id',
    async (ctx) => {
      const patch = parseProjectSettingsPatch(objectBody(await ctx.body()))
      return service.updateSettings(ctx.params.id, patch, ctx.user)
    },
    { ownerOnly: true },
  )
  router.on(
    'PATCH',
    '/api/projects/:id/roadmap',
    async (ctx) => {
      const edit = parseRoadmapEditBody(objectBody(await ctx.body()))
      return service.editRoadmap(ctx.params.id, edit, ctx.user)
    },
    { ownerOnly: true },
  )
  router.on(
    'GET',
    '/api/projects/:id/timeline',
    (ctx) => {
      if (!canAccessProject(ctx.user, ctx.params.id))
        throw new HttpError(403, `Access to project ${ctx.params.id} is not granted`)
      const before = ctx.query.get('before') || undefined
      if (before !== undefined && !SHA.test(before))
        throw new HttpError(422, 'before must be a commit id')
      const raw = ctx.query.get('limit')
      const limit = raw === null ? DEFAULT_TIMELINE : Number(raw)
      if (!Number.isInteger(limit) || limit < 1 || limit > MAX_TIMELINE)
        throw new HttpError(422, `limit must be 1 to ${MAX_TIMELINE}`)
      return service.timeline(ctx.params.id, before, limit)
    },
    { collaborator: true },
  )
  router.on(
    'GET',
    '/api/projects/:id/plan',
    (ctx) => {
      if (!canAccessProject(ctx.user, ctx.params.id))
        throw new HttpError(403, `Access to project ${ctx.params.id} is not granted`)
      const path = ctx.query.get('path')
      if (!path) throw new HttpError(422, 'path is required')
      return service.plan(ctx.params.id, path)
    },
    { collaborator: true },
  )
  router.on(
    'POST',
    '/api/projects/:id/places/:index/power',
    async (ctx) => {
      const body = objectBody(await ctx.body())
      const action = requiredString(body, 'action', { max: 20 })
      if (!(POWER_ACTIONS as readonly string[]).includes(action))
        throw new HttpError(422, `action must be ${POWER_ACTIONS.join(', ')}`)
      const index = Number(ctx.params.index)
      if (!Number.isInteger(index) || index < 0) throw new HttpError(422, 'index must be a number')
      return service.power(ctx.params.id, index, action as PowerAction)
    },
    { ownerOnly: true },
  )
}
