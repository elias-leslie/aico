// `aico wip`: a copy of the active repos, uncommitted work included, on the other full Aico machines.
// It turns itself on when the fleet has another full-role machine on other hardware and is off and
// quiet otherwise. One job per full machine runs `aico wip run`; each repo has one bare mirror per
// receiver, under refs/aico/wip/<this machine>/{heads,stash}/<branch>. Nothing here touches a user's
// index, HEAD, stash or working tree, and nothing goes to GitHub or any other remote: the only
// destination is a peer reached over the fleet link (`tether fleet exec`), never an ssh alias.
// Limits and exclusions are data/wip-mirror.json; the interval is the job in packages/jobs.

import { createHash } from 'node:crypto'
import {
  copyFileSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { requestExec, runExec } from '@aico/fleet/exec'
import { fullPeers } from '@aico/fleet/peers'
import { readSettings } from '@aico/fleet/settings'
import { readPins } from '@aico/fleet/trust'
import { aicoDataDir } from '@aico/shared/data-dir'
import { withFileLock, writeFileDurable } from '@aico/shared/durable-file'
import {
  deleteStatusRow,
  discardQueuedRows,
  machineId,
  outboxDir,
  postOrKeep,
  type StatusRow,
  statusRowsUrl,
} from '@aico/status'
import wipConfig from '../data/wip-mirror.json' with { type: 'json' }
import { Refusal } from './deploy'
import { expandHome, type Runner, type RunResult, run as shell, tail } from './sh'

export type WipConfig = typeof wipConfig

const MB = 1024
const STATUS_TIMEOUT_MS = 10_000
const bootIdPath = '/proc/sys/kernel/random/boot_id'
const PROJECT = /^[a-z0-9][a-z0-9_-]{0,99}$/
const sq = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`
const mb = (kib: number) =>
  kib >= 1024 * 1024 ? `${(kib / 1024 / 1024).toFixed(1)} GB` : `${Math.round(kib / 1024)} MB`

/** A full peer, as the mirror uses it. */
export interface Peer {
  name: string
  /** Runs a shell script in the peer's home as its Aico user. */
  exec(script: string): Promise<{ code: number; out: string }>
  /** The git address of a path below the peer's home, and the environment git needs to reach it. */
  remote(rel: string): { url: string; env: NodeJS.ProcessEnv }
}

export interface WipProject {
  id: string
  root: string
  name?: string
}

export interface WipDeps {
  cfg: WipConfig
  git: Runner
  machine: string
  /** The full peers on other hardware; `off` is the plain reason there are none. */
  peers(): Promise<{ peers: Peer[]; off: string | null }>
  projects(): WipProject[]
  /** Only these projects (the run after a commit); the rest of the state is left alone. */
  only?: string[]
  localBootId(): string | null
  state: string
  now(): Date
  /** Where a project's standby checkout goes on a peer (default: the same path as here). */
  standbyRoot?(root: string): string
}

export interface Problem {
  /** The Status row's suffix: a project id, or `peer-NAME`. */
  key: string
  what: string
  project?: string
  state: 'off' | 'warn' | 'failed'
  reason: string
}

export interface WipReport {
  /** Why nothing was copied because nothing should be, else null. */
  off: string | null
  peers: number
  mirrored: string[]
  unchanged: number
  problems: Problem[]
  /** The Status row keys that now stand, for the caller to clear the others. */
  rows: string[]
  /** Repos and standbys verified current on every peer, even if their old row was untracked. */
  verified: Set<string>
  /** A full scan with all peers available can also clear rows for inactive projects. */
  reconcileAll: boolean
  /** Previous rows superseded by this run, including reports still waiting in the outbox. */
  cleared: string[]
  /** Repos outside the pinned list with no commits or uncommitted work in the active window. */
  idle: number
}

interface RepoState {
  /** Fingerprint last pushed, per peer. */
  pushed: Record<string, string>
  problem?: Problem
  /** The branch and heads each peer's standby checkout was last brought to. */
  standby?: Record<string, string>
  standbyProblem?: Problem
}
interface WipState {
  repos: Record<string, RepoState>
  /** Status row ids posted by the last run. */
  rows: string[]
}

const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
const fingerprints = (value: unknown) =>
  record(value) && Object.values(value).every((print) => typeof print === 'string')
const validProblem = (value: unknown) =>
  value === undefined ||
  (record(value) &&
    typeof value.key === 'string' &&
    typeof value.what === 'string' &&
    typeof value.reason === 'string' &&
    (value.state === 'off' || value.state === 'warn' || value.state === 'failed'))

function readState(path: string): WipState {
  try {
    const value = JSON.parse(readFileSync(path, 'utf8')) as WipState
    if (
      record(value?.repos) &&
      Object.values(value.repos).every(
        (repo) =>
          record(repo) &&
          fingerprints(repo.pushed) &&
          (repo.standby === undefined || fingerprints(repo.standby)) &&
          validProblem(repo.problem) &&
          validProblem(repo.standbyProblem),
      ) &&
      Array.isArray(value.rows) &&
      value.rows.every((key) => typeof key === 'string')
    )
      return value
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT') return { repos: {}, rows: [] }
    if (code) throw new Refusal(`Could not read the repo copy state (${code}).`, 1)
  }
  throw new Refusal('The repo copy state is invalid. The saved file was left alone.', 1)
}
function writeState(path: string, state: WipState): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  writeFileDurable(path, JSON.stringify(state), { mode: 0o600 })
}

const quietEnv = (extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => ({
  ...process.env,
  GIT_OPTIONAL_LOCKS: '0',
  GIT_TERMINAL_PROMPT: '0',
  ...extra,
})

function skipReason(cfg: WipConfig, project: WipProject): string | null {
  const segments = project.root.split('/')
  const hit = cfg.skipPaths.find(
    (rule) => project.id === rule.segment || segments.includes(rule.segment),
  )
  return hit ? hit.reason : null
}

/** A plain project folder is a normal skip. Missing or unreadable paths cannot establish that. */
function plainDirectory(root: string): boolean {
  try {
    return statSync(root).isDirectory() && !lstatSync(join(root, '.git'), { throwIfNoEntry: false })
  } catch {
    return false
  }
}

/** What changed in the working tree, as a fingerprint of paths with their size and mtime. */
function dirtyState(
  git: Runner,
  root: string,
): { fingerprint: string; paths: number; kib: number } | { error: string } {
  const status = git(
    'git',
    ['-C', root, 'status', '--porcelain=v1', '-z', '--untracked-files=all'],
    {
      env: quietEnv(),
    },
  )
  if (status.code) return { error: `git status failed: ${tail(status, 3)}` }
  const records = status.out.split('\0')
  const hash = createHash('sha1')
  let paths = 0
  let bytes = 0
  for (let i = 0; i < records.length; i++) {
    const record = records[i] as string
    if (!record) continue
    const path = record.slice(3)
    if (record[0] === 'R' || record[0] === 'C') i++
    paths++
    try {
      const stat = lstatSync(join(root, path))
      bytes += stat.isFile() ? stat.size : 0
      hash.update(`${record.slice(0, 2)} ${path} ${stat.size} ${stat.mtimeMs}\n`)
    } catch {
      hash.update(`${record.slice(0, 2)} ${path} gone\n`)
    }
  }
  return { fingerprint: hash.digest('hex'), paths, kib: Math.ceil(bytes / 1024) }
}

/**
 * The working tree as a commit on top of HEAD, built in a throwaway index (a copy of the real one,
 * so unchanged files are not read again). The real index, HEAD, refs and files are not touched;
 * the only effect on the repo is new objects. Null when the tree equals HEAD's.
 */
function wipCommit(
  git: Runner,
  root: string,
  head: string | null,
  label: string,
  cfg: WipConfig,
): { sha: string } | { error: string } | null {
  const dir = mkdtempSync(join(tmpdir(), 'aico-wip-'))
  try {
    const real = git(
      'git',
      ['-C', root, 'rev-parse', '--path-format=absolute', '--git-path', 'index'],
      {
        env: quietEnv(),
      },
    )
    const index = join(dir, 'index')
    const env = quietEnv({
      GIT_INDEX_FILE: index,
      GIT_AUTHOR_NAME: 'Aico WIP',
      GIT_AUTHOR_EMAIL: 'wip@aico.invalid',
      GIT_COMMITTER_NAME: 'Aico WIP',
      GIT_COMMITTER_EMAIL: 'wip@aico.invalid',
    })
    let seeded = false
    if (!real.code) {
      try {
        copyFileSync(real.out.trim(), index)
        seeded = true
      } catch {}
    }
    if (!seeded && head) {
      const read = git('git', ['-C', root, 'read-tree', head], { env })
      if (read.code) return { error: `git read-tree failed: ${tail(read, 3)}` }
    }
    // An add exclusion leaves staged blobs in the copied index. Restore only those paths
    // to their committed versions before taking the working-tree snapshot.
    if (seeded && cfg.excludeFiles.length) {
      const reset = git(
        'git',
        [
          '-C',
          root,
          'reset',
          '-q',
          ...(head ? [head] : []),
          '--',
          ...cfg.excludeFiles.map((name) => `:(glob)**/${name}`),
        ],
        { env },
      )
      if (reset.code) return { error: 'could not apply file exclusions to the temporary index' }
    }
    const add = git(
      'git',
      [
        '-C',
        root,
        'add',
        '-A',
        '--',
        '.',
        ...cfg.excludeFiles.map((name) => `:(exclude,glob)**/${name}`),
      ],
      { env },
    )
    if (add.code) return { error: `could not read the working tree: ${tail(add, 3)}` }
    const tree = git('git', ['-C', root, 'write-tree'], { env })
    if (tree.code) return { error: `git write-tree failed: ${tail(tree, 3)}` }
    const treeId = tree.out.trim()
    if (head) {
      const same = git('git', ['-C', root, 'rev-parse', `${head}^{tree}`], { env: quietEnv() })
      if (!same.code && same.out.trim() === treeId) return null
    }
    const made = git(
      'git',
      ['-C', root, 'commit-tree', treeId, ...(head ? ['-p', head] : []), '-m', label],
      { env },
    )
    return made.code
      ? { error: `git commit-tree failed: ${tail(made, 3)}` }
      : { sha: made.out.trim() }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

interface Disk {
  freeKiB: number
  usedKiB: number
  have: Set<string>
}

async function look(
  peer: Peer,
  cfg: WipConfig,
  machine: string,
): Promise<Disk | { state: Problem['state']; reason: string }> {
  const dir = sq(cfg.mirrorDir)
  const answer = await peer.exec(
    `mkdir -p ${dir}/${sq(machine)} && df -Pk ${dir} | tail -n 1 && du -sk ${dir} && ls -1 ${dir}/${sq(machine)}`,
  )
  // 255: the link itself, maybe partway through, so what came back so far says nothing. Off or
  // restarting, and the next run catches up; a machine that stays down has its own row.
  if (answer.code === 255) return { state: 'off', reason: `${peer.name} did not answer` }
  // Any other exit is the peer answering that it can't.
  if (answer.code)
    return {
      state: 'failed',
      reason: `${peer.name} did not answer (${answer.out.trim().split('\n').at(-1) || `exit ${answer.code}`})`,
    }
  const [df, du, ...names] = answer.out.trim().split('\n')
  const free = Number(df?.trim().split(/\s+/)[3])
  const used = Number(du?.split(/\s+/)[0])
  if (!Number.isFinite(free) || !Number.isFinite(used))
    return { state: 'failed', reason: `${peer.name} gave a disk reading Aico cannot read` }
  return { freeKiB: free, usedKiB: used, have: new Set(names.map((n) => n.replace(/\.git$/, ''))) }
}

function failureOf(result: RunResult, what: string): string {
  return `${what}: ${tail(result, 2).replace(/\s+/g, ' ')}`
}

/** Whether a step that just failed failed because the peer is gone: its link no longer answers. */
async function linkGone(peer: Peer): Promise<boolean> {
  return (await peer.exec('true')).code === 255
}

/** One run over every project. Pure of Status and of the process: the caller prints and posts. */
export async function mirror(deps: WipDeps): Promise<WipReport> {
  const { cfg, git, machine } = deps
  const found = await deps.peers()
  if (found.off)
    return {
      off: found.off,
      peers: 0,
      mirrored: [],
      unchanged: 0,
      problems: [],
      rows: readState(deps.state).rows,
      verified: new Set(),
      reconcileAll: false,
      cleared: [],
      idle: 0,
    }
  const state = readState(deps.state)
  const report: WipReport = {
    off: null,
    peers: found.peers.length,
    mirrored: [],
    unchanged: 0,
    problems: [],
    rows: [],
    verified: new Set(),
    reconcileAll: false,
    cleared: [],
    idle: 0,
  }
  const disks = new Map<string, Disk>()
  const targets: Peer[] = []
  for (const peer of found.peers) {
    const disk = await look(peer, cfg, machine)
    if ('reason' in disk)
      report.problems.push({
        key: `peer-${peer.name}`,
        what: `Repo copy to ${peer.name}`,
        state: disk.state,
        reason: disk.reason,
      })
    else {
      disks.set(peer.name, disk)
      targets.push(peer)
      // Its row can land after the run that cleared it (posted while Status was restarting, sent
      // later), so a peer that answers always has its row taken off, tracked or not.
      state.rows.push(`peer-${peer.name}`)
    }
  }
  // A peer switched off partway through is off like one that was off at the start, not a failed
  // copy: the rest of this run skips it and the next run catches up.
  const wentOff = (peer: Peer) => {
    targets.splice(targets.indexOf(peer), 1)
    report.problems.push({
      key: `peer-${peer.name}`,
      what: `Repo copy to ${peer.name}`,
      state: 'off',
      reason: `${peer.name} stopped answering during the copy`,
    })
  }
  const finishProject = async (
    project: WipProject,
    entry: RepoState,
    fingerprint: string,
    heads: string,
  ) => {
    const standby = await keepStandby(
      deps,
      project,
      entry,
      fingerprint,
      heads,
      targets,
      report,
      wentOff,
    )
    if (
      targets.length > 0 &&
      targets.length === found.peers.length &&
      targets.every(
        (peer) =>
          entry.pushed[peer.name] === fingerprint && disks.get(peer.name)?.have.has(project.id),
      )
    ) {
      report.verified.add(project.id)
      if (standby) report.verified.add(`${project.id}-standby`)
    }
  }
  const projects = deps.projects()
  let inspectedAll = true
  for (const project of projects) {
    if (deps.only && !deps.only.includes(project.id)) continue
    const problems: string[] = []
    let failed = false
    const note = (state: 'warn' | 'failed', reason: string) => {
      problems.push(reason)
      failed ||= state === 'failed'
    }
    if (skipReason(cfg, project)) continue
    if (!PROJECT.test(project.id)) {
      report.problems.push({
        key: 'bad-id',
        what: 'Repo copy',
        state: 'warn',
        reason: `${project.id}: not a usable project name`,
      })
      continue
    }
    const failCopy = (reason: string) => {
      inspectedAll = false
      report.problems.push({
        key: project.id,
        what: `Repo copy: ${project.id}`,
        project: project.id,
        state: 'failed',
        reason: `${project.id}: ${reason}`,
      })
    }
    const inside = git('git', ['-C', project.root, 'rev-parse', '--git-dir'], { env: quietEnv() })
    if (inside.code) {
      if (inside.code !== 128 || state.repos[project.id] || !plainDirectory(project.root))
        failCopy('could not read the local Git repository')
      continue
    }
    const dirty = dirtyState(git, project.root)
    if ('error' in dirty) {
      failCopy(dirty.error)
      continue
    }
    if (!cfg.pinned.includes(project.id) && !dirty.paths) {
      const last = git(
        'git',
        [
          '-C',
          project.root,
          'for-each-ref',
          '--sort=-committerdate',
          '--count=1',
          '--format=%(committerdate:unix)',
          'refs/heads',
        ],
        { env: quietEnv() },
      )
      const newest = Number(last.out.trim())
      if (last.code || last.err.trim() || (last.out && !/^\d+\n$/.test(last.out))) {
        failCopy('could not read the latest branch commit')
        continue
      }
      if (!newest || deps.now().getTime() / 1000 - newest > cfg.activeDays * 86400) {
        report.idle++
        continue
      }
    }
    const sizes = git('git', ['-C', project.root, 'count-objects', '-v'], { env: quietEnv() })
    const kib = Object.fromEntries(
      sizes.out.split('\n').map((line) => line.split(': ') as [string, string]),
    ) as Record<string, string>
    const repoKiB =
      Number(kib.size ?? 0) + Number(kib['size-pack'] ?? 0) + Number(kib['size-garbage'] ?? 0)
    if (repoKiB > cfg.maxRepoMb * MB) {
      report.problems.push({
        key: project.id,
        what: `Repo copy: ${project.id}`,
        project: project.id,
        state: 'warn',
        reason: `${project.id}: not copied, git data is ${mb(repoKiB)} (limit ${cfg.maxRepoMb} MB)`,
      })
      continue
    }
    const entry = state.repos[project.id] ?? { pushed: {} }
    state.repos[project.id] = entry
    const headRead = git('git', ['-C', project.root, 'rev-parse', '-q', '--verify', 'HEAD'], {
      env: quietEnv(),
    })
    const head = headRead.code ? null : headRead.out.trim()
    const heads = git(
      'git',
      ['-C', project.root, 'for-each-ref', '--format=%(objectname) %(refname)', 'refs/heads'],
      { env: quietEnv() },
    )
    // Git can report a broken ref on stderr and still exit successfully with a partial list.
    const lines = heads.out.split('\n')
    if (
      heads.code ||
      heads.err.trim() ||
      lines.pop() !== '' ||
      lines.some((line) => !/^[0-9a-f]+ refs\/heads\/\S+$/.test(line))
    ) {
      failCopy('could not read all local branches')
      continue
    }
    const fingerprint = createHash('sha1')
      .update(`${head}\n${heads.out}\n${dirty.fingerprint}`)
      .digest('hex')
    // A peer may have lost its copy since our last receipt. Invalidate that receipt
    // before attempting to repopulate the mirror, even if the next push fails.
    for (const peer of targets) {
      if (disks.get(peer.name)?.have.has(project.id)) continue
      delete entry.pushed[peer.name]
      delete entry.standby?.[peer.name]
    }
    const todo = targets.filter((peer) => entry.pushed[peer.name] !== fingerprint)
    if (!todo.length) {
      if (found.peers.length === targets.length) {
        if (entry.problem) report.problems.push(entry.problem)
        report.unchanged++
      }
      await finishProject(project, entry, fingerprint, heads.out)
      continue
    }
    const branchRead = git('git', ['-C', project.root, 'symbolic-ref', '-q', '--short', 'HEAD'], {
      env: quietEnv(),
    })
    const branch = branchRead.code ? 'detached' : branchRead.out.trim()
    let wip: { sha: string } | null = null
    let skippedWip: string | null = null
    if (dirty.paths) {
      if (dirty.kib > cfg.maxDirtyMb * MB)
        skippedWip = `uncommitted work is ${mb(dirty.kib)} (limit ${cfg.maxDirtyMb} MB), only branches copied`
      else {
        const made = wipCommit(
          git,
          project.root,
          head,
          `aico wip ${machine} ${branch} ${deps.now().toISOString()}`,
          cfg,
        )
        if (made && 'error' in made) note('failed', made.error)
        else wip = made
      }
    }
    if (skippedWip) note('warn', skippedWip)
    const prefix = `refs/aico/wip/${machine}`
    const wanted = new Map<string, string>()
    for (const line of lines) {
      const [sha, ref] = line.split(' ') as [string, string]
      wanted.set(`${prefix}/heads/${ref.slice('refs/heads/'.length)}`, sha)
    }
    if (wip) wanted.set(`${prefix}/stash/${branch}`, wip.sha)
    if (!failed) {
      for (const peer of todo) {
        const disk = disks.get(peer.name) as Disk
        const rel = `${cfg.mirrorDir}/${machine}/${project.id}.git`
        const fresh = !disk.have.has(project.id)
        if (disk.freeKiB - repoKiB < cfg.minFreeMb * MB) {
          note(
            'warn',
            `not copied to ${peer.name}, it has ${mb(disk.freeKiB)} free (keeps ${cfg.minFreeMb} MB)`,
          )
          continue
        }
        if (fresh && disk.usedKiB + repoKiB > cfg.maxMirrorMb * MB) {
          note('warn', `not copied to ${peer.name}, copies there would pass ${cfg.maxMirrorMb} MB`)
          continue
        }
        const init = await peer.exec(
          `git init --bare -q ${sq(rel)} && git -C ${sq(rel)} config gc.pruneExpire 1.day.ago`,
        )
        if (init.code) {
          if (init.code === 255) {
            wentOff(peer)
            continue
          }
          note(
            'failed',
            `${peer.name}: could not prepare the mirror (${init.out.trim().split('\n').at(-1)})`,
          )
          continue
        }
        const { url, env } = peer.remote(rel)
        const gitEnv = quietEnv(env)
        const listed = git('git', ['-C', project.root, 'ls-remote', url, `${prefix}/*`], {
          env: gitEnv,
        })
        if (listed.code) {
          if (await linkGone(peer)) {
            wentOff(peer)
            continue
          }
          note('failed', failureOf(listed, `${peer.name}: could not read the mirror`))
          continue
        }
        const there = listed.out
          .trim()
          .split('\n')
          .filter(Boolean)
          .map((line) => line.split('\t')[1] as string)
        const removed = there.filter((ref) => !wanted.has(ref))
        // A missing line alone cannot authorize pruning a branch. Only exit 2 from
        // show-ref --exists confirms absence, including when the branch list was truncated.
        if (
          removed.some(
            (ref) =>
              ref.startsWith(`${prefix}/heads/`) &&
              git(
                'git',
                [
                  '-C',
                  project.root,
                  'show-ref',
                  '--exists',
                  `refs/${ref.slice(prefix.length + 1)}`,
                ],
                { env: quietEnv() },
              ).code !== 2,
          )
        ) {
          note('failed', 'could not confirm which local branches were removed')
          continue
        }
        const specs = [
          ...[...wanted].map(([ref, sha]) => `+${sha}:${ref}`),
          ...removed.map((ref) => `:${ref}`),
        ]
        const pushed = git(
          'git',
          ['-C', project.root, 'push', '--no-verify', '-q', url, ...specs],
          { env: gitEnv },
        )
        if (pushed.code) {
          if (await linkGone(peer)) {
            wentOff(peer)
            continue
          }
          note('failed', failureOf(pushed, `${peer.name}: push failed`))
          continue
        }
        entry.pushed[peer.name] = fingerprint
        if (fresh) {
          disk.usedKiB += repoKiB
          disk.have.add(project.id)
        }
      }
      if (todo.some((peer) => entry.pushed[peer.name] === fingerprint))
        report.mirrored.push(project.id)
    }
    if (problems.length) {
      const worst: Problem = {
        key: project.id,
        what: `Repo copy: ${project.id}`,
        project: project.id,
        state: failed ? 'failed' : 'warn',
        reason: `${project.id}: ${problems.join('; ')}`,
      }
      report.problems.push(worst)
      // A skip that retrying cannot fix is carried until the repo changes again.
      if (!failed) entry.problem = worst
      else delete entry.problem
    } else delete entry.problem
    await finishProject(project, entry, fingerprint, heads.out)
  }
  const posted = state.rows
  if (!deps.only) {
    const kept = new Set(projects.map((p) => p.id))
    for (const id of Object.keys(state.repos)) if (!kept.has(id)) delete state.repos[id]
  }
  const complete = inspectedAll && targets.length > 0 && targets.length === found.peers.length
  report.reconcileAll = !deps.only && complete
  const current = new Set(report.problems.map((p) => p.key))
  const peerKeys = new Set(found.peers.map((peer) => `peer-${peer.name}`))
  // An unreadable repo or unavailable peer cannot confirm recovery. Retain the previous row without
  // reporting an old failure as a new one, even on a targeted post-commit run.
  for (const key of posted) {
    if (peerKeys.has(key)) continue
    const unrelated = deps.only && !deps.only.some((id) => key === id || key === `${id}-standby`)
    if (unrelated || (!complete && !report.verified.has(key))) current.add(key)
  }
  report.rows = [...current]
  report.cleared = [...new Set(posted)].filter((key) => !current.has(key))
  // A row leaves the state only once it is off Status (settleRows); a run that dies first retries it.
  state.rows = [...new Set([...posted, ...report.rows])]
  writeState(deps.state, state)
  return report
}

export function summary(report: WipReport, machine: string, peers: number): string {
  if (report.off) return report.off
  const failed = report.problems.filter((p) => p.state === 'failed')
  const warned = report.problems.filter((p) => p.state !== 'failed')
  const parts = [
    `${report.mirrored.length} ${report.mirrored.length === 1 ? 'repo' : 'repos'} copied to ${peers} ${peers === 1 ? 'machine' : 'machines'}, ${report.unchanged} unchanged${report.idle ? `, ${report.idle} not active` : ''}`,
  ]
  if (failed.length) parts.push(`Failed: ${failed.map((p) => p.reason).join('; ')}`)
  if (warned.length) parts.push(`Skipped: ${warned.map((p) => p.reason).join('; ')}`)
  return `${machine}: ${parts.join('. ')}.`
}

function problemRow(problem: Problem, machine: string, at: Date): StatusRow {
  // The row names its project already: its meaning drops the "project: " the summary line needs.
  const own = problem.project ? `${problem.project}: ` : null
  const reason =
    own && problem.reason.startsWith(own) ? problem.reason.slice(own.length) : problem.reason
  return {
    id: `${machine}/wip-mirror/${problem.key}`,
    what: problem.what,
    kind: 'repo',
    machine,
    ...(problem.project ? { project: problem.project } : {}),
    state: problem.state,
    meaning: reason.length > 700 ? `${reason.slice(0, 699)}…` : reason,
    last_run: at.toISOString(),
    actions: [{ kind: 'run', ref: `aico jobs run wip-mirror-${machine}` }],
  }
}

// ---- the real fleet-backed peers ------------------------------------------------------------

/** `GIT_SSH_COMMAND` for git over the fleet link: git runs it as `<this> HOST 'git-receive-pack PATH'`. */
/**
 * A working checkout on each peer, for a session there to start in while this machine is down:
 * only from the machines in `standby.from`, only once the peer's mirror has this repo's heads.
 */
async function keepStandby(
  deps: WipDeps,
  project: WipProject,
  entry: RepoState,
  fingerprint: string,
  heads: string,
  peers: Peer[],
  report: WipReport,
  wentOff: (peer: Peer) => void,
): Promise<boolean> {
  const { cfg, git, machine } = deps
  if (!cfg.standby.from.includes(machine)) return false
  const branchRead = git('git', ['-C', project.root, 'symbolic-ref', '-q', '--short', 'HEAD'], {
    env: quietEnv(),
  })
  if (branchRead.code) return false
  const branch = branchRead.out.trim()
  const print = createHash('sha1').update(`${branch}\n${heads}`).digest('hex')
  const root = deps.standbyRoot ? deps.standbyRoot(project.root) : project.root
  const rel = `${cfg.mirrorDir}/${machine}/${project.id}.git`
  const problems: string[] = []
  let failed = false
  let ran = false
  for (const peer of [...peers]) {
    if (entry.pushed[peer.name] !== fingerprint || entry.standby?.[peer.name] === print) continue
    const done = await peer.exec(standbyScript(cfg, project, root, rel, machine, branch))
    // Went off between the copy and this: nothing is wrong and the next run asks again.
    if (done.code === 255) {
      wentOff(peer)
      continue
    }
    ran = true
    const last = done.out.trim().split('\n').at(-1) ?? ''
    if (done.code || !last.startsWith('standby: ')) {
      failed = true
      problems.push(`${peer.name}: could not update the checkout (${last || 'no answer'})`)
      continue
    }
    const said = last.slice('standby: '.length)
    // Asked again next run, so the warning clears once the checkout is sorted, without a new commit here.
    if (said.startsWith('left ')) {
      problems.push(`${root} on ${peer.name} ${said}`)
      continue
    }
    entry.standby = { ...entry.standby, [peer.name]: print }
  }
  if (ran) {
    if (problems.length)
      entry.standbyProblem = {
        key: `${project.id}-standby`,
        what: `Standby checkout: ${project.id}`,
        project: project.id,
        state: failed ? 'failed' : 'warn',
        reason: `${project.id}: ${problems.join('; ')}`,
      }
    else delete entry.standbyProblem
  }
  if (ran && entry.standbyProblem) report.problems.push(entry.standbyProblem)
  return peers.length > 0 && peers.every((peer) => entry.standby?.[peer.name] === print)
}

/**
 * The peer side of a standby checkout: BRANCH at ROOT, listed in the peer's projects. It only
 * moves forward to this machine's heads (an amended one too); a checkout with its own changes or commits, a remote of
 * the same name pointing elsewhere, or a folder that is not a Git checkout is left as it is.
 * The last line says what happened.
 */
function standbyScript(
  cfg: WipConfig,
  project: WipProject,
  root: string,
  rel: string,
  machine: string,
  branch: string,
): string {
  const remote = `wip-${machine}`
  const aico = `"$HOME"/${sq(cfg.standby.aico)}`
  const name = project.name ? ` --name ${sq(project.name)}` : ''
  return `mirror="$PWD"/${sq(rel)}; root=${sq(root)}; remote=${sq(remote)}; branch=${sq(branch)}
track="refs/remotes/$remote/$branch"; spec=${sq(`+refs/aico/wip/${machine}/heads/*:refs/remotes/${remote}/*`)}
say() { echo "standby: $*"; }
if [ ! -e "$root" ]; then
  git clone -q --no-checkout -o "$remote" "$mirror" "$root" 2>/dev/null || { say "could not create $root"; exit 1; }
  git -C "$root" config "remote.$remote.fetch" "$spec"
  git -C "$root" fetch -q "$remote" && git -C "$root" checkout -q -b "$branch" "$track" || { say "could not check out $branch"; exit 1; }
  state=created
elif ! git -C "$root" rev-parse --git-dir >/dev/null 2>&1; then
  say "left as it is: the folder is not a Git checkout"; exit 0
else
  url=$(git -C "$root" remote get-url "$remote" 2>/dev/null)
  if [ -z "$url" ]; then
    git -C "$root" remote add "$remote" "$mirror" && git -C "$root" config "remote.$remote.fetch" "$spec"
  elif [ "$url" != "$mirror" ]; then
    say "left as it is: its remote $remote points elsewhere"; exit 0
  fi
  git -C "$root" fetch -q "$remote" || { say "could not fetch"; exit 1; }
  if [ -n "$(git -C "$root" status --porcelain --untracked-files=no)" ]; then say "left as it is: it has its own changes"; exit 0; fi
  if git -C "$root" rev-parse -q --verify "refs/heads/$branch" >/dev/null && ! git -C "$root" merge-base --is-ancestor "refs/heads/$branch" "$track"; then
    # A head this copy once had from ${machine}, since amended there, is not the standby's own work.
    head=$(git -C "$root" rev-parse "refs/heads/$branch")
    if ! git -C "$root" log -g --format=%H "$track" | grep -qx "$head"; then
      say "left as it is: its $branch has commits that ${machine}'s does not"; exit 0
    fi
  fi
  now=$(git -C "$root" symbolic-ref -q --short HEAD)
  if [ "$now" != "$branch" ] && [ -z "$(git -C "$root" branch -r --contains HEAD --list "$remote/*")" ]; then
    say "left as it is: it is on \${now:-a detached HEAD} with commits of its own"; exit 0
  fi
  git -C "$root" checkout -q -B "$branch" "$track" 2>/dev/null || { say "left as it is: files there are in the way"; exit 0; }
  state=current
fi
${aico} projects show ${sq(project.id)} >/dev/null 2>&1 || ${aico} projects register ${sq(project.id)} --root "$root"${name} >/dev/null 2>&1 || { say "$state, but could not list it in projects"; exit 1; }
say "$state"`
}

function linkShellCommand(socket: string): string {
  return `${sq(process.execPath)} ${sq(process.argv[1] as string)} wip link-shell ${sq(socket)}`
}

export function fleetPeers(
  deps: Pick<WipDeps, 'localBootId'>,
  env = process.env,
): WipDeps['peers'] {
  return async () => {
    const settings = readSettings(env, '')
    if (!settings) return { peers: [], off: 'Off: this machine is not part of a fleet.' }
    const found = fullPeers(settings, readPins(settings.allowlist))
    if (found.role !== 'full')
      return {
        peers: [],
        off: 'Off: only a full Aico machine keeps repo copies; this one is a worker.',
      }
    const mine = deps.localBootId()
    const peers: Peer[] = []
    const together = [...found.sameComputer]
    for (const peer of found.peers) {
      const exec = async (script: string) => {
        const answer = await requestExec(
          peer.exec,
          ['sh', '-c', `cd "$HOME" && ${script}`],
          Buffer.alloc(0),
        )
        return { code: answer.code, out: `${answer.stdout}${answer.output}` }
      }
      const theirs = await exec(`cat ${bootIdPath}`)
      if (mine && theirs.code === 0 && theirs.out.trim() === mine) {
        together.push(peer.name)
        continue
      }
      peers.push({
        name: peer.name,
        exec,
        remote: (rel) => ({
          url: `${peer.name}:${rel}`,
          env: {
            GIT_SSH_COMMAND: linkShellCommand(peer.exec),
            GIT_CONFIG_COUNT: '1',
            GIT_CONFIG_KEY_0: 'ssh.variant',
            GIT_CONFIG_VALUE_0: 'simple',
          },
        }),
      })
    }
    if (!peers.length)
      return {
        peers,
        off: together.length
          ? `Off: the other full Aico (${together.join(', ')}) runs on this computer, so a copy here would not survive it failing.`
          : 'Off: no other full Aico in the fleet yet. Repo copies start by themselves once there is one on other hardware.',
      }
    return { peers, off: null }
  }
}

function registryProjects(cfg: WipConfig, git: Runner): () => WipProject[] {
  return () => {
    const [file, ...args] = cfg.projectsCommand
    const listed = git(file as string, args)
    if (listed.code) throw new Refusal(`could not list projects: ${tail(listed, 3)}`)
    return (JSON.parse(listed.out) as { id: string; name?: string; root_path: string }[]).map(
      (p) => ({ id: p.id, root: p.root_path, name: p.name }),
    )
  }
}

function realDeps(env = process.env): WipDeps {
  const cfg = wipConfig
  const localBootId = () => {
    try {
      return readFileSync(bootIdPath, 'utf8').trim()
    } catch {
      return null
    }
  }
  return {
    cfg,
    git: shell,
    machine: machineId(),
    peers: fleetPeers({ localBootId }, env),
    projects: registryProjects(cfg, shell),
    localBootId,
    state: expandHome(cfg.state),
    now: () => new Date(),
  }
}

async function postRows(url: string, rows: StatusRow[], env: NodeJS.ProcessEnv): Promise<void> {
  if (!rows.length) return
  const waiting = await postOrKeep(statusRowsUrl(url), rows, {
    dir: outboxDir(aicoDataDir(env)),
    timeoutMs: STATUS_TIMEOUT_MS,
  })
  if (waiting !== null) console.error(`Repo copy Status will go out later: ${waiting}`)
}

/** An old outbox entry may arrive after its failure was cleared locally. */
async function findRecoveredRows(
  url: string,
  machine: string,
  verified: ReadonlySet<string> | undefined,
): Promise<string[]> {
  if (verified?.size === 0) return []
  try {
    const query = new URLSearchParams({ kind: 'repo', machine })
    const answer = await fetch(new URL(`/api/status?${query}`, url), {
      signal: AbortSignal.timeout(STATUS_TIMEOUT_MS),
    })
    if (!answer.ok) return []
    const { rows } = (await answer.json()) as { rows: { id: string }[] }
    const prefix = `${machine}/wip-mirror/`
    return rows
      .filter(({ id }) => id.startsWith(prefix))
      .map(({ id }) => id.slice(prefix.length))
      .filter((key) => !verified || verified.has(key))
  } catch (error) {
    console.error(`Could not check for old repo copy Status rows: ${(error as Error).message}`)
    return []
  }
}

/** Take cleared rows off Status; one that couldn't be taken off stays in the state for the next run. */
export async function settleRows(
  path: string,
  current: string[],
  remove: (key: string) => Promise<boolean>,
  recovered: string[] = [],
): Promise<void> {
  const state = readState(path)
  const kept = [...current]
  for (const key of new Set([...state.rows, ...recovered])) {
    if (kept.includes(key)) continue
    if (!(await remove(key).catch(() => false))) kept.push(key)
  }
  writeState(path, { ...state, rows: kept })
}

export async function runMirror(deps: WipDeps, env = process.env): Promise<WipReport> {
  // The scheduled and post-commit runs share the refs, the progress file and the Status rows.
  return withFileLock(deps.state, async () => {
    const report = await mirror(deps)
    const url = env.AICO_WEB_URL || wipConfig.webUrl
    const rows = report.problems.map((p) => problemRow(p, deps.machine, deps.now()))
    // Posting even one new problem also sends other pending rows. Retire old failures first.
    discardQueuedRows(
      outboxDir(aicoDataDir(env)),
      report.cleared.map((key) => `${deps.machine}/wip-mirror/${key}`),
    )
    await postRows(url, rows, env)
    const recovered = await findRecoveredRows(
      url,
      deps.machine,
      report.reconcileAll ? undefined : report.verified,
    )
    await settleRows(
      deps.state,
      report.rows,
      async (key) => {
        const id = `${deps.machine}/wip-mirror/${key}`
        const response = await deleteStatusRow(url, id, { timeoutMs: STATUS_TIMEOUT_MS })
        return response.ok || response.status === 404
      },
      recovered,
    )
    return report
  })
}

const USAGE = `Usage:
  aico wip run [PROJECT...]         copy changed active repos (branches and uncommitted work) to the other full machines
  aico wip restore PROJECT [--of MACHINE] [--from MACHINE] --to DIR
      fetch a repo's latest copy into a new folder DIR; --of names the machine whose work it was
      (default this one; another machine's copy is read from this machine's own mirror), --from
      the machine to read it from
  runs by itself as the wip-mirror job; limits and exclusions are packages/ops/data/wip-mirror.json`

export async function wip(argv: string[], env = process.env): Promise<number> {
  const [verb, ...rest] = argv
  if (!verb || verb === '--help' || verb === '-h' || verb === 'help') {
    console.log(USAGE)
    return 0
  }
  if (verb === 'link-shell') return linkShell(rest)
  if (verb === 'restore') return restoreWip(rest, realDeps(env))
  if (verb !== 'run') throw new Refusal(`aico wip: unknown command ${verb}\n${USAGE}`, 2)
  const flag = rest.find((arg) => arg.startsWith('-'))
  if (flag) throw new Refusal(`aico wip run: unknown option ${flag}\n${USAGE}`, 2)
  const deps = realDeps(env)
  const only = rest
  if (only.length) deps.only = only
  const report = await runMirror(deps, env)
  const line = summary(report, deps.machine, report.peers)
  console.log(line)
  return report.problems.some((p) => p.state === 'failed') ? 1 : 0
}

/** git's ssh stand-in: `link-shell SOCKET HOST COMMAND` runs COMMAND on the peer over the fleet link. */
async function linkShell(args: string[]): Promise<number> {
  const [socket, , command] = args
  if (!socket || !command) throw new Refusal('usage: aico wip link-shell SOCKET HOST COMMAND', 2)
  return runExec(socket, ['sh', '-c', `cd "$HOME" && ${command}`])
}

export async function restoreWip(args: string[], deps: WipDeps): Promise<number> {
  const flag = (name: string) => {
    const at = args.indexOf(name)
    return at >= 0 ? args[at + 1] : undefined
  }
  const project = args[0]
  const to = flag('--to')
  if (!project || project.startsWith('-') || !to) throw new Refusal(USAGE, 2)
  if (!PROJECT.test(project)) throw new Refusal(`${project} is not a project name`, 2)
  const of = flag('--of') ?? deps.machine
  const from = flag('--from')
  const dest = resolve(to)
  try {
    lstatSync(dest)
    throw new Refusal(`${dest} already exists; choose a new folder so nothing is overwritten`, 2)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  const rel = `${deps.cfg.mirrorDir}/${of}/${project}.git`
  // Where the copies are: this machine's own mirror holds other machines' work; for its own work, the peers do.
  const sources: { name: string; url: string; env: NodeJS.ProcessEnv }[] =
    of !== deps.machine && !from
      ? [{ name: deps.machine, url: join(expandHome('~'), rel), env: {} }]
      : (await deps.peers()).peers
          .filter((peer) => !from || peer.name === from)
          .map((peer) => ({ name: peer.name, ...peer.remote(rel) }))
  if (!sources.length) throw new Refusal('no machine to read the copy from (see --from)', 1)
  mkdirSync(dest, { recursive: true })
  deps.git('git', ['-C', dest, 'init', '-q'])
  for (const source of sources) {
    const fetched = deps.git(
      'git',
      ['-C', dest, 'fetch', '-q', source.url, `+refs/aico/wip/${of}/*:refs/wip/${source.name}/*`],
      { env: quietEnv(source.env) },
    )
    if (fetched.code) console.error(`${source.name}: ${tail(fetched, 2)}`)
  }
  const refs = deps.git('git', [
    '-C',
    dest,
    'for-each-ref',
    '--sort=-committerdate',
    '--format=%(refname) %(committerdate:unix) %(committerdate:iso8601)',
    'refs/wip/',
  ])
  const lines = refs.out.trim().split('\n').filter(Boolean)
  if (!lines.length) {
    rmSync(dest, { recursive: true, force: true })
    throw new Refusal(
      `no copy of ${project} by ${of} found on ${sources.map((s) => s.name).join(', ')}`,
      1,
    )
  }
  const best = lines
    .map((line) => line.split(' ')[0] as string)
    .find((ref) => ref.includes('/stash/'))
  console.log(`Copies of ${project} by ${of}, newest first (refs in ${dest}):`)
  for (const line of lines)
    console.log(`  ${line.split(' ')[0]}  ${line.split(' ').slice(2).join(' ')}`)
  if (best) {
    deps.git('git', ['-C', dest, 'checkout', '-q', '-b', 'wip-restored', best])
    console.log(
      `\nChecked out the newest uncommitted-work copy as branch wip-restored in ${dest}: the files as they were, committed on top of the branch's last commit. git -C ${dest} diff HEAD~1 shows only the uncommitted part.`,
    )
  } else
    console.log(
      `\nNo uncommitted work was saved (it was all committed). Check out a branch: git -C ${dest} checkout refs/wip/<machine>/heads/<branch>`,
    )
  return 0
}
