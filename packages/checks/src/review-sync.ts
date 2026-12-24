import { execFile } from 'node:child_process'
import { homedir } from 'node:os'
import { isAbsolute, join, normalize } from 'node:path'
import { parseArgs } from 'node:util'
import { productionReader, reviewReader } from './deploy'
import { DeploymentError, type ReviewSourceRepo, withReviewRepo } from './deploy-source'
import { productionDestination, provisionProduction } from './production-sync'
import { deliveryPolicy } from './review'
import { applyReviewSync, fastForwardReview } from './review-apply'
import { planReviewSync } from './review-source'
import { webUrl } from './status'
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
type Result = { peer: string; state: State; step?: Step } & Partial<Pins>

function managed(root: string, args: string[], input?: string | Buffer): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      join(homedir(), '.local/bin/st'),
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

// Read only the guest's designated checkout, not the default working tree.
// It may have a separate personal branch and unpublished work.
const location = `import json, os, sys
with open(os.path.expanduser('~/.config/aico/delivery.json')) as file:
    route = json.load(file)['projects'][sys.argv[1]]
assert route["actor"] == sys.argv[2] and route["reviewHub"]["source"] == sys.argv[3]
print(route["reviewHub"]["checkout"])`

async function fullPlan(
  project: string,
  actor: string,
  source: string,
  run: Run,
  repo: ReviewSourceRepo,
  upstream: string,
) {
  const checkout = (
    await run(['/usr/bin/python3', '-I', '-c', location, project, actor, source])
  ).trimEnd()
  if (!isAbsolute(checkout) || normalize(checkout) !== checkout || /[\p{C}]/u.test(checkout))
    throw new Error('Invalid checkout.')
  const read = async (...args: string[]) =>
    (await run(['/usr/bin/git', '-C', checkout, ...args])).trim()
  if (
    (await read('rev-parse', '--show-toplevel')) !== checkout ||
    (await read('branch', '--show-current')) !== branch ||
    (await read('remote', 'get-url', 'origin')).replace(/\.git$/, '') !==
      `https://github.com/${source}`
  )
    return { state: 'protected' } as const
  const revision = await read('rev-parse', 'HEAD')
  if (!oid.test(revision)) throw new Error('Missing Review checkout.')
  if (revision === upstream) return { state: 'current' } as const
  try {
    repo.git(['merge-base', '--is-ancestor', revision, upstream])
  } catch {
    return { state: 'diverged' } as const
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
  owner: boolean,
) {
  const git = [
    '/usr/bin/env',
    'GIT_TERMINAL_PROMPT=0',
    'GIT_NO_REPLACE_OBJECTS=1',
    '/usr/bin/git',
    '-C',
    checkout,
  ]
  if (owner) {
    // This is the owner's full mirror. Its VM has no GitHub credentials.
    // Dedicated guests never reach this branch and receive filtered diffs only.
    if (!repo.ownerPack) throw new Error('No verified source pack.')
    await run([...git, 'index-pack', '--strict', '--stdin'], repo.ownerPack(revision))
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
async function coordinate(
  project: string,
  env: NodeJS.ProcessEnv,
  target: Target,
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
  const args = ['--branch', target === 'production' ? 'release/public' : branch, '--path', '.']
  if ((await work(['list'])).code) throw new Error('Team work unavailable.')
  if (!(await work(['check', ...args])).result.clear) return 'busy'
  const { result, code } = await work([
    'start',
    '--title',
    target === 'production' ? 'Sync the production checkout' : 'Sync the shared Review checkout',
    ...args,
  ])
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
  const policy = deliveryPolicy(project)
  const { executor, actor } = policy
  const origin = webUrl({ ...env, AICO_WEB_URL: undefined })
  if (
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
  const checkPolicy = () => {
    if (JSON.stringify(deliveryPolicy(project)) !== JSON.stringify(policy))
      throw new Error('Policy changed.')
  }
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
            (!production && grant.dedicated !== !!projection) ||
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
          if (plan.state !== 'ready' || values['dry-run']) return plan.state
          step = 'coordinate'
          return coordinate(project, env, target, async (ensure) => {
            const recheck = async () => {
              checkPolicy()
              const latest = await authorize(origin, project, peer, target)
              if (
                JSON.stringify(latest) !== JSON.stringify(grant) ||
                !(await online()).has(peer) ||
                (await tip()) !== upstream
              )
                throw new Error('Review route changed.')
              await ensure()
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
                project,
                run,
                upstream,
                recheck,
                receive: async () => {
                  await recheck()
                  await receiveSource(
                    run,
                    plan.checkout,
                    upstream,
                    plan.revision,
                    repo,
                    !!grant.ownerGuest,
                  )
                  step = 'verify'
                },
              })
            }
            throw new Error('Review route mismatch.')
          })
        }
        try {
          results.push({ peer, state: await sync(), ...pins })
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
