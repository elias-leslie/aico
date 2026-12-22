'use client'

import { isLocalAddress } from '@aico/shared/project-environment'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { useEffect, useState } from 'react'
import { retryServerReach, watchServerReach } from '@/lib/frame/server-reach'
import { watchShownProject } from '@/lib/frame/shown-project'
import { watchOffline } from '@/lib/offline'
import { handleAppLaunches } from './launch'

export function Providers({ children }: { children: React.ReactNode }) {
  const [queryClient] = useState(() => {
    // Losing internet access leaves a local server or forwarded Lima guest reachable.
    const networkMode =
      typeof location !== 'undefined' && isLocalAddress(new URL(location.href))
        ? 'always'
        : 'online'
    return new QueryClient({
      defaultOptions: {
        queries: {
          networkMode,
          staleTime: 30000,
          refetchOnWindowFocus: false,
        },
        mutations: { networkMode },
      },
    })
  })

  // The offline strip's "Can't reach Aico since ..." follows the app's own polls.
  useEffect(() => watchServerReach(queryClient), [queryClient])
  // Notes and Capture open on the project of the session on screen.
  useEffect(() => watchShownProject(queryClient), [queryClient])
  useEffect(() => {
    // Chrome can send visibility, focus and launch for one return. Share
    // the read until it finishes, but a new return can replace a stalled one.
    let waking: Promise<void> | undefined
    const leave = () => {
      waking = undefined
    }
    const resume = () => {
      if (waking) return
      const read = retryServerReach(queryClient, 'wake')
      waking = read
      void read.finally(() => {
        if (waking === read) leave()
      })
    }
    const visibility = () =>
      document.visibilityState === 'visible' ? resume() : leave()
    handleAppLaunches(window, resume)
    document.addEventListener('visibilitychange', visibility)
    window.addEventListener('focus', resume)
    window.addEventListener('blur', leave)
    return () => {
      document.removeEventListener('visibilitychange', visibility)
      window.removeEventListener('focus', resume)
      window.removeEventListener('blur', leave)
    }
  }, [queryClient])

  // The service worker makes the phone app installable. Registered from here,
  // not an inline script, so the page's CSP allows only hashed inline scripts.
  useEffect(() => {
    if (!('serviceWorker' in navigator)) return
    navigator.serviceWorker.register('/sw.js').catch(() => {})
    return watchOffline()
  }, [])

  return (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  )
}
