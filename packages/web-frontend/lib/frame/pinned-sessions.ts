'use client'

import { useSyncExternalStore } from 'react'

/** Pinned session ids kept on this device so pinned rows float to the top of their project. */
export const PINNED_STORAGE_KEY = 'aico-pinned-sessions'

const EMPTY_IDS: readonly string[] = []
const listeners = new Set<() => void>()

let cachedRaw: string | null | undefined
let cachedIds: readonly string[] = EMPTY_IDS
let cachedSet: ReadonlySet<string> = new Set()

function parseIds(raw: string | null): readonly string[] {
  if (!raw) return EMPTY_IDS
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return EMPTY_IDS
    const seen = new Set<string>()
    const out: string[] = []
    for (const item of parsed) {
      if (typeof item === 'string' && item.length > 0 && !seen.has(item)) {
        seen.add(item)
        out.push(item)
      }
    }
    return out.length ? out : EMPTY_IDS
  } catch {
    return EMPTY_IDS
  }
}

function readRaw(): string | null {
  try {
    return typeof localStorage === 'undefined'
      ? null
      : localStorage.getItem(PINNED_STORAGE_KEY)
  } catch {
    return null
  }
}

function refreshCache(): readonly string[] {
  const raw = readRaw()
  if (raw === cachedRaw) return cachedIds
  cachedRaw = raw
  cachedIds = parseIds(raw)
  cachedSet = new Set(cachedIds)
  return cachedIds
}

function writeIds(ids: readonly string[]): void {
  const raw = JSON.stringify(ids)
  cachedRaw = raw
  cachedIds = ids.length ? ids : EMPTY_IDS
  cachedSet = new Set(cachedIds)
  try {
    if (typeof localStorage !== 'undefined') {
      if (ids.length) localStorage.setItem(PINNED_STORAGE_KEY, raw)
      else localStorage.removeItem(PINNED_STORAGE_KEY)
    }
  } catch {
    // Blocked storage still updates in-memory state for this tab.
  }
  for (const listener of listeners) listener()
}

export function pinnedSnapshot(): readonly string[] {
  return refreshCache()
}

function pinnedSetSnapshot(): ReadonlySet<string> {
  refreshCache()
  return cachedSet
}

export function isSessionPinned(id: string): boolean {
  return pinnedSetSnapshot().has(id)
}

export function togglePinnedSession(id: string): boolean {
  if (!id) return false
  const current = refreshCache()
  if (current.includes(id)) {
    writeIds(current.filter((item) => item !== id))
    return false
  }
  writeIds([...current, id])
  return true
}

export function setPinnedSession(id: string, pinned: boolean): void {
  if (!id) return
  const current = refreshCache()
  const has = current.includes(id)
  if (pinned === has) return
  writeIds(pinned ? [...current, id] : current.filter((item) => item !== id))
}

function subscribePinnedSessions(listener: () => void): () => void {
  listeners.add(listener)
  const onStorage = (event: StorageEvent) => {
    if (event.key === null || event.key === PINNED_STORAGE_KEY) {
      cachedRaw = undefined
      listener()
    }
  }
  if (typeof window !== 'undefined')
    window.addEventListener('storage', onStorage)
  return () => {
    listeners.delete(listener)
    if (typeof window !== 'undefined')
      window.removeEventListener('storage', onStorage)
  }
}

/** Reset module cache in tests after clearing localStorage. */
export function resetPinnedSessionsForTest(): void {
  cachedRaw = undefined
  cachedIds = EMPTY_IDS
  cachedSet = new Set()
}

export function usePinnedSessions(): {
  pinned: ReadonlySet<string>
  isPinned: (id: string) => boolean
  toggle: (id: string) => boolean
} {
  useSyncExternalStore(subscribePinnedSessions, pinnedSnapshot, () => EMPTY_IDS)
  const pinned = pinnedSetSnapshot()
  return {
    pinned,
    isPinned: (id: string) => pinned.has(id),
    toggle: togglePinnedSession,
  }
}
