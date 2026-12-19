import { act, renderHook } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { markSeen } from '../attention'
import type { PaneSlot } from '../utils/slot'
import { useSessionAttention } from './use-session-attention'
import type { TerminalSession } from './use-terminal-sessions'

// Sessions started from the web are detached; only the list that includes
// them knows about them.
const detachedSession = {
  id: 'session-a',
  pane_id: 'pane-a',
  activity: 'blocked',
  activity_at: Date.now(),
} as unknown as TerminalSession
// A turn that finished, then was opened on another device (the server's seen_at).
const openedElsewhere = {
  id: 'session-b',
  pane_id: 'pane-b',
  activity: 'idle',
  activity_previous: 'working',
  activity_at: Date.now() - 60_000,
  seen_at: Date.now() - 30_000,
} as unknown as TerminalSession

const viewer = vi.hoisted(() => ({
  email: null as string | null,
  multiUser: false,
}))
vi.mock('./use-auth-session', () => ({ useAuthSession: () => viewer }))

vi.mock('./use-terminal-sessions', () => ({
  useTerminalSessions: (options?: { includeDetached?: boolean }) => ({
    sessions: options?.includeDetached
      ? [detachedSession, openedElsewhere]
      : [],
  }),
}))

describe('useSessionAttention', () => {
  it('knows the state of sessions started from the web', () => {
    const { result } = renderHook(() => useSessionAttention())
    const slot = {
      type: 'project',
      paneId: 'pane-a',
      activeSessionId: 'session-a',
    } as unknown as PaneSlot

    expect(result.current.forSlot(slot)?.group).toBe('needs-you')
    expect(result.current.needsYouCount).toBe(1)
  })
  it('counts a session opened on another device as opened', () => {
    const { result } = renderHook(() => useSessionAttention())
    const slot = {
      type: 'project',
      paneId: 'pane-b',
      activeSessionId: 'session-b',
    } as unknown as PaneSlot
    expect(result.current.forSlot(slot)?.group).toBe('idle')
  })
})

it('counts only personal waits and keeps seen marks scoped to the viewer', () => {
  viewer.multiUser = true
  viewer.email = 'first@example.test'
  detachedSession.needs_you_inbox = 'team'
  const { result, rerender, unmount } = renderHook(() => useSessionAttention())
  try {
    expect(result.current.waitingNoAsk).toBe(0)
    detachedSession.needs_you_inbox = 'personal'
    rerender()
    expect(result.current.waitingNoAsk).toBe(1)
    act(() => markSeen([detachedSession.id], Date.now(), viewer.email))
    expect(result.current.waitingNoAsk).toBe(0)
    viewer.email = 'second@example.test'
    rerender()
    expect(result.current.waitingNoAsk).toBe(1)
  } finally {
    unmount()
    viewer.multiUser = false
    viewer.email = null
    delete detachedSession.needs_you_inbox
  }
})
