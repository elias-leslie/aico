import { randomUUID } from 'node:crypto'
import * as transport from '@aico/fleet/peer-http'
import type { FleetSettings } from '@aico/fleet/settings'
import * as fleet from '@aico/fleet/settings'
import type { Pin } from '@aico/fleet/trust'
import * as trust from '@aico/fleet/trust'
import { expect, it, onTestFinished, vi } from 'vitest'
import type { WebConfig } from './config'
import { createGuestTeamClient, teamHub } from './guest-team'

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

it.each(['review-preview', 'personal-preview'] as const)(
  'forwards safe %s outcomes once without relaying private details or trying a standby',
  async (op) => {
    const settings = {
      machine: 'collab-test',
      mode: 'worker',
      peerRoot: '/fixture',
      peers: [{ name: 'primary' }, { name: 'spare' }],
    } as FleetSettings
    onTestFinished(() => {
      vi.restoreAllMocks()
    })
    vi.spyOn(fleet, 'readSettings').mockReturnValue(settings)
    vi.spyOn(trust, 'readPins').mockReturnValue(
      settings.peers.map(({ name }) => ({ name, role: 'full', publicKey: 'fixture' })),
    )
    const post = vi.spyOn(transport, 'peerRequest')
    const client = createGuestTeamClient(
      { sync: { idleMs: 100 }, uploads: { maxBytes: 1024 } } as WebConfig,
      false,
    )!
    for (const status of [403, 409, 422, 423, 503]) {
      post.mockResolvedValueOnce({ status, body: { error: 'private server details' } })
      const result = client.send({
        ...(op === 'personal-preview' ? { op, branch: 'task/design' } : { op }),
        project: 'seeyousunday',
        action: 'preview',
        source: 'org/app',
        revision: 'a'.repeat(40),
      })
      await expect(result).rejects.toMatchObject({ status })
      await expect(result).rejects.not.toThrow('private server details')
    }
    expect(post.mock.calls.map(([socket]) => socket)).toEqual(
      Array(5).fill('/fixture/primary/sync.sock'),
    )
    expect(post.mock.calls.every((args) => args[4] === 0)).toBe(true)
    if (op === 'personal-preview') {
      post.mockRejectedValueOnce(new Error('private host details'))
      await expect(
        client.send({
          op,
          project: 'seeyousunday',
          source: 'org/app',
          action: 'rollback',
          version: randomUUID(),
        }),
      ).rejects.toMatchObject({ status: 503 })
      expect(post).toHaveBeenCalledTimes(6)
      expect(post.mock.calls[5][4]).toBe(0)
      for (const action of ['status', 'history'] as const) {
        post.mockResolvedValueOnce({ status: 200, body: { state: 'observed' } })
        await client.send({ op, project: 'seeyousunday', source: 'org/app', action })
        expect(post.mock.calls.at(-1)?.[4]).toBe(0)
      }
    }
  },
)
