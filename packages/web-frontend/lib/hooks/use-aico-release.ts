'use client'

import { useCallback, useEffect, useSyncExternalStore } from 'react'
import {
  type AicoReleaseAction,
  type AicoReleaseOp,
  type AicoReleaseStatus,
  type AicoUpdateMode,
  fetchAicoRelease,
  fetchLinkedPeerReleases,
  type LinkedPeerRelease,
  type LinkedPeersResponse,
  setAicoReleaseMode,
  triggerAicoReleaseOp,
  triggerOwnerPeerUpdate,
} from '@/lib/api/aico-release'
import { ApiError } from '@/lib/api-fetch'

/** Use the same status feed for active operations and a scheduled install. */
export const ACTIVE_OP_POLL_MS = 2_500
const RETRY_COOLDOWN_MS = 30_000

function isUnavailableError(error: unknown): boolean {
  return (
    error instanceof ApiError && (error.status === 403 || error.status === 404)
  )
}

// -- Local Aico release store ------------------------------------------------

interface AicoReleaseStoreState {
  status: AicoReleaseStatus | null
  isLoading: boolean
  isRefreshing: boolean
  unavailable: boolean
  reconnecting: boolean
  loadError: string | null
  actionError: string | null
  modeBusy: boolean
  opBusy: boolean
}

const EMPTY_RELEASE_STATE: AicoReleaseStoreState = {
  status: null,
  isLoading: false,
  isRefreshing: false,
  unavailable: false,
  reconnecting: false,
  loadError: null,
  actionError: null,
  modeBusy: false,
  opBusy: false,
}

// The sidebar, sheets and poll timer can all ask for the same status. A
// slow reply stays valid across ticks, but never across a successful write.
function releaseReads<T>(
  read: (
    fetchFn: typeof fetch,
    isPoll: boolean,
    current: () => boolean,
  ) => Promise<T | null>,
) {
  let pending: { fetchFn: typeof fetch; result: Promise<T | null> } | undefined
  function refresh(isPoll = false): Promise<T | null> {
    const fetchFn = globalThis.fetch
    if (typeof fetchFn !== 'function') return Promise.resolve(null)
    if (pending?.fetchFn === fetchFn) return pending.result
    const current = (): boolean => pending?.result === result
    const result = read(fetchFn, isPoll, current).finally(() => {
      if (current()) pending = undefined
    })
    pending = { fetchFn, result }
    return result
  }
  return {
    refresh,
    invalidate() {
      pending = undefined
    },
  }
}

const { refresh: refreshAicoRelease, invalidate: invalidateRelease } =
  releaseReads(readAicoRelease)
const { refresh: refreshLinkedPeers, invalidate: invalidatePeers } =
  releaseReads(readLinkedPeers)

let releaseState: AicoReleaseStoreState = EMPTY_RELEASE_STATE
let releaseLoadedFetch: typeof fetch | null = null
let releaseFailedFetch: typeof fetch | null = null
let releaseFailedAt = 0
let releasePollTimer: ReturnType<typeof setInterval> | null = null
let releaseEnabledCount = 0
const releaseListeners = new Set<() => void>()

function emitRelease(): void {
  for (const listener of releaseListeners) listener()
}

function setReleaseState(patch: Partial<AicoReleaseStoreState>): void {
  releaseState = { ...releaseState, ...patch }
  emitRelease()
}

function subscribeRelease(listener: () => void): () => void {
  releaseListeners.add(listener)
  return () => {
    releaseListeners.delete(listener)
  }
}

function getReleaseSnapshot(): AicoReleaseStoreState {
  return releaseState
}

function getReleaseServerSnapshot(): AicoReleaseStoreState {
  return EMPTY_RELEASE_STATE
}

function stopReleasePoll(): void {
  if (releasePollTimer !== null) {
    clearInterval(releasePollTimer)
    releasePollTimer = null
  }
}

function syncReleasePoll(): void {
  const needsPoll =
    releaseEnabledCount > 0 &&
    !releaseState.unavailable &&
    (releaseState.status?.activeOp?.status === 'running' ||
      Boolean(releaseState.status?.queuedInstall))
  if (needsPoll && releasePollTimer === null) {
    releasePollTimer = setInterval(() => {
      void refreshAicoRelease(true)
    }, ACTIVE_OP_POLL_MS)
  } else if (!needsPoll && releasePollTimer !== null) {
    stopReleasePoll()
  }
}

async function readAicoRelease(
  fetchFn: typeof fetch,
  isPoll: boolean,
  current: () => boolean,
): Promise<AicoReleaseStatus | null> {
  const wasRunning = releaseState.status?.activeOp?.status === 'running'
  if (!isPoll) {
    setReleaseState({
      isLoading: releaseState.status === null,
      isRefreshing: releaseState.status !== null,
    })
  }
  try {
    const next = await fetchAicoRelease()
    if (!current()) return null
    releaseLoadedFetch = fetchFn
    releaseFailedFetch = null
    setReleaseState({
      status: next,
      isLoading: false,
      isRefreshing: false,
      unavailable: false,
      reconnecting: false,
      loadError: null,
    })
    syncReleasePoll()
    if (
      wasRunning &&
      next.activeOp?.status !== 'running' &&
      peersEnabledCount > 0
    ) {
      void refreshLinkedPeers(true)
    }
    return next
  } catch (failure) {
    if (!current()) return null
    if (isUnavailableError(failure)) {
      releaseLoadedFetch = fetchFn
      releaseFailedFetch = null
      setReleaseState({
        status: null,
        isLoading: false,
        isRefreshing: false,
        unavailable: true,
        reconnecting: false,
        loadError: null,
      })
      stopReleasePoll()
      return null
    }
    // During an active update or rollback, aico-web.service restarts mid-poll.
    // Keep the running status visible and keep polling until the server returns.
    if (wasRunning || releaseState.status?.queuedInstall) {
      setReleaseState({
        isLoading: false,
        isRefreshing: false,
        reconnecting: true,
        loadError: null,
      })
      syncReleasePoll()
      return null
    }
    releaseFailedFetch = fetchFn
    releaseFailedAt = Date.now()
    setReleaseState({
      isLoading: false,
      isRefreshing: false,
      reconnecting: false,
      loadError:
        failure instanceof Error && failure.message
          ? failure.message
          : 'Couldn’t check the Aico release',
    })
    return null
  }
}

function ensureReleaseLoaded(): void {
  if (typeof globalThis.fetch !== 'function') return
  const fetchFn = globalThis.fetch
  if (releaseLoadedFetch === fetchFn && releaseState.unavailable) {
    syncReleasePoll()
    return
  }
  if (
    releaseFailedFetch === fetchFn &&
    Date.now() - releaseFailedAt < RETRY_COOLDOWN_MS
  ) {
    return
  }
  void refreshAicoRelease()
}

export interface UseAicoReleaseResult {
  status: AicoReleaseStatus | null
  isLoading: boolean
  isRefreshing: boolean
  unavailable: boolean
  reconnecting: boolean
  loadError: string | null
  actionError: string | null
  modeBusy: boolean
  opBusy: boolean
  refresh: () => Promise<AicoReleaseStatus | null>
  setMode: (
    mode: AicoUpdateMode,
    reason?: string,
  ) => Promise<AicoReleaseStatus | null>
  triggerOp: (
    action: AicoReleaseAction,
    digest?: string,
  ) => Promise<AicoReleaseOp | null>
  clearActionError: () => void
}

/**
 * Read-only cached status + mode/op controls for this Aico install.
 * Tracks running or scheduled installs through `aico-web.service` restarts and degrades
 * cleanly on `403`/`404`.
 */
export function useAicoRelease(enabled = true): UseAicoReleaseResult {
  const snap = useSyncExternalStore(
    subscribeRelease,
    getReleaseSnapshot,
    getReleaseServerSnapshot,
  )

  useEffect(() => {
    if (!enabled) return
    releaseEnabledCount += 1
    ensureReleaseLoaded()
    syncReleasePoll()
    return () => {
      releaseEnabledCount = Math.max(0, releaseEnabledCount - 1)
      syncReleasePoll()
    }
  }, [enabled])

  const refresh = useCallback(async () => {
    return refreshAicoRelease(false)
  }, [])

  const setMode = useCallback(async (mode: AicoUpdateMode, reason?: string) => {
    setReleaseState({ modeBusy: true, actionError: null })
    try {
      const updated = await setAicoReleaseMode(mode, reason)
      invalidateRelease()
      releaseLoadedFetch = globalThis.fetch
      setReleaseState({
        status: updated,
        modeBusy: false,
        unavailable: false,
        loadError: null,
        actionError: null,
      })
      syncReleasePoll()
      if (peersEnabledCount > 0) void refreshLinkedPeers(true)
      return updated
    } catch (failure) {
      setReleaseState({
        modeBusy: false,
        actionError:
          failure instanceof Error && failure.message
            ? failure.message
            : 'Couldn’t update Aico release mode',
      })
      return null
    }
  }, [])

  const triggerOp = useCallback(
    async (action: AicoReleaseAction, digest?: string) => {
      setReleaseState({ opBusy: true, actionError: null })
      try {
        const { op } = await triggerAicoReleaseOp(action, digest)
        invalidateRelease()
        setReleaseState({
          opBusy: false,
          reconnecting: false,
          actionError: null,
          status: releaseState.status
            ? { ...releaseState.status, activeOp: op }
            : releaseState.status,
        })
        syncReleasePoll()
        if (op.status !== 'running') {
          void refreshAicoRelease(true)
        }
        return op
      } catch (failure) {
        setReleaseState({
          opBusy: false,
          actionError:
            failure instanceof Error && failure.message
              ? failure.message
              : 'Couldn’t start Aico release action',
        })
        void refreshAicoRelease(true)
        return null
      }
    },
    [],
  )

  const clearActionError = useCallback(() => {
    setReleaseState({ actionError: null })
  }, [])

  if (!enabled) {
    return {
      ...EMPTY_RELEASE_STATE,
      refresh,
      setMode,
      triggerOp,
      clearActionError,
    }
  }

  return {
    ...snap,
    refresh,
    setMode,
    triggerOp,
    clearActionError,
  }
}

// -- Linked peers release store ----------------------------------------------

interface LinkedPeersStoreState {
  local: LinkedPeersResponse['local'] | null
  peers: LinkedPeerRelease[]
  isLoading: boolean
  unavailable: boolean
  error: string | null
  busyHost: string | null
  peerErrors: Record<string, string>
}

const EMPTY_PEERS_STATE: LinkedPeersStoreState = {
  local: null,
  peers: [],
  isLoading: false,
  unavailable: false,
  error: null,
  busyHost: null,
  peerErrors: {},
}

let peersState: LinkedPeersStoreState = EMPTY_PEERS_STATE
let peersLoadedFetch: typeof fetch | null = null
let peersFailedFetch: typeof fetch | null = null
let peersFailedAt = 0
let peersPollTimer: ReturnType<typeof setInterval> | null = null
let peersEnabledCount = 0
const peersListeners = new Set<() => void>()

function emitPeers(): void {
  for (const listener of peersListeners) listener()
}

function setPeersState(patch: Partial<LinkedPeersStoreState>): void {
  peersState = { ...peersState, ...patch }
  emitPeers()
}

function subscribePeers(listener: () => void): () => void {
  peersListeners.add(listener)
  return () => {
    peersListeners.delete(listener)
  }
}

function getPeersSnapshot(): LinkedPeersStoreState {
  return peersState
}

function getPeersServerSnapshot(): LinkedPeersStoreState {
  return EMPTY_PEERS_STATE
}

function stopPeersPoll(): void {
  if (peersPollTimer !== null) {
    clearInterval(peersPollTimer)
    peersPollTimer = null
  }
}

function syncPeersPoll(): void {
  const anyRunning = peersState.peers.some(
    (peer) => peer.activeOp?.status === 'running' || peer.drift === 'checking',
  )
  const needsPoll =
    peersEnabledCount > 0 && !peersState.unavailable && anyRunning
  if (needsPoll && peersPollTimer === null) {
    peersPollTimer = setInterval(() => {
      void refreshLinkedPeers(true)
    }, ACTIVE_OP_POLL_MS)
  } else if (!needsPoll && peersPollTimer !== null) {
    stopPeersPoll()
  }
}

async function readLinkedPeers(
  fetchFn: typeof fetch,
  isPoll: boolean,
  current: () => boolean,
): Promise<LinkedPeersResponse | null> {
  if (!isPoll && peersState.local === null) {
    setPeersState({ isLoading: true })
  }
  try {
    const next = await fetchLinkedPeerReleases()
    if (!current()) return null
    peersLoadedFetch = fetchFn
    peersFailedFetch = null
    setPeersState({
      local: next.local,
      peers: next.peers,
      isLoading: false,
      unavailable: false,
      error: null,
    })
    syncPeersPoll()
    return next
  } catch (failure) {
    if (!current()) return null
    if (isUnavailableError(failure)) {
      peersLoadedFetch = fetchFn
      peersFailedFetch = null
      setPeersState({
        local: null,
        peers: [],
        isLoading: false,
        unavailable: true,
        error: null,
      })
      stopPeersPoll()
      return null
    }
    peersFailedFetch = fetchFn
    peersFailedAt = Date.now()
    setPeersState({
      isLoading: false,
      error:
        failure instanceof Error && failure.message
          ? failure.message
          : 'Couldn’t load linked installs',
    })
    return null
  }
}

function ensurePeersLoaded(): void {
  if (typeof globalThis.fetch !== 'function') return
  const fetchFn = globalThis.fetch
  if (peersLoadedFetch === fetchFn && peersState.unavailable) {
    syncPeersPoll()
    return
  }
  if (
    peersFailedFetch === fetchFn &&
    Date.now() - peersFailedAt < RETRY_COOLDOWN_MS
  ) {
    return
  }
  setPeersState({
    isLoading: peersState.local === null,
    unavailable: false,
  })
  void refreshLinkedPeers(false)
}

export interface UseLinkedReleasesResult {
  local: LinkedPeersResponse['local'] | null
  peers: LinkedPeerRelease[]
  isLoading: boolean
  unavailable: boolean
  error: string | null
  busyHost: string | null
  peerErrors: Record<string, string>
  refresh: () => Promise<LinkedPeersResponse | null>
  triggerPeerUpdate: (host: string) => Promise<boolean>
}

/**
 * Read-only cached status of linked Aico installs + owner-only remote update trigger.
 * Polls through the post-update version report and degrades cleanly on 403/404.
 */
export function useLinkedReleases(enabled = true): UseLinkedReleasesResult {
  const snap = useSyncExternalStore(
    subscribePeers,
    getPeersSnapshot,
    getPeersServerSnapshot,
  )

  useEffect(() => {
    if (!enabled) return
    peersEnabledCount += 1
    ensurePeersLoaded()
    syncPeersPoll()
    return () => {
      peersEnabledCount = Math.max(0, peersEnabledCount - 1)
      syncPeersPoll()
    }
  }, [enabled])

  const refresh = useCallback(async () => {
    return refreshLinkedPeers(false)
  }, [])

  const triggerPeerUpdate = useCallback(async (host: string) => {
    if (
      peersState.busyHost ||
      peersState.peers.some(
        (p) => p.name === host && p.activeOp?.status === 'running',
      )
    )
      return false
    const nextErrors = { ...peersState.peerErrors }
    delete nextErrors[host]
    setPeersState({ busyHost: host, peerErrors: nextErrors })
    try {
      const res = await triggerOwnerPeerUpdate(host)
      invalidatePeers()
      const nowIso = new Date().toISOString()
      setPeersState({
        busyHost: null,
        peers: peersState.peers.map((peer) =>
          peer.name === host
            ? {
                ...peer,
                activeOp: {
                  id: res.id,
                  startedAt: nowIso,
                  status: res.status,
                  detail: res.detail,
                },
              }
            : peer,
        ),
      })
      syncPeersPoll()
      if (res.status !== 'running') void refreshLinkedPeers(true)
      return true
    } catch (failure) {
      const message =
        failure instanceof Error && failure.message
          ? failure.message
          : `Couldn’t start update on ${host}`
      setPeersState({
        busyHost: null,
        peerErrors: { ...peersState.peerErrors, [host]: message },
      })
      void refreshLinkedPeers(true)
      return false
    }
  }, [])

  if (!enabled) {
    return {
      ...EMPTY_PEERS_STATE,
      refresh,
      triggerPeerUpdate,
    }
  }

  return {
    ...snap,
    refresh,
    triggerPeerUpdate,
  }
}

/** Reset cached release & linked-peer stores between unit tests. */
export function resetAicoReleaseForTest(): void {
  invalidateRelease()
  stopReleasePoll()
  releaseState = EMPTY_RELEASE_STATE
  releaseLoadedFetch = null
  releaseFailedFetch = null
  releaseFailedAt = 0
  releaseEnabledCount = 0

  invalidatePeers()
  stopPeersPoll()
  peersState = EMPTY_PEERS_STATE
  peersLoadedFetch = null
  peersFailedFetch = null
  peersFailedAt = 0
  peersEnabledCount = 0

  emitRelease()
  emitPeers()
}
