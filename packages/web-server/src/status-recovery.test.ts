import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, open, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { StatusAsset } from '@aico/shared/status-assets'
import type { ShownRow } from '@aico/status'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { isProjectRecoveryCheck, projectRecovery } from './status-recovery'
import { recoveryEvidence } from './status-recovery-evidence'

const at = '2026-11-02T12:00:00.000Z'
const failure = '2026-11-02T13:00:00.000Z'
const hidden = 'private-fixture-value'

function job(kind: string, patch: Partial<ShownRow> = {}): ShownRow {
  return {
    id: `jobs/seeyousunday-${kind}`,
    kind: 'job',
    project: 'seeyousunday',
    machine: 'fixture-office',
    what: hidden,
    meaning: hidden,
    run_id: hidden,
    actions: [{ kind: 'log', ref: hidden }],
    state: 'ok',
    shown: 'ok',
    last_run: at,
    updated_at: at,
    shown_since: null,
    ...patch,
  }
}

function asset(rows: StatusAsset[], name: string) {
  const found = rows.find((item) => item.id === `seeyousunday/${name}`)
  if (!found) throw new Error(`Missing recovery asset ${name}`)
  return found
}

describe('SeeYouSunday recovery projection', () => {
  let root: string

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'status-recovery-'))
    vi.stubEnv('AICO_STATUS_SEEYOUSUNDAY_RECOVERY_ROOT', root)
  })

  afterEach(async () => {
    vi.unstubAllEnvs()
    await rm(root, { recursive: true })
  })

  async function workspace(device: string, verified: string, checkouts: string[]) {
    const directory = join(root, 'workspaces', device)
    await mkdir(directory, { recursive: true })
    await writeFile(
      join(directory, 'latest.json'),
      JSON.stringify({
        version: 1,
        device,
        captured: '20261102T115958123456Z',
        verified,
        checkouts: Object.fromEntries(checkouts.map((name) => [name, { overlay: hidden }])),
        files: { [hidden]: 1 },
      }),
    )
  }

  it('does not invent hub backup rows on a VM with only its own workspace routine', async () => {
    expect(await projectRecovery('seeyousunday', [job('workspace')], 'owner')).toEqual([])
  })

  it('uses the approved checks and limits collaborator receipts to authorized workspaces', async () => {
    await workspace('allowed-device', at, [hidden])
    await workspace('other-device', failure, ['other-file', hidden])
    const jobs = [
      job('workspaces'),
      job('private'),
      job('made-up'),
      job('d1', { project: 'other' }),
    ]
    expect(isProjectRecoveryCheck(jobs[0] as ShownRow)).toBe(true)
    expect(isProjectRecoveryCheck(jobs[2] as ShownRow)).toBe(false)
    expect(isProjectRecoveryCheck(jobs[3] as ShownRow)).toBe(false)
    expect(await projectRecovery('other', jobs, 'project')).toEqual([])

    const project = await projectRecovery('seeyousunday', jobs, 'project', [], ['allowed-device'])
    expect(asset(project, 'workspaces')).toMatchObject({
      lastCapture: '2026-11-02T11:59:58.123Z',
      lastRestore: at,
      recovery: {
        evidence: expect.arrayContaining([{ label: '1 restored checkout', state: 'ok', at }]),
      },
    })
    expect(asset(project, 'directory-d1').state).toBe('pending')
    expect(project.filter((item) => item.kind === 'check').map((item) => item.label)).toEqual([
      'Workspace restore check',
    ])
    expect(project.some((item) => item.id === 'seeyousunday/private')).toBe(false)
    const data = JSON.stringify(project)
    for (const privateValue of [
      hidden,
      'fixture-office',
      'allowed-device',
      'other-device',
      'jobs/',
      root,
    ])
      expect(data).not.toContain(privateValue)

    const owner = await projectRecovery('seeyousunday', jobs, 'owner')
    expect(asset(owner, 'workspaces').lastRestore).toBe(failure)
    expect(asset(owner, 'private').state).toBe('ok')
    expect(asset(owner, 'workspaces').recovery?.evidence).toContainEqual({
      label: 'other-device · 2 checkouts verified',
      state: 'ok',
      at: failure,
    })
    expect(JSON.stringify(owner)).not.toContain('other-file')
  })

  it('keeps a verified earlier Drive copy distinct from a current disk checkpoint', async () => {
    const rows = [
      job('drive-proof', { shown: 'late' }),
      job('disk-checkpoint', { last_run: failure }),
      job('backup-receipts'),
      job('national-restore'),
    ]
    const result = await projectRecovery('seeyousunday', rows, 'owner')
    expect(asset(result, 'drive')).toMatchObject({ state: 'late', lastRestore: at })
    expect(asset(result, 'disk')).toMatchObject({ state: 'ok', reportedAt: failure })
    expect(asset(result, 'workspaces').recovery?.steps).toContainEqual({
      label: 'Drive',
      at,
      state: 'late',
      earlier: true,
    })
    expect(asset(result, 'forms')).toMatchObject({
      label: 'Legacy Vercel signup copies',
      recovery: { description: expect.stringContaining('production D1 export') },
    })
    expect(asset(result, 'forms').lastRestore).toBeUndefined()
    expect(asset(result, 'national-search').lastRestore).toBe(at)
    expect(asset(result, 'recovery-access')).toMatchObject({
      state: 'uncovered',
      detail: 'Independent restore unverified',
    })
  })

  it.each([
    ['drive-generation-not-verified', 'Latest Drive generation needs verification'],
    ['drive-generation-evidence-unavailable', 'Latest Drive generation evidence unavailable'],
  ])('keeps the earlier Drive rehearsal when coverage reports %s', async (code, label) => {
    const audit = job('coverage', {
      state: 'failed',
      shown: 'failed',
      last_run: failure,
      meaning: `Exited 1: SeeYouSunday coverage attention ${code} ${hidden}`,
    })
    const result = await projectRecovery('seeyousunday', [job('drive-proof'), audit], 'project')
    const gap = { label, state: 'uncovered', at: failure }
    expect(asset(result, 'coverage').recovery?.evidence).toContainEqual(gap)
    expect(asset(result, 'drive')).toMatchObject({ state: 'warn', detail: label, lastRestore: at })
    expect(asset(result, 'drive').recovery?.evidence).toContainEqual(gap)
    expect(asset(result, 'workspaces').recovery?.steps).toContainEqual({
      label: 'Drive',
      state: 'warn',
      at,
      earlier: true,
    })
    expect(JSON.stringify(result)).not.toContain(hidden)

    const laterProof = '2026-11-02T14:00:00.000Z'
    const later = await projectRecovery(
      'seeyousunday',
      [job('drive-proof', { last_run: laterProof }), audit],
      'project',
    )
    expect(asset(later, 'drive')).toMatchObject({ state: 'ok', lastRestore: laterProof })
    expect(asset(later, 'coverage').recovery?.evidence).toContainEqual(gap)
  })

  it('requires the latest Elias D1 archive to have a matching receipt', async () => {
    const database = 'seeyousunday-elias-directory'
    const folder = join(root, 'directory')
    const stem = `${database}-20261102T120005.123456Z.sqlite`
    const archived = 'encrypted fixture'
    const capture = '2026-11-02T12:00:05.123Z'
    const read = (last_run: string) =>
      projectRecovery('seeyousunday', [job('d1', { last_run })], 'owner')
    await mkdir(folder)
    await writeFile(join(folder, `${stem}.age`), archived)
    expect(asset(await read(at), 'directory-d1').state).toBe('unknown')

    const receipt = {
      version: 1,
      database,
      captured: '2026-11-02T12:00:05.123456+00:00',
      edition: 'seeyousunday-elias-search-20261216-points',
      schemaSha256: '1'.repeat(64),
      sha256: createHash('sha256').update(archived).digest('hex'),
      tables: { [hidden]: 5 },
    }
    const record = join(folder, `${stem}.receipt.json`)
    await writeFile(record, JSON.stringify({ ...receipt, sha256: '0'.repeat(64) }))
    expect(asset(await read(at), 'directory-d1').state).toBe('unknown')

    await writeFile(record, JSON.stringify(receipt))
    const verified = await read(at)
    expect(asset(verified, 'directory-d1')).toMatchObject({ state: 'ok', lastCapture: capture })
    expect(asset(verified, 'directory-d1').recovery?.evidence).toContainEqual({
      label: '1 table in verified encrypted copy',
      state: 'ok',
      at: capture,
    })
    expect(JSON.stringify(verified)).not.toContain(hidden)
    expect(asset(await read(failure), 'directory-d1').state).toBe('unknown')
  })

  async function huntCopies() {
    const folder = join(root, 'directory')
    await mkdir(folder)
    const worker = 'seeyousunday-development-hunt'
    const uuid = (n: number) => `00000000-0000-0000-0000-00000000000${n}`
    const master = { id: uuid(3), schemaSha256: 'a'.repeat(64), seedSha256: 'b'.repeat(64) }
    const pins = { gazetteerDigest: 'c'.repeat(64), supplementDigest: 'd'.repeat(64), zipCount: 2 }
    const hunt = {
      db: uuid(1),
      national: uuid(2),
      edition: 'e'.repeat(64),
      projections: pins,
      master,
    }
    const inventory = {
      workers: [worker],
      databases: ['accounts', 'directory', 'master'].map((suffix, i) => ({
        name: `${worker}-${suffix}`,
        uuid: uuid(i + 1),
      })),
      development: { hunt },
    }
    const catalog = join(folder, 'cloudflare-inventory-20261102T120000.000000Z.json')
    await writeFile(catalog, JSON.stringify(inventory))
    const archive = 'encrypted'
    const shared = {
      target: 'hunt',
      captured: '2026-11-02T12:00:05.123456+00:00',
      tables: { [hidden]: 3 },
      schemaSha256: master.schemaSha256,
      sha256: createHash('sha256').update(archive).digest('hex'),
    }
    const accountProof = {
      ...shared,
      version: 2,
      database: worker + '-accounts',
      databaseId: hunt.db,
      edition: worker + '-directory',
      editionId: hunt.national,
      editionDigest: hunt.edition,
      projections: pins,
    }
    const masterProof = {
      ...shared,
      version: 3,
      database: worker + '-master',
      databaseId: master.id,
      seedSha256: master.seedSha256,
      revision: 0,
      recipientSet: 'f'.repeat(64),
    }
    const stem = (database: string) => join(folder, database + '-20261102T120005.123456Z.sqlite')
    async function save(proof: { database: string }) {
      await writeFile(stem(proof.database) + '.age', archive)
      await writeFile(stem(proof.database) + '.receipt.json', JSON.stringify(proof))
    }
    await save(accountProof)
    await save(masterProof)
    const legacy = { ...shared, database: 'seeyousunday-elias-directory', version: 1 }
    return { folder, catalog, inventory, archive, stem, save, legacy, accountProof, masterProof }
  }

  it('checks each Hunt archive against the current inventory and caches only unchanged master bytes', async () => {
    const { folder, inventory, archive, stem, save, legacy, accountProof, masterProof } =
      await huntCopies()
    const { master, projections: pins } = inventory.development.hunt
    const accountReceipt = stem(accountProof.database) + '.receipt.json'
    const masterReceipt = stem(masterProof.database) + '.receipt.json'
    const masterFile = stem(masterProof.database) + '.age'
    const status = (time = at) =>
      projectRecovery('seeyousunday', [job('d1', { last_run: time })], 'project')
    const sample = await open(masterFile)
    const streams = vi.spyOn(Object.getPrototypeOf(sample), 'createReadStream')
    await sample.close()
    try {
      const result = await status()
      for (const name of ['development-hunt', 'development-hunt-master']) {
        expect(asset(result, name)).toMatchObject({
          state: 'ok',
          lastCapture: '2026-11-02T12:00:05.123Z',
        })
      }
      expect(asset(result, 'directory-d1').state).toBe('unknown')
      for (const value of [
        hidden,
        inventory.workers[0],
        master.id,
        master.seedSha256,
        pins.gazetteerDigest,
      ])
        expect(JSON.stringify(result)).not.toContain(value)
      expect(streams).toHaveBeenCalledTimes(2)
      expect(asset(await status(failure), 'development-hunt-master').state).toBe('unknown')
      expect(streams).toHaveBeenCalledTimes(3)
    } finally {
      streams.mockRestore()
    }
    await save(legacy)
    expect(asset(await status(), 'check/d1').state).toBe('ok')
    await writeFile(accountReceipt, JSON.stringify({ ...accountProof, editionId: master.id }))
    const changed = await status()
    expect(asset(changed, 'check/d1').state).toBe('unknown')
    expect(asset(changed, 'directory-d1').state).toBe('ok')
    expect(asset(changed, 'development-hunt').state).toBe('unknown')
    expect(asset(changed, 'development-hunt-master').state).toBe('ok')
    for (const change of [
      { revision: -1 },
      { seedSha256: '1'.repeat(64) },
      { recipientSet: null },
    ]) {
      await writeFile(masterReceipt, JSON.stringify({ ...masterProof, ...change }))
      expect(asset(await status(), 'development-hunt-master').state).toBe('unknown')
    }
    await writeFile(masterReceipt, JSON.stringify(masterProof))
    await writeFile(masterFile, 'corrupted')
    expect(asset(await status(), 'development-hunt-master').state).toBe('unknown')
    await writeFile(masterFile, archive)
    await writeFile(join(folder, 'cloudflare-inventory-20261102T120001.000000Z.json'), '{}')
    expect(asset(await status(), 'development-hunt-master').state).toBe('unknown')
  })

  it('requires independent migration proof and coverage only after enrollment', async () => {
    const { folder, catalog, inventory, stem, save, legacy, masterProof } = await huntCopies()
    await save(legacy)
    const route = 'development-hunt-migration'
    const database = 'seeyousunday-' + route
    const migration = {
      id: '00000000-0000-0000-0000-000000000004',
      seedSha256: '1'.repeat(64),
      schemaSha256: '2'.repeat(64),
    }
    const next = JSON.stringify({
      ...inventory,
      databases: [...inventory.databases, { name: database, uuid: migration.id }],
      development: { hunt: { ...inventory.development.hunt, migration } },
    })
    const audit = async (extra = {}) =>
      writeFile(
        join(root, 'coverage.json'),
        JSON.stringify({
          state: 'ok',
          captured: at,
          gaps: [],
          metrics: {
            'development-huntTables': 1,
            'development-huntBytes': 1,
            'development-hunt-masterTables': 1,
            'development-hunt-masterBytes': 1,
            ...extra,
          },
        }),
      )
    const status = (coverage = job('coverage')) =>
      projectRecovery('seeyousunday', [job('d1'), coverage], 'project')
    await audit()
    await writeFile(join(folder, 'pending-development.json'), next, { mode: 0o600 })
    const before = await status()
    expect(before.some((item) => item.id.endsWith(route))).toBe(false)
    expect(asset(before, 'check/d1').state).toBe('ok')
    expect(asset(before, 'coverage').state).toBe('ok')

    await writeFile(catalog, next)
    const missing = await status()
    for (const id of [route, 'check/d1', 'coverage'])
      expect(asset(missing, id).state).toBe('unknown')
    for (const id of ['development-hunt', 'development-hunt-master', 'directory-d1'])
      expect(asset(missing, id).state).toBe('ok')
    const proof = {
      ...masterProof,
      database,
      databaseId: migration.id,
      schemaSha256: migration.schemaSha256,
      seedSha256: migration.seedSha256,
    }
    for (const change of [
      { databaseId: masterProof.databaseId },
      { schemaSha256: masterProof.schemaSha256 },
      { seedSha256: masterProof.seedSha256 },
    ]) {
      await save({ ...proof, ...change })
      expect(asset(await status(), route).state).toBe('unknown')
    }
    await save(proof)
    const copied = await status()
    expect(asset(copied, 'check/d1').state).toBe('ok')
    expect(asset(copied, 'coverage').state).toBe('unknown')
    expect(asset(copied, route)).toMatchObject({
      state: 'ok',
      lastCapture: '2026-11-02T12:00:05.123Z',
    })
    for (const value of [migration.id, migration.seedSha256, hidden])
      expect(JSON.stringify(copied)).not.toContain(value)
    await audit({ [route + 'Tables']: 1, [route + 'Bytes']: 12 })
    expect(asset(await status(), 'coverage').state).toBe('ok')
    const stale = await status(
      job('coverage', {
        state: 'failed',
        shown: 'failed',
        meaning: 'SeeYouSunday coverage attention ' + route + '-export-stale',
      }),
    )
    expect(asset(stale, 'coverage').recovery?.evidence).toContainEqual({
      label: 'Hunt’s migration backup is overdue',
      state: 'uncovered',
      at,
    })
    await writeFile(stem(database) + '.age', 'damaged')
    expect(asset(await status(), route).state).toBe('unknown')
    await writeFile(catalog, '{}')
    expect(asset(await status(), route).state).toBe('unknown')
  })

  it('keeps a missing or late report visible after an earlier offline skip', async () => {
    const meaning = 'SeeYouSunday coverage offline'
    for (const shown of ['late', 'unknown'] as const) {
      const result = await projectRecovery(
        'seeyousunday',
        [job('coverage', { meaning, shown })],
        'owner',
      )
      expect(asset(result, 'coverage').state).toBe(shown)
    }
  })

  it('keeps pre-production retention evidence distinct from production coverage', async () => {
    await writeFile(
      join(root, 'coverage.json'),
      JSON.stringify({
        state: 'ok',
        captured: at,
        gaps: [],
        metrics: { nativeRetained: 14, driveRetained: 8 },
      }),
    )
    const result = await projectRecovery(
      'seeyousunday',
      [job('production-d1'), job('coverage')],
      'project',
    )
    expect(asset(result, 'production-d1').state).toBe('unknown')
    expect(asset(result, 'coverage').state).toBe('unknown')
    expect(asset(result, 'coverage').recovery?.evidence).toContainEqual({
      label: 'Production coverage audit pending',
      state: 'pending',
    })
    expect(asset(result, 'disk').retention).toContain('preview would keep 14 restore points')
    expect(asset(result, 'drive').retention).toContain('preview would keep 8 restore points')
    expect(JSON.stringify(result)).not.toContain(hidden)
  })

  it('keeps previously covered Hunt databases visible and filters bad retention states', async () => {
    await writeFile(
      join(root, 'coverage.json'),
      JSON.stringify({
        state: 'ok',
        captured: at,
        gaps: [],
        metrics: {
          nativeRetained: 2,
          driveRetained: 4,
          'development-huntTables': 50,
          'development-huntBytes': 100,
          'development-hunt-masterTables': 76,
          'development-hunt-masterBytes': 200,
        },
        retention: { native: { state: { text: hidden } }, drive: { state: hidden } },
      }),
    )
    const rows = [job('d1'), job('coverage')]
    const status = await projectRecovery('seeyousunday', rows, 'project')
    for (const name of ['development-hunt', 'development-hunt-master', 'check/d1'])
      expect(asset(status, name).state).toBe('unknown')
    const delegated = await recoveryEvidence(rows)
    expect(delegated?.coverage?.retention).toMatchObject({
      nativeState: 'unknown',
      driveState: 'unknown',
    })
    expect(JSON.stringify(delegated?.coverage)).not.toContain(hidden)
  })

  it('tracks a failed audit separately from the older healthy retention preview', async () => {
    await writeFile(
      join(root, 'coverage.json'),
      JSON.stringify({
        state: 'ok',
        captured: at,
        gaps: [],
        metrics: { nativeRetained: 9, driveRetained: 3, privateInputs: hidden },
        retention: {
          native: { state: 'pending-capacity', configured: hidden },
          drive: { state: 'met' },
        },
        fingerprints: { privateInputs: hidden },
      }),
    )
    const result = await projectRecovery(
      'seeyousunday',
      [
        job('coverage', {
          state: 'failed',
          shown: 'failed',
          last_run: failure,
          meaning: `Exited 1: SeeYouSunday coverage attention uncovered-d1-database development-hunt-master-export-stale recovery-recipient-mismatch drive-retention-preview-shortened native-retention-evidence-unavailable ${hidden}`,
        }),
        job('drive-proof', {
          meaning:
            'Recovery disk is offline. Existing copies retained, no new verification claimed.',
        }),
        job('d1'),
      ],
      'project',
      ['jobs/seeyousunday-d1'],
    )
    expect(asset(result, 'coverage')).toMatchObject({
      state: 'failed',
      lastFailure: failure,
      recovery: {
        evidence: expect.arrayContaining([
          { label: 'Last verified retention preview', state: 'ok', at },
          { label: 'An additional database needs coverage', state: 'uncovered', at: failure },
          { label: 'Hunt’s master backup is overdue', state: 'uncovered', at: failure },
          {
            label: 'Backup encryption recipients need verification',
            state: 'uncovered',
            at: failure,
          },
          {
            label: 'The proposed Drive retention is below the project target',
            state: 'uncovered',
            at: failure,
          },
          { label: 'Disk retention settings need verification', state: 'uncovered', at: failure },
        ]),
      },
    })
    expect(asset(result, 'disk').retention).toMatch(
      /2026-11-02 preview would keep 9 restore points.*unconfirmed/,
    )
    expect(asset(result, 'drive')).toMatchObject({
      state: 'off',
      retention: expect.stringMatching(
        /2026-11-02 preview would keep 3 restore points.*unconfirmed/,
      ),
    })
    expect(asset(result, 'drive').lastRestore).toBeUndefined()
    expect(asset(result, 'directory-d1').state).toBe('running')
    expect(JSON.stringify(result)).not.toContain(hidden)
  })

  it('preserves a powered-off workspace’s previous proof and ignores malformed receipts', async () => {
    await workspace('parked-device', at, [hidden])
    await workspace('invalid-device', hidden, [hidden])
    const rows = [
      job('workspaces', { last_run: undefined }),
      job('ignored', { kind: 'machine', machine: 'parked-device', state: 'off', shown: 'off' }),
    ]
    const result = await projectRecovery('seeyousunday', rows, 'owner')
    expect(asset(result, 'workspaces')).toMatchObject({
      state: 'pending',
      lastRestore: at,
      recovery: {
        evidence: expect.arrayContaining([
          { label: '1 previously restored checkout', state: 'ok', at },
        ]),
      },
    })
  })
})
