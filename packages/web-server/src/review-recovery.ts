import { execFile } from 'node:child_process'
import type { ShownRow } from '@aico/status'
import { type RecoveryCheck, recoveryProject } from './status-recovery-config'
import { object, recoveryEvidence } from './status-recovery-evidence'

const routine = `${recoveryProject}-review-d1`
const limits = [
  'DB is the encrypted Review database copy on the coordinator. A request covers only DB. Check the capture time again before relying on a new copy.',
  'NATIONAL is a pinned offline rebuild. Later live changes require separate recovery.',
  'Git checks cover shared source and managed changes. Settings cover DNS, Access rules, routes and Worker metadata.',
  'This does not verify deployed Worker code, live bindings, secrets, mail delivery settings or an independent restore.',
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

async function requestBackup(state: string, recheck: () => Promise<void>) {
  if (state === 'paused') return 'inactive'
  if (state === 'running') return 'running'
  if (state === 'queued') return 'already-due'
  if (state === 'unavailable' || state === 'off') return 'unavailable'
  await recheck()
  // The scheduler checks pause and lease state atomically. Never fall back to a forced run.
  const outcome = await command(['routines', 'request', routine])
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
): Promise<Record<string, unknown> | undefined> {
  if (project !== recoveryProject) return
  try {
    const [source, raw] = await Promise.all([
      recoveryEvidence(rows, active),
      command(['jobs', 'list', recoveryProject + '-', '--json']),
    ])
    if (!source) return
    const list: unknown = JSON.parse(raw ?? 'null')
    const { jobs, reading, db, git, sites } = source
    function summary(check: RecoveryCheck) {
      const report = reading(check)
      const job = jobs.get(check)
      const pending = schedule(list, check)
      const state = !pending ? 'unavailable' : pending === 'idle' ? report.state : pending
      return { state, ...(job && report.at && { lastRunAt: report.at, lastResult: job.state }) }
    }
    const status = summary('review-d1')
    const national = summary('national-restore')
    const history = summary('git-recovery')
    const settings = summary('sites')
    if (!db && [status, national, history, settings].every((s) => s.state === 'unavailable')) return
    const outcome = request && (await requestBackup(status.state, recheck))
    if (outcome === 'queued' || outcome === 'already-due') status.state = 'queued'
    if (outcome === 'running') status.state = 'running'
    if (outcome === 'inactive') status.state = 'paused'
    return {
      ...(outcome && { request: outcome }),
      db: { ...status, receipt: db ? 'verified' : 'unavailable', ...db },
      national: { ...national, ...source.national },
      git: { ...history, ...git },
      settings: { ...settings, ...(sites && { capturedAt: sites }) },
      limits,
    }
  } catch {
    return undefined
  }
}
