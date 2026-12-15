import { describe, expect, it } from 'vitest'
import { conversationMatcher, conversationMessage, searchMessages } from './conversation-search'

describe('conversation spelling and offsets', () => {
  it('maps case expansions back to UTF-16 offsets in the source without splitting emoji', () => {
    const text = 'İ alpha😀 Significance'
    expect([...conversationMatcher('alpha')(text)]).toEqual([
      { text: 'alpha', start: 2, exact: true },
    ])
    expect([...conversationMatcher('signifigance')(text)]).toEqual([
      { text: 'Significance', start: 10, exact: false },
    ])
    expect([...conversationMatcher('İ')(text)][0]?.text).toBe('İ')
  })
  it('keeps later messages reachable on subsequent pages without losing earlier spellings', () => {
    const messages = Array.from({ length: 21 }, (_, offset) =>
      conversationMessage({
        kind: 'text',
        role: 'user',
        at: null,
        offset,
        text: offset ? 'signifigance' : 'Significance',
      }),
    )
    const match = conversationMatcher('signifigance')
    const first = searchMessages(messages, match, 20, 0)
    const rest = searchMessages(messages, match, 20, 20)
    expect(first.matches).toBe(21)
    expect(first.hits.some((hit) => hit.offset === 0)).toBe(true)
    expect(rest.hits).toHaveLength(1)
    expect(new Set([...first.hits, ...rest.hits].map((hit) => hit.offset)).size).toBe(21)
  })
})
