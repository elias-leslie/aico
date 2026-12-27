import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LoginStore, loginMachine } from '@aico/fleet/logins'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { Router } from './http'
import { registerLoginRoutes } from './logins'
import { registerRecoveryLogins } from './recovery-logins'
import { type RequestUser, resolvePermissions, UserDirectory } from './users'

const host = 'hub.example.test'
const origin = 'https://' + host
const project = 'sample'
const owner = { name: 'Owner', email: 'owner@example.test', role: 'owner' as const }
function member(name: string, projects = [project]) {
  return {
    name,
    email: name.toLowerCase() + '@example.test',
    role: 'collaborator' as const,
    permissions: resolvePermissions('collaborator', { projects }),
  }
}
const recipient = member('Recipient')
const other = member('Other')
const outside = member('Outside', [])
const directory = new UserDirectory(null)
const name = project + '-recovery-identity'
const actor = { role: 'owner', owner: true, machine: loginMachine() }
let home: string,
  server: Server,
  base: string,
  user: RequestUser | undefined,
  revision: string,
  download: string,
  hostname: string,
  form: boolean,
  store: LoginStore
function signIn(email: string | null) {
  const resolved = directory.resolve({ viaCloudflare: email !== null, email })
  if (!resolved.ok) throw new Error('Unexpected test user')
  user = resolved.user
}

beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), 'aico-recovery-'))
  const env = { HOME: home }
  store = new LoginStore(env)
  const key = spawnSync('/usr/bin/age-keygen', [], { stdio: ['ignore', 'pipe', 'ignore'] })
  if (key.status !== 0) throw new Error('Missing synthetic fixture')
  store.deposit(name, key.stdout, 'tool login', actor)
  key.stdout.fill(0)
  revision = store.recoveryCandidates(actor)[0].revision
  download = '/download/' + project + '/' + revision
  directory.replace({ users: [owner, recipient, other, outside] })
  signIn(owner.email)
  hostname = host
  form = true
  const router = new Router()
  registerRecoveryLogins(router, {
    users: directory,
    env,
    publicHost: host,
    project: (id) => (id === project || id === 'seeyousunday' ? { name: 'Example' } : null),
  })
  registerLoginRoutes(router, env)
  server = createServer((req, res) => {
    req.headers.host = hostname
    if (form) req.headers['sec-fetch-mode'] = 'navigate'
    void router.handle(req, res, new URL(req.url || '/', origin), user).then((handled) => {
      if (!handled) res.writeHead(404).end()
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Missing address')
  base = 'http://127.0.0.1:' + address.port + '/api/logins/recovery'
})
afterEach(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()))
  rmSync(home, { recursive: true, force: true })
})

function post(route: string, body?: unknown, from = origin) {
  return fetch(base + route, {
    method: 'POST',
    headers: { origin: from },
    body: JSON.stringify(body),
  })
}
const change = (overrides: Record<string, unknown> = {}) =>
  post('/grant', { action: 'allow', project, revision, email: recipient.email, ...overrides })
const list = async () => (await fetch(base)).json()

it('limits owner approval and native file download to one current member', async () => {
  const key = { project, revision, label: 'Example' }
  expect(await list()).toEqual({
    keys: [{ ...key, people: [recipient, other].map(({ email, name }) => ({ email, name })) }],
  })
  const own = await post(download)
  expect(own.status).toBe(200)
  const expected = Buffer.from(await own.arrayBuffer())
  expect(expected.toString().startsWith('AGE-SECRET-KEY-')).toBe(true)
  signIn(recipient.email)
  expect(await list()).toEqual({ keys: [] })
  expect((await post(download)).status).toBe(403)
  expect((await change()).status).toBe(403)
  signIn(owner.email)
  expect((await change({ email: outside.email })).status).toBe(403)
  expect((await change({ revision: '0'.repeat(64) })).status).toBe(409)
  expect((await change()).status).toBe(200)
  expect((await change({ email: other.email })).status).toBe(409)
  signIn(recipient.email)
  expect(await list()).toEqual({ keys: [key] })
  const answer = await post(download)
  expect(answer.status).toBe(200)
  expect(answer.headers.get('cache-control')).toContain('no-store')
  expect(answer.headers.get('content-disposition')).toBe(
    'attachment; filename="sample-recovery.agekey"',
  )
  expect(answer.headers.get('content-type')).toBe('application/octet-stream')
  expect(expected.equals(Buffer.from(await answer.arrayBuffer()))).toBe(true)
  expected.fill(0)
  expect(store.audit(actor)).toContainEqual(
    expect.objectContaining({ action: 'recovery download', detail: recipient.email }),
  )
  expect((await fetch(new URL('/api/logins', base))).status).toBe(403)
  signIn(other.email)
  expect(await list()).toEqual({ keys: [] })
  expect((await post(download, { email: recipient.email })).status).toBe(403)
  signIn(owner.email)
  expect((await change({ action: 'revoke', email: other.email })).status).toBe(409)
  expect((await change({ action: 'revoke' })).status).toBe(200)
  signIn(recipient.email)
  expect((await post(download)).status).toBe(403)
})

it('rechecks membership and registration after a page or session has loaded', async () => {
  expect((await change()).status).toBe(200)
  signIn(recipient.email)
  expect((await post(download.replace(project, 'other'))).status).toBe(403)
  expect((await post(download.replace(revision, '0'.repeat(64)))).status).toBe(403)
  directory.replace({ users: [owner, member('Recipient', [])] })
  expect(await list()).toEqual({ keys: [] })
  expect((await post(download)).status).toBe(403)
  directory.replace({ users: [owner] })
  expect((await fetch(base)).status).toBe(403)
  expect((await post(download)).status).toBe(403)
  signIn(owner.email)
  expect((await change({ action: 'revoke' })).status).toBe(200)
})

it('rejects wrong host, foreign origin, JavaScript reads, and unverified local or missing identities', async () => {
  expect((await fetch(base + download)).status).toBe(405)
  expect((await post(download, undefined, 'https://other.test')).status).toBe(403)
  expect((await post('/grant', {}, 'https://other.test')).status).toBe(403)
  form = false
  expect((await post(download)).status).toBe(403)
  form = true
  hostname = 'localhost'
  expect((await post(download)).status).toBe(403)
  hostname = host
  signIn(null)
  expect((await fetch(base)).status).toBe(403)
  expect((await change()).status).toBe(403)
  expect((await post(download)).status).toBe(403)
  const catalog = await fetch(new URL('/api/logins', base))
  expect(catalog.status).toBe(200)
  expect((await catalog.text()).includes(name)).toBe(false)
  expect((await post('/../' + name + '/reveal')).ok).toBe(false)
  user = undefined
  expect((await post(download)).status).toBe(403)
})

it('keeps existing SeeYouSunday recipients when another person is added or revoked', async () => {
  const project = 'seeyousunday'
  const identity = project + '-recovery-identity'
  const key = spawnSync('/usr/bin/age-keygen', [], { stdio: ['ignore', 'pipe', 'ignore'] })
  store.deposit(identity, key.stdout, 'tool login', actor)
  key.stdout.fill(0)
  const revision = store.recoveryCandidates(actor).find((k) => k.name === identity)!.revision
  const path = '/download/' + project + '/' + revision
  directory.replace({ users: [owner, member('Recipient', [project]), member('Other', [project])] })
  const select = (email: string, action = 'allow') => change({ project, revision, email, action })
  expect((await select(recipient.email)).status).toBe(200)
  expect((await select(other.email)).status).toBe(200)
  expect((await select(other.email)).status).toBe(409)
  expect(await list()).toMatchObject({
    keys: expect.arrayContaining([
      expect.objectContaining({ project, recipients: [recipient.email, other.email] }),
    ]),
  })
  for (const person of [recipient, other]) {
    signIn(person.email)
    expect(await list()).toEqual({ keys: [{ project, revision, label: 'Example' }] })
    expect((await post(path)).status).toBe(200)
    expect((await select(other.email, 'revoke')).status).toBe(403)
  }
  signIn(owner.email)
  expect((await select(other.email, 'revoke')).status).toBe(200)
  expect((await select(other.email, 'revoke')).status).toBe(409)
  signIn(other.email)
  expect((await post(path)).status).toBe(403)
  signIn(recipient.email)
  expect((await post(path)).status).toBe(200)
})
