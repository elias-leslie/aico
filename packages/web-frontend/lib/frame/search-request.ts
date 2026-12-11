'use client'

import { useEffect, useRef } from 'react'

const EVENT = 'aico:global-search'

type KeyLike = Pick<
  KeyboardEvent,
  'altKey' | 'ctrlKey' | 'metaKey' | 'shiftKey' | 'code' | 'key'
>

/** Alt+K focuses or opens global search. Never matches Ctrl+K (which belongs to the session PTY). */
export function isGlobalSearchKey(event: KeyLike): boolean {
  if (!event.altKey || event.ctrlKey || event.metaKey || event.shiftKey)
    return false
  return event.code === 'KeyK' || event.key.toLowerCase() === 'k'
}

/** Ask the sidebar (Panel, Rail popover, or phone sheet) to focus/open global search. */
export function requestGlobalSearch(): void {
  if (typeof window === 'undefined') return
  window.dispatchEvent(new CustomEvent(EVENT))
}

/** Listen for global search focus requests. */
export function useGlobalSearchRequests(onRequest: () => void): void {
  const handler = useRef(onRequest)
  handler.current = onRequest
  useEffect(() => {
    const listen = () => handler.current()
    window.addEventListener(EVENT, listen)
    return () => window.removeEventListener(EVENT, listen)
  }, [])
}
