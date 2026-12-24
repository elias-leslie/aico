// WebStore is the sole authority. This directory holds only encrypted
// conversations and a host/user-bound wrapping of their local data key.
import { spawnSync } from 'node:child_process'
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  rmSync,
  statfsSync,
} from 'node:fs'
import { dirname, join } from 'node:path'
import { privateFile, writePrivate } from '@aico/fleet/secrets'
import { syncDir } from '@aico/shared/durable-file'
import type { Endpoint } from './agent-endpoint'
import type { MessageWindow } from './agent-mailbox'

type Link = { id: string; a: Endpoint; b: Endpoint; sealed?: boolean }
const linkId = /^[0-9a-f]{32}$/
const nonceBytes = 12
const tagBytes = 16
const keyBytes = 32
const btrfs = 0x9123683e

function privateDirectory(dir: string) {
  const parent = dirname(dir)
  const snapshots = statfsSync(parent).type === btrfs
  if (!existsSync(dir)) {
    if (snapshots) {
      // Nested subvolumes are not included in the parent Btrfs snapshot.
      const result = spawnSync('btrfs', ['subvolume', 'create', dir], { stdio: 'ignore' })
      if (result.status !== 0) throw new Error('Cannot prepare private coordination storage')
      chmodSync(dir, 0o700)
      syncDir(parent)
    } else mkdirSync(dir, { mode: 0o700 })
  }
  const info = lstatSync(dir)
  if (
    !info.isDirectory() ||
    info.uid !== process.getuid?.() ||
    (info.mode & 0o777) !== 0o700 ||
    (snapshots && info.ino !== 256)
  )
    throw new Error('Invalid private coordination directory')
  const marker = join(dir, '.nobackup')
  if (!existsSync(marker)) writePrivate(marker, '')
}

// Invoke once at first use, never per message. Neither plaintext keys nor
// note bodies go into arguments, logs, application metadata or backups.
export type Wrap = (op: 'encrypt' | 'decrypt', input: Buffer) => Buffer
function systemCredential(op: 'encrypt' | 'decrypt', input: Buffer) {
  const r = spawnSync(
    'systemd-creds',
    [
      '--user',
      '--name=aico-coordination',
      ...(op === 'encrypt' ? ['--with-key=host'] : []),
      op,
      '-',
      '-',
    ],
    { input, stdio: 'pipe' },
  )
  if (r.status !== 0 || !r.stdout?.length)
    throw new Error('Cannot open private coordination storage')
  return r.stdout
}

function identity(p: Link) {
  const side = (s: Endpoint) => [
    s.id,
    s.generation,
    s.project,
    s.host,
    s.owner,
    s.role,
    s.workRole,
    s.tool,
  ]
  return Buffer.from(JSON.stringify(['aico-coordination-v1', p.id, side(p.a), side(p.b)]))
}

function decode(bytes: Buffer, link: Link): MessageWindow {
  const data: MessageWindow = JSON.parse(bytes.toString())
  if (
    !Array.isArray(data?.messages) ||
    !data.messages.every(
      (m) =>
        typeof m?.text === 'string' &&
        typeof m.id === 'string' &&
        Number.isFinite(m.at) &&
        (m.from === link.a.id || m.from === link.b.id) &&
        (m.readAt === undefined || Number.isFinite(m.readAt)) &&
        (m.source === undefined || /^coordination:[0-9a-f-]+$/.test(m.source)),
    )
  )
    throw new Error('Damaged coordination notes')
  return data
}

// Only a genuinely absent file is a pre-upgrade gap. In particular, do not
// overwrite a surviving conversation after a temporary filesystem failure.
function present(path: string) {
  return lstatSync(path, { throwIfNoEntry: false }) !== undefined
}

function remove(path: string) {
  rmSync(path, { force: true })
  syncDir(dirname(path))
}

export function mailboxes(dir: string, runtime: string, wrap: Wrap = systemCredential) {
  let key: Buffer | undefined
  function unlock() {
    if (key) return key
    privateDirectory(dir)
    const file = join(dir, 'data.cred')
    if (!present(file)) {
      if (readdirSync(dir).some((name) => linkId.test(name)))
        throw new Error('Missing coordination key')
      const fresh = randomBytes(keyBytes)
      try {
        const sealed = wrap('encrypt', fresh)
        const opened = wrap('decrypt', sealed)
        if (!opened.equals(fresh)) throw new Error('Could not verify coordination key')
        writePrivate(file, sealed)
        key = opened
      } finally {
        fresh.fill(0)
      }
    } else {
      const opened = wrap('decrypt', privateFile(file))
      if (opened.length !== keyBytes) throw new Error('Invalid coordination key')
      key = opened
    }
    return key
  }
  function box(p: Link) {
    if (!linkId.test(p.id)) throw new Error('Invalid coordination link')
    const path = join(dir, p.id)
    const legacy = join(runtime, p.id)
    const write = (data: MessageWindow) => {
      const nonce = randomBytes(nonceBytes)
      const cipher = createCipheriv('aes-256-gcm', unlock(), nonce)
      cipher.setAAD(identity(p))
      const body = Buffer.concat([cipher.update(JSON.stringify(data)), cipher.final()])
      writePrivate(path, Buffer.concat([nonce, cipher.getAuthTag(), body]))
    }
    function open() {
      const k = unlock()
      const bytes = privateFile(path)
      if (bytes.length <= nonceBytes + tagBytes) throw new Error('Damaged coordination envelope')
      const cipher = createDecipheriv('aes-256-gcm', k, bytes.subarray(0, nonceBytes))
      cipher.setAuthTag(bytes.subarray(nonceBytes, nonceBytes + tagBytes))
      cipher.setAAD(identity(p))
      return decode(
        Buffer.concat([cipher.update(bytes.subarray(nonceBytes + tagBytes)), cipher.final()]),
        p,
      )
    }
    return {
      write,
      read(): MessageWindow {
        try {
          // A missing or corrupt sealed record must never fall back to a
          // stale plaintext copy. Finish an interrupted migration in place.
          if (!p.sealed && !present(path)) {
            const data = present(legacy)
              ? decode(privateFile(legacy), p)
              : { messages: [], partial: true }
            write(data)
          }
          const data = open()
          if (present(legacy)) remove(legacy)
          return data
        } catch {
          return { messages: [], unavailable: true }
        }
      },
      remove() {
        if (present(path)) remove(path)
        if (present(legacy)) remove(legacy)
      },
    }
  }
  function reconcile(links: Link[]) {
    // Revocation commits before cleanup. A crash between them must not
    // strand a closed conversation. Only touch files with an exact link ID.
    const active = new Set(links.map((p) => p.id))
    for (const folder of [dir, runtime]) {
      const root = lstatSync(folder, { throwIfNoEntry: false })
      if (!root || !root.isDirectory() || root.uid !== process.getuid?.() || root.mode & 0o077)
        continue
      for (const name of readdirSync(folder)) {
        // writePrivate can leave an interrupted file behind after a crash.
        const temp = /^(?:[0-9a-f]{32}|data\.cred)\.([0-9]+)\.tmp$/.exec(name)
        if (temp ? present(join('/proc', temp[1])) : !linkId.test(name) || active.has(name))
          continue
        const path = join(folder, name)
        const file = lstatSync(path)
        if (file.isFile() && file.uid === root.uid && !(file.mode & 0o077)) remove(path)
      }
    }
  }
  return { box, reconcile }
}
