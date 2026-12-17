// Delivery hints only. A hint never writes a record, opens a session, authorizes
// a caller or decides whether a machine can take work.
import { createHash, type KeyObject, randomBytes, sign, verify } from 'node:crypto'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { WebSocket } from 'ws'
import { active, configContents, type RecordProject } from './project-record-config'

type RelayMembers = [string, boolean][]
type Local = {
  project: RecordProject
  key: KeyObject
  device: string
  tip: string | null
  members: RelayMembers
}
type Options = {
  local: (id: string) => Local | undefined
  incoming: (id: string, peer: string, tip: string | null, members: RelayMembers) => void
  changed: (id: string) => void
  connected: (id: string) => void
  now: () => number
  presenceMs?: number
  file?: string
  connect?: (url: string, proof: string) => WebSocket
}
type Link = {
  origin: string
  scope: string
  device: string
  socket: WebSocket
  opened: boolean
  send: (repeat: boolean) => void
  seen: number
}

const relayRoom = (scope: string) =>
  createHash('sha256')
    .update('aico-team-v1:' + scope)
    .digest('hex')
const bytes = (items: unknown[]) => Buffer.from(JSON.stringify(items))
const noncePattern = /^[0-9a-f]{32}$/
const tipPattern = /^[0-9a-f]{40}$/
const MAX_SKEW_MS = 60_000
const TICK_MS = 15_000

// A separate owner-controlled file keeps the origin outside incoming records,
// untrusted invitations and the repository. Bind it to a specific repository.
function endpoints(file?: string) {
  const result = new Map<string, { origin: string; repoId: number }>()
  try {
    const local = configContents(file ?? join(homedir(), '.config/aico/team-relay.json'))
    const raw =
      local ??
      (!file
        ? configContents(join(homedir(), '.local/lib/aico/ops/team/team-relay.json'))
        : undefined)
    if (raw) {
      const projects = JSON.parse(raw).projects
      if (!local && Object.keys(projects).length !== 1) return result
      for (const [id, item] of Object.entries(projects)) {
        if (!item || typeof item !== 'object') continue
        const { origin, repoId } = item as { origin: string; repoId: number }
        if (typeof origin !== 'string' || !URL.canParse(origin)) continue
        const url = new URL(origin)
        if (url.protocol !== 'https:' || origin !== url.origin || !Number.isSafeInteger(repoId))
          continue
        result.set(id, { origin, repoId })
      }
    }
  } catch {
    result.clear()
  }
  return result
}

function connect(address: string, proof: string) {
  return new WebSocket(address, {
    headers: { 'X-Aico-Proof': proof },
    maxPayload: 8192,
    perMessageDeflate: false,
    followRedirects: false,
    handshakeTimeout: TICK_MS,
  })
}

export class TeamRelay {
  private readonly links = new Map<string, Link>()
  private configured = new Set<string>()
  private readonly accepted = new Map<string, { seq: number; at: number }>()
  private timer?: ReturnType<typeof setInterval>
  constructor(private readonly options: Options) {}

  get presenceMs() {
    return this.options.presenceMs ?? 3 * TICK_MS
  }

  private current(id: string) {
    try {
      return this.options.local(id)
    } catch {
      return undefined
    }
  }

  start() {
    if (this.timer) return
    this.tick()
    this.timer = setInterval(() => this.tick(), TICK_MS)
    this.timer.unref()
  }

  stop() {
    clearInterval(this.timer)
    this.timer = undefined
    for (const link of this.links.values()) link.socket.terminate()
    this.links.clear()
    this.accepted.clear()
    this.configured.clear()
  }

  state(id: string, scope: string) {
    if (!this.configured.has(id)) return undefined
    const link = this.links.get(id)
    return link?.opened && link.scope === scope ? 'connected' : 'fallback'
  }

  publish(id: string) {
    this.links.get(id)?.send(false)
  }

  private tick() {
    const all = endpoints(this.options.file)
    this.configured = new Set(all.keys())
    const now = this.options.now()
    for (const [key, value] of this.accepted)
      if (now - value.at > MAX_SKEW_MS) this.accepted.delete(key)
    for (const id of new Set([...all.keys(), ...this.links.keys()])) {
      const endpoint = all.get(id)
      const local = endpoint && this.current(id)
      const link = this.links.get(id)
      const match = endpoint && local && endpoint.repoId === local.project.repoId
      if (link) {
        if (
          !match ||
          link.origin !== endpoint.origin ||
          link.device !== local.device ||
          link.scope !== local.project.scope ||
          now - link.seen > 3 * TICK_MS
        ) {
          this.links.delete(id)
          link.socket.terminate()
          this.options.changed(id)
        } else {
          if (link.socket.readyState === WebSocket.OPEN) {
            link.socket.ping()
            link.send(true)
          }
          continue
        }
      }
      if (match) {
        try {
          this.open(id, endpoint.origin, local)
        } catch {
          /* Git continues independently. */
        }
      }
    }
  }

  private open(id: string, origin: string, local: Local) {
    const {
      device,
      key,
      project: { scope },
    } = local
    const host = new URL(origin).host
    const room = relayRoom(scope)
    const nonce = randomBytes(16).toString('hex')
    const at = this.options.now()
    const sig = sign(null, bytes(['aico.open.v1', host, room, device, at, nonce]), key).toString(
      'base64url',
    )
    const proof = Buffer.from(JSON.stringify({ device, at, nonce, sig })).toString('base64url')
    const socket = (this.options.connect ?? connect)('wss://' + host + '/v1/' + room, proof)
    let seq = 0
    let last = ''
    let lastSent = -Infinity
    const live = () => this.links.get(id)?.socket === socket
    const authorized = () => {
      const current = live() && this.current(id)
      return current && current.device === device && current.project.scope === scope
        ? current
        : undefined
    }
    const link: Link = {
      socket,
      scope,
      device,
      origin,
      seen: at,
      opened: false,
      send: (repeat) => {
        if (!live() || socket.readyState !== WebSocket.OPEN) return
        const data = authorized()
        if (!data) return socket.terminate()
        const { tip, members } = data
        const state = JSON.stringify(members)
        const time = this.options.now()
        // Polling an unchanged roster only renews occupied rooms. A pulled
        // Git tip alone must not be echoed by every receiving machine.
        if (repeat && last === state && (!members.length || time - lastSent < this.presenceMs))
          return
        const signature = sign(
          null,
          bytes(['aico.pulse.v1', host, room, device, time, nonce, ++seq, tip, members]),
          data.key,
        ).toString('base64url')
        const frame = JSON.stringify({ device, at: time, nonce, seq, tip, members, sig: signature })
        if (Buffer.byteLength(frame) > 8192 || socket.bufferedAmount > 8192) return
        socket.send(frame)
        last = state
        lastSent = time
      },
    }
    this.links.set(id, link)
    socket.on('error', () => socket.terminate())
    socket.on('close', () => {
      if (!live()) return
      this.links.delete(id)
      if (link.opened) this.options.changed(id)
    })
    socket.on('pong', () => {
      link.seen = this.options.now()
    })
    socket.on('open', () => {
      if (!authorized()) return socket.terminate()
      link.opened = true
      link.send(false)
      this.options.connected(id)
      this.options.changed(id)
    })
    socket.on('message', (raw, binary) => {
      if (binary || !Buffer.isBuffer(raw) || raw.length > 8192) return
      try {
        const current = authorized()
        if (!current) return socket.terminate()
        const frame = JSON.parse(raw.toString())
        const now = this.options.now()
        const peer = [...current.project.devices].find(([, d]) => d.id === frame.device)
        if (
          !peer ||
          frame.device === device ||
          !active(peer[1], now) ||
          !Number.isSafeInteger(frame.at) ||
          Math.abs(frame.at - now) > MAX_SKEW_MS ||
          !Number.isSafeInteger(frame.seq) ||
          frame.seq < 1 ||
          typeof frame.nonce !== 'string' ||
          !noncePattern.test(frame.nonce) ||
          !(frame.tip === null || (typeof frame.tip === 'string' && tipPattern.test(frame.tip))) ||
          !Array.isArray(frame.members) ||
          frame.members.length > peer[1].authors.length ||
          !frame.members.every(
            (m: unknown) =>
              Array.isArray(m) &&
              m.length === 2 &&
              peer[1].authors.includes(m[0]) &&
              typeof m[1] === 'boolean',
          ) ||
          typeof frame.sig !== 'string'
        )
          return
        const replay = JSON.stringify([room, frame.device, frame.nonce])
        if ((this.accepted.get(replay)?.seq ?? 0) >= frame.seq) return
        if (
          !verify(
            null,
            bytes([
              'aico.pulse.v1',
              host,
              room,
              frame.device,
              frame.at,
              frame.nonce,
              frame.seq,
              frame.tip,
              frame.members,
            ]),
            peer[1].key,
            Buffer.from(frame.sig, 'base64url'),
          )
        )
          return
        this.accepted.set(replay, { seq: frame.seq, at: frame.at })
        this.options.incoming(id, peer[0], frame.tip, frame.members)
        // Welcome a newly connected peer immediately, even between renewals.
        if (frame.seq === 1 && current.members.length) link.send(false)
      } catch {
        /* A malformed hint must not affect sync or local availability. */
      }
    })
  }
}
