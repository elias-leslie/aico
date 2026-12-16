// Universal, filterable "Recent Changes" feed + inline diffs + async review
// markers (Milestone 5 / P5b).
//
// Aggregates live uncommitted WIP across all checkouts/worktrees and recent
// Git commits across every registered project, joins active test-server preview
// URLs, active Tether sessions (`session_id` for 1-tap Open session), lazy-cached
// read-only GitHub PR badges (with Actions-jobs fallback on check-runs 403), and
// synced review markers (both web.db and Option 2 `aico-collab-state`), and serves
// capped diffs for desktop/mobile review without needing to wade through GitHub.

import { execFile } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import type { Registry } from '@aico/tasks'
import type { SessionDescriptor, TetherClient } from '@aico/tether-client'
import type { CollabStateSync } from './collab-state-sync'
import {
  type ChangeReviewRow,
  type ChangeReviewStatus,
  changeReviewVersion,
  type PreviewRow,
  type WebStore,
} from './db'
import {
  objectBody,
  optionalString,
  type RequestContext,
  type Router,
  requiredString,
} from './http'
import { stripTrailers } from './projects'
import { HttpError } from './tether'
import {
  canAccessHost,
  canAccessProject,
  canReviewChanges,
  canViewChanges,
  canViewSession,
  type RequestUser,
} from './users'

const execFileAsync = promisify(execFile)

export type GitRunner = (
  root: string,
  args: string[],
  options?: { timeoutMs?: number },
) => Promise<string>

export type GhRunner = (
  args: string[],
  options?: { env?: NodeJS.ProcessEnv; timeoutMs?: number },
) => Promise<string>

const defaultGit: GitRunner = async (root, args, options) =>
  (
    await execFileAsync('git', ['-C', root, ...args], {
      timeout: options?.timeoutMs ?? 10_000,
      maxBuffer: 8 << 20,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    })
  ).stdout

const defaultGh: GhRunner = async (args, options) =>
  (
    await execFileAsync('gh', args, {
      timeout: options?.timeoutMs ?? 4_000,
      maxBuffer: 2 << 20,
      env: options?.env ?? process.env,
    })
  ).stdout

const SHA = /^[0-9a-f]{7,40}$/
const CHANGE_KEY = /^[a-z0-9._:/-]{3,180}$/i
const PROJECT_ID = /^[a-z0-9][a-z0-9._-]{0,79}$/
const MAX_DIFF_BYTES = 128 * 1024
const DEFAULT_LIMIT = 60
const MAX_LIMIT = 200
const PEER_TIMEOUT_MS = 3_000
const FETCH_TIMEOUT_MS = 15_000
const DEFAULT_PR_CACHE_TTL_MS = 60_000

export interface ChangesPeer {
  host: string
  url: string
}

export type ChangePrChecksState = 'pass' | 'fail' | 'pending' | 'unknown'

interface ChangePrInfo {
  number: number
  url: string
  state: 'open' | 'merged' | 'closed'
  checks: ChangePrChecksState
}

interface ChangeItem {
  change_key: string
  kind: 'wip' | 'commit'
  project_id: string
  project_name: string
  mergeMode?: 'changes' | 'pr'
  host: string
  branch: string | null
  worktree_path: string | null
  sha: string | null
  subject: string
  author_name: string
  author_email: string | null
  at: string
  files_changed: number
  insertions: number
  deletions: number
  files: string[]
  preview_url: string | null
  session_id: string | null
  session_name?: string | null
  pr: ChangePrInfo | null
  review: ChangeReviewRow | null
}

export interface ChangesDeps {
  registry: Pick<Registry, 'list' | 'get'>
  store: WebStore
  host: string
  tether?: Pick<TetherClient, 'listSessions'>
  collabStateSync?: Pick<CollabStateSync, 'readReviews' | 'writeReview' | 'syncNow'>
  peers?: readonly ChangesPeer[]
  peersEnv?: string
  fetchFn?: typeof fetch
  git?: GitRunner
  gh?: GhRunner
  /** Optional raw human-activity callback for billing-enabled change reviews (P6). */
  onActivity?(event: {
    projectId: string
    userEmail: string | null
    kind: 'change_review'
    ref?: string
  }): void
  /** Optional path to `~/.config/aico/accounts.json` for per-project `GH_CONFIG_DIR` lookup. */
  accountsPath?: string
  /** Optional TTL in ms for read-only GitHub PR badge cache (default 60s). */
  prCacheTtlMs?: number
  now?: () => number
}

function normalizePeerEntry(hostRaw: unknown, urlRaw: unknown): ChangesPeer | null {
  if (typeof hostRaw !== 'string' || typeof urlRaw !== 'string') return null
  const host = hostRaw.trim()
  const url = urlRaw.trim().replace(/\/+$/, '')
  if (!host || !url) return null
  try {
    const parsed = new URL(url)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
  } catch {
    return null
  }
  return { host, url }
}

/**
 * Parse `AICO_CHANGES_PEERS` from either a JSON array
 * (`[{"host":"collab-kasadis-gem","url":"http://10.20.0.111:3002"}]`)
 * or comma-separated `host=url` pairs.
 */
export function parseChangesPeers(raw: string | undefined): ChangesPeer[] {
  const trimmed = raw?.trim()
  if (!trimmed) return []
  const out: ChangesPeer[] = []
  const seen = new Set<string>()
  const push = (entry: ChangesPeer | null) => {
    if (!entry) return
    const key = entry.host.toLowerCase()
    if (seen.has(key)) return
    seen.add(key)
    out.push(entry)
  }

  if (trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed) as unknown
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          if (item && typeof item === 'object') {
            const rec = item as Record<string, unknown>
            push(normalizePeerEntry(rec.host, rec.url))
          }
        }
      }
    } catch {
      return []
    }
    return out
  }

  for (const part of trimmed.split(',')) {
    const eq = part.indexOf('=')
    if (eq <= 0) continue
    push(normalizePeerEntry(part.slice(0, eq), part.slice(eq + 1)))
  }
  return out
}

function normalizePeers(peers: readonly ChangesPeer[], localHost: string): ChangesPeer[] {
  const localLower = localHost.trim().toLowerCase()
  const seen = new Set<string>()
  const out: ChangesPeer[] = []
  for (const raw of peers) {
    const entry = normalizePeerEntry(raw.host, raw.url)
    if (!entry) continue
    const key = entry.host.toLowerCase()
    if (key === localLower || seen.has(key)) continue
    seen.add(key)
    out.push(entry)
  }
  return out
}

function freshestReview(
  a: ChangeReviewRow | null,
  b: ChangeReviewRow | null,
): ChangeReviewRow | null {
  if (!a) return b
  if (!b) return a
  const ta = Date.parse(a.updated_at || '') || 0
  const tb = Date.parse(b.updated_at || '') || 0
  return tb > ta ? b : a
}

function mergeReviewsMap(
  local: ReadonlyMap<string, ChangeReviewRow>,
  synced: ReadonlyMap<string, ChangeReviewRow> | null,
): Map<string, ChangeReviewRow> {
  const merged = new Map<string, ChangeReviewRow>(local)
  if (!synced) return merged
  for (const [key, row] of synced) {
    const best = freshestReview(merged.get(key) ?? null, row)
    if (best) merged.set(key, best)
  }
  return merged
}

function mergeDuplicateChange(existing: ChangeItem, incoming: ChangeItem): ChangeItem {
  const existingIsWip = existing.kind === 'wip'
  const incomingIsWip = incoming.kind === 'wip'
  const [primary, secondary] =
    incomingIsWip && !existingIsWip
      ? [incoming, existing]
      : !incomingIsWip && existingIsWip
        ? [existing, incoming]
        : Date.parse(incoming.at) > Date.parse(existing.at)
          ? [incoming, existing]
          : [existing, incoming]
  return {
    ...primary,
    branch: primary.branch ?? secondary.branch,
    files: primary.files.length > 0 ? primary.files : secondary.files,
    preview_url: primary.preview_url ?? secondary.preview_url,
    session_id: primary.session_id ?? secondary.session_id,
    session_name: primary.session_name ?? secondary.session_name,
    pr: primary.pr ?? secondary.pr,
    review: freshestReview(primary.review, secondary.review),
  }
}

interface PeerChangesPayload {
  items?: unknown
  filters?: {
    projects?: unknown
    authors?: unknown
    hosts?: unknown
  }
}

async function fetchWithTimeout(
  fetchFn: typeof fetch,
  url: string,
  timeoutMs: number,
): Promise<Response> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    return await fetchFn(url, {
      signal: controller.signal,
      headers: { Accept: 'application/json' },
    })
  } finally {
    clearTimeout(timer)
  }
}

function isChangeItem(raw: unknown): raw is ChangeItem {
  if (!raw || typeof raw !== 'object') return false
  const item = raw as Record<string, unknown>
  return (
    typeof item.change_key === 'string' &&
    (item.kind === 'wip' || item.kind === 'commit') &&
    typeof item.project_id === 'string' &&
    typeof item.project_name === 'string' &&
    typeof item.subject === 'string' &&
    typeof item.at === 'string'
  )
}

function formatGitError(error: unknown): string {
  const err = error as { stderr?: string | Buffer; message?: string }
  const stderr =
    typeof err?.stderr === 'string'
      ? err.stderr.trim()
      : Buffer.isBuffer(err?.stderr)
        ? err.stderr.toString('utf8').trim()
        : ''
  const raw = stderr || err?.message || 'git fetch failed'
  const firstLine =
    raw
      .split('\n')
      .map((l) => l.trim())
      .find(Boolean) ?? raw
  return firstLine.slice(0, 240)
}

interface WorktreeInfo {
  path: string
  branch: string | null
}

/** Parse `git worktree list --porcelain` into checkout paths and branch names. */
export function parseWorktrees(stdout: string, fallbackRoot: string): WorktreeInfo[] {
  const out: WorktreeInfo[] = []
  let currentPath: string | null = null
  let currentBranch: string | null = null
  const flush = () => {
    if (currentPath) out.push({ path: currentPath, branch: currentBranch })
    currentPath = null
    currentBranch = null
  }
  for (const raw of stdout.split('\n')) {
    const line = raw.trim()
    if (!line) {
      flush()
      continue
    }
    if (line.startsWith('worktree ')) {
      flush()
      currentPath = line.slice('worktree '.length).trim()
    } else if (line.startsWith('branch refs/heads/')) {
      currentBranch = line.slice('branch refs/heads/'.length).trim()
    } else if (line === 'detached') {
      currentBranch = 'HEAD'
    }
  }
  flush()
  return out.length ? out : [{ path: fallbackRoot, branch: null }]
}

/** Parse `git diff --numstat` into total insertions/deletions/files. */
export function parseNumstat(stdout: string): {
  files: string[]
  insertions: number
  deletions: number
} {
  const files: string[] = []
  let insertions = 0
  let deletions = 0
  for (const line of stdout.split('\n')) {
    if (!line.trim()) continue
    const [ins, del, ...rest] = line.split('\t')
    const file = rest.join('\t').trim()
    if (!file) continue
    files.push(file)
    if (ins !== '-' && Number.isFinite(Number(ins))) insertions += Number(ins)
    if (del !== '-' && Number.isFinite(Number(del))) deletions += Number(del)
  }
  return { files, insertions, deletions }
}

/** Parse `owner/repo` from a GitHub git remote URL (SSH or HTTPS). */
export function parseGithubRepoSlug(remoteUrl: string): string | null {
  const trimmed = remoteUrl.trim()
  if (!trimmed) return null
  const ssh = /^git@github\.com:([A-Za-z0-9._-]+\/[A-Za-z0-9._-]+?)(?:\.git)?$/i.exec(trimmed)
  if (ssh?.[1]) return ssh[1]
  const https =
    /^https?:\/\/(?:[^@\s]+@)?github\.com\/([A-Za-z0-9._-]+\/[A-Za-z0-9._-]+?)(?:\.git)?\/?$/i.exec(
      trimmed,
    )
  if (https?.[1]) return https[1]
  return null
}

function expandHomePath(path: string, home = homedir()): string {
  if (path === '~') return home
  if (path.startsWith('~/')) return join(home, path.slice(2))
  return isAbsolute(path) ? path : resolve(home, path)
}

function defaultAccountsPath(): string {
  if (process.env.AICO_ACCOUNTS_CONFIG?.trim())
    return resolve(process.env.AICO_ACCOUNTS_CONFIG.trim())
  const base = process.env.XDG_CONFIG_HOME?.trim() || join(homedir(), '.config')
  return join(base, 'aico', 'accounts.json')
}

interface GithubAccountEntry {
  provider?: string
  projects?: string[]
  configDir?: string
  env?: Record<string, string>
  isDefault?: boolean
}

/** Resolve per-project `GH_CONFIG_DIR` from `~/.config/aico/accounts.json` (read-only). */
export function resolveGithubConfigDir(
  projectId: string,
  accountsPath = defaultAccountsPath(),
): string | null {
  if (!existsSync(accountsPath)) return null
  try {
    const parsed = JSON.parse(readFileSync(accountsPath, 'utf8')) as {
      accounts?: GithubAccountEntry[]
    }
    if (!Array.isArray(parsed?.accounts)) return null
    const needle = projectId.trim().toLowerCase()
    const ghAccounts = parsed.accounts.filter(
      (a) => typeof a?.provider === 'string' && a.provider.trim().toLowerCase() === 'github',
    )
    if (ghAccounts.length === 0) return null
    const byProject = ghAccounts.filter(
      (a) => Array.isArray(a.projects) && a.projects.some((p) => p.toLowerCase() === needle),
    )
    const chosen =
      byProject.find((a) => a.isDefault) ??
      byProject[0] ??
      ghAccounts.find((a) => a.isDefault && (!a.projects || a.projects.length === 0)) ??
      ghAccounts.find((a) => !a.projects || a.projects.length === 0) ??
      null
    if (!chosen) return null
    const dir = chosen.configDir?.trim() || chosen.env?.GH_CONFIG_DIR?.trim()
    return dir ? expandHomePath(dir) : null
  } catch {
    return null
  }
}

const FAIL_CONCLUSIONS = new Set([
  'failure',
  'timed_out',
  'cancelled',
  'action_required',
  'startup_failure',
  'stale',
])
const PASS_CONCLUSIONS = new Set(['success', 'neutral', 'skipped'])

export function summarizeChecksFromRuns(
  items: readonly { status?: string | null; conclusion?: string | null }[],
): ChangePrChecksState {
  if (items.length === 0) return 'unknown'
  let hasPass = false
  let hasPending = false
  for (const run of items) {
    const conclusion = (run.conclusion ?? '').toLowerCase()
    const status = (run.status ?? '').toLowerCase()
    if (FAIL_CONCLUSIONS.has(conclusion)) return 'fail'
    if (status && status !== 'completed') {
      hasPending = true
    } else if (PASS_CONCLUSIONS.has(conclusion)) {
      hasPass = true
    } else if (conclusion || status) {
      hasPending = true
    }
  }
  if (hasPending) return 'pending'
  if (hasPass) return 'pass'
  return 'unknown'
}

function isCheckRunsForbidden(error: unknown): boolean {
  const err = error as { stderr?: string | Buffer; message?: string }
  const text = `${typeof err?.stderr === 'string' ? err.stderr : Buffer.isBuffer(err?.stderr) ? err.stderr.toString('utf8') : ''} ${err?.message ?? ''}`
  return /\b403\b|resource not accessible|forbidden/i.test(text)
}

function normalizePrState(raw: unknown): ChangePrInfo['state'] {
  const s = String(raw ?? '').toLowerCase()
  if (s === 'merged') return 'merged'
  if (s === 'closed') return 'closed'
  return 'open'
}

function windowCutoffMs(windowParam: string | null, nowMs: number): number | null {
  if (!windowParam || windowParam === 'all') return null
  if (windowParam === '24h') return nowMs - 24 * 3600_000
  if (windowParam === '7d') return nowMs - 7 * 86_400_000
  if (windowParam === '30d') return nowMs - 30 * 86_400_000
  return null
}

function previewFor(
  previews: readonly PreviewRow[],
  projectId: string,
  branch: string | null,
): string | null {
  if (!branch) return null
  const exact = previews.find(
    (p) =>
      p.project_id === projectId && p.branch && p.branch.toLowerCase() === branch.toLowerCase(),
  )
  return exact?.url ?? null
}

function branchFromDecorations(raw: string): string | null {
  if (!raw.trim()) return null
  for (const token of raw.split(',')) {
    const clean = token.trim().replace(/^HEAD ->\s*/, '')
    if (!clean || clean.startsWith('tag:') || clean === 'HEAD' || clean.includes('/HEAD')) continue
    return clean.replace(/^origin\//, '')
  }
  return null
}

interface VisibleSession {
  id: string
  name: string
  projectId: string | null
  projectRoot: string | null
  host: string
  working: boolean
  createdAt: number
}

function visibleSessionsForUser(
  descriptors: readonly SessionDescriptor[],
  user: RequestUser | undefined,
  localHost: string,
  store: WebStore,
): VisibleSession[] {
  const out: VisibleSession[] = []
  for (const s of descriptors) {
    if (!s.available) continue
    const sessionHost = (s.host ?? localHost).trim()
    if (!canAccessHost(user, sessionHost, localHost)) continue
    if (s.projectId && !canAccessProject(user, s.projectId)) continue
    const owner = store.sessionOwner(s.id)
    if (!canViewSession(user, s.projectId, owner?.email ?? null)) continue
    out.push({
      id: s.id,
      name: s.displayTitle?.trim() || s.name?.trim() || s.label || s.id,
      projectId: s.projectId ? s.projectId.toLowerCase() : null,
      projectRoot: s.projectRoot ? resolve(s.projectRoot) : null,
      host: sessionHost.toLowerCase(),
      working: s.state === 'working',
      createdAt: s.createdAt ?? 0,
    })
  }
  return out
}

function matchSessionForChange(
  item: Pick<ChangeItem, 'project_id' | 'host' | 'worktree_path'>,
  sessions: readonly VisibleSession[],
): { id: string; name: string } | null {
  if (sessions.length === 0) return null
  const itemHost = item.host.toLowerCase()
  const itemProject = item.project_id.toLowerCase()
  const itemPath = item.worktree_path ? resolve(item.worktree_path) : null

  const sameHost = sessions.filter((s) => s.host === itemHost)
  const pool = sameHost.filter((s) => s.projectId === itemProject)
  const rank = (a: VisibleSession, b: VisibleSession) =>
    Number(b.working) - Number(a.working) || b.createdAt - a.createdAt

  if (itemPath) {
    const exactPath = pool.filter((s) => s.projectRoot === itemPath).sort(rank)
    if (exactPath[0]) return { id: exactPath[0].id, name: exactPath[0].name }
  }
  if (pool.length > 0) {
    const sorted = [...pool].sort(rank)
    if (sorted[0]) return { id: sorted[0].id, name: sorted[0].name }
  }
  return null
}

async function projectWorktrees(git: GitRunner, root: string): Promise<WorktreeInfo[]> {
  try {
    return parseWorktrees(await git(root, ['worktree', 'list', '--porcelain']), root)
  } catch {
    return [{ path: root, branch: null }]
  }
}

const LOCAL_SCAN_CONCURRENCY = 5

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return []
  const results = new Array<R>(items.length)
  let next = 0
  const run = async () => {
    while (next < items.length) {
      const index = next++
      results[index] = await worker(items[index] as T, index)
    }
  }
  const limit = Math.max(1, Math.min(concurrency, items.length))
  await Promise.all(Array.from({ length: limit }, run))
  return results
}

async function collectProjectWip(
  git: GitRunner,
  project: { id: string; name: string; root_path: string },
  host: string,
  nowIso: string,
  previews: readonly PreviewRow[],
  reviews: ReadonlyMap<string, ChangeReviewRow>,
): Promise<ChangeItem[]> {
  const worktrees = await projectWorktrees(git, project.root_path)

  const collected = await mapWithConcurrency(
    worktrees,
    LOCAL_SCAN_CONCURRENCY,
    async (wt): Promise<ChangeItem | null> => {
      if (!existsSync(wt.path)) return null
      let statusOut: string
      try {
        statusOut = await git(wt.path, ['status', '--porcelain=v1', '-uall'])
      } catch {
        return null
      }
      const statusLines = statusOut.split('\n').filter((line) => line.trim().length > 0)
      if (statusLines.length === 0) return null

      const trackedFiles = new Set<string>()
      for (const line of statusLines) {
        const path = line.slice(3).trim()
        if (path) trackedFiles.add(path)
      }

      let insertions = 0
      let deletions = 0
      try {
        const numstat = parseNumstat(await git(wt.path, ['diff', 'HEAD', '--numstat']))
        insertions = numstat.insertions
        deletions = numstat.deletions
        for (const f of numstat.files) trackedFiles.add(f)
      } catch {
        // Initial repo with no HEAD yet.
      }

      let branch = wt.branch
      if (!branch) {
        try {
          branch = (await git(wt.path, ['rev-parse', '--abbrev-ref', 'HEAD'])).trim() || null
        } catch {
          branch = null
        }
      }

      const files = [...trackedFiles].sort()
      const keyBranch = (branch ?? 'detached').toLowerCase().replace(/[^a-z0-9._/-]/g, '-')
      const changeKey = `${project.id}:wip:${host}:${keyBranch}`
      return {
        change_key: changeKey,
        kind: 'wip',
        project_id: project.id,
        project_name: project.name,
        host,
        branch,
        worktree_path: wt.path,
        sha: null,
        subject:
          files.length === 1
            ? `Uncommitted change in ${files[0]}`
            : `${files.length} uncommitted files on ${branch ?? 'working tree'}`,
        author_name: host,
        author_email: null,
        at: nowIso,
        files_changed: files.length,
        insertions,
        deletions,
        files: files.slice(0, 20),
        preview_url: previewFor(previews, project.id, branch),
        session_id: null,
        session_name: null,
        pr: null,
        review: reviews.get(changeKey) ?? null,
      }
    },
  )
  return collected.filter((item): item is ChangeItem => item !== null)
}

async function collectProjectCommits(
  git: GitRunner,
  project: { id: string; name: string; root_path: string },
  host: string,
  perProjectLimit: number,
  previews: readonly PreviewRow[],
  reviews: ReadonlyMap<string, ChangeReviewRow>,
): Promise<ChangeItem[]> {
  let out: string
  try {
    out = await git(project.root_path, [
      'log',
      '-n',
      String(perProjectLimit),
      '--date=unix',
      '--numstat',
      '--format=%x1e%H%x1f%ct%x1f%an%x1f%ae%x1f%D%x1f%s',
    ])
  } catch {
    return []
  }

  const items: ChangeItem[] = []
  for (const chunk of out.split('\x1e')) {
    const trimmed = chunk.trim()
    if (!trimmed) continue
    const [headerLine, ...statLines] = trimmed.split('\n')
    const [sha, seconds, authorName, authorEmail, refs, ...subjectParts] = (headerLine ?? '').split(
      '\x1f',
    )
    if (!sha || !SHA.test(sha)) continue
    const subject = stripTrailers(subjectParts.join('\x1f')) || '(no subject)'
    const stats = parseNumstat(statLines.join('\n'))
    const branch = branchFromDecorations(refs ?? '')
    const changeKey = `${project.id}:${sha}`
    items.push({
      change_key: changeKey,
      kind: 'commit',
      project_id: project.id,
      project_name: project.name,
      host,
      branch,
      worktree_path: project.root_path,
      sha,
      subject,
      author_name: authorName || 'unknown',
      author_email: authorEmail ? authorEmail.toLowerCase() : null,
      at: new Date(Number(seconds) * 1000).toISOString(),
      files_changed: stats.files.length,
      insertions: stats.insertions,
      deletions: stats.deletions,
      files: stats.files.slice(0, 20),
      preview_url: previewFor(previews, project.id, branch),
      session_id: null,
      session_name: null,
      pr: null,
      review: reviews.get(changeKey) ?? null,
    })
  }
  return items
}

export function registerChangeRoutes(router: Router, deps: ChangesDeps): void {
  const git = deps.git ?? defaultGit
  const gh = deps.gh ?? defaultGh
  const now = deps.now ?? Date.now
  const fetchFn = deps.fetchFn ?? globalThis.fetch
  const prCacheTtlMs = deps.prCacheTtlMs ?? DEFAULT_PR_CACHE_TTL_MS
  const peers = normalizePeers(
    deps.peers ?? parseChangesPeers(deps.peersEnv ?? process.env.AICO_CHANGES_PEERS),
    deps.host,
  )

  const prCache = new Map<string, { expiresAt: number; value: ChangePrInfo | null }>()
  const repoSlugCache = new Map<string, { expiresAt: number; slug: string | null }>()

  const getGithubSlug = async (projectId: string, rootPath: string): Promise<string | null> => {
    const cached = repoSlugCache.get(projectId)
    if (cached && cached.expiresAt > now()) return cached.slug
    let slug: string | null = null
    try {
      const remoteUrl = (
        await git(rootPath, ['remote', 'get-url', 'origin'], { timeoutMs: 2_000 })
      ).trim()
      slug = parseGithubRepoSlug(remoteUrl)
    } catch {
      slug = null
    }
    repoSlugCache.set(projectId, { expiresAt: now() + 5 * 60_000, slug })
    return slug
  }

  const fetchPrChecks = async (
    slug: string,
    sha: string,
    ghEnv: NodeJS.ProcessEnv,
  ): Promise<ChangePrChecksState> => {
    try {
      const raw = await gh(['api', `repos/${slug}/commits/${sha}/check-runs`], {
        env: ghEnv,
        timeoutMs: 4_000,
      })
      const parsed = JSON.parse(raw) as {
        check_runs?: { status?: string; conclusion?: string }[]
      }
      if (Array.isArray(parsed.check_runs)) {
        return summarizeChecksFromRuns(parsed.check_runs)
      }
      return 'unknown'
    } catch (error) {
      // [G:7000f65f]: fine-grained PATs return 403 on check-runs; fall back to Actions workflow runs.
      if (!isCheckRunsForbidden(error)) return 'unknown'
      try {
        const runsRaw = await gh(
          ['api', `repos/${slug}/actions/runs?head_sha=${sha}&per_page=10`],
          {
            env: ghEnv,
            timeoutMs: 4_000,
          },
        )
        const runsParsed = JSON.parse(runsRaw) as {
          workflow_runs?: { status?: string; conclusion?: string }[]
        }
        if (Array.isArray(runsParsed.workflow_runs)) {
          return summarizeChecksFromRuns(runsParsed.workflow_runs)
        }
      } catch {
        return 'unknown'
      }
      return 'unknown'
    }
  }

  const lookupPrForBranch = async (
    projectId: string,
    rootPath: string,
    branch: string,
  ): Promise<ChangePrInfo | null> => {
    if (!branch || branch === 'HEAD' || branch === 'main' || branch === 'master') return null
    const cacheKey = `${projectId}:${branch}`
    const cached = prCache.get(cacheKey)
    if (cached && cached.expiresAt > now()) return cached.value

    const slug = await getGithubSlug(projectId, rootPath)
    if (!slug) {
      prCache.set(cacheKey, { expiresAt: now() + prCacheTtlMs, value: null })
      return null
    }

    const ghConfigDir = resolveGithubConfigDir(projectId, deps.accountsPath)
    const ghEnv: NodeJS.ProcessEnv = ghConfigDir
      ? { ...process.env, GH_CONFIG_DIR: ghConfigDir }
      : { ...process.env }

    let value: ChangePrInfo | null = null
    try {
      const raw = await gh(
        [
          'pr',
          'list',
          '--repo',
          slug,
          '--head',
          branch,
          '--state',
          'all',
          '--limit',
          '1',
          '--json',
          'number,url,state,headRefOid',
        ],
        { env: ghEnv, timeoutMs: 4_000 },
      )
      const list = JSON.parse(raw) as {
        number?: number
        url?: string
        state?: string
        headRefOid?: string
      }[]
      const pr = Array.isArray(list) ? list[0] : null
      if (pr && typeof pr.number === 'number' && typeof pr.url === 'string') {
        const checks =
          typeof pr.headRefOid === 'string' && SHA.test(pr.headRefOid)
            ? await fetchPrChecks(slug, pr.headRefOid, ghEnv)
            : 'unknown'
        value = {
          number: pr.number,
          url: pr.url,
          state: normalizePrState(pr.state),
          checks,
        }
      }
    } catch {
      value = null
    }

    prCache.set(cacheKey, { expiresAt: now() + prCacheTtlMs, value })
    return value
  }

  router.on(
    'GET',
    '/api/changes',
    async (ctx) => {
      if (!canViewChanges(ctx.user)) {
        throw new HttpError(403, 'Changes feed access is not granted on this hub')
      }
      const projectFilter = ctx.query.get('project')?.trim().toLowerCase() || null
      const authorFilter = ctx.query.get('author')?.trim().toLowerCase() || null
      const hostFilter = ctx.query.get('host')?.trim().toLowerCase() || null
      const stateFilter = ctx.query.get('state')?.trim().toLowerCase() || 'all'
      const windowParam = ctx.query.get('window')?.trim().toLowerCase() || '7d'
      const localOnly = ctx.query.get('localOnly') === '1' || ctx.query.get('localOnly') === 'true'
      const rawLimit = Number(ctx.query.get('limit') ?? DEFAULT_LIMIT)
      const limit = Number.isFinite(rawLimit)
        ? Math.max(1, Math.min(MAX_LIMIT, Math.trunc(rawLimit)))
        : DEFAULT_LIMIT

      const nowMs = now()
      const nowIso = new Date(nowMs).toISOString()
      const cutoffMs = windowCutoffMs(windowParam, nowMs)
      const previews = deps.store.listPreviews()
      const syncedReviews = deps.collabStateSync ? deps.collabStateSync.readReviews() : null
      const reviews = mergeReviewsMap(deps.store.listChangeReviews(), syncedReviews)

      const allowedLocal = canAccessHost(ctx.user, deps.host, deps.host)
      const accessible = deps.registry
        .list()
        .filter((p) => p.retired_at === null && canAccessProject(ctx.user, p.id))
      const mergeModes = new Map(accessible.map((p) => [p.id, p.merge_mode]))
      const projects = allowedLocal ? accessible.filter((p) => p.root_path) : []
      const projectRootById = new Map<string, string>()
      for (const p of projects) {
        if (p.root_path) projectRootById.set(p.id, p.root_path)
      }
      const perProjectLimit = projectFilter ? limit : Math.min(25, limit)

      const collectLocal = async (): Promise<ChangeItem[]> => {
        const targets: { id: string; name: string; root_path: string }[] = []
        for (const project of projects) {
          if (projectFilter && project.id.toLowerCase() !== projectFilter) continue
          if (!project.root_path || !existsSync(project.root_path)) continue
          targets.push({ id: project.id, name: project.name, root_path: project.root_path })
        }
        const groups = await mapWithConcurrency(
          targets,
          LOCAL_SCAN_CONCURRENCY,
          async (target): Promise<ChangeItem[]> => {
            try {
              const [wip, commits] = await Promise.all([
                collectProjectWip(git, target, deps.host, nowIso, previews, reviews),
                collectProjectCommits(git, target, deps.host, perProjectLimit, previews, reviews),
              ])
              return [...wip, ...commits]
            } catch {
              return []
            }
          },
        )
        return groups.flat()
      }

      const collectSessions = async (): Promise<VisibleSession[]> => {
        if (!deps.tether) return []
        try {
          const all = await deps.tether.listSessions()
          return visibleSessionsForUser(all, ctx.user, deps.host, deps.store)
        } catch {
          return []
        }
      }

      const allowedPeers = localOnly
        ? []
        : peers.filter((peer) => canAccessHost(ctx.user, peer.host, deps.host))
      const offlinePeers: string[] = []
      const peerFilterProjects: string[] = []
      const peerFilterAuthors: string[] = []
      const peerFilterHosts: string[] = []

      const collectPeer = async (peer: ChangesPeer): Promise<ChangeItem[]> => {
        const params = new URLSearchParams({ localOnly: '1' })
        if (projectFilter) params.set('project', projectFilter)
        if (windowParam) params.set('window', windowParam)
        params.set('limit', String(limit))
        const url = `${peer.url}/api/changes?${params}`
        try {
          const res = await fetchWithTimeout(fetchFn, url, PEER_TIMEOUT_MS)
          if (!res.ok) {
            offlinePeers.push(peer.host)
            return []
          }
          const payload = (await res.json()) as PeerChangesPayload
          if (!payload || !Array.isArray(payload.items)) {
            offlinePeers.push(peer.host)
            return []
          }
          if (Array.isArray(payload.filters?.projects)) {
            for (const p of payload.filters.projects) {
              if (typeof p === 'string' && canAccessProject(ctx.user, p)) {
                peerFilterProjects.push(p)
              }
            }
          }
          if (Array.isArray(payload.filters?.authors)) {
            for (const a of payload.filters.authors) {
              if (typeof a === 'string' && a.trim()) peerFilterAuthors.push(a.trim())
            }
          }
          if (Array.isArray(payload.filters?.hosts)) {
            for (const h of payload.filters.hosts) {
              if (typeof h === 'string' && canAccessHost(ctx.user, h, deps.host)) {
                peerFilterHosts.push(h)
              }
            }
          }
          const normalized: ChangeItem[] = []
          for (const raw of payload.items) {
            if (!isChangeItem(raw)) continue
            const itemHost = raw.host?.trim() || peer.host
            if (!canAccessProject(ctx.user, raw.project_id)) continue
            if (!canAccessHost(ctx.user, itemHost, deps.host)) continue
            let changeKey = raw.change_key
            if (
              raw.kind === 'wip' &&
              !changeKey.toLowerCase().includes(`:${itemHost.toLowerCase()}:`)
            ) {
              const keyBranch = (raw.branch ?? 'detached')
                .toLowerCase()
                .replace(/[^a-z0-9._/-]/g, '-')
              changeKey = `${raw.project_id}:wip:${itemHost}:${keyBranch}`
            }
            normalized.push({
              ...raw,
              change_key: changeKey,
              host: itemHost,
              files: Array.isArray(raw.files) ? raw.files : [],
              preview_url: raw.preview_url ?? previewFor(previews, raw.project_id, raw.branch),
              session_id: typeof raw.session_id === 'string' ? raw.session_id : null,
              session_name: typeof raw.session_name === 'string' ? raw.session_name : null,
              pr: raw.pr ?? null,
              review: freshestReview(raw.review ?? null, reviews.get(changeKey) ?? null),
            })
          }
          return normalized
        } catch {
          // Off is just off: an unreachable peer never fails the feed.
          offlinePeers.push(peer.host)
          return []
        }
      }

      const [localItems, visibleSessions, ...peerItemGroups] = await Promise.all([
        collectLocal(),
        collectSessions(),
        ...allowedPeers.map((peer) => collectPeer(peer)),
      ])

      const allCollected: ChangeItem[] = [...localItems, ...peerItemGroups.flat()]

      const hostScoped = hostFilter
        ? allCollected.filter((item) => item.host.toLowerCase() === hostFilter)
        : allCollected

      const dedupedByKey = new Map<string, ChangeItem>()
      for (const item of hostScoped) {
        const existing = dedupedByKey.get(item.change_key)
        dedupedByKey.set(item.change_key, existing ? mergeDuplicateChange(existing, item) : item)
      }

      const filtered = [...dedupedByKey.values()]
        .filter((item) => {
          if (authorFilter) {
            const hay = `${item.author_name} ${item.author_email ?? ''}`.toLowerCase()
            if (!hay.includes(authorFilter)) return false
          }
          if (stateFilter === 'wip' && item.kind !== 'wip') return false
          if (stateFilter === 'committed' && item.kind !== 'commit') return false
          if (
            (stateFilter === 'review' || stateFilter === 'needs_review') &&
            item.review?.status !== 'needs_review'
          )
            return false
          if (stateFilter === 'reviewed' && item.review?.status !== 'reviewed') return false
          if (cutoffMs !== null && item.kind !== 'wip' && Date.parse(item.at) < cutoffMs)
            return false
          return true
        })
        .sort((a, b) => {
          // Needs-review and live WIP stay at the top for fast triage, then newest first.
          const score = (item: ChangeItem) =>
            (item.review?.status === 'needs_review' ? 2 : 0) + (item.kind === 'wip' ? 1 : 0)
          const diff = score(b) - score(a)
          if (diff !== 0) return diff
          const timeDiff = Date.parse(b.at) - Date.parse(a.at)
          if (timeDiff !== 0) return timeDiff
          return a.change_key.localeCompare(b.change_key)
        })
        .slice(0, limit)

      // Match active sessions (respecting collaborator visibility) and lazily attach PR badges.
      const prPairs = new Map<string, { projectId: string; rootPath: string; branch: string }>()
      for (const item of filtered) {
        if (!item.session_id) {
          const matched = matchSessionForChange(item, visibleSessions)
          if (matched) {
            item.session_id = matched.id
            item.session_name = matched.name
          }
        }
        if (!localOnly && !item.pr && item.branch) {
          const rootPath = projectRootById.get(item.project_id)
          if (rootPath) {
            const pairKey = `${item.project_id}:${item.branch}`
            if (!prPairs.has(pairKey)) {
              prPairs.set(pairKey, {
                projectId: item.project_id,
                rootPath,
                branch: item.branch,
              })
            }
          }
        }
      }

      if (prPairs.size > 0) {
        const prResults = new Map<string, ChangePrInfo | null>()
        await Promise.all(
          [...prPairs.entries()].map(async ([key, target]) => {
            const info = await lookupPrForBranch(target.projectId, target.rootPath, target.branch)
            prResults.set(key, info)
          }),
        )
        for (const item of filtered) {
          if (!item.pr && item.branch) {
            item.pr = prResults.get(`${item.project_id}:${item.branch}`) ?? null
          }
        }
      }

      const filterProjects = [
        ...new Set([
          ...projects.map((p) => p.id),
          ...peerFilterProjects,
          ...allCollected.map((i) => i.project_id),
        ]),
      ].sort()
      const filterAuthors = [
        ...new Set([
          ...allCollected
            .filter((i) => i.kind === 'commit')
            .map((i) => i.author_email || i.author_name)
            .filter(Boolean),
          ...peerFilterAuthors,
        ]),
      ].sort()
      const filterHosts = [
        ...new Set([...allCollected.map((i) => i.host), ...peerFilterHosts]),
      ].sort()

      return {
        ...(allowedLocal ? { localHost: deps.host } : {}),
        items: filtered.map((item) => ({
          ...item,
          ...(item.review && { reviewVersion: changeReviewVersion(item.review) }),
          mergeMode: mergeModes.get(item.project_id) ?? item.mergeMode,
        })),
        total: filtered.length,
        filters: {
          projects: filterProjects,
          authors: filterAuthors,
          hosts: filterHosts,
        },
        ...(offlinePeers.length > 0 ? { offlinePeers: [...new Set(offlinePeers)].sort() } : {}),
      }
    },
    { collaborator: true },
  )

  const checkoutTarget = ({ user, query }: RequestContext) => {
    if (!canViewChanges(user)) {
      throw new HttpError(403, 'Changes feed access is not granted on this hub')
    }
    const projectId = query.get('project')?.trim() ?? ''
    if (!PROJECT_ID.test(projectId)) throw new HttpError(422, 'Invalid project id')
    if (!canAccessProject(user, projectId)) {
      throw new HttpError(403, `Access to project ${projectId} is not granted`)
    }
    const host = query.get('host')?.trim() || deps.host
    if (!canAccessHost(user, host, deps.host)) {
      throw new HttpError(403, `Access to host ${host} is not granted`)
    }
    const requestedWorktree = query.get('worktree')?.trim() || null
    const local = host.toLowerCase() === deps.host.toLowerCase()
    const peer = local ? null : peers.find((p) => p.host.toLowerCase() === host.toLowerCase())
    if (!local && !peer) throw new HttpError(404, `Unknown host ${host}`)
    return { projectId, requestedWorktree, peer }
  }

  // The session header needs only the exact checkout's branch and tracked
  // line counts. No feed, history, reviews, session list or GitHub lookups.
  router.on(
    'GET',
    '/api/changes/checkout',
    async (ctx) => {
      const { projectId, requestedWorktree, peer } = checkoutTarget(ctx)
      if (!requestedWorktree || !isAbsolute(requestedWorktree)) {
        throw new HttpError(422, 'An absolute worktree path is required')
      }
      const worktree = requestedWorktree.replace(/\/+$/, '')
      if (peer) {
        // No host in the forwarded query, so the peer only reads its local checkout.
        const params = new URLSearchParams({ project: projectId, worktree })
        try {
          const res = await fetchWithTimeout(
            fetchFn,
            `${peer.url}/api/changes/checkout?${params}`,
            PEER_TIMEOUT_MS,
          )
          if (!res.ok) return null
          const item = (await res.json()) as Partial<ChangeItem> | null
          if (
            item?.host !== peer.host ||
            item.project_id !== projectId ||
            item.worktree_path !== worktree ||
            !(item.branch === null || typeof item.branch === 'string') ||
            !Number.isSafeInteger(item.insertions) ||
            !Number.isSafeInteger(item.deletions)
          )
            return null
          const { host, project_id, worktree_path, branch, insertions, deletions } = item
          return { host, project_id, worktree_path, branch, insertions, deletions }
        } catch {
          return null
        }
      }
      const project = deps.registry.get(projectId)
      if (!project?.root_path || project.retired_at !== null || !existsSync(project.root_path)) {
        throw new HttpError(404, `Project ${projectId} has no local checkout`)
      }
      const checkouts = await projectWorktrees(git, project.root_path)
      const matches = checkouts.filter((wt) => wt.path === worktree)
      if (matches.length !== 1) return null
      const [checkout] = matches
      try {
        const { insertions, deletions } = parseNumstat(
          await git(checkout.path, ['diff', 'HEAD', '--numstat']),
        )
        return {
          host: deps.host,
          project_id: projectId,
          worktree_path: checkout.path,
          branch: checkout.branch,
          insertions,
          deletions,
        }
      } catch {
        // An unborn HEAD or missing checkout has no reliable line counts.
        return null
      }
    },
    { collaborator: true },
  )

  router.on(
    'GET',
    '/api/changes/diff',
    async (ctx) => {
      const { projectId, requestedWorktree, peer } = checkoutTarget(ctx)
      const ref = ctx.query.get('ref')?.trim() ?? ''
      if (ref !== 'wip' && !SHA.test(ref))
        throw new HttpError(422, 'ref must be "wip" or a commit SHA')

      if (peer) {
        const params = new URLSearchParams({ project: projectId, ref })
        if (requestedWorktree) params.set('worktree', requestedWorktree)
        let res: Response
        try {
          res = await fetchWithTimeout(
            fetchFn,
            `${peer.url}/api/changes/diff?${params}`,
            PEER_TIMEOUT_MS,
          )
        } catch {
          throw new HttpError(502, `Peer ${peer.host} is offline or timed out`)
        }
        if (!res.ok) {
          let detail = `Peer ${peer.host} could not load diff (${res.status})`
          try {
            const body = (await res.json()) as { detail?: unknown }
            if (typeof body?.detail === 'string' && body.detail.trim()) detail = body.detail
          } catch {
            // keep fallback detail
          }
          const status = res.status >= 400 && res.status < 500 ? res.status : 502
          throw new HttpError(status, detail)
        }
        return (await res.json()) as unknown
      }

      const project = deps.registry.get(projectId)
      if (!project?.root_path || !existsSync(project.root_path)) {
        throw new HttpError(404, `Project ${projectId} has no local checkout`)
      }

      let targetRoot = resolve(project.root_path)
      if (requestedWorktree) {
        const wanted = resolve(requestedWorktree)
        const allowed = (await projectWorktrees(git, targetRoot)).map((w) => resolve(w.path))
        if (!allowed.includes(wanted)) {
          throw new HttpError(403, 'worktree path is not a registered worktree of this project')
        }
        targetRoot = wanted
      }

      let rawDiff: string
      try {
        if (ref === 'wip') {
          const tracked = await git(targetRoot, ['diff', 'HEAD', '--no-color'])
          const untracked = (
            await git(targetRoot, ['ls-files', '--others', '--exclude-standard'])
          ).trim()
          rawDiff = untracked
            ? `${tracked}\n\n# Untracked files:\n${untracked
                .split('\n')
                .map((f) => `+ ${f}`)
                .join('\n')}\n`
            : tracked
        } else {
          rawDiff = await git(targetRoot, ['show', '--stat', '--patch', '--no-color', ref])
        }
      } catch (error) {
        throw new HttpError(404, `Could not read diff for ${ref}: ${(error as Error).message}`)
      }

      const bytes = Buffer.byteLength(rawDiff, 'utf8')
      const truncated = bytes > MAX_DIFF_BYTES
      const diff = truncated ? `${rawDiff.slice(0, MAX_DIFF_BYTES)}\n\n… diff truncated …` : rawDiff
      return {
        project_id: projectId,
        ref,
        truncated,
        bytes,
        diff,
      }
    },
    { collaborator: true },
  )

  router.on(
    'POST',
    '/api/changes/fetch',
    async (ctx) => {
      if (!canViewChanges(ctx.user)) {
        throw new HttpError(403, 'Changes feed access is not granted on this hub')
      }
      const body = objectBody(await ctx.body())
      const projectId = optionalString(body, 'project_id', { max: 80, pattern: PROJECT_ID })

      let targets: { id: string; root_path: string }[]
      if (projectId) {
        if (!canAccessProject(ctx.user, projectId)) {
          throw new HttpError(403, `Access to project ${projectId} is not granted`)
        }
        if (!canAccessHost(ctx.user, deps.host, deps.host)) {
          throw new HttpError(403, `Access to host ${deps.host} is not granted`)
        }
        const project = deps.registry.get(projectId)
        if (
          !project ||
          project.retired_at !== null ||
          !project.root_path ||
          !existsSync(project.root_path)
        ) {
          throw new HttpError(404, `Project ${projectId} has no local checkout`)
        }
        targets = [{ id: project.id, root_path: project.root_path }]
      } else {
        if (!canAccessHost(ctx.user, deps.host, deps.host)) {
          return { fetched: [], failed: [] }
        }
        targets = deps.registry
          .list()
          .filter(
            (p): p is typeof p & { root_path: string } =>
              p.retired_at === null &&
              Boolean(p.root_path) &&
              existsSync(p.root_path as string) &&
              canAccessProject(ctx.user, p.id),
          )
          .map((p) => ({ id: p.id, root_path: p.root_path }))
      }

      const fetched: string[] = []
      const failed: { project_id: string; error: string }[] = []

      await Promise.all([
        ...targets.map(async (project) => {
          let remotes: string
          try {
            remotes = (await git(project.root_path, ['remote'], { timeoutMs: 5_000 })).trim()
          } catch (error) {
            if (projectId) {
              failed.push({ project_id: project.id, error: formatGitError(error) })
            }
            return
          }
          if (!remotes) return
          try {
            await git(project.root_path, ['fetch', '--all', '--prune'], {
              timeoutMs: FETCH_TIMEOUT_MS,
            })
            fetched.push(project.id)
          } catch (error) {
            failed.push({ project_id: project.id, error: formatGitError(error) })
          }
        }),
        ...(deps.collabStateSync ? [deps.collabStateSync.syncNow().catch(() => null)] : []),
      ])

      // Bust brief PR cache after an explicit user fetch so badges refresh.
      prCache.clear()

      fetched.sort()
      failed.sort((a, b) => a.project_id.localeCompare(b.project_id))
      return { fetched, failed }
    },
    { collaborator: true },
  )

  router.on(
    'POST',
    '/api/changes/review',
    async (ctx) => {
      if (!canReviewChanges(ctx.user)) {
        throw new HttpError(403, 'Changes review permission is not granted on this hub')
      }
      const body = objectBody(await ctx.body())
      const changeKey = requiredString(body, 'change_key', { max: 180, pattern: CHANGE_KEY })
      const projectId = requiredString(body, 'project_id', { max: 80, pattern: PROJECT_ID })
      if (!changeKey.startsWith(`${projectId}:`)) {
        throw new HttpError(422, 'change_key must belong to the specified project_id')
      }
      if (!canAccessProject(ctx.user, projectId)) {
        throw new HttpError(403, `Access to project ${projectId} is not granted`)
      }
      const status = requiredString(body, 'status')
      if (status !== 'needs_review' && status !== 'reviewed' && status !== 'none') {
        throw new HttpError(422, 'status must be needs_review, reviewed, or none')
      }
      const note = optionalString(body, 'note', { max: 1000 }) ?? ''
      const saved = deps.store.setChangeReview({
        changeKey,
        projectId,
        status: status as ChangeReviewStatus,
        note,
        updatedByEmail: ctx.user?.email ?? null,
        updatedByName: ctx.user?.name ?? null,
      })
      deps.onActivity?.({
        projectId,
        userEmail: ctx.user?.email ?? null,
        kind: 'change_review',
        ref: changeKey,
      })

      // Mirror commit review markers to Option 2 `aico-collab-state` best-effort
      // (never fails local review save when state sync is unconfigured or offline).
      if (deps.collabStateSync) {
        const suffix = changeKey.slice(projectId.length + 1)
        if (SHA.test(suffix)) {
          await deps.collabStateSync
            .writeReview({
              projectId,
              sha: suffix,
              status: saved.status,
              note: saved.note,
              updatedByEmail: saved.updated_by_email,
              updatedByName: saved.updated_by_name,
              updatedAt: saved.updated_at,
            })
            .catch(() => {
              // Calm off: local DB review is already persisted.
            })
        }
      }

      return { ...saved, reviewVersion: changeReviewVersion(saved) }
    },
    { collaborator: true },
  )
}
