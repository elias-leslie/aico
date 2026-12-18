// Uploads (the Python backend's api/files.py and upload_cleanup.py): a file
// the owner drops into a terminal is stored under the upload dir with a UUID
// name, and its `~/…` path is typed for the agent. Types are sniffed from the
// content, not taken from the browser's word; maintenance deletes old ones.

import { isUtf8 } from 'node:buffer'
import { randomUUID } from 'node:crypto'
import { lstat, mkdir, readdir, rmdir, unlink, writeFile } from 'node:fs/promises'
import type { IncomingMessage } from 'node:http'
import { homedir } from 'node:os'
import { extname, join, relative } from 'node:path'
import { Readable, Transform } from 'node:stream'
import type { TetherClient } from '@aico/tether-client'
import {
  type RemoteHost,
  RemoteUploadError,
  remoteHostOf,
  uploadToHost,
} from '@aico/tether-client/term'
import type { UploadConfig } from './config'
import { RAW, type Router, sendJson } from './http'
import { type Lifecycle, tetherCall } from './lifecycle'
import type { SessionControl } from './session-control'
import type { WebSession } from './sessions'
import { HttpError } from './tether'
import {
  canAccessHost,
  canAccessProject,
  canCollaboratorInteractOnHost,
  canViewSession,
  isOwnSession,
  type RequestUser,
  sessionVisibilityFor,
  type UserDirectory,
} from './users'

const ALLOWED_MIME_TYPES = [
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
  'text/markdown',
  'text/plain',
  'application/json',
  'application/pdf',
]

const MIME_TO_EXTENSION: Readonly<Record<string, string>> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/gif': '.gif',
  'image/webp': '.webp',
  'text/markdown': '.md',
  'text/plain': '.txt',
  'application/json': '.json',
  'application/pdf': '.pdf',
}

const MAGIC_SIGNATURES: [Buffer, string][] = [
  [Buffer.from('\x89PNG\r\n\x1a\n', 'latin1'), 'image/png'],
  [Buffer.from([0xff, 0xd8, 0xff]), 'image/jpeg'],
  [Buffer.from('GIF87a'), 'image/gif'],
  [Buffer.from('GIF89a'), 'image/gif'],
  [Buffer.from('RIFF'), 'image/webp'],
  [Buffer.from('%PDF'), 'application/pdf'],
]

const TEXT_MIME_TYPES = new Set(['text/markdown', 'text/plain', 'application/json'])

/** Room for the multipart framing around the file itself. */
const MULTIPART_OVERHEAD_BYTES = 64 * 1024
const RATE_LIMIT = 10
const RATE_WINDOW_MS = 60_000

/** The type the content proves, or null. Text types have no magic bytes: their claim stands. */
export function detectMimeType(content: Uint8Array, claimed: string): string | null {
  if (TEXT_MIME_TYPES.has(claimed)) return claimed
  const bytes = Buffer.from(content.buffer, content.byteOffset, content.byteLength)
  for (const [signature, mime] of MAGIC_SIGNATURES) {
    if (!bytes.subarray(0, signature.length).equals(signature)) continue
    if (mime === 'image/webp' && bytes.subarray(8, 12).toString('latin1') !== 'WEBP') continue
    return mime
  }
  return null
}

function validateMimeType(content: Uint8Array, file: File): string {
  let claimed = file.type || 'application/octet-stream'
  // Multipart encodes an unknown browser MIME type as octet-stream. Only
  // infer an already supported text type, and only from actual text bytes.
  if (claimed === 'application/octet-stream') {
    const extension = extname(file.name).toLowerCase()
    const inferred = [...TEXT_MIME_TYPES].find((type) => MIME_TO_EXTENSION[type] === extension)
    if (inferred && !content.includes(0) && isUtf8(content)) claimed = inferred
  }
  if (!ALLOWED_MIME_TYPES.includes(claimed))
    throw new HttpError(
      400,
      `File type '${claimed}' not allowed. Allowed: ${[...ALLOWED_MIME_TYPES].sort().join(', ')}`,
    )
  const detected = detectMimeType(content, claimed)
  if (detected === null)
    throw new HttpError(400, `File content does not match claimed type '${claimed}'`)
  return detected
}

/** `~/…` when under the home directory, so the full server path is not shown. */
export function shellPath(path: string, home = homedir()): string {
  const inHome = relative(home, path)
  return inHome && !inHome.startsWith('..') && !inHome.startsWith('/') ? `~/${inHome}` : path
}

function tooLarge(config: UploadConfig): HttpError {
  return new HttpError(413, `File too large. Maximum size: ${config.maxBytes / (1024 * 1024)}MB`)
}

/**
 * The request's multipart form, read with the body capped near `maxBytes` for
 * the file part; `tooLarge` supplies the 413 so each caller words it its own way.
 */
export async function readUploadForm(
  req: IncomingMessage,
  maxBytes: number,
  tooLarge: () => HttpError,
): Promise<{ form: FormData; file: File }> {
  const cap = maxBytes + MULTIPART_OVERHEAD_BYTES
  if (Number(req.headers['content-length'] ?? 0) > cap) throw tooLarge()
  let seen = 0
  const counted = req.pipe(
    new Transform({
      transform(chunk: Buffer, _encoding, done) {
        seen += chunk.length
        done(seen > cap ? tooLarge() : null, chunk)
      },
    }),
  )
  let form: FormData
  try {
    form = await new Request('http://upload.invalid/', {
      method: 'POST',
      headers: { 'content-type': String(req.headers['content-type'] ?? '') },
      body: Readable.toWeb(counted) as ReadableStream,
      duplex: 'half',
    } as RequestInit).formData()
  } catch (error) {
    if (seen > cap) throw tooLarge()
    throw new HttpError(422, `Expected a multipart form with a file: ${(error as Error).message}`)
  }
  const file = form.get('file')
  if (!(file instanceof File)) throw new HttpError(422, 'file is required')
  if (file.size > maxBytes) throw tooLarge()
  return { form, file }
}

/** The request's `file` part, read with the body capped near the limit. */
async function readUpload(req: IncomingMessage, config: UploadConfig): Promise<File> {
  return (await readUploadForm(req, config.maxBytes, () => tooLarge(config))).file
}

/** At most `limit` calls per window per key (the Python backend's 10/minute). */
export class RateLimiter {
  private readonly hits = new Map<string, number[]>()

  constructor(
    private readonly limit = RATE_LIMIT,
    private readonly windowMs = RATE_WINDOW_MS,
    private readonly now = () => Date.now(),
  ) {}

  allow(key: string): boolean {
    const at = this.now()
    const recent = (this.hits.get(key) ?? []).filter((time) => at - time < this.windowMs)
    const allowed = recent.length < this.limit
    if (allowed) recent.push(at)
    if (recent.length) this.hits.set(key, recent)
    else this.hits.delete(key)
    return allowed
  }
}

/** Where an upload for a session goes: the host it runs on, or null for this computer. */
export interface UploadTargets {
  hostOf(sessionId: string): Promise<RemoteHost | null>
  /** Verify collaborator access to `sessionId` before accepting an upload. */
  checkAccess?(
    sessionId: string,
    user: RequestUser,
    refresh: () => RequestUser,
  ): Promise<(remote: RemoteHost | null) => Promise<void>>
  /** Tests pass a fake for the ssh send. */
  send?: typeof uploadToHost
}

/** The host a session runs on, from Tether's hosts; throws the plain-words refusal when it can't be reached. */
export function uploadTargets(
  life: Pick<Lifecycle, 'getSession'>,
  tether: TetherClient,
  localHostName?: string,
  allowLocalInteractiveCollab?: boolean,
  control?: SessionControl,
): UploadTargets {
  const access = (session: WebSession, user: RequestUser) => {
    if (!canAccessProject(user, session.project_id)) {
      throw new HttpError(
        403,
        session.project_id
          ? `Access to project ${session.project_id} is not granted`
          : 'Access to ad-hoc sessions requires access to all projects',
      )
    }
    if (!canAccessHost(user, session.host, localHostName)) {
      const target = session.host?.trim() || localHostName?.trim() || 'this host'
      throw new HttpError(403, `Access to host ${target} is not granted`)
    }
    const joined = control?.joinedInput(user, session)
    if (joined && control?.allows(user, session)) return joined
    if (!user.permissions.interactiveTerminals)
      throw new HttpError(403, 'Interactive terminal access is not granted on this hub')
    if (!canViewSession(user, session.project_id, session.owner_email, session.machine_scoped)) {
      throw new HttpError(403, 'Owner sessions are hidden for this collaborator')
    }
    if (
      !canCollaboratorInteractOnHost(user, session.host, {
        localHostName,
        allowLocalInteractiveCollab,
      })
    ) {
      const target = session.host?.trim() || localHostName?.trim() || 'this host'
      throw new HttpError(
        403,
        `Interactive collaborator access is not allowed on personal host ${target}`,
      )
    }
    if (user?.multiUser && user.role !== 'owner' && !isOwnSession(user, session.owner_email)) {
      if (sessionVisibilityFor(user, session.project_id) !== 'join' || !joined)
        throw new HttpError(403, 'Join this session before uploading a file')
      return joined
    }
    return null
  }
  return {
    async checkAccess(sessionId, user, refresh) {
      const session = await life.getSession(sessionId)
      const joined = access(session, user)
      return async (remote) => {
        const current = await life.getSession(sessionId)
        if (
          current.host !== session.host ||
          current.host !== (remote?.host ?? null) ||
          current.generation !== session.generation ||
          current.owner_email !== session.owner_email ||
          current.project_id !== session.project_id ||
          current.peer ||
          access(current, refresh()) !== joined
        )
          throw new HttpError(403, 'The session or sharing changed. The file was not sent.')
      }
    },
    async hostOf(sessionId) {
      const session = await life.getSession(sessionId)
      const host = session.host
      if (!host) return null
      const row = (await tetherCall(() => tether.hosts())).find((item) => item.name === host)
      if (!row) throw new HttpError(502, `${host} isn’t linked, so the file wasn’t sent.`)
      if (session.peer || row.state !== 'connected') throw offline(host)
      try {
        return remoteHostOf({
          host,
          fleet: { alias: row.ssh, control: row.control, stateDir: row.stateDir },
        })
      } catch (error) {
        console.error(`[aico-web] unexpected link details for host=${host}:`, error)
        throw new HttpError(502, `${host}’s link looks wrong, so the file wasn’t sent.`)
      }
    },
  }
}

const offline = (host: string) => new HttpError(502, `${host} is offline, so the file wasn’t sent.`)

export function registerUploadRoutes(
  router: Router,
  config: UploadConfig,
  targets?: UploadTargets,
  localHostName?: string,
  allowLocalInteractiveCollab?: boolean,
  users?: () => UserDirectory | undefined,
): void {
  const limiter = new RateLimiter()

  router.on('GET', '/api/files/limits', () => ({ max_bytes: config.maxBytes }), {
    collaborator: true,
  })

  router.on(
    'POST',
    '/api/files',
    async (ctx) => {
      const sessionId = ctx.query.get('session_id')
      let recheck: ((remote: RemoteHost | null) => Promise<void>) | undefined
      if (ctx.user?.multiUser) {
        const user = ctx.user
        // Uploads can outlast a permission change. Resolve the authenticated
        // address again after reading the body and looking up the destination.
        const refresh = () => {
          if (user.mode === 'local') return user
          const latest = users?.()?.resolve({ viaCloudflare: true, email: user.email })
          if (!latest?.ok || !latest.user.multiUser || latest.user.role !== user.role)
            throw new HttpError(403, 'Your access changed. The file was not sent.')
          return latest.user
        }
        if (user.role === 'owner') {
          recheck = async () => {
            refresh()
          }
        } else if (sessionId) {
          if (!targets?.checkAccess) throw new HttpError(403, 'Session access is unavailable')
          recheck = await targets.checkAccess(sessionId, user, refresh)
        } else {
          const local = (actor: RequestUser) => {
            if (actor.permissions?.interactiveTerminals !== true)
              throw new HttpError(403, 'Interactive terminal access is not granted on this hub')
            if (actor.permissions?.projects !== 'all') {
              throw new HttpError(403, 'session_id is required when project access is restricted')
            }
            if (!canAccessHost(actor, null, localHostName)) {
              const target = localHostName?.trim() || 'this host'
              throw new HttpError(403, `Access to host ${target} is not granted`)
            }
            if (
              !canCollaboratorInteractOnHost(actor, null, {
                localHostName,
                allowLocalInteractiveCollab,
              })
            ) {
              const target = localHostName?.trim() || 'this host'
              throw new HttpError(
                403,
                `Interactive collaborator access is not allowed on personal host ${target}`,
              )
            }
          }
          local(user)
          recheck = async () => local(refresh())
        }
      }
      if (!limiter.allow(ctx.req.socket.remoteAddress ?? '')) {
        sendJson(ctx.res, 429, { detail: `Rate limit exceeded: ${RATE_LIMIT} per 1 minute` })
        ctx.req.resume()
        return RAW
      }
      const file = await readUpload(ctx.req, config)
      const content = new Uint8Array(await file.arrayBuffer())
      if (content.length === 0) throw new HttpError(400, 'Empty file not allowed')
      const mime = validateMimeType(content, file)
      const filename = `${randomUUID()}${MIME_TO_EXTENSION[mime] ?? ''}`
      // A session on another host reads files there: send it the file, not this computer.
      const remote = sessionId && targets ? await targets.hostOf(sessionId) : null
      if (remote) {
        await recheck?.(remote)
        try {
          const sent = await (targets?.send ?? uploadToHost)(remote, content, filename, {
            dir: config.remoteDir,
            maxAgeMs: config.maxAgeMs,
          })
          console.log(
            `[aico-web] file sent host=${remote.host} filename=${filename} size=${content.length} mime_type=${mime}`,
          )
          return { path: sent, filename, size: content.length, mime_type: mime, host: remote.host }
        } catch (error) {
          if (!(error instanceof RemoteUploadError)) throw error
          console.error(
            `[aico-web] file send failed host=${remote.host} kind=${error.kind}: ${error.message}`,
          )
          throw error.kind === 'offline'
            ? offline(remote.host)
            : new HttpError(502, `${remote.host} didn’t accept the file, so it wasn’t sent.`)
        }
      }
      await mkdir(config.dir, { recursive: true, mode: 0o700 })
      const path = join(config.dir, filename)
      await recheck?.(null)
      await writeFile(path, content, { flag: 'wx', mode: 0o600 })
      console.log(
        `[aico-web] file uploaded filename=${filename} size=${content.length} mime_type=${mime}`,
      )
      return { path: shellPath(path), filename, size: content.length, mime_type: mime }
    },
    { collaborator: true },
  )
}

export interface UploadCleanupStats {
  scanned_files: number
  deleted_files: number
  pruned_directories: number
  errors: number
  max_age_seconds: number
}

/**
 * Delete uploads older than the max age and prune directories left empty
 * (never the upload dir itself). Symlinks are removed as links, never followed.
 */
export async function cleanupOldUploads(
  config: UploadConfig,
  now = Date.now(),
): Promise<UploadCleanupStats> {
  const stats: UploadCleanupStats = {
    scanned_files: 0,
    deleted_files: 0,
    pruned_directories: 0,
    errors: 0,
    max_age_seconds: Math.round(config.maxAgeMs / 1000),
  }
  // The real clock caps it: a clock ahead of the world must not make every upload look old.
  const cutoff = Math.min(now, Date.now()) - config.maxAgeMs
  let left = config.maxDeletesPerRun ?? Number.POSITIVE_INFINITY
  const directories: string[] = []
  const walk = async (dir: string): Promise<void> => {
    let entries: import('node:fs').Dirent[]
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch (error) {
      if (dir !== config.dir || (error as NodeJS.ErrnoException).code !== 'ENOENT')
        stats.errors += 1
      return
    }
    for (const entry of entries) {
      const path = join(dir, entry.name)
      if (entry.isDirectory()) {
        directories.push(path)
        await walk(path)
        continue
      }
      stats.scanned_files += 1
      try {
        if ((await lstat(path)).mtimeMs >= cutoff) continue
        if (left <= 0) {
          if (left === 0)
            console.warn('[aico-web] upload cleanup stopped at its limit; the rest waits')
          left = -1
          continue
        }
        await unlink(path)
        left -= 1
        console.log(`[aico-web] upload removed path=${path}`)
        stats.deleted_files += 1
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') stats.errors += 1
      }
    }
  }
  await walk(config.dir)
  // Deepest first, so a parent emptied by its children's removal goes too.
  for (const dir of directories.sort((a, b) => b.split('/').length - a.split('/').length)) {
    try {
      if ((await readdir(dir)).length > 0) continue
      await rmdir(dir)
      stats.pruned_directories += 1
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') stats.errors += 1
    }
  }
  return stats
}
