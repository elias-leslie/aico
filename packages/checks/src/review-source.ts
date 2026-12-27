import { createHash } from 'node:crypto'
import { isAbsolute, normalize } from 'node:path'
import config from '../data/deploy.json' with { type: 'json' }
import production from '../data/production-projection.json' with { type: 'json' }
import {
  checkPreviewBuild,
  checkSharedPlans,
  checkSharedTree,
  ReviewBusy,
  ReviewCheckFailed,
  ReviewDenied,
  type ReviewSourceRepo,
  ReviewTipChanged,
  ReviewUnavailable,
} from './deploy-source'

import {
  fullCheckout,
  onGuest,
  recheckCheckout,
  reviewGit,
  taskCheckout,
} from './review-source-guest'

export type { ReviewSourceRepo } from './deploy-source'

export interface ReviewProjection {
  checkout: string
  guestBase: string
  sourceBase: string
}

type ReviewSource = {
  branch?: 'release/public'
  taskBranch?: string
  project?: string
  actor?: string
  useHubPack?: boolean
  root: string
  peer: string
  source: string
  upstream: string
  revision: string
  projection: ReviewProjection
  dryRun: boolean
  recheck(): void
  submit?(output: ReviewResult, push: () => Promise<void>): Promise<void>
  withSourceRepo<T>(use: (repo: ReviewSourceRepo) => Promise<T>): Promise<T>
}

export type ReviewResult = {
  revision: string
  guestRevision: string
  baseRevision?: string
  checkedRevision?: string
  changedPaths?: string[]
  includedRevisions?: string[]
  recheckGuest?(): Promise<void>
}

const sha = /^[0-9a-f]{40}$/
const guest = /^collab-[a-z0-9][a-z0-9-]{0,24}$/
const guestBranch = (opts: Pick<ReviewSource, 'branch' | 'taskBranch'>) =>
  `refs/heads/${opts.branch ?? opts.taskBranch ?? 'preview/review'}`
const pathSegment = /^[A-Za-z0-9_()[\]@-][A-Za-z0-9_.()[\]@-]*$/
const assetExtension =
  /\.(?:avif|css|gif|html|ico|jpe?g|js|json|jsx|md|mjs|mts|png|svg|ts|tsx|txt|webp|woff2?)$/i
const fixedConfig =
  /(?:^|[.-])(?:config|lock)(?:[.-]|$)|^(?:package\.json|tsconfig(?:\.|$)|wrangler(?:\.|$))/i
const utf8 = new TextDecoder('utf-8', { fatal: true })

function invalid() {
  return new ReviewDenied('The guest Review revision does not match its approved projection.')
}

function stale() {
  return new ReviewTipChanged(
    'The guest and current Review tip have different shared files. Refresh the guest checkout before publishing.',
  )
}

type Entry = { mode: string; hash: string }
type Manifest = Map<string, Entry>

function tree(output: string | Buffer): Manifest {
  const manifest: Manifest = new Map()
  const raw = typeof output === 'string' ? output : utf8.decode(output)
  if (raw && !raw.endsWith('\0')) throw invalid()
  for (const entry of raw.split('\0').slice(0, -1)) {
    const match = /^([0-7]{6}) (?:blob|commit) ([0-9a-f]{40})\t([^\r\n\t]+)$/.exec(entry)
    if (!match || manifest.has(match[3])) throw invalid()
    manifest.set(match[3], { mode: match[1], hash: match[2] })
  }
  return manifest
}

const same = (one?: Entry, two?: Entry) => one?.mode === two?.mode && one?.hash === two?.hash
const regular = (entry: Entry) => entry.mode === '100644' || entry.mode === '100755'
const paths = (...trees: Manifest[]) => new Set(trees.flatMap((input) => [...input.keys()]))

function guestGit(root: string, peer: string, checkout: string, args: string[], input?: string) {
  return onGuest(root, peer, reviewGit(checkout, ...args), input)
}

function message(peer: string, baseline: ReviewProjection, revision: string, label: string) {
  return [
    `Import dedicated guest ${label} source`,
    '',
    `Aico-${label}-Peer: ${peer}`,
    `Aico-${label}-Guest-Base: ${baseline.guestBase}`,
    `Aico-${label}-Source-Base: ${baseline.sourceBase}`,
    `Aico-${label}-Guest-Revision: ${revision}`,
  ].join('\n')
}

function previousGuest(
  repo: ReviewSourceRepo,
  peer: string,
  projection: ReviewProjection,
  upstream: string,
  label: string,
  lineage?: Set<string>,
) {
  const { guestBase, sourceBase } = projection
  const imports = repo.git([
    'log',
    ...(lineage ? [] : ['-1']),
    '--topo-order',
    '-z',
    `--grep=^Aico-${label}-Peer: ${peer}$`,
    '--format=%H%n%B',
    `${sourceBase}..${upstream}`,
  ])
  for (const record of imports.split('\0').filter(Boolean)) {
    const previous = record.trimEnd()
    const hubTip = previous.split('\n', 1)[0]
    const revision = /\nAico-(?:Review|Production)-Guest-Revision: ([0-9a-f]{40})$/.exec(
      previous,
    )?.[1]
    if (
      !sha.test(hubTip) ||
      !revision ||
      `${hubTip}\n${message(peer, projection, revision, label)}` !== previous
    )
      throw stale()
    if (!lineage || lineage.has(revision)) return { guestTip: revision, hubTip }
  }
  return { guestTip: guestBase, hubTip: sourceBase }
}

async function readBlobs(
  fetch: (ids: string) => Promise<Buffer>,
  hashes: string[],
  repo: ReviewSourceRepo,
) {
  if (!hashes.length) return
  const data = await fetch(hashes.join('\n') + '\n')
  let offset = 0
  for (const hash of hashes) {
    const line = data.indexOf(10, offset)
    const header =
      line < 0
        ? undefined
        : /^([0-9a-f]{40}) blob (\d+)$/.exec(data.toString('ascii', offset, line))
    const length = Number(header?.[2])
    const end = line + 1 + length
    if (header?.[1] !== hash || !Number.isSafeInteger(length) || data[end] !== 10) throw invalid()
    const contents = data.subarray(line + 1, end)
    if (repo.git(['hash-object', '-w', '--no-filters', '--stdin'], contents).trim() !== hash)
      throw invalid()
    offset = end + 1
  }
  if (offset !== data.length) throw invalid()
}

type ReviewWorkspace = Pick<
  ReviewSource,
  'root' | 'peer' | 'source' | 'upstream' | 'projection' | 'branch' | 'taskBranch'
>

async function reviewCheckout(options: ReviewWorkspace, expected?: string) {
  const { root, peer, source, upstream, projection } = options
  const { checkout, guestBase, sourceBase } = projection
  const policy = options.branch
    ? production
    : config.reviewProjections.find((row) => row.source === source)
  const branch = guestBranch(options)
  const label = options.branch ? 'Production' : 'Review'
  if (
    !policy ||
    policy.source !== source ||
    !guest.test(peer) ||
    ![upstream, guestBase, sourceBase].every((oid) => sha.test(oid)) ||
    !isAbsolute(checkout) ||
    normalize(checkout) !== checkout ||
    /[\p{C}]/u.test(checkout)
  )
    throw invalid()

  const remote = (...args: string[]) => guestGit(root, peer, checkout, args)
  const listGuest = async (oid: string) => tree(await remote('ls-tree', '-rz', '--full-tree', oid))
  const [guestTip, toplevel, baseIdentity, baseline] = await Promise.all([
    remote('rev-parse', '--verify', branch),
    remote('rev-parse', '--show-toplevel'),
    remote('rev-parse', '--verify', guestBase + '^{commit}'),
    listGuest(guestBase),
  ])
  const revision = guestTip.toString('ascii').trim()
  if (expected !== undefined && expected !== revision) throw stale()
  if (
    !sha.test(revision) ||
    toplevel.toString('utf8').trimEnd() !== checkout ||
    baseIdentity.toString('ascii').trim() !== guestBase
  )
    throw invalid()

  if (
    options.branch &&
    (await remote('rev-parse', '--symbolic-full-name', 'HEAD')).toString('utf8').trimEnd() !==
      branch
  )
    throw invalid()
  return { remote, listGuest, revision, baseline, policy, label, branch }
}

// Production starts from an explicit snapshot, never from Review or an
// unfiltered upstream history. Only the hub may change build and data inputs.
const readOnly = (path: string) =>
  production.readOnly.includes(path) ||
  /^web\/preview\/regions\/[A-Z]{2}\.json$/.test(path) ||
  /^db\/migrations\/[0-9]+_[a-z0-9_]+\.sql$/.test(path)
const editable = (path: string) =>
  production.files.includes(path) ||
  (!readOnly(path) &&
    production.directories.some((dir) => path.startsWith(`${dir}/`)) &&
    path.split('/').every((part) => pathSegment.test(part) && !fixedConfig.test(part)) &&
    /\.(?:avif|css|gif|html|ico|jpe?g|js|jsx|mjs|mts|png|sql|svg|ts|tsx|txt|webp|woff2?)$/i.test(
      path,
    ))
const visible = (path: string) => readOnly(path) || editable(path)

export function productionSnapshot(repo: ReviewSourceRepo, source: string, upstream: string) {
  if (source !== production.source || !sha.test(upstream)) throw invalid()
  const entries = tree(repo.git(['ls-tree', '-rz', '--full-tree', upstream]))
  const index: string[] = []
  for (const [path, entry] of entries) {
    if (!visible(path)) continue
    if (entry.mode !== '100644') throw invalid()
    index.push(`${entry.mode} ${entry.hash}\t${path}\0`)
  }
  if (!index.length) throw invalid()
  // This is the disposable transport repo. Generate a patch from an empty
  // tree so no removed private files or historical Git objects can travel.
  repo.git(['read-tree', '--empty'])
  const empty = repo.git(['write-tree']).trim()
  repo.git(['update-index', '-z', '--index-info'], index.join(''))
  const snapshot = repo.git(['write-tree']).trim()
  const patch = repo.git([
    'diff',
    '--binary',
    '--full-index',
    '--no-renames',
    '--no-ext-diff',
    '--no-textconv',
    '--no-color',
    '--src-prefix=a/',
    '--dst-prefix=b/',
    empty,
    snapshot,
  ])
  if (!sha.test(snapshot) || !patch || patch.includes('\uFFFD')) throw invalid()
  return { snapshot, patch }
}

function projectionRules(
  policy: (typeof config.reviewProjections)[number] | typeof production,
  original: Manifest,
  baseline: Manifest,
  current: Manifest = original,
) {
  for (const [path, entry] of baseline) {
    if (!regular(entry) || !same(entry, original.get(path))) throw invalid()
  }
  if ('readOnly' in policy) {
    for (const [path, entry] of original) {
      if (visible(path) ? !same(entry, baseline.get(path)) : baseline.has(path)) throw invalid()
    }
    return {
      retained: new Set<string>(),
      local: new Set<string>(),
      canEdit: editable,
      readOnly,
      publicCopies: [],
    }
  }
  const retained = new Set(policy.retained)
  const local = new Set(policy.guestOnly)
  const canEdit = (path: string) =>
    (policy.files.includes(path) ||
      policy.directories.some((folder) => path.startsWith(`${folder}/`))) &&
    path.split('/').every((segment) => pathSegment.test(segment) && !fixedConfig.test(segment)) &&
    assetExtension.test(path) &&
    (!original.has(path) || baseline.has(path))
  // Only the reviewed build:personal-preview and verify:personal-preview
  // addition to an already-shared manifest. No new dependency or script
  // and no guest change can ride this one-way sync.
  const manifest = policy.personalManifest
  const pinnedBuild = (path: string) =>
    path === 'web/package.json' &&
    same(baseline.get(path), { mode: '100644', hash: manifest.before }) &&
    same(current.get(path), { mode: '100644', hash: manifest.after })
  return { retained, local, canEdit, readOnly: pinnedBuild, publicCopies: policy.publicCopies }
}

// Work announcements have no checkout or Git authority. Apply the route's
// editable-path rules before signing a filename for the entire project.
export function sharedReviewPath(source: string, path: string) {
  const policy = config.reviewProjections.find((p) => p.source === source)
  if (!policy) return false
  // Parent directories of declared project paths are known folders. Don't
  // assume every extensionless name is a directory and disclose private files.
  if (policy.directories.includes(path)) return true
  if (
    policy.directories.some((dir) => path.startsWith(dir + '/')) &&
    path.split('/').every((segment) => pathSegment.test(segment) && !fixedConfig.test(segment))
  ) {
    const below = (file: string) => file.startsWith(path + '/')
    if (
      policy.files.some(below) ||
      policy.guestOnly.some(below) ||
      policy.retained.some(below) ||
      config.builds.some((build) => build.source === source && build.paths.some(below))
    )
      return true
  }
  const rules = projectionRules(policy, new Map(), new Map())
  return !rules.retained.has(path) && !rules.local.has(path) && rules.canEdit(path)
}

export type ReviewSyncPlan =
  | { state: 'current' | 'ahead' | 'diverged' | 'protected'; revision: string }
  | {
      state: 'ready'
      revision: string
      from: string
      patch: string
      paths: string[]
      expected: (Entry & { path: string })[]
    }

/** Read-only. The caller must still check for local work and compare the branch
 * with revision at apply time. Never send the guest an unfiltered Git history. */
export async function planReviewSync(
  options: ReviewWorkspace & { repo: ReviewSourceRepo },
): Promise<ReviewSyncPlan> {
  const { repo, peer, projection, upstream } = options
  const { sourceBase, guestBase } = projection
  const { remote, listGuest, baseline, policy, revision, label, branch } =
    await reviewCheckout(options)
  const diverged = { state: 'diverged', revision } as const
  const { guestTip, hubTip } = previousGuest(repo, peer, projection, upstream, label)
  // Reuse only this inspection's immutable commit tree. Branch and checkout
  // state must be read again even when the revision hasn't changed.
  const manifest = (oid: string) => (oid === guestBase ? baseline : listGuest(oid))
  const [head, subject, actual] = await Promise.all([
    remote('rev-parse', '--symbolic-full-name', 'HEAD'),
    revision === guestTip ? undefined : remote('log', '-1', '--format=%s', revision),
    manifest(revision),
  ])
  if (head.toString('utf8').trimEnd() !== branch) return diverged

  // Only an actual import or a sync at HEAD can be a starting point. A local
  // commit coincidentally matching an older Review tree is still local work.
  let from =
    subject === undefined
      ? hubTip
      : /^Sync .+ from ([0-9a-f]{40})$/.exec(subject.toString('utf8').trimEnd())?.[1]
  const pending = !from
  let checkpoint = revision
  if (pending) {
    if (options.branch) return diverged
    // A local submission may follow a sync or an earlier import. Validate
    // that exact starting tree before calling it ahead. Never apply to it.
    const prior = (
      await remote(
        'log',
        '--first-parent',
        '-1',
        '--format=%H%n%s',
        '--grep=^Sync .* from [a-f0-9]\\{40\\}$',
        `${guestTip}..${revision}`,
      )
    )
      .toString()
      .trimEnd()
    const match = /^([0-9a-f]{40})\nSync .+ from ([0-9a-f]{40})$/.exec(prior)
    if (prior && !match) return diverged
    checkpoint = match?.[1] ?? guestTip
    from = match?.[2] ?? hubTip
  }
  if (!from) return diverged
  try {
    repo.git(['merge-base', '--is-ancestor', sourceBase, hubTip])
    repo.git(['merge-base', '--is-ancestor', hubTip, from])
    repo.git(['merge-base', '--is-ancestor', from, upstream])
    if (guestBase !== guestTip) await remote('merge-base', '--is-ancestor', guestBase, guestTip)
    await remote('merge-base', '--is-ancestor', guestTip, revision)
  } catch {
    return diverged
  }

  const list = (oid: string) => tree(repo.git(['ls-tree', '-rz', '--full-tree', oid]))
  const original = list(sourceBase)
  const before = from === sourceBase ? original : list(from)
  const current = from === upstream ? before : list(upstream)
  const checked = pending ? await manifest(checkpoint) : actual
  const rules = projectionRules(policy, original, baseline, current)
  const plan = filteredPlan(
    repo,
    revision,
    from,
    upstream,
    original,
    before,
    current,
    checked,
    baseline,
    rules,
    !options.branch && checkpoint === guestTip && hubTip !== sourceBase,
  )
  if (!pending) return plan
  if (plan.state !== 'current') return diverged
  for (const path of paths(checked, actual)) {
    const next = actual.get(path)
    if (same(checked.get(path), next) || rules.local.has(path)) continue
    if (rules.retained.has(path) || !rules.canEdit(path) || (next && next.mode !== '100644'))
      return { state: 'protected', revision }
  }
  return { state: 'ahead', revision }
}

function filteredPlan(
  repo: ReviewSourceRepo,
  revision: string,
  from: string,
  upstream: string,
  original: Manifest,
  before: Manifest,
  current: Manifest,
  actual: Manifest,
  baseline: Manifest,
  { retained, local, canEdit, readOnly, publicCopies }: ReturnType<typeof projectionRules>,
  imported: boolean,
): ReviewSyncPlan {
  const blocked = { state: 'protected', revision } as const
  const diverged = { state: 'diverged', revision } as const
  const base = new Map<string, Entry | undefined>()
  for (const path of retained) if (!original.has(path)) return blocked
  const changed = new Set<string>()
  const expected: (Entry & { path: string })[] = []
  const excluded = new Set<string>()
  const alreadyShared = new Set<string>()
  for (const path of paths(before, current, baseline, actual, original)) {
    const old = before.get(path)
    const next = current.get(path)
    const existing = actual.get(path)
    if (existing && !regular(existing)) return blocked
    if (local.has(path)) {
      if (old) excluded.add(old.hash)
      if (next) excluded.add(next.hash)
      continue
    }
    if (retained.has(path) || (!canEdit(path) && !readOnly(path))) {
      const pinned = retained.has(path) ? original.get(path) : baseline.get(path)
      if (!same(existing, pinned)) return blocked
      if (pinned && (!same(old, pinned) || !same(next, pinned))) return blocked
      if (pinned) alreadyShared.add(pinned.hash)
      else {
        if (old) excluded.add(old.hash)
        if (next) excluded.add(next.hash)
      }
      continue
    }
    if (!same(existing, old)) {
      if (!imported) return diverged
      // A reviewed import can include another editor's simultaneous work.
      // Recreate only the mismatching shared paths from this exact guest tip.
      base.set(path, existing)
    }
    if (existing) alreadyShared.add(existing.hash)
    if (same(existing, next)) continue
    if (next && (!regular(next) || (next.mode === '100755' && existing?.mode !== '100755')))
      return blocked
    changed.add(path)
    if (next) expected.push({ path, ...next })
  }
  if (!changed.size) return { state: 'current', revision }
  // Detect direct copies as well as renames, including changes made in
  // the same revision. A verified public image can also exist in a hidden
  // folder. Match that copy at its precise destination, never by hash alone.
  for (const { path, hash, mode } of expected) {
    if (!excluded.has(hash) || alreadyShared.has(hash)) continue
    if (mode !== '100644' || !publicCopies.some((copy) => copy.path === path && copy.hash === hash))
      return blocked
  }
  const files = [...changed].sort()
  const diff = ['diff', '--no-renames', '--no-ext-diff', '--no-textconv', '--no-color']
  const spec = [
    base.size ? stagedTree(repo, from, base) : from,
    upstream,
    '--',
    ...files.map((path) => `:(literal)${path}`),
  ]
  // Even a literal pathspec can match private descendants when a file turns
  // into a directory. Check names before requesting any content.
  const names = repo
    .git([...diff, '--name-only', '-z', ...spec])
    .split('\0')
    .filter(Boolean)
  if (names.length !== files.length || names.some((path) => !changed.has(path))) return blocked
  const patch = repo.git([
    ...diff,
    '--binary',
    '--full-index',
    '--src-prefix=a/',
    '--dst-prefix=b/',
    ...spec,
  ])
  if (!patch || patch.includes('\uFFFD')) return blocked
  return { state: 'ready', revision, from, patch, paths: files, expected }
}

function stagedTree(
  repo: ReviewSourceRepo,
  parent: string,
  changes: Map<string, Entry | undefined>,
) {
  repo.git(['read-tree', parent])
  const index = [...changes].map(([path, entry]) =>
    entry ? `${entry.mode} ${entry.hash}\t${path}\0` : `0 ${'0'.repeat(40)}\t${path}\0`,
  )
  repo.git(['update-index', '-z', '--index-info'], index.join(''))
  const staged = repo.git(['write-tree']).trim()
  if (!sha.test(staged)) throw invalid()
  return staged
}

// A path cannot be a directory in one tree and a file in the other.
// Detect this before Git applies the index changes or starts a guest check.
function checkTreeShape(entries: Manifest) {
  for (const path of entries.keys()) {
    for (let i = path.indexOf('/'); i >= 0; i = path.indexOf('/', i + 1))
      if (entries.has(path.slice(0, i))) throw stale()
  }
}

// Record only ancestors whose entire change was included. Private paths,
// guest configuration and the descriptions of commits stay off Team.
async function filteredRevisions(
  remote: (...args: string[]) => Promise<Buffer>,
  previous: string,
  revision: string,
  changes: Map<string, Entry | undefined>,
) {
  const log = await remote(
    'log',
    '--ancestry-path',
    '--no-merges',
    '--no-renames',
    '--name-only',
    '-z',
    '--pretty=tformat:%x00%H',
    `${previous}..${revision}`,
  )
  if (!log.length) return []
  const included: string[] = []
  for (const item of log.toString().slice(1, -1).split('\0\0')) {
    const cut = item.indexOf('\0\n')
    if (cut === -1) continue
    const id = item.slice(0, cut)
    const paths = item.slice(cut + 2).split('\0')
    if (sha.test(id) && paths.every((path) => changes.has(path))) included.push(id)
  }
  return included
}

export async function publishReviewSource(
  options: Omit<ReviewSource, 'projection' | 'taskBranch'> & { projection?: ReviewProjection },
): Promise<ReviewResult> {
  if (!options.projection) return publishFull(options)
  return publishFiltered({ ...options, projection: options.projection })
}

// A personal preview uses the same approved projection, integration and
// acceptance checks. Return the checked candidate without publishing Review.
export async function prepareReviewTask(
  options: Pick<
    ReviewSource,
    | 'root'
    | 'peer'
    | 'project'
    | 'actor'
    | 'useHubPack'
    | 'source'
    | 'upstream'
    | 'revision'
    | 'recheck'
  > & { projection?: ReviewProjection },
  branch: string,
  repo: ReviewSourceRepo,
): Promise<ReviewResult> {
  if (!branch || !guest.test(options.peer) || !sha.test(options.revision)) throw invalid()
  const task = {
    ...options,
    taskBranch: branch,
    dryRun: true,
    withSourceRepo: <T>(use: (current: ReviewSourceRepo) => Promise<T>) => use(repo),
  }
  const projection = options.projection
  if (!projection) return publishFull(task)
  const checkout = await taskCheckout(projection.checkout, branch, options.revision, async (args) =>
    (await onGuest(options.root, options.peer, args)).toString(),
  )
  return publishFiltered({ ...task, projection: { ...projection, checkout } })
}

async function publishFiltered(options: ReviewSource): Promise<ReviewResult> {
  const { root, peer, upstream, revision, projection, dryRun, recheck, withSourceRepo } = options
  const { checkout, guestBase, sourceBase } = projection
  if (!sha.test(revision)) throw invalid()
  const { remote, listGuest, baseline, policy, label, branch } = await reviewCheckout(
    options,
    revision,
  )
  return withSourceRepo(async (repo) => {
    const listSource = (oid: string) => tree(repo.git(['ls-tree', '-rz', '--full-tree', oid]))
    repo.git(['merge-base', '--is-ancestor', sourceBase, upstream])
    const original = listSource(sourceBase)
    const current = listSource(upstream)
    const rules = projectionRules(policy, original, baseline, current)
    const { retained, local, canEdit, readOnly } = rules
    // A personal task can fork before another task is imported. Find the
    // latest verified import on this task's own ancestry. Shared Review and
    // Production still require the latest import, regardless of branch.
    const lineage = options.taskBranch
      ? new Set([
          guestBase,
          ...(await remote('rev-list', '--ancestry-path', `${guestBase}..${revision}`))
            .toString('ascii')
            .trim()
            .split('\n'),
        ])
      : undefined
    if (lineage && !lineage.has(revision)) throw stale()
    const { guestTip: previous, hubTip } = previousGuest(
      repo,
      peer,
      projection,
      upstream,
      label,
      lineage,
    )
    if (!lineage) {
      await remote('merge-base', '--is-ancestor', guestBase, previous)
      await remote('merge-base', '--is-ancestor', previous, revision)
    }
    const [before, after] = await Promise.all([listGuest(previous), listGuest(revision)])
    if (!options.taskBranch) checkSharedPlans(options.source, after.keys())
    const recheckGuest = async () => {
      if (!options.branch) await recheckCheckout(remote, revision, options.taskBranch)
      else if (
        (await remote('rev-parse', '--verify', branch)).toString('ascii').trim() !== revision
      )
        throw stale()
      recheck()
    }
    await recheckGuest()
    const wanted = new Map(current)
    const changes = new Map<string, Entry | undefined>()
    for (const path of retained) {
      const entry = after.get(path)
      if (!same(original.get(path), current.get(path))) throw stale()
      if (!entry || !regular(entry) || !same(entry, original.get(path))) throw invalid()
    }

    for (const [path, entry] of baseline) {
      if (!local.has(path) && !canEdit(path) && !readOnly(path) && !same(entry, current.get(path)))
        throw stale()
    }

    // A sync need not produce a hub commit. Compare paths, modes and blob IDs
    // in Git tree order, ignoring private and guest-local files.
    const snapshot = (manifest: Manifest) => {
      const shared = [...manifest].filter(
        ([path]) =>
          !local.has(path) &&
          !retained.has(path) &&
          (baseline.has(path) || canEdit(path) || readOnly(path)),
      )
      return createHash('sha256').update(JSON.stringify(shared)).digest('hex')
    }
    const latest = snapshot(current)
    const approved = snapshot(before)
    const proposed = snapshot(after)
    let from = hubTip
    const mergeBase = async () => {
      if (proposed === latest) return current
      if (hubTip === upstream) return approved === latest ? current : before
      // Stop at the newest recognizable sync. Searching past a superseded
      // snapshot could reintroduce changes that another editor reverted.
      const superseded = new Set<string>()
      const range = ['rev-list', '--topo-order', '--ancestry-path']
      for (const oid of repo
        .git([...range, `${hubTip}..${upstream}`])
        .trim()
        .split('\n')) {
        if (oid !== upstream) superseded.add(snapshot(listSource(oid)))
      }
      superseded.delete(latest)
      if (superseded.has(proposed)) throw stale()
      if (!superseded.size && approved === latest) return current
      const history = await remote(...range, `${previous}..${revision}`)
      for (const oid of history.toString('ascii').trim().split('\n')) {
        if (!oid || oid === revision) continue
        if (!sha.test(oid)) throw invalid()
        const ancestor = await listGuest(oid)
        const prior = snapshot(ancestor)
        if (prior === latest) return current
        if (superseded.has(prior)) {
          // Only an exact sync identifies an older baseline unambiguously.
          const subject = (await remote('log', '-1', '--format=%s', oid)).toString().trimEnd()
          const matched = /^Sync .+ from ([0-9a-f]{40})$/.exec(subject)?.[1]
          if (!matched || options.branch) throw stale()
          from = matched
          try {
            repo.git(['merge-base', '--is-ancestor', hubTip, from])
            repo.git(['merge-base', '--is-ancestor', from, upstream])
          } catch {
            throw stale()
          }
          if (snapshot(listSource(from)) !== prior) throw stale()
          return ancestor
        }
      }
      return approved === latest ? current : before
    }
    const base = await mergeBase()
    const combine = base !== current
    if (combine && options.branch) throw stale()
    const sourceAtImport = combine ? listSource(from) : current
    for (const path of paths(current, after, baseline, base)) {
      if (local.has(path) || retained.has(path)) continue
      const editable = canEdit(path)
      const old = current.get(path)
      const next = after.get(path)
      if (readOnly(path)) {
        if (!same(next, old)) throw invalid()
        continue
      }
      if (!editable && !same(next, baseline.get(path))) throw invalid()
      if (!editable && !baseline.has(path)) continue
      if (same(old, next)) continue
      if (combine) {
        const prior = base.get(path)
        if (same(prior, next)) continue
        if (!same(prior, old) || !same(prior, sourceAtImport.get(path))) throw stale()
      }
      if (!editable || (old && !regular(old)) || (next && next.mode !== '100644')) throw invalid()
      changes.set(path, next)
      if (next) wanted.set(path, next)
      else wanted.delete(path)
    }

    if (!changes.size) {
      if (combine) throw stale()
      if (!options.branch) {
        checkPreviewBuild((...args) => repo.git(args), options.source, 'preview/review', upstream)
        await checkGuest(options, checkout, revision)
      }
      await recheckGuest()
      return {
        revision: upstream,
        guestRevision: revision,
        ...(options.project && !options.branch && { recheckGuest, checkedRevision: revision }),
      }
    }
    const hashes = [
      ...new Set([...changes.values()].flatMap((entry) => (entry ? [entry.hash] : []))),
    ]
    await readBlobs(
      (ids) => guestGit(root, peer, checkout, ['cat-file', '--batch'], ids),
      hashes,
      repo,
    )

    if (!options.branch) checkTreeShape(wanted)
    const staged = stagedTree(repo, upstream, changes)
    const final = listSource(staged)
    if ([...paths(wanted, final)].some((path) => !same(wanted.get(path), final.get(path))))
      throw invalid()

    const candidate = repo
      .git([
        'commit-tree',
        staged,
        '-p',
        upstream,
        '-m',
        message(peer, projection, revision, label),
      ])
      .trim()
    if (!sha.test(candidate)) throw invalid()
    if (!options.branch)
      checkPreviewBuild((...args) => repo.git(args), options.source, 'preview/review', candidate)
    let checkedRevision = revision
    if (combine) {
      // Compare the intended combined projection with the submitted guest
      // commit. Reuse the inbound privacy checks and only send filtered data.
      const plan = filteredPlan(
        repo,
        revision,
        from,
        staged,
        original,
        sourceAtImport,
        final,
        after,
        baseline,
        rules,
        true,
      )
      if (plan.state === 'current') {
        checkedRevision = revision
      } else {
        if (plan.state !== 'ready') throw stale()
        recheck()
        const checked = await prepareCombined(options, checkout, plan.patch)
        const result = await listGuest(checked)
        const expected = new Map(after)
        for (const path of plan.paths) expected.delete(path)
        for (const { path, mode, hash } of plan.expected) expected.set(path, { mode, hash })
        if (
          [...paths(result, expected)].some((path) => !same(result.get(path), expected.get(path)))
        )
          throw invalid()
        checkedRevision = checked
      }
    }
    if (!options.branch) await checkGuest(options, checkout, checkedRevision)
    await recheckGuest()
    const result = {
      revision: candidate,
      guestRevision: revision,
      ...(!options.branch && {
        baseRevision: upstream,
        changedPaths: [...changes.keys()].sort(),
        includedRevisions: await filteredRevisions(remote, previous, revision, changes),
        checkedRevision,
        recheckGuest,
      }),
    }
    if (options.taskBranch) return result
    const push = async () => repo.push(candidate, upstream, dryRun)
    if (options.submit && !options.branch && !dryRun) await options.submit(result, push)
    else await push()
    return result
  })
}

// A detached commit is enough for acceptance. The index, refs and working
// files of a connected editor must not move during delivery or a dry run.
const combinePatch = `set -euo pipefail
cd -P -- "$1"
[[ $PWD == "$1" ]]
scratch=$(mktemp -d)
trap 'rm -f "$scratch/index" "$scratch/index.lock"; rmdir "$scratch"' EXIT
export GIT_INDEX_FILE="$scratch/index" GIT_NO_REPLACE_OBJECTS=1 GIT_NO_LAZY_FETCH=1
git read-tree "$2"
git apply --cached --whitespace=nowarn - || { echo conflict; exit 0; }
git -c user.name=Aico -c user.email=aico@localhost commit-tree "$(git write-tree)" -p "$2" -m "Check combined Review changes"`

async function prepareCombined(options: ReviewSource, checkout: string, patch: string) {
  const result = await onGuest(
    options.root,
    options.peer,
    ['/bin/bash', '-c', combinePatch, 'review-combine', checkout, options.revision],
    patch,
  )
  const revision = result.toString().trim()
  if (revision === 'conflict') throw stale()
  if (!sha.test(revision))
    throw new ReviewUnavailable('Could not confirm the combined Review revision.')
  return revision
}

async function checkGuest(
  options: Pick<ReviewSource, 'root' | 'peer'>,
  checkout: string,
  revision: string,
) {
  // A remote exit without a complete response is an unavailable guest. The
  // guest reports a check result separately, without sending its logs.
  const result = await onGuest(options.root, options.peer, [
    '/bin/bash',
    '-c',
    `set -eu
cd -P -- "$1"
[[ $PWD == "$1" ]]
st="$HOME/.local/bin/st"
if GIT_NO_REPLACE_OBJECTS=1 "$st" check --acceptance --sha "$2" >/dev/null; then
  echo passed
elif "$st" lease --guard acceptance >/dev/null; then
  echo failed
elif [[ $? == 1 ]]; then
  echo busy
else
  exit 1
fi`,
    'review-check',
    checkout,
    revision,
  ])
  switch (result.toString().trim()) {
    case 'passed':
      return
    case 'failed':
      throw new ReviewCheckFailed('The Review candidate failed acceptance.')
    case 'busy':
      throw new ReviewBusy('A project hold is blocking Review checks.')
    default:
      throw new ReviewUnavailable('Could not confirm the Review check.')
  }
}

type Full = Omit<ReviewSource, 'projection'>

// Read only the outgoing objects into the hub's disposable transport repo.
// Never evaluate guest hooks, filters, workflows or project code on the hub.
async function publishFull(options: Full): Promise<ReviewResult> {
  const { root, peer, actor, project, source, revision, upstream, recheck, dryRun } = options
  const policy = config.reviewProjections.find((row) => row.source === source)
  if (
    !actor ||
    !project ||
    options.branch ||
    !guest.test(peer) ||
    !sha.test(revision) ||
    !sha.test(upstream)
  )
    throw invalid()
  const run = async (args: string[]) => (await onGuest(root, peer, args)).toString()
  const full = await fullCheckout(
    project,
    actor,
    source,
    run,
    options.taskBranch ? { branch: options.taskBranch, revision } : undefined,
  )
  if (!full || full.revision !== revision) throw stale()
  const { checkout } = full
  const remote = (...args: string[]) => guestGit(root, peer, checkout, args)
  const recheckGuest = async () => {
    await recheckCheckout(remote, revision, options.taskBranch)
    recheck()
  }
  await recheckGuest()
  return options.withSourceRepo(async (repo) => {
    if (revision === upstream) {
      if (!options.taskBranch) checkSharedTree((...args) => repo.git(args), source, revision)
      checkPreviewBuild((...args) => repo.git(args), source, 'preview/review', revision)
      await checkGuest(options, checkout, revision)
      await recheckGuest()
      return { revision, guestRevision: revision, checkedRevision: revision, recheckGuest }
    }
    // Dispatching an existing tip does not convey the right to write arbitrary
    // source. A full editor's forwarded changes still need a Review path policy.
    if (!policy) throw new ReviewDenied('No approved Review source paths for this project.')
    // Do not send the hub's history to a full guest. Intersect the guest's
    // own lineage with the authenticated Review lineage inside the hub.
    let base = upstream
    try {
      await remote('merge-base', '--is-ancestor', upstream, revision)
    } catch {
      const history = (await remote('rev-list', '--first-parent', revision))
        .toString()
        .trim()
        .split('\n')
      const ancestors = new Set(repo.git(['rev-list', upstream]).trim().split('\n'))
      const common = history.find((id) => ancestors.has(id))
      if (!common || !sha.test(common) || common === revision) throw stale()
      base = common
    }
    const pack = await guestGit(
      root,
      peer,
      checkout,
      ['pack-objects', '--stdout', '--revs'],
      `${revision}\n^${base}\n`,
    )
    repo.git(['index-pack', '--strict', '--stdin'], pack)
    if (repo.git(['merge-base', '--all', upstream, revision]).trim() !== base) throw stale()
    const list = (oid: string) => tree(repo.git(['ls-tree', '-rz', '--full-tree', oid]))
    const original = list(base)
    // Full guests have no filtered baseline. Validate modes on every changed
    // path below, without rejecting unrelated symlinks or submodules.
    const { canEdit, retained, local } = projectionRules(policy, new Map(), new Map())
    const changed = (from: string, to: string) =>
      repo.git(['diff', '--no-renames', '--name-only', '-z', from, to]).split('\0').filter(Boolean)
    // Apply the approved Review path policy to *every* outgoing commit,
    // including reverted changes. Preserve authorship and commit identity.
    let previous = base
    const includedRevisions = repo
      .git(['rev-list', '--reverse', `${base}..${revision}`])
      .trim()
      .split('\n')
    for (const id of includedRevisions) {
      if (!sha.test(id)) throw invalid()
      if (repo.git(['show', '-s', '--format=%P', id]).trim() !== previous)
        throw new ReviewTipChanged(
          'Preserve your work and rebase the full checkout onto origin/preview/review before resubmitting.',
        )
      if (/^Aico-(?:Review|Production)-/m.test(repo.git(['show', '-s', '--format=%B', id])))
        throw invalid()
      const entries = list(id)
      if (!options.taskBranch) checkSharedPlans(source, entries.keys())
      for (const path of changed(previous, id)) {
        const entry = entries.get(path)
        if (
          !canEdit(path) ||
          retained.has(path) ||
          local.has(path) ||
          (original.has(path) && !regular(original.get(path)!)) ||
          (entry && entry.mode !== '100644')
        )
          throw invalid()
      }
      previous = id
    }
    if (previous !== revision) throw invalid()
    const changedPaths = changed(base, revision)
    if (!changedPaths.length) throw stale()
    let candidate = revision
    if (base !== upstream) {
      const upstreamChanges = new Set(changed(base, upstream))
      const current = list(upstream)
      const proposed = list(revision)
      const changes = new Map<string, Entry | undefined>()
      for (const path of changedPaths) {
        if (same(proposed.get(path), current.get(path))) continue
        if (upstreamChanges.has(path)) throw stale()
        changes.set(path, proposed.get(path))
      }
      if (!changes.size) throw stale()
      const wanted = new Map(current)
      for (const [path, entry] of changes) {
        if (entry) wanted.set(path, entry)
        else wanted.delete(path)
      }
      checkTreeShape(wanted)
      const combined = stagedTree(repo, upstream, changes)
      const actual = list(combined)
      if ([...paths(actual, wanted)].some((path) => !same(actual.get(path), wanted.get(path))))
        throw stale()
      candidate = repo
        .git([
          'commit-tree',
          combined,
          '-p',
          upstream,
          '-p',
          revision,
          '-m',
          'Combine checked Review changes',
        ])
        .trim()
      if (!sha.test(candidate)) throw invalid()
      await recheckGuest()
      // Use the same installed full-mirror transport as scheduled sync.
      if (options.useHubPack) {
        if (!repo.ownerPack) throw invalid()
        const incoming = repo.ownerPack(base)
        recheck()
        await onGuest(
          root,
          peer,
          reviewGit(checkout, 'index-pack', '--strict', '--stdin'),
          incoming,
        )
      } else {
        await run([
          '/usr/bin/env',
          'GIT_TERMINAL_PROMPT=0',
          'GIT_NO_LAZY_FETCH=1',
          'GIT_NO_REPLACE_OBJECTS=1',
          '/usr/bin/git',
          '-C',
          checkout,
          'fetch',
          '--quiet',
          '--no-tags',
          '--no-recurse-submodules',
          '--no-write-fetch-head',
          '--refmap=',
          'origin',
          'refs/heads/preview/review',
        ])
      }
      if (
        (
          await remote(
            '-c',
            'merge.renames=false',
            'merge-tree',
            '--write-tree',
            upstream,
            revision,
          )
        )
          .toString()
          .trim() !== combined
      )
        throw stale()
      const bytes = repo.git(['cat-file', 'commit', candidate])
      if (
        (
          await guestGit(
            root,
            peer,
            checkout,
            ['hash-object', '-w', '-t', 'commit', '--stdin'],
            bytes,
          )
        )
          .toString()
          .trim() !== candidate
      )
        throw stale()
    }
    checkPreviewBuild((...args) => repo.git(args), source, 'preview/review', candidate)
    await checkGuest(options, checkout, candidate)
    await recheckGuest()
    const result = {
      revision: candidate,
      guestRevision: revision,
      baseRevision: upstream,
      checkedRevision: candidate,
      changedPaths: changed(upstream, candidate),
      includedRevisions,
      recheckGuest,
    }
    if (options.taskBranch) return result
    const push = async () => repo.push(candidate, upstream, dryRun, revision)
    if (options.submit && !options.branch && !dryRun) await options.submit(result, push)
    else await push()
    return result
  })
}
