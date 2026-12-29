import type { TeamThread, ThreadSnapshot } from '@aico/shared/team-threads'
import {
  Bot,
  Check,
  ClipboardList,
  Pencil,
  Plus,
  UserRound,
} from 'lucide-react'
import { useLayoutEffect, useRef } from 'react'
import { FirstLaunch } from './FirstLaunch'
import { MessageText } from './TeamConversation'
import { driveText } from './TeamDriveLinks'
import css from './TeamThreads.module.css'
import type { ThreadChange } from './ThreadForms'
import {
  byline,
  face,
  RequestStatus,
  timestamp,
  title,
  useThreadScroll,
} from './ThreadList'
import { planInfo } from './ThreadPlanLink'
import { discussionReferences, ThreadReferences } from './ThreadReferences'

const outcomes = {
  answered: 'Answer chosen',
  noted: 'Kept for reference',
  planned: 'Linked to Plan',
  dismissed: 'Dismissed',
}

export function ThreadDetail({
  thread,
  snapshot,
  go,
  openPlan,
  save,
  busy,
  draft,
  setDraft,
  positions,
  retract,
}: {
  retract?: (id: string) => void
  positions: Map<string, number>
  thread: TeamThread
  snapshot: ThreadSnapshot
  go: (
    view: 'edit' | 'ask' | 'reference' | 'request' | 'link' | 'settle',
  ) => void
  openPlan: (id: string) => void
  save: (action: ThreadChange) => void
  busy: boolean
  draft: string
  setDraft: (text: string) => void
}) {
  const { root, settled, conflict } = thread
  const revision = thread.revisions?.at(-1)
  const discussion = useThreadScroll(positions, thread.id)
  const last = thread.replies.at(-1)
  const previous = useRef(last?.id)
  useLayoutEffect(() => {
    const area = discussion.current
    if (
      area &&
      last?.author === snapshot.me &&
      last.id !== previous.current &&
      !last.agent
    )
      area.scrollTop = area.scrollHeight
    previous.current = last?.id
  }, [last, snapshot.me, discussion])
  const write = snapshot.canSend && !settled
  const needs = thread.requested.includes(snapshot.me)
  const linked = snapshot.plans.filter((item) =>
    thread.planIds.includes(item.id),
  )
  const references = discussionReferences(thread, snapshot)
  const text = driveText(draft.trim(), 'wire')
  return (
    <>
      <div className={css.scroll} ref={discussion}>
        <div className={css.rootPost}>
          <div className={css.meta}>
            {face(root, snapshot.me)}{' '}
            <strong>{byline(root, snapshot.me)}</strong>
            <RequestStatus thread={thread} snapshot={snapshot} />
          </div>
          {revision?.title && <h3 className={css.subject}>{revision.title}</h3>}
          <div className={revision?.title ? undefined : css.subject}>
            <MessageText text={revision?.text ?? title(root)} />
          </div>
          <small>{timestamp(root.at)}</small>
          {snapshot.project === 'seeyousunday' &&
            write &&
            !revision &&
            !conflict && (
              <FirstLaunch
                key={snapshot.roomId + root.id}
                threadId={thread.id}
                version={root.id}
                roomId={snapshot.roomId}
              />
            )}
          {revision && (
            <details>
              <summary>Edited {timestamp(revision.at)} · View history</summary>
              {thread.revisions
                ?.slice(0, -1)
                .reverse()
                .map((edit) => (
                  <div key={edit.id} className={css.fields}>
                    <small>{timestamp(edit.at)}</small>
                    {edit.title && <strong>{edit.title}</strong>}
                    <MessageText text={edit.text} />
                  </div>
                ))}
              <div className={css.fields}>
                <small>Original chat message · {timestamp(root.at)}</small>
                <MessageText text={title(root)} />
              </div>
            </details>
          )}
          {conflict && (
            <p role="alert">
              A decision made offline couldn’t be applied.{' '}
              {snapshot.members.find((m) => m.id === conflict.by)?.name ??
                conflict.by}{' '}
              chose “{outcomes[conflict.outcome]}” at {timestamp(conflict.at)}.
              Review the latest discussion before settling.
            </p>
          )}
          {settled && (
            <p className={css.outcome}>
              <strong>{outcomes[settled.outcome]}</strong>
              <small>
                Settled by{' '}
                {snapshot.members.find((m) => m.id === settled.by)?.name ??
                  settled.by}{' '}
                · {timestamp(settled.at)}
              </small>
              {settled.summary}
            </p>
          )}
          <ThreadReferences
            project={snapshot.project}
            references={references}
            members={snapshot.members}
          />
          {linked.map((item) => (
            <button
              key={item.id}
              type="button"
              className={css.choice}
              onClick={() => openPlan(item.id)}
            >
              <strong>{item.title}</strong>
              <small>Plan · {planInfo(item)}</small>
            </button>
          ))}
          {write && (
            <div className={css.tools}>
              {thread.canEdit && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => go('edit')}
                >
                  <Pencil size={15} aria-hidden />
                  Edit thread
                </button>
              )}
              <button
                type="button"
                disabled={busy}
                onClick={() => go('reference')}
              >
                <Plus size={16} aria-hidden />
                Add reference
              </button>
              <button type="button" disabled={busy} onClick={() => go('link')}>
                <ClipboardList size={15} aria-hidden />
                Link to Plan
              </button>
            </div>
          )}
        </div>
        {thread.replies.map((post) => (
          <article
            key={post.id}
            className={css.reply}
            data-accepted={post.id === settled?.answerId}
          >
            {face(post, snapshot.me)}
            <div className={css.body}>
              <div className={css.meta}>
                <strong>{byline(post, snapshot.me)}</strong>
                <small>{timestamp(post.at)}</small>
                {retract &&
                  post.canRetract &&
                  snapshot.canSend &&
                  post.author === snapshot.me && (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => retract(post.id)}
                    >
                      Retract
                    </button>
                  )}
                {post.id === settled?.answerId ? (
                  <b>Chosen answer</b>
                ) : (
                  post.answer && <b>Answered</b>
                )}
              </div>
              <MessageText text={post.text} />
            </div>
          </article>
        ))}
        {write && (
          <div className={css.actions}>
            <button type="button" disabled={busy} onClick={() => go('request')}>
              <UserRound size={15} aria-hidden />
              {thread.requested.length ? 'Change request' : 'Request a reply'}
            </button>
            <button type="button" disabled={busy} onClick={() => go('settle')}>
              <Check size={16} aria-hidden />
              Settle
            </button>
          </div>
        )}
      </div>
      {write ? (
        <div className={css.compose}>
          <div className={css.editor}>
            <textarea
              aria-label="Reply in this thread"
              rows={2}
              placeholder="Reply in this thread…"
              value={draft}
              maxLength={3200}
              disabled={busy}
              onChange={(e) => setDraft(e.target.value)}
            />
            <div className={css.tools}>
              {snapshot.canAskAgent && (
                <button type="button" disabled={busy} onClick={() => go('ask')}>
                  <Bot size={17} aria-hidden />
                  Ask agent
                </button>
              )}
              <button
                type="button"
                className={needs ? css.secondary : css.primary}
                disabled={busy || !text}
                onClick={() => save({ action: 'reply', text })}
              >
                Reply
              </button>
              {needs && (
                <button
                  type="button"
                  className={css.primary}
                  disabled={busy || !text}
                  onClick={() => save({ action: 'answer', text })}
                >
                  Answer
                </button>
              )}
            </div>
          </div>
          {needs && (
            <small>Answer clears your request and keeps the thread open.</small>
          )}
        </div>
      ) : (
        settled &&
        snapshot.canSend && (
          <div className={css.footer}>
            <button
              type="button"
              className={css.primary}
              disabled={busy}
              onClick={() => save({ action: 'reopen' })}
            >
              Reopen
            </button>
          </div>
        )
      )}
    </>
  )
}
