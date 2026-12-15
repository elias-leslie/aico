import { conversationMatcher } from '@aico/shared/conversation-search'
import type {
  TerminalSearchDirection,
  TerminalSearchResult,
} from '@/components/terminal.types'

type XtermTerminal = InstanceType<typeof import('@xterm/xterm').Terminal>

// Strips ANSI sequences from buffer lines so
// search coordinates line up with the visible xterm cells.
const ANSI_SEARCH_ESCAPE_REGEX =
  // biome-ignore lint/complexity/useRegexLiterals: String escapes avoid control-character false positives for ANSI matching.
  new RegExp(
    String.raw`\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\))`,
    'g',
  )

export interface TerminalSearchMatch {
  line: number
  column: number
  length: number
}

export function buildEmptyTerminalSearchResult(
  query = '',
): TerminalSearchResult {
  return {
    query,
    totalMatches: 0,
    activeIndex: -1,
    found: false,
  }
}

export function findTerminalSearchMatches(
  lines: string[],
  query: string,
): TerminalSearchMatch[] {
  const trimmed = query.trim()
  if (!trimmed) return []

  const find = conversationMatcher(trimmed)
  const exact: TerminalSearchMatch[] = []
  const close: TerminalSearchMatch[] = []
  for (const [lineIndex, line] of lines.entries()) {
    for (const match of find(line.replaceAll(ANSI_SEARCH_ESCAPE_REGEX, ''))) {
      const list = match.exact ? exact : close
      list.push({
        line: lineIndex,
        column: match.start,
        length: match.text.length,
      })
    }
  }
  return exact.concat(close)
}

export function getTerminalSearchIndex(
  totalMatches: number,
  currentIndex: number,
  direction: TerminalSearchDirection,
  reset: boolean,
): number {
  if (totalMatches <= 0) return -1
  if (reset || currentIndex < 0 || currentIndex >= totalMatches) {
    return direction === 'previous' ? totalMatches - 1 : 0
  }
  return direction === 'previous'
    ? (currentIndex - 1 + totalMatches) % totalMatches
    : (currentIndex + 1) % totalMatches
}

export function buildTerminalSearchResult(
  query: string,
  totalMatches: number,
  activeIndex: number,
): TerminalSearchResult {
  if (totalMatches <= 0 || activeIndex < 0) {
    return buildEmptyTerminalSearchResult(query)
  }
  return {
    query,
    totalMatches,
    activeIndex,
    found: true,
  }
}

export function applyTerminalSearchSelection(
  term: XtermTerminal,
  match: TerminalSearchMatch,
): void {
  term.clearSelection()
  term.select(match.column, match.line, match.length)
  const targetLine = Math.max(match.line - Math.floor(term.rows / 2), 0)
  term.scrollToLine(targetLine)
}
