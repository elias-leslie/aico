'use client'

// Whether the Aico server answers, read from the app's own polls (the session
// list and Status) rather than a separate ping. Two failed tries in a row, or
// a poll that gave up, mark it unreachable; any answer marks it back.
// `since` is the last time it answered (or, if it never did on this load,
// when the first try failed): "Can't reach Aico since 4:23 PM".

import {
  onlineManager,
  type QueryCache,
  type QueryClient,
  type QueryKey,
} from '@tanstack/react-query'
import { useSyncExternalStore } from 'react'
import { ApiError } from '../api-fetch'

export interface ServerReach {
  down: boolean
  /** When the server last answered, or (never answered) when it first failed; ms. */
  since: number | null
  /** The server has answered at least once on this load; false means there is
   * nothing from it to show yet. */
  answered: boolean
}

/** The polls that say whether the server is up. Other queries may reach other hosts. */
const WATCHED = new Set(['terminal-sessions', 'status'])
/** Failed tries in a row before it counts as down (one blip is not an outage). */
const FAILED_TRIES = 2

const UP: ServerReach = { down: false, since: null, answered: false }
let state: ServerReach = UP
let lastOk: number | null = null
let firstFail: number | null = null
const listeners = new Set<() => void>()
const recoveryListeners = new Set<() => void>()

/** Wake live connections once per outage, including recovery without an online event. */
export function onServerRecovery(listener: () => void) {
  recoveryListeners.add(listener)
  return () => recoveryListeners.delete(listener)
}

function publish(next: ServerReach) {
  if (
    next.down === state.down &&
    next.since === state.since &&
    next.answered === state.answered
  )
    return
  state = next
  for (const listener of listeners) listener()
}

/** A failure that means the server did not answer: no response, or the
 * proxy in front of it saying the server is gone. A refusal is an answer. */
export function isUnreachable(error: unknown): boolean {
  if (error instanceof ApiError)
    return error.status === 502 || error.status === 503 || error.status === 504
  return error instanceof TypeError
}

export function markAnswered(at = Date.now()) {
  const wasDown = state.down
  lastOk = at
  firstFail = null
  publish({ ...UP, answered: true })
  if (wasDown) {
    for (const listener of recoveryListeners) listener()
  }
}

export function markFailed(at = Date.now()) {
  if (firstFail === null) firstFail = at
  publish({ down: true, since: lastOk ?? firstFail, answered: lastOk !== null })
}

function isWatched({ queryKey }: { queryKey: QueryKey }) {
  return typeof queryKey[0] === 'string' && WATCHED.has(queryKey[0])
}

/** Refetch alone can reuse a stalled first request when there's no cached answer.
 * Abort our reachability reads first, keeping their last good data and all edits. */
export async function retryServerReach(
  client: QueryClient,
  source: 'manual' | 'wake' = 'manual',
) {
  if (
    source === 'wake' &&
    (!state.down || document.visibilityState !== 'visible')
  )
    return
  const polls = { type: 'active' as const, predicate: isWatched }
  await client.cancelQueries(polls)
  // A wake only needs the hub reads. Share any request that the query
  // client's own window-focus handler just started.
  if (source === 'wake')
    await client.refetchQueries(polls, { cancelRefetch: false })
  else await client.refetchQueries({ type: 'active' })
}

/** Follow the watched polls in `client`; returns the stop function. */
export function watchServerReach(client: QueryClient): () => void {
  const cache: QueryCache = client.getQueryCache()
  return cache.subscribe((event) => {
    if (event.type !== 'updated') return
    if (!isWatched(event.query)) return
    const action = event.action
    if (action.type === 'success' && !action.manual) {
      markAnswered(event.query.state.dataUpdatedAt)
      // The PWA can miss the browser's online event and leave the rest of
      // the page paused. Resume normally only when the browser and hub agree.
      // A loopback server can answer even when the internet is down.
      if (
        !onlineManager.isOnline() &&
        client.getDefaultOptions().queries?.networkMode === 'online' &&
        navigator.onLine === true
      )
        onlineManager.setOnline(true)
    } else if (
      (action.type === 'failed' && action.failureCount >= FAILED_TRIES) ||
      action.type === 'error'
    ) {
      if (isUnreachable(action.error)) markFailed()
    }
  })
}

export function useServerReach(): ServerReach {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    () => state,
    () => UP,
  )
}

/** Test hook. */
export function resetServerReachForTest() {
  lastOk = null
  firstFail = null
  publish(UP)
}
