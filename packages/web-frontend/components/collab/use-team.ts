'use client'

import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  type Team,
  type TeamAction,
  type TeamProject,
  teamAction,
  teamProjects,
} from '@/lib/api/project-team'
import { isPermanentRefusal } from '@/lib/api-fetch'

const EMPTY_TEAM_PROJECTS: TeamProject[] = []
export const EMPTY_STRINGS: string[] = []

const TEAM_WINDOW = 'aico-team'
const TEAM_WINDOW_FEATURES = 'popup,width=840,height=720'

export type TeamAct = (
  body:
    | Extract<TeamAction, { action: 'send' | 'read' }>
    | { action: 'focus'; focus: string; roomId: string },
) => Promise<void>

export function teamWindowHref(projectId?: string | null): string {
  return projectId ? `/team?project=${encodeURIComponent(projectId)}` : '/team'
}

/** Open Team chat in a separate desktop window synchronously from a click handler. */
export function openTeamWindow(projectId?: string | null): boolean {
  const popup = window.open(
    teamWindowHref(projectId),
    TEAM_WINDOW,
    TEAM_WINDOW_FEATURES,
  )
  if (!popup || popup.closed) return false
  popup.focus()
  return true
}

export function useVisible() {
  const [visible, setVisible] = useState(
    () => typeof document === 'undefined' || !document.hidden,
  )
  useEffect(() => {
    const sync = () => setVisible(!document.hidden)
    sync()
    document.addEventListener('visibilitychange', sync)
    return () => document.removeEventListener('visibilitychange', sync)
  }, [])
  return visible
}

export function useTeamProjects(
  actor: string,
  enabled: boolean,
  visible: boolean,
) {
  const summary = useQuery({
    queryKey: ['team-projects', actor],
    enabled: enabled && visible,
    queryFn: ({ signal }) => teamProjects(signal),
    retry: false,
    staleTime: 0,
    refetchOnWindowFocus: true,
    refetchInterval: (q) =>
      isPermanentRefusal(q.state.error) || !q.state.data?.length
        ? false
        : 10_000,
    gcTime: 0,
  })
  const projects = useMemo(
    () =>
      enabled && !isPermanentRefusal(summary.error)
        ? (summary.data ?? EMPTY_TEAM_PROJECTS)
        : EMPTY_TEAM_PROJECTS,
    [enabled, summary.data, summary.error],
  )
  return { summary, projects }
}

export function useProjectPresence(
  project: string,
  actor: string,
  visible: boolean,
) {
  const client = useQueryClient()
  const lastInput = useRef(Date.now())
  const [viewId] = useState(() => crypto.randomUUID?.())
  const key = useMemo(() => ['project-team', actor, project], [actor, project])
  const query = useQuery({
    queryKey: key,
    enabled: !!project && visible,
    retry: false,
    staleTime: 0,
    refetchOnWindowFocus: true,
    queryFn: async ({ signal }): Promise<Team> => {
      const previous = client.getQueryData<Team>(key)
      const next = await teamAction(
        project,
        {
          action: 'heartbeat',
          viewId,
          knownRevision: previous?.revision,
          active: Date.now() - lastInput.current < 60_000,
        },
        signal,
      )
      if (
        next.unchanged &&
        previous &&
        next.roomId === previous.roomId &&
        next.revision === previous.revision
      )
        return { ...next, messages: previous.messages }
      return next
    },
    refetchInterval: (q) =>
      isPermanentRefusal(q.state.error)
        ? false
        : (q.state.data?.heartbeatMs ?? 5000),
    gcTime: 0,
  })
  useEffect(() => {
    if (!visible || !project) return
    const active = () => {
      lastInput.current = Date.now()
    }
    active()
    const events = [
      'keydown',
      'pointerdown',
      'pointermove',
      'wheel',
      'touchstart',
      'focus',
    ]
    for (const event of events)
      window.addEventListener(event, active, { passive: true })
    const leave = () => {
      void teamAction(project, { action: 'leave', viewId }).catch(() => {})
    }
    window.addEventListener('pagehide', leave)
    return () => {
      for (const event of events) window.removeEventListener(event, active)
      window.removeEventListener('pagehide', leave)
      leave()
    }
  }, [project, visible, viewId])

  const act: TeamAct = useCallback(
    async (body) => {
      const next = await teamAction(
        project,
        body.action === 'focus'
          ? {
              action: 'heartbeat',
              viewId,
              active: true,
              focus: body.focus,
              roomId: body.roomId,
            }
          : body,
      )
      // A heartbeat already in flight can predate this action.
      await client.cancelQueries({ queryKey: key })
      client.setQueryData(key, next)
      void client.invalidateQueries({ queryKey: ['team-projects', actor] })
    },
    [project, actor, key, viewId, client],
  )
  return { query, act }
}
