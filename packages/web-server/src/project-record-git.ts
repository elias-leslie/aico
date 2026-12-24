// A separate object database per project/repository. No checkout, working tree,
// project files, merge drivers or rebase. The local journal is the outbox.
import { execFile, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import {
  PROJECT_RECORD_BRANCH as branch,
  type CollabStateSecretProvider,
  validateStateRepoUrl,
} from './collab-state-sync'
import type { ProjectRecordRow, WebStore } from './db'
import { type RecordProject, repoKey } from './project-record-config'
import {
  type Change,
  checkParents,
  decodeChange,
  MAX_DOCUMENT,
  verifyRecord,
} from './project-record-format'
import { HttpError } from './tether'

const hash = /^[a-f\d]{40}$/
const treeEntry = /^100644 blob ([a-f\d]{40})\s+(\d+)\t([a-f\d]{64})\.json$/
const blocked = () =>
  new RecordsBlocked(
    'The repository history or a project signature changed. Check the team repository and device access.',
  )
export class RecordsBlocked extends Error {}
export class RecordsAccessError extends RecordsBlocked {}
export class RecordsOffline extends Error {}

const access = () => new RecordsAccessError('Check the project repository login and access.')
const configuration = () => new RecordsAccessError('Check the project repository configuration.')
const offline = () => new RecordsOffline('The project repository is offline.')

export interface RecordGitOptions {
  dataDir: string
  store: WebStore
  secrets: CollabStateSecretProvider
  now: () => number
  fetchFn?: typeof fetch
  allowLocalRepo?: boolean
}

type GitHubAccount = NonNullable<RecordProject['githubCli']>
type Login = string | GitHubAccount | null

// Only use this hub's saved GitHub CLI account. Never inherit an agent's temporary
// GH_TOKEN, a release profile, debug logging, or a caller-selected endpoint.
function ghEnvironment() {
  const { HOME, PATH, XDG_CONFIG_HOME, XDG_RUNTIME_DIR, DBUS_SESSION_BUS_ADDRESS } = process.env
  return {
    HOME,
    PATH,
    XDG_CONFIG_HOME,
    XDG_RUNTIME_DIR,
    DBUS_SESSION_BUS_ADDRESS,
    GH_PROMPT_DISABLED: '1',
    GH_NO_UPDATE_NOTIFIER: '1',
  }
}

const githubUnavailable = () =>
  new RecordsAccessError(
    'Check GitHub CLI sign-in on this device and access to the private records repository.',
  )

const offlineStatus = (status: number) => status >= 500 || status === 408 || status === 429

function githubOffline(stderr: string) {
  // gh reports HTTP status on stderr. Match the direct API path without forwarding diagnostics.
  const status = /\bHTTP (\d{3})\b/i.exec(stderr)?.[1]
  if (status) return offlineStatus(Number(status))
  return /error connecting to|could not resolve|no such host|temporary failure in name resolution|failed to connect|network is unreachable|connection (reset|refused)|timed out|i\/o timeout|TLS handshake timeout|context deadline exceeded/i.test(
    stderr,
  )
}

function githubMetadata(path: string) {
  return new Promise<Record<string, unknown>>((resolve, reject) => {
    execFile(
      'gh',
      ['api', '--hostname', 'github.com', path],
      { env: ghEnvironment(), timeout: 15000 },
      (error, stdout, stderr) => {
        if (error)
          return reject(error.killed || githubOffline(stderr) ? offline() : githubUnavailable())
        try {
          resolve(JSON.parse(stdout))
        } catch {
          reject(githubUnavailable())
        }
      },
    )
  })
}

export async function githubAccount(): Promise<GitHubAccount> {
  const { login, id } = await githubMetadata('user')
  if (
    typeof login !== 'string' ||
    !/^[a-zA-Z0-9][a-zA-Z0-9-]{0,38}$/.test(login) ||
    typeof id !== 'number' ||
    !Number.isSafeInteger(id) ||
    id < 1
  )
    throw githubUnavailable()
  return { login, id }
}

async function repository(
  project: Pick<RecordProject, 'repoUrl' | 'patLoginName' | 'githubCli'>,
  options: RecordGitOptions,
) {
  try {
    if (validateStateRepoUrl(project.repoUrl) !== project.repoUrl) throw configuration()
  } catch {
    throw configuration()
  }
  const name = repoKey(project.repoUrl).slice('https://github.com/'.length)
  if (project.githubCli) {
    const account = await githubAccount()
    if (
      project.patLoginName ||
      account.id !== project.githubCli.id ||
      account.login !== project.githubCli.login
    )
      throw new RecordsAccessError(
        'The active GitHub account changed. Switch back to the account used for pairing.',
      )
    const repo = await githubMetadata('repos/' + name)
    return { token: account, id: checkedId(repo, name) }
  }
  let token: string | null
  try {
    if (!project.patLoginName) throw configuration()
    token = options.secrets.readSecret(project.patLoginName)
  } catch {
    throw configuration()
  }
  if (!token || /[^\x21-\x7e]/.test(token)) throw access()
  let result: Response
  try {
    result = await (options.fetchFn ?? fetch)('https://api.github.com/repos/' + name, {
      redirect: 'error',
      signal: AbortSignal.timeout(15000),
      headers: { authorization: 'Bearer ' + token },
    })
  } catch {
    throw offline()
  }
  if (!result.ok) {
    if (offlineStatus(result.status)) throw offline()
    throw access()
  }
  const repo = (await result.json().catch(() => null)) as Record<string, unknown> | null
  return { token, id: checkedId(repo, name) }
}

function checkedId(repo: Record<string, unknown> | null, name: string) {
  if (
    repo?.private !== true ||
    repo.fork !== false ||
    typeof repo.id !== 'number' ||
    !Number.isSafeInteger(repo.id) ||
    repo.id < 1 ||
    typeof repo.full_name !== 'string' ||
    repo.full_name.toLowerCase() !== name
  )
    throw new RecordsAccessError('The private repository, owner or repository ID does not match.')
  return repo.id
}

export async function newRepositoryId(
  repoUrl: string,
  auth: Pick<RecordProject, 'patLoginName' | 'githubCli'>,
  options: RecordGitOptions,
) {
  return (await repository({ repoUrl, ...auth }, options)).id
}

async function credential(project: RecordProject, options: RecordGitOptions) {
  if (options.allowLocalRepo && project.repoUrl.startsWith('/')) return null
  const { id, token } = await repository(project, options)
  if (id !== project.repoId)
    throw new RecordsAccessError('The private repository, owner or repository ID does not match.')
  return token
}

// The outgoing verifier clears GIT_* before its live HEAD lookup. A repo-local
// include survives that boundary. Only the short-lived socket serves credentials.
// Git invokes helpers with get/store/erase. Never forward store or erase.
const helper = `!"$AICO_RECORD_NODE" -e '
if (process.argv[1] === "get") {
  const socket = require("node:net").connect(process.env.AICO_RECORD_SOCKET)
  process.stdin.pipe(socket).pipe(process.stdout)
}'`

async function withCredentials(
  dir: string,
  url: string,
  login: () => Login,
  exchange: (git: Git) => Promise<void>,
) {
  const account = login()
  if (!account) return exchange(gitRunner(dir, url))
  const username = typeof account === 'string' ? 'x-access-token' : account.login
  const path = new URL(url).pathname.slice(1)
  const temp = mkdtempSync(join(tmpdir(), 'aico-record-'))
  const socketPath = join(temp, 'auth')
  const server = createServer({ allowHalfOpen: true }, (socket) => {
    let input = ''
    socket.on('error', () => socket.destroy())
    socket.setEncoding('utf8').on('data', (chunk) => {
      input += chunk
    })
    socket.on('end', () => {
      const lines = input.split('\n')
      const matches = (key: string, value: string) => {
        const fields = lines.filter((line) => line.startsWith(key + '='))
        return fields.length === 1 && fields[0] === key + '=' + value
      }
      // An already-connected helper cannot claim a login after cleanup.
      const token = server.listening ? login() : null
      if (
        token &&
        matches('protocol', 'https') &&
        matches('host', 'github.com') &&
        matches('path', path) &&
        (!lines.some((line) => line.startsWith('username=')) || matches('username', username))
      ) {
        if (typeof token === 'string')
          return socket.end('username=x-access-token\npassword=' + token + '\n\n')
        // Stream GitHub CLI's answer directly to the requesting Git helper.
        // Never persist, log or forward a credential to another path or operation.
        const child = spawn('gh', ['auth', 'git-credential', 'get'], {
          env: ghEnvironment(),
          stdio: ['pipe', 'pipe', 'ignore'],
          timeout: 15000,
        })
        child.on('error', () => socket.destroy())
        child.stdin.on('error', (error: NodeJS.ErrnoException) => {
          if (error.code !== 'EPIPE') socket.destroy()
        })
        child.stdout.pipe(socket)
        child.stdin.end(
          'protocol=https\nhost=github.com\npath=' + path + '\nusername=' + username + '\n\n',
        )
      } else socket.end('quit=true\n\n')
    })
  })
  const include = 'aico-records.auth'
  const config = join(dir, include)
  try {
    server.listen(socketPath)
    await once(server, 'listening')
    const git = gitRunner(dir, url, socketPath)
    await git([
      'config',
      '--local',
      '--fixed-value',
      '--replace-all',
      'include.path',
      include,
      include,
    ])
    writeFileSync(
      config,
      [
        '[http "' + url + '"]',
        'followRedirects = false',
        'extraHeader =',
        '[credential]',
        'helper =',
        'interactive = false',
        '[credential "' + url + '"]',
        'useHttpPath = true',
        'username = ' + username,
        'helper = ' + JSON.stringify(helper),
        '',
      ].join('\n'),
      { mode: 0o600 },
    )
    await exchange(git)
  } finally {
    server.close()
    rmSync(config, { force: true })
    rmSync(temp, { recursive: true, force: true })
  }
}

function gitFailure(command: string, stderr: string) {
  // Classify in memory. Do not propagate diagnostics, credentials or URLs.
  if (
    /authentication failed|could not read (username|password)|invalid username|access denied|permission .*denied|repository not found|returned error: (401|403|404)|credential helper/i.test(
      stderr,
    )
  )
    return access()
  if (/publication refused|pre-push hook/i.test(stderr))
    return new RecordsBlocked('The outgoing project repository check refused this push.')
  if (
    /could not resolve|failed to connect|timed out|connection (reset|refused)|network is unreachable|returned error: (408|429|5\d\d)|does not appear to be a git repository/i.test(
      stderr,
    )
  )
    return offline()
  if (command === 'push')
    return new RecordsBlocked('The repository refused the push. Saved changes stay here.')
  return configuration()
}

const maxBuffer = 8 << 20
export function gitRunner(dir: string, url: string, socket?: string) {
  const env: NodeJS.ProcessEnv = {
    HOME: process.env.HOME,
    PATH: process.env.PATH,
    XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
    GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL,
    GIT_TERMINAL_PROMPT: '0',
    GIT_ALLOW_PROTOCOL: url.startsWith('/') ? 'file' : 'https',
    GIT_NO_REPLACE_OBJECTS: '1',
    GIT_AUTHOR_NAME: 'Aico',
    GIT_AUTHOR_EMAIL: 'records@aico.invalid',
    GIT_COMMITTER_NAME: 'Aico',
    GIT_COMMITTER_EMAIL: 'records@aico.invalid',
    ...(socket && { AICO_RECORD_NODE: process.execPath, AICO_RECORD_SOCKET: socket }),
  }
  return (args: string[], input: string | string[] = '') =>
    new Promise<Buffer>((resolve, reject) => {
      const child = execFile(
        'git',
        args,
        // Admission and the outgoing verifier have their own budgets.
        { cwd: dir, env, encoding: 'buffer', timeout: args[0] === 'push' ? 0 : 20000, maxBuffer },
        (error, out, stderr) => {
          if (error?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') reject(blocked())
          else if (error) reject(error.killed ? offline() : gitFailure(args[0], stderr.toString()))
          else resolve(out)
        },
      )
      if (!child.stdin) return
      // Fast git commands that do not read stdin can exit before end() closes the pipe,
      // emitting EPIPE even when git exits 0; let the execFile callback decide the outcome.
      child.stdin.on('error', (error: NodeJS.ErrnoException) => {
        if (error.code !== 'EPIPE') reject(configuration())
      })
      if (typeof input === 'string') child.stdin.end(input)
      else Readable.from(input).pipe(child.stdin)
    })
}
type Git = ReturnType<typeof gitRunner>
type Authorize = (rows: ProjectRecordRow[], receiving: boolean) => void

// Read complete binary batch frames. One document can't consume the next header,
// and a long backlog doesn't need to fit in one execFile buffer.
interface Entry {
  blob: string
  size: number
  version: string
}
function blobHash(document: string) {
  return createHash('sha1')
    .update('blob ' + Buffer.byteLength(document) + '\0')
    .update(document)
    .digest('hex')
}

async function readBlobs(git: Git, entries: Entry[], accept: (entry: Entry, raw: string) => void) {
  let index = 0
  while (index < entries.length) {
    const start = index
    let bytes = 0
    // SHA-1, " blob ", decimal size and both newlines.
    while (index < entries.length && bytes + entries[index].size + 64 <= maxBuffer) {
      bytes += entries[index++].size + 64
    }
    const batch = entries.slice(start, index)
    const output = await git(['cat-file', '--batch'], batch.map(({ blob }) => blob + '\n').join(''))
    let cursor = 0
    for (const entry of batch) {
      const header = entry.blob + ' blob ' + entry.size + '\n'
      if (output.toString('utf8', cursor, cursor + header.length) !== header) throw blocked()
      cursor += header.length
      const raw = output.toString('utf8', cursor, cursor + entry.size)
      cursor += entry.size
      if (output[cursor++] !== 10 || blobHash(raw) !== entry.blob) throw blocked()
      accept(entry, raw)
    }
    if (cursor !== output.length) throw blocked()
  }
}

// A successful fetch is insufficient. Reject history rewrites, file
// substitutions and disappearing records even after the process restarts.
async function readTip(
  git: Git,
  project: RecordProject,
  tip: string | null,
  options: RecordGitOptions,
) {
  const last = options.store.projectCheckpoint(project.scope)
  if (last?.tip && last.tip !== tip) {
    if (!tip) throw blocked()
    await git(['merge-base', '--is-ancestor', last.tip, tip]).catch(() => {
      throw blocked()
    })
  }
  const rows = options.store.projectRecords(project.scope)
  const known = new Map(rows.map((row) => [row.version, row]))
  const observed = new Map<string, ProjectRecordRow>()
  const incoming: ProjectRecordRow[] = []
  const missing: Entry[] = []
  const entries = tip ? (await git(['ls-tree', '-r', '-l', '-z', tip])).toString() : ''
  for (const entry of entries.split('\0')) {
    if (!entry) continue
    const parts = treeEntry.exec(entry)
    if (!parts || Number(parts[2]) > MAX_DOCUMENT) throw blocked()
    const [, blob, size, version] = parts
    const record = known.get(version)
    if (record) {
      if (blobHash(record.document) !== blob) throw blocked()
      observed.set(version, record)
      if (record.state === 'saved') incoming.push(record)
    } else {
      missing.push({ blob, size: Number(size), version })
    }
  }
  await readBlobs(git, missing, ({ version }, raw) => {
    try {
      const record = verifyRecord(project, raw, version, options.now())
      observed.set(version, record)
      incoming.push(record)
    } catch {
      throw blocked()
    }
  })
  if (rows.some((row) => row.state !== 'saved' && !observed.has(row.version))) throw blocked()
  // The tree and every known blob were checked above. Only decode the
  // parent documents these new records actually reference.
  const versions = new Map<string, Change>()
  for (const record of incoming) {
    const change = decodeChange(record.document)
    for (const version of change.parents) {
      const parent = observed.get(version)
      if (parent && !versions.has(version)) versions.set(version, decodeChange(parent.document))
    }
    checkParents(change, versions)
  }
  return {
    incoming,
    pending: rows.filter((row) => row.state === 'saved' && !observed.has(row.version)),
    observed,
  }
}

// The journal appends parents before children. Check the batch first to avoid
// reloading the access directory per row in the common case.
function outgoing(
  pending: ProjectRecordRow[],
  observed: Map<string, ProjectRecordRow>,
  authorize: Authorize,
) {
  try {
    authorize(pending, false)
    return pending
  } catch (error) {
    if (!(error instanceof RecordsBlocked || error instanceof HttpError)) throw error
    // A project-wide denial must stop the whole push.
    authorize([], false)
    const available = new Set(observed.keys())
    const subset = pending.filter((row) => {
      try {
        authorize([row], false)
      } catch (reason) {
        if (reason instanceof RecordsBlocked || reason instanceof HttpError) return false
        throw reason
      }
      if (decodeChange(row.document).parents.some((parent) => !available.has(parent))) return false
      available.add(row.version)
      return true
    })
    if (subset.length === pending.length) throw error
    return subset
  }
}

async function commit(git: Git, tip: string | null, rows: ProjectRecordRow[]) {
  await git(['read-tree', tip ?? '--empty'])
  // Only length-framed blobs enter fast-import. No refs, paths or commands
  // come from document content. write-tree verifies that the objects exist.
  const blobs: string[] = []
  const additions: string[] = []
  for (const { version, document } of rows) {
    const bytes = Buffer.byteLength(document)
    if (!/^[a-f\d]{64}$/.test(version) || bytes > MAX_DOCUMENT) throw blocked()
    blobs.push('blob\ndata ' + bytes + '\n', document, '\n')
    additions.push('100644 ' + blobHash(document) + '\t' + version + '.json\n')
  }
  blobs.push('done\n')
  await git(['fast-import', '--quiet', '--done'], blobs)
  await git(['update-index', '--index-info'], additions)
  const tree = (await git(['write-tree'])).toString().trim()
  if (!hash.test(tree)) throw blocked()
  const next = (
    await git([
      'commit-tree',
      tree,
      ...(tip ? ['-p', tip] : []),
      '-m',
      'Add signed project records',
    ])
  )
    .toString()
    .trim()
  if (!hash.test(next)) throw blocked()
  return next
}

export async function syncProjectRecords(
  project: RecordProject,
  options: RecordGitOptions,
  authorize: Authorize,
  preflight?: 'start' | 'enroll' | 'login',
) {
  let token = await credential(project, options)
  const dir = join(options.dataDir, 'project-record-repos', project.id + '-' + project.repoId)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const local = gitRunner(dir, project.repoUrl)
  if (!existsSync(join(dir, 'HEAD'))) await local(['init', '--bare', '-q'])
  await local(['config', 'remote.origin.url', project.repoUrl])
  for (const args of [[], ['--push']]) {
    if (
      (await local(['remote', 'get-url', ...args, '--all', 'origin'])).toString() !==
      project.repoUrl + '\n'
    )
      throw configuration()
  }
  let published = false
  await withCredentials(
    dir,
    project.repoUrl,
    () => token,
    async (git) => {
      const refs = (await git(['ls-remote', '--refs', 'origin'])).toString()
      if (refs && (!hash.test(refs.slice(0, 40)) || refs.slice(40) !== '\t' + branch + '\n'))
        throw blocked()
      let tip = refs.slice(0, 40) || null
      const { store } = options
      if (preflight) {
        if (preflight === 'start' && tip)
          throw new RecordsBlocked('Use an empty private repository or join with an invitation.')
        if (
          preflight !== 'login' &&
          (store.projectCheckpoint(project.scope) || store.projectRecords(project.scope).length)
        )
          throw new RecordsBlocked(
            'This device already has a records history here. Restore its original configuration.',
          )
      }
      // The checkpoint and incoming rows were committed together. Probe just
      // the outbox before loading any documents or transferring objects.
      const unchanged = !preflight && store.projectCheckpoint(project.scope)?.tip === tip
      if (
        unchanged &&
        !store
          .syncHandle()
          .db.prepare("SELECT 1 FROM project_records WHERE scope=? AND state='saved' LIMIT 1")
          .get(project.scope)
      ) {
        authorize([], true)
        store.acceptProjectRecords(project.scope, [], { tip, at: options.now() })
        return
      }
      // A local send commonly builds on our previous push. The remote
      // still advertised that exact checkpoint. Repair a missing cache
      // by fetching, and always verify the tree before building on it.
      const cached =
        tip &&
        unchanged &&
        (await local(['cat-file', '-e', tip + '^{tree}']).then(
          () => true,
          () => false,
        ))
      if (tip && !cached) {
        await git([
          'fetch',
          '--no-tags',
          '--no-recurse-submodules',
          'origin',
          '+' + branch + ':refs/aico/fetched',
        ])
        tip = (await git(['rev-parse', 'refs/aico/fetched'])).toString().trim()
        if (!hash.test(tip)) throw blocked()
      }
      const { incoming, pending, observed } = await readTip(local, project, tip, options)
      // Before enrolling, verify the entire history without importing or publishing anything.
      if (preflight) return
      authorize(incoming, true)
      store.acceptProjectRecords(project.scope, incoming, { tip, at: options.now() })
      if (!pending.length) return
      let publish = outgoing(pending, observed, authorize)
      while (publish.length) {
        const next = await commit(local, tip, publish)
        token = await credential(project, options)
        // Access may change while preparing the commit. Rebuild only for a
        // strictly smaller set, always from the verified parent.
        const current = outgoing(publish, observed, authorize)
        if (current.length < publish.length) {
          publish = current
          continue
        }
        // Fast-forward only. A racing writer or lost response leaves the same
        // immutable versions queued for the next exchange.
        await git([
          'push',
          '--no-follow-tags',
          '--recurse-submodules=no',
          'origin',
          next + ':' + branch,
        ])
        store.acceptProjectRecords(project.scope, publish, { tip: next, at: options.now() })
        published = true
        break
      }
      if (publish.length !== pending.length)
        throw new RecordsBlocked(
          'Some changes stayed here because their authors or earlier versions need project access.',
        )
    },
  )
  return published
}
