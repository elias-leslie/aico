import { generateKeyPairSync } from 'node:crypto'
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fingerprint, publicKeyOf } from '@aico/fleet/identity'
import { expect, it, onTestFinished } from 'vitest'
import { WebStore } from './db'
import { MachineReports } from './machine-reports'
import { projectConfig } from './project-record-config'

const write = (path: string, data: unknown) => {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, JSON.stringify(data), { mode: 0o600 })
}

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'aico-reports-'))
  mkdirSync(join(root, 'hub'), { mode: 0o700 })
  let clock = 123456789
  const guest = generateKeyPairSync('ed25519')
  const hub = generateKeyPairSync('ed25519')
  const cfg = projectConfig(
    'app',
    {
      repoUrl: 'https://github.com/test/app.git',
      repoId: 1234,
      patLoginName: 'test',
      owner: 'alice',
      members: {},
      devices: {
        guest: { role: 'editor', authors: ['bob'], publicKey: publicKeyOf(guest.publicKey) },
        hub: { role: 'editor', authors: ['alice'], publicKey: publicKeyOf(hub.publicKey) },
      },
    },
    false,
  )
  const pin = fingerprint(publicKeyOf(guest.publicKey))
  const recipient = cfg.devices.get('hub')!
  const db = new WebStore(join(root, 'web.db'), { hostName: 'guest' })
  onTestFinished(() => {
    db.close()
    rmSync(root, { recursive: true, force: true })
  })
  const make = (hostName: string) =>
    new MachineReports({
      dataDir: join(root, hostName),
      home: root,
      path: '',
      store: db,
      hostName,
      now: () => clock,
      release: () => ({
        snapshot: {
          commit: 'a'.repeat(40),
          sequence: 11,
          teamVersion: 3,
          state: 'Current',
          mode: 'manual',
        },
        toolkit: true,
      }),
    })
  const sender = make('guest')
  const receive = () => make('hub')
  const policy = join(root, '.config/aico/project-protection/app.json')
  const status = join(root, 'guest/project-protection/app/status.json')
  const configure = (to = recipient.id, override: Record<string, unknown> = {}) =>
    write(policy, {
      schema: 1,
      project: 'app',
      device: 'guest',
      reportTo: { repoId: cfg.repoId, recipient: to },
      ...override,
    })
  const send = () => sender.outgoing(cfg, recipient, () => guest.privateKey)
  return {
    cfg,
    root,
    db,
    pin,
    configure,
    send,
    receive,
    status,
    policy,
    advance: (by: number) => {
      clock += by
    },
  }
}

it('sends only to an enrolled recipient and persists a bounded signed receipt, never personal skill data', () => {
  const f = fixture()
  expect(f.send()).toBeUndefined()
  f.configure('b'.repeat(64))
  expect(f.send()).toBeUndefined()
  for (const override of [{ schema: 2 }, { project: 'other' }, { device: 'another' }]) {
    f.configure(undefined, override)
    expect(f.send()).toBeUndefined()
  }
  f.configure()
  chmodSync(f.policy, 0o644)
  expect(f.send()).toBeUndefined()
  chmodSync(f.policy, 0o600)
  const canon = join(f.root, '.local/share/aico/collab-toolkit/current/agent-skills/skills/example')
  write(join(canon, 'SKILL.md'), 'private text')
  const dir = join(f.root, '.codex/skills')
  write(join(dir, 'personal', 'SKILL.md'), 'private text')
  symlinkSync(canon, join(dir, 'example'))
  mkdirSync(join(f.root, '.local/bin'), { recursive: true })
  symlinkSync(process.execPath, join(f.root, '.local', 'bin', 'codex'))
  write(f.status, {
    schema: 1,
    project: 'app',
    state: 'protected',
    pending: 0,
    capturedAt: 1,
    uploadedAt: 1,
    verifiedAt: null,
    extra: 'private text',
  })
  const packet = f.send()!
  expect(packet.report).toMatchObject({
    skills: { codex: 1 },
    agents: ['codex'],
    projects: [{ project: 'app', pending: 0, backup: { uploadedAt: 1 } }],
  })
  expect(JSON.stringify(packet)).not.toMatch(/private text|personal|example|aico-reports-/)
  expect(f.receive().receipt(f.cfg, 'guest', f.pin, packet)).toEqual(packet.report)
  f.advance(86400000)
  expect(f.receive().receipt(f.cfg, 'guest', f.pin)).toEqual(packet.report)
  expect(f.receive().receipt(f.cfg, 'guest', 'c'.repeat(64))).toBeUndefined()
  f.cfg.devices.get('guest')!.expiresAt = 100
  expect(f.receive().receipt(f.cfg, 'guest', f.pin)).toBeUndefined()
})

it('rejects stale, forged, replayed and unrelated reports and cannot infer recovery from staging', () => {
  const f = fixture()
  f.configure()
  const read = (packet: unknown) => f.receive().receipt(f.cfg, 'guest', f.pin, packet)
  write(f.status, {
    schema: 1,
    project: 'app',
    state: 'protected',
    pending: 0,
    capturedAt: 1,
    uploadedAt: null,
    verifiedAt: null,
  })
  const first = f.send()!
  expect(first.report.projects[0].backup).toBeNull()
  expect(read({ ...first, report: { ...first.report, toolkit: false } })).toBeUndefined()
  expect(read({ ...first, report: { ...first.report, private: 'field' } })).toBeUndefined()
  expect(
    f.receive().receipt({ ...f.cfg, scope: 'app:1235' }, 'guest', f.pin, first),
  ).toBeUndefined()
  f.advance(60001)
  expect(read(first)).toBeUndefined()
  write(f.status, {
    schema: 1,
    project: 'app',
    state: 'local',
    pending: 1,
    capturedAt: 2,
    uploadedAt: null,
    verifiedAt: null,
  })
  const second = f.send()!
  expect(read(second)?.projects[0].backup?.state).toBe('local')
  f.advance(1)
  const last = f.send()!
  expect(read(last)).toEqual(second.report)
  // Even within a minute any change must persist, including a backup failure.
  write(f.status, {
    schema: 1,
    project: 'app',
    state: 'failed',
    pending: 1,
    capturedAt: 2,
    uploadedAt: null,
    checkedAt: 3,
    intervalMinutes: 5,
    targetMinutes: 15,
    oldestPendingAt: 1,
    verifiedAt: 1,
    verifiedTarget: 'local',
    verifiedId: 'private id',
  })
  f.advance(1)
  const failed = f.send()!
  expect(read(failed)?.projects[0].backup).toEqual({
    state: 'failed',
    pending: 1,
    capturedAt: 2,
    uploadedAt: null,
    checkedAt: 3,
    intervalMinutes: 5,
    targetMinutes: 15,
    oldestPendingAt: 1,
    verifiedAt: 1,
    verifiedTarget: 'local',
  })
  expect(read(second)).toEqual(failed.report)
  write(f.status, {
    schema: 1,
    project: 'other',
    state: 'protected',
    pending: 0,
    capturedAt: 2,
    uploadedAt: 2,
    verifiedAt: null,
  })
  expect(f.send()?.report.projects[0].backup).toBeNull()
})

it('keeps replica coverage separate from upload time and reads earlier signed layouts', () => {
  const f = fixture()
  f.configure()
  const read = () => f.receive().receipt(f.cfg, 'guest', f.pin, f.send())?.projects[0].backup
  const status = {
    schema: 1,
    project: 'app',
    state: 'protected',
    pending: 0,
    capturedAt: 2,
    uploadedAt: 2,
    verifiedAt: null,
  }
  write(f.status, status)
  expect(read()?.replicaAt).toBeUndefined()
  expect(f.receive().receipt(f.cfg, 'guest', f.pin)?.projects[0].backup?.uploadedAt).toBe(2)
  f.advance(1)
  write(f.status, { ...status, state: 'replicated', replicaAt: 2, uploadedAt: null })
  expect(read()).toMatchObject({ state: 'replicated', replicaAt: 2, uploadedAt: null })
  f.advance(1)
  write(f.status, { ...status, replicaAt: 2, uploadedAt: 4 })
  expect(read()).toMatchObject({ state: 'protected', replicaAt: 2, uploadedAt: 4 })
  f.advance(1)
  write(f.status, { ...status, state: 'replicated', replicaAt: 2 })
  expect(read()).toBeNull()
})

it('rejects a redirected receipts folder and cannot follow a private profile link', () => {
  const f = fixture()
  f.configure()
  const linked = join(f.root, 'unrelated')
  mkdirSync(linked, { mode: 0o700 })
  symlinkSync(linked, join(f.root, 'hub/machine-reports'))
  expect(f.receive().receipt(f.cfg, 'guest', f.pin, f.send())).toBeUndefined()
  expect(readdirSync(linked)).toEqual([])
  rmSync(f.policy)
  const alt = join(linked, 'profile')
  write(alt, {
    schema: 1,
    project: 'app',
    device: 'guest',
    reportTo: { repoId: f.cfg.repoId, recipient: f.cfg.devices.get('hub')!.id },
  })
  symlinkSync(alt, f.policy)
  expect(f.send()).toBeUndefined()
})

it('allows the existing signed clock tolerance, rejects future reports outside it and never rolls history back', () => {
  const f = fixture()
  f.configure()
  const fresh = f.send()!
  f.advance(-60001)
  const receive = () => f.receive().receipt(f.cfg, 'guest', f.pin, fresh)
  expect(receive()).toBeUndefined()
  f.advance(1)
  expect(receive()).toEqual(fresh.report)
  expect(f.receive().receipt(f.cfg, 'guest', f.pin, f.send())).toEqual(fresh.report)
})

it('counts queued records and latest sent and received edits separately by project', () => {
  const { db, cfg } = fixture()
  const row = (at: number) => ({
    version: String(at),
    document: JSON.stringify({ change: { at } }),
    state: 'saved' as const,
  })
  for (const at of [4, 2, 9]) db.appendProjectRecord(cfg.scope, () => row(at))
  db.acceptProjectRecords(cfg.scope, [row(4), row(2), row(5), row(3)], { tip: 'a', at: 8 })
  db.acceptProjectRecords('other', [row(17)], { tip: 'b', at: 20 })
  db.appendProjectRecord('other', () => row(19))
  expect(db.projectRecordActivity(cfg.scope)).toEqual({
    pending: 1,
    lastSyncAt: 8,
    lastPublishedAt: 4,
    lastReceivedAt: 5,
  })
  expect(db.projectRecordActivity('empty')).toEqual({
    pending: 0,
    lastSyncAt: null,
    lastPublishedAt: null,
    lastReceivedAt: null,
  })
})
