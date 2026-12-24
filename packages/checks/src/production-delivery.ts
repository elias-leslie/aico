// Project-specific production service. Authenticate the member on every
// Fleet request. Neither command line nor Team content selects a destination.

import { setTimeout as delay } from 'node:timers/promises'
import { parseArgs } from 'node:util'
import config from '../data/deploy.json' with { type: 'json' }
import { deliveryPolicy } from './delivery-policy'
import { type ProductionRequest, productionDelivery, productionTarget } from './deploy'
import { checkedPreview, DeploymentError } from './deploy-source'

const sha = /^[a-f0-9]{40}$/
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/

export function productionRequest(value: unknown): ProductionRequest | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return
  const { op, source, project, action, revision, version, run } = value as ProductionRequest
  if (
    op !== 'production-delivery' ||
    typeof project !== 'string' ||
    !/^[a-z][a-z0-9-]*$/.test(project) ||
    typeof source !== 'string' ||
    !/^[-\w]+\/[-.\w]+$/.test(source) ||
    Object.keys(value).some(
      (k) => !['op', 'source', 'project', 'action', 'revision', 'version', 'run'].includes(k),
    )
  )
    return
  const wantsVersion = action === 'production' || action === 'rollback'
  const simple = ['inspect', 'backup', 'backup-status'].includes(action)
  if (!simple && !wantsVersion && !['source', 'check', 'stage', 'schema'].includes(action)) return
  if (
    (wantsVersion ? typeof version !== 'string' || !uuid.test(version) : version !== undefined) ||
    (simple ? revision !== undefined : typeof revision !== 'string' || !sha.test(revision))
  )
    return
  if (
    run !== undefined &&
    (!Number.isSafeInteger(run) ||
      run <= 0 ||
      ['source', 'backup', 'backup-status'].includes(action))
  )
    return
  return {
    op,
    source,
    project,
    action,
    ...(revision && { revision }),
    ...(version && { version }),
    ...(run && { run }),
  }
}

export function productionAccess(
  project: string,
  root: string,
  peer?: string,
  authorize?: () => string,
) {
  const current = () => {
    const { executor, actor } = deliveryPolicy(project)
    if (!executor || executor.sourceGithubCli)
      throw new DeploymentError('Missing production connection.')
    const ctx = { project, root, actor, executor }
    const member = peer ? authorize?.() : actor
    if (!member) throw new DeploymentError('Missing production identity.')
    const target = productionTarget(ctx, member, peer)
    return { ctx, member, target }
  }
  const permission = current()
  const recheck = () => {
    if (JSON.stringify(current()) !== JSON.stringify(permission))
      throw new DeploymentError('Production permissions changed.')
  }
  return { ...permission, recheck }
}

// Recovery only observes an existing run. No caller can turn it into a dispatch.
export async function privateLaunchReceipt(
  root: string,
  member: string,
  peer: string | undefined,
  call: ProductionRequest,
  observe: { deliveryRevision: string; ticket: number },
): Promise<Record<string, unknown>> {
  if (
    !observe ||
    call.action !== 'production' ||
    call.project !== 'seeyousunday' ||
    !productionRequest(call)
  )
    throw new DeploymentError('Missing private activation receipt.')
  const { ctx, target, recheck } = productionAccess(call.project, root, peer, () => member)
  if (target.live !== false || (!peer && ctx.actor !== member))
    throw new DeploymentError('Expected private Launch.')
  return productionDelivery(ctx, member, peer, call, recheck, { observe })
}

export async function runProduction(
  call: ProductionRequest,
  root: string,
  peer: string | undefined,
  authorize: (() => string) | undefined,
  backup?: (
    request: boolean,
    recheck: () => Promise<void>,
  ) => Promise<Record<string, unknown> | undefined>,
  refresh?: (
    member: string,
    call: ProductionRequest,
    recheck: () => void,
    publish: (beforePublish: () => void) => Promise<number>,
  ) => Promise<Record<string, unknown> | undefined>,
) {
  const { ctx, member, target, recheck } = productionAccess(call.project, root, peer, authorize)
  if (call.source !== ctx.executor.source) throw new DeploymentError('Incorrect production source.')
  if (call.action === 'backup' || call.action === 'backup-status') {
    const recovery = await backup?.(call.action === 'backup', async () => recheck())
    recheck()
    if (!recovery) throw new DeploymentError('Production backup service unavailable.')
    return {
      target: 'production',
      project: call.project,
      source: call.source,
      actor: member,
      state: call.action,
      recovery,
    }
  }
  if (
    refresh &&
    call.project === 'seeyousunday' &&
    call.action === 'production' &&
    target.live === false
  ) {
    const update = await refresh(member, call, recheck, async (beforePublish) => {
      const result = await productionDelivery(ctx, member, peer, call, recheck, { beforePublish })
      if (result.state !== 'submitted' || !('run' in result) || !result.run)
        throw new DeploymentError('No private activation run.')
      return result.run
    })
    if (update)
      return {
        project: call.project,
        target: 'production',
        actor: member,
        action: call.action,
        source: call.source,
        revision: call.revision,
        version: call.version,
        liveEnabled: false,
        ...update,
      }
    if (!call.run) throw new DeploymentError('Public release is pending approval.')
  }
  const result = await productionDelivery(ctx, member, peer, call, recheck)
  recheck()
  if (
    refresh &&
    target.live === false &&
    call.project === 'seeyousunday' &&
    call.action === 'stage' &&
    result.state === 'staged'
  ) {
    return {
      ...result,
      liveEnabled: false,
      next: 'Only when asked to update private Launch, while the first decision is pending, use delivery production --revision <revision> --version <candidate.site> from this receipt. Check privatePreview and decisionUpdated. Public launch is a separate human decision in Needs You. After launch this command publishes publicly.',
    }
  }
  return { ...result, liveEnabled: target.live === true }
}

function productionCommand(
  [verb, ...args]: string[],
  project: string,
  source: string,
  checkout: () => string,
) {
  const { values: v, tokens } = parseArgs({
    args,
    tokens: true,
    options: {
      target: { type: 'string' },
      revision: { type: 'string' },
      version: { type: 'string' },
      status: { type: 'boolean' },
      json: { type: 'boolean' },
      'dry-run': { type: 'boolean' },
      stage: { type: 'boolean' },
      schema: { type: 'boolean' },
      source: { type: 'boolean' },
      run: { type: 'string' },
    },
  })
  if (
    Object.keys(v).length !== tokens.length ||
    (verb !== 'production' && v.target !== 'production') ||
    (v.target && v.target !== 'production') ||
    (v.status && verb !== 'backup') ||
    [v['dry-run'], v.stage, v.schema, v.source].filter(Boolean).length >
      (verb === 'production' ? 1 : 0) ||
    (v.run !== undefined && !/^[1-9][0-9]*$/.test(v.run))
  )
    throw new DeploymentError('Invalid production options.')
  const action =
    verb === 'backup'
      ? v.status
        ? 'backup-status'
        : 'backup'
      : verb === 'status' || verb === 'history'
        ? 'inspect'
        : verb === 'rollback'
          ? 'rollback'
          : verb === 'production'
            ? v.stage
              ? 'stage'
              : v.source
                ? 'source'
                : v.schema
                  ? 'schema'
                  : v['dry-run']
                    ? 'check'
                    : 'production'
            : null
  let revision = v.revision
  if (!v.run && action && ['source', 'check', 'stage'].includes(action)) {
    const here = checkedPreview(
      checkout(),
      { branch: 'release/public', worker: '', hostname: '' },
      source,
    )
    if (revision !== undefined && here !== revision)
      throw new DeploymentError('Use the exact release/public checkout revision.')
    revision = here
  }
  const call = productionRequest({
    op: 'production-delivery',
    project,
    source,
    action,
    revision,
    version: v.version,
    run: v.run ? Number(v.run) : undefined,
  })
  if (!call)
    throw new DeploymentError(
      'Specify a tested production revision and staged site version, or select --dry-run or --stage.',
    )
  return call
}

export async function productionCli(
  args: string[],
  project: string,
  root: string,
  policy: ReturnType<typeof deliveryPolicy>,
  origin: string | null,
  checkout: (registered: string) => string,
) {
  const executor = policy.executor && !policy.executor.sourceGithubCli ? policy.executor : undefined
  const guest = policy.reviewHub
  if (!executor?.production && !(guest && policy.productionCheckout)) return
  if (
    args[0] !== 'production' &&
    !args.some(
      (a, i) => a === '--target=production' || (a === 'production' && args[i - 1] === '--target'),
    )
  )
    return
  if (policy.productionGate || !origin)
    throw new DeploymentError('Check the configured production route.')
  const source = guest?.source ?? executor?.source
  if (!source) throw new DeploymentError('No production source.')
  let here = root
  const call = productionCommand(args, project, source, () => {
    here = checkout(guest ? policy.productionCheckout! : root)
    return here
  })
  const send = async (body: ProductionRequest): Promise<Record<string, unknown>> => {
    if (
      !guest &&
      body.action !== 'backup' &&
      body.action !== 'backup-status' &&
      !(
        body.action === 'production' &&
        project === 'seeyousunday' &&
        executor?.production?.live === false
      )
    )
      return runProduction(body, here, undefined, undefined)
    const response = await fetch(`${origin}/api/projects/${project}/delivery/production`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      redirect: 'error',
      body: JSON.stringify(body),
    }).catch(() => null)
    const data = (await response?.json().catch(() => null)) as Record<string, unknown> | null
    if (
      !response?.ok ||
      data?.project !== project ||
      data.target !== 'production' ||
      data.source !== source ||
      data.actor !== policy.actor
    )
      throw new DeploymentError(
        response?.status === 403
          ? 'Production access was denied for this project or machine.'
          : response?.status === 409
            ? 'Production source changed. Sync before staging.'
            : 'Hub did not confirm this production operation. Check status and the prior run before resubmitting.',
      )
    return data
  }
  let result = await send(call)
  if (result.state === 'submitted') {
    const evidence = productionRequest({
      ...call,
      run: result.run,
      revision: result.revision || undefined,
    })
    if (!evidence) throw new DeploymentError('No confirmed production run.')
    console.error(
      `Production ${call.action} submitted. Run ${evidence.run}, revision ${evidence.revision ?? 'inspection'}.`,
    )
    do {
      await delay(config.observeIntervalMs)
      result = await send(evidence)
    } while (result.state === 'pending')
  }
  return result
}
