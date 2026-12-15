// Exact substrings still work for short words, paths, punctuation and identifiers.
// For names, allow one mistyped letter (including swapping neighbours) in one word.
export const MESSAGE_PAGE_SIZE = 20
export const CONVERSATION_LIMIT = 30
const MIN_WORD = 5
const MAX_WORD = 40
const SNIPPET_RADIUS = 55

export interface TextMatch {
  start: number
  text: string
  exact: boolean
}

function oneEdit(word: string, candidate: string): boolean {
  if (Math.abs(word.length - candidate.length) > 1) return false
  let i = 0
  while (i < word.length && word[i] === candidate[i]) i++
  if (word.length !== candidate.length) {
    const [short, long] = word.length < candidate.length ? [word, candidate] : [candidate, word]
    return short.slice(i) === long.slice(i + 1)
  }
  return (
    i < word.length &&
    (word.slice(i + 1) === candidate.slice(i + 1) ||
      (word[i] === candidate[i + 1] &&
        word[i + 1] === candidate[i] &&
        word.slice(i + 2) === candidate.slice(i + 2)))
  )
}

// Lowercasing can expand one code point (e.g. İ). The usual case needs no map.
function original(
  text: string,
  lower: string,
  start: number,
  end: number,
  exact: boolean,
): TextMatch {
  if (text.length !== lower.length) {
    let raw = 0
    let folded = 0
    for (const point of text) {
      const next = folded + point.toLowerCase().length
      if (folded <= start && start < next) start = raw
      raw += point.length
      if (next >= end) {
        end = raw
        break
      }
      folded = next
    }
  }
  return { start, text: text.slice(start, end), exact }
}

export function conversationMatcher(query: string) {
  const needle = query.trim().toLowerCase()
  const words = /^[\p{L} ]+$/u.test(needle)
    ? [...needle.matchAll(/\p{L}+/gu)].filter(
        (m) => m[0].length >= MIN_WORD && m[0].length <= MAX_WORD,
      )
    : []
  // A single edit leaves the beginning or the end intact. Leave a gap for a transposition.
  const half = Math.floor((needle.length - 1) / 2)
  const left = needle.slice(0, half)
  const right = needle.slice(-half)
  function* matches(text: string, lower = text.toLowerCase()): Generator<TextMatch> {
    if (!needle) return
    for (let at = lower.indexOf(needle); at >= 0; at = lower.indexOf(needle, at + needle.length)) {
      yield original(text, lower, at, at + needle.length, true)
    }
    if (!words.length || !(lower.includes(left) || lower.includes(right))) return
    const tokens = /[\p{L}\p{N}]+/gu
    for (let found = tokens.exec(lower); found; found = tokens.exec(lower)) {
      for (const word of words) {
        const start = found.index - word.index
        if (start < 0 || !oneEdit(word[0], found[0])) continue
        const end = found.index + found[0].length
        const suffix = needle.slice(word.index + word[0].length)
        if (!lower.startsWith(needle.slice(0, word.index), start) || !lower.startsWith(suffix, end))
          continue
        if (lower.startsWith(needle, start) || lower.startsWith(needle, start + 1)) continue
        yield original(text, lower, start, end + suffix.length, false)
      }
    }
  }
  return matches
}

export interface ConversationMessage {
  offset: number
  part?: number
  at: number | null
  role: 'user' | 'assistant'
  kind: 'text'
  text: string
  lower: string
}

export function conversationMessage(
  event: Omit<ConversationMessage, 'lower'>,
): ConversationMessage {
  const text = event.text.replace(/\s+/g, ' ')
  return { ...event, text, lower: text.toLowerCase() }
}

/** The oldest close spelling remains reachable even if the query itself was discussed later. */
export function searchMessages(
  messages: readonly ConversationMessage[],
  match: ReturnType<typeof conversationMatcher>,
  keep: number,
  // A pane has a single ordered window over all its transcripts. A negative
  // start means earlier chunks already supplied part of this page.
  pageStart?: number,
) {
  type Hit = Omit<ConversationMessage, 'text' | 'lower'> & { match: string; snippet: string }
  const exact: Hit[] = []
  const close: Hit[] = []
  let matches = 0
  for (const message of messages) {
    const found = match(message.text, message.lower).next().value
    if (!found) continue
    matches++
    if (pageStart !== undefined && (matches <= pageStart || matches > pageStart + keep)) continue
    const hits = pageStart !== undefined || found.exact ? exact : close
    if (hits.length >= keep) continue
    const { text, lower: _, ...event } = message
    const start = Math.max(0, found.start - SNIPPET_RADIUS)
    const end = Math.min(text.length, found.start + found.text.length + SNIPPET_RADIUS)
    const snippet =
      (start ? '…' : '') + text.slice(start, end).trim() + (end < text.length ? '…' : '')
    hits.push({ ...event, match: found.text, snippet })
  }
  // The sidebar reserves a slot for the earliest alternate spelling.
  if (close.length && exact.length) exact.splice(1, 0, ...close.splice(0, 1))
  return { matches, hits: exact.concat(close).slice(0, keep) }
}

// Account for both spellings at UTF-16 width, plus each record and its array slot.
// This bounds retained entries, not the temporary memory to parse one JSONL record.
export function messageBytes(message: ConversationMessage): number {
  return 128 + 2 * (message.text.length + message.lower.length)
}

export class MessageCache<T extends { bytes: number; dispose?: () => void }> {
  private readonly entries = new Map<string, T>()
  private used = 0
  constructor(private readonly capacity: number) {}

  get(key: string) {
    const entry = this.entries.get(key)
    if (entry) {
      this.entries.delete(key)
      this.entries.set(key, entry)
    }
    return entry
  }

  remove(key: string) {
    const entry = this.entries.get(key)
    if (!entry) return
    this.entries.delete(key)
    this.used -= entry.bytes
    entry.dispose?.()
  }

  put(key: string, entry: T) {
    this.remove(key)
    if (entry.bytes > this.capacity) {
      entry.dispose?.()
      return
    }
    this.entries.set(key, entry)
    this.used += entry.bytes
    for (const oldest of this.entries.keys()) {
      if (this.used <= this.capacity) break
      this.remove(oldest)
    }
  }

  prune(kept: (key: string) => boolean) {
    for (const key of this.entries.keys()) if (!kept(key)) this.remove(key)
  }
}
