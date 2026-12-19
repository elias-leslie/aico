// Provider CLI update checks, streaming transient systemd updates, and
// `models.discovered.json` overlay refresh across local and owned remote hosts.
//
// Invariants:
// - Per-host update commands and install paths live in data (`provider-updates.json`
//   and live per-host Tether tool probes), never hardcoded in TUI adapters.
// - Off/offline hosts render calmly as Off and are skipped automatically (never Failed/Late).
// - Running sessions are never killed; live session counts and in-place npm warnings are surfaced.
// - Updates run via transient systemd units with NO timeout, streaming logs live.
// - Update availability is strictly in-app (never fires phone pushes or touches Notifier).
// - Discovered models write `models.discovered.json` (7-day `new` badge) while
//   `st models route` continues using explicit decision rows only.

import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import {
  Catalog,
  type CatalogModel,
  type DiscoveredModelInput,
  discoveredModelsPath,
  MODELS,
  mergeDiscoveredModels,
  readDiscoveredModels,
  writeDiscoveredModels,
} from '@aico/context'
import { execArgv } from '@aico/fleet/exec'
import { fleetFile } from '@aico/fleet/settings'
import { effectivePeerRole, type FleetRole } from '@aico/fleet/trust'
import { shellQuoteMinimal as shellQuote } from '@aico/shared/shell-quote'
import type { HostInfo, SessionDescriptor, TetherClient } from '@aico/tether-client'
import { type Facts, routeFacts } from '@aico/usage'
import { objectBody, RAW, type Router, sendJson } from './http'
import { HttpError } from './tether'

interface HostToolUpdateOverride {
  installPath?: string | null
  updateCommand?: string[] | null
  inPlaceNpm?: boolean
  latestPackage?: string | null
}

interface ProviderUpdatesConfig {
  defaults?: Record<string, HostToolUpdateOverride>
  hosts?: Record<string, Record<string, HostToolUpdateOverride>>
}

export interface TetherToolVersionItem {
  slug: string
  name: string
  enabled: boolean
  aliases?: string[]
  launchable: boolean | null
  installedVersion: string | null
  rawVersion: string | null
  installPath: string | null
  resolvedPath: string | null
  updateConfig: {
    installPath: string | null
    updateCommand: string[] | null
    inPlaceNpm: boolean
    latestPackage: string | null
    source: 'host-config' | 'discovered' | 'none'
  }
  discoveredModels?: Array<{
    id: string
    provider: string
    model: string
    contextWindow?: number
    maxOutputTokens?: number
  }>
}

export interface TetherToolVersionsPayload {
  hostname: string
  checkedAt: number
  items: TetherToolVersionItem[]
}

export type NormalizedHostState = 'connected' | 'off' | 'connecting' | 'identity_changed'

export interface ProviderToolUpdateStatus {
  host: string
  hostname: string
  tool: string
  name: string
  installedVersion: string | null
  latestVersion: string | null
  behind: boolean
  liveSessions: number
  installPath: string | null
  updateCommand: string[] | null
  inPlaceNpm: boolean
  warnInPlaceNpm: boolean
  latestPackage: string | null
  configSource: 'host-config' | 'discovered' | 'none'
  canUpdate: boolean
  hostOnline: boolean
  hostState: NormalizedHostState
}

export interface ProviderHostStatus {
  host: string
  hostname: string
  owned: boolean
  online: boolean
  state: NormalizedHostState
  rawState: string
  versionsUnavailable?: boolean
  sessionsUnavailable?: boolean
  liveSessions: number
  tools: ProviderToolUpdateStatus[]
}

export type UpdateTargetOutcome =
  | 'pending'
  | 'running'
  | 'updated'
  | 'unchanged'
  | 'failed'
  | 'unverified'
  | 'skipped_off'

export type UpdateRunOutcome =
  | 'running'
  | 'updated'
  | 'unchanged'
  | 'failed'
  | 'unverified'
  | 'skipped'

export interface ProviderUpdateRunTarget {
  host: string
  hostname: string
  tool: string
  name: string
  beforeVersion: string | null
  afterVersion: string | null
  latestVersion: string | null
  outcome: UpdateTargetOutcome
  error: string | null
  startedAt: number | null
  finishedAt: number | null
}

export interface ProviderUpdateRun {
  runId: string
  status: 'running' | 'done'
  outcome: UpdateRunOutcome
  completed: number
  total: number
  startedAt: number
  finishedAt: number | null
  targets: ProviderUpdateRunTarget[]
}

export interface ProviderUpdatesSnapshot {
  checkedAt: number | null
  checking: boolean
  behindCount: number
  sessionsUnavailable?: boolean
  hosts: ProviderHostStatus[]
  activeRun: ProviderUpdateRun | null
  lastRun: ProviderUpdateRun | null
  models: {
    total: number
    discoveredCount: number
    newCount: number
    byProvider: Record<string, { total: number; newCount: number }>
  }
}

export interface CommandStreamResult {
  code: number | null
  error?: string
}

export type StreamingCommandRunner = (
  argv: string[],
  onLine: (line: string) => void,
) => Promise<CommandStreamResult>

export type LatestVersionFetcher = (packageName: string) => Promise<string | null>

export interface ProviderUpdatesDeps {
  tether: Pick<TetherClient, 'hostRoster' | 'listSessions' | 'request'>
  dataDir: string
  localHostName: string
  configFile?: string
  fleetConfigPath?: string
  fleetAllowlistPath?: string
  env?: NodeJS.ProcessEnv
  now?: () => number
  fetchLatestVersion?: LatestVersionFetcher
  runCommand?: StreamingCommandRunner
  refreshAuth?: () => Promise<void>
  codexModels?: () => Facts['codex_models']
}

const HOST_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
const TOOL_SLUG_RE = /^[a-z0-9][a-z0-9-]{0,39}$/
const NPM_CACHE_TTL_MS = 30 * 60 * 1000
const LATEST_FETCH_TIMEOUT_MS = 8_000
const MAX_RUN_HISTORY = 20
const MAX_LOG_LINES = 2_000

const DEFAULT_LATEST_PACKAGES: Readonly<Record<string, string>> = {
  'claude-code': '@anthropic-ai/claude-code',
  codex: '@openai/codex',
  pi: '@earendil-works/pi-coding-agent',
}

interface ParsedSemver {
  major: number
  minor: number
  patch: number
  prerelease: string[]
}

function parseSemver(version: string | null | undefined): ParsedSemver | null {
  if (!version) return null
  const match = /^\s*v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?\s*$/.exec(
    version,
  )
  if (!match) return null
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] ? match[4].split('.') : [],
  }
}

/** Compare two semver strings: -1 when a < b, 0 when equal, 1 when a > b; null if either is unparseable. */
export function compareSemver(
  a: string | null | undefined,
  b: string | null | undefined,
): number | null {
  const pa = parseSemver(a)
  const pb = parseSemver(b)
  if (!pa || !pb) return null
  if (pa.major !== pb.major) return pa.major < pb.major ? -1 : 1
  if (pa.minor !== pb.minor) return pa.minor < pb.minor ? -1 : 1
  if (pa.patch !== pb.patch) return pa.patch < pb.patch ? -1 : 1
  if (pa.prerelease.length === 0 && pb.prerelease.length === 0) return 0
  if (pa.prerelease.length === 0) return 1
  if (pb.prerelease.length === 0) return -1
  const len = Math.max(pa.prerelease.length, pb.prerelease.length)
  for (let i = 0; i < len; i += 1) {
    const sa = pa.prerelease[i]
    const sb = pb.prerelease[i]
    if (sa === undefined) return -1
    if (sb === undefined) return 1
    const na = /^\d+$/.test(sa) ? Number(sa) : null
    const nb = /^\d+$/.test(sb) ? Number(sb) : null
    if (na !== null && nb !== null) {
      if (na !== nb) return na < nb ? -1 : 1
    } else if (na !== null) {
      return -1
    } else if (nb !== null) {
      return 1
    } else if (sa !== sb) {
      return sa < sb ? -1 : 1
    }
  }
  return 0
}

/** True iff both versions parse as semver and `installed` is strictly behind `latest`. */
export function isVersionBehind(
  installed: string | null | undefined,
  latest: string | null | undefined,
): boolean {
  const cmp = compareSemver(installed, latest)
  return cmp !== null && cmp < 0
}

function expandHome(value: string, env: NodeJS.ProcessEnv): string {
  if (value === '~') return env.HOME || homedir()
  if (value.startsWith('~/')) return join(env.HOME || homedir(), value.slice(2))
  return value
}

function parseOverride(raw: unknown, env: NodeJS.ProcessEnv): HostToolUpdateOverride | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const obj = raw as Record<string, unknown>
  const out: HostToolUpdateOverride = {}
  if (typeof obj.installPath === 'string' && obj.installPath.trim()) {
    out.installPath = expandHome(obj.installPath.trim(), env)
  } else if (obj.installPath === null) {
    out.installPath = null
  }
  if (Array.isArray(obj.updateCommand)) {
    const argv = obj.updateCommand.filter(
      (word): word is string => typeof word === 'string' && word.length > 0,
    )
    out.updateCommand = argv.length > 0 ? argv : null
  } else if (obj.updateCommand === null) {
    out.updateCommand = null
  }
  if (typeof obj.inPlaceNpm === 'boolean') out.inPlaceNpm = obj.inPlaceNpm
  if (typeof obj.latestPackage === 'string' && obj.latestPackage.trim()) {
    out.latestPackage = obj.latestPackage.trim()
  } else if (obj.latestPackage === null) {
    out.latestPackage = null
  }
  return out
}

function parseSection(
  raw: unknown,
  env: NodeJS.ProcessEnv,
): Record<string, HostToolUpdateOverride> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const section: Record<string, HostToolUpdateOverride> = {}
  for (const [slug, value] of Object.entries(raw as Record<string, unknown>)) {
    const parsed = parseOverride(value, env)
    if (parsed) section[slug] = parsed
  }
  return section
}

/** Read per-host update overrides from `<dataDir>/provider-updates.json` (or explicit config path). */
function loadProviderUpdatesConfig(
  configFile: string,
  env: NodeJS.ProcessEnv = process.env,
): ProviderUpdatesConfig {
  if (!existsSync(configFile)) return {}
  try {
    const parsed = JSON.parse(readFileSync(configFile, 'utf8')) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const obj = parsed as Record<string, unknown>
    const hosts: Record<string, Record<string, HostToolUpdateOverride>> = {}
    if (obj.hosts && typeof obj.hosts === 'object' && !Array.isArray(obj.hosts)) {
      for (const [hostKey, hostVal] of Object.entries(obj.hosts as Record<string, unknown>)) {
        hosts[hostKey.toLowerCase()] = parseSection(hostVal, env)
      }
    }
    return {
      defaults: { ...parseSection(obj.tools, env), ...parseSection(obj.defaults, env) },
      hosts,
    }
  } catch {
    return {}
  }
}

/** Build transient systemd-run argv for local host updates (no timeout). */
export function buildLocalSystemdUpdateArgv(
  unitName: string,
  command: readonly string[],
): string[] {
  return [
    'systemd-run',
    '--user',
    '--no-ask-password',
    '--collect',
    '--wait',
    '--pipe',
    `--unit=${unitName}`,
    '--',
    ...command,
  ]
}

/** Build remote SSH ControlMaster argv wrapping the update in a transient systemd unit when available (no timeout). */
export function buildRemoteSystemdUpdateArgv(
  controlSocket: string,
  unitName: string,
  command: readonly string[],
): string[] {
  const quotedCmd = command.map(shellQuote).join(' ')
  const script = [
    'if command -v systemd-run >/dev/null 2>&1 && systemctl --user is-system-running >/dev/null 2>&1; then',
    `  exec systemd-run --user --no-ask-password --collect --wait --pipe --unit=${shellQuote(unitName)} -- ${quotedCmd}`,
    'else',
    `  exec ${quotedCmd}`,
    'fi',
  ].join('\n')
  return execArgv(controlSocket, ['bash', '-lc', script])
}

/** Spawn a command with NO timeout and stream merged stdout/stderr lines live. */
const defaultStreamingRunner: StreamingCommandRunner = (argv, onLine) =>
  new Promise((resolve) => {
    const [cmd, ...args] = argv
    if (!cmd) {
      resolve({ code: null, error: 'empty command' })
      return
    }
    let child: ReturnType<typeof spawn>
    try {
      child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] })
    } catch (error) {
      resolve({ code: null, error: error instanceof Error ? error.message : String(error) })
      return
    }
    let stdoutBuf = ''
    let stderrBuf = ''
    const flushLines = (chunk: string, buf: string): string => {
      const combined = buf + chunk
      const lines = combined.split(/\r?\n/)
      const remainder = lines.pop() ?? ''
      for (const line of lines) onLine(line)
      return remainder
    }
    child.stdout?.on('data', (data: Buffer) => {
      stdoutBuf = flushLines(data.toString('utf8'), stdoutBuf)
    })
    child.stderr?.on('data', (data: Buffer) => {
      stderrBuf = flushLines(data.toString('utf8'), stderrBuf)
    })
    child.once('error', (error) => {
      if (stdoutBuf) onLine(stdoutBuf)
      if (stderrBuf) onLine(stderrBuf)
      resolve({ code: null, error: error.message })
    })
    child.once('close', (code) => {
      if (stdoutBuf) onLine(stdoutBuf)
      if (stderrBuf) onLine(stderrBuf)
      resolve({ code })
    })
  })

/** Query npm's lightweight dist-tag endpoint for the latest published version of a package. */
const defaultLatestVersionFetcher: LatestVersionFetcher = async (packageName) => {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), LATEST_FETCH_TIMEOUT_MS)
  try {
    const res = await fetch(
      `https://registry.npmjs.org/${encodeURIComponent(packageName)}/latest`,
      {
        headers: { Accept: 'application/json' },
        signal: controller.signal,
      },
    )
    if (!res.ok) return null
    const body = (await res.json()) as { version?: unknown }
    return typeof body.version === 'string' && parseSemver(body.version) ? body.version : null
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}

function normalizeHostState(rawState: string): NormalizedHostState {
  if (rawState === 'connected') return 'connected'
  if (rawState === 'connecting') return 'connecting'
  if (rawState === 'identity_changed') return 'identity_changed'
  return 'off'
}

interface FleetPeerOwnershipEntry {
  name: string
  peerHub?: boolean
  wan?: boolean
  personal?: boolean
}

interface FleetOwnershipPolicy {
  machine: string
  peers: FleetPeerOwnershipEntry[]
  pins: Map<string, FleetRole | 'invalid'>
  unreadable: boolean
}

function loadFleetOwnershipPolicy(
  fleetConfigPath: string,
  explicitAllowlistPath: string | undefined,
  localMachine: string,
): FleetOwnershipPolicy {
  let machine = localMachine.trim().toLowerCase()
  let allowlistPath = explicitAllowlistPath ?? '/etc/aico/fleet-peers.json'
  const peers: FleetPeerOwnershipEntry[] = []
  const pins = new Map<string, FleetRole | 'invalid'>()

  if (existsSync(fleetConfigPath)) {
    try {
      const parsed = JSON.parse(readFileSync(fleetConfigPath, 'utf8')) as unknown
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return { machine, peers, pins, unreadable: true }
      }
      const doc = parsed as Record<string, unknown>
      if (typeof doc.machine === 'string' && doc.machine.trim()) {
        machine = doc.machine.trim().toLowerCase()
      }
      if (!explicitAllowlistPath && typeof doc.allowlist === 'string' && doc.allowlist.trim()) {
        allowlistPath = doc.allowlist.trim()
      }
      if (Array.isArray(doc.peers)) {
        for (const raw of doc.peers) {
          if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue
          const rec = raw as Record<string, unknown>
          const name = typeof rec.name === 'string' ? rec.name.trim().toLowerCase() : ''
          if (!name) continue
          peers.push({
            name,
            peerHub: rec.peerHub === true,
            wan: rec.wan === true,
            personal: rec.personal === true,
          })
        }
      }
    } catch {
      return { machine, peers, pins, unreadable: true }
    }
  }

  if (existsSync(allowlistPath)) {
    try {
      const parsed = JSON.parse(readFileSync(allowlistPath, 'utf8')) as unknown
      if (
        !parsed ||
        typeof parsed !== 'object' ||
        Array.isArray(parsed) ||
        !Array.isArray((parsed as { pins?: unknown }).pins)
      ) {
        return { machine, peers, pins, unreadable: true }
      }
      for (const raw of (parsed as { pins: unknown[] }).pins) {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue
        const rec = raw as Record<string, unknown>
        const name = typeof rec.name === 'string' ? rec.name.trim().toLowerCase() : ''
        if (!name) continue
        const role =
          rec.role === 'full' || rec.role === 'worker' || rec.role === 'collaborator'
            ? rec.role
            : 'invalid'
        pins.set(name, role)
      }
    } catch {
      return { machine, peers, pins, unreadable: true }
    }
  }

  return { machine, peers, pins, unreadable: false }
}

function isOwnedHost(host: HostInfo, policy?: FleetOwnershipPolicy): boolean {
  if ((host as HostInfo & { peerHub?: boolean }).peerHub === true) return false
  if (!policy) return true
  if (policy.unreadable) return false
  const name = host.name.trim().toLowerCase()
  const pinRole = policy.pins.get(name)
  if (pinRole === 'invalid') return false
  if (pinRole) {
    const effective = effectivePeerRole(
      { name, publicKey: '', role: pinRole },
      { machine: policy.machine, peers: policy.peers },
    )
    if (effective !== 'full' && effective !== 'worker') return false
  }
  const peer = policy.peers.find((entry) => entry.name === name)
  if (peer && (peer.peerHub === true || peer.wan === true) && peer.personal !== true) {
    return false
  }
  return true
}

type Roster = Awaited<ReturnType<TetherClient['hostRoster']>>

// The registry cache can outlive a host's entire session. Include the link start
// so a reconnect between two reads also refreshes the installed tools.
function ownedLinks(roster: Roster, policy: FleetOwnershipPolicy): string {
  return JSON.stringify(
    roster.items
      .filter((host) => isOwnedHost(host, policy))
      .map(({ name, hostname, state, since, control }) => [name, hostname, state, since, control]),
  )
}

function summarizeCatalog(
  dataDir: string,
  nowMs: number,
): {
  models: readonly CatalogModel[]
  summary: ProviderUpdatesSnapshot['models']
} {
  const catalog = new Catalog(MODELS, { dataDir })
  const models = catalog.listWithMeta(new Date(nowMs))
  const byProvider: Record<string, { total: number; newCount: number }> = {}
  let discoveredCount = 0
  let newCount = 0
  for (const model of models) {
    if (model.discovered) discoveredCount += 1
    if (model.isNew) newCount += 1
    const bucket = byProvider[model.provider] ?? { total: 0, newCount: 0 }
    bucket.total += 1
    if (model.isNew) bucket.newCount += 1
    byProvider[model.provider] = bucket
  }
  return {
    models,
    summary: {
      total: models.length,
      discoveredCount,
      newCount,
      byProvider,
    },
  }
}

interface RunRecord {
  run: ProviderUpdateRun
  lines: string[]
  logFile: string
  listeners: Set<(event: RunStreamEvent) => void>
}

type RunStreamEvent =
  | { type: 'log'; line: string }
  | { type: 'progress'; run: ProviderUpdateRun }
  | { type: 'done'; run: ProviderUpdateRun }

class ProviderUpdatesService {
  private readonly tether: ProviderUpdatesDeps['tether']
  private readonly dataDir: string
  private readonly localHostName: string
  private readonly configFile: string
  private readonly fleetConfigPath: string
  private readonly fleetAllowlistPath?: string
  private readonly env: NodeJS.ProcessEnv
  private readonly now: () => number
  private readonly fetchLatest: LatestVersionFetcher
  private readonly runCmd: StreamingCommandRunner
  private readonly refreshAuth?: () => Promise<void>
  private readonly codexModels: () => Facts['codex_models']

  private checkedAt: number | null = null
  private checkedLinks = ''
  private checkInFlight: Promise<ProviderUpdatesSnapshot> | null = null
  private checkInFlightForced = false
  private pendingForcedCheck: Promise<ProviderUpdatesSnapshot> | null = null
  private sessionsUnavailable = false
  private hosts: ProviderHostStatus[] = []
  private toolAliases = new Map<string, readonly string[]>()
  private lastKnownHostTools = new Map<string, ProviderToolUpdateStatus[]>()
  private latestCache = new Map<string, { version: string; at: number }>()
  private startingRun = false
  private activeRunId: string | null = null
  private lastRunId: string | null = null
  private runs = new Map<string, RunRecord>()

  constructor(deps: ProviderUpdatesDeps) {
    this.tether = deps.tether
    this.dataDir = deps.dataDir
    this.localHostName = deps.localHostName
    this.env = deps.env ?? process.env
    this.configFile =
      deps.configFile ??
      this.env.AICO_PROVIDER_UPDATES_CONFIG?.trim() ??
      join(deps.dataDir, 'provider-updates.json')
    this.fleetConfigPath = deps.fleetConfigPath ?? fleetFile(this.env)
    this.fleetAllowlistPath = deps.fleetAllowlistPath
    this.now = deps.now ?? Date.now
    this.fetchLatest = deps.fetchLatestVersion ?? defaultLatestVersionFetcher
    this.runCmd = deps.runCommand ?? defaultStreamingRunner
    this.refreshAuth = deps.refreshAuth
    this.codexModels =
      deps.codexModels ??
      (() => {
        const usage = routeFacts(this.dataDir, new Date(this.now()).toISOString())
        return 'facts' in usage ? usage.facts.codex_models : undefined
      })
  }

  private fleetPolicy(): FleetOwnershipPolicy {
    return loadFleetOwnershipPolicy(
      this.fleetConfigPath,
      this.fleetAllowlistPath,
      this.localHostName,
    )
  }

  /** Owner maintenance tick. Reuse the normal provider cache and single in-flight check. */
  async refreshIfDue(): Promise<void> {
    if (
      this.activeRunId ||
      this.startingRun ||
      (this.checkedAt !== null && this.now() - this.checkedAt < NPM_CACHE_TTL_MS)
    )
      return
    await this.check()
  }

  /** Return the merged static + `models.discovered.json` catalog with 7-day `isNew` flags. */
  modelCatalog(): { updatedAt: string | null; models: readonly CatalogModel[] } {
    const file = discoveredModelsPath(this.dataDir)
    let updatedAt: string | null = null
    if (existsSync(file)) {
      try {
        const parsed = JSON.parse(readFileSync(file, 'utf8')) as { updatedAt?: unknown }
        if (typeof parsed.updatedAt === 'string') updatedAt = parsed.updatedAt
      } catch {
        updatedAt = null
      }
    }
    const { models } = summarizeCatalog(this.dataDir, this.now())
    return { updatedAt, models }
  }

  /** Reuse package versions while the same machines are connected, keeping live sessions fresh. */
  async getStatus(): Promise<ProviderUpdatesSnapshot> {
    if (this.pendingForcedCheck) return this.pendingForcedCheck
    if (this.checkInFlight) return this.checkInFlight
    if (this.activeRunId) return this.buildSnapshot()
    const [roster, sessions] = await Promise.all([
      this.tether.hostRoster(),
      this.tether.listSessions().catch(() => null),
    ])
    const policy = this.fleetPolicy()
    if (this.checkedLinks !== ownedLinks(roster, policy)) {
      return this.check({ roster, sessions })
    }
    this.applySessions(sessions)
    return this.buildSnapshot()
  }

  /** Re-probe versions across local + owned connected hosts, check latest registry versions,
   * refresh `models.discovered.json`, and preserve calm Off status for offline hosts. */
  async check(
    options: { forceLatest?: boolean; roster?: Roster; sessions?: SessionDescriptor[] | null } = {},
  ): Promise<ProviderUpdatesSnapshot> {
    const forceLatest = options.forceLatest === true
    if (this.checkInFlight) {
      if (!forceLatest || this.checkInFlightForced) return this.checkInFlight
      if (!this.pendingForcedCheck) {
        const current = this.checkInFlight
        this.pendingForcedCheck = current
          .catch(() => undefined)
          .then(() => {
            this.pendingForcedCheck = null
            return this.check({ forceLatest: true })
          })
      }
      return this.pendingForcedCheck
    }
    this.checkInFlightForced = forceLatest
    const run = this.performCheck(forceLatest, options.roster, options.sessions)
      .finally(() => {
        if (this.checkInFlight === run) {
          this.checkInFlight = null
          this.checkInFlightForced = false
        }
      })
      .then(() => this.buildSnapshot())
    this.checkInFlight = run
    return run
  }

  private applySessions(sessions: SessionDescriptor[] | null): void {
    const unavailable = sessions === null
    this.sessionsUnavailable = unavailable
    const liveByHost = new Map<string, SessionDescriptor[]>()
    if (sessions) {
      for (const session of sessions) {
        if (session.status !== 'running') continue
        const hostKey = session.host || 'local'
        const list = liveByHost.get(hostKey) ?? []
        list.push(session)
        liveByHost.set(hostKey, list)
      }
    }
    for (const host of this.hosts) {
      if (!host.online) {
        host.liveSessions = 0
        delete host.sessionsUnavailable
        continue
      }
      const hostSessions = liveByHost.get(host.host) ?? []
      host.liveSessions = unavailable ? 0 : hostSessions.length
      if (unavailable) host.sessionsUnavailable = true
      else delete host.sessionsUnavailable
      for (const tool of host.tools) {
        const aliases = this.toolAliases.get(`${host.host}:${tool.tool}`) ?? []
        const slugs = new Set([tool.tool, ...aliases])
        const count = unavailable
          ? 0
          : hostSessions.filter((session) => slugs.has(session.tool)).length
        tool.liveSessions = count
        tool.warnInPlaceNpm = tool.inPlaceNpm && (unavailable || count > 0)
      }
    }
  }

  private async performCheck(
    forceLatest: boolean,
    currentRoster?: Roster,
    currentSessions?: SessionDescriptor[] | null,
  ): Promise<void> {
    void this.refreshAuth?.().catch(() =>
      console.warn('[aico-web] Could not recheck model sign-in'),
    )
    const overrides = loadProviderUpdatesConfig(this.configFile, this.env)
    const [roster, sessions] = await Promise.all([
      currentRoster ?? this.tether.hostRoster(),
      currentSessions !== undefined
        ? Promise.resolve(currentSessions)
        : this.tether.listSessions().catch(() => null),
    ])
    const policy = this.fleetPolicy()
    const localHostname = roster.hostname || this.localHostName
    const ownedRemotes = roster.items.filter((host) => isOwnedHost(host, policy))
    const links = ownedLinks(roster, policy)

    // Probe local + connected owned remote hosts via Tether `GET /v1/tool-versions?models=1`.
    const probeTargets: Array<{
      host: string
      hostname: string
      rawState: string
      state: NormalizedHostState
      online: boolean
    }> = [
      {
        host: 'local',
        hostname: localHostname,
        rawState: 'connected',
        state: 'connected',
        online: true,
      },
      ...ownedRemotes.map((remote) => {
        const state = normalizeHostState(remote.state)
        return {
          host: remote.name,
          hostname: remote.hostname || remote.name,
          rawState: remote.state,
          state,
          online: state === 'connected',
        }
      }),
    ]

    const probedByHost = new Map<string, TetherToolVersionsPayload | null>()
    await Promise.all(
      probeTargets.map(async (target) => {
        if (!target.online) {
          probedByHost.set(target.host, null)
          return
        }
        try {
          const query = new URLSearchParams({ models: '1' })
          if (target.host !== 'local') query.set('host', target.host)
          const { body } = await this.tether.request<TetherToolVersionsPayload>(
            'GET',
            `/v1/tool-versions?${query}`,
          )
          probedByHost.set(target.host, body ?? null)
        } catch {
          probedByHost.set(target.host, null)
        }
      }),
    )

    // Collect discovered models across probed hosts and merge into `models.discovered.json`.
    const discoveredInputs: DiscoveredModelInput[] = []
    // Owned remotes contribute names, never evidence that a model is on the local account.
    const listed: Record<string, string[]> = {}
    for (const [host, payload] of probedByHost) {
      if (!payload?.items) continue
      for (const item of payload.items) {
        if (!item.discoveredModels?.length) continue
        const picker = host === 'local' ? item.slug : `${host}/${item.slug}`
        listed[picker] = item.discoveredModels.map((model) => model.id)
        for (const model of item.discoveredModels) {
          discoveredInputs.push({
            id: model.id,
            name: model.model,
            provider: model.provider,
            ...(model.contextWindow !== undefined ? { context_window: model.contextWindow } : {}),
            ...(model.maxOutputTokens !== undefined
              ? { max_output_tokens: model.maxOutputTokens }
              : {}),
            discoveredBy: item.slug,
          })
        }
      }
    }
    // The usage collector already reads all pages of the account's Codex picker.
    const choices = this.codexModels()
    if (choices?.length) {
      listed.codex = choices.map(({ model }) => `codex/${model}`)
      for (const { model } of choices)
        discoveredInputs.push({
          id: `codex/${model}`,
          name: model,
          provider: 'codex',
          discoveredBy: 'codex',
        })
    }
    const file = discoveredModelsPath(this.dataDir)
    const existing = readDiscoveredModels(file)
    const checked = new Date(this.now()).toISOString()
    const merged = mergeDiscoveredModels(existing, discoveredInputs, MODELS, checked)
    writeDiscoveredModels(file, merged, checked, listed)

    // Resolve unique npm packages to query latest versions for.
    const packagesToFetch = new Set<string>()
    for (const target of probeTargets) {
      const payload = probedByHost.get(target.host)
      const cached = this.lastKnownHostTools.get(target.host) ?? []
      if (payload?.items) {
        for (const item of payload.items) {
          const pkg = this.resolveToolOverride(
            target.host,
            target.hostname,
            item.slug,
            item.updateConfig,
            overrides,
          ).latestPackage
          if (pkg) packagesToFetch.add(pkg)
        }
      } else {
        for (const item of cached) {
          if (item.latestPackage) packagesToFetch.add(item.latestPackage)
        }
      }
    }

    const latestByPkg = new Map<string, string | null>()
    await Promise.all(
      [...packagesToFetch].map(async (pkg) => {
        latestByPkg.set(pkg, await this.getLatestVersion(pkg, forceLatest))
      }),
    )

    // Assemble per-host status rows.
    const nextHosts: ProviderHostStatus[] = probeTargets.map((target) => {
      if (!target.online) {
        // Off hosts stay calmly Off (never Failed or Late) and preserve last known tools if any.
        const cached = (this.lastKnownHostTools.get(target.host) ?? []).map((item) => {
          const latestVersion =
            item.latestPackage && latestByPkg.has(item.latestPackage)
              ? (latestByPkg.get(item.latestPackage) ?? null)
              : item.latestVersion
          return {
            ...item,
            latestVersion,
            behind: isVersionBehind(item.installedVersion, latestVersion),
            liveSessions: 0,
            warnInPlaceNpm: false,
            canUpdate: false,
            hostOnline: false,
            hostState: target.state,
          }
        })
        return {
          host: target.host,
          hostname: target.hostname,
          owned: true,
          online: false,
          state: target.state,
          rawState: target.rawState,
          liveSessions: 0,
          tools: cached,
        }
      }

      const payload = probedByHost.get(target.host)
      const tools: ProviderToolUpdateStatus[] = (payload?.items ?? []).map((item) => {
        const mergedCfg = this.resolveToolOverride(
          target.host,
          target.hostname,
          item.slug,
          item.updateConfig,
          overrides,
        )
        this.toolAliases.set(`${target.host}:${item.slug}`, item.aliases ?? [])
        const installedVersion = item.installedVersion?.trim() || null
        const latestVersion = mergedCfg.latestPackage
          ? (latestByPkg.get(mergedCfg.latestPackage) ?? null)
          : null
        const behind = isVersionBehind(installedVersion, latestVersion)
        return {
          host: target.host,
          hostname: target.hostname,
          tool: item.slug,
          name: item.name,
          installedVersion,
          latestVersion,
          behind,
          liveSessions: 0,
          installPath: mergedCfg.installPath ?? item.installPath,
          updateCommand: mergedCfg.updateCommand,
          inPlaceNpm: mergedCfg.inPlaceNpm,
          warnInPlaceNpm: false,
          latestPackage: mergedCfg.latestPackage,
          configSource: mergedCfg.source,
          canUpdate: mergedCfg.updateCommand !== null && installedVersion !== null,
          hostOnline: true,
          hostState: target.state,
        }
      })
      if (tools.length > 0) this.lastKnownHostTools.set(target.host, structuredClone(tools))
      return {
        host: target.host,
        hostname: target.hostname,
        owned: true,
        online: true,
        state: target.state,
        rawState: target.rawState,
        versionsUnavailable: !Array.isArray(payload?.items),
        liveSessions: 0,
        tools,
      }
    })

    this.hosts = nextHosts
    this.applySessions(sessions)
    this.checkedLinks = links
    this.checkedAt = this.now()
  }

  private resolveToolOverride(
    host: string,
    hostname: string,
    slug: string,
    discovered: TetherToolVersionItem['updateConfig'],
    overrides: ProviderUpdatesConfig,
  ): TetherToolVersionItem['updateConfig'] {
    const override =
      overrides.hosts?.[host.toLowerCase()]?.[slug] ??
      overrides.hosts?.[hostname.toLowerCase()]?.[slug] ??
      overrides.defaults?.[slug]
    const fallbackPkg = discovered.latestPackage ?? DEFAULT_LATEST_PACKAGES[slug] ?? null
    if (!override) {
      return {
        ...discovered,
        latestPackage: fallbackPkg,
      }
    }
    return {
      installPath:
        override.installPath !== undefined ? override.installPath : discovered.installPath,
      updateCommand:
        override.updateCommand !== undefined ? override.updateCommand : discovered.updateCommand,
      inPlaceNpm: override.inPlaceNpm !== undefined ? override.inPlaceNpm : discovered.inPlaceNpm,
      latestPackage: override.latestPackage !== undefined ? override.latestPackage : fallbackPkg,
      source: 'host-config',
    }
  }

  private async getLatestVersion(pkg: string, force: boolean): Promise<string | null> {
    const cached = this.latestCache.get(pkg)
    const nowMs = this.now()
    if (!force && cached && nowMs - cached.at < NPM_CACHE_TTL_MS) {
      return cached.version
    }
    const raw = await this.fetchLatest(pkg).catch(() => null)
    const version = typeof raw === 'string' && parseSemver(raw) ? raw.trim() : null
    if (version !== null) {
      this.latestCache.set(pkg, { version, at: this.now() })
    } else {
      this.latestCache.delete(pkg)
    }
    return version
  }

  /** Start an update run for the chosen `(host, tool)` targets (or all currently behind online owned targets). */
  async startRun(
    requestedTargets?: Array<{ host: string; tool: string }>,
  ): Promise<{ runId: string; run: ProviderUpdateRun }> {
    if (this.activeRunId || this.startingRun) {
      throw new HttpError(409, 'A provider CLI update is already running')
    }
    this.startingRun = true
    try {
      // Wait for any in-flight or queued check, then refresh installed versions & ownership
      // so explicit targets cannot retry already-current, unverified, or reassigned tools.
      while (this.checkInFlight || this.pendingForcedCheck) {
        await (this.pendingForcedCheck ?? this.checkInFlight)
      }
      await this.check({ forceLatest: false })
      if (this.activeRunId) throw new HttpError(409, 'A provider CLI update is already running')

      const hostMap = new Map(this.hosts.map((host) => [host.host, host]))
      const resolved: Array<{
        hostEntry: ProviderHostStatus
        toolEntry: ProviderToolUpdateStatus | null
        toolSlug: string
      }> = []

      if (requestedTargets) {
        const seen = new Set<string>()
        for (const req of requestedTargets) {
          if (!HOST_NAME_RE.test(req.host) || !TOOL_SLUG_RE.test(req.tool)) {
            throw new HttpError(422, 'Invalid update target')
          }
          const key = `${req.host}:${req.tool}`
          if (seen.has(key)) continue
          seen.add(key)
          const hostEntry = hostMap.get(req.host)
          if (!hostEntry) {
            throw new HttpError(403, `Host ${req.host} is not managed by this hub`)
          }
          const toolEntry = hostEntry.tools.find((t) => t.tool === req.tool) ?? null
          if (hostEntry.online) {
            if (hostEntry.versionsUnavailable) {
              throw new HttpError(400, `Couldn’t verify tool versions on ${hostEntry.hostname}`)
            }
            if (!toolEntry?.updateCommand) {
              throw new HttpError(
                400,
                `No update command is configured for ${req.tool} on ${hostEntry.hostname}`,
              )
            }
            if (!toolEntry.canUpdate) {
              throw new HttpError(
                400,
                `Installed version of ${toolEntry.name} on ${hostEntry.hostname} is unavailable`,
              )
            }
            if (!toolEntry.latestVersion) {
              throw new HttpError(
                400,
                `Latest version of ${toolEntry.name} on ${hostEntry.hostname} is unavailable`,
              )
            }
            if (!toolEntry.behind) {
              throw new HttpError(
                400,
                `${toolEntry.name} on ${hostEntry.hostname} is already up to date`,
              )
            }
          }
          resolved.push({ hostEntry, toolEntry, toolSlug: req.tool })
        }
      } else {
        for (const hostEntry of this.hosts) {
          if (!hostEntry.online) continue
          for (const toolEntry of hostEntry.tools) {
            if (toolEntry.behind && toolEntry.canUpdate) {
              resolved.push({ hostEntry, toolEntry, toolSlug: toolEntry.tool })
            }
          }
        }
      }

      if (resolved.length === 0) {
        throw new HttpError(400, 'No updatable tools selected')
      }

      const runId = randomUUID()
      const startedAt = this.now()
      const logDir = join(this.dataDir, 'provider-updates', 'logs')
      mkdirSync(logDir, { recursive: true })
      const logFile = join(logDir, `${runId}.log`)

      const targets: ProviderUpdateRunTarget[] = resolved.map(
        ({ hostEntry, toolEntry, toolSlug }) => ({
          host: hostEntry.host,
          hostname: hostEntry.hostname,
          tool: toolSlug,
          name: toolEntry?.name ?? toolSlug,
          beforeVersion: toolEntry?.installedVersion ?? null,
          afterVersion: null,
          latestVersion: toolEntry?.latestVersion ?? null,
          outcome: hostEntry.online ? 'pending' : 'skipped_off',
          error: null,
          startedAt: null,
          finishedAt: hostEntry.online ? null : startedAt,
        }),
      )

      const run: ProviderUpdateRun = {
        runId,
        status: 'running',
        outcome: 'running',
        completed: targets.filter((t) => t.outcome === 'skipped_off').length,
        total: targets.length,
        startedAt,
        finishedAt: null,
        targets,
      }

      const record: RunRecord = {
        run,
        lines: [],
        logFile,
        listeners: new Set(),
      }
      this.runs.set(runId, record)
      this.trimRunHistory()
      this.activeRunId = runId
      this.lastRunId = runId

      void this.executeRun(record, resolved)
      return { runId, run: structuredClone(run) }
    } finally {
      this.startingRun = false
    }
  }

  private async executeRun(
    record: RunRecord,
    resolved: Array<{
      hostEntry: ProviderHostStatus
      toolEntry: ProviderToolUpdateStatus | null
      toolSlug: string
    }>,
  ): Promise<void> {
    const notify = (event: RunStreamEvent) => {
      for (const listener of [...record.listeners]) {
        try {
          listener(event)
        } catch {
          record.listeners.delete(listener)
        }
      }
    }
    const appendLog = (line: string) => {
      if (record.lines.length < MAX_LOG_LINES) record.lines.push(line)
      try {
        appendFileSync(record.logFile, `${line}\n`, 'utf8')
      } catch {
        // Keep streaming even if log disk write fails.
      }
      notify({ type: 'log', line })
    }
    const emitProgress = () => {
      notify({ type: 'progress', run: structuredClone(record.run) })
    }

    let finalOutcome: UpdateRunOutcome = 'failed'
    try {
      for (let i = 0; i < resolved.length; i += 1) {
        const entry = resolved[i]
        const target = record.run.targets[i]
        if (!entry || !target) continue
        const { hostEntry, toolEntry } = entry

        if (!hostEntry.online) {
          appendLog(`[${hostEntry.hostname}] off — skipped ${target.name}`)
          emitProgress()
          continue
        }

        const command = toolEntry?.updateCommand
        if (!command) {
          target.outcome = 'failed'
          target.error = 'No update command configured'
          target.finishedAt = this.now()
          record.run.completed += 1
          appendLog(`[${hostEntry.hostname}] ${target.name}: no update command configured`)
          emitProgress()
          continue
        }

        target.outcome = 'running'
        target.startedAt = this.now()
        appendLog(
          `[${hostEntry.hostname}] updating ${target.name}${target.beforeVersion && target.latestVersion ? ` (${target.beforeVersion} → ${target.latestVersion})` : ''}…`,
        )
        emitProgress()

        const unitName = `aico-cli-update-${record.run.runId.slice(0, 8)}-${target.tool}`
        let argv: string[]
        if (hostEntry.host === 'local') {
          argv = buildLocalSystemdUpdateArgv(unitName, command)
        } else {
          // A preceding update can take a while. Never reuse a socket from the version check.
          const roster = await this.tether.hostRoster().catch(() => null)
          const policy = this.fleetPolicy()
          const control = roster?.items.find(
            (host) =>
              host.name === hostEntry.host &&
              isOwnedHost(host, policy) &&
              host.state === 'connected',
          )?.control
          if (!control) {
            target.outcome = 'skipped_off'
            target.finishedAt = this.now()
            record.run.completed += 1
            appendLog(`[${hostEntry.hostname}] unavailable — skipped ${target.name}`)
            emitProgress()
            continue
          }
          argv = buildRemoteSystemdUpdateArgv(control, unitName, command)
        }

        let result: CommandStreamResult
        try {
          result = await this.runCmd(argv, (line) => {
            appendLog(`[${hostEntry.hostname}:${target.tool}] ${line}`)
          })
        } catch {
          result = { code: null, error: 'Could not run the update command.' }
        }

        const afterVersion =
          result.code === 0 ? await this.probeSingleToolVersion(hostEntry.host, target.tool) : null
        target.afterVersion = afterVersion
        target.finishedAt = this.now()
        record.run.completed += 1
        const change = compareSemver(afterVersion, target.beforeVersion)
        if (result.code === 0 && !afterVersion && hostEntry.host !== 'local') {
          const roster = await this.tether.hostRoster().catch(() => null)
          const policy = this.fleetPolicy()
          if (
            roster &&
            !roster.items.some(
              (h) => h.name === hostEntry.host && isOwnedHost(h, policy) && h.state === 'connected',
            )
          ) {
            target.outcome = 'unverified'
            appendLog(`[${hostEntry.hostname}] disconnected before verification — ${target.name}`)
            emitProgress()
            continue
          }
        }
        if (result.code !== 0 || !afterVersion || change === -1) {
          target.outcome = 'failed'
          target.error =
            result.code !== 0
              ? result.error || `Update command exited with code ${result.code ?? 'unknown'}`
              : !afterVersion
                ? 'Couldn’t verify the installed version. Check again.'
                : `An older version was installed (${afterVersion}).`
          appendLog(`[${hostEntry.hostname}] ${target.name} failed: ${target.error}`)
        } else if (change === 1 || (change === null && afterVersion !== target.beforeVersion)) {
          target.outcome = 'updated'
          appendLog(
            `[${hostEntry.hostname}] ${target.name} updated (${target.beforeVersion ?? 'none'} → ${afterVersion})`,
          )
        } else {
          target.outcome = 'unchanged'
          appendLog(
            `[${hostEntry.hostname}] ${target.name} finished unchanged (${afterVersion ?? target.beforeVersion ?? 'unknown'})`,
          )
        }
        emitProgress()
      }

      const outcomes = record.run.targets.map((t) => t.outcome)
      if (outcomes.includes('failed')) {
        finalOutcome = 'failed'
      } else if (outcomes.includes('unverified')) {
        finalOutcome = 'unverified'
      } else if (outcomes.every((outcome) => outcome === 'skipped_off')) {
        finalOutcome = 'skipped'
      } else if (outcomes.includes('unchanged') || !outcomes.includes('updated')) {
        finalOutcome = 'unchanged'
      } else {
        finalOutcome = 'updated'
      }

      // Refresh cached state & discovered models while still holding activeRunId so another
      // run cannot overlap post-check and listeners see refreshed versions on `done`.
      if (finalOutcome !== 'skipped') {
        try {
          if (this.checkInFlight) await this.checkInFlight.catch(() => undefined)
          await this.check({ forceLatest: false })
        } catch {
          // Keep run outcome intact even if post-check fails.
        }
      }
    } catch (error) {
      const message =
        error instanceof Error && error.message ? error.message : 'Update run failed unexpectedly.'
      for (const target of record.run.targets) {
        if (target.outcome === 'pending' || target.outcome === 'running') {
          target.outcome = 'failed'
          target.error = message
          target.finishedAt = this.now()
        }
      }
      record.run.completed = record.run.targets.filter(
        (t) => t.outcome !== 'pending' && t.outcome !== 'running',
      ).length
      finalOutcome = 'failed'
      appendLog(`[aico] update run failed: ${message}`)
    } finally {
      record.run.outcome = finalOutcome
      record.run.status = 'done'
      record.run.finishedAt ??= this.now()
      if (this.activeRunId === record.run.runId) this.activeRunId = null
      notify({ type: 'done', run: structuredClone(record.run) })
      record.listeners.clear()
    }
  }

  private async probeSingleToolVersion(host: string, toolSlug: string): Promise<string | null> {
    try {
      const query = new URLSearchParams()
      if (host !== 'local') query.set('host', host)
      const path = query.size ? `/v1/tool-versions?${query}` : '/v1/tool-versions'
      const { body } = await this.tether.request<TetherToolVersionsPayload>('GET', path)
      const found = body?.items?.find((item) => item.slug === toolSlug)
      return found?.installedVersion?.trim() || null
    } catch {
      return null
    }
  }

  /** Read a run's current status and buffered log lines (or null if unknown). */
  getRunLog(runId: string): { run: ProviderUpdateRun; lines: string[]; text: string } | null {
    const record = this.runs.get(runId)
    if (!record) return null
    return {
      run: structuredClone(record.run),
      lines: [...record.lines],
      text: record.lines.join('\n'),
    }
  }

  /** Subscribe to live SSE events for a run; returns null if runId is unknown. */
  subscribeRun(
    runId: string,
    listener: (event: RunStreamEvent) => void,
  ): { snapshot: { run: ProviderUpdateRun; lines: string[] }; unsubscribe: () => void } | null {
    const record = this.runs.get(runId)
    if (!record) return null
    const snapshot = { run: structuredClone(record.run), lines: [...record.lines] }
    if (record.run.status === 'running') {
      record.listeners.add(listener)
    }
    return {
      snapshot,
      unsubscribe: () => {
        record.listeners.delete(listener)
      },
    }
  }

  private trimRunHistory(): void {
    while (this.runs.size > MAX_RUN_HISTORY) {
      const oldest = this.runs.keys().next().value
      if (!oldest || oldest === this.activeRunId || oldest === this.lastRunId) break
      this.runs.delete(oldest)
    }
  }

  private buildSnapshot(): ProviderUpdatesSnapshot {
    let behindCount = 0
    for (const host of this.hosts) {
      if (!host.owned || !host.online) continue
      for (const tool of host.tools) {
        if (tool.behind && tool.canUpdate) behindCount += 1
      }
    }
    const activeRun = this.activeRunId ? (this.runs.get(this.activeRunId)?.run ?? null) : null
    const lastRun = this.lastRunId ? (this.runs.get(this.lastRunId)?.run ?? null) : null
    const { summary } = summarizeCatalog(this.dataDir, this.now())
    return {
      checkedAt: this.checkedAt,
      checking: this.checkInFlight !== null || this.pendingForcedCheck !== null,
      behindCount,
      ...(this.sessionsUnavailable ? { sessionsUnavailable: true } : {}),
      hosts: structuredClone(this.hosts),
      activeRun: activeRun ? structuredClone(activeRun) : null,
      lastRun: lastRun ? structuredClone(lastRun) : null,
      models: summary,
    }
  }
}

export function registerProviderUpdateRoutes(
  router: Router,
  deps: ProviderUpdatesDeps,
): ProviderUpdatesService {
  const service = new ProviderUpdatesService(deps)

  router.on('GET', '/api/provider-updates', () => service.getStatus(), { ownerOnly: true })

  router.on('POST', '/api/provider-updates/check', () => service.check({ forceLatest: true }), {
    ownerOnly: true,
  })

  router.on(
    'POST',
    '/api/provider-updates/run',
    async (ctx) => {
      const body = objectBody(await ctx.body())
      let targets: Array<{ host: string; tool: string }> | undefined
      if (body.targets !== undefined) {
        if (!Array.isArray(body.targets)) {
          throw new HttpError(422, 'targets must be an array')
        }
        targets = body.targets.map((entry) => {
          if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
            throw new HttpError(422, 'each target must be an object')
          }
          const item = entry as Record<string, unknown>
          if (typeof item.host !== 'string' || typeof item.tool !== 'string') {
            throw new HttpError(422, 'each target needs host and tool strings')
          }
          return { host: item.host, tool: item.tool }
        })
      }
      const started = await service.startRun(targets)
      sendJson(ctx.res, 202, started)
      return RAW
    },
    { ownerOnly: true },
  )

  router.on(
    'GET',
    '/api/provider-updates/log/:runId',
    (ctx) => {
      const runId = ctx.params.runId ?? ''
      const wantsStream =
        ctx.query.get('stream') === '1' ||
        (ctx.req.headers.accept ?? '').includes('text/event-stream')
      if (!wantsStream) {
        const log = service.getRunLog(runId)
        if (!log) throw new HttpError(404, 'Unknown update run')
        return { runId, ...log }
      }

      const sub = service.subscribeRun(runId, (event) => {
        if (ctx.res.writableEnded) return
        ctx.res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
        if (event.type === 'done') {
          ctx.res.end()
        }
      })
      if (!sub) throw new HttpError(404, 'Unknown update run')

      ctx.res.statusCode = 200
      ctx.res.setHeader('Content-Type', 'text/event-stream; charset=utf-8')
      ctx.res.setHeader('Cache-Control', 'no-store')
      ctx.res.setHeader('Connection', 'keep-alive')
      for (const line of sub.snapshot.lines) {
        ctx.res.write(`event: log\ndata: ${JSON.stringify({ type: 'log', line })}\n\n`)
      }
      ctx.res.write(
        `event: progress\ndata: ${JSON.stringify({ type: 'progress', run: sub.snapshot.run })}\n\n`,
      )
      if (sub.snapshot.run.status === 'done') {
        ctx.res.write(
          `event: done\ndata: ${JSON.stringify({ type: 'done', run: sub.snapshot.run })}\n\n`,
        )
        ctx.res.end()
      } else {
        ctx.req.once('close', () => sub.unsubscribe())
      }
      return RAW
    },
    { ownerOnly: true },
  )

  // Merged static + models.discovered.json overlay catalog (readable by owner and collaborators).
  router.on('GET', '/api/models', () => service.modelCatalog(), { collaborator: true })

  return service
}
