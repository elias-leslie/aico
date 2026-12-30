import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ShownRow } from '@aico/status'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { reviewRecovery as readReview } from './review-recovery'
import { projectRecovery } from './status-recovery'

const run = vi.hoisted(() => vi.fn<(args: string[]) => [number, string]>())
vi.mock('node:child_process', () => ({
  execFile(
    name: string,
    args: string[],
    _options: unknown,
    cb: (err: { code: number } | null, stdout: string) => void,
  ) {
    if (name !== 'aico') throw new Error('Unexpected program')
    const [code, output] = run(args)
    cb(code ? { code } : null, output)
  },
}))

const project = 'seeyousunday'
const database = 'seeyousunday-review-directory'
const kind = 'seeyousunday-review-d1'
const sharedKind = 'seeyousunday-d1'
const master = 'seeyousunday-review-master'
const inventory = 'cloudflare-inventory-20260102T030400.000000Z.json'
const uuid = (n: number) => `aaaaaaaa-0000-0000-0000-00000000000${n}`
const pins = { id: uuid(3), schemaSha256: '1'.repeat(64), seedSha256: '2'.repeat(64) }
const original = {
  workers: [database],
  databases: [database, 'seeyousunday-review-search-20261216-points'].map((name, i) => ({
    name,
    uuid: uuid(i + 1),
  })),
}
const enrolled = {
  ...original,
  databases: [...original.databases, { name: master, uuid: pins.id }],
  reviewMaster: pins,
}
const switched = { ...enrolled, reviewActive: 'master' }
const proof = {
  version: 3,
  target: 'review',
  databaseId: pins.id,
  seedSha256: pins.seedSha256,
  revision: 0,
  recipientSet: '3'.repeat(64),
  tables: { confidential: 1 },
}
const productionKind = 'seeyousunday-production-d1'
const productionDb = 'seeyousunday-production-directory'
const request = ['routines', 'request', kind]
const capture = '2026-01-02T03:04:05.123456+00:00'
const archive = `${database}-20260102T030405.123456Z.sqlite`
const started = Date.parse('2026-01-02T03:04:00Z')
const messages: Record<string, string> = {
  [sharedKind]: 'Shared backup completed',
  [kind]: 'Encrypted and verified 2 tables. Match with confidential.',
  [productionKind]: 'Encrypted and verified production copy. Private message.',
  'seeyousunday-coverage': 'SeeYouSunday coverage ok',
  'seeyousunday-backup-receipts': 'confidential',
  'seeyousunday-disk-checkpoint': 'confidential',
  'seeyousunday-drive-proof': 'confidential',
  'seeyousunday-national-restore':
    'Rebuilt pinned search SQL byte-for-byte offline, 12345 listings and 123 counties.',
  'seeyousunday-git-recovery': 'Verified signed guest installer 20.',
  'seeyousunday-sites':
    'Verified 4 branch archives and release ZIP, 13 DNS records, 3 Access apps, 5 Workers, 2 routes, 0 R2 buckets and 3 Vercel projects. Cloudflare settings captured 2026-01-01T12:10:10.100000+00:00.',
}
let root: string
let folder: string
let db: Record<string, unknown>
let productionState: Record<string, unknown>
let reply: [number, string]
function overrides(id: string) {
  return id === kind ? db : id === productionKind ? productionState : {}
}
function rows(): ShownRow[] {
  return Object.entries(messages).map(([id, meaning]) => {
    const patched = overrides(id)
    const state = patched.lastState === 'failed' ? 'failed' : 'ok'
    const at = new Date(Number(patched.lastRun ?? started)).toISOString()
    return {
      id: 'jobs/' + id,
      project,
      kind: 'job',
      machine: 'confidential',
      what: 'private',
      last_run: at,
      updated_at: at,
      meaning,
      state,
      shown: state,
      shown_since: null,
      actions: [],
    }
  })
}
function reviewRecovery(projectId: string, request: boolean, check: () => Promise<void>) {
  return readReview(projectId, request, check, rows())
}
const recheck = vi.fn(async () => {})
const calls = () => run.mock.calls.filter(([args]) => args[0] === 'routines')

async function pair(edit: Record<string, unknown> = {}, name = database) {
  const stem = archive.replace(database, name)
  await writeFile(join(folder, `${stem}.age`), 'encrypted fixture')
  await writeFile(
    join(folder, `${stem}.receipt.json`),
    JSON.stringify({
      version: 1,
      database: name,
      captured: capture,
      edition: name === productionDb ? 'seeyousunday-production-search' : 'confidential',
      schemaSha256: '1'.repeat(64),
      sha256: createHash('sha256').update('encrypted fixture').digest('hex'),
      tables: { confidential: 2, internal: 3 },
      ...edit,
    }),
  )
}

describe('Review recovery for a delegated guest', () => {
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'review-recovery-'))
    folder = join(root, 'directory')
    await mkdir(folder)
    await writeFile(join(folder, inventory), JSON.stringify(original))
    vi.stubEnv('AICO_STATUS_SEEYOUSUNDAY_RECOVERY_ROOT', root)
    await mkdir(join(root, 'delivery'))
    const journal = '20260102T030405123456Z.zip.age'
    await writeFile(join(root, 'delivery', journal), 'journal ciphertext')
    await writeFile(
      join(root, 'delivery', 'current.json'),
      JSON.stringify({
        archive: journal,
        sha256: createHash('sha256').update('journal ciphertext').digest('hex'),
        captured: capture,
        runs: 6,
        national: 0,
        unverified: 0,
        builds: 2,
        recipients: 'confidential',
      }),
    )
    await mkdir(join(root, 'sites'))
    const settings = JSON.stringify({ cloudflareCaptured: capture, private: 'confidential' })
    await writeFile(join(root, 'sites', 'hosting.json'), settings)
    await writeFile(
      join(root, 'sites', 'manifest.json'),
      JSON.stringify({
        captured: capture,
        files: { 'hosting.json': createHash('sha256').update(settings).digest('hex') },
      }),
    )
    db = {}
    productionState = {}
    reply = [0, 'queued\n']
    run.mockImplementation((args) => {
      if (args[0] === 'routines') return reply
      if (args.join(' ') !== 'jobs list seeyousunday- --json') throw new Error('Unexpected query')
      const jobs = Object.keys(messages).map((key) => ({
        kind: key,
        state: {
          kind: key,
          paused: false,
          runNow: false,
          leaseId: null,
          leaseExpires: null,
          nextRun: Date.now() + 60_000,
          lastState: 'ok',
          lastRun: started,
          lastMeaning: messages[key],
          lastMachine: 'confidential',
          ...overrides(key),
        },
      }))
      return [0, JSON.stringify([{ kind: kind + '-other', state: null }, ...jobs])]
    })
  })

  afterEach(async () => {
    vi.unstubAllEnvs()
    vi.clearAllMocks()
    await rm(root, { recursive: true })
  })

  const readProduction = (request = false) =>
    readReview(project, request, recheck, rows(), [], 'production')

  it('selects the active Review receipt and routine together, keeping the original for rollback', async () => {
    await pair()
    await pair(proof, master)
    const catalog = join(folder, inventory)
    await writeFile(catalog, JSON.stringify(enrolled))
    await writeFile(join(folder, 'pending-development.json'), JSON.stringify(switched))
    expect((await reviewRecovery(project, false, recheck))?.db).toMatchObject({
      state: 'ok',
      tables: 2,
    })
    await writeFile(catalog, JSON.stringify(switched))
    db = { lastState: 'failed', paused: true }
    const result = await reviewRecovery(project, false, recheck)
    expect(result?.db).toMatchObject({ state: 'ok', receipt: 'verified', tables: 1 })
    const assets = await projectRecovery(project, rows(), 'project')
    expect(assets.find((a) => a.id === project + '/review-d1')).toMatchObject({
      state: 'ok',
      lastCapture: new Date(capture).toISOString(),
    })
    expect(assets.find((a) => a.id === project + '/check/review-d1')?.state).toBe('failed')
    expect(JSON.stringify([result, assets])).not.toMatch(
      /confidential|internal|\.sqlite|sha256|recipientSet|aaaaaaaa-/i,
    )
    expect((await reviewRecovery(project, true, recheck))?.request).toBe('queued')
    expect(calls()).toEqual([[['routines', 'request', sharedKind]]])
    await writeFile(catalog, JSON.stringify({ ...enrolled, reviewActive: 'pair' }))
    db = {}
    expect(await reviewRecovery(project, true, recheck)).toMatchObject({
      request: 'queued',
      db: { tables: 2 },
    })
    expect(calls().at(-1)).toEqual([request])
  })

  it('never queues a stale Review selection if the inventory changes during authorization', async () => {
    await pair()
    await writeFile(join(folder, inventory), JSON.stringify(switched))
    recheck.mockImplementationOnce(async () => {
      await writeFile(join(folder, inventory), JSON.stringify(enrolled))
    })
    expect(await reviewRecovery(project, true, recheck)).toBeUndefined()
    expect(calls()).toEqual([])
  })

  it('ties the audit to the selected database and checks the shared job separately', async () => {
    await writeFile(join(folder, inventory), JSON.stringify(switched))
    await pair({}, 'seeyousunday-elias-directory')
    const status = async (active: number) => {
      await writeFile(
        join(root, 'coverage.json'),
        JSON.stringify({
          state: 'ok',
          gaps: [],
          captured: capture,
          metrics: {
            productionTables: 1,
            productionBytes: 1,
            'review-masterTables': 1,
            'review-masterBytes': 1,
            reviewMasterActive: active,
          },
        }),
      )
      const assets = await projectRecovery(project, rows(), 'project')
      return (id: string) => assets.find((a) => a.id === project + '/' + id)?.state
    }
    const before = await status(0)
    expect(before('check/d1')).toBe('unknown')
    expect(before('coverage')).toBe('unknown')
    await pair(proof, master)
    const after = await status(1)
    expect(after('check/d1')).toBe('ok')
    expect(after('coverage')).toBe('ok')
    await writeFile(join(folder, inventory), JSON.stringify({ ...enrolled, reviewActive: 'pair' }))
    expect((await status(1))('coverage')).toBe('unknown')
    expect((await status(0))('coverage')).toBe('ok')
  })

  it('does not substitute a good original receipt for a missing, stale or mismatched master', async () => {
    await pair()
    await writeFile(join(folder, inventory), JSON.stringify(switched))
    const missing = { state: 'unknown', receipt: 'unavailable' }
    expect((await reviewRecovery(project, false, recheck))?.db).toMatchObject(missing)
    for (const edit of [
      { target: 'hunt' },
      { databaseId: uuid(1) },
      { seedSha256: '4'.repeat(64) },
      { schemaSha256: '5'.repeat(64) },
      { revision: -1 },
      { recipientSet: null },
    ]) {
      await pair({ ...proof, ...edit }, master)
      expect((await reviewRecovery(project, false, recheck))?.db).toMatchObject(missing)
    }
    await pair(proof, master)
    const late = rows().map((r) =>
      r.id === 'jobs/' + sharedKind
        ? { ...r, last_run: new Date(started + 60000).toISOString() }
        : r,
    )
    expect((await readReview(project, false, recheck, late))?.db).toMatchObject({
      state: 'unknown',
      receipt: 'verified',
      tables: 1,
    })
    await writeFile(join(folder, archive.replace(database, master) + '.age'), 'damaged')
    expect(
      (await projectRecovery(project, rows(), 'owner')).find(
        (a) => a.id === project + '/review-d1',
      ),
    ).toMatchObject({ state: 'unknown', lastCapture: undefined })
    expect(calls()).toEqual([])
  })

  it('withholds Review evidence and requests if the newest inventory cannot select a database', async () => {
    await pair()
    await pair(proof, master)
    const newest = join(folder, inventory.replace('030400', '030401'))
    for (const invalid of [
      { ...switched, reviewActive: 'other' },
      { ...switched, reviewActive: null },
      { ...original, reviewActive: 'pair' },
      { ...original, reviewActive: 'master' },
      { ...switched, reviewMaster: { ...pins, id: uuid(1) } },
      { ...switched, reviewMaster: { ...pins, seedSha256: 'bad' } },
      { ...switched, databases: original.databases },
      null,
    ]) {
      await writeFile(newest, invalid ? JSON.stringify(invalid) : '{')
      expect(await reviewRecovery(project, true, recheck)).toMatchObject({
        request: 'unavailable',
        db: { state: 'unknown', receipt: 'unavailable' },
      })
      expect(
        (await projectRecovery(project, rows(), 'project')).find(
          (a) => a.id === project + '/review-d1',
        )?.state,
      ).toBe('unknown')
    }
    expect(calls()).toEqual([])
    expect(recheck).not.toHaveBeenCalled()
    await rm(newest)
    await rm(join(folder, inventory))
    expect((await reviewRecovery(project, true, recheck))?.request).toBe('unavailable')
    expect(calls()).toEqual([])
  })

  it('shares only production receipt aggregates and verified project retention with agents', async () => {
    await pair()
    await pair({ tables: { internal: 3 } }, productionDb)
    await writeFile(
      join(root, 'coverage.json'),
      JSON.stringify({
        state: 'ok',
        gaps: [],
        captured: capture,
        metrics: {
          nativeRetained: 15,
          driveRetained: 11,
          productionTables: 1,
          productionBytes: 999,
          private: 'confidential',
        },
      }),
    )
    const verifiedAt = new Date(capture).toISOString()
    const result = await readProduction()
    expect(result).toMatchObject({
      db: { state: 'ok', receipt: 'verified', capturedAt: verifiedAt, tables: 1 },
      coverage: { state: 'ok', includesProduction: true, verifiedAt },
      retention: { nativeRetained: 15, driveRetained: 11, verifiedAt },
      disk: { state: 'ok' },
      drive: { state: 'ok' },
    })
    expect(result?.git).toMatchObject({ state: 'ok', changes: 6 })
    const review = await reviewRecovery(project, false, recheck)
    expect(review?.db).toMatchObject({ tables: 2 })
    expect(review).not.toHaveProperty('coverage')
    const assets = await projectRecovery(project, rows(), 'project')
    expect(assets.find((a) => a.id === project + '/production-d1')).toMatchObject({
      state: 'ok',
      lastCapture: verifiedAt,
    })
    expect(JSON.stringify([result, assets])).not.toMatch(
      /confidential|internal|\.sqlite|sha256|productionBytes|lastMeaning|Private message/i,
    )
    expect(calls()).toEqual([])
  })

  it('keeps a staged production master distinct from the pair and the active Review master', async () => {
    const staged = project + '-production-master'
    const selected = {
      ...switched,
      workers: [...switched.workers, productionDb],
      databases: [
        ...switched.databases,
        { name: productionDb, uuid: uuid(4) },
        { name: project + '-production-search', uuid: uuid(5) },
        { name: staged, uuid: uuid(6) },
      ],
      productionMaster: { ...pins, id: uuid(6) },
    }
    await writeFile(join(folder, inventory), JSON.stringify(selected))
    await pair(proof, master)
    await pair({ ...proof, target: 'production', databaseId: uuid(6) }, staged)
    expect(await readProduction()).toMatchObject({
      db: { receipt: 'unavailable' },
      inventory: 'directory-and-search',
      stagedMaster: { state: 'ok', receipt: 'verified', tables: 1 },
      review: { inventory: 'master', receipt: 'verified' },
      coverage: { includesProductionMaster: false },
    })
    await pair({ ...proof, target: 'review', databaseId: uuid(6) }, staged)
    expect((await readProduction())?.stagedMaster).toMatchObject({ receipt: 'unavailable' })
    await writeFile(
      join(folder, inventory),
      JSON.stringify({ ...selected, productionActive: 'master' }),
    )
    expect(await readProduction()).toMatchObject({
      inventory: 'unknown',
      stagedMaster: { receipt: 'unavailable' },
    })
    expect(calls()).toEqual([])
  })

  it('keeps the automatic B2 failure visible after a manual success and shares no provider details', async () => {
    const checkedAt = new Date().toISOString()
    expect((await readProduction())?.hosted).toEqual({ state: 'unknown' })
    const receipt = {
      version: 1,
      checkedAt,
      lastVerifiedUtc: checkedAt,
      lastAutomaticUtc: new Date(started).toISOString(),
      runId: 123,
      trigger: 'workflow_dispatch',
      timerHealthy: false,
      readbackVerified: true,
      editionVerified: true,
      error: 'confidential',
      internal: 'confidential',
    }
    const write = (changes: object) =>
      writeFile(join(root, 'hosted.json'), JSON.stringify({ ...receipt, ...changes }))
    await write({})
    const result = await readProduction()
    expect(result?.hosted).toMatchObject({
      state: 'warn',
      checkedAt,
      lastAutomaticUtc: receipt.lastAutomaticUtc,
      timerHealthy: false,
      trigger: 'workflow_dispatch',
      lastVerifiedUtc: checkedAt,
      runId: 123,
      readbackVerified: true,
    })
    const assets = await projectRecovery(project, rows(), 'project')
    const evidence = assets.find((a) => a.id === project + '/production-d1')?.recovery?.evidence
    expect(evidence).toContainEqual(
      expect.objectContaining({ label: 'Automatic B2 backup needs attention', state: 'warn' }),
    )
    expect(evidence).toContainEqual(
      expect.objectContaining({ label: 'Manual B2 readback and search edition', state: 'ok' }),
    )
    expect(JSON.stringify([result, assets])).not.toMatch(/confidential|internal/)
    for (const trigger of ['schedule', 'cloudflare']) {
      await write({ trigger, lastAutomaticUtc: checkedAt, timerHealthy: true, error: null })
      expect((await readProduction())?.hosted).toMatchObject({
        state: 'ok',
        trigger,
        timerHealthy: true,
      })
    }
    const checks = rows()
    const job = checks.find((r) => r.id === 'jobs/seeyousunday-backup-receipts')!
    job.shown = 'failed'
    job.state = 'failed'
    expect(await readReview(project, false, recheck, checks, [], 'production')).toMatchObject({
      hosted: { state: 'ok' },
      receiptChecks: { state: 'failed' },
    })
    await write({ checkedAt: new Date(started).toISOString() })
    expect((await readProduction())?.hosted).toEqual({
      state: 'late',
      checkedAt: new Date(started).toISOString(),
    })
    for (const changes of [
      { version: 2 },
      { timerHealthy: null },
      { trigger: 'confidential' },
      { checkedAt: '2099-01-01T00:00:00Z' },
      { runId: 'confidential' },
      { trigger: 'schedule' },
      { lastAutomaticUtc: null, timerHealthy: true, error: null },
    ]) {
      await write(changes)
      expect((await readProduction())?.hosted).toMatchObject({ state: 'unknown' })
    }
    await write({ lastVerifiedUtc: null, lastAutomaticUtc: null, runId: null, trigger: null })
    expect((await readProduction())?.hosted).toMatchObject({ state: 'warn', timerHealthy: false })
    expect(calls()).toEqual([])
  })

  it('never treats earlier or malformed coverage as a verified production audit', async () => {
    await pair()
    await writeFile(
      join(root, 'coverage.json'),
      JSON.stringify({
        state: 'ok',
        captured: capture,
        gaps: [],
        metrics: { nativeRetained: 15, driveRetained: 11 },
      }),
    )
    expect(await readProduction()).toMatchObject({
      db: { state: 'unknown', receipt: 'unavailable' },
      coverage: { state: 'unknown', includesProduction: false },
      retention: { nativeRetained: 15, driveRetained: 11 },
    })
    await pair({ edition: 'wrong search edition' }, productionDb)
    await writeFile(join(root, 'coverage.json'), '{confidential')
    const result = await readProduction()
    expect(result).not.toHaveProperty('retention')
    expect(result?.db).toMatchObject({ state: 'unknown', receipt: 'unavailable' })
    expect((await reviewRecovery(project, false, recheck))?.db).toMatchObject({ state: 'ok' })
  })

  it('keeps the earlier verified production copy visible after a failed scheduled read', async () => {
    productionState = { lastState: 'failed', lastRun: started + 30_000 }
    await pair({}, productionDb)
    expect((await readProduction())?.db).toMatchObject({
      state: 'failed',
      lastResult: 'failed',
      receipt: 'verified',
      capturedAt: new Date(capture).toISOString(),
    })
  })

  it('only requests the selected production backup after rechecking membership', async () => {
    db.paused = true
    expect((await readProduction(true))?.request).toBe('queued')
    expect(calls()).toEqual([[['routines', 'request', productionKind]]])
    expect(recheck).toHaveBeenCalledTimes(1)
    productionState.paused = true
    expect((await readProduction(true))?.request).toBe('inactive')
    productionState.paused = false
    recheck.mockRejectedValueOnce(new Error('confidential'))
    expect(await readProduction(true)).toBeUndefined()
    expect(
      await readReview(project, true, recheck, rows(), [], 'other' as 'review'),
    ).toBeUndefined()
    expect(calls()).toHaveLength(1)
  })

  it('reports verified capture evidence separately from run time and pending work', async () => {
    await pair()
    db.runNow = true
    const result = await reviewRecovery(project, false, recheck)
    expect(result).toMatchObject({
      db: {
        state: 'queued',
        lastRunAt: new Date(started).toISOString(),
        capturedAt: '2026-01-02T03:04:05.123Z',
        receipt: 'verified',
        tables: 2,
      },
      national: { state: 'ok', listings: 12345, counties: 123 },
      git: { state: 'ok', changes: 6, nationalChanges: 0, unverified: 0 },
      settings: { state: 'ok', capturedAt: new Date(capture).toISOString() },
    })
    expect(JSON.stringify(result)).not.toMatch(
      /confidential|internal|\.sqlite|sha256|assets|lastMeaning/i,
    )
    expect(result).not.toHaveProperty('request')
    expect(result?.national).not.toHaveProperty('capturedAt')
    expect(calls()).toEqual([])
  })

  it('uses the same verified DB, delivery journal and settings times in Status and guest reads', async () => {
    await pair()
    const result = await reviewRecovery(project, false, recheck)
    expect(run).toHaveBeenCalledTimes(1)
    const assets = await projectRecovery(project, rows(), 'project')
    const capturedAt = new Date(capture).toISOString()
    for (const id of ['review-d1', 'source', 'sites']) {
      expect(assets.find((a) => a.id === project + '/' + id)).toMatchObject({
        state: 'ok',
        lastCapture: capturedAt,
      })
    }
    expect(result).toMatchObject({
      db: { capturedAt, tables: 2 },
      git: { capturedAt, builds: 2, changes: 6 },
      settings: { capturedAt },
    })
    expect(JSON.stringify(assets)).not.toContain('confidential')
    expect(run).toHaveBeenCalledTimes(1)
  })

  it('does not call a good job result a verified copy after the file changes', async () => {
    await pair()
    await writeFile(join(folder, archive + '.age'), 'bad')
    const assets = await projectRecovery(project, rows(), 'owner')
    expect(assets.find((a) => a.id === project + '/review-d1')).toMatchObject({ state: 'unknown' })
    expect((await reviewRecovery(project, false, recheck))?.db).toMatchObject({
      receipt: 'unavailable',
      state: 'unknown',
    })
  })

  it('rejects altered journal and hosting evidence without hiding the independent DB copy', async () => {
    await pair()
    await writeFile(
      join(root, 'sites', 'hosting.json'),
      JSON.stringify({ cloudflareCaptured: capture }),
    )
    await writeFile(join(root, 'delivery', '20260102T030405123456Z.zip.age'), 'corrupt')
    const result = await reviewRecovery(project, false, recheck)
    expect(result?.settings).toMatchObject({ state: 'unknown' })
    expect(result?.settings).not.toHaveProperty('capturedAt')
    expect(result?.git).toMatchObject({ state: 'unknown' })
    expect(result?.git).not.toHaveProperty('changes')
    expect(result?.db).toMatchObject({ state: 'ok', receipt: 'verified' })
  })

  it('keeps prior capture evidence distinct from an unproved later success and from a late job', async () => {
    await pair()
    db.lastRun = started + 60_000
    const result = await reviewRecovery(project, false, recheck)
    expect(result?.db).toMatchObject({
      state: 'unknown',
      receipt: 'verified',
      capturedAt: new Date(capture).toISOString(),
    })
    const late = rows().map((row) => ({ ...row, shown: 'late' as const }))
    expect((await readReview(project, false, recheck, late))?.db).toMatchObject({ state: 'late' })
  })

  it('retains the prior copy after a failed run without returning provider diagnostics', async () => {
    await pair()
    db = { lastState: 'failed', lastMeaning: '/path/to/confidential', lastRun: started + 10_000 }
    const result = await reviewRecovery(project, false, recheck)
    expect(result?.db).toMatchObject({ state: 'failed', tables: 2 })
    expect(JSON.stringify(result)).not.toContain('confidential')
  })

  it.each([
    { sha256: '2'.repeat(64) },
    { captured: '2026-01-02T03:04:05.123457+00:00' },
    { database: 'another' },
    { tables: { name: -1 } },
  ])('withholds a mismatched or invalid receipt %j', async (edit) => {
    await pair(edit)
    const result = await reviewRecovery(project, false, recheck)
    expect(result?.db).toMatchObject({ receipt: 'unavailable' })
    expect(result?.db).not.toHaveProperty('capturedAt')
    expect(result?.db).not.toHaveProperty('tables')
  })

  it('does not follow a link to an unrelated archive', async () => {
    await pair()
    await rm(join(folder, `${archive}.age`))
    await writeFile(join(root, 'other'), 'encrypted fixture')
    await symlink(join(root, 'other'), join(folder, `${archive}.age`))
    expect((await reviewRecovery(project, false, recheck))?.db).not.toHaveProperty('capturedAt')
  })

  it.each([
    [{ paused: true }, 'inactive'],
    [{ runNow: true }, 'already-due'],
    [{ nextRun: started }, 'already-due'],
    [{ leaseId: 'lease', leaseExpires: Date.now() + 60_000 }, 'running'],
    [{ paused: null }, 'unavailable'],
    [{ kind: 'other' }, 'unavailable'],
  ] as const)('never forces a request for %j', async (patch, state) => {
    db = patch
    expect((await reviewRecovery(project, true, recheck))?.request).toBe(state)
    expect(calls()).toEqual([])
  })

  it.each([
    [0, 'queued', 'queued'],
    [0, 'running', 'running'],
    [0, 'already-due', 'already-due'],
    [1, 'inactive', 'inactive'],
    [1, 'queued', 'unavailable'],
    [0, 'confidential', 'unavailable'],
    [1, 'unavailable', 'unavailable'],
  ] as const)(
    'restricts atomic requests and recognizes exit %i with %s',
    async (code, output, state) => {
      reply = [code, output]
      const result = await reviewRecovery(project, true, recheck)
      expect(result?.request).toBe(state)
      expect(calls()).toEqual([[request]])
      expect(recheck).toHaveBeenCalledTimes(1)
      expect(recheck.mock.invocationCallOrder[0]).toBeLessThan(
        run.mock.invocationCallOrder.at(-1) ?? 0,
      )
      expect(JSON.stringify(result)).not.toContain('confidential')
    },
  )

  it('never requests a backup when authority changes and ignores unrelated projects', async () => {
    expect(await reviewRecovery('other', true, recheck)).toBeUndefined()
    expect(run).not.toHaveBeenCalled()
    recheck.mockRejectedValueOnce(new Error('confidential'))
    expect(await reviewRecovery(project, true, recheck)).toBeUndefined()
    expect(calls()).toEqual([])
  })

  it('keeps unavailable or malformed scheduler output out of ordinary receipts', async () => {
    run.mockReturnValue([0, '{confidential'])
    expect(await reviewRecovery(project, true, recheck)).toBeUndefined()
    expect(calls()).toEqual([])
    run.mockImplementation(() => {
      throw new Error('confidential')
    })
    expect(await reviewRecovery(project, false, recheck)).toBeUndefined()
  })
})
