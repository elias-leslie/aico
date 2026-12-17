// Only signed wake hints cross this Worker. Membership comes from the deployed
// GRANTS binding. SQLite holds short-lived upgrade nonces, never Team data.
const freshness = 60_000
const maxFrame = 8 * 1024
const utf8 = new TextEncoder()
const deny = () => new Response(null, { status: 403, headers: { 'Cache-Control': 'no-store' } })
const bytes = (raw) => Uint8Array.from(raw, (c) => c.charCodeAt(0))

function decode(value) {
  const base64 = value.replaceAll('-', '+').replaceAll('_', '/')
  const raw = atob(base64.padEnd(Math.ceil(base64.length / 4) * 4, '='))
  if (btoa(raw).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '') === value) return raw
  throw new Error('Invalid base64url')
}

function envelope(text, fields) {
  const p = JSON.parse(text)
  // The wire format uses compact JSON. Re-encoding also rejects duplicate
  // keys and ensures there are no unsigned bytes in the forwarded text.
  if (
    p &&
    Object.keys(p).length === fields &&
    JSON.stringify(p) === text &&
    typeof p.device === 'string' &&
    /^[0-9a-f]{64}$/.test(p.device) &&
    typeof p.nonce === 'string' &&
    /^[0-9a-f]{32}$/.test(p.nonce) &&
    Number.isSafeInteger(p.at) &&
    Math.abs(Date.now() - p.at) <= freshness &&
    typeof p.sig === 'string' &&
    p.sig.length === 86
  )
    return p
}

function roomGrants(env, room) {
  try {
    return JSON.parse(env.GRANTS)?.[room]
  } catch {
    return
  }
}

function active(grants, device) {
  const g = grants?.[device]
  if (
    typeof g?.publicKey === 'string' &&
    Array.isArray(g.authors) &&
    g.authors.every((a) => typeof a === 'string' && /^[a-z0-9][a-z0-9_-]{0,62}$/.test(a)) &&
    (g.expiresAt === undefined || (Number.isSafeInteger(g.expiresAt) && g.expiresAt > Date.now()))
  )
    return g
}

async function verify(der, sig, data) {
  const key = await crypto.subtle.importKey('spki', der, 'Ed25519', false, ['verify'])
  return crypto.subtle.verify('Ed25519', key, bytes(decode(sig)), utf8.encode(JSON.stringify(data)))
}

async function authenticate(request, env) {
  const url = new URL(request.url)
  const room = /^\/v1\/([0-9a-f]{64})$/.exec(url.pathname)?.[1]
  const proof = request.headers.get('X-Aico-Proof')
  if (
    request.method !== 'GET' ||
    request.headers.get('Upgrade')?.toLowerCase() !== 'websocket' ||
    !['https:', 'wss:'].includes(url.protocol) ||
    url.href !== url.origin + url.pathname ||
    !room ||
    !proof ||
    proof.length > 512
  )
    return
  try {
    const p = envelope(decode(proof), 4)
    if (!p) return
    const grants = roomGrants(env, room)
    const grant = active(grants, p.device)
    if (!grant) return
    const der = bytes(atob(grant.publicKey))
    const hash = await crypto.subtle.digest('SHA-256', der)
    const id = Array.from(new Uint8Array(hash), (b) => b.toString(16).padStart(2, '0')).join('')
    const signed = ['aico.open.v1', url.host, room, p.device, p.at, p.nonce]
    if (id !== p.device || !(await verify(der, p.sig, signed))) return
    if (!active(grants, id) || Math.abs(Date.now() - p.at) > freshness) return
    const session = {
      host: url.host,
      room,
      device: id,
      nonce: p.nonce,
      publicKey: grant.publicKey,
      seq: 0,
    }
    return { session, grants, proof, at: p.at }
  } catch {
    return
  }
}

export default {
  async fetch(request, env) {
    const auth = await authenticate(request, env)
    if (!auth) return deny()
    // Forward only the protocol headers. No client cookies or credentials.
    return env.ROOMS.getByName(auth.session.room).fetch(
      new Request(request.url, {
        headers: { Upgrade: 'websocket', 'X-Aico-Proof': auth.proof },
      }),
    )
  },
}

function current(ws, grants) {
  if (ws.readyState !== 1) return
  const s = ws.deserializeAttachment()
  if (s?.publicKey && active(grants, s.device)?.publicKey === s.publicKey) return s
  ws.close(4003, 'Grant expired or revoked')
}

async function pulse(message, s, grant) {
  if (
    typeof message !== 'string' ||
    message.length > maxFrame ||
    utf8.encode(message).length > maxFrame
  )
    return
  try {
    const p = envelope(message, 7)
    if (
      !p ||
      p.device !== s.device ||
      p.nonce !== s.nonce ||
      !Number.isSafeInteger(p.seq) ||
      p.seq < 1 ||
      !(p.tip === null || (typeof p.tip === 'string' && /^[0-9a-f]{40}$/.test(p.tip))) ||
      !Array.isArray(p.members) ||
      p.members.length > grant.authors.length
    )
      return
    const seen = new Set()
    for (const member of p.members) {
      if (
        !Array.isArray(member) ||
        member.length !== 2 ||
        !grant.authors.includes(member[0]) ||
        seen.has(member[0]) ||
        typeof member[1] !== 'boolean'
      )
        return
      seen.add(member[0])
    }
    const signed = [
      'aico.pulse.v1',
      s.host,
      s.room,
      p.device,
      p.at,
      p.nonce,
      p.seq,
      p.tip,
      p.members,
    ]
    if (await verify(bytes(atob(s.publicKey)), p.sig, signed)) return p
  } catch {
    return
  }
}

export class TeamRoom {
  constructor(ctx, env) {
    this.ctx = ctx
    this.env = env
  }

  async fetch(request) {
    const auth = await authenticate(request, this.env)
    if (!auth || auth.session.room !== this.ctx.id.name) return deny()
    const { session, grants, at } = auth
    // No await between checking the nonce and accepting the socket. The
    // nonce remains spent until the signed proof can no longer be fresh.
    const sql = this.ctx.storage.sql
    sql.exec(
      'CREATE TABLE IF NOT EXISTS opens (device TEXT, nonce TEXT, expires INTEGER, PRIMARY KEY (device, nonce))',
    )
    sql.exec('DELETE FROM opens WHERE expires < ?', Date.now())
    const inserted = sql.exec(
      'INSERT OR IGNORE INTO opens VALUES (?, ?, ?) RETURNING 1',
      session.device,
      session.nonce,
      at + freshness,
    )
    if (!inserted.toArray().length) return deny()
    for (const ws of this.ctx.getWebSockets()) {
      if (current(ws, grants)?.device === session.device) ws.close(4001, 'Reconnected')
    }
    const [client, server] = Object.values(new WebSocketPair())
    this.ctx.acceptWebSocket(server)
    server.serializeAttachment(session)
    const expiresAt = grants[session.device].expiresAt
    if (expiresAt !== undefined) {
      const due = await this.ctx.storage.getAlarm()
      if (due === null || expiresAt < due) await this.ctx.storage.setAlarm(expiresAt)
    }
    return new Response(null, { status: 101, webSocket: client })
  }

  // Protocol pings do not wake a hibernating room. Close idle peers at the
  // earliest grant expiry, then schedule the next one only if needed.
  async alarm() {
    const grants = roomGrants(this.env, this.ctx.id.name)
    let next = Infinity
    for (const ws of this.ctx.getWebSockets()) {
      const session = current(ws, grants)
      if (session) next = Math.min(next, grants[session.device].expiresAt ?? Infinity)
    }
    if (Number.isFinite(next)) await this.ctx.storage.setAlarm(next)
  }

  async webSocketMessage(ws, message) {
    const room = roomGrants(this.env, ws.deserializeAttachment()?.room)
    const sender = current(ws, room)
    if (!sender) return
    const p = await pulse(message, sender, room[sender.device])
    // Another signed pulse or a reconnect may have completed while verifying.
    const latest = current(ws, room)
    if (!latest) return
    if (!p || Math.abs(Date.now() - p.at) > freshness) return ws.close(4003, 'Invalid pulse')
    if (p.seq <= latest.seq) return
    ws.serializeAttachment({ ...latest, seq: p.seq })
    for (const peer of this.ctx.getWebSockets()) {
      const recipient = current(peer, room)
      if (
        !recipient ||
        recipient.device === sender.device ||
        recipient.host !== sender.host ||
        recipient.room !== sender.room
      )
        continue
      try {
        peer.send(message)
      } catch {
        peer.close()
      }
    }
  }

  webSocketClose(ws, code) {
    if (code !== 1006) ws.close()
  }
}
