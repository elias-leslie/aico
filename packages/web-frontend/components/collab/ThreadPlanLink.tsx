import {
  draftId,
  laneNames,
  planData,
  planItems,
} from '@aico/shared/project-plan'
import type {
  TeamThread,
  ThreadPlan,
  ThreadSnapshot,
} from '@aico/shared/team-threads'
import { threadSubject } from '@aico/shared/team-threads'
import { useState } from 'react'
import { ApiError } from '@/lib/api-fetch'
import { localDay } from '@/lib/quota-usage'
import { PlanEditor } from '../projects/PlanEditor'
import type { usePlanRecords } from '../projects/use-plan'
import { planTitle } from './TeamConversation'
import css from './TeamThreads.module.css'
import { byline } from './ThreadList'

export function planInfo(item: ThreadPlan) {
  return [item.done ? 'Completed' : laneNames[item.lane], item.target]
    .filter(Boolean)
    .join(' · ')
}

export function ThreadPlanLink({
  thread,
  snapshot,
  records,
  settle,
  busy,
  link,
  cancel,
}: {
  thread: TeamThread
  snapshot: ThreadSnapshot
  records: ReturnType<typeof usePlanRecords>
  settle: boolean
  busy: boolean
  link: (
    id: string,
    version: string,
    answerId?: string,
    summary?: string,
  ) => void
  cancel: () => void
}) {
  const source = thread.root.id
  const [id] = useState(() => draftId({ messageId: source }))
  const exact = records.items.find((item) => item.messageId === source)
  const words = new Set(
    threadSubject(thread)
      .toLocaleLowerCase()
      .match(/[\p{L}\p{N}]+/gu),
  )
  const score = (item: ThreadPlan) =>
    (item.title.toLocaleLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).filter(
      (word) => words.has(word),
    ).length
  const [answer, setAnswer] = useState('')
  const [summary, setSummary] = useState('')
  const choices = snapshot.plans
    .filter((plan) => settle || !thread.planIds.includes(plan.id))
    .sort(
      (a, b) =>
        Number(b.id === exact?.id) - Number(a.id === exact?.id) ||
        Number(a.done) - Number(b.done) ||
        score(b) - score(a),
    )
  // The record write can arrive before the refreshed discussion projection.
  if (
    settle &&
    exact &&
    !exact.conflict &&
    !choices.some((item) => item.id === exact.id)
  )
    choices.unshift({ ...exact, references: [] })
  const [selection, setSelection] = useState<ThreadPlan | undefined>(choices[0])
  const [editing, setEditing] = useState(false)
  const picked = selection ?? choices[0]
  const changed =
    !!picked &&
    !choices.some(
      (plan) => plan.id === picked.id && plan.version === picked.version,
    )
  function apply(item: Pick<ThreadPlan, 'id' | 'version'>) {
    link(
      item.id,
      item.version,
      answer || undefined,
      summary.trim() || undefined,
    )
  }
  const update = records.update
  return (
    <>
      <div className={css.scroll}>
        <div className={css.fields}>
          <small>From this thread</small>
          <strong>{threadSubject(thread)}</strong>
          <div className={css.tabs}>
            <button
              type="button"
              aria-pressed={!editing}
              onClick={() => setEditing(false)}
            >
              Link existing
            </button>
            {records.snapshot?.canEdit && !exact && (
              <button
                type="button"
                aria-pressed={editing}
                onClick={() => {
                  update.reset()
                  setEditing(true)
                }}
              >
                Add new
              </button>
            )}
          </div>
          {picked ? (
            <>
              <label>
                Plan item
                <select
                  value={picked.id}
                  onChange={(e) =>
                    setSelection(
                      choices.find((item) => item.id === e.target.value),
                    )
                  }
                >
                  {changed &&
                    !choices.some((item) => item.id === picked.id) && (
                      <option value={picked.id} disabled>
                        {picked.title}
                      </option>
                    )}
                  {choices.map((item) => (
                    <option key={item.id} value={item.id}>
                      {item.title} · {planInfo(item)}
                    </option>
                  ))}
                </select>
              </label>
              {changed ? (
                <p role="alert">
                  The item changed.{' '}
                  <button
                    type="button"
                    onClick={() =>
                      setSelection(
                        choices.find((item) => item.id === picked.id),
                      )
                    }
                  >
                    Review latest
                  </button>
                </p>
              ) : (
                <p>
                  {planInfo(picked)} · Linking keeps the wording, priority and
                  date.
                </p>
              )}
            </>
          ) : (
            <p>
              {exact
                ? 'This message already has a Plan item.'
                : 'No other items to link.'}
            </p>
          )}
          {settle && (
            <>
              {!!thread.replies.length && (
                <label>
                  Chosen answer · optional
                  <select
                    value={answer}
                    onChange={(event) => setAnswer(event.target.value)}
                  >
                    <option value="">No answer selected</option>
                    {thread.replies.map((reply) => (
                      <option key={reply.id} value={reply.id}>
                        {byline(reply, snapshot.me)} · {reply.text}
                      </option>
                    ))}
                  </select>
                </label>
              )}
              <label>
                Decision summary · optional
                <textarea
                  value={summary}
                  rows={2}
                  maxLength={500}
                  onChange={(event) => setSummary(event.target.value)}
                />
              </label>
              <p>
                Settling closes all outstanding requests. The Plan item keeps
                its current status.
              </p>
            </>
          )}
        </div>
      </div>
      <div className={css.footer}>
        <button type="button" onClick={cancel}>
          Cancel
        </button>
        <button
          type="button"
          className={css.primary}
          disabled={!picked || changed || busy}
          onClick={() => apply(picked)}
        >
          {settle ? 'Link & settle' : 'Link to Plan'}
        </button>
      </div>
      {editing && (
        <PlanEditor
          edit={{
            id,
            title: planTitle(threadSubject(thread)),
            messageId: source,
          }}
          items={records.items}
          today={localDay(Date.now())}
          pending={update.isPending}
          error={
            update.error
              ? update.error instanceof ApiError
                ? update.error.message
                : 'Couldn’t save to Plan. Try again.'
              : undefined
          }
          submitLabel={settle ? 'Add & settle' : 'Add to Plan'}
          close={() => setEditing(false)}
          save={(fields) => {
            const heads = records.snapshot?.records.find(
              (r) => r.kind === 'milestone' && r.id === id,
            )?.heads
            const parents =
              heads?.length === 1 && heads[0].data === null
                ? [heads[0].version]
                : undefined
            update.mutate(
              {
                action: 'save',
                kind: 'milestone',
                id,
                data: planData(fields),
                parents,
              },
              {
                onSuccess(next) {
                  const item = planItems(next.records).find(
                    (item) => item.messageId === source && !item.conflict,
                  )
                  if (!item) return
                  setEditing(false)
                  // The signed message ID already links newly created work.
                  if (settle) {
                    setSelection({ ...item, references: [] })
                    apply(item)
                  } else cancel()
                },
              },
            )
          }}
        />
      )}
    </>
  )
}
