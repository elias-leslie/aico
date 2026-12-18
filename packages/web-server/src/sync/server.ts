// The sync listener: `/sync/*` on a unix socket and nowhere else (never the
// TCP port, so the Host/Origin guard does not apply). A peer reaches it through
// its pinned-key fleet connection. The
// socket is 0600 in a 0700 directory.

import { chmodSync, existsSync, lstatSync, mkdirSync, unlinkSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import { dirname } from 'node:path'
import { FLEET_PEER_HEADER, TEAM_AGENT_ROUTE } from '@aico/fleet/trust'
import { type BlobVariant, blobPath, isBlobHash } from '@aico/notes/blobs'
import { RAW, type RequestContext, Router, sendJson } from '../http'
import { HttpError } from '../tether'
import {
  type PeerReleaseSnapshot,
  type SyncDatabase,
  SyncForbiddenError,
  type SyncHandle,
  type SyncRowFilter,
  serveChanges,
  serveHello,
} from './engine'
import { cursorHost } from './peer'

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
  /**
   * Optional per-peer row-level filter applied when serving `/sync/changes`
   * (e.g. restricting collaborator peers to granted projects and excluding billing tables).
   */
  rowFilter?: (peer: string, set: SyncDatabase) => SyncRowFilter | undefined
  /**
   * Require Fleet's authenticated `x-aico-fleet-peer` header on every sync request and reject
   * missing or `?peer=`-mismatched identities with 403. Defaults to `true` whenever
   * `allowedDatabases` or `rowFilter` is configured.
   */
  requireAuthenticatedPeer?: boolean
  team?: (peer: string, id: string, repo: number) => unknown
  guestTeam?: (peer: string, body: unknown) => Promise<unknown>
  coordinationAccess?: (peer: string, project: string, target?: string) => Promise<boolean>
  /** Optional cheap cached provider for sanitized release metadata advertised on `/sync/hello`. */
  releaseSnapshot?: () => PeerReleaseSnapshot | null | undefined
}

const VARIANTS: Record<string, BlobVariant> = { thumb: 'thumb', preview: 'preview' }

export function createSyncServer(deps: SyncServerDeps): Server {
  const router = new Router()
  const requireAuth =
    deps.requireAuthenticatedPeer ?? Boolean(deps.allowedDatabases || deps.rowFilter)

  const authenticatedPeer = (ctx: RequestContext, required = requireAuth): string => {
    const rawHeader = ctx.req.headers[FLEET_PEER_HEADER]
    if (Array.isArray(rawHeader)) {
      throw new HttpError(403, 'Multiple authenticated fleet peer headers are not allowed')
    }
    const authPeer = typeof rawHeader === 'string' ? rawHeader.trim() : ''
    const queryPeer = ctx.query.get('peer')?.trim() ?? ''
    if (required && !authPeer) {
      throw new HttpError(403, 'Authenticated fleet peer identity is required')
    }
    if (authPeer && queryPeer && queryPeer.toLowerCase() !== authPeer.toLowerCase()) {
      throw new HttpError(403, 'Sync peer query does not match authenticated fleet peer')
    }
    return authPeer || queryPeer
  }

  const handleOf = (set: string | null): SyncHandle => {
    const handle = deps.handles.find((candidate) => candidate.set === set)
    if (!handle) throw new HttpError(400, 'Unknown set')
    return handle
  }
  router.on('GET', '/sync/hello', (ctx) => {
    const peer = authenticatedPeer(ctx)
    const allowed = deps.allowedDatabases ? deps.allowedDatabases(peer) : undefined
    let release: PeerReleaseSnapshot | null | undefined
    try {
      release = deps.releaseSnapshot?.()
    } catch {
      release = undefined
    }
    const hello = serveHello(
      deps.handles,
      deps.hostName,
      deps.now(),
      deps.buildId,
      deps.standby,
      allowed,
      !allowed || allowed.includes('web') ? deps.rowFilter?.(peer, 'web') : undefined,
      release,
    )
    return { ...hello, cursor_host: cursorHost(peer) }
  })
  router.on('GET', '/sync/changes', (ctx) => {
    const handle = handleOf(ctx.query.get('set'))
    const peer = authenticatedPeer(ctx)
    let allowed: readonly SyncDatabase[] | undefined
    if (deps.allowedDatabases) {
      if (!peer) throw new HttpError(403, 'Sync peer name is required')
      allowed = deps.allowedDatabases(peer)
      if (!allowed.includes(handle.set as SyncDatabase)) {
        throw new HttpError(403, `Sync database "${handle.set}" is not allowed for peer ${peer}`)
      }
    }
    const rowFilter = deps.rowFilter?.(peer, handle.set as SyncDatabase)
    try {
      return serveChanges(handle, {
        since: Number(ctx.query.get('since')),
        limit: Number(ctx.query.get('limit')),
        peer: cursorHost(peer),
        ...(allowed ? { allowedSets: allowed } : {}),
        ...(rowFilter ? { rowFilter } : {}),
      })
    } catch (error) {
      if (error instanceof SyncForbiddenError) throw new HttpError(403, error.message)
      throw error
    }
  })
  router.on('GET', '/sync/coordination-access', async (ctx) => {
    const peer = authenticatedPeer(ctx, true)
    const projects = ctx.query.getAll('project')
    const targets = ctx.query.getAll('target')
    const project = projects[0]
    const target = targets[0]
    if (
      projects.length !== 1 ||
      !project ||
      !/^[a-z0-9][a-z0-9._-]{0,79}$/.test(project) ||
      targets.length > 1 ||
      (target !== undefined && !/^[a-f0-9]{8}$/.test(target)) ||
      !(await deps.coordinationAccess?.(peer, project, target))
    )
      throw new HttpError(403, 'Coordination unavailable.')
    return { allowed: true }
  })
  if (deps.guestTeam)
    router.on('POST', TEAM_AGENT_ROUTE, async (ctx) => {
      const peer = authenticatedPeer(ctx, true)
      return deps.guestTeam?.(peer, await ctx.body())
    })
  if (deps.team)
    router.on('GET', '/sync/team/:id', (ctx) => {
      const peer = authenticatedPeer(ctx)
      const { id } = ctx.params
      const filter = deps.rowFilter?.(peer, 'web')
      if (
        !ctx.req.headers[FLEET_PEER_HEADER] ||
        !deps.allowedDatabases?.(peer).includes('web') ||
        (filter && !filter.allowProject?.(id))
      )
        throw new HttpError(403, 'Project presence unavailable.')
      return deps.team?.(peer, id, Number(ctx.query.get('repo')))
    })
  router.on('GET', '/sync/blob/:hash', async (ctx) => {
    const peer = authenticatedPeer(ctx)
    if (deps.allowedDatabases) {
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
  router.on('POST', '/sync/nudge', (ctx) => {
    authenticatedPeer(ctx)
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
