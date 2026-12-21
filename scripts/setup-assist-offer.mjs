#!/usr/bin/env node
// Run on the original hub, with a single existing tunnel credential on stdin.
import { createCipheriv, createPublicKey, randomBytes, verify } from 'node:crypto'
import { chmodSync, lstatSync, readFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  check,
  checkTunnel,
  digest,
  exchangeKey,
  oneTimeKey,
  proofBytes,
  validProfile,
} from './setup-assist-route.mjs'

export function makeOffer(profile, token, validate = validProfile) {
  validate(profile)
  checkTunnel(token, profile.tunnel)
  const { publicKey, privateKey } = oneTimeKey()
  const offer = Buffer.from(JSON.stringify({ profile, publicKey })).toString('base64url')
  const approval = digest(offer)
  let used = false
  const answer = (r) => {
    check(
      !used &&
        r.project === profile.project &&
        r.id === profile.id &&
        r.guest === profile.guest &&
        r.owner === profile.owner &&
        r.device === profile.device,
    )
    if (r.stage === 'inspect') return { offer }
    check(r.stage === 'claim' && r.approval === approval)
    const device = createPublicKey({
      key: Buffer.from(profile.signer, 'base64'),
      format: 'der',
      type: 'spki',
    })
    check(
      device.asymmetricKeyType === 'ed25519' &&
        verify(
          null,
          proofBytes(approval, r.recipient),
          device,
          Buffer.from(r.signature, 'base64url'),
        ),
    )
    const key = exchangeKey(approval, privateKey, r.recipient)
    const iv = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', key, iv)
    const sealed = Buffer.concat([iv, cipher.update(token), cipher.final(), cipher.getAuthTag()])
    token.fill(0)
    used = true
    return { sealed: sealed.toString('base64url') }
  }
  return { approval, answer }
}

export function listen(folder, id, offer, purpose) {
  const dir = lstatSync(folder)
  check(dir.isDirectory() && dir.uid === process.getuid() && !(dir.mode & 0o077))
  const path = join(
    folder,
    (purpose === 'fleet' ? 'aico-fleet-' : 'aico-') + id.replaceAll('-', '') + '.sock',
  )
  const clients = new Set()
  const server = createServer({ allowHalfOpen: true }, (socket) => {
    clients.add(socket)
    socket.once('close', () => clients.delete(socket))
    socket.on('error', () => socket.destroy())
    let raw = ''
    socket.setEncoding('utf8').on('data', (part) => {
      raw += part
      if (raw.length > 4096) socket.destroy()
    })
    socket.on('end', () => {
      try {
        if (socket.destroyed) return
        const result = offer.answer(JSON.parse(raw))
        socket.end(JSON.stringify(result))
        if (result.sealed) {
          server.close()
          for (const other of clients) if (other !== socket) other.destroy()
        }
      } catch {
        socket.end('{}')
      }
    })
  })
  server.listen(path, () => chmodSync(path, 0o600))
  return server
}

// Reading process.stdin switches the pipe to nonblocking mode. The issuer
// may still be waiting on the network when this process starts.
export async function readIssuer(input) {
  const bytes = Buffer.alloc(3000)
  let size = 0
  try {
    for await (const chunk of input) {
      try {
        check(size + chunk.length <= bytes.length)
        size += chunk.copy(bytes, size)
      } finally {
        chunk.fill(0)
      }
    }
    return Buffer.from(bytes.subarray(0, size).toString('utf8').trim())
  } finally {
    bytes.fill(0)
  }
}

async function run() {
  process.umask(0o077)
  const [option, file, ...extra] = process.argv.slice(2)
  check(option === '--profile' && file && !extra.length && !process.stdin.isTTY)
  const stat = lstatSync(file)
  check(stat.isFile() && stat.uid === process.getuid() && !(stat.mode & 0o077))
  const profile = JSON.parse(readFileSync(file, 'utf8'))
  const token = await readIssuer(process.stdin)
  const offer = makeOffer(profile, token)
  const folder = process.env.XDG_RUNTIME_DIR || '/run/user/' + process.getuid()
  const server = listen(folder, profile.id, offer)
  server.on('error', () => {
    console.error('Cannot open this private offer. Check for an active sender.')
    process.exitCode = 1
  })
  server.on('listening', () => console.log('Single-use offer fingerprint:', offer.approval))
  const cancel = () => {
    token.fill(0)
    server.close()
  }
  process.once('SIGINT', cancel)
  process.once('SIGTERM', cancel)
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url)
  run().catch(() => {
    console.error('Check the private profile and the issuer pipe for the selected tunnel.')
    process.exitCode = 1
  })
