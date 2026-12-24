// Pinned owner-hub transport. The only CLI operation here is read-only preflight.
import { setTimeout as delay } from 'node:timers/promises'
import { parseArgs } from 'node:util'
import config from '../data/deploy.json' with { type: 'json' }
import { firstLaunchPolicy } from './delivery-policy'
import { firstLaunchTransport } from './deploy'
import { DeploymentError } from './deploy-source'
import { productionAccess } from './production-delivery'

type Action = 'preflight' | 'launch' | 'rollback'
type Versions = {
  revision: string
  siteVersion: string
  directoryVersion: string
  deliveryRevision: string
}
const commit = /^[0-9a-f]{40}$/
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/
function requireMatch(ok: unknown): asserts ok {
  if (!ok) throw new DeploymentError('Could not verify the exact first launch run.')
}

export async function firstLaunchDelivery(root: string, versions: Versions) {
  const { revision, siteVersion, directoryVersion, deliveryRevision } = versions
  requireMatch(
    commit.test(revision) &&
      commit.test(deliveryRevision) &&
      uuid.test(siteVersion) &&
      uuid.test(directoryVersion) &&
      siteVersion !== directoryVersion,
  )
  const { ctx, recheck } = productionAccess('seeyousunday', root)
  const activate = firstLaunchPolicy()
  let launched = false
  const transport = await firstLaunchTransport(ctx, deliveryRevision)

  function matchesExecutor(data: Record<string, unknown>) {
    return (
      data.event === 'workflow_dispatch' &&
      data.head_branch === 'main' &&
      data.head_sha === deliveryRevision &&
      data.path === '.github/workflows/first-launch.yml' &&
      data.run_attempt === 1 &&
      (data.actor as { login?: string })?.login === ctx.executor.login
    )
  }

  // GitHub initially reports the workflow name while it evaluates run-name.
  // This placeholder can only defer a decision, never identify an action.
  function awaitingTitle(data: Record<string, unknown>) {
    return (
      data.status === 'queued' &&
      data.conclusion === null &&
      data.display_title === 'Controlled first launch'
    )
  }

  function matchesAction(action: Action, data: Record<string, unknown>) {
    return data.display_title === 'First launch (' + action + ')'
  }

  return {
    enable() {
      requireMatch(launched)
      recheck()
      activate()
    },
    async submit(action: Action, authorize: () => string) {
      await transport.verify()
      recheck()
      const proof = authorize()
      requireMatch(
        action === 'preflight'
          ? proof === ''
          : (action === 'launch' || action === 'rollback') && !!proof,
      )
      return (await transport.submit({ action, revision, siteVersion, directoryVersion, proof })).id
    },
    // A restart may interrupt the HTTP acknowledgement. Never resend a write.
    // Use only a unique matching run, and still verify the exact artifact below.
    async locate(action: Action, since: number, signal?: AbortSignal) {
      for (;;) {
        signal?.throwIfAborted()
        recheck()
        const { workflow_runs } = await transport.recent()
        requireMatch(Array.isArray(workflow_runs))
        const candidates = workflow_runs.filter(
          (run) =>
            matchesExecutor(run) && Date.parse(run.created_at) >= Math.floor(since / 1000) * 1000,
        )
        const found = candidates.filter((run) => matchesAction(action, run))
        if (found.length < 2 && candidates.some(awaitingTitle)) {
          await delay(config.observeIntervalMs, undefined, { signal })
          continue
        }
        requireMatch(found.length === 1 && Number.isSafeInteger(found[0].id))
        return Number(found[0].id)
      }
    },
    async observe(action: Action, id: number, decisionId?: string, signal?: AbortSignal) {
      requireMatch(Number.isSafeInteger(id) && id > 0)
      for (;;) {
        // Dispatch can return a run ID before Actions serves it (HTTP 404).
        // Use the regular production observation cadence from the first read.
        await delay(config.observeIntervalMs, undefined, { signal })
        signal?.throwIfAborted()
        recheck()
        const run = await transport.status(id)
        requireMatch(run.id === id && matchesExecutor(run))
        requireMatch(matchesAction(action, run) || awaitingTitle(run))
        if (run.status !== 'completed') {
          requireMatch(
            ['queued', 'in_progress', 'requested', 'pending', 'waiting'].includes(
              String(run.status),
            ),
          )
          continue
        }
        const data = await transport.evidence(id)
        requireMatch(
          data.run === String(id) &&
            data.revision === revision &&
            data.siteVersion === siteVersion &&
            data.directoryVersion === directoryVersion &&
            data.action === action &&
            typeof data.build === 'string' &&
            /^[1-9]\d*$/.test(data.build) &&
            (action === 'preflight' || (!!decisionId && data.decisionId === decisionId)),
        )
        if (action === 'launch' && data.state === 'restored' && run.conclusion === 'failure')
          return { state: 'restored', run: id, build: data.build } as const
        const state =
          action === 'preflight' ? 'verified' : action === 'launch' ? 'launched' : 'rolled-back'
        requireMatch(
          run.conclusion === 'success' &&
            data.state === state &&
            data.routes === (action === 'launch' ? 2 : 0) &&
            data.proxied === (action === 'launch'),
        )
        launched = state === 'launched'
        return { state, run: id, build: data.build } as const
      }
    },
  }
}

export async function firstLaunchPreflight(root: string, project: string, args: string[]) {
  const { values, tokens } = parseArgs({
    args,
    tokens: true,
    options: {
      revision: { type: 'string' },
      'site-version': { type: 'string' },
      'directory-version': { type: 'string' },
      'delivery-revision': { type: 'string' },
    },
  })
  requireMatch(
    project === 'seeyousunday' && tokens.length === 4 && Object.keys(values).length === 4,
  )
  const transport = await firstLaunchDelivery(root, {
    revision: values.revision!,
    siteVersion: values['site-version']!,
    directoryVersion: values['directory-version']!,
    deliveryRevision: values['delivery-revision']!,
  })
  const run = await transport.submit('preflight', () => '')
  return transport.observe('preflight', run)
}
