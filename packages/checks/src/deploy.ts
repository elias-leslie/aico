// Deployment policy belongs to the installed hub. GitHub's private executor
// independently resolves the authenticated login, source, branch and Worker.
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstatSync, readFileSync, realpathSync } from 'node:fs'
import { isAbsolute, relative } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { parseArgs } from 'node:util'
import config from '../data/deploy.json' with { type: 'json' }
import {
  checkedPreview,
  DeploymentError,
  type DeployTarget,
  firstLaunchExecutor,
  firstLaunchRef,
  previewSourceStatus,
  pushPreview,
  ReviewTipChanged,
  withReviewRepo,
} from './deploy-source'
import { publishReviewSource, type ReviewProjection } from './review-source'

export type ReviewComponent = 'directory' | 'schema' | 'data'
type ReviewRoute = {
  op: 'review-preview'
  project: string
  source: string
}
export type ReviewBackupRequest = ReviewRoute & { action: 'backup' | 'backup-status' }
export type ReviewPreviewRequest = ReviewRoute &
  (
    | { action: 'status' }
    | { action: 'check' | 'preview'; revision: string; component?: ReviewComponent }
  )
export type ReviewRequest = ReviewPreviewRequest | ReviewBackupRequest

export interface DispatchExecutor {
  production?: {
    branch: 'release/public'
    worker: string
    hostname: string
    workflow: string
    actors: string[]
    sources: Record<string, ReviewProjection>
    live: boolean
  }
  sourceGithubCli?: false
  repository: string
  workflow: string
  ref: string
  source: string
  login: string
  sourceLogin?: string
  ownerLogin?: string
  stageFromReview?: boolean
  githubTokenFile: string
  sourceTokenFile?: string
  reviewPeers?: Record<string, string>
  /** Dedicated Review guests also pin their actor to an active collaborator. */
  reviewMembers?: Record<string, string>
  reviewSources?: Record<string, ReviewProjection>
  /** Opt in a dedicated actor to live, aggregate-only Review status. */
  reviewInspections?: Record<string, string>
  targets: Record<string, DeployTarget>
}

/** A signed-in guest can use its own push-triggered preview without an executor account. */
export type DeployExecutor =
  | DispatchExecutor
  | {
      sourceGithubCli: true
      sourceLogin: string
      source: string
      sourceTokenFile?: never
      targets: Record<string, DeployTarget>
    }

export interface DeployContext {
  actor: string
  project: string
  root: string
  executor: DeployExecutor
  out?: (line: string) => void
  err?: (line: string) => void
}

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
  if (!Number.isSafeInteger(id) || run.html_url !== url)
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
export async function reviewReader(ctx: DeployContext & { executor: DispatchExecutor }) {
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
  if (!source.defaultBranch || source.defaultBranch === branch)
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
    throw new DeploymentError('Invalid Review route.')
  return { target, file }
}

function dedicatedSource(executor: DispatchExecutor, actor: string, peer: string) {
  if (
    !own(executor.reviewSources, peer) ||
    !own(executor.reviewMembers, actor) ||
    executor.reviewPeers?.[peer] !== actor ||
    !executor.reviewMembers?.[actor]
  )
    throw new DeploymentError('Dedicated Review source unavailable.')
}

/** Check the dedicated editor's installed policy without opening a credential or using GitHub. */
export function reviewBackupRoute(
  ctx: DeployContext & { executor: DispatchExecutor },
  actor: string,
  peer: string,
) {
  reviewRoute(ctx, actor)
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
    throw new DeploymentError('Invalid Review backup route.')
}

/** A standard guest selects a published tip. A dedicated checkout can contribute
 * the approved Review files. The executor only receives the verified upstream revision. */
export async function hubPreview(
  ctx: DeployContext & { executor: DispatchExecutor },
  actor: string,
  call: ReviewPreviewRequest,
  recheck: () => void,
  peer: string,
) {
  if (call.action !== 'status' && call.action !== 'check' && call.action !== 'preview')
    throw new DeploymentError('Invalid Review action.')
  const { executor, project, root } = ctx
  const { target, file } = reviewRoute(ctx, actor)
  const { branch, hostname, worker } = target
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
  const sha = await publishedReview(executor.source, branch, source.key)
  const projection = executor.reviewSources?.[peer]
  const component = call.action === 'status' ? undefined : call.component
  let revision = sha
  let guestRevision: string | undefined
  if (call.action !== 'status') {
    if (projection) {
      dedicatedSource(executor, actor, peer)
      const dryRun = call.action === 'check'
      recheck()
      const output = await publishReviewSource({
        root,
        peer,
        source: executor.source,
        upstream: sha,
        revision: call.revision,
        projection,
        dryRun,
        recheck,
        withSourceRepo: (use) =>
          withReviewRepo(root, executor.source, file, sha, dryRun, recheck, use),
      })
      if (output.guestRevision !== call.revision || !commit.test(output.revision))
        throw new DeploymentError('Review source verification failed.')
      revision = output.revision
      guestRevision = output.guestRevision
    } else if (component || call.revision !== sha) throw new ReviewTipChanged('Review tip changed.')
  }
  const inputs = {
    project,
    actor,
    source: executor.source,
    branch,
    worker,
    hostname,
    target: 'review',
    revision,
  }
  const receipt = {
    ...inputs,
    ...(guestRevision && { guestRevision }),
    ...(component && { component }),
  }
  recheck()
  const directory = executor.reviewInspections?.[actor]
  if (
    call.action === 'status' &&
    projection &&
    own(executor.reviewSources, peer) &&
    own(executor.reviewInspections, actor) &&
    own(executor.reviewMembers, actor) &&
    executor.reviewPeers?.[peer] === actor &&
    directory &&
    slug.test(directory)
  ) {
    const inspection = await directoryStatus(executor, transport.key, inputs, peer, directory)
    recheck()
    return { ...receipt, state: 'source_verified', deployment: 'unverified', inspection }
  }
  if (call.action !== 'preview')
    return {
      ...receipt,
      state: call.action === 'check' ? 'dry_run' : 'source_verified',
      deployment: 'unverified',
    }
  const action =
    component === 'directory'
      ? 'directory-preview'
      : component
        ? 'directory-' + component
        : 'preview'
  const run = await dispatch(executor, transport.key, { ...inputs, action, version: '' })
  return { ...receipt, state: 'submitted', run }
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
) {
  const base = `/repos/${executor.repository}/actions`
  const path = `${base}/runs/${id}`
  for (;;) {
    const run = await github(key, path)
    if (
      run.id !== id ||
      run.head_branch !== executor.ref ||
      run.event !== 'workflow_dispatch' ||
      run.path !== `.github/workflows/${executor.workflow}` ||
      run.run_attempt !== 1
    )
      throw new DeploymentError('Unexpected GitHub inspection run.')
    if (run.status === 'completed') {
      if (run.conclusion !== 'success')
        throw new DeploymentError(`The Worker inspection failed. ${url}`)
      break
    }
    if (!['queued', 'in_progress', 'requested', 'pending'].includes(String(run.status)))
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
  let current = pendingInspections.get(route)
  if (!current || current.revision !== target.revision) {
    current = { revision: target.revision, task: dispatch(executor, key, inputs) }
    pendingInspections.set(route, current)
  }
  let pending = false
  let id: number | undefined
  try {
    const run = await current.task
    id = run.id
    const data = await inspectionReceipt(executor, key, inputs, run, false)
    if (!data) {
      pending = true
      return {
        state: 'pending',
        run: run.id,
        next: 'Repeat delivery status to collect this inspection.',
      }
    }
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
    return {
      state: 'verified',
      run: run.id,
      worker,
      version: data.active,
      observedAt: new Date(data.observedAt).toISOString(),
      listings: count(national.listings),
      counties: count(national.counties),
      editionTotal: count(national.editionTotal),
      accounts: count(row(data.accounts).accounts),
    }
  } catch {
    return {
      state: 'unavailable',
      run: id,
      next: 'Check the private Review inspection with the maintainer.',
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
  return { active, versions, url: run.url }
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
      json: { type: 'boolean' },
    },
  })
  if (
    Object.keys(values).length !== tokens.filter((token) => token.kind === 'option').length ||
    !['preview', 'production', 'rollback', 'status', 'history'].includes(action) ||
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
  if (
    !call.run &&
    ['production', 'rollback', 'schema'].includes(call.action) &&
    target.live !== true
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
  if (call.run) {
    const run = {
      id: call.run,
      url: `https://github.com/${executor.repository}/actions/runs/${call.run}`,
    }
    const data = await inspectionReceipt(publisher, key, { ...route, revision }, run, false)
    recheck()
    if (!data) return { ...route, revision, run: call.run, state: 'pending' }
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
      run: call.run,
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
  const result = await dispatch(publisher, key, { ...route, revision })
  return { ...route, revision, localRevision, state: 'submitted', run: result.id, url: result.url }
}
