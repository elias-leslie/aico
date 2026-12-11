'use client'

import {
  Check,
  ChevronRight,
  Download,
  ExternalLink,
  FileDiff,
  GitPullRequest,
  Globe,
  Play,
  RefreshCw,
  X,
} from 'lucide-react'
import Link from 'next/link'
import { type FormEvent, useEffect, useState } from 'react'
import { useFrame } from '@/components/frame/FrameContext'
import {
  type ChangeDiffResponse,
  type ChangeItem,
  type ChangePrInfo,
  type ChangeReviewStatus,
  type ChangesQuery,
  type ChangesResponse,
  fetchChangeDiff,
  fetchChanges,
  saveChangeReview,
  triggerChangesFetch,
} from '@/lib/api/changes'
import { retryAuthSession, useAuthSession } from '@/lib/hooks/use-auth-session'
import { HelpTip } from '../ui/HelpTip'
import styles from './ChangesView.module.css'
import { DiffViewer } from './DiffViewer'

const STATE_OPTIONS: {
  id: NonNullable<ChangesQuery['state']>
  label: string
}[] = [
  { id: 'all', label: 'All' },
  { id: 'wip', label: 'Uncommitted' },
  { id: 'review', label: 'Needs review' },
  { id: 'reviewed', label: 'Reviewed' },
  { id: 'committed', label: 'Commits' },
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

function prChecksClass(checks: ChangePrInfo['checks']): string {
  switch (checks) {
    case 'pass':
      return styles.prDotPass
    case 'fail':
      return styles.prDotFail
    case 'pending':
      return styles.prDotPending
    default:
      return styles.prDotUnknown
  }
}

const checksLabel = {
  pass: 'Checks passed',
  fail: 'Checks failed',
  pending: 'Checks pending',
  unknown: 'Checks unknown',
} as const

function InlineEdits({
  item,
  cache,
}: {
  item: ChangeItem
  cache: Map<string, ChangeDiffResponse>
}) {
  const key = item.change_key
  const ref = item.kind === 'wip' ? 'wip' : item.sha
  const path = item.kind === 'wip' ? item.worktree_path : undefined
  const [diff, setDiff] = useState(() => cache.get(key))
  const [error, setError] = useState('')
  useEffect(() => {
    if (!ref || diff) return
    let active = true
    void fetchChangeDiff(item.project_id, ref, path, item.host)
      .then((result) => {
        if (!active) return
        if (ref !== 'wip') cache.set(key, result)
        setDiff(result)
      })
      .catch((err) => {
        if (active) setError(err.message || 'Could not load edits')
      })
    return () => {
      active = false
    }
  }, [cache, diff, key, ref, path, item.host, item.project_id])
  if (error || !ref)
    return (
      <p className={styles.errorBanner} role="alert">
        {error || 'Missing commit ID.'}
      </p>
    )
  return diff ? (
    <DiffViewer {...diff} />
  ) : (
    <p className={styles.quiet}>Loading edits…</p>
  )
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

interface PendingReviewDraft {
  changeKey: string
  status: ChangeReviewStatus
  note: string
}

export function ChangesView(props: ChangesViewProps) {
  const { isCollaborator, permissions, status } = useAuthSession()
  if (status === 'checking')
    return <p className={styles.quiet}>Checking access…</p>
  if (status === 'failed')
    return (
      <p role="alert" className={styles.errorBanner}>
        Couldn’t check access.{' '}
        <button type="button" className={styles.btn} onClick={retryAuthSession}>
          Retry
        </button>
      </p>
    )
  if (isCollaborator && !permissions?.viewChanges)
    return <p className={styles.quiet}>Ask the owner for View changes.</p>
  return (
    <ChangesList
      key={JSON.stringify([
        props.scopeProject,
        props.scopeHost,
        props.scopeBranch,
        props.initialProject,
      ])}
      {...props}
      canReview={!isCollaborator || !!permissions?.reviewChanges}
    />
  )
}

function ChangesList({
  canReview,
  initialProject = '',
  scopeProject,
  scopeHost,
  scopeBranch,
  showAllChangesLink = false,
  onOpenAllChanges,
}: ChangesViewProps & { canReview: boolean }) {
  const frame = useFrame()
  const [project, setProject] = useState(scopeProject ?? initialProject)
  const [author, setAuthor] = useState('')
  const [host, setHost] = useState(scopeHost ?? '')
  const [branchFilter, setBranchFilter] = useState(scopeBranch ?? '')
  const [stateFilter, setStateFilter] =
    useState<NonNullable<ChangesQuery['state']>>('all')
  const [windowFilter, setWindowFilter] =
    useState<NonNullable<ChangesQuery['window']>>('7d')
  const [data, setData] = useState<
    (ChangesResponse & { version: number }) | null
  >(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [fetchingGit, setFetchingGit] = useState(false)
  const [fetchError, setFetchError] = useState<string | null>(null)

  const [openKey, setOpenKey] = useState<string | null>(null)
  const [cache] = useState(() => new Map<string, ChangeDiffResponse>())
  const [filtersOpen, setFiltersOpen] = useState(false)
  const [savedKey, setSavedKey] = useState<string | null>(null)
  const [version, refresh] = useState(0)
  const [savingKey, setSavingKey] = useState<string | null>(null)
  const [reviewError, setReviewError] = useState<string | null>(null)
  const [draft, setDraft] = useState<PendingReviewDraft | null>(null)

  const reload = () => refresh((n) => n + 1)
  useEffect(() => {
    const request = new AbortController()
    const load = async () => {
      setSavedKey(null)
      setLoading(true)
      setError(null)
      try {
        const result = await fetchChanges(
          {
            project: project || undefined,
            author: author || undefined,
            host: host || undefined,
            state: stateFilter,
            window: windowFilter,
          },
          request.signal,
        )
        if (!request.signal.aborted) setData({ ...result, version })
      } catch (err) {
        if (!request.signal.aborted)
          setError((err as Error).message || 'Could not load changes')
      } finally {
        if (!request.signal.aborted) setLoading(false)
      }
    }
    void load()
    return () => request.abort()
  }, [project, author, host, stateFilter, windowFilter, version])

  const handleFetchGit = async () => {
    setFetchingGit(true)
    setFetchError(null)
    try {
      const result = await triggerChangesFetch(project || undefined)
      if (result.failed.length > 0) {
        setFetchError(
          `Fetch failed for ${result.failed.map((f) => `${f.project_id} (${f.error})`).join(', ')}`,
        )
      }
      reload()
    } catch (err) {
      setFetchError((err as Error).message || 'Could not fetch git')
    } finally {
      setFetchingGit(false)
    }
  }

  const startReviewNote = (item: ChangeItem, status: ChangeReviewStatus) => {
    setReviewError(null)
    setDraft({
      changeKey: item.change_key,
      status,
      note: item.review?.note ?? '',
    })
  }

  const submitReview = async (
    item: ChangeItem,
    status: ChangeReviewStatus,
    note: string,
  ) => {
    setSavingKey(item.change_key)
    setReviewError(null)
    try {
      const saved = await saveChangeReview({
        change_key: item.change_key,
        project_id: item.project_id,
        status,
        note: note.trim(),
      })
      setSavedKey(item.change_key)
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
      setDraft((cur) => (cur?.changeKey === item.change_key ? null : cur))
    } catch (err) {
      setReviewError((err as Error).message || 'Could not save review')
    } finally {
      setSavingKey((cur) => (cur === item.change_key ? null : cur))
    }
  }

  const handleDraftSubmit = (event: FormEvent, item: ChangeItem) => {
    event.preventDefault()
    if (!draft || draft.changeKey !== item.change_key) return
    void submitReview(item, draft.status, draft.note)
  }

  const rawItems = data?.items ?? []
  const items = branchFilter
    ? rawItems.filter((item) => item.branch === branchFilter)
    : rawItems
  const projects = data?.filters.projects ?? []
  const authors = data?.filters.authors ?? []
  const hosts = data?.filters.hosts ?? []
  const offlinePeers = data?.offlinePeers ?? []
  const offlineSet = new Set(offlinePeers.map((h) => h.toLowerCase()))
  const allHosts = [
    ...new Set([...hosts, ...(host ? [host] : []), ...offlinePeers]),
  ].sort()

  const extraFilters = [
    author,
    host,
    windowFilter !== '7d' && windowFilter,
    ['reviewed', 'committed'].includes(stateFilter) &&
      STATE_OPTIONS.find((opt) => opt.id === stateFilter)?.label,
  ].filter(Boolean)
  const branches = [
    ...new Set(rawItems.flatMap((item) => (item.branch ? [item.branch] : []))),
  ]
  const projectName =
    rawItems.find((item) => item.project_id === project)?.project_name ??
    project
  const clearFilters = () => {
    setAuthor('')
    setHost('')
    setBranchFilter('')
    setStateFilter('all')
    setWindowFilter('7d')
  }

  const allChangesHref = project
    ? `/changes?project=${encodeURIComponent(project)}`
    : '/changes'

  return (
    <div className={styles.root}>
      <div className={styles.toolbar}>
        <label className={styles.srOnly} htmlFor="changes-project-filter">
          Project
        </label>
        <select
          id="changes-project-filter"
          aria-label="Project"
          value={project}
          onChange={(e) => {
            setHost('')
            setProject(e.target.value)
            setBranchFilter('')
          }}
          className={`${styles.select} ${project ? styles.selectActive : ''}`}
        >
          <option value="">All projects</option>
          {[...new Set([...projects, ...(project ? [project] : [])])].map(
            (id) => (
              <option key={id} value={id}>
                {id}
              </option>
            ),
          )}
        </select>

        <div className={styles.seg} role="group" aria-label="Change state">
          {STATE_OPTIONS.filter(
            (opt) => opt.id === 'review' || opt.id === 'wip',
          ).map((opt) => {
            const active = stateFilter === opt.id
            return (
              <button
                key={opt.id}
                type="button"
                aria-pressed={active}
                onClick={() => setStateFilter(active ? 'all' : opt.id)}
                className={`${styles.segBtn} ${active ? styles.segBtnActive : ''}`}
              >
                {opt.label}
              </button>
            )
          })}
        </div>

        <HelpTip label="About Git changes">
          A commit is a saved snapshot. A branch is a named line of work. A
          worktree is a separate folder for working on a branch. Live edits
          appear in every date range.
        </HelpTip>
        <button
          className={styles.btn}
          type="button"
          aria-expanded={filtersOpen}
          onClick={() => setFiltersOpen((v) => !v)}
        >
          Filters ({extraFilters.length})
        </button>
        {!filtersOpen && extraFilters.length > 0 && (
          <span className={styles.quiet}>{extraFilters.join(' · ')}</span>
        )}
        {filtersOpen && (
          <div className={styles.filters}>
            <label className={styles.srOnly} htmlFor="changes-author-filter">
              Author
            </label>
            <select
              id="changes-author-filter"
              aria-label="Author"
              value={author}
              onChange={(e) => setAuthor(e.target.value)}
              className={`${styles.select} ${author ? styles.selectActive : ''}`}
            >
              <option value="">Everyone</option>
              {authors.map((name) => (
                <option key={name} value={name}>
                  {name}
                </option>
              ))}
            </select>

            {(allHosts.length > 0 || host) && (
              <>
                <label className={styles.srOnly} htmlFor="changes-host-filter">
                  Machine
                </label>
                <select
                  id="changes-host-filter"
                  aria-label="Machine"
                  value={host}
                  onChange={(e) => setHost(e.target.value)}
                  className={`${styles.select} ${host ? styles.selectActive : ''}`}
                >
                  <option value="">All machines</option>
                  {allHosts.map((name) => (
                    <option key={name} value={name}>
                      {name}
                    </option>
                  ))}
                </select>
              </>
            )}

            <select
              className={styles.select}
              aria-label="Change state"
              value={stateFilter}
              onChange={(e) =>
                setStateFilter(e.target.value as typeof stateFilter)
              }
            >
              {STATE_OPTIONS.map((opt) => (
                <option key={opt.id} value={opt.id}>
                  {opt.label}
                </option>
              ))}
            </select>
            <div className={styles.seg} role="group" aria-label="Time window">
              {WINDOW_OPTIONS.map((opt) => {
                const active = windowFilter === opt.id
                return (
                  <button
                    key={opt.id}
                    type="button"
                    aria-pressed={active}
                    onClick={() => setWindowFilter(opt.id)}
                    className={`${styles.segBtn} ${active ? styles.segBtnActive : ''}`}
                  >
                    {opt.label}
                  </button>
                )
              })}
            </div>

            {allHosts.length > 1 && (
              <div className={styles.hostBar} aria-label="Host filter pills">
                {allHosts.map((h) => {
                  const isOff = offlineSet.has(h.toLowerCase())
                  const selected = host.toLowerCase() === h.toLowerCase()
                  return (
                    <button
                      key={h}
                      type="button"
                      aria-pressed={selected}
                      title={
                        isOff
                          ? `${h} is unreachable`
                          : `${h} · filter changes on this host`
                      }
                      onClick={() => setHost(selected ? '' : h)}
                      className={`${styles.hostPill} ${selected ? styles.hostPillSelected : ''} ${isOff ? styles.hostPillOff : ''}`}
                    >
                      <span
                        className={`${styles.powerDot} ${isOff ? styles.powerDotOff : ''}`}
                        aria-hidden="true"
                      />
                      <span>{h}</span>
                      {isOff && (
                        <span className={styles.offTag}>unreachable</span>
                      )}
                    </button>
                  )
                })}
              </div>
            )}
          </div>
        )}
        {!branchFilter && (scopeProject || branches.length > 1) && (
          <select
            className={styles.select}
            aria-label="Choose branch"
            value=""
            onChange={(e) => setBranchFilter(e.target.value)}
          >
            <option value="">Choose branch</option>
            {branches.map((branch) => (
              <option key={branch}>{branch}</option>
            ))}
          </select>
        )}
        {branchFilter && (
          <button
            type="button"
            onClick={() => setBranchFilter('')}
            title="Show all branches"
            className={styles.branchChip}
          >
            <span>{branchFilter}</span>
            <X size={11} aria-hidden="true" />
          </button>
        )}

        {(extraFilters.length > 0 || branchFilter || stateFilter !== 'all') && (
          <button
            type="button"
            onClick={clearFilters}
            className={`${styles.btn} ${styles.btnGhost}`}
          >
            <X size={12} aria-hidden="true" />
            Clear filters
          </button>
        )}

        <div className={styles.toolbarActions}>
          {showAllChangesLink && (
            <Link
              href={allChangesHref}
              onClick={(event) => {
                if (!onOpenAllChanges) return
                event.preventDefault()
                onOpenAllChanges(allChangesHref)
              }}
              className={styles.allLink}
            >
              {project ? `All changes for ${projectName}` : 'All changes'}
              <ChevronRight size={14} aria-hidden="true" />
            </Link>
          )}
          <button
            type="button"
            disabled={fetchingGit}
            onClick={() => void handleFetchGit()}
            className={styles.btn}
          >
            <Download size={13} aria-hidden="true" />
            {fetchingGit
              ? 'Fetching…'
              : project
                ? 'Fetch updates'
                : 'Fetch all projects'}
          </button>

          <button type="button" onClick={reload} className={styles.btn}>
            <RefreshCw size={13} aria-hidden="true" />
            Refresh list
          </button>
          <HelpTip label="About fetching and refreshing">
            Fetch checks remote branches for{' '}
            {project || 'all accessible local projects'} on this hub with{' '}
            <code>git fetch --all --prune</code>. It leaves your working files
            alone. Refresh reads the list again.
          </HelpTip>
        </div>
      </div>

      <div className={styles.scrollArea}>
        <div className={styles.inner}>
          {!canReview && (
            <p className={styles.quiet}>
              You can view changes. Ask the owner for Review changes to save a
              review.
            </p>
          )}
          {offlinePeers.length > 0 && (
            <div className={styles.offlineBanner} role="status">
              <span
                className={`${styles.powerDot} ${styles.powerDotOff}`}
                aria-hidden="true"
              />
              <span>
                Can’t reach {offlinePeers.join(', ')}.{' '}
                {offlinePeers.length === 1 ? 'Its' : 'Their'} latest local edits
                may be missing.{' '}
                {items.some((i) => i.review) && 'Showing saved reviews.'}
              </span>
            </div>
          )}

          {fetchError && (
            <div className={styles.errorBanner} role="alert">
              <span>{fetchError}</span>
              <button
                type="button"
                onClick={() => setFetchError(null)}
                className={`${styles.btn} ${styles.btnGhost}`}
              >
                Dismiss
              </button>
            </div>
          )}

          {reviewError && (
            <div className={styles.errorBanner} role="alert">
              <span>{reviewError}</span>
              <button
                type="button"
                onClick={() => setReviewError(null)}
                className={`${styles.btn} ${styles.btnGhost}`}
              >
                Dismiss
              </button>
            </div>
          )}

          {loading && (
            <p className={styles.quiet}>
              {data ? 'Refreshing changes…' : 'Loading changes…'}
            </p>
          )}

          {error && (
            <div className={styles.errorBanner} role="alert">
              <span>
                {error}
                {data && ' · Showing the previous list.'}
              </span>
              <button
                type="button"
                onClick={reload}
                className={`${styles.btn} ${styles.btnAmber}`}
              >
                Retry
              </button>
            </div>
          )}

          {!loading && !error && items.length === 0 && (
            <div className={styles.empty}>
              <FileDiff size={20} aria-hidden="true" />
              <span>
                {branchFilter && rawItems.length > 0
                  ? `No changes on ${branchFilter} in this window.`
                  : 'No changes match these filters.'}
              </span>
              {branchFilter && rawItems.length > 0 && (
                <button
                  type="button"
                  onClick={() => setBranchFilter('')}
                  className={styles.btn}
                >
                  Show all branches ({rawItems.length})
                </button>
              )}
            </div>
          )}

          <ul className={styles.list}>
            {items.map((item) => {
              const isOpen = openKey === item.change_key
              const live = item.kind === 'wip'
              const reviewStatus = item.review?.status ?? 'none'
              const isHostOff = offlineSet.has(item.host.toLowerCase())
              const isDrafting =
                canReview && draft?.changeKey === item.change_key
              const sessionHref = item.session_id
                ? `/?session=${encodeURIComponent(item.session_id)}`
                : null

              return (
                <li
                  key={item.change_key}
                  className={`${styles.card} ${reviewStatus === 'reviewed' ? styles.cardReviewed : ''}`}
                >
                  <div className={styles.cardTop}>
                    <span className={`${styles.chip} ${styles.chipBone}`}>
                      {item.project_name}
                    </span>
                    {item.branch && (
                      <span className={`${styles.chip} ${styles.chipMono}`}>
                        {item.branch}
                      </span>
                    )}
                    <span
                      className={styles.hostMeta}
                      title={
                        isHostOff ? `${item.host} is unreachable` : item.host
                      }
                    >
                      <span
                        className={`${styles.powerDot} ${isHostOff ? styles.powerDotOff : ''}`}
                        aria-hidden="true"
                      />
                      <span>
                        {live
                          ? `On ${item.host} · checked ${new Date(item.at).toLocaleTimeString()}`
                          : item.host}
                      </span>
                      {isHostOff && (
                        <span className={styles.offTag}>unreachable</span>
                      )}
                    </span>
                    {item.kind === 'wip' && (
                      <span
                        className={`${styles.chip} ${styles.chipBeacon}`}
                        title="Uncommitted work in the working tree"
                      >
                        Uncommitted
                      </span>
                    )}
                    {reviewStatus === 'needs_review' && (
                      <span className={`${styles.chip} ${styles.chipBeacon}`}>
                        Needs review
                      </span>
                    )}
                    {reviewStatus === 'reviewed' && (
                      <span className={`${styles.chip} ${styles.chipJade}`}>
                        {live
                          ? 'Reviewed earlier · live edits may have changed'
                          : 'Reviewed'}
                      </span>
                    )}
                    {savedKey === item.change_key && (
                      <span role="status">Saved on this hub</span>
                    )}
                    {item.pr?.url && (
                      <a
                        href={item.pr.url}
                        target="_blank"
                        rel="noopener noreferrer"
                        className={styles.prBadge}
                        title={`Open pull request on GitHub · ${item.pr.state}`}
                      >
                        <GitPullRequest size={11} aria-hidden="true" />
                        <span>
                          PR #{item.pr.number} · {checksLabel[item.pr.checks]} ↗
                        </span>
                        <span
                          className={`${styles.prDot} ${prChecksClass(item.pr.checks)}`}
                          aria-hidden="true"
                        />
                      </a>
                    )}
                    <span className={styles.stat}>
                      <span className={styles.addStat}>+{item.insertions}</span>{' '}
                      <span className={styles.delStat}>−{item.deletions}</span>{' '}
                      {!live && ` · ${shortTime(item.at)}`}
                    </span>
                  </div>

                  <p className={styles.subject}>{item.subject}</p>

                  {(item.worktree_path || item.sha) && (
                    <details className={styles.quiet}>
                      <summary>Details</summary>
                      <code>{item.worktree_path}</code> <code>{item.sha}</code>
                    </details>
                  )}
                  <div className={styles.cardFooter}>
                    {!live && (
                      <span className={styles.author}>{item.author_name}</span>
                    )}
                    {item.sha && (
                      <span className={styles.sha}>{item.sha.slice(0, 7)}</span>
                    )}
                    {item.preview_url && (
                      <a
                        href={item.preview_url}
                        target="_blank"
                        rel="noopener noreferrer"
                        className={styles.actionLink}
                      >
                        <Globe size={12} aria-hidden="true" />
                        <span>Branch preview</span>
                        <ExternalLink size={11} aria-hidden="true" />
                      </a>
                    )}
                    {item.preview_url && (
                      <HelpTip label="About this branch preview">
                        This shows the current preview for{' '}
                        {item.branch || 'this branch'}. It may differ from this
                        commit.
                      </HelpTip>
                    )}
                    {sessionHref && (
                      <Link
                        href={sessionHref}
                        onClick={(event) => {
                          if (!frame) return
                          event.preventDefault()
                          frame.open(sessionHref)
                        }}
                        title={
                          item.session_name
                            ? `Open ${item.session_name}`
                            : 'Open live session'
                        }
                        className={styles.actionLink}
                      >
                        <Play size={12} aria-hidden="true" />
                        <span>Open session</span>
                      </Link>
                    )}

                    <div className={styles.cardActions}>
                      <button
                        type="button"
                        aria-expanded={isOpen}
                        onClick={() =>
                          setOpenKey(isOpen ? null : item.change_key)
                        }
                        className={styles.btn}
                      >
                        <FileDiff size={13} aria-hidden="true" />
                        {isOpen ? 'Hide edits' : 'View edits'}
                      </button>

                      <HelpTip label="About edits">
                        A diff compares changed lines. + means lines added and −
                        means lines removed.
                      </HelpTip>
                      {item.mergeMode === 'pr' &&
                        (item.pr?.url && item.pr.state === 'open' ? (
                          <a
                            href={item.pr.url}
                            className={styles.actionLink}
                            target="_blank"
                            rel="noopener noreferrer"
                          >
                            Open pull request ↗
                          </a>
                        ) : (
                          <span className={styles.quiet}>
                            No open GitHub pull request found for this branch.
                            {canReview && ' You can still review in Aico.'}
                          </span>
                        ))}
                      {canReview &&
                        !isDrafting &&
                        (reviewStatus === 'needs_review' ? (
                          <button
                            type="button"
                            disabled={savingKey === item.change_key}
                            onClick={() => startReviewNote(item, 'reviewed')}
                            className={`${styles.btn} ${styles.btnJade}`}
                          >
                            <Check size={13} aria-hidden="true" />
                            Save review
                          </button>
                        ) : reviewStatus === 'reviewed' ? (
                          <button
                            type="button"
                            disabled={savingKey === item.change_key}
                            title="Reviewed · click to ask for another look"
                            onClick={() =>
                              startReviewNote(item, 'needs_review')
                            }
                            className={`${styles.btn} ${styles.btnGhost}`}
                          >
                            <Check
                              size={13}
                              className={styles.addStat}
                              aria-hidden="true"
                            />
                            Ask again
                          </button>
                        ) : (
                          <button
                            type="button"
                            disabled={savingKey === item.change_key}
                            onClick={() =>
                              startReviewNote(item, 'needs_review')
                            }
                            className={`${styles.btn} ${styles.btnLantern}`}
                          >
                            Ask for review
                          </button>
                        ))}
                    </div>
                  </div>

                  {item.review?.note && !isDrafting && (
                    <div className={styles.noteBox}>
                      <Check
                        size={13}
                        className={styles.noteIcon}
                        aria-hidden="true"
                      />
                      <span>
                        {item.review.note}
                        {item.review.updated_by_name && (
                          <span className={styles.noteMeta}>
                            — {item.review.updated_by_name}
                          </span>
                        )}
                      </span>
                    </div>
                  )}

                  {isDrafting && draft && (
                    <form
                      className={styles.noteForm}
                      onSubmit={(e) => handleDraftSubmit(e, item)}
                    >
                      <p className={styles.quiet}>
                        {draft.status === 'reviewed'
                          ? 'Reviewing leaves the code unchanged.'
                          : 'This flags the change in Aico. Share the link if you want a specific person to look.'}
                      </p>
                      <input
                        type="text"
                        aria-label="Review note"
                        value={draft.note}
                        onChange={(e) =>
                          setDraft((cur) =>
                            cur ? { ...cur, note: e.target.value } : cur,
                          )
                        }
                        placeholder={
                          draft.status === 'reviewed'
                            ? 'Add a review note (optional)'
                            : 'What should they look at? (optional)'
                        }
                        className={styles.noteInput}
                      />
                      <button
                        type="submit"
                        disabled={savingKey === item.change_key}
                        className={`${styles.btn} ${
                          draft.status === 'reviewed'
                            ? styles.btnJade
                            : styles.btnAmber
                        }`}
                      >
                        {savingKey === item.change_key
                          ? 'Saving…'
                          : draft.status === 'reviewed'
                            ? 'Save review'
                            : 'Mark as needing review'}
                      </button>
                      <button
                        type="button"
                        onClick={() => setDraft(null)}
                        className={`${styles.btn} ${styles.btnGhost}`}
                      >
                        Cancel
                      </button>
                    </form>
                  )}

                  {isOpen &&
                    (!live ||
                      (data?.version === version && !loading && !error)) && (
                      <InlineEdits
                        key={live ? data?.version : item.change_key}
                        item={item}
                        cache={cache}
                      />
                    )}
                </li>
              )
            })}
          </ul>
        </div>
      </div>
    </div>
  )
}
