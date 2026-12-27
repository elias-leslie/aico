import { execFile } from 'node:child_process'
import { realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { aicoDataDir } from '@aico/shared/data-dir'
import { withFileLock } from '@aico/shared/durable-file'
import { deliveryPolicy } from './delivery-policy'
import { productionReader, reconcileReviewDelivery, reviewReader } from './deploy'
import {
  DeploymentError,
  matchesReviewSource,
  type ReviewSourceRepo,
  withReviewRepo,
} from './deploy-source'
import { git } from './git'
import { productionDestination, provisionProduction } from './production-sync'
import { dedicatedReviewPeer, hubReviewPack } from './review-access'
import { applyReviewSync, fastForwardReview } from './review-apply'
import { planReviewSync } from './review-source'
import { fullCheckout, reviewGit } from './review-source-guest'
import { webUrl } from './status'
import { teamSession } from './team-threads'
import { teamWork } from './team-work'

const branch = 'preview/review'
const oid = /^[a-f0-9]{40}$/
const peerName = /^collab-[a-z0-9][a-z0-9-]{0,24}$/
type Target = 'review' | 'production'
type Grant = { actor: string; dedicated: boolean; ownerGuest?: true }
type Fleet = { host: string; state: string; exec: boolean }[]
type Run = (args: string[], input?: string | Buffer) => Promise<string>
type Step = 'authorize' | 'inspect' | 'coordinate' | 'transfer' | 'verify'
type State =
  | 'current'
  | 'ahead'
  | 'ready'
  | 'updated'
  | 'provisioned'
  | 'busy'
  | 'offline'
  | 'diverged'
  | 'protected'
  | 'not-authorized'
  | 'failed'
type Pins = { guestBase: string; sourceBase: string }
type Result = { peer: string; state: State; step?: Step; revision?: string } & Partial<Pins>

function managed(
  root: string,
  args: string[],
  input?: string | Buffer,
  command = join(homedir(), '.local/bin/st'),
): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      command,
      args,
      { cwd: root, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 },
      (err, out) => {
        if (err) reject(new Error('Fleet operation failed.'))
        else resolve(out)
      },
    )
    child.stdin?.on('error', () => {})
    child.stdin?.end(input)
  })
}

async function authorize(origin: string, project: string, peer: string, target: Target) {
  const r = await fetch(`${origin}/api/projects/${project}/delivery/${target}-sync/authorize`, {
    method: 'POST',
    redirect: 'error',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ peer }),
  })
  if (r.status === 403) return
  if (!r.ok) throw new Error('Review authorization unavailable.')
  return (await r.json()) as Grant
}

async function fullPlan(
  project: string,
  actor: string,
  source: string,
  run: Run,
  repo: ReviewSourceRepo,
  upstream: string,
) {
  const full = await fullCheckout(project, actor, source, run)
  if (!full) return { state: 'protected' } as const
  if (full.revision === upstream && full.tracking && full.tracking !== upstream)
    return {
      state: 'current',
      revision: upstream,
      tracking: full.tracking,
      checkout: full.checkout,
    } as const
  return fullHistory(full, repo, upstream)
}

async function fullHistory(
  { checkout, revision, read }: NonNullable<Awaited<ReturnType<typeof fullCheckout>>>,
  repo: ReviewSourceRepo,
  upstream: string,
) {
  if (revision === upstream) return { state: 'current', revision } as const
  try {
    repo.git(['merge-base', '--is-ancestor', revision, upstream])
  } catch {
    // The hub normally has no object for a guest's unpublished commit.
    // Query that guest before declaring an actual fork. Never reset its work.
    try {
      await read('merge-base', '--is-ancestor', upstream, revision)
      return { state: 'ahead', revision } as const
    } catch {
      return { state: 'diverged', revision } as const
    }
  }
  const paths = repo
    .git(['diff', '--no-renames', '--name-only', '-z', revision, upstream])
    .split('\0')
    .filter(Boolean)
  return { state: 'ready', checkout, revision, paths } as const
}

async function receiveSource(
  run: Run,
  checkout: string,
  upstream: string,
  revision: string,
  repo: ReviewSourceRepo,
  useHubPack: boolean,
  authorizePack: () => Promise<void>,
) {
  const git = [
    '/usr/bin/env',
    'GIT_TERMINAL_PROMPT=0',
    'GIT_NO_REPLACE_OBJECTS=1',
    '/usr/bin/git',
    '-C',
    checkout,
  ]
  if (useHubPack) {
    // Only full mirrors with an explicit route receive Review history.
    if (!repo.ownerPack) throw new Error('No verified source pack.')
    const pack = repo.ownerPack(revision)
    await authorizePack()
    await run([...git, 'index-pack', '--strict', '--stdin'], pack)
  } else {
    // Other full workspaces use their own existing repository permission.
    await run([
      ...git,
      'fetch',
      '--no-tags',
      '--no-write-fetch-head',
      '--no-recurse-submodules',
      'origin',
      `refs/heads/${branch}:refs/remotes/origin/${branch}`,
    ])
  }
  await run([...git, 'merge-base', '--is-ancestor', revision, upstream])
}

type WorkResult = { id?: string; confirmed?: boolean; clear?: boolean; overlaps?: { id: string }[] }
// Lock the checkout before inspecting HEAD. A concurrent preflight or scheduled
// refresh can otherwise make the plan stale while it waits to install.
function withSyncLock<T>(
  project: string,
  env: NodeJS.ProcessEnv,
  peer: string,
  use: () => Promise<T>,
  target: Target = 'review',
) {
  if (!/^[a-z][a-z0-9-]*$/.test(project) || !(peerName.test(peer) || peer === 'owner'))
    throw new DeploymentError('Invalid Review sync route.')
  const key = target === 'review' ? 'sync-' + peer : 'production-sync-' + peer
  return withFileLock(join(aicoDataDir(env), 'delivery', project, key), use)
}

async function coordinateProduction(
  project: string,
  env: NodeJS.ProcessEnv,
  use: (ensure: () => Promise<void>) => Promise<State>,
): Promise<State> {
  const work = async (args: string[]) => {
    let result: WorkResult = {}
    const code = await teamWork(project, args, env, fetch, (line) => {
      result = JSON.parse(line)
    })
    return { code, result }
  }
  // This is a whole-branch fast-forward. Never put private filenames or
  // route patterns (e.g. [slug]) into shared Team records.
  const args = ['--same-branch', '--branch', 'release/public', '--path', '.']
  if ((await work(['list'])).code) throw new Error('Team work unavailable.')
  if (!(await work(['check', ...args])).result.clear) return 'busy'
  const { result, code } = await work(['start', '--title', 'Sync the production checkout', ...args])
  const close = async () => {
    if (result.id && (await work(['finish', '--id', result.id])).code)
      throw new Error('Could not close Review work.')
  }
  try {
    if (code || !result.id || !result.confirmed) return 'busy'
    return await use(async () => {
      const { result: check } = await work(['check', ...args])
      if (!check.overlaps?.length || check.overlaps.some((e) => e.id !== result.id))
        throw new Error('Review work changed.')
    })
  } finally {
    await close()
  }
}

// The routine and manual invocations take the same path. Only selected
// connected devices are inspected. A single conflict never stalls the rest.
export async function reviewSync(
  project: string,
  root: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  command: typeof managed = managed,
  preparing?: { peer: string; revision: string; session?: string; recheck: () => void },
) {
  const { values } = parseArgs({
    args,
    options: {
      target: { type: 'string' },
      peer: { type: 'string' },
      provision: { type: 'boolean' },
      'dry-run': { type: 'boolean' },
    },
  })
  const target = values.target
  const production = target === 'production'
  const policy = deliveryPolicy(project, env.HOME)
  const { executor, actor } = policy
  const origin = webUrl({ ...env, AICO_WEB_URL: undefined })
  if (
    (preparing && (target !== 'review' || !preparing.peer || values.peer !== preparing.peer)) ||
    (!production && target !== 'review') ||
    (values.provision && (!production || !values.peer)) ||
    !origin ||
    !executor ||
    executor.sourceGithubCli ||
    !executor.sourceTokenFile ||
    !executor.reviewPeers ||
    (production &&
      (executor.production?.branch !== 'release/public' ||
        !executor.production.sources ||
        !Array.isArray(executor.production.actors)))
  )
    throw new DeploymentError(
      'Select sync --target review or production on the project hub. Provision one production peer at a time.',
    )
  const peers = Object.entries(executor.reviewPeers).filter(
    ([p, name]) =>
      peerName.test(p) &&
      (!values.peer || values.peer === p) &&
      (!production ||
        (executor.production?.actors.includes(name) &&
          Object.hasOwn(executor.production.sources, p))),
  )
  if (!peers.length) throw new DeploymentError('No configured guest matches.')
  const online = async () => {
    const fleet: Fleet = JSON.parse(await command(root, ['aico', 'remote', 'list']))
    return new Set(
      fleet.filter((p) => p.state === 'connected' && p.exec === true).map((p) => p.host),
    )
  }
  const checkPolicy = () => {
    preparing?.recheck()
    if (JSON.stringify(deliveryPolicy(project, env.HOME)) !== JSON.stringify(policy))
      throw new Error('Policy changed.')
  }
  if (!production && !preparing && !values['dry-run'])
    await reconcileReviewDelivery({ root, project, actor, executor }, checkPolicy)
  const initial = await online()
  const results: Result[] = peers
    .filter(([p]) => !initial.has(p))
    .map(([peer]) => ({ peer, state: 'offline' }))
  if (results.length === peers.length) return { results }
  const tip = await (production ? productionReader : reviewReader)({
    root,
    project,
    actor,
    executor,
  })
  const upstream = await tip()
  await withReviewRepo(
    root,
    executor.source,
    executor.sourceTokenFile,
    upstream,
    true,
    checkPolicy,
    async (repo) => {
      for (const [peer, expectedActor] of peers) {
        if (!initial.has(peer)) continue
        let step: Step = 'authorize'
        let pins: Pins | undefined
        let pending: string | undefined
        const run: Run = (args, input) =>
          command(root, ['aico', 'remote', 'exec', peer, '--', ...args], input)
        const sync = async (): Promise<State> => {
          checkPolicy()
          const grant = await authorize(origin, project, peer, target)
          const projection = production
            ? executor.production?.sources[peer]
            : executor.reviewSources?.[peer]
          if (
            !grant ||
            grant.actor !== expectedActor ||
            (!production && grant.dedicated !== dedicatedReviewPeer(executor, peer)) ||
            (grant.ownerGuest === true) !== (expectedActor === actor) ||
            (!production && grant.ownerGuest && projection) ||
            (production &&
              (!projection?.checkout ||
                projection.checkout === executor.reviewSources?.[peer]?.checkout))
          )
            return 'not-authorized'
          if (!(await online()).has(peer)) return 'offline'
          step = 'inspect'
          if (
            production &&
            projection &&
            (values.provision
              ? projection.guestBase || projection.sourceBase
              : !oid.test(projection.guestBase) || !oid.test(projection.sourceBase))
          )
            return 'protected'
          const setup =
            values.provision && projection
              ? {
                  project,
                  source: executor.source,
                  checkout: projection.checkout,
                  actor: expectedActor,
                  run,
                }
              : undefined
          const projectedBranch = production ? ('release/public' as const) : undefined
          const plan = setup
            ? ({ state: await productionDestination(setup) } as const)
            : projection
              ? await planReviewSync({
                  root,
                  peer,
                  repo,
                  projection,
                  branch: projectedBranch,
                  source: executor.source,
                  upstream,
                })
              : await fullPlan(project, expectedActor, executor.source, run, repo, upstream)
          if (preparing && 'revision' in plan && plan.revision !== preparing.revision)
            return plan.state === 'current' ? 'updated' : 'busy'
          // A full editor may submit through the hub without ever running
          // git fetch. Repair an older tracking ref only on a verified mirror.
          if (
            plan.state === 'current' &&
            'tracking' in plan &&
            !values['dry-run'] &&
            !projection &&
            !production &&
            oid.test(plan.tracking) &&
            (grant.ownerGuest || hubReviewPack(executor, peer, expectedActor))
          ) {
            try {
              repo.git(['merge-base', '--is-ancestor', plan.tracking, upstream])
            } catch {
              return 'current' // A concurrent or unrelated fetch owns this ref.
            }
            checkPolicy()
            await run(
              reviewGit(
                plan.checkout,
                'update-ref',
                '--no-deref',
                'refs/remotes/origin/preview/review',
                upstream,
                plan.tracking,
              ),
            )
          }
          if (plan.state === 'ahead') pending = plan.revision
          if (plan.state !== 'ready' || values['dry-run']) return plan.state
          step = 'coordinate'
          const transfer = async (ensure?: () => Promise<void>): Promise<State> => {
            const recheck = async () => {
              checkPolicy()
              if (!(await online()).has(peer) || (await tip()) !== upstream)
                throw new Error('Review route changed.')
              await ensure?.()
              const latest = await authorize(origin, project, peer, target)
              checkPolicy()
              if (JSON.stringify(latest) !== JSON.stringify(grant))
                throw new Error('Review route changed.')
            }
            step = 'transfer'
            if (setup) {
              pins = await provisionProduction({ ...setup, upstream, repo, recheck })
              return pins ? 'provisioned' : 'protected'
            }
            if ('patch' in plan && projection) {
              return applyReviewSync({
                ...plan,
                checkout: projection.checkout,
                preparingSession: preparing?.session,
                branch: projectedBranch,
                project,
                run,
                upstream,
                recheck,
              })
            }
            if ('checkout' in plan && !projection && !production) {
              return fastForwardReview({
                ...plan,
                preparingSession: preparing?.session,
                project,
                run,
                upstream,
                recheck,
                receive: async () => {
                  const pack = !!grant.ownerGuest || hubReviewPack(executor, peer, expectedActor)
                  if (!pack) await recheck()
                  await receiveSource(
                    run,
                    plan.checkout,
                    upstream,
                    plan.revision,
                    repo,
                    pack,
                    recheck,
                  )
                  step = 'verify'
                },
              })
            }
            throw new Error('Review route mismatch.')
          }
          return production ? coordinateProduction(project, env, transfer) : transfer()
        }
        try {
          results.push({
            peer,
            state: await withSyncLock(project, env, peer, sync, target),
            ...pins,
            ...(pending && { revision: pending }),
          })
        } catch {
          if (!(await online()).has(peer)) results.push({ peer, state: 'offline' })
          else results.push({ peer, state: 'failed', step })
        }
      }
    },
    production ? 'release/public' : branch,
  )
  return { upstream, results }
}

// Called before a Review edit, never on a timer. The caller can select only
// its own registered checkout. The hub derives guest and target independently.
export async function prepareReview(
  project: string,
  registered: string,
  env: NodeJS.ProcessEnv,
  select: (root: string) => string,
) {
  let policy: ReturnType<typeof deliveryPolicy>
  try {
    policy = deliveryPolicy(project, env.HOME)
  } catch {
    return { state: 'unmanaged' }
  }
  const { actor, executor, reviewHub } = policy
  if (!reviewHub && (!executor || executor.sourceGithubCli || !executor.targets.review))
    return { state: 'unmanaged' }
  const source = reviewHub?.source ?? executor?.source
  const session = teamSession(env) || undefined
  const inspect = async () => {
    const checkout = select(reviewHub?.checkout ?? registered)
    const read = (...args: string[]) =>
      git(checkout, ['--no-optional-locks', '-c', 'core.fsmonitor=false', ...args]).trim()
    if (
      (reviewHub && realpathSync(checkout) !== realpathSync(reviewHub.checkout ?? registered)) ||
      read('branch', '--show-current') !== branch ||
      !source ||
      !matchesReviewSource(read('config', '--get-all', 'remote.origin.url'), source)
    )
      return { state: 'protected' }
    const revision = read('rev-parse', 'HEAD')
    if (!oid.test(revision)) return { state: 'protected' }
    if (read('status', '--porcelain', '--untracked-files=all', '--ignore-submodules=none'))
      return { state: 'busy', revision }
    if (reviewHub) {
      const origin = webUrl({ ...env, AICO_WEB_URL: undefined })
      if (!origin) return { state: 'offline', revision }
      const response = await fetch(`${origin}/api/projects/${project}/delivery/review`, {
        method: 'POST',
        redirect: 'error',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          op: 'review-preview',
          action: 'prepare',
          project,
          source,
          revision,
          session,
        }),
      }).catch(() => null)
      if (!response || response.status === 503) return { state: 'offline', revision }
      if (response.status === 403) return { state: 'not-authorized', revision }
      const result = (await response.json()) as Record<string, string>
      if (
        !response.ok ||
        result?.target !== 'review' ||
        result.source !== source ||
        result.project !== project ||
        result.revision !== revision ||
        ![
          'current',
          'updated',
          'ahead',
          'diverged',
          'busy',
          'offline',
          'protected',
          'not-authorized',
          'failed',
        ].includes(result.state) ||
        (result.upstream !== undefined && !oid.test(result.upstream))
      )
        return { state: 'failed', revision }
      return { state: result.state, revision, upstream: result.upstream }
    }
    if (!executor || executor.sourceGithubCli || !executor.sourceTokenFile)
      return { state: 'unmanaged' }
    const recheck = () => {
      if (
        JSON.stringify(deliveryPolicy(project, env.HOME)) !== JSON.stringify(policy) ||
        read('branch', '--show-current') !== branch ||
        read('rev-parse', 'HEAD') !== revision
      )
        throw new Error('Review checkout changed.')
    }
    const tip = await reviewReader({ root: checkout, project, actor, executor })
    const upstream = await tip()
    recheck()
    if (upstream === revision) return { state: 'current', revision, upstream }
    const state = await withReviewRepo(
      checkout,
      source,
      executor.sourceTokenFile,
      upstream,
      true,
      recheck,
      async (repo) => {
        const plan = await fullHistory(
          { checkout, revision, read: async (...args) => read(...args) },
          repo,
          upstream,
        )
        if (plan.state !== 'ready') return plan.state
        const run: Run = ([cmd, ...args], input) => managed(checkout, args, input, cmd)
        return fastForwardReview({
          ...plan,
          project,
          upstream,
          run,
          preparingSession: session,
          receive: () =>
            receiveSource(run, checkout, upstream, revision, repo, true, async () => recheck()),
          recheck: async () => {
            recheck()
            if ((await tip()) !== upstream) throw new Error('Review source changed.')
          },
        })
      },
    )
    return { state, revision, upstream }
  }
  try {
    return await (reviewHub ? inspect() : withSyncLock(project, env, 'owner', inspect))
  } catch {
    return { state: 'failed' }
  }
}
