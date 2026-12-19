'use client'

import { useQuery, useQueryClient } from '@tanstack/react-query'
import { ArrowLeft, Download, Laptop } from 'lucide-react'
import { type FormEvent, useCallback, useRef, useState } from 'react'
import { isPermanentRefusal } from '@/lib/api-fetch'
import { Actions, Notice, Quiet } from '../../settings/kit'
import {
  changeSetupThread,
  fetchSetupAssist,
  REPLY_DETAIL_LIMIT,
  REPORT_DETAIL_LIMIT,
  type Report,
  type SetupAction,
  type SetupEvent,
  type SetupOverview,
  type SetupProject,
  type SetupThread,
  type Step,
  type StepState,
  setupAssistHref,
  setupStates,
  setupSteps,
} from './protocol'
import styles from './SetupAssistPage.module.css'
import { useSetupHelper } from './use-setup-helper'

const updatedLabel = new Intl.DateTimeFormat(undefined, {
  month: 'short',
  day: 'numeric',
  hour: 'numeric',
  minute: '2-digit',
})

const connectionStatus = {
  idle: 'Click Connect to share progress and receive replies. Keep this page and the helper window open.',
  waiting: 'Waiting for the helper. Check that it’s running on this Mac.',
  connected:
    'Connected. This page and the helper window must stay open to share updates.',
  stale:
    'The helper stopped checking in. Bring its window to the front or click Connect again.',
  unavailable:
    'This Mac stopped sharing updates. Restart the helper and click Connect on the new Aico page.',
  disconnected:
    'The helper window closed. Connect again to resume sharing. Your saved replies are still here.',
  ended: 'Setup session closed.',
}

function StepReport({
  project,
  save,
}: {
  project: string
  save: (action: SetupAction) => Promise<SetupThread>
}) {
  const [step, setStep] = useState<Step>('mac')
  const [state, setState] = useState<StepState>('working')
  const [detail, setDetail] = useState('')
  const [feedback, setFeedback] = useState('')
  const [failed, setFailed] = useState(false)
  const [busy, setBusy] = useState(false)
  const draft = useRef<Report | null>(null)

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    if (busy) return
    const text = detail.replace(/\s*\n\s*/g, ' ').trim()
    if (
      draft.current?.step !== step ||
      draft.current.state !== state ||
      draft.current.detail !== text
    ) {
      draft.current = { id: crypto.randomUUID(), step, state, detail: text }
    }
    setBusy(true)
    setFeedback('')
    try {
      const thread = await save({ action: 'start', project })
      await save({ action: 'report', id: thread.id, report: draft.current })
      draft.current = null
      setDetail('')
      setFailed(false)
      setFeedback('Update shared.')
    } catch (error) {
      setFailed(true)
      setFeedback((error as Error).message)
    } finally {
      setBusy(false)
    }
  }

  return (
    <form className={styles.form} onSubmit={(event) => void submit(event)}>
      <div className={styles.fields}>
        <label>
          Setup step
          <select
            value={step}
            onChange={(event) => setStep(event.target.value as Step)}
          >
            {Object.entries(setupSteps).map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
        </label>
        <label>
          Status
          <select
            value={state}
            onChange={(event) => setState(event.target.value as StepState)}
          >
            {Object.entries(setupStates).map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
        </label>
      </div>
      <label>
        What happened? (optional)
        <textarea
          rows={3}
          maxLength={REPORT_DETAIL_LIMIT}
          value={detail}
          onChange={(event) => setDetail(event.target.value)}
        />
      </label>
      <p>Keep sign-in codes, passwords and full logs on your Mac.</p>
      <Actions>
        <button className="lantern-btn small" type="submit" disabled={busy}>
          {busy ? 'Sharing…' : 'Share update'}
        </button>
      </Actions>
      {feedback && <Notice failed={failed}>{feedback}</Notice>}
    </form>
  )
}

function eventTitle(event: SetupEvent) {
  return event.step === 'support' ? 'Support reply' : setupSteps[event.step]
}

function HelperStatus({ thread }: { thread: SetupThread }) {
  const { helper } = thread
  if (thread.pageChecking && !helper?.connected)
    return (
      <div className={styles.helper} aria-live="polite">
        <strong>Setup page is checking for replies</strong>
        <span>The Mac helper hasn’t confirmed receipt.</span>
      </div>
    )
  return (
    <div className={styles.helper} aria-live="polite">
      <strong>
        {helper?.connected
          ? 'Mac helper connected'
          : helper?.lastSeenAt
            ? 'Mac helper disconnected'
            : 'No connection confirmed'}
      </strong>
      {helper?.connected ? (
        helper.receipts === false && (
          <span>This helper can’t confirm delivery.</span>
        )
      ) : (
        <span>
          {helper?.lastSeenAt
            ? `Last contact ${updatedLabel.format(helper.lastSeenAt)}. `
            : ''}
          Share the{' '}
          <a href={setupAssistHref(thread.project)}>project setup link</a> with{' '}
          {thread.name}. They can reply in the browser or reopen the helper link
          and click Connect.
        </span>
      )}
    </div>
  )
}

function ReplyState({
  event,
}: {
  event: Extract<SetupEvent, { step: 'support' }>
}) {
  return (
    <span>
      {event.helperReturnedAt
        ? `Returned to a local setup client · ${updatedLabel.format(event.helperReturnedAt)}`
        : event.helperSavedAt
          ? `Saved on the Mac · ${updatedLabel.format(event.helperSavedAt)}`
          : 'Saved in Aico · Mac delivery unconfirmed'}
    </span>
  )
}

function ThreadPanel({
  thread,
  projectName,
  owner,
  save,
}: {
  thread: SetupThread
  projectName: string
  owner: boolean
  save: (action: SetupAction) => Promise<SetupThread>
}) {
  const [reply, setReply] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const current = new Map(thread.events.map((event) => [event.step, event]))
  const visible = thread.events.filter(
    (event) => current.get(event.step) === event,
  )
  const earlier = thread.events.filter(
    (event) => current.get(event.step) !== event,
  )
  const latest =
    visible.findLast(
      (event) => event.state === 'failed' || event.state === 'blocked',
    ) ??
    visible.findLast((event) => event.state === 'working') ??
    visible.findLast((event) => event.step !== 'support')
  const status = thread.closed
    ? 'Closed'
    : latest && latest.step !== 'support'
      ? setupStates[latest.state]
      : 'Open'

  const update = async (action: SetupAction) => {
    if (busy) return
    setBusy(true)
    setError('')
    try {
      await save(action)
      if (action.action === 'reply') setReply('')
    } catch (error) {
      setError((error as Error).message)
    } finally {
      setBusy(false)
    }
  }

  return (
    <article className={styles.session}>
      <header className={styles.sessionHeader}>
        <div>
          <h3>{owner ? thread.name : projectName}</h3>
          <p>
            {owner && `${projectName} · `}
            {latest && `${eventTitle(latest)} · `}
            <time dateTime={new Date(thread.updatedAt).toISOString()}>
              {updatedLabel.format(thread.updatedAt)}
            </time>
          </p>
        </div>
        <span
          className={styles.status}
          data-state={thread.closed ? 'closed' : latest?.state}
          role="status"
        >
          {status}
        </span>
      </header>
      {owner && !thread.mine && !thread.closed && (
        <HelperStatus thread={thread} />
      )}
      {thread.events.length > 0 && (
        <ol className={styles.timeline} aria-label="Setup updates">
          {visible.map((event) => (
            <li key={event.id}>
              <div>
                <strong>{eventTitle(event)}</strong>
                {event.step === 'support' ? (
                  owner && <ReplyState event={event} />
                ) : (
                  <span>{setupStates[event.state]}</span>
                )}
              </div>
              {event.detail && <p>{event.detail}</p>}
            </li>
          ))}
        </ol>
      )}
      {earlier.length > 0 && (
        <details className={styles.manual}>
          <summary>Earlier updates ({earlier.length})</summary>
          <ol className={styles.timeline}>
            {earlier.map((event) => (
              <li key={event.id}>
                <strong>{eventTitle(event)}</strong>
                {event.step === 'support'
                  ? owner && (
                      <>
                        {' '}
                        · <ReplyState event={event} />
                      </>
                    )
                  : ` · ${setupStates[event.state]}`}
                {event.detail && <p>{event.detail}</p>}
              </li>
            ))}
          </ol>
        </details>
      )}
      {!thread.closed && thread.wake === 'failed' && (
        <Notice
          actions={
            thread.mine && (
              <button
                type="button"
                className="lantern-btn small"
                disabled={busy}
                onClick={() => void update({ action: 'retry', id: thread.id })}
              >
                Retry support
              </button>
            )
          }
        >
          Support delivery is unconfirmed.
        </Notice>
      )}
      {!thread.closed && thread.wake === 'pending' && (
        <Quiet role="status">Requesting setup support…</Quiet>
      )}
      {!thread.closed && thread.wake === 'sent' && thread.supportReceipt && (
        <Quiet role="status">
          {
            {
              listener: 'Report sent to a support listener.',
              started: 'Support session started.',
              queued: 'Report queued for the support session.',
            }[thread.supportReceipt]
          }
        </Quiet>
      )}
      {!thread.closed && owner && (
        <form
          className={styles.form}
          onSubmit={(event) => {
            event.preventDefault()
            if (reply.trim())
              void update({
                action: 'reply',
                id: thread.id,
                detail: reply.replace(/\s*\n\s*/g, ' ').trim(),
              })
          }}
        >
          <label>
            Reply to {thread.name}
            <textarea
              rows={2}
              maxLength={REPLY_DETAIL_LIMIT}
              value={reply}
              onChange={(event) => setReply(event.target.value)}
            />
          </label>
          <Actions>
            <button
              type="submit"
              className="lantern-btn primary small"
              disabled={busy || !reply.trim()}
            >
              Send reply
            </button>
          </Actions>
        </form>
      )}
      {!thread.closed && (owner || thread.mine) && (
        <Actions>
          <button
            type="button"
            className="lantern-btn small"
            disabled={busy}
            onClick={() => void update({ action: 'close', id: thread.id })}
          >
            Close setup session
          </button>
        </Actions>
      )}
      {error && <Notice failed>{error}</Notice>}
    </article>
  )
}

function MacSetup({
  project,
  viewer,
  port,
  invite,
  save,
  threads,
}: {
  project: SetupProject
  viewer: string
  port: string | null
  invite: string
  save: (action: SetupAction) => Promise<SetupThread>
  threads: SetupThread[]
}) {
  const helper = useSetupHelper(project.id, viewer, port, save, threads)
  return (
    <section className={styles.card} aria-labelledby="mac-setup-title">
      <h2 id="mac-setup-title">Share a setup update</h2>
      {helper.available && (
        <>
          <div className={styles.connection}>
            <p role="status">
              {helper.problem
                ? 'The helper needs your attention.'
                : connectionStatus[helper.phase]}
            </p>
            <button
              type="button"
              className="lantern-btn primary"
              onClick={helper.open}
            >
              <Laptop size={16} aria-hidden="true" />
              {helper.phase === 'connected'
                ? 'Open helper window'
                : helper.phase === 'idle'
                  ? 'Connect'
                  : 'Connect again'}
            </button>
          </div>
          {helper.problem && <Notice failed>{helper.problem}</Notice>}
        </>
      )}
      <p>Send an update here and read replies below. No download needed.</p>
      <StepReport project={project.id} save={save} />
      {!helper.available && (
        <details className={styles.manual}>
          <summary>Use a local agent without browser access</summary>
          <p>
            For a Mac agent with Node 22 or later, download the helper and run
            this command in its folder. Click Connect on the page it opens. Keep
            both windows open.
          </p>
          <Actions>
            <a
              className="lantern-btn small"
              download
              href={`/api/setup-assist/kit?project=${encodeURIComponent(project.id)}&download=helper`}
            >
              Download Mac helper
            </a>
          </Actions>
          {window.location.protocol === 'https:' &&
          /^[a-z0-9][a-z0-9._-]*$/.test(project.id) ? (
            <code>
              node setup-assist.mjs start --hub {window.location.origin}{' '}
              --project {project.id}
            </code>
          ) : (
            <p>
              Open this project on your secure Aico site to see the command.
            </p>
          )}
          <p>
            The helper exchanges setup messages. You approve changes on the Mac.
          </p>
        </details>
      )}
      {project.connect && (
        <>
          <h3>Connect records and Team on this Mac</h3>
          <p>
            Already have the Ubuntu guest? Unzip the download and open{' '}
            <strong>Connect.command</strong>. Review the account and repository
            once. Aico checks the signed update, installs it if needed and syncs
            using the guest’s GitHub sign-in. You can close this page during
            setup.
          </p>
          <Actions>
            <a
              href={project.connect.url}
              className="lantern-btn primary"
              download
            >
              <Download size={16} aria-hidden="true" />
              Download Connect.zip
            </a>
          </Actions>
          <details className={styles.checksum}>
            <summary>Connection checksum (SHA-256)</summary>
            <code>{project.connect.sha256}</code>
          </details>
        </>
      )}
      {!helper.available && !project.connect && project.kit ? (
        <>
          <p>
            Download and unzip the Mac setup kit, then open{' '}
            <strong>START-HERE.md</strong>. Use any coding agent or follow the
            steps yourself.
          </p>
          <Actions>
            <a href={project.kit.url} className="lantern-btn primary" download>
              <Download size={16} aria-hidden="true" />
              Download Mac setup kit
            </a>
          </Actions>
          <details className={styles.checksum}>
            <summary>Download checksum (SHA-256)</summary>
            <code>{project.kit.sha256}</code>
          </details>
        </>
      ) : !helper.available && invite && !project.connect ? (
        <a href={`/invite?${new URLSearchParams({ id: invite })}`}>
          Return to your invite
        </a>
      ) : null}
      {!project.assisted && (
        <Quiet>
          For help with a blocked step, share an update with the workspace
          owner.
        </Quiet>
      )}
    </section>
  )
}

export function SetupAssistPage({
  project,
  invite,
  port = null,
}: {
  project: string
  invite: string
  port?: string | null
}) {
  const client = useQueryClient()
  const overview = useQuery({
    queryKey: ['setup-assist', project],
    queryFn: ({ signal }) => fetchSetupAssist(project, signal),
    staleTime: 0,
    gcTime: 0,
    refetchInterval: ({ state }) =>
      !isPermanentRefusal(state.error) &&
      (state.data?.owner ||
        state.data?.threads.some((thread) => !thread.closed))
        ? 3000
        : false,
    refetchOnWindowFocus: ({ state }) => !isPermanentRefusal(state.error),
    retry: false,
  })
  const viewer = overview.data?.viewer
  const save = useCallback(
    async (action: SetupAction) => {
      if (!viewer) throw new Error('Sign in again to continue setup.')
      const thread = await changeSetupThread(action, viewer)
      const queryKey = ['setup-assist', project]
      if (client.getQueryData<SetupOverview>(queryKey)?.viewer !== viewer)
        throw new Error(
          'The signed-in account changed. Connect again to continue setup.',
        )
      await client.cancelQueries({ queryKey, exact: true })
      return (
        client
          .setQueryData<SetupOverview>(queryKey, (current) => {
            if (current?.viewer !== viewer) return current
            const previous = current.threads.find(
              (entry) => entry.id === thread.id,
            )
            if (
              previous?.closed ||
              (previous && previous.updatedAt > thread.updatedAt)
            )
              return current
            const threads = current.threads.filter(
              (entry) => entry.id !== thread.id,
            )
            return { ...current, threads: [thread, ...threads] }
          })
          ?.threads.find((entry) => entry.id === thread.id) ?? thread
      )
    },
    [client, project, viewer],
  )

  const data = isPermanentRefusal(overview.error) ? undefined : overview.data
  const selected =
    !project && !data?.owner && data?.projects.length === 1
      ? data.projects[0]
      : data?.projects.find((entry) => entry.id === project)
  const owner = !!data?.owner
  return (
    <main className={`status-shell ${styles.shell}`}>
      <div className={styles.page}>
        <header className={styles.heading}>
          <a href={owner ? '/collaborators' : '/'} className={styles.back}>
            <ArrowLeft size={16} aria-hidden="true" />
            {owner ? 'Collaborators' : 'Use Aico in the browser'}
          </a>
          <h1>Setup assistance</h1>
          {selected && <p>{selected.name}</p>}
        </header>
        {overview.isPending && (
          <Quiet role="status">Loading setup assistance…</Quiet>
        )}
        {overview.isError && (
          <Notice
            failed
            actions={
              <button
                type="button"
                className="lantern-btn small"
                onClick={() => void overview.refetch()}
              >
                Retry
              </button>
            }
          >
            {overview.error.message}
          </Notice>
        )}
        {data && (
          <>
            {project && !selected && (
              <Notice
                failed
                actions={
                  <a
                    className="lantern-btn small"
                    href={setupAssistHref('', invite)}
                  >
                    Choose another project
                  </a>
                }
              >
                Setup assistance isn’t available for this project.
              </Notice>
            )}
            {data.projects.length > 0 &&
              (!selected || data.projects.length > 1) && (
                <form
                  action="/setup-assist"
                  className={`${styles.form} ${styles.filter}`}
                >
                  {invite && (
                    <input type="hidden" name="invite" value={invite} />
                  )}
                  <label>
                    Project
                    <select name="project" defaultValue={selected?.id ?? ''}>
                      <option value="">
                        {owner ? 'All projects' : 'Choose a project'}
                      </option>
                      {data.projects.map((entry) => (
                        <option key={entry.id} value={entry.id}>
                          {entry.name}
                        </option>
                      ))}
                    </select>
                  </label>
                  <button type="submit" className="lantern-btn small">
                    Open project
                  </button>
                </form>
              )}
            {selected &&
              (!owner || selected.kit || selected.connect || port) && (
                <MacSetup
                  key={data.viewer}
                  project={selected}
                  viewer={data.viewer}
                  port={port}
                  invite={invite}
                  threads={data.threads}
                  save={save}
                />
              )}
            <section
              className={styles.sessions}
              aria-labelledby="setup-sessions-title"
            >
              <h2 id="setup-sessions-title">
                {owner ? 'Setup sessions' : 'Your setup sessions'}
              </h2>
              {data.threads.length ? (
                data.threads.map((thread) => (
                  <ThreadPanel
                    key={`${data.viewer}:${thread.id}`}
                    thread={thread}
                    projectName={
                      data.projects.find((entry) => entry.id === thread.project)
                        ?.name ?? thread.project
                    }
                    owner={owner}
                    save={save}
                  />
                ))
              ) : (
                <Quiet>No setup sessions yet.</Quiet>
              )}
            </section>
          </>
        )}
      </div>
    </main>
  )
}
