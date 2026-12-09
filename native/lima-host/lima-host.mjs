// Scoped macOS Lima VM controller (`aico-lima-host`).
//
// Binds 127.0.0.1 only (reached remotely only via a Cloudflare TCP tunnel),
// requires a constant-time Bearer token, and restricts every operation to
// Lima instances whose name begins with `prefix` (default `collab-`).
// Zero arbitrary shell execution, zero access to macOS user files.
//
// Because Lima's built-in `limactl snapshot` supports QEMU only (not Apple's
// fast `vz` driver), snapshots here use instant APFS copy-on-write clones
// (`cp -c` on darwin, regular copy fallback on non-APFS filesystems) of the
// stopped VM's `diffdisk`.

import { execFile } from 'node:child_process'
import { timingSafeEqual } from 'node:crypto'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  statSync,
  unlinkSync,
} from 'node:fs'
import { createServer } from 'node:http'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

const GUEST_NAME = /^[a-z0-9][a-z0-9-]{0,31}$/
const SNAPSHOT_TAG = /^[A-Za-z][A-Za-z0-9_-]{1,39}$/
const MAX_BODY_BYTES = 16 * 1024
const SNAPSHOT_SUFFIX = '.diffdisk'

function safeTokenEqual(provided, expected) {
  if (typeof provided !== 'string' || typeof expected !== 'string' || !expected) return false
  const a = Buffer.from(provided, 'utf8')
  const b = Buffer.from(expected, 'utf8')
  if (a.length !== b.length) return false
  return timingSafeEqual(a, b)
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload)
  res.statusCode = status
  res.setHeader('Content-Type', 'application/json')
  res.setHeader('Content-Length', Buffer.byteLength(body))
  res.setHeader('Cache-Control', 'no-store')
  res.end(body)
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let bytes = 0
    req.on('data', (chunk) => {
      bytes += chunk.length
      if (bytes > MAX_BODY_BYTES) {
        reject(Object.assign(new Error('Request body too large'), { status: 413 }))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('error', reject)
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8').trim()
      if (!text) return resolve({})
      try {
        const parsed = JSON.parse(text)
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          return reject(Object.assign(new Error('Body must be a JSON object'), { status: 400 }))
        }
        resolve(parsed)
      } catch {
        reject(Object.assign(new Error('Invalid JSON body'), { status: 400 }))
      }
    })
  })
}

async function defaultRunLima(args, timeoutMs = 120_000) {
  const { stdout } = await execFileAsync('limactl', args, { timeout: timeoutMs })
  return stdout
}

async function copyCow(src, dst, platform = process.platform) {
  if (platform === 'darwin') {
    await execFileAsync('/bin/cp', ['-c', src, dst], { timeout: 60_000 })
    return
  }
  copyFileSync(src, dst)
}

function parseLimaList(stdout, prefix) {
  const guests = []
  for (const rawLine of stdout.split('\n')) {
    const line = rawLine.trim()
    if (!line) continue
    let entry
    try {
      entry = JSON.parse(line)
    } catch {
      continue
    }
    const name = typeof entry?.name === 'string' ? entry.name : ''
    if (!name || !GUEST_NAME.test(name) || !name.startsWith(prefix)) continue
    const rawStatus = String(entry.status ?? '').toLowerCase()
    guests.push({
      name,
      status: rawStatus === 'running' ? 'running' : 'stopped',
      cpus: Number(entry.cpus ?? 0),
      memoryBytes: Number(entry.memory ?? 0),
      diskBytes: Number(entry.disk ?? 0),
      arch: typeof entry.arch === 'string' ? entry.arch : null,
      vmType: typeof entry.vmType === 'string' ? entry.vmType : null,
    })
  }
  return guests
}

export function createLimaHostServer(options) {
  const token = options.token
  if (typeof token !== 'string' || token.length < 16) {
    throw new Error('aico-lima-host requires a Bearer token of at least 16 characters')
  }
  const prefix = options.prefix ?? 'collab-'
  const limaHome = options.limaHome ?? join(homedir(), '.lima')
  const runLima = options.runLima ?? defaultRunLima
  const copyDisk = options.copyDisk ?? copyCow

  function assertAllowedGuest(name) {
    if (!GUEST_NAME.test(name) || !name.startsWith(prefix)) {
      throw Object.assign(
        new Error(`Guest "${name}" is outside the allowed "${prefix}*" scope`),
        { status: 403 },
      )
    }
    return name
  }

  function assertTag(tag) {
    if (typeof tag !== 'string' || !SNAPSHOT_TAG.test(tag)) {
      throw Object.assign(new Error('Invalid snapshot tag'), { status: 400 })
    }
    return tag
  }

  async function listAllowedGuests() {
    const stdout = await runLima(['list', '--format', 'json'], 15_000)
    return parseLimaList(stdout, prefix)
  }

  function guestDiskPath(name) {
    const dir = join(limaHome, name)
    const diffdisk = join(dir, 'diffdisk')
    if (!existsSync(diffdisk)) {
      throw Object.assign(new Error(`No diffdisk found for ${name}`), { status: 404 })
    }
    return { dir, diffdisk, snapDir: join(dir, 'aico-snapshots') }
  }

  function listSnapshots(name) {
    const { snapDir } = guestDiskPath(name)
    if (!existsSync(snapDir)) return []
    return readdirSync(snapDir)
      .filter((file) => file.endsWith(SNAPSHOT_SUFFIX))
      .map((file) => {
        const stat = statSync(join(snapDir, file))
        return {
          tag: file.slice(0, -SNAPSHOT_SUFFIX.length),
          createdAt: stat.mtime.toISOString(),
          sizeBytes: stat.size,
        }
      })
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
  }

  async function requireStopped(name) {
    const guests = await listAllowedGuests()
    const match = guests.find((g) => g.name === name)
    if (!match) throw Object.assign(new Error(`Unknown guest ${name}`), { status: 404 })
    if (match.status === 'running') {
      throw Object.assign(
        new Error(`Stop ${name} before creating or rolling back a vz snapshot`),
        { status: 409 },
      )
    }
  }

  return createServer(async (req, res) => {
    try {
      const auth = req.headers.authorization ?? ''
      const provided = auth.startsWith('Bearer ') ? auth.slice(7) : ''
      if (!safeTokenEqual(provided, token)) {
        return sendJson(res, 401, { error: 'unauthorized' })
      }

      const method = req.method ?? 'GET'
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      const path = url.pathname

      if (method === 'GET' && path === '/health') {
        return sendJson(res, 200, { ok: true, prefix })
      }

      if (method === 'GET' && path === '/guests') {
        const guests = await listAllowedGuests()
        return sendJson(res, 200, { guests })
      }

      const actionMatch = /^\/guests\/([^/]+)\/(start|stop|clone|snapshots|rollback)$/.exec(path)
      if (actionMatch) {
        const name = assertAllowedGuest(decodeURIComponent(actionMatch[1]))
        const action = actionMatch[2]

        if (method === 'POST' && action === 'start') {
          await runLima(['start', name])
          return sendJson(res, 200, { ok: true, name, status: 'running' })
        }
        if (method === 'POST' && action === 'stop') {
          await runLima(['stop', name])
          return sendJson(res, 200, { ok: true, name, status: 'stopped' })
        }
        if (method === 'POST' && action === 'clone') {
          const body = await readJsonBody(req)
          const template = assertAllowedGuest(String(body.template ?? ''))
          const args = ['clone', template, name]
          if (Number.isInteger(body.cpus) && body.cpus >= 1 && body.cpus <= 32) {
            args.push('--cpus', String(body.cpus))
          }
          if (Number.isInteger(body.memoryGiB) && body.memoryGiB >= 1 && body.memoryGiB <= 128) {
            args.push('--memory', String(body.memoryGiB))
          }
          await runLima(args)
          return sendJson(res, 201, { ok: true, name, template })
        }
        if (method === 'GET' && action === 'snapshots') {
          return sendJson(res, 200, { name, snapshots: listSnapshots(name) })
        }
        if (method === 'POST' && action === 'snapshots') {
          const body = await readJsonBody(req)
          const tag = assertTag(body.tag)
          await requireStopped(name)
          const { diffdisk, snapDir } = guestDiskPath(name)
          mkdirSync(snapDir, { recursive: true, mode: 0o700 })
          const target = join(snapDir, `${tag}${SNAPSHOT_SUFFIX}`)
          if (existsSync(target)) {
            return sendJson(res, 409, { error: `Snapshot "${tag}" already exists` })
          }
          await copyDisk(diffdisk, target)
          const stat = statSync(target)
          return sendJson(res, 201, {
            tag,
            createdAt: stat.mtime.toISOString(),
            sizeBytes: stat.size,
          })
        }
        if (method === 'POST' && action === 'rollback') {
          const body = await readJsonBody(req)
          const tag = assertTag(body.tag)
          await requireStopped(name)
          const { diffdisk, snapDir } = guestDiskPath(name)
          const source = join(snapDir, `${tag}${SNAPSHOT_SUFFIX}`)
          if (!existsSync(source)) {
            return sendJson(res, 404, { error: `Snapshot "${tag}" not found` })
          }
          const tmp = `${diffdisk}.restoring`
          await copyDisk(source, tmp)
          // Atomic swap on the same APFS volume.
          const { renameSync } = await import('node:fs')
          renameSync(tmp, diffdisk)
          return sendJson(res, 200, { ok: true, name, rolledBackTo: tag })
        }
      }

      const deleteSnap = /^\/guests\/([^/]+)\/snapshots\/([^/]+)$/.exec(path)
      if (method === 'DELETE' && deleteSnap) {
        const name = assertAllowedGuest(decodeURIComponent(deleteSnap[1]))
        const tag = assertTag(decodeURIComponent(deleteSnap[2]))
        const { snapDir } = guestDiskPath(name)
        const target = join(snapDir, `${tag}${SNAPSHOT_SUFFIX}`)
        if (!existsSync(target)) {
          return sendJson(res, 404, { error: `Snapshot "${tag}" not found` })
        }
        unlinkSync(target)
        return sendJson(res, 200, { ok: true, deleted: tag })
      }

      return sendJson(res, 404, { error: 'not_found' })
    } catch (error) {
      const status = typeof error?.status === 'number' ? error.status : 500
      return sendJson(res, status, { error: error?.message ?? 'internal_error' })
    }
  })
}
