// Shared Review uses the authenticated Fleet peer, never credentials from the guest.

import { homedir } from 'node:os'
import { isAbsolute } from 'node:path'
import { parseArgs } from 'node:util'
import { aicoDataDir } from '@aico/shared/data-dir'
import { deliveryPolicy } from './delivery-policy'
import type { ReviewPrepareRequest } from './delivery-types'
import {
  type DeployContext,
  hubPreview,
  type ReviewBackupRequest,
  type ReviewPreviewRequest,
  type ReviewRequest,
  reviewBackupRoute,
} from './deploy'
import { checkedPreview, DeploymentError, ReviewDenied } from './deploy-source'
import { reviewSync } from './review-sync'

export { deliveryPolicy } from './delivery-policy'
export { ReviewBusy, ReviewCheckFailed, ReviewDenied, ReviewUnavailable } from './deploy-source'
export { firstLaunchDelivery } from './first-launch-delivery'
export { teamDelivery } from './review-receipt'
export { sharedReviewPath } from './review-source'

// Resolve the guest's current dedicated owner independently of Team history.
// The user and machine permissions are checked by the hub on every call.
export function dedicatedReviewActor(
  project: string,
  peer: string,
  email: string,
  home = homedir(),
): string | undefined {
  try {
    const { executor, actor: owner } = deliveryPolicy(project, home)
    if (!executor || executor.sourceGithubCli || !email) return
    const { reviewPeers, reviewMembers } = executor
    if (!reviewPeers || !Object.hasOwn(reviewPeers, peer)) return
    const actor = reviewPeers[peer]
    if (
      typeof actor !== 'string' ||
      !actor ||
      actor === owner ||
      !reviewMembers ||
      !Object.hasOwn(reviewMembers, actor) ||
      reviewMembers[actor] !== email
    )
      return
    return actor
  } catch {
    return
  }
}

// Reparse on the hub. Nothing in the call selects the actor, workflow, Worker or host.
export function reviewRequest(input: unknown): ReviewRequest | undefined {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return
  const { op, project, source, action, revision, component, session } = input as Record<
    string,
    unknown
  >
  if (
    op !== 'review-preview' ||
    typeof project !== 'string' ||
    !/^[a-z][a-z0-9-]*$/.test(project) ||
    typeof source !== 'string' ||
    !/^[\w-]+\/[\w.-]+$/.test(source) ||
    Object.keys(input).some(
      (key) =>
        !['op', 'project', 'source', 'action', 'revision', 'component'].includes(key) &&
        !(key === 'session' && action === 'prepare'),
    )
  )
    return
  if (action === 'prepare') {
    if (
      'component' in input ||
      typeof revision !== 'string' ||
      !/^[a-f0-9]{40}$/.test(revision) ||
      (session !== undefined && (typeof session !== 'string' || !/^[a-f0-9]{8}$/.test(session)))
    )
      return
    return { op, project, source, action, revision, ...(session && { session }) }
  }
  if (action === 'backup' || action === 'backup-status') {
    if ('revision' in input || 'component' in input) return
    return { op, project, source, action }
  }
  if (
    component !== undefined &&
    component !== 'directory' &&
    component !== 'schema' &&
    component !== 'data'
  )
    return
  if (action === 'status' && revision === undefined && component === undefined)
    return { op, project, source, action }
  if (
    (action === 'check' || action === 'preview') &&
    typeof revision === 'string' &&
    /^[0-9a-f]{40}$/.test(revision)
  )
    return { op, project, source, action, revision, ...(component && { component }) }
}

export function isReviewBackup(call: ReviewRequest): call is ReviewBackupRequest {
  return call.action === 'backup' || call.action === 'backup-status'
}

function backupEvidence(value: unknown, action: ReviewBackupRequest['action']) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const { db, request } = value as { db?: { state?: unknown }; request?: unknown }
  if (typeof db?.state !== 'string' || !db.state) return false
  if (action === 'backup-status') return request === undefined
  return (
    typeof request === 'string' &&
    ['queued', 'running', 'already-due', 'inactive', 'unavailable'].includes(request)
  )
}

export async function guestReview(
  [action, ...args]: string[],
  project: string,
  hub: { source: string; checkout?: string },
  checkout: () => string,
  origin: string | null,
) {
  if (action !== 'preview' && action !== 'status' && action !== 'backup') return
  const { values, tokens } = parseArgs({
    args,
    tokens: true,
    options: {
      target: { type: 'string' },
      component: { type: 'string' },
      json: { type: 'boolean' },
      status: { type: 'boolean' },
      'dry-run': { type: 'boolean' },
    },
  })
  if (action === 'backup' && values.target !== 'review')
    throw new DeploymentError('Use delivery backup --target review [--status].')
  if (values.target !== 'review') return
  if (
    !origin ||
    Object.keys(values).length !== tokens.length ||
    (action !== 'backup' && values.status) ||
    (action !== 'preview' && (values['dry-run'] || values.component !== undefined)) ||
    (values.component !== undefined &&
      !['directory', 'schema', 'data'].includes(values.component)) ||
    (hub.checkout !== undefined && !isAbsolute(hub.checkout))
  )
    throw new DeploymentError('Check the Review command and the local hub settings.')
  const target = { branch: 'preview/review', hostname: '', worker: '' }
  const request = reviewRequest({
    op: 'review-preview',
    project,
    source: hub.source,
    action: values.status ? 'backup-status' : values['dry-run'] ? 'check' : action,
    ...(values.component && { component: values.component }),
    ...(action === 'preview' && { revision: checkedPreview(checkout(), target, hub.source) }),
  })
  if (!request) throw new DeploymentError('Check this project’s Review settings.')
  const response = await fetch(`${origin}/api/projects/${project}/delivery/review`, {
    method: 'POST',
    redirect: 'error',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(request),
  }).catch(() => null)
  const data = (await response?.json().catch(() => null)) as Record<string, unknown> | null
  if (isReviewBackup(request)) {
    if (
      !response?.ok ||
      data?.project !== project ||
      data.target !== 'review' ||
      data.source !== request.source ||
      data.state !== request.action ||
      !backupEvidence(data.recovery, request.action)
    )
      throw new DeploymentError(
        response?.status === 403
          ? 'The hub did not authorize this Review backup request. Check the guest’s Review route and the hub version.'
          : 'Review backup unconfirmed. Check delivery backup --target review --status before requesting another copy.',
      )
    return {
      project,
      target: 'review',
      source: request.source,
      state: request.action,
      recovery: data.recovery,
    }
  }
  if (
    !response?.ok ||
    data?.project !== project ||
    data.target !== 'review' ||
    data.source !== request.source ||
    data.branch !== target.branch ||
    data.state !==
      (request.action === 'preview'
        ? 'submitted'
        : request.action === 'check'
          ? 'dry_run'
          : 'source_verified') ||
    data.component !== values.component ||
    ('revision' in request && (data.guestRevision ?? data.revision) !== request.revision)
  )
    throw new DeploymentError(reviewProblem(response?.status))
  return data
}

// Do not relay command output or endpoint details from the other machine.
function reviewProblem(status?: number) {
  switch (status) {
    case 403:
      return 'This guest cannot deliver Review for this project. Check the allowed files and access.'
    case 409:
      return 'The Review checkout or shared files changed. No source was sent. Preserve local work first. For a full checkout with origin access, fetch Review and run git rebase origin/preview/review. For a filtered checkout, reconcile only the shared files. Resolve conflicts and run st check --acceptance.'
    case 422:
      return 'The Review checks failed. No source was sent. Check the combined changes, preview build and outgoing files before resubmitting.'
    case 423:
      return 'Review delivery is in progress or a project hold is blocking checks. Check delivery status --target review and st lease --list.'
    default:
      return 'Could not confirm Review with the project hub. Check its connection and the last run before submitting again.'
  }
}

type ReviewActor = (route?: { dedicated: boolean; ownerGuest: boolean }) => string

function reviewAccess(
  call: ReviewRequest,
  peer: string,
  root: string,
  resolveActor: ReviewActor,
  home: string,
) {
  const actor = resolveActor()
  function policy() {
    let selected: ReturnType<typeof deliveryPolicy>
    try {
      selected = deliveryPolicy(call.project, home)
    } catch {
      throw new ReviewDenied('Review access denied.')
    }
    const { executor, actor: owner } = selected
    if (
      !executor ||
      executor.sourceGithubCli ||
      executor.source !== call.source ||
      !executor.reviewPeers ||
      !Object.hasOwn(executor.reviewPeers, peer) ||
      executor.reviewPeers[peer] !== actor
    )
      throw new ReviewDenied('Review access denied.')
    return { project: call.project, actor: owner, root, executor }
  }
  const ctx = policy()
  function recheck() {
    const route = {
      dedicated: !!ctx.executor.reviewSources?.[peer],
      ownerGuest: ctx.actor === actor,
    }
    try {
      if (resolveActor(route) === actor && JSON.stringify(policy()) === JSON.stringify(ctx)) return
    } catch {
      // A revoked grant cannot be substituted with the original actor.
    }
    throw new ReviewDenied('Review access changed.')
  }
  return { ctx, actor, recheck }
}

// The owner's managed VM is a Team reader. Only its designated Review
// route permits the hub to announce the owner's own authenticated edits.
export function ownerReviewWork(
  project: string,
  peer: string,
  root: string,
  actor: string,
  source: string,
  home = homedir(),
) {
  try {
    const { recheck } = reviewAccess(
      { op: 'review-preview', project, action: 'status', source },
      peer,
      root,
      (route) => {
        if (route && (!route.ownerGuest || route.dedicated))
          throw new ReviewDenied('Review access denied.')
        return actor
      },
      home,
    )
    recheck()
    return true
  } catch {
    return false
  }
}

export function authorizeReviewBackup(
  call: ReviewBackupRequest,
  peer: string,
  root: string,
  resolveActor: ReviewActor,
  home = homedir(),
) {
  const { ctx, actor, recheck } = reviewAccess(call, peer, root, resolveActor, home)
  try {
    reviewBackupRoute(ctx, actor, peer)
  } catch {
    throw new ReviewDenied('Invalid Review backup route.')
  }
  return recheck
}

export async function reviewDelivery(
  call: ReviewPreviewRequest | ReviewPrepareRequest,
  peer: string,
  root: string,
  resolveActor: ReviewActor,
  home = homedir(),
  reviewRecovery?: DeployContext['reviewRecovery'],
) {
  const { ctx, actor, recheck } = reviewAccess(call, peer, root, resolveActor, home)
  recheck()
  if (call.action === 'prepare') {
    const sync = await reviewSync(
      call.project,
      root,
      ['--target', 'review', '--peer', peer],
      process.env,
      undefined,
      { peer, revision: call.revision, session: call.session, recheck },
    )
    recheck()
    const result = sync.results[0]
    if (sync.results.length !== 1 || result?.peer !== peer)
      throw new DeploymentError('Invalid Review sync result.')
    return {
      project: call.project,
      source: call.source,
      target: 'review',
      state: result.state,
      revision: call.revision,
      upstream: sync.upstream,
    }
  }
  const reviewDataDir = home === homedir() ? aicoDataDir() : aicoDataDir({ HOME: home })
  return hubPreview({ ...ctx, reviewDataDir, reviewRecovery }, actor, call, recheck, peer)
}

export {
  type ProductionRequest,
  type ReviewBackupRequest,
  type ReviewPreviewRequest,
  type ReviewRequest,
  ReviewTipChanged,
} from './deploy'
export { productionAccess, productionRequest, runProduction } from './production-delivery'
export { DeploymentError }
