import { once } from 'node:events'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { Router } from './http'
import { plainText, recordData } from './project-record-format'
import { readTeamDriveFolder, registerTeamDrive } from './team-drive'
import { guestPreset } from './team-presets'
import { readTeamReviewSites } from './team-review-sites'
import { HttpError } from './tether'

function fixture() {
  const home = mkdtempSync(join(tmpdir(), 'aico-team-drive-'))
  const config = join(home, '.config/aico')
  mkdirSync(config, { recursive: true })
  const file = join(config, 'team-drive.json')
  onTestFinished(() => rmSync(home, { recursive: true, force: true }))
  return {
    home,
    file,
    write: (projects: unknown) =>
      writeFileSync(file, JSON.stringify({ projects }), { mode: 0o600 }),
  }
}

it('exposes only the configured project folder after checking the current audience', async () => {
  const { home, write } = fixture()
  vi.stubEnv('HOME', home)
  onTestFinished(() => {
    vi.unstubAllEnvs()
  })
  const router = new Router()
  registerTeamDrive(router, (ctx) => {
    if (ctx.params.id !== 'app') throw new HttpError(403, 'Not a member')
    if (ctx.query.get('roomId') !== 'room') throw new HttpError(409, 'Audience changed')
  })
  const server = createServer((req, res) => {
    void router.handle(req, res, new URL(req.url!, 'http://localhost'))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  onTestFinished(() => {
    server.close()
  })
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/projects`
  const read = (path: string) => fetch(base + path)
  write({ app: { folderId: '1folder-A' }, other: { folderId: '1folder-B' } })
  expect((await read('/other/team/drive?roomId=room')).status).toBe(403)
  expect((await read('/app/team/drive?roomId=old')).status).toBe(409)
  const response = await read('/app/team/drive?roomId=room')
  expect(response.headers.get('cache-control')).toBe('no-store')
  expect(await response.json()).toEqual({ folderId: '1folder-A' })
  write({ app: { folderId: '1folder-C' } })
  expect(await (await read('/app/team/drive?roomId=room')).json()).toEqual({
    folderId: '1folder-C',
  })
})

it('refreshes hosted presets without changing a release or overriding local settings', () => {
  const { home, write } = fixture()
  vi.stubEnv('HOME', home)
  onTestFinished(() => {
    vi.unstubAllEnvs()
  })
  const root = join(home, '.local/lib/aico/ops')
  mkdirSync(join(root, 'team'), { recursive: true })
  const save = (file: string, data: unknown) =>
    writeFileSync(join(root, file), JSON.stringify(data), { mode: 0o600 })
  const folder = (folderId: string) => ({ projects: { app: { folderId } } })
  save('team/context.json', { project: 'app' })
  save('team/team-drive.json', folder('original'))
  expect(readTeamDriveFolder('app')).toBe('original')
  const sites = [{ name: 'Preview', origin: 'https://preview.example.org' }]
  const relay = { projects: { app: { origin: 'https://relay.example.org', repoId: 75 } } }
  const presets = {
    'team-drive': folder('updated'),
    'review-sites': { projects: { app: sites } },
    'team-relay': relay,
  }
  const deliver = (p: object, project = 'app') => save('.hosted-team.json', { project, presets: p })
  deliver(presets)
  expect(readTeamDriveFolder('app')).toBe('updated')
  expect(readTeamReviewSites('app')).toEqual(sites)
  expect(guestPreset('team-relay')).toBe(JSON.stringify(relay))
  deliver({})
  expect(readTeamDriveFolder('app')).toBeNull()
  deliver(presets, 'other')
  expect(readTeamDriveFolder('app')).toBeNull()
  deliver({ 'team-drive': { projects: { other: { folderId: 'private' } } } })
  expect(readTeamDriveFolder('other')).toBeNull()
  deliver(presets)
  write({ app: { folderId: 'local' } })
  expect(readTeamDriveFolder('app')).toBe('local')
  chmodSync(join(root, '.hosted-team.json'), 0o666)
  expect(readTeamReviewSites('app')).toEqual([])
  expect(readTeamDriveFolder('app')).toBe('local')
})

it('fails closed on missing, malformed, writable, linked or secret-looking folder settings', () => {
  const { file, write } = fixture()
  expect(readTeamDriveFolder('app', file)).toBeNull()
  for (const folderId of [
    'https://drive.google.com/drive/folders/1folder',
    '../1folder',
    '1folder?resourcekey=private',
    'root',
    'ghp_' + 'x'.repeat(35),
    '',
    null,
  ]) {
    write({ app: { folderId } })
    expect(readTeamDriveFolder('app', file)).toBeNull()
  }
  write({ app: { folderId: '1folder', token: 'extra' } })
  expect(readTeamDriveFolder('app', file)).toBeNull()
  writeFileSync(file, '{')
  expect(readTeamDriveFolder('app', file)).toBeNull()
  write({ app: { folderId: '1folder' } })
  expect(readTeamDriveFolder('constructor', file)).toBeNull()
  symlinkSync(file, file + '.link')
  expect(readTeamDriveFolder('app', file + '.link')).toBeNull()
  chmodSync(file, 0o662)
  expect(readTeamDriveFolder('app', file)).toBeNull()
})

it('accepts the Drive picker URL on signed v1 peers without relaxing secret or query checks', () => {
  // Same expected wire URL as TeamDrive.test.tsx, without a server import of UI code.
  const text =
    'https://docs.google.com/document/d/%31p9yVcSz62YW7rBf%4d4q85G8xTWtPQkRd%66AmN_LD0uZos/edit'
  expect(() => plainText(decodeURIComponent(text))).toThrow()
  expect(() => plainText(text + '?resourcekey=private')).toThrow()
  expect(() => plainText(text)).not.toThrow()
  const data = { text, notify: [], files: [] }
  expect(recordData('message', data)).toEqual(data)
})
