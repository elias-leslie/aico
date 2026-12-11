// Interrupted launch-gate recovery, per-session abandoned-scope reconciliation,
// pane-exit watcher completion, and crashed session binding release.

import { execFileSync } from 'node:child_process'
import { readlinkSync } from 'node:fs'
import type { AdmissionTicket } from './agent-admission'
import {
  clearCrashedTmuxServerBinding,
  clearReconciledDeadTmuxServerBinding,
  clearReconciledHistoricalTmuxServerBinding,
  clearWidgetPendingScope,
  compareAndSetWidgetOwnership,
  getTmuxServer,
  getWidget,
  listWidgets,
  type WidgetRow,
} from './catalog'
import { launchUnavailable, resolveSupervisorPython, withContextDelivery } from './engine-env'
import { publishCatalogChanges, publishSession, reportContext } from './engine-events'
import {
  currentPaneProcess,
  currentPaneScope,
  managedGateState,
  managedPaneMarkersMatch,
  markManagedGateDispatched,
  persistManagedGateLaunchIntent,
  reconcileSupersededPendingScope,
  recordManagedPane,
  verifiedCurrentManagedPane,
} from './engine-pane'
import {
  deferPaneExitReconciliation,
  isPaneExitBridgeReady,
  isPaneExitDeferred,
  registerPaneExitReconciler,
} from './engine-pane-exit'
import {
  fail,
  lastEnsureFailure,
  lifecycleOwners,
  lifecycleStatus,
  logWidgetEvent,
  ownsServerRow,
  releaseLifecycleOwner,
  reportAbandonedScope,
  reserveAgentLaunch,
  supervisorExitDir,
  TMUX_BIN,
  TMUX_QUERY_TIMEOUT_MS,
  tmuxPaneTargetForWidget,
} from './engine-runtime'
import {
  internalSessionState,
  observedInternalSessionState,
  recoverProvisioningTmuxServer,
  settleServerAfterSessionStop,
} from './engine-tmux-servers'
import { sessionLaunchLine } from './entries'
import { decideManagedGateRecovery, isNeverAllocatedWidget } from './lifecycle-guard'
import { ownershipGeneration } from './owner-retirement'
import { scopeIdentity, stopOwnedPaneScope } from './owner-scope'
import { MANAGED_LIFECYCLE_VERSION } from './ownership'
import { processEnvironment, processStartTime } from './procfs'
import { initialLaunchLine, sessionSpec } from './root-launch'
import { terminalClientEnv } from './terminal-env'
import { runInPaneTargetArgs } from './tmux'
import { paneCommand } from './tui/launch'
import { getTui } from './tui/registry'

/** `deferred`: host admission refused the agent for now; the pane stays at its
 * inert gate and a later attach retries. Not an ownership problem. */
type ManagedPaneRecovery =
  | 'recovered'
  | 'legacy'
  | 'blocked'
  | 'blocked-replay'
  | 'deferred'
  | 'unavailable'

/** Recover a crash between gated pane creation, DB promotion, and the one-time
 * launcher send. Exact AICO markers distinguish a managed gate from historical
 * user work; cgroup singleton state prevents replaying a launcher that may have
 * already run. */
export async function recoverInterruptedManagedPane(
  row: WidgetRow,
  options: { dispatchGate?: boolean } = {},
): Promise<ManagedPaneRecovery> {
  const observed = await currentPaneProcess(row.id)
  if (!observed) return row.lifecycleVersion === 0 ? 'legacy' : 'blocked'
  if (!managedPaneMarkersMatch(row, observed.pid)) {
    return row.lifecycleVersion === 0 ? 'legacy' : 'blocked'
  }

  let current = row
  let pane = observed
  if (
    current.lifecycleVersion < MANAGED_LIFECYCLE_VERSION ||
    current.scopeUnit !== pane.scopeUnit ||
    current.tmuxSessionId !== pane.tmuxSessionId ||
    current.paneId !== pane.paneId
  ) {
    const promoted = await recordManagedPane(row.id, ownershipGeneration(current))
    if (!promoted) return 'blocked'
    pane = promoted
    const latest = getWidget(row.id)
    if (!latest) return 'blocked'
    current = latest
  }

  let verified = await verifiedCurrentManagedPane(current)
  if (!verified || !current.scopeUnit) return 'blocked'
  let identity = await scopeIdentity(current.scopeUnit)
  if (!identity) return 'blocked'

  let gateState = managedGateState(verified, identity.controlGroup)
  let decision = decideManagedGateRecovery({
    gateState,
    launchState: current.launchState,
    pendingMatchesCurrent: Boolean(
      current.pendingScopeUnit &&
        current.pendingScopeUnit === current.scopeUnit &&
        current.pendingScopeInvocationId === current.scopeInvocationId,
    ),
    dispatchGate: options.dispatchGate !== false,
  })
  if (decision === 'blocked' || decision === 'blocked-replay') {
    if (decision === 'blocked-replay' && options.dispatchGate !== false) {
      console.error(
        `[tether:lifecycle] preserving non-replayable gate for ${current.sessionId}; ` +
          'the prior launcher outcome or cgroup generation is unknowable',
      )
    }
    return decision
  }
  if (decision === 'dispatch') {
    // A distinct former generation must be drained before advancing the new
    // gate, otherwise restart recovery could briefly run two workloads.
    if (current.pendingScopeUnit) {
      if (!(await reconcileSupersededPendingScope(current))) return 'blocked'
      const latest = getWidget(current.id)
      if (!latest) return 'blocked'
      current = latest
      const reverified = await verifiedCurrentManagedPane(current)
      if (!reverified || !current.scopeUnit) return 'blocked'
      const reverifiedIdentity = await scopeIdentity(current.scopeUnit)
      if (!reverifiedIdentity || reverified.pid !== verified.pid) return 'blocked'
      verified = reverified
      identity = reverifiedIdentity
      gateState = managedGateState(verified, identity.controlGroup)
      decision = decideManagedGateRecovery({
        gateState,
        launchState: current.launchState,
        pendingMatchesCurrent: false,
        dispatchGate: options.dispatchGate !== false,
      })
      if (decision !== 'dispatch') return decision
    }
    // Admission precedes dispatch only; a recovery that reattaches never reaches here.
    let admission: AdmissionTicket | undefined
    if ((getTui(current.tool ?? 'shell')?.slug ?? 'shell') !== 'shell') {
      try {
        admission = await reserveAgentLaunch({ widgetId: current.id, kind: 'recovery' })
      } catch {
        return 'deferred'
      }
    }
    try {
      const gateEnvironment = processEnvironment(verified.pid)
      if (!gateEnvironment) return 'blocked'
      let gateCwd: string
      try {
        gateCwd = readlinkSync(`/proc/${verified.pid}/cwd`)
      } catch {
        return 'blocked'
      }
      if (processStartTime(verified.pid) !== verified.startTime) return 'blocked'
      // Built before the launch intent is recorded: a dispatched gate is never
      // replayed, so nothing slow sits between that mark and the launch.
      const tool = await withContextDelivery(
        sessionSpec(getTui(current.tool ?? 'shell'), current.projectRoot, current.id),
        current.id,
      )
      const unavailable = await launchUnavailable(
        current.id,
        tool,
        gateCwd,
        Object.fromEntries(gateEnvironment),
      )
      if (unavailable) {
        fail(current.id, { code: 'workload_unavailable', reason: unavailable })
        return 'unavailable'
      }
      const intentRow = persistManagedGateLaunchIntent(current, verified.pid)
      if (!intentRow) return 'blocked'
      const dispatchedRow = markManagedGateDispatched(intentRow)
      if (!dispatchedRow) return 'blocked'
      current = dispatchedRow
      const line = sessionLaunchLine(current.id, tool ? initialLaunchLine(current.id, tool) : null)
      // Re-observe immediately before the one-time transition out of the gate.
      const immediatelyCurrent = await verifiedCurrentManagedPane(current)
      if (
        !immediatelyCurrent ||
        immediatelyCurrent.pid !== verified.pid ||
        managedGateState(immediatelyCurrent, identity.controlGroup) !== 'inert' ||
        !isPaneExitBridgeReady(current)
      ) {
        return 'blocked'
      }
      execFileSync(
        TMUX_BIN,
        runInPaneTargetArgs(
          tmuxPaneTargetForWidget(row.id),
          paneCommand(line, supervisorExitDir(), resolveSupervisorPython()),
        ),
        {
          env: terminalClientEnv(),
          timeout: TMUX_QUERY_TIMEOUT_MS,
        },
      )
      admission?.commit(current.scopeUnit)
      console.log(
        `[tether:lifecycle] resumed verified launch gate for session=${current.sessionId}`,
      )
      if (tool && line) reportContext(row.id, tool)
    } finally {
      admission?.release()
    }
  }
  if (decision === 'recovered' && current.pendingScopeUnit) {
    // Reattach is a concrete recovery trigger for a former generation whose
    // post-replacement cleanup was interrupted. Preserve attachment even if
    // cleanup remains unprovable, but do not leave the old tree unnoticed.
    if (!(await reconcileSupersededPendingScope(current))) {
      console.warn(
        `[tether:lifecycle] attachment preserved with unresolved former scope ${current.pendingScopeUnit}`,
      )
    }
  }
  return 'recovered'
}

// Clean only a persisted, narrow scope whose managed tmux session is provably
// gone. Age, process name, CPU use, and detachment are never cleanup authority:
// durable user sessions remain valid indefinitely. Existing lifecycle-v0 rows
// are observed but never targeted because their descendants may live in a broad
// legacy scope shared with unrelated work.
async function reconcileManagedWidget(row: WidgetRow, useServerSnapshot = false): Promise<void> {
  const lifecycleOwner = lifecycleOwners.acquire(row.id)
  if (!lifecycleOwner) {
    if (row.tmuxServerId) deferPaneExitReconciliation(row.tmuxServerId)
    console.warn(`[tether:lifecycle] deferring reconciliation for busy session ${row.id}`)
    return
  }
  const knownServerId = getWidget(row.id)?.tmuxServerId ?? row.tmuxServerId
  try {
    let current = getWidget(row.id)
    if (!current) return
    if (current.tmuxServerId) {
      const server = getTmuxServer(current.tmuxServerId)
      // Tether: a session bound to another instance's server is never touched.
      if (server && !ownsServerRow(server)) return
      if (server?.phase === 'provisioning') {
        await recoverProvisioningTmuxServer(server, false)
      }
      current = getWidget(row.id) ?? current
    }
    let state = useServerSnapshot
      ? observedInternalSessionState(current)
      : await internalSessionState(current.id)
    // Snapshot absence is never destructive authority. Revalidate the exact
    // server tuple/socket immediately before any cleanup path.
    if (useServerSnapshot && state === 'absent') {
      state = await internalSessionState(current.id)
    }
    if (state === 'unknown') {
      console.warn(`[tether:lifecycle] preserving ${current.sessionId}: tmux state is unknown`)
      return
    }

    if (state === 'present') {
      const recovery = await recoverInterruptedManagedPane(current)
      if (recovery === 'unavailable') {
        console.warn(
          `[tether:lifecycle] preserving ${current.sessionId}: ${lastEnsureFailure(current.id)?.reason}`,
        )
        return
      }
      if (recovery === 'deferred') {
        console.warn(
          `[tether:lifecycle] preserving ${current.sessionId}: agent launch deferred by host admission`,
        )
        return
      }
      if (recovery === 'blocked' || recovery === 'blocked-replay') {
        const latest = getWidget(current.id)
        if (latest?.pendingScopeUnit) await reconcileSupersededPendingScope(latest)
        console.warn(
          `[tether:lifecycle] preserving ${current.sessionId}: ` +
            (recovery === 'blocked-replay'
              ? 'interrupted launch gate will not be replayed'
              : 'live pane ownership is ambiguous'),
        )
        return
      }
      current = getWidget(current.id) ?? current
      if (recovery === 'legacy' && !current.pendingScopeUnit) return
    }

    if (current.lifecycleVersion < MANAGED_LIFECYCLE_VERSION) {
      const pending = current.pendingScopeUnit
      if (!pending) {
        const server = current.tmuxServerId ? getTmuxServer(current.tmuxServerId) : undefined
        if (
          state === 'absent' &&
          server?.phase === 'dead' &&
          !current.scopeUnit &&
          current.tmuxServerId
        ) {
          const cleared = compareAndSetWidgetOwnership(current.id, ownershipGeneration(current), {
            ...ownershipGeneration(current),
            tmuxSessionId: null,
            paneId: null,
          })
          if (cleared) clearReconciledDeadTmuxServerBinding(current.id, current.tmuxServerId)
        }
        return
      }
      if (state === 'present') {
        const observed = await currentPaneScope(current.id)
        if (!observed) {
          console.warn(
            `[tether:lifecycle] preserving legacy pending ${pending}: live pane scope is unknown`,
          )
          return
        }
        if (observed === pending) {
          // Respawn failed before replacing the old pane; it is still current.
          clearWidgetPendingScope(current.id, pending, current.pendingScopeInvocationId)
          return
        }
      }
      const clean = await stopOwnedPaneScope(
        pending,
        current.pendingScopeInvocationId,
        `startup legacy pending cleanup ${current.sessionId}`,
      )
      if (clean) clearWidgetPendingScope(current.id, pending, current.pendingScopeInvocationId)
      return
    }

    if (state === 'present') {
      if (!(await verifiedCurrentManagedPane(current))) {
        console.warn(
          `[tether:lifecycle] preserving ${current.sessionId}: live pane scope is unverified`,
        )
        return
      }

      if (current.pendingScopeUnit && !(await reconcileSupersededPendingScope(current))) {
        console.warn(
          `[tether:lifecycle] preserving unresolved pending generation for ${current.sessionId}`,
        )
      }
      return
    }

    // Definitively absent tmux session: drain every persisted generation. No
    // age/name/CPU heuristic participates in this decision.
    if (current.pendingScopeUnit) {
      const clean = await stopOwnedPaneScope(
        current.pendingScopeUnit,
        current.pendingScopeInvocationId,
        `startup pending cleanup ${current.sessionId}`,
      )
      if (!clean) return
      clearWidgetPendingScope(
        current.id,
        current.pendingScopeUnit,
        current.pendingScopeInvocationId,
      )
      current = getWidget(current.id) ?? current
    }
    if (current.scopeUnit) {
      console.warn(
        `[tether:lifecycle] reconciling abandoned scope=${current.scopeUnit} session=${current.sessionId}`,
      )
      logWidgetEvent(current.id, 'lifecycle_reconcile_abandoned', {
        session_id: current.sessionId,
        scope_unit: current.scopeUnit,
        scope_invocation_id: current.scopeInvocationId,
      })
      reportAbandonedScope(current)
      const clean = await stopOwnedPaneScope(
        current.scopeUnit,
        current.scopeInvocationId,
        `startup reconciliation ${current.sessionId}`,
      )
      if (!clean) return
    }
    const latest = getWidget(current.id)
    if (
      latest?.scopeUnit === current.scopeUnit &&
      latest.scopeInvocationId === current.scopeInvocationId &&
      !latest.pendingScopeUnit &&
      (await internalSessionState(current.id)) === 'absent'
    ) {
      const cleared = compareAndSetWidgetOwnership(current.id, ownershipGeneration(latest), {
        ...ownershipGeneration(latest),
        scopeUnit: null,
        scopeInvocationId: null,
        tmuxSessionId: null,
        paneId: null,
        launchState: 'none',
        launchNonce: null,
      })
      if (cleared && latest.tmuxServerId) {
        const server = getTmuxServer(latest.tmuxServerId)
        if (server?.phase === 'dead') {
          clearReconciledDeadTmuxServerBinding(current.id, latest.tmuxServerId)
        } else if (
          server?.kind === 'managed' &&
          server.phase === 'active' &&
          server.scopeUnit.endsWith('.scope')
        ) {
          clearReconciledHistoricalTmuxServerBinding(current.id, latest.tmuxServerId)
        }
      }
    }
  } finally {
    releaseLifecycleOwner(row.id, lifecycleOwner, knownServerId)
  }
}

async function handlePaneExitWatcherCompletion(serverId: string): Promise<boolean> {
  const rows = listWidgets().filter((row) => row.tmuxServerId === serverId)
  for (const row of rows) {
    if (lifecycleOwners.isHeld(row.id)) {
      // Respawn/retire can itself emit pane-exited. Its explicit path owns the
      // exact cleanup; queue one follow-up pass after that ownership token is
      // released instead of spinning or dropping the detached-exit signal.
      deferPaneExitReconciliation(serverId)
      continue
    }
    await settleServerAfterSessionStop(row)
    await reconcileManagedWidget(row)
  }
  for (const row of listWidgets().filter((candidate) => candidate.tmuxServerId === serverId)) {
    if (lifecycleOwners.isHeld(row.id)) return false
    // Lifecycle-v0 work is deliberately observation-only and cannot have been
    // launched by this managed generation's hook.
    if (row.lifecycleVersion < MANAGED_LIFECYCLE_VERSION) continue
    const state = await internalSessionState(row.id)
    const current = getWidget(row.id)
    if (!current) continue
    if (state === 'unknown' || current.pendingScopeUnit) return false
    if (state === 'absent' && current.scopeUnit) return false
    if (state === 'present' && !(await verifiedCurrentManagedPane(current))) return false
  }
  publishCatalogChanges()
  return !isPaneExitDeferred(serverId)
}

registerPaneExitReconciler(handlePaneExitWatcherCompletion)

/** Reconcile one session now (crash recovery uses it to notice a tmux server
 * that died while Tether kept running). A busy session is deferred. */
export async function reconcileSessionNow(widgetId: string): Promise<void> {
  if (lifecycleStatus() !== 'ready') return
  const row = getWidget(widgetId)
  if (row) await reconcileManagedWidget(row)
}

/** Crash recovery only: after reconciliation drained a crashed session's
 * scope on a live managed server, return the row to never-allocated so the
 * next ensure recreates it in place. Same CAS as the historical-server path
 * plus an exact absence re-check under the lifecycle lock. `busy` means
 * another lifecycle operation holds the session; try again later. */
export async function releaseCrashedSessionBinding(
  widgetId: string,
): Promise<'released' | 'busy' | 'refused'> {
  const owner = lifecycleOwners.acquire(widgetId)
  if (!owner) return 'busy'
  const knownServerId = getWidget(widgetId)?.tmuxServerId ?? null
  try {
    const row = getWidget(widgetId)
    if (!row) return 'refused'
    if (isNeverAllocatedWidget(row)) return 'released'
    if (!row.tmuxServerId || row.scopeUnit || row.pendingScopeUnit) return 'refused'
    if ((await internalSessionState(widgetId)) !== 'absent') return 'refused'
    const server = getTmuxServer(row.tmuxServerId)
    const cleared =
      server?.phase === 'dead'
        ? clearReconciledDeadTmuxServerBinding(widgetId, row.tmuxServerId)
        : clearCrashedTmuxServerBinding(widgetId, row.tmuxServerId)
    return cleared ? 'released' : 'refused'
  } finally {
    releaseLifecycleOwner(widgetId, owner, knownServerId)
    publishSession(widgetId)
  }
}

export async function reconcileAbandonedScopes(): Promise<void> {
  // Sequential startup keeps tmux/systemd load bounded and makes each row's
  // ownership transition independently observable in logs.
  for (const row of listWidgets()) await reconcileManagedWidget(row, true)
}
