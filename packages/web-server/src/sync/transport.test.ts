// The sync transport on real (temp) unix sockets: the listener, the client, the
// pull loop and blob copy, with two hosts in one process. No timers: the loop
// is driven by calling `run()`, with fake clocks for the hosts.

import { mkdirSync, mkdtempSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { createServer as createHttpServer, request, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PEER_LOCAL_HEADER } from '@aico/fleet/peer-http'
import { FLEET_PEER_HEADER } from '@aico/fleet/trust'
import { blobPath, hasBlob, putOriginal, putVariant, readBlob, sha256 } from '@aico/notes/blobs'
import { NOTIFY_SCHEMA_VERSION, NotifyStore } from '@aico/notify'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { copyMissingBlobs, removeUnreferenced } from './blobs'
import {
  changesSince,
  createCollaboratorWebFilter,
  pullSet,
  readPeer,
  resolvePeerDatabases,
  type SyncDatabase,
  serveHello,
} from './engine'
import { type Host, Link, openHost, settle } from './harness'
import { type LoopSyncPeer, SyncLoop } from './loop'
import { type Peer, unixPeer } from './peer'
import { NOTIFY_SYNC_TABLES } from './registry'
import { createSyncServer, listenUnix } from './server'
import {
  allowedDatabasesForPeer,
  buildSyncPeerPolicies,
  coordinationAccess,
  discoverSyncPeers,
  resolvePeerRowFilter,
} from './start'

it('discovers approved incoming hubs without registering a second terminal host', () => {
  const policies = new Map([
    ['collab-mac', { name: 'collab-mac', peerHub: true, role: 'collaborator' as const }],
    ['collab-other', { name: 'collab-other', peerHub: true }],
    ['ordinary', { name: 'ordinary', role: 'worker' as const }],
  ])
  expect(discoverSyncPeers('', policies, '/tmp/sync.sock').map((p) => p.name)).toEqual([
    'collab-mac',
  ])
  const registered = JSON.stringify([{ name: 'collab-mac', sync: '/tmp/peer.sock' }])
  expect(discoverSyncPeers(registered, policies, '/tmp/sync.sock')).toHaveLength(1)
})

const DAY = 86_400_000
let root: string
let doors: Door[]

interface Door {
  host: Host
  blobs: string
  socket: string
  server: Server
  loop: SyncLoop
  nudges: number
  logs: string[]
  /** Replaces the peer a door pulls from (to corrupt a download, say). */
  wrap?: (peer: Peer) => Peer
}

/** A whole host on its own socket, pulling from `peerSocket` (set later: the two need each other's path). */
async function door(
  name: string,
  peerSocket: () => string | null,
  options: { schema?: number; build?: string; fleetPeer?: string; notify?: NotifyStore } = {},
): Promise<Door> {
  const host = openHost(name)
  const blobs = join(root, `${name}-blobs`)
  const socket = join(root, `${name}.sock`)
  const self: Door = { host, blobs, socket, nudges: 0, logs: [] } as unknown as Door
  const notify = options.notify && {
    ...options.notify.syncParts(),
    set: 'notify',
    tables: NOTIFY_SYNC_TABLES,
    schemaVersion: () => NOTIFY_SCHEMA_VERSION,
  }
  const handles = [host.handles.notes, host.handles.web, ...(notify ? [notify] : [])]
  const databases = options.fleetPeer
    ? resolvePeerDatabases({ name: options.fleetPeer, role: 'full' })
    : undefined
  if (options.schema !== undefined)
    for (const handle of handles) handle.schemaVersion = () => options.schema as number
  self.server = createSyncServer({
    hostName: name,
    buildId: options.build,
    allowedDatabases: databases
      ? (peer) => (peer === options.fleetPeer ? databases : [])
      : undefined,
    handles,
    blobsDir: blobs,
    now: host.clock.now,
    nudged: () => {
      self.nudges += 1
    },
  })
  await listenUnix(self.server, socket)
  self.loop = new SyncLoop({
    notes: host.handles.notes,
    web: host.handles.web,
    notify,
    blobsDir: blobs,
    peers: () => {
      const path = peerSocket()
      return path ? [{ name: options.fleetPeer ?? 'peer', socket: path, databases }] : []
    },
    connect: (peer) => {
      const link = unixPeer(peer.socket, { idleMs: 2_000, fleetPeer: options.fleetPeer })
      return self.wrap ? self.wrap(link) : link
    },
    now: host.clock.now,
    tombstoneMs: 180 * DAY,
    maxAheadMs: DAY,
    buildId: options.build,
    blobGraceMs: 7 * DAY,
    intervalMs: 60_000,
    watchMs: 1_000,
    log: (message) => self.logs.push(message),
  })
  doors.push(self)
  return self
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'aico-sx-'))
  doors = []
})
afterEach(() => {
  for (const d of doors) {
    d.server.close()
    d.server.closeAllConnections()
    d.host.notes.close()
    d.host.web.close()
  }
  rmSync(root, { recursive: true, force: true })
})

const get = (socketPath: string, path: string, method = 'GET', headers?: Record<string, string>) =>
  new Promise<{ status: number; body: string }>((resolve, reject) => {
    const req = request({ socketPath, path, method, headers }, (res) => {
      let body = ''
      res.on('data', (chunk) => {
        body += chunk
      })
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body }))
    })
    req.on('error', reject)
    req.end()
  })

/** Local Unix socket proxy simulating Fleet's authenticated `x-aico-fleet-peer` binding. */
async function fleetAuthProxy(targetSocket: string, authPeer: string, proxySocket: string) {
  const srv = createHttpServer((req, res) => {
    const headers: Record<string, string | string[] | undefined> = { ...req.headers }
    delete headers[FLEET_PEER_HEADER]
    headers[FLEET_PEER_HEADER] = authPeer
    const upstream = request(
      { socketPath: targetSocket, method: req.method, path: req.url, headers, agent: false },
      (upRes) => {
        res.writeHead(upRes.statusCode ?? 502, upRes.headers)
        upRes.pipe(res)
      },
    )
    upstream.on('error', () => {
      res.statusCode = 502
      res.end()
    })
    req.pipe(upstream)
  })
  await listenUnix(srv, proxySocket)
  return srv
}

describe('the sync listener', () => {
  it('serves only /sync/* on a 0600 socket in a 0700 directory', async () => {
    const a = await door('alpha', () => null)
    const dir = join(root, 'run', 'aico')
    const path = join(dir, 'sync.sock')
    const server = createSyncServer({
      hostName: 'alpha',
      buildId: 'b1',
      handles: [a.host.handles.notes],
      blobsDir: a.blobs,
      now: () => 5,
      nudged: () => {},
    })
    await listenUnix(server, path)
    try {
      expect(statSync(path).mode & 0o777).toBe(0o600)
      expect(statSync(dir).mode & 0o777).toBe(0o700)
      expect(JSON.parse((await get(path, '/sync/hello')).body)).toMatchObject({
        host: 'alpha',
        now: 5,
        build_id: 'b1',
      })
      expect((await get(path, '/api/captures')).status).toBe(404)
      expect((await get(path, '/sync/changes?set=nope&since=0&limit=5')).status).toBe(400)
      expect((await get(path, '/sync/blob/not-a-hash')).status).toBe(400)
      expect((await get(path, `/sync/blob/${'a'.repeat(64)}`)).status).toBe(404)
      expect((await get(path, '/sync/hello', 'POST')).status).toBe(405)
    } finally {
      server.close()
    }
  })

  it('serves a blob and its variants, and takes a nudge', async () => {
    const a = await door('alpha', () => null)
    const bytes = Buffer.from('photo bytes')
    const hash = await putOriginal(a.blobs, bytes)
    await putVariant(a.blobs, hash, 'thumb', Buffer.from('tiny'))
    const peer = unixPeer(a.socket, { idleMs: 2_000 })
    expect((await peer.blob(hash, 'original'))?.toString()).toBe('photo bytes')
    expect((await peer.blob(hash, 'thumb'))?.toString()).toBe('tiny')
    expect(await peer.blob(hash, 'preview')).toBeNull()
    await peer.nudge()
    expect(a.nudges).toBe(1)
  })

  it('replaces a stale socket file and refuses to replace anything else', async () => {
    const a = await door('alpha', () => null)
    const make = () =>
      createSyncServer({
        hostName: 'alpha',
        handles: [a.host.handles.notes],
        blobsDir: a.blobs,
        now: () => 1,
        nudged: () => {},
      })
    const path = join(root, 'again.sock')
    const first = make()
    await listenUnix(first, path)
    const second = make()
    await listenUnix(second, path) // the file is replaced, not an EADDRINUSE
    expect((await get(path, '/sync/hello')).status).toBe(200)
    first.close()
    second.close()
    const file = join(root, 'plain')
    writeFileSync(file, 'not a socket')
    await expect(listenUnix(make(), file)).rejects.toThrow(/non-socket/)
  })

  it('requires a current paired collaborator and shared web project for coordination', async () => {
    const a = await door('alpha', () => null)
    const peer = 'collab-mac'
    const hosted = 'collab-guest'
    const email = 'collaborator@example.org'
    const permissions = {
      projects: ['shared'],
      hosts: [a.host.name, hosted],
      linkPeerHub: true,
      interactiveTerminals: false,
      managePreviews: false,
      yourSessionsByProject: {} as Record<string, 'watch'>,
    }
    const usersConfig = {
      dedicatedHosts: {} as Record<string, string>,
      users: [
        { email: 'owner@example.org', name: 'Owner', role: 'owner' as const },
        { email, name: 'Partner', role: 'collaborator' as const, permissions },
      ],
    }
    a.host.web.createCollabInvite({
      id: 'mac-invite',
      email,
      name: 'Partner',
      role: 'collaborator',
      permissionsJson: JSON.stringify(permissions),
      deviceSlug: 'mac',
      domainMode: 'host',
      expiresAt: '2027-01-01T00:00:00.000Z',
    })
    const socket = join(root, 'access.sock')
    const tetherSocket = join(root, 'tether.sock')
    const target = '1234abcd'
    const session = {
      id: target,
      projectId: 'shared',
      status: 'running',
      host: '',
      available: true,
    }
    const tether = createHttpServer((req, res) => {
      if (req.headers[PEER_LOCAL_HEADER] !== '1' || req.url !== '/v1/sessions/' + target)
        res.statusCode = 404
      res.end(JSON.stringify(session))
    })
    await listenUnix(tether, tetherSocket)
    let web = true
    const server = createSyncServer({
      hostName: a.host.name,
      handles: [a.host.handles.web],
      blobsDir: a.blobs,
      now: a.host.clock.now,
      nudged: () => {},
      requireAuthenticatedPeer: false,
      coordinationAccess: (name, project, widget) =>
        coordinationAccess(
          {
            peerName: name,
            localHostName: a.host.name,
            peerPolicy: {
              name,
              role: name === peer ? 'collaborator' : name === hosted ? 'worker' : 'full',
              databases: web ? ['web'] : [],
            },
            store: a.host.web,
            usersConfig,
            tetherSocket,
            idleMs: 2_000,
          },
          project,
          widget,
        ),
    })
    await listenUnix(server, socket)
    const path = '/sync/coordination-access?project='
    const check = (project = 'shared', who = peer) =>
      get(socket, path + project, 'GET', { [FLEET_PEER_HEADER]: who })
    try {
      expect((await check()).status).toBe(403)
      a.host.web.updateCollabInvite('mac-invite', { enrolled_device: 'mac', status: 'paired' })
      expect((await get(socket, path + 'shared&peer=' + peer)).status).toBe(403)
      expect((await check('shared&peer=other')).status).toBe(403)
      expect((await check('shared', 'personal')).status).toBe(403)
      expect((await check('other')).status).toBe(403)
      expect((await check('shared&project=other')).status).toBe(403)
      expect((await check('shared%20')).status).toBe(403)
      const allowed = await check()
      expect(allowed.status).toBe(200)
      expect(JSON.parse(allowed.body)).toEqual({ allowed: true })
      const incoming = 'shared&target=' + target
      expect((await check('shared&target=')).status).toBe(403)
      expect((await check(incoming)).status).toBe(403)
      permissions.yourSessionsByProject.shared = 'watch'
      expect((await check(incoming)).status).toBe(200)
      expect((await check(incoming, hosted)).status).toBe(403)
      usersConfig.dedicatedHosts[hosted] = email
      expect((await check(incoming, hosted)).status).toBe(200)
      expect((await check('shared&target=abcddcba', hosted)).status).toBe(403)
      session.projectId = 'private'
      expect((await check(incoming, hosted)).status).toBe(403)
      session.projectId = 'shared'
      session.host = 'another'
      expect((await check(incoming)).status).toBe(403)
      session.host = ''
      permissions.yourSessionsByProject = {}
      expect((await check(incoming, hosted)).status).toBe(403)
      a.host.web.setSessionOwner(target, email, 'Partner')
      expect((await check(incoming, hosted)).status).toBe(200)
      permissions.hosts = [hosted]
      expect((await check(incoming, hosted)).status).toBe(403)
      permissions.hosts.push(a.host.name)
      web = false
      expect((await check()).status).toBe(403)
      web = true
      permissions.projects = ['other']
      expect((await check()).status).toBe(403)
      expect((await check('other')).status).toBe(200)
      permissions.linkPeerHub = false
      expect((await check('other')).status).toBe(403)
    } finally {
      tether.close()
      tether.closeAllConnections()
      server.close()
      server.closeAllConnections()
    }
  })
})

describe('two hosts over sockets', () => {
  it('resumes personal sync when Fleet names differ from stored hub names', async () => {
    const toGem = join(root, 'to-gem.sock')
    const toWs = join(root, 'to-workstation.sock')
    const wsNotify = new NotifyStore(':memory:', { hostName: 'workstation' })
    const gemNotify = new NotifyStore(':memory:', { hostName: 'gem' })
    const ws = await door('workstation', () => toGem, { fleetPeer: 'aico', notify: wsNotify })
    const gem = await door('gem', () => toWs, { fleetPeer: 'davion-sidarli', notify: gemNotify })
    const wsProxy = await fleetAuthProxy(ws.socket, 'aico', toWs)
    const gemProxy = await fleetAuthProxy(gem.socket, 'davion-sidarli', toGem)
    try {
      // Resume a real nonzero cursor on both sides, recorded under the original Aico names.
      ws.host.web.saveOwnerBilling('reserve', 10)
      gem.host.notes.notes.create({ title: 'Already synced' })
      await settle(ws.host, gem.host, new Link())
      const wsId = ws.host.handles.web.meta('db_id')
      const gemId = gem.host.handles.notes.meta('db_id')
      const cursor = readPeer(gem.host.handles.web, 'workstation')?.cursor
      expect(cursor).toBeGreaterThan(0)

      expect((await get(toGem, '/sync/hello')).status).toBe(200)
      expect((await get(toGem, '/sync/hello?peer=workstation')).status).toBe(403)
      expect((await get(toWs, '/sync/changes?set=web&since=0&limit=1&peer=gem')).status).toBe(403)
      expect((await get(toWs, '/sync/nudge?peer=gem', 'POST')).status).toBe(403)
      const impersonator = unixPeer(toGem, { idleMs: 2_000, fleetPeer: 'collab-other' })
      await expect(impersonator.hello('workstation')).rejects.toThrow(/does not match/)
      const wrongHost = unixPeer(toGem, { idleMs: 2_000, fleetPeer: 'davion-sidarli' })
      await expect(wrongHost.hello('workstation')).rejects.toThrow(/does not match/)
      const result = await pullSet(ws.host.handles.web, unixPeer(toGem, { idleMs: 2_000 }))
      expect(result, result.error).toMatchObject({ status: 'ok', host: 'gem' })

      ws.host.web.upsertProjectSettings('seeyousunday', {
        enabled: true,
        activeMode: 'codex',
        billingEnabled: true,
        billingClient: 'Synthetic client',
        billingBaseRateCents: 12000,
      })
      ws.host.web.saveOwnerBilling('reserve', 25)
      wsNotify.markAllRead(1234)
      const hash = await putOriginal(gem.blobs, Buffer.from('photo'))
      await putVariant(gem.blobs, hash, 'thumb', Buffer.from('tiny'))
      gem.host.notes.insertCapture({
        clientId: 'photo',
        kind: 'image',
        name: 'a.jpg',
        mime: 'image/jpeg',
        size: 5,
        hash,
      })

      await gem.loop.run()
      expect(gem.loop.status()).toMatchObject([
        {
          name: 'davion-sidarli',
          host: 'workstation',
          state: 'ok',
          databases: ['web', 'notes', 'notify'],
        },
      ])
      expect(ws.host.handles.web.meta('db_id')).toBe(wsId)
      expect(ws.host.handles.web.meta('served:gem')).toBe(String(cursor))
      expect(ws.host.handles.web.meta('handed:gem')).toBe(ws.host.handles.web.meta('seq'))
      expect(ws.host.handles.web.meta('handed:aico')).toBeNull()
      expect(readPeer(gem.host.handles.web, 'davion-sidarli')).toBeNull()
      expect(gem.host.web.getProjectSettings('seeyousunday')).toMatchObject({
        billing_enabled: true,
        billing_client: 'Synthetic client',
        billing_base_rate_cents: 12000,
      })
      expect(gem.host.web.ownerBilling('reserve')).toBe('25')
      expect(gemNotify.readMarks().readAllAt).toBe(1234)
      gemNotify.markAllRead(2345)
      ws.loop.watch()
      await ws.loop.run()
      expect(ws.loop.status()).toMatchObject([{ name: 'aico', host: 'gem', state: 'ok' }])
      expect(gem.nudges).toBe(1)
      expect(gem.host.handles.notes.meta('db_id')).toBe(gemId)
      expect(gem.host.handles.notes.meta('handed:davion-sidarli')).toBeNull()
      expect(gem.host.handles.notes.meta('handed:workstation')).toBe(
        gem.host.handles.notes.meta('seq'),
      )
      expect(wsNotify.readMarks().readAllAt).toBe(2345)
      expect(hasBlob(ws.blobs, hash)).toBe(true)
      expect((await readBlob(ws.blobs, hash, 'thumb'))?.toString()).toBe('tiny')
      for (const socket of [toWs, toGem]) {
        const hello = await unixPeer(socket, { idleMs: 2_000 }).hello()
        expect(hello.sets).toMatchObject({
          web: { schema_version: ws.host.handles.web.schemaVersion() },
          notes: { schema_version: ws.host.handles.notes.schemaVersion() },
          notify: { schema_version: NOTIFY_SCHEMA_VERSION },
        })
      }
    } finally {
      for (const proxy of [wsProxy, gemProxy]) {
        proxy.close()
        proxy.closeAllConnections()
      }
      wsNotify.close()
      gemNotify.close()
    }
  })

  it('does not present a saved cursor to an older listener using the wrong namespace', async () => {
    const ws = await door('workstation', () => null)
    const gem = await door('gem', () => null)
    gem.host.web.saveOwnerBilling('reserve', 10)
    await settle(ws.host, gem.host, new Link())
    const before = readPeer(ws.host.handles.web, 'gem')
    expect(before?.cursor).toBeGreaterThan(0)
    const requests: string[] = []
    const legacy = createHttpServer((req, res) => {
      requests.push(req.url ?? '')
      res.end(JSON.stringify(serveHello([gem.host.handles.web], 'gem', gem.host.clock.now())))
    })
    const path = join(root, 'legacy.sock')
    await listenUnix(legacy, path)
    try {
      const result = await pullSet(ws.host.handles.web, unixPeer(path, { idleMs: 2_000 }))
      expect(result.status).toBe('unreachable')
      expect(requests).toEqual(['/sync/hello'])
      expect(readPeer(ws.host.handles.web, 'gem')).toEqual(before)
    } finally {
      legacy.close()
      legacy.closeAllConnections()
    }
  })

  it('converge after an edit on each side, copy a photo, and retry a corrupted download', async () => {
    let bSocket: string | null = null
    let aSocket: string | null = null
    const a = await door('alpha', () => bSocket)
    const b = await door('beta', () => aSocket)
    aSocket = a.socket
    bSocket = b.socket

    const noteA = a.host.notes.notes.create({ title: 'From alpha' })
    const noteB = b.host.notes.notes.create({ title: 'From beta' })
    const pane = b.host.web.createPane({ projectId: 'aico', name: 'Beta tab', activeMode: 'codex' })
    // A photo on alpha: row, original, thumb.
    const original = Buffer.from('a pretend jpeg')
    const hash = await putOriginal(a.blobs, original)
    await putVariant(a.blobs, hash, 'thumb', Buffer.from('thumb'))
    a.host.notes.insertCapture({
      clientId: 'c1',
      kind: 'image',
      name: 'p.jpg',
      mime: 'image/jpeg',
      size: original.length,
      hash,
    })
    // beta's first download of the original is damaged.
    let damaged = 0
    b.wrap = (peer) => ({
      ...peer,
      async blob(want, variant) {
        const bytes = await peer.blob(want, variant)
        if (bytes && variant === 'original' && damaged++ === 0) return Buffer.from('garbage')
        return bytes
      },
    })

    await a.loop.run()
    await b.loop.run()
    await a.loop.run()

    expect(b.host.notes.notes.getNote(noteA.id)?.title).toBe('From alpha')
    expect(a.host.notes.notes.getNote(noteB.id)?.title).toBe('From beta')
    expect(a.host.web.listPanes().map((p) => p.id)).toContain(pane.id)
    // The damaged copy was refused, not stored.
    expect(hasBlob(b.blobs, hash)).toBe(false)
    expect(b.logs.some((line) => line.includes('does not match'))).toBe(true)
    expect(b.loop.status()[0]).toMatchObject({ state: 'ok', host: 'alpha' })

    await b.loop.run() // the retry
    expect(hasBlob(b.blobs, hash)).toBe(true)
    expect(sha256((await readBlob(b.blobs, hash)) as Buffer)).toBe(hash)
    expect((await readBlob(b.blobs, hash, 'thumb'))?.toString()).toBe('thumb')
    expect(damaged).toBe(2)
  })

  it('nudges the peer after a local write, so it pulls without waiting', async () => {
    let bSocket: string | null = null
    const a = await door('alpha', () => bSocket)
    const b = await door('beta', () => null)
    bSocket = b.socket
    a.host.notes.notes.create({ title: 'Quick' })
    a.loop.watch() // the poll sees a write no pull explains
    await a.loop.run()
    expect(b.nudges).toBe(1)
    await a.loop.run() // pulling is not a write: no second nudge
    a.loop.watch()
    await a.loop.run()
    expect(b.nudges).toBe(1)
    b.host.notes.notes.create({ title: 'Back' })
    await a.loop.run() // alpha applies it: still not alpha's own write
    a.loop.watch()
    await a.loop.run()
    expect(b.nudges).toBe(1)
  })

  it('flags a peer on a different build, and not one on the same build', async () => {
    let peerSocket: string | null = null
    const a = await door('alpha', () => peerSocket, { build: 'b1' })
    const b = await door('beta', () => null, { build: 'b2' })
    peerSocket = b.socket
    await a.loop.run()
    expect(a.loop.status()[0]).toMatchObject({ state: 'ok', buildMismatch: true })
    const c = await door('gamma', () => null, { build: 'b1' })
    peerSocket = c.socket
    await a.loop.run()
    expect(a.loop.status()[0]).toMatchObject({ state: 'ok', buildMismatch: false })
  })

  it('skips a peer that is down without a word, and a schema mismatch pauses only sync', async () => {
    let peerSocket: string | null = join(root, 'nobody.sock')
    const a = await door('alpha', () => peerSocket)
    a.host.notes.notes.create({ title: 'Local' })
    await a.loop.run()
    expect(a.loop.status()).toMatchObject([{ name: 'peer', state: 'down', lastSyncAt: null }])
    expect(a.logs.filter((line) => line.startsWith('peer'))).toEqual([])

    const b = await door('beta', () => null, { schema: 99 })
    peerSocket = b.socket
    await a.loop.run()
    const status = a.loop.status()[0]
    expect(status?.state).toBe('paused')
    expect(status?.reason).toMatch(/different databases/)
    // Local use goes on.
    const note = a.host.notes.notes.create({ title: 'Still works' })
    expect(a.host.notes.notes.getNote(note.id)?.title).toBe('Still works')
  })

  it('reports an unlisted peer as waiting, and lists none when no host syncs', async () => {
    const a = await door('alpha', () => join(root, 'x.sock'))
    expect(a.loop.status()).toMatchObject([{ name: 'peer', state: 'waiting' }])
    const none = await door('beta', () => null)
    expect(none.loop.status()).toEqual([])
  })
})

describe('daily cleanup', () => {
  it('uses the saved acknowledgement for a Fleet peer even before its first hello', async () => {
    const ws = await door('workstation', () => join(root, 'offline.sock'), { fleetPeer: 'aico' })
    const gem = await door('gem', () => null)
    const notes = ws.host.notes.notes
    const pulled = notes.create({ title: 'Pulled' })
    notes.remove(pulled.id)
    await settle(ws.host, gem.host, new Link())
    const pending = notes.create({ title: 'Pending' })
    notes.remove(pending.id)
    ws.host.clock.advance(181 * DAY)
    await ws.loop.run()
    expect(notes.getNote(pulled.id, true)).toBeNull()
    expect(notes.getNote(pending.id, true)?.deleted).toBe(1)
  })

  it('removes tombstones and blobs nothing names once, after the grace period', async () => {
    const a = await door('alpha', () => null)
    const keep = await putOriginal(a.blobs, Buffer.from('kept'))
    const orphan = await putOriginal(a.blobs, Buffer.from('orphan'))
    const fresh = await putOriginal(a.blobs, Buffer.from('fresh orphan'))
    a.host.notes.insertCapture({
      clientId: 'c',
      kind: 'image',
      name: 'k.jpg',
      mime: 'image/jpeg',
      size: 4,
      hash: keep,
    })
    const old = new Date(a.host.clock.now() - 8 * DAY)
    for (const hash of [keep, orphan]) utimesSync(blobPath(a.blobs, hash), old, old)
    mkdirSync(join(a.blobs, 'zz'), { recursive: true })

    await a.loop.run()
    expect(hasBlob(a.blobs, keep)).toBe(true)
    expect(hasBlob(a.blobs, orphan)).toBe(false)
    expect(hasBlob(a.blobs, fresh)).toBe(true) // inside the grace period
    expect(a.logs.at(-1)).toMatch(/cleanup:/)

    const before = a.logs.length
    await a.loop.run() // not again the same day
    expect(a.logs).toHaveLength(before)
    a.host.clock.advance(DAY + 1)
    await a.loop.run()
    expect(a.logs.at(-1)).toMatch(/cleanup:/)
  })

  it('keeps a blob a deleted row still names, and drops stale temp files', async () => {
    const a = await door('alpha', () => null)
    const hash = await putOriginal(a.blobs, Buffer.from('deleted but remembered'))
    const { capture } = a.host.notes.insertCapture({
      clientId: 'd',
      kind: 'image',
      name: 'd.jpg',
      mime: 'image/jpeg',
      size: 4,
      hash,
    })
    a.host.notes.tombstoneCapture(capture.id)
    const temp = `${blobPath(a.blobs, hash)}.abc.tmp`
    writeFileSync(temp, 'half')
    const old = new Date(a.host.clock.now() - 30 * DAY)
    for (const path of [temp, blobPath(a.blobs, hash)]) utimesSync(path, old, old)
    const removed = await removeUnreferenced(a.blobs, [a.host.handles.notes], {
      graceMs: 7 * DAY,
      now: a.host.clock.now(),
    })
    expect(removed).toBe(1)
    expect(hasBlob(a.blobs, hash)).toBe(true)
  })

  it('leaves a blob the peer does not have yet for the next pass', async () => {
    const a = await door('alpha', () => null)
    const b = await door('beta', () => null)
    const hash = '9'.repeat(64)
    a.host.notes.insertCapture({
      clientId: 'x',
      kind: 'image',
      name: 'x.jpg',
      mime: 'image/jpeg',
      size: 1,
      hash,
    })
    const copy = await copyMissingBlobs(
      a.host.handles.notes,
      unixPeer(b.socket, { idleMs: 2_000 }),
      a.blobs,
    )
    expect(copy).toEqual({ fetched: 0, mismatched: [], absent: 1 })
  })
})

describe('web-only collab peer sync filter (outbound + inbound)', () => {
  it('resolves collab/WAN peers strictly to web only while allowing explicit personal LAN peers all 3 DBs', () => {
    // Collab/WAN peers ALWAYS cap to ['web'], even if misconfigured with notes/notify or personal/full.
    expect(resolvePeerDatabases({ name: 'collab-nate-mbp', wan: true, peerHub: true })).toEqual([
      'web',
    ])
    expect(
      resolvePeerDatabases({
        name: 'collab-nate-mbp',
        wan: true,
        peerHub: true,
        personal: true,
        role: 'full',
        databases: ['web', 'notes', 'notify'],
      }),
    ).toEqual(['web'])
    expect(resolvePeerDatabases({ name: 'partner-box', wan: true })).toEqual(['web'])
    expect(resolvePeerDatabases({ name: 'partner-box', peerHub: true })).toEqual(['web'])
    expect(resolvePeerDatabases({ name: 'collab-kasadis-gem', role: 'full' })).toEqual(['web'])

    // A collab hub NEVER syncs notes/notify with any peer.
    expect(
      resolvePeerDatabases(
        { name: 'aico', personal: true, role: 'full', databases: ['web', 'notes', 'notify'] },
        { localHostName: 'collab-kasadis-gem' },
      ),
    ).toEqual(['web'])

    // Personal LAN standby peers keep all 3 DBs when explicitly personal/full or configured.
    expect(
      resolvePeerDatabases({ name: 'aico', personal: true }, { localHostName: 'davion-sidarli' }),
    ).toEqual(['web', 'notes', 'notify'])
    expect(
      resolvePeerDatabases({ name: 'aico', role: 'full' }, { localHostName: 'davion-sidarli' }),
    ).toEqual(['web', 'notes', 'notify'])
    expect(
      resolvePeerDatabases(
        { name: 'aico', databases: ['web', 'notes'] },
        { localHostName: 'davion-sidarli' },
      ),
    ).toEqual(['web', 'notes'])

    // Unclassified LAN peer fails closed to ['web']; unknown/null peer gets [].
    expect(
      resolvePeerDatabases({ name: 'random-box' }, { localHostName: 'davion-sidarli' }),
    ).toEqual(['web'])
    expect(resolvePeerDatabases(null)).toEqual([])

    // buildSyncPeerPolicies also detects peerHub: true from hosts.json and non-LAN endpoints.
    const policies = buildSyncPeerPolicies({
      localHostName: 'davion-sidarli',
      hostsText: JSON.stringify([{ name: 'nate-peer', peerHub: true }]),
      pinRoles: new Map([
        ['aico', 'full'],
        ['nate-peer', 'full'],
      ]),
      fleetPeers: [
        { name: 'aico', endpoint: { address: '192.168.86.59', port: 7449 } },
        { name: 'nate-peer', endpoint: { address: '192.168.86.99', port: 7449 } },
        {
          name: 'collab-remote',
          endpoint: { address: '127.0.0.1', port: 17449 },
          wan: true,
          databases: ['web', 'notes', 'notify'],
        },
      ],
    })
    expect(policies.get('aico')).toEqual(['web', 'notes', 'notify'])
    expect(policies.get('nate-peer')).toEqual(['web'])
    expect(policies.get('collab-remote')).toEqual(['web'])

    // Inbound policy helper: named peers get their scope, unknown peers get [], unnamed gets intersection.
    expect(allowedDatabasesForPeer('aico', policies, 'davion-sidarli')).toEqual([
      'web',
      'notes',
      'notify',
    ])
    expect(allowedDatabasesForPeer('collab-remote', policies, 'davion-sidarli')).toEqual(['web'])
    expect(allowedDatabasesForPeer('stranger', policies, 'davion-sidarli')).toEqual([])
    expect(allowedDatabasesForPeer('', policies, 'davion-sidarli')).toEqual(['web'])
  })

  it('enforces web-only sync on both outbound pull and inbound serve, blocking notes/notify/blobs from collab peers', async () => {
    const personal = openHost('davion-sidarli')
    const collab = openHost('collab-nate-mbp')
    const personalBlobs = join(root, 'personal-blobs')
    const collabBlobs = join(root, 'collab-blobs')
    const personalSocket = join(root, 'personal.sock')
    const collabSocket = join(root, 'collab.sock')

    const personalPolicies = new Map<string, SyncDatabase[]>([
      ['collab-nate-mbp', ['web']],
      ['aico', ['web', 'notes', 'notify']],
    ])
    const collabPolicies = new Map<string, SyncDatabase[]>([['davion-sidarli', ['web']]])

    let collabNudges = 0
    const personalServer = createSyncServer({
      hostName: 'davion-sidarli',
      handles: [personal.handles.notes, personal.handles.web],
      blobsDir: personalBlobs,
      now: personal.clock.now,
      nudged: () => {},
      allowedDatabases: (peer) => allowedDatabasesForPeer(peer, personalPolicies, 'davion-sidarli'),
    })
    const collabServer = createSyncServer({
      hostName: 'collab-nate-mbp',
      handles: [collab.handles.notes, collab.handles.web],
      blobsDir: collabBlobs,
      now: collab.clock.now,
      nudged: () => {
        collabNudges += 1
      },
      allowedDatabases: (peer) => allowedDatabasesForPeer(peer, collabPolicies, 'collab-nate-mbp'),
    })

    await listenUnix(personalServer, personalSocket)
    await listenUnix(collabServer, collabSocket)
    const personalViaCollabProxy = join(root, 'personal-as-collab.sock')
    const collabViaPersonalProxy = join(root, 'collab-as-personal.sock')
    const proxyToPersonal = await fleetAuthProxy(
      personalSocket,
      'collab-nate-mbp',
      personalViaCollabProxy,
    )
    const proxyToCollab = await fleetAuthProxy(
      collabSocket,
      'davion-sidarli',
      collabViaPersonalProxy,
    )
    try {
      // Seed personal note + photo blob + web pane on personal hub, and collab note + web pane on collab hub.
      const personalNote = personal.notes.notes.create({ title: 'Private Journal' })
      const personalPane = personal.web.createPane({
        projectId: 'seeyousunday',
        name: 'Shared Tab',
        activeMode: 'codex',
      })
      const blobHash = await putOriginal(personalBlobs, Buffer.from('private-receipt-image'))
      personal.notes.insertCapture({
        clientId: 'priv-cap',
        kind: 'image',
        name: 'receipt.jpg',
        mime: 'image/jpeg',
        size: 21,
        hash: blobHash,
      })

      const collabNote = collab.notes.notes.create({ title: 'Nate Private Note' })
      const collabPane = collab.web.createPane({
        projectId: 'seeyousunday',
        name: 'Nate Tab',
        activeMode: 'claude-code',
      })

      const personalLoop = new SyncLoop({
        notes: personal.handles.notes,
        web: personal.handles.web,
        blobsDir: personalBlobs,
        peers: (): LoopSyncPeer[] => [
          { name: 'collab-nate-mbp', socket: collabViaPersonalProxy, databases: ['web'] },
        ],
        connect: (peer) => unixPeer(peer.socket, { idleMs: 2_000 }),
        now: personal.clock.now,
        tombstoneMs: 180 * DAY,
        maxAheadMs: DAY,
        blobGraceMs: 7 * DAY,
        intervalMs: 60_000,
        watchMs: 1_000,
        log: () => {},
      })
      const collabLoop = new SyncLoop({
        notes: collab.handles.notes,
        web: collab.handles.web,
        blobsDir: collabBlobs,
        peers: (): LoopSyncPeer[] => [
          { name: 'davion-sidarli', socket: personalViaCollabProxy, databases: ['web'] },
        ],
        connect: (peer) => unixPeer(peer.socket, { idleMs: 2_000 }),
        now: collab.clock.now,
        tombstoneMs: 180 * DAY,
        maxAheadMs: DAY,
        blobGraceMs: 7 * DAY,
        intervalMs: 60_000,
        watchMs: 1_000,
        log: () => {},
      })

      // Sync both directions: ONLY web rows cross; personal notes & blobs NEVER cross!
      await personalLoop.run()
      await collabLoop.run()
      expect(collab.web.listPanes().map((p) => p.id)).toContain(personalPane.id)
      expect(personal.web.listPanes().map((p) => p.id)).toContain(collabPane.id)
      expect(collab.notes.notes.getNote(personalNote.id)).toBeNull()
      expect(personal.notes.notes.getNote(collabNote.id)).toBeNull()
      expect(hasBlob(collabBlobs, blobHash)).toBe(false)

      // Writing a personal note does NOT nudge the web-only collab peer.
      collabNudges = 0
      personal.notes.notes.create({ title: 'Another Private Note' })
      personalLoop.watch()
      await personalLoop.run()
      expect(collabNudges).toBe(0)

      // #2: Missing authenticated fleet peer header is ALWAYS refused with 403!
      expect((await get(personalSocket, '/sync/hello?peer=aico')).status).toBe(403)
      expect(
        (await get(personalSocket, '/sync/changes?set=notes&since=0&limit=50&peer=aico')).status,
      ).toBe(403)
      expect((await get(personalSocket, `/sync/blob/${blobHash}?peer=aico`)).status).toBe(403)
      expect((await get(personalSocket, '/sync/nudge', 'POST')).status).toBe(403)

      // #2: Collaborator peer spoofing `?peer=aico` while authenticated as `collab-nate-mbp` is refused with 403!
      const collabHdr = { [FLEET_PEER_HEADER]: 'collab-nate-mbp' }
      const aicoHdr = { [FLEET_PEER_HEADER]: 'aico' }
      expect((await get(personalSocket, '/sync/hello?peer=aico', 'GET', collabHdr)).status).toBe(
        403,
      )
      expect(
        (
          await get(
            personalSocket,
            '/sync/changes?set=notes&since=0&limit=50&peer=aico',
            'GET',
            collabHdr,
          )
        ).status,
      ).toBe(403)
      expect(
        (await get(personalSocket, `/sync/blob/${blobHash}?peer=aico`, 'GET', collabHdr)).status,
      ).toBe(403)

      // Inbound enforcement: /sync/hello for collab peer (with or without ?peer) advertises ONLY `web`.
      const helloCollab = JSON.parse(
        (await get(personalSocket, '/sync/hello?peer=collab-nate-mbp', 'GET', collabHdr)).body,
      )
      expect(Object.keys(helloCollab.sets)).toEqual(['web'])
      const helloCollabNoQuery = JSON.parse(
        (await get(personalSocket, '/sync/hello', 'GET', collabHdr)).body,
      )
      expect(Object.keys(helloCollabNoQuery.sets)).toEqual(['web'])

      // Inbound enforcement: misconfigured collab peer attempting to pull notes or blobs gets 403!
      expect(
        (
          await get(
            personalSocket,
            '/sync/changes?set=notes&since=0&limit=50&peer=collab-nate-mbp',
            'GET',
            collabHdr,
          )
        ).status,
      ).toBe(403)
      expect(
        (await get(personalSocket, `/sync/blob/${blobHash}?peer=collab-nate-mbp`, 'GET', collabHdr))
          .status,
      ).toBe(403)
      // Unknown authenticated peer is also refused with 403.
      expect(
        (
          await get(
            personalSocket,
            '/sync/changes?set=notes&since=0&limit=50&peer=stranger',
            'GET',
            {
              [FLEET_PEER_HEADER]: 'stranger',
            },
          )
        ).status,
      ).toBe(403)

      // Personal LAN standby peer (`aico`) with authenticated header is still allowed notes, web, and blobs!
      const helloAico = JSON.parse(
        (await get(personalSocket, '/sync/hello?peer=aico', 'GET', aicoHdr)).body,
      )
      expect(Object.keys(helloAico.sets).sort()).toEqual(['notes', 'web'])
      expect(
        (
          await get(
            personalSocket,
            '/sync/changes?set=notes&since=0&limit=50&peer=aico',
            'GET',
            aicoHdr,
          )
        ).status,
      ).toBe(200)
      expect(
        (await get(personalSocket, `/sync/blob/${blobHash}?peer=aico`, 'GET', aicoHdr)).status,
      ).toBe(200)

      // Outbound engine guard: pullSet refuses disallowed set locally before calling peer.
      const blockedPull = await pullSet(
        collab.handles.notes,
        unixPeer(personalViaCollabProxy, { idleMs: 2_000 }),
        { allowedSets: ['web'] },
      )
      expect(blockedPull.status).toBe('error')
      expect(blockedPull.error).toContain('not allowed')
    } finally {
      proxyToPersonal.close()
      proxyToPersonal.closeAllConnections()
      proxyToCollab.close()
      proxyToCollab.closeAllConnections()
      personalServer.close()
      personalServer.closeAllConnections()
      collabServer.close()
      collabServer.closeAllConnections()
      personal.notes.close()
      personal.web.close()
      collab.notes.close()
      collab.web.close()
    }
  })

  it('binds a joined hub to its pinned issuer aliases and replays skipped reviews when grants change', async () => {
    const guest = openHost('collab-guest')
    const issuer = openHost('collab-issuer')
    const aliases = ['first@example.org', 'second@example.org']
    const users = aliases.map((email) => ({
      email,
      name: 'Remote owner',
      role: 'collaborator' as const,
      permissions: {
        projects: ['shared'],
        hosts: [guest.name],
        viewChanges: true,
        reviewChanges: true,
        interactiveTerminals: false,
        managePreviews: false,
        linkPeerHub: false,
      },
    }))
    const config = {
      users: [{ name: 'Guest', email: 'guest@example.org', role: 'owner' as const }, ...users],
      dedicatedHosts: {} as Record<string, string>,
    }
    const filter = (syncUsers?: string[], peer = issuer.name) =>
      resolvePeerRowFilter({
        peerName: peer,
        set: 'web',
        localHostName: guest.name,
        peerPolicy: {
          name: issuer.name,
          wan: true,
          peerHub: true,
          role: 'collaborator',
          syncUsers,
        },
        store: guest.web,
        usersConfig: config,
      })
    const socket = join(root, 'alias.sock')
    const proxy = join(root, 'alias-proxy.sock')
    const server = createSyncServer({
      hostName: guest.name,
      handles: [guest.handles.web],
      blobsDir: join(root, 'alias-blobs'),
      now: guest.clock.now,
      nudged: () => {},
      allowedDatabases: (peer) => (peer === issuer.name ? ['web'] : []),
      rowFilter: (peer) => filter(aliases, peer),
      team: (peer, id, repo) => ({ peer, id, repo, members: [] }),
    })
    await listenUnix(server, socket)
    const forward = await fleetAuthProxy(socket, issuer.name, proxy)
    try {
      const team = unixPeer(proxy, { idleMs: 2000, fleetPeer: guest.name })
      expect((await get(socket, '/sync/team/shared?repo=12&peer=' + issuer.name)).status).toBe(403)
      expect((await get(proxy, '/sync/team/other?repo=12')).status).toBe(403)
      expect(await team.team('shared', 12)).toEqual({
        peer: issuer.name,
        id: 'shared',
        repo: 12,
        members: [],
      })
      const review = (projectId: string, changeKey: string) =>
        guest.web.setChangeReview({
          projectId,
          changeKey,
          status: 'reviewed',
          note: 'Reviewed',
        })
      review('shared', 'a')
      review('other', 'b')
      guest.web.createPane({ projectId: 'shared', name: 'Hidden', activeMode: 'shell' })
      guest.web.saveOwnerBilling('project-workflow:private', { projectId: 'shared' })
      const rows = (scope: typeof aliases | undefined, name?: string) =>
        changesSince(guest.handles.web, 0, 100, filter(scope, name)).rows
      for (const missing of [undefined, [], ['unknown@example.org'], ['guest@example.org']])
        expect(rows(missing)).toEqual([])
      expect(rows(aliases, 'collab-foreign')).toEqual([])
      config.dedicatedHosts[issuer.name] = 'unrelated@example.org'
      expect(rows(aliases)).toEqual([])
      delete config.dedicatedHosts[issuer.name]
      expect(rows(aliases).map(({ table }) => table)).toEqual(['change_reviews'])

      const pull = (allowedProjects: string[], path = proxy) =>
        pullSet(issuer.handles.web, unixPeer(path, { idleMs: 2_000, fleetPeer: guest.name }), {
          allowedSets: ['web'],
          rowFilter: createCollaboratorWebFilter({ allowedProjects }),
          limit: 1,
        })
      const id = guest.handles.web.meta('db_id')
      expect(await pull([])).toMatchObject({ status: 'ok', applied: 0 })
      expect(await pull(['shared', 'other'])).toMatchObject({ status: 'ok', applied: 1 })
      expect([...issuer.web.listChangeReviews().keys()]).toEqual(['a'])
      users[0].permissions.projects.push('other')
      expect((await pull(['shared', 'other'])).applied).toBe(0)
      // No new edits. The second alias now has the same grant as the first.
      users[1].permissions.projects.push('other')
      expect(await pull(['shared', 'other'])).toMatchObject({ status: 'ok', applied: 1 })
      expect([...issuer.web.listChangeReviews().keys()].sort()).toEqual(['a', 'b'])
      expect(guest.handles.web.meta('db_id')).toBe(id)
      expect(await pull(['shared', 'other'])).toMatchObject({ applied: 0, pages: 1 })
      issuer.web.setChangeReview({
        projectId: 'private',
        changeKey: 'taken',
        status: 'reviewed',
        note: 'Local',
      })
      guest.clock.advance(10_000)
      review('shared', 'taken')
      review('shared', 'offline')
      expect((await pull(['shared', 'other'], join(root, 'offline.sock'))).status).toBe(
        'unreachable',
      )
      expect(issuer.web.listChangeReviews().has('offline')).toBe(false)
      expect(await pull(['shared', 'other'])).toMatchObject({ applied: 1, status: 'ok' })
      expect(issuer.web.listChangeReviews().get('taken')?.note).toBe('Local')
      expect(issuer.web.listChangeReviews().has('offline')).toBe(true)
      users[0].permissions.viewChanges = false
      review('shared', 'c')
      expect((await pull(['shared'])).applied).toBe(0)
      expect(issuer.web.listChangeReviews().has('c')).toBe(false)
      expect(issuer.web.ownerBilling('project-workflow:private')).toBeNull()
    } finally {
      forward.close()
      forward.closeAllConnections()
      server.close()
      server.closeAllConnections()
      guest.web.close()
      guest.notes.close()
      issuer.web.close()
      issuer.notes.close()
    }
  })

  it('filters web.db replication to granted projects and excludes billing records/columns in both directions for collaborator peers (#3)', async () => {
    const personal = openHost('workstation')
    const collab = openHost('collab-nate-mbp')
    const personalSocket = join(root, 'p3.sock')
    const collabSocket = join(root, 'c3.sock')
    const personalProxySock = join(root, 'p3-proxy.sock')
    const collabProxySock = join(root, 'c3-proxy.sock')

    // Record invite + users config for resolvePeerRowFilter verification.
    personal.web.createCollabInvite({
      id: 'inv-nate',
      email: 'nate@example.com',
      name: 'Nate',
      role: 'collaborator',
      permissionsJson: JSON.stringify({ projects: ['seeyousunday'] }),
      deviceSlug: 'nate-mbp',
      domainMode: 'host',
      expiresAt: '2027-01-01T00:00:00.000Z',
    })
    personal.web.updateCollabInvite('inv-nate', { enrolled_device: 'nate-mbp', status: 'paired' })

    const usersConfig = {
      users: [
        { email: 'owner@example.com', name: 'Owner', role: 'owner' as const },
        {
          email: 'nate@example.com',
          name: 'Nate',
          role: 'collaborator' as const,
          permissions: {
            projects: ['seeyousunday'],
            hosts: [personal.name],
            yourSessions: 'watch' as const,
            interactiveTerminals: true,
            managePreviews: true,
            linkPeerHub: true,
          },
        },
      ],
    }

    const collabFilter = resolvePeerRowFilter({
      peerName: 'collab-nate-mbp',
      set: 'web',
      localHostName: personal.name,
      peerPolicy: { name: 'collab-nate-mbp', wan: true, peerHub: true, role: 'collaborator' },
      store: personal.web,
      usersConfig,
    })
    expect(collabFilter).toBeDefined()
    // Full personal LAN standby gets NO row filter (full web.db replication untouched).
    expect(
      resolvePeerRowFilter({
        peerName: 'aico',
        set: 'web',
        localHostName: personal.name,
        peerPolicy: { name: 'aico', personal: true, role: 'full' },
        store: personal.web,
        usersConfig,
      }),
    ).toBeUndefined()

    // Seed personal hub with granted project, unrelated project, private billing settings, time entry, expense, and invoice.
    const sharedPane = personal.web.createPane({
      projectId: 'seeyousunday',
      name: 'SYS Tab',
      activeMode: 'codex',
    })
    personal.web.link('aaaa1111', sharedPane.id, 'codex')
    const privatePane = personal.web.createPane({
      projectId: 'private-proj',
      name: 'Secret Tab',
      activeMode: 'claude',
    })
    personal.web.link('bbbb2222', privatePane.id, 'claude')
    personal.web.saveOwnerBilling('reserve', 25)
    personal.web.setSessionHostOrder('nate@example.com', ['collab-nate-mbp'])
    personal.web.upsertProjectSettings('seeyousunday', {
      enabled: true,
      activeMode: 'codex',
      billingEnabled: true,
      billingClient: 'Secret Client LLC',
      billingBaseRateCents: 25000,
      billingRetainerCents: 500000,
    })
    personal.web.upsertProjectSettings('private-proj', {
      enabled: true,
      activeMode: 'claude',
      billingEnabled: true,
      billingClient: 'Private Client',
      billingBaseRateCents: 30000,
    })
    const ownerTime = personal.web.createTimeEntry({
      projectId: 'seeyousunday',
      userEmail: 'owner@example.com',
      userName: 'Owner',
      startedAt: '2026-12-01T10:00:00.000Z',
      endedAt: '2026-12-01T11:00:00.000Z',
      rawMinutes: 60,
      billableMinutes: 60,
      status: 'approved',
      source: 'manual',
      note: 'Private owner time',
    })
    const ownerExpense = personal.web.createProjectExpense({
      projectId: 'seeyousunday',
      userEmail: 'owner@example.com',
      userName: 'Owner',
      incurredOn: '2026-12-01',
      description: 'Private hosting',
      amountCents: 4500,
      status: 'approved',
    })
    personal.web.createInvoice(
      {
        id: 'inv-owner-1',
        number: 'INV-001',
        projectId: 'seeyousunday',
        clientJson: '{"name":"Secret Client LLC"}',
        rangeStart: '2026-12-01',
        rangeEnd: '2026-12-31',
        lineItemsJson: '[]',
        subtotalCents: 29500,
        totalMinutes: 60,
        issuedBy: 'owner@example.com',
        issuedAt: '2026-12-02T00:00:00.000Z',
      },
      [ownerTime.id],
      [ownerExpense.id],
    )

    // Seed collaborator hub with an attempted rogue private-proj pane, rogue time entry, and attempted billing override on seeyousunday!
    const roguePane = collab.web.createPane({
      projectId: 'private-proj',
      name: 'Injected Private',
      activeMode: 'codex',
    })
    collab.web.upsertProjectSettings('seeyousunday', {
      enabled: true,
      activeMode: 'claude',
      billingEnabled: false,
      billingClient: 'Hacked Client',
      billingBaseRateCents: 100,
    })
    collab.web.createTimeEntry({
      projectId: 'seeyousunday',
      userEmail: 'nate@example.com',
      userName: 'Nate',
      startedAt: '2026-12-03T10:00:00.000Z',
      endedAt: '2026-12-03T11:00:00.000Z',
      rawMinutes: 60,
      billableMinutes: 60,
      status: 'approved',
      source: 'manual',
      note: 'Collaborator time should stay on collab-state JSONL, not SQLite peer sync',
    })

    const personalServer = createSyncServer({
      hostName: personal.name,
      handles: [personal.handles.web],
      blobsDir: join(root, 'p3-blobs'),
      now: personal.clock.now,
      nudged: () => {},
      allowedDatabases: (peer) => (peer === 'collab-nate-mbp' ? ['web'] : []),
      rowFilter: (peer, set) =>
        peer === 'collab-nate-mbp' && set === 'web' ? collabFilter : undefined,
    })
    const collabServer = createSyncServer({
      hostName: 'collab-nate-mbp',
      handles: [collab.handles.web],
      blobsDir: join(root, 'c3-blobs'),
      now: collab.clock.now,
      nudged: () => {},
      // Deliberately unfiltered server on collaborator side to prove personal hub's inbound rowFilter ALSO defends!
      allowedDatabases: (peer) => (peer === 'davion-sidarli' ? ['web'] : []),
    })
    await listenUnix(personalServer, personalSocket)
    await listenUnix(collabServer, collabSocket)
    const pProxy = await fleetAuthProxy(personalSocket, 'collab-nate-mbp', personalProxySock)
    const cProxy = await fleetAuthProxy(collabSocket, 'davion-sidarli', collabProxySock)
    try {
      // 1. Collaborator pulls from personal hub -> gets ONLY seeyousunday pane/link/non-billing settings; ZERO private-proj or billing data!
      const pullToCollab = await pullSet(
        collab.handles.web,
        unixPeer(personalProxySock, { idleMs: 2_000, fleetPeer: 'davion-sidarli' }),
        { allowedSets: ['web'] },
      )
      expect(pullToCollab.status).toBe('ok')
      expect(collab.web.listPanes().map((p) => p.id)).toContain(sharedPane.id)
      expect(collab.web.listPanes().map((p) => p.id)).not.toContain(privatePane.id)
      expect(collab.web.getLink('aaaa1111')).not.toBeNull()
      expect(collab.web.getLink('bbbb2222')).toBeNull()
      expect(collab.web.getProjectSettings('private-proj')).toBeNull()
      expect(collab.web.ownerBilling('reserve')).toBeNull()
      expect(collab.web.sessionHostOrder('nate@example.com')).toEqual([])
      expect(collab.web.getProjectSettings('seeyousunday')?.billing_client).not.toBe(
        'Secret Client LLC',
      )
      expect(collab.web.getProjectSettings('seeyousunday')?.billing_base_rate_cents).not.toBe(25000)
      expect(
        collab.web.listTimeEntries({ projectId: 'seeyousunday' }).map((t) => t.id),
      ).not.toContain(ownerTime.id)
      expect(collab.web.listProjectExpenses({ projectId: 'seeyousunday' })).toEqual([])
      expect(collab.web.listInvoices('seeyousunday')).toEqual([])

      // 2. Personal hub pulls from collaborator hub WITH inbound rowFilter -> drops rogue private-proj pane, drops collaborator SQLite time entry, and preserves owner's billing_* columns!
      collab.clock.advance(60_000)
      collab.web.saveOwnerBilling('reserve', 1)
      collab.web.setSessionHostOrder('nate@example.com', ['other-vm'])
      const pullToPersonal = await pullSet(
        personal.handles.web,
        unixPeer(collabProxySock, { idleMs: 2_000, fleetPeer: 'collab-nate-mbp' }),
        {
          allowedSets: ['web'],
          rowFilter: createCollaboratorWebFilter({
            allowedProjects: ['seeyousunday'],
            collaboratorEmail: 'nate@example.com',
          }),
        },
      )
      expect(pullToPersonal.status).toBe('ok')
      expect(personal.web.listPanes().map((p) => p.id)).not.toContain(roguePane.id)
      // Owner's private billing settings on seeyousunday MUST remain untouched despite collaborator's newer project_settings row!
      const ownerSettings = personal.web.getProjectSettings('seeyousunday')
      expect(personal.web.ownerBilling('reserve')).toBe('25')
      expect(personal.web.sessionHostOrder('nate@example.com')).toEqual(['collab-nate-mbp'])
      expect(ownerSettings?.billing_client).toBe('Secret Client LLC')
      expect(ownerSettings?.billing_base_rate_cents).toBe(25000)
      expect(ownerSettings?.billing_retainer_cents).toBe(500000)
      // Collaborator's SQLite time_entry was dropped (only owner's entry exists).
      expect(personal.web.listTimeEntries({ projectId: 'seeyousunday' }).map((t) => t.id)).toEqual([
        ownerTime.id,
      ])
    } finally {
      pProxy.close()
      pProxy.closeAllConnections()
      cProxy.close()
      cProxy.closeAllConnections()
      personalServer.close()
      personalServer.closeAllConnections()
      collabServer.close()
      collabServer.closeAllConnections()
      personal.notes.close()
      personal.web.close()
      collab.notes.close()
      collab.web.close()
    }
  })

  it('exchanges sanitized /sync/hello release metadata via SyncLoop while staying compatible with fa6413c5 peers', async () => {
    const local = openHost('davion-sidarli')
    const remote = openHost('collab-nate-mbp')
    const legacy = openHost('collab-legacy')
    const remoteSock = join(root, 'rel-remote.sock')
    const legacySock = join(root, 'rel-legacy.sock')
    const sha = 'd'.repeat(40)
    const remoteServer = createSyncServer({
      hostName: remote.name,
      handles: [remote.handles.web],
      blobsDir: join(root, 'rel-r-blobs'),
      now: remote.clock.now,
      nudged: () => {},
      releaseSnapshot: () =>
        ({
          commit: sha,
          sequence: 3,
          teamVersion: 2,
          mode: 'manual',
          state: 'Ready to update',
          available: '4-eeeeeeeeeeee',
          pinReason: 'SECRET_REASON',
          ghConfigDir: '/home/nate/.config/gh-secret',
        }) as never,
    })
    const legacyServer = createSyncServer({
      hostName: legacy.name,
      handles: [legacy.handles.web],
      blobsDir: join(root, 'rel-l-blobs'),
      now: legacy.clock.now,
      nudged: () => {},
      // fa6413c5 peer: no releaseSnapshot provider.
    })
    await listenUnix(remoteServer, remoteSock)
    await listenUnix(legacyServer, legacySock)
    const loop = new SyncLoop({
      notes: local.handles.notes,
      web: local.handles.web,
      blobsDir: join(root, 'rel-local-blobs'),
      peers: () => [
        { name: 'collab-nate-mbp', socket: remoteSock, databases: ['web'] },
        { name: 'collab-legacy', socket: legacySock, databases: ['web'] },
      ],
      connect: (peer) => unixPeer(peer.socket, { idleMs: 2_000, fleetPeer: peer.name }),
      now: local.clock.now,
      tombstoneMs: 180 * DAY,
      maxAheadMs: DAY,
      blobGraceMs: 7 * DAY,
      intervalMs: 60_000,
      watchMs: 60_000,
      log: () => {},
    })
    try {
      await loop.run()
      const statuses = loop.status()
      const nate = statuses.find((s) => s.name === 'collab-nate-mbp')
      const old = statuses.find((s) => s.name === 'collab-legacy')
      expect(nate?.state).toBe('ok')
      expect(nate?.release).toEqual({
        commit: sha,
        sequence: 3,
        teamVersion: 2,
        mode: 'manual',
        state: 'Ready to update',
        available: '4-eeeeeeeeeeee',
      })
      expect(nate?.releaseObservedAt).toBe(local.clock.now())
      expect(JSON.stringify(nate)).not.toContain('SECRET_REASON')
      expect(JSON.stringify(nate)).not.toContain('gh-secret')

      expect(old?.state).toBe('ok')
      expect(old?.release).toBeUndefined()
      expect(old?.releaseObservedAt).toBeUndefined()
    } finally {
      remoteServer.close()
      remoteServer.closeAllConnections()
      legacyServer.close()
      legacyServer.closeAllConnections()
      local.notes.close()
      local.web.close()
      remote.notes.close()
      remote.web.close()
      legacy.notes.close()
      legacy.web.close()
    }
  })
})
