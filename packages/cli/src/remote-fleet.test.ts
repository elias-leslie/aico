import { spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import {
  HOST_CREATE_TIMEOUT_MS,
  type HostInfo,
  type SessionDescriptor,
  TetherClient,
} from '@aico/tether-client'
import { controlSocketPath, FLEET_BIN } from '@aico/tether-client/term'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fleetExec, fleetList, fleetReboot, fleetShell } from './remote-fleet'

// Never open a real peer, create a user session or run a privileged command.
vi.mock('node:child_process', async (load) => ({
  ...(await load<typeof import('node:child_process')>()),
  spawn: vi.fn(),
}))
vi.mock('node:fs', async (load) => {
  const actual = await load<typeof import('node:fs')>()
  return {
    ...actual,
    lstatSync: (path: string) =>
      path === controlSocketPath('test-peer') || path === controlSocketPath('collab-test')
        ? { uid: process.getuid?.(), mode: 0o600, isSocket: () => true }
        : actual.lstatSync(path),
  }
})
const terminal = vi.hoisted(() => vi.fn())
vi.mock('@aico/tether-client/term', async (load) => ({
  ...(await load<typeof import('@aico/tether-client/term')>()),
  ControlTerminal: class {
    constructor(argv: string[]) {
      terminal(argv)
    }
    onData() {}
    onExit(done: () => void) {
      setImmediate(done)
    }
    kill() {}
  },
}))

const host = 'test-peer'
const control = controlSocketPath(host)
const machineFingerprint = '1'.repeat(64)
const guest: HostInfo = {
  name: host,
  ssh: host,
  hostname: host,
  machineFingerprint: '2'.repeat(64),
  control,
  state: 'connected',
  canWake: true,
  canSleep: true,
  sessions: 0,
  since: null,
  listedAt: null,
  error: null,
  wake: null,
}
const roster = (patch: Partial<HostInfo> & { peerHub?: boolean } = {}) => ({
  machineFingerprint,
  items: [
    {
      ...guest,
      get listedAt() {
        return Date.now()
      },
      ...patch,
    },
  ],
})
const boot = '11111111-2222-3333-4444-555555555555'
const managed = {
  name: 'collab-test',
  hostname: 'lima-collab-test.local',
  peerHub: true,
  control: controlSocketPath('collab-test'),
  canWake: false,
  canSleep: false,
}
const session = {
  id: '1234abcd',
  generation: 'a',
  host,
  tool: 'shell',
  origin: 'cli',
  available: true,
  status: 'running',
  projectId: 'fixture',
} as SessionDescriptor

function reply(code: number, output = '') {
  vi.mocked(spawn).mockImplementationOnce(() => {
    const child = Object.assign(new EventEmitter(), { stdout: new PassThrough() })
    queueMicrotask(() => {
      child.stdout.end(output)
      child.emit('close', code)
    })
    return child as unknown as ReturnType<typeof spawn>
  })
}

beforeEach(() => {
  const api = TetherClient.prototype
  vi.spyOn(api, 'request').mockRejectedValue(new Error('Unexpected request'))
  vi.spyOn(api, 'hostRoster').mockResolvedValue(roster())
  vi.spyOn(api, 'listSessions').mockResolvedValue([])
  vi.spyOn(api, 'stream').mockImplementation(async (_, _headers, emit, signal) => {
    emit({ type: 'hello', bootId: 'hub-1', seq: 0, data: {} })
    await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }))
  })
  vi.spyOn(console, 'error').mockImplementation(() => {})
})
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.mocked(spawn).mockReset()
  terminal.mockReset()
})

describe('Fleet command routes', () => {
  it('requests local machine fingerprints through the public Tether client without printing them', async () => {
    vi.mocked(TetherClient.prototype.hostRoster).mockRestore()
    vi.mocked(TetherClient.prototype.request).mockResolvedValueOnce({
      status: 200,
      body: roster(managed),
    })
    const list = await fleetList()
    expect(TetherClient.prototype.request).toHaveBeenCalledWith(
      'GET',
      '/v1/hosts?machineFingerprints=1',
      undefined,
      undefined,
    )
    expect(list).toMatchObject([{ host: managed.name, reboot: true, wake: false }])
    expect(list[0]).not.toHaveProperty('machineFingerprint')
  })
  it('distinguishes connected, busy, powered off and unverified without launching anything', async () => {
    for (const [patch, exec, reboot] of [
      [{}, true, true],
      [{ sessions: 1 }, true, false],
      [{ state: 'powered_off' }, false, false],
      [{ state: 'identity_changed' }, false, false],
      [{ machineFingerprint }, false, false],
      [{ control: '/tmp/unverified' }, false, false],
    ] as const) {
      vi.mocked(TetherClient.prototype.hostRoster).mockResolvedValueOnce(roster(patch))
      expect(await fleetList()).toMatchObject([{ host, exec, reboot }])
    }
    expect(spawn).not.toHaveBeenCalled()
  })

  it('carries literal arguments over the exact Fleet socket and returns the remote exit', async () => {
    const argv = ['printf', '%s', '--help', '$(whoami) | echo', '']
    reply(17)
    expect(await fleetExec(host, argv)).toBe(17)
    expect(spawn).toHaveBeenCalledWith(FLEET_BIN, ['fleet', 'exec', control, '--', ...argv], {
      stdio: 'inherit',
    })
  })
  it('refuses unknown hosts and never replays an ambiguous command', async () => {
    await expect(fleetExec('local', ['pwd'])).rejects.toThrow('No verified Fleet')
    reply(255)
    expect(await fleetExec(host, ['pwd'])).toBe(255)
    expect(spawn).toHaveBeenCalledTimes(1)
  })
})

describe('Fleet reboot', () => {
  it.each(['collab-test', 'lima-collab-test.local'])(
    'verifies a managed collaboration VM %s over its own pinned path with no power alias',
    async (hostname) => {
      vi.mocked(TetherClient.prototype.hostRoster).mockResolvedValue(
        roster({ ...managed, hostname }),
      )
      reply(0, boot)
      reply(0)
      reply(0, boot.replace('111', '333'))
      expect(await fleetReboot(managed.name)).toBe(0)
      const calls = vi.mocked(spawn).mock.calls.map(([, args]) => args)
      expect(calls).toHaveLength(3)
      for (const args of calls)
        expect(args?.slice(0, 4)).toEqual(['fleet', 'exec', managed.control, '--'])
      expect(calls[1]?.slice(4)).toEqual([
        'sudo',
        '-n',
        '/usr/bin/systemctl',
        '--no-ask-password',
        'reboot',
      ])
    },
  )
  it.each([
    { hostname: 'other' },
    { hostname: 'lima-collab-test2.local' },
    { hostname: null },
    { machineFingerprint: undefined },
    { machineFingerprint },
    { sessions: 1 },
    { peerHub: false },
  ])('refuses unverified or busy managed collaboration guests %j', async (patch) => {
    vi.mocked(TetherClient.prototype.hostRoster).mockResolvedValue(roster({ ...managed, ...patch }))
    await expect(fleetReboot(managed.name)).rejects.toThrow()
    expect(spawn).not.toHaveBeenCalled()
  })
  it('stops when a previous manager grant no longer permits the boot check', async () => {
    vi.mocked(TetherClient.prototype.hostRoster).mockResolvedValue(roster(managed))
    reply(255)
    await expect(fleetReboot(managed.name)).rejects.toThrow('not requested')
    expect(spawn).toHaveBeenCalledTimes(1)
  })
  it('rechecks the fingerprint before submitting a guest reboot', async () => {
    vi.mocked(TetherClient.prototype.hostRoster)
      .mockResolvedValueOnce(roster(managed))
      .mockResolvedValueOnce(roster({ ...managed, machineFingerprint: '3'.repeat(64) }))
    reply(0, boot)
    await expect(fleetReboot(managed.name)).rejects.toThrow('No verified Fleet')
    expect(spawn).toHaveBeenCalledTimes(1)
  })
  it.each([{ peerHub: true }, { sessions: 1 }, { canSleep: false }])(
    'skips hubs and ineligible guests %j',
    async (patch) => {
      vi.mocked(TetherClient.prototype.hostRoster).mockResolvedValue(roster(patch))
      await expect(fleetReboot(host)).rejects.toThrow('idle')
      expect(spawn).not.toHaveBeenCalled()
    },
  )
  it('checks for a new session before submitting', async () => {
    reply(0, boot)
    vi.mocked(TetherClient.prototype.listSessions).mockResolvedValue([session])
    await expect(fleetReboot(host)).rejects.toThrow('active sessions')
    expect(spawn).toHaveBeenCalledTimes(1)
  })
  it('refuses an empty but stale session cache', async () => {
    vi.mocked(TetherClient.prototype.hostRoster).mockResolvedValue(roster({ listedAt: 1 }))
    reply(0, boot)
    await expect(fleetReboot(host)).rejects.toThrow('refresh guest sessions')
    expect(spawn).toHaveBeenCalledTimes(1)
  })
  it('will not call an unavailable boot ID a success or reboot blindly', async () => {
    reply(0, 'unexpected response')
    await expect(fleetReboot(host)).rejects.toThrow('not requested')
    expect(spawn).toHaveBeenCalledTimes(1)
  })
  it('checks the boot after a dropped connection and issues only one reboot', async () => {
    reply(0, boot)
    reply(255)
    reply(0, boot.replace('111', '333'))
    expect(await fleetReboot(host)).toBe(0)
    expect(vi.mocked(spawn).mock.calls.map(([, args]) => args?.at(-1))).toEqual([
      '/proc/sys/kernel/random/boot_id',
      'reboot',
      '/proc/sys/kernel/random/boot_id',
    ])
  })
  it('does not mistake a link reconnect for a new boot', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    reply(0, boot)
    reply(0)
    reply(0, boot)
    const check = expect(fleetReboot(host)).rejects.toThrow('not confirmed')
    await vi.advanceTimersByTimeAsync(HOST_CREATE_TIMEOUT_MS)
    await check
    expect(spawn).toHaveBeenCalledTimes(3)
  })
  it('refuses a replacement machine after the reboot', async () => {
    vi.mocked(TetherClient.prototype.hostRoster)
      .mockResolvedValueOnce(roster())
      .mockResolvedValueOnce(roster())
      .mockResolvedValueOnce(roster({ machineFingerprint: 'b'.repeat(64) }))
    reply(0, boot)
    reply(0)
    await expect(fleetReboot(host)).rejects.toThrow('not confirmed')
    expect(spawn).toHaveBeenCalledTimes(2)
  })
})

describe('Fleet shell', () => {
  const answer = {
    generation: session.generation,
    host,
    fleet: { alias: host, control },
    argv: [
      'tmux',
      '-S',
      `/home/user/.local/state/tether/default/tmux/${'a'.repeat(32)}/server.sock`,
      'attach-session',
      '-t',
      '$1',
    ],
    env: {},
  }
  beforeEach(() => {
    const input = Object.assign(new PassThrough(), {
      isTTY: true,
      isRaw: false,
      setRawMode: vi.fn().mockReturnThis(),
    })
    vi.spyOn(process, 'stdin', 'get').mockReturnValue(input as unknown as typeof process.stdin)
    const output = Object.assign(new PassThrough(), { isTTY: true, columns: 100, rows: 30 })
    vi.spyOn(process, 'stdout', 'get').mockReturnValue(output as unknown as typeof process.stdout)
    vi.spyOn(process, 'stderr', 'get').mockReturnValue(output as unknown as typeof process.stderr)
    vi.spyOn(TetherClient.prototype, 'getSession').mockResolvedValue(session)
    vi.spyOn(TetherClient.prototype, 'attach').mockResolvedValue(answer)
  })
  it('creates, then reattaches by verified id without creating another shell', async () => {
    vi.mocked(TetherClient.prototype.request).mockResolvedValue({ body: session, status: 201 })
    expect(await fleetShell(host, 'fixture')).toBe(0)
    expect(await fleetShell(host, 'fixture', session.id)).toBe(0)
    expect(TetherClient.prototype.request).toHaveBeenCalledTimes(1)
    expect(TetherClient.prototype.request).toHaveBeenCalledWith(
      'POST',
      '/v1/sessions',
      expect.objectContaining({ host, projectId: 'fixture', tool: 'shell' }),
      expect.anything(),
    )
    expect(terminal.mock.calls[0]?.[0].slice(0, 5)).toEqual([
      FLEET_BIN,
      'fleet',
      'exec',
      control,
      '--',
    ])
    expect(process.stdin.setRawMode).toHaveBeenLastCalledWith(false)
  })
  it('refuses terminal replacements, wrong projects, agents and local attach answers', async () => {
    await expect(fleetShell(host, 'other', session.id)).rejects.toThrow('running shell')
    vi.mocked(TetherClient.prototype.getSession).mockResolvedValueOnce({
      ...session,
      tool: 'codex',
    })
    await expect(fleetShell(host, 'fixture', session.id)).rejects.toThrow('running shell')
    vi.mocked(TetherClient.prototype.attach).mockResolvedValueOnce({ ...answer, generation: 'b' })
    await expect(fleetShell(host, 'fixture', session.id)).rejects.toThrow('replaced')
    vi.mocked(TetherClient.prototype.attach).mockResolvedValueOnce({ ...answer, host: null })
    await expect(fleetShell(host, 'fixture', session.id)).rejects.toThrow('invalid attach')
    expect(terminal).not.toHaveBeenCalled()
  })
})
