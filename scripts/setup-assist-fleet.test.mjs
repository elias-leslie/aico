import { generateKeyPairSync, randomUUID } from 'node:crypto'
import { expect, it } from 'vitest'
import { fleetProfile, validateDevice } from './setup-assist-fleet.mjs'
import { fleetOffer } from './setup-assist-fleet-offer.mjs'
import { claim, digest, validProfile } from './setup-assist-route.mjs'

function fixture() {
  const base = {
    purpose: 'fleet',
    id: randomUUID(),
    guest: 'collab-test',
    project: 'site',
    tunnel: randomUUID(),
    owner: digest('person@example.com'),
    manager: digest('manager'),
  }
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const signer = publicKey.export({ format: 'der', type: 'spki' }).toString('base64')
  const request = {
    id: base.id,
    project: base.project,
    owner: base.owner,
    guest: base.guest,
    stage: 'inspect',
    signer,
    uid: 501,
  }
  const data = Buffer.from(JSON.stringify({ s: 'example', t: base.tunnel, a: 'example' })).toString(
    'base64',
  )
  const saved = []
  const sender = fleetOffer(base, Buffer.from(data), (...values) => saved.push(values))
  return { base, request, privateKey, data, saved, sender }
}
it('uses the existing one-time connector and records the guest only after its signed claim', () => {
  const { base, request, privateKey, data, saved, sender } = fixture()
  const { offer } = sender.answer(request)
  expect(saved).toEqual([])
  const profile = fleetProfile(base, request)
  expect(() => validProfile(profile)).toThrow()
  expect(() => claim(offer, digest(offer), privateKey)).toThrow()
  expect(() => validateDevice({ ...profile, extra: 1 })).toThrow()
  const client = claim(offer, digest(offer), privateKey, validateDevice)
  const signed = { ...request, ...client.request }
  expect(() => sender.answer({ ...signed, uid: 502 })).toThrow()
  expect(() => sender.answer({ ...signed, signature: 'no' })).toThrow()
  expect(saved).toEqual([])
  const { sealed } = sender.answer(signed)
  expect(saved).toEqual([
    [{ name: base.guest, role: 'collaborator', publicKey: request.signer }, request.uid],
  ])
  expect(client.open(sealed).toString()).toBe(data)
  expect(() => sender.answer(signed)).toThrow()
})
it('binds the offer to one signed-in participant, thread, project, guest and VM identity', () => {
  const { sender, request } = fixture()
  for (const k of ['project', 'id', 'guest', 'owner'])
    expect(() => sender.answer({ ...request, [k]: 'wrong' })).toThrow()
  expect(() => sender.answer({ ...request, uid: -1 })).toThrow()
  expect(() => sender.answer({ ...request, stage: 'claim' })).toThrow()
  const first = sender.answer(request)
  expect(() => sender.answer({ ...request, signer: fixture().request.signer })).toThrow()
  expect(sender.answer(request)).toEqual(first)
})
