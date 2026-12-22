import { lstatSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { type LoginCaller, LoginStore, labIdentity, loginPolicy } from './logins'
import { toolLoginsFile, writePrivate } from './secret-files'

let home: string, store: LoginStore
const owner = { role: 'owner', owner: true, machine: 'alpha' }
const agent = { role: 'agent', session: 'local-agent', machine: 'alpha', personalOwnerAgent: true }
const value = Buffer.from('fixture-private-value')
const name = 'example-records'
const privateFileName = `.deposit-${name}`
const tool = { tool: 'pi', name: 'opencode-go', file: name, envVar: 'OPENCODE_API_KEY' }
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'aico-deposit-'))
  store = new LoginStore({ HOME: home }, () => '2026-12-16T00:00:00Z', 'alpha')
})
afterEach(() => rmSync(home, { recursive: true, force: true }))

it('stores new values privately, records who saved them and does not give that agent access', () => {
  expect(store.deposit(name, value, 'API key', agent, 'Project records')).toBeUndefined()
  expect(store.show(name, owner)).toMatchObject({
    kind: 'API key',
    roles: [],
    machines: ['alpha'],
    localOnly: true,
    notes: 'Project records',
  })
  expect(store.audit(owner)).toContainEqual(
    expect.objectContaining({ actor: agent.session, action: 'deposit', name }),
  )
  expect(lstatSync(join(store.folder, privateFileName)).mode & 0o777).toBe(0o600)
  expect(readFileSync(store.path, 'utf8')).not.toContain(value.toString())
  expect(readdirSync(store.folder)).not.toContainEqual(expect.stringMatching(/^\.new-/))
  expect(store.value(name, owner)).toEqual(value)
  for (const use of [
    () => store.value(name, agent),
    () => store.toolValue(name, agent),
    () => store.allow(name, {}, agent),
    () => store.grant(name, 'role', agent.role, true, agent),
    () => store.set(name, 'other', {}, agent, true),
    () => store.deposit(name, Buffer.from('other'), 'password', owner),
  ])
    expect(use).toThrow()
  expect(store.value(name, owner)).toEqual(value)
  store.grant(name, 'role', agent.role, true, owner)
  expect(store.value(name, agent)).toEqual(value)
  expect(store.snapshot('beta', true).entries).toEqual([])
})

it('rejects unauthenticated, restricted, collaborator and remote callers', () => {
  const callers: LoginCaller[] = [
    { ...agent, session: '' },
    { ...agent, personalOwnerAgent: false },
    { ...agent, collaborator: true },
    { ...agent, machine: 'beta' },
    ...loginPolicy.restrictedRoles.map((role) => ({ ...agent, role })),
  ]
  for (const caller of callers) {
    expect(() => store.deposit(name, value, 'password', caller)).toThrow()
    expect(() => store.writeRecipient(name, join(home, 'recipient'), caller)).toThrow('local agent')
  }
  expect(store.list()).toEqual([])
  expect(store.audit(owner)).toEqual([])
})

it('keeps the public age operation inside the local deposit and project scope', () => {
  const dest = join(home, 'recipient')
  store.deposit(name, value, 'tool login', agent)
  store.setScope(name, owner, { projects: ['sample'] })
  expect(() => store.writeRecipient(name, dest, agent)).toThrow('local age identity')
  expect(() => store.writeRecipient(name, dest, { ...agent, project: 'sample' })).toThrow('derive')
  store.setScope(name, owner, { localOnly: false })
  expect(() => store.writeRecipient(name, dest, owner)).toThrow('local age identity')
  store.deposit('other', value, 'API key', agent)
  expect(() => store.writeRecipient('other', dest, owner)).toThrow('local age identity')
})

it('refuses reserved destinations, invalid kinds, oversized values and secrets in notes', () => {
  for (const reserved of [
    ...loginPolicy.localFiles,
    ...loginPolicy.depositReservedNames,
    ...loginPolicy.toolGrants,
    'index.json',
    'host-tool-pi-opencode-go',
    '_lab_sample--default',
    'service-app.sha256',
    '../other',
    'constructor',
    '__proto__',
    'index.json.123.tmp',
  ])
    expect(() => store.deposit(reserved, value, 'password', agent)).toThrow()
  for (const bad of [Buffer.alloc(0), Buffer.alloc(loginPolicy.maxValueBytes + 1)])
    expect(() => store.deposit(name, bad, 'password', agent)).toThrow()
  expect(() => store.deposit(name, value, 'backup key' as 'password', agent)).toThrow()
  expect(() => store.deposit(name, value, 'password', agent, value.toString())).toThrow(
    'Invalid login notes',
  )
  expect(store.list()).toEqual([])
})

it('protects lab aliases, unindexed files, dangling links, pending tool imports and tombstones', () => {
  const { name: lab, reference } = labIdentity('site', 'default')
  store.set(
    lab,
    JSON.stringify({
      schema_version: 1,
      reference,
      kind: 'synthetic',
      expires_at: null,
      values: { password: 'fixture' },
    }),
    {
      lab: {
        target: 'site',
        actor: 'default',
        kind: 'synthetic',
        expires_at: null,
        fields: ['password'],
      },
    },
    owner,
  )
  store.set('retired', 'original', {}, owner)
  store.remove('retired', owner, true)
  writePrivate(join(store.folder, 'unindexed'), 'original')
  symlinkSync(join(home, 'missing'), join(store.folder, 'link'))
  writePrivate(toolLoginsFile(store.env), JSON.stringify([tool]))
  for (const conflict of [name, 'site', 'retired', 'unindexed', 'link'])
    expect(() => store.deposit(conflict, value, 'tool login', agent)).toThrow()
  expect(readFileSync(join(store.folder, 'unindexed'), 'utf8')).toBe('original')
  expect(lstatSync(join(store.folder, 'link')).isSymbolicLink()).toBe(true)
  expect(store.list().map((entry) => entry.name)).toEqual([lab])
})

it('never promotes a deposited value to a tool login through legacy or current tool sync', () => {
  store.deposit(name, value, 'tool login', agent)
  expect(() => store.syncTools([tool])).toThrow()
  writePrivate(toolLoginsFile(store.env), JSON.stringify([tool]))
  expect(() => store.discover()).toThrow()
  expect(store.show(name, owner).tool).toBeUndefined()
  expect(store.value(name, owner)).toEqual(value)
})

it('rolls back the private row when another writer takes the destination during creation', () => {
  const file = join(store.folder, privateFileName)
  const racing = new LoginStore(
    store.env,
    () => {
      writePrivate(file, 'independent')
      return '2026-12-16T00:00:00Z'
    },
    'alpha',
  )
  expect(() => racing.deposit(name, value, 'API key', agent)).toThrow('never replaced')
  expect(readFileSync(file, 'utf8')).toBe('independent')
  expect(store.list()).toEqual([])
  expect(store.audit(owner)).toEqual([])
  expect(readdirSync(store.folder)).not.toContainEqual(expect.stringMatching(/^\.new-/))
})

it.each(['missing', 'stale'])('keeps deposits private with a %s index', (state) => {
  const original = readFileSync(store.path)
  store.deposit(name, value, 'API key', agent)
  store.set(name, 'rotated', {}, owner, true)
  expect(store.value(name, owner).toString()).toBe('rotated')
  const current = readFileSync(store.path)
  if (state === 'missing') rmSync(store.path)
  else writePrivate(store.path, original)

  const rebuilt = new LoginStore(store.env, store.now, 'alpha')
  rebuilt.discover()
  expect(rebuilt.list()).toEqual([])
  expect(() => rebuilt.value(name, agent)).toThrow()
  expect(() => rebuilt.deposit(name, value, 'API key', agent)).toThrow()
  expect(() => rebuilt.set(name, 'different', {}, owner)).toThrow()
  expect(() => rebuilt.syncTools([tool])).toThrow()
  const peer = new LoginStore({ HOME: join(home, 'peer') }, store.now, 'beta')
  peer.set(name, 'other', {}, owner)
  rebuilt.mergeSnapshot(peer.snapshot('alpha', true))
  expect(rebuilt.list()).toEqual([])
  expect(rebuilt.snapshot('beta', true).entries).toEqual([])
  expect(rebuilt.snapshot('beta', false).entries).toEqual([])
  expect(readdirSync(store.folder)).not.toContain(name)

  writePrivate(store.path, current)
  expect(rebuilt.value(name, owner).toString()).toBe('rotated')
  rebuilt.remove(name, owner, true)
  expect(readdirSync(store.folder)).not.toContain(privateFileName)
})

it('uses logical names for explicitly shared deposits and retains a private path on peer updates', () => {
  store.deposit(name, value, 'API key', agent)
  store.setScope(name, owner, { localOnly: false })
  const peer = new LoginStore({ HOME: join(home, 'peer') }, store.now, 'beta')
  const snapshot = store.snapshot('beta', true)
  expect(snapshot.entries[0]?.entry.file).toBe(name)
  peer.mergeSnapshot(snapshot)
  expect(peer.value(name, owner)).toEqual(value)
  peer.set(name, 'changed', {}, owner, true)
  store.mergeSnapshot(peer.snapshot('alpha', true))
  expect(store.value(name, owner).toString()).toBe('changed')
  expect(readdirSync(store.folder)).not.toContain(name)
  expect(store.show(name, owner).file).toBe(privateFileName)
})

it('keeps private deposits independent of same-name logins and deletions on full peers', () => {
  const peer = new LoginStore({ HOME: join(home, 'peer') }, () => '2026-12-17T00:00:00Z', 'beta')
  store.deposit(name, value, 'password', agent)
  for (const full of [false, true]) {
    const snap = store.snapshot('beta', full)
    expect(JSON.stringify(snap)).not.toContain(name)
    expect(snap.revocations).toEqual({})
  }
  peer.set(name, 'peer-original', {}, owner)
  store.mergeSnapshot(peer.snapshot('alpha', true))
  expect(store.value(name, owner)).toEqual(value)
  peer.remove(name, owner, true)
  store.mergeSnapshot(peer.snapshot('alpha', true))
  expect(store.value(name, owner)).toEqual(value)
  store.remove(name, owner, true)
  expect(store.snapshot('beta', true).tombstones).toEqual({})
  expect(store.snapshot('beta', false).revocations).toEqual({})
  expect(() => store.deposit(name, value, 'password', agent)).toThrow()
})
