// Option 2 Private `aico-collab-state` GitHub Syncer.
//
// Syncs strictly with ONE configured private collaboration state repository
// (never touches project repos or `main`, never requires an always-on hub,
// never modifies agent `git push` guards, and never writes plaintext `.env`
// files or secrets into git).
//
// Layout inside the state repository:
//   reviews/<project>/<sha>/<person>.json   review markers & notes (out of client repos)
//   people/<person>/time/YYYY-MM.jsonl      append-only per-person time entries
//   people/<person>/expenses/YYYY-MM.jsonl  append-only per-person project expenses
//   watermarks/<person>.json                per-person sync timestamp (for billing period close)
//   invoices/<project>/<id>.json            frozen snapshot invoices (immutable once written)
//   mockups/<project>/<name>.{html,svg,png} shared mockups (PNGs size-capped, latest-only)
//   secrets/<project>.env.age               age-encrypted shared dev `.env` (zero plaintext in git)
//
// Status invariant ([G:bfa865f3]):
//   Offline peers, unconfigured state, or Git sync lag report calmly as
//   `unconfigured` / `off` / `stale` — never `failed` or `late`, and never
//   trigger phone alerts.

import { execFile, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  type Dirent,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, extname, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { LoginStore, loginMachine } from '@aico/fleet/logins'
import type { ChangeReviewRow, ChangeReviewStatus, WebStore } from './db'

const execFileAsync = promisify(execFile)

const PROJECT_ID_RE = /^[a-z0-9][a-z0-9._-]{0,79}$/
const PERSON_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/
const SHA_RE = /^[0-9a-f]{7,40}$/i
const MONTH_RE = /^\d{4}-(?:0[1-9]|1[0-2])$/
const INVOICE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/
const BRANCH_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,119}$/
const LOGIN_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,79}$/i
const MOCKUP_FILE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,119}\.(?:html|htm|svg|png)$/i
const AGE_RECIPIENT_RE = /^age1[0-9a-z]{20,120}$/

export const PROJECT_RECORD_BRANCH = 'refs/heads/aico-records-v1'
export const DEFAULT_STATE_BRANCH = 'main'
export const DEFAULT_PAT_LOGIN_NAME = 'aico-collab-state-pat'
export const DEFAULT_AGE_KEY_LOGIN_NAME = 'aico-collab-age-key'
export const DEFAULT_SYNC_INTERVAL_SECONDS = 120
const DEFAULT_MAX_MOCKUP_PNG_BYTES = 2 * 1024 * 1024

export type CollabStateSyncState = 'unconfigured' | 'synced' | 'off' | 'stale'

interface CollabStateSyncConfig {
  repoUrl: string | null
  branch: string
  patLoginName: string
  ageKeyLoginName: string
  personId: string
  intervalSeconds: number
  maxMockupPngBytes: number
  ageRecipients: string[]
}

export interface CollabStateSyncConfigPatch {
  repoUrl?: string | null
  branch?: string
  patLoginName?: string
  ageKeyLoginName?: string
  personId?: string
  intervalSeconds?: number
  maxMockupPngBytes?: number
  ageRecipients?: string[]
}

export interface CollabStateSyncStatus {
  state: CollabStateSyncState
  configured: boolean
  repoUrl: string | null
  branch: string
  personId: string
  patLoginName: string
  patConfigured: boolean
  ageKeyLoginName: string
  ageKeyConfigured: boolean
  ageRecipientsCount: number
  intervalSeconds: number
  lastSyncAt: string | null
  lastPullAt: string | null
  lastPushAt: string | null
  pendingPush: boolean
  detail: string
  watermarks: Record<string, string>
}

export interface SyncedReviewRecord {
  schema_version: 1
  project_id: string
  sha: string
  change_key: string
  person_id: string
  status: ChangeReviewStatus
  note: string
  updated_by_email: string | null
  updated_by_name: string | null
  updated_at: string
}

export interface SyncedTimeEntry {
  id: string
  project_id: string
  person_id?: string
  user_email?: string
  user_name?: string
  /** YYYY-MM-DD or ISO timestamp (used to bucket into YYYY-MM.jsonl). */
  started_at: string
  ended_at?: string | null
  minutes: number
  status?: string
  invoice_id?: string | null
  note?: string
  source?: string
  updated_at?: string
  deleted?: boolean | number
  unattended_agent_minutes?: number
  included_agent_minutes?: number
  [key: string]: unknown
}

export interface SyncedProjectExpense {
  id: string
  project_id: string
  person_id?: string
  user_email?: string
  user_name?: string
  /** YYYY-MM-DD calendar date (used to bucket into YYYY-MM.jsonl). */
  incurred_on: string
  description: string
  category?: string | null
  amount_cents: number
  billable?: boolean
  status?: string
  note?: string
  invoice_id?: string | null
  recurring_template_id?: string | null
  updated_at?: string
  deleted?: boolean | number
  [key: string]: unknown
}

export interface SyncedWatermark {
  schema_version: 1
  person_id: string
  email?: string | null
  host: string
  synced_at: string
}

export interface SyncedInvoiceSnapshot {
  schema_version?: number
  id: string
  project_id: string
  invoice_number?: string
  issued_at: string
  period_start?: string
  period_end?: string
  lines?: unknown[]
  [key: string]: unknown
}

export interface SyncedMockupAsset {
  project_id: string
  filename: string
  relative_path: string
  ext: '.html' | '.htm' | '.svg' | '.png'
  bytes: number
  updated_at: string
}

export interface CollabStateSecretProvider {
  hasSecret(name: string): boolean
  readSecret(name: string): string | null
}

export interface CollabStateSyncOptions {
  dataDir: string
  hostName: string
  configPath?: string
  repoDir?: string
  store?: WebStore
  secrets?: CollabStateSecretProvider
  env?: NodeJS.ProcessEnv
  gitBin?: string
  ageBin?: string
  /** Never let the old billing exporter target a team project repository. */
  reservedRepo?: (url: string) => boolean
  /** Allow local filesystem / file:// bare repos (used for local integration tests). */
  allowLocalRepo?: boolean
  now?: () => number
}

function defaultConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  if (env.AICO_COLLAB_STATE_CONFIG?.trim()) return resolve(env.AICO_COLLAB_STATE_CONFIG.trim())
  const base = env.XDG_CONFIG_HOME?.trim() || join(env.HOME || homedir(), '.config')
  return join(base, 'aico', 'collab-state-sync.json')
}

const APPROVED_GITHUB_ORIGIN = 'https://github.com/'
const GITHUB_REPO_SEGMENT_RE = /^[A-Za-z0-9._-]+$/

export function normalizePersonId(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/^collab-/, '')
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 63)
  return cleaned && PERSON_ID_RE.test(cleaned) ? cleaned : 'hub'
}

/**
 * Derive a deterministic, collision-free `person_id` / watermark key from a full
 * normalized email address so users sharing an email local-part never collide.
 */
export function personIdForEmail(email: string): string {
  const normalized = email.trim().toLowerCase()
  if (!normalized) return 'hub'
  const hash = createHash('sha256').update(normalized).digest('hex').slice(0, 16)
  const slug = normalized
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 44)
  const candidate = slug ? `${slug}-${hash}` : `user-${hash}`
  return PERSON_ID_RE.test(candidate) ? candidate : `user-${hash}`
}

function checkoutDirSlug(repoUrl: string | null, branch: string): string {
  const normalizedUrl = repoUrl?.trim() || 'local'
  const normalizedBranch = branch.trim() || DEFAULT_STATE_BRANCH
  const digest = createHash('sha256')
    .update(`${normalizedUrl}\0${normalizedBranch}`)
    .digest('hex')
    .slice(0, 24)
  return `repo-${digest}`
}

function isApprovedGithubHttps(url: string | null): boolean {
  if (!url || !/^https:\/\//i.test(url)) return false
  try {
    const parsed = new URL(url)
    return (
      parsed.protocol === 'https:' && parsed.hostname.toLowerCase() === 'github.com' && !parsed.port
    )
  } catch {
    return false
  }
}

export function validateStateRepoUrl(
  raw: string | null | undefined,
  options: { allowLocalRepo?: boolean } = {},
): string | null {
  if (raw === null || raw === undefined) return null
  const trimmed = raw.trim()
  if (!trimmed) return null
  if (trimmed.startsWith('-')) {
    throw new Error('State repository URL cannot start with "-"')
  }
  if (/^https:\/\//i.test(trimmed)) {
    let parsed: URL
    try {
      parsed = new URL(trimmed)
    } catch {
      throw new Error('State repository URL must be a valid https://github.com/ URL')
    }
    if (parsed.protocol !== 'https:') {
      throw new Error('State repository URL must use https://')
    }
    if (parsed.username || parsed.password) {
      throw new Error(
        'Do not embed credentials in the state repository URL; store the PAT in Aico Logins instead',
      )
    }
    if (parsed.hostname.toLowerCase() !== 'github.com' || parsed.port) {
      throw new Error('State repository URL must use the approved https://github.com origin')
    }
    if (parsed.search || parsed.hash) {
      throw new Error('State repository URL cannot contain query parameters or fragments')
    }
    const cleanPath = parsed.pathname.replace(/^\/+|\/+$/g, '')
    const segments = cleanPath.split('/').filter(Boolean)
    if (
      segments.length !== 2 ||
      segments.some((seg) => seg === '.' || seg === '..' || !GITHUB_REPO_SEGMENT_RE.test(seg))
    ) {
      throw new Error(
        'State repository URL must include owner and repository path (https://github.com/<owner>/<repo>)',
      )
    }
    return `https://github.com/${segments[0]}/${segments[1]}`
  }
  if (options.allowLocalRepo) {
    if (trimmed.startsWith('file://')) return trimmed
    if (trimmed.startsWith('/')) return resolve(trimmed)
  }
  throw new Error(
    'State repository URL must be an https://github.com/<owner>/<repo> repository URL without embedded credentials',
  )
}

export function defaultSecretsProvider(env: NodeJS.ProcessEnv): CollabStateSecretProvider {
  const caller = { owner: true, role: 'owner', machine: loginMachine() }
  return {
    hasSecret(name: string): boolean {
      try {
        const logins = new LoginStore(env)
        return logins.list(caller).some((entry) => entry.name === name)
      } catch {
        return false
      }
    },
    readSecret(name: string): string | null {
      try {
        const logins = new LoginStore(env)
        const buf = logins.value(name, caller)
        const text = buf.toString('utf8').trim()
        return text || null
      } catch {
        return null
      }
    },
  }
}

function writeJsonAtomic(path: string, value: unknown, mode = 0o600): void {
  mkdirSync(dirname(path), { recursive: true })
  const tmp = `${path}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode })
  renameSync(tmp, path)
}

function writeBufferAtomic(path: string, data: Buffer | string, mode = 0o644): void {
  mkdirSync(dirname(path), { recursive: true })
  const tmp = `${path}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  writeFileSync(tmp, data, { mode })
  renameSync(tmp, path)
}

function sanitizeGitError(error: unknown): string {
  const err = error as { stderr?: string | Buffer; message?: string }
  const stderr =
    typeof err?.stderr === 'string'
      ? err.stderr
      : Buffer.isBuffer(err?.stderr)
        ? err.stderr.toString('utf8')
        : ''
  const raw = (stderr || err?.message || 'git sync unavailable')
    .replace(/AUTHORIZATION:[^\n\r]*/gi, 'AUTHORIZATION: [redacted]')
    .replace(/x-access-token:[^@\s]+/gi, 'x-access-token:[redacted]')
    .replace(/gh[pousr]_[A-Za-z0-9_]+/g, '[redacted-token]')
    .trim()
  const first =
    raw
      .split('\n')
      .map((line) => line.trim())
      .find(Boolean) ?? 'git sync unavailable'
  return first.slice(0, 200)
}

function isRemoteHttps(url: string | null): boolean {
  return Boolean(url && /^https:\/\//i.test(url))
}

interface RevisionComparable {
  status?: string
  invoice_id?: string | null
  updated_at?: string
  deleted?: boolean | number
}

function isInvoicedRevision(item: RevisionComparable): boolean {
  return (
    item.status === 'invoiced' ||
    (typeof item.invoice_id === 'string' && item.invoice_id.trim().length > 0)
  )
}

function isDeletedRevision(item: RevisionComparable): boolean {
  return item.deleted === true || item.deleted === 1
}

function revisionTimestampMs(item: RevisionComparable): number {
  if (typeof item.updated_at !== 'string') return Number.NEGATIVE_INFINITY
  const parsed = Date.parse(item.updated_at)
  return Number.isNaN(parsed) ? Number.NEGATIVE_INFINITY : parsed
}

/**
 * Determine whether `candidate` supersedes `current` for the same logical record ID.
 * - Immutable `invoiced` locks always beat non-invoiced revisions (and tombstones).
 * - Newer monotonic `updated_at` timestamps win.
 * - On equal timestamps, tombstones (`deleted`) win ties; otherwise later append order wins.
 */
function shouldReplaceRevision<T extends RevisionComparable>(current: T, candidate: T): boolean {
  const curInv = isInvoicedRevision(current)
  const candInv = isInvoicedRevision(candidate)
  if (curInv && !candInv) return false
  if (candInv && !curInv) return true

  const curMs = revisionTimestampMs(current)
  const candMs = revisionTimestampMs(candidate)
  if (candMs > curMs) return true
  if (candMs < curMs) return false

  const curDel = isDeletedRevision(current)
  const candDel = isDeletedRevision(candidate)
  if (candDel && !curDel) return true
  if (curDel && !candDel) return false
  return true
}

function defaultConfig(hostName: string): CollabStateSyncConfig {
  return {
    repoUrl: null,
    branch: DEFAULT_STATE_BRANCH,
    patLoginName: DEFAULT_PAT_LOGIN_NAME,
    ageKeyLoginName: DEFAULT_AGE_KEY_LOGIN_NAME,
    personId: normalizePersonId(hostName),
    intervalSeconds: DEFAULT_SYNC_INTERVAL_SECONDS,
    maxMockupPngBytes: DEFAULT_MAX_MOCKUP_PNG_BYTES,
    ageRecipients: [],
  }
}

function loadCollabStateSyncConfig(
  path: string,
  hostName: string,
  options: { allowLocalRepo?: boolean } = {},
): CollabStateSyncConfig {
  const fallback = defaultConfig(hostName)
  if (!existsSync(path)) return fallback
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return fallback
    const repoUrl =
      typeof parsed.repoUrl === 'string' ? validateStateRepoUrl(parsed.repoUrl, options) : null
    const branch =
      typeof parsed.branch === 'string' && BRANCH_RE.test(parsed.branch.trim())
        ? parsed.branch.trim()
        : fallback.branch
    const patLoginName =
      typeof parsed.patLoginName === 'string' && LOGIN_NAME_RE.test(parsed.patLoginName.trim())
        ? parsed.patLoginName.trim()
        : fallback.patLoginName
    const ageKeyLoginName =
      typeof parsed.ageKeyLoginName === 'string' &&
      LOGIN_NAME_RE.test(parsed.ageKeyLoginName.trim())
        ? parsed.ageKeyLoginName.trim()
        : fallback.ageKeyLoginName
    const personId =
      typeof parsed.personId === 'string' && PERSON_ID_RE.test(parsed.personId.trim().toLowerCase())
        ? parsed.personId.trim().toLowerCase()
        : fallback.personId
    const rawInterval = Number(parsed.intervalSeconds)
    const intervalSeconds =
      Number.isFinite(rawInterval) && rawInterval >= 15 && rawInterval <= 3600
        ? Math.trunc(rawInterval)
        : fallback.intervalSeconds
    const rawMaxPng = Number(parsed.maxMockupPngBytes)
    const maxMockupPngBytes =
      Number.isFinite(rawMaxPng) && rawMaxPng >= 64 * 1024 && rawMaxPng <= 20 * 1024 * 1024
        ? Math.trunc(rawMaxPng)
        : fallback.maxMockupPngBytes
    const ageRecipients = Array.isArray(parsed.ageRecipients)
      ? [
          ...new Set(
            parsed.ageRecipients
              .filter((r): r is string => typeof r === 'string')
              .map((r) => r.trim())
              .filter((r) => AGE_RECIPIENT_RE.test(r)),
          ),
        ]
      : []
    return {
      repoUrl,
      branch,
      patLoginName,
      ageKeyLoginName,
      personId,
      intervalSeconds,
      maxMockupPngBytes,
      ageRecipients,
    }
  } catch {
    return fallback
  }
}

function runAgeWithStdin(ageBin: string, args: string[], stdinText: string): Promise<string> {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(ageBin, args, { stdio: ['pipe', 'pipe', 'pipe'] })
    const outChunks: Buffer[] = []
    const errChunks: Buffer[] = []
    child.stdout.on('data', (chunk: Buffer) => outChunks.push(chunk))
    child.stderr.on('data', (chunk: Buffer) => errChunks.push(chunk))
    child.on('error', (err) => rejectPromise(err))
    child.on('close', (code) => {
      if (code === 0) {
        resolvePromise(Buffer.concat(outChunks).toString('utf8'))
      } else {
        const stderr = Buffer.concat(errChunks).toString('utf8').trim()
        rejectPromise(new Error(stderr || `age exited with status ${code}`))
      }
    })
    child.stdin.end(stdinText, 'utf8')
  })
}

interface RepoTargetSnapshot {
  readonly version: number
  readonly config: CollabStateSyncConfig
  readonly repoDir: string
}

export class CollabStateSync {
  private readonly reservedRepo?: (url: string) => boolean
  private readonly configPath: string
  private readonly repoBaseDir: string
  private readonly hostName: string
  private readonly store?: WebStore
  private readonly secrets: CollabStateSecretProvider
  private readonly env: NodeJS.ProcessEnv
  private readonly gitBin: string
  private readonly ageBin: string
  private readonly allowLocalRepo: boolean
  private readonly now: () => number

  private config: CollabStateSyncConfig
  private configVersion = 0
  private activeRepoDir: string
  private state: CollabStateSyncState = 'unconfigured'
  private lastSyncAt: string | null = null
  private lastPullAt: string | null = null
  private lastPushAt: string | null = null
  private pendingPush = false
  private detail = 'Not configured · local only'
  private inFlight: { version: number; promise: Promise<CollabStateSyncStatus> } | null = null
  private opQueue: Promise<unknown> = Promise.resolve()
  private readonly pendingBillingWatermarks = new Map<
    string,
    Map<string, { personId: string; email: string | null }>
  >()
  private timer: ReturnType<typeof setInterval> | null = null
  private reviewsGeneration = 0
  private readonly reviewFileCache = new Map<
    string,
    { sig: string; row: Readonly<ChangeReviewRow> | null }
  >()
  private reviewsCache: {
    repoDir: string
    generation: number
    fingerprint: string
    rows: ReadonlyMap<string, Readonly<ChangeReviewRow>>
  } | null = null

  private invalidateReviewsCache(): void {
    this.reviewsGeneration += 1
    this.reviewsCache = null
    this.reviewFileCache.clear()
  }

  constructor(options: CollabStateSyncOptions) {
    this.reservedRepo = options.reservedRepo
    this.env = options.env ?? process.env
    this.hostName = options.hostName
    this.configPath = options.configPath ?? defaultConfigPath(this.env)
    this.repoBaseDir = options.repoDir ?? join(options.dataDir, 'collab-state-repos')
    this.store = options.store
    this.secrets = options.secrets ?? defaultSecretsProvider(this.env)
    this.gitBin = options.gitBin ?? 'git'
    this.ageBin = options.ageBin ?? 'age'
    this.allowLocalRepo = options.allowLocalRepo ?? false
    this.now = options.now ?? Date.now
    this.config = loadCollabStateSyncConfig(this.configPath, this.hostName, {
      allowLocalRepo: this.allowLocalRepo,
    })
    this.activeRepoDir = this.resolveRepoDir(this.config.repoUrl, this.config.branch)
    if (this.config.repoUrl) {
      this.state = 'off'
      this.detail = 'Configured · waiting for next sync'
    }
  }

  private resolveRepoDir(repoUrl: string | null, branch: string): string {
    return join(this.repoBaseDir, checkoutDirSlug(repoUrl, branch))
  }

  private snapshotTarget(): RepoTargetSnapshot {
    const config: CollabStateSyncConfig = {
      ...this.config,
      ageRecipients: [...this.config.ageRecipients],
    }
    return {
      version: this.configVersion,
      config,
      repoDir: this.activeRepoDir,
    }
  }

  private enqueue<T>(work: () => Promise<T>): Promise<T> {
    const run = this.opQueue.then(work, work)
    this.opQueue = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }

  getRepoDir(): string {
    return this.activeRepoDir
  }

  updateConfig(patch: CollabStateSyncConfigPatch): CollabStateSyncStatus {
    const next = { ...this.config, ageRecipients: [...this.config.ageRecipients] }

    if (patch.repoUrl !== undefined) {
      next.repoUrl = validateStateRepoUrl(patch.repoUrl, {
        allowLocalRepo: this.allowLocalRepo,
      })
    }
    if (next.repoUrl && this.reservedRepo?.(next.repoUrl))
      throw new Error('Project records require a separate repository from billing.')
    if (patch.branch !== undefined) {
      const branch = patch.branch.trim()
      if (!BRANCH_RE.test(branch) || branch.includes('..') || branch.startsWith('-')) {
        throw new Error('Invalid branch name for state repository')
      }
      next.branch = branch
    }
    if (patch.patLoginName !== undefined) {
      const name = patch.patLoginName.trim()
      if (!LOGIN_NAME_RE.test(name)) {
        throw new Error('Invalid PAT login name')
      }
      next.patLoginName = name
    }
    if (patch.ageKeyLoginName !== undefined) {
      const name = patch.ageKeyLoginName.trim()
      if (!LOGIN_NAME_RE.test(name)) {
        throw new Error('Invalid age key login name')
      }
      next.ageKeyLoginName = name
    }
    if (patch.personId !== undefined) {
      const personId = patch.personId.trim().toLowerCase()
      if (!PERSON_ID_RE.test(personId)) {
        throw new Error('Invalid person id (use lowercase letters, numbers, dots, dashes)')
      }
      next.personId = personId
    }
    if (patch.intervalSeconds !== undefined) {
      const n = Number(patch.intervalSeconds)
      if (!Number.isFinite(n) || n < 15 || n > 3600) {
        throw new Error('intervalSeconds must be between 15 and 3600')
      }
      next.intervalSeconds = Math.trunc(n)
    }
    if (patch.maxMockupPngBytes !== undefined) {
      const n = Number(patch.maxMockupPngBytes)
      if (!Number.isFinite(n) || n < 64 * 1024 || n > 20 * 1024 * 1024) {
        throw new Error('maxMockupPngBytes must be between 64 KiB and 20 MiB')
      }
      next.maxMockupPngBytes = Math.trunc(n)
    }
    if (patch.ageRecipients !== undefined) {
      const cleaned: string[] = []
      for (const raw of patch.ageRecipients) {
        const key = raw.trim()
        if (!key) continue
        if (!AGE_RECIPIENT_RE.test(key)) {
          throw new Error(`Invalid age public key recipient "${key.slice(0, 24)}"`)
        }
        if (!cleaned.includes(key)) cleaned.push(key)
      }
      next.ageRecipients = cleaned
    }

    const targetChanged = next.repoUrl !== this.config.repoUrl || next.branch !== this.config.branch
    this.configVersion += 1
    this.config = next
    this.invalidateReviewsCache()
    writeJsonAtomic(this.configPath, this.config, 0o600)

    if (!this.config.repoUrl) {
      this.activeRepoDir = this.resolveRepoDir(null, this.config.branch)
      this.state = 'unconfigured'
      this.pendingPush = false
      this.lastSyncAt = null
      this.lastPullAt = null
      this.lastPushAt = null
      this.detail = 'Not configured · local only'
    } else if (targetChanged) {
      // Isolate each (repoUrl, branch) in its own checkout directory so switching
      // repositories or branches can NEVER push the previous repository's history.
      this.activeRepoDir = this.resolveRepoDir(this.config.repoUrl, this.config.branch)
      this.state = 'off'
      this.pendingPush = false
      this.lastSyncAt = null
      this.lastPullAt = null
      this.lastPushAt = null
      this.detail = 'Configured · waiting for next sync'
    }

    if (this.timer) {
      this.stop()
      this.start()
    }
    return this.status()
  }

  /** Whether a state repository is set, independent of sync health and credentials. */
  get configured(): boolean {
    return Boolean(this.config.repoUrl)
  }

  /** Secret-free status snapshot safe to return over owner-only API routes. */
  status(): CollabStateSyncStatus {
    const configured = this.configured
    const patConfigured = this.secrets.hasSecret(this.config.patLoginName)
    const ageKeyConfigured = this.secrets.hasSecret(this.config.ageKeyLoginName)
    const watermarks: Record<string, string> = {}
    for (const [id, wm] of Object.entries(this.readWatermarks())) {
      watermarks[id] = wm.synced_at
    }
    let effectiveState: CollabStateSyncState = configured ? this.state : 'unconfigured'
    if (configured && effectiveState === 'unconfigured') effectiveState = 'off'
    return {
      state: effectiveState,
      configured,
      repoUrl: this.config.repoUrl,
      branch: this.config.branch,
      personId: this.config.personId,
      patLoginName: this.config.patLoginName,
      patConfigured,
      ageKeyLoginName: this.config.ageKeyLoginName,
      ageKeyConfigured,
      ageRecipientsCount: this.config.ageRecipients.length,
      intervalSeconds: this.config.intervalSeconds,
      lastSyncAt: this.lastSyncAt,
      lastPullAt: this.lastPullAt,
      lastPushAt: this.lastPushAt,
      pendingPush: this.pendingPush,
      detail: configured ? this.detail : 'Not configured · local only',
      watermarks,
    }
  }

  start(): void {
    if (this.timer) return
    const ms = Math.max(15, this.config.intervalSeconds) * 1000
    this.timer = setInterval(() => {
      if (!this.config.repoUrl) return
      void this.syncNow()
    }, ms)
    this.timer.unref()
  }

  stop(): void {
    if (!this.timer) return
    clearInterval(this.timer)
    this.timer = null
  }

  private gitEnv(
    withAuth: boolean,
    config: Pick<CollabStateSyncConfig, 'repoUrl' | 'patLoginName'> = this.config,
  ): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = {
      ...this.env,
      GIT_TERMINAL_PROMPT: '0',
    }
    if (withAuth && isApprovedGithubHttps(config.repoUrl)) {
      const pat = this.secrets.readSecret(config.patLoginName)
      if (pat) {
        const basic = Buffer.from(`x-access-token:${pat}`, 'utf8').toString('base64')
        env.GIT_CONFIG_COUNT = '1'
        env.GIT_CONFIG_KEY_0 = `http.${APPROVED_GITHUB_ORIGIN}.extraHeader`
        env.GIT_CONFIG_VALUE_0 = `AUTHORIZATION: basic ${basic}`
      }
    }
    return env
  }

  private async git(
    args: string[],
    options: {
      cwd?: string
      withAuth?: boolean
      timeoutMs?: number
      config?: Pick<CollabStateSyncConfig, 'repoUrl' | 'patLoginName'>
    } = {},
  ): Promise<string> {
    const remote = (options.config ?? this.config).repoUrl
    if (options.withAuth && remote && this.reservedRepo?.(remote))
      throw new Error('Project records require a separate repository from billing.')
    const cwd = options.cwd ?? this.activeRepoDir
    const { stdout } = await execFileAsync(this.gitBin, ['-C', cwd, ...args], {
      env: this.gitEnv(options.withAuth === true, options.config),
      timeout: options.timeoutMs ?? 20_000,
      maxBuffer: 8 << 20,
    })
    return stdout
  }

  private async ensureLocalRepo(target: RepoTargetSnapshot): Promise<void> {
    const { repoDir, config } = target
    mkdirSync(repoDir, { recursive: true })
    if (!existsSync(join(repoDir, '.git'))) {
      await this.git(['init', '-b', config.branch], { cwd: repoDir, config })
    }
    await this.git(['config', 'user.name', `Aico (${config.personId})`], { cwd: repoDir, config })
    await this.git(['config', 'user.email', `${config.personId}@aico.local`], {
      cwd: repoDir,
      config,
    })
    if (config.repoUrl) {
      let existingOrigin = ''
      try {
        existingOrigin = (
          await this.git(['remote', 'get-url', 'origin'], { cwd: repoDir, config })
        ).trim()
      } catch {
        existingOrigin = ''
      }
      if (!existingOrigin) {
        await this.git(['remote', 'add', 'origin', config.repoUrl], { cwd: repoDir, config })
      } else if (existingOrigin !== config.repoUrl) {
        throw new Error(
          `Isolated checkout origin mismatch (${existingOrigin} !== ${config.repoUrl}); refusing cross-repository push`,
        )
      }
    }
  }

  private async hasHeadCommit(target: RepoTargetSnapshot): Promise<boolean> {
    try {
      await this.git(['rev-parse', '--verify', 'HEAD'], {
        cwd: target.repoDir,
        config: target.config,
      })
      return true
    } catch {
      return false
    }
  }

  private async hasPendingPush(target: RepoTargetSnapshot): Promise<boolean> {
    if (!(await this.hasHeadCommit(target))) return false
    try {
      const ahead = (
        await this.git(['rev-list', '--count', `origin/${target.config.branch}..HEAD`], {
          cwd: target.repoDir,
          config: target.config,
        })
      ).trim()
      return Number(ahead) > 0
    } catch {
      // Remote tracking branch doesn't exist yet, so our local commits for this isolated repo are pending push.
      return true
    }
  }

  private async stageAndCommit(
    target: RepoTargetSnapshot,
    relPaths: string[],
    message: string,
  ): Promise<boolean> {
    await this.ensureLocalRepo(target)
    await this.git(['add', '--', ...relPaths], { cwd: target.repoDir, config: target.config })
    const status = (
      await this.git(['status', '--porcelain=v1'], { cwd: target.repoDir, config: target.config })
    ).trim()
    if (!status) return false
    await this.git(['commit', '-m', message], { cwd: target.repoDir, config: target.config })
    if (this.configVersion === target.version) {
      this.pendingPush = true
    }
    return true
  }

  private queuePendingBillingWatermark(
    repoDir: string,
    personId: string,
    email?: string | null,
  ): void {
    let bucket = this.pendingBillingWatermarks.get(repoDir)
    if (!bucket) {
      bucket = new Map()
      this.pendingBillingWatermarks.set(repoDir, bucket)
    }
    const normalizedEmail = email?.trim().toLowerCase() || null
    bucket.set(personId, { personId, email: normalizedEmail })
  }

  /**
   * Perform one calm, serialized pull + rebase + push cycle against the configured
   * private `aico-collab-state` repo. Never throws on network/offline errors and
   * never raises phone/tray alerts.
   */
  async syncNow(): Promise<CollabStateSyncStatus> {
    const currentVersion = this.configVersion
    if (this.inFlight && this.inFlight.version === currentVersion) {
      return this.inFlight.promise
    }
    const promise = this.enqueue(async () => {
      const target = this.snapshotTarget()
      return this.runSyncCycle(target)
    }).finally(() => {
      if (this.inFlight?.promise === promise) {
        this.inFlight = null
      }
    })
    this.inFlight = { version: currentVersion, promise }
    return promise
  }

  private async runSyncCycle(target: RepoTargetSnapshot): Promise<CollabStateSyncStatus> {
    const { config, repoDir, version } = target
    const isCurrent = () => this.configVersion === version

    if (!config.repoUrl) {
      if (isCurrent()) {
        this.state = 'unconfigured'
        this.pendingPush = false
        this.detail = 'Not configured · local only'
      }
      return this.status()
    }

    if (isRemoteHttps(config.repoUrl) && !isApprovedGithubHttps(config.repoUrl)) {
      if (isCurrent()) {
        this.state = 'off'
        this.detail = 'Blocked · state repository must use https://github.com'
      }
      return this.status()
    }

    if (isRemoteHttps(config.repoUrl) && !this.secrets.hasSecret(config.patLoginName)) {
      if (isCurrent()) {
        this.state = this.pendingPush ? 'stale' : 'off'
        this.detail = `Waiting for ${config.patLoginName} in Logins · local state kept`
      }
      return this.status()
    }

    try {
      await this.ensureLocalRepo(target)
      if (!isCurrent()) return this.status()
      const branch = config.branch
      // An older installation may lack the local project configuration.
      // The reserved records branch still bars the private legacy exporter.
      if (
        `refs/heads/${branch}` === PROJECT_RECORD_BRANCH ||
        (
          await this.git(['ls-remote', '--refs', 'origin', PROJECT_RECORD_BRANCH], {
            cwd: repoDir,
            config,
            withAuth: true,
          })
        ).trim()
      )
        throw new Error('Project records require a separate repository from billing.')

      // 1. Fetch remote state branch (tolerates a brand-new empty remote repo).
      let remoteHasBranch = false
      try {
        await this.git(['fetch', 'origin', branch], { cwd: repoDir, config, withAuth: true })
        await this.git(['rev-parse', '--verify', `origin/${branch}`], { cwd: repoDir, config })
        remoteHasBranch = true
      } catch (err) {
        const msg = sanitizeGitError(err)
        if (/couldn't find remote ref|remote ref .* does not exist/i.test(msg)) {
          remoteHasBranch = false
        } else {
          throw err
        }
      }

      if (!isCurrent()) return this.status()
      const nowIso = new Date(this.now()).toISOString()
      this.lastPullAt = nowIso

      // 2. Integrate remote commits cleanly without merge commits.
      const localHasHead = await this.hasHeadCommit(target)
      if (remoteHasBranch) {
        if (!localHasHead) {
          await this.git(['checkout', '-B', branch, `origin/${branch}`], { cwd: repoDir, config })
          this.invalidateReviewsCache()
        } else {
          try {
            await this.git(['rebase', `origin/${branch}`], { cwd: repoDir, config })
            this.invalidateReviewsCache()
          } catch (rebaseErr) {
            await this.git(['rebase', '--abort'], { cwd: repoDir, config }).catch(() => {})
            this.invalidateReviewsCache()
            if (isCurrent()) {
              this.pendingPush = await this.hasPendingPush(target)
              this.state = 'stale'
              this.detail = `Sync paused (rebase needed): ${sanitizeGitError(rebaseErr)}`
            }
            return this.status()
          }
        }
      }

      if (!isCurrent()) return this.status()

      // 3. Push any local commits to origin/<branch> (never touching any project repo).
      const pending = await this.hasPendingPush(target)
      if (pending) {
        if (!isCurrent()) return this.status()
        await this.git(['push', '-u', 'origin', `HEAD:refs/heads/${branch}`], {
          cwd: repoDir,
          config,
          withAuth: true,
        })
        if (isCurrent()) {
          this.lastPushAt = new Date(this.now()).toISOString()
        }
      }

      // 4. Advance billing watermarks ONLY after the corresponding billing commits have
      //    been published to the remote repository (never on reviews/mockups or offline commits).
      const pendingWms = this.pendingBillingWatermarks.get(repoDir)
      if (pendingWms && pendingWms.size > 0 && isCurrent()) {
        const wmPaths: string[] = []
        const wmAt = new Date(this.now()).toISOString()
        for (const item of pendingWms.values()) {
          wmPaths.push(this.writeWatermarkFile(repoDir, item.personId, wmAt, item.email))
        }
        const committed = await this.stageAndCommit(
          target,
          wmPaths,
          `watermark(billing): published ${wmPaths.length} billing watermark(s)`,
        )
        if (committed && isCurrent()) {
          await this.git(['push', '-u', 'origin', `HEAD:refs/heads/${branch}`], {
            cwd: repoDir,
            config,
            withAuth: true,
          })
          this.lastPushAt = new Date(this.now()).toISOString()
        }
        pendingWms.clear()
      }

      if (isCurrent()) {
        this.pendingPush = false
        this.lastSyncAt = new Date(this.now()).toISOString()
        this.state = 'synced'
        this.detail = 'Synced'
        if (this.store) {
          this.ingestReviewsIntoStore(this.store)
        }
      }
      return this.status()
    } catch (err) {
      // Off is just off: offline remote or transient network outage stays calm.
      if (isCurrent()) {
        this.pendingPush = await this.hasPendingPush(target).catch(() => this.pendingPush)
        this.state = this.pendingPush ? 'stale' : 'off'
        this.detail = this.pendingPush
          ? `Offline · local updates queued (${sanitizeGitError(err)})`
          : `Off · showing last synced state (${sanitizeGitError(err)})`
      }
      return this.status()
    }
  }

  // -- 1. Reviews: reviews/<project>/<sha>/<person>.json ----------------------

  async writeReview(input: {
    projectId: string
    sha: string
    status: ChangeReviewStatus
    note?: string
    updatedByEmail?: string | null
    updatedByName?: string | null
    personId?: string
    updatedAt?: string
    push?: boolean
  }): Promise<SyncedReviewRecord> {
    const projectId = input.projectId.trim().toLowerCase()
    const sha = input.sha.trim().toLowerCase()
    const personId = input.personId ? normalizePersonId(input.personId) : this.config.personId
    if (!PROJECT_ID_RE.test(projectId)) throw new Error(`Invalid project id "${projectId}"`)
    if (!SHA_RE.test(sha)) throw new Error(`Invalid commit sha "${sha}"`)

    const updatedAt = input.updatedAt ?? new Date(this.now()).toISOString()
    const record: SyncedReviewRecord = {
      schema_version: 1,
      project_id: projectId,
      sha,
      change_key: `${projectId}:${sha}`,
      person_id: personId,
      status: input.status,
      note: (input.note ?? '').slice(0, 1000),
      updated_by_email: input.updatedByEmail ?? null,
      updated_by_name: input.updatedByName ?? null,
      updated_at: updatedAt,
    }

    return this.enqueue(async () => {
      const target = this.snapshotTarget()
      await this.ensureLocalRepo(target)
      const relReview = join('reviews', projectId, sha, `${personId}.json`)
      writeJsonAtomic(join(target.repoDir, relReview), record, 0o644)
      this.invalidateReviewsCache()
      await this.stageAndCommit(
        target,
        [relReview],
        `review(${projectId}): ${personId} marked ${sha.slice(0, 7)} ${record.status}`,
      )

      if (input.push !== false && target.config.repoUrl && this.configVersion === target.version) {
        await this.runSyncCycle(target)
      }
      this.invalidateReviewsCache()
      return record
    })
  }

  /**
   * Read all synced reviews from `reviews/<project>/<sha>/<person>.json`, choosing freshest per change.
   * Caches immutable raw review rows only, keyed by every nested file's stat signature (inode, size,
   * nanosecond mtime/ctime) plus an explicit invalidation generation bumped on writes, pulls, and repo changes.
   */
  readReviews(): Map<string, ChangeReviewRow> {
    const repoDir = this.activeRepoDir
    const reviewsRoot = join(repoDir, 'reviews')
    if (!existsSync(reviewsRoot)) {
      if (this.reviewsCache && this.reviewsCache.repoDir === repoDir) {
        this.reviewsCache = null
        this.reviewFileCache.clear()
      }
      return new Map<string, ChangeReviewRow>()
    }

    const files: { path: string; sig: string }[] = []
    const projects = readdirSync(reviewsRoot, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    )
    for (const projectEntry of projects) {
      if (!projectEntry.isDirectory() || !PROJECT_ID_RE.test(projectEntry.name)) continue
      const projDir = join(reviewsRoot, projectEntry.name)
      let shas: Dirent[]
      try {
        shas = readdirSync(projDir, { withFileTypes: true }).sort((a, b) =>
          a.name.localeCompare(b.name),
        )
      } catch {
        continue
      }
      for (const shaEntry of shas) {
        if (!shaEntry.isDirectory() || !SHA_RE.test(shaEntry.name)) continue
        const shaDir = join(projDir, shaEntry.name)
        let entries: Dirent[]
        try {
          entries = readdirSync(shaDir, { withFileTypes: true }).sort((a, b) =>
            a.name.localeCompare(b.name),
          )
        } catch {
          continue
        }
        for (const fileEntry of entries) {
          if (!fileEntry.isFile() || !fileEntry.name.endsWith('.json')) continue
          const fullPath = join(shaDir, fileEntry.name)
          try {
            const st = statSync(fullPath, { bigint: true })
            files.push({
              path: fullPath,
              sig: `${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`,
            })
          } catch {
            // File vanished concurrently; skip cleanly.
          }
        }
      }
    }

    const fingerprint = files.map((file) => `${file.path}\0${file.sig}`).join('\n')
    if (
      this.reviewsCache &&
      this.reviewsCache.repoDir === repoDir &&
      this.reviewsCache.generation === this.reviewsGeneration &&
      this.reviewsCache.fingerprint === fingerprint
    ) {
      return new Map(this.reviewsCache.rows)
    }

    const seenPaths = new Set<string>()
    const out = new Map<string, Readonly<ChangeReviewRow>>()
    for (const { path: fullPath, sig } of files) {
      seenPaths.add(fullPath)
      const cached = this.reviewFileCache.get(fullPath)
      let row: Readonly<ChangeReviewRow> | null
      if (cached && cached.sig === sig) {
        row = cached.row
      } else {
        row = null
        try {
          const parsed = JSON.parse(readFileSync(fullPath, 'utf8')) as Partial<SyncedReviewRecord>
          if (
            typeof parsed.project_id === 'string' &&
            typeof parsed.sha === 'string' &&
            (parsed.status === 'needs_review' ||
              parsed.status === 'reviewed' ||
              parsed.status === 'none')
          ) {
            const changeKey = `${parsed.project_id}:${parsed.sha}`
            row = Object.freeze({
              change_key: changeKey,
              project_id: parsed.project_id,
              status: parsed.status,
              note: typeof parsed.note === 'string' ? parsed.note : '',
              updated_by_email:
                typeof parsed.updated_by_email === 'string' ? parsed.updated_by_email : null,
              updated_by_name:
                typeof parsed.updated_by_name === 'string' ? parsed.updated_by_name : null,
              updated_at:
                typeof parsed.updated_at === 'string'
                  ? parsed.updated_at
                  : new Date(0).toISOString(),
            })
          }
        } catch {
          // Skip malformed JSON files gracefully.
        }
        this.reviewFileCache.set(fullPath, { sig, row })
      }
      if (!row) continue
      const prev = out.get(row.change_key)
      if (!prev || (Date.parse(row.updated_at) || 0) >= (Date.parse(prev.updated_at) || 0)) {
        out.set(row.change_key, row)
      }
    }
    for (const key of this.reviewFileCache.keys()) {
      if (!seenPaths.has(key)) this.reviewFileCache.delete(key)
    }
    this.reviewsCache = {
      repoDir,
      generation: this.reviewsGeneration,
      fingerprint,
      rows: out,
    }
    return new Map(out)
  }

  /** Merge pulled `aico-collab-state` reviews into local `WebStore` when fresher. */
  ingestReviewsIntoStore(store: WebStore): number {
    const synced = this.readReviews()
    if (synced.size === 0) return 0
    const existing = store.listChangeReviews()
    let applied = 0
    for (const [key, row] of synced) {
      const local = existing.get(key)
      const localMs = local ? Date.parse(local.updated_at) || 0 : -1
      const syncedMs = Date.parse(row.updated_at) || 0
      if (!local || syncedMs > localMs) {
        store.setChangeReview({
          changeKey: row.change_key,
          projectId: row.project_id,
          status: row.status,
          note: row.note,
          updatedByEmail: row.updated_by_email,
          updatedByName: row.updated_by_name,
        })
        applied += 1
      }
    }
    return applied
  }

  // -- 2. Time entries & watermarks: people/<id>/time/YYYY-MM.jsonl -----------

  private writeWatermarkFile(
    repoDir: string,
    personId: string,
    syncedAt: string,
    email?: string | null,
  ): string {
    const rel = join('watermarks', `${personId}.json`)
    const record: SyncedWatermark = {
      schema_version: 1,
      person_id: personId,
      ...(email ? { email: email.trim().toLowerCase() } : {}),
      host: this.hostName,
      synced_at: syncedAt,
    }
    writeJsonAtomic(join(repoDir, rel), record, 0o644)
    return rel
  }

  async writeWatermark(
    personId?: string,
    syncedAt?: string,
    pushOrOptions: boolean | { push?: boolean; email?: string | null } = true,
  ): Promise<SyncedWatermark> {
    const push = typeof pushOrOptions === 'boolean' ? pushOrOptions : pushOrOptions.push !== false
    const rawId = personId?.trim() || ''
    const inferredEmail =
      typeof pushOrOptions === 'object' && pushOrOptions.email
        ? pushOrOptions.email.trim().toLowerCase()
        : rawId.includes('@')
          ? rawId.toLowerCase()
          : null
    const id = rawId
      ? rawId.includes('@')
        ? personIdForEmail(rawId)
        : normalizePersonId(rawId)
      : this.config.personId
    const at = syncedAt ?? new Date(this.now()).toISOString()

    return this.enqueue(async () => {
      const target = this.snapshotTarget()
      await this.ensureLocalRepo(target)
      const rel = this.writeWatermarkFile(target.repoDir, id, at, inferredEmail)
      await this.stageAndCommit(target, [rel], `watermark(${id}): ${at}`)
      if (push && target.config.repoUrl && this.configVersion === target.version) {
        await this.runSyncCycle(target)
      }
      return {
        schema_version: 1,
        person_id: id,
        ...(inferredEmail ? { email: inferredEmail } : {}),
        host: this.hostName,
        synced_at: at,
      }
    })
  }

  readWatermarks(): Record<string, SyncedWatermark> {
    const dir = join(this.activeRepoDir, 'watermarks')
    const out: Record<string, SyncedWatermark> = {}
    if (!existsSync(dir)) return out
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue
      try {
        const parsed = JSON.parse(
          readFileSync(join(dir, entry.name), 'utf8'),
        ) as Partial<SyncedWatermark>
        if (
          typeof parsed.person_id === 'string' &&
          typeof parsed.synced_at === 'string' &&
          PERSON_ID_RE.test(parsed.person_id)
        ) {
          out[parsed.person_id] = {
            schema_version: 1,
            person_id: parsed.person_id,
            ...(typeof parsed.email === 'string' && parsed.email.trim()
              ? { email: parsed.email.trim().toLowerCase() }
              : {}),
            host: typeof parsed.host === 'string' ? parsed.host : parsed.person_id,
            synced_at: parsed.synced_at,
          }
        }
      } catch {
        // Skip malformed watermark file.
      }
    }
    return out
  }

  async appendTimeEntry(
    entry: SyncedTimeEntry,
    options: { personId?: string; push?: boolean } = {},
  ): Promise<{ month: string; path: string; entry: SyncedTimeEntry }> {
    const rawEmail =
      typeof entry.user_email === 'string' && entry.user_email.trim()
        ? entry.user_email.trim().toLowerCase()
        : null
    const personId = options.personId
      ? options.personId.includes('@')
        ? personIdForEmail(options.personId)
        : normalizePersonId(options.personId)
      : entry.person_id
        ? entry.person_id.includes('@')
          ? personIdForEmail(entry.person_id)
          : normalizePersonId(entry.person_id)
        : rawEmail
          ? personIdForEmail(rawEmail)
          : this.config.personId
    const projectId = entry.project_id.trim().toLowerCase()
    if (!PROJECT_ID_RE.test(projectId)) throw new Error(`Invalid project id "${projectId}"`)
    const month = entry.started_at.slice(0, 7)
    if (!MONTH_RE.test(month)) {
      throw new Error(`Invalid started_at "${entry.started_at}" (expected YYYY-MM... ISO date)`)
    }
    if (!Number.isFinite(entry.minutes) || entry.minutes < 0) {
      throw new Error('Time entry minutes must be a non-negative number')
    }

    const normalized: SyncedTimeEntry = {
      ...entry,
      project_id: projectId,
      person_id: personId,
    }
    return this.enqueue(async () => {
      const target = this.snapshotTarget()
      await this.ensureLocalRepo(target)
      const relTime = join('people', personId, 'time', `${month}.jsonl`)
      const fullPath = join(target.repoDir, relTime)
      mkdirSync(dirname(fullPath), { recursive: true })
      const existing = existsSync(fullPath) ? readFileSync(fullPath, 'utf8') : ''
      const prefix = existing && !existing.endsWith('\n') ? `${existing}\n` : existing
      writeBufferAtomic(fullPath, `${prefix}${JSON.stringify(normalized)}\n`, 0o644)

      await this.stageAndCommit(
        target,
        [relTime],
        `time(${personId}): append ${projectId} ${month}`,
      )
      // Queue billing watermark to advance ONLY once this commit is published to the remote.
      this.queuePendingBillingWatermark(target.repoDir, personId, rawEmail)
      if (
        options.push !== false &&
        target.config.repoUrl &&
        this.configVersion === target.version
      ) {
        await this.runSyncCycle(target)
      }
      return { month, path: relTime, entry: normalized }
    })
  }

  readTimeEntries(
    filter: { personId?: string; projectId?: string; month?: string } = {},
  ): SyncedTimeEntry[] {
    const peopleDir = join(this.activeRepoDir, 'people')
    if (!existsSync(peopleDir)) return []
    const wantPerson = filter.personId
      ? filter.personId.includes('@')
        ? personIdForEmail(filter.personId)
        : normalizePersonId(filter.personId)
      : null
    const wantProject = filter.projectId ? filter.projectId.trim().toLowerCase() : null
    const wantMonth = filter.month?.trim() || null
    const latestById = new Map<string, SyncedTimeEntry>()
    const anonymous: SyncedTimeEntry[] = []

    const personEntries = readdirSync(peopleDir, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    )
    for (const personEntry of personEntries) {
      if (!personEntry.isDirectory() || !PERSON_ID_RE.test(personEntry.name)) continue
      if (wantPerson && personEntry.name !== wantPerson) continue
      const timeDir = join(peopleDir, personEntry.name, 'time')
      if (!existsSync(timeDir)) continue
      const fileEntries = readdirSync(timeDir, { withFileTypes: true }).sort((a, b) =>
        a.name.localeCompare(b.name),
      )
      for (const fileEntry of fileEntries) {
        if (!fileEntry.isFile() || !fileEntry.name.endsWith('.jsonl')) continue
        const month = fileEntry.name.slice(0, -'.jsonl'.length)
        if (!MONTH_RE.test(month)) continue
        const raw = readFileSync(join(timeDir, fileEntry.name), 'utf8')
        for (const line of raw.split('\n')) {
          const trimmed = line.trim()
          if (!trimmed) continue
          try {
            const parsed = JSON.parse(trimmed) as SyncedTimeEntry
            if (!parsed || typeof parsed !== 'object' || typeof parsed.project_id !== 'string') {
              continue
            }
            if (wantProject && parsed.project_id.toLowerCase() !== wantProject) continue
            const candidate: SyncedTimeEntry = {
              ...parsed,
              person_id: parsed.person_id ?? personEntry.name,
            }
            if (typeof candidate.id === 'string' && candidate.id.trim()) {
              const prev = latestById.get(candidate.id)
              if (!prev || shouldReplaceRevision(prev, candidate)) {
                latestById.set(candidate.id, candidate)
              }
            } else {
              anonymous.push(candidate)
            }
          } catch {
            // Skip malformed JSONL line.
          }
        }
      }
    }
    const resolved = [...latestById.values(), ...anonymous].filter((entry) =>
      wantMonth ? entry.started_at.slice(0, 7) === wantMonth : true,
    )
    return resolved.sort((a, b) => a.started_at.localeCompare(b.started_at))
  }

  async appendExpense(
    expense: SyncedProjectExpense,
    options: { personId?: string; push?: boolean } = {},
  ): Promise<{ month: string; path: string; expense: SyncedProjectExpense }> {
    const rawEmail =
      typeof expense.user_email === 'string' && expense.user_email.trim()
        ? expense.user_email.trim().toLowerCase()
        : null
    const personId = options.personId
      ? options.personId.includes('@')
        ? personIdForEmail(options.personId)
        : normalizePersonId(options.personId)
      : expense.person_id
        ? expense.person_id.includes('@')
          ? personIdForEmail(expense.person_id)
          : normalizePersonId(expense.person_id)
        : rawEmail
          ? personIdForEmail(rawEmail)
          : this.config.personId
    const projectId = expense.project_id.trim().toLowerCase()
    if (!PROJECT_ID_RE.test(projectId)) throw new Error(`Invalid project id "${projectId}"`)
    const month = expense.incurred_on.slice(0, 7)
    if (!MONTH_RE.test(month)) {
      throw new Error(`Invalid incurred_on "${expense.incurred_on}" (expected YYYY-MM-DD date)`)
    }
    if (!Number.isFinite(expense.amount_cents) || expense.amount_cents < 0) {
      throw new Error('Expense amount_cents must be a non-negative number')
    }

    const normalized: SyncedProjectExpense = {
      ...expense,
      project_id: projectId,
      person_id: personId,
    }
    return this.enqueue(async () => {
      const target = this.snapshotTarget()
      await this.ensureLocalRepo(target)
      const relExpenses = join('people', personId, 'expenses', `${month}.jsonl`)
      const fullPath = join(target.repoDir, relExpenses)
      mkdirSync(dirname(fullPath), { recursive: true })
      const existing = existsSync(fullPath) ? readFileSync(fullPath, 'utf8') : ''
      const prefix = existing && !existing.endsWith('\n') ? `${existing}\n` : existing
      writeBufferAtomic(fullPath, `${prefix}${JSON.stringify(normalized)}\n`, 0o644)

      await this.stageAndCommit(
        target,
        [relExpenses],
        `expense(${personId}): append ${projectId} ${month}`,
      )
      this.queuePendingBillingWatermark(target.repoDir, personId, rawEmail)
      if (
        options.push !== false &&
        target.config.repoUrl &&
        this.configVersion === target.version
      ) {
        await this.runSyncCycle(target)
      }
      return { month, path: relExpenses, expense: normalized }
    })
  }

  readExpenses(
    filter: { personId?: string; projectId?: string; month?: string } = {},
  ): SyncedProjectExpense[] {
    const peopleDir = join(this.activeRepoDir, 'people')
    if (!existsSync(peopleDir)) return []
    const wantPerson = filter.personId
      ? filter.personId.includes('@')
        ? personIdForEmail(filter.personId)
        : normalizePersonId(filter.personId)
      : null
    const wantProject = filter.projectId ? filter.projectId.trim().toLowerCase() : null
    const wantMonth = filter.month?.trim() || null
    const latestById = new Map<string, SyncedProjectExpense>()
    const anonymous: SyncedProjectExpense[] = []

    const personEntries = readdirSync(peopleDir, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    )
    for (const personEntry of personEntries) {
      if (!personEntry.isDirectory() || !PERSON_ID_RE.test(personEntry.name)) continue
      if (wantPerson && personEntry.name !== wantPerson) continue
      const expDir = join(peopleDir, personEntry.name, 'expenses')
      if (!existsSync(expDir)) continue
      const fileEntries = readdirSync(expDir, { withFileTypes: true }).sort((a, b) =>
        a.name.localeCompare(b.name),
      )
      for (const fileEntry of fileEntries) {
        if (!fileEntry.isFile() || !fileEntry.name.endsWith('.jsonl')) continue
        const month = fileEntry.name.slice(0, -'.jsonl'.length)
        if (!MONTH_RE.test(month)) continue
        const raw = readFileSync(join(expDir, fileEntry.name), 'utf8')
        for (const line of raw.split('\n')) {
          const trimmed = line.trim()
          if (!trimmed) continue
          try {
            const parsed = JSON.parse(trimmed) as SyncedProjectExpense
            if (
              !parsed ||
              typeof parsed !== 'object' ||
              typeof parsed.project_id !== 'string' ||
              typeof parsed.incurred_on !== 'string'
            ) {
              continue
            }
            if (wantProject && parsed.project_id.toLowerCase() !== wantProject) continue
            const candidate: SyncedProjectExpense = {
              ...parsed,
              person_id: parsed.person_id ?? personEntry.name,
            }
            if (typeof candidate.id === 'string' && candidate.id.trim()) {
              const prev = latestById.get(candidate.id)
              if (!prev || shouldReplaceRevision(prev, candidate)) {
                latestById.set(candidate.id, candidate)
              }
            } else {
              anonymous.push(candidate)
            }
          } catch {
            // Skip malformed JSONL line.
          }
        }
      }
    }
    const resolved = [...latestById.values(), ...anonymous].filter((expense) =>
      wantMonth ? expense.incurred_on.slice(0, 7) === wantMonth : true,
    )
    return resolved.sort((a, b) => a.incurred_on.localeCompare(b.incurred_on))
  }

  // -- 3. Frozen snapshot invoices: invoices/<project>/<id>.json --------------

  async writeInvoice(
    projectIdRaw: string,
    invoiceIdRaw: string,
    snapshot: SyncedInvoiceSnapshot,
    options: { push?: boolean } = {},
  ): Promise<{ path: string; snapshot: SyncedInvoiceSnapshot }> {
    const projectId = projectIdRaw.trim().toLowerCase()
    const invoiceId = invoiceIdRaw.trim()
    if (!PROJECT_ID_RE.test(projectId)) throw new Error(`Invalid project id "${projectId}"`)
    if (!INVOICE_ID_RE.test(invoiceId)) throw new Error(`Invalid invoice id "${invoiceId}"`)

    return this.enqueue(async () => {
      const target = this.snapshotTarget()
      await this.ensureLocalRepo(target)
      const relPath = join('invoices', projectId, `${invoiceId}.json`)
      const fullPath = join(target.repoDir, relPath)
      if (existsSync(fullPath)) {
        throw new Error(
          `Issued invoice ${projectId}/${invoiceId} is frozen and cannot be overwritten`,
        )
      }
      const frozen: SyncedInvoiceSnapshot = {
        schema_version: 1,
        ...snapshot,
        id: invoiceId,
        project_id: projectId,
      }
      writeJsonAtomic(fullPath, frozen, 0o644)
      await this.stageAndCommit(target, [relPath], `invoice(${projectId}): issue ${invoiceId}`)
      if (
        options.push !== false &&
        target.config.repoUrl &&
        this.configVersion === target.version
      ) {
        await this.runSyncCycle(target)
      }
      return { path: relPath, snapshot: frozen }
    })
  }

  readInvoices(projectIdFilter?: string): SyncedInvoiceSnapshot[] {
    const root = join(this.activeRepoDir, 'invoices')
    if (!existsSync(root)) return []
    const wantProject = projectIdFilter ? projectIdFilter.trim().toLowerCase() : null
    const out: SyncedInvoiceSnapshot[] = []
    for (const projEntry of readdirSync(root, { withFileTypes: true })) {
      if (!projEntry.isDirectory() || !PROJECT_ID_RE.test(projEntry.name)) continue
      if (wantProject && projEntry.name !== wantProject) continue
      const dir = join(root, projEntry.name)
      for (const fileEntry of readdirSync(dir, { withFileTypes: true })) {
        if (!fileEntry.isFile() || !fileEntry.name.endsWith('.json')) continue
        try {
          const parsed = JSON.parse(
            readFileSync(join(dir, fileEntry.name), 'utf8'),
          ) as SyncedInvoiceSnapshot
          if (parsed && typeof parsed.id === 'string' && typeof parsed.project_id === 'string') {
            out.push(parsed)
          }
        } catch {
          // Skip malformed invoice file.
        }
      }
    }
    return out.sort((a, b) => (b.issued_at || '').localeCompare(a.issued_at || ''))
  }

  // -- 4. Shared mockups: mockups/<project>/<filename> ------------------------

  async writeMockupAsset(
    projectIdRaw: string,
    filenameRaw: string,
    content: Buffer | string,
    options: { push?: boolean } = {},
  ): Promise<SyncedMockupAsset> {
    const projectId = projectIdRaw.trim().toLowerCase()
    const filename = filenameRaw.trim()
    if (!PROJECT_ID_RE.test(projectId)) throw new Error(`Invalid project id "${projectId}"`)
    if (!MOCKUP_FILE_RE.test(filename) || filename.includes('..') || filename.includes('/')) {
      throw new Error(
        `Invalid mockup filename "${filename}" (allowed: .html, .htm, .svg, .png without path segments)`,
      )
    }
    const ext = extname(filename).toLowerCase() as SyncedMockupAsset['ext']
    const buf = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8')
    if (ext === '.png' && buf.byteLength > this.config.maxMockupPngBytes) {
      throw new Error(
        `PNG mockup "${filename}" (${buf.byteLength} bytes) exceeds size cap of ${this.config.maxMockupPngBytes} bytes`,
      )
    }

    return this.enqueue(async () => {
      const target = this.snapshotTarget()
      await this.ensureLocalRepo(target)
      const relPath = join('mockups', projectId, filename)
      const fullPath = join(target.repoDir, relPath)
      writeBufferAtomic(fullPath, buf, 0o644)
      await this.stageAndCommit(target, [relPath], `mockup(${projectId}): update ${filename}`)
      if (
        options.push !== false &&
        target.config.repoUrl &&
        this.configVersion === target.version
      ) {
        await this.runSyncCycle(target)
      }
      return {
        project_id: projectId,
        filename,
        relative_path: relPath,
        ext,
        bytes: buf.byteLength,
        updated_at: new Date(this.now()).toISOString(),
      }
    })
  }

  listMockups(projectIdFilter?: string): SyncedMockupAsset[] {
    const root = join(this.activeRepoDir, 'mockups')
    if (!existsSync(root)) return []
    const wantProject = projectIdFilter ? projectIdFilter.trim().toLowerCase() : null
    const out: SyncedMockupAsset[] = []
    for (const projEntry of readdirSync(root, { withFileTypes: true })) {
      if (!projEntry.isDirectory() || !PROJECT_ID_RE.test(projEntry.name)) continue
      if (wantProject && projEntry.name !== wantProject) continue
      const dir = join(root, projEntry.name)
      for (const fileEntry of readdirSync(dir, { withFileTypes: true })) {
        if (!fileEntry.isFile() || !MOCKUP_FILE_RE.test(fileEntry.name)) continue
        const full = join(dir, fileEntry.name)
        const st = statSync(full)
        out.push({
          project_id: projEntry.name,
          filename: fileEntry.name,
          relative_path: join('mockups', projEntry.name, fileEntry.name),
          ext: extname(fileEntry.name).toLowerCase() as SyncedMockupAsset['ext'],
          bytes: st.size,
          updated_at: st.mtime.toISOString(),
        })
      }
    }
    return out.sort((a, b) => a.relative_path.localeCompare(b.relative_path))
  }

  // -- 5. Encrypted shared `.env`: secrets/<project>.env.age ------------------

  async encryptProjectEnv(
    projectIdRaw: string,
    plaintextEnv: string,
    options: { recipients?: readonly string[]; push?: boolean } = {},
  ): Promise<{ path: string; recipients: number }> {
    const projectId = projectIdRaw.trim().toLowerCase()
    if (!PROJECT_ID_RE.test(projectId)) throw new Error(`Invalid project id "${projectId}"`)
    const recipients = [
      ...new Set(
        (options.recipients ?? this.config.ageRecipients).map((r) => r.trim()).filter(Boolean),
      ),
    ]
    if (recipients.length === 0) {
      throw new Error('At least one age public key recipient is required to encrypt shared .env')
    }
    for (const recipient of recipients) {
      if (!AGE_RECIPIENT_RE.test(recipient)) {
        throw new Error(`Invalid age public key recipient "${recipient.slice(0, 24)}"`)
      }
    }

    const args = ['-e', '-a', ...recipients.flatMap((r) => ['-r', r])]
    const ciphertext = await runAgeWithStdin(this.ageBin, args, plaintextEnv)
    if (!ciphertext.startsWith('-----BEGIN AGE ENCRYPTED FILE-----')) {
      throw new Error('age encryption did not return an armored ciphertext payload')
    }

    return this.enqueue(async () => {
      const target = this.snapshotTarget()
      await this.ensureLocalRepo(target)
      const relPath = join('secrets', `${projectId}.env.age`)
      writeBufferAtomic(join(target.repoDir, relPath), ciphertext, 0o644)
      await this.stageAndCommit(target, [relPath], `secrets(${projectId}): update encrypted .env`)
      if (
        options.push !== false &&
        target.config.repoUrl &&
        this.configVersion === target.version
      ) {
        await this.runSyncCycle(target)
      }
      return { path: relPath, recipients: recipients.length }
    })
  }

  async decryptProjectEnv(
    projectIdRaw: string,
    options: { privateKey?: string } = {},
  ): Promise<string> {
    const projectId = projectIdRaw.trim().toLowerCase()
    if (!PROJECT_ID_RE.test(projectId)) throw new Error(`Invalid project id "${projectId}"`)
    const encryptedPath = join(this.activeRepoDir, 'secrets', `${projectId}.env.age`)
    if (!existsSync(encryptedPath)) {
      throw new Error(`No encrypted .env found for project ${projectId}`)
    }
    const privateKey = (
      options.privateKey ?? this.secrets.readSecret(this.config.ageKeyLoginName)
    )?.trim()
    if (!privateKey) {
      throw new Error(
        `Missing age private key (store "${this.config.ageKeyLoginName}" in Aico Logins)`,
      )
    }

    const keyDir = mkdtempSync(join(tmpdir(), 'aico-age-id-'))
    const keyFile = join(keyDir, 'identity.txt')
    try {
      writeFileSync(keyFile, `${privateKey}\n`, { mode: 0o600 })
      const { stdout } = await execFileAsync(this.ageBin, ['-d', '-i', keyFile, encryptedPath], {
        timeout: 10_000,
        maxBuffer: 2 << 20,
      })
      return stdout
    } finally {
      rmSync(keyDir, { recursive: true, force: true })
    }
  }
}
