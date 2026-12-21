#!/usr/bin/env node
// Hub only. Authorize one project, participant, thread and dedicated VM.
// Persist the public enrollment document only after the device signs the claim.
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { fleetProfile, validateDevice, validateFleet } from './setup-assist-fleet.mjs'
import { listen, makeOffer, readIssuer } from './setup-assist-offer.mjs'
import { check, checkTunnel, owned } from './setup-assist-route.mjs'

export function fleetOffer(base, token, save) {
  validateFleet(base)
  checkTunnel(token, base.tunnel)
  let profile, offer
  return {
    answer(r) {
      check(['project', 'owner', 'guest', 'id'].every((k) => r[k] === base[k]))
      if (!offer) {
        check(r.stage === 'inspect')
        profile = fleetProfile(base, r)
        offer = makeOffer(profile, token, validateDevice)
      }
      check(r.signer === profile.signer && r.uid === profile.uid)
      const response = offer.answer({ ...r, device: profile.device })
      if (response.sealed)
        save({ name: base.guest, role: 'collaborator', publicKey: profile.signer }, profile.uid)
      return response
    },
  }
}

async function main() {
  process.umask(0o077)
  const [file, folder] = process.argv.slice(2)
  check(file && folder && !process.stdin.isTTY)
  const base = JSON.parse(owned(file))
  const token = await readIssuer(process.stdin)
  const offer = fleetOffer(base, token, (identity, uid) => {
    writeFileSync(join(folder, 'guest.json'), JSON.stringify(identity) + '\n', {
      flag: 'wx',
      mode: 0o600,
    })
    writeFileSync(join(folder, 'uid'), String(uid) + '\n', { flag: 'wx', mode: 0o600 })
  })
  const server = listen('/run/user/' + process.getuid(), base.id, offer, 'fleet')
  server.on('error', () => {
    token.fill(0)
    console.error('Cannot open the private Fleet offer.')
    process.exitCode = 1
  })
  server.on('listening', () => console.log('Waiting for the approved VM in Setup Assist.'))
  const cancel = () => {
    token.fill(0)
    server.close()
  }
  process.once('SIGTERM', cancel)
  process.once('SIGINT', cancel)
}
if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url)
  main().catch(() => {
    console.error('Check the selected Fleet profile and issuer pipe.')
    process.exitCode = 1
  })
