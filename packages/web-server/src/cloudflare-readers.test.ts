import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LoginStore, loginMachine } from '@aico/fleet/logins'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { registerCloudflareReaders } from './cloudflare-readers'
import { Router } from './http'
import { registerLoginRoutes } from './logins'
import { type RequestUser, resolvePermissions } from './users'

const path = '/api/logins/cloudflare/readers'
const callback = '/api/logins/cloudflare/callback'
const host = 'hub.example.test',
  origin = 'https://' + host
const project = 'seeyousunday',
  account = 'a'.repeat(32),
  database = '11111111-2222-3333-4444-555555555555'
const destination = { project, account, database }
const d1 = { ...destination, reader: 'd1', enabled: true }
const metadata = { ...destination, reader: 'metadata', enabled: true }
const oauth = 'cloudflare-mcp-oauth-seeyousunday'
const reader = {
  project,
  name: 'cloudflare-d1-read-seeyousunday',
  d1: true,
  job: 'seeyousunday-d1',
}
const owner = { owner: true, role: 'owner', machine: loginMachine() }
const agent = { role: 'agent', machine: loginMachine(), project }
const identity: RequestUser = {
  multiUser: true,
  email: 'person@example.test',
  mode: 'cloudflare-access',
  role: 'owner',
  name: 'Owner',
  permissions: resolvePermissions('owner'),
}
const local = globalThis.fetch
const token = 'test-private-fixture'
const issued = { access_token: token, refresh_token: 'test-refresh', expires_in: 3600 }
let home: string,
  base: string,
  server: Server,
  store: LoginStore,
  user: RequestUser | undefined,
  hostname: string
function config(id = database) {
  const dir = join(home, 'web/preview/service')
  mkdirSync(dir, { recursive: true })
  writeFileSync(
    join(dir, 'wrangler.jsonc'),
    JSON.stringify({
      account_id: account,
      d1_databases: [
        {
          binding: 'NATIONAL',
          database_name: 'unrelated',
          database_id: database.replace('1', '9'),
        },
        { binding: 'DB', database_name: 'pilot', database_id: id },
      ],
    }),
  )
}
const provider = vi.fn(async (url: string, init: RequestInit) => {
  if (url.endsWith('/register')) return Response.json({ client_id: 'synthetic-client' })
  if (url.endsWith('/token')) return Response.json(issued)
  const { id, method } = JSON.parse(String(init.body))
  if (method !== 'tools/call') return Response.json({ id, result: {} })
  const text = JSON.stringify({ success: true, result: [{ id: account }] })
  return Response.json({ id, result: { content: [{ text }] } })
})
beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), 'aico-readers-'))
  config()
  const env = { HOME: home }
  store = new LoginStore(env)
  user = { ...identity }
  hostname = host
  const router = new Router()
  registerCloudflareReaders(router, {
    env,
    publicHost: host,
    project: (id) => (id === project ? { name: 'Example', root_path: home } : null),
  })
  registerLoginRoutes(router, env)
  server = createServer((req, res) => {
    req.headers.host = hostname
    void router.handle(req, res, new URL(req.url || '/', origin), user)
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Missing address')
  base = 'http://127.0.0.1:' + address.port
  provider.mockReset()
  vi.stubGlobal('fetch', provider)
})
afterEach(async () => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  await new Promise<void>((resolve) => server.close(() => resolve()))
  rmSync(home, { recursive: true, force: true })
})
const post = (body: unknown, from = origin) =>
  local(base + path, {
    method: 'POST',
    headers: { origin: from, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
const list = async () =>
  (await local(base + path)).json() as Promise<{
    readers: { metadata: boolean; d1: boolean; changed: boolean }[]
  }>
async function start() {
  const res = await post(d1)
  expect(res.status).toBe(200)
  const body = (await res.json()) as { authorize: string }
  expect(Object.keys(body)).toEqual(['authorize'])
  const url = new URL(body.authorize)
  expect(url.searchParams.get('redirect_uri')).toBe(origin + callback)
  expect(url.searchParams.has('code_verifier')).toBe(false)
  const cookie = res.headers.get('set-cookie') || ''
  expect(cookie).toContain('Secure; HttpOnly; SameSite=Lax; Path=/')
  const state = url.searchParams.get('state')
  return (params = '&code=mock', bound = true) =>
    local(base + callback + '?state=' + state + params, {
      redirect: 'manual',
      headers: bound ? { cookie: cookie.split(';')[0] } : {},
    })
}
it('requires a registered Access owner, the correct host and origin, and a matching server-side DB binding', async () => {
  user = { ...identity, mode: 'local' }
  expect(await list()).toEqual({ readers: [], ownerUrl: origin + '/logins' })
  expect((await post(d1)).status).toBe(403)
  user = undefined
  expect((await post(d1)).status).toBe(403)
  user = { ...identity, role: 'collaborator' }
  expect((await local(base + path)).status).toBe(403)
  expect((await post(d1)).status).toBe(403)
  user = { ...identity, multiUser: false }
  expect((await post(d1)).status).toBe(403)
  user = identity
  hostname = 'localhost'
  expect((await post(d1)).status).toBe(403)
  hostname = host
  expect((await post(d1, 'https://other.test')).status).toBe(403)
  expect((await post({ ...d1, client_id: 'bad' })).status).toBe(400)
  expect((await post({ ...d1, database: database.replace('1', '9') })).status).toBe(409)
  expect((await post({ ...metadata, account: 'f'.repeat(32) })).status).toBe(409)
  expect((await post({ ...d1, project: 'other' })).status).toBe(409)
  expect(provider).not.toHaveBeenCalled()
})
it('can switch an existing metadata login on and off without changing ordinary grants', async () => {
  const saved = {
    profile: project,
    account_id: account,
    access_token: token,
    scope: 'account:read',
  }
  expect((await post(metadata)).status).toBe(409)
  store.set(oauth, JSON.stringify(saved), { kind: 'tool login' }, owner)
  const access = { name: oauth, job: 'seeyousunday-sites', project, d1: false }
  expect((await post(metadata)).status).toBe(200)
  expect((await list()).readers).toMatchObject([{ ...destination, metadata: true, d1: false }])
  expect(() => store.value(oauth, agent)).toThrow()
  expect(store.projectValue(access, agent).length).toBeGreaterThan(0)
  store.set(oauth, JSON.stringify({ ...saved, account_id: 'b'.repeat(32) }), {}, owner, true)
  expect(() => store.projectValue(access, agent)).toThrow()
  expect((await post({ ...metadata, enabled: false })).status).toBe(200)
  expect((await post(metadata)).status).toBe(409)
  expect((await list()).readers[0].metadata).toBe(false)
  expect(provider).not.toHaveBeenCalled()
})
it('binds the callback to the initiating owner and browser, with a one-use state and a clean redirect', async () => {
  const complete = await start()
  user = { ...identity, email: 'other@example.test' }
  expect((await complete()).headers.get('location')).toContain('failed')
  user = identity
  expect((await complete('&code=mock', false)).headers.get('location')).toContain('failed')
  expect((await complete('&state=another&code=mock')).headers.get('location')).toContain('failed')
  expect(provider).toHaveBeenCalledTimes(1)
  const result = await complete()
  expect(result.status).toBe(303)
  expect(result.headers.get('location')).toBe('/logins?cloudflare=connected')
  expect(result.headers.get('referrer-policy')).toBe('no-referrer')
  expect((await complete()).headers.get('location')).toContain('failed')
  expect((await list()).readers).toMatchObject([{ ...destination, metadata: false, d1: true }])
  expect(store.projectValue(reader, agent).length).toBeGreaterThan(0)
  expect(() => store.value(reader.name, owner)).toThrow()
  expect(store.snapshot('peer', true).entries).toEqual([])
  expect(await (await local(base + '/api/logins')).text()).not.toContain(reader.name)
  expect(JSON.stringify([await list(), store.audit(owner)])).not.toContain(token)
  config(database.replace('1', '3'))
  expect((await list()).readers[0].changed).toBe(true)
  expect((await post({ ...d1, database: database.replace('1', '3'), enabled: false })).status).toBe(
    200,
  )
  expect(() => store.projectValue(reader, agent)).toThrow()
  expect((await post({ ...d1, database: database.replace('1', '3') })).status).toBe(409)
  config()
  expect(await (await post(d1)).json()).toEqual({ ok: true })
  expect((await list()).readers[0].d1).toBe(true)
})
it('does not store denied, replaced, widened, or retargeted approvals', async () => {
  const first = await start(),
    second = await start()
  expect((await first()).headers.get('location')).toContain('failed')
  expect((await second('&error=access_denied')).headers.get('location')).toContain('denied')
  expect((await second()).headers.get('location')).toContain('failed')
  const third = await start()
  provider.mockResolvedValueOnce(
    Response.json({ ...issued, scope: 'offline_access account:read d1.read d1.write' }),
  )
  expect((await third()).headers.get('location')).toContain('failed')
  const fourth = await start()
  config(database.replace('1', '3'))
  expect((await fourth()).headers.get('location')).toContain('failed')
  expect(store.list(owner)).toEqual([])
})
it('a stop during registration or exchange wins and no late grant is saved', async () => {
  provider.mockImplementationOnce(async () => {
    await post({ ...d1, enabled: false })
    return Response.json({ client_id: 'late' })
  })
  expect((await post(d1)).status).toBe(409)
  const complete = await start()
  provider.mockImplementationOnce(async () => {
    await post({ ...d1, enabled: false })
    return Response.json(issued)
  })
  expect((await complete()).headers.get('location')).toContain('failed')
  expect(store.list(owner)).toEqual([])
})
