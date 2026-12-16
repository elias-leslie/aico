'use client'

import { useQuery, useQueryClient } from '@tanstack/react-query'
import { MessageCircle, X } from 'lucide-react'
import {
  createContext,
  lazy,
  type ReactNode,
  Suspense,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import {
  type Team,
  type TeamAction,
  type TeamProject,
  teamAction,
  teamProjects,
} from '@/lib/api/project-team'
import { isPermanentRefusal } from '@/lib/api-fetch'
import { useAuthSession } from '@/lib/hooks/use-auth-session'
import { useFrame } from '../frame/FrameContext'
import styles from './Team.module.css'

const LazyTeamDialog = lazy(() =>
  import('./TeamDialog').then((mod) => ({ default: mod.TeamDialog })),
)

const TeamContext = createContext<{
  projects: TeamProject[]
  open: (id?: string) => void
  online: string[]
  active?: string
  activity: string[]
} | null>(null)

export function TeamActivity({ project }: { project: string }) {
  const team = useContext(TeamContext)
  if (!team || team.active !== project || !team.activity.length) return null
  const text = team.activity.join(' · ')
  return (
    <button
      type="button"
      title={text}
      className={styles.activity}
      onClick={() => team.open(project)}
    >
      {text}
    </button>
  )
}

export function TeamButton({
  compact = false,
  project,
}: {
  compact?: boolean
  project?: string
}) {
  const team = useContext(TeamContext)
  if (!team) return null
  const projects = project
    ? team.projects.filter((p) => p.id === project)
    : team.projects
  if (!projects.length) return null
  const unread = projects.reduce((n, p) => n + p.unread, 0)
  const online = project ? projects[0].online : team.online.length
  if (project && !online && !unread) return null
  const title = [
    project ? `Team chat for ${projects[0].name}` : 'Team chat',
    unread ? `${unread} unread` : '',
    online
      ? project
        ? `${online} online`
        : `${team.online.join(', ')} online`
      : '',
  ]
    .filter(Boolean)
    .join(' · ')
  return (
    <button
      type="button"
      aria-haspopup="dialog"
      className={styles.launch}
      data-compact={compact}
      data-project={!!project}
      aria-label={title}
      title={title}
      onClick={() => team.open(project)}
    >
      <MessageCircle size={compact ? 18 : 16} strokeWidth={1.7} aria-hidden />
      {!compact && !project && <span>Team</span>}
      {unread > 0 && <b>{unread}</b>}
      {online > 0 && !unread && <span className={styles.here} aria-hidden />}
      {project && online > 0 && !unread && <span>{online}</span>}
    </button>
  )
}

function useVisible() {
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

function useProjectPresence(project: string, actor: string, visible: boolean) {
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

  const act = useCallback(
    async (
      body:
        | Extract<TeamAction, { action: 'send' | 'read' }>
        | { action: 'focus'; focus: string; roomId: string },
    ) => {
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

const EMPTY_TEAM_PROJECTS: TeamProject[] = []
const EMPTY_STRINGS: string[] = []

/** Query the authorized project list once per frame. Never infer membership
 * from project IDs, open sessions or the ability to edit project records. */
export function TeamPresence({
  children,
  sessionProject,
  onSession,
}: {
  children: ReactNode
  sessionProject: string | null
  onSession: (id: string) => void
}) {
  const auth = useAuthSession()
  const frame = useFrame()
  const actor = auth.email ?? auth.role
  const visible = useVisible()
  const [selected, setSelected] = useState<string | null>(null)
  const [openedForActor, setOpenedForActor] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const latest = useRef<Map<string, string | null> | null>(null)
  const summary = useQuery({
    queryKey: ['team-projects', actor],
    enabled: auth.status === 'ready' && visible,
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
      auth.status === 'ready' && !isPermanentRefusal(summary.error)
        ? (summary.data ?? EMPTY_TEAM_PROJECTS)
        : EMPTY_TEAM_PROJECTS,
    [auth.status, summary.data, summary.error],
  )
  const page =
    frame?.page &&
    frame.pathname === '/projects' &&
    typeof window !== 'undefined'
      ? new URLSearchParams(window.location.search).get('id')
      : null
  const current =
    projects.find(
      (p) => p.id === (page ?? (frame?.page ? null : sessionProject)),
    ) ??
    (!frame?.page && !sessionProject && projects.length === 1
      ? projects[0]
      : undefined)
  const opened = projects.find((p) => p.id === selected)
  if (opened && openedForActor !== actor) setOpenedForActor(actor)
  const project = opened ?? current
  const { query, act } = useProjectPresence(project?.id ?? '', actor, visible)
  const team =
    query.isError || query.isPaused || !query.data?.enabled ? null : query.data
  const online = useMemo(
    () =>
      team?.members
        .filter((m) => m.id !== team.me && m.state === 'online')
        .map((m) => m.name) ?? EMPTY_STRINGS,
    [team],
  )
  const activity = useMemo(
    () =>
      team?.members.flatMap((member) => {
        if (member.id === team.me || member.state !== 'online') return []
        const work =
          member.focus || member.sessions.map((s) => s.name).join(', ')
        return [work ? `${member.name} · ${work}` : `${member.name} online`]
      }) ?? EMPTY_STRINGS,
    [team],
  )
  const currentId = current?.id
  const open = useCallback(
    (id?: string) => {
      const target =
        id ?? projects.find((p) => p.unread)?.id ?? currentId ?? projects[0]?.id
      if (target) setSelected(target)
      setNotice(null)
    },
    [projects, currentId],
  )
  const activeProjectId = project?.id
  const contextValue = useMemo(
    () => ({ projects, open, online, activity, active: activeProjectId }),
    [projects, open, online, activity, activeProjectId],
  )
  useEffect(() => {
    if (!summary.data) return
    const previous = latest.current
    latest.current = new Map(summary.data.map((p) => [p.id, p.latestId]))
    if (!previous) return
    const added = summary.data.find(
      (p) =>
        p.unread &&
        p.id !== selected &&
        p.latestId &&
        previous.has(p.id) &&
        previous.get(p.id) !== p.latestId,
    )
    if (added) setNotice(added.id)
  }, [summary.data, selected])
  const alert = projects.find((p) => p.id === notice && p.unread)
  return (
    <TeamContext.Provider value={contextValue}>
      {children}
      {alert && !opened && (
        <div className={styles.notice} role="status">
          <button type="button" onClick={() => open(alert.id)}>
            <MessageCircle size={17} aria-hidden />
            <span>
              {alert.name} ·{' '}
              {alert.notified ? 'You were mentioned' : `${alert.unread} unread`}
            </span>
          </button>
          <button
            type="button"
            onClick={() => setNotice(null)}
            aria-label="Dismiss team notification"
          >
            <X size={16} aria-hidden />
          </button>
        </div>
      )}
      {(opened || openedForActor === actor) && (
        <Suspense fallback={null}>
          <LazyTeamDialog
            key={actor}
            projects={projects}
            project={opened}
            team={team}
            visible={visible}
            error={query.isError || query.isPaused}
            retry={() => void query.refetch()}
            act={act}
            select={setSelected}
            onSession={(id) => {
              setSelected(null)
              onSession(id)
            }}
          />
        </Suspense>
      )}
    </TeamContext.Provider>
  )
}
