import { generateKeyPairSync } from 'node:crypto'
import type { Stats } from 'node:fs'
import { expect, it, vi } from 'vitest'
import { publicKeyOf } from './identity'
import { addApprovedPin, effectivePeerRole, type Pin, PinCache, parsePins } from './trust'

const pin: Pin = {
  name: 'peer',
  publicKey: publicKeyOf(generateKeyPairSync('ed25519').publicKey),
  role: 'full',
}
it('requires an explicit approved role', () => {
  expect(parsePins([pin])).toEqual([pin])
  expect(() => parsePins([{ ...pin, role: undefined }])).toThrow('role')
})
it('binds guest management to an approved collaborator key and explicit expiry', () => {
  const guest = 'collab-device'
  const manager: Pin = { ...pin, role: 'collaborator', manage: { guest, expiresAt: null } }
  const approved = addApprovedPin({ pins: [], usedAskIds: [] }, manager, 'new-ask')
  expect(approved.pins).toEqual([manager])
  const limited = { ...manager, manage: { guest, expiresAt: Date.now() + 1000 } }
  expect(parsePins([limited])).toEqual([limited])
  for (const manage of [
    null,
    {},
    { guest },
    { guest: 'workstation', expiresAt: null },
    { guest, expiresAt: 'forever' },
    { guest, expiresAt: 0 },
    { guest, expiresAt: 1.5 },
    { guest, expiresAt: 1e16 },
    { guest, expiresAt: null, unknown: true },
  ])
    expect(() => parsePins([{ ...manager, manage }])).toThrow('grant')
  for (const role of ['full', 'worker'])
    expect(() => parsePins([{ ...manager, role }])).toThrow('grant')
  expect(() => parsePins([{ ...manager, name: guest }])).toThrow('grant')
})
it('never reuses an approval after revocation or for a role change', () => {
  const approved = addApprovedPin({ pins: [], usedAskIds: [] }, pin, 'owner-yes')
  expect(() => addApprovedPin({ ...approved, pins: [] }, pin, 'owner-yes')).toThrow('already used')
  expect(() => addApprovedPin(approved, { ...pin, role: 'worker' }, 'owner-yes')).toThrow(
    'already used',
  )
})
it('serves cached pins, refreshes replacements and fails closed on invalid files', () => {
  const read = vi.fn(() => [pin])
  let stamp = 1
  const stat = () =>
    ({ ino: stamp, ctimeMs: stamp, mtimeMs: stamp, size: 100, mode: 0o100644 }) as Stats
  const cache = new PinCache('test', read, stat)
  cache.refresh()
  for (let i = 0; i < 20; i++) {
    expect(cache.get()).toEqual([pin])
    cache.refresh()
  }
  expect(read).toHaveBeenCalledTimes(1)
  stamp++
  read.mockReturnValue([])
  cache.refresh()
  expect(cache.get()).toEqual([])
  expect(read).toHaveBeenCalledTimes(2)
  stamp++
  read.mockImplementation(() => {
    throw new Error('invalid pins')
  })
  expect(() => cache.refresh()).toThrow('invalid pins')
  expect(cache.get()).toEqual([])
})

it('an empty pin file revokes trust, and never reads as no check', () => {
  const stat = () => ({ ino: 1, ctimeMs: 1, mtimeMs: 1, size: 0, mode: 0o644 }) as never
  const cache = new PinCache('test', () => parsePins(JSON.parse('')), stat)
  expect(() => cache.refresh()).toThrow()
  expect(cache.get()).toEqual([])
})

it('accepts collaborator role and constrains wan/peerHub pins to collaborator effectively', () => {
  const collabPin: Pin = { ...pin, name: 'collab-nate', role: 'collaborator' }
  expect(parsePins([collabPin])).toEqual([collabPin])
  expect(
    effectivePeerRole(collabPin, { machine: 'davion-sidarli', peers: [{ name: 'collab-nate' }] }),
  ).toBe('collaborator')
  // Legacy pin saved as 'full' for a wan/peerHub peer is downgraded to 'collaborator'.
  expect(
    effectivePeerRole(
      { ...pin, name: 'collab-nate', role: 'full' },
      {
        machine: 'davion-sidarli',
        peers: [{ name: 'collab-nate', wan: true, peerHub: true }],
      },
    ),
  ).toBe('collaborator')
  // Personal LAN full standby keeps full role.
  expect(
    effectivePeerRole(
      { ...pin, name: 'aico', role: 'full' },
      { machine: 'davion-sidarli', peers: [{ name: 'aico', personal: true }] },
    ),
  ).toBe('full')
})
