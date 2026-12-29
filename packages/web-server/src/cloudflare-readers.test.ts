import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LoginStore, loginMachine } from '@aico/fleet/logins'
import { parseReferenceUrl } from '@aico/shared/team-threads'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { registerCloudflareReaders, teamReaderText } from './cloudflare-readers'
import { Router } from './http'
import { registerLoginRoutes } from './logins'
import { plainText } from './project-record-format'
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
const id = 'd'.repeat(32)
const hostCall = vi.fn(async (msg: Record<string, unknown>) => {
  if (msg.op === 'backup-approval')
    return { id, state: 'pending', grant: 'cloudflare-backups', reason: msg.reason }
  if (msg.op === 'backup-confirm') return { state: 'confirmed' }
  if (msg.op === 'revoke') return { revoked: 1 }
  throw new Error('unexpected call')
})
const token = 'test-private-fixture'
const issued = { access_token: token, refresh_token: 'test-refresh', expires_in: 3600 }
let teamEnabled = false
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
  const env = { HOME: home, AICO_STATUS_SEEYOUSUNDAY_RECOVERY_ROOT: join(home, 'trusted') }
  store = new LoginStore(env)
  user = { ...identity }
  hostname = host
  teamEnabled = false
  const router = new Router()
  registerCloudflareReaders(router, {
    env,
    grant: hostCall,
    teamReaders: (user) => teamEnabled && (!user || user.email === identity.email),
    publicHost: host,
    project: (id) => (id === project ? { name: 'Example', root_path: home } : null),
  })
  registerLoginRoutes(router, env)
  server = createServer((req, res) => {
    req.headers.host = hostname
    void router.handle(req, res, new URL(req.url || '/', origin), user).then((handled) => {
      if (!handled) res.writeHead(404).end()
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Missing address')
  base = 'http://127.0.0.1:' + address.port
  provider.mockReset()
  hostCall.mockReset()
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
  hostname = 'localhost'
  expect(await list()).toEqual({ readers: [], ownerUrl: origin + '/grants' })
  expect((await post(d1)).status).toBe(403)
  hostname = host
  expect((await post(metadata, 'https://other.test')).status).toBe(403)
  expect((await post({ ...d1, reader: 'both', enabled: false })).status).toBe(400)
  expect(hostCall).not.toHaveBeenCalled()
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
  expect(result.headers.get('location')).toBe('/grants?cloudflare=connected')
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
  expect((await third()).headers.get('location')).toBe('/grants?cloudflare=failed-permissions')
  const fourth = await start()
  config(database.replace('1', '3'))
  expect((await fourth()).headers.get('location')).toBe('/grants?cloudflare=failed-target')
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

const confirm = (cookie: string, body: object = { id }) =>
  local(base + path + '/confirm', {
    method: 'POST',
    headers: { origin, 'content-type': 'application/json', cookie },
    body: JSON.stringify(body),
  })
async function localRequest(body: object = { ...d1, reader: 'both' }) {
  user = { ...identity, mode: 'local' }
  expect(await list()).toMatchObject({ localApproval: true, readers: [destination] })
  const result = await post(body)
  expect(result.status).toBe(200)
  expect(await result.json()).toMatchObject({ approval: { id } })
  expect(provider).not.toHaveBeenCalled()
  const cookie = result.headers.get('set-cookie') || ''
  expect(cookie).toContain('Secure; HttpOnly; SameSite=Lax; Path=/')
  return cookie.split(';')[0]!
}
function saveMetadata() {
  store.set(
    oauth,
    JSON.stringify({
      profile: project,
      account_id: account,
      access_token: token,
      scope: 'account:read',
    }),
    { kind: 'tool login' },
    owner,
  )
}
it('checks the saved settings login before asking for any combined approval', async () => {
  user = { ...identity, mode: 'local' }
  for (const problem of ['missing', 'wrong account']) {
    if (problem === 'wrong account')
      store.set(
        oauth,
        JSON.stringify({ profile: project, account_id: 'b'.repeat(32) }),
        { kind: 'tool login' },
        owner,
      )
    expect((await list()).readers[0]).toMatchObject({ metadataReady: false })
    expect((await post({ ...d1, reader: 'both' })).status).toBe(409)
    expect(hostCall).not.toHaveBeenCalled()
    expect(provider).not.toHaveBeenCalled()
  }
})
it('waits for one signed decision bound to this browser and both exact readers, then requires provider consent', async () => {
  saveMetadata()
  const cookie = await localRequest()
  const reason = String(hostCall.mock.calls[0]?.[0].reason)
  for (const fact of ['Example', 'pilot', 'D1', 'site settings', 'agents'])
    expect(reason).toContain(fact)
  expect((await confirm('')).status).toBe(403)
  expect((await confirm(cookie, { id, reader: 'metadata' })).status).toBe(400)
  expect((await confirm(cookie, { id: 'f'.repeat(32) })).status).toBe(403)
  user = { ...identity, role: 'collaborator' }
  expect((await confirm(cookie)).status).toBe(403)
  user = { ...identity, mode: 'local', email: 'changed@example.test' }
  expect((await confirm(cookie)).status).toBe(403)
  user = { ...identity, mode: 'local' }
  expect(hostCall).toHaveBeenCalledTimes(1)
  hostCall.mockResolvedValueOnce({ state: 'pending' })
  expect(await (await confirm(cookie)).json()).toEqual({ pending: true })
  expect(provider).not.toHaveBeenCalled()
  const approved = await confirm(cookie)
  const url = new URL(((await approved.json()) as { authorize: string }).authorize)
  expect((await confirm(cookie)).status).toBe(403)
  expect((await list()).readers[0]).toMatchObject({ metadata: false, d1: false })
  const state = url.searchParams.get('state')
  const finish = () =>
    local(base + callback + '?state=' + state + '&code=mock', {
      redirect: 'manual',
      headers: { cookie: approved.headers.get('set-cookie')!.split(';')[0]! },
    })
  provider.mockResolvedValueOnce(
    Response.json({ ...issued, scope: 'offline_access user:read account:read d1.read' }),
  )
  expect((await finish()).headers.get('location')).toContain('connected')
  expect((await finish()).headers.get('location')).toContain('failed')
  expect((await list()).readers[0]).toMatchObject({ metadata: true, d1: true })
})
it('only reports the failed step when exchange, account verification or saving fails', async () => {
  const first = await start()
  provider.mockRejectedValueOnce(new Error('sensitive provider details'))
  expect((await first()).headers.get('location')).toBe('/grants?cloudflare=failed-exchange')
  const second = await start()
  provider.mockResolvedValueOnce(Response.json(issued)).mockRejectedValueOnce(new Error('private'))
  expect((await second()).headers.get('location')).toBe('/grants?cloudflare=failed-account')
  const third = await start()
  vi.spyOn(LoginStore.prototype, 'deposit').mockImplementationOnce(() => {
    throw new Error('private failure')
  })
  expect((await third()).headers.get('location')).toBe('/grants?cloudflare=failed-save')
  expect(store.list(owner)).toEqual([])
})
it.each(['denied', 'expired', 'revoked', 'used', 'approved'])(
  'refuses an unconsumed or invalid host decision %s',
  async (state) => {
    saveMetadata()
    const cookie = await localRequest(metadata)
    hostCall.mockResolvedValueOnce({ state })
    expect((await confirm(cookie)).status).toBe(409)
    expect((await confirm(cookie)).status).toBe(403)
    expect((await list()).readers[0]?.metadata).toBe(false)
    expect(provider).not.toHaveBeenCalled()
  },
)
it('cancels through the bound browser and rejects a changed target after approval', async () => {
  const cookie = await localRequest(d1)
  expect((await confirm(cookie, { id, cancel: true })).status).toBe(200)
  expect(hostCall).toHaveBeenCalledWith({ op: 'revoke', id })
  expect((await confirm(cookie)).status).toBe(403)
  const next = await localRequest(d1)
  config(database.replace('1', '3'))
  expect((await confirm(next)).status).toBe(409)
  expect(provider).not.toHaveBeenCalled()
})
it('keeps remote owner access direct, cancels a pending combined grant on either stop and leaves both off', async () => {
  saveMetadata()
  const res = await post({ ...d1, reader: 'both' })
  const url = new URL(((await res.json()) as { authorize: string }).authorize)
  expect((await post({ ...metadata, enabled: false })).status).toBe(200)
  const finish = await local(
    base + callback + '?state=' + url.searchParams.get('state') + '&code=mock',
    { redirect: 'manual', headers: { cookie: res.headers.get('set-cookie')!.split(';')[0]! } },
  )
  expect(finish.headers.get('location')).toContain('failed')
  expect((await list()).readers[0]).toMatchObject({ metadata: false, d1: false })
  expect(hostCall).not.toHaveBeenCalled()
})

it('a different owner stopping site access supersedes an older combined local approval', async () => {
  saveMetadata()
  const cookie = await localRequest()
  user = { ...identity, email: 'other@example.test' }
  expect((await post({ ...metadata, enabled: false })).status).toBe(200)
  user = { ...identity, mode: 'local' }
  expect((await confirm(cookie)).status).toBe(403)
  expect(provider).not.toHaveBeenCalled()
  expect((await list()).readers[0]?.metadata).toBe(false)
})
it('a slower replacement cannot override a newer stop while revocation is in flight', async () => {
  saveMetadata()
  await localRequest(metadata)
  hostCall.mockImplementationOnce(async () => {
    user = identity
    expect((await post({ ...metadata, enabled: false })).status).toBe(200)
    return { revoked: 1 }
  })
  expect((await post(metadata)).status).toBe(409)
  expect(hostCall.mock.calls.filter(([msg]) => msg.op === 'backup-approval')).toHaveLength(1)
  expect((await list()).readers[0]?.metadata).toBe(false)
})
it('a local settings change in another tab does not overwrite a D1 callback cookie', async () => {
  saveMetadata()
  const d1Result = await post(d1)
  const url = new URL(((await d1Result.json()) as { authorize: string }).authorize)
  const providerCookie = d1Result.headers.get('set-cookie')!.split(';')[0]!
  user = { ...identity, mode: 'local' }
  const approval = await post(metadata)
  const approvalCookie = approval.headers.get('set-cookie')!.split(';')[0]!
  expect(providerCookie.split('=')[0]).not.toBe(approvalCookie.split('=')[0])
  const cookie = providerCookie + '; ' + approvalCookie
  const callbackResult = await local(
    base + callback + '?state=' + url.searchParams.get('state') + '&code=mock',
    { redirect: 'manual', headers: { cookie } },
  )
  expect(callbackResult.headers.get('location')).toContain('connected')
  expect(callbackResult.headers.get('set-cookie')).not.toContain(approvalCookie.split('=')[0])
  expect((await confirm(cookie)).status).toBe(200)
  expect((await list()).readers[0]).toMatchObject({ metadata: true, d1: true })
})

it('binds a backup-only approval to its own database without changing standard readers', async () => {
  const job = 'seeyousunday-review-d1'
  const second = database.replace('1', '8')
  const dir = join(home, 'ops/launch-recovery')
  mkdirSync(dir, { recursive: true })
  writeFileSync(
    join(dir, 'review.json'),
    JSON.stringify({
      account_id: account,
      d1_databases: [{ binding: 'DB', database_name: 'pilot-review', database_id: second }],
    }),
  )
  expect((await list()).readers).toHaveLength(1)
  expect((await post({ ...d1, reader: job, database: second })).status).toBe(400)
  user = { ...identity, mode: 'local' }
  hostname = '127.0.0.1:3002'
  const ask = (reader: string) =>
    local(base + path + '/request', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ project, reader, enabled: true }),
    })
  expect((await ask('unknown-job')).status).toBe(400)
  expect((await ask(job)).status).toBe(200)
  expect(hostCall.mock.calls[0]?.[0].reason).toContain('pilot-review for scheduled backups only')
  expect(hostCall.mock.calls[0]?.[0].reason).toContain(job)
  hostname = host
  user = identity
  const decision = await confirm('')
  const auth = new URL(((await decision.json()) as { authorize: string }).authorize)
  const result = await local(
    base + callback + '?state=' + auth.searchParams.get('state') + '&code=mock',
    {
      headers: { cookie: decision.headers.get('set-cookie')!.split(';')[0]! },
      redirect: 'manual',
    },
  )
  expect(result.headers.get('location')).toBe('/grants?cloudflare=connected')
  const backup = {
    ...reader,
    name: 'cloudflare-d1-backup-seeyousunday-review',
    job,
    backupOnly: true as const,
  }
  expect(store.projectReadState(backup, owner, { account, database: second })).toMatchObject({
    enabled: true,
    changed: false,
  })
  expect((await list()).readers[0]).toMatchObject({ metadata: false, d1: false })
  expect(await list()).toMatchObject({ jobs: [{ job, database: second, enabled: true }] })
  expect((await post({ ...d1, reader: job, database: second, enabled: false })).status).toBe(200)
  expect(await list()).toMatchObject({ jobs: [{ job, database: second, enabled: false }] })
})

it('requires a separate signed consent for each trusted development binding in the existing job', async () => {
  const dir = join(home, 'trusted', 'directory')
  mkdirSync(dir, { recursive: true })
  const worker = 'seeyousunday-development-hunt'
  const accounts = worker + '-accounts'
  const national = worker + '-directory'
  const db = database.replace('1', '8')
  const index = database.replace('1', '7')
  const catalog = {
    workers: [worker],
    development: { hunt: { db, national: index } },
    databases: [
      { name: accounts, uuid: db },
      { name: national, uuid: index },
    ],
  }
  const write = (version: string, data: unknown) =>
    writeFileSync(
      join(dir, 'cloudflare-inventory-20261224T1111' + version + '.000000Z.json'),
      JSON.stringify(data),
    )
  write('01', catalog)
  async function ask(selector: string) {
    user = { ...identity, mode: 'local' }
    hostname = '127.0.0.1:3002'
    try {
      return await local(base + path + '/request', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ project, reader: selector, enabled: true }),
      })
    } finally {
      hostname = host
      user = identity
    }
  }
  expect((await ask(accounts)).status).toBe(409)
  const legacy = { profile: project, account_id: account, database_id: database, api_token: token }
  store.deposit(reader.name, Buffer.from(JSON.stringify(legacy)), 'API key', owner, '', reader)
  write('02', { ...catalog, workers: [] })
  expect((await ask(accounts)).status).toBe(409)
  write('02', { ...catalog, databases: [...catalog.databases, catalog.databases[0]] })
  expect((await ask(national)).status).toBe(409)
  write('02', { ...catalog, development: { hunt: { db: index, national: db } } })
  expect((await ask(accounts)).status).toBe(409)
  expect(hostCall).not.toHaveBeenCalled()
  write('02', catalog)
  expect((await post({ ...d1, reader: accounts, database: db })).status).toBe(400)
  expect((await ask(accounts)).status).toBe(200)
  write('02', {})
  expect((await confirm('')).status).toBe(409)
  expect(provider).not.toHaveBeenCalled()
  expect(() => store.selectD1(project, reader.job, db, agent)).toThrow()
  hostCall.mockClear()
  const stage = join(dir, 'pending-development.json')
  writeFileSync(stage, JSON.stringify({ ...catalog, workers: { [worker]: { versions: [] } } }), {
    mode: 0o600,
  })
  write('02', { workers: {}, databases: [] })
  chmodSync(stage, 0o644)
  expect((await ask(accounts)).status).toBe(409)
  chmodSync(stage, 0o600)
  write('02', { workers: { [worker]: {} }, databases: [] })
  expect((await ask(accounts)).status).toBe(409)
  write('02', { workers: {}, databases: [{ name: 'another', uuid: db }] })
  expect((await ask(accounts)).status).toBe(409)
  write('02', { workers: {}, databases: [] })
  for (const [selector, uuid] of [
    [accounts, db],
    [national, index],
  ]) {
    expect((await ask(selector)).status).toBe(200)
    const reason = hostCall.mock.calls.at(-1)?.[0].reason
    expect(reason).toContain(reader.job)
    expect(reason).toContain(selector)
    expect(reason).toContain(uuid)
    expect(reason).toContain('scheduled backups only')
    const decision = await confirm('')
    const auth = new URL(((await decision.json()) as { authorize: string }).authorize)
    const result = await local(
      base + callback + '?state=' + auth.searchParams.get('state') + '&code=mock',
      {
        headers: { cookie: decision.headers.get('set-cookie')!.split(';')[0]! },
        redirect: 'manual',
      },
    )
    expect(result.headers.get('location')).toBe('/grants?cloudflare=connected')
    expect(store.selectD1(project, reader.job, uuid, agent)).toBe(
      'cloudflare-d1-backup-' + selector,
    )
    if (selector === accounts)
      expect(() => store.selectD1(project, reader.job, index, agent)).toThrow()
  }
  expect(hostCall.mock.calls.filter(([call]) => call.op === 'backup-approval')).toHaveLength(2)
  write('03', { ...catalog, workers: { [worker]: { versions: [] } } })
  rmSync(stage)
  expect(await list()).toMatchObject({
    jobs: expect.arrayContaining([
      expect.objectContaining({ job: accounts, enabled: true, changed: false }),
    ]),
  })
  write('04', {})
  expect((await ask(accounts)).status).toBe(409)
  expect((await post({ ...d1, reader: accounts, database: db, enabled: false })).status).toBe(200)
  expect(() => store.selectD1(project, reader.job, db, agent)).toThrow()
  expect(store.selectD1(project, reader.job, database, agent)).toBe(reader.name)
  expect(store.selectD1(project, reader.job, index, agent)).toContain(national)
})

it('local ST requests only start a signed prompt, then the approving browser owns consent', async () => {
  saveMetadata()
  user = { ...identity, mode: 'local' }
  const ask = (extra = {}, headers = {}) =>
    local(base + path + '/request', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify({ project, reader: 'both', enabled: true, ...extra }),
    })
  expect((await ask()).status).toBe(403)
  hostname = '127.0.0.1:3002'
  expect((await ask({}, { origin })).status).toBe(403)
  expect((await ask({}, { 'x-forwarded-for': '127.0.0.1' })).status).toBe(403)
  expect((await ask({ account })).status).toBe(400)
  expect((await ask({ project: 'unknown' })).status).toBe(409)
  user = { ...identity, mode: 'local', role: 'collaborator' }
  expect((await ask()).status).toBe(403)
  user = { ...identity, mode: 'local' }
  expect(hostCall).not.toHaveBeenCalled()
  const res = await ask()
  expect(await res.json()).toEqual({ url: origin + '/grants?request=' + id })
  expect(res.headers.has('set-cookie')).toBe(false)
  expect((await confirm('')).status).toBe(403)
  hostname = host
  user = { ...identity, email: 'second@example.test' }
  expect((await confirm('')).status).toBe(403)
  user = identity
  hostCall.mockResolvedValueOnce({ state: 'pending' })
  expect(await (await confirm('')).json()).toEqual({ pending: true })
  expect(provider).not.toHaveBeenCalled()
  expect((await list()).readers[0]).toMatchObject({
    metadataReady: true,
    metadata: false,
    d1: false,
  })
  const decision = await confirm('')
  const auth = new URL(((await decision.json()) as { authorize: string }).authorize)
  expect((await confirm('')).status).toBe(403)
  const finish = (cookie: string) =>
    local(base + callback + '?state=' + auth.searchParams.get('state') + '&code=synthetic', {
      headers: { cookie },
      redirect: 'manual',
    })
  expect((await finish('')).headers.get('location')).toContain('failed-browser')
  provider.mockResolvedValueOnce(
    Response.json({ ...issued, scope: 'user:read offline_access d1.read account:read' }),
  )
  expect(
    (await finish(decision.headers.get('set-cookie')!.split(';')[0]!)).headers.get('location'),
  ).toBe('/grants?cloudflare=connected')
  expect((await list()).readers[0]).toMatchObject({ metadata: true, d1: true })
  hostname = 'localhost'
  user = { ...identity, mode: 'local' }
  expect(await (await ask()).json()).toEqual({ ok: true })
  expect(hostCall.mock.calls.filter(([msg]) => msg.op === 'backup-approval')).toHaveLength(1)
})

it('keeps project approvals in authenticated browsers and rechecks the grant during consent', async () => {
  teamEnabled = true
  user = { ...identity, role: 'collaborator' }
  expect((await list()).readers).toHaveLength(1)
  expect((await post({ ...d1, project: 'other' })).status).toBe(403)
  expect((await post(d1, 'https://other.test')).status).toBe(403)
  expect((await local(base + '/api/logins')).status).toBe(403)
  const complete = await start()
  teamEnabled = false
  expect((await complete()).status).toBe(403)
  teamEnabled = true
  const again = await start()
  provider.mockImplementationOnce(async () => {
    teamEnabled = false
    return Response.json(issued)
  })
  expect((await again()).headers.get('location')).toContain('failed')
  expect(store.projectReadState(reader, owner, destination).present).toBe(false)
  teamEnabled = true
  const approve = await start()
  expect((await approve()).headers.get('location')).toContain('/recovery-keys?cloudflare=connected')
  expect(store.projectReadState(reader, owner, destination).enabled).toBe(true)
  expect((await post({ ...d1, enabled: false })).status).toBe(200)
  expect(store.projectReadState(reader, owner, destination).enabled).toBe(false)
  expect(hostCall).not.toHaveBeenCalled()
  user = { ...user, mode: 'local' }
  expect((await post(d1)).status).toBe(403)
  expect((await local(base + path)).status).toBe(403)
})

const extraReaders = ['master', 'migration', 'review-master', 'production-master']
it.each(extraReaders)('pins %s link and consent', async (kind) => {
  teamEnabled = true
  const dir = join(home, 'trusted', 'directory')
  mkdirSync(dir, { recursive: true })
  const worker = 'seeyousunday-development-hunt'
  const shared = kind.endsWith('-master')
  const production = kind === 'production-master'
  const directory = production
    ? 'seeyousunday-production-directory'
    : 'seeyousunday-review-directory'
  const national = production
    ? 'seeyousunday-production-search'
    : 'seeyousunday-review-search-20261216-points'
  const selector = shared ? 'seeyousunday-' + kind : worker + '-' + kind
  const databases = ['accounts', 'directory', 'master'].map((s, i) => ({
    name: worker + '-' + s,
    uuid: database.replace('1', String(i + 5)),
  }))
  const master = databases[2].uuid
  const selected = kind === 'master' ? master : database.replace('1', '8')
  databases.push(
    { name: directory, uuid: database.replace('1', '2') },
    { name: national, uuid: database.replace('1', '3') },
  )
  const catalog = {
    workers: [worker, directory],
    databases,
    development: {
      hunt: { db: databases[0].uuid, national: databases[1].uuid, master: { id: master } },
    },
  }
  writeFileSync(
    join(dir, 'cloudflare-inventory-20261224T111101.000000Z.json'),
    JSON.stringify(catalog),
  )
  const stage = join(dir, 'pending-development.json')
  const candidate = (id: string) => {
    const pin = { id, schemaSha256: 'a'.repeat(64), seedSha256: 'b'.repeat(64) }
    return JSON.stringify({
      ...catalog,
      databases: [...databases, { name: selector, uuid: id }],
      ...(shared
        ? { [production ? 'productionMaster' : 'reviewMaster']: pin }
        : { development: { hunt: { ...catalog.development.hunt, migration: pin } } }),
    })
  }
  if (kind !== 'master') writeFileSync(stage, candidate(selected), { mode: 0o600 })
  store.deposit(
    reader.name,
    Buffer.from(
      JSON.stringify({
        profile: project,
        account_id: account,
        database_id: database,
        api_token: token,
      }),
    ),
    'API key',
    owner,
    '',
    reader,
  )
  user = { ...identity, mode: 'local' }
  hostname = '127.0.0.1:3002'
  const proposal = await local(base + path + '/request', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ project, reader: selector, enabled: true }),
  })
  expect(await proposal.json()).toEqual({ url: origin + '/recovery-keys/reader/' + selector })
  expect(hostCall).not.toHaveBeenCalled()
  expect(provider).not.toHaveBeenCalled()
  hostname = host
  user = { ...identity, role: 'collaborator' }
  const body = { ...d1, reader: selector, database: selected }
  expect((await post({ ...body, database: databases[0].uuid })).status).toBe(409)
  async function consent() {
    const response = await post(body)
    expect(response.status).toBe(200)
    const url = new URL(((await response.json()) as { authorize: string }).authorize)
    return () =>
      local(base + callback + '?state=' + url.searchParams.get('state') + '&code=mock', {
        redirect: 'manual',
        headers: { cookie: response.headers.get('set-cookie')!.split(';')[0] },
      })
  }
  if (kind !== 'master') {
    expect((await post({ ...body, database: master })).status).toBe(409)
    expect((await post({ ...body, database: databases[3].uuid })).status).toBe(409)
    chmodSync(stage, 0o644)
    expect((await post(body)).status).toBe(409)
    chmodSync(stage, 0o600)
    const finish = await consent()
    writeFileSync(stage, candidate(database.replace('1', '9')))
    expect((await finish()).headers.get('location')).toContain('failed-target')
    expect(() => store.selectD1(project, reader.job, selected, agent)).toThrow()
    writeFileSync(stage, candidate(selected))
  }
  const finish = await consent()
  const result = await finish()
  expect(result.headers.get('location')).toContain('connected')
  expect(store.selectD1(project, reader.job, selected, agent)).toBe(
    'cloudflare-d1-backup-' + selector,
  )
  expect(store.audit(owner).some((event) => event.detail?.includes(identity.email!))).toBe(true)
  expect((await post({ ...body, enabled: false })).status).toBe(200)
  expect(() => store.selectD1(project, reader.job, selected, agent)).toThrow()
  expect(store.projectReadState(reader, owner, destination).enabled).toBe(true)
})

it('keeps canonical reader links compatible with signed Team messages and references', async () => {
  const selector = 'seeyousunday-development-hunt-master'
  const original = origin + '/recovery-keys#reader-' + selector
  const share = origin + '/recovery-keys/reader/' + selector
  const wire = teamReaderText('Open ' + original + ' to check.', host, project)
  expect(wire).toBe('Open ' + share + ' to check.')
  expect(teamReaderText('(' + original + ').', host, project)).toBe('(' + share + ').')
  expect(teamReaderText(wire, host, project)).toBe(wire)
  expect(() => plainText(wire)).not.toThrow()
  expect(parseReferenceUrl(share, project)).toEqual({ kind: 'link', url: share })
  expect(teamReaderText(original, host, 'other')).toBe(original)
  for (const wrong of [
    original.replace(host, 'other.example.test'),
    original.replace(host, host + '.example.org'),
    original.replace(host, 'alice@' + host),
    original.replace(host, host + ':443'),
    original.replace('/recovery-keys', '/other'),
    original.replace('https:', 'http:'),
    original.replace('#', '?next=x#'),
    original + '?next=x',
    original + '#extra',
    original.replace('hunt', 'nate'),
    original.replace('master', 'unknown'),
    original.replace('master', '%6daster'),
  ]) {
    expect(teamReaderText(wrong, host, project)).toBe(wrong)
    expect(() => plainText(wrong)).toThrow()
  }
  expect(() => plainText('https://example.test/code#L10-L14')).not.toThrow()
  expect(hostCall).not.toHaveBeenCalled()
  expect(provider).not.toHaveBeenCalled()
})

it('only redirects a registered reader on the configured hub and never changes access on GET', async () => {
  const route = '/recovery-keys/reader/'
  const get = (name: string) => local(base + route + name, { redirect: 'manual' })
  user = { ...identity, role: 'collaborator' }
  expect((await get('d1')).status).toBe(404)
  teamEnabled = true
  for (const name of [
    'both',
    'metadata',
    'd1',
    'seeyousunday-review-d1',
    'seeyousunday-review-master',
    'seeyousunday-production-master',
    'seeyousunday-development-hunt-master',
    'seeyousunday-development-hunt-migration',
  ]) {
    const res = await get(name)
    expect(res.status).toBe(303)
    expect(res.headers.get('location')).toBe('/recovery-keys#reader-' + name)
  }
  for (const bad of [
    'seeyousunday-development-nate-master',
    'seeyousunday-development-nate-migration',
    'seeyousunday-production-master-copy',
    'other',
    'd1?to=other',
    '%64%31',
    'a%2Fb',
  ]) {
    expect((await get(bad)).status).toBe(404)
  }
  hostname = 'wrong.example.test'
  expect((await get('d1')).status).toBe(404)
  expect(hostCall).not.toHaveBeenCalled()
  expect(provider).not.toHaveBeenCalled()
  expect(store.audit(owner)).toEqual([])
})
