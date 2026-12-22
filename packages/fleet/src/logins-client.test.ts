import { spawnSync } from 'node:child_process'
import {
  existsSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { LoginStore, loginMachine } from './logins'
import { runLogins } from './logins-cli'
import { LoginClient, loginPeerRpc, loginRpc } from './logins-client'
import { pushLoginGrants } from './logins-delivery'
import { writePrivate } from './secret-files'
import { setToolGrant } from './secrets'
import { fleetFile } from './settings'

const mocks = vi.hoisted(() => ({ exec: vi.fn() }))
vi.mock('./logins-wire', () => ({ requestLoginWire: mocks.exec }))
vi.mock('./trust', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./trust')>()),
  readPins: (path: string) => [
    { name: loginMachine(), role: path === '/full-pins' ? 'full' : 'worker' },
    { name: 'full-peer', role: 'full' },
    { name: 'worker-peer', role: 'worker' },
    { name: 'collab-worker', role: 'worker' },
    { name: 'collab-peer', role: 'collaborator' },
  ],
}))
const dirs: string[] = []
const owner = { owner: true, role: 'owner', machine: loginMachine() }
function environment(worker = true) {
  const home = mkdtempSync(join(tmpdir(), 'aico-login-peer-'))
  dirs.push(home)
  const env = { HOME: home }
  if (worker)
    writePrivate(
      fleetFile(env),
      JSON.stringify({
        machine: loginMachine(),
        stateDir: '/state',
        allowlist: '/pins',
        mode: 'worker',
        listen: { address: '127.0.0.1', port: 11001 },
        peers: [{ name: 'full-peer', endpoint: { address: '127.0.0.1', port: 11002 } }],
        controlSocket: '/control',
        syncSocket: '/sync',
        peerRoot: `/run/user/${process.getuid?.()}/aico/fleet`,
        retryMinMs: 10,
        retryMaxMs: 20,
        deadMs: 50,
        statusMs: 50,
        statusUrl: 'http://127.0.0.1/status',
      }),
    )
  return env
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  vi.clearAllMocks()
})
it('uses granted read copies when disconnected and refuses every local write', async () => {
  mocks.exec.mockRejectedValue(new Error('fixture-disconnected'))
  const env = environment(),
    client = new LoginClient(env)
  client.local.set('saved', 'fixture-private-value', {}, owner)
  expect((await client.list(owner)).map((e) => e.name)).toEqual(['saved'])
  expect(client.offline).toBe(true)
  expect((await client.value('saved', owner)).toString()).toBe('fixture-private-value')
  await expect(client.set('new', 'fixture-private-value', {}, owner)).rejects.toThrow('read-only')
  await expect(
    client.assign('hunt-one', ['example-local'], { ...owner, owner: false, role: 'coordinator' }),
  ).rejects.toThrow('read-only')
  expect(client.local.list().map((e) => e.name)).toEqual(['saved'])
})
it('sends worker writes to a full peer only through encrypted protocol data and keeps role checks there', async () => {
  const env = environment(),
    fullEnv = environment(false)
  mocks.exec.mockImplementation(async (_socket: string, input: string) => loginRpc(input, fullEnv))
  const client = new LoginClient(env)
  await client.set('saved', 'fixture-private-value', {}, owner)
  expect(client.local.list()).toEqual([])
  expect(new LoginStore(fullEnv).show('saved', owner).name).toBe('saved')
  const [socket, input] = mocks.exec.mock.calls[0] as [string, string]
  expect(socket).not.toContain('fixture-private-value')
  expect(JSON.parse(input).caller).toEqual(owner)
  await expect(
    client.value('saved', { role: 'hunting', session: 'hunt-one', machine: loginMachine() }),
  ).rejects.toThrow('unavailable')
})
it('replicates a reveal record and last-used metadata to other full peers', async () => {
  const env = environment()
  const config = JSON.parse((await import('node:fs')).readFileSync(fleetFile(env), 'utf8'))
  config.allowlist = '/full-pins'
  writePrivate(fleetFile(env), JSON.stringify(config))
  new LoginStore(env).set('saved', 'fixture-private-value', {}, owner)
  mocks.exec.mockResolvedValue(JSON.stringify({ ok: true }))
  const client = new LoginClient(env)
  expect((await client.value('saved', owner, 'reveal')).toString()).toBe('fixture-private-value')
  expect(mocks.exec).toHaveBeenCalled()
  const snapshot = JSON.parse(mocks.exec.mock.calls[0][1]).snapshot
  expect(snapshot.audit.some((event: { action: string }) => event.action === 'reveal')).toBe(true)
  expect(snapshot.entries[0].entry.lastUsed).not.toBeNull()
})
it('does not push snapshots for machine reads', async () => {
  const env = environment()
  const config = JSON.parse((await import('node:fs')).readFileSync(fleetFile(env), 'utf8'))
  config.allowlist = '/full-pins'
  writePrivate(fleetFile(env), JSON.stringify(config))
  new LoginStore(env).set('saved', 'fixture-private-value', {}, owner)
  mocks.exec.mockResolvedValue(JSON.stringify({ ok: true }))
  const client = new LoginClient(env)
  for (let i = 0; i < 5; i++) await client.value('saved', owner, 'VM operation')
  await client.value('saved', owner)
  expect(mocks.exec).not.toHaveBeenCalled()
})
it('names the offline machines a change is waiting for, and only those', async () => {
  const env = environment()
  const config = JSON.parse((await import('node:fs')).readFileSync(fleetFile(env), 'utf8'))
  config.allowlist = '/full-pins'
  config.peers.push({ name: 'worker-peer', endpoint: { address: '127.0.0.1', port: 11003 } })
  writePrivate(fleetFile(env), JSON.stringify(config))
  let online = new Set<string>()
  mocks.exec.mockImplementation(async (socket: string) => {
    if ([...online].some((name) => socket.includes(`/${name}/`)))
      return JSON.stringify({ ok: true })
    throw new Error('fixture-offline')
  })
  const client = new LoginClient(env)
  // The worker never holds this login, so only the full peer waits for it.
  await client.set('saved', 'fixture-private-value', {}, owner)
  expect(client.warning).toBe("full-peer is offline and gets this change when it's back")
  await client.grant('saved', 'machine', 'worker-peer', true, owner)
  expect(client.warning).toBe(
    "full-peer and worker-peer are offline and get this change when they're back",
  )
  online = new Set(['full-peer'])
  await client.set('other', 'fixture-private-value', {}, owner)
  expect(client.warning).toBe('')
  await client.edit('saved', { notes: 'n' }, owner)
  expect(client.warning).toBe("worker-peer is offline and gets this change when it's back")
})

it('restricts a hosted collaborator worker to machine-granted project tools without owner RPC, activity or assignments', async () => {
  const env = environment()
  const config = JSON.parse((await import('node:fs')).readFileSync(fleetFile(env), 'utf8'))
  config.allowlist = '/full-pins'
  const machine = 'collab-worker'
  config.peers = [{ name: machine, endpoint: { address: '127.0.0.1', port: 11004 } }]
  writePrivate(fleetFile(env), JSON.stringify(config))
  const usersFile = join(env.HOME, '.config', 'aico', 'users.json')
  const email = 'guest@example.org'
  const permissions = { hosts: [machine], projects: ['shared'] }
  const directory = {
    users: [{ email, role: 'collaborator', permissions }],
    dedicatedHosts: { [machine]: email },
  }
  const store = new LoginStore(env)
  for (const name of [
    'private',
    'shared-key',
    'other-key',
    'local-key',
    'password',
    'unassigned',
  ]) {
    store.set(
      name,
      'fixture',
      {
        kind: name === 'password' ? 'password' : 'API key',
        machines: name === 'unassigned' ? [] : [machine],
      },
      owner,
    )
    if (name !== 'private')
      store.setScope(name, owner, {
        projects: [name === 'other-key' ? 'other' : 'shared'],
        localOnly: name === 'local-key',
      })
  }
  store.assign('owner-session', ['owner-target'], owner)
  mocks.exec.mockResolvedValue(JSON.stringify({ ok: true }))
  for (const users of [
    undefined,
    directory.users,
    { ...directory, dedicatedHosts: {} },
    {
      ...directory,
      users: [{ email, role: 'collaborator', permissions: { projects: ['shared'], hosts: [] } }],
    },
  ]) {
    if (users) writePrivate(usersFile, JSON.stringify(users))
    expect(await pushLoginGrants(config, machine, env)).toEqual([])
  }
  writePrivate(usersFile, JSON.stringify(directory))
  expect(await pushLoginGrants(config, machine, env)).toEqual(['shared-key'])
  const snapshot = JSON.parse(mocks.exec.mock.calls.at(-1)?.[1]).snapshot
  expect(snapshot).toMatchObject({ full: false, assignments: {}, audit: [], tombstones: {} })
  expect(snapshot.entries).toHaveLength(1)
  expect(JSON.stringify(snapshot)).not.toContain('owner-session')
  const workerEnv = environment(false)
  const receive = async (copy: unknown) =>
    JSON.parse(
      await loginPeerRpc(
        JSON.stringify({ operation: 'sync', snapshot: copy }),
        'full-peer',
        'full',
        workerEnv,
        { ...config, machine },
        false,
      ),
    )
  expect((await receive(store.snapshot(machine, false))).ok).toBe(false)
  expect((await receive(snapshot)).ok).toBe(true)
  const worker = new LoginStore(workerEnv)
  expect(worker.list().map((entry) => entry.name)).toEqual(['shared-key'])
  for (const operation of ['catalog', 'value', 'allow', 'assign']) {
    const response = JSON.parse(
      await loginPeerRpc(
        JSON.stringify({ operation, caller: owner, args: ['private'] }),
        machine,
        'worker',
        env,
        config,
        true,
      ),
    )
    expect(response).toMatchObject({
      ok: false,
      error: 'Collaborator peers cannot access hub logins',
    })
  }
  const client = new LoginClient(env)
  await client.grant('private', 'machine', machine, true, owner)
  expect(client.warning).toContain('not sent to collab-worker')
  permissions.projects = []
  writePrivate(usersFile, JSON.stringify(directory))
  expect(await pushLoginGrants(config, machine, env)).toEqual([])
  expect((await receive(JSON.parse(mocks.exec.mock.calls.at(-1)?.[1]).snapshot)).ok).toBe(true)
  expect(worker.list()).toEqual([])
})

it('does not grant the whole tool subscription when the worker only has a shared project', async () => {
  const env = environment()
  const config = JSON.parse((await import('node:fs')).readFileSync(fleetFile(env), 'utf8'))
  const machine = 'collab-worker'
  config.allowlist = '/full-pins'
  config.peers = [{ name: machine, endpoint: { address: '127.0.0.1', port: 11004 } }]
  const store = new LoginStore(env)
  const tool = { tool: 'pi', name: 'opencode-go', file: 'project-tool', envVar: 'OPENCODE_API_KEY' }
  store.set(tool.file, 'fixture', { kind: 'tool login', tool }, owner)
  const email = 'guest@example.org'
  writePrivate(
    join(env.HOME, '.config', 'aico', 'users.json'),
    JSON.stringify({
      dedicatedHosts: { [machine]: email },
      users: [
        { email, role: 'collaborator', permissions: { hosts: [machine], projects: ['shared'] } },
      ],
    }),
  )
  expect(() => setToolGrant(config, machine, tool.tool, true, env)).toThrow('shared project')
  expect(store.show(tool.file, owner).machines).not.toContain(machine)
  store.setScope(tool.file, owner, { projects: ['shared'] })
  setToolGrant(config, machine, tool.tool, true, env)
  mocks.exec.mockResolvedValue(JSON.stringify({ ok: true }))
  expect(await pushLoginGrants(config, machine, env, tool.tool)).toEqual([tool.file])
  setToolGrant(config, machine, tool.tool, false, env)
  expect(await pushLoginGrants(config, machine, env)).toEqual([])
})

it('refuses loginPeerRpc from collaborator peers and never broadcasts login snapshots to them', async () => {
  const env = environment()
  const config = JSON.parse((await import('node:fs')).readFileSync(fleetFile(env), 'utf8'))
  config.allowlist = '/full-pins'
  config.peers.push({
    name: 'collab-peer',
    endpoint: { address: '127.0.0.1', port: 11004 },
    wan: true,
    peerHub: true,
  })
  writePrivate(fleetFile(env), JSON.stringify(config))
  mocks.exec.mockImplementation(async (socket: string) => {
    if (socket.includes('/collab-peer/')) throw new Error('must never push to collaborator')
    return JSON.stringify({ ok: true })
  })
  const client = new LoginClient(env)
  await client.set('owner-key', 'fixture-private-value', {}, owner)
  expect(client.warning).toBe('')
  expect(mocks.exec.mock.calls.every(([sock]) => !String(sock).includes('/collab-peer/'))).toBe(
    true,
  )

  const deniedRead = JSON.parse(
    await loginPeerRpc(
      JSON.stringify({
        operation: 'list',
        args: [],
        caller: { role: 'agent', machine: 'collab-peer' },
      }),
      'collab-peer',
      'collaborator',
      env,
      config,
      true,
    ),
  ) as { ok: boolean; error?: string }
  expect(deniedRead.ok).toBe(false)
  expect(deniedRead.error).toContain('Collaborator peers')

  const deniedSync = JSON.parse(
    await loginPeerRpc(
      JSON.stringify({
        operation: 'sync',
        snapshot: {
          source: 'collab-peer',
          full: true,
          entries: [],
          tombstones: {},
          assignments: {},
          audit: [],
        },
      }),
      'collab-peer',
      'collaborator',
      env,
      config,
      true,
    ),
  ) as { ok: boolean; error?: string }
  expect(deniedSync.ok).toBe(false)
  expect(deniedSync.error).toContain('Collaborator peers')
})

it('lets the owner’s local agent save a login without a read grant or Fleet transfer', async () => {
  const env = environment(false)
  const caller = {
    role: 'agent',
    machine: loginMachine(),
    session: 'local',
    personalOwnerAgent: true,
  }
  const value = 'fixture-for-one-time-delivery'
  const input = vi.fn(async () => value)
  const log: string[] = []
  const write = (s: string) => {
    log.push(s)
  }
  const execute = vi.fn(async () => 0)
  const io = {
    caller,
    localSession: () => true,
    out: write,
    err: write,
    input,
    execute,
    outputSafe: () => true,
  }
  expect(await runLogins(['add', 'records'], env, io)).toBe(0)
  expect(JSON.parse(log[0])).toEqual({
    name: 'records',
    kind: 'API key',
    saved: true,
    localOnly: true,
  })
  expect(await runLogins(['add', 'records', '--kind', 'password'], env, io)).toBe(1)
  expect(await runLogins(['get', 'records'], env, io)).toBe(1)
  expect(await runLogins(['run', '--with', 'records=TOKEN', '--', 'command'], env, io)).toBe(1)
  expect(execute).not.toHaveBeenCalled()
  expect(new LoginStore(env).value('records', owner).toString()).toBe(value)
  expect(log.join('')).not.toContain(value)
  expect(mocks.exec).not.toHaveBeenCalled()
})

it('saves a fresh public age recipient locally without revealing either key or changing access', async () => {
  const env = environment(false)
  const caller = {
    role: 'agent',
    machine: loginMachine(),
    session: 'local',
    personalOwnerAgent: true,
  }
  const path = join(env.HOME, 'recipient.txt')
  const logs: string[] = []
  const write = (message: string) => {
    logs.push(message)
  }
  const io = { caller, localSession: () => true, out: write, err: write }
  const args = ['recipient', 'recovery', '--to', path]
  const identity = spawnSync('/usr/bin/age-keygen', [], { stdio: ['ignore', 'pipe', 'ignore'] })
  expect(identity.status).toBe(0)
  const store = new LoginStore(env)
  store.deposit('recovery', Buffer.from(identity.stdout.toString().trim()), 'tool login', caller)
  const expected = identity.stdout.toString().match(/public key: (age1[a-z0-9]+)/)?.[1]
  const secret = identity.stdout
    .toString()
    .split('\n')
    .find((s) => s.startsWith('AGE-SECRET-KEY-'))
  if (!expected || !secret) throw new Error('Missing synthetic age fixture')
  expect(await runLogins(args, env, { ...io, localSession: () => false })).toBe(1)
  expect(await runLogins(['recipient', 'recovery', '--to', 'relative'], env, io)).toBe(1)
  expect(await runLogins([...args, '--to', path], env, io)).toBe(1)
  expect(await runLogins([...args, '--', 'another-program'], env, io)).toBe(1)
  const worker = environment()
  new LoginStore(worker).deposit('recovery', identity.stdout, 'tool login', caller)
  expect(await runLogins(args, worker, io)).toBe(1)
  expect(existsSync(path)).toBe(false)
  expect(await runLogins(args, env, io)).toBe(0)
  expect(readFileSync(path, 'utf8') === expected + '\n').toBe(true)
  expect(lstatSync(path).mode & 0o777).toBe(0o600)
  expect(await runLogins(args, env, io)).toBe(1)
  expect(() => store.value('recovery', caller)).toThrow()
  expect(store.show('recovery', owner)).toMatchObject({ roles: [], localOnly: true })
  expect(store.audit(owner).filter((e) => e.action === 'age recipient')).toEqual([
    expect.objectContaining({ name: 'recovery', actor: caller.session }),
  ])
  expect(store.snapshot('beta', true).entries).toEqual([])
  const surfaced = logs.join('') + readFileSync(store.path, 'utf8')
  expect(surfaced.includes(secret) || surfaced.includes(expected)).toBe(false)
  expect(mocks.exec).not.toHaveBeenCalled()
})

it('rejects invalid age identities, exports through links and attempts to replace an existing file', async () => {
  const env = environment(false)
  const store = new LoginStore(env)
  const log: string[] = []
  const write = (s: string) => {
    log.push(s)
  }
  const out = join(env.HOME, 'receiver')
  const path = join(env.HOME, 'receiver.link')
  const value = 'fixture-private-value'
  store.deposit('recovery', Buffer.from(value), 'tool login', owner)
  expect(
    await runLogins(['recipient', 'recovery', '--to', out], env, {
      caller: owner,
      out: write,
      err: write,
    }),
  ).toBe(1)
  expect(log.join('')).not.toContain(value)
  expect(existsSync(out)).toBe(false)
  symlinkSync(out, path)
  expect(() => store.writeRecipient('recovery', path, owner)).toThrow('symlinks')
  expect(existsSync(out)).toBe(false)
  writeFileSync(out, 'original')
  expect(() => store.writeRecipient('recovery', out, owner)).toThrow('new file')
  expect(readFileSync(out, 'utf8')).toBe('original')
  expect(store.audit(owner).some((e) => e.action === 'age recipient')).toBe(false)
})

it('refuses agent writes from workers, unresolved or restricted sessions and unsafe options before accepting input', async () => {
  const env = environment(false)
  const caller = {
    role: 'agent',
    machine: loginMachine(),
    session: 'local',
    personalOwnerAgent: true,
  }
  const input = vi.fn(async () => 'unused')
  const io = { caller, localSession: () => true, input, out: vi.fn(), err: vi.fn() }
  const args = ['add', 'records']
  expect(await runLogins(args, environment(true), io)).toBe(1)
  expect(await runLogins(args, env, { ...io, localSession: () => false })).toBe(1)
  for (const changes of [
    { role: 'hunting' },
    { collaborator: true },
    { session: '' },
    { personalOwnerAgent: false },
  ])
    expect(await runLogins(args, env, { ...io, caller: { ...caller, ...changes } })).toBe(1)
  for (const opts of [
    ['secret-argument'],
    ['--role', 'agent'],
    ['--kind', 'backup key'],
    ['--replace'],
  ])
    expect(await runLogins([...args, ...opts], env, io)).toBe(1)
  expect(io.err.mock.calls.flat().join('')).not.toContain('secret-argument')
  expect(input).not.toHaveBeenCalled()
  expect(mocks.exec).not.toHaveBeenCalled()
})

it('keeps a deposited login local even when another full hub claims the owner role', async () => {
  const env = environment()
  const config = JSON.parse((await import('node:fs')).readFileSync(fleetFile(env), 'utf8'))
  config.allowlist = '/full-pins'
  writePrivate(fleetFile(env), JSON.stringify(config))
  const store = new LoginStore(env)
  store.deposit('records', Buffer.from('fixture-only'), 'API key', owner)
  for (const role of ['worker', 'full'] as const) {
    for (const [operation, args] of [
      ['value', ['records']],
      ['grant', ['records', 'role', 'agent', true]],
    ] as const) {
      const response = await loginPeerRpc(
        JSON.stringify({ operation, args, caller: owner }),
        role + '-peer',
        role,
        env,
        config,
        true,
      )
      expect(JSON.parse(response).ok).toBe(false)
    }
  }
  expect(store.show('records', owner).roles).toEqual([])
})

it('checks Tether’s actual session audience and work role when the caller environment lacks them', async () => {
  const { HOME: home } = environment(false)
  const env = { HOME: home, PATH: home }
  writeFileSync(join(home, 'tether'), '#!/bin/sh\nprintf "%s" "$TEST_SESSION"\n', { mode: 0o700 })
  const caller = {
    role: 'agent',
    machine: loginMachine(),
    session: 'local',
    personalOwnerAgent: true,
  }
  const input = vi.fn(async () => 'synthetic-new-value')
  const active = { id: 'local', host: null, status: 'running', visibility: 'owner', workRole: null }
  const run = (data: unknown) =>
    runLogins(
      ['add', 'records'],
      { ...env, TEST_SESSION: JSON.stringify(data) },
      { caller, input, out: vi.fn(), err: vi.fn() },
    )
  for (const override of [
    { visibility: 'shared' },
    { visibility: 'collaborator' },
    { visibility: undefined },
    { workRole: undefined },
    { workRole: 'hunting' },
    { workRole: 'verification' },
    { host: 'remote' },
    { status: 'ended' },
    { id: 'other' },
  ])
    expect(await run({ ...active, ...override })).toBe(1)
  expect(input).not.toHaveBeenCalled()
  expect(await run(active)).toBe(0)
})
