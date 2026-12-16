// A separate object database per project/repository. No checkout, working tree,
// project files, merge drivers or rebase. The local journal is the outbox.
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import {
  PROJECT_RECORD_BRANCH as branch,
  type CollabStateSecretProvider,
} from './collab-state-sync'
import type { ProjectRecordRow, WebStore } from './db'
import { type RecordProject, repoKey } from './project-record-config'
import { checkParents, decodeChange, MAX_DOCUMENT, verifyRecord } from './project-record-format'

const hash = /^[a-f\d]{40}$/
const treeEntry = /^100644 blob ([a-f\d]{40})\s+(\d+)\t([a-f\d]{64})\.json$/
const blocked = () =>
  new RecordsBlocked(
    'The repository history or a project signature changed. Check the team repository and device access.',
  )
export class RecordsBlocked extends Error {}

export interface RecordGitOptions {
  dataDir: string
  store: WebStore
  secrets: CollabStateSecretProvider
  now: () => number
  fetchFn?: typeof fetch
  allowLocalRepo?: boolean
}

async function credential(project: RecordProject, options: RecordGitOptions) {
  if (options.allowLocalRepo && project.repoUrl.startsWith('/')) return null
  const token = options.secrets.readSecret(project.patLoginName)
  if (!token) throw new RecordsBlocked('The project repository login is missing.')
  const name = repoKey(project.repoUrl).slice('https://github.com/'.length)
  const result = await (options.fetchFn ?? fetch)('https://api.github.com/repos/' + name, {
    redirect: 'error',
    signal: AbortSignal.timeout(15000),
    headers: { authorization: 'Bearer ' + token },
  })
  if ([401, 403, 404].includes(result.status))
    throw new RecordsBlocked('Check access to the private project repository.')
  if (!result.ok) throw new Error('Offline')
  const repo = (await result.json()) as {
    id?: number
    private?: boolean
    full_name?: string
    fork?: boolean
  }
  if (
    repo.private !== true ||
    repo.fork !== false ||
    repo.id !== project.repoId ||
    repo.full_name?.toLowerCase() !== name
  )
    throw new RecordsBlocked('The private repository, owner or repository ID does not match.')
  return token
}

function gitRunner(dir: string, url: string) {
  return (args: string[], input = '', token?: string | null) =>
    new Promise<string>((resolve, reject) => {
      const env: NodeJS.ProcessEnv = {
        HOME: process.env.HOME,
        PATH: process.env.PATH,
        XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
        GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL,
        GIT_TERMINAL_PROMPT: '0',
        GIT_ALLOW_PROTOCOL: url.startsWith('/') ? 'file' : 'https',
        GIT_CONFIG_COUNT: token ? '3' : '2',
        GIT_CONFIG_KEY_0: 'http.followRedirects',
        GIT_CONFIG_VALUE_0: 'false',
        GIT_CONFIG_KEY_1: 'credential.helper',
        GIT_CONFIG_VALUE_1: '',
        GIT_AUTHOR_NAME: 'Aico',
        GIT_AUTHOR_EMAIL: 'records@aico.invalid',
        GIT_COMMITTER_NAME: 'Aico',
        GIT_COMMITTER_EMAIL: 'records@aico.invalid',
      }
      if (token) {
        env.GIT_CONFIG_KEY_2 = 'http.' + url + '.extraHeader'
        env.GIT_CONFIG_VALUE_2 =
          'Authorization: Basic ' + Buffer.from('x-access-token:' + token).toString('base64')
      }
      const child = execFile(
        'git',
        args,
        { cwd: dir, env, timeout: 20000, maxBuffer: 8 << 20 },
        (error, out) => {
          // Do not propagate transport diagnostics, URLs or credentials.
          if (error) reject(new Error('Git unavailable'))
          else resolve(out.trimEnd())
        },
      )
      child.stdin?.on('error', () => reject(new Error('Git input unavailable')))
      child.stdin?.end(input)
    })
}
type Git = ReturnType<typeof gitRunner>

// A successful fetch is insufficient. Reject history rewrites, file
// substitutions and disappearing records even after the process restarts.
async function readTip(
  git: Git,
  project: RecordProject,
  tip: string | null,
  options: RecordGitOptions,
) {
  const { store } = options
  const last = store.projectCheckpoint(project.scope)
  if (last?.tip && last.tip !== tip) {
    if (!tip) throw blocked()
    await git(['merge-base', '--is-ancestor', last.tip, tip]).catch(() => {
      throw blocked()
    })
  }
  const rows = store.projectRecords(project.scope)
  const known = new Map(rows.map((row) => [row.version, row]))
  const observed = new Map<string, ProjectRecordRow>()
  const incoming: ProjectRecordRow[] = []
  const entries = tip ? await git(['ls-tree', '-r', '-l', '-z', tip]) : ''
  for (const entry of entries.split('\0')) {
    if (!entry) continue
    const parts = treeEntry.exec(entry)
    if (!parts || Number(parts[2]) > MAX_DOCUMENT) throw blocked()
    const [, blob, size, version] = parts
    let record = known.get(version)
    if (record) {
      const digest = createHash('sha1')
        .update('blob ' + Buffer.byteLength(record.document) + '\0')
        .update(record.document)
        .digest('hex')
      if (digest !== blob) throw blocked()
    } else {
      const raw = await git(['cat-file', 'blob', blob])
      if (Buffer.byteLength(raw) !== Number(size)) throw blocked()
      try {
        record = verifyRecord(project, raw, version, options.now())
      } catch {
        throw blocked()
      }
    }
    observed.set(version, record)
    if (!known.has(version) || record.state === 'saved') incoming.push(record)
  }
  if (rows.some((row) => row.state !== 'saved' && !observed.has(row.version))) throw blocked()
  const versions = new Map(
    [...observed.values()].map(({ version, document }) => [version, decodeChange(document)]),
  )
  for (const record of incoming) checkParents(decodeChange(record.document), versions)
  return {
    incoming,
    pending: rows.filter((row) => row.state === 'saved' && !observed.has(row.version)),
  }
}

async function commit(git: Git, tip: string | null, rows: ProjectRecordRow[]) {
  await git(['read-tree', tip ?? '--empty'])
  const additions: string[] = []
  for (const { version, document } of rows) {
    const blob = await git(['hash-object', '-w', '--stdin'], document)
    if (!hash.test(blob)) throw blocked()
    additions.push('100644 ' + blob + '\t' + version + '.json\n')
  }
  await git(['update-index', '--index-info'], additions.join(''))
  const tree = await git(['write-tree'])
  const next = await git([
    'commit-tree',
    tree,
    ...(tip ? ['-p', tip] : []),
    '-m',
    'Add signed project records',
  ])
  if (!hash.test(next)) throw blocked()
  return next
}

export async function syncProjectRecords(
  project: RecordProject,
  options: RecordGitOptions,
  authorize: (rows: ProjectRecordRow[], receiving: boolean) => void,
) {
  const token = await credential(project, options)
  const dir = join(options.dataDir, 'project-record-repos', project.id + '-' + project.repoId)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const git = gitRunner(dir, project.repoUrl)
  await git(['init', '--bare', '-q'])
  // Resolve both directions before giving Git the repository-scoped header.
  await git(['config', 'remote.origin.url', project.repoUrl])
  for (const args of [[], ['--push']]) {
    if ((await git(['remote', 'get-url', ...args, '--all', 'origin'])) !== project.repoUrl)
      throw blocked()
  }
  const refs = await git(['ls-remote', '--refs', 'origin'], '', token)
  let tip: string | null = null
  if (refs) {
    if (!hash.test(refs.slice(0, 40)) || refs.slice(40) !== '\t' + branch) throw blocked()
    await git(
      [
        'fetch',
        '--no-tags',
        '--no-recurse-submodules',
        'origin',
        '+' + branch + ':refs/aico/fetched',
      ],
      '',
      token,
    )
    tip = await git(['rev-parse', 'refs/aico/fetched'])
    if (!hash.test(tip)) throw blocked()
  }
  const { incoming, pending } = await readTip(git, project, tip, options)
  authorize(incoming, true)
  options.store.acceptProjectRecords(project.scope, incoming, { tip, at: options.now() })
  if (!pending.length) return
  authorize(pending, false)
  const next = await commit(git, tip, pending)
  const currentToken = await credential(project, options)
  authorize(pending, false)
  // Fast-forward only. A racing writer or lost response leaves the same
  // immutable versions queued for the next exchange.
  await git(['push', 'origin', next + ':' + branch], '', currentToken)
  options.store.acceptProjectRecords(project.scope, pending, { tip: next, at: options.now() })
}
