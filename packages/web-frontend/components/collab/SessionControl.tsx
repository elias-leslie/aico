'use client'

import { useEffect, useId, useState } from 'react'
import {
  type JoinableSession,
  listSessionControl,
  type SessionControlList,
  setSessionControl,
} from '@/lib/api/session-control'
import { ApiError } from '@/lib/api-fetch'
import { Actions, Quiet } from '../settings/kit'
import kit from '../settings/kit.module.css'
import styles from './CollaboratorsPage.module.css'
import css from './SessionControl.module.css'

interface SessionControlProps {
  email: string
  disabled?: boolean
}

export function SessionControl(props: SessionControlProps) {
  return <SessionPicker key={props.email} {...props} />
}

function SessionPicker({ email, disabled }: SessionControlProps) {
  const summary = useId()
  const [list, setList] = useState<SessionControlList>()
  const { sessions, unavailable } = list ?? {}
  const [selected, setSelected] = useState('')
  const [error, setError] = useState('')
  const [saving, setSaving] = useState(false)
  const loading = !sessions && !error
  const busy = disabled || saving || loading

  useEffect(() => {
    if (!loading) return
    const controller = new AbortController()
    const { signal } = controller
    listSessionControl(email, signal)
      .then((result) => {
        if (!signal.aborted) setList(result)
      })
      .catch(() => {
        if (!signal.aborted)
          setError('Couldn’t load sessions. Refresh to try again.')
      })
    return () => controller.abort()
  }, [email, loading])

  function refresh() {
    setSelected('')
    setError('')
    setList(undefined)
  }

  async function change(session: JoinableSession, grant: boolean) {
    setSaving(true)
    try {
      await setSessionControl(email, session, grant)
      refresh()
    } catch (err) {
      setList(undefined)
      setError(
        err instanceof ApiError && err.status === 409
          ? 'This session or its access changed. Refresh to see what’s available.'
          : 'Couldn’t confirm the change. Refresh to check who can join.',
      )
    } finally {
      setSaving(false)
    }
  }

  const available = unavailable
    ? []
    : (sessions?.filter((session) => !session.granted) ?? [])
  const choice = available.find((session) => session.id === selected)
  const shared = sessions?.filter((session) => session.granted) ?? []
  function label(session: JoinableSession) {
    const { name, id, project, host } = session
    const duplicate = sessions?.some(
      (other) =>
        other.id !== id &&
        other.name === name &&
        other.project === project &&
        other.host === host,
    )
    return `${name || id}${duplicate ? ` (${id})` : ''} · ${project || 'No project'} · ${host}`
  }

  return (
    <section
      className={`${styles.sectionBlock} ${css.control}`}
      aria-label={`Join one session for ${email}`}
    >
      <Actions>
        <span className={styles.blockLabel}>Join one session</span>
        <button
          type="button"
          className="lantern-btn small"
          aria-label={`Refresh sessions for ${email}`}
          disabled={busy}
          onClick={refresh}
        >
          Refresh
        </button>
      </Actions>
      {loading && <Quiet role="status">Loading sessions…</Quiet>}
      {saving && <Quiet role="status">Updating access…</Quiet>}
      {error && <Quiet role="alert">{error}</Quiet>}
      {unavailable && (
        <Quiet role="status">
          Couldn’t load live sessions.{' '}
          {shared.length > 0 && 'You can still stop sharing. '}
          Refresh to see new sessions.
        </Quiet>
      )}
      {!unavailable && sessions?.length === 0 && (
        <Quiet role="status">
          No active sessions to share. Check their project and machine access,
          then refresh.
        </Quiet>
      )}
      {!!sessions?.length && (
        <p className={styles.blockHint}>
          They sign in to Aico as {email}, open the session and choose Join.
          They can run commands and use the session account’s files and
          signed-in tools. This changes only one session. Access ends when the
          session ends, the Aico server restarts or you change their
          permissions. Running commands may continue after you stop sharing.
        </p>
      )}
      {shared.map((session) => (
        <div key={session.id} className={styles.projectVisRow}>
          <span className={styles.projectVisName} role="status">
            Sharing {label(session)}
          </span>
          <Actions>
            <button
              type="button"
              className="lantern-btn small"
              aria-label={`Stop sharing ${label(session)} with ${email}`}
              disabled={busy}
              onClick={() => void change(session, false)}
            >
              Stop sharing
            </button>
          </Actions>
        </div>
      ))}
      {available.length > 0 && (
        <div className={kit.form}>
          <Actions>
            <div className={css.choice}>
              <select
                aria-label={`Session to share with ${email}`}
                value={selected}
                disabled={busy}
                onChange={(event) => setSelected(event.target.value)}
              >
                <option value="">Choose a session</option>
                {available.map((session) => (
                  <option key={session.id} value={session.id}>
                    {label(session)}
                  </option>
                ))}
              </select>
              {choice && (
                <p id={summary} className={styles.blockHint}>
                  {label(choice)}
                </p>
              )}
            </div>
            <button
              type="button"
              className="lantern-btn small"
              aria-describedby={choice ? summary : undefined}
              disabled={!choice || busy}
              onClick={() => choice && void change(choice, true)}
            >
              Allow Join
            </button>
          </Actions>
        </div>
      )}
    </section>
  )
}
