import { generateKeyPairSync, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { lstatSync, mkdtempSync, rmSync } from 'node:fs'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { expect, it, onTestFinished } from 'vitest'
import { listen, makeOffer, readIssuer } from './setup-assist-offer.mjs'
import {
  browserSettings,
  claim,
  digest,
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
  const updated = browserSettings(p, settings, overview)
  expect(updated).toEqual({
    ...settings,
    hosts: { browser_frontend: p.host, other: 'kept' },
    access: { team_domain: p.team, audiences: { [p.host]: p.audience } },
  })
  expect(overview).toEqual(before)
  expect(browserSettings(p, updated, overview)).toBe(updated)
  expect(() => browserSettings({ ...p, audience: 'b'.repeat(64) }, updated, overview)).toThrow()
  expect(() => browserSettings({ ...p, collaborators: [] }, settings, overview)).toThrow()
  permissions.hosts.push('workstation')
  expect(() => browserSettings(p, settings, overview)).toThrow()
  expect(unit).toContain('LoadCredentialEncrypted=')
  expect(unit).toContain('--token-file %d/')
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
