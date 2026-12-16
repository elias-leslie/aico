// Verified session status cache, ordered session event publishing, post-launch
// context-hook probing, coordinator lane promotion, and live TUI metadata
// reconciliation.

import type { SessionStatus } from '@aico/tether-client/client/contracts'
import {
  coordinatorRoleLanes,
  getWidget,
  listLanes,
  listSessions,
  listWidgets,
  promoteCoordinatorLanes,
  setWidgetTool,
  type WidgetRow,
} from './catalog'
import { displayTitle } from './display'
import { agentExitOf } from './engine-env'
import { rootManagedGateState } from './engine-pane'
import {
  clearEnsureFailure,
  execFileAsync,
  getConfig,
  isQuitting,
  lifecycleStatus,
  PS_BIN,
  TMUX_BIN,
  TMUX_QUERY_TIMEOUT_MS,
  tmuxPaneTargetForWidget,
} from './engine-runtime'
import { isNeverAllocatedWidget } from './lifecycle-guard'
import { sessionGeneration } from './owner-retirement'
import { MANAGED_LIFECYCLE_VERSION } from './ownership'
import { sessionSpec } from './root-launch'
import { terminalClientEnv } from './terminal-env'
import { panePidTargetArgs } from './tmux'
import { ensureContext } from './tui/context'
import { forgetDelivery, withLastDelivery } from './tui/delivery'
import { detectTuiFromProcessTree, parseProcessTable } from './tui/detect'
import { getTui, listTuis } from './tui/registry'
import type { ContextStatus, TuiSpec } from './tui/spec'

export type { SessionStatus }

// --- status cache ----------------------------------------------------------

/** Last verified status per session, keyed by the generation it was computed
 * for. List answers from here; GET re-verifies. */
const statusCache = new Map<string, { generation: string; status: SessionStatus }>()
let generationOf: (row: WidgetRow) => string = () => ''

export function setGenerationFunction(fn: (row: WidgetRow) => string): void {
  generationOf = fn
}

export async function verifySessionStatus(row: WidgetRow): Promise<SessionStatus> {
  let status: SessionStatus
  if (isNeverAllocatedWidget(row)) status = 'pending'
  else if (
    row.lifecycleVersion >= MANAGED_LIFECYCLE_VERSION &&
    row.launchState === 'dispatched' &&
    (await rootManagedGateState(row)) === 'active-workload'
  )
    status = 'running'
  else status = 'uncertain'
  statusCache.set(row.id, { generation: generationOf(row), status })
  return status
}

export function cachedSessionStatus(row: WidgetRow): SessionStatus {
  const cached = statusCache.get(row.id)
  if (cached && cached.generation === generationOf(row)) return cached.status
  if (isNeverAllocatedWidget(row)) return 'pending'
  return 'uncertain'
}

/** True when the status cache holds an answer for the row's current generation. */
export function hasVerifiedStatus(row: WidgetRow): boolean {
  return statusCache.get(row.id)?.generation === generationOf(row)
}

// --- ordered session events ------------------------------------------------

/** Builds the session snapshot carried by session events (the API descriptor).
 * Set by the daemon; without it events carry ids and generations only. */
let snapshotOf: ((row: WidgetRow) => Record<string, unknown>) | null = null

export function setSessionSnapshotFunction(
  fn: ((row: WidgetRow) => Record<string, unknown>) | null,
): void {
  snapshotOf = fn
}

const publishedGenerations = new Map<string, string>()
const publishedTitles = new Map<string, string>()
let sessionEventChain: Promise<void> = Promise.resolve()

interface PublishOptions {
  /** Publish `session.updated` even when the generation is unchanged. */
  force?: boolean
  /** Publish `session.ended` for an absent row even if never announced. */
  ended?: boolean
}

export function seedPublishedGenerations(): void {
  for (const row of listSessions()) publishedGenerations.set(row.id, generationOf(row))
}

/**
 * Announce a session change. Session events go through one ordered queue so a
 * status check that has to touch tmux can never reorder them. The event carries
 * the session's descriptor (`session`) with a status verified for the exact
 * generation it announces.
 */
export function publishSession(widgetId: string, options: PublishOptions = {}): void {
  sessionEventChain = sessionEventChain
    .then(() => publishSessionNow(widgetId, options))
    .catch((error) => console.error(`[tether] session event for ${widgetId} failed:`, error))
}

async function publishSessionNow(widgetId: string, options: PublishOptions): Promise<void> {
  const events = getConfig()?.events
  if (!events) return
  let row = getWidget(widgetId)
  if (!row) {
    publishedTitles.delete(widgetId)
    if (publishedGenerations.delete(widgetId) || options.ended)
      events.publish('session.ended', { id: widgetId })
    return
  }
  const generation = generationOf(row)
  if (publishedGenerations.get(widgetId) === generation && !options.force) return
  if (snapshotOf && !hasVerifiedStatus(row) && lifecycleStatus() !== 'disabled') {
    try {
      await verifySessionStatus(row)
    } catch {
      // The snapshot reports the cached (uncertain) status.
    }
    row = getWidget(widgetId)
    if (!row) {
      publishedTitles.delete(widgetId)
      if (publishedGenerations.delete(widgetId) || options.ended)
        events.publish('session.ended', { id: widgetId })
      return
    }
  }
  const current = generationOf(row)
  if (publishedGenerations.get(widgetId) === current && !options.force) return
  const created = !publishedGenerations.has(widgetId)
  publishedGenerations.set(widgetId, current)
  const data: Record<string, unknown> = { id: widgetId, generation: current }
  if (snapshotOf) data.session = snapshotOf(row)
  events.publish(created ? 'session.created' : 'session.updated', data)
  // A lane's badge names its coordinator: a renamed coordinator retitles them.
  const title = displayTitle(row)
  const before = publishedTitles.get(widgetId)
  publishedTitles.set(widgetId, title)
  if (row.coordinator && before !== undefined && before !== title)
    for (const lane of listLanes(widgetId)) publishSession(lane, { force: true })
}

/** Resolves once every queued session event has been published (tests, shutdown). */
export function flushSessionEvents(): Promise<void> {
  return sessionEventChain
}

export function publishCatalogChanges(): void {
  const live = new Set<string>()
  for (const row of listSessions()) {
    live.add(row.id)
    publishSession(row.id)
  }
  for (const id of [...publishedGenerations.keys()]) if (!live.has(id)) publishSession(id)
}

/** Announce a session change made outside the engine (rename, view title). */
export function notifySessionChanged(widgetId: string, options: PublishOptions = {}): void {
  publishSession(widgetId, options)
}

// --- post-launch context hook status ---------------------------------------

// Latest best-effort TUI context state per session. Missing state is visible
// degradation, never authority to block the native model launch.
export type ContextHookStatus = ContextStatus & {
  slug: string
  applicable: boolean
  checkedAt: number
}

const contextStatuses = new Map<string, ContextHookStatus>()

export function contextStatus(widgetId: string): ContextHookStatus | null {
  return contextStatuses.get(widgetId) ?? null
}

function publishContextStatus(widgetId: string, tool: TuiSpec, status: ContextStatus): void {
  console.log(`[tether] ${tool.slug} context ${status.state}: ${status.detail}`)
  const previous = contextStatuses.get(widgetId)
  contextStatuses.set(widgetId, {
    slug: tool.slug,
    state: status.state,
    detail: status.detail,
    applicable: tool.command.length > 0,
    checkedAt: Date.now(),
  })
  // The generation does not change, so announce the new status explicitly.
  const changed =
    !previous ||
    previous.slug !== tool.slug ||
    previous.state !== status.state ||
    previous.detail !== status.detail
  publishSession(widgetId, { force: changed })
}

// Check the TUI's context installation after launch. Model receipt is unverified;
// the result never gates the native model.
export function probeContext(widgetId: string, tool: TuiSpec): Promise<void> {
  return ensureContext(tool)
    .then((status) => publishContextStatus(widgetId, tool, status))
    .catch((error) =>
      publishContextStatus(widgetId, tool, {
        state: 'missing',
        detail: `post-launch context verification failed: ${
          error instanceof Error ? error.message : String(error)
        }`,
      }),
    )
}

export function reportContext(widgetId: string, tool: TuiSpec): void {
  void probeContext(widgetId, tool)
}

function hostProbeKey(tool: TuiSpec): string | null {
  if (!tool.context || tool.context.kind === 'blank-slate' || tool.deliveredContext) return null
  const envEntries = Object.entries(tool.env ?? {}).sort(([a], [b]) => a.localeCompare(b))
  return JSON.stringify([tool.slug, tool.context.kind, tool.command[0] ?? '', envEntries])
}

/** Re-probe every running session's context hook, deduplicating identical host-level
 * hook checks (such as Codex's app-server probe) across sessions during daemon restart. */
export async function probeRunningContexts(): Promise<void> {
  const hostProbes = new Map<string, Promise<ContextStatus>>()
  for (const row of listWidgets()) {
    if (isQuitting()) return
    if (cachedSessionStatus(row) !== 'running') continue
    const tool = withLastDelivery(sessionSpec(getTui(row.tool), row.projectRoot, row.id), row.id)
    if (!tool) continue
    const key = hostProbeKey(tool)
    if (!key) {
      await probeContext(row.id, tool)
      continue
    }
    let pending = hostProbes.get(key)
    if (!pending) {
      const baseTool: TuiSpec = tool.chosenInstructions
        ? { ...tool, chosenInstructions: undefined }
        : tool
      pending = ensureContext(baseTool).catch((error) => ({
        state: 'missing' as const,
        detail: `post-launch context verification failed: ${
          error instanceof Error ? error.message : String(error)
        }`,
      }))
      hostProbes.set(key, pending)
    }
    const base = await pending
    const status: ContextStatus = tool.chosenInstructions
      ? {
          state: base.state,
          detail: `${base.detail}. Chosen instructions: ${tool.chosenInstructions.label}.`,
        }
      : base
    publishContextStatus(row.id, tool, status)
  }
}

export function clearRetiredSessionCaches(widgetId: string): void {
  statusCache.delete(widgetId)
  contextStatuses.delete(widgetId)
  publishedTitles.delete(widgetId)
  forgetDelivery(widgetId)
  clearEnsureFailure(widgetId)
}

// --- coordinator lane promotion --------------------------------------------

/** Coordinators whose End keeps wakes or waits that relaunch it: the relaunch rejoins the
 * lanes still on it, so they stay put. */
const promotionHolds = new Set<string>()

export function holdPromotion(id: string): void {
  promotionHolds.add(id)
}

export function releasePromotion(id: string): void {
  promotionHolds.delete(id)
}

/** A coordinator's End leaves its running coordinator-role lanes as coordinators (not when a
 * kept wake will relaunch the coordinator itself). */
export async function publishPromotedLanes(
  endedId: string,
  statusOf: (row: WidgetRow) => Promise<SessionStatus> = verifySessionStatus,
): Promise<string[]> {
  if (promotionHolds.delete(endedId)) return []
  const running = new Set<string>()
  await Promise.all(
    coordinatorRoleLanes(endedId).map(async (id) => {
      const row = getWidget(id)
      if (row && (await statusOf(row).catch(() => null)) === 'running') running.add(id)
    }),
  )
  const changed = promoteCoordinatorLanes(endedId, (lane) => running.has(lane))
  for (const id of changed) publishSession(id, { force: true })
  return changed
}

// --- live TUI metadata reconciliation --------------------------------------

// Detect the TUI actually running in a session's pane from its live process
// tree. Best-effort — any failure resolves to undefined.
async function liveTuiForWidget(widgetId: string): Promise<TuiSpec | undefined> {
  try {
    const { stdout: pidOut } = await execFileAsync(
      TMUX_BIN,
      panePidTargetArgs(tmuxPaneTargetForWidget(widgetId)),
      { env: terminalClientEnv(), timeout: TMUX_QUERY_TIMEOUT_MS },
    )
    const rootPid = Number(pidOut.trim())
    if (!Number.isFinite(rootPid) || rootPid <= 0) return undefined
    const { stdout: psOut } = await execFileAsync(PS_BIN, ['-eo', 'pid=,ppid=,comm='], {
      timeout: TMUX_QUERY_TIMEOUT_MS,
    })
    return detectTuiFromProcessTree(listTuis(), parseProcessTable(psOut), rootPid)
  } catch {
    return undefined
  }
}

// The supervisor owns the selected tool while its agent runs. Only look for
// agents started by hand in a shell, including after the selected agent exits.
export async function reconcileWidgetTool(widgetId: string): Promise<boolean> {
  const row = getWidget(widgetId)
  if (!row || agentExitOf(row)?.state === 'started') return false
  const live = await liveTuiForWidget(widgetId)
  if (!live || live.slug === row.tool) return false
  const current = getWidget(widgetId)
  if (
    !current ||
    current.tool !== row.tool ||
    sessionGeneration(current) !== sessionGeneration(row)
  )
    return false
  setWidgetTool(widgetId, live.slug)
  console.log(`[tether] reconciled ${widgetId} TUI metadata: ${row.tool} -> ${live.slug}`)
  publishSession(widgetId)
  return true
}
