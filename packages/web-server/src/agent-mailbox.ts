import { peerDir } from '@aico/fleet/hosts'
import { linkPaths } from '@aico/fleet/link'
import { TetherClient } from '@aico/tether-client'

export type Note = {
  id: string
  from: string
  at: number
  text: string
  readAt?: number
  sourceKey?: string
  source?: string
  delivery?: string
  notifiedGeneration?: string
}
export type MessageWindow = { messages: Note[]; partial?: boolean; unavailable?: boolean }

// The response to the first read must include every note it acknowledges.
// Only the saved copy is compacted, and unread notes never age out.
const readHistory = 20
export function retain(window: MessageWindow): MessageWindow {
  const read = window.messages.filter((m) => m.readAt !== undefined)
  if (read.length <= readHistory) return window
  // Receipt time is authoritative when the participants read out of order.
  const expired = new Set(read.sort((a, b) => a.readAt! - b.readAt!).slice(0, -readHistory))
  return { partial: true, messages: window.messages.filter((m) => !expired.has(m)) }
}

type Delivery = { id: string; sessionId: string; source: string; state: string }
export function peerReceipts(host: string) {
  return new TetherClient(linkPaths(peerDir(process.env, process.getuid?.(), host)).forwarded)
}

// Delivery ids belong to the receiving Tether. One on-demand probe for the
// sender's outstanding notices, never a background poll or a second dispatch.
export async function noticeStates(
  client: Pick<TetherClient, 'request'>,
  messages: Note[],
  recipient: string,
) {
  const pending = messages.filter((m) => m.from !== recipient && !m.readAt && m.delivery)
  const states = new Map<string, string>()
  const ids = [...new Set(pending.map((m) => m.delivery!))]
  // The Tether batch route accepts 100 references per request.
  const pageSize = 100
  const found = new Map<string, Delivery>()
  for (let offset = 0; offset < ids.length; offset += pageSize) {
    const refs = new URLSearchParams()
    for (const id of ids.slice(offset, offset + pageSize)) refs.append('ref', id)
    const result = await client
      .request<{ items: Delivery[] }>('GET', '/v1/deliveries?' + refs)
      .catch(() => null)
    if (!Array.isArray(result?.body?.items)) break
    for (const row of result.body.items) {
      if (row?.sessionId === recipient && ['delivered', 'queued', 'dropped'].includes(row.state))
        found.set(row.id, row)
    }
  }
  for (const m of pending) {
    const row = found.get(m.delivery!)
    if (row && row.source === m.source) states.set(m.id, row.state)
  }
  return states
}

// The read timestamp, unlike a notice receipt, confirms a recipient read.
// Neither is evidence of agreement or work completed.
function publicNote(note: Note, states: Map<string, string>) {
  const { id, from, at, text, readAt, source } = note
  return {
    id,
    from,
    at,
    text,
    readAt,
    ...(!readAt && { notice: source ? (states.get(id) ?? 'unconfirmed') : 'silent' }),
  }
}

// Fleet enforces a byte limit on the serialized response. Acknowledge only
// the page being returned, draining oldest incoming notes before history.
export function readPage(
  window: MessageWindow,
  peer: string,
  project: string,
  states: Map<string, string>,
  maxBytes: number,
  wakeWarning?: string,
) {
  const at = Date.now()
  const incoming = (m: Note) => m.from === peer && m.readAt === undefined
  const received = (m: Note) => (incoming(m) ? { ...m, readAt: at } : m)
  const envelope = { project, peer, untrusted: true, partial: window.partial, wakeWarning }
  const messages = window.messages.map(received)
  const reply = { ...envelope, messages: messages.map((m) => publicNote(m, states)) }
  if (!Number.isFinite(maxBytes)) return { reply, messages }
  // Existing guests do not advertise their own MAX_FILE_SIZE_MB. The
  // smallest supported positive integer setting accepts one MiB.
  const limit = Math.min(maxBytes, 1024 * 1024)
  if (Buffer.byteLength(JSON.stringify(reply)) <= limit) return { reply, messages }

  const unread = window.messages.filter(incoming)
  const page = {
    ...envelope,
    partial: true,
    remainingUnread: unread.length,
    messages: [] as typeof reply.messages,
  }
  let bytes = Buffer.byteLength(JSON.stringify(page))
  const sent = new Set<Note>()
  for (const m of unread.length ? unread : [...window.messages].reverse()) {
    const row = publicNote(received(m), states)
    bytes += Buffer.byteLength(JSON.stringify(row)) + Number(page.messages.length > 0)
    if (bytes > limit) break
    page.messages.push(row)
    if (incoming(m)) sent.add(m)
  }
  if (!page.messages.length) throw new Error('Coordination response exceeds Fleet capacity')
  if (!unread.length) page.messages.reverse()
  page.remainingUnread -= sent.size
  return { reply: page, messages: window.messages.map((m) => (sent.has(m) ? received(m) : m)) }
}
