'use client'

import {
  ChevronRight,
  Download,
  ExternalLink,
  FileDiff,
  RefreshCw,
} from 'lucide-react'
import Link from 'next/link'
import { useCallback, useEffect, useState } from 'react'
import {
  type ChangeDiffResponse,
  type ChangeItem,
  type ChangeReviewStatus,
  type ChangesQuery,
  type ChangesResponse,
  fetchChangeDiff,
  fetchChanges,
  saveChangeReview,
  triggerChangesFetch,
} from '@/lib/api/changes'

const STATE_OPTIONS: {
  id: NonNullable<ChangesQuery['state']>
  label: string
}[] = [
  { id: 'all', label: 'All' },
  { id: 'wip', label: 'WIP' },
  { id: 'review', label: 'Needs review' },
  { id: 'committed', label: 'Committed' },
]

const WINDOW_OPTIONS: {
  id: NonNullable<ChangesQuery['window']>
  label: string
}[] = [
  { id: '24h', label: '24h' },
  { id: '7d', label: '7d' },
  { id: '30d', label: '30d' },
]

function shortTime(iso: string): string {
  const diffMs = Math.max(0, Date.now() - Date.parse(iso))
  const mins = Math.floor(diffMs / 60_000)
  if (mins < 1) return 'now'
  if (mins < 60) return `${mins}m`
  const hours = Math.floor(mins / 60)
  if (hours < 24) return `${hours}h`
  return `${Math.floor(hours / 24)}d`
}

export interface ChangesViewProps {
  initialProject?: string
  /** Optional session/checkout scope when docked beside a session. */
  scopeProject?: string | null
  scopeHost?: string | null
  scopeBranch?: string | null
  /** Show a subtle "All changes ›" link to /changes (used inside the docked Workbench). */
  showAllChangesLink?: boolean
  /** Optional navigation handler for "All changes ›" (e.g. FrameContext.open). */
  onOpenAllChanges?: (href: string) => void
}

export function ChangesView({
  initialProject = '',
  scopeProject,
  scopeHost,
  scopeBranch,
  showAllChangesLink = false,
  onOpenAllChanges,
}: ChangesViewProps) {
  const [project, setProject] = useState(scopeProject ?? initialProject)
  const [host, setHost] = useState(scopeHost ?? '')
  const [branchFilter, setBranchFilter] = useState(scopeBranch ?? '')
  const [stateFilter, setStateFilter] =
    useState<NonNullable<ChangesQuery['state']>>('all')
  const [windowFilter, setWindowFilter] =
    useState<NonNullable<ChangesQuery['window']>>('7d')
  const [data, setData] = useState<ChangesResponse | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [fetchingGit, setFetchingGit] = useState(false)
  const [fetchError, setFetchError] = useState<string | null>(null)

  const [openKey, setOpenKey] = useState<string | null>(null)
  const [diffs, setDiffs] = useState<Record<string, ChangeDiffResponse>>({})
  const [diffLoading, setDiffLoading] = useState<string | null>(null)
  const [diffError, setDiffError] = useState<Record<string, string>>({})
  const [savingKey, setSavingKey] = useState<string | null>(null)

  // Keep docked scope in sync when switching active sessions or checkouts.
  useEffect(() => {
    if (scopeProject !== undefined) setProject(scopeProject ?? '')
  }, [scopeProject])
  useEffect(() => {
    if (scopeHost !== undefined) setHost(scopeHost ?? '')
  }, [scopeHost])
  useEffect(() => {
    if (scopeBranch !== undefined) setBranchFilter(scopeBranch ?? '')
  }, [scopeBranch])

  const load = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      const result = await fetchChanges({
        project: project || undefined,
        host: host || undefined,
        state: stateFilter,
        window: windowFilter,
      })
      setData(result)
    } catch (err) {
      setError((err as Error).message || 'Could not load changes')
    } finally {
      setLoading(false)
    }
  }, [project, host, stateFilter, windowFilter])

  useEffect(() => {
    void load()
  }, [load])

  const handleFetchGit = async () => {
    setFetchingGit(true)
    setFetchError(null)
    try {
      const result = await triggerChangesFetch(project || undefined)
      if (result.failed.length > 0) {
        setFetchError(
          `Fetch failed for ${result.failed.map((f) => f.project_id).join(', ')}`,
        )
      }
      await load()
    } catch (err) {
      setFetchError((err as Error).message || 'Could not fetch git')
    } finally {
      setFetchingGit(false)
    }
  }

  const toggleDiff = async (item: ChangeItem) => {
    const key = item.change_key
    if (openKey === key) {
      setOpenKey(null)
      return
    }
    setOpenKey(key)
    if (diffs[key]) return
    setDiffLoading(key)
    setDiffError((prev) => {
      const next = { ...prev }
      delete next[key]
      return next
    })
    try {
      const ref = item.kind === 'wip' ? 'wip' : (item.sha ?? 'wip')
      const res = await fetchChangeDiff(
        item.project_id,
        ref,
        item.kind === 'wip' ? item.worktree_path : undefined,
        item.host,
      )
      setDiffs((prev) => ({ ...prev, [key]: res }))
    } catch (err) {
      setDiffError((prev) => ({
        ...prev,
        [key]: (err as Error).message || 'Could not load diff',
      }))
    } finally {
      setDiffLoading((cur) => (cur === key ? null : cur))
    }
  }

  const updateReview = async (item: ChangeItem, status: ChangeReviewStatus) => {
    setSavingKey(item.change_key)
    try {
      const saved = await saveChangeReview({
        change_key: item.change_key,
        project_id: item.project_id,
        status,
      })
      setData((prev) =>
        prev
          ? {
              ...prev,
              items: prev.items.map((row) =>
                row.change_key === item.change_key
                  ? { ...row, review: saved }
                  : row,
              ),
            }
          : prev,
      )
    } finally {
      setSavingKey((cur) => (cur === item.change_key ? null : cur))
    }
  }

  const rawItems = data?.items ?? []
  const items = branchFilter
    ? rawItems.filter((item) => item.branch === branchFilter)
    : rawItems
  const projects = data?.filters.projects ?? []
  const hosts = data?.filters.hosts ?? []
  const allChangesHref = project
    ? `/changes?project=${encodeURIComponent(project)}`
    : '/changes'

  return (
    <div
      className="flex h-full min-h-0 flex-col overflow-hidden"
      style={{ backgroundColor: 'var(--rim)', color: 'var(--bone)' }}
    >
      <div
        className="flex flex-wrap items-center gap-2 px-3 py-2"
        style={{ borderBottom: '1px solid var(--frame-edge)' }}
      >
        <label className="sr-only" htmlFor="changes-project-filter">
          Project
        </label>
        <select
          id="changes-project-filter"
          aria-label="Project"
          value={project}
          onChange={(e) => setProject(e.target.value)}
          className="rounded px-2 py-1 text-xs"
          style={{
            backgroundColor: 'var(--ink)',
            color: 'var(--bone)',
            border: '1px solid var(--frame-edge)',
          }}
        >
          <option value="">All projects</option>
          {projects.map((id) => (
            <option key={id} value={id}>
              {id}
            </option>
          ))}
        </select>

        {hosts.length > 1 && (
          <>
            <label className="sr-only" htmlFor="changes-host-filter">
              Host
            </label>
            <select
              id="changes-host-filter"
              aria-label="Host"
              value={host}
              onChange={(e) => setHost(e.target.value)}
              className="rounded px-2 py-1 text-xs"
              style={{
                backgroundColor: 'var(--ink)',
                color: 'var(--bone)',
                border: '1px solid var(--frame-edge)',
              }}
            >
              <option value="">All hosts</option>
              {hosts.map((name) => (
                <option key={name} value={name}>
                  {name}
                </option>
              ))}
            </select>
          </>
        )}

        <div
          className="flex flex-wrap items-center gap-1"
          role="group"
          aria-label="Change state"
        >
          {STATE_OPTIONS.map((opt) => {
            const active = stateFilter === opt.id
            return (
              <button
                key={opt.id}
                type="button"
                aria-pressed={active}
                onClick={() => setStateFilter(opt.id)}
                className="rounded px-2 py-1 text-xs"
                style={{
                  backgroundColor: active
                    ? 'var(--beacon-tint)'
                    : 'var(--paper)',
                  color: active ? 'var(--lantern)' : 'var(--mist)',
                  border: '1px solid var(--frame-edge)',
                }}
              >
                {opt.label}
              </button>
            )
          })}
        </div>

        <div
          className="flex items-center gap-1"
          role="group"
          aria-label="Time window"
        >
          {WINDOW_OPTIONS.map((opt) => {
            const active = windowFilter === opt.id
            return (
              <button
                key={opt.id}
                type="button"
                aria-pressed={active}
                onClick={() => setWindowFilter(opt.id)}
                className="rounded px-2 py-1 text-xs"
                style={{
                  backgroundColor: active
                    ? 'var(--beacon-tint)'
                    : 'var(--paper)',
                  color: active ? 'var(--lantern)' : 'var(--mist)',
                  border: '1px solid var(--frame-edge)',
                }}
              >
                {opt.label}
              </button>
            )
          })}
        </div>

        {branchFilter && (
          <button
            type="button"
            onClick={() => setBranchFilter('')}
            title="Show all branches"
            className="inline-flex items-center gap-1 rounded px-2 py-1 font-mono text-xs"
            style={{
              backgroundColor: 'var(--beacon-tint)',
              color: 'var(--lantern)',
              border: '1px solid var(--frame-edge)',
            }}
          >
            {branchFilter} ×
          </button>
        )}

        <div className="ml-auto flex items-center gap-1.5">
          {showAllChangesLink && (
            <Link
              href={allChangesHref}
              onClick={(event) => {
                if (!onOpenAllChanges) return
                event.preventDefault()
                onOpenAllChanges(allChangesHref)
              }}
              className="inline-flex items-center gap-0.5 rounded px-2 py-1 text-xs"
              style={{ color: 'var(--lantern)' }}
            >
              All changes
              <ChevronRight className="h-3.5 w-3.5" aria-hidden="true" />
            </Link>
          )}
          <button
            type="button"
            disabled={fetchingGit}
            onClick={() => void handleFetchGit()}
            aria-label="Fetch git"
            className="inline-flex items-center gap-1 rounded px-2 py-1 text-xs disabled:opacity-50"
            style={{
              backgroundColor: 'var(--paper)',
              color: 'var(--mist)',
              border: '1px solid var(--frame-edge)',
            }}
          >
            <Download className="h-3.5 w-3.5" />
            {fetchingGit ? 'Fetching…' : 'Fetch git'}
          </button>

          <button
            type="button"
            onClick={() => void load()}
            aria-label="Refresh changes"
            className="inline-flex items-center gap-1 rounded px-2 py-1 text-xs"
            style={{
              backgroundColor: 'var(--paper)',
              color: 'var(--bone)',
              border: '1px solid var(--frame-edge)',
            }}
          >
            <RefreshCw className="h-3.5 w-3.5" />
            Refresh
          </button>
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto p-3">
        {fetchError && (
          <div
            className="mb-2 flex items-center justify-between gap-2 rounded p-2 text-xs"
            style={{
              backgroundColor: 'var(--paper)',
              border: '1px solid var(--ember)',
            }}
          >
            <span>{fetchError}</span>
            <button
              type="button"
              onClick={() => setFetchError(null)}
              className="rounded px-1.5 py-0.5 text-xs"
              style={{ color: 'var(--mist)' }}
            >
              Dismiss
            </button>
          </div>
        )}
        {loading && !data && (
          <p className="text-xs" style={{ color: 'var(--mist)' }}>
            Loading changes…
          </p>
        )}

        {error && (
          <div
            className="flex items-center justify-between gap-2 rounded p-3 text-xs"
            style={{
              backgroundColor: 'var(--paper)',
              border: '1px solid var(--ember)',
            }}
          >
            <span>{error}</span>
            <button
              type="button"
              onClick={() => void load()}
              className="lantern-btn small primary"
            >
              Retry
            </button>
          </div>
        )}

        {!loading && !error && items.length === 0 && (
          <div
            className="flex flex-wrap items-center gap-2 text-xs"
            style={{ color: 'var(--mist)' }}
          >
            <p>
              {branchFilter && rawItems.length > 0
                ? `No changes on ${branchFilter} in this window.`
                : 'No changes match these filters.'}
            </p>
            {branchFilter && rawItems.length > 0 && (
              <button
                type="button"
                onClick={() => setBranchFilter('')}
                className="lantern-btn small"
              >
                Show all branches ({rawItems.length})
              </button>
            )}
          </div>
        )}

        <ul className="space-y-2">
          {items.map((item) => {
            const isOpen = openKey === item.change_key
            const diff = diffs[item.change_key]
            const reviewStatus = item.review?.status ?? 'none'
            return (
              <li
                key={item.change_key}
                className="rounded p-2.5"
                style={{
                  backgroundColor: 'var(--ink)',
                  border: '1px solid var(--frame-edge)',
                }}
              >
                <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                  <span
                    className="rounded px-1.5 py-0.5 font-medium"
                    style={{
                      backgroundColor: 'var(--paper)',
                      color: 'var(--bone)',
                    }}
                  >
                    {item.project_name}
                  </span>
                  {item.branch && (
                    <span
                      className="rounded px-1.5 py-0.5 font-mono"
                      style={{
                        backgroundColor: 'var(--paper)',
                        color: 'var(--mist)',
                      }}
                    >
                      {item.branch}
                    </span>
                  )}
                  <span style={{ color: 'var(--mist)' }}>{item.host}</span>
                  {item.kind === 'wip' && (
                    <span
                      className="rounded px-1.5 py-0.5"
                      style={{
                        backgroundColor: 'var(--beacon-tint)',
                        color: 'var(--lantern)',
                      }}
                    >
                      WIP
                    </span>
                  )}
                  {reviewStatus === 'needs_review' && (
                    <span
                      className="rounded px-1.5 py-0.5"
                      style={{
                        backgroundColor: 'var(--beacon-tint)',
                        color: 'var(--lantern)',
                      }}
                    >
                      Review
                    </span>
                  )}
                  {reviewStatus === 'reviewed' && (
                    <span
                      className="rounded px-1.5 py-0.5"
                      style={{
                        backgroundColor: 'var(--paper)',
                        color: 'var(--jade)',
                      }}
                    >
                      Reviewed
                    </span>
                  )}
                  <span
                    className="ml-auto font-mono"
                    style={{ color: 'var(--mist)' }}
                  >
                    +{item.insertions} / -{item.deletions} ·{' '}
                    {shortTime(item.at)}
                  </span>
                </div>

                <p className="mt-1.5 text-sm leading-snug">{item.subject}</p>

                <div
                  className="mt-2 flex flex-wrap items-center gap-2 text-xs"
                  style={{ color: 'var(--mist)' }}
                >
                  <span>{item.author_name}</span>
                  {item.sha && (
                    <span className="font-mono">{item.sha.slice(0, 7)}</span>
                  )}
                  {item.preview_url && (
                    <a
                      href={item.preview_url}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center gap-1 underline"
                      style={{ color: 'var(--lantern)' }}
                    >
                      Preview
                      <ExternalLink className="h-3 w-3" />
                    </a>
                  )}
                  <div className="ml-auto flex flex-wrap items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => void toggleDiff(item)}
                      className="inline-flex items-center gap-1 rounded px-2 py-0.5 text-xs"
                      style={{
                        backgroundColor: 'var(--paper)',
                        color: 'var(--bone)',
                        border: '1px solid var(--frame-edge)',
                      }}
                    >
                      <FileDiff className="h-3 w-3" />
                      {isOpen ? 'Hide diff' : 'Diff'}
                    </button>
                    {reviewStatus !== 'needs_review' ? (
                      <button
                        type="button"
                        disabled={savingKey === item.change_key}
                        onClick={() => void updateReview(item, 'needs_review')}
                        className="rounded px-2 py-0.5 text-xs"
                        style={{
                          backgroundColor: 'var(--paper)',
                          color: 'var(--lantern)',
                          border: '1px solid var(--frame-edge)',
                        }}
                      >
                        Request review
                      </button>
                    ) : (
                      <button
                        type="button"
                        disabled={savingKey === item.change_key}
                        onClick={() => void updateReview(item, 'reviewed')}
                        className="rounded px-2 py-0.5 text-xs"
                        style={{
                          backgroundColor: 'var(--paper)',
                          color: 'var(--jade)',
                          border: '1px solid var(--frame-edge)',
                        }}
                      >
                        Mark reviewed
                      </button>
                    )}
                  </div>
                </div>

                {item.review?.note && (
                  <p
                    className="mt-1.5 rounded px-2 py-1 text-xs"
                    style={{
                      backgroundColor: 'var(--paper)',
                      color: 'var(--bone)',
                    }}
                  >
                    {item.review.note}
                  </p>
                )}

                {isOpen && (
                  <div className="mt-2">
                    {diffLoading === item.change_key && (
                      <p className="text-xs" style={{ color: 'var(--mist)' }}>
                        Loading diff…
                      </p>
                    )}
                    {diffError[item.change_key] && (
                      <p className="text-xs" style={{ color: 'var(--ember)' }}>
                        {diffError[item.change_key]}
                      </p>
                    )}
                    {diff && (
                      <pre
                        className="max-h-96 overflow-auto rounded p-2 font-mono text-[11px] leading-relaxed"
                        style={{
                          backgroundColor: 'var(--rim)',
                          color: 'var(--bone)',
                          border: '1px solid var(--frame-edge)',
                        }}
                      >
                        {diff.diff || '(empty diff)'}
                      </pre>
                    )}
                  </div>
                )}
              </li>
            )
          })}
        </ul>
      </div>
    </div>
  )
}
