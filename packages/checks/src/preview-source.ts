// Personal previews snapshot exactly one checked task over the canonical Review
// tip. The previous personal tree is never an input to integration.
import { createHash } from 'node:crypto'
import config from '../data/deploy.json' with { type: 'json' }
import {
  checkedPreview,
  checkPreviewBuild,
  type DeployTarget,
  personalBranch,
  ReviewCheckFailed,
  ReviewDenied,
  type ReviewSourceRepo,
  ReviewTipChanged,
} from './deploy-source'
import { git } from './git'
import { ownerCandidate } from './review-owner'
import type { PersonalPlan } from './review-receipt'
import { prepareReviewTask, type ReviewProjection, type ReviewResult } from './review-source'

export function previewTaskBranch(branch: string): boolean {
  return (
    typeof branch === 'string' &&
    !/^(?:(?:refs|release|preview)(?:\/|$)|(?:HEAD|main|master|trunk|shared|dev|develop|staging|production|prod|review|deploy)$)/i.test(
      branch,
    ) &&
    !branch.startsWith('-') &&
    branch !== '@' &&
    !branch.includes('@{') &&
    !branch.includes('..') &&
    !branch.endsWith('.') &&
    !/[\s\p{C}~^:?*[\\]/u.test(branch) &&
    branch.split('/').every((part) => !!part && !part.startsWith('.') && !part.endsWith('.lock'))
  )
}

export function checkedTaskPreview(root: string, source: string, actor: string) {
  personalBranch(actor)
  const branch = git(root, ['branch', '--show-current']).trimEnd()
  if (!previewTaskBranch(branch))
    throw new ReviewTipChanged('Switch to a task branch for a personal preview.')
  const target = { branch: 'preview/review', hostname: '', worker: '' }
  return { revision: checkedPreview(root, target, source, branch), branch }
}

type PersonalResult = ReviewResult & { treeSha: string; pendingChanges?: PersonalPlan[] }

type PreviewSource = {
  project: string
  root: string
  peer?: string
  actor: string
  useHubPack?: boolean
  source: string
  target: DeployTarget
  projection?: ReviewProjection
  upstream: string
  reviewRevision: string
  revision: string
  branch?: string
  dryRun: boolean
  recheck(): void
  submit?(output: PersonalResult, push: () => Promise<void>): Promise<void>
  withSourceRepo<T>(use: (repo: ReviewSourceRepo) => Promise<T>): Promise<T>
}

async function localTask(options: PreviewSource, repo: ReviewSourceRepo): Promise<ReviewResult> {
  const { root, actor, source, revision, reviewRevision, branch, recheck } = options
  const recheckGuest = async () => {
    recheck()
    const live = checkedTaskPreview(root, source, actor)
    if ((branch && live.branch !== branch) || live.revision !== revision)
      throw new ReviewTipChanged('The selected local task changed. Check it again.')
  }
  await recheckGuest()
  const candidate =
    revision === reviewRevision
      ? revision
      : await ownerCandidate(root, source, repo, reviewRevision, revision)
  return { revision: candidate, guestRevision: revision, checkedRevision: candidate, recheckGuest }
}

const sha = /^[0-9a-f]{40}$/

// Bind the expected receipts to the actual checked tree. The private executor
// enforces the SQL policy. Only the normalized digest and plan identity travel.
function personalPlans(repo: ReviewSourceRepo, revision: string, options: PreviewSource) {
  const { actor, source, reviewRevision } = options
  const policy = config.builds.find((b) => b.personal && b.source === source)?.plans
  if (!policy) return []
  const { root } = policy
  const entries = repo.git(['ls-tree', '-rz', revision, '--', root]).split('\0').filter(Boolean)
  const plans: PersonalPlan[] = []
  for (const entry of entries) {
    const file = entry.slice(entry.indexOf('\t') + 1)
    if (!file.endsWith('.json')) continue
    const kind = (['schema', 'data'] as const).find(
      (key) => file === `${root}/${actor}/${key}.json`,
    )
    if (!policy.actors.includes(actor) || !kind || !entry.startsWith('100644 blob '))
      throw new ReviewCheckFailed('Use only your own development schema.json and data.json files.')
    if (repo.git(['ls-tree', '-z', reviewRevision, '--', file]))
      throw new ReviewCheckFailed(
        'Remove inherited development plans from the task. Only include plans authored on this task branch.',
      )
    try {
      const { id, database, statements } = JSON.parse(
        repo.git(['cat-file', 'blob', revision + ':' + file]),
      )
      if (
        database !== 'DB' ||
        typeof id !== 'string' ||
        !/^[a-z][a-z0-9-]+$/.test(id) ||
        plans.some((plan) => plan.change === id) ||
        !Array.isArray(statements) ||
        !statements.length
      )
        throw new Error()
      const normalized = {
        id,
        database,
        statements: statements.map(({ sql, params }) => ({ sql, params })),
      }
      const digest = createHash('sha256').update(JSON.stringify(normalized)).digest('hex')
      plans.push({
        file,
        kind,
        database,
        change: id,
        digest,
        rows: kind === 'data' ? statements.length : 0,
      })
    } catch {
      throw new ReviewCheckFailed(
        'Use a valid private DB plan with a unique change ID for each file.',
      )
    }
  }
  // Match the executor's schema-before-data order, independent of Git order.
  return plans.sort((a, b) => Number(a.kind === 'data') - Number(b.kind === 'data'))
}

export async function publishPreviewSource(options: PreviewSource): Promise<PersonalResult> {
  const {
    actor,
    peer,
    project,
    root,
    source,
    useHubPack,
    projection,
    branch,
    target,
    upstream,
    revision,
    reviewRevision,
    dryRun,
    recheck,
  } = options
  if (
    target.branch !== personalBranch(actor) ||
    target.workflowSha256 ||
    (peer === undefined && (projection || useHubPack))
  )
    throw new ReviewDenied('Use the personal preview assigned to this account.')
  if (
    !sha.test(reviewRevision) ||
    !sha.test(revision) ||
    (upstream && !sha.test(upstream)) ||
    ((peer !== undefined || branch !== undefined) && !previewTaskBranch(branch ?? ''))
  )
    throw new ReviewTipChanged('Select a checked task branch and refresh the current preview tips.')
  recheck()
  return options.withSourceRepo(async (repo) => {
    // Neither an old Review base nor a task that drops the private entry
    // point may be sent to the development executor.
    const build = (sha: string) =>
      checkPreviewBuild((...args) => repo.git(args), source, 'preview/review', sha, true)
    build(reviewRevision)
    const result =
      peer === undefined
        ? await localTask(options, repo)
        : await prepareReviewTask(
            {
              root,
              project,
              actor,
              peer,
              source,
              useHubPack,
              projection,
              revision,
              upstream: reviewRevision,
              recheck,
            },
            branch!,
            repo,
          )
    if (
      !result.checkedRevision ||
      !result.recheckGuest ||
      repo.git(['ls-tree', '-rz', result.revision, '--', '.github/workflows'])
    )
      throw new ReviewCheckFailed(
        'The personal preview requires a checked tree without push workflows.',
      )
    build(result.revision)
    const pendingChanges = personalPlans(repo, result.revision, options)
    // A task forked from a disposable personal commit would carry old changes
    // into a new preview. Filtered guests never receive those commits.
    if (upstream && !projection) {
      const outsideReview = (tip: string) =>
        repo
          .git(['rev-list', `${reviewRevision}..${tip}`])
          .split('\n')
          .filter(Boolean)
      const prior = new Set(outsideReview(upstream))
      if (outsideReview(result.revision).some((id) => prior.has(id)))
        throw new ReviewTipChanged('Base this task on Review and keep only its intended changes.')
    }
    // Preserve prior preview history without carrying its files, or start a
    // first preview directly from the verified Review base.
    const treeSha = repo.git(['rev-parse', `${result.revision}^{tree}`]).trim()
    const candidate = repo
      .git([
        'commit-tree',
        treeSha,
        '-p',
        upstream || reviewRevision,
        '-m',
        `Preview checked task ${revision} on Review ${reviewRevision}`,
      ])
      .trim()
    if (!sha.test(candidate)) throw new ReviewCheckFailed('Could not prepare the personal preview.')
    const output = {
      ...result,
      revision: candidate,
      treeSha,
      baseRevision: upstream,
      ...(pendingChanges.length && { pendingChanges }),
    }
    const push = async () => {
      await result.recheckGuest!()
      recheck()
      await repo.push(candidate, upstream, dryRun)
    }
    if (!dryRun && options.submit) await options.submit(output, push)
    else await push()
    return output
  })
}
