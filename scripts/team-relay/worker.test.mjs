import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { after, test } from 'node:test'
import worker, { TeamRoom } from './worker.mjs'

const host = 'relay.example.org'
const hash = (value) => createHash('sha256').update(value).digest('hex')
const room = hash('aico-team-v1:demo:123')
const otherRoom = hash('aico-team-v1:demo:124')
const nonce = () => randomBytes(16).toString('hex')

function identity(author) {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const der = publicKey.export({ type: 'spki', format: 'der' })
  const device = hash(der)
  const signature = (data) =>
    sign(null, Buffer.from(JSON.stringify(data)), privateKey).toString('base64url')
  return {
    device,
    grant: { publicKey: der.toString('base64'), authors: [author] },
    proof(id, changes = {}) {
      const p = { device, at: Date.now(), nonce: nonce(), ...changes }
      p.sig = signature(['aico.open.v1', host, id, p.device, p.at, p.nonce])
      return p
    },
    pulse(c, changes = {}) {
      const p = {
        device,
        at: Date.now(),
        nonce: c.nonce,
        seq: 1,
        tip: 'a'.repeat(40),
        members: [[author, true]],
        ...changes,
      }
      p.sig = signature([
        'aico.pulse.v1',
        host,
        c.room,
        p.device,
        p.at,
        p.nonce,
        p.seq,
        p.tip,
        p.members,
      ])
      return JSON.stringify(p)
    },
  }
}

const alice = identity('alice')
const bob = identity('bob')
const outsider = identity('outsider')

// Node has no WebSocketPair or 101 Response. Only stub the Workers transport
// and storage adapter. The worker uses real WebCrypto and in-memory SQLite.
class Socket {
  readyState = 1
  messages = []
  send(text) {
    this.messages.push(text)
  }
  close() {
    this.readyState = 2
  }
  serializeAttachment(data) {
    this.attachment = structuredClone(data)
  }
  deserializeAttachment() {
    return structuredClone(this.attachment)
  }
}

const NativeResponse = globalThis.Response
globalThis.Response = class {
  constructor(_body, init) {
    this.status = init.status
    this.webSocket = init.webSocket
  }
}
globalThis.WebSocketPair = class {
  1 = new Socket()
  0 = { server: this[1] }
}
after(() => {
  globalThis.Response = NativeResponse
  delete globalThis.WebSocketPair
})

function request(id, proof) {
  const header = Buffer.from(JSON.stringify(proof)).toString('base64url')
  return new Request(`https://${host}/v1/${id}`, {
    headers: { Upgrade: 'websocket', 'X-Aico-Proof': header },
  })
}

function fixture(t) {
  const grants = {
    [room]: { [alice.device]: { ...alice.grant }, [bob.device]: { ...bob.grant } },
    [otherRoom]: { [alice.device]: { ...alice.grant } },
  }
  const rooms = new Map()
  function getByName(name) {
    if (!rooms.has(name)) {
      const db = new DatabaseSync(':memory:')
      t.after(() => db.close())
      const sql = {
        exec(query, ...params) {
          const rows = db.prepare(query).all(...params)
          return { toArray: () => rows }
        },
      }
      const sockets = []
      let expiry = null
      const ctx = {
        id: { name },
        storage: {
          sql,
          getAlarm: () => expiry,
          setAlarm: (at) => {
            expiry = at
          },
        },
        acceptWebSocket: (ws) => sockets.push(ws),
        getWebSockets: () => sockets.slice(),
      }
      // Recreate the object on every event, as if hibernated in between.
      rooms.set(name, {
        fetch: (req) => new TeamRoom(ctx, env).fetch(req),
        message: (ws, data) => new TeamRoom(ctx, env).webSocketMessage(ws, data),
        close: (ws, code) => new TeamRoom(ctx, env).webSocketClose(ws, code),
        expiry: () => expiry,
        alarm: () => {
          expiry = null
          return new TeamRoom(ctx, env).alarm()
        },
      })
    }
    return rooms.get(name)
  }
  const env = {
    get GRANTS() {
      return JSON.stringify(grants)
    },
    ROOMS: { getByName },
  }
  const fetch = (req) => worker.fetch(req, env)
  async function open(user, id = room, proof = user.proof(id)) {
    const response = await fetch(request(id, proof))
    assert.equal(response.status, 101)
    const socket = response.webSocket.server
    return {
      room: id,
      nonce: proof.nonce,
      socket,
      send: (data) => rooms.get(id).message(socket, data),
    }
  }
  return { grants, rooms, fetch, open }
}

test('rejects bad routes and proofs before reaching any Durable Object', async (t) => {
  const { fetch, rooms, grants } = fixture(t)
  const proof = alice.proof(room)
  const valid = request(room, proof)
  const variants = [
    new Request(valid.url),
    new Request(valid.url, { headers: { Upgrade: 'websocket', 'X-Aico-Proof': '!' } }),
    new Request(valid, { method: 'POST' }),
    new Request(`${valid.url}?token=extra`, valid),
    new Request(valid.url.replace('https:', 'http:'), valid),
    new Request(valid.url.replace(host, 'another.example.org'), valid),
    request(otherRoom, proof),
    request(otherRoom, bob.proof(otherRoom)),
    request(room, outsider.proof(room)),
    request(room, outsider.proof(room, { device: alice.device })),
    request(room, alice.proof(room, { at: Date.now() - 61_000 })),
    request(room, alice.proof(room, { at: Date.now() + 90_000 })),
    request(room, alice.proof(room, { nonce: 'bad' })),
    request(room, { ...proof, nonce: nonce() }),
    request(room, { ...proof, command: 'launch' }),
  ]
  for (const req of variants) assert.equal((await fetch(req)).status, 403)
  grants[room][alice.device].expiresAt = Date.now()
  assert.equal((await fetch(valid)).status, 403)
  grants[room][alice.device] = bob.grant
  assert.equal((await fetch(request(room, bob.proof(room, { device: alice.device })))).status, 403)
  assert.equal(rooms.size, 0)
})

test('replay is blocked across reconnect and hibernation, including a concurrent upgrade', async (t) => {
  const { open, fetch } = fixture(t)
  const proof = alice.proof(room)
  const a = await open(alice, room, proof)
  const b = await open(bob)
  assert.equal((await fetch(request(room, proof))).status, 403)
  const pulse = alice.pulse(a)
  await Promise.all([a.send(pulse), a.send(pulse)])
  await a.send(pulse)
  assert.deepEqual(b.socket.messages, [pulse])
  const next = alice.proof(room)
  const responses = await Promise.all([fetch(request(room, next)), fetch(request(room, next))])
  assert.deepEqual(responses.map((r) => r.status).sort(), [101, 403])
  assert.equal(a.socket.readyState, 2)
  await a.send(alice.pulse(a, { seq: 2 }))
  assert.deepEqual(b.socket.messages, [pulse])
})

test('only other devices in this repository get the signed text unchanged', async (t) => {
  const { open, rooms } = fixture(t)
  const a = await open(alice)
  const b = await open(bob)
  const other = await open(alice, otherRoom)
  const change = bob.pulse(b, { members: [['bob', false]] })
  const leave = bob.pulse(b, { seq: 3, tip: null, members: [] })
  await b.send(change)
  await b.send(leave)
  await b.send(bob.pulse(b, { seq: 2 }))
  rooms.get(room).close(a.socket, 1000)
  assert.equal(a.socket.readyState, 2)
  await b.send(bob.pulse(b, { seq: 4 }))
  assert.deepEqual(a.socket.messages, [change, leave])
  assert.deepEqual(b.socket.messages, [])
  assert.deepEqual(other.socket.messages, [])
})

test('rejects binary, oversized, stale, forged and content-bearing frames', async (t) => {
  const { open } = fixture(t)
  const b = await open(bob)
  const malformed = [
    () => new ArrayBuffer(1),
    () => '{',
    () => 'null',
    (a) => alice.pulse(a) + ' '.repeat(8192),
    (a) => alice.pulse(a).replace('"seq":1', '"seq":42,"seq":1'),
    (a) => alice.pulse(a).replace('true', 'false'),
    (a) => outsider.pulse(a, { device: alice.device, members: [] }),
    (a) => alice.pulse({ ...a, room: otherRoom }),
    ...[
      { device: bob.device },
      { nonce: nonce() },
      { seq: 0 },
      { seq: 1.5 },
      { at: Date.now() - 61_000 },
      { at: Date.now() + 90_000 },
      { tip: 'bad' },
      { command: 'start' },
      { text: 'hello' },
      { files: [] },
      { members: [['bob', true]] },
      { members: [['alice', 'yes']] },
      { members: [['alice', false, 'focus']] },
      {
        members: [
          ['alice', true],
          ['alice', false],
        ],
      },
    ].map((changes) => (a) => alice.pulse(a, changes)),
  ]
  for (const invalid of malformed) {
    const a = await open(alice)
    await a.send(invalid(a))
    assert.equal(a.socket.readyState, 2)
    assert.deepEqual(b.socket.messages, [])
  }
})

test('expiry, key replacement and revocation stop both sending and receiving', async (t) => {
  for (const change of [{ expiresAt: Date.now() }, { publicKey: outsider.grant.publicKey }, null]) {
    for (const sender of [true, false]) {
      const { open, grants } = fixture(t)
      const a = await open(alice)
      const b = await open(bob)
      if (change) Object.assign(grants[room][alice.device], change)
      else delete grants[room][alice.device]
      if (sender) await a.send(alice.pulse(a))
      else await b.send(bob.pulse(b))
      assert.equal(a.socket.readyState, 2)
      assert.deepEqual(a.socket.messages, [])
      assert.deepEqual(b.socket.messages, [])
    }
  }
})

test('devices sharing an author stay separate and expire even when idle', async (t) => {
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const { grants, rooms, open } = fixture(t)
  const laptop = identity('alice')
  grants[room][alice.device].expiresAt = now + 120_000
  grants[room][laptop.device] = { ...laptop.grant, expiresAt: now + 60_000 }
  const a = await open(alice)
  const r = rooms.get(room)
  assert.equal(r.expiry(), now + 120_000)
  const l = await open(laptop)
  const pulse = laptop.pulse(l)
  await l.send(pulse)
  assert.deepEqual(a.socket.messages, [pulse])
  assert.equal(r.expiry(), now + 60_000)
  now += 60_000
  await r.alarm()
  assert.equal(l.socket.readyState, 2)
  assert.equal(a.socket.readyState, 1)
  assert.equal(r.expiry(), now + 60_000)
  now += 60_000
  await r.alarm()
  assert.equal(a.socket.readyState, 2)
  assert.equal(r.expiry(), null)
})

test('caps otherwise valid pulses at 8 KiB and does not schedule permanent grants', async (t) => {
  const { grants, rooms, open } = fixture(t)
  const authors = Array.from({ length: 120 }, (_, i) => 'a'.repeat(60) + i)
  grants[room][alice.device].authors = authors
  const a = await open(alice)
  const b = await open(bob)
  const members = authors.map((author) => [author, true])
  const below = alice.pulse(a, { members: members.slice(0, 100) })
  const above = alice.pulse(a, { seq: 2, members })
  assert.ok(below.length <= 8192 && above.length > 8192)
  await a.send(below)
  await a.send(above)
  assert.deepEqual(b.socket.messages, [below])
  assert.equal(a.socket.readyState, 2)
  assert.equal(rooms.get(room).expiry(), null)
})
