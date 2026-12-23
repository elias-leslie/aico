// Shared Review uses the authenticated Fleet peer, never credentials from the guest.
import { lstatSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { parseArgs } from 'node:util'
import {
  type DeployExecutor,
  hubPreview,
  type ReviewBackupRequest,
  type ReviewPreviewRequest,
  type ReviewRequest,
  reviewBackupRoute,
} from './deploy'
import { checkedPreview, DeploymentError } from './deploy-source'

export function deliveryPolicy(project: string, home = homedir()) {
  const file = join(home, '.config/aico/delivery.json')
  const info = lstatSync(file)
  if (!info.isFile() || info.uid !== process.getuid?.() || info.mode & 0o022)
    throw new Error('Invalid policy')
  const { projects } = JSON.parse(readFileSync(file, 'utf8'))
  const row = Object.hasOwn(projects, project) && projects[project]
  if (!row || typeof row.actor !== 'string' || (!row.executor && !row.reviewHub))
    throw new Error('Missing policy')
  const gate: unknown = row.productionGate
  if (gate !== undefined && gate !== 'nominate' && gate !== 'worker')
    throw new Error('Unknown production gate')
  return {
    actor: row.actor as string,
    executor: row.executor as DeployExecutor | undefined,
    reviewHub: row.reviewHub as { source: string; checkout?: string } | undefined,
    productionGate: gate,
  }
}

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
  const { op, project, source, action, revision, component } = input as Record<string, unknown>
  if (
    op !== 'review-preview' ||
    typeof project !== 'string' ||
    !/^[a-z][a-z0-9-]*$/.test(project) ||
    typeof source !== 'string' ||
    !/^[\w-]+\/[\w.-]+$/.test(source) ||
    Object.keys(input).some(
      (key) => !['op', 'project', 'source', 'action', 'revision', 'component'].includes(key),
    )
  )
    return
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
    throw new DeploymentError(
      response?.status === 409
        ? 'Review requires the exact published preview/review tip. No source was sent.'
        : response?.status === 403
          ? 'This guest cannot deliver Review for this project.'
          : 'Could not confirm Review with the project hub. Check its connection and the last run before submitting again.',
    )
  return data
}

function reviewAccess(
  call: ReviewRequest,
  peer: string,
  root: string,
  resolveActor: () => string,
  home: string,
) {
  const actor = resolveActor()
  function policy() {
    const { executor, actor: owner } = deliveryPolicy(call.project, home)
    if (
      !executor ||
      executor.sourceGithubCli ||
      executor.source !== call.source ||
      !executor.reviewPeers ||
      !Object.hasOwn(executor.reviewPeers, peer) ||
      executor.reviewPeers[peer] !== actor
    )
      throw new DeploymentError('Review access denied.')
    return { project: call.project, actor: owner, root, executor }
  }
  const ctx = policy()
  function recheck() {
    if (resolveActor() !== actor || JSON.stringify(policy()) !== JSON.stringify(ctx))
      throw new DeploymentError('Review access changed.')
  }
  return { ctx, actor, recheck }
}

export function authorizeReviewBackup(
  call: ReviewBackupRequest,
  peer: string,
  root: string,
  resolveActor: () => string,
  home = homedir(),
) {
  const { ctx, actor, recheck } = reviewAccess(call, peer, root, resolveActor, home)
  reviewBackupRoute(ctx, actor, peer)
  return recheck
}

export async function reviewDelivery(
  call: ReviewPreviewRequest,
  peer: string,
  root: string,
  resolveActor: () => string,
  home = homedir(),
) {
  const { ctx, actor, recheck } = reviewAccess(call, peer, root, resolveActor, home)
  return hubPreview(ctx, actor, call, recheck, peer)
}

export {
  type ReviewBackupRequest,
  type ReviewPreviewRequest,
  type ReviewRequest,
  ReviewTipChanged,
} from './deploy'
export { DeploymentError }
