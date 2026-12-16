'use client'

import { useQueryClient } from '@tanstack/react-query'
import { useEffect, useRef, useState } from 'react'
import { ApiError, isPermanentRefusal } from '@/lib/api-fetch'
import {
  fetchSetupAssist,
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
  | 'unavailable'
  | 'disconnected'
  | 'ended'

type Connection = {
  popup: Window
  abort: AbortController
  pending: boolean
  thread: SetupThread | null
  confirmed: boolean
  refused: 'outdated' | 'thread-mismatch' | null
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
) {
  const client = useQueryClient()
  const hash = useLocationHash()
  const origin = loopbackOrigin(port === null ? hash : `#port=${port}`)
  const [phase, setPhase] = useState<Phase>('idle')
  const [problem, setProblem] = useState('')
  const connection = useRef<Connection | null>(null)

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
      const active = connection.current
      if (
        !active ||
        !current(active) ||
        event.origin !== origin ||
        event.source !== active.popup
      )
        return
      const message = readHelperMessage(event.data, project)
      if (!message) return
      if (active.refused === 'thread-mismatch') {
        refuse(active)
        return
      }
      if (active.refused === 'outdated') return
      if (message === 'unavailable') {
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
      const { report, threadId } = message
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
      try {
        const id = active.thread?.id ?? threadId
        let thread: SetupThread | null
        if (!id) {
          thread = await save({ action: 'start', project })
        } else {
          // Recheck authorization before replying to a pulse, including after a close.
          // A busy helper can miss an update and will ask again until it saves closure.
          const live = await fetchSetupAssist(project, active.abort.signal, id)
          if (!current(active)) return
          if (live.viewer !== viewer) {
            refuse(active)
            void client.resetQueries({ queryKey: scope, exact: true })
            return
          }
          thread = live.threads.find((entry) => entry.id === id) ?? null
        }
        if (!current(active)) return
        if (!thread?.mine || thread.project !== project) {
          refuse(active)
          return
        }
        active.thread = thread
        active.confirmed ||= threadId !== null
        let ack: string | null = null
        if (report && !thread.closed) {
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
      if (!active?.popup.closed) return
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
      !active.refused &&
      !active.thread.closed &&
      !active.popup.closed
    ) {
      active.popup.focus()
      return
    }
    detach(active)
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
    connection.current = {
      popup,
      abort: new AbortController(),
      pending: false,
      thread: null,
      confirmed: false,
      refused: null,
    }
    setPhase('waiting')
    setProblem('')
  }

  return { available: !!origin && !!project, open, phase, problem }
}
