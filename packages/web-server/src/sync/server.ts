// The sync listener: `/sync/*` on a unix socket and nowhere else (never the
// TCP port, so the Host/Origin guard does not apply). A peer reaches it through
// its pinned-key fleet connection. The
// socket is 0600 in a 0700 directory.

import { chmodSync, existsSync, lstatSync, mkdirSync, unlinkSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import { dirname } from 'node:path'
import { type BlobVariant, blobPath, isBlobHash } from '@aico/notes/blobs'
import { RAW, Router, sendJson } from '../http'
import { HttpError } from '../tether'
import {
  type SyncDatabase,
  SyncForbiddenError,
  type SyncHandle,
  serveChanges,
  serveHello,
} from './engine'

export interface SyncServerDeps {
  hostName: string
  /** This build's fingerprint, told to peers in `hello`. */
  buildId?: string
  handles: readonly SyncHandle[]
  /** This Aico stands in for a primary; peers read it to agree who sends. */
  standby?: boolean
  blobsDir: string
  now(): number
  /** The peer wrote something: pull soon. */
  nudged(): void
  /**
   * Optional per-peer inbound database allowlist. When provided, `/sync/hello`,
   * `/sync/changes`, and `/sync/blob/:hash` refuse any database not allowed for the
   * requesting peer (fail-closed for collab/WAN and unknown peers).
   */
  allowedDatabases?: (peer: string) => readonly SyncDatabase[]
}

const VARIANTS: Record<string, BlobVariant> = { thumb: 'thumb', preview: 'preview' }

export function createSyncServer(deps: SyncServerDeps): Server {
  const router = new Router()
  const handleOf = (set: string | null): SyncHandle => {
    const handle = deps.handles.find((candidate) => candidate.set === set)
    if (!handle) throw new HttpError(400, 'Unknown set')
    return handle
  }
  router.on('GET', '/sync/hello', (ctx) => {
    const peer = ctx.query.get('peer')?.trim() ?? ''
    const allowed = deps.allowedDatabases ? deps.allowedDatabases(peer) : undefined
    return serveHello(deps.handles, deps.hostName, deps.now(), deps.buildId, deps.standby, allowed)
  })
  router.on('GET', '/sync/changes', (ctx) => {
    const handle = handleOf(ctx.query.get('set'))
    const peer = ctx.query.get('peer')?.trim() ?? ''
    let allowed: readonly SyncDatabase[] | undefined
    if (deps.allowedDatabases) {
      if (!peer) throw new HttpError(403, 'Sync peer name is required')
      allowed = deps.allowedDatabases(peer)
      if (!allowed.includes(handle.set as SyncDatabase)) {
        throw new HttpError(403, `Sync database "${handle.set}" is not allowed for peer ${peer}`)
      }
    }
    try {
      return serveChanges(handle, {
        since: Number(ctx.query.get('since')),
        limit: Number(ctx.query.get('limit')),
        peer,
        ...(allowed ? { allowedSets: allowed } : {}),
      })
    } catch (error) {
      if (error instanceof SyncForbiddenError) throw new HttpError(403, error.message)
      throw error
    }
  })
  router.on('GET', '/sync/blob/:hash', async (ctx) => {
    if (deps.allowedDatabases) {
      const peer = ctx.query.get('peer')?.trim() ?? ''
      if (!deps.allowedDatabases(peer).includes('notes')) {
        throw new HttpError(403, 'Blob sync is not allowed for this peer')
      }
    }
    const hash = ctx.params.hash
    const v = ctx.query.get('v')
    if (!isBlobHash(hash) || (v !== null && !VARIANTS[v])) throw new HttpError(400, 'Bad blob')
    let bytes: Buffer
    try {
      bytes = await readFile(blobPath(deps.blobsDir, hash, v ? VARIANTS[v] : 'original'))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new HttpError(404, 'No blob')
      throw error
    }
    ctx.res.statusCode = 200
    ctx.res.setHeader('Content-Type', 'application/octet-stream')
    ctx.res.setHeader('Content-Length', bytes.length)
    ctx.res.end(bytes)
    return RAW
  })
  router.on('POST', '/sync/nudge', () => {
    deps.nudged()
    return { ok: true }
  })
  return createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://sync')
    router
      .handle(req, res, url)
      .then((handled) => {
        if (!handled) sendJson(res, 404, { detail: 'Not Found' })
      })
      .catch((error) => {
        console.error('[aico-web] sync request failed:', error)
        if (!res.headersSent) sendJson(res, 500, { detail: 'Unexpected error' })
        else res.destroy()
      })
  })
}

/** Listens on `path` (0600, in a 0700 directory), replacing a stale socket file left by a crash. */
export async function listenUnix(server: Server, path: string): Promise<void> {
  const dir = dirname(path)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  chmodSync(dir, 0o700)
  if (existsSync(path)) {
    if (!lstatSync(path).isSocket()) throw new Error(`refusing to replace non-socket ${path}`)
    unlinkSync(path)
  }
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(path, () => {
      server.off('error', reject)
      chmodSync(path, 0o600)
      resolve()
    })
  })
}
