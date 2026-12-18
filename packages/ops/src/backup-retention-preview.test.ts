import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { config } from './backup-plan'
import { previewPoints, retentionPreview } from './backup-retention-preview'
import * as runtime from './backup-runtime'
import { backups, holdsBackupLock } from './backups'

const roots: string[] = []
const now = new Date('2026-12-17T20:00:00Z')
afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  for (const p of roots.splice(0)) rmSync(p, { recursive: true, force: true })
})

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'retention-preview-'))
  roots.push(root)
  vi.stubEnv('XDG_RUNTIME_DIR', root)
  const cfg = config({})
  cfg.cacheDir = root
  cfg.nativeTarget = root
  cfg.drive = {
    ...Object.values(cfg.driveClients)[0],
    repository: 'rclone:mock:folder',
    rcloneConfig: join(root, 'fixture'),
  }
  const file = join(root, 'config.json')
  writeFileSync(file, JSON.stringify(cfg))
  const log = vi.spyOn(console, 'log').mockImplementation(() => {})
  const cli = (args: string[]) =>
    backups(['retention', ...args], {
      AICO_BACKUP_MACHINE: cfg.workstation,
      AICO_BACKUPS_CONFIG: file,
    })
  const run = vi.spyOn(runtime, 'execute').mockRejectedValue(new Error('Unexpected operation'))
  const rt = { cfg, run, now: () => now }
  return { rt, cli, log, run }
}

const point = (hours: number, hostname = 'a', paths = ['/workspace']) => ({
  time: new Date(now.getTime() - hours * 3_600_000).toISOString(),
  id: String(hours).padStart(64, '0'),
  paths,
  hostname,
  summary: { data_added_packed: 350, total_bytes_processed: 1e12 },
})
const ok = (value: unknown) => ({ code: 0, out: JSON.stringify(value), err: '' })

it('keeps all recent native captures, then the latest point on each of fourteen UTC days', async () => {
  const { rt } = fixture()
  const days = Array.from({ length: 15 }, (_, n) => point(n * 24)).reverse()
  const report = await retentionPreview(rt, 'native', 'srv-workspaces', [
    ...days,
    point(49),
    point(47),
    point(40),
  ])
  expect(report).toMatchObject({
    dryRun: true,
    count: 18,
    kept: 15,
    outsidePolicy: 3,
    reclaimableBytes: null,
  })
  expect(report.capacity?.totalBytes).toBeGreaterThan(0)
  expect(report.points.filter((p) => !p.keepFor.length).map((p) => p.id)).toEqual([
    point(48).id,
    point(49).id,
    point(336).id,
  ])
  expect(report.points[0].keepFor).toEqual(['recent', 'day'])
})

it('uses overlapping UTC buckets and protects distinct hosts and paths independently', () => {
  const points = [point(1), point(2), point(3, 'b'), point(4, 'a', ['/other']), point(5 * 24)]
  expect(previewPoints(points, 'drive', now.getTime()).map((p) => p.keepFor)).toEqual([
    ['day', 'week', 'month'],
    [],
    ['day', 'week', 'month'],
    ['day', 'week', 'month'],
    ['day', 'week'],
  ])
  expect(
    previewPoints([point(1), point(2), point(48), point(49)], 'append', now.getTime()).map(
      (p) => p.keepFor,
    ),
  ).toEqual([['hour', 'day', 'week'], ['hour'], ['day'], []])
})

it('uses packed bytes for growth only and reports a shortfall without promising reclaimed space', async () => {
  const { rt, run } = fixture()
  run.mockResolvedValueOnce(ok({ total: 5000, free: 1500 }))
  const view = await retentionPreview(rt, 'drive', 'workspaces', [point(1), point(2), point(168)])
  expect(view.capacity).toEqual({ totalBytes: 5000, freeBytes: 1500 })
  expect(view.growth).toMatchObject({ samples: 2, packedBytes: 700, projectedAddedBytes: 3000 })
  expect(view.reclaimableBytes).toBeNull()
  expect(view.warnings.join(' ')).toMatch(/exceeds current free space/)
})

it('uses the existing source tag and a read-only catalogue without taking or clearing locks', async () => {
  const { cli, log, run } = fixture()
  run
    .mockResolvedValueOnce(ok([point(1), point(2)]))
    .mockResolvedValueOnce({ code: 1, out: '', err: 'no quota access' })
  expect(await cli(['aico', '--json'])).toBe(0)
  expect(holdsBackupLock('retention')).toBe(false)
  const report = JSON.parse(log.mock.calls[0][0])
  expect(report).toMatchObject({
    target: 'drive',
    source: 'aico',
    capacity: null,
    dryRun: true,
    count: 2,
    kept: 1,
    outsidePolicy: 1,
  })
  expect(report.warnings.join(' ')).toMatch(/capacity was not checked/)
  expect(run.mock.calls[0][0].slice(-5)).toEqual([
    '--no-lock',
    '--no-cache',
    'snapshots',
    '--tag',
    'source:workspaces',
  ])
  expect(run.mock.calls[1][0]).toEqual(['rclone', 'about', 'mock:', '--json'])
  expect(run).toHaveBeenCalledTimes(2)
})

it('never unlocks on lock refusal, never runs an apply option and does not request a shell on CT 160', async () => {
  const { cli, run, log } = fixture()
  await expect(cli(['aico', '--apply'])).rejects.toThrow(/cannot change/)
  expect(run).not.toHaveBeenCalled()
  run.mockResolvedValueOnce({ code: 11, out: '', err: 'locked' })
  await expect(cli(['aico-test', '--target', 'append'])).rejects.toThrow(/exit 11/)
  expect(run).toHaveBeenCalledTimes(1)
  run.mockResolvedValueOnce(ok([point(1)]))
  await cli(['aico-test', '--target', 'append'])
  expect(run).toHaveBeenCalledTimes(2)
  expect(log.mock.calls[0][0]).toContain('capacity was not checked')
})

it('does not guess savings or project growth from logical sizes when storage metadata is incomplete', async () => {
  const { rt, run } = fixture()
  const incomplete = {
    ...point(1),
    summary: { data_added_packed: undefined, total_bytes_processed: 1e12 },
  }
  const report = await retentionPreview(rt, 'append', 'aico-test', [incomplete, point(200)])
  expect(report.capacity).toBeNull()
  expect(report.growth.projectedAddedBytes).toBeNull()
  expect(report.reclaimableBytes).toBeNull()
  expect(run).not.toHaveBeenCalled()
})

it('rolls over days, Monday weeks and months at UTC midnight across device time zones', () => {
  const times = [
    '2027-02-01T00:00:00+01:00',
    '2027-01-31T18:59:59-05:00',
    '2027-01-31T19:00:00-05:00',
  ]
  const midnight = Date.parse('2027-02-01T00:00:00Z')
  const points = times.map((time, index) => ({ ...point(index), time }))
  expect(previewPoints(points, 'drive', midnight).map((p) => [p.time, p.keepFor])).toEqual([
    [times[2], ['day', 'week', 'month']],
    [times[1], ['day', 'week', 'month']],
    [times[0], []],
  ])
})
