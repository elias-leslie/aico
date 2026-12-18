'use client'

import { useMutation, useQuery } from '@tanstack/react-query'
import { CalendarDays, MessageSquare, Plus } from 'lucide-react'
import { useSearchParams } from 'next/navigation'
import { type FormEvent, Suspense, useEffect, useRef, useState } from 'react'
import { MilestoneTimeline } from '@/components/projects/MilestoneTimeline'
import { formatDateLong } from '@/lib/api/time'
import { ApiError, apiFetch } from '@/lib/api-fetch'
import { followProject } from '@/lib/frame/project-window'
import css from './page.module.css'

interface Snapshot {
  project: string
  asOf: string
  preview: boolean
  milestones: {
    id: string
    title: string
    target: string | null
    done: boolean
    confirmed: boolean
  }[]
}

const labels = {
  date: 'Suggest a date',
  add: 'Suggest a milestone',
  note: 'Leave a note',
}
type Suggestion = {
  kind: keyof typeof labels
  milestoneId?: string
  target?: string
  title?: string
  note?: string
}

function Editor({
  snapshot,
  endpoint,
  initial,
  close,
}: {
  snapshot: Snapshot
  endpoint: string
  initial: Suggestion
  close: (result?: string) => void
}) {
  const [draft, setDraft] = useState(initial)
  const heading = useRef<HTMLHeadingElement>(null)
  useEffect(() => {
    heading.current?.focus({ preventScroll: true })
    heading.current?.parentElement?.scrollIntoView?.({ block: 'nearest' })
  }, [])
  const send = useMutation({
    mutationFn: async (body: Suggestion) => {
      if (snapshot.preview) return
      const result = await apiFetch<{ ok: true }>(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      })
      if (!result?.ok) throw new Error()
    },
    retry: false,
    networkMode: 'always',
    onSuccess: () =>
      close(
        snapshot.preview
          ? 'Preview complete. Nothing was sent.'
          : 'Thanks! Your feedback was sent for review. The timeline is unchanged.',
      ),
  })
  const item = snapshot.milestones.find(
    (m) => m.id === draft.milestoneId && !m.done,
  )
  const { kind } = draft
  const valid =
    kind === 'date'
      ? item && draft.target
      : kind === 'add'
        ? draft.title?.trim()
        : draft.note?.trim()
  const submit = (event: FormEvent) => {
    event.preventDefault()
    if (send.isPending || !valid) return
    send.mutate({
      kind,
      ...(item ? { milestoneId: item.id } : {}),
      ...(draft.title?.trim() ? { title: draft.title.trim() } : {}),
      ...(draft.target ? { target: draft.target } : {}),
      ...(draft.note?.trim() ? { note: draft.note.trim() } : {}),
    })
  }
  return (
    <form className={css.editor} onSubmit={submit}>
      <h2 ref={heading} tabIndex={-1}>
        {labels[kind]}
      </h2>
      <fieldset disabled={send.isPending}>
        {kind === 'date' && (
          <label>
            Milestone
            <select
              aria-label="Milestone"
              required
              value={draft.milestoneId ?? ''}
              onChange={(e) => {
                const milestoneId = e.target.value
                const selected = snapshot.milestones.find(
                  (m) => m.id === milestoneId,
                )
                setDraft({
                  ...draft,
                  milestoneId,
                  target: selected?.confirmed ? '' : (selected?.target ?? ''),
                })
              }}
            >
              <option value="">Choose a milestone</option>
              {snapshot.milestones
                .filter((m) => !m.done)
                .map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.title}
                  </option>
                ))}
            </select>
            {item && (
              <small>
                {item.target
                  ? 'Current target · ' +
                    formatDateLong(item.target) +
                    (item.confirmed
                      ? ''
                      : ' · Keep this date if it works for you.')
                  : 'No target date yet'}
              </small>
            )}
          </label>
        )}
        {kind === 'add' && (
          <label>
            Milestone name
            <input
              required
              maxLength={160}
              value={draft.title ?? ''}
              onChange={(e) => setDraft({ ...draft, title: e.target.value })}
            />
          </label>
        )}
        {kind !== 'note' && (
          <label>
            {kind === 'date' ? 'Suggested date' : 'Suggested date (optional)'}
            <input
              type="date"
              required={kind === 'date'}
              value={draft.target ?? ''}
              onChange={(e) => setDraft({ ...draft, target: e.target.value })}
            />
          </label>
        )}
        <label>
          {kind === 'note' ? 'Note' : 'Note (optional)'}
          <textarea
            rows={3}
            maxLength={2000}
            required={kind === 'note'}
            value={draft.note ?? ''}
            onChange={(e) => setDraft({ ...draft, note: e.target.value })}
          />
        </label>
        {send.isError && (
          <p role="alert">
            {send.error instanceof ApiError && send.error.status < 500
              ? send.error.message
              : 'We couldn’t confirm delivery. Your feedback is still here.'}
          </p>
        )}
        <div className={css.actions}>
          <button
            type="submit"
            className="lantern-btn primary"
            disabled={!valid}
          >
            {send.isPending
              ? 'Sending…'
              : snapshot.preview
                ? 'Try preview'
                : 'Send feedback'}
          </button>
          <button
            type="button"
            className="lantern-btn ghost"
            onClick={() => close()}
          >
            Cancel
          </button>
        </div>
      </fieldset>
    </form>
  )
}

function Review({ endpoint, project }: { endpoint: string; project: string }) {
  const [editing, setEditing] = useState<Suggestion>()
  const [status, setStatus] = useState<string>()
  const query = useQuery({
    queryKey: ['shared-timeline', endpoint],
    queryFn: ({ signal }) =>
      apiFetch<Snapshot>(endpoint, { cache: 'no-store', signal }),
    retry: false,
    gcTime: 0,
    networkMode: 'always',
    refetchOnWindowFocus: false,
  })
  if (query.isError)
    return (
      <>
        <h1>Timeline unavailable</h1>
        <p role="alert">
          {query.error instanceof ApiError && query.error.status < 500
            ? 'Use the invited account and the latest link from your email.'
            : 'Check your connection and try again.'}
        </p>
        <button
          className="lantern-btn"
          type="button"
          disabled={query.isFetching}
          onClick={() => void query.refetch()}
        >
          Try again
        </button>
      </>
    )
  const data = query.data
  if (!data) return <p role="status">Loading timeline…</p>
  const hasTargets = data.milestones.some((m) => !!m.target)
  const canSuggest = data.milestones.some((m) => !m.done)
  const start = (suggestion: Suggestion) => {
    setStatus(undefined)
    setEditing(suggestion)
  }
  return (
    <>
      {data.preview && (
        <p className={css.preview}>
          Owner preview · You can try the form without sending feedback.
        </p>
      )}
      <header>
        <strong>{data.project}</strong>
        <h1>Timeline snapshot</h1>
        {!data.preview && (
          <p>
            This copy shows the dates when it was shared.{' '}
            <a
              className="lantern-btn ghost"
              href={
                '/projects?id=' + encodeURIComponent(project) + '&tab=roadmap'
              }
              onClick={followProject}
            >
              Open project
            </a>
          </p>
        )}
        {!hasTargets && <p>As of {formatDateLong(data.asOf)}</p>}
      </header>
      <MilestoneTimeline
        shared
        today={data.asOf}
        milestones={data.milestones}
        disabled={!!editing}
        onMove={(milestoneId, target) =>
          start({ kind: 'date', milestoneId, target })
        }
      />
      {data.milestones
        .filter((m) => !m.target)
        .map((m) => (
          <div key={m.id} className={css.unscheduled}>
            <span>{m.title}</span>
            <small>{m.done ? 'Done' : 'Date open'}</small>
          </div>
        ))}
      {!data.milestones.length && (
        <p>No milestones yet. Suggest one to get started.</p>
      )}
      <p>
        The project owner decides which suggestions to apply. Your feedback
        doesn’t change the schedule or authorize spending.
      </p>
      {status && <p role="status">{status}</p>}
      {editing ? (
        <Editor
          initial={editing}
          snapshot={data}
          endpoint={endpoint}
          close={(message) => {
            setEditing(undefined)
            setStatus(message)
          }}
        />
      ) : (
        <div className={css.actions}>
          {canSuggest && (
            <button
              className="lantern-btn"
              type="button"
              onClick={() => start({ kind: 'date' })}
            >
              <CalendarDays size={17} aria-hidden="true" />
              {labels.date}
            </button>
          )}
          <button
            className="lantern-btn"
            type="button"
            onClick={() => start({ kind: 'add' })}
          >
            <Plus size={17} aria-hidden="true" />
            {labels.add}
          </button>
          <button
            className="lantern-btn"
            type="button"
            onClick={() => start({ kind: 'note' })}
          >
            <MessageSquare size={17} aria-hidden="true" />
            {labels.note}
          </button>
        </div>
      )}
    </>
  )
}

function SharedLink() {
  const params = useSearchParams()
  const project = params.get('project')?.trim()
  const id = params.get('id')?.trim()
  if (
    !project ||
    !id ||
    [project, id].some((part) => part === '.' || part === '..')
  )
    return (
      <p role="alert">
        This link is incomplete. Open the full link from the email.
      </p>
    )
  const endpoint =
    '/api/projects/' +
    encodeURIComponent(project) +
    '/milestones/shared/' +
    encodeURIComponent(id)
  return <Review key={endpoint} endpoint={endpoint} project={project} />
}

export default function Page() {
  return (
    <main className={css.page}>
      <section className={css.panel}>
        <Suspense fallback={<p role="status">Loading timeline…</p>}>
          <SharedLink />
        </Suspense>
      </section>
    </main>
  )
}
