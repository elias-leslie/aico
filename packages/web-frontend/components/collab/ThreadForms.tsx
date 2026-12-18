import type {
  TeamThread,
  ThreadAction,
  ThreadPlan,
  ThreadSnapshot,
} from '@aico/shared/team-threads'
import { threadSubject } from '@aico/shared/team-threads'
import { useState } from 'react'
import type { Team, TeamAgentTarget, TeamMessage } from '@/lib/api/project-team'
import { AgentPicker } from './TeamComposer'
import { MessageText } from './TeamConversation'
import { driveText } from './TeamDriveLinks'
import css from './TeamThreads.module.css'
import { byline, timestamp, title } from './ThreadList'
import {
  discussionReferences,
  ReferencePicker,
  type Selection,
  ThreadReferences,
} from './ThreadReferences'

export type ThreadChange = Omit<ThreadAction, 'roomId' | 'id'>
export type ThreadForm = 'start' | 'reference' | 'ask' | 'request'

function Recipients({
  snapshot,
  selected,
  change,
}: {
  snapshot: ThreadSnapshot
  selected: string[]
  change: (ids: string[]) => void
}) {
  return (
    <fieldset className={css.recipients}>
      <legend>Request a reply</legend>
      {snapshot.members
        .filter((member) => member.canRespond !== false)
        .map((member) => (
          <label key={member.id}>
            <input
              type="checkbox"
              checked={selected.includes(member.id)}
              onChange={(e) =>
                change(
                  e.target.checked
                    ? [...selected, member.id]
                    : selected.filter((id) => id !== member.id),
                )
              }
            />
            {member.name}
            {member.id === snapshot.me ? ' · You' : ''}
          </label>
        ))}
      <small>Only people you select will see this in Needs you.</small>
    </fieldset>
  )
}

export type ThreadDraft = {
  text?: string
  url?: string
  selected?: Selection[]
  requested?: string[]
  agent?: TeamAgentTarget
  mode?: ThreadAction['mode']
}
export function ThreadFormView({
  team,
  snapshot,
  view,
  message,
  thread,
  plan,
  save,
  busy,
  cancel,
  drafts,
  formKey,
}: {
  drafts: Map<string, ThreadDraft>
  formKey: string
  team: Team
  snapshot: ThreadSnapshot
  view: ThreadForm
  message?: TeamMessage
  thread?: TeamThread
  plan?: ThreadPlan
  save: (action: ThreadChange) => void
  busy: boolean
  cancel: () => void
}) {
  const [saved, setSaved] = useState<ThreadDraft>(
    () => drafts.get(formKey) ?? {},
  )
  const { text = '', url = '', selected = [], agent, mode = 'review' } = saved
  function patch(change: ThreadDraft) {
    const next = { ...drafts.get(formKey), ...change }
    drafts.set(formKey, next)
    setSaved(next)
  }
  const requested = (saved.requested ?? thread?.requested ?? []).filter((id) =>
    snapshot.members.some((m) => m.id === id && m.canRespond !== false),
  )
  const [pending, setPending] = useState(false)
  const [agentReady, setAgentReady] = useState(false)
  const [adding, setAdding] = useState(!!selected.length || !!url)
  const newRequest = view === 'request' && !!plan
  const start = view === 'start' || newRequest
  const ask = view === 'ask'
  const reference = view === 'reference'
  const source = thread?.root ?? message
  const draft = driveText(text.trim(), 'wire')
  const inputs = selected.map((item) => item.input)
  const references = inputs.length ? { references: inputs } : {}
  const caption = ask
    ? 'Ask agent'
    : reference
      ? 'Attach to ' + (plan ? 'item' : 'thread')
      : newRequest
        ? 'Send request'
        : start
          ? 'Start thread'
          : 'Save request'
  const blocked =
    busy ||
    pending ||
    !!url.trim() ||
    (reference && !inputs.length) ||
    (ask && (!agentReady || !agent || !draft || !snapshot.canAskAgent)) ||
    (start && !message && !draft && (!inputs.length || newRequest)) ||
    (newRequest && !requested.length)
  function submit() {
    if (blocked) return
    if (ask)
      save({
        action: 'ask-agent',
        text: draft,
        mode,
        target: agent,
        ...references,
      })
    else if (reference) save({ action: 'reference', ...references })
    else if (start)
      save({
        action: 'start',
        requested,
        ...references,
        ...(message
          ? { messageId: message.id }
          : {
              text:
                draft ||
                (inputs[0]?.kind === 'file'
                  ? 'Shared a file'
                  : selected[0].title),
            }),
      })
    else save({ action: 'request', requested })
  }
  const existing = thread
    ? discussionReferences(thread, snapshot)
    : (plan?.references ?? [])
  const picker = (
    <ReferencePicker
      project={snapshot.project}
      team={team}
      selected={selected}
      change={(selected) => patch({ selected })}
      url={url}
      setUrl={(url) => patch({ url })}
      busy={busy}
      pending={setPending}
    />
  )
  return (
    <>
      <div className={css.scroll}>
        <fieldset className={css.fields} disabled={busy}>
          {source && (
            <div className={css.body}>
              <small>
                {byline(source, snapshot.me)} · {timestamp(source.at)}
              </small>
              <MessageText
                text={thread ? threadSubject(thread) : title(source)}
              />
              {message?.attachments.map((file) => (
                <small key={file.id}>{file.name}</small>
              ))}
            </div>
          )}
          {plan && (
            <p>
              <small>Plan item</small>
              <br />
              <strong>{plan.title}</strong>
            </p>
          )}
          {(reference || ask) && !!existing.length && (
            <ThreadReferences
              references={existing}
              project={snapshot.project}
              members={snapshot.members}
            />
          )}
          {ask && (
            <>
              <AgentPicker
                onReady={setAgentReady}
                project={snapshot.project}
                roomId={snapshot.roomId}
                agent={agent}
                choose={(agent) => patch({ agent })}
                locked={busy}
                context={
                  plan
                    ? 'Includes the Plan item and its available references.'
                    : 'Includes the discussion, linked work and available references.'
                }
              />
              <label>
                What can the agent do?
                <select
                  value={mode}
                  onChange={(e) =>
                    patch({ mode: e.target.value as ThreadAction['mode'] })
                  }
                >
                  <option value="review">Review and suggest</option>
                  <option value="work">Do the work and report back</option>
                  <option value="plan">Link or add to Plan</option>
                </select>
              </label>
            </>
          )}
          {(ask || (start && !message)) && (
            <label>
              {ask
                ? 'Instructions'
                : newRequest
                  ? 'What do you need?'
                  : 'Start a discussion'}
              <textarea
                rows={4}
                maxLength={3200}
                value={text}
                onChange={(e) => patch({ text: e.target.value })}
                placeholder={
                  ask
                    ? 'What should the agent check or change?'
                    : 'Ask a question, share an idea or paste a link…'
                }
              />
            </label>
          )}
          {(start || view === 'request') && (
            <Recipients
              snapshot={snapshot}
              selected={requested}
              change={(requested) => patch({ requested })}
            />
          )}
          {reference
            ? picker
            : (start || ask) && (
                <details
                  open={adding}
                  onToggle={(event) => setAdding(event.currentTarget.open)}
                >
                  <summary>
                    Add reference
                    {selected.length ? ' · ' + selected.length : ''}
                    {(pending || !!url.trim()) && ' · Finish attaching'}
                  </summary>
                  {adding && picker}
                </details>
              )}
        </fieldset>
      </div>
      <div className={css.footer}>
        <button
          type="button"
          disabled={busy}
          onClick={() => {
            drafts.delete(formKey)
            cancel()
          }}
        >
          Cancel
        </button>
        <button
          type="button"
          disabled={blocked}
          className={css.primary}
          onClick={submit}
        >
          {caption}
        </button>
      </div>
    </>
  )
}

export function SettleThread({
  snapshot,
  thread,
  link,
  save,
  busy,
}: {
  snapshot: ThreadSnapshot
  thread: TeamThread
  link: () => void
  save: (action: ThreadChange) => void
  busy: boolean
}) {
  const pending = thread.requested
    .map((id) => snapshot.members.find((m) => m.id === id)?.name ?? id)
    .join(', ')
  return (
    <div className={css.scroll}>
      <fieldset className={css.fields} disabled={busy}>
        <strong>{threadSubject(thread)}</strong>
        <p>
          {pending
            ? 'Settling closes outstanding requests for ' + pending + '. '
            : ''}
          You can still find this thread in search.
        </p>
        <button type="button" onClick={link}>
          Link or add to Plan
        </button>
        {thread.replies.map((post) => (
          <button
            className={css.choice}
            type="button"
            key={post.id}
            onClick={() =>
              save({ action: 'settle', outcome: 'answered', answerId: post.id })
            }
          >
            <strong>Use as answer · {byline(post, snapshot.me)}</strong>
            <span>{post.text}</span>
          </button>
        ))}
        <button
          type="button"
          onClick={() => save({ action: 'settle', outcome: 'noted' })}
        >
          Keep for reference
        </button>
        <button
          type="button"
          onClick={() => save({ action: 'settle', outcome: 'dismissed' })}
        >
          Dismiss
        </button>
      </fieldset>
    </div>
  )
}
