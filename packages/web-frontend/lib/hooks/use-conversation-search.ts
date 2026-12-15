'use client'

import { CONVERSATION_LIMIT } from '@aico/shared/conversation-search'
import { useEffect, useState } from 'react'
import { apiFetch } from '../api-fetch'
import type { HistorySearchPage, HistorySearchResult } from '../history'

export interface ConversationScope {
  session: string
  tool: string
}

interface Result {
  key: string
  page?: HistorySearchPage
  status?: string
}

/** The caller passes null while closed or without owner access. An empty scope
 * is global; a pane always supplies both identifiers. */
export function useConversationSearch(
  text: string | null,
  scope?: ConversationScope,
  skip = 0,
) {
  const query = text?.trim().replace(/\s+/g, ' ') ?? ''
  const scoped = !!scope
  const params = new URLSearchParams({ q: query })
  if (scope) {
    params.set('session', scope.session)
    params.set('tool', scope.tool)
    if (skip) params.set('skip', String(skip))
  }
  const key = query.length >= 2 && query.length <= 200 ? params.toString() : ''
  const [result, setResult] = useState<Result>()
  useEffect(() => {
    setResult(undefined)
    if (!key) return
    const controller = new AbortController()
    const { signal } = controller
    const timer = setTimeout(async () => {
      const seen = new Set<string>()
      const rows = new Map<string, HistorySearchResult>()
      const needle = query.toLowerCase()
      const exact = (item: HistorySearchResult) =>
        Number(item.hits.some((hit) => hit.match?.toLowerCase() === needle))
      let cursor = ''
      try {
        do {
          seen.add(cursor)
          const suffix = cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''
          const page = await apiFetch<HistorySearchPage>(
            `/api/history/search/messages?${key}${suffix}`,
            { signal },
          )
          if (signal.aborted) return
          for (const item of page.items) {
            const old = rows.get(item.session.id)
            // The read budget can split a single transcript between responses.
            rows.set(
              item.session.id,
              old
                ? {
                    ...item,
                    matches: old.matches + item.matches,
                    hits: [...old.hits, ...item.hits],
                  }
                : item,
            )
          }
          const items = [...rows.values()]
          if (!scoped)
            items.sort(
              (a, b) =>
                exact(b) - exact(a) ||
                (b.session.endedAt ?? b.session.startedAt ?? 0) -
                  (a.session.endedAt ?? a.session.startedAt ?? 0),
            )
          const full =
            !scoped &&
            items.length >= CONVERSATION_LIMIT &&
            exact(items[CONVERSATION_LIMIT - 1])
          cursor =
            page.stop === 'budget' && page.next && !seen.has(page.next) && !full
              ? page.next
              : ''
          setResult({
            key,
            page: {
              ...page,
              items: scoped ? items : items.slice(0, CONVERSATION_LIMIT),
            },
            status: cursor
              ? 'Searching older messages…'
              : page.stop === 'budget' && !full
                ? 'Some older messages weren’t searched.'
                : page.more || (!scoped && items.length > CONVERSATION_LIMIT)
                  ? 'Showing the closest conversations.'
                  : undefined,
          })
        } while (cursor)
      } catch {
        if (!signal.aborted)
          setResult((previous) => ({
            key,
            page: previous?.key === key ? previous.page : undefined,
            status: rows.size
              ? 'Some older messages weren’t searched.'
              : 'Couldn’t search messages.',
          }))
      }
    }, 300)
    return () => {
      clearTimeout(timer)
      controller.abort()
    }
  }, [key, query, scoped])
  if (!key)
    return {
      status:
        query.length > 200
          ? 'Use up to 200 characters to search messages.'
          : undefined,
      page: undefined,
    }
  return result?.key === key
    ? result
    : { status: 'Searching messages…', page: undefined }
}
