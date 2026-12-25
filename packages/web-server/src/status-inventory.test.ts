import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LAUNCH_SITE } from '@aico/notify'
import { config as backupConfig } from '@aico/ops'
import type { ShownRow } from '@aico/status'
import type { Project } from '@aico/tasks'
import { afterEach, beforeEach, expect, it } from 'vitest'
import type { MachineGuest } from './machines'
import { discoverInventory } from './status-inventory'

const capture = '2026-11-03T08:00:00.000Z'
const reported = '2026-11-03T09:00:00.000Z'
const expected = '2026-11-04T09:00:00.000Z'
const guest: MachineGuest = {
  machine: 'sample',
  vmid: 180,
  node: 'platform',
  kind: 'ct',
  state: 'running',
  since: capture,
  busy: null,
  failed: null,
  autostart: true,
  intent: 'always',
  powerable: false,
  cpus: null,
  memoryMb: null,
  projects: [],
}
const project: Project = {
  id: 'sample',
  name: 'Sample',
  root_path: '/private/code',
  category: null,
  base_url: null,
  public_url: null,
  health_endpoint: null,
  frontend_port: null,
  backend_port: null,
  sidebar_rank: null,
  backend_dir: null,
  browser_scripts_dir: null,
  data_dir: null,
  agent_configs: {},
  runtime: [
    { kind: 'ct', id: 180, label: 'Sample', power: false, intent: 'always', machine: 'sample' },
  ],
  merge_mode: 'changes',
  preview_hostname_template: null,
  test_config: {},
  created_at: 0,
  retired_at: null,
  retired_reason: null,
}

const row = (values: Pick<ShownRow, 'id' | 'kind'> & Partial<ShownRow>): ShownRow => ({
  what: 'Latest report',
  machine: 'office',
  state: 'ok',
  meaning: 'Wrote /private/files with a secret.',
  actions: [{ kind: 'run', ref: 'private-action' }],
  last_run: capture,
  next_run: expected,
  shown: 'ok',
  updated_at: reported,
  shown_since: null,
  ...values,
})

let directory: string
let env: NodeJS.ProcessEnv
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'aico-status-inventory-'))
  env = {
    HOST_STEWARD_DATA: directory,
    HOST_STEWARD_STATE: join(directory, 'host-state.json'),
    HOST_STEWARD_ASSETS: join(directory, 'assets.json'),
    AICO_BACKUPS_CONFIG: join(directory, 'backups.json'),
  }
})
afterEach(async () => {
  await rm(directory, { recursive: true, force: true })
})

const inventory = (rows: ShownRow[], items: MachineGuest[] = []) =>
  discoverInventory(rows, {
    machine: 'office',
    projects: () => [project],
    guests: () => ({ items, hosts: [], asOf: reported, failure: null }),
    env,
    now: () => Date.parse(reported),
  }).then((assets) => new Map(assets.map((asset) => [asset.id, asset])))

it('joins registered and discovered guests with cached power, deployment and repository evidence', async () => {
  await writeFile(
    join(directory, 'assets.toml'),
    `
[[assets]]
id = "platform"
kind = "host"
role = "pve"
data = true
backup_targets = ["absent-plan"]
[[assets]]
id = "sample-box"
kind = "ct"
vmid = 180
names = ["sample"]
data = true
note = "Private inventory text"
`,
  )
  await writeFile(
    env.HOST_STEWARD_STATE as string,
    JSON.stringify({
      checks: {
        assets: {
          discovered: [
            { vmid: 180, name: 'sample' },
            { vmid: 181, name: 'template', template: true },
          ],
        },
      },
      last_run: { assets: Date.parse(capture) / 1000 },
    }),
  )
  await writeFile(
    env.HOST_STEWARD_ASSETS as string,
    JSON.stringify({
      discovered: [{ vmid: 182, name: 'outdated' }],
    }),
  )
  const assets = await inventory(
    [
      row({ id: 'sample/machine', kind: 'machine', machine: 'sample' }),
      row({ id: 'deploy:sample', kind: 'service', machine: 'sample', project: 'sample' }),
      row({ id: 'office/wip-mirror/sample', kind: 'repo', project: 'sample', shown: 'failed' }),
      row({ id: 'office/check-ecc', kind: 'check' }),
      row({ id: 'office/proxmox', kind: 'link' }),
      row({ id: LAUNCH_SITE.row, kind: 'job' }),
      row({ id: 'jobs/seeyousunday-workspaces', kind: 'job', project: 'seeyousunday' }),
    ],
    [guest],
  )
  expect(assets.get('machine:sample-box')).toMatchObject({
    state: 'ok',
    source: 'Proxmox',
    dependsOn: ['machine:platform'],
    reportedAt: reported,
  })
  expect(assets.has('machine:sample')).toBe(false)
  expect(assets.has('machine:pve-180')).toBe(false)
  expect(assets.has('machine:pve-182')).toBe(false)
  expect(assets.get('machine:pve-181')).toMatchObject({ label: 'template (181)', state: 'off' })
  expect(assets.get('data:sample-box')?.state).toBe('unknown')
  expect(assets.get('data:platform')?.state).toBe('uncovered')
  expect(assets.get('status:deploy:sample')?.dependsOn).toEqual(['machine:sample-box'])
  expect(assets.get('repository:sample')?.state).toBe('failed')
  expect(assets.has('status:office/wip-mirror/sample')).toBe(false)
  expect(assets.get('status:office/check-ecc')?.group).toBe('Hardware')
  expect(assets.get('status:office/proxmox')?.kind).toBe('link')
  expect(assets.has(`status:${LAUNCH_SITE.row}`)).toBe(false)
  expect(assets.has('status:jobs/seeyousunday-workspaces')).toBe(false)
  expect(JSON.stringify([...assets.values()])).not.toMatch(/private|secret/)
})

const heartbeat = row({ id: 'sample/machine', kind: 'machine', machine: 'sample' })
const machineAsset = async (item: MachineGuest, ...reports: ShownRow[]) =>
  (await inventory(reports, [item])).get('machine:pve-180')

it.each(['late', 'failed', 'warn'] as const)(
  'a newer running observation cannot clear a %s heartbeat',
  async (shown) => {
    const report: ShownRow = { ...heartbeat, shown, state: shown === 'late' ? 'ok' : shown }
    expect(await machineAsset(guest, report)).toMatchObject({ state: shown, source: 'Status' })
  },
)

it('keeps a machine failure visible alongside a fresh fleet link', async () => {
  const failed: ShownRow = { ...heartbeat, state: 'failed', shown: 'failed', updated_at: capture }
  const link = { ...heartbeat, id: 'fleet/hub/sample', last_run: reported }
  for (const reports of [
    [link, failed],
    [failed, link],
  ])
    expect(await machineAsset(guest, ...reports)).toMatchObject({
      state: 'failed',
      lastFailure: capture,
    })
})

it('only a boot after the off mark can supersede it', async () => {
  const stopped = '2026-11-03T08:30:00.000Z'
  const off: ShownRow = { ...heartbeat, shown: 'off', shown_since: stopped }
  expect(await machineAsset(guest, off)).toMatchObject({
    state: 'off',
    source: 'Status',
    reportedAt: stopped,
  })
  expect(await machineAsset({ ...guest, since: reported }, off)).toMatchObject({
    state: 'ok',
    source: 'Proxmox',
  })
})

it('shows actions in progress and power failures even with a recent healthy heartbeat', async () => {
  const recent = { ...heartbeat, last_run: reported }
  const failed = { action: 'shutdown' as const, reason: 'Failed.', at: reported }
  expect((await machineAsset({ ...guest, busy: 'restart' }, recent))?.state).toBe('pending')
  expect(await machineAsset({ ...guest, failed }, recent)).toMatchObject({
    state: 'failed',
    lastFailure: reported,
  })
  expect((await machineAsset({ ...guest, state: 'unknown' }, heartbeat))?.state).toBe('ok')
})

it('keeps the startup grace period visible until the guest reports', async () => {
  const waiting: ShownRow = { ...heartbeat, shown: 'unknown', unknown_why: 'back' }
  expect((await machineAsset(guest, waiting))?.state).toBe('unknown')
})

it('uses the stop decision from Places, including owner stops and undeclared guests', async () => {
  const stopped = { ...guest, state: 'stopped' as const }
  expect((await machineAsset(stopped))?.state).toBe('off')
  expect((await machineAsset({ ...stopped, state: 'down' }))?.state).toBe('warn')
  await writeFile(
    join(directory, 'assets.toml'),
    '[[assets]]\nid = "pve-180"\nkind = "ct"\nvmid = 180',
  )
  expect((await machineAsset({ ...stopped, intent: null }))?.state).toBe('off')
})

it('preserves off and capture evidence independently from repository verification and restore', async () => {
  const stateDir = join(directory, 'backups')
  await mkdir(stateDir)
  await writeFile(
    env.AICO_BACKUPS_CONFIG as string,
    JSON.stringify({
      ...backupConfig({ AICO_BACKUP_MACHINE: 'office' }),
      workstation: 'office',
      stateDir,
      driveClients: {},
      appendClients: {},
      nativeSources: ['/srv/workspaces'],
      legacyHostState: join(directory, 'legacy-host'),
      legacyDriveState: join(directory, 'legacy-drive'),
    }),
  )
  await writeFile(
    join(stateDir, 'state.json'),
    JSON.stringify({
      copies: {
        'native//srv/workspaces': {
          target: 'native',
          dataAt: capture,
          snapshot: 'hidden-snapshot',
        },
        'drive/aico-office': { target: 'drive', dataAt: capture, path: '/hidden/path' },
      },
      runs: {
        native: { started: capture, unpluggedAt: reported, ok: true },
        verify: { started: capture, finished: reported, ok: true },
      },
      points: [],
    }),
  )
  await writeFile(
    env.HOST_STEWARD_ASSETS as string,
    JSON.stringify({
      discovered: [{ vmid: 190, name: 'legacy-guest' }],
    }),
  )
  const assets = await inventory([
    row({ id: 'office/machine', kind: 'machine' }),
    row({
      id: 'office/backup/native/srv-workspaces',
      kind: 'backup',
      shown: 'late',
      what: '/srv/workspaces recovery',
    }),
    row({ id: 'office/backup/restore-drill', kind: 'backup', project: 'aico' }),
    row({ id: 'office/backup/drive/.agent', kind: 'backup' }),
    row({
      id: 'standby/backup/drive/aico-standby',
      machine: 'standby',
      kind: 'backup',
      shown: 'unknown',
    }),
  ])
  expect(assets.get('machine:pve-190')).toMatchObject({
    label: 'legacy-guest (190)',
    state: 'unknown',
  })
  expect(assets.get('backup:office/native/srv-workspaces')).toMatchObject({
    state: 'off',
    lastCapture: capture,
    backup: { destination: 'T7' },
  })
  expect(assets.get('backup:office/drive/aico-office')).toMatchObject({
    state: 'ok',
    lastCapture: capture,
    backup: { destination: 'Drive' },
    recovery: {
      evidence: [{ label: 'Drive repository read-back check', state: 'ok', at: reported }],
    },
  })
  expect(assets.get('backup:office/drive/aico-office')?.lastRestore).toBeUndefined()
  expect(assets.get('backup:office/drive/.agent')?.lastCapture).toBe(capture)
  expect(assets.get('backup:standby/drive/aico-standby')).toMatchObject({
    state: 'unknown',
    lastCapture: capture,
  })
  expect(assets.get('status:office/backup/restore-drill')?.lastRestore).toBe(capture)
  expect(JSON.stringify([...assets.values()])).not.toMatch(/hidden-|\/hidden\/|\/srv\/workspaces/)
})

it('uses existing remote Drive receipts only while the fleet check is current', async () => {
  const cfg = backupConfig({ AICO_BACKUP_MACHINE: 'office' })
  await writeFile(
    env.AICO_BACKUPS_CONFIG as string,
    JSON.stringify({
      ...cfg,
      workstation: 'office',
      stateDir: directory,
      driveClients: { standby: { ...Object.values(cfg.driveClients)[0], guests: [] } },
      legacyHostState: join(directory, 'old'),
      legacyDriveState: join(directory, 'old2'),
    }),
  )
  await writeFile(
    env.HOST_STEWARD_STATE as string,
    JSON.stringify({
      checks: {
        backups: {
          remote_drive: [
            {
              machine: 'standby',
              source: 'aico-standby',
              captured: Date.parse(capture) / 1000,
              state: 'ok',
            },
            {
              machine: 'unknown',
              source: 'private-source',
              captured: Date.parse(capture) / 1000,
              state: 'ok',
            },
          ],
        },
      },
    }),
  )
  const check = row({ id: 'office/check-backups', kind: 'check' })
  const id = 'backup:standby/drive/aico-standby'
  const current = await inventory([check])
  expect(current.get(id)).toMatchObject({ state: 'ok', lastCapture: capture, reportedAt: reported })
  expect(current.has('backup:unknown/drive/private-source')).toBe(false)
  expect((await inventory([{ ...check, shown: 'late' }])).get(id)?.state).toBe('unknown')
})
