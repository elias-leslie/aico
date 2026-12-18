'use client'

import { useEffect, useSyncExternalStore } from 'react'
import type { TerminalSession } from '../hooks/use-terminal-sessions'

export type SessionInput =
  | NonNullable<TerminalSession['input_access']>
  | 'checking'
  | 'offline'
  | 'ended'
  | 'unavailable'

// Join is local to the open view in this tab. Never persist it or infer it
// from a session list refreshed by a different connection.
let shown: { id: string; generation?: string; input: SessionInput } | null =
  null
const listeners = new Set<() => void>()

function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function useReportSessionInput(
  id: string | null,
  generation: string | undefined,
  input: SessionInput,
) {
  useEffect(() => {
    if (!id) return
    const current = { id, generation, input }
    shown = current
    for (const notify of listeners) notify()
    return () => {
      if (shown !== current) return
      shown = null
      for (const notify of listeners) notify()
    }
  }, [id, generation, input])
}

export function useShownSessionInput(id: string | null, generation?: string) {
  return useSyncExternalStore(
    subscribe,
    () =>
      shown && shown.id === id && shown.generation === generation
        ? shown.input
        : null,
    () => null,
  )
}
