// Follow the private executor's existing Review run. Never redispatch to
// discover whether a write succeeded across a lost Fleet or HTTP connection.
import type { DispatchExecutor } from './delivery-types'
import { DeploymentError, ReviewBusy } from './deploy-source'
import {
  deliverySummary,
  matchingRun,
  type ReviewLog,
  type ReviewReceipt,
  reviewProof,
} from './review-receipt'

export { ReviewBusy }
export class ReviewReadUnavailable extends Error {}
export class ReviewRejected extends DeploymentError {}

export function deliveryResult(entry: ReviewReceipt) {
  return {
    ...deliverySummary(entry),
    actor: entry.inputs.actor,
    ...(entry.run && { run: entry.run }),
    ...(entry.active && { active: entry.active }),
    ...(entry.rollback && { rollback: entry.rollback }),
    ...(entry.digest && { digest: entry.digest }),
  }
}

export function reviewRunsPath(executor: DispatchExecutor) {
  return `/repos/${executor.repository}/actions/workflows/${executor.workflow}/runs?event=workflow_dispatch&branch=${executor.ref}&per_page=100`
}

export async function observeReview(
  executor: DispatchExecutor,
  log: ReviewLog,
  recheck: () => void,
  read: (path: string) => Promise<Record<string, unknown>>,
  evidence: (id: number) => Promise<Record<string, unknown>>,
) {
  const entry = log.entries[0]
  if (!entry || (entry.status !== 'deploying' && !(entry.status === 'unverified' && !entry.run)))
    return
  recheck()
  let id = entry.run
  if (!id) {
    const { workflow_runs: runs } = await read(reviewRunsPath(executor))
    if (!Array.isArray(runs)) throw new Error('Review run listing unavailable.')
    const later = runs.filter(
      (run) => Number.isSafeInteger(run.run_number) && run.run_number > entry.before,
    )
    const candidates = later.filter((run) => matchingRun(executor, entry, run))
    if (candidates.length !== 1) {
      // An empty or incomplete list cannot prove the submission was lost.
      // Wait for the workflow sequence to advance (an owner inspection also
      // advances it), never use a clock or elapsed time to authorize a retry.
      const next = later.find((run) => run.run_number === entry.before + 1)
      const ambiguous = candidates.length > 1
      const awaitingIndex = !ambiguous && (!next || next.status !== 'completed')
      recheck()
      if (
        entry.status !== 'unverified' ||
        entry.awaitingIndex !== awaitingIndex ||
        entry.ambiguous !== ambiguous
      )
        log.save({ ...entry, status: 'unverified', awaitingIndex, ambiguous })
      return
    }
    id = Number(candidates[0].id)
    recheck()
    entry.awaitingIndex = false
    log.save({ ...entry, run: id, status: 'deploying' })
  }
  const run = await read(`/repos/${executor.repository}/actions/runs/${id}`)
  if (run.status !== 'completed') return
  recheck()
  if (run.id !== id || !matchingRun(executor, entry, run)) {
    log.save({ ...entry, run: id, status: 'unverified' })
    return
  }
  if (run.conclusion !== 'success') {
    log.save({ ...entry, run: id, status: 'failed' })
    return
  }
  let proof: ReturnType<typeof reviewProof>
  try {
    proof = reviewProof(
      { ...entry, run: id },
      await evidence(id),
      executor.reviewInspections?.[entry.inputs.actor],
    )
  } catch (error) {
    // Leave a network error pending for the next status/sync. A conclusively
    // mismatched artifact must never be shown as verified.
    if (error instanceof ReviewReadUnavailable) return
    if (!(error instanceof DeploymentError)) throw error
  }
  recheck()
  log.save({ ...entry, run: id, ...proof, status: proof ? 'verified' : 'unverified' })
}

function priorSubmission(log: ReviewLog, candidate: ReviewReceipt) {
  const { revision, action, version } = candidate.inputs
  const previous = log.entries.find(
    (e) => e.component === candidate.component && e.status !== 'pending',
  )
  if (
    previous &&
    previous.inputs.revision === revision &&
    previous.inputs.action === action &&
    previous.inputs.version === version &&
    ['verified', 'deploying'].includes(previous.status)
  )
    return previous
  if (log.entries[0]?.status === 'deploying')
    throw new ReviewBusy('Review delivery is in progress. Check delivery status before submitting.')
}

export function existingSubmission(executor: DispatchExecutor, existing: ReviewReceipt) {
  if (!existing.run)
    throw new Error('Review submission unconfirmed. Check delivery status before submitting again.')
  return {
    state: 'submitted',
    duplicate: true,
    delivery: deliveryResult(existing),
    ...(existing.run && {
      run: {
        id: existing.run,
        url: 'https://github.com/' + executor.repository + '/actions/runs/' + existing.run,
      },
    }),
  }
}

export async function submitReview(
  executor: DispatchExecutor,
  log: ReviewLog,
  candidate: ReviewReceipt,
  recheck: () => void,
  send: () => Promise<{ id: number; url: string }>,
) {
  const existing = priorSubmission(log, candidate)
  if (existing) {
    recheck()
    if (log.entries[0]?.status === 'pending') log.save(existing)
    return existingSubmission(executor, existing)
  }
  const now = Date.now()
  const intent: ReviewReceipt = { ...candidate, status: 'deploying', at: now }
  recheck()
  log.save(intent)
  try {
    const run = await send()
    const receipt = { ...intent, run: run.id }
    log.save(receipt)
    recheck()
    return { state: 'submitted', run, delivery: deliveryResult(receipt) }
  } catch (error) {
    if (error instanceof ReviewRejected) log.save({ ...intent, status: 'failed' })
    throw new Error('Review submission unconfirmed. Check delivery status before submitting again.')
  }
}

export function recoverySummary(recovery?: Record<string, unknown>) {
  const db = recovery?.db as { state?: unknown; receipt?: unknown } | undefined
  const git = recovery?.git as { state?: unknown; unverified?: unknown } | undefined
  const database = db?.receipt === 'verified' && db.state === 'ok' ? 'verified' : 'unconfirmed'
  return (
    'Database copy ' +
    database +
    '. Git recovery ' +
    (git?.state === 'ok' && !git.unverified ? 'verified.' : 'unconfirmed.')
  )
}
