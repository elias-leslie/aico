import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtempSync, rmSync, statSync, unlinkSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { blobPath, sha256 } from '@aico/notes/blobs'
import { expect, it, onTestFinished } from 'vitest'
import { type RequestContext, Router } from './http'
import { registerTeamFiles, type TeamFile } from './team-files'
import { HttpError } from './tether'
import { canAccessProject, type RequestUser, resolvePermissions } from './users'

const author = 'private-member-1'
const png = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex')
const mp4 = Buffer.from('000000106674797069736f6d00000000', 'hex')

async function fixture() {
  const dataDir = mkdtempSync(join(tmpdir(), 'aico-team-files-'))
  const user: RequestUser = {
    role: 'collaborator',
    multiUser: true,
    mode: 'cloudflare-access',
    name: 'Member',
    email: 'member@example.com',
    permissions: resolvePermissions('collaborator', { projects: ['app', 'other'] }),
  }
  let member = author
  const options = {
    access: { collaborator: true },
    dataDir,
    maxBytes: 256,
    authorize(ctx: RequestContext) {
      if (!member || !canAccessProject(ctx.user, ctx.params.id)) throw new HttpError(403, 'Denied')
      return member
    },
  }
  const router = new Router()
  const { attachments } = registerTeamFiles(router, options)
  const server = createServer((req, res) => {
    void router.handle(req, res, new URL(req.url ?? '/', 'http://localhost'), user)
  })
  await once(server.listen(0, '127.0.0.1'), 'listening')
  onTestFinished(async () => {
    server.closeAllConnections()
    await new Promise<void>((resolve) => server.close(() => resolve()))
    rmSync(dataDir, { recursive: true, force: true })
  })
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/projects/app/team/files`
  function post(data: string | Buffer, name: string, type = '') {
    const body = new FormData()
    body.append('file', new Blob([data], { type }), name)
    body.append('author', 'forged')
    body.append('project', 'other')
    return fetch(base, { method: 'POST', body })
  }
  async function upload(data: string | Buffer, name: string, type = '') {
    const response = await post(data, name, type)
    expect(response.status).toBe(200)
    return (await response.json()) as TeamFile
  }
  return {
    base,
    attachments,
    options,
    post,
    upload,
    as: (id: string) => {
      member = id
    },
  }
}

it('keeps the upload private, reopens it after restart and checks project and author on send', async () => {
  const { upload, base, as, options } = await fixture()
  const file = await upload(png, '../café.png', 'text/html')
  expect(file).toEqual({
    id: expect.stringMatching(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    ),
    name: 'café.png',
    size: png.length,
    type: 'image/png',
  })
  const dir = join(options.dataDir, 'team-files')
  const path = blobPath(dir, sha256(png))
  for (const target of [dir, path, join(dir, file.id + '.json')])
    expect(statSync(target).mode & 0o077).toBe(0)

  const { attachments } = registerTeamFiles(new Router(), options)
  expect(attachments('app', author, [file.id])).toEqual([file])
  for (const [project, member, id] of [
    ['app', 'forged', file.id],
    ['other', author, file.id],
    ['app', author, randomUUID()],
    ['app', author, '../../outside'],
  ]) {
    expect(() => attachments(project, member, [id])).toThrow(
      expect.objectContaining({ status: 422 }),
    )
  }
  as('private-member-2')
  expect(() => attachments('app', 'private-member-2', [file.id])).toThrow(HttpError)
  const url = base + '/' + file.id
  const read = await fetch(url)
  expect(read.headers.get('content-type')).toBe('image/png')
  expect(read.headers.get('content-disposition')).toMatch(/^inline;.*caf%C3%A9.png/)
  expect(read.headers.get('cache-control')).toContain('no-store')
  expect(Buffer.from(await read.arrayBuffer())).toEqual(png)
  const save = await fetch(url + '?download=1')
  expect(save.headers.get('content-disposition')).toMatch(/^attachment;/)
  expect(Buffer.from(await save.arrayBuffer())).toEqual(png)
  expect((await fetch(url.replace('/app/', '/other/'))).status).toBe(404)
  expect((await fetch(url.replace('/app/', '/denied/'))).status).toBe(403)
  expect((await fetch(base + '/..%2Foutside')).status).toBe(404)

  unlinkSync(path)
  expect((await fetch(url)).status).toBe(404)
  expect(() => attachments('app', author, [file.id])).toThrow(HttpError)
})

it('reauthorizes before parsing uploads or serving even a partial download', async () => {
  const { upload, base, as } = await fixture()
  const { id } = await upload(png, 'shot.png')
  as('')
  expect((await fetch(base, { method: 'POST' })).status).toBe(403)
  expect((await fetch(base + '/' + id, { headers: { range: 'bytes=0-1' } })).status).toBe(403)
})

it('enforces the multipart file limit and requires a nonempty file', async () => {
  const { post, base } = await fixture()
  expect((await post(Buffer.alloc(256), 'ok.bin')).status).toBe(200)
  expect((await post(Buffer.alloc(257), 'large.bin')).status).toBe(413)
  expect((await post('', 'empty.txt')).status).toBe(400)
  expect((await fetch(base, { method: 'POST', body: new FormData() })).status).toBe(422)
})

it('resolves up to eight uploads in message order with separate IDs for identical bytes', async () => {
  const { upload, attachments } = await fixture()
  const files = []
  for (let i = 0; i < 8; i++) files.push(await upload('Hi', i + '.txt'))
  const ids = files.map(({ id }) => id)
  expect(attachments('app', author, [])).toEqual([])
  expect(attachments('app', author, ids)).toEqual(files)
  expect(() => attachments('app', author, [...ids, ids[0]])).toThrow(/8 files/)
})

it.each([
  ['report.pdf', '%PDF-1.7\n', '', 'application/pdf'],
  ['example.md', '<script>alert(1)</script>', 'text/html', 'text/plain'],
  ['memo.mp3', 'ID3recording', '', 'audio/mpeg'],
  ['clip.webm', Buffer.from('1a45dfa3', 'hex'), 'video/webm', 'video/webm'],
  ['voice.webm', Buffer.from('1a45dfa3', 'hex'), 'audio/webm', 'audio/webm'],
  ['recording.mov', Buffer.from('00000010667479707174202000000000', 'hex'), '', 'video/quicktime'],
])('serves verified %s inline', async (name, bytes, claim, expected) => {
  const { upload, base } = await fixture()
  const file = await upload(bytes, name, claim)
  expect(file.type).toBe(expected)
  const response = await fetch(base + '/' + file.id)
  expect(response.headers.get('content-type')?.split(';')[0]).toBe(expected)
  expect(response.headers.get('content-disposition')).toMatch(/^inline;/)
  expect(response.headers.get('x-content-type-options')).toBe('nosniff')
  expect(response.headers.get('content-security-policy')).toContain("frame-ancestors 'self'")
  expect(Buffer.from(await response.arrayBuffer())).toEqual(Buffer.from(bytes))
})

it.each([
  ['page.html', 'text/html', '<script>run()</script>'],
  ['drawing.svg', 'image/svg+xml', '<svg onload="run()"/>'],
  ['fake.png', 'image/png', '<html>'],
  ['fake.mp4', 'video/mp4', '<script>'],
  ['fake.txt', 'text/plain', Buffer.from([0xff, 0])],
  ['project.zip', 'application/zip', Buffer.from('504b0304', 'hex')],
])('only offers %s as a download', async (name, type, bytes) => {
  const { upload, base } = await fixture()
  const file = await upload(bytes, name, type)
  expect(file.type).toBe('application/octet-stream')
  const response = await fetch(base + '/' + file.id)
  expect(response.headers.get('content-disposition')).toMatch(/^attachment;/)
  expect(response.headers.get('content-type')).toBe('application/octet-stream')
  expect(response.headers.get('content-security-policy')).toContain('sandbox')
  expect(Buffer.from(await response.arrayBuffer())).toEqual(Buffer.from(bytes))
})

it('streams mobile media probes, seeks and suffix ranges and reports impossible offsets', async () => {
  const { upload, base } = await fixture()
  const file = await upload(mp4, 'movie.mp4', 'video/mp4')
  const get = (range: string) => fetch(base + '/' + file.id, { headers: { range } })
  for (const [range, start, end] of [
    ['bytes=0-1', 0, 1],
    ['bytes=5-', 5, 15],
    ['bytes=-4', 12, 15],
    ['bytes=8-99', 8, 15],
  ] as const) {
    const response = await get(range)
    expect(response.status).toBe(206)
    expect(response.headers.get('accept-ranges')).toBe('bytes')
    expect(response.headers.get('content-type')).toBe('video/mp4')
    expect(response.headers.get('content-range')).toBe(`bytes ${start}-${end}/16`)
    expect(response.headers.get('content-length')).toBe(String(end - start + 1))
    expect(Buffer.from(await response.arrayBuffer())).toEqual(mp4.subarray(start, end + 1))
  }
  for (const range of ['bytes=16-', 'bytes=8-3', 'bytes=-0', 'bytes=0-1,5-6']) {
    const response = await get(range)
    expect(response.status).toBe(416)
    expect(response.headers.get('content-range')).toBe('bytes */16')
    expect(await response.text()).toBe('')
  }
})
