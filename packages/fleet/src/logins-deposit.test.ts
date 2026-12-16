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
  expect(lstatSync(join(store.folder, name)).mode & 0o777).toBe(0o600)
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
  for (const caller of callers)
    expect(() => store.deposit(name, value, 'password', caller)).toThrow()
  expect(store.list()).toEqual([])
  expect(store.audit(owner)).toEqual([])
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
  const file = join(store.folder, name)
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
