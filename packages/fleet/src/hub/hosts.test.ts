import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { hostForwards, hostsFilePath, loadHosts, parseHosts, peerDir } from '../hosts'
import { linkPaths } from '../link'

const VALID = {
  name: 'agent-work',
  ssh: 'agent-work',
  socket: '/run/user/1000/tether/default/control.sock',
  wake: ['st', 'vm', 'start', '200'],
  health: ['http://127.0.0.1:8001/health', 'http://127.0.0.1:8003/health'],
}

describe('hosts registry', () => {
  const dirs: string[] = []
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  })

  it('parses a valid entry into typed data', () => {
    expect(parseHosts(JSON.stringify([VALID]))).toEqual({
      hosts: [
        {
          name: 'agent-work',
          ssh: 'agent-work',
          socket: '/run/user/1000/tether/default/control.sock',
          sync: null,
          wake: ['st', 'vm', 'start', '200'],
          sleep: null,
          status: null,
          statusOff: '\\bstopped\\b',
          health: ['http://127.0.0.1:8001/health', 'http://127.0.0.1:8003/health'],
          wakeTimeoutSec: 240,
          stateDir: null,
          idleOffMin: 15,
        },
      ],
      errors: [],
      readable: true,
      held: [],
    })
  })

  it('treats a missing file as no hosts and no error', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tether-hosts-'))
    dirs.push(dir)
    expect(loadHosts(join(dir, 'hosts.json'))).toEqual({
      hosts: [],
      errors: [],
      readable: true,
      held: [],
      missing: true,
    })
    writeFileSync(join(dir, 'hosts.json'), '{nope')
    expect(loadHosts(join(dir, 'hosts.json'))).toMatchObject({
      errors: ['hosts.json is not valid JSON'],
      readable: false,
    })
    writeFileSync(join(dir, 'hosts.json'), '{}')
    expect(loadHosts(join(dir, 'hosts.json')).readable).toBe(false)
  })

  it.each([
    [{ ...VALID, ssh: '10.0.0.5' }, 'ssh must be an ssh Host alias'],
    [{ ...VALID, ssh: 'agent work' }, 'ssh must be an ssh Host alias'],
    [{ ...VALID, name: 'Agent_Work' }, 'name must be'],
    [{ ...VALID, name: 'local' }, 'name must be'],
    [{ ...VALID, socket: 'run/control.sock' }, 'socket must be an absolute path'],
    [{ ...VALID, socket: '/run/../etc/x.sock' }, 'socket must be an absolute path'],
    [{ ...VALID, sync: 'run/aico/sync.sock' }, 'sync must be an absolute path'],
    [{ ...VALID, sync: '/run/../etc/x.sock' }, 'sync must be an absolute path'],
    [{ ...VALID, sync: `/${'a'.repeat(120)}` }, 'sync must be an absolute path'],
    [{ ...VALID, wake: [] }, 'wake must be a non-empty argv list'],
    [{ ...VALID, sleep: ['st', ''] }, 'sleep must be a non-empty argv list'],
    [{ ...VALID, status: 'st vm status 200' }, 'status must be a non-empty argv list'],
    [{ ...VALID, statusOff: '(' }, 'statusOff must be a regular expression'],
    [{ ...VALID, stateDir: 'state' }, 'stateDir must be an absolute path'],
    [{ ...VALID, health: ['http://10.0.0.5:8001/health'] }, 'health must be a list'],
    [{ ...VALID, health: ['http://127.0.0.1:8001/$(id)'] }, 'health must be a list'],
    [{ ...VALID, wakeTimeoutSec: 5 }, 'wakeTimeoutSec must be'],
  ])('skips an invalid entry with its reason (%#)', (entry, reason) => {
    const { hosts, errors, held } = parseHosts(JSON.stringify([entry]))
    expect(hosts).toEqual([])
    expect(errors[0]).toContain(reason)
    expect(held).toEqual(/name must be/.test(reason) ? [] : ['agent-work'])
  })

  it('reads the power status command and what its output says for off', () => {
    const { hosts } = parseHosts(
      JSON.stringify([
        { ...VALID, status: ['st', 'vm', 'status', '200'], statusOff: 'state: (off|stopped)' },
      ]),
    )
    expect(hosts[0]).toMatchObject({
      status: ['st', 'vm', 'status', '200'],
      statusOff: 'state: (off|stopped)',
    })
  })

  it('accepts peerHub: true for independent collaborator hubs and rejects non-boolean values', () => {
    const ok = parseHosts(JSON.stringify([{ ...VALID, name: 'nate-mbp', peerHub: true }]))
    expect(ok.errors).toEqual([])
    expect(ok.hosts[0]).toMatchObject({ name: 'nate-mbp', peerHub: true })

    const bad = parseHosts(JSON.stringify([{ ...VALID, peerHub: 'yes' }]))
    expect(bad.hosts).toEqual([])
    expect(bad.errors[0]).toContain('peerHub must be true or false')
  })

  it('keeps an entry with fields it does not know, and says which', () => {
    const { hosts, errors, held } = parseHosts(
      JSON.stringify([{ ...VALID, password: 'x', later: 1 }]),
    )
    expect(hosts.map((host) => host.name)).toEqual(['agent-work'])
    expect(errors).toEqual(['agent-work: ignoring unknown fields password, later'])
    expect(held).toEqual([])
  })

  it('keeps the first of two entries with one name', () => {
    const { hosts, errors } = parseHosts(
      JSON.stringify([VALID, { ...VALID, ssh: 'other' }, { ...VALID, name: 'b' }]),
    )
    expect(hosts.map((host) => [host.name, host.ssh])).toEqual([
      ['agent-work', 'agent-work'],
      ['b', 'agent-work'],
    ])
    expect(errors).toEqual(['agent-work: duplicate name; the first entry is used'])
  })

  it('resolves the registry and peer paths from the environment', () => {
    expect(hostsFilePath({ HOME: '/home/u' })).toBe('/home/u/.config/tether/hosts.json')
    expect(hostsFilePath({ XDG_CONFIG_HOME: '/c', TETHER_HOSTS_FILE: '/t/h.json' })).toBe(
      '/t/h.json',
    )
    expect(peerDir({ XDG_RUNTIME_DIR: '/run/user/7' }, 7, 'vm')).toBe('/run/user/7/aico/fleet/vm')
  })
})

it('uses fleet sockets for control, commands and sync', () => {
  expect(linkPaths('/run/peers/a')).toEqual({
    dir: '/run/peers/a',
    control: '/run/peers/a/exec.sock',
    forwarded: '/run/peers/a/control.sock',
    sync: '/run/peers/a/sync.sock',
  })
})

it('reads forwards as the ports lent to a host, apart from its peer entry', () => {
  const result = parseHosts(JSON.stringify([{ ...VALID, forwards: [3017] }]))
  expect(result.errors).toEqual([])
  expect(result.hosts[0]).not.toHaveProperty('forwards')
  const dir = mkdtempSync(join(tmpdir(), 'tether-hosts-'))
  const file = join(dir, 'hosts.json')
  writeFileSync(
    file,
    JSON.stringify([
      { ...VALID, forwards: [3017, 3017, 3002] },
      { ...VALID, name: 'b' },
    ]),
  )
  expect(hostForwards(file, 'agent-work')).toEqual([3017, 3002])
  expect(hostForwards(file, 'b')).toEqual([])
  expect(hostForwards(file, 'nobody')).toEqual([])
  writeFileSync(file, JSON.stringify([{ ...VALID, forwards: ['3017'] }]))
  expect(hostForwards(file, 'agent-work')).toEqual([])
  expect(hostForwards(join(dir, 'missing.json'), 'agent-work')).toEqual([])
  rmSync(dir, { recursive: true, force: true })
})

it('holds a host whose forwards or idleOffMin are not usable', () => {
  const bad = parseHosts(JSON.stringify([{ ...VALID, forwards: [0] }]))
  expect(bad.hosts).toEqual([])
  expect(bad.errors.join(' ')).toContain('forwards must be a list of ports')
  expect(parseHosts(JSON.stringify([{ ...VALID, idleOffMin: 0 }])).hosts[0]?.idleOffMin).toBe(0)
  expect(parseHosts(JSON.stringify([{ ...VALID, idleOffMin: -1 }])).errors.join(' ')).toContain(
    'idleOffMin must be',
  )
})
