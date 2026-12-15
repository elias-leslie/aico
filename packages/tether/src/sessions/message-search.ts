// In-memory only. Keep the masked words people exchanged, keyed by the same file
// and complete-line cursor as History. A new query reuses work even after cancellation.
import {
  type ConversationMessage,
  conversationMessage,
  MessageCache,
  messageBytes,
} from '@aico/shared/conversation-search'
import { edgeHash, fileFacts, readForward } from './lines'
import { readerFor, readLine } from './readers'
import { type SearchRun, stopOf } from './search'

// Restrict suppression to harness envelopes. Owners can start a message with HTML.
const ENVELOPE =
  /^\s*(?:<(?:system-reminder|command-name|local-command-stdout|task-notification|environment_context|hook_prompt|user_instructions|subagent_notification|turn_aborted)[\s>]|# AGENTS\.md instructions|Caveat: The messages below)/i
interface Source {
  path: string
  tool: string
  read_offset: number
  file_size: number
  file_inode: number
  file_mtime: number
  head_hash: string | null
  tail_hash: string | null
}

interface Entry {
  source: Source
  start: number
  bytes: number
  state: Record<string, unknown>
  end: number
  messages: ConversationMessage[]
}

// Skip large tool dumps before JSON parsing. Only a provider's reader can produce a hit.
function candidate(tool: string, line: string): boolean {
  switch (tool) {
    case 'codex':
      return line.includes('"response_item"') && line.includes('"message"')
    case 'agy':
      return line.includes('"USER_INPUT"') || line.includes('"PLANNER_RESPONSE"')
    case 'pi':
      return line.includes('"message"') && (line.includes('"user"') || line.includes('"text"'))
    default:
      return (
        line.includes('"message"') && (line.includes('"text"') || /"content"\s*:\s*"/.test(line))
      )
  }
}

export class MessageIndex extends MessageCache<Entry> {
  constructor(private readonly maxBytes: number) {
    super(maxBytes)
  }

  async read(row: Source, run: SearchRun, from: number) {
    const reader = readerFor(row.tool)
    const facts = fileFacts(row.path)
    if (
      !reader ||
      !facts ||
      facts.inode !== row.file_inode ||
      facts.size < row.read_offset ||
      (facts.mtime !== row.file_mtime &&
        (facts.size <= row.file_size ||
          edgeHash(row.path, 'head', row.read_offset) !== row.head_hash ||
          edgeHash(row.path, 'tail', row.read_offset) !== row.tail_hash))
    ) {
      this.remove(row.path)
      return { messages: [], complete: true, next: undefined }
    }
    let entry = this.get(row.path)
    if (
      !entry ||
      entry.start > from ||
      entry.end < from ||
      entry.source.file_inode !== row.file_inode ||
      entry.end > row.read_offset ||
      (entry.source.file_mtime !== row.file_mtime && entry.source.file_size >= row.file_size) ||
      (entry.source.read_offset !== row.read_offset &&
        edgeHash(row.path, 'tail', entry.source.read_offset) !== entry.source.tail_hash) ||
      (entry.source.read_offset === row.read_offset && entry.source.tail_hash !== row.tail_hash)
    ) {
      this.remove(row.path)
      entry = {
        source: row,
        messages: [],
        state: reader.initialState(),
        start: from,
        end: from,
        bytes: 256,
      }
    }
    // One chunk is synchronous. Only publish the new cursor with all its events and reader
    // state, so concurrent queries share completed chunks and never duplicate an append.
    const { messages, state } = entry
    while (entry.end < row.read_offset && !stopOf(run)) {
      const before = entry.end
      const added: ConversationMessage[] = []
      const { end } = readForward(
        row.path,
        before,
        Math.min(1 << 20, run.maxBytes - run.bytes),
        (line) => {
          if (line.end > row.read_offset) return false
          if (!candidate(row.tool, line.text)) return true
          const reading = readLine(reader, line.text, state, true, Infinity, true)
          if (!reading) return true
          for (const [part, event] of reading.events.entries()) {
            const { role, kind, text, at } = event
            if (kind !== 'text' || (role !== 'assistant' && role !== 'user')) continue
            if (role === 'user' && ENVELOPE.test(text)) continue
            added.push(conversationMessage({ offset: line.start, part, role, kind, text, at }))
          }
          return true
        },
      )
      if (end === before) break
      this.remove(row.path)
      entry.source = row
      entry.end = Math.min(end, row.read_offset)
      for (const message of added) {
        messages.push(message)
        entry.bytes += messageBytes(message)
      }
      this.put(row.path, entry)
      run.bytes += end - before
      if (entry.bytes > this.maxBytes) break
      if (entry.end < row.read_offset) {
        await new Promise<void>((resolve) => setImmediate(resolve))
        if (this.get(row.path) !== entry) break
      }
    }
    return {
      messages:
        from === entry.start ? messages : messages.filter((message) => message.offset >= from),
      complete: entry.end >= row.read_offset,
      next: entry.end < row.read_offset && entry.end > from ? entry.end : undefined,
    }
  }
}
