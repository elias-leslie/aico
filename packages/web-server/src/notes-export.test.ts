import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { NotesStore, notesDbPath } from '@aico/notes/db'
import type { ExportConfig } from '@aico/notes/export'
import { afterEach, describe, expect, it } from 'vitest'
import { Router } from './http'
import { registerExportRoutes } from './notes-export'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

async function withRoute(
  config: { export: ExportConfig; dataDir: string },
  peers: { name: string; state: string }[],
  work: (url: string) => Promise<void>,
): Promise<void> {
  const router = new Router()
  registerExportRoutes(router, config, {
    status: () => peers as never,
  })
  const server = createServer((req, res) => {
    void router.handle(req, res, new URL(req.url ?? '/', 'http://127.0.0.1'))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as { port: number }
  try {
    await work(`http://127.0.0.1:${port}`)
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
}

describe('POST /api/export/notes', () => {
  it('returns 200 skipped when deferring to a linked peer, and 503 no-login when forced without a Drive token', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'aico-export-route-'))
    dirs.push(dir)
    const store = new NotesStore(notesDbPath(dir), { hostName: 'here' })
    store.notes.create({ title: 'Test note', body: 'hello' })
    store.close()
    const exportConfig: ExportConfig = {
      stagingDir: join(dir, 'staging'),
      rcloneConfig: join(dir, 'missing.conf'),
      rclonePath: '/usr/bin/rclone',
      remote: 'aico-notes-drive',
      folder: 'SummitFlow-Notes',
      deferTo: 'gem',
    }
    await withRoute(
      { export: exportConfig, dataDir: dir },
      [{ name: 'gem', state: 'ok' }],
      async (url) => {
        const skipped = await fetch(`${url}/api/export/notes`, { method: 'POST' })
        expect(skipped.status).toBe(200)
        expect(await skipped.json()).toMatchObject({ status: 'skipped' })

        const forced = await fetch(`${url}/api/export/notes`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ force: true }),
        })
        expect(forced.status).toBe(503)
        expect(await forced.json()).toMatchObject({ status: 'no-login', notes: 1 })
      },
    )
  })
})
