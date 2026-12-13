'use client'

import { useMutation } from '@tanstack/react-query'
import { useState } from 'react'
import {
  fetchProjectTime,
  formatDayShort,
  formatDuration,
  formatTimeSpan,
  type InvoiceSnapshot,
  type PendingWork,
} from '@/lib/api/time'
import { useUpdateTimeEntry } from '@/lib/hooks/use-time'
import { InvoiceWorkComparison } from './InvoiceWorkComparison'
import time from './ProjectTimeTab.module.css'
import { DescriptionEditor } from './TimeReview'
import styles from './TimeReview.module.css'

type Entry = PendingWork['entries'][number]

function hours(minutes: number) {
  if (minutes % 60 === 0) return `${minutes / 60}h`
  return minutes < 60 ? `${minutes}m` : formatDuration(minutes)
}

function ReviewEntry({ row, projectId }: { row: Entry; projectId: string }) {
  const approve = useUpdateTimeEntry(projectId)
  const span = formatTimeSpan(row.started_at, row.ended_at)
  return (
    <div className={styles.row}>
      <p className={styles.date}>
        {row.person && row.person + ' · '}
        {formatDayShort(row.started_at)} ·{' '}
        {row.started_at === row.ended_at ? span.split('–')[0] : span} ·{' '}
        {hours(row.minutes)}
        {row.approved ? ' approved' : ' pending'}
      </p>
      {row.needsRefresh ? (
        <p>Refresh time to save this new activity before review.</p>
      ) : (
        <>
          <DescriptionEditor
            entry={{ project_id: projectId, id: row.id }}
            review={{ ...row, reason: '', evidence: [] }}
            approval={
              row.state === 'ready' &&
              !row.approved && (
                <button
                  className="lantern-btn small"
                  type="button"
                  disabled={approve.isPending}
                  onClick={() =>
                    approve.mutate({
                      entryId: row.id,
                      patch: { status: 'approved', revision: row.revision },
                    })
                  }
                >
                  Approve {hours(row.minutes)}
                </button>
              )
            }
          />
          {approve.isError && (
            <p className={time.errorText} role="alert">
              {approve.error.message}
            </p>
          )}
        </>
      )}
    </div>
  )
}

function ReviewList({
  rows,
  projectId,
  label,
}: {
  rows: Entry[]
  projectId: string
  label: string
}) {
  // A month can contain hundreds of rows. Mount editors only on first use.
  const [opened, setOpened] = useState(false)
  if (!rows.length) return null
  return (
    <details
      className={styles.reviewList}
      onToggle={(event) => {
        if (event.currentTarget.open) setOpened(true)
      }}
    >
      <summary>{label}</summary>
      {opened &&
        rows.map((row) => (
          <ReviewEntry key={row.id} row={row} projectId={projectId} />
        ))}
    </details>
  )
}

export function InvoiceWork({
  projectId,
  pending,
  approvedOutcomes,
  invoice,
  range,
  refresh,
  apply,
}: {
  projectId: string
  pending?: PendingWork
  approvedOutcomes: string[]
  invoice?: InvoiceSnapshot
  range: { from: string; to: string }
  refresh: () => void
  apply: (summary: string, sources: string[]) => void
}) {
  const [edit, setEdit] = useState<{ text: string; sources: string[] } | null>(
    null,
  )
  const load = useMutation({
    mutationFn: () => fetchProjectTime(projectId, range),
    onSuccess: refresh,
  })
  const entries = pending?.entries ?? []
  const compare = entries.some((e) => e.estimate)
  const described = entries.filter((e) => e.description)
  const missing = entries.filter((e) => !e.description)
  const suggested = described.filter((e) => e.state === 'suggested')
  const ready = entries.length - (pending?.unconfirmedCount ?? 0)
  const unsaved = entries.filter((e) => e.needsRefresh).length
  // An edit stays local until every contributing entry is on the approved invoice.
  const sources = described.flatMap((row) =>
    row.outcomeKey ? [row.outcomeKey] : [],
  )
  const approved = new Set(approvedOutcomes)
  const currentEdit = edit?.sources.every(
    (key) => approved.has(key) || sources.includes(key),
  )
    ? edit
    : null
  const canApply = currentEdit?.sources.every((key) => approved.has(key))
  if (!pending && !currentEdit) return null

  const action = [
    suggested.length
      ? `Review ${suggested.length} suggestion${suggested.length === 1 ? '' : 's'}`
      : '',
    ready
      ? `Approve hours for ${ready} confirmed description${ready === 1 ? '' : 's'}`
      : '',
  ]
    .filter(Boolean)
    .join(' · ')
  return (
    <section
      className={styles.proposal}
      aria-label="Pending work"
      data-no-print="true"
    >
      <div className={time.addFoot}>
        <h3>Draft work</h3>
        <span className={styles.hint}>Pending work stays off the PDF</span>
      </div>
      {pending && (
        <>
          <p>
            <strong>{hours(invoice?.total_minutes ?? 0)}</strong> approved on
            invoice
            {' · '}
            <strong>{hours(pending.minutes)}</strong> pending approval
          </p>
          {invoice?.presentation?.summary && (
            <div>
              <h4>Approved outcome</h4>
              <p>{invoice.presentation.summary}</p>
            </div>
          )}
          {pending.approvedMinutes > 0 && (
            <p>
              {hours(pending.approvedMinutes)} already approved but held for
              client descriptions.
            </p>
          )}
          {compare && (
            <InvoiceWorkComparison
              projectId={projectId}
              range={range}
              entries={entries}
              briefs={pending.briefs}
              invoice={invoice}
              refresh={refresh}
            />
          )}
          {!compare && pending.summary && (
            <>
              <div>
                <h4>Proposed outcome summary</h4>
                <p className={styles.lead}>{pending.summary}</p>
              </div>
              {pending.deliverables.map((group) => (
                <div className={styles.group} key={group.title}>
                  <strong>{group.title}</strong>
                  <span>
                    {hours(group.minutes)} · {group.count}{' '}
                    {group.count === 1 ? 'entry' : 'entries'}
                  </span>
                  {!pending.summary.includes(group.description) && (
                    <p>{group.description}</p>
                  )}
                </div>
              ))}
              {!currentEdit && (
                <button
                  type="button"
                  className="lantern-btn small"
                  onClick={() => {
                    const approvedSummary = invoice?.presentation?.summary
                    const combined =
                      approvedSummary &&
                      !pending.summary.includes(approvedSummary)
                        ? approvedSummary + ' ' + pending.summary
                        : pending.summary
                    setEdit({
                      text: combined.length <= 360 ? combined : pending.summary,
                      sources: [...approvedOutcomes, ...sources],
                    })
                  }}
                >
                  Edit proposed summary
                </button>
              )}
            </>
          )}
        </>
      )}
      {currentEdit && (
        <>
          <label className={time.field}>
            <span>Proposed outcome summary</span>
            <textarea
              className={time.input}
              rows={3}
              maxLength={360}
              value={currentEdit.text}
              onChange={(event) =>
                setEdit({ ...currentEdit, text: event.target.value })
              }
            />
          </label>
          <div className={time.addFoot}>
            <button
              type="button"
              className="lantern-btn small"
              disabled={!currentEdit.text.trim() || !canApply}
              onClick={() => {
                apply(currentEdit.text, currentEdit.sources)
                setEdit(null)
              }}
            >
              Apply to invoice
            </button>
            <button
              type="button"
              className="lantern-btn small ghost"
              onClick={() => setEdit(null)}
            >
              Cancel edit
            </button>
          </div>
          {!canApply && (
            <p>
              Confirm the descriptions and approve the hours behind this summary
              first.
            </p>
          )}
        </>
      )}
      {pending && (
        <>
          {!compare && (
            <p>
              {described.length} of {entries.length} pending{' '}
              {entries.length === 1 ? 'entry' : 'entries'} described · {ready}{' '}
              confirmed. Confirm the description and approve the time to include
              it in charges or retainer usage.
            </p>
          )}
          <ReviewList
            rows={described}
            projectId={projectId}
            label={
              compare ? 'Individual descriptions and original hours' : action
            }
          />
          <ReviewList
            rows={missing}
            projectId={projectId}
            label={
              compare
                ? 'Edit or exclude individual entries without descriptions'
                : `${missing.length} ${missing.length === 1 ? 'entry needs a description' : 'entries need descriptions'} · Write or exclude`
            }
          />
          {unsaved > 0 && (
            <div className={time.addFoot}>
              <span>
                {unsaved} {unsaved === 1 ? 'entry includes' : 'entries include'}{' '}
                new activity.
              </span>
              <button
                type="button"
                className="lantern-btn small"
                disabled={load.isPending}
                onClick={() => load.mutate()}
              >
                Refresh time to review
              </button>
            </div>
          )}
          {load.isError && <p role="alert">{load.error.message}</p>}
        </>
      )}
    </section>
  )
}
