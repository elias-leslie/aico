'use client'

import { MESSAGE_PAGE_SIZE } from '@aico/shared/conversation-search'
import { clsx } from 'clsx'
import { ChevronDown, ChevronUp, Search, X } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { Marked } from '@/components/history/Marked'
import type {
  TerminalSearchOptions,
  TerminalSearchResult,
} from '@/components/terminal.types'
import { clock, messageHref } from '@/lib/history'
import {
  type ConversationScope,
  useConversationSearch,
} from '@/lib/hooks/use-conversation-search'

export interface OutputFindBarProps {
  conversation?: ConversationScope
  onMessage?: (href: string) => void
  isOpen: boolean
  onClose: () => void
  onSearch: (
    query: string,
    options?: TerminalSearchOptions,
  ) => TerminalSearchResult
  onClearSearch: () => void
  isMobile?: boolean
  /** Incremented when Alt+F is pressed while already open to refocus the field. */
  focusNonce?: number
}

const EMPTY_RESULT: TerminalSearchResult = {
  query: '',
  totalMatches: 0,
  activeIndex: -1,
  found: false,
}

/**
 * Floating top-right output find bar opened via Alt+F (never Ctrl+F, which
 * belongs to the session) or `⋯ -> Find in output`. Works identically on
 * desktop and phone with 44px phone touch targets.
 */
export function OutputFindBar({
  conversation,
  onMessage,
  isOpen,
  onClose,
  onSearch,
  onClearSearch,
  isMobile = false,
  focusNonce = 0,
}: OutputFindBarProps) {
  const [skip, setSkip] = useState(0)
  const [query, setQuery] = useState('')
  const [result, setResult] = useState<TerminalSearchResult>(EMPTY_RESULT)
  const inputRef = useRef<HTMLInputElement>(null)

  // biome-ignore lint/correctness/useExhaustiveDependencies: focusNonce intentionally re-focuses when already open
  useEffect(() => {
    if (!isOpen) return
    const frame = window.requestAnimationFrame(() => {
      inputRef.current?.focus()
      inputRef.current?.select()
    })
    return () => window.cancelAnimationFrame(frame)
  }, [isOpen, focusNonce])

  const messages = useConversationSearch(
    isOpen && conversation ? query : null,
    conversation,
    skip,
  )
  const chat = conversation?.tool === 'aico-agent'
  const hits =
    messages.page?.items.flatMap(({ session, hits }) =>
      hits.map((hit) => ({
        ...hit,
        href: messageHref(session.id, hit, query),
      })),
    ) ?? []
  const total =
    messages.page?.items.reduce((sum, item) => sum + item.matches, 0) ?? 0
  const range =
    hits.length > 1 ? `${skip + 1}–${skip + hits.length}` : String(skip + 1)
  if (!isOpen) return null

  const closeFind = () => {
    setSkip(0)
    setQuery('')
    setResult(EMPTY_RESULT)
    onClearSearch()
    onClose()
  }

  const jump = (href: string) => {
    closeFind()
    onMessage?.(href)
  }

  const runSearch = (nextQuery: string, options?: TerminalSearchOptions) => {
    if (!nextQuery.trim()) {
      setResult(EMPTY_RESULT)
      onClearSearch()
      return
    }
    setResult(onSearch(nextQuery, options))
  }

  const navigate = (direction: TerminalSearchOptions['direction']) => {
    if (!result.found && hits.length) {
      jump(hits[direction === 'previous' ? hits.length - 1 : 0].href)
    } else runSearch(query, { direction, reset: false })
  }

  const navButton = isMobile
    ? 'lantern-icon-btn disabled:cursor-not-allowed disabled:opacity-40'
    : 'lantern-icon-btn h-7! w-7! disabled:cursor-not-allowed disabled:opacity-40'

  return (
    <div
      role="search"
      aria-label={chat ? 'Find in chat' : 'Find in output'}
      data-testid="output-find-bar"
      className={clsx(
        'lantern-sheet lantern-enter absolute top-2 z-20 rounded-xl p-1',
        isMobile ? 'inset-x-2' : 'right-2 w-[min(340px,calc(100%-16px))]',
      )}
      style={{
        border:
          query.trim() && !result.found && !hits.length && !messages.status
            ? '1px solid var(--ember)'
            : '1px solid var(--frame-edge)',
      }}
    >
      <div
        className={clsx(
          'flex items-center gap-1 pl-2',
          isMobile ? 'min-h-11' : 'h-8',
        )}
      >
        <Search
          className="h-4 w-4 flex-none"
          strokeWidth={1.7}
          style={{ color: 'var(--mist)' }}
          aria-hidden="true"
        />
        <input
          ref={inputRef}
          type="text"
          data-testid="output-find-input"
          aria-label={chat ? 'Find in chat' : 'Find in output'}
          value={query}
          onChange={(event) => {
            const nextQuery = event.target.value
            setSkip(0)
            setQuery(nextQuery)
            runSearch(nextQuery, { direction: 'next', reset: true })
          }}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing) return
            if (event.key === 'Enter') {
              event.preventDefault()
              navigate(event.shiftKey ? 'previous' : 'next')
            } else if (event.key === 'Escape') {
              event.preventDefault()
              closeFind()
            }
            event.stopPropagation()
          }}
          placeholder={
            chat
              ? 'Find in chat'
              : conversation
                ? 'Find in output and messages'
                : 'Find in output'
          }
          className="min-w-0 flex-1 bg-transparent text-[13px] outline-none"
          style={{ color: 'var(--bone)' }}
          spellCheck={false}
          autoComplete="off"
        />
        {!chat && query.trim() && (
          <span
            data-testid="output-find-count"
            className="px-1 text-[11px]"
            style={{
              color: result.found ? 'var(--lantern)' : 'var(--mist)',
              fontFamily: 'var(--font-mono)',
            }}
          >
            {result.found
              ? `${result.activeIndex + 1}/${result.totalMatches}`
              : conversation
                ? '0 in output'
                : '0'}
          </span>
        )}
        {!chat && (
          <>
            <button
              type="button"
              onClick={() => navigate('previous')}
              className={navButton}
              title="Previous match"
              aria-label="Previous match"
              disabled={!query.trim() || (!result.found && hits.length === 0)}
            >
              <ChevronUp className="h-4 w-4" strokeWidth={1.7} />
            </button>
            <button
              type="button"
              onClick={() => navigate('next')}
              className={navButton}
              title="Next match"
              aria-label="Next match"
              disabled={!query.trim() || (!result.found && hits.length === 0)}
            >
              <ChevronDown className="h-4 w-4" strokeWidth={1.7} />
            </button>
          </>
        )}
        <button
          type="button"
          onClick={closeFind}
          className={navButton}
          title="Close find"
          aria-label="Close find"
        >
          <X className="h-4 w-4" strokeWidth={1.7} />
        </button>
      </div>
      {conversation && query.trim() && (
        <section
          aria-label="Messages in this session"
          className="max-h-[min(40dvh,320px)] overflow-auto overscroll-contain p-1 text-xs [&_mark]:bg-(--lantern) [&_mark]:text-(--ink)"
        >
          <p
            role="status"
            className="px-2 py-1"
            style={{ color: 'var(--mist)' }}
          >
            {messages.status ??
              (query.trim().length < 2
                ? 'Type one more character to search messages.'
                : total
                  ? `${hits.length && hits.length < total ? `${range} of ` : ''}${total} matching ${total === 1 ? 'message' : 'messages'}`
                  : 'No matching messages.')}
          </p>
          {hits.map((hit) => (
            <button
              key={hit.href}
              type="button"
              className="block min-h-11 w-full rounded px-2 py-1.5 text-left wrap-anywhere hover:bg-(--paper-veil) focus-visible:outline-1 focus-visible:outline-(--lantern)"
              onClick={() => jump(hit.href)}
            >
              <span
                className="block text-[11px]"
                style={{ color: 'var(--mist)' }}
              >
                {hit.role === 'user' ? 'You' : 'Assistant'}{' '}
                {hit.at !== null && clock(hit.at)}
              </span>
              <Marked text={hit.snippet} query={hit.match ?? query} />
            </button>
          ))}
          {skip > 0 && (
            <button
              type="button"
              className="min-h-11 px-2 underline"
              onClick={() => setSkip(skip - MESSAGE_PAGE_SIZE)}
            >
              Previous messages
            </button>
          )}
          {total > skip + MESSAGE_PAGE_SIZE && (
            <button
              type="button"
              className="min-h-11 px-2 underline"
              onClick={() => setSkip(skip + MESSAGE_PAGE_SIZE)}
            >
              Next messages
            </button>
          )}
        </section>
      )}
    </div>
  )
}
