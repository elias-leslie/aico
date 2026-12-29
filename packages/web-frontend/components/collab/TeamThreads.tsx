import type { TeamThread, ThreadAction } from '@aico/shared/team-threads'
import { type ReactNode, useLayoutEffect, useRef, useState } from 'react'
import type { Team, TeamMessage } from '@/lib/api/project-team'
import type { PlanDiscussion } from '@/lib/api/team-threads'
import { ApiError } from '@/lib/api-fetch'
import type { usePlanRecords } from '../projects/use-plan'
import css from './TeamThreads.module.css'
import { ThreadDetail } from './ThreadDetail'
import { ThreadEditor } from './ThreadEditor'
import {
  SettleThread,
  type ThreadChange,
  type ThreadDraft,
  type ThreadForm,
  ThreadFormView,
} from './ThreadForms'
import { ThreadList, type ThreadListMemory } from './ThreadList'
import { ThreadPlanLink } from './ThreadPlanLink'
import type { useTeamThreads } from './use-team-threads'

// View state lives for one room, including when Plan or chat replaces the panel.
export type ThreadMemory = ThreadListMemory & {
  room: string
  forms: Map<string, ThreadDraft>
  retry?: { payload: string; id: string }
}

export type ThreadEntry =
  | PlanDiscussion
  | { action: 'start'; message: TeamMessage }
  | { action: 'list' }
type Page = {
  view:
    | ThreadForm
    | 'list'
    | 'thread'
    | 'edit'
    | 'settle'
    | 'link'
    | 'planSettle'
  id?: string
  plan?: string
  message?: TeamMessage
}
const headings = {
  list: 'Threads',
  thread: 'Thread',
  edit: 'Edit thread',
  start: 'New thread',
  ask: 'Ask agent',
  reference: 'Add reference',
  request: 'Request a reply',
  settle: 'Settle thread',
  link: 'Link to Plan',
  planSettle: 'Plan & settle',
}

function firstPage(entry: ThreadEntry): Page {
  if (entry.action === 'thread') return { view: 'thread', id: entry.id }
  if (entry.action === 'start') return { view: 'start', message: entry.message }
  if (entry.action === 'list' || entry.action === 'plan')
    return { view: 'list' }
  return { view: entry.action, plan: entry.plan }
}

export function TeamThreads({
  team,
  entry,
  threads,
  records,
  header,
  openPlan,
  drafts,
  memory,
  fromPlan,
  retract,
  saveDraft,
}: {
  team: Team
  entry: ThreadEntry
  threads: ReturnType<typeof useTeamThreads>
  records: ReturnType<typeof usePlanRecords>
  header: (heading: string, back?: () => void) => ReactNode
  openPlan: (id?: string) => void
  memory: ThreadMemory
  fromPlan?: boolean
  retract?: (id: string) => void
  drafts: Record<string, string>
  saveDraft: (id: string, text: string) => void
}) {
  const [page, setPage] = useState(() => firstPage(entry))
  const { query, update, snapshot } = threads
  const thread = snapshot?.threads.find((t) => t.id === page.id)
  const plan = snapshot?.plans.find((item) => item.id === page.plan)
  const busy = update.isPending || records.update.isPending
  const formKey = JSON.stringify([
    page.view,
    page.id,
    page.plan,
    page.message?.id,
  ])
  const section = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    if (page.view !== 'list') section.current?.focus({ preventScroll: true })
  }, [page])
  function go(next: Page) {
    update.reset()
    setPage(next)
  }
  function back() {
    if (page.plan || (fromPlan && page.view === 'thread')) openPlan(page.plan)
    else if (page.view === 'planSettle') go({ view: 'settle', id: page.id })
    else if (page.id && page.view !== 'thread')
      go({ view: 'thread', id: page.id })
    else go({ view: 'list' })
  }
  function save(change: ThreadChange) {
    if (!snapshot || busy) return
    const body = {
      roomId: snapshot.roomId,
      ...(thread && { threadId: thread.id, version: thread.version }),
      ...(plan && { planId: plan.id, planVersion: plan.version }),
      ...change,
    }
    const payload = JSON.stringify(body)
    if (memory.retry?.payload !== payload)
      memory.retry = { payload, id: crypto.randomUUID() }
    const action: ThreadAction = { ...body, id: memory.retry.id }
    update.mutate(action, {
      onSuccess(next) {
        memory.retry = undefined
        memory.forms.delete(formKey)
        if (
          thread &&
          (change.action === 'reply' || change.action === 'answer')
        ) {
          saveDraft(thread.id, '')
          return
        }
        if (plan && change.action === 'reference') {
          openPlan(plan.id)
          return
        }
        const id = next.threadId ?? action.threadId ?? action.messageId
        if (id) go({ view: 'thread', id })
        else back()
      },
    })
  }
  function show(selected: TeamThread) {
    if (plan)
      save({ action: 'link', threadId: selected.id, version: selected.version })
    else go({ view: 'thread', id: selected.id })
  }
  const { view } = page
  const name = page.plan && view === 'link' ? 'Link thread' : headings[view]
  const accepted = snapshot?.roomId === team.roomId && snapshot.me === team.me
  const unavailable = !accepted || (page.id && !thread) || (page.plan && !plan)
  const canSend = team.canSend && snapshot?.canSend
  return (
    <>
      {header(name, view === 'list' ? undefined : back)}
      <div
        className={css.scene}
        ref={section}
        tabIndex={-1}
        onKeyDown={(e) => {
          if (
            e.key === 'Escape' &&
            view !== 'list' &&
            !e.nativeEvent.isComposing &&
            e.currentTarget.contains(e.target as Node)
          ) {
            e.stopPropagation()
            back()
          }
        }}
      >
        {query.isError && (
          <p className={css.error} role="alert">
            Couldn’t refresh threads.{' '}
            <button type="button" onClick={() => void query.refetch()}>
              Retry
            </button>
          </p>
        )}
        {update.error && (
          <p className={css.error} role="alert">
            {update.error instanceof ApiError
              ? update.error.message
              : 'Couldn’t save. Check your connection and try again.'}
          </p>
        )}
        {query.isPending ? (
          <p role="status" className={css.empty}>
            Loading threads…
          </p>
        ) : !snapshot || unavailable ? (
          !query.isError && (
            <p role="status" className={css.empty}>
              This discussion or Plan item isn’t available here.
            </p>
          )
        ) : (
          <>
            {view === 'list' && (
              <ThreadList
                memory={memory}
                snapshot={snapshot}
                show={show}
                start={canSend ? () => go({ view: 'start' }) : undefined}
              />
            )}
            {thread && view === 'thread' ? (
              <ThreadDetail
                retract={retract}
                positions={memory.scroll}
                snapshot={snapshot}
                thread={thread}
                busy={busy}
                save={save}
                openPlan={openPlan}
                go={(view) => go({ view, id: thread.id })}
                draft={drafts[thread.id] ?? ''}
                setDraft={(text) => saveDraft(thread.id, text)}
              />
            ) : view === 'list' ? null : !canSend ||
              (view === 'ask' && !snapshot.canAskAgent) ||
              (view === 'edit' && !thread?.canEdit) ? (
              <p role="status" className={css.empty}>
                You don’t have access to this action.
              </p>
            ) : view === 'edit' && thread ? (
              <ThreadEditor
                key={thread.id}
                thread={thread}
                busy={busy}
                save={save}
                cancel={back}
              />
            ) : view === 'link' && plan ? (
              <ThreadList snapshot={snapshot} link={plan} show={show} />
            ) : thread && (view === 'link' || view === 'planSettle') ? (
              <ThreadPlanLink
                thread={thread}
                snapshot={snapshot}
                records={records}
                settle={view === 'planSettle'}
                busy={busy}
                cancel={back}
                link={(planId, planVersion, answerId, summary) =>
                  save({
                    action: view === 'planSettle' ? 'settle' : 'link',
                    planId,
                    planVersion,
                    ...(view === 'planSettle' && {
                      outcome: 'planned' as const,
                      answerId,
                      summary,
                    }),
                  })
                }
              />
            ) : view === 'settle' && thread ? (
              <SettleThread
                snapshot={snapshot}
                thread={thread}
                busy={busy}
                save={save}
                link={() => go({ view: 'planSettle', id: thread.id })}
              />
            ) : (
              (view === 'reference' ||
                view === 'ask' ||
                view === 'start' ||
                view === 'request') && (
                <ThreadFormView
                  formKey={formKey}
                  drafts={memory.forms}
                  team={team}
                  snapshot={snapshot}
                  view={view}
                  message={page.message}
                  thread={thread}
                  plan={plan}
                  save={save}
                  busy={busy}
                  cancel={back}
                />
              )
            )}
          </>
        )}
      </div>
    </>
  )
}
