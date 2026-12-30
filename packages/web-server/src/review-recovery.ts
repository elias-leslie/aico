import { execFile } from 'node:child_process'
import type { ShownRow } from '@aico/status'
import { type RecoveryCheck, recoveryProject } from './status-recovery-config'
import { object, recoveryEvidence } from './status-recovery-evidence'

const limits = [
  'DB is the encrypted copy of the active Review database. A request queues its backup routine, which may also capture other databases. Check the capture time again before relying on a new copy.',
  'NATIONAL is a pinned offline rebuild. Later live changes require separate recovery.',
  'Git checks cover shared source and managed changes. Settings cover DNS, Access rules, routes and Worker metadata.',
  'This does not verify deployed Worker code, live bindings, secrets, mail delivery settings or an independent restore.',
  'For shared coverage, run st -P seeyousunday delivery backup --target production --status. See ops/backups.md before recovery.',
]

const productionLimits = [
  'DB is the encrypted production directory copy. A request covers only that database. Check the capture time again after the job finishes.',
  'NATIONAL is a pinned offline rebuild. Later live changes require separate recovery.',
  'Disk and Drive results cover earlier project captures. Retention counts describe shared restore points at the last verified preview.',
  'Check includesProduction for the directory. A staged master has separate evidence. Verify live bindings, routes, mail and access settings separately.',
  'receiptChecks covers the entire hosted and legacy verification job. Development only lists tracked copies. Confirm coverage for any other database.',
  'Hosted B2 readback and search edition checks cover the latest verified run. workflow_dispatch is manual. Check timerHealthy and lastAutomaticUtc separately. For restore steps and gaps see ops/backups.md.',
]

function command(args: string[]) {
  return new Promise<string | undefined>((resolve) => {
    execFile('aico', args, { encoding: 'utf8' }, (error, stdout) => {
      const text = stdout?.trim()
      if (!error) return resolve(text)
      resolve(error.code === 1 && text === 'inactive' ? 'inactive' : undefined)
    })
  })
}

// Only the scheduler knows what is in flight. Read it once, and keep
// completed outcomes and receipts in the same source as Status.
function schedule(list: unknown, check: RecoveryCheck) {
  if (!Array.isArray(list)) return
  const kind = recoveryProject + '-' + check
  const matches = list.filter((row) => row?.kind === kind)
  const job = object(matches[0]?.state)
  if (
    matches.length !== 1 ||
    job?.kind !== kind ||
    typeof job.paused !== 'boolean' ||
    typeof job.runNow !== 'boolean' ||
    !Number.isSafeInteger(job.nextRun) ||
    !(
      job.leaseId === null ||
      (typeof job.leaseId === 'string' && Number.isSafeInteger(job.leaseExpires))
    )
  )
    return
  if (job.paused) return 'paused'
  if (job.leaseId && Number(job.leaseExpires) > Date.now()) return 'running'
  if (job.runNow || Number(job.nextRun) <= Date.now()) return 'queued'
  return 'idle'
}

async function requestBackup(
  check: 'review-d1' | 'd1' | 'production-d1',
  state: string,
  recheck: () => Promise<void>,
) {
  if (state === 'paused') return 'inactive'
  if (state === 'running') return 'running'
  if (state === 'queued') return 'already-due'
  if (state === 'unavailable' || state === 'off') return 'unavailable'
  await recheck()
  // The scheduler checks pause and lease state atomically. Never fall back to a forced run.
  const outcome = await command(['routines', 'request', recoveryProject + '-' + check])
  switch (outcome) {
    case 'running':
    case 'already-due':
    case 'queued':
    case 'inactive':
      return outcome
    default:
      return 'unavailable'
  }
}

export async function reviewRecovery(
  project: string,
  request: boolean,
  recheck: () => Promise<void>,
  rows: readonly ShownRow[],
  active: readonly string[] = [],
  target: 'review' | 'production' = 'review',
): Promise<Record<string, unknown> | undefined> {
  if (project !== recoveryProject || (target !== 'review' && target !== 'production')) return
  try {
    const [source, raw] = await Promise.all([
      recoveryEvidence(rows, active, !request && target === 'production'),
      command(['jobs', 'list', recoveryProject + '-', '--json']),
    ])
    if (!source) return
    const list: unknown = JSON.parse(raw ?? 'null')
    const { jobs, reading, git, sites, coverage } = source
    const db = target === 'production' ? source.production : source.db
    const check = target === 'production' ? 'production-d1' : source.reviewCheck
    function summary(check: RecoveryCheck, report = reading(check)) {
      const job = jobs.get(check)
      const pending = schedule(list, check)
      const state = !pending ? 'unavailable' : pending === 'idle' ? report.state : pending
      return { state, ...(job && report.at && { lastRunAt: report.at, lastResult: job.state }) }
    }
    const status = check
      ? summary(check, target === 'review' ? source.reviewReading() : undefined)
      : { state: 'unknown' }
    const national = summary('national-restore')
    const history = summary('git-recovery')
    const settings = summary('sites')
    if (!db && [status, national, history, settings].every((s) => s.state === 'unavailable')) return
    const outcome =
      request &&
      (check
        ? await requestBackup(check, status.state, async () => {
            await recheck()
            if (target === 'review') await source.recheckReview()
          })
        : 'unavailable')
    if (outcome === 'queued' || outcome === 'already-due') status.state = 'queued'
    if (outcome === 'running') status.state = 'running'
    if (outcome === 'inactive') status.state = 'paused'
    const reviewMode =
      source.reviewCheck === 'd1' ? 'master' : source.reviewCheck ? 'pair' : 'unknown'
    const result = {
      ...(outcome && { request: outcome }),
      db: { ...status, receipt: db ? 'verified' : 'unavailable', ...db },
      national: { ...national, ...source.national },
      settings: { ...settings, ...(sites && { capturedAt: sites }) },
    }
    if (target === 'review')
      return { ...result, inventory: reviewMode, git: { ...history, ...git }, limits }
    const audit = summary('coverage')
    if (
      audit.state === 'ok' &&
      (!coverage?.includesProduction || !audit.lastRunAt || coverage.verifiedAt < audit.lastRunAt)
    )
      audit.state = 'unknown'
    const copy = (id: string, proof: typeof db) => ({
      state: summary('d1', reading('d1', id)).state,
      receipt: proof ? 'verified' : 'unavailable',
      ...proof,
    })
    const development = source.development
    return {
      ...result,
      ...(!request && {
        inventory: source.productionPair ? 'directory-and-search' : 'unknown',
        stagedMaster: copy('production-master', source.staged),
        hosted: source.hosted,
        receiptChecks: summary('backup-receipts'),
        review: {
          inventory: reviewMode,
          state: source.reviewCheck
            ? summary(source.reviewCheck, source.reviewReading()).state
            : 'unknown',
          receipt: source.db ? 'verified' : 'unavailable',
          ...source.db,
        },
        development: {
          elias: copy('directory-d1', source.elias),
          ...(development && {
            huntOriginal: copy('development-hunt', development.original),
            huntMaster: copy('development-hunt-master', development.combined),
            ...(development.hasMigration && {
              huntMigration: copy('development-hunt-migration', development.migration),
            }),
          }),
        },
        workspaces: summary('workspaces'),
        git: { ...history, ...git },
      }),
      coverage: {
        ...audit,
        verifiedAt: coverage?.verifiedAt,
        includesProduction: coverage?.includesProduction ?? false,
        includesProductionMaster: coverage?.includesProductionMaster ?? false,
      },
      ...(coverage?.retention && { retention: coverage.retention }),
      disk: summary('disk-checkpoint'),
      drive: summary('drive-proof'),
      limits: productionLimits,
    }
  } catch {
    return undefined
  }
}
