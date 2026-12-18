'use client'

import {
  useIsMutating,
  useMutation,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query'
import { Check, ChevronRight, Plus, Sparkles } from 'lucide-react'
import {
  type FormEvent,
  type ReactNode,
  useEffect,
  useRef,
  useState,
} from 'react'
import { formatDateLong as date } from '@/lib/api/time'
import { ApiError, apiFetch } from '@/lib/api-fetch'
import css from './Milestones.module.css'
import { MilestoneTimeline } from './MilestoneTimeline'
import shared from './ProjectsPage.module.css'
import { ShareTimeline, sharingKey } from './ShareTimeline'

const outlook = {
  unknown: 'Uncertain',
  'on-track': 'On track',
  'at-risk': 'At risk',
  blocked: 'Blocked',
}
interface Fields {
  title: string
  target: string | null
  confirmed: boolean
  checkOn: string | null
  scope: string
  waitingOn: string
}
interface Milestone extends Fields {
  id: string
  version: string
  done: boolean
  archived?: boolean
  review?: {
    outlook: keyof typeof outlook
    why: string
    steps: string[]
    question: string
    asOf: string
  }
}
type Result = { today: string; milestones: Milestone[] }
type Action = 'save' | 'archive' | 'complete' | 'reopen' | 'remove' | 'review'
type Identity = Pick<Milestone, 'id' | 'version'>
type Change =
  | {
      action: 'save'
      milestone: Fields & Partial<Identity> & { done?: boolean }
    }
  | { action: Exclude<Action, 'save'>; milestone: Identity }
type Edit = { item: Milestone | null; proposed?: string }

function due(item: Milestone, day: string | null, today: string) {
  return (
    !item.done &&
    !item.archived &&
    !!day &&
    day <= today &&
    (!item.review || day > item.review.asOf)
  )
}

function Editor({
  item,
  proposed,
  busy,
  stale,
  submit,
  close,
}: Edit & {
  busy: boolean
  stale: boolean
  submit: (fields: Fields & { done?: boolean }) => void
  close: () => void
}) {
  const titleInput = useRef<HTMLInputElement>(null)
  const targetInput = useRef<HTMLInputElement>(null)
  const [title, setTitle] = useState(item?.title ?? '')
  const [target, setTarget] = useState(proposed ?? item?.target ?? '')
  const [confirmed, setConfirmed] = useState(!!item?.confirmed && !proposed)
  const [done, setDone] = useState(false)
  useEffect(() => {
    const firstField = proposed ? targetInput : titleInput
    firstField.current?.focus()
  }, [proposed])
  const save = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (busy || stale || !title.trim()) return
    const fields = new FormData(event.currentTarget)
    const value = (key: string) => String(fields.get(key) ?? '').trim()
    submit({
      title: title.trim(),
      target: target || null,
      confirmed: !!target && !done && confirmed,
      checkOn: done ? null : value('checkOn') || null,
      scope: value('scope'),
      waitingOn: value('waitingOn'),
      ...(done ? { done: true } : {}),
    })
  }
  return (
    <form
      onSubmit={save}
      onKeyDown={(e) => {
        if (e.key === 'Escape' && !busy) {
          e.stopPropagation()
          close()
        }
      }}
    >
      <fieldset className={css.fields} disabled={busy}>
        <label>
          Phase or milestone
          <input
            ref={titleInput}
            required
            maxLength={160}
            className={shared.input}
            placeholder="Pilot launch"
            value={title}
            onChange={(event) => setTitle(event.target.value)}
          />
        </label>
        {!item && (
          <label className={css.confirm}>
            <input
              type="checkbox"
              checked={done}
              onChange={(e) => setDone(e.target.checked)}
            />
            Already completed
          </label>
        )}
        <div className={css.dates}>
          <label>
            {done ? 'Completion date' : 'Target date'}
            <input
              ref={targetInput}
              className={shared.input}
              type="date"
              value={target}
              onChange={(event) => {
                setTarget(event.target.value)
                setConfirmed(false)
              }}
            />
          </label>
          {!done && (
            <label>
              Check-in date
              <input
                className={shared.input}
                type="date"
                name="checkOn"
                defaultValue={item?.checkOn ?? ''}
              />
            </label>
          )}
        </div>
        {item?.confirmed && item.target && target !== item.target && (
          <p>
            Previously confirmed for {date(item.target)}.{' '}
            {target && !confirmed
              ? 'Saving will make the new date tentative.'
              : !target
                ? 'Saving will remove that date.'
                : ''}
          </p>
        )}
        {!done && target && (
          <label className={css.confirm}>
            <input
              type="checkbox"
              checked={confirmed}
              onChange={(e) => setConfirmed(e.target.checked)}
            />
            This target date is confirmed
          </label>
        )}
        {!done && (
          <small>
            Dates are optional. Each date adds a reminder in Needs you.
          </small>
        )}
        <label>
          {done ? 'What was completed?' : 'What needs to be ready?'}
          <textarea
            className={shared.input}
            rows={2}
            maxLength={4000}
            name="scope"
            defaultValue={item?.scope}
          />
        </label>
        {!done && (
          <label>
            Waiting on
            <textarea
              className={shared.input}
              name="waitingOn"
              rows={1}
              maxLength={4000}
              defaultValue={item?.waitingOn}
              placeholder="A decision, person or dependency"
            />
          </label>
        )}
        <div className={css.actions}>
          <button
            type="submit"
            className="lantern-btn small primary"
            disabled={stale || !title.trim()}
          >
            {busy ? 'Saving…' : 'Save milestone'}
          </button>
          <button
            type="button"
            className="lantern-btn small ghost"
            onClick={close}
          >
            Cancel
          </button>
        </div>
      </fieldset>
    </form>
  )
}

function MilestoneRow({
  item,
  today,
  open,
  toggle,
  edit,
  run,
  busy,
  reviewing,
}: {
  item: Milestone
  today: string
  open: boolean
  toggle: () => void
  edit: () => void
  run: (action: Exclude<Action, 'save'>) => void
  busy: boolean
  reviewing: boolean
}) {
  const { title, target, confirmed, checkOn, scope, waitingOn, review, done } =
    item
  return (
    <div className={css.row}>
      <button
        type="button"
        className={css.summary}
        aria-expanded={open}
        onClick={toggle}
      >
        <ChevronRight size={15} aria-hidden="true" />
        <span className={css.summaryText}>
          <strong>{title}</strong>
          <span className={css.meta}>
            {target ? (
              <span data-due={due(item, target, today)}>
                {done ? 'Date' : confirmed ? 'Confirmed' : 'Tentative'} ·{' '}
                <time dateTime={target}>{date(target)}</time>
              </span>
            ) : (
              <span>No target date</span>
            )}
            {!done && checkOn && (
              <span data-due={due(item, checkOn, today)}>
                Check-in · <time dateTime={checkOn}>{date(checkOn)}</time>
                {review && review.asOf >= checkOn && ' · Reviewed'}
              </span>
            )}
          </span>
        </span>
        {done ? (
          <Check size={15} aria-hidden="true" />
        ) : (
          review && (
            <span className={css.outlook} data-outlook={review.outlook}>
              {outlook[review.outlook]}
            </span>
          )
        )}
      </button>
      {open && (
        <div className={css.details}>
          {scope && <p>{scope}</p>}
          {waitingOn && (
            <p>
              <strong>Waiting on</strong> {waitingOn}
            </p>
          )}
          {review && (
            <div className={css.review}>
              <small>
                AI review ·{' '}
                <time dateTime={review.asOf}>{date(review.asOf)}</time>
              </small>
              <p>{review.why}</p>
              {!!review.steps.length && (
                <ol>
                  {review.steps.map((step) => (
                    <li key={step}>{step}</li>
                  ))}
                </ol>
              )}
              {review.question && (
                <p className={css.question}>{review.question}</p>
              )}
            </div>
          )}
          <div className={css.actions}>
            {!done && !item.archived && (
              <>
                <button
                  className="lantern-btn small"
                  type="button"
                  disabled={busy}
                  onClick={() => run('review')}
                >
                  <Sparkles size={14} aria-hidden="true" />
                  {reviewing
                    ? 'Reviewing…'
                    : review
                      ? 'Review again'
                      : 'Check readiness'}
                </button>
                <button
                  type="button"
                  className="lantern-btn small ghost"
                  disabled={busy}
                  onClick={edit}
                >
                  Edit
                </button>
              </>
            )}
            <button
              type="button"
              className="lantern-btn small ghost"
              disabled={busy}
              onClick={() => run(done || item.archived ? 'reopen' : 'complete')}
            >
              {item.archived ? 'Restore' : done ? 'Reopen' : 'Mark complete'}
            </button>
            {!item.archived && (
              <button
                type="button"
                className="lantern-btn small ghost"
                disabled={busy}
                onClick={() => run('archive')}
              >
                Archive
              </button>
            )}
            <button
              type="button"
              className="lantern-btn small ghost"
              disabled={busy}
              onClick={() => {
                if (window.confirm('Remove “' + title + '” and its reminders?'))
                  run('remove')
              }}
            >
              Remove
            </button>
          </div>
        </div>
      )}
    </div>
  )
}

export function Milestones({
  project,
  compare,
}: {
  project: string
  compare?: (milestones: Milestone[]) => ReactNode
}) {
  const privatePanel = useRef<HTMLDetailsElement>(null)
  const section = useRef<HTMLElement>(null)
  const client = useQueryClient()
  const queryKey = ['projects', 'milestones', project]
  const path = '/api/projects/' + encodeURIComponent(project) + '/milestones'
  const query = useQuery({
    queryKey,
    queryFn: ({ signal }) =>
      apiFetch<Result>(path, { signal }, 'Couldn’t load milestones.'),
    retry: false,
    gcTime: 0,
  })
  const [expanded, setExpanded] = useState<string>()
  const [editing, setEditing] = useState<Edit>()
  const sharing = useIsMutating({ mutationKey: sharingKey(project) }) > 0
  const all = query.data?.milestones ?? []
  const milestones = all.filter((m) => !m.archived)
  const archived = all.filter((m) => m.archived)
  const active = milestones.filter((m) => !m.done)
  const finished = milestones.filter((m) => m.done)
  const update = useMutation({
    mutationFn: (change: Change) =>
      apiFetch<Result>(
        path,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(change),
        },
        'Couldn’t update milestones.',
      ),
    retry: false,
    onSuccess: async (data, { action, milestone }) => {
      await client.cancelQueries({ queryKey })
      client.setQueryData(queryKey, data)
      setEditing(undefined)
      if (action === 'archive' || action === 'complete' || action === 'remove')
        setExpanded(undefined)
      else
        setExpanded(
          milestone.id ??
            data.milestones.find((m) => !all.some((old) => old.id === m.id))
              ?.id,
        )
    },
    onError: (error) => {
      if (error instanceof ApiError && error.status === 409)
        void query.refetch()
    },
  })
  const data = query.data
  useEffect(() => {
    if (!data) return
    const visit = (event?: HashChangeEvent) => {
      if (window.location.hash !== '#milestones') return
      const linkedProject = new URLSearchParams(window.location.search).get(
        'id',
      )
      if (linkedProject && linkedProject !== project) return
      if (event) {
        // Needs you can return to a roadmap that's already on screen.
        void client.invalidateQueries({ queryKey: sharingKey(project) })
        void client.invalidateQueries({
          queryKey: ['projects', 'milestones', project],
        })
      }
      const pending = data.milestones.find(
        (m) => due(m, m.checkOn, data.today) || due(m, m.target, data.today),
      )
      setExpanded(pending?.id)
      if (privatePanel.current) privatePanel.current.open = true
      section.current?.focus({ preventScroll: true })
      section.current?.scrollIntoView?.({ block: 'start' })
      window.history.replaceState(
        window.history.state,
        '',
        window.location.pathname + window.location.search,
      )
    }
    visit()
    window.addEventListener('hashchange', visit)
    return () => window.removeEventListener('hashchange', visit)
  }, [client, data, project])
  if (
    !data &&
    (!query.error ||
      (query.error instanceof ApiError && query.error.status === 404))
  )
    return null
  const original = editing?.item
  const changed =
    original &&
    all.find((m) => m.id === original.id && m.version !== original.version)
  const move = (id: string, target: string) => {
    const item = active.find((m) => m.id === id)
    if (!item || item.target === target || update.isPending || sharing) return
    if (item.confirmed) {
      update.reset()
      setEditing({ item, proposed: target })
      return
    }
    const { version, title, checkOn, scope, waitingOn } = item
    update.mutate({
      action: 'save',
      milestone: {
        id,
        version,
        title,
        target,
        confirmed: false,
        checkOn,
        scope,
        waitingOn,
      },
    })
  }
  const row = (item: Milestone) => {
    const { id, version } = item
    return (
      <MilestoneRow
        key={id}
        item={item}
        today={data?.today ?? ''}
        open={expanded === id}
        toggle={() => setExpanded(expanded === id ? undefined : id)}
        edit={() => {
          update.reset()
          setEditing({ item })
        }}
        run={(action) => update.mutate({ action, milestone: { id, version } })}
        busy={update.isPending || sharing}
        reviewing={
          update.isPending &&
          update.variables.milestone.id === id &&
          update.variables.action === 'review'
        }
      />
    )
  }
  const panel = (
    <section
      id="milestones"
      ref={section}
      tabIndex={-1}
      className={css.root}
      aria-label="Milestones"
    >
      <div className={shared.laneHeadRow}>
        <h2 className={shared.laneHead}>
          Milestones<span className={shared.laneHint}>Only you</span>
        </h2>
        {data && editing === undefined && (
          <button
            type="button"
            className={shared.laneAddBtn}
            aria-label="Add milestone"
            disabled={update.isPending || sharing}
            onClick={() => {
              update.reset()
              setEditing({ item: null })
            }}
          >
            <Plus size={12} aria-hidden="true" />
            Add
          </button>
        )}
      </div>
      {query.error && (
        <p role="alert">
          Couldn’t load milestones.{' '}
          <button
            type="button"
            className="lantern-btn small"
            onClick={() => void query.refetch()}
          >
            Try again
          </button>
        </p>
      )}
      {data && (
        <ShareTimeline
          key={project}
          project={project}
          milestones={milestones}
          editing={!!editing}
          disabled={update.isPending || query.isFetching || query.isError}
          refresh={query.refetch}
        />
      )}
      {changed ? (
        <p role="alert">
          This milestone changed while you were editing.{' '}
          <button
            type="button"
            className="lantern-btn small"
            onClick={() => {
              update.reset()
              setEditing(changed.archived ? undefined : { item: changed })
            }}
          >
            Discard edits and reload
          </button>
        </p>
      ) : (
        update.error && <p role="alert">{update.error.message}</p>
      )}
      {editing !== undefined ? (
        <Editor
          key={editing.item?.version}
          {...editing}
          busy={update.isPending}
          stale={!!changed}
          close={() => {
            update.reset()
            setEditing(undefined)
          }}
          submit={(fields) =>
            update.mutate({
              action: 'save',
              milestone: {
                ...fields,
                id: editing.item?.id,
                version: editing.item?.version,
              },
            })
          }
        />
      ) : (
        <>
          {data && (
            <MilestoneTimeline
              milestones={milestones}
              today={data.today}
              disabled={update.isPending || sharing}
              onMove={move}
            />
          )}
          {active.map(row)}
          {!!finished.length && (
            <details className={css.finished}>
              <summary>Completed milestones · {finished.length}</summary>
              {finished.map(row)}
            </details>
          )}
          {!!archived.length && (
            <details className={css.finished}>
              <summary>Archived · {archived.length}</summary>
              <p>Restoring an open milestone turns its reminders back on.</p>
              {archived.map(row)}
            </details>
          )}
        </>
      )}
    </section>
  )
  return compare ? (
    <>
      {data && compare(active)}
      <details className={shared.extraPlan} ref={privatePanel}>
        <summary>Private milestones{data ? ` · ${active.length}` : ''}</summary>
        {panel}
      </details>
    </>
  ) : (
    panel
  )
}
