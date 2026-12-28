// The caller selects a checked task, never a destination. The hub resolves
// both the actor and private Worker from the installed collaboration grant.
import { homedir } from 'node:os'
import { aicoDataDir } from '@aico/shared/data-dir'
import { developmentTransport, reviewCandidate } from './deploy'
import {
  ReviewBusy,
  ReviewDenied,
  ReviewTipChanged,
  ReviewUnavailable,
  withReviewRepo,
} from './deploy-source'
import { matchesDevelopmentTarget, verifyDevelopmentDomain } from './development-domain'
import { previewTaskBranch, publishPreviewSource } from './preview-source'
import { hubReviewPack, type ReviewActor, reviewAccess } from './review-access'
import { lastSubmission, lockedReview, type ReviewLog } from './review-receipt'
import { deliveryResult, existingSubmission, submitReview } from './review-run'
import type { ReviewResult } from './review-source'

export type PersonalPreviewRequest = {
  op: 'personal-preview'
  project: string
  source: string
} & (
  | { action: 'status' | 'history' }
  | { action: 'check' | 'preview'; branch: string; revision: string }
  | { action: 'rollback'; version: string }
)

const sha = /^[0-9a-f]{40}$/
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/

export function personalPreviewRequest(input: unknown): PersonalPreviewRequest | undefined {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return
  const { op, project, source, action, branch, revision, version } = input as Record<
    string,
    unknown
  >
  if (
    op !== 'personal-preview' ||
    typeof project !== 'string' ||
    !/^[a-z][a-z0-9-]*$/.test(project) ||
    typeof source !== 'string' ||
    !/^[\w-]+\/[\w.-]+$/.test(source)
  )
    return
  const only = (...keys: string[]) =>
    Object.keys(input).every((key) => ['op', 'project', 'source', 'action', ...keys].includes(key))
  if ((action === 'status' || action === 'history') && only())
    return { op, project, source, action }
  if (action === 'rollback' && only('version') && typeof version === 'string' && uuid.test(version))
    return { op, project, source, action, version }
  if (
    (action === 'preview' || action === 'check') &&
    only('branch', 'revision') &&
    typeof branch === 'string' &&
    previewTaskBranch(branch) &&
    typeof revision === 'string' &&
    sha.test(revision)
  )
    return { op, project, source, action, branch, revision }
}

export async function runPersonalPreview(
  request: PersonalPreviewRequest,
  peer: string | undefined,
  root: string,
  authorize: ReviewActor,
  home = homedir(),
): Promise<Record<string, unknown>> {
  const call = personalPreviewRequest(request)
  if (!call) throw new ReviewDenied('Invalid personal preview request.')
  const { project, source } = call
  const { ctx: owner, actor, recheck } = reviewAccess(call, peer, root, authorize, home)
  const installed = owner.executor
  const projection = peer ? installed.reviewSources?.[peer] : undefined
  if (
    installed.development?.workflow !== 'development.yml' ||
    installed.workflow === installed.development.workflow ||
    !matchesDevelopmentTarget(project, actor, installed.targets?.[actor]) ||
    (projection && (!installed.reviewMembers?.[actor] || actor === owner.actor))
  )
    throw new ReviewDenied('No private preview route is configured for this actor.')
  const executor = { ...installed, workflow: installed.development.workflow }
  const reviewDataDir = home === homedir() ? aicoDataDir() : aicoDataDir({ HOME: home })
  const ctx = { ...owner, actor, executor, reviewDataDir }
  recheck()
  const transport = await developmentTransport(ctx, recheck)
  const { route } = transport
  const checkDomain = async () => {
    recheck()
    await verifyDevelopmentDomain(route)
    recheck()
  }
  // Check the destination before accepting any hosted receipt, including
  // one recovered from a previous request. Dry runs never need a domain.
  if (call.action === 'check') recheck()
  else await checkDomain()
  // The per-worker journal is never projected into Team or shared Review.
  const locked = <T>(use: (log: ReviewLog) => Promise<T>) =>
    lockedReview(
      ctx,
      async (log) => {
        recheck()
        await transport.collect(log)
        return use(log)
      },
      actor,
    )
  const available = (log: ReviewLog) => {
    const latest = log.entries[0]
    if (!latest) return
    if (
      latest.status === 'deploying' ||
      latest.awaitingIndex ||
      (latest.ambiguous &&
        latest.inputs.action === call.action &&
        ('version' in call
          ? latest.inputs.version === call.version
          : 'revision' in call && latest.guestRevision === call.revision))
    )
      throw new ReviewBusy('Check the current personal preview delivery before submitting.')
  }
  if (!('revision' in call)) {
    const snapshot =
      call.action === 'rollback' ? await locked(async (log) => log.entries[0]) : undefined
    recheck()
    const evidence = await transport.inspect()
    await checkDomain()
    if (call.action !== 'rollback') {
      const { activeDatabase, databaseTransitionState } = evidence
      if (
        (activeDatabase !== undefined &&
          activeDatabase !== 'master' &&
          activeDatabase !== 'migration') ||
        (databaseTransitionState !== undefined &&
          databaseTransitionState !== 'pending' &&
          databaseTransitionState !== 'destination-active')
      )
        throw new ReviewUnavailable('Invalid personal database evidence.')
      const { latest, changes } = await locked(async (log) => ({
        latest: log.entries[0],
        changes: log.changes,
      }))
      return {
        ...route,
        state: 'observed',
        active: evidence.active,
        url: evidence.url,
        ...(activeDatabase !== undefined && { activeDatabase }),
        ...(databaseTransitionState !== undefined && { databaseTransitionState }),
        ...(latest && { delivery: deliveryResult(latest) }),
        ...(changes?.length && { changes }),
        ...(call.action === 'history' && { versions: evidence.versions }),
      }
    }
    const choice = evidence.versions.find((item) => item.version === call.version)
    if (!choice?.revision || !choice.sha256)
      throw new ReviewTipChanged('Select a verified version from your own Worker history.')
    const inputs = {
      ...route,
      action: 'rollback',
      revision: choice.revision,
      version: call.version,
    }
    return locked(async (log) => {
      const prior = log.entries[0]
      if (
        prior?.inputs.action === 'rollback' &&
        prior.inputs.version === call.version &&
        (prior.status === 'deploying' ||
          (prior.status === 'verified' && evidence.active.version === call.version))
      )
        return { ...inputs, ...existingSubmission(executor, prior) }
      available(log)
      if (snapshot?.run !== prior?.run || snapshot?.status !== prior?.status)
        throw new ReviewTipChanged('Preview changed during inspection. Check history again.')
      const entry = reviewCandidate(log, inputs)
      entry.before = await transport.watermark()
      if (evidence.active.revision && evidence.active.sha256)
        entry.rollback = { revision: evidence.active.revision, version: evidence.active.version }
      return {
        ...inputs,
        ...(await submitReview(executor, log, entry, recheck, () => transport.submit(inputs))),
      }
    })
  }

  const { branch, revision: guestRevision } = call
  const dryRun = call.action === 'check'
  const { tip, reviewTip, file } = await transport.source()
  const [upstream, reviewRevision] = await Promise.all([tip(), reviewTip()])
  recheck()
  const prior = (log: ReviewLog, current: string) => {
    const previous = lastSubmission(log.entries)
    if (
      previous?.inputs.action === 'preview' &&
      previous.guestRevision === guestRevision &&
      previous.reviewRevision === reviewRevision &&
      previous.revision === current &&
      ['deploying', 'verified'].includes(previous.status)
    )
      return { revision: current, ...existingSubmission(executor, previous) }
    available(log)
  }
  if (!dryRun) {
    const existing = await locked(async (log) => prior(log, upstream))
    if (existing) return { ...route, guestRevision, ...existing }
  }
  const verify = async (output: ReviewResult, expected: string) => {
    if (
      output.guestRevision !== guestRevision ||
      !sha.test(output.revision) ||
      output.baseRevision !== upstream ||
      !output.recheckGuest ||
      !output.checkedRevision ||
      !sha.test(output.checkedRevision)
    )
      throw new ReviewUnavailable('Cannot confirm the checked preview revision.')
    await output.recheckGuest()
    // The private commit is immutable once published. A later Review edit
    // belongs to the next preview and cannot invalidate this checked tree.
    const [personal, shared] = await Promise.all([
      tip(),
      expected === upstream ? reviewTip() : reviewRevision,
    ])
    recheck()
    if (personal !== expected || shared !== reviewRevision)
      throw new ReviewTipChanged('The preview source changed during checks.')
  }
  let submitted: Record<string, unknown> | undefined
  const output = await publishPreviewSource({
    project,
    root,
    peer,
    actor,
    useHubPack: !!peer && (owner.actor === actor || hubReviewPack(installed, peer, actor)),
    source,
    branch,
    target: executor.targets[actor],
    projection,
    upstream,
    reviewRevision,
    revision: guestRevision,
    dryRun,
    recheck,
    withSourceRepo: (use) =>
      withReviewRepo(root, source, file, upstream, dryRun, recheck, use, { actor, reviewRevision }),
    submit: async (candidate, push) => {
      if (dryRun || submitted) throw new ReviewDenied('Invalid preview submission.')
      submitted = await locked(async (log) => {
        const existing = prior(log, await tip())
        if (existing) return existing
        const { revision } = candidate
        const inputs = { ...route, action: 'preview', revision, version: '' }
        const entry = reviewCandidate(log, inputs, undefined, guestRevision)
        entry.reviewRevision = reviewRevision
        if (candidate.pendingChanges) entry.pendingChanges = candidate.pendingChanges
        entry.before = await transport.watermark()
        await checkDomain()
        await verify(candidate, upstream)
        log.save(entry)
        let pushed = false
        try {
          await push()
          pushed = true
          await verify(candidate, revision)
        } catch (error) {
          log.save({ ...entry, status: error instanceof ReviewTipChanged ? 'conflict' : 'failed' })
          if (pushed)
            throw new ReviewUnavailable('Check the latest personal preview before retrying.')
          throw error
        }
        return {
          revision,
          ...(await submitReview(executor, log, entry, recheck, () => transport.submit(inputs))),
        }
      })
    },
  })
  recheck()
  if (dryRun) {
    await verify(output, upstream)
    return {
      ...route,
      guestRevision,
      revision: output.revision,
      treeSha: output.treeSha,
      state: 'dry_run',
      deployment: 'unverified',
      ...(output.pendingChanges && { pendingChanges: output.pendingChanges }),
    }
  }
  if (!submitted) throw new ReviewUnavailable('No personal preview was submitted.')
  return { ...route, guestRevision, ...submitted }
}
