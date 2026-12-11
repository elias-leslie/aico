'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import {
  fetchPreviews,
  type PreviewItem,
  type PreviewsQuery,
} from '@/lib/api/previews'

const DEFAULT_POLL_MS = 15_000

export interface UsePreviewsOptions extends PreviewsQuery {
  enabled?: boolean
  pollMs?: number
}

export interface UsePreviewsResult {
  items: PreviewItem[]
  agentBrowserUrl: string | null
  loaded: boolean
  isLoading: boolean
  isError: boolean
  isStale: boolean
  error: string | null
  updatedAt: number
  refetch: () => void
}

/**
 * Live previews from `GET /api/previews`, polled while the page is visible.
 * Uses plain fetch + state (no React Query dependency) so header pills and
 * Workbench tabs stay lightweight everywhere.
 */
export function usePreviews(
  options: UsePreviewsOptions = {},
): UsePreviewsResult {
  const {
    project = null,
    host = null,
    owner = null,
    enabled = true,
    pollMs = DEFAULT_POLL_MS,
  } = options

  const [items, setItems] = useState<PreviewItem[]>([])
  const [agentBrowserUrl, setAgentBrowserUrl] = useState<string | null>(null)
  const [loaded, setLoaded] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [updatedAt, setUpdatedAt] = useState(0)
  const [nonce, setNonce] = useState(0)
  const loadedRef = useRef(false)
  const scopeKey = `${project ?? ''}|${host ?? ''}|${owner ?? ''}`
  const prevScopeRef = useRef(scopeKey)

  const refetch = useCallback(() => {
    setNonce((value) => value + 1)
  }, [])

  // biome-ignore lint/correctness/useExhaustiveDependencies: nonce triggers manual refetch
  useEffect(() => {
    if (prevScopeRef.current !== scopeKey) {
      prevScopeRef.current = scopeKey
      loadedRef.current = false
      setItems([])
      setLoaded(false)
      setError(null)
    }

    if (!enabled || typeof globalThis.fetch !== 'function') {
      return
    }

    let alive = true
    let controller: AbortController | null = null

    const load = async () => {
      controller?.abort()
      controller = new AbortController()
      try {
        const response = await fetchPreviews(
          {
            project: project || undefined,
            host: host || undefined,
            owner: owner || undefined,
          },
          controller.signal,
        )
        if (!alive) return
        loadedRef.current = true
        setItems(response.items)
        setAgentBrowserUrl(response.agentBrowserUrl ?? null)
        setLoaded(true)
        setError(null)
        setUpdatedAt(Date.now())
      } catch (cause) {
        if (!alive || (cause instanceof Error && cause.name === 'AbortError')) {
          return
        }
        setError(
          cause instanceof Error ? cause.message : 'Previews could not load',
        )
      }
    }

    void load()

    const onFocus = () => {
      if (document.visibilityState === 'visible') void load()
    }
    window.addEventListener('focus', onFocus)
    const timer =
      pollMs > 0
        ? window.setInterval(() => {
            if (document.visibilityState === 'visible') void load()
          }, pollMs)
        : null

    return () => {
      alive = false
      controller?.abort()
      window.removeEventListener('focus', onFocus)
      if (timer !== null) window.clearInterval(timer)
    }
  }, [enabled, host, nonce, owner, pollMs, project, scopeKey])

  return {
    items,
    agentBrowserUrl,
    loaded,
    isLoading: enabled && !loaded && !error,
    isError: enabled && !loaded && Boolean(error),
    isStale: enabled && loaded && Boolean(error),
    error,
    updatedAt,
    refetch,
  }
}
