'use client'

import { ChevronLeft } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import {
  type JoinDuration,
  listSessionCollaborators,
  type SessionCollaborator,
  setSessionControl,
} from '@/lib/api/session-control'
import { ApiError } from '@/lib/api-fetch'
import type { AuthSession } from '@/lib/hooks/use-auth-session'
import { getSlotSessionId, type SessionRef } from '@/lib/utils/slot'

export interface JoinTarget {
  id: string
  generation: string
  name: string
  host?: string
  publicHost?: string
}

// Both menus address the displayed run, never a companion or the selected tab.
export function sessionJoinTarget(
  auth: AuthSession,
  slot: SessionRef,
  name: string,
): JoinTarget | undefined {
  if (auth.status !== 'ready' || !auth.multiUser || auth.isCollaborator) return
  const id = getSlotSessionId(slot)
  if (!id || !slot.liveGeneration) return
  return {
    id,
    generation: slot.liveGeneration,
    name,
    host: slot.host,
    publicHost: auth.publicHost,
  }
}

export function SessionJoinPanel({
  session,
  onBack,
}: {
  session: JoinTarget
  onBack: () => void
}) {
  const back = useRef<HTMLButtonElement>(null)
  const [people, setPeople] = useState<SessionCollaborator[]>()
  const [email, setEmail] = useState('')
  const [minutes, setMinutes] = useState<JoinDuration>(null)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const shared = people?.filter((person) => person.granted)
  const available = people?.filter((person) => !person.granted)
  const nextExpiry = Math.min(
    ...(shared ?? []).map((person) => person.expiresAt ?? Infinity),
  )
  const choice = available?.find((person) => person.email === email)
  const loading = !people && !error

  useEffect(() => {
    back.current?.focus()
  }, [])

  useEffect(() => {
    if (!loading) return
    const controller = new AbortController()
    const { signal } = controller
    listSessionCollaborators(session.id, signal)
      .then((result) => {
        if (signal.aborted) return
        if (result.generation !== session.generation) {
          setError('This session changed. Reopen its menu before sharing.')
          return
        }
        setPeople(result.collaborators)
      })
      .catch(() => {
        if (!signal.aborted)
          setError('Couldn’t load who can join this session.')
      })
    return () => controller.abort()
  }, [loading, session.id, session.generation])

  useEffect(() => {
    if (!Number.isFinite(nextExpiry)) return
    const remaining = nextExpiry - Date.now()
    if (remaining <= 0) return
    const timer = window.setTimeout(() => setPeople(undefined), remaining)
    return () => window.clearTimeout(timer)
  }, [nextExpiry])

  async function change(person: SessionCollaborator) {
    setSaving(true)
    try {
      await setSessionControl(
        person.email,
        session,
        !person.granted,
        person.granted ? undefined : minutes,
      )
    } catch (err) {
      setError(
        err instanceof ApiError && err.status === 409
          ? 'This session or its access changed. Refresh to see who can join.'
          : 'Couldn’t confirm the change. Refresh to check who can join.',
      )
    } finally {
      setSaving(false)
      setEmail('')
      setPeople(undefined)
    }
  }

  return (
    <>
      <button
        ref={back}
        type="button"
        className="lantern-menu-item min-h-11 font-semibold"
        aria-label="Back to the session menu"
        onClick={onBack}
      >
        <ChevronLeft size={18} strokeWidth={1.7} aria-hidden="true" />
        Allow Join
      </button>
      <div className="flex flex-col gap-3 px-2.5 pt-1 pb-2.5 text-[13px] leading-5 [overflow-wrap:anywhere]">
        <p className="font-semibold">
          {session.name || session.id}
          {session.host && (
            <span style={{ color: 'var(--mist)' }}> · {session.host}</span>
          )}
        </p>
        {loading && <p role="status">Checking access…</p>}
        {error && (
          <>
            <p role="alert">{error}</p>
            <button
              type="button"
              className="lantern-btn min-h-11"
              onClick={() => setError('')}
            >
              Refresh
            </button>
          </>
        )}
        {people?.length === 0 && (
          <p role="status">
            No eligible collaborators. Check project access in Settings →
            Collaborators.
          </p>
        )}
        {shared?.map((person) => (
          <div className="grid gap-2" key={person.email}>
            <p role="status">
              <strong>{person.name}</strong> ({person.email}) can choose Join
              and type in this session{' '}
              {person.expiresAt
                ? `until ${new Date(person.expiresAt).toLocaleTimeString([], {
                    hour: 'numeric',
                    minute: '2-digit',
                  })}`
                : 'until it ends'}
              .
            </p>
            <button
              type="button"
              className="lantern-btn min-h-11"
              disabled={saving}
              aria-label={
                shared.length > 1
                  ? 'Stop sharing with ' + person.email
                  : undefined
              }
              onClick={() => void change(person)}
            >
              {saving ? 'Stopping…' : 'Stop sharing'}
            </button>
          </div>
        ))}
        {!!shared?.length && (
          <p style={{ color: 'var(--mist)' }}>
            Commands already running may continue after you stop sharing.
          </p>
        )}
        {available?.length ? (
          <>
            <label className="grid min-w-0 gap-1">
              Collaborator
              <select
                className="lantern-field min-h-11 w-full min-w-0"
                value={email}
                disabled={saving}
                onChange={(event) => setEmail(event.target.value)}
              >
                <option value="">Choose a collaborator</option>
                {available.map((person) => (
                  <option key={person.email} value={person.email}>
                    {person.name} · {person.email}
                  </option>
                ))}
              </select>
              {choice && <span aria-hidden="true">{choice.email}</span>}
            </label>
            <label className="grid min-w-0 gap-1">
              Duration
              <select
                className="lantern-field min-h-11 w-full min-w-0"
                value={minutes ?? ''}
                disabled={saving}
                onChange={(event) => {
                  const value = event.target.value
                  setMinutes(value === '15' ? 15 : value === '60' ? 60 : null)
                }}
              >
                <option value="">Until session ends</option>
                <option value="15">15 minutes</option>
                <option value="60">1 hour</option>
              </select>
            </label>
            <p style={{ color: 'var(--mist)' }}>
              They can type in this session only. They can run commands and use
              this account’s files and signed-in tools. Access survives Aico
              updates until it expires, the session ends or you change their
              permissions.
            </p>
            <button
              type="button"
              className="lantern-btn primary min-h-11"
              disabled={!choice || saving}
              onClick={() => choice && void change(choice)}
            >
              {saving ? 'Allowing…' : 'Allow Join'}
            </button>
          </>
        ) : null}
      </div>
    </>
  )
}
