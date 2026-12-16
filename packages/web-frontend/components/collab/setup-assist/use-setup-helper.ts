'use client'

import { useQueryClient } from '@tanstack/react-query'
import { useEffect, useRef, useState } from 'react'
import { ApiError, isPermanentRefusal } from '@/lib/api-fetch'
import {
  changeSetupThread,
  loopbackOrigin,
  readHelperMessage,
  type SetupAction,
  type SetupOverview,
  type SetupThread,
} from './protocol'

type Phase =
  | 'idle'
  | 'waiting'
  | 'connected'
  | 'stale'
  | 'unavailable'
  | 'disconnected'
  | 'ended'

type Connection = {
  popup: Window
  abort: AbortController
  pending: boolean
  thread: SetupThread | null
  confirmed: boolean
  lastPulse: number
  popupId?: string
  refused: 'outdated' | 'thread-mismatch' | null
}

function connect(popup: Window): Connection {
  return {
    popup,
    abort: new AbortController(),
    pending: false,
    thread: null,
    confirmed: false,
    lastPulse: Date.now(),
    refused: null,
  }
}

// A refreshed tab can recognize its own still-open popup. Never reopen a port
// automatically. Older helpers and browsers without storage need Connect again.
const resumeSlot = 'setup-assist-popup'
function resumeMarker(
  viewer: string,
  project: string,
  origin: string,
  id: string,
  popupId: string,
) {
  return JSON.stringify([viewer, project, origin, id, popupId])
}

function remember(marker?: string) {
  try {
    if (marker) sessionStorage.setItem(resumeSlot, marker)
    else sessionStorage.removeItem(resumeSlot)
  } catch {
    // Explicit connection works even if the browser blocks session storage.
  }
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

function useLocationHash() {
  const [hash, setHash] = useState('')
  useEffect(() => {
    const read = () => setHash(window.location.hash)
    read()
    window.addEventListener('hashchange', read)
    return () => window.removeEventListener('hashchange', read)
  }, [])
  return hash
}

function detach(active: Connection | null) {
  active?.abort.abort()
  active?.popup.close()
}

export function useSetupHelper(
  project: string,
  viewer: string,
  port: string | null,
  save: (action: SetupAction) => Promise<SetupThread>,
  threads: SetupThread[],
) {
  const client = useQueryClient()
  const hash = useLocationHash()
  const origin = loopbackOrigin(port === null ? hash : `#port=${port}`)
  const [phase, setPhase] = useState<Phase>('idle')
  const [problem, setProblem] = useState('')
  const connection = useRef<Connection | null>(null)

  useEffect(() => {
    const active = connection.current
    if (
      !origin ||
      phase !== 'connected' ||
      !active?.confirmed ||
      active.pending ||
      active.refused ||
      active.popup.closed ||
      !active.thread ||
      active.thread.closed
    )
      return
    // Forward new replies on the first authorized page refresh, including to
    // older Mac helpers. Their next pulse still recovers a missed message.
    const live = threads.find(
      (t) => t.id === active.thread?.id && t.mine && t.project === project,
    )
    const reply = live?.events.findLast((event) => event.state === 'reply')
    if (
      live &&
      !live.closed &&
      reply &&
      !active.thread.events.some((entry) => entry.id === reply.id)
    ) {
      sendUpdate(active.popup, origin, project, live, null)
      active.thread = live
    }
  }, [threads, phase, origin, project])

  useEffect(() => {
    setPhase('idle')
    setProblem('')
    if (!origin || !project) return
    const scope = ['setup-assist', project]
    const current = (active: Connection) => {
      const params = new URLSearchParams(window.location.search)
      const query = client.getQueryState<SetupOverview>(scope)
      return (
        connection.current === active &&
        params.get('project') === project &&
        params.get('port') === port &&
        window.location.hash === hash &&
        query?.data?.viewer === viewer &&
        !isPermanentRefusal(query.error)
      )
    }
    const refuse = (active: Connection) => {
      remember()
      active.refused = 'thread-mismatch'
      active.popup.postMessage(
        { type: 'aico-setup-refused', project, reason: 'thread-mismatch' },
        origin,
      )
      setPhase('disconnected')
      setProblem(
        'This helper belongs to a different setup session. Start a new helper session to continue.',
      )
    }
    const onMessage = async (event: MessageEvent) => {
      if (event.origin !== origin) return
      const message = readHelperMessage(event.data, project)
      if (!message) return
      let active = connection.current
      if (!active) {
        if (
          typeof message !== 'object' ||
          !message.popupId ||
          !message.threadId
        )
          return
        const popup = event.source as Window | null
        try {
          if (
            !popup ||
            popup.closed ||
            popup.opener !== window ||
            sessionStorage.getItem(resumeSlot) !==
              resumeMarker(
                viewer,
                project,
                origin,
                message.threadId,
                message.popupId,
              )
          )
            return
        } catch {
          return
        }
        active = connect(popup)
        connection.current = active
      }
      if (!current(active) || event.source !== active.popup) return
      if (active.refused === 'thread-mismatch') {
        refuse(active)
        return
      }
      if (active.refused === 'outdated') return
      if (message === 'unavailable') {
        remember()
        setProblem('')
        setPhase('unavailable')
        return
      }
      if (active.pending) return
      if (message === 'outdated') {
        active.refused = 'outdated'
        setPhase('disconnected')
        setProblem('Download the latest Mac setup kit to connect this helper.')
        return
      }
      const { report, threadId, popupId, savedReplyIds } = message
      if (active.popupId && active.popupId !== popupId) {
        refuse(active)
        return
      }
      active.lastPulse = Date.now()
      active.popupId = popupId
      if (
        active.thread &&
        threadId !== active.thread.id &&
        (active.confirmed || threadId !== null)
      ) {
        refuse(active)
        return
      }
      active.pending = true
      const firstUpdate = active.thread === null
      let reporting = false
      try {
        // Recheck current participant, project and closure before sharing replies.
        const thread = threadId
          ? await changeSetupThread(
              { action: 'helper', project, id: threadId, savedReplyIds },
              viewer,
              active.abort.signal,
            )
          : await save({ action: 'start', project })
        if (!current(active)) return
        if (
          !thread?.mine ||
          thread.project !== project ||
          (threadId && thread.id !== threadId) ||
          (active.thread && thread.id !== active.thread.id)
        ) {
          refuse(active)
          return
        }
        active.thread = thread
        active.confirmed ||= threadId !== null
        if (popupId && firstUpdate)
          remember(resumeMarker(viewer, project, origin, thread.id, popupId))
        let ack: string | null = null
        if (report && !thread.closed) {
          reporting = true
          const updated = await save({
            action: 'report',
            id: thread.id,
            report,
          })
          if (!current(active)) return
          active.thread = updated
          if (!active.thread.closed) ack = report.id
        }
        sendUpdate(active.popup, origin, project, active.thread, ack)
        if (active.thread.closed) remember()
        setPhase(active.thread.closed ? 'ended' : 'connected')
        if (firstUpdate || report || active.thread.closed) setProblem('')
      } catch (error) {
        if (current(active)) {
          if (
            error instanceof ApiError &&
            (error.status === 401 || error.status === 403)
          ) {
            refuse(active)
            void client.resetQueries({ queryKey: scope, exact: true })
            return
          }
          if (
            reporting &&
            report &&
            active.thread &&
            !active.thread.closed &&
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
      if (!active) return
      if (!active.popup.closed) {
        // Same three missed pulses as the local helper's status command.
        if (
          !active.refused &&
          !active.thread?.closed &&
          Date.now() - active.lastPulse >= 3 * 4000
        )
          setPhase((phase) =>
            phase === 'connected' || phase === 'waiting' ? 'stale' : phase,
          )
        return
      }
      remember()
      active.abort.abort()
      connection.current = null
      if (!active.thread?.closed) setPhase('disconnected')
    }, 1000)
    return () => {
      window.removeEventListener('message', onMessage)
      window.clearInterval(checkClosed)
      detach(connection.current)
      connection.current = null
    }
  }, [client, hash, origin, port, project, save, viewer])

  const open = () => {
    if (!origin || !project) return
    const active = connection.current
    if (
      active?.thread &&
      phase === 'connected' &&
      !active.refused &&
      !active.thread.closed &&
      !active.popup.closed
    ) {
      active.popup.focus()
      return
    }
    detach(active)
    remember()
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
    connection.current = connect(popup)
    setPhase('waiting')
    setProblem('')
  }

  return { available: !!origin && !!project, open, phase, problem }
}
