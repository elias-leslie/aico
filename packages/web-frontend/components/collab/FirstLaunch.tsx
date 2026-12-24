import type { FirstLaunchView } from '@aico/shared/team-threads'
import { useEffect, useRef, useState } from 'react'
import { apiFetch } from '@/lib/api-fetch'
import css from './TeamThreads.module.css'

type Choice = 'approve' | 'hold'

const headlines = {
  hold: 'Launch on hold',
  pending: 'Launch approved',
  running: 'Launch in progress',
  verified: 'Public site verified',
  restored: 'Previous site restored',
  attention: 'Launch needs attention',
}

export function FirstLaunch({
  threadId,
  version,
  roomId,
}: {
  threadId: string
  version: string
  roomId: string
}) {
  const endpoint = `/api/projects/seeyousunday/team/threads/${encodeURIComponent(threadId)}/first-launch?${new URLSearchParams({ roomId, version })}`
  const [view, update] = useState<FirstLaunchView | null>(null)
  const [choice, choose] = useState<Choice>()
  const [busy, saving] = useState(false)
  const [error, fail] = useState(false)
  const first = useRef<HTMLButtonElement>(null)
  const back = useRef<HTMLButtonElement>(null)

  useEffect(() => {
    const controller = new AbortController()
    apiFetch<FirstLaunchView | null>(endpoint, {
      cache: 'no-store',
      signal: controller.signal,
    })
      .then(update)
      .catch(() => {
        if (!controller.signal.aborted) fail(true)
      })
    return () => controller.abort()
  }, [endpoint])

  async function confirm() {
    if (!choice || !view?.proof || busy) return
    saving(true)
    try {
      const response = await apiFetch<FirstLaunchView>(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ choice, proof: view.proof }),
      })
      if (response?.decision?.choice !== choice) throw new Error()
      update(response)
    } catch {
      fail(true)
    } finally {
      saving(false)
    }
  }

  if (error)
    return (
      <p role="alert">
        Launch status unavailable. Reopen this thread in Aico to check the
        decision.
      </p>
    )
  if (!view) return null
  const { candidate: site, decision } = view
  const status =
    decision?.choice === 'hold' ? 'hold' : (view.delivery ?? 'pending')
  return (
    <section
      className={css.fields}
      aria-label="First public launch"
      style={{ overflowWrap: 'anywhere' }}
    >
      <h3 className={css.subject}>First public launch</h3>
      {decision && (
        <div role="status">
          <strong>{headlines[status]}</strong>
          <div>
            {status === 'hold' ? 'Held' : 'Approved'} by {decision.by} ·{' '}
            {new Date(decision.at).toLocaleString()}
          </div>
          {(status === 'pending' || status === 'running') && (
            <div>Reopen this thread for the latest status.</div>
          )}
          {status === 'attention' && (
            <div>The team needs to check which site is live.</div>
          )}
          {status === 'verified' && (
            <div className={css.references}>
              <a href={site.canonical} target="_blank" rel="noreferrer">
                Open public site
              </a>
            </div>
          )}
        </div>
      )}
      <div className={css.references}>
        <a href={site.preview} target="_blank" rel="noreferrer">
          Open private preview
        </a>
      </div>
      <div>
        Publish {site.canonical} and {site.www}
      </div>
      <div>{site.scope}</div>
      <div>
        <strong>Email</strong>
        <br />
        {site.emailStatus}
      </div>
      <div>
        <strong>Access</strong>
        <br />
        {site.accessStatus}
      </div>
      <div>
        <strong>Security and privacy limits</strong>
        <br />
        {site.limitations}
      </div>
      <details>
        <summary>Release and Worker versions</summary>
        <div>
          Revision <code>{site.revision}</code>
        </div>
        <div>
          {site.site} <code>{site.siteVersion}</code>
        </div>
        <div>
          {site.directory} <code>{site.directoryVersion}</code>
        </div>
      </details>
      {!decision && view.proof && (
        <>
          <div aria-live="polite">
            {choice === 'approve'
              ? 'Authorize the team to make this version public at both addresses?'
              : choice === 'hold'
                ? 'Keep both addresses on the current site?'
                : 'One person can decide for the team. The first confirmed decision is final for this version. A reply only adds to the discussion.'}
          </div>
          <div className={css.tools} aria-busy={busy}>
            <button
              type="button"
              ref={first}
              disabled={busy}
              className={css.primary}
              onClick={() => {
                if (choice) void confirm()
                else {
                  choose('approve')
                  back.current?.focus()
                }
              }}
            >
              {busy
                ? 'Saving…'
                : choice === 'approve'
                  ? 'Confirm approval'
                  : choice === 'hold'
                    ? 'Confirm hold'
                    : 'Approve launch'}
            </button>
            <button
              type="button"
              ref={back}
              disabled={busy}
              className={css.secondary}
              onClick={() => {
                if (choice) {
                  choose(undefined)
                  first.current?.focus()
                } else choose('hold')
              }}
            >
              {choice ? 'Cancel' : 'Hold launch'}
            </button>
          </div>
        </>
      )}
    </section>
  )
}
