import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, open, readdir } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import type { AssetState } from '@aico/shared/status-assets'
import type { ShownRow } from '@aico/status'
import {
  defaultRecoveryRoot,
  hostedReportMaxAgeMs,
  type RecoveryCheck,
  recoveryChecks,
  recoveryProject,
} from './status-recovery-config'

export type Reading = { state: AssetState; at?: string; passedAt?: string; failedAt?: string }

export const checkIds = Object.keys(recoveryChecks) as RecoveryCheck[]
const rowIds = new Map(checkIds.map((check) => [`jobs/${recoveryProject}-${check}`, check]))

export function isProjectRecoveryCheck(row: ShownRow): boolean {
  return row.project === recoveryProject && row.kind === 'job' && rowIds.has(row.id)
}

export function iso(value: unknown): string | undefined {
  if (
    typeof value !== 'string' ||
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(value)
  )
    return undefined
  const ms = Date.parse(value)
  return Number.isFinite(ms) ? new Date(ms).toISOString() : undefined
}

export function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

const flags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
export async function readRecord(path: string, expected?: string) {
  try {
    const file = await open(path, flags)
    try {
      if (!(await file.stat()).isFile()) return
      const contents = await file.readFile()
      if (
        expected !== undefined &&
        createHash('sha256').update(contents).digest('hex') !== expected
      )
        return
      return object(JSON.parse(contents.toString('utf8')))
    } finally {
      await file.close()
    }
  } catch {
    return undefined
  }
}

const load = createRequire(import.meta.url)
const digest = (value: unknown): value is string =>
  typeof value === 'string' && /^[0-9a-f]{64}$/.test(value)

// Unchanged snapshots are hard-linked between hourly captures. Share one hash
// per database, never a receipt or its freshness decision.
type Snapshot = 'master' | 'migration' | 'review-master' | 'production-master'
const hashes = new Map<Snapshot, { key: string; value: Promise<string> }>()
async function matches(path: string, sha256: unknown, snapshot?: Snapshot) {
  if (!digest(sha256)) return false
  const file = await open(path, flags)
  try {
    const stat = await file.stat({ bigint: true })
    if (!stat.isFile() || !stat.size) return false
    const identity = (s: typeof stat) => [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join(':')
    const key = identity(stat)
    const hash = async () => {
      const sum = createHash('sha256')
      for await (const block of file.createReadStream({ autoClose: false })) sum.update(block)
      return sum.digest('hex')
    }
    const cached = snapshot && hashes.get(snapshot)
    const result = cached?.key === key ? cached.value : hash()
    if (snapshot) hashes.set(snapshot, { key, value: result })
    return (await result) === sha256 && identity(await file.stat({ bigint: true })) === key
  } catch (error) {
    if (snapshot) hashes.delete(snapshot)
    throw error
  } finally {
    await file.close()
  }
}

function count(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined
}

function readCheck(row: ShownRow | undefined, running: Set<string>): Reading {
  if (!row) return { state: 'pending' }
  const at = iso(row.last_run)
  // These routines sometimes exit successfully without taking or testing a copy.
  const skipped =
    row.meaning ===
      'Recovery disk is offline. Existing copies retained, no new verification claimed.' ||
    row.meaning === 'SeeYouSunday coverage offline'
  const retrying = row.shown === 'failed' && row.meaning.startsWith('Retrying. Last run failed: ')
  const waiting =
    (row.shown === 'unknown' && row.unknown_why === 'back') || (row.shown === 'ok' && !at)
  let state: AssetState = row.shown
  if (running.has(row.id) || retrying) state = 'running'
  else if (row.shown === 'off' || (row.shown === 'ok' && skipped)) state = 'off'
  else if (waiting) state = 'pending'
  return {
    state,
    at,
    passedAt: row.state === 'ok' && !skipped ? at : undefined,
    failedAt: row.state === 'failed' ? at : undefined,
  }
}

// Match the archive installed last by directory.py. Its receipt is produced after decrypting,
// rebuilding and checking the snapshot. Check ciphertext integrity without opening the database.
async function capture(
  root: string,
  database: string,
  identifies: (proof: Record<string, unknown>) => boolean,
  snapshot?: Snapshot,
) {
  try {
    const folder = join(root, 'directory')
    if (!(await lstat(folder)).isDirectory()) return
    const archive = (await readdir(folder))
      .filter(
        (name) =>
          name.startsWith(`${database}-`) &&
          /^\d{8}T\d{6}\.\d{6}Z\.sqlite\.age$/.test(name.slice(database.length + 1)),
      )
      .sort()
      .at(-1)
    if (!archive) return
    const proof = await readRecord(join(folder, archive.replace(/\.age$/, '.receipt.json')))
    if (
      !proof ||
      typeof proof.captured !== 'string' ||
      !proof.tables ||
      typeof proof.tables !== 'object' ||
      Array.isArray(proof.tables)
    )
      return
    const stamp = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{6}))?\+00:00$/.exec(
      proof.captured,
    )
    if (!stamp) return
    const capturedAt = captureTime(proof.captured)
    const tables = Object.values(proof.tables)
    if (
      proof.database !== database ||
      !identifies(proof) ||
      !capturedAt ||
      capturedAt.slice(0, 19) !== stamp[1] ||
      archive !==
        `${database}-${stamp[1].replace(/[:-]/g, '')}.${stamp[2] ?? '000000'}Z.sqlite.age` ||
      !digest(proof.schemaSha256) ||
      !tables.length ||
      tables.some((n) => typeof n !== 'number' || !Number.isSafeInteger(n) || n < 0)
    )
      return
    if (await matches(join(folder, archive), proof.sha256, snapshot))
      return { capturedAt, tables: tables.length }
  } catch {
    return undefined
  }
}

function directory(root: string, target: 'elias' | 'review' | 'production') {
  return capture(
    root,
    `${recoveryProject}-${target}-directory`,
    (proof) =>
      proof.version === 1 &&
      (target !== 'production' || proof.edition === `${recoveryProject}-production-search`),
  )
}

const reviewMaster = recoveryProject + '-review-master'
const worker = recoveryProject + '-development-hunt'

// Use the same approved current inventory as the backup readers, never a
// staged grant, an arbitrary filename, or a previous working inventory.
async function currentInventory(root: string) {
  const folder = join(root, 'directory')
  try {
    if (!(await lstat(folder).catch(() => undefined))?.isDirectory()) return
    const names = await readdir(folder)
    const name = names
      .filter((n) => /^cloudflare-inventory-\d{8}T\d{6}\.\d{6}Z\.json$/.test(n))
      .sort()
      .at(-1)
    const catalog = name ? await readRecord(join(folder, name)) : undefined
    const bindings: Map<string, string> = load(
      '../../../native/cloudflare/cloudflare.mjs',
    ).developmentBindings(recoveryProject, catalog)
    // Match development.review_selection. Enrollment alone never switches
    // the active database. An explicit selection requires a valid enrollment.
    const enrolled =
      !!catalog &&
      (Object.hasOwn(catalog, 'reviewMaster') ||
        (Array.isArray(catalog.databases) &&
          catalog.databases.some((d) => object(d)?.name === reviewMaster)))
    let reviewCheck: 'd1' | 'review-d1' | undefined
    if (
      catalog &&
      Array.isArray(catalog.databases) &&
      (bindings.has(reviewMaster) || (!enrolled && !Object.hasOwn(catalog, 'reviewActive')))
    ) {
      if (catalog.reviewActive === 'master') reviewCheck = 'd1'
      else if (catalog.reviewActive === undefined || catalog.reviewActive === 'pair')
        reviewCheck = 'review-d1'
    }
    return { names, catalog, bindings, enrolled, reviewCheck }
  } catch {
    return
  }
}

type Inventory = Awaited<ReturnType<typeof currentInventory>>
function snapshot(root: string, inventory: Inventory, kind: Snapshot) {
  const target =
    kind === 'review-master' ? 'review' : kind === 'production-master' ? 'production' : 'hunt'
  const database = (target === 'hunt' ? worker : recoveryProject) + '-' + kind
  const id = inventory?.bindings.get(database)
  if (!id) return
  const catalog = inventory?.catalog
  const pins = object(
    target === 'hunt'
      ? object(object(catalog?.development)?.hunt)?.[kind]
      : catalog?.[target + 'Master'],
  )
  return capture(
    root,
    database,
    (p) =>
      p.version === 3 &&
      p.target === target &&
      p.databaseId === id &&
      p.schemaSha256 === pins?.schemaSha256 &&
      digest(p.seedSha256) &&
      p.seedSha256 === pins?.seedSha256 &&
      count(p.revision) !== undefined &&
      digest(p.recipientSet),
    kind,
  )
}

async function developmentCopies(root: string, inventory: Inventory) {
  if (!inventory) return
  const { catalog, bindings, names } = inventory
  const target = object(object(catalog?.development)?.hunt)
  if (!target && !names.some((n) => n.startsWith(worker + '-'))) return
  const accounts = worker + '-accounts'
  const national = worker + '-directory'
  try {
    const edition = target?.edition ?? 'personal-preview-directory-v1'
    const projections = object(target?.projections)
    const validEdition =
      edition === 'personal-preview-directory-v1'
        ? target?.projections === undefined
        : digest(edition) &&
          digest(projections?.gazetteerDigest) &&
          digest(projections?.supplementDigest) &&
          !!count(projections?.zipCount)
    const [original, combined, migration] = await Promise.all([
      capture(
        root,
        accounts,
        (p) =>
          p.version === 2 &&
          p.target === 'hunt' &&
          bindings.has(accounts) &&
          p.databaseId === bindings.get(accounts) &&
          p.edition === national &&
          p.editionId === bindings.get(national) &&
          validEdition &&
          p.editionDigest === edition &&
          isDeepStrictEqual(p.projections, projections),
      ),
      snapshot(root, inventory, 'master'),
      snapshot(root, inventory, 'migration'),
    ])
    const hasMigration = target && Object.hasOwn(target, 'migration')
    return { original, combined, migration, hasMigration }
  } catch {
    return {
      original: undefined,
      combined: undefined,
      migration: undefined,
      hasMigration: undefined,
    }
  }
}

function captureTime(raw: unknown) {
  const at = iso(raw)
  return at && Date.parse(at) > 0 && Date.parse(at) <= Date.now() ? at : undefined
}

// The project watcher owns provider access and schedule policy. Its most recent
// verified run may be manual, even when the automatic path is overdue.
async function hostedReceipt(root: string) {
  const report = await readRecord(join(root, 'hosted.json'))
  const checkedAt = captureTime(report?.checkedAt)
  if (!report || report.version !== 1 || !checkedAt) return { state: 'unknown' as const }
  if (Date.now() - Date.parse(checkedAt) > hostedReportMaxAgeMs)
    return { state: 'late' as const, checkedAt }
  const { trigger, timerHealthy, readbackVerified, editionVerified, error } = report
  const lastVerifiedUtc = captureTime(report.lastVerifiedUtc)
  const lastAutomaticUtc = captureTime(report.lastAutomaticUtc)
  const runId = count(report.runId)
  if (timerHealthy === false && report.lastVerifiedUtc === null && report.lastAutomaticUtc === null)
    return { state: 'warn' as const, checkedAt, timerHealthy }
  if (
    (timerHealthy && error !== null && error !== '') ||
    !lastVerifiedUtc ||
    lastVerifiedUtc > checkedAt ||
    !runId ||
    (trigger !== 'schedule' && trigger !== 'cloudflare' && trigger !== 'workflow_dispatch') ||
    typeof timerHealthy !== 'boolean' ||
    typeof readbackVerified !== 'boolean' ||
    typeof editionVerified !== 'boolean' ||
    (report.lastAutomaticUtc !== null && !lastAutomaticUtc) ||
    (lastAutomaticUtc && lastAutomaticUtc > lastVerifiedUtc) ||
    (trigger !== 'workflow_dispatch' && lastAutomaticUtc !== lastVerifiedUtc) ||
    (timerHealthy && !lastAutomaticUtc)
  )
    return { state: 'unknown' as const, checkedAt }
  return {
    state:
      timerHealthy && readbackVerified && editionVerified ? ('ok' as const) : ('warn' as const),
    checkedAt,
    lastVerifiedUtc,
    lastAutomaticUtc,
    trigger,
    runId,
    timerHealthy,
    readbackVerified,
    editionVerified,
  }
}

// A failed audit keeps the previous good receipt. Its retention counts describe
// the shared backup generation, which may predate the first production capture.
function retentionState(input: unknown) {
  const state = object(input)?.state
  return state === 'met' ||
    state === 'pending-capacity' ||
    state === 'shortened' ||
    state === 'proposal-shortened'
    ? state
    : 'unknown'
}
async function coverageReceipt(root: string) {
  const report = await readRecord(join(root, 'coverage.json'))
  const verifiedAt = captureTime(report?.captured)
  if (!verifiedAt || report?.state !== 'ok' || !Array.isArray(report.gaps) || report.gaps.length)
    return
  const metrics = object(report.metrics)
  const retention = object(report.retention)
  const nativeRetained = count(metrics?.nativeRetained)
  const driveRetained = count(metrics?.driveRetained)
  const covered = (key: string) =>
    Boolean(count(metrics?.[key + 'Tables']) && count(metrics?.[key + 'Bytes']))
  return {
    verifiedAt,
    includesProduction: covered('production'),
    includesProductionMaster: covered('production-master'),
    includesHunt: ['development-hunt', 'development-hunt-master'].every(covered),
    includesMigration: covered('development-hunt-migration'),
    includesReviewMaster: covered('review-master'),
    reviewMasterActive: count(metrics?.reviewMasterActive),
    retention:
      nativeRetained && driveRetained
        ? {
            verifiedAt,
            nativeRetained,
            driveRetained,
            nativeState: retentionState(retention?.native),
            driveState: retentionState(retention?.drive),
          }
        : undefined,
  }
}

// The verified delivery journal, not the last line printed by the installer,
// records the managed changes. The routine owns verification of individual builds.
async function journal(root: string) {
  try {
    const dir = join(root, 'delivery')
    if (!(await lstat(dir)).isDirectory()) return
    const record = await readRecord(join(dir, 'current.json'))
    const capturedAt = captureTime(record?.captured)
    const changes = count(record?.runs),
      nationalChanges = count(record?.national),
      unverified = count(record?.unverified)
    if (
      !record ||
      !capturedAt ||
      changes === undefined ||
      nationalChanges === undefined ||
      nationalChanges > changes ||
      unverified === undefined ||
      typeof record.archive !== 'string' ||
      !/^\d{8}T\d{12}Z\.zip\.age$/.test(record.archive) ||
      !(await matches(join(dir, record.archive), record.sha256))
    )
      return
    return { capturedAt, changes, nationalChanges, unverified, builds: count(record.builds) }
  } catch {
    return undefined
  }
}

async function settingsTime(root: string) {
  const dir = join(root, 'sites')
  if (!(await lstat(dir).catch(() => undefined))?.isDirectory()) return
  const manifest = await readRecord(join(dir, 'manifest.json'))
  const stamp = captureTime(manifest?.captured)
  const hash = object(manifest?.files)?.['hosting.json']
  if (!stamp || typeof hash !== 'string') return
  const settings = await readRecord(join(dir, 'hosting.json'), hash)
  const captured = captureTime(settings?.cloudflareCaptured)
  return captured && captured <= stamp ? captured : undefined
}

// The offline rebuild has no independent receipt. Only its own successful
// outcome can supply totals, and only for that pinned edition.
function nationalCounts(row?: ShownRow) {
  if (row?.state !== 'ok') return
  const match =
    /^Rebuilt pinned search SQL byte-for-byte offline, (\d+) listings and (\d+) counties\.$/.exec(
      row.meaning,
    )
  if (match && match.slice(1).every((n) => Number.isSafeInteger(Number(n))))
    return { listings: Number(match[1]), counties: Number(match[2]) }
}

/** Both Status and delegated Review use the same reported outcomes and local proofs.
 * A good job exit cannot certify an absent, damaged or older copy. */
export async function recoveryEvidence(
  rows: readonly ShownRow[],
  active: readonly string[] = [],
  includeDevelopment = false,
) {
  const running = new Set(active)
  const jobs = new Map<RecoveryCheck, ShownRow>()
  for (const row of rows) {
    const check = rowIds.get(row.id)
    if (check && isProjectRecoveryCheck(row)) jobs.set(check, row)
  }
  if (!jobs.size) return
  const root = process.env.AICO_STATUS_SEEYOUSUNDAY_RECOVERY_ROOT?.trim() || defaultRecoveryRoot
  const inventory = await currentInventory(root)
  const reviewCheck = inventory?.reviewCheck
  const [
    elias,
    original,
    master,
    production,
    git,
    sites,
    coverage,
    currentDevelopment,
    staged,
    hosted,
  ] = await Promise.all([
    includeDevelopment && jobs.has('d1') ? directory(root, 'elias') : undefined,
    includeDevelopment || reviewCheck === 'review-d1' ? directory(root, 'review') : undefined,
    includeDevelopment || reviewCheck === 'd1'
      ? snapshot(root, inventory, 'review-master')
      : undefined,
    directory(root, 'production'),
    journal(root),
    settingsTime(root),
    coverageReceipt(root),
    includeDevelopment && jobs.has('d1') ? developmentCopies(root, inventory) : undefined,
    includeDevelopment ? snapshot(root, inventory, 'production-master') : undefined,
    includeDevelopment ? hostedReceipt(root) : undefined,
  ])

  // Each card reports its own proof. The shared job can only be green if
  // every enrolled copy belongs to the latest run.
  const previouslyCovered =
    includeDevelopment && jobs.has('d1') && (coverage?.includesHunt || coverage?.includesMigration)
  const development =
    currentDevelopment || previouslyCovered
      ? {
          ...currentDevelopment,
          hasMigration: currentDevelopment?.hasMigration ?? coverage?.includesMigration,
        }
      : undefined
  const shared = development ? [elias, development.original, development.combined] : [elias]
  if (development?.hasMigration) shared.push(development.migration)
  if (inventory?.enrolled) shared.push(master)
  const copies = new Map<string, string | undefined>([
    ['d1', shared.map((copy) => copy?.capturedAt ?? '').sort()[0]],
    ['directory-d1', elias?.capturedAt],
    ['development-hunt', development?.original?.capturedAt],
    ['development-hunt-master', development?.combined?.capturedAt],
    ['development-hunt-migration', development?.migration?.capturedAt],
    ['review-d1', original?.capturedAt],
    ['review-master', master?.capturedAt],
    ['production-d1', production?.capturedAt],
    ['production-master', staged?.capturedAt],
    ['sites', sites],
    ['git-recovery', git?.capturedAt],
  ])
  function reading(check: RecoveryCheck, id: string = check): Reading {
    const report = readCheck(jobs.get(check), running)
    const source = copies.has(id) ? id : check
    const copy = copies.get(source)
    if (copies.has(source) && (!copy || !report.at || copy < report.at))
      return {
        ...report,
        state: report.state === 'ok' ? 'unknown' : report.state,
        passedAt: undefined,
      }
    if (check === 'git-recovery' && report.state === 'ok' && git?.unverified)
      return { ...report, state: 'warn' }
    return report
  }
  return {
    root,
    jobs,
    reading,
    elias,
    db: reviewCheck === 'd1' ? master : reviewCheck === 'review-d1' ? original : undefined,
    reviewCheck,
    reviewCoveragePending:
      (jobs.has('review-d1') && !reviewCheck) ||
      (!!(inventory?.enrolled || coverage?.includesReviewMaster) &&
        (!coverage?.includesReviewMaster ||
          !reviewCheck ||
          coverage.reviewMasterActive !== Number(reviewCheck === 'd1'))),
    async recheckReview() {
      const current = await currentInventory(root)
      if (
        !reviewCheck ||
        current?.reviewCheck !== reviewCheck ||
        (reviewCheck === 'd1' &&
          !isDeepStrictEqual(current.catalog?.reviewMaster, inventory?.catalog?.reviewMaster))
      )
        throw new Error('Review recovery selection changed.')
    },
    reviewReading: (): Reading =>
      reviewCheck
        ? reading(reviewCheck, reviewCheck === 'd1' ? 'review-master' : 'review-d1')
        : { state: 'unknown' },
    production,
    staged,
    // The native reader only admits a staged master alongside the directory/search pair.
    productionPair: inventory?.bindings.has(recoveryProject + '-production-master') ?? false,
    hosted,
    development,
    coverage,
    git,
    sites,
    national: nationalCounts(jobs.get('national-restore')),
  }
}
