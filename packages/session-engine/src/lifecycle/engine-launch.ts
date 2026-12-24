// Session launch serialization, initial pane creation, and explicit pane
// replacement (`respawnAndRelaunch`, `loadTui`, `switchProject`).

import { execFileSync } from 'node:child_process'
import { homedir } from 'node:os'
import { passthroughFromEnv, tmuxServerEnvironment } from '../env'
import type { AdmissionTicket } from './agent-admission'
import {
  clearWidgetPendingScope,
  getWidget,
  setWidgetPendingScope,
  setWidgetProject,
  setWidgetTool,
  type WidgetRow,
} from './catalog'
import {
  idleMaintenanceShell,
  launchUnavailable,
  managedEnvironment,
  paneSpawnClientEnv,
  resolveSupervisorPython,
  withContextDelivery,
} from './engine-env'
import { publishSession, reportContext } from './engine-events'
import {
  type ManagedPaneProcess,
  managedGateState,
  markManagedGateDispatched,
  persistManagedGateLaunchIntent,
  reconcileSupersededPendingScope,
  recordManagedPane,
  verifiedCurrentManagedPane,
} from './engine-pane'
import { isPaneExitBridgeReady, retryUnresolvedPaneExitReconciliation } from './engine-pane-exit'
import { recoverInterruptedManagedPane } from './engine-recovery'
import {
  cfg,
  clearEnsureFailure,
  cwdForWidget,
  fail,
  failureReason,
  getAgentAdmissionReason,
  getDurableUnavailableReason,
  getLifetimeBoundary,
  isDir,
  isLaunchGuarded,
  lifecycleOwners,
  lingerEnabled,
  type PtySize,
  releaseLifecycleOwner,
  reserveAgentLaunch,
  supervisorExitDir,
  TMUX_BIN,
  TMUX_QUERY_TIMEOUT_MS,
  tmuxPaneTargetForWidget,
} from './engine-runtime'
import { createInternalSession, internalSessionState } from './engine-tmux-servers'
import { sessionLaunchLine } from './entries'
import { hasPersistedScopeCleanupEvidence, isNeverAllocatedWidget } from './lifecycle-guard'
import { ownershipGeneration } from './owner-retirement'
import { scopeIdentity, stopOwnedPaneScope } from './owner-scope'
import { MANAGED_LIFECYCLE_VERSION } from './ownership'
import {
  hasLaunchPrompt,
  initialLaunchLine,
  relaunchLine,
  rootPromptReady,
  sessionSpec,
} from './root-launch'
import { terminalClientEnv } from './terminal-env'
import { respawnTargetArgs, runInPaneTargetArgs } from './tmux'
import { paneCommand } from './tui/launch'
import { getTui } from './tui/registry'
import type { TuiSpec } from './tui/spec'

const sessionStartPromises = new Map<string, Promise<boolean>>()

// Ensure the session's tmux session exists, launching its TUI exactly once on
// first create. Reattaching finds the session already running and sends
// nothing — so a live agent is never relaunched.
async function ensureOwnedInternalSession(widgetId: string, size: PtySize): Promise<boolean> {
  clearEnsureFailure(widgetId)
  const rowBeforeCreate = getWidget(widgetId)
  if (!rowBeforeCreate) {
    return fail(widgetId, { code: 'workload_unavailable', reason: 'session not found' })
  }
  retryUnresolvedPaneExitReconciliation(rowBeforeCreate.tmuxServerId)
  const state = await internalSessionState(widgetId)
  if (state === 'present') {
    const recovery = await recoverInterruptedManagedPane(rowBeforeCreate)
    if (recovery === 'unavailable') return false
    if (recovery === 'deferred') {
      console.warn(
        `[tether:lifecycle] ${widgetId} agent launch deferred by host admission; attaching its inert gate`,
      )
    } else if (recovery === 'blocked' || recovery === 'blocked-replay') {
      console.warn(
        `[tether:lifecycle] attaching ${widgetId} read/write without lifecycle authority: ` +
          (recovery === 'blocked-replay'
            ? 'an interrupted gate is preserved without replay; explicitly replace it to continue'
            : 'managed pane identity is ambiguous; replace/retire/replay remain blocked'),
      )
      const latest = getWidget(widgetId)
      if (latest?.pendingScopeUnit && !(await reconcileSupersededPendingScope(latest))) {
        console.warn(`[tether:lifecycle] pending cleanup remains blocked for ${latest.sessionId}`)
      }
    }
    return true // legacy reattach or exact managed recovery; never replay live work
  }
  if (state === 'unknown') {
    console.error(
      `[tether:lifecycle] tmux state unknown for ${widgetId}; refusing duplicate launch`,
    )
    return fail(widgetId, { code: 'workload_unavailable', reason: 'tmux state is unknown' })
  }
  if (!isNeverAllocatedWidget(rowBeforeCreate)) {
    console.error(
      `[tether:lifecycle] ${rowBeforeCreate.sessionId} was previously allocated but its tmux session is absent; refusing implicit relaunch`,
    )
    return fail(widgetId, {
      code: 'workload_unavailable',
      reason: 'previously allocated session is absent; it is never implicitly relaunched',
    })
  }
  if (!rootPromptReady(widgetId)) {
    return fail(widgetId, { code: 'workload_unavailable', reason: 'root prompt is not available' })
  }
  // A session crash recovery owns starts only with its resume prompt, so an
  // attach in the meantime cannot launch a fresh agent in its place.
  if (isLaunchGuarded(widgetId) && !hasLaunchPrompt(widgetId)) {
    return fail(widgetId, {
      code: 'workload_unavailable',
      reason: 'crash recovery will resume this session',
    })
  }
  if (!lingerEnabled()) {
    const reason = getDurableUnavailableReason()
    console.error(
      getLifetimeBoundary() === 'container'
        ? `[tether:lifecycle] container boundary unverified (${reason}); refusing a new session`
        : '[tether:lifecycle] user linger is not enabled; refusing a session that would die on logout',
    )
    return fail(widgetId, { code: 'linger_required', reason })
  }
  const cwd = cwdForWidget(widgetId)
  const launchTool = sessionSpec(
    getTui(rowBeforeCreate.tool ?? 'shell'),
    rowBeforeCreate.projectRoot,
    widgetId,
  )
  const graphical = cfg().graphicalEnv?.()
  const paneEnv = managedEnvironment(widgetId, launchTool?.slug ?? 'shell', undefined, {
    graphical,
  })
  const base = { ...cfg().env, ...graphical }
  const gateEnvironment = {
    ...tmuxServerEnvironment(base, passthroughFromEnv(base)),
    ...paneEnv,
  }
  const unavailable = await launchUnavailable(widgetId, launchTool, cwd, gateEnvironment)
  if (unavailable) return fail(widgetId, { code: 'workload_unavailable', reason: unavailable })
  // Lifecycle ordering is deliberate: create a bare pane first, let tmux move it
  // into its dedicated cgroup, then launch the TUI through that contained shell.
  // Embedding the TUI in new-session lets it fork before tmux's asynchronous
  // cgroup move and was the path that put every tool in a broad app scope.
  const tool = await withContextDelivery(launchTool, widgetId)
  const line = sessionLaunchLine(widgetId, tool ? initialLaunchLine(widgetId, tool) : null)
  if (hasPersistedScopeCleanupEvidence(rowBeforeCreate)) {
    console.error(
      `[tether:lifecycle] refusing to recreate absent ${widgetId}: persisted scope cleanup is unresolved`,
    )
    return fail(widgetId, {
      code: 'workload_unavailable',
      reason: 'persisted scope cleanup is unresolved',
    })
  }
  // Admission precedes tmux allocation, so a deferred agent leaves nothing behind.
  let admission: AdmissionTicket | undefined
  if ((tool?.slug ?? 'shell') !== 'shell') {
    try {
      admission = await reserveAgentLaunch({ widgetId, kind: 'launch' })
    } catch {
      return fail(widgetId, {
        code: 'admission_denied',
        reason: getAgentAdmissionReason(widgetId) ?? 'host admission deferred the launch',
      })
    }
  }
  try {
    await createInternalSession(widgetId, size, cwd, paneEnv)
    const allocatedRow = getWidget(widgetId)
    if (!allocatedRow?.tmuxServerId || allocatedRow.tmuxAllocationState !== 'bound') {
      throw new Error('tmux server generation was not durably bound before pane promotion')
    }
    const pane = await recordManagedPane(widgetId, ownershipGeneration(allocatedRow))
    if (!pane) {
      // Preserve the inert gate session. A timeout or crash can occur after
      // tmux has created a valid scope; killing before its identity is durable
      // would erase the only route to its descendants. Startup recovery can
      // promote a gate carrying this session's exact ownership markers.
      throw new Error(
        'tmux did not place the new pane in a narrow systemd scope; workload launch refused',
      )
    }
    const gateRow = getWidget(widgetId)
    const gateIdentity = pane.scopeUnit ? await scopeIdentity(pane.scopeUnit) : null
    const verifiedGate = gateRow ? await verifiedCurrentManagedPane(gateRow) : null
    if (
      !gateRow ||
      !gateIdentity ||
      !verifiedGate ||
      verifiedGate.pid !== pane.pid ||
      managedGateState(verifiedGate, gateIdentity.controlGroup) !== 'inert'
    ) {
      throw new Error('new session gate changed before launch')
    }
    const intentRow = persistManagedGateLaunchIntent(gateRow, pane.pid)
    const dispatchedRow = intentRow ? markManagedGateDispatched(intentRow) : null
    if (!dispatchedRow) throw new Error('new session gate dispatch could not be persisted')
    const immediatelyCurrent = await verifiedCurrentManagedPane(dispatchedRow)
    if (
      !immediatelyCurrent ||
      immediatelyCurrent.pid !== pane.pid ||
      managedGateState(immediatelyCurrent, gateIdentity.controlGroup) !== 'inert' ||
      !isPaneExitBridgeReady(dispatchedRow)
    ) {
      throw new Error('new session gate changed after dispatch persistence')
    }
    execFileSync(
      TMUX_BIN,
      runInPaneTargetArgs(
        tmuxPaneTargetForWidget(widgetId),
        paneCommand(line, supervisorExitDir(), resolveSupervisorPython()),
      ),
      {
        env: terminalClientEnv(),
        timeout: TMUX_QUERY_TIMEOUT_MS,
      },
    )
    admission?.commit(pane.scopeUnit)
  } catch (e) {
    console.error(`[tether] failed to create tmux session for ${widgetId}:`, e)
    return fail(widgetId, {
      code: 'outcome_uncertain',
      reason: failureReason(e),
    })
  } finally {
    admission?.release()
  }
  // Best-effort observability only: context failure is visible but never
  // prevents the native TUI from launching.
  if (tool && line) reportContext(widgetId, tool)
  return true
}

async function ensureSession(widgetId: string, size: PtySize): Promise<boolean> {
  // Presence checks can recover and launch an interrupted gate, so even an
  // apparent reattach is a lifecycle mutation. Hold the same per-session token
  // used by replace/retire for the entire decision and recovery sequence.
  const lifecycleOwner = await lifecycleOwners.acquireWhenAvailable(widgetId)
  const knownServerId = getWidget(widgetId)?.tmuxServerId
  try {
    return await ensureOwnedInternalSession(widgetId, size)
  } finally {
    // Reconciliation may deliberately clear a dead/historical server binding.
    // Retain the acquired generation so a pane-exit event deferred behind this
    // owner is queued after release rather than stranded by the successful CAS.
    releaseLifecycleOwner(widgetId, lifecycleOwner, knownServerId)
    publishSession(widgetId)
  }
}

export function ensureSessionSerialized(widgetId: string, size: PtySize): Promise<boolean> {
  const current = sessionStartPromises.get(widgetId)
  if (current) return current
  const started = ensureSession(widgetId, size).finally(() => {
    if (sessionStartPromises.get(widgetId) === started) sessionStartPromises.delete(widgetId)
  })
  sessionStartPromises.set(widgetId, started)
  return started
}

// --- explicit pane replacement (respawn, load-tui, switch-project) ---------

/** Result of an explicit replacement (respawn, load-tui, switch-project). */
export type RespawnResult =
  | { status: 'replaced' }
  | { status: 'not_found' }
  | { status: 'busy' }
  | { status: 'stale' }
  | { status: 'workload_unavailable'; reason: string }
  | { status: 'admission_denied'; reason: string }
  | { status: 'blocked'; reason: string }
  | { status: 'outcome_uncertain'; reason: string }

// Respawn a live session's pane (kills the current foreground program, fresh
// shell in the session's current cwd) and relaunch `tool` in it. One pane = one
// foreground program, so load-tui and switch-project both go through here.
// Metadata changes are committed only after the new contained pane and its TUI
// launch both succeed, so catalog state never claims a replacement that failed
// partway through.
export async function respawnAndRelaunch(
  widgetId: string,
  tool: TuiSpec | undefined,
  options: {
    cwd?: string
    projectId?: string | null
    projectRoot?: string | null
    commitMetadata?: () => void
    /** Launch with the session's root prompt and resume ID (crash recovery). */
    initialLaunch?: boolean
    maintenance?: boolean
    /** Tether: the generation the caller read; checked under the lock. */
    expectedGeneration?: string
    generationOf?: (row: WidgetRow) => string
  } = {},
): Promise<RespawnResult> {
  const lifecycleOwner = lifecycleOwners.acquire(widgetId)
  if (!lifecycleOwner) {
    console.warn(`[tether:lifecycle] ${widgetId} already has a lifecycle operation in progress`)
    return { status: 'busy' }
  }
  try {
    let previous = getWidget(widgetId)
    if (!previous) return { status: 'not_found' }
    if (
      options.expectedGeneration !== undefined &&
      options.generationOf?.(previous) !== options.expectedGeneration
    ) {
      return { status: 'stale' }
    }
    if (previous.lifecycleVersion < MANAGED_LIFECYCLE_VERSION)
      return { status: 'workload_unavailable', reason: 'lifecycle-v0 session' }
    const targetRoot =
      options.projectRoot !== undefined
        ? options.projectRoot
        : (options.cwd ?? previous.projectRoot)
    const launchTool = sessionSpec(tool, targetRoot, widgetId)
    const graphical = cfg().graphicalEnv?.()
    const replacementEnvironment = managedEnvironment(
      widgetId,
      tool?.slug ?? 'shell',
      options.projectId,
      { graphical },
    )
    const base = { ...cfg().env, ...graphical }
    const gateEnvironment = {
      ...tmuxServerEnvironment(base, passthroughFromEnv(base)),
      ...replacementEnvironment,
    }
    const unavailable = await launchUnavailable(
      widgetId,
      launchTool,
      options.cwd ?? cwdForWidget(widgetId),
      gateEnvironment,
    )
    if (unavailable) return { status: 'workload_unavailable', reason: unavailable }
    const initialState = await internalSessionState(widgetId)
    if (initialState !== 'present') {
      console.error(
        `[tether:lifecycle] replacement blocked: tmux session state is ${initialState}; ` +
          'no persisted generation will be overwritten',
      )
      return {
        status: 'workload_unavailable',
        reason: `tmux session state is ${initialState}`,
      }
    }

    // An explicit replacement supersedes an interrupted gate; it must inspect
    // that gate but never replay the previously requested launcher first.
    const recovery = await recoverInterruptedManagedPane(previous, { dispatchGate: false })
    previous = getWidget(widgetId)
    if (!previous) return { status: 'not_found' }
    // `deferred` and `unavailable` cannot arise without dispatch.
    if (recovery === 'blocked' || recovery === 'deferred' || recovery === 'unavailable') {
      if (previous.pendingScopeUnit) await reconcileSupersededPendingScope(previous)
      console.error(
        `[tether:lifecycle] replacement blocked: interrupted launch state for ${previous.sessionId} is ambiguous`,
      )
      return { status: 'blocked', reason: 'interrupted launch state is ambiguous' }
    }
    if (recovery === 'legacy')
      return { status: 'workload_unavailable', reason: 'lifecycle-v0 session' }

    let previousWasInertGate = false
    if (recovery === 'blocked-replay') {
      if (
        previous.pendingScopeUnit === previous.scopeUnit &&
        previous.pendingScopeInvocationId === previous.scopeInvocationId
      ) {
        console.error(
          `[tether:lifecycle] replacement blocked: ${previous.sessionId} has an inert gate in an ` +
            'unresolved same-scope respawn generation; create a new managed session instead',
        )
        return {
          status: 'blocked',
          reason: 'inert gate in an unresolved same-scope respawn generation',
        }
      }
      const exactGate = await verifiedCurrentManagedPane(previous)
      const exactIdentity = previous.scopeUnit ? await scopeIdentity(previous.scopeUnit) : null
      previousWasInertGate = Boolean(
        exactGate &&
          exactIdentity &&
          managedGateState(exactGate, exactIdentity.controlGroup) === 'inert',
      )
      if (!previousWasInertGate) {
        console.error(
          `[tether:lifecycle] replacement blocked: interrupted gate for ${previous.sessionId} changed during verification`,
        )
        return { status: 'blocked', reason: 'interrupted gate changed during verification' }
      }
    }

    // A prior crash can leave the former generation pending. Drain it only
    // after recovery proved which exact scope is current; never create a third tree.
    if (previous.pendingScopeUnit) {
      if (!(await reconcileSupersededPendingScope(previous))) {
        console.error(
          `[tether:lifecycle] replacement blocked by unresolved pending scope ${previous.pendingScopeUnit}`,
        )
        return { status: 'blocked', reason: 'unresolved pending scope' }
      }
      previous = getWidget(widgetId)
      if (!previous) return { status: 'not_found' }
    }

    const currentPane = await verifiedCurrentManagedPane(previous)
    if (!currentPane) {
      console.error(
        `[tether:lifecycle] replacement blocked: current pane ownership is not exact for ${previous.sessionId}`,
      )
      return { status: 'blocked', reason: 'current pane ownership is not exact' }
    }
    const previousScope = previous.scopeUnit
    const previousScopeInvocationId = previous.scopeInvocationId
    if (!previousScope || !previousScopeInvocationId) {
      return { status: 'blocked', reason: 'current scope identity is missing' }
    }

    // Admission precedes the destructive respawn. The scope being replaced is
    // excluded from the count, so a replacement never waits on itself.
    let admission: AdmissionTicket | undefined
    if ((tool?.slug ?? 'shell') !== 'shell') {
      try {
        admission = await reserveAgentLaunch({
          widgetId,
          kind: 'replacement',
          replacingScope: previousScope,
        })
      } catch {
        return {
          status: 'admission_denied',
          reason: getAgentAdmissionReason(widgetId) ?? 'host admission deferred the launch',
        }
      }
    }

    // Built before the pending scope is recorded, so the delivery's file writes
    // never sit inside the replacement's crash window. Pass target project/root
    // overrides so switchProject delivers the destination project's context
    // before commitMetadata() updates the catalog row.
    const deliveryOverrides =
      options.projectId !== undefined || options.projectRoot !== undefined
        ? {
            ...(options.projectId !== undefined ? { projectId: options.projectId } : {}),
            ...(options.projectRoot !== undefined ? { projectRoot: options.projectRoot } : {}),
          }
        : undefined
    const launched = await withContextDelivery(launchTool, widgetId, deliveryOverrides)
    let result: RespawnResult = { status: 'replaced' }
    try {
      if (options.maintenance && !idleMaintenanceShell(previous, currentPane))
        return { status: 'blocked', reason: 'the original pane is not an idle maintenance shell' }
      if (
        !setWidgetPendingScope(
          widgetId,
          ownershipGeneration(previous),
          previousScope,
          previousScopeInvocationId,
        )
      ) {
        console.error(
          `[tether:lifecycle] replacement blocked: ownership changed before pending scope persistence`,
        )
        return { status: 'stale' }
      }
      const expected = getWidget(widgetId)
      if (!expected?.pendingScopeUnit) return { status: 'stale' }

      const line = sessionLaunchLine(
        widgetId,
        launched
          ? options.initialLaunch
            ? initialLaunchLine(widgetId, launched)
            : relaunchLine(widgetId, launched)
          : null,
      )
      let promoted: ManagedPaneProcess | null = null
      let sameScopeReplacementProven = false
      try {
        // The target is the persisted pane id, not the mutable active pane. The
        // replacement starts in the inert gate and cannot fork before promotion.
        execFileSync(
          TMUX_BIN,
          respawnTargetArgs(
            tmuxPaneTargetForWidget(widgetId),
            options.cwd ?? cwdForWidget(widgetId),
            replacementEnvironment,
          ),
          { env: paneSpawnClientEnv(replacementEnvironment), timeout: TMUX_QUERY_TIMEOUT_MS },
        )
        promoted = await recordManagedPane(widgetId, ownershipGeneration(expected))
        if (!promoted?.scopeUnit) {
          throw new Error(
            'replacement gate could not be promoted; it is preserved for startup recovery',
          )
        }
        if (promoted.scopeUnit === previousScope && !previousWasInertGate) {
          throw new Error(`tmux reused pane scope ${promoted.scopeUnit}; replacement remains gated`)
        }

        const promotedRow = getWidget(widgetId)
        const promotedIdentity = promoted.scopeUnit ? await scopeIdentity(promoted.scopeUnit) : null
        const verifiedGate = promotedRow ? await verifiedCurrentManagedPane(promotedRow) : null
        if (
          !promotedRow ||
          !promotedIdentity ||
          !verifiedGate ||
          verifiedGate.pid !== promoted.pid ||
          managedGateState(verifiedGate, promotedIdentity.controlGroup) !== 'inert'
        ) {
          throw new Error('replacement gate received input or descendants before launch')
        }
        sameScopeReplacementProven = Boolean(
          promoted.scopeUnit === previousScope && previousWasInertGate,
        )
        const intentRow = persistManagedGateLaunchIntent(promotedRow, promoted.pid)
        if (!intentRow) {
          throw new Error('replacement gate launch intent could not be persisted before send')
        }
        const dispatchedRow = markManagedGateDispatched(intentRow)
        if (!dispatchedRow) {
          throw new Error('replacement gate dispatch generation changed before send')
        }

        const immediatelyCurrent = await verifiedCurrentManagedPane(dispatchedRow)
        if (
          !immediatelyCurrent ||
          immediatelyCurrent.pid !== promoted.pid ||
          managedGateState(immediatelyCurrent, promotedIdentity.controlGroup) !== 'inert' ||
          !isPaneExitBridgeReady(dispatchedRow)
        ) {
          throw new Error('replacement gate changed after launch intent persistence')
        }

        execFileSync(
          TMUX_BIN,
          runInPaneTargetArgs(
            tmuxPaneTargetForWidget(widgetId),
            paneCommand(line, supervisorExitDir(), resolveSupervisorPython()),
          ),
          { env: terminalClientEnv(), timeout: TMUX_QUERY_TIMEOUT_MS },
        )
        admission?.commit(promoted?.scopeUnit ?? null)
        options.commitMetadata?.()
        if (launched && line) reportContext(widgetId, launched)
      } catch (error) {
        // Never kill an unrecorded gate: its markers + tmux identity are the
        // recovery handle. The old exact scope remains pending until promotion.
        console.error(`[tether] failed to respawn pane for ${widgetId}:`, error)
        result = {
          status: 'outcome_uncertain',
          reason: failureReason(error),
        }
      }

      // Once the new exact scope is durable, the former scope is no longer the
      // live pane and can be emptied even if the TUI send itself failed.
      if (promoted?.scopeUnit && promoted.scopeUnit !== previousScope) {
        const clean = await stopOwnedPaneScope(
          previousScope,
          previousScopeInvocationId,
          `replace session ${previous.sessionId}`,
        )
        if (clean) clearWidgetPendingScope(widgetId, previousScope, previousScopeInvocationId)
      } else if (promoted?.scopeUnit === previousScope && sameScopeReplacementProven) {
        // The old generation was recursively proven to be a singleton gate, so
        // tmux's same-scope reuse could not retain a detached descendant. Clear
        // once the replacement gate is also proven singleton. Launch failure is
        // retained in launchState, but must not make explicit repair impossible.
        clearWidgetPendingScope(widgetId, previousScope, previousScopeInvocationId)
      }
      return result
    } finally {
      admission?.release()
    }
  } finally {
    releaseLifecycleOwner(widgetId, lifecycleOwner)
    publishSession(widgetId)
  }
}

/** Replace whatever runs in a live session's pane with `tool`. The stored tool
 * is updated so a later End + new session uses it. */
export function loadTui(
  widgetId: string,
  tool: TuiSpec,
  fence: { expectedGeneration: string; generationOf: (row: WidgetRow) => string },
): Promise<RespawnResult> {
  return respawnAndRelaunch(widgetId, tool, {
    ...fence,
    commitMetadata: () => setWidgetTool(widgetId, tool.slug),
  })
}

/** Move a live session to another project: respawn there with the SAME tool. */
export function switchProject(
  widgetId: string,
  projectId: string | null,
  root: string | null,
  fence: { expectedGeneration: string; generationOf: (row: WidgetRow) => string },
): Promise<RespawnResult> {
  if (!root)
    console.warn(`[tether] project ${projectId ?? '(none)'} root unresolved; using default cwd`)
  const cwd = root && isDir(root) ? root : (cfg().env.HOME ?? homedir())
  return respawnAndRelaunch(widgetId, getTui(getWidget(widgetId)?.tool ?? 'shell'), {
    ...fence,
    cwd,
    projectId,
    projectRoot: root,
    commitMetadata: () => setWidgetProject(widgetId, projectId, root),
  })
}
