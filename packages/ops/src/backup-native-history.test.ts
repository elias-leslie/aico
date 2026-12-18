import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { config } from './backup-plan'
import * as runtime from './backup-runtime'
import { backups, restoreFiles, snapshotsFor } from './backups'

const roots: string[] = []
afterEach(() => {
  vi.restoreAllMocks()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function fixture() {
  const cfg = config({})
  const root = mkdtempSync(join(tmpdir(), 'native-history-'))
  roots.push(root)
  cfg.nativeTarget = join(root, 'native')
  cfg.restoreRoot = join(root, 'scratch')
  cfg.stateDir = join(root, 'state')
  mkdirSync(cfg.restoreRoot)
  const disk = { target: root, uuid: cfg.nativeDriveUuid, fstype: 'btrfs', fsroot: '/' }
  const volumes: string[] = []
  function capture(n: number, source = '/srv/workspaces', options = {}) {
    const id = `workspaces.2026110${n}T130000-0500`
    const run = `2026110${n}T180000Z-cafefeed`
    const receipt = join(root, 'summitflow-host-recovery', 'captures', run)
    const uuid = `01234567-0123-0123-0123-01234567890${n}`
    const time = `2026-11-0${n}T18:00:00Z`
    const target = join(cfg.nativeTarget, id)
    mkdirSync(receipt, { recursive: true })
    mkdirSync(target, { recursive: true })
    const data = {
      adapter: 'summitflow-btrbk-v1',
      status: 'completed',
      capture_complete: true,
      run_id: run,
      started_at: time,
      target: cfg.nativeTarget,
      target_filesystem_uuid: disk.uuid,
      points: [
        {
          source,
          target,
          source_uuid: uuid,
          received_uuid: uuid,
          snapshot: join(source, '.btrbk', id),
          dataAt: n === 1 ? undefined : time,
        },
      ],
      ...options,
    }
    writeFileSync(join(receipt, 'capture.json'), JSON.stringify(data))
    volumes.push(`ID ${n} gen 123 top level 5 received_uuid ${uuid} path native/${id}`)
    return { id, time, target, receipt: join(receipt, 'capture.json') }
  }
  // Exercise real local file tools on fixtures only. No sudo, device, real state or ownership changes.
  const execute = runtime.execute
  const run = vi.fn(async (argv: string[]) => {
    expect(argv.slice(0, 2)).toEqual(['sudo', '-n'])
    const cmd = argv.slice(2)
    if (cmd[0] === 'findmnt')
      return {
        code: 0,
        out: JSON.stringify({ filesystems: [{ fstype: 'autofs' }, disk] }),
        err: '',
      }
    if (cmd[0] === 'btrfs') {
      expect(cmd).toEqual(['btrfs', 'subvolume', 'list', '-R', '-r', '-o', '--', cfg.nativeTarget])
      return { code: 0, out: volumes.join('\n'), err: '' }
    }
    if (cmd[0] === 'chown') return { code: 0, out: '', err: '' }
    expect(['find', 'realpath', 'mkdir', 'cp', 'diff']).toContain(cmd[0])
    expect(cmd.some((arg) => arg.startsWith(root + '/'))).toBe(true)
    return execute(cmd)
  })
  const rt: runtime.Runtime = { cfg, run, now: () => new Date() }
  const configPath = join(root, 'backups.json')
  writeFileSync(configPath, JSON.stringify(cfg))
  mkdirSync(cfg.stateDir)
  writeFileSync(join(cfg.stateDir, 'state.json'), '{damaged')
  vi.spyOn(runtime, 'execute').mockImplementation(run)
  const cli = (verb: string, args: string[]) =>
    backups([verb, ...args], {
      AICO_BACKUPS_CONFIG: configPath,
      AICO_BACKUP_MACHINE: cfg.workstation,
    })
  return { rt, disk, volumes, capture, run, cli }
}

it('lists older completed native receipts, browses and byte-compares the selected older file', async () => {
  const { rt, capture, run, cli } = fixture()
  const old = capture(1),
    latest = capture(2)
  const project = '/srv/workspaces/projects/aico'
  const file = 'notes\tfrom\nyesterday'
  for (const snap of [old, latest]) {
    const dir = join(snap.target, 'projects/aico')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, file), snap.id)
  }
  const log = vi.spyOn(console, 'log').mockImplementation(() => {})
  await cli('snapshots', ['aico', '--target', 'native', '--all', '--json'])
  expect(JSON.parse(log.mock.calls[0][0])).toEqual(
    [latest, old].map(({ id, time }) => ({ id, time, paths: [project] })),
  )
  await cli('browse', ['aico', old.id, project, '--target', 'native'])
  expect(JSON.parse(log.mock.calls[1][0])).toEqual([
    { name: file, path: join(project, file), type: 'file', size: old.id.length },
  ])
  const to = join(rt.cfg.restoreRoot, 'older')
  await cli('restore', ['aico', old.id, join(project, file), '--to', to, '--target', 'native'])
  expect(readFileSync(join(to, project, file), 'utf8')).toBe(old.id)
  expect(run.mock.calls.some(([args]) => args.includes('diff'))).toBe(true)
  await expect(restoreFiles(rt, 'native', 'aico', old.id, project, to)).rejects.toThrow(
    /existing files/,
  )
})

it('restores a complete native volume root with a byte comparison', async () => {
  const { rt, capture, run } = fixture()
  const home = capture(1, '/home')
  writeFileSync(join(home.target, 'proof.txt'), 'saved data')
  const to = join(rt.cfg.restoreRoot, 'restore')
  await restoreFiles(rt, 'native', 'home', home.id, '/home', to)
  expect(readFileSync(join(to, 'home', 'proof.txt'), 'utf8')).toBe('saved data')
  expect(run.mock.calls.some(([args]) => args.includes('diff'))).toBe(true)
})

it('keeps scratch private when copying a world-readable volume root', async () => {
  const { rt, capture } = fixture()
  const root = capture(1, '/')
  chmodSync(root.target, 0o755)
  writeFileSync(join(root.target, 'proof.txt'), 'saved data')
  const to = join(rt.cfg.restoreRoot, 'volume')
  await restoreFiles(rt, 'native', 'root-volume', root.id, '/', to)
  expect(statSync(to).mode & 0o777).toBe(0o700)
  expect(readFileSync(join(to, 'proof.txt'), 'utf8')).toBe('saved data')
})

it('requires a completed receipt on the right drive matching a live received UUID', async () => {
  const { rt, volumes, capture, disk } = fixture()
  const good = capture(1)
  capture(2, '/home')
  capture(3, undefined, { status: 'partial' })
  capture(4, undefined, { target_filesystem_uuid: 'other' })
  capture(5)
  volumes[4] = volumes[4].replace('01234567', 'aaaabbbb')
  capture(6)
  volumes.pop()
  expect(await snapshotsFor(rt, 'native', 'srv-workspaces')).toEqual([
    { id: good.id, time: good.time, paths: ['/srv/workspaces'] },
  ])
  disk.uuid = 'unrelated'
  await expect(snapshotsFor(rt, 'native', 'srv-workspaces')).rejects.toThrow(/T7/)
})

it('skips null and truncated receipts without hiding valid older or newer copies', async () => {
  const { rt, capture, run } = fixture()
  const first = capture(1)
  writeFileSync(capture(2).receipt, '{"adapter":')
  writeFileSync(capture(3).receipt, 'null')
  capture(4, undefined, { points: null })
  capture(5, undefined, { points: [null, 'broken'] })
  capture(6, undefined, { points: {} })
  const last = capture(7)
  const original = run.getMockImplementation()!
  run.mockImplementation(async (args) => {
    const result = await original(args)
    return args[2] === 'find' ? { ...result, out: 'null\n{"truncated"\n' + result.out } : result
  })
  const copies = await snapshotsFor(rt, 'native', 'srv-workspaces')
  expect(copies.map((p) => p.id)).toEqual([last.id, first.id])
})

it.each(['cp', 'diff'])('returns partial scratch tree ownership after %s fails', async (failed) => {
  const { rt, capture, run } = fixture()
  const p = capture(1, '/home')
  const to = join(rt.cfg.restoreRoot, 'partial')
  const original = run.getMockImplementation()!
  run.mockImplementation(async (args) => {
    const result = await original(args)
    return args[2] === failed ? { code: 1, out: '', err: 'incomplete' } : result
  })
  await expect(restoreFiles(rt, 'native', 'home', p.id, '/home', to)).rejects.toThrow(/incomplete/)
  expect(run.mock.calls.at(-1)?.[0]).toEqual([
    'sudo',
    '-n',
    'chown',
    '-R',
    '--no-dereference',
    `${process.getuid?.()}:${process.getgid?.()}`,
    to,
  ])
})

it('rejects another source, traversal, symlinks into a sibling project and a dangling destination', async () => {
  const { rt, capture, run, cli } = fixture()
  const p = capture(1)
  const project = '/srv/workspaces/projects/aico'
  mkdirSync(join(p.target, 'projects/aico'), { recursive: true })
  mkdirSync(join(p.target, 'projects/neighbour'))
  symlinkSync('../neighbour', join(p.target, 'projects/aico/link'))
  const to = join(rt.cfg.restoreRoot, 'scratch')
  for (const path of [
    project + '/link',
    project + '/../neighbour',
    '/srv/workspaces/projects/neighbour',
  ]) {
    await expect(cli('browse', ['aico', p.id, path, '--target', 'native'])).rejects.toThrow()
    await expect(restoreFiles(rt, 'native', 'aico', p.id, path, to)).rejects.toThrow()
  }
  await expect(restoreFiles(rt, 'native', 'home', p.id, '/home', to)).rejects.toThrow(
    /selected source/,
  )
  symlinkSync('missing', to)
  await expect(restoreFiles(rt, 'native', 'aico', p.id, project, to)).rejects.toThrow(/links/)
  expect(run.mock.calls.some(([args]) => args.includes('cp'))).toBe(false)
})
