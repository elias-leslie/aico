// Universal, filterable "Recent Changes" feed + inline diffs + async review
// markers (Milestone 5).
//
// Aggregates live uncommitted WIP across all checkouts/worktrees and recent
// Git commits across every registered project, joins active test-server preview
// URLs and synced review markers, and serves capped diffs for desktop/mobile
// review without needing to wade through GitHub.

import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { promisify } from 'node:util'
import type { Registry } from '@aico/tasks'
import type { ChangeReviewRow, ChangeReviewStatus, PreviewRow, WebStore } from './db'
import { objectBody, optionalString, type Router, requiredString } from './http'
import { stripTrailers } from './projects'
import { HttpError } from './tether'
import { canAccessProject } from './users'

const execFileAsync = promisify(execFile)

export type GitRunner = (root: string, args: string[]) => Promise<string>

const defaultGit: GitRunner = async (root, args) =>
  (
    await execFileAsync('git', ['-C', root, ...args], {
      timeout: 10_000,
      maxBuffer: 8 << 20,
    })
  ).stdout

const SHA = /^[0-9a-f]{7,40}$/
const CHANGE_KEY = /^[a-z0-9._:/-]{3,180}$/i
const PROJECT_ID = /^[a-z0-9][a-z0-9._-]{0,79}$/
const MAX_DIFF_BYTES = 128 * 1024
const DEFAULT_LIMIT = 60
const MAX_LIMIT = 200

interface ChangeItem {
  change_key: string
  kind: 'wip' | 'commit'
  project_id: string
  project_name: string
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
  review: ChangeReviewRow | null
}

export interface ChangesDeps {
  registry: Pick<Registry, 'list' | 'get'>
  store: WebStore
  host: string
  git?: GitRunner
  now?: () => number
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

async function collectProjectWip(
  git: GitRunner,
  project: { id: string; name: string; root_path: string },
  host: string,
  nowIso: string,
  previews: readonly PreviewRow[],
  reviews: ReadonlyMap<string, ChangeReviewRow>,
): Promise<ChangeItem[]> {
  let worktrees: WorktreeInfo[] = [{ path: project.root_path, branch: null }]
  try {
    const rawWt = await git(project.root_path, ['worktree', 'list', '--porcelain'])
    worktrees = parseWorktrees(rawWt, project.root_path)
  } catch {
    // Non-worktree git repo fallback.
  }

  const items: ChangeItem[] = []
  for (const wt of worktrees) {
    if (!existsSync(wt.path)) continue
    let statusOut: string
    try {
      statusOut = await git(wt.path, ['status', '--porcelain=v1', '-uall'])
    } catch {
      continue
    }
    const statusLines = statusOut.split('\n').filter((line) => line.trim().length > 0)
    if (statusLines.length === 0) continue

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
    items.push({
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
      review: reviews.get(changeKey) ?? null,
    })
  }
  return items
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
      review: reviews.get(changeKey) ?? null,
    })
  }
  return items
}

export function registerChangeRoutes(router: Router, deps: ChangesDeps): void {
  const git = deps.git ?? defaultGit
  const now = deps.now ?? Date.now

  router.on(
    'GET',
    '/api/changes',
    async (ctx) => {
      const projectFilter = ctx.query.get('project')?.trim().toLowerCase() || null
      const authorFilter = ctx.query.get('author')?.trim().toLowerCase() || null
      const hostFilter = ctx.query.get('host')?.trim().toLowerCase() || null
      const stateFilter = ctx.query.get('state')?.trim().toLowerCase() || 'all'
      const windowParam = ctx.query.get('window')?.trim().toLowerCase() || '7d'
      const rawLimit = Number(ctx.query.get('limit') ?? DEFAULT_LIMIT)
      const limit = Number.isFinite(rawLimit)
        ? Math.max(1, Math.min(MAX_LIMIT, Math.trunc(rawLimit)))
        : DEFAULT_LIMIT

      const nowMs = now()
      const nowIso = new Date(nowMs).toISOString()
      const cutoffMs = windowCutoffMs(windowParam, nowMs)
      const previews = deps.store.listPreviews()
      const reviews = deps.store.listChangeReviews()

      const projects = deps.registry
        .list()
        .filter((p) => p.retired_at === null && p.root_path && canAccessProject(ctx.user, p.id))
      const collected: ChangeItem[] = []
      const perProjectLimit = projectFilter ? limit : Math.min(25, limit)

      for (const project of projects) {
        if (projectFilter && project.id.toLowerCase() !== projectFilter) continue
        if (!project.root_path || !existsSync(project.root_path)) continue
        const target = { id: project.id, name: project.name, root_path: project.root_path }
        const [wip, commits] = await Promise.all([
          collectProjectWip(git, target, deps.host, nowIso, previews, reviews),
          collectProjectCommits(git, target, deps.host, perProjectLimit, previews, reviews),
        ])
        collected.push(...wip, ...commits)
      }

      const filtered = collected
        .filter((item) => {
          if (hostFilter && item.host.toLowerCase() !== hostFilter) return false
          if (authorFilter) {
            const hay = `${item.author_name} ${item.author_email ?? ''}`.toLowerCase()
            if (!hay.includes(authorFilter)) return false
          }
          if (stateFilter === 'wip' && item.kind !== 'wip') return false
          if (stateFilter === 'committed' && item.kind !== 'commit') return false
          if (stateFilter === 'review' && item.review?.status !== 'needs_review') return false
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
          return Date.parse(b.at) - Date.parse(a.at)
        })
        .slice(0, limit)

      const filterProjects = [...new Set(projects.map((p) => p.id))].sort()
      const filterAuthors = [
        ...new Set(collected.map((i) => i.author_email || i.author_name).filter(Boolean)),
      ].sort()
      const filterHosts = [...new Set(collected.map((i) => i.host))].sort()

      return {
        items: filtered,
        total: filtered.length,
        filters: {
          projects: filterProjects,
          authors: filterAuthors,
          hosts: filterHosts,
        },
      }
    },
    { collaborator: true },
  )

  router.on(
    'GET',
    '/api/changes/diff',
    async (ctx) => {
      const projectId = ctx.query.get('project')?.trim() ?? ''
      const ref = ctx.query.get('ref')?.trim() ?? ''
      const requestedWorktree = ctx.query.get('worktree')?.trim() || null
      if (!PROJECT_ID.test(projectId)) throw new HttpError(422, 'Invalid project id')
      if (!canAccessProject(ctx.user, projectId)) {
        throw new HttpError(403, `Access to project ${projectId} is not granted`)
      }
      if (ref !== 'wip' && !SHA.test(ref))
        throw new HttpError(422, 'ref must be "wip" or a commit SHA')

      const project = deps.registry.get(projectId)
      if (!project?.root_path || !existsSync(project.root_path)) {
        throw new HttpError(404, `Project ${projectId} has no local checkout`)
      }

      let targetRoot = resolve(project.root_path)
      if (requestedWorktree) {
        const wanted = resolve(requestedWorktree)
        let allowed = [targetRoot]
        try {
          const rawWt = await git(targetRoot, ['worktree', 'list', '--porcelain'])
          allowed = parseWorktrees(rawWt, targetRoot).map((w) => resolve(w.path))
        } catch {
          // fall back to main root only
        }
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
    '/api/changes/review',
    async (ctx) => {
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
      return deps.store.setChangeReview({
        changeKey,
        projectId,
        status: status as ChangeReviewStatus,
        note,
        updatedByEmail: ctx.user?.email ?? null,
        updatedByName: ctx.user?.name ?? null,
      })
    },
    { collaborator: true },
  )
}
