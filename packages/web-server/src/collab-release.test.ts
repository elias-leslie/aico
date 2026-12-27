import { createHash, generateKeyPairSync } from 'node:crypto'
import {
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
import { openContext } from '@aico/context'
import { afterEach, expect, it, vi } from 'vitest'
import {
  collabReleaseStatus,
  collabReleaseStatusWithLiveOp,
  dispatchCollabReleaseOp,
  dispatchPeerReleaseUpdate,
  listLinkedPeerReleases,
  sanitizePeerReleaseSnapshot,
  setAicoReleaseMode,
  toPeerReleaseSnapshot,
  wakeQueuedCollabInstall,
} from './collab-release'

const keys = [
  generateKeyPairSync('ed25519')
    .publicKey.export({ type: 'spki', format: 'der' })
    .toString('base64'),
]
const directory = JSON.stringify({ directory: '/private/dir', keys })
const sourceDigest = createHash('sha256').update(directory).digest('hex')
const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function tempHome(): string {
  const home = mkdtempSync(join(tmpdir(), 'release-state-'))
  dirs.push(home)
  return home
}

it('reports the hosted build instead of a stale signed Current and rejects signed installs', async () => {
  const home = tempHome()
  const opts = { home, hostName: 'collab-fixture', runSystemd: vi.fn() }
  const root = join(home, '.local/lib/aico')
  const state = join(home, '.local/state/aico/collab-release')
  const signed = 'a'.repeat(40)
  const hosted = 'b'.repeat(40)
  const id = '1-' + signed.slice(0, 12)
  const dir = join(root, 'releases', hosted)
  for (const folder of [state, dir, join(home, '.config/aico')])
    mkdirSync(folder, { recursive: true })
  writeFileSync(join(home, '.config/aico/collab-release.json'), directory)
  writeFileSync(
    join(state, 'active.json'),
    JSON.stringify({ current: { id, commit: signed, sequence: 1 }, previous: null }),
  )
  writeFileSync(
    join(state, 'status.json'),
    JSON.stringify({ installed: id, state: 'Current', available: id, sourceDigest }),
  )
  expect(collabReleaseStatus(home, opts).state).toBe('Current')
  symlinkSync(dir, join(root, 'ops'))
  const status = collabReleaseStatus(home, opts)
  expect(status).toMatchObject({
    managedByWorkstation: true,
    state: 'Disabled',
    enabled: false,
    installed: null,
    installedCommit: hosted,
    installedSequence: null,
    available: null,
    availableDigest: null,
    canRollback: false,
    supportsLiveUpdate: false,
  })
  expect(toPeerReleaseSnapshot(status)).toMatchObject({ commit: hosted, sequence: null })
  expect(toPeerReleaseSnapshot(status)).not.toHaveProperty('localChannel')
  writeFileSync(join(state, 'queued-install.json'), JSON.stringify({ id, digest: 'c'.repeat(64) }))
  await wakeQueuedCollabInstall(home, opts.runSystemd)
  const old = join(root, 'collab/releases', id)
  const out = join(old, 'packages/web-frontend/out')
  for (const path of [out, join(root, 'web')]) mkdirSync(path, { recursive: true })
  writeFileSync(join(old, 'release-meta.json'), JSON.stringify({ sourceCommit: signed }))
  symlinkSync(old, join(root, 'collab/current'))
  symlinkSync(join(root, 'collab/current/packages/web-frontend/out'), join(root, 'web/current'))
  const mixed = collabReleaseStatus(home, opts)
  expect(mixed).toMatchObject({ installedCommit: signed, toolsCommit: hosted, installed: null })
  expect(toPeerReleaseSnapshot(mixed).commit).toBe(signed)
  for (const action of ['update', 'install-when-idle', 'rollback'] as const)
    await expect(dispatchCollabReleaseOp(action, opts)).rejects.toThrow(/workstation/i)
  expect(opts.runSystemd).not.toHaveBeenCalled()
})

it('keeps signed recovery available when first activation stopped between current and ops', async () => {
  const home = tempHome()
  const root = join(home, '.local/lib/aico')
  const state = join(home, '.local/state/aico/collab-release')
  const hosted = join(root, 'releases', 'b'.repeat(40))
  const signed = join(root, 'collab/releases/1-aaaaaaaaaaaa')
  for (const path of [state, hosted, signed, join(home, '.config/aico')])
    mkdirSync(path, { recursive: true })
  symlinkSync(hosted, join(root, 'ops'))
  symlinkSync(signed, join(root, 'collab/current'))
  writeFileSync(join(home, '.config/aico/collab-release.json'), directory)
  writeFileSync(
    join(state, 'queued-install.json'),
    JSON.stringify({ id: '1-aaaaaaaaaaaa', digest: 'c'.repeat(64) }),
  )
  writeFileSync(join(state, 'pending.json'), '{}')
  const opts = { hostName: 'collab-fixture' }
  const runSystemd = vi.fn()
  expect(collabReleaseStatus(home, opts).enabled).toBe(true)
  await wakeQueuedCollabInstall(home, runSystemd)
  expect(runSystemd).toHaveBeenCalledOnce()
  rmSync(join(state, 'pending.json'))
  expect(collabReleaseStatus(home, opts).managedByWorkstation).toBe(true)
  await wakeQueuedCollabInstall(home, runSystemd)
  expect(runSystemd).toHaveBeenCalledOnce()
})

it('reports the local verified installation, excluding config and obsolete check results', () => {
  const home = tempHome()
  expect(collabReleaseStatus(home)).toMatchObject({
    state: 'Disabled',
    mode: 'disabled',
    enabled: false,
  })
  const dir = join(home, '.local/state/aico/collab-release')
  mkdirSync(dir, { recursive: true })
  mkdirSync(join(home, '.config/aico'), { recursive: true })
  writeFileSync(join(home, '.config/aico/collab-release.json'), 'not for the UI')
  expect(collabReleaseStatus(home)).toMatchObject({ state: 'Fault', mode: 'auto', enabled: true })
  writeFileSync(join(dir, 'active.json'), '{"current":{"id":"one"}}')
  const cached = { installed: 'one', state: 'Ready to update', available: 'two' }
  writeFileSync(join(dir, 'status.json'), JSON.stringify({ ...cached, config: 'private' }))
  expect(collabReleaseStatus(home)).toMatchObject({
    state: 'Fault',
    source: 'unknown',
    available: null,
  })
  writeFileSync(join(home, '.config/aico/collab-release.json'), directory)
  expect(collabReleaseStatus(home)).toMatchObject({
    state: 'Fault',
    source: 'directory',
    available: null,
  })
  writeFileSync(
    join(dir, 'status.json'),
    JSON.stringify({ ...cached, config: 'private', sourceDigest }),
  )
  expect(collabReleaseStatus(home)).toMatchObject({ ...cached, enabled: true, mode: 'auto' })
  expect(collabReleaseStatus(home)).not.toHaveProperty('config')
  writeFileSync(join(dir, 'active.json'), '{"current":{"id":"two"}}')
  expect(collabReleaseStatus(home).state).toBe('Fault')
  writeFileSync(join(dir, 'disabled'), '')
  expect(collabReleaseStatus(home)).toMatchObject({
    state: 'Disabled',
    mode: 'disabled',
    installed: 'two',
    available: null,
  })
})

it('reports only the signed source type and requires evidence before claiming Current', () => {
  const home = tempHome()
  const options = { home, hostName: 'collab-guest' }
  const status = () => collabReleaseStatus(home, options)
  expect(status()).toMatchObject({ state: 'Disabled', source: 'unconfigured' })
  const dir = join(home, '.local/state/aico/collab-release')
  const config = join(home, '.config/aico/collab-release.json')
  mkdirSync(dir, { recursive: true })
  mkdirSync(join(home, '.config/aico'), { recursive: true })
  writeFileSync(config, directory)
  writeFileSync(join(dir, 'active.json'), '{"current":{"id":"one"}}')
  writeFileSync(join(dir, 'status.json'), '{"installed":"one","state":"Current"}')
  expect(status()).toMatchObject({ state: 'Fault', source: 'directory' })
  expect(setAicoReleaseMode({ mode: 'manual' }, options)).toMatchObject({ state: 'Fault' })
  const current = {
    installed: 'one',
    state: 'Current',
    available: 'one',
    sourceDigest,
    checkedAt: '2026-12-14T05:00:00.123456+00:00',
  }
  writeFileSync(join(dir, 'status.json'), JSON.stringify(current))
  expect(status()).toMatchObject({ state: 'Current', source: 'directory' })
  expect(setAicoReleaseMode({ mode: 'manual' }, options).state).toBe('Current')
  const peer = toPeerReleaseSnapshot(status())
  expect(peer.checkedAt).toBe('2026-12-14T05:00:00.123Z')
  expect(
    sanitizePeerReleaseSnapshot({ ...peer, checkedAt: 'untrusted' })?.checkedAt,
  ).toBeUndefined()
  expect(sanitizePeerReleaseSnapshot(peer)?.localChannel).toBe(true)
  expect(peer).not.toHaveProperty('sourceDigest')
  expect(peer).not.toHaveProperty('source')
  writeFileSync(config, JSON.stringify({ keys, directory: '/other' }))
  expect(status()).toMatchObject({ state: 'Fault', source: 'directory', available: null })
  const github = JSON.stringify({ keys, repository: 'private/repo', ghConfigDir: '/private/gh' })
  writeFileSync(config, github)
  expect(status()).toMatchObject({ state: 'Fault', source: 'github', available: null })
  writeFileSync(
    join(dir, 'status.json'),
    JSON.stringify({ ...current, sourceDigest: createHash('sha256').update(github).digest('hex') }),
  )
  expect(status()).toMatchObject({ state: 'Current', source: 'github' })
  expect(status()).not.toHaveProperty('sourceDigest')
  expect(JSON.stringify(status())).not.toContain('private')
  expect(toPeerReleaseSnapshot(status())).not.toHaveProperty('source')
  for (const bad of [
    { directory: '/folder' },
    { keys, directory: 'relative' },
    { keys: [...keys, ...keys], directory: '/folder' },
    { keys: ['garbage'], directory: '/folder' },
    { keys, repository: 'org/repo' },
    { keys, repository: 'org/repo', ghConfigDir: 'relative' },
    { keys, repository: 'org/repo', ghConfigDir: '/gh', extra: true },
  ]) {
    writeFileSync(config, JSON.stringify(bad))
    for (const state of ['Ready to update', 'Deferred']) {
      writeFileSync(
        join(dir, 'status.json'),
        JSON.stringify({ ...current, state, available: 'next', availableDigest: 'f'.repeat(64) }),
      )
      expect(status()).toMatchObject({
        source: 'unknown',
        state: 'Fault',
        available: null,
        availableDigest: null,
      })
    }
  }
  writeFileSync(config, 'invalid')
  expect(status()).toMatchObject({ state: 'Fault', source: 'unknown' })
})

it('reads installKind, real sourceCommit, team baseline receipt (read-only), and fail-closed corrupt pin', () => {
  const home = tempHome()
  const sha = 'a'.repeat(40)
  const dataDir = join(home, '.local/state/aico')
  const releaseDir = join(home, '.local/lib/aico/releases', sha)
  const toolkitDir = join(home, '.local/share/aico/collab-toolkit')
  mkdirSync(releaseDir, { recursive: true })
  mkdirSync(toolkitDir, { recursive: true })
  mkdirSync(dataDir, { recursive: true })
  writeFileSync(
    join(releaseDir, 'release-meta.json'),
    JSON.stringify({ sourceCommit: sha, team: true }),
  )
  symlinkSync(releaseDir, join(home, '.local/lib/aico/ops'))
  writeFileSync(join(toolkitDir, 'manifest.json'), '{"version":"v1"}')

  // Seed context.db with team.baseline + a personal memory (must never leak).
  const db = openContext(join(dataDir, 'context.db'))
  db.prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run(
    'team.baseline',
    JSON.stringify({
      projects: { 'project:seeyousunday': { project: 'seeyousunday', version: 2, sha256: 'abc' } },
      items: { 'prompt:a': { version: 2 }, 'prompt:local': { version: 1 } },
    }),
  )
  db.prepare(
    `INSERT INTO memories (id, scope, scope_id, tier, summary, content, created_at, updated_at)
     VALUES ('mem-1', 'global', '', 'reference', 'private', 'TOP_SECRET_PERSONAL_MEMORY', '2026-01-01', '2026-01-01')`,
  ).run()
  db.close()

  const status = collabReleaseStatus(home, { hostName: 'davion-sidarli', dataDir })
  expect(status.installKind).toBe('workstation')
  expect(status.installedCommit).toBe(sha)
  expect(status.team).toMatchObject({
    version: 2,
    latestVersion: expect.any(Number),
    projects: ['seeyousunday'],
    preservedCount: 1,
    toolkitHash: expect.stringMatching(/^[0-9a-f]{64}$/),
  })
  expect(JSON.stringify(status)).not.toContain('TOP_SECRET_PERSONAL_MEMORY')

  // Pin on workstation without signed channel (0600), then unpin with mode: 'disabled'.
  const pinned = setAicoReleaseMode(
    { mode: 'pinned', reason: 'Demo freeze' },
    { home, hostName: 'davion-sidarli', dataDir },
  )
  expect(pinned).toMatchObject({
    mode: 'pinned',
    state: 'Pinned',
    pinReason: 'Demo freeze',
    pinnedVersion: sha,
  })
  const pinFile = join(home, '.config/aico/release-pin.json')
  expect(statSync(pinFile).mode & 0o777).toBe(0o600)

  // Peer snapshot MUST strip pinReason, projects, and paths.
  const snap = toPeerReleaseSnapshot(pinned)
  expect(snap).toEqual({
    commit: sha,
    sequence: null,
    teamVersion: 2,
    mode: 'pinned',
    state: 'Pinned',
  })
  expect(JSON.stringify(snap)).not.toContain('Demo freeze')
  expect(JSON.stringify(snap)).not.toContain('seeyousunday')
  expect(
    sanitizePeerReleaseSnapshot({
      ...snap,
      pinReason: 'secret',
      projects: ['seeyousunday'],
      ghConfigDir: '/home/u/.config/gh',
    }),
  ).toEqual(snap)

  // Corrupt pin fails closed.
  writeFileSync(pinFile, '{bad-json')
  expect(collabReleaseStatus(home, { hostName: 'davion-sidarli', dataDir })).toMatchObject({
    mode: 'pinned',
    state: 'Fault',
  })

  // Unpin workstation via mode: 'disabled'.
  const unpinned = setAicoReleaseMode(
    { mode: 'disabled' },
    { home, hostName: 'davion-sidarli', dataDir },
  )
  expect(unpinned).toMatchObject({ mode: 'disabled', state: 'Disabled', pinReason: null })

  // Unconfigured collab guest rejects auto/manual with 400 and bad mode/reason with 422.
  expect(() => setAicoReleaseMode({ mode: 'manual' }, { home, hostName: 'collab-nate' })).toThrow()
  expect(() => setAicoReleaseMode({ mode: 'bogus' }, { home, hostName: 'collab-nate' })).toThrow()
  expect(() =>
    setAicoReleaseMode(
      { mode: 'pinned', reason: 'ghp_1234567890abcdef' },
      { home, hostName: 'collab-nate' },
    ),
  ).toThrow()
})

it('dispatches detached systemd-run with exact trusted argv, never falls back on 503, and survives restart via op.json', async () => {
  const home = tempHome()
  const stateDir = join(home, '.local/state/aico/collab-release')
  const configDir = join(home, '.config/aico')
  const updaterPath = join(home, '.local/lib/aico/collab/updater.py')
  mkdirSync(stateDir, { recursive: true })
  mkdirSync(configDir, { recursive: true })
  mkdirSync(join(home, '.local/lib/aico/collab'), { recursive: true })
  writeFileSync(updaterPath, '#!/usr/bin/env python3\n')
  writeFileSync(join(configDir, 'collab-release.json'), directory)
  writeFileSync(
    join(stateDir, 'active.json'),
    JSON.stringify({
      current: { id: '2-bbbbbbbbbbbb', commit: 'b'.repeat(40), sequence: 2 },
      previous: { id: '1-aaaaaaaaaaaa', commit: 'a'.repeat(40), sequence: 1 },
    }),
  )
  writeFileSync(
    join(stateDir, 'status.json'),
    JSON.stringify({
      installed: '2-bbbbbbbbbbbb',
      sourceDigest,
      state: 'Ready to update',
      available: '3-cccccccccccc',
      availableCommit: 'c'.repeat(40),
    }),
  )

  const calls: { command: string; argv: readonly string[] }[] = []
  const op = await dispatchCollabReleaseOp('update', {
    home,
    hostName: 'collab-nate-mbp',
    runSystemd: async (command, argv) => {
      calls.push({ command, argv })
    },
  })
  expect(op.action).toBe('update')
  expect(op.status).toBe('running')
  expect(calls).toHaveLength(1)
  expect(calls[0]?.command).toBe('systemd-run')
  const argv = calls[0]?.argv ?? []
  expect(argv).toEqual([
    '--user',
    '--no-ask-password',
    '--collect',
    '--service-type=exec',
    `--unit=aico-collab-op-${op.id}`,
    '--',
    '/usr/bin/python3',
    updaterPath,
    'update',
    '--op-file',
    join(stateDir, 'op.json'),
  ])
  expect(argv).not.toContain('--wait')
  expect(argv).not.toContain('--pipe')
  expect(argv).not.toContain('--scope')
  expect(argv.join(' ')).not.toContain('PartOf=aico-web.service')

  // Concurrent op blocked with 409 while unit is active.
  await expect(
    dispatchCollabReleaseOp('check', {
      home,
      hostName: 'collab-nate-mbp',
      isUnitActive: async () => true,
      runSystemd: vi.fn(),
    }),
  ).rejects.toMatchObject({ status: 409 })

  // A reboot can remove the unit without writing a final receipt.
  const afterRestart = await collabReleaseStatusWithLiveOp(home, {
    hostName: 'collab-nate-mbp',
    isUnitActive: async (unit) => {
      expect(unit).toBe(`aico-collab-op-${op.id}.service`)
      return false
    },
  })
  expect(afterRestart.activeOp).toMatchObject({ id: op.id, status: 'failed' })
  // Another request can have replaced the interrupted operation during the probe.
  const runAfterRace = vi.fn()
  await expect(
    dispatchCollabReleaseOp('check', {
      home,
      hostName: 'collab-nate-mbp',
      isUnitActive: async () => {
        writeFileSync(join(stateDir, 'op.json'), JSON.stringify({ ...op, id: '1122334455667788' }))
        return false
      },
      runSystemd: runAfterRace,
    }),
  ).rejects.toMatchObject({ status: 409 })
  expect(runAfterRace).not.toHaveBeenCalled()
  // A genuine final receipt still takes precedence.
  writeFileSync(
    join(stateDir, 'op.json'),
    JSON.stringify({
      ...op,
      status: 'done',
      finishedAt: '2026-12-16T18:00:00Z',
      detail: 'Updated cleanly.',
    }),
  )
  expect(collabReleaseStatus(home, { hostName: 'collab-nate-mbp' }).activeOp).toMatchObject({
    id: op.id,
    status: 'done',
    detail: 'Updated cleanly.',
  })

  // The signed updater checks pane isolation. Rollback can restore an older supervisor.
  await expect(
    dispatchCollabReleaseOp('rollback', {
      home,
      hostName: 'collab-nate-mbp',
      busySessions: 2,
      runSystemd: vi.fn(),
    }),
  ).rejects.toMatchObject({ status: 409 })
  expect(collabReleaseStatus(home, { hostName: 'collab-nate-mbp' }).supportsLiveUpdate).toBe(true)

  // systemd-run failure returns 503 cleanly (NO child process fallback) and marks op.json failed.
  await expect(
    dispatchCollabReleaseOp('check', {
      home,
      hostName: 'collab-nate-mbp',
      runSystemd: async () => {
        throw new Error('systemd user bus unavailable')
      },
    }),
  ).rejects.toMatchObject({ status: 503 })
  const failedOp = JSON.parse(readFileSync(join(stateDir, 'op.json'), 'utf8'))
  expect(failedOp.status).toBe('failed')
})

it('dispatches the exact selected release while busy, wakes the existing service, and exposes only a queue receipt', async () => {
  const home = tempHome()
  const state = join(home, '.local/state/aico/collab-release')
  const config = join(home, '.config/aico')
  const digest = 'f'.repeat(64)
  const id = '3-cccccccccccc'
  mkdirSync(state, { recursive: true })
  mkdirSync(config, { recursive: true })
  writeFileSync(join(config, 'collab-release.json'), directory)
  writeFileSync(
    join(state, 'status.json'),
    JSON.stringify({
      sourceDigest,
      state: 'Ready to update',
      available: id,
      availableDigest: digest,
    }),
  )
  const runSystemd = vi.fn(async () => {})
  const options = { home, busySessions: 2, runSystemd }
  await expect(
    dispatchCollabReleaseOp('install-when-idle', {
      ...options,
      digest: 'a'.repeat(64),
    }),
  ).rejects.toMatchObject({ status: 409 })
  await dispatchCollabReleaseOp('install-when-idle', { ...options, digest })
  expect(runSystemd).toHaveBeenCalledWith(
    'systemd-run',
    expect.arrayContaining(['install-when-idle', '--digest', digest]),
  )
  writeFileSync(
    join(state, 'queued-install.json'),
    JSON.stringify({
      id,
      digest,
      envelope: { payload: 'internal manifest' },
    }),
  )
  expect(collabReleaseStatus(home, options).queuedInstall).toEqual({ id, digest })
  const restarted = await collabReleaseStatusWithLiveOp(home, {
    ...options,
    isUnitActive: async () => false,
  })
  let revoked = false
  await expect(
    dispatchCollabReleaseOp('check', {
      ...options,
      isUnitActive: async () => {
        revoked = true
        return false
      },
      authorize: () => {
        if (revoked) throw new Error('revoked')
      },
    }),
  ).rejects.toThrow('revoked')
  expect(runSystemd).toHaveBeenCalledTimes(1)
  expect(restarted.queuedInstall).toEqual({ id, digest })
  expect(restarted.activeOp?.status).toBe('done')
  await wakeQueuedCollabInstall(home, runSystemd)
  expect(runSystemd).toHaveBeenLastCalledWith('systemctl', [
    '--user',
    '--no-ask-password',
    'start',
    '--no-block',
    'aico-collab-release.service',
  ])
  setAicoReleaseMode({ mode: 'pinned' }, options)
  runSystemd.mockClear()
  await wakeQueuedCollabInstall(home, runSystemd)
  expect(runSystemd).not.toHaveBeenCalled()
  await dispatchCollabReleaseOp('cancel-install', {
    ...options,
    digest,
    isUnitActive: async () => false,
  })
  expect(runSystemd).toHaveBeenCalledWith(
    'systemd-run',
    expect.arrayContaining(['cancel-install', '--digest', digest]),
  )
})

it('does not judge the workstation by a guest build or mistake an unknown link for a powered-off VM', () => {
  const home = tempHome()
  const hostName = 'collab-own'
  const hub = 'davion-sidarli'
  const options = {
    home,
    hostName,
    fleetConfigPath: join(home, 'fleet.json'),
    fleetAllowlistPath: join(home, 'pins.json'),
    tetherHosts: [{ name: hub, peerHub: true }],
  }
  const guest = collabReleaseStatus(home, { hostName, installedCommit: 'a'.repeat(40) })
  expect(listLinkedPeerReleases(guest, options).peers[0]).toMatchObject({
    kind: 'workstation',
    managedByOwner: false,
    canRemoteUpdate: false,
    drift: 'unknown',
  })
  const connected = {
    ...options,
    syncPeers: [
      {
        name: hub,
        host: hub,
        state: 'ok' as const,
        lastSyncAt: Date.now(),
        release: toPeerReleaseSnapshot(
          collabReleaseStatus(home, { hostName: hub, installedCommit: 'b'.repeat(40) }),
        ),
      },
    ],
  }
  expect(listLinkedPeerReleases(guest, connected).peers[0]).toMatchObject({
    kind: 'workstation',
    online: true,
    drift: 'unknown',
    canRemoteUpdate: false,
  })
  expect(
    listLinkedPeerReleases(guest, {
      ...connected,
      tetherHosts: [{ name: hub, state: 'identity_changed' }],
    }).peers[0],
  ).toMatchObject({ online: false, canRemoteUpdate: false, drift: 'unknown' })
})

it('compares peers with the accepted build even when web and CLI releases differ', () => {
  const home = tempHome()
  const root = join(home, '.local/lib/aico')
  const web = 'a'.repeat(40)
  const cli = 'b'.repeat(40)
  const out = join(root, 'releases', web, 'packages/web-frontend/out')
  const ops = join(root, 'releases', cli)
  for (const dir of [out, ops, join(root, 'web')]) mkdirSync(dir, { recursive: true })
  symlinkSync(out, join(root, 'web/current'))
  symlinkSync(ops, join(root, 'ops'))
  const accepted = 'c'.repeat(40)
  writeFileSync(join(root, 'releases/.accepted'), accepted + '\n')
  const status = collabReleaseStatus(home, { hostName: 'davion-sidarli' })
  expect(status).toMatchObject({ installedCommit: web, toolsCommit: cli, syncCommit: accepted })
  const linked = listLinkedPeerReleases(status, {
    home,
    hostName: 'davion-sidarli',
    fleetConfigPath: join(home, 'fleet.json'),
    fleetAllowlistPath: join(home, 'pins.json'),
    tetherHosts: [
      {
        name: 'aico',
        state: 'connected',
        ssh: 'aico',
        release: {
          ...toPeerReleaseSnapshot(status),
          commit: cli,
        },
      },
    ],
  })
  expect(linked.local.commit).toBe(accepted)
  expect(linked.peers[0]?.drift).toBe('different')
  writeFileSync(join(root, 'releases/.accepted'), 'invalid')
  expect(collabReleaseStatus(home).syncCommit).toBeNull()
  writeFileSync(join(root, 'releases/.accepted'), '')
  const cwd = vi
    .spyOn(process, 'cwd')
    .mockReturnValue(join(root, 'releases', accepted, 'packages/web-server'))
  try {
    expect(collabReleaseStatus(home).syncCommit).toBe(accepted)
  } finally {
    cwd.mockRestore()
  }
})

it('enforces owner-managed allowlist for peer release listing and detached remote updates', async () => {
  const home = tempHome()
  const fleetConfig = join(home, 'fleet.json')
  const allowlist = join(home, 'fleet-peers.json')
  const hostsFile = join(home, 'hosts.json')
  const peerScript = join(home, 'peer-release.sh')
  writeFileSync(peerScript, '#!/bin/sh\n', { mode: 0o755 })
  writeFileSync(
    fleetConfig,
    JSON.stringify({
      peers: [
        { name: 'aico', endpoint: { address: '192.168.86.59', port: 7449 }, personal: true },
        { name: 'collab-kasadis-gem', endpoint: { address: '192.168.86.60', port: 7449 } },
        {
          name: 'collab-nate-mbp',
          endpoint: { address: '127.0.0.1', port: 17449 },
          wan: true,
          peerHub: true,
        },
      ],
    }),
  )
  writeFileSync(
    allowlist,
    JSON.stringify({
      pins: [
        { name: 'aico', publicKey: 'k1', role: 'full' },
        { name: 'agent-work', publicKey: 'k4', role: 'worker' },
        { name: 'collab-kasadis-gem', publicKey: 'k2', role: 'worker' },
        { name: 'collab-nate-mbp', publicKey: 'k3', role: 'collaborator' },
      ],
    }),
  )
  writeFileSync(
    hostsFile,
    JSON.stringify([
      { name: 'aico', ssh: 'aico-gem' },
      { name: 'collab-kasadis-gem', ssh: 'collab-kasadis-gem' },
      { name: 'collab-nate-mbp', ssh: 'collab-nate-mbp', peerHub: true },
    ]),
  )

  const localSha = 'b'.repeat(40)
  const oldSha = 'a'.repeat(40)
  const localStatus = collabReleaseStatus(home, {
    hostName: 'davion-sidarli',
    installedCommit: localSha,
  })
  const opts = {
    home,
    hostName: 'davion-sidarli',
    fleetConfigPath: fleetConfig,
    fleetAllowlistPath: allowlist,
    hostsFile,
    peerReleaseScriptPath: peerScript,
    tetherHosts: [
      { name: 'aico', hostname: 'aico-gem', ssh: 'aico-gem', state: 'connected' },
      { name: 'agent-work', ssh: 'agent-work', state: 'connected' },
      {
        name: 'collab-kasadis-gem',
        hostname: 'collab-kasadis-gem',
        state: 'connected',
        pinned: true,
      },
      { name: 'collab-nate-mbp', hostname: 'collab-nate-mbp', state: 'connected', peerHub: true },
    ],
    syncPeers: [
      {
        name: 'aico',
        host: 'aico',
        state: 'ok' as const,
        lastSyncAt: Date.now(),
        standby: true,
        release: {
          commit: oldSha,
          sequence: null,
          teamVersion: null,
          mode: 'disabled' as const,
          state: 'Disabled' as const,
        },
        releaseObservedAt: Date.now(),
      },
      {
        name: 'collab-nate-mbp',
        host: 'collab-nate-mbp',
        state: 'ok' as const,
        lastSyncAt: Date.now(),
        // fa6413c5 peer: no release field!
      },
    ],
  }

  const list = listLinkedPeerReleases(localStatus, opts)
  expect(list.local).toMatchObject({ name: 'davion-sidarli', commit: localSha })
  expect(list.peers.find((p) => p.name === 'aico')).toMatchObject({
    kind: 'standby',
    managedByOwner: true,
    canRemoteUpdate: true,
    drift: 'different',
  })
  expect(list.peers.find((p) => p.name === 'collab-kasadis-gem')).toMatchObject({
    kind: 'hosted-guest',
    managedByOwner: true,
    canRemoteUpdate: false,
    drift: 'pinned',
  })
  expect(list.peers.find((p) => p.name === 'collab-nate-mbp')).toMatchObject({
    kind: 'collaborator-vm',
    managedByOwner: false,
    canRemoteUpdate: false,
    drift: 'unknown',
    pinReason: null,
  })

  const folder = listLinkedPeerReleases(localStatus, {
    ...opts,
    syncPeers: [
      {
        name: 'collab-nate-mbp',
        host: 'collab-nate-mbp',
        state: 'ok',
        lastSyncAt: Date.now(),
        release: {
          mode: 'manual',
          state: 'Current',
          localChannel: true,
          checkedAt: new Date().toISOString(),
          commit: null,
          teamVersion: null,
          sequence: null,
        },
      },
    ],
  })
  expect(folder.peers.find((p) => p.name === 'collab-nate-mbp')).toMatchObject({
    localChannel: true,
    drift: 'current',
    canRemoteUpdate: false,
  })
  // 422 invalid hostname, 403 collaborator VM, 409 pinned hosted guest.
  await expect(dispatchPeerReleaseUpdate('../bad', localStatus, opts)).rejects.toMatchObject({
    status: 422,
  })
  await expect(
    dispatchPeerReleaseUpdate('collab-nate-mbp', localStatus, opts),
  ).rejects.toMatchObject({ status: 403 })
  await expect(
    dispatchPeerReleaseUpdate('collab-kasadis-gem', localStatus, opts),
  ).rejects.toMatchObject({ status: 409 })

  expect(list.peers.find((p) => p.name === 'agent-work')).toMatchObject({
    kind: 'worker',
    managedByOwner: true,
    canRemoteUpdate: false,
  })
  const launch = vi.fn()
  const stale = { ...opts, syncPeers: [{ ...opts.syncPeers[0]!, releaseObservedAt: 1 }] }
  expect(
    listLinkedPeerReleases(localStatus, stale).peers.find((p) => p.name === 'aico'),
  ).toMatchObject({ drift: 'stale', canRemoteUpdate: false })
  await expect(
    dispatchPeerReleaseUpdate('aico', localStatus, { ...stale, runSystemd: launch }),
  ).rejects.toMatchObject({ status: 409 })
  await expect(
    dispatchPeerReleaseUpdate('agent-work', localStatus, { ...opts, runSystemd: launch }),
  ).rejects.toMatchObject({ status: 409 })
  expect(launch).not.toHaveBeenCalled()

  // 202 detached systemd-run for online unpinned standby.
  const calls: string[][] = []
  const started = await dispatchPeerReleaseUpdate('aico', localStatus, {
    ...opts,
    runSystemd: async (_cmd, argv) => {
      calls.push([...argv])
    },
  })
  expect(started).toMatchObject({ host: 'aico', status: 'running' })
  expect(calls[0]).toContain('--service-type=exec')
  expect(calls[0]).toContain('aico-gem')
  expect(calls[0]).toContain('aico')

  // A completed deploy and a version report arrive on different channels.
  const opPath = join(home, '.local/state/aico/collab-release/peer-ops/aico.json')
  const running = JSON.parse(readFileSync(opPath, 'utf8'))
  const finished = Date.now() + 1000
  writeFileSync(
    opPath,
    JSON.stringify({ ...running, status: 'skipped', finishedAt: new Date(finished).toISOString() }),
  )
  expect(
    listLinkedPeerReleases(localStatus, opts).peers.find((p) => p.name === 'aico'),
  ).toMatchObject({
    activeOp: { status: 'skipped' },
    canRemoteUpdate: true,
    drift: 'different',
  })
  writeFileSync(
    opPath,
    JSON.stringify({ ...running, status: 'done', finishedAt: new Date(finished).toISOString() }),
  )
  const standby = () =>
    listLinkedPeerReleases(localStatus, opts).peers.find((p) => p.name === 'aico')
  expect(standby()).toMatchObject({
    drift: 'checking',
    canRemoteUpdate: false,
    activeOp: { status: 'done', finishedAt: new Date(finished).toISOString() },
  })
  await expect(
    dispatchPeerReleaseUpdate('aico', localStatus, { ...opts, runSystemd: launch }),
  ).rejects.toMatchObject({ status: 409 })
  expect(launch).not.toHaveBeenCalled()
  // A fresh mismatch is real. Never infer success from an exit code alone.
  const sample = opts.syncPeers[0]!
  sample.releaseObservedAt = finished + 1
  expect(standby()).toMatchObject({ drift: 'different', canRemoteUpdate: true })
  sample.release!.commit = localSha
  expect(standby()).toMatchObject({ drift: 'current', installedCommit: localSha })
})

it('reloads user systemd when setAicoReleaseMode migrates a legacy update unit to timer', () => {
  const home = tempHome()
  const stateDir = join(home, '.local/state/aico/collab-release')
  const configDir = join(home, '.config/aico')
  const unitDir = join(home, '.config/systemd/user')
  const unitPath = join(unitDir, 'aico-collab-release.service')
  mkdirSync(stateDir, { recursive: true })
  mkdirSync(configDir, { recursive: true })
  mkdirSync(unitDir, { recursive: true })
  writeFileSync(join(configDir, 'collab-release.json'), directory)
  writeFileSync(
    join(stateDir, 'active.json'),
    JSON.stringify({ current: { id: '1-aaaaaaaaaaaa', commit: 'a'.repeat(40), sequence: 1 } }),
  )
  writeFileSync(
    join(stateDir, 'status.json'),
    JSON.stringify({
      sourceDigest,
      installed: '1-aaaaaaaaaaaa',
      state: 'Current',
      available: '1-aaaaaaaaaaaa',
    }),
  )
  writeFileSync(
    unitPath,
    '[Unit]\nDescription=Legacy\n[Service]\nType=oneshot\nExecStart=/usr/bin/python3 %h/.local/lib/aico/collab/updater.py update\n',
  )

  const reloads: { command: string; argv: readonly string[] }[] = []
  const reloadDaemon = (command: string, argv: readonly string[]) => {
    reloads.push({ command, argv })
  }
  const manual = setAicoReleaseMode(
    { mode: 'manual' },
    { home, hostName: 'collab-nate-mbp', reloadDaemon },
  )
  expect(manual.mode).toBe('manual')
  expect(readFileSync(unitPath, 'utf8')).toContain('updater.py timer')
  expect(reloads).toEqual([
    { command: 'systemctl', argv: ['--user', '--no-ask-password', 'daemon-reload'] },
  ])

  // Switching mode again when already migrated does not trigger a redundant daemon-reload.
  setAicoReleaseMode({ mode: 'auto' }, { home, hostName: 'collab-nate-mbp', reloadDaemon })
  expect(reloads).toHaveLength(1)
})
