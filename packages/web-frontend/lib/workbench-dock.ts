'use client'

import { useEffect, useRef, useSyncExternalStore } from 'react'
import type { FilesRequest } from './files-opener'
import type { Tier } from './frame/tiers'
import type { ActiveSession } from './utils/slot'
import {
  defaultWorkbenchTab,
  readTab,
  resolveWorkbenchTab,
  type WorkbenchTab,
  type WorkbenchTabFilterOptions,
} from './workbench-tabs'

export const WORKBENCH_DOCK_STORAGE_KEY = 'aico-workbench-dock'
export const WORKBENCH_MIN_WIDTH = 360
export const WORKBENCH_DEFAULT_WIDTH = 480
export const WORKBENCH_MAX_WIDTH = 820
const WORKBENCH_MAX_SHARE = 0.6
/** Opening the docked Workbench below this viewport width auto-folds Panel to Rail. */
export const AUTO_FOLD_VIEWPORT_PX = 1600
const MAX_STORED_SESSIONS = 40
const OUTPUT_FIND_EVENT = 'aico:output-find'
const DEFAULT_SESSION_KEY = '__default__'

export interface WorkbenchDockState {
  open: boolean
  tab: WorkbenchTab
  width: number
}

export interface WorkbenchChangesScope {
  workingDir?: string | null
  sessionHost?: string | null
  project?: string | null
  host?: string | null
  branch?: string | null
}

export interface WorkbenchDockSnapshot extends WorkbenchDockState {
  filesRequest: FilesRequest | null
  filesRequestNonce: number
  changesScope: WorkbenchChangesScope | null
  shellFocusNonce: number
}

export interface StorageLike {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
}

interface StoredDockEntry extends WorkbenchDockState {
  updatedAt: number
}

type StoredDockMap = Record<string, StoredDockEntry>

type KeyLike = Pick<
  KeyboardEvent,
  'altKey' | 'ctrlKey' | 'metaKey' | 'shiftKey' | 'code' | 'key'
>

// ---------------------------------------------------------------------------
// Pure decisions (tested directly in Vitest node environment)
// ---------------------------------------------------------------------------

/** Clamp a docked Workbench width to a usable range beside the session. */
export function clampDockWidth(width: number, containerWidth?: number): number {
  const safe = Number.isFinite(width)
    ? Math.round(width)
    : WORKBENCH_DEFAULT_WIDTH
  const shareCap =
    typeof containerWidth === 'number' &&
    Number.isFinite(containerWidth) &&
    containerWidth > 0
      ? Math.max(
          WORKBENCH_MIN_WIDTH,
          Math.floor(containerWidth * WORKBENCH_MAX_SHARE),
        )
      : WORKBENCH_MAX_WIDTH
  const max = Math.min(WORKBENCH_MAX_WIDTH, shareCap)
  return Math.max(WORKBENCH_MIN_WIDTH, Math.min(max, safe))
}

/** Whether opening the docked Workbench should fold the left Panel to the 64px Rail. */
export function shouldAutoFoldPanel(
  viewportWidth: number,
  isDocked: boolean,
  currentTier: Tier,
): boolean {
  return (
    isDocked && currentTier === 'panel' && viewportWidth < AUTO_FOLD_VIEWPORT_PX
  )
}

/** Alt+F opens/focuses the floating output find bar. Never matches Ctrl+F (belongs to PTY). */
export function isOutputFindKey(event: KeyLike): boolean {
  if (!event.altKey || event.ctrlKey || event.metaKey || event.shiftKey)
    return false
  return event.code === 'KeyF' || event.key.toLowerCase() === 'f'
}

export type ModeSwitchAction =
  | { kind: 'focus-workbench-shell'; shellSessionId: string }
  | { kind: 'switch-session-mode' }

/**
 * ModeToggle <-> Shell focus rule (SizeHolder safety):
 * On desktop, when the docked Workbench is already open on the Shell tab and the
 * active session has a live companion shell mounted there, selecting `shell`
 * focuses the docked Shell tab instead of mounting a competing second view of
 * the same shell.
 */
export function resolveModeSwitchAction(input: {
  targetMode: string
  canDock: boolean
  dockOpen: boolean
  dockTab: WorkbenchTab
  session: Pick<ActiveSession, 'mode' | 'companions'>
}): ModeSwitchAction {
  const { targetMode, canDock, dockOpen, dockTab, session } = input
  if (
    targetMode !== 'shell' ||
    !canDock ||
    !dockOpen ||
    dockTab !== 'shell' ||
    session.mode === 'shell'
  ) {
    return { kind: 'switch-session-mode' }
  }
  const companionShell = session.companions.find(
    (companion) => companion.mode === 'shell',
  )
  if (!companionShell) return { kind: 'switch-session-mode' }
  return {
    kind: 'focus-workbench-shell',
    shellSessionId: companionShell.sessionId,
  }
}

export function workbenchSessionKey(
  session: Pick<ActiveSession, 'id' | 'sessionId'> | null | undefined,
): string {
  return session?.sessionId || session?.id || DEFAULT_SESSION_KEY
}

function defaultDockState(
  options?: WorkbenchTabFilterOptions,
): WorkbenchDockState {
  return {
    open: false,
    tab: defaultWorkbenchTab(options),
    width: WORKBENCH_DEFAULT_WIDTH,
  }
}

function browserStorage(): StorageLike | null {
  if (typeof window === 'undefined') return null
  try {
    return window.localStorage
  } catch {
    return null
  }
}

function readStoredDockMap(
  storage: StorageLike | null = browserStorage(),
): StoredDockMap {
  if (!storage) return {}
  try {
    const raw = storage.getItem(WORKBENCH_DOCK_STORAGE_KEY)
    if (!raw) return {}
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
      return {}
    const clean: StoredDockMap = {}
    for (const [key, value] of Object.entries(
      parsed as Record<string, unknown>,
    )) {
      if (!value || typeof value !== 'object') continue
      const entry = value as Record<string, unknown>
      const tab = typeof entry.tab === 'string' ? readTab(entry.tab) : null
      if (!tab) continue
      clean[key] = {
        open: entry.open === true,
        tab,
        width:
          typeof entry.width === 'number'
            ? clampDockWidth(entry.width)
            : WORKBENCH_DEFAULT_WIDTH,
        updatedAt: typeof entry.updatedAt === 'number' ? entry.updatedAt : 0,
      }
    }
    return clean
  } catch {
    return {}
  }
}

export function readSessionDockState(
  sessionKey: string,
  options: WorkbenchTabFilterOptions = {},
  storage: StorageLike | null = browserStorage(),
): WorkbenchDockState {
  const key = sessionKey || DEFAULT_SESSION_KEY
  const map = readStoredDockMap(storage)
  const stored = map[key]
  if (!stored) return defaultDockState(options)
  return {
    open: stored.open,
    tab: resolveWorkbenchTab(stored.tab, options),
    width: clampDockWidth(stored.width),
  }
}

export function writeSessionDockState(
  sessionKey: string,
  state: WorkbenchDockState,
  storage: StorageLike | null = browserStorage(),
  now: number = Date.now(),
): void {
  if (!storage) return
  const key = sessionKey || DEFAULT_SESSION_KEY
  const map = readStoredDockMap(storage)
  map[key] = {
    open: state.open,
    tab: state.tab,
    width: clampDockWidth(state.width),
    updatedAt: now,
  }
  const entries = Object.entries(map)
  if (entries.length > MAX_STORED_SESSIONS) {
    entries.sort((a, b) => b[1].updatedAt - a[1].updatedAt)
    const trimmed = Object.fromEntries(entries.slice(0, MAX_STORED_SESSIONS))
    try {
      storage.setItem(WORKBENCH_DOCK_STORAGE_KEY, JSON.stringify(trimmed))
    } catch {}
    return
  }
  try {
    storage.setItem(WORKBENCH_DOCK_STORAGE_KEY, JSON.stringify(map))
  } catch {}
}

// ---------------------------------------------------------------------------
// Reactive client store (shared across FrameContext, header, and WorkbenchDock)
// ---------------------------------------------------------------------------

interface SessionRuntime {
  filesRequest: FilesRequest | null
  filesRequestNonce: number
  changesScope: WorkbenchChangesScope | null
  shellFocusNonce: number
}

const DEFAULT_RUNTIME: SessionRuntime = Object.freeze({
  filesRequest: null,
  filesRequestNonce: 0,
  changesScope: null,
  shellFocusNonce: 0,
})

const SERVER_SNAPSHOT: WorkbenchDockSnapshot = Object.freeze({
  open: false,
  tab: 'files',
  width: WORKBENCH_DEFAULT_WIDTH,
  ...DEFAULT_RUNTIME,
})

const stateBySession = new Map<string, WorkbenchDockState>()
const runtimeBySession = new Map<string, SessionRuntime>()
const snapshotCache = new Map<string, WorkbenchDockSnapshot>()
const listeners = new Set<() => void>()
const dockOpenListeners = new Set<() => void>()

function emit() {
  snapshotCache.clear()
  for (const listener of listeners) listener()
}

function emitDockOpen() {
  for (const listener of dockOpenListeners) listener()
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/** Subscribe to docked Workbench open events (used by FrameContext for <1600px auto-fold). */
export function subscribeWorkbenchDockOpen(listener: () => void): () => void {
  dockOpenListeners.add(listener)
  return () => {
    dockOpenListeners.delete(listener)
  }
}

/** Notify FrameContext that the docked Workbench became visible (including restored open state). */
export function notifyWorkbenchDockOpen(): void {
  emitDockOpen()
}

function ensureState(sessionKey: string): WorkbenchDockState {
  const key = sessionKey || DEFAULT_SESSION_KEY
  const existing = stateBySession.get(key)
  if (existing) return existing
  const loaded = readSessionDockState(key)
  stateBySession.set(key, loaded)
  return loaded
}

function setState(sessionKey: string, next: WorkbenchDockState): void {
  const key = sessionKey || DEFAULT_SESSION_KEY
  const prev = ensureState(key)
  const normalized: WorkbenchDockState = {
    open: next.open,
    tab: next.tab,
    width: clampDockWidth(next.width),
  }
  // The share ID selects an item once. Returning to Files later should show
  // the list, not reopen a document the owner already closed.
  const runtime = runtimeBySession.get(key)
  if (
    (!normalized.open || normalized.tab !== 'files') &&
    runtime?.filesRequest?.kind === 'shared' &&
    runtime.filesRequest.showId
  ) {
    runtime.filesRequest = { kind: 'shared' }
  }
  stateBySession.set(key, normalized)
  writeSessionDockState(key, normalized)
  emit()
  if (!prev.open && normalized.open) emitDockOpen()
}

function snapshotKey(
  sessionKey: string,
  options?: WorkbenchTabFilterOptions,
): string {
  return `${sessionKey || DEFAULT_SESSION_KEY}|${options?.isCollaborator ? 'c' : 'o'}|${options?.viewChanges ? 'v' : '-'}|${options?.isPhone ? 'p' : 'd'}`
}

export function getWorkbenchDockState(
  sessionKey: string,
  options: WorkbenchTabFilterOptions = {},
): WorkbenchDockSnapshot {
  const key = sessionKey || DEFAULT_SESSION_KEY
  const cacheKey = snapshotKey(key, options)
  const cached = snapshotCache.get(cacheKey)
  if (cached) return cached
  const state = ensureState(key)
  const runtime = runtimeBySession.get(key) ?? DEFAULT_RUNTIME
  const snap: WorkbenchDockSnapshot = {
    open: state.open,
    tab: resolveWorkbenchTab(state.tab, options),
    width: state.width,
    filesRequest: runtime.filesRequest,
    filesRequestNonce: runtime.filesRequestNonce,
    changesScope: runtime.changesScope,
    shellFocusNonce: runtime.shellFocusNonce,
  }
  snapshotCache.set(cacheKey, snap)
  return snap
}

export interface OpenDockedOptions {
  filesRequest?: FilesRequest | null
  changesScope?: WorkbenchChangesScope | null
  focusShell?: boolean
  filter?: WorkbenchTabFilterOptions
}

export function openDockedWorkbench(
  sessionKey: string,
  tab?: WorkbenchTab,
  options: OpenDockedOptions = {},
): void {
  const key = sessionKey || DEFAULT_SESSION_KEY
  const current = ensureState(key)
  const nextTab = resolveWorkbenchTab(tab ?? current.tab, options.filter)
  const runtime = { ...(runtimeBySession.get(key) ?? DEFAULT_RUNTIME) }
  if (options.filesRequest !== undefined) {
    runtime.filesRequest = options.filesRequest
    runtime.filesRequestNonce += 1
  }
  if (options.changesScope !== undefined) {
    runtime.changesScope = options.changesScope
  }
  if (options.focusShell || nextTab === 'shell') {
    runtime.shellFocusNonce += 1
  }
  runtimeBySession.set(key, runtime)
  setState(key, {
    open: true,
    tab: nextTab,
    width: current.width,
  })
}

export function closeDockedWorkbench(sessionKey: string): void {
  const key = sessionKey || DEFAULT_SESSION_KEY
  const current = ensureState(key)
  if (!current.open) return
  setState(key, { ...current, open: false })
}

export function toggleDockedWorkbench(
  sessionKey: string,
  options: OpenDockedOptions & { tab?: WorkbenchTab } = {},
): void {
  const key = sessionKey || DEFAULT_SESSION_KEY
  const current = ensureState(key)
  if (current.open) closeDockedWorkbench(key)
  else openDockedWorkbench(key, options.tab, options)
}

export function setDockedWorkbenchTab(
  sessionKey: string,
  tab: WorkbenchTab,
  filter?: WorkbenchTabFilterOptions,
): void {
  const key = sessionKey || DEFAULT_SESSION_KEY
  const current = ensureState(key)
  const nextTab = resolveWorkbenchTab(tab, filter)
  if (nextTab === 'shell') {
    const runtime = { ...(runtimeBySession.get(key) ?? DEFAULT_RUNTIME) }
    runtime.shellFocusNonce += 1
    runtimeBySession.set(key, runtime)
  }
  setState(key, { ...current, tab: nextTab })
}

export function setDockedWorkbenchWidth(
  sessionKey: string,
  width: number,
  containerWidth?: number,
): void {
  const key = sessionKey || DEFAULT_SESSION_KEY
  const current = ensureState(key)
  const clamped = clampDockWidth(width, containerWidth)
  if (clamped === current.width) return
  setState(key, { ...current, width: clamped })
}

export function focusWorkbenchShell(sessionKey: string): void {
  const key = sessionKey || DEFAULT_SESSION_KEY
  const current = ensureState(key)
  const runtime = { ...(runtimeBySession.get(key) ?? DEFAULT_RUNTIME) }
  runtime.shellFocusNonce += 1
  runtimeBySession.set(key, runtime)
  setState(key, { ...current, open: true, tab: 'shell' })
}

/** Reactive hook reading the docked Workbench state for `sessionKey`. */
export function useWorkbenchDock(
  sessionKey: string,
  options: WorkbenchTabFilterOptions = {},
): WorkbenchDockSnapshot {
  return useSyncExternalStore(
    subscribe,
    () => getWorkbenchDockState(sessionKey, options),
    () => SERVER_SNAPSHOT,
  )
}

/** Ask the active session view to open/focus the floating output find bar. */
export function requestOutputFind(): void {
  if (typeof window === 'undefined') return
  window.dispatchEvent(new CustomEvent(OUTPUT_FIND_EVENT))
}

/** Listen for output find bar open requests (Alt+F or menu action). */
export function useOutputFindRequests(onRequest: () => void): void {
  const handler = useRef(onRequest)
  handler.current = onRequest
  useEffect(() => {
    const listen = () => handler.current()
    window.addEventListener(OUTPUT_FIND_EVENT, listen)
    return () => window.removeEventListener(OUTPUT_FIND_EVENT, listen)
  }, [])
}

/** Reset in-memory dock cache between unit tests. */
export function resetWorkbenchDockForTest(): void {
  stateBySession.clear()
  runtimeBySession.clear()
  snapshotCache.clear()
  emit()
}
