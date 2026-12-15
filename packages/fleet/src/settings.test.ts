import { mkdtempSync, writeFileSync } from 'node:fs'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { machineName } from './identity'
import { lanAddress, readSettings, wanAddress } from './settings'

function settingsWith(listen: { address: string; port: number }) {
  const file = join(mkdtempSync(join(tmpdir(), 'fleet-settings-')), 'fleet.json')
  writeFileSync(file, JSON.stringify({ listen, peers: [] }))
  return () => readSettings({ AICO_FLEET_CONFIG: file }, '/control.sock')
}

it('tells a listener address not assigned yet apart from a bad endpoint', () => {
  // 192.0.2.0/24 is documentation space: never a LAN address.
  expect(settingsWith({ address: '192.0.2.1', port: 7449 })).toThrow(
    'Fleet endpoints must be literal LAN addresses',
  )
  // A private address no interface here holds: the network isn't up yet, and a retry can fix it.
  expect(settingsWith({ address: '10.255.254.253', port: 7449 })).toThrow(
    "Waiting for this machine's LAN address 10.255.254.253: it isn't assigned yet",
  )
})

it('accepts explicit wan peer addresses while keeping LAN-only defaults strict', () => {
  expect(lanAddress('127.0.0.1')).toBe(true)
  expect(lanAddress('100.64.1.2')).toBe(false)
  expect(lanAddress('fleet-nate.summitflow.dev')).toBe(false)

  expect(wanAddress('127.0.0.1')).toBe(true)
  expect(wanAddress('100.64.1.2')).toBe(true)
  expect(wanAddress('fleet-nate.summitflow.dev')).toBe(true)
  expect(wanAddress('192.0.2.1')).toBe(false)
  expect(wanAddress('not a host')).toBe(false)
  expect(wanAddress('UPPER.example.com')).toBe(false)
})

it('validates peer sync database allowlists and peerHub/personal flags in fleet.json', () => {
  const dir = mkdtempSync(join(tmpdir(), 'fleet-settings-db-'))
  const file = join(dir, 'fleet.json')
  const base = {
    machine: machineName(hostname()),
    stateDir: dir,
    allowlist: join(dir, 'pins.json'),
    listen: { address: '127.0.0.1', port: 7449 },
    syncSocket: join(dir, 'sync.sock'),
    peerRoot: join(dir, 'aico', 'fleet'),
    retryMinMs: 1000,
    retryMaxMs: 5000,
    deadMs: 10000,
    statusMs: 5000,
    statusUrl: 'http://127.0.0.1:3002/api/status/rows',
  }
  const write = (peers: unknown[]) => writeFileSync(file, JSON.stringify({ ...base, peers }))
  write([
    {
      name: 'collab-nate',
      endpoint: { address: '127.0.0.1', port: 17449 },
      wan: true,
      peerHub: true,
      syncUsers: ['owner@example.org', 'owner-alias@example.org'],
      databases: ['web'],
    },
    {
      name: 'aico',
      endpoint: { address: '127.0.0.1', port: 7450 },
      personal: true,
      databases: ['web', 'notes', 'notify'],
    },
  ])
  const parsed = readSettings({ AICO_FLEET_CONFIG: file, XDG_RUNTIME_DIR: dir }, '/control.sock')
  expect(parsed?.peers[0]?.databases).toEqual(['web'])
  expect(parsed?.peers[0]?.peerHub).toBe(true)
  expect(parsed?.peers[0]?.syncUsers).toEqual(['owner@example.org', 'owner-alias@example.org'])
  expect(parsed?.peers[1]?.personal).toBe(true)
  expect(parsed?.peers[1]?.databases).toEqual(['web', 'notes', 'notify'])
  for (const dial of [true, false]) {
    write([{ ...parsed?.peers[0], dial }])
    expect(
      readSettings({ AICO_FLEET_CONFIG: file, XDG_RUNTIME_DIR: dir }, '/control.sock')?.peers[0]
        ?.dial,
    ).toBe(dial)
  }
  for (const patch of [
    { dial: 'yes' },
    { dial: false, wan: false },
    { dial: true, peerHub: false },
  ]) {
    write([{ ...parsed?.peers[0], syncUsers: undefined, ...patch }])
    expect(() =>
      readSettings({ AICO_FLEET_CONFIG: file, XDG_RUNTIME_DIR: dir }, '/control.sock'),
    ).toThrow(/dial/)
  }
  for (const patch of [{ syncUsers: ['*'] }, { syncUsers: 'all' }, { peerHub: false }]) {
    write([{ ...parsed?.peers[0], ...patch }])
    expect(() =>
      readSettings({ AICO_FLEET_CONFIG: file, XDG_RUNTIME_DIR: dir }, '/control.sock'),
    ).toThrow(/syncUsers/)
  }

  write([
    {
      name: 'collab-nate',
      endpoint: { address: '127.0.0.1', port: 17449 },
      wan: true,
      peerHub: true,
      databases: ['bogus'],
    },
  ])
  expect(() =>
    readSettings({ AICO_FLEET_CONFIG: file, XDG_RUNTIME_DIR: dir }, '/control.sock'),
  ).toThrow(/databases must be a list of web, notes, or notify/)

  write([
    {
      name: 'collab-nate',
      endpoint: { address: '127.0.0.1', port: 17449 },
      wan: true,
      peerHub: 'yes',
    },
  ])
  expect(() =>
    readSettings({ AICO_FLEET_CONFIG: file, XDG_RUNTIME_DIR: dir }, '/control.sock'),
  ).toThrow(/peerHub and personal flags/)
})
