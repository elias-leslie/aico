'use client'

import { useEffect, useRef } from 'react'

const EVENT = 'aico:new-session'

/** Ask for the New session dialog with a project already picked ("New session here"). */
export function requestNewSession(projectId: string, target = window): void {
  target.dispatchEvent(new CustomEvent(EVENT, { detail: { projectId } }))
}

/** Select the machine and Shell in the normal picker. Only Start creates a session. */
export function requestShell(host: string): void {
  window.dispatchEvent(new CustomEvent(EVENT, { detail: { shellHost: host } }))
}

/** Hear those requests; the session side opens its dialog on the project. */
export function useNewSessionRequests(
  onRequest: (projectId: string | null, shellHost?: string) => void,
): void {
  const handler = useRef(onRequest)
  handler.current = onRequest
  useEffect(() => {
    const listen = (event: Event) => {
      const detail = (
        event as CustomEvent<{ projectId?: string; shellHost?: string }>
      ).detail
      if (detail?.projectId) handler.current(detail.projectId)
      else if (detail?.shellHost) handler.current(null, detail.shellHost)
    }
    window.addEventListener(EVENT, listen)
    return () => window.removeEventListener(EVENT, listen)
  }, [])
}
