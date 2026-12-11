// Coalesced session retirement, ownership-verified stop operations, and
// cleanup of never-allocated catalog rows.

import { getTmuxServer, getWidget, removeWidgetIfOwnership, type WidgetRow } from './catalog'
import { clearRetiredSessionCaches, publishPromotedLanes, publishSession } from './engine-events'
import { verifiedCurrentManagedPane } from './engine-pane'
import {
  execFileAsync,
  lifecycleOwners,
  logWidgetEvent,
  registerRetireDrainer,
  releaseLifecycleOwner,
  TMUX_BIN,
  TMUX_QUERY_TIMEOUT_MS,
  widgetRetireIntents,
} from './engine-runtime'
import { internalSessionState, settleServerAfterSessionStop } from './engine-tmux-servers'
import { isNeverAllocatedWidget, type LifecycleOwnerToken } from './lifecycle-guard'
import {
  ownershipGeneration,
  type RetirementOperations,
  type RetirementResult,
  retireOwnedSession,
  type SessionState,
} from './owner-retirement'
import { terminalClientEnv } from './terminal-env'
import { killTargetArgs } from './tmux'

export type EndResult = RetirementResult | { status: 'busy' }

const RETIRE_WAIT_MS = 5_000
const retireRequests = new Map<
  string,
  { generation: string | undefined; resolve: (result: EndResult) => void }
>()

/**
 * End one session. The intent is coalesced and has priority over watcher
 * reconciliation; a caller waits at most RETIRE_WAIT_MS for the lifecycle
 * token and otherwise gets `busy` with nothing applied.
 */
export function endSession(widgetId: string, generation?: string): Promise<EndResult> {
  if (retireRequests.has(widgetId)) return Promise.resolve({ status: 'busy' })
  return new Promise<EndResult>((resolve) => {
    const request = {
      generation,
      resolve: (result: EndResult) => {
        clearTimeout(timer)
        resolve(result)
      },
    }
    const timer = setTimeout(() => {
      if (retireRequests.get(widgetId) === request) {
        retireRequests.delete(widgetId)
        resolve({ status: 'busy' })
      }
    }, RETIRE_WAIT_MS)
    retireRequests.set(widgetId, request)
    widgetRetireIntents.request(widgetId)
    drainWidgetRetire(widgetId)
  })
}

function drainWidgetRetire(id: string): void {
  const request = retireRequests.get(id)
  const lifecycleOwner = widgetRetireIntents.take(id, lifecycleOwners)
  if (!lifecycleOwner) return
  retireRequests.delete(id)
  if (!request) {
    // A timed-out request leaves its coalesced intent behind; consume it.
    widgetRetireIntents.complete(id)
    releaseLifecycleOwner(id, lifecycleOwner)
    return
  }
  void discardWidgetOwned(id, lifecycleOwner, request.generation)
    .then(request.resolve)
    .catch((error: unknown) => {
      // The owned path releases its token in finally, but an unexpected tmux,
      // systemd, or store exception must still be observed.
      console.error(`[tether:lifecycle] retirement failed widget=${id}:`, error)
      request.resolve({ status: 'blocked', reason: 'retirement failed unexpectedly' })
    })
}

registerRetireDrainer(drainWidgetRetire)

/** Tether's retirement operations: the engine's own fresh verification. */
export const engineRetirementOperations: RetirementOperations = {
  async sessionState(widgetId: string): Promise<SessionState> {
    return internalSessionState(widgetId)
  },
  async verifiedCurrentPane(row: WidgetRow): Promise<boolean> {
    return Boolean(await verifiedCurrentManagedPane(row))
  },
  async stopTmuxSession(row: WidgetRow): Promise<void> {
    if (!(await verifiedCurrentManagedPane(row)) || !row.tmuxServerId || !row.tmuxSessionId) {
      throw new Error('managed pane identity changed before stop')
    }
    const server = getTmuxServer(row.tmuxServerId)
    if (!server) throw new Error('managed tmux server is unavailable')
    await execFileAsync(
      TMUX_BIN,
      killTargetArgs({ socket: server.socketPath, session: row.tmuxSessionId }),
      { env: terminalClientEnv(), timeout: TMUX_QUERY_TIMEOUT_MS },
    )
  },
  settleServer: settleServerAfterSessionStop,
}

async function discardWidgetOwned(
  id: string,
  lifecycleOwner: LifecycleOwnerToken,
  generation: string | undefined,
): Promise<RetirementResult> {
  const knownServerId = getWidget(id)?.tmuxServerId
  try {
    const row = getWidget(id)
    if (!row) return { status: 'absent' }
    const result = await retireOwnedSession(id, engineRetirementOperations, generation)
    if (result.status === 'ended') {
      logWidgetEvent(id, 'lifecycle_retired', {
        session_id: row.sessionId,
        scope_unit: row.scopeUnit,
        scope_invocation_id: row.scopeInvocationId,
      })
      clearRetiredSessionCaches(id)
      publishSession(id, { ended: true })
      await publishPromotedLanes(id)
    } else if (result.status === 'blocked') {
      console.error(`[tether:lifecycle] retaining ${row.sessionId}: ${result.reason}`)
    } else if (result.status === 'stale') {
      console.error(`[tether:lifecycle] retaining ${row.sessionId}: ownership generation changed`)
    }
    return result
  } finally {
    widgetRetireIntents.complete(id)
    releaseLifecycleOwner(id, lifecycleOwner, knownServerId)
  }
}

/** Remove a never-allocated row (create refused before allocation). */
export function discardNeverAllocated(widgetId: string): boolean {
  const row = getWidget(widgetId)
  if (!row || !isNeverAllocatedWidget(row)) return false
  return removeWidgetIfOwnership(widgetId, ownershipGeneration(row))
}
