// Project chat keeps its own private files. Only the public description goes into a message.
import { randomUUID } from 'node:crypto'
import { createReadStream, lstatSync, readFileSync, realpathSync } from 'node:fs'
import {
  chmod,
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  rename,
  rm,
  unlink,
  utimes,
  writeFile,
} from 'node:fs/promises'
import { dirname, extname, join, resolve } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { blobPath, isBlobHash, putOriginal, sha256 } from '@aico/notes/blobs'
import { sniffCapture } from '@aico/notes/capture-files'
import { isDenied } from '@aico/tether-client/files'
import { viaCloudflare } from './access'
import { DESKTOP_FILE_EXTENSIONS } from './config'
import { IMAGE_CSP, PDF_CSP, sniffMedia } from './design-render'
import { desktopFile, launchDocument } from './desktop-file'
import { RAW, type RequestContext, type RouteOptions, type Router } from './http'
import { translate } from './pane-files'
import { HttpError } from './tether'
import { readUploadForm } from './uploads'

export type TeamFile = { id: string; name: string; size: number; type: string; desktop?: boolean }

const FILE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const MAX_ATTACHMENTS = 8
const MAX_OPENED_CACHE = 64
const DOWNLOAD = 'application/octet-stream'
const LOOPBACK_IPS = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1'])

// Extensions whose magic bytes are verified by fileType(); spoofed content is refused for desktop open.
const VERIFIED_EXT_MIMES: Readonly<Record<string, readonly string[]>> = {
  '.png': ['image/png'],
  '.jpg': ['image/jpeg'],
  '.jpeg': ['image/jpeg'],
  '.gif': ['image/gif'],
  '.webp': ['image/webp'],
  '.pdf': ['application/pdf'],
  '.txt': ['text/plain'],
  '.md': ['text/plain'],
  '.csv': ['text/plain'],
  '.mp3': ['audio/mpeg'],
  '.wav': ['audio/wav'],
  '.ogg': ['audio/ogg'],
  '.m4a': ['audio/mp4'],
  '.mp4': ['video/mp4', 'audio/mp4'],
  '.mov': ['video/quicktime'],
  '.webm': ['video/webm', 'audio/webm'],
}

const MIME_TO_EXT: Readonly<Record<string, string>> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/gif': '.gif',
  'image/webp': '.webp',
  'application/pdf': '.pdf',
  'text/plain': '.txt',
  'audio/mpeg': '.mp3',
  'audio/wav': '.wav',
  'audio/ogg': '.ogg',
  'audio/mp4': '.m4a',
  'audio/webm': '.webm',
  'video/mp4': '.mp4',
  'video/quicktime': '.mov',
  'video/webm': '.webm',
}

/**
 * True only when the request comes from the hub owner browsing directly on this
 * same computer (loopback or local loopback Caddy), never via Cloudflare Access
 * or another machine over the network.
 */
export function isLocalDesktopRequest(ctx: Pick<RequestContext, 'req' | 'user'>): boolean {
  if (viaCloudflare(ctx.req.headers)) return false
  if (ctx.user?.role !== 'owner' || ctx.user.mode !== 'local') return false
  const peer = ctx.req.socket?.remoteAddress
  if (!peer || !LOOPBACK_IPS.has(peer)) return false
  if (ctx.req.headers.forwarded !== undefined) return false
  const realIp = ctx.req.headers['x-real-ip']
  if (typeof realIp === 'string' && !LOOPBACK_IPS.has(realIp.trim())) return false
  const xff = ctx.req.headers['x-forwarded-for']
  if (typeof xff === 'string') {
    const hops = xff
      .split(',')
      .map((entry) => entry.trim())
      .filter(Boolean)
    if (hops.length > 0 && !hops.every((ip) => LOOPBACK_IPS.has(ip))) return false
  }
  return true
}

/**
 * Safe basename for materializing an attachment to open in a system desktop app,
 * or null if its extension or verified content is not desktop-openable.
 */
export function safeDesktopFilename(file: Pick<TeamFile, 'name' | 'type'>): string | null {
  const raw = file.name
  if (isDenied(raw)) return null
  const base = (raw.split(/[\\/]/).pop() ?? '')
    .replace(/[\p{Cc}\p{Bidi_Control}]/gu, '')
    .replace(/^[\s.-]+/, '')
    .trim()
  let ext = extname(base).toLowerCase()
  let candidate = base
  if (!ext) {
    const inferred = MIME_TO_EXT[file.type]
    if (!inferred) return null
    ext = inferred
    candidate = `${candidate || 'file'}${ext}`
  }
  if (!DESKTOP_FILE_EXTENSIONS.has(ext)) return null
  const allowedMimes = VERIFIED_EXT_MIMES[ext]
  if (allowedMimes && !allowedMimes.includes(file.type)) return null
  let stem = candidate.slice(0, candidate.length - ext.length).trim()
  if (!stem) stem = 'file'
  const maxStem = 200 - ext.length
  if ([...stem].length > maxStem) stem = [...stem].slice(0, maxStem).join('')
  const clean = `${stem}${ext}`
  if (clean === '.' || clean === '..' || isDenied(clean)) return null
  return clean
}

async function ensurePrivateDir(path: string): Promise<void> {
  try {
    const info = await lstat(path)
    if (info.isSymbolicLink() || !info.isDirectory())
      throw new HttpError(403, 'Refusing to open through an unsafe path.')
    if ((info.mode & 0o777) !== 0o700) await chmod(path, 0o700)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    await mkdir(path, { recursive: true, mode: 0o700 })
  }
}

async function pruneOpenedCache(openedRoot: string, keepId: string): Promise<void> {
  try {
    const names = await readdir(openedRoot)
    if (names.length <= MAX_OPENED_CACHE) return
    const entries = await Promise.all(
      names
        .filter((name) => name !== keepId)
        .map(async (name) => {
          const full = join(openedRoot, name)
          const info = await lstat(full).catch(() => null)
          return info ? { full, mtimeMs: info.mtimeMs } : null
        }),
    )
    const stale = entries
      .filter((entry): entry is { full: string; mtimeMs: number } => entry !== null)
      .sort((a, b) => a.mtimeMs - b.mtimeMs)
      .slice(0, Math.max(0, names.length - MAX_OPENED_CACHE))
    await Promise.all(stale.map((entry) => rm(entry.full, { recursive: true, force: true })))
  } catch {
    /* Best-effort cache pruning never fails an open. */
  }
}

async function materializeOpenedFile(
  dir: string,
  row: { file: TeamFile; hash: string; path: string },
  safeName: string,
): Promise<string> {
  const openedRoot = join(dir, 'opened')
  await ensurePrivateDir(openedRoot)
  const fileDir = join(openedRoot, row.file.id)
  await ensurePrivateDir(fileDir)
  const target = join(fileDir, safeName)
  if (dirname(resolve(target)) !== resolve(fileDir))
    throw new HttpError(403, 'Refusing to open outside the attachment folder.')

  const existing = await lstat(target).catch(() => null)
  if (existing?.isSymbolicLink()) {
    await unlink(target)
  } else if (existing?.isFile() && existing.size === row.file.size) {
    const cached = await readFile(target).catch(() => null)
    if (cached && sha256(cached) === row.hash) {
      if ((existing.mode & 0o777) !== 0o600) await chmod(target, 0o600)
      const now = new Date()
      await utimes(target, now, now).catch(() => {})
      await utimes(fileDir, now, now).catch(() => {})
      const realTarget = realpathSync(target)
      const realDir = realpathSync(fileDir)
      if (dirname(realTarget) !== realDir)
        throw new HttpError(403, 'Refusing to open outside the attachment folder.')
      return realTarget
    }
  }

  const bytes = await readFile(row.path)
  if (sha256(bytes) !== row.hash) throw new HttpError(404, 'Attachment not found.')
  const tmp = join(fileDir, `.${randomUUID()}.tmp`)
  const handle = await open(tmp, 'wx', 0o600)
  try {
    await handle.writeFile(bytes)
    await handle.sync()
  } catch (error) {
    await handle.close().catch(() => {})
    await unlink(tmp).catch(() => {})
    throw error
  }
  await handle.close()
  try {
    await rename(tmp, target)
  } catch (error) {
    await unlink(tmp).catch(() => {})
    throw error
  }
  const realTarget = realpathSync(target)
  const realDir = realpathSync(fileDir)
  if (dirname(realTarget) !== realDir)
    throw new HttpError(403, 'Refusing to open outside the attachment folder.')
  void pruneOpenedCache(openedRoot, row.file.id)
  return realTarget
}

function filename(raw: string) {
  const base = raw.split(/[\\/]/).pop() ?? ''
  const name = base.replace(/[\p{Cc}\p{Bidi_Control}]/gu, '').trim()
  return name && name !== '.' && name !== '..' ? [...name].slice(0, 255).join('') : 'file'
}

function disposition(inline: boolean, name: string) {
  const ascii = name.replace(/[^\x20-\x7e]|["\\]/g, '_')
  const header = `${inline ? 'inline' : 'attachment'}; filename="${ascii}"`
  if (ascii === name) return header
  const encoded = encodeURIComponent(name).replace(
    /['()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16)}`,
  )
  return header + "; filename*=UTF-8''" + encoded
}

// The browser can distinguish tracks in a verified container, never supply a response type.
function fileType(bytes: Buffer, name: string, claimed: string): string {
  const media = sniffMedia(bytes)
  if (media) return media.type
  const mime = claimed.split(';')[0].trim().toLowerCase()
  const capture = sniffCapture(bytes, name, mime === 'video/webm' ? 'audio/webm' : mime)
  if (capture?.kind === 'text') return 'text/plain'
  if (capture?.kind === 'audio') {
    if (capture.mime === 'audio/webm' && mime !== 'audio/webm') return 'video/webm'
    return capture.mime
  }
  if (bytes.subarray(4, 8).toString('latin1') === 'ftyp') {
    const brand = bytes.subarray(8, 12).toString('latin1')
    if (brand === 'qt  ') return 'video/quicktime'
    if (brand === 'M4A ' || brand === 'M4B ') return 'audio/mp4'
    if (/^(isom|iso[2-9]|mp4[12]|avc1|M4V )$/.test(brand))
      return mime === 'audio/mp4' ? 'audio/mp4' : 'video/mp4'
  }
  return DOWNLOAD
}

/** Mobile players probe the first bytes, then seek using open-ended or suffix ranges. */
function byteRange(header: string | undefined, size: number) {
  if (header === undefined) return { start: 0, end: size - 1 }
  const match = /^bytes=(\d*)-(\d*)$/i.exec(header)
  if (!match || (!match[1] && !match[2])) return null
  const start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]))
  const end = match[1] && match[2] ? Math.min(size - 1, Number(match[2])) : size - 1
  return start <= end ? { start, end } : null
}

async function send(ctx: RequestContext, file: TeamFile, path: string) {
  const { req, res, query } = ctx
  const { size, type, name } = file
  const range = byteRange(req.headers.range, size)
  res.setHeader('Cache-Control', 'private, no-store')
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin')
  res.setHeader('X-Content-Type-Options', 'nosniff')
  res.setHeader('Accept-Ranges', 'bytes')
  if (!range) {
    res.writeHead(416, { 'Content-Range': `bytes */${size}` })
    res.end()
    return RAW
  }
  const inline = type !== DOWNLOAD && query.get('download') !== '1'
  const pdf = type === 'application/pdf'
  const { start, end } = range
  res.setHeader('Content-Security-Policy', pdf ? PDF_CSP : IMAGE_CSP)
  res.setHeader('X-Frame-Options', 'SAMEORIGIN')
  res.setHeader('Content-Disposition', disposition(inline, name))
  res.setHeader('Content-Type', type === 'text/plain' ? 'text/plain; charset=utf-8' : type)
  res.setHeader('Content-Length', end - start + 1)
  if (req.headers.range) {
    res.statusCode = 206
    res.setHeader('Content-Range', `bytes ${start}-${end}/${size}`)
  }
  // Seeking often cancels the previous stream. Never send a JSON error after the headers.
  await pipeline(createReadStream(path, range), res).catch(() => res.destroy())
  return RAW
}

export function registerTeamFiles(
  router: Router,
  {
    dataDir,
    access,
    authorize,
    maxBytes = 10 * 1024 * 1024,
    hostName = 'local',
    launch,
  }: {
    dataDir: string
    access: RouteOptions
    authorize: (ctx: RequestContext) => string | Promise<string>
    maxBytes?: number
    hostName?: string
    launch?: typeof launchDocument
  },
) {
  const dir = join(dataDir, 'team-files')
  const route = '/api/projects/:id/team/files'
  const metadata = (id: string) => join(dir, `${id}.json`)

  // Only tiny, server-written records are read synchronously during chat send.
  function lookup(project: string, id: string) {
    if (typeof id !== 'string' || !FILE_ID.test(id)) return null
    if (!lstatSync(metadata(id), { throwIfNoEntry: false })?.isFile()) return null
    const row = JSON.parse(readFileSync(metadata(id), 'utf8')) as {
      project: string
      author: string
      hash: string
      file: TeamFile
    }
    if (row.project !== project || row.file.id !== id || !isBlobHash(row.hash)) return null
    const path = blobPath(dir, row.hash)
    const info = lstatSync(path, { throwIfNoEntry: false })
    if (!info?.isFile() || info.size !== row.file.size) return null
    return { file: row.file, author: row.author, hash: row.hash, path }
  }

  function attachments(project: string, author: string, ids: string[]): TeamFile[] {
    if (!Array.isArray(ids) || ids.length > MAX_ATTACHMENTS)
      throw new HttpError(422, `Attach up to ${MAX_ATTACHMENTS} files per message.`)
    return [...new Set(ids)].map((id) => {
      const row = lookup(project, id)
      if (!row || row.author !== author)
        throw new HttpError(422, 'An attachment is unavailable. Upload it again.')
      return row.file
    })
  }

  router.on(
    'POST',
    route,
    async (ctx) => {
      const author = await authorize(ctx)
      const { file } = await readUploadForm(
        ctx.req,
        maxBytes,
        () => new HttpError(413, `Choose a file of ${maxBytes} bytes or less.`),
      )
      if (!file.size) throw new HttpError(400, 'That file is empty.')
      const bytes = Buffer.from(await file.arrayBuffer())
      const name = filename(file.name)
      const type = fileType(bytes, name, file.type)
      const result: TeamFile = { id: randomUUID(), name, size: bytes.length, type }
      const hash = await putOriginal(dir, bytes)
      const row = { project: ctx.params.id, author, hash, file: result }
      await writeFile(metadata(result.id), JSON.stringify(row), { mode: 0o600, flag: 'wx' })
      return result
    },
    access,
  )

  router.on(
    'GET',
    `${route}/:fileId`,
    async (ctx) => {
      await authorize(ctx)
      const row = lookup(ctx.params.id, ctx.params.fileId)
      if (!row) throw new HttpError(404, 'Attachment not found.')
      return send(ctx, row.file, row.path)
    },
    access,
  )

  router.on(
    'POST',
    `${route}/:fileId/open-in-app`,
    async (ctx) => {
      if (!isLocalDesktopRequest(ctx))
        throw new HttpError(
          403,
          'Opening in a desktop app is only available when viewing Aico directly on this computer.',
        )
      await authorize(ctx)
      const row = lookup(ctx.params.id, ctx.params.fileId)
      if (!row) throw new HttpError(404, 'Attachment not found.')
      const safeName = safeDesktopFilename(row.file)
      if (!safeName)
        throw new HttpError(
          415,
          'This file can’t be opened in a desktop app. Open it in the browser or use Download.',
        )
      const materialized = await materializeOpenedFile(dir, row, safeName)
      try {
        const verified = desktopFile(hostName, materialized)
        if (!verified || verified.path !== materialized)
          throw new HttpError(
            415,
            'This file can’t be opened in a desktop app. Open it in the browser or use Download.',
          )
        await (launch ?? launchDocument)(verified.path)
        return { host: hostName }
      } catch (error) {
        throw translate(error)
      }
    },
    { ownerOnly: true },
  )

  return { attachments }
}
