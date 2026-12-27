import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { config } from './backup-plan'
import { previewPoints, retentionLines, retentionPreview } from './backup-retention-preview'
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
  cfg.btrbkConfig = join(root, 'btrbk.conf')
  writeFileSync(cfg.btrbkConfig, cfg.retention.btrbk.join('\n'))
  cfg.drive = {
    ...Object.values(cfg.driveClients)[0],
    repository: 'rclone:mock:folder',
    rcloneConfig: join(root, 'fixture'),
  }
  writeFileSync(cfg.drive.rcloneConfig, 'fixture-only', { mode: 0o600 })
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
    policy: { recentHours: 48, daily: 14 },
    configuredPolicy: { recentHours: 0, daily: 7 },
    meetsPreview: false,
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
  expect(retentionLines(report)).toContain('Scheduled retention · latest copy, 7 daily')
  expect(retentionLines(report)).toContain('Proposed retention · all copies for 48 hours, 14 daily')
})

it('reads the actual native rules and refuses stale, ambiguous or missing settings', async () => {
  const { rt, run } = fixture()
  const read = () => retentionPreview(rt, 'native', 'srv-workspaces', [point(1)])
  const { btrbkConfig, retention } = rt.cfg
  for (const extra of ['target_preserve 1d', 'include other.conf']) {
    writeFileSync(btrbkConfig, [...retention.btrbk, extra].join('\n'))
    expect((await read()).configuredPolicy).toBeNull()
  }
  writeFileSync(btrbkConfig, 'target_preserve_min 2d\ntarget_preserve 14d')
  expect((await read()).meetsPreview).toBeNull()
  retention.btrbk = ['target_preserve_min 2d', 'target_preserve 14d']
  expect(await read()).toMatchObject({
    configuredPolicy: { recentHours: 48, daily: 14 },
    meetsPreview: true,
  })
  rmSync(btrbkConfig)
  expect(retentionLines(await read())).toContain('Scheduled retention · unknown')
  expect(run).not.toHaveBeenCalled()
})

it('separates the Drive proposal from the qualified scheduled writer settings', async () => {
  const { rt, run } = fixture()
  const read = () => retentionPreview(rt, 'drive', 'workspaces', [])
  rt.cfg.drive!.pruneQualified = true
  expect(await read()).toMatchObject({
    policy: { daily: 30, weekly: 12, monthly: 12 },
    configuredPolicy: { daily: 7, weekly: 4, monthly: 3 },
    meetsPreview: false,
  })
  Object.assign(rt.cfg.retention.drive, { daily: 30, weekly: 12, monthly: 12 })
  expect((await read()).meetsPreview).toBe(true)
  rt.cfg.retention.drive.monthly = Number.NaN
  expect((await read()).configuredPolicy).toBeNull()
  rt.cfg.retention.drive.monthly = 12
  rt.cfg.drive!.pruneQualified = false
  expect(await read()).toMatchObject({ configuredPolicy: null, meetsPreview: null })
  expect(run).not.toHaveBeenCalled()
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
  const view = await retentionPreview(
    rt,
    'drive',
    'workspaces',
    Array.from({ length: 8 }, (_, n) => point(n * 24)),
  )
  expect(view.capacity).toEqual({ totalBytes: 5000, freeBytes: 1500 })
  expect(view.growth).toMatchObject({
    samples: 7,
    packedBytes: 2450,
    projectionDays: 365,
    projectedAddedBytes: 127750,
  })
  expect(view.reclaimableBytes).toBeNull()
  expect(view.warnings.join(' ')).toMatch(/exceeds current free space/)
})

it('uses one read-only inventory for the whole local Drive repository and discards token refreshes', async () => {
  const { rt, cli, log, run } = fixture()
  const original = rt.cfg.drive!.rcloneConfig
  const inventory = Array.from({ length: 8 }, (_, n) => point(n * 24))
  inventory.push(point(1, 'b', ['/sensitive-directory']))
  vi.useFakeTimers({ toFake: ['Date'], now })
  let temporary = ''
  run.mockImplementation(async (args, options) => {
    const copy = options?.env?.RCLONE_CONFIG
    if (!copy || copy === original) throw new Error('Expected an isolated config')
    if (args[0] === 'restic') {
      temporary = copy
      expect(statSync(copy).mode & 0o777).toBe(0o600)
      expect(readFileSync(copy, 'utf8')).toBe('fixture-only')
      writeFileSync(copy, 'fixture-refresh')
      return ok(inventory)
    }
    expect(copy).toBe(temporary)
    expect(readFileSync(copy, 'utf8')).toBe('fixture-refresh')
    return ok({ total: 500000, free: 300000 })
  })
  try {
    expect(await cli(['--all', '--target', 'drive', '--json'])).toBe(0)
  } finally {
    vi.useRealTimers()
  }
  expect(run).toHaveBeenCalledTimes(2)
  expect(run.mock.calls[0][0].slice(-3)).toEqual(['--no-lock', '--no-cache', 'snapshots'])
  expect(run.mock.calls[1][0]).toEqual(['rclone', 'about', 'mock:', '--json'])
  expect(existsSync(temporary)).toBe(false)
  expect(readFileSync(original, 'utf8')).toBe('fixture-only')
  const text = log.mock.calls[0][0]
  expect(text).not.toMatch(/fixture|sensitive-directory/)
  expect(JSON.parse(text)).toMatchObject({
    scope: 'repository',
    source: null,
    repositoryOwner: rt.cfg.workstation,
    dryRun: true,
    count: 9,
    kept: 9,
    outsidePolicy: 0,
    points: [],
    growth: { samples: 8, packedBytes: 2800, projectionDays: 365, projectedAddedBytes: 146000 },
    capacity: { totalBytes: 500000, freeBytes: 300000 },
  })
})

it('rejects an incomplete preview or a different target, hides raw output and cleans up on failure', async () => {
  const { cli, run, log } = fixture()
  await expect(cli(['--all', '--target', 'append'])).rejects.toThrow(/--target drive/)
  await expect(cli(['workspaces', '--all'])).rejects.toThrow(/cannot change/)
  expect(run).not.toHaveBeenCalled()
  run.mockResolvedValueOnce({ code: 0, out: 'partial fixture data', err: 'fixture error' })
  await expect(cli(['--all', '--target', 'drive'])).rejects.toThrow(
    /^The repository returned an incomplete snapshot list\.$/,
  )
  const copy = run.mock.calls[0][1]?.env?.RCLONE_CONFIG
  expect(copy).toBeTruthy()
  expect(existsSync(copy!)).toBe(false)
  run.mockResolvedValueOnce(ok([null, point(1)]))
  await expect(cli(['--all'])).rejects.toThrow(/incomplete snapshot list/)
  expect(log).not.toHaveBeenCalled()
})

it('requires real measurements across the entire sample and accounts for leap years and weekly tiers', async () => {
  const { rt, run } = fixture()
  run.mockResolvedValue(ok({ free: 1500 }))
  const sparse = await retentionPreview(rt, 'drive', '--all', [point(1), point(2), point(168)])
  expect(sparse.growth.projectedAddedBytes).toBeNull()
  const leap = await retentionPreview(
    { ...rt, now: () => new Date('2027-12-17T20:00:00Z') },
    'drive',
    '--all',
    [],
  )
  expect(leap.growth.projectionDays).toBe(366)
  const append = await retentionPreview(
    rt,
    'append',
    'workspace',
    Array.from({ length: 8 }, (_, n) => point(n * 24)),
  )
  expect(append.growth).toMatchObject({ projectionDays: 84, projectedAddedBytes: 29400 })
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
