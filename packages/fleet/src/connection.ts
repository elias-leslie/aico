import { createPublicKey, randomUUID, sign, verify } from 'node:crypto'
import { Duplex } from 'node:stream'
import type { TLSSocket } from 'node:tls'
import { type ChannelKind, Decoder, encodeFrame, type Frame, MAX_WINDOW_BYTES } from './frames'
import { certificateKey, type Identity } from './identity'
import type { Pin } from './trust'

export interface OpenChannel {
  type: ChannelKind
  target: string
  argv?: string[]
  /** The loopback port a `tcp` channel connects to on the peer. */
  port?: number
}
export interface ConnectionOptions {
  identity: Identity
  pins(): Pin[]
  expected?: string
  deadMs: number
  maxChannels?: number
  bufferBytes?: number
  open(channel: Duplex, request: OpenChannel, peer: string): void
  ready(connection: Connection): void
  closed(connection: Connection): void
  log(message: string): void
}

const DEFAULT_BUFFER_BYTES = 256 * 1024
// Fits a 64 KiB stream chunk plus exec's 5-byte packet header in one frame, well under MAX_FRAME_BYTES.
const CHUNK_BYTES = 65541
export const FLOW_CONTROL_ID = 'flow-control'

interface ChannelEntry {
  type: ChannelKind
  stream: Duplex
  sentBytes: number
  creditedBytes: number
  receivedBytes: number
  ackedBytes: number
  ended: boolean
  remoteClosed: boolean
  resumeWrite?: (error?: Error | null) => void
}

/** TLS proves possession of the pinned certificate key. Auth additionally binds
 * names, direction and protocol version to this exact TLS session (no replay). */
export class Connection {
  peer: string
  lastSeen = Date.now()
  authenticated = false
  private hello = false
  private readonly bufferBytes: number
  private readonly windowThreshold: number
  private peerWindowBytes: number | null = null
  private readonly blocked = new Set<string>()
  private readonly approvedPin: Pin
  private expires?: NodeJS.Timeout
  private readonly decoder = new Decoder()
  private readonly channels = new Map<string, ChannelEntry>()

  constructor(
    readonly socket: TLSSocket,
    private readonly options: ConnectionOptions,
  ) {
    const requestedBuffer = options.bufferBytes ?? DEFAULT_BUFFER_BYTES
    this.bufferBytes =
      Number.isSafeInteger(requestedBuffer) && requestedBuffer > 0
        ? Math.min(requestedBuffer, MAX_WINDOW_BYTES)
        : DEFAULT_BUFFER_BYTES
    this.windowThreshold = Math.max(1, Math.floor(this.bufferBytes / 2))
    const raw = socket.getPeerCertificate().raw
    const key = raw ? certificateKey(raw) : ''
    const pin = options.pins().find((candidate) => candidate.publicKey === key)
    if (
      !pin ||
      (options.expected && pin.name !== options.expected) ||
      pin.name === options.identity.name
    )
      throw new Error('Peer key is not approved')
    this.peer = pin.name
    this.approvedPin = { ...pin, manage: pin.manage && { ...pin.manage } }
    if (!this.approved()) throw new Error('Peer approval expired')
    this.scheduleExpiry()
    const silence = setInterval(
      () => {
        if (Date.now() - this.lastSeen >= options.deadMs)
          socket.destroy(new Error('Fleet connection is silent'))
      },
      Math.min(1000, options.deadMs / 2),
    )
    silence.unref()
    socket.setKeepAlive(true)
    // A channel open and its first keystroke or request can be separate tiny writes.
    socket.setNoDelay(true)
    socket.on('data', (chunk: Buffer) => {
      try {
        this.lastSeen = Date.now()
        for (const frame of this.decoder.push(chunk)) this.receive(frame)
      } catch (error) {
        socket.destroy(error as Error)
      }
    })
    socket.once('close', () => {
      clearInterval(silence)
      clearTimeout(this.expires)
      this.blocked.clear()
      for (const { stream } of this.channels.values())
        stream.destroy(new Error('Fleet link closed'))
      this.channels.clear()
      options.closed(this)
    })
    socket.on('error', (error) => options.log(`${this.peer}: ${error.message}`))
    this.send({
      type: 'hello',
      version: 1,
      machine: options.identity.name,
      publicKey: options.identity.publicKey,
    })
  }

  private transcript(from: string, to: string): Buffer {
    return Buffer.concat([
      Buffer.from(`aico-fleet-v1\n${from}\n${to}\n`),
      this.socket.exportKeyingMaterial(32, 'aico-fleet-v1', Buffer.alloc(0)),
    ])
  }

  private approved(): boolean {
    const grant = this.approvedPin.manage
    if (grant?.expiresAt != null && Date.now() >= grant.expiresAt) return false
    try {
      return this.options
        .pins()
        .some(
          (pin) =>
            pin.name === this.peer &&
            pin.publicKey === this.approvedPin.publicKey &&
            pin.role === this.approvedPin.role &&
            pin.manage?.guest === grant?.guest &&
            pin.manage?.expiresAt === grant?.expiresAt,
        )
    } catch {
      return false
    }
  }

  // Disconnect an idle view at expiry, including while the stream is backpressured.
  private scheduleExpiry(): void {
    const until = this.approvedPin.manage?.expiresAt
    if (until == null) return
    const remaining = until - Date.now()
    if (remaining <= 0) {
      this.socket.destroy(new Error('Guest management expired'))
      return
    }
    this.expires = setTimeout(() => this.scheduleExpiry(), Math.min(remaining, 0x7fffffff)).unref()
  }

  recheck(): void {
    if (!this.approved()) this.socket.destroy(new Error('Peer key was revoked'))
  }

  private send(frame: Frame, callback?: (error?: Error | null) => void): void {
    if (this.socket.destroyed) {
      callback?.(new Error('Fleet link is disconnected'))
      return
    }
    this.socket.write(encodeFrame(frame), callback)
  }

  private receive(frame: Frame): void {
    if (!this.approved()) throw new Error('Peer key was revoked')
    if (frame.type === 'hello') {
      if (
        this.hello ||
        frame.machine !== this.peer ||
        frame.publicKey !== certificateKey(this.socket.getPeerCertificate().raw)
      )
        throw new Error('Fleet identity mismatch')
      this.hello = true
      this.send({
        type: 'auth',
        signature: sign(
          null,
          this.transcript(this.options.identity.name, this.peer),
          this.options.identity.key,
        ).toString('base64'),
      })
      // Valid v1 frame ignored by older peers (unknown channel id) so both sides keep legacy
      // compatibility while new peers negotiate per-channel credit flow control.
      this.send({
        type: 'control',
        id: FLOW_CONTROL_ID,
        op: 'data',
        data: Buffer.from(JSON.stringify({ window: this.bufferBytes })).toString('base64'),
      })
      return
    }
    if (frame.type === 'auth') {
      if (!this.hello || this.authenticated) throw new Error('Unexpected fleet authentication')
      const pin = this.options.pins().find((candidate) => candidate.name === this.peer)
      if (!pin) throw new Error('Peer key was revoked')
      const key = createPublicKey({
        key: Buffer.from(pin.publicKey, 'base64'),
        format: 'der',
        type: 'spki',
      })
      if (
        !verify(
          null,
          this.transcript(this.peer, this.options.identity.name),
          key,
          Buffer.from(frame.signature, 'base64'),
        )
      )
        throw new Error('Invalid fleet authentication')
      this.authenticated = true
      this.options.ready(this)
      return
    }
    if (!this.authenticated) throw new Error('Fleet peer has not authenticated')
    if (frame.op === 'open') {
      if (frame.id === FLOW_CONTROL_ID) throw new Error('Reserved fleet channel id')
      if (this.channels.has(frame.id)) throw new Error('Duplicate fleet channel')
      if (this.channels.size >= (this.options.maxChannels ?? 128)) {
        this.send({ type: frame.type, id: frame.id, op: 'close' })
        return
      }
      const stream = this.channel(frame.id, frame.type)
      this.options.open(
        stream,
        {
          type: frame.type,
          target: frame.target,
          ...(frame.argv ? { argv: frame.argv } : {}),
          ...(frame.port ? { port: frame.port } : {}),
        },
        this.peer,
      )
      return
    }
    if (frame.id === FLOW_CONTROL_ID) {
      if (frame.type !== 'control' || frame.op !== 'data' || this.peerWindowBytes !== null)
        throw new Error('Invalid fleet flow control')
      let parsed: unknown
      try {
        parsed = JSON.parse(Buffer.from(frame.data, 'base64').toString('utf8'))
      } catch {
        throw new Error('Invalid fleet flow control')
      }
      const window =
        parsed && typeof parsed === 'object' && !Array.isArray(parsed)
          ? (parsed as { window?: unknown }).window
          : undefined
      if (
        typeof window !== 'number' ||
        !Number.isSafeInteger(window) ||
        window < 1 ||
        window > MAX_WINDOW_BYTES
      )
        throw new Error('Invalid fleet flow control')
      this.peerWindowBytes = window
      return
    }
    if (frame.op === 'window' && this.peerWindowBytes === null)
      throw new Error('Unexpected fleet window')
    const entry = this.channels.get(frame.id)
    if (!entry) return // A local caller may already have closed it.
    if (entry.type !== frame.type) throw new Error('Fleet channel kind changed')
    if (frame.op === 'data') {
      const data = Buffer.from(frame.data, 'base64')
      if (!data.length) return
      entry.receivedBytes += data.length
      const ok = entry.stream.push(data)
      if (this.peerWindowBytes === null) {
        if (!ok && this.channels.get(frame.id) === entry) {
          this.blocked.add(frame.id)
          this.socket.pause()
        }
      } else {
        this.grantWindow(frame.id)
      }
    } else if (frame.op === 'window') {
      entry.creditedBytes += frame.bytes
      if (
        entry.resumeWrite &&
        this.peerWindowBytes !== null &&
        this.peerWindowBytes + entry.creditedBytes - entry.sentBytes > 0
      ) {
        const resume = entry.resumeWrite
        entry.resumeWrite = undefined
        resume()
      }
    } else if (frame.op === 'end') {
      // EOF can share a TLS read with a full final buffer. No more _read calls
      // will release this channel's pause, even while its response stays open.
      if (!entry.ended) {
        entry.ended = true
        entry.stream.push(null)
      }
      this.unblock(frame.id)
    } else {
      entry.remoteClosed = true
      this.channels.delete(frame.id)
      this.unblock(frame.id)
      const resume = entry.resumeWrite
      entry.resumeWrite = undefined
      resume?.(new Error('Fleet channel closed'))
      if (entry.ended && !entry.stream.readableEnded && !entry.stream.destroyed) {
        // Peer already sent clean EOF before auto-destroying its Duplex; let local readers
        // drain the remaining buffered bytes and EOF before destroying the stream.
        entry.stream.once('end', () => entry.stream.destroy())
      } else {
        entry.stream.destroy()
      }
    }
  }

  private grantWindow(id: string): void {
    if (this.peerWindowBytes === null || this.socket.destroyed) return
    const entry = this.channels.get(id)
    if (!entry || entry.ended || entry.stream.destroyed) return
    const consumed = entry.receivedBytes - entry.stream.readableLength
    let unacked = consumed - entry.ackedBytes
    if (unacked < this.windowThreshold) return
    while (unacked > 0 && !this.socket.destroyed) {
      const bytes = Math.min(unacked, MAX_WINDOW_BYTES)
      entry.ackedBytes += bytes
      unacked -= bytes
      this.send({ type: entry.type, id, op: 'window', bytes })
    }
  }

  private channel(id: string, type: ChannelKind): Duplex {
    const connection = this
    const entry: ChannelEntry = {
      type,
      stream: null as unknown as Duplex,
      sentBytes: 0,
      creditedBytes: 0,
      receivedBytes: 0,
      ackedBytes: 0,
      ended: false,
      remoteClosed: false,
    }
    const stream = new Duplex({
      highWaterMark: this.bufferBytes,
      read() {
        if (connection.peerWindowBytes === null) connection.unblock(id)
        else connection.grantWindow(id)
      },
      write(chunk: Buffer, _encoding, callback) {
        try {
          let offset = 0
          let settled = false
          const finish = (error?: Error | null) => {
            if (settled) return
            settled = true
            if (entry.resumeWrite === resume) entry.resumeWrite = undefined
            callback(error)
          }
          const resume = (error?: Error | null) => {
            if (settled) return
            if (error) {
              finish(error)
              return
            }
            if (entry.remoteClosed || entry.stream.destroyed || connection.socket.destroyed) {
              finish(new Error('Fleet link is disconnected'))
              return
            }
            next()
          }
          const next = (error?: Error | null) => {
            if (settled) return
            if (error || offset >= chunk.length) {
              finish(error)
              return
            }
            if (entry.remoteClosed || entry.stream.destroyed || connection.socket.destroyed) {
              finish(new Error('Fleet link is disconnected'))
              return
            }
            let limit = CHUNK_BYTES
            if (connection.peerWindowBytes !== null) {
              const remaining = connection.peerWindowBytes + entry.creditedBytes - entry.sentBytes
              if (remaining <= 0) {
                entry.resumeWrite = resume
                return
              }
              limit = Math.min(CHUNK_BYTES, remaining)
            }
            const end = Math.min(chunk.length, offset + limit)
            const slice = chunk.subarray(offset, end)
            offset = end
            entry.sentBytes += slice.length
            connection.send({ type, id, op: 'data', data: slice.toString('base64') }, next)
          }
          next()
        } catch (error) {
          callback(error as Error)
        }
      },
      final(callback) {
        if (entry.remoteClosed) {
          callback()
          return
        }
        connection.send({ type, id, op: 'end' }, callback)
      },
      destroy(error, callback) {
        if (connection.channels.get(id) === entry) connection.channels.delete(id)
        connection.unblock(id)
        const resume = entry.resumeWrite
        entry.resumeWrite = undefined
        resume?.(error ?? new Error('Fleet channel closed'))
        if (!entry.remoteClosed) connection.send({ type, id, op: 'close' })
        callback(error)
      },
    })
    const originalRead = stream.read.bind(stream)
    stream.read = ((size?: number) => {
      const chunk = originalRead(size)
      connection.grantWindow(id)
      return chunk
    }) as typeof stream.read
    entry.stream = stream
    stream.on('error', () => {})
    this.channels.set(id, entry)
    return stream
  }

  private unblock(id: string): void {
    if (this.blocked.delete(id) && !this.blocked.size && !this.socket.destroyed)
      this.socket.resume()
  }

  open(request: OpenChannel): Duplex {
    if (this.channels.size >= (this.options.maxChannels ?? 128))
      throw new Error('Fleet channel limit reached')
    if (!this.authenticated || !this.approved())
      throw new Error('Fleet peer is not trusted and connected')
    const id = randomUUID()
    const stream = this.channel(id, request.type)
    this.send({
      type: request.type,
      id,
      op: 'open',
      target: request.target,
      ...(request.argv ? { argv: request.argv } : {}),
      ...(request.port ? { port: request.port } : {}),
    })
    return stream
  }
}
