#!/usr/bin/env node
// Carry only the existing Setup Assist offer and sealed reply across Lima.
// The Fleet signing key and the opened tunnel credential stay in Ubuntu.
import { spawn, spawnSync } from 'node:child_process'
import { createPrivateKey, createPublicKey } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { homedir, hostname } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { pathToFileURL } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import { check, claim, digest, owned, relay } from './setup-assist-route.mjs'

export function validateFleet(base) {
  const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/
  check(Object.keys(base).sort().join() === 'guest,id,manager,owner,project,purpose,tunnel')
  check(base.purpose === 'fleet' && /^collab-[a-z0-9][a-z0-9-]{0,24}$/.test(base.guest))
  check(/^[a-z0-9][a-z0-9._-]*$/.test(base.project) && uuid.test(base.id) && uuid.test(base.tunnel))
  check([base.owner, base.manager].every((x) => /^[a-f0-9]{64}$/.test(x)))
}

export function fleetProfile(base, { signer, uid }) {
  validateFleet(base)
  check(Number.isSafeInteger(uid) && uid > 0 && /^MCowBQYDK2VwAyEA[A-Za-z0-9+/]{43}=$/.test(signer))
  return { ...base, signer, uid, device: digest(Buffer.from(signer, 'base64')) }
}
export function validateDevice(p) {
  const { signer, uid, device, ...base } = p
  check(device === fleetProfile(base, { signer, uid }).device)
}

function settings() {
  const base = JSON.parse(readFileSync('fleet.json'))
  validateFleet(base)
  check(base.manager === digest(readFileSync('manager.json')))
  return base
}

function sudo(args, input) {
  const r = spawnSync('/usr/bin/sudo', ['-n', '--', ...args], {
    input,
    stdio: ['pipe', 'ignore', 'ignore'],
  })
  check(r.status === 0)
}

async function receive(base) {
  check(process.platform === 'linux' && hostname().split('.')[0] === base.guest)
  const users = JSON.parse(owned(join(homedir(), '.config/aico/users.json'))).users
  check(
    users.some((u) => u.role === 'owner' && digest(u.email.trim().toLowerCase()) === base.owner),
  )
  const token = '/etc/cloudflared/aico-fleet-token'
  sudo(['install', '-d', '-m', '755', '/etc/cloudflared'])
  sudo(['test', '!', '-e', token])
  const key = createPrivateKey(owned(join(homedir(), '.local/state/aico/fleet-key.pem')))
  const signer = createPublicKey(key).export({ type: 'spki', format: 'der' }).toString('base64')
  const uid = process.getuid()
  const device = { purpose: 'fleet', guest: base.guest, signer, uid }
  const replies = createInterface({ input: process.stdin })[Symbol.asyncIterator]()
  console.log(JSON.stringify({ ...device, stage: 'inspect' }))
  const { offer } = JSON.parse((await replies.next()).value)
  const client = claim(offer, digest(offer), key, (p) =>
    check(isDeepStrictEqual(p, fleetProfile(base, device))),
  )
  console.log(JSON.stringify({ ...device, ...client.request }))
  const { sealed } = JSON.parse((await replies.next()).value)
  const bytes = client.open(sealed)
  try {
    sudo(['bash', '-ec', 'umask 077; set -C; cat > "$1"', 'bash', token], bytes)
  } finally {
    bytes.fill(0)
  }
}

async function forward(base) {
  const dir = process.env.AICO_SETUP_ASSIST_DIR ?? join(homedir(), '.aico-setup-assist')
  const active = JSON.parse(owned(join(dir, 'active.json')))
  check(active.project === base.project && Number.isInteger(active.port) && active.key)
  const guest = spawn(
    'limactl',
    [
      'shell',
      '--workdir',
      '/',
      base.guest,
      '--',
      'bash',
      '-ec',
      'cd "$HOME/workspaces/handoffs/aico-fleet"; export PATH="$HOME/.local/bin:$PATH"; exec node setup-assist-fleet.mjs receive',
    ],
    { stdio: ['pipe', 'pipe', 'inherit'] },
  )
  const exit = new Promise((resolve) => {
    guest.once('error', () => resolve(false))
    guest.once('close', (code) => resolve(code === 0))
  })
  guest.stdin.on('error', () => {})
  const lines = createInterface({ input: guest.stdout })[Symbol.asyncIterator]()
  try {
    for (const stage of ['inspect', 'claim']) {
      const request = JSON.parse((await lines.next()).value)
      check(request.stage === stage && request.guest === base.guest && request.purpose === 'fleet')
      const response = await relay(active, request)
      check(typeof response[stage === 'inspect' ? 'offer' : 'sealed'] === 'string')
      guest.stdin.write(JSON.stringify(response) + '\n')
    }
  } finally {
    guest.stdin.end()
  }
  check(await exit)
}

async function main(command) {
  const base = settings()
  if (command === 'guest') console.log(base.guest)
  else if (command === 'receive') await receive(base)
  else if (command === 'forward') await forward(base)
  else check(false)
}
if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url)
  main(process.argv[2]).catch(() => {
    console.error('Check the approved VM, signed-in Setup Assist helper and active Fleet offer.')
    process.exitCode = 1
  })
