// Managed pane process observation, narrow systemd pane-scope verification,
// launch-gate state transitions, CAS ownership promotion, superseded pending-
// scope cleanup, and coalesced root gate probes.

import { randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import {
  clearWidgetPendingScope,
  compareAndSetWidgetLaunchMetadata,
  compareAndSetWidgetOwnership,
  getWidget,
  type WidgetOwnershipGeneration,
  type WidgetRow,
} from './catalog'
import { isPaneExitBridgeReady } from './engine-pane-exit'
import {
  cfg,
  execFileAsync,
  logWidgetEvent,
  PANE_SCOPE_POLL_MS,
  TMUX_BIN,
  TMUX_QUERY_TIMEOUT_MS,
  tmuxTargetForWidget,
} from './engine-runtime'
import { internalSessionState } from './engine-tmux-servers'
import { type ManagedGateState, mayClearMatchingPendingScope } from './lifecycle-guard'
import { ownershipGeneration, sessionGeneration } from './owner-retirement'
import { scopeIdentity, stopOwnedPaneScope } from './owner-scope'
import {
  isOwnedPaneControlGroup,
  isSystemdInvocationId,
  MANAGED_LIFECYCLE_VERSION,
  paneScopeFromCgroup,
} from './ownership'
import {
  cgroupProcessIds,
  isExactLaunchGateProcess,
  processEnvironment,
  processInControlGroup,
  processStartTime,
} from './procfs'
import { terminalClientEnv } from './terminal-env'
import { listSessionPanesTargetArgs, sessionIdTargetArgs } from './tmux'
import { getTui } from './tui/registry'
import type { TuiSpec } from './tui/spec'

export interface ManagedPaneProcess {
  pid: number
  startTime: string
  scopeUnit: string | null
  tmuxSessionId: string
  paneId: string
}

interface ManagedGateLaunchIntent {
  tool: TuiSpec
  projectId: string | null
}

// Ubuntu tmux creates a systemd pane scope asynchronously. That ordering is the
// demonstrated escape path: an eagerly-started agent can fork before the move.
// Poll only this local /proc transition, and fail closed after a bounded wait
// rather than launching any workload in the broad desktop scope.
const PANE_SCOPE_SETTLE_MS = 5_000

/** Observe one exact server-side session/pane generation. The managed-session
 * contract is deliberately one pane; split sessions are preserved but no
 * lifecycle operation is authorized until the user resolves the ambiguity. */
export async function currentPaneProcess(widgetId: string): Promise<ManagedPaneProcess | null> {
  try {
    const row = getWidget(widgetId)
    const target = tmuxTargetForWidget(widgetId)
    const { stdout: panes } = await execFileAsync(TMUX_BIN, listSessionPanesTargetArgs(target), {
      encoding: 'utf8',
      env: terminalClientEnv(),
      timeout: TMUX_QUERY_TIMEOUT_MS,
    })
    const paneLines = panes.split('\n').filter(Boolean)
    if (paneLines.length !== 1) {
      console.warn(
        `[tether:lifecycle] preserving ${widgetId}: expected one pane, observed ${paneLines.length}`,
      )
      return null
    }
    const [paneId, pidText] = paneLines[0].split('\t')
    const pid = Number(pidText)
    const { stdout: sessionId } = await execFileAsync(TMUX_BIN, sessionIdTargetArgs(target), {
      encoding: 'utf8',
      env: terminalClientEnv(),
      timeout: TMUX_QUERY_TIMEOUT_MS,
    })
    const tmuxSessionId = sessionId.trim()
    if (!/^%\d+$/.test(paneId) || !/^\$\d+$/.test(tmuxSessionId)) return null
    if (!Number.isInteger(pid) || pid <= 0) return null
    if (row?.tmuxSessionId && row.tmuxSessionId !== tmuxSessionId) {
      console.warn(`[tether:lifecycle] preserving ${widgetId}: tmux session identity changed`)
      return null
    }
    if (row?.paneId && row.paneId !== paneId) {
      console.warn(`[tether:lifecycle] preserving ${widgetId}: tmux pane identity changed`)
      return null
    }
    const startTime = processStartTime(pid)
    if (!startTime) return null
    return {
      pid,
      startTime,
      scopeUnit: paneScopeFromCgroup(readFileSync(`/proc/${pid}/cgroup`, 'utf8')),
      tmuxSessionId,
      paneId,
    }
  } catch {
    return null
  }
}

/** Resolve only the narrow cgroup assigned to this exact tmux pane. Broad app,
 * GNOME, user, and session scopes are intentionally rejected by the parser. */
export async function currentPaneScope(widgetId: string): Promise<string | null> {
  return (await currentPaneProcess(widgetId))?.scopeUnit ?? null
}

async function waitForCurrentPaneScope(widgetId: string): Promise<ManagedPaneProcess | null> {
  const deadline = Date.now() + PANE_SCOPE_SETTLE_MS
  const pane = await currentPaneProcess(widgetId)
  if (!pane) return null
  if (pane.scopeUnit) return pane
  do {
    if (processStartTime(pane.pid) !== pane.startTime) return null
    try {
      const scopeUnit = paneScopeFromCgroup(readFileSync(`/proc/${pane.pid}/cgroup`, 'utf8'))
      if (scopeUnit) {
        const current = await currentPaneProcess(widgetId)
        if (
          !current ||
          current.pid !== pane.pid ||
          current.startTime !== pane.startTime ||
          current.tmuxSessionId !== pane.tmuxSessionId ||
          current.paneId !== pane.paneId ||
          current.scopeUnit !== scopeUnit
        ) {
          return null
        }
        return current
      }
    } catch {
      return null
    }
    await new Promise((resolve) => setTimeout(resolve, PANE_SCOPE_POLL_MS))
  } while (Date.now() < deadline)
  return null
}

export function managedPaneMarkersMatch(row: WidgetRow, pid: number): boolean {
  const environment = processEnvironment(pid)
  return (
    environment?.get('AICO_OWNER') === 'aico' &&
    environment.get('AICO_WORKLOAD_CLASS') === 'durable-session' &&
    environment.get('AICO_WIDGET_ID') === row.id &&
    environment.get('AICO_SESSION_ID') === row.sessionId &&
    (!row.tmuxServerId || environment.get('AICO_TMUX_SERVER_ID') === row.tmuxServerId) &&
    environment.get('AICO_LIFECYCLE_VERSION') === String(MANAGED_LIFECYCLE_VERSION)
  )
}

function managedGateLaunchIntent(pid: number): ManagedGateLaunchIntent | null {
  const environment = processEnvironment(pid)
  const toolSlug = environment?.get('AICO_AGENT_SLUG')
  const projectMarker = environment?.get('AICO_PROJECT_ID')
  const tool = toolSlug ? getTui(toolSlug) : undefined
  if (!tool || projectMarker === undefined || projectMarker.includes('\0')) return null
  return { tool, projectId: projectMarker || null }
}

/** Commit launch intent from the verified gate process before sending Enter.
 * A crash after respawn can therefore recover the requested tool/project from
 * the immutable parent environment instead of replaying stale catalog data. */
export function persistManagedGateLaunchIntent(row: WidgetRow, pid: number): WidgetRow | null {
  const intent = managedGateLaunchIntent(pid)
  if (!intent) return null
  const root =
    intent.projectId === row.projectId
      ? row.projectRoot
      : intent.projectId
        ? cfg().projectRoot(intent.projectId)
        : null
  if (
    !compareAndSetWidgetLaunchMetadata(
      row.id,
      ownershipGeneration(row),
      intent.tool.slug,
      intent.projectId,
      root,
    )
  ) {
    return null
  }
  return getWidget(row.id) ?? null
}

export function markManagedGateDispatched(row: WidgetRow): WidgetRow | null {
  if (row.launchState !== 'gated' || !/^[0-9a-f]{32}$/.test(row.launchNonce ?? '')) return null
  if (!isPaneExitBridgeReady(row)) {
    console.error(
      `[tether:lifecycle] refusing gate dispatch for ${row.sessionId}: ` +
        'detached pane-exit reconciliation is unavailable',
    )
    return null
  }
  if (
    !compareAndSetWidgetOwnership(row.id, ownershipGeneration(row), {
      ...ownershipGeneration(row),
      launchState: 'dispatched',
    })
  ) {
    return null
  }
  return getWidget(row.id) ?? null
}

/** Persist the exact pane scope only after successful gated-pane creation. The
 * caller supplies its pre-launch ownership snapshot so a stale completion can
 * never overwrite a newer cleanup generation. */
export async function recordManagedPane(
  widgetId: string,
  expected: WidgetOwnershipGeneration,
): Promise<ManagedPaneProcess | null> {
  const row = getWidget(widgetId)
  if (!row) return null
  const pane = await waitForCurrentPaneScope(widgetId)
  const scopeUnit = pane?.scopeUnit ?? null
  const identity = scopeUnit ? await scopeIdentity(scopeUnit) : null
  const launchIntent = pane ? managedGateLaunchIntent(pane.pid) : null
  const uid = process.getuid?.() ?? -1
  const owned = Boolean(
    pane &&
      scopeUnit &&
      identity?.activeState === 'active' &&
      isOwnedPaneControlGroup(scopeUnit, identity.controlGroup, uid) &&
      isSystemdInvocationId(identity.invocationId) &&
      processInControlGroup(pane.pid, identity.controlGroup) &&
      managedPaneMarkersMatch(row, pane.pid) &&
      launchIntent,
  )
  if (!owned || !pane || !scopeUnit || !identity || !launchIntent) return null
  const launchNonce = randomBytes(16).toString('hex')
  const promoted = compareAndSetWidgetOwnership(widgetId, expected, {
    ...expected,
    scopeUnit,
    scopeInvocationId: identity.invocationId,
    lifecycleVersion: MANAGED_LIFECYCLE_VERSION,
    tmuxSessionId: pane.tmuxSessionId,
    paneId: pane.paneId,
    launchState: 'gated',
    launchNonce,
  })
  if (!promoted) {
    console.error(`[tether:lifecycle] refusing stale ownership promotion for ${widgetId}`)
    return null
  }
  console.log(
    `[tether:lifecycle] session=${row.sessionId} widget=${widgetId} ` +
      `project=${launchIntent.projectId ?? 'unbound'} tool=${launchIntent.tool.slug} ` +
      `tmux_session=${pane.tmuxSessionId} pane=${pane.paneId} ` +
      `scope=${scopeUnit} invocation=${identity.invocationId} ` +
      `lifecycle=${MANAGED_LIFECYCLE_VERSION}`,
  )
  logWidgetEvent(widgetId, 'lifecycle_scope_owned', {
    session_id: row.sessionId,
    project_id: launchIntent.projectId,
    agent_slug: launchIntent.tool.slug,
    tmux_session_id: pane.tmuxSessionId,
    pane_id: pane.paneId,
    scope_unit: scopeUnit,
    scope_invocation_id: identity.invocationId,
    lifecycle_version: MANAGED_LIFECYCLE_VERSION,
    launch_nonce: launchNonce,
  })
  return pane
}

export async function verifiedCurrentManagedPane(
  row: WidgetRow,
): Promise<ManagedPaneProcess | null> {
  if (
    row.lifecycleVersion < MANAGED_LIFECYCLE_VERSION ||
    !row.scopeUnit ||
    !row.scopeInvocationId ||
    !row.tmuxSessionId ||
    !row.paneId
  ) {
    return null
  }
  const pane = await currentPaneProcess(row.id)
  if (
    !pane ||
    pane.scopeUnit !== row.scopeUnit ||
    pane.tmuxSessionId !== row.tmuxSessionId ||
    pane.paneId !== row.paneId ||
    !managedPaneMarkersMatch(row, pane.pid)
  ) {
    return null
  }
  const identity = await scopeIdentity(row.scopeUnit)
  const uid = process.getuid?.() ?? -1
  if (
    identity?.activeState !== 'active' ||
    identity.invocationId !== row.scopeInvocationId ||
    !isOwnedPaneControlGroup(row.scopeUnit, identity.controlGroup, uid) ||
    !processInControlGroup(pane.pid, identity.controlGroup)
  ) {
    return null
  }
  return pane
}

/** Drain only a former scope after proving the catalog's current pane/scope is
 * exact and distinct. An identical current/pending tuple is cleared only when
 * the pre-respawn workload is still active. A gate in that tuple could instead
 * be a same-cgroup respawn with surviving descendants, so it fails closed. */
export async function reconcileSupersededPendingScope(row: WidgetRow): Promise<boolean> {
  if (!row.pendingScopeUnit) return true
  const current = getWidget(row.id)
  if (!current?.pendingScopeUnit) return true
  const live = await verifiedCurrentManagedPane(current)
  if (!live || !current.scopeUnit || !current.scopeInvocationId) return false

  if (current.pendingScopeUnit === current.scopeUnit) {
    if (current.pendingScopeInvocationId !== current.scopeInvocationId) return false
    const identity = await scopeIdentity(current.scopeUnit)
    if (!identity || !mayClearMatchingPendingScope(managedGateState(live, identity.controlGroup))) {
      return false
    }
    return clearWidgetPendingScope(
      current.id,
      current.pendingScopeUnit,
      current.pendingScopeInvocationId,
    )
  }

  const clean = await stopOwnedPaneScope(
    current.pendingScopeUnit,
    current.pendingScopeInvocationId,
    `superseded generation ${current.sessionId}`,
  )
  return Boolean(
    clean &&
      clearWidgetPendingScope(
        current.id,
        current.pendingScopeUnit,
        current.pendingScopeInvocationId,
      ),
  )
}

export function managedGateState(pane: ManagedPaneProcess, controlGroup: string): ManagedGateState {
  try {
    const isGate = isExactLaunchGateProcess(pane.pid)
    if (isGate === null) return 'ambiguous'
    if (!isGate) return 'active-workload'
    const processIds = cgroupProcessIds(controlGroup)
    return processIds?.length === 1 && processIds[0] === pane.pid ? 'inert' : 'ambiguous'
  } catch {
    return 'ambiguous'
  }
}

const rootGateObservations = new Map<string, Promise<ManagedGateState | null>>()

/** Coalesce overlapping root/API/poll reads, never a later generation or a
 * subsequent probe. This prevents request fan-out from multiplying forks. */
export function rootManagedGateState(row: WidgetRow): Promise<ManagedGateState | null> {
  const key = sessionGeneration(row)
  const pending = rootGateObservations.get(key)
  if (pending) return pending
  const next = rootManagedGateStateOnce(row).finally(() => {
    if (rootGateObservations.get(key) === next) rootGateObservations.delete(key)
  })
  rootGateObservations.set(key, next)
  return next
}

async function rootManagedGateStateOnce(row: WidgetRow): Promise<ManagedGateState | null> {
  if ((await internalSessionState(row.id)) !== 'present') return null
  const pane = await verifiedCurrentManagedPane(row)
  const identity = row.scopeUnit ? await scopeIdentity(row.scopeUnit) : null
  return pane && identity ? managedGateState(pane, identity.controlGroup) : null
}
