// Project chat keeps its own private files. Only the public description goes into a message.
import { randomUUID } from 'node:crypto'
import { createReadStream, lstatSync, readFileSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { blobPath, isBlobHash, putOriginal } from '@aico/notes/blobs'
import { sniffCapture } from '@aico/notes/capture-files'
import { IMAGE_CSP, PDF_CSP, sniffMedia } from './design-render'
import { RAW, type RequestContext, type RouteOptions, type Router } from './http'
import { HttpError } from './tether'
import { readUploadForm } from './uploads'

export type TeamFile = { id: string; name: string; size: number; type: string }

const FILE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const MAX_ATTACHMENTS = 8
const DOWNLOAD = 'application/octet-stream'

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
  }: {
    dataDir: string
    access: RouteOptions
    authorize: (ctx: RequestContext) => string
    maxBytes?: number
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
    return { file: row.file, author: row.author, path }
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
      const author = authorize(ctx)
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
    (ctx) => {
      authorize(ctx)
      const row = lookup(ctx.params.id, ctx.params.fileId)
      if (!row) throw new HttpError(404, 'Attachment not found.')
      return send(ctx, row.file, row.path)
    },
    access,
  )

  return { attachments }
}
