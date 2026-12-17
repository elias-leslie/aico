import { spawn } from 'node:child_process'
import { generateKeyPairSync, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { lstatSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { expect, it, onTestFinished, vi } from 'vitest'
import { listen, makeOffer, readIssuer } from './setup-assist-offer.mjs'
import {
  browserSettings,
  claim,
  digest,
  guestAccess,
  guestOverview,
  guestReview,
  installedProfile,
  installedUnit,
  rollback,
  unit,
  validProfile,
} from './setup-assist-route.mjs'

function fixture() {
  const device = generateKeyPairSync('ed25519')
  const signer = device.publicKey.export({ format: 'der', type: 'spki' })
  const p = {
    id: randomUUID(),
    guest: 'collab-test',
    project: 'site',
    device: digest(signer),
    signer: signer.toString('base64'),
    host: 'collab-test.example.com',
    team: 'example.cloudflareaccess.com',
    port: 3002,
    audience: 'a'.repeat(64),
    tunnel: randomUUID(),
    owner: digest('owner@example.com'),
    collaborators: [digest('friend@example.com'), digest('other@example.com')].sort(),
  }
  const data = Buffer.from(
    JSON.stringify({ t: p.tunnel, s: 'nonsecret-test-data', a: 'example' }),
  ).toString('base64')
  const token = Buffer.from(data)
  const sender = makeOffer(p, token)
  const read = {
    project: p.project,
    id: p.id,
    guest: p.guest,
    device: p.device,
    owner: p.owner,
    stage: 'inspect',
  }
  const { offer } = sender.answer(read)
  const client = claim(offer, sender.approval, device.privateKey)
  const signed = { ...read, ...client.request }
  return { device, p, token, data, sender, read, offer, client, signed }
}

it('resumes only its matching guest, installed unit and encrypted credential', () => {
  const { p } = fixture()
  const bytes = Buffer.from('test-encrypted-input')
  const text = installedUnit(p, bytes)
  expect(installedProfile(text, p.guest, bytes)).toEqual(p)
  expect(() => installedProfile(text, 'collab-other', bytes)).toThrow()
  expect(() => installedProfile(text, p.guest, Buffer.from('changed'))).toThrow()
  expect(() => installedProfile(text + 'extra', p.guest, bytes)).toThrow()
})

it('tries the settings restore and web recovery even after a failed unit cleanup', () => {
  const tried = []
  expect(() =>
    rollback(
      ['stop', 'unit', 'credential', 'identity', 'web'].map((step) => () => {
        tried.push(step)
        if (step === 'stop' || step === 'credential') throw new Error('failed')
      }),
    ),
  ).toThrow()
  expect(tried).toEqual(['stop', 'unit', 'credential', 'identity', 'web'])
})

it('delivers a single sealed connector to the enrolled device, rejects altered offers and proofs before consumption', () => {
  const { p, token, data, sender, read, offer, client, signed } = fixture()
  for (const k of [
    'project',
    'id',
    'guest',
    'owner',
    'device',
    'approval',
    'recipient',
    'signature',
  ])
    expect(() => sender.answer({ ...signed, [k]: 'changed' })).toThrow()
  expect(() => claim(offer, sender.approval, generateKeyPairSync('ed25519').privateKey)).toThrow()
  expect(() => claim(offer, 'wrong')).toThrow()
  const replacement = makeOffer(p, Buffer.from(data))
  expect(() => replacement.answer(signed)).toThrow()
  const { sealed } = sender.answer(signed)
  expect(token.every((b) => b === 0)).toBe(true)
  expect(Buffer.from(offer, 'base64url').toString()).not.toContain(data)
  expect(Buffer.from(sealed, 'base64url').includes(data)).toBe(false)
  expect(() => client.open(sealed.slice(3))).toThrow()
  expect(() => fixture().client.open(sealed)).toThrow()
  expect(client.open(sealed).toString() === data).toBe(true)
  expect(() => sender.answer(signed)).toThrow()
  expect(() => sender.answer(read)).toThrow()
})

it('restricts the Unix socket to its owner and removes it after a single claim', async () => {
  const { sender, p, client, read, signed, data } = fixture()
  const dir = mkdtempSync(join(tmpdir(), 'setup-'))
  const path = join(dir, 'aico-' + p.id.replaceAll('-', '') + '.sock')
  const server = listen(dir, p.id, sender)
  onTestFinished(() => {
    server.close()
    rmSync(dir, { recursive: true, force: true })
  })
  await once(server, 'listening')
  expect(lstatSync(path).mode & 0o777).toBe(0o600)
  async function request(msg) {
    const socket = connect(path)
    socket.end(JSON.stringify(msg))
    let result = ''
    for await (const part of socket) result += part
    return JSON.parse(result)
  }
  expect(await request({ ...signed, owner: 'different' })).toEqual({})
  expect(digest((await request(read)).offer)).toBe(sender.approval)
  const close = once(server, 'close')
  const result = await request(signed)
  await close
  expect(client.open(result.sealed).toString() === data).toBe(true)
  expect(lstatSync(path, { throwIfNoEntry: false })).toBeUndefined()
})

it('refuses personal hosts, mismatched credentials, extra private fields, changed users and wider machine grants', () => {
  const { p, data } = fixture()
  for (const patch of [
    { guest: 'workstation', host: 'workstation.example.com' },
    { host: 'another.example.com' },
    { team: 'wrong' },
    { audience: 'wrong' },
    { extra: 'data' },
  ])
    expect(() => validProfile({ ...p, ...patch })).toThrow()
  expect(() => makeOffer({ ...p, tunnel: randomUUID() }, Buffer.from(data))).toThrow()
  const settings = {
    runtime: { backend_port: p.port },
    hosts: { browser_frontend: 'localhost', other: 'kept' },
    extra: 'kept',
  }
  const permissions = {
    projects: 'all',
    hosts: [p.guest],
    interactiveTerminals: true,
    yourSessions: 'join',
  }
  const overview = {
    multiUserEnabled: true,
    hub: { name: p.guest, personalHost: false, interactiveCollabAllowed: true },
    users: [
      { role: 'owner', email: 'owner@example.com' },
      ...['friend', 'other'].map((n) => ({
        role: 'collaborator',
        email: n + '@example.com',
        permissions,
      })),
    ],
  }
  const before = structuredClone(overview)
  const { identity: updated } = browserSettings(p, settings, overview)
  expect(updated).toEqual({
    ...settings,
    hosts: { browser_frontend: p.host, other: 'kept' },
    access: { team_domain: p.team, audiences: { [p.host]: p.audience } },
  })
  expect(overview).toEqual(before)
  expect(browserSettings(p, updated, overview).identity).toBe(updated)
  expect(() => browserSettings({ ...p, audience: 'b'.repeat(64) }, updated, overview)).toThrow()
  expect(() => browserSettings({ ...p, collaborators: [] }, settings, overview)).toThrow()
  permissions.hosts.push('workstation')
  expect(() => browserSettings(p, settings, overview)).toThrow()
  expect(unit).toContain('LoadCredentialEncrypted=')
  expect(unit).toContain('--token-file %d/')
})

it('binds the inspected offer to each account and its complete permissions until activation', () => {
  const { p, offer } = fixture()
  const settings = { runtime: { backend_port: p.port }, hosts: { browser_frontend: 'localhost' } }
  const overview = {
    multiUserEnabled: true,
    hub: { name: p.guest, personalHost: false, interactiveCollabAllowed: true },
    users: [
      { role: 'owner', email: 'owner@example.com' },
      ...['friend', 'other'].map((n) => ({
        role: 'collaborator',
        email: n + '@example.com',
        permissions: {
          projects: ['site', 'other'],
          hosts: [p.guest],
          interactiveTerminals: n === 'other',
          yourSessions: 'hidden',
          yourSessionsByProject: { other: 'watch', site: 'hidden' },
        },
      })),
    ],
  }
  const review = (o = overview) => browserSettings(p, settings, o)
  const initial = review()
  const approval = guestReview(offer, initial.grants)
  expect(approval).toMatch(/^[a-f0-9]{64}$/)
  expect(approval).not.toBe(digest(offer))
  expect(() => guestReview(offer, initial.grants, digest(offer))).toThrow()
  expect(() => guestReview(offer + 'different', initial.grants, approval)).toThrow()
  const reordered = structuredClone(overview)
  reordered.users[1].permissions.projects.reverse()
  reordered.users[1].permissions.yourSessionsByProject = { site: 'hidden', other: 'watch' }
  reordered.users.reverse()
  expect(review(reordered)).toEqual(initial)
  guestReview(offer, review(reordered).grants, approval)
  for (const patch of [
    { projects: 'all' },
    { projects: ['site', 'another'] },
    { interactiveTerminals: true },
    { yourSessions: 'join' },
    { yourSessionsByProject: { other: 'watch', site: 'join' } },
    { managePreviews: true },
    { linkPeerHub: true },
  ]) {
    const changed = structuredClone(overview)
    Object.assign(changed.users[1].permissions, patch)
    const next = review(changed)
    expect(next.identity).toEqual(initial.identity)
    expect(next.grants).not.toBe(initial.grants)
    const second = guestReview(offer, next.grants)
    expect(second).not.toBe(approval)
    expect(() => guestReview(offer, next.grants, approval)).toThrow()
    guestReview(offer, next.grants, second)
  }
  const swapped = structuredClone(overview)
  swapped.users[1].permissions.interactiveTerminals = true
  swapped.users[2].permissions.interactiveTerminals = false
  expect(review(swapped).grants).not.toBe(initial.grants)
})

it('reports the effective project access when the collaborator can only watch', () => {
  const { p } = fixture()
  const permissions = {
    projects: [p.project],
    interactiveTerminals: false,
    yourSessions: 'hidden',
    yourSessionsByProject: { [p.project]: 'join' },
  }
  const users = [{ role: 'collaborator', email: 'friend@example.com', permissions }]
  const access = () => guestAccess(p, { users, machineGrants: [] })[0]
  expect(access()).toMatchObject({ launch: false, sessions: 'watch' })
  permissions.interactiveTerminals = true
  expect(access()).toMatchObject({ launch: true, sessions: 'join' })
  permissions.yourSessionsByProject = {}
  expect(access().sessions).toBe('hidden')
})

it('includes standing Work and timed Join in local review and rejects a stale approval after another inspection', async () => {
  const { p, offer } = fixture()
  const settings = { runtime: { backend_port: p.port }, hosts: { browser_frontend: 'localhost' } }
  const overview = {
    multiUserEnabled: true,
    hub: { name: p.guest, personalHost: false, interactiveCollabAllowed: true },
    users: [
      { role: 'owner', email: 'owner@example.com' },
      ...['friend', 'other'].map((n) => ({
        role: 'collaborator',
        email: n + '@example.com',
        permissions: {
          projects: 'all',
          hosts: [p.guest],
          interactiveTerminals: false,
          yourSessions: 'hidden',
        },
      })),
    ],
  }
  const work = {
    id: randomUUID(),
    host: p.guest,
    hostname: 'lima-' + p.guest,
    project: p.project,
    grantor: 'owner@example.com',
    email: 'friend@example.com',
    scope: 'work',
    grantedAt: Date.now(),
    expiresAt: null,
  }
  const timed = {
    ...work,
    id: randomUUID(),
    email: 'other@example.com',
    scope: 'join',
    expiresAt: Date.now() + 60_000,
  }
  let grants = []
  vi.stubGlobal('fetch', async (url) => {
    const path = new URL(url).pathname
    if (path === '/api/collab') return Response.json(overview)
    if (path === '/api/collab/machine-sharing')
      return Response.json({ grants, choices: [{ choiceId: randomUUID() }] })
    return new Response(null, { status: 404 })
  })
  onTestFinished(() => vi.unstubAllGlobals())
  const inspect = async () => browserSettings(p, settings, await guestOverview(p)).grants
  const initial = guestReview(offer, await inspect())
  grants = [work, timed]
  const access = guestAccess(p, await guestOverview(p))
  expect(access[0]).toMatchObject({
    launch: true,
    sessions: 'join',
    machine: [{ scope: 'work', project: 'site', expiresAt: null }],
  })
  expect(access[1]).toMatchObject({
    launch: false,
    sessions: 'join',
    machine: [{ scope: 'join', project: 'site', expiresAt: timed.expiresAt }],
  })
  expect(JSON.stringify(access)).not.toContain('@')
  const next = guestReview(offer, await inspect())
  const current = await inspect()
  expect(() => guestReview(offer, current, initial)).toThrow()
  guestReview(offer, current, next)
  grants = [timed, work, { ...work, id: randomUUID(), host: 'collab-unrelated' }]
  expect(await inspect()).toBe(current)
  for (const patch of [
    { scope: 'join' },
    { id: randomUUID() },
    { email: 'other@example.com' },
    { expiresAt: timed.expiresAt },
    { project: 'other' },
    { hostname: p.guest },
  ]) {
    grants = [{ ...work, ...patch }, timed]
    expect(await inspect()).not.toBe(current)
  }
  grants = [work]
  expect(await inspect()).not.toBe(current)
  grants = null
  await expect(inspect()).rejects.toThrow()
})

it('exits on guest rejection even with the parent waiting to send the sealed reply', async () => {
  const code = readFileSync(new URL('./setup-assist-route.mjs', import.meta.url), 'utf8')
  const child = spawn(process.execPath, [
    '--input-type=module',
    '-e',
    code + '\nawait guestRun().catch(()=>{process.exitCode=1})',
  ])
  onTestFinished(() => child.stdin.end())
  const exited = once(child, 'close')
  child.stdin.write('{"guest":"invalid"}\n')
  expect((await exited)[0]).toBe(1)
})

it('waits for a delayed issuer and reads its entire bounded reply', async () => {
  const stream = new PassThrough()
  const result = readIssuer(stream)
  await Promise.resolve()
  stream.write('example')
  await Promise.resolve()
  stream.end('-fixture\n')
  expect((await result).toString()).toBe('example-fixture')
  await expect(readIssuer([Buffer.alloc(3001)])).rejects.toThrow()
})
