'use client'

import { useMutation, useQueryClient } from '@tanstack/react-query'
import { type ReactNode, useEffect, useRef, useState } from 'react'
import {
  formatDayShort,
  formatDuration,
  formatTimeSpan,
  type InvoicePreferences,
  type ProjectTimeResponse,
  saveInvoicePreferences,
  saveWorkReview,
  suggestWork,
  type TimeEntryView,
  type WorkReview,
} from '@/lib/api/time'
import projectStyles from './ProjectsPage.module.css'
import time from './ProjectTimeTab.module.css'
import styles from './TimeReview.module.css'

const defaultPreferences: InvoicePreferences = {
  period: 'month',
  appendix: false,
  aliases: {},
}

export const reviewLabels = {
  review: 'Needs review',
  suggested: 'Suggested',
  ready: 'Ready',
  excluded: 'Excluded',
}

function useRefreshTime(projectId: string) {
  const client = useQueryClient()
  return () =>
    client.invalidateQueries({ queryKey: ['time', 'project', projectId] })
}

function ProjectDefaults({ data }: { data: ProjectTimeResponse }) {
  const saved = data.preferences ?? defaultPreferences
  const [draft, setDraft] = useState<InvoicePreferences | null>(null)
  const prefs = draft ?? saved
  const save = useMutation({
    mutationFn: (value: InvoicePreferences) =>
      saveInvoicePreferences(data.project_id, value),
    onSuccess: () => setDraft(null),
    onSettled: useRefreshTime(data.project_id),
  })
  // A saved address may have no entries in the current period.
  const addresses = [
    ...new Set([
      ...data.people.map((person) => person.email),
      ...Object.keys(saved.aliases),
      ...Object.values(saved.aliases),
    ]),
  ]
  const targets = new Set(Object.values(prefs.aliases))
  const link = (source: string, target: string) => {
    const aliases = { ...prefs.aliases }
    if (target) aliases[source] = target
    else delete aliases[source]
    setDraft({ ...prefs, aliases })
  }

  return (
    <details className={projectStyles.disclosure}>
      <summary>Project defaults &amp; aliases</summary>
      <form
        className={styles.form}
        onSubmit={(event) => {
          event.preventDefault()
          save.mutate(prefs)
        }}
      >
        <div className={time.addFoot}>
          <label className={time.field}>
            <span className={time.fieldLabel}>Default period</span>
            <select
              className={time.input}
              value={prefs.period}
              disabled={save.isPending}
              onChange={(e) =>
                setDraft({
                  ...prefs,
                  period: e.target.value === 'week' ? 'week' : 'month',
                })
              }
            >
              <option value="month">Month</option>
              <option value="week">Week</option>
            </select>
          </label>
          <label className={time.checkLabel}>
            <input
              type="checkbox"
              checked={prefs.appendix}
              disabled={save.isPending}
              onChange={(e) =>
                setDraft({ ...prefs, appendix: e.target.checked })
              }
            />
            Include the appendix by default
          </label>
        </div>
        {addresses.length > 1 && (
          <>
            <p className={styles.hint}>
              Group addresses for the same person. Original entries and rates
              stay unchanged.
            </p>
            {addresses.map((source) => (
              <label className={styles.alias} key={source}>
                {source}
                <select
                  aria-label={`Group ${source} with`}
                  className={time.input}
                  value={prefs.aliases[source] ?? ''}
                  disabled={save.isPending || targets.has(source)}
                  onChange={(event) => link(source, event.target.value)}
                >
                  <option value="">Keep separate</option>
                  {addresses
                    .filter(
                      (email) => email !== source && !prefs.aliases[email],
                    )
                    .map((target) => (
                      <option key={target} value={target}>
                        {target}
                      </option>
                    ))}
                </select>
              </label>
            ))}
          </>
        )}
        <div className={time.addFoot}>
          <button
            className="lantern-btn small"
            type="submit"
            disabled={!draft || save.isPending}
          >
            {save.isPending ? 'Saving…' : 'Save defaults'}
          </button>
          {save.isSuccess && !draft && (
            <span role="status">Defaults saved.</span>
          )}
          {save.isError && (
            <span className={time.errorText} role="alert">
              {save.error.message}
            </span>
          )}
        </div>
      </form>
    </details>
  )
}

export function DescriptionEditor({
  entry,
  review,
  approval,
}: {
  approval?: ReactNode
  entry: Pick<TimeEntryView, 'project_id' | 'id'>
  review: WorkReview
}) {
  // Keep the revision the owner started editing, even if a batch finishes meanwhile.
  const [draft, setDraft] = useState<WorkReview | null>(null)
  const value = draft ?? review
  const stale = value.revision !== review.revision
  const save = useMutation({
    mutationFn: (state: 'ready' | 'review' | 'excluded') =>
      saveWorkReview(entry.project_id, entry.id, {
        state,
        revision: value.revision,
        title: value.title.trim(),
        description: value.description.trim(),
      }),
    onSuccess: () => setDraft(null),
    onSettled: useRefreshTime(entry.project_id),
  })
  const excluded = review.state === 'excluded'
  return (
    <form
      className={styles.form}
      onSubmit={(event) => {
        event.preventDefault()
        if (!stale && (!approval || draft)) save.mutate('ready')
      }}
    >
      {review.reason && <p className={styles.hint}>{review.reason}</p>}
      {review.evidence.length > 0 && (
        <details className={styles.evidence}>
          <summary>Private evidence</summary>
          <ul>
            {[...new Set(review.evidence)].map((item) => (
              <li key={item}>{item}</li>
            ))}
          </ul>
        </details>
      )}
      {!excluded && (
        <>
          <label className={time.field}>
            <span className={time.fieldLabel}>Deliverable title</span>
            <input
              className={time.input}
              value={value.title}
              disabled={save.isPending}
              maxLength={80}
              required
              onChange={(event) =>
                setDraft({ ...value, title: event.target.value })
              }
            />
          </label>
          <label className={time.field}>
            <span className={time.fieldLabel}>Client description</span>
            <textarea
              className={`${time.input} ${styles.description}`}
              rows={2}
              value={value.description}
              disabled={save.isPending}
              maxLength={240}
              required
              onChange={(event) =>
                setDraft({ ...value, description: event.target.value })
              }
            />
          </label>
        </>
      )}
      {stale && (
        <p className={time.errorText} role="alert">
          This work changed while you were editing. Your edits are still here.
        </p>
      )}
      {save.isError && (
        <p className={time.errorText} role="alert">
          {save.error.message}
        </p>
      )}
      <div className={time.addFoot}>
        {approval && !draft
          ? approval
          : !excluded && (
              <button
                className="lantern-btn small primary"
                type="submit"
                disabled={
                  save.isPending ||
                  stale ||
                  !value.title.trim() ||
                  !value.description.trim()
                }
              >
                {review.state === 'suggested' && !draft
                  ? 'Accept'
                  : 'Save as ready'}
              </button>
            )}
        <button
          className="lantern-btn small"
          type="button"
          disabled={save.isPending || stale}
          onClick={() => save.mutate(excluded ? 'review' : 'excluded')}
        >
          {excluded ? 'Reopen' : 'Exclude'}
        </button>
        {draft && (
          <button
            className="lantern-btn small ghost"
            type="button"
            disabled={save.isPending}
            onClick={() => {
              setDraft(null)
              save.reset()
            }}
          >
            {stale ? 'Discard edits and load latest' : 'Cancel edits'}
          </button>
        )}
        {save.isPending && <span role="status">Saving…</span>}
      </div>
    </form>
  )
}

function DescriptionRow({
  entry,
  person,
}: {
  entry: TimeEntryView
  person: string
}) {
  const [opened, setOpened] = useState(false)
  const review = entry.review
  return (
    <details
      id={'description-' + entry.id}
      className={styles.row}
      onToggle={(event) => {
        if (event.currentTarget.open) setOpened(true)
      }}
    >
      <summary>
        <span className={styles.date}>
          {formatDayShort(entry.started_at)} ·{' '}
          {formatTimeSpan(entry.started_at, entry.ended_at)} ·{' '}
          {formatDuration(entry.effective_minutes)}
        </span>
        {' · '}
        {person}
        {' · '}
        <strong>{review ? reviewLabels[review.state] : 'Unavailable'}</strong>
        {review?.title && ` · ${review.title}`}
      </summary>
      {opened &&
        (review ? (
          <DescriptionEditor entry={entry} review={review} />
        ) : (
          <p className={styles.hint}>
            The description is unavailable. Refresh Time to check again.
          </p>
        ))}
    </details>
  )
}

export function TimeReview({
  data,
  from,
  to,
  filtered,
}: {
  data: ProjectTimeResponse
  from: string
  to: string
  filtered: boolean
}) {
  const batch = useMutation({
    mutationFn: (automatic: boolean) =>
      suggestWork(data.project_id, {
        from,
        to,
        ...(automatic ? { automatic: true } : {}),
      }),
    retry: false,
    // A batch may have saved some suggestions before an error.
    onSettled: useRefreshTime(data.project_id),
  })
  const entries = data.entries.filter(
    (entry) =>
      entry.billable && !entry.invoice_id && entry.status !== 'invoiced',
  )
  const attempted = useRef(new Set<string>())
  const autoKey = entries.some((e) => e.review?.autoEligible)
    ? [data.project_id, from, to].join('/')
    : ''
  const { mutate, isPending } = batch
  useEffect(() => {
    if (!autoKey || isPending || attempted.current.has(autoKey)) return
    attempted.current.add(autoKey)
    mutate(true)
  }, [autoKey, mutate, isPending])
  const pending = entries.filter(
    ({ review }) => review?.state !== 'ready' && review?.state !== 'excluded',
  ).length
  const names = new Map(
    data.people.map((person) => [person.email, person.name]),
  )
  return (
    <div className={styles.panels} data-no-print="true">
      <details className={projectStyles.disclosure}>
        <summary>
          Client descriptions{' '}
          <small>
            ·{' '}
            {batch.isPending
              ? 'Suggesting…'
              : batch.isError
                ? 'Couldn’t suggest · retry'
                : pending + ' to review'}
          </small>
        </summary>
        {entries.length === 0 ? (
          <p className={styles.hint}>No unbilled work to review.</p>
        ) : (
          <>
            <div className={time.addFoot}>
              <button
                type="button"
                className="lantern-btn small"
                onClick={() => batch.mutate(false)}
                disabled={batch.isPending}
              >
                {batch.isPending ? 'Suggesting…' : 'Suggest descriptions'}
              </button>
              {filtered && (
                <span className={styles.hint}>
                  Suggestions cover everyone in this period.
                </span>
              )}
              {batch.isSuccess && (
                <span role="status">
                  {batch.data.updated === 1
                    ? '1 new suggestion.'
                    : `${batch.data.updated} new suggestions.`}
                </span>
              )}
              {batch.isError && (
                <span role="alert" className={time.errorText}>
                  {batch.error.message}
                </span>
              )}
            </div>
            {entries.map((entry) => {
              const group =
                data.preferences?.aliases[entry.user_email] ?? entry.user_email
              return (
                <DescriptionRow
                  key={entry.id}
                  entry={entry}
                  person={names.get(group) || group}
                />
              )
            })}
          </>
        )}
      </details>
      <ProjectDefaults data={data} />
    </div>
  )
}
