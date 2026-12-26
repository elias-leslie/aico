// The hub and its local CLI share one lock and one small journal for Review.
// The workflow is the authority for the outcome. A recorded request, source
// push or successful Actions conclusion on its own never proves deployment.
import { lstatSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { aicoDataDir } from '@aico/shared/data-dir'
import { withFileLock, writeFileDurable } from '@aico/shared/durable-file'
import type { TeamDelivery } from '@aico/shared/team-work'
import type { DeployContext, DispatchExecutor, ReviewComponent } from './delivery-types'
import { DeploymentError } from './deploy-source'

export type ReviewInputs = {
  project: string
  source: string
  actor: string
  worker: string
  hostname: string
  branch: string
  target: string
  action: string
  revision: string
  version: string
}
export type PersonalPlan = {
  file: string
  kind: 'schema' | 'data'
  database: 'DB'
  change: string
  digest: string
  rows: number
}
type PersonalChange = Omit<PersonalPlan, 'file'> & { receipts: number }
export type ReviewReceipt = TeamDelivery & {
  inputs: ReviewInputs
  before: number
  /** A personal snapshot includes the task and this exact shared base. */
  reviewRevision?: string
  pendingChanges?: PersonalPlan[]
  changes?: PersonalChange[]
  awaitingIndex?: boolean
  ambiguous?: boolean
  run?: number
  active?: string
  rollback?: { revision: string; version: string }
  digest?: string
}
type Context = DeployContext & { executor: DispatchExecutor }
type Journal = { root: string; route: string; entries: ReviewReceipt[]; changes?: PersonalChange[] }

const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/
const sha = /^[0-9a-f]{40}$/
const digest = /^[0-9a-f]{64}$/
const valid = (value: unknown, pattern: RegExp) => typeof value === 'string' && pattern.test(value)
const actions = ['preview', 'rollback', 'directory-preview', 'directory-data', 'directory-schema']

function personalChange(value: unknown): PersonalChange | undefined {
  if (!value || typeof value !== 'object') return
  const { kind, database, change, digest: hash, rows, receipts } = value as PersonalChange
  if (
    (kind !== 'schema' && kind !== 'data') ||
    database !== 'DB' ||
    !valid(change, /^[a-z][a-z0-9-]+$/) ||
    !valid(hash, digest) ||
    !Number.isSafeInteger(rows) ||
    rows < 0 ||
    (kind === 'schema' && rows !== 0) ||
    !Number.isSafeInteger(receipts) ||
    receipts <= 0
  )
    return
  return { kind, database, change, digest: hash, rows, receipts }
}

function path(project: string, data = aicoDataDir(), target = 'review') {
  if (
    ['mine', 'production'].includes(target) ||
    ![project, target].every((name) => /^[a-z][a-z0-9-]*$/.test(name))
  )
    throw new DeploymentError('Invalid Review project.')
  return join(data, 'delivery', project, target + '.json')
}
function read(file: string, target = 'review'): Journal | undefined {
  const info = lstatSync(file, { throwIfNoEntry: false })
  if (!info) return
  if (!info.isFile() || info.uid !== process.getuid?.() || info.mode & 0o077)
    throw new Error('Invalid Review journal.')
  const data: Journal = JSON.parse(readFileSync(file, 'utf8'))
  if (
    !Array.isArray(data.entries) ||
    !data.entries.every(
      (e) =>
        e.target === target &&
        e.inputs.target === target &&
        e.inputs.branch === 'preview/' + target &&
        actions.includes(e.inputs.action) &&
        sha.test(e.inputs.revision) &&
        (e.reviewRevision === undefined || valid(e.reviewRevision, sha)) &&
        (e.includedRevisions === undefined ||
          (Array.isArray(e.includedRevisions) &&
            e.includedRevisions.every((item) => valid(item, sha)))) &&
        Number.isSafeInteger(e.at) &&
        ['pending', 'deploying', 'verified', 'failed', 'unverified', 'conflict'].includes(
          e.status,
        ) &&
        (!e.run || (Number.isSafeInteger(e.run) && e.run > 0)),
    )
  )
    throw new Error('Invalid Review journal.')
  return data
}

export function deliverySummary(entry: ReviewReceipt): TeamDelivery {
  const { target, status, revision, guestRevision, at, component, recovery } = entry
  return {
    target,
    status,
    revision,
    guestRevision,
    at,
    component,
    recovery,
    ...(status === 'verified' &&
      entry.includedRevisions?.length && { includedRevisions: entry.includedRevisions }),
  }
}

// A rejected edit did not touch the Worker. Once a newer run may have
// changed traffic, an older proof cannot establish what is currently live.
export function lastSubmission(entries: ReviewReceipt[], component?: ReviewComponent) {
  return entries.find(
    (e) =>
      e.component === component &&
      e.status !== 'pending' &&
      (e.run || (e.status !== 'failed' && e.status !== 'conflict')),
  )
}

// No calls to Git, GitHub, Fleet, or the credentials store on Team reads.
export function teamDelivery(project: string, root: string): TeamDelivery[] {
  try {
    const data = read(path(project))
    if (data?.root === root)
      return data.entries
        .filter(
          (e) =>
            e.inputs.project === project &&
            (e.status !== 'verified' || lastSubmission(data.entries, e.component) === e),
        )
        .map(deliverySummary)
  } catch {
    return []
  }
  return []
}

export function hasReviewRun(ctx: Context) {
  const latest = read(path(ctx.project, ctx.reviewDataDir))?.entries[0]
  return latest?.status === 'deploying' || latest?.awaitingIndex === true
}

export function lockedReview<T>(
  ctx: Context,
  use: (log: ReviewLog) => Promise<T>,
  target = 'review',
) {
  const { project, executor } = ctx
  const file = path(project, ctx.reviewDataDir, target)
  const route = JSON.stringify([
    executor.repository,
    executor.workflow,
    executor.ref,
    executor.login,
    executor.source,
    executor.targets[target].worker,
    executor.targets[target].hostname,
  ])
  return withFileLock(file, async () => {
    const previous = read(file, target)
    if (
      previous?.route !== route &&
      (previous?.entries[0]?.status === 'deploying' || previous?.entries[0]?.awaitingIndex)
    )
      throw new DeploymentError(
        'Reconcile the previous Review run before changing the delivery route.',
      )
    const entries = previous?.route === route ? previous.entries : []
    // A Worker rollback or an ordinary code deploy never rolls back DB changes.
    // Keep one verified receipt per change in this actor's existing journal.
    const history = new Map<string, PersonalChange>()
    if (target !== 'review' && previous?.route === route) {
      for (const item of previous.changes ?? []) {
        const change = personalChange(item)
        if (!change) throw new DeploymentError('Invalid private database receipt.')
        history.set(change.change, change)
      }
    }
    return use({
      entries,
      get changes() {
        return [...history.values()]
      },
      save(entry) {
        // Keep evidence across a pre-dispatch rejection, never resurrect
        // a superseded proof when a subsequent attempt fails its checks.
        const prior = lastSubmission(entries, entry.component)
        const keep = entries.filter(
          (e) =>
            e.component !== entry.component ||
            (e === prior &&
              e.status === 'verified' &&
              !entry.run &&
              ['pending', 'deploying', 'failed', 'conflict'].includes(entry.status)),
        )
        const { changes, ...receipt } = entry
        if (target !== 'review' && entry.status === 'verified')
          for (const change of changes ?? []) history.set(change.change, change)
        const next = [{ ...receipt, at: Date.now() }, ...keep]
        writeFileDurable(
          file,
          JSON.stringify({
            root: ctx.registeredRoot ?? ctx.root,
            route,
            entries: next,
            ...(history.size && { changes: [...history.values()] }),
          }),
          { mode: 0o600 },
        )
        entries.splice(0, entries.length, ...next)
      },
    })
  })
}
export interface ReviewLog {
  entries: ReviewReceipt[]
  readonly changes?: PersonalChange[]
  save(entry: ReviewReceipt): void
}

export function reviewAction(component?: ReviewComponent) {
  return component === 'directory'
    ? 'directory-preview'
    : component
      ? 'directory-' + component
      : 'preview'
}

export function matchingRun(
  executor: DispatchExecutor,
  entry: ReviewReceipt,
  run: Record<string, unknown>,
) {
  return matchingInputs(executor, entry.inputs, run)
}

export function matchingInputs(
  executor: DispatchExecutor,
  i: Record<string, string>,
  run: Record<string, unknown>,
) {
  const title = [
    'aico-v1',
    i.action,
    i.project,
    i.actor,
    i.target,
    i.worker,
    i.hostname,
    i.revision,
    i.version,
  ]
    .join(' ')
    .trim()
  return (
    matchingExecutor(executor, run) &&
    typeof run.display_title === 'string' &&
    run.display_title.trim() === title
  )
}

export function matchingExecutor(executor: DispatchExecutor, run: Record<string, unknown>) {
  return (
    Number.isSafeInteger(run.id) &&
    Number(run.id) > 0 &&
    run.head_branch === executor.ref &&
    run.event === 'workflow_dispatch' &&
    run.path === '.github/workflows/' + executor.workflow &&
    run.run_attempt === 1 &&
    (run.actor as { login?: unknown })?.login === executor.login
  )
}

export function reviewProof(
  entry: ReviewReceipt,
  data: Record<string, unknown>,
  directory?: string,
) {
  const { inputs, component, run } = entry
  if (
    !run ||
    data.run !== String(run) ||
    Object.entries(inputs).some(([key, value]) => data[key] !== value)
  )
    return
  if (
    component &&
    (!valid(data.directoryWorker, /^[a-z][a-z0-9-]*$/) ||
      data.directoryWorker === inputs.worker ||
      (directory && data.directoryWorker !== directory))
  )
    return
  if (component === 'schema' || component === 'data') {
    // DB operations prove a change or a reviewed schema, not Worker traffic.
    if (data.database === 'DB' || data.database === 'NATIONAL') {
      if (typeof data.change === 'string' && data.change && valid(data.digest, digest))
        return { digest: String(data.digest) }
    } else if (
      component === 'schema' &&
      valid(data.schema, digest) &&
      Array.isArray(data.tables) &&
      data.tables.length &&
      data.tables.every((t) => typeof t === 'string' && !!t)
    )
      return { digest: String(data.schema) }
    return
  }
  if (!valid(data.active, uuid) || !Array.isArray(data.versions)) return
  const versions = data.versions
  if (
    versions.some((v) => !valid(v?.version, uuid) || !Number.isFinite(Date.parse(v.created))) ||
    new Set(versions.map((v) => v.version)).size !== versions.length
  )
    return
  const current = versions.find((v) => v.version === data.active)
  if (
    !current ||
    current.revision !== inputs.revision ||
    !valid(current.sha256, digest) ||
    (inputs.action === 'rollback'
      ? current.version !== inputs.version
      : current.build !== String(run))
  )
    return
  const changes: PersonalChange[] = []
  if (entry.reviewRevision && (entry.pendingChanges || data.changes !== undefined)) {
    const plans = entry.pendingChanges
    if (
      inputs.actor !== inputs.target ||
      inputs.action !== 'preview' ||
      !plans?.length ||
      !Array.isArray(data.changes) ||
      data.changes.length !== plans.length
    )
      return
    for (const [index, plan] of plans.entries()) {
      const actual = personalChange(data.changes[index])
      if (
        !actual ||
        actual.kind !== plan.kind ||
        actual.change !== plan.change ||
        actual.database !== plan.database ||
        actual.digest !== plan.digest ||
        actual.rows !== plan.rows ||
        actual.receipts < plans.length ||
        (index && actual.receipts !== changes[0].receipts)
      )
        return
      changes.push(actual)
    }
  }
  // Only report a deployable, previously verified version. Timestamp order
  // alone cannot tell us which version was serving before this submission.
  const prior = versions.find(
    (v) =>
      v.version === entry.rollback?.version &&
      v.revision === entry.rollback?.revision &&
      v.version !== current.version &&
      valid(v.sha256, digest),
  )
  return {
    active: String(current.version),
    digest: String(current.sha256),
    rollback: prior ? entry.rollback : undefined,
    ...(changes.length && { changes }),
  }
}
