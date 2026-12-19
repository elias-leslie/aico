import { beforeEach, expect, it, vi } from 'vitest'
import { remoteCommand } from './remote'
import { linkHistory } from './remote-diagnostics'
import { fleetExec, fleetList, fleetReboot, fleetShell } from './remote-fleet'

vi.mock('./remote-diagnostics', () => ({ linkHistory: vi.fn(async () => []) }))
vi.mock('./remote-fleet', () => ({
  fleetList: vi.fn(),
  fleetExec: vi.fn(),
  fleetShell: vi.fn(),
  fleetReboot: vi.fn(),
}))
const host = 'collab-fixture'
const row = {
  host,
  state: 'connected' as const,
  agent: true,
  shell: true,
  exec: true,
  wake: false,
  sessions: 0,
  reboot: true,
}
const options = { out: vi.fn(), create: vi.fn(async () => 0) }
beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(fleetList).mockResolvedValue([row])
})
it('shows machine state and checks an explicit target without starting a session', async () => {
  expect(await remoteCommand(['list'], options)).toBe(0)
  expect(options.out).toHaveBeenCalledWith(JSON.stringify([row]))
  expect(await remoteCommand(['status', host], options)).toBe(0)
  expect(options.out).toHaveBeenCalledWith(JSON.stringify(row))
  await expect(remoteCommand(['status', 'missing'], options)).rejects.toThrow('Unknown machine')
  expect(fleetExec).not.toHaveBeenCalled()
})
it('can diagnose an outage locally even when Tether is down', async () => {
  vi.mocked(fleetList).mockRejectedValueOnce(new Error('no socket'))
  expect(await remoteCommand(['diagnose', host], options)).toBe(0)
  expect(JSON.parse(options.out.mock.calls[0][0])).toEqual({
    host,
    rosterState: 'unavailable',
    source: 'local_journal',
    since: 'today',
    events: [],
  })
  await remoteCommand(['diagnose', host, '--since', '2 hours ago'], options)
  expect(linkHistory).toHaveBeenLastCalledWith(host, '2 hours ago')
  for (const args of [['missing'], ['--unit=other'], [host, '--since'], [host, '--', 'ls']])
    await expect(remoteCommand(['diagnose', ...args], options)).rejects.toThrow()
  expect(linkHistory).toHaveBeenCalledTimes(2)
  expect(fleetExec).not.toHaveBeenCalled()
  expect(fleetReboot).not.toHaveBeenCalled()
})
it('passes exactly the literal command tail and exit status', async () => {
  vi.mocked(fleetExec).mockResolvedValue(17)
  const args = ['printf', '%s', '--help', 'a b', '']
  expect(await remoteCommand(['exec', host, '--', ...args], options)).toBe(17)
  expect(fleetExec).toHaveBeenCalledWith(host, args)
})
it('carries rsync pulls and pushes over the same verified exec channel', async () => {
  vi.mocked(fleetExec).mockResolvedValue(23)
  for (const direction of [[], ['--sender']]) {
    const args = ['rsync', '--server', ...direction, '-srt']
    expect(await remoteCommand(['rsync', host, ...args], options)).toBe(23)
    expect(fleetExec).toHaveBeenLastCalledWith(host, args)
  }
})
it('routes a reconnect to the requested VM and project', async () => {
  await remoteCommand(['shell', host, '--attach', 'aabb1234'], { ...options, project: 'p' })
  expect(fleetShell).toHaveBeenCalledWith(host, 'p', 'aabb1234')
  await expect(
    remoteCommand(['shell', host, '--project', 'b'], { ...options, project: 'a' }),
  ).rejects.toThrow()
})
it('uses the registered agent path and refuses a different target', async () => {
  const args = ['req', 'work', '--project', 'p', '--tool', 'codex']
  await remoteCommand(['agent', host, ...args], options)
  expect(options.create).toHaveBeenCalledWith([...args, '--host', host])
  await expect(
    remoteCommand(['agent', host, ...args, '--host=elsewhere'], options),
  ).rejects.toThrow()
  vi.mocked(fleetList).mockResolvedValue([{ ...row, agent: false }])
  await expect(remoteCommand(['agent', host, ...args], options)).rejects.toThrow()
  expect(options.create).toHaveBeenCalledTimes(1)
})
it('never acts on help, missing separators or ambiguous power requests', async () => {
  await remoteCommand(['reboot', host, '--help'], options)
  for (const args of [
    ['reboot', 'auto'],
    ['reboot', 'local'],
    ['reboot', host, 'extra'],
    ['exec', host, 'cat'],
    ['rsync', host, 'cat', '--server'],
    ['rsync', host, 'rsync', 'path'],
    ['rsync', 'user@host', 'rsync', '--server'],
  ])
    await expect(remoteCommand(args, options)).rejects.toThrow()
  expect(fleetReboot).not.toHaveBeenCalled()
  expect(fleetExec).not.toHaveBeenCalled()
})
