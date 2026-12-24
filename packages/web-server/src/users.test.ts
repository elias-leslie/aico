import { createHash, generateKeyPairSync, type KeyObject, sign } from 'node:crypto'
import { once } from 'node:events'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { request, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { WebSocket } from 'ws'
import { type AccessConfig, AccessVerifier } from './access'
import { buildApi } from './api'
import { Asks } from './asks'
import { SCHEMA_VERSION, WebStore } from './db'
import { createWebServer } from './server'
import { Shows } from './shows'
import { TerminalHub, type TerminalLink } from './terminal'
import { descriptor, FakeTether } from './testing'
import { QUIET } from './testing-notices'
import { canAccessHost, loadUsersConfig, resolvePermissions, UserDirectory } from './users'

const TEAM = 'team.cloudflareaccess.com'
const AUD = 'a'.repeat(64)
const PHONE_AUD = 'b'.repeat(64)
const NOW = Math.floor(Date.now() / 1000) * 1000

const accessConfig: AccessConfig = {
  teamDomain: TEAM,
  audiences: { 'collab.example': AUD, 'phone.example': PHONE_AUD },
}

const pair = generateKeyPairSync('rsa', { modulusLength: 2048 })
const jwk = { ...pair.publicKey.export({ format: 'jwk' }), kid: 'k1' }

function jwt(claims: Record<string, unknown> = {}, key: KeyObject = pair.privateKey) {
  const enc = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url')
  const body = `${enc({ alg: 'RS256', kid: 'k1', typ: 'JWT' })}.${enc({
    aud: [AUD],
    iss: `https://${TEAM}`,
    type: 'app',
    exp: NOW / 1000 + 600,
    nbf: NOW / 1000 - 10,
    ...claims,
  })}`
  return `${body}.${sign('RSA-SHA256', Buffer.from(body), key).toString('base64url')}`
}

function edgeHeaders(token?: string, host = 'collab.example') {
  return {
    host,
    'cf-ray': '8f0000000000-IAD',
    'cf-connecting-ip': '203.0.113.9',
    ...(token ? { 'cf-access-jwt-assertion': token } : {}),
  }
}

function makeVerifier() {
  return new AccessVerifier(
    accessConfig,
    async () => [jwk],
    () => NOW,
  )
}

function httpRequest(
  port: number,
  method: string,
  path: string,
  headers: Record<string, string>,
  body?: unknown,
): Promise<{ status: number; json: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body)
    const req = request(
      {
        host: '127.0.0.1',
        port,
        method,
        path,
        headers: {
          ...headers,
          ...(payload
            ? {
                'content-type': 'application/json',
                'content-length': String(Buffer.byteLength(payload)),
              }
            : {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (chunk: Buffer) => chunks.push(chunk))
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8')
          resolve({ status: res.statusCode ?? 0, json: text ? JSON.parse(text) : {} })
        })
      },
    )
    req.on('error', reject)
    if (payload) req.write(payload)
    req.end()
  })
}

function fakeLink(): {
  link: TerminalLink
  written: string[]
  pasted: string[]
  resized: { cols: number; rows: number }[]
} {
  const written: string[] = []
  const pasted: string[] = []
  const resized: { cols: number; rows: number }[] = []
  let closed = false
  const link: TerminalLink = {
    pid: 4242,
    cols: 0,
    rows: 0,
    ready: Promise.resolve(),
    get closed() {
      return closed
    },
    write(text: string) {
      written.push(text)
    },
    paste(text: string) {
      pasted.push(text)
    },
    reseed() {},
    repaint() {},
    setHistoryLines() {},
    resize(cols: number, rows: number) {
      resized.push({ cols, rows })
      this.cols = cols
      this.rows = rows
    },
    async settleSize() {},
    async windowState() {
      return { cols: 120, rows: 30, pinned: false, clients: [4242] }
    },
    kill() {
      closed = true
    },
    refusedByHost: false,
    onData() {
      return () => {}
    },
    onExit() {
      return () => {}
    },
    delivered() {},
  }
  return { link, written, pasted, resized }
}

function parseControlFrames(frames: Buffer[]): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = []
  for (const buf of frames) {
    if (buf[0] !== 0x02) continue
    try {
      out.push(JSON.parse(buf.subarray(1).toString('utf8')))
    } catch {
      // ignore non-json
    }
  }
  return out
}

describe('AccessVerifier.verify and UserDirectory', () => {
  it('extracts normalized lowercase email from a valid Access JWT', async () => {
    const access = makeVerifier()
    const ok = await access.verify(edgeHeaders(jwt({ email: 'Alice@Gmail.com' })))
    expect(ok).toEqual({
      ok: true,
      identity: { viaCloudflare: true, email: 'alice@gmail.com' },
      expiresAt: NOW + 600_000,
    })

    const svc = await access.verify(edgeHeaders(jwt({ aud: [PHONE_AUD] }), 'phone.example'))
    expect(svc).toEqual({
      ok: true,
      identity: { viaCloudflare: true, email: null },
      expiresAt: NOW + 600_000,
    })

    const local = await access.verify({ host: '127.0.0.1:3002' })
    expect(local).toEqual({
      ok: true,
      identity: { viaCloudflare: false, email: null },
      expiresAt: null,
    })
  })

  it('loads and validates users.json cleanly and returns null when absent', () => {
    const dir = mkdtempSync(join(tmpdir(), 'aico-users-'))
    try {
      expect(loadUsersConfig(join(dir, 'missing.json'))).toBeNull()

      const validFile = join(dir, 'users.json')
      writeFileSync(
        validFile,
        JSON.stringify({
          users: [
            { email: 'Owner@Gmail.com', name: 'Owner', role: 'owner' },
            { email: 'partner@gmail.com', name: 'Partner', role: 'collaborator' },
          ],
        }),
      )
      expect(loadUsersConfig(validFile)).toEqual({
        users: [
          { email: 'owner@gmail.com', name: 'Owner', role: 'owner' },
          { email: 'partner@gmail.com', name: 'Partner', role: 'collaborator' },
        ],
      })

      const badNoOwner = join(dir, 'no-owner.json')
      writeFileSync(
        badNoOwner,
        JSON.stringify({ users: [{ email: 'a@b.com', name: 'A', role: 'collaborator' }] }),
      )
      expect(() => loadUsersConfig(badNoOwner)).toThrow(/owner/)

      const badDup = join(dir, 'dup.json')
      writeFileSync(
        badDup,
        JSON.stringify({
          users: [
            { email: 'a@b.com', name: 'A', role: 'owner' },
            { email: 'A@b.com', name: 'B', role: 'collaborator' },
          ],
        }),
      )
      expect(() => loadUsersConfig(badDup)).toThrow(/duplicate/)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('keeps a restored shared hub local when its directory is missing', () => {
    const store = new WebStore(':memory:', { hostName: 'standby' })
    try {
      expect(store.hasSharedAccessHistory()).toBe(false)
      store.setSessionOwner('shared', 'collab@example.com', 'Partner')
      const users = new UserDirectory(null, store.hasSharedAccessHistory())
      for (const email of ['collab@example.com', null]) {
        expect(users.resolve({ viaCloudflare: true, email }, { phoneHost: !email })).toEqual({
          ok: false,
          refusal: 'user_not_allowed',
        })
      }
      expect(users.resolve({ viaCloudflare: false, email: null })).toMatchObject({
        ok: true,
        user: { role: 'owner', mode: 'local' },
      })
      users.replace({ users: [{ email: 'owner@example.com', name: 'Owner', role: 'owner' }] })
      expect(users.resolve({ viaCloudflare: true, email: 'owner@example.com' })).toMatchObject({
        ok: true,
      })
    } finally {
      store.close()
    }
  })

  it('resolves allowlisted users, refuses unlisted Gmail, and preserves single-user defaults', () => {
    const single = new UserDirectory(null)
    expect(single.enabled).toBe(false)
    expect(single.resolve({ viaCloudflare: true, email: 'anyone@gmail.com' })).toMatchObject({
      ok: true,
      user: {
        email: 'anyone@gmail.com',
        name: 'local',
        role: 'owner',
        mode: 'cloudflare-access',
        multiUser: false,
      },
    })

    const multi = new UserDirectory({
      users: [
        { email: 'owner@gmail.com', name: 'Owner', role: 'owner' },
        { email: 'partner@gmail.com', name: 'Partner', role: 'collaborator' },
      ],
    })
    expect(multi.resolve({ viaCloudflare: false, email: null })).toMatchObject({
      ok: true,
      user: {
        email: 'owner@gmail.com',
        name: 'Owner',
        role: 'owner',
        mode: 'local',
        multiUser: true,
      },
    })
    expect(multi.resolve({ viaCloudflare: true, email: 'partner@gmail.com' })).toMatchObject({
      ok: true,
      user: {
        email: 'partner@gmail.com',
        name: 'Partner',
        role: 'collaborator',
        mode: 'cloudflare-access',
        multiUser: true,
      },
    })
    expect(multi.resolve({ viaCloudflare: true, email: 'stranger@gmail.com' })).toEqual({
      ok: false,
      refusal: 'user_not_allowed',
    })
    expect(multi.resolve({ viaCloudflare: true, email: null }, { phoneHost: true })).toMatchObject({
      ok: true,
      user: { email: 'owner@gmail.com', role: 'owner', multiUser: true },
    })
  })

  it('validates permissions.hosts in users.json and evaluates canAccessHost accurately', () => {
    const dir = mkdtempSync(join(tmpdir(), 'aico-hosts-'))
    try {
      const file = join(dir, 'users.json')
      writeFileSync(
        file,
        JSON.stringify({
          users: [
            {
              email: 'owner@gmail.com',
              name: 'Owner',
              role: 'owner',
              permissions: { hosts: ['collab-only'] },
            },
            {
              email: 'legacy@gmail.com',
              name: 'Legacy',
              role: 'collaborator',
              permissions: { projects: ['seeyousunday'] },
            },
            {
              email: 'pinned@gmail.com',
              name: 'Pinned',
              role: 'collaborator',
              permissions: {
                projects: ['seeyousunday'],
                hosts: ['Collab-Kasadis-Gem', 'collab-kasadis-gem'],
              },
            },
          ],
        }),
      )
      const loaded = loadUsersConfig(file)
      expect(loaded?.users[0]?.permissions?.hosts).toBe('all')
      expect(loaded?.users[1]?.permissions?.hosts).toEqual([])
      expect(loaded?.users[1]?.permissions?.interactiveTerminals).toBe(false)
      expect(loaded?.users[1]?.permissions?.managePreviews).toBe(false)
      expect(loaded?.users[1]?.permissions?.linkPeerHub).toBe(false)
      expect(loaded?.users[1]?.permissions?.viewChanges).toBe(false)
      expect(loaded?.users[1]?.permissions?.reviewChanges).toBe(false)
      expect(loaded?.users[1]?.permissions?.yourSessions).toBe('hidden')
      expect(loaded?.users[2]?.permissions?.hosts).toEqual(['collab-kasadis-gem'])

      const badHost = join(dir, 'bad-host.json')
      writeFileSync(
        badHost,
        JSON.stringify({
          users: [
            { email: 'owner@gmail.com', name: 'Owner', role: 'owner' },
            {
              email: 'bad@gmail.com',
              name: 'Bad',
              role: 'collaborator',
              permissions: { hosts: ['not a valid host!'] },
            },
          ],
        }),
      )
      expect(() => loadUsersConfig(badHost)).toThrow(/invalid host/)

      const dirUsers = new UserDirectory(loaded)
      const ownerRes = dirUsers.resolve({ viaCloudflare: true, email: 'owner@gmail.com' })
      const legacyRes = dirUsers.resolve({ viaCloudflare: true, email: 'legacy@gmail.com' })
      const pinnedRes = dirUsers.resolve({ viaCloudflare: true, email: 'pinned@gmail.com' })
      expect(ownerRes.ok && ownerRes.user.permissions.hosts).toBe('all')
      expect(legacyRes.ok && legacyRes.user.permissions.hosts).toEqual([])
      expect(pinnedRes.ok && pinnedRes.user.permissions.hosts).toEqual(['collab-kasadis-gem'])

      if (!ownerRes.ok || !legacyRes.ok || !pinnedRes.ok) throw new Error('expected ok')
      expect(canAccessHost(undefined, 'davion-sidarli', 'davion-sidarli')).toBe(true)
      expect(canAccessHost(ownerRes.user, 'davion-sidarli', 'davion-sidarli')).toBe(true)
      expect(canAccessHost(legacyRes.user, null, 'davion-sidarli')).toBe(false)
      expect(canAccessHost(pinnedRes.user, null, 'davion-sidarli')).toBe(false)
      expect(canAccessHost(pinnedRes.user, 'davion-sidarli', 'davion-sidarli')).toBe(false)
      expect(canAccessHost(pinnedRes.user, 'aico', 'davion-sidarli')).toBe(false)
      expect(canAccessHost(pinnedRes.user, 'collab-kasadis-gem', 'davion-sidarli')).toBe(true)
      expect(canAccessHost(pinnedRes.user, null, 'collab-kasadis-gem')).toBe(true)
      expect(canAccessHost(pinnedRes.user, null, undefined)).toBe(false)

      expect(resolvePermissions('owner', { hosts: ['collab-only'] }).hosts).toBe('all')
      expect(resolvePermissions('collaborator', undefined)).toEqual({
        projects: [],
        hosts: [],
        interactiveTerminals: false,
        managePreviews: false,
        linkPeerHub: false,
        viewChanges: false,
        reviewChanges: false,
        yourSessions: 'hidden',
        yourSessionsByProject: {},
      })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('normalizes dedicated VM names without granting access or accepting ambiguous reservations', () => {
    const dir = mkdtempSync(join(tmpdir(), 'aico-dedicated-hosts-'))
    try {
      const file = join(dir, 'users.json')
      const users = [
        { email: 'owner@example.com', name: 'Owner', role: 'owner' },
        { email: 'alice@example.com', name: 'Alice', role: 'collaborator' },
        {
          email: 'bob@example.com',
          name: 'Bob',
          role: 'collaborator',
          permissions: { hosts: 'all' },
        },
      ]
      const read = (dedicatedHosts: unknown) => {
        writeFileSync(file, JSON.stringify({ users, dedicatedHosts }))
        return loadUsersConfig(file)
      }
      expect(() => read([])).toThrow(/dedicatedHosts/)
      expect(() => read({ 'invalid host': 'alice@example.com' })).toThrow(/invalid/)
      expect(() => read({ 'collab-one': null })).toThrow(/email/)
      expect(() => read({ vm: 'alice@example.com', VM: 'bob@example.com' })).toThrow(/duplicate/)
      const directory = new UserDirectory(read({ 'Collab-One': ' Alice@EXAMPLE.COM ' }))
      expect(directory.dedicatedHosts).toEqual({ 'collab-one': 'alice@example.com' })
      const resolve = (email: string) => {
        const result = directory.resolve({ viaCloudflare: true, email })
        if (!result.ok) throw new Error('Expected allowed user')
        return result.user
      }
      expect(canAccessHost(resolve('owner@example.com'), 'collab-one')).toBe(true)
      expect(canAccessHost(resolve('alice@example.com'), 'collab-one')).toBe(false)
      const bob = resolve('bob@example.com')
      expect(canAccessHost(bob, null, 'COLLAB-ONE')).toBe(false)
      expect(canAccessHost(bob, 'local', 'collab-one')).toBe(false)
      expect(canAccessHost(bob, 'collab-other')).toBe(true)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('Multi-user HTTP API, per-user seen state, and server-enforced watch mode', () => {
  let server: Server
  let port: number
  let store: WebStore
  let tether: FakeTether
  let linkState: ReturnType<typeof fakeLink>

  beforeEach(async () => {
    store = new WebStore(':memory:', { hostName: 'collab-gem' })
    tether = new FakeTether()
    tether.sessions.set(
      'deadbeef',
      descriptor({ id: 'deadbeef', label: 'sys', tool: 'claude-code' }),
    )
    store.setSessionOwner('deadbeef', 'owner@gmail.com', 'Owner')
    linkState = fakeLink()

    const asks = new Asks({ tether: tether.client, publicHost: null, notices: QUIET })
    const shows = new Shows({ tether: tether.client })
    const api = buildApi({
      tether: tether.client,
      store,
      asks,
      shows,
      localHostName: 'collab-gem',
      uploads: { dir: tmpdir(), remoteDir: '~/uploads', maxBytes: 1024, maxAgeMs: 60_000 },
    })
    api.on('POST', '/api/admin-only', () => ({ ok: true }), { ownerOnly: true })

    const terminals = new TerminalHub({
      tether: tether.client,
      historyLines: 200,
      touched: () => {},
      sessionOwner: (id) => store.sessionOwner(id),
      localHostName: 'collab-gem',
      openLink: () => linkState.link,
    })

    const users = new UserDirectory({
      users: [
        { email: 'owner@gmail.com', name: 'Owner', role: 'owner' },
        {
          email: 'partner@gmail.com',
          name: 'Partner',
          role: 'collaborator',
          permissions: {
            projects: 'all',
            hosts: ['collab-gem'],
            interactiveTerminals: true,
            managePreviews: true,
            linkPeerHub: true,
            viewChanges: true,
            reviewChanges: true,
            yourSessions: 'join',
          },
        },
        { email: 'unconfigured@gmail.com', name: 'Unconfigured', role: 'collaborator' },
      ],
    })

    server = createWebServer(
      {
        allowedHostnames: ['127.0.0.1', 'collab.example'],
        allowedOrigins: ['https://collab.example'],
        phoneHosts: ['phone.example'],
        access: accessConfig,
      },
      api,
      terminals,
      undefined,
      makeVerifier(),
      users,
    )
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    port = (server.address() as AddressInfo).port
  })

  afterEach(async () => {
    server.closeAllConnections?.()
    await new Promise<void>((resolve) => server.close(() => resolve()))
    store.close()
  })

  it('migrates web.db to schema 5 and isolates per-user seen timestamps and session owners', async () => {
    expect(store.meta('schema_version')).toBe(String(SCHEMA_VERSION))
    const ownerJwt = jwt({ email: 'owner@gmail.com' })
    const partnerJwt = jwt({ email: 'partner@gmail.com' })

    // Owner marks session seen; partner should still see seen_at = null.
    const markOwner = await httpRequest(port, 'POST', '/api/sessions/seen', edgeHeaders(ownerJwt), {
      ids: ['deadbeef'],
    })
    expect(markOwner.status).toBe(200)

    const ownerSession = await httpRequest(
      port,
      'GET',
      '/api/sessions/deadbeef',
      edgeHeaders(ownerJwt),
    )
    expect(ownerSession.status).toBe(200)
    expect(ownerSession.json.seen_at).toBeTypeOf('number')
    expect(ownerSession.json.owner_email).toBe('owner@gmail.com')
    expect(ownerSession.json.owner_name).toBe('Owner')

    const partnerSession = await httpRequest(
      port,
      'GET',
      '/api/sessions/deadbeef',
      edgeHeaders(partnerJwt),
    )
    expect(partnerSession.status).toBe(200)
    expect(partnerSession.json.seen_at).toBeNull()
    expect(partnerSession.json.owner_email).toBe('owner@gmail.com')
  })

  it('shows the local session host once on an interactive collaboration hub', async () => {
    tether.hostRows = [{ name: 'collab-gem', state: 'connected', ssh: 'other', sessions: 1 }]
    const partner = edgeHeaders(jwt({ email: 'partner@gmail.com' }))
    expect(await httpRequest(port, 'GET', '/api/session-hosts', partner)).toEqual({
      status: 200,
      json: { hostname: 'collab-gem', items: [] },
    })
    const unconfigured = edgeHeaders(jwt({ email: 'unconfigured@gmail.com' }))
    expect((await httpRequest(port, 'GET', '/api/session-hosts', unconfigured)).status).toBe(403)
  })

  it('exposes verified identity on /api/auth/session, refuses unlisted emails, and enforces ownerOnly routes', async () => {
    const ownerJwt = jwt({ email: 'owner@gmail.com' })
    const partnerJwt = jwt({ email: 'partner@gmail.com' })
    const strangerJwt = jwt({ email: 'stranger@gmail.com' })

    const authPartner = await httpRequest(port, 'GET', '/api/auth/session', edgeHeaders(partnerJwt))
    expect(authPartner.status).toBe(200)
    expect(authPartner.json).toEqual({
      localMachine: 'collab-gem',
      enabled: true,
      mode: 'cloudflare-access',
      authenticated: true,
      identity: 'partner@gmail.com',
      email: 'partner@gmail.com',
      name: 'Partner',
      role: 'collaborator',
      permissions: {
        projects: 'all',
        hosts: ['collab-gem'],
        interactiveTerminals: true,
        managePreviews: true,
        linkPeerHub: true,
        viewChanges: true,
        reviewChanges: true,
        yourSessions: 'join',
        yourSessionsByProject: {},
      },
    })

    // Collaborator with no permissions block fails closed (gets nothing).
    const unconfiguredJwt = jwt({ email: 'unconfigured@gmail.com' })
    const authUnconfigured = await httpRequest(
      port,
      'GET',
      '/api/auth/session',
      edgeHeaders(unconfiguredJwt),
    )
    expect(authUnconfigured.status).toBe(200)
    expect(authUnconfigured.json).not.toHaveProperty('localMachine')
    expect(authUnconfigured.json.permissions).toEqual({
      projects: [],
      hosts: [],
      interactiveTerminals: false,
      managePreviews: false,
      linkPeerHub: false,
      viewChanges: false,
      reviewChanges: false,
      yourSessions: 'hidden',
      yourSessionsByProject: {},
    })
    expect(
      (await httpRequest(port, 'GET', '/api/sessions/deadbeef', edgeHeaders(unconfiguredJwt)))
        .status,
    ).toBe(403)

    const refused = await httpRequest(port, 'GET', '/api/auth/session', edgeHeaders(strangerJwt))
    expect(refused.status).toBe(403)
    expect(refused.json.error).toBe('user_not_allowed')

    const adminPartner = await httpRequest(port, 'POST', '/api/admin-only', edgeHeaders(partnerJwt))
    expect(adminPartner.status).toBe(403)
    expect(adminPartner.json.error).toBe('owner_required')

    const adminOwner = await httpRequest(port, 'POST', '/api/admin-only', edgeHeaders(ownerJwt))
    expect(adminOwner.status).toBe(200)
    expect(adminOwner.json).toEqual({ ok: true })
  })

  it('attaches collaborator watch-only by default, drops input/paste, and allows explicit interactive join', async () => {
    const partnerJwt = jwt({ email: 'partner@gmail.com' })
    const frames: Buffer[] = []
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/deadbeef`, {
      headers: {
        ...edgeHeaders(partnerJwt),
        origin: 'https://collab.example',
      },
    })
    ws.on('message', (data) => {
      frames.push(Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer))
    })
    await new Promise<void>((resolve, reject) => {
      ws.once('open', resolve)
      ws.once('error', reject)
    })

    // Wait for initial control frames (transport + access_mode: watch).
    await new Promise((resolve) => setTimeout(resolve, 100))
    const initial = parseControlFrames(frames)
    expect(initial.find((f) => f.access_mode === 'watch')).toMatchObject({ can_join: true })

    // Attempt to type, paste, and resize while in watch mode: server must drop all of them.
    ws.send('rm -rf /\n')
    ws.send(JSON.stringify({ __ctrl: true, paste: 'pasted' }))
    ws.send(JSON.stringify({ __ctrl: true, resize: { cols: 80, rows: 24 }, claim: true }))
    await new Promise((resolve) => setTimeout(resolve, 80))
    expect(linkState.written).toEqual([])
    expect(linkState.pasted).toEqual([])
    expect(linkState.resized).toEqual([])

    // Explicitly switch to interactive mode: typing and paste now work.
    ws.send(JSON.stringify({ __ctrl: true, interactive: true }))
    await new Promise((resolve) => setTimeout(resolve, 60))
    expect(parseControlFrames(frames).some((f) => f.access_mode === 'interactive')).toBe(true)

    ws.send('hello')
    ws.send(JSON.stringify({ __ctrl: true, paste: 'world' }))
    await new Promise((resolve) => setTimeout(resolve, 60))
    expect(linkState.written).toEqual(['hello'])
    expect(linkState.pasted).toEqual(['world'])

    // Return to watch mode: input dropped again.
    ws.send(JSON.stringify({ __ctrl: true, interactive: false }))
    await new Promise((resolve) => setTimeout(resolve, 60))
    ws.send('blocked-again')
    await new Promise((resolve) => setTimeout(resolve, 60))
    expect(linkState.written).toEqual(['hello'])

    ws.close()
  })

  it('refuses unlisted Cloudflare Access users on WebSocket upgrade', async () => {
    const strangerJwt = jwt({ email: 'stranger@gmail.com' })
    const status = await new Promise<number>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/deadbeef`, {
        headers: {
          ...edgeHeaders(strangerJwt),
          origin: 'https://collab.example',
        },
      })
      ws.once('unexpected-response', (_req, res) => resolve(res.statusCode ?? 0))
      ws.once('open', () => {
        ws.close()
        reject(new Error('expected upgrade refusal'))
      })
    })
    expect(status).toBe(403)
  })
})

describe('Host execution pinning (allowedHosts) across panes, sessions, files, uploads, and WebSockets', () => {
  let dir: string
  let server: Server
  let port: number
  let store: WebStore
  let tether: FakeTether
  let linkState: ReturnType<typeof fakeLink>
  let localPaneId: string
  let collabPaneId: string
  let users: UserDirectory

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'aico-host-pin-'))
    store = new WebStore(':memory:', { hostName: 'davion-sidarli' })
    tether = new FakeTether()
    tether.hostRows = [
      { name: 'collab-kasadis-gem', state: 'connected', ssh: 'collab-kasadis-gem', sessions: 1 },
      { name: 'collab-nate-mbp', state: 'connected', ssh: 'collab-nate-mbp', sessions: 0 },
      { name: 'aico', state: 'connected', ssh: 'aico', sessions: 1 },
    ]
    tether.hostAnswers.set('GET /v1/sessions/bbbb2222/files/tree', {
      status: 200,
      body: { host: 'collab-kasadis-gem', path: '', entries: [] },
    })

    // Local personal workstation session on davion-sidarli (host: null).
    tether.sessions.set(
      'aaaa1111',
      descriptor({
        id: 'aaaa1111',
        projectId: 'seeyousunday',
        projectRoot: dir,
        label: 'local-sys',
        tool: 'shell',
        host: null,
      }),
    )
    // Allowed collab host session on collab-kasadis-gem.
    tether.sessions.set(
      'bbbb2222',
      descriptor({
        id: 'bbbb2222',
        projectId: 'seeyousunday',
        projectRoot: '/home/kasadis/workspaces/seeyousunday',
        label: 'collab-sys',
        tool: 'shell',
        host: 'collab-kasadis-gem',
      }),
    )
    // Ungranted remote host session on aico CT 190.
    tether.sessions.set(
      'cccc3333',
      descriptor({
        id: 'cccc3333',
        projectId: 'seeyousunday',
        projectRoot: '/srv/seeyousunday',
        label: 'ct190-sys',
        tool: 'shell',
        host: 'aico',
      }),
    )

    const pLocal = store.createPane({
      projectId: 'seeyousunday',
      name: 'Local SYS',
      activeMode: 'shell',
    })
    store.link('aaaa1111', pLocal.id, 'shell')
    localPaneId = pLocal.id

    const pCollab = store.createPane({
      projectId: 'seeyousunday',
      name: 'Collab SYS',
      activeMode: 'shell',
    })
    store.link('bbbb2222', pCollab.id, 'shell')
    collabPaneId = pCollab.id

    const pAico = store.createPane({
      projectId: 'seeyousunday',
      name: 'Aico CT190',
      activeMode: 'shell',
    })
    store.link('cccc3333', pAico.id, 'shell')

    linkState = fakeLink()
    const asks = new Asks({ tether: tether.client, publicHost: null, notices: QUIET })
    const shows = new Shows({ tether: tether.client })
    const api = buildApi({
      tether: tether.client,
      store,
      asks,
      shows,
      users: () => users,
      localHostName: 'davion-sidarli',
      uploads: { dir, remoteDir: '~/uploads', maxBytes: 4096, maxAgeMs: 60_000 },
    })

    const terminals = new TerminalHub({
      tether: tether.client,
      historyLines: 200,
      touched: () => {},
      sessionOwner: (id) => store.sessionOwner(id),
      localHostName: 'davion-sidarli',
      openLink: () => linkState.link,
    })

    users = new UserDirectory({
      users: [
        { email: 'owner@gmail.com', name: 'Owner', role: 'owner' },
        {
          email: 'nate@gmail.com',
          name: 'Nate',
          role: 'collaborator',
          permissions: {
            projects: ['seeyousunday'],
            hosts: ['collab-kasadis-gem'],
            interactiveTerminals: true,
            managePreviews: true,
            linkPeerHub: true,
            viewChanges: true,
            reviewChanges: true,
            yourSessions: 'join',
          },
        },
        {
          email: 'multi@gmail.com',
          name: 'Multi',
          role: 'collaborator',
          permissions: {
            projects: ['seeyousunday'],
            hosts: ['collab-kasadis-gem', 'collab-nate-mbp'],
            interactiveTerminals: true,
            managePreviews: true,
            linkPeerHub: true,
            viewChanges: true,
            reviewChanges: true,
            yourSessions: 'join',
          },
        },
      ],
    })

    server = createWebServer(
      {
        allowedHostnames: ['127.0.0.1', 'collab.example'],
        allowedOrigins: ['https://collab.example'],
        phoneHosts: ['phone.example'],
        access: accessConfig,
      },
      api,
      terminals,
      undefined,
      makeVerifier(),
      users,
    )
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    port = (server.address() as AddressInfo).port
  })

  afterEach(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()))
    store.close()
    rmSync(dir, { recursive: true, force: true })
  })

  it('keeps dedicated VM sessions, tools, files and terminals private despite broad grants', async () => {
    users.replace({
      dedicatedHosts: { 'collab-kasadis-gem': 'nate@gmail.com' },
      users: [
        ...users.list(),
        {
          email: 'wildcard@example.com',
          name: 'Wildcard',
          role: 'collaborator',
          permissions: resolvePermissions('owner'),
        },
      ],
    })
    const host = 'collab-kasadis-gem'
    for (const email of ['owner@gmail.com', 'nate@gmail.com']) {
      const permitted = edgeHeaders(jwt({ email }))
      expect((await httpRequest(port, 'GET', '/api/sessions/bbbb2222', permitted)).status).toBe(200)
    }
    for (const email of ['multi@gmail.com', 'wildcard@example.com']) {
      const headers = edgeHeaders(jwt({ email }))
      const roster = await httpRequest(port, 'GET', '/api/session-hosts', headers)
      expect(roster.json.items).toEqual([{ name: 'collab-nate-mbp', state: 'connected' }])
      const sessions = await httpRequest(port, 'GET', '/api/sessions', headers)
      expect(sessions.json.items).not.toContainEqual(expect.objectContaining({ id: 'bbbb2222' }))
      for (const path of [
        '/api/sessions/bbbb2222',
        '/api/sessions/bbbb2222/files/tree',
        `/api/panes/${collabPaneId}/files/tree`,
        `/api/projects?host=${host}`,
        `/api/agent-tools?host=${host}`,
      ]) {
        expect((await httpRequest(port, 'GET', path, headers)).status, path).toBe(403)
      }
      const create = await httpRequest(port, 'POST', '/api/panes', headers, {
        pane_type: 'project',
        project_id: 'seeyousunday',
        pane_name: 'Denied',
        agent_tool_slug: 'shell',
        host: host.toUpperCase(),
      })
      expect(create.status).toBe(403)
      const lost = await new Promise<number>((resolve, reject) => {
        const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/bbbb2222`, {
          headers: { ...headers, origin: 'https://collab.example' },
        })
        ws.once('close', resolve)
        ws.once('error', reject)
      })
      expect(lost).toBe(4003)
    }
  })

  it('ignores stale separate browser links when selecting a machine', async () => {
    vi.stubEnv('HOME', dir)
    try {
      const path = join(dir, '.config/aico/browser-hubs.json')
      mkdirSync(join(dir, '.config/aico'), { recursive: true })
      const api = '/api/session-hosts?placement=1'
      const viewer = (email: string) => edgeHeaders(jwt({ email }))
      const multi = viewer('multi@gmail.com')
      const owner = viewer('owner@gmail.com')
      const nate = viewer('nate@gmail.com')
      const link = {
        host: 'collab-nate-mbp',
        origin: 'https://collab-nate-mbp.example.org',
        project: 'seeyousunday',
      }
      const accounts = ['multi@gmail.com', 'nate@gmail.com'].map((id) =>
        createHash('sha256').update(id).digest('hex'),
      )
      const save = (settings: typeof link) =>
        writeFileSync(path, JSON.stringify([{ ...settings, accounts }]), { mode: 0o600 })
      tether.hostRows = []
      const before = (await httpRequest(port, 'GET', api, multi)).json
      save(link)
      expect((await httpRequest(port, 'GET', api, multi)).json).toEqual(before)
      for (const headers of [nate, owner])
        expect((await httpRequest(port, 'GET', api, headers)).json.browserHubs).toBeUndefined()
      const hidden = async () =>
        expect((await httpRequest(port, 'GET', api, multi)).json).toEqual(before)
      for (const origin of [
        'http://collab-nate-mbp.example.org',
        link.origin + '/go',
        'https://other.example.org',
      ]) {
        save({ ...link, origin })
        await hidden()
      }
      save({ ...link, project: 'elsewhere' })
      await hidden()
      save(link)
      chmodSync(path, 0o644)
      await hidden()
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it('keeps the missing Mac in the preferred order but can launch only on the linked Gem VM', async () => {
    const mac = 'collab-nate-mbp'
    const gem = 'collab-kasadis-gem'
    const nate = edgeHeaders(jwt({ email: 'nate@gmail.com' }))
    const owner = edgeHeaders(jwt({ email: 'owner@gmail.com' }))
    const other = edgeHeaders(jwt({ email: 'multi@gmail.com' }))
    const admin = '/api/collab/users/Nate%40gmail.com/session-hosts'
    const get = '/api/session-hosts?placement=1'
    const put = '/api/session-hosts'
    users.replace({
      dedicatedHosts: { [gem]: 'nate@gmail.com' },
      users: users.list().map((u) =>
        u.email === 'nate@gmail.com'
          ? {
              ...u,
              permissions: {
                ...resolvePermissions(u.role),
                hosts: [mac, gem, 'davion-sidarli', 'aico'],
                interactiveTerminals: true,
              },
            }
          : u,
      ),
    })
    const sleeping = {
      name: gem,
      hostname: gem,
      state: 'powered_off',
      canWake: true,
      ssh: 'private',
      sessions: 0,
      wake: { state: 'failed', error: 'owner detail' },
    }
    tether.hostRows = [sleeping]
    const expected = {
      hostname: null,
      items: [{ name: gem, state: 'powered_off', canWake: true, wake: { state: 'failed' } }],
      unlinked: [mac],
      order: [mac, gem],
    }
    expect(await httpRequest(port, 'PUT', admin, owner, { order: [mac, gem] })).toEqual({
      status: 200,
      json: expected,
    })
    expect((await httpRequest(port, 'GET', admin, owner)).json).toEqual(expected)
    expect((await httpRequest(port, 'GET', get, nate)).json).toEqual(expected)
    expect((await httpRequest(port, 'GET', get, other)).json).toEqual({
      hostname: null,
      items: [],
      unlinked: [mac],
      order: [],
    })
    expect((await httpRequest(port, 'GET', admin, other)).status).toBe(403)
    expect((await httpRequest(port, 'PUT', admin, nate, { order: [] })).status).toBe(403)
    expect((await httpRequest(port, 'GET', admin.replace('Nate', 'unknown'), owner)).status).toBe(
      404,
    )
    expect((await httpRequest(port, 'PUT', put, other, { order: [gem] })).status).toBe(422)
    expect(
      (await httpRequest(port, 'PUT', admin, owner, { order: ['davion-sidarli'] })).status,
    ).toBe(422)
    const pane = { pane_type: 'project', pane_name: 'Mac', project_id: 'seeyousunday', host: mac }
    expect((await httpRequest(port, 'POST', '/api/panes', nate, pane)).status).toBe(403)
    const guest = { name: mac, peerHub: true, ssh: 'private', sessions: 0 }
    for (const state of ['connecting', 'offline']) {
      // The health check can supply a hostname before the first control sync.
      const pending = { ...guest, state, listedAt: null, hostname: mac }
      tether.hostRows = [sleeping, pending]
      expect((await httpRequest(port, 'GET', get, nate)).json).toEqual(expected)
      expect((await httpRequest(port, 'GET', admin, owner)).json).toEqual(expected)
      expect((await httpRequest(port, 'POST', '/api/panes', nate, pane)).status).toBe(403)
      const known = { ...pending, listedAt: 123 }
      tether.hostRows = [sleeping, known]
      expect((await httpRequest(port, 'GET', get, nate)).json).toEqual({
        ...expected,
        unlinked: [],
        items: [...expected.items, { name: mac, state }],
      })
    }
    const connected = { ...guest, state: 'connected', listedAt: 456 }
    tether.hostRows = [sleeping, connected]
    expect((await httpRequest(port, 'GET', get, nate)).json).toEqual({
      ...expected,
      unlinked: [],
      items: [...expected.items, { name: mac, state: 'connected' }],
    })
    expect((await httpRequest(port, 'PUT', put, nate, { order: [gem, mac] })).json.order).toEqual([
      gem,
      mac,
    ])
    users.replace({
      dedicatedHosts: { [gem]: 'multi@gmail.com' },
      users: users.list(),
    })
    expect((await httpRequest(port, 'GET', get, nate)).json).toEqual({
      hostname: null,
      items: [{ name: mac, state: 'connected' }],
      unlinked: [],
      order: [mac],
    })
    users.replace({
      users: users.list().map((u) =>
        u.email === 'nate@gmail.com'
          ? {
              ...u,
              permissions: {
                ...resolvePermissions(u.role),
                hosts: ['other-guest'],
                interactiveTerminals: true,
              },
            }
          : u,
      ),
    })
    tether.hostRows = [{ name: 'other-guest', state: 'connected', ssh: 'private', sessions: 0 }]
    expect((await httpRequest(port, 'GET', get, nate)).json).toEqual({
      hostname: null,
      items: [{ name: 'other-guest', state: 'connected' }],
      order: [],
      unlinked: [],
      orderUnavailable: true,
    })
    expect((await httpRequest(port, 'PUT', put, nate, { order: [] })).json.order).toEqual([])
    expect((await httpRequest(port, 'GET', admin, owner)).json.order).toEqual([])
  })

  it('compares only permitted online machines and keeps the fallback order private to this account', async () => {
    const multi = edgeHeaders(jwt({ email: 'multi@gmail.com' }))
    const path = '/api/session-hosts'
    const get = `${path}?placement=1`
    const mac = 'collab-nate-mbp'
    const vm = 'collab-kasadis-gem'
    const order = [mac, vm]
    const projects = [{ id: 'seeyousunday', root: '/work' }, { id: 'private' }]
    const read = (host: string) => `/v1/projects?placement=1&host=${host}`
    const respond = (host: string, capacity?: unknown) =>
      tether.hostAnswers.set(`GET ${read(host)}`, { status: 200, body: { projects, capacity } })
    const result = (host: string, measured: boolean) => ({
      host,
      measured,
      projects: ['seeyousunday'],
    })
    await httpRequest(port, 'PUT', path, multi, { order })
    await httpRequest(port, 'GET', get, multi)
    expect(tether.callsOf('request')).toEqual([])
    expect(
      (await httpRequest(port, 'PUT', path, multi, { order, bestAvailable: 'yes' })).status,
    ).toBe(422)
    respond(mac)
    respond(vm, { cpu: 4, memory: 8 * 1024 ** 3 })
    const saved = await httpRequest(port, 'PUT', path, multi, { order, bestAvailable: true })
    expect(saved.json).toMatchObject({ bestAvailable: true, order })
    expect(saved.json.ranked).toEqual([result(vm, true), result(mac, false)])
    expect(tether.callsOf('request')).toEqual([
      ['GET', read(mac), undefined],
      ['GET', read(vm), undefined],
    ])
    // A launch already has a target. Its progress checks need the roster
    // and permissions but should make no additional machine probes.
    expect((await httpRequest(port, 'GET', get + '&rank=0', multi)).json).toMatchObject({
      order,
      bestAvailable: true,
      ranked: [],
    })
    expect(tether.callsOf('request')).toHaveLength(2)
    respond(vm, null)
    expect((await httpRequest(port, 'GET', get, multi)).json.ranked).toEqual([
      result(mac, false),
      result(vm, false),
    ])
    respond(mac, 'busy')
    tether.hostAnswers.set(`GET ${read(vm)}`, new Error('link lost'))
    expect((await httpRequest(port, 'GET', get, multi)).json.ranked).toEqual([])
    tether.hostRows = tether.hostRows.filter(({ name }) => name !== mac)
    const count = tether.callsOf('request').length
    expect(
      (await httpRequest(port, 'PUT', path, multi, { order: [mac], bestAvailable: true })).json
        .ranked,
    ).toEqual([])
    expect(tether.callsOf('request')).toHaveLength(count)
    expect(
      (await httpRequest(port, 'GET', get, edgeHeaders(jwt({ email: 'owner@gmail.com' })))).json
        .bestAvailable,
    ).toBeUndefined()
    await httpRequest(port, 'PUT', path, multi, { order })
    expect((await httpRequest(port, 'GET', get, multi)).json.bestAvailable).toBeUndefined()
  })

  it('compares local and remote capacity without waking a sleeping host or expanding revoked preferences', async () => {
    const owner = edgeHeaders(jwt({ email: 'owner@gmail.com' }))
    const path = '/api/session-hosts'
    const get = `${path}?placement=1`
    const mac = 'collab-nate-mbp'
    const vm = 'collab-kasadis-gem'
    tether.hostname = 'workstation'
    tether.hostRows = tether.hostRows.filter(({ name }) => name !== 'aico')
    tether.hostRows[0].state = 'powered_off'
    const projects = [{ id: 'aico' }]
    const read = 'GET /v1/projects?placement=1'
    tether.hostAnswers.set(read, {
      status: 200,
      body: { projects, capacity: { cpu: 1, memory: 1024 ** 3 } },
    })
    tether.hostAnswers.set(`${read}&host=${mac}`, {
      status: 200,
      body: { projects, capacity: { cpu: 64, memory: 128 * 1024 ** 3 } },
    })
    const saved = await httpRequest(port, 'PUT', path, owner, { order: [], bestAvailable: true })
    expect(saved.json.ranked).toEqual([
      { host: mac, projects: ['aico'], measured: true },
      { host: 'workstation', projects: ['aico'], measured: true },
    ])
    expect(tether.callsOf('request')).toHaveLength(2)
    await httpRequest(port, 'PUT', path, owner, { order: [vm], bestAvailable: true })
    tether.hostRows.shift()
    expect((await httpRequest(port, 'GET', get, owner)).json).toMatchObject({
      order: [],
      orderUnavailable: true,
      ranked: [],
    })
    expect(tether.callsOf('request')).toHaveLength(2)
  })

  it.each([
    // local CPU, GiB, remote CPU, GiB, remote RTT, optional scale, winner
    [0.5, 2, 8, 16, 50, undefined, 'remote'],
    [4, 8, 8, 16, 200, undefined, 'workstation'],
    [4, 8, 4, 8, 50, undefined, 'workstation'],
    [1, 1, 64, 128, 200, '1', 'workstation'],
    [0.5, 2, 8, 16, 50, '0', 'remote'],
  ] as const)(
    'balances %s CPUs and %s GiB locally against %s CPUs and %s GiB at %s ms with scale %s',
    async (cpu, gib, remoteCpu, remoteGib, ms, scale, winner) => {
      tether.hostname = 'workstation'
      tether.hostRows = [{ name: 'remote', state: 'connected', sessions: 0, ssh: 'remote' }]
      const reading = (cpu: number, gib: number) => ({
        status: 200,
        body: { projects: [{ id: 'aico' }], capacity: { cpu, memory: gib * 1024 ** 3 } },
      })
      const read = 'GET /v1/projects?placement=1'
      tether.hostAnswers.set(read, reading(cpu, gib))
      tether.hostAnswers.set(`${read}&host=remote`, reading(remoteCpu, remoteGib))
      const owner = edgeHeaders(jwt({ email: 'owner@gmail.com' }))
      vi.stubEnv('AICO_SESSION_LATENCY_SCALE_MS', scale)
      // Both reads start together, then the local socket answers in 1 ms.
      const timer = vi
        .spyOn(performance, 'now')
        .mockReturnValueOnce(0)
        .mockReturnValueOnce(0)
        .mockReturnValueOnce(1)
        .mockReturnValueOnce(ms)
      try {
        const answer = await httpRequest(port, 'PUT', '/api/session-hosts', owner, {
          bestAvailable: true,
          order: ['workstation', 'remote'],
        })
        expect(answer.json.ranked).toMatchObject([{ host: winner }, { measured: true }])
      } finally {
        timer.mockRestore()
        vi.unstubAllEnvs()
      }
    },
  )

  it('uses the physical owner machine across hubs and isolates each account’s order', async () => {
    const put = '/api/session-hosts'
    const get = '/api/session-hosts?placement=1'
    const owner = edgeHeaders(jwt({ email: 'owner@gmail.com' }))
    const nate = edgeHeaders(jwt({ email: 'nate@gmail.com' }))
    const local = 'davion-sidarli'
    const vm = 'agent-work'
    tether.hostname = local
    const worker = {
      name: vm,
      hostname: vm,
      state: 'powered_off',
      ssh: 'hidden',
      sessions: 0,
      canWake: true,
      wake: null,
    }
    tether.hostRows = [worker]
    const expected = {
      hostname: local,
      order: [local, vm],
      unlinked: [],
      items: [{ name: vm, hostname: vm, state: 'powered_off', canWake: true, wake: null }],
    }
    expect(
      (await httpRequest(port, 'PUT', put, owner, { order: [local, vm.toUpperCase()] })).json,
    ).toEqual(expected)
    for (const order of [null, vm, [42], [vm, vm.toUpperCase()], ['other'], ['local'], ['']]) {
      expect((await httpRequest(port, 'PUT', put, owner, { order })).status).toBe(422)
    }
    expect((await httpRequest(port, 'GET', get, owner)).json).toEqual(expected)
    expect((await httpRequest(port, 'GET', get, nate)).json.order).toEqual([])
    expect(
      (await httpRequest(port, 'PUT', put, nate, { email: 'owner@gmail.com', order: [vm] })).status,
    ).toBe(422)
    expect(
      (await httpRequest(port, 'GET', '/api/collab/users/owner%40gmail.com/session-hosts', nate))
        .status,
    ).toBe(403)
    // A physical machine on the primary can be known by an alias on standby.
    tether.hostRows.push({
      name: 'standby',
      hostname: 'aico',
      state: 'connected',
      ssh: 'hidden',
      sessions: 0,
    })
    await httpRequest(port, 'PUT', put, owner, { order: ['standby', local, vm] })
    expect(store.sessionHostOrder('owner@gmail.com')).toEqual(['aico', local, vm])
    expect((await httpRequest(port, 'GET', get, owner)).json.order).toEqual(['standby', local, vm])
  })

  it('lists only permitted session hosts and starts Codex on an explicit choice', async () => {
    const multi = edgeHeaders(jwt({ email: 'multi@gmail.com' }))
    const pane = {
      pane_type: 'project',
      project_id: 'seeyousunday',
      pane_name: 'SeeYouSunday',
      agent_tool_slug: 'codex',
    }
    expect((await httpRequest(port, 'GET', '/api/hosts', multi)).status).toBe(403)
    const ambiguous = await httpRequest(port, 'POST', '/api/panes', multi, pane)
    expect(ambiguous.status).toBe(403)
    expect(ambiguous.json.detail).toBe('Explicit host is required when host access is restricted')

    const sessionHosts = await httpRequest(port, 'GET', '/api/session-hosts', multi)
    expect(sessionHosts.status).toBe(200)
    expect(sessionHosts.json).toEqual({
      hostname: null,
      items: [
        { name: 'collab-kasadis-gem', state: 'connected' },
        { name: 'collab-nate-mbp', state: 'connected' },
      ],
    })
    const [choice] = sessionHosts.json.items as { name: string }[]
    const created = await httpRequest(port, 'POST', '/api/panes', multi, {
      ...pane,
      host: choice?.name,
    })
    expect(created.status).toBe(200)
    expect(created.json.sessions).toMatchObject([
      { mode: 'codex', host: 'collab-kasadis-gem' },
      { mode: 'shell', host: 'collab-kasadis-gem' },
    ])

    const single = edgeHeaders(jwt({ email: 'nate@gmail.com' }))
    expect((await httpRequest(port, 'GET', '/api/session-hosts', single)).json).toEqual({
      hostname: null,
      items: [{ name: 'collab-kasadis-gem', state: 'connected' }],
    })
  })

  it('blocks collaborator on davion-sidarli and aico while allowing collab-kasadis-gem across HTTP, files, uploads, and WS', async () => {
    const nateJwt = jwt({ email: 'nate@gmail.com' })
    const multiJwt = jwt({ email: 'multi@gmail.com' })
    const ownerJwt = jwt({ email: 'owner@gmail.com' })

    // 1. Lists hide davion-sidarli and aico sessions/panes from Nate, while owner sees all 3.
    const nateSessions = await httpRequest(port, 'GET', '/api/sessions', edgeHeaders(nateJwt))
    expect(nateSessions.status).toBe(200)
    expect((nateSessions.json.items as { id: string }[]).map((s) => s.id)).toEqual(['bbbb2222'])

    const natePanes = await httpRequest(port, 'GET', '/api/panes', edgeHeaders(nateJwt))
    expect(natePanes.status).toBe(200)
    expect((natePanes.json.items as { id: string }[]).map((p) => p.id)).toEqual([collabPaneId])

    const ownerSessions = await httpRequest(port, 'GET', '/api/sessions', edgeHeaders(ownerJwt))
    expect(ownerSessions.status).toBe(200)
    expect((ownerSessions.json.items as { id: string }[]).map((s) => s.id).sort()).toEqual([
      'aaaa1111',
      'bbbb2222',
      'cccc3333',
    ])

    // 2. Direct session & pane routes on davion-sidarli and aico return 403; collab-kasadis-gem works.
    expect(
      (await httpRequest(port, 'GET', '/api/sessions/aaaa1111', edgeHeaders(nateJwt))).status,
    ).toBe(403)
    expect(
      (await httpRequest(port, 'GET', '/api/sessions/cccc3333', edgeHeaders(nateJwt))).status,
    ).toBe(403)
    expect(
      (await httpRequest(port, 'GET', '/api/sessions/bbbb2222', edgeHeaders(nateJwt))).status,
    ).toBe(200)
    expect(
      (
        await httpRequest(port, 'PATCH', '/api/sessions/aaaa1111', edgeHeaders(nateJwt), {
          name: 'nope',
        })
      ).status,
    ).toBe(403)
    expect(
      (await httpRequest(port, 'DELETE', '/api/sessions/aaaa1111', edgeHeaders(nateJwt))).status,
    ).toBe(403)
    expect(
      (await httpRequest(port, 'POST', '/api/sessions/aaaa1111/reset', edgeHeaders(nateJwt)))
        .status,
    ).toBe(403)
    expect(
      (await httpRequest(port, 'POST', '/api/sessions/aaaa1111/start-agent', edgeHeaders(nateJwt)))
        .status,
    ).toBe(403)

    expect(
      (await httpRequest(port, 'GET', `/api/panes/${localPaneId}`, edgeHeaders(nateJwt))).status,
    ).toBe(403)
    expect(
      (await httpRequest(port, 'GET', `/api/panes/${collabPaneId}`, edgeHeaders(nateJwt))).status,
    ).toBe(200)
    expect(
      (
        await httpRequest(port, 'PATCH', `/api/panes/${localPaneId}`, edgeHeaders(nateJwt), {
          pane_name: 'hijack',
        })
      ).status,
    ).toBe(403)
    expect(
      (await httpRequest(port, 'DELETE', `/api/panes/${localPaneId}`, edgeHeaders(nateJwt))).status,
    ).toBe(403)
    expect(
      (
        await httpRequest(
          port,
          'PUT',
          `/api/panes/${localPaneId}/agent-tool`,
          edgeHeaders(nateJwt),
          { agent_tool_slug: 'claude' },
        )
      ).status,
    ).toBe(403)

    // 3. Pane files & session files on davion-sidarli return 403; collab-kasadis-gem works.
    expect(
      (await httpRequest(port, 'GET', `/api/panes/${localPaneId}/files/tree`, edgeHeaders(nateJwt)))
        .status,
    ).toBe(403)
    expect(
      (await httpRequest(port, 'GET', '/api/sessions/aaaa1111/files/tree', edgeHeaders(nateJwt)))
        .status,
    ).toBe(403)
    expect(
      (
        await httpRequest(
          port,
          'GET',
          `/api/panes/${collabPaneId}/files/tree`,
          edgeHeaders(nateJwt),
        )
      ).status,
    ).toBe(200)

    // 4. Uploads targeting davion-sidarli session return 403.
    expect(
      (await httpRequest(port, 'POST', '/api/files?session_id=aaaa1111', edgeHeaders(nateJwt)))
        .status,
    ).toBe(403)

    // 5. POST /api/panes refuses davion-sidarli / aico, auto-defaults single allowed host, requires explicit host when >1 allowed.
    const spawnLocal = await httpRequest(port, 'POST', '/api/panes', edgeHeaders(nateJwt), {
      pane_type: 'project',
      project_id: 'seeyousunday',
      pane_name: 'Attempt Local',
      agent_tool_slug: 'shell',
      host: 'davion-sidarli',
    })
    expect(spawnLocal.status).toBe(403)

    const spawnAico = await httpRequest(port, 'POST', '/api/panes', edgeHeaders(nateJwt), {
      pane_type: 'project',
      project_id: 'seeyousunday',
      pane_name: 'Attempt CT190',
      agent_tool_slug: 'shell',
      host: 'aico',
    })
    expect(spawnAico.status).toBe(403)

    // Omitting host with a single allowed host defaults to collab-kasadis-gem (never davion-sidarli).
    const spawnDefault = await httpRequest(port, 'POST', '/api/panes', edgeHeaders(nateJwt), {
      pane_type: 'project',
      project_id: 'seeyousunday',
      pane_name: 'Pinned Spawn',
      agent_tool_slug: 'shell',
    })
    expect(spawnDefault.status).toBe(200)
    expect((spawnDefault.json.sessions as { host: string }[])[0]?.host).toBe('collab-kasadis-gem')

    // Multi-host collaborator omitting host gets 403; explicit allowed host succeeds.
    const multiNoHost = await httpRequest(port, 'POST', '/api/panes', edgeHeaders(multiJwt), {
      pane_type: 'project',
      project_id: 'seeyousunday',
      pane_name: 'Ambiguous',
      agent_tool_slug: 'shell',
    })
    expect(multiNoHost.status).toBe(403)

    const multiExplicit = await httpRequest(port, 'POST', '/api/panes', edgeHeaders(multiJwt), {
      pane_type: 'project',
      project_id: 'seeyousunday',
      pane_name: 'Explicit Nate',
      agent_tool_slug: 'shell',
      host: 'collab-nate-mbp',
    })
    expect(multiExplicit.status).toBe(200)
    expect((multiExplicit.json.sessions as { host: string }[])[0]?.host).toBe('collab-nate-mbp')

    // 6. WebSocket to davion-sidarli closes with 4003; WebSocket to collab-kasadis-gem connects cleanly.
    const deniedWs = await new Promise<{ code: number; reason: string }>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/aaaa1111`, {
        headers: { ...edgeHeaders(nateJwt), origin: 'https://collab.example' },
      })
      ws.once('close', (code, reason) => resolve({ code, reason: reason.toString('utf8') }))
      ws.once('error', reject)
    })
    expect(deniedWs.code).toBe(4003)
    expect(deniedWs.reason).toContain('Access to this host is not granted')

    const allowedFrames: Buffer[] = []
    const allowedWs = new WebSocket(`ws://127.0.0.1:${port}/ws/bbbb2222`, {
      headers: { ...edgeHeaders(nateJwt), origin: 'https://collab.example' },
    })
    allowedWs.on('message', (data) => {
      allowedFrames.push(Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer))
    })
    await new Promise<void>((resolve, reject) => {
      allowedWs.once('open', resolve)
      allowedWs.once('error', reject)
    })
    await new Promise((resolve) => setTimeout(resolve, 80))
    expect(parseControlFrames(allowedFrames).some((f) => f.transport === 'control')).toBe(true)
    allowedWs.close()
  })
})

describe('Directional yourSessions visibility and davion-sidarli OS boundary invariant', () => {
  let server: Server
  let port: number
  let store: WebStore
  let tether: FakeTether
  let links: ReturnType<typeof fakeLink>[]
  let openSockets: WebSocket[]

  beforeEach(async () => {
    links = []
    openSockets = []
    store = new WebStore(':memory:', { hostName: 'davion-sidarli' })
    tether = new FakeTether()
    tether.sessions.set(
      '1111aaaa',
      descriptor({
        id: '1111aaaa',
        projectId: 'seeyousunday',
        label: 'owner-local-sys',
        tool: 'claude-code',
        host: null,
      }),
    )
    store.setSessionOwner('1111aaaa', 'owner@gmail.com', 'Owner')
    const pLocal = store.createPane({
      projectId: 'seeyousunday',
      name: 'Owner Local',
      activeMode: 'claude-code',
    })
    store.link('1111aaaa', pLocal.id, 'claude-code')

    tether.sessions.set(
      '2222bbbb',
      descriptor({
        id: '2222bbbb',
        projectId: 'seeyousunday',
        label: 'owner-collab-sys',
        tool: 'claude-code',
        host: 'collab-kasadis-gem',
      }),
    )
    store.setSessionOwner('2222bbbb', 'owner@gmail.com', 'Owner')
    const pCollabOwner = store.createPane({
      projectId: 'seeyousunday',
      name: 'Owner Collab',
      activeMode: 'claude-code',
    })
    store.link('2222bbbb', pCollabOwner.id, 'claude-code')

    tether.sessions.set(
      '3333cccc',
      descriptor({
        id: '3333cccc',
        projectId: 'seeyousunday',
        label: 'nate-own-collab',
        tool: 'claude-code',
        host: 'collab-kasadis-gem',
      }),
    )
    store.setSessionOwner('3333cccc', 'hidden@gmail.com', 'HiddenNate')
    const pOwn = store.createPane({
      projectId: 'seeyousunday',
      name: 'Nate Own',
      activeMode: 'claude-code',
    })
    store.link('3333cccc', pOwn.id, 'claude-code')

    tether.sessions.set(
      '4444dddd',
      descriptor({
        id: '4444dddd',
        projectId: 'other-proj',
        label: 'owner-other-proj',
        tool: 'claude-code',
        host: 'collab-kasadis-gem',
      }),
    )
    store.setSessionOwner('4444dddd', 'owner@gmail.com', 'Owner')

    const asks = new Asks({ tether: tether.client, publicHost: null, notices: QUIET })
    const shows = new Shows({ tether: tether.client })
    const api = buildApi({
      tether: tether.client,
      store,
      asks,
      shows,
      localHostName: 'davion-sidarli',
      uploads: { dir: tmpdir(), remoteDir: '~/uploads', maxBytes: 1024, maxAgeMs: 60_000 },
    })
    const terminals = new TerminalHub({
      tether: tether.client,
      historyLines: 200,
      touched: () => {},
      sessionOwner: (id) => store.sessionOwner(id),
      localHostName: 'davion-sidarli',
      openLink: () => {
        const created = fakeLink()
        links.push(created)
        return created.link
      },
    })

    const users = new UserDirectory({
      users: [
        { email: 'owner@gmail.com', name: 'Owner', role: 'owner' },
        {
          email: 'hidden@gmail.com',
          name: 'HiddenNate',
          role: 'collaborator',
          permissions: {
            projects: ['seeyousunday', 'other-proj'],
            hosts: [
              'davion-sidarli',
              'collab-kasadis-gem',
              'collab-editor-mac',
              'collab-editor-gem',
            ],
            interactiveTerminals: true,
            managePreviews: false,
            linkPeerHub: false,
            yourSessions: 'hidden',
          },
        },
        {
          email: 'watcher@gmail.com',
          name: 'WatcherNate',
          role: 'collaborator',
          permissions: {
            projects: ['seeyousunday', 'other-proj'],
            hosts: ['davion-sidarli', 'collab-kasadis-gem'],
            interactiveTerminals: true,
            managePreviews: false,
            linkPeerHub: false,
            yourSessions: 'hidden',
            yourSessionsByProject: { seeyousunday: 'watch' },
          },
        },
        {
          email: 'joiner@gmail.com',
          name: 'JoinerNate',
          role: 'collaborator',
          permissions: {
            projects: ['seeyousunday', 'other-proj'],
            hosts: ['davion-sidarli', 'collab-kasadis-gem'],
            interactiveTerminals: true,
            managePreviews: false,
            linkPeerHub: false,
            yourSessions: 'hidden',
            yourSessionsByProject: { seeyousunday: 'join' },
          },
        },
      ],
    })

    server = createWebServer(
      {
        allowedHostnames: ['127.0.0.1', 'collab.example'],
        allowedOrigins: ['https://collab.example'],
        phoneHosts: [],
        access: accessConfig,
      },
      api,
      terminals,
      undefined,
      makeVerifier(),
      users,
    )
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    port = (server.address() as AddressInfo).port
  })

  afterEach(async () => {
    for (const ws of openSockets) ws.terminate()
    server.closeAllConnections?.()
    await new Promise<void>((resolve) => server.close(() => resolve()))
    store.close()
  })

  it('checks the new account on reconnect after an interactive Access token expires', async () => {
    const connect = (email: string, lifetime: number) => {
      const token = jwt({ email, exp: NOW / 1000 + lifetime })
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/2222bbbb?mode=join`, {
        headers: { ...edgeHeaders(token), origin: 'https://collab.example' },
      })
      openSockets.push(ws)
      return ws
    }
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      vi.setSystemTime(NOW)
      const guest = connect('joiner@gmail.com', 10)
      await once(guest, 'open')
      guest.send('before')
      await vi.waitFor(() => expect(links[0]?.written).toEqual(['before']))
      vi.setSystemTime(NOW + 10_000)
      guest.send('after')
      const [code, reason] = await once(guest, 'close')
      expect(code).toBe(4003)
      expect(reason.toString()).toContain('permissions_changed')
      expect(links[0].written).toEqual(['before'])
      const [denied, why] = await once(connect('hidden@gmail.com', 600), 'close')
      expect(denied).toBe(4003)
      expect(why.toString()).toContain('session_hidden')
      expect(links).toHaveLength(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it.each(['collab-editor-mac', 'collab-editor-gem'])(
    'keeps owned sessions discoverable and interactive after maintenance on %s',
    async (host) => {
      const id = '3333cccc'
      const account = edgeHeaders(jwt({ email: 'hidden@gmail.com' }))
      const original = { ...tether.sessions.get(id)!, host, name: 'Review copy' }
      tether.sessions.set(id, original)
      const before = await httpRequest(port, 'GET', '/api/sessions/' + id, account)
      expect(before.status).toBe(200)
      expect(before.json.agent_name).toBeTruthy()
      tether.sessions.set(id, { ...original, generation: 'g2' })
      // A new pane with the same title does not inherit access.
      tether.sessions.set(
        '0101aaaa',
        descriptor({ ...original, id: '0101aaaa', ownershipId: 'another' }),
      )
      const result = await httpRequest(port, 'GET', '/api/sessions', account)
      expect(result.json.items).toMatchObject([
        {
          id,
          generation: 'g2',
          agent_name: before.json.agent_name,
          owner_email: 'hidden@gmail.com',
          input_access: 'type',
        },
      ])
      expect((await httpRequest(port, 'GET', '/api/sessions/0101aaaa', account)).status).toBe(403)
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/${id}`, {
        headers: { ...account, origin: 'https://collab.example' },
      })
      openSockets.push(ws)
      await once(ws, 'open')
      ws.send('after maintenance')
      await vi.waitFor(() => expect(links[0]?.written).toEqual(['after maintenance']))
    },
  )

  it('hides owner sessions when yourSessions is hidden while keeping collaborator own sessions visible', async () => {
    const hiddenJwt = jwt({ email: 'hidden@gmail.com' })
    const sessions = await httpRequest(port, 'GET', '/api/sessions', edgeHeaders(hiddenJwt))
    expect(sessions.status).toBe(200)
    expect((sessions.json.items as { id: string }[]).map((s) => s.id)).toEqual(['3333cccc'])

    const panes = await httpRequest(port, 'GET', '/api/panes', edgeHeaders(hiddenJwt))
    expect(panes.status).toBe(200)
    expect(
      (panes.json.items as { sessions: { id: string }[] }[]).flatMap((p) =>
        p.sessions.map((s) => s.id),
      ),
    ).toEqual(['3333cccc'])

    expect(
      (await httpRequest(port, 'GET', '/api/sessions/1111aaaa', edgeHeaders(hiddenJwt))).status,
    ).toBe(403)
    expect(
      (await httpRequest(port, 'GET', '/api/sessions/2222bbbb', edgeHeaders(hiddenJwt))).status,
    ).toBe(403)
    // File browser and uploads also refuse hidden owner sessions.
    expect(
      (await httpRequest(port, 'GET', '/api/sessions/2222bbbb/files/tree', edgeHeaders(hiddenJwt)))
        .status,
    ).toBe(403)
    expect(
      (await httpRequest(port, 'POST', '/api/files?session_id=2222bbbb', edgeHeaders(hiddenJwt)))
        .status,
    ).toBe(403)

    const wsClosed = await new Promise<{ code: number; reason: string }>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/2222bbbb`, {
        headers: { ...edgeHeaders(hiddenJwt), origin: 'https://collab.example' },
      })
      ws.once('close', (code, reason) => resolve({ code, reason: reason.toString('utf8') }))
      ws.once('error', reject)
    })
    expect(wsClosed.code).toBe(4003)
    expect(wsClosed.reason).toContain('session_hidden')
  })

  it('enforces per-project yourSessionsByProject watch-only mode and refuses join/mutation', async () => {
    const watcherJwt = jwt({ email: 'watcher@gmail.com' })
    const sessions = await httpRequest(port, 'GET', '/api/sessions', edgeHeaders(watcherJwt))
    expect(sessions.status).toBe(200)
    // seeyousunday is watch (visible), other-proj inherits hidden (not leaked!).
    expect((sessions.json.items as { id: string }[]).map((s) => s.id).sort()).toEqual([
      '1111aaaa',
      '2222bbbb',
      '3333cccc',
    ])
    expect(
      (await httpRequest(port, 'GET', '/api/sessions/4444dddd', edgeHeaders(watcherJwt))).status,
    ).toBe(403)

    // Mutating or uploading to owner's watch-only session is refused with 403.
    expect(
      (
        await httpRequest(port, 'PATCH', '/api/sessions/2222bbbb', edgeHeaders(watcherJwt), {
          name: 'nope',
        })
      ).status,
    ).toBe(403)
    expect(
      (await httpRequest(port, 'POST', '/api/sessions/2222bbbb/reset', edgeHeaders(watcherJwt)))
        .status,
    ).toBe(403)
    expect(
      (await httpRequest(port, 'POST', '/api/files?session_id=2222bbbb', edgeHeaders(watcherJwt)))
        .status,
    ).toBe(403)
  })

  it.each([
    ['1111aaaa', 'personal_host'],
    ['2222bbbb', 'not_allowed'],
  ])('keeps %s read-only and refuses Join for %s', async (id, refusal) => {
    const watcherJwt = jwt({ email: 'watcher@gmail.com' })
    const frames: Buffer[] = []
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/${id}`, {
      headers: { ...edgeHeaders(watcherJwt), origin: 'https://collab.example' },
    })
    openSockets.push(ws)
    ws.on('message', (data) => {
      frames.push(Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer))
    })
    await new Promise<void>((resolve, reject) => {
      ws.once('open', resolve)
      ws.once('error', reject)
    })
    await new Promise((resolve) => setTimeout(resolve, 80))
    ws.send(JSON.stringify({ __ctrl: true, interactive: true }))
    ws.send('sudo id\n')
    await new Promise((resolve) => setTimeout(resolve, 80))
    const ctrl = parseControlFrames(frames)
    expect(ctrl.find((f) => f.access_mode === 'watch')).toMatchObject({ can_join: false })
    expect(ctrl.some((f) => f.access_mode === 'interactive')).toBe(false)
    expect(ctrl.some((f) => f.join_refused === refusal)).toBe(true)
    expect(links.flatMap((l) => l.written)).toEqual([])
    ws.close()
  })

  it('enforces davion-sidarli OS boundary: refuses interactive join/spawn even when yourSessions is join, while allowing join on collab-kasadis-gem', async () => {
    const joinerJwt = jwt({ email: 'joiner@gmail.com' })

    // Even an allowed peer alias cannot offer a personal machine as a session host.
    tether.hostRows = [
      {
        name: 'collab-kasadis-gem',
        hostname: 'davion-gem',
        state: 'connected',
        ssh: 'peer',
        sessions: 0,
      },
    ]
    const choices = await httpRequest(port, 'GET', '/api/session-hosts', edgeHeaders(joinerJwt))
    expect(choices.json).toEqual({ hostname: null, items: [] })
    const placement = await httpRequest(
      port,
      'GET',
      '/api/session-hosts?placement=1',
      edgeHeaders(joinerJwt),
    )
    expect(placement.json.items).toEqual([])
    expect(placement.json.unlinked).not.toContain('collab-kasadis-gem')
    const alias = await httpRequest(port, 'POST', '/api/panes', edgeHeaders(joinerJwt), {
      pane_type: 'project',
      project_id: 'seeyousunday',
      pane_name: 'Alias',
      host: 'collab-kasadis-gem',
    })
    expect(alias.status).toBe(403)

    // Cannot spawn a new pane on personal workstation davion-sidarli.
    const spawnLocal = await httpRequest(port, 'POST', '/api/panes', edgeHeaders(joinerJwt), {
      pane_type: 'project',
      project_id: 'seeyousunday',
      pane_name: 'Personal Shell Attempt',
      agent_tool_slug: 'shell',
      host: 'davion-sidarli',
    })
    expect(spawnLocal.status).toBe(403)
    expect(String(spawnLocal.json.detail)).toContain('personal host')

    // Cannot mutate, reset, or upload to local davion-sidarli session even with yourSessions: 'join'.
    expect(
      (await httpRequest(port, 'POST', '/api/sessions/1111aaaa/reset', edgeHeaders(joinerJwt)))
        .status,
    ).toBe(403)
    expect(
      (await httpRequest(port, 'POST', '/api/files?session_id=1111aaaa', edgeHeaders(joinerJwt)))
        .status,
    ).toBe(403)

    // Explicit ?mode=join WebSocket on davion-sidarli is closed with 4003 (personal_host).
    const refusedJoin = await new Promise<{ code: number; reason: string }>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/1111aaaa?mode=join`, {
        headers: { ...edgeHeaders(joinerJwt), origin: 'https://collab.example' },
      })
      ws.once('close', (code, reason) => resolve({ code, reason: reason.toString('utf8') }))
      ws.once('error', reject)
    })
    expect(refusedJoin.code).toBe(4003)
    expect(refusedJoin.reason).toContain('personal_host')

    // Default attach to davion-sidarli refuses interactive escalation and drops input.
    const localFrames: Buffer[] = []
    const localWs = new WebSocket(`ws://127.0.0.1:${port}/ws/1111aaaa`, {
      headers: { ...edgeHeaders(joinerJwt), origin: 'https://collab.example' },
    })
    openSockets.push(localWs)
    localWs.on('message', (data) => {
      localFrames.push(Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer))
    })
    await new Promise<void>((resolve, reject) => {
      localWs.once('open', resolve)
      localWs.once('error', reject)
    })
    await new Promise((resolve) => setTimeout(resolve, 60))
    localWs.send(JSON.stringify({ __ctrl: true, interactive: true }))
    localWs.send('cat ~/.ssh/id_ed25519\n')
    await new Promise((resolve) => setTimeout(resolve, 60))
    expect(parseControlFrames(localFrames).find((f) => f.access_mode === 'watch')).toMatchObject({
      can_join: false,
    })
    expect(parseControlFrames(localFrames).some((f) => f.access_mode === 'interactive')).toBe(false)
    expect(parseControlFrames(localFrames).some((f) => f.join_refused === 'personal_host')).toBe(
      true,
    )
    expect(links.flatMap((l) => l.written)).toEqual([])
    localWs.close()

    // Same collaborator CAN interactively join on dedicated collab host collab-kasadis-gem.
    const collabFrames: Buffer[] = []
    const collabWs = new WebSocket(`ws://127.0.0.1:${port}/ws/2222bbbb`, {
      headers: { ...edgeHeaders(joinerJwt), origin: 'https://collab.example' },
    })
    openSockets.push(collabWs)
    collabWs.on('message', (data) => {
      collabFrames.push(Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer))
    })
    await new Promise<void>((resolve, reject) => {
      collabWs.once('open', resolve)
      collabWs.once('error', reject)
    })
    await new Promise((resolve) => setTimeout(resolve, 60))
    collabWs.send(JSON.stringify({ __ctrl: true, interactive: true }))
    collabWs.send('echo ok\n')
    await new Promise((resolve) => setTimeout(resolve, 60))
    expect(parseControlFrames(collabFrames).some((f) => f.access_mode === 'interactive')).toBe(true)
    expect(links.flatMap((l) => l.written)).toEqual(['echo ok\n'])
    collabWs.close()
  })
})
