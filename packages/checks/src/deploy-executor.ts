// Copy into the private executor as executor.ts with policy.json and deploy.yml.
// Intentionally standalone. It runs only on trusted jobs, never in the source checkout.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { appendFileSync, lstatSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

interface Worker {
  worker: string
  branch: string
  hostname: string
  workflowSha256?: string
  workflowMessagePrefix?: string
}
interface Policy {
  project: string
  source: string
  actors: Record<string, string>
  /** The authenticated hub may relay only these members' shared Review previews. */
  reviewHub?: Record<string, string | string[]>
  ownerLogin: string
  compatibilityDate: string
  accessOrigin: string
  stageFromReview: boolean
  targets: Record<string, Worker>
}

function requireProof(condition: unknown, reason: string): asserts condition {
  if (!condition) throw new Error(reason)
}
const slug = /^[a-z][a-z0-9-]*$/
const revisionPattern = /^[0-9a-f]{40}$/
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/
const env = process.env

export function authorize(policy: Policy, inputs: Record<string, string>, login: string) {
  const { target, actor, action, revision, version } = inputs
  const live = target === 'production'
  const route = policy.targets[target]
  const members =
    policy.reviewHub && Object.hasOwn(policy.reviewHub, login) ? policy.reviewHub[login] : undefined
  const delegated =
    target === 'review' &&
    action === 'preview' &&
    (Array.isArray(members) ? members.includes(actor) : members === actor)
  requireProof(
    Object.hasOwn(policy.actors, login) &&
      (policy.actors[login] === actor || delegated) &&
      slug.test(actor) &&
      !['production', 'review', 'mine'].includes(actor) &&
      (target === actor || target === 'review' || live) &&
      Object.hasOwn(policy.targets, target) &&
      policy.project === inputs.project &&
      policy.source === inputs.source &&
      route.worker === inputs.worker &&
      route.hostname === inputs.hostname &&
      route.branch === inputs.branch &&
      route.branch === (live ? 'main' : `preview/${target}`) &&
      slug.test(route.worker) &&
      /^[a-z0-9.-]+$/.test(route.hostname) &&
      !Object.entries(policy.targets).some(
        ([key, value]) =>
          key !== target && (value.worker === route.worker || value.hostname === route.hostname),
      ),
    'Unauthorized target.',
  )
  if (action === 'inspect' && !revision && !version) return `inspect-${target}`
  requireProof(revisionPattern.test(revision), 'Invalid source revision.')
  if (!live && action === 'preview' && !version && !route.workflowSha256) return `preview-${target}`
  requireProof(uuid.test(version), 'Invalid Worker version.')
  if (
    live &&
    action === 'stage' &&
    policy.stageFromReview === true &&
    policy.targets.review &&
    policy.targets.review.branch === 'preview/review'
  )
    return 'stage-production'
  requireProof(action === 'rollback' || (live && action === 'production'), 'Invalid operation.')
  return live ? 'production' : `preview-${target}`
}

export function approved(reviews: unknown, login: string) {
  return (
    Array.isArray(reviews) &&
    reviews.length === 1 &&
    reviews[0]?.user?.login === login &&
    reviews[0].state === 'approved' &&
    Array.isArray(reviews[0].environments) &&
    reviews[0].environments.length === 1 &&
    reviews[0].environments[0]?.name === 'production'
  )
}

// This allowlist is the executor's, independent of the untrusted build and
// its own tests. No bindings, Worker code, config or routing directives.
const allowed =
  /^(?:_next\/static\/[\w-]+\/[\w.-]+\.(?:js|css|png|woff2)|(?:about\/|404\/|_not-found\/|churches\/sample-\d+\/)?(?:index\.html|(?:index|__next[\w.$-]*)\.txt)|404\.html|dm-sans-license\.txt)$/
export function staticDigest(root: string, branch: string, revision: string) {
  const hash = createHash('sha256')
  const seen = new Set<string>()
  const walk = (name: string) => {
    const full = join(root, name)
    const info = lstatSync(full)
    if (info.isDirectory()) {
      for (const child of readdirSync(full).sort()) walk(join(name, child))
      return
    }
    const photo = /^_next\/static\/media\/[\w.-]+\.jpg$/.test(name)
    requireProof(
      info.isFile() && info.nlink === 1 && (allowed.test(name) || photo),
      'Unexpected static file.',
    )
    const bytes = readFileSync(full)
    if (photo)
      requireProof(
        bytes.length >= 5 &&
          bytes.readUIntBE(0, 3) === 0xffd8ff &&
          bytes.readUInt16BE(bytes.length - 2) === 0xffd9,
        'Unexpected JPEG content.',
      )
    if (!/\.(png|woff2)$/.test(name)) {
      const text = bytes.toString('utf8')
      requireProof(
        !/\/api\/|-----BEGIN [^\n]+PRIVATE KEY|sourceMappingURL=|[\w.+-]+@gmail\.com/i.test(text),
        'Unexpected private content.',
      )
      if (name === 'index.html') {
        for (const identity of [
          `data-branch="${branch}"`,
          `data-revision="${revision}"`,
          `>${revision.slice(0, 8)}</code>`,
          'content="noindex, nofollow"',
          'content="no-referrer"',
        ])
          requireProof(text.includes(identity), 'Wrong build or privacy metadata.')
      }
    }
    seen.add(name)
    hash.update(`${name}\0`).update(createHash('sha256').update(bytes).digest())
  }
  walk('')
  for (const file of [
    'index.html',
    'about/index.html',
    'churches/sample-1/index.html',
    'dm-sans-license.txt',
  ])
    requireProof(seen.has(file), 'Incomplete static preview.')
  return hash.digest('hex')
}

async function github(path: string, token: string | undefined) {
  requireProof(token, 'GitHub connection missing.')
  const response = await fetch(`https://api.github.com/repos/${path}`, {
    redirect: 'error',
    headers: { authorization: `Bearer ${token}` },
  })
  requireProof(response.ok, 'GitHub verification failed.')
  return response.json()
}

async function cloud(
  worker: Worker,
  resource: string,
  token: string | undefined,
  body?: object,
  collection = 'scripts',
) {
  requireProof(token && env.CLOUDFLARE_ACCOUNT_ID, 'Worker connection missing.')
  const url = `https://api.cloudflare.com/client/v4/accounts/${env.CLOUDFLARE_ACCOUNT_ID}/workers/${collection}/${worker.worker}/${resource}`
  const response = await fetch(url, {
    redirect: 'error',
    method: body ? 'POST' : 'GET',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  })
  const data = (await response.json()) as { success: boolean; result: Record<string, unknown> }
  requireProof(response.ok && data.success === true, 'Worker request failed.')
  return data.result
}

function field(value: unknown, key: string) {
  requireProof(value && typeof value === 'object', 'Invalid provider response.')
  return (value as Record<string, unknown>)[key]
}

async function snapshot(worker: Worker, token = env.CLOUDFLARE_API_TOKEN) {
  const deployments = (await cloud(worker, 'deployments', token)).deployments
  const versions = (await cloud(worker, 'versions?deployable=true', token)).items
  // The script endpoint identifies deployable versions but may omit their
  // messages. Join the Workers versions API by ID, never by position.
  const annotated = await cloud(worker, 'versions?per_page=100', token, undefined, 'workers')
  requireProof(Array.isArray(annotated), 'Version messages unavailable.')
  const messages = new Map(
    annotated.map((item) => [item.id, item.annotations?.['workers/message']]),
  )
  const active = Array.isArray(deployments) && field(deployments[0], 'versions')
  requireProof(
    Array.isArray(active) &&
      active.length === 1 &&
      active[0].percentage === 100 &&
      uuid.test(active[0].version_id) &&
      Array.isArray(versions),
    'Traffic is split or unverified.',
  )
  const records = versions.map((item) => {
    const message = messages.get(item.id) ?? item.annotations?.['workers/message']
    const created = item.metadata?.created_on ?? item.created_on
    const match = /^aico ([0-9a-f]{40}) ([0-9a-f]{64})(?: (\d+))?$/.exec(message)
    const native =
      worker.workflowSha256 &&
      worker.workflowMessagePrefix &&
      typeof message === 'string' &&
      message.startsWith(worker.workflowMessagePrefix) &&
      message.slice(worker.workflowMessagePrefix.length)
    requireProof(
      uuid.test(item.id) && Number.isFinite(Date.parse(created)),
      'Invalid Worker history.',
    )
    return {
      version: String(item.id),
      created: String(created),
      revision: match?.[1] ?? (native && revisionPattern.test(native) ? native : null),
      sha256: match?.[2] ?? null,
      build: match?.[3] ?? null,
    }
  })
  return { active: String(active[0].version_id), versions: records }
}

async function protectedHost(policy: Policy, worker: Worker, isPublic: boolean) {
  const domain = await cloud(worker, 'subdomain', env.CLOUDFLARE_API_TOKEN)
  requireProof(
    domain.enabled === false && domain.previews_enabled === false,
    'Alternate Worker URLs are enabled.',
  )
  if (isPublic) return
  for (const path of ['/', '/about/', '/_next/static/site.js']) {
    const response = await fetch(`https://${worker.hostname}${path}`, { redirect: 'manual' })
    const location = response.headers.get('location')
    requireProof(
      response.status === 302 && location && new URL(location).origin === policy.accessOrigin,
      'Private access check failed.',
    )
  }
}

async function atTip(policy: Policy, source: Worker, sha: string) {
  const ref = await github(`${policy.source}/git/ref/heads/${source.branch}`, env.SOURCE_READ)
  requireProof(
    field(ref, 'ref') === `refs/heads/${source.branch}` &&
      field(field(ref, 'object'), 'sha') === sha,
    'Branch changed before upload.',
  )
}

async function reviewBuild(policy: Policy, revision: string, version: string) {
  const review = policy.targets.review
  requireProof(env.REVIEW_READ, 'Review metadata connection missing.')
  const current = await snapshot(review, env.REVIEW_READ)
  const artifact = current.versions.find((item) => item.version === version)
  requireProof(
    current.active === version &&
      artifact &&
      artifact.revision === revision &&
      artifact.build &&
      artifact.sha256,
    'Only the active review artifact may be staged.',
  )
  await atTip(policy, review, revision)
  return artifact
}

async function execute() {
  const policy: Policy = JSON.parse(readFileSync('policy.json', 'utf8'))
  // GitHub drops optional empty strings. Keep the receipt identical to the
  // dispatch request without relaxing the client's comparison of any field.
  const inputs: Record<string, string> = {
    revision: '',
    version: '',
    ...JSON.parse(env.DEPLOY_INPUTS ?? ''),
  }
  const { action, target, revision, version } = inputs
  const { GITHUB_RUN_ID: run, GITHUB_ACTOR: login, GITHUB_REPOSITORY: repo } = env
  requireProof(
    run &&
      login &&
      repo &&
      env.GITHUB_RUN_ATTEMPT === '1' &&
      env.GITHUB_REF === `refs/heads/${env.DEFAULT_BRANCH}` &&
      repo !== policy.source,
    'Unexpected execution context.',
  )
  const environment = authorize(policy, inputs, login)
  if (env.PREVIEW_ONLY === 'true') requireProof(target !== 'production', 'No production route.')
  const worker = policy.targets[target]
  const output = (value: string) => appendFileSync(env.GITHUB_OUTPUT ?? '', value + '\n')
  if (process.argv[2] === 'plan') {
    output(`environment=${environment}`)
    if (env.PREVIEW_ONLY === 'true')
      output(`credential=WORKER_${environment.toUpperCase().replaceAll('-', '_')}`)
    return
  }
  requireProof(env.DEPLOY_ENVIRONMENT === environment, 'Wrong environment.')
  if (process.argv[2] === 'review') {
    output(`build=${(await reviewBuild(policy, revision, version)).build}`)
    return
  }
  if (environment === 'production') {
    const reviews = await github(`${repo}/actions/runs/${run}/approvals`, env.GITHUB_TOKEN)
    requireProof(
      approved(reviews, policy.ownerLogin),
      'Owner approval of this exact run is required.',
    )
  }
  const evidence = (current: Awaited<ReturnType<typeof snapshot>>) => {
    writeFileSync('evidence.json', JSON.stringify({ ...inputs, run, ...current }), { flag: 'wx' })
  }
  const before = await snapshot(worker)
  if (action === 'inspect') return evidence(before)
  await protectedHost(policy, worker, target === 'production')
  let expected = version
  if (action === 'preview' || action === 'stage') {
    const stage = action === 'stage'
    const source = stage ? policy.targets.review : worker
    const digest = staticDigest('out', source.branch, revision)
    if (stage) {
      const reviewed = await reviewBuild(policy, revision, version)
      requireProof(
        reviewed.sha256 === digest && !before.versions.some((item) => item.revision === revision),
        'Staging needs the exact reviewed build and a new revision.',
      )
    }
    writeFileSync(
      'assets.json',
      JSON.stringify({
        name: worker.worker,
        compatibility_date: policy.compatibilityDate,
        workers_dev: false,
        preview_urls: false,
        assets: {
          directory: './out',
          html_handling: 'auto-trailing-slash',
          not_found_handling: 'none',
        },
      }),
      { flag: 'wx' },
    )
    await atTip(policy, source, revision)
    execFileSync(
      'node_modules/.bin/wrangler',
      [
        'versions',
        'upload',
        '--config',
        'assets.json',
        '--message',
        `aico ${revision} ${digest} ${run}`,
      ],
      {
        stdio: 'pipe',
        env: {
          PATH: env.PATH,
          HOME: env.HOME,
          CLOUDFLARE_API_TOKEN: env.CLOUDFLARE_API_TOKEN,
          CLOUDFLARE_ACCOUNT_ID: env.CLOUDFLARE_ACCOUNT_ID,
          WRANGLER_SEND_METRICS: 'false',
          CI: 'true',
        },
      },
    )
    const uploaded = await snapshot(worker)
    const candidates = uploaded.versions.filter(
      (item) => item.revision === revision && item.sha256 === digest && item.build === run,
    )
    requireProof(
      candidates.length === 1 && uploaded.active === before.active,
      'Staged upload or unchanged traffic not verified.',
    )
    if (stage) {
      await protectedHost(policy, worker, true)
      return evidence(uploaded)
    }
    expected = candidates[0].version
  } else {
    const candidates = before.versions.filter((item) => item.revision === revision)
    requireProof(
      (action !== 'production' || candidates.length === 1) &&
        candidates.some(
          (item) => item.version === version && (item.sha256 || worker.workflowSha256),
        ),
      'Version does not match this Worker and revision.',
    )
  }
  await cloud(worker, 'deployments', env.CLOUDFLARE_API_TOKEN, {
    strategy: 'percentage',
    versions: [{ percentage: 100, version_id: expected }],
  })
  const after = await snapshot(worker)
  requireProof(after.active === expected, 'The requested version is not active.')
  await protectedHost(policy, worker, target === 'production')
  evidence(after)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  execute().catch(() => {
    console.error(
      'Deployment verification failed. Check the active version before trying another release.',
    )
    process.exitCode = 1
  })
}
