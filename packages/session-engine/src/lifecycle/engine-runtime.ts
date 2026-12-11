// Shared runtime configuration, durability boundary, locks, admission and low-level
// helpers for Tether's session lifecycle engine. One daemon process serves one
// instance, so module state here is per instance.

import { execFile, execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { readdir, readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { hostAdmissionPath, readHostAdmission } from '@aico/shared/host-admission'
import { AgentAdmissionDenied } from '@aico/shared/host-pressure'
import type { EventBus } from '../events'
import { agentExitMarkerDir, ownsTmuxServerUnit, type TetherPaths } from '../paths'
import {
  type AdmissionRequest,
  type AdmissionTicket,
  AgentAdmission,
  observeAgentScopes,
} from './agent-admission'
import { getTmuxServer, getWidget, type TmuxServerRow, type WidgetRow } from './catalog'
import {
  CoalescedLifecycleIntent,
  LifecycleOwnerLock,
  type LifecycleOwnerToken,
} from './lifecycle-guard'
import {
  type BoundaryVerdict,
  LIFETIME_BOUNDARY_ENV,
  type LifetimeBoundary,
  parseLifetimeBoundary,
  verifyDurableUserManager,
} from './lifetime-boundary'
import { currentLifecycleInstance, isOwnedPaneScope } from './ownership'
import { internalTarget, type TmuxTarget, tmuxConf } from './tmux'
import { ensureBlankSlateWorkspace, isBlankSlateRoot } from './tui/blank-slate'
import { agentProcessNames } from './tui/registry'

export const execFileAsync = promisify(execFile)
const LOGINCTL_BIN = '/usr/bin/loginctl'
export const PS_BIN = '/usr/bin/ps'
export const SYSTEMCTL_BIN = '/usr/bin/systemctl'
export const SYSTEMD_RUN_BIN = '/usr/bin/systemd-run'
export const TMUX_BIN = '/usr/bin/tmux'
export const SYSTEMD_QUERY_TIMEOUT_MS = 2_000
export const SYSTEMD_STOP_TIMEOUT_MS = 5_000
export const TMUX_QUERY_TIMEOUT_MS = 2_000
export const PANE_SCOPE_POLL_MS = 25

export interface PtySize {
  cols: number
  rows: number
}

export interface EngineConfig {
  paths: TetherPaths
  events: EventBus | null
  /** Base environment the server allow-list filters (the daemon's own). */
  env: NodeJS.ProcessEnv
  /** Resolve a project id to its root (registry/local provider cache). */
  projectRoot: (projectId: string) => string | null
  /** The desktop session's current graphical variables; they win over `env`. */
  graphicalEnv?: () => Record<string, string>
  /** Whether Aico's project registry lists a project, for context delivery
   * (the daemon passes it; without it a delivery skips the check). */
  registeredProject?: (projectId: string) => boolean
}

let config: EngineConfig | null = null
let lifetimeBoundary: LifetimeBoundary = 'logind'

export function cfg(): EngineConfig {
  if (!config) throw new Error('lifecycle engine is not configured')
  return config
}

export function getConfig(): EngineConfig | null {
  return config
}

export function getLifetimeBoundary(): LifetimeBoundary {
  return lifetimeBoundary
}

function stateDir(): string {
  return cfg().paths.stateDir
}

export function tmuxConfPath(): string {
  return join(stateDir(), 'tmux.conf')
}

export function ensureTmuxConf(): void {
  mkdirSync(stateDir(), { recursive: true, mode: 0o700 })
  writeFileSync(tmuxConfPath(), tmuxConf())
}

/** Where pane supervisors record each agent's fate (crash recovery reads it). */
export function supervisorExitDir(): string | null {
  return config ? agentExitMarkerDir(config.paths) : null
}

/** Tether: `/run/user/<uid>/aico` on `default`, the instance's own
 * `pane-exits` directory otherwise (src/config.ts). */
export function paneExitEventDirectory(): string | null {
  return config?.paths.paneExitMarkerDir ?? null
}

/** Bind the instance. The daemon calls this once before `startLifecycle`. */
export function configureEngine(next: EngineConfig): void {
  // An unsupported TETHER_LIFETIME_BOUNDARY refuses daemon startup here.
  lifetimeBoundary = parseLifetimeBoundary(next.env[LIFETIME_BOUNDARY_ENV])
  config = next
}

// --- host admission --------------------------------------------------------

/** Latest deferral reason per session; cleared on each new start attempt. */
const agentAdmissionReasons = new Map<string, string>()
const agentAdmission = new AgentAdmission(
  {
    meminfo: () => readFile('/proc/meminfo', 'utf8'),
    memoryPressure: () => readFile('/proc/pressure/memory', 'utf8'),
    activeAgentScopes: () => {
      const uid = process.getuid?.()
      if (uid === undefined) throw new Error('uid unavailable')
      return observeAgentScopes({
        fs: {
          listDirectories: async (path) =>
            (await readdir(path, { withFileTypes: true }))
              .filter((entry) => entry.isDirectory())
              .map((entry) => entry.name),
          readFile: (path) => readFile(path, 'utf8'),
        },
        appSliceDir: `/sys/fs/cgroup/user.slice/user-${uid}.slice/user@${uid}.service/app.slice`,
        isPaneScope: isOwnedPaneScope,
        agentProcessNames: agentProcessNames(),
      })
    },
    hostVerdict: () => readHostAdmission(hostAdmissionPath()),
  },
  {
    // Numbers and identifiers only: never prompt, session or terminal content.
    record: (observation) => console.log(`[tether:admission] ${JSON.stringify(observation)}`),
  },
)

/** Reserve host capacity for a new agent TUI. Shells and live reconnects never call this. */
export async function reserveAgentLaunch(request: AdmissionRequest): Promise<AdmissionTicket> {
  try {
    const ticket = await agentAdmission.reserve(request)
    agentAdmissionReasons.delete(request.widgetId)
    return ticket
  } catch (error) {
    const message =
      error instanceof AgentAdmissionDenied
        ? error.message
        : 'Tether deferred this agent launch: host admission failed unexpectedly. Nothing was started; retry shortly.'
    agentAdmissionReasons.set(request.widgetId, message)
    throw error instanceof AgentAdmissionDenied
      ? error
      : new AgentAdmissionDenied('host admission failed unexpectedly.')
  }
}

export function getAgentAdmissionReason(widgetId: string): string | undefined {
  return agentAdmissionReasons.get(widgetId)
}

// --- lifecycle ownership lock & phase state --------------------------------

// Serialize destructive operations per durable session. One lock per process:
// the v1 API, the legacy owner socket, the root routes and pane-exit
// reconciliation all go through it.
export const lifecycleOwners = new LifecycleOwnerLock()
// A confirmed retirement is an explicit caller intent, not a best-effort probe.
// Coalesce repeat requests while another lifecycle operation owns the session,
// and consume the intent only after retirement acquires that exact token.
export const widgetRetireIntents = new CoalescedLifecycleIntent()

let drainRetireHook: ((widgetId: string) => void) | null = null
let releaseDeferredPaneExitHook: ((serverId: string) => void) | null = null

export function registerRetireDrainer(fn: (widgetId: string) => void): void {
  drainRetireHook = fn
}

export function registerPaneExitReleaseHook(fn: (serverId: string) => void): void {
  releaseDeferredPaneExitHook = fn
}

export function releaseLifecycleOwner(
  widgetId: string,
  owner: LifecycleOwnerToken,
  knownServerId?: string | null,
): void {
  if (!lifecycleOwners.release(owner)) return
  // A confirmed retire has priority over watcher reconciliation for the same
  // session. Acquire it synchronously after release; the watcher then observes
  // the held token and defers instead of repeatedly winning the race.
  if (widgetRetireIntents.isPending(widgetId)) drainRetireHook?.(widgetId)
  const serverId = knownServerId ?? getWidget(widgetId)?.tmuxServerId
  if (serverId) releaseDeferredPaneExitHook?.(serverId)
}

let quitting = false
let durableUserManager = false
let durableUnavailableReason = 'user linger is not enabled'

export type LifecycleState = 'reconciling' | 'ready' | 'disabled'
let lifecycleState: LifecycleState = 'reconciling'
let readyPromise: Promise<void> = Promise.resolve()

export function isQuitting(): boolean {
  return quitting
}

export function setQuitting(value: boolean): void {
  quitting = value
}

export function lifecycleStatus(): LifecycleState {
  return lifecycleState
}

export function setLifecycleState(next: LifecycleState): void {
  lifecycleState = next
}

/** Mutations await startup reconciliation. */
export function whenReady(): Promise<void> {
  return readyPromise
}

export function setReadyPromise(next: Promise<void>): void {
  readyPromise = next
}

export function lingerEnabled(): boolean {
  return durableUserManager
}

export function getDurableUnavailableReason(): string {
  return durableUnavailableReason
}

function readTextOrNull(path: string): string | null {
  try {
    return readFileSync(path, 'utf8')
  } catch {
    return null
  }
}

export function detectAndRecordDurableUserManager(): BoundaryVerdict {
  const uid = process.getuid?.()
  const verdict: BoundaryVerdict =
    uid === undefined
      ? {
          durable: false,
          reason: lifetimeBoundary === 'container' ? 'uid unavailable' : durableUnavailableReason,
        }
      : verifyDurableUserManager(lifetimeBoundary, {
          linger: () => {
            try {
              return execFileSync(
                LOGINCTL_BIN,
                ['show-user', String(uid), '--property=Linger', '--value'],
                { encoding: 'utf8', timeout: SYSTEMD_QUERY_TIMEOUT_MS },
              )
            } catch {
              return null
            }
          },
          container: {
            uid,
            containerEnvFile: () => existsSync('/run/.containerenv'),
            systemdContainer: () =>
              readTextOrNull('/run/systemd/container') || cfg().env.container || null,
            userManagerState: () => {
              // Exits non-zero for every state but running; the state is on stdout.
              const result = spawnSync(SYSTEMCTL_BIN, ['--user', 'is-system-running'], {
                encoding: 'utf8',
                timeout: SYSTEMD_QUERY_TIMEOUT_MS,
              })
              return result.error ? null : result.stdout
            },
            ownCgroup: () => readTextOrNull('/proc/self/cgroup'),
          },
        })
  durableUserManager = verdict.durable
  if (!verdict.durable) durableUnavailableReason = verdict.reason
  return verdict
}

// --- ensure failures, launch guard & abandoned scope hook ------------------

/** Why the last ensure for a session did not launch (API error mapping). */
export type EnsureFailure =
  | { code: 'admission_denied'; reason: string }
  | { code: 'linger_required'; reason: string }
  | { code: 'workload_unavailable'; reason: string }
  | { code: 'outcome_uncertain'; reason: string }

const ensureFailures = new Map<string, EnsureFailure>()

/** A thrown value's message for API callers. A non-Error is not stringified:
 * it may carry anything, a stack included (CodeQL js/stack-trace-exposure). */
export function failureReason(error: unknown): string {
  return error instanceof Error ? error.message : 'unexpected failure'
}

export function fail(widgetId: string, failure: EnsureFailure): false {
  ensureFailures.set(widgetId, failure)
  return false
}

export function clearEnsureFailure(widgetId: string): void {
  ensureFailures.delete(widgetId)
}

export function lastEnsureFailure(widgetId: string): EnsureFailure | undefined {
  return ensureFailures.get(widgetId)
}

let launchGuard: ((widgetId: string) => boolean) | null = null

/** Crash recovery: sessions whose fresh start must wait for its resume. */
export function setLaunchGuard(guard: ((widgetId: string) => boolean) | null): void {
  launchGuard = guard
}

export function isLaunchGuarded(widgetId: string): boolean {
  return Boolean(launchGuard?.(widgetId))
}

/** A session whose pane scope is gone, seen before Tether clears the scope
 * fields: the exact unit and invocation crash recovery looks up in the
 * journal. `startup` marks startup reconciliation (a reboot or a daemon
 * restart), which crash recovery leaves to reboot continuity. */
export interface AbandonedScope {
  widgetId: string
  scopeUnit: string
  scopeInvocationId: string | null
  tmuxServerId: string | null
  serverUnit: string | null
  serverInvocationId: string | null
  serverDead: boolean
  startup: boolean
  at: number
}

let abandonedScopeListener: ((event: AbandonedScope) => void) | null = null

export function onAbandonedScope(listener: ((event: AbandonedScope) => void) | null): void {
  abandonedScopeListener = listener
}

export function reportAbandonedScope(row: WidgetRow): void {
  if (!abandonedScopeListener || !row.scopeUnit) return
  const server = row.tmuxServerId ? getTmuxServer(row.tmuxServerId) : undefined
  try {
    abandonedScopeListener({
      widgetId: row.id,
      scopeUnit: row.scopeUnit,
      scopeInvocationId: row.scopeInvocationId,
      tmuxServerId: row.tmuxServerId,
      serverUnit: server?.scopeUnit ?? null,
      serverInvocationId: server?.invocationId ?? null,
      serverDead: server?.phase === 'dead',
      startup: lifecycleState !== 'ready',
      at: Date.now(),
    })
  } catch (error) {
    console.error('[tether:lifecycle] abandoned-scope listener failed:', error)
  }
}

// --- low-level widget, target & filesystem helpers -------------------------

export function logWidgetEvent(
  widgetId: string,
  event: string,
  data: Record<string, unknown>,
): void {
  // Tether keeps lifecycle events in its journal: identifiers only, never content.
  console.log(`[tether:event] ${JSON.stringify({ widget: widgetId, event, ...data })}`)
}

export function isDir(path: string): boolean {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}

// The directory a session's pane spawns in: the project root cached on its
// row (resolved once at create/switch time, so no provider call runs on the
// create/respawn path). A vanished root falls back to $HOME so a stale binding
// never strands the pane.
export function cwdForWidget(widgetId: string): string {
  const row = getWidget(widgetId)
  const root = row?.projectRoot
  if (root && isBlankSlateRoot(root)) ensureBlankSlateWorkspace(root)
  if (root && isDir(root)) return root
  return cfg().env.HOME ?? homedir()
}

export function tmuxTargetForWidget(widgetId: string): TmuxTarget {
  const row = getWidget(widgetId)
  const server = row?.tmuxServerId ? getTmuxServer(row.tmuxServerId) : undefined
  const target = internalTarget(widgetId)
  return {
    socket: server?.socketPath ?? target.socket,
    session: row?.tmuxSessionId ?? target.session,
  }
}

/** Commands that operate on a pane (rather than the whole session) use the
 * server-stable pane id after ownership promotion. This prevents a manually
 * selected/active pane from redirecting replacement or launch work. */
export function tmuxPaneTargetForWidget(widgetId: string): TmuxTarget {
  const target = tmuxTargetForWidget(widgetId)
  const paneId = getWidget(widgetId)?.paneId
  return paneId ? { ...target, session: paneId } : target
}

/**
 * Tether: which catalogued servers this instance may observe and reconcile.
 * Managed rows must carry this instance's unit name; legacy-observed rows (the
 * historical shared socket) belong to `default` only. Anything else is foreign
 * evidence, kept but never probed, adopted or stopped.
 */
export function ownsServerRow(server: TmuxServerRow): boolean {
  if (server.kind === 'legacy-observed') return currentLifecycleInstance() === 'default'
  return ownsTmuxServerUnit(currentLifecycleInstance(), server.scopeUnit)
}

export function tmuxErrorText(error: unknown): string {
  if (!error || typeof error !== 'object') return ''
  const value = (error as { stderr?: string | Buffer }).stderr
  return Buffer.isBuffer(value) ? value.toString('utf8') : (value ?? '')
}
