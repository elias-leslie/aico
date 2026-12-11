// Tether's session lifecycle engine coordinator and public API facade.
//
// One daemon process serves one instance, with ONE LifecycleOwnerLock across
// the internal lifecycle modules:
//   * engine-runtime.ts      — config, durability boundary, locks, admission, helpers
//   * engine-env.ts          — pane/server env, supervisor inspection, readiness probes
//   * engine-pane-exit.ts    — pane-exit fs watcher bridge & managed tmux hook sync
//   * engine-tmux-servers.ts — tmux server observation, provisioning, legacy adoption
//   * engine-pane.ts         — pane scope verification, gate promotion, root gate state
//   * engine-events.ts       — status cache, ordered events, context probes, promotion
//   * engine-recovery.ts     — interrupted gate recovery & abandoned scope reconciliation
//   * engine-launch.ts       — serialized launch, respawn/relaunch, loadTui, switchProject
//   * engine-retire.ts       — coalesced session retirement & never-allocated discard
//   * engine-diagnostics.ts  — scope resource accounting, unpauseSession, diagnostics

import { listWidgets } from './catalog'
import {
  probeRunningContexts,
  publishCatalogChanges,
  seedPublishedGenerations,
  verifySessionStatus,
} from './engine-events'
import { closePaneExitFsWatcher, ensurePaneExitFsWatcher } from './engine-pane-exit'
import { reconcileAbandonedScopes } from './engine-recovery'
import {
  detectAndRecordDurableUserManager,
  ensureTmuxConf,
  getLifetimeBoundary,
  setLifecycleState,
  setQuitting,
  setReadyPromise,
} from './engine-runtime'
import { adoptOrphans, reconcileTmuxServers } from './engine-tmux-servers'

export {
  sessionDiagnostics,
  type UnpauseSessionResult,
  unpauseSession,
} from './engine-diagnostics'
export {
  agentExitOf,
  launcherAvailable,
  managedEnvironment,
  serverEnvironmentPrefix,
} from './engine-env'
export {
  type ContextHookStatus,
  cachedSessionStatus,
  contextStatus,
  flushSessionEvents,
  hasVerifiedStatus,
  holdPromotion,
  notifySessionChanged,
  probeContext,
  publishPromotedLanes,
  reconcileWidgetTool,
  releasePromotion,
  type SessionStatus,
  setGenerationFunction,
  setSessionSnapshotFunction,
  verifySessionStatus,
} from './engine-events'
export {
  ensureSessionSerialized,
  loadTui,
  type RespawnResult,
  respawnAndRelaunch,
  switchProject,
} from './engine-launch'
export {
  type ManagedPaneProcess,
  rootManagedGateState,
  verifiedCurrentManagedPane,
} from './engine-pane'
export { reconcileSessionNow, releaseCrashedSessionBinding } from './engine-recovery'
export {
  discardNeverAllocated,
  type EndResult,
  endSession,
  engineRetirementOperations,
} from './engine-retire'
export {
  type AbandonedScope,
  configureEngine,
  type EnsureFailure,
  isDir,
  type LifecycleState,
  lastEnsureFailure,
  lifecycleOwners,
  lifecycleStatus,
  lingerEnabled,
  onAbandonedScope,
  ownsServerRow,
  type PtySize,
  releaseLifecycleOwner,
  setLaunchGuard,
  tmuxPaneTargetForWidget,
  tmuxTargetForWidget,
  whenReady,
} from './engine-runtime'
export { internalSessionState } from './engine-tmux-servers'

/**
 * Startup: tmux.conf, linger, server reconciliation (with historical adoption
 * on `default`), the pane-exit watcher, then per-session scope reconciliation.
 * `reconcile: false` (TETHER_RECONCILE=off) keeps a test instance from
 * observing, adopting or stopping anything; it still serves its own catalog.
 */
export function startLifecycle(options: { reconcile: boolean }): Promise<void> {
  setQuitting(false)
  ensureTmuxConf()
  const verdict = detectAndRecordDurableUserManager()
  const detail =
    getLifetimeBoundary() === 'container'
      ? verdict.durable
        ? 'container boundary'
        : `unavailable (container boundary: ${verdict.reason}); new sessions blocked`
      : verdict.durable
        ? 'linger enabled'
        : 'unavailable; new sessions blocked'
  console.log(`[tether:lifecycle] durable user manager: ${detail}`)
  seedPublishedGenerations()
  if (!options.reconcile) {
    setLifecycleState('disabled')
    console.warn('[tether:lifecycle] reconciliation disabled (TETHER_RECONCILE=off)')
    const ready = Promise.resolve()
    setReadyPromise(ready)
    return ready
  }
  setLifecycleState('reconciling')
  const ready = (async () => {
    try {
      await reconcileTmuxServers()
      ensurePaneExitFsWatcher()
      await reconcileAbandonedScopes()
      adoptOrphans()
      for (const row of listWidgets()) {
        try {
          await verifySessionStatus(row)
        } catch {
          // Status stays uncertain until a later verification.
        }
      }
      publishCatalogChanges()
    } catch (error) {
      console.error('[tether:lifecycle] startup reconciliation failed:', error)
    } finally {
      setLifecycleState('ready')
    }
    // Best effort and in the background: readiness never waits for it.
    void probeRunningContexts().catch((error) =>
      console.error('[tether:lifecycle] context probe failed:', error),
    )
  })()
  setReadyPromise(ready)
  return ready
}

export function stopLifecycle(): void {
  setQuitting(true)
  closePaneExitFsWatcher()
}
