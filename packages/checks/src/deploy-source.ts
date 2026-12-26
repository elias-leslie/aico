// Only the source repository's Git objects cross into the push process. Local Git
// config, hooks, credentials, working files and push URLs stay in the checkout.
import { execFile, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  accessSync,
  constants,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import config from '../data/deploy.json' with { type: 'json' }
import { git } from './git'
import { localCheck } from './local-check'
export interface ReviewSourceRepo {
  git(args: string[], input?: string | Buffer): string
  ownerPack?(previous: string): Buffer
  push(candidate: string, parent: string, dryRun: boolean, fullGuest?: string): void | Promise<void>
}

export class DeploymentError extends Error {}
export class ReviewTipChanged extends DeploymentError {}
export class ReviewDenied extends DeploymentError {}
export class ReviewBusy extends DeploymentError {}
export class ReviewCheckFailed extends DeploymentError {}
export class ReviewUnavailable extends DeploymentError {}

export interface DeployTarget {
  branch: string
  worker: string
  hostname: string
  /** Only for a push-triggered, previously reviewed workflow. Never dispatch a second upload. */
  workflowSha256?: string
}

const environment = (): NodeJS.ProcessEnv => ({
  PATH: process.env.PATH,
  HOME: process.env.HOME,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_NO_LAZY_FETCH: '1',
  GIT_NO_REPLACE_OBJECTS: '1',
  GIT_TERMINAL_PROMPT: '0',
})

export function matchesReviewSource(remote: string, source: string) {
  return [
    `https://github.com/${source}`,
    `git@github.com:${source}`,
    `ssh://git@github.com/${source}`,
  ].includes(remote.replace(/\.git$/, ''))
}

const planRoot = (source: string) =>
  config.builds.find((build) => build.source === source && build.personal)?.plans?.root

// Personal and shared deliveries build from Review. Check the selected destination
// separately from the build, using only filenames from the proposed Git tree.
export function checkSharedPlans(source: string, paths: Iterable<string>) {
  const root = planRoot(source)
  if (!root) return
  const prefix = root + '/'
  for (const path of paths) {
    if (path.startsWith(prefix) && /^[^/]+\/(?:schema|data)\.json$/.test(path.slice(prefix.length)))
      throw new ReviewCheckFailed(
        'Personal database plans belong on a task branch. Use delivery preview --target mine or submit only the shared changes.',
      )
  }
}

export function checkSharedTree(
  read: (...args: string[]) => string,
  source: string,
  revision: string,
) {
  const root = planRoot(source)
  if (root)
    checkSharedPlans(
      source,
      read('ls-tree', '-rz', '--name-only', revision, '--', root).split('\0'),
    )
}

export function checkPreviewBuild(
  read: (...args: string[]) => string,
  source: string,
  branch: string,
  sha: string,
  personal = false,
) {
  // A valid acceptance of the base application does not prove that the
  // selected preview branch contains the build the runner will execute.
  const build = config.builds.find(
    (item) =>
      item.source === source && item.branches.includes(branch) && !!item.personal === personal,
  )
  if (personal && !build)
    throw new ReviewCheckFailed('The project has no registered personal preview build.')
  if (build) {
    const files = read('ls-tree', '-z', sha, '--', ...build.paths)
      .split('\0')
      .filter(Boolean)
    const missing = new ReviewCheckFailed(
      `${branch} is missing its preview build or tests. No source was sent.`,
    )
    if (
      files.length !== build.paths.length ||
      files.some((file) => !/^100(644|755) blob /.test(file))
    )
      throw missing
    if (build.scripts.length) {
      const raw = read('cat-file', 'blob', `${sha}:web/package.json`)
      let manifest: { scripts?: Record<string, string> }
      try {
        manifest = JSON.parse(raw)
      } catch {
        throw missing
      }
      if (
        build.scripts.some(
          (name) => typeof manifest?.scripts?.[name] !== 'string' || !manifest.scripts[name].trim(),
        )
      )
        throw missing
    }
  }
}

export function checkedPreview(
  root: string,
  target: DeployTarget,
  source: string,
  checkoutBranch = target.branch,
): string {
  const read = (...args: string[]) =>
    git(root, ['-c', 'core.fsmonitor=false', ...args], undefined, environment())
  if (
    realpathSync(read('rev-parse', '--show-toplevel').trim()) !== realpathSync(root) ||
    read('symbolic-ref', '-q', 'HEAD').trim() !== `refs/heads/${checkoutBranch}` ||
    (!/^preview\/[a-z][a-z0-9-]*$/.test(target.branch) && target.branch !== 'release/public')
  )
    throw new DeploymentError(`Use the registered ${checkoutBranch} checkout.`)
  const remote = read('config', '--get-all', 'remote.origin.url').trim()
  if (!matchesReviewSource(remote, source))
    throw new DeploymentError('The registered source does not match the project GitHub repository.')
  if (read('status', '--porcelain', '--untracked-files=all', '--ignore-submodules=none'))
    throw new DeploymentError(
      'Commit or set aside all checkout changes before deploying a preview.',
    )
  const sha = read('rev-parse', '--verify', 'HEAD^{commit}').trim()
  if (
    checkoutBranch === target.branch &&
    ['preview/review', 'release/public'].includes(target.branch)
  )
    checkSharedTree(read, source, sha)
  checkPreviewBuild(read, source, target.branch, sha)
  const check = localCheck(root, sha)
  if (
    !/^[0-9a-f]{40}$/.test(sha) ||
    !check?.passed ||
    !['full', 'acceptance'].includes(check.lane) ||
    check.tree !== read('rev-parse', `${sha}^{tree}`).trim()
  )
    throw new DeploymentError('Run st check --acceptance for the exact preview commit first.')
  const workflows = read('ls-tree', '-r', '-z', sha, '--', '.github/workflows')
    .split('\0')
    .filter(Boolean)
  if (target.workflowSha256 || workflows.length) {
    const file = /^100644 blob [a-f0-9]{40}\t(\.github\/workflows\/[\w.-]+\.ya?ml)$/.exec(
      workflows[0] ?? '',
    )?.[1]
    if (
      workflows.length !== 1 ||
      !file ||
      !target.workflowSha256 ||
      createHash('sha256')
        .update(read('cat-file', 'blob', `${sha}:${file}`))
        .digest('hex') !== target.workflowSha256
    )
      throw new DeploymentError('Unexpected preview workflow. Check the trusted workflow pin.')
  }
  return sha
}

// Use only the installed tools and saved account. Ignore caller PATH,
// profile overrides, CI credentials, alternate hosts and debug settings.
function githubCliEnvironment(): NodeJS.ProcessEnv {
  const dirs = config.githubCliDirectories
  return {
    ...environment(),
    PATH: (process.platform === 'darwin' ? dirs.darwin : dirs.default).join(delimiter),
    GH_CONFIG_DIR: join(homedir(), '.config/gh'),
    GH_PROMPT_DISABLED: '1',
    GH_NO_UPDATE_NOTIFIER: '1',
    XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR,
    DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS,
  }
}

export const firstLaunchExecutor = Object.freeze({
  login: 'elias-leslie',
  repository: 'elias-leslie/seeyousunday-delivery',
  ref: 'main',
})

// The hub's Actions connection cannot read Git objects. Keep this separate
// CLI read fixed to the executor and asynchronous on the owner web server.
export async function firstLaunchRef(): Promise<unknown> {
  const { login, repository, ref } = firstLaunchExecutor
  const options = { cwd: '/', env: githubCliEnvironment() }
  const get = (path: string) =>
    new Promise<string>((resolve, reject) => {
      execFile('gh', ['api', '--hostname', 'github.com', path], options, (error, stdout) => {
        if (error) reject(error)
        else resolve(stdout)
      })
    })
  try {
    if (JSON.parse(await get('user'))?.login === login)
      return JSON.parse(await get(`repos/${repository}/git/ref/heads/${ref}`))
  } catch {
    // GitHub CLI errors can include account details and command output.
  }
  throw new DeploymentError('Could not verify the first launch executor with GitHub CLI.')
}

/** Only source metadata and the workflow pin cross the GitHub CLI boundary. */
function checkGithubCli(
  cwd: string,
  env: NodeJS.ProcessEnv,
  login: string,
  source: string,
  branch: string,
) {
  const api = (path: string, optional = false) => {
    const result = spawnSync('gh', ['api', '--hostname', 'github.com', path], {
      cwd,
      env,
      stdio: ['ignore', 'pipe', 'ignore'],
      encoding: 'utf8',
    })
    if (optional && result.status !== 0) return null
    if (result.error && 'code' in result.error && result.error.code === 'ENOENT')
      throw new DeploymentError('GitHub CLI was not found in the trusted tool directories.')
    if (result.status !== 0)
      throw new DeploymentError('Check GitHub CLI sign-in and access to the preview repository.')
    return JSON.parse(result.stdout)
  }
  if (api('user')?.login !== login)
    throw new DeploymentError('The active GitHub CLI account does not match the preview login.')
  const repo = api(`repos/${source}`)
  if (
    repo?.full_name !== source ||
    repo.private !== true ||
    repo.archived !== false ||
    typeof repo.default_branch !== 'string' ||
    !repo.default_branch ||
    repo.default_branch === branch
  )
    throw new DeploymentError('Check the private repository and preview branch.')
  return { api, canPush: repo.permissions?.push === true }
}

/** Read the immutable remote revision. Never inspect the checkout, run a workflow or infer traffic. */
export function previewSourceStatus(target: DeployTarget, source: string, login: string) {
  const { branch } = target
  const { api, canPush } = checkGithubCli('/', githubCliEnvironment(), login, source, branch)
  const repo = `repos/${source}`
  const ref = api(`${repo}/git/ref/heads/${branch}`)
  const revision = ref?.object?.sha
  if (
    ref?.ref !== `refs/heads/${branch}` ||
    ref.object?.type !== 'commit' ||
    typeof revision !== 'string' ||
    !/^[a-f0-9]{40}$/.test(revision)
  )
    throw new DeploymentError('Could not verify the source preview branch.')

  const files = api(`${repo}/contents/.github/workflows?ref=${revision}`)
  const file = Array.isArray(files) && files.length === 1 && files[0]
  if (
    file?.type !== 'file' ||
    typeof file.path !== 'string' ||
    !/^\.github\/workflows\/[\w.-]+\.ya?ml$/.test(file.path) ||
    typeof file.sha !== 'string' ||
    !/^[a-f0-9]{40}$/.test(file.sha)
  )
    throw new DeploymentError('Expected one remote preview workflow.')
  const blob = api(`${repo}/git/blobs/${file.sha}`)
  if (
    blob?.sha !== file.sha ||
    blob.encoding !== 'base64' ||
    typeof blob.content !== 'string' ||
    createHash('sha256').update(Buffer.from(blob.content, 'base64')).digest('hex') !==
      target.workflowSha256
  )
    throw new DeploymentError('The remote workflow does not match the reviewed pin.')

  const sourceStatus = { revision, workflow: file.path, repositoryPushAccess: canPush }
  const result = api(
    `${repo}/actions/runs?branch=${encodeURIComponent(branch)}&event=push&head_sha=${revision}&per_page=1`,
    true,
  )
  if (result === null) return { ...sourceStatus, ci: { status: 'unavailable' } }
  const runs = result?.workflow_runs
  if (Array.isArray(runs) && !runs.length) return { ...sourceStatus, ci: { status: 'not_found' } }
  const run = Array.isArray(runs) && runs.length === 1 && runs[0]
  if (
    run?.event !== 'push' ||
    run.path !== file.path ||
    run.head_branch !== branch ||
    run.head_sha !== revision ||
    run.repository?.full_name !== source ||
    run.head_repository?.full_name !== source ||
    !Number.isSafeInteger(run.id) ||
    run.id < 1 ||
    !['completed', 'queued', 'in_progress', 'requested', 'waiting', 'pending'].includes(
      run.status,
    ) ||
    (run.status === 'completed'
      ? ![
          'success',
          'failure',
          'cancelled',
          'timed_out',
          'action_required',
          'skipped',
          'neutral',
          'stale',
          'startup_failure',
        ].includes(run.conclusion)
      : run.conclusion !== null)
  )
    throw new DeploymentError('GitHub did not confirm the expected preview run.')
  return {
    ...sourceStatus,
    ci: {
      status: run.status,
      conclusion: run.conclusion,
      url: `https://github.com/${source}/actions/runs/${run.id}`,
    },
  }
}

function openPreviewRepo(
  root: string,
  target: DeployTarget,
  source: string,
  credential: string | { login: string },
) {
  const env = typeof credential === 'string' ? environment() : githubCliEnvironment()
  const objects = realpathSync(
    git(
      root,
      ['rev-parse', '--path-format=absolute', '--git-path', 'objects'],
      undefined,
      env,
    ).trim(),
  )
  if (/[\r\n]/.test(objects)) throw new DeploymentError('Invalid Git object directory.')
  const hook = fileURLToPath(
    new URL('../../../native/git-outgoing/publication-pre-push', import.meta.url),
  )
  accessSync(hook, constants.X_OK)
  const bare = mkdtempSync(join(tmpdir(), 'aico-preview-'))
  const url = `https://github.com/${source}.git`
  const ref = `refs/heads/${target.branch}`
  try {
    // The verifier clears GIT_* when inspecting a new ref. A private HOME
    // prevents its authenticated default-branch read using personal helpers.
    const home = homedir()
    env.HOME = join(bare, 'home')
    // The Collab toolkit installs Gitleaks in the guest's original home.
    env.PATH = [env.PATH || '/usr/bin:/bin', join(home, '.local/bin')].join(delimiter)
    const personal = join(home, '.config/git/secretguard')
    // Only a missing policy selects the bundle. A dangling link or incomplete
    // personal policy must still fail the verifier's normal checks.
    const policy = lstatSync(personal, { throwIfNoEntry: false })
      ? personal
      : join(dirname(hook), 'secretguard')
    const isolated = join(env.HOME, '.config/git/secretguard')
    mkdirSync(isolated, { recursive: true })
    for (const name of ['denylist.txt', 'allowlist.txt'])
      symlinkSync(join(policy, name), join(isolated, name))
    const run = (...args: string[]) => git(bare, args, undefined, env)
    run('init', '--quiet', '--bare', '--template=')
    writeFileSync(join(bare, 'objects/info/alternates'), `${objects}\n`)
    mkdirSync(join(bare, 'hooks'))
    symlinkSync(hook, join(bare, 'hooks/pre-push'))
    // A new branch's outgoing verifier reads the same live private default ref.
    // Keep the credential out of Git argv, config, diagnostics and the environment.
    run('config', 'http.followRedirects', 'false')
    run('config', 'credential.useHttpPath', 'true')
    const helper = `credential.${url}.helper`
    if (typeof credential === 'string') {
      env.AICO_DEPLOY_SOURCE_FILE = credential
      run(
        'config',
        helper,
        '!credential() { if test "$1" = get; then printf "username=x-access-token\\npassword=%s\\n" "$(cat -- "$AICO_DEPLOY_SOURCE_FILE")"; fi; }; credential',
      )
    } else {
      if (!checkGithubCli(bare, env, credential.login, source, target.branch).canPush)
        throw new DeploymentError('Check push access to the private source repository.')
      run('config', `credential.${url}.username`, credential.login)
      run(
        'config',
        helper,
        '!credential() { if test "$1" = get; then gh auth git-credential get; fi; }; credential',
      )
    }
    return { bare, run, env, url, ref, hook }
  } catch (error) {
    rmSync(bare, { recursive: true, force: true })
    if (error instanceof DeploymentError) throw error
    throw new DeploymentError('Could not prepare the isolated preview repository.')
  }
}

export function pushPreview(
  root: string,
  target: DeployTarget,
  sha: string,
  source: string,
  credential: string | { login: string },
): void {
  const { bare, run, url, ref } = openPreviewRepo(root, target, source, credential)
  try {
    const old = run('ls-remote', '--refs', url, ref).trim()
    const review = target.branch === 'preview/review'
    if (old) {
      const [before, name] = old.split('\t')
      if (name !== ref || !/^[a-f0-9]{40}$/.test(before))
        throw new DeploymentError('Invalid upstream preview reference.')
      if (before === sha) return
      try {
        run('merge-base', '--is-ancestor', before, sha)
      } catch {
        if (review)
          throw new ReviewTipChanged(
            'The Review branch has diverged. Preserve local changes and integrate the shared revision first.',
          )
        throw new DeploymentError(
          'Preview branch has diverged. Fetch and integrate the remote changes first.',
        )
      }
    }
    if (checkedPreview(root, target, source) !== sha)
      throw new DeploymentError('The preview commit changed during verification.')
    // The preceding ancestry check ensures this remains a fast-forward.
    // An empty expected SHA permits creation only if the ref is still absent.
    run(
      'push',
      '--porcelain',
      '--no-follow-tags',
      '--recurse-submodules=no',
      ...(review ? [`--force-with-lease=${ref}:${old.split('\t')[0]}`] : []),
      url,
      `${sha}:${ref}`,
    )
    if (run('ls-remote', '--refs', url, ref).trim() !== `${sha}\t${ref}`)
      throw new DeploymentError('Unable to verify the remote preview tip after the push.')
  } catch (error) {
    if (error instanceof DeploymentError) throw error
    throw new DeploymentError(
      'Could not verify or fast-forward the private preview. Check project access and the outgoing history scan.',
    )
  } finally {
    rmSync(bare, { recursive: true, force: true })
  }
}

export function personalBranch(actor: string) {
  if (!/^[a-z][a-z0-9-]*$/.test(actor) || actor === 'review')
    throw new ReviewDenied('Invalid personal preview actor.')
  return `preview/${actor}`
}

// The privileged side selects the repository and the ref. The guest supplies
// file contents only, never a Git configuration, repository path or push URL.
export async function withReviewRepo<T>(
  root: string,
  source: string,
  credential: string,
  upstream: string,
  dryRun: boolean,
  recheck: () => void,
  use: (repo: ReviewSourceRepo) => Promise<T>,
  destination:
    | 'preview/review'
    | 'release/public'
    | { actor: string; reviewRevision: string } = 'preview/review',
): Promise<T> {
  const personal = typeof destination === 'object'
  const branch = personal ? personalBranch(destination.actor) : destination
  const base = personal ? destination.reviewRevision : upstream
  if (!/^[a-f0-9]{40}$/.test(base) || (upstream && !/^[a-f0-9]{40}$/.test(upstream)))
    throw new ReviewTipChanged('Check the current Review and personal preview revisions.')
  const target = { branch, hostname: '', worker: '' }
  const { bare, run, env, url, ref, hook } = openPreviewRepo(root, target, source, credential)
  let pushStarted = false
  try {
    const review = 'refs/heads/preview/review'
    const verify = (sha: string, checkReview = personal) => {
      const expected = [
        ...(sha ? [`${sha}\t${ref}`] : []),
        ...(checkReview ? [`${base}\t${review}`] : []),
      ]
      const tips = run('ls-remote', '--refs', url, ref, ...(checkReview ? [review] : []))
        .trim()
        .split('\n')
        .filter(Boolean)
      if (expected.length !== tips.length || expected.some((line) => !tips.includes(line)))
        throw new ReviewTipChanged(
          'Review changed. Check the published revision before continuing.',
        )
    }
    verify(upstream)
    for (const key of ['user.name', 'user.email']) {
      const value = git(root, ['config', '--get', key]).trim()
      if (!value || /[\r\n]/.test(value)) throw new DeploymentError('Check the hub Git identity.')
      run('config', key, value)
    }
    const fetch = (name: string, expected: string) => {
      run('fetch', '--quiet', '--no-tags', '--no-recurse-submodules', url, name)
      if (run('rev-parse', 'FETCH_HEAD').trim() !== expected)
        throw new ReviewTipChanged('The remote branch changed during fetch.')
    }
    if (upstream) fetch(ref, upstream)
    if (personal) fetch(review, base)
    let submitted = false
    const repo: ReviewSourceRepo = {
      git(args, input) {
        return git(bare, args, input, env)
      },
      ownerPack(previous) {
        if (!/^[0-9a-f]{40}$/.test(previous)) throw new DeploymentError('Invalid starting commit.')
        run('merge-base', '--is-ancestor', previous, base)
        // An owner VM may have just one snapshot. Normal ^previous also
        // excludes its ancestors, which leaves a merge's other parent
        // missing from a shallow mirror. Advertise just the known base
        // to this pack process. Never change either repository's history.
        const boundary = join(bare, 'owner-boundary')
        writeFileSync(boundary, `${previous}\n`)
        const pack = spawnSync('git', ['pack-objects', '--stdout', '--revs'], {
          cwd: bare,
          env: { ...env, GIT_SHALLOW_FILE: boundary },
          input: `${base}\n^${previous}\n`,
          maxBuffer: 256 * 1024 * 1024,
        })
        if (pack.status !== 0)
          throw new DeploymentError('Could not prepare the owner Review update.')
        return pack.stdout
      },
      push(candidate, parent, rehearsal, fullGuest) {
        // The first personal ref can point directly to the verified shared
        // commit. It must still be absent when the push acquires its lease.
        const initial = personal && !parent && candidate === base
        if (
          rehearsal !== dryRun ||
          submitted ||
          !/^[a-f0-9]{40}$/.test(candidate) ||
          parent !== upstream ||
          (fullGuest === undefined
            ? !initial && run('show', '-s', '--format=%P', candidate).trim() !== (parent || base)
            : branch !== 'preview/review' ||
              !/^[a-f0-9]{40}$/.test(fullGuest) ||
              (candidate !== fullGuest &&
                run('show', '-s', '--format=%P', candidate).trim() !== `${parent} ${fullGuest}`))
        )
          throw new DeploymentError('Expected a checked Review change on the verified tip.')
        // Source-only setup can also publish a checked task directly to Review.
        if (!personal) checkSharedTree(run, source, candidate)
        if (fullGuest) run('merge-base', '--is-ancestor', parent, candidate)
        recheck()
        verify(parent)
        submitted = true
        // The same outgoing policy must pass even for a rehearsal.
        if (dryRun) {
          const result = spawnSync(hook, [url, url], {
            cwd: bare,
            env,
            input: `${ref} ${candidate} ${ref} ${parent || '0'.repeat(40)}\n`,
            stdio: ['pipe', 'ignore', 'ignore'],
          })
          if (result.status !== 0)
            throw new ReviewCheckFailed('Review outgoing history scan failed.')
          return
        }
        pushStarted = true
        run(
          'push',
          '--porcelain',
          '--no-follow-tags',
          '--recurse-submodules=no',
          ...(branch === 'preview/review' || personal
            ? [`--force-with-lease=${ref}:${parent}`]
            : []),
          url,
          `${candidate}:${ref}`,
        )
        // A later Review push cannot change the committed private snapshot.
        verify(candidate, false)
      },
    }
    return await use(repo)
  } catch (error) {
    // The guest treats 409 as proof that no source was sent. Once a push
    // starts, use the hub's unconfirmed outcome (503) until it is verified.
    if (pushStarted)
      throw new Error('Could not confirm the Review push. Check the remote before retrying.')
    if (error instanceof DeploymentError) throw error
    throw new ReviewUnavailable('Could not verify the Review source, outgoing scan or remote tip.')
  } finally {
    rmSync(bare, { recursive: true, force: true })
  }
}
