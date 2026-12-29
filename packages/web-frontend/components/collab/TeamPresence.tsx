'use client'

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
import type { TeamProject } from '@/lib/api/project-team'
import { useAuthSession } from '@/lib/hooks/use-auth-session'
import { canOpenSideWindow } from '@/lib/utils/device'
import { useFrame } from '../frame/FrameContext'
import styles from './Team.module.css'
import {
  EMPTY_STRINGS,
  listenForTeamSessions,
  openTeamWindow,
  useProjectPresence,
  useTeamProjects,
  useVisible,
} from './use-team'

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

/** Query the authorized project list once per frame. Never infer membership
 * from project IDs, open sessions or the ability to edit project records. */
export function TeamPresence({
  children,
  sessionProject,
  viewing,
  onSession,
}: {
  children: ReactNode
  sessionProject: string | null
  viewing?: string
  onSession: (id: string) => void
}) {
  const auth = useAuthSession()
  const frame = useFrame()
  const actor = auth.email ?? auth.role
  const visible = useVisible()
  const [selected, setSelected] = useState<string | null>(null)
  const [openedForActor, setOpenedForActor] = useState<string | null>(null)
  const [notice, setNotice] = useState<TeamProject | null>(null)
  const latest = useRef<Map<string, TeamProject> | null>(null)
  const page =
    frame?.page &&
    frame.pathname === '/projects' &&
    typeof window !== 'undefined'
      ? new URLSearchParams(window.location.search).get('id')
      : null
  const currentProject = page ?? (frame?.page ? null : sessionProject)
  const { summary, projects } = useTeamProjects(
    actor,
    auth.status === 'ready',
    visible,
    selected,
    currentProject,
  )
  const current =
    projects.find((p) => p.id === currentProject) ??
    (!frame?.page && !sessionProject && projects.length === 1
      ? projects[0]
      : undefined)
  const opened = projects.find((p) => p.id === selected)
  if (opened && openedForActor !== actor) setOpenedForActor(actor)
  const project = opened ?? current
  const { query, act } = useProjectPresence(
    project?.id ?? '',
    actor,
    visible,
    project?.id === sessionProject ? viewing : undefined,
  )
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
        const work = member.focus
        return [work ? `${member.name} · ${work}` : `${member.name} online`]
      }) ?? EMPTY_STRINGS,
    [team],
  )
  const currentId = current?.id
  const open = useCallback(
    (id?: string) => {
      const target =
        id ?? projects.find((p) => p.unread)?.id ?? currentId ?? projects[0]?.id
      if (!target || !projects.some((p) => p.id === target)) return
      if (opened || !canOpenSideWindow() || !openTeamWindow(target))
        setSelected(target)
      setNotice(null)
    },
    [projects, currentId, opened],
  )
  useEffect(
    () =>
      listenForTeamSessions((projectId, sessionId) => {
        if (!projects.some((p) => p.id === projectId)) return false
        onSession(sessionId)
        return true
      }),
    [projects, onSession],
  )
  const activeProjectId = project?.id
  const contextValue = useMemo(
    () => ({ projects, open, online, activity, active: activeProjectId }),
    [projects, open, online, activity, activeProjectId],
  )
  useEffect(() => {
    if (!summary.data) return
    const previous = latest.current
    latest.current = new Map(summary.data.map((p) => [p.id, p]))
    if (!previous) return
    const added = summary.data.find(
      (p) =>
        p.unread &&
        p.id !== selected &&
        p.latestId &&
        previous.has(p.id) &&
        // Removing or reading the newest unread post exposes an older one.
        p.unread >= previous.get(p.id)!.unread &&
        previous.get(p.id)?.latestId !== p.latestId,
    )
    if (added) setNotice(added)
  }, [summary.data, selected])
  const alert = projects.find(
    (p) => p.id === notice?.id && p.latestId === notice.latestId && p.unread,
  )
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
