'use client'

import type {
  ProjectWorkflow,
  WorkflowContent,
  WorkflowList,
  WorkflowReview,
} from '@aico/shared/project-workflow'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Pencil, Plus, Sparkles } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { ApiError, apiFetch } from '@/lib/api-fetch'
import { useMediaQuery } from '@/lib/hooks/use-media-query'
import shared from './ProjectsPage.module.css'
import css from './ProjectWorkflows.module.css'
import { type Draft, newDraft, numbered } from './WorkflowEditor'
import { EarlierEdits, WorkflowView } from './WorkflowView'

interface WorkflowProps {
  project: string
  viewer: string | null
}

export function ProjectWorkflows(props: WorkflowProps) {
  return (
    <WorkflowListView
      key={JSON.stringify([props.project, props.viewer])}
      {...props}
    />
  )
}

function WorkflowListView({ project, viewer }: WorkflowProps) {
  const url = `/api/projects/${encodeURIComponent(project)}/workflows`
  const client = useQueryClient()
  const queryKey = ['project-workflows', project, viewer]
  const query = useQuery({
    queryKey,
    queryFn: ({ signal }) =>
      apiFetch<WorkflowList>(url, { signal, cache: 'no-store' }),
    retry: false,
    gcTime: 0,
  })
  const [selected, setSelected] = useState<string>()
  const desktop = useMediaQuery('(min-width: 768px)')
  const [diagram, setDiagram] = useState<boolean>()
  const [draft, setDraft] = useState<Draft>()
  const [previous, setPrevious] = useState<Draft>()
  const [brief, setBrief] = useState<string>()
  const [generated, setGenerated] = useState<string>()
  const [review, setReview] = useState<
    WorkflowReview & { id: string; version: string }
  >()
  const [busy, setBusy] = useState<string>()
  const [error, setError] = useState<string>()
  const top = useRef<HTMLElement>(null)
  const list = query.data
  const ready = !!list
  useEffect(() => {
    if (ready) top.current?.scrollIntoView?.({ block: 'start' })
  }, [ready])
  const item =
    list?.workflows.find((w) => w.id === selected) ?? list?.workflows[0]
  const visible = draft ?? item
  const latest = draft?.id && list?.workflows.find((w) => w.id === draft.id)
  const stale = !!latest && latest.version !== draft?.version
  const denied = query.error instanceof ApiError && query.error.status === 403
  const removed =
    !!list &&
    ((!!draft?.id && !latest) ||
      (!!review &&
        !list.workflows.some((workflow) => workflow.id === review.id)))
  const findings =
    review && item?.id === review.id && item.version === review.version
      ? review
      : undefined
  const reset = useCallback(() => {
    setDraft(undefined)
    setPrevious(undefined)
    setBrief(undefined)
    setGenerated(undefined)
    setError(undefined)
    setReview(undefined)
    top.current?.scrollIntoView?.({ block: 'start' })
  }, [])

  useEffect(() => {
    if (stale || error) top.current?.scrollIntoView?.({ block: 'start' })
  }, [stale, error])

  useEffect(() => {
    if (!removed && !denied) return
    reset()
    setSelected(undefined)
    setError('This workflow is no longer available.')
  }, [removed, denied, reset])

  async function post<T>(
    action: string,
    payload: object,
    done: (value: T) => void,
  ) {
    setBusy(action)
    setError(undefined)
    try {
      const result = await apiFetch<T>(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action, ...payload }),
      })
      done(result)
    } catch (e) {
      if (e instanceof ApiError && e.status === 403) {
        reset()
        setSelected(undefined)
        const id = action === 'review' ? item?.id : draft?.id
        if (id)
          client.setQueryData<WorkflowList>(
            queryKey,
            (old) =>
              old && {
                ...old,
                workflows: old.workflows.filter((w) => w.id !== id),
              },
          )
      }
      setError(
        e instanceof Error ? e.message : 'Could not update the workflow.',
      )
      if (e instanceof ApiError && (e.status === 409 || e.status === 403))
        void query.refetch()
    } finally {
      setBusy(undefined)
    }
  }
  function save() {
    if (!draft || stale || busy) return
    void post<{ workflow: ProjectWorkflow }>(
      'save',
      { workflow: draft },
      ({ workflow }) => {
        client.setQueryData<WorkflowList>(
          queryKey,
          (old) =>
            old && {
              ...old,
              workflows: [
                ...old.workflows.filter((w) => w.id !== workflow.id),
                workflow,
              ].sort((a, b) => a.title.localeCompare(b.title)),
            },
        )
        setSelected(workflow.id)
        reset()
        void query.refetch()
      },
    )
  }

  if (!list || denied)
    return query.isError ? (
      <p role="alert">{query.error.message}</p>
    ) : (
      <p role="status">Loading workflows…</p>
    )
  if (removed) return <p role="alert">This workflow is no longer available.</p>

  return (
    <section ref={top} aria-label="Project workflows" className={css.root}>
      {!draft && brief === undefined && list.workflows.length > 1 && (
        <div className={css.picker} role="group" aria-label="Choose workflow">
          {list.workflows.map((w) => (
            <button
              key={w.id}
              type="button"
              disabled={!!busy}
              aria-pressed={item?.id === w.id}
              onClick={() => {
                reset()
                setSelected(w.id)
              }}
            >
              {w.title}
            </button>
          ))}
        </div>
      )}
      {brief !== undefined && (
        <div className={css.body}>
          <label>
            Describe the workflow or paste your notes
            <textarea
              className={shared.input}
              rows={6}
              maxLength={32000}
              disabled={!!busy}
              value={brief}
              onChange={(e) => setBrief(e.target.value)}
            />
          </label>
          <small>You can review and edit the draft before saving.</small>
          <div className={css.row}>
            <button
              type="button"
              className="lantern-btn small primary"
              disabled={!brief.trim() || !!busy}
              onClick={() =>
                void post<{ proposal: WorkflowContent; model: string }>(
                  'generate',
                  { brief },
                  ({ proposal, model }) => {
                    setGenerated(model)
                    setDraft({ ...newDraft(), ...proposal })
                    setBrief(undefined)
                  },
                )
              }
            >
              {busy ? 'Generating…' : 'Generate draft'}
            </button>
            <button
              type="button"
              disabled={!!busy}
              className="lantern-btn small ghost"
              onClick={reset}
            >
              Cancel
            </button>
          </div>
        </div>
      )}
      {brief === undefined && visible && (
        <WorkflowView
          key={`${visible.id}:${visible.version}`}
          item={visible}
          list={list}
          busy={!!busy}
          diagram={diagram ?? desktop}
          setDiagram={setDiagram}
          setDraft={setDraft}
          onSave={draft ? save : undefined}
        >
          {!draft && item && (
            <>
              <div className={css.row}>
                <h2 className={css.grow}>{item.title}</h2>
                <button
                  type="button"
                  className="lantern-btn small"
                  disabled={!!busy}
                  onClick={() => setDraft(item)}
                >
                  <Pencil size={14} aria-hidden />
                  Edit workflow
                </button>
                <button
                  type="button"
                  className="lantern-btn small"
                  disabled={!!busy}
                  onClick={() =>
                    void post<WorkflowReview>(
                      'review',
                      { workflow: { id: item.id, version: item.version } },
                      (result) =>
                        setReview({
                          ...result,
                          id: item.id,
                          version: item.version,
                        }),
                    )
                  }
                >
                  <Sparkles size={15} aria-hidden />
                  {busy ? 'Reviewing…' : 'Review with AI'}
                </button>
              </div>
              {findings && (
                <section
                  className={css.card}
                  aria-label="AI review"
                  aria-live="polite"
                >
                  <h3>Review suggestions</h3>
                  <ul>
                    {numbered(findings.findings).map(
                      ({ value: finding, number }) => (
                        <li key={number}>{finding}</li>
                      ),
                    )}
                  </ul>
                  <small>
                    Others will see suggestions only if you save them in shared
                    notes. · {findings.model}
                  </small>
                  <div className={css.row}>
                    <button
                      type="button"
                      disabled={!!busy}
                      className="lantern-btn small"
                      onClick={() =>
                        setDraft({
                          ...item,
                          notes: [item.notes, findings.findings.join('\n')]
                            .filter(Boolean)
                            .join('\n\n'),
                        })
                      }
                    >
                      Add to notes and edit
                    </button>
                    <button
                      type="button"
                      disabled={!!busy}
                      className="lantern-btn small ghost"
                      onClick={() => setReview(undefined)}
                    >
                      Dismiss
                    </button>
                  </div>
                </section>
              )}
              {item.summary && <p>{item.summary}</p>}
            </>
          )}
          {draft && (
            <>
              <div className={css.bar}>
                <strong className={css.grow}>
                  {draft.id
                    ? 'Edit workflow'
                    : generated
                      ? 'Review AI draft'
                      : 'New workflow'}
                </strong>
                <button
                  type="button"
                  className="lantern-btn small ghost"
                  disabled={!!busy}
                  onClick={reset}
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className="lantern-btn primary small"
                  disabled={stale || !!busy}
                >
                  {busy ? 'Saving…' : 'Save workflow'}
                </button>
              </div>
              {generated && (
                <small>
                  Draft by {generated}. Check the steps and choices before
                  saving.
                </small>
              )}
              {previous && (
                <EarlierEdits
                  item={previous}
                  current={draft}
                  onRestore={setDraft}
                  disabled={!!busy || stale}
                />
              )}
              {stale && latest && (
                <div role="alert" className={css.card}>
                  <strong>{latest.updatedBy} saved another version.</strong>
                  <p>
                    Open the latest copy to continue editing. Your earlier edits
                    will stay here for comparison.
                  </p>
                  <div>
                    <button
                      type="button"
                      className="lantern-btn small"
                      onClick={() => {
                        setPrevious(draft)
                        setDraft(latest)
                        setError(undefined)
                      }}
                    >
                      Edit latest copy
                    </button>
                  </div>
                </div>
              )}
            </>
          )}
          {error && !stale && (
            <p role="alert" className={css.error}>
              {error}
            </p>
          )}
        </WorkflowView>
      )}
      {!draft &&
        brief === undefined &&
        (item ? (
          <small className={css.meta}>
            Updated by {item.updatedBy} ·{' '}
            {new Date(item.updatedAt).toLocaleString()}
            {item.editors &&
              (item.editors.length
                ? ` · Shared with ${item.editors.length}`
                : ' · Only you')}
          </small>
        ) : (
          <p>
            {list.owner
              ? 'Create a workflow or generate one from your notes.'
              : 'No workflows have been shared with you yet.'}
          </p>
        ))}
      {list.owner && !draft && brief === undefined && (
        <div className={css.create}>
          <button
            type="button"
            className="lantern-btn small"
            disabled={!!busy}
            onClick={() => {
              reset()
              setDraft(newDraft())
            }}
          >
            <Plus size={15} aria-hidden />
            New workflow
          </button>
          <button
            type="button"
            className="lantern-btn small"
            disabled={!!busy}
            onClick={() => {
              reset()
              setBrief('')
            }}
          >
            <Sparkles size={15} aria-hidden />
            Generate with AI
          </button>
        </div>
      )}
      {error && (brief !== undefined || !visible) && (
        <p role="alert" className={css.error}>
          {error}
        </p>
      )}
    </section>
  )
}
