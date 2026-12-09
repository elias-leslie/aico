import { generateKeyPairSync, type KeyObject, sign } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { request, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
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
import { loadUsersConfig, UserDirectory } from './users'

const TEAM = 'team.cloudflareaccess.com'
const AUD = 'a'.repeat(64)
const PHONE_AUD = 'b'.repeat(64)
const NOW = 1_800_000_000_000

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
    })

    const svc = await access.verify(edgeHeaders(jwt({ aud: [PHONE_AUD] }), 'phone.example'))
    expect(svc).toEqual({
      ok: true,
      identity: { viaCloudflare: true, email: null },
    })

    const local = await access.verify({ host: '127.0.0.1:3002' })
    expect(local).toEqual({
      ok: true,
      identity: { viaCloudflare: false, email: null },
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
      uploads: { dir: tmpdir(), remoteDir: '~/uploads', maxBytes: 1024, maxAgeMs: 60_000 },
    })
    api.on('POST', '/api/admin-only', () => ({ ok: true }), { ownerOnly: true })

    const terminals = new TerminalHub({
      tether: tether.client,
      historyLines: 200,
      touched: () => {},
      sessionOwner: (id) => store.sessionOwner(id),
      openLink: () => linkState.link,
    })

    const users = new UserDirectory({
      users: [
        { email: 'owner@gmail.com', name: 'Owner', role: 'owner' },
        { email: 'partner@gmail.com', name: 'Partner', role: 'collaborator' },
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

  it('exposes verified identity on /api/auth/session, refuses unlisted emails, and enforces ownerOnly routes', async () => {
    const ownerJwt = jwt({ email: 'owner@gmail.com' })
    const partnerJwt = jwt({ email: 'partner@gmail.com' })
    const strangerJwt = jwt({ email: 'stranger@gmail.com' })

    const authPartner = await httpRequest(port, 'GET', '/api/auth/session', edgeHeaders(partnerJwt))
    expect(authPartner.status).toBe(200)
    expect(authPartner.json).toEqual({
      enabled: true,
      mode: 'cloudflare-access',
      authenticated: true,
      identity: 'partner@gmail.com',
      email: 'partner@gmail.com',
      name: 'Partner',
      role: 'collaborator',
      permissions: {
        projects: 'all',
        interactiveTerminals: true,
        managePreviews: true,
        linkPeerHub: true,
      },
    })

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
    expect(initial.some((f) => f.access_mode === 'watch')).toBe(true)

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
