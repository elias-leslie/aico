// Approved links live in WebStore. Their short conversation stays in the
// hub user's private runtime directory, outside backups and replicated data.
// Only an already-authorized pair can open a window. It cannot grant access.
import { rmSync } from 'node:fs'
import { join } from 'node:path'
import { peerDir } from '@aico/fleet/hosts'
import { linkPaths } from '@aico/fleet/link'
import { privateFile, writePrivate } from '@aico/fleet/secrets'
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
}
export type MessageWindow = { messages: Note[]; partial?: boolean; unavailable?: boolean }

export function mailbox(dir: string, id: string) {
  if (!/^[a-f0-9]{32}$/.test(id)) throw new Error('Invalid coordination link')
  const path = join(dir, id)
  return {
    read(): MessageWindow {
      try {
        const data: MessageWindow = JSON.parse(privateFile(path).toString())
        if (
          Array.isArray(data?.messages) &&
          data.messages.every(
            (m) =>
              typeof m?.text === 'string' &&
              typeof m.id === 'string' &&
              (!m.source || /^coordination:[0-9a-f-]+$/.test(m.source)),
          )
        )
          return data
      } catch (error) {
        // A pre-upgrade link or a fresh OS runtime has no prior window.
        if ((error as NodeJS.ErrnoException).code === 'ENOENT')
          return { messages: [], partial: true }
      }
      // A damaged window must not take the hub offline or be overwritten.
      return { messages: [], unavailable: true }
    },
    write(data: MessageWindow) {
      writePrivate(path, JSON.stringify(data))
    },
    remove() {
      rmSync(path, { force: true })
    },
  }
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
  if (!pending.length) return states
  const refs = new URLSearchParams()
  for (const id of new Set(pending.map((m) => m.delivery!))) refs.append('ref', id)
  const result = await client
    .request<{ items: Delivery[] }>('GET', '/v1/deliveries?' + refs)
    .catch(() => null)
  if (!Array.isArray(result?.body?.items)) return states
  for (const row of result.body.items) {
    if (row?.sessionId !== recipient || !['delivered', 'queued', 'dropped'].includes(row.state))
      continue
    for (const m of pending)
      if (row.id === m.delivery && row.source === m.source) states.set(m.id, row.state)
  }
  return states
}

// The read timestamp, unlike a notice receipt, confirms a recipient read.
// Neither is evidence of agreement or work completed.
export function publicNote(note: Note, states: Map<string, string>) {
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
