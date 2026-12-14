'use client'

import {
  keepPreviousData,
  useMutation,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query'
import { ChevronRight, ExternalLink, Send, Share2 } from 'lucide-react'
import { useEffect, useState } from 'react'
import { formatDateLong as date } from '@/lib/api/time'
import { ApiError, apiFetch } from '@/lib/api-fetch'
import css from './Milestones.module.css'
import shared from './ProjectsPage.module.css'

interface Item {
  id: string
  version: string
  title: string
  target: string | null
  confirmed: boolean
}
interface Suggestion {
  id: string
  kind: 'add' | 'date' | 'note'
  milestoneId?: string
  title?: string
  target?: string
  note?: string
  from: string
  at: number
  applicable: boolean
}
interface Share {
  version: string
  milestoneVersions: Record<string, string>
  sender: string | null
  recipient: string | null
  subject: string
  message: string
  active: boolean
  status?: 'shared' | 'sending' | 'sent' | 'unconfirmed'
  feedback: Suggestion[]
}
type Change =
  | { action: 'share'; approveShare: true }
  | { action: 'send'; subject: string; message: string; approveSend: true }
  | { action: 'revoke' }
  | { action: 'apply' | 'dismiss'; id: string }

export const sharingKey = (project: string) => [
  'projects',
  'timeline-share',
  project,
]
const link = '[Timeline link]'
const confirmsDate = (proposal: Suggestion, item?: Item) =>
  proposal.applicable &&
  proposal.kind === 'date' &&
  !!proposal.target &&
  item?.target === proposal.target

function SuggestionRow({
  item,
  proposal,
  disabled,
  act,
}: {
  item?: Item
  proposal: Suggestion
  disabled: boolean
  act: (change: Change) => void
}) {
  const { id, kind, target, note, from, at, applicable } = proposal
  const title = item?.title ?? proposal.title
  const confirms = confirmsDate(proposal, item)
  return (
    <article className={css.reply}>
      <small>
        {from} ·{' '}
        <time dateTime={new Date(at).toISOString()}>
          {new Date(at).toLocaleDateString('en-US', {
            month: 'short',
            day: 'numeric',
            year: 'numeric',
          })}
        </time>
      </small>
      {(title || target) && (
        <p>
          <strong>
            {kind === 'add' && 'Add '}
            {title ?? 'Milestone'}
          </strong>
          {target && ' · ' + date(target)}
        </p>
      )}
      {confirms ? (
        <p>This date works for the reviewer.</p>
      ) : (
        kind === 'date' &&
        item?.target && (
          <small>
            Current {item.confirmed ? 'confirmed' : 'tentative'} date ·{' '}
            {date(item.target)}
          </small>
        )
      )}
      {note && <p>{note}</p>}
      {kind !== 'note' && !applicable && (
        <small>This suggestion no longer matches the current plan.</small>
      )}
      <div className={css.actions}>
        {kind !== 'note' && applicable && (
          <button
            type="button"
            className="lantern-btn small"
            disabled={disabled}
            onClick={() => act({ action: 'apply', id })}
          >
            {confirms ? 'Confirm date' : 'Apply'}
          </button>
        )}
        <button
          type="button"
          className="lantern-btn small ghost"
          disabled={disabled}
          onClick={() => act({ action: 'dismiss', id })}
        >
          {kind === 'note' ? 'Mark read' : 'Dismiss'}
        </button>
      </div>
    </article>
  )
}

export function ShareTimeline({
  project,
  milestones,
  disabled,
  editing,
  refresh,
}: {
  project: string
  milestones: readonly Item[]
  disabled: boolean
  editing: boolean
  refresh: () => Promise<unknown>
}) {
  const client = useQueryClient()
  const path =
    '/api/projects/' + encodeURIComponent(project) + '/milestones/share'
  const mutationKey = sharingKey(project)
  const queryKey = [...mutationKey, milestones.map((m) => [m.id, m.version])]
  const query = useQuery({
    queryKey,
    queryFn: ({ signal }) =>
      apiFetch<Share>(path, { signal, cache: 'no-store' }),
    retry: false,
    gcTime: 0,
    placeholderData: keepPreviousData,
  })
  const data = query.data
  const [open, setOpen] = useState(false)
  const [edits, setEdits] = useState<
    Partial<Pick<Share, 'subject' | 'message'>>
  >({})
  const [notice, setNotice] = useState('')
  const change = useMutation({
    mutationKey,
    mutationFn: (input: Change & { version: string }) =>
      apiFetch<Share>(
        path,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(input),
        },
        'Couldn’t update timeline sharing.',
      ),
    retry: false,
    networkMode: 'always',
    onSuccess: async (next, input) => {
      await client.cancelQueries({ queryKey })
      client.setQueryData(queryKey, next)
      if (input.action === 'apply') {
        await refresh()
        setNotice(
          'Applied to your private roadmap. Share an update to show the change.',
        )
      }
      if (input.action === 'revoke') setNotice('Timeline link revoked.')
      if (input.action === 'share' && next.status === 'shared') {
        setNotice('Shared in Aico with ' + next.recipient + '. No email sent.')
        setOpen(false)
      }
      if (input.action === 'send' && next.status === 'sent') {
        setNotice('Timeline sent to ' + next.recipient + '.')
        setOpen(false)
      }
    },
    onError: async (error, input) => {
      if (
        input.action === 'send' ||
        input.action === 'share' ||
        (error instanceof ApiError && error.status === 409)
      )
        await Promise.all([refresh(), query.refetch()])
    },
  })
  // Another window may have fetched or changed the shared copy before
  // this tab's roadmap refreshed. Only offer to send the plan on screen.
  const versions = data?.milestoneVersions
  const stale =
    !!data &&
    !query.isPlaceholderData &&
    (!versions ||
      milestones.length !== Object.keys(versions).length ||
      milestones.some((m) => versions[m.id] !== m.version))
  const refreshPlan = stale && !change.isPending && !!versions
  useEffect(() => {
    if (refreshPlan) void refresh()
  }, [refreshPlan, refresh])
  // Keep edits mounted while the owner adjusts dates. An older server without
  // sharing support can still display and edit the roadmap.
  if (
    editing ||
    (query.error instanceof ApiError && query.error.status === 404)
  )
    return null
  if (!data)
    return query.error ? (
      <p role="alert">
        Couldn’t load timeline sharing.{' '}
        <button
          type="button"
          className="lantern-btn small"
          onClick={() => void query.refetch()}
        >
          Try again
        </button>
      </p>
    ) : null
  if (!Array.isArray(data.feedback)) return null
  const { sender, recipient, active, status, feedback, version } = data
  if (!milestones.length && !active && !feedback.length) return null
  const subject = edits.subject ?? data.subject
  const message = edits.message ?? data.message
  const validLink =
    message.split(link).length === 2 &&
    message.split(/\r?\n/).some((line) => line.trim() === link)
  const busy =
    disabled ||
    change.isPending ||
    query.isPlaceholderData ||
    query.isFetching ||
    query.isError ||
    status === 'sending'
  const shareable = !!recipient && !stale && milestones.length > 0
  const sendable = shareable && !!sender && !!subject.trim() && validLink
  const act = (input: Change) => {
    if (
      busy ||
      (input.action === 'share' && !shareable) ||
      (input.action === 'send' && !sendable) ||
      (input.action === 'apply' && stale)
    )
      return
    setNotice('')
    change.mutate({ ...input, version })
  }
  return (
    <section className={css.sharing} aria-label="Timeline sharing">
      <button
        type="button"
        className={css.shareButton}
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        <ChevronRight size={15} aria-hidden="true" />
        <Share2 size={15} aria-hidden="true" />
        Share timeline
        {active && (
          <small>
            {status === 'shared' ? 'Shared in Aico' : 'Shared copy active'}
          </small>
        )}
      </button>
      {query.error && (
        <p role="alert">
          Couldn’t refresh timeline sharing.{' '}
          <button
            type="button"
            className="lantern-btn small"
            onClick={() => void query.refetch()}
          >
            Try again
          </button>
        </p>
      )}
      {stale && !disabled && !change.isPending && (
        <p role="alert">
          The timeline has changed.{' '}
          <button
            type="button"
            className="lantern-btn small"
            onClick={() => void Promise.all([refresh(), query.refetch()])}
          >
            Refresh timeline
          </button>
        </p>
      )}
      {change.error &&
        !(status === 'unconfirmed' && change.variables.action === 'send') && (
          <p role="alert">
            {change.variables.action === 'send' &&
            !(change.error instanceof ApiError)
              ? 'Delivery unconfirmed. Check Gmail Sent before trying again.'
              : change.error.message}
          </p>
        )}
      {notice && <p role="status">{notice}</p>}
      {status === 'sending' && (
        <p role="status">
          Sending timeline…{' '}
          <button
            type="button"
            className="lantern-btn small ghost"
            disabled={query.isFetching}
            onClick={() => void query.refetch()}
          >
            Check status
          </button>
        </p>
      )}
      {status === 'unconfirmed' && (
        <p role="alert">
          Delivery unconfirmed. Any previous timeline link has been replaced.
          Check Gmail Sent before trying again.
        </p>
      )}
      {open && (
        <fieldset
          className={css.fields}
          disabled={change.isPending}
          aria-label="Share in Aico or email"
        >
          {!recipient ? (
            <p>
              Choose an approval contact with project access in Billing
              settings.
            </p>
          ) : (
            <p>
              Only <strong>{recipient}</strong> can open this copy on their Aico
              Roadmap after signing in.{' '}
              {active && 'Each update replaces the previous link.'}
            </p>
          )}
          {milestones.length ? (
            <div>
              <p>
                The timeline shows every milestone’s title, date and status
                (tentative, confirmed or completed). Notes, check-ins and AI
                reviews stay private.
              </p>
              <a
                className={css.preview}
                href={
                  '/review-timeline?project=' +
                  encodeURIComponent(project) +
                  '&id=preview'
                }
                target="_blank"
                rel="noreferrer"
              >
                Preview shared timeline{' '}
                <ExternalLink size={14} aria-hidden="true" />
              </a>
            </div>
          ) : (
            <p>Add a milestone to share an updated timeline.</p>
          )}
          <div className={css.actions}>
            {!!milestones.length && (
              <button
                type="button"
                className="lantern-btn small"
                disabled={busy || !shareable}
                onClick={() => act({ action: 'share', approveShare: true })}
              >
                {change.isPending && change.variables.action === 'share'
                  ? 'Sharing…'
                  : active
                    ? 'Update in Aico'
                    : 'Share in Aico'}
              </button>
            )}
            {!!milestones.length && <small>Shares without email</small>}
            {active && (
              <button
                type="button"
                className="lantern-btn small ghost"
                title="Remove access in Aico and by link"
                disabled={busy}
                onClick={() => act({ action: 'revoke' })}
              >
                Revoke link
              </button>
            )}
          </div>
          {!!milestones.length && (
            <>
              {sender ? (
                <p>
                  Email from <strong>{sender}</strong>
                </p>
              ) : (
                <p>Connect Gmail in Billing settings to send an email.</p>
              )}
              <label>
                Subject
                <input
                  className={shared.input}
                  maxLength={160}
                  value={subject}
                  onChange={(e) =>
                    setEdits({ ...edits, subject: e.target.value })
                  }
                />
              </label>
              <label>
                Message
                <textarea
                  className={shared.input}
                  rows={7}
                  maxLength={8000}
                  value={message}
                  onChange={(e) =>
                    setEdits({ ...edits, message: e.target.value })
                  }
                />
              </label>
              {validLink ? (
                <small>
                  Aico inserts the private link in place of [Timeline link].
                </small>
              ) : (
                <p role="alert">Keep [Timeline link] once, on its own line.</p>
              )}
              <div className={css.actions}>
                <button
                  type="button"
                  className="lantern-btn small primary"
                  disabled={busy || !sendable}
                  onClick={() =>
                    act({ action: 'send', subject, message, approveSend: true })
                  }
                >
                  <Send size={14} aria-hidden="true" />
                  {change.isPending && change.variables.action === 'send'
                    ? 'Sending…'
                    : 'Approve & send'}
                </button>
              </div>
            </>
          )}
        </fieldset>
      )}
      {!!feedback.length && (
        <div className={css.feedback}>
          <h3>Timeline feedback</h3>
          {feedback.some((f) => f.applicable && f.kind !== 'note') && (
            <small>
              Changes stay private until you share an update. New dates stay
              tentative.{' '}
              {feedback.some((f) =>
                confirmsDate(
                  f,
                  milestones.find((m) => m.id === f.milestoneId),
                ),
              ) && 'Use Confirm date to record agreement. '}
              Billing stays unchanged.
            </small>
          )}
          {feedback.map((proposal) => (
            <SuggestionRow
              key={proposal.id}
              proposal={proposal}
              item={milestones.find((m) => m.id === proposal.milestoneId)}
              disabled={busy || stale}
              act={act}
            />
          ))}
        </div>
      )}
    </section>
  )
}
