import type { WorkflowList } from '@aico/shared/project-workflow'
import { useQuery } from '@tanstack/react-query'
import { useState } from 'react'
import { fetchChanges } from '@/lib/api/changes'
import {
  type RecordAction,
  type SharedMilestone,
  type SharedRecord,
  sharedReview,
} from '@/lib/api/project-records'
import { apiFetch } from '@/lib/api-fetch'
import css from './ProjectRecords.module.css'
import shared from './ProjectsPage.module.css'
import { RecordContent } from './RecordContent'

type Source = 'workflow' | 'milestone' | 'review'
type Milestones = {
  milestones: (SharedMilestone & { id: string; version: string })[]
}

// Project the preview onto the same fields the team will see. The POST
// references the exact original, so a refresh can never swap in newer text.
async function sources(
  project: string,
  kind: Source,
  viewer: string | null,
  signal: AbortSignal,
) {
  if (kind === 'review') {
    const { items } = await fetchChanges({ project, window: 'all' }, signal)
    const seen = new Set<string>()
    return items.flatMap(({ review, reviewVersion, sha, change_key }) => {
      if (
        !sha ||
        !reviewVersion ||
        !review ||
        review.updated_by_email !== viewer ||
        change_key !== `${project}:${sha}` ||
        review.project_id !== project ||
        seen.has(sha)
      )
        return []
      seen.add(sha)
      return [
        {
          id: change_key,
          version: reviewVersion,
          data: {
            title: `Review ${sha.slice(0, 12)}`,
            body: review.note,
            revision: sha,
            status: review.status === 'none' ? 'withdrawn' : review.status,
          },
        },
      ]
    })
  }
  const url = `/api/projects/${encodeURIComponent(project)}/${kind}s`
  const options = { signal, cache: 'no-store' } as const
  if (kind === 'workflow') {
    const list = await apiFetch<WorkflowList>(url, options)
    return list.workflows.map(
      ({ id, version, title, summary, steps, questions }) => ({
        id,
        version,
        data: { title, summary, steps, questions },
      }),
    )
  }
  const list = await apiFetch<Milestones>(url, options)
  return list.milestones.map(
    ({ id, version, title, target, confirmed, done }) => ({
      id,
      version,
      data: { title, target, confirmed, done },
    }),
  )
}

export function ShareRecord({
  project,
  viewer,
  author,
  owner,
  canReview,
  records,
  busy,
  submit,
  close,
}: {
  project: string
  viewer: string | null
  author?: string
  owner: boolean
  canReview: boolean
  records: SharedRecord[]
  busy: boolean
  submit: (action: RecordAction) => void
  close: () => void
}) {
  const [kind, setKind] = useState<Source>(owner ? 'workflow' : 'review')
  const [selection, select] = useState('')
  const query = useQuery({
    queryKey: ['record-sources', project, kind, viewer],
    enabled: kind === 'review' ? canReview : owner,
    queryFn: ({ signal }) => sources(project, kind, viewer, signal),
    retry: false,
    gcTime: 0,
  })
  const item = query.data?.find(
    (row) => `${row.id}:${row.version}` === selection,
  )
  const existing =
    item && kind === 'review'
      ? sharedReview(records, author, item.data)
      : records.find((r) => r.kind === kind && r.id === item?.id)
  return (
    <section className={css.section}>
      <div className={css.row}>
        <h2>Share a copy</h2>
        <button
          type="button"
          className="lantern-btn"
          disabled={busy}
          onClick={close}
        >
          Cancel
        </button>
      </div>
      <p>
        Everyone with access to shared records can read the copy. Changes here
        leave the original alone.
      </p>
      <div className={css.grid}>
        <label>
          Copy from
          <select
            className={shared.input}
            disabled={busy}
            value={kind}
            onChange={(e) => {
              setKind(e.target.value as Source)
              select('')
            }}
          >
            {owner && <option value="workflow">Workflows</option>}
            {owner && <option value="milestone">Private milestones</option>}
            {canReview && <option value="review">My commit reviews</option>}
          </select>
        </label>
        {query.isPending ? (
          <p role="status">Loading…</p>
        ) : query.isError ? (
          <p role="alert">
            Couldn’t load the list.{' '}
            <button
              type="button"
              className="lantern-btn"
              onClick={() => void query.refetch()}
            >
              Retry
            </button>
          </p>
        ) : query.data.length ? (
          <label>
            Original
            <select
              className={shared.input}
              value={item ? selection : ''}
              disabled={busy}
              onChange={(e) => select(e.target.value)}
            >
              <option value="">Choose a {kind}</option>
              {query.data.map((row) => (
                <option key={row.id} value={`${row.id}:${row.version}`}>
                  {row.data.title}
                </option>
              ))}
            </select>
          </label>
        ) : (
          <p>No {kind}s to copy.</p>
        )}
      </div>
      {selection && !item && query.isSuccess && (
        <p role="alert">
          The original changed. Choose it again to preview the latest version.
        </p>
      )}
      {existing && (
        <p role="status">
          {existing.heads.some((h) => h.data)
            ? `A copy already exists. Open the shared ${kind} to edit it.`
            : 'The shared copy was removed. Create a new record to share it again.'}
        </p>
      )}
      {!existing && item && query.isSuccess && (
        <>
          {kind !== 'review' && (
            <small>
              {kind === 'workflow'
                ? 'Notes, source and editor access stay with the original.'
                : 'Notes, reminders and assessments stay private.'}
            </small>
          )}
          <div className={css.version}>
            <h3>{item.data.title}</h3>
            <RecordContent data={item.data} />
          </div>
          <div>
            <button
              type="button"
              className="lantern-btn primary"
              disabled={busy}
              onClick={() =>
                submit({
                  action: 'share',
                  kind,
                  id: item.id,
                  version: item.version,
                })
              }
            >
              {busy ? 'Sharing…' : 'Share this copy'}
            </button>
          </div>
        </>
      )}
    </section>
  )
}
