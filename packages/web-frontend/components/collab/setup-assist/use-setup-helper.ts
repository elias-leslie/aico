'use client'

import { useEffect, useRef, useState } from 'react'
import { ApiError } from '@/lib/api-fetch'
import {
  loopbackOrigin,
  readHelperReport,
  type SetupAction,
  type SetupThread,
} from './protocol'

type Phase = 'idle' | 'waiting' | 'connected' | 'disconnected' | 'ended'

type Connection = {
  popup: Window
  pending: boolean
  thread: SetupThread | null
}

function sendUpdate(
  popup: Window,
  origin: string,
  project: string,
  { id, closed, events }: SetupThread,
  ack: string | null,
  rejected?: string,
) {
  popup.postMessage(
    {
      type: 'aico-setup-update',
      project,
      ack,
      ...(rejected ? { rejected } : {}),
      thread: {
        id,
        closed,
        events: events
          .filter(
            (event) => event.step === 'support' && event.state === 'reply',
          )
          .map(({ id, step, state, detail, at }) => ({
            id,
            step,
            state,
            detail,
            at,
          })),
      },
    },
    origin,
  )
}

function useLoopbackOrigin() {
  const [origin, setOrigin] = useState<string | null>(null)
  useEffect(() => {
    const read = () => setOrigin(loopbackOrigin(window.location.hash))
    read()
    window.addEventListener('hashchange', read)
    return () => window.removeEventListener('hashchange', read)
  }, [])
  return origin
}

export function useSetupHelper(
  project: string,
  threads: SetupThread[] | undefined,
  save: (action: SetupAction) => Promise<SetupThread>,
) {
  const origin = useLoopbackOrigin()
  const [phase, setPhase] = useState<Phase>('idle')
  const [problem, setProblem] = useState('')
  const connection = useRef<Connection | null>(null)

  useEffect(() => {
    setPhase('idle')
    setProblem('')
    if (!origin || !project) return
    const onMessage = async (event: MessageEvent) => {
      const active = connection.current
      if (
        !active ||
        event.origin !== origin ||
        event.source !== active.popup ||
        active.thread?.closed
      )
        return
      const report = readHelperReport(event.data, project)
      if (report === undefined || active.pending) return
      active.pending = true
      const firstUpdate = active.thread === null
      try {
        active.thread ??= await save({ action: 'start', project })
        if (connection.current !== active) return
        if (!active.thread.mine || active.thread.project !== project) {
          active.thread = null
          throw new Error('Couldn’t find your setup session for this project.')
        }
        if (report && !active.thread.closed) {
          const updated = await save({
            action: 'report',
            id: active.thread.id,
            report,
          })
          if (connection.current !== active || active.thread.closed) return
          active.thread = updated
        }
        sendUpdate(
          active.popup,
          origin,
          project,
          active.thread,
          !active.thread.closed ? (report?.id ?? null) : null,
        )
        setPhase(active.thread.closed ? 'ended' : 'connected')
        if (firstUpdate || report) setProblem('')
      } catch (error) {
        if (connection.current === active && !active.thread?.closed) {
          if (
            report &&
            active.thread &&
            error instanceof ApiError &&
            error.status === 422
          ) {
            sendUpdate(
              active.popup,
              origin,
              project,
              active.thread,
              null,
              report.id,
            )
            setProblem(
              'A setup report was rejected. Submit it again with a shorter, plain description.',
            )
          } else {
            setProblem((error as Error).message)
          }
        }
      } finally {
        active.pending = false
      }
    }
    window.addEventListener('message', onMessage)
    const checkClosed = window.setInterval(() => {
      const active = connection.current
      if (!active?.popup.closed) return
      connection.current = null
      if (!active.thread?.closed) setPhase('disconnected')
    }, 1000)
    return () => {
      window.removeEventListener('message', onMessage)
      window.clearInterval(checkClosed)
      connection.current?.popup.close()
      connection.current = null
    }
  }, [origin, project, save])

  useEffect(() => {
    const active = connection.current
    if (!active?.thread || active.thread.closed || !origin || !project) return
    const latest = threads?.find(
      (thread) =>
        thread.mine &&
        thread.project === project &&
        thread.id === active.thread?.id,
    )
    if (
      !latest ||
      latest === active.thread ||
      latest.updatedAt < active.thread.updatedAt
    )
      return
    active.thread = latest
    sendUpdate(active.popup, origin, project, latest, null)
    if (latest.closed) {
      setPhase('ended')
      setProblem('')
    }
  }, [origin, project, threads])

  const open = () => {
    if (!origin || !project) return
    const active = connection.current
    if (active?.thread && !active.thread.closed && !active.popup.closed) {
      active.popup.focus()
      return
    }
    active?.popup.close()
    connection.current = null
    const popup = window.open(
      `${origin}/`,
      '_blank',
      'popup,width=480,height=600',
    )
    if (!popup) {
      setPhase('disconnected')
      setProblem('Allow pop-ups for Aico, then connect again.')
      return
    }
    connection.current = { popup, pending: false, thread: null }
    setPhase('waiting')
    setProblem('')
  }

  return { available: !!origin && !!project, open, phase, problem }
}
