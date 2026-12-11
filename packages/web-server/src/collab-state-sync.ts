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
import {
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
  /** YYYY-MM-DD or ISO timestamp (used to bucket into YYYY-MM.jsonl). */
  started_at: string
  ended_at?: string | null
  minutes: number
  note?: string
  source?: string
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
  /** Allow local filesystem / file:// bare repos (used for local integration tests). */
  allowLocalRepo?: boolean
  now?: () => number
}

function defaultConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  if (env.AICO_COLLAB_STATE_CONFIG?.trim()) return resolve(env.AICO_COLLAB_STATE_CONFIG.trim())
  const base = env.XDG_CONFIG_HOME?.trim() || join(env.HOME || homedir(), '.config')
  return join(base, 'aico', 'collab-state-sync.json')
}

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
      throw new Error('State repository URL must be a valid https:// URL')
    }
    if (parsed.protocol !== 'https:') {
      throw new Error('State repository URL must use https://')
    }
    if (parsed.username || parsed.password) {
      throw new Error(
        'Do not embed credentials in the state repository URL; store the PAT in Aico Logins instead',
      )
    }
    if (!parsed.hostname || parsed.pathname === '/' || parsed.pathname.length < 2) {
      throw new Error('State repository URL must include owner and repository path')
    }
    return trimmed.replace(/\/+$/, '')
  }
  if (options.allowLocalRepo) {
    if (trimmed.startsWith('file://')) return trimmed
    if (trimmed.startsWith('/')) return resolve(trimmed)
  }
  throw new Error(
    'State repository URL must be an https:// GitHub repository URL without embedded credentials',
  )
}

function defaultSecretsProvider(env: NodeJS.ProcessEnv): CollabStateSecretProvider {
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

export class CollabStateSync {
  private readonly configPath: string
  private readonly repoDir: string
  private readonly hostName: string
  private readonly store?: WebStore
  private readonly secrets: CollabStateSecretProvider
  private readonly env: NodeJS.ProcessEnv
  private readonly gitBin: string
  private readonly ageBin: string
  private readonly allowLocalRepo: boolean
  private readonly now: () => number

  private config: CollabStateSyncConfig
  private state: CollabStateSyncState = 'unconfigured'
  private lastSyncAt: string | null = null
  private lastPullAt: string | null = null
  private lastPushAt: string | null = null
  private pendingPush = false
  private detail = 'Not configured · local only'
  private inFlight: Promise<CollabStateSyncStatus> | null = null
  private timer: ReturnType<typeof setInterval> | null = null

  constructor(options: CollabStateSyncOptions) {
    this.env = options.env ?? process.env
    this.hostName = options.hostName
    this.configPath = options.configPath ?? defaultConfigPath(this.env)
    this.repoDir = options.repoDir ?? join(options.dataDir, 'collab-state-repo')
    this.store = options.store
    this.secrets = options.secrets ?? defaultSecretsProvider(this.env)
    this.gitBin = options.gitBin ?? 'git'
    this.ageBin = options.ageBin ?? 'age'
    this.allowLocalRepo = options.allowLocalRepo ?? false
    this.now = options.now ?? Date.now
    this.config = loadCollabStateSyncConfig(this.configPath, this.hostName, {
      allowLocalRepo: this.allowLocalRepo,
    })
    if (this.config.repoUrl) {
      this.state = 'off'
      this.detail = 'Configured · waiting for next sync'
    }
  }

  getRepoDir(): string {
    return this.repoDir
  }

  updateConfig(patch: CollabStateSyncConfigPatch): CollabStateSyncStatus {
    const next = { ...this.config, ageRecipients: [...this.config.ageRecipients] }

    if (patch.repoUrl !== undefined) {
      next.repoUrl = validateStateRepoUrl(patch.repoUrl, {
        allowLocalRepo: this.allowLocalRepo,
      })
    }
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

    const repoChanged = next.repoUrl !== this.config.repoUrl
    this.config = next
    writeJsonAtomic(this.configPath, this.config, 0o600)

    if (!this.config.repoUrl) {
      this.state = 'unconfigured'
      this.pendingPush = false
      this.detail = 'Not configured · local only'
    } else if (repoChanged) {
      this.state = 'off'
      this.detail = 'Configured · waiting for next sync'
      this.syncRemoteOriginUrl()
    }

    if (this.timer) {
      this.stop()
      this.start()
    }
    return this.status()
  }

  /** Secret-free status snapshot safe to return over owner-only API routes. */
  status(): CollabStateSyncStatus {
    const configured = Boolean(this.config.repoUrl)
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

  private gitEnv(withAuth: boolean): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = {
      ...this.env,
      GIT_TERMINAL_PROMPT: '0',
    }
    if (withAuth && isRemoteHttps(this.config.repoUrl)) {
      const pat = this.secrets.readSecret(this.config.patLoginName)
      if (pat) {
        const basic = Buffer.from(`x-access-token:${pat}`, 'utf8').toString('base64')
        env.GIT_CONFIG_COUNT = '1'
        env.GIT_CONFIG_KEY_0 = 'http.extraheader'
        env.GIT_CONFIG_VALUE_0 = `AUTHORIZATION: basic ${basic}`
      }
    }
    return env
  }

  private async git(
    args: string[],
    options: { cwd?: string; withAuth?: boolean; timeoutMs?: number } = {},
  ): Promise<string> {
    const cwd = options.cwd ?? this.repoDir
    const { stdout } = await execFileAsync(this.gitBin, ['-C', cwd, ...args], {
      env: this.gitEnv(options.withAuth === true),
      timeout: options.timeoutMs ?? 20_000,
      maxBuffer: 8 << 20,
    })
    return stdout
  }

  private syncRemoteOriginUrl(): void {
    if (!this.config.repoUrl || !existsSync(join(this.repoDir, '.git'))) return
    void this.git(['remote', 'set-url', 'origin', this.config.repoUrl]).catch(() => {
      void this.git(['remote', 'add', 'origin', this.config.repoUrl as string]).catch(() => {})
    })
  }

  private async ensureLocalRepo(): Promise<void> {
    mkdirSync(this.repoDir, { recursive: true })
    if (!existsSync(join(this.repoDir, '.git'))) {
      await this.git(['init', '-b', this.config.branch], { cwd: this.repoDir })
    }
    await this.git(['config', 'user.name', `Aico (${this.config.personId})`])
    await this.git(['config', 'user.email', `${this.config.personId}@aico.local`])
    if (this.config.repoUrl) {
      let existingOrigin = ''
      try {
        existingOrigin = (await this.git(['remote', 'get-url', 'origin'])).trim()
      } catch {
        existingOrigin = ''
      }
      if (!existingOrigin) {
        await this.git(['remote', 'add', 'origin', this.config.repoUrl])
      } else if (existingOrigin !== this.config.repoUrl) {
        await this.git(['remote', 'set-url', 'origin', this.config.repoUrl])
      }
    }
  }

  private async hasHeadCommit(): Promise<boolean> {
    try {
      await this.git(['rev-parse', '--verify', 'HEAD'])
      return true
    } catch {
      return false
    }
  }

  private async hasPendingPush(): Promise<boolean> {
    if (!(await this.hasHeadCommit())) return false
    try {
      const ahead = (
        await this.git(['rev-list', '--count', `origin/${this.config.branch}..HEAD`])
      ).trim()
      return Number(ahead) > 0
    } catch {
      // Remote tracking branch doesn't exist yet, so our local commits are pending push.
      return true
    }
  }

  private async stageAndCommit(relPaths: string[], message: string): Promise<boolean> {
    await this.ensureLocalRepo()
    await this.git(['add', '--', ...relPaths])
    const status = (await this.git(['status', '--porcelain=v1'])).trim()
    if (!status) return false
    await this.git(['commit', '-m', message])
    this.pendingPush = true
    return true
  }

  /**
   * Perform one calm, serialized pull + rebase + push cycle against the configured
   * private `aico-collab-state` repo. Never throws on network/offline errors and
   * never raises phone/tray alerts.
   */
  async syncNow(): Promise<CollabStateSyncStatus> {
    if (this.inFlight) return this.inFlight
    this.inFlight = this.runSyncCycle().finally(() => {
      this.inFlight = null
    })
    return this.inFlight
  }

  private async runSyncCycle(): Promise<CollabStateSyncStatus> {
    if (!this.config.repoUrl) {
      this.state = 'unconfigured'
      this.pendingPush = false
      this.detail = 'Not configured · local only'
      return this.status()
    }

    if (isRemoteHttps(this.config.repoUrl) && !this.secrets.hasSecret(this.config.patLoginName)) {
      this.state = this.pendingPush ? 'stale' : 'off'
      this.detail = `Waiting for ${this.config.patLoginName} in Logins · local state kept`
      return this.status()
    }

    try {
      await this.ensureLocalRepo()
      const branch = this.config.branch

      // 1. Fetch remote state branch (tolerates a brand-new empty remote repo).
      let remoteHasBranch = false
      try {
        await this.git(['fetch', 'origin', branch], { withAuth: true })
        await this.git(['rev-parse', '--verify', `origin/${branch}`])
        remoteHasBranch = true
      } catch (err) {
        const msg = sanitizeGitError(err)
        if (/couldn't find remote ref|remote ref .* does not exist/i.test(msg)) {
          remoteHasBranch = false
        } else {
          throw err
        }
      }

      const nowIso = new Date(this.now()).toISOString()
      this.lastPullAt = nowIso

      // 2. Integrate remote commits cleanly without merge commits.
      const localHasHead = await this.hasHeadCommit()
      if (remoteHasBranch) {
        if (!localHasHead) {
          await this.git(['checkout', '-B', branch, `origin/${branch}`])
        } else {
          try {
            await this.git(['rebase', `origin/${branch}`])
          } catch (rebaseErr) {
            await this.git(['rebase', '--abort']).catch(() => {})
            this.pendingPush = await this.hasPendingPush()
            this.state = 'stale'
            this.detail = `Sync paused (rebase needed): ${sanitizeGitError(rebaseErr)}`
            return this.status()
          }
        }
      }

      // 3. Push any local commits to origin/<branch> (never touching any project repo).
      const pending = await this.hasPendingPush()
      if (pending) {
        await this.git(['push', '-u', 'origin', `HEAD:refs/heads/${branch}`], {
          withAuth: true,
        })
        this.lastPushAt = new Date(this.now()).toISOString()
      }

      this.pendingPush = false
      this.lastSyncAt = new Date(this.now()).toISOString()
      this.state = 'synced'
      this.detail = 'Synced'

      if (this.store) {
        this.ingestReviewsIntoStore(this.store)
      }
      return this.status()
    } catch (err) {
      // Off is just off: offline remote or transient network outage stays calm.
      this.pendingPush = await this.hasPendingPush().catch(() => this.pendingPush)
      this.state = this.pendingPush ? 'stale' : 'off'
      this.detail = this.pendingPush
        ? `Offline · local updates queued (${sanitizeGitError(err)})`
        : `Off · showing last synced state (${sanitizeGitError(err)})`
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

    await this.ensureLocalRepo()
    const relReview = join('reviews', projectId, sha, `${personId}.json`)
    const relWatermark = this.writeWatermarkFile(personId, updatedAt)
    writeJsonAtomic(join(this.repoDir, relReview), record, 0o644)
    await this.stageAndCommit(
      [relReview, relWatermark],
      `review(${projectId}): ${personId} marked ${sha.slice(0, 7)} ${record.status}`,
    )

    if (input.push !== false && this.config.repoUrl) {
      await this.syncNow()
    }
    return record
  }

  /** Read all synced reviews from `reviews/<project>/<sha>/<person>.json`, choosing freshest per change. */
  readReviews(): Map<string, ChangeReviewRow> {
    const reviewsRoot = join(this.repoDir, 'reviews')
    const out = new Map<string, ChangeReviewRow>()
    if (!existsSync(reviewsRoot)) return out

    for (const projectEntry of readdirSync(reviewsRoot, { withFileTypes: true })) {
      if (!projectEntry.isDirectory() || !PROJECT_ID_RE.test(projectEntry.name)) continue
      const projDir = join(reviewsRoot, projectEntry.name)
      for (const shaEntry of readdirSync(projDir, { withFileTypes: true })) {
        if (!shaEntry.isDirectory() || !SHA_RE.test(shaEntry.name)) continue
        const shaDir = join(projDir, shaEntry.name)
        for (const fileEntry of readdirSync(shaDir, { withFileTypes: true })) {
          if (!fileEntry.isFile() || !fileEntry.name.endsWith('.json')) continue
          try {
            const parsed = JSON.parse(
              readFileSync(join(shaDir, fileEntry.name), 'utf8'),
            ) as Partial<SyncedReviewRecord>
            if (
              typeof parsed.project_id !== 'string' ||
              typeof parsed.sha !== 'string' ||
              (parsed.status !== 'needs_review' &&
                parsed.status !== 'reviewed' &&
                parsed.status !== 'none')
            ) {
              continue
            }
            const changeKey = `${parsed.project_id}:${parsed.sha}`
            const row: ChangeReviewRow = {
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
            }
            const prev = out.get(changeKey)
            if (!prev || (Date.parse(row.updated_at) || 0) >= (Date.parse(prev.updated_at) || 0)) {
              out.set(changeKey, row)
            }
          } catch {
            // Skip malformed JSON files gracefully.
          }
        }
      }
    }
    return out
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

  private writeWatermarkFile(personId: string, syncedAt: string): string {
    const rel = join('watermarks', `${personId}.json`)
    const record: SyncedWatermark = {
      schema_version: 1,
      person_id: personId,
      host: this.hostName,
      synced_at: syncedAt,
    }
    writeJsonAtomic(join(this.repoDir, rel), record, 0o644)
    return rel
  }

  async writeWatermark(
    personId?: string,
    syncedAt?: string,
    push = true,
  ): Promise<SyncedWatermark> {
    const id = personId ? normalizePersonId(personId) : this.config.personId
    const at = syncedAt ?? new Date(this.now()).toISOString()
    await this.ensureLocalRepo()
    const rel = this.writeWatermarkFile(id, at)
    await this.stageAndCommit([rel], `watermark(${id}): ${at}`)
    if (push && this.config.repoUrl) await this.syncNow()
    return { schema_version: 1, person_id: id, host: this.hostName, synced_at: at }
  }

  readWatermarks(): Record<string, SyncedWatermark> {
    const dir = join(this.repoDir, 'watermarks')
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
    const personId = options.personId
      ? normalizePersonId(options.personId)
      : entry.person_id
        ? normalizePersonId(entry.person_id)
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
    await this.ensureLocalRepo()
    const relTime = join('people', personId, 'time', `${month}.jsonl`)
    const fullPath = join(this.repoDir, relTime)
    mkdirSync(dirname(fullPath), { recursive: true })
    const existing = existsSync(fullPath) ? readFileSync(fullPath, 'utf8') : ''
    const prefix = existing && !existing.endsWith('\n') ? `${existing}\n` : existing
    writeBufferAtomic(fullPath, `${prefix}${JSON.stringify(normalized)}\n`, 0o644)

    const nowIso = new Date(this.now()).toISOString()
    const relWatermark = this.writeWatermarkFile(personId, nowIso)
    await this.stageAndCommit(
      [relTime, relWatermark],
      `time(${personId}): append ${projectId} ${month}`,
    )
    if (options.push !== false && this.config.repoUrl) {
      await this.syncNow()
    }
    return { month, path: relTime, entry: normalized }
  }

  readTimeEntries(
    filter: { personId?: string; projectId?: string; month?: string } = {},
  ): SyncedTimeEntry[] {
    const peopleDir = join(this.repoDir, 'people')
    if (!existsSync(peopleDir)) return []
    const wantPerson = filter.personId ? normalizePersonId(filter.personId) : null
    const wantProject = filter.projectId ? filter.projectId.trim().toLowerCase() : null
    const wantMonth = filter.month?.trim() || null
    const entries: SyncedTimeEntry[] = []

    for (const personEntry of readdirSync(peopleDir, { withFileTypes: true })) {
      if (!personEntry.isDirectory() || !PERSON_ID_RE.test(personEntry.name)) continue
      if (wantPerson && personEntry.name !== wantPerson) continue
      const timeDir = join(peopleDir, personEntry.name, 'time')
      if (!existsSync(timeDir)) continue
      for (const fileEntry of readdirSync(timeDir, { withFileTypes: true })) {
        if (!fileEntry.isFile() || !fileEntry.name.endsWith('.jsonl')) continue
        const month = fileEntry.name.slice(0, -'.jsonl'.length)
        if (!MONTH_RE.test(month)) continue
        if (wantMonth && month !== wantMonth) continue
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
            entries.push({ ...parsed, person_id: parsed.person_id ?? personEntry.name })
          } catch {
            // Skip malformed JSONL line.
          }
        }
      }
    }
    return entries.sort((a, b) => a.started_at.localeCompare(b.started_at))
  }

  async appendExpense(
    expense: SyncedProjectExpense,
    options: { personId?: string; push?: boolean } = {},
  ): Promise<{ month: string; path: string; expense: SyncedProjectExpense }> {
    const personId = options.personId
      ? normalizePersonId(options.personId)
      : expense.person_id
        ? normalizePersonId(expense.person_id)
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
    await this.ensureLocalRepo()
    const relExpenses = join('people', personId, 'expenses', `${month}.jsonl`)
    const fullPath = join(this.repoDir, relExpenses)
    mkdirSync(dirname(fullPath), { recursive: true })
    const existing = existsSync(fullPath) ? readFileSync(fullPath, 'utf8') : ''
    const prefix = existing && !existing.endsWith('\n') ? `${existing}\n` : existing
    writeBufferAtomic(fullPath, `${prefix}${JSON.stringify(normalized)}\n`, 0o644)

    const nowIso = new Date(this.now()).toISOString()
    const relWatermark = this.writeWatermarkFile(personId, nowIso)
    await this.stageAndCommit(
      [relExpenses, relWatermark],
      `expense(${personId}): append ${projectId} ${month}`,
    )
    if (options.push !== false && this.config.repoUrl) {
      await this.syncNow()
    }
    return { month, path: relExpenses, expense: normalized }
  }

  readExpenses(
    filter: { personId?: string; projectId?: string; month?: string } = {},
  ): SyncedProjectExpense[] {
    const peopleDir = join(this.repoDir, 'people')
    if (!existsSync(peopleDir)) return []
    const wantPerson = filter.personId ? normalizePersonId(filter.personId) : null
    const wantProject = filter.projectId ? filter.projectId.trim().toLowerCase() : null
    const wantMonth = filter.month?.trim() || null
    const expenses: SyncedProjectExpense[] = []

    for (const personEntry of readdirSync(peopleDir, { withFileTypes: true })) {
      if (!personEntry.isDirectory() || !PERSON_ID_RE.test(personEntry.name)) continue
      if (wantPerson && personEntry.name !== wantPerson) continue
      const expDir = join(peopleDir, personEntry.name, 'expenses')
      if (!existsSync(expDir)) continue
      for (const fileEntry of readdirSync(expDir, { withFileTypes: true })) {
        if (!fileEntry.isFile() || !fileEntry.name.endsWith('.jsonl')) continue
        const month = fileEntry.name.slice(0, -'.jsonl'.length)
        if (!MONTH_RE.test(month)) continue
        if (wantMonth && month !== wantMonth) continue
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
            expenses.push({ ...parsed, person_id: parsed.person_id ?? personEntry.name })
          } catch {
            // Skip malformed JSONL line.
          }
        }
      }
    }
    return expenses.sort((a, b) => a.incurred_on.localeCompare(b.incurred_on))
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

    await this.ensureLocalRepo()
    const relPath = join('invoices', projectId, `${invoiceId}.json`)
    const fullPath = join(this.repoDir, relPath)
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
    await this.stageAndCommit([relPath], `invoice(${projectId}): issue ${invoiceId}`)
    if (options.push !== false && this.config.repoUrl) {
      await this.syncNow()
    }
    return { path: relPath, snapshot: frozen }
  }

  readInvoices(projectIdFilter?: string): SyncedInvoiceSnapshot[] {
    const root = join(this.repoDir, 'invoices')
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

    await this.ensureLocalRepo()
    const relPath = join('mockups', projectId, filename)
    const fullPath = join(this.repoDir, relPath)
    writeBufferAtomic(fullPath, buf, 0o644)
    await this.stageAndCommit([relPath], `mockup(${projectId}): update ${filename}`)
    if (options.push !== false && this.config.repoUrl) {
      await this.syncNow()
    }
    return {
      project_id: projectId,
      filename,
      relative_path: relPath,
      ext,
      bytes: buf.byteLength,
      updated_at: new Date(this.now()).toISOString(),
    }
  }

  listMockups(projectIdFilter?: string): SyncedMockupAsset[] {
    const root = join(this.repoDir, 'mockups')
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

    await this.ensureLocalRepo()
    const relPath = join('secrets', `${projectId}.env.age`)
    writeBufferAtomic(join(this.repoDir, relPath), ciphertext, 0o644)
    await this.stageAndCommit([relPath], `secrets(${projectId}): update encrypted .env`)
    if (options.push !== false && this.config.repoUrl) {
      await this.syncNow()
    }
    return { path: relPath, recipients: recipients.length }
  }

  async decryptProjectEnv(
    projectIdRaw: string,
    options: { privateKey?: string } = {},
  ): Promise<string> {
    const projectId = projectIdRaw.trim().toLowerCase()
    if (!PROJECT_ID_RE.test(projectId)) throw new Error(`Invalid project id "${projectId}"`)
    const encryptedPath = join(this.repoDir, 'secrets', `${projectId}.env.age`)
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
