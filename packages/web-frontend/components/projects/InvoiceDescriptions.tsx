'use client'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import {
  fetchProjectTime,
  formatDayShort,
  formatDuration,
  formatTimeSpan,
  type PendingWork,
  saveGroupDescription,
  suggestWork,
} from '@/lib/api/time'
import styles from './TimeReview.module.css'

type Rows = PendingWork['entries']
interface Context {
  projectId: string
  range: { from: string; to: string }
  refresh: () => void
}
const duration = (mins: number) =>
  mins === 0
    ? '0h'
    : mins < 60
      ? mins + 'm'
      : mins % 60 === 0
        ? mins / 60 + 'h'
        : formatDuration(mins)
const sum = (rows: Rows) => rows.reduce((n, r) => n + r.minutes, 0)

function WorkGroup({
  rows,
  label,
  brief,
  notes,
  projectId,
  range,
  refresh,
}: Context & {
  rows: Rows
  label: string
  brief?: string
  notes: Map<string, string[]>
}) {
  const [omit, setOmit] = useState<string[]>(() =>
    !rows[0].title && !rows[0].topic ? rows.map((r) => r.id) : [],
  )
  const [title, setTitle] = useState(rows[0].topic || rows[0].title)
  const [edit, setEdit] = useState<string | null>(null)
  const selected = rows.filter((r) => !omit.includes(r.id) && !r.needsRefresh)
  const descriptions = [...new Set(selected.map((row) => row.description))]
  const description =
    edit ??
    (selected.length === rows.length && brief
      ? brief
      : descriptions.length === 1
        ? descriptions[0]
        : '')
  const save = useMutation({
    mutationFn: () =>
      saveGroupDescription(projectId, range, selected, title, description),
    onSuccess: refresh,
  })
  return (
    <details className={styles.reviewList}>
      <summary>
        {label} · {duration(sum(rows))}
        {description && (
          <span className={styles.groupBrief}>{description}</span>
        )}
      </summary>
      <div className={styles.form}>
        {rows.length > 1 && (
          <button
            type="button"
            className="lantern-btn small ghost"
            onClick={() => setOmit(omit.length ? [] : rows.map((r) => r.id))}
          >
            {omit.length ? 'Select all' : 'Clear selection'}
          </button>
        )}
        {rows.map((row) => (
          <label className={styles.workItem} key={row.id}>
            <input
              type="checkbox"
              checked={selected.includes(row)}
              disabled={row.needsRefresh || save.isPending}
              onChange={(e) =>
                setOmit(
                  e.target.checked
                    ? omit.filter((id) => id !== row.id)
                    : [...omit, row.id],
                )
              }
            />
            <span>
              <strong>
                {row.person && row.person + ' · '}
                {formatDayShort(row.started_at)} ·{' '}
                {formatTimeSpan(row.started_at, row.ended_at)}
              </strong>
              <span>
                {row.description ||
                  row.title ||
                  row.topic ||
                  'Check what you worked on here.'}
              </span>
              <span className={styles.hint}>
                {duration(row.minutes)} {row.approved ? 'approved' : 'draft'}
              </span>
              {notes.get(row.revision)?.map((line) => (
                <span className={styles.evidence} key={line}>
                  {line}
                </span>
              ))}
              {row.needsRefresh && <span>Refresh time before reviewing.</span>}
            </span>
          </label>
        ))}
        <label className={styles.form}>
          Invoice heading
          <input
            className="lantern-input"
            value={title}
            maxLength={80}
            onChange={(e) => setTitle(e.target.value)}
          />
        </label>
        <label className={styles.form}>
          Client description for the selected work
          <textarea
            className="lantern-input"
            rows={3}
            placeholder="Describe the result in one sentence"
            value={description}
            maxLength={240}
            onChange={(e) => setEdit(e.target.value)}
          />
        </label>
        <button
          type="button"
          className="lantern-btn small"
          disabled={
            save.isPending ||
            !selected.length ||
            !title.trim() ||
            !description.trim()
          }
          onClick={() => save.mutate()}
        >
          Save description for {selected.length}{' '}
          {selected.length === 1 ? 'entry' : 'entries'}
        </button>
        {save.isError && <p role="alert">{save.error.message}</p>}
      </div>
    </details>
  )
}

export function InvoiceDescriptions({
  entries,
  briefs,
  projectId,
  range,
  refresh,
}: Context & {
  entries: Rows
  briefs?: PendingWork['briefs']
}) {
  const client = useQueryClient()
  const reload = () => {
    void client.invalidateQueries({ queryKey: ['time', 'project', projectId] })
    refresh()
  }
  const journal = useMutation({
    mutationFn: () => fetchProjectTime(projectId, { ...range, refresh: false }),
  })
  const notes = new Map<string, string[]>()
  for (const row of journal.data?.entries ?? []) {
    if (row.review?.evidence.length)
      notes.set(row.review.revision, [...new Set(row.review.evidence)])
  }
  const review = useMutation({
    mutationFn: () => suggestWork(projectId, range),
    onSettled: reload,
  })
  const groups = new Map<string, Rows>()
  for (const row of entries) {
    if (row.state === 'ready') continue
    const label = row.topic || row.title || 'Needs a description'
    const id = row.groupId ?? label
    const group = groups.get(id) ?? []
    group.push(row)
    groups.set(id, group)
  }
  return (
    <>
      <p className={styles.hint}>
        Save one description for related entries. Hours and approvals stay
        unchanged.
      </p>
      <div className={styles.heading}>
        <h4>Work by outcome</h4>
        <button
          className="lantern-btn small ghost"
          type="button"
          disabled={journal.isPending}
          onClick={() => (journal.data ? journal.reset() : journal.mutate())}
        >
          {journal.data ? 'Hide private notes' : 'Show private notes'}
        </button>
      </div>
      {journal.isError && <p role="alert">Couldn’t load the work notes.</p>}
      {journal.data && (
        <p role="status" className={styles.hint}>
          {notes.size
            ? 'Open a group to see available private notes.'
            : 'No private notes are available.'}
        </p>
      )}
      {[...groups]
        .sort((a, b) => sum(b[1]) - sum(a[1]))
        .map(([id, rows]) => (
          <WorkGroup
            key={rows.map((r) => r.revision).join('/')}
            rows={rows}
            notes={notes}
            label={
              (rows[0].person ? rows[0].person + ' · ' : '') +
              (rows[0].topic || rows[0].title || 'Needs a description')
            }
            brief={
              briefs?.find((b) => (b.groupId ?? b.title) === id)?.description
            }
            projectId={projectId}
            range={range}
            refresh={reload}
          />
        ))}
      <button
        type="button"
        className="lantern-btn small"
        disabled={review.isPending}
        onClick={() => review.mutate()}
      >
        {review.isPending
          ? 'Reviewing sessions…'
          : 'Suggest descriptions from sessions'}
      </button>
      {review.isError && <p role="alert">{review.error.message}</p>}
      {review.isSuccess && (
        <p role="status">
          Session review finished. Check the suggested descriptions.
        </p>
      )}
    </>
  )
}
