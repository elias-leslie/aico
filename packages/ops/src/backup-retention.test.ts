import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, expect, it, vi } from 'vitest'
import { config, emptyState } from './backup-plan'
import { retainDrive, verifyDrive } from './backup-retention'
import type { Runtime } from './backup-runtime'

const folders: string[] = []
const temp = () => {
  const dir = mkdtempSync(join(tmpdir(), 'backup-retention-'))
  folders.push(dir)
  return dir
}
afterAll(() => {
  for (const dir of folders) rmSync(dir, { recursive: true, force: true })
})
const runtime = (lockedFor: (verb: string, tries: number) => boolean) => {
  const cfg = config({})
  cfg.stateDir = temp()
  cfg.cacheDir = temp()
  cfg.rootCacheDir = temp()
  const tries = new Map<string, number>()
  const run = vi.fn(async (argv: string[]) => {
    const verb = ['forget', 'check', 'prune', 'unlock'].find((v) => argv.includes(v)) as string
    tries.set(verb, (tries.get(verb) ?? 0) + 1)
    return lockedFor(verb, tries.get(verb) as number)
      ? { code: 11, out: '', err: 'unable to create lock in backend: repository is already locked' }
      : { code: 0, out: '[]', err: '' }
  })
  const rt: Runtime = { cfg, run, now: () => new Date('2026-11-08T12:00:00Z') }
  return { rt, run, tries }
}
const called = (run: ReturnType<typeof runtime>['run']) => run.mock.calls.map(([argv]) => argv)

it("a dead process's lock doesn't stop retention: only stale locks are cleared, then forget runs again", async () => {
  const { rt, run, tries } = runtime((verb, n) => verb === 'forget' && n === 1)
  const state = { goodDriveRuns: 0 }
  await retainDrive(rt, state as never, rt.cfg.workstation)
  expect(tries.get('unlock')).toBe(1)
  expect(tries.get('forget')).toBe(2)
  expect(state.goodDriveRuns).toBe(1)
  expect(called(run).flat()).not.toContain('--remove-all')
})

it('a live lock unlock leaves in place still fails retention, after one more try', async () => {
  const { rt, tries } = runtime((verb) => verb === 'forget')
  await expect(retainDrive(rt, { goodDriveRuns: 0 } as never, rt.cfg.workstation)).rejects.toThrow(
    /exit 11/,
  )
  expect(tries.get('forget')).toBe(2)
  expect(tries.get('unlock')).toBe(1)
})

it('no lock, no unlock', async () => {
  const { rt, tries } = runtime(() => false)
  await retainDrive(rt, { goodDriveRuns: 0 } as never, rt.cfg.workstation)
  expect(tries.get('unlock')).toBeUndefined()
})

it("the weekly check and prune also get past a dead process's lock", async () => {
  const { rt, tries } = runtime((verb, n) => (verb === 'check' || verb === 'prune') && n === 1)
  rt.now = () => {
    const at = new Date('2026-11-08T12:00:00Z')
    at.setDate(at.getDate() + ((rt.cfg.verify.day - at.getDay() + 7) % 7))
    return at
  }
  await verifyDrive(rt, true)
  expect(tries.get('check')).toBe(2)
  expect(tries.get('prune')).toBe(2)
  expect(tries.get('unlock')).toBe(2)
})

it.each(['davion-sidarli', 'aico'])(
  'retention selects only the current controller’s exact source groups (%s)',
  async (machine) => {
    const { rt, run } = runtime(() => false)
    Object.assign(rt.cfg, config({ AICO_BACKUP_MACHINE: machine }), {
      stateDir: rt.cfg.stateDir,
      cacheDir: rt.cfg.cacheDir,
      rootCacheDir: rt.cfg.rootCacheDir,
    })
    await retainDrive(rt, emptyState(), machine)
    const command = called(run).find((argv) => argv.includes('forget')) as string[]
    const tags = command.flatMap((arg, index) => (arg === '--tag' ? [command[index + 1]] : []))
    expect(tags).toEqual(
      machine === rt.cfg.workstation
        ? [
            'offsite,source:aico-davion-sidarli',
            'offsite,source:blackbox-vault-archive',
            'offsite,source:home',
            'offsite,source:root',
            'offsite,source:workspaces',
          ]
        : [
            'offsite,source:aico-aico',
            'offsite,source:ominull-production-state',
            'offsite,source:pve-cluster-config',
            'offsite,source:pve-ct-190-aico-data',
            'offsite,source:pve-ct-191-jobinator-data',
            'offsite,source:pve-host-files',
            'offsite,source:pve-vm-100-browser-state',
            'offsite,source:pve-vm-180-app-recovery',
            'offsite,source:pve-vm-210-dadbot-data',
          ],
    )
    expect(command).toContain('--keep-daily')
    expect(command[command.indexOf('--keep-daily') + 1]).toBe(String(rt.cfg.retention.drive.daily))
  },
)

async function legacyForgets(snapshots: { id: string; time: string; tags: string[] }[]) {
  const { rt } = runtime(() => false)
  const run = vi.fn(async (argv: string[]) => ({
    code: 0,
    out: JSON.stringify(argv.includes('snapshots') ? snapshots : []),
    err: '',
  }))
  rt.run = run
  const state = emptyState()
  state.goodDriveRuns = rt.cfg.retention.drive.legacyAfterGoodRuns
  await retainDrive(rt, state, rt.cfg.workstation)
  const forgets = run.mock.calls.map(([argv]) => argv).filter((argv) => argv.includes('forget'))
  expect(forgets[0]).toContain('--keep-daily')
  return forgets.slice(1).flatMap((argv) => argv.slice(argv.indexOf('forget') + 1))
}

it('the legacy sweep never deletes moved or mixed-owner source history', async () => {
  const ownOld = 'a'.repeat(64),
    ownNew = 'b'.repeat(64),
    movedOld = 'c'.repeat(64),
    movedNew = 'd'.repeat(64),
    mixed = 'e'.repeat(64)
  const snapshots = [
    { id: ownOld, time: '2026-01-01T00:00:00Z', tags: ['source:blackbox-vault-archive'] },
    { id: ownNew, time: '2026-11-08T00:00:00Z', tags: ['source:blackbox-vault-archive'] },
    { id: movedOld, time: '2026-01-01T00:00:00Z', tags: ['source:pve-vm-180-app-recovery'] },
    { id: movedNew, time: '2026-02-01T00:00:00Z', tags: ['source:pve-vm-180-app-recovery'] },
    {
      id: mixed,
      time: '2026-01-01T00:00:00Z',
      tags: ['source:blackbox-vault-archive', 'source:pve-vm-180-app-recovery'],
    },
  ]
  expect(await legacyForgets(snapshots)).toEqual([ownOld])
})

it('the legacy sweep holds the last copy of each disabled source even after its window', async () => {
  const expired = 'a'.repeat(64)
  const snapshots = [
    { id: 'b'.repeat(64), time: '2026-01-01T00:00:00Z', tags: ['source:a-term'] },
    { id: expired, time: '2025-01-01T00:00:00Z', tags: ['source:a-term'] },
    { id: 'c'.repeat(64), time: '2010-01-01T00:00:00Z', tags: ['source:fydor'] },
  ]
  expect(await legacyForgets(snapshots)).toEqual([expired])
})

it('the legacy sweep respects both the Drive minimum and every tagged source’s window', async () => {
  const archive = 'source:aico-pre-tether-archive'
  const short = 'source:aico'
  const expired = 'a'.repeat(64)
  const snapshots = [
    // The imported archive window starts 3,650 days before the fixed run time.
    { id: expired, time: '2016-11-10T11:59:59Z', tags: [archive] },
    { id: 'b'.repeat(64), time: '2016-11-10T12:00:00Z', tags: [short, archive] },
    { id: 'c'.repeat(64), time: '2026-01-01T00:00:00Z', tags: [archive] },
    { id: 'd'.repeat(64), time: '2026-10-15T00:00:00Z', tags: [short] },
    { id: 'e'.repeat(64), time: '2026-11-01T00:00:00Z', tags: [short] },
  ]
  expect(await legacyForgets(snapshots)).toEqual([expired])
})
