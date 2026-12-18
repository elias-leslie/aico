'use client'

import {
  draftId,
  laneNames,
  lanes,
  type PlanFields,
  type PlanItem,
  planData,
  planMeta,
  planRank,
} from '@aico/shared/project-plan'
import type { ThreadSnapshot } from '@aico/shared/team-threads'
import { CalendarPlus, Check, ChevronDown, ChevronRight } from 'lucide-react'
import { type ReactNode, useEffect, useRef, useState } from 'react'
import type { RecordAction, SharedMilestone } from '@/lib/api/project-records'
import type { PlanDiscussion } from '@/lib/api/team-threads'
import { ApiError, isPermanentRefusal } from '@/lib/api-fetch'
import { useClock } from '@/lib/hooks/use-clock'
import { DETAIL_POLL_MS } from '@/lib/hooks/use-projects'
import { dayLabel, localDay } from '@/lib/quota-usage'
import { useTeamThreads } from '../collab/use-team-threads'
import { MilestoneTimeline } from './MilestoneTimeline'
import css from './Plan.module.css'
import { PlanDiscussionRow } from './PlanDiscussionRow'
import { type Edit, PlanEditor, type PlanRequest } from './PlanEditor'
import { usePlanRecords } from './use-plan'

export type { PlanRequest } from './PlanEditor'

type Tab = 'List' | 'Timeline' | 'Active work'
type Notice = {
  text: string
  undo?: RecordAction
  id: string
  version?: string
}

export function Plan({
  project,
  request,
  activity,
  focusItem,
  discussionSnapshot,
  onDiscuss,
}: {
  project: string
  request?: PlanRequest
  activity?: { count: number; content: ReactNode }
  focusItem?: string
  /** Team passes its current room or null. Projects reads the same API independently. */
  discussionSnapshot?: ThreadSnapshot | null
  onDiscuss?: (action: PlanDiscussion) => void
}) {
  const { snapshot, items, openCount, live, query, update } = usePlanRecords(
    project,
    activity ? undefined : DETAIL_POLL_MS,
  )
  const discussions = useTeamThreads(
    discussionSnapshot === undefined && items.length ? project : undefined,
    DETAIL_POLL_MS,
  )
  const team =
    discussionSnapshot === undefined ? discussions.snapshot : discussionSnapshot
  const [expanded, setExpanded] = useState<string>()
  const today = localDay(useClock())
  const [tab, setTab] = useState<Tab>('List')
  const [byPhase, setByPhase] = useState(false)
  const [collapsed, setCollapsed] = useState(new Set<string>())
  const [completed, setCompleted] = useState(false)
  const [undated, setUndated] = useState(false)
  const [edit, setEdit] = useState<Edit>()
  const [draft, setDraft] = useState('')
  const quick = useRef<string | undefined>(undefined)
  const [notice, setNotice] = useState<Notice>()
  const [focus, setFocus] = useState<string>()
  const list = useRef<HTMLDivElement>(null)
  const handled = useRef<PlanRequest | string | undefined>(undefined)
  const canEdit = !!snapshot?.canEdit
  const busy = update.isPending
  const error =
    update.error &&
    (update.error instanceof ApiError
      ? update.error.message
      : 'Couldn’t save the change. Check your connection and try again.')
  const shown = items.filter((x) => !x.conflict)
  const open = shown.filter((x) => !x.done)
  const done = shown.filter((x) => x.done)
  const missing = open.filter((x) => !x.target)
  const conflicts = items.filter((x) => x.conflict)
  const phases = [...new Set(open.map((x) => x.phase).filter(Boolean)), '']

  useEffect(() => {
    const destination = focusItem ?? request
    if (!destination) {
      handled.current = undefined
      return
    }
    if (!snapshot?.enabled || handled.current === destination) return
    const match = items.find((x) =>
      typeof destination === 'string'
        ? x.id === destination
        : (destination.messageId && x.messageId === destination.messageId) ||
          (destination.source && x.data.source === destination.source),
    )
    // A linked item can arrive after the discussion. Never create a copy.
    if (!match && typeof destination === 'string') return
    handled.current = destination
    setTab('List')
    setByPhase(false)
    if (match) {
      setCompleted(match.done)
      setFocus(match.id)
    } else if (canEdit && typeof destination !== 'string') {
      setEdit({ ...destination, id: draftId(destination) })
    }
  }, [focusItem, request, items, snapshot?.enabled, canEdit])
  useEffect(() => {
    if (!focus || edit) return
    const node = Array.from(
      list.current?.querySelectorAll<HTMLElement>('[data-item]') ?? [],
    ).find((el) => el.dataset.item === focus)
    node?.scrollIntoView?.({ block: 'nearest' })
    node?.focus({ preventScroll: true })
    setFocus(undefined)
  }, [focus, edit])

  const openEditor = (next: Edit) => {
    update.reset()
    setEdit(next)
  }
  function save(
    id: string,
    data: SharedMilestone,
    original?: PlanItem,
    fromDraft = false,
  ) {
    const prior = snapshot?.records.find(
      (x) => x.kind === 'milestone' && x.id === id,
    )?.heads
    // Re-adding a message after Undo continues the removed version, never a second record.
    const parent =
      original?.version ??
      (prior?.length === 1 && prior[0].data === null
        ? prior[0].version
        : undefined)
    const action: RecordAction = {
      action: 'save',
      kind: 'milestone',
      id,
      data,
      ...(parent && { parents: [parent] }),
    }
    update.mutate(action, {
      onSuccess(next) {
        const head = next.records.find(
          (x) => x.kind === 'milestone' && x.id === id,
        )?.heads[0]
        setEdit(undefined)
        if (fromDraft) {
          setDraft('')
          quick.current = undefined
        }
        const toggled = original && original.done !== data.done
        const text = toggled
          ? data.done
            ? 'Completed item'
            : 'Reopened item'
          : original
            ? 'Saved changes'
            : 'Added item'
        const version = head?.version
        const undo: RecordAction | undefined = !version
          ? undefined
          : original
            ? {
                action: 'save',
                kind: 'milestone',
                id,
                parents: [version],
                data: original.data,
              }
            : { action: 'remove', kind: 'milestone', id, parents: [version] }
        setNotice({ id, text, version, undo })
        if (!data.done) {
          if (tab === 'Timeline' && !data.target) setUndated(true)
          setCollapsed((prev) => {
            const set = new Set(prev)
            set.delete(planMeta(data).phase)
            return set
          })
          setFocus(id)
        }
      },
    })
  }
  function submit(fields: PlanFields) {
    if (!edit) return
    const data = planData(fields, edit.original?.data)
    if (edit.source) data.source = edit.source
    save(edit.id, data, edit.original, edit.fromDraft)
  }
  function dateFor(item: PlanItem, target = item.target) {
    openEditor({ ...item, original: item, dateOnly: true, target })
  }
  function row(item: PlanItem, preview = item.target) {
    const { id, title, phase, done } = item
    const meta =
      tab === 'Timeline'
        ? [laneNames[item.lane], phase].filter(Boolean).join(' · ')
        : byPhase
          ? laneNames[item.lane]
          : null
    const label =
      preview &&
      (preview.slice(0, 4) === today.slice(0, 4)
        ? dayLabel(preview, today)
        : preview)
    return (
      <div
        key={id}
        className={css.row}
        data-done={done}
        data-item={!canEdit ? id : undefined}
        tabIndex={!canEdit ? -1 : undefined}
      >
        <button
          type="button"
          className={css.check}
          disabled={!canEdit || busy}
          aria-label={(done ? 'Reopen ' : 'Complete ') + title}
          onClick={() => save(id, { ...item.data, done: !done }, item)}
        >
          <span>{done && <Check size={14} aria-hidden="true" />}</span>
        </button>
        <button
          type="button"
          className={css.title}
          data-item={canEdit ? id : undefined}
          disabled={!canEdit || busy}
          aria-label={(canEdit ? 'Edit ' : '') + title}
          onClick={() => openEditor({ ...item, original: item })}
        >
          {title}
          {meta && <small>{meta}</small>}
          {item.data.blocker && <small>Blocked · {item.data.blocker}</small>}
        </button>
        <button
          type="button"
          className={css.date}
          disabled={!canEdit || busy}
          data-due={
            !done &&
            preview &&
            (preview === today ? 'today' : preview < today ? 'late' : undefined)
          }
          aria-label={
            (canEdit ? 'Change date for ' : 'Due date for ') +
            title +
            ', ' +
            (preview ?? 'No date')
          }
          onClick={() => dateFor(item)}
        >
          {label ?? <CalendarPlus size={17} aria-hidden="true" />}
          {!done && preview && preview < today && <small>Past due</small>}
          {item.confirmed && item.target === preview && (
            <small>Confirmed</small>
          )}
        </button>
        {tab === 'List' && team && (
          <PlanDiscussionRow
            item={item}
            team={team}
            expanded={expanded === id}
            toggle={() => setExpanded(expanded === id ? undefined : id)}
            onDiscuss={onDiscuss}
          />
        )}
      </div>
    )
  }
  const view = (name: Tab, count?: number) => (
    <button
      type="button"
      aria-pressed={tab === name}
      onClick={() => {
        setTab(name)
        list.current?.scrollTo?.(0, 0)
      }}
    >
      {name}
      {count !== undefined && <b>{count}</b>}
    </button>
  )
  const canUndo =
    notice?.undo &&
    items.some(
      (x) => x.id === notice.id && !x.conflict && x.version === notice.version,
    )
  return (
    <section
      className={css.plan}
      data-inline={!activity}
      aria-label="Shared plan"
      onPaste={(e) => e.stopPropagation()}
    >
      <div className={css.tabs}>
        {view('List', snapshot ? openCount : undefined)}
        {view('Timeline')}
        {activity && view('Active work', activity.count)}
      </div>
      {tab === 'Active work' ? (
        <div className={css.scroll}>{activity?.content}</div>
      ) : !snapshot?.enabled ? (
        <p className={css.info} role="status">
          {query.isPending
            ? 'Loading plan…'
            : (snapshot?.detail ?? 'Couldn’t load the plan.')}
          {!query.isPending && (
            <button type="button" onClick={() => void query.refetch()}>
              Refresh
            </button>
          )}
        </p>
      ) : (
        <>
          {tab === 'List' && (
            <div className={css.settings}>
              <select
                aria-label="Group items by"
                value={byPhase ? 'phase' : 'priority'}
                onChange={(e) => setByPhase(e.target.value === 'phase')}
              >
                <option value="priority">By priority</option>
                <option value="phase">By phase</option>
              </select>
              <small>
                {done.length} of {items.length} done
              </small>
            </div>
          )}
          <div ref={list} className={css.scroll}>
            {focusItem && !items.some((item) => item.id === focusItem) && (
              <p className={css.info} role="status">
                This item isn’t in the current plan.
              </p>
            )}
            {tab === 'List' &&
              discussions.query.isError &&
              !isPermanentRefusal(discussions.query.error) && (
                <p className={css.info} role="status">
                  Couldn’t refresh discussions.
                  <button
                    type="button"
                    onClick={() => void discussions.query.refetch()}
                  >
                    Refresh
                  </button>
                </p>
              )}
            {(!canEdit ||
              !live ||
              query.isError ||
              snapshot.pending > 0 ||
              ['blocked', 'off'].includes(snapshot.state)) && (
              <p className={css.info} role="status">
                {!canEdit && 'View only. '}
                {!live
                  ? 'Offline · showing the last saved plan.'
                  : query.isError
                    ? 'Couldn’t refresh the plan.'
                    : snapshot.detail}
                <button type="button" onClick={() => void query.refetch()}>
                  Refresh
                </button>
              </p>
            )}
            {conflicts.map((item) => (
              <p
                className={css.info}
                key={item.id}
                tabIndex={-1}
                data-item={item.id}
              >
                {item.title} · Conflicting edits.{' '}
                <a
                  href={
                    '/projects?id=' +
                    encodeURIComponent(project) +
                    '&tab=shared'
                  }
                  target="_blank"
                  rel="noreferrer"
                >
                  Compare versions
                </a>
              </p>
            ))}
            {!open.length && !conflicts.length && (
              <p className={css.empty}>
                {items.length ? 'All caught up.' : 'No shared items yet.'}
              </p>
            )}
            {tab === 'Timeline' ? (
              <>
                {!!missing.length && (
                  <>
                    <button
                      type="button"
                      className={css.toggle}
                      aria-expanded={undated}
                      onClick={() => setUndated(!undated)}
                    >
                      {missing.length} without a date{' '}
                      <span>{undated ? 'Hide ↑' : 'Show ↓'}</span>
                    </button>
                    {undated && missing.map((x) => row(x))}
                  </>
                )}
                {open.length > 0 && missing.length === open.length && (
                  <p className={css.empty}>
                    Set a due date to see an item here.
                  </p>
                )}
                <MilestoneTimeline
                  milestones={open}
                  today={today}
                  disabled={busy || !canEdit}
                  renderLabel={(id, date) =>
                    row(open.find((x) => x.id === id)!, date)
                  }
                  onPick={(id) => dateFor(open.find((x) => x.id === id)!)}
                  onMove={(id, target) => {
                    const item = open.find((x) => x.id === id)!
                    if (item.confirmed) dateFor(item, target)
                    else save(id, { ...item.data, target }, item)
                  }}
                />
              </>
            ) : byPhase ? (
              phases.map((phase) => {
                const group = open.filter((x) => x.phase === phase)
                if (!group.length) return null
                const n = done.filter((x) => x.phase === phase).length
                const folded = collapsed.has(phase)
                return (
                  <section key={phase} className={css.phase}>
                    <button
                      type="button"
                      aria-expanded={!folded}
                      onClick={() => {
                        const next = new Set(collapsed)
                        if (folded) next.delete(phase)
                        else next.add(phase)
                        setCollapsed(next)
                      }}
                    >
                      {folded ? (
                        <ChevronRight size={17} />
                      ) : (
                        <ChevronDown size={17} />
                      )}
                      {phase || 'No phase'}{' '}
                      <small>
                        {n} of {group.length + n} done
                      </small>
                    </button>
                    <progress
                      value={n}
                      max={group.length + n}
                      aria-label={(phase || 'No phase') + ' progress'}
                    />
                    {!folded && group.map((x) => row(x))}
                  </section>
                )
              })
            ) : (
              lanes.map((lane) => {
                const group = open.filter((x) => x.lane === lane)
                if (!group.length) return null
                return (
                  <section key={lane}>
                    <h3 className={css.heading} data-lane={lane}>
                      {laneNames[lane]} · {group.length}
                    </h3>
                    {group.map((x) => row(x))}
                  </section>
                )
              })
            )}
            {!!done.length && (
              <>
                <button
                  type="button"
                  className={css.toggle}
                  aria-expanded={completed}
                  onClick={() => setCompleted(!completed)}
                >
                  Completed · {done.length}{' '}
                  {completed ? (
                    <ChevronDown size={16} />
                  ) : (
                    <ChevronRight size={16} />
                  )}
                </button>
                {completed && done.map((x) => row(x))}
              </>
            )}
          </div>
          {canEdit && (
            <div className={css.footer}>
              {error && !edit ? (
                <p role="alert">{error}</p>
              ) : (
                notice && (
                  <div role="status">
                    {notice.text}
                    {canUndo && (
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => {
                          if (notice.undo)
                            update.mutate(notice.undo, {
                              onSuccess: () => setNotice(undefined),
                            })
                        }}
                      >
                        Undo
                      </button>
                    )}
                  </div>
                )
              )}
              <form
                onSubmit={(e) => {
                  e.preventDefault()
                  if (busy || !draft.trim()) return
                  quick.current ??= crypto.randomUUID()
                  save(
                    quick.current,
                    planData({
                      title: draft,
                      target: null,
                      done: false,
                      confirmed: false,
                      lane: 'next',
                      rank: planRank(items, 'next'),
                      phase: '',
                    }),
                    undefined,
                    true,
                  )
                }}
              >
                <input
                  aria-label="Add an item to Next"
                  maxLength={160}
                  placeholder="Add to Next…"
                  enterKeyHint="done"
                  autoComplete="off"
                  value={draft}
                  disabled={busy}
                  onChange={(e) => setDraft(e.target.value)}
                />
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => {
                    quick.current ??= crypto.randomUUID()
                    openEditor({
                      id: quick.current,
                      title: draft,
                      fromDraft: true,
                    })
                  }}
                >
                  Details
                </button>
                <button
                  type="submit"
                  className={css.primary}
                  disabled={busy || !draft.trim()}
                >
                  Add
                </button>
              </form>
            </div>
          )}
          {edit && canEdit && (
            <PlanEditor
              edit={edit}
              items={items}
              today={today}
              pending={busy}
              error={error ?? undefined}
              close={() => {
                update.reset()
                setEdit(undefined)
              }}
              save={submit}
            />
          )}
        </>
      )}
    </section>
  )
}
