// Follow the private executor's existing Review run. Never redispatch to
// discover whether a write succeeded across a lost Fleet or HTTP connection.
import type { DispatchExecutor } from './delivery-types'
import { DeploymentError, ReviewBusy } from './deploy-source'
import {
  deliverySummary,
  lastSubmission,
  matchingExecutor,
  matchingInputs,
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
  let entry = log.entries[0]
  if (!entry || (entry.status !== 'deploying' && !(entry.status === 'unverified' && !entry.run)))
    return
  recheck()
  let id = entry.run
  if (!id) {
    const path = reviewRunsPath(executor)
    const { workflow_runs: runs, total_count: count } = await read(path)
    if (!Array.isArray(runs)) throw new Error('Review run listing unavailable.')
    // A busy workflow can have more than one page since the saved sequence.
    for (
      let page = 2;
      runs.length &&
      runs.length < Number(count) &&
      runs.every((run) => run.run_number > entry.before);
      page++
    ) {
      recheck()
      const next = (await read(path + '&page=' + page)).workflow_runs
      if (!Array.isArray(next) || !next.length)
        throw new ReviewReadUnavailable('Incomplete run listing.')
      runs.push(...next)
    }
    const later = runs.filter(
      (run) => Number.isSafeInteger(run.run_number) && run.run_number > entry.before,
    )
    // Until GitHub resolves a queued run-name, a concurrent inspection or
    // another matching title is not enough to decide which run was ours.
    if (
      later.some(
        (run) =>
          run.status !== 'completed' &&
          matchingExecutor(executor, run) &&
          !String(run.display_title).startsWith('aico-v1 '),
      )
    ) {
      recheck()
      if (!entry.awaitingIndex || entry.status !== 'deploying')
        log.save({ ...entry, status: 'deploying', awaitingIndex: true })
      return
    }
    const candidates = later.filter((run) => matchingRun(executor, entry, run))
    if (candidates.length !== 1) {
      // Only a completed inspection of this same destination can establish a
      // later boundary. Workflow sequence numbers include unrelated branches,
      // events, and other people's personal Workers.
      const inspected = later.some((run) => {
        const actor =
          entry.target === 'review' ? String(run.display_title).split(' ')[3] : entry.inputs.actor
        return (
          run.status === 'completed' &&
          run.conclusion === 'success' &&
          actor &&
          matchingInputs(
            executor,
            { ...entry.inputs, actor, action: 'inspect', revision: '', version: '' },
            run,
          )
        )
      })
      const ambiguous = candidates.length > 1
      const active = ambiguous && candidates.some((run) => run.status !== 'completed')
      const awaitingIndex = ambiguous ? active : !inspected
      const status = active ? 'deploying' : 'unverified'
      recheck()
      if (
        entry.status !== status ||
        entry.awaitingIndex !== awaitingIndex ||
        entry.ambiguous !== ambiguous
      )
        log.save({ ...entry, status, awaitingIndex, ambiguous })
      return
    }
    id = Number(candidates[0].id)
    recheck()
    entry = { ...entry, run: id, status: 'deploying', awaitingIndex: false, ambiguous: false }
    log.save(entry)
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
  const previous = lastSubmission(log.entries, candidate.component)
  if (
    previous &&
    previous.inputs.revision === revision &&
    previous.inputs.action === action &&
    previous.inputs.version === version &&
    (action !== 'rollback' ||
      previous.status === 'deploying' ||
      candidate.rollback?.version === version) &&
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
  try {
    recheck()
  } catch (error) {
    if (log.entries[0]?.status !== 'pending') throw error
    log.save({ ...candidate, status: 'failed' })
    throw new Error(
      'Delivery access changed after source preparation. Check the published revision.',
    )
  }
  const existing = priorSubmission(log, candidate)
  if (existing) {
    if (log.entries[0]?.status === 'pending') log.save(existing)
    return existingSubmission(executor, existing)
  }
  const now = Date.now()
  const intent: ReviewReceipt = { ...candidate, status: 'deploying', at: now }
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
  if (!recovery) return
  const db = recovery.db as { state?: unknown; receipt?: unknown } | undefined
  const git = recovery?.git as { state?: unknown; unverified?: unknown } | undefined
  const database = db?.receipt === 'verified' && db.state === 'ok' ? 'verified' : 'unconfirmed'
  return (
    'Database copy ' +
    database +
    '. Git recovery ' +
    (git?.state === 'ok' && !git.unverified ? 'verified.' : 'unconfirmed.')
  )
}
