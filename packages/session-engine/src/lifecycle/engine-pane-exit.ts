// Pane-exit filesystem event bridge and managed tmux server profile/hook
// management. Keeps detached pane exits level-triggered on disk so transient
// query failures never drop cleanup reconciliation.

import { execFileSync } from 'node:child_process'
import { chmodSync, type FSWatcher, mkdirSync, readdirSync, statSync, watch } from 'node:fs'
import { getTmuxServer, type TmuxServerRow, type WidgetRow } from './catalog'
import {
  isQuitting,
  paneExitEventDirectory,
  registerPaneExitReleaseHook,
  TMUX_BIN,
  TMUX_QUERY_TIMEOUT_MS,
} from './engine-runtime'
import { lowerTmuxServerOomScore } from './ownership'
import { PaneExitReconciliationQueue } from './pane-exit-queue'
import { terminalClientEnv } from './terminal-env'
import {
  paneExitedEventPath,
  paneExitedHookCommand,
  paneExitedHookTargetArgs,
  showPaneExitedHookTargetArgs,
  tmuxProfileTargetArgs,
  tmuxServerPidTargetArgs,
} from './tmux'

const paneExitEventReady = new Set<string>()
let paneExitReconciler: ((serverId: string) => Promise<boolean>) | null = null
const paneExitQueue = new PaneExitReconciliationQueue({
  reconcile: (serverId) =>
    paneExitReconciler ? paneExitReconciler(serverId) : Promise.resolve(false),
  isQuitting,
  onError: (serverId, error) =>
    console.error(
      `[tether:lifecycle] pane-exit reconciliation failed for server=${serverId}:`,
      error,
    ),
})
let paneExitFsWatcher: FSWatcher | null = null
let paneExitWatcherRecoveryAttempted = false

registerPaneExitReleaseHook((serverId) => paneExitQueue.releaseDeferred(serverId))

export function registerPaneExitReconciler(fn: (serverId: string) => Promise<boolean>): void {
  paneExitReconciler = fn
}

export function deferPaneExitReconciliation(serverId: string): void {
  paneExitQueue.defer(serverId)
}

export function isPaneExitDeferred(serverId: string): boolean {
  return paneExitQueue.isDeferred(serverId)
}

export function isPaneExitEventReady(serverId: string): boolean {
  return paneExitEventReady.has(serverId)
}

function paneExitEventMarkerExists(serverId: string): boolean {
  try {
    return statSync(paneExitedEventPath(serverId)).isFile()
  } catch {
    return false
  }
}

function observePaneExitEvent(serverId: string): void {
  // The marker is level-triggered evidence and deliberately remains on disk.
  // Unlinking before a successful pass allowed a transient tmux/systemd query
  // failure to acknowledge the event and strand a tree until app restart. A
  // later `touch` still emits a watcher event, while startup sees the marker.
  // Tether: a marker for another instance's generation is never this
  // instance's work; only catalogued servers are reconciled.
  if (!getTmuxServer(serverId)) return
  paneExitQueue.observe(serverId)
}

function observePersistedPaneExitEvents(directory: string): void {
  for (const name of readdirSync(directory)) {
    const match = /^pane-exited-([0-9a-f]{8,64})$/.exec(name)
    if (match) observePaneExitEvent(match[1])
  }
}

export function ensurePaneExitFsWatcher(): boolean {
  if (paneExitFsWatcher) return true
  const directory = paneExitEventDirectory()
  if (!directory) return false
  try {
    mkdirSync(directory, { recursive: true, mode: 0o700 })
    chmodSync(directory, 0o700)
    const watcher = watch(directory, (_event, filename) => {
      if (filename === null) {
        // Linux normally supplies a name, but Node documents it as optional.
        // Rescan the private directory so an overflow/backend omission cannot
        // strand a durable marker until the next daemon restart.
        try {
          observePersistedPaneExitEvents(directory)
        } catch (error) {
          console.error('[tether:lifecycle] pane-exit event rescan failed:', error)
        }
        return
      }
      const name = filename.toString()
      const match = /^pane-exited-([0-9a-f]{8,64})$/.exec(name)
      if (match) observePaneExitEvent(match[1])
    })
    watcher.once('error', (error) => {
      if (paneExitFsWatcher === watcher) paneExitFsWatcher = null
      paneExitEventReady.clear()
      console.error(
        '[tether:lifecycle] pane-exit event watcher failed; new launches are blocked:',
        error,
      )
      // One backend recreation is justified by this observed watcher failure;
      // a guard prevents a persistent inotify/runtime-directory fault from
      // becoming a retry loop. Attach/diagnostics remain concrete later retry
      // triggers and startup always rescans the retained markers.
      if (!isQuitting() && !paneExitWatcherRecoveryAttempted) {
        paneExitWatcherRecoveryAttempted = true
        setTimeout(() => ensurePaneExitFsWatcher(), 0)
      }
    })
    paneExitFsWatcher = watcher
    observePersistedPaneExitEvents(directory)
    return true
  } catch (error) {
    console.error('[tether:lifecycle] could not start pane-exit event watcher:', error)
    return false
  }
}

export function closePaneExitFsWatcher(): void {
  paneExitFsWatcher?.close()
  paneExitFsWatcher = null
  paneExitEventReady.clear()
}

export function retryUnresolvedPaneExitReconciliation(serverId: string | null): void {
  if (!serverId) return
  if (!paneExitFsWatcher) ensurePaneExitFsWatcher()
  if (paneExitEventMarkerExists(serverId)) {
    observePaneExitEvent(serverId)
  } else {
    paneExitQueue.retryUnresolved(serverId)
  }
}

export function syncManagedTmuxProfile(server: TmuxServerRow): boolean {
  try {
    // The protection comes first: it does not depend on the pane-exit watcher.
    execFileSync(TMUX_BIN, tmuxProfileTargetArgs(server.socketPath), {
      env: terminalClientEnv(),
      timeout: TMUX_QUERY_TIMEOUT_MS,
      stdio: 'ignore',
    })
    lowerTmuxServerOomScore(
      Number(
        execFileSync(TMUX_BIN, tmuxServerPidTargetArgs(server.socketPath), {
          env: terminalClientEnv(),
          timeout: TMUX_QUERY_TIMEOUT_MS,
          encoding: 'utf8',
        }),
      ),
    )
    if (!ensurePaneExitFsWatcher()) return false
    execFileSync(TMUX_BIN, paneExitedHookTargetArgs(server.socketPath, server.id), {
      env: terminalClientEnv(),
      timeout: TMUX_QUERY_TIMEOUT_MS,
      stdio: 'ignore',
    })
    paneExitEventReady.add(server.id)
    if (paneExitEventMarkerExists(server.id)) observePaneExitEvent(server.id)
    return true
  } catch (error) {
    paneExitEventReady.delete(server.id)
    console.error(
      `[tether:lifecycle] managed tmux profile/event bridge failed for server=${server.id}:`,
      error,
    )
    return false
  }
}

export function isPaneExitBridgeReady(row: WidgetRow): boolean {
  if (
    isQuitting() ||
    !paneExitFsWatcher ||
    !row.tmuxServerId ||
    !paneExitEventReady.has(row.tmuxServerId)
  ) {
    return false
  }
  const server = getTmuxServer(row.tmuxServerId)
  if (server?.kind !== 'managed' || server.phase !== 'active') return false
  try {
    const installed = execFileSync(TMUX_BIN, showPaneExitedHookTargetArgs(server.socketPath), {
      encoding: 'utf8',
      env: terminalClientEnv(),
      timeout: TMUX_QUERY_TIMEOUT_MS,
    }).trim()
    if (installed === paneExitedHookCommand(server.id)) return true
  } catch (error) {
    console.error(
      `[tether:lifecycle] could not verify pane-exit hook for server=${server.id}:`,
      error,
    )
  }
  paneExitEventReady.delete(server.id)
  console.error(
    `[tether:lifecycle] pane-exit hook changed for server=${server.id}; new launches are blocked`,
  )
  return false
}
