// Session mail shares the local handshake ledger. Only the addressed message
// crosses Fleet. The peer cannot choose another host or a terminal command.
import { HttpError, type Router, readJsonObject, sendJson } from '@aico/shared/http'
import type { CoordinationDocs } from './docs'

type Row = Record<string, unknown>
type Action = 'send' | 'ack' | 'close'

interface MailDeps {
  docs: CoordinationDocs
  projectOf(widget: string): Promise<string | undefined>
  exchange(host: string, body: Row): Promise<unknown>
  notify(widget: string, id: string, reply: boolean): void
  withdraw(widget: string, id: string): void
}

const widget = /^[0-9a-f]{8}$/
const request = /^[0-9a-f]{6}$/
const ledger = '_coord'
const activeFor = 24 * 60 * 60 * 1000 // same as the hook's handshake ledger
const denied = () => new HttpError(403, 'coordination_forbidden')
const conflict = () => new HttpError(409, 'coordination_conflict')

function object(input: unknown): Row {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw denied()
  return input as Row
}

function field(input: unknown, pattern?: RegExp): string {
  if (
    typeof input !== 'string' ||
    !input.trim() ||
    /[\p{Cc}\p{Cf}\u2028\u2029]/u.test(input) ||
    Array.from(input).length > 500 ||
    (pattern && !pattern.test(input))
  )
    throw new HttpError(400, 'invalid_coordination_message')
  return input
}

function live(doc: Row): Row[] {
  const now = Date.now()
  if (!Array.isArray(doc.messages)) return []
  return doc.messages
    .filter((r: Row) => r && Date.parse(String(r.created)) >= now - activeFor)
    .map((r: Row) => {
      // Match the hook's lease ledger when an ETA has elapsed without a read.
      if (
        r.state === 'acked' &&
        r.intent === 'eta' &&
        typeof r.eta_min === 'number' &&
        Date.parse(String(r.acked_at)) + r.eta_min * 60_000 <= now
      )
        return { ...r, state: 'open' }
      return r
    })
}

function actionOf(input: unknown): Action {
  if (input === 'send' || input === 'ack' || input === 'close') return input
  throw denied()
}

/** Check the two endpoints even after the hook has adopted a widget message
 * into the local agent's inbox. A reply can only return along the same path. */
function matches(row: Row | undefined, host: string, project: string, from: string, to: string) {
  return (
    row &&
    row.host === host &&
    row.project === project &&
    row.from_window === from &&
    row.to_window === to
  )
}

export class SessionMail {
  constructor(private readonly deps: MailDeps) {}

  // The local CLI has already recorded this action using its ordinary identity
  // and permission checks. Derive every field from the committed row.
  async forward(body: Row) {
    const id = field(body.id, request)
    const from = field(body.from, widget)
    const project = await this.deps.projectOf(from)
    const rows = live(this.deps.docs.get(ledger).doc)
    const row = rows.find((r) => r.id === id)
    if (!project || !row || project !== row.project) throw denied()
    const host = field(row.host)
    const action = actionOf(body.action)
    const answering = action === 'ack'
    const to = field(answering ? row.from_window : row.to_window, widget)
    if ((answering ? row.to_window : row.from_window) !== from || row.outgoing !== !answering)
      throw denied()
    const packet: Row = { id, from, to, project, action }
    if (answering) {
      if (row.state !== 'acked') throw conflict()
      packet.intent = row.intent
      packet.eta = row.eta_min
      packet.note = row.note
    } else if (action === 'close') {
      if (row.state !== 'closed') throw conflict()
      packet.withdraw = row.withdrawn === true
    } else {
      if (row.state !== 'open' && row.state !== 'fyi') throw conflict()
      packet.text = field(row.text)
      packet.fyi = row.state === 'fyi'
    }
    const result = object(await this.deps.exchange(host, packet))
    if (result.id !== id || result.accepted !== true) throw conflict()
    if (answering || action === 'close') this.deps.withdraw(from, id)
    return { id, accepted: true }
  }

  // Fleet has authenticated the device and checked current project access.
  // Recheck the actual local recipient. A guest cannot address a shell,
  // proxy to a third machine, or answer an unrelated local handshake.
  async receive(host: string, input: unknown) {
    const body = object(input)
    const id = field(body.id, request)
    const from = field(body.from, widget)
    const to = field(body.to, widget)
    const action = actionOf(body.action)
    const project = field(body.project)
    if ((await this.deps.projectOf(to)) !== project) throw denied()
    // No await between reading and committing this document. Concurrent hook
    // writers see the ordinary version conflict and re-read their changes.
    const { doc, version } = this.deps.docs.get(ledger)
    const rows = live(doc)
    const row = rows.find((r) => r.id === id)
    const origin = from + '@' + host
    const accepted = { id, accepted: true }
    const now = new Date().toISOString()
    if (action === 'send') {
      const text = field(body.text)
      if (typeof body.fyi !== 'boolean') throw denied()
      if (row) {
        if (
          !matches(row, host, project, from, to) ||
          row.outgoing !== false ||
          row.text !== text ||
          (row.state === 'fyi') !== body.fyi
        )
          throw conflict()
        return accepted
      }
      rows.push({
        id,
        host,
        project,
        from: origin,
        from_window: from,
        to,
        to_window: to,
        outgoing: false,
        text,
        created: now,
        state: body.fyi ? 'fyi' : 'open',
        ack_seen: false,
        surfaced_at: null,
      })
    } else if (action === 'ack') {
      if (!row?.outgoing || !matches(row, host, project, to, from)) throw denied()
      const intent = field(body.intent, /^(yes|no|eta)$/)
      const note = body.note == null ? null : field(body.note)
      const eta = intent === 'eta' ? body.eta : null
      if (
        (intent === 'no' && !note) ||
        (intent === 'eta' &&
          (typeof eta !== 'number' || !Number.isInteger(eta) || eta < 0 || eta > 9999))
      )
        throw denied()
      if (
        row.state === 'acked' &&
        row.intent === intent &&
        row.note === note &&
        row.eta_min === eta
      )
        return accepted
      if (row.state !== 'open' && row.state !== 'acked') throw conflict()
      Object.assign(row, {
        state: 'acked',
        intent,
        note,
        eta_min: eta,
        acked_at: now,
        acked_by: origin,
        ack_seen: false,
        relay_pending: false,
      })
    } else {
      if (!row || row.outgoing !== false || !matches(row, host, project, from, to)) throw denied()
      if (row.state === 'closed') {
        if ((body.withdraw === true) !== (row.withdrawn === true)) throw conflict()
        return accepted
      }
      if (row.state !== (body.withdraw === true ? 'open' : 'acked')) throw conflict()
      Object.assign(row, { state: 'closed', closed_at: now, withdrawn: body.withdraw === true })
    }
    this.deps.docs.put(ledger, { ...doc, messages: rows }, version)
    if (action === 'close') this.deps.withdraw(to, id)
    else if (action === 'ack' || !body.fyi) this.deps.notify(to, id, action === 'ack')
    return accepted
  }
}

export function registerSessionMail(router: Router, mail: SessionMail) {
  router.add('POST', '/v1/coordination/relay', async (req, res) => {
    sendJson(res, 200, await mail.forward(await readJsonObject(req)))
  })
}
