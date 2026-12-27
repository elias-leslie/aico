import { execFile, execFileSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { contextDbPath } from '@aico/context'
import type { MachineHealth } from '@aico/shared/backup-targets'
import { openPrivateDb } from '@aico/store'
import { HttpError } from './tether'
import { PERSONAL_WORKSTATION_HOSTS } from './users'

const execFileAsync = promisify(execFile)

export type AicoUpdateMode = 'disabled' | 'manual' | 'auto' | 'pinned'
export type AicoReleaseState =
  | 'Disabled'
  | 'Current'
  | 'Ready to update'
  | 'Pinned'
  | 'Deferred'
  | 'Offline'
  | 'Fault'
export type AicoInstallKind = 'workstation' | 'collab-guest' | 'standby'
export type PeerDriftState =
  | 'current'
  | 'checking'
  | 'behind'
  | 'different'
  | 'ahead'
  | 'pinned'
  | 'deferred'
  | 'offline'
  | 'stale'
  | 'unknown'

export interface AicoTeamBaselineStatus {
  version: number | null
  latestVersion: number | null
  projects: string[]
  preservedCount: number
  toolkitHash: string | null
}

export type AicoReleaseAction =
  | 'check'
  | 'update'
  | 'rollback'
  | 'install-when-idle'
  | 'cancel-install'

export interface AicoReleaseOp {
  id: string
  action: AicoReleaseAction
  startedAt: string
  finishedAt?: string | null
  status: 'running' | 'done' | 'failed'
  detail?: string
}

/** Returned by GET /api/collab/release (and POST /api/collab/release/mode). Backward-compatible with existing fields. */
export interface AicoReleaseStatus {
  platform: string
  /** Type only. The release configuration, repository and login paths stay local. */
  source?: 'directory' | 'github' | 'unconfigured' | 'unknown'
  enabled: boolean
  installKind: AicoInstallKind
  managedByWorkstation?: true
  mode: AicoUpdateMode
  state: AicoReleaseState
  /** Signed release id (e.g. "3-abcd1234ef56") if enrolled & activated, else null. */
  installed: string | null
  /** Real 40-char Git source SHA of the running Aico release (never synthetic bundle SHA). */
  installedCommit: string | null
  /** Separate CLI build and peer-release.sh target when they differ from the web build. */
  toolsCommit?: string
  syncCommit?: string | null
  installedSequence: number | null
  available: string | null
  availableCommit: string | null
  availableDigest: string | null
  queuedInstall: { id: string; digest: string } | null
  /** Local owner-only pin note (<=160 chars, never exported over collaborator /sync/hello). */
  pinReason: string | null
  pinnedVersion: string | null
  canRollback: boolean
  busySessions: number
  supportsLiveUpdate?: boolean
  detail: string
  checkedAt: string | null
  team: AicoTeamBaselineStatus | null
  activeOp: AicoReleaseOp | null
}

/**
 * Bounded, sanitized optional metadata advertised on authenticated /sync/hello (NEVER public /health).
 * Omitted by fa6413c5 peers -> receiver treats as unknown.
 * PRIVACY: NEVER includes pinReason, project lists, local paths, credentials, or private memories.
 */
export interface PeerReleaseSnapshot {
  localChannel?: true
  /** When the guest checked its release source, independent of the link. */
  checkedAt?: string
  commit: string | null
  sequence: number | null
  teamVersion: number | null
  mode: AicoUpdateMode
  state: AicoReleaseState
  available?: string | null
}

export interface LinkedPeerOp {
  id: string
  startedAt: string
  finishedAt?: string
  status: 'running' | 'done' | 'failed' | 'skipped'
  detail?: string
}

export interface LinkedPeerRelease {
  localChannel?: true
  health?: MachineHealth<PeerReleaseSnapshot>
  name: string
  hostname: string | null
  kind: 'workstation' | 'standby' | 'hosted-guest' | 'collaborator-vm' | 'worker'
  online: boolean
  hostState: 'connected' | 'connecting' | 'offline' | 'powered_off' | 'identity_changed' | 'unknown'
  /** True ONLY for owner-managed hosts (standby, hosted guest, owned worker); false for independent collab VMs. */
  managedByOwner: boolean
  canRemoteUpdate: boolean
  drift: PeerDriftState
  installedCommit: string | null
  installedSequence: number | null
  teamVersion: number | null
  mode: AicoUpdateMode | null
  /** Shown only for this host or owner-managed hosts when known; never exported to/from external collaborators. */
  pinReason: string | null
  available: string | null
  observedAt: string | null
  checkedAt?: string
  detail: string
  activeOp: LinkedPeerOp | null
}

export interface LinkedPeersResponse {
  local: {
    health?: MachineHealth<PeerReleaseSnapshot>
    name: string
    commit: string | null
    sequence: number | null
    teamVersion: number | null
    mode: AicoUpdateMode
  }
  peers: LinkedPeerRelease[]
}

export type SystemdRunner = (command: string, argv: readonly string[]) => Promise<void>

export interface CollabReleaseStatusOptions {
  hostName?: string
  standby?: boolean
  dataDir?: string
  busySessions?: number
  installedCommit?: string | null
  teamBaselineFile?: string
}

export interface CollabReleaseOpOptions extends CollabReleaseStatusOptions {
  home?: string
  now?: () => number
  updaterPath?: string
  runSystemd?: SystemdRunner
  digest?: unknown
  /** Recheck a delegated request after any asynchronous preflight. */
  authorize?: () => void
  /** Optional injectable daemon-reload seam for unit migration tests. */
  reloadDaemon?: (command: string, argv: readonly string[]) => void
  /** Optional unit-liveness check (returns false only when definitely dead after crash/reboot). */
  isUnitActive?: (unit: string) => Promise<boolean>
}

export interface PeerReleaseDispatchOptions {
  home?: string
  hostName: string
  standby?: boolean
  fleetConfigPath: string
  fleetAllowlistPath: string
  hostsFile?: string
  now?: () => number
  peerReleaseScriptPath?: string
  runSystemd?: SystemdRunner
  isUnitActive?: (unit: string) => Promise<boolean>
  tetherHosts?: readonly TetherHostLike[]
  syncPeers?: readonly SyncPeerLike[]
}

export interface TetherHostLike {
  name: string
  release?: PeerReleaseSnapshot
  releaseObservedAt?: number
  hostname?: string | null
  ssh?: string
  state?: string
  peerHub?: boolean
  pinned?: boolean
}

export interface SyncPeerLike {
  name: string
  host: string | null
  state: 'ok' | 'down' | 'paused' | 'error' | 'waiting'
  lastSyncAt: number | null
  standby?: boolean
  buildMismatch?: boolean
  release?: PeerReleaseSnapshot
  releaseObservedAt?: number | null
}

const VALID_MODES = new Set<AicoUpdateMode>(['disabled', 'manual', 'auto', 'pinned'])
const VALID_STATES = new Set<AicoReleaseState>([
  'Disabled',
  'Current',
  'Ready to update',
  'Pinned',
  'Deferred',
  'Offline',
  'Fault',
])
const COMMIT_RE = /^[0-9a-f]{40}$/
const DIGEST_RE = /^[0-9a-f]{64}$/
const RELEASE_ID_RE = /^(\d+)-[0-9a-f]{12}$/
const AVAILABLE_RE = /^[A-Za-z0-9._-]{1,64}$/
const HOST_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/
const SSH_ALIAS_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
const MAX_PIN_REASON_LEN = 160
const MAX_DETAIL_LEN = 240
const STALE_RELEASE_MS = 24 * 60 * 60 * 1000
const SECRET_PATTERN =
  /(?:gh[pousr]_[A-Za-z0-9_]{10,}|github_pat_[A-Za-z0-9_]{10,}|sk-[A-Za-z0-9_-]{16,}|AKIA[0-9A-Z]{16}|-----BEGIN [A-Z ]*PRIVATE KEY-----|\bBearer\s+[A-Za-z0-9._-]{16,})/i

const SERVICE_UNIT_CONTENT = `[Unit]
Description=Check signed Collab Aico releases
After=network-online.target tether@default.service aico-web.service
[Service]
Type=oneshot
Environment=PATH=%h/.local/bin:/usr/local/bin:/usr/bin:/bin
ExecStart=/usr/bin/python3 %h/.local/lib/aico/collab/updater.py timer
`

function stateDirOf(home: string): string {
  return join(home, '.local/state/aico/collab-release')
}

function configDirOf(home: string): string {
  return join(home, '.config/aico')
}

function pinFileOf(home: string): string {
  return join(configDirOf(home), 'release-pin.json')
}

function modeFileOf(home: string): string {
  return join(stateDirOf(home), 'mode.json')
}

function opFileOf(home: string): string {
  return join(stateDirOf(home), 'op.json')
}

function peerOpFileOf(home: string, host: string): string {
  return join(stateDirOf(home), 'peer-ops', `${host}.json`)
}

function text(value: unknown): string | null {
  return typeof value === 'string' ? value : null
}

function stripControlChars(raw: string): string {
  let out = ''
  let prevSpace = false
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i)
    if (code < 32 || code === 127) {
      if (!prevSpace) {
        out += ' '
        prevSpace = true
      }
    } else {
      out += raw[i]
      prevSpace = false
    }
  }
  return out.trim()
}

function sanitizeDetail(raw: string | null | undefined, fallback = ''): string {
  if (!raw) return fallback
  const cleaned = stripControlChars(raw)
  if (!cleaned || SECRET_PATTERN.test(cleaned)) return fallback
  return cleaned.slice(0, MAX_DETAIL_LEN)
}

function writeJsonAtomic(path: string, value: unknown, mode = 0o600): void {
  mkdirSync(dirname(path), { recursive: true })
  const tmp = `${path}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode })
  renameSync(tmp, path)
}

function parseSequence(releaseId: string | null): number | null {
  if (!releaseId) return null
  const match = RELEASE_ID_RE.exec(releaseId)
  return match ? Number(match[1]) : null
}

function releaseCheckTime(value: unknown): string | undefined {
  if (typeof value !== 'string') return
  const time = Date.parse(value)
  return Number.isFinite(time) ? new Date(time).toISOString() : undefined
}

/** Validate and bound a `PeerReleaseSnapshot` so pinReason, paths, projects, and secrets can NEVER cross `/sync/hello`. */
export function sanitizePeerReleaseSnapshot(raw: unknown): PeerReleaseSnapshot | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const rec = raw as Record<string, unknown>
  const checkedAt = releaseCheckTime(rec.checkedAt)
  if (typeof rec.mode !== 'string' || !VALID_MODES.has(rec.mode as AicoUpdateMode)) return undefined
  if (typeof rec.state !== 'string' || !VALID_STATES.has(rec.state as AicoReleaseState)) {
    return undefined
  }
  const commit = typeof rec.commit === 'string' && COMMIT_RE.test(rec.commit) ? rec.commit : null
  const sequence =
    typeof rec.sequence === 'number' && Number.isSafeInteger(rec.sequence) && rec.sequence > 0
      ? rec.sequence
      : null
  const teamVersion =
    typeof rec.teamVersion === 'number' &&
    Number.isSafeInteger(rec.teamVersion) &&
    rec.teamVersion >= 0
      ? rec.teamVersion
      : null
  const available =
    rec.available === null
      ? null
      : typeof rec.available === 'string' && AVAILABLE_RE.test(rec.available)
        ? rec.available
        : undefined
  return {
    commit,
    sequence,
    teamVersion,
    mode: rec.mode as AicoUpdateMode,
    state: rec.state as AicoReleaseState,
    ...(checkedAt && { checkedAt }),
    ...(rec.localChannel === true && { localChannel: true }),
    ...(available !== undefined ? { available } : {}),
  }
}

/** Build a strictly sanitized `/sync/hello` snapshot from a full local `AicoReleaseStatus`. */
export function toPeerReleaseSnapshot(status: AicoReleaseStatus): PeerReleaseSnapshot {
  const checkedAt = releaseCheckTime(status.checkedAt)
  return {
    commit:
      status.installedCommit && COMMIT_RE.test(status.installedCommit)
        ? status.installedCommit
        : null,
    sequence: status.installedSequence,
    teamVersion: status.team?.version ?? null,
    mode: status.mode,
    state: status.state,
    ...(checkedAt && { checkedAt }),
    ...(!status.managedByWorkstation && status.source === 'directory' && { localChannel: true }),
    ...(status.available && AVAILABLE_RE.test(status.available)
      ? { available: status.available }
      : {}),
  }
}

function validatePinReason(raw: unknown): string | null {
  if (raw === undefined || raw === null) return null
  if (typeof raw !== 'string') throw new HttpError(422, 'Pin reason must be plain text')
  const trimmed = raw.trim()
  if (!trimmed) return null
  if (trimmed.length > MAX_PIN_REASON_LEN) {
    throw new HttpError(422, `Pin reason must be at most ${MAX_PIN_REASON_LEN} characters`)
  }
  for (let i = 0; i < trimmed.length; i += 1) {
    const code = trimmed.charCodeAt(i)
    if (code < 32 || code === 127) {
      throw new HttpError(
        422,
        'Pin reason must be single-line plain text without control characters',
      )
    }
  }
  if (SECRET_PATTERN.test(trimmed)) {
    throw new HttpError(422, 'Pin reason must not contain tokens or private keys')
  }
  return trimmed
}

interface PinState {
  mode: AicoUpdateMode
  pinned: boolean
  corrupt: boolean
  pinReason: string | null
  pinnedVersion: string | null
}

function readLocalPinState(home: string, enabled: boolean): PinState {
  let pinCorrupt = false
  let pinActive = false
  let pinReason: string | null = null
  let pinnedVersion: string | null = null

  const pinPath = pinFileOf(home)
  try {
    const stat = lstatSync(pinPath)
    if (!stat.isFile()) {
      pinCorrupt = true
    } else {
      const parsed: unknown = JSON.parse(readFileSync(pinPath, 'utf8'))
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        pinCorrupt = true
      } else {
        const rec = parsed as Record<string, unknown>
        if (typeof rec.pinned !== 'boolean') {
          pinCorrupt = true
        } else if (rec.pinned) {
          pinActive = true
          if (typeof rec.reason === 'string') {
            pinReason = sanitizeDetail(rec.reason).slice(0, MAX_PIN_REASON_LEN) || null
          }
          if (typeof rec.version === 'string' && rec.version.trim()) {
            pinnedVersion = rec.version.trim().slice(0, 64)
          }
        }
      }
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      pinCorrupt = true
    }
  }

  let modeDoc: Record<string, unknown> | null = null
  let modeCorrupt = false
  const modePath = modeFileOf(home)
  try {
    const stat = lstatSync(modePath)
    if (!stat.isFile()) {
      modeCorrupt = true
    } else {
      const parsed: unknown = JSON.parse(readFileSync(modePath, 'utf8'))
      if (
        !parsed ||
        typeof parsed !== 'object' ||
        Array.isArray(parsed) ||
        !['auto', 'manual', 'pinned'].includes(String((parsed as Record<string, unknown>).mode))
      ) {
        modeCorrupt = true
      } else {
        modeDoc = parsed as Record<string, unknown>
      }
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      modeCorrupt = true
    }
  }

  const corrupt = pinCorrupt || modeCorrupt
  if (modeDoc?.mode === 'pinned') {
    pinActive = true
    if (pinReason === null && typeof modeDoc.pinReason === 'string') {
      pinReason = sanitizeDetail(modeDoc.pinReason).slice(0, MAX_PIN_REASON_LEN) || null
    }
    if (pinnedVersion === null && typeof modeDoc.pinnedVersion === 'string') {
      pinnedVersion = modeDoc.pinnedVersion.trim().slice(0, 64) || null
    }
  }

  let mode: AicoUpdateMode
  if (corrupt || pinActive) {
    mode = 'pinned'
  } else if (!enabled) {
    mode = 'disabled'
  } else if (modeDoc && (modeDoc.mode === 'auto' || modeDoc.mode === 'manual')) {
    mode = modeDoc.mode
  } else {
    // Migration compatibility: already-enrolled guest without mode.json preserves auto mode.
    mode = 'auto'
  }

  return { mode, pinned: pinActive || corrupt, corrupt, pinReason, pinnedVersion }
}

function readReleaseMetaCommit(root: string): string | null {
  try {
    const metaPath = join(root, 'release-meta.json')
    if (!existsSync(metaPath)) return null
    const parsed = JSON.parse(readFileSync(metaPath, 'utf8')) as { sourceCommit?: unknown }
    if (typeof parsed.sourceCommit === 'string' && COMMIT_RE.test(parsed.sourceCommit)) {
      return parsed.sourceCommit
    }
  } catch {
    // Display metadata only; ignore unreadable/corrupt meta file.
  }
  return null
}

function installedWebCommit(home: string): string | null {
  const root = join(home, '.local/lib/aico')
  try {
    const web = realpathSync(join(root, 'web/current'))
    const release = dirname(dirname(dirname(web)))
    const commit = basename(release)
    if (web !== join(release, 'packages/web-frontend/out')) return null
    if (dirname(release) === join(root, 'collab/releases')) return readReleaseMetaCommit(release)
    return COMMIT_RE.test(commit) && dirname(release) === realpathSync(join(root, 'releases'))
      ? commit
      : null
  } catch {
    return null
  }
}

function signedActivation(home: string) {
  const doc = readJsonSafe<Record<string, unknown> | null>(
    join(stateDirOf(home), 'active.json'),
    null,
  )
  const current = doc?.current
  return {
    signed:
      current && typeof current === 'object' && !Array.isArray(current)
        ? (current as Record<string, unknown>)
        : null,
    previous: Boolean(doc && Object.hasOwn(doc, 'previous')),
  }
}

// Match scripts/collab-release.py. A signed install links ops through
// collab/current. Only the managed installer points it at releases/<commit>.
function hostedCommit(home: string, signed: boolean): string | null {
  const root = join(home, '.local/lib/aico')
  try {
    if (
      !signed &&
      (existsSync(join(stateDirOf(home), 'pending.json')) ||
        !lstatSync(join(root, 'collab/current')).isSymbolicLink())
    )
      return null
    const ops = realpathSync(join(root, 'ops'))
    const commit = basename(ops)
    return COMMIT_RE.test(commit) &&
      dirname(ops) === realpathSync(join(root, 'releases')) &&
      lstatSync(ops).isDirectory()
      ? commit
      : null
  } catch {
    return null
  }
}

function resolveInstalledCommit(
  home: string,
  activeCurrent: Record<string, unknown> | null,
  override?: string | null,
): string | null {
  if (override && COMMIT_RE.test(override)) return override
  const fromActive = text(activeCurrent?.commit)
  if (fromActive && COMMIT_RE.test(fromActive)) return fromActive

  const collabCurrent = join(home, '.local/lib/aico/collab/current')
  const fromCollabMeta = readReleaseMetaCommit(collabCurrent)
  if (fromCollabMeta) return fromCollabMeta

  const opsLink = join(home, '.local/lib/aico/ops')
  try {
    if (existsSync(opsLink)) {
      const resolved = realpathSync(opsLink)
      const fromOpsMeta = readReleaseMetaCommit(resolved)
      if (fromOpsMeta) return fromOpsMeta
      const dirName = basename(resolved)
      if (COMMIT_RE.test(dirName)) return dirName
    }
  } catch {
    // Unresolved ops link.
  }

  return null
}

// A frontend-only deploy can advance .accepted without touching ops. With
// no marker peer-release.sh uses aico-web's WorkingDirectory.
function peerReleaseCommit(home: string): string | null {
  const releases = join(home, '.local/lib/aico/releases')
  try {
    const marker = join(releases, '.accepted')
    const accepted = existsSync(marker) ? readFileSync(marker, 'utf8').replace(/\s/g, '') : ''
    if (accepted) return COMMIT_RE.test(accepted) ? accepted : null
    const cwd = process.cwd()
    const commit = basename(dirname(dirname(cwd)))
    if (
      COMMIT_RE.test(commit) &&
      cwd === join(realpathSync(releases), commit, 'packages/web-server')
    )
      return commit
  } catch {
    // No verifiable deployment target on this installation.
  }
  return null
}

function detectInstallKind(home: string, options: CollabReleaseStatusOptions): AicoInstallKind {
  if (options.standby === true) return 'standby'
  const host = options.hostName?.trim().toLowerCase() ?? ''
  if (
    host.startsWith('collab-') ||
    existsSync(join(home, '.config/aico/collab-release.json')) ||
    existsSync(join(home, '.local/lib/aico/collab/current'))
  ) {
    return 'collab-guest'
  }
  return 'workstation'
}

function readBundledTeamBaselineVersion(home: string, explicitPath?: string): number | null {
  const candidates = [
    ...(explicitPath ? [explicitPath] : []),
    join(home, '.local/lib/aico/ops/packages/context/src/team-baseline.json'),
    join(home, '.local/lib/aico/collab/current/packages/context/src/team-baseline.json'),
    fileURLToPath(new URL('../../context/src/team-baseline.json', import.meta.url)),
  ]
  for (const path of candidates) {
    try {
      if (!existsSync(path)) continue
      const parsed = JSON.parse(readFileSync(path, 'utf8')) as { version?: unknown }
      if (typeof parsed.version === 'number' && Number.isSafeInteger(parsed.version)) {
        return parsed.version
      }
    } catch {
      // Try next candidate.
    }
  }
  return null
}

function readToolkitHash(home: string): string | null {
  const base = join(home, '.local/share/aico/collab-toolkit')
  for (const manifestPath of [join(base, 'manifest.json'), join(base, 'current/manifest.json')]) {
    try {
      if (existsSync(manifestPath)) {
        return createHash('sha256').update(readFileSync(manifestPath)).digest('hex')
      }
    } catch {
      // Try next path.
    }
  }
  try {
    const installedPath = join(base, 'installed.json')
    if (existsSync(installedPath)) {
      const history = JSON.parse(readFileSync(installedPath, 'utf8')) as unknown
      if (Array.isArray(history) && history.length > 0) {
        const last = history[history.length - 1] as { id?: unknown }
        if (typeof last?.id === 'string' && /^[0-9a-f]{16,64}$/.test(last.id)) {
          return last.id
        }
      }
    }
  } catch {
    // Toolkit not installed.
  }
  return null
}

/**
 * Strictly read-only team baseline summary: reads ONLY the `team.baseline` receipt from
 * the context store, the bundled `team-baseline.json` version, and the local toolkit manifest hash.
 * NEVER reads personal memories, prompts, roles, or launch rows.
 */
function readTeamBaselineStatus(
  home: string,
  dataDir?: string,
  teamBaselineFile?: string,
): AicoTeamBaselineStatus | null {
  let version: number | null = null
  const projects: string[] = []
  let preservedCount = 0

  const resolvedDataDir = dataDir ?? join(home, '.local/state/aico')
  const dbPath = contextDbPath(resolvedDataDir)
  if (existsSync(dbPath)) {
    try {
      const db = openPrivateDb(dbPath, { readOnly: true })
      try {
        const row = db.prepare("SELECT value FROM settings WHERE key = 'team.baseline'").get() as
          | { value?: unknown }
          | undefined
        if (typeof row?.value === 'string') {
          const receipt = JSON.parse(row.value) as {
            projects?: Record<string, { project?: unknown; version?: unknown }>
            items?: Record<string, { version?: unknown }>
            preserved?: unknown[]
            preservedCount?: unknown
          }
          if (receipt.projects && typeof receipt.projects === 'object') {
            for (const entry of Object.values(receipt.projects)) {
              if (!entry || typeof entry !== 'object') continue
              if (typeof entry.project === 'string' && entry.project.trim()) {
                projects.push(entry.project.trim())
              }
              if (typeof entry.version === 'number' && Number.isSafeInteger(entry.version)) {
                version = version === null ? entry.version : Math.max(version, entry.version)
              }
            }
          }
          if (
            typeof receipt.preservedCount === 'number' &&
            Number.isSafeInteger(receipt.preservedCount)
          ) {
            preservedCount = Math.max(0, receipt.preservedCount)
          } else if (Array.isArray(receipt.preserved)) {
            preservedCount = receipt.preserved.length
          } else if (version !== null && receipt.items && typeof receipt.items === 'object') {
            const installedVersion = version
            preservedCount = Object.values(receipt.items).filter(
              (item) =>
                item &&
                typeof item === 'object' &&
                typeof item.version === 'number' &&
                item.version < installedVersion,
            ).length
          }
        }
      } finally {
        db.close()
      }
    } catch {
      // Missing table or unreadable context store leaves team receipt absent.
    }
  }

  const toolkitHash = readToolkitHash(home)
  if (version === null && projects.length === 0 && toolkitHash === null) {
    return null
  }
  const latestVersion = readBundledTeamBaselineVersion(home, teamBaselineFile)
  return {
    version,
    latestVersion,
    projects: [...new Set(projects)].sort((a, b) => a.localeCompare(b)),
    preservedCount,
    toolkitHash,
  }
}

function readActiveOp(home: string): AicoReleaseOp | null {
  const path = opFileOf(home)
  try {
    if (!existsSync(path) || lstatSync(path).isSymbolicLink()) return null
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    const id = text(parsed.id)
    const action = text(parsed.action)
    const startedAt = text(parsed.startedAt)
    const status = text(parsed.status)
    if (
      !id ||
      !startedAt ||
      (action !== 'check' &&
        action !== 'update' &&
        action !== 'rollback' &&
        action !== 'install-when-idle' &&
        action !== 'cancel-install') ||
      (status !== 'running' && status !== 'done' && status !== 'failed')
    ) {
      return null
    }
    const finishedAt =
      parsed.finishedAt === null
        ? null
        : typeof parsed.finishedAt === 'string'
          ? parsed.finishedAt
          : undefined
    const detail = typeof parsed.detail === 'string' ? sanitizeDetail(parsed.detail) : undefined
    return {
      id: id.slice(0, 64),
      action,
      startedAt,
      ...(finishedAt !== undefined ? { finishedAt } : {}),
      status,
      ...(detail ? { detail } : {}),
    }
  } catch {
    return null
  }
}

function readQueuedInstall(home: string): AicoReleaseStatus['queuedInstall'] {
  const path = join(stateDirOf(home), 'queued-install.json')
  try {
    if (!lstatSync(path).isFile()) return null
    const { id, digest } = JSON.parse(readFileSync(path, 'utf8'))
    if (
      typeof id === 'string' &&
      RELEASE_ID_RE.test(id) &&
      typeof digest === 'string' &&
      DIGEST_RE.test(digest)
    ) {
      return { id, digest }
    }
  } catch {
    // Absent or unreadable queue.
  }
  return null
}

function readPeerOp(home: string, host: string): LinkedPeerOp | null {
  if (!HOST_NAME_RE.test(host)) return null
  const path = peerOpFileOf(home, host)
  try {
    if (!existsSync(path) || lstatSync(path).isSymbolicLink()) return null
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    const id = text(parsed.id)
    const startedAt = text(parsed.startedAt)
    const status = text(parsed.status)
    if (
      !id ||
      !startedAt ||
      (status !== 'running' && status !== 'done' && status !== 'failed' && status !== 'skipped')
    ) {
      return null
    }
    const finished = Date.parse(text(parsed.finishedAt) ?? '')
    const detail = typeof parsed.detail === 'string' ? sanitizeDetail(parsed.detail) : undefined
    return {
      id: id.slice(0, 64),
      startedAt,
      ...(Number.isFinite(finished) ? { finishedAt: new Date(finished).toISOString() } : {}),
      status,
      ...(detail ? { detail } : {}),
    }
  } catch {
    return null
  }
}

// The updater owns the channel. Opening Settings never starts a check, reads
// its credentials, or mistakes a stale result for an enabled subscription.
// Mirror scripts/collab-release.py validate() without reading any login files.
const ed25519 = Buffer.from('302a300506032b6570032100', 'hex')
function signingKey(key: unknown) {
  if (typeof key !== 'string') return false
  const raw = Buffer.from(key, 'base64')
  return (
    raw.length === ed25519.length + 32 &&
    raw.subarray(0, ed25519.length).equals(ed25519) &&
    raw.toString('base64') === key
  )
}

function releaseSource(path: string): { kind: AicoReleaseStatus['source']; digest?: string } {
  if (!existsSync(path)) return { kind: 'unconfigured' }
  try {
    const raw = readFileSync(path)
    const config = JSON.parse(raw.toString('utf8'))
    const { keys, directory, repository, ghConfigDir } = config
    if (
      !Array.isArray(keys) ||
      !keys.length ||
      keys.length > 4 ||
      new Set(keys).size !== keys.length ||
      !keys.every(signingKey)
    )
      return { kind: 'unknown' }
    const count = Object.keys(config).length
    const digest = createHash('sha256').update(raw).digest('hex')
    if (count === 2 && typeof directory === 'string' && isAbsolute(directory))
      return { kind: 'directory', digest }
    if (
      count === 3 &&
      typeof repository === 'string' &&
      /^[\w-]+\/[\w-][\w.-]*$/.test(repository) &&
      typeof ghConfigDir === 'string' &&
      isAbsolute(ghConfigDir)
    )
      return { kind: 'github', digest }
  } catch {
    // Malformed or unreadable source. Never surface configuration contents.
  }
  return { kind: 'unknown' }
}

export function collabReleaseStatus(
  home = homedir(),
  options: CollabReleaseStatusOptions = {},
): AicoReleaseStatus {
  const dir = stateDirOf(home)
  const configPath = join(configDirOf(home), 'collab-release.json')
  const platform = `${process.platform}-${process.arch}`
  const installKind = detectInstallKind(home, options)
  const channel = installKind === 'collab-guest' ? releaseSource(configPath) : undefined
  const source = channel?.kind
  const configExists = source ? source !== 'unconfigured' : existsSync(configPath)
  const busySessions = Math.max(0, Math.trunc(options.busySessions ?? 0))
  const team = readTeamBaselineStatus(home, options.dataDir, options.teamBaselineFile)
  const activeOp = readActiveOp(home)

  const { signed, previous } = signedActivation(home)
  const hosted = hostedCommit(home, Boolean(signed))
  const enabled = !hosted && configExists && !existsSync(join(dir, 'disabled'))
  const currentObj = hosted ? null : signed
  const installed = text(currentObj?.id)
  const opsCommit = hosted ?? resolveInstalledCommit(home, currentObj, options.installedCommit)
  const installedCommit =
    !currentObj && !options.installedCommit ? (installedWebCommit(home) ?? opsCommit) : opsCommit
  const syncCommit =
    installKind === 'workstation' && !currentObj && !options.installedCommit
      ? peerReleaseCommit(home)
      : installedCommit
  const rawSeq = currentObj?.sequence
  const installedSequence =
    typeof rawSeq === 'number' && Number.isSafeInteger(rawSeq) && rawSeq > 0
      ? rawSeq
      : parseSequence(installed)
  const canRollback = Boolean(currentObj && previous)
  const pin = readLocalPinState(home, enabled)
  const queuedInstall = enabled ? readQueuedInstall(home) : null

  const base: Omit<
    AicoReleaseStatus,
    'state' | 'detail' | 'available' | 'availableCommit' | 'availableDigest' | 'checkedAt'
  > = {
    platform,
    ...(source ? { source } : {}),
    ...(hosted && { managedByWorkstation: true as const }),
    enabled,
    installKind,
    mode: pin.mode,
    installed,
    installedCommit,
    ...(opsCommit && opsCommit !== installedCommit && { toolsCommit: opsCommit }),
    ...(syncCommit !== installedCommit && { syncCommit }),
    installedSequence,
    pinReason: pin.pinReason,
    pinnedVersion: pin.pinnedVersion,
    canRollback,
    busySessions,
    supportsLiveUpdate: installKind === 'collab-guest' && Boolean(installed),
    queuedInstall: queuedInstall?.id === installed ? null : queuedInstall,
    team,
    activeOp,
  }

  if (pin.corrupt) {
    return {
      ...base,
      state: 'Fault',
      available: null,
      availableCommit: null,
      availableDigest: null,
      checkedAt: null,
      detail: 'Release pin or mode state is malformed or unreadable.',
    }
  }

  let cachedRow: Record<string, unknown> | null = null
  try {
    const statusPath = join(dir, 'status.json')
    if (existsSync(statusPath)) {
      const parsed = JSON.parse(readFileSync(statusPath, 'utf8'))
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        cachedRow = parsed as Record<string, unknown>
      }
    }
  } catch {
    cachedRow = null
  }

  if (hosted || (channel && (!channel.digest || cachedRow?.sourceDigest !== channel.digest)))
    cachedRow = null
  if (enabled && source === 'unknown') {
    return {
      ...base,
      state: 'Fault',
      available: null,
      availableCommit: null,
      availableDigest: null,
      checkedAt: null,
      detail: 'The signed Aico update source is invalid.',
    }
  }
  const cachedAvailable = text(cachedRow?.available)
  const rawAvailCommit = text(cachedRow?.availableCommit)
  const cachedAvailableCommit =
    rawAvailCommit && COMMIT_RE.test(rawAvailCommit) ? rawAvailCommit : null
  const rawAvailDigest = text(cachedRow?.availableDigest)
  const cachedAvailableDigest =
    rawAvailDigest && DIGEST_RE.test(rawAvailDigest) ? rawAvailDigest : null
  const cachedCheckedAt = text(cachedRow?.checkedAt)

  if (pin.pinned) {
    const pinDetail = pin.pinReason ? `Pinned: ${pin.pinReason}` : 'Updates are pinned.'
    const keepCached = cachedRow && text(cachedRow.installed) === installed
    return {
      ...base,
      state: 'Pinned',
      available: enabled && keepCached ? cachedAvailable : null,
      availableCommit: enabled && keepCached ? cachedAvailableCommit : null,
      availableDigest: enabled && keepCached ? cachedAvailableDigest : null,
      checkedAt: enabled && keepCached ? cachedCheckedAt : null,
      detail: pinDetail,
    }
  }

  if (!enabled) {
    return {
      ...base,
      state: 'Disabled',
      available: null,
      availableCommit: null,
      availableDigest: null,
      checkedAt: null,
      detail: hosted
        ? 'The workstation manages Aico updates on this VM.'
        : installKind === 'collab-guest' && !configExists
          ? 'No signed Aico update source is configured on this machine.'
          : 'Automatic updates are off.',
    }
  }

  if (cachedRow) {
    const rowState = text(cachedRow.state)
    if (
      rowState &&
      ['Current', 'Ready to update', 'Deferred', 'Offline', 'Fault'].includes(rowState) &&
      text(cachedRow.installed) === installed &&
      (rowState !== 'Current' || (installed && cachedAvailable === installed)) &&
      (rowState !== 'Ready to update' || cachedAvailable) &&
      (rowState !== 'Deferred' || cachedAvailable || installed)
    ) {
      return {
        ...base,
        state: rowState as AicoReleaseState,
        detail: sanitizeDetail(text(cachedRow.detail)),
        available: cachedAvailable,
        availableCommit: cachedAvailableCommit,
        availableDigest: cachedAvailableDigest,
        checkedAt: cachedCheckedAt,
      }
    }
  }

  return {
    ...base,
    state: 'Fault',
    available: null,
    availableCommit: null,
    availableDigest: null,
    checkedAt: null,
    detail: 'No verified release yet. Check for Aico updates.',
  }
}

export function setAicoReleaseMode(
  input: { mode: unknown; reason?: unknown },
  options: CollabReleaseOpOptions = {},
): AicoReleaseStatus {
  const home = options.home ?? homedir()
  const nowMs = (options.now ?? Date.now)()
  const nowIso = new Date(nowMs).toISOString()

  const rawMode = input.mode
  if (
    rawMode !== 'auto' &&
    rawMode !== 'manual' &&
    rawMode !== 'pinned' &&
    rawMode !== 'disabled'
  ) {
    throw new HttpError(422, 'mode must be "auto", "manual", "pinned", or "disabled"')
  }
  const mode: AicoUpdateMode = rawMode
  const reason = mode === 'pinned' ? validatePinReason(input.reason) : null

  const { digest: sourceDigest } = releaseSource(join(configDirOf(home), 'collab-release.json'))
  const current = collabReleaseStatus(home, options)
  const dir = stateDirOf(home)
  const configExists = existsSync(join(configDirOf(home), 'collab-release.json'))

  if (mode === 'pinned') {
    const pinnedVersion = current.installed ?? current.installedCommit
    writeJsonAtomic(
      pinFileOf(home),
      {
        pinned: true,
        version: pinnedVersion,
        reason,
        updatedAt: nowIso,
      },
      0o600,
    )
    if (configExists || existsSync(modeFileOf(home))) {
      writeJsonAtomic(
        modeFileOf(home),
        {
          mode: 'pinned',
          pinnedVersion,
          pinReason: reason,
          updatedAt: nowIso,
        },
        0o600,
      )
    }
    if (current.enabled) {
      const detail = reason ? `Pinned: ${reason}` : 'Updates are pinned.'
      writeJsonAtomic(
        join(dir, 'status.json'),
        {
          platform: current.platform,
          sourceDigest,
          enabled: true,
          mode: 'pinned',
          state: 'Pinned',
          installed: current.installed,
          installedCommit: current.installedCommit,
          installedSequence: current.installedSequence,
          available: current.available,
          availableCommit: current.availableCommit,
          availableDigest: current.availableDigest,
          pinReason: reason,
          pinnedVersion,
          canRollback: current.canRollback,
          detail,
          checkedAt: current.checkedAt,
        },
        0o600,
      )
      migrateTimerServiceUnit(home, options.reloadDaemon)
    }
    return collabReleaseStatus(home, options)
  }

  if (mode === 'disabled') {
    if (current.enabled) {
      throw new HttpError(
        400,
        'Enrolled channels use auto, manual, or pinned; run st collab-release disable to turn off the channel',
      )
    }
    try {
      unlinkSync(pinFileOf(home))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    try {
      unlinkSync(modeFileOf(home))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    return collabReleaseStatus(home, options)
  }

  // mode === 'auto' | 'manual'
  if (!current.enabled) {
    throw new HttpError(400, 'No signed release channel is configured on this host')
  }
  try {
    unlinkSync(pinFileOf(home))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  writeJsonAtomic(
    modeFileOf(home),
    {
      mode,
      pinnedVersion: null,
      pinReason: null,
      updatedAt: nowIso,
    },
    0o600,
  )
  migrateTimerServiceUnit(home, options.reloadDaemon)

  // Refresh status.json cleanly when transitioning out of Pinned/Fault.
  let nextState: AicoReleaseState = current.state
  let nextDetail = current.detail
  if (current.state === 'Pinned' || current.state === 'Fault') {
    if (current.available && current.available !== current.installed) {
      nextState = 'Ready to update'
      nextDetail =
        mode === 'manual'
          ? 'Switched to manual mode. Newer release is ready to install.'
          : 'Switched to automatic mode. Newer release is ready to install.'
    } else if (current.installed && current.available === current.installed) {
      nextState = 'Current'
      nextDetail = mode === 'manual' ? 'Switched to manual mode.' : 'Switched to automatic mode.'
    } else {
      nextState = 'Fault'
      nextDetail = 'No verified release yet. Check for Aico updates.'
    }
  }
  writeJsonAtomic(
    join(dir, 'status.json'),
    {
      platform: current.platform,
      sourceDigest,
      enabled: true,
      mode,
      state: nextState,
      installed: current.installed,
      installedCommit: current.installedCommit,
      installedSequence: current.installedSequence,
      available: current.available,
      availableCommit: current.availableCommit,
      availableDigest: current.availableDigest,
      pinReason: null,
      pinnedVersion: null,
      canRollback: current.canRollback,
      detail: nextDetail,
      checkedAt: current.checkedAt,
    },
    0o600,
  )
  return collabReleaseStatus(home, options)
}

function migrateTimerServiceUnit(
  home: string,
  reloadDaemon?: (command: string, argv: readonly string[]) => void,
): void {
  const unitPath = join(home, '.config/systemd/user/aico-collab-release.service')
  try {
    if (!existsSync(unitPath)) return
    const current = readFileSync(unitPath, 'utf8')
    if (current === SERVICE_UNIT_CONTENT) return
    const tmp = `${unitPath}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`
    writeFileSync(tmp, SERVICE_UNIT_CONTENT, { mode: 0o644 })
    renameSync(tmp, unitPath)
    const argv = ['--user', '--no-ask-password', 'daemon-reload'] as const
    if (reloadDaemon) {
      reloadDaemon('systemctl', argv)
    } else if (home === homedir()) {
      execFileSync('systemctl', [...argv], { timeout: 5_000, stdio: 'ignore' })
    }
  } catch {
    // Best-effort unit migration; collab-release.py also migrates under flock.
  }
}

function resolveTrustedUpdaterPath(home: string, override?: string): string {
  const candidates = [
    ...(override ? [override] : []),
    join(home, '.local/lib/aico/collab/updater.py'),
    join(home, '.local/lib/aico/collab/current/scripts/collab-release.py'),
    join(home, '.local/lib/aico/ops/scripts/collab-release.py'),
    fileURLToPath(new URL('../../../scripts/collab-release.py', import.meta.url)),
  ]
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate
  }
  throw new HttpError(503, 'Collab release updater is unavailable on this host')
}

function resolveTrustedPeerReleasePath(home: string, override?: string): string {
  const candidates = [
    ...(override ? [override] : []),
    join(home, '.local/lib/aico/ops/scripts/peer-release.sh'),
    fileURLToPath(new URL('../../../scripts/peer-release.sh', import.meta.url)),
  ]
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate
  }
  throw new HttpError(503, 'Peer release script is unavailable on this host')
}

const defaultSystemdRunner: SystemdRunner = async (command, argv) => {
  await execFileAsync(command, [...argv], { timeout: 10_000 })
}
const startingOps = new Set<string>()

/** Wake the regular updater after a local session ends. The timer also covers restarts. */
export async function wakeQueuedCollabInstall(
  home = homedir(),
  runSystemd = defaultSystemdRunner,
): Promise<void> {
  if (!readQueuedInstall(home)) return
  const enabled =
    existsSync(join(configDirOf(home), 'collab-release.json')) &&
    !existsSync(join(stateDirOf(home), 'disabled'))
  if (
    !enabled ||
    readLocalPinState(home, enabled).pinned ||
    hostedCommit(home, Boolean(signedActivation(home).signed))
  )
    return
  await runSystemd('systemctl', [
    '--user',
    '--no-ask-password',
    'start',
    '--no-block',
    'aico-collab-release.service',
  ])
}

async function defaultIsUnitActive(unit: string): Promise<boolean> {
  try {
    const { stdout } = await execFileAsync(
      'systemctl',
      ['--user', '--no-ask-password', 'is-active', unit],
      { timeout: 4_000 },
    )
    const state = stdout.trim()
    return state !== 'inactive' && state !== 'failed'
  } catch (error) {
    const stdout = String((error as { stdout?: unknown }).stdout ?? '').trim()
    // Only treat as definitely dead when systemd itself answered inactive/failed.
    if (stdout === 'inactive' || stdout === 'failed') return false
    return true
  }
}

export async function collabReleaseStatusWithLiveOp(
  home: string,
  options: CollabReleaseOpOptions,
): Promise<AicoReleaseStatus> {
  const status = collabReleaseStatus(home, options)
  const op = status.activeOp
  const isUnitActive = options.isUnitActive ?? defaultIsUnitActive
  if (
    op?.status !== 'running' ||
    startingOps.has(op.id) ||
    (await isUnitActive(`aico-collab-op-${op.id}.service`))
  )
    return status
  const latest = collabReleaseStatus(home, options)
  if (latest.activeOp?.id !== op.id || latest.activeOp.status !== 'running') return latest
  const scheduled = latest.queuedInstall && op.action === 'install-when-idle'
  return {
    ...latest,
    activeOp: {
      ...op,
      status: scheduled ? 'done' : 'failed',
      detail: scheduled ? 'Installation scheduled.' : 'The Aico release operation was interrupted.',
    },
  }
}

/**
 * Dispatch an updater action as a detached transient systemd user unit
 * outside `aico-web.service`'s cgroup (`KillMode=control-group`).
 * NEVER uses `--wait`, `--pipe`, `--scope`, `PartOf=aico-web.service`, or a Node child fallback.
 */
export async function dispatchCollabReleaseOp(
  action: AicoReleaseAction,
  options: CollabReleaseOpOptions = {},
): Promise<AicoReleaseOp> {
  const home = options.home ?? homedir()
  const now = options.now ?? Date.now
  const status = collabReleaseStatus(home, options)
  const pin = readLocalPinState(home, status.enabled)
  const digest = options.digest

  if (status.managedByWorkstation) {
    throw new HttpError(409, 'The workstation manages Aico updates on this VM.')
  }
  if (action !== 'rollback' && !status.enabled) {
    throw new HttpError(400, 'No signed release channel is configured on this host')
  }
  if (action === 'rollback' && !status.canRollback) {
    throw new HttpError(409, 'There is no earlier release to roll back to')
  }
  if (action !== 'cancel-install' && pin.corrupt) {
    throw new HttpError(409, 'Release pin state is malformed; unpin before running updates')
  }
  if (
    (action === 'update' || action === 'rollback' || action === 'install-when-idle') &&
    pin.pinned
  ) {
    throw new HttpError(409, 'Updates are pinned. Unpin before updating or rolling back.')
  }
  if (
    (action === 'rollback' || (action === 'update' && !status.supportsLiveUpdate)) &&
    status.busySessions > 0
  ) {
    throw new HttpError(
      409,
      `Finish ${status.busySessions} active session${status.busySessions === 1 ? '' : 's'} before ${action === 'update' ? 'updating' : 'rolling back'}`,
    )
  }
  if (action === 'install-when-idle' || action === 'cancel-install' || digest !== undefined) {
    if (typeof digest !== 'string' || !DIGEST_RE.test(digest)) {
      throw new HttpError(422, 'Choose a verified signed release')
    }
    const currentDigest =
      action === 'cancel-install' ? status.queuedInstall?.digest : status.availableDigest
    if (digest !== currentDigest) {
      throw new HttpError(409, 'The selected release changed. Refresh Updates and choose again.')
    }
  }

  const existingOp = readActiveOp(home)
  if (existingOp?.status === 'running') {
    const checkActive = options.isUnitActive ?? defaultIsUnitActive
    const stillRunning =
      startingOps.has(existingOp.id) ||
      (await checkActive(`aico-collab-op-${existingOp.id}.service`)) ||
      readActiveOp(home)?.id !== existingOp.id
    if (stillRunning) {
      throw new HttpError(409, 'Another release operation is already running')
    }
  }

  options.authorize?.()
  const updaterPath = resolveTrustedUpdaterPath(home, options.updaterPath)
  const opFile = opFileOf(home)
  const id = randomBytes(8).toString('hex')
  const unit = `aico-collab-op-${id}`
  const op: AicoReleaseOp = {
    id,
    action,
    startedAt: new Date(now()).toISOString(),
    finishedAt: null,
    status: 'running',
    detail: {
      check: 'Checking for signed Aico releases…',
      update: 'Updating Aico… Aico will reconnect once restart finishes.',
      rollback: 'Rolling back Aico… Aico will reconnect once restart finishes.',
      'install-when-idle': 'Preparing the selected Aico release…',
      'cancel-install': 'Canceling the scheduled install…',
    }[action],
  }
  writeJsonAtomic(opFile, op, 0o600)

  // CRITICAL ASTRA GATE: fixed trusted argv, detached transient exec service, NO --wait/--pipe/--scope/PartOf, NO Node fallback.
  const argv = [
    '--user',
    '--no-ask-password',
    '--collect',
    '--service-type=exec',
    `--unit=${unit}`,
    '--',
    '/usr/bin/python3',
    updaterPath,
    action,
    '--op-file',
    opFile,
    ...(typeof digest === 'string' ? ['--digest', digest] : []),
  ] as const

  const runner = options.runSystemd ?? defaultSystemdRunner
  startingOps.add(id)
  try {
    await runner('systemd-run', argv)
  } catch {
    writeJsonAtomic(
      opFile,
      {
        ...op,
        finishedAt: new Date(now()).toISOString(),
        status: 'failed',
        detail: 'Could not start detached update service.',
      },
      0o600,
    )
    throw new HttpError(503, 'Detached systemd user manager is unavailable')
  } finally {
    startingOps.delete(id)
  }
  return op
}

interface FleetPeerConfig {
  name: string
  wan?: boolean
  peerHub?: boolean
  personal?: boolean
  endpoint?: { address?: string; port?: number }
}

interface FleetPinConfig {
  name: string
  role?: 'full' | 'worker' | 'collaborator'
}

interface HostJsonEntry {
  name: string
  ssh?: string
  peerHub?: boolean
}

function readJsonSafe<T>(path: string, fallback: T): T {
  try {
    if (!existsSync(path)) return fallback
    return JSON.parse(readFileSync(path, 'utf8')) as T
  } catch {
    return fallback
  }
}

function readFleetConfigPeers(path: string): Map<string, FleetPeerConfig> {
  const map = new Map<string, FleetPeerConfig>()
  const doc = readJsonSafe<{ peers?: unknown[] }>(path, {})
  if (!Array.isArray(doc.peers)) return map
  for (const raw of doc.peers) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue
    const rec = raw as Record<string, unknown>
    const name = typeof rec.name === 'string' ? rec.name.trim().toLowerCase() : ''
    if (!name || !HOST_NAME_RE.test(name)) continue
    map.set(name, {
      name,
      wan: rec.wan === true,
      peerHub: rec.peerHub === true,
      personal: rec.personal === true,
      endpoint:
        rec.endpoint && typeof rec.endpoint === 'object'
          ? (rec.endpoint as { address?: string; port?: number })
          : undefined,
    })
  }
  return map
}

function readFleetPinsMap(path: string): { present: boolean; pins: Map<string, FleetPinConfig> } {
  const pins = new Map<string, FleetPinConfig>()
  if (!existsSync(path)) return { present: false, pins }
  const doc = readJsonSafe<{ pins?: unknown[] }>(path, {})
  if (!Array.isArray(doc.pins)) return { present: true, pins }
  for (const raw of doc.pins) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue
    const rec = raw as Record<string, unknown>
    const name = typeof rec.name === 'string' ? rec.name.trim().toLowerCase() : ''
    if (!name || !HOST_NAME_RE.test(name)) continue
    const role =
      rec.role === 'full' || rec.role === 'worker' || rec.role === 'collaborator'
        ? rec.role
        : undefined
    pins.set(name, { name, role })
  }
  return { present: true, pins }
}

function readHostsJsonMap(path?: string): Map<string, HostJsonEntry> {
  const map = new Map<string, HostJsonEntry>()
  if (!path) return map
  const doc = readJsonSafe<unknown>(path, [])
  if (!Array.isArray(doc)) return map
  for (const raw of doc) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue
    const rec = raw as Record<string, unknown>
    const name = typeof rec.name === 'string' ? rec.name.trim().toLowerCase() : ''
    if (!name || !HOST_NAME_RE.test(name)) continue
    map.set(name, {
      name,
      ssh: typeof rec.ssh === 'string' ? rec.ssh.trim() : undefined,
      peerHub: rec.peerHub === true,
    })
  }
  return map
}

interface ResolvedPeerTarget {
  view: LinkedPeerRelease
  sshAlias: string | null
  collabGuest: boolean
}

function resolveLinkedPeers(
  localStatus: AicoReleaseStatus,
  options: PeerReleaseDispatchOptions,
): ResolvedPeerTarget[] {
  const home = options.home ?? homedir()
  const nowMs = (options.now ?? Date.now)()
  const localLower = options.hostName.trim().toLowerCase()
  const { syncCommit = localStatus.installedCommit } = localStatus
  const localIsCollab = localLower.startsWith('collab-')
  const localIsStandby = options.standby === true

  const fleetPeers = readFleetConfigPeers(options.fleetConfigPath)
  const pinInfo = readFleetPinsMap(options.fleetAllowlistPath)
  const hostsEntries = readHostsJsonMap(options.hostsFile)
  const tetherMap = new Map<string, TetherHostLike>()
  for (const item of options.tetherHosts ?? []) {
    const key = item.name.trim().toLowerCase()
    if (key && HOST_NAME_RE.test(key)) tetherMap.set(key, item)
  }
  const syncMap = new Map<string, SyncPeerLike>()
  for (const item of options.syncPeers ?? []) {
    const key = item.name.trim().toLowerCase()
    if (key && HOST_NAME_RE.test(key)) syncMap.set(key, item)
  }

  const names = new Set<string>([
    ...fleetPeers.keys(),
    ...hostsEntries.keys(),
    ...tetherMap.keys(),
    ...syncMap.keys(),
  ])
  names.delete(localLower)

  const results: ResolvedPeerTarget[] = []
  for (const name of [...names].sort((a, b) => a.localeCompare(b))) {
    const fleetPeer = fleetPeers.get(name)
    const pin = pinInfo.pins.get(name)
    const hostEntry = hostsEntries.get(name)
    const tetherHost = tetherMap.get(name)
    const syncPeer = syncMap.get(name)

    const isIndependentCollab =
      pin?.role === 'collaborator' ||
      fleetPeer?.peerHub === true ||
      fleetPeer?.wan === true ||
      hostEntry?.peerHub === true ||
      tetherHost?.peerHub === true

    const isStandby =
      !isIndependentCollab &&
      (syncPeer?.standby === true || name === 'aico' || fleetPeer?.personal === true)
    const isWorkstation = !isStandby && PERSONAL_WORKSTATION_HOSTS.has(name)
    const isHostedGuest = !isIndependentCollab && !isStandby && name.startsWith('collab-')

    let kind: LinkedPeerRelease['kind']
    if (isWorkstation) kind = 'workstation'
    else if (isIndependentCollab) kind = 'collaborator-vm'
    else if (isStandby) kind = 'standby'
    else if (isHostedGuest) kind = 'hosted-guest'
    else kind = 'worker'

    const sshAliasRaw = tetherHost?.ssh || hostEntry?.ssh || null
    const sshAlias = sshAliasRaw && SSH_ALIAS_RE.test(sshAliasRaw) ? sshAliasRaw : null

    // Explicit owner-managed allowlist check:
    // - Local hub must be the owner workstation (not a collab guest or standby)
    // - Target must NOT be collaborator/peerHub/wan/workstation
    // - If allowlist pins exist, target MUST be explicitly pinned as role 'full' or 'worker'
    // - Standby/worker targets require a validated ssh alias; hosted collab guests use Fleet --collab-build
    const roleAllowed = pinInfo.present
      ? pin?.role === 'full' || pin?.role === 'worker'
      : Boolean(fleetPeer || hostEntry || tetherHost)
    const transportAllowed = isHostedGuest
      ? Boolean(fleetPeer || tetherHost || hostEntry)
      : Boolean(sshAlias)
    const managedByOwner =
      !localIsCollab &&
      !localIsStandby &&
      !isIndependentCollab &&
      !isWorkstation &&
      roleAllowed &&
      transportAllowed

    const rawHostState = tetherHost?.state
    let hostState: LinkedPeerRelease['hostState'] = 'unknown'
    if (
      rawHostState === 'connected' ||
      rawHostState === 'connecting' ||
      rawHostState === 'offline' ||
      rawHostState === 'powered_off' ||
      rawHostState === 'identity_changed'
    ) {
      hostState = rawHostState
    } else if (syncPeer?.state === 'ok') {
      hostState = 'connected'
    } else if (syncPeer?.state === 'down') {
      hostState = 'offline'
    }

    const online = hostState === 'connected'
    const snapshot = tetherHost?.release ? tetherHost : syncPeer
    const release = sanitizePeerReleaseSnapshot(snapshot?.release) ?? null
    const observedMs =
      typeof snapshot?.releaseObservedAt === 'number' && Number.isFinite(snapshot.releaseObservedAt)
        ? snapshot.releaseObservedAt
        : null
    const observedAt = observedMs !== null ? new Date(observedMs).toISOString() : null
    const isPinned =
      tetherHost?.pinned === true || release?.mode === 'pinned' || release?.state === 'Pinned'

    let drift: PeerDriftState
    let detail: string
    if (hostState === 'unknown' || hostState === 'identity_changed' || hostState === 'connecting') {
      drift = 'unknown'
      detail =
        hostState === 'identity_changed'
          ? 'Machine identity changed. Verify the link before updating.'
          : hostState === 'connecting'
            ? 'Connecting to this machine.'
            : 'No connection report from this machine.'
    } else if (!online) {
      drift = 'offline'
      detail = hostState === 'powered_off' ? 'Powered off.' : 'Offline.'
    } else if (isPinned) {
      drift = 'pinned'
      detail = 'Updates are pinned on this host.'
    } else if (release?.state === 'Deferred') {
      drift = 'deferred'
      detail = 'Waiting for active sessions to finish.'
    } else if (isHostedGuest && managedByOwner && !tetherHost?.release) {
      // A cached sync hello cannot clear a deferral when the live read fails.
      drift = 'stale'
      detail = 'Couldn’t confirm this guest’s update status. Check again.'
    } else if (!release) {
      drift = 'unknown'
      detail = 'Version not yet reported by this peer.'
    } else if (observedMs !== null && nowMs - observedMs > STALE_RELEASE_MS) {
      drift = 'stale'
      detail = 'Release status is stale.'
    } else if (
      isIndependentCollab &&
      (release.state === 'Current' || release.state === 'Ready to update') &&
      (!release.checkedAt || nowMs - Date.parse(release.checkedAt) > STALE_RELEASE_MS)
    ) {
      drift = 'stale'
      detail = 'Check for updates on that machine to confirm its latest release.'
    } else if (!localIsCollab && !isIndependentCollab && syncCommit && release.commit) {
      if (release.commit === syncCommit) {
        drift = 'current'
        detail = 'Matches this Aico release.'
      } else if (
        localStatus.installedSequence !== null &&
        release.sequence !== null &&
        release.sequence > localStatus.installedSequence
      ) {
        drift = 'ahead'
        detail = `Ahead on release #${release.sequence}.`
      } else if (
        localStatus.installedSequence !== null &&
        release.sequence !== null &&
        release.sequence < localStatus.installedSequence
      ) {
        drift = 'behind'
        detail = 'An update is available from the hub.'
      } else {
        // Unequal commits alone do not tell us which release is newer.
        drift = 'different'
        detail = 'This machine and the hub have different builds.'
      }
    } else if (release.state === 'Ready to update') {
      drift = 'behind'
      detail = release.available ? `Update ${release.available} ready.` : 'Update available.'
    } else if (release.state === 'Current') {
      drift = 'current'
      detail = release.localChannel ? 'Matches the local release folder.' : 'Up to date.'
    } else {
      drift = 'unknown'
      detail = 'Release status unknown.'
    }

    const activeOp = managedByOwner ? readPeerOp(home, name) : null
    // The detached installer can finish before the next sync hello. A sample
    // taken before it finished cannot tell us whether the peer is still behind.
    if (
      (drift === 'behind' || drift === 'different') &&
      activeOp?.status === 'done' &&
      activeOp.finishedAt &&
      observedMs !== null &&
      observedMs < Date.parse(activeOp.finishedAt)
    ) {
      drift = 'checking'
      detail = 'Waiting for the next version report.'
    }
    const canRemoteUpdate = canUpdatePeer({ kind, managedByOwner, online, drift, activeOp })

    results.push({
      view: {
        name,
        hostname: tetherHost?.hostname ?? syncPeer?.host ?? null,
        kind,
        online,
        ...(release?.localChannel && { localChannel: true }),
        hostState,
        managedByOwner,
        canRemoteUpdate,
        drift,
        installedCommit: release?.commit ?? null,
        installedSequence: release?.sequence ?? null,
        teamVersion: release?.teamVersion ?? null,
        mode: release?.mode ?? (isPinned ? 'pinned' : null),
        // Never export or fabricate pinReason for remote peers.
        pinReason: null,
        available: release?.available ?? null,
        observedAt,
        ...(release?.checkedAt && { checkedAt: release.checkedAt }),
        detail,
        activeOp,
      },
      sshAlias,
      collabGuest: isHostedGuest,
    })
  }
  return results
}

export function listLinkedPeerReleases(
  localStatus: AicoReleaseStatus,
  options: PeerReleaseDispatchOptions,
): LinkedPeersResponse {
  const peers = resolveLinkedPeers(localStatus, options).map((item) => item.view)
  return {
    local: {
      name: options.hostName,
      commit:
        localStatus.syncCommit === undefined ? localStatus.installedCommit : localStatus.syncCommit,
      sequence: localStatus.installedSequence,
      teamVersion: localStatus.team?.version ?? null,
      mode: localStatus.mode,
    },
    peers,
  }
}

function canUpdatePeer(
  peer: Pick<LinkedPeerRelease, 'kind' | 'managedByOwner' | 'online' | 'drift' | 'activeOp'>,
) {
  return (
    // peer-release.sh installs a full hub or hosted guest, never a Tether-only worker.
    (peer.kind === 'standby' || peer.kind === 'hosted-guest') &&
    peer.managedByOwner &&
    peer.online &&
    peer.drift !== 'stale' &&
    peer.drift !== 'ahead' &&
    peer.drift !== 'deferred' &&
    peer.drift !== 'pinned' &&
    peer.drift !== 'checking' &&
    peer.activeOp?.status !== 'running'
  )
}

// A reboot can remove a transient unit before it writes a terminal receipt.
// Re-read the operation after checking the unit so a completion wins the race.
export async function checkPeerOperations(
  peers: LinkedPeerRelease[],
  home: string,
  active = defaultIsUnitActive,
) {
  await Promise.all(
    peers.map(async (peer) => {
      const op = peer.activeOp
      if (
        op?.status !== 'running' ||
        startingOps.has(op.id) ||
        (await active(`aico-collab-peer-op-${op.id}.service`))
      )
        return
      const latest = readPeerOp(home, peer.name)
      peer.activeOp =
        latest?.id === op.id && latest.status === 'running'
          ? {
              ...latest,
              status: 'failed',
              detail: 'The update was interrupted. Check the installed version.',
            }
          : latest
      peer.canRemoteUpdate = canUpdatePeer(peer)
    }),
  )
}

export async function dispatchPeerReleaseUpdate(
  rawHost: string,
  localStatus: AicoReleaseStatus,
  options: PeerReleaseDispatchOptions,
): Promise<{ id: string; host: string; status: 'running'; detail: string }> {
  const host = rawHost.trim().toLowerCase()
  if (!host || !HOST_NAME_RE.test(host) || host.startsWith('-') || host.includes('..')) {
    throw new HttpError(422, 'Invalid host name')
  }
  const home = options.home ?? homedir()
  const now = options.now ?? Date.now
  const targets = resolveLinkedPeers(localStatus, options)
  const target = targets.find((item) => item.view.name === host)

  if (!target?.view.managedByOwner) {
    throw new HttpError(403, 'Remote updates are only permitted for owner-managed hosts')
  }
  if (!target.view.online) {
    throw new HttpError(409, `${host} is offline`)
  }
  if (target.view.drift === 'pinned' || target.view.mode === 'pinned') {
    throw new HttpError(409, `${host} is pinned and cannot be updated remotely`)
  }
  if (!canUpdatePeer({ ...target.view, activeOp: null })) {
    throw new HttpError(
      409,
      target.view.kind === 'worker'
        ? 'Workers run Tether only. Aico hub updates do not apply.'
        : target.view.detail,
    )
  }
  const existing = readPeerOp(home, host)
  if (existing?.status === 'running') {
    const checkActive = options.isUnitActive ?? defaultIsUnitActive
    if (
      startingOps.has(existing.id) ||
      (await checkActive(`aico-collab-peer-op-${existing.id}.service`)) ||
      readPeerOp(home, host)?.id !== existing.id
    ) {
      throw new HttpError(409, `An update is already running for ${host}`)
    }
  }

  const scriptPath = resolveTrustedPeerReleasePath(home, options.peerReleaseScriptPath)
  const opFile = peerOpFileOf(home, host)
  const id = randomBytes(8).toString('hex')
  const unit = `aico-collab-peer-op-${id}`
  const detail = `Updating ${host}…`
  const op: LinkedPeerOp = {
    id,
    startedAt: new Date(now()).toISOString(),
    status: 'running',
    detail,
  }
  writeJsonAtomic(opFile, op, 0o600)

  const scriptArgs = target.collabGuest
    ? ['--collab-build', host, '--op-file', opFile]
    : ['--op-file', opFile, target.sshAlias as string, host]

  // CRITICAL ASTRA GATE: detached transient systemd user unit, fixed trusted argv, NO --wait/--pipe/--scope/PartOf, NO Node fallback.
  const argv = [
    '--user',
    '--no-ask-password',
    '--collect',
    '--service-type=exec',
    `--unit=${unit}`,
    '--',
    '/bin/bash',
    scriptPath,
    ...scriptArgs,
  ] as const

  const runner = options.runSystemd ?? defaultSystemdRunner
  startingOps.add(id)
  try {
    await runner('systemd-run', argv)
  } catch {
    writeJsonAtomic(
      opFile,
      {
        ...op,
        finishedAt: new Date(now()).toISOString(),
        status: 'failed',
        detail: `Could not start detached update for ${host}.`,
      },
      0o600,
    )
    throw new HttpError(503, 'Detached systemd user manager is unavailable')
  } finally {
    startingOps.delete(id)
  }
  return { id, host, status: 'running', detail }
}
