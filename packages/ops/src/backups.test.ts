import { createHash } from 'node:crypto'
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { drainOutbox, outboxDir, parseRow } from '@aico/status'
import { openDatabase, snapshotDatabase } from '@aico/store'
import { afterEach, expect, it, vi } from 'vitest'
import {
  backupJob,
  copiedDataTime,
  diskAway,
  hostReadsStoppedDisk,
  payloadTime,
  prepareFolder,
  volumeJobs,
} from './backup-drive'
import { observeExternal } from './backup-external'
import * as backupNative from './backup-native'
import {
  beginBootCapture,
  expiredCapture,
  nativeOperation,
  preserveNative,
  privateCoordinationVolume,
} from './backup-native'
import {
  backupRows,
  config,
  copyKey,
  emptyState,
  entries,
  entry,
  homePath,
  markUnplugged,
  migrated,
} from './backup-plan'
import {
  captureWorkspace,
  deleteWorkPoint,
  type RetentionView,
  retentionSelection,
  snapshotSweep,
} from './backup-retention'
import {
  copyRootAuth,
  excludesPath,
  failureReason,
  type Runtime,
  readState,
  restic,
  resticArgs,
  saveRun,
  saveState,
} from './backup-runtime'
import {
  nativePath,
  report,
  requestBackup,
  restoreFiles,
  runBackup,
  scheduledEntries,
  scratchDestination,
  snapshotLines,
  snapshotsFor,
  validateScheduledTarget,
} from './backups'

// Real native runs need root btrbk; a test can swap one run for its own.
vi.mock('./backup-native', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./backup-native')>()
  return { ...actual, nativeBackup: vi.fn(actual.nativeBackup) }
})

const dirs: string[] = []
const temp = () => {
  const p = mkdtempSync(join(tmpdir(), 'aico-backups-'))
  dirs.push(p)
  return p
}
afterEach(() => {
  for (const p of dirs.splice(0)) rmSync(p, { recursive: true, force: true })
})
const now = Date.parse('2026-11-04T20:00:00Z')
const cfg = () => {
  const c = config({})
  c.stateDir = temp()
  c.cacheDir = temp()
  c.rootCacheDir = temp()
  return c
}
const ok = (_argv: string[]) => Promise.resolve({ code: 0, out: '', err: '' })
it('migrates all 67 source records, both backend records and the three external checks, preserving paths and excludes', () => {
  expect(migrated.sources).toHaveLength(67)
  expect(migrated.backends).toHaveLength(2)
  expect(migrated.external).toHaveLength(3)
  expect(migrated.sources.find((s) => s.id === 'pve-ct-190-aico-data')?.path).toContain(
    'aico-snapshot',
  )
  const excludes = readFileSync(excludesPath(), 'utf8')
  for (const line of [
    'node_modules',
    '.venv',
    '/srv/workspaces/.snapshots',
    '/home/*/.summitflow/services',
    '.cache',
  ])
    expect(excludes.split('\n')).toContain(line)
  expect(config({}).retention.drive).toEqual({
    daily: 7,
    weekly: 4,
    monthly: 3,
    legacyDays: 30,
    legacyAfterGoodRuns: 3,
  })
})
it('plans host reads from verified frozen points at their real paths', async () => {
  const c = cfg(),
    s = emptyState()
  s.points = Object.values(c.subvolumes).map((spec) => ({
    source: spec.mount,
    snapshot: `/frozen${spec.mount}`,
    target: `/target${spec.mount}`,
    dataAt: new Date(now).toISOString(),
  }))
  const jobs = volumeJobs(c, s)
  expect(jobs.find((j) => j.id === 'workspaces')?.binds).toEqual([
    ['/frozen/srv/workspaces', '/srv/workspaces'],
  ])
  expect(jobs.find((j) => j.id === 'root')?.paths).toContain('/etc')
  const incomplete = { ...s, points: s.points.filter((p) => p.source !== '/home') }
  const partial = volumeJobs(c, incomplete)
  expect(partial.find((job) => job.id === 'workspaces')).toEqual(
    jobs.find((job) => job.id === 'workspaces'),
  )
  const missing = partial.find((job) => job.id === 'home')
  if (!missing) throw new Error('Missing input must be accounted for')
  const run = vi.fn()
  const result = await backupJob({ cfg: c, run, now: () => new Date(now) }, incomplete, missing)
  expect(result.error).toContain('No verified native snapshot')
  expect(run).not.toHaveBeenCalled()
})
it.each(['append', 'drive'] as const)(
  'keeps the last good %s copy and reports a failed database capture',
  async (target) => {
    const c = cfg()
    c.sqlite.stagingDir = temp()
    c.sqlite.otherDirs = []
    const state = emptyState()
    const source = 'aico-' + c.workstation
    const key = copyKey(source, target)
    const dataAt = new Date(now - 3600000).toISOString()
    state.copies[key] = { source, target, dataAt, snapshot: 'last' }
    const run = vi.fn()
    vi.stubEnv('AICO_DATA_DIR', temp())
    try {
      expect(
        await runBackup(
          { cfg: c, run, now: () => new Date(now) },
          state,
          target,
          c.workstation,
          false,
        ),
      ).toBe(false)
      expect(readState(c).copies[key]).toMatchObject({
        dataAt,
        snapshot: 'last',
        error: expect.stringContaining('No Aico databases'),
      })
      expect(run).not.toHaveBeenCalled()
    } finally {
      vi.unstubAllEnvs()
    }
  },
)
it('freshness uses saved payload age, even after a successful upload today', () => {
  const p = temp()
  writeFileSync(join(p, 'old.sql'), 'backup')
  const old = new Date(now - 5 * 86400000)
  utimesSync(join(p, 'old.sql'), old, old)
  expect(payloadTime(p)).toBe(old.toISOString())
  const dataAt = copiedDataTime(new Date(now).toISOString(), payloadTime(p))
  expect(dataAt).toBe(old.toISOString())
  const row = entry(
    'db',
    'Database',
    'drive',
    { source: 'db', target: 'drive', dataAt, attemptedAt: new Date(now).toISOString() },
    config({}),
    'test',
    now,
  )
  expect(row.state).toBe('warn')
  expect(row.meaning).toContain('5 days')
  writeFileSync(
    join(p, 'manifest.json'),
    JSON.stringify({ completed_at: new Date(now - 2 * 86400000).toISOString() }),
  )
  expect(payloadTime(p)).toBe(new Date(now - 2 * 86400000).toISOString())
})
it('never treats a failed run or a job timestamp as new restorable data', () => {
  const c = cfg(),
    s = emptyState()
  s.copies[copyKey('workspaces', 'drive')] = {
    source: 'workspaces',
    target: 'drive',
    dataAt: new Date(now - 5 * 86400000).toISOString(),
    error: 'Copy failed',
    attemptedAt: new Date(now).toISOString(),
  }
  const rows = backupRows(entries(s, c, c.workstation, now))
  expect(rows.every((r) => parseRow(r))).toBe(true)
  const aico = rows.find((r) => r.id.endsWith('/drive/aico'))
  expect(aico?.state).toBe('failed')
  expect(aico?.last_run).toBe(new Date(now - 5 * 86400000).toISOString())
  expect(rows.every((r) => r.actions?.every((a) => !a.owner_only))).toBe(true)
})
it('shows the T7 rows off while the drive is unplugged, never late or failed', () => {
  const c = cfg(),
    s = emptyState()
  s.copies[copyKey('/', 'native')] = {
    source: '/',
    target: 'native',
    dataAt: new Date(now - 30 * 3600000).toISOString(),
    error: 'The T7 Btrfs backup drive is not mounted.',
    attemptedAt: new Date(now).toISOString(),
  }
  const items = entries(s, c, c.workstation, now)
  markUnplugged(items, false)
  const native = items.filter((e) => e.target === 'native')
  expect(native.length).toBeGreaterThan(0)
  expect(native.every((e) => e.state === 'off' && e.nextRun === null)).toBe(true)
  expect(items.filter((e) => e.target !== 'native').every((e) => e.state !== 'off' || e.gone)).toBe(
    true,
  )
  const plugged = entries(s, c, c.workstation, now)
  markUnplugged(plugged, true)
  expect(plugged.some((e) => e.target === 'native' && e.state === 'failed')).toBe(true)
})
it('gets next-run and running state from the real scheduler; unavailable is unknown', async () => {
  const c = cfg(),
    s = emptyState()
  const run = vi.fn(async (_argv: string[]) => ({
    code: 0,
    out: JSON.stringify([
      {
        kind: 'backups-drive',
        state: { nextRun: Date.now(), leaseId: 'a', leaseExpires: Date.now() + 100000 },
      },
    ]),
    err: '',
  }))
  const before = Date.now()
  const list = await scheduledEntries(s, c, c.workstation, run)
  // A running job's due time is the one it started at; the row is due a period after now instead.
  const drive = list.find((r) => r.target === 'drive')
  expect(Date.parse(drive?.nextRun as string)).toBeLessThanOrEqual(
    Date.now() + c.schedule.runStuckHours * 3600000,
  )
  expect(Date.parse(drive?.nextRun as string)).toBeGreaterThanOrEqual(
    before + c.schedule.runStuckHours * 3600000,
  )
  expect(drive?.running).toBe(true)
  // Stuck past its limit: the rows stop being moved on, so a hung backup does read late.
  const stuck = Date.now() - (c.schedule.runStuckHours + 1) * 3600000
  const hung = await scheduledEntries(s, c, c.workstation, async () => ({
    code: 0,
    out: JSON.stringify([
      {
        kind: 'backups-drive',
        state: { nextRun: stuck, leaseId: 'a', leaseExpires: Date.now() + 100000 },
      },
    ]),
    err: '',
  }))
  expect(Date.parse(hung.find((r) => r.target === 'drive')?.nextRun as string)).toBeLessThan(
    Date.now(),
  )
  expect(list.find((r) => r.target === 'append')?.nextRun).toBeNull()
  const idleRun = async (_argv: string[]) => ({
    code: 0,
    out: JSON.stringify([
      { kind: 'backups-drive', state: { nextRun: now, leaseId: null, leaseExpires: null } },
    ]),
    err: '',
  })
  const idle = (await scheduledEntries(s, c, c.workstation, idleRun)).find(
    (r) => r.target === 'drive',
  )
  expect(idle?.nextRun).toBe(new Date(now).toISOString())
  expect(idle?.running).toBe(false)
})
const view = (id: string, hours: number, extra: Partial<RetentionView> = {}): RetentionView => ({
  id,
  name: null,
  project_id: 'aico',
  repo_root: '/some/project',
  scope_path: '/some/project',
  scope_type: 'project',
  scope_name: 'aico',
  snapshot_path: `/points/${id}`,
  branch: 'main',
  head_oid: 'a',
  head_ref: 'refs/heads/main',
  git_dir: '/some/project/.git',
  index_artifact_path: null,
  created_at: new Date(now - hours * 3600000).toISOString(),
  backend: 'btrfs',
  source: 'auto-periodic',
  last_restored_at: null,
  capture_root: '/some',
  project_relative_path: 'project',
  unfinished: false,
  ...extra,
})
it('keeps recent/hourly/daily points, pins, unclassified work, recovery copies, and every shared view hold', () => {
  const c = config({})
  const points = [
    view('latest', 1),
    view('recent', 5),
    view('hour', 10.1),
    view('same-hour', 10.2),
    view('day', 30),
    view('old', 200),
    view('pin', 200, { pin_reason: 'owner' }),
    view('unknown', 200, { unfinished: null }),
    view('recovery', 200, { recovery_copies: [{}] }),
    view('unfinished', 20, { unfinished: true }),
  ]
  expect(retentionSelection(points, c.retention.snapshot, now)).toEqual([
    '/points/old',
    '/points/same-hour',
  ])
  expect(
    retentionSelection(
      [...points, view('old', 200, { project_id: 'another', pin_reason: 'owner' })],
      c.retention.snapshot,
      now,
    ),
  ).not.toContain('/points/old')
})
it('disk pressure keeps only the newest few points plus held ones, and takes no new point', async () => {
  const c = config({})
  const points = [
    view('latest', 1),
    view('recent', 2),
    view('hour', 3),
    view('day', 30),
    view('old', 200),
    view('pin', 300, { pin_reason: 'owner' }),
  ]
  expect(c.retention.snapshot.pressureKeep).toBe(3)
  expect(retentionSelection(points, c.retention.snapshot, now, true)).toEqual([
    '/points/old',
    '/points/day',
  ])
  vi.stubEnv('HOME', mkdtempSync(join(tmpdir(), 'aico-pressure-')))
  const run = vi.fn(ok)
  expect(await snapshotSweep({ cfg: cfg(), run, now: () => new Date(now) }, true, true)).toBe(0)
  expect(run).not.toHaveBeenCalled()
  vi.unstubAllEnvs()
})
it('follows the hub inbox through alternate data, database and state roots', () => {
  expect(config({ XDG_STATE_HOME: '/state' }).privateCoordinationDir).toBe(
    '/state/aico-coordination',
  )
  const path = join(temp(), 'backups.json')
  const { privateCoordinationDir, ...legacy } = cfg()
  expect(privateCoordinationDir).toBeTruthy()
  writeFileSync(path, JSON.stringify(legacy))
  const env = { AICO_BACKUPS_CONFIG: path, AICO_WEB_DB: '/hub/web.db' }
  expect(config(env).privateCoordinationDir).toBe('/hub-coordination')
  expect(config({ ...env, AICO_DATA_DIR: '/data' }).privateCoordinationDir).toBe(
    '/data-coordination',
  )
})
it('recognizes only the private coordination volume with its own protected marker', () => {
  const c = cfg()
  const dir = temp()
  c.privateCoordinationDir = dir
  const marker = join(dir, '.nobackup')
  expect(privateCoordinationVolume(c, dir)).toBe(false)
  writeFileSync(marker, '', { mode: 0o600 })
  expect(privateCoordinationVolume(c, dir)).toBe(true)
  const other = temp()
  writeFileSync(join(other, '.nobackup'), '', { mode: 0o600 })
  expect(privateCoordinationVolume(c, other)).toBe(false)
  chmodSync(marker, 0o644)
  expect(privateCoordinationVolume(c, dir)).toBe(false)
  chmodSync(marker, 0o600)
  chmodSync(dir, 0o755)
  expect(privateCoordinationVolume(c, dir)).toBe(false)
  chmodSync(dir, 0o700)
  rmSync(marker)
  symlinkSync(join(other, '.nobackup'), marker)
  expect(privateCoordinationVolume(c, dir)).toBe(false)
})
it('retention safeguards keep unexpected large native expiry plans untouched', () => {
  const existing = Array.from({ length: 14 }, (_, i) => `home.${i}`)
  expect(preserveNative(existing, existing.slice(0, 2))).toBe(false)
  expect(preserveNative(existing, existing.slice(0, 8))).toBe(true)
})
it('restores only to a new scratch path, refusing traversal, symlinks and existing destinations', () => {
  const root = temp(),
    outside = temp()
  expect(scratchDestination(root, join(root, 'new'))).toBe(join(root, 'new'))
  for (const p of [root, outside, join(root, '..', 'escape')])
    expect(() => scratchDestination(root, p)).toThrow()
  symlinkSync(outside, join(root, 'link'))
  expect(() => scratchDestination(root, join(root, 'link', 'new'))).toThrow()
  mkdirSync(join(root, 'used'))
  expect(() => scratchDestination(root, join(root, 'used'))).toThrow()
})
it('maps a registered project back to its containing Drive snapshot, and refuses an unrelated snapshot', async () => {
  const c = cfg(),
    id = 'a'.repeat(64),
    run = vi.fn(async (_argv: string[]) => ({
      code: 0,
      out: JSON.stringify([{ id, time: new Date(now).toISOString(), paths: ['/srv/workspaces'] }]),
      err: '',
    })),
    rt: Runtime = { cfg: c, run, now: () => new Date(now) }
  expect(await snapshotsFor(rt, 'drive', 'aico')).toHaveLength(1)
  expect(run.mock.calls[0]?.[0]).toContain('source:workspaces')
  await expect(
    restoreFiles(
      rt,
      'drive',
      'aico',
      'b'.repeat(64),
      '/srv/workspaces/projects/aico',
      join(c.restoreRoot, 'unused'),
    ),
  ).rejects.toThrow('does not belong')
})
it('takes consistent copies of uncheckpointed SQLite WAL without changing the source schema', () => {
  const root = temp(),
    source = join(root, 'notes.db'),
    dest = join(root, 'snapshot.db')
  const db = openDatabase(source, ['CREATE TABLE notes (body TEXT)'])
  db.exec("INSERT INTO notes VALUES ('saved in WAL')")
  snapshotDatabase(source, dest)
  const copy = openDatabase(dest, ['CREATE TABLE notes (body TEXT)'])
  expect(copy.prepare('SELECT body FROM notes').get()?.body).toBe('saved in WAL')
  copy.close()
  expect(db.prepare('PRAGMA user_version').get()?.user_version).toBe(1)
  db.close()
})

it('the scheduled verification job can enter its standalone unit before disabling the old verification timer', () => {
  expect(() => validateScheduledTarget('verify')).not.toThrow()
  const jobs = JSON.parse(
    readFileSync(new URL('../../jobs/data/jobs.json', import.meta.url), 'utf8'),
  ) as { jobs: { kind: string; run: { command?: string[] } }[] }
  expect(jobs.jobs.find((j) => j.kind === 'backups-verify')?.run.command).toContain('verify')
})
it('Run now on gem selects its own append-only lease even with the workstation unavailable', async () => {
  const c = cfg(),
    run = vi.fn(async (_argv: string[]) => ({ code: 0, out: '', err: '' })),
    rt: Runtime = { cfg: c, run, now: () => new Date(now) }
  await requestBackup(rt, 'aico', 'append')
  expect(run.mock.calls[0]?.[0]).toEqual(['aico', 'jobs', 'run', 'backups-append-aico'])
})

it('migration does not call a newly uploaded stale folder fresh', () => {
  const c = cfg(),
    legacy = temp()
  c.legacyDriveState = legacy
  c.legacyHostState = temp()
  writeFileSync(
    join(legacy, 'state.json'),
    JSON.stringify({
      jobs: {
        'ominull-production-state': {
          time: new Date(now).toISOString(),
          snapshot_id: 'a'.repeat(64),
        },
      },
    }),
  )
  const imported = readState(c).copies[copyKey('ominull-production-state', 'drive')]
  expect(imported?.dataAt).toBeUndefined()
})
it('all aliases of one physical point share pinned and recovery holds', () => {
  const root = temp(),
    physical = join(root, 'physical'),
    alias = join(root, 'alias')
  mkdirSync(physical)
  symlinkSync(physical, alias)
  const old = view('old', 200, { snapshot_path: physical }),
    pinned = view('alias', 200, { snapshot_path: alias, pin_reason: 'owner' }),
    latest = view('latest', 1)
  expect(
    retentionSelection([latest, old, pinned], config({}).retention.snapshot, now),
  ).not.toContain(physical)
})
it('an independent guard cannot overwrite a concurrently completed data copy', async () => {
  const c = cfg(),
    old = emptyState()
  saveState(c, old)
  let finish: (value: { code: number; out: string; err: string }) => void = () => {}
  const waiting = new Promise<{ code: number; out: string; err: string }>((resolve) => {
    finish = resolve
  })
  const rt: Runtime = { cfg: c, run: () => waiting, now: () => new Date(now) }
  const running = runBackup(rt, old, 'guard', c.workstation, false)
  const fresh = readState(c)
  fresh.copies['drive/new'] = {
    source: 'new',
    target: 'drive',
    dataAt: new Date(now).toISOString(),
  }
  saveState(c, fresh)
  finish({ code: 0, out: '', err: '' })
  await running
  expect(readState(c).copies['drive/new']?.dataAt).toBe(new Date(now).toISOString())
})
it('Proxmox snapshots keep the restorable archive path instead of the source URI', async () => {
  const c = cfg(),
    id = 'a'.repeat(64),
    run = vi.fn(async (_argv: string[]) => ({
      code: 0,
      out: JSON.stringify([
        { id, time: new Date(now).toISOString(), paths: ['/files-lxc-190.tar'] },
      ]),
      err: '',
    })),
    rt: Runtime = { cfg: c, run, now: () => new Date(now) }
  expect((await snapshotsFor(rt, 'drive', 'pve-ct-190-aico-data'))[0]?.paths).toEqual([
    '/files-lxc-190.tar',
  ])
})
it('source refresh qualifies its previous generation only against a confirmed Drive copy', async () => {
  const owner = config({ AICO_BACKUP_MACHINE: 'aico' }),
    folder = temp(),
    source = 'ominull-production-state',
    completed = new Date(now - 3600000).toISOString()
  writeFileSync(
    join(folder, 'manifest.json'),
    JSON.stringify({
      completed_at: completed,
      source_id: source,
      backup_id: 'bkp-previous',
      sha256: 'b'.repeat(64),
    }),
  )
  const state = emptyState()
  state.copies[copyKey(source, 'drive')] = {
    source,
    target: 'drive',
    snapshot: 'a'.repeat(64),
    dataAt: completed,
    attemptedAt: completed,
    copiedAt: new Date(now - 1800000).toISOString(),
  } as (typeof state.copies)[string]
  const run = vi.fn(async (argv: string[]) => {
    const req = JSON.parse(argv.at(-1) as string)
    return {
      code: 0,
      out: JSON.stringify({
        status: 'skipped',
        reason: 'guest_stopped',
        source_id: source,
        backup_id: req.backup_id,
      }),
      err: '',
    }
  })
  const rt: Runtime = { cfg: owner, run, now: () => new Date(now) }
  await prepareFolder(rt, { id: source, paths: [folder], binds: [], dataAt: completed }, state)
  const req = JSON.parse(run.mock.calls[0]?.[0].at(-1) as string)
  expect(req.qualified_previous).toMatchObject({
    backup_id: 'bkp-previous',
    sha256: 'b'.repeat(64),
    snapshot_id: 'a'.repeat(64),
    repository_id: createHash('sha256').update(owner.driveClients.aico.repository).digest('hex'),
  })
})

it('the gem owner reports its sources and the workstation preserves their history without copying them', () => {
  const c = cfg(),
    s = emptyState()
  s.copies[copyKey(c.remoteSqlite.source, 'drive')] = {
    source: c.remoteSqlite.source,
    target: 'drive',
    dataAt: new Date(now).toISOString(),
    snapshot: 'a'.repeat(64),
  }
  const previous = structuredClone(s)
  expect(entries(s, c, c.workstation, now).some((e) => e.source === c.remoteSqlite.source)).toBe(
    false,
  )
  expect(s).toEqual(previous)
})
it('gem backs itself up to its own Drive repository with its own login, reported from gem', async () => {
  const c = config({ AICO_BACKUP_MACHINE: 'aico' })
  c.stateDir = temp()
  c.cacheDir = temp()
  c.rootCacheDir = temp()
  expect(c.drive?.repository).toBe('rclone:aico-notes-drive:SummitFlow-Aico-gem-backup')
  const drive = entries(emptyState(), c, 'aico', now).filter((e) => e.target === 'drive')
  expect(drive[0]).toMatchObject({ id: 'drive/aico-aico', name: 'Aico databases and photos' })
  // gem copies the machines on its own Proxmox host itself, so they stay safe with the workstation off.
  expect(new Set(drive.map((e) => e.source))).toEqual(
    new Set([
      'aico-aico',
      'pve-ct-190-aico-data',
      'pve-ct-191-jobinator-data',
      'pve-vm-210-dadbot-data',
      'pve-vm-180-app-recovery',
      'pve-vm-100-browser-state',
      'pve-cluster-config',
      'pve-host-files',
      'ominull-production-state',
    ]),
  )
  expect(drive.find((e) => e.source === 'pve-ct-191-jobinator-data')?.project).toBe(
    'jobinator-4000',
  )
  expect(
    entries(emptyState(), config({ AICO_BACKUP_MACHINE: 'davion-sidarli' }), 'aico', now).length,
  ).toBeLessThan(drive.length)
  // The workstation's Drive repository is not touched by gem's config, and gem's is not the workstation's.
  expect(config({ AICO_BACKUP_MACHINE: 'davion-sidarli' }).drive).toBeUndefined()
  const run = vi.fn(async (_argv: string[], _options?: { env?: NodeJS.ProcessEnv }) => ({
    code: 0,
    out: '[]',
    err: '',
  }))
  await restic({ cfg: c, run, now: () => new Date(now) }, 'drive', ['snapshots'])
  const argv = run.mock.calls[0]?.[0] as string[]
  expect(argv[argv.indexOf('--repo') + 1]).toBe(c.drive?.repository)
  expect(argv[argv.indexOf('--password-file') + 1]).toBe(homePath(c.drive?.passwordFile as string))
  expect(run.mock.calls[0]?.[1]?.env?.RCLONE_CONFIG).toBe(homePath(c.drive?.rcloneConfig as string))
})
it('a refreshed read-only runtime auth copy is replaced without changing its source', () => {
  const root = temp(),
    from = join(root, 'fixture'),
    to = join(root, 'runtime')
  writeFileSync(from, 'fixture only')
  copyRootAuth(from, to)
  chmodSync(to, 0o400)
  expect(() => copyRootAuth(from, to)).not.toThrow()
  expect(readFileSync(from, 'utf8')).toBe('fixture only')
})
it('the package proof starts before boot copying can change the package state', async () => {
  const c = cfg(),
    path = join(temp(), 'package-status')
  c.packageStatusPath = path
  writeFileSync(path, 'before')
  const run = vi.fn(async (_argv: string[]) => {
    writeFileSync(path, 'after')
    return { code: 0, out: '', err: '' }
  })
  const digest = await beginBootCapture({ cfg: c, run, now: () => new Date(now) }, 'fixture')
  expect(digest).toBe(createHash('sha256').update('before').digest('hex'))
})
it('a registered ordinary project without a manifest receives a first frozen view', async () => {
  const root = temp(),
    project = join(root, 'projects', 'ordinary'),
    catalogue = temp()
  mkdirSync(join(project, '.git'), { recursive: true })
  const all: { path: string; entries: RetentionView[] }[] = []
  const run = vi.fn(async (argv: string[]) => {
    if (argv[0] === 'aico')
      return { code: 0, out: JSON.stringify([{ id: 'ordinary', root_path: project }]), err: '' }
    if (argv[0] === 'btrfs' && argv.includes('snapshot')) {
      mkdirSync(join(argv.at(-1) as string, 'projects/ordinary/.git'), { recursive: true })
    }
    return { code: 0, out: argv.includes('rev-parse') ? 'a'.repeat(40) : '', err: '' }
  })
  await captureWorkspace({ cfg: cfg(), run, now: () => new Date(now) }, all, { root, catalogue })
  expect(
    all.some((m) =>
      m.entries.some((e) => e.project_id === 'ordinary' && e.source === 'auto-periodic'),
    ),
  ).toBe(true)
})
it('saved edits arriving at capture are classified from the frozen tree', async () => {
  const root = temp(),
    project = join(root, 'projects', 'ordinary'),
    catalogue = temp()
  mkdirSync(join(project, '.git'), { recursive: true })
  const previous = view('prior', 30, {
    project_id: 'ordinary',
    repo_root: project,
    scope_path: project,
  })
  const all = [
    { path: join(catalogue, 'ordinary', 'project-ordinary', 'manifest.json'), entries: [previous] },
  ]
  mkdirSync(join(catalogue, 'ordinary', 'project-ordinary'), { recursive: true })
  writeFileSync(all[0]?.path as string, JSON.stringify([previous]))
  const run = vi.fn(async (argv: string[]) => {
    if (argv[0] === 'aico')
      return { code: 0, out: JSON.stringify([{ id: 'ordinary', root_path: project }]), err: '' }
    if (argv[0] === 'btrfs' && argv.includes('snapshot'))
      mkdirSync(join(argv.at(-1) as string, 'projects/ordinary/.git'), { recursive: true })
    return {
      code: 0,
      out:
        argv.includes('status') && argv.some((p) => p.includes('aico-autosnap'))
          ? ' M saved.txt'
          : argv.includes('rev-parse')
            ? 'a'.repeat(40)
            : '',
      err: '',
    }
  })
  await captureWorkspace({ cfg: cfg(), run, now: () => new Date(now) }, all, { root, catalogue })
  expect(all[0]?.entries.at(-1)?.unfinished).toBe(true)
})
it('an omitted nested project cannot be published as a completed snapshot view', async () => {
  const root = temp(),
    project = join(root, 'projects', 'nested'),
    catalogue = temp()
  mkdirSync(join(project, '.git'), { recursive: true })
  const previous = view('prior', 30, {
    project_id: 'nested',
    repo_root: project,
    scope_path: project,
  })
  const all = [
    { path: join(catalogue, 'nested', 'project-nested', 'manifest.json'), entries: [previous] },
  ]
  mkdirSync(join(catalogue, 'nested', 'project-nested'), { recursive: true })
  writeFileSync(all[0]?.path as string, JSON.stringify([previous]))
  const run = vi.fn(async (argv: string[]) => {
    if (argv[0] === 'aico')
      return { code: 0, out: JSON.stringify([{ id: 'nested', root_path: project }]), err: '' }
    if (argv[0] === 'btrfs' && argv.includes('snapshot'))
      mkdirSync(argv.at(-1) as string, { recursive: true })
    return { code: 0, out: argv.includes('rev-parse') ? 'a'.repeat(40) : '', err: '' }
  })
  await captureWorkspace({ cfg: cfg(), run, now: () => new Date(now) }, all, {
    root,
    catalogue,
  }).catch(() => {})
  expect(all[0]?.entries.slice(1).some((e) => e.source === 'auto-periodic')).toBe(false)
})
it('waits briefly for a transient Git lock to clear before taking a work snapshot', async () => {
  const root = temp(),
    project = join(root, 'projects', 'ordinary'),
    catalogue = temp(),
    lock = join(project, '.git', 'index.lock')
  mkdirSync(join(project, '.git'), { recursive: true })
  writeFileSync(lock, '')
  setTimeout(() => rmSync(lock, { force: true }), 150)
  const all: { path: string; entries: RetentionView[] }[] = []
  const run = vi.fn(async (argv: string[]) => {
    if (argv[0] === 'aico')
      return { code: 0, out: JSON.stringify([{ id: 'ordinary', root_path: project }]), err: '' }
    if (argv[0] === 'btrfs' && argv.includes('snapshot')) {
      const capturedGit = join(argv.at(-1) as string, 'projects/ordinary/.git')
      mkdirSync(capturedGit, { recursive: true })
      try {
        writeFileSync(join(capturedGit, 'index.lock'), readFileSync(lock))
      } catch {}
    }
    return { code: 0, out: argv.includes('rev-parse') ? 'a'.repeat(40) : '', err: '' }
  })
  await captureWorkspace({ cfg: cfg(), run, now: () => new Date(now) }, all, {
    root,
    catalogue,
    lockWaitMs: 2000,
  })
  expect(
    all.some((m) =>
      m.entries.some((e) => e.project_id === 'ordinary' && e.source === 'auto-periodic'),
    ),
  ).toBe(true)
})
it('names the failing project and reason when work snapshot qualification fails', async () => {
  const root = temp(),
    project = join(root, 'projects', 'locked'),
    catalogue = temp()
  mkdirSync(join(project, '.git'), { recursive: true })
  writeFileSync(join(project, '.git', 'index.lock'), '')
  const all: { path: string; entries: RetentionView[] }[] = []
  const run = vi.fn(async (argv: string[]) => {
    if (argv[0] === 'aico')
      return { code: 0, out: JSON.stringify([{ id: 'locked', root_path: project }]), err: '' }
    if (argv[0] === 'btrfs' && argv.includes('snapshot')) {
      const capturedGit = join(argv.at(-1) as string, 'projects/locked/.git')
      mkdirSync(capturedGit, { recursive: true })
      writeFileSync(join(capturedGit, 'index.lock'), '')
    }
    return { code: 0, out: argv.includes('rev-parse') ? 'a'.repeat(40) : '', err: '' }
  })
  await expect(
    captureWorkspace({ cfg: cfg(), run, now: () => new Date(now) }, all, {
      root,
      catalogue,
      lockWaitMs: 50,
    }),
  ).rejects.toThrow('locked: A Git transaction was in progress at capture.')
})

it('a proven unchanged offline guest keeps its old data age without becoming late', () => {
  const dataAt = new Date(now - 200 * 3600000).toISOString(),
    since = new Date(now - 199 * 3600000).toISOString()
  const row = entry(
    'guest',
    'Guest data',
    'drive',
    { source: 'guest', target: 'drive', dataAt, offlineSince: since, observed: 'offline' },
    config({}),
    'host',
    now,
  )
  expect(row.state).toBe('off')
  expect(row.dataAt).toBe(dataAt)
  expect(row.meaning).toContain('off')
})
it('offline freshness proof is carried only from a successful copy, never a failed observation', async () => {
  const c = cfg(),
    state = emptyState(),
    id = 'guest',
    rt: Runtime = {
      cfg: c,
      run: async () => ({ code: 0, out: '', err: '' }),
      now: () => new Date(now),
    }
  state.copies[copyKey(id, 'drive')] = {
    source: id,
    target: 'drive',
    dataAt: new Date(now - 3600000).toISOString(),
    snapshot: 'a'.repeat(64),
    error: 'Last capture failed',
  }
  expect(
    (
      await backupJob(rt, state, {
        id,
        paths: [],
        binds: [],
        dataAt: new Date(now).toISOString(),
        offline: true,
      })
    ).offlineSince,
  ).toBeUndefined()
})
it('a failed copy keeps restic and the capture words, without secrets', async () => {
  // Real restic 0.19 --json stderr for a capture whose command failed.
  const err = [
    'subprocess ssh: summitflow-pve-backup: the stopped VM disk has no readable root filesystem',
    '{"message_type":"error","error":{"message":"failed to save /files-qemu-180.tar.gz: Fatal: command failed: exit status 2"},"during":"archival","item":"/files-qemu-180.tar.gz"}',
    '{"message_type":"exit_error","code":1,"message":"Fatal: unable to save snapshot: failed to save /files-qemu-180.tar.gz: Fatal: command failed: exit status 2"}',
  ].join('\n')
  const copy = await backupJob(
    {
      cfg: cfg(),
      run: async () => ({ code: 1, out: '', err }),
      now: () => new Date(now),
    },
    emptyState(),
    {
      id: 'pve-vm-180-app-recovery',
      paths: [],
      binds: [],
      dataAt: new Date(now).toISOString(),
      command: ['ssh'],
      filename: 'files-qemu-180.tar.gz',
    },
  )
  expect(copy.error).toBe(
    'The Drive copy failed (restic exit 1); the last good copy is preserved. Restic said: summitflow-pve-backup: the stopped VM disk has no readable root filesystem; Fatal: unable to save snapshot: failed to save /files-qemu-180.tar.gz: Fatal: command failed: exit status 2',
  )
  expect(copy.observed).toBe('failed')
})
it('a failure reason names the path to act on and hides anything like a secret', () => {
  const reason = (err: string) => failureReason({ code: 1, out: '', err })
  expect(
    reason(
      '{"message_type":"error","error":{"message":"/srv/my files/tax return.pdf: open my files/tax return.pdf: permission denied"},"during":"archival","item":"/srv/my files/tax return.pdf"}\n{"message_type":"exit_error","code":3,"message":"Warning: at least one source file could not be read"}',
    ),
  ).toBe('permission denied; Warning: at least one source file could not be read')
  expect(reason('tar: srv/data/a b.db: Cannot open: Permission denied')).toBe(
    'tar: srv/data/a b.db: Cannot open: Permission denied',
  )
  expect(reason('read tcp 1.2.3.4:5->6.7.8.9:443: i/o timeout')).toBe(
    'read tcp 1.2.3.4:5->6.7.8.9:443: i/o timeout',
  )
  expect(reason('rclone: 2026/11/08 08:54:01 ERROR : data/ab/abc: 403 quota exceeded')).toBe(
    'rclone: 2026/11/08 08:54:01 ERROR : data/ab/abc: 403 quota exceeded',
  )
  expect(reason('auth failed password=hunter2 token: ya29.abc')).toBe(
    'auth failed password <hidden> token <hidden>',
  )
  expect(reason(`bad ${'a1'.repeat(30)}`)).toBe('bad <hidden>')
  expect(
    reason(
      '{"message_type":"exit_error","code":10,"message":"Fatal: repository does not exist: stat /srv/x/config: no such file\\nIs there a repository at /srv/x"}',
    ),
  ).toBe('Fatal: repository does not exist: stat /srv/x/config: no such file')
  expect(reason('Fatal: Load(rest:https://me:pw@host/repo) failed')).toBe(
    'Fatal: Load(rest:https://<hidden>@host/repo) failed',
  )
  expect(reason('')).toBe('')
  expect(reason('x'.repeat(10) + ' y'.repeat(400)).length).toBe(200)
})
it('a stale restic lock is recovered using the existing safe unlock protocol', async () => {
  const c = cfg(),
    run = vi.fn(async (argv: string[]) => ({
      code: argv.includes('snapshots') && run.mock.calls.length === 1 ? 11 : 0,
      out: '[]',
      err: '',
    }))
  const result = await restic({ cfg: c, run, now: () => new Date(now) }, 'append', ['snapshots'])
  expect(result.code).toBe(0)
  expect(run.mock.calls.some(([argv]) => argv.includes('unlock'))).toBe(true)
  expect(run).toHaveBeenCalledTimes(3)
})
it('native metadata expires only after every referenced retained point is gone', () => {
  const c = cfg(),
    id = '20261101T010000Z-1234abcd',
    target = join(c.nativeTarget, 'root.old')
  const receipt = {
    adapter: 'summitflow-btrbk-v1',
    run_id: id,
    status: 'completed',
    target: c.nativeTarget,
    boot_path: join(c.nativeTarget, '..', 'summitflow-host-recovery', 'captures', id, 'boot'),
    points: [{ target }],
  }
  expect(expiredCapture(receipt, c, new Set(), id)).toBe(false)
  expect(expiredCapture(receipt, c, new Set([target]), 'other')).toBe(false)
  expect(expiredCapture(receipt, c, new Set(), 'other')).toBe(true)
  expect(expiredCapture({ ...receipt, points: [] }, c, new Set(), 'other')).toBe(false)
  expect(expiredCapture({ ...receipt, adapter: 'unknown' }, c, new Set(), 'other')).toBe(false)
})
it('retired and unregistered scopes follow the existing released-project retention rule', () => {
  const points = [
    view('latest', 1),
    view('retired', 200, { project_id: 'retired', source: 'manual' }),
  ]
  expect(
    retentionSelection(points, config({}).retention.snapshot, now, false, new Set(['retired'])),
  ).toContain('/points/retired')
})

it('scheduled work expiry uses the installed identity-checking helper and refuses recovery trees', async () => {
  const root = temp(),
    point = join(root, '.snapshots', 'p', 'projects', 'p', 'id'),
    c = cfg()
  mkdirSync(point, { recursive: true })
  const run = vi.fn(async (_argv: string[]) => ({ code: 0, out: 'ro=true', err: '' })),
    rt: Runtime = { cfg: c, run, now: () => new Date(now) }
  await deleteWorkPoint(rt, point, root)
  expect(run.mock.calls.some(([argv]) => argv.includes(c.workSnapshotDeleteHelper))).toBe(true)
  await expect(
    deleteWorkPoint(rt, join(root, '.snapshots', 'recoveries', 'p', 'id'), root),
  ).rejects.toThrow()
})
it('a removed legacy path is archived rather than borrowing a fresh whole-volume timestamp', () => {
  const c = cfg(),
    state = emptyState()
  state.copies['drive/workspaces'] = {
    source: 'workspaces',
    target: 'drive',
    dataAt: new Date(now).toISOString(),
    snapshot: 'a'.repeat(64),
  }
  const rows = entries(state, c, c.workstation, now, (source) => source.id !== 'a-term')
  const archived = rows.find((e) => e.source === 'a-term' && e.target === 'drive')
  expect(archived?.state).toBe('off')
  expect(archived?.dataAt).toBeNull()
  expect(
    backupRows(rows)
      .find((e) => e.id.endsWith('/drive/a-term'))
      ?.actions?.map((a) => a.kind),
  ).toEqual(['detail'])
})

it('native publication uses the installed helper staging contract', () => {
  const c = cfg(),
    id = '20261105T010000Z-1234abcd'
  expect(nativeOperation(c, id)).toBe(join(homePath(c.legacyHostState), 'operations', id))
})
it('legacy retirement keeps the already qualified successful-run count across migration', () => {
  const c = cfg()
  c.legacyDriveState = temp()
  c.legacyHostState = temp()
  writeFileSync(
    join(c.legacyDriveState, 'state.json'),
    JSON.stringify({
      runs: [{ status: 'ok' }, { status: 'failed' }, { status: 'ok' }, { status: 'ok' }],
    }),
  )
  expect(readState(c)).toMatchObject({ goodDriveRuns: 3 })
})
it('a fresh backup report supersedes copies queued while Status was unavailable', async () => {
  const c = cfg()
  const m = c.workstation
  const state = emptyState()
  const dir = outboxDir(c.stateDir)
  c.statusPublish.attempts = 1
  vi.stubEnv('AICO_DATA_DIR', c.stateDir)
  const send = vi.fn().mockResolvedValue({ ok: false, status: 503 })
  vi.stubGlobal('fetch', send)
  try {
    await report(c, state, m, ok)
    expect(readdirSync(dir).length).toBeGreaterThan(0)
    state.copies['drive/workspaces'] = {
      source: 'workspaces',
      target: 'drive',
      error: 'Fresh failure',
    }
    send.mockResolvedValue({ ok: true, json: async () => ({ rows: [] }) })
    send.mockClear()
    await report(c, state, m, ok)
    expect(await drainOutbox(c.webUrl, { dir })).toBe(0)
    const posts = send.mock.calls.filter(([, init]) => init?.method === 'POST')
    expect(posts).toHaveLength(1)
    expect(posts[0]?.[1]?.body).toContain('Fresh failure')
  } finally {
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
  }
})
it('publishes receipts when the local web service is still starting', async () => {
  const c = cfg()
  vi.stubEnv('AICO_DATA_DIR', c.stateDir)
  c.statusPublish.waitMs = 0
  const send = vi
    .fn()
    .mockRejectedValueOnce(
      Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } }),
    )
    .mockResolvedValue({ ok: true })
  vi.stubGlobal('fetch', send)
  try {
    await expect(report(c, emptyState(), c.workstation, ok)).resolves.toBeUndefined()
    expect(send.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(2)
  } finally {
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
  }
})
it('drops backup rows no plan entry writes any more, but not the restore drill or other machines', async () => {
  const c = cfg()
  vi.stubEnv('AICO_DATA_DIR', c.stateDir)
  const m = c.workstation
  const calls: { url: string; method: string; body?: { id: string }[] }[] = []
  vi.stubGlobal('fetch', async (url: URL, init?: RequestInit) => {
    calls.push({
      url: String(url),
      method: init?.method ?? 'GET',
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
    })
    if (init?.method === 'POST' || init?.method === 'DELETE') return { ok: true }
    const posted = calls.find((call) => call.method === 'POST')?.body ?? []
    const kept = posted[0]?.id as string
    const rows = [kept, `${m}/backup/drive/a-term`, `${m}/backup/restore-drill`, 'other/backup/x']
    return { ok: true, json: async () => ({ rows: rows.map((id) => ({ id })) }) }
  })
  try {
    await report(c, emptyState(), m, ok)
    const deleted = calls
      .filter((call) => call.method === 'DELETE')
      .map((call) => new URL(call.url).searchParams.get('id'))
    expect(deleted).toEqual([`${m}/backup/drive/a-term`])
  } finally {
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
  }
})
it('browses and restores a root-owned T7 tree without requiring caller traversal permission', async () => {
  const point = {
    source: '/srv/workspaces',
    target: '/root-only/received',
    snapshot: '/frozen',
    dataAt: new Date(now).toISOString(),
  }
  const c = cfg()
  const run = vi.fn(async (argv: string[]) => ({
    code: 0,
    err: '',
    out: argv.includes('findmnt')
      ? JSON.stringify({
          filesystems: [
            { target: '/root-only', fstype: 'btrfs', uuid: c.nativeDriveUuid, fsroot: '/' },
          ],
        })
      : `${argv.at(-1)}\n`,
  }))
  c.nativeTarget = '/root-only/received'
  const rt: Runtime = { cfg: c, run, now: () => new Date(now) }
  await expect(
    nativePath(rt, point, '/srv/workspaces/projects/aico/project.identity.json'),
  ).resolves.toBe('/root-only/received/projects/aico/project.identity.json')
  expect(run.mock.calls.every(([argv]) => argv.slice(0, 2).join(' ') === 'sudo -n')).toBe(true)
})
it('shows the stopped external backup owner as off with its last good artifact date and resumes normal checks', async () => {
  const c = cfg(),
    state = emptyState()
  const dataAt = '2026-10-20T12:00:00Z'
  state.copies['external/portfolio-ai-complete'] = {
    source: 'portfolio-ai-complete',
    target: 'drive',
    dataAt,
    error: 'Guest unreachable',
  }
  let status = 'stopped',
    statusCode = 0,
    artifactOk = false
  const run = vi.fn(async (argv: string[]) => {
    if (argv.includes('status')) return { code: statusCode, out: `status: ${status}\n`, err: '' }
    if (argv.includes('exec'))
      return artifactOk
        ? {
            code: 0,
            out: JSON.stringify({
              exitcode: 0,
              'out-data': `1792534517.1564229240,${Date.now() / 1000},1793669323.5744958790,`,
            }),
            err: '',
          }
        : { code: 1, out: '', err: 'guest unreachable' }
    return { code: 0, out: '[]', err: '' }
  })
  const stopped = (await scheduledEntries(state, c, c.workstation, run)).find(
    (e) => e.id === 'external/portfolio-ai-complete',
  )
  expect(stopped).toMatchObject({ state: 'off', dataAt, nextRun: null, running: false })
  expect(backupRows([stopped!])[0]?.state).toBe('off')
  expect(run.mock.calls.some(([argv]) => argv.includes('exec'))).toBe(false)
  state.copies['external/portfolio-ai-complete']!.observed = 'offline'
  status = 'running'
  const running = (await scheduledEntries(state, c, c.workstation, run)).find(
    (e) => e.id === 'external/portfolio-ai-complete',
  )
  expect(running?.state).toBe('failed')
  expect(running?.dataAt).toBe(dataAt)
  artifactOk = true
  const resumed = (await scheduledEntries(state, c, c.workstation, run)).find(
    (e) => e.id === 'external/portfolio-ai-complete',
  )
  expect(resumed?.state).toBe('ok')
  expect(resumed?.dataAt).not.toBe(dataAt)
  // Proxmox not answering says nothing new about it: its last state stands until that has lasted.
  statusCode = 255
  expect(
    (await scheduledEntries(state, c, c.workstation, run)).find(
      (e) => e.id === 'external/portfolio-ai-complete',
    )?.state,
  ).toBe('off')
  state.copies['external/portfolio-ai-complete']!.unreadSince = new Date(
    Date.now() - c.schedule.ownerUnreadMinutes * 60000 - 1000,
  ).toISOString()
  statusCode = 0
  status = 'unknown'
  expect(
    (await scheduledEntries(state, c, c.workstation, run)).find(
      (e) => e.id === 'external/portfolio-ai-complete',
    )?.state,
  ).toBe('failed')
})

it('the Jobinator snapshot row reads the container with pct exec, is off while it is stopped and ok once a snapshot is seen', async () => {
  const c = cfg(),
    state = emptyState()
  let status = 'stopped'
  const run = vi.fn(async (argv: string[]) => {
    if (argv.includes('status')) return { code: 0, out: `status: ${status}\n`, err: '' }
    if (argv.includes('exec') && argv.includes('191'))
      return { code: 0, out: `${Math.floor(Date.now() / 1000) - 600}.5,`, err: '' }
    return { code: 0, out: '[]', err: '' }
  })
  const row = async () =>
    (await scheduledEntries(state, c, c.workstation, run)).find(
      (e) => e.id === 'external/jobinator-snapshot',
    )
  expect(await row()).toMatchObject({ state: 'off', project: 'jobinator-4000' })
  expect(run.mock.calls.some(([argv]) => argv.includes('exec'))).toBe(false)
  await observeExternal({ cfg: c, run, now: () => new Date() }, state, ['jobinator-snapshot'])
  expect(state.copies['external/jobinator-snapshot']).toMatchObject({ observed: 'offline' })
  status = 'running'
  await observeExternal({ cfg: c, run, now: () => new Date() }, state, ['jobinator-snapshot'])
  expect(state.copies['external/jobinator-snapshot']).toMatchObject({ observed: 'ok' })
  expect((await row())?.state).toBe('ok')
})

it('asks every backup owner machine at once, so the listing waits for one ssh round trip, not the sum', async () => {
  const c = cfg(),
    state = emptyState()
  let active = 0,
    peak = 0
  const run = vi.fn(async (argv: string[]) => {
    active++
    peak = Math.max(peak, active)
    await new Promise((resolve) => setTimeout(resolve, 5))
    active--
    return { code: 0, out: argv.includes('status') ? 'status: stopped\n' : '[]', err: '' }
  })
  await observeExternal({ cfg: c, run, now: () => new Date() }, state)
  expect(peak).toBeGreaterThan(1)
})

it('a stopped VM or container file source is read from its disk by the host; whole guests are not', () => {
  expect(hostReadsStoppedDisk('qemu', ['qemu', '180', 'files'], 'agent')).toBe(true)
  expect(hostReadsStoppedDisk('lxc', ['lxc', '191', 'files'], 'pct')).toBe(true)
  expect(hostReadsStoppedDisk('lxc', ['lxc', '191'], null)).toBe(false)
  expect(hostReadsStoppedDisk('qemu', ['qemu', '180'], null)).toBe(false)
})

it('a copy read from a stopped VM is fresh, an unrefreshed one goes late, and neither is a failure', () => {
  const c = cfg(),
    fresh = new Date(now - 3600000).toISOString(),
    stale = new Date(now - (c.schedule.freshDriveHours + 1) * 3600000).toISOString()
  const row = (dataAt: string) =>
    entry(
      'vm',
      'VM',
      'drive',
      { source: 'vm', target: 'drive', dataAt, observed: 'ok' },
      c,
      c.workstation,
      now,
    )
  expect(row(fresh).state).toBe('ok')
  expect(row(stale).state).toBe('warn')
})

it('snapshots list the newest copies with the ids restore takes, and say how to see the rest', () => {
  const copies = Array.from({ length: 12 }, (_, i) => ({
    id: String(i).padStart(64, 'a'),
    time: new Date(Date.UTC(2026, 10, 12 - i)).toISOString(),
    paths: ['/x'],
  }))
  const text = snapshotLines(copies, 'aico', 'drive', false)
  expect(text).toContain('12 copies of aico')
  expect(text).toContain(copies[9]?.id)
  expect(text).not.toContain(copies[10]?.id)
  expect(text).toContain('2 older: add --all')
  expect(snapshotLines(copies, 'aico', 'drive', true)).toContain(copies[11]?.id)
  expect(snapshotLines([], 'aico', 'drive', false)).toContain('No copies of aico')
  expect(snapshotLines(copies.slice(0, 1), 'aico', 'drive', false)).toContain('1 copy of aico')
})

const t7Run = {
  started: '2026-11-03T02:00:00.000Z',
  finished: '2026-11-03T02:40:00.000Z',
  ok: true,
}
it('an unplugged T7 records only that it is away: no unfinished run, and the last finished run stays', async () => {
  const c = cfg(),
    state = emptyState()
  c.nativeDriveUuid = 'no-such-t7-uuid'
  state.runs.native = { ...t7Run }
  saveState(c, state)
  const rt: Runtime = { cfg: c, run: ok, now: () => new Date(now) }
  expect(await runBackup(rt, state, 'native', c.workstation, true)).toBe(true)
  const away = { ...t7Run, unpluggedAt: new Date(now).toISOString() }
  expect(state.runs.native).toEqual(away)
  expect(readState(c).runs.native).toEqual(away)
  expect(backupNative.nativeBackup).not.toHaveBeenCalled()
})
it('an unplugged T7 keeps its away mark over an earlier run receipt, and an unfinished run is not a failure', async () => {
  const c = cfg(),
    state = emptyState()
  c.nativeDriveUuid = 'no-such-t7-uuid'
  saveRun(c, 'native', { ...t7Run })
  state.runs.native = { ...t7Run }
  const rt: Runtime = { cfg: c, run: ok, now: () => new Date(now) }
  await runBackup(rt, state, 'native', c.workstation, true)
  expect(readState(c).runs.native?.unpluggedAt).toBe(new Date(now).toISOString())
  expect(readState(c).runs.native?.finished).toBe(t7Run.finished)

  const cut = { started: t7Run.started, ok: false }
  saveRun(c, 'native', cut)
  state.runs.native = cut
  await runBackup(rt, state, 'native', c.workstation, true)
  expect(readState(c).runs.native).toMatchObject({ ok: true, started: t7Run.started })
  // A run that finished and failed keeps that result.
  const failed = { ...t7Run, ok: false }
  saveRun(c, 'native', failed)
  state.runs.native = failed
  await runBackup(rt, state, 'native', c.workstation, true)
  expect(readState(c).runs.native?.ok).toBe(false)
})
it('a real native run keeps the away mark until it finishes, then clears it', async () => {
  const c = cfg(),
    state = emptyState()
  c.nativeDriveUuid = 'no-such-t7-uuid'
  state.runs.native = { ...t7Run }
  const rt: Runtime = { cfg: c, run: ok, now: () => new Date(now) }
  await runBackup(rt, state, 'native', c.workstation, true)
  const awayAt = state.runs.native?.unpluggedAt
  expect(awayAt).toBe(new Date(now).toISOString())
  // The T7 is back: this path stands in for its by-uuid link.
  c.nativeDriveUuid = relative('/dev/disk/by-uuid', temp())
  let during: unknown
  vi.mocked(backupNative.nativeBackup).mockImplementationOnce(async () => {
    during = readState(c).runs.native
  })
  expect(await runBackup(rt, state, 'native', c.workstation, true)).toBe(true)
  expect(during).toEqual({ started: new Date(now).toISOString(), ok: false, unpluggedAt: awayAt })
  const done = readState(c).runs.native
  expect(done).toEqual({
    started: new Date(now).toISOString(),
    finished: new Date(now).toISOString(),
    ok: true,
  })
  expect(done?.unpluggedAt).toBeUndefined()
})
const goodCopy = {
  source: 'guest',
  target: 'drive' as const,
  dataAt: '2026-11-03T02:00:00.000Z',
  snapshot: 'a'.repeat(64),
  copiedAt: '2026-11-03T02:10:00.000Z',
  observed: 'ok' as const,
  path: '/files',
}
const power = (state: 'on' | 'off') => async () => ({ state }) as { state: 'on' } | { state: 'off' }
it('a copy that fails because its machine changed keeps an earlier real error and the last good copy', async () => {
  const c = cfg(),
    state = emptyState(),
    key = copyKey('guest', 'drive'),
    failing: Runtime = {
      cfg: c,
      run: async () => ({ code: 1, out: '', err: 'restic failed' }),
      now: () => new Date(now),
    }
  // Off as its copy starts, on by the time the copy fails.
  const job = () => {
    let reads = 0
    return {
      id: 'guest',
      paths: ['/files'],
      binds: [] as [string, string][],
      dataAt: new Date(now).toISOString(),
      machine: {
        before: { state: 'off' as const },
        read: async () => ({ state: reads++ ? ('on' as const) : ('off' as const) }),
      },
    }
  }
  state.copies[key] = { ...goodCopy, observed: 'failed', error: 'Drive refused the last copy' }
  const kept = await backupJob(failing, state, job())
  expect(kept).toEqual({
    ...goodCopy,
    observed: 'failed',
    error: 'Drive refused the last copy',
    attemptedAt: new Date(now).toISOString(),
  })
  // With no earlier error it stays free of one: the machine is why it failed.
  state.copies[key] = { ...goodCopy }
  const clean = await backupJob(failing, state, job())
  expect(clean.error).toBeUndefined()
  expect(clean).toMatchObject({ observed: 'ok', snapshot: goodCopy.snapshot })
  // A machine that stayed on failed for real.
  const stayed = await backupJob(failing, state, {
    ...job(),
    machine: { before: { state: 'on' as const }, read: power('on') },
  })
  expect(stayed).toMatchObject({ observed: 'failed', snapshot: goodCopy.snapshot })
  expect(stayed.error).toContain('The Drive copy failed')
})
it('a VM that is shutting down (listed running, agent gone) is not a failed copy', async () => {
  const c = cfg(),
    state = emptyState()
  state.copies[copyKey('guest', 'drive')] = { ...goodCopy }
  const rt: Runtime = {
    cfg: c,
    run: async () => ({
      code: 1,
      out: '',
      err: 'summitflow-pve-backup: guest agent exec failed: QEMU guest agent is not running',
    }),
    now: () => new Date(now),
  }
  const copy = await backupJob(rt, state, {
    id: 'guest',
    paths: ['/files'],
    binds: [] as [string, string][],
    dataAt: new Date(now).toISOString(),
    machine: {
      before: { state: 'on' as const, uptime: 99999 },
      read: async () => ({ state: 'on' as const, uptime: 99999 }),
    },
  })
  expect(copy.error).toBeUndefined()
  expect(copy).toMatchObject({ observed: 'ok', snapshot: goodCopy.snapshot })
})
it('a disk that is away reads as off and keeps the last good copy', async () => {
  const mounts = '/dev/sda1 /mnt/summitflow-native btrfs rw 0 0\n'
  expect(diskAway('/mnt/t7-missing/state', mounts)).toBe(true)
  expect(diskAway('/media/kasadis/OTHER/folder', mounts)).toBe(true)
  expect(
    diskAway('/media/kasadis/OTHER/folder', '/dev/sdb1 /media/kasadis/OTHER ext4 rw 0 0\n'),
  ).toBe(false)
  expect(diskAway(temp(), '')).toBe(false)
  const c = cfg(),
    state = emptyState()
  state.copies[copyKey('guest', 'drive')] = { ...goodCopy }
  const rt: Runtime = { cfg: c, run: ok, now: () => new Date(now) }
  const copy = await backupJob(rt, state, {
    id: 'guest',
    paths: [],
    binds: [],
    dataAt: new Date(now).toISOString(),
    offline: diskAway('/mnt/t7-missing/state', mounts),
  })
  expect(copy).toMatchObject({
    observed: 'offline',
    snapshot: goodCopy.snapshot,
    copiedAt: goodCopy.copiedAt,
    dataAt: goodCopy.dataAt,
    offlineSince: new Date(now).toISOString(),
  })
  expect(copy.error).toBeUndefined()
})

it('keeps the restic cache in its own cache folder, never on the scratch disk', () => {
  const c = cfg()
  vi.stubEnv('XDG_RUNTIME_DIR', temp())
  const { argv } = resticArgs(c, 'drive', ['snapshots'])
  expect(argv[argv.indexOf('--cache-dir') + 1]).toBe(join(c.cacheDir, 'cache'))
  expect(JSON.stringify(c)).not.toContain('/srv/scratch/aico-backups')
  vi.unstubAllEnvs()
})

it("keeps root's restic cache off every folder a Drive copy mounts a snapshot over", () => {
  const raw = JSON.parse(
    readFileSync(new URL('../data/backups.json', import.meta.url), 'utf8'),
  ) as {
    rootCacheDir: string
    subvolumes: Record<string, { paths: string[] }>
  }
  const bound = Object.values(raw.subvolumes).flatMap((spec) => spec.paths)
  expect(bound.filter((path) => raw.rootCacheDir.startsWith(`${path}/`))).toEqual([])
  const c = cfg()
  vi.stubEnv('XDG_RUNTIME_DIR', temp())
  const { argv } = resticArgs(c, 'drive', ['snapshots'], true)
  expect(argv[argv.indexOf('--cache-dir') + 1]).toBe(c.rootCacheDir)
  vi.unstubAllEnvs()
})

it('an empty or broken backup state stops the job in plain words and stays as it was', () => {
  const c = cfg()
  saveState(c, emptyState())
  const path = join(homePath(c.stateDir), 'state.json')
  for (const broken of ['', '{"points":']) {
    writeFileSync(path, broken)
    expect(() => readState(c)).toThrow(/backup state can't be read/)
    expect(readFileSync(path, 'utf8')).toBe(broken)
  }
})

it.each(['files-qemu-180.tar.gz', 'files-qemu-180.tar'])(
  'restores the exact stored filename and bytes for historical or new VM archives (%s)',
  async (filename) => {
    const c = cfg(),
      root = temp(),
      destination = join(root, 'restored'),
      id = 'c'.repeat(64)
    c.restoreRoot = root
    const bytes = Buffer.from([0x1f, 0x8b, 0x08, 0x00, 0xff, 0x42])
    const run = vi.fn(async (argv: string[]) => {
      if (argv.includes('snapshots'))
        return {
          code: 0,
          out: JSON.stringify([{ id, time: new Date(now).toISOString(), paths: [`/${filename}`] }]),
          err: '',
        }
      if (argv.includes('restore')) {
        mkdirSync(destination)
        writeFileSync(join(destination, filename), bytes)
      }
      return { code: 0, out: '', err: '' }
    })
    await restoreFiles(
      { cfg: c, run, now: () => new Date(now) },
      'drive',
      'pve-vm-180-app-recovery',
      id,
      `/${filename}`,
      destination,
    )
    const restore = run.mock.calls.find(([argv]) => argv.includes('restore'))?.[0] as string[]
    expect(restore[restore.indexOf('--include') + 1]).toBe(`/${filename}`)
    expect(restore).toContain('--verify')
    expect(readFileSync(join(destination, filename))).toEqual(bytes)
  },
)
