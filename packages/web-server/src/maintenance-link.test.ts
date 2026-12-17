import { createHash, generateKeyPairSync, randomUUID, sign } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, request, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { AccessVerifier } from './access'
import { Router } from './http'
import {
  browserHubs,
  EXCHANGE,
  exchange,
  type Intent,
  sendIntent,
  VALID_MS,
  verifyIntent,
} from './maintenance-link'
import { createWebServer } from './server'
import { TerminalHub } from './terminal'
import { FakeTether } from './testing'
import { UserDirectory } from './users'

const team = 'team.cloudflareaccess.com'
const guest = 'collab-test'
const host = `${guest}.example.test`
const sibling = 'collab-other.example.test'
const phone = 'phone.example.test'
it('keeps valid private shortcuts when a different browser hub is malformed', () => {
  const root = mkdtempSync(join(tmpdir(), 'aico-links-'))
  onTestFinished(() => rmSync(root, { recursive: true, force: true }))
  const path = join(root, 'bookmarks.json')
  const accounts = [createHash('sha256').update('user@example.com').digest('hex').toUpperCase()]
  const link = { host: guest, origin: 'https://' + host, project: 'example' }
  writeFileSync(
    path,
    JSON.stringify([
      null,
      { ...link, accounts, origin: 'bad' },
      { ...link, accounts: [] },
      { ...link, accounts },
      { ...link, accounts },
    ]),
    { mode: 0o600 },
  )
  expect(browserHubs(path, 'USER@example.com')).toEqual([link])
  expect(browserHubs(path, 'other@example.com')).toEqual([])
})

const now = 1_800_000_000_000
const audience = { management: 'a'.repeat(64), browser: 'b'.repeat(64), phone: 'c'.repeat(64) }
const accessKey = generateKeyPairSync('rsa', { modulusLength: 2048 })
const jwk = { ...accessKey.publicKey.export({ format: 'jwk' }), kid: 'test-edge' }
const key = generateKeyPairSync('ed25519')
const manager = {
  guest,
  hub: 'test-hub',
  project: 'example',
  email: 'manager@example.test',
  publicKey: key.publicKey.export({ format: 'der', type: 'spki' }).toString('base64'),
  audience: audience.management,
}

function access(audiences: Record<string, string>) {
  return new AccessVerifier(
    { teamDomain: team, audiences },
    async () => [jwk],
    () => now,
  )
}

function edge(aud = audience.management, email?: string) {
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url')
  const jwt = `${encode({ alg: 'RS256', kid: jwk.kid })}.${encode({
    aud: [aud],
    iss: `https://${team}`,
    type: 'app',
    exp: now / 1000 + 600,
    email,
  })}`
  const signature = sign('RSA-SHA256', Buffer.from(jwt), accessKey.privateKey)
  return {
    host,
    'cf-ray': 'offline-fixture',
    'cf-access-jwt-assertion': `${jwt}.${signature.toString('base64url')}`,
  }
}

function signedIntent(intent: Partial<Intent> = {}) {
  const i = {
    guest,
    hub: manager.hub,
    project: manager.project,
    at: now,
    id: randomUUID(),
    action: 'status',
    ...intent,
  } satisfies Intent
  const bytes = Buffer.from(
    JSON.stringify([
      'aico-guest-maintenance-v1',
      i.hub,
      i.guest,
      i.project,
      i.at,
      i.id,
      i.action,
      i.digest ?? null,
      i.receipt ?? null,
    ]),
  )
  return { ...i, signature: sign(null, bytes, key.privateKey).toString('base64url') }
}

async function bind(server: Server) {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  onTestFinished(() => {
    server.closeAllConnections()
    return new Promise<void>((resolve) => server.close(() => resolve()))
  })
  return (server.address() as AddressInfo).port
}

async function fixture() {
  const receive = vi.fn(async (raw: unknown) => {
    const i = verifyIntent(manager, raw, now)
    return { id: i.id, state: 'completed' }
  })
  const browserHandler = vi.fn(() => ({ ok: true }))
  const router = new Router().on('GET', '/api/browser', browserHandler)
  const terminals = new TerminalHub({
    tether: new FakeTether().client,
    historyLines: 10,
    touched() {},
  })
  const serveTerminal = vi.spyOn(terminals, 'serve')
  const port = await bind(
    createWebServer(
      {
        allowedHostnames: ['127.0.0.1', host, sibling, phone],
        allowedOrigins: [`https://${host}`],
        phoneHosts: [phone],
      },
      router,
      terminals,
      undefined,
      access({ [host]: audience.browser, [sibling]: audience.browser, [phone]: audience.phone }),
      new UserDirectory({ users: [{ email: manager.email, name: 'Manager', role: 'owner' }] }),
      exchange(host, team, audience.management, receive, access({ [host]: audience.management })),
    ),
  )
  const http = (path: string, headers: Record<string, string>, body?: unknown) =>
    new Promise<{ status: number; body: unknown }>((resolve, reject) => {
      const req = request(
        { port, host: '127.0.0.1', path, method: body ? 'POST' : 'GET', headers },
        (res) => {
          res.setEncoding('utf8')
          let data = ''
          res.on('data', (chunk) => {
            data += chunk
          })
          res.on('end', () => resolve({ status: res.statusCode ?? 0, body: JSON.parse(data) }))
        },
      )
      req.on('error', reject).end(body ? JSON.stringify(body) : undefined)
    })
  const upgrade = (path: string, headers: Record<string, string>) =>
    new Promise<number>((resolve, reject) => {
      request({
        port,
        host: '127.0.0.1',
        path,
        headers: {
          ...headers,
          connection: 'Upgrade',
          upgrade: 'websocket',
          'sec-websocket-version': '13',
          'sec-websocket-key': Buffer.alloc(16).toString('base64'),
        },
      })
        .on('response', (res) => {
          res.resume()
          resolve(res.statusCode ?? 0)
        })
        .on('upgrade', (res, socket) => {
          socket.destroy()
          resolve(res.statusCode ?? 0)
        })
        .on('error', reject)
        .end()
    })
  return { http, upgrade, receive, browserHandler, serveTerminal }
}

it('keeps the service audience on the exact POST and out of browser and terminal routes', async () => {
  const { http, upgrade, receive, browserHandler, serveTerminal } = await fixture()
  const body = signedIntent()
  const service = edge()
  const browser = edge(audience.browser, manager.email)
  expect(await http(EXCHANGE, service, body)).toEqual({
    status: 200,
    body: { id: body.id, state: 'completed' },
  })
  const rejected = [
    [EXCHANGE, service, undefined],
    [EXCHANGE, { host }, body],
    [EXCHANGE, { host, 'cf-ray': 'offline-fixture' }, body],
    [EXCHANGE, { ...service, host: sibling }, body],
    [EXCHANGE, { ...service, host: `${host}:443` }, body],
    [EXCHANGE, { ...service, host: phone }, body],
    [EXCHANGE, { ...service, origin: `https://${host}` }, body],
    [EXCHANGE, { ...service, origin: 'null' }, body],
    [EXCHANGE, browser, body],
    [EXCHANGE, edge(audience.management, manager.email), body],
    [EXCHANGE + '?anything=1', service, body],
    [EXCHANGE + '/', service, body],
    ['/api/browser', service, undefined],
  ] as const
  for (const [path, headers, input] of rejected)
    expect((await http(path, headers, input)).status, path).toBe(403)
  expect((await http('/api/browser', browser)).status).toBe(200)
  expect(await upgrade(EXCHANGE, service)).toBe(403)
  expect(await upgrade('/api/terminal/test', service)).toBe(403)
  expect(receive).toHaveBeenCalledOnce()
  expect(browserHandler).toHaveBeenCalledOnce()
  expect(serveTerminal).not.toHaveBeenCalled()
})

it('binds a signed request to its action, release, receipt, guest, and freshness window', async () => {
  const { http } = await fixture()
  const body = signedIntent({ action: 'install', digest: 'a'.repeat(64) })
  expect((await http(EXCHANGE, edge(), body)).status).toBe(200)
  for (const input of [
    { ...body, action: 'tools', digest: undefined },
    { ...body, digest: 'b'.repeat(64) },
    { ...body, id: randomUUID() },
    { ...body, signature: signedIntent().signature },
    signedIntent({ guest: 'collab-other' }),
    signedIntent({ hub: 'other-hub' }),
    signedIntent({ project: 'other-project' }),
    signedIntent({ at: now - VALID_MS - 1 }),
    signedIntent({ at: now + VALID_MS + 1 }),
    { ...signedIntent({ receipt: randomUUID() }), receipt: randomUUID() },
  ]) {
    expect((await http(EXCHANGE, edge(), input)).status).toBe(403)
  }
})

it('refuses redirects and mismatched response IDs from the VM', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'maintenance-link-test-'))
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
  writeFileSync(join(dir, 'signing.pem'), key.privateKey.export({ type: 'pkcs8', format: 'pem' }), {
    mode: 0o600,
  })
  writeFileSync(
    join(dir, guest + '.credentials.json'),
    JSON.stringify({ clientId: 'test', clientSecret: 'fixture' }),
    { mode: 0o600 },
  )
  const paths: string[] = []
  let mode = 'redirect'
  const port = await bind(
    createServer(async (req, res) => {
      paths.push(req.url ?? '')
      if (mode === 'redirect') {
        res.writeHead(307, { location: '/unexpected' }).end()
        return
      }
      const chunks = []
      for await (const chunk of req) chunks.push(chunk)
      const i = verifyIntent(manager, JSON.parse(Buffer.concat(chunks).toString()), now)
      res.end(JSON.stringify({ id: mode === 'wrong-id' ? randomUUID() : i.id, state: 'completed' }))
    }),
  )
  const send = () =>
    sendIntent(
      dir,
      manager.hub,
      { host: guest, project: manager.project, origin: `http://127.0.0.1:${port}` },
      { action: 'status' },
      now,
    )
  await expect(send()).rejects.toMatchObject({ status: 502 })
  expect(paths).toEqual([EXCHANGE])
  mode = 'wrong-id'
  await expect(send()).rejects.toMatchObject({ status: 502 })
  mode = 'correct'
  await expect(send()).resolves.toMatchObject({ id: expect.any(String), state: 'completed' })
})
