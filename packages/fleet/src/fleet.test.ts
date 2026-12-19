import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer as createHttpServer, request as httpRequest } from 'node:http'
import { createConnection, createServer, type Server, Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { HttpError } from '@aico/shared/http'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { CoordinationHandler } from './coordination'
import { requestExec } from './exec'
import { collaboratorChannel, FLEET_PEER_HEADER, Fleet } from './fleet'
import { loadIdentity } from './identity'
import { LoginStore, labIdentity, loginMachine } from './logins'
import { pushLoginGrants } from './logins-delivery'
import { requestLoginWire } from './logins-wire'
import { peerRequest } from './peer-http'
import type { FleetSettings } from './settings'
import { lanAddress } from './settings'
import type { Pin } from './trust'
import * as trust from './trust'

const pushedLogins = vi.hoisted(() => vi.fn(async () => []))
vi.mock('./secrets', () => ({ pushToolLogins: pushedLogins }))

const cleanup: (() => Promise<unknown> | void)[] = []
afterEach(async () => {
  for (const close of cleanup.reverse()) await close()
  cleanup.length = 0
})
async function pair(
  reporting?: {
    postRows: NonNullable<import('./fleet').FleetOptions['postRows']>
    peerPower: NonNullable<import('./fleet').FleetOptions['peerPower']>
  },
  forwards?: (peer: string) => number[],
  workerName = 'peer-a',
  coordination?: CoordinationHandler,
) {
  const root = mkdtempSync(join(tmpdir(), 'fleet-'))
  cleanup.push(() => rmSync(root, { recursive: true }))
  const a = loadIdentity(join(root, 'a'), workerName)
  const b = loadIdentity(join(root, 'b'), 'peer-b')
  let pins: Pin[] = [
    { name: a.name, publicKey: a.publicKey, role: 'full' },
    { name: b.name, publicKey: b.publicKey, role: 'full' },
  ]
  // Each hub listens on port 0 and records the port it got in its own listen endpoint, which is
  // the same object as its peer's endpoint, so no free port is picked and then lost to a race.
  const aListen = { address: '127.0.0.1', port: 0 }
  const bListen = { address: '127.0.0.1', port: 0 }
  const settings = (
    name: string,
    listen: typeof aListen,
    other: string,
    peer: typeof aListen,
  ): FleetSettings => ({
    machine: name,
    stateDir: join(root, name),
    allowlist: '',
    listen,
    peers: [{ name: other, endpoint: peer }],
    controlSocket: join(root, `${name}.sock`),
    syncSocket: join(root, `${name}-sync.sock`),
    peerRoot: join(root, name),
    retryMinMs: 20,
    retryMaxMs: 50,
    deadMs: 5000,
    statusMs: 25,
    statusUrl: 'http://127.0.0.1:1',
  })
  const sa = settings(a.name, aListen, b.name, bListen)
  const sb = settings(b.name, bListen, a.name, aListen)
  const makeA = () =>
    new Fleet({
      settings: sa,
      coordination,
      env: { HOME: join(root, 'home-a'), AICO_FLEET_CONFIG: join(root, 'no-config') },
      identity: a,
      pins: () => pins,
      postRows: async () => {},
      log: () => {},
      ...(forwards ? { forwards, lendHost: '127.0.0.2' } : {}),
      ...reporting,
    })
  const makeB = () =>
    new Fleet({
      settings: sb,
      coordination,
      env: { HOME: join(root, 'home-b'), AICO_FLEET_CONFIG: join(root, 'no-config') },
      identity: b,
      pins: () => pins,
      postRows: async () => {},
      log: () => {},
      ...(forwards ? { forwards, lendHost: '127.0.0.2' } : {}),
    })
  const fa = makeA()
  let fb = makeB()
  cleanup.push(
    () => fa.close(),
    () => fb.close(),
  )
  return {
    root,
    a,
    b,
    sa,
    sb,
    fa,
    get fb() {
      return fb
    },
    replaceB() {
      bListen.port = 0
      fb = makeB()
      return fb
    },
    setPins(next: Pin[]) {
      pins = next
    },
  }
}
function echo(path: string): Promise<Server> {
  const server = createServer((socket) => socket.pipe(socket))
  cleanup.push(() => new Promise<void>((resolve) => server.close(() => resolve())))
  return new Promise((resolve) => server.listen(path, () => resolve(server)))
}
function exchange(path: string, input: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = createConnection(path)
    socket.on('error', reject)
    socket.once('connect', () => socket.write(input))
    socket.once('data', (data) => {
      socket.destroy()
      resolve(data.toString())
    })
  })
}
describe('pinned TLS fleet peers', () => {
  it.each(['peer-a', 'peer-b'])(
    'connects and recovers through the joining hub’s outbound-only tunnel when %s joins',
    async (guestName) => {
      const p = await pair()
      const [guest, host, guestSettings, hostSettings] =
        guestName === p.a.name
          ? ([p.fa, p.fb, p.sa, p.sb] as const)
          : ([p.fb, p.fa, p.sb, p.sa] as const)
      const listen = async (server: Server) => {
        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
        cleanup.unshift(() => new Promise<void>((resolve) => server.close(() => resolve())))
        const address = server.address()
        if (!address || typeof address === 'string') throw new Error('Missing TCP address')
        return { address: '127.0.0.1', port: address.port }
      }
      // No reverse tunnel exists. Record any attempt, even one the guest's
      // successful outbound connection would otherwise hide.
      let reverseDials = 0
      const reverse = await listen(
        createServer((socket) => {
          reverseDials++
          socket.destroy()
        }),
      )
      hostSettings.peers = [
        { name: guestSettings.machine, endpoint: reverse, wan: true, peerHub: true, dial: false },
      ]
      await host.start()
      const tunnel: Socket[] = []
      const endpoint = await listen(
        createServer((socket) => {
          tunnel.push(socket)
          const upstream = createConnection(hostSettings.listen.port, hostSettings.listen.address)
          socket.once('close', () => upstream.destroy())
          upstream.once('close', () => socket.destroy())
          upstream.on('error', () => socket.destroy())
          socket.on('error', () => upstream.destroy())
          upstream.pipe(socket).pipe(upstream)
        }),
      )
      guestSettings.peers = [
        { name: hostSettings.machine, endpoint, wan: true, peerHub: true, dial: true },
      ]
      await guest.start()
      const connected = () => {
        expect(host.status()[0]?.connected).toBe(true)
        expect(guest.status()[0]?.connected).toBe(true)
      }
      await vi.waitFor(connected)
      expect(tunnel).toHaveLength(1)
      tunnel[0]?.destroy()
      await vi.waitFor(() => {
        expect(tunnel).toHaveLength(2)
        connected()
      })
      expect(reverseDials).toBe(0)
    },
  )

  it('lets a wake request use the pending redial once without starting another link', async () => {
    const p = await pair()
    p.sa.retryMinMs = p.sa.retryMaxMs = 300_000
    await p.fb.start()
    await p.fa.start()
    await vi.waitFor(() => expect(p.fa.status()[0]?.connected).toBe(true))
    expect(p.fa.retryNow(p.b.name)).toBe(false)
    await p.fb.close()
    await vi.waitFor(() => expect(p.fa.status()[0]?.connected).toBe(false))
    await p.replaceB().start()
    expect(p.fb.retryNow(p.a.name)).toBe(false)
    expect(p.fa.retryNow(p.b.name)).toBe(true)
    expect(p.fa.retryNow(p.b.name)).toBe(false)
    await vi.waitFor(() => expect(p.fa.status()[0]?.connected).toBe(true))
  })
  it('authenticates once, multiplexes control and sync in both directions, and reconnects', async () => {
    const p = await pair()
    await echo(p.sb.controlSocket)
    const syncSrv = createHttpServer((req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          url: req.url,
          authPeer: req.headers[FLEET_PEER_HEADER] ?? null,
        }),
      )
    })
    cleanup.push(() => new Promise<void>((resolve) => syncSrv.close(() => resolve())))
    await new Promise<void>((resolve) => syncSrv.listen(p.sa.syncSocket, resolve))
    await p.fb.start()
    await p.fa.start()
    await vi.waitFor(() => expect(p.fa.status()[0]?.connected).toBe(true))
    expect(await exchange(join(p.sa.peerRoot, 'peer-b/control.sock'), 'control')).toBe('control')
    const syncReply = await new Promise<{ status: number; body: string }>((resolve, reject) => {
      const req = httpRequest(
        {
          socketPath: join(p.sb.peerRoot, 'peer-a/sync.sock'),
          path: '/sync/hello?peer=peer-b',
          method: 'GET',
          headers: { [FLEET_PEER_HEADER]: 'spoofed-peer' },
        },
        (res) => {
          let body = ''
          res.on('data', (chunk) => {
            body += chunk
          })
          res.on('end', () => resolve({ status: res.statusCode ?? 0, body }))
        },
      )
      req.on('error', reject)
      req.end()
    })
    expect(syncReply.status).toBe(200)
    expect(JSON.parse(syncReply.body)).toEqual({
      url: '/sync/hello?peer=peer-b',
      authPeer: 'peer-b',
    })
    expect(statSync(join(p.root, 'a/fleet-key.pem')).mode & 0o777).toBe(0o600)
    await p.fb.close()
    await vi.waitFor(() => expect(p.fa.status()[0]?.connected).toBe(false))
    await p.replaceB().start()
    await vi.waitFor(() => expect(p.fa.status()[0]?.connected).toBe(true))
  })
  it('carries command stdin, literal argv, stdout, stderr and exit status', async () => {
    const p = await pair()
    await p.fb.start()
    await p.fa.start()
    await vi.waitFor(() => expect(p.fa.status()[0]?.connected).toBe(true))
    const packets = await new Promise<Buffer>((resolve, reject) => {
      const socket = createConnection(join(p.sa.peerRoot, 'peer-b/exec.sock'))
      const chunks: Buffer[] = []
      socket.on('data', (chunk: Buffer) => chunks.push(chunk))
      socket.on('error', reject)
      socket.on('end', () => resolve(Buffer.concat(chunks)))
      socket.once('connect', () =>
        socket.end(
          `${JSON.stringify([process.execPath, '-e', "process.stdin.on('data', d => process.stdout.write(d)); process.stdin.on('end', () => { process.stderr.write(process.argv[1]); process.exitCode = 7 })", '$3'])}\ninput`,
        ),
      )
    })
    const output = new Map<number, string>()
    for (let at = 0; at < packets.length; ) {
      const size = packets.readUInt32BE(at + 1)
      const fd = packets[at] as number
      output.set(fd, (output.get(fd) ?? '') + packets.subarray(at + 5, at + 5 + size).toString())
      at += 5 + size
    }
    expect(output.get(1)).toBe('input')
    expect(output.get(2)).toBe('$3')
    expect(output.get(3)).toBe('7')
  })
  it('refuses an unknown key before any application channel opens', async () => {
    const p = await pair()
    p.setPins([{ name: p.a.name, publicKey: p.a.publicKey, role: 'full' }])
    // Each machine approves itself; neither approves the other.
    const fb = new Fleet({
      settings: p.sb,
      identity: p.b,
      pins: () => [{ name: p.b.name, publicKey: p.b.publicKey, role: 'full' }],
      postRows: async () => {},
      log: () => {},
    })
    cleanup.push(() => fb.close())
    await fb.start()
    await p.fa.start()
    await new Promise<void>((resolve) => setTimeout(resolve, 100))
    expect(p.fa.status()[0]?.connected).toBe(false)
    expect(fb.status()[0]?.connected).toBe(false)
  })
  it('disconnects and refuses a revoked key without restarting the daemon', async () => {
    const p = await pair()
    await p.fb.start()
    await p.fa.start()
    await vi.waitFor(() => expect(p.fa.status()[0]?.connected).toBe(true))
    p.setPins([{ name: p.a.name, publicKey: p.a.publicKey, role: 'full' }])
    await vi.waitFor(() => expect(p.fa.status()[0]?.connected).toBe(false))
    await new Promise<void>((resolve) => setTimeout(resolve, 100))
    expect(p.fa.status()[0]?.connected).toBe(false)
  })
  it('refuses public, wildcard and DNS listener addresses', () => {
    for (const address of ['0.0.0.0', '::', '8.8.8.8', 'example.com'])
      expect(lanAddress(address)).toBe(false)
    expect(lanAddress('192.168.1.5')).toBe(true)
  })
})

async function authenticatedClient(
  p: Awaited<ReturnType<typeof pair>>,
  options: Record<string, unknown> = {},
) {
  const { connect } = await import('node:tls')
  const { Connection } = await import('./connection')
  const pins = [p.a, p.b].map(({ name, publicKey }) =>
    Object.assign({ name, publicKey }, { role: 'full' as const }),
  )
  return new Promise<InstanceType<typeof Connection>>((resolve, reject) => {
    const socket = connect({
      host: '127.0.0.1',
      port: p.sb.listen.port,
      key: p.a.key.export({ format: 'pem', type: 'pkcs8' }),
      cert: p.a.cert,
      rejectUnauthorized: false,
      minVersion: 'TLSv1.3',
    })
    cleanup.push(() => {
      socket.destroy()
    })
    socket.on('error', reject)
    socket.once('secureConnect', () => {
      try {
        new Connection(
          socket,
          Object.assign(
            {
              identity: p.a,
              pins: () => pins,
              expected: p.b.name,
              deadMs: 5000,
              open: () => {},
              ready: resolve,
              closed: () => {},
              log: () => {},
            },
            options,
          ),
        )
      } catch (error) {
        reject(error)
      }
    })
  })
}

describe('session coordination over the authenticated sync channel', () => {
  const message = {
    project: 'demo',
    action: 'send',
    from: '12345678',
    to: 'abcdef12',
    id: '123abc',
    text: 'test',
  }
  const denied = { status: 403, code: 'coordination_forbidden' }

  async function access(settings: FleetSettings) {
    const check = vi.fn((_peer: unknown, _url: string | undefined) => true)
    const server = createHttpServer((req, res) => {
      const allowed = check(req.headers[FLEET_PEER_HEADER], req.url)
      res.end(JSON.stringify({ allowed }))
    })
    cleanup.push(() => new Promise<void>((resolve) => server.close(() => resolve())))
    await new Promise<void>((resolve) => server.listen(settings.syncSocket, resolve))
    return check
  }

  it('binds both directions to the authenticated peer, with explicit offline and rejected responses', async () => {
    const receive = vi.fn(async (peer: string, _body: unknown) => ({ peer }))
    const p = await pair(undefined, undefined, undefined, receive)
    const unavailable = { status: 503, code: 'coordination_unavailable' }
    await expect(p.fa.coordinate(p.b.name, message)).rejects.toMatchObject(unavailable)
    await p.fb.start()
    await p.fa.start()
    await vi.waitFor(() => expect(p.fa.status()[0]?.connected).toBe(true))
    await expect(p.fa.coordinate('collab-other', message)).rejects.toMatchObject({
      status: 421,
      code: 'coordination_no_route',
    })
    expect(receive).not.toHaveBeenCalled()
    expect(await p.fa.coordinate(p.b.name, message)).toEqual({ peer: p.a.name })
    const ack = { ...message, action: 'ack', to: message.from, from: message.to }
    expect(await p.fb.coordinate(p.a.name, ack)).toEqual({ peer: p.b.name })
    const sync = join(p.sa.peerRoot, p.b.name, 'sync.sock')
    const spoof = await peerRequest(sync, 'POST', '/sync/coordination', message, p.sa.deadMs, {
      fleetPeer: 'fake',
    })
    expect(spoof.body).toEqual({ result: { peer: p.a.name } })
    expect(receive).toHaveBeenCalledTimes(3)
    for (const body of [
      { ...message, from: 'other' },
      { ...message, action: 'exec' },
      { ...message, project: '' },
    ]) {
      expect(
        (await peerRequest(sync, 'POST', '/sync/coordination', body, p.sa.deadMs)).status,
      ).toBe(400)
    }
    expect(
      (await peerRequest(sync, 'GET', '/sync/coordination', undefined, p.sa.deadMs)).status,
    ).toBe(405)
    expect(receive).toHaveBeenCalledTimes(3)
    receive.mockRejectedValueOnce(new HttpError(404, 'unknown_widget'))
    await expect(p.fa.coordinate(p.b.name, message)).rejects.toMatchObject({
      status: 404,
      code: 'unknown_widget',
    })
    receive.mockRejectedValueOnce(new Error('private details'))
    await expect(p.fa.coordinate(p.b.name, message)).rejects.toMatchObject({
      status: 503,
      message: 'coordination_unavailable',
    })
    receive.mockRejectedValueOnce(new HttpError(421, 'coordination_no_route'))
    await expect(p.fa.coordinate(p.b.name, message)).rejects.toMatchObject(unavailable)
    p.setPins([])
    await expect(p.fa.coordinate(p.b.name, message)).rejects.toMatchObject(denied)
    expect(receive).toHaveBeenCalledTimes(6)
  })

  it('reports a lost response as unavailable without repeating the request', async () => {
    let release!: () => void
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    const receive = vi.fn(async () => {
      await held
      return { accepted: true }
    })
    const p = await pair(undefined, undefined, undefined, receive)
    await p.fb.start()
    await p.fa.start()
    await vi.waitFor(() => expect(p.fa.status()[0]?.connected).toBe(true))
    const failed = expect(p.fa.coordinate(p.b.name, message)).rejects.toMatchObject({
      status: 503,
      code: 'coordination_unavailable',
    })
    try {
      await vi.waitFor(() => expect(receive).toHaveBeenCalledOnce())
      await p.fb.close()
      await failed
      expect(receive).toHaveBeenCalledOnce()
    } finally {
      release()
    }
  })

  it('fails closed on a peer with no session handler', async () => {
    const p = await pair()
    await p.fb.start()
    await p.fa.start()
    await vi.waitFor(() => expect(p.fa.status()[0]?.connected).toBe(true))
    await expect(p.fa.coordinate(p.b.name, message)).rejects.toMatchObject({
      status: 404,
      code: 'coordination_unsupported',
    })
  })

  it('checks the live hosted guest grant both ways and checks visibility on a new guest request', async () => {
    const receive = vi.fn(async () => ({ accepted: true }))
    const p = await pair(undefined, undefined, 'collab-guest', receive)
    p.setPins([
      { name: p.a.name, publicKey: p.a.publicKey, role: 'worker' },
      { name: p.b.name, publicKey: p.b.publicKey, role: 'full' },
    ])
    const dir = join(p.root, 'home-b', '.config', 'aico')
    mkdirSync(dir, { recursive: true })
    const grant = (projects: string[]) =>
      writeFileSync(
        join(dir, 'users.json'),
        JSON.stringify({
          dedicatedHosts: { [p.a.name]: 'user@example.test' },
          users: [
            {
              email: 'user@example.test',
              role: 'collaborator',
              permissions: { hosts: [p.a.name], projects },
            },
          ],
        }),
      )
    const check = await access(p.sb)
    await p.fb.start()
    await p.fa.start()
    await vi.waitFor(() => expect(p.fa.status()[0]?.connected).toBe(true))
    await expect(p.fb.coordinate(p.a.name, message)).rejects.toMatchObject(denied)
    grant(['demo'])
    await p.fb.coordinate(p.a.name, message)
    await p.fa.coordinate(p.b.name, { ...message, action: 'ack' })
    expect(check).not.toHaveBeenCalled()
    check.mockReturnValueOnce(false)
    await expect(p.fa.coordinate(p.b.name, message)).rejects.toMatchObject(denied)
    expect(check).toHaveBeenCalledWith(
      p.a.name,
      '/sync/coordination-access?project=demo&target=abcdef12',
    )
    await p.fa.coordinate(p.b.name, message)
    grant([])
    await expect(p.fa.coordinate(p.b.name, { ...message, action: 'ack' })).rejects.toMatchObject(
      denied,
    )
    await expect(p.fb.coordinate(p.a.name, message)).rejects.toMatchObject(denied)
    expect(receive).toHaveBeenCalledTimes(3)
  })

  it('checks both independent hubs and keeps their access endpoints local', async () => {
    const receive = vi.fn(async () => ({ accepted: true }))
    const p = await pair(undefined, undefined, undefined, receive)
    for (const settings of [p.sa, p.sb]) {
      settings.peers = settings.peers.map((entry) => ({ ...entry, peerHub: true }))
    }
    const a = await access(p.sa)
    const b = await access(p.sb)
    await p.fb.start()
    await p.fa.start()
    await vi.waitFor(() => expect(p.fa.status()[0]?.connected).toBe(true))
    const sync = join(p.sa.peerRoot, p.b.name, 'sync.sock')
    for (const path of [
      '/sync/coordination-access?project=demo',
      '/sync/./coordination-access',
      '/sync/coordination?other',
    ]) {
      expect((await peerRequest(sync, 'GET', path, undefined, p.sa.deadMs)).status).toBe(403)
    }
    expect(b).not.toHaveBeenCalled()
    await p.fa.coordinate(p.b.name, message)
    expect(a).toHaveBeenCalledWith(p.b.name, '/sync/coordination-access?project=demo')
    expect(b).toHaveBeenCalledWith(
      p.a.name,
      '/sync/coordination-access?project=demo&target=abcdef12',
    )
    a.mockReturnValueOnce(false)
    await expect(p.fa.coordinate(p.b.name, message)).rejects.toMatchObject(denied)
    expect(b).toHaveBeenCalledTimes(1)
    b.mockReturnValueOnce(false)
    await expect(p.fa.coordinate(p.b.name, { ...message, action: 'close' })).rejects.toMatchObject(
      denied,
    )
    expect(b).toHaveBeenLastCalledWith(p.a.name, '/sync/coordination-access?project=demo')
    expect(receive).toHaveBeenCalledOnce()
  })
})

it('keeps owner jobs and lent ports private from a hosted collaborator while retaining owner management', async () => {
  const lent = vi.fn(() => [])
  const p = await pair(undefined, lent, 'collab-guest')
  p.sa.mode = 'worker'
  p.setPins([
    { name: p.a.name, publicKey: p.a.publicKey, role: 'worker' },
    { name: p.b.name, publicKey: p.b.publicKey, role: 'full' },
  ])
  const jobs = await echo(join(p.root, 'jobs.sock'))
  const received = vi.fn()
  jobs.on('connection', received)
  await echo(p.sa.controlSocket)
  await p.fb.start()
  await p.fa.start()
  await vi.waitFor(() => expect(p.fa.status()[0]?.connected).toBe(true))
  await new Promise<void>((resolve) => {
    const socket = createConnection(join(p.sa.peerRoot, p.b.name, 'jobs.sock'))
    socket.once('connect', () => socket.write('POST /lease HTTP/1.1\r\n\r\n'))
    socket.once('data', () => socket.destroy())
    socket.once('error', () => {})
    socket.once('close', () => resolve())
  })
  expect(received).not.toHaveBeenCalled()
  expect(await exchange(join(p.sb.peerRoot, p.a.name, 'control.sock'), 'manage')).toBe('manage')
  expect(lent).not.toHaveBeenCalled()
})

it.each(['control', 'exec'])('refuses a worker opening %s on a full peer', async (target) => {
  const p = await pair()
  p.setPins([
    Object.assign({ name: p.a.name, publicKey: p.a.publicKey }, { role: 'worker' as const }),
    Object.assign({ name: p.b.name, publicKey: p.b.publicKey }, { role: 'full' as const }),
  ])
  await echo(p.sb.controlSocket)
  await p.fb.start()
  await p.fa.start()
  await vi.waitFor(() => expect(p.fa.status()[0]?.connected).toBe(true))
  const refused = await new Promise<boolean>((resolve) => {
    const socket = createConnection(join(p.sa.peerRoot, `peer-b/${target}.sock`))
    let data = false
    socket.on('error', () => {})
    socket.on('data', () => {
      data = true
      socket.destroy()
    })
    socket.on('close', () => resolve(!data))
    socket.once('connect', () =>
      socket.end(
        target === 'exec'
          ? `${JSON.stringify([process.execPath, '-e', "console.log('must not run')"])}\n`
          : 'control',
      ),
    )
    socket.once('error', () => resolve(true))
  })
  expect(refused).toBe(true)
})

it('replaces a half-open authenticated connection with the fresh connection', async () => {
  const p = await pair()
  await p.fb.start()
  const first = await authenticatedClient(p)
  const next = await authenticatedClient(p)
  await vi.waitFor(() => expect(first.socket.destroyed).toBe(true))
  expect(next.socket.destroyed).toBe(false)
  expect(p.fb.status()[0]?.connected).toBe(true)
})

it('counts only received bytes for silence, even while sending data', async () => {
  const p = await pair()
  const tls = await import('node:tls')
  const { Connection } = await import('./connection')
  const { encodeFrame } = await import('./frames')
  const pins = [p.a, p.b].map(({ name, publicKey }) =>
    Object.assign({ name, publicKey }, { role: 'full' as const }),
  )
  let accepted: import('node:tls').TLSSocket | undefined
  let writes = 0
  const server = tls.createServer(
    {
      key: p.b.key.export({ format: 'pem', type: 'pkcs8' }),
      cert: p.b.cert,
      requestCert: true,
      rejectUnauthorized: false,
      minVersion: 'TLSv1.3',
    },
    (socket) => {
      accepted = socket
      new Connection(socket, {
        identity: p.b,
        pins: () => pins,
        deadMs: 80,
        open: () => {},
        ready: () => {},
        closed: () => {},
        log: () => {},
      })
      const timer = setInterval(() => {
        if (!socket.destroyed) {
          writes++
          socket.write(encodeFrame({ type: 'event', id: 'quiet-peer', op: 'data', data: 'eA==' }))
        }
      }, 5)
      socket.once('close', () => clearInterval(timer))
    },
  )
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  const client = tls.connect({
    host: '127.0.0.1',
    port: (server.address() as { port: number }).port,
    key: p.a.key.export({ format: 'pem', type: 'pkcs8' }),
    cert: p.a.cert,
    rejectUnauthorized: false,
    minVersion: 'TLSv1.3',
  })
  client.on('data', () => {})
  client.on('error', () => {})
  cleanup.push(async () => {
    client.destroy()
    accepted?.destroy()
    await new Promise<void>((r) => server.close(() => r()))
  })
  await vi.waitFor(() => expect(accepted?.destroyed).toBe(true), { timeout: 500 })
  expect(writes).toBeGreaterThan(1)
})

it('keeps a worker link usable after more port polls than available channels', async () => {
  const p = await pair(undefined, () => [3040])
  p.sb.maxChannels = 3
  await echo(p.sb.controlSocket)
  await p.fb.start()
  const client = await authenticatedClient(p, { maxChannels: 3 })
  for (let iteration = 0; iteration < 12; iteration++) {
    // A released worker waits for the answer without sending any request body or EOF.
    const stream = client.open({ type: 'control', target: 'forwards' })
    const answer = await new Promise<string>((resolve, reject) => {
      const chunks: Buffer[] = []
      stream.on('data', (chunk: Buffer) => chunks.push(chunk))
      stream.once('end', () => resolve(Buffer.concat(chunks).toString()))
      stream.once('error', reject)
      stream.once('close', () => reject(new Error('closed before answer')))
    })
    expect(JSON.parse(answer)).toEqual({ ports: [3040] })
  }
  const stream = client.open({ type: 'control', target: 'control' })
  stream.write('after polling')
  const reply = await new Promise<Buffer>((resolve) => stream.once('data', resolve))
  expect(reply.toString()).toBe('after polling')
  stream.destroy()
})

it('releases port queries even when an older lender sends EOF without closing', async () => {
  const p = await pair()
  p.sb.maxChannels = 3
  await p.fb.start()
  const client = await authenticatedClient(p, {
    maxChannels: 3,
    open: (stream: import('node:stream').Duplex) => stream.end('{"ports":[]}'),
  })
  await vi.waitFor(() => expect(p.fb.status()[0]?.connected).toBe(true))
  const link = p.fb['connections'].get(p.a.name)
  if (!link) throw new Error('missing lender connection')
  for (let i = 0; i < 12; i++) expect(await p.fb['askForwards'](link)).toEqual([])
  expect(client.socket.destroyed).toBe(false)
})

it('caps incoming channels without dropping the peer connection', async () => {
  const p = await pair()
  Object.assign(p.sb, { maxChannels: 2 })
  await echo(p.sb.controlSocket)
  await p.fb.start()
  const client = await authenticatedClient(p)
  const a = client.open({ type: 'control', target: 'control' })
  const b = client.open({ type: 'control', target: 'control' })
  const excess = client.open({ type: 'control', target: 'control' })
  await vi.waitFor(() => expect(excess.destroyed).toBe(true))
  expect(client.socket.destroyed).toBe(false)
  a.destroy()
  b.destroy()
})

it('pauses TLS for a full channel buffer and resumes without losing bytes', async () => {
  const p = await pair()
  await echo(p.sb.controlSocket)
  await p.fb.start()
  const client = await authenticatedClient(p, { bufferBytes: 128 })
  const pause = vi.spyOn(client.socket, 'pause')
  const stream = client.open({ type: 'control', target: 'control' })
  const payload = Buffer.alloc(512 * 1024, 0x61)
  stream.end(payload)
  await vi.waitFor(() => expect(pause).toHaveBeenCalled())
  const chunks: Buffer[] = []
  for await (const chunk of stream) chunks.push(chunk as Buffer)
  expect(Buffer.concat(chunks)).toEqual(payload)
})

it('releases the link when the last full buffer and its EOF arrive together', async () => {
  const p = await pair()
  await echo(p.sb.controlSocket)
  await p.fb.start()
  const { encodeFrame } = await import('./frames')
  const incoming: import('node:stream').Duplex[] = []
  const client = await authenticatedClient(p, {
    bufferBytes: 128,
    open: (stream: import('node:stream').Duplex) => incoming.push(stream),
  })
  const payload = Buffer.alloc(128, 0x61)
  const channel = { type: 'control', id: 'bulk' } as const
  // A single TLS read delivers both frames even when the first pauses the socket.
  client.socket.emit(
    'data',
    Buffer.concat([
      encodeFrame({ ...channel, op: 'open', target: 'control' }),
      encodeFrame({ ...channel, op: 'data', data: payload.toString('base64') }),
      encodeFrame({ ...channel, op: 'end' }),
    ]),
  )
  expect(client.socket.isPaused()).toBe(false)
  const next = client.open({ type: 'control', target: 'control' })
  const reply = new Promise<Buffer>((resolve) => next.once('data', resolve))
  next.write('ping')
  expect((await reply).toString()).toBe('ping')
  expect(incoming[0]?.read()).toEqual(payload)
  incoming[0]?.end()
  next.destroy()
})

it('flushes a final response before closing the local proxy socket', async () => {
  const p = await pair()
  const response = Buffer.from('m11a-buffered-response')
  const server = createServer((socket) => socket.once('data', () => socket.end(response)))
  cleanup.push(() => new Promise<void>((resolve) => server.close(() => resolve())))
  await new Promise<void>((resolve) => server.listen(p.sb.controlSocket, resolve))
  await p.fb.start()
  await p.fa.start()
  await vi.waitFor(() => expect(p.fa.status()[0]?.connected).toBe(true))
  const path = join(p.sa.peerRoot, 'peer-b/control.sock')
  const original = Socket.prototype._write
  const write = vi.spyOn(Socket.prototype, '_write').mockImplementation(function (
    this: Socket,
    chunk,
    encoding,
    callback,
  ) {
    const local = this as Socket & { server?: Server }
    if (local.server?.address() === path && Buffer.from(chunk).equals(response)) {
      // Keep one real net write pending, as a busy local reader does.
      setTimeout(() => original.call(this, chunk, encoding, callback), 20)
    } else original.call(this, chunk, encoding, callback)
  })
  try {
    const received = await new Promise<Buffer>((resolve, reject) => {
      const client = createConnection(path)
      const chunks: Buffer[] = []
      client.on('data', (chunk) => chunks.push(chunk))
      client.on('error', reject)
      client.once('end', () => resolve(Buffer.concat(chunks)))
      client.once('connect', () => client.end('request'))
    })
    expect(received).toEqual(response)
  } finally {
    write.mockRestore()
  }
})

it('releases its upstream socket after the peer closes a channel', async () => {
  const p = await pair()
  let upstream: Socket | undefined
  let forwarded: Socket | undefined
  const server = createServer({ allowHalfOpen: true }, (socket) => {
    upstream = socket
    socket.on('error', () => {})
    socket.once('data', () => socket.write('opened'))
  })
  cleanup.push(async () => {
    upstream?.destroy()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  })
  await new Promise<void>((resolve) => server.listen(p.sb.controlSocket, resolve))
  await p.fb.start()
  const client = await authenticatedClient(p)
  const original = Socket.prototype._write
  const write = vi.spyOn(Socket.prototype, '_write').mockImplementation(function (
    this: Socket,
    chunk,
    encoding,
    callback,
  ) {
    // The last plain request write is the fleet's connection to our service.
    if (
      Buffer.from(chunk).toString() === 'request' &&
      !(this as Socket & { server?: Server }).server
    )
      forwarded = this
    original.call(this, chunk, encoding, callback)
  })
  try {
    const stream = client.open({ type: 'control', target: 'control' })
    const opened = new Promise<void>((resolve) => stream.once('data', () => resolve()))
    stream.write('request')
    await opened
    stream.destroy()
    expect(forwarded).toBeDefined()
    await vi.waitFor(() => expect(forwarded?.destroyed).toBe(true))
  } finally {
    write.mockRestore()
  }
})

it('pushes tool logins after a full peer authenticates a new link', async () => {
  pushedLogins.mockClear()
  const p = await pair()
  await p.fb.start()
  await p.fa.start()
  await vi.waitFor(() => expect(pushedLogins).toHaveBeenCalledWith(p.sa, p.b.name))
})

it('carries a complete signed-release-sized input and its final exec result', async () => {
  const p = await pair()
  await p.fb.start()
  await p.fa.start()
  await vi.waitFor(() => expect(p.fa.status()[0]?.connected).toBe(true))
  const result = await requestExec(
    join(p.sa.peerRoot, p.b.name, 'exec.sock'),
    [
      process.execPath,
      '-e',
      'let size=0;process.stdin.on("data",data=>size+=data.length);process.stdin.on("end",()=>console.log(size))',
    ],
    Buffer.alloc(2 * 1024 * 1024, 120),
  )
  expect(result.code).toBe(0)
  expect(result.stdout.trim()).toBe(String(2 * 1024 * 1024))
})

it('keeps the link moving when a command exits without reading its input', async () => {
  const p = await pair()
  await p.fb.start()
  await p.fa.start()
  await vi.waitFor(() => expect(p.fa.status()[0]?.connected).toBe(true))
  const exec = join(p.sa.peerRoot, p.b.name, 'exec.sock')
  const died = await requestExec(
    exec,
    [process.execPath, '-e', 'process.exit(3)'],
    Buffer.alloc(4 * 1024 * 1024, 120),
  )
  expect(died).toMatchObject({ code: 3, ended: true })
  const after = await requestExec(exec, ['/usr/bin/true'], Buffer.alloc(0))
  expect(after.code).toBe(0)
})

it('carries complete Logins responses over the real fleet link and binds worker writes to their assigned target', async () => {
  const p = await pair()
  p.setPins([
    { name: p.a.name, publicKey: p.a.publicKey, role: 'full' },
    { name: p.b.name, publicKey: p.b.publicKey, role: 'worker' },
  ])
  await p.fb.start()
  await p.fa.start()
  await vi.waitFor(() => expect(p.fa.status()[0]?.connected).toBe(true))
  const store = new LoginStore({ HOME: join(p.root, 'home-a') }),
    owner = { owner: true, role: 'owner', machine: loginMachine() }
  store.set('large', 'fixture-'.repeat(2000), { machines: [p.b.name] }, owner)
  const socket = join(p.sb.peerRoot, p.a.name, 'logins.sock')
  const call = async (operation: string, args: unknown[], role = 'implementation') =>
    JSON.parse(
      await requestLoginWire(
        socket,
        JSON.stringify({
          operation,
          args,
          caller: { owner: true, role, machine: 'spoofed-full', session: 'hunt-one' },
        }),
      ),
    )
  const value = await call('value', ['large'])
  expect(value.ok).toBe(true)
  expect(Buffer.from(value.value, 'base64').toString()).toBe('fixture-'.repeat(2000))
  expect((await call('list', [], 'hunting')).value).toEqual([])
  expect((await call('grant', ['large', 'role', 'hunting', true], 'hunting')).ok).toBe(false)
  const identity = labIdentity('example-local', 'viewer')
  store.assign('hunt-one', ['example-local'], owner)
  const metadata = {
    kind: 'lab login',
    lab: {
      target: 'example-local',
      actor: 'viewer',
      kind: 'synthetic',
      expires_at: null,
      fields: ['password'],
    },
  }
  const bundle = JSON.stringify({
    schema_version: 1,
    reference: identity.reference,
    kind: 'synthetic',
    expires_at: null,
    values: { password: 'fixture-new-password' },
  })
  const saved = await call('set', [identity.name, bundle, metadata, false], 'hunting')
  expect(saved.ok).toBe(true)
  expect(JSON.stringify(saved)).not.toContain('fixture-new-password')
  expect(store.list().some((entry) => entry.name === identity.name)).toBe(true)
})

it('lends a loopback port to a worker over the link, only while hosts.json lists it', async () => {
  let lent: number[] = []
  const p = await pair(undefined, (peer) => (peer === 'peer-b' ? lent : []))
  p.setPins([
    { name: p.a.name, publicKey: p.a.publicKey, role: 'full' },
    { name: p.b.name, publicKey: p.b.publicKey, role: 'worker' },
  ])
  p.sb.mode = 'worker'
  // One machine plays both ends: the lender connects on 127.0.0.2 so the worker can listen on
  // the same port number on 127.0.0.1.
  const target = createServer((socket) => socket.pipe(socket))
  await new Promise<void>((r) => target.listen(0, '127.0.0.2', r))
  cleanup.push(() => new Promise<void>((r) => target.close(() => r())))
  const lentPort = (target.address() as { port: number }).port
  const echoes = (): Promise<string> =>
    new Promise((resolve, reject) => {
      const socket = createConnection({ host: '127.0.0.1', port: lentPort })
      socket.on('error', (error) => reject(error))
      socket.once('connect', () => socket.write('ping'))
      socket.once('data', (data) => {
        socket.destroy()
        resolve(data.toString())
      })
      socket.once('close', () => reject(new Error('closed')))
    })
  await p.fa.start()
  await p.fb.start()
  await vi.waitFor(() => expect(p.fa.status()[0]?.connected).toBe(true))
  // Nothing is lent: the worker listens on nothing.
  await new Promise((r) => setTimeout(r, 200))
  await expect(echoes()).rejects.toThrow()
  // hosts.json now lists the port: the worker's next read opens it and bytes cross the link.
  lent = [lentPort]
  await p.fb.close()
  await p.replaceB().start()
  await vi.waitFor(async () => expect(await echoes()).toBe('ping'))
  // A port the lender does not list is refused by the lender even when asked for directly.
  lent = []
  await expect(echoes()).rejects.toThrow()
})

it('forwards a full-peer merge to an already-connected downstream worker', async () => {
  const p = await pair(),
    c = loadIdentity(join(p.root, 'c'), 'peer-c'),
    cListen = { address: '127.0.0.1', port: 0 }
  const pins: Pin[] = [
    { name: p.a.name, publicKey: p.a.publicKey, role: 'full' },
    { name: p.b.name, publicKey: p.b.publicKey, role: 'full' },
    { name: c.name, publicKey: c.publicKey, role: 'worker' },
  ]
  p.setPins(pins)
  const pinReader = vi.spyOn(trust, 'readPins').mockImplementation(() => pins)
  p.sb.peers.push({ name: c.name, endpoint: cListen })
  const sc: FleetSettings = {
    ...p.sb,
    mode: 'worker',
    machine: c.name,
    stateDir: join(p.root, 'c'),
    peerRoot: join(p.root, 'peer-c'),
    listen: cListen,
    peers: [{ name: p.b.name, endpoint: p.sb.listen }],
  }
  const fc = new Fleet({
    settings: sc,
    env: { HOME: join(p.root, 'home-c'), AICO_FLEET_CONFIG: join(p.root, 'no-config') },
    identity: c,
    pins: () => pins,
    postRows: async () => {},
    log: () => {},
  })
  cleanup.push(
    () => pinReader.mockRestore(),
    () => fc.close(),
  )
  await fc.start()
  await p.fb.start()
  await p.fa.start()
  await vi.waitFor(() => expect(fc.status()[0]?.connected).toBe(true))
  await vi.waitFor(() => expect(p.fa.status()[0]?.connected).toBe(true))
  const env = { HOME: join(p.root, 'home-a') },
    store = new LoginStore(env),
    owner = { owner: true, role: 'owner', machine: loginMachine() }
  store.set('through-b', 'fixture-private-value', { machines: [c.name] }, owner)
  await pushLoginGrants(p.sa, p.b.name, env)
  expect(
    new LoginStore({ HOME: join(p.root, 'home-c') }).list().map((entry) => entry.name),
  ).toEqual(['through-b'])
  await pushLoginGrants(p.sa, p.b.name, env)
  expect(new LoginStore({ HOME: join(p.root, 'home-c') }).list()).toHaveLength(1)
})

it('keeps full-peer channels available after repeated Logins snapshots', async () => {
  const p = await pair()
  const pinReader = vi.spyOn(trust, 'readPins').mockReturnValue([
    { name: p.a.name, publicKey: p.a.publicKey, role: 'full' },
    { name: p.b.name, publicKey: p.b.publicKey, role: 'full' },
  ])
  cleanup.push(() => pinReader.mockRestore())
  p.sa.maxChannels = 4
  p.sb.maxChannels = 4
  await p.fb.start()
  await p.fa.start()
  await vi.waitFor(() => expect(p.fa.status()[0]?.connected).toBe(true))
  const env = { HOME: join(p.root, 'home-a') }
  new LoginStore(env).set(
    'sample',
    'fixture-private-value',
    {},
    { owner: true, role: 'owner', machine: loginMachine() },
  )
  for (let i = 0; i < 12; i++) await pushLoginGrants(p.sa, p.b.name, env)
  expect(
    (
      await requestExec(
        join(p.sa.peerRoot, p.b.name, 'exec.sock'),
        ['/usr/bin/true'],
        Buffer.alloc(0),
      )
    ).code,
  ).toBe(0)
})

it('reports actual stopped guests as off and keeps the last reading when a read fails', async () => {
  let power: string | null = 'stopped'
  let latest: import('@aico/status').StatusRow[] = []
  const p = await pair({
    postRows: async (rows) => {
      latest = rows
    },
    peerPower: async () => {
      if (power === null) throw new Error('Proxmox unavailable')
      return new Map([['peer-b', power]])
    },
  })
  p.sa.powerCacheMs = 20
  p.sa.linkSettleMs = 1
  await p.fa.start()
  await vi.waitFor(() => expect(latest[0]).toMatchObject({ state: 'off' }))
  expect(latest[0]?.next_run).toBeDefined()
  power = 'running'
  await vi.waitFor(() => expect(latest[0]?.state).toBe('warn'))
  power = 'stopped'
  await vi.waitFor(() => expect(latest[0]?.state).toBe('off'))
  power = null
  // A failed read says nothing about the guest, whose last reading was off.
  let reads = 0
  await vi.waitFor(() => {
    reads++
    expect(reads).toBeGreaterThan(3)
  })
  expect(latest[0]?.state).toBe('off')
  await p.fb.start()
  await vi.waitFor(() => expect(latest[0]?.state).toBe('ok'))
})

it('a link that drops reads off when the machine is off, and is no problem while it settles', async () => {
  const states: (string | undefined)[] = []
  let power = 'running'
  const p = await pair({
    postRows: async (rows) => {
      states.push(rows[0]?.state)
    },
    peerPower: async () => new Map([['peer-b', power]]),
  })
  p.sa.powerCacheMs = 20
  p.sa.statusMs = 20
  await p.fb.start()
  await p.fa.start()
  await vi.waitFor(() => expect(states.at(-1)).toBe('ok'))
  states.length = 0
  await p.fb.close()
  await vi.waitFor(() => expect(p.fa.status()[0]?.connected).toBe(false))
  // Still running and just dropped: nothing new is written, so it can't count as a problem.
  await new Promise((resolve) => setTimeout(resolve, 150))
  expect(states).not.toContain('warn')
  power = 'stopped'
  await vi.waitFor(() => expect(states.at(-1)).toBe('off'))
  expect(states).not.toContain('warn')
})

it('reads guest power once per cache window and keeps reporting while a reading hangs', async () => {
  let reads = 0,
    reports = 0
  let release: (value: Map<string, string>) => void = () => {}
  const p = await pair({
    postRows: async () => {
      reports++
    },
    peerPower: () => {
      reads++
      return new Promise((resolve) => {
        release = resolve
      })
    },
  })
  await p.fa.start()
  const before = reports
  await vi.waitFor(() => expect(reports).toBeGreaterThan(before + 3))
  expect(reads).toBe(1)
  release(new Map([['peer-b', 'stopped']]))
  await vi.waitFor(() => expect(reports).toBeGreaterThan(before + 6))
  expect(reads).toBe(1)
})

describe('link Status before and after the first power reading', () => {
  const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
  function hanging() {
    let release: (value: Map<string, string>) => void = () => {}
    const posted: import('@aico/status').StatusRow[][] = []
    const reporting = {
      postRows: async (rows: import('@aico/status').StatusRow[]) => {
        posted.push(rows)
      },
      peerPower: () =>
        new Promise<Map<string, string>>((resolve) => {
          release = resolve
        }),
    }
    return { posted, reporting, release: (value: Map<string, string>) => release(value) }
  }

  it('posts no row for an unlinked peer until the first power read finishes', async () => {
    const h = hanging()
    const p = await pair(h.reporting)
    p.sa.powerTimeoutMs = 60_000
    await p.fa.start()
    await pause(200)
    expect(h.posted).toEqual([])
    h.release(new Map([['peer-b', 'stopped']]))
    await vi.waitFor(() => expect(h.posted.at(-1)?.[0]).toMatchObject({ state: 'off' }))
  })

  it('reports a connected peer at once, while the power read is still pending', async () => {
    const h = hanging()
    const p = await pair(h.reporting)
    p.sa.powerTimeoutMs = 60_000
    await p.fb.start()
    await p.fa.start()
    await vi.waitFor(() => expect(h.posted.at(-1)?.[0]).toMatchObject({ state: 'ok' }))
  })

  it('stops holding rows back once a hung read has run past powerTimeoutMs', async () => {
    const h = hanging()
    const p = await pair(h.reporting)
    p.sa.powerTimeoutMs = 250
    await p.fa.start()
    await pause(100)
    expect(h.posted).toEqual([])
    await vi.waitFor(() => expect(h.posted.at(-1)?.[0]).toMatchObject({ state: 'warn' }))
  })

  it('no longer says off from a reading older than powerStaleMs', async () => {
    let fail = false
    let latest: import('@aico/status').StatusRow[] = []
    const p = await pair({
      postRows: async (rows) => {
        latest = rows
      },
      peerPower: async () => {
        if (fail) throw new Error('Proxmox unavailable')
        return new Map([['peer-b', 'stopped']])
      },
    })
    p.sa.powerCacheMs = 20
    p.sa.powerStaleMs = 300
    await p.fa.start()
    await vi.waitFor(() => expect(latest[0]?.state).toBe('off'))
    fail = true
    await vi.waitFor(() => expect(latest[0]?.state).toBe('warn'))
    // Its row doesn't turn late from the old contact time, so it can't reach the phone.
    expect(Date.parse(latest[0]?.next_run as string)).toBeGreaterThan(Date.now())
  })
})

describe('collaborator fleet role isolation & authenticated sync forwarding', () => {
  async function managedPair(expiresAt: number | null = null) {
    const p = await pair(undefined, undefined, 'collab-device')
    const guest: Pin = { name: p.a.name, publicKey: p.a.publicKey, role: 'collaborator' }
    const manager: Pin = {
      name: p.b.name,
      publicKey: p.b.publicKey,
      role: 'collaborator',
      manage: { guest: p.a.name, expiresAt },
    }
    p.setPins([guest, manager])
    for (const s of [p.sa, p.sb]) {
      s.peers = s.peers.map((peer) => ({
        ...peer,
        peerHub: true,
        wan: true,
        dial: s === p.sb,
        databases: [],
        tools: [],
      }))
      await echo(s.controlSocket)
    }
    return { ...p, guest, manager }
  }

  it('grants only the matching loopback guest and only its control and exec channels', async () => {
    const { sa, sb, manager, guest } = await managedPair()
    const grant = (target: string) => collaboratorChannel(sa, manager, { type: 'control', target })
    expect(grant('control')).toBe(true)
    expect(collaboratorChannel(sa, manager, { type: 'terminal-view', target: 'exec' })).toBe(true)
    for (const target of ['jobs', 'sync', 'forwards', 'tcp', 'exec', 'logins'])
      expect(grant(target)).toBe(false)
    for (const target of ['control', 'exec', 'jobs', 'sync', 'forwards', 'tcp'])
      expect(
        collaboratorChannel(sb, guest, {
          type: target === 'exec' ? 'terminal-view' : 'control',
          target,
        }),
      ).toBe(false)
    const request = { type: 'control', target: 'control' } as const
    for (const patch of [
      { machine: 'collab-other' },
      { listen: { address: '10.0.0.1', port: 7449 } },
      { peers: [] },
    ]) {
      expect(collaboratorChannel({ ...sa, ...patch }, manager, request)).toBe(false)
    }
    for (const patch of [
      { personal: true },
      { wan: false },
      { peerHub: false },
      { databases: ['web'] as ['web'] },
      { tools: ['cli'] },
      { syncUsers: ['owner@example.com'] },
    ]) {
      expect(
        collaboratorChannel(
          { ...sa, peers: sa.peers.map((peer) => ({ ...peer, ...patch })) },
          manager,
          request,
        ),
      ).toBe(false)
    }
    expect(collaboratorChannel(sa, { ...manager, manage: undefined }, request)).toBe(false)
    expect(
      collaboratorChannel(
        sa,
        { ...manager, manage: { guest: guest.name, expiresAt: Date.now() - 1 } },
        request,
      ),
    ).toBe(false)
  })

  it.each([true, false])(
    'limits the managed guest to Team regardless of dial direction (guest dials: %s)',
    async (outbound) => {
      const p = await managedPair()
      p.sa.peers[0].dial = outbound
      p.sb.peers[0].dial = !outbound
      const served = vi.fn()
      const server = createHttpServer((req, res) => {
        served()
        res.end(JSON.stringify({ peer: req.headers[FLEET_PEER_HEADER] }))
      })
      cleanup.push(() => new Promise<void>((resolve) => server.close(() => resolve())))
      await new Promise<void>((resolve) => server.listen(p.sb.syncSocket, resolve))
      const [listener, dialer] = outbound ? [p.fb, p.fa] : [p.fa, p.fb]
      await listener.start()
      await dialer.start()
      await vi.waitFor(() => expect(p.fb.status()[0]?.connected).toBe(true))
      const socket = join(p.sa.peerRoot, p.b.name, 'sync.sock')
      expect(await exchange(join(p.sb.peerRoot, p.a.name, 'control.sock'), 'hello')).toBe('hello')
      for (const [method, path] of [
        ['GET', trust.TEAM_AGENT_ROUTE],
        ['POST', '/sync/changes'],
        ['GET', '/sync/hello'],
        ['POST', '/sync/team-agent?peer=spoof'],
        ['POST', '/sync/coordination'],
      ]) {
        expect((await peerRequest(socket, method, path, {}, 2000)).status).toBe(403)
      }
      expect(
        await peerRequest(socket, 'POST', trust.TEAM_AGENT_ROUTE, {}, 2000, { fleetPeer: 'spoof' }),
      ).toMatchObject({ status: 200, body: { peer: p.a.name } })
      expect(served).toHaveBeenCalledTimes(1)
    },
  )

  it('carries one-way guest commands and closes an active control channel on revocation', async () => {
    const p = await managedPair()
    pushedLogins.mockClear()
    await p.fa.start()
    await p.fb.start()
    await vi.waitFor(() => expect(p.fb.status()[0]?.connected).toBe(true))
    const path = join(p.sb.peerRoot, p.a.name)
    const reverse = join(p.sa.peerRoot, p.b.name)
    const run = (root: string) =>
      requestExec(
        join(root, 'exec.sock'),
        [process.execPath, '-e', "process.stdout.write('ok')"],
        Buffer.alloc(0),
      )
    expect(await run(path)).toMatchObject({ code: 0, ended: true, stdout: 'ok' })
    expect(await run(reverse)).toMatchObject({ ended: false, stdout: '' })
    for (const root of [path, reverse]) {
      for (const file of ['jobs', 'logins', 'sync', ...(root === reverse ? ['control'] : [])]) {
        await new Promise<void>((resolve, reject) => {
          const socket = createConnection(join(root, file + '.sock'))
          socket.on('data', () => reject(new Error('Unexpected data from ' + file)))
          socket.once('close', () => resolve())
          socket.on('error', () => {})
          socket.once('connect', () => socket.write('probe'))
        })
      }
    }
    expect(pushedLogins).not.toHaveBeenCalled()
    const socket = createConnection(join(path, 'control.sock'))
    const received = new Promise<string>((done, fail) => {
      socket.once('data', (chunk) => done(chunk.toString()))
      socket.once('error', fail)
    })
    socket.write('running')
    expect(await received).toBe('running')
    const closed = new Promise<void>((resolve) => socket.once('close', () => resolve()))
    p.setPins([p.guest, { ...p.manager, manage: undefined }])
    await closed
    expect(await run(path)).toMatchObject({ ended: false, stdout: '' })
  })

  it('expires idle control connections even if no periodic pin refresh is due', async () => {
    const p = await managedPair()
    p.sa.statusMs = 60000
    const start = Date.now()
    const clock = vi.spyOn(Date, 'now').mockReturnValue(start)
    try {
      p.setPins([
        p.guest,
        { ...p.manager, manage: { guest: p.guest.name, expiresAt: start + 300 } },
      ])
      await p.fa.start()
      await p.fb.start()
      await vi.waitFor(() => expect(p.fb.status()[0]?.connected).toBe(true))
      const path = join(p.sb.peerRoot, p.a.name, 'control.sock')
      expect(await exchange(path, 'ready')).toBe('ready')
      clock.mockReturnValue(start + 301)
      await vi.waitFor(() => expect(p.fa.status()[0]?.connected).toBe(false))
    } finally {
      clock.mockRestore()
    }
  })

  it('blocks exec, control, jobs, logins, and forwards for collaborator peers while allowing authenticated sync', async () => {
    const p = await pair()
    pushedLogins.mockClear()
    p.setPins([
      { name: p.a.name, publicKey: p.a.publicKey, role: 'collaborator' },
      { name: p.b.name, publicKey: p.b.publicKey, role: 'full' },
    ])
    await echo(p.sb.controlSocket)
    const syncSrv = createHttpServer((req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          url: req.url,
          authPeer: req.headers[FLEET_PEER_HEADER] ?? null,
        }),
      )
    })
    cleanup.push(() => new Promise<void>((resolve) => syncSrv.close(() => resolve())))
    await new Promise<void>((resolve) => syncSrv.listen(p.sb.syncSocket, resolve))
    await p.fb.start()
    await p.fa.start()
    await vi.waitFor(() => expect(p.fb.status()[0]?.connected).toBe(true))

    // Collaborator connecting NEVER triggers automatic tool login push.
    await new Promise<void>((resolve) => setTimeout(resolve, 60))
    expect(pushedLogins).not.toHaveBeenCalled()

    // Collaborator cannot open control, exec, jobs, or logins channels on full peer B.
    for (const target of ['control', 'jobs', 'logins'] as const) {
      await expect(
        new Promise<void>((resolve, reject) => {
          const sock = createConnection(join(p.sa.peerRoot, `peer-b/${target}.sock`))
          sock.on('data', () => reject(new Error(`${target} should not return data`)))
          sock.once('close', () => resolve())
          sock.once('connect', () =>
            sock.write(
              target === 'logins'
                ? JSON.stringify({
                    operation: 'list',
                    args: [],
                    caller: { role: 'agent', machine: 'peer-a' },
                  })
                : 'probe',
            ),
          )
        }),
      ).resolves.toBeUndefined()
    }
    const execRes = await requestExec(
      join(p.sa.peerRoot, 'peer-b/exec.sock'),
      [process.execPath, '-e', 'console.log(1)'],
      Buffer.alloc(0),
    )
    expect(execRes).toMatchObject({ ended: false, stdout: '' })

    // pushLoginGrants refuses collaborator recipients even when invoked directly.
    const pinsSpy = vi.spyOn(trust, 'readPins').mockReturnValue([
      { name: p.b.name, publicKey: p.b.publicKey, role: 'full' },
      { name: p.a.name, publicKey: p.a.publicKey, role: 'collaborator' },
    ])
    try {
      await expect(
        pushLoginGrants(p.sb, p.a.name, { HOME: join(p.root, 'home-b') }),
      ).rejects.toThrow(/Collaborator peers do not receive fleet login snapshots/)
    } finally {
      pinsSpy.mockRestore()
    }

    // Collaborator IS allowed on sync, and Fleet binds x-aico-fleet-peer to peer-a while stripping spoofed headers.
    const syncReply = await new Promise<{ status: number; body: string }>((resolve, reject) => {
      const req = httpRequest(
        {
          socketPath: join(p.sa.peerRoot, 'peer-b/sync.sock'),
          path: '/sync/changes?set=web&since=0&limit=10&peer=peer-a',
          method: 'GET',
          headers: { [FLEET_PEER_HEADER]: 'aico' },
        },
        (res) => {
          let body = ''
          res.on('data', (chunk) => {
            body += chunk
          })
          res.on('end', () => resolve({ status: res.statusCode ?? 0, body }))
        },
      )
      req.on('error', reject)
      req.end()
    })
    expect(syncReply.status).toBe(200)
    expect(JSON.parse(syncReply.body)).toEqual({
      url: '/sync/changes?set=web&since=0&limit=10&peer=peer-a',
      authPeer: 'peer-a',
    })
  })

  it('also blocks exec and control for legacy full-pinned wan/peerHub collaborator peers', async () => {
    const p = await pair()
    const firstPeer = p.sb.peers[0]
    expect(firstPeer).toBeDefined()
    if (!firstPeer) throw new Error('expected initial peer')
    p.sb.peers = [{ ...firstPeer, wan: true, peerHub: true }]
    p.setPins([
      { name: p.a.name, publicKey: p.a.publicKey, role: 'full' },
      { name: p.b.name, publicKey: p.b.publicKey, role: 'full' },
    ])
    await echo(p.sb.controlSocket)
    await p.fb.start()
    await p.fa.start()
    await vi.waitFor(() => expect(p.fb.status()[0]?.connected).toBe(true))

    const execRes = await requestExec(
      join(p.sa.peerRoot, 'peer-b/exec.sock'),
      [process.execPath, '-e', 'console.log(1)'],
      Buffer.alloc(0),
    )
    expect(execRes).toMatchObject({ ended: false, stdout: '' })
  })
})
