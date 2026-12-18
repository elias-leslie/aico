import { useEffect, useRef } from 'react'
import { isAutomatedBrowser } from './use-websocket-connection'

// No heartbeat: a page left open or scrolling itself cannot keep the clock running.
export function useWorkActivity(
  enabled: boolean,
  signal: () => void,
  ref?: { current: HTMLDivElement | null },
) {
  const callback = useRef(signal)
  useEffect(() => {
    callback.current = signal
  }, [signal])
  const local = useRef<HTMLDivElement>(null)
  const element = ref ?? local
  useEffect(() => {
    const target = element.current
    if (!enabled || !target || isAutomatedBrowser(navigator)) return
    let next = 0
    const mark = (e: Event) => {
      if (
        !e.isTrusted ||
        document.hidden ||
        !document.hasFocus() ||
        Date.now() < next ||
        // Capture runs before the click changes to the non-work tab.
        ((e.type === 'pointerdown' || e.type === 'keydown') &&
          e.target instanceof Element &&
          e.target.closest('[data-skip-work-activity]'))
      )
        return
      next = Date.now() + 30_000
      callback.current()
    }
    const types = ['pointerdown', 'wheel', 'touchmove', 'keydown']
    for (const type of types)
      target.addEventListener(type, mark, { passive: true, capture: true })
    return () => {
      for (const type of types) target.removeEventListener(type, mark, true)
    }
  }, [enabled, element])
  return element
}
