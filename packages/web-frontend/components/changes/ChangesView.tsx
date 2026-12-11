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
import { type FormEvent, useCallback, useEffect, useState } from 'react'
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
import styles from './ChangesView.module.css'
import { DiffViewer } from './DiffViewer'

const STATE_OPTIONS: {
  id: NonNullable<ChangesQuery['state']>
  label: string
}[] = [
  { id: 'all', label: 'All' },
  { id: 'wip', label: 'WIP' },
  { id: 'review', label: 'Needs review' },
  { id: 'reviewed', label: 'Reviewed' },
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

function prChecksTitle(pr: ChangePrInfo): string {
  const stateLabel =
    pr.checks === 'pass'
      ? 'checks passed'
      : pr.checks === 'fail'
        ? 'checks failed'
        : pr.checks === 'pending'
          ? 'checks running'
          : 'checks status unavailable'
  return `PR #${pr.number} (${pr.state}) · ${stateLabel} · read-only`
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

export function ChangesView({
  initialProject = '',
  scopeProject,
  scopeHost,
  scopeBranch,
  showAllChangesLink = false,
  onOpenAllChanges,
}: ChangesViewProps) {
  const frame = useFrame()
  const [project, setProject] = useState(scopeProject ?? initialProject)
  const [author, setAuthor] = useState('')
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
  const [reviewError, setReviewError] = useState<string | null>(null)
  const [draft, setDraft] = useState<PendingReviewDraft | null>(null)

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
        author: author || undefined,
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
  }, [project, author, host, stateFilter, windowFilter])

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
  const allHosts = [...new Set([...hosts, ...offlinePeers])].sort()

  const hasActiveFilters = Boolean(
    project ||
      author ||
      host ||
      branchFilter ||
      stateFilter !== 'all' ||
      windowFilter !== '7d',
  )

  const clearFilters = () => {
    setProject('')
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
          onChange={(e) => setProject(e.target.value)}
          className={`${styles.select} ${project ? styles.selectActive : ''}`}
        >
          <option value="">All projects</option>
          {projects.map((id) => (
            <option key={id} value={id}>
              {id}
            </option>
          ))}
        </select>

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

        {allHosts.length > 1 && (
          <>
            <label className={styles.srOnly} htmlFor="changes-host-filter">
              Host
            </label>
            <select
              id="changes-host-filter"
              aria-label="Host"
              value={host}
              onChange={(e) => setHost(e.target.value)}
              className={`${styles.select} ${host ? styles.selectActive : ''}`}
            >
              <option value="">All hosts</option>
              {allHosts.map((name) => (
                <option key={name} value={name}>
                  {name}
                </option>
              ))}
            </select>
          </>
        )}

        <div className={styles.seg} role="group" aria-label="Change state">
          {STATE_OPTIONS.map((opt) => {
            const active = stateFilter === opt.id
            return (
              <button
                key={opt.id}
                type="button"
                aria-pressed={active}
                onClick={() => setStateFilter(opt.id)}
                className={`${styles.segBtn} ${active ? styles.segBtnActive : ''}`}
              >
                {opt.label}
              </button>
            )
          })}
        </div>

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

        {hasActiveFilters && !scopeProject && (
          <button
            type="button"
            onClick={clearFilters}
            className={`${styles.btn} ${styles.btnGhost}`}
          >
            <X size={12} aria-hidden="true" />
            Clear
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
              All changes
              <ChevronRight size={14} aria-hidden="true" />
            </Link>
          )}
          <button
            type="button"
            disabled={fetchingGit}
            onClick={() => void handleFetchGit()}
            aria-label="Fetch git"
            className={styles.btn}
          >
            <Download size={13} aria-hidden="true" />
            {fetchingGit ? 'Fetching…' : 'Fetch'}
          </button>

          <button
            type="button"
            onClick={() => void load()}
            aria-label="Refresh changes"
            className={styles.btn}
          >
            <RefreshCw size={13} aria-hidden="true" />
            Refresh
          </button>
        </div>
      </div>

      <div className={styles.scrollArea}>
        <div className={styles.inner}>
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
                        ? `${h} is off · showing synced reviews and last pushed git state`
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
                    {isOff && <span className={styles.offTag}>off</span>}
                  </button>
                )
              })}
            </div>
          )}

          {offlinePeers.length > 0 && (
            <div className={styles.offlineBanner} role="status">
              <span
                className={`${styles.powerDot} ${styles.powerDotOff}`}
                aria-hidden="true"
              />
              <span>
                {offlinePeers.join(', ')}{' '}
                {offlinePeers.length === 1 ? 'is' : 'are'} off · showing synced
                reviews and last pushed git state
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

          {loading && !data && <p className={styles.quiet}>Loading changes…</p>}

          {error && (
            <div className={styles.errorBanner} role="alert">
              <span>{error}</span>
              <button
                type="button"
                onClick={() => void load()}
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
              const diff = diffs[item.change_key]
              const reviewStatus = item.review?.status ?? 'none'
              const isHostOff = offlineSet.has(item.host.toLowerCase())
              const isDrafting = draft?.changeKey === item.change_key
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
                        isHostOff
                          ? `${item.host} is off · showing last synced state`
                          : item.host
                      }
                    >
                      <span
                        className={`${styles.powerDot} ${isHostOff ? styles.powerDotOff : ''}`}
                        aria-hidden="true"
                      />
                      <span>{item.host}</span>
                      {isHostOff && <span className={styles.offTag}>off</span>}
                    </span>
                    {item.kind === 'wip' && (
                      <span
                        className={`${styles.chip} ${styles.chipBeacon}`}
                        title="Uncommitted work in the working tree"
                      >
                        WIP
                      </span>
                    )}
                    {reviewStatus === 'needs_review' && (
                      <span className={`${styles.chip} ${styles.chipBeacon}`}>
                        Review
                      </span>
                    )}
                    {reviewStatus === 'reviewed' && (
                      <span className={`${styles.chip} ${styles.chipJade}`}>
                        Reviewed
                      </span>
                    )}
                    {item.pr && (
                      <a
                        href={item.pr.url}
                        target="_blank"
                        rel="noopener noreferrer"
                        className={styles.prBadge}
                        title={prChecksTitle(item.pr)}
                      >
                        <GitPullRequest size={11} aria-hidden="true" />
                        <span>PR #{item.pr.number}</span>
                        <span
                          className={`${styles.prDot} ${prChecksClass(item.pr.checks)}`}
                          aria-hidden="true"
                        />
                      </a>
                    )}
                    <span className={styles.stat}>
                      <span className={styles.addStat}>+{item.insertions}</span>{' '}
                      <span className={styles.delStat}>−{item.deletions}</span>{' '}
                      · {shortTime(item.at)}
                    </span>
                  </div>

                  <p className={styles.subject}>{item.subject}</p>

                  <div className={styles.cardFooter}>
                    <span className={styles.author}>{item.author_name}</span>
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
                        <span>Preview</span>
                        <ExternalLink size={11} aria-hidden="true" />
                      </a>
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
                        onClick={() => void toggleDiff(item)}
                        className={styles.btn}
                      >
                        <FileDiff size={13} aria-hidden="true" />
                        {isOpen ? 'Hide diff' : 'Diff'}
                      </button>

                      {reviewStatus === 'needs_review' ? (
                        <button
                          type="button"
                          disabled={savingKey === item.change_key}
                          onClick={() => startReviewNote(item, 'reviewed')}
                          className={`${styles.btn} ${styles.btnJade}`}
                        >
                          <Check size={13} aria-hidden="true" />
                          Mark reviewed
                        </button>
                      ) : reviewStatus === 'reviewed' ? (
                        <button
                          type="button"
                          disabled={savingKey === item.change_key}
                          title="Reviewed · click to ask for another look"
                          onClick={() => startReviewNote(item, 'needs_review')}
                          className={`${styles.btn} ${styles.btnGhost}`}
                        >
                          <Check
                            size={13}
                            className={styles.addStat}
                            aria-hidden="true"
                          />
                          Reviewed
                        </button>
                      ) : (
                        <button
                          type="button"
                          disabled={savingKey === item.change_key}
                          onClick={() => startReviewNote(item, 'needs_review')}
                          className={`${styles.btn} ${styles.btnLantern}`}
                        >
                          Request review
                        </button>
                      )}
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
                            : 'Send request'}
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

                  {isOpen && (
                    <div>
                      {diffLoading === item.change_key && (
                        <p className={styles.quiet}>Loading diff…</p>
                      )}
                      {diffError[item.change_key] && (
                        <div className={styles.errorBanner} role="alert">
                          <span>{diffError[item.change_key]}</span>
                        </div>
                      )}
                      {diff && (
                        <DiffViewer
                          diff={diff.diff}
                          truncated={diff.truncated}
                          bytes={diff.bytes}
                        />
                      )}
                    </div>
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
