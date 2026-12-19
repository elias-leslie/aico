'use client'

import { useEffect, useMemo, useSyncExternalStore } from 'react'
import {
  type Attention,
  attentionOf,
  markSeen,
  mostUrgent,
  seenAtOf,
  seenSnapshot,
  shareSeen,
  subscribeSeen,
} from '../attention'
import { type AskCounts, NO_ASKS } from '../frame/triage'
import type { PaneSlot, TerminalSlot } from '../utils/slot'
import { getSlotSessionId, isPaneSlot } from '../utils/slot'
import { useAuthSession } from './use-auth-session'
import { useClock } from './use-clock'
import {
  type TerminalSession,
  useTerminalSessions,
} from './use-terminal-sessions'
import { isAutomatedBrowser } from './use-websocket-connection'

const EMPTY_SEEN: Record<string, number> = {}
const AGE_TICK_MS = 30_000
const EMPTY_SLOT_SESSIONS: readonly TerminalSession[] = []

/** Sessions that belong to a slot: every session of its pane, else its own. */
function slotSessionsFromIndex(
  slot: TerminalSlot | PaneSlot,
  byPane: ReadonlyMap<string, TerminalSession[]>,
  bySessionId: ReadonlyMap<string, TerminalSession>,
): readonly TerminalSession[] {
  if (isPaneSlot(slot)) {
    const inPane = byPane.get(slot.paneId)
    if (inPane?.length) return inPane
  }
  const id = getSlotSessionId(slot)
  if (!id) return EMPTY_SLOT_SESSIONS
  const match = bySessionId.get(id)
  return match ? [match] : EMPTY_SLOT_SESSIONS
}

export interface SessionAttention {
  /** A slot's most urgent session state, or null when unknown. */
  forSlot(slot: TerminalSlot | PaneSlot): Attention | null
  /** The open questions on a slot's sessions, split by whether they stop it. */
  asksFor(slot: TerminalSlot | PaneSlot): AskCounts
  needsYouCount: number
  /** Sessions waiting on the owner with no open question of their own: the
   * ones Needs you lists as sessions (a question is listed as itself). */
  waitingNoAsk: number
  waitingSessions?: TerminalSession[]
}

const NO_SESSIONS: TerminalSession[] = []

export function useSessionAttention(): SessionAttention {
  const sessions =
    useTerminalSessions({ includeDetached: true }).sessions ?? NO_SESSIONS
  const seen = useSyncExternalStore(
    subscribeSeen,
    seenSnapshot,
    () => EMPTY_SEEN,
  )
  const { email, multiUser } = useAuthSession()
  const account = multiUser ? email : null
  const now = useClock(AGE_TICK_MS)
  return useMemo(() => {
    const byId = new Map<string, Attention>()
    const bySessionId = new Map<string, TerminalSession>()
    const byPane = new Map<string, TerminalSession[]>()
    let needsYouCount = 0
    const waitingSessions: TerminalSession[] = []
    for (const s of sessions) {
      const item = attentionOf(s, seenAtOf(s, seen, account), now)
      const personal = !s.needs_you_inbox || s.needs_you_inbox === 'personal'
      byId.set(
        s.id,
        !personal && item.group === 'needs-you'
          ? { ...item, group: 'idle' }
          : item,
      )
      bySessionId.set(s.id, s)
      if (s.pane_id) {
        const list = byPane.get(s.pane_id)
        if (list) list.push(s)
        else byPane.set(s.pane_id, [s])
      }
      if (personal && item.group === 'needs-you') {
        needsYouCount++
        if (!s.asks?.length) waitingSessions.push(s)
      }
    }
    return {
      forSlot: (slot) =>
        mostUrgent(
          slotSessionsFromIndex(slot, byPane, bySessionId).flatMap((s) => {
            const item = byId.get(s.id)
            return item ? [item] : []
          }),
        ),
      asksFor: (slot) => {
        const counts = { ...NO_ASKS }
        for (const session of slotSessionsFromIndex(slot, byPane, bySessionId))
          for (const ask of session.asks ?? [])
            if (ask.blocking) counts.blocking++
            else counts.other++
        return counts
      },
      needsYouCount,
      waitingNoAsk: waitingSessions.length,
      waitingSessions,
    }
  }, [sessions, seen, now, account])
}

/**
 * While the page is visible, the owner sees the active session's pane: keep
 * it marked seen (opening a session clears its needs-you or finished state).
 */
export function useMarkActiveSeen(activeSessionId: string | null): void {
  const sessions =
    useTerminalSessions({ includeDetached: true }).sessions ?? NO_SESSIONS
  const { email, multiUser } = useAuthSession()
  const account = multiUser ? email : null
  const active = sessions.find((s) => s.id === activeSessionId)
  const paneSessions = useMemo(
    () =>
      active
        ? sessions.filter(
            (s) =>
              (!s.needs_you_inbox || s.needs_you_inbox === 'personal') &&
              (s.id === active.id ||
                (active.pane_id && s.pane_id === active.pane_id)),
          )
        : [],
    [sessions, active],
  )
  const ids = paneSessions.map((s) => s.id).join(',')
  const stamps = paneSessions.map((s) => s.activity_at ?? 0).join(',')
  // biome-ignore lint/correctness/useExhaustiveDependencies: stamps re-marks the open session when its state changes on screen
  useEffect(() => {
    if (!ids) return
    const mark = () => {
      if (document.visibilityState !== 'visible') return
      markSeen(ids.split(','), Date.now(), account)
      // An agent's browser looking at a session is not the owner seeing it:
      // other devices and Tether's waiting notice only hear a real view.
      if (!isAutomatedBrowser(navigator)) shareSeen(ids.split(','))
    }
    mark()
    document.addEventListener('visibilitychange', mark)
    return () => document.removeEventListener('visibilitychange', mark)
  }, [ids, stamps, account])
}

/** The tab/app title says when anything waits on the owner: `Aico · 1 needs
 * you`, else `Aico`. */
function attentionTitle(base: string, count: number): string {
  const plain = base.replace(/ · \d+ needs? you$/, '')
  return count > 0
    ? `${plain} · ${count} need${count === 1 ? 's' : ''} you`
    : plain
}

export function useAttentionTitle(count: number): void {
  useEffect(() => {
    const apply = () => {
      const title = attentionTitle(document.title, count)
      if (document.title !== title) document.title = title
    }
    apply()
    // Next re-renders its metadata <title> and drops the suffix: re-apply it.
    const observer = new MutationObserver(apply)
    observer.observe(document.head, {
      subtree: true,
      childList: true,
      characterData: true,
    })
    return () => observer.disconnect()
  }, [count])
}
