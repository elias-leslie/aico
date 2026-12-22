import type { FleetSettings } from '@aico/fleet/settings'
import type { Pin } from '@aico/fleet/trust'
import { expect, it } from 'vitest'
import { teamHub } from './guest-team'

it('uses a live grant for this particular independent guest, never its unrelated collaborators', () => {
  const machine = 'collab-guest'
  const peer = { name: 'manager', peerHub: true, wan: true, dial: false, databases: [], tools: [] }
  const settings = {
    machine,
    mode: 'full',
    peers: [{ ...peer, name: 'alias' }, peer],
  } as unknown as FleetSettings
  const grant: Pin = {
    name: 'manager',
    role: 'collaborator',
    publicKey: 'fixture',
    manage: { guest: machine, expiresAt: 25 },
  }
  expect(teamHub(settings, [grant], 24)).toBe('manager')
  expect(teamHub({ ...settings, teamHub: 'manager' }, [grant], 24)).toBe('manager')
  expect(teamHub({ ...settings, teamHub: 'alias' }, [grant], 24)).toBeUndefined()
  expect(teamHub({ ...settings, teamHub: 'manager' }, [grant], 25)).toBeUndefined()
  const outbound = { ...settings, peers: settings.peers.map((p) => ({ ...p, dial: true })) }
  expect(teamHub(outbound, [grant], 24)).toBe('manager')
  expect(teamHub(outbound, [grant], 25)).toBeUndefined()
  for (const invalid of [
    { tools: ['st'] },
    { syncUsers: ['any@example.org'] },
    { dial: undefined },
  ]) {
    expect(
      teamHub(
        { ...outbound, peers: outbound.peers.map((p) => ({ ...p, ...invalid })) },
        [grant],
        24,
      ),
    ).toBeUndefined()
  }
  expect(teamHub(settings, [grant], 25)).toBeUndefined()
  expect(teamHub(settings, [], 24)).toBeUndefined()
  expect(teamHub(settings, [grant, { ...grant, name: 'alias' }], 24)).toBeUndefined()
  expect(teamHub({ ...settings, machine: 'collab-other' }, [grant], 24)).toBeUndefined()
})

it('uses configured primary order on a worker, without selecting WAN peers as full hubs', () => {
  const settings = {
    machine: 'collab-test',
    mode: 'worker',
    peers: [{ name: 'other', wan: true }, { name: 'primary' }, { name: 'spare' }],
  } as FleetSettings
  const pins = settings.peers.map(({ name }): Pin => ({ name, role: 'full', publicKey: 'fixture' }))
  expect(teamHub(settings, pins.reverse(), 0)).toBe('primary')
})
