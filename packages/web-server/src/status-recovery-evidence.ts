import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, open, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import type { AssetState } from '@aico/shared/status-assets'
import type { ShownRow } from '@aico/status'
import {
  defaultRecoveryRoot,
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

async function matches(path: string, sha256: unknown) {
  if (typeof sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(sha256)) return false
  const file = await open(path, flags)
  try {
    const stat = await file.stat()
    if (!stat.isFile() || !stat.size) return false
    const digest = createHash('sha256')
    for await (const block of file.createReadStream({ autoClose: false })) digest.update(block)
    return digest.digest('hex') === sha256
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
async function capture(root: string, target: 'elias' | 'review' | 'production') {
  const database = `${recoveryProject}-${target}-directory`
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
      proof.version !== 1 ||
      proof.database !== database ||
      (target === 'production' && proof.edition !== `${recoveryProject}-production-search`) ||
      !capturedAt ||
      capturedAt.slice(0, 19) !== stamp[1] ||
      archive !==
        `${database}-${stamp[1].replace(/[:-]/g, '')}.${stamp[2] ?? '000000'}Z.sqlite.age` ||
      typeof proof.schemaSha256 !== 'string' ||
      !/^[0-9a-f]{64}$/.test(proof.schemaSha256) ||
      !tables.length ||
      tables.some((n) => typeof n !== 'number' || !Number.isSafeInteger(n) || n < 0)
    )
      return
    if (await matches(join(folder, archive), proof.sha256))
      return { capturedAt, tables: tables.length }
  } catch {
    return undefined
  }
}

function captureTime(raw: unknown) {
  const at = iso(raw)
  return at && Date.parse(at) > 0 && Date.parse(at) <= Date.now() ? at : undefined
}

// A failed audit keeps the previous good receipt. Its retention counts describe
// the shared backup generation, which may predate the first production capture.
async function coverageReceipt(root: string) {
  const report = await readRecord(join(root, 'coverage.json'))
  const verifiedAt = captureTime(report?.captured)
  if (!verifiedAt || report?.state !== 'ok' || !Array.isArray(report.gaps) || report.gaps.length)
    return
  const metrics = object(report.metrics)
  const nativeRetained = count(metrics?.nativeRetained)
  const driveRetained = count(metrics?.driveRetained)
  return {
    verifiedAt,
    includesProduction: Boolean(
      count(metrics?.productionTables) && count(metrics?.productionBytes),
    ),
    retention:
      nativeRetained && driveRetained ? { verifiedAt, nativeRetained, driveRetained } : undefined,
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
export async function recoveryEvidence(rows: readonly ShownRow[], active: readonly string[] = []) {
  const running = new Set(active)
  const jobs = new Map<RecoveryCheck, ShownRow>()
  for (const row of rows) {
    const check = rowIds.get(row.id)
    if (check && isProjectRecoveryCheck(row)) jobs.set(check, row)
  }
  if (!jobs.size) return
  const root = process.env.AICO_STATUS_SEEYOUSUNDAY_RECOVERY_ROOT?.trim() || defaultRecoveryRoot
  const [elias, db, production, git, sites, coverage] = await Promise.all([
    jobs.has('d1') ? capture(root, 'elias') : undefined,
    capture(root, 'review'),
    capture(root, 'production'),
    journal(root),
    settingsTime(root),
    coverageReceipt(root),
  ])

  const copies = new Map<RecoveryCheck, string | undefined>([
    ['d1', elias?.capturedAt],
    ['review-d1', db?.capturedAt],
    ['production-d1', production?.capturedAt],
    ['sites', sites],
    ['git-recovery', git?.capturedAt],
  ])
  function reading(check: RecoveryCheck): Reading {
    const report = readCheck(jobs.get(check), running)
    const copy = copies.get(check)
    if (report.state === 'ok' && copies.has(check) && (!copy || !report.at || copy < report.at))
      return { ...report, state: 'unknown', passedAt: undefined }
    if (check === 'git-recovery' && report.state === 'ok' && git?.unverified)
      return { ...report, state: 'warn' }
    return report
  }
  return {
    root,
    jobs,
    reading,
    elias,
    db,
    production,
    coverage,
    git,
    sites,
    national: nationalCounts(jobs.get('national-restore')),
  }
}
