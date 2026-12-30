// Deployment policy belongs to the installed hub. GitHub's private executor
// independently resolves the authenticated login, source, branch and Worker.
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstatSync, readFileSync, realpathSync } from 'node:fs'
import { isAbsolute, relative } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { parseArgs } from 'node:util'
import config from '../data/deploy.json' with { type: 'json' }
import type {
  DeployContext,
  DeployExecutor,
  DispatchExecutor,
  ReviewBackupRequest,
  ReviewComponent,
  ReviewPreviewRequest,
} from './delivery-types'
import {
  checkedPreview,
  checkPreviewBuild,
  DeploymentError,
  firstLaunchExecutor,
  firstLaunchRef,
  previewSourceStatus,
  pushPreview,
  ReviewDenied,
  ReviewTipChanged,
  withReviewRepo,
} from './deploy-source'
import { checkedTaskPreview } from './preview-source'
import { dedicatedReviewPeer, hubReviewPack } from './review-access'
import { ownerCandidate } from './review-owner'
import {
  hasReviewRun,
  lastSubmission,
  lockedReview,
  matchingInputs,
  type ReviewInputs,
  type ReviewLog,
  type ReviewReceipt,
  reviewAction,
} from './review-receipt'
import {
  deliveryResult,
  existingSubmission,
  observeReview,
  ReviewBusy,
  ReviewReadUnavailable,
  ReviewRejected,
  recoverySummary,
  reviewRunsPath,
  submitReview,
} from './review-run'
import { publishReviewSource, type ReviewResult } from './review-source'

export type {
  DeployContext,
  DeployExecutor,
  DispatchExecutor,
  ReviewBackupRequest,
  ReviewPreviewRequest,
  ReviewRequest,
} from './delivery-types'

const commit = /^[0-9a-f]{40}$/
const digest = /^[0-9a-f]{64}$/
const versionId = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/
const slug = /^[a-z][a-z0-9-]*$/
const repository = /^[A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9][A-Za-z0-9._-]*$/
const own = (value: unknown, key: string) =>
  typeof value === 'object' && value !== null && Object.hasOwn(value, key)
function row(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new DeploymentError('Unexpected GitHub deployment response.')
  return value as Record<string, unknown>
}

function validExecutor(executor: DeployExecutor) {
  if (executor.sourceGithubCli === true)
    return (
      executor.sourceTokenFile === undefined &&
      typeof executor.sourceLogin === 'string' &&
      /^[a-zA-Z0-9][a-zA-Z0-9-]{0,38}$/.test(executor.sourceLogin)
    )
  return (
    (executor.sourceGithubCli === undefined || executor.sourceGithubCli === false) &&
    repository.test(executor.repository) &&
    executor.source.toLowerCase() !== executor.repository.toLowerCase() &&
    /^[\w.-]+\.ya?ml$/.test(executor.workflow) &&
    slug.test(executor.ref) &&
    !!executor.login
  )
}

function targetFor({ actor, executor, project }: DeployContext, name: string) {
  if (
    !slug.test(actor) ||
    !slug.test(project) ||
    ['review', 'production', 'mine'].includes(actor) ||
    !executor ||
    !repository.test(executor.source) ||
    !validExecutor(executor) ||
    !own(executor.targets, actor) ||
    !own(executor.targets, name)
  )
    throw new DeploymentError('No trusted deployment route for this project, actor and target.')
  const hosts = new Set<string>()
  const workers = new Set<string>()
  for (const [key, target] of Object.entries(executor.targets)) {
    if (
      !slug.test(key) ||
      !target ||
      !slug.test(target.worker) ||
      workers.has(target.worker) ||
      !/^(?:[a-z0-9][a-z0-9-]*\.)+[a-z]+$/.test(target.hostname) ||
      hosts.has(target.hostname) ||
      target.branch !== (key === 'production' ? 'main' : `preview/${key}`) ||
      (target.workflowSha256 !== undefined &&
        (key === 'production' || !digest.test(target.workflowSha256)))
    )
      throw new DeploymentError('Deployment policy contains an invalid or overlapping target.')
    hosts.add(target.hostname)
    workers.add(target.worker)
  }
  return executor.targets[name]
}

function token(root: string, file: string) {
  if (!isAbsolute(file) || !relative(realpathSync(root), realpathSync(file)).startsWith('../'))
    throw new DeploymentError('Use a private GitHub token file outside the project.')
  const entry = lstatSync(file)
  if (!entry.isFile() || entry.nlink !== 1 || (entry.mode & 0o077) !== 0)
    throw new DeploymentError('The configured GitHub token file must be private.')
  const value = readFileSync(file, 'utf8').trim()
  if (!value || /\s/.test(value))
    throw new DeploymentError('The configured GitHub token is missing or invalid.')
  return value
}

class MissingReference extends ReviewReadUnavailable {}

async function github(key: string, path: string, body?: object) {
  const result = await fetch(config.githubApi + path, {
    redirect: 'error',
    method: body ? 'POST' : 'GET',
    headers: {
      authorization: `Bearer ${key}`,
      'x-github-api-version': config.githubVersion,
      accept: 'application/vnd.github+json',
      'content-type': 'application/json',
    },
    body: body ? JSON.stringify(body) : undefined,
  })
  if (!body && result.status === 404)
    throw new MissingReference('The requested GitHub resource was not found.')
  if (!body && (result.status === 429 || result.status >= 500))
    throw new ReviewReadUnavailable('GitHub evidence is temporarily unavailable.')
  if (body && result.status >= 400 && result.status < 500)
    throw new ReviewRejected(
      `GitHub refused the managed deployment request (HTTP ${result.status}).`,
    )
  if (!result.ok)
    throw new DeploymentError(
      `GitHub refused the managed deployment request (HTTP ${result.status}).`,
    )
  return row(await result.json())
}

async function authorized(root: string, login: string, repo: string, file: string) {
  const key = token(root, file)
  const user = await github(key, '/user')
  const data = await github(key, `/repos/${repo}`)
  if (
    user.login !== login ||
    data.full_name !== repo ||
    data.private !== true ||
    data.archived !== false
  )
    throw new DeploymentError(
      'The selected GitHub identity or private project does not match the deployment policy.',
    )
  return { key, defaultBranch: data.default_branch }
}

async function dispatch(executor: DispatchExecutor, key: string, inputs: Record<string, string>) {
  const path = `/repos/${executor.repository}/actions/workflows/${executor.workflow}/dispatches`
  const run = await github(key, path, { ref: executor.ref, inputs })
  const id = run.workflow_run_id
  const url = `https://github.com/${executor.repository}/actions/runs/${id}`
  if (!Number.isSafeInteger(id) || Number(id) < 1 || run.html_url !== url)
    throw new DeploymentError(
      'GitHub did not confirm the deployment run. Inspect Actions before submitting again.',
    )
  return { id: Number(id), url }
}

export { ReviewTipChanged }

function publishedRevision(value: unknown, branch: string) {
  const ref = row(value)
  const { sha, type } = row(ref.object)
  if (
    ref.ref !== `refs/heads/${branch}` ||
    type !== 'commit' ||
    typeof sha !== 'string' ||
    !commit.test(sha)
  )
    throw new DeploymentError('Could not verify the published GitHub branch.')
  return sha
}

async function publishedReview(source: string, branch: string, key: string) {
  return publishedRevision(await github(key, `/repos/${source}/git/ref/heads/${branch}`), branch)
}

/** Source-only connection. This never requests Actions, a Worker or a database inspection. */
export async function reviewReader(ctx: PairedContext, destination?: string) {
  const { executor, root } = ctx
  const { branch, workflowSha256 } = targetFor(ctx, 'review')
  if (branch !== 'preview/review' || !executor.sourceTokenFile || workflowSha256)
    throw new DeploymentError('No shared Review source configured on this hub.')
  const source = await authorized(
    root,
    executor.sourceLogin ?? executor.login,
    executor.source,
    executor.sourceTokenFile,
  )
  if (
    !source.defaultBranch ||
    source.defaultBranch === branch ||
    source.defaultBranch === destination
  )
    throw new DeploymentError('Invalid Review branch.')
  return () => publishedReview(executor.source, branch, source.key)
}

function reviewRoute(ctx: DeployContext & { executor: DispatchExecutor }, actor: string) {
  const target = targetFor(ctx, 'review')
  const file = ctx.executor.sourceTokenFile
  if (
    !file ||
    target.workflowSha256 ||
    !slug.test(actor) ||
    ['production', 'review', 'mine'].includes(actor)
  )
    throw new ReviewDenied('Invalid Review route.')
  return { target, file }
}

function dedicatedSource(executor: DispatchExecutor, actor: string, peer: string) {
  if (
    !own(executor.reviewSources, peer) ||
    !own(executor.reviewMembers, actor) ||
    executor.reviewPeers?.[peer] !== actor ||
    !executor.reviewMembers?.[actor]
  )
    throw new ReviewDenied('Dedicated Review source unavailable.')
}

// The source transport is independent of D1 access. Never turn a normal
// preview grant or an inspection setting alone into permission to change D1.
function fullDirectoryEditor(ctx: PairedContext, actor: string, peer: string) {
  const { executor } = ctx
  const grant = executor.reviewDirectoryPeers?.[peer]
  return (
    actor !== ctx.actor &&
    !own(executor.reviewSources, peer) &&
    own(executor.reviewPeers, peer) &&
    executor.reviewPeers?.[peer] === actor &&
    own(executor.reviewDirectoryPeers, peer) &&
    grant?.actor === actor &&
    (grant.identity === 'team' ||
      (grant.identity === 'dedicated' &&
        own(executor.reviewMembers, actor) &&
        !!executor.reviewMembers?.[actor]))
  )
}

/** Check the editor's installed policy without opening a credential or using GitHub. */
export function reviewBackupRoute(
  ctx: DeployContext & { executor: DispatchExecutor },
  actor: string,
  peer: string,
  action: ReviewBackupRequest['action'],
) {
  reviewRoute(ctx, actor)
  // The registered owner's VM can already see this receipt in production status.
  // It has no editor grant and cannot request a new Review capture.
  if (
    actor === ctx.actor &&
    action === 'backup-status' &&
    ctx.executor.reviewPeers?.[peer] === actor &&
    !dedicatedReviewPeer(ctx.executor, peer)
  )
    return
  if (fullDirectoryEditor(ctx, actor, peer)) return
  dedicatedSource(ctx.executor, actor, peer)
  const projection = ctx.executor.reviewSources?.[peer]
  if (
    actor === ctx.actor ||
    !projection ||
    typeof projection.checkout !== 'string' ||
    !isAbsolute(projection.checkout) ||
    !commit.test(projection.guestBase) ||
    !commit.test(projection.sourceBase) ||
    !config.reviewProjections.some((row) => row.source === ctx.executor.source)
  )
    throw new ReviewDenied('Invalid Review backup route.')
}

// Use GitHub's per-workflow sequence as the boundary for lost responses.
// A host clock can be ahead of the runner and titles can repeat.
async function reviewWatermark(executor: DispatchExecutor, key: string) {
  const { workflow_runs: runs } = await github(key, reviewRunsPath(executor))
  if (
    !Array.isArray(runs) ||
    !runs.every((run) => Number.isSafeInteger(run?.run_number) && run.run_number > 0)
  )
    throw new Error('Could not confirm the latest Review workflow.')
  return Math.max(0, ...runs.map((run) => run.run_number))
}

async function collectReview(ctx: PairedContext, key: string, log: ReviewLog, recheck: () => void) {
  await observeReview(
    ctx.executor,
    log,
    recheck,
    (path) => github(key, path),
    (id) => workflowEvidence(ctx.executor, key, id, 'worker-evidence'),
  ).catch((error) => {
    if (!(error instanceof ReviewReadUnavailable)) throw error
  })
  recheck()
}

// The existing Review sync collects unfinished runs. A transient read failure
// leaves the intent in place and must not prevent normal workspace refresh.
export async function reconcileReviewDelivery(ctx: PairedContext, recheck: () => void) {
  try {
    if (!hasReviewRun(ctx)) return
    reviewRoute(ctx, ctx.actor)
    await lockedReview(ctx, async (log) => {
      if (log.entries[0]?.status !== 'deploying' && !log.entries[0]?.awaitingIndex) return
      recheck()
      const { key, defaultBranch } = await authorized(
        ctx.root,
        ctx.executor.login,
        ctx.executor.repository,
        ctx.executor.githubTokenFile,
      )
      if (defaultBranch !== ctx.executor.ref) return
      await collectReview(ctx, key, log, recheck)
    })
  } catch {
    // Read-only observation retries on the next status or scheduled sync.
  }
}

export function reviewCandidate(
  log: ReviewLog,
  inputs: ReviewInputs,
  component?: ReviewComponent,
  guestRevision?: string,
): ReviewReceipt {
  const previous = lastSubmission(log.entries, component)
  const at = Date.now()
  return {
    inputs,
    target: inputs.target,
    component,
    guestRevision,
    revision: inputs.revision,
    status: 'pending',
    at,
    before: 0,
    ...(previous?.status === 'verified' &&
      previous.active &&
      previous.revision && { rollback: { version: previous.active, revision: previous.revision } }),
  }
}

/** Both full and filtered guests use the installed Review grant. The executor
 * receives the checked upstream revision, never a caller-selected destination. */
export async function hubPreview(
  ctx: PairedContext,
  actor: string,
  call: ReviewPreviewRequest,
  recheck: () => void,
  peer: string,
) {
  const { executor, project, root } = ctx
  if (
    call.project !== project ||
    call.source !== executor.source ||
    !own(executor.reviewPeers, peer) ||
    executor.reviewPeers?.[peer] !== actor ||
    (call.action !== 'status' && call.action !== 'check' && call.action !== 'preview')
  )
    throw new ReviewDenied('Invalid Review action.')
  const { target, file } = reviewRoute(ctx, actor)
  const { branch, hostname, worker } = target
  const projection = executor.reviewSources?.[peer]
  const component = call.action === 'status' ? undefined : call.component
  if (projection) {
    dedicatedSource(executor, actor, peer)
    if (actor === ctx.actor) throw new ReviewDenied('Invalid dedicated Review actor.')
  }
  const directoryAccess = !!projection || fullDirectoryEditor(ctx, actor, peer)
  if (component && !directoryAccess) throw new ReviewDenied('No Review component access.')
  const source = await authorized(
    root,
    executor.sourceLogin ?? executor.login,
    executor.source,
    file,
  )
  const transport = await authorized(
    root,
    executor.login,
    executor.repository,
    executor.githubTokenFile,
  )
  if (
    source.defaultBranch === branch ||
    !source.defaultBranch ||
    transport.defaultBranch !== executor.ref
  )
    throw new DeploymentError('Invalid Review branch.')
  const tip = () => publishedReview(executor.source, branch, source.key)
  const route = {
    project,
    actor,
    source: executor.source,
    branch,
    worker,
    hostname,
    target: 'review',
  }
  const directory = executor.reviewInspections?.[actor]
  const dryRun = call.action === 'check'
  // Read status and deduplicate before running costly acceptance on a guest.
  // Do not hold the destination lock during acceptance or a live inspection.
  const entries = dryRun
    ? []
    : await lockedReview(ctx, async (log) => {
        await collectReview(ctx, transport.key, log, recheck)
        return log.entries
      })
  const upstream = await tip()
  recheck()
  if (call.action === 'status') {
    const inputs = { ...route, revision: upstream }
    const latest = entries[0]
    const current = lastSubmission(entries)
    const observed =
      directoryAccess && own(executor.reviewInspections, actor) && directory && slug.test(directory)
        ? await directoryStatus(executor, transport.key, inputs, peer, directory, entries)
        : undefined
    recheck()
    // A private release can move traffic outside the ordinary preview journal.
    // Keep legacy receipts only for journal-only projects or a confirmed legacy inspection.
    const live = observed?.release
    const inspection = observed?.inspection
    const legacy =
      !Object.keys(executor.reviewInspections ?? {}).length ||
      (inspection?.state === 'verified' && !live)
    const site =
      live?.site ?? (legacy && current?.status === 'verified' ? deliveryResult(current) : undefined)
    const observedWorker = latest?.component === 'directory' ? live?.directory : live?.site
    const showDelivery =
      latest &&
      (legacy ||
        latest.status !== 'verified' ||
        (observedWorker &&
          latest.active === observedWorker.active &&
          latest.revision === observedWorker.revision &&
          latest.digest === observedWorker.digest))
    return {
      ...inputs,
      state: 'source_verified',
      deployment: site?.revision === upstream ? 'verified' : 'unverified',
      ...(showDelivery && { delivery: deliveryResult(latest) }),
      ...(site && { site }),
      ...(inspection && { inspection }),
    }
  }

  const guestRevision = call.revision
  const action = reviewAction(component)
  const prior = (items: ReviewReceipt[], current: string) => {
    const existing = lastSubmission(items, component)
    if (
      existing &&
      (existing.status === 'verified' || existing.status === 'deploying') &&
      existing.inputs.actor === actor &&
      existing.inputs.action === action &&
      existing.guestRevision === guestRevision &&
      existing.revision === current
    )
      return existingSubmission(executor, existing)
    if (
      items[0]?.awaitingIndex ||
      items.some(
        (e) => e.ambiguous && e.inputs.action === action && e.guestRevision === guestRevision,
      )
    )
      throw new Error('Review submission unconfirmed. Check the workflow before submitting again.')
    if (items[0]?.status === 'deploying')
      throw new ReviewBusy('Check the current Review delivery before submitting.')
  }
  const duplicate = prior(entries, upstream)
  if (duplicate) return { ...route, revision: upstream, guestRevision, component, ...duplicate }

  const recovery =
    !dryRun && ctx.reviewRecovery ? recoverySummary(await ctx.reviewRecovery(recheck)) : undefined
  const validate = (output: ReviewResult) => {
    if (
      output.guestRevision !== guestRevision ||
      !commit.test(output.revision) ||
      (output.baseRevision !== undefined && output.baseRevision !== upstream)
    )
      throw new DeploymentError('Review source verification failed.')
  }
  const submit = (output: ReviewResult, push?: () => Promise<void>) =>
    lockedReview(ctx, async (log) => {
      validate(output)
      recheck()
      await collectReview(ctx, transport.key, log, recheck)
      const { revision } = output
      const current = await tip()
      recheck()
      const existing = prior(log.entries, current)
      if (existing) return { revision: current, ...existing }
      if (current !== upstream) throw new ReviewTipChanged('Review tip changed before submission.')
      const inputs = { ...route, action, revision, version: '' }
      const entry = {
        ...reviewCandidate(log, inputs, component, guestRevision),
        recovery,
        includedRevisions: output.includedRevisions,
      }
      let pushed = false
      log.save(entry)
      try {
        entry.before = await reviewWatermark(executor, transport.key)
        await output.recheckGuest?.()
        recheck()
        if (push) {
          await push()
          pushed = true
          await output.recheckGuest?.()
        }
        if ((await tip()) !== revision) throw new ReviewTipChanged('Review tip changed.')
        recheck()
      } catch (error) {
        log.save({ ...entry, status: error instanceof ReviewTipChanged ? 'conflict' : 'failed' })
        if (pushed)
          throw new Error('Review source changed. Check the latest delivery before retrying.')
        throw error
      }
      return {
        revision,
        ...(await submitReview(executor, log, entry, recheck, () =>
          dispatch(executor, transport.key, inputs),
        )),
      }
    })
  let result: Awaited<ReturnType<typeof submit>> | undefined
  recheck()
  const output = await publishReviewSource({
    project,
    actor,
    useHubPack: actor === ctx.actor || hubReviewPack(executor, peer, actor),
    root,
    peer,
    source: executor.source,
    upstream,
    revision: guestRevision,
    projection,
    dryRun,
    recheck,
    submit: async (candidate, push) => {
      result = await submit(candidate, push)
    },
    withSourceRepo: (use) =>
      withReviewRepo(root, executor.source, file, upstream, dryRun, recheck, use),
  })
  validate(output)
  const receipt = {
    ...route,
    guestRevision,
    component,
    ...(output.baseRevision && { baseRevision: output.baseRevision }),
    ...(output.checkedRevision && { checkedRevision: output.checkedRevision }),
    ...(output.changedPaths && { changedPaths: output.changedPaths }),
  }
  if (dryRun) {
    await output.recheckGuest?.()
    if ((await tip()) !== upstream)
      throw new ReviewTipChanged('Review tip changed during the check.')
    recheck()
    return { ...receipt, revision: output.revision, state: 'dry_run', deployment: 'unverified' }
  }
  // An unchanged tree needs no source push, but still uses the same final
  // tip, guest, route and authority checks as a newly assembled candidate.
  return { ...receipt, ...(result ?? (await submit(output))) }
}

async function requireReviewer(executor: DispatchExecutor, key: string) {
  const env = await github(key, `/repos/${executor.repository}/environments/production`)
  const rules = Array.isArray(env.protection_rules)
    ? env.protection_rules.map(row).filter((rule) => rule.type === 'required_reviewers')
    : []
  const reviewers = rules.length === 1 ? rules[0].reviewers : undefined
  if (
    env.name !== 'production' ||
    !executor.ownerLogin ||
    !Array.isArray(reviewers) ||
    reviewers.length !== 1 ||
    row(reviewers[0]).type !== 'User' ||
    row(row(reviewers[0]).reviewer).login !== executor.ownerLogin
  )
    throw new DeploymentError(
      'Production requires a protected GitHub environment with the owner as sole reviewer.',
    )
}

// Only read the receipt of a separate inspection job. No source checkout or
// build step ever runs in that workflow invocation.
async function inspectionReceipt(
  executor: DispatchExecutor,
  key: string,
  inputs: Record<string, string>,
  { id, url }: Awaited<ReturnType<typeof dispatch>>,
  wait: boolean,
  pinned?: string,
) {
  const base = `/repos/${executor.repository}/actions`
  const path = `${base}/runs/${id}`
  const personal = executor.development?.workflow === executor.workflow
  let observed = false
  // As with first-launch preflight, dispatch can precede run visibility.
  if (wait && inputs.target === 'production') await delay(config.observeIntervalMs)
  for (;;) {
    let run: Record<string, unknown>
    try {
      run = await github(key, path)
    } catch (error) {
      // The creation response can precede visibility on the runs API.
      if (
        !(error instanceof MissingReference) ||
        (!personal && inputs.target !== 'production') ||
        observed ||
        !wait
      )
        throw error
      observed = true
      await delay(config.observeIntervalMs)
      continue
    }
    observed = true
    if (
      run.id !== id ||
      run.head_branch !== executor.ref ||
      run.event !== 'workflow_dispatch' ||
      run.path !== `.github/workflows/${executor.workflow}` ||
      run.run_attempt !== 1 ||
      (pinned && run.head_sha !== pinned) ||
      ((personal || pinned || inputs.action === 'directory-inspect') &&
        run.status === 'completed' &&
        !matchingInputs(executor, inputs, run))
    )
      throw new DeploymentError('Unexpected GitHub inspection run.')
    if (run.status === 'completed') {
      if (wait && inputs.target === 'production' && run.conclusion !== 'success')
        return { state: 'failed' }
      if (run.conclusion !== 'success')
        throw new DeploymentError(`The Worker inspection failed. ${url}`)
      break
    }
    if (!['queued', 'in_progress', 'requested', 'pending', 'waiting'].includes(String(run.status)))
      throw new DeploymentError(`The Worker inspection could not complete. ${url}`)
    if (!wait) return null
    await delay(config.observeIntervalMs)
  }
  const data = await workflowEvidence(executor, key, id, 'worker-evidence')
  if (
    data.run !== String(id) ||
    data.target !== inputs.target ||
    data.actor !== inputs.actor ||
    data.action !== inputs.action ||
    data.revision !== inputs.revision ||
    data.version !== inputs.version ||
    data.worker !== inputs.worker ||
    data.hostname !== inputs.hostname ||
    data.project !== inputs.project ||
    data.branch !== inputs.branch ||
    data.source !== executor.source ||
    typeof data.active !== 'string' ||
    !versionId.test(data.active)
  )
    throw new DeploymentError('Worker evidence does not match the requested deployment.')
  return data
}

async function workflowEvidence(
  executor: DispatchExecutor,
  key: string,
  id: number,
  name: 'worker-evidence' | 'first-launch-evidence',
) {
  const base = `/repos/${executor.repository}/actions`
  const { artifacts, total_count: total } = await github(key, `${base}/runs/${id}/artifacts`)
  // Staging also uploads the two build products. Only the named receipt
  // proves delivery, and we must see the whole listing to exclude duplicates.
  const matches =
    Array.isArray(artifacts) && (total === undefined || total === artifacts.length)
      ? artifacts.filter((artifact) => row(artifact).name === name)
      : []
  if (matches.length !== 1) throw new DeploymentError('No unique Worker inspection receipt.')
  const receipt = row(matches[0])
  if (
    receipt.name !== name ||
    receipt.expired !== false ||
    !Number.isSafeInteger(receipt.id) ||
    row(receipt.workflow_run).id !== id
  )
    throw new DeploymentError('Invalid Worker receipt.')
  const archive = await fetch(`${config.githubApi}${base}/artifacts/${receipt.id}/zip`, {
    headers: { authorization: `Bearer ${key}`, 'x-github-api-version': config.githubVersion },
  })
  if (archive.status === 429 || archive.status >= 500 || archive.status === 404)
    throw new ReviewReadUnavailable('The workflow receipt is not available yet.')
  const bytes = Buffer.from(await archive.arrayBuffer())
  if (
    !archive.ok ||
    receipt.digest !== `sha256:${createHash('sha256').update(bytes).digest('hex')}`
  )
    throw new DeploymentError('Worker receipt digest mismatch.')
  const read = spawnSync(
    'python3',
    [
      '-I',
      '-c',
      'import io,sys,zipfile; sys.stdout.buffer.write(zipfile.ZipFile(io.BytesIO(sys.stdin.buffer.read())).read(sys.argv[1]))',
      name === 'worker-evidence' ? 'evidence.json' : 'first-launch.json',
    ],
    { input: bytes, encoding: 'utf8', env: { PATH: process.env.PATH } },
  )
  if (read.status !== 0) throw new DeploymentError('Could not read Worker evidence.')
  return row(JSON.parse(read.stdout))
}

/** Narrow capability for the owner hub. No credentials or caller-selected GitHub routes leave this module. */
export async function firstLaunchTransport(ctx: PairedContext, deliveryRevision: string) {
  const target = productionTarget(ctx, ctx.actor)
  const executor = { ...ctx.executor, workflow: 'first-launch.yml' }
  if (
    ctx.project !== 'seeyousunday' ||
    ctx.actor !== 'elias' ||
    target.hostname !== 'seeyousunday.com' ||
    target.worker !== 'seeyousunday-production' ||
    executor.repository !== firstLaunchExecutor.repository ||
    executor.ref !== firstLaunchExecutor.ref ||
    executor.login !== firstLaunchExecutor.login ||
    !commit.test(deliveryRevision)
  )
    throw new DeploymentError('No first launch executor configured.')
  const { key, defaultBranch } = await authorized(
    ctx.root,
    executor.login,
    executor.repository,
    executor.githubTokenFile,
  )
  const verify = async () => {
    if (
      defaultBranch !== executor.ref ||
      publishedRevision(await firstLaunchRef(), executor.ref) !== deliveryRevision
    )
      throw new DeploymentError('First launch executor changed.')
  }
  await verify()
  const base = `/repos/${executor.repository}/actions`
  return {
    verify,
    submit: (inputs: Record<string, string>) => dispatch(executor, key, inputs),
    status: (id: number) => github(key, `${base}/runs/${id}`),
    recent: () =>
      github(
        key,
        `${base}/workflows/${executor.workflow}/runs?event=workflow_dispatch&branch=main&head_sha=${deliveryRevision}`,
      ),
    evidence: (id: number) => workflowEvidence(executor, key, id, 'first-launch-evidence'),
  }
}

// The executor checks both live versions against the staged release. A later
// independent preview needs its own verified build in the ordinary journal.
function inspectedReviewRelease(data: Record<string, unknown>, entries: ReviewReceipt[]) {
  const { activeDatabase, stageBuild } = data
  if (!['activeDatabase', 'stageBuild', 'site', 'directory'].some((key) => own(data, key))) return
  const invalid = new DeploymentError('Invalid Review release evidence.')
  if (
    activeDatabase !== 'master' ||
    typeof stageBuild !== 'string' ||
    !/^[1-9][0-9]*$/.test(stageBuild)
  )
    throw invalid
  const snapshot = (component?: 'directory') => {
    const { version, revision, sha256, build } = row(data[component ?? 'site'])
    if (
      typeof version !== 'string' ||
      !versionId.test(version) ||
      typeof revision !== 'string' ||
      !commit.test(revision) ||
      typeof sha256 !== 'string' ||
      !digest.test(sha256) ||
      typeof build !== 'string' ||
      !/^[1-9][0-9]*$/.test(build)
    )
      throw invalid
    if (build !== stageBuild) {
      const prior = lastSubmission(entries, component)
      if (
        prior?.status !== 'verified' ||
        prior.active !== version ||
        prior.revision !== revision ||
        prior.digest !== sha256 ||
        String(prior.run) !== build
      )
        throw invalid
    }
    return { active: version, revision, digest: sha256, build }
  }
  const site = snapshot()
  const directory = snapshot('directory')
  if (
    directory.active !== data.active ||
    site.active === directory.active ||
    (site.build === directory.build && site.revision !== directory.revision)
  )
    throw invalid
  return {
    directory,
    inspection: { activeDatabase, stageBuild, revision: directory.revision },
    site: { target: 'review', status: 'verified', ...site },
  }
}

// A private Actions run can outlast the Fleet request. Keep only its public
// handle between calls. Reauthorize the peer and resolve the tip on every read.
const pendingInspections = new Map<
  string,
  { revision: string; task: ReturnType<typeof dispatch> }
>()

async function directoryStatus(
  executor: DispatchExecutor,
  key: string,
  target: Record<string, string>,
  peer: string,
  worker: string,
  entries: ReviewReceipt[],
) {
  const inputs = { ...target, action: 'directory-inspect', version: '' }
  const route = JSON.stringify([
    executor.repository,
    executor.workflow,
    executor.ref,
    peer,
    worker,
    target.project,
    target.actor,
    target.source,
    target.hostname,
    target.worker,
  ])
  const previous = pendingInspections.get(route)
  const current =
    previous?.revision === target.revision
      ? previous
      : { revision: target.revision, task: dispatch(executor, key, inputs) }
  if (current !== previous) pendingInspections.set(route, current)
  let pending = false
  const collectLater = (run: number) => {
    pending = true
    return {
      inspection: {
        state: 'pending',
        run,
        next: 'Repeat delivery status to collect this inspection.',
      },
    }
  }
  let id: number | undefined
  try {
    const run = await current.task
    id = run.id
    // Dispatch confirms the exact run before it is necessarily visible to GET.
    // Collect only on a subsequent status request, using that same handle.
    if (current !== previous) return collectLater(id)
    const data = await inspectionReceipt(executor, key, inputs, run, false)
    if (!data) return collectLater(id)
    if (
      data.state !== 'inspected' ||
      data.directoryWorker !== worker ||
      typeof data.observedAt !== 'string' ||
      !Number.isFinite(Date.parse(data.observedAt))
    )
      throw new DeploymentError('Invalid Review inspection.')
    const count = (value: unknown) => {
      if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0)
        throw new DeploymentError('Invalid Review count.')
      return value
    }
    const national = row(data.national)
    const release = inspectedReviewRelease(data, entries)
    return {
      release,
      inspection: {
        state: 'verified',
        run: run.id,
        worker,
        version: data.active,
        observedAt: new Date(data.observedAt).toISOString(),
        listings: count(national.listings),
        counties: count(national.counties),
        editionTotal: count(national.editionTotal),
        accounts: count(row(data.accounts).accounts),
        ...release?.inspection,
      },
    }
  } catch (error) {
    if (id !== undefined && error instanceof ReviewReadUnavailable) return collectLater(id)
    return {
      inspection: {
        state: 'unavailable',
        run: id,
        next: 'Check the private Review inspection with the maintainer.',
      },
    }
  } finally {
    if (!pending && pendingInspections.get(route) === current) pendingInspections.delete(route)
  }
}

async function inspect(executor: DispatchExecutor, key: string, inputs: Record<string, string>) {
  const run = await dispatch(executor, key, inputs)
  const data = await inspectionReceipt(executor, key, inputs, run, true)
  if (!data || !Array.isArray(data.versions)) throw new DeploymentError('Missing Worker versions.')
  const versions = data.versions.map((entry: unknown) => {
    const { version, revision, sha256, created } = row(entry)
    if (
      typeof version !== 'string' ||
      !versionId.test(version) ||
      (revision !== null && (typeof revision !== 'string' || !commit.test(revision))) ||
      (sha256 !== null && (typeof sha256 !== 'string' || !digest.test(sha256))) ||
      typeof created !== 'string' ||
      !Number.isFinite(Date.parse(created))
    )
      throw new DeploymentError('Invalid Worker version evidence.')
    return { version, revision, sha256, created: new Date(created).toISOString() }
  })
  const active = versions.find((item) => item.version === data.active)
  if (!active || new Set(versions.map((item) => item.version)).size !== versions.length)
    throw new DeploymentError('Active Worker version is missing or ambiguous.')
  const huntPreview =
    executor.development?.workflow === executor.workflow &&
    inputs.action === 'inspect' &&
    inputs.actor === 'hunt' &&
    inputs.target === 'hunt'
  return {
    active,
    versions,
    url: run.url,
    ...(huntPreview && {
      activeDatabase: data.activeDatabase,
      databaseTransitionState: data.databaseTransitionState,
    }),
  }
}

// Keep both credentials inside the trusted transport. The development
// workflow can target only the caller's installed, non-push personal route.
export async function developmentTransport(ctx: PairedContext, recheck: () => void) {
  const { executor, project, actor, root } = ctx
  let target: ReturnType<typeof targetFor>
  let review: ReturnType<typeof targetFor>
  try {
    target = targetFor(ctx, actor)
    review = targetFor(ctx, 'review')
  } catch {
    throw new ReviewDenied('No private personal preview route is configured.')
  }
  const file = executor.sourceTokenFile
  if (
    !file ||
    !executor.development ||
    executor.development.workflow !== executor.workflow ||
    executor.production?.workflow === executor.workflow ||
    executor.production?.worker === target.worker ||
    (executor.production && executor.production.worker + '-directory' === target.worker) ||
    executor.production?.hostname === target.hostname ||
    executor.production?.branch === target.branch ||
    Object.values(executor.reviewInspections ?? {}).includes(target.worker) ||
    target.workflowSha256 ||
    review.workflowSha256
  )
    throw new ReviewDenied('No private personal preview route is configured.')
  const { branch, worker, hostname } = target
  const route = { project, source: executor.source, actor, target: actor, branch, worker, hostname }
  const { key, defaultBranch } = await authorized(
    root,
    executor.login,
    executor.repository,
    executor.githubTokenFile,
  )
  if (defaultBranch !== executor.ref) throw new ReviewDenied('Use the trusted delivery workflow.')
  recheck()
  return {
    route,
    collect: (log: ReviewLog) => collectReview(ctx, key, log, recheck),
    inspect: () =>
      inspect(executor, key, { ...route, action: 'inspect', revision: '', version: '' }),
    watermark: () => reviewWatermark(executor, key),
    submit: ({ action, revision, version }: ReviewInputs) =>
      dispatch(executor, key, { ...route, action, revision, version }),
    async source() {
      const auth = await authorized(
        root,
        executor.sourceLogin ?? executor.login,
        executor.source,
        file,
      )
      if (!auth.defaultBranch || [branch, review.branch].includes(String(auth.defaultBranch)))
        throw new ReviewDenied('Use a non-default personal preview branch.')
      recheck()
      return {
        file,
        reviewTip: () => publishedReview(executor.source, review.branch, auth.key),
        // A first personal deployment can create its own ref. The source
        // transport also verifies absence and uses a compare-and-swap push.
        tip: async () => {
          try {
            return await publishedReview(executor.source, branch, auth.key)
          } catch (error) {
            if (error instanceof MissingReference) return ''
            throw error
          }
        },
      }
    },
  }
}

// The owner's CLI and Fleet requests share exactly the same Review journal.
// The registered path stays stable even when the CLI selects a worktree.
async function ownerReview(ctx: PairedContext, action: string, version?: string, dryRun = false) {
  const { executor, project, root, actor } = ctx
  const target = targetFor(ctx, 'review')
  const { branch, worker, hostname } = target
  const route = {
    project,
    actor,
    target: 'review',
    source: executor.source,
    branch,
    worker,
    hostname,
  }
  const recheck = ctx.recheck ?? (() => {})
  const requested = action === 'preview' ? checkedPreview(root, target, executor.source) : undefined
  recheck()
  const { key, defaultBranch } = await authorized(
    root,
    executor.login,
    executor.repository,
    executor.githubTokenFile,
  )
  if (defaultBranch !== executor.ref)
    throw new DeploymentError('Use the trusted delivery workflow.')
  recheck()
  if (requested) {
    const tip = await reviewReader(ctx)
    const upstream = await tip()
    const { file } = reviewRoute(ctx, actor)
    const exact = () => {
      recheck()
      if (checkedPreview(root, target, executor.source) !== requested)
        throw new ReviewTipChanged('The checked Review checkout changed.')
    }
    const existing = (log: ReviewLog, current: string) => {
      const prior = lastSubmission(log.entries)
      if (
        prior &&
        prior.inputs.actor === actor &&
        prior.inputs.action === 'preview' &&
        prior.guestRevision === requested &&
        prior.revision === current &&
        ['verified', 'deploying'].includes(prior.status)
      )
        return { ...route, revision: current, ...existingSubmission(executor, prior) }
      if (
        log.entries[0]?.status === 'deploying' ||
        log.entries[0]?.awaitingIndex ||
        log.entries.some((e) => e.ambiguous && !e.component && e.guestRevision === requested)
      )
        throw new ReviewBusy('Check the current Review delivery before submitting.')
    }
    exact()
    if (!dryRun) {
      const prior = await lockedReview(ctx, async (log) => {
        await collectReview(ctx, key, log, recheck)
        return existing(log, upstream)
      })
      if (prior) return prior
    }
    const recovery =
      !dryRun && ctx.reviewRecovery ? recoverySummary(await ctx.reviewRecovery(recheck)) : undefined
    const finish = async (
      revision: string,
      push?: () => Promise<void>,
      includedRevisions?: string[],
    ) => {
      exact()
      if (dryRun) {
        await push?.()
        if ((await tip()) !== upstream)
          throw new ReviewTipChanged('Review changed during the check.')
        exact()
        return { ...route, revision, upstream, state: 'dry_run', recovery }
      }
      return lockedReview(ctx, async (log) => {
        await collectReview(ctx, key, log, recheck)
        const current = await tip()
        const prior = existing(log, current)
        if (prior) return prior
        const inputs = { ...route, action, revision, version: '' }
        const entry = {
          ...reviewCandidate(log, inputs, undefined, requested),
          recovery,
          includedRevisions,
        }
        try {
          if (current !== upstream) throw new ReviewTipChanged('Review changed during checks.')
          entry.before = await reviewWatermark(executor, key)
          exact()
          log.save(entry)
          await push?.()
          if ((await tip()) !== revision)
            throw new ReviewTipChanged('Review changed before dispatch.')
          exact()
        } catch (error) {
          log.save({ ...entry, status: error instanceof ReviewTipChanged ? 'conflict' : 'failed' })
          throw error
        }
        return {
          ...route,
          revision,
          ...(await submitReview(executor, log, entry, recheck, () =>
            dispatch(executor, key, inputs),
          )),
        }
      })
    }
    if (requested === upstream) return finish(requested)
    return withReviewRepo(root, executor.source, file, upstream, dryRun, exact, async (repo) => {
      let candidate: string
      try {
        candidate = await ownerCandidate(root, executor.source, repo, upstream, requested)
      } catch (error) {
        if (!dryRun && error instanceof ReviewTipChanged)
          await lockedReview(ctx, async (log) => {
            const latest = log.entries[0]
            if (latest?.status !== 'deploying' && !latest?.awaitingIndex && !latest?.ambiguous)
              log.save({
                ...reviewCandidate(log, { ...route, action, revision: requested, version: '' }),
                status: 'conflict',
              })
          })
        throw error
      }
      const included = repo
        .git(['rev-list', '--reverse', upstream + '..' + requested])
        .trim()
        .split('\n')
        .filter(Boolean)
      if (!included.every((id) => commit.test(id)))
        throw new DeploymentError('Could not confirm submitted revisions.')
      return finish(
        candidate,
        async () => repo.push(candidate, upstream, dryRun, requested),
        included,
      )
    })
  }
  if (dryRun) throw new DeploymentError('Select a checked Review preview for a dry run.')
  const evidence = await inspect(executor, key, {
    ...route,
    action: 'inspect',
    revision: '',
    version: '',
  })
  if (evidence && (action === 'status' || action === 'history')) {
    const latest = await lockedReview(ctx, async (log) => {
      await collectReview(ctx, key, log, recheck)
      return log.entries.find((e) => !e.component)
    })
    return {
      ...route,
      state: 'observed',
      active: evidence.active,
      url: evidence.url,
      ...(latest && { delivery: deliveryResult(latest) }),
      ...(action === 'history' && { versions: evidence.versions }),
    }
  }
  return lockedReview(ctx, async (log) => {
    await collectReview(ctx, key, log, recheck)
    const latest = log.entries[0]
    if (
      latest?.awaitingIndex ||
      (latest?.ambiguous && latest.inputs.action === action && latest.inputs.version === version)
    )
      throw new DeploymentError(
        'Review submission unconfirmed. Check the workflow before submitting again.',
      )
    if (latest?.status === 'deploying') {
      if (
        latest.inputs.action === action &&
        latest.inputs.actor === actor &&
        latest.inputs.version === version
      )
        return { ...route, revision: latest.revision, ...existingSubmission(executor, latest) }
      throw new ReviewBusy(
        'Review delivery is in progress. Check delivery status before submitting.',
      )
    }
    const choice = evidence.versions.find((item) => item.version === version)
    if (action !== 'rollback' || !choice?.revision || !choice.sha256)
      throw new DeploymentError('No single verified version on this Worker matches the request.')
    const inputs = { ...route, action, revision: choice.revision, version: choice.version }
    const candidate = reviewCandidate(log, inputs)
    candidate.before = await reviewWatermark(executor, key)
    if (evidence.active.revision && evidence.active.sha256)
      candidate.rollback = { revision: evidence.active.revision, version: evidence.active.version }
    return {
      ...route,
      revision: choice.revision,
      version,
      ...(await submitReview(executor, log, candidate, recheck, () =>
        dispatch(executor, key, inputs),
      )),
    }
  })
}

// Owner CLI only. Prepare the common build before the first personal Worker
// exists. No Fleet action, Actions dispatch, or site delivery receipt.
async function initialPreviewSource(ctx: DeployContext, name: string, dryRun: boolean) {
  const { root, project, actor, executor, recheck } = ctx
  if (
    !recheck ||
    executor.sourceGithubCli ||
    (executor.ownerLogin !== undefined && executor.ownerLogin !== executor.login) ||
    executor.development?.workflow !== 'development.yml' ||
    executor.development.workflow === executor.workflow ||
    !executor.sourceTokenFile ||
    !executor.reviewPeers ||
    ['production', 'mine'].includes(name) ||
    (name !== 'review' && name !== actor && !Object.values(executor.reviewPeers).includes(name))
  )
    throw new ReviewDenied('Use the owner hub and a configured private preview destination.')
  const { source, sourceTokenFile } = executor
  const { branch, workflowSha256 } = targetFor(ctx, name)
  if (workflowSha256 || executor.targets.review?.workflowSha256)
    throw new ReviewDenied('The initial source must have no push workflow.')
  const task = checkedTaskPreview(root, source, actor)
  const { revision } = task
  const check = () => {
    recheck()
    const current = checkedTaskPreview(root, source, actor)
    if (current.revision !== revision || current.branch !== task.branch)
      throw new ReviewTipChanged('The selected source task changed.')
  }
  recheck()
  const owner = await authorized(
    root,
    executor.login,
    executor.repository,
    executor.githubTokenFile,
  )
  if (owner.defaultBranch !== executor.ref)
    throw new ReviewDenied('Check the trusted delivery repository.')
  const hub = { ...ctx, executor }
  const tip = await reviewReader(hub, branch)
  const shared = name === 'review'
  return lockedReview(hub, async ({ entries }) => {
    if (entries[0]?.status === 'deploying' || entries[0]?.awaitingIndex)
      throw new ReviewBusy('Check the current Review delivery before preparing the source.')
    const reviewRevision = await tip()
    const upstream = shared ? reviewRevision : ''
    if (!shared && revision !== reviewRevision)
      throw new ReviewTipChanged('Create personal source from the checked current Review revision.')
    check()
    return withReviewRepo(
      root,
      source,
      sourceTokenFile,
      upstream,
      dryRun,
      check,
      async (repo) => {
        if (shared && repo.git(['show', '-s', '--format=%P', revision]).trim() !== reviewRevision)
          throw new ReviewTipChanged('Check a single task commit directly on current Review.')
        if (repo.git(['ls-tree', '-rz', reviewRevision, '--', '.github/workflows']))
          throw new ReviewDenied('The shared base contains a workflow.')
        checkPreviewBuild((...args) => repo.git(args), source, 'preview/review', revision, true)
        await repo.push(revision, upstream, dryRun)
        return {
          project,
          actor,
          source,
          target: name,
          branch,
          revision,
          reviewRevision,
          state: dryRun ? 'dry_run' : 'source_verified',
          deployment: 'unchanged',
        }
      },
      shared ? 'preview/review' : { actor: name, reviewRevision },
    )
  })
}

async function deploy(argv: string[], ctx: DeployContext) {
  const [action, ...args] = argv
  const { values, tokens } = parseArgs({
    args,
    tokens: true,
    options: {
      target: { type: 'string' },
      version: { type: 'string' },
      revision: { type: 'string' },
      'dry-run': { type: 'boolean' },
      json: { type: 'boolean' },
    },
  })
  if (action === 'source') {
    if (
      !values.target ||
      Object.keys(values).length !== tokens.length ||
      values.version !== undefined ||
      values.revision !== undefined
    )
      throw new DeploymentError('Use delivery source --target review|OWNER [--dry-run].')
    return initialPreviewSource(ctx, values.target, !!values['dry-run'])
  }
  if (
    Object.keys(values).length !== tokens.filter((token) => token.kind === 'option').length ||
    !['preview', 'production', 'rollback', 'status', 'history'].includes(action) ||
    (values['dry-run'] && (action !== 'preview' || values.target !== 'review')) ||
    (action === 'preview' && !['mine', 'review'].includes(values.target ?? '')) ||
    (action === 'production'
      ? values.target !== undefined || !commit.test(values.revision ?? '')
      : values.revision !== undefined) ||
    (action === 'rollback' ? !versionId.test(values.version ?? '') : values.version !== undefined)
  )
    throw new DeploymentError(
      'Use st delivery preview --target mine|review, status, history, rollback --version ID, or production --revision SHA.',
    )
  const selected = action === 'production' ? 'production' : (values.target ?? 'mine')
  if (!['mine', 'review', 'production'].includes(selected))
    throw new DeploymentError('Unknown deployment target.')
  const { project, actor, root, executor } = ctx
  const name = selected === 'mine' ? actor : selected
  // Source-only guests normally have no Review entry. Validate their own policy
  // before giving guidance, without inventing a Worker or calling an executor.
  if (executor?.sourceGithubCli && selected === 'review') {
    targetFor(ctx, actor)
    const next = `Ask the project owner to verify Review with st -P ${project} delivery status --target review on the authorized hub. This starts a GitHub Actions inspection.`
    if (action !== 'status')
      throw new DeploymentError(`This guest has no private Review executor. ${next}`)
    return {
      project,
      actor,
      target: name,
      state: 'owner_hub_required',
      deployment: 'unverified',
      next,
    }
  }
  const target = targetFor(ctx, name)
  const { branch, worker, hostname } = target
  const inputs = { project, actor, target: name, source: executor.source, branch, worker, hostname }
  if (
    executor.sourceGithubCli &&
    (!['preview', 'status'].includes(action) || selected !== 'mine' || !target.workflowSha256)
  )
    throw new DeploymentError('This GitHub CLI connection only supports your pinned preview.')
  if (executor.sourceGithubCli && action === 'status')
    return {
      ...inputs,
      ...previewSourceStatus(target, executor.source, executor.sourceLogin),
      state: 'source_on_remote',
      deployment: 'unverified',
      next: 'Source and workflow checks do not verify live traffic. Ask the project owner to verify this preview with the private executor.',
    }
  if (name === 'review' && !executor.sourceGithubCli && !target.workflowSha256)
    return ownerReview({ ...ctx, executor }, action, values.version, values['dry-run'])
  if (values['dry-run']) throw new DeploymentError('No private Review executor configured.')
  const sha = action === 'preview' ? checkedPreview(root, target, executor.source) : null
  if (sha && executor.sourceTokenFile) {
    const route = await authorized(
      root,
      executor.sourceLogin ?? executor.login,
      executor.source,
      executor.sourceTokenFile,
    )
    if (typeof route.defaultBranch !== 'string' || route.defaultBranch === branch)
      throw new DeploymentError('Refusing to push a default branch through the preview route.')
    pushPreview(root, target, sha, executor.source, executor.sourceTokenFile)
  }
  if (sha && target.workflowSha256) {
    if (executor.sourceGithubCli)
      pushPreview(root, target, sha, executor.source, { login: executor.sourceLogin })
    else if (!executor.sourceTokenFile)
      throw new DeploymentError('This push-triggered preview needs its project GitHub connection.')
    return {
      ...inputs,
      revision: sha,
      state: 'source_on_remote',
      url: `https://github.com/${executor.source}/actions?query=branch%3A${encodeURIComponent(branch)}`,
    }
  }
  if (executor.sourceGithubCli) throw new DeploymentError('No private executor configured.')
  const { key, defaultBranch } = await authorized(
    root,
    executor.login,
    executor.repository,
    executor.githubTokenFile,
  )
  if (defaultBranch !== executor.ref)
    throw new DeploymentError('The trusted executor must run from its default branch.')
  if (sha) {
    const run = await dispatch(executor, key, { ...inputs, action, revision: sha, version: '' })
    return { ...inputs, revision: sha, state: 'submitted', run }
  }
  if (name === 'production' && (action === 'production' || action === 'rollback'))
    await requireReviewer(executor, key)
  let evidence = await inspect(executor, key, {
    ...inputs,
    action: 'inspect',
    revision: '',
    version: '',
  })
  if (action === 'status' || action === 'history')
    return {
      ...inputs,
      state: 'observed',
      active: evidence.active,
      url: evidence.url,
      ...(action === 'history' ? { versions: evidence.versions } : {}),
    }
  if (
    action === 'production' &&
    executor.stageFromReview === true &&
    !evidence.versions.some((item) => item.revision === values.revision)
  ) {
    const review = targetFor(ctx, 'review')
    const live = await inspect(executor, key, {
      ...inputs,
      target: 'review',
      worker: review.worker,
      hostname: review.hostname,
      branch: review.branch,
      action: 'inspect',
      revision: '',
      version: '',
    })
    if (live.active.revision !== values.revision || !live.active.sha256)
      throw new DeploymentError('Only the exact active review build can be staged for production.')
    const staged = await inspect(executor, key, {
      ...inputs,
      action: 'stage',
      revision: live.active.revision,
      version: live.active.version,
    })
    if (
      staged.active.version !== evidence.active.version ||
      !staged.versions.some(
        (candidate) =>
          candidate.revision === live.active.revision && candidate.sha256 === live.active.sha256,
      )
    )
      throw new DeploymentError(
        'Staging could not verify the artifact and unchanged production traffic.',
      )
    evidence = staged
  }
  const choices = evidence.versions.filter((item) =>
    action === 'production' ? item.revision === values.revision : item.version === values.version,
  )
  if (
    choices.length !== 1 ||
    !choices[0].revision ||
    (!choices[0].sha256 && !target.workflowSha256)
  )
    throw new DeploymentError('No single verified version on this Worker matches the request.')
  const { revision, version } = choices[0]
  const run = await dispatch(executor, key, { ...inputs, action, revision, version })
  return {
    ...inputs,
    revision,
    version,
    state: name === 'production' ? 'owner_review_required' : 'submitted',
    run,
  }
}

export async function deployCli(argv: string[], ctx: DeployContext): Promise<number> {
  try {
    const result = await deploy(argv, ctx)
    ;(ctx.out ?? console.log)(JSON.stringify(result))
    // Even successful CI is not a verified deployment. Fail closed for scripts.
    if (
      'delivery' in result &&
      ['failed', 'unverified', 'conflict'].includes(String(result.delivery?.status))
    )
      return 1
    return 'deployment' in result && result.deployment === 'unverified' ? 1 : 0
  } catch (error) {
    ;(ctx.err ?? console.error)(
      error instanceof DeploymentError
        ? error.message
        : 'Deployment could not be verified. Check arguments, installed policy, project credentials and connectivity.',
    )
    return 1
  }
}

// The paired site workflow is explicitly provisioned in the owner policy.
// It never reuses the main-branch promotion path or any Review destination.
type PairedContext = DeployContext & { executor: DispatchExecutor }
export function productionTarget(ctx: PairedContext, actor: string, peer?: string) {
  const { executor } = ctx
  const target = executor.production
  if (
    !validExecutor(executor) ||
    !executor.sourceTokenFile ||
    !target ||
    target.branch !== 'release/public' ||
    !/^[\w.-]+\.ya?ml$/.test(target.workflow) ||
    target.workflow === executor.workflow ||
    !slug.test(target.worker) ||
    !/^(?:[a-z0-9][a-z0-9-]*\.)+[a-z]+$/.test(target.hostname) ||
    Object.values(executor.targets).some(
      (t) =>
        t.worker === target.worker || t.hostname === target.hostname || t.branch === target.branch,
    ) ||
    !Array.isArray(target.actors) ||
    !target.actors.includes(actor) ||
    !slug.test(actor) ||
    (peer !== undefined
      ? !(
          executor.reviewPeers &&
          own(executor.reviewPeers, peer) &&
          executor.reviewPeers[peer] === actor &&
          own(target.sources, peer) &&
          isAbsolute(target.sources[peer].checkout)
        )
      : actor !== ctx.actor)
  )
    throw new DeploymentError('No production route for this member and machine.')
  return target
}

export async function productionReader(ctx: PairedContext) {
  const { root, executor } = ctx
  const target = productionTarget(ctx, ctx.actor)
  const source = await authorized(
    root,
    executor.sourceLogin ?? executor.login,
    executor.source,
    executor.sourceTokenFile!,
  )
  if (!source.defaultBranch || source.defaultBranch === target.branch)
    throw new DeploymentError('Invalid production source.')
  return () => publishedReview(executor.source, target.branch, source.key)
}

export type ProductionAction =
  | 'source'
  | 'inspect'
  | 'check'
  | 'stage'
  | 'production'
  | 'rollback'
  | 'schema'
  | 'backup'
  | 'backup-status'
export type ProductionRequest = {
  op: 'production-delivery'
  project: string
  source: string
  action: ProductionAction
  revision?: string
  version?: string
  run?: number
}

export async function productionDelivery(
  ctx: PairedContext,
  actor: string,
  peer: string | undefined,
  call: ProductionRequest,
  recheck: () => void,
  privateLaunch?: {
    // Supplied only by the owner hub, never a field of a guest request.
    beforePublish?: () => void
    observe?: { deliveryRevision: string; ticket: number }
  },
) {
  const { root, executor, project } = ctx
  const target = productionTarget(ctx, actor, peer)
  const { branch, worker, hostname, workflow } = target
  if (
    call.project !== project ||
    call.source !== executor.source ||
    call.action === 'backup' ||
    call.action === 'backup-status'
  )
    throw new DeploymentError('Incorrect production route.')
  const observe = privateLaunch?.observe
  if (
    observe &&
    (target.live !== false ||
      project !== 'seeyousunday' ||
      call.action !== 'production' ||
      !commit.test(observe.deliveryRevision) ||
      !Number.isSafeInteger(observe.ticket) ||
      observe.ticket < 1)
  )
    throw new DeploymentError('Invalid private Launch observation.')
  if (
    !call.run &&
    ['production', 'rollback', 'schema'].includes(call.action) &&
    target.live !== true &&
    !(
      target.live === false &&
      project === 'seeyousunday' &&
      call.action === 'production' &&
      (privateLaunch?.beforePublish || observe)
    )
  )
    throw new DeploymentError(
      'Public release is pending approval. Production staging and tests are available.',
    )
  const publisher = { ...executor, workflow }
  const { key, defaultBranch } = await authorized(
    root,
    executor.login,
    executor.repository,
    executor.githubTokenFile,
  )
  if (defaultBranch !== executor.ref)
    throw new DeploymentError('Use the trusted delivery workflow.')
  let revision = call.revision ?? ''
  const version = call.version ?? ''
  const route = {
    project,
    actor,
    source: executor.source,
    branch,
    worker,
    hostname,
    target: 'production',
    action: call.action,
    version,
  }
  if (call.run || observe) {
    let id = call.run
    if (!id && observe) {
      // A hub restart may interrupt the dispatch response. Never submit again.
      const { workflow_runs } = await github(
        key,
        `/repos/${executor.repository}/actions/workflows/${workflow}/runs?event=workflow_dispatch&branch=main&head_sha=${observe.deliveryRevision}`,
      )
      const matches = Array.isArray(workflow_runs)
        ? workflow_runs.filter(
            (item) =>
              item.id > observe.ticket &&
              item.head_sha === observe.deliveryRevision &&
              matchingInputs(publisher, { ...route, revision }, item),
          )
        : []
      if (matches.length === 1) id = matches[0].id
    }
    if (!id || (observe && id <= observe.ticket))
      throw new DeploymentError('No unique private activation receipt.')
    const run = {
      id,
      url: `https://github.com/${executor.repository}/actions/runs/${id}`,
    }
    const data = await inspectionReceipt(
      publisher,
      key,
      { ...route, revision },
      run,
      !!observe,
      observe?.deliveryRevision,
    )
    recheck()
    if (!data) return { ...route, revision, run: id, state: 'pending' }
    if (observe && data.state === 'failed') return { ...route, revision, run: id, state: 'failed' }
    const directory = row(data.directory)
    if (
      typeof directory.active !== 'string' ||
      !versionId.test(directory.active) ||
      data.directoryWorker !== worker + '-directory' ||
      !['inspected', 'verified', 'staged', 'published', 'rolled-back', 'schema'].includes(
        String(data.state),
      )
    )
      throw new DeploymentError('No verified production pair in the delivery receipt.')
    // Only the trusted private executor can produce this artifact. Do not
    // relay its raw log, step outputs, account identifiers or authentication.
    const { state, observedAt, active, versions, pairs, candidate, checks, databases } = data
    return {
      ...route,
      revision,
      state,
      observedAt,
      active,
      versions,
      pairs,
      candidate,
      checks,
      databases,
      directory: { active: directory.active, versions: directory.versions },
      run: id,
    }
  }
  const file = executor.sourceTokenFile!
  const source = await authorized(
    root,
    executor.sourceLogin ?? executor.login,
    executor.source,
    file,
  )
  if (!source.defaultBranch || source.defaultBranch === branch)
    throw new DeploymentError('Unexpected default branch.')
  let localRevision: string | undefined
  if (call.action === 'source' || call.action === 'stage' || call.action === 'check') {
    if (!commit.test(revision)) throw new DeploymentError('Select the exact production checkout.')
    localRevision = revision
    if (peer) {
      const upstream = await publishedReview(executor.source, branch, source.key)
      const dryRun = call.action === 'check'
      const result = await publishReviewSource({
        root,
        peer,
        branch,
        source: executor.source,
        upstream,
        revision,
        projection: target.sources[peer],
        dryRun,
        recheck,
        withSourceRepo: (use) =>
          withReviewRepo(root, executor.source, file, upstream, dryRun, recheck, use, branch),
      })
      if (result.guestRevision !== revision || !commit.test(result.revision))
        throw new DeploymentError('Production source verification failed.')
      revision = result.revision
      if (dryRun && revision !== upstream)
        return { ...route, state: 'verified_local', revision, localRevision, upstream }
    } else {
      const destination = { worker, branch, hostname }
      if (checkedPreview(root, destination, executor.source) !== revision)
        throw new DeploymentError('Local production source changed.')
      recheck()
      if (call.action !== 'check') pushPreview(root, destination, revision, executor.source, file)
    }
  }
  if (call.action !== 'inspect' && call.action !== 'rollback') {
    const upstream = await publishedReview(executor.source, branch, source.key)
    if (revision !== upstream) {
      if (call.action === 'check')
        return { ...route, state: 'verified_local', revision, localRevision, upstream }
      throw new ReviewTipChanged('Refresh the public source before publishing.')
    }
    if (call.action === 'source')
      return { ...route, revision, localRevision, state: 'source_verified' }
  }
  recheck()
  if (privateLaunch?.beforePublish) {
    if (target.live !== false || project !== 'seeyousunday' || call.action !== 'production')
      throw new DeploymentError('Private launch is no longer available.')
    privateLaunch.beforePublish()
  }
  const result = await dispatch(publisher, key, { ...route, revision })
  return { ...route, revision, localRevision, state: 'submitted', run: result.id, url: result.url }
}
