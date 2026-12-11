// @vitest-environment node

import { beforeEach, describe, expect, it } from 'vitest'
import {
  isSessionPinned,
  PINNED_STORAGE_KEY,
  pinnedSnapshot,
  resetPinnedSessionsForTest,
  setPinnedSession,
  togglePinnedSession,
} from './pinned-sessions'

function installMemoryStorage() {
  const store = new Map<string, string>()
  const storage = {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => {
      store.set(key, value)
    },
    removeItem: (key: string) => {
      store.delete(key)
    },
    clear: () => {
      store.clear()
    },
    get length() {
      return store.size
    },
    key: (index: number) => [...store.keys()][index] ?? null,
  }
  Object.defineProperty(globalThis, 'localStorage', {
    value: storage,
    configurable: true,
    writable: true,
  })
  return storage
}

describe('pinned-sessions', () => {
  beforeEach(() => {
    installMemoryStorage()
    resetPinnedSessionsForTest()
  })

  it('persists pinned session ids in localStorage and toggles cleanly', () => {
    expect(isSessionPinned('s1')).toBe(false)
    expect(togglePinnedSession('s1')).toBe(true)
    expect(isSessionPinned('s1')).toBe(true)
    expect(
      JSON.parse(localStorage.getItem(PINNED_STORAGE_KEY) ?? '[]'),
    ).toEqual(['s1'])

    // Reload from storage without in-memory cache.
    resetPinnedSessionsForTest()
    expect(isSessionPinned('s1')).toBe(true)

    expect(togglePinnedSession('s1')).toBe(false)
    expect(isSessionPinned('s1')).toBe(false)
    expect(localStorage.getItem(PINNED_STORAGE_KEY)).toBeNull()
  })

  it('ignores corrupted storage and deduplicates ids', () => {
    localStorage.setItem(PINNED_STORAGE_KEY, '{not-json')
    resetPinnedSessionsForTest()
    expect(pinnedSnapshot()).toEqual([])

    localStorage.setItem(
      PINNED_STORAGE_KEY,
      JSON.stringify(['s1', '', 42, 's1', 's2']),
    )
    resetPinnedSessionsForTest()
    expect(pinnedSnapshot()).toEqual(['s1', 's2'])

    setPinnedSession('s2', true)
    expect(pinnedSnapshot()).toEqual(['s1', 's2'])
    setPinnedSession('s2', false)
    expect(pinnedSnapshot()).toEqual(['s1'])
  })
})
