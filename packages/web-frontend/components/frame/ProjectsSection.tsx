'use client'

import {
  ChevronDown,
  ChevronRight,
  FolderOpen,
  Plus,
  Settings,
} from 'lucide-react'
import Link from 'next/link'
import { type MouseEvent, useCallback, useMemo, useState } from 'react'
import { requestNewSession } from '@/lib/frame/new-session-request'
import { usePinnedSessions } from '@/lib/frame/pinned-sessions'
import { agoAt } from '@/lib/history'
import { useAuthSession } from '@/lib/hooks/use-auth-session'
import { useClock } from '@/lib/hooks/use-clock'
import { useProjectOverview } from '@/lib/hooks/use-projects'
import { useSessionAttention } from '@/lib/hooks/use-session-attention'
import { plural } from '@/lib/status'
import { canOpenSideWindow } from '@/lib/utils/device'
import type { PaneSlot, TerminalSlot } from '@/lib/utils/slot'
import { waitingSessionPanelIds } from '../asks/NeedsYou'
import { TeamActivity, TeamButton } from '../collab/TeamPresence'
import { KeptCheckIns } from '../KeptCheckIns'
import { useFrame } from './FrameContext'
import { MyMachinesButton } from './MyMachinesButton'
import styles from './ProjectsSection.module.css'
import { usePanelFold } from './panel-folds'
import {
  buildProjectTree,
  type ProjectGroup,
  type QuietProject,
} from './project-tree'
import { usePopoverClose } from './RailPopover'
import {
  type MenuAnchor,
  RowActionButton,
  type RowActionItem,
  RowActionMenu,
  useRowActionTrigger,
} from './RowActionMenu'
import { type RowsContext, SessionRow } from './SessionRows'
import {
  foldSessionEntries,
  sortSessionEntries,
  type TeamEntry,
  type TeamRow,
  teamMembers,
} from './session-entries'

type Slot = TerminalSlot | PaneSlot

function Chevron({ open }: { open: boolean }) {
  const Icon = open ? ChevronDown : ChevronRight
  return (
    <Icon className={styles.chevron} strokeWidth={1.7} aria-hidden="true" />
  )
}

/** How many sessions in a team and under it are in this state. */
function countIn(
  teams: readonly TeamRow<TeamEntry>[],
  group: 'working' | 'needs-you',
): number {
  return teams
    .flatMap((team) => teamMembers(team))
    .filter((member) => member.entry.state?.group === group).length
}

/** Give each project its own reusable window. Refocusing an open settings
 * sheet must not reload the form or discard edits to another project. */
function openSettingsWindow(projectId: string): boolean {
  if (!canOpenSideWindow()) return false
  const id = encodeURIComponent(projectId)
  const href = `/projects/window?id=${id}&settings=1`
  try {
    const popup = window.open(
      '',
      'aico-project-' + id,
      'popup,width=720,height=860',
    )
    if (!popup || popup.closed) return false
    popup.opener = window
    if (
      popup.location.pathname.replace(/\/$/, '') + popup.location.search !==
      href
    )
      popup.location.replace(href)
    popup.focus()
    return true
  } catch {
    // A restricted browser or a window now at another origin. Keep settings inline.
    return false
  }
}

/** The active and quiet project menus offer the same permitted actions. */
function useProjectMenu(projectId: string) {
  const frame = useFrame()
  const closePopover = usePopoverClose()
  const { isCollaborator, permissions, workProjects } = useAuthSession()
  const [menuAnchor, setMenuAnchor] = useState<MenuAnchor | null>(null)
  const hasProject = projectId.length > 0
  const openMenu = useCallback((anchor: MenuAnchor) => {
    setMenuAnchor(anchor)
  }, [])
  const closeMenu = useCallback(() => setMenuAnchor(null), [])
  const trigger = useRowActionTrigger(openMenu, hasProject)

  const startSession = useCallback(() => {
    requestNewSession(projectId)
    closePopover?.()
  }, [closePopover, projectId])
  const canStart =
    !isCollaborator ||
    permissions?.interactiveTerminals === true ||
    workProjects?.includes(projectId)

  const menuItems = useMemo<RowActionItem[]>(() => {
    if (!hasProject) return []
    const projectHref = `/projects?id=${encodeURIComponent(projectId)}`
    const settingsHref = `${projectHref}&settings=1`
    const items: RowActionItem[] = []
    if (canStart) {
      items.push({
        id: 'new-session',
        label: 'New session here',
        icon: <Plus className="h-4 w-4" strokeWidth={1.7} aria-hidden="true" />,
        onSelect: startSession,
      })
    }
    items.push({
      id: 'open-project',
      label: 'Open project',
      icon: (
        <FolderOpen className="h-4 w-4" strokeWidth={1.7} aria-hidden="true" />
      ),
      onSelect: () => {
        closePopover?.()
        if (frame) frame.open(projectHref)
        else window.location.assign(projectHref)
      },
    })
    if (!isCollaborator) {
      items.push({
        id: 'project-settings',
        label: 'Project settings',
        icon: (
          <Settings className="h-4 w-4" strokeWidth={1.7} aria-hidden="true" />
        ),
        onSelect: () => {
          closePopover?.()
          if (openSettingsWindow(projectId)) return
          if (frame) frame.open(settingsHref)
          else window.location.assign(settingsHref)
        },
      })
    }
    return items
  }, [
    canStart,
    startSession,
    closePopover,
    frame,
    projectId,
    hasProject,
    isCollaborator,
  ])

  return {
    menuItems,
    menuAnchor,
    openMenu,
    closeMenu,
    trigger,
    hasProject,
    startSession: canStart ? startSession : null,
  }
}

/** One project with live sessions: foldable heading with right-click/long-press/⋯ actions
 * (`New session here · Open project · Project settings [owner-only]`). */
function ProjectBlock({
  group,
  ctx,
}: {
  group: ProjectGroup
  ctx: RowsContext
}) {
  const [open, setOpen] = usePanelFold(`project:${group.id}`, true)
  const { menuItems, menuAnchor, openMenu, closeMenu, trigger, hasProject } =
    useProjectMenu(group.id)

  const working = countIn(group.teams, 'working')
  // When Needs you is shown above Projects, waiting counts are surfaced there instead of duplicated here.
  const waiting = ctx.dedupeNeedsYou ? 0 : countIn(group.teams, 'needs-you')

  return (
    <section
      className={styles.block}
      aria-label={group.name}
      data-testid="project-block"
    >
      <div className={styles.headWrap} {...(hasProject ? trigger : {})}>
        <h3 className={`m-0 flex-1 min-w-0`} style={{ font: 'inherit' }}>
          <button
            type="button"
            className={styles.head}
            aria-expanded={open}
            onClick={() => setOpen(!open)}
          >
            <Chevron open={open} />
            <span className={styles.name}>{group.name}</span>
            <span className={styles.counts}>
              {waiting > 0 && (
                <span className="status-chip warn">{waiting} waiting</span>
              )}
              {working > 0 && (
                <span className="status-chip running">{working} working</span>
              )}
            </span>
          </button>
        </h3>
        {hasProject && <TeamButton project={group.id} />}
        {hasProject && (
          <RowActionButton
            label={`Actions for ${group.name}`}
            expanded={menuAnchor !== null}
            onOpen={openMenu}
          />
        )}
      </div>
      {open && (
        <div className={styles.rows}>
          <TeamActivity project={group.id} />
          {group.teams.map((team) => (
            <SessionRow key={team.item.id} row={team} ctx={ctx} />
          ))}
        </div>
      )}
      {hasProject && (
        <RowActionMenu
          open={menuAnchor !== null}
          anchor={menuAnchor}
          label={`Actions for ${group.name}`}
          title={group.name}
          items={menuItems}
          onClose={closeMenu}
        />
      )}
    </section>
  )
}

function QuietRow({ project, now }: { project: QuietProject; now: number }) {
  const { menuItems, menuAnchor, openMenu, closeMenu, trigger, startSession } =
    useProjectMenu(project.id)

  return (
    <li className={styles.quietRow} {...trigger}>
      <span className={styles.quietText}>
        <span className={styles.name} title={project.name}>
          {project.name}
        </span>
        <span className={styles.quietLine}>
          {project.at
            ? `active ${agoAt(project.at, now).replace(' ago', '')}`
            : 'no activity yet'}
        </span>
      </span>
      <TeamButton project={project.id} />
      {startSession && (
        <button
          type="button"
          className="lantern-btn small"
          aria-label={`New session in ${project.name}`}
          onClick={startSession}
        >
          <Plus className="h-4 w-4" strokeWidth={1.7} aria-hidden="true" />
          New session here
        </button>
      )}
      <RowActionButton
        label={`Actions for ${project.name}`}
        expanded={menuAnchor !== null}
        onOpen={openMenu}
      />
      <RowActionMenu
        open={menuAnchor !== null}
        anchor={menuAnchor}
        label={`Actions for ${project.name}`}
        title={project.name}
        items={menuItems}
        onClose={closeMenu}
      />
    </li>
  )
}

function Quiet({ projects, now }: { projects: QuietProject[]; now: number }) {
  const [open, setOpen] = usePanelFold('quiet-projects', false)
  if (projects.length === 0) return null
  return (
    <div className={styles.quiet}>
      <button
        type="button"
        className={styles.fold}
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        <Chevron open={open} />
        <span>{plural(projects.length, 'quiet project')}</span>
      </button>
      {open && (
        <ul className="m-0 list-none p-0" aria-label="Quiet projects">
          {projects.map((project) => (
            <QuietRow key={project.id} project={project} now={now} />
          ))}
        </ul>
      )}
    </div>
  )
}

/** What the section has counted: projects with a session running, for the rail and the heading. */
export function useProjectTree(
  slots: Slot[],
  options: { dedupeNeedsYou?: boolean } = {},
) {
  const attention = useSessionAttention()
  const overview = useProjectOverview()
  const { pinned } = usePinnedSessions()
  const now = useClock(30_000)
  const teams = useMemo(
    () => foldSessionEntries(sortSessionEntries(slots, attention)),
    [slots, attention],
  )
  const excludeIds = useMemo(
    () =>
      options.dedupeNeedsYou
        ? waitingSessionPanelIds(slots, attention)
        : undefined,
    [options.dedupeNeedsYou, slots, attention],
  )
  const tree = useMemo(
    () =>
      buildProjectTree({
        teams,
        projects: overview.data ?? null,
        pinned,
        excludeIds,
      }),
    [teams, overview.data, pinned, excludeIds],
  )
  return { tree, overview, now }
}

/** The side's Projects: direct heading link to /projects, each project with its sessions under it
 * (pinned sessions first, then oldest first), and quiet projects folded in one line. */
export function ProjectsSection({
  slots,
  currentId,
  onSelect,
  onOpenWorkbench,
  bare = false,
  dedupeNeedsYou = false,
}: {
  slots: Slot[]
  currentId?: string
  onSelect: (slot: Slot) => void
  onOpenWorkbench?: (slot: Slot) => void
  /** Without its heading: a pop-out names it already. */
  bare?: boolean
  /** Exclude blocked sessions already shown in Needs you directly above. */
  dedupeNeedsYou?: boolean
}) {
  const frame = useFrame()
  const closePopover = usePopoverClose()
  const { tree, overview, now } = useProjectTree(slots, { dedupeNeedsYou })
  const ctx: RowsContext = {
    currentId,
    onSelect,
    onOpenWorkbench,
    severalHosts: slots.some((slot) => slot.host),
    dedupeNeedsYou,
  }
  const openProjects = (event: MouseEvent<HTMLAnchorElement>) => {
    closePopover?.()
    if (!frame) return
    event.preventDefault()
    frame.open('/projects')
  }
  return (
    <section
      className={styles.section}
      aria-label="Projects"
      data-testid="projects-section"
    >
      {!bare && (
        <div className={styles.headingRow}>
          <h2>
            <Link
              href="/projects"
              className={styles.headingLink}
              onClick={openProjects}
              title="Open Projects"
            >
              <span className="lantern-sec">
                Projects
                {tree.groups.length > 0 && (
                  <span className="n">{tree.groups.length}</span>
                )}
              </span>
              <ChevronRight
                className={styles.headingChevron}
                strokeWidth={1.8}
                aria-hidden="true"
              />
            </Link>
          </h2>
          <MyMachinesButton />
        </div>
      )}
      {tree.groups.length === 0 && (
        <p className={styles.empty}>
          {slots.length === 0
            ? 'No sessions running.'
            : dedupeNeedsYou
              ? 'All active sessions are in Needs you above.'
              : 'No sessions to show.'}
        </p>
      )}
      <nav aria-label="Sessions" data-testid="session-list">
        {tree.groups.map((group) => (
          <ProjectBlock key={group.id} group={group} ctx={ctx} />
        ))}
      </nav>
      {overview.isError && !overview.data && (
        <p className={styles.note} role="alert">
          Projects couldn’t be read, so quiet ones aren’t listed.
          <button
            type="button"
            className={`lantern-btn small ${styles.retry}`}
            onClick={() => void overview.refetch()}
          >
            Retry
          </button>
        </p>
      )}
      {overview.isPending && (
        <p className={styles.note} role="status">
          Checking projects…
        </p>
      )}
      {overview.data && overview.isError && (
        <p className={styles.note} role="status">
          Couldn’t refresh projects. Showing the last list.
          <button
            type="button"
            className={`lantern-btn small ${styles.retry}`}
            onClick={() => void overview.refetch()}
          >
            Retry
          </button>
        </p>
      )}
      {tree.quiet && <Quiet projects={tree.quiet} now={now} />}
      <KeptCheckIns />
    </section>
  )
}
