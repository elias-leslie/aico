'use client'

import type {
  ProjectWorkflow,
  WorkflowContent,
  WorkflowList,
  WorkflowReview,
} from '@aico/shared/project-workflow'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { ArrowRight, Pencil, Plus, Sparkles } from 'lucide-react'
import { useEffect, useId, useRef, useState } from 'react'
import { ApiError, apiFetch } from '@/lib/api-fetch'
import shared from './ProjectsPage.module.css'
import css from './ProjectWorkflows.module.css'
import {
  type Draft,
  newDraft,
  numbered,
  WorkflowEditor,
} from './WorkflowEditor'

function Diagram({ item }: { item: Draft }) {
  const prefix = useId()
  return (
    <>
      <h2>{item.title}</h2>
      {item.summary && <p>{item.summary}</p>}
      <ol className={css.steps}>
        {numbered(item.steps).map(({ value: step, number }) => (
          <li key={number} tabIndex={-1} id={prefix + number}>
            <span className={css.number} aria-hidden>
              {number}
            </span>
            <div>
              <strong>{step.title}</strong>
              {step.detail && <p>{step.detail}</p>}
              {step.branches.length > 0 && (
                <div className={css.row}>
                  {numbered(step.branches).map(
                    ({ value: { label, to }, number: choice }) => (
                      <button
                        key={choice}
                        type="button"
                        className={css.branch}
                        onClick={() => {
                          const target = document.getElementById(prefix + to)
                          target?.focus({ preventScroll: true })
                          target?.scrollIntoView?.({ block: 'center' })
                        }}
                      >
                        {label} <ArrowRight size={14} aria-hidden /> {to}.{' '}
                        {item.steps[to - 1]?.title}
                      </button>
                    ),
                  )}
                </div>
              )}
            </div>
          </li>
        ))}
      </ol>
      {item.questions.length > 0 && (
        <details className={css.questions}>
          <summary>Questions ({item.questions.length})</summary>
          <ol>
            {numbered(item.questions).map(({ value: question, number }) => (
              <li key={number}>{question}</li>
            ))}
          </ol>
        </details>
      )}
      {item.notes && (
        <div className={css.card}>
          <h3>Shared notes</h3>
          <p>{item.notes}</p>
        </div>
      )}
      {item.source && <small>Source · {item.source}</small>}
    </>
  )
}

export function ProjectWorkflows({
  project,
  viewer,
}: {
  project: string
  viewer: string | null
}) {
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
  const [draft, setDraft] = useState<Draft>()
  const [previous, setPrevious] = useState<Draft>()
  const [brief, setBrief] = useState<string>()
  const [generated, setGenerated] = useState<string>()
  const [review, setReview] = useState<WorkflowReview & { version: string }>()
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
  const latest = draft?.id && list?.workflows.find((w) => w.id === draft.id)
  const stale = !!draft?.id && (!latest || latest.version !== draft.version)
  const findings =
    review && item?.version === review.version ? review : undefined
  function reset() {
    setDraft(undefined)
    setPrevious(undefined)
    setBrief(undefined)
    setGenerated(undefined)
    setError(undefined)
    setReview(undefined)
    top.current?.scrollIntoView?.({ block: 'nearest' })
  }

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
        top.current?.scrollIntoView?.({ block: 'start' })
      },
    )
  }

  if (!list || (query.error instanceof ApiError && query.error.status === 403))
    return query.isError ? (
      <p role="alert">{query.error.message}</p>
    ) : (
      <p role="status">Loading workflows…</p>
    )

  return (
    <section ref={top} aria-label="Project workflows" className={css.root}>
      {!draft && brief === undefined && (
        <>
          {list.workflows.length > 1 && (
            <div
              className={css.picker}
              role="group"
              aria-label="Choose workflow"
            >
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
          <div className={css.row}>
            {list.owner && (
              <>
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
              </>
            )}
          </div>
          {item ? (
            <article className={css.body}>
              <div className={css.row}>
                <small className={css.grow}>
                  Updated by {item.updatedBy} ·{' '}
                  {new Date(item.updatedAt).toLocaleString()}
                  {item.editors &&
                    (item.editors.length
                      ? ` · Shared with ${item.editors.length}`
                      : ' · Only you')}
                </small>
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
                        setReview({ ...result, version: item.version }),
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
              <Diagram item={item} />
            </article>
          ) : (
            <p>
              {list.owner
                ? 'Create a workflow or generate one from your notes.'
                : 'No workflows have been shared with you yet.'}
            </p>
          )}
        </>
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
      {draft && (
        <form
          onSubmit={(e) => {
            e.preventDefault()
            save()
          }}
        >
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
              Draft by {generated}. Check the steps and choices before saving.
            </small>
          )}
          {previous && (
            <details className={css.questions}>
              <summary>Your earlier edits</summary>
              <Diagram item={previous} />
            </details>
          )}
          {stale && (
            <div role="alert" className={css.card}>
              {latest ? (
                <>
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
                </>
              ) : (
                'This workflow is no longer available.'
              )}
            </div>
          )}
          <fieldset className={css.body} disabled={!!busy}>
            <WorkflowEditor draft={draft} setDraft={setDraft} list={list} />
          </fieldset>
        </form>
      )}
      {error && !stale && (
        <p role="alert" className={css.error}>
          {error}
        </p>
      )}
    </section>
  )
}
