// API client for the universal Recent Changes feed, inline diffs, and async reviews.

export type ChangeReviewStatus = 'needs_review' | 'reviewed' | 'none'

export interface ChangeReview {
  change_key: string
  project_id: string
  status: ChangeReviewStatus
  note: string
  updated_by_email: string | null
  updated_by_name: string | null
  updated_at: string
}

export type ChangePrChecksState = 'pass' | 'fail' | 'pending' | 'unknown'

export interface ChangePrInfo {
  number: number
  url: string
  state: 'open' | 'merged' | 'closed'
  checks: ChangePrChecksState
}

export interface ChangeItem {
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
  session_id?: string | null
  session_name?: string | null
  pr?: ChangePrInfo | null
  review: ChangeReview | null
  reviewVersion?: string
}

export interface ChangesResponse {
  items: ChangeItem[]
  total: number
  filters: {
    projects: string[]
    authors: string[]
    hosts: string[]
  }
  localHost?: string
  offlinePeers?: string[]
}

export type CheckoutSummary = Pick<
  ChangeItem,
  | 'project_id'
  | 'host'
  | 'worktree_path'
  | 'branch'
  | 'insertions'
  | 'deletions'
>

export async function fetchCheckoutSummary(
  project: string,
  worktree: string,
  host: string | null,
  signal: AbortSignal,
): Promise<CheckoutSummary | null> {
  const params = new URLSearchParams({ project, worktree })
  if (host) params.set('host', host)
  const res = await fetch(`/api/changes/checkout?${params}`, { signal })
  if (!res.ok) return null
  const item = (await res.json()) as CheckoutSummary | null
  return item?.project_id === project &&
    item.worktree_path === worktree &&
    item.host &&
    (!host || item.host === host)
    ? item
    : null
}

export interface ChangesFetchResponse {
  fetched: string[]
  failed: { project_id: string; error: string }[]
}

export interface ChangeDiffResponse {
  project_id: string
  ref: string
  truncated: boolean
  bytes: number
  diff: string
}

export interface ChangesQuery {
  project?: string
  author?: string
  host?: string
  state?: 'all' | 'wip' | 'review' | 'reviewed' | 'committed'
  window?: '24h' | '7d' | '30d' | 'all'
  limit?: number
}

export async function fetchChanges(
  query: ChangesQuery = {},
  signal?: AbortSignal,
): Promise<ChangesResponse> {
  const params = new URLSearchParams()
  if (query.project) params.set('project', query.project)
  if (query.author) params.set('author', query.author)
  if (query.host) params.set('host', query.host)
  if (query.state && query.state !== 'all') params.set('state', query.state)
  if (query.window) params.set('window', query.window)
  if (query.limit) params.set('limit', String(query.limit))
  const qs = params.toString()
  const res = await fetch(`/api/changes${qs ? `?${qs}` : ''}`, { signal })
  if (!res.ok) throw new Error(`Could not load changes (${res.status})`)
  return (await res.json()) as ChangesResponse
}

export async function fetchChangeDiff(
  projectId: string,
  ref: string,
  worktree?: string | null,
  host?: string | null,
): Promise<ChangeDiffResponse> {
  const params = new URLSearchParams({ project: projectId, ref })
  if (worktree) params.set('worktree', worktree)
  if (host) params.set('host', host)
  const res = await fetch(`/api/changes/diff?${params}`)
  if (!res.ok) throw new Error(`Could not load diff (${res.status})`)
  return (await res.json()) as ChangeDiffResponse
}

export async function triggerChangesFetch(
  projectId?: string,
): Promise<ChangesFetchResponse> {
  const res = await fetch('/api/changes/fetch', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(projectId ? { project_id: projectId } : {}),
  })
  if (!res.ok) throw new Error(`Could not fetch git (${res.status})`)
  return (await res.json()) as ChangesFetchResponse
}

export async function saveChangeReview(input: {
  change_key: string
  project_id: string
  status: ChangeReviewStatus
  note?: string
}): Promise<ChangeReview> {
  const res = await fetch('/api/changes/review', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  })
  if (!res.ok) throw new Error(`Could not save review (${res.status})`)
  return (await res.json()) as ChangeReview
}
