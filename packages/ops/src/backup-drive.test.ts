import { expect, it, vi } from 'vitest'
import { backupJob, volumeJobs } from './backup-drive'
import { config, copyKey, emptyState } from './backup-plan'
import type { Runtime } from './backup-runtime'

const restic = vi.hoisted(() => vi.fn())
vi.mock('./backup-runtime', async (original) => ({
  ...(await original<typeof import('./backup-runtime')>()),
  restic,
}))

it('keeps a verified upload but reports a frozen volume past the Drive recovery window', async () => {
  const cfg = config({})
  const time = Date.parse('2026-12-25T14:00:00Z')
  const rt: Runtime = { cfg, now: () => new Date(time), run: vi.fn() }
  const state = emptyState()
  const dataAt = new Date(time - cfg.schedule.freshDriveHours * 3600000 - 1).toISOString()
  state.points = Object.values(cfg.subvolumes).map(({ mount }) => ({
    source: mount,
    snapshot: '/frozen' + mount,
    target: '/target' + mount,
    dataAt,
  }))
  const job = volumeJobs(cfg, state)[0]
  if (!job) throw new Error('Missing test volume')
  const snapshot = 'a'.repeat(64)
  restic.mockResolvedValue({
    code: 0,
    out: JSON.stringify({
      message_type: 'summary',
      snapshot_id: snapshot,
      total_bytes_processed: 1,
    }),
    err: '',
  })
  const copy = await backupJob(rt, state, job)
  expect(copy).toMatchObject({ snapshot, dataAt, copiedAt: new Date(time).toISOString() })
  expect(copy.error).toContain('outdated disk snapshot')
  state.copies[copyKey(job.id, 'drive')] = copy
  const fresh = await backupJob(rt, state, { ...job, dataAt: new Date(time).toISOString() })
  expect(fresh.error).toBeUndefined()
  expect((await backupJob(rt, state, { ...job, offline: true })).observed).toBe('offline')
  const invalid = await backupJob(rt, state, { ...job, dataAt: 'invalid' })
  expect(invalid.error).toContain('payload date')
  expect(invalid.snapshot).toBe(snapshot)
  expect(restic).toHaveBeenCalledTimes(2)
})
