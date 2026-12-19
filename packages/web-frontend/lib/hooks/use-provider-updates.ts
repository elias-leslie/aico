'use client'

import { useCallback, useEffect, useSyncExternalStore } from 'react'
import {
  type CatalogModelItem,
  checkProviderUpdates,
  computeVersionFingerprint,
  DISMISSED_FINGERPRINT_KEY,
  deriveIndicatorState,
  fetchModelCatalog,
  fetchProviderUpdates,
  type ProviderUpdateRun,
  type ProviderUpdatesSnapshot,
  retryableToolsOf,
  runProviderUpdates,
  streamProviderUpdateLog,
  UPDATE_SUCCESS_CLEAR_MS,
  type UpdateIndicatorState,
  type UpdateTargetSelection,
} from '@/lib/api/provider-updates'
import { ApiError } from '@/lib/api-fetch'

interface ProviderUpdatesStoreState {
  status: ProviderUpdatesSnapshot | null
  isLoading: boolean
  isChecking: boolean
  starting: boolean
  error: string | null
  activeRun: ProviderUpdateRun | null
  lastRun: ProviderUpdateRun | null
  logLines: string[]
  successVisible: boolean
  dismissedFingerprint: string | null
}

const EMPTY_STATE: ProviderUpdatesStoreState = {
  status: null,
  isLoading: false,
  isChecking: false,
  starting: false,
  error: null,
  activeRun: null,
  lastRun: null,
  logLines: [],
  successVisible: false,
  dismissedFingerprint: null,
}

const POLL_INTERVAL_MS = 10 * 60 * 1000
const RETRY_COOLDOWN_MS = 30_000

let storeState: ProviderUpdatesStoreState = EMPTY_STATE
let snapshotVersion = 0
let manualCheck: Promise<ProviderUpdatesSnapshot | null> | null = null
let recoveryTimer: ReturnType<typeof setTimeout> | null = null
let loadedFetch: typeof fetch | null = null
let inFlightFetch: typeof fetch | null = null
let failedFetch: typeof fetch | null = null
let failedAt = 0
let activeStreamRunId: string | null = null
let stopActiveStream: (() => void) | null = null
let successTimer: ReturnType<typeof setTimeout> | null = null
const listeners = new Set<() => void>()

function emit(): void {
  for (const listener of listeners) listener()
}

function setState(patch: Partial<ProviderUpdatesStoreState>): void {
  storeState = { ...storeState, ...patch }
  emit()
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

function getSnapshot(): ProviderUpdatesStoreState {
  return storeState
}

function getServerSnapshot(): ProviderUpdatesStoreState {
  return EMPTY_STATE
}

function readStoredDismissed(): string | null {
  try {
    return typeof localStorage !== 'undefined'
      ? localStorage.getItem(DISMISSED_FINGERPRINT_KEY)
      : null
  } catch {
    return null
  }
}

function writeStoredDismissed(value: string | null): void {
  try {
    if (typeof localStorage === 'undefined') return
    if (value === null) localStorage.removeItem(DISMISSED_FINGERPRINT_KEY)
    else localStorage.setItem(DISMISSED_FINGERPRINT_KEY, value)
  } catch {
    // Ignore storage errors (private browsing).
  }
}

function clearSuccessTimer(): void {
  if (successTimer) {
    clearTimeout(successTimer)
    successTimer = null
  }
}

function attachStream(runId: string): void {
  if (activeStreamRunId === runId && stopActiveStream) return
  stopActiveStream?.()
  activeStreamRunId = runId
  // Both SSE and polling replay this run from line one on every attachment.
  setState({ logLines: [] })
  stopActiveStream = streamProviderUpdateLog(runId, {
    onLog: (line) => {
      setState({ logLines: [...storeState.logLines, line] })
    },
    onProgress: (run) => {
      snapshotVersion++
      setState({ activeRun: run, lastRun: run })
    },
    onDone: (run) => {
      activeStreamRunId = null
      stopActiveStream = null
      const succeeded = run.outcome === 'updated'
      setState({
        activeRun: null,
        lastRun: run,
        successVisible: succeeded,
      })
      clearSuccessTimer()
      if (succeeded) {
        successTimer = setTimeout(() => {
          successTimer = null
          setState({ successVisible: false })
        }, UPDATE_SUCCESS_CLEAR_MS)
      }
      void refreshSnapshot()
    },
    onError: () => {
      activeStreamRunId = null
      stopActiveStream = null
      void refreshSnapshot()
    },
  })
}

function refreshSnapshot(): Promise<ProviderUpdatesSnapshot | null> {
  return manualCheck ?? loadSnapshot(fetchProviderUpdates)
}

async function loadSnapshot(
  request: typeof fetchProviderUpdates,
): Promise<ProviderUpdatesSnapshot | null> {
  if (typeof globalThis.fetch !== 'function') return null
  const version = ++snapshotVersion
  try {
    const snap = await request()
    if (version !== snapshotVersion) return null
    loadedFetch = globalThis.fetch
    failedFetch = null
    if (recoveryTimer) clearTimeout(recoveryTimer)
    recoveryTimer = null
    const dismissed = storeState.dismissedFingerprint ?? readStoredDismissed()
    setState({
      status: snap,
      isLoading: false,
      error: null,
      activeRun: snap.activeRun,
      lastRun: snap.lastRun,
      dismissedFingerprint: dismissed,
    })
    if (snap.activeRun && snap.activeRun.status === 'running') {
      attachStream(snap.activeRun.runId)
    }
    return snap
  } catch (failure) {
    if (version !== snapshotVersion) return null
    failedFetch = globalThis.fetch
    failedAt = Date.now()
    // If both the stream and its recovery read failed, keep looking for the
    // running operation without waiting for the normal background poll.
    if (storeState.activeRun && !stopActiveStream && !recoveryTimer) {
      recoveryTimer = setTimeout(() => {
        recoveryTimer = null
        if (storeState.activeRun && !stopActiveStream) void refreshSnapshot()
      }, RETRY_COOLDOWN_MS)
    }
    setState({
      isLoading: false,
      error:
        failure instanceof Error ? failure.message : 'Couldn’t check updates',
    })
    return null
  }
}

function ensureLoaded(): void {
  if (typeof globalThis.fetch !== 'function') return
  const fetchFn = globalThis.fetch
  if (loadedFetch === fetchFn || inFlightFetch === fetchFn) return
  if (failedFetch === fetchFn && Date.now() - failedAt < RETRY_COOLDOWN_MS) {
    return
  }
  inFlightFetch = fetchFn
  setState({
    isLoading: storeState.status === null,
    dismissedFingerprint:
      storeState.dismissedFingerprint ?? readStoredDismissed(),
  })
  void refreshSnapshot().finally(() => {
    if (inFlightFetch === fetchFn) inFlightFetch = null
  })
}

export function resetProviderUpdatesForTest(): void {
  snapshotVersion++
  manualCheck = null
  if (recoveryTimer) clearTimeout(recoveryTimer)
  recoveryTimer = null
  stopActiveStream?.()
  stopActiveStream = null
  activeStreamRunId = null
  clearSuccessTimer()
  storeState = EMPTY_STATE
  loadedFetch = null
  inFlightFetch = null
  failedFetch = null
  failedAt = 0
  modelState = EMPTY_MODEL_STATE
  modelLoadedFetch = null
  modelInFlightFetch = null
  emit()
  emitModels()
}

export interface UseProviderUpdatesResult {
  status: ProviderUpdatesSnapshot | null
  isLoading: boolean
  isChecking: boolean
  starting: boolean
  error: string | null
  activeRun: ProviderUpdateRun | null
  lastRun: ProviderUpdateRun | null
  logLines: string[]
  indicator: UpdateIndicatorState
  refresh: () => Promise<ProviderUpdatesSnapshot | null>
  checkNow: () => Promise<void>
  startUpdate: (targets?: UpdateTargetSelection[]) => Promise<void>
  retryFailed: () => Promise<void>
  dismissAttention: () => void
}

export function useProviderUpdates(enabled = true): UseProviderUpdatesResult {
  const snap = useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot)

  useEffect(() => {
    if (!enabled) return
    ensureLoaded()
    const refreshVisible = () => {
      if (document.visibilityState === 'visible' && !storeState.isChecking)
        void refreshSnapshot()
    }
    const timer = setInterval(refreshVisible, POLL_INTERVAL_MS)
    document.addEventListener('visibilitychange', refreshVisible)
    return () => {
      clearInterval(timer)
      document.removeEventListener('visibilitychange', refreshVisible)
    }
  }, [enabled])

  const checkNow = useCallback(async () => {
    if (storeState.isChecking || storeState.starting || storeState.activeRun)
      return
    const check = loadSnapshot(checkProviderUpdates)
    manualCheck = check
    setState({ isChecking: true, error: null })
    try {
      await check
    } finally {
      if (manualCheck === check) {
        manualCheck = null
        setState({ isChecking: false })
      }
    }
  }, [])

  const startUpdate = useCallback(async (targets?: UpdateTargetSelection[]) => {
    if (
      storeState.isChecking ||
      storeState.starting ||
      storeState.activeRun?.status === 'running'
    )
      return
    snapshotVersion++
    clearSuccessTimer()
    setState({
      isChecking: false,
      error: null,
      logLines: [],
      starting: true,
      successVisible: false,
    })
    try {
      const { runId, run } = await runProviderUpdates(targets)
      snapshotVersion++
      writeStoredDismissed(null)
      setState({ activeRun: run, lastRun: run, dismissedFingerprint: null })
      attachStream(runId)
    } catch (failure) {
      if (failure instanceof ApiError && failure.status === 400)
        await refreshSnapshot()
      setState({
        error:
          failure instanceof Error
            ? failure.message
            : 'Couldn’t start tool update',
      })
    } finally {
      setState({ starting: false })
    }
  }, [])

  const retryFailed = useCallback(async () => {
    if (storeState.error) return
    const failed = retryableToolsOf(storeState.status, storeState.lastRun).map(
      (t) => ({ host: t.host, tool: t.tool }),
    )
    if (failed.length) await startUpdate(failed)
  }, [startUpdate])

  const dismissAttention = useCallback(() => {
    const fp = computeVersionFingerprint(storeState.status)
    const key =
      fp || (storeState.lastRun ? `${storeState.lastRun.runId}:` : 'dismissed')
    writeStoredDismissed(key)
    setState({ dismissedFingerprint: key })
  }, [])

  const indicator: UpdateIndicatorState = enabled
    ? deriveIndicatorState({
        status: snap.status,
        activeRun: snap.activeRun,
        lastRun: snap.lastRun,
        successVisible: snap.successVisible,
        dismissedFingerprint: snap.dismissedFingerprint,
      })
    : { kind: 'hidden' }

  return {
    status: enabled ? snap.status : null,
    isLoading: enabled && snap.isLoading,
    isChecking: enabled && snap.isChecking,
    starting: enabled && snap.starting,
    error: enabled ? snap.error : null,
    activeRun: enabled ? snap.activeRun : null,
    lastRun: enabled ? snap.lastRun : null,
    logLines: enabled ? snap.logLines : [],
    indicator,
    refresh: refreshSnapshot,
    checkNow,
    startUpdate,
    retryFailed,
    dismissAttention,
  }
}

// -- Merged model catalog hook (models.json + models.discovered.json) --------

interface ModelCatalogStoreState {
  models: CatalogModelItem[]
  updatedAt: string | null
  isLoading: boolean
}

const EMPTY_MODEL_STATE: ModelCatalogStoreState = {
  models: [],
  updatedAt: null,
  isLoading: false,
}

let modelState: ModelCatalogStoreState = EMPTY_MODEL_STATE
type CatalogFetch = { fetch: typeof fetch; checkedAt: number | null }
let modelLoadedFetch: CatalogFetch | null = null
let modelInFlightFetch: CatalogFetch | null = null
const modelListeners = new Set<() => void>()

function emitModels(): void {
  for (const listener of modelListeners) listener()
}

function subscribeModels(listener: () => void): () => void {
  modelListeners.add(listener)
  return () => {
    modelListeners.delete(listener)
  }
}

function getModelSnapshot(): ModelCatalogStoreState {
  return modelState
}

function getModelServerSnapshot(): ModelCatalogStoreState {
  return EMPTY_MODEL_STATE
}

function ensureModelsLoaded(checkedAt: number | null): void {
  if (typeof globalThis.fetch !== 'function') return
  const current = (entry: CatalogFetch | null) =>
    entry?.fetch === globalThis.fetch && entry.checkedAt === checkedAt
  if (current(modelLoadedFetch) || current(modelInFlightFetch)) return
  const request = { fetch: globalThis.fetch, checkedAt }
  modelInFlightFetch = request
  modelState = { ...modelState, isLoading: true }
  emitModels()
  void fetchModelCatalog()
    .then((res) => {
      if (modelInFlightFetch !== request) return
      modelLoadedFetch = request
      modelState = {
        models: Array.isArray(res?.models) ? res.models : [],
        updatedAt: res?.updatedAt ?? null,
        isLoading: false,
      }
      emitModels()
    })
    .catch(() => {
      if (modelInFlightFetch !== request) return
      modelState = { ...modelState, isLoading: false }
      emitModels()
    })
    .finally(() => {
      if (modelInFlightFetch === request) modelInFlightFetch = null
    })
}

export function useModelCatalog(enabled = true): ModelCatalogStoreState {
  const checkedAt = useSyncExternalStore(
    subscribe,
    () => getSnapshot().status?.checkedAt ?? null,
    () => null,
  )
  const snap = useSyncExternalStore(
    subscribeModels,
    getModelSnapshot,
    getModelServerSnapshot,
  )
  useEffect(() => {
    if (enabled) ensureModelsLoaded(checkedAt)
  }, [enabled, checkedAt])
  return enabled ? snap : EMPTY_MODEL_STATE
}
