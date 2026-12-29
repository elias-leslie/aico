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
import type { PlanDiscussion } from '@/lib/api/team-threads'
import { isPermanentRefusal } from '@/lib/api-fetch'

const EMPTY_TEAM_PROJECTS: TeamProject[] = []
export const EMPTY_STRINGS: string[] = []

const TEAM_WINDOW = 'aico-team'
const TEAM_WINDOW_FEATURES = 'popup,width=840,height=720'
const TEAM_SESSION_REQUEST = 'aico:team-session-request'
let activeTeamWindow: Window | null = null

type TeamSessionRequest = { source: Window; project: string; session: string }

export type TeamAct = (
  body:
    | Extract<TeamAction, { action: 'send' | 'ask-agent' | 'read' | 'retract' }>
    | { action: 'focus'; focus: string; roomId: string },
) => Promise<void>

export function teamWindowHref(
  projectId?: string | null,
  topic?: string,
  discussion?: PlanDiscussion,
): string {
  if (!projectId) return '/team'
  const params = new URLSearchParams({ project: projectId })
  if (topic) params.set('topic', topic)
  if (discussion?.action === 'thread') params.set('thread', discussion.id)
  else if (discussion) {
    params.set('plan', discussion.plan)
    if (discussion.action !== 'plan') params.set('action', discussion.action)
  }
  return `/team?${params}`
}

/** Open Team chat in a separate desktop window synchronously from a click handler. */
export function openTeamWindow(
  projectId?: string | null,
  topic?: string,
  discussion?: PlanDiscussion,
): boolean {
  try {
    // A URL passed to open reloads an existing named window and clears its drafts.
    const popup = window.open('', TEAM_WINDOW, TEAM_WINDOW_FEATURES)
    if (!popup || popup === window || popup.closed) return false
    const href = teamWindowHref(projectId, topic, discussion)
    if (popup.location.pathname.replace(/\/$/, '') !== '/team') {
      popup.location.replace(href)
    } else if (projectId) {
      const current = new URLSearchParams(popup.location.search)
      const projectChanged = current.get('project') !== projectId
      const topicChanged =
        topic !== undefined && (current.get('topic') ?? '') !== topic
      if (projectChanged || topicChanged || discussion) {
        // The App Router reflects this change in useSearchParams without a reload.
        popup.history.replaceState(null, '', href)
      }
    }
    activeTeamWindow = popup
    popup.focus()
    return true
  } catch {
    // Keep Team usable in-app if the browser limits access to the named window.
    return false
  }
}

export function listenForTeamSessions(
  open: (project: string, session: string) => boolean,
) {
  const receive = (event: Event) => {
    const request = (event as CustomEvent<TeamSessionRequest>).detail
    if (
      !activeTeamWindow ||
      activeTeamWindow.closed ||
      request?.source !== activeTeamWindow ||
      typeof request.project !== 'string' ||
      typeof request.session !== 'string'
    )
      return
    if (open(request.project, request.session)) event.preventDefault()
  }
  window.addEventListener(TEAM_SESSION_REQUEST, receive)
  return () => window.removeEventListener(TEAM_SESSION_REQUEST, receive)
}

export function openTeamSession(project: string, session: string): boolean {
  const opener = window.opener as Window | null
  try {
    if (
      opener &&
      !opener.closed &&
      opener.location.origin === window.location.origin &&
      !opener.dispatchEvent(
        new CustomEvent<TeamSessionRequest>(TEAM_SESSION_REQUEST, {
          cancelable: true,
          detail: { source: window, project, session },
        }),
      )
    ) {
      opener.focus()
      return true
    }
  } catch {
    // The original Aico window may have left this site.
  }
  try {
    const popup = window.open(
      `/?session=${encodeURIComponent(session)}`,
      '_blank',
    )
    if (!popup || popup === window || popup.closed) return false
    popup.opener = null
    return true
  } catch {
    return false
  }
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
  selected: string | null,
  current?: string | null,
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
  // Keep the full authorized list in the cache for unread notices and direct links.
  const projects = useMemo(() => {
    if (!enabled || isPermanentRefusal(summary.error) || !summary.data)
      return EMPTY_TEAM_PROJECTS
    return summary.data.filter(
      (p) =>
        !p.supportRepo ||
        p.id === selected ||
        p.id === current ||
        p.unread > 0 ||
        p.online > 0,
    )
  }, [enabled, summary.data, summary.error, selected, current])
  return { summary, projects }
}

// A heartbeat can omit the current message page. Restore it only for the
// same audience and revision. Online timestamps and the wire flag are never
// displayed, so keep them from invalidating otherwise identical snapshots.
function snapshot(next: Team, previous?: Team): Team {
  const { unchanged, ...team } = next
  return {
    ...team,
    members: team.members.map((member) =>
      member.state === 'online' && member.lastSeen !== null
        ? { ...member, lastSeen: null }
        : member,
    ),
    messages:
      unchanged &&
      previous &&
      next.roomId === previous.roomId &&
      next.revision === previous.revision
        ? previous.messages
        : next.messages,
  }
}

export function useProjectPresence(
  project: string,
  actor: string,
  visible: boolean,
  viewing?: string,
) {
  const client = useQueryClient()
  const lastInput = useRef(Date.now())
  const [viewId] = useState(() => crypto.randomUUID?.())
  const [listening, setListening] = useState(false)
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
          viewing,
          viewFocused: viewing ? document.hasFocus() : undefined,
          active: Date.now() - lastInput.current < 60_000,
        },
        signal,
      )
      return snapshot(next, previous)
    },
    refetchInterval: (q) =>
      isPermanentRefusal(q.state.error)
        ? false
        : (q.state.data?.heartbeatMs ?? 5000) * (listening ? 2 : 1),
    gcTime: 0,
  })
  const previousView = useRef(viewing)
  useEffect(() => {
    if (previousView.current === viewing) return
    previousView.current = viewing
    if (visible && project) void client.invalidateQueries({ queryKey: key })
  }, [client, key, project, viewing, visible])
  const room = isPermanentRefusal(query.error) ? undefined : query.data?.roomId
  const revision = query.data?.revision
  const previous = useRef<string>(undefined)
  useEffect(() => {
    if (previous.current && revision && previous.current !== revision) {
      void client.invalidateQueries({ queryKey: ['team-threads', project] })
      void client.invalidateQueries({ queryKey: ['team-requests'] })
    }
    previous.current = revision
  }, [client, project, revision])
  useEffect(() => {
    if (!project || !room || !visible || typeof EventSource !== 'function')
      return
    const events = new EventSource(
      '/api/projects/' +
        encodeURIComponent(project) +
        '/team/events?roomId=' +
        encodeURIComponent(room),
    )
    // While a snapshot is loading, keep one trailing refresh. Repeated
    // invalidations otherwise cancel each other on a busy connection.
    let refreshing = false
    let dirty = false
    events.onmessage = async () => {
      setListening(true)
      dirty = true
      if (refreshing) return
      refreshing = true
      try {
        while (dirty && events.readyState !== EventSource.CLOSED) {
          dirty = false
          await Promise.all([
            client.invalidateQueries({ queryKey: key }),
            client.invalidateQueries({ queryKey: ['team-projects', actor] }),
            client.invalidateQueries({
              queryKey: ['project-records', project],
            }),
          ])
        }
      } finally {
        refreshing = false
      }
    }
    events.onerror = () => {
      setListening(false)
    }
    return () => {
      events.close()
      setListening(false)
    }
  }, [actor, client, key, project, room, visible])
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
              viewing,
              viewFocused: viewing ? document.hasFocus() : undefined,
              focus: body.focus,
              roomId: body.roomId,
            }
          : body,
      )
      // A heartbeat already in flight can predate this action.
      await client.cancelQueries({ queryKey: key })
      client.setQueryData(key, snapshot(next))
      void client.invalidateQueries({ queryKey: ['team-projects', actor] })
    },
    [project, actor, key, viewId, client, viewing],
  )
  return { query, act }
}
