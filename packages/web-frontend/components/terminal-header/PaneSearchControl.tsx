'use client'

import { clsx } from 'clsx'
import { ChevronDown, ChevronUp, Search, X } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import type {
  TerminalSearchOptions,
  TerminalSearchResult,
} from '@/components/terminal.types'

export interface OutputFindBarProps {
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
  isOpen,
  onClose,
  onSearch,
  onClearSearch,
  isMobile = false,
  focusNonce = 0,
}: OutputFindBarProps) {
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

  if (!isOpen) return null

  const closeFind = () => {
    setQuery('')
    setResult(EMPTY_RESULT)
    onClearSearch()
    onClose()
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
    runSearch(query, { direction, reset: false })
  }

  const navButton = isMobile
    ? 'lantern-icon-btn disabled:cursor-not-allowed disabled:opacity-40'
    : 'lantern-icon-btn h-7! w-7! disabled:cursor-not-allowed disabled:opacity-40'

  return (
    <div
      role="search"
      aria-label="Find in output"
      data-testid="output-find-bar"
      className={clsx(
        'lantern-sheet lantern-enter absolute top-2 z-20 rounded-xl p-1',
        isMobile ? 'inset-x-2' : 'right-2 w-[min(340px,calc(100%-16px))]',
      )}
      style={{
        border:
          query.trim() && !result.found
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
          aria-label="Find in output"
          value={query}
          onChange={(event) => {
            const nextQuery = event.target.value
            setQuery(nextQuery)
            runSearch(nextQuery, { direction: 'next', reset: true })
          }}
          onKeyDown={(event) => {
            if (event.key === 'Enter') {
              event.preventDefault()
              navigate(event.shiftKey ? 'previous' : 'next')
            } else if (event.key === 'Escape') {
              event.preventDefault()
              closeFind()
            }
            event.stopPropagation()
          }}
          placeholder="Find in output"
          className="min-w-0 flex-1 bg-transparent text-[13px] outline-none"
          style={{ color: 'var(--bone)' }}
          spellCheck={false}
          autoComplete="off"
        />
        {query.trim() && (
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
              : '0'}
          </span>
        )}
        <button
          type="button"
          onClick={() => navigate('previous')}
          className={navButton}
          title="Previous match"
          aria-label="Previous match"
          disabled={!query.trim()}
        >
          <ChevronUp className="h-4 w-4" strokeWidth={1.7} />
        </button>
        <button
          type="button"
          onClick={() => navigate('next')}
          className={navButton}
          title="Next match"
          aria-label="Next match"
          disabled={!query.trim()}
        >
          <ChevronDown className="h-4 w-4" strokeWidth={1.7} />
        </button>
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
    </div>
  )
}
