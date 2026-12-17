// Only the source repository's Git objects cross into the push process. Local Git
// config, hooks, credentials, working files and push URLs stay in the checkout.
import { spawnSync } from 'node:child_process'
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

export class DeploymentError extends Error {}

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

export function checkedPreview(root: string, target: DeployTarget, source: string): string {
  const read = (...args: string[]) =>
    git(root, ['-c', 'core.fsmonitor=false', ...args], undefined, environment())
  if (
    realpathSync(read('rev-parse', '--show-toplevel').trim()) !== realpathSync(root) ||
    read('symbolic-ref', '-q', 'HEAD').trim() !== `refs/heads/${target.branch}` ||
    !/^preview\/[a-z][a-z0-9-]*$/.test(target.branch)
  )
    throw new DeploymentError(`Use the registered ${target.branch} checkout.`)
  const remote = read('config', '--get-all', 'remote.origin.url').trim()
  if (
    ![
      `https://github.com/${source}`,
      `git@github.com:${source}`,
      `ssh://git@github.com/${source}`,
    ].includes(remote.replace(/\.git$/, ''))
  )
    throw new DeploymentError('The registered source does not match the project GitHub repository.')
  if (read('status', '--porcelain', '--untracked-files=all', '--ignore-submodules=none'))
    throw new DeploymentError(
      'Commit or set aside all checkout changes before deploying a preview.',
    )
  const sha = read('rev-parse', '--verify', 'HEAD^{commit}').trim()
  // A valid acceptance of the base application does not prove that the
  // selected preview branch contains the build the runner will execute.
  const build = config.builds.find(
    (item) => item.source === source && item.branches.includes(target.branch),
  )
  if (build) {
    const files = read('ls-tree', '-z', sha, '--', ...build.paths)
      .split('\0')
      .filter(Boolean)
    const missing = new DeploymentError(
      `${target.branch} is missing its preview build or tests. No source was sent.`,
    )
    if (
      files.length !== build.paths.length ||
      files.some((file) => !/^100(644|755) blob /.test(file))
    )
      throw missing
    if (build.scripts.length) {
      const manifest = JSON.parse(read('cat-file', 'blob', `${sha}:web/package.json`))
      if (
        build.scripts.some(
          (name) => typeof manifest?.scripts?.[name] !== 'string' || !manifest.scripts[name].trim(),
        )
      )
        throw missing
    }
  }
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

/** Only metadata reaches ST. Git invokes the CLI directly on its private credential pipe. */
function checkGithubCli(
  cwd: string,
  env: NodeJS.ProcessEnv,
  login: string,
  source: string,
  branch: string,
) {
  const api = (path: string) => {
    const result = spawnSync('gh', ['api', '--hostname', 'github.com', path], {
      cwd,
      env,
      stdio: ['ignore', 'pipe', 'ignore'],
      encoding: 'utf8',
    })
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
    repo.permissions?.push !== true ||
    typeof repo.default_branch !== 'string' ||
    !repo.default_branch ||
    repo.default_branch === branch
  )
    throw new DeploymentError('Check the private repository, preview branch and push access.')
}

export function pushPreview(
  root: string,
  target: DeployTarget,
  sha: string,
  source: string,
  credential: string | { login: string },
): void {
  const env = environment()
  if (typeof credential !== 'string') {
    // Use the guest's installed tools and saved account. Ignore caller PATH,
    // profile overrides, CI credentials, alternate hosts and debug settings.
    env.PATH = '/usr/local/bin:/usr/bin:/bin'
    env.GH_CONFIG_DIR = join(homedir(), '.config/gh')
    env.GH_PROMPT_DISABLED = '1'
    env.GH_NO_UPDATE_NOTIFIER = '1'
    env.XDG_RUNTIME_DIR = process.env.XDG_RUNTIME_DIR
    env.DBUS_SESSION_BUS_ADDRESS = process.env.DBUS_SESSION_BUS_ADDRESS
  }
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
      checkGithubCli(bare, env, credential.login, source, target.branch)
      run('config', `credential.${url}.username`, credential.login)
      run(
        'config',
        helper,
        '!credential() { if test "$1" = get; then gh auth git-credential get; fi; }; credential',
      )
    }
    const old = run('ls-remote', '--refs', url, ref).trim()
    if (old) {
      const [before, name] = old.split('\t')
      if (name !== ref || !/^[a-f0-9]{40}$/.test(before))
        throw new DeploymentError('Invalid upstream preview reference.')
      if (before === sha) return
      try {
        run('merge-base', '--is-ancestor', before, sha)
      } catch {
        throw new DeploymentError(
          'Preview branch has diverged. Fetch and integrate the remote changes first.',
        )
      }
    }
    if (checkedPreview(root, target, source) !== sha)
      throw new DeploymentError('The preview commit changed during verification.')
    run('push', '--porcelain', '--no-follow-tags', '--recurse-submodules=no', url, `${sha}:${ref}`)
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
