import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { StatusAsset } from '@aico/shared/status-assets'
import type { ShownRow } from '@aico/status'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { isProjectRecoveryCheck, projectRecovery } from './status-recovery'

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
    expect(asset(result, 'disk').retention).toMatch(/^14 retained points/)
    expect(asset(result, 'drive').retention).toMatch(/^8 retained points/)
    expect(JSON.stringify(result)).not.toContain(hidden)
  })

  it('tracks a failed audit separately from the older healthy retention preview', async () => {
    await writeFile(
      join(root, 'coverage.json'),
      JSON.stringify({
        state: 'ok',
        captured: at,
        gaps: [],
        metrics: { nativeRetained: 9, driveRetained: 3, privateInputs: hidden },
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
          meaning: `Exited 1: SeeYouSunday coverage attention uncovered-d1-database ${hidden}`,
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
        ]),
      },
    })
    expect(asset(result, 'disk').retention).toMatch(/^9 retained points/)
    expect(asset(result, 'drive')).toMatchObject({
      state: 'off',
      retention: expect.stringMatching(/^3 retained points/),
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
