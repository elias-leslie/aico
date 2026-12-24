import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { homedir } from 'node:os'
import { isAbsolute, join, normalize } from 'node:path'
import config from '../data/deploy.json' with { type: 'json' }
import production from '../data/production-projection.json' with { type: 'json' }
import { DeploymentError, type ReviewSourceRepo, ReviewTipChanged } from './deploy-source'

export type { ReviewSourceRepo } from './deploy-source'

export interface ReviewProjection {
  checkout: string
  guestBase: string
  sourceBase: string
}

type ReviewSource = {
  branch?: 'release/public'
  root: string
  peer: string
  source: string
  upstream: string
  revision: string
  projection: ReviewProjection
  dryRun: boolean
  recheck(): void
  withSourceRepo<T>(use: (repo: ReviewSourceRepo) => Promise<T>): Promise<T>
}

const sha = /^[0-9a-f]{40}$/
const guest = /^collab-[a-z0-9][a-z0-9-]{0,24}$/
const guestBranch = (opts: Pick<ReviewSource, 'branch'>) =>
  opts.branch === 'release/public' ? 'refs/heads/release/public' : 'refs/heads/preview/review'
const pathSegment = /^[A-Za-z0-9_()[\]@-][A-Za-z0-9_.()[\]@-]*$/
const assetExtension =
  /\.(?:avif|css|gif|html|ico|jpe?g|js|json|jsx|md|mjs|mts|png|svg|ts|tsx|txt|webp|woff2?)$/i
const fixedConfig =
  /(?:^|[.-])(?:config|lock)(?:[.-]|$)|^(?:package\.json|tsconfig(?:\.|$)|wrangler(?:\.|$))/i
const utf8 = new TextDecoder('utf-8', { fatal: true })

function invalid() {
  return new DeploymentError(
    'The dedicated guest Review revision does not match its approved projection.',
  )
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
  return new Promise<Buffer>((resolve, reject) => {
    const child = execFile(
      join(homedir(), '.local/bin/st'),
      [
        'aico',
        'remote',
        'exec',
        peer,
        '--',
        '/usr/bin/env',
        '-i',
        'PATH=/usr/bin:/bin',
        'HOME=/nonexistent',
        'GIT_CONFIG_NOSYSTEM=1',
        'GIT_CONFIG_GLOBAL=/dev/null',
        'GIT_NO_LAZY_FETCH=1',
        'GIT_NO_REPLACE_OBJECTS=1',
        '/usr/bin/git',
        '-C',
        checkout,
        ...args,
      ],
      { cwd: root, encoding: 'buffer', maxBuffer: 256 * 1024 * 1024 },
      (error, out) => {
        if (error) reject(invalid())
        else resolve(out)
      },
    )
    child.stdin?.on('error', () => {})
    child.stdin?.end(input)
  })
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
) {
  const { guestBase, sourceBase } = projection
  const previous = repo
    .git([
      'log',
      '-1',
      '--topo-order',
      `--grep=^Aico-${label}-Peer: ${peer}$`,
      '--format=%H%n%B',
      `${sourceBase}..${upstream}`,
    ])
    .trimEnd()
  if (!previous) return { guestTip: guestBase, hubTip: sourceBase }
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
  return { guestTip: revision, hubTip }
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
  'root' | 'peer' | 'source' | 'upstream' | 'projection' | 'branch'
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
) {
  for (const [path, entry] of baseline) {
    if (!regular(entry) || !same(entry, original.get(path))) throw invalid()
  }
  if ('readOnly' in policy) {
    for (const [path, entry] of original) {
      if (visible(path) ? !same(entry, baseline.get(path)) : baseline.has(path)) throw invalid()
    }
    return { retained: new Set<string>(), local: new Set<string>(), canEdit: editable, readOnly }
  }
  const retained = new Set(policy.retained)
  const local = new Set(policy.guestOnly)
  const canEdit = (path: string) =>
    (policy.files.includes(path) ||
      policy.directories.some((folder) => path.startsWith(`${folder}/`))) &&
    path.split('/').every((segment) => pathSegment.test(segment) && !fixedConfig.test(segment)) &&
    assetExtension.test(path) &&
    (!original.has(path) || baseline.has(path))
  return { retained, local, canEdit, readOnly: (_path: string) => false }
}

export type ReviewSyncPlan =
  | { state: 'current' | 'diverged' | 'protected'; revision: string }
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
  const blocked = { state: 'protected', revision } as const
  const { guestTip, hubTip } = previousGuest(repo, peer, projection, upstream, label)
  const [head, subject, actual] = await Promise.all([
    remote('rev-parse', '--symbolic-full-name', 'HEAD'),
    remote('log', '-1', '--format=%s', revision),
    listGuest(revision),
  ])
  if (head.toString('utf8').trimEnd() !== branch) return diverged

  // Only an actual import or a sync at HEAD can be a starting point. A local
  // commit coincidentally matching an older Review tree is still local work.
  const from =
    revision === guestTip
      ? hubTip
      : /^Sync .+ from ([0-9a-f]{40})$/.exec(subject.toString('utf8').trimEnd())?.[1]
  if (!from) return diverged
  try {
    repo.git(['merge-base', '--is-ancestor', sourceBase, hubTip])
    repo.git(['merge-base', '--is-ancestor', hubTip, from])
    repo.git(['merge-base', '--is-ancestor', from, upstream])
    await remote('merge-base', '--is-ancestor', guestBase, guestTip)
    await remote('merge-base', '--is-ancestor', guestTip, revision)
  } catch {
    return diverged
  }

  const list = (oid: string) => tree(repo.git(['ls-tree', '-rz', '--full-tree', oid]))
  const original = list(sourceBase)
  const before = from === sourceBase ? original : list(from)
  const current = from === upstream ? before : list(upstream)
  const { retained, local, canEdit, readOnly } = projectionRules(policy, original, baseline)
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
    if (!same(existing, old)) return diverged
    if (old) alreadyShared.add(old.hash)
    if (same(old, next)) continue
    if (next && (!regular(next) || (next.mode === '100755' && old?.mode !== '100755')))
      return blocked
    changed.add(path)
    if (next) expected.push({ path, ...next })
  }
  if (!changed.size) return { state: 'current', revision }
  // Detect direct copies as well as renames, including changes made in
  // the same revision. Previously shared contents are already visible.
  if (expected.some(({ hash }) => excluded.has(hash) && !alreadyShared.has(hash))) return blocked
  const files = [...changed].sort()
  const diff = ['diff', '--no-renames', '--no-ext-diff', '--no-textconv', '--no-color']
  const spec = [from, upstream, '--', ...files.map((path) => `:(literal)${path}`)]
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

export async function publishReviewSource(options: ReviewSource) {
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
    const { retained, local, canEdit, readOnly } = projectionRules(policy, original, baseline)
    const { guestTip: previous, hubTip } = previousGuest(repo, peer, projection, upstream, label)
    await remote('merge-base', '--is-ancestor', guestBase, previous)
    await remote('merge-base', '--is-ancestor', previous, revision)
    const [before, after] = await Promise.all([listGuest(previous), listGuest(revision)])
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
    const synced = async () => {
      if (proposed === latest) return true
      if (hubTip === upstream) return approved === latest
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
      if (superseded.has(proposed)) return false
      if (!superseded.size && approved === latest) return true
      const history = await remote(...range, `${previous}..${revision}`)
      for (const oid of history.toString('ascii').trim().split('\n')) {
        if (!oid || oid === revision) continue
        if (!sha.test(oid)) throw invalid()
        const prior = snapshot(await listGuest(oid))
        if (prior === latest) return true
        if (superseded.has(prior)) return false
      }
      return approved === latest
    }
    if (!(await synced())) throw stale()
    for (const path of paths(current, after, baseline)) {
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
      if (!editable || (old && !regular(old)) || (next && next.mode !== '100644')) throw invalid()
      changes.set(path, next)
      if (next) wanted.set(path, next)
      else wanted.delete(path)
    }

    if (!changes.size) {
      if ((await remote('rev-parse', '--verify', branch)).toString('ascii').trim() !== revision)
        throw stale()
      recheck()
      return { revision: upstream, guestRevision: revision }
    }
    const hashes = [
      ...new Set([...changes.values()].flatMap((entry) => (entry ? [entry.hash] : []))),
    ]
    await readBlobs(
      (ids) => guestGit(root, peer, checkout, ['cat-file', '--batch'], ids),
      hashes,
      repo,
    )

    repo.git(['read-tree', upstream])
    const index = [...changes].map(([path, entry]) =>
      entry ? `${entry.mode} ${entry.hash}\t${path}\0` : `0 ${'0'.repeat(40)}\t${path}\0`,
    )
    repo.git(['update-index', '-z', '--index-info'], index.join(''))
    const staged = repo.git(['write-tree']).trim()
    if (!sha.test(staged)) throw invalid()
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
    if ((await remote('rev-parse', '--verify', branch)).toString('ascii').trim() !== revision)
      throw stale()
    recheck()
    await repo.push(candidate, upstream, dryRun)
    return { revision: candidate, guestRevision: revision }
  })
}
