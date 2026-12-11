// HTTP route for the nightly readable copy of the notes: `POST /api/export/notes`.
// Staging and Drive copy domain logic lives in `@aico/notes/export`.

import { execFile } from 'node:child_process'
import { join } from 'node:path'
import { notesDbPath } from '@aico/notes/db'
import {
  type ExportConfig,
  type ExportResult,
  type ExportStatus,
  type RcloneRun,
  runExport,
} from '@aico/notes/export'
import { RAW, type Router, sendJson } from './http'
import type { SyncLoop } from './sync/loop'

/** rclone as a child process, with no RCLONE_* settings from the environment so only the dedicated config applies. */
function rcloneRunner(path: string): (args: string[]) => Promise<RcloneRun> {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !name.startsWith('RCLONE_')),
  )
  return (args) =>
    new Promise((resolve) => {
      execFile(path, args, { env, maxBuffer: 16 << 20 }, (error, _stdout, stderr) => {
        if (!error) return resolve({ code: 0, stderr })
        const code = (error as NodeJS.ErrnoException).code
        resolve({
          code: typeof code === 'number' ? code : 1,
          stderr: typeof code === 'number' ? stderr : error.message,
        })
      })
    })
}

const STATUS_CODES: Record<ExportStatus, number> = {
  uploaded: 200,
  skipped: 200,
  'no-login': 503,
  failed: 502,
}

/**
 * `POST /api/export/notes` (`{force?: true}`): the nightly run, started by aico-jobs (job notes-export, whose
 * Status row shows the answer). Answers 200 for a copy or a skip, 503 when this host has no Drive login yet, 502
 * when rclone failed or the export stopped; `message` and `detail` say why.
 */
export function registerExportRoutes(
  router: Router,
  config: { export: ExportConfig; dataDir: string },
  loop: Pick<SyncLoop, 'status'>,
): void {
  let running = false
  const rclone = rcloneRunner(config.export.rclonePath)
  router.on('POST', '/api/export/notes', async (ctx) => {
    if (running) {
      sendJson(ctx.res, 409, { detail: 'An export is already running' })
      return RAW
    }
    const body = (await ctx.body()) as { force?: unknown } | undefined
    running = true
    try {
      const result = await runExport({
        config: config.export,
        notesDb: notesDbPath(config.dataDir),
        blobsDir: join(config.dataDir, 'blobs'),
        peers: () => loop.status().map(({ name, state }) => ({ name, state })),
        rclone,
        force: body?.force === true,
      }).catch((error: unknown): ExportResult => {
        console.error('[aico-web] notes export stopped:', error)
        return { status: 'failed', message: `The export stopped: ${(error as Error).message}` }
      })
      console.log(`[aico-web] notes export: ${result.status}: ${result.message}`)
      const status = STATUS_CODES[result.status]
      sendJson(ctx.res, status, status === 200 ? result : { ...result, detail: result.message })
      return RAW
    } finally {
      running = false
    }
  })
}
